const cfg = args.config || {}
const base = (cfg.baseUrl || "https://gemini.google.com/app").replace(/\/+$/, "")
const basePath = new URL(base).pathname.replace(/\/+$/, "")
const escapedBasePath = basePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const chatPathRe = new RegExp("^" + escapedBasePath + "(?:\\/[a-zA-Z0-9_-]+)?$")
const chatItemRe = new RegExp("^" + escapedBasePath + "\\/[a-zA-Z0-9_-]+$")
const profileId = cfg.profileId || "Default"
const profileName = cfg.profileName || ""
const accountMatch = Array.isArray(cfg.accountMatch) ? cfg.accountMatch : (cfg.accountMatch ? [cfg.accountMatch] : [])
const targetModel = cfg.model ?? "Neon"
const requireTaskMode = cfg.requireTaskMode !== false
const check = (ok, reason) => { if (!ok) throw Error(reason) }
check((await profiles()).some(x=>x.id===profileId && (!profileName || x.name===profileName)),"Profile mismatch")
let task,p,existing=false,handle=null
let diagnostic=null
// Workers read browser.js on every attempt. Keep only non-content availability
// metadata across rounds, including attempts by workers from before this update.
async function availability(){
  const fs=await import("node:fs/promises")
  const file=(await import("node:os")).homedir()+"/.local/state/gemini-ego/availability.json"
  let saved={}
  try { saved=JSON.parse(await fs.readFile(file,"utf8")) } catch {}
  const now=Date.now()
  const recent=Object.fromEntries(Object.entries(saved.recent||{}).filter(([,v])=>v.at>now-120000))
  async function record(reason,spaceId,extra={}){
    if(spaceId!=null){
      if(reason==="selected") delete recent[spaceId]
      else {
        const count=(recent[spaceId]?.count||0)+1
        recent[spaceId]={at:now,count,reason,until:now+Math.min(60000,8000*2**Math.min(3,count-1))}
      }
    }
    diagnostic={at:now,reason,spaceId,...extra}
    const tmp=file+"."+process.pid+".tmp"
    try {
      await fs.writeFile(tmp,JSON.stringify({...diagnostic,recent}),{mode:0o600})
      await fs.rename(tmp,file)
    } catch { /* Never retry a submission because a diagnostic could not be saved. */ }
  }
  return {recent,record,now}
}
async function acquire(){
  const spaces=(await listTaskSpaces()).filter(x=>x.profileId===profileId)
  const pinned=args.reuse && spaces.find(x=>args.tab ? x.id===args.tab.spaceId : x.name===args.space)
  if(pinned){
    check(pinned.ownership==="agent","Space not under agent control")
    task=await useTaskSpace(pinned.id??pinned.name)
    p=task.page(args.tab?.label||"p1")
    existing=true
    handle=args.tab
    return
  }
  const matches=x=>x.recentTabTitles?.some(t=>/Google Gemini|gemini\.google\.com/i.test(t))
  const managed=new Set(args.knownSpaces||[])
  const candidates=spaces.filter(x=>matches(x)||managed.has(x.name)||x.name?.startsWith("Gemini-")||x.id===args.preferred)
  const idle=candidates.filter(x=>x.ownership==="user")
  const {recent,record,now}=await availability()
  const stats={candidates:candidates.length,eligible:idle.length}
  if(idle.length){
    // One claim per round. Prefer positive evidence over a stale cache,
    // then prefer an untried space over repeating a previous failure.
    const rank=x=>(matches(x)?0:4)+(x.id===args.preferred?0:1)
    const entry=idle.filter(x=>!(recent[x.id]?.until>now))
      .sort((a,b)=>(recent[a.id]?.at||0)-(recent[b.id]?.at||0)||rank(a)-rank(b))[0]
    if(!entry){
      diagnostic={...stats,reason:"cooldown"}
      throw Error("No idle Gemini tab")
    }
    task=await claimTaskSpace(entry.id)
    handle={spaceId:entry.id}
    const tabs=(await task.tabs()).filter(t=>t.label && t.url.startsWith(base) &&
      chatPathRe.test(new URL(t.url).pathname))
    const target=basePath+(args.id?"/"+args.id:"")
    tabs.sort((a,b)=>Number(new URL(b.url).pathname===target)-Number(new URL(a.url).pathname===target))
    const blocked={}
    for(const t of tabs){
      p=t.page
      const s=await state(null)
      if(args.action==="list" || (args.action!=="send" && args.id===s.id) || canLeave(s)){
        await record("selected",entry.id,{...stats,matched:tabs.length})
        handle.label=t.label
        existing=true
        return
      }
      const why=s.draft.trim()?"draft":s.status
      blocked[why]=(blocked[why]||0)+1
    }
    await record(tabs.length?"not_idle":"no_matching_tab",entry.id,{...stats,matched:tabs.length,blocked})
    throw Error("No idle Gemini tab")
  }
  if(candidates.length || args.reuse){
    await record("no_control",null,stats)
    throw Error("No idle Gemini tab")
  }
  task=await createTaskSpace(args.space,{profileId})
  p=task.page("p1")
  handle={spaceId:task.spaceId,label:"p1"}
}
const editor = '.ql-editor[role=textbox]'
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms))
const out = obj => console.log("RESULT "+JSON.stringify({...obj,tab:handle}))
const cleanLine = s=>s.replaceAll("\r\n","\n").replaceAll("\r","\n").replaceAll("\u00a0"," ")
const normalize = s=>cleanLine(s).trim()
function matchesMessage(rendered,lines,expected){
  if(normalize(rendered)===normalize(expected)) return true
  if(!Array.isArray(lines) || !lines.some(l=>l.kind==="ul" || l.kind==="ol")) return false
  const expAll=cleanLine(expected).split("\n")
  let eStart=0,eEnd=expAll.length
  while(eStart<eEnd && !expAll[eStart].trim()) eStart++
  while(eEnd>eStart && !expAll[eEnd-1].trim()) eEnd--
  const exp=expAll.slice(eStart,eEnd)
  let gStart=0,gEnd=lines.length
  while(gStart<gEnd && lines[gStart].kind==="p" && !cleanLine(lines[gStart].text).trim()) gStart++
  while(gEnd>gStart && lines[gEnd-1].kind==="p" && !cleanLine(lines[gEnd-1].text).trim()) gEnd--
  const got=lines.slice(gStart,gEnd)
  if(got.length!==exp.length) return false
  for(let i=0;i<exp.length;i++){
    const g=got[i],gt=cleanLine(g.text),e=exp[i]
    if(g.kind==="p"){
      const lhs=(i===0 && i===exp.length-1)?gt.trim():i===0?gt.trimStart():i===exp.length-1?gt.trimEnd():gt
      const rhs=(i===0 && i===exp.length-1)?e.trim():i===0?e.trimStart():i===exp.length-1?e.trimEnd():e
      if(lhs!==rhs) return false
    }else if(g.kind==="ul" || g.kind==="ol"){
      const m=e.match(g.kind==="ul"?/^[ \t]*[-*•] (.*)$/:/^[ \t]*\d+\. (.*)$/)
      if(!m) return false
      const want=i===exp.length-1?m[1].trimEnd():m[1]
      const have=i===exp.length-1?gt.trimEnd():gt
      if(have!==want && have.trimStart()!==want.trimStart()) return false
    }else return false
  }
  return true
}
const managedActive = new Set(args.activeChats||[])
const canLeave = s=>!s.draft.trim() && (["completed","ready"].includes(s.status) || (!!s.id && managedActive.has(s.id)))
async function state(id) {
  const s = await p.evaluate(({accountMatch})=>{
    const get = sel=>document.querySelector(sel)
    const isVisible = el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
    const extractLines = (root,isQuery=false)=>{
      if(!root) return []
      const lines=[]
      const walk=(el,listKind=null)=>{
        for(const ch of el.children){
          const tag=ch.tagName
          if(isQuery && tag==="H5" && ch.classList.contains("cdk-visually-hidden")) continue
          if(tag==="UL" || tag==="OL") walk(ch,tag.toLowerCase())
          else if(tag==="LI"){
            const sub=[...ch.children].filter(c=>c.tagName==="UL" || c.tagName==="OL")
            if(sub.length){
              const clone=ch.cloneNode(true)
              for(const s of clone.querySelectorAll("ul,ol")) s.remove()
              lines.push({kind:listKind||"ul",text:clone.textContent})
              for(const s of sub) walk(s,s.tagName.toLowerCase())
            }else lines.push({kind:listKind||"ul",text:ch.textContent})
          }else lines.push({kind:"p",text:ch.textContent})
        }
      }
      walk(root)
      return lines
    }
    const renderLines = lines=>lines.map(l=>l.kind==="ul"?"- "+l.text:l.kind==="ol"?"1. "+l.text:l.text).join("\n")
    const account=get('a[gem-open-account-menu]')?.innerText || ""
    const turns=[...document.querySelectorAll('.conversation-container')].map(el=>{
      const response=el.querySelector('model-response')
      const qRoot=el.querySelector('user-query .query-text')
      const promptLines=qRoot ? extractLines(qRoot,true) : [...el.querySelectorAll('user-query .query-text-line')].map(x=>x.textContent).map(text=>({kind:"p",text}))
      return {
        turn:el.id,
        prompt:renderLines(promptLines),
        promptLines,
        answer:[...el.querySelectorAll('model-response message-content')].filter(x=>x.getClientRects().length).map(x=>x.innerText.trim()).join("\n\n"),
        done:!!response?.querySelector('button[aria-label="复制"],button[aria-label="答得好"],button[aria-label="Copy"],button[aria-label="Good response"]'),
        error:response?.querySelector('[role=alert],error-message')?.innerText || ""
      }
    })
    const box=get('.ql-editor[role=textbox]')
    const draftLines=box ? extractLines(box) : []
    const stopBtns=[...document.querySelectorAll('button[aria-label="停止回答"],button[aria-label="停止生成"],button[aria-label="Stop response"],button[aria-label="Stop generating"]')]
    const segText=get('.gem-segmented-button-action[aria-pressed=true]')?.innerText.trim() || ""
    return {
      verified:accountMatch.length===0 ? !!get('a[gem-open-account-menu]') : accountMatch.every(tok=>account.includes(tok)),
      url:location.origin+location.pathname,
      task:!!get('chat-window.is-remy-mode') || /^(任务|Tasks?)$/i.test(segText),
      model:get('[data-test-id=bard-mode-menu-button]')?.innerText.trim(),
      progress:get('.remy-plan-pill')?.innerText.trim(),
      draft:renderLines(draftLines), draftLines, focused:!!box && document.activeElement===box,
      busy:stopBtns.some(b=>isVisible(b) && !b.disabled),
      turns
    }
  },{accountMatch})
  check(s.verified,"Account not verified")
  check(id===null ? s.url.startsWith(base+"/") || s.url===base : s.url===(id?base+"/"+id:base),"Unexpected conversation")
  s.id=s.url.slice(base.length+1)
  const last=s.turns.at(-1)
  s.status=s.busy?"generating":last?.error?"error":/等待.*确认|需要.*批准|需要.*输入|waiting.*confirm|needs?.*approval|needs?.*input/i.test(s.progress||"")?"needs_input":
    last?.done && last.answer?"completed":!s.id && !last?"ready":"pending"
  return s
}
async function open(id) {
  if(existing){
    const current=await state(null)
    if(current.id===id) return current
    check(canLeave(current),"No idle Gemini tab")
    const path=basePath+(id?"/"+id:"")
    const selector='a[href="'+path+'"],a[href^="'+path+'?"]'
    if(id && !await p.evaluate(sel=>!!document.querySelector(sel),selector)) await expand(true)
    await p.snapshot()
    check(await p.evaluate(sel=>{
      const el=document.querySelector(sel)
      if(!el) return false
      if(!el.getClientRects().length) el.scrollIntoView?.({block:"center"})
      return true
    },selector),"Chat not found in sidebar")
    const before=await state(current.id)
    check(canLeave(before) && before.id===current.id && before.turns.at(-1)?.turn===current.turns.at(-1)?.turn,"Page changed")
    const prev=current.turns.at(-1)?.turn||""
    let navigated=false,lastClickErr=null
    for(let attempt=0;attempt<3;attempt++){
      if(attempt>0){
        const now=await state(null)
        if(now.id===id){navigated=true;break}
        check(canLeave(now),"Page changed")
        if(id && !await p.evaluate(sel=>!!document.querySelector(sel),selector)) await expand(true)
        check(await p.evaluate(sel=>!!document.querySelector(sel),selector),"Chat not found in sidebar")
      }
      try {
        await p.waitForFunction(()=>![...document.querySelectorAll('[role=menu],.cdk-overlay-backdrop')]
          .some(n=>n.getClientRects().length && getComputedStyle(n).pointerEvents!=="none"),undefined,{timeout:2000})
      } catch {}
      await p.evaluate(sel=>document.querySelector(sel)?.scrollIntoView?.({block:"center"}),selector)
      await pause(150)
      try {
        await p.click(selector)
        lastClickErr=null
      } catch(e) {
        if(/intercepts pointer events|timed out|not clickable/i.test(e.message)){
          lastClickErr=e
          if(attempt<2){await pause(600);continue}
          throw Error(/intercepts pointer events/i.test(e.message)?"Sidebar link obstructed":"Sidebar navigation timed out")
        }
        throw e
      }
      try {
        await p.waitForFunction(({path})=>location.pathname===path,{path},{timeout:6000})
        navigated=true
        break
      } catch(e) {
        if(!/timed out/i.test(e.message)) throw e
      }
    }
    check(navigated,lastClickErr && /intercepts pointer events/i.test(lastClickErr.message)?"Sidebar link obstructed":"Sidebar navigation timed out")
    await p.waitForFunction(({path,prev,id})=>{
      const last=[...document.querySelectorAll(".conversation-container")].at(-1)
      return location.pathname===path && (id ? !!last?.id && last.id!==prev : !last && !!document.querySelector(".gem-segmented-button-action,.ql-editor[role=textbox]"))
    },{path,prev,id},{timeout:25000})
  }else{
    await p.goto(id?base+"/"+id:base,{waitUntil:"domcontentloaded"})
    existing=true
  }
  const destination=new URL(await p.url())
  if(destination.pathname.startsWith("/sorry/") || await p.evaluate(()=>!!document.querySelector('iframe[title="reCAPTCHA"]'))){
    await task.handOff()
    throw Error("Google verification required")
  }
  await p.waitForFunction(({accountMatch})=>{
    const acc=document.querySelector('a[gem-open-account-menu]')?.innerText || ""
    const ok=accountMatch.length===0 ? !!document.querySelector('a[gem-open-account-menu]') : accountMatch.every(tok=>acc.includes(tok))
    return ok && !!document.querySelector('.ql-editor[role=textbox]')
  },{accountMatch},{timeout:90000})
  await state(id)
  if(targetModel) await p.waitForSelector("[data-test-id=bard-mode-menu-button]",{timeout:90000})
  if(id) {
    await p.waitForFunction(()=>document.querySelector('.conversation-container user-query'),undefined,{timeout:90000})
    try {
      await p.waitForFunction(()=>!!document.querySelector('.conversation-container model-response button[aria-label="复制"],.conversation-container model-response button[aria-label="答得好"],.conversation-container model-response button[aria-label="Copy"],.conversation-container model-response button[aria-label="Good response"],.conversation-container model-response [role=alert],.conversation-container model-response error-message,button[aria-label="停止回答"],button[aria-label="停止生成"],button[aria-label="Stop response"],button[aria-label="Stop generating"]'),undefined,{timeout:3000})
    } catch {}
  }
  await p.snapshot()
  return state(id)
}
function report(s,history=false) {
  const last=s.turns.at(-1)
  const result={id:s.id,url:s.url,status:s.status,mode:s.task?"task":"chat",model:s.model,progress:s.progress,turn:last?.turn,error:last?.error||undefined}
  if(history) result.turns=s.turns.map(({promptLines,...rest})=>rest)
  if(s.status==="completed" && args.action!=="all") result.reply=last.answer
  return result
}
// Wheel input belongs to the intended panel only. A hidden panel or a stalled
// wheel falls back to scrolling the same container without moving the document.
async function expand(sidebar){
  const selector=sidebar?'a[href^="'+basePath+'/"]':'.conversation-container'
  const inspect=(fallback=false)=>p.evaluate(({selector,sidebar,fallback})=>{
    const nodes=document.querySelectorAll(selector)
    for(let box=nodes[0]?.parentElement;box && box!==document.body;box=box.parentElement){
      if(box.scrollHeight<=box.clientHeight || !/auto|scroll/.test(getComputedStyle(box).overflowY)) continue
      const b=box.getBoundingClientRect()
      const x=Math.round((Math.max(0,b.left)+Math.min(innerWidth,b.right))/2)
      const y=Math.round((Math.max(0,b.top)+Math.min(innerHeight,b.bottom))/2)
      if(fallback) box.scrollTop=sidebar?box.scrollHeight:0
      return {count:nodes.length,x,y,visible:box.contains(document.elementFromPoint(x,y)),
        remaining:sidebar?box.scrollHeight-box.clientHeight-box.scrollTop:box.scrollTop}
    }
    return null
  },{selector,sidebar,fallback})
  for(let i=0;i<60;i++){
    const start=await inspect()
    if(!start) return
    let now=start
    if(start.remaining>4 && start.visible){
      await p.mouse.move(start.x,start.y,{steps:6,label:"Locate history scroll area"})
      for(let n=0;n<4 && now?.remaining>4 && now.count===start.count;n++){
        const distance=Math.min(850,Math.ceil(now.remaining))
        await p.mouse.wheel(0,sidebar?distance:-distance,{label:"Load more history"})
        await pause(100)
        now=await inspect()
      }
    }
    if(!now) return
    if(now.count>start.count) continue
    if(now.remaining>4) await inspect(true)
    try{
      await p.waitForFunction(({selector,count})=>document.querySelectorAll(selector).length>count,
        {selector,count:start.count},{timeout:2500})
    }catch(e){
      if(!/timed out/.test(e.message)) throw e
      return
    }
  }
}
async function list(){
  if(!existing) await open("")
  const itemSel='a[href^="'+basePath+'/"]'
  await p.waitForFunction(sel=>!!document.querySelector(sel),itemSel,{timeout:45000})
  await expand(true)
  return p.evaluate(({pattern})=>{
    const re=new RegExp(pattern)
    return [...new Map([...document.links].filter(a=>a.origin===location.origin && re.test(a.pathname)).map(a=>{
      const id=a.pathname.split("/").pop()
      return [id,{id,title:a.ariaLabel||a.innerText,url:a.href}]
    })).values()]
  },{pattern:chatItemRe.source})
}
// Dialog text and button labels are inspected locally. Never approve an
// account-level change or dismiss unrelated dialogs on a shared page.
async function checkDialog(){
  const dialog=await p.evaluate(()=>{
    const d=[...document.querySelectorAll('mat-dialog-container,[role=dialog],[role=alertdialog]')]
      .find(n=>n.getClientRects().length)
    if(!d) return null
    const labels=[...d.querySelectorAll('button,[role=button]')].map(b=>b.innerText.trim())
    const isConsent=(/将任务交给\s*Gemini|Hand off.*Gemini|Let Gemini handle/i.test(d.innerText)) && labels.some(l=>/^(继续|Continue)$/i.test(l))
    return isConsent ? "consent" : "other"
  })
  if(dialog==="consent"){
    await task.handOff()
    throw Error("Gemini task consent required")
  }
  check(!dialog,"Unexpected dialog, check page")
}
async function approach(selector,label){
  const point=await p.evaluate(sel=>{
    const node=document.querySelector(sel)
    if(!node) return null
    const r=node.getBoundingClientRect()
    const x=Math.round(r.left+r.width/2), y=Math.round(r.top+r.height/2)
    return node.contains(document.elementFromPoint(x,y))?{x,y}:null
  },selector)
  if(point) await p.mouse.move(point.x,point.y,{steps:6,label})
}
async function focusEditor(guard){
  for(let attempt=0;attempt<4;attempt++){
    await checkDialog()
    const before=await guard()
    check(!before.draft.trim(),"Existing draft")
    if(before.focused) return
    const safe=await p.evaluate(sel=>{
      const a=document.activeElement
      return !!document.querySelector(sel) && (!a || !a.matches('input,textarea,[contenteditable=true]') || a.matches(sel))
    },editor)
    check(safe,"Another editor has focus")
    await approach(editor,"Focus prompt editor")
    await p.click(editor)
    await pause(250)
  }
  check((await guard()).focused,"Lost focus before paste")
}
async function pasteMessage(guard){
  const before=await guard()
  check(before.focused && !before.draft.trim(),"Editor changed before paste")
  await checkDialog()
  check(await p.evaluate(sel=>document.activeElement===document.querySelector(sel),editor),"Lost focus before paste")
  // The global sending slot remains held through this delay, including on paste errors.
  try {
    await p.keyboard.paste(args.message)
  } finally {
    await pause(3000)
  }
}
async function awaitReceipt(prev){
  // Wait for both a stable turn ID and rendered prompt, or an intervening dialog.
  await p.waitForFunction(({prev,prefix})=>{
    if([...document.querySelectorAll('mat-dialog-container,[role=dialog],[role=alertdialog]')].some(n=>n.getClientRects().length)) return true
    const last=[...document.querySelectorAll(".conversation-container")].at(-1)
    return location.pathname.startsWith(prefix) && !!last?.id && last.id!==prev &&
      !!last.querySelector("user-query .query-text-line, user-query .query-bullet-item, user-query .query-numbered-item")
  },{prev,prefix:basePath+"/"},{timeout:45000})
  await checkDialog()
}
async function send(s) {
  check(["completed","ready"].includes(s.status) && !s.draft.trim(),"Busy, unresolved or existing draft")
  await checkDialog()
  if(requireTaskMode && !s.task) {
    check(!s.id,"Existing conversation is not in task mode")
    const taskBtn='button.gem-segmented-button-action:has-text("任务"),button.gem-segmented-button-action:has-text("Tasks"),loc=role:button[name="任务"]'
    try { await p.click('loc=role:button[name="任务"]') }
    catch { await p.click('loc=role:button[name="Tasks"]') }
    await checkDialog()
    await p.waitForFunction(()=>!!document.querySelector('.ql-editor[role=textbox]') &&
      (!!document.querySelector('chat-window.is-remy-mode') ||
       /^(任务|Tasks?)$/i.test(document.querySelector('.gem-segmented-button-action[aria-pressed=true]')?.innerText.trim()||"")),
      undefined,{timeout:15000})
    await p.snapshot()
  }
  if(targetModel && (await state(s.id)).model!==targetModel) {
    await p.click('[data-test-id=bard-mode-menu-button]')
    await p.snapshot()
    await p.click(`loc=role:menuitemradio[name*="${targetModel}"]`)
    await p.waitForFunction(m=>document.querySelector('[data-test-id=bard-mode-menu-button]')?.innerText.trim()===m,targetModel)
  }
  await checkDialog()
  await p.waitForFunction(()=>!!document.querySelector('mat-dialog-container,[role=dialog],[role=alertdialog]') ||
    ![...document.querySelectorAll('[role=menu],.cdk-overlay-backdrop')]
    .some(n=>n.getClientRects().length && getComputedStyle(n).pointerEvents!=="none"),undefined,{timeout:5000})
  await checkDialog()
  const guard=async()=>{
    const now=await state(s.id)
    check((!requireTaskMode || now.task) && (!targetModel || now.model===targetModel) && !now.busy && now.turns.at(-1)?.turn===s.turns.at(-1)?.turn,"Mode or conversation changed")
    return now
  }
  check(!(await guard()).draft.trim(),"Existing draft")
  await p.snapshot()
  await focusEditor(guard)
  const started=Date.now()
  await pasteMessage(guard)
  const typedMs=Date.now()-started
  const button='button[aria-label="发送"]:not([disabled]),button[aria-label="Send message"]:not([disabled]),button[aria-label="Send"]:not([disabled])'
  await checkDialog()
  try { await p.waitForSelector(button,{timeout:8000}) }
  catch(error){ await checkDialog(); throw error }
  await p.snapshot()
  await approach(button,"Locate send button")
  await checkDialog()
  const afterPaste=await guard()
  check(matchesMessage(afterPaste.draft,afterPaste.draftLines,args.message),"Draft differs, not sent")
  check(await p.evaluate(sel=>{
    const button=document.querySelector(sel)
    if(!button) return false
    const b=button.getBoundingClientRect()
    return button.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))
  },button),"Send button is obstructed")
  submitting=true
  try { await p.click(button) }
  catch(error){await checkDialog();throw error}
  await awaitReceipt(s.turns.at(-1)?.turn||"")
  const sent=await state(s.id||null)
  const lastTurn=sent.turns.at(-1)
  check(sent.id && lastTurn?.turn && lastTurn.turn!==s.turns.at(-1)?.turn && matchesMessage(lastTurn.prompt,lastTurn.promptLines,args.message),"Submission uncertain, check history before retry")
  out({status:"sent",id:sent.id,turn:lastTurn.turn,url:sent.url,typedMs})
  return sent
}
async function run(){
  if(["list","all"].includes(args.action)){
    const chats=await list()
    const original=args.action==="all" ? await state(null) : null
    if(args.action==="all") for(const chat of chats){
      try { Object.assign(chat,report(await open(chat.id))) }
      catch(e){chat.status="unknown";chat.error=e.message;if(/control|ownership|verified|verification/i.test(e.message)) throw e}
    }
    if(args.action==="all" && original.status==="completed" && chats.some(c=>c.id===original.id)) await open(original.id)
    return {scope:"loaded_sidebar",chats}
  }
  let s=args.reuse && existing ? await state(args.id) : await open(args.id)
  if(args.action==="send") s=await send(s)
  const turn=args.turn||s.turns.at(-1)?.turn
  const end=Date.now()+args.wait*1000
  while(true){
    check(!turn || s.turns.at(-1)?.turn===turn,"Latest turn changed, use read")
    if(!args.wait || ["completed","error","needs_input"].includes(s.status) || Date.now()>=end) break
    await pause(1500)
    s=await state(s.id)
  }
  if(args.action==="read"){await expand(false);s=await state(s.id)}
  return report(s,args.action==="read")
}
let submitting=false
try {await acquire();out(await run())} catch(e){out({status:"failed",error:e.message,submitting,diagnostic})}
