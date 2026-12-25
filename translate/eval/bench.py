import json,subprocess,re,sys,os
sys.path.insert(0,os.path.dirname(__file__))
from chrf import chrf
ev=json.load(open(os.path.join(os.path.dirname(__file__),'evalset.json')));rows=[]
for e in ev:
    p=subprocess.run([os.path.join(os.path.dirname(__file__),'..','tl'),'-v',e['text']],capture_output=True,text=True)
    m=re.search(r'first words ([\d.]+)(ms|s) · done ([\d.]+)(ms|s).*?(redone)?',p.stderr)
    f=float(m[1])/(1000 if m[2]=='ms' else 1);t=float(m[3])/(1000 if m[4]=='ms' else 1)
    rows.append(dict(e,out=p.stdout.strip(),ttft=f,total=t,retry='redone' in p.stderr,chrf=chrf(p.stdout.strip(),e['ref'])))
for d in ('ko','en'):
    r=[x for x in rows if x['src']==d]
    print(f"{d}->: chrF {sum(x['chrf'] for x in r)/len(r):.1f}  first words median {sorted(x['ttft'] for x in r)[6]*1000:.0f}ms max {max(x['ttft'] for x in r)*1000:.0f}ms  done median {sorted(x['total'] for x in r)[6]*1000:.0f}ms  retries {sum(x['retry'] for x in r)}")
for x in rows:
    if x['src']=='en': print(round(x['chrf']),x['out'])
json.dump(rows,open(os.path.join(os.path.dirname(__file__),'last-run.json'),'w'),ensure_ascii=False,indent=1)
