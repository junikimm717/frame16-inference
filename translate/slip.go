package main

import (
	_ "embed"
	"math"
	"strconv"
	"strings"
)

// A mistyped Korean word is often read as another word: the model sees tokens,
// not letters (갈매귀 → "seagull-ghost", 코기리 → "corgi"). So for a looked-up
// word no dictionary has, the most likely word one key away on the Korean
// keyboard goes into the request as a question. The model decides: real words
// the dictionary lacks keep their meaning (국룰, offered 국물). Measured in
// perfsweep/typos. English needs none of this, its typos are read correctly.

//go:embed words/ko.txt
var koWords string

// koCount says how many dictionary entries contain word, -1 if it is none.
func koCount(word string) int {
	lo, hi := 0, len(koWords)
	for lo < hi {
		mid := (lo + hi) / 2
		s := strings.LastIndexByte(koWords[:mid], '\n') + 1
		e := s + strings.IndexByte(koWords[s:], '\n')
		w, n, _ := strings.Cut(koWords[s:e], "\t")
		switch {
		case w == word:
			c, _ := strconv.Atoi(n)
			return c
		case w < word:
			lo = e + 1
		default:
			hi = s
		}
	}
	return -1
}

var (
	leads  = []rune("ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ")
	vowels = []rune("ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ")
	tails  = []rune("\x00ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ")
	// letters typed with two keys
	split = map[rune][2]rune{'ㅘ': {'ㅗ', 'ㅏ'}, 'ㅙ': {'ㅗ', 'ㅐ'}, 'ㅚ': {'ㅗ', 'ㅣ'}, 'ㅝ': {'ㅜ', 'ㅓ'}, 'ㅞ': {'ㅜ', 'ㅔ'},
		'ㅟ': {'ㅜ', 'ㅣ'}, 'ㅢ': {'ㅡ', 'ㅣ'}, 'ㄳ': {'ㄱ', 'ㅅ'}, 'ㄵ': {'ㄴ', 'ㅈ'}, 'ㄶ': {'ㄴ', 'ㅎ'}, 'ㄺ': {'ㄹ', 'ㄱ'},
		'ㄻ': {'ㄹ', 'ㅁ'}, 'ㄼ': {'ㄹ', 'ㅂ'}, 'ㄽ': {'ㄹ', 'ㅅ'}, 'ㄾ': {'ㄹ', 'ㅌ'}, 'ㄿ': {'ㄹ', 'ㅍ'}, 'ㅀ': {'ㄹ', 'ㅎ'}, 'ㅄ': {'ㅂ', 'ㅅ'}}
	joined  = map[[2]rune]rune{}
	leadAt  = map[rune]int{}
	vowelAt = map[rune]int{}
	tailAt  = map[rune]int{}

	// every key, and where: row, column
	keyAt   = map[rune][2]float64{}
	allKeys []rune
	shifted = map[rune]rune{'ㅃ': 'ㅂ', 'ㅉ': 'ㅈ', 'ㄸ': 'ㄷ', 'ㄲ': 'ㄱ', 'ㅆ': 'ㅅ', 'ㅒ': 'ㅐ', 'ㅖ': 'ㅔ'}
	// letters that sound alike
	alike = []string{"ㅐㅔㅒㅖ", "ㄱㄲㅋ", "ㄷㄸㅌ", "ㅂㅃㅍ", "ㅅㅆ", "ㅈㅉㅊ", "ㅗㅜ", "ㅓㅗ"}
)

func init() {
	for k, v := range split {
		joined[v] = k
	}
	for i, r := range leads {
		leadAt[r] = i
	}
	for i, r := range vowels {
		vowelAt[r] = i
	}
	for i, r := range tails {
		if i > 0 {
			tailAt[r] = i
		}
	}
	for r, row := range []string{"ㅂㅈㄷㄱㅅㅛㅕㅑㅐㅔ", "ㅁㄴㅇㄹㅎㅗㅓㅏㅣ", "ㅋㅌㅊㅍㅠㅜㅡ"} {
		for c, k := range []rune(row) {
			keyAt[k] = [2]float64{float64(r), float64(c) + 0.4*float64(r)}
			allKeys = append(allKeys, k)
		}
	}
	for _, k := range "ㅃㅉㄸㄲㅆㅒㅖ" {
		allKeys = append(allKeys, k)
	}
}

