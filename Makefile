.PHONY: help build build-engine build-framechat build-translate install-client test \
        chat chat-local translate translate-local pi \
        qwen4-start qwen4-stop qwen4-status qwen4-logs \
        gemma-start gemma-stop gemma-status gemma-logs \
        telemetry-watch telemetry-analyze

CUDA_ARCH ?= 120a
JOBS      ?= $(shell nproc)

help:
	@echo "Local 8GB MoE Inference Stack (Qwen4-35B-A3B Chat + Gemma 4 26B Translation + Pi Agent)"
	@echo ""
	@echo "Deployments (foreground, Ctrl-C stops all):"
	@echo "  make chat               Run full Qwen4 100K + framechat UI + telemetry + tunnel"
	@echo "  make chat-local         Same as 'make chat' without Cloudflare Tunnel"
	@echo "  make translate          Run full Gemma 4 + tl serve + tunnel"
	@echo "  make translate-local    Same as 'make translate' without Cloudflare Tunnel"
	@echo "  make pi                 Launch custom Pi coding agent against running Qwen4 (:8080)"
	@echo ""
	@echo "Standalone server control:"
	@echo "  make qwen4-start        Start Qwen4 v14 (100K ctx) in background (MODE=64k|100k|code)"
	@echo "  make qwen4-stop         Stop Qwen4 server"
	@echo "  make qwen4-status       Show Qwen4 health & PID"
	@echo "  make gemma-start        Start Gemma 4 v12 translation server in background"
	@echo "  make gemma-stop         Stop Gemma 4 server"
	@echo ""
	@echo "Telemetry:"
	@echo "  make telemetry-watch    Live GPU/CPU/slot monitor (10 Hz)"
	@echo "  make telemetry-analyze  Decode start ramp & throttling report (N=5)"
	@echo ""
	@echo "Build & Test:"
	@echo "  make build              Build engine, framechat, translate, and install Pi deps"
	@echo "  make build-engine       Build patched llama-server (CUDA_ARCH=$(CUDA_ARCH))"
	@echo "  make build-framechat    Build framechat Go web server"
	@echo "  make build-translate    Build tl Go translation server/CLI"
	@echo "  make install-client     Install Pi coding agent npm dependencies"
	@echo "  make test               Run Go unit tests and script syntax checks"

build: build-engine build-framechat build-translate install-client

build-engine:
	cmake -S engine/src -B engine/src/build \
		-DGGML_NATIVE=ON -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=$(CUDA_ARCH) \
		-DGGML_CUDA_FA_QUANTS="f16-f16,q4_0-q4_0,q8_0-q8_0,q8_0-q4_0,bf16-bf16,f8_e4m3-f8_e4m3" \
		-DLLAMA_BUILD_TESTS=OFF -DCMAKE_BUILD_TYPE=Release
	cmake --build engine/src/build --config Release -j$(JOBS) --target llama-server

build-framechat:
	cd framechat && go build -o framechat .

build-translate:
	cd translate && go build -o tl .

install-client:
	npm --prefix client install --no-audit --no-fund

test:
	cd framechat && go test ./...
	cd translate && go test ./...
	bash -n deploy/*.sh scripts/*.sh client/chat
	python3 -m py_compile framechat/telemetry.py

chat:
	./deploy/start-framechat.sh

chat-local:
	TUNNEL=0 ./deploy/start-framechat.sh

translate:
	./deploy/start-bunyuk.sh

translate-local:
	TUNNEL=0 ./deploy/start-bunyuk.sh

pi:
	./client/pi

qwen4-start:
	./deploy/serve-qwen4.sh $(or $(MODE),100k)

qwen4-stop:
	./deploy/serve-qwen4.sh stop

qwen4-status:
	./deploy/serve-qwen4.sh status

qwen4-logs:
	./deploy/serve-qwen4.sh logs

gemma-start:
	./deploy/serve-gemma.sh start

gemma-stop:
	./deploy/serve-gemma.sh stop

gemma-status:
	./deploy/serve-gemma.sh status

gemma-logs:
	./deploy/serve-gemma.sh logs

telemetry-watch:
	./framechat/telemetry.py --watch

telemetry-analyze:
	./framechat/telemetry.py --analyze $(or $(N),5)
