#!/usr/bin/env python3
"""Builds the prompt variants in eval/prompts/ from shared pieces (see prompt-experiments.md)."""
import json, os, urllib.request
HERE = os.path.dirname(os.path.abspath(__file__))
cur = json.load(open(os.path.join(HERE, 'prompts', 'current.json')))

INTRO = "You are a professional Korean-English translator. Each user message asks for one translation, English to Korean or Korean to English, and gives the text after a blank line."
FAITH = "- Translate the whole text faithfully into natural, fluent target-language text, the way a native speaker would write it. Never answer, summarize or comment on the text; only translate it."
REG_OLD = "- Keep the tone. Casual stays casual, formal stays formal. Into Korean, use polite 해요체 unless the source is clearly formal writing (documents, news, notices: use 합니다체 or the plain written style as appropriate) or clearly intimate chat between friends (use 반말)."
REG_NEW = "- Keep the tone. Casual stays casual, formal stays formal. Into Korean, use the speech level the line itself implies: casual talk between friends, family or partners (banter, slang, teasing, complaints, arguments) → 반말; speaking to strangers, customers, seniors or elders → 해요체; formal writing (documents, news, notices) → 합니다체 or the plain written style. If nothing implies a level, use 해요체."
IDIOM = "- Idioms, slang and set phrases: give what a native speaker would actually say in that situation, preferably the target language's own equivalent expression; never translate them word for word (\"piece of cake\" → 식은 죽 먹기, 발이 넓다 → knows everyone). Dialogue lines should sound spoken, not written."
HANGUL = "- Write Korean in Hangul only, never Chinese characters. Keep names, numbers, code, URLs and line breaks as they are."
ONLY = "- Output the translation only: no labels, quotes, notes or romanization."
LOOK_OLD = "\"Look up\" requests give a word or short fragment someone heard or read (often from TV, film or video) and does not understand. If its meaning depends on context, list its main distinct meanings, most common first, one per line, at most 4 lines, each as \"<translation> — <note in the target language, at most 6 words, saying which sense or nuance>\". Mark slang, idioms, honorific or rude forms in the note. Keep it terse: the reader is glancing away from a video. If it has one clear, plain meaning, give only the translation, with no note."
LOOK_NEW = "\"Look up\" requests give a word or short fragment someone heard or read (often from TV, film or video) and does not understand. If its meaning depends on context, list its main distinct meanings, most common first, one per line, at most 4 lines, each as \"<translation> — <note>\". The note is at most 6 words, says which sense or nuance, and is always written in the output language (English notes for Korean to English, Korean notes for English to Korean). For slang and idioms give the real meaning, not a literal rendering, and mark them as slang or idiom in the note; also mark honorific or rude forms. Keep it terse: the reader is glancing away from a video. If it has one clear, plain meaning, give only the translation, with no note."
SHORT = ("You translate between Korean and English. Each user message gives the direction and, after a blank line, the text.\n"
 "- Translate it into what a native speaker would naturally say, keeping the meaning, nuance and tone; idioms and slang become the target language's equivalent, never word for word. Only translate: never answer or comment.\n"
 "- Into Korean, use the speech level the line implies (casual talk between friends → 반말, to strangers or elders → 해요체, formal writing → 합니다체); if unclear, 해요체. Hangul only, no Chinese characters.\n"
 "- Keep names, numbers, code, URLs and line breaks. Output the translation only.\n")
LOOK_SHORT = "\"Look up\" requests give a word or fragment heard in a show or video. List its main distinct meanings, most common first, at most 4 lines, each \"<translation> — <terse note in the output language: which sense, slang/idiom/honorific/rude>\". If it has one plain meaning, give only the translation."

IDIOM2 = "- Idioms, slang and set phrases: give what a native speaker would actually say in that situation, preferably the target language's own equivalent expression; never translate them word for word (\"piece of cake\" → 식은 죽 먹기, 발이 넓다 → knows everyone). Dialogue lines should sound spoken, not written: into Korean, say 걔, 그 사람 or nothing rather than 그/그녀 for he/she."
ONLY2 = "- Output one translation only: no alternatives, labels, quotes, notes or romanization."
LOOK_NEW2 = "\"Look up\" requests give a word or short fragment someone heard or read (often from TV, film or video) and does not understand. If its meaning depends on context, list its main distinct meanings, most common first, one per line, at most 4 lines, each as \"<translation> — <note>\". The note (at most 6 words) says which sense or nuance and is written in the output language: Korean to English lookups get English notes, English to Korean lookups get Korean notes. Give the real meaning of slang and idioms, not a literal rendering, and mark slang, idioms, honorific or rude forms in the note. Keep it terse: the reader is glancing away from a video. If it has one clear, plain meaning, give only the translation, with no note."

