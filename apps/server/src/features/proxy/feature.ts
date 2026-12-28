import { GATE_CALLBACK_PATH, GATE_VERIFY_PATH } from "@central/shared";
import type { AuthContext, AuthStore } from "../../auth";
import { defineFeature } from "../../feature";
import type { GateStore, ProxyGate } from "./gate";
import type { ProxyManager } from "./manager";
import type { ProxyStore } from "./store";

// SC-managed Caddy on one designated node. See doc/idea_reverse_proxy.md and the
// ProxyManager for the deploy/apply mechanics, and gate.ts for the sign-in gate
// on routes (forward auth, doc/idea_proxy_auth_gateway.md).

export const createProxyFeature = (proxy: ProxyManager, store: ProxyStore, gate: ProxyGate, gateStore: GateStore, auth: AuthStore) => defineFeature({
    id: "proxy",
    name: "Reverse proxy",
    description: "SC-managed Caddy reverse proxy and its routes. See doc/idea_reverse_proxy.md.",
    experimental: false,
    dependsOn: ["docker"],
    
    async init() {
        await store.init();
        await gateStore.init();
    },
    ops: {
        async getState(_data, ctx?: AuthContext) {
            return proxy.state();
        },

        async setConfig(data, ctx?: AuthContext) {
            await proxy.setConfig(data.config);
        },

        async deploy(_data, ctx?: AuthContext) {
            await proxy.deploy();
        },

        async remove(_data, ctx?: AuthContext) {
            await proxy.remove();
        },

        async createRoute(data, ctx?: AuthContext) {
            return proxy.createRoute(data.route);
        },

        async updateRoute(data, ctx?: AuthContext) {
            await proxy.updateRoute(data.route);
        },

        async deleteRoute(data, ctx?: AuthContext) {
            await proxy.deleteRoute(data.routeId);
        },

        async applyConfig(_data, ctx?: AuthContext) {
            return proxy.apply();
        },

        // ---- The /gate page (any signed-in user) -------------------------------

        async getGateRequest(data, ctx?: AuthContext) {
            if (!ctx?.user) {
                throw new Error("Not authenticated");
            }
            return gate.describe(data.rd, ctx.user);
        },

        async issueGateTicket(data, ctx?: AuthContext) {
            if (!ctx?.user) {
                throw new Error("Not authenticated");
            }
            return gate.issueTicket(data.rd, ctx.user, auth.sessionIdFor(ctx.token));
        },
    },
    // Raw GETs, because Caddy is the caller: the forward-auth subrequest, dialed
    // straight at the control plane, and the cookie callback, which Caddy routes
    // here from each gated host. Neither is an RPC op — `/api/` is POST-only
    // with an Origin check neither request can satisfy.
    httpRoutes: () => [
        { path: GATE_VERIFY_PATH, method: "GET", handle: (req) => gate.verify(req) },
        { path: GATE_CALLBACK_PATH, method: "GET", handle: (req) => gate.callback(req) },
    ],
});


