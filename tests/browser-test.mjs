import fs from 'node:fs'
import assert from 'node:assert/strict'
const source=fs.readFileSync("browser.js","utf8").replaceAll("__BASE_URL__","https://gemini.google.com/u/1/app").replaceAll("__BASE_PATH_RE__","\\/u\\/1\\/app").replaceAll("__BASE_PATH__","/u/1/app")
  .replaceAll("__PROFILE_ID__","Profile 1").replaceAll("__PROFILE_NAME__","Demo Profile").replaceAll("__ACCOUNT_MATCH__",'["Example User","Ultra"]').replaceAll("__MODEL__","Neon").replaceAll("__TASK_MODE__","true")
const fn=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace',source)
const profile={id:'Profile 1',name:'Demo Profile'}
const base='https://gemini.google.com/u/1/app'
let sid='chat',calls=0,handed=0,created=0
const p={goto(){calls++},url(){return base},waitForFunction(){},waitForSelector(){},snapshot(){},evaluate(cb){
 if(cb.toString().includes("reCAPTCHA")) return false
 if(cb.toString().includes("const account"))return structuredClone(state)
 if(cb.toString().includes("new Map"))return [{id:sid}]
 return 0
}}
const task={page:()=>p,handOff(){handed++}}
let state
async function test(action,patch={},options={}){
 state={url:base+'/'+sid,verified:true,task:true,model:'Neon',turns:[{turn:'one',answer:'reply',done:true}],draft:'',...patch}
 let output
 await fn(()=>[profile],()=>{created++;return task},{space:'X',id:sid,action,wait:0,...options},{log:v=>output=JSON.parse(v.slice(7))},()=>options.reuse?[{name:'X',profileId:profile.id,ownership:'agent'}]:[],()=>task)
 return output
}
for(const [name,patch,action,expected] of [
 ['wrong account',{verified:false},'send','not verified'],['redirect',{url:base+'bad'},'send','Unexpected'],
 ['draft',{draft:'text'},'send','draft'],['busy',{busy:true},'send','Busy'],['ordinary chat',{task:false},'send','not in task'],
 ['wrong turn',{},'wait','changed'],['pending',{turns:[{turn:'one',answer:'partial'}]},'status','pending'],
 ['awaiting approval',{progress:'等待用户确认'},'status','needs_input'],['generation',{busy:true},'status','generating'],
 ['failed reply',{turns:[{error:'error'}]},'status','error']]){
 let r=await test(action,patch,{turn:action==='wait'?'wrong':undefined})
 assert.ok((r.error||r.status).includes(expected),JSON.stringify(r))
 assert.ok(!r.reply)
 console.log('PASS',name)
}
const before=[created,calls]
assert.equal((await test('wait',{},{reuse:true,turn:'one'})).reply,'reply')
assert.deepEqual([created,calls],before)
console.log('PASS reuses original tab without reload')
assert.equal((await test('read')).turns[0].answer,'reply')
assert.equal((await test('status')).reply,'reply')
assert.equal((await test('list',{url:base})).chats[0].id,sid)
console.log('PASS read/status/list')
p.url=()=> 'https://www.google.com/sorry/index'
assert.equal((await test('send')).error,'Google verification required')
assert.equal(handed,1)
console.log('PASS captcha handoff')
p.url=()=>base+'/chat'
const reused=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace',source)
async function reuseCase(ownership,draft,action) {
  state={url:base+'/chat',verified:true,task:true,model:'Neon',turns:[{turn:'one',answer:'reply',done:true}],draft}
  let result
  const space={id:11,name:'',profileId:profile.id,ownership,recentTabTitles:['Google Gemini']}
  await reused(()=>[profile],()=>assert.fail("new page"),{action,id:'chat',wait:0},{log:r=>result=JSON.parse(r.slice(7))},()=>[space],()=>assert.fail(),()=>({tabs:()=>[{label:'p3',url:state.url,page:p}]}))
  return result
}
const n=calls
assert.equal((await reuseCase("user","","read")).tab.label,"p3")
assert.equal((await reuseCase("user","draft","send")).error,"No idle Gemini tab")
assert.equal((await reuseCase("agent","","send")).error,"No idle Gemini tab")
assert.equal((await reuseCase("agentDelegatedToUser","","send")).error,"No idle Gemini tab")
assert.equal(calls,n)
console.log("PASS cross-task tab reuse, draft protection and no new pages during takeover")
const choices=[]
const spaces=[111,39].map(id=>({id,profileId:profile.id,ownership:"user",recentTabTitles:id===39?["Google Gemini"]:[]}))
async function choose(){
 let result
 state={url:base+'/chat',verified:true,task:true,model:'Neon',turns:[{turn:'one',answer:'reply',done:true}],draft:''}
 await reused(()=>[profile],()=>assert.fail('new page'),{action:'read',id:'chat',preferred:111,wait:0},{log:r=>result=JSON.parse(r.slice(7))},()=>spaces,()=>assert.fail(),id=>{
  choices.push(id)
  return {tabs:()=>id===111?[]:[{label:'p4',url:state.url,page:p}]}
 })
 return result
}
assert.equal((await choose()).reply,'reply')
spaces[0].recentTabTitles=['Google Gemini']
assert.equal((await choose()).diagnostic.reason,'no_matching_tab')
assert.equal((await choose()).reply,'reply')
assert.deepEqual(choices,[39,111,39])
console.log("PASS stale preferred space, retry on next eligible space")
// Exercise the complete send path with a fake rich editor and no external requests.
async function editorCase(dialog,afterClick=false,timeout=false,fault=null){
  const message="中aB🌏\n。"
  let draft="",focus=0,sends=0,pastes=0,events=[],handoffs=0,done=false,output
  const page={
    url:()=>base,goto(){},snapshot(){},waitForSelector(){},
    waitForFunction(cb,arg,opts){
      if(opts?.timeout===45000){
        if(timeout)throw Error("timed out")
        done=true
      }
    },
    evaluate(cb){
      const code=cb.toString()
      if(code.includes('const account'))return {verified:true,task:true,model:'Neon',draft,focused:focus>=2,url:done?base+"/123":base,
        turns:done?[{turn:"t",prompt:draft,answer:'ok',done:true}]:[]}
      if(code.includes('const labels='))return afterClick&&!sends?null:dialog
      if(code.includes("Another")||code.includes("activeElement"))return true
      if(code.includes("elementFromPoint"))return {x:1,y:1}
      return false
    },
    mouse:{move(){}},
    click(sel){
      if(sel.includes("ql-editor"))focus++
      else if(sel.includes("发送")){sends++;events.push("send")}
      else assert.fail(sel)
    },
    keyboard:{paste(text){
      events.push("paste")
      pastes++
      assert.equal(text,message)
      if(fault==="failure")throw Error("paste failure")
      draft=fault==="partial"?text.slice(0,2):text
    }}
  }
  const execute=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','setTimeout',source)
  await execute(()=>[profile],()=>({spaceId:1,page:()=>page,handOff(){handoffs++}}),
    {space:"test",id:"",action:"send",message,wait:0},{log:r=>output=JSON.parse(r.slice(7))},()=>[],(cb,ms)=>{if(pastes)events.push(ms);cb()})
  return {output,draft,focus,sends,handoffs,message,pastes,events}
}
const sent=await editorCase(null)
assert.equal(sent.output.reply,"ok")
assert.equal(sent.message,sent.draft)
assert.equal(sent.focus,2)
assert.equal(sent.sends,1)
for(const late of [false,true]){
 const test=await editorCase("consent",late)
 assert.equal(test.handoffs,1)
 assert.equal(test.sends,Number(late))
 assert.equal(test.output.error,"Gemini task consent required")
}
assert.equal((await editorCase("other")).sends,0)
assert.equal((await editorCase("wellbeing_dismissed")).sends,1)
const late=await editorCase(null,false,true)
assert.ok(late.output.submitting)
assert.equal(late.sends,1)
console.log("PASS mixed text, focus recovery, consent before/after send, unknown dialog, delayed receipt without resend")