// keysOf is the keys that type word; nil unless it is all Hangul syllables.
func keysOf(word string) []rune {
	var out []rune
	add := func(r rune) {
		if s, ok := split[r]; ok {
			out = append(out, s[0], s[1])
		} else {
			out = append(out, r)
		}
	}
	for _, r := range word {
		n := int(r) - 0xAC00
		if n < 0 || n >= 11172 {
			return nil
		}
		add(leads[n/588])
		add(vowels[n%588/28])
		if n%28 > 0 {
			add(tails[n%28])
		}
	}
	return out
}

// typed is what a Korean keyboard makes of keys, "" if letters stay alone.
func typed(keys []rune) string {
	isV := func(i int) bool { _, ok := vowelAt[at(keys, i)]; return ok }
	var b strings.Builder
	for i := 0; i < len(keys); {
		l, ok := leadAt[keys[i]]
		if !ok || !isV(i+1) {
			return ""
		}
		v := keys[i+1]
		i += 2
		if j, ok := joined[[2]rune{v, at(keys, i)}]; ok {
			v = j
			i++
		}
		t := 0
		if n, ok := tailAt[at(keys, i)]; ok && !isV(i+1) { // else it starts the next syllable
			t = n
			i++
			if j, ok := joined[[2]rune{keys[i-1], at(keys, i)}]; ok && !isV(i+1) {
				t = tailAt[j]
				i++
			}
		}
		b.WriteRune(rune(0xAC00 + l*588 + vowelAt[v]*28 + t))
	}
	return b.String()
}

func at(keys []rune, i int) rune {
	if i < len(keys) {
		return keys[i]
	}
	return -1
}

// wrongKey is how unlikely it is to type b for a.
func wrongKey(a, b rune) float64 {
	for _, s := range alike {
		if strings.ContainsRune(s, a) && strings.ContainsRune(s, b) {
			return 0.4
		}
	}
	if s, ok := shifted[a]; ok {
		a = s
	}
	if s, ok := shifted[b]; ok {
		b = s
	}
	p, q := keyAt[a], keyAt[b]
	switch {
	case a == b:
		return 0.4
	case math.Abs(p[0]-q[0]) <= 1 && math.Abs(p[1]-q[1]) <= 1.1:
		return 0.6
	}
	return 1
}

// meant is the word most likely meant by one that is in no dictionary: one key
// wrong, missing, too many or swapped. "" if text is a known word or nothing is
// that close.
func meant(text string) string {
	k := keysOf(text)
	if n := len([]rune(text)); k == nil || n < 2 || n > 6 || koCount(text) >= 0 {
		return ""
	}
	best, score := "", math.Inf(1)
	try := func(cost float64, parts ...[]rune) {
		if cost-1.3 >= score { // even the most common word would not win
			return
		}
		var ks []rune
		for _, p := range parts {
			ks = append(ks, p...)
		}
		w := typed(ks)
		if w == "" {
			return
		}
		n := koCount(w)
		if n < 0 {
			return
		}
		if s := cost - 0.12*math.Log(float64(max(n, 1))); s < score || s == score && w < best {
			best, score = w, s
		}
	}
	double := func(r rune, near ...int) float64 { // the same key twice is the likelier slip
		for _, i := range near {
			if i >= 0 && at(k, i) == r {
				return 0.5
			}
		}
		return 0.8
	}
	for i := 0; i <= len(k); i++ {
		for _, c := range allKeys {
			try(double(c, i-1, i), k[:i], []rune{c}, k[i:])
			if i < len(k) && c != k[i] {
				try(wrongKey(k[i], c), k[:i], []rune{c}, k[i+1:])
			}
		}
		if i < len(k) {
			try(double(k[i], i-1, i+1), k[:i], k[i+1:])
		}
		if i+1 < len(k) {
			try(0.5, k[:i], []rune{k[i+1], k[i]}, k[i+2:])
		}
	}
	return best
}
