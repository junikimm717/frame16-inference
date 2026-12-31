# Agent Instructions

Operational reference, hardware constraints, and engineering invariants for agents working in this repository. (`CLAUDE.md` and `GEMINI.md` symlink here.)

---

## 1. Hardware & Resource Invariants

- **Target machine:** Framework Laptop 16 — NVIDIA RTX 5070 Laptop (`8,151 MiB` total VRAM, `~7,799 MiB` usable CUDA ceiling, SM120 Blackwell, `100 W` VBIOS TDP cap) + AMD Ryzen AI 9 HX 370 (4× Zen 5 + 8× Zen 5c, 12 cores, AVX-512, 32 GB RAM).
- **Single-model VRAM rule:** Only **one** `llama-server` fits in 8 GB VRAM at a time (`Qwen4-35B-A3B` OR `Gemma 4 26B-A4B`). Always stop the running server before launching benchmarks or switching stacks.
- **VRAM safety budget (Qwen4 100K):** Idle `~7,250 MiB`, short/12K decode `~7,560–7,644 MiB`, 75K–78K context `~7,665–7,700 MiB`. `EXPERT_CACHE=2100` at `CTX=102400` since 2026-12-28, which needs `MTP_SCREEN` (use `2050` without it) (the figures above are for `2250`): captured CUDA graphs add 50-100 MiB per new request shape, so several requests in a row ran the GPU out of memory (abort in `ggml_cuda_graph_launch_chunk`), on the older settings too. `GGML_CUDA_GRAPH_RESERVE_MIB=160` now destroys graphs idle for 1 s when less than 160 MiB is free. Verified: 17 mixed requests plus two 70K prompts level off at `7,662 MiB`. Keep it set, and rerun a many-request soak as well as a 65K+ prompt before raising `EXPERT_CACHE`.
- **No hardcoded paths:** Never hardcode `/home/<user>/...` in repo code, configs, or scripts. Derive paths from `$ROOT`, relative paths, or `os.Executable()`.
- **No leaked secrets or runtime artifacts:** Never read, print, or commit `framechat/.tunnel-token`. Keep `*.log`, `*.jsonl`, `models/`, `engine/src/build/`, `engine/vanilla/`, and compiled binaries gitignored.

---

## 2. Build, Test, and Run Commands

All top-level entrypoints live in `Makefile`:

```bash
# Build
make build                  # engine + framechat + translate + Pi client deps
make build-engine           # cmake configure + build llama-server (CUDA_ARCH=120a)
make build-framechat        # cd framechat && go build -o framechat .
make build-translate        # cd translate && go build -o tl .
make install-client         # npm --prefix client install

# Fast incremental C++ rebuild after editing engine/src/
cmake --build engine/src/build --target llama-server -j12

# Tests & syntax checks (run after every code/script change)
make test                   # Go unit tests (framechat, translate), bash -n, py_compile
node --check framechat/web/hl.js framechat/web/md.js framechat/web/app.js
client/agent/extensions/fvm/test.py   # Pi with its tools in a VM; needs fvm 0.2 and /dev/kvm, no GPU

# Deployments (foreground; Ctrl-C cleans up child processes)
make chat                   # Qwen4 100K (:8080) + framechat (:8092) + telemetry + Cloudflare Tunnel
make chat-local             # Same without Cloudflare Tunnel (TUNNEL=0)
make translate              # Gemma 4 (:8081) + tl serve (:8090) + tunnel
make translate-local        # Same without tunnel
make pi                     # Launch Pi coding agent against running :8080

# Standalone server control
make qwen4-start            # MODE=100k|64k|code (default 100k)
make qwen4-stop / qwen4-status / qwen4-logs
make gemma-start / gemma-stop / gemma-status / gemma-logs

# Telemetry
make telemetry-watch        # Live 10 Hz GPU/CPU/slot dashboard
make telemetry-analyze      # Ramp & throttle report for last N=5 tasks
```

### Rebuilding `engine/src/` From Upstream

