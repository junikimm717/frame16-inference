#!/usr/bin/env bash
# deploy/serve-gemma.sh [start|stop|status|logs]
# Standalone controller for the Gemma 4 26B-A4B v12 translation llama-server.
set -euo pipefail
ROOT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
# shellcheck source=deploy/gemma.env
source "$ROOT/deploy/gemma.env"
LOG="${LOG:-$ROOT/translate/gemma.log}"

stop_srv() {
  pkill -f "llama-server.*--port $PORT" 2>/dev/null || pkill -f "llama-server" 2>/dev/null || true
  for _ in $(seq 30); do
    pgrep -f "llama-server" >/dev/null 2>&1 || return 0
    sleep 0.25
  done
  pkill -9 -f "llama-server" 2>/dev/null || true
}

case "${1:-start}" in
  stop)   stop_srv; echo "stopped Gemma translation server on :$PORT"; exit 0 ;;
  logs)   exec tail -f "$LOG" ;;
  status)
    pgrep -af "llama-server.*--port $PORT" || echo "not running"
    curl -fs -m 3 "http://127.0.0.1:$PORT/health" >/dev/null && echo "healthy on :$PORT" || echo "not answering on :$PORT"
    exit 0 ;;
  start) ;;
  *) echo "usage: $0 [start|stop|status|logs]" >&2; exit 2 ;;
esac

stop_srv
export_gemma_env
gemma_server_args

nohup "$BIN/llama-server" "${GEMMA_ARGS[@]}" >"$LOG" 2>&1 &

for i in $(seq 120); do
  if curl -fs "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    echo "Gemma 4 v12 ready on :$PORT after ${i}s (EC=${EXPERT_CACHE}MiB, B=${BATCH})"
    warm_gemma_cache
    exit 0
  fi
  sleep 1
done
echo "Failed to start; see $LOG" >&2; tail -n 20 "$LOG" >&2; exit 1
