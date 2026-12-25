#!/usr/bin/env python3
"""
Lightweight GPU (NVML) + CPU (/sys) + llama-server (/slots) telemetry collector
and decode-ramp analyzer.

Features:
  - Direct libnvidia-ml.so.1 via ctypes (zero nvidia-smi fork overhead)
  - Adaptive polling: 10 Hz while GPU/llama-server is active (+1.5s tail), 1 Hz idle
  - Rotating JSONL log (telemetry.jsonl, max ~25 MiB + 1 backup)
  - Atomic latest snapshot (telemetry-latest.json) for Pi's token-perf extension
  - Zero hardcoded paths: derives repo/framechat dir from __file__

Usage:
  ./telemetry.py --daemon          # Run background collector
  ./telemetry.py --once            # Print single JSON snapshot
  ./telemetry.py --watch           # Live terminal monitor
  ./telemetry.py --analyze [N]     # Analyze decode start ramp & throttling for last N tasks
"""

import argparse
import ctypes
import glob
import json
import os
import re
import signal
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional

HERE = Path(__file__).resolve().parent
DEFAULT_LOG = HERE / "telemetry.jsonl"
DEFAULT_LATEST = HERE / "telemetry-latest.json"
DEFAULT_URL = os.environ.get("TELEMETRY_LLAMA_URL", "http://127.0.0.1:8080")
MAX_LOG_BYTES = 25 * 1024 * 1024

# NVML clock throttle reason bitmask (nvml.h)
THROTTLE_BITS = [
    (0x0000000000000001, "gpu_idle"),
    (0x0000000000000002, "app_clocks"),
    (0x0000000000000004, "sw_power_cap"),
    (0x0000000000000008, "hw_slowdown"),
    (0x0000000000000010, "sync_boost"),
    (0x0000000000000020, "sw_thermal"),
    (0x0000000000000040, "hw_thermal"),
    (0x0000000000000080, "hw_power_brake"),
    (0x0000000000000100, "display_clock"),
]

# Bits that represent real thermal/hardware throttling while active (excludes normal TDP sw_power_cap 0x4)
PERF_THROTTLE_MASK = 0x0000000000000008 | 0x0000000000000020 | 0x0000000000000040 | 0x0000000000000080
POWER_CAP_BIT = 0x0000000000000004


class _NvmlUtil(ctypes.Structure):
    _fields_ = [("gpu", ctypes.c_uint), ("memory", ctypes.c_uint)]


class _NvmlMemV2(ctypes.Structure):
    _fields_ = [
        ("version", ctypes.c_uint),
        ("total", ctypes.c_ulonglong),
        ("reserved", ctypes.c_ulonglong),
        ("free", ctypes.c_ulonglong),
        ("used", ctypes.c_ulonglong),
    ]


class _NvmlMemV1(ctypes.Structure):
    _fields_ = [
        ("total", ctypes.c_ulonglong),
        ("free", ctypes.c_ulonglong),
        ("used", ctypes.c_ulonglong),
    ]


