package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

// readRequest asks for the text in a pasted image. Reading and translating are
// separate steps: the model reads even small subtitles correctly, but when it
// does both at once it gets words wrong that it translates well as plain text.
const readRequest = "Transcribe the text in this image exactly as written, in its original language. Keep line breaks. Do not translate. Output only the text; ignore player controls, timestamps, episode titles and buttons. If there is no text, output nothing."

var errNoText = errors.New("no text found in the image")

// ReadImage returns the text in an image (a data: URL).
func (t *Translator) ReadImage(ctx context.Context, dataURL string) (string, error) {
	// the usual prefix comes first, so the translation that follows still finds it cached
	msgs := append(baseMessages(t.NoExamples), message{Role: "user", Content: []part{
		{Type: "text", Text: readRequest},
		{Type: "image_url", ImageURL: &imageURL{URL: dataURL}},
	}})
	tt := *t
	tt.MaxOut = 1024
	var sb strings.Builder
	_, _, err := tt.stream(ctx, msgs, "", func(s string) error { sb.WriteString(s); return nil })
	if err != nil {
		if strings.Contains(err.Error(), "image input is not supported") || strings.Contains(err.Error(), "mmproj") {
			err = fmt.Errorf("the translation server was started without its image reader (VISION=1 translate/gemma-serve.sh): %w", err)
		}
		return "", err
	}
	text := strings.TrimSpace(sb.String())
	if text == "" {
		return "", errNoText
	}
	return text, nil
}

// TranslateImage reads the text in an image, hands it to onText together with
// the direction it will be translated in, and streams the translation to w. from and to are what the user chose ("" = auto).
func (t *Translator) TranslateImage(ctx context.Context, dataURL string, from, to lang, onText func(text string, p pair), w io.Writer) (Stats, error) {
	start := time.Now()
	text, err := t.ReadImage(ctx, dataURL)
	if err != nil {
		return Stats{Total: time.Since(start)}, err
	}
	p := direction(text, from, to)
	onText(text, p)
	read := time.Since(start)
	st, err := t.Translate(ctx, text, p, w)
	st.FirstOutput += read
	st.Total += read
	return st, err
}

// imageDataURL reads an image file (or "-" for stdin) as a data: URL.
func imageDataURL(path string) (string, error) {
	var data []byte
	var err error
	if path == "-" {
		data, err = io.ReadAll(os.Stdin)
	} else {
		data, err = os.ReadFile(path)
	}
	if err != nil {
		return "", err
	}
	return bytesDataURL(data)
}

func bytesDataURL(data []byte) (string, error) {
	mime := http.DetectContentType(data)
	if !strings.HasPrefix(mime, "image/") {
		return "", fmt.Errorf("not an image (%s)", mime)
	}
	return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}
