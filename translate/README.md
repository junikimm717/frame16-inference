# tl — fast Korean ⇄ English translation

A small CLI for the local llama.cpp server (the same deployment `chat` uses). Built for latency: first words
usually appear in about 0.3 s and a sentence is done in about 0.5 s (Gemma 4 26B-A4B, the production model since 2026-12-15, on the RTX 5070 laptop; Qwen4 was ~0.1 s faster but less accurate).

```
tl 오늘 회의는 3시로 미뤄졌어요       # translate the arguments; the direction is detected
echo "Thanks for waiting" | tl        # stdin
tl -c                                 # translate the clipboard;  -y also copies the result back
tl                                    # interactive: type or paste, Enter translates (multi-line pastes stay together)
tl -casual / -polite / -formal ...    # Korean speech level (default: follows the source, polite when unclear)
tl -k / -e ...                        # force into Korean / English
tl -v ...                             # timing: first words, done, tokens read and written
tl serve [-open] [-addr 127.0.0.1:8090]   # web page: type or paste, translation appears as you type
```

Build: `cd translate && go build -o tl .`  Server: `./gemma-serve.sh` (start/stop/status), which `tl` finds on `http://127.0.0.1:8081` (`TL_URL` to change).

Translation and chat are separate deployments: Gemma in `tl-gemma` on :8081 here, Qwen in `chat-qwen` on :8080
(`../qwen4-serve.sh`). Only one fits the GPU, so starting one stops the other.

## Why it is fast

- **No thinking, greedy decoding.** Thinking cost 1–5 s per request and did not improve the scores; greedy
  (temperature 0) also helps MTP speculative decoding.
- **A fixed, cached prompt prefix.** System prompt and four examples never change, so the server only reads the new
  text (about 10 ms per token for short inputs; the expert weights run on the CPU for small batches). Every request
  is that prefix plus one user message: Qwen4 is a hybrid model that can only resume from a context checkpoint, and
  the server keeps one at the start of the last user message, i.e. right after the prefix.
- **Long text in two pieces.** The first sentence or two go first so the translation starts in ~0.4 s; the rest
  follows in one request.
- **Streaming**, a persistent local connection, direction detected locally (Hangul share), no model-list or props calls.
- **Server side** (`gemma-serve.sh`): an 8K context and 1024-token batch instead of chat's 64K/4096 free 2.6 GB of GPU
  memory for a cache of the experts translations use most. First words 294 → 168 ms, done 561 → 325 ms, same quality
  scores (`../perfsweep/`). The model is NOT locked in RAM: locking it with an uncapped prompt cache froze the laptop.

## Why it is accurate

- Into Korean, a grammar makes the first letter Hangul (so the model cannot start by copying the English, which it did
  for about 1 in 4 sentences) and forbids Chinese characters (it sometimes drifted into Chinese mid-sentence).
- A guard still holds back the first words; if a piece starts as a copy of the source or with a label, it is redone
  with a little thinking (`-v` shows "redone").

Measured on a 24-sentence test set (chrF against my reference translations; run `python3 eval/bench.py` against the live server):
KO→EN 73–75, EN→KO 52–58 with Qwen4. Gemma 4 26B-A4B scored 82 / 66.5 with the same client (first words ~0.1–0.2 s
slower); only one model fits on the GPU at a time.

## Web gateway (`tl serve`)

One embedded page (`web/index.html`, ~12 KB, inline CSS/JS, no external requests) plus a streaming API:
`POST /api/translate` → NDJSON (`{"dir"}`, `{"t"}`…, `{"done",…}`), `POST /api/prefill`, `POST /api/warm`.
`window.__tl` exposes per-request timings (`runs`) and `translate(text)` for automated tests.

Measured in Chromium (Gemma 4 production server, page served locally):

| | median |
|---|---|
| page usable (textarea focused, script ready) | 18 ms after navigation start |
| first paint | 28 ms |
| Enter → first words on screen (real keystrokes) | 0.19–0.22 s |
| last keystroke → first words, live translation (real keystrokes) | ~0.44 s (0.25 s pause detection + ~0.19 s) |
| same, before the optimizations below | 0.69 s |

