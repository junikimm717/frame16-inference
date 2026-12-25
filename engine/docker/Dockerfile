# qwen4-fast:v9 = v8 + cancel-recurrent.patch (no stop inside a computation for models with recurrent state, e.g. Qwen4: v7/v8 crash there).
# qwen4-fast:v8 = v7 + word-probe.patch (`probe_word`: is the last word or name complete, even if the text could go on).
# qwen4-fast:v7 = v6 + cancel.patch (a dropped request stops within ms, also while its prompt is being read; single slot, text only).
# qwen4-fast:v6 = v5 + gemma-kernels.patch (LLAMA_MOE_CACHE_MAX_BATCH; off by default and without gain so far: GGML_CPU_MOE_BATCH, LLAMA_MOE_CACHE_SKIP_ZERO=2).
# qwen4-fast:v5 = v3 + finished-probe.patch (`probe_tail`: the first streamed result says how likely the prompt text is finished; used by tl).
# qwen4-fast:v3 = v2 + reasoning-reopen.patch (a <think> block reopened after answer text goes to reasoning, not content).
# qwen4-fast:v2 = qwen4-fast:dev + qwen4-gpuk (load-time requant of GPU-resident q8_0 weights). Default: LM head q4_K (KLD 0.009). Speed mode: -e LLAMA_REQUANT=q6_K + --moe-cache-mib 2350 (KLD ~0.04).
#   GGML_CPU_MOE_FAST=1 GGML_CPU_IQ_AVX512=2   fused CPU expert path + AVX-512 iq3_s/iq4_xs kernels (use -t 12)
#   GGML_SCHED_PREENQUEUE=2 LLAMA_MOE_CACHE_ASYNC_FILL=1   GPU work pre-enqueued behind host flags; async expert-cache fills
#   LLAMA_MLOCK_EXPERTS=1 (opt-in, needs --ulimit memlock=-1)   pin routed-expert weights in RAM
ARG CUDA_VERSION=12.8.1
FROM docker.io/nvidia/cuda:${CUDA_VERSION}-devel-ubuntu24.04 AS build
RUN apt-get update && apt-get install -y gcc-14 g++-14 cmake git libssl-dev libgomp1 python3 curl ca-certificates && rm -rf /var/lib/apt/lists/*
ENV CC=gcc-14 CXX=g++-14 CUDAHOSTCXX=g++-14
WORKDIR /app
COPY . .
RUN cmake -B build-docker -DGGML_NATIVE=ON -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=120a -DLLAMA_BUILD_TESTS=OFF \
      -DCMAKE_BUILD_TYPE=Release -DCMAKE_EXE_LINKER_FLAGS=-Wl,--allow-shlib-undefined . && \
    cmake --build build-docker --config Release -j$(nproc) --target llama-server llama-bench llama-perplexity
RUN mkdir -p /out && cp build-docker/bin/llama-server build-docker/bin/llama-bench build-docker/bin/llama-perplexity /out/ && \
    find build-docker -name "*.so*" -exec cp -P {} /out/ \;

FROM docker.io/nvidia/cuda:${CUDA_VERSION}-runtime-ubuntu24.04
RUN apt-get update && apt-get install -y libgomp1 curl libssl3 && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/ /app/
ENV LD_LIBRARY_PATH=/app LLAMA_ARG_HOST=0.0.0.0 LLAMA_ARG_PORT=8080 LLAMA_EXPERT_PREFETCH=1 LLAMA_EXPERT_PREFETCH_SEPARATE=1 LLAMA_MOE_OVERLAP=1 LLAMA_FA_VEC512=1 LLAMA_MOE_CACHE_SKIP_ZERO=1 GGML_CUDA_HC_FUSE=1 GGML_CPU_MOE_FAST=1 GGML_CPU_IQ_AVX512=2 GGML_SCHED_PREENQUEUE=2 LLAMA_MOE_CACHE_ASYNC_FILL=1 LLAMA_REQUANT_OUTPUT=q4_K
WORKDIR /app
HEALTHCHECK CMD [ "curl", "-f", "http://localhost:8080/health" ]
ENTRYPOINT [ "/app/llama-server" ]
