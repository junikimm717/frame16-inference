package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// a 1×1 PNG
var tinyPNG = []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc\xf8\x0f\x00\x00\x01\x01\x00\x05\x18\xd8N\x00\x00\x00\x00IEND\xaeB`\x82")

func TestImageTranslation(t *testing.T) {
	var got []map[string]any
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		json.NewDecoder(r.Body).Decode(&req)
		got = append(got, req)
		w.Header().Set("Content-Type", "text/event-stream")
		out := "출구" // first the text is read, then translated
		if len(got) > 1 {
			out = "Exit"
		}
		io.WriteString(w, `data: {"choices":[{"delta":{"content":"`+out+`"}}]}`+"\n\ndata: [DONE]\n\n")
	}))
	defer llm.Close()
	gw := httptest.NewServer(newGateway(NewTranslator(llm.URL)).routes())
	defer gw.Close()
	url, err := bytesDataURL(tinyPNG)
	if err != nil || !strings.HasPrefix(url, "data:image/png;base64,") {
		t.Fatalf("data url %q %v", url, err)
	}
	for _, to := range []string{"", "auto"} { // the page sends "auto"
		got = nil
		body, _ := json.Marshal(map[string]string{"image": url, "to": to})
		res, err := http.Post(gw.URL+"/api/translate", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(res.Body)
		res.Body.Close()
		for _, want := range []string{`"src":"출구"`, `"dir":"en"`, `"t":"Exit"`, `"done":true`} {
			if !strings.Contains(string(raw), want) {
				t.Errorf("to=%q: reply lacks %s:\n%s", to, want, raw)
			}
		}
		if len(got) != 2 {
			t.Fatalf("%d model requests, want 2", len(got))
		}
		msgs := got[0]["messages"].([]any)
		last := msgs[len(msgs)-1].(map[string]any)["content"].([]any)
		if len(last) != 2 || last[1].(map[string]any)["image_url"].(map[string]any)["url"] != url {
			t.Errorf("image part missing: %v", last)
		}
		msgs = got[1]["messages"].([]any)
		if c := msgs[len(msgs)-1].(map[string]any)["content"].(string); !strings.HasSuffix(c, "from Korean to English, notes in Korean:\n\n출구") {
			t.Errorf("translation request: %q", c)
		}
	}
	res, _ := http.Post(gw.URL+"/api/translate", "application/json", strings.NewReader(`{"image":"javascript:alert(1)"}`))
	if res.StatusCode != 400 {
		t.Errorf("bad image accepted: %d", res.StatusCode)
	}
	if _, err := bytesDataURL([]byte("hello")); err == nil {
		t.Error("text accepted as an image")
	}
}
