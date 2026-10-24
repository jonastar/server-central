import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { archiveReaderFor, archiveStem } from "@central/shared";
import type { ExecOptions, ExecResult, HostAgent } from "../../src/host-agent";
import { createArchive, extractArchive } from "../../src/features/files/archive";

// Packing and unpacking run the host's own zip/unzip/tar, so a wrong flag only
// shows up when the tool reads it. These run the argv for real, against a
// scratch folder, through an agent stand-in that spawns locally — what the
// agent's argv exec does on the host, minus the socket.

async function spawnLocal(argv: readonly string[], opts?: ExecOptions, onChunk?: (s: "stdout" | "stderr", d: string) => void): Promise<ExecResult> {
    let proc;
    try {
        proc = Bun.spawn([...argv], { cwd: opts?.cwd, stdout: "pipe", stderr: "pipe" });
    } catch (e) {
        return { stdout: "", stderr: String(e), code: 127 };
    }
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    if (stdout) {
        onChunk?.("stdout", stdout);
    }
    if (stderr) {
        onChunk?.("stderr", stderr);
    }
    return { stdout, stderr, code };
}

const localAgent = {
    run: (argv: readonly string[], opts?: ExecOptions) => spawnLocal(argv, opts),
    runStream: (argv: readonly string[], onChunk: (s: "stdout" | "stderr", d: string) => void, opts?: ExecOptions) => spawnLocal(argv, opts, onChunk),
    createDir: async (p: string) => { await fs.mkdir(p, { recursive: true }); },
} as unknown as HostAgent;

const hasZip = Bun.which("zip") !== null && Bun.which("unzip") !== null;

let root: string;

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "sc-archive-"));
    await fs.mkdir(path.join(root, "src/site/assets"), { recursive: true });
    await fs.writeFile(path.join(root, "src/site/index.html"), "<h1>hi</h1>");
    await fs.writeFile(path.join(root, "src/site/assets/app.js"), "console.log(1)");
    await fs.writeFile(path.join(root, "src/notes.txt"), "notes");
    await fs.writeFile(path.join(root, "src/-dash.txt"), "looks like an option");
});

afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
});

const read = (p: string) => fs.readFile(path.join(root, p), "utf8");

test("names are recognised by suffix, and the stem drops the whole suffix", () => {
    expect(archiveReaderFor("a.zip")).toBe("zip");
    expect(archiveReaderFor("a.TAR.GZ")).toBe("tar");
    expect(archiveReaderFor("a.tgz")).toBe("tar");
    expect(archiveReaderFor("a.tar.zst")).toBe("tar");
    expect(archiveReaderFor("a.gz")).toBeNull();
    expect(archiveReaderFor("notes.txt")).toBeNull();
    expect(archiveStem("site.tar.gz")).toBe("site");
    expect(archiveStem("site.zip")).toBe("site");
    expect(archiveStem(".zip")).toBe(".zip");
});

for (const format of ["zip", "tar.gz"] as const) {
    test.skipIf(format === "zip" && !hasZip)(`${format}: a selection round-trips, member paths relative to its folder`, async () => {
        const archive = path.join(root, `out.${format}`);
        const logged: string[] = [];
        await createArchive(localAgent, {
            dir: path.join(root, "src"), names: ["site", "notes.txt", "-dash.txt"], archive, format,
        }, (t) => logged.push(t));
        expect(logged.join("\n")).toContain("index.html");

        const dest = path.join(root, "unpacked");
        await extractArchive(localAgent, { archive, dest, overwrite: false });
        expect(await read("unpacked/site/index.html")).toBe("<h1>hi</h1>");
        expect(await read("unpacked/site/assets/app.js")).toBe("console.log(1)");
        expect(await read("unpacked/notes.txt")).toBe("notes");
        expect(await read("unpacked/-dash.txt")).toBe("looks like an option");
    });

    test.skipIf(format === "zip" && !hasZip)(`${format}: an existing archive is refused, not appended to`, async () => {
        const archive = path.join(root, `taken.${format}`);
        await fs.writeFile(archive, "not an archive");
        await expect(createArchive(localAgent, {
            dir: path.join(root, "src"), names: ["notes.txt"], archive, format,
        })).rejects.toThrow("already exists");
        expect(await fs.readFile(archive, "utf8")).toBe("not an archive");
    });

    test.skipIf(format === "zip" && !hasZip)(`${format}: overwrite decides whether existing files are replaced`, async () => {
        const archive = path.join(root, `o.${format}`);
        await createArchive(localAgent, { dir: path.join(root, "src"), names: ["notes.txt"], archive, format });
        const dest = path.join(root, "into");
        await fs.mkdir(dest);
        await fs.writeFile(path.join(dest, "notes.txt"), "mine");

        // Kept: unzip -n skips quietly; tar -k reports the clash, which fails the run.
        await extractArchive(localAgent, { archive, dest, overwrite: false }).catch(() => {});
        expect(await read("into/notes.txt")).toBe("mine");

        await extractArchive(localAgent, { archive, dest, overwrite: true });
        expect(await read("into/notes.txt")).toBe("notes");
    });
}

test("a failed pack leaves no half-written archive behind", async () => {
    const archive = path.join(root, "broken.tar.gz");
    await expect(createArchive(localAgent, {
        dir: path.join(root, "src"), names: ["does-not-exist"], archive, format: "tar.gz",
    })).rejects.toThrow();
    expect(await fs.stat(archive).then(() => true, () => false)).toBe(false);
});

test("names that would reach outside the folder are refused before anything runs", async () => {
    for (const bad of ["../etc", "a/b", "..", ".", ""]) {
        await expect(createArchive(localAgent, {
            dir: path.join(root, "src"), names: [bad], archive: path.join(root, "x.zip"), format: "zip",
        })).rejects.toThrow("Invalid entry name");
    }
});

test("an archive's name has to match its format", async () => {
    await expect(createArchive(localAgent, {
        dir: path.join(root, "src"), names: ["notes.txt"], archive: path.join(root, "x.tar.gz"), format: "zip",
    })).rejects.toThrow("should end in .zip");
});

test("something that isn't an archive by name isn't extracted", async () => {
    await expect(extractArchive(localAgent, {
        archive: path.join(root, "src/notes.txt"), dest: path.join(root, "x"), overwrite: false,
    })).rejects.toThrow("Don't know how to extract");
});