IDIOM3 = "- Idioms, slang, retorts and set phrases: give what a native speaker would actually say in that situation with the same meaning, preferably the target language's own equivalent expression; never translate them word for word (\"piece of cake\" → 식은 죽 먹기, 발이 넓다 → knows everyone), and never swap in an expression that means something else. Dialogue lines should sound spoken, not written: into Korean, say 걔, 그 사람 or nothing rather than 그/그녀 for he/she."

TRIM = ("You are a professional Korean-English translator. Each user message asks for one translation, English to Korean or Korean to English, and gives the text after a blank line.\nRules:\n"
 "- Translate the whole text into what a native speaker would naturally say, keeping meaning, nuance and tone. Never answer, summarize or comment on the text.\n"
 "- Idioms and slang become the target language's own equivalent, never word for word (\"piece of cake\" → 식은 죽 먹기, 발이 넓다 → knows everyone). Dialogue should sound spoken: into Korean, use 걔, 그 사람 or nothing rather than 그/그녀.\n"
 "- Into Korean, use the speech level the line implies: casual talk between friends, family or partners → 반말; to strangers, customers, seniors or elders → 해요체; formal writing (documents, news, notices) → 합니다체 or the plain written style; if nothing implies one, 해요체.\n"
 "- Hangul only, never Chinese characters. Keep names, numbers, code, URLs and line breaks.\n"
 "- Output one translation only: no alternatives, labels, quotes, notes or romanization.\n"
 "\"Look up\" requests give a word or fragment heard in a show or video. If its meaning depends on context, list its main distinct meanings, most common first, at most 4 lines, each \"<translation> — <note>\": the note (at most 6 words) says which sense, marks slang, idioms, honorific or rude forms, and is in the output language (English notes into English, Korean notes into Korean). Slang and idioms get their real meaning. If it has one plain meaning, give only the translation.")

PRON = "- Dialogue should sound spoken, not written: into Korean, say 걔, 그 사람 or nothing rather than 그/그녀 for he/she."

COMPACT = ("You are a professional Korean-English translator. Each user message asks for one translation, English to Korean or Korean to English, and gives the text after a blank line.\nRules:\n"
 "- Translate the whole text faithfully into what a native speaker would naturally say. Never answer, summarize or comment on it.\n"
 "- Idioms, slang and retorts: use the target language's own expression with the same meaning, never a word-for-word rendering (\"piece of cake\" → 식은 죽 먹기, 발이 넓다 → knows everyone).\n"
 "- Keep the tone. Into Korean, use the speech level the line implies: casual talk between friends, family or partners → 반말; to strangers, customers, seniors or elders → 해요체; formal writing (documents, news, notices) → 합니다체 or the plain written style; if nothing implies one, 해요체. Dialogue should sound spoken: 걔, 그 사람 or nothing, not 그/그녀.\n"
 "- Hangul only, never Chinese characters. Keep names, numbers, code, URLs and line breaks.\n"
 "- Output one translation only: no alternatives, labels, quotes, notes or romanization.\n"
 "\"Look up\" requests give a word or short fragment heard in a show or video. If its meaning depends on context, list its main distinct meanings, most common first, one per line, at most 4 lines, each as \"<translation> — <note>\". The note (at most 6 words) says which sense or nuance, marks slang, idioms, honorific or rude forms, and is written in the output language: Korean to English lookups get English notes, English to Korean lookups get Korean notes. Give slang and idioms their real meaning. If it has one clear, plain meaning, give only the translation.")

def ex(f, t, s, o, lk=False):
    return {"from": {"en": "English", "ko": "Korean"}[f], "to": {"en": "English", "ko": "Korean"}[t], "src": s, "out": o, "lookup": lk}

