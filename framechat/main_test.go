package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFramechatStaticAndStreamProxy(t *testing.T) {
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.WriteHeader(http.StatusOK)
			fmt.Fprint(w, `{"status":"ok"}`)
		case "/props":
			fmt.Fprint(w, `{"model_alias":"Qwen4-35B-A3B-Uncensored","default_generation_settings":{"n_ctx":65536}}`)
		case "/v1/chat/completions":
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"hmm\"}}]}\n\n")
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"Hello!\"}}]}\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
		default:
			http.NotFound(w, r)
		}
	}))
	defer llm.Close()

	app := httptest.NewServer(newServer(llm.URL).routes())
	defer app.Close()

	// Index HTML
	r1, err := http.Get(app.URL + "/")
	if err != nil || r1.StatusCode != 200 {
		t.Fatalf("GET /: %v %v", err, r1)
	}
	b1, _ := io.ReadAll(r1.Body)
	r1.Body.Close()
	if !strings.Contains(string(b1), "/app.js") {
		t.Fatalf("unexpected index: %s", b1)
	}

	// Preact vendor asset
	r2, err := http.Get(app.URL + "/vendor/preact-htm.js")
	if err != nil || r2.StatusCode != 200 {
		t.Fatalf("GET vendor: %v %v", err, r2)
	}
	r2.Body.Close()

	// Health endpoint
	r3, err := http.Get(app.URL + "/api/health")
	if err != nil || r3.StatusCode != 200 {
		t.Fatalf("GET /api/health: %v %v", err, r3)
	}
	b3, _ := io.ReadAll(r3.Body)
	r3.Body.Close()
	if !strings.Contains(string(b3), `"ok":true`) || !strings.Contains(string(b3), `"n_ctx":65536`) {
		t.Fatalf("unexpected health: %s", b3)
	}

	// Streaming SSE proxy
	r4, err := http.Post(app.URL+"/api/chat", "application/json", strings.NewReader(`{"messages":[{"role":"user","content":"hi"}],"stream":true}`))
	if err != nil || r4.StatusCode != 200 {
		t.Fatalf("POST /api/chat: %v %v", err, r4)
	}
	b4, _ := io.ReadAll(r4.Body)
	r4.Body.Close()
	if !strings.Contains(string(b4), "Hello!") || r4.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatalf("unexpected stream: %s (headers: %v)", b4, r4.Header)
	}
}

func TestTurnTelemetryDetectsSkippedThinking(t *testing.T) {
	skipMode := false
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		if !skipMode {
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"step 1\"}}]}\n\n")
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"Answer\"},\"finish_reason\":\"stop\"}],\"timings\":{\"prompt_n\":12,\"cache_n\":4,\"predicted_n\":20,\"predicted_per_second\":125.0,\"draft_n\":10,\"draft_n_accepted\":6}}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer llm.Close()

	srv := newServer(llm.URL)
	turnsFile := filepath.Join(t.TempDir(), "turns.jsonl")
	srv.turnsLogPath = turnsFile
	app := httptest.NewServer(srv.routes())
	defer app.Close()

	reqBody := `{"messages":[{"role":"user","content":"hello"},{"role":"assistant","content":"hi","reasoning_content":"ok"},{"role":"user","content":"write code"}],"stream":true,"temperature":1.0,"chat_template_kwargs":{"enable_thinking":true,"reasoning_effort":"high","preserve_thinking":true}}`

	// Turn 1: reasoning_content present -> skipped_thinking == false
	r1, err := http.Post(app.URL+"/api/chat", "application/json", strings.NewReader(reqBody))
	if err != nil || r1.StatusCode != 200 {
		t.Fatalf("turn 1 failed: %v %v", err, r1)
	}
	io.Copy(io.Discard, r1.Body)
	r1.Body.Close()

	// Turn 2: reasoning_content omitted while enable_thinking == true -> skipped_thinking == true
	skipMode = true
	r2, err := http.Post(app.URL+"/api/chat", "application/json", strings.NewReader(reqBody))
	if err != nil || r2.StatusCode != 200 {
		t.Fatalf("turn 2 failed: %v %v", err, r2)
	}
	io.Copy(io.Discard, r2.Body)
	r2.Body.Close()

	raw, err := os.ReadFile(turnsFile)
	if err != nil {
		t.Fatalf("read turns.jsonl: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 turn records, got %d: %s", len(lines), raw)
	}

	var rec1, rec2 turnRecord
	if err := json.Unmarshal([]byte(lines[0]), &rec1); err != nil {
		t.Fatalf("unmarshal rec1: %v", err)
	}
	if err := json.Unmarshal([]byte(lines[1]), &rec2); err != nil {
		t.Fatalf("unmarshal rec2: %v", err)
	}
	if rec1.SkippedThinking || rec1.FirstField != "reasoning_content" || rec1.ReasoningChars == 0 || rec1.PriorWithReasoning != 1 {
		t.Fatalf("unexpected rec1: %+v", rec1)
	}
	if !rec2.SkippedThinking || rec2.FirstField != "content" || rec2.ReasoningChars != 0 || rec2.PredictedN != 20 || rec2.ReasoningEffort != "high" {
		t.Fatalf("unexpected rec2: %+v", rec2)
	}
}
