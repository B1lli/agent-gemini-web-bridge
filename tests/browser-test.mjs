import fs from 'node:fs'
import assert from 'node:assert/strict'
const source=fs.readFileSync("browser.js","utf8")
const fn=new (async()=>{}).constructor('profiles','createTaskSpace','args','console','listTaskSpaces','useTaskSpace',source)
const profile={id:'Profile 1',name:'Demo Profile'}
const base='https://gemini.google.com/app'
const cfg={baseUrl:base,profileId:profile.id,profileName:profile.name,accountMatch:['Example User','Ultra'],model:'Neon',requireTaskMode:true}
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
 await fn(()=>[profile],()=>{created++;return task},{config:cfg,space:'X',id:sid,action,wait:0,...options},{log:v=>output=JSON.parse(v.slice(7))},()=>options.reuse?[{name:'X',profileId:profile.id,ownership:'agent'}]:[],()=>task)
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
  await reused(()=>[profile],()=>assert.fail("new page"),{config:cfg,action,id:'chat',wait:0},{log:r=>result=JSON.parse(r.slice(7))},()=>[space],()=>assert.fail(),()=>({tabs:()=>[{label:'p3',url:state.url,page:p}]}))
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
 await reused(()=>[profile],()=>assert.fail('new page'),{config:cfg,action:'read',id:'chat',preferred:111,wait:0},{log:r=>result=JSON.parse(r.slice(7))},()=>spaces,()=>assert.fail(),id=>{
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
      else if(sel.includes("发送")||sel.includes("Send")){sends++;events.push("send")}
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
    {config:cfg,space:"test",id:"",action:"send",message,wait:0},{log:r=>output=JSON.parse(r.slice(7))},()=>[],(cb,ms)=>{if(pastes)events.push(ms);cb()})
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
  await reused(()=>[profile],()=>assert.fail("new page"),{config:cfg,action:'wait',id:'busyChat',turn:'t1',wait:0,activeChats},{log:r=>result=JSON.parse(r.slice(7))},()=>[space],()=>assert.fail(),()=>({tabs:()=>[{label:'p1',url:state.url,page:p}]}))
  let sendRes
  await reused(()=>[profile],()=>assert.fail("new page"),{config:cfg,action:'send',id:'',message:'hi',wait:0,activeChats},{log:r=>sendRes=JSON.parse(r.slice(7))},()=>[space],()=>assert.fail(),()=>({tabs:()=>[{label:'p1',url:state.url,page:p}]}))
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
    {config:cfg,space:"md",id:"",action:"send",message,wait:0},{log:r=>output=JSON.parse(r.slice(7))},()=>[],(cb)=>cb())
  return {output,sends}
}
const mdMsg="## Heading\n- First item\n  * Nested item\n1. Step one\n2. Step two\n10. Keep jump\n - diff minus line"
const mdLines=[
  {kind:"p",text:"## Heading"},
  {kind:"ul",text:"First item"},
  {kind:"ul",text:"Nested item"},
  {kind:"ol",text:"Step one"},
  {kind:"ol",text:"Step two"},
  {kind:"p",text:"10. Keep jump"},
  {kind:"ul",text:"diff minus line"},
  {kind:"p",text:""}
]
const mdOk=await markdownListCase(mdMsg,mdLines,mdLines.slice(0,-1))
assert.equal(mdOk.sends,1)
assert.equal(mdOk.output.reply,"ok-md")
const mdTrunc=await markdownListCase(mdMsg,mdLines.slice(0,3),mdLines.slice(0,3))
assert.equal(mdTrunc.sends,0)
assert.equal(mdTrunc.output.error,"Draft differs, not sent")
const mdMutated=await markdownListCase(mdMsg,mdLines.map((x,i)=>i===1?{...x,text:"tampered"}:x),mdLines)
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
  await exec(()=>[profile],()=>assert.fail("new page"),{config:cfg,action:"wait",id:"targetChat",turn:"t2",wait:0},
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
