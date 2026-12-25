package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Live activity feed: `tl serve` listens on a second, local TCP port and
// writes one JSON object per line to whoever is connected, as things happen.
// Nothing is stored: with no listener, events are never even built, and a
// listener that reads too slowly misses events rather than slow a translation.

type event map[string]any

type hub struct {
	mu    sync.Mutex
	conns map[chan []byte]struct{}
}

func (h *hub) watched() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.conns) > 0
}

// emit never blocks, so it may be called with the gateway's lock held.
func (h *hub) emit(kind string, e event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.conns) == 0 {
		return
	}
	e["ev"], e["at"] = kind, time.Now().Format("2006-01-02T15:04:05.000Z07:00")
	b, err := json.Marshal(e)
	if err != nil {
		return
	}
	b = append(b, '\n')
	for c := range h.conns {
		select {
		case c <- b:
		default:
		}
	}
}

func (h *hub) serve(ln net.Listener) {
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		go h.feed(c)
	}
}

func (h *hub) feed(c net.Conn) {
	defer c.Close()
	ch := make(chan []byte, 256)
	h.mu.Lock()
	if h.conns == nil {
		h.conns = map[chan []byte]struct{}{}
	}
	h.conns[ch] = struct{}{}
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.conns, ch)
		h.mu.Unlock()
	}()
	gone := make(chan struct{})
	go func() { io.Copy(io.Discard, c); close(gone) }() // ends when the listener hangs up
	for {
		select {
		case <-gone:
			return
		case b := <-ch:
			c.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if _, err := c.Write(b); err != nil {
				return
			}
		}
	}
}

// report takes what only the page knows (key timings, when words appeared).
// The page sends it only after the server said someone is listening.
func (g *gateway) report(w http.ResponseWriter, r *http.Request) {
	defer w.WriteHeader(http.StatusNoContent)
	if !g.hub.watched() {
		return
	}
	var e event
	if json.NewDecoder(io.LimitReader(r.Body, 1<<18)).Decode(&e) == nil && e != nil {
		g.hub.emit("page", e)
	}
}

// watch is `tl watch`: it prints the feed, readable or as the raw JSON lines.
func watch(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("tl watch", flag.ContinueOnError)
	fs.SetOutput(stderr)
	addr := fs.String("addr", envOr("TL_WATCH", "127.0.0.1:8091"), "feed address of tl serve (env TL_WATCH)")
	raw := fs.Bool("json", false, "print the JSON lines as they are (to save them: tl watch -json >> file)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	waiting := false
	for ; ; time.Sleep(time.Second) { // reconnect when tl serve restarts
		c, err := net.Dial("tcp", *addr)
		if err != nil {
			if !waiting {
				fmt.Fprintf(stderr, "tl watch: waiting for tl serve (%v)\n", err)
			}
			waiting = true
			continue
		}
		waiting = false
		fmt.Fprintf(stderr, "tl watch: listening on %s\n", *addr)
		sc := bufio.NewScanner(c)
		sc.Buffer(nil, 1<<20)
		for sc.Scan() {
			line := sc.Text()
			if !*raw {
				var e event
				if json.Unmarshal(sc.Bytes(), &e) != nil {
					continue
				}
				line = describe(e)
			}
			if _, err := fmt.Fprintln(stdout, line); err != nil {
				return 1
			}
		}
		c.Close()
		fmt.Fprintln(stderr, "tl watch: disconnected")
	}
}

func describe(e event) string {
	at, _ := e["at"].(string)
	if len(at) >= 23 {
		at = at[11:23]
	}
	s := fmt.Sprintf("%s  %-10v %q", at, e["ev"], e["text"])
	for _, k := range []string{"finished", "fin", "first_ms", "total_ms", "retries", "pause", "sent", "first", "done", "aborted", "error", "out"} {
		if v, ok := e[k]; ok && v != nil {
			s += fmt.Sprintf("  %s=%v", k, v)
		}
	}
	if keys, ok := e["keys"].([]any); ok {
		var gaps []string
		for _, k := range keys {
			if p, ok := k.([]any); ok && len(p) > 0 {
				gaps = append(gaps, fmt.Sprint(p[0]))
			}
		}
		s += "  key gaps=" + strings.Join(gaps, ",")
	}
	return strings.ReplaceAll(s, "\n", " ; ")
}