Base commit is `ggml-org/llama.cpp` tag `b13119` (`d26407674`):

```bash
git clone https://github.com/ggml-org/llama.cpp.git engine/src
cd engine/src && git checkout b13119 && git apply ../patches/v14-full.patch
cd ../.. && make build-engine CUDA_ARCH=120a
```

### Required Local Models (`models/`, gitignored)

- `models/qwen4-uncensored/Qwen4-35B-A3B-Uncensored-AD-IQ2_XS-0000{1,2}-of-00002.gguf`
- `models/qwen4-uncensored/mtp-Qwen4-35B-A3B-AD-IQ2_XS-Q8_0-v4.gguf`
- `models/gguf/gemma-4-26B-A4B-it-UD-Q4_K_M.gguf`
- `models/gguf/mtp-gemma-4-26B-A4B-it.gguf`
- `models/gguf/mmproj-gemma-4-26B-A4B-it-BF16.gguf` (optional, disable with `VISION=0`)

---

## 3. Patch Maintenance Discipline (`engine/patches/v14-full.patch`)

`engine/src/` contains **9 untracked custom CUDA/CPU kernel files** that `git diff` alone will omit unless intent-added first. Whenever modifying `engine/src/`, regenerate `engine/patches/v14-full.patch` using:

```bash
NEW_FILES="ggml/src/ggml-cpu/moe-batch.h ggml/src/ggml-cpu/moe-iq.h ggml/src/ggml-cpu/qmoe-op.inc ggml/src/ggml-cuda/fattn-vec-d512.cu ggml/src/ggml-cuda/hc-fused.cu ggml/src/ggml-cuda/hc-fused.cuh ggml/src/ggml-cuda/hc-fused2.inc ggml/src/ggml-cuda/l2-prefetch.cu ggml/src/ggml-cuda/l2-prefetch.cuh"
git -C engine/src add -N $NEW_FILES
git -C engine/src diff > engine/patches/v14-full.patch
git -C engine/src reset -- $NEW_FILES >/dev/null
```

Keep all engine optimizations gated by environment variables configured in `deploy/qwen4.env` (single source of truth) so individual features can be A/B tested without recompiling.

---

## 4. Runtime Configuration & Verified Dead-Ends

