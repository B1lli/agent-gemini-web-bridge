// Task-quota detection in browser.js. Usage: node scheduler-browser.mjs <browser.js>
import fs from 'node:fs'
import os from 'node:os'
import assert from 'node:assert/strict'
assert.ok(os.homedir().includes("gemini-ego-scheduler."))
const source=fs.readFileSync(process.argv[2],"utf8").replaceAll("__BASE_URL__","https://gemini.google.com/u/1/app").replaceAll("__BASE_PATH_RE__","\\/u\\/1\\/app").replaceAll("__BASE_PATH__","/u/1/app")
  .replaceAll("__PROFILE_ID__","Profile 1").replaceAll("__PROFILE_NAME__","Demo Profile").replaceAll("__ACCOUNT_MATCH__",'["Example User","Ultra"]').replaceAll("__MODEL__","Neon").replaceAll("__TASK_MODE__","true")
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
  const doc=()=>el("html",{},el("a",{"gem-open-account-menu":""},"Example User (user@example.com) Ultra"),el("chat-window",{class:"is-remy-mode"}),el("button",{"data-test-id":"bard-mode-menu-button"},"Neon"),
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
