#!/usr/bin/env bash
#
# battery-guard.sh — run long benchmarks without draining the battery.
#
# Under full load this laptop can use more power than its charger supplies. The
# guard lets work run until the battery gets low, pauses it until the battery
# has recharged, then goes on, as often as needed.
#
#   battery-guard.sh run CMD...    run CMD, pausing it (and its children) as needed
#   battery-guard.sh watch PID     the same for a process that is already running
#   battery-guard.sh gate          between two tasks: return at once, or wait for a
#                                  recharge first (no task is interrupted)
#   battery-guard.sh status
#
# Env: BAT_GATE=45 (gate waits below this %), BAT_LOW=35 (run/watch pause at this %),
#      BAT_HIGH=90 (resume at this %), BAT_POLL=30 (seconds), BAT_LOG (log file)
set -uo pipefail

GATE="${BAT_GATE:-45}" LOW="${BAT_LOW:-35}" HIGH="${BAT_HIGH:-90}" POLL="${BAT_POLL:-30}"
DIR="${BAT_DIR:-$(ls -d /sys/class/power_supply/BAT* 2>/dev/null | head -1)}"
LOG="${BAT_LOG:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/battery-guard.log}"

log()    { printf '%s [battery-guard] %s\n' "$(date '+%F %T')" "$*" | tee -a "${LOG}" >&2; }
cap()    { cat "${DIR}/capacity"; }
state()  { cat "${DIR}/status"; }

# wait_charged: block until the battery reaches HIGH, or stops charging because
# the firmware's own charge limit is lower than that.
wait_charged() {
  local held=0
  while (( $(cap) < HIGH )); do
    case "$(state)" in
      Full) break ;;
      "Not charging") (( $(cap) >= 70 )) && (( ++held >= 10 )) && break ;;
      *) held=0 ;;
    esac
    sleep "${POLL}"
  done
}

# tree PID: PID and all its descendants (children may be in other sessions).
tree() {
  local p="$1" c
  echo "${p}"
  for c in $(pgrep -P "${p}" 2>/dev/null); do tree "${c}"; done
}

alive() { [[ -d "/proc/$1" ]] && [[ "$(awk '{sub(/.*\) /,""); print $1}' "/proc/$1/stat" 2>/dev/null)" != Z ]]; }

watch_pid() {
  local pid="$1" pids
  while alive "${pid}"; do
    if (( $(cap) <= LOW )); then
      # Parents first, twice, so nothing forked in between keeps running.
      pids="$(tree "${pid}")"; kill -STOP ${pids} 2>/dev/null
      pids="$(tree "${pid}")"; kill -STOP ${pids} 2>/dev/null
      log "paused at $(cap)% ($(wc -w <<< "${pids}") processes), recharging to ${HIGH}%"
      wait_charged
      kill -CONT $(tree "${pid}") 2>/dev/null
      log "resumed at $(cap)%"
    fi
    sleep "${POLL}" & wait $!
  done
}

[[ -n "${DIR}" && -r "${DIR}/capacity" ]] || { [[ "${1:-}" == run ]] && { shift; exec "$@"; }; exit 0; }  # no battery
case "${1:-}" in
  run)
    shift; (( $# )) || { echo "usage: $0 run CMD..." >&2; exit 2; }
    "$0" gate
    "$@" & child=$!
    trap 'kill -CONT $(tree "${child}") 2>/dev/null; kill -TERM "${child}" 2>/dev/null' INT TERM
    watch_pid "${child}" & watcher=$!
    wait "${child}"; code=$?
    while alive "${child}"; do wait "${child}"; code=$?; done
    kill "${watcher}" 2>/dev/null
    exit "${code}" ;;
  watch) [[ "${2:-}" =~ ^[0-9]+$ ]] || { echo "usage: $0 watch PID" >&2; exit 2; }; watch_pid "$2" ;;
  gate)
    if (( $(cap) < GATE )); then
      log "waiting between tasks at $(cap)%, recharging to ${HIGH}%"; wait_charged; log "continuing at $(cap)%"
    fi ;;
  status) echo "$(cap)% $(state)" ;;
  *) sed -n '3,20p' "$0"; exit 2 ;;
esac
