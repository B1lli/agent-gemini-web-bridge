"""Scheduler v2 tests: python3 -B scheduler.py policy|locks|cleanup|cloud|cap (see run-scheduler)."""
import fcntl,importlib.util,json,multiprocessing,os,random,sqlite3,subprocess,sys,time
from importlib.machinery import SourceFileLoader
from pathlib import Path
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
HOME=Path.home(); ROOT=HOME/".local/state/gemini-ego"
assert "gemini-ego-scheduler." in str(HOME),"refusing to run outside the isolated HOME"
CLI=HERE/"gemini-ego/scripts/gemini"

def load(path=CLI):
    loader=SourceFileLoader("gemini_cli",str(path))
    mod=importlib.util.module_from_spec(importlib.util.spec_from_loader("gemini_cli",loader))
    loader.exec_module(mod)
    return mod

def call(cli,*args,text="",rc=0,timeout=60):
    r=subprocess.run([sys.executable,"-B",str(cli),*args],input=text,text=True,capture_output=True,timeout=timeout,cwd=HOME)
    assert r.returncode==rc,(args,r.returncode,r.stdout,r.stderr)
    return [json.loads(l) for l in r.stdout.splitlines()]

def insert(g,job,project="p",priority=0,status="queued",created=0,**kw):
    f=dict(job=job,project=project,priority=priority,status=status,created=created,updated=created,cid="",message="m",space="s",**kw)
    g.db.execute(f"INSERT INTO jobs({','.join(f)}) VALUES({','.join('?'*len(f))})",[*f.values()])