What it took:
- **Pre-reading while typing** (`/api/prefill`): the gateway sends the exact prompt the translation will use, cut off
  right after the text typed so far, as a raw `/completion` with `n_predict: 0`. The server keeps a checkpoint 4
  tokens before the end of each prompt, so each longer version only reads the new keys, and the translation itself
  reads ~14 tokens instead of the whole sentence. (A chat request would end with turn markers, past the point where
  the next text diverges, and nothing would be reusable.) One pre-read at a time, newest text wins, none while a
  translation runs. Also pre-reading the turn-end markers when typing paused was measured to be slower (it is usually
  still running when the translation arrives), so it is not done.
- **Adaptive pause detection**: live translation starts when typing pauses for 1.4× the typist's usual gap between
  keys (80th percentile of recent gaps, 100–450 ms). A fixed short delay looked best with synthetic 90 ms typing, but
  with real keystrokes (~180 ms apart) it fired after every key: 51 requests for one sentence, each aborted by the
  next key while holding the server's single slot. `?d=N` forces a fixed delay, `?p=0` turns pre-reading off (for
  comparisons).
- Aborting a request in the page cancels the llama.cpp request (tested), so typing on never queues behind stale work.

## Timing Papago (or this page) while you use it

`bench/probe.user.js` is a userscript that only measures: you use Papago yourself and it records how long the page
took to become usable and how long each translation took, and posts one record per event to `tl serve`
(appended to `~/.local/share/tl/bench.jsonl`, or `$TL_BENCH_LOG`). It runs on papago.naver.com and on tl's page,
so both are measured the same way.

1. Install Violentmonkey or Tampermonkey, keep `tl serve` running, open http://127.0.0.1:8090/bench/probe.user.js
   and accept the install.
2. Use Papago (and tl) as usual. Reload a few times for load numbers.
3. `tl bench` prints medians per site:
   - load: `ttfb`, `fcp`, `lcp`, `usable` (the source box exists, is visible and enabled), `longTaskMs` (main
     thread blocked before usable), `requests`/`kb` until usable
   - translate: `keyToFirst` (last keystroke → first visible output change), `keyToSettled` (→ output unchanged for
     1.2 s, i.e. done), `netMs` (network requests in between)

Only timings and text lengths are logged; set `LOG_TEXT = true` at the top of the script to log the text too, and
`DEBUG = true` to see in the console which elements it picked. Papago's source/output boxes are found by their ids
(`#txtSource`, `#txtTarget`) or, failing that, by behaviour: the source is what you type into, the output the first other element that changes after you stop typing; each translate record names the elements it used (`srcEl`, `outEl`), and a `dom` record lists the page's text boxes, so a wrong pick is easy to spot.

### More latency experiments (2026-12-15, typing at ~150 ms per key, mixed lookups and sentences)

| change | last key → first words | → done |
|---|---|---|
| baseline (adaptive pause + pre-reading) | 457 ms | 1.26 s |
| + speculative translation at half the pause (`?s=1`) | ~600 ms (worse) | 1.29 s |
| + terse lookup notes (≤ 6 words, the default now) | 458 ms | 0.89 s |

Speculation (`/api/speculate`: start the translation hidden at half the pause, hand it over if typing really
stopped) is slower because the pause is already only just longer than normal gaps between keys: it keeps firing
mid-word, holds the server's single slot and blocks the pre-reads.

**Superseded the same evening:** with the faster `gemma-serve.sh` setup, starting it at 60% of the pause wins: 411 → 305 ms
to first words on the real page (two runs each), so it is on by default (`?s=0` turns it off, `?s=0.8` moves it). More
server slots did not help further: all slots share the CPU.

## Screenshots

Paste or drop an image on the page, `tl -c` with an image on the clipboard, or `tl -i file.png`. The text is read first
and shown (on the page it lands in the source box, where it can be corrected), then translated like typed text. Doing
both in one request was faster by ~0.2 s but got words wrong that the model reads and translates correctly separately.
A cropped subtitle takes ~1.5 s to first words, a full screen ~4 s: the image reader runs on the CPU because the GPU has
no room next to the expert cache. Text speed is unaffected. `VISION=0 ./gemma-serve.sh` leaves it out.

## Prompt (2026-12-15)

