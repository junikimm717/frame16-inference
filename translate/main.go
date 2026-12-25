// tl translates between Korean, English and Spanish with the local llama.cpp server,
// as fast as it can show the first words.
//
//	tl 오늘 회의는 3시로 미뤄졌어요        translate the arguments (direction is detected)
//	echo "some text" | tl                 translate stdin
//	tl -c                                 translate the clipboard;  -y copies the result
//	tl                                    interactive: type or paste, Enter to translate
//	tl serve [-open]                      web page at http://127.0.0.1:8090
//	tl bench [log]                        medians from the latency probe (bench/probe.user.js)
package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"time"
)

func main() { os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr)) }

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) > 0 && args[0] == "serve" {
		return serve(args[1:], stderr)
	}
	if len(args) > 0 && args[0] == "watch" {
		return watch(args[1:], stdout, stderr)
	}
	if len(args) > 0 && args[0] == "bench" {
		path := benchLog()
		if len(args) > 1 {
			path = args[1]
		}
		if err := benchReport(path, stdout); err != nil {
			fmt.Fprintf(stderr, "tl bench: %v\n", err)
			return 1
		}
		return 0
	}
	fs := flag.NewFlagSet("tl", flag.ContinueOnError)
	fs.SetOutput(stderr)
	toKo := fs.Bool("k", false, "translate into Korean (default: detected)")
	toEn := fs.Bool("e", false, "translate into English (default: detected)")
	toEs := fs.Bool("s", false, "translate into Spanish")
	fromFlag := fs.String("from", "", "language of the text: ko, en or es (default: detected; Spanish only when clear)")
	casual := fs.Bool("casual", false, "Korean output in casual 반말")
	polite := fs.Bool("polite", false, "Korean output in polite 해요체")
	formal := fs.Bool("formal", false, "Korean output in formal 합니다체")
	clip := fs.Bool("c", false, "translate the clipboard (text, or the text in an image)")
	img := fs.String("i", "", "translate the text in this image file (- for stdin)")
	yank := fs.Bool("y", false, "copy the translation to the clipboard")
	verbose := fs.Bool("v", false, "show timing")
	lookup := fs.Bool("lookup", false, "list the senses of the text (default for a word or short fragment)")
	sentence := fs.Bool("sentence", false, "always translate, even a single word")
	url := fs.String("url", envOr("TL_URL", "http://127.0.0.1:8081"), "llama.cpp server (env TL_URL)")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "usage: tl [flags] [text...]   (no text: stdin, or interactive on a terminal)")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return 2
	}
	t := NewTranslator(*url)
	t.NoExamples = os.Getenv("TL_NO_EXAMPLES") == "1"
	if *lookup {
		t.Lookup = ModeLookup
	} else if *sentence {
		t.Lookup = ModeTranslate
	}
	switch {
	case *casual:
		t.Style = StyleCasual
	case *formal:
		t.Style = StyleFormal
	case *polite:
		t.Style = StylePolite
	}
	from, err := parseLang(*fromFlag)
	if err != nil {
		fmt.Fprintf(stderr, "tl: %v\n", err)
		return 2
	}
	var to lang
	switch {
	case *toKo:
		to = ko
	case *toEn:
		to = en
	case *toEs:
		to = es
	}
	dir := func(text string) pair { return direction(text, from, to) }
	o := &out{t: t, stdout: stdout, stderr: stderr, verbose: *verbose, yank: *yank}

	var text string
	image := ""
	if *img != "" {
		u, err := imageDataURL(*img)
		if err != nil {
			fmt.Fprintf(stderr, "tl: %v\n", err)
			return 1
		}
		image = u
	} else if *clip {
		if types, err := exec.Command("wl-paste", "--list-types").Output(); err == nil && strings.Contains(string(types), "image/") {
			data, err := exec.Command("wl-paste", "--type", "image/png").Output()
			if err == nil {
				image, err = bytesDataURL(data)
			}
			if err != nil {
				fmt.Fprintf(stderr, "tl: could not read the image on the clipboard: %v\n", err)
				return 1
			}
		}
	}
	if image != "" {
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		defer stop()
		st, err := t.TranslateImage(ctx, image, from, to, func(text string, _ pair) {
			fmt.Fprintf(stderr, "\x1b[2m%s\x1b[0m\n", text) // what was read
		}, stdout)
		fmt.Fprintln(stdout)
		if err != nil {
			fmt.Fprintf(stderr, "tl: %v\n", err)
			return 1
		}
		if *verbose {
			fmt.Fprintf(stderr, "\x1b[2m[first words %s · done %s · read %d tok · wrote %d tok]\x1b[0m\n",
				st.FirstOutput.Round(time.Millisecond), st.Total.Round(time.Millisecond), st.PromptTok, st.OutTok)
		}
		return 0
	}
	switch {
	case fs.NArg() > 0:
		text = strings.Join(fs.Args(), " ")
	case *clip:
		b, err := exec.Command("wl-paste", "--no-newline").Output()
		if err != nil {
			fmt.Fprintf(stderr, "tl: could not read the clipboard: %v\n", err)
			return 1
		}
		text = string(b)
	case isTerminal(stdin):
		return interactive(o, stdin, dir)
	default:
		b, err := io.ReadAll(stdin)
		if err != nil {
			fmt.Fprintf(stderr, "tl: %v\n", err)
			return 1
		}
		text = string(b)
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return 0
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := o.translate(ctx, text, dir(text)); err != nil {
		return 1
	}
	return 0
}