def policy():
    g=load(); g.init()
    # Hard cap: config refuses, stored legacy values are clamped on read.
    for bad in ("15","30","0"):
        call(CLI,"config","--limit",bad,rc=2)
    assert call(CLI,"config","--limit","14")[0]["limit"]==14
    g.put("limit",30)
    assert g.limit()==14 and call(CLI,"config")[0]["effectiveLimit"]==14
    assert g.HARD_CAP<g.PLATFORM_CAP==15
    print("PASS hard cap: --limit >=15 refused, stored limit=30 clamped to 14")

    # AIMD arithmetic on the real settings table with a fake clock.
    g.put("limit",12); T=1_000_000.0
    assert g.window(T)==12
    assert g.on_task_limit(T-50,T,11) and g.window(T)==10 and g.cooldown_left(T)==60
    for i in range(5):                          # Same congestion event: no further cuts.
        assert not g.on_task_limit(T-40+i,T+5+i,11)
    assert g.window(T+10)==10 and g.cooldown_left(T+10)==50
    assert g.on_task_limit(T+61,T+90,7) and g.window(T+90)==7 and g.cooldown_left(T+90)==120
    g.on_task_accepted(T+20,T+100,5); assert g.window(T+100)==7    # Sent before the cut: no credit.
    g.on_task_accepted(T+95,T+110,0); assert g.window(T+110)==7    # Window mostly unused: no credit.
    n=0
    while g.setting("aimd_window") is not None:
        before=g.window(T+300); g.on_task_accepted(T+250,T+300,int(before)-1); n+=1
        assert g.window(T+300)-before<=1/before+1e-9
    assert 35<=n<=60 and g.window(T+300)==12 and not g.cooldown_left(T+300),n
    print("PASS AIMD: 12->10->7, one cut per epoch, cooldown 60->120s, +1 per window, full recovery after",n,"completions")
    g.put("aimd_cut_at",None)
    for i in range(12): g.on_task_limit(None,T+i,0)
    assert g.window(T+12)==1 and g.cooldown_left(T+11)==600         # Never zero, never above the maximum.
    assert g.window(T+11+g.CONGESTION_TTL)==12                      # Evidence expires.
    assert g.window(T-10)==12 and g.cooldown_left(T-5000)==0        # Clock moved back: no lockout.
    print("PASS AIMD bounds: floor 1, cooldown cap 600s, evidence TTL, clock rollback")

    # Cooldown gates claims, but pollers must keep running or the window never recovers.
    g.db.execute("DELETE FROM settings WHERE k LIKE 'aimd%'")
    now=time.time()
    insert(g,"wait1",created=now)
    g.on_task_limit(None,now,3)
    assert g.claim("wait1")=="queued" and g.has_pending_send() is False
    g.put("aimd_cooldown_until",now-1); assert g.has_pending_send() and g.claim("wait1")=="sending"
    # While a send is actively executing, monitoring stands down; once queued, may_poll is pure and global.
    assert g.may_poll("wait1") is False
    g.db.execute("UPDATE jobs SET status='queued' WHERE job='wait1'")
    insert(g,"run1",status="generating",created=now,polled_at=now-100); insert(g,"run2",status="generating",created=now,polled_at=now-90)
    # may_poll is pure (never consumes polled_at before a real browser observation succeeds).
    assert not g.may_poll("run2") and g.may_poll("run1") and g.may_poll("run1")
    g.mark_polled("run1","","",now-1)
    assert not g.may_poll("run1") and not g.may_poll("run2")  # Global last_monitor_attempt_at enforces POLL_GAP.
    # Age backoff is capped at POLL_AGE_MAX_GAP (180s), so a 5h/13h job is never starved for 40m.
    g.put("last_monitor_attempt_at",now-200)
    g.db.execute("UPDATE jobs SET created=?,polled_at=? WHERE job='run1'",(now-18000,now-190))
    g.db.execute("UPDATE jobs SET created=?,polled_at=? WHERE job='run2'",(now-300,now-50))
    assert g.may_poll("run1") and not g.may_poll("run2")
    g.db.execute("UPDATE jobs SET polled_at=? WHERE job='run1'",(now-100,))
    assert not g.may_poll("run1") and g.may_poll("run2")
    print("PASS cooldown blocks sends not polls; may_poll is pure, POLL_GAP is global, age backoff capped at 180s")

    # Exact slot boundary: 13 occupied admits one more, 14 does not. Paused jobs count.
    def full(n,**aimd):
        g.db.execute("DELETE FROM jobs"); g.db.execute("DELETE FROM settings WHERE k LIKE 'aimd%'"); g.put("limit",30)
        for k,v in aimd.items(): g.put(k,v)
        for i in range(n): insert(g,f"a{i}",status="paused" if i==0 else "generating",created=now)
        insert(g,"next",created=now); return g.claim("next")
    assert full(13)=="sending" and full(14)=="queued" and full(20)=="queued"
    cut=dict(aimd_cut_at=time.time()-100)
    assert full(5,aimd_window=6,**cut)=="sending" and full(6,aimd_window=6,**cut)=="queued" and full(6,aimd_window=6.9,**cut)=="queued"
    print("PASS slot boundary: 13->14 admitted, 14 full, paused counts, shrunken window enforced")

    # Fairness. The old order (priority DESC, seq) is the negative control.
    made={}
    def drain(pick,seconds=7200):
        """One caller keeps the queue full at priority 15. When does each priority-0 job run?"""
        jobs=[dict(job=f"v{i}",project="victim",priority=0,created=0.0,seq=i) for i in range(3)]; seq=10; running=[]; ran={}
        for t in range(0,seconds,30):
            while sum(j["project"]=="greedy" for j in jobs)<5:
                jobs.append(dict(job=f"g{seq}",project="greedy",priority=15,created=float(t),seq=seq)); seq+=1
            running=[r for r in running if r[0]>t]
            if len(running)<12:
                held={}
                for _,p in running: held[p]=held.get(p,0)+1
                j=pick(jobs,held,t); jobs.remove(j); running.append((t+480,j["project"])); ran[j["job"]]=t; made[j["job"]]=j["created"]
        return ran
    old=drain(lambda rows,held,now:min(rows,key=lambda r:(-r["priority"],r["seq"])))
    new=drain(g.choose)
    waits=[new.get(f"v{i}",1e9) for i in range(3)]
    assert not any(k.startswith("v") for k in old),"negative control must starve"
    assert max(waits)<=900,waits
    same=drain(lambda rows,held,now:g.choose(rows,{},now))      # Same project: aging alone must suffice.
    last=max(same[f"v{i}"] for i in range(3))
    # The proven bound: only rivals created within 15 points * 60 s may go first.
    assert all(made[k]<=900 for k,t in same.items() if k.startswith("g") and t<last) and last<=1200,last
    greedy=lambda p,age:dict(job="g",project="a",priority=p,created=1000-age,seq=2)
    low=dict(job="l",project="b",priority=0,created=990.0,seq=1)
    assert g.choose([low,greedy(15,0)],{},1000)["job"]=="g"         # Urgent work still goes first.
    assert g.choose([dict(low,created=1000-1201.0),greedy(10**9,0)],{},1000)["job"]=="l"    # Clamped.
    print("PASS fair share: old order starves for 2h, new order serves priority 0 after",waits,"s against a priority-15 flood")

    # Same chat stays strictly ordered whatever the priority.
    g.db.execute("DELETE FROM jobs")
    insert(g,"c1",created=now); insert(g,"c2",priority=20,created=now)
    g.db.execute("UPDATE jobs SET cid='same'")
    assert g.next_job(now)["job"]=="c1"
    g.db.execute("UPDATE jobs SET not_before=? WHERE job='c1'",(now+60,)); assert g.next_job(now) is None
    print("PASS same-chat order survives priority and backoff")

