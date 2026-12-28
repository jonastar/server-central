import type { StackPermissionIssue } from "@central/shared";
import type { HostAgent } from "../../host-agent";
import { composeConfig, errorText, psByProjectLabel, SAFE_REF_RE } from "./docker";

// Finds folders a stack mounts from the host that its containers can't use.
//
// Docker never changes who owns a bind-mounted folder, and creates a missing one
// as root. An image that runs as another user then can't write its data, which
// shows up as an obscure crash ("unable to open database file") in the app.
//
// Everything here errs towards silence: a service whose user can't be worked out
// is skipped, because a warning about a stack that works teaches people to
// ignore the one about a stack that doesn't.

interface RunUser {
    uid: number;
    /** Every group known to apply. */
    gids: number[];
    /** Group to hand a folder to; null when it isn't known. */
    gid: number | null;
}

interface PathStat {
    uid: number;
    gid: number;
    mode: number;
    kind: "dir" | "file" | "other";
}

/** A container's `/etc/passwd` or `/etc/group`, without running anything in it:
 *  `docker cp` works on stopped containers and on images that have no shell.
 *  It writes a tar stream, whose text content starts after a 512-byte header. */
async function readContainerFile(agent: HostAgent, containerId: string, file: string): Promise<string[][]> {
    const res = await agent.run(["docker", "cp", "-L", `${containerId}:${file}`, "-"]);
    return res.code === 0 ? res.stdout.slice(512).replace(/\0/g, "").split("\n").map((l) => l.split(":")) : [];
}

/** Null when it's root (nothing to check: root in a container ignores modes, and
 *  images that start as root usually fix ownership and then switch user), or
 *  when the user is a name only a container could resolve and there isn't one. */
async function resolveUser(agent: HostAgent, spec: string, groupAdd: string[], containerId: string | undefined): Promise<RunUser | null> {
    const [user, group] = spec.split(":");
    if (!user || user === "root" || user === "0") {
        return null;
    }
    const numeric = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : null);
    let uid = numeric(user);
    let gid = numeric(group);
    const gids = groupAdd.map(numeric).filter((g): g is number => g !== null);
    if (containerId && (uid === null || gid === null)) {
        const passwd = await readContainerFile(agent, containerId, "/etc/passwd");
        const entry = passwd.find((p) => (uid === null ? p[0] === user : p[2] === String(uid)));
        uid ??= numeric(entry?.[2]);
        const groups = await readContainerFile(agent, containerId, "/etc/group");
        if (group) {
            gid ??= numeric(groups.find((g) => g[0] === group)?.[2]);
        } else {
            // Docker's own rule: the passwd entry's group, or root's without one,
            // plus every group that lists the user.
            gid = numeric(entry?.[3]) ?? 0;
            gids.push(...groups.filter((g) => entry && g[3]?.split(",").includes(entry[0])).map((g) => Number(g[2])));
        }
    }
    if (!uid) {
        return null;
    }
    return { uid, gid, gids: gid === null ? gids : [gid, ...gids] };
}

async function statPaths(agent: HostAgent, paths: string[]): Promise<{ found: Map<string, PathStat>; missing: Set<string> }> {
    const found = new Map<string, PathStat>();
    const missing = new Set<string>();
    if (paths.length === 0) {
        return { found, missing };
    }
    // Exits non-zero when any one path is missing, and still prints the rest.
    const res = await agent.run(["stat", "-L", "-c", "%u %g %a %F|%n", "--", ...paths], { env: { LC_ALL: "C" } });
    for (const line of res.stdout.split("\n")) {
        const m = /^(\d+) (\d+) ([0-7]+) ([^|]+)\|(.+)$/.exec(line);
        if (m) {
            const kind = m[4] === "directory" ? "dir" : m[4].startsWith("regular") ? "file" : "other";
            found.set(m[5], { uid: Number(m[1]), gid: Number(m[2]), mode: parseInt(m[3], 8), kind });
        }
    }
    // Told apart from "not allowed to look", which says nothing about the path.
    for (const p of paths) {
        if (!found.has(p) && res.stderr.split("\n").some((l) => l.includes(p) && l.includes("No such file"))) {
            missing.add(p);
        }
    }
    return { found, missing };
}

/** Whether `user` has all of `need` (rwx bits) on the path. Like the kernel, only
 *  the first matching class counts. */
export function hasAccess(user: Pick<RunUser, "uid" | "gids" | "gid">, st: PathStat, need: number): boolean {
    if (user.uid === st.uid) {
        return ((st.mode >> 6) & need) === need;
    }
    if (user.gids.includes(st.gid)) {
        return ((st.mode >> 3) & need) === need;
    }
    // Group unknown: give a folder its group could use the benefit of the doubt.
    if (user.gid === null && ((st.mode >> 3) & need) === need) {
        return true;
    }
    return (st.mode & need) === need;
}

const inside = (dir: string, p: string) => p.startsWith(`${dir.replace(/\/+$/, "")}/`) && !p.split("/").includes("..");

