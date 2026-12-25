package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestParseSenses(t *testing.T) {
	const text = "so annoying (phrase, slang) — 킹 + 열받네, (장난) 말\n키보드 (noun)\nplain"
	want := []sense{{"so annoying", "phrase", "slang", "킹 + 열받네, (장난) 말"}, {"키보드", "noun", "", ""}, {"plain", "", "", ""}}
	if got := parseSenses(text); !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v", got)
	}
	// Wherever the stream stops, every field shown is the start of the final one: nothing flickers.
	for i := range text {
		for k, s := range parseSenses(text[:i]) {
			w := want[k]
			if !strings.HasPrefix(w.Word, s.Word) || !strings.HasPrefix(w.Note, s.Note) ||
				s.Class != "" && s.Class != w.Class || s.Register != "" && s.Register != w.Register {
				t.Errorf("after %q: %+v", text[:i], s)
			}
		}
	}
}

// The examples teach the form the grammar enforces.
func TestLookupExamplesHaveTheForm(t *testing.T) {
	for _, e := range append(append([]example{}, examples...), spanishExamples...) {
		if !e.lookup {
			continue
		}
		for _, s := range parseSenses(e.out) {
			if s.Word == "" || s.Class == "" {
				t.Errorf("%s: %+v", e.src, s)
			}
		}
	}
}

func TestGatewaySendsSenses(t *testing.T) {
	llm, _ := fakeServer(t, []string{"so annoy", "ing (phrase, ", "slang) — 킹"})
	defer llm.Close()
	gw := httptest.NewServer(newGateway(NewTranslator(llm.URL)).routes())
	defer gw.Close()
	for text, want := range map[string]bool{"킹받네": true, "오늘 회의는 3시로 미뤄졌습니다.": false} {
		res, err := http.Post(gw.URL+"/api/translate", "application/json", strings.NewReader(`{"text":"`+text+`"}`))
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(res.Body)
		if got := strings.Contains(string(b), `"senses":[{"word":"so annoying","class":"phrase","register":"slang","note":"킹"}]`); got != want {
			t.Errorf("%s: senses sent: %v\n%s", text, got, b)
		}
	}
}

// Every label the grammar allows has a Korean and a Spanish name on the page.
func TestPageNamesEveryLabel(t *testing.T) {
	for _, rule := range []string{"class ::= ", "register ::= "} {
		_, line, _ := strings.Cut(lookupGrammar, "\n"+rule)
		line, _, _ = strings.Cut(line, "\n")
		for _, l := range strings.Split(line, " | ") {
			if l = strings.Trim(l, `"`); strings.Count(string(indexHTML), l+": '") < 2 {
				t.Errorf("no Korean or Spanish name for %q", l)
			}
		}
	}
}

func TestWordInTranslateModeIsPlain(t *testing.T) {
	llm, reqs := fakeServer(t, []string{"은행"})
	tr := NewTranslator(llm.URL)
	tr.Lookup = ModeTranslate
	if _, err := tr.Translate(t.Context(), "bank", pair{en, ko}, io.Discard); err != nil {
		t.Fatal(err)
	}
	if len((*reqs)[0].Stop) == 0 {
		t.Error("a single word in translate mode could still get lookup labels")
	}
}
