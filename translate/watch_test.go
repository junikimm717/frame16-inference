package main

import (
	"bufio"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestWatchFeed(t *testing.T) {
	llm, _ := fakeServer(t, []string{"cat"})
	g := newGateway(NewTranslator(llm.URL))
	gw := httptest.NewServer(g.routes())
	defer gw.Close()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go g.hub.serve(ln)
	post := func(path, body string) string {
		res, err := http.Post(gw.URL+path, "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return string(b)
	}
	waitFor := func(want bool) {
		t.Helper()
		for i := 0; g.hub.watched() != want; i++ {
			if i > 200 {
				t.Fatalf("watched never became %v", want)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}

	// Nobody listening: the page is not asked to report, and this is dropped.
	if out := post("/api/translate", `{"text":"이전"}`); strings.Contains(out, "watch") {
		t.Errorf("watch announced without a listener: %s", out)
	}
	c, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	waitFor(true)
	if out := post("/api/translate", `{"text":"고양이"}`); !strings.Contains(out, `"watch":true`) {
		t.Errorf("watch not announced: %s", out)
	}
	post("/api/report", `{"text":"고양이","keys":[[120,1]]}`)
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	sc := bufio.NewScanner(c)
	for _, want := range []string{"ask", "answer", "page"} {
		if !sc.Scan() {
			t.Fatalf("feed ended before %q: %v", want, sc.Err())
		}
		var e event
		if err := json.Unmarshal(sc.Bytes(), &e); err != nil || e["ev"] != want || e["text"] != "고양이" {
			t.Fatalf("want %s, got %s", want, sc.Text())
		}
		if want == "answer" && e["out"] != "cat" {
			t.Errorf("answer without its output: %s", sc.Text())
		}
	}
	c.Close()
	waitFor(false)
}

// A listener that never reads must not hold anything up.
func TestWatchSlowListener(t *testing.T) {
	h := hub{conns: map[chan []byte]struct{}{make(chan []byte, 1): {}}}
	done := make(chan struct{})
	go func() {
		for range 1000 {
			h.emit("x", event{})
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("emit blocked")
	}
}
