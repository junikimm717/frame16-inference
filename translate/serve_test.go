package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestGatewayStreamsNDJSON(t *testing.T) {
	llm, reqs := fakeServer(t, []string{"Hello", " there."})
	gw := httptest.NewServer(newGateway(NewTranslator(llm.URL)).routes())
	defer gw.Close()
	res, err := http.Post(gw.URL+"/api/translate", "application/json", strings.NewReader(`{"text":"안녕하세요","to":"auto","style":""}`))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if ct := res.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/x-ndjson") {
		t.Errorf("content type %q", ct)
	}
	var lines []map[string]any
	sc := bufio.NewScanner(res.Body)
	for sc.Scan() {
		var m map[string]any
		if err := json.Unmarshal(sc.Bytes(), &m); err != nil {
			t.Fatalf("bad line %q", sc.Text())
		}
		lines = append(lines, m)
	}
	if len(lines) < 3 || lines[0]["dir"] != "en" || lines[len(lines)-1]["done"] != true {
		t.Fatalf("lines: %v", lines)
	}
	var text strings.Builder
	for _, l := range lines {
		if s, ok := l["t"].(string); ok {
			text.WriteString(s)
		}
	}
	if text.String() != "Hello there." {
		t.Errorf("text %q", text.String())
	}
	if (*reqs)[0].Grammar != grammar(en, true, 0) { // 안녕하세요 is looked up
		t.Error("English output should be constrained to start in Latin letters")
	}
}

func TestGatewayOptionsAndErrors(t *testing.T) {
	llm, reqs := fakeServer(t, []string{"안녕"})
	gw := httptest.NewServer(newGateway(NewTranslator(llm.URL)).routes())
	defer gw.Close()
	post := func(body string) (*http.Response, string) {
		res, err := http.Post(gw.URL+"/api/translate", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var sb strings.Builder
		sc := bufio.NewScanner(res.Body)
		for sc.Scan() {
			sb.WriteString(sc.Text() + "\n")
		}
		return res, sb.String()
	}
	if _, body := post(`{"text":"hi","to":"ko","style":"casual"}`); !strings.Contains(body, `"dir":"ko"`) {
		t.Errorf("forced direction: %s", body)
	}
	if last := (*reqs)[len(*reqs)-1].Messages; !strings.Contains(last[len(last)-1].Content.(string), "(casual 반말)") {
		t.Errorf("style not applied: %v", last[len(last)-1].Content)
	}
	if res, _ := post(`{"text":"   "}`); res.StatusCode != 400 {
		t.Errorf("empty text: %d", res.StatusCode)
	}
	if res, _ := post(`{"text":"hi","style":"rude"}`); res.StatusCode != 400 {
		t.Errorf("bad style: %d", res.StatusCode)
	}
	res, err := http.Get(gw.URL + "/")
	if err != nil || res.StatusCode != 200 || res.Header.Get("ETag") == "" {
		t.Fatalf("index: %v %v", err, res)
	}
	req, _ := http.NewRequest("GET", gw.URL+"/", nil)
	req.Header.Set("If-None-Match", res.Header.Get("ETag"))
	if r2, _ := http.DefaultClient.Do(req); r2.StatusCode != 304 {
		t.Errorf("revalidation: %d", r2.StatusCode)
	}
}

// Aborting the page's request must cancel the request to llama.cpp, so the
// next translation does not wait behind it.
func TestGatewayAbortCancelsUpstream(t *testing.T) {
	cancelled := make(chan struct{})
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body) // so net/http notices the disconnect, as llama.cpp does
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"Hel"}}]}`+"\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(cancelled)
	}))
	defer llm.Close()
	gw := httptest.NewServer(newGateway(NewTranslator(llm.URL)).routes())
	defer gw.Close()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "POST", gw.URL+"/api/translate", strings.NewReader(`{"text":"안녕하세요"}`))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(res.Body)
	br.ReadString('\n') // {"dir":...}
	br.ReadString('\n') // {"t":"Hel"}: the upstream request is running
	cancel()
	select {
	case <-cancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream request was not cancelled")
	}
}

// The server's estimate of whether the text is finished is asked for and
// passed on before the first words.
func TestGatewayPassesOnFinished(t *testing.T) {
	var tail int
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/apply-template":
			fmt.Fprint(w, `{"prompt":"<user>\u0001TLTEXT\u0001<end><model>"}`)
		case "/tokenize":
			fmt.Fprint(w, `{"tokens":[1,2,3]}`)
		default:
			var req chatRequest
			json.NewDecoder(r.Body).Decode(&req)
			tail = req.ProbeTail
			fmt.Fprint(w, `data: {"probe":0.97,"probe_word":0.99,"choices":[{"delta":{"content":"cherry"}}]}`+"\n\ndata: [DONE]\n\n")
		}
	}))
	defer llm.Close()
	gw := httptest.NewServer(newGateway(NewTranslator(llm.URL)).routes())
	defer gw.Close()
	res, err := http.Post(gw.URL+"/api/translate", "application/json", strings.NewReader(`{"text":"버찌"}`))
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	fin, word := strings.Index(string(b), `{"fin":0.97,"word":0.99}`), strings.Index(string(b), "cherry")
	if tail != 3 || fin < 0 || word < fin {
		t.Errorf("probe_tail %d, answer %s", tail, b)
	}
}

// Parts of the page that once disappeared unnoticed in a rewrite.
func TestPageHasItsParts(t *testing.T) {
	for _, want := range []string{"addEventListener('paste'", "addEventListener('drop'", "sendImage(", "id=\"swap\"", "localStorage", "/api/report", "id=\"senses\"", "showSenses("} {
		if !strings.Contains(string(indexHTML), want) {
			t.Errorf("the page lost %q", want)
		}
	}
}
