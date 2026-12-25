package main

import (
	"encoding/json"
	"fmt"
	"os"
)

// The system prompt and examples are the same for every request, so the
// server keeps them in its prompt cache and only the new text is processed.
// Changing them costs one slow request (the prefix is read again).
var systemPrompt = `You are a professional Korean-English translator. Each user message asks for one translation, English to Korean or Korean to English, and gives the text after a blank line.
Rules:
- Translate the whole text faithfully into natural, fluent target-language text, the way a native speaker would write it. Never answer, summarize or comment on the text; only translate it.
- Keep the tone. Casual stays casual, formal stays formal. Into Korean, use the speech level the line itself implies: casual talk between friends, family or partners (banter, slang, teasing, complaints, arguments) → 반말; speaking to strangers, customers, seniors or elders → 해요체; formal writing (documents, news, notices) → 합니다체 or the plain written style. If nothing implies a level, use 해요체.
- Idioms, slang, retorts and set phrases: give what a native speaker would actually say in that situation with the same meaning, preferably the target language's own equivalent expression; never translate them word for word ("piece of cake" → 식은 죽 먹기, 발이 넓다 → knows everyone, 잘 먹겠습니다 → Thanks for the food), and never swap in an expression that means something else. Dialogue lines should sound spoken, not written: into Korean, say 걔, 그 사람 or nothing rather than 그/그녀 for he/she.
- Write Korean in Hangul only, never Chinese characters. Keep names, numbers, code, URLs and line breaks as they are.
- Output one translation only: no alternatives, labels, quotes, notes or romanization.
"Look up" requests give a word or short fragment someone heard or read (often from TV, film or video) and does not understand. If its meaning depends on context, list its main distinct meanings, most common first, one per line, at most 4 lines, each as "<translation> (<word class>[, <register if not neutral>]) — <note, at most 6 words, saying which sense or nuance>". Write the note in the language of the word being looked up, the one the reader typed: notes in English for an English word, notes in Korean (한국어) for a Korean word. The register marks slang, informal, formal, honorific or rude words; the note need not repeat it. Keep it terse: the reader is glancing away from a video. If it has one clear, plain meaning, give only the translation and its word class, with no note.`

type example struct {
	from, to, src, out string
	lookup             bool
}

var examples = []example{
	{"English", "Korean", "The update will be installed automatically when you restart the app.", "앱을 다시 시작하면 업데이트가 자동으로 설치됩니다.", false},
	{"Korean", "English", "보내주신 자료 잘 받았습니다. 검토 후 회신드리겠습니다.", "Thank you for the materials. I'll review them and get back to you.", false},
	{"English", "Korean", "Come on, it's a piece of cake. You've got this.", "에이, 그거 식은 죽 먹기야. 넌 할 수 있어.", false},
	{"Korean", "English", "걔 발 진짜 넓잖아. 걔한테 물어봐.", "She knows everybody. Just ask her.", false},
	{"English", "Korean", "Sorry to bother you, but could you take our picture?", "죄송한데, 사진 좀 찍어 주실 수 있어요?", false},
	{"English", "Korean", "bank", "은행 (noun) — financial institution\n둑, 강기슭 (noun) — land along a river", true},
	{"Korean", "English", "눈", "eye (noun) — 신체 부위\nsnow (noun) — 하늘에서 내리는 눈", true},
	{"Korean", "English", "킹받네", "so annoying (phrase, slang) — 킹 + 열받네, 장난스러운 말", true},
	{"English", "Korean", "keyboard", "키보드 (noun)", true},
}

// spanishExamples follow the fixed prefix for Korean to Spanish only: every
// Korean word above is answered in English, and 13 of 81 Korean words came back
// in English ("괴뢰" → puppet) when only the request line said Spanish. The
// prefix and other pairs are untouched; these are read once, after switching to
// this pair. Checked with eval/spanish_words.py (none of these words is in it).
var spanishExamples = []example{
	{"Korean", "Spanish", "다리", "pierna (noun) — 신체 부위\npuente (noun) — 강을 건너는 구조물", true},
	{"Korean", "Spanish", "매국노", "vendepatrias (noun, rude) — 나라를 팔아먹은 사람", true},
	{"Korean", "Spanish", "걔 진짜 웃겨. 너도 만나 봐.", "Es muy gracioso, en serio. Tienes que conocerlo.", false},
	{"Korean", "Spanish", "언니", "hermana mayor (noun) — 여자가 손위 여자를 부르는 말", true},
	{"Korean", "Spanish", "뒷북치다", "llegar tarde con la noticia (phrase, informal) — 이미 끝난 일을 뒤늦게 말함", true},
}

// Style is the Korean speech level asked for (only used into Korean).
type Style string

const (
	StyleAuto   Style = ""
	StylePolite Style = "polite"
	StyleCasual Style = "casual"
	StyleFormal Style = "formal"
)

