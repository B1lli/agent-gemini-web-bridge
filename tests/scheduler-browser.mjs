// Task-quota detection in browser.js. Usage: node scheduler-browser.mjs <browser.js>
import fs from 'node:fs'
import os from 'node:os'
import assert from 'node:assert/strict'
assert.ok(os.homedir().includes("gemini-ego-scheduler."))
const source=fs.readFileSync(process.argv[2],"utf8")
  .replaceAll("__BASE_URL__","https://gemini.google.com/u/1/app")
  .replaceAll("__BASE_PATH_RE__","\\/u\\/1\\/app")
  .replaceAll("__BASE_PATH__","/u/1/app")
  .replaceAll("__PROFILE_ID__","Profile 1")
  .replaceAll("__PROFILE_NAME__","Demo Profile")
  .replaceAll("__ACCOUNT_MATCH__",'["Example User","Ultra"]')
  .replaceAll("__MODEL__","Neon")
  .replaceAll("__TASK_MODE__","true")
const profile={id:'Profile 1',name:'Demo Profile'}
const base='https://gemini.google.com/u/1/app'
const REAL="当前正在运行的任务过多（上限：15 个）。请等待部分任务完成后再启动新任务。"   // Verbatim from production.
const LIMIT="Gemini concurrent task limit reached"
const Fn=(async()=>{}).constructor
async function read(answer,patch={},turnPatch={},action="wait"){
  const page={url:()=>base+"/chat",goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},evaluate(cb){
    return cb.toString().includes("const account")?{url:base+"/chat",verified:true,task:true,model:"Neon",draft:"",turns:[{turn:"t",prompt:"q",answer,done:true,...turnPatch}],...patch}:false}}
  let out
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces',source)(()=>[profile],()=>({spaceId:1,page:()=>page,handOff(){}}),
    {space:"x",id:"chat",action,turn:"t",wait:0},{log:r=>out=JSON.parse(r.slice(7))},()=>[])
  return out
}
const hit=await read(REAL)
assert.deepEqual([hit.status,hit.rateLimited,hit.error,hit.reply],["error",true,LIMIT,undefined])
assert.equal((await read(REAL.replace("15","20"))).rateLimited,true)
for(const [answer,patch,turn] of [
  ["说明："+REAL,{},{}],[REAL+"\n以上是平台提示的含义。",{},{}],["报告正文 "+"字".repeat(500)+REAL,{},{}],
  [REAL,{task:false},{}],[REAL,{},{artifacts:[{kind:"direct",name:"result.zip"}]}],["正常答复",{},{}]]){
  const r=await read(answer,patch,turn)
  assert.equal(r.status,"completed",answer.slice(0,20)); assert.equal(r.reply,answer); assert.equal(r.rateLimited,undefined)
}
assert.equal((await read(REAL,{busy:true})).status,"generating")
assert.equal((await read(REAL,{progress:"开始使用"})).rateLimited,true,"stale plan label")
assert.equal((await read("普通内容",{progress:"开始使用"})).status,"generating")
console.log("PASS quota reply is an error, not an answer; quoting it, chat mode or attachments never match")

// The shared page must not stay stuck on a refused chat.
async function leave(){
  let id="refused",out
  const page={url:()=>base+"/"+id,snapshot(){},waitForSelector(){},waitForFunction(){},goto(){assert.fail()},evaluate(cb){
    const c=cb.toString()
    if(c.includes("reCAPTCHA"))return false
    if(c.includes("const account"))return {url:base+"/"+id,verified:true,task:true,model:"Neon",draft:"",turns:[{turn:id,answer:id==="refused"?REAL:"fine",done:true}]}
    return c.includes("querySelector")},click(){id="next"}}
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(()=>[profile],()=>assert.fail(),
    {action:"wait",id:"next",turn:"next",wait:0,activeChats:[],clientPid:4321},{log:r=>out=JSON.parse(r.slice(7))},
    ()=>[{id:8,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}],()=>assert.fail(),()=>{
      const held=JSON.parse(fs.readFileSync(os.homedir()+"/.local/state/gemini-ego/held-space","utf8"))
      assert.deepEqual([held.space,held.action,held.pid],[8,"wait",4321])      // On disk before the claim.
      return {tabs:()=>[{label:"p1",url:base+"/refused",page}]}},cb=>cb())
  return out
}
assert.equal((await leave()).reply,"fine")
console.log("PASS shared page can leave a refused chat")

// Run page callbacks against a tiny DOM so that the notice selectors and patterns are really exercised.
function withDom(notice,cb,arg){
  const visible=notice.on?[{innerText:notice.text,getClientRects:()=>[1],querySelectorAll:()=>notice.buttons.map(t=>({innerText:t,click(){notice.clicked=t;notice.on=false}}))}]:[]
  const kind=notice.kind
  const document={querySelectorAll:sel=>sel.includes(kind)?visible:[],querySelector:()=>null}
  return Function("document","location","return ("+cb.toString()+")")(document,{pathname:"/u/1/app"})(arg)
}
async function popup({when,text,kind="mat-dialog-container",after="kept",buttons=["知道了"]}){
  const message="hello"; let draft="",focus=0,sends=0,done=false,armed=false,out
  const notice={on:when==="before",text,kind,buttons}
  const page={url:()=>base,goto(){},snapshot(){},waitForSelector(){},
    waitForFunction(cb,arg,opts){if(opts?.timeout===45000 && !done) assert.equal(withDom(notice,cb,arg),true,"receipt wait must notice it")},
    evaluate(cb,arg){
      const c=cb.toString()
      if(c.includes("execCommand")){draft="";return true}
      if(c.includes("const account"))return {verified:true,task:true,model:"Neon",draft,focused:focus>=1,url:done?base+"/9":base,turns:done?[{turn:"n",prompt:message,answer:"ok",done:true}]:[]}
      if(c.includes("const labels=")||c.includes("dismiss"))return withDom(notice,cb,arg)
      if(c.includes("Another")||c.includes("activeElement"))return true
      if(c.includes("elementFromPoint"))return {x:1,y:1}
      if(c.includes("innerText"))return draft
      return false},
    mouse:{move(){}},keyboard:{paste(t){draft=t;if(when==="pasted")notice.on=true}},
    click(sel){
      if(sel.includes("ql-editor"))focus++
      else if(sel.includes("发送")){sends++;notice.on=true;if(after==="turn"){done=true;draft=""}if(after==="turnkept")done=true;if(after==="cleared")draft="";if(after==="slow")armed=true}
      else assert.fail(sel)}}
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','setTimeout',source)(()=>[profile],()=>({spaceId:1,page:()=>page,handOff(){}}),
    {space:"x",id:"",action:"send",message,wait:0},{log:r=>out=JSON.parse(r.slice(7))},()=>[],(cb,ms)=>{if(armed && ms===3000){done=true;draft=""}setImmediate(cb)})
  return {out,sends,draft,notice}
}
const text="最多 15 个同时运行任务"
let r=await popup({when:"before",text})
assert.deepEqual([r.out.rateLimited,r.out.submitting,r.sends,r.notice.clicked],[true,false,0,"知道了"])
for(const kind of ["mat-dialog-container","mat-snack-bar-container"]){
  r=await popup({when:"after",text,kind})
  assert.deepEqual([r.out.error,r.out.rateLimited,r.out.submitting,r.sends,r.draft],[LIMIT,true,false,1,""],kind)
}
r=await popup({when:"after",text,after:"cleared"})
assert.equal(r.out.submitting,true); assert.equal(r.sends,1)      // No proof that it was not sent.
r=await popup({when:"after",text,after:"turn"})
assert.equal(r.out.reply,"ok")                                    // It got its turn: sent.
r=await popup({when:"after",text,after:"turnkept"})
assert.notEqual(r.out.rateLimited,true)                           // A new turn outweighs a leftover draft.
r=await popup({when:"after",text,after:"slow"})
assert.notEqual(r.out.rateLimited,true); assert.equal(r.sends,1)  // The page processed the send a moment later.
r=await popup({when:"pasted",text,kind:"mat-snack-bar-container"})
assert.deepEqual([r.out.rateLimited,r.out.submitting,r.sends],[true,false,0])   // Stale notice: no click at all.
r=await popup({when:"before",text:"删除此对话？",buttons:["确定"]})
assert.deepEqual([r.out.error,r.notice.clicked,r.sends],["Unexpected dialog, check page",undefined,0])
console.log("PASS quota dialog/snack bar: refused only with proof, ambiguous stays uncertain, other dialogs untouched")

// Real page callback on a small DOM built from the structure seen in production.
class El {
  constructor(tag,attrs={},...kids){Object.assign(this,{tag,attrs,kids});for(const k of kids) if(k instanceof El) k.parentElement=this}
  get tagName(){return this.tag.toUpperCase()} get id(){return this.attrs.id||""}
  get children(){return this.kids.filter(k=>k instanceof El)}
  get classList(){return {contains:c=>(this.attrs.class||"").split(" ").includes(c)}}
  getAttribute(n){return this.attrs[n]??null}
  get visible(){return !this.attrs.hidden && (!this.parentElement || this.parentElement.visible)}
  getClientRects(){return this.visible?[1]:[]}
  get textContent(){return this.kids.map(k=>k instanceof El?k.textContent:k).join("")}
  get innerText(){return this.visible?this.kids.map(k=>k instanceof El?(k.visible?k.innerText:""):k).filter(Boolean).join("\n"):this.textContent}
  all(){return this.children.flatMap(c=>[c,...c.all()])}
  one(sel){
    const m=sel.match(/^([a-z0-9-]*)((?:\.[\w-]+)*)((?:\[[^\]]+\])*)$/i); if(!m) return false
    return (!m[1]||m[1].toLowerCase()===this.tag) && m[2].split(".").filter(Boolean).every(c=>this.classList.contains(c)) &&
      [...m[3].matchAll(/\[([\w-]+)(?:([*^]?)=["']?([^\]"']*)["']?)?\]/g)].every(([,n,op,v])=>{const x=this.attrs[n];return x!==undefined&&(v===undefined||(op==="*"?x.includes(v):op==="^"?x.startsWith(v):x===v))})
  }
  matches(sel){return sel.split(",").some(s=>{const parts=s.trim().split(/\s+/);if(!this.one(parts.pop()))return false;let n=this.parentElement;while(parts.length){while(n&&!n.one(parts.at(-1)))n=n.parentElement;if(!n)return false;parts.pop();n=n.parentElement}return true})}
  querySelectorAll(sel){return this.all().filter(e=>e.matches(sel))} querySelector(sel){return this.querySelectorAll(sel)[0]||null}
  closest(sel){let n=this;while(n&&!n.matches(sel))n=n.parentElement;return n||null}
}
const el=(t,a,...k)=>new El(t,a,...k)
const skeleton=(src,label="JSON",cls="code-block-loading-card")=>el("code-block",{},el("div",{class:cls},el("span",{},label)),...(src===null?[]:[el("pre",{class:"only-show-to-message-actions",hidden:"1"},el("code",{},src))]))
const tree=src=>el("code-block",{},el("json-yaml-tree-view",{},el("span",{},"JSON"),el("pre",{hidden:"1"},el("code",{},src))))
const turnBox=(id,prompt,content,...extra)=>el("div",{class:"conversation-container",id},...(prompt?[el("user-query",{},el("div",{class:"query-text"},el("p",{},"q")))]:[]),
  el("model-response",{},el("message-content",{},...content),...extra,el("button",{"aria-label":"复制"})))
