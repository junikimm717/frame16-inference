#!/usr/bin/env python3
"""Does X -> Spanish really answer in Spanish? usage: spanish_words.py [path-to-tl] [-v]
A line counts as English when the part before " — " has a word that is in the English but not the Spanish hunspell-like
list below; it is only a filter, read the printed answers."""
import subprocess, sys, re, statistics as st
TL=sys.argv[1] if len(sys.argv)>1 and sys.argv[1][0]!='-' else '../tl'
KO="""괴뢰 남조선 꼭두각시 눈 눈치 대박 고양이 배 차 말 버찌 갈매기 두더지 답답하다 킹받네 어쩔티비 꼰대 갑분싸 억울하다 서운하다 정 한 효도 회식 눈치없다 애교 오빠 선배 막내 짜증나 귀찮아 아이고 화이팅 수고하셨습니다 잘자 배신자 독재자 간첩 반역자 포로 휴전 통일 북한 선전 숙청 동무 인민 쿠데타 계엄령 탄핵 검찰 국회 화난고양이 시원하다 썸 치맥 내로남불 노답 꿀잼 헐 존버 먹방 소름 사이다 고구마 삐지다 쩔어 어이없네 망했다 남조선괴뢰 인형 허수아비 앞잡이""".split()+['남조선 괴뢰','화난 고양이','발이 넓다','눈이 높다','식은 죽 먹기','김칫국 마시다','손이 크다','바람 맞다']
EN="puppet;traitor;bank;spring;cringe;awkward;date;low-key;hang out;cat;petty;seagull;marmalade;salty;spill the tea;break a leg;no cap;ghosted;coup;dictator;stooge;burnout;deadline;whatever;gaslighting;crush;nuts;pitch;bite the bullet;clingy".split(';')
E=set("""the of to a an and or angry puppet puppets so what annoying awesome eye snow cat pear belly boat car tea horse word speech cherry seagull mole stuffy frustrating frustrated upset unfair wronged spy traitor dictator prisoner truce ceasefire unification reunification north south korea korean propaganda purge comrade people coup martial law impeachment prosecution prosecutor assembly refreshing cool hypocrisy hopeless fun goosebumps sweet cute cutesy older brother senior youngest affection love resentment filial piety company dinner tactless good night thanks work stooge doll scarecrow henchman collaborator bribe sulk sulky crazy ridiculous doomed screwed ruined amazing mood killer boomer social cues wit whatever double standard standards cider sweet potato mukbang fighting cheer up you my it is jackpot hit huge old fogey times back flow popular picky easy generous stood connected boyfriend flirting chicken beer flirt something bothersome annoyed annoy lazy gross oh no gosh
bank spring awkward date petty salty crush nuts pitch clingy deadline burnout hang out""".split())-set('a no bank date plan social motel'.split())
def run(w,src):
    r=subprocess.run([TL,'-v','-from',src,'-s',w],capture_output=True,text=True); m=re.search(r'first words ([\d.]+)ms',r.stderr); return r.stdout.strip(),float(m[1]) if m else None
for src,W in (('ko',KO),('en',EN)):
    bad=[];ms=[]
    run('준비' if src=='ko' else 'ready',src)
    for w in W:
        o,t=run(w,src); ms.append(t or 999); e=False
        for l in o.splitlines():
            h=re.sub(r'\([^)]*\)|"[^"]*"','',l.split(' — ')[0]).lower(); x=re.findall(r"[a-záéíóúñü]+",h)
            e|=bool(x) and not re.search('[áéíóúñü]',h) and any(y in E for y in x)
            if not x: e=True
        if e: bad.append(w)
        if '-v' in sys.argv or e: print(('!! ' if e else '   ')+w+' → '+o.replace('\n',' | '))
    print(f'{src} → es: {len(bad)} of {len(W)} flagged, first words {st.median(ms):.0f} ms')
