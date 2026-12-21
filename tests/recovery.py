from helpers import *
import sqlite3,signal
def kill_test(key,stage):
 send(key)
 for _ in range(150):
  j=call("job",key)
  if j['status']==stage:break
  time.sleep(.04)
 assert j["status"]==stage
 lines=subprocess.check_output(['ps','-axo','pid,args'],text=True).splitlines()
 pids=[int(l.split()[0]) for l in lines if l.endswith(g+' _worker '+key)]
 assert len(pids)==1
 os.kill(pids[0],signal.SIGKILL)
 time.sleep(.3)
 call('resume',key)
kill_test("burstLost","generating")
assert job('burstLost')['reply']=='replyburstLost'
assert (home/'events').read_text().count('begin burstLost ')==1
print('PASS worker crash after receipt, no duplicate submission')
kill_test('uncertainLost','sending')
assert job('uncertainLost',1)['status']=='uncertain'
print('PASS worker crash during send, blocked')