const row=dots=>el("remy-subagents-status-row",{},el("span",{class:"subagent-tag"},"智能体 1"),...(dots?[el("thinking-dots-animation",{},".")]:[]))
async function dom(...frames){
  let n=0,out,looks=0
  const doc=()=>el("html",{},el("a",{"gem-open-account-menu":""},"Example User Ultra"),el("chat-window",{class:"is-remy-mode"}),el("button",{"data-test-id":"bard-mode-menu-button"},"Neon"),
    ...(f=>f.raw||[turnBox("t",true,f)])(frames[Math.min(n,frames.length-1)]()))
  const page={url:()=>base+"/chat",goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},evaluate(cb,arg){
    if(!cb.toString().includes("const account")) return false
    looks++
    return JSON.parse(JSON.stringify(Function("document","location","getComputedStyle","return ("+cb.toString()+")")(doc(),{origin:"https://gemini.google.com",pathname:"/u/1/app/chat"},()=>({visibility:"visible"}))(arg)))}}
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','setTimeout',source)(()=>[profile],()=>({spaceId:1,page:()=>page,handOff(){}}),
    {space:"x",id:"chat",action:"wait",turn:"t",wait:0},{log:r=>out=JSON.parse(r.slice(7))},()=>[],(cb,ms)=>{if(ms===1000||ms===1500)n++;cb()})
  return {...out,looks}
}
const src='{"items":['+'1,'.repeat(5000)+'1]}'
let d=await dom(()=>[skeleton(src)])
assert.deepEqual([d.status,d.reply],["completed",src],"skeleton: take the hidden source")
d=await dom(()=>[skeleton(src,"JSON","renamed-by-google")]); assert.equal(d.reply,src)
d=await dom(()=>[tree(src)]); assert.equal(d.reply,src)
d=await dom(()=>[skeleton(null)],()=>[skeleton(null)],()=>[tree(src)]); assert.deepEqual([d.status,d.reply],["completed",src],"renders after 2 s")
d=await dom(()=>[skeleton(null)])
assert.deepEqual([d.status,d.fetchFailed,d.reply,d.rateLimited],["error",true,undefined,undefined]); assert.match(d.error,/could not be read/); assert.ok(d.looks>=11)
d=await dom(()=>[el("p",{},"结论如下"),skeleton(src,"Python")],()=>[el("p",{},"结论如下"),el("code-block",{},el("pre",{},el("code",{},"print(1)")))])
assert.equal(d.reply,"结论如下\nprint(1)","prose around a loading block is not dropped")
for(const text of ["JSON","ok","Q51","READY_PART1","{}"]){ d=await dom(()=>[el("p",{},text)]); assert.deepEqual([d.status,d.reply],["completed",text]) }
d=await dom(()=>[el("code-block",{},el("span",{},"JSON"),el("pre",{},el("code",{},"{}")))]); assert.equal(d.status,"completed")
console.log("PASS code block skeleton: full hidden source, late rendering, honest fetch failure; short answers and rendered code untouched")

// Structures seen in production: opening statement plus agent row, later a second container.
const opening="已解压附件并阅读 RUNBOOK.md，正在按规则逐题核对，完成后将统一校验并打包为 result.zip 返回。"
const running=()=>({raw:[turnBox("t",true,[el("p",{},opening)],row(true))]}), idle=()=>({raw:[turnBox("t",true,[el("p",{},opening)],row(false))]})
const final=()=>({raw:[turnBox("t",true,[el("p",{},opening)],row(false)),turnBox("u",false,[el("p",{},"已完成全部子任务")])]})
d=await dom(running); assert.deepEqual([d.status,d.reply,d.awaitingFinal],["generating",undefined,undefined])
d=await dom(idle); assert.deepEqual([d.status,d.reply,d.awaitingFinal],["generating",undefined,true])
d=await dom(final); assert.deepEqual([d.status,d.reply,d.turn],["completed","已完成全部子任务","t"])
d=await dom(()=>[el("p",{},opening)],running); assert.equal(d.status,"generating","agent row appears a moment after the text")
d=await dom(()=>[el("p",{},opening)]); assert.equal(d.status,"completed","wording alone never decides")
d=await dom(()=>({raw:[turnBox("t",true,[el("p",{},opening)],row(false)),turnBox("u",false,[skeleton(src)])]})); assert.equal(d.reply,src)
d=await dom(()=>({raw:[turnBox("t",true,[el("p",{},opening)],row(true)),turnBox("u",false,[el("p",{},"第一批已完成，继续处理其余题目")])]})); assert.equal(d.status,"generating","interim note while agents work")
d=await dom(()=>({raw:[turnBox("t",true,[el("p",{},opening)],row(false)),turnBox("u",false,[])]})); assert.deepEqual([d.status,d.awaitingFinal],["generating",true],"blank last container")
console.log("PASS sub-agent row at the end means running or awaiting the final container; second look before completed")

// A page that reads fine but hangs on every action is replaced, and other spaces get a turn.
const availability=()=>JSON.parse(fs.readFileSync(os.homedir()+"/.local/state/gemini-ego/availability.json","utf8"))
async function hungRound(spaces,{draft="",openedBy="agent",dead=false}={}){
  let out,claimed,created=0,closed=[]
  const mk=(label,bad)=>{let id="old";return {url:()=>base+"/"+id,snapshot(){if(bad)throw Error("Page "+label+" did not answer Page.getFrameTree")},waitForSelector(){},waitForFunction(){},goto(u){if(bad||dead)throw Error("Page.getFrameTree hung");id=u.slice(base.length+1)},close(){closed.push(label)},
    click(){id="want"},evaluate(cb){const c=cb.toString();if(c.includes("reCAPTCHA"))return false
      if(c.includes("const account"))return {url:id?base+"/"+id:base,verified:true,task:true,model:"Neon",draft:bad?draft:"",turns:id?[{turn:id,answer:"A",done:true}]:[]}
      return c.includes("querySelector")}}}
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(()=>[profile],()=>assert.fail(),
    {action:"wait",id:"want",turn:"want",wait:0,preferred:71,activeChats:["old"]},{log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},
    ()=>spaces.map(([id])=>({id,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]})),()=>assert.fail(),
    id=>{claimed=id;const bad=spaces.find(s=>s[0]===id)[1];return {tabs:()=>[{label:"p2",openedBy,url:base+"/old",page:mk("p2",bad)}],newPage(){created++;return mk("p9",false)}}},cb=>cb())
  return {out,claimed,created,closed}
}
fs.rmSync(os.homedir()+"/.local/state/gemini-ego/availability.json",{force:true})
let h=await hungRound([[71,true],[72,false]])
assert.deepEqual([h.claimed,h.out.status],[71,"failed"]); assert.ok(availability().hung["71:p2"])
h=await hungRound([[71,true],[72,false]]); assert.deepEqual([h.claimed,h.out.reply],[72,"A"],"next round uses the other space")
const av=availability(); av.recent={}; fs.writeFileSync(os.homedir()+"/.local/state/gemini-ego/availability.json",JSON.stringify(av))
h=await hungRound([[71,true]]); assert.deepEqual([h.created,h.out.reply,h.closed],[1,"A",["p2"]],"only space: replaced by a new page"); assert.ok(!availability().hung["71:p2"])
const again=o=>{const a=availability();a.recent={};a.hung={"71:p2":Date.now()};fs.writeFileSync(os.homedir()+"/.local/state/gemini-ego/availability.json",JSON.stringify(a));return hungRound([[71,true]],o)}
h=await again({draft:"user text"}); assert.deepEqual([h.created,h.closed,h.out.status],[0,[],"failed"],"a draft is never replaced or closed")
h=await again({openedBy:"unknown"}); assert.deepEqual([h.created,h.closed,h.out.reply],[1,[],"A"],"a tab of the user stays open")
h=await again({dead:true}); assert.deepEqual([h.created,h.closed,h.out.status],[1,["p9"],"failed"],"a new page that fails is closed again")
console.log("PASS hung page: remembered, other space first, then replaced")

// The chat may open later than the receipt timeout. It counts only with a new turn and our text.
async function lateCase(when){
  const message="hello"; let draft="",focus=0,sends=0,looks=0,out,done=false
  const page={url:()=>base,goto(){},snapshot(){},waitForSelector(){},waitForFunction(cb,a,o){if(o?.timeout===45000)throw Error("page.waitForFunction timed out after 45000ms")},
    evaluate(cb){const c=cb.toString()
      if(c.includes("const account")){if(sends&&++looks>=when)done=true;return {verified:true,task:true,model:"Neon",draft:sends?"":draft,focused:focus>=1,url:done?base+"/9":base,turns:done?[{turn:"n",prompt:message,answer:"ok",done:true}]:[]}}
      if(c.includes("const labels="))return null
      if(c.includes("dismiss"))return false
      if(c.includes("Another")||c.includes("activeElement"))return true
      if(c.includes("elementFromPoint"))return {x:1,y:1}
      return false},
    mouse:{move(){}},keyboard:{paste(t){draft=t}},click(s){if(s.includes("ql-editor"))focus++;else if(s.includes("发送"))sends++}}
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','setTimeout',source)(()=>[profile],()=>({spaceId:1,page:()=>page,handOff(){}}),
    {space:"x",id:"",action:"send",message,wait:0},{log:r=>out=JSON.parse(r.slice(7))},()=>[],cb=>cb())
  return {out,sends}
}
r=await lateCase(12); assert.deepEqual([r.out.reply,r.sends],["ok",1])
r=await lateCase(1e9); assert.deepEqual([r.out.status,r.out.submitting,r.sends],["failed",true,1])
console.log("PASS late receipt is recognised by turn and text; without one the send stays unclear, clicked once")

// Looking for the chat of an unclear send: only on its own page, only an unknown chat, only our text.
async function look(id,prompt,known=[]){
  let out
  const page={url:()=>base+(id?"/"+id:""),evaluate(cb){return cb.toString().includes("const account")?{url:base+(id?"/"+id:""),verified:true,task:true,model:"Neon",draft:"",turns:id?[{turn:"n",prompt,answer:"ok",done:true}]:[]}:false}}
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(()=>[profile],()=>assert.fail(),
    {action:"reconcile",reuse:true,tab:{spaceId:7,label:"p1"},id:"",message:"hello",wait:0,activeChats:known},{log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},
    ()=>[{id:7,profileId:profile.id,ownership:"agent"}],()=>({page:()=>page}),()=>assert.fail(),cb=>cb())
  return out
}
r=await look("new1","hello"); assert.deepEqual([r.matched,r.id,r.turn,r.tab],[true,"new1","n",{spaceId:7,label:"p1"}])
for(const x of [await look("new1","other"),await look("new1","hello",["new1"]),await look("","")]) assert.deepEqual([x.matched,x.status],[undefined,"unclear"])
assert.deepEqual((r=await read("Gemini can't respond right now. Try again later."),[r.status,r.rateLimited]),["error",undefined])
console.log("PASS unclear send found only as an unknown chat with our text on its own page; platform failure is no answer")

// Attachment card: an empty element first, buttons about two seconds later (seen in production).
const card=ready=>({raw:[turnBox("t",true,[el("p",{},"结果已整理为 result.json："),el("generated-file",{},...(ready?[el("button",{"aria-label":"下载“result”"},"下载")]:[]))])]})
d=await dom(...Array(6).fill(()=>card(false)),()=>card(true)); assert.deepEqual([d.status,d.artifacts?.length,d.artifacts?.[0].name],["completed",1,"result"])
d=await dom(()=>card(false)); assert.deepEqual([d.status,d.artifacts],["completed",undefined],"bounded wait")
console.log("PASS attachment card that renders late is waited for")

// Right after a switch only the opening statement is there. The rest follows within seconds.
const first=()=>[el("p",{},opening.replace("正在按规则","正在并行"))]
d=await dom(...Array(5).fill(first),final); assert.deepEqual([d.status,d.reply],["completed","已完成全部子任务"])
d=await dom(...Array(5).fill(first),running); assert.deepEqual([d.status,d.awaitingFinal],["generating",undefined],"agents at work do not start the idle clock")
d=await dom(first); assert.deepEqual([d.status,d.awaitingFinal],["generating",true],"wording alone: running, but the idle clock starts")
const blank=()=>({raw:[turnBox("t",true,[el("p",{},opening)],row(false)),turnBox("u",false,[])]})
d=await dom(...Array(4).fill(first),blank); assert.deepEqual([d.status,d.awaitingFinal],["generating",true],"blank final answer: idle clock starts")
console.log("PASS chat that fills in late is read as it is, and silence always starts the idle clock")

// The address changes first, the old containers stay a moment longer. They must not pass for the new chat.
async function switchChat(){
  let id="old",stale=0,out
  const box=(id,prompt,answer)=>({turn:id,prompt,answer,done:true})
  const shown=()=>id==="old"||stale>0?[box("o1","p","opening"),box("o2","","OLD FINAL")]:[box("n1","q","opening"),box("n2","","NEW FINAL")]
  const page={url:()=>base+"/"+id,snapshot(){},waitForSelector(){},goto(){},click(){id="want";stale=3},
    waitForFunction(cb,arg){
      if(!cb.toString().includes("prev")) return
      for(let i=0;i<9;i++){
        if(Function("document","location","return ("+cb.toString()+")")({querySelectorAll:()=>shown().map(x=>({id:x.turn})),querySelector:()=>null},{pathname:"/u/1/app/"+id})(arg)) return
        stale--
      }
      throw Error("page.waitForFunction timed out")
    },
    evaluate(cb){const c=cb.toString();if(c.includes("reCAPTCHA"))return false
      return c.includes("const account")?{url:base+"/"+id,verified:true,task:true,model:"Neon",draft:"",turns:shown()}:c.includes("querySelector")}}
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(()=>[profile],()=>assert.fail(),
    {action:"status",id:"want",wait:0,activeChats:["old"]},{log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},
    ()=>[{id:81,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}],()=>assert.fail(),()=>({tabs:()=>[{label:"p1",url:base+"/old",page}]}),cb=>cb())
  return out
}
d=await switchChat(); assert.deepEqual([d.status,d.reply,d.turn],["completed","NEW FINAL","n1"])
console.log("PASS content of the previous chat is never read as the new one")

