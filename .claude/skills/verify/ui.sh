#!/usr/bin/env bash
# Boot an isolated control plane + Vite dev server in a private network
# namespace, claim an owner, then run a Playwright script against it.
#
#   ui.sh <dir-with-playwright-core> <script.mjs> <out-dir>
#
# The script is copied into the playwright dir and run from there — ESM resolves
# `import "playwright-core"` from the script's own location, not the cwd. It gets BASE_URL / SC_USER / SC_PASS in its environment and
# <out-dir> as argv[2]. Server and Vite logs land in <out-dir>/logs/.
set -euo pipefail

PW_DIR=$(realpath "$1")
SCRIPT=$(realpath "$2")
OUT=$(mkdir -p "$3" && realpath "$3")
REPO=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
mkdir -p "$OUT/logs"

export PW_DIR SCRIPT OUT REPO
# -p -f --mount-proc: a PID namespace, so server + Vite die with this shell.
# With -n alone, backgrounded children outlive it and pile up across runs.
exec unshare -r -n -p -f --mount-proc bash -c '
  set -e
  ip link set lo up
  DATA=$(mktemp -d)
  (cd "$REPO/apps/server" && SC_DATA_DIR="$DATA" bun src/index.ts > "$OUT/logs/server.log" 2>&1 &)
  for i in $(seq 40); do curl -s -o /dev/null http://127.0.0.1:4141/ && break; sleep 0.5; done
  curl -s -X POST http://127.0.0.1:4141/api/auth/setupOwner -H "Content-Type: application/json" \
    -d "{\"username\":\"admin\",\"password\":\"supersecret1\"}" > /dev/null
  (cd "$REPO/apps/web" && VITE_API_PORT=4141 bunx --bun vite --host 127.0.0.1 --port 5173 --strictPort > "$OUT/logs/vite.log" 2>&1 &)
  for i in $(seq 60); do curl -sf -o /dev/null http://127.0.0.1:5173/ && break; sleep 0.5; done
  cp "$SCRIPT" "$PW_DIR/.ui-run.mjs"
  BASE_URL=http://127.0.0.1:5173/ SC_USER=admin SC_PASS=supersecret1 node "$PW_DIR/.ui-run.mjs" "$OUT"
'
