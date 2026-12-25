package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// job is a validated translation request.
type job struct {
	text     string
	p        pair
	t        Translator
	image    string // data: URL of a pasted image (text may then be empty)
	from, to lang   // what the user chose, "" = auto
}

// parseJob reads and checks a translation request body.
func (g *gateway) parseJob(r *http.Request) (job, error) {
	var req apiRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(&req); err != nil {
		return job{}, fmt.Errorf("bad request: %v", err)
	}
	// Read the body to its end: only then does net/http watch the connection
	// and cancel r.Context() when the page aborts the request.
	io.Copy(io.Discard, io.LimitReader(r.Body, 16<<20))
	return g.validateJob(req)
}

func (g *gateway) validateJob(req apiRequest) (job, error) {
	j := job{text: strings.TrimSpace(req.Text), t: *g.t, image: req.Image}
	var err error
	if j.from, err = parseLang(req.From); err != nil {
		return j, err
	}
	if j.to, err = parseLang(req.To); err != nil {
		return j, err
	}
	if j.image != "" && !strings.HasPrefix(j.image, "data:image/") {
		return j, fmt.Errorf("image must be a data:image/ URL")
	}
	if j.text == "" && j.image == "" {
		return j, fmt.Errorf("empty text")
	}
	j.p = direction(j.text, j.from, j.to)
	j.t.Style, j.t.Lookup = Style(req.Style), Mode(req.Mode)
	switch j.t.Lookup {
	case ModeAuto, ModeLookup, ModeTranslate:
	default:
		return j, fmt.Errorf("unknown mode")
	}
	switch j.t.Style {
	case StyleAuto, StylePolite, StyleCasual, StyleFormal:
	default:
		return j, fmt.Errorf("unknown style")
	}
	return j, nil
}