assert.equal(sent.pastes,1)
assert.deepEqual(sent.events,["paste",3000,"send"])
for(const fault of ["partial","failure"]){
  const r=await editorCase(null,false,false,fault)
  assert.deepEqual(r.events,["paste",3000])
  assert.equal(r.sends,0)
  assert.equal(r.output.status,"failed")
}
console.log("PASS single native paste, 3-second hold, no retry or send on partial/failed paste")

// Regression: blank lines and consecutive spaces must match via textContent, and
// managed activeChats may be switched away from while unknown busy chats remain protected.
assert.ok(source.includes(".query-text-line')].map(x=>x.textContent)"))
async function activeChatCase(spaceId,activeChats){
  state={url:base+'/busyChat',verified:true,task:true,model:'Neon',busy:true,turns:[{turn:'t1',answer:'',done:false}],draft:''}
  let result
  const space={id:spaceId,name:'',profileId:profile.id,ownership:'user',recentTabTitles:['Google Gemini']}
  await reused(()=>[profile],()=>assert.fail("new page"),{action:'wait',id:'busyChat',turn:'t1',wait:0,activeChats},{log:r=>result=JSON.parse(r.slice(7))},()=>[space],()=>assert.fail(),()=>({tabs:()=>[{label:'p1',url:state.url,page:p}]}))
  let sendRes
  await reused(()=>[profile],()=>assert.fail("new page"),{action:'send',id:'',message:'hi',wait:0,activeChats},{log:r=>sendRes=JSON.parse(r.slice(7))},()=>[space],()=>assert.fail(),()=>({tabs:()=>[{label:'p1',url:state.url,page:p}]}))
  return {waitRes:result,sendRes}
}
const blockedUnknown=await activeChatCase(391,[])
assert.equal(blockedUnknown.sendRes.error,"No idle Gemini tab")
const allowedManaged=await activeChatCase(392,['busyChat'])
assert.equal(allowedManaged.sendRes.error,"Chat not found in sidebar")
console.log("PASS textContent prompt check and managed activeChats switching guard")

// Regression: Quill converts Markdown bullet/numbered lists into <ul>/<ol> on paste
// (and Gemini user-query renders them as .query-bullet-list/.query-numbered-list).
async function markdownListCase(message,draftLines,promptLines){
  let focus=0,sends=0,pastes=0,done=false,output
  const render=ls=>ls.map(l=>l.kind==="ul"?"- "+l.text:l.kind==="ol"?"1. "+l.text:l.text).join("\n")
  const page={
    url:()=>base,goto(){},snapshot(){},waitForSelector(){},
    waitForFunction(cb,arg,opts){ if(opts?.timeout===45000) done=true },
    evaluate(cb){
      const code=cb.toString()
      if(code.includes('const account'))return {
        verified:true,task:true,model:'Neon',focused:focus>=2,url:done?base+"/456":base,
        draft:pastes?render(draftLines):"",draftLines:pastes?draftLines:[],
        turns:done?[{turn:"t2",prompt:render(promptLines),promptLines,answer:'ok-md',done:true}]:[]
      }
      if(code.includes('const labels='))return null
      if(code.includes("Another")||code.includes("activeElement"))return true
      if(code.includes("elementFromPoint"))return {x:1,y:1}
      return false
    },
    mouse:{move(){}},
    click(sel){ if(sel.includes("ql-editor"))focus++; else if(sel.includes("发送"))sends++; else assert.fail(sel) },
    keyboard:{paste(text){ pastes++; assert.equal(text,message) }}
  }
  const execute=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','setTimeout',source)
  await execute(()=>[profile],()=>({spaceId:1,page:()=>page,handOff(){}}),
    {space:"md",id:"",action:"send",message,wait:0},{log:r=>output=JSON.parse(r.slice(7))},()=>[],(cb)=>cb())
  return {output,sends}
}
const mdMsg="## 标题\n- 第一项\n  * 嵌套项\n1. 序号一\n2. 序号二\n10. 跳号保留\n - diff 减号行"
const mdLines=[
  {kind:"p",text:"## 标题"},
  {kind:"ul",text:"第一项"},
  {kind:"ul",text:"嵌套项"},
  {kind:"ol",text:"序号一"},
  {kind:"ol",text:"序号二"},
  {kind:"p",text:"10. 跳号保留"},
  {kind:"ul",text:"diff 减号行"},
  {kind:"p",text:""}
]
const mdOk=await markdownListCase(mdMsg,mdLines,mdLines.slice(0,-1))
assert.equal(mdOk.sends,1)
assert.equal(mdOk.output.reply,"ok-md")
const mdTrunc=await markdownListCase(mdMsg,mdLines.slice(0,3),mdLines.slice(0,3))
assert.equal(mdTrunc.sends,0)
assert.equal(mdTrunc.output.error,"Draft differs, not sent")
const mdMutated=await markdownListCase(mdMsg,mdLines.map((x,i)=>i===1?{...x,text:"篡改项"}:x),mdLines)
assert.equal(mdMutated.sends,0)
assert.equal(mdMutated.output.error,"Draft differs, not sent")
const mdWrongKind=await markdownListCase("- bullet only",[{kind:"ol",text:"bullet only"}],[{kind:"ol",text:"bullet only"}])
assert.equal(mdWrongKind.sends,0)
assert.equal(mdWrongKind.output.error,"Draft differs, not sent")
console.log("PASS Quill/user-query Markdown list verification and tamper rejection")


