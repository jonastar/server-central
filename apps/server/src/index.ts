import * as path from "node:path";
import type { ApiEvent, ApiHandlers, CentralApiOperations } from "@central/shared";
import { API_PREFIX, UPLOAD_REQUEST_BYTES, userCan } from "@central/shared";
import { DEFAULT_FORWARDED_HEADER, headerForPeer, parseTrustedProxies, parseTrustedProxiesEnv, resolveClientIp, type TrustedProxyEntry } from "./client-ip";
import { corsHeaders as buildCorsHeaders, originAllowsRequest, resolveAllowedOrigins } from "./cors";
import { ComposeStackStore } from "./features/compose/store";
import { createComposeStacksFeature } from "./features/compose/feature";
import { createAuthFeature } from "./features/auth/feature";
import { CONFIG_DIR, readConfig } from "./config";
import { RoleStore } from "./roles";
import { createDebugFeature } from "./features/debug/feature";
import { createDockerFeature } from "./features/docker/feature";
import { composeApiHandlers, composeHttpRoutes, composeTaskHandlers, defineFeatures, flattenApiHandlers, matchHttpRoute } from "./feature";
import { createFilesFeature } from "./features/files/feature";
import { sweepTempFilesIn } from "./fs-atomic";
import { AuthStore } from "./auth";
import { Fleet } from "./fleet";
import { createNetworkFeature } from "./features/network/feature";
import { AppStore } from "./features/apps/store";
import { createAppsFeature } from "./features/apps/feature";
import { OidcStore } from "./features/oidc/store";
import { RefreshTokenStore } from "./features/oidc/refresh";
import { createOidcFeature } from "./features/oidc/feature";
import { DeviceCodeStore } from "./features/oidc/device";
import { createProcessesFeature } from "./features/processes/feature";
import { ProxyManager } from "./features/proxy/manager";
import { DashboardStore } from "./features/dashboard/store";
import { createDashboardFeature } from "./features/dashboard/feature";
import { FleetSummaryCollector } from "./features/dashboard/fleet-summary";
import { ProxyStore } from "./features/proxy/store";
import { GateStore, ProxyGate } from "./features/proxy/gate";
import { createProxyFeature } from "./features/proxy/feature";
import { createServersFeature } from "./features/servers/feature";
import { createSettingsFeature } from "./features/settings/feature";
import { createSystemdFeature } from "./features/systemd/feature";
import { createSystemUsersFeature } from "./features/system-users/feature";
import { TaskStore } from "./tasks/store";
import { TaskRunner } from "./tasks/runner";
import type { TaskHandlers } from "./tasks/types";
import { createTasksFeature } from "./features/tasks/feature";
import { createTerminalFeature } from "./features/terminal/feature";
import { ensureTls, localIps } from "./tls";
import { discoverWanIp } from "./stun";
import { startNodeServer } from "./node-server";
import { runAgentCli } from "./agent/agent-cli";
import { runAuthCli } from "./auth-cli";
import { serveDevUi, serveStatic, usingDevUi } from "./static";
import { handleRpc, isRpcPath } from "./http/rpc";
import { EventHub, type WsData } from "./http/ws";
import { interruptedUpdateResolver, offerInteractiveInstall, runServerInstallCli } from "./server-install";
import { createZfsFeature } from "./features/zfs/feature";

// This single binary is both the control plane and the host agent. With
// `--agent` it connects to a control plane and runs the managed-host logic
// (never returns); otherwise it falls through and boots the control plane below.
const cliArgs = process.argv.slice(2);
if (cliArgs.includes("--agent")) {
    await runAgentCli(cliArgs);
    process.exit(0);
}

// Self-install as a supervised control-plane service. `--install-server` is the
// scripted path; running the bare binary on a TTY offers the same interactively.
// The installed systemd unit runs with no TTY, so it skips both and boots below.
if (cliArgs.includes("--install-server")) {
    await runServerInstallCli(cliArgs);
    process.exit(0);
}

// Offline account recovery, for the lockout case where the only configured way in
// is unreachable. Reads the account store straight off disk and never boots the
// control plane — see doc/idea_sign_in_methods.md §1.
if (cliArgs.includes("--reset-password")) {
    await runAuthCli(cliArgs);
    process.exit(0);
}
if (cliArgs.length === 0 && process.stdin.isTTY && await offerInteractiveInstall()) {
    process.exit(0);
}

// The event hub owns the `/events` socket set; it can't be built until the fleet
// and task store exist, so `broadcast` delegates through this binding. Nothing
// can be pushed before boot finishes anyway — there are no subscribers yet.
let hub: EventHub | undefined;

function broadcast(event: ApiEvent): void {
    hub?.broadcast(event);
}

