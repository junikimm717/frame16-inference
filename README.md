# Local Heterogeneous MoE Inference Stack

A tuned local inference stack built on a patched `llama.cpp` (`b13119` + `v14-full.patch`) for a specific constrained heterogeneous laptop configuration:

- **GPU:** NVIDIA RTX 5070 Laptop (`8,151 MiB` VRAM, `~7,799 MiB` usable CUDA ceiling, SM120 Blackwell, `100 W` VBIOS power cap)
- **CPU:** AMD Ryzen AI 9 HX 370 (4× Zen 5 + 8× Zen 5c, 12 cores, AVX-512, 32 GB system RAM)

Because the active models are 23–25 GB MoE weights that do not fit in 8 GB of VRAM, the engine splits execution across both processors—keeping attention, KV cache, MTP draft weights, and a ~2.25 GB GPU expert cache in VRAM while running uncached MoE experts on AVX-512 CPU cores overlapped with GPU compute. Only one model is loaded at a time; both deployments share the same `llama-server` binary.

---

## Models

- **Chat & Coding — `Qwen4-35B-A3B-Uncensored` (`AD-IQ2_XS`)**
  - Paired with a custom V4 EAGLE-3 multi-token prediction (MTP) draft head (`mtp-Qwen4-35B-A3B-AD-IQ2_XS-Q8_0-v4.gguf`, ~1.9 GB) and a 64K frequent-token draft vocab shortlist.
  - Configured for **100K context** (`q8_0` K / `q4_0` V, `UBATCH=2048`, `2,250 MiB` GPU MoE cache) with dynamic per-step speculative drafting (`G1–G7`, 2–8 tokens/step) controlled by an online receding-horizon MPC / Dinkelbach stopping law.
  - Served through `framechat` (Go WebSocket/SSE proxy + Preact web UI with live telemetry and D3 turn charts) and a custom-configured **Pi** terminal coding agent (`client/pi`).

- **KO↔EN Translation — `Gemma 4 26B-A4B-it` (`UD-Q4_K_M`)**
  - Paired with an MTP draft head and optional CPU vision projector (`mmproj-gemma-4-26B-A4B-it-BF16.gguf`) at **4K context** (`f16` KV, `--swa-full`).
  - Served through `translate/tl` (Go CLI and WebSocket UI).

---

## Headline Numbers vs. Upstream `llama.cpp` (`b13119`)

All Qwen4 numbers measured on the RTX 5070 Laptop (8 GB) + Ryzen AI 9 HX 370 at **100K context** (`q8_0/q4_0` KV):

| Metric | Upstream `llama.cpp` (`b13119`) | This Stack (`v14` + V4 MTP) | Notes |
|---|---:|---:|---|
| **Decode (mixed workloads)** | `76.3 tok/s` (`d=3`) / `90.1 tok/s` (`d=2` best) | **`155 – 163 tok/s`** mean | `125–145 tok/s` thinking/prose; `200–227 tok/s` coding/CRUD (`T=1.0`) |
| **Decode step latency** | `23.8 – 28.0 ms/step` | **`12.6 – 15.5 ms/step`** (`G1–G2`) | Pure code/kernel speedup accounts for ~`1.51×` per step on identical weights |
| **Long-context decode (45K–75K)** | — | **`128 – 162 tok/s`** | Sustained 75.5K-token single turn at `131.2 tok/s` avg (`162.4 tok/s` in code phase), `7,665 MiB` peak VRAM |
| **Prefill (4K–43K tokens)** | `1,150 – 1,222 tok/s` | **`1,930 – 2,250 tok/s`** | `1.65–1.98×` via chunked QSA, zero-`im2col` PLE, `UBATCH=2048`, and async expert prefetch |
| **Gemma 4 26B translation** | — | **`~24 ms`** median keystroke TTFT / **`136–147 tok/s`** decode | `4K` context, `gvocab-64k-koen.bin` (100% KO / 97.5% EN) + `ADAPT=2` `G1–G5` |

---

## Main Optimizations

Most engine changes live in `engine/patches/v14-full.patch` and are gated behind environment variables in `deploy/qwen4.env` and `deploy/gemma.env`:

- **Heterogeneous MoE overlap & caching:** Async LRU GPU expert cache (`2,250 MiB`), GPU-side `slot_map`, overlapped per-layer DtoH prefetch stream, and fused AVX-512 CPU MoE kernels (`IQ2_XS`/`IQ3_S`/`IQ4_XS`) with single-pass weighted reduction.
- **CUDA decode kernels:** Fused `gate + up + SwiGLU` MoE cache views, fused Qwen4 hyper-connection kernels, persistent `Q8_1` activation cache across `mmvq`/`mmq-few`, widened multi-column `mmvq` fusion (`n_tokens <= 8`), and pure-GPU `Q4_K` LM head.
- **Zero-VRAM multi-scheduler & dynamic speculation:** Device-only shared GPU compute buffers (`ggml_gallocr_share_buffers`) across variable verify batch sizes (`n_tokens=2..8`) paired with a cascade receding-horizon MPC / Dinkelbach stopping controller (`LLAMA_MTP_ADAPT=4`) that adapts draft depth (`G1–G7`) per step to draft confidence, context length, and measured step latency.
- **Prefill & 8 GB VRAM headroom:** Chunked QSA, zero-`im2col` PLE, dynamic KV padding, and `UBATCH=2048` keeping 78K+ active context below `7,700 MiB` peak VRAM.

---

## Repository Map

- `engine/` — Patched `llama.cpp` (`src/`), self-contained `patches/v14-full.patch`, warm-start expert profiles & draft vocab shortlists (`profiles/`).
- `deploy/` — Runtime env configs (`qwen4.env`, `gemma.env`) and stack launchers (`serve-qwen4.sh`, `serve-gemma.sh`, `start-framechat.sh`, `start-bunyuk.sh`).
- `framechat/` — Zero-dependency Go WebSocket/SSE proxy, Preact web UI (rolling HUD, `G1–G7` gear meter, vendored D3 turn charts, incremental block-cached Markdown/KaTeX renderer), and 10 Hz NVML/CPU telemetry daemon (`telemetry.py`).
- `translate/` — Go KO↔EN translator (`tl` CLI + WebSocket UI).
- `client/` — Portable launcher and live perf extension for the Pi coding agent.
- `scripts/` — Host utilities (`battery-guard.sh`, `memguard.sh`, `gpu-lock.sh`).
- `Makefile` — Entrypoints for building, testing, running, and inspecting telemetry (`make help`).

For agent-specific operational workflows, invariants, and debugging rules, see [AGENTS.md](AGENTS.md).

## License

MIT ([LICENSE](LICENSE)), with third-party notices in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) (notably `translate/words/ko.txt` under MPL-1.1/GPL-2.0/LGPL-2.1).