`eval/prompts/h7-notes-in-input-language.json` is the built-in prompt. Lookup notes are in the language the user typed
(user's choice); that is said in each lookup request, because the rule alone was ignored for Korean words. The rest: v10's dialogue rules (speech level from the line, idioms by
meaning, 걔 instead of 그녀) with the earlier terse lookup rules. Better on dialogue in both the tuned and held-out
sets, same lookup coverage. Known weak spot: "either party" comes out as "both parties" (양 당사자).

## From a phone

https://<your-domain> → Cloudflare Access login (owner's email, one-time code, 30 days) → tunnel `tl` → `tl serve` here.
Needs three things running on the laptop, none but the first survive a reboot by themselves:

    translate/gemma-serve.sh                                      # the model
    translate/tl serve                                            # the page
    cloudflared tunnel --config ~/.cloudflared/tl.yml run tl      # the connection

`tl serve` has no login of its own: never route another hostname to it without an Access application in front.

## The 2-second stall (fixed 2026-12-15)

About one typed lookup in ten took 2.2-2.7 s, mostly short or unusual Korean words. Half-typed fragments (갈, 어ㅉ) made
the model repeat the Korean; the echo guard then retried with thinking on, which changes the START of the prompt, so the
server lost its cached prefix and the next request re-read ~890 tokens. Now a grammar makes English output start with a
Latin letter, the retry is an extra turn with the same settings, and a lone trailing jamo is never translated. Rule:
**nothing tl sends may change the beginning of the prompt** ("selected slot by LRU" in the server log means it did).
With stalls gone the pause is capped at 300 ms (was 450) and the early translation starts at 40% of it.

## Live activity feed (`tl watch`)

`tl serve` also listens on 127.0.0.1:8091 (`-watch`, `""` turns it off) and writes one JSON line per event to whoever is
connected: `pre-read`, `guess`, `guess-drop`, `ask` (guess = none/running/ready), `answer`, `cancelled`, `error`, and
`page` (sent by the page: key gaps, pause, and ms from the last key to request/first words/done). It contains the text
typed. Nothing is stored; events are dropped when nobody listens or a listener is too slow, and the page only reports
while someone is connected. The port has no login: never put it behind the tunnel.

    tl watch                      # readable
    tl watch -json >> typing.jsonl  # save it, for tuning the pauses
    nc 127.0.0.1 8091             # plain TCP works too

## Spanish (2026-12-15)

Korean, English and Spanish, any pair. On the page, the top bar is `[from] ⇄ [to]` (tap for a list); languages, mode and speech level are remembered per browser (localStorage `tl-opts`);
CLI: `-s` into Spanish, `-from es|en|ko`. `direction()` in `lang.go` decides:

- Hangul always counts as Korean, so a chosen pair with Korean works both ways.
- English and Spanish share an alphabet: the choice wins. On auto, text is Spanish only when something clearly says so
  (¿ ¡ ñ á í ó ú, common Spanish words); unaccented single words (red, pan) count as English. Checked: 0 of 440 eval
  texts and 20 of 47,553 English dictionary words (names: Luna, Chico) are taken for Spanish.
- The system prompt and examples still only mention Korean and English, so those requests are unchanged. The request line
  asks for Spanish (`request()` in `prompt.go`). Keep it short: each extra token costs 3-8 ms.
- `eval/spanish.py` prints outputs to read. Known gap: some Korean words looked up into Spanish come back in English
  (배, 눈치, 현타: 3 of 23).

## When an answer is shown (2026-12-16; replaces the pre-reading and speculation described above)

The page sends every change of the text at once and cancels the previous request. The answer is held back until typing
seems over: 100 ms after the last key if the text looks finished, otherwise up to twice the typist's usual gap (300-500 ms).
Enter and pasted text show at once. `/api/prefill` and `/api/speculate` are gone.

- "Looks finished" is the model's own probability that a line break or sentence punctuation follows the text (버찌 0.999,
  버 0.0001; AUC 0.94-0.99 on 101 texts). Our server patch (`probe_tail`, image qwen4-fast:v5,
  `qwen4-combined2/finished-probe.patch`) reports it with the first output, at no cost. Other servers: the long pause.
- `--swa-full` + a 4096 context: only the changed tokens are read per key (first words 204 -> 53 ms).
- Tried and dropped (perfsweep/spec, `simtl` is the simulator): pre-reading (blocks the model just when the translation could
  start), a separate "finished?" request (+100 ms), two server slots (the cached prompt gets lost), translating the model's
  guess of the rest of the text (right in under a fifth of cases with one character to go).
- Real browser, same texts and key timings, before -> after: 120 ms keys: first words 327 -> 102 ms, done 494 -> 275,
  wrong results shown per text 0.68 -> 0.82; 260 ms keys: 329 -> 104, 488 -> 261, 4.47 -> 2.35.
- Known slow cases (~500 ms): 눈, petty, 화난 고양이: the model expects more to follow.

