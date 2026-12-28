# Next items to implement

Open work only. Anything shipped is recorded in [changelog.md](changelog.md) — don't
re-document finished work here, and delete an item from this file once it lands.

## Smaller items

- Better process list? Or is it better to just jump into `htop` in the terminal at that point?
- Host user authorized keys mangement
  - Option to sync authorized keys across all mapped users?
- Fleet dashboard phase 2 — `FleetDashboard.tsx` shipped as a fixed layout on live data. Turning
  its sections into `fleet.*` widgets needs a second registry with its own `WidgetProps` and a
  layout row for the fleet (a reserved host id is enough). See
  [doc/idea_host_dashboard.md](doc/idea_host_dashboard.md) §4. Also pending: proxy route
  reachability / cert state in the Proxy panel (needs the LE introspection listed under Reverse
  proxy), and thresholds (`DISK_WARN`, `SCRUB_STALE_MS`) as settings rather than constants.
  - Dismissing attention items (e.g. a known-failed unit). Decided but not built: _snooze_
    semantics (1 day / 1 week / until undone), stored per host on the control plane like the
    layout, gated by `panel.dashboard.write`; dismissed items stay under the "informational"
    toggle with undo. Needs one issue per failed unit and a stable key per issue
    (`failed-unit:<unit>`, `stack-stopped:<project>`, …). Acknowledge-until-recovery was
    rejected for now: a transient "docker not answering" would clear every stack ack.
- Temperature monitoring?
- compose stack .env management
  - A visual editor and more support in the UI for variables defined in a .env file, as well as attaching and detect the env file on the service
- 1 task failed in the corner is annoying, maybe make it dissapear if you click on it?
- Add proxy route dialog target selection needs improvements (maybe prefix with docker for docker entries? overhaul the entire dialog?)
- Interactive common permission picker

### Container filesystem access

The container drawer's Volumes tab (2026-08-25) browses a container's _mounts_ by reusing the
host `FilesView` rooted at each mount's host-side `source` — every bind and named volume that
`docker inspect` reports carries an absolute host path, so it needed no new agent primitive.

What it can't reach is anything the container writes **outside** a mount: it lives in the
overlay layer, which the agent has no path to. That's exactly where the interesting stuff often
is — debug logs, crash dumps, an app's log dir nobody thought to mount. Exec/Terminal are the
only way in today, which is fine for `cat` and useless for browsing.

Two ways to close it, roughly in order of preference:

- `listDir`/`readFile` variants that shell out to `docker exec` (`ls`-parse, `cat`). Works on
  any driver, works for a stopped container only if you're willing to `docker cp` instead.
  Costs a new node-protocol request pair plus agent handlers — and a decision about what the
  path root is, since `FilesView` assumes host paths throughout.
- Resolve `GraphDriver.Data.MergedDir` from inspect and browse it as a host path (free — it's
  the same trick the Volumes tab already plays). But it's overlay2-only and only valid while
  the container runs, so it's a shortcut, not the answer.

### RBAC follow-ups

Control-plane authorization landed (permission nodes on every operation, editable roles as
bundles of them, per-user grants on top, no-roles as the floor, and per-task-kind gating).
What's left:

- **Per-host scoping.** A node grants an operation on every host; "operator on A, nothing on B"
  can't be expressed. Same shape as the host-user mapping below —
  [doc/idea_proxy_auth_gateway.md](doc/idea_proxy_auth_gateway.md) §1 has the three options.
- **`app.*` has no discovery.** Role and user editors take app permission strings as free
  text with no autocomplete or validation, because SC can't enumerate another app's role
  names. A per-OIDC-client list of expected role names, registered with the client, would give
  a dropdown and typo detection — see [doc/idea_proxy_auth_gateway.md](doc/idea_proxy_auth_gateway.md) §1.
- **In-view gating.** Navigation is filtered and every task-running control is guarded at the
  `useTaskAction` funnel, but individual buttons still render: an operator sees "Remove volume"
  and gets a refusal rather than not seeing it. `useCan()` and `useTaskAction().canRun()` are
  there — the per-button pass across DockerView/ZfsView/ServicesView/FilesView is what's left.
- **Host identity** (`doc/idea_rbac_host_users.md` Part 2): files/exec/docker/systemd still run
  as root regardless of caller. Terminals already map to a system user. This is what would turn
  the permission registry's escalation notes from _documented_ into _bounded_ — see
  [doc/idea_proxy_auth_gateway.md](doc/idea_proxy_auth_gateway.md) §1 "Where this model is
  deliberately incomplete" for the three complications, including that docker doesn't benefit.
- **No audit log.** Task runs record who started them; nothing else does — not file reads, not
  terminal sessions, not any other API call. It's the prerequisite for treating some
  permissions as policy boundaries rather than technical ones, and for grading the escalation
  marks instead of rendering three different hazards as one word.