Active Qwen4 defaults in `deploy/qwen4.env`:
- `CTX=102400`, `BATCH=2048`, `UBATCH=2048`, `EXPERT_CACHE=2100`, `KV_K=q8_0`, `KV_V=q4_0`, `CPU_SHARE=0.91`, `LM_HEAD_SPLIT=0.00`, `DRAFT_N=7`, `ADAPT=4`, `SAM_MAX=0`, `VOCAB=engine/profiles/vocab-64k.bin`, `GGML_CUDA_FUSE_NCOLS=8`, `LLAMA_MTP_MULTI_SCHED=1`, `LLAMA_TGT_MULTI_SCHED=1`, `LLAMA_MOE_CACHE_M_AWARE=1`, `LLAMA_MOE_CACHE_HALF_LIFE=128`, `LLAMA_MTP_DRAFT_TEMP_SCALE=0.80`, `LLAMA_MTP_ADAPT_TEMP=2`, `GGML_CUDA_FA_SPARSE_UNION=1`, `GGML_CUDA_FA_PARALLEL_COMPACT=1`, `LLAMA_QSA_INDEX_ROWS=1`, `GGML_CUDA_HC_V2=2`, `GGML_CUDA_GRAPH_RESERVE_MIB=160`, `LLAMA_KV_PAD_MIN=2048`, `MTP_SCREEN=engine/profiles/mtp-screen-r512.bin` (`LLAMA_MTP_SCREEN`, `LLAMA_MTP_SCREEN_K=256`).
- `GGML_CUDA_FA_SPARSE_UNION=1` (QSA decode at long context): 2-8 token batches gather the union of the selected KV rows once and unpack only those rows of the `q8_0`/`q4_0` cache, instead of unpacking and scanning the whole active cache per layer. Mirrored A/B, corrected for draft length: `-8.0%` ms/step at 30K, `-7.4%` at 70K, no change at 2K, `0 MiB` VRAM. Correctness: `test-backend-ops test -b CUDA0 -o FLASH_ATTN_EXT -p 'n_kv_max=2051'` with the variable set (needs `-DLLAMA_BUILD_TESTS=ON`).
- `GGML_CUDA_FA_PARALLEL_COMPACT=1` (build the selected-cell list with one block per 2048 mask columns instead of a single block) and `LLAMA_QSA_INDEX_ROWS=1` (score the pooled `q8_0` index keys in place, once for 2-8 tokens, instead of unpacking all of them and rereading them per token). Mirrored A/B on top of `SPARSE_UNION`, corrected for draft length: both `-6.3% ± 0.9` ms/step at 70K (compaction alone `-3.3%`), `-2.6% ± 1.7` at 30K, no change at 2K, about `-60 MiB` VRAM. Correctness: also run `test-backend-ops test -b CUDA0 -o LIGHTNING_INDEXER`, and set both `GGML_CUDA_FA_*` variables for the `FLASH_ATTN_EXT` cases.
- `GGML_CUDA_HC_V2=2` extends the fast hyper-connection kernel from 4 to 8 tokens (`=1` keeps the old limit). Kernel time halves (8 tokens: `23.7 -> 11.9 us`, ~80 calls per step). Live A/B leans the same way but is within noise: `-0.7% ± 0.7` ms/step at 2K, `-1.7% ± 1.1` at 30K. Correctness: `test-backend-ops test -b CUDA0 -o HC_UP_MIX` with `GGML_CUDA_HC_FUSE=1 GGML_CUDA_HC_V2=2`.
- `LLAMA_MTP_SCREEN` (draft output layer): scores the 64K common tokens with a rank-512 `q4_0` table (`17.6 MiB`, built at load), then rescores the best 256 with the exact rows of `output.weight`, so the `70.6 MiB` copy of those rows is not needed. The target still verifies every draft. Draft step `643 -> 516 us` (traced; the output layer was `206 us`, limited by memory bandwidth). Mirrored A/B on 16 prompts not used for the fit: `-1.8% ± 0.4` ms/step at equal draft length, `-2.4% ± 0.4` with the freed memory given to the expert cache (`2050 -> 2100`), same acceptance. Offline on held-out prompts the top token of the draft head is in the shortlist `99.9%` (K=512) and `~99.6%` (K=256) of the time; rank 256 and 384 lose more. Refit with `engine/profiles/make_mtp_screen.py` after changing the MTP head, `output.weight` or the vocabulary (needs the draft head inputs, `result_norm` of the MTP graph, dumped as float32).
- `LLAMA_MTP_ADAPT_TEMP=2` (`ADAPT=4`, only for `0 < T < 0.95`): the line `0.22 + 0.77 q` is right at `T=1.0` but far too optimistic at `T=0.6` (confidence `0.85-0.94`: predicts `~0.91`, measured `~0.6`), so the controller drafted too much. `=2` uses the curve measured at `T=0.6`, blended into the line up to `T=0.95`, together with the current step costs. Live, `T=0.6`, mirrored, prompts not used for the fit: `+2.7% ± 1.2` tok/s on 500-token replies (`+3.7% ± 0.8` without one prompt that hit unusually predictable text in the baseline), `211.9 -> 220.3 tok/s` on 4000-token CRUD apps (`+4.0% ± 2.2`, 3 prompts), `+2.4% ± 1.5` at 28K context. More tokens per step is not the goal here: acceptance rises and steps get shorter. The new step costs WITHOUT the curve lose `-3.8% ± 1.0` at `T=0` and are neutral at `T=1.0`, so both are left as they were. `LLAMA_MTP_ADAPT_LOG=1` prints drafts, accepted, ms and confidences per step; with `LLAMA_MTP_ADAPT_KAPPA=0` (always draft the maximum) the log can be used to replay other policies offline.
- Recheck of 2026-12-28 (after the draft screen, 2K KV block and kernel changes; short context, `T=0`, one change at a time, 16 replies each vs 64 baseline replies, `± 0.5%` ms/step): `CPU_SHARE` 0.85/0.95 `+0.2/+0.8%`, `HALF_LIFE` 64/256 `+0.4/+0.4%`, `M_AWARE=0` `+0.3%`, `ADMIT_GATE=0` `+0.2%`, `L2_PREFETCH` 0/48 `+2.7/+1.0%`, `SCREEN_K` 128/512 `0.0/-0.3%`, `LM_HEAD_SPLIT=0.07` `+1.2%`, 10 threads `+2.3%`. `DRAFT_TEMP_SCALE` 0.7-1.0 is tied at `T=0.6`. Two prefetch slots instead of three free only `66 MiB` and cost `14%` prompt speed. 11 drafts still cost `42` vs `23 ms/step` for 7.
- `LLAMA_KV_PAD_MIN=2048`: contexts under 2K use one KV block size instead of up to five, so their CUDA graphs are captured once. Mirrored A/B, corrected for draft length: `-2.6% ± 0.7` ms/step on both new and repeated topics (32 replies per arm). It has no effect above 2K. `4096` was within noise. Greedy output changes through rounding, not quality: over 400 positions of real text the mean logprob of the next token moved `+0.009 ± 0.009`.
- Slow start of a reply on Qwen4 is mostly the expert cache changing topic: after an unrelated question the hit rate starts at ~`40%` and needs ~50 steps to reach ~`72%` (`38` vs `30 ms/step` over the first 60 tokens when the same question is repeated, which starts at ~`65-73%`). `LLAMA_MOE_CACHE_STEP_LOG=1` prints hits, misses and uploads per step. `nsys` overstates the graph-capture part.
- Host work between drafted tokens on Qwen4 is ~`0.4 ms/step` in total (untraced call stacks) and spread thin; `nsys` inflates it to ~`1 ms`. The clearest single item is `kpool_build_state` re-allocating and clearing `rep_gen` (`n_ctx` entries) every decode (~`0.1 ms/step`).

