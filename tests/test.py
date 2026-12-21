from helpers import *
if sys.argv[1]=='burst':
 with concurrent.futures.ThreadPoolExecutor(16) as pool:
  list(pool.map(lambda i:send('burst'+str(i),i=i),range(16)))
 for i in range(16):assert job('burst'+str(i))['reply']=='replyburst'+str(i)
 rows=call('queue','--history')['jobs']
 assert len({r['project'] for r in rows})==3
 active=set(); peak=0; sending=set(); order=[]
 for line in (home/'events').read_text().splitlines():
  _,e,key,cid=line.split()
  if e=='begin':
   assert not sending and len(active)<9
   sending.add(key);order.append(key)
  if e=='sent':
   sending.remove(key);active.add(key);peak=max(peak,len(active))
  if e=='done':active.remove(key)
 assert peak==9 and not active and order==[r['job'] for r in rows],(peak,order,rows)
 print('PASS 16 jobs, 3 projects, FIFO, send peak 1, generation peak',peak)
else:
 call('config','--limit','1')
 send('block')
 send('first','chat')
 send('second','chat','--priority','10')
 send('high','--priority','5')
 send('cancel')
 assert call('cancel','cancel')['status']=='cancelled'
 assert send('first','chat')['reused']
 call('send','--request','first',text='mismatch',rc=1)
 for k in ('block','first','second','high'):assert job(k)['reply']=='reply'+k
 history=(home/'events').read_text().splitlines()
 assert [l.split()[2] for l in history if ' begin ' in l][-4:]==['block','high','first','second'],history
 print('PASS priority, cancellation, limit, deduplication')
 call('config','--limit','9')
 send('same1','same');send('same2','same');send('other')
 for k in ('same1','same2','other'):job(k)
 hist=[l.split()[1:3] for l in (home/'events').read_text().splitlines()]
 assert hist.index(['begin','other'])<hist.index(['done','same1'])<hist.index(['begin','same2'])
 print('PASS same conversation serial across 9 slots')
 send('failed');assert job('failed',1)['status']=='failed'
 send('pause');assert job('pause',1)['status']=='paused'
 (home/'ok').touch();call('resume','pause');assert job('pause')['reply']=='replypause'
 send('crash');assert job('crash',1)['status']=='uncertain'
 send('blocked');time.sleep(.5);assert call('job','blocked')['status']=='queued'
 call('resolve','crash','--confirmed-inactive');job('blocked')
 for k in ('crash','pause'):
  assert sum(' begin '+k+' ' in l for l in (home/'events').read_text().splitlines())==1
 print('PASS failed before send, pause/resume, ambiguous submission, no resends')