### System users

Follow-ups to the 2026-07-04 slice (manual mapping + per-host Users tab):

- Per-node mapping overrides (map keyed by machine id) once someone actually has divergent
  usernames per host; today one username applies fleet-wide.
- Provisioning polish: per-host manual create + group editing exist now (mapped-hosts modal in
  Settings → Users); still pending are SC-allocated consistent UIDs across hosts, SSH
  `authorized_keys` management, delete users / change shell-home, and an audit log of who
  opened which terminal.

### Reverse proxy

- Strip the route's path prefix before proxying (a checkbox on the route). The prefix itself
  matches and routes correctly now; Caddy renders it as `path` matchers, so stripping means
  switching those routes to `handle_path` — see `features/proxy/caddy.ts`.
- Test routes: show a mark for whether they're valid (i.e. whether anything is actually behind
  them), and add this to the list of recurring things.
- More introspection into Let's Encrypt: which certificates were fetched, which were attempted
  and failed, which routes are configured and on. This is available in the log today, but that
  isn't good enough.
- Proxy auth gate follow-ups — forward auth itself shipped (per-route policy, host-only cookies
  via ticket handshake). Still open, from [doc/idea_proxy_auth_gateway.md](doc/idea_proxy_auth_gateway.md):
  - **Runtime-verify against a real install.** The rendered config was validated and driven through a
    live Caddy 2.10 against the gate, but not yet via the control plane's own apply on a deployed proxy.
  - **SSO auto-continue** (§5): skip the "Continue as X?" screen for owner-registered clients, so the
    app's own login behind the gate disappears instead of being a second click.
  - **Device tokens** (§7) so phone apps can pass the gate instead of needing a bypass path.
  - **Gate sessions in the Users screen.** They die with their parent SC session, but aren't listed
    or revocable on their own.
  - **Route groups** (§4) — only for sharing one policy across routes now; cookies are per host.
  - Warn when a gated route's upstream is still a published host port reachable around the proxy (§9).
  - Audit log of gate denials.

Open question — the linkage between reverse proxy and apps. Do you create the link in the
proxy, or in the app? Should there be a new port descriptor to help this? How should it work?

- Related: do we need to expose the port on the local network too? For multi-node setups that
  needs a cluster-wide overlay network — no longer out of scope, designed in
  [doc/idea_node_overlay.md](doc/idea_node_overlay.md): WireGuard, in two steps. A per-host
  visibility feature first (read-only, useful on its own), then an SC-managed `wg-sc0` mesh
  after which routes target overlay addresses and the proxy code doesn't change.

## Task system

> Design spec: [docs/task-system.md](docs/task-system.md). Twenty-six kinds implemented —
> `find_wan_ip` (control-plane + per-node), `cmd`, `exec`, `service_action`, the five docker
> ones (`docker_stack_action`, `docker_container_action`, `docker_containers_action`,
> `docker_image_pull`, `docker_compose_action`), the two archive ones (`files_archive_create`,
> `files_archive_extract`), `update_agent`, `debug_fake`, and thirteen `zfs_*` (pool, vdev,
> dataset, snapshot and scrub operations). Run history, task-scoped logs and their UI, run
> timings, and the corner widget + live task modal are implemented. `TaskSchedule` is modelled
> but has no operations behind it; schedules, cancel and resume all remain deferred.

Remaining candidate task kinds (test from the design doc: would you want history of it, a
last-result for it, or to schedule it? if not, it stays plain RPC). Op names are the
post-refactor ones under `apps/server/src/features/`:

- Agent install (`servers/installService`) — multi-step (write binary+cert, install unit,
  hand off); a task would give visible progress + a durable "did it actually finish" record
  instead of just a `startCommand`.
- Control-plane self-update (`settings/updateControlPlane`) — same shape as the agent update
  (kills its own process mid-run), on the control-plane side instead. This is the case that
  actually needs §8.5 resume-across-reconnect: `update_agent` didn't, because only the remote
  agent's connection drops there, never the control plane's own process.
- Proxy apply (`proxy/applyConfig` / `proxy/deploy`) — already returns a `ProxyApplyResult`;
  wrapping it as a task gives apply _history_ instead of only ever seeing the latest result.
- Backups of various kinds — not implemented at all yet (no code exists); would be a new task
  kind built from scratch.

Considered and set aside: user/system-user management (`auth/createUser`,
`auth/setUserSystemUser`, `auth/revokeUserSession`, …) wants an _audit log_, not
run-history-with-last-result — different shape, likely a separate feature.
`servers/probeInstallPath`, `system-users/hostStatus`, `settings/getControlPlaneStatus` and
`docker/volumeRemove` are reads/probes or instantaneous+unambiguous — the doc explicitly
excludes plain reads ("you don't schedule a directory listing").