def _contend(args):
    mode,seed=args
    g=load(); bad=0; got=0; guard=ROOT/"critical"
    end=time.time()+4
    while time.time()<end:
        if mode=="v2": cm=g.worker_lock(7)
        else: cm=naive(ROOT/"worker-7")
        with cm as owned:
            if not owned: continue
            got+=1
            try: fd=os.open(guard,os.O_CREAT|os.O_EXCL)
            except FileExistsError: bad+=1; continue
            time.sleep(.0003); os.close(fd); os.unlink(guard)
    return got,bad

from contextlib import contextmanager
@contextmanager
def naive(path):
    """Negative control: unlink on release without the inode re-check."""
    f=path.open("a")
    try: fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError: f.close(); yield False; return
    try: yield True
    finally: path.unlink(missing_ok=True); f.close()

def locks():
    ctx=multiprocessing.get_context("fork")
    res={}
    for mode in ("v2","naive"):
        with ctx.Pool(8) as pool: r=pool.map(_contend,[(mode,i) for i in range(8)])
        (ROOT/"critical").unlink(missing_ok=True)
        res[mode]=(sum(x[0] for x in r),sum(x[1] for x in r))
    assert res["v2"][0]>50 and res["v2"][1]==0,res
    assert res["naive"][1]>0,("negative control did not fail",res)
    assert not list(ROOT.glob("worker-*"))
    print("PASS worker lock: v2",res["v2"][0],"holds with 0 overlaps, naive unlink overlaps",res["naive"][1],"times, no files left")

def cleanup():
    g=load(); g.init(); now=time.time()
    for i,st in enumerate(("completed","failed","closed","cancelled","queued","generating","paused","sending","uncertain","completed","completed","completed"),1):
        insert(g,f"j{i}",status=st,created=now)
        if i!=12: (ROOT/f"worker-{i}").touch()
    (ROOT/"worker-11").write_text("data"); (ROOT/"worker-12").symlink_to(ROOT/"jobs.sqlite3")
    (ROOT/"worker-999").touch(); (ROOT/"worker-abc").touch()
    held=(ROOT/"worker-10").open("a"); fcntl.flock(held,fcntl.LOCK_EX)
    tool=CLI.with_name("cleanup-worker-locks")
    names=lambda:{p.name for p in ROOT.glob("worker-*")}
    before=names(); dry=call(tool)[0]
    assert dry["removable"]==4 and names()==before,dry
    done=call(tool,"--apply")[0]
    assert done["removed"]==4 and before-names()=={"worker-1","worker-2","worker-3","worker-4"},(done,names())
    assert done["kept_locked"]==1 and done["kept_active_job"]==5 and done["kept_unexpected_file"]==2 and done["kept_unknown_job"]==1
    assert "removed" not in call(tool,"--apply")[0]
    held.close(); assert call(tool,"--apply")[0]["removed"]==1 and (ROOT/"jobs.sqlite3").stat().st_size
    print("PASS cleanup: dry run, only finished+unlocked+empty files, symlink/data/unknown kept, idempotent")

