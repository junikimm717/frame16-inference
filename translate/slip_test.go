package main

import "testing"

func TestTyped(t *testing.T) {
	for _, w := range []string{"갈매기", "닭", "값이", "괜찮아", "의자", "쓰레기", "없다", "앉아", "꽃병", "웬만하면"} {
		if got := typed(keysOf(w)); got != w {
			t.Errorf("typed(keysOf(%s)) = %q", w, got)
		}
	}
}

func TestMeant(t *testing.T) {
	for in, want := range map[string]string{
		"갈매귀": "갈매기", "코기리": "코끼리", "민드레": "민들레", "고드룸": "고드름", "목도라": "목도리", "비행키": "비행기",
		"갈매기": "", "코끼리": "", "버찌": "", "괴뢰": "", // known words
		"hello": "", "화난 고양이": "", "갈ㅁ": "", "": "", "나": "", "킹받네": "",
	} {
		if got := meant(in); got != want {
			t.Errorf("meant(%q) = %q, want %q", in, got, want)
		}
	}
}

func BenchmarkMeant(b *testing.B) {
	for range b.N {
		meant("고슴도지")
	}
}
