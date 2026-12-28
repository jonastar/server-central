import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Permission, ProxyGateRequest, ProxyRoute, ProxyRouteAuth, UserInfo } from "@central/shared";
import { GATE_CALLBACK_PATH, GATE_COOKIE, hasAnyPermission } from "@central/shared";
import type { AuthStore } from "../../auth";
import { CONFIG_DIR, writeFileAtomic } from "../../config";
import type { AppStore } from "../apps/store";
import { groupsForClient } from "../oidc/tokens";

// ---- Proxy sign-in gate (forward auth) ----------------------------------------
//
// Caddy asks `verify` about every request to a gated route before the app sees
// it. The credential is a host-only cookie per gated hostname, minted through a
// ticket handshake (doc/idea_proxy_auth_gateway.md §2, option C):
//
//   app host ── no cookie ──▶ 302 <primaryUrl>/gate?rd=…   (SPA, SC session)
//   /gate ── issueGateTicket ──▶ 302 <app host>/.sc-auth/cb?ticket=…
//   callback ── redeem ──▶ Set-Cookie __Host-sc_gate + 302 back to the path
//
// Written as if it already lived in its own process (the `sc-auth` container
// the design doc decouples into): the verify path is an in-memory cookie lookup
// plus a permission match — no fleet, no agent, no disk read — and everything it
// consults is a plain serialisable record.

/** Idle lifetime of a gate session — the same as an SC session's. */
const GATE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A ticket only has to survive one redirect. */
const TICKET_TTL_MS = 60_000;
/** Last-seen updates are written at most this often; a lost write only
 *  shortens a session's idle window. Keeps disk off the per-request path. */
const PERSIST_DEBOUNCE_MS = 60_000;

export interface GateSessionRecord {
    id: string;
    userId: string;
    /** The one hostname this session's cookie was set on. */
    host: string;
    /** The SC session it was minted from; signing that out ends this too. */
    parentSessionId: string | null;
    createdAt: number;
    lastSeenAt: number;
}

interface GateTicket {
    userId: string;
    host: string;
    parentSessionId: string | null;
    /** Path + query to land on after the cookie is set. Carried in the ticket
     *  rather than the callback URL, so the callback can't be an open redirect. */
    path: string;
    expiresAt: number;
}

/** Tokens are stored as their SHA-256, so the sessions file is no use as a
 *  source of live cookies. */
function digest(token: string): string {
    return createHash("sha256").update(token).digest("base64url");
}

/**
 * Gate sessions (`.sc-data/gate-sessions.json`) and pending tickets (memory
 * only — worthless a minute after they're made).
 */
export class GateStore {
    private sessions: Record<string, GateSessionRecord> = {};
    private tickets = new Map<string, GateTicket>();
    private persistTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly file: string;

    constructor(dataDir: string = CONFIG_DIR) {
        this.file = path.join(dataDir, "gate-sessions.json");
    }

    async init(): Promise<void> {
        try {
            this.sessions = JSON.parse(await fs.readFile(this.file, "utf8")) as Record<string, GateSessionRecord>;
        } catch {
            this.sessions = {};
        }
        const now = Date.now();
        for (const [key, s] of Object.entries(this.sessions)) {
            if (now - s.lastSeenAt > GATE_SESSION_TTL_MS) {
                delete this.sessions[key];
            }
        }
        await this.persist();
    }

    issueTicket(ticket: Omit<GateTicket, "expiresAt">): string {
        const now = Date.now();
        for (const [key, t] of this.tickets) {
            if (t.expiresAt <= now) {
                this.tickets.delete(key);
            }
        }
        const value = randomBytes(32).toString("base64url");
        this.tickets.set(value, { ...ticket, expiresAt: now + TICKET_TTL_MS });
        return value;
    }

    /** Single use: a ticket is gone after the first redemption attempt, valid
     *  or not, so a leaked callback URL (history, logs) is already spent. */
    redeemTicket(value: string, host: string): GateTicket | null {
        const ticket = this.tickets.get(value);
        this.tickets.delete(value);
        if (!ticket || ticket.expiresAt <= Date.now() || ticket.host !== host) {
            return null;
        }
        return ticket;
    }

    async createSession(userId: string, host: string, parentSessionId: string | null): Promise<string> {
        const token = randomBytes(32).toString("base64url");
        const now = Date.now();
        this.sessions[digest(token)] = { id: randomUUID(), userId, host, parentSessionId, createdAt: now, lastSeenAt: now };
        await this.persist();
        return token;
    }

    /** The live session behind a cookie value, refreshing its last-seen. */
    lookup(token: string): GateSessionRecord | null {
        const key = digest(token);
        const session = this.sessions[key];
        if (!session) {
            return null;
        }
        if (Date.now() - session.lastSeenAt > GATE_SESSION_TTL_MS) {
            delete this.sessions[key];
            this.schedulePersist();
            return null;
        }
        session.lastSeenAt = Date.now();
        this.schedulePersist();
        return session;
    }