// Regression: sidebar navigation retries on missed click / pointer interception, and fails cleanly.
async function sidebarSwitchCase(mode){
  let currentId="oldChat",clicks=0,output
  const page={
    url:()=>base+"/"+currentId,goto(){assert.fail("should not goto")},snapshot(){},waitForSelector(){},
    waitForFunction(cb,arg,opts){
      if(opts?.timeout===6000 && base+"/"+currentId!==base+"/targetChat") throw Error("page.waitForFunction timed out after 6000ms")
    },
    evaluate(cb){
      const code=cb.toString()
      if(code.includes("reCAPTCHA")) return false
      if(code.includes("const account")) return {
        verified:true,task:true,model:"Neon",draft:"",focused:false,busy:false,
        url:base+"/"+currentId,
        turns:[{turn:currentId==="targetChat"?"t2":"t1",answer:"ok-"+currentId,done:true}]
      }
      if(code.includes("querySelector")) return true
      return 0
    },
    click(){
      clicks++
      if(mode==="miss_once" && clicks>=2) currentId="targetChat"
      else if(mode==="obstruct_once"){
        if(clicks===1) throw Error("page.click timed out after 3006ms: <div> intercepts pointer events")
        currentId="targetChat"
      } else if(mode==="always_obstruct"){
        throw Error("page.click timed out after 3006ms: <div> intercepts pointer events")
      }
    }
  }
  const space={id:8,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}
  const exec=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)
  await exec(()=>[profile],()=>assert.fail("new page"),{action:"wait",id:"targetChat",turn:"t2",wait:0},
    {log:r=>output=JSON.parse(r.slice(7))},()=>[space],()=>assert.fail(),
    ()=>({tabs:()=>[{label:"p1",url:base+"/oldChat",page}]}),(cb)=>cb())
  return {output,clicks}
}
const rMiss=await sidebarSwitchCase("miss_once")
assert.equal(rMiss.output.reply,"ok-targetChat")
assert.equal(rMiss.clicks,2)
const rObs=await sidebarSwitchCase("obstruct_once")
assert.equal(rObs.output.reply,"ok-targetChat")
assert.equal(rObs.clicks,2)
const rAlwaysObs=await sidebarSwitchCase("always_obstruct")
assert.equal(rAlwaysObs.output.error,"Sidebar link obstructed")
assert.equal(rAlwaysObs.output.submitting,false)
assert.equal(rAlwaysObs.clicks,3)
const rAlwaysMiss=await sidebarSwitchCase("always_miss")
assert.equal(rAlwaysMiss.output.error,"Sidebar navigation timed out")
assert.equal(rAlwaysMiss.output.submitting,false)
assert.equal(rAlwaysMiss.clicks,3)
console.log("PASS sidebar navigation retry on missed click and pointer interception")

// Regression: Quill strips leading spaces before non-1 numbered/list-like <p> lines
// (even when no <ul>/<ol> exists in the prompt), and rolls back its own unsent paste on mismatch.
const leadNumMsg="Header\n 4. Planning, Installation and Commissioning of SCADA.\n 4.2 (c) Kept space"
const leadNumLines=[
  {kind:"p",text:"Header"},
  {kind:"p",text:"4. Planning, Installation and Commissioning of SCADA."},
  {kind:"p",text:" 4.2 (c) Kept space"}
]
const leadOk=await markdownListCase(leadNumMsg,leadNumLines,leadNumLines)
assert.equal(leadOk.sends,1)
assert.equal(leadOk.output.reply,"ok-md")
const leadPlainStrip=await markdownListCase("Header\n 4.2 (c) Kept space",[{kind:"p",text:"Header"},{kind:"p",text:"4.2 (c) Kept space"}],[])
assert.equal(leadPlainStrip.sends,0)
assert.equal(leadPlainStrip.output.error,"Draft differs, not sent")
async function rollbackCase(preExistingDraft){
  let draft=preExistingDraft,focus=0,clears=0,output
  const page={
    url:()=>base,goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},
    evaluate(cb){
      const code=cb.toString()
      if(code.includes("execCommand")){clears++;draft="";return true}
      if(code.includes("const account"))return {verified:true,task:true,model:"Neon",draft,focused:focus>=1,url:base,turns:[]}
      if(code.includes("const labels="))return null
      if(code.includes("Another")||code.includes("activeElement"))return true
      if(code.includes("elementFromPoint"))return {x:1,y:1}
      return false
    },
    mouse:{move(){}},
    click(sel){if(sel.includes("ql-editor"))focus++},
    keyboard:{paste(){draft="truncated"}}
  }
  const exec=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','setTimeout',source)
  await exec(()=>[profile],()=>({spaceId:1,page:()=>page,handOff(){}}),
    {space:"rb",id:"",action:"send",message:"full expected message",wait:0},{log:r=>output=JSON.parse(r.slice(7))},()=>[],cb=>cb())
  return {output,clears,draft}
}
const rbSelf=await rollbackCase("")
assert.equal(rbSelf.output.error,"Draft differs, not sent")
assert.equal(rbSelf.clears,1)
assert.equal(rbSelf.draft,"")
const rbUser=await rollbackCase("user draft")
assert.equal(rbUser.output.error,"No idle Gemini tab")
assert.equal(rbUser.clears,0)
assert.equal(rbUser.draft,"user draft")
console.log("PASS leading-space numbered paragraph match and self-paste rollback without touching fresh user drafts")

// Regression: stale unknown draft (>=20s), crash-leftover agent draft (0s via lastPaste),
// and stuck ghost tab (>=30s) all self-heal with verbatim draft backup + events.jsonl audit log.
import os from 'node:os'
import path from 'node:path'
const stateRoot=path.join(os.homedir(),".local","state","gemini-ego")
const availFile=path.join(stateRoot,"availability.json")
const eventsFile=path.join(stateRoot,"events.jsonl")
const stashDir=path.join(stateRoot,"stashed-drafts")

async function recoverySpaceCase({spaceId,draft="",busy=false,openedBy="agent",backdateDraftMs=0,backdateStuckMs=0,seedLastPaste=null}){
  let curDraft=draft,curBusy=busy,clears=0,gotos=0,focus=0,done=false,output
  if(seedLastPaste || backdateDraftMs || backdateStuckMs){
    const av=fs.existsSync(availFile)?JSON.parse(fs.readFileSync(availFile,"utf8")):{}
    const key=`${spaceId}:p1`
    if(backdateDraftMs && av.drafts?.[key]) av.drafts[key].firstSeen=Date.now()-backdateDraftMs
    if(backdateStuckMs && av.stuck?.[key]) av.stuck[key].firstSeen=Date.now()-backdateStuckMs
    if(seedLastPaste) av.lastPaste=seedLastPaste
    if(av.recent) delete av.recent[String(spaceId)]
    fs.writeFileSync(availFile,JSON.stringify(av))
  }
  const page={
    url:()=>done?base+"/sent"+spaceId:base,
    goto(){gotos++;curBusy=false},
    snapshot(){},waitForSelector(){},
    waitForFunction(cb,arg,opts){if(opts?.timeout===45000)done=true},
    evaluate(cb){
      const code=cb.toString()
      if(code.includes("execCommand")){clears++;curDraft="";return true}
      if(code.includes("innerText||\"\""))return curDraft
      if(code.includes("const account"))return {
        verified:true,task:true,model:"Neon",draft:curDraft,focused:focus>=1,busy:curBusy,
        url:done?base+"/sent"+spaceId:base,
        turns:done?[{turn:"t"+spaceId,prompt:curDraft,answer:"ok-"+spaceId,done:true}]:(curBusy?[{turn:"",prompt:"stuck",answer:"",done:false}]:[])
      }
      if(code.includes("const labels="))return null
      if(code.includes("Another")||code.includes("activeElement"))return true
      if(code.includes("elementFromPoint"))return {x:1,y:1}
      if(code.includes("reCAPTCHA"))return false
      return false
    },
    mouse:{move(){}},
    click(sel){if(sel.includes("ql-editor"))focus++},
    keyboard:{paste(text){curDraft=text}}
  }
  const space={id:spaceId,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}
  const exec=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)
  await exec(()=>[profile],()=>assert.fail("new page"),{action:"send",id:"",message:"hello "+spaceId,wait:0,job:"job-"+spaceId,project:"proj-test"},
    {log:r=>output=JSON.parse(r.slice(7))},()=>[space],()=>assert.fail(),
    ()=>({tabs:()=>[{label:"p1",url:base,openedBy,page}]}),cb=>cb())
  return {output,clears,gotos,curDraft,curBusy}
}
// 1. Fresh unknown draft blocks once, then after >=20s auto-stashes & clears.
const stale1=await recoverySpaceCase({spaceId:501,draft:"forgotten user draft text"})
assert.equal(stale1.output.error,"No idle Gemini tab")
assert.equal(stale1.clears,0)
const stale2=await recoverySpaceCase({spaceId:501,draft:"forgotten user draft text",backdateDraftMs:25000})
assert.equal(stale2.output.reply,"ok-501")
assert.equal(stale2.clears,1)
const stashes=fs.readdirSync(stashDir)
assert.ok(stashes.some(f=>fs.readFileSync(path.join(stashDir,f),"utf8").includes("forgotten user draft text")))

