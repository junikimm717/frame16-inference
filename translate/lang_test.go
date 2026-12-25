package main

import "testing"

func TestDirection(t *testing.T) {
	for _, c := range []struct {
		text     string
		from, to lang
		want     pair
	}{
		// nothing chosen: as before, plus Spanish when it is clear
		{"고양이", "", "", pair{ko, en}},
		{"bank", "", "", pair{en, ko}},
		{"no cap", "", "", pair{en, ko}},
		{"la la land", "", "", pair{en, ko}},
		{"actual", "", "", pair{en, ko}},
		{"My café is near the Plaza de la Luna", "", "", pair{en, ko}},
		{"I said hola to her and she laughed", "", "", pair{en, ko}},
		{"¿Qué tal?", "", "", pair{es, en}},
		{"donde esta el bano", "", "", pair{es, en}},
		{"mañana", "", "", pair{es, en}},
		{"me da igual", "", "", pair{es, en}},
		{"no me digas eso", "", "", pair{es, en}},
		{"solo", "", "", pair{en, ko}},
		{"gracias", "", "", pair{es, en}},
		// a choice settles English or Spanish
		{"red", es, "", pair{es, en}},
		{"red", es, ko, pair{es, ko}},
		{"red", "", en, pair{es, en}},
		{"red", "", es, pair{en, es}},
		{"red", en, es, pair{en, es}},
		{"red", "", ko, pair{en, ko}},
		{"hola", "", ko, pair{es, ko}},
		// Hangul wins over the choice; a chosen pair works both ways
		{"고양이", es, ko, pair{ko, es}},
		{"고양이", en, es, pair{ko, es}},
		{"고양이", "", ko, pair{ko, en}},
		{"cat", ko, en, pair{en, ko}},
		{"gato", ko, es, pair{es, ko}},
		{"cat", ko, "", pair{en, ko}},
		// mostly English with some Korean in it can still be sent to Korean
		{"The word 눈치 means reading the room", "", ko, pair{en, ko}},
	} {
		if got := direction(c.text, c.from, c.to); got != c.want {
			t.Errorf("direction(%q, %q, %q) = %v, want %v", c.text, c.from, c.to, got, c.want)
		}
	}
}

func TestJudgeBetweenLatinLanguages(t *testing.T) {
	p := pair{es, en}
	if _, sure := judge("Mad", "Madrid", p); sure {
		t.Error("a start equal to the source is not decided yet")
	}
	if ok, sure := judge("The", "Todo el mundo", p); !ok || !sure {
		t.Error("a different start is a translation")
	}
	if ok, sure := judge("Todo el mundo", "Todo el mundo lo sabe", p); ok || !sure {
		t.Error("copying the source is an echo")
	}
}
