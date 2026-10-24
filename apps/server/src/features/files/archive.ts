import { ARCHIVE_EXTENSIONS, archiveReaderFor, type ArchiveFormat } from "@central/shared";
import type { ExecResult, HostAgent } from "../../host-agent";
import { runStreamingLines } from "../../exec-lines";

// Zip/unzip in the file manager, done with the host's own `zip`, `unzip` and
// `tar` over the argv exec — no agent primitive, so any agent version can do it.
//
// Both directions stream: the run's log is the per-file listing, and output is
// what keeps the streaming exec's *idle* timeout from firing on a large archive.
// One big member produces no line for as long as it takes to pack, so each tool
// is also asked for a heartbeat where it has one (zip's dots, GNU tar's
// checkpoints). `unzip` has none — a single member that takes longer than the
// idle timeout to inflate is abandoned by this side, though it finishes on the host.

type OnLog = (text: string, stream?: "stdout" | "stderr") => void;

/** One dot per this many bytes packed. */
const ZIP_DOT_SIZE = "64m";
/** GNU tar records (10KiB each by default) between progress lines — ~100MB. */
const TAR_CHECKPOINT = 10_000;

function assertAbsolute(p: string, what: string): void {
    if (!p.startsWith("/") || p.includes("\0")) {
        throw new Error(`${what} must be an absolute path`);
    }
}

/** A name inside the folder being packed. Anything with a slash would let a
 *  member path reach outside it, and `.`/`..` are not entries. */
function assertEntryName(name: string): void {
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
        throw new Error(`Invalid entry name: ${JSON.stringify(name)}`);
    }
}

/** An entry named like an option would be read as one; `./` makes it a path. */
function asOperand(name: string): string {
    return name.startsWith("-") ? `./${name}` : name;
}

/** A tool that isn't there comes back from the argv exec as exit 127 — said as
 *  what the operator can do about it, not as a posix_spawn error. */
function missingTool(res: ExecResult, tool: string, hint: string): Error | null {
    if (res.code !== 127) {
        return null;
    }
    return new Error(`\`${tool}\` isn't installed on this host — ${hint}`);
}

function failure(res: ExecResult, fallback: string): Error {
    const lines = res.stderr.split("\n").map((l) => l.trim()).filter(Boolean);
    const text = lines.slice(-3).join(" — ") || fallback;
    return new Error(text.length > 600 ? `${text.slice(0, 600)}…` : text);
}

/** GNU tar is the one with `--checkpoint`; busybox and bsdtar reject it. Asked
 *  rather than assumed so a minimal host still gets an archive, just without
 *  the heartbeat. */
async function isGnuTar(server: HostAgent): Promise<boolean> {
    const res = await server.run(["tar", "--version"]);
    return res.code === 0 && res.stdout.includes("GNU tar");
}

async function pathExists(server: HostAgent, p: string): Promise<boolean> {
    return (await server.run(["test", "-e", p])).code === 0;
}

export async function createArchive(
    server: HostAgent,
    spec: { dir: string; names: string[]; archive: string; format: ArchiveFormat },
    onLog?: OnLog,
): Promise<void> {
    assertAbsolute(spec.dir, "Folder");
    assertAbsolute(spec.archive, "Archive path");
    const ext = ARCHIVE_EXTENSIONS[spec.format];
    if (ext === undefined) {
        throw new Error(`Unsupported archive format: ${spec.format}`);
    }
    if (!spec.archive.toLowerCase().endsWith(ext)) {
        throw new Error(`A ${spec.format} archive's name should end in ${ext}`);
    }
    if (spec.names.length === 0) {
        throw new Error("Nothing selected to archive");
    }
    spec.names.forEach(assertEntryName);
    if (await pathExists(server, spec.archive)) {
        throw new Error(`${spec.archive} already exists`);
    }

    const operands = spec.names.map(asOperand);
    let res: ExecResult;
    if (spec.format === "zip") {
        // -y keeps symlinks as links instead of packing whatever they point at
        // (a link to / would otherwise archive the host).
        res = await runStreamingLines(
            server,
            ["zip", "-r", "-y", "-dg", "-ds", ZIP_DOT_SIZE, spec.archive, ...operands],
            onLog,
            { cwd: spec.dir },
        );
        const missing = missingTool(res, "zip", "install it, or pick .tar.gz instead");
        if (missing) {
            throw missing;
        }
    } else {
        const gnu = await isGnuTar(server);
        res = await runStreamingLines(
            server,
            ["tar", ...(gnu ? [`--checkpoint=${TAR_CHECKPOINT}`] : []), "-czvf", spec.archive, ...operands],
            onLog,
            { cwd: spec.dir },
        );
        // GNU tar's 1 is "some files changed while being read" — routine for a
        // folder something is still writing logs into. The archive is complete;
        // the files named in the log hold whatever they had at that moment.
        if (gnu && res.code === 1) {
            onLog?.("Some files changed while they were being read; the archive was kept.", "stderr");
            return;
        }
    }
    if (res.code !== 0) {
        // Don't leave a half-written archive that looks like a finished one.
        await server.run(["rm", "-f", "--", spec.archive]);
        throw failure(res, `Creating ${spec.archive} failed`);
    }
}

export async function extractArchive(
    server: HostAgent,
    spec: { archive: string; dest: string; overwrite: boolean },
    onLog?: OnLog,
): Promise<void> {
    assertAbsolute(spec.archive, "Archive path");
    assertAbsolute(spec.dest, "Destination");
    const reader = archiveReaderFor(spec.archive);
    if (!reader) {
        throw new Error(`Don't know how to extract ${spec.archive} — expected .zip or a tar archive`);
    }

    if (reader === "zip") {
        // Never let unzip ask: with no terminal to answer, its overwrite prompt
        // would stall the run. -o / -n decide up front.
        const res = await runStreamingLines(
            server,
            ["unzip", spec.overwrite ? "-o" : "-n", spec.archive, "-d", spec.dest],
            onLog,
        );
        const missing = missingTool(res, "unzip", "install it to extract .zip files");
        if (missing) {
            throw missing;
        }
        // 1 is unzip's "warnings, but everything was processed" (e.g. a member
        // it refused because its path climbed out with ../) — the warnings are
        // in the log, and the extraction did happen.
        if (res.code !== 0 && res.code !== 1) {
            throw failure(res, `Extracting ${spec.archive} failed`);
        }
        return;
    }

    await server.createDir(spec.dest);
    const heartbeat = await isGnuTar(server) ? [`--checkpoint=${TAR_CHECKPOINT}`] : [];
    // tar reads the compression from the file itself, so one form covers every
    // suffix archiveReaderFor accepts. It overwrites by default; -k keeps what's
    // there and reports each such file instead.
    const res = await runStreamingLines(
        server,
        ["tar", ...heartbeat, ...(spec.overwrite ? [] : ["-k"]), "-xvf", spec.archive],
        onLog,
        { cwd: spec.dest },
    );
    if (res.code !== 0) {
        throw failure(res, `Extracting ${spec.archive} failed`);
    }
}
