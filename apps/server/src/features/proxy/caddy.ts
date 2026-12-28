import type { ProxyConfig, ProxyContainerStatus, ProxyRoute, ProxyRouteTarget } from "@central/shared";
import { GATE_CALLBACK_PATH, GATE_COOKIE, GATE_VERIFY_PATH, PROXY_NETWORK } from "@central/shared";

/** Pinned to the minor so a redeploy picks up patch releases only. */
export const PROXY_IMAGE = "caddy:2.10";
export const PROXY_CONTAINER = "sc-proxy";
export const PROXY_LABEL = "sc.proxy";
/** Caddy's admin API, published loopback-only on the proxy node's host. */
export const PROXY_ADMIN_URL = "http://127.0.0.1:2019";
/** Where the detached bring-up chain logs on the proxy node. */
export const PROXY_DEPLOY_LOG = "/tmp/sc-proxy-deploy.log";
/** Last line the chain writes, so a log without it means it's still running.
 *  Without that distinction a pull in progress is indistinguishable from a
 *  failed deploy, and the UI reports the one as the other. */
export const PROXY_DEPLOY_DONE = "sc-proxy-deploy-finished";

/**
 * What Caddy dials for a route target. Host-port targets go to the node's LAN
 * address, wherever the node is. Container targets on the proxy node are a
 * name on the shared docker network — no host port, nothing resolved, Docker's
 * DNS follows the container across recreates. A container target on any other
 * node needs the control-plane tunnel (design doc, "Cross-node container
 * targets"); until that exists it fails the render, the same way an unknown
 * node does — loudly, rather than as a dial to a name nobody answers.
 */
export function upstreamDial(
    config: ProxyConfig,
    target: ProxyRouteTarget,
    resolveNodeIp: (nodeId: string) => string,
): string {
    if (target.kind === "hostPort") {
        return `${resolveNodeIp(target.nodeId)}:${target.port}`;
    }
    if (target.nodeId !== config.nodeId) {
        throw new Error(`Container target ${target.alias} is on another node than the proxy — cross-node container routes aren't supported yet`);
    }
    return `${target.alias}:${target.port}`;
}

/** Identity headers the gate hands an app. Stripped from every inbound
 *  request on a gated route — on a bypass path no forward auth runs to
 *  overwrite them, so a client-sent `Remote-User: owner` would reach the app. */
export const GATE_IDENTITY_HEADERS = ["Remote-User", "Remote-Email", "Remote-Name", "Remote-Groups"];

function pathMatch(prefix: string): string[] {
    return [`${prefix.replace(/\/$/, "")}/*`, prefix];
}

function upstreamHandler(config: ProxyConfig, target: ProxyRouteTarget, resolveNodeIp: (nodeId: string) => string): object {
    const upstreamTls = target.scheme === "https"
        ? { tls: target.insecureSkipVerify ? { insecure_skip_verify: true } : {} }
        : null;
    return {
        handler: "reverse_proxy",
        upstreams: [{ dial: upstreamDial(config, target, resolveNodeIp) }],
        ...(upstreamTls ? { transport: { protocol: "http", ...upstreamTls } } : {}),
    };
}

/**
 * The expansion of Caddyfile `forward_auth <cp> { uri …; copy_headers … }`,
 * taken from `caddy adapt` (Caddy 2.10) rather than written from memory. A 2xx
 * from the control plane runs the `handle_response` routes — which write no
 * response, so the chain continues to the app — copying each identity header
 * onto the request when the control plane set one. Any other status goes back
 * to the browser unchanged: the sign-in redirect, the 401, the 403.
 */
function forwardAuthHandler(route: ProxyRoute, controlPlane: string): object {
    const copy = route.auth?.forwardIdentity
        ? GATE_IDENTITY_HEADERS.map((h) => ({
            handle: [{ handler: "headers", request: { set: { [h]: [`{http.reverse_proxy.header.${h}}`] } } }],
            match: [{ not: [{ vars: { [`{http.reverse_proxy.header.${h}}`]: [""] } }] }],
        }))
        : [];
    return {
        handler: "reverse_proxy",
        upstreams: [{ dial: controlPlane }],
        rewrite: { method: "GET", uri: `${GATE_VERIFY_PATH}?route=${encodeURIComponent(route.id)}` },
        headers: {
            request: {
                set: {
                    "X-Forwarded-Method": ["{http.request.method}"],
                    "X-Forwarded-Uri": ["{http.request.uri}"],
                },
            },
        },
        handle_response: [{ match: { status_code: [2] }, routes: [{ handle: [{ handler: "vars" }] }, ...copy] }],
    };
}

