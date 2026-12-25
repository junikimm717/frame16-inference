package main

import (
	"errors"
	"strings"
)

// Given half a word ("Meaning of li"), the model sometimes talks to the reader
// ("죄송합니다. 요청하신 'li'가…", "Could not find a direct match.") instead of
// translating. That never reaches the screen: see piece in client.go.

var errDeclined = errors.New("the model answered instead of translating")

type answer int

const (
	no answer = iota
	maybe
	yes
)

// How such replies start. None is a likely translation of a short text, except
// the apologies, see sorryWords.
var declineStarts = []string{
	"이 단어는 문맥", "이 단어는 의미", "이 문구는 문맥", "이 표현은 문맥", "(알 수 없음", "해당 단어", "해당 없음", "알 수 없음",
	"요청하신", "입력하신", "제공하신", "정확한 단어가 아", "문맥이 부족", "문맥에 따라",
	"Could not find", "Could not determine", "It seems there", "It seems like there might be a typo", "It looks like there", "Please provide",
	"not found", "n/a", "N/A", "No se encontr", "Parece que hay un error",
}
var sorryStarts = []string{"죄송합니다. ", "죄송합니다, ", "죄송하지만, ", "죄송하지만 ", "I'm sorry, but", "I am sorry, but", "Sorry, but", "Sorry, I ", "Lo siento, pero"}

// The same about a whole sentence; these are checked for longer texts too ("word of the d").
var sentenceStarts = []string{"이 문장은 문맥", "이 문장은 미완성", "이 문장은 불완전", "이 문장은 번역"}
var sorryWords = []string{"sorr", "apolog", "forgive", "pardon", "excuse", "regret", "죄송", "미안", "실례", "송구", "siento", "perd", "disculp"}

// declines says whether out, the start of an answer, is such a reply to src;
// maybe: it could still become one. Only for short texts: a longer one may well
// be about any of this.
func declines(out, src string) answer {
	if out == "" || len([]rune(src)) > 40 {
		return no
	}
	res := no
	check := func(starts []string) {
		for _, s := range starts {
			if strings.HasPrefix(out, s) {
				res = yes
			} else if res == no && strings.HasPrefix(s, out) {
				res = maybe
			}
		}
	}
	if isFragment(src) {
		check(declineStarts)
	}
	low := strings.ToLower(src)
	if !strings.Contains(low, "sentence") {
		check(sentenceStarts)
	}
	for _, w := range sorryWords {
		if strings.Contains(low, w) {
			return res
		}
	}
	if isFragment(src) {
		check(sorryStarts)
	}
	return res
}

// Anywhere in the answer to a second try, these mean it is another such reply.
var declineWords = []string{"번역할 ", "번역이 어렵", "번역하기 어렵", "알 수 없", "불완전", "미완성", "명확하지", "불분명", "다시 입력", "다시 확인", "입력해 주", "문맥",
	"incomplete", "not a word", "more context", "no direct", "cannot be translated", "unable to", "no tiene traducción", "incompleto"}

func declined(out, src string) bool {
	if declines(out, src) == yes {
		return true
	}
	for _, w := range declineWords {
		if strings.Contains(out, w) {
			return true
		}
	}
	return false
}