// 2. Crash-leftover agent draft (matching lastPaste hash) recovers immediately in 0s.
import crypto from 'node:crypto'
const leftover="crashed agent paste body"
const h=crypto.createHash("sha256").update(leftover).digest("hex")
const agentRec=await recoverySpaceCase({spaceId:502,draft:leftover,seedLastPaste:{hash:h,prefix:h,at:Date.now()}})
assert.equal(agentRec.output.reply,"ok-502")
assert.equal(agentRec.clears,1)

// 3. Stuck ghost tab (url=/u/1/app, busy=true, no chat id) reloads after >=30s.
const ghost1=await recoverySpaceCase({spaceId:503,busy:true,openedBy:"agent"})
assert.equal(ghost1.output.error,"No idle Gemini tab")
assert.equal(ghost1.gotos,0)
const ghost2=await recoverySpaceCase({spaceId:503,busy:true,openedBy:"agent",backdateStuckMs:35000})
assert.equal(ghost2.output.reply,"ok-503")
assert.equal(ghost2.gotos,1)

// 4. Verify structured events.jsonl recorded draft_stashed and ghost_tab_reset.
const evLines=fs.readFileSync(eventsFile,"utf8").trim().split("\n").map(l=>JSON.parse(l))
assert.ok(evLines.some(e=>e.event==="draft_stashed" && e.trigger==="stale_draft" && fs.existsSync(e.stashPath)))
assert.ok(evLines.some(e=>e.event==="draft_stashed" && e.trigger==="known_agent_draft"))
assert.ok(evLines.some(e=>e.event==="ghost_tab_reset" && e.spaceId===503))
console.log("PASS stale-draft auto-stash, 0s agent-draft recovery, ghost-tab reload, and events.jsonl audit log")

// Regression: automatic pre-submit tab refresh for hung renderer (Page.getFrameTree),
// blank unhydrated account shell, missing "任务" control, and frozen SPA nav (25s),
// while preserving strict wrong-account rejection and Google verification handoff.
async function autoRefreshCase(mode){
  let gotos=0,newPages=0,closed=0,focus=0,sends=0,pastes=0,handoffs=0,done=false,refreshed=false,curTask=!(mode==="missing_task" || mode==="captcha_after_refresh"),output
  const mkPage=(isReplacement=false)=>({
    url:()=>mode==="captcha_after_refresh" && refreshed ? "https://www.google.com/sorry/index" : (done?base+"/ok"+mode:base),
    goto(){
      gotos++
      if(mode==="dead_renderer" && !isReplacement) throw Error("Page.getFrameTree timed out, renderer is probably hung")
      refreshed=true
    },
    close(){closed++},
    snapshot(){},
    waitForSelector(){},
    waitForFunction(cb,arg,opts){
      if(opts?.timeout===25000 && mode==="spa_nav_hang" && !refreshed) throw Error("page.waitForFunction timed out after 25000ms")
      if(opts?.timeout===45000) done=true
    },
    evaluate(cb){
      const code=cb.toString()
      if(code.includes("reCAPTCHA")) return false
      if(code.includes("const account")){
        if((mode==="hung_renderer" || mode==="dead_renderer") && !refreshed) throw Error("Page p1 did not answer Page.getFrameTree within 15003ms, renderer is probably hung")
        if(mode==="blank_account" && !refreshed) return {verified:false,accountEmpty:true,url:base,draft:"",turns:[]}
        if(mode==="wrong_account_real") return {verified:false,accountEmpty:false,url:base,draft:"",turns:[]}
        if(mode==="spa_nav_hang" && !refreshed) return {verified:true,accountEmpty:false,task:true,model:"Neon",draft:"",busy:false,url:base+"/oldChat",turns:[{turn:"t0",answer:"a",done:true}]}
        return {
          verified:true,accountEmpty:false,task:curTask,model:"Neon",draft:pastes?"hello-"+mode:"",focused:focus>=1,busy:false,
          url:done?base+"/ok"+mode:base,
          turns:done?[{turn:"t-"+mode,prompt:"hello-"+mode,answer:"ans-"+mode,done:true}]:[]
        }
      }
      if(code.includes("querySelector") && mode==="spa_nav_hang") return true
      if(code.includes("const labels=")) return null
      if(code.includes("Another")||code.includes("activeElement")) return true
      if(code.includes("elementFromPoint")) return {x:1,y:1}
      return false
    },
    mouse:{move(){}},
    click(sel){
      if(/name="(任务|Tasks)"/.test(sel)){
        if(!refreshed) throw Error('page.click timed out after 3004ms: Locator loc=role:button[name="任务"] matched 0 elements')
        curTask=true
      } else if(sel.includes("ql-editor")) focus++
      else if(sel.includes("发送")) sends++
    },
    keyboard:{paste(){pastes++}}
  })
  const page=mkPage(false)
  const space={id:600+mode.length,name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}
  const exec=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)
  await exec(()=>[profile],()=>assert.fail("new space"),{action:"send",id:"",message:"hello-"+mode,wait:0,job:"job-"+mode,project:"proj-refresh"},
    {log:r=>output=JSON.parse(r.slice(7))},()=>[space],()=>assert.fail(),
    ()=>({tabs:()=>[{label:"p1",url:mode==="spa_nav_hang"?base+"/oldChat":base,page}],handOff(){handoffs++},newPage(){newPages++;return mkPage(true)}}),cb=>cb())
  return {output,gotos,newPages,closed,sends,pastes,handoffs}
}
const arHung=await autoRefreshCase("hung_renderer")
assert.equal(arHung.output.reply,"ans-hung_renderer")
assert.equal(arHung.gotos,1)
assert.equal(arHung.sends,1)
const arDead=await autoRefreshCase("dead_renderer")
assert.equal(arDead.output.reply,"ans-dead_renderer")
assert.equal(arDead.newPages,1)
assert.equal(arDead.closed,1)
const arBlank=await autoRefreshCase("blank_account")
assert.equal(arBlank.output.reply,"ans-blank_account")
assert.equal(arBlank.gotos,1)
const arWrong=await autoRefreshCase("wrong_account_real")
assert.equal(arWrong.output.error,"Gemini account not verified")
assert.equal(arWrong.gotos,0)
const arMissingTask=await autoRefreshCase("missing_task")
assert.equal(arMissingTask.output.reply,"ans-missing_task")
assert.equal(arMissingTask.gotos,1)
assert.equal(arMissingTask.pastes,1)
assert.equal(arMissingTask.sends,1)
const arCaptcha=await autoRefreshCase("captcha_after_refresh")
assert.equal(arCaptcha.output.error,"Google verification required")
assert.equal(arCaptcha.handoffs,1)
assert.equal(arCaptcha.sends,0)
const arEvents=fs.readFileSync(eventsFile,"utf8").trim().split("\n").map(l=>JSON.parse(l))
assert.ok(arEvents.some(e=>e.event==="tab_auto_refresh" && e.trigger==="hung_renderer_reload"))
assert.ok(arEvents.some(e=>e.event==="tab_auto_refresh" && e.trigger==="hung_renderer_new_tab"))
assert.ok(arEvents.some(e=>e.event==="tab_auto_refresh" && e.trigger==="blank_account_reload"))
assert.ok(arEvents.some(e=>e.event==="tab_auto_refresh" && e.trigger==="stale_controls_reload"))
console.log("PASS automatic pre-submit tab refresh (hung renderer, dead tab replacement, blank shell, missing task button) with wrong-account and captcha guards")

