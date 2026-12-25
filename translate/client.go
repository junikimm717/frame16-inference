package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode"
)

type message struct {
	Role    string `json:"role"`
	Content any    `json:"content"` // a string, or []part for a message with an image
}

// part is one piece of a multimodal message (OpenAI format).
type part struct {
	Type     string    `json:"type"`
	Text     string    `json:"text,omitempty"`
	ImageURL *imageURL `json:"image_url,omitempty"`
}

type imageURL struct {
	URL string `json:"url"`
}

type chatRequest struct {
	Messages    []message      `json:"messages"`
	Stream      bool           `json:"stream"`
	MaxTokens   int            `json:"max_tokens"`
	Temperature float64        `json:"temperature"`
	TopK        int            `json:"top_k"`
	Grammar     string         `json:"grammar,omitempty"`
	Stop        []string       `json:"stop,omitempty"`
	Kwargs      map[string]any `json:"chat_template_kwargs"`
	CachePrompt bool           `json:"cache_prompt"`
	ProbeTail   int            `json:"probe_tail,omitempty"` // see Translator.OnFinished
}

// Stats describes one translation.
type Stats struct {
	FirstOutput time.Duration // until the first translated text was shown
	Total       time.Duration
	PromptTok   int // prompt tokens the server had to read (not cached)
	OutTok      int
	Retries     int // pieces redone after an echo
}

type Translator struct {
	BaseURL string
	HTTP    *http.Client
	Style   Style

	NoExamples bool // leave the worked examples out of the fixed prompt
	Lookup     Mode // fragments are looked up (all senses) by default
	MaxOut     int  // output token limit; 0: from the input length

	// OnFinished, if set, is told how likely the text is finished (0 to 1) just
	// before the first output: the model's probability that a line break or
	// sentence punctuation comes next. It costs nothing, the model reads past the
	// end of the text anyway. Needs our patched server (qwen4-fast:v4); others
	// ignore the request and it is never called.
	// word is the same for the last word or name alone ("michael stevens" is
	// complete, "michael stev" is not), -1 if the server does not say.
	OnFinished func(p, word float64)

	grammar string   // constrains the output of stream
	stop    []string // ends it
	tail    *tailLen
}

// Mode chooses between translating and looking up (listing the senses of a
// word or fragment).
type Mode string

const (
	ModeAuto      Mode = ""          // look up fragments, translate sentences
	ModeLookup    Mode = "lookup"    // always look up
	ModeTranslate Mode = "translate" // always translate
)

// lookup decides the mode for text.
func (t *Translator) lookup(text string) bool {
	switch t.Lookup {
	case ModeLookup:
		return true
	case ModeTranslate:
		return false
	}
	return isFragment(text)
}