// Clear temp files abandoned by a previous run that was killed between write and
// rename (a crash, a self-update, power loss). Nothing in the data dir is in use
// yet, and only files older than the sweeper's grace period are touched, so this
// is safe even if another instance happens to share the directory.
await sweepTempFilesIn([CONFIG_DIR, path.join(CONFIG_DIR, "agent-binaries")], "cleanup");

const fleet = new Fleet(
    (serverId, snapshot) => broadcast({ kind: "metrics", data: { serverId, snapshot } }),
    (servers) => broadcast({ kind: "serversUpdate", data: servers }),
);
await fleet.init();

// Roles load first: computing a user's effective permissions resolves their role
// ids, and that happens on every authenticated request.
const roleStore = new RoleStore();
await roleStore.init();

const auth = new AuthStore(roleStore);
await auth.init();

const stackStore = new ComposeStackStore(fleet);

const wanIp = await discoverWanIp();
if (wanIp) {
    console.log(`Discovered WAN IP: ${wanIp}`);
}

// Leaf cert covers the addresses agents actually connect to (LAN, WAN, domain);
// the CA underneath it is the agents' stable trust anchor.
const tlsDir = path.join(CONFIG_DIR, "tls");
const startupConfig = await readConfig();
const tls = await ensureTls(tlsDir, { domain: startupConfig.domain ?? null, wanIp, lanIps: localIps() });

const nodeServer = await startNodeServer(
    fleet,
    tls,
    wanIp,
    (serverId, snapshot) => broadcast({ kind: "metrics", data: { serverId, snapshot } }),
    tlsDir,
);

/**
 * Proxies whose forwarded header we believe, and the header each one writes.
 *
 * Editable from Settings and applied live, like the CORS allowlist — but the
 * environment wins outright when set, and `trustedProxiesLocked` tells the UI to
 * present it read-only rather than accepting a save the env would override.
 */
const envTrustedProxies = process.env.SC_TRUSTED_PROXIES
    ? parseTrustedProxiesEnv(process.env.SC_TRUSTED_PROXIES)
    : null;
export const trustedProxiesLocked = envTrustedProxies !== null;

/** Header used for a proxy whose entry doesn't name one of its own. */
const forwardedHeader = (process.env.SC_FORWARDED_HEADER || startupConfig.forwardedHeader || DEFAULT_FORWARDED_HEADER).trim().toLowerCase();

let trustedProxies = parseTrustedProxies([]);

function applyTrustedProxies(configured: TrustedProxyEntry[]): void {
    trustedProxies = parseTrustedProxies(envTrustedProxies ?? configured);
    console.log(trustedProxies.length > 0
        ? `Trusting forwarded headers from ${trustedProxies.length} configured proxy range(s); default header ${forwardedHeader}`
        : "Not trusting any forwarded headers (client IP is the direct peer)");
}
applyTrustedProxies(startupConfig.trustedProxies ?? []);

const oidcStore = new OidcStore();
const appStore = new AppStore();
const refreshStore = new RefreshTokenStore();
// Pending device authorizations, unlike the three above, are in-memory only —
// worthless five minutes after they are made, so there is no data directory to
// hand them and a restart mid-pairing costs one button press on the device.
const deviceStore = new DeviceCodeStore();
// Deleting an account or resetting its password must take its app access with
// it; without this the browser session goes and an app holding a refresh token
// keeps minting access tokens for it.
//
// The proxy gate's per-host sessions go the same way, and also die with the SC
// session they were minted from when that one is signed out or revoked.
const gateStore = new GateStore();
auth.onUserCredentialsRevoked(async (userId) => {
    await refreshStore.revokeForUser(userId);
    await gateStore.revokeForUser(userId);
});
auth.onSessionEnded((sessionId) => gateStore.revokeForParent(sessionId));
const dashboardStore = new DashboardStore();
const fleetSummary = new FleetSummaryCollector(fleet, { registeredStacks: () => stackStore.list() });
const proxyStore = new ProxyStore();
const httpPort = Number(process.env.PORT) || 4141;
const proxyManager = new ProxyManager(fleet, proxyStore, appStore, httpPort);
const proxyGate = new ProxyGate({
    routes: () => proxyStore.routes,
    store: gateStore,
    auth,
    apps: appStore,
    primaryUrl: async () => (await readConfig()).primaryUrl ?? null,
});