Wanted beyond that: in-run status updates (a kind reporting "3 of 7" rather than only emitting
log lines). Further down the road (not for v1), long-running tasks that need progress tracking
for resuming.

**Scheduled tasks** — a sub-feature that runs tasks on an interval. Unsure about the naming; the
goal is: on the interval/trigger/whatever, create a task instance. Maybe this becomes a flows
thing, with various triggers?

## Big tasks pending design, do not automatically implement these unless prompted specifically

### Module based system

Split Server Central up into modules, each providing rpc commands and events, tasks, roles, and
so on.

`module` is probably reserved in JS/TypeScript (or in whatever languages we may use in the
future), so find a new word for it as well (plugin?).

### Reverse proxy — v1 shipped 2026-07-13, follow-ups pending

> Design + deferral ladder: [doc/idea_reverse_proxy.md](doc/idea_reverse_proxy.md). v1 is
> implemented (`apps/server/src/proxy/`, Proxy view in the web app): SC-deployed Caddy on one
> designated node, routes = host → `{node, published host port}`, LAN-IP upstreams uniformly.
> Still deferred, in order: sc-proxy shared docker network (same-node, no published ports),
> then the WireGuard overlay ([doc/idea_node_overlay.md](doc/idea_node_overlay.md)) — promoted
> from "endgame" to second, because routes then target overlay addresses and the proxy code
> doesn't change; tunneling app traffic through SC stays rejected except as a last-resort
> fallback. After those: DOCKER-USER source restriction for gated cross-node routes (largely
> moot once the overlay lands), forward_auth role gating (no longer blocked — RBAC v2 shipped
> the Role-set redesign it was waiting on),
> per-route reachability probes (the `httpRequest` agent primitive for them exists),
> DNS-01/wildcard certs.
> Not runtime-verified against a real dockerd yet: the deploy/apply path was exercised end to end
> in a netns (honest failures), but an actual Caddy bring-up + /load on a docker host is pending.

### App system — the layer above compose stacks

**Status (2026-08-21): the v1 "App" was renamed to what it always was — a compose stack — and
folded into the host's Docker tab (see changelog). `App` is now free for the layer above, which
is designed here but not built.**

Still missing on the compose-stack side, unchanged by the rename: the running/disk/reconcile
status merge from `doc/idea_stack_registry.md` §2. The fleet-wide "every stack on every host"
list was deliberately given up — a stack is host-scoped, and that view belongs to Apps.

Design settled in discussion 2026-08-21. An **App** is fleet-scoped and has no runtime of its
own; compose stacks are host-scoped and are what actually runs. An App owns/links: one or more
stacks, an optional OIDC client, proxy routes, backup policy, and (later) app-provided roles.
Decisions worth not relitigating:

- **Sub-resources keep their own stores and gain an optional `appId`** — never embedded in
  the App record. An OIDC client is usually something SC doesn't run; a stack usually has no
  login. Both must stay valid standalone. Deletion semantics differ per section and should be
  decided explicitly: OIDC client survives app deletion (its secret is deployed inside the
  app), backup policy dies with it, a route survives but warns.
- **App drops `hostId`.** That's the actual modeling win: a stack is one machine by nature,
  an App's identity/routes/roles are not. Today's `ComposeStack.hostId` stays where it is.
- **Creating a stack through SC should create its App 1:1, silently**, with "adopt" on
  unregistered ones. If the App layer is opt-in, it stays empty and backups/SSO never get
  configured — which was the point.
- **Config tracking is observation-based, not authorship-based.** No GitOps: the host stays
  source of truth, nothing reconciles or reverts, hand-editing on a live host stays
  legitimate. SC hashes the tracked files and appends a version whenever the hash moves,
  regardless of who moved it — UI edits get attributed, out-of-band edits get recorded as
  "changed on host". Authorship-based tracking would miss exactly the changes that matter.
  `listDir` already returns `modifiedAt`/`sizeBytes`, so the poll is cheap and needs no new
  agent primitive. The tracked set is hand-picked per app (not all of `volumes/`), and is
  probably the same picker as the backup one.
- **Backup is hand-picked volumes + a policy each**, not the five-way classification in
  `doc/idea_backup_secrets.md`. Keep exactly one bit of that taxonomy: _can this be copied
  hot, or does it need the container stopped / a dump_ — hot-copying a live postgres dir
  yields a backup that restores corrupt. Policy lives on the App; per-volume classification
  stays on the stack, and a policy referencing a volume that no longer exists must surface
  loudly, never silently drop out of the backup set.