func NewTranslator(base string) *Translator {
	tr := &http.Transport{
		Proxy:               nil, // local server: skip proxy lookups
		DialContext:         (&net.Dialer{Timeout: 2 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		DisableCompression:  true,
		MaxIdleConnsPerHost: 2,
		IdleConnTimeout:     5 * time.Minute,
	}
	return &Translator{BaseURL: strings.TrimRight(base, "/"), tail: &tailLen{}, HTTP: &http.Client{Transport: tr}}
}

// Translate translates text and writes the translation to w as it is generated.
func (t *Translator) Translate(ctx context.Context, text string, p pair, w io.Writer) (Stats, error) {
	start := time.Now()
	var st Stats
	msgs := pairMessages(p, t.NoExamples)
	shown := false
	chunks := splitChunks(text, 160, 1500)      // pieces must fit the server's 4096-token context
	if len(chunks) > 1 && t.OnFinished != nil { // a long paste
		tt := *t
		tt.OnFinished = nil
		t = &tt
	}
	lookup := t.lookup(text)
	for _, c := range chunks {
		req := request(p.from.name(), p.to.name(), t.Style, c.text, lookup)
		if lookup && p.from == ko {
			if w := meant(strings.TrimSpace(c.text)); w != "" { // a typo? see slip.go
				req = strings.Replace(req, ":\n\n", ` (typo of "`+w+`"?):`+"\n\n", 1)
			}
		}
		var out strings.Builder
		mark := func(s string) {
			if !shown && s != "" {
				shown = true
				st.FirstOutput = time.Since(start)
			}
			io.WriteString(w, s)
			out.WriteString(s)
		}
		pt, ot, retried, err := t.piece(ctx, append(msgs, message{Role: "user", Content: req}), c.text, p, lookup, mark)
		st.PromptTok += pt
		st.OutTok += ot
		if retried {
			st.Retries++
		}
		if err != nil {
			st.Total = time.Since(start)
			return st, err
		}
		if c.sep != "" {
			sep := c.sep
			if lookup {
				sep = "\n" // one sense per line
			} else if !strings.Contains(sep, "\n") {
				sep = " "
			}
			io.WriteString(w, sep)
		}
		// Each piece is a separate request on the same cached prefix: carrying the
		// earlier pieces as history would move the server's reusable checkpoint
		// (hybrid models like Qwen4 can only resume from a checkpoint) past the
		// end of the fixed prompt, and the next translation would read it all again.
	}
	st.Total = time.Since(start)
	return st, nil
}

var errEcho = errors.New("echo")

// piece translates one chunk. Grammars keep the model from copying the source;
// if its first words still do, it is stopped and told to translate in a
// follow-up turn. (The retry used to turn thinking on. That changes the start
// of the prompt, so the server dropped its cached prefix and the NEXT request
// took 2 s to read it again.)
func (t *Translator) piece(ctx context.Context, msgs []message, src string, p pair, lookup bool, emit func(string)) (promptTok, outTok int, retried bool, err error) {
	tt := *t
	tt.grammar = grammar(p.to, lookup, len([]rune(src)))
	if !lookup && isFragment(src) && !strings.ContainsAny(src, "()") {
		tt.stop = plainStops
	}
	g := &guard{src: src, p: p, emit: emit}
	promptTok, outTok, err = tt.stream(ctx, msgs, src, g.feed)
	if err == nil {
		g.flush()
		return promptTok, outTok, false, nil
	}
	if errors.Is(err, errDeclined) {
		return t.plain(ctx, msgs, src, p, lookup, promptTok, outTok, emit)
	}
	if !errors.Is(err, errEcho) {
		return promptTok, outTok, false, err
	}
	again := append(append([]message{}, msgs...), message{Role: "assistant", Content: src},
		message{Role: "user", Content: "That is the original text again. Translate it into " + p.to.name() + "."})
	tt.OnFinished = nil
	first := false
	p2, o2, err := tt.stream(ctx, again, src, func(s string) error {
		if !first {
			s = strings.TrimLeft(s, " \n")
			first = s != ""
		}
		emit(s)
		return nil
	})
	return promptTok + p2, outTok + o2, true, err
}

// plain is the second try after the model talked to the reader instead of
// translating: the plain request often works ("Meaning of li"), otherwise there is
// no answer at all. Usually the last word is still being typed.
func (t *Translator) plain(ctx context.Context, msgs []message, src string, p pair, lookup bool, pt, ot int, emit func(string)) (int, int, bool, error) {
	if !lookup {
		return pt, ot, true, nil
	}
	tt := *t
	tt.OnFinished = nil
	tt.grammar, tt.stop = grammar(p.to, false, 0), plainStops
	again := append(append([]message{}, msgs[:len(msgs)-1]...), message{Role: "user", Content: request(p.from.name(), p.to.name(), t.Style, src, false)})
	var out strings.Builder // shown only once it is all there: a few words
	g := &guard{src: src, p: p, emit: func(s string) { out.WriteString(s) }}
	p2, o2, err := tt.stream(ctx, again, src, g.feed)
	if err == nil {
		g.flush()
		if !declined(out.String(), src) {
			emit(out.String())
		}
	} else if errors.Is(err, errDeclined) || errors.Is(err, errEcho) {
		err = nil
	}
	return pt + p2, ot + o2, true, err
}

func (t *Translator) stream(ctx context.Context, msgs []message, src string, onText func(string) error) (promptTok, outTok int, err error) {
	body := chatRequest{
		Messages: msgs, Stream: true, Temperature: 0, TopK: 1, CachePrompt: true,
		MaxTokens: min(4*len([]rune(src))+256, 8192), Grammar: t.grammar, Stop: t.stop,
		Kwargs: map[string]any{"enable_thinking": false},
	}
	if t.MaxOut > 0 {
		body.MaxTokens = t.MaxOut
	}
	if t.OnFinished != nil {
		body.ProbeTail = t.tailTokens(ctx)
	}
	data, _ := json.Marshal(body)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel() // also stops the server's generation when we give up early
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.BaseURL+"/v1/chat/completions", bytes.NewReader(data))
	if err != nil {
		return 0, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := t.HTTP.Do(req)
	if err != nil {
		return 0, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return 0, 0, fmt.Errorf("server: %s: %s", resp.Status, strings.TrimSpace(string(b)))
	}
	br := bufio.NewReaderSize(resp.Body, 64<<10)
	for {
		line, rerr := br.ReadBytes('\n')
		if d, ok := bytes.CutPrefix(bytes.TrimSpace(line), []byte("data:")); ok {
			d = bytes.TrimSpace(d)
			if string(d) == "[DONE]" {
				return promptTok, outTok, nil
			}
			var ev struct {
				Choices []struct {
					Delta struct {
						Content string `json:"content"`
					} `json:"delta"`
				} `json:"choices"`
				Timings *struct {
					PromptN    int `json:"prompt_n"`
					PredictedN int `json:"predicted_n"`
				} `json:"timings"`
				Probe *float64 `json:"probe"`
				Word  *float64 `json:"probe_word"`
				Error *struct {
					Message string `json:"message"`
				} `json:"error"`
			}
			if json.Unmarshal(d, &ev) == nil {
				if ev.Error != nil {
					return promptTok, outTok, fmt.Errorf("server: %s", ev.Error.Message)
				}
				if ev.Timings != nil {
					promptTok, outTok = ev.Timings.PromptN, ev.Timings.PredictedN
				}
				if ev.Probe != nil && t.OnFinished != nil {
					word := -1.0
					if ev.Word != nil {
						word = *ev.Word
					}
					t.OnFinished(*ev.Probe, word)
				}
				for _, c := range ev.Choices {
					if c.Delta.Content != "" {
						if err := onText(c.Delta.Content); err != nil {
							return promptTok, outTok, err
						}
					}
				}
			}
		}
		if rerr != nil {
			if rerr == io.EOF {
				return promptTok, outTok, nil
			}
			return promptTok, outTok, rerr
		}
	}
}

// guard holds back the start of a translation until it is clear that the
// model is translating, not echoing the source or prefixing a label.
type guard struct {
	src     string
	p       pair
	emit    func(string)
	buf     strings.Builder
	decided bool
}

var labels = []string{"Korean:", "English:", "Spanish:", "Español:", "Inglés:", "Coreano:", "Traducción:", "Translation:", "한국어:", "영어:", "번역:", "**Korean:**", "**English:**"}

func (g *guard) feed(s string) error {
	if g.decided {
		g.emit(s)
		return nil
	}
	g.buf.WriteString(s)
	text := strings.TrimLeft(g.buf.String(), " \n")
	for _, l := range labels {
		if strings.HasPrefix(text, l) {
			text = strings.TrimLeft(text[len(l):], " \n")
		}
	}
	switch declines(text, g.src) {
	case yes:
		return errDeclined
	case maybe:
		return nil
	}
	ok, sure := judge(text, g.src, g.p)
	if !sure {
		return nil
	}
	if !ok {
		return errEcho
	}
	g.decided = true
	g.emit(text)
	return nil
}

// flush emits what is still held back when the response ends early (a very
// short translation).
func (g *guard) flush() {
	if !g.decided {
		text := strings.TrimLeft(g.buf.String(), " \n")
		for _, l := range labels {
			if strings.HasPrefix(text, l) {
				text = strings.TrimLeft(text[len(l):], " \n")
			}
		}
		g.emit(text)
	}
}

// judge looks at the start of a translation. sure is false while it cannot
// tell yet. Into Korean, the first Hangul letter settles it; a dozen letters
// of something else (the English source, usually) mean the model is echoing.
// Otherwise a Latin letter settles it and Hangul means an echo; between English
// and Spanish, only once it differs from the source.
func judge(out, src string, p pair) (ok, sure bool) {
	if n := min(len(out), len(src)); n >= 12 && out[:n] == src[:n] {
		return false, true // copying the source verbatim
	}
	if p.from != ko && p.to != ko && strings.HasPrefix(src, out) {
		return false, false
	}
	letters := 0
	for _, r := range out {
		switch {
		case isHangul(r):
			return p.to == ko, true
		case !isHan(r) && unicode.IsLetter(r):
			if p.to != ko {
				return true, true
			}
			letters++
			if letters >= 12 {
				return false, true
			}
		}
	}
	return false, false
}

// tailLen remembers how many tokens the chat template puts after the text.
type tailLen struct {
	mu sync.Mutex
	n  int
}

// tailTokens returns that number, 0 if the server does not say.
func (t *Translator) tailTokens(ctx context.Context) int {
	if t.tail == nil {
		return 0
	}
	t.tail.mu.Lock()
	defer t.tail.mu.Unlock()
	if t.tail.n > 0 {
		return t.tail.n
	}
	const marker = "\x01TLTEXT\x01"
	var out struct {
		Prompt string `json:"prompt"`
	}
	if t.post(ctx, "/apply-template", map[string]any{"messages": []message{{Role: "user", Content: marker}},
		"chat_template_kwargs": map[string]any{"enable_thinking": false}}, &out) != nil {
		return 0
	}
	_, after, found := strings.Cut(out.Prompt, marker)
	if !found {
		return 0
	}
	var tok struct {
		Tokens []int `json:"tokens"`
	}
	if t.post(ctx, "/tokenize", map[string]any{"content": after, "parse_special": true}, &tok) != nil {
		return 0
	}
	t.tail.n = len(tok.Tokens)
	return t.tail.n
}

// post sends a JSON request to the server and decodes the reply into out
// (if not nil).
func (t *Translator) post(ctx context.Context, path string, body, out any) error {
	data, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.BaseURL+path, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := t.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("%s: %s: %s", path, resp.Status, strings.TrimSpace(string(b)))
	}
	if out == nil {
		_, err = io.Copy(io.Discard, resp.Body)
		return err
	}
	return json.NewDecoder(resp.Body).Decode(out)
}