// ---- Features -------------------------------------------------------------------
//
// Two batches, for one ordering reason: features own the task kinds, so their
// registry has to exist before the TaskRunner that dispatches them, while the
// `tasks` feature *takes* that runner and so must come after it. It is the only
// feature in the second batch. Boot order stays this explicit, hand-written
// sequence rather than a resolved dependency graph — see
// doc/idea_feature_convention.md §4.
//
// Both registries go through `defineFeatures` rather than being plain arrays, so
// each element keeps its declared operations and task kinds — that's what the
// compose* helpers union to prove the protocol is fully covered.
const baseFeatures = defineFeatures(
    createComposeStacksFeature(stackStore, fleet),
    createDockerFeature(fleet, stackStore),
    createZfsFeature(fleet),
    createSystemdFeature(fleet),
    createSystemUsersFeature(fleet, auth),
    createFilesFeature(fleet),
    createProcessesFeature(fleet),
    createNetworkFeature(fleet),
    createTerminalFeature(),
    createDebugFeature(),
    createAuthFeature(auth, roleStore),
    createAppsFeature(appStore, oidcStore, proxyStore),
    createOidcFeature(oidcStore, auth, appStore, refreshStore, deviceStore),
    createDashboardFeature(dashboardStore, fleetSummary),
    createProxyFeature(proxyManager, proxyStore, proxyGate, gateStore, auth),
    createServersFeature(fleet, nodeServer),
    createSettingsFeature(nodeServer, oidcStore, applyAllowedOrigins, applyTrustedProxies, trustedProxiesLocked),
);

const taskStore = new TaskStore();
// A self-update leaves its run `running` for the next process — this one — to
// settle, which has to happen here, before the first socket sees the history.
await taskStore.init(await interruptedUpdateResolver());

hub = new EventHub(fleet);

// Typed as the full `TaskHandlers`, so a new kind in the `TaskSpec` union won't
// compile until some feature handles it — the guarantee this composition exists for.
const allTaskHandlers: TaskHandlers = composeTaskHandlers(baseFeatures);
const taskRunner = new TaskRunner(
    taskStore,
    fleet,
    (run) => broadcast({ kind: "taskUpdate", data: run }),
    (taskId, line) => broadcast({ kind: "taskLog", data: { taskId, lines: [line] } }),
    allTaskHandlers,
);

const features = defineFeatures(...baseFeatures, createTasksFeature(taskRunner, taskStore));
for (const f of features) await f.init?.({ configDir: CONFIG_DIR, broadcast });

// Same completeness check on the API side: this assignment is what fails, naming
// the missing `handle*` methods, if an operation in `CentralApiOperations` has no
// feature claiming it.
const handler: ApiHandlers<CentralApiOperations> = composeApiHandlers(features);

// One flat `Map` keyed by `"<namespace>/<operation>"` — the dispatcher's whole
// routing table, and the only thing a request path can resolve against.
const apiTable = flattenApiHandlers(handler);

// Raw (non-RPC) endpoints features own — OIDC's discovery/JWKS/token/userinfo
// today. Matched before the RPC prefix and before static assets.
const httpRoutes = composeHttpRoutes(features);



/**
 * Origins allowed to read API responses cross-origin.
 *
 * Unlike bindHost/trustedProxies above this is *not* frozen at startup: it's
 * editable from Settings, and a control that only takes effect after a restart is
 * a control that looks broken. `applyAllowedOrigins` is handed to the settings
 * feature, which calls it after persisting.
 *
 * `SC_ALLOWED_ORIGINS` still wins when set — an install configured by unit file or
 * container env shouldn't have that quietly overwritten from the web UI.
 */
const envAllowedOrigins = process.env.SC_ALLOWED_ORIGINS?.split(",");
let allowedOrigins: string[] = [];

function applyAllowedOrigins(configured: string[], primaryUrl: string | null): void {
    allowedOrigins = resolveAllowedOrigins(envAllowedOrigins ?? configured, primaryUrl);
    console.log(allowedOrigins.length > 0
        ? `CORS restricted to: ${allowedOrigins.join(", ")}`
        : "CORS: allowing any origin (no allowed origins configured)");
}
applyAllowedOrigins(startupConfig.allowedOrigins ?? [], startupConfig.primaryUrl ?? null);

/** `Access-Control-*` headers for this request — see cors.ts. */
function corsFor(req: Request): Record<string, string> {
    return buildCorsHeaders(req.headers.get("origin"), allowedOrigins);
}

/**
 * Whether this request's `Origin` lets us act on it — see cors.ts. CORS headers
 * only decide who may *read* a reply; this is what stops a cross-origin page
 * getting a state-changing call through in the first place.
 *
 * The hosts it may claim to be are the `Host` it arrived on plus any
 * `X-Forwarded-Host` a front end wrote (comma-separated when several did).
 */
function originAllowed(req: Request): boolean {
    const forwarded = (req.headers.get("x-forwarded-host") ?? "").split(",");
    return originAllowsRequest(req.headers.get("origin"), [req.headers.get("host"), ...forwarded], allowedOrigins);
}

/** The address to attribute a request to — see client-ip.ts. The header is chosen
 *  per peer, so two front ends writing different headers both resolve correctly. */