// Regression & Effect: thinking_level (effort) auto-check and upgrade to 高/High via 对话 mode
// before switching to 任务 mode, with English UI, graceful degradation, existing-chat guard, and verification failure guard.
async function thinkingLevelCase({id="",startTask=true,startModel="Neon",startLevel="低",english=false,menuHasThinking=true,stickLow=false}){
  const labels=english?["Low","Medium","High"]:["低","中","高"]
  let curTask=startTask,curModel=startModel,curLevel=startLevel,menuOpen=false,subOpen=false
  let focus=0,sends=0,pastes=0,done=false,radioClicks=0,chatToggleClicks=0,escapes=0,outputs=[]
  const page={
    url:()=>id?base+"/"+id:(done?base+"/sent-tl":base),
    goto(){},snapshot(){},waitForSelector(){},
    waitForFunction(cb,arg,opts){if(opts?.timeout===45000)done=true},
    evaluate(cb){
      const code=cb.toString()
      if(code.includes("reCAPTCHA")) return false
      if(code.includes("const account")) return {
        verified:true,accountEmpty:false,task:curTask,chatToggleName:id?"":(english?"Chat":"对话"),
        model:curModel,draft:pastes?"hi-tl":"",focused:focus>=1,busy:false,
        url:id?base+"/"+id:(done?base+"/sent-tl":base),
        turns:done?[...(id?[{turn:"t0",prompt:"old",answer:"prev",done:true}]:[]),{turn:"t-tl",prompt:"hi-tl",answer:"ans-tl",done:true}]:(id?[{turn:"t0",prompt:"old",answer:"prev",done:true}]:[])
      }
      if(code.includes("gem-menu-item[value=thinking_level]")) return menuOpen && !curTask && menuHasThinking
      if(code.includes(".submenu-container gem-menu-item[role=menuitemradio]")){
        if(!subOpen) return []
        return labels.map((label,index)=>({index,label,checked:label===curLevel}))
      }
      if(code.includes("pointerEvents!==\"none\"")) return menuOpen || subOpen
      if(code.includes("const labels=")) return null
      if(code.includes("Another")||code.includes("activeElement")) return true
      if(code.includes("elementFromPoint")) return {x:1,y:1}
      return false
    },
    mouse:{move(){}},
    click(sel){
      if(sel.includes('name="对话"') || sel.includes('name="Chat"')){chatToggleClicks++;curTask=false}
      else if(/name="(任务|Tasks)"/.test(sel)) curTask=true
      else if(sel.includes("bard-mode-menu-button")) menuOpen=true
      else if(sel.includes('name*="Neon"')){curModel="Neon";menuOpen=false;subOpen=false}
      else if(sel.includes("value=thinking_level")) subOpen=true
      else if(sel.includes("nth=")){
        const idx=Number(sel.split("nth=").pop())
        radioClicks++
        if(!stickLow) curLevel=labels[idx]
        menuOpen=false;subOpen=false
      }
      else if(sel.includes("ql-editor")) focus++
      else if(sel.includes("发送")) sends++
      else assert.fail("unexpected click: "+sel)
    },
    keyboard:{
      paste(){pastes++},
      press(key){if(key==="Escape"){escapes++;if(subOpen)subOpen=false;else menuOpen=false}}
    }
  }
  const space={id:700+startLevel.length+(english?10:0)+(id?20:0)+(menuHasThinking?0:40)+(stickLow?60:0),name:"",profileId:profile.id,ownership:"user",recentTabTitles:["Google Gemini"]}
  const exec=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)
  await exec(()=>[profile],()=>assert.fail("new space"),{action:"send",id,message:"hi-tl",wait:0,job:"job-tl",project:"proj-tl"},
    {log:r=>outputs.push(JSON.parse(r.slice(7)))},()=>[space],()=>assert.fail(),
    ()=>({tabs:()=>[{label:"p1",url:id?base+"/"+id:base,page}],handOff(){}}),cb=>cb())
  return {outputs,final:outputs.at(-1),sent:outputs.find(o=>o.status==="sent"),curTask,curModel,curLevel,radioClicks,chatToggleClicks,escapes,sends}
}
// 1. Upgrades 低 -> 高 even when tab started in 任务 mode
const tlUp=await thinkingLevelCase({startTask:true,startLevel:"低"})
assert.equal(tlUp.final.reply,"ans-tl")
assert.equal(tlUp.sent.thinkingLevel,"高")
assert.equal(tlUp.curTask,true)
assert.equal(tlUp.curLevel,"高")
assert.equal(tlUp.radioClicks,1)
assert.equal(tlUp.chatToggleClicks,1)
// 2. Idempotent when already 高 (no radio click)
const tlKeep=await thinkingLevelCase({startTask:false,startLevel:"高"})
assert.equal(tlKeep.final.reply,"ans-tl")
assert.equal(tlKeep.sent.thinkingLevel,"高")
assert.equal(tlKeep.curTask,true)
assert.equal(tlKeep.radioClicks,0)
assert.equal(tlKeep.chatToggleClicks,0)
// 3. English UI + non-Neon initial model (氦 -> Neon, Medium -> High)
const tlEn=await thinkingLevelCase({startTask:true,startModel:"氦",startLevel:"Medium",english:true})
assert.equal(tlEn.final.reply,"ans-tl")
assert.equal(tlEn.sent.thinkingLevel,"High")
assert.equal(tlEn.curModel,"Neon")
assert.equal(tlEn.curTask,true)
assert.equal(tlEn.radioClicks,1)
// 4. Graceful degradation if Gemini UI hides/removes thinking_level item
const tlMissing=await thinkingLevelCase({startTask:true,menuHasThinking:false})
assert.equal(tlMissing.final.reply,"ans-tl")
assert.equal(tlMissing.sent.thinkingLevel,undefined)
assert.equal(tlMissing.curTask,true)
// 5. Existing task conversation never clicks 对话 toggle
const tlExisting=await thinkingLevelCase({id:"existingChat",startTask:true,startLevel:"低"})
assert.equal(tlExisting.final.reply,"ans-tl")
assert.equal(tlExisting.chatToggleClicks,0)
assert.equal(tlExisting.radioClicks,0)
// 6. Unverified switch fails cleanly before paste/send
const tlFail=await thinkingLevelCase({startTask:true,startLevel:"低",stickLow:true})
assert.equal(tlFail.final.error,"Thinking level high not verified")
assert.equal(tlFail.sends,0)
const tlEvents=fs.readFileSync(eventsFile,"utf8").trim().split("\n").map(l=>JSON.parse(l))
assert.ok(tlEvents.some(e=>e.event==="thinking_level_set" && e.from==="低" && e.to==="高"))
assert.ok(tlEvents.some(e=>e.event==="thinking_level_set" && e.from==="Medium" && e.to==="High"))
assert.ok(tlEvents.some(e=>e.event==="thinking_level_unavailable" && e.reason==="menu_item_missing"))
console.log("PASS thinking_level auto-upgrade (低/Medium -> 高/High), idempotency, English UI, graceful fallback, existing-chat guard, and unverified-switch rejection")

