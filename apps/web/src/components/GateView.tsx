import { useEffect, useState } from "react";
import type { ProxyGateRequest } from "@central/shared";
import { api } from "../api";
import { useAuth } from "../hooks/useAuth";
import { LoginView } from "./LoginView";
import { BrandLockup } from "./Brand";
import { EmptyState, ErrorBanner } from "./ui";
import shared from "../styles/shared.module.css";

/**
 * Top-level route (mounted by main.tsx) for `GET /gate?rd=…` — where the proxy's
 * sign-in gate sends a browser that has no gate cookie for an app's hostname.
 *
 * A plain navigation carries no credential (the SC session is a bearer token in
 * localStorage), so this page is what turns that session into a ticket for the
 * app host. No confirm screen when the user is allowed in: the gate is meant to
 * be invisible to someone already signed in, and the ticket only ever redirects
 * to a route SC itself gates.
 */
export function GateView() {
    const auth = useAuth();
    const [rd] = useState(() => new URLSearchParams(window.location.search).get("rd"));
    const [request, setRequest] = useState<ProxyGateRequest | null>(null);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        if (!auth.user || !rd) {
            return;
        }
        let cancelled = false;
        setError(null);
        api("proxy", "getGateRequest", { rd })
            .then(async (req) => {
                if (cancelled) {
                    return;
                }
                setRequest(req);
                if (req.allowed) {
                    const { redirectUrl } = await api("proxy", "issueGateTicket", { rd });
                    // replace, not assign: Back from the app shouldn't land here
                    // and mint another ticket.
                    window.location.replace(redirectUrl);
                }
            })
            .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); });
        return () => { cancelled = true; };
    }, [auth.user, rd]);

    const card = (children: React.ReactNode) => (
        <div className={shared["login-screen"]}>
            <div className={shared["login-card"]}>
                <h1 className={shared["login-title"]}><BrandLockup height={26} /></h1>
                {children}
            </div>
        </div>
    );

    if (!rd) {
        return card(<ErrorBanner>This sign-in link is invalid or incomplete.</ErrorBanner>);
    }
    if (auth.loading) {
        return <EmptyState>Loading…</EmptyState>;
    }
    if (!auth.user) {
        return <LoginView mode={auth.needsSetup ? "setup" : "login"} onSubmit={auth.needsSetup ? auth.setup : auth.login} />;
    }

    const name = request?.appName ?? request?.host;
    if (error) {
        return card(<ErrorBanner>{error}</ErrorBanner>);
    }
    if (request && !request.allowed) {
        return card(
            <>
                <p className={shared["login-subtitle"]}>
                    You're signed in as <strong>{auth.user.username}</strong>, but that account has no access
                    to <strong>{name}</strong>. Ask an administrator to grant it.
                </p>
                <button className={shared.btn} type="button" onClick={() => void auth.logout()}>
                    Sign in as someone else
                </button>
            </>,
        );
    }
    return card(<p className={shared["login-subtitle"]}>{name ? <>Signing you in to <strong>{name}</strong>…</> : "Signing you in…"}</p>);
}
