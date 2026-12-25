package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func TestDetectKorean(t *testing.T) {
	for text, want := range map[string]bool{
		"안녕하세요":                      true,
		"Hello there":                false,
		"GitHub Actions가 또 실패했어요":    true, // Korean with an English name
		"I ate 김치 yesterday at noon": false,
		"12345":                      false,
	} {
		if got := detectKorean(text); got != want {
			t.Errorf("detectKorean(%q) = %v", text, got)
		}
	}
}

func TestSplitChunks(t *testing.T) {
	if c := splitChunks("Short text. Two sentences.", 160, 700); len(c) != 1 {
		t.Errorf("short text split: %q", c)
	}
	long := strings.Repeat("This is a sentence that goes on for a while. ", 30) + "\n\nNew paragraph here. And e.g. 3.14 stays whole."
	cs := splitChunks(long, 60, 300)
	if len(cs) < 3 || len(cs[0].text) > 120 {
		t.Fatalf("chunks: %d, first %q", len(cs), cs[0].text)
	}
	var sb strings.Builder
	for _, c := range cs {
		sb.WriteString(c.text + c.sep)
		if len(c.text) > 300+60 {
			t.Errorf("chunk too long (%d)", len(c.text))
		}
	}
	if strings.Join(strings.Fields(sb.String()), " ") != strings.Join(strings.Fields(long), " ") {
		t.Errorf("chunks don't add up to the text")
	}
	if last := cs[len(cs)-1].text; !strings.Contains(last, "3.14") || !strings.Contains(last, "e.g. 3.14") {
		t.Errorf("abbreviation or number split: %q", last)
	}
	found := false
	for _, c := range cs {
		if strings.Contains(c.sep, "\n\n") {
			found = true
		}
	}
	if !found {
		t.Error("paragraph break lost")
	}
}

func TestJudge(t *testing.T) {
	src := "I'm swamped this week, so let's push the call to Monday."
	cases := []struct {
		out      string
		toKo     bool
		ok, sure bool
	}{
		{"이번 주", true, true, true},
		{"12% ", true, false, false},
		{"I'm swamped this", true, false, true}, // echo
		{"GitHub Act", true, false, false},      // not sure yet
		{"Today's", false, true, true},
		{"오늘", false, false, true},
	}
	for _, c := range cases {
		ok, sure := judge(c.out, src, map[bool]pair{true: {en, ko}, false: {ko, en}}[c.toKo])
		if ok != c.ok || sure != c.sure {
			t.Errorf("judge(%q, toKo=%v) = %v,%v want %v,%v", c.out, c.toKo, ok, sure, c.ok, c.sure)
		}
	}
}

// fakeServer streams the given responses, one per request, and records requests.
func fakeServer(t *testing.T, responses ...[]string) (*httptest.Server, *[]chatRequest) {
	var mu sync.Mutex
	var reqs []chatRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		var req chatRequest
		b, _ := io.ReadAll(r.Body)
		json.Unmarshal(b, &req)
		mu.Lock()
		i := len(reqs)
		reqs = append(reqs, req)
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		for _, piece := range responses[min(i, len(responses)-1)] {
			d, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]string{"content": piece}}}})
			fmt.Fprintf(w, "data: %s\n\n", d)
			w.(http.Flusher).Flush()
		}
		fmt.Fprint(w, "data: {\"choices\":[],\"timings\":{\"prompt_n\":7,\"predicted_n\":5}}\n\ndata: [DONE]\n\n")
	}))
	t.Cleanup(srv.Close)
	return srv, &reqs
}

func TestTranslateStreamsAndConstrains(t *testing.T) {
	srv, reqs := fakeServer(t, []string{"Korean: ", "이번 주는", " 바빠요."})
	tr := NewTranslator(srv.URL)
	var out bytes.Buffer
	st, err := tr.Translate(context.Background(), "I'm busy this week.", pair{en, ko}, &out)
	if err != nil {
		t.Fatal(err)
	}
	if out.String() != "이번 주는 바빠요." {
		t.Errorf("output %q (label should be dropped)", out.String())
	}
	r := (*reqs)[0]
	if r.Temperature != 0 || r.TopK != 1 || r.Grammar != koreanGrammar || r.Kwargs["enable_thinking"] != false {
		t.Errorf("request settings: %+v", r)
	}
	if len(r.Messages) != 2+2*len(examples) || !strings.HasPrefix(r.Messages[len(r.Messages)-1].Content.(string), "Translate from English to Korean:\n\nI'm busy") {
		t.Errorf("messages: %+v", r.Messages)
	}
	if st.PromptTok != 7 || st.Retries != 0 {
		t.Errorf("stats %+v", st)
	}
}

