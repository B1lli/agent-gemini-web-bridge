import os,subprocess,sys,json,time,concurrent.futures,collections
from pathlib import Path
base=Path(__file__).resolve().parent
g=str(base/'gemini-ego/scripts/gemini')
home=base/'home'
os.environ.update(HOME=str(home),PATH=str(base/'fake')+':'+os.environ['PATH'])
def call(*args,text='',rc=0,i=0):
 r=subprocess.run([g,*args],cwd=base/('project'+'ABC'[i%3]),capture_output=True,input=text,text=True,timeout=100)
 assert r.returncode==rc,(r.returncode,args,r.stdout,r.stderr)
 if r.stdout:return json.loads(r.stdout.splitlines()[-1])
def send(key,*args,i=0):
 return call('send',*args,'--enqueue','--request',key,text=key,i=i)
def job(key,rc=0):
 return call('job',key,'--wait','60',rc=rc)