    async revokeForParent(parentSessionId: string): Promise<void> {
        await this.revokeWhere((s) => s.parentSessionId === parentSessionId);
    }

    async revokeForUser(userId: string): Promise<void> {
        await this.revokeWhere((s) => s.userId === userId);
    }

    private async revokeWhere(pred: (s: GateSessionRecord) => boolean): Promise<void> {
        let changed = false;
        for (const [key, s] of Object.entries(this.sessions)) {
            if (pred(s)) {
                delete this.sessions[key];
                changed = true;
            }
        }
        if (changed) {
            await this.persist();
        }
    }

    private schedulePersist(): void {
        if (this.persistTimer) {
            return;
        }
        this.persistTimer = setTimeout(() => {
            this.persistTimer = null;
            this.persist().catch(() => { /* best-effort, see PERSIST_DEBOUNCE_MS */ });
        }, PERSIST_DEBOUNCE_MS);
        this.persistTimer.unref?.();
    }

    private async persist(): Promise<void> {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        await writeFileAtomic(this.file, JSON.stringify(this.sessions, null, 2));
    }
}

/** The patterns a route's policy admits on, or null when it can't be resolved
 *  — a linked App that no longer exists denies everyone rather than silently
 *  dropping to "any signed-in user". */
export function gateRequirements(auth: ProxyRouteAuth, apps: AppStore): Permission[] | null {
    const required = [...auth.requirePermissions];
    if (auth.appId) {
        const slug = apps.slugFor(auth.appId);
        if (!slug) {
            return null;
        }
        required.push(`app.${slug}.*`);
    }
    return required;
}

/**
 * The enabled route a request to `host` + `path` lands on — the same choice
 * Caddy makes: longest path prefix first, the prefix-less route last.
 */
export function routeForRequest(routes: readonly ProxyRoute[], host: string, pathname: string): ProxyRoute | null {
    const candidates = routes
        .filter((r) => r.enabled && r.host === host)
        .sort((a, b) => (b.pathPrefix?.length ?? -1) - (a.pathPrefix?.length ?? -1));
    return candidates.find((r) => {
        if (!r.pathPrefix) {
            return true;
        }
        const base = r.pathPrefix.replace(/\/$/, "");
        return pathname === r.pathPrefix || pathname === base || pathname.startsWith(`${base}/`);
    }) ?? null;
}

/** `Host` header → bare lowercase hostname (no port), or null when malformed. */
function hostnameOf(hostHeader: string | null): string | null {
    if (!hostHeader) {
        return null;
    }
    try {
        return new URL(`https://${hostHeader}`).hostname.toLowerCase();
    } catch {
        return null;
    }
}

function readCookie(header: string | null, name: string): string | null {
    for (const part of (header ?? "").split(";")) {
        const eq = part.indexOf("=");
        if (eq !== -1 && part.slice(0, eq).trim() === name) {
            return part.slice(eq + 1).trim() || null;
        }
    }
    return null;
}

function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** A bare page for the few answers a browser shows directly — the gate has no
 *  SPA on the app's hostname to render them with. */