def fast(**consts):
    """A copy of the CLI with short timers. Production timers have no runtime override."""
    d=HERE/("fast-"+sys.argv[1]); d.mkdir(); text=CLI.read_text()
    for k,v in consts.items():
        import re
        text,n=re.subn(rf"(?m)^{k}=[^ \n]+",f"{k}={v}",text); assert n==1,k
    (d/"gemini").write_text(text); (d/"browser.js").write_text(""); return d/"gemini"

def quiet(timeout=8):
    end=time.time()+timeout
    while list(ROOT.glob("worker-*")) and time.time()<end: time.sleep(.1)
    return [p.name for p in ROOT.glob("worker-*")]

def events(): return [l.split()[1:] for l in (HOME/"events").read_text().splitlines()]

def cloud():
    # Upgrade in place from the schema and settings of the version before this one.
    old=sqlite3.connect(ROOT/"jobs.sqlite3")
    old.executescript("""CREATE TABLE settings(k TEXT PRIMARY KEY,v INTEGER NOT NULL); INSERT INTO settings VALUES('limit',12);
      CREATE TABLE jobs(seq INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT UNIQUE, project TEXT, priority INTEGER,cid TEXT, turn TEXT, status TEXT,
      message TEXT, fingerprint TEXT, sent TEXT, result TEXT,created REAL, updated REAL, space TEXT, attachments TEXT, download_dir TEXT);
      INSERT INTO jobs(job,project,priority,cid,status,created,updated) VALUES('ancient','p',0,'c','completed',1,1);"""); old.close()
    stub=HOME/"bin/ego-browser"; stub.write_text(stub.read_text().replace("(.8 if","(2 if"))
    g=fast(COOLDOWN_BASE=.4,COOLDOWN_MAX=3,THROTTLE_RETRIES=8,POLL_GAP=.5,AGENT_IDLE_MAX=1,UNCLEAR_HOLD=4)
    (HOME/"capacity").write_text("3")
    att=HOME/"pack.zip"; att.write_bytes(b"PAYLOAD")
    N=20
    for i in range(N):
        call(g,"send","--enqueue","--request",f"job{i}",*(["--attach",str(att)] if i%2 else []),text=f"job{i}")
    for i in range(N):
        r=call(g,"job",f"job{i}","--wait","50")[-1]
        assert r["status"]=="completed" and r["reply"]==f"reply:job{i}",r
    ev=events(); runs=[e for e in ev if e[0]=="RUN"]; rej=[e for e in ev if e[0]=="REJ"]
    assert rej,"the cloud must have refused something"
    assert sorted(e[1] for e in runs)==sorted(f"job{i}" for i in range(N)),"every task runs exactly once"
    assert max(int(e[4]) for e in runs)<=3
    print("PASS hidden quota 3, limit 12:",N,"tasks each ran once,",len(rej),"refusals requeued, none delivered as an answer")
    db=sqlite3.connect(ROOT/"jobs.sqlite3")
    assert db.execute("SELECT count(*) FROM jobs WHERE message IS NOT NULL").fetchone()[0]==0
    assert not any((ROOT/"attachments").iterdir())
    log=[json.loads(l) for l in (ROOT/"events.jsonl").read_text().splitlines()]
    hits=[e for e in log if e.get("signal")=="task_limit"]
    assert len(hits)==len(rej) and any(e["effectiveLimit"]<12 for e in hits)
    print("PASS private text and spooled attachments kept for the resend, gone afterwards; events log each refusal")

    (HOME/"capacity").write_text("99"); db.execute("DELETE FROM settings WHERE k LIKE 'aimd%'"); db.commit()
    call(g,"send","--enqueue","--request","popup1",text="popup1"); assert call(g,"job","popup1","--wait","30")[-1]["reply"]=="reply:popup1"
    # New chat starts over in a new chat, a follow-up returns to its own chat, and the caller sees both receipts.
    (HOME/"capacity").write_text("0")
    p=[subprocess.Popen([sys.executable,"-B",str(g),"send",*c,"--request",k,"--wait","30"],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,cwd=HOME) for k,c in (("sharednew",[]),("sharedfollow",["mychat"]))]
    for k,x in zip(("sharednew","sharedfollow"),p): x.stdin.write(k); x.stdin.close()
    end=time.time()+20
    while time.time()<end and len({e[1] for e in events() if e[0]=="REJ" and e[1].startswith("shared")})<2: time.sleep(.05)
    (HOME/"capacity").write_text("99")
    outs=[[json.loads(l) for l in x.stdout.read().splitlines()] for x in p]
    assert all(x.wait()==0 for x in p)
    for lines,k in zip(outs,("sharednew","sharedfollow")):
        sent=[l for l in lines if l["status"]=="sent"]
        assert lines[-1]["reply"]=="reply:"+k and len(sent)>=2 and sent[-1]["turn"]==lines[-1]["turn"]!=sent[0]["turn"],lines
    assert {e[2] for e in events() if e[1]=="sharednew"}=={"-"} and {e[2] for e in events() if e[1]=="sharedfollow"}=={"mychat"}
    print("PASS notice before submission, resend target (new chat vs same chat), new receipt announced")

    # Page trouble before the click: retried by itself, sent once. Permanent trouble ends as failed.
    for k in ("flaky","broken"): call(g,"send","--enqueue","--request",k,text=k)
    assert call(g,"job","flaky","--wait","50")[-1]["reply"]=="reply:flaky"
    assert call(g,"job","broken","--wait","50",rc=1)[-1]["status"]=="failed"
    tries=lambda k:[e[0] for e in events() if e[1]==k]
    assert tries("flaky")==["pagefail"]*2+["RUN"] and tries("broken")==["pagefail"]*4,(tries("flaky"),tries("broken"))
    print("PASS page trouble before the click is retried up to 3 times and sent once")
    # Text missing on the page: fetched again, never sent again, never "completed".
    for k in ("shellonce","shellgone"): call(g,"send","--enqueue","--request",k,text=k)
    assert call(g,"job","shellonce","--wait","50")[-1]["reply"]=="reply:shellonce"
    r=call(g,"job","shellgone","--wait","50",rc=1)[-1]
    assert r["status"]=="error" and r["fetchFailed"] and "reply" not in r,r
    assert tries("shellonce")==["RUN"]+["fetch"]*3 and tries("shellgone")==["RUN"]+["fetch"]*4,(tries("shellonce"),tries("shellgone"))
    print("PASS unreadable answer is fetched again up to 3 times, sent once, and never completed as a bare label")
    # Sub-agents at work keep the job and its slot; silence afterwards ends in an error.
    for k in ("agents","agentsidle"): call(g,"send","--enqueue","--request",k,text=k)
    assert call(g,"job","agents","--wait","50")[-1]["reply"]=="reply:agents"
    r=call(g,"job","agentsidle","--wait","50",rc=1)[-1]; assert r["status"]=="error" and "final answer" in r["error"],r
    # A requested attachment is part of the result. Without --download-dir text is enough.
    for k,d in (("nofilelate",1),("nofilenever",1),("nofileplain",0)):
        call(g,"send","--enqueue","--request",k,*(["--download-dir",str(HOME/"dl")] if d else []),text=k)
    assert call(g,"job","nofilelate","--wait","50")[-1]["status"]=="completed"
    r=call(g,"job","nofilenever","--wait","50",rc=1)[-1]; assert r["status"]=="error" and r["deliveryMissing"] and r["reply"]=="text",r
    assert call(g,"job","nofileplain","--wait","50")[-1]["status"]=="completed"
    assert tries("nofilenever")==["RUN"]+["fetch"]*4 and tries("nofileplain")==["RUN","fetch"] and tries("agents")==tries("agentsidle")==["RUN"]
    print("PASS running sub-agents are not completed, silence and a missing attachment end as error, plain tasks unaffected, nothing sent twice")
    # Unclear submission is never sent again, whatever the notice says.
    call(g,"send","--enqueue","--request","unclear",text="unclear")
    assert call(g,"job","unclear","--wait","20",rc=1)[-1]["status"]=="uncertain"
    assert sum(e[1]=="unclear" for e in events())==1
    t0=time.time(); call(g,"send","--enqueue","--request","after",text="after")
    assert call(g,"job","after","--wait","30")[-1]["status"]=="completed" and time.time()-t0>1.5
    assert call(g,"job","unclear",rc=1)[-1]["status"]=="uncertain" and sum(e[1]=="unclear" for e in events())==1
    call(g,"resolve","unclear","--confirmed-inactive")
    print("PASS without a page to look at, an unclear send stops the queue only for a limited time")
    # Its own page shows the chat: go on with it. That chat says "too many tasks", so it is sent again, once.
    for k in ("unclearlate","unclearlost","after2"): call(g,"send","--enqueue","--request",k,text=k)
    assert call(g,"job","unclearlate","--wait","40")[-1]["reply"]=="reply:unclearlate"
    assert call(g,"job","after2","--wait","40")[-1]["status"]=="completed"
    r=call(g,"job","unclearlost",rc=1)[-1]; assert r["status"]=="uncertain" and r["released"],r
    kinds=lambda k:[e[0] for e in events() if e[1]==k]
    assert kinds("unclearlate")==["unclear","look","RUN"] and kinds("unclearlost")==["unclear","look"],(kinds("unclearlate"),kinds("unclearlost"))
    assert sqlite3.connect(ROOT/"jobs.sqlite3").execute("SELECT count(*) FROM jobs WHERE message IS NOT NULL").fetchone()[0]==0
    call(g,"resolve","unclearlost","--confirmed-inactive")
    # A follow-up is not looked up (its chat existed before), but its page is given back when due.
    call(g,"send","oldchat","--enqueue","--request","unclearfollow",text="unclearfollow")
    assert call(g,"job","unclearfollow","--wait","20",rc=1)[-1]["status"]=="uncertain"
    mark=ROOT/"release-space-9"; assert mark.stat().st_mtime>time.time()
    call(g,"send","--enqueue","--request","after3",text="after3")
    assert call(g,"job","after3","--wait","40")[-1]["status"]=="completed" and not mark.exists() and kinds("unclearfollow")==["unclear"]
    call(g,"resolve","unclearfollow","--confirmed-inactive"); mark.unlink(missing_ok=True)
    print("PASS unclear send is looked up on its page: refusal requeued, unknown never sent again, others go on at once")
    # A full window must not put a row of polls in front of the send that a free slot allows.
    call(g,"config","--limit","8")
    d=sqlite3.connect(ROOT/"jobs.sqlite3",timeout=30); d.execute("DELETE FROM settings WHERE k LIKE 'aimd%'"); d.commit(); d.close()
    for i in range(9): call(g,"send","--enqueue","--request",f"sharedslow{i}",text=f"sharedslow{i}")
    end=time.time()+40
    while time.time()<end and not kinds("sharedslow8"): time.sleep(.05)
    seq=[e[:2] for e in events() if e[1].startswith("sharedslow")]; cut=seq.index(["poll","sharedslow2"]); wait=seq.index(["RUN","sharedslow8"])-cut-1
    assert wait<=2,(wait,seq)
    print("polls before the refill:",wait)
    d=sqlite3.connect(ROOT/"jobs.sqlite3",timeout=30); d.execute("UPDATE jobs SET status='closed',message=NULL WHERE job LIKE 'sharedslow%'"); d.commit(); d.close()
    call(g,"config","--limit","12")
    print("PASS freed slot is refilled after at most 2 polls, not after the whole row")
    # A queued follow-up moves to the chat that really opened.
    (HOME/"capacity").write_text("0")
    call(g,"send","--enqueue","--request","first",text="first")
    end=time.time()+15
    while time.time()<end and not any(e[:2]==["REJ","first"] for e in events()): time.sleep(.01)
    old_chat=next(e[3] for e in events() if e[:2]==["REJ","first"])
    call(g,"send",old_chat,"--enqueue","--request","second",text="second")
    time.sleep(.5); (HOME/"capacity").write_text("99")
    a=call(g,"job","first","--wait","30")[-1]; b=call(g,"job","second","--wait","30")[-1]
    assert a["status"]==b["status"]=="completed" and a["id"]==b["id"]!=old_chat,(a,b,old_chat)
    print("PASS unclear submission stays uncertain with one send; follow-up moves to the new chat")

    call(g,"send","--enqueue","--request","always",text="always")
    r=call(g,"job","always","--wait","50",rc=1)[-1]
    assert r["status"]=="failed" and r["rateLimited"] and r["attempts"]==9 and "reply" not in r,r
    assert sum(e[1]=="always" for e in events())==9
    # A task sent by the previous version has no text left to send again: honest failure.
    n=json.loads((HOME/"cloud.json").read_text()); n["tOld"]=dict(msg="x",rej=True,end=0); (HOME/"cloud.json").write_text(json.dumps(n))
    db.execute("INSERT INTO jobs(job,project,priority,cid,turn,status,sent,created,updated,space) VALUES('legacy','p',0,'chatOld','tOld','generating','{}',1,1,'s')"); db.commit()
    assert call(g,"job","legacy","--wait","20",rc=1)[-1]["error"]=="Gemini concurrent task limit reached"
    print("PASS retries are bounded and end as failed, never as completed; task from the previous version fails honestly")
    assert quiet()==[],quiet()
    print("PASS no worker-* file left after",db.execute("SELECT count(*) FROM jobs").fetchone()[0]-1,"jobs")