function clientIp(req: Request, serverCtx: { requestIP(req: Request): { address: string } | null }): string | null {
    const peer = serverCtx.requestIP(req)?.address ?? null;
    const header = headerForPeer(peer, trustedProxies, forwardedHeader);
    return resolveClientIp(peer, req.headers.get(header), trustedProxies, header);
}


// ---- HTTP / WebSocket ----------------------------------------------------------

// The largest body any request may carry — one slice of an upload, plus framing.
// Not the largest file: a file is uploaded as however many slices it takes, so
// there is no per-file limit to size this against any more.
//
// It has to be set at all because Bun's ~128MB default would 413 a large body
// before the request reached a handler that could judge it. And it is deliberately
// close to UPLOAD_REQUEST_BYTES rather than generous, because it is also the real
// bound on what one upload can cost this process: `req.body` does not push
// backpressure down to TCP, so a sender that outruns the reader has its unread
// body buffered by Bun. Bounding the request is what bounds that buffer — and why
// a file of any size can now be uploaded in flat memory.
const MAX_REQUEST_BODY_BYTES = UPLOAD_REQUEST_BYTES + 16 * 1024 * 1024;

// Unset binds every interface. Behind a TLS-terminating proxy on the same host,
// setting this to 127.0.0.1 keeps the plaintext port off the network entirely.
const bindHost = process.env.SC_BIND || startupConfig.bindHost;

const server = Bun.serve<WsData>({
    port: httpPort,
    ...(bindHost ? { hostname: bindHost } : {}),
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    async fetch(req, serverCtx) {
        const url = new URL(req.url);
        const corsHeaders = corsFor(req);

        if (req.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: corsHeaders });
        }

        const route = matchHttpRoute(httpRoutes, req.method, url.pathname);
        if (route) {
            return route.handle(req, corsHeaders, { clientIp: clientIp(req, serverCtx) });
        }

        // WebSocket channels carry the bearer token as a query param, since
        // browsers can't set Authorization headers on WS upgrades.
        if (url.pathname === `${API_PREFIX}/events` || url.pathname === `${API_PREFIX}/terminal`) {
            const user = await auth.authenticate(url.searchParams.get("token"));
            if (!user) {
                return new Response("Unauthorized", { status: 401, headers: corsHeaders });
            }
            // The terminal isn't an RPC operation, so it can't declare a node on a
            // feature — it's gated here instead. `panel.terminal` is sensitive, so
            // no wildcard reaches it; the host-user mapping check in
            // openTerminalShell still applies on top of this.
            if (url.pathname === `${API_PREFIX}/terminal` && !userCan(user, "panel.terminal")) {
                return new Response("Forbidden", { status: 403, headers: corsHeaders });
            }

            if (url.pathname === `${API_PREFIX}/events`) {
                if (serverCtx.upgrade(req, { data: { channel: "events", user } satisfies WsData })) {
                    return undefined as unknown as Response;
                }
                return new Response("Upgrade failed", { status: 400, headers: corsHeaders });
            }
            const serverId = url.searchParams.get("serverId");
            if (!serverId) {
                return Response.json({ error: "serverId required" }, { status: 400, headers: corsHeaders });
            }
            const containerId = url.searchParams.get("containerId");
            const data: WsData = { channel: "terminal", serverId, containerId, user, shell: null };
            if (serverCtx.upgrade(req, { data })) {
                return undefined as unknown as Response;
            }
            return new Response("Upgrade failed", { status: 400, headers: corsHeaders });
        }

        if (isRpcPath(url.pathname)) {
            return handleRpc(req, url, corsHeaders, {
                table: apiTable,
                auth,
                originAllowed,
                clientIp: (r) => clientIp(r, serverCtx),
            });
        }

        // Anything the control plane doesn't own is the UI. That rule is the same
        // in both builds, which is the point: a release build answers it from the
        // SPA embedded above, dev forwards it to the Vite dev server. Neither
        // needs a list of paths kept in sync by hand — everything up to here was
        // ours, everything past it is not.
        if (req.method === "GET" || req.method === "HEAD") {
            // An explicit SC_DEV_UI_ORIGIN wins even over an embedded SPA, so a
            // release binary can be pointed at a dev server — which is what the
            // e2e lab's containerized control plane would otherwise have no way
            // to do. Absent that, embedded assets serve themselves and a source
            // checkout forwards to Vite.
            if (usingDevUi()) {
                return serveDevUi(req);
            }
            const asset = serveStatic(url.pathname);
            if (asset) {
                return asset;
            }
        }

        return Response.json({ error: "Not found" }, { status: 404, headers: corsHeaders });
    },
    websocket: hub.handler(),
});

console.log(`Server Central backend running at http://${bindHost ?? "localhost"}:${server.port}`);
