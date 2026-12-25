package main

import "testing"

func TestDeclines(t *testing.T) {
	for _, c := range []struct {
		out, src string
		want     answer
	}{
		{"죄송합니다. 요청하신 'li'가", "Meaning of li", yes},
		{"죄송합니다", "Meaning of li", maybe},
		{"죄송합니다 (phrase", "my bad", no},
		{"죄송합니다. 늦었", "Sorry. I'm late", no},
		{"Could not find a direct match.", "거을", yes},
		{"Could", "거을", maybe},
		{"mirror", "거울", no},
		{"알 수", "unknown", maybe},
		{"알 수 없는 (adj", "unknown", no},
		{"I'm sorry, but", "죄송하지만", no},
		{"삶의 의미", "Meaning of life", no},
		{"죄송합니다. 늦었어요", "My bad, I got stuck in traffic again.", no},
		{"이 문장은 미완성된 것으로", "word of the d", yes},
		{"이 문장은 미완성", "This sentence is unfinished", no},
	} {
		if got := declines(c.out, c.src); got != c.want {
			t.Errorf("declines(%q, %q) = %v, want %v", c.out, c.src, got, c.want)
		}
	}
}

func TestDeclined(t *testing.T) {
	for out, want := range map[string]bool{"이 문장은 번역할 내용이 없습니다.": true, "(알 수 없음)": true, "'리'의 의미": false, "mirror": false, "번역": false} {
		if got := declined(out, "t"); got != want {
			t.Errorf("declined(%q) = %v", out, got)
		}
	}
}