func TestTranslateRetriesAnEcho(t *testing.T) {
	src := "That joke went right over his head."
	srv, reqs := fakeServer(t, []string{"That joke went", " right over"}, []string{"\n그 농담을", " 못 알아들었어요."})
	tr := NewTranslator(srv.URL)
	var out bytes.Buffer
	st, err := tr.Translate(context.Background(), src, pair{en, ko}, &out)
	if err != nil {
		t.Fatal(err)
	}
	if out.String() != "그 농담을 못 알아들었어요." || st.Retries != 1 {
		t.Errorf("output %q, retries %d", out.String(), st.Retries)
	}
	// The retry must keep the settings and the messages of the first try, or the server's cached prefix is lost.
	if len(*reqs) != 2 || (*reqs)[1].Kwargs["enable_thinking"] != false || len((*reqs)[1].Messages) != len((*reqs)[0].Messages)+2 ||
		(*reqs)[1].Messages[len((*reqs)[0].Messages)-1] != (*reqs)[0].Messages[len((*reqs)[0].Messages)-1] {
		t.Errorf("retry request: %+v", *reqs)
	}
}

func TestTranslateLongTextInPieces(t *testing.T) {
	srv, reqs := fakeServer(t, []string{"First."}, []string{"Second."}, []string{"Third."})
	tr := NewTranslator(srv.URL)
	text := strings.Repeat("가", 200) + ". " + strings.Repeat("나", 300) + ".\n\n" + strings.Repeat("다", 300) + "."
	var out bytes.Buffer
	if _, err := tr.Translate(context.Background(), text, pair{ko, en}, &out); err != nil {
		t.Fatal(err)
	}
	if len(*reqs) < 2 {
		t.Fatalf("expected several requests, got %d", len(*reqs))
	}
	// Each request carries the earlier pieces and their translations, so the
	// server's cache covers everything but the new piece.
	last := (*reqs)[len(*reqs)-1].Messages
	if last[len(last)-2].Role != "assistant" || !strings.Contains(out.String(), "\n\n") {
		t.Errorf("context or paragraph break missing: %q", out.String())
	}
}

func TestIsFragment(t *testing.T) {
	for text, want := range map[string]bool{
		"bank":                     true,
		"눈":                        true,
		"in the long run":          false, // 4 words
		"run out of":               true,
		"수고하셨습니다":                  true,
		"밥 먹었어?":                   false, // a question: a sentence
		"회의 자료":                    true,
		"다음 주 회의 일정":               false,
		"Thank you.":               false,
		"line one\nline two":       false,
		"The meeting moved to 3pm": false,
		"":                         false,
	} {
		if got := isFragment(text); got != want {
			t.Errorf("isFragment(%q) = %v", text, got)
		}
	}
}

func TestLookupMode(t *testing.T) {
	srv, reqs := fakeServer(t, []string{"은행 — financial institution"})
	tr := NewTranslator(srv.URL)
	var out bytes.Buffer
	if _, err := tr.Translate(context.Background(), "bank", pair{en, ko}, &out); err != nil {
		t.Fatal(err)
	}
	msgs := (*reqs)[0].Messages
	if last := msgs[len(msgs)-1].Content.(string); !strings.HasPrefix(last, "Look up from English to Korean, notes in English:\n\nbank") {
		t.Errorf("fragment request: %q", last)
	}
	tr.Lookup = ModeTranslate
	tr.Translate(context.Background(), "bank", pair{en, ko}, &out)
	msgs = (*reqs)[1].Messages
	if last := msgs[len(msgs)-1].Content.(string); !strings.HasPrefix(last, "Translate from") {
		t.Errorf("-sentence request: %q", last)
	}
	// The prefix is the same in both modes, so switching does not lose the cache.
	if msgs[len(msgs)-2].Content != (*reqs)[0].Messages[len(msgs)-2].Content {
		t.Error("prefix differs between modes")
	}
}