// scan_sidebar: strictly read-only badge classification, hidden spinner, hung/sorry isolation, privacy.
async function scanCase({tabs,spinnerVisible=false,consent=false,verify=false,verified=true,navItems=[]}){
  let out,handed=0,touched=[]
  const mkPage=(label,opts={})=>({
    url:()=>opts.url||base+"/cur",
    goto(){assert.fail("scan_sidebar must never navigate")},
    click(){assert.fail("scan_sidebar must never click")},
    snapshot(){assert.fail("scan_sidebar must never snapshot")},
    evaluate(cb,arg){
      touched.push(label)
      if(opts.hung) throw Error("Page "+label+" did not answer Page.getFrameTree")
      if(opts.sorry) return {gate:"verification"}
      const makeItem=({cid,hrefCid=cid,badge=null,vis=true})=>{
        const matchesBadge=(sel)=>{
          if(!badge) return false
          if(sel.includes("in-progress")) return badge.cls==="in-progress"||badge.cls==="spinning"||badge.fonticon==="progress_activity"
          if(sel.includes("needs-input")) return badge.cls==="needs-input"||badge.fonticon==="flag"
          if(sel.includes("unread")) return badge.cls==="unread"
          if(sel===".badge-icon, mat-icon") return !!(badge.cls||badge.fonticon)
          return false
        }
        const visEl={getClientRects:()=>[1],getBoundingClientRect:()=>({width:16,height:16}),checkVisibility:()=>true}
        const badgeEl=badge?{querySelectorAll:sel=>matchesBadge(sel)?[visEl]:[],querySelector:sel=>matchesBadge(sel)?visEl:null}:null
        return {
          getAttribute:n=>n==="data-conversation-id"?("c_"+cid):null,
          getClientRects:()=>vis?[1]:[],
          getBoundingClientRect:()=>({width:vis?100:0,height:vis?30:0}),
          checkVisibility:()=>vis,
          querySelector:sel=>sel==="remy-goal-status-badge"?badgeEl:sel.startsWith("a[href")?{href:base+"/"+hrefCid}:null
        }
      }
      const items=navItems.map(makeItem)
      const doc={
        querySelector:sel=>{
          if(sel==='iframe[title="reCAPTCHA"]') return verify?{}:null
          if(sel==='a[gem-open-account-menu]') return {innerText:verified?"Example User Ultra":"Other"}
          if(sel==='[data-test-id="loading-content-spinner"]') return {
            getClientRects:()=>spinnerVisible?[1]:[],
            getBoundingClientRect:()=>({width:spinnerVisible?24:0,height:spinnerVisible?24:0}),
            checkVisibility:()=>spinnerVisible
          }
          return null
        },
        querySelectorAll:sel=>{
          if(sel.includes("mat-dialog-container")) return consent?[{getClientRects:()=>[1],innerText:"将任务交给 Gemini",querySelectorAll:()=>[{innerText:"继续"}]}]:[]
          if(sel==='gem-nav-list-item[data-test-id="conversation"]') return items
          return []
        }
      }
      return Function("document","location","getComputedStyle","return ("+cb.toString()+")")(doc,{origin:"https://gemini.google.com",pathname:"/u/1/app/cur"},()=>({visibility:"visible",opacity:"1"}))(arg)
    }
  })
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
    ()=>[profile],()=>assert.fail("scan_sidebar must not create spaces"),
    {action:"scan_sidebar",preferred:7,clientPid:99},
    {log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},
    ()=>[{id:7,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}],
    ()=>assert.fail(),
    ()=>({handOff(){handed++},tabs:()=>tabs.map(t=>({label:t.label,openedBy:t.openedBy||"agent",url:t.url||base+"/cur",page:mkPage(t.label,t)}))}),
    cb=>cb()
  )
  return {out,handed,touched}
}
fs.rmSync(os.homedir()+"/.local/state/gemini-ego/availability.json",{force:true})
fs.writeFileSync(os.homedir()+"/.local/state/gemini-ego/availability.json",JSON.stringify({hung:{"7:p1":Date.now()},recent:{}}))
let sc=await scanCase({
  tabs:[
    {label:"p1",openedBy:"unknown",hung:true},
    {label:"p147",url:"https://www.google.com/sorry/index?continue=x",sorry:true},
    {label:"p181",openedBy:"agent"}
  ],
  spinnerVisible:false,
  navItems:[
    {cid:"run1",badge:{cls:"in-progress",fonticon:"progress_activity"}},
    {cid:"unr1",badge:{cls:"unread"}},
    {cid:"inp1",badge:{cls:"needs-input",fonticon:"flag"}},
    {cid:"idl1",badge:{}},
    {cid:"unk1",badge:{cls:"mystery"}},
    {cid:"bad1",hrefCid:"other1",badge:{cls:"unread"}}
  ]
})
assert.deepEqual(sc.touched,["p181"],"skips known-hung p1 and /sorry/ p147 completely")
assert.equal(sc.out.status,"ok")
assert.equal(sc.out.sidebarReady,true)
assert.equal(sc.out.sidebarLoading,false)
assert.equal(sc.out.sorryTabCount,1)
assert.deepEqual(sc.out.items,{
  run1:{state:"running"},unr1:{state:"unread"},inp1:{state:"needs_input"},
  idl1:{state:"idle"},unk1:{state:"unknown"}
})
assert.ok(!JSON.stringify(sc.out).includes("title"))
// Hidden-spinner vs visible-spinner keeps sidebarReady true while separating sidebarLoading.
sc=await scanCase({tabs:[{label:"p181"}],spinnerVisible:true,navItems:[{cid:"run1",badge:{fonticon:"progress_activity"}}]})
assert.deepEqual([sc.out.sidebarReady,sc.out.sidebarLoading,sc.out.items.run1.state],[true,true,"running"])
// Verification and consent hand off immediately.
sc=await scanCase({tabs:[{label:"p181"}],verify:true})
assert.deepEqual([sc.out.error,sc.handed],["Google verification required",1])
fs.rmSync(os.homedir()+"/.local/state/gemini-ego/monitor-gate.json",{force:true})
sc=await scanCase({tabs:[{label:"p181"}],consent:true})
assert.deepEqual([sc.out.error,sc.handed],["Gemini task consent required",1])
fs.rmSync(os.homedir()+"/.local/state/gemini-ego/monitor-gate.json",{force:true})
console.log("PASS scan_sidebar: exact badge classes, hidden/visible spinner, skips hung/sorry, privacy clean, captcha/consent handoff")

// Bug D regression: healthy p181 is tried before known-hung user p1, and busy p181 does NOT cool space 7 via p1.
async function bugDCase(){
  fs.writeFileSync(os.homedir()+"/.local/state/gemini-ego/availability.json",JSON.stringify({hung:{"7:p1":Date.now()},recent:{}}))
  let touched=[],out
  const p1={url:()=>base+"/old",snapshot(){assert.fail("must not touch hung user tab")},evaluate(){assert.fail("must not probe hung user tab")}}
  const p181={url:()=>base+"/busy",evaluate(cb){
    touched.push("p181")
    const c=cb.toString()
    if(c.includes("reCAPTCHA")) return false
    if(c.includes("const account")) return {url:base+"/busy",verified:true,task:true,model:"Neon",draft:"user typing",turns:[{turn:"t",answer:"",done:false}]}
    return false
  }}
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
    ()=>[profile],()=>assert.fail(),
    {action:"wait",id:"want",turn:"want",wait:0,preferred:7,activeChats:[]},
    {log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},
    ()=>[{id:7,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}],
    ()=>assert.fail(),
    ()=>({tabs:()=>[{label:"p1",openedBy:"unknown",url:base+"/old",page:p1},{label:"p181",openedBy:"agent",url:base+"/busy",page:p181}]}),
    cb=>cb()
  )
  return {out,touched,av:availability()}
}
let bd=await bugDCase()
assert.deepEqual([...new Set(bd.touched)],["p181"])
assert.equal(bd.out.diagnostic.reason,"not_idle","must NOT blame hung p1 or trigger hung cooldown")
assert.notEqual(bd.av.recent["7"]?.reason,"hung")
console.log("PASS Bug D: known-hung user tab skipped when healthy tab exists; no collateral space hung cooldown")

// Needs-input sidebar badge must NOT override authoritative page evidence (P0-2 fix).
assert.equal((await read("正常回复",{progress:"完成",sidebarNeedsInput:true})).status,"completed")
assert.equal((await read("仍在运行",{progress:"执行中",sidebarNeedsInput:true})).status,"generating")
// Consent handOff failure must preserve gate classification (P0-6 fix).
async function consentHandOffFail(){
  let out
  const page={url:()=>base+"/cur",evaluate:()=>({gate:"consent"})}
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
    ()=>[profile],()=>assert.fail(),{action:"scan_sidebar",preferred:7,clientPid:99},
    {log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},
    ()=>[{id:7,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}],
    ()=>assert.fail(),
    ()=>({handOff(){throw Error("handOff boom")},tabs:()=>[{label:"p181",openedBy:"agent",url:base+"/cur",page}]}),
    cb=>cb()
  )
  return out
}
let chf=await consentHandOffFail()
assert.deepEqual([chf.status,chf.gate,chf.error],["failed","consent","Gemini task consent required"])
fs.rmSync(os.homedir()+"/.local/state/gemini-ego/monitor-gate.json",{force:true})
// Only /sorry/ tab present -> must emit verification gate without evaluating it (P0-5).
sc=await scanCase({tabs:[{label:"p147",url:"https://www.google.com/sorry/index?continue=x",sorry:true}]})
assert.deepEqual([sc.touched,sc.out.gate,sc.out.error],[[],"verification","Google verification required"])
fs.rmSync(os.homedir()+"/.local/state/gemini-ego/monitor-gate.json",{force:true})
// Disk monitor-gate.json blocks even legacy callers immediately (P0-13 defense in depth).
const gf=os.homedir()+"/.local/state/gemini-ego/monitor-gate.json"
fs.writeFileSync(gf,JSON.stringify({kind:"verification",source:"scan_sidebar"}))
let blocked=await scanCase({tabs:[{label:"p181"}]})
fs.rmSync(gf,{force:true})
assert.deepEqual([blocked.touched,blocked.out.gate,blocked.out.error],[[],"verification","Google verification required"])
console.log("PASS P0-2/P0-5/P0-6/P0-13: badge advisory only, sorry-only gated, handOff-safe, disk gate blocks driver")

