---
name: verify
description: Boot and drive the real Server Central control plane for runtime verification of server/API changes, and screenshot/drive the web UI in headless Chromium.
---

# Verifying Server Central changes

## Surface

The control plane is one Bun process: HTTP API on **:4141** (ops are
`POST /api/<namespace>/<op>` with a JSON body, bearer token auth — e.g.
`/api/auth/login`, `/api/proxy/getState`), node WS server on **:4142**
(hardcoded `NODE_SERVER_PORT`), embedded agent in-process. The web app is a
thin client over those ops (`apps/web/src/api.ts` builds the URL from
`namespace` + `operation`), so most UI changes can be verified at the HTTP
surface — and when layout/UX matters, in a real browser (see below).

## Launch (isolated from the dev instance)

The dev server usually already occupies 4141/4142 and `4142` has **no env
override**, so a second instance crashes on bind. Run the real entry in a
private network namespace instead — no source changes, normal ports:

```bash
unshare -r -n -p -f --mount-proc bash -c '
  ip link set lo up
  DATA=$(mktemp -d)
  (cd apps/server && SC_DATA_DIR="$DATA" bun src/index.ts > "$DATA/server.log" 2>&1 &)
  # poll until up (any HTTP answer will do):
  for i in $(seq 30); do curl -s -o /dev/null http://127.0.0.1:4141/ && break; sleep 0.5; done
  ...
'
```

- `SC_DATA_DIR` isolates all state (users, TLS, agents); `PORT` overrides 4141 only.
- `SC_BIND` sets the listen address and `SC_TRUSTED_PROXIES` (comma-separated) the
  proxies whose `X-Forwarded-For` is believed — both useful for probing the
  behind-a-proxy paths without a proxy (see `docs/reverse-proxy.md`).
- Boot takes ~2s (3s STUN timeout fires harmlessly without network; DNS fails fast in the ns).
- Inside the userns you are fake-root: `useradd`/`usermod` run for real but
  can't write `/etc/passwd`/`/etc/group` → clean error-path probes, no host mutation.
- **Keep `-p -f --mount-proc`.** With `-n` alone, the backgrounded server and
  Vite outlive the shell and silently pile up across runs (each in its own
  netns, so nothing collides to warn you). The PID namespace makes the kernel
  kill them when the shell exits — so run the whole session (server, curl
  probes, browser) inside one `bash -c`.

## Drive the API

```bash
API=http://127.0.0.1:4141/api
# First run: claim ownership — the response carries the bearer token
curl -s -X POST $API/auth/setupOwner -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"supersecret1"}'
# Later sessions: $API/auth/login with the same body. Auth state: $API/auth/getState (data null).
# Any other op: POST $API/<namespace>/<op>
curl -s -X POST $API/<namespace>/<op> -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '<data json>'
```

Op names live in the feature modules (`apps/server/src/features/*/feature.ts`)
and the web client's `api("<namespace>", "<op>", …)` calls. An unknown path
answers `{"error":"Unknown command: …"}`. Useful probes: unauthenticated → 401;
non-owner token against owner-only ops → `{"error":"Only the owner can do this"}`;
create extra users via the users ops + `auth/login`.

## Drive the web UI (headless Chromium)

Playwright's browsers are cached in `~/.cache/ms-playwright` (chromium +
headless shell); the npm package is **not** a project dependency, so install
`playwright-core` into a throwaway directory — never into the repo:

```bash
PW=$(mktemp -d) && (cd "$PW" && bun init -y >/dev/null && bun add playwright-core)
# its browsers.json must name a chromium revision present in ~/.cache/ms-playwright
grep -A2 '"name": "chromium"' "$PW/node_modules/playwright-core/browsers.json"
```

Then `ui.sh` (next to this file) boots the control plane + Vite in a namespace,
claims an owner, and runs a Playwright script of yours with Node:

```bash
.claude/skills/verify/ui.sh "$PW" my-script.mjs <out-dir>
```

Your script is copied into `$PW` before it runs (so `import "playwright-core"`
resolves — import anything else by absolute path). It gets `BASE_URL`,
`SC_USER`, `SC_PASS` in the environment and the out dir as `argv[2]`;
`login.mjs` (also next to this file) signs in through the form. Minimal script:

```js
import { chromium } from "playwright-core";
import { login } from "/abs/path/.claude/skills/verify/login.mjs";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
const errors = []; page.on("pageerror", (e) => errors.push(String(e)));
await login(page);
await page.goto(process.env.BASE_URL + "#/proxy"); await page.waitForTimeout(800);
await page.screenshot({ path: `${process.argv[2]}/proxy.png` });
console.log("PAGE ERRORS:", JSON.stringify(errors));
await browser.close();
```

Look at the screenshots with the Read tool. Gotchas learned the hard way:

- **Vite only proxies the API when `VITE_API_PORT` is set** (`ui.sh` sets it).
  Without it every call falls through to the SPA → the login form shows "HTTP 404".
- Seeding `sc-auth-token` into localStorage does **not** get you past login —
  sign in through the form (`login.mjs`).
- `ui.sh` serves Vite on 5173, not the usual 5151, so console errors about
  `ws://127.0.0.1:5151` are the events socket missing the dev port — harmless
  for layout checks; filter on `pageerror` for real failures.
- Hash routes (`#/...`) are client-side: `page.goto` to another hash keeps React
  state alive. A component that seeds state from route params on mount needs a
  `key`, or it will show stale state — worth testing deliberately.
- `getByRole("button", { name: "Next" })` is substring-matched; pass
  `exact: true` when card labels can contain the word.

## Multi-node / real Docker hosts

`bun run lab up` (see `apps/server/test/e2e/lab-cli.ts`) boots container hosts,
runs a control plane on node 1 (API on **4241**, UI on **5251**, owner
`lab` / `labpassword`) and enrolls the rest — for anything needing real agents,
Docker, or Swarm. For a single-agent flow inside the namespace instead, spawn
the real `--agent` subprocess (see `apps/server/test/integration/helpers.ts`
`spawnTestAgent`).
