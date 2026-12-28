import { expect, test } from "bun:test";
import { checkMountPermissions, fixMountPermissions } from "../../src/features/docker/mount-permissions";
import type { HostAgent } from "../../src/host-agent";

const DIR = "/srv/site";
const tar = (text: string) => "h".repeat(512) + text + "\0".repeat(100);

interface Host {
    services: Record<string, unknown>;
    /** path → `stat` prefix, e.g. "0 0 755 directory". Absent = missing. */
    paths?: Record<string, string>;
    imageUser?: string;
    container?: boolean;
    security?: string;
    real?: string;
}

function host(h: Host): { agent: HostAgent; ran: string[] } {
    const ran: string[] = [];
    const run = async (argv: string[]) => {
        const cmd = argv.join(" ");
        ran.push(cmd);
        const ok = (stdout: string) => ({ stdout, stderr: "", code: 0 });
        if (cmd.includes(" config ")) return ok(JSON.stringify({ services: h.services }));
        if (cmd.startsWith("docker info")) return ok(h.security ?? '["name=seccomp"]');
        if (cmd.startsWith("docker ps")) return ok(h.container ? JSON.stringify({ ID: "c1", Labels: "com.docker.compose.service=web" }) : "");
        if (cmd.startsWith("docker image inspect")) return h.imageUser === undefined ? { stdout: "", stderr: "No such image", code: 1 } : ok(`${h.imageUser}\n`);
        if (cmd.includes("/etc/passwd")) return ok(tar("root:x:0:0::/:\nnode:x:1000:1000::/:\n"));
        if (cmd.includes("/etc/group")) return ok(tar("root:x:0:\nmedia:x:990:node\n"));
        if (argv[0] === "stat") {
            const asked = argv.slice(argv.indexOf("--") + 1);
            const missing = asked.filter((p) => !h.paths?.[p]);
            return {
                stdout: asked.filter((p) => h.paths?.[p]).map((p) => `${h.paths![p]}|${p}`).join("\n"),
                stderr: missing.map((p) => `stat: cannot statx '${p}': No such file or directory`).join("\n"),
                code: missing.length ? 1 : 0,
            };
        }
        if (argv[0] === "realpath") return ok(`${DIR}\n${h.real ?? argv[2]}\n`);
        return ok("");
    };
    return { agent: { run } as unknown as HostAgent, ran };
}

const web = (over: object = {}, source = `${DIR}/data`, vol: object = {}) =>
    ({ web: { image: "site", volumes: [{ type: "bind", source, target: "/data", ...vol }], ...over } });
const check = (h: Host) => checkMountPermissions(host(h).agent, DIR, "compose.yaml", "site");
const ROOT_DIR = { [`${DIR}/data`]: "0 0 755 directory" };

test("reports a root-owned folder under an image that runs as nobody", async () => {
    expect(await check({ services: web(), imageUser: "65534:65534", paths: ROOT_DIR })).toEqual([{
        service: "web", source: `${DIR}/data`, target: "/data", problem: "not-writable",
        uid: 65534, gid: 65534, owner: { uid: 0, gid: 0, mode: "755" },
    }]);
});

test("reports a folder Docker would create as root, but not a missing file", async () => {
    expect((await check({ services: web(), imageUser: "65534" }))[0]).toMatchObject({ problem: "missing", uid: 65534 });
    expect(await check({ services: web({}, `${DIR}/app.yml`), imageUser: "65534" })).toEqual([]);
});

test("stays quiet when it works or can't be known", async () => {
    const paths = ROOT_DIR;
    expect(await check({ services: web(), imageUser: "", paths })).toEqual([]);
    expect(await check({ services: web({ user: "0:0" }), imageUser: "65534", paths })).toEqual([]);
    expect(await check({ services: web(), paths })).toEqual([]);
    expect(await check({ services: web(), imageUser: "node", paths })).toEqual([]);
    expect(await check({ services: web(), imageUser: "65534", paths, security: '["name=userns"]' })).toEqual([]);
    expect(await check({ services: web({}, `${DIR}/data`, { read_only: true }), imageUser: "65534", paths })).toEqual([]);
    expect(await check({ services: web(), imageUser: "65534", paths: { [`${DIR}/data`]: "65534 0 700 directory" } })).toEqual([]);
    expect(await check({ services: web(), imageUser: "65534", paths: { [`${DIR}/data`]: "0 0 644 regular file" } })).toEqual([]);
    expect(await check({ services: web(), imageUser: "65534", paths: { [`${DIR}/data`]: "0 990 660 socket" } })).toEqual([]);
});

test("resolves a named user and its groups from the container", async () => {
    const h = { services: web(), imageUser: "node", container: true };
    expect((await check({ ...h, paths: ROOT_DIR }))[0]).toMatchObject({ uid: 1000, gid: 1000 });
    // node is in `media`, which can write here.
    expect(await check({ ...h, paths: { [`${DIR}/data`]: "0 990 775 directory" } })).toEqual([]);
});

test("won't hand over folders outside the stack or shared with another user", async () => {
    expect((await check({ services: web({}, "/mnt/media"), imageUser: "65534", paths: { "/mnt/media": "1000 1000 755 directory" } }))[0].fixBlocked).toBe("outside");
    const two = { ...web({ user: "1000" }), other: { image: "o", user: "2000", volumes: [{ type: "bind", source: `${DIR}/data`, target: "/x" }] } };
    expect((await check({ services: two, paths: ROOT_DIR })).map((i) => i.fixBlocked)).toEqual(["shared", "shared"]);
});

test("fix changes only a reported path, and never through a link out of the stack", async () => {
    const h = { services: web(), imageUser: "65534:65534", paths: ROOT_DIR };
    const good = host(h);
    await fixMountPermissions(good.agent, DIR, "compose.yaml", "site", `${DIR}/data`);
    expect(good.ran.filter((c) => /^ch/.test(c))).toEqual([`chown 65534:65534 -- ${DIR}/data`, `chmod u+rwX -- ${DIR}/data`]);

    const other = host(h);
    await fixMountPermissions(other.agent, DIR, "compose.yaml", "site", "/etc");
    expect(other.ran.some((c) => /^ch/.test(c))).toBe(false);

    const link = host({ ...h, real: "/etc" });
    await expect(fixMountPermissions(link.agent, DIR, "compose.yaml", "site", `${DIR}/data`)).rejects.toThrow("outside");
    expect(link.ran.some((c) => /^ch/.test(c))).toBe(false);
});