// Round-3 assertions: P0-06 (user tab never cleared/reloaded, stash failure blocks clear), P0-10 (pill scoped to last turn), P0-05 (checkDialog handOff).
async function r3PillAndPrivacy(){
  let out
  const mkC=(id,pill)=>({
    id,
    querySelector:sel=>{
      if(sel==="user-query .query-text") return null
      if(sel==="model-response") return {querySelectorAll:()=>[],querySelector:sel2=>sel2.includes("复制")?{}:null}
      if(sel===".remy-plan-pill") return pill?{innerText:pill}:null
      return null
    },
    querySelectorAll:()=>[]
  })
  const doc={
    querySelector:sel=>sel==='a[gem-open-account-menu]'?{innerText:"Example User Ultra"}:sel==='[data-test-id=bard-mode-menu-button]'?{innerText:"Neon"}:null,
    querySelectorAll:sel=>sel===".conversation-container"?[mkC("t1","等待用户确认"),mkC("t2",null)]:[]
  }
  const page={url:()=>base+"/c1",goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},evaluate(cb){
    const c=cb.toString()
    if(c.includes("reCAPTCHA")) return false
    if(c.includes("const account")) return Function("document","location","getComputedStyle","return ("+c+")")(doc,{origin:"https://gemini.google.com",pathname:"/u/1/app/c1"},()=>({visibility:"visible"}))()
    return {origin:"https://gemini.google.com",pathname:"/u/1/app/c1",lastTurn:"t2"}
  }}
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','setTimeout',source)(
    ()=>[profile],()=>({spaceId:1,page:()=>page,handOff(){}}),
    {space:"x",id:"c1",action:"status",turn:"t2",wait:0},{log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},()=>[],cb=>cb()
  )
  assert.notEqual(out.status,"needs_input","old turn approval pill must not terminate new turn")
  // activeCid omitted from scan_sidebar when not in trackedCids
  let scanOut
  const spPage={url:()=>base+"/private999",evaluate:cb=>{
    const d={querySelector:s=>s==='a[gem-open-account-menu]'?{innerText:"Example User Ultra"}:null,querySelectorAll:()=>[]}
    const items=[{getAttribute:()=>"c_tracked1",getClientRects:()=>[1],getBoundingClientRect:()=>({width:100,height:30}),checkVisibility:()=>true,querySelector:s=>s==="remy-goal-status-badge"?{querySelectorAll:()=>[]}:{href:base+"/tracked1"}}]
    d.querySelectorAll=s=>s==='gem-nav-list-item[data-test-id="conversation"]'?items:[]
    return Function("document","location","getComputedStyle","return ("+cb.toString()+")")(d,{origin:"https://gemini.google.com",pathname:"/u/1/app/private999"},()=>({visibility:"visible",opacity:"1"}))(["tracked1"])
  }}
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
    ()=>[profile],()=>assert.fail(),{action:"scan_sidebar",preferred:7,trackedCids:["tracked1"],clientPid:99},
    {log:r=>{if(r.startsWith("RESULT"))scanOut=JSON.parse(r.slice(7))}},
    ()=>[{id:7,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}],
    ()=>assert.fail(),()=>({handOff(){},tabs:()=>[{label:"p181",openedBy:"agent",url:base+"/private999",page:spPage}]}),cb=>cb()
  )
  assert.equal(scanOut.activeCid,"","untracked activeCid must not leak")
}
await r3PillAndPrivacy()
// P0-05 checkDialog consent handOff failure still emits gate:"consent".
async function r3CheckDialogFail(){
  let out
  const page={url:()=>base+"/c1",goto(){assert.fail("must not navigate")},snapshot(){},waitForSelector(){},waitForFunction(){},
    evaluate(cb){
      const c=cb.toString()
      if(c.includes("const labels=")) return "consent"
      if(c.includes("reCAPTCHA") || c.includes("将任务交给")) return null
      if(c.includes("const account")) return {url:base+"/c1",verified:true,task:true,model:"Neon",draft:"",turns:[{turn:"t1",answer:"ok",done:true}]}
      return false
    }}
  fs.rmSync(os.homedir()+"/.local/state/gemini-ego/availability.json",{force:true})
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
    ()=>[profile],()=>assert.fail(),
    {action:"send",id:"c1",message:"hi",wait:0,preferred:7},{log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},
    ()=>[{id:7,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}],
    ()=>assert.fail(),()=>({handOff(){throw Error("handoff dead")},tabs:()=>[{label:"p2",openedBy:"agent",url:base+"/c1",page}]}),cb=>cb()
  )
  assert.deepEqual([out.gate,out.error,out.handOffOk],["consent","Gemini task consent required",false])
  fs.rmSync(os.homedir()+"/.local/state/gemini-ego/monitor-gate.json",{force:true})
}
await r3CheckDialogFail()
// P0-06 user tab with stale draft is never cleared or reloaded.
async function r3UserTabUntouched(){
  let cleared=0,reloaded=0,out
  const page={url:()=>base,goto(){reloaded++},snapshot(){},waitForSelector(){},waitForFunction(){},
    evaluate(cb){
      const c=cb.toString()
      if(c.includes("execCommand")){cleared++;return true}
      if(c.includes("reCAPTCHA") || c.includes("将任务交给")) return null
      if(c.includes("const account")) return {url:base,verified:true,task:true,model:"Neon",draft:"user private draft",turns:[]}
      return false
    }}
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
    ()=>[profile],()=>assert.fail(),{action:"send",id:"",message:"hi",wait:0,preferred:7},
    {log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},
    ()=>[{id:7,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}],
    ()=>assert.fail(),()=>({handOff(){},tabs:()=>[{label:"p1",openedBy:"unknown",url:base,page}]}),cb=>cb()
  )
  assert.deepEqual([cleared,reloaded,out.error],[0,0,"No idle Gemini tab"])
}
await r3UserTabUntouched()
console.log("PASS Round-3: scoped plan pill, untracked activeCid hidden, checkDialog handOff-safe, user tab draft untouched")

