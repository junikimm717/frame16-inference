#!/usr/bin/env python3
"""Quick probe: probe.py prompt.json [file.json|-] -- runs a few items. Items: 'L:e:눈' lookup to en, 'T:k:text' translate to ko."""
import json, os, subprocess, sys
HERE = os.path.dirname(os.path.abspath(__file__))
p = sys.argv[1]; items = sys.argv[2:]
env = dict(os.environ, TL_PROMPT=os.path.abspath(p))
for it in items:
    kind, d, text = it.split(':', 2)
    flags = ['-lookup' if kind == 'L' else '-sentence', '-' + d]
    o = subprocess.run([os.path.join(HERE, '..', 'tl'), *flags, text], capture_output=True, text=True, env=env).stdout.strip()
    print(f"{text:40} | " + o.replace('\n', ' | '))
