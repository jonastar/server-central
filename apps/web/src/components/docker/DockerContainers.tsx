import { useCallback, useEffect, useRef, useState } from "react";
import type { ContainerAction, ContainerInfo, DockerState } from "@central/shared";
import { api } from "../../api";
import { useTaskAction } from "../../hooks/useTaskAction";
import { DetailedList, DetailedRow, DrawerLayout, EmptyState, ErrorBanner, TaskProgress } from "../ui";
import { StatusFilter, type StatusToken } from "../StatusFilter";
import { ContainerDrawer } from "./ContainerDrawer";
import { PortLinks } from "./ports";
import { containerState, containerTone, StatusBadge } from "./status";
import { cx } from "../../utils";
import shared from "../../styles/shared.module.css";

const REFRESH_MS = 10_000;

/**
 * Which ticked containers a bulk action applies to. Docker refuses some verbs
 * outright on the wrong state (start on a paused container, pause on a stopped
 * one), and a run that fails on half the selection for that reason reads as
 * something having gone wrong — so each button only aims at the containers it
 * can act on, and says how many that is.
 */
const BULK_ACTIONS: { action: ContainerAction; label: string; applies: (c: ContainerInfo) => boolean }[] = [
    { action: "start", label: "Start", applies: (c) => c.state !== "running" && c.state !== "paused" },
    { action: "stop", label: "Stop", applies: (c) => c.state === "running" || c.state === "paused" || c.state === "restarting" },
    { action: "restart", label: "Restart", applies: () => true },
    { action: "pause", label: "Pause", applies: (c) => c.state === "running" },
    { action: "unpause", label: "Unpause", applies: (c) => c.state === "paused" },
    { action: "remove", label: "Remove", applies: () => true },
];

const BULK_KEY = "bulk";