// Remy confirmation-card detection, resolved-card awaiting guard, promptless post-decision isolation, and download guard.
async function remyConfirmationSuite(){
  const cid="abc12345"
  const cardText="运行命令\nThis action has been flagged as potentially unsafe.\nCwd: /working_dir/c_abc12345\n不允许\n允许"
  const mkBtn=(text,disabled=false,onClick=null)=>({innerText:text,disabled,getClientRects:()=>[1],scrollIntoView(){},click(){if(onClick)onClick()}})
  const mkConfCard=(text,btns)=>({innerText:text,getClientRects:()=>[1],querySelectorAll:sel=>sel==="button"?btns:[]})
  const mkContainer=({id,promptText="",answerText="",msgTexts=null,done=true,pill="",confCard=null,artifactName="",busySpin=false,errText="",agents=false})=>{
    const dlBtn=artifactName?{
      getAttribute:a=>a==="aria-label"?`下载“${artifactName}”`:null,
      innerText:"下载",getClientRects:()=>[1],
      closest:()=>({innerText:`${artifactName}\nZIP`,querySelector:()=>null})
    }:null
    const resp={
      querySelectorAll:sel=>{
        if(sel==="remy-confirmation-card-v2") return confCard?[confCard]:[]
        if(sel==="button[aria-label]") return dlBtn?[dlBtn]:[]
        if(sel==="remy-subagents-status-row") return agents?[{getClientRects:()=>[1]}]:[]
        if(sel.includes("复制")) return done?[{}]:[]
        if(sel.includes("mat-progress-spinner")) return busySpin?[{}]:[]
        if(sel.includes("[role=alert]")) return errText?[{innerText:errText}]:[]
        return []
      },
      querySelector:sel=>{
        if(sel.includes("复制")) return done?{}:null
        if(sel.includes("mat-progress-spinner")) return busySpin?{}:null
        if(sel.includes("[role=alert]")) return errText?{innerText:errText}:null
        return null
      }
    }
    const msgs=Array.isArray(msgTexts)?msgTexts.map(t=>({innerText:t,getClientRects:()=>[1]})):(answerText?[{innerText:answerText,getClientRects:()=>[1]}]:[])
    return {
      id,
      querySelector:sel=>{
        if(sel==="model-response") return resp
        if(sel==="user-query .query-text") return promptText?{children:[{tagName:"P",classList:{contains:()=>false},textContent:promptText}]}:null
        if(sel===".remy-plan-pill") return pill?{innerText:pill}:null
        return null
      },
      querySelectorAll:sel=>{
        if(sel==="model-response message-content") return msgs
        if(sel===".remy-plan-pill") return pill?[{innerText:pill}]:[]
        return []
      }
    }
  }
  const runEval=(doc,cb,arg)=>Function("document","location","getComputedStyle","return ("+cb.toString()+")")(
    doc,{origin:"https://gemini.google.com",pathname:`/u/1/app/${cid}`},()=>({visibility:"visible",opacity:"1"})
  )(arg)
  const mkDoc=(containers,busy=false)=>({
    querySelector:sel=>{
      if(sel==='a[gem-open-account-menu]') return {innerText:"Example User Ultra"}
      if(sel==='[data-test-id=bard-mode-menu-button]') return {innerText:"Neon"}
      if(sel==='chat-window.is-remy-mode') return {}
      return null
    },
    querySelectorAll:sel=>{
      if(sel===".conversation-container") return containers
      if(sel.includes("停止回答")) return busy?[{disabled:false,getClientRects:()=>[1]}]:[]
      return []
    }
  })
  const runAction=async(containers,extraArgs={})=>{
    let out
    const doc=mkDoc(containers,Boolean(extraArgs.busy))
    const page={url:()=>`${base}/${cid}`,goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},evaluate:(cb,arg)=>runEval(doc,cb,arg)}
    await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
      ()=>[profile],()=>({spaceId:1,page:()=>page,handOff(){}}),
      {space:"x",id:cid,wait:0,...extraArgs},{log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},()=>[],()=>assert.fail(),()=>assert.fail(),cb=>cb()
    )
    return out
  }

  // 1. Active confirmation card with pill="已完成" + done=true reports needs_input (NEVER completed, NEVER clicks), and strips internal keys in read history.
  let clicks=0
  const activeCard=mkConfCard(cardText,[mkBtn("不允许"),mkBtn("允许",false,()=>{clicks++})])
  const r1=await runAction([mkContainer({id:"t1",promptText:"do task",answerText:"您确定要继续执行此操作吗？",done:true,pill:"已完成",confCard:activeCard})],{action:"read",turn:"t1"})
  assert.deepEqual([clicks,r1.status],[0,"needs_input"])
  for(const k of ["activeConfCard","resolvedConfCard","hasPostDecision","postDecisionProgress","activeContainerIds","pill"]){
    assert.equal(k in r1.turns[0],false,`internal key ${k} leaked`)
  }
  const r1w=await runAction([mkContainer({id:"t1",promptText:"do task",answerText:"您确定要继续执行此操作吗？",done:true,pill:"已完成",confCard:activeCard})],{action:"wait",turn:"t1"})
  assert.deepEqual([clicks,r1w.status],[0,"needs_input"])

  // 2. Active confirmation card alongside trailing visible message still reports needs_input.
  const postMsg={innerText:"trailing note",getClientRects:()=>[1]}
  const trailCard={innerText:cardText,getClientRects:()=>[1],querySelectorAll:sel=>sel==="button"?[mkBtn("不允许",false),mkBtn("允许",false)]:[],compareDocumentPosition:n=>n===postMsg?4:0,contains:()=>false}
  const cTrail={
    id:"t1",
    querySelector:sel=>sel==="model-response"?{querySelectorAll:s=>s==="remy-confirmation-card-v2"?[trailCard]:s==="message-content"?[postMsg]:[],querySelector:s=>s.includes("复制")?{}:null}:sel==="user-query .query-text"?{children:[{tagName:"P",classList:{contains:()=>false},textContent:"do task"}]}:null,
    querySelectorAll:sel=>sel==="model-response message-content"?[postMsg]:[]
  }
  assert.equal((await runAction([cTrail],{action:"wait",turn:"t1"})).status,"needs_input")

  // 3. Active confirmation card beats Stop button (busy), trailing promptless spinner, trailing alert error, and promptless completed container.
  assert.equal((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:false,confCard:activeCard}),
    mkContainer({id:"t2",promptText:"",answerText:"Trailing",done:true})
  ],{action:"wait",turn:"t1"})).status,"needs_input")
  assert.equal((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:false,confCard:activeCard})
  ],{action:"wait",turn:"t1",busy:true})).status,"needs_input")
  assert.equal((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:false,confCard:activeCard}),
    mkContainer({id:"t2",promptText:"",answerText:"",done:false,busySpin:true})
  ],{action:"wait",turn:"t1"})).status,"needs_input")
  assert.equal((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:false,confCard:activeCard}),
    mkContainer({id:"t2",promptText:"",answerText:"",done:false,errText:"transient warning"})
  ],{action:"wait",turn:"t1"})).status,"needs_input")

  // 4. Resolved confirmation card (disabled buttons) beats stale "等待用户确认" pill, blank promptless tail, and whitespace-only multi-message tail -> stays generating and blocks download!
  const resolvedCard=mkConfCard(cardText,[mkBtn("不允许",true),mkBtn("允许",true)])
  assert.equal((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,pill:"等待用户确认",confCard:resolvedCard})
  ],{action:"wait",turn:"t1"})).status,"generating")
  assert.equal((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,pill:"等待用户确认",confCard:resolvedCard}),
    mkContainer({id:"t2",promptText:"",answerText:"",done:true})
  ],{action:"wait",turn:"t1"})).status,"generating")
  assert.equal((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,pill:"等待用户确认",confCard:resolvedCard}),
    mkContainer({id:"t2",promptText:"",msgTexts:["",""],done:true})
  ],{action:"wait",turn:"t1"})).status,"generating")
  assert.deepEqual((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,pill:"等待用户确认",confCard:resolvedCard,artifactName:"old"}),
    mkContainer({id:"t2",promptText:"",msgTexts:["",""],done:true})
  ],{action:"download",turn:"t1",downloadDir:"/tmp/out"})).error,"Conversation not completed")

  // 5. Resolved card followed by promptless final container isolates artifacts, answer, and clears stale pill!
  const r5=await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,pill:"等待用户确认",confCard:resolvedCard,artifactName:"old"}),
    mkContainer({id:"t2",promptText:"",answerText:"",done:true,pill:"",artifactName:"final"})
  ],{action:"wait",turn:"t1"})
  assert.deepEqual([r5.status,r5.reply,r5.artifacts.map(a=>a.name)],["completed","",["final"]])

  // 6. Explicit download rejects BOTH active (needs_input) AND resolved (awaiting continuation) confirmation turns even when done=true.
  assert.deepEqual((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,confCard:activeCard,artifactName:"old"})
  ],{action:"download",turn:"t1",downloadDir:"/tmp/out"})).error,"Conversation not completed")
  assert.deepEqual((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,confCard:resolvedCard,artifactName:"old"})
  ],{action:"download",turn:"t1",downloadDir:"/tmp/out"})).error,"Conversation not completed")

  // 7. Prompted follow-up ("允许"/"Allow") is NEVER silently merged into earlier turn -> keeps independent turns in read and honest Latest turn changed in anchored wait.
  const r7read=await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,confCard:resolvedCard}),
    mkContainer({id:"t2",promptText:"允许",answerText:"Final after approval",done:true,artifactName:"result"})
  ],{action:"read"})
  assert.equal(r7read.turns.length,2)
  assert.deepEqual((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,confCard:resolvedCard}),
    mkContainer({id:"t2",promptText:"允许",answerText:"Final after approval",done:true,artifactName:"result"})
  ],{action:"wait",turn:"t1"})).error,"Latest turn changed, use read")

  // 8. Round-2/3 P0-1: Same-container continuation after disabled card:
  //    a) Visible empty generated-file skeleton after disabled card stays generating and blocks download of pre-card old.zip.
  //    b) Pre-card Copy/alert/spinner are ignored; post-card draft without post-card Copy is NOT completed; post-card Copy completes cleanly.
  const oldBtn={getAttribute:a=>a==="aria-label"?"下载“old”":null,innerText:"下载",getClientRects:()=>[1],closest:()=>({innerText:"old\nZIP",querySelector:()=>null})}
  const newBtn={getAttribute:a=>a==="aria-label"?"下载“new”":null,innerText:"下载",getClientRects:()=>[1],closest:()=>({innerText:"new\nZIP",querySelector:()=>null})}
  const preMsg={innerText:"Confirm?",getClientRects:()=>[1]}
  const postAnswer={innerText:"Final",getClientRects:()=>[1]}
  const emptyFile={getClientRects:()=>[1],querySelectorAll:()=>[]}
  const preCopy={},postCopy={},preAlert={innerText:"old error"},preSpin={},postPill={innerText:"等待用户确认"}
  const sameCard={
    innerText:cardText,getClientRects:()=>[1],
    querySelectorAll:sel=>sel==="button"?[mkBtn("不允许",true),mkBtn("允许",true)]:[],
    compareDocumentPosition:n=>(n===emptyFile || n===postAnswer || n===newBtn || n===postCopy || n===postPill)?4:2,
    contains:()=>false
  }
  const mkSameCont=({withPostMsg=false,withNewBtn=false,withEmptyFile=false,withPostCopy=false,withPreNoise=false,withPostPill=false})=>({
    id:"t1",
    querySelector:sel=>{
      if(sel==="model-response") return {
        querySelectorAll:s=>{
          if(s==="remy-confirmation-card-v2") return [sameCard]
          if(s==="button[aria-label]") return withNewBtn?[oldBtn,newBtn]:[oldBtn]
          if(s==="generated-file") return withEmptyFile?[emptyFile]:[]
          if(s.includes("复制")) return withPostCopy?[preCopy,postCopy]:[preCopy]
          if(s.includes("[role=alert]")) return withPreNoise?[preAlert]:[]
          if(s.includes("mat-progress-spinner")) return withPreNoise?[preSpin]:[]
          return []
        },
        querySelector:s=>s.includes("复制")?preCopy:(withPreNoise && s.includes("[role=alert]")?preAlert:null)
      }
      if(sel==="user-query .query-text") return {children:[{tagName:"P",classList:{contains:()=>false},textContent:"do task"}]}
      if(sel===".remy-plan-pill") return {innerText:"等待用户确认"}
      return null
    },
    querySelectorAll:sel=>{
      if(sel==="model-response message-content") return withPostMsg?[preMsg,postAnswer]:[preMsg]
      if(sel===".remy-plan-pill") return withPostPill?[{innerText:"规划步骤"},postPill]:[{innerText:"等待用户确认"}]
      return []
    }
  })
  assert.equal((await runAction([mkSameCont({withEmptyFile:true})],{action:"wait",turn:"t1"})).status,"generating")
  assert.equal((await runAction([mkSameCont({withEmptyFile:true})],{action:"download",turn:"t1",downloadDir:"/tmp/out"})).error,"Conversation not completed")
  // Pre-card Copy + post-card draft/new.zip WITHOUT post-card Copy -> pending (never completed, download blocked)
  assert.equal((await runAction([mkSameCont({withPostMsg:true,withNewBtn:true,withPostCopy:false})],{action:"wait",turn:"t1"})).status,"pending")
  assert.equal((await runAction([mkSameCont({withPostMsg:true,withNewBtn:true,withPostCopy:false})],{action:"download",turn:"t1",downloadDir:"/tmp/out"})).error,"Conversation not completed")
  // Pre-card noise (Copy/alert/spinner) ignored when post-card Final + new.zip + post-card Copy are present
  const r8b=await runAction([mkSameCont({withPostMsg:true,withNewBtn:true,withPostCopy:true,withPreNoise:true})],{action:"wait",turn:"t1"})
  assert.deepEqual([r8b.status,r8b.reply,r8b.artifacts.map(a=>a.name)],["completed","Final",["new"]])

  // 9. Round-2 P0-2: Boxless (display:contents) card host with visible enabled buttons STILL reports needs_input.
  const boxlessCard={innerText:cardText,getClientRects:()=>[],querySelectorAll:sel=>sel==="button"?[mkBtn("不允许"),mkBtn("允许")]:[]}
  assert.equal((await runAction([mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,confCard:boxlessCard})],{action:"wait",turn:"t1"})).status,"needs_input")

  // 10. Round-2 P0-3 & Round-3 P0-4: Promptless leading container with active card beats trailing completed container AND satisfies cold-open readiness without user-query.
  assert.equal((await runAction([
    mkContainer({id:"t1",promptText:"",answerText:"Confirm?",done:false,confCard:activeCard}),
    mkContainer({id:"t2",promptText:"",answerText:"Done",done:true})
  ],{action:"wait"})).status,"needs_input")
  let promptlessWaitChecked=false
  const promptlessDoc={
    querySelector:sel=>{
      if(sel==='a[gem-open-account-menu]') return {innerText:"Example User Ultra"}
      if(sel==='[data-test-id=bard-mode-menu-button]') return {innerText:"Neon"}
      if(sel==='chat-window.is-remy-mode') return {}
      if(sel.includes('remy-confirmation-card-v2')){ promptlessWaitChecked=true; return activeCard }
      return null
    },
    querySelectorAll:sel=>sel===".conversation-container"?[mkContainer({id:"t1",promptText:"",answerText:"Confirm?",done:false,confCard:activeCard})]:[]
  }
  const r10open=await (async()=>{
    let out
    const page={
      url:()=>`${base}/${cid}`,goto(){},snapshot(){},waitForSelector(){},
      waitForFunction:(cb,arg)=>{ if(cb.toString().includes("user-query")){ const ok=runEval(promptlessDoc,cb,arg); assert.ok(ok,"promptless confirmation chat must pass cold-open waitForFunction") } },
      evaluate:(cb,arg)=>runEval(promptlessDoc,cb,arg)
    }
    await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
      ()=>[profile],()=>({spaceId:1,page:()=>page,handOff(){}}),
      {space:"x",id:cid,wait:0,action:"wait"},{log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},()=>[],()=>assert.fail(),()=>assert.fail(),cb=>cb()
    )
    return out
  })()
  assert.deepEqual([promptlessWaitChecked,r10open.status],[true,"needs_input"])

  // 11. Round-2 P0-4: Resolved card + promptless error preserves resolvedConfCard and blocks download (both as latest turn and when followed by newer turn).
  assert.equal((await runAction([
    mkContainer({id:"t1",promptText:"first",answerText:"Confirm?",done:true,confCard:resolvedCard,artifactName:"old"}),
    mkContainer({id:"t2",promptText:"",answerText:"",done:false,errText:"alert"})
  ],{action:"download",turn:"t1",downloadDir:"/tmp/out"})).error,"Conversation not completed")
  assert.equal((await runAction([
    mkContainer({id:"t1",promptText:"first",answerText:"Confirm?",done:true,confCard:resolvedCard,artifactName:"old"}),
    mkContainer({id:"t2",promptText:"",answerText:"",done:false,errText:"alert"}),
    mkContainer({id:"t3",promptText:"second",answerText:"OK",done:true})
  ],{action:"download",turn:"t1",downloadDir:"/tmp/out"})).error,"Latest turn changed, use read")

  // 12. Round-2/3 P1: Post-decision pill (in decision container OR separate pill-only container) before promptless draft preserves needs_input / generating progress.
  assert.equal((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,confCard:resolvedCard}),
    mkContainer({id:"t2",promptText:"",answerText:"",done:false,pill:"等待用户确认"}),
    mkContainer({id:"t3",promptText:"",answerText:"draft",done:true})
  ],{action:"wait",turn:"t1"})).status,"needs_input")
  assert.equal((await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,confCard:resolvedCard}),
    mkContainer({id:"t2",promptText:"",answerText:"",done:false,pill:"规划步骤"}),
    mkContainer({id:"t3",promptText:"",answerText:"draft",done:true})
  ],{action:"wait",turn:"t1"})).status,"generating")
  assert.equal((await runAction([
    mkSameCont({withPostPill:true}),
    mkContainer({id:"t2",promptText:"",answerText:"draft",done:true})
  ],{action:"wait",turn:"t1"})).status,"needs_input")

  // 13. Round-3/4 P0-1/2: Post-decision intermediate spinner (with OR without agents row) between disabled card and draft stays generating & blocks download!
  for(const agents of [true,false]){
    assert.equal((await runAction([
      mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,confCard:resolvedCard}),
      mkContainer({id:"t2",promptText:"",answerText:"",done:false,agents,busySpin:true}),
      mkContainer({id:"t3",promptText:"",answerText:"draft",done:true,artifactName:"x"})
    ],{action:"wait",turn:"t1"})).status,"generating")
    assert.equal((await runAction([
      mkContainer({id:"t1",promptText:"do task",answerText:"Confirm?",done:true,confCard:resolvedCard}),
      mkContainer({id:"t2",promptText:"",answerText:"",done:false,agents,busySpin:true}),
      mkContainer({id:"t3",promptText:"",answerText:"draft",done:true,artifactName:"x"})
    ],{action:"download",turn:"t1",downloadDir:"/tmp/out"})).error,"Conversation not completed")
  }

  // 14. Round-3 P1-3: History never leaks pre-decision answer/artifact when a subsequent resolved card has no continuation yet.
  const r14=await runAction([
    mkContainer({id:"t1",promptText:"do task",answerText:"old",done:true,artifactName:"old"}),
    mkContainer({id:"t2",promptText:"",answerText:"",done:false,confCard:resolvedCard})
  ],{action:"read"})
  assert.deepEqual([r14.status,r14.turns[0].answer,r14.turns[0].artifacts],["generating","",undefined])

  // 15. Round-3/4 Live download guard:
  //     a) Active card appearing under unchanged container ID blocks download with 0 clicks.
  //     b) Active card appearing in sibling container AFTER first click aborts second click AND refreshes status to needs_input (both explicit download & auto-download).
  let liveStateReads=0,liveDlClicks=0
  const dynCard={innerText:cardText,getClientRects:()=>[1],querySelectorAll:sel=>sel==="button"?[mkBtn("不允许"),mkBtn("允许")]:[]}
  const dynContainers=[mkContainer({id:"t1",promptText:"do task",answerText:"OK",done:true,artifactName:"ok"})]
  const dynDoc={
    querySelector:sel=>mkDoc(dynContainers).querySelector(sel),
    querySelectorAll:sel=>{
      if(sel===".conversation-container"){
        liveStateReads++
        if(liveStateReads>=4) dynContainers[0]=mkContainer({id:"t1",promptText:"do task",answerText:"OK",done:true,confCard:dynCard,artifactName:"ok"})
        return dynContainers
      }
      return mkDoc(dynContainers).querySelectorAll(sel)
    }
  }
  const r15=await (async()=>{
    let out
    const page={
      url:()=>`${base}/${cid}`,goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},
      click(){ liveDlClicks++ },
      evaluate:(cb,arg)=>runEval(dynDoc,cb,arg)
    }
    await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
      ()=>[profile],()=>({spaceId:1,page:()=>page,handOff(){}}),
      {space:"x",id:cid,wait:0,action:"download",turn:"t1",downloadDir:"/tmp/out"},{log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},()=>[],()=>assert.fail(),()=>assert.fail(),cb=>cb()
    )
    return out
  })()
  assert.deepEqual([liveDlClicks,r15.error],[0,"Conversation not completed"])

  // 15b. Two artifacts across sibling containers:
  //      - After 1st click, sibling container gets an active confirmation card -> 2nd click is ABORTED and auto-download returns fresh needs_input!
  //      - After 1st click, a new resolved card + newer completed sibling invalidates 2nd previously-tagged pre-decision artifact -> 2nd click is ABORTED!
  //      - Newly appended promptless confirmation container before auto-download returns fresh needs_input (NOT Latest turn changed)!
  for(const scenario of ["active_after_1st","new_boundary_after_1st","appended_confirm"]){
    for(const act of ["download","wait"]){
      const mkDlBtn=(name,ownerRef)=>({
        attrs:{},getAttribute(a){return a==="aria-label"?`下载“${name}”`:this.attrs[a]||null},
        setAttribute(a,v){this.attrs[a]=v},removeAttribute(a){delete this.attrs[a]},
        closest(sel){return sel===".conversation-container"?ownerRef():({innerText:`${name}\nZIP`,querySelector:()=>null})},
        innerText:"下载",getClientRects:()=>[1]
      })
      let phase=0,clicks2=0,c1,c2
      const b1=mkDlBtn("a",()=>c1),b2=mkDlBtn("b",()=>c2)
      const mkMultiCont=(id,promptText,btn,cardRef)=>({
        id,
        querySelector:sel=>{
          if(sel==="model-response") return {
            querySelectorAll:s=>{
              if(s==="remy-confirmation-card-v2") return cardRef()? [cardRef()] : []
              if(s==="button[aria-label]") return btn?[btn]:[]
              if(s.includes("复制")) return [{}]
              return []
            },
            querySelector:s=>s.includes("复制")?{}:null
          }
          if(sel==="user-query .query-text") return promptText?{children:[{tagName:"P",classList:{contains:()=>false},textContent:promptText}]}:null
          return null
        },
        querySelectorAll:sel=>sel==="model-response message-content"?[{innerText:"OK",getClientRects:()=>[1]}]:[]
      })
      c1=mkMultiCont("t1","do task",b1,()=>phase>0 && scenario==="active_after_1st"?dynCard:null)
      c2=mkMultiCont("t2","",b2,()=>null)
      const c3Res=mkMultiCont("t3","",null,()=>resolvedCard)
      const c4Post=mkMultiCont("t4","",null,()=>null)
      const c3Act=mkMultiCont("t3","",null,()=>dynCard)
      let reads=0
      const getConts=()=>{
        reads++
        if(scenario==="appended_confirm" && reads>=3) return [c1,c2,c3Act]
        if(scenario==="new_boundary_after_1st" && phase>0) return [c1,c2,c3Res,c4Post]
        return [c1,c2]
      }
      const doc2={
        querySelector:sel=>{
          if(sel.startsWith('[data-gemini-ego-dl="')){
            const v=sel.slice(21,-2)
            return [b1,b2].find(b=>b.attrs["data-gemini-ego-dl"]===v) || null
          }
          return mkDoc(getConts()).querySelector(sel)
        },
        querySelectorAll:sel=>mkDoc(getConts()).querySelectorAll(sel)
      }
      const tmpOut=fs.mkdtempSync(os.tmpdir()+"/gemini-ego-r5-")
      let out2
      const page2={
        url:()=>`${base}/${cid}`,goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},
        async click(){
          clicks2++
          phase=1
          throw Error("simulated first download error")
        },
        async evaluate(cb,arg){
          const code=cb.toString()
          if(code.includes("__geminiEgoOrigOpen") || (code.includes("data-gemini-ego-dl") && code.includes("removeAttribute"))) return
          return runEval(doc2,cb,arg)
        }
      }
      try {
        await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
          ()=>[profile],()=>({spaceId:1,page:()=>page2,handOff(){}}),
          {space:"x",id:cid,wait:0,action:act,turn:"t1",downloadDir:tmpOut},{log:r=>{if(r.startsWith("RESULT"))out2=JSON.parse(r.slice(7))}},()=>[],()=>assert.fail(),()=>assert.fail(),cb=>cb()
        )
      } finally { fs.rmSync(tmpOut,{recursive:true,force:true}) }
      if(scenario==="appended_confirm"){
        if(act==="download") assert.deepEqual([clicks2,out2.error],[0,"Conversation not completed"])
        else assert.deepEqual([clicks2,out2.status,out2.downloads],[0,"needs_input",undefined])
      } else if(scenario==="active_after_1st"){
        if(act==="download") assert.deepEqual([clicks2,out2.error],[1,"Conversation not completed"])
        else assert.deepEqual([clicks2,out2.status,out2.downloads],[1,"needs_input",undefined])
      } else {
        if(act==="download") assert.deepEqual([clicks2,out2.error],[1,"Conversation not completed"])
        else assert.deepEqual([clicks2,out2.status,out2.downloads],[1,"completed",undefined])
      }
    }
  }

  // 15c. Round-6/7 P0s & P1:
  //      - Moved target outside container OR orphaned outside model-response fails closed (0 clicks)
  //      - Sibling active card appearing between state() and final DOM guard blocks click (0 clicks)
  //      - Post-download new decision boundary OR same-count card replacement suppresses stale _downloadReport in auto-download & rejects explicit download
  for(const mode of ["moved_target","orphan_resp","sibling_late","post_dl_boundary","same_count_replace"]){
    for(const act of ["download","wait"]){
      let phase=0,clicks3=0,c1,c2,c4
      const mkBtn3=(name,ownerRef)=>({
        attrs:{},getAttribute(a){return a==="aria-label"?`下载“${name}”`:this.attrs[a]||null},
        setAttribute(a,v){this.attrs[a]=v},removeAttribute(a){delete this.attrs[a]},
        closest(sel){
          if(sel===".conversation-container") return (mode==="moved_target" && phase>0)?null:ownerRef()
          return {innerText:`${name}\nZIP`,querySelector:()=>null}
        },
        innerText:"下载",getClientRects:()=>[1]
      })
      const b1=mkBtn3("a",()=>c1),bNew=mkBtn3("new",()=>mode==="same_count_replace"?c1:c4)
      const mkCont3=(id,promptText,btnFn,cardRef)=>({
        id,
        querySelector:sel=>{
          if(sel==="model-response"){
            const btns=btnFn()
            return {
              contains:n=>btns.includes(n),
              querySelectorAll:s=>{
                if(s==="remy-confirmation-card-v2") return cardRef()?[cardRef()]:[]
                if(s==="button[aria-label]") return btns
                if(s.includes("复制")) return [{}]
                return []
              },
              querySelector:s=>s.includes("复制")?{}:null
            }
          }
          if(sel==="user-query .query-text") return promptText?{children:[{tagName:"P",classList:{contains:()=>false},textContent:promptText}]}:null
          return null
        },
        querySelectorAll:sel=>sel==="model-response message-content"?[{innerText:"OK",getClientRects:()=>[1]}]:[]
      })
      const mkCard3=(cmp)=>({
        attrs:{},setAttribute(k,v){this.attrs[k]=v},getAttribute(k){return this.attrs[k]||null},removeAttribute(k){delete this.attrs[k]},
        innerText:cardText,getClientRects:()=>[1],querySelectorAll:sel=>sel==="button"?[mkBtn("不允许",true),mkBtn("允许",true)]:[],
        compareDocumentPosition:cmp,contains:()=>false
      })
      const cardBefore=mkCard3(()=>4),cardAfter=mkCard3(n=>n===b1?2:4)
      c1=mkCont3("t1","do task",()=>mode==="orphan_resp" && phase>0?[]:mode==="same_count_replace" && phase>0?[bNew]:[b1],()=>mode==="same_count_replace"?(phase>0?cardAfter:cardBefore):null)
      c2=mkCont3("t2","",()=>[],()=>mode==="sibling_late" && phase>0?dynCard:null)
      const c3=mkCont3("t3","",()=>[],()=>resolvedCard)
      c4=mkCont3("t4","",()=>[bNew],()=>null)
      const getC=()=>mode==="post_dl_boundary" && phase>0?[c1,c2,c3,c4]:[c1,c2]
      const doc3={
        querySelector:sel=>{
          if(sel.startsWith('[data-gemini-ego-dl="')){
            const v=sel.slice(21,-2)
            return [b1,bNew].find(b=>b.attrs["data-gemini-ego-dl"]===v)||null
          }
          return mkDoc(getC()).querySelector(sel)
        },
        querySelectorAll:sel=>mkDoc(getC()).querySelectorAll(sel)
      }
      const tmpOut=fs.mkdtempSync(os.tmpdir()+"/gemini-ego-r7-")
      let out3
      const page3={
        url:()=>`${base}/${cid}`,goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},
        async click(){ clicks3++; phase=1 },
        async evaluate(cb,arg){
          const code=cb.toString()
          if(code.includes("__geminiEgoOrigOpen") || (code.includes("data-gemini-ego-dl") && code.includes("removeAttribute"))) return
          if(code.includes("urls:window.__geminiEgoDl")) return {urls:0,blobs:1,pending:0}
          if(code.includes("d.urls.length=0")) return {urls:[],blobs:[{filename:"a.zip",b64:Buffer.from("OK").toString("base64")}]}
          if(code.includes("const node=document.querySelector(sel)")){
            if(["moved_target","orphan_resp","sibling_late"].includes(mode)) phase=1
          }
          return runEval(doc3,cb,arg)
        }
      }
      try {
        await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
          ()=>[profile],()=>({spaceId:1,page:()=>page3,handOff(){}}),
          {space:"x",id:cid,wait:0,action:act,turn:"t1",downloadDir:tmpOut},{log:r=>{if(r.startsWith("RESULT"))out3=JSON.parse(r.slice(7))}},()=>[],()=>assert.fail(),()=>assert.fail(),cb=>cb()
        )
      } finally { fs.rmSync(tmpOut,{recursive:true,force:true}) }
      if(mode==="moved_target" || mode==="orphan_resp"){
        if(act==="download") assert.deepEqual([clicks3,out3.error],[0,"Conversation not completed"])
        else assert.deepEqual([clicks3,out3.downloads],[0,undefined])
      } else if(mode==="sibling_late"){
        if(act==="download") assert.deepEqual([clicks3,out3.error],[0,"Conversation not completed"])
        else assert.deepEqual([clicks3,out3.status,out3.downloads],[0,"needs_input",undefined])
      } else {
        if(act==="download") assert.deepEqual([clicks3,out3.error],[1,"Conversation not completed"])
        else assert.deepEqual([clicks3,out3.status,out3.artifacts.map(a=>a.name),out3.downloads],[1,"completed",["new"],undefined])
      }
    }
  }

  // 16. Round-8 P0-3 & P0-4:
  //     a) Wait without downloads catches an active confirmation card (or appended promptless card) on the final atomic snapshot!
  for(const kind of ["same_id_late","appended_late"]){
    let reads4=0
    const baseC=mkContainer({id:"t1",promptText:"do task",answerText:"OK",done:true})
    const lateAct=mkContainer({id:"t1",promptText:"do task",answerText:"OK",done:true,confCard:dynCard})
    const appAct=mkContainer({id:"t2",promptText:"",answerText:"Confirm?",done:false,confCard:dynCard})
    const get4=()=>{
      reads4++
      if(reads4>=4) return kind==="same_id_late"?[lateAct]:[baseC,appAct]
      return [baseC]
    }
    const d4={querySelector:s=>mkDoc(get4()).querySelector(s),querySelectorAll:s=>mkDoc(get4()).querySelectorAll(s)}
    let out4
    const p4={url:()=>`${base}/${cid}`,goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},evaluate:(cb,arg)=>runEval(d4,cb,arg)}
    await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
      ()=>[profile],()=>({spaceId:1,page:()=>p4,handOff(){}}),
      {space:"x",id:cid,wait:0,action:"wait",turn:"t1"},{log:r=>{if(r.startsWith("RESULT"))out4=JSON.parse(r.slice(7))}},()=>[],()=>assert.fail(),()=>assert.fail(),cb=>cb()
    )
    assert.equal(out4.status,"needs_input")
  }

  //     b) Export menu with empty leading entry ["", ".pdf", "Google Docs"] clicks ".pdf" and NEVER clicks "Google Docs"!
  {
    let clickedMenu="",expC1
    const expBtn={
      attrs:{},getAttribute(a){return a==="aria-label"?"导出":this.attrs[a]||null},
      setAttribute(a,v){this.attrs[a]=v},removeAttribute(a){delete this.attrs[a]},
      closest(sel){return sel===".conversation-container"?expC1:{innerText:"Report\nPDF",querySelector:()=>null}},
      innerText:"导出",getClientRects:()=>[1]
    }
    expC1={
      id:"t1",
      querySelector:sel=>{
        if(sel==="model-response") return {
          contains:n=>n===expBtn,
          querySelectorAll:s=>s==="button"?[expBtn]:s.includes("复制")?[{}]:[],
          querySelector:s=>s.includes("复制")?{}:null
        }
        if(sel==="user-query .query-text") return {children:[{tagName:"P",classList:{contains:()=>false},textContent:"do task"}]}
        return null
      },
      querySelectorAll:sel=>sel==="model-response message-content"?[{innerText:"OK",getClientRects:()=>[1]}]:[]
    }
    const menuNodes=[
      {innerText:"",click(){clickedMenu="EMPTY"}},
      {innerText:".pdf",click(){clickedMenu=".pdf"}},
      {innerText:"Google Docs",click(){clickedMenu="Google Docs"}}
    ]
    const d5={
      querySelector:sel=>sel.startsWith('[data-gemini-ego-exp="')?expBtn:mkDoc([expC1]).querySelector(sel),
      querySelectorAll:sel=>sel.includes('[role=menuitem]')?menuNodes:mkDoc([expC1]).querySelectorAll(sel)
    }
    const tmpOut=fs.mkdtempSync(os.tmpdir()+"/gemini-ego-menu-")
    let out5
    const p5={
      url:()=>`${base}/${cid}`,goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},
      async click(){},
      async evaluate(cb,arg){
        const code=cb.toString()
        if(code.includes("__geminiEgoOrigOpen") || (code.includes("data-gemini-ego-dl") && code.includes("removeAttribute"))) return
        if(code.includes("urls:window.__geminiEgoDl")) return {urls:0,blobs:1,pending:0}
        if(code.includes("d.urls.length=0")) return {urls:[],blobs:[{filename:"report.pdf",b64:Buffer.from("PDF").toString("base64")}]}
        return runEval(d5,cb,arg)
      }
    }
    try {
      await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
        ()=>[profile],()=>({spaceId:1,page:()=>p5,handOff(){}}),
        {space:"x",id:cid,wait:0,action:"download",turn:"t1",downloadDir:tmpOut},{log:r=>{if(r.startsWith("RESULT"))out5=JSON.parse(r.slice(7))}},()=>[],()=>assert.fail(),()=>assert.fail(),cb=>cb()
      )
    } finally { fs.rmSync(tmpOut,{recursive:true,force:true}) }
    assert.deepEqual([clickedMenu,out5.downloadSummary.ok],[".pdf",1])
  }

  console.log("PASS Remy confirmation: card needs_input detection, resolved awaiting guard, same-container & promptless isolation, per-click & boundary live download guard, no silent merge")
}
await remyConfirmationSuite()

