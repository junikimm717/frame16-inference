#!/usr/bin/env bash
# deploy/serve-qwen4.sh [100k|64k|code|stop|status|logs]
# Standalone controller for the Qwen4-35B-A3B v14 llama-server.
set -euo pipefail
ROOT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
MODE="${1:-100k}"
LOG="${LOG:-$ROOT/framechat/qwen4.log}"

# Apply preset defaults before sourcing qwen4.env (caller env overrides still win)
case "$MODE" in
  100k) : "${CTX:=102400}" "${UBATCH:=2048}" "${EXPERT_CACHE:=2100}" ;;
  64k)  : "${CTX:=65536}"  "${UBATCH:=2048}" "${EXPERT_CACHE:=2600}" ;;
  code) : "${CTX:=65536}"  "${UBATCH:=2048}" "${EXPERT_CACHE:=2600}" "${SAM_MAX:=3}" ;;
  stop|status|logs) ;;
  *) echo "usage: $0 [100k|64k|code|stop|status|logs]" >&2; exit 2 ;;
esac

# shellcheck source=deploy/qwen4.env
source "$ROOT/deploy/qwen4.env"

stop_srv() {
  pkill -f "llama-server.*--port $PORT" 2>/dev/null || pkill -f "llama-server" 2>/dev/null || true
  for _ in $(seq 30); do
    pgrep -f "llama-server" >/dev/null 2>&1 || return 0
    sleep 0.25
  done
  pkill -9 -f "llama-server" 2>/dev/null || true
}

case "$MODE" in
  stop)   stop_srv; echo "stopped Qwen4 server"; exit 0 ;;
  logs)   exec tail -f "$LOG" ;;
  status)
    pgrep -af "llama-server" || echo "not running"
    curl -fs -m 3 "http://127.0.0.1:$PORT/health" >/dev/null && echo "healthy on :$PORT" || echo "not answering on :$PORT"
    exit 0 ;;
esac

stop_srv
export_qwen4_env
qwen4_server_args

nohup "$BIN/llama-server" "${QWEN4_ARGS[@]}" >"$LOG" 2>&1 &

for i in $(seq 120); do
  if curl -fs "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    echo "Qwen4 v14 ($MODE, CTX=$CTX, UBATCH=$UBATCH, CACHE=${EXPERT_CACHE}MiB) ready on :$PORT after ${i}s"
    exit 0
  fi
  sleep 1
done
echo "Failed to start; see $LOG" >&2; tail -n 20 "$LOG" >&2; exit 1
