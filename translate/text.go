package main

import (
	"strings"
	"unicode"
)

func isHangul(r rune) bool {
	return r >= 0xac00 && r <= 0xd7a3 || r >= 0x1100 && r <= 0x11ff || r >= 0x3130 && r <= 0x318f
}

func isHan(r rune) bool {
	return r >= 0x3400 && r <= 0x4dbf || r >= 0x4e00 && r <= 0x9fff || r >= 0xf900 && r <= 0xfaff
}

// detectKorean reports whether text is Korean: Hangul makes up at least a
// fifth of its letters (Korean text often has English words and code in it).
func detectKorean(text string) bool { return hangulShare(text) >= 0.2 }

func hangulShare(text string) float64 {
	hangul, letters := 0, 0
	for _, r := range text {
		switch {
		case isHangul(r):
			hangul++
			letters++
		case unicode.IsLetter(r):
			letters++
		}
	}
	if letters == 0 {
		return 0
	}
	return float64(hangul) / float64(letters)
}

// chunk is a piece of the input translated by one request, and the
// separator that followed it in the source.
type chunk struct{ text, sep string }

// splitChunks cuts long text into pieces so that the first one can be
// translated (and shown) without first reading the whole input: the first
// piece is the first sentence, later ones are paragraphs or groups of
// sentences up to about max bytes. Short text stays one piece.
func splitChunks(text string, first, max int) []chunk {
	if len(text) <= first*2 {
		return []chunk{{text: text}}
	}
	var units []chunk // sentences, each with the whitespace after it
	for _, para := range splitKeep(text, "\n") {
		for _, s := range sentences(para.text) {
			units = append(units, s)
		}
		if len(units) > 0 {
			units[len(units)-1].sep += para.sep
		}
	}
	var out []chunk
	var cur strings.Builder
	limit := first
	for i, u := range units {
		cur.WriteString(u.text)
		last := i == len(units)-1
		breakHere := strings.Contains(u.sep, "\n") || cur.Len() >= limit
		if !last && cur.Len()+len(units[i+1].text) > max {
			breakHere = true
		}
		if breakHere || last {
			if cur.Len() == 0 { // only whitespace so far
				if n := len(out); n > 0 {
					out[n-1].sep += u.sep
				}
				continue
			}
			out = append(out, chunk{text: cur.String(), sep: u.sep})
			cur.Reset()
			limit = max
		} else {
			cur.WriteString(u.sep)
		}
	}
	return out
}

// splitKeep splits on sep, keeping runs of sep (and surrounding blanks) as
// each piece's separator.
func splitKeep(text, sep string) []chunk {
	var out []chunk
	for len(text) > 0 {
		i := strings.Index(text, sep)
		if i < 0 {
			out = append(out, chunk{text: text})
			break
		}
		j := i
		for j < len(text) && (text[j] == '\n' || text[j] == ' ' || text[j] == '\t' || text[j] == '\r') {
			j++
		}
		out = append(out, chunk{text: strings.TrimRight(text[:i], " \t\r"), sep: text[i:j]})
		text = text[j:]
	}
	return out
}

// sentences splits a paragraph after . ? ! … (and their full-width forms)
// followed by a space, keeping the space as the separator.
func sentences(p string) []chunk {
	var out []chunk
	start := 0
	rs := []rune(p)
	for i := 0; i < len(rs); i++ {
		switch rs[i] {
		case '.', '?', '!', '…', '。', '？', '！':
		default:
			continue
		}
		j := i + 1
		for j < len(rs) && strings.ContainsRune(".?!…\"'”’)]", rs[j]) {
			j++
		}
		if j < len(rs) && rs[j] != ' ' {
			continue // e.g. 3.14, e.g., file.go
		}
		k := j
		for k < len(rs) && rs[k] == ' ' {
			k++
		}
		if k == len(rs) {
			break
		}
		out = append(out, chunk{text: string(rs[start:j]), sep: string(rs[j:k])})
		start, i = k, k-1
	}
	if start < len(rs) {
		out = append(out, chunk{text: string(rs[start:])})
	}
	return out
}

// isFragment reports whether text is a single word or a short fragment
// rather than a sentence: one line, no sentence-ending punctuation, at most 3
// English or Spanish words or 2 Korean words (eojeol, which carry their particles).
// Its meaning may depend on context, so it is looked up (all senses) instead
// of translated.
func isFragment(text string) bool {
	text = strings.TrimSpace(text)
	if text == "" || strings.ContainsAny(text, "\n") {
		return false
	}
	if r := []rune(text); strings.ContainsRune(".?!。？！…", r[len(r)-1]) {
		return false
	}
	max := 3
	if detectKorean(text) {
		max = 2
	}
	return len(strings.Fields(text)) <= max
}