Active Gemma 4 defaults in `deploy/gemma.env`:
- `CTX=4096`, `BATCH=256`, `EXPERT_CACHE=3980`, `KV=f16`, `CPU_SHARE=0.98`, `DRAFT=6`, `ADAPT=2`, `ADAPT_CONF=0.83`, `VOCAB=engine/profiles/gvocab-64k-koen.bin` (100% Korean + top 58K English/ASCII, `68 MiB` VRAM), `GGML_CUDA_FUSE_NCOLS=8`, `LLAMA_MTP_MULTI_SCHED=1`, `LLAMA_TGT_MULTI_SCHED=1`, `LLAMA_MOE_CACHE_SKIP_ZERO=2` (required on Gemma 4 for per-expert weight scales so GPU-resident `slot_map_dev` / `ASYNC_STEP=1` actually activates). Optional env-gated `LLAMA_MTP_TREE=1` (`Q1_MAX=0.65`, `Q2_MIN=0.15`) enables asymmetric shared-root 2-branch tree speculation (`+3.0%` on multi-sentence greedy translation at `0 MiB` VRAM, tied on short 1-sentence translations).
- Do NOT enable `LLAMA_EXPERT_PREFETCH=1` on Gemma 4: 2 prefetch slots (~550 MiB) + `BATCH=512` force cutting `EXPERT_CACHE` to `3000`, trading `+65 t/s` on rare 1.4K prefill for `-20 tok/s` decode and `+5 ms` keystroke latency.