type out struct {
	t       *Translator
	stdout  io.Writer
	stderr  io.Writer
	verbose bool
	yank    bool
}

func (o *out) translate(ctx context.Context, text string, p pair) error {
	var res strings.Builder
	st, err := o.t.Translate(ctx, text, p, io.MultiWriter(o.stdout, &res))
	fmt.Fprintln(o.stdout)
	if err != nil {
		if ctx.Err() == nil {
			fmt.Fprintf(o.stderr, "tl: %v\n", err)
			if strings.Contains(err.Error(), "connection refused") {
				fmt.Fprintln(o.stderr, "tl: is the translation server running?  translate/gemma-serve.sh")
			}
		}
		return err
	}
	if o.yank {
		cmd := exec.Command("wl-copy")
		cmd.Stdin = strings.NewReader(strings.TrimSpace(res.String()))
		if err := cmd.Run(); err != nil {
			fmt.Fprintf(o.stderr, "tl: could not copy: %v\n", err)
		}
	}
	if o.verbose {
		retry := ""
		if st.Retries > 0 {
			retry = fmt.Sprintf(" · %d redone", st.Retries)
		}
		fmt.Fprintf(o.stderr, "\x1b[2m[first words %s · done %s · read %d tok · wrote %d tok%s]\x1b[0m\n",
			st.FirstOutput.Round(time.Millisecond), st.Total.Round(time.Millisecond), st.PromptTok, st.OutTok, retry)
	}
	return nil
}

// interactive reads text from the terminal and translates each entry.
// A paste of several lines arrives at once and is translated as one text.
func interactive(o *out, stdin io.Reader, dir func(string) pair) int {
	fmt.Fprintln(o.stderr, "\x1b[2mtype or paste Korean, English or Spanish, Enter to translate · Ctrl-C stops a translation · Ctrl-D quits\x1b[0m")
	go o.t.Warm() // read the cached prefix while the user types
	lines := make(chan string)
	go func() {
		br := bufio.NewReader(stdin)
		for {
			s, err := br.ReadString('\n')
			if s != "" || err == nil {
				lines <- strings.TrimRight(s, "\r\n")
			}
			if err != nil {
				close(lines)
				return
			}
		}
	}()
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt)
	defer signal.Stop(sig)
	for {
		fmt.Fprint(o.stderr, "\x1b[1;34m› \x1b[0m")
		var text []string
		select {
		case l, ok := <-lines:
			if !ok {
				fmt.Fprintln(o.stderr)
				return 0
			}
			text = append(text, l)
		case <-sig:
			fmt.Fprintln(o.stderr)
			return 0
		}
		// more lines within a moment are part of the same paste
	more:
		for {
			select {
			case l, ok := <-lines:
				if !ok {
					break more
				}
				text = append(text, l)
			case <-time.After(30 * time.Millisecond):
				break more
			}
		}
		s := strings.TrimSpace(strings.Join(text, "\n"))
		if s == "" {
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			select {
			case <-sig:
				cancel()
			case <-done:
			}
		}()
		o.translate(ctx, s, dir(s))
		close(done)
		cancel()
	}
}

// Warm makes the server read the fixed prompt prefix into its cache, so the
// first real request only has to read the new text.
func (t *Translator) Warm() {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	msgs := append(baseMessages(t.NoExamples), message{Role: "user", Content: request("English", "Korean", StyleAuto, "Hi", false)})
	tt := *t
	tt.grammar = koreanGrammar
	tt.stream(ctx, msgs, "Hi", func(string) error { return errors.New("enough") })
}

func isTerminal(r io.Reader) bool {
	f, ok := r.(*os.File)
	if !ok {
		return false
	}
	st, err := f.Stat()
	return err == nil && st.Mode()&os.ModeCharDevice != 0
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