// Attachment upload, rejection rollback, pre-existing chip guard, return-to-new-chat,
// multi-container promptTurnId aggregation, and Tree -> 代码 JSON viewer extraction.
async function attachCase({preChip=0,reject=false,pasteFail=false,hasNewChatLink=true,returnToNewCheck=false,multiContainer=false,jsonViewer=false,withSpinner=false}={}){
  const message="Run batch"
  let draft="",focus=0,chips=preChip,busySpin=withSpinner,spinPolls=0,alerts=[],uploads=[],clears=0,sends=0,pastes=0,returned=false,codePressed=false,codeClicks=0,done=false,outputs=[]
  const page={
    url:()=>done?base+"/b1":base,
    goto(){},
    snapshot(){},waitForSelector(){},
    waitForFunction(cb,arg,opts){
      if(opts?.timeout===45000) done=true
    },
    evaluate(cb,arg){
      const code=cb.toString()
      if(code.includes('const account')){
        if(multiContainer && done){
          return {
            verified:true,task:true,model:'Neon',draft:'',focused:false,url:base+"/b1",
            turns:[
              {turn:"prompt1",prompt:message,promptLines:[{kind:"p",text:message}],answer:"",done:false,error:""},
              {turn:"sys2",prompt:"",promptLines:[],answer:"你已停止此任务",done:false,error:"interrupted"},
              {turn:"final3",prompt:"",promptLines:[],answer:codePressed?'{"ok":true,"n":10}':'Tree collapsed',hasJsonViewer:jsonViewer,done:true,error:""},
            ]
          }
        }
        return {verified:true,task:true,model:'Neon',draft,focused:focus>=1,url:done?base+"/b1":base,
          turns:done?[{turn:"prompt1",prompt:draft,promptLines:[{kind:"p",text:draft}],answer:codePressed?'{"ok":true,"n":10}':"ok",hasJsonViewer:jsonViewer,done:true}]:[]}
      }
      if(code.includes('uploader-file-preview, file-preview')){
        if(busySpin && ++spinPolls>=2) busySpin=false
        return {chipCount:chips,alerts:[...alerts],busy:busySpin}
      }
      if(code.includes('data-gemini-ego-upload-btn')) return false
      if(code.includes('images-files-uploader input[type=file]')) return 'images-files-uploader input[type=file][accept*=".zip"]'
      if(code.includes('data-gemini-ego-newchat') && code.includes('hasLink')) return {hasLink:hasNewChatLink,hasShell:true}
      if(code.includes('didClick')){
        if(jsonViewer && !codePressed){ codePressed=true; codeClicks++; return true }
        return false
      }
      if(code.includes('btns=[...root.querySelectorAll') && code.includes('移除')){ clears++; chips=0; return true }
      if(code.includes('const labels=')) return null
      if(code.includes('Another')||code.includes('activeElement')) return true
      if(code.includes('elementFromPoint')) return {x:1,y:1}
      if(code.includes('execCommand')){ draft=""; return }
      return false
    },
    setInputFiles(sel,files){
      assert.ok(sel.includes('accept*=".zip"'),sel)
      uploads.push(files)
      if(reject) alerts=["不支持此文件类型"]
      else chips+=files.length
    },
    mouse:{move(){}},
    click(sel){
      if(sel.includes('ql-editor')) focus++
      else if(sel.includes('发送')) sends++
      else if(sel.includes('data-gemini-ego-newchat')) returned=true
      else assert.fail("unexpected click: "+sel)
    },
    keyboard:{
      paste(text){
        pastes++
        if(pasteFail) throw Error("paste boom")
        draft=text
      },
      press(){}
    }
  }
  const execute=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','setTimeout',source)
  await execute(()=>[profile],()=>({spaceId:9,page:()=>page,handOff(){}}),
    {space:"att",id:"",action:"send",message,attachments:["/tmp/batch.zip"],wait:returnToNewCheck?0:(multiContainer||jsonViewer?5:0)},
    {log:r=>outputs.push(JSON.parse(r.slice(7)))},()=>[],(cb)=>cb())
  return {output:outputs.at(-1),sentEvt:outputs.find(o=>o.status==="sent"),outputs,uploads,clears,sends,pastes,chips,draft,returned,codeClicks}
}
const attOk=await attachCase({returnToNewCheck:true,withSpinner:true})
assert.equal(attOk.sentEvt?.status,"sent")
assert.equal(attOk.sentEvt?.attachCount,1)
assert.equal(attOk.sentEvt?.turn,"prompt1")
assert.equal(attOk.uploads.length,1)
assert.equal(attOk.sends,1)
assert.equal(attOk.returned,true)

const attPre=await attachCase({preChip:1})
assert.equal(attPre.output.error,"Existing attachment")
assert.equal(attPre.uploads.length,0)
assert.equal(attPre.clears,0)
assert.equal(attPre.sends,0)

