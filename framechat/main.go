package main

import (
	"bufio"
	"context"
	"embed"
	"encoding/json"
	"flag"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

//go:embed web
var webFS embed.FS

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

type server struct {
	upstream      string
	telemetryPath string
	turnsLogPath  string
	client        *http.Client
	static        http.Handler
	wsPingPeriod  time.Duration
	wsPongWait    time.Duration

	turnsMu    sync.Mutex
	slotMu     sync.Mutex
	slotCancel context.CancelFunc
	slotGen    uint64
}

// claimSlot cancels any previous in-flight generation on the single GPU slot (-np 1)
// and returns a child context of parent that also releases the slot on cancel.
func (s *server) claimSlot(parent context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(parent)
	s.slotMu.Lock()
	if s.slotCancel != nil {
		s.slotCancel()
	}
	s.slotGen++
	gen := s.slotGen
	s.slotCancel = cancel
	s.slotMu.Unlock()
	return ctx, func() {
		cancel()
		s.slotMu.Lock()
		if s.slotGen == gen {
			s.slotCancel = nil
		}
		s.slotMu.Unlock()
	}
}

func newServer(upstream string) *server {
	sub, err := fs.Sub(webFS, "web")
	if err != nil {
		log.Fatal(err)
	}
	tr := &http.Transport{
		Proxy: nil,
		DialContext: (&net.Dialer{
			Timeout:   5 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		DisableCompression:  true,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     5 * time.Minute,
	}
	return &server{
		upstream: strings.TrimRight(upstream, "/"),
		client:   &http.Client{Transport: tr},
		static:   http.FileServer(http.FS(sub)),
	}
}

func (s *server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/health", s.handleHealth)
	mux.HandleFunc("GET /api/telemetry", s.handleTelemetry)
	mux.HandleFunc("POST /api/chat", s.handleChat)
	mux.HandleFunc("GET /api/ws", s.handleWS)
	mux.HandleFunc("GET /", s.handleStatic)
	return mux
}

func (s *server) handleTelemetry(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if s.telemetryPath == "" {
		w.Write([]byte(`{"ok":false}`))
		return
	}
	raw, err := os.ReadFile(s.telemetryPath)
	if err != nil || len(raw) == 0 {
		w.Write([]byte(`{"ok":false}`))
		return
	}
	var snap map[string]any
	if json.Unmarshal(raw, &snap) != nil {
		w.Write([]byte(`{"ok":false}`))
		return
	}
	if ts, ok := snap["ts"].(float64); ok {
		age := float64(time.Now().UnixMilli())/1000.0 - ts
		snap["ok"] = age <= 5.0
		snap["age_s"] = age
	} else {
		snap["ok"] = false
	}
	json.NewEncoder(w).Encode(snap)
}

func (s *server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/vendor/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate")
	}
	s.static.ServeHTTP(w, r)
}

func (s *server) handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	out := map[string]any{"ok": false, "upstream": s.upstream, "ui_version": 28}

	ctx := r.Context()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, s.upstream+"/health", nil)
	resp, err := s.client.Do(req)
	if err != nil {
		out["error"] = err.Error()
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(out)
		return
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	out["ok"] = resp.StatusCode == http.StatusOK

	// Grab model alias & context size from /props if available.
	if out["ok"] == true {
		preq, _ := http.NewRequestWithContext(ctx, http.MethodGet, s.upstream+"/props", nil)
		if presp, perr := s.client.Do(preq); perr == nil {
			var props struct {
				ModelAlias            string `json:"model_alias"`
				DefaultGenerationSettings struct {
					NCtx int `json:"n_ctx"`
				} `json:"default_generation_settings"`
			}
			if json.NewDecoder(presp.Body).Decode(&props) == nil {
				if props.ModelAlias != "" {
					out["model"] = props.ModelAlias
				}
				if props.DefaultGenerationSettings.NCtx > 0 {
					out["n_ctx"] = props.DefaultGenerationSettings.NCtx
				}
			}
			presp.Body.Close()
		}
	}
	json.NewEncoder(w).Encode(out)
}

// handleChat streams SSE chunks from llama-server /v1/chat/completions directly
// to the browser with zero buffering and instant upstream cancellation on client abort.
func (s *server) handleChat(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, 16<<20))
	if err != nil {
		http.Error(w, "failed to read body", http.StatusBadRequest)
		return
	}

	ctx, cancel := s.claimSlot(r.Context())
	defer cancel()

	tracker := s.startTurn("http", bodyBytes)
	var turnErr string
	defer func() {
		tracker.finish(ctx.Err() != nil, turnErr)
	}()

	upReq, err := http.NewRequestWithContext(ctx, http.MethodPost, s.upstream+"/v1/chat/completions", strings.NewReader(string(bodyBytes)))
	if err != nil {
		turnErr = err.Error()
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	upReq.Header.Set("Content-Type", "application/json")
	upReq.Header.Set("Accept", "text/event-stream")

	resp, err := s.client.Do(upReq)
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		turnErr = "upstream error: " + err.Error()
		http.Error(w, turnErr, http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		turnErr = http.StatusText(resp.StatusCode)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(resp.StatusCode)
		io.Copy(w, io.LimitReader(resp.Body, 64<<10))
		return
	}

	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-store, no-transform")
	h.Set("X-Accel-Buffering", "no")
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	fl.Flush()

	br := bufio.NewReaderSize(resp.Body, 4096)
	for {
		line, rerr := br.ReadBytes('\n')
		if len(line) > 0 {
			tracker.observeSSELine(line)
			if _, werr := w.Write(line); werr != nil {
				turnErr = werr.Error()
				return
			}
			fl.Flush()
		}
		if rerr != nil {
			if rerr != io.EOF {
				turnErr = rerr.Error()
			}
			return
		}
	}
}

func main() {
	defaultTelemetry := "telemetry-latest.json"
	defaultTurnsLog := "turns.jsonl"
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		defaultTelemetry = filepath.Join(dir, "telemetry-latest.json")
		defaultTurnsLog = filepath.Join(dir, "turns.jsonl")
	}
	addr := flag.String("addr", envOr("FRAMECHAT_ADDR", "127.0.0.1:8092"), "listen address")
	url := flag.String("url", envOr("FRAMECHAT_URL", "http://127.0.0.1:8080"), "llama-server URL")
	telemetry := flag.String("telemetry", envOr("FRAMECHAT_TELEMETRY", defaultTelemetry), "telemetry snapshot JSON path")
	turnsLog := flag.String("turns-log", envOr("FRAMECHAT_TURNS_LOG", defaultTurnsLog), "per-turn reasoning telemetry JSONL path")
	flag.Parse()

	s := newServer(*url)
	s.telemetryPath = *telemetry
	s.turnsLogPath = *turnsLog
	srv := &http.Server{
		Addr:              *addr,
		Handler:           s.routes(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Printf("framechat: serving http://%s/ -> %s (turns=%s)", *addr, *url, *turnsLog)
	log.Fatal(srv.ListenAndServe())
}
