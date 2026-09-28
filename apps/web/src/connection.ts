import type { ApiEvent, MetricsSnapshot, ServerEntry, TaskLogLine, TaskRun, UserInfo } from "@central/shared";
import { userCan } from "@central/shared";
import { api, getToken, wsUrl } from "./api";
import { isTerminalStatus } from "./taskFormat";

const METRICS_CLIENT_MAX = 720;
/** Client-side mirror of the server's per-run log cap (TaskRunner.MAX_LOG_LINES). */
const TASK_LOG_CLIENT_MAX = 2000;
/** How often {@link ConnectionManager.waitForTask} falls back to asking, while
 *  the events socket is down and no `taskUpdate` can reach us. */
const TASK_WAIT_FALLBACK_POLL_MS = 3000;

export type ConnectionState = {
    connected: boolean;
    connecting: boolean;
    servers: ServerEntry[];
    /** Whether `servers` has been heard from the backend yet (`servers/list` or
     *  the socket's init). Before that an empty list means "not loaded", not
     *  "no agents". Stays true across reconnects — the last list is still the
     *  best one there is. */
    serversLoaded: boolean;
    /** serverId → snapshots, oldest first. Live samples for every host; the
     *  hour before the page loaded only for hosts a view asked to backfill
     *  ({@link ConnectionManager.requestMetricsHistory}). */
    metrics: Record<string, MetricsSnapshot[]>;
    /** Recent task runs, newest first. Empty until `tasks/list` answers, which
     *  happens just after connect rather than as part of it. */
    tasks: TaskRun[];
    /** taskId → log lines seen so far, oldest first. Only populated for runs a
     *  view has fetched or that logged while this page was connected. */
    taskLogs: Record<string, TaskLogLine[]>;
    conn: { sendCommand: typeof api };
};

class ConnectionManager {
    private lastListenerId = 0;
    private listeners: Map<number, (state: ConnectionState) => void> = new Map();
    private ws: WebSocket | null = null;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private running = false;
    private user: UserInfo | null = null;
    /** Bumped on every `init` (and on stop), so a fetch started for one
     *  connection can't land its answer on the next. 0 = no init yet. */
    private generation = 0;
    /** Hosts some view wants the backfilled history of; refetched on reconnect. */
    private metricsWanted = new Set<string>();
    /** serverId → the generation its history was fetched under. */
    private metricsFetched = new Map<string, number>();
    /** Runs a `taskUpdate` has delivered since the `tasks/list` fetch started —
     *  newer than whatever that fetch returns for them. */
    private liveTaskIds = new Set<string>();

    private state: Omit<ConnectionState, "conn"> = {
        connected: false,
        connecting: true,
        servers: [],
        serversLoaded: false,
        metrics: {},
        tasks: [],
        taskLogs: {},
    };

    /** Open the events socket. Called once the user is authenticated. */
    start(user: UserInfo) {
        if (this.running) {
            return;
        }
        this.running = true;
        this.user = user;
        this.connect();
        this.loadServers();
    }