export function DockerContainers({ serverId, hostIp, stack, initialFilter, containerId, onOpenContainer, onCloseContainer, onClearStack }: {
    serverId: string;
    /** The host's address, so published ports can link straight to what's behind them. */
    hostIp?: string;
    /** Route-carried compose project the list is scoped to — set when you drill
     *  in from a stack. Shown as a removable chip, not as text in the search box:
     *  it's a scope you arrived with, not something you typed. */
    stack?: string;
    initialFilter?: string;
    /** Route-carried: which container's drawer is open. Routed rather than local
     *  state so a container can be linked to (the stack view's services table
     *  does) and survive a reload. */
    containerId?: string;
    onOpenContainer: (id: string) => void;
    onCloseContainer: () => void;
    onClearStack: () => void;
}) {
    const [docker, setDocker] = useState<DockerState | null>(null);
    const [error, setError] = useState<string | null>(null);
    const task = useTaskAction();
    const [filter, setFilter] = useState(initialFilter ?? "");
    const [statusFilter, setStatusFilter] = useState<StatusToken>("all");
    /** Ids ticked for a bulk action — separate from `containerId`, the one row
     *  whose drawer is open. */
    const [ticked, setTicked] = useState<Set<string>>(new Set());
    /** Index into the shown rows of the last tick, so shift-click can extend a range. */
    const lastTickRef = useRef<number | null>(null);

    const load = useCallback(async () => {
        try {
            setDocker(await api("docker", "list", { serverId }));
            setError(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    }, [serverId]);

    useEffect(() => { clearTicks(); }, [serverId]);
    // A filter change renumbers the rows, so the shift-click anchor no longer
    // points at the row it was set on.
    useEffect(() => { lastTickRef.current = null; }, [filter, statusFilter, stack]);

    useEffect(() => {
        setDocker(null);
        void load();
        const timer = setInterval(() => void load(), REFRESH_MS);
        return () => clearInterval(timer);
    }, [load]);

    // Resolved from the loaded list; null while loading, or if the container in
    // the URL is gone — ContainerDrawer surfaces that itself.
    const selected = containerId ? (docker?.containers.find((c) => c.id === containerId) ?? null) : null;

    async function action(container: ContainerInfo, act: ContainerAction) {
        if (act === "remove" && !confirm(`Remove container "${container.name}"?`)) {
            return;
        }
        if (!await task.start(container.id, { kind: "docker_container_action", containerId: container.id, action: act }, serverId)) {
            return;
        }
        await load();
        if (act === "remove" && container.id === containerId) {
            onCloseContainer();
        }
    }

    async function bulkAction(targets: ContainerInfo[], act: ContainerAction) {
        if (targets.length === 0) {
            return;
        }
        if (act === "remove") {
            const names = targets.slice(0, 10).map((c) => `  ${c.name}`).join("\n");
            const more = targets.length > 10 ? `\n  …and ${targets.length - 10} more` : "";
            if (!confirm(`Remove ${targets.length} container${targets.length === 1 ? "" : "s"}? Running ones are killed.\n\n${names}${more}`)) {
                return;
            }
        }
        const ids = targets.map((c) => c.id);
        const run = await task.start(BULK_KEY, { kind: "docker_containers_action", containerIds: ids, action: act }, serverId);
        if (run) {
            clearTicks();
        }
        // Reload either way: a partly failed run still changed the ones that went.
        await load();
        if (act === "remove" && containerId && ids.includes(containerId)) {
            onCloseContainer();
        }
    }

    function clearTicks() {
        setTicked(new Set());
        lastTickRef.current = null;
    }

    const scoped = (docker?.containers ?? []).filter((c) => !stack || c.project === stack);
    const textFiltered = scoped.filter((c) => {
        if (!filter) {
            return true;
        }
        const q = filter.toLowerCase();
        return c.name.toLowerCase().includes(q)
            || c.image.toLowerCase().includes(q)
            || (c.project ?? "").toLowerCase().includes(q);
    });
    const counts = { all: textFiltered.length, ok: 0, warn: 0, err: 0, muted: 0 };
    for (const c of textFiltered) {
        counts[containerTone(c)]++;
    }
    const shown = textFiltered.filter((c) => statusFilter === "all" || containerTone(c) === statusFilter);
    /** Ticks only count while their row is on screen: a bulk action never
     *  reaches a container the filter is hiding, nor one that's since gone. */
    const tickedShown = shown.filter((c) => ticked.has(c.id));

    function toggleTick(index: number, shift: boolean) {
        const c = shown[index];
        if (!c) {
            return;
        }
        const next = new Set(ticked);
        const anchor = lastTickRef.current;
        if (shift && anchor !== null && anchor < shown.length) {
            const [lo, hi] = anchor <= index ? [anchor, index] : [index, anchor];
            for (let i = lo; i <= hi; i++) {
                next.add(shown[i].id);
            }
        } else if (next.has(c.id)) {
            next.delete(c.id);
        } else {
            next.add(c.id);
        }
        lastTickRef.current = index;
        setTicked(next);
    }

    function toggleTickAll() {
        const allTicked = shown.length > 0 && shown.every((c) => ticked.has(c.id));
        const next = new Set(ticked);
        for (const c of shown) {
            if (allTicked) {
                next.delete(c.id);
            } else {
                next.add(c.id);
            }
        }
        setTicked(next);
        lastTickRef.current = null;
    }

    return (
        <DrawerLayout>
            <section className={shared.panel}>
                <div className={shared["panel-head"]}>
                    <h3>Containers ({shown.length})</h3>
                    <input
                        className={shared["filter-input"]}
                        placeholder="Filter by name, image or stack…"
                        value={filter}
                        onChange={(e) => setFilter(e.target.value)}
                    />
                    <StatusFilter
                        value={statusFilter}
                        onChange={setStatusFilter}
                        options={[
                            { value: "all", label: "All", count: counts.all },
                            { value: "ok", label: "Running", count: counts.ok },
                            { value: "warn", label: "Paused", count: counts.warn },
                            { value: "err", label: "Stopped", count: counts.err },
                            // Finished one-shots are nothing to act on; the bucket
                            // only shows up when there are some to look at.
                            ...(counts.muted > 0 ? [{ value: "muted" as const, label: "Completed", count: counts.muted }] : []),
                        ]}
                    />
                </div>

                {stack && (
                    <div className={shared["scope-row"]}>
                        <button
                            type="button"
                            className={shared["scope-chip"]}
                            title="Show every container on this host"
                            onClick={onClearStack}
                        >
                            stack: <b>{stack}</b><span aria-hidden> ✕</span>
                        </button>
                        <span className={shared.dim}>filtered from the stack you came from</span>
                    </div>
                )}

                {docker?.available && shown.length > 0 && (
                    <div className={shared["scope-row"]} style={{ flexWrap: "wrap" }}>
                        <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                            <input
                                type="checkbox"
                                aria-label="Select all shown containers"
                                checked={tickedShown.length === shown.length}
                                ref={(el) => { if (el) el.indeterminate = tickedShown.length > 0 && tickedShown.length < shown.length; }}
                                onChange={toggleTickAll}
                            />
                            <span className={shared.dim}>{tickedShown.length > 0 ? `${tickedShown.length} selected` : "Select all"}</span>
                        </label>
                        {tickedShown.length > 0 && (
                            <>
                                {BULK_ACTIONS.map(({ action: act, label, applies }) => {
                                    const targets = tickedShown.filter(applies);
                                    return (
                                        <button
                                            key={act}
                                            type="button"
                                            className={cx(shared.btn, shared["btn-sm"], act === "remove" && shared["btn-danger"])}
                                            disabled={task.busy || targets.length === 0}
                                            title={targets.length === 0
                                                ? "Doesn't apply to any of the selected containers"
                                                : targets.length < tickedShown.length
                                                    ? `${targets.length} of the ${tickedShown.length} selected — the rest are already in that state`
                                                    : undefined}
                                            onClick={() => void bulkAction(targets, act)}
                                        >
                                            {label}{targets.length !== tickedShown.length ? ` (${targets.length})` : ""}
                                        </button>
                                    );
                                })}
                                <button type="button" className={cx(shared.btn, shared["btn-sm"])} onClick={clearTicks} disabled={task.busy}>
                                    Clear
                                </button>
                            </>
                        )}
                        {task.busyKey === BULK_KEY && <TaskProgress taskId={task.taskId} label="Working…" />}
                    </div>
                )}

                {(error ?? task.error) && <ErrorBanner>{error ?? task.error}</ErrorBanner>}
                {docker === null && !error && <EmptyState>Loading…</EmptyState>}
                {docker && !docker.available && (
                    <EmptyState>Docker is not available on this server{docker.error ? `: ${docker.error}` : "."}</EmptyState>
                )}

                {docker?.available && (shown.length === 0 ? (
                    <EmptyState>No matching containers.</EmptyState>
                ) : (
                    <DetailedList>
                        {shown.map((c, i) => {
                            const tone = containerTone(c);
                            const isOpen = containerId === c.id;
                            return (
                                <DetailedRow
                                    key={c.id}
                                    tone={tone}
                                    selected={isOpen}
                                    busy={task.busyKey === c.id || (task.busyKey === BULK_KEY && ticked.has(c.id))}
                                    checked={ticked.has(c.id)}
                                    onCheck={(shift) => toggleTick(i, shift)}
                                    // The row only selects; a single container's actions live in
                                    // its drawer, and the tick box feeds the bulk bar above.
                                    onClick={() => (isOpen ? onCloseContainer() : onOpenContainer(c.id))}
                                    title={c.name}
                                    badge={<StatusBadge tone={tone} title={c.completed ? c.state : undefined}>{containerState(c)}</StatusBadge>}
                                    meta={c.status}
                                    secondary={(
                                        <>
                                            <span className={shared.mono}>{c.image}</span>
                                            <PortLinks ports={c.ports} hostIp={hostIp} />
                                            {!stack && c.project && <span>{c.project}</span>}
                                        </>
                                    )}
                                />
                            );
                        })}
                    </DetailedList>
                ))}
            </section>

            {containerId && (
                <ContainerDrawer
                    serverId={serverId}
                    containerId={containerId}
                    container={selected}
                    busy={task.busy}
                    taskId={task.busyKey === containerId ? task.taskId : null}
                    onAction={(container, act) => void action(container, act)}
                    onClose={onCloseContainer}
                />
            )}
        </DrawerLayout>
    );
}
