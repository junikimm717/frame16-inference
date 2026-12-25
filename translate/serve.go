package main

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"time"
)

//go:embed web/index.html
var indexHTML []byte

// serve runs the web gateway: the page at / and a streaming translation API.
//
//	POST /api/translate {"text","to":"auto|ko|en","style":""|"polite"|"casual"|"formal"}
//	  -> application/x-ndjson: {"dir":"ko"}, then {"t":"..."}..., then {"done":true,...} or {"error":"..."}
//	     for a lookup each {"t"} also has "senses": [{"word","class","register","note"}...], all of them so far
//	POST /api/warm -> 204 (reads the fixed prompt into the server's cache if not done lately)
func serve(args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("tl serve", flag.ContinueOnError)
	fs.SetOutput(stderr)
	addr := fs.String("addr", envOr("TL_ADDR", "127.0.0.1:8090"), "listen address (env TL_ADDR)")
	url := fs.String("url", envOr("TL_URL", "http://127.0.0.1:8081"), "llama.cpp server (env TL_URL)")
	feed := fs.String("watch", envOr("TL_WATCH", "127.0.0.1:8091"), "address of the live activity feed, \"\" for none (env TL_WATCH)")
	open := fs.Bool("open", false, "open the page in the browser")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	g := newGateway(NewTranslator(*url))
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		fmt.Fprintf(stderr, "tl serve: %v\n", err)
		return 1
	}
	page := "http://" + ln.Addr().String() + "/"
	fmt.Fprintf(stderr, "tl: serving %s  (translations from %s)\n", page, *url)
	go func() {
		g.warm(true)
	}()
	if *feed != "" {
		// What is typed goes out here unencrypted and without a login: keep it local.
		if fl, err := net.Listen("tcp", *feed); err != nil {
			fmt.Fprintf(stderr, "tl: no activity feed: %v\n", err)
		} else {
			go g.hub.serve(fl)
		}
	}
	if *open {
		exec.Command("xdg-open", page).Start()
	}
	srv := &http.Server{Handler: g.routes(), ReadHeaderTimeout: 10 * time.Second}
	if err := srv.Serve(ln); err != nil {
		fmt.Fprintf(stderr, "tl serve: %v\n", err)
		return 1
	}
	return 0
}

type gateway struct {
	t    *Translator
	etag string

	mu       sync.Mutex
	warmedAt time.Time

	hub hub // live activity feed, see watch.go
}

func newGateway(t *Translator) *gateway {
	sum := sha256.Sum256(indexHTML)
	return &gateway{t: t, etag: `"` + hex.EncodeToString(sum[:8]) + `"`}
}

func (g *gateway) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", g.index)
	mux.HandleFunc("POST /api/translate", g.translate)
	mux.HandleFunc("GET /api/ws", g.wsTranslate)
	mux.HandleFunc("POST /api/report", g.report)
	g.benchRoutes(mux)
	mux.HandleFunc("POST /api/warm", func(w http.ResponseWriter, r *http.Request) {
		go g.warm(false)
		w.WriteHeader(http.StatusNoContent)
	})
	return mux
}

func (g *gateway) index(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-cache") // revalidate: a 304 costs one local round trip
	h.Set("ETag", g.etag)
	if r.Header.Get("If-None-Match") == g.etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Write(indexHTML)
}

// warm reads the fixed prompt into the server's cache, at most once a minute
// unless forced (at start).
func (g *gateway) warm(force bool) {
	g.mu.Lock()
	if !force && time.Since(g.warmedAt) < time.Minute {
		g.mu.Unlock()
		return
	}
	g.warmedAt = time.Now()
	g.mu.Unlock()
	g.t.Warm()
}

type apiRequest struct {
	Text  string `json:"text"`
	From  string `json:"from"` // "ko", "en", "es", or "" to detect it
	To    string `json:"to"`
	Style string `json:"style"`
	Mode  string `json:"mode"`  // "", "lookup" or "translate"
	Image string `json:"image"` // a data:image/... URL: translate the text in it
}

