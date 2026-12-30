import hashlib,json,re,numpy,soundfile,sys
from script import CHAPTERS
from kokoro import KPipeline
P=[]
for i,c in enumerate(CHAPTERS,1):
    P.append((f"{i}-intro",c["intro"])); P+= [(l[1]+("" if j==0 else "-2"),p.strip()) for l in c["lines"] for j,p in enumerate(l[2].split("|"))]
    if c.get("end"): P.append((f"{i}-end",c["end"]))
try: made=json.load(open("made.json"))
except Exception: made={}
sp=KPipeline(lang_code="a",repo_id="hexgrad/Kokoro-82M")
for k,s in P:
    said=re.sub(r"A\.I\. (?=[A-Z])|A\.I\.$","AI. ",s).strip().replace("A.I.","AI").replace("I read it, and","I [read](/ɹˈid/) it, and").replace("press: use in","press: [use](/jˈuz/) in").replace("use from other","[use](/jˈuz/) from other").replace("DuckDB","Duck D B").replace("ChatGPT","Chat G P T")
    m=hashlib.sha256(said.encode()).hexdigest()[:12]
    if made.get(k,{}).get("m")==m: continue
    x=numpy.concatenate([p.audio for p in sp(said,voice="am_adam",speed=0.9)])
    h=numpy.flatnonzero(numpy.abs(x)>0.01); x=x[max(0,h[0]-1200):h[-1]+2400]
    l=numpy.sqrt(numpy.mean(x[numpy.abs(x)>0.01]**2)); x=x*min(0.12/l,0.95/numpy.abs(x).max())
    soundfile.write(f"audio/{k}.wav",x,24000); made[k]={"m":m,"s":round(len(x)/24000,2)}
json.dump(made,open("made.json","w"),indent=0); print(len(P),"lines",round(sum(made[k]["s"] for k,_ in P)),"s")
