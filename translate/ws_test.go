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

type testWSClient struct {
	conn net.Conn
	br   *bufio.Reader
}

func dialTestWS(t *testing.T, httpURL string) *testWSClient {
	t.Helper()
	u, err := url.Parse(httpURL)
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
	status, err := br.ReadString('\n')
	if err != nil || !strings.Contains(status, "101") {
		t.Fatalf("ws upgrade failed: %q %v", status, err)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if line == "\r\n" {
			break
		}
	}
	return &testWSClient{conn: conn, br: br}
}

func (c *testWSClient) sendJSON(t *testing.T, v any) {
	t.Helper()
	payload, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var mask [4]byte
	rand.Read(mask[:])
	var hdr []byte
	hdr = append(hdr, 0x81)
	switch {
	case len(payload) < 126:
		hdr = append(hdr, 0x80|byte(len(payload)))
	default:
		hdr = append(hdr, 0x80|126, byte(len(payload)>>8), byte(len(payload)))
	}
	hdr = append(hdr, mask[:]...)
	masked := make([]byte, len(payload))
	for i := range payload {
		masked[i] = payload[i] ^ mask[i&3]
	}
	if _, err := c.conn.Write(append(hdr, masked...)); err != nil {
		t.Fatal(err)
	}
}

func (c *testWSClient) readJSON(t *testing.T) map[string]any {
	t.Helper()
	c.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var h [2]byte
	if _, err := io.ReadFull(c.br, h[:]); err != nil {
		t.Fatal(err)
	}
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
	var m map[string]any
	if err := json.Unmarshal(buf, &m); err != nil {
		t.Fatalf("bad ws json %q: %v", buf, err)
	}
	return m
}

func TestWebSocketStreamsAndPreservesID(t *testing.T) {
	llm, _ := fakeServer(t, []string{"Hello", " world."})
	gw := httptest.NewServer(newGateway(NewTranslator(llm.URL)).routes())
	defer gw.Close()

	ws := dialTestWS(t, gw.URL)
	defer ws.conn.Close()

	ws.sendJSON(t, map[string]any{"id": 7, "text": "안녕하세요", "to": "auto"})
	var got strings.Builder
	var sawDir, sawDone bool
	for {
		m := ws.readJSON(t)
		if int(m["id"].(float64)) != 7 {
			t.Fatalf("wrong id: %v", m)
		}
		if m["dir"] == "en" {
			sawDir = true
		}
		if s, ok := m["t"].(string); ok {
			got.WriteString(s)
		}
		if m["done"] == true {
			sawDone = true
			break
		}
	}
	if !sawDir || !sawDone || got.String() != "Hello world." {
		t.Fatalf("dir=%v done=%v text=%q", sawDir, sawDone, got.String())
	}
}

// Sending a new request on the same WebSocket must immediately cancel the
// previous upstream request in a single frame and stream the new answer.
func TestWebSocketNewRequestCancelsPreviousUpstream(t *testing.T) {
	firstCancelled := make(chan struct{})
	firstStarted := make(chan struct{})
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		if strings.Contains(string(body), "갈매") && !strings.Contains(string(body), "갈매기") {
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"sea"}}]}`+"\n\n")
			w.(http.Flusher).Flush()
			close(firstStarted)
			<-r.Context().Done()
			close(firstCancelled)
			return
		}
		fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"seagull (noun)"}}]}`+"\n\ndata: [DONE]\n\n")
	}))
	defer llm.Close()

	gw := httptest.NewServer(newGateway(NewTranslator(llm.URL)).routes())
	defer gw.Close()

	ws := dialTestWS(t, gw.URL)
	defer ws.conn.Close()

	// Start request 1 (partial word), wait until it is actively streaming.
	ws.sendJSON(t, map[string]any{"id": 1, "text": "갈매"})
	<-firstStarted

	// Send request 2 (completed word) on the SAME WebSocket without a separate cancel.
	ws.sendJSON(t, map[string]any{"id": 2, "text": "갈매기"})

	select {
	case <-firstCancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("first upstream request was not cancelled by second WS message")
	}

	var got strings.Builder
	for {
		m := ws.readJSON(t)
		if int(m["id"].(float64)) != 2 {
			continue
		}
		if s, ok := m["t"].(string); ok {
			got.WriteString(s)
		}
		if m["done"] == true {
			break
		}
	}
	if !strings.Contains(got.String(), "seagull") {
		t.Fatalf("expected seagull for id 2, got %q", got.String())
	}
}