### Already Benchmarked & Rejected (Do Not Re-Enable Without New Evidence)
- `gvocab-32k.bin` on Qwen4: lost `-14.7 tok/s` vs `vocab-64k.bin`.
- `SAM_MAX=8/12` (suffix automaton lookup): lost `-9.7 tok/s` mean (and `-36 tok/s` on 12K-ctx review); keep `SAM_MAX=0`.
- `LM_HEAD_SPLIT=0.14`: slower than `0.00` (pure-GPU LM head) across every gear `G1–G7` (`+0.23` to `+0.68 ms/step`) once `MMQ_FEW` + multi-token decode are active.
- `GGML_CUDA_MMQ_FEW_ID_MIN=4` / overriding dense `MMQ_FEW` thresholds: regressed live 7-task mean by `-3.7 tok/s` vs stock SM120 defaults.
- `GGML_CUDA_MMVQ_MAX_Q4K` (`≠5`) / `GGML_CUDA_MMVQ_MAX_Q6K` (`≠7`): `Q6K < 7` regressed `G4`/`G6` by `+0.25–0.42 ms/step`, `Q6K=8` tied `7`, and `Q4K=8` was noise/slightly slower head-to-head (`G5` `24.83` vs `24.82`, `G7` `29.15` vs `29.06 ms/step`); keep stock SM120 defaults (`5`/`7`).
- `LLAMA_MTP_ADAPT=1` (EMA) / `ADAPT=3` (MLE gear): lagged token entropy shifts (`-10.5 tok/s` vs `ADAPT=2`, `-14.8 tok/s` vs `ADAPT=4`).
- `LLAMA_MTP_ADAPT_MRAC > 0` on `ADAPT=4`: even with Wald-unbiased innovation (`a - pred_acc`), adding integral gain on `p_cal` regressed `150.48 → 148.28 tok/s` because `0.22 + 0.77 * q_j` is already well-calibrated at `T=1.0`.
- `LLAMA_MTP_ADAPT_KAPPA ≠ 1.00` on `ADAPT=4`: thermally paced sweep (`0.85–1.30`) showed `1.00` wins `T=1.0` Think (`146.6 tok/s`), `12K` ctx (`136.5 tok/s`), and peak CRUD (`201.9 tok/s`); higher `kappa` (`1.30`) only traded `-9 tok/s` on `12K` ctx and `-5 to -9 tok/s` on CRUD for `+4 tok/s` on `T=0.6` prose.
- `LLAMA_MTP_TREE=1` on Qwen4: symmetric 2-seq tree confirmed 59.5% sibling MoE overlap (`4` tree tokens = `15.8–17.4 ms` vs `18.6 ms` linear) and 19–21% branch-1 wins, but lost `-11 tok/s` vs linear `ADAPT=4` due to DeltaNet/PLE `~200 MB/step` recurrent state cloning, duplicate `root`, `+280 MiB` VRAM (`-300` experts), and 2× QSA k-pool scoring.
- `DRAFT_N=11` (`G8–G11` overdrive) on Qwen4: lost `-18 tok/s` on Code (`173.9 → 155.9 tok/s`, `25.09 ms/st`) and hit 8 GB VRAM OOM at `12K` ctx; `DRAFT_N=7` (`n_tokens <= 8`) is the SM120 `FUSE_NCOLS=8` / `MMVQ` cliff.
- `LLAMA_MTP_DRAFT_MIN_P > 0` on Qwen4: truncated valid draft support and hurt acceptance vs pure `LLAMA_MTP_DRAFT_TEMP_SCALE=0.80`.
- `LLAMA_MOE_CACHE_HALF_LIFE=256` / `64` on Qwen4 (vs `128`): mirrored 2x A/B, step time corrected for draft length: `128` was `-2.1% ± 0.7` vs `256` at short ctx (T=0) and `-1.0% ± 1.0` (tied) at 30K ctx (T=1.0). `64` tied `128` at short ctx but not at 30K (`+0.6% ± 1.0` vs `256`) with ~20-30% more uploads.
- Chasing MoE hit rate with more uploads on Qwen4: `CPU_SHARE=0.60` + `HALF_LIFE=64` reached 79% hits (vs 68%) but was `+3.8%` slower per step (~4x uploads). Offline replay: a learned recency/frequency policy was only marginally better than the current LRU at equal uploads.
- Uploading more experts at the start of a reply on Qwen4 (`CPU_SHARE` 0.8 for 20 steps, plus aging the old CRF by 256 tokens; code removed): hit rate at steps 10-20 rose from `50%` to `64%`, but the uploads cost about as much as they saved. Always on: `-2.0%` ms/step on a new topic, `+2.2%` on a repeated one. Only when the first 2 steps hit below 55%: `-1.1%` on a new topic, and the first 60 tokens were no faster.
- Keeping captured CUDA graphs for 600 s instead of 10 s between requests (code removed): no change in the first second of a reply.
- `LLAMA_MOE_CACHE_M_GPU_MIN=2` on Qwen4: regressed deterministic `G2`/`G5`/`G7` (`+0.46 to +0.64 ms/step`) vs `LLAMA_MOE_CACHE_M_AWARE=1` alone (`M_GPU_MIN=0`), which preserves `CPU_SHARE=0.91`.