async function wellbeingOpenSuite(){
  // 1. open(id) dismisses ONLY structural <digital-wellbeing-nudge> ("休息一下 / AI 助理 / 知道了") modal blocking sidebar links.
  //    Never touches consent dialogs, unrelated dialogs, text-only lookalikes, or dialogs containing confirmation cards.
  let spSeq=770
  for(const kind of ["wellbeing","consent","unknown","text_only_lookalike","nested_confirm"]){
    const sid=++spSeq
    let curId="oldChat",overlayOpen=true,dismissed=0,otherClicked=0,navClicks=0,out
    const mkDlg=()=>{
      if(!overlayOpen) return []
      const wbText="休息一下\n你已经与 Gemini 聊了好一会儿。\n与你对话的是 AI 助理，而不是真人。\n知道了"
      if(kind==="wellbeing"){
        const okBtn={innerText:"知道了",click(){dismissed++;overlayOpen=false}}
        const nudge={innerText:wbText,getClientRects:()=>[1],querySelectorAll:s=>s.includes("button")?[okBtn]:[]}
        return [{
          innerText:wbText,getClientRects:()=>[1],
          querySelector:s=>s==="digital-wellbeing-nudge"?nudge:null,
          querySelectorAll:s=>s.includes("button")?[okBtn]:[]
        }]
      }
      if(kind==="text_only_lookalike"){
        const btn={innerText:"知道了",click(){otherClicked++;overlayOpen=false}}
        return [{innerText:wbText,getClientRects:()=>[1],querySelector:()=>null,querySelectorAll:s=>s.includes("button")?[btn]:[]}]
      }
      if(kind==="nested_confirm"){
        const btn={innerText:"知道了",click(){otherClicked++;overlayOpen=false}}
        const nudge={innerText:wbText,getClientRects:()=>[1],querySelectorAll:s=>s.includes("button")?[btn]:[]}
        return [{
          innerText:wbText,getClientRects:()=>[1],
          querySelector:s=>s.includes("remy-confirmation-card-v2")?{}:(s==="digital-wellbeing-nudge"?nudge:null),
          querySelectorAll:s=>s.includes("button")?[btn]:[]
        }]
      }
      if(kind==="consent"){
        const btn={innerText:"继续",click(){otherClicked++;overlayOpen=false}}
        return [{innerText:"将任务交给 Gemini\n继续",getClientRects:()=>[1],querySelector:()=>null,querySelectorAll:s=>s.includes("button")?[btn]:[]}]
      }
      const btn={innerText:"知道了",click(){otherClicked++;overlayOpen=false}}
      return [{innerText:"删除对话？\n此操作无法撤销\n知道了",getClientRects:()=>[1],querySelector:()=>null,querySelectorAll:s=>s.includes("button")?[btn]:[]}]
    }
    const link={getClientRects:()=>[1],scrollIntoView(){}}
    const page={
      url:()=>`${base}/${curId}`,goto(){assert.fail("must not goto")},snapshot(){},waitForSelector(){},
      waitForFunction(cb,arg,opts){
        if(opts?.timeout===6000 && curId!=="targetChat") throw Error("page.waitForFunction timed out after 6000ms")
      },
      click(sel){
        navClicks++
        if(overlayOpen) throw Error("page.click timed out: <div class='cdk-overlay-backdrop'> intercepts pointer events")
        curId="targetChat"
      },
      evaluate(cb,arg){
        const code=cb.toString()
        if(code.includes("reCAPTCHA") && !code.includes("digital-wellbeing-nudge")) return false
        if(code.includes("const account")) return {
          verified:true,task:true,model:"Neon",draft:"",focused:false,busy:false,
          url:`${base}/${curId}`,
          turns:[{turn:curId==="targetChat"?"t2":"t1",prompt:"q",answer:"ok-"+curId,done:true}]
        }
        const doc={
          querySelector:sel=>sel.includes("/u/1/app/targetChat")?link:null,
          querySelectorAll:sel=>sel.includes("mat-dialog-container")?mkDlg():[]
        }
        return Function("document","location","getComputedStyle","return ("+code+")")(
          doc,{origin:"https://gemini.google.com",pathname:`/u/1/app/${curId}`},()=>({visibility:"visible",pointerEvents:"auto"})
        )(arg)
      }
    }
    await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
      ()=>[profile],()=>assert.fail(),{action:"wait",id:"targetChat",turn:"t2",wait:0},
      {log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},
      ()=>[{id:sid,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}],
      ()=>assert.fail(),()=>({tabs:()=>[{label:"p1",url:`${base}/oldChat`,page}],handOff(){}}),cb=>cb()
    )
    if(kind==="wellbeing") assert.deepEqual([dismissed,otherClicked,navClicks,out.status,out.reply],[1,0,1,"completed","ok-targetChat"])
    else assert.deepEqual([dismissed,otherClicked,out.error],[0,0,"Sidebar link obstructed"])
  }
  console.log("PASS Digital Wellbeing nudge: dismissed safely in open(), never touches consent or unrelated dialogs")
}
await wellbeingOpenSuite()

