#!/usr/bin/env python3
"""Spanish: print every output to read (no scores). usage: spanish.py [path-to-tl]"""
import subprocess, sys
TL = sys.argv[1] if len(sys.argv) > 1 else '../tl'
SETS = {
 ('es','en'): ["No me tomes el pelo, que hoy no estoy para bromas.", "¿Qué onda, güey? ¿Vamos por unas chelas?", "Se me fue el santo al cielo y perdí el tren.", "Ni de coña voy a pagar eso.", "Me cae mal, pero hay que reconocer que tiene razón.", "Ojalá hubieras estado ahí.", "Estimado cliente: su pedido será entregado el martes 14.", "donde esta el bano"],
 ('en','es'): ["Come on, it's a piece of cake. You've got this.", "I'm swamped this week, so let's push the call to Monday.", "She's got a lot on her plate right now.", "Are you kidding me? Get out of here!", "Please submit the form before the deadline.", "He ghosted me after two dates.", "Are you coming or not?"],
 ('ko','es'): ["걔 발 진짜 넓잖아. 걔한테 물어봐.", "잘 먹겠습니다!", "오늘 회의는 3시로 미뤄졌습니다.", "왜 이렇게 늦었어? 한참 기다렸잖아."],
 ('es','ko'): ["No me tomes el pelo.", "¿Por qué tardaste tanto? Llevo una hora esperando.", "Le agradecemos su paciencia.", "¡Qué vergüenza! Trágame tierra."],
}
WORDS = {
 ('es','en'): ["banco","red","chulo","coger","madrugada","sobremesa","vale","tío","me da igual","echar de menos","estrenar","ahorita","friolero","muñeca","gato"],
 ('en','es'): ["bank","spring","cringe","awkward","date","low-key","hang out","cat"],
 ('ko','es'): ["눈","눈치","대박","고양이"],
 ('es','ko'): ["banco","madrugada","te quiero","gato"],
}
FLAG = {'en':'-e','ko':'-k','es':'-s'}
for group in (SETS, WORDS):
    for (a,b), items in group.items():
        print(f'== {a} → {b}')
        for s in items:
            r = subprocess.run([TL,'-v','-from',a,FLAG[b],s], capture_output=True, text=True)
            ms = r.stderr.split('first words ')[-1].split(' ·')[0] if 'first words' in r.stderr else r.stderr
            print(f"  {s}\n     {r.stdout.strip().replace(chr(10),chr(10)+'     ')}   [{ms}{' REDONE' if 'redone' in r.stderr else ''}]")
