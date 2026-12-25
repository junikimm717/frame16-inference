package main

import (
	"reflect"
	"testing"
)

// Korean to Spanish gets its own examples after the shared prefix; every other
// pair must send exactly the shared prefix, or it loses the server's cache.
func TestSpanishExamplesOnlyForKoreanToSpanish(t *testing.T) {
	base := baseMessages(false)
	for _, p := range []pair{{ko, en}, {en, ko}, {en, es}, {es, en}, {es, ko}} {
		if got := pairMessages(p, false); !reflect.DeepEqual(got, base) {
			t.Errorf("%v: prefix differs from the shared one", p)
		}
	}
	got := pairMessages(pair{ko, es}, false)
	if len(got) != len(base)+2*len(spanishExamples) || !reflect.DeepEqual(got[:len(base)], base) {
		t.Errorf("ko to es: %d messages must start with the %d shared ones", len(got), len(base))
	}
}
