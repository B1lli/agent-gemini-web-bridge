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