- **Templates are the best justification for the App layer**, and mostly don't need the role
  work: a template carries a compose stack, port classification (which port is the HTTP UI →
  one-click proxy route), a settings schema, and an OIDC/roles section that can sit inert
  until roles land. Port classification is the cheapest high-value piece; proxy v1 already
  exists to consume it.
- **Template settings render once, at install. Never re-render.** A re-rendering template is
  a reconciler, and that's the drift problem again at smaller scale. Structural choices
  (services, volumes, networks) are frozen after scaffolding; scalar knobs (ports,
  passwords, limits, flags) live in `.env`, which compose interpolates natively and which
  has no merge problem — so those stay editable in the UI forever. No template _updates_ in
  v1; install is a one-way scaffold.
- **Template distribution starts narrow**: local files and a pasted git URL, not a
  browsable registry. A template is arbitrary compose on a host — closer to `curl | sh` than
  to installing a package.

Sequencing note: the Role-set redesign this section was sequenced around has shipped as RBAC v2
— editable roles as permission bundles, `app.*` grants per user, enforced on every operation.
App-provided roles and proxy `forward_auth` gating are no longer waiting on anything
structural; what they still want is the `app.*` discovery gap in the RBAC list above, so a
template can declare its role names instead of an operator typing them as free text.

### Terminal session persistence / tmux session manager

> Prompted by real usage feedback (2026-08-17): the web terminal (`TerminalView.tsx`) is a bare
> host-shell PTY, ephemeral and tied 1:1 to the WebSocket connection
> (`AgentConnection.openShell()`, `host-agent.ts`) — navigating away or losing the tab kills it
> instantly, with no persistence underneath to reattach to. The confirm-before-leaving guard
> that shipped same-day is a band-aid, not a fix: the actual ask is persistent, named sessions
> you can walk away from and come back to.
>
> Real fix: back the terminal with **tmux sessions on the host** instead of a raw shell:
>
> - New agent-side primitives: list tmux sessions (name, created time, attached clients), create
>   a named session, kill a session, capture recent pane output (`tmux capture-pane`) for a
>   preview without attaching.
> - `openShell` (or a new `openTmuxSession`) attaches to a chosen session (`tmux attach -t
<name>`) instead of spawning a bare shell — the PTY dies with the WS same as today, but the
>   tmux session underneath survives, so reattaching later resumes exactly where you left off.
> - New UI: a session-card list (name, recent-output preview, "attach"/"kill"/rename) ahead of
>   the terminal view itself, replacing the current "Terminal" tab's straight-into-a-shell
>   behavior. The card list becomes the new tab landing; clicking a card opens the existing
>   `TerminalView` attached to that session.
> - Naming/lifecycle: who creates the first session for a host (auto-create "main" on first
>   visit vs. explicit create-only)? Do idle sessions ever get reaped, or live until manually
>   killed? Needs a decision before implementing.
> - Depends on tmux being present on the target host — same "not present" fallback question as
>   other host-tool-dependent features (`ip -j`, compose plugin, …); probably fall back to the
>   current bare-shell behavior with a note if `tmux` isn't found.

### Manual-install supervisor script

> Design spec: [docs/manual-install-supervisor.md](docs/manual-install-supervisor.md).
> Manual (custom) installs currently spawn the agent one-shot, so self-update's "exit and let
> the supervisor re-exec" leaves them dead. Plan: write a self-restarting `sc-agent-run.sh` into
> the install dir (Restart=always equivalent) and emit the agent pid to a file. Not yet
> implemented.

### Backup, config tracking & secrets

> Design spec: [doc/idea_backup_secrets.md](doc/idea_backup_secrets.md) (2026-07-25).
> SC as the abstraction layer above the OS: every stack, every piece of app config, and
> SC's own state declared in SC and backed up to a central repo, so an OS reinstall is
> recoverable. Core model — classify by _who writes it_, not by which layer it belongs to.
> Per-volume classification (`declared` / `captured` / `regenerable` / `external`, with
> unclassified as a **blocking** state so backups never silently lie), plus a `tracked`
> class for individual files SC observes but doesn't own (the `postgresql.conf`-inside-PGDATA
> case). Four destinations: plaintext git repo, an encrypted secret blob with **bounded**
> retention (deliberately _not_ in git — history can't be un-published on GitHub, and
> retained ciphertext makes rotation meaningless), an encrypted restic archive store for
> app-written volumes, and nothing. Compose files never contain secrets, only `${sc:...}`
> references materialized at deploy. Drift detection is the actual deliverable — being in
> git is worthless if nothing compares.
> Depends on the stack registry (per-volume metadata hangs off `StackRoot`). Open question
> flagged there: SC-as-repo-writer (leaning) vs full GitOps reconcile.
