package main

import "strings"

// sense is one line of a lookup answer, ready for the page.
type sense struct {
	Word     string `json:"word"`
	Class    string `json:"class,omitempty"`
	Register string `json:"register,omitempty"`
	Note     string `json:"note,omitempty"`
}

// parseSenses reads a lookup answer (see lookupGrammar). It is called on the
// text so far after every token: a line may end anywhere, and only what can no
// longer change its meaning is returned (a half-written "(phr" is left out).
func parseSenses(text string) []sense {
	out := []sense{}
	for _, line := range strings.Split(text, "\n") {
		var s sense
		head, rest, tagged := strings.Cut(line, " (")
		if tagged {
			tag, after, closed := strings.Cut(rest, ")")
			if closed {
				s.Class, s.Register, _ = strings.Cut(tag, ", ")
				_, s.Note, _ = strings.Cut(after, "— ")
			}
		} else {
			head = strings.TrimSuffix(head, " ")
		}
		if s.Word = strings.TrimSpace(head); s.Word != "" {
			out = append(out, s)
		}
	}
	return out
}
