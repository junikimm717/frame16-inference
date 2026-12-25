package main

import (
	"bufio"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

type testWS struct {
	conn net.Conn
	br   *bufio.Reader
}

func dialWS(t *testing.T, rawURL string) *testWS {
	t.Helper()
	u, err := url.Parse(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.DialTimeout("tcp", u.Host, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	var key [16]byte
	rand.Read(key[:])
	req := fmt.Sprintf("GET /api/ws HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
		u.Host, base64.StdEncoding.EncodeToString(key[:]))
	if _, err := conn.Write([]byte(req)); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(conn)
	st, err := br.ReadString('\n')
	if err != nil || !strings.Contains(st, "101") {
		t.Fatalf("upgrade failed: %q %v", st, err)
	}
	for {
		l, err := br.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if l == "\r\n" {
			break
		}
	}
	return &testWS{conn: conn, br: br}
}

func (c *testWS) sendJSON(t *testing.T, v any) {
	t.Helper()
	p, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var mask [4]byte
	rand.Read(mask[:])
	hdr := []byte{0x81}
	if len(p) < 126 {
		hdr = append(hdr, 0x80|byte(len(p)))
	} else {
		hdr = append(hdr, 0x80|126, byte(len(p)>>8), byte(len(p)))
	}
	hdr = append(hdr, mask[:]...)
	m := make([]byte, len(p))
	for i := range p {
		m[i] = p[i] ^ mask[i&3]
	}
	if _, err := c.conn.Write(append(hdr, m...)); err != nil {
		t.Fatal(err)
	}
}

func (c *testWS) readJSON(t *testing.T) map[string]any {
	t.Helper()
	c.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		var h [2]byte
		if _, err := io.ReadFull(c.br, h[:]); err != nil {
			t.Fatal(err)
		}
		op := h[0] & 0x0f
		ln := int(h[1] & 0x7f)
		if ln == 126 {
			var ext [2]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				t.Fatal(err)
			}
			ln = int(binary.BigEndian.Uint16(ext[:]))
		}
		buf := make([]byte, ln)
		if _, err := io.ReadFull(c.br, buf); err != nil {
			t.Fatal(err)
		}
		if op == 0x9 {
			continue // ignore server ping in readJSON
		}
		var m map[string]any
		if err := json.Unmarshal(buf, &m); err != nil {
			t.Fatalf("bad json %q: %v", buf, err)
		}
		return m
	}
}

// Closing the WebSocket mid-stream must immediately abort the upstream llama-server request.
func TestWSCloseAbortsUpstream(t *testing.T) {
	aborted := make(chan struct{})
	started := make(chan struct{})
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"hi"}}]}`+"\n\n")
		w.(http.Flusher).Flush()
		close(started)
		<-r.Context().Done()
		close(aborted)
	}))
	defer llm.Close()

	app := httptest.NewServer(newServer(llm.URL).routes())
	defer app.Close()

	ws := dialWS(t, app.URL)
	ws.sendJSON(t, map[string]any{"id": 1, "body": map[string]any{"messages": []any{map[string]any{"role": "user", "content": "hi"}}, "stream": true}})
	<-started
	ws.conn.Close() // simulate dropped tab / lost connection

	select {
	case <-aborted:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream was not aborted when WebSocket closed")
	}
}

// A silent dead WebSocket (stops replying to Pings, like a sleeping phone) must hit Pong deadline and abort upstream.
func TestWSSilentDeadClientAbortsUpstream(t *testing.T) {
	aborted := make(chan struct{})
	started := make(chan struct{})
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"loop"}}]}`+"\n\n")
		w.(http.Flusher).Flush()
		close(started)
		<-r.Context().Done()
		close(aborted)
	}))
	defer llm.Close()

	srv := newServer(llm.URL)
	srv.wsPingPeriod = 50 * time.Millisecond
	srv.wsPongWait = 150 * time.Millisecond
	app := httptest.NewServer(srv.routes())
	defer app.Close()

	ws := dialWS(t, app.URL)
	defer ws.conn.Close()
	ws.sendJSON(t, map[string]any{"id": 1, "body": map[string]any{"messages": []any{map[string]any{"role": "user", "content": "hi"}}, "stream": true}})
	<-started
	// Deliberately never send Pong and never close TCP socket (simulates silent mobile sleep).

	select {
	case <-aborted:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream was not aborted when silent WS missed Pong deadline")
	}
}

// A new chat on another WS connection supersedes an active generation on the single GPU slot.
func TestWSNewChatSupersedesSingleSlot(t *testing.T) {
	firstAborted := make(chan struct{})
	firstStarted := make(chan struct{})
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		if strings.Contains(string(b), "first") {
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"1"}}]}`+"\n\n")
			w.(http.Flusher).Flush()
			close(firstStarted)
			<-r.Context().Done()
			close(firstAborted)
			return
		}
		fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"second-ok"}}],"timings":{"draft_n":4,"draft_n_accepted":3}}`+"\n\ndata: [DONE]\n\n")
	}))
	defer llm.Close()

	app := httptest.NewServer(newServer(llm.URL).routes())
	defer app.Close()

	ws1 := dialWS(t, app.URL)
	defer ws1.conn.Close()
	ws1.sendJSON(t, map[string]any{"id": 1, "body": map[string]any{"messages": []any{map[string]any{"role": "user", "content": "first"}}, "stream": true}})
	<-firstStarted

	ws2 := dialWS(t, app.URL)
	defer ws2.conn.Close()
	ws2.sendJSON(t, map[string]any{"id": 2, "body": map[string]any{"messages": []any{map[string]any{"role": "user", "content": "second"}}, "stream": true}})

	select {
	case <-firstAborted:
	case <-time.After(2 * time.Second):
		t.Fatal("first slot generation was not superseded by second WS")
	}

	m := ws2.readJSON(t)
	if !strings.Contains(fmt.Sprint(m), "second-ok") {
		t.Fatalf("expected second-ok chunk, got %v", m)
	}
}
