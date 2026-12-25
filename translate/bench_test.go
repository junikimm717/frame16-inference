package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBenchCollectorAndReport(t *testing.T) {
	log := filepath.Join(t.TempDir(), "bench.jsonl")
	t.Setenv("TL_BENCH_LOG", log)
	gw := httptest.NewServer(newGateway(NewTranslator("http://127.0.0.1:1")).routes())
	defer gw.Close()

	// Chrome's preflight from the Papago page.
	req, _ := http.NewRequest("OPTIONS", gw.URL+"/api/bench", nil)
	req.Header.Set("Origin", "https://papago.naver.com")
	req.Header.Set("Access-Control-Request-Private-Network", "true")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if res.Header.Get("Access-Control-Allow-Origin") != "https://papago.naver.com" || res.Header.Get("Access-Control-Allow-Private-Network") != "true" {
		t.Errorf("preflight headers: %v", res.Header)
	}
	// Other origins get no CORS grant.
	req.Header.Set("Origin", "https://evil.example")
	res, _ = http.DefaultClient.Do(req)
	if res.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Error("CORS granted to an unknown origin")
	}

	post := func(body string) int {
		res, err := http.Post(gw.URL+"/api/bench", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		return res.StatusCode
	}
	for _, b := range []string{
		`{"site":"papago","type":"load","fcp":800,"usable":1200}`,
		`{"site":"papago","type":"load","fcp":1000,"usable":1400}`,
		`{"site":"papago","type":"translate","keyToFirst":700,"keyToSettled":900}`,
		`{"site":"tl","type":"translate","keyToFirst":300,"keyToSettled":600}`,
	} {
		if c := post(b); c != 204 {
			t.Fatalf("post %s: %d", b, c)
		}
	}
	if c := post(`{"nope":1}`); c != 400 {
		t.Errorf("junk record accepted: %d", c)
	}
	data, _ := os.ReadFile(log)
	if n := strings.Count(string(data), "\n"); n != 4 {
		t.Errorf("%d lines logged", n)
	}
	var out bytes.Buffer
	if err := benchReport(log, &out); err != nil {
		t.Fatal(err)
	}
	r := out.String()
	for _, want := range []string{"load      papago  n=2", "fcp 900", "usable 1300", "translate papago  n=1", "keyToSettled 900", "translate tl      n=1"} {
		if !strings.Contains(r, want) {
			t.Errorf("report lacks %q:\n%s", want, r)
		}
	}
	// The userscript is served for one-click install.
	res, _ = http.Get(gw.URL + "/bench/probe.user.js")
	b := new(bytes.Buffer)
	b.ReadFrom(res.Body)
	if !strings.Contains(b.String(), "==UserScript==") {
		t.Error("userscript not served")
	}
}