## Server tuning (2026-12-16)

About 100 runs of a typing benchmark (`../perfsweep/tune`: `sweep.sh` + `bench.py`, results in `results*.jsonl`).
Old -> new `gemma-serve.sh` defaults: each key 56 -> 51 ms (slowest tenth 104 -> 89), after a cancelled request 95 -> 84 ms,
sentence done 482 -> 460 ms. Batch 512 makes room for a 2600 MiB expert cache, the CPU computes 98% of the cache misses,
one thread is pinned to each core (also better with a video-like load running), cache uploads run in the foreground.

- **Do not raise the cache to 2800.** It starts, but GPU memory use grows while running and it crashed (out of memory).
- No help: other thread counts (24 is twice as slow), longer or no drafting, Q4 draft model, other layer splits, KV f16,
  polling, priority, checkpoints/prompt cache off, backend sampling, the fork's other switches.
- Quality: held-out sets equal. On the 25 tuned lookups coverage is 87 instead of 92: same meanings in other words that the
  keyword scorer does not list. 8 minutes / 2,782 mixed requests: no crash, GPU memory flat.
- Not tested: the laptop's power profile (was "balanced").

## Korean to Spanish answered in English (fixed 2026-12-16)

"괴뢰" came back as "puppet": all Korean word examples answer in English, and 13 of 81 Korean words (`eval/spanish_words.py`)
came back wholly or partly in English. Korean to Spanish now has five examples of its own after the shared prefix
(`spanishExamples`, `pairMessages`); other pairs send exactly what they did before (tested). Left: 선배 → "senior", and loanwords.
Cost: the first word after switching to Korean → Spanish takes ~0.6 s, the rest the usual ~55 ms.

## Lookups have a fixed form (2026-12-16)

A looked-up word comes back as at most 4 lines, `so annoying (phrase, slang) — 킹 + 열받네, 장난스러운 말`: word class, register (only if
not neutral), note. A grammar (`lookupGrammar`) enforces it; a note may only be missing when there is a single meaning.
`senses.go` parses the text so far after every token and the gateway sends it as JSON (`"senses"` next to `"t"`); the page
shows a row per meaning. Sentences stay plain text. Copy gives "word — note" lines without the labels.

Why not let the model write JSON: enforcing a form is free, but every character is generated (~12 ms per token). Full answer,
49 words: old lines 285 ms, tagged lines 335, compact JSON 380, JSON 470, JSON with the same fields 620
(`../perfsweep/structured/run.py`). The form is guaranteed, the content is not (쏘다 → "travel, slang").
Typing test before/after: first words 102/104 ms, done 272/317 ms. Old version: `../perfsweep/before-tags`.

## Do the Qwen kernels help Gemma? (2026-12-16)

Measured by switching each off (`../perfsweep/tune/6.txt`, `7.txt`) and with a GPU profile (`../perfsweep/kernels`): no, all within noise.
CPU: our AVX-512 kernels are for IQ3_S/IQ4_XS, Gemma has Q4_K (gate+up, merged) and Q5_1 (down); the fast path skips Q5_1 because
of its per-expert scale, but it gains nothing on Q4_K either, so extending it is not worth it. Free CPU expert math would give
16.3 -> 14.2 ms/token and 50 -> 33 ms for 8 new tokens; that math is mostly limited by memory speed (76 GB/s).
GPU, per token without drafting: 16.0 ms = 12.5 computing (10.4 matrix products) + 0.7 copying + 2.8 idle. The output layer runs at the
memory limit (368 of 372 GB/s). KV rotation (0.94 ms, `LLAMA_ATTN_ROT_DISABLE=1`) and `LLAMA_FA_VEC512=4/16`: no gain in real use.
Only smaller weights would help much (e.g. the 748 MB output layer), which costs accuracy.

## Testing those kernel claims (2026-12-16, later): the 33-token cliff

- **Found: the expert cache was left at 33 tokens** (hard-coded `max_batch` in llama-moe-cache.cpp). Reading 32 new tokens took 78 ms,
  33 took 180. Now `LLAMA_MOE_CACHE_MAX_BATCH` = `GPU_READ_FROM` - 1 = 255 (image v6): 40 tokens 210 -> 90-100 ms, 64: 290 -> 138,
  150: 496 -> 260, 200: 557 -> 371. Short texts, quality (61.5 = 61.5) and GPU memory unchanged; sentences start 181 -> 129 ms.
