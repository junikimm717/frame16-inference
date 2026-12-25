#!/usr/bin/env bash
# memguard.sh: stops the local models before the laptop runs out of memory (runs as the systemd user service "memguard").
# earlyoom only acts below 400 MB free with swap nearly full, which is after the desktop has frozen (2026-12-15).
# Stops when, three checks (3 s) in a row, less than MIN_MB is available, or memory stalls everything over STALL % of the time.
# Cached model files count as available, so a running model alone does not trigger it.
MIN_MB=${MIN_MB:-2500}; STALL=${STALL:-40}; read -ra NAMES <<<"${NAMES:-tl-gemma chat-qwen llama-server}"
low=0
while sleep 1; do
  avail=0; while read -r k v _; do [ "$k" = MemAvailable: ] && { avail=$((v / 1024)); break; }; done </proc/meminfo
  stall=0; while read -r k a _; do [ "$k" = full ] && { a=${a#avg10=}; stall=${a%.*}; }; done </proc/pressure/memory
  if [ "$avail" -lt "$MIN_MB" ] || [ "$stall" -ge "$STALL" ]; then low=$((low + 1)); else low=0; fi
  [ "$low" -ge 3 ] || continue
  low=0
  for n in "${NAMES[@]}"; do
    # kill, not stop: it must be quick, and a killed container is not restarted by "unless-stopped"
    docker kill "$n" >/dev/null 2>&1 || continue
    echo "stopped $n: $avail MB available, memory stall $stall%"
    notify-send -u critical "Stopped $n" "Memory was running out ($avail MB left). Start it again when there is room." 2>/dev/null
  done
done
