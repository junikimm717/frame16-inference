package main

import (
	"bufio"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

//go:embed bench/probe.user.js
var probeJS []byte

// Latency probe collector: bench/probe.user.js (a userscript, installed from
// http://127.0.0.1:8090/bench/probe.user.js) times page loads and
// translations on Papago and on this page while the user uses them, and posts
// one JSON record per event here. Records are appended to benchLog() and
// summarized by `tl bench`.

func benchLog() string {
	if p := os.Getenv("TL_BENCH_LOG"); p != "" {
		return p
	}
	d := os.Getenv("XDG_DATA_HOME")
	if d == "" {
		home, _ := os.UserHomeDir()
		d = filepath.Join(home, ".local", "share")
	}
	return filepath.Join(d, "tl", "bench.jsonl")
}

var benchMu sync.Mutex

// allowedOrigins may post records from the page itself (when the script runs
// without the userscript manager's own request API).
var allowedOrigins = map[string]bool{"https://papago.naver.com": true}

func (g *gateway) benchRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /bench/probe.user.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Write(probeJS)
	})
	mux.HandleFunc("OPTIONS /api/bench", func(w http.ResponseWriter, r *http.Request) {
		benchCORS(w, r)
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /api/bench", func(w http.ResponseWriter, r *http.Request) {
		benchCORS(w, r)
		var rec map[string]any
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&rec); err != nil || rec["type"] == nil || rec["site"] == nil {
			http.Error(w, "bad record", http.StatusBadRequest)
			return
		}
		line, _ := json.Marshal(rec)
		if err := appendLine(benchLog(), line); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
}

// benchCORS lets the Papago page post to this local server: CORS, and
// Chrome's private network access preflight (a public site calling localhost).
func benchCORS(w http.ResponseWriter, r *http.Request) {
	if o := r.Header.Get("Origin"); allowedOrigins[o] {
		h := w.Header()
		h.Set("Access-Control-Allow-Origin", o)
		h.Set("Access-Control-Allow-Methods", "POST")
		h.Set("Access-Control-Allow-Headers", "Content-Type")
		h.Set("Access-Control-Allow-Private-Network", "true")
		h.Set("Vary", "Origin")
	}
}

func appendLine(path string, line []byte) error {
	benchMu.Lock()
	defer benchMu.Unlock()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(append(line, '\n'))
	return err
}

// benchReport prints medians per site from the probe log.
func benchReport(path string, w io.Writer) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	type key struct{ site, typ string }
	vals := map[key]map[string][]float64{}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		var rec map[string]any
		if json.Unmarshal(sc.Bytes(), &rec) != nil {
			continue
		}
		k := key{fmt.Sprint(rec["site"]), fmt.Sprint(rec["type"])}
		if vals[k] == nil {
			vals[k] = map[string][]float64{}
		}
		for name, v := range rec {
			if x, ok := v.(float64); ok {
				vals[k][name] = append(vals[k][name], x)
			}
		}
		vals[k]["_n"] = append(vals[k]["_n"], 1)
	}
	if err := sc.Err(); err != nil {
		return err
	}
	order := map[string][]string{
		"load":      {"ttfb", "fcp", "lcp", "usable", "load", "longTaskMs", "requests", "kb"},
		"translate": {"keyToFirst", "keyToSettled", "netMs", "requests", "srcLen"},
	}
	var keys []key
	for k := range vals {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i].typ+keys[i].site < keys[j].typ+keys[j].site })
	if len(keys) == 0 {
		fmt.Fprintf(w, "no records yet in %s\n", path)
	}
	for _, k := range keys {
		var cols []string
		for _, name := range order[k.typ] {
			if xs := vals[k][name]; len(xs) > 0 {
				cols = append(cols, fmt.Sprintf("%s %s", name, median(xs)))
			}
		}
		fmt.Fprintf(w, "%-9s %-7s n=%-4d median: %s\n", k.typ, k.site, len(vals[k]["_n"]), strings.Join(cols, " · "))
	}
	return nil
}

func median(xs []float64) string {
	s := append([]float64(nil), xs...)
	sort.Float64s(s)
	m := s[len(s)/2]
	if len(s)%2 == 0 {
		m = (s[len(s)/2-1] + s[len(s)/2]) / 2
	}
	return fmt.Sprintf("%.0f", m)
}