// streamWriter streams translation chunks through emit, parsing lookup senses
// as they arrive. Used by both HTTP NDJSON (/api/translate) and WebSocket (/api/ws).
type streamWriter struct {
	emit   func(map[string]any)
	text   strings.Builder // the translation so far, also for the activity feed
	lookup bool            // it lists senses: send them parsed as well
}

func (s *streamWriter) Write(p []byte) (int, error) {
	if len(p) > 0 {
		s.text.Write(p)
		if s.lookup {
			s.emit(map[string]any{"t": string(p), "senses": parseSenses(s.text.String())})
		} else {
			s.emit(map[string]any{"t": string(p)})
		}
	}
	return len(p), nil
}

func (g *gateway) translate(w http.ResponseWriter, r *http.Request) {
	j, err := g.parseJob(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "application/x-ndjson; charset=utf-8")
	h.Set("Cache-Control", "no-store, no-transform")
	h.Set("X-Accel-Buffering", "no")
	h.Set("X-Content-Type-Options", "nosniff")
	var mu sync.Mutex
	send := func(v map[string]any) {
		b, _ := json.Marshal(v)
		mu.Lock()
		defer mu.Unlock()
		w.Write(append(b, '\n'))
		fl.Flush()
	}
	g.runJob(r.Context(), j, send)
}

func (g *gateway) runJob(ctx context.Context, j job, send func(map[string]any)) {
	out := &streamWriter{emit: send, lookup: j.image == "" && j.t.lookup(j.text)}
	if j.image != "" {
		send(map[string]any{"dir": "image"})
		g.hub.emit("ask", event{"text": j.text, "dir": "image"}) // never the picture itself
		st, err := j.t.TranslateImage(ctx, j.image, j.from, j.to, func(text string, p pair) {
			out.lookup = j.t.lookup(text)
			send(map[string]any{"src": text, "from": p.from, "dir": p.to})
		}, out)
		if err != nil {
			if ctx.Err() == nil {
				send(map[string]any{"error": err.Error()})
			}
			return
		}
		g.hub.emit("answer", event{"text": j.text, "dir": "image", "out": out.text.String(), "first_ms": st.FirstOutput.Milliseconds(), "total_ms": st.Total.Milliseconds()})
		send(map[string]any{"done": true, "first_ms": st.FirstOutput.Milliseconds(), "total_ms": st.Total.Milliseconds(),
			"read": st.PromptTok, "wrote": st.OutTok})
		return
	}
	watched := g.hub.watched()
	if watched {
		send(map[string]any{"from": j.p.from, "dir": j.p.to, "watch": true}) // the page then reports its timings
	} else {
		send(map[string]any{"from": j.p.from, "dir": j.p.to})
	}

	g.hub.emit("ask", event{"text": j.text, "from": j.p.from, "dir": j.p.to})
	finished := -1.0
	j.t.OnFinished = func(p, word float64) {
		finished = p
		m := map[string]any{"fin": p}
		if out.lookup && word >= 0 {
			m["word"] = word // only for lookups: in a sentence every word is complete
		}
		send(m) // the page holds the answer back while the text looks unfinished
	}
	// The page asks at every key. ctx ends when it aborts or replaces the request
	// (the user typed on); the llama.cpp request is cancelled with it, freeing
	// the server at once.
	st, err := j.t.Translate(ctx, j.text, j.p, out)
	if err != nil {
		if ctx.Err() == nil {
			send(map[string]any{"error": err.Error()})
		}
		if ctx.Err() != nil || errors.Is(err, context.Canceled) { // newer text replaced it
			g.hub.emit("cancelled", event{"text": j.text})
		} else {
			g.hub.emit("error", event{"text": j.text, "error": err.Error()})
		}
		return
	}
	g.hub.emit("answer", event{"text": j.text, "out": out.text.String(), "first_ms": st.FirstOutput.Milliseconds(),
		"total_ms": st.Total.Milliseconds(), "read": st.PromptTok, "wrote": st.OutTok, "retries": st.Retries, "finished": finished})
	send(map[string]any{"done": true, "first_ms": st.FirstOutput.Milliseconds(), "total_ms": st.Total.Milliseconds(),
		"read": st.PromptTok, "wrote": st.OutTok, "retries": st.Retries})
}
