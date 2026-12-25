#!/usr/bin/env python3
"""Score tl on all eval sets, optionally with a prompt file.

  python3 eval/run.py [--prompt eval/prompts/X.json] [--tl path/to/tl] [--label NAME] [--out results.jsonl]

Sets: evalset.json (24 general sentences), media.json (40 TV/film dialogue lines): chrF vs reference per
direction. lookups.json (25 words/phrases): sense coverage (share of the expected senses found), format
(lines "<translation> — <note>" or a bare translation, at most 4 lines), note language (notes in the output
language). Latency: medians of first words / done from tl -v. Prints one summary line and appends it as JSON
to --out (default eval/results.jsonl)."""
import argparse, json, os, re, statistics as st, subprocess, sys, time
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from chrf import chrf

ap = argparse.ArgumentParser()
ap.add_argument('--prompt'); ap.add_argument('--tl', default=os.path.join(HERE, '..', 'tl'))
ap.add_argument('--label'); ap.add_argument('--out', default=os.path.join(HERE, 'results-heldout.jsonl'))
ap.add_argument('--sets', default='heldout'); ap.add_argument('--lookups', default='heldout-lookups.json')
ap.add_argument('--keep-outputs', default=None, help='write all outputs to this file')
a = ap.parse_args()
env = dict(os.environ)
if a.prompt: env['TL_PROMPT'] = os.path.abspath(a.prompt)

def tl(text, *flags):
    p = subprocess.run([a.tl, '-v', *flags, text], capture_output=True, text=True, env=env, timeout=120)
    m = re.search(r'first words ([\d.]+)(ms|s) · done ([\d.]+)(ms|s)', p.stderr)
    f = t = None
    if m:
        f = float(m[1]) / (1000 if m[2] == 'ms' else 1); t = float(m[3]) / (1000 if m[4] == 'ms' else 1)
    if p.returncode != 0: print('tl failed:', p.stderr[-300:], file=sys.stderr)
    return p.stdout.strip(), f, t

tl('warm', '-e')  # read a changed prompt prefix once, outside the timings
outs = []; res = {}
firsts, dones = [], []
for name in tuple(a.sets.split(',')):
    rows = json.load(open(os.path.join(HERE, name + '.json')))
    by = {'ko': [], 'en': []}
    for r in rows:
        o, f, t = tl(r['text'], '-sentence', '-e' if r['src'] == 'ko' else '-k')
        by[r['src']].append(chrf(o, r['ref'])); outs.append({'set': name, **r, 'out': o})
        if f: firsts.append(f); dones.append(t)
    res[name + '_ko2en'] = round(st.mean(by['ko']), 1); res[name + '_en2ko'] = round(st.mean(by['en']), 1)

def script(s):
    h = len(re.findall(r'[가-힣]', s)); l = len(re.findall(r'[A-Za-z]', s))
    return 'ko' if h > l else 'en' if l > h else None
cov, fmt, notelang = [], [], []
for r in json.load(open(os.path.join(HERE, a.lookups))):
    o, f, t = tl(r['text'], '-lookup', '-e' if r['to'] == 'en' else '-k')
    if f: firsts.append(f); dones.append(t)
    low = o.lower()
    cov.append(sum(any(k.lower() in low for k in alts) for alts in r['senses']) / len(r['senses']))
    lines = [l for l in o.splitlines() if l.strip()]
    ok = 1 <= len(lines) <= 4 and (len(lines) == 1 or all(' — ' in l for l in lines))
    fmt.append(1.0 if ok else 0.0)
    notes = [l.split(' — ', 1)[1] for l in lines if ' — ' in l]
    if notes:
        notelang.append(sum(script(re.sub(r'\([^)]*\)|"[^"]*"|“[^”]*”', '', n)) in (r['to'], None) for n in notes) / len(notes))
    outs.append({'set': 'lookups', **r, 'out': o})
res['lookup_coverage'] = round(100 * st.mean(cov), 1)
res['lookup_format'] = round(100 * st.mean(fmt), 1)
res['lookup_note_lang'] = round(100 * st.mean(notelang), 1) if notelang else None
res['first_ms'] = round(1000 * st.median(firsts)); res['done_ms'] = round(1000 * st.median(dones))
res['label'] = a.label or (os.path.basename(a.prompt) if a.prompt else 'built-in'); res['ts'] = time.strftime('%F %T')
print(json.dumps(res, ensure_ascii=False))
with open(a.out, 'a') as f: f.write(json.dumps(res, ensure_ascii=False) + '\n')
if a.keep_outputs:
    json.dump(outs, open(a.keep_outputs, 'w'), ensure_ascii=False, indent=1)