export async function checkMountPermissions(agent: HostAgent, dir: string, composeFile: string, project: string): Promise<StackPermissionIssue[]> {
    const { config } = await composeConfig(agent, dir, composeFile, project);
    const services = Object.entries(config?.services ?? {});
    const mounts = services.flatMap(([service, svc]) => (svc.volumes ?? [])
        .filter((v) => v.type === "bind" && v.source?.startsWith("/") && v.target)
        .map((v) => ({ service, source: v.source!, target: v.target!, readOnly: v.read_only === true })));
    if (mounts.length === 0) {
        return [];
    }
    // Under user-namespace remapping a container's uid isn't the host's uid, so
    // comparing the two would be wrong in both directions.
    const info = await agent.run(["docker", "info", "--format", "{{json .SecurityOptions}}"]);
    if (info.code !== 0 || /name=(userns|rootless)/.test(info.stdout)) {
        return [];
    }

    const containers = new Map((await psByProjectLabel(agent, project)).map((c) => [c.Service, c.ID]));
    const users = new Map<string, RunUser | null>();
    /** Services whose user is a name nothing here could resolve. */
    const unresolved = new Set<string>();
    await Promise.all([...new Set(mounts.map((m) => m.service))].map(async (name) => {
        const svc = config!.services![name];
        let spec = svc.user === undefined || svc.user === null ? "" : String(svc.user);
        if (!spec) {
            // What compose calls the image of a service that only has `build:`.
            const image = svc.image ?? `${project}-${name}`;
            const res = SAFE_REF_RE.test(image)
                ? await agent.run(["docker", "image", "inspect", image, "--format", "{{.Config.User}}"])
                : null;
            if (res?.code !== 0) {
                unresolved.add(name);
                return;
            }
            spec = res.stdout.trim();
        }
        const user = await resolveUser(agent, spec, (svc.group_add ?? []).map(String), containers.get(name));
        users.set(name, user);
        if (!user && !/^(root|0)?(:|$)/.test(spec)) {
            unresolved.add(name);
        }
    }));

    const checked = mounts.filter((m) => users.get(m.service));
    const { found, missing } = await statPaths(agent, [...new Set(checked.map((m) => m.source))]);
    const issues: StackPermissionIssue[] = [];
    for (const m of checked) {
        const user = users.get(m.service)!;
        const st = found.get(m.source);
        let problem: StackPermissionIssue["problem"];
        if (st) {
            // A file only has to be readable: config files are routinely mounted
            // without `:ro` by people who never expect the app to write them.
            const writes = st.kind === "dir" && !m.readOnly;
            const need = st.kind === "dir" ? (writes ? 7 : 5) : 4;
            if (st.kind === "other" || hasAccess(user, st, need)) {
                continue;
            }
            problem = writes ? "not-writable" : "not-readable";
        } else if (missing.has(m.source) && !m.readOnly && !/\.[^/]+$/.test(m.source)) {
            // Docker will create it, as root. Something with an extension was
            // probably meant to be a file, which is a different mistake.
            problem = "missing";
        } else {
            continue;
        }
        // Handing a shared folder to one service takes it from another.
        const shared = mounts.some((o) => o.source === m.source && o.service !== m.service
            && (unresolved.has(o.service) || (users.get(o.service)?.uid ?? user.uid) !== user.uid));
        const blocked = !inside(dir, m.source) ? "outside" : shared ? "shared" : undefined;
        issues.push({
            service: m.service,
            source: m.source,
            target: m.target,
            problem,
            uid: user.uid,
            ...(user.gid !== null ? { gid: user.gid } : {}),
            ...(st ? { owner: { uid: st.uid, gid: st.gid, mode: st.mode.toString(8) } } : {}),
            ...(blocked ? { fixBlocked: blocked } : {}),
        });
    }
    return issues;
}

export function describeIssue(i: StackPermissionIssue): string {
    const who = `${i.service} runs as user ${i.uid}`;
    if (i.problem === "missing") {
        return `${i.source} doesn't exist, so Docker will create it owned by root, but ${who} and won't be able to write to it`;
    }
    return `${who} and can't ${i.problem === "not-writable" ? "write to" : "read"} ${i.source} (owned by ${i.owner?.uid}:${i.owner?.gid}, mode ${i.owner?.mode})`;
}

/** Give one reported path to the user its service runs as. Re-runs the check
 *  rather than trusting the caller, so all this can ever touch is a path inside
 *  the stack's own directory that has a problem right now. Not recursive. */
export async function fixMountPermissions(agent: HostAgent, dir: string, composeFile: string, project: string, source: string): Promise<void> {
    const issue = (await checkMountPermissions(agent, dir, composeFile, project)).find((i) => i.source === source);
    if (!issue) {
        return;
    }
    if (issue.fixBlocked) {
        throw new Error(issue.fixBlocked === "shared"
            ? "Another service mounts this folder as a different user, so it can't be handed to one of them"
            : "Only folders inside the stack's own directory can be changed from here");
    }
    const run = async (...argv: string[]) => {
        const res = await agent.run(argv);
        if (res.code !== 0) {
            throw new Error(errorText(res) || `${argv[0]} failed`);
        }
        return res.stdout;
    };
    if (issue.problem === "missing") {
        await run("mkdir", "-p", "--", source);
    }
    // The check above compared strings; a symlink can still lead out.
    const [realDir, realSource] = (await run("realpath", dir, source)).split("\n");
    if (!realSource || !inside(realDir, realSource)) {
        throw new Error(`${source} is a link to somewhere outside the stack's directory`);
    }
    await run("chown", issue.gid === undefined ? String(issue.uid) : `${issue.uid}:${issue.gid}`, "--", realSource);
    await run("chmod", "u+rwX", "--", realSource);
}