    /** Close the socket and reset state (on logout / auth loss). */
    stop() {
        this.running = false;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
        }
        this.reconnectTimer = null;
        if (this.ws) {
            // Strip handlers before closing: the close handshake is a network
            // round trip, not instant, and React StrictMode's dev-only double
            // mount/unmount calls stop() then start() back to back — without
            // this, the old socket's onmessage stays live and double-delivers
            // every broadcast (incl. taskLog) until its close actually lands.
            this.ws.onopen = null;
            this.ws.onclose = null;
            this.ws.onmessage = null;
            this.ws.onerror = null;
            this.ws.close();
        }
        this.ws = null;
        this.generation++;
        this.metricsWanted.clear();
        this.metricsFetched.clear();
        this.update({ connected: false, connecting: true, servers: [], serversLoaded: false, metrics: {}, tasks: [], taskLogs: {} });
    }

    private connect() {
        if (!this.running) {
            return;
        }
        const token = getToken();
        if (!token) {
            return;
        }
        const ws = new WebSocket(wsUrl("/events", { token }));
        this.ws = ws;
        // Guard every handler against `this.ws` having moved on (belt-and-braces
        // alongside stop()'s handler-stripping above) so a stale socket can never
        // apply a stray event or clobber state a newer connection already set.
        ws.onopen = () => {
            if (this.ws !== ws) {
                return;
            }
            this.update({ connected: true, connecting: false });
        };
        ws.onclose = () => {
            if (this.ws !== ws) {
                return;
            }
            this.ws = null;
            if (!this.running) {
                return;
            }
            this.update({ connected: false, connecting: true });
            this.reconnectTimer = setTimeout(() => this.connect(), 3000);
        };
        ws.onerror = (err) => console.error("WebSocket error", err);
        ws.onmessage = (event) => {
            if (this.ws !== ws) {
                return;
            }
            this.handleEvent(JSON.parse(event.data) as ApiEvent);
        };
    }

    private handleEvent(event: ApiEvent): void {
        switch (event.kind) {
            case "init":
                // Only the server list comes with the socket, so the page can
                // render now; history is pulled separately and merged in.
                this.generation++;
                this.update({ servers: event.data.servers, serversLoaded: true });
                this.loadTasks();
                for (const serverId of this.metricsWanted) {
                    this.loadMetricsHistory(serverId);
                }
                break;
            case "serversUpdate":
                this.update({ servers: event.data });
                break;
            case "statusUpdate": {
                const servers = this.state.servers.map((s) =>
                    s.id === event.data.serverId ? { ...s, status: event.data } : s,
                );
                this.update({ servers });
                break;
            }
            case "metrics": {
                const { serverId, snapshot } = event.data;
                const history = [...(this.state.metrics[serverId] ?? []), snapshot].slice(-METRICS_CLIENT_MAX);
                this.update({ metrics: { ...this.state.metrics, [serverId]: history } });
                break;
            }
            case "taskUpdate": {
                const run = event.data;
                this.liveTaskIds.add(run.id);
                const rest = this.state.tasks.filter((t) => t.id !== run.id);
                this.update({ tasks: [run, ...rest] });
                break;
            }
            case "taskLog": {
                const { taskId, lines } = event.data;
                const existing = this.state.taskLogs[taskId] ?? [];
                const merged = [...existing, ...lines].slice(-TASK_LOG_CLIENT_MAX);
                this.update({ taskLogs: { ...this.state.taskLogs, [taskId]: merged } });
                break;
            }
        }
    }

    /**
     * Ask for a host's recent metrics history, not just the samples streamed
     * since the page loaded. Idempotent — call it from every view that charts
     * the host. Remembered across reconnects: a view mounted before the socket
     * is up (or while it's down) gets its backfill on the next `init`.
     */
    requestMetricsHistory(serverId: string): void {
        this.metricsWanted.add(serverId);
        if (this.generation > 0 && this.state.connected) {
            this.loadMetricsHistory(serverId);
        }
    }

    private loadMetricsHistory(serverId: string): void {
        const gen = this.generation;
        if (this.metricsFetched.get(serverId) === gen) {
            return;
        }
        this.metricsFetched.set(serverId, gen);
        api("servers", "getMetricsHistory", { serverId }).then(
            (history) => {
                if (gen !== this.generation) {
                    return;
                }
                // Live samples that arrived while this was in flight are newer
                // than anything in `history`; anything older (a previous
                // connection's) is covered by it.
                const end = history.at(-1)?.ts ?? -Infinity;
                const live = (this.state.metrics[serverId] ?? []).filter((s) => s.ts > end);
                const merged = [...history, ...live].slice(-METRICS_CLIENT_MAX);
                this.update({ metrics: { ...this.state.metrics, [serverId]: merged } });
            },
            // Typically an offline host — nothing to backfill. Forget the attempt
            // so a later request (or the next init) retries.
            () => this.metricsFetched.delete(serverId),
        );
    }

    /**
     * The server list over plain HTTP, raced against the socket's init.
     *
     * A websocket always needs a fresh connection — TCP, TLS, upgrade — while
     * this request rides the keep-alive one the page already opened. Behind a
     * tunnel or port forward that setup is the slow part of the first paint, so
     * whichever answers first fills the page; init supersedes this regardless
     * (it bumps the generation), since it's the start of the live stream.
     */
    private loadServers(): void {
        if (!userCan(this.user, "panel.servers.read")) {
            return;
        }
        const gen = this.generation;
        api("servers", "list", undefined).then(
            (servers) => {
                if (gen === this.generation) {
                    this.update({ servers, serversLoaded: true });
                }
            },
            // The socket's init will carry the list anyway.
            () => { },
        );
    }

    private loadTasks(): void {
        if (!userCan(this.user, "panel.tasks.read")) {
            return;
        }
        const gen = this.generation;
        this.liveTaskIds.clear();
        api("tasks", "list", {}).then(
            (runs) => {
                if (gen !== this.generation) {
                    return;
                }
                const live = this.state.tasks.filter((t) => this.liveTaskIds.has(t.id));
                const liveIds = new Set(live.map((t) => t.id));
                this.update({ tasks: [...live, ...runs.filter((r) => !liveIds.has(r.id))] });
            },
            (err) => console.error("Failed to load tasks", err),
        );
    }

    /**
     * Resolve once a run reaches a terminal status.
     *
     * Driven by the `taskUpdate` events this socket already receives, so a call
     * site waiting on a run costs no requests at all — the same events that keep
     * TasksView and the task modal live. The slow poll below is a fallback for
     * exactly one case: the socket being down, which is also the only time no
     * event can arrive on its own.
     */
    waitForTask(id: string): Promise<TaskRun> {
        return new Promise((resolve) => {
            let listenerId: number | null = null;
            let timer: ReturnType<typeof setInterval> | null = null;
            let done = false;

            const finish = (run: TaskRun) => {
                done = true;
                if (listenerId !== null) {
                    this.removeListener(listenerId);
                }
                if (timer) {
                    clearInterval(timer);
                }
                resolve(run);
            };

            const check = (tasks: TaskRun[]): void => {
                if (done) {
                    return;
                }
                const run = tasks.find((t) => t.id === id);
                if (run && isTerminalStatus(run.status)) {
                    finish(run);
                }
            };

            // addListener fires synchronously, so an already-finished run resolves
            // here — before there's a listener id to remove, hence the `done` flag
            // and the cleanup right after.
            listenerId = this.addListener((state) => check(state.tasks));
            if (done) {
                this.removeListener(listenerId);
                return;
            }

            timer = setInterval(() => {
                if (this.state.connected) {
                    return;
                }
                void api("tasks", "get", { id }).then(
                    (run) => { if (run) { check([run]); } },
                    () => { /* retried on the next tick */ },
                );
            }, TASK_WAIT_FALLBACK_POLL_MS);
        });
    }

    /**
     * Seed a run's log buffer from a `getTaskLogs` fetch (called by a view when
     * it first shows a run's logs). No-ops if lines have already arrived live —
     * the live stream is authoritative once it starts.
     */
    seedTaskLogs(taskId: string, lines: TaskLogLine[]): void {
        if (this.state.taskLogs[taskId] !== undefined) {
            return;
        }
        this.update({ taskLogs: { ...this.state.taskLogs, [taskId]: lines } });
    }

    private update(patch: Partial<Omit<ConnectionState, "conn">>): void {
        this.state = { ...this.state, ...patch };
        for (const l of this.listeners.values()) {
            l(this.getState());
        }
    }

    getState(): ConnectionState {
        return { ...this.state, conn: { sendCommand: api } };
    }

    addListener(listener: (s: ConnectionState) => void): number {
        const id = this.lastListenerId++;
        this.listeners.set(id, listener);
        listener(this.getState());
        return id;
    }

    removeListener(id: number): void {
        this.listeners.delete(id);
    }
}

export const connectionManager = new ConnectionManager();