class NVMLReader:
    def __init__(self, index: int = 0):
        self.lib = None
        self.dev = ctypes.c_void_p()
        self.has_mem_v2 = False
        try:
            lib = ctypes.CDLL("libnvidia-ml.so.1")
            if lib.nvmlInit_v2() != 0:
                return
            if lib.nvmlDeviceGetHandleByIndex_v2(index, ctypes.byref(self.dev)) != 0:
                lib.nvmlShutdown()
                return
            self.lib = lib
            self.has_mem_v2 = hasattr(lib, "nvmlDeviceGetMemoryInfo_v2")
        except Exception:
            self.lib = None

    def close(self) -> None:
        if self.lib is not None:
            try:
                self.lib.nvmlShutdown()
            except Exception:
                pass
            self.lib = None

    def read(self) -> Optional[Dict[str, Any]]:
        if self.lib is None:
            return None
        lib = self.lib
        dev = self.dev
        pstate = ctypes.c_uint(0)
        sm = ctypes.c_uint(0)
        mem_clk = ctypes.c_uint(0)
        pwr = ctypes.c_uint(0)
        temp = ctypes.c_uint(0)
        util = _NvmlUtil()
        reasons = ctypes.c_ulonglong(0)

        lib.nvmlDeviceGetPerformanceState(dev, ctypes.byref(pstate))
        lib.nvmlDeviceGetClockInfo(dev, 0, ctypes.byref(sm))
        lib.nvmlDeviceGetClockInfo(dev, 2, ctypes.byref(mem_clk))
        lib.nvmlDeviceGetPowerUsage(dev, ctypes.byref(pwr))
        lib.nvmlDeviceGetTemperature(dev, 0, ctypes.byref(temp))
        lib.nvmlDeviceGetUtilizationRates(dev, ctypes.byref(util))
        lib.nvmlDeviceGetCurrentClocksThrottleReasons(dev, ctypes.byref(reasons))

        vram_used = 0
        vram_total = 0
        got_mem = False
        if self.has_mem_v2:
            m2 = _NvmlMemV2()
            # NVML_STRUCT_VERSION(Memory_v2, 2) = sizeof(m2) | (2 << 24)
            m2.version = ctypes.sizeof(m2) | (2 << 24)
            if lib.nvmlDeviceGetMemoryInfo_v2(dev, ctypes.byref(m2)) == 0:
                vram_used = int(m2.used // (1024 * 1024))
                vram_total = int(m2.total // (1024 * 1024))
                got_mem = True
        if not got_mem:
            m1 = _NvmlMemV1()
            if lib.nvmlDeviceGetMemoryInfo(dev, ctypes.byref(m1)) == 0:
                vram_used = int(m1.used // (1024 * 1024))
                vram_total = int(m1.total // (1024 * 1024))

        mask = int(reasons.value)
        active_reasons = [name for bit, name in THROTTLE_BITS if mask & bit]
        throttled = bool(mask & PERF_THROTTLE_MASK)
        power_capped = bool(mask & POWER_CAP_BIT)

        return {
            "pstate": f"P{pstate.value}",
            "sm_mhz": int(sm.value),
            "mem_mhz": int(mem_clk.value),
            "power_w": round(pwr.value / 1000.0, 1),
            "temp_c": int(temp.value),
            "util_pct": int(util.gpu),
            "mem_util_pct": int(util.memory),
            "vram_used_mib": vram_used,
            "vram_total_mib": vram_total,
            "throttle_mask": f"0x{mask:x}",
            "throttle": active_reasons,
            "throttled": throttled,
            "power_capped": power_capped,
        }


def _read_text(path: str) -> Optional[str]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return None


class CPUReader:
    def __init__(self, pinned_cores: int = 12):
        self.freq_paths = [
            f"/sys/devices/system/cpu/cpu{i}/cpufreq/scaling_cur_freq"
            for i in range(pinned_cores)
            if os.path.exists(f"/sys/devices/system/cpu/cpu{i}/cpufreq/scaling_cur_freq")
        ]
        self.gov_path = "/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor"
        self.epp_path = "/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference"

        self.cpu_temp_path = self._find_hwmon_sensor("k10temp", "temp1_input") or self._find_hwmon_sensor("coretemp", "temp1_input")
        self.fan_paths = self._find_hwmon_fans("cros_ec") or self._find_hwmon_fans("thinkpad")
        self.ac_paths = glob.glob("/sys/class/power_supply/AC*/online") + glob.glob("/sys/class/power_supply/ADP*/online")

    @staticmethod
    def _find_hwmon_sensor(driver: str, filename: str) -> Optional[str]:
        for d in glob.glob("/sys/class/hwmon/hwmon*"):
            if _read_text(os.path.join(d, "name")) == driver:
                p = os.path.join(d, filename)
                if os.path.exists(p):
                    return p
        return None

    @staticmethod
    def _find_hwmon_fans(driver: str) -> List[str]:
        for d in glob.glob("/sys/class/hwmon/hwmon*"):
            if _read_text(os.path.join(d, "name")) == driver:
                return sorted(glob.glob(os.path.join(d, "fan*_input")))
        return []

    def read(self) -> Dict[str, Any]:
        mhz: List[int] = []
        for p in self.freq_paths:
            raw = _read_text(p)
            if raw and raw.isdigit():
                mhz.append(int(raw) // 1000)
        out: Dict[str, Any] = {
            "gov": _read_text(self.gov_path),
            "epp": _read_text(self.epp_path),
        }
        if mhz:
            out["min_mhz"] = min(mhz)
            out["avg_mhz"] = round(sum(mhz) / len(mhz))
            out["max_mhz"] = max(mhz)
        if self.cpu_temp_path:
            raw = _read_text(self.cpu_temp_path)
            if raw and raw.lstrip("-").isdigit():
                out["temp_c"] = round(int(raw) / 1000.0, 1)
        if self.fan_paths:
            fans = []
            for p in self.fan_paths:
                raw = _read_text(p)
                if raw and raw.isdigit():
                    fans.append(int(raw))
            if fans:
                out["fans_rpm"] = fans
        for p in self.ac_paths:
            raw = _read_text(p)
            if raw in ("0", "1"):
                out["ac_online"] = raw == "1"
                break
        return out


def read_slot(base_url: str, timeout: float = 0.25) -> Optional[Dict[str, Any]]:
    try:
        req = urllib.request.Request(f"{base_url.rstrip('/')}/slots")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        if not isinstance(data, list) or not data:
            return None
        s = data[0]
        nt = (s.get("next_token") or [{}])[0]
        return {
            "task": s.get("id_task"),
            "active": bool(s.get("is_processing")),
            "n_prompt": int(s.get("n_prompt_tokens") or 0),
            "n_decoded": int(nt.get("n_decoded") or 0),
        }
    except Exception:
        return None


def write_latest_atomic(path: Path, payload: str) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(payload)
            f.write("\n")
        os.replace(tmp, path)
    except OSError:
        pass


def rotate_if_needed(path: Path, max_bytes: int) -> None:
    try:
        if path.exists() and path.stat().st_size >= max_bytes:
            backup = path.with_suffix(path.suffix + ".1")
            os.replace(path, backup)
    except OSError:
        pass


def collect_sample(nvml: NVMLReader, cpu: CPUReader, base_url: str) -> Dict[str, Any]:
    return {
        "ts": round(time.time(), 3),
        "gpu": nvml.read(),
        "cpu": cpu.read(),
        "slot": read_slot(base_url),
    }


def format_one_line(s: Dict[str, Any]) -> str:
    g = s.get("gpu") or {}
    c = s.get("cpu") or {}
    sl = s.get("slot") or {}
    thr = ",".join(t for t in g.get("throttle", []) if t != "gpu_idle" and t != "display_clock")
    thr_str = f" THROTTLE[{thr}]" if thr else ""
    slot_str = (
        f"task={sl.get('task')} {'ACTIVE' if sl.get('active') else 'idle'} ctx={sl.get('n_prompt', 0)} dec={sl.get('n_decoded', 0)}"
        if sl
        else "server=down"
    )
    return (
        f"{time.strftime('%H:%M:%S', time.localtime(s['ts']))}.{int((s['ts'] % 1) * 1000):03d} | "
        f"GPU {g.get('pstate', '?')} {g.get('sm_mhz', 0):4d}/{g.get('mem_mhz', 0):5d}MHz "
        f"{g.get('power_w', 0):5.1f}W {g.get('temp_c', 0):2d}C {g.get('util_pct', 0):3d}% "
        f"VRAM {g.get('vram_used_mib', 0)}/{g.get('vram_total_mib', 0)}MiB{thr_str} | "
        f"CPU {c.get('avg_mhz', 0):4d}MHz ({c.get('min_mhz', 0)}-{c.get('max_mhz', 0)}) "
        f"{c.get('temp_c', 0):4.1f}C {c.get('epp', '?')} | {slot_str}"
    )


def run_daemon(args: argparse.Namespace) -> None:
    log_path = Path(args.log)
    latest_path = Path(args.latest)
    log_path.parent.mkdir(parents=True, exist_ok=True)

    nvml = NVMLReader()
    cpu = CPUReader(pinned_cores=args.cores)
    stop = False

    def _sig(_signum: int, _frame: Any) -> None:
        nonlocal stop
        stop = True

    signal.signal(signal.SIGINT, _sig)
    signal.signal(signal.SIGTERM, _sig)

    last_active_ts = 0.0
    last_write_ts = 0.0
    sample_count = 0

    try:
        while not stop:
            t0 = time.monotonic()
            sample = collect_sample(nvml, cpu, args.url)
            now_wall = sample["ts"]
            slot_active = bool((sample.get("slot") or {}).get("active"))
            gpu_busy = ((sample.get("gpu") or {}).get("util_pct") or 0) >= 10
            if slot_active or gpu_busy:
                last_active_ts = now_wall

            hot = (now_wall - last_active_ts) <= 1.5
            line = json.dumps(sample, separators=(",", ":"))
            write_latest_atomic(latest_path, line)

            # Write to JSONL at full 10Hz when hot, or every 5s while completely idle
            if hot or (now_wall - last_write_ts) >= 5.0:
                sample_count += 1
                if sample_count % 200 == 0:
                    rotate_if_needed(log_path, MAX_LOG_BYTES)
                try:
                    with open(log_path, "a", encoding="utf-8") as f:
                        f.write(line)
                        f.write("\n")
                    last_write_ts = now_wall
                except OSError:
                    pass

            interval = (1.0 / args.active_hz) if hot else (1.0 / args.idle_hz)
            elapsed = time.monotonic() - t0
            sleep_s = interval - elapsed
            if sleep_s > 0.005:
                time.sleep(sleep_s)
    finally:
        nvml.close()


def _load_server_task_stats(server_log: Path) -> Dict[int, Dict[str, Any]]:
    """Correlate task IDs with llama-server log to get exact steps/s, ms/step, spec accept%, and ctx."""
    if not server_log.exists():
        return {}
    stats: Dict[int, Dict[str, Any]] = {}
    re_eval = re.compile(
        r"task\s+(\d+)\s+\|\s+eval time =\s+([\d.]+)\s+ms\s+/\s+(\d+)\s+tokens\s+\(\s*[\d.]+\s+ms per token,\s+([\d.]+)\s+tokens per second"
    )
    re_draft = re.compile(
        r"task\s+(\d+)\s+\|\s+draft acceptance = ([\d.]+)\s+\(\s*(\d+)\s+accepted\s+/\s*(\d+)\s+generated\),\s+mean len =\s+([\d.]+)"
    )
    re_stop = re.compile(r"task\s+(\d+)\s+\|\s+stop processing: n_tokens = (\d+)")
    try:
        with open(server_log, "r", encoding="utf-8", errors="ignore") as f:
            for ln in f:
                m = re_eval.search(ln)
                if m:
                    tid = int(m.group(1))
                    d = stats.setdefault(tid, {})
                    d["eval_ms"] = float(m.group(2))
                    d["n_gen"] = int(m.group(3))
                    d["tps"] = float(m.group(4))
                    continue
                m = re_draft.search(ln)
                if m:
                    tid = int(m.group(1))
                    d = stats.setdefault(tid, {})
                    d["acc_pct"] = float(m.group(2)) * 100.0
                    d["draft_acc"] = int(m.group(3))
                    d["draft_n"] = int(m.group(4))
                    d["mean_len"] = float(m.group(5))
                    continue
                m = re_stop.search(ln)
                if m:
                    tid = int(m.group(1))
                    stats.setdefault(tid, {})["ctx"] = int(m.group(2))
    except OSError:
        return {}

    for d in stats.values():
        n_gen = d.get("n_gen", 0)
        eval_ms = d.get("eval_ms", 0.0)
        draft_acc = d.get("draft_acc", 0)
        gen_tok = max(0, n_gen - 1)
        steps = max(1, gen_tok - draft_acc) if gen_tok > 0 else 0
        if steps > 0 and eval_ms >= 5.0:
            d["steps"] = steps
            d["steps_s"] = (steps * 1000.0) / eval_ms
            d["ms_step"] = eval_ms / steps
    return stats


def run_analyze(log_path: Path, last_n: int) -> None:
    if not log_path.exists():
        print(f"No telemetry log yet at {log_path}")
        return

    task_stats = _load_server_task_stats(log_path.parent / "qwen4.log")

    rows: List[Dict[str, Any]] = []
    with open(log_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue

    if not rows:
        print("Telemetry log is empty.")
        return

    # Group contiguous active bursts by task id (with 1 pre-start sample if available)
    bursts: List[Dict[str, Any]] = []
    cur: Optional[Dict[str, Any]] = None
    prev_row: Optional[Dict[str, Any]] = None

    for r in rows:
        sl = r.get("slot") or {}
        active = bool(sl.get("active"))
        tid = sl.get("task")
        if active and tid is not None:
            if cur is None or cur["task"] != tid:
                if cur is not None:
                    bursts.append(cur)
                cur = {"task": tid, "pre": prev_row, "samples": [r]}
            else:
                cur["samples"].append(r)
        else:
            if cur is not None:
                bursts.append(cur)
                cur = None
        prev_row = r
    if cur is not None:
        bursts.append(cur)

    if not bursts:
        print(f"Loaded {len(rows)} idle samples, no active inference tasks recorded yet.")
        print("Latest:", format_one_line(rows[-1]))
        return

    for b in bursts[-last_n:]:
        samps = b["samples"]
        pre = b["pre"]
        t0 = samps[0]["ts"]
        dur = samps[-1]["ts"] - t0
        gpus = [x.get("gpu") or {} for x in samps]
        cpus = [x.get("cpu") or {} for x in samps]
        thrs = sorted({t for g in gpus for t in g.get("throttle", []) if t not in ("gpu_idle", "display_clock")})
        max_vram = max((g.get("vram_used_mib", 0) for g in gpus), default=0)
        max_pwr = max((g.get("power_w", 0.0) for g in gpus), default=0.0)
        max_gtemp = max((g.get("temp_c", 0) for g in gpus), default=0)
        max_ctemp = max((c.get("temp_c", 0.0) for c in cpus), default=0.0)

        print(
            f"\n=== Task {b['task']} | {len(samps)} samples ({dur:.2f}s) | "
            f"peak VRAM {max_vram} MiB | peak {max_pwr:.1f}W | GPU {max_gtemp}C CPU {max_ctemp:.1f}C | "
            f"throttle: {','.join(thrs) if thrs else 'none'} ==="
        )
        ts_info = task_stats.get(int(b["task"])) if isinstance(b["task"], int) else None
        if ts_info and ts_info.get("tps"):
            bits = [f"{ts_info['tps']:.1f} tok/s"]
            if ts_info.get("steps_s"):
                bits.append(f"{ts_info['steps_s']:.1f} steps/s ({ts_info['ms_step']:.1f} ms/step)")
            if "acc_pct" in ts_info:
                bits.append(f"spec {ts_info['acc_pct']:.1f}% ({ts_info['mean_len']:.2f} t/st)")
            if ts_info.get("ctx"):
                bits.append(f"ctx {ts_info['ctx']:,}")
            if ts_info.get("n_gen"):
                bits.append(f"{ts_info['n_gen']} tok")
            print("  perf: " + " | ".join(bits))
        print("  t_ms   Pst   SM_MHz  MemMHz  Power  GTemp  GUtil  VRAM   CPU_avg(min-max)  CTemp  dec   ~dt/s")

        def _row_str(dt_ms: int, r: Dict[str, Any], tps: Optional[float] = None) -> str:
            g = r.get("gpu") or {}
            c = r.get("cpu") or {}
            sl = r.get("slot") or {}
            tps_s = f"{tps:6.1f}" if tps is not None else "     -"
            return (
                f"  {dt_ms:+5d}  {g.get('pstate','?'):3s}  {g.get('sm_mhz',0):6d}  {g.get('mem_mhz',0):6d}  "
                f"{g.get('power_w',0):5.1f}W  {g.get('temp_c',0):4d}C  {g.get('util_pct',0):4d}%  "
                f"{g.get('vram_used_mib',0):4d}  {c.get('avg_mhz',0):4d}({c.get('min_mhz',0):4d}-{c.get('max_mhz',0):4d})  "
                f"{c.get('temp_c',0):4.1f}C  {sl.get('n_decoded',0):4d}  {tps_s}"
            )

        if pre is not None:
            print(_row_str(int((pre["ts"] - t0) * 1000), pre))

        prev_dec_r: Optional[Dict[str, Any]] = None
        for idx, r in enumerate(samps):
            dt_ms = int((r["ts"] - t0) * 1000)
            # Show every sample in the first 2.5s (ramp-up window), then every ~1s + final sample
            show = dt_ms <= 2500 or idx == len(samps) - 1 or (idx % 10 == 0)
            if not show:
                prev_dec_r = r
                continue
            tps: Optional[float] = None
            if prev_dec_r is not None:
                dd = ((r.get("slot") or {}).get("n_decoded", 0)) - ((prev_dec_r.get("slot") or {}).get("n_decoded", 0))
                dt = r["ts"] - prev_dec_r["ts"]
                if dd > 0 and dt >= 0.05:
                    tps = dd / dt
            print(_row_str(dt_ms, r, tps))
            prev_dec_r = r


def main() -> None:
    ap = argparse.ArgumentParser(description="GPU/CPU/llama-server telemetry collector & analyzer")
    ap.add_argument("--daemon", action="store_true", help="Run continuous collector")
    ap.add_argument("--once", action="store_true", help="Print a single JSON snapshot")
    ap.add_argument("--watch", action="store_true", help="Live terminal monitor")
    ap.add_argument("--analyze", nargs="?", const=5, type=int, metavar="N", help="Analyze last N tasks")
    ap.add_argument("--url", default=DEFAULT_URL, help="llama-server base URL")
    ap.add_argument("--log", default=str(DEFAULT_LOG), help="JSONL log path")
    ap.add_argument("--latest", default=str(DEFAULT_LATEST), help="Atomic latest snapshot path")
    ap.add_argument("--active-hz", type=float, default=10.0, help="Sample rate when active")
    ap.add_argument("--idle-hz", type=float, default=1.0, help="Sample rate when idle")
    ap.add_argument("--cores", type=int, default=12, help="Number of pinned CPU cores to track")
    args = ap.parse_args()

    if args.analyze is not None:
        run_analyze(Path(args.log), args.analyze)
        return

    if args.daemon:
        run_daemon(args)
        return

    nvml = NVMLReader()
    cpu = CPUReader(pinned_cores=args.cores)
    try:
        if args.once or not args.watch:
            print(json.dumps(collect_sample(nvml, cpu, args.url), indent=2))
            return
        while True:
            s = collect_sample(nvml, cpu, args.url)
            print(format_one_line(s), flush=True)
            time.sleep(1.0 / args.active_hz)
    except KeyboardInterrupt:
        pass
    finally:
        nvml.close()


if __name__ == "__main__":
    main()
