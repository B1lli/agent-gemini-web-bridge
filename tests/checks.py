from helpers import *
call('resolve','uncertainLost','--confirmed-inactive')
send("captcha")
assert job("captcha",1)['status']=='verification'
assert call('send','--request','pausedForCheck',text='after')['blockedBy']['status']=='verification'
call('resolve','captcha','--confirmed-inactive')
assert job('pausedForCheck')['reply']=='replyafter'
print('PASS verification gate, queue resume')
for cmd in ['send','send --turn wrong','read','wait','status ../bad','list bogus','send --wait -1','send --wait xyz','wait abc --turn ""','config --limit 0','resolve unconfirmed']:
 import shlex
 call(*shlex.split(cmd),rc=2)
print('PASS 11 invalid arguments')
send("consent")
assert job("consent",1)["status"]=="consent"
assert call('send','--request','blockedByConsent',text='afterConsent')['blockedBy']['status']=='consent'
call('resolve','consent','--confirmed-inactive')
assert job("blockedByConsent")['reply']=='replyafterConsent'
print('PASS consent gate and global queue release')

send("navRetry")
assert job("navRetry")["reply"]=="replynavRetry"
send("sharedTransient")
assert job("sharedTransient")["reply"]=="replysharedTransient"
assert sum(" begin sharedTransient " in l for l in (home/"events").read_text().splitlines())==1
send("sharedExhaust")
assert job("sharedExhaust",1)["status"]=="paused"
assert sum(" begin sharedExhaust " in l for l in (home/"events").read_text().splitlines())==1
print("PASS pre-submit sidebar retry, shared transient wait recovery, and bounded pause fallback")

call("send","--request","sharedStarve","--wait","0",text="sharedStarve")
send("idleBackoff","--priority","20")
assert job("sharedStarve")["reply"]=="replysharedStarve"
for _ in range(50):
    if call("job","idleBackoff")["status"]=="queued":
        break
    time.sleep(.1)
call("cancel","idleBackoff")
print("PASS backed-off queued send does not starve generating shared pollers")

ev_path=home/".local/state/gemini-ego/events.jsonl"
assert ev_path.exists()
evs=[json.loads(l) for l in ev_path.read_text().splitlines() if l.strip()]
assert any(e["event"]=="send_ok" and "sends1m" in e and "sends10m" in e for e in evs)
assert any(e["event"]=="risk_signal" and e.get("signal")=="verification" and "sends60m" in e for e in evs)
assert any(e["event"]=="wait_done" and e.get("status")=="completed" for e in evs)
print("PASS structured events.jsonl lifecycle and rate/risk telemetry")

# --attach validation, fingerprint binding, metadata path stripping, and idempotency
import zipfile
pkg=home/"batch.zip"
with zipfile.ZipFile(pkg,"w") as zf:
    zf.writestr("MANIFEST.json",'{"ok":true}')
pkg2=home/"batch2.zip"
with zipfile.ZipFile(pkg2,"w") as zf:
    zf.writestr("MANIFEST.json",'{"ok":false}')
bad_env=home/".env"
bad_env.write_text("SECRET=1")
call("send","--attach",str(bad_env),text="nope",rc=1)
call("send","--attach",str(home/"missing.zip"),text="nope",rc=1)
bad_ext=home/"bad.exe"
bad_ext.write_bytes(b"123")
call("send","--attach",str(bad_ext),text="nope",rc=1)
call("send","--request","attJob","--attach",str(pkg),"--enqueue",text="attJob")
# Same request id with different zip must be rejected
call("send","--request","attJob","--attach",str(pkg2),"--enqueue",text="attJob",rc=1)
# Mutating original file after enqueue must NOT affect spooled bytes uploaded to browser
pkg_orig=home/"mutable.zip"
with zipfile.ZipFile(pkg_orig,"w") as zf:
    zf.writestr("MANIFEST.json",'{"v":1}')
call("send","--request","attSpool","--attach",str(pkg_orig),"--enqueue",text="attSpool")
pkg_orig.write_bytes(b"TAMPERED!")
assert job("attSpool")["reply"]=="replyattSpool"
assert not (home/".local/state/gemini-ego/attachments/attSpool").exists()
att_res=job("attJob")
assert att_res["reply"]=="replyattJob"
assert att_res["attachments"][0]["name"]=="batch.zip"
assert "path" not in att_res["attachments"][0]
assert not (home/".local/state/gemini-ego/attachments/attJob").exists()
# Idempotent reuse with same zip still succeeds
reused=call("send","--request","attJob","--attach",str(pkg),"--enqueue",text="attJob")
assert reused["reused"] is True
evs2=[json.loads(l) for l in ev_path.read_text().splitlines() if l.strip()]
assert any(e["event"]=="send_ok" and e.get("attachCount")==1 and e.get("job")=="attJob" for e in evs2)
# Plain text send with no --attach stays 100% compatible
send("plainCompat")
assert job("plainCompat")["reply"]=="replyplainCompat"
assert "attachments" not in job("plainCompat")
print("PASS --attach validation, fingerprint, path stripping, telemetry, and plain-text compatibility")

# Output attachment download subcommand & --download-dir integration
dl_out=home/"dl_out"
dl_res=call("download","chat123","--out",str(dl_out))
assert dl_res["status"]=="completed"
assert dl_res["downloadSummary"]["ok"]==1
assert (dl_out/"result.zip").exists()
dl_filt=call("download","chat123","--out",str(dl_out),"--name","*.docx")
assert dl_filt["downloads"][0]["name"]=="filtered.docx"
assert (dl_out/"filtered.docx").exists()
# Forbidden download paths and invalid args rejected
call("download","../bad","--out",str(dl_out),rc=2)
call("download","chat123",rc=2)
call("download","chat123","--out",str(home/"holdout/out"),rc=1)
call("download","chat123","--out",str(bad_env),rc=1)
# send --download-dir binds fingerprint and auto-downloads on completion
auto_dir=home/"auto_dl"
call("send","--request","autoDlJob","--download-dir",str(auto_dir),"--enqueue",text="autoDlJob")
call("send","--request","autoDlJob","--download-dir",str(home/"other_dl"),"--enqueue",text="autoDlJob",rc=1)
auto_res=job("autoDlJob")
assert auto_res["reply"]=="replyautoDlJob"
assert auto_res["downloadSummary"]["ok"]==1
assert (auto_dir/"bundle.zip").exists()
# wait --download-dir also works directly
wait_dir=home/"wait_dl"
wait_res=call("wait","chat123","--turn","waitDl","--wait","5","--download-dir",str(wait_dir))
assert wait_res["downloadSummary"]["ok"]==1
assert (wait_dir/"bundle.zip").exists()
evs3=[json.loads(l) for l in ev_path.read_text().splitlines() if l.strip()]
assert any(e["event"]=="download_done" and e.get("cid")=="chat123" and e.get("downloadOk")==1 for e in evs3)
print("PASS download subcommand, --download-dir auto-download, path guard, fingerprint, and telemetry")