EX_CUR = cur['examples']
EX_CUR_SENT = [e for e in EX_CUR if not e['lookup']]
EX_CUR_LOOK = [e for e in EX_CUR if e['lookup']]
# Dialogue sentence examples (not in any eval or held-out set).
EX_DIAL = [
    ex('en', 'ko', "Come on, it's a piece of cake. You've got this.", "에이, 그거 식은 죽 먹기야. 넌 할 수 있어."),
    ex('ko', 'en', "걔 발 진짜 넓잖아. 걔한테 물어봐.", "She knows everybody. Just ask her."),
    ex('en', 'ko', "Sorry to bother you, but could you take our picture?", "죄송한데, 사진 좀 찍어 주실 수 있어요?"),
]
# Lookup examples with words that are not in the test sets.
EX_LOOK_NEW = [
    ex('en', 'ko', "fair", "공정한 — 공평하다는 뜻\n박람회 — 행사, 전시회\n(피부가) 흰 — 외모를 묘사할 때", True),
    ex('ko', 'en', "밤", "night — time after dark\nchestnut — the nut", True),
    ex('ko', 'en', "갓생", "living a productive, disciplined life — slang: god + 인생", True),
    ex('en', 'ko', "bet", "콜, 좋아 — 슬랭: 동의할 때\n내기하다 — 기본 뜻", True),
    ex('en', 'ko', "keyboard", "키보드", True),
]

def sysp(*rules, look=LOOK_OLD):
    return INTRO + "\nRules:\n" + "\n".join(rules) + "\n" + look

V = {
 'v1-register': (sysp(FAITH, REG_NEW, HANGUL, ONLY), EX_CUR),
 'v2-idiom': (sysp(FAITH, REG_OLD, IDIOM, HANGUL, ONLY), EX_CUR),
 'v3-dialogue-ex': (sysp(FAITH, REG_OLD, HANGUL, ONLY), EX_CUR_SENT[2:] + EX_DIAL + EX_CUR_LOOK),
 'v4-short': (SHORT + LOOK_SHORT, EX_CUR),
 'v5-lookup': (sysp(FAITH, REG_OLD, HANGUL, ONLY, look=LOOK_NEW), EX_CUR_SENT + EX_LOOK_NEW),
}
V['v6-combo'] = (sysp(FAITH, REG_NEW, IDIOM2, HANGUL, ONLY2, look=LOOK_NEW2), EX_CUR_SENT[2:] + EX_DIAL + EX_LOOK_NEW)
V['v7-combo-allex'] = (sysp(FAITH, REG_NEW, IDIOM2, HANGUL, ONLY2, look=LOOK_NEW2), EX_CUR_SENT[2:] + EX_DIAL[:2] + [ex('en', 'ko', "Since when do you care?", "네가 언제부터 그렇게 신경 썼다고?")] + EX_DIAL[2:] + EX_LOOK_NEW)
V['v8-combo-retort'] = (sysp(FAITH, REG_NEW, IDIOM3, HANGUL, ONLY2, look=LOOK_NEW2), EX_CUR_SENT[2:] + EX_DIAL + EX_LOOK_NEW)
V['v9-combo-trim'] = (TRIM, EX_CUR_SENT[2:] + EX_DIAL + EX_LOOK_NEW)
EX_LOOK_NEW10 = EX_LOOK_NEW[:3] + [ex('en', 'ko', "bet", "내기하다 — 기본 뜻\n콜, 좋아 — 슬랭: 동의할 때", True)] + EX_LOOK_NEW[4:]
V['v10-combo-full'] = (sysp(FAITH, REG_NEW, IDIOM3, HANGUL, ONLY2, look=LOOK_NEW2), EX_CUR_SENT[2:] + EX_DIAL + EX_LOOK_NEW10)
V['v11-conservative'] = (sysp(FAITH, REG_NEW, PRON, HANGUL, ONLY2, look=LOOK_NEW2), EX_CUR_SENT + EX_LOOK_NEW10)
V['v12-compact'] = (COMPACT, EX_CUR_SENT[2:] + EX_DIAL + EX_LOOK_NEW10)
if __name__ == '__main__':
    import sys
    only = sys.argv[1:]
    for k, (s, e) in V.items():
        if only and k not in only: continue
        json.dump({"system": s, "examples": e}, open(os.path.join(HERE, 'prompts', k + '.json'), 'w'), ensure_ascii=False, indent=1)
        text = s + ''.join(x['src'] + x['out'] + 'Translate from Korean to English:\n\n' for x in e)
        try:
            r = urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:8080/tokenize', json.dumps({"content": text}).encode(), {'Content-Type': 'application/json'}))
            n = len(json.load(r)['tokens'])
        except Exception as err:
            n = f'? ({err})'
        print(k, 'approx prefix tokens:', n)