/** Drop the gate cookie from what the app receives — only that cookie, since
 *  deleting the whole header would end the app's own session. Runs after the
 *  forward-auth check, which needs it. */
const STRIP_GATE_COOKIE = {
    handler: "headers",
    request: { replace: { Cookie: [{ search_regexp: `${GATE_COOKIE}=[^;]*(; *)?`, replace: "" }] } },
};

/**
 * The full Caddy JSON config for the current route set, pushed atomically to
 * the admin API's /load. Routes store intent (a node + host port, or a service
 * on the proxy network); `resolveNodeIp` turns a node id into the LAN address
 * Caddy dials for the former — see `upstreamDial`. `resolveControlPlane` is
 * the `host:port` gated routes check with, consulted only when one exists, so
 * an install that gates nothing never needs it to resolve.
 *
 * The admin listener must be re-declared here: a loaded config replaces the
 * CADDY_ADMIN default wholesale, and losing it would lock us out of /load.
 */
export function renderCaddyConfig(
    config: ProxyConfig,
    routes: ProxyRoute[],
    resolveNodeIp: (nodeId: string) => string,
    resolveControlPlane: () => string = () => { throw new Error("No control-plane address for auth-gated routes"); },
): object {
    const enabled = routes.filter((r) => r.enabled);
    // Order determines match priority: within a host, longer (more specific)
    // path prefixes first, prefix-less catch-alls last.
    const ordered = [...enabled].sort((a, b) =>
        a.host !== b.host
            ? a.host.localeCompare(b.host)
            : (b.pathPrefix?.length ?? -1) - (a.pathPrefix?.length ?? -1),
    );
    const gated = ordered.filter((r) => r.auth);
    const controlPlane = gated.length > 0 ? resolveControlPlane() : "";

    // The sign-in callback on each gated host goes to the control plane, ahead
    // of every app route: matched at the host root, so a route with a path
    // prefix still gets one, and before any catch-all could claim it.
    const callbackRoutes = [...new Set(gated.map((r) => r.host))].map((host) => ({
        match: [{ host: [host], path: [GATE_CALLBACK_PATH] }],
        handle: [{ handler: "reverse_proxy", upstreams: [{ dial: controlPlane }] }],
        terminal: true,
    }));

    const caddyRoutes = ordered.map((r) => {
        const upstream = upstreamHandler(config, r.target, resolveNodeIp);
        const match = [{
            host: [r.host],
            ...(r.pathPrefix ? { path: pathMatch(r.pathPrefix) } : {}),
        }];
        if (!r.auth) {
            return { match, handle: [upstream], terminal: true };
        }
        // Bypass paths first inside the subroute, so the gated catch-all never
        // sees them; both still lose the gate cookie on the way upstream.
        const bypass = r.auth.bypassPaths.map((p) => ({
            match: [{ path: pathMatch(p) }],
            handle: [STRIP_GATE_COOKIE, upstream],
            terminal: true,
        }));
        return {
            match,
            handle: [
                { handler: "headers", request: { delete: GATE_IDENTITY_HEADERS } },
                {
                    handler: "subroute",
                    routes: [...bypass, { handle: [forwardAuthHandler(r, controlPlane), STRIP_GATE_COOKIE, upstream] }],
                },
            ],
            terminal: true,
        };
    });

    // certMode "internal" signs everything with Caddy's local CA (LAN-only
    // hostnames ACME can't see); "auto" is Caddy's automatic HTTPS, with the
    // ACME account email attached when configured.
    const tlsPolicy = config.certMode === "internal"
        ? { issuers: [{ module: "internal" }] }
        : config.acmeEmail
            ? { issuers: [{ module: "acme", email: config.acmeEmail }] }
            : null;

    return {
        admin: { listen: "0.0.0.0:2019" },
        apps: {
            http: {
                servers: {
                    // One :443 server; automatic HTTPS adds the :80 redirects.
                    sc: { listen: [":443"], routes: [...callbackRoutes, ...caddyRoutes] },
                },
            },
            ...(tlsPolicy ? { tls: { automation: { policies: [tlsPolicy] } } } : {}),
        },
    };
}

