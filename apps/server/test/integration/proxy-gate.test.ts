import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ProxyRoute, UserInfo } from "@central/shared";
import { GATE_CALLBACK_PATH, GATE_COOKIE, GATE_VERIFY_PATH } from "@central/shared";
import { AuthStore } from "../../src/auth";
import { RoleStore } from "../../src/roles";
import { AppStore } from "../../src/features/apps/store";
import { GateStore, ProxyGate, routeForRequest } from "../../src/features/proxy/gate";

// The gate is the security kernel of forward auth: everything Caddy lets
// through, it let through because `verify` said 2xx. These drive the whole
// handshake the way a browser and Caddy would — subrequest, /gate ticket,
// callback cookie, subrequest again — against real stores.

const PRIMARY = "https://central.example.com";

describe("proxy sign-in gate", () => {
    let dir: string;
    let auth: AuthStore;
    let apps: AppStore;
    let store: GateStore;
    let gate: ProxyGate;
    let routes: ProxyRoute[];
    let owner: { token: string; user: UserInfo };
    let bob: UserInfo;
    let immichId: string;

    beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), "sc-gate-test-"));
        const roles = new RoleStore(dir);
        await roles.init();
        auth = new AuthStore(roles, dir);
        await auth.init();
        apps = new AppStore(dir);
        await apps.init();
        store = new GateStore(dir);
        await store.init();
        auth.onSessionEnded((id) => store.revokeForParent(id));

        owner = await auth.setupOwner("alice", "supersecret");
        bob = await auth.addUser("bob", "supersecret", []);
        immichId = (await apps.create("Immich", "immich", ["user", "admin"])).id;

        routes = [{
            id: "r-photos",
            host: "photos.example.com",
            enabled: true,
            target: { kind: "hostPort", nodeId: "n", port: 2283, scheme: "http" },
            auth: { appId: immichId, requirePermissions: [], bypassPaths: ["/api"], forwardIdentity: true },
        }, {
            id: "r-open",
            host: "open.example.com",
            enabled: true,
            target: { kind: "hostPort", nodeId: "n", port: 80, scheme: "http" },
        }];
        gate = new ProxyGate({ routes: () => routes, store, auth, apps, primaryUrl: async () => PRIMARY });
    });

    afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });

    /** Caddy's forward-auth subrequest for a request to photos.example.com. */
    function verify(cookie: string | null, { method = "GET", uri = "/albums", routeId = "r-photos", host = "photos.example.com" } = {}) {
        return gate.verify(new Request(`http://10.0.0.2:4141${GATE_VERIFY_PATH}?route=${routeId}`, {
            headers: {
                host,
                "x-forwarded-method": method,
                "x-forwarded-uri": uri,
                ...(cookie ? { cookie } : {}),
            },
        }));
    }

    /** /gate → ticket → callback, returning the cookie pair the browser keeps. */
    async function signIn(user: UserInfo, token: string | null, rd = "https://photos.example.com/albums?x=1"): Promise<{ cookie: string; location: string | null }> {
        const { redirectUrl } = gate.issueTicket(rd, user, auth.sessionIdFor(token));
        const cb = new URL(redirectUrl);
        expect(cb.origin).toBe("https://photos.example.com");
        expect(cb.pathname).toBe(GATE_CALLBACK_PATH);
        const res = await gate.callback(new Request(`http://10.0.0.2:4141${cb.pathname}${cb.search}`, { headers: { host: cb.host } }));
        expect(res.status).toBe(302);
        const setCookie = res.headers.get("set-cookie")!;
        // Host-only: no Domain, and the prefix the browser enforces that on.
        expect(setCookie.startsWith(`${GATE_COOKIE}=`)).toBe(true);
        expect(setCookie).toContain("Secure");
        expect(setCookie).toContain("HttpOnly");
        expect(setCookie).not.toMatch(/Domain=/i);
        return { cookie: setCookie.split(";")[0], location: res.headers.get("location") };
    }

    test("no cookie: a navigation is sent to the gate with where it was going", async () => {
        const res = await verify(null);
        expect(res.status).toBe(302);
        const location = new URL(res.headers.get("location")!);
        expect(`${location.origin}${location.pathname}`).toBe(`${PRIMARY}/gate`);
        expect(location.searchParams.get("rd")).toBe("https://photos.example.com/albums");
    });

    test("no cookie: a non-navigation gets 401, not a login redirect it can't follow", async () => {
        expect((await verify(null, { method: "POST" })).status).toBe(401);
    });

    test("full handshake: ticket → cookie → the request passes with identity", async () => {
        const { cookie, location } = await signIn(owner.user, owner.token);
        // Lands back on the original path, query included.
        expect(location).toBe("/albums?x=1");

        const res = await verify(cookie);
        expect(res.status).toBe(200);
        expect(res.headers.get("remote-user")).toBe("alice");
        // The owner's `*` expands to the App's declared roles, as in OIDC.
        expect(res.headers.get("remote-groups")).toBe("app.immich.admin,app.immich.user");
    });

    test("tickets are single use and bound to their host", async () => {
        const { redirectUrl } = gate.issueTicket("https://photos.example.com/", owner.user, null);
        const cb = new URL(redirectUrl);
        // Redeemed on another host: refused, and spent anyway.
        const wrongHost = await gate.callback(new Request(`http://x${cb.pathname}${cb.search}`, { headers: { host: "evil.example.com" } }));
        expect(wrongHost.status).toBe(400);
        const replay = await gate.callback(new Request(`http://x${cb.pathname}${cb.search}`, { headers: { host: cb.host } }));
        expect(replay.status).toBe(400);
    });

    test("a cookie minted for one host is not valid on another", async () => {
        routes.push({ ...routes[0], id: "r-files", host: "files.example.com" });
        const { cookie } = await signIn(owner.user, owner.token);
        expect((await verify(cookie, { routeId: "r-files", host: "files.example.com" })).status).toBe(302);
    });

    test("signed in without the App's grant: 403, and no ticket", async () => {
        const { token } = await auth.login("bob", "supersecret");
        expect(gate.describe("https://photos.example.com/", bob).allowed).toBe(false);
        expect(() => gate.issueTicket("https://photos.example.com/", bob, auth.sessionIdFor(token))).toThrow(/no access to Immich/);

        // Granted any role under the App → admitted.
        await auth.setPermissions(bob.id, ["app.immich.user"]);
        const granted = auth.getUserById(bob.id)!;
        const { cookie } = await signIn(granted, token);
        expect((await verify(cookie)).status).toBe(200);

        // Revoked → the very next request is refused; re-evaluated per request.
        await auth.setPermissions(bob.id, []);
        expect((await verify(cookie)).status).toBe(403);
    });

    test("signing out of SC ends the gate sessions minted from that session", async () => {
        const { cookie } = await signIn(owner.user, owner.token);
        expect((await verify(cookie)).status).toBe(200);
        await auth.logout(owner.token);
        expect((await verify(cookie)).status).toBe(302);
    });

    test("rd must be a gated route — the gate page is not an open redirect", () => {
        expect(() => gate.issueTicket("https://evil.example.net/", owner.user, null)).toThrow(/isn't a sign-in protected route/);
        expect(() => gate.issueTicket("https://open.example.com/", owner.user, null)).toThrow(/isn't a sign-in protected route/);
        expect(() => gate.issueTicket("http://photos.example.com/", owner.user, null)).toThrow(/isn't a sign-in protected route/);
        expect(() => gate.issueTicket("javascript:alert(1)", owner.user, null)).toThrow();
    });

    test("fails closed: unknown route, ungated route, or a linked App that's gone", async () => {
        const { cookie } = await signIn(owner.user, owner.token);
        expect((await verify(cookie, { routeId: "nope" })).status).toBe(403);
        expect((await verify(cookie, { routeId: "r-open", host: "open.example.com" })).status).toBe(403);

        routes[0] = { ...routes[0], auth: { ...routes[0].auth!, appId: "deleted-app" } };
        expect((await verify(cookie)).status).toBe(403);
    });

    test("empty policy admits any signed-in user", async () => {
        routes[0] = { ...routes[0], auth: { requirePermissions: [], bypassPaths: [], forwardIdentity: false } };
        const { token } = await auth.login("bob", "supersecret");
        const { cookie } = await signIn(bob, token);
        expect((await verify(cookie)).status).toBe(200);
    });

    test("gate sessions survive a restart, stored only as digests", async () => {
        const { cookie } = await signIn(owner.user, owner.token);
        const raw = await fs.readFile(path.join(dir, "gate-sessions.json"), "utf8");
        expect(raw).not.toContain(cookie.split("=")[1]);

        store = new GateStore(dir);
        await store.init();
        gate = new ProxyGate({ routes: () => routes, store, auth, apps, primaryUrl: async () => PRIMARY });
        expect((await verify(cookie)).status).toBe(200);
    });
});

test("routeForRequest picks the route Caddy would: longest prefix, catch-all last", () => {
    const mk = (id: string, pathPrefix?: string): ProxyRoute => ({
        id, host: "a.example.com", enabled: true, ...(pathPrefix ? { pathPrefix } : {}),
        target: { kind: "hostPort", nodeId: "n", port: 1, scheme: "http" },
    });
    const routes = [mk("root"), mk("api", "/api"), mk("v2", "/api/v2")];
    expect(routeForRequest(routes, "a.example.com", "/api/v2/x")?.id).toBe("v2");
    expect(routeForRequest(routes, "a.example.com", "/api")?.id).toBe("api");
    expect(routeForRequest(routes, "a.example.com", "/apix")?.id).toBe("root");
    expect(routeForRequest(routes, "b.example.com", "/")).toBeNull();
});