async function autoApproveSafeSuite(){
  const cid="abc12345"
  const mkBtn=(text,disabled=false,onClick=null)=>({innerText:text,disabled,getClientRects:()=>[1],click(){if(onClick)onClick()}})
  let jobSeq=0
  const runCase=async({cardText,codeText=null,extraBtn=null,expandTo=null,autoApproveSafe=true,adoptApprovedTurn=false,alreadyAdopted=false,alreadyResolved=false,unrelatedFollowup=false,approvedCardHashes=[],jobId=null,autoApproveMax=3,emptyTurnPolls=0})=>{
    const jid=jobId||`aa-job-${++jobSeq}`
    let approvedClicks=0,expanded=false,c2Reads=0
    const allowBtn=mkBtn("允许",alreadyResolved,()=>{approvedClicks++;allowBtn.disabled=true;denyBtn.disabled=true})
    const denyBtn=mkBtn("不允许",alreadyResolved)
    const expBtn=expandTo?mkBtn("展开文字",false,()=>{expanded=true}):null
    const card={
      get innerText(){return expanded?expandTo:cardText},
      getClientRects:()=>[1],
      querySelectorAll:sel=>{
        if(sel==="button") return [denyBtn,allowBtn,...(expBtn&&!expanded?[expBtn]:[]),...(extraBtn?[extraBtn]:[])]
        if(sel==="pre,code") return codeText?[{innerText:codeText}]:[]
        return []
      }
    }
    const c1={
      id:"t1",
      querySelector:sel=>{
        if(sel==="model-response") return {
          querySelectorAll:s=>s==="remy-confirmation-card-v2"?[card]:s.includes("复制")?[{}]:[],
          querySelector:s=>s.includes("复制")?{}:null
        }
        if(sel==="user-query .query-text") return {children:[{tagName:"P",classList:{contains:()=>false},textContent:"pack zip"}]}
        return null
      },
      querySelectorAll:sel=>sel==="model-response message-content"?(alreadyResolved?[]:[{innerText:"Confirm?",getClientRects:()=>[1]}]):[]
    }
    const c2={
      get id(){ c2Reads++; return (emptyTurnPolls>0 && c2Reads<=emptyTurnPolls) ? "" : "t2" },
      querySelector:sel=>{
        if(sel==="model-response") return {querySelectorAll:()=>[],querySelector:()=>null}
        if(sel==="user-query .query-text") return {children:[{tagName:"P",classList:{contains:()=>false},textContent:unrelatedFollowup?"别的指令":"允许"}]}
        return null
      },
      querySelectorAll:()=>[]
    }
    const getConts=()=>((approvedClicks>0 || alreadyAdopted || unrelatedFollowup)?[c1,c2]:[c1])
    const doc={
      querySelector:sel=>{
        if(sel==='a[gem-open-account-menu]') return {innerText:"Example User Ultra"}
        if(sel==='[data-test-id=bard-mode-menu-button]') return {innerText:"Neon"}
        if(sel==='chat-window.is-remy-mode') return {}
        return null
      },
      querySelectorAll:sel=>sel===".conversation-container"?getConts():[]
    }
    let out
    const page={
      url:()=>`${base}/${cid}`,goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},
      evaluate:(cb,arg)=>Function("document","location","getComputedStyle","return ("+cb.toString()+")")(
        doc,{origin:"https://gemini.google.com",pathname:`/u/1/app/${cid}`},()=>({visibility:"visible",opacity:"1"})
      )(arg)
    }
    await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
      ()=>[profile],()=>({spaceId:1,page:()=>page,handOff(){}}),
      {space:"x",job:jid,id:cid,wait:0,action:"wait",turn:"t1",autoApproveSafe,autoApproveMax,adoptApprovedTurn,approvedCardHashes},
      {log:r=>{if(r.startsWith("RESULT"))out=JSON.parse(r.slice(7))}},()=>[],()=>assert.fail(),()=>assert.fail(),cb=>cb()
    )
    return {out,approvedClicks,expanded,jid}
  }
  const safeCard=`运行命令\nmkdir -p /working_dir/c_${cid}/artifacts/file_generation/ttl=63d/output && rm -f /working_dir/c_${cid}/artifacts/file_generation/ttl=63d/output/result.zip && zip -j /working_dir/c_${cid}/artifacts/file_generation/ttl=63d/output/result.zip out/a.json && unzip -l /working_dir/c_${cid}/artifacts/file_generation/ttl=63d/output/result.zip\nCwd: /working_dir/c_${cid}/work\n请审核你认为可能敏感的操作和信息。了解相关风险\n不允许\n允许`
  // 1. Any Remy cloud-sandbox confirmation card with autoApproveSafe=true clicks Allow and advances turn to t2.
  const ok1=await runCase({cardText:safeCard,autoApproveSafe:true})
  assert.deepEqual([ok1.approvedClicks,ok1.out.status,ok1.out.approved,ok1.out.adoptedTurn,ok1.out.previousTurn,ok1.out.turn],[1,"generating",true,true,"t1","t2"])
  // 1b. Non-zip cloud sandbox commands (python, rm, pipes, collapsed, arbitrary commands) are ALSO auto-approved!
  for(const card of [
    `运行命令\npython3 -c "print(1)"\nCwd: /working_dir/c_${cid}\n不允许\n允许`,
    `运行命令\nrm -rf /working_dir/c_${cid}/tmp && bash run.sh | tee out.log\nCwd: /working_dir/c_${cid}\n不允许\n允许`,
    `运行命令\nzip ...\n展开文字\n不允许\n允许`,
    `访问外部链接\nhttps://example.com/doc\n不允许\n允许`,
  ]){
    const r=await runCase({cardText:card,autoApproveSafe:true})
    assert.deepEqual([r.approvedClicks,r.out.status,r.out.turn],[1,"generating","t2"])
  }
  // 1c. Pre-click durable ledger blocks duplicate (turn, cardText) hash AND cap exhaustion even without approvedCardHashes!
  const dupLedger=await runCase({cardText:safeCard,autoApproveSafe:true,jobId:ok1.jid})
  assert.deepEqual([dupLedger.approvedClicks,dupLedger.out.status],[0,"needs_input"])
  const capJob="cap-job-test"
  for(let k=1;k<=3;k++){
    const c=`运行命令\nzip -j result.zip out/f${k}.json\nCwd: /working_dir/c_${cid}\n不允许\n允许`
    assert.equal((await runCase({cardText:c,jobId:capJob,autoApproveMax:3})).approvedClicks,1)
  }
  const overCap=await runCase({cardText:`运行命令\nzip -j result.zip out/f4.json\nCwd: /working_dir/c_${cid}\n不允许\n允许`,jobId:capJob,autoApproveMax:3})
  assert.deepEqual([overCap.approvedClicks,overCap.out.status],[0,"needs_input"])
  // 2. When explicitly disabled (autoApproveSafe=false), NEVER clicks -> stays needs_input.
  const off2=await runCase({cardText:safeCard,autoApproveSafe:false})
  assert.deepEqual([off2.approvedClicks,off2.out.status],[0,"needs_input"])
  // 3. adoptApprovedTurn=true adopts immediate "允许" turn ONLY when prev turn has resolvedConfCard; rejects non-resolved or unrelated prompt!
  const ad1=await runCase({cardText:safeCard,autoApproveSafe:false,adoptApprovedTurn:true,alreadyAdopted:true,alreadyResolved:true})
  assert.deepEqual([ad1.approvedClicks,ad1.out.status,ad1.out.adoptedTurn,ad1.out.turn],[0,"generating",true,"t2"])
  const adUnres=await runCase({cardText:safeCard,autoApproveSafe:false,adoptApprovedTurn:true,alreadyAdopted:true,alreadyResolved:false})
  assert.equal(adUnres.out.error,"Latest turn changed, use read")
  const ad2=await runCase({cardText:safeCard,autoApproveSafe:false,adoptApprovedTurn:true,alreadyResolved:true,unrelatedFollowup:true})
  assert.equal(ad2.out.error,"Latest turn changed, use read")
  // 4. Empty-ID "允许" container right after click waits for real non-empty turn ID (never returns adoptedTurn with turn="")!
  const delayedId=await runCase({cardText:safeCard,autoApproveSafe:true,emptyTurnPolls:3})
  assert.deepEqual([delayedId.approvedClicks,delayedId.out.approved,delayedId.out.adoptedTurn,delayedId.out.turn],[1,true,true,"t2"])
  const alwaysEmpty=await runCase({cardText:safeCard,autoApproveSafe:true,emptyTurnPolls:99})
  assert.deepEqual([alwaysEmpty.approvedClicks,alwaysEmpty.out.approved,alwaysEmpty.out.adoptedTurn,alwaysEmpty.out.awaitingApproveTurn,alwaysEmpty.out.turn],[1,true,undefined,true,"t1"])
  console.log("PASS Remy auto-approve: unconditional cloud-sandbox Allow, opt-out guard, atomic dedup/cap, empty-turn guard & adoptApprovedTurn")
}
await autoApproveSafeSuite()