---

## 5. Critical Engineering Gotchas

1. **Shared-buffer multi-scheduler (`ggml-alloc.c`, `llama-context.cpp`):**
   - `ggml_gallocr_share_buffers` MUST share **device buffers only** (`!ggml_backend_buft_is_host(galloc->bufts[i])`). Sharing `CUDA_Host`/`CPU` host buffers across `sched_slots[2..8]` causes host-buffer aliasing and CUDA illegal memory access around ~4K tokens.
   - `ggml_gallocr_needs_realloc` must verify `galloc->buffers[i] != shared_parent->buffers[i]` so sibling reallocations invalidate dependents.
2. **CUDA debugging with `GGML_SCHED_PREENQUEUE=2`:**
   - Never run `CUDA_LAUNCH_BLOCKING=1` with `GGML_SCHED_PREENQUEUE=2` — it deadlocks by design because the device spin-waits on a host-released flag. Set `GGML_SCHED_PREENQUEUE=0` when debugging with blocking launches.
3. **Benchmarking discipline:**
   - At `T=1.0`, identical prompts exhibit `±15–25 tok/s` variance due to thinking length and trajectory acceptance luck. Always report **`st/s` (`ms/step`)** alongside `tok/s`, use deterministic `T=0.0` microbenches for kernel/step-latency changes, and use multi-seed diverse suites (including 40K+ long context) for speculation controller changes.
   - Whenever pausing the live stack for benchmarks, always restart `deploy/start-framechat.sh` and verify `:8080/health`, `:8092/api/health`, `framechat/qwen4.log`, and Cloudflare Tunnel health before finishing.
4. **FrameChat static embedding & cache busting:**
   - `framechat/main.go` embeds `framechat/web/*` via `//go:embed web`. Any frontend edit requires `make build-framechat` + restarting `framechat`.
   - Always bump `ui_version` in `framechat/main.go` AND `UI_VERSION` in `framechat/web/app.js` AND query strings (`?v=N`) in `framechat/web/index.html` / imports in `app.js` / `md.js` so open desktop/iOS tabs auto-reload cleanly.
   - Keep streaming rendering strictly `O(1)` per paint: never run `localStorage.setItem` while `streaming === true`, keep `ThinkingBlock` windowed while streaming, and keep completed Markdown blocks cached in `renderMarkdownBlocks()`.

---

## 6. Logs & Diagnostics

- `framechat/qwen4.log` — `llama-server` startup, MTP adapt mode (`mode=4`), draft vocab size, CUDA/allocator messages.
- `framechat/web.log` — one-line `[TURN]` summaries (and `[TURN][NO-THINK]` warnings if requested thinking was skipped).
- `framechat/turns.jsonl` — full per-turn JSONL records (timings, speculation counts, reasoning/content chars, cancellation/error state).
- `framechat/telemetry.jsonl` — 10 Hz active / 1 Hz idle NVML GPU + CPU + `/slots` telemetry (`make telemetry-analyze`).
