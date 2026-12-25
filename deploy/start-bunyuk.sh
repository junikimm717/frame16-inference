#!/usr/bin/env bash
# Foreground launcher for the full translation stack:
#   1. Gemma 4 26B-A4B v12 llama-server (127.0.0.1:8081)
#   2. translate/tl serve with WebSocket streaming /api/ws (127.0.0.1:8090)
#   3. Optional Cloudflare Tunnel (set TUNNEL=0 to run local-only)
set -euo pipefail
ROOT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
# shellcheck source=deploy/gemma.env
source "$ROOT/deploy/gemma.env"

TL_ADDR="${TL_ADDR:-127.0.0.1:8090}"
TUNNEL="${TUNNEL:-1}"
LOGDIR="${LOGDIR:-$ROOT/translate}"

PIDS=()
cleanup() {
  for p in "${PIDS[@]}"; do
    kill "$p" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Stop any stale llama-server holding the GPU
pkill -f "llama-server" 2>/dev/null || true
for _ in $(seq 20); do
  pgrep -f "llama-server" >/dev/null 2>&1 || break
  sleep 0.25
done

# 1. Start Gemma 4 v12 llama-server
export_gemma_env
gemma_server_args
"$BIN/llama-server" "${GEMMA_ARGS[@]}" >"$LOGDIR/gemma.log" 2>&1 &
PIDS+=($!)

for i in $(seq 120); do
  if curl -fs "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    echo "Gemma 4 v12 ready on :$PORT after ${i}s"
    break
  fi
  sleep 1
done

warm_gemma_cache
echo "Prompt & expert cache warmed"

# 2. Start WebSocket-enabled tl serve
"$ROOT/translate/tl" serve -addr "$TL_ADDR" -url "http://127.0.0.1:$PORT" >"$LOGDIR/tl-serve.log" 2>&1 &
PIDS+=($!)
echo "tl serve listening on http://$TL_ADDR/ (HTTP + /api/ws)"

# 3. Start Cloudflare Tunnel (or stay in foreground if local-only)
CF_CONFIG="${CF_CONFIG:-$HOME/.cloudflared/tl.yml}"
if [ "$TUNNEL" != "0" ] && [ -f "$CF_CONFIG" ]; then
  CLOUDFLARED="${CLOUDFLARED:-$(command -v cloudflared || echo "$HOME/.local/bin/cloudflared")}"
  exec "$CLOUDFLARED" tunnel --config "$CF_CONFIG" run "${CF_TUNNEL_NAME:-tl}"
else
  echo "running local-only (set CF_CONFIG to enable Cloudflare Tunnel)"
  wait
fi