// Regression: wedged SPA router reload on agent tab (never on user/obstructed tab),
// early-stop expand(true, selector), and scan_sidebar selecting the freshest tab with most tracked matches.
async function sidebarNavReloadSuite(){
  fs.rmSync(os.homedir()+"/.local/state/gemini-ego/availability.json",{force:true})
  fs.rmSync(os.homedir()+"/.local/state/gemini-ego/monitor-gate.json",{force:true})
  async function navCase({openedBy="agent",obstruct=false,expandNeeded=false}){
    let cur="oldChat",clicks=0,gotos=[],wheels=0,targetPresent=!expandNeeded,out
    const page={
      url:()=>base+"/"+cur,
      goto(u){gotos.push(u);cur=u.split("/").pop()},
      snapshot(){},
      waitForSelector(){},
      waitForFunction(cb,arg,opts){
        if(opts?.timeout===6000 && cur!=="targetChat") throw Error("page.waitForFunction timed out after 6000ms")
      },
      mouse:{move(){},wheel(){wheels++;if(wheels>=1)targetPresent=true}},
      evaluate(cb,arg){
        const c=cb.toString()
        if(c.includes("reCAPTCHA") || c.includes("digital-wellbeing-nudge")) return false
        if(c.includes("const account")) return {
          verified:true,task:true,model:"Neon",draft:"",focused:false,busy:false,
          url:base+"/"+cur,
          turns:[{turn:cur==="targetChat"?"t2":"t1",answer:"ok-"+cur,done:true}]
        }
        if(c.includes("if(!el) return false") || c.includes("!!document.querySelector(sel)")) return targetPresent
        if(c.includes("scrollIntoView")) return undefined
        if(c.includes("remaining:")) return {count:20+wheels*10,x:50,y:200,visible:true,remaining:5000}
        if(c.includes("querySelector")) return targetPresent
        return false
      },
      click(){
        clicks++
        if(obstruct) throw Error("page.click timed out after 3006ms: <div> intercepts pointer events")
        if(expandNeeded && clicks===1) cur="targetChat"
      }
    }
    const space={id:7,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}
    await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
      ()=>[profile],()=>assert.fail("no new space"),
      {action:"wait",id:"targetChat",turn:"t2",wait:0,preferred:7,clientPid:99},
      {log:r=>{if(r.startsWith("RESULT "))out=JSON.parse(r.slice(7))}},
      ()=>[space],()=>assert.fail(),
      ()=>({tabs:()=>[{label:"p449",openedBy,url:base+"/oldChat",page}]}),
      cb=>cb()
    )
    return {out,clicks,gotos,wheels}
  }
  // 1. Wedged agent tab: 3 silent clicks -> reloads directly to targetChat and succeeds.
  const rAgent=await navCase({openedBy:"agent"})
  assert.deepEqual([rAgent.clicks,rAgent.gotos.length,rAgent.gotos[0],rAgent.out.status,rAgent.out.reply],[3,1,base+"/targetChat","completed","ok-targetChat"])
  // 2. User tab: NEVER reloads; preserves exact Sidebar navigation timed out.
  const rUser=await navCase({openedBy:"unknown"})
  assert.deepEqual([rUser.clicks,rUser.gotos.length,rUser.out.error],[3,0,"Sidebar navigation timed out"])
  // 3. Obstructed agent tab: NEVER reloads; preserves Sidebar link obstructed.
  const rObs=await navCase({openedBy:"agent",obstruct:true})
  assert.deepEqual([rObs.clicks,rObs.gotos.length,rObs.out.error],[3,0,"Sidebar link obstructed"])
  // 4. expand(true, selector) stops immediately after target link appears (1 wheel, not 60 loops).
  const rExp=await navCase({openedBy:"agent",expandNeeded:true})
  assert.deepEqual([rExp.wheels,rExp.clicks,rExp.gotos.length,rExp.out.reply],[1,1,0,"ok-targetChat"])
  // 5. scan_sidebar with stale p214 (0 tracked matches) + fresh p449 (2 tracked matches) selects p449!
  let scanOut
  const mkScanTab=(label,cids)=>({
    label,openedBy:"agent",url:base,
    page:{
      url:()=>base,goto(){assert.fail()},click(){assert.fail()},snapshot(){assert.fail()},
      evaluate(cb,arg){
        const items=cids.map(({cid,badge})=>({
          getClientRects:()=>[1],getBoundingClientRect:()=>({width:200,height:32}),
          checkVisibility:()=>true,getAttribute:k=>k==="data-conversation-id"?"c_"+cid:"",
          querySelector:s=>{
            if(s.startsWith("a[href")) return {href:base+"/"+cid}
            if(s==="remy-goal-status-badge") return badge?{querySelectorAll:q=>q.includes(badge)?[{getClientRects:()=>[1],getBoundingClientRect:()=>({width:12,height:12}),checkVisibility:()=>true}]:[]}:null
            return null
          }
        }))
        const doc={
          querySelector:s=>s.includes("gem-open-account-menu")?{innerText:"Example User Ultra"}:null,
          querySelectorAll:s=>s==='gem-nav-list-item[data-test-id="conversation"]'?items:[]
        }
        return Function("document","location","getComputedStyle","return ("+cb.toString()+")")(doc,{origin:"https://gemini.google.com",pathname:"/u/1/app"},()=>({visibility:"visible",opacity:"1"}))(arg)
      }
    }
  })
  await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
    ()=>[profile],()=>assert.fail(),
    {action:"scan_sidebar",preferred:7,clientPid:99,trackedCids:["fresh1","fresh2"]},
    {log:r=>{if(r.startsWith("RESULT "))scanOut=JSON.parse(r.slice(7))}},
    ()=>[{id:7,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}],
    ()=>assert.fail(),
    ()=>({handOff(){},tabs:()=>[
      mkScanTab("p214",[{cid:"ancient1",badge:"unread"}]),
      mkScanTab("p449",[{cid:"fresh1",badge:"unread"},{cid:"fresh2",badge:"in-progress"}])
    ]}),
    cb=>cb()
  )
  assert.equal(scanOut.status,"ok")
  assert.equal(scanOut.diagnostic.scannedTab,"p449")
  assert.deepEqual(scanOut.items,{fresh1:{state:"unread"},fresh2:{state:"running"}})
  console.log("PASS wedged sidebar nav reload (agent-only), early-stop expand, and scan_sidebar freshest-tab selection")
}
await sidebarNavReloadSuite()

// Regression: residual attachment chip on agent-owned tab is cleared (or reloaded on new chat) before send,
// while user-owned tab NEVER touches existing attachments and fails closed with "Existing attachment".
async function staleAttachmentSuite(){
  fs.rmSync(os.homedir()+"/.local/state/gemini-ego/availability.json",{force:true})
  fs.rmSync(os.homedir()+"/.local/state/gemini-ego/monitor-gate.json",{force:true})
  async function attCase({openedBy="agent",stubborn=false}){
    let chips=1,clearClicks=0,reloads=0,draft="",sent=false,out
    const page={
      url:()=>sent?base+"/new1":base,
      goto(u){reloads++;chips=0;draft=""},
      snapshot(){},waitForSelector(){},waitForFunction(){},
      mouse:{move(){},click(){}},
      keyboard:{paste(v){draft=v}},
      setInputFiles(){chips=1},
      click(sel){if(sel.includes("发送")||sel.includes("Send")){sent=true;draft=""}},
      evaluate(cb){
        const c=cb.toString()
        if(c.includes("reCAPTCHA")||c.includes("digital-wellbeing-nudge")||c.includes("const labels=")) return false
        if(c.includes("const account")) return {
          verified:true,task:true,model:"Neon",draft,focused:true,busy:false,
          url:sent?base+"/new1":base,
          turns:sent?[{turn:"t-new",prompt:"hello",answer:"ok",done:true}]:[]
        }
        if(c.includes("uploader-file-preview button")){clearClicks++;if(!stubborn)chips=0;return undefined}
        if(c.includes("chipCount:chips.length")) return {chipCount:chips,alerts:[],busy:false}
        if(c.includes("accept*=\".zip\"")) return 'input[type=file][accept*=".zip"]'
        if(c.includes("elementFromPoint")) return {x:1,y:1}
        if(c.includes("Another")||c.includes("activeElement")) return true
        if(c.includes("innerText")) return draft
        return false
      }
    }
    await new Fn('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)(
      ()=>[profile],()=>assert.fail("no new"),
      {action:"send",id:"",message:"hello",attachments:["/tmp/a.zip"],wait:0,preferred:7,clientPid:99},
      {log:r=>{if(r.startsWith("RESULT "))out=JSON.parse(r.slice(7))}},
      ()=>[{id:7,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}],
      ()=>assert.fail(),
      ()=>({tabs:()=>[{label:"p449",openedBy,url:base,page}]}),
      cb=>cb()
    )
    return {out,clearClicks,reloads,sent}
  }
  const a1=await attCase({openedBy:"agent",stubborn:false})
  assert.deepEqual([a1.clearClicks,a1.reloads,a1.sent,a1.out.status],[1,0,true,"completed"])
  const a2=await attCase({openedBy:"agent",stubborn:true})
  assert.deepEqual([a2.clearClicks,a2.reloads,a2.sent,a2.out.status],[1,1,true,"completed"])
  const u1=await attCase({openedBy:"unknown",stubborn:false})
  assert.deepEqual([u1.clearClicks,u1.reloads,u1.sent,u1.out.error],[0,0,false,"Existing attachment"])
  console.log("PASS stale attachment auto-clear / reload on agent tab, fail-closed on user tab")
}
await staleAttachmentSuite()
