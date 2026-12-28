import { useState, type MouseEvent, type ReactNode } from "react";
import type { ServerEntry } from "@central/shared";
import { cx, hostCapability, hostCapabilityUnavailable, isAgentOutdated } from "../utils";
import { NAV_ITEMS, SERVER_TABS, routeToHash, type Route } from "../routes";
import { useCan } from "../hooks/usePermissions";
import { ExperimentalBadge, StatusDot } from "./ui";
import { AddNodeModal } from "./AddNodeModal";
import { BrandLockup } from "./Brand";
import styles from "./Sidebar.module.css";
import shared from "../styles/shared.module.css";

/**
 * A real `<a href>`, so middle-click, ctrl/cmd-click and the browser's own link
 * menu work. A plain click still goes through `onNavigate`, which asks before
 * dropping a terminal session.
 */
function NavLink({ to, className, title, onNavigate, children }: {
    to: Route;
    className?: string;
    title?: string;
    onNavigate: (route: Route) => void;
    children: ReactNode;
}) {
    function onClick(e: MouseEvent) {
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) {
            return;
        }
        e.preventDefault();
        onNavigate(to);
    }
    return <a href={routeToHash(to)} className={className} title={title} onClick={onClick}>{children}</a>;
}

export function Sidebar({ servers, serversLoaded, route, backendConnected, onNavigate, onLogout }: {
    servers: ServerEntry[];
    serversLoaded: boolean;
    route: Route;
    backendConnected: boolean;
    onNavigate: (route: Route) => void;
    onLogout: () => void;
}) {
    const [addingNode, setAddingNode] = useState(false);
    const updatesAvailable = servers.some(isAgentOutdated);
    const can = useCan();
    // Hidden, not greyed out. Greying is right for a host capability — that's
    // "this machine can't", which is information the operator wants. A section
    // someone will never be allowed into is just noise, and advertising it
    // invites them to ask why.
    const navItems = NAV_ITEMS.filter((item) => item.anyOf.some(can));
    const canSeeServers = can("panel.servers.read");

    return (
        <aside className={styles.sidebar}>
            {addingNode && <AddNodeModal servers={servers} onClose={() => setAddingNode(false)} />}
            <NavLink className={styles["sidebar-brand"]} to={{ view: "dashboard" }} onNavigate={onNavigate}>
                <BrandLockup height={20} />
            </NavLink>

            {navItems.filter((item) => item.view !== "settings").map((item) => (
                <NavLink
                    key={item.view}
                    className={cx(styles["nav-item"], route.view === item.view && styles.active)}
                    to={{ view: item.view } as Route}
                    onNavigate={onNavigate}
                >
                    {item.label}
                    {item.view === "proxy" && <> <ExperimentalBadge compact /></>}
                    {item.view === "agents" && updatesAvailable && (
                        <span className={styles["nav-badge"]} title="An agent update is available">⚠</span>
                    )}
                </NavLink>
            ))}

            {canSeeServers && (
            <div className={styles["sidebar-section"]}>
                <span>Servers</span>
                <button
                    className={shared["btn-icon"]}
                    title="Add node"
                    onClick={() => setAddingNode(true)}
                    style={{ marginLeft: "auto", fontSize: 16, lineHeight: 1 }}
                >
                    +
                </button>
            </div>
            )}

            {canSeeServers && serversLoaded && servers.length === 0 && (
                <div className={styles["sidebar-empty"]}>No agents connected.</div>
            )}

            {canSeeServers && servers.map((entry) => {
                const selected = route.view === "server" && route.serverId === entry.id;
                const ip = entry.status.info?.primaryIp ?? "—";
                return (
                    <div key={entry.id} className={cx(styles["server-block"], selected && styles.selected)}>
                        <NavLink
                            className={styles["server-row"]}
                            to={{ view: "server", serverId: entry.id, tab: selected && route.view === "server" ? route.tab : "overview" }}
                            onNavigate={onNavigate}
                        >
                            <StatusDot state={entry.status.state} title={entry.status.error ?? entry.status.state} />
                            <span className={styles["server-row-main"]}>
                                <span className={styles["server-name"]}>{entry.name}</span>
                                <span className={styles["server-meta"]}>{ip}</span>
                            </span>
                        </NavLink>
                        {selected && (
                            <div>
                                {SERVER_TABS.filter((tab) => can(tab.permission)).map((tab) => {
                                    const unavailable = hostCapabilityUnavailable(entry.status, tab.requires);
                                    const detail = tab.requires && hostCapability(entry.status, tab.requires)?.detail;
                                    return (
                                        <NavLink
                                            key={tab.id}
                                            className={cx(
                                                styles["nav-item"],
                                                styles.sub,
                                                route.view === "server" && route.tab === tab.id && styles.active,
                                                unavailable && styles.unavailable,
                                            )}
                                            title={unavailable ? detail : undefined}
                                            to={{ view: "server", serverId: entry.id, tab: tab.id }}
                                            onNavigate={onNavigate}
                                        >
                                            {tab.label} {tab.id === "zfs" && <ExperimentalBadge compact />}
                                        </NavLink>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                );
            })}

            <div className={styles["sidebar-footer"]}>
                {navItems.some((item) => item.view === "settings") && (
                    <NavLink
                        className={cx(styles["nav-item"], route.view === "settings" && styles.active)}
                        to={{ view: "settings" }}
                        onNavigate={onNavigate}
                    >
                        Settings
                    </NavLink>
                )}
                <button className={styles["nav-item"]} onClick={onLogout}>
                    Sign out
                </button>
                <div className={styles["sidebar-status"]}>
                    <StatusDot state={backendConnected ? "online" : "connecting"} />
                    {backendConnected ? "Backend connected" : "Connecting…"}
                </div>
            </div>
        </aside>
    );
}
