"""Filmed beats + spoken lines -> for each chapter one list of events in seconds, that stage.html can draw at any moment."""
import json,re,numpy,soundfile
from script import CHAPTERS,STAGES
T="../take/takes/"; made=json.load(open("made.json")); K=1664/1440
def beat_ops(take,beat):
    r=[]; w=""
    for t in take.split("+"):
        b=next(b for b in json.load(open(f"{T}{t}/take.json")) if b["id"]==beat); w=b.get("where") or w
        for o in b["ops"]:
            o=dict(o)
            if "img" in o: o["img"]=f"{t}/{o['img']}"
            r.append(o)
    if take=="3k":  # the click was filmed one take earlier, before the answer of an earlier try stood there
        a=[dict(o) for o in next(b for b in json.load(open(T+"3j/take.json")) if b["id"]=="s-try")["ops"]]
        i=next(i for i,o in enumerate(a) if "click" in o); j=next(i for i,o in enumerate(r) if "click" in o)
        for o in a:
            if "img" in o: o["img"]="3j/"+o["img"]
        r=a[:i+1]+r[j+1:]
    return r,w
def caps(text,a,secs):
    parts=[]
    for s in re.split(r"(?<=[.!?:])\s+(?=[A-Z])",re.sub(r"A\.I\. (?=[A-Z])|A\.I\.$","AI. ",text).strip().replace("A.I.","AI")):
        while len(s)>96:
            c=[m.end() for m in re.finditer(r"[,:;]\s",s[:96])] or [s.rfind(" ",0,96)+1]; parts.append(s[:c[-1]].strip()); s=s[c[-1]:]
        if parts and len(parts[-1])+len(s)<70 : parts[-1]+=" "+s
        else: parts.append(s)
    n=sum(len(p)+8 for p in parts); out=[]
    for p in parts:
        d=secs*(len(p)+8)/n; out.append([round(a,3),round(a+d,3),p]); a+=d
    return out
MOVE_REST=0.6
for n,c in enumerate(CHAPTERS,1):
    t=0.0; ev=[]; voice=[]; cap=[]; here=[]; ptr=[720.,460.]
    intro=made[f"{n}-intro"]["s"]; voice.append([0.7,f"{n}-intro"]); cap+=caps(c["intro"],0.7,intro); t=0.7+intro+0.7; card=t; last=None
    ptime=t
    for take,beat,say,*w2 in c["lines"]:
        ops,w=beat_ops(take,beat); first,_,second=say.partition("|"); say=first.strip(); second=second.strip(); v=made[beat]["s"]; start=t; voice.append([round(t+0.25,3),beat]); cap+=caps(say,t+0.25,v)
        if not here or here[-1][1]!=w: here.append([round(t,3),w])
        need=v+0.25+(0.1 if second else 0.55)
        # the picture the second half of the line talks about: after the wait, or after the last click
        cut=None
        if second:
            cut=max([i for i,o in enumerate(ops) if o.get("busy") is False] or [i for i,o in enumerate(ops) if "click" in o])
            before=ops[:cut+1]
        # how long it takes by itself; typing and scrolling may go up to three times as fast
        fixed=sum(max(o["secs"],0.55) if "move" in o else 0.42 if "click" in o else o.get("fade",0) if "img" in o and "secs" not in o else o["secs"] if "ring" in o and o["ring"] else 0 for o in ops)
        run=sum(o["secs"] for o in (ops[:cut+1] if second else ops) if "img" in o and "secs" in o)
        tail=1.5 if not second else -0.4
        if second: fixed=sum(max(o["secs"],0.55) if "move" in o else 0.42 if "click" in o else o.get("fade",0) if "img" in o and "secs" not in o else o["secs"] if "ring" in o and o["ring"] else 0 for o in before)
        speed=min(1,max(1/3,(need-fixed-tail)/run)) if run else 1
        rests=[i for i,o in enumerate(ops) if o.get("rest") and (not second or i<=cut)]; base=fixed+run*speed+sum(0.15 for _ in rests); extra=max(0,need-base-tail)
        clicks=[i for i,o in enumerate(ops) if "click" in o]
        each=extra*(1 if second else 0.62 if clicks and rests and clicks[-1]>rests[-1] else 0.85)/len(rests) if rests else 0
        busy=None
        two=None
        for i,o in enumerate(ops):
            if second and i==cut+1 : two=t
            if "part" in o: continue
            if "img" in o:
                if o["img"]!=last: ev.append(["img",round(t,3),o["img"],0.22 if o.get("fade") else 0 if "secs" in o else 0.22]); last=o["img"]
                d=o["secs"]*speed if "secs" in o else o.get("fade",0)
                if "drag" in o: ev.append(["move",round(t,3),round(t+d,3),[*ptr],o["drag"]]); ptr=o["drag"]
                t+=d
            elif "move" in o:
                d=max(o["secs"],0.55); ev.append(["move",round(t,3),round(t+d,3),[*ptr],o["move"]]); ptr=o["move"]; t+=d
            elif "click" in o: ev.append(["click",round(t+0.1,3),o["click"]]); t+=0.42
            elif "ring" in o:
                ev.append(["ring",round(t,3),o["ring"]]); t+=o["secs"] if o["ring"] else 0
            elif o.get("rest"): t+=0.15+(each if i in rests else 0)
            elif "busy" in o:
                if o["busy"]: busy=t
                elif busy is not None:
                    if o.get("took",0)>=3 : ev.append(["busy",round(busy,3),round(max(t,busy+1.3),3),round(o["took"])])
                    busy=None
        if second:
            a=max(two if two is not None else t,start+0.25+v+0.2)+(0.25 if any("busy" in o for o in ops) else 0.35); z=made[beat+"-2"]["s"]; voice.append([round(a,3),beat+"-2"]); cap+=caps(second,a,z); t=max(t+1.2,a+z+0.6)
            if w2: here.append([round((two or a)+0.2,3),w2[0]])
        else: t=max(t+tail,start+need)
    if c.get("end"):
        k=f"{n}-end"; voice.append([round(t+0.6,3),k]); cap+=caps(c["end"],t+0.6,made[k]["s"]); out=t; t+=0.6+made[k]["s"]+2.2
    else: out=t; t+=0.0
    json.dump(dict(n=n,title=c["title"],lead=c["lead"],stages=STAGES,card=round(card,3),out=round(out,3),end=round(t,3),last=bool(c.get("end")),kicker=c.get("kicker",f"CHAPTER {n} OF 6"),bye=c.get("bye",["THE WHOLE LOOP","Start with one small task","Bring it in, teach it, set its limits, prove it works, and let it run. Every step you saw is in Dagster Designer."]),ev=ev,cap=cap,here=here,fps=30),open(f"c{n}.json","w"))
    x=numpy.zeros(int(t*24000)+24000,dtype="float32")
    for at,k in voice:
        y,_=soundfile.read(f"audio/{k}.wav",dtype="float32"); a=int(at*24000); x[a:a+len(y)]+=y
    soundfile.write(f"c{n}.wav",x[:int(t*24000)],24000)
    print(n,round(t,1),"s;",len(ev),"events; busy",[e[1:] for e in ev if e[0]=="busy"])