// request is the user message for one translation; lookup asks for the
// senses of a word or fragment (see the system prompt).
func request(from, to string, style Style, text string, lookup bool) string {
	verb := "Translate"
	if lookup {
		verb = "Look up"
	}
	head := fmt.Sprintf("%s from %s to %s", verb, from, to)
	if to == "Spanish" {
		// The system prompt and examples only know Korean and English, and stay
		// that way so those cannot get worse. With the plain line, English often
		// came back as English, and words got English meanings; these wordings
		// were compared in eval/spanish.py. Keep them short: each extra
		// token read costs 3-8 ms.
		switch {
		case !lookup:
			head += ": only Spanish (en español)"
		case from == "Korean":
			head = "스페인어 사전: Spanish words (en español), not English, notes in Korean"
		default:
			head = "Look up from " + from + " to Spanish: Spanish words (en español), notes in " + from
		}
		return head + ":\n\n" + text
	}
	if lookup {
		// Explanations are in the language the user typed. Said here, next to the
		// word: as a rule in the system prompt alone it was ignored for Korean.
		head += ", notes in " + from
	}
	if to == "Korean" {
		switch style {
		case StylePolite:
			head += " (polite 해요체)"
		case StyleCasual:
			head += " (casual 반말)"
		case StyleFormal:
			head += " (formal 합니다체)"
		}
	}
	return head + ":\n\n" + text
}

// TL_PROMPT=file.json replaces the system prompt and examples, for prompt
// experiments: {"system": "...", "examples": [{"from": "English", "to":
// "Korean", "src": "...", "out": "...", "lookup": false}, ...]}.
func init() {
	path := os.Getenv("TL_PROMPT")
	if path == "" {
		return
	}
	var p struct {
		System   string `json:"system"`
		Examples []struct {
			From, To, Src, Out string
			Lookup             bool
		} `json:"examples"`
	}
	data, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(data, &p)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "tl: TL_PROMPT %s: %v\n", path, err)
		os.Exit(2)
	}
	systemPrompt = p.System
	examples = examples[:0]
	for _, e := range p.Examples {
		examples = append(examples, example{e.From, e.To, e.Src, e.Out, e.Lookup})
	}
}

// baseMessages is the cached prefix: system prompt and examples.
func baseMessages(noExamples bool) []message {
	msgs := []message{{Role: "system", Content: systemPrompt}}
	if noExamples {
		return msgs
	}
	for _, e := range examples {
		msgs = append(msgs,
			message{Role: "user", Content: request(e.from, e.to, StyleAuto, e.src, e.lookup)},
			message{Role: "assistant", Content: e.out})
	}
	return msgs
}

// pairMessages is the cached prefix for one pair of languages.
func pairMessages(p pair, noExamples bool) []message {
	msgs := baseMessages(noExamples)
	if noExamples || p.from != ko || p.to != es {
		return msgs
	}
	for _, e := range spanishExamples {
		msgs = append(msgs,
			message{Role: "user", Content: request(e.from, e.to, StyleAuto, e.src, e.lookup)},
			message{Role: "assistant", Content: e.out})
	}
	return msgs
}

// koreanGrammar constrains Korean output: the first letter must be Hangul
// (digits, punctuation and a `code` span may come before it), so the model
// cannot start by copying the English source, and Chinese characters never
// appear (the model sometimes drifts into Chinese for a word). Constraining
// costs no decode speed.
const koreanGrammar = `root ::= lead body
lead ::= [ \t\n0-9.,!?"'()*#>~%+=:;/\[\]\u2018\u2019\u201c\u201d-]* ([\uac00-\ud7a3\u3131-\u318e] | "` + "`" + `")
body ::= [^\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]*`

// latinGrammar is the same for English and Spanish output: the first letter
// must be Latin. Otherwise the model sometimes repeats a Korean fragment
// instead of translating it (often while a word is still being typed).
const latinGrammar = `root ::= lead body
lead ::= [ \t\n0-9.,!?"'()*#>~%+=:;/\[\]\u00a1\u00bf\u2018\u2019\u201c\u201d-]* ([A-Za-z\u00c0-\u024f] | "` + "`" + `")
body ::= [^\x00]*`

// lookupGrammar is the form of a lookup answer, one sense per line, at most 4:
//
//	so annoying (phrase, slang) — 킹 + 열받네, 장난스러운 말
//
// parseSenses in senses.go reads it. Lines instead of JSON because every
// character is generated: JSON with the same fields takes 620 ms instead of 335
// (perfsweep/structured). The first letters follow the rules above. Only a
// single sense may come without a note: several bare ones ("spring": 봄, 용수철,
// 샘) do not say which is which.
const lookupGrammar = `root ::= sense | sense " — " note ("\n" sense " — " note){0,3}
sense ::= word " (" class (", " register)? ")"
class ::= "noun" | "verb" | "adjective" | "adverb" | "phrase" | "name" | "other"
register ::= "slang" | "informal" | "formal" | "rude" | "honorific"
`

// The word has a longest length (%d): without one, the model once apologized in it
// and then wrote dashes for seconds, as nothing let it end.
const lookupKorean = lookupGrammar + `word ::= [0-9.,!?'~-]* [\uac00-\ud7a3\u3131-\u318e] [^\n—()\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{0,%d}
note ::= [^\n—\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{1,100}`

const lookupLatin = lookupGrammar + `word ::= [0-9.,!?'~\u00a1\u00bf-]* [A-Za-z\u00c0-\u024f] [^\n—()]{0,%d}
note ::= [^\n—]{1,100}`

// plainStops end a word or short fragment in mode "translate" after its first
// translation: the model copies the form of the lookup examples ("은행 (noun)",
// next line the next sense). Forbidding that form in the grammar instead made it
// ramble ("봄/용수철/샘/...").
var plainStops = []string{" (", "\n", " —"}

// grammar for an answer to a text of n letters.
func grammar(to lang, lookup bool, n int) string {
	if lookup {
		if to == ko {
			return fmt.Sprintf(lookupKorean, max(40, 3*n))
		}
		return fmt.Sprintf(lookupLatin, max(60, 4*n))
	}
	if to == ko {
		return koreanGrammar
	}
	return latinGrammar
}
