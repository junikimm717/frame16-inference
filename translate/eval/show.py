#!/usr/bin/env python3
"""Print outputs of several runs side by side: show.py out-a.json out-b.json ... [--set media]"""
import json, sys
files = [f for f in sys.argv[1:] if not f.startswith('--')]
sets = [s.split('=')[1] for s in sys.argv[1:] if s.startswith('--set=')] or ['media', 'lookups']
runs = [json.load(open(f)) for f in files]
for i, r in enumerate(runs[0]):
    if r['set'] not in sets: continue
    print(f"## [{i}] {r['set']} {r.get('src', r.get('to'))}: {r['text']}   ref: {r.get('ref', '')}")
    for f, run in zip(files, runs):
        print(f"  {f.split('out-')[-1][:-5]:>14}: " + run[i]['out'].replace('\n', ' | '))