def _claim_race(args):
    i,rounds=args; g=load(); g.init(); pick=g.next_job
    # Widen the gap between "may anybody send?" and "who is next?". The transaction must cover it.
    g.next_job=lambda now:(time.sleep(random.random()*.004),pick(now))[1]
    for r in range(rounds):
        while not (ROOT/f"go{r}").exists(): time.sleep(.0005)
        for _ in range(12):
            try: g.claim(f"r{r}-{i}")
            except sqlite3.OperationalError: pass
        (ROOT/f"end{r}-{i}").touch()

def race():
    """Eight processes claim at once: at most one send may start."""
    g=load(); g.init(); P,R=8,60
    ctx=multiprocessing.get_context("fork")
    with ctx.Pool(P) as pool:
        res=pool.map_async(_claim_race,[(i,R) for i in range(P)],chunksize=1); worst=0
        for r in range(R):
            with g.tx():
                g.db.execute("DELETE FROM jobs")
                for k in range(8): insert(g,f"r{r}-{k}",created=k)
            (ROOT/f"go{r}").touch()
            while len(list(ROOT.glob(f"end{r}-*")))<P: time.sleep(.001)
            worst=max(worst,g.db.execute("SELECT count(*) FROM jobs WHERE status='sending'").fetchone()[0])
        res.get(30)
    assert worst==1,worst
    print("PASS claim race:",R,"rounds x 8 processes, never more than 1 sender")

