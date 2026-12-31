# Mining Diamonds on a Framework 16

Squeezing every last bit of inference performance on a framework 16 laptop.
Turns out every time the agent says we can't optimize further, it actually can
and just needs to be steered right :)

We are trying to optimize two different targets: `n=1` 100k context agentic
work, and low-latency english-korean translation.

For people interested in hardware:

- **GPU:** NVIDIA RTX 5070 Laptop (`8,151 MiB` VRAM, `~7,799 MiB` usable CUDA ceiling, SM120 Blackwell, `100 W` VBIOS power cap)
- **CPU:** AMD Ryzen AI 9 HX 370 (4× Zen 5 + 8× Zen 5c, 12 cores, AVX-512, 32 GB system RAM)

---

## Headline Numbers vs. Upstream `llama.cpp` (`b13119`)

All Qwen4 numbers measured on the RTX 5070 Laptop (8 GB) + Ryzen AI 9 HX 370 at **100K context** (`q8_0/q4_0` KV):

| Metric | Upstream `llama.cpp` (`b13119`) | This Stack (`v14` + V4 MTP) | Notes |
|---|---:|---:|---|
| **Decode (mixed workloads)** | `76.3 tok/s` (`d=3`) / `90.1 tok/s` (`d=2` best) | **`155 – 163 tok/s`** mean | `125–145 tok/s` thinking/prose; `200–227 tok/s` coding/CRUD (`T=1.0`) |
| **Decode step latency** | `23.8 – 28.0 ms/step` | **`12.6 – 15.5 ms/step`** (`G1–G2`) | Pure code/kernel speedup accounts for ~`1.51×` per step on identical weights |
| **Long-context decode (45K–75K)** | — | **`128 – 162 tok/s`** | Sustained 75.5K-token single turn at `131.2 tok/s` avg (`162.4 tok/s` in code phase), `7,665 MiB` peak VRAM |
| **Prefill (4K–43K tokens)** | `1,150 – 1,222 tok/s` | **`1,930 – 2,250 tok/s`** | `1.65–1.98×` via chunked QSA, zero-`im2col` PLE, `UBATCH=2048`, and async expert prefetch |
| **Gemma 4 26B translation** | — | **`~24 ms`** median keystroke TTFT / **`145–178 tok/s`** decode | `4K` context, `gvocab-64k-koen.bin` (100% KO / 97.5% EN), `SKIP_ZERO=2` (`ASYNC_STEP`), `ADAPT=2` `G1–G6` (`194–223 ms` median `tl` done) |

---

## Models

- **Chat & Coding — `Qwen4-35B-A3B-Uncensored` (`AD-IQ2_XS`)**
  - Paired with a custom V4 EAGLE-3 multi-token prediction (MTP) draft head (`mtp-Qwen4-35B-A3B-AD-IQ2_XS-Q8_0-v4.gguf`, ~1.9 GB) and a 64K frequent-token draft vocab shortlist.
  - Configured for **100K context** (`q8_0` K / `q4_0` V, `UBATCH=2048`, `2,050 MiB` GPU MoE cache) with dynamic per-step speculative drafting (`G1–G7`, 2–8 tokens/step).
  - Served through `framechat` (Go WebSocket/SSE proxy + Preact web UI with live telemetry and D3 turn charts) and a custom-configured **Pi** terminal coding agent (`client/pi`).

- **KO↔EN Translation — `Gemma 4 26B-A4B-it` (`UD-Q4_K_M`)**
  - Paired with an MTP draft head, a 64K bilingual KO+EN draft vocab shortlist, and an optional CPU vision projector (`mmproj-gemma-4-26B-A4B-it-BF16.gguf`) at **4K context** (`f16` KV, `--swa-full`).
  - Served through `translate/tl` (Go CLI and WebSocket UI).

---

## What We Mined

Engine changes live in `engine/patches/v14-full.patch` and are gated behind environment variables in `deploy/qwen4.env` and `deploy/gemma.env`:

- **GPU/CPU MoE overlap & caching:** Load-time requantization of dense/LM-head/MTP weights to free VRAM for a warm-started GPU LRU expert cache, overlapped with hand-tuned AVX-512 CPU MoE kernels (`IQ2_XS`/`IQ3_S`/`IQ4_XS`), single-pass CPU reduction, and async PCIe prefetching.
- **Custom CUDA kernels & GPU L2 prefetching:** Custom `d=512` FlashAttention decode kernel, fused quantized MoE/hyper-connection ops, persistent `Q8_1` activation caching across matmuls, widened multi-column decode fusion (`n_tokens <= 8`), and explicit GPU L2 weight prefetching.
- **`n=1` scheduler & launch-overhead cuts:** Device-side pre-enqueue to keep the GPU fed ahead of CPU splits, cached graphs/syncs, fast CUDA-graph recapture, and zero-yield single-user server loops.
- **Speculative decoding, custom V4 MTP head & dynamic control:** Distilled V4 EAGLE-3 MTP head, merged draft catch-up, penalty-mirrored GPU sampling, domain-tuned 64K draft vocab shortlists, and a zero-VRAM shared-buffer multi-scheduler driven by a receding-horizon MPC / Dinkelbach stopping controller (`G1–G7`).
- **Prefill & 8 GB VRAM headroom:** Dynamic tiled AVX-512 prefill, async expert prefetching, chunked attention/PLE to shrink scratch buffers, and larger prefill microbatches so 78K+ active context fits under `7,700 MiB` peak VRAM.
- **Client-side latency & rendering:** Prefix-cached WebSocket servers, adaptive-pause speculative pre-reading + Korean typo/echo guards in `translate/tl`, and `O(1)` incremental block-cached rendering + vendored D3 turn telemetry in `framechat`.

---

## Repository Map

- `engine/` — Patched `llama.cpp` (`src/`), self-contained `patches/v14-full.patch`, warm-start expert profiles & draft vocab shortlists (`profiles/`).
- `deploy/` — Runtime env configs (`qwen4.env`, `gemma.env`) and stack launchers (`serve-qwen4.sh`, `serve-gemma.sh`, `start-framechat.sh`, `start-bunyuk.sh`).
- `framechat/` — Zero-dependency Go WebSocket/SSE proxy, Preact web UI (rolling HUD, `G1–G7` gear meter, vendored D3 turn charts, incremental block-cached Markdown/KaTeX renderer), and 10 Hz NVML/CPU telemetry daemon (`telemetry.py`).
- `translate/` — Go KO↔EN translator (`tl` CLI + WebSocket UI).
- `client/` — Portable launcher and live perf extension for the Pi coding agent. Its tools run in a VM ([fvm](https://github.com/junikimm717/ultravm)) that follows `/tree` and `/fork`; `/sync` brings your files and the VM together. `pi --no-vm` works without, on this computer.
- `scripts/` — Host utilities (`battery-guard.sh`, `memguard.sh`, `gpu-lock.sh`).
- `Makefile` — Entrypoints for building, testing, running, and inspecting telemetry (`make help`).

For agent-specific operational workflows, invariants, and debugging rules, see [AGENTS.md](AGENTS.md).

## License

MIT ([LICENSE](LICENSE)), with third-party notices in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) (notably `translate/words/ko.txt` under MPL-1.1/GPL-2.0/LGPL-2.1).