const attRej=await attachCase({reject:true})
assert.ok(attRej.output.error.includes("Attachment rejected"))
assert.equal(attRej.clears,1)
assert.equal(attRej.pastes,0)
assert.equal(attRej.sends,0)

const attRollback=await attachCase({pasteFail:true})
assert.equal(attRollback.output.error,"paste boom")
assert.equal(attRollback.clears,1)
assert.equal(attRollback.chips,0)
assert.equal(attRollback.sends,0)

// Multi-container promptTurnId aggregation + transient error suppression + Tree -> 代码 JSON viewer extraction
async function readMultiCase(){
  let codePressed=false,codeClicks=0,output
  const page={
    url:()=>base+"/mc1",goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},
    evaluate(cb){
      const code=cb.toString()
      if(code.includes('reCAPTCHA')) return false
      if(code.includes('const account')) return {
        verified:true,task:true,model:'Neon',draft:'',url:base+"/mc1",
        turns:[
          {turn:"pTurn1",prompt:"batch",promptLines:[{kind:"p",text:"batch"}],answer:"",done:false,error:""},
          {turn:"sys2",prompt:"",promptLines:[],answer:"你已停止此任务",done:false,error:"transient"},
          {turn:"final3",prompt:"",promptLines:[],answer:codePressed?'{"ok":true,"n":10}':'{"truncated":true}',hasJsonViewer:true,done:true,error:""},
        ]
      }
      if(code.includes('didClick')){
        if(!codePressed){ codePressed=true; codeClicks++; return true }
        return false
      }
      return 0
    }
  }
  const exec=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)
  await exec(()=>[profile],()=>assert.fail(),{action:"wait",id:"mc1",turn:"pTurn1",wait:0},
    {log:r=>output=JSON.parse(r.slice(7))},()=>[{id:5,name:'',profileId:profile.id,ownership:'user',recentTabTitles:['Google Gemini']}],
    ()=>assert.fail(),()=>({tabs:()=>[{label:'p1',url:base+"/mc1",page}]}),cb=>cb())
  return {output,codeClicks}
}
const mc=await readMultiCase()
assert.equal(mc.output.status,"completed")
assert.equal(mc.output.turn,"pTurn1")
assert.equal(mc.output.reply,'{"ok":true,"n":10}')
assert.equal(mc.output.error,undefined)
assert.equal(mc.codeClicks,1)

// Tail error must NOT be suppressed by an earlier completed container in the same group
async function tailErrorCase(){
  let output
  const page={
    url:()=>base+"/mc2",goto(){},snapshot(){},waitForSelector(){},waitForFunction(){},
    evaluate(cb){
      const code=cb.toString()
      if(code.includes('reCAPTCHA')) return false
      if(code.includes('const account')) return {
        verified:true,task:true,model:'Neon',draft:'',url:base+"/mc2",
        turns:[
          {turn:"pTurn2",prompt:"batch",promptLines:[{kind:"p",text:"batch"}],answer:"",done:false,error:""},
          {turn:"mid2",prompt:"",promptLines:[],answer:"stale",done:true,error:""},
          {turn:"tail2",prompt:"",promptLines:[],answer:"",done:false,error:"boom"},
        ]
      }
      return 0
    }
  }
  const exec=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)
  await exec(()=>[profile],()=>assert.fail(),{action:"wait",id:"mc2",turn:"pTurn2",wait:0},
    {log:r=>output=JSON.parse(r.slice(7))},()=>[{id:6,name:'',profileId:profile.id,ownership:'user',recentTabTitles:['Google Gemini']}],
    ()=>assert.fail(),()=>({tabs:()=>[{label:'p1',url:base+"/mc2",page}]}),cb=>cb())
  return output
}
const te=await tailErrorCase()
assert.equal(te.status,"error")
assert.equal(te.error,"boom")
assert.equal(te.reply,undefined)

// Interim task-mode subagent progress guard: non-done pill, interim broadcast, spinner -> generating; final JSON/report -> completed
for(const [label,patch,want] of [
  ['non-done pill',{task:true,progress:'执行中',turns:[{turn:'p1',prompt:'q',answer:'short note',done:true}]},'generating'],
  ['interim broadcast despite 完成 pill',{task:true,progress:'完成',turns:[{turn:'p1',prompt:'q',answer:'已解压，分 5 组并行处理中…',done:true}]},'generating'],
  ['response spinner',{task:true,progress:'完成',turns:[{turn:'p1',prompt:'q',answer:'ok',done:true,busySpin:true}]},'generating'],
  ['short valid JSON completes',{task:true,progress:'完成',turns:[{turn:'p1',prompt:'q',answer:'{"note":"并行处理中"}',done:true}]},'completed'],
  ['final container completes',{task:true,progress:'完成',turns:[{turn:'p1',prompt:'q',answer:'已解压，分 5 组并行处理中…',done:false},{turn:'c2',prompt:'',answer:'{"ok":true}',done:true}]},'completed'],
  ['needs_input beats pending pill',{task:true,progress:'等待用户确认',turns:[{turn:'p1',prompt:'q',answer:'need ok',done:true}]},'needs_input'],
  ['blank new chat stays ready even with 开始使用 pill',{url:base,task:true,progress:'开始使用',turns:[]},'ready'],
  ['attachment-only response completes without prose',{task:true,progress:'完成',turns:[{turn:'p1',prompt:'q',answer:'',artifacts:[{kind:'direct',name:'out',format:'zip',action:'download'}],done:true}]},'completed'],
]){
  const r=await test('status',patch,patch.url===base?{id:''}:{})
  assert.equal(r.status,want,label+": "+JSON.stringify(r))
}
console.log("PASS --attach upload/spinner/pre-chip/reject/rollback/returnToNew, multi-container promptTurnId aggregation, tail-error precedence, interim-broadcast guard, and Tree->代码 extraction")

