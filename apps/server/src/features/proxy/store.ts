import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { ProxyApplyResult, ProxyConfig, ProxyRoute } from "@central/shared";
import { isValidPermission, PROXY_ALIAS_RE } from "@central/shared";
import { CONFIG_DIR, writeFileAtomic } from "../../config";

interface ProxyPersisted {
    config: ProxyConfig | null;
    routes: ProxyRoute[];
    lastApply: ProxyApplyResult | null;
}

const EMPTY: ProxyPersisted = { config: null, routes: [], lastApply: null };

/** Hostname a route can match: dot-separated labels, no wildcards in v1. */
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;

function validatePort(port: number, what: string): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid ${what}: ${port}`);
    }
}

/**
 * Container targets only render on the proxy node until the cross-node tunnel
 * exists. Refused here, at save time, rather than left to fail the render: one
 * unrenderable route would take every other route down with it, since the
 * config is pushed as a whole.
 */
function validateRoute(route: Omit<ProxyRoute, "id">, config: ProxyConfig | null): void {
    if (!HOST_RE.test(route.host)) {
        throw new Error(`Invalid route host: ${route.host || "(empty)"}`);
    }
    if (route.pathPrefix !== undefined && !/^\/[^\s]*$/.test(route.pathPrefix)) {
        throw new Error(`Path prefix must start with "/" and contain no spaces`);
    }
    const target = route.target;
    if (!target.nodeId) {
        throw new Error("Route target node is required");
    }
    switch (target.kind) {
        case "hostPort":
            validatePort(target.port, "target port");
            break;
        case "container":
            validatePort(target.port, "container port");
            if (!target.stackId || !target.service) {
                throw new Error("Container target needs a stack and a service");
            }
            if (!PROXY_ALIAS_RE.test(target.alias)) {
                throw new Error(`Invalid network alias: ${target.alias || "(empty)"}`);
            }
            if (config && target.nodeId !== config.nodeId) {
                throw new Error("Container targets must be on the proxy node for now — publish a host port for services on other nodes");
            }
            break;
        default:
            throw new Error(`Unknown route target kind: ${(target as { kind?: unknown }).kind}`);
    }
    if (route.auth) {
        for (const p of route.auth.requirePermissions) {
            if (!isValidPermission(p)) {
                throw new Error(`Invalid permission pattern: ${p || "(empty)"}`);
            }
        }
        for (const p of route.auth.bypassPaths) {
            // "/" would bypass the whole host — that's an ungated route, and
            // should look like one rather than like a gate with a hole the
            // size of the gate.
            if (!/^\/[^\s]+$/.test(p)) {
                throw new Error(`Bypass path must start with "/", contain no spaces, and not be "/" alone: ${p || "(empty)"}`);
            }
        }
    }
}

/**
 * File-backed reverse-proxy state (`.sc-data/proxy.json`, same atomic-write
 * shape as the other stores): the proxy config, the route list, and the
 * outcome of the last config apply.
 */
export class ProxyStore {
    private state: ProxyPersisted = EMPTY;
    private readonly file: string;

    constructor(dataDir: string = CONFIG_DIR) {
        this.file = path.join(dataDir, "proxy.json");
    }

    async init(): Promise<void> {
        try {
            this.state = JSON.parse(await fs.readFile(this.file, "utf8")) as ProxyPersisted;
        } catch {
            this.state = EMPTY;
        }
        // Routes from before targets had a `kind` were all host ports.
        for (const route of this.state.routes) {
            if (!("kind" in route.target)) {
                (route.target as { kind: string }).kind = "hostPort";
            }
        }
    }

    get config(): ProxyConfig | null {
        return this.state.config;
    }

    get routes(): ProxyRoute[] {
        return this.state.routes;
    }

    get lastApply(): ProxyApplyResult | null {
        return this.state.lastApply;
    }

    async setConfig(config: ProxyConfig | null): Promise<void> {
        if (config) {
            if (!config.nodeId) {
                throw new Error("A proxy node is required");
            }
            for (const port of [config.httpPort, config.httpsPort]) {
                if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
                    throw new Error(`Invalid proxy port: ${port}`);
                }
            }
            if (config.httpPort !== undefined && config.httpPort === config.httpsPort) {
                throw new Error("HTTP and HTTPS ports must differ");
            }
            if (config.controlPlaneAddress !== undefined) {
                // Rendered into Caddy's upstream dial as-is, so it has to be
                // exactly host:port — no scheme, no path.
                const m = /^([a-z0-9.-]+|\[[0-9a-f:]+\]):(\d+)$/i.exec(config.controlPlaneAddress);
                if (!m) {
                    throw new Error(`Control-plane address must be host:port, e.g. 10.0.0.2:4141 — got ${config.controlPlaneAddress || "(empty)"}`);
                }
                validatePort(Number(m[2]), "control-plane port");
            }
            // Same rule as validateRoute, from the other side: moving the proxy
            // would strand every container route on the old node.
            const stranded = this.state.routes.filter((r) => r.target.kind === "container" && r.target.nodeId !== config.nodeId);
            if (stranded.length > 0) {
                throw new Error(`${stranded.length} container route(s) target the current proxy node — delete them or switch them to host ports before moving the proxy`);
            }
        }
        this.state.config = config;
        await this.persist();
    }

    async createRoute(route: Omit<ProxyRoute, "id">): Promise<ProxyRoute> {
        validateRoute(route, this.state.config);
        const created: ProxyRoute = { ...route, id: randomUUID() };
        this.state.routes.push(created);
        await this.persist();
        return created;
    }

    async updateRoute(route: ProxyRoute): Promise<void> {
        const idx = this.state.routes.findIndex((r) => r.id === route.id);
        if (idx === -1) {
            throw new Error("Unknown route");
        }
        validateRoute(route, this.state.config);
        this.state.routes[idx] = route;
        await this.persist();
    }

    async deleteRoute(routeId: string): Promise<void> {
        const idx = this.state.routes.findIndex((r) => r.id === routeId);
        if (idx === -1) {
            throw new Error("Unknown route");
        }
        this.state.routes.splice(idx, 1);
        await this.persist();
    }

    async setLastApply(result: ProxyApplyResult): Promise<void> {
        this.state.lastApply = result;
        await this.persist();
    }

    private async persist(): Promise<void> {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        await writeFileAtomic(this.file, JSON.stringify(this.state, null, 2));
    }
}
