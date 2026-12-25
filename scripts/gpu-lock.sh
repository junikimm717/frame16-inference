#!/usr/bin/env bash
# gpu-lock.sh CMD...   run CMD holding the exclusive GPU/benchmark lock (waits for it).
# gpu-lock.sh -s CMD... run CMD with a shared lock (builds: may overlap each other, never a benchmark).
# Every llama-server start + benchmark + stop sequence must run under the exclusive lock.
ROOT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
L="${GPU_LOCK:-$ROOT/gpu.lock}"
if [ "$1" = -s ]; then shift; exec flock -s "$L" "$@"; fi
exec flock -x "$L" "$@"