/**
 * The detached bring-up command for the proxy container. The image pull can
 * exceed the agent's 30s exec timeout, so the whole chain runs under nohup in
 * the background and the caller polls container status instead of waiting.
 * Host ports come from validated config ints; everything else is a constant —
 * nothing user-controlled is interpolated.
 */
export function proxyDeployScript(config: ProxyConfig): string {
    const run = [
        "docker run -d",
        `--name ${PROXY_CONTAINER}`,
        `--label ${PROXY_LABEL}=1`,
        "--restart unless-stopped",
        // The shared app network: same-node services attach to it and Caddy
        // dials them by alias. Publishing works from any network, so the
        // container needs no other.
        `--network ${PROXY_NETWORK}`,
        // Container-internal ports stay 80/443 (what Caddy binds and what ACME
        // expects); only the host side moves when 80/443 are taken on the node.
        `-p ${config.httpPort ?? 80}:80 -p ${config.httpsPort ?? 443}:443`,
        // Admin API: reachable from the host (for the agent), never from the LAN.
        "-p 127.0.0.1:2019:2019",
        "-e CADDY_ADMIN=0.0.0.0:2019",
        // Named volumes: certs (/data) and the autosaved config (/config)
        // survive container replacement.
        "-v sc-proxy-data:/data -v sc-proxy-config:/config",
        PROXY_IMAGE,
        // --resume reloads the last admin-API-applied config on restart, so the
        // proxy stays configured while the control plane is down.
        "caddy run --resume",
    ].join(" ");
    // Sequential, not &&-chained: a failed pull (host offline) still runs from
    // a locally cached image; a truly absent image fails at `docker run`, and
    // either way the outcome is visible via container status + the log file.
    // The trailing marker is how status tells "still pulling" from "failed":
    // both leave no container behind, and only the finished one says so.
    // The opening echo guarantees the log is non-empty the moment the chain
    // starts, so "launched, nothing printed yet" reads as in-progress too.
    //
    // Still a shell script, deliberately: four commands in sequence with a
    // completion marker is what a shell is *for*, and unlike the string this
    // used to be wrapped in (`nohup sh -c '<chain>' >log 2>&1 &`) it now goes
    // over as a single argv element, so there's no nesting to quote correctly.
    // The backgrounding and the redirect are the agent's job — see the `detach`
    // option on `HostAgent.run`. Nothing interpolated below is free text: the
    // ports are integer-validated by the store, the rest are constants.
    // The network is created on first deploy and left alone after: stacks
    // reference it as `external`, so removing it would break them, and
    // `create` on an existing network is an error rather than a no-op.
    const network = `docker network inspect ${PROXY_NETWORK} >/dev/null 2>&1 || docker network create ${PROXY_NETWORK}`;
    return `echo "deploying ${PROXY_IMAGE}"; docker pull ${PROXY_IMAGE}; ${network}; docker rm -f ${PROXY_CONTAINER}; ${run}; echo "${PROXY_DEPLOY_DONE} rc=$?"`;
}

/**
 * What a missing container means, read off the deploy log's tail.
 *
 * The bring-up chain is detached — pulling the image outlives the request that
 * launched it, and a redeploy removes the old container first — so "no container
 * on the node" is as often "not finished yet" as it is "it failed". Only the
 * finished chain writes {@link PROXY_DEPLOY_DONE}; a tail without it is still
 * running, and reporting that as an error (which is what showing the pull's own
 * output as `error` amounted to) makes every deploy look broken while it works.
 *
 * `tail` is the last few lines of a *recent* log — an old one is stale noise
 * about a previous deploy, and the caller doesn't read it at all.
 */
export function deployStatusFromLog(tail: string): ProxyContainerStatus {
    const lines = tail.trim().split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) {
        return { present: false };
    }
    if (!lines.some((l) => l.startsWith(PROXY_DEPLOY_DONE))) {
        return { present: false, deploying: true };
    }
    const detail = lines.filter((l) => !l.startsWith(PROXY_DEPLOY_DONE)).join(" — ");
    return detail ? { present: false, error: `Last deploy: ${detail}` } : { present: false };
}
