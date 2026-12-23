#!/usr/bin/env python3
"""Discrete-event comparison of slot policies. Runs the real AIMD functions on an
in-memory settings table and a virtual clock. No files, no traffic. The cloud model is
an assumption (see README), so read the numbers as a comparison, not as a forecast."""
import importlib.util,random,sqlite3,sys
from importlib.machinery import SourceFileLoader
from pathlib import Path
sys.dont_write_bytecode=True
def load():
    l=SourceFileLoader("gemini_cli",str(Path(__file__).resolve().parent.parent/"scripts/gemini"))
    m=importlib.util.module_from_spec(importlib.util.spec_from_loader("gemini_cli",l)); l.exec_module(m)
    m.db=sqlite3.connect(":memory:",isolation_level=None); m.db.row_factory=sqlite3.Row
    m.db.execute("CREATE TABLE settings(k TEXT PRIMARY KEY,v INTEGER NOT NULL)")
    return m
def service(rng):
    # Piecewise fit of the measured quantiles: p10 36, p50 119, p90 863, max 1761 seconds.
    q=[(0,20),(.1,36),(.5,119),(.9,863),(1,1761)]; u=rng.random()
    for (a,x),(b,y) in zip(q,q[1:]):
        if u<=b: return x+(y-x)*(u-a)/(b-a)
def run(policy,external,seed,hours=6,send=10,lag=20):
    """external(t): cloud slots used by something this queue cannot see."""
    g=load(); g.put("limit",{"limit30":14,"fixed12":12,"v2":12}[policy]); cap=30 if policy=="limit30" else 12
    rng=random.Random(seed); t=0.0; tasks=[]; done=lost=refused=0; retry=[]; free=0.0
    while t<hours*3600:
        for x in [x for x in tasks if x["seen"]<=t]:
            tasks.remove(x); running=sum(not y["rej"] for y in tasks)
            if x["rej"]:
                refused+=1
                if policy=="v2": g.on_task_limit(x["sent"],t,running)
                else: lost+=1               # Previous behaviour: delivered as "completed".
            else:
                done+=1
                if policy=="v2": g.on_task_accepted(x["sent"],t,running)
        room=len(tasks)<(int(g.window(t)) if policy=="v2" else cap)
        if t>=free and room and not (policy=="v2" and g.cooldown_left(t)):
            free=t+send; cloud=sum(not y["rej"] and y["end"]>t for y in tasks)+external(t)
            rej=cloud>=15; d=0 if rej else service(rng)
            tasks.append(dict(sent=t,rej=rej,end=t+d,seen=t+d+lag))
        t+=5
    return done/hours,refused/hours,lost/hours
def main():
    worlds={"quota all ours":lambda t:0,"5 slots used elsewhere":lambda t:5,"bursts: 0 or 11, hourly":lambda t:11 if int(t//3600)%2 else 0}
    print(f"{'cloud':26}{'policy':10}{'real done/h':>12}{'refused/h':>11}{'silently lost/h':>17}")
    for name,ext in worlds.items():
        for policy in ("limit30","fixed12","v2"):
            r=[run(policy,ext,s) for s in range(6)]
            print(f"{name:26}{policy:10}"+"".join(f"{sum(x[i] for x in r)/len(r):>{w}.1f}" for i,w in ((0,12),(1,11),(2,17))))
if __name__=="__main__": main()
