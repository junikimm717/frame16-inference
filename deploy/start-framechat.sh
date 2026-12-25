#!/usr/bin/env bash
# Foreground launcher for the full chat stack:
#   1. Qwen4-35B-A3B v14 llama-server (127.0.0.1:8080, 100K ctx)
#   2. framechat Preact + Go WebSocket/SSE web UI (127.0.0.1:8092)
#   3. GPU/CPU/slot telemetry daemon (10 Hz active / 1 Hz idle)
#   4. Optional Cloudflare Tunnel (set TUNNEL=0 to run local-only)
set -euo pipefail
ROOT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
# shellcheck source=deploy/qwen4.env
source "$ROOT/deploy/qwen4.env"

APP_ADDR="${FRAMECHAT_ADDR:-127.0.0.1:8092}"
TUNNEL="${TUNNEL:-1}"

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

# 1. Start Qwen4 v14 llama-server
export_qwen4_env
qwen4_server_args
"$BIN/llama-server" "${QWEN4_ARGS[@]}" >"$ROOT/framechat/qwen4.log" 2>&1 &
PIDS+=($!)

for i in $(seq 120); do
  if curl -fs "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    echo "Qwen4 v14 ready on :$PORT after ${i}s (CTX=$CTX, UBATCH=$UBATCH, CACHE=${EXPERT_CACHE}MiB)"
    break
  fi
  sleep 1
done

# 2. Start framechat Preact/Go server
"$ROOT/framechat/framechat" -addr "$APP_ADDR" -url "http://127.0.0.1:$PORT" -turns-log "$ROOT/framechat/turns.jsonl" >"$ROOT/framechat/web.log" 2>&1 &
PIDS+=($!)
echo "framechat UI listening on http://$APP_ADDR/ (turns -> $ROOT/framechat/turns.jsonl)"

# 3. Start lightweight GPU/CPU/slot telemetry collector
if [ "${TELEMETRY:-1}" != "0" ] && [ -x "$ROOT/framechat/telemetry.py" ]; then
  python3 "$ROOT/framechat/telemetry.py" --daemon --url "http://127.0.0.1:$PORT" >/dev/null 2>&1 &
  PIDS+=($!)
  echo "telemetry collector active -> $ROOT/framechat/telemetry.jsonl"
fi

# 4. Run Cloudflare Tunnel (or stay in foreground if local-only)
if [ "$TUNNEL" != "0" ] && { [ -n "${TUNNEL_TOKEN:-}" ] || [ -f "$ROOT/framechat/.tunnel-token" ]; }; then
  export TUNNEL_TOKEN="${TUNNEL_TOKEN:-$(cat "$ROOT/framechat/.tunnel-token")}"
  CLOUDFLARED="${CLOUDFLARED:-$(command -v cloudflared || echo "$HOME/.local/bin/cloudflared")}"
  exec "$CLOUDFLARED" tunnel run
else
  echo "running local-only (set TUNNEL_TOKEN or framechat/.tunnel-token to enable Cloudflare Tunnel)"
  wait
fi