def cap():
    g=load(); g.init(); g.put("limit",30)      # The setting that caused the incident.
    (HOME/"capacity").write_text("15")
    f=fast(); text=(HOME/"bin/ego-browser").read_text(); (HOME/"bin/ego-browser").write_text(text.replace("(.8 if","(4 if"))
    for i in range(32): call(f,"send","--enqueue","--request",f"job{i}",text=f"job{i}")
    peak=0
    for i in range(32): assert call(f,"job",f"job{i}","--wait","50")[-1]["reply"]==f"reply:job{i}"
    ev=events(); assert not [e for e in ev if e[0]=="REJ"]
    peak=max(int(e[4]) for e in ev); assert peak<=14 and peak>=9,peak
    print("PASS stored limit=30 with a real quota of 15: 32 tasks, cloud peak",peak,"and no refusal")

def space():
    """One crashed poll must not take the shared page away from everybody."""
    (HOME/"bin/ego-browser").write_text("""#!/usr/bin/env python3
import json,sys
from pathlib import Path
H=Path.home(); own=H/"owner"; code=sys.stdin.read(); o=own.read_text()
if not code.startswith("const args="):
    if "ownership" not in code or o=="agent": own.write_text("user")
    with (H/"released").open("a") as f: f.write(o+chr(10))
    sys.exit()
a=json.loads(code.splitlines()[0][len("const args="):-1])
if o!="user": print("RESULT "+json.dumps(dict(status="failed",error="No idle Gemini tab",submitting=False))); sys.exit()
import io,time
real=sys.stdout; sys.stdout=io.StringIO()       # Like the real one: nothing is delivered before the end.
import atexit; atexit.register(lambda:real.write(sys.stdout.getvalue()))
(H/".local/state/gemini-ego/held-space").write_text(json.dumps(dict(space=7,action=a["action"],pid=a["clientPid"],at=time.time())))
own.write_text("agent"); print("CLAIMED 7")
if (H/"hang").exists(): (H/"hang").unlink(); time.sleep(60)
sent=lambda:print("RESULT "+json.dumps(dict(status="sent",id="c",turn="t",tab=dict(spaceId=7,label="p1"))),flush=True)
if (H/"crash-after-receipt").exists(): (H/"crash-after-receipt").unlink(); sent(); sys.exit(1)
if (H/"fail-after-receipt").exists():
    (H/"fail-after-receipt").unlink(); sent(); print("RESULT "+json.dumps(dict(status="failed",submitting=True,error="x",tab=dict(spaceId=7,label="p1")))); sys.exit()
if (H/"crash").exists(): (H/"crash").unlink(); sys.exit(1)
print("RESULT "+json.dumps(dict(status="completed",id=a["id"],turn="t",reply="ok",tab=dict(spaceId=7,label="p1"))))
""")
    own=HOME/"owner"; held=ROOT/"held-space"; g=load()
    own.write_text("user"); (HOME/"crash-after-receipt").touch()
    got=[]; res=g.browser("send",message="x",receipt=got.append)
    assert len(got)==1 and "interrupted" in res["error"] and own.read_text()=="user" and not held.exists()
    own.write_text("user"); (HOME/"fail-after-receipt").touch()
    g.browser("send",message="x",receipt=got.append); assert own.read_text()=="user" and not held.exists()
    alive=subprocess.Popen(["/bin/sh","-c","sleep 20; : ego-browser"])
    own.write_text("agent"); held.write_text(json.dumps(dict(space=7,action="wait",pid=alive.pid,at=time.time())))
    call(CLI,"status","c",rc=1); assert own.read_text()=="agent"        # Orphaned script still at work.
    alive.kill(); alive.wait(); assert call(CLI,"status","c")[0]["reply"]=="ok"
    def setup(o,crash=False):
        own.write_text(o); held.unlink(missing_ok=True); (HOME/"crash").touch() if crash else None
    setup("user",True)
    assert "interrupted" in call(CLI,"status","c",rc=1)[0]["error"] and own.read_text()=="user" and not held.exists()
    assert call(CLI,"status","c")[0]["reply"]=="ok" and own.read_text()=="user"
    setup("agent"); held.write_text('{"space":7,"action":"wait"}')      # Its process was killed outright.
    assert call(CLI,"status","c")[0]["reply"]=="ok" and not held.exists()
    # Hard kill of CLI and browser client in the middle of a poll: no output at all.
    setup("user"); (HOME/"hang").touch()
    p=subprocess.Popen([sys.executable,"-B",str(CLI),"status","c"],cwd=HOME,start_new_session=True,stdout=subprocess.DEVNULL)
    while own.read_text()!="agent": time.sleep(.05)
    os.killpg(p.pid,9); p.wait()
    assert call(CLI,"status","c")[0]["reply"]=="ok" and own.read_text()=="user" and not held.exists()
    setup("agentDelegatedToUser"); held.write_text('{"space":7,"action":"wait"}')   # A person has it now.
    assert call(CLI,"status","c",rc=1)[0]["error"]=="No idle Gemini tab" and own.read_text()=="agentDelegatedToUser"
    setup("agent"); held.write_text('{"space":7,"action":"send"}')      # Unclear send: left for inspection.
    call(CLI,"status","c",rc=1); assert own.read_text()=="agent"
    g.init(); insert(g,"unclear",status="uncertain",result='{"space":7}'); setup("agent")
    call(CLI,"status","c",rc=1); assert own.read_text()=="agent"        # Kept for inspection until resolved.
    held=HOME/".local/state/gemini-ego/held-space"; held.write_text("other")
    call(CLI,"resolve","unclear","--confirmed-inactive"); assert held.read_text()=="other"; held.unlink()    # Not its record.
    assert call(CLI,"status","c")[0]["reply"]=="ok" and own.read_text()=="user"
    setup("agent"); mark=held.with_name("release-space-7"); mark.touch(); os.utime(mark,(1,1))
    call(CLI,"status","c",rc=1); assert own.read_text()=="agent" and not mark.exists()    # Too old to act on.
    setup("agent"); call(CLI,"status","c",rc=1); assert own.read_text()=="agent"    # Not ours: never touched.
    print("PASS crashed or killed poll gives the page back; user takeover, unclear send and foreign holders untouched")

if __name__=="__main__": globals()[sys.argv[1]]()