// Output attachment discovery & 4-morphology download (direct zip via window.open, canvas md via blob, card docx via open->export, image via native download fallback, traversal sanitization, name filter, cleanup)
async function downloadCase({action="download",downloadName="",withTraversal=false}={}){
  const fs=await import("node:fs/promises")
  const os=await import("node:os")
  const pathMod=await import("node:path")
  const outDir=await fs.mkdtemp(pathMod.join(os.tmpdir(),"gemini-ego-dl-"))
  let output=null,dlPageClosed=false,hooksInstalled=false,hooksRestored=false
  let menuOpen=false,menuItems=[],cardOpened=false,pendingCapture={urls:[],blobs:[]}
  let nativeDownloadResolve=null
  const dlPage={
    async waitForEvent(evt){
      assert.equal(evt,"download")
      return new Promise(res=>{ dlPage._resolve=res })
    },
    async goto(url){
      const suggested=url.includes("traversal")?"../../escape.zip":(url.includes("docx")?"sample.docx":"test_bundle.zip")
      const body=url.includes("docx")?"DOCX_BYTES":"ZIP_BYTES"
      dlPage._resolve({
        suggestedFilename:()=>suggested,
        async saveAs(dest){ await fs.writeFile(dest,body) }
      })
    },
    async close(){ dlPageClosed=true }
  }
  const page={
    url:()=>base+"/dl1",goto(){},snapshot(){},waitForSelector(){},
    async waitForFunction(){ return true },
    async hover(){},
    async waitForEvent(evt){
      assert.equal(evt,"download")
      return new Promise(res=>{ nativeDownloadResolve=res })
    },
    keyboard:{ async press(k){ if(k==="Escape") menuOpen=false } },
    async click(sel){
      if(sel==='[data-gemini-ego-dl="d0"]'){
        pendingCapture.urls.push({url:withTraversal?"https://contribution.usercontent.google.com/download?traversal=1":"https://contribution.usercontent.google.com/download?zip=1",filename:""})
      }else if(sel==='[data-gemini-ego-exp="c0"]'){
        menuOpen=true
        menuItems=[".md","云端硬盘"]
      }else if(sel==='[data-gemini-ego-open="k0"]'){
        cardOpened=true
      }else if(sel==='[data-gemini-ego-exp="kc_k0"]'){
        menuOpen=true
        menuItems=["Google 文档",".docx"]
      }
    },
    async evaluate(cb,arg){
      const code=cb.toString()
      if(code.includes('reCAPTCHA')) return false
      if(code.includes('const account')) return {
        verified:true,task:true,model:'Neon',progress:'完成',draft:'',url:base+"/dl1",
        turns:[
          {turn:"pTurnDl",prompt:"make files",promptLines:[{kind:"p",text:"make files"}],answer:"",done:false,error:""},
          {turn:"finalDl",prompt:"",promptLines:[],answer:"done",done:true,error:"",artifacts:[
            {kind:"direct",name:"test_bundle",format:"zip",action:"download"},
            {kind:"canvas",name:"Sample",format:"",action:"export"},
            {kind:"card",name:"sample",format:"docx",action:"open_export"},
            {kind:"image",name:"chart",format:"png",action:"download_image"}
          ]}
        ]
      }
      if(code.includes('__geminiEgoOrigOpen') && code.includes('HTMLAnchorElement.prototype.click=function')){
        hooksInstalled=true
        return
      }
      if(code.includes('delete window.__geminiEgoOrigOpen')){
        hooksRestored=true
        return
      }
      if(code.includes('data-gemini-ego-dl')){
        return [{id:"d0",name:"test_bundle",format:"zip"}]
      }
      if(code.includes('data-gemini-ego-exp') && code.includes('canvas_')){
        return [{id:"c0",name:"Sample",format:""}]
      }
      if(code.includes('data-gemini-ego-open')){
        return [{id:"k0",name:"sample",format:"docx"}]
      }
      if(code.includes('data-gemini-ego-exp') && arg?.expId==="kc_k0"){
        return cardOpened
      }
      if(code.includes('data-gemini-ego-imgdl') && code.includes('data-gemini-ego-imgbox')){
        return [{id:"i0",name:"chart",format:"png",src:""}]
      }
      if(code.includes('data-gemini-ego-imgdl') && arg==="i0"){
        if(nativeDownloadResolve){
          nativeDownloadResolve({
            suggestedFilename:()=>"chart.png",
            async saveAs(dest){ await fs.writeFile(dest,"PNG_BYTES") }
          })
          nativeDownloadResolve=null
        }
        return
      }
      if(code.includes('[role=menuitem]') && code.includes('index')){
        return menuOpen ? menuItems.map((text,index)=>({index,text})) : []
      }
      if(code.includes('[role=menuitem]') && code.includes('nodes[idx]?.click()')){
        const picked=menuItems[arg]
        menuOpen=false
        if(picked===".md"){
          pendingCapture.blobs.push({filename:"sample.md",b64:Buffer.from("# Markdown 测试\n").toString("base64")})
        }else if(picked===".docx"){
          pendingCapture.urls.push({url:"https://contribution.usercontent.google.com/download?docx=1",filename:"sample.docx"})
        }
        return
      }
      if(code.includes('window.__geminiEgoDl?.pending')){
        return {urls:pendingCapture.urls.length,blobs:pendingCapture.blobs.length,pending:0}
      }
      if(code.includes('d.urls.length=0')){
        const out={urls:[...pendingCapture.urls],blobs:[...pendingCapture.blobs]}
        pendingCapture={urls:[],blobs:[]}
        return out
      }
      if(code.includes('[role=menu],.cdk-overlay-backdrop')) return menuOpen
      return false
    }
  }
  const exec=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace','claimTaskSpace','setTimeout',source)
  await exec(()=>[profile],()=>assert.fail(),{action,id:"dl1",turn:"pTurnDl",wait:0,downloadDir:outDir,downloadName},
    {log:r=>output=JSON.parse(r.slice(7))},()=>[{id:911,name:'',profileId:profile.id,ownership:'user',recentTabTitles:['Google Gemini']}],
    ()=>assert.fail(),()=>({tabs:()=>[{label:'p1',url:base+"/dl1",page}],newPage:async()=>dlPage}),cb=>cb())
  const files=(await fs.readdir(outDir)).sort()
  const contents={}
  for(const f of files) contents[f]=await fs.readFile(pathMod.join(outDir,f),"utf8")
  await fs.rm(outDir,{recursive:true,force:true})
  return {output,files,contents,dlPageClosed,hooksInstalled,hooksRestored}
}

const dlAll=await downloadCase()
assert.equal(dlAll.output.status,"completed",JSON.stringify(dlAll.output))
assert.equal(dlAll.output.artifacts.length,4)
assert.deepEqual(dlAll.output.downloadSummary,{total:4,ok:4,failed:0,skipped:0})
assert.deepEqual(dlAll.files,["chart.png","sample.docx","sample.md","test_bundle.zip"])
assert.equal(dlAll.contents["test_bundle.zip"],"ZIP_BYTES")
assert.equal(dlAll.contents["sample.md"],"# Markdown 测试\n")
assert.equal(dlAll.contents["sample.docx"],"DOCX_BYTES")
assert.equal(dlAll.contents["chart.png"],"PNG_BYTES")
assert.equal(dlAll.hooksInstalled,true)
assert.equal(dlAll.hooksRestored,true)
assert.equal(dlAll.dlPageClosed,true)

const dlFiltered=await downloadCase({downloadName:"*.docx"})
assert.deepEqual(dlFiltered.files,["sample.docx"])
assert.equal(dlFiltered.output.downloadSummary.ok,1)

const dlTrav=await downloadCase({downloadName:"*.zip",withTraversal:true})
assert.deepEqual(dlTrav.files,["escape.zip"])
assert.equal(dlTrav.output.downloads[0].name,"escape.zip")

const dlAutoWait=await downloadCase({action:"wait",downloadName:"*.md"})
assert.deepEqual(dlAutoWait.files,["sample.md"])
assert.equal(dlAutoWait.output.reply,"done")
assert.equal(dlAutoWait.output.downloadSummary.ok,1)
console.log("PASS output artifact discovery, 4-morphology download (direct/canvas-blob/card-export/image), traversal guard, filter, auto-download, and hook cleanup")
