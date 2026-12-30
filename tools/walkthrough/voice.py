# Every line at the moment its caption came on
import json, subprocess, numpy, soundfile, pathlib, os
D=pathlib.Path(os.environ['FILM']); lines=[l['id'] for c in json.loads((D/'script.js').read_text().split('window.WALKTHROUGH =',1)[1]) for l in c['lines']]
marks=json.load(open('marks.json')); assert len(marks)==len(lines)==37,(len(marks),len(lines))
total=int(open('total.txt').read())/30; track=numpy.zeros(int(total*24000))
for (_,t),i in zip(marks,lines):
    subprocess.run(['afconvert','-f','WAVE','-d','LEI16@24000',D/f'audio/{i}.m4a','one.wav'],check=True); x,_=soundfile.read('one.wav'); a=int((t/1000+.15)*24000); track[a:a+len(x)]+=x[:len(track)-a]
soundfile.write('voice.wav',track,24000); subprocess.run(['afconvert','-f','m4af','-d','aac@48000','-b','128000','voice.wav','voice.m4a'],check=True); print(total,'s, loudest',abs(track).max())