- CPU kernels (`../perfsweep/kernels/cpu`): new q4_K/q5_1 kernels that unpack weights once for several tokens are up to 57% faster when 4
  tokens share an expert, bit-identical, but change nothing on the real model (tokens mostly pick different experts, so memory speed
  decides). In the source as `GGML_CPU_MOE_BATCH=1`, off.
- GPU: Gemma's experts have scales, so `SKIP_ZERO` was silently off; `=2` allows it. Same output, no gain (the CPU half takes as long).
- Patch: `../qwen4-combined2/gemma-kernels.patch`. Chat (Qwen) has the same limit of 32 and was not tested.

## Typos, edits and dropped requests (2026-12-16)

The page drops a request at every key, but the server noticed only after finishing the chunk it was reading plus one more step (it
checked once a second). Image v7 (`../qwen4-combined2/cancel.patch`) checks every 5 ms and stops between the ~60 pieces of a
computation, keeping what was read before. Next answer after a dropped word 111 -> 59 ms, dropped 40-token sentence 228 -> 89 ms,
half-read long paste 280 -> 89 ms: the same as with an idle server. Only for one slot and text. After 1,458 dropped requests the
quality scores were normal (`../perfsweep/edits/soak.py`, `cancel.py`).

The page: answers and "looks finished" values of this visit are remembered (going back to an earlier text needs no request; the
server cannot tell "finished" again for text it has cached); editing inside the text or deleting several letters waits 180-300 ms
instead of trusting the end of the text. Ten typo scenarios (`../perfsweep/edits/edits.mjs`): final answer 258 -> 193 ms on
average, wrong answers flashed 3.1 -> 2.6. Normal typing unchanged. A single word in translate mode ends at its first translation (`plainStops`).

## Names and titles were held back (2026-12-16)

"michael stevens", "minecraft", "new york", 화난 고양이: the model answered in 50 ms, but the page waited up to 500 ms because the text could
go on (after "michael stevens" the model expects "-" at 98%, which did not count as finished). Image v8 also reports whether the
last word is complete (next comes a space, a dash or another mark; `probe_word`, `../qwen4-combined2/word-probe.patch`). For lookups
the page then waits 1.25 x the usual gap between keys (150 ms or more). Real page, 130 / 250 ms between keys: michael stevens
321 -> 168 / 507 -> 299 ms, about as many wrong flashes as before. Still slow: new york (the model expects "new yorker").
Scripts: `../perfsweep/edits/names.mjs`, `wordend.py`, `policy.py`.

## Korean typos

The model reads tokens, not letters, so a mistyped Korean word was often taken for another one (갈매귀 → "seagull-ghost",
코기리 → "corgi"). `slip.go` looks for the most likely dictionary word one key away on the Korean keyboard and adds
`(typo of "갈매기"?)` to the request; the model decides. Only for a single looked-up Korean word of 2 to 6 syllables that is in
no dictionary (`words/`), 0.3 ms. First meaning right: about 28 → 40 of 45, and 24 → 31 of 40 fresh typos; slang and names
(국룰, 최애, 아이유) keep their meaning. Telling the model in the prompt that words may be misspelled did not help, and
English typos are read correctly anyway. Tests: `perfsweep/typos`.
The page leaves an answer in place while a new one only repeats it (`repeats` in `web/index.html`).

## Replies to the reader

Given half a word ("Meaning of li", "t"), the model sometimes answers the reader ("죄송합니다. 요청하신…") instead of translating: 27 of
249 half-typed texts. `decline.go` recognises the start of such a reply before anything is shown; the text is then sent once more as a
plain translation, and if that is another such reply there is no answer (the page clears the old one). Lookup words and notes have a
longest length in the grammar: without it one apology was followed by dashes for seconds. Tests: `perfsweep/typos/prefixes.py`.

## Where the hardware sits idle (2026-12-16)

- While generating (no drafting, saved profile): GPU idle 2.8 of 16.0 ms per token: 1.4 waiting before the copy of the CPU's results
  (28 layers x 50 us), 0.3 between tokens, 1.1 in many pauses of a few us. Closing all of it: at most ~21% faster generation.
- Between requests (`../perfsweep/kernels/rest.py`, `rest_long.py`): up to 12 s of rest costs nothing (GPU stays at 2340 MHz). After 30 or
  90 s it is at 180 MHz and first words take 64-65 ms instead of 55. Not worth a wake-up call: typing already sends requests.