function page(status: number, title: string, body: string): Response {
    const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
        + `<title>${escapeHtml(title)}</title>`
        + `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;line-height:1.5">`
        + `<h1 style="font-size:1.25rem">${escapeHtml(title)}</h1><p>${body}</p></body>`;
    return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

export interface ProxyGateDeps {
    routes(): readonly ProxyRoute[];
    store: GateStore;
    auth: AuthStore;
    apps: AppStore;
    /** Settings → Primary URL: where browsers are sent to sign in. */
    primaryUrl(): Promise<string | null>;
}

/** The request-handling half of the gate: Caddy's subrequest, the cookie
 *  callback, and the two calls the `/gate` page makes. */
export class ProxyGate {
    constructor(private readonly deps: ProxyGateDeps) { }

    /**
     * Caddy's forward-auth subrequest. 2xx lets the original request through
     * (with identity headers for Caddy to copy); anything else is returned to
     * the browser as-is, which is what makes the redirect work.
     *
     * Not signed in → 302 to the gate for navigations, 401 for anything else
     * (an XHR can't usefully follow a login redirect). Signed in but not
     * admitted → 403, deliberately not a redirect: sending someone to a sign-in
     * they'll pass and be bounced from again is a loop.
     */
    async verify(req: Request): Promise<Response> {
        const url = new URL(req.url);
        const route = this.deps.routes().find((r) => r.id === url.searchParams.get("route"));
        if (!route?.enabled || !route.auth) {
            // Fail closed: the config Caddy holds names a route SC no longer
            // gates. The next apply fixes Caddy; until then, nothing passes.
            return page(403, "Access denied", "This address isn't configured for sign-in.");
        }
        const requirements = gateRequirements(route.auth, this.deps.apps);
        const token = readCookie(req.headers.get("cookie"), GATE_COOKIE);
        const session = token ? this.deps.store.lookup(token) : null;
        const user = session && session.host === route.host ? this.deps.auth.getUserById(session.userId) : null;

        if (!user) {
            const method = (req.headers.get("x-forwarded-method") ?? "GET").toUpperCase();
            const primaryUrl = await this.deps.primaryUrl();
            if ((method !== "GET" && method !== "HEAD") || !primaryUrl) {
                return new Response("Sign-in required", { status: 401, headers: { "Cache-Control": "no-store" } });
            }
            const rd = `https://${req.headers.get("host") ?? route.host}${req.headers.get("x-forwarded-uri") ?? "/"}`;
            const gate = `${primaryUrl.replace(/\/+$/, "")}/gate?rd=${encodeURIComponent(rd)}`;
            return new Response(null, { status: 302, headers: { Location: gate, "Cache-Control": "no-store" } });
        }

        if (requirements === null || !hasAnyPermission(user.permissions, requirements)) {
            return page(403, "Access denied",
                `You're signed in as <strong>${escapeHtml(user.username)}</strong>, but that account has no access to `
                + `<strong>${escapeHtml(this.label(route))}</strong>. Ask an administrator to grant it.`);
        }

        const headers: Record<string, string> = { "Cache-Control": "no-store", "Remote-User": user.username, "Remote-Name": user.username };
        if (user.email) {
            headers["Remote-Email"] = user.email;
        }
        const groups = this.groups(user, route.auth);
        if (groups.length > 0) {
            headers["Remote-Groups"] = groups.join(",");
        }
        return new Response(null, { status: 200, headers });
    }

    /** `GET /.sc-auth/cb?ticket=…` on the gated host, via Caddy: trade the
     *  ticket for the host's cookie and land on the original path. */
    async callback(req: Request): Promise<Response> {
        const host = hostnameOf(req.headers.get("host"));
        const value = new URL(req.url).searchParams.get("ticket");
        const ticket = host && value ? this.deps.store.redeemTicket(value, host) : null;
        if (!ticket) {
            return page(400, "Sign-in link expired",
                `This sign-in link has already been used or has expired. <a href="/">Try again</a>.`);
        }
        const token = await this.deps.store.createSession(ticket.userId, ticket.host, ticket.parentSessionId);
        const cookie = `${GATE_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(GATE_SESSION_TTL_MS / 1000)}`;
        return new Response(null, { status: 302, headers: { Location: ticket.path, "Set-Cookie": cookie, "Cache-Control": "no-store" } });
    }

    /** What the `/gate` page shows. Throws for an `rd` that isn't a gated
     *  route — the page is reachable by anyone, so an unchecked `rd` would be
     *  an open redirect. */
    describe(rd: string, user: UserInfo): ProxyGateRequest {
        const { route } = this.resolve(rd);
        const requirements = gateRequirements(route.auth!, this.deps.apps);
        return {
            host: route.host,
            appName: route.auth!.appId ? this.deps.apps.get(route.auth!.appId)?.name ?? null : null,
            allowed: requirements !== null && hasAnyPermission(user.permissions, requirements),
        };
    }

    issueTicket(rd: string, user: UserInfo, parentSessionId: string | null): { redirectUrl: string } {
        const { url, route } = this.resolve(rd);
        const requirements = gateRequirements(route.auth!, this.deps.apps);
        if (requirements === null || !hasAnyPermission(user.permissions, requirements)) {
            throw new Error(`Your account has no access to ${this.label(route)}. Ask an administrator to grant it.`);
        }
        const ticket = this.deps.store.issueTicket({
            userId: user.id,
            host: route.host,
            parentSessionId,
            path: `${url.pathname}${url.search}`,
        });
        return { redirectUrl: `${url.origin}${GATE_CALLBACK_PATH}?ticket=${encodeURIComponent(ticket)}` };
    }

    private resolve(rd: string): { url: URL; route: ProxyRoute } {
        let url: URL;
        try {
            url = new URL(rd);
        } catch {
            throw new Error("Invalid return address");
        }
        const route = url.protocol === "https:" ? routeForRequest(this.deps.routes(), url.hostname.toLowerCase(), url.pathname) : null;
        if (!route?.auth) {
            throw new Error("That address isn't a sign-in protected route");
        }
        return { url, route };
    }

    private label(route: ProxyRoute): string {
        return (route.auth?.appId && this.deps.apps.get(route.auth.appId)?.name) || route.host;
    }

    /** `Remote-Groups`: the linked App's slice of the user's `app.*` nodes,
     *  expanded for the owner exactly as the OIDC `groups` claim is. */
    private groups(user: UserInfo, auth: ProxyRouteAuth): Permission[] {
        const app = auth.appId ? this.deps.apps.get(auth.appId) : null;
        return groupsForClient(user, app?.slug ?? null, this.deps.auth.knownAppPermissions(), app?.roles ?? []);
    }
}
