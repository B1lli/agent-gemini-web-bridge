// __NAMES__ are filled in by scripts/gemini from the configuration. Callbacks run in the page
// context via p.evaluate/waitForFunction, so they cannot reference module-level variables.
const base = "__BASE_URL__"
const profileId = "__PROFILE_ID__"
const STALE_DRAFT_MS = 20000
const GHOST_TAB_MS = 30000
const HUNG_TAB_TTL = 600000
const SORRY_URL_RE = /^https:\/\/[^/]+\/sorry(?:\/|$)/i
// Anchored strictly to the exact Chinese sentence observed in production (unverified English form removed).
const TASK_LIMIT_REPLY = /^当前正在运行的任务过多\s*[（(]\s*上限\s*[：:]\s*\d+\s*个\s*[）)]\s*[。.]?\s*请等待部分任务完成后再启动新任务\s*[。.]?$/
const TASK_LIMIT_NOTICE = /任务过多[^\n]{0,12}上限|最多[^\n]{0,6}\d+\s*个[^\n]{0,8}(?:同时)?运行[^\n]{0,6}任务|too many (?:running |active )?tasks/i
const FETCH_ERROR = "Answer finished but its text could not be read from the page"
const TASK_LIMIT_ERROR = "Gemini concurrent task limit reached"
const check = (ok, reason) => { if (!ok) throw Error(reason) }
check((await profiles()).some(x=>x.id===profileId && (!"__PROFILE_NAME__" || x.name==="__PROFILE_NAME__")),"Profile mismatch")
let task,p,existing=false,handle=null
let diagnostic=null
async function stateDir(){
  const os=await import("node:os")
  return os.homedir()+"/.local/state/gemini-ego"
}
async function hashText(s){
  const crypto=await import("node:crypto")
  return crypto.createHash("sha256").update(String(s||"")).digest("hex")
}
async function appendEvent(event,extra={}){
  try {
    const fs=await import("node:fs/promises")
    const dir=await stateDir()
    await fs.mkdir(dir,{recursive:true,mode:0o700})
    const file=dir+"/events.jsonl"
    try {
      const st=await fs.stat(file)
      if(st.size>10*1024*1024) await fs.rename(file,file+".1")
    } catch {}
    const row={ts:Date.now()/1000,iso:new Date().toISOString(),source:"browser",event,
      action:args.action,job:args.job||undefined,project:args.project||undefined,
      cid:args.id||undefined,spaceId:handle?.spaceId,tab:handle?.label,...extra}
    await fs.appendFile(file,JSON.stringify(row)+"\n",{mode:0o600})
  } catch {}
}
async function stashDraft(text,trigger,meta={}){
  if(!text || !text.trim()) return null
  try {
    const fs=await import("node:fs/promises")
    const dir=(await stateDir())+"/stashed-drafts"
    await fs.mkdir(dir,{recursive:true,mode:0o700})
    const h=await hashText(normalize(text))
    const ts=new Date().toISOString().replace(/[:.]/g,"-")
    const sid=meta.spaceId??handle?.spaceId??"x"
    const lbl=meta.label??handle?.label??"p"
    const file=`${dir}/${ts}-s${sid}-${lbl}-${h.slice(0,8)}.txt`
    const header=`# ts=${new Date().toISOString()} trigger=${trigger} space=${sid} tab=${lbl} url=${meta.url||""} job=${args.job||""} project=${args.project||""} sha256=${h}\n\n`
    await fs.writeFile(file,header+text+"\n",{mode:0o600})
    // Keep at most 200 recent backups.
    const names=(await fs.readdir(dir)).sort()
    for(const old of names.slice(0,Math.max(0,names.length-200))){
      await fs.unlink(dir+"/"+old).catch(()=>{})
    }
    await appendEvent("draft_stashed",{trigger,stashPath:file,draftHash:h.slice(0,16),draftLen:text.length,url:meta.url,spaceId:sid,tab:lbl})
    return file
  } catch { return null }
}
// Workers read browser.js on every attempt. Keep only non-content availability
// metadata across rounds, including attempts by workers from before this update.
async function availability(){
  const fs=await import("node:fs/promises")
  const dir=await stateDir()
  const file=dir+"/availability.json"
  let saved={}
  try { saved=JSON.parse(await fs.readFile(file,"utf8")) } catch {}
  const now=Date.now()
  const recent=Object.fromEntries(Object.entries(saved.recent||{}).filter(([,v])=>v.at>now-120000))
  const drafts=Object.fromEntries(Object.entries(saved.drafts||{}).filter(([,v])=>v.at>now-600000))
  const stuck=Object.fromEntries(Object.entries(saved.stuck||{}).filter(([,v])=>v.at>now-600000))
  const hung=Object.fromEntries(Object.entries(saved.hung||{}).filter(([,v])=>v>now-HUNG_TAB_TTL))
  let lastPaste=saved.lastPaste && saved.lastPaste.at>now-600000 ? saved.lastPaste : null
  async function save(extra={}){
    const tmp=file+"."+process.pid+".tmp"
    try {
      await fs.mkdir(dir,{recursive:true,mode:0o700})
      await fs.writeFile(tmp,JSON.stringify({...saved,...extra,recent,drafts,stuck,hung,lastPaste}),{mode:0o600})
      await fs.rename(tmp,file)
    } catch { /* Never retry a submission because a diagnostic could not be saved. */ }
  }
  async function record(reason,spaceId,extra={}){
    if(spaceId!=null){
      if(reason==="selected") delete recent[spaceId]
      else {
        const count=(recent[spaceId]?.count||0)+1
        const cap=(reason==="not_idle" && extra.eligible===1)?10000:60000
        recent[spaceId]={at:now,count,reason,until:now+Math.min(cap,8000*2**Math.min(3,count-1))}
      }
    }
    diagnostic={at:now,reason,spaceId,...extra}
    await save(diagnostic)
  }
  async function trackDraft(key,text){
    const norm=normalize(text)
    const h=await hashText(norm)
    const pref=await hashText(norm.slice(0,200))
    const isAgent=!!lastPaste && (lastPaste.hash===h || lastPaste.prefix===pref)
    const prev=drafts[key]
    const firstSeen=(prev && prev.hash===h) ? prev.firstSeen : now
    drafts[key]={hash:h,firstSeen,at:now}
    await save()
    return {hash:h,isAgent,ageMs:now-firstSeen,stale:isAgent || (now-firstSeen)>=STALE_DRAFT_MS}
  }
  async function clearDraftTrack(key,clearLast=false){
    delete drafts[key]
    if(clearLast) lastPaste=null
    await save()
  }
  async function noteSelfPaste(text){
    const norm=normalize(text)
    lastPaste={hash:await hashText(norm),prefix:await hashText(norm.slice(0,200)),at:Date.now()}
    await save()
  }
  async function trackStuck(key,sig){
    const prev=stuck[key]
    const firstSeen=(prev && prev.sig===sig) ? prev.firstSeen : now
    stuck[key]={sig,firstSeen,at:now}
    await save()
    return {ageMs:now-firstSeen,stale:(now-firstSeen)>=GHOST_TAB_MS}
  }
  async function clearStuckTrack(key){
    delete stuck[key]
    await save()
  }
  // A page can answer simple reads and still hang on every action. Remember it across rounds.
  async function markHung(key,on=true){
    if(on) hung[key]=now
    else delete hung[key]
    await save()
  }
  return {hung,markHung,recent,record,trackDraft,clearDraftTrack,noteSelfPaste,trackStuck,clearStuckTrack,now}
}
async function clearEditor(page,expectedNorm=null){
  // Ownership invariant + atomic compare-and-delete enforced inside page.evaluate (no racy keyboard fallback).
  if(handle?.openedBy==="unknown" || expectedNorm===null) return false
  let deleted=false
  try {
    deleted=await page.evaluate(({sel,expected})=>{
      const box=document.querySelector(sel)
      if(!box) return false
      const norm=(box.innerText||"").replaceAll("\r\n","\n").replaceAll("\r","\n").replaceAll("\u00a0"," ").trim()
      if(norm!==expected) return false
      box.focus()
      const range=document.createRange()
      range.selectNodeContents(box)
      const selObj=getSelection()
      selObj.removeAllRanges()
      selObj.addRange(range)
      document.execCommand("delete")
      box.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"deleteContentBackward"}))
      return true
    },{sel:editor,expected:expectedNorm})
  } catch { deleted=false }
  return !!deleted
}
const isHungError = err => /Page\.getFrameTree|renderer is probably hung/i.test(String(err?.message||err||""))
const isStaleControlError = err => /matched 0 elements|waitForFunction timed out|waitForSelector timed out|page\.click timed out/i.test(String(err?.message||err||""))
async function checkDiskGate(){
  const fs=await import("node:fs/promises")
  const file=(await stateDir())+"/monitor-gate.json"
  let raw
  try { raw=await fs.readFile(file,"utf8") }
  catch(e) { if(e && e.code==="ENOENT") return null; return "verification" }
  try {
    const data=JSON.parse(raw)
    if(data && (data.kind==="verification" || data.kind==="consent")) return data.kind
    return "verification"
  } catch { return "verification" }
}
async function persistDiskGate(gate,source){
  try {
    const fs=await import("node:fs/promises")
    const dir=await stateDir()
    await fs.mkdir(dir,{recursive:true,mode:0o700})
    const tmp=dir+"/.monitor-gate."+process.pid+".tmp"
    const payload=JSON.stringify({kind:gate,id:String(Date.now()),source:source||args.action||"browser",at:Date.now()/1000})
    await fs.writeFile(tmp,payload,{mode:0o600})
    await fs.rename(tmp,dir+"/monitor-gate.json")
  } catch {}
}
async function safeHandOffAndGate(gate,reason,extra={}){
  // Persist gate BEFORE awaiting handOff so watchdog expiry can never erase a detected challenge (P0-3).
  await persistDiskGate(gate,args.action||"browser")
  console.log("GATE "+JSON.stringify(gate))
  try { await appendEvent("risk_signal",{signal:gate,...extra}) } catch {}
  let handOffOk=false
  try {
    if(task && typeof task.handOff==="function"){
      await Promise.race([
        Promise.resolve().then(()=>task.handOff()),
        new Promise((_,rej)=>setTimeout(()=>rej(Error("handOff timeout")),3000))
      ])
      handOffOk=true
    }
  } catch {}
  const err=Error(reason)
  err.gate=gate
  err.handOffOk=handOffOk
  throw err
}
async function checkPageGate(targetPage,tabLabel=""){
  const rawUrl=await targetPage.url()
  let dest
  try { dest=new URL(rawUrl) } catch { return }
  const safeUrl=dest.origin+dest.pathname
  if(dest.pathname.startsWith("/sorry/")){
    await safeHandOffAndGate("verification","Google verification required",{url:safeUrl,tab:tabLabel})
  }
  const hit=await targetPage.evaluate(()=>{
    if(location.pathname.startsWith("/sorry/") || document.querySelector('iframe[title="reCAPTCHA"]')) return "verification"
    const consent=[...document.querySelectorAll('mat-dialog-container,[role=dialog],[role=alertdialog]')]
      .some(d=>{
        if(!d.getClientRects().length) return false
        const txt=String(d.innerText||"")
        const labels=[...d.querySelectorAll('button,[role=button]')].map(b=>(b.innerText||"").trim())
        return /将任务交给\s*Gemini/.test(txt) && labels.includes("继续")
      })
    return consent?"consent":null
  })
  if(hit==="verification") await safeHandOffAndGate("verification","Google verification required",{url:safeUrl,tab:tabLabel})
  if(hit==="consent") await safeHandOffAndGate("consent","Gemini task consent required",{url:safeUrl,tab:tabLabel})
}
async function waitGeminiReady(targetPage,timeout=30000){
  await checkPageGate(targetPage)
  await targetPage.waitForFunction(()=>__ACCOUNT_MATCH__.every(x=>(document.querySelector('a[gem-open-account-menu]')?.innerText||"").includes(x)) && !!document.querySelector('a[gem-open-account-menu]') && document.querySelector('.ql-editor[role=textbox]') && document.querySelector('[data-test-id=bard-mode-menu-button]'),undefined,{timeout})
}
async function reloadTab(targetPage,url,trigger,meta={}){
  if(handle?.openedBy==="unknown") throw Error("Refusing to reload user-owned tab")
  await appendEvent("tab_auto_refresh",{trigger,url,...meta})
  await targetPage.goto(url,{waitUntil:"domcontentloaded"})
  await waitGeminiReady(targetPage,30000)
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
  const {hung,markHung,recent,record,trackDraft,clearDraftTrack,trackStuck,clearStuckTrack,now}=await availability()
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
    // Recorded on disk before the claim: ego-browser delivers printed lines only when the
    // script ends, so after a hard kill this file is all the CLI has to give the page back.
    if(!args.reuse){
      const fs=await import("node:fs/promises")
      await fs.writeFile((await stateDir())+"/held-space",JSON.stringify({space:entry.id,action:args.action,pid:args.clientPid,at:Date.now()/1000}),{mode:0o600})
    }
    console.log("CLAIMED "+JSON.stringify(entry.id))
    task=await claimTaskSpace(entry.id)
    handle={spaceId:entry.id}
    const allTabs=await task.tabs()
    const sorryTabCount=allTabs.filter(t=>SORRY_URL_RE.test(String(t.url||""))).length
    const tabs=allTabs.filter(t=>t.label && t.url.startsWith(base) &&
      /^__BASE_PATH_RE__(?:\/[a-zA-Z0-9_-]+)?$/.test(new URL(t.url).pathname))
    if(!tabs.length && sorryTabCount>0){
      await safeHandOffAndGate("verification","Google verification required",{sorryTabCount})
    }
    const target=new URL(base).pathname+(args.id?"/"+args.id:"")
    const tabNum=l=>{const m=/(\d+)$/.exec(String(l||""));return m?Number(m[1]):0}
    // Healthy tabs first, then exact conversation match, then agent-owned ahead of user-owned, then newer tab label.
    const tabRank=t=>{
      const tkey=`${entry.id}:${t.label}`
      return (hung[tkey]?4:0)+(new URL(t.url).pathname===target?0:2)+(t.openedBy==="unknown"?1:0)
    }
    tabs.sort((a,b)=>tabRank(a)-tabRank(b) || tabNum(b.label)-tabNum(a.label))
    const blocked={}
    const draftTabs=[]
    const ghostTabs=[]
    const hungTabs=[]
    for(const t of tabs){
      p=t.page
      handle.label=t.label
      handle.openedBy=t.openedBy
      const tkey=`${entry.id}:${t.label}`
      const otherHealthy=tabs.some(x=>x!==t && !hung[`${entry.id}:${x.label}`])
      // Never spend 15s probing a known-hung user tab when another healthy tab exists in this space.
      if(hung[tkey] && t.openedBy==="unknown" && otherHealthy){
        blocked.hung_renderer=(blocked.hung_renderer||0)+1
        continue
      }
      let s
      try {
        await checkPageGate(t.page,t.label)
        s=await state(null)
      } catch(e) {
        if(e.gate) throw e
        if(isHungError(e) || (e.message==="Gemini account not verified" && e.blankAccount)){
          const reason=isHungError(e)?"hung_renderer":"blank_account"
          if(reason==="hung_renderer") await markHung(tkey,true)
          if(t.openedBy==="unknown" && otherHealthy){
            blocked[reason]=(blocked[reason]||0)+1
            continue
          }
          hungTabs.push({t,tkey,reason,error:e.message})
          blocked[reason]=(blocked[reason]||0)+1
          continue
        }
        throw e
      }
      // Reads work, actions hung a moment ago. A draft in it belongs to the usual draft handling.
      if(hung[tkey] && !s.draft.trim()){
        if(t.openedBy==="unknown" && otherHealthy){
          blocked.hung_renderer=(blocked.hung_renderer||0)+1
          continue
        }
        hungTabs.push({t,tkey,reason:"hung_renderer",error:"hung in an earlier round",replace:true})
        blocked.hung_renderer=(blocked.hung_renderer||0)+1
        continue
      }
      if(!hung[tkey] && (args.action==="list" || (args.action!=="send" && args.id===s.id) || canLeave(s))){
        await clearDraftTrack(tkey)
        await clearStuckTrack(tkey)
        await record("selected",entry.id,{...stats,matched:tabs.length,...(sorryTabCount?{sorryTabCount}:{})})
        handle.label=t.label
        handle.openedBy=t.openedBy
        existing=true
        return
      }
      // Never auto-clear drafts or reload user-owned tabs.
      if(s.draft.trim() && t.openedBy!=="unknown") draftTabs.push({t,s,tkey})
      else if(!s.id && s.busy && t.openedBy!=="unknown") ghostTabs.push({t,s,tkey})
      const why=s.draft.trim()?"draft":s.status
      blocked[why]=(blocked[why]||0)+1
    }
    for(const {t,s,tkey} of draftTabs){
      const info=await trackDraft(tkey,s.draft)
      if(!info.stale) continue
      const stashed=await stashDraft(s.draft,info.isAgent?"known_agent_draft":"stale_draft",{spaceId:entry.id,label:t.label,url:s.url})
      if(!stashed) continue
      handle.openedBy=t.openedBy
      await clearEditor(t.page,normalize(s.draft))
      p=t.page
      const after=await state(null)
      if(canLeave(after) || (args.action!=="send" && args.id===after.id)){
        await clearDraftTrack(tkey,info.isAgent)
        await record("selected",entry.id,{...stats,matched:tabs.length,recoveredDraft:info.isAgent?"agent":"stale"})
        handle.label=t.label
        handle.openedBy=t.openedBy
        existing=true
        return
      }
    }
    for(const {t,s,tkey} of ghostTabs){
      const sig=`${s.url}:${s.turns.length}:${s.turns.at(-1)?.turn||""}`
      const info=await trackStuck(tkey,sig)
      if(!info.stale) continue
      p=t.page
      handle.label=t.label
      handle.openedBy=t.openedBy
      await appendEvent("ghost_tab_reset",{spaceId:entry.id,tab:t.label,url:s.url,ageMs:info.ageMs})
      await p.goto(base,{waitUntil:"domcontentloaded"})
      await waitGeminiReady(p,30000)
      const reloaded=await state(null)
      if(reloaded.draft.trim()){
        const stashed=await stashDraft(reloaded.draft,"ghost_tab_restored_draft",{spaceId:entry.id,label:t.label,url:reloaded.url})
        if(!stashed) continue
        await clearEditor(p,normalize(reloaded.draft))
      }
      const after=await state(null)
      if(canLeave(after)){
        await clearStuckTrack(tkey)
        await clearDraftTrack(tkey)
        await record("selected",entry.id,{...stats,matched:tabs.length,recoveredGhost:true})
        handle.label=t.label
        handle.openedBy=t.openedBy
        existing=true
        return
      }
    }
    for(const {t,tkey,reason,error,replace} of hungTabs){
      p=t.page
      handle.label=t.label
      handle.openedBy=t.openedBy
      // Counts as a failed round until the page works again, so that other spaces get a turn.
      await record("hung",entry.id,{...stats,matched:tabs.length,blocked})
      let replacedLabel=t.label
      let replacedOwner=t.openedBy
      try {
        if(t.openedBy==="unknown") throw Error("Refusing to reload user-owned tab")
        if(replace && typeof task.newPage==="function") throw Error(error)
        await reloadTab(p,base,reason+"_reload",{spaceId:entry.id,tab:t.label,error})
      } catch(reloadErr) {
        if(reloadErr.gate || /Google verification required|Gemini task consent required/.test(reloadErr.message) || typeof task.newPage!=="function" || tabs.length>=4) throw replace?Error("No idle Gemini tab"):reloadErr
        const np=await task.newPage()
        p=np
        replacedLabel=np.label||replacedLabel
        replacedOwner="agent"
        handle.label=replacedLabel
        handle.openedBy=replacedOwner
        try { await reloadTab(p,base,reason+"_new_tab",{spaceId:entry.id,tab:t.label,error:reloadErr.message}) }
        catch(e) { try { await np.close?.() } catch {}; throw e }
        // Never close a tab that the user opened: it may hold work that we cannot see.
        if(t.openedBy!=="unknown") try { await t.page.close?.() } catch {}
      }
      const reloaded=await state(null)
      if(reloaded.draft.trim()){
        const stashed=await stashDraft(reloaded.draft,reason+"_restored_draft",{spaceId:entry.id,label:replacedLabel,url:reloaded.url})
        if(!stashed) continue
        await clearEditor(p,normalize(reloaded.draft))
      }
      const after=await state(null)
      if(canLeave(after) || (args.action!=="send" && args.id===after.id)){
        await markHung(tkey,false)
        await clearStuckTrack(tkey)
        await clearDraftTrack(tkey)
        await record("selected",entry.id,{...stats,matched:tabs.length,recoveredRefresh:reason})
        handle.label=replacedLabel
        handle.openedBy=replacedOwner
        existing=true
        return
      }
    }
    await record(tabs.length?"not_idle":"no_matching_tab",entry.id,{...stats,matched:tabs.length,blocked,...(sorryTabCount?{sorryTabCount}:{})})
    await appendEvent("acquire_blocked",{reason:tabs.length?"not_idle":"no_matching_tab",spaceId:entry.id,matched:tabs.length,blocked})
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
  if(!Array.isArray(lines) || !lines.length) return false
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
      if(lhs!==rhs && !(/^[ \t]+(?:\d+\.|[-*•]) /.test(rhs) && lhs===rhs.trimStart())) return false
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
const canLeave = s=>!s.draft.trim() && (["completed","ready"].includes(s.status) || s.rateLimited || s.fetchFailed || (!!s.id && managedActive.has(s.id)))
function groupTurns(rawTurns){
  if(!Array.isArray(rawTurns) || !rawTurns.length) return []
  const groups=[]
  for(const t of rawTurns){
    const hasPrompt=!!String(t.prompt||"").trim()
    const prev=groups.at(-1)
    if(!hasPrompt && prev && (prev._hasPrompt || prev._items.some(x=>x.activeConfCard || x.resolvedConfCard || x.hasPostDecision))){
      prev._items.push(t)
      prev.containerIds.push(t.turn)
    }else{
      groups.push({_hasPrompt:hasPrompt,_items:[t],containerIds:t.turn?[t.turn]:[]})
    }
  }
  return groups.map(g=>{
    if(g._items.length===1) return g._items[0]
    const head=g._items[0]
    const tail=g._items.at(-1)
    const hasAnswer=x=>String(x?.answer||"").trim().length>0
    const lastDecIdx=g._items.reduce((idx,x,i)=>(x.resolvedConfCard || x.hasPostDecision)?i:idx,-1)
    let lastDecisionIdx=0,hasPostDecision=false,postDecisionProgress
    if(lastDecIdx>=0){
      lastDecisionIdx=lastDecIdx
      hasPostDecision=!!g._items[lastDecIdx].hasPostDecision ||
        g._items.slice(lastDecIdx+1).some(x=>hasAnswer(x) || (Array.isArray(x.artifacts) && x.artifacts.length) || !!x.hasJsonViewer)
      if(hasPostDecision){
        postDecisionProgress=[...g._items.slice(lastDecIdx)].reverse().find(x=>x.pill)?.pill || ""
      }
    }
    const activeSlice=g._items.slice(lastDecisionIdx)
    const activeContainerIds=activeSlice.map(x=>x.turn).filter(Boolean)
    const lastWithAns=[...activeSlice].reverse().find(hasAnswer)
    const mergedArtifacts=activeSlice.flatMap(x=>Array.isArray(x.artifacts)?x.artifacts:[])
    const activeConfCard=g._items.some(x=>x.activeConfCard)
    const resolvedConfCard=!activeConfCard && lastDecIdx>=0 && !hasPostDecision
    const resolvedCardCount=activeSlice.reduce((n,x)=>n+(x.resolvedCardCount||0),0)
    const resolvedSig=activeSlice.map(x=>x.resolvedSig||"").filter(Boolean).join("||")
    if(tail.error){
      return {
        turn:head.turn,prompt:head.prompt,promptLines:head.promptLines,
        answer:tail.answer||"",done:false,error:tail.error,
        hasJsonViewer:activeSlice.some(x=>x.hasJsonViewer),
        ...(activeConfCard?{activeConfCard:true}:{}),
        ...(resolvedConfCard?{resolvedConfCard:true}:{}),
        ...(resolvedCardCount?{resolvedCardCount}:{}),
        ...(resolvedSig?{resolvedSig}:{}),
        ...(mergedArtifacts.length?{artifacts:mergedArtifacts}:{}),
        ...(hasPostDecision?{hasPostDecision:true,postDecisionProgress}:{}),
        containerIds:g.containerIds,
        activeContainerIds
      }
    }
    const done=!!tail.done
    const chosen=hasAnswer(tail) ? tail : (done && lastWithAns ? lastWithAns : lastWithAns || tail)
    return {
      turn:head.turn,
      prompt:head.prompt,
      promptLines:head.promptLines,
      answer:chosen?.answer || "",
      done,
      // An interim note may follow while agents above still work. A blank last container is not an answer.
      busySpin:!!tail.busySpin || activeSlice.some(x=>hasPostDecision ? x.busySpin : (x.agents && x.busySpin)),
      ...(chosen?.unread?{unread:true}:{}),
      ...(activeSlice.some(x=>x.filePending)?{filePending:true}:{}),
      ...(tail.agents || (activeSlice.some(x=>x.agents) && !tail.answer && !tail.artifacts?.length)?{agents:true}:{}),
      ...(activeConfCard?{activeConfCard:true}:{}),
      ...(resolvedConfCard?{resolvedConfCard:true}:{}),
      ...(resolvedCardCount?{resolvedCardCount}:{}),
      ...(resolvedSig?{resolvedSig}:{}),
      ...(hasPostDecision?{hasPostDecision:true,postDecisionProgress}:{}),
      error:"",
      hasJsonViewer:!!chosen?.hasJsonViewer || activeSlice.some(x=>x.hasJsonViewer),
      ...(mergedArtifacts.length?{artifacts:mergedArtifacts}:{}),
      containerIds:g.containerIds,
      activeContainerIds
    }
  })
}
async function state(id) {
  const s = await p.evaluate(()=>{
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
      const isConfAction=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
      const confCards=response ? [...response.querySelectorAll('remy-confirmation-card-v2')].filter(c=>isVisible(c) || [...c.querySelectorAll('button')].some(isConfAction)) : []
      const activeConfCard=confCards.some(c=>[...c.querySelectorAll('button')].some(b=>isConfAction(b) && !b.disabled))
      const resolvedCards=confCards.filter(c=>{
        const btns=[...c.querySelectorAll('button')].filter(isConfAction)
        return btns.length>0 && btns.every(b=>b.disabled)
      })
      const lastResolvedConf=!activeConfCard ? (resolvedCards.at(-1) || null) : null
      const isAfter=(a,b)=>typeof a.compareDocumentPosition==="function" ? !!((a.compareDocumentPosition(b)&4) && !a.contains(b)) : false
      const afterResolved=n=>!lastResolvedConf || isAfter(lastResolvedConf,n)
      const treePre=response ? [...response.querySelectorAll('json-yaml-tree-view pre')].filter(afterResolved).map(n=>(n.textContent || "").trim()).filter(Boolean).sort((a,b)=>b.length-a.length)[0] || "" : ""
      const segBtns=response ? [...response.querySelectorAll('.gem-segmented-button-action')].filter(b=>isVisible(b) && afterResolved(b)) : []
      const hasTree=segBtns.some(b=>/^Tree$/i.test((b.innerText || "").trim()))
      const codeBtn=hasTree ? segBtns.find(b=>/^(代码|Code)$/i.test((b.innerText || "").trim())) : null
      let codeText=treePre
      if(!codeText && codeBtn && codeBtn.getAttribute("aria-pressed")==="true"){
        let box=codeBtn.parentElement
        while(box && box!==response){
          const pres=[...box.querySelectorAll('pre')].filter(n=>isVisible(n) && afterResolved(n)).sort((a,b)=>(b.innerText || "").length-(a.innerText || "").length)
          if(pres.length){ codeText=pres[0].innerText.trim(); break }
          box=box.parentElement
        }
      }
      const baseAnswer=[...el.querySelectorAll('model-response message-content')].filter(x=>x.getClientRects().length && afterResolved(x)).map(x=>(x.innerText || "").trim()).filter(Boolean).join("\n\n")
      // Right after a chat opens, a code block is only a skeleton card with its language label,
      // and its source sits in a hidden <pre> next to it. Judge by structure, never by wording:
      // a block counts as rendered once it has the tree view or a visible <pre> with text.
      const waiting=response ? [...response.querySelectorAll('message-content code-block')].filter(b=>isVisible(b) && afterResolved(b) &&
        !b.querySelector('json-yaml-tree-view') && ![...b.querySelectorAll('pre')].some(n=>isVisible(n) && (n.innerText || "").trim())) : []
      let unread=false
      if(waiting.length){
        const rest=waiting.reduce((text,b)=>text.replace((b.innerText || "").trim(),""),baseAnswer).trim()
        const sources=waiting.map(b=>[...b.querySelectorAll('pre')].map(n=>(n.textContent || "").trim()).sort((a,b)=>b.length-a.length)[0] || "")
        if(!codeText && !rest && sources.every(Boolean)) codeText=sources.join("\n\n")
        else unread=true
      }
      const artifacts=[]
      if(response){
        const badgeOf=btn=>{
          const card=btn.closest('[class*="card"],[class*="chip"],[class*="attachment"],[class*="file"],[class*="container"]')||btn.parentElement?.parentElement
          if(!card) return ""
          const imgAlt=card.querySelector('img[alt]')?.getAttribute('alt')||""
          const altM=imgAlt.match(/^([A-Za-z0-9]{2,8})\s*(?:图标|icon)/i)
          if(altM) return altM[1].toLowerCase()
          const tokens=(card.innerText || "").split(/\s+/).map(x=>x.trim()).filter(Boolean)
          const badge=tokens.find(t=>/^(ZIP|GZ|TGZ|JSONL|JSON|MD|TXT|CSV|TSV|DOCX|DOC|XLSX|XLS|PDF|PPTX|PPT|HTML|RTF|YAML|YML|XML|PNG|JPG|JPEG|WEBP|SVG)$/i.test(t))
          return badge?badge.toLowerCase():""
        }
        const stripQuotes=s=>s.replace(/^下载[“"]|^Download\s*[“"]|^打开[“"]|^Open\s*[“"]/i,"").replace(/[”"]$/,"").trim()
        for(const b of response.querySelectorAll('button[aria-label]')){
          if(!afterResolved(b)) continue
          const aria=(b.getAttribute('aria-label') || "").trim()
          if(/^(?:下载[“"]|Download\s*[“"])/i.test(aria) && !/下载图片|Download image|下载应用/i.test(aria) && isVisible(b)){
            artifacts.push({kind:"direct",name:stripQuotes(aria)||"attachment",format:badgeOf(b),action:"download"})
          }else if(/^(?:打开[“"]|Open\s*[“"])/i.test(aria) && /^(打开|Open)$/i.test((b.innerText || "").trim()) && isVisible(b)){
            artifacts.push({kind:"card",name:stripQuotes(aria)||"document",format:badgeOf(b),action:"open_export"})
          }else if(/^(?:下载图片|Download image)$/i.test(aria)){
            const box=b.closest('[class*="image"],figure,div')||b.parentElement
            if(box && box.getClientRects().length){
              const alt=(box.querySelector('img')?.getAttribute('alt') || "").trim()
              artifacts.push({kind:"image",name:alt||"image",format:"png",action:"download_image"})
            }
          }
        }
        for(const b of response.querySelectorAll('button')){
          if(!afterResolved(b)) continue
          const aria=(b.getAttribute('aria-label') || "").trim()
          const txt=(b.innerText || "").trim()
          if((/^(导出|Export)$/i.test(aria) || /^(导出|Export)$/i.test(txt)) && isVisible(b)){
            const hdr=b.closest('[class*="header"],[class*="toolbar"]')||b.parentElement?.parentElement
            const rawTitle=(hdr?.innerText || "").replace(/\b(?:导出|Export|分享|Share|全屏|Fullscreen|关闭|Close|已保存更改)\b/gi,"").trim().split("\n")[0]?.trim()||"canvas"
            artifacts.push({kind:"canvas",name:rawTitle.slice(0,80),format:badgeOf(b),action:"export"})
          }
        }
      }
      const hasSameContainerPost=!!lastResolvedConf && (String(codeText || baseAnswer).trim().length>0 || artifacts.length>0 || (!!codeBtn && !codeText))
      const resolvedConfCard=!activeConfCard && !!lastResolvedConf && !hasSameContainerPost
      const hasPostDecision=!activeConfCard && hasSameContainerPost
      const rawPills=typeof el.querySelectorAll==="function" ? [...el.querySelectorAll('.remy-plan-pill')] : []
      const pillEls=rawPills.length ? rawPills : [el.querySelector('.remy-plan-pill')].filter(Boolean)
      const pill=pillEls.filter(n=>!lastResolvedConf || isAfter(lastResolvedConf,n)).map(n=>(n.innerText || "").trim()).filter(Boolean).at(-1) || ""
      const doneSel='button[aria-label="复制"],button[aria-label="答得好"],button[aria-label="Copy"],button[aria-label="Good response"]'
      const spinSel='mat-progress-spinner,mat-progress-bar,.loading-spinner,[aria-label*="正在思考"],[aria-label*="正在生成"]'
      const hasAfter=sel=>!response?false:lastResolvedConf?[...response.querySelectorAll(sel)].some(afterResolved):!!response.querySelector(sel)
      const errText=!response?"":lastResolvedConf?([...response.querySelectorAll('[role=alert],error-message')].filter(afterResolved).at(-1)?.innerText || ""):(response.querySelector('[role=alert],error-message')?.innerText || "")
      return {
        turn:el.id,
        prompt:renderLines(promptLines),
        promptLines,
        answer:codeText || baseAnswer,
        hasJsonViewer:!!codeBtn && !codeText,
        ...(unread?{unread:true}:{}),
        // An attachment starts as an empty element. Its card and buttons follow seconds later.
        ...([...(response?.querySelectorAll('generated-file')||[])].filter(afterResolved).some(f=>![...f.querySelectorAll('button')].some(b=>isVisible(b)))?{filePending:true}:{}),
        ...(artifacts.length?{artifacts}:{}),
        done:hasAfter(doneSel),
        // Sub-agents report in a status row below the opening statement. The final answer always
        // arrives in a further container, so a turn that ends with this row is not finished,
        // even though Gemini already offers its copy button and labels the plan "完成".
        ...(response && [...response.querySelectorAll('remy-subagents-status-row')].some(n=>isVisible(n) && afterResolved(n))?{agents:true}:{}),
        ...(activeConfCard?{activeConfCard:true}:{}),
        ...(resolvedConfCard?{resolvedConfCard:true}:{}),
        ...(resolvedCards.length?{resolvedCardCount:resolvedCards.length,resolvedSig:resolvedCards.map(c=>(c.innerText || "").trim()).join("||")}:{}),
        ...(hasPostDecision?{hasPostDecision:true,postDecisionProgress:pill}:{}),
        ...(pill?{pill}:{}),
        busySpin:[...(response?.querySelectorAll('thinking-dots-animation')||[])].some(n=>isVisible(n) && afterResolved(n)) || hasAfter(spinSel),
        error:errText
      }
    })
    const box=get('.ql-editor[role=textbox]')
    const draftLines=box ? extractLines(box) : []
    const stopBtns=[...document.querySelectorAll('button[aria-label="停止回答"],button[aria-label="停止生成"],button[aria-label="Stop response"],button[aria-label="Stop generating"]')]
    const activeSeg=[...document.querySelectorAll('.gem-segmented-button-action[aria-pressed=true]')].find(b=>!b.closest('model-response'))?.innerText.trim()
    // Attribute .remy-plan-pill to the latest grouped logical turn (matching groupTurns()).
    const allContainers=[...document.querySelectorAll('.conversation-container')]
    let groupStart=Math.max(0,allContainers.length-1)
    for(let i=allContainers.length-1;i>=0;i--){
      const qRoot=allContainers[i].querySelector('user-query .query-text')
      const qLines=qRoot?extractLines(qRoot,true):[...allContainers[i].querySelectorAll('user-query .query-text-line')].map(x=>({kind:"p",text:x.textContent}))
      if(qLines.some(l=>String(l.text||"").trim())){ groupStart=i; break }
    }
    const lastGroup=allContainers.slice(groupStart)
    let progress
    for(let i=lastGroup.length-1;i>=0;i--){
      const t=lastGroup[i].querySelector('.remy-plan-pill')?.innerText.trim()
      if(t){ progress=t; break }
    }
    return {
      verified:!!account.trim() && __ACCOUNT_MATCH__.every(x=>account.includes(x)),
      accountEmpty:account.trim()==="",
      url:location.origin+location.pathname,
      task:activeSeg ? /^(任务|Task)$/i.test(activeSeg) : !!get('chat-window.is-remy-mode'),
      model:get('[data-test-id=bard-mode-menu-button]')?.innerText.trim(),
      progress,
      draft:renderLines(draftLines), draftLines, focused:!!box && document.activeElement===box,
      busy:stopBtns.some(b=>isVisible(b) && !b.disabled),
      turns
    }
  })
  if(!s.verified){
    const err=Error("Gemini account not verified")
    err.blankAccount=s.accountEmpty===true
    throw err
  }
  check(id===null ? s.url.startsWith(base+"/") || s.url===base : s.url===(id?base+"/"+id:base),"Unexpected conversation")
  s.id=s.url.slice(base.length+1)
  s.turns=groupTurns(s.turns)
  const last=s.turns.at(-1)
  if(last?.hasPostDecision) s.progress=last.postDecisionProgress || undefined
  const progPending=!!s.task && !!last && !!s.progress && !/^(完成|已完成|Completed|Done)$/i.test(s.progress)
  const ansText=String(last?.answer || "").trim()
  const interimBroadcast=!!s.task && ansText.length>0 && ansText.length<400 && !/^[\[{]/.test(ansText) &&
    /(?:并行处理中|正在并行|分\s*\d+\s*组.*并行|子代理.*(?:运行中|处理中|执行中)|等待.*(?:子代理|sub-?agent)|running\s+tasks?\s+in\s+parallel|dispatching\s+(?:\d+\s+)?sub-?agents?|processing\s+in\s+parallel)/i.test(ansText)
  // Sidebar badges only prioritize observation; terminal needs_input requires current-turn page evidence.
  // Resolved confirmation cards awaiting their continuation beat stale approval progress labels.
  const awaitingApproval=!!last?.resolvedConfCard && !last?.activeConfCard
  const needsInput=!!last?.activeConfCard || (!awaitingApproval && /等待.*确认|需要.*批准|需要.*输入/.test(s.progress||""))
  s.status=last?.activeConfCard?"needs_input":(s.busy || last?.busySpin)?"generating":last?.error?"error":needsInput?"needs_input":
    (awaitingApproval || progPending || interimBroadcast || last?.agents)?"generating":
    last?.done && (ansText || last.artifacts?.length)?"completed":!s.id && !last?"ready":"pending"
  // Nothing on the page moves, only the text or the agent row says that more will come.
  if(s.status==="generating" && (last?.agents || (interimBroadcast && !progPending)) && !last.busySpin && !s.busy) s.awaitingFinal=true
  // Reported as an error, never as a delivered answer. Workers from before this
  // version then free the slot instead of handing the refusal to the caller.
  // The plan label may still say "开始使用" then, which alone must not keep it generating.
  if((s.status==="completed" || (s.status==="generating" && progPending && last.done && !s.busy && !last.busySpin && !last.agents)) &&
    s.task && !last.artifacts?.length && TASK_LIMIT_REPLY.test(ansText)){
    s.status="error"
    s.rateLimited=true
    last.error=TASK_LIMIT_ERROR
  }
  // The platform gave up. That is no answer, but the task may have run: never sent again by itself.
  if(s.status==="completed" && !last.artifacts?.length && /^Gemini can[’']t respond right now\.?\s*Try again later\.?$/i.test(ansText)){
    s.status="error"
    last.error=ansText
  }
  // The task is done, but its text is not on the page. Never hand out the bare label.
  if(s.status==="completed" && last.unread){
    s.status="error"
    s.fetchFailed=true
    last.error=FETCH_ERROR
  }
  return s
}
async function ensureJsonCodeView(s,targetTurn){
  if(!s || args.action==="all" || s.busy) return s
  const match=targetTurn ? s.turns.find(t=>t.turn===targetTurn) : s.turns.at(-1)
  if(!match?.hasJsonViewer || !match?.done || match?.error || match?.activeConfCard || match?.resolvedConfCard) return s
  const cids=match.activeContainerIds || match.containerIds || (match.turn?[match.turn]:[])
  const clicked=await p.evaluate(ids=>{
    const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
    const roots=ids.length
      ? [...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id))
      : [...document.querySelectorAll('.conversation-container')].slice(-1)
    const afterConf=resp=>{
      const isConf=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
      const cards=[...resp.querySelectorAll('remy-confirmation-card-v2')]
      if(cards.some(c=>[...c.querySelectorAll('button')].some(b=>isConf(b) && !b.disabled))) return ()=>false
      const cut=cards.filter(c=>{
        const btns=[...c.querySelectorAll('button')].filter(isConf)
        return btns.length>0 && btns.every(b=>b.disabled)
      }).at(-1)
      return n=>!cut || (typeof cut.compareDocumentPosition==="function" && !!((cut.compareDocumentPosition(n)&4) && !cut.contains(n)))
    }
    let didClick=false
    for(const r of roots){
      const resp=r.querySelector('model-response')
      if(!resp) continue
      const after=afterConf(resp)
      const btns=[...resp.querySelectorAll('.gem-segmented-button-action')].filter(b=>isVisible(b) && after(b))
      const hasTree=btns.some(b=>/^Tree$/i.test((b.innerText || "").trim()))
      const codeBtn=hasTree ? btns.find(b=>/^(代码|Code)$/i.test((b.innerText || "").trim())) : null
      if(codeBtn && codeBtn.getAttribute("aria-pressed")!=="true"){
        codeBtn.click()
        didClick=true
      }
    }
    return didClick
  },cids)
  if(!clicked) return s
  try {
    await p.waitForFunction(ids=>{
      const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
      const afterConf=resp=>{
        const isConf=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
        const cards=[...resp.querySelectorAll('remy-confirmation-card-v2')]
        if(cards.some(c=>[...c.querySelectorAll('button')].some(b=>isConf(b) && !b.disabled))) return ()=>false
        const cut=cards.filter(c=>{
          const btns=[...c.querySelectorAll('button')].filter(isConf)
          return btns.length>0 && btns.every(b=>b.disabled)
        }).at(-1)
        return n=>!cut || (typeof cut.compareDocumentPosition==="function" && !!((cut.compareDocumentPosition(n)&4) && !cut.contains(n)))
      }
      const roots=ids.length
        ? [...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id))
        : [...document.querySelectorAll('.conversation-container')].slice(-1)
      return roots.some(r=>{
        const resp=r.querySelector('model-response')
        if(!resp) return false
        const after=afterConf(resp)
        const btns=[...resp.querySelectorAll('.gem-segmented-button-action')].filter(b=>isVisible(b) && after(b))
        const hasTree=btns.some(b=>/^Tree$/i.test((b.innerText || "").trim()))
        const codeBtn=hasTree ? btns.find(b=>/^(代码|Code)$/i.test((b.innerText || "").trim())) : null
        if(!codeBtn || codeBtn.getAttribute("aria-pressed")!=="true") return false
        let box=codeBtn.parentElement
        while(box && box!==resp){
          if([...box.querySelectorAll('pre')].some(n=>isVisible(n) && after(n) && (n.innerText || "").trim().length>0)) return true
          box=box.parentElement
        }
        return false
      })
    },cids,{timeout:2000})
  } catch {}
  return state(s.id)
}
async function open(id) {
  if(existing){
    await checkPageGate(p,handle?.label||"")
    const current=await state(null)
    if(current.id===id) return current
    check(canLeave(current),"No idle Gemini tab")
    const path="__BASE_PATH__"+(id?"/"+id:"")
    const selector='a[href="'+path+'"],a[href^="'+path+'?"]'
    await dismissWellbeingDialog()
    if(id && !await p.evaluate(sel=>!!document.querySelector(sel),selector)) await expand(true,selector)
    await p.snapshot()
    check(await p.evaluate(sel=>{
      const el=document.querySelector(sel)
      if(!el) return false
      if(!el.getClientRects().length) el.scrollIntoView?.({block:"center"})
      return true
    },selector),"Chat not found in sidebar")
    const before=await state(current.id)
    check(canLeave(before) && before.id===current.id && before.turns.at(-1)?.turn===current.turns.at(-1)?.turn,"Page changed")
    // Every container of the old chat. A task has several, and the last one is not the turn id:
    // compared with that alone, the old content under the new address passed for the new chat.
    const prev=current.turns.flatMap(t=>t.containerIds||[t.turn])
    let navigated=false,lastClickErr=null
    for(let attempt=0;attempt<3;attempt++){
      if(attempt>0){
        const now=await state(null)
        if(now.id===id){navigated=true;break}
        check(canLeave(now),"Page changed")
        if(id && !await p.evaluate(sel=>!!document.querySelector(sel),selector)) await expand(true,selector)
        check(await p.evaluate(sel=>!!document.querySelector(sel),selector),"Chat not found in sidebar")
      }
      await dismissWellbeingDialog()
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
          break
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
    let reloadedNav=false
    if(!navigated && !submitting && handle?.openedBy==="agent" && !(lastClickErr && /intercepts pointer events/i.test(lastClickErr.message))){
      await reloadTab(p,id?base+"/"+id:base,"sidebar_nav_timeout_reload",{targetId:id||"",error:lastClickErr?.message||"Sidebar navigation timed out"})
      navigated=true
      reloadedNav=true
    }
    check(navigated,lastClickErr && /intercepts pointer events/i.test(lastClickErr.message)?"Sidebar link obstructed":"Sidebar navigation timed out")
    if(!reloadedNav){
      try {
        await p.waitForFunction(({path,prev,id})=>{
          const last=[...document.querySelectorAll(".conversation-container")].at(-1)
          return location.pathname===path && (id ? !!last?.id && ![...document.querySelectorAll(".conversation-container")].some(c=>prev.includes(c.id)) : !last && !!document.querySelector(".gem-segmented-button-action"))
        },{path,prev,id},{timeout:25000})
      } catch(e) {
        if(!submitting && (isHungError(e) || /timed out/i.test(e.message))){
          await reloadTab(p,id?base+"/"+id:base,"spa_nav_timeout_reload",{targetId:id||"",error:e.message})
        } else {
          throw e
        }
      }
    }
  }else{
    await p.goto(id?base+"/"+id:base,{waitUntil:"domcontentloaded"})
    existing=true
  }
  const destination=new URL(await p.url())
  if(destination.pathname.startsWith("/sorry/") || await p.evaluate(()=>!!document.querySelector('iframe[title="reCAPTCHA"]'))){
    await safeHandOffAndGate("verification","Google verification required",{url:destination.origin+destination.pathname})
  }
  await checkPageGate(p,handle?.label||"")
  await p.waitForFunction(()=>__ACCOUNT_MATCH__.every(x=>(document.querySelector('a[gem-open-account-menu]')?.innerText||"").includes(x)) && !!document.querySelector('a[gem-open-account-menu]') && document.querySelector('.ql-editor[role=textbox]'),undefined,{timeout:90000})
  await state(id)
  await p.waitForSelector("[data-test-id=bard-mode-menu-button]",{timeout:90000})
  if(id) {
    await p.waitForFunction(()=>document.querySelector('.conversation-container user-query,.conversation-container model-response remy-confirmation-card-v2'),undefined,{timeout:90000})
    try {
      await p.waitForFunction(()=>!!document.querySelector('.conversation-container model-response button[aria-label="复制"],.conversation-container model-response button[aria-label="答得好"],.conversation-container model-response button[aria-label="Copy"],.conversation-container model-response button[aria-label="Good response"],.conversation-container model-response remy-confirmation-card-v2,.conversation-container model-response [role=alert],.conversation-container model-response error-message,button[aria-label="停止回答"],button[aria-label="停止生成"],button[aria-label="Stop response"],button[aria-label="Stop generating"]'),undefined,{timeout:3000})
    } catch {}
  }
  await p.snapshot()
  return state(id)
}
function report(s,history=false) {
  const last=s.turns.at(-1)
  const result={id:s.id,url:s.url,status:s.status,mode:s.task?"任务":"对话",model:s.model,progress:s.progress,turn:last?.turn,error:last?.error||undefined,rateLimited:s.rateLimited||undefined,fetchFailed:s.fetchFailed||undefined,awaitingFinal:s.awaitingFinal||undefined}
  if(history) result.turns=s.turns.map(({promptLines,containerIds,activeContainerIds,hasJsonViewer,busySpin,agents,filePending,activeConfCard,resolvedConfCard,resolvedCardCount,resolvedSig,hasPostDecision,postDecisionProgress,pill,...rest})=>rest)
  if(s.status==="completed" && args.action!=="all"){
    result.reply=last.answer
    if(last.artifacts?.length) result.artifacts=last.artifacts
  }
  if(s._downloadReport){
    result.downloadDir=s._downloadReport.downloadDir
    result.downloads=s._downloadReport.downloads
    result.downloadSummary=s._downloadReport.downloadSummary
  }
  return result
}
function sanitizeFilename(raw,fallbackStem="attachment",fallbackExt=""){
  const baseName=String(raw||"").replace(/\\/g,"/").split("/").pop()||""
  let clean=baseName.replace(/[\x00-\x1f\x7f<>:"|?*]/g,"_").replace(/^\.+$/,"").replace(/^\.+/,"").trim()
  if(!clean){
    const stem=String(fallbackStem||"attachment").replace(/[^\p{L}\p{N}._-]+/gu,"_").replace(/^\.+/,"").slice(0,80)||"attachment"
    const ext=fallbackExt ? (fallbackExt.startsWith(".")?fallbackExt:"."+fallbackExt) : ""
    clean=ext && !stem.toLowerCase().endsWith(ext.toLowerCase()) ? stem+ext : stem
  }
  if(clean.length>180){
    const dot=clean.lastIndexOf(".")
    if(dot>0 && clean.length-dot<=16) clean=clean.slice(0,180-(clean.length-dot))+clean.slice(dot)
    else clean=clean.slice(0,180)
  }
  return clean
}
function uniqueFilename(name,used){
  if(!used.has(name.toLowerCase())){ used.add(name.toLowerCase()); return name }
  const dot=name.lastIndexOf(".")
  const hasDoubleTar=name.toLowerCase().endsWith(".tar.gz")
  const splitAt=hasDoubleTar ? name.length-7 : (dot>0 ? dot : name.length)
  const stem=name.slice(0,splitAt), ext=name.slice(splitAt)
  for(let n=2;n<1000;n++){
    const cand=`${stem}-${n}${ext}`
    if(!used.has(cand.toLowerCase())){ used.add(cand.toLowerCase()); return cand }
  }
  const fallback=`${stem}-${Date.now()}${ext}`
  used.add(fallback.toLowerCase())
  return fallback
}
function matchesFilter(pattern,fields){
  const pat=String(pattern||"").trim()
  if(!pat) return true
  const re=new RegExp(pat.replace(/[.+?^${}()|[\]\\]/g,"\\$&").replace(/\*/g,".*"),"i")
  return fields.some(f=>f && re.test(String(f)))
}
async function downloadArtifacts(s,targetTurn,outDir,filterName="",beforeClick=null){
  const fs=await import("node:fs/promises")
  const crypto=await import("node:crypto")
  const pathMod=await import("node:path")
  await fs.mkdir(outDir,{recursive:true})
  const match=targetTurn ? s.turns.find(t=>t.turn===targetTurn) : s.turns.at(-1)
  if(!match) return {downloadDir:outDir,downloads:[],downloadSummary:{total:0,ok:0,failed:0,skipped:0}}
  const cids=match.activeContainerIds || match.containerIds || (match.turn?[match.turn]:[])
  const usedNames=new Set()
  const downloads=[]
  let dlPage=null
  const publishFile=async(tmp,rawName,fallbackStem,fallbackExt)=>{
    const cleanBase=sanitizeFilename(rawName,fallbackStem,fallbackExt)
    for(let n=1;n<1000;n++){
      const cand=uniqueFilename(cleanBase,usedNames)
      const dest=pathMod.join(outDir,cand)
      try {
        // Atomic no-overwrite publish via hard link (fail closed on non-EEXIST errors).
        await fs.link(tmp,dest)
      } catch(e) {
        if(e?.code==="EEXIST") continue
        throw e
      }
      await fs.unlink(tmp)
      return {name:cand,path:dest}
    }
    throw Error("Could not allocate unique download filename")
  }
  const writeBytes=async(buf,rawName,fallbackStem,fallbackExt)=>{
    const tmp=pathMod.join(outDir,".gemini-ego-"+process.pid+"-"+Date.now()+"-"+Math.random().toString(36).slice(2)+".tmp")
    await fs.writeFile(tmp,buf)
    try {
      const pub=await publishFile(tmp,rawName,fallbackStem,fallbackExt)
      const sha256=crypto.createHash("sha256").update(buf).digest("hex")
      return {...pub,bytes:buf.length,sha256}
    } catch(e) { await fs.unlink(tmp).catch(()=>{}); throw e }
  }
  const saveDownloadObj=async(dlObj,fallbackStem,fallbackExt)=>{
    const suggested=typeof dlObj.suggestedFilename==="function"?dlObj.suggestedFilename():""
    const tmp=pathMod.join(outDir,".gemini-ego-"+process.pid+"-"+Date.now()+"-"+Math.random().toString(36).slice(2)+".tmp")
    await dlObj.saveAs(tmp)
    try {
      const buf=await fs.readFile(tmp)
      const pub=await publishFile(tmp,suggested,fallbackStem,fallbackExt)
      const sha256=crypto.createHash("sha256").update(buf).digest("hex")
      return {...pub,bytes:buf.length,sha256}
    } catch(e) { await fs.unlink(tmp).catch(()=>{}); throw e }
  }
  const ensureDlPage=async()=>{
    if(!dlPage && typeof task?.newPage==="function") dlPage=await task.newPage()
    return dlPage
  }
  const installHooks=async()=>{
    await p.evaluate(()=>{
      window.__geminiEgoDl={urls:[],blobs:[],pending:0}
      if(!window.__geminiEgoOrigOpen) window.__geminiEgoOrigOpen=window.open
      if(!window.__geminiEgoOrigAClick) window.__geminiEgoOrigAClick=HTMLAnchorElement.prototype.click
      window.open=function(url){
        if(url) window.__geminiEgoDl.urls.push({url:String(url),filename:""})
        return null
      }
      HTMLAnchorElement.prototype.click=function(){
        const href=this.getAttribute("href")||this.href||""
        const dlAttr=this.getAttribute("download")
        if(href && (dlAttr!==null || href.startsWith("blob:") || href.startsWith("data:"))){
          if(href.startsWith("blob:") || href.startsWith("data:")){
            const fname=dlAttr||""
            window.__geminiEgoDl.pending++
            fetch(href).then(r=>r.arrayBuffer()).then(buf=>{
              const bytes=new Uint8Array(buf)
              let bin=""
              for(let i=0;i<bytes.length;i+=0x8000) bin+=String.fromCharCode(...bytes.subarray(i,i+0x8000))
              window.__geminiEgoDl.blobs.push({filename:fname,b64:btoa(bin)})
            }).catch(err=>{
              window.__geminiEgoDl.blobs.push({filename:fname,error:String(err?.message||err)})
            }).finally(()=>{ window.__geminiEgoDl.pending-- })
            return
          }
          if(/^https?:/i.test(href)){
            window.__geminiEgoDl.urls.push({url:href,filename:dlAttr||""})
            return
          }
        }
        return window.__geminiEgoOrigAClick.apply(this,arguments)
      }
    })
  }
  const drainCaptured=async(fallbackStem,fallbackExt,directPromise=null)=>{
    for(let i=0;i<30;i++){
      const st=await p.evaluate(()=>({
        urls:window.__geminiEgoDl?.urls?.length||0,
        blobs:window.__geminiEgoDl?.blobs?.length||0,
        pending:window.__geminiEgoDl?.pending||0
      }))
      if((st.urls>0 || st.blobs>0) && st.pending===0) break
      await pause(200)
    }
    const cap=await p.evaluate(()=>{
      const d=window.__geminiEgoDl||{urls:[],blobs:[]}
      const out={urls:[...d.urls],blobs:[...d.blobs]}
      d.urls.length=0
      d.blobs.length=0
      return out
    })
    if(cap.blobs.length){
      const b=cap.blobs[0]
      if(b.error) throw Error("Blob capture failed: "+b.error)
      return writeBytes(Buffer.from(b.b64,"base64"),b.filename,fallbackStem,fallbackExt)
    }
    if(cap.urls.length){
      const u=cap.urls[0]
      const dp=await ensureDlPage()
      if(dp && typeof dp.waitForEvent==="function"){
        const dlP=dp.waitForEvent("download",{timeout:30000})
        dp.goto(u.url).catch(()=>{})
        const dl=await dlP
        return saveDownloadObj(dl,u.filename||fallbackStem,fallbackExt)
      }
      if(typeof p.fetch==="function"){
        const tmp=pathMod.join(outDir,".gemini-ego-"+process.pid+"-"+Date.now()+"-"+Math.random().toString(36).slice(2)+".tmp")
        await p.fetch(u.url,{saveAs:tmp,timeout:30000})
        try {
          const buf=await fs.readFile(tmp)
          const pub=await publishFile(tmp,u.filename,fallbackStem,fallbackExt)
          return {...pub,bytes:buf.length,sha256:crypto.createHash("sha256").update(buf).digest("hex")}
        } catch(e) { await fs.unlink(tmp).catch(()=>{}); throw e }
      }
      throw Error("Cannot download URL without newPage or fetch")
    }
    if(directPromise){
      const dl=await directPromise
      if(dl) return saveDownloadObj(dl,fallbackStem,fallbackExt)
    }
    throw Error("No download triggered")
  }
  let cutStamp=null
  const guardTarget=async(sel,cid,atomicClick=null)=>{
    if(!beforeClick){
      if(atomicClick) await atomicClick.fallback()
      return
    }
    const {state:fresh,abort}=await beforeClick()
    const freshMatch=targetTurn ? fresh.turns.find(t=>t.turn===targetTurn) : fresh.turns.at(-1)
    const freshCids=freshMatch?.activeContainerIds || freshMatch?.containerIds || (freshMatch?.turn?[freshMatch.turn]:[])
    const allIds=freshMatch?.containerIds || freshCids
    if(cid && freshCids.length && !freshCids.includes(cid)) await abort()
    if(sel){
      const expectedCutSig=(cutStamp && typeof cutStamp==="object" && "sig" in cutStamp) ? cutStamp.sig : null
      const res=await p.evaluate(({sel,cid,ids,allIds,expectedCutSig,clickMode,menuIdx,menuText})=>{
        const node=document.querySelector(sel)
        if(!node) return {ok:false}
        const root=node.closest?.('.conversation-container')
        if(!root) return {ok:false}
        if(cid && root.id!==cid) return {ok:false}
        if(ids.length && !ids.includes(root.id)) return {ok:false}
        const resp=root.querySelector('model-response')
        if(!resp) return {ok:false}
        const owned=typeof resp.contains==="function"
          ? resp.contains(node)
          : ([...resp.querySelectorAll('button')].includes(node) || [...resp.querySelectorAll('button[aria-label]')].includes(node))
        if(!owned) return {ok:false}
        const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
        const isConf=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
        const containers=[...document.querySelectorAll('.conversation-container')]
        const startIdx=allIds.length ? containers.findIndex(c=>c.id===allIds[0]) : containers.findIndex(c=>c===root)
        if(startIdx<0) return {ok:false}
        const turnConts=[]
        for(let i=startIdx;i<containers.length;i++){
          const c=containers[i]
          if(i>startIdx){
            const qRoot=c.querySelector('user-query .query-text')
            const hasP=qRoot ? [...(qRoot.children||[])].some(ch=>String(ch.textContent||"").trim()) : [...c.querySelectorAll('user-query .query-text-line')].some(x=>String(x.textContent||"").trim())
            if(hasP) return {ok:false}
          }
          turnConts.push(c)
        }
        let lastCutIdx=-1,lastCutCard=null
        const liveCuts=[]
        for(let i=0;i<turnConts.length;i++){
          const r2=turnConts[i].querySelector('model-response')
          if(!r2) continue
          const cards=[...r2.querySelectorAll('remy-confirmation-card-v2')]
          if(cards.some(c=>[...c.querySelectorAll('button')].some(b=>isConf(b) && !b.disabled))) return {ok:false}
          const resolved=cards.filter(c=>{
            const btns=[...c.querySelectorAll('button')].filter(isConf)
            return btns.length>0 && btns.every(b=>b.disabled)
          })
          for(const card of resolved){
            const tok=typeof card.getAttribute==="function" ? (card.getAttribute('data-gemini-ego-cut') || "") : ""
            liveCuts.push(turnConts[i].id+":"+tok)
          }
          if(resolved.length){ lastCutIdx=i; lastCutCard=resolved.at(-1) }
        }
        if(expectedCutSig!==null && liveCuts.join(",")!==expectedCutSig) return {ok:false}
        const rootIdx=turnConts.findIndex(c=>c===root)
        if(rootIdx<0) return {ok:false}
        if(lastCutIdx>rootIdx) return {ok:false}
        if(lastCutIdx===rootIdx && lastCutCard){
          if(!(typeof lastCutCard.compareDocumentPosition==="function" && !!((lastCutCard.compareDocumentPosition(node)&4) && !lastCutCard.contains(node)))) return {ok:false}
        }
        if(clickMode==="node"){ node.click(); return {ok:true,clicked:true} }
        if(clickMode==="menu"){
          const nodes=[...document.querySelectorAll('[role=menuitem],.mat-mdc-menu-item')].filter(n=>(n.innerText || "").trim())
          const target=nodes[menuIdx]
          const norm=(target?.innerText || "").trim().replace(/\s+/g," ")
          const isCloud=/云端硬盘|Google\s*(?:Drive|Docs|Sheets|Slides|协作平台|Sites|Colab)/i.test(norm)
          if(!target || norm!==menuText || isCloud) return {ok:false}
          target.click()
          return {ok:true,clicked:true}
        }
        return {ok:true}
      },{sel,cid,ids:freshCids,allIds,expectedCutSig,clickMode:atomicClick?.mode||"",menuIdx:atomicClick?.index??-1,menuText:atomicClick?.text||""})
      if(res && typeof res==="object" && res.ok===false) await abort()
      if(atomicClick && !(res && typeof res==="object" && res.clicked)) await atomicClick.fallback()
    }
  }
  const exportFromMarkedBtn=async(btnSel,meta)=>{
    await guardTarget(btnSel,meta.cid)
    await p.click(btnSel)
    try {
      await p.waitForFunction(()=>document.querySelectorAll('[role=menuitem],.mat-mdc-menu-item').length>0,undefined,{timeout:5000})
    } catch {
      await closeMenus()
      return {status:"skipped",reason:"export_menu_not_opened"}
    }
    const items=await p.evaluate(()=>[...document.querySelectorAll('[role=menuitem],.mat-mdc-menu-item')]
      .map(n=>(n.innerText||"").trim().replace(/\s+/g," "))
      .filter(Boolean)
      .map((text,index)=>({index,text})))
    const isCloud=t=>/云端硬盘|Google\s*(?:Drive|Docs|Sheets|Slides|协作平台|Sites|Colab)/i.test(t)
    const fmt=String(meta.format||"").toLowerCase()
    let pick=fmt ? items.find(x=>x.text.toLowerCase()==="."+fmt) : null
    if(!pick) pick=items.find(x=>/^\.[a-z0-9]{1,8}$/i.test(x.text))
    if(!pick) pick=items.find(x=>!isCloud(x.text) && /^(?:下载代码|下载文件|下载原文件|下载|Download\s*code|Download\s*file|Download)/i.test(x.text))
    if(!pick){
      await closeMenus()
      return {status:"skipped",reason:"no_local_export_option",menuItems:items.map(x=>x.text)}
    }
    const inferredExt=/^\.[a-z0-9]{1,8}$/i.test(pick.text) ? pick.text.slice(1).toLowerCase() : (fmt || (/代码|code/i.test(pick.text)?"html":""))
    if(filterName && !matchesFilter(filterName,[meta.name,meta.format,inferredExt,meta.name+(inferredExt?"."+inferredExt:""),pick.text])){
      await closeMenus()
      return {status:"filtered"}
    }
    const beforeDirect=typeof p.waitForEvent==="function" ? p.waitForEvent("download",{timeout:5000}).catch(()=>null) : null
    await guardTarget(btnSel,meta.cid,{mode:"menu",index:pick.index,text:pick.text,fallback:()=>p.evaluate(idx=>{
      const nodes=[...document.querySelectorAll('[role=menuitem],.mat-mdc-menu-item')].filter(n=>(n.innerText||"").trim())
      nodes[idx]?.click()
    },pick.index)})
    const saved=await drainCaptured(meta.name,inferredExt,beforeDirect)
    await closeMenus()
    return {status:"ok",saved,format:inferredExt||meta.format||""}
  }
  try {
    await dismissWellbeingDialog()
    await installHooks()
    cutStamp=await p.evaluate(allIds=>{
      const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
      const isConf=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
      const containers=[...document.querySelectorAll('.conversation-container')]
      const startIdx=allIds.length ? containers.findIndex(c=>c.id===allIds[0]) : Math.max(0,containers.length-1)
      if(startIdx<0) return {sig:""}
      let seq=0
      const stamped=[]
      for(let i=startIdx;i<containers.length;i++){
        const c=containers[i]
        if(i>startIdx){
          const qRoot=c.querySelector('user-query .query-text')
          const hasP=qRoot ? [...(qRoot.children||[])].some(ch=>String(ch.textContent||"").trim()) : [...c.querySelectorAll('user-query .query-text-line')].some(x=>String(x.textContent||"").trim())
          if(hasP) break
        }
        const r2=c.querySelector('model-response')
        if(!r2) continue
        const resolved=[...r2.querySelectorAll('remy-confirmation-card-v2')].filter(card=>{
          const btns=[...card.querySelectorAll('button')].filter(isConf)
          return btns.length>0 && btns.every(b=>b.disabled)
        })
        for(const card of resolved){
          const tok=`cut_${seq++}`
          if(typeof card.setAttribute==="function") card.setAttribute('data-gemini-ego-cut',tok)
          stamped.push(c.id+":"+tok)
        }
      }
      return {sig:stamped.join(",")}
    },match.containerIds || cids)
    // 1. Direct download buttons (.zip, .tar.gz, .jsonl, etc.)
    const directItems=await p.evaluate(ids=>{
      const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
      const afterConf=resp=>{
        const isConf=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
        const cards=[...resp.querySelectorAll('remy-confirmation-card-v2')]
        if(cards.some(c=>[...c.querySelectorAll('button')].some(b=>isConf(b) && !b.disabled))) return ()=>false
        const cut=cards.filter(c=>{
          const btns=[...c.querySelectorAll('button')].filter(isConf)
          return btns.length>0 && btns.every(b=>b.disabled)
        }).at(-1)
        return n=>!cut || (typeof cut.compareDocumentPosition==="function" && !!((cut.compareDocumentPosition(n)&4) && !cut.contains(n)))
      }
      const roots=ids.length?[...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)):[...document.querySelectorAll('.conversation-container')].slice(-1)
      const list=[]
      let idx=0
      for(const r of roots){
        const resp=r.querySelector('model-response')
        if(!resp) continue
        const after=afterConf(resp)
        for(const b of resp.querySelectorAll('button[aria-label]')){
          if(!after(b)) continue
          const aria=(b.getAttribute('aria-label')||"").trim()
          if(/^(?:下载[“"]|Download\s*[“"])/i.test(aria) && !/下载图片|Download image|下载应用/i.test(aria) && isVisible(b)){
            const id=`d${idx++}`
            b.setAttribute('data-gemini-ego-dl',id)
            const card=b.closest('[class*="card"],[class*="chip"],[class*="attachment"],[class*="file"],[class*="container"]')||b.parentElement?.parentElement
            const tokens=(card?.innerText||"").split(/\s+/).map(x=>x.trim()).filter(Boolean)
            const badge=tokens.find(t=>/^(ZIP|GZ|TGZ|JSONL|JSON|PDF|CSV|DOCX|XLSX|PPTX|MD|TXT)$/i.test(t))||""
            const name=aria.replace(/^下载[“"]|^Download\s*[“"]/i,"").replace(/[”"]$/,"").trim()||"attachment"
            list.push({id,cid:r.id,name,format:badge.toLowerCase()})
          }
        }
      }
      return list
    },cids)
    for(const item of directItems){
      if(filterName && !matchesFilter(filterName,[item.name,item.format,item.name+(item.format?"."+item.format:"")])) continue
      try {
        const directP=typeof p.waitForEvent==="function" ? p.waitForEvent("download",{timeout:8000}).catch(()=>null) : null
        await guardTarget(`[data-gemini-ego-dl="${item.id}"]`,item.cid)
        await p.click(`[data-gemini-ego-dl="${item.id}"]`)
        const saved=await drainCaptured(item.name,item.format,directP)
        downloads.push({...saved,kind:"direct",format:item.format||pathMod.extname(saved.name).slice(1).toLowerCase(),status:"ok"})
      } catch(e) {
        if(e?.downloadAbort) throw e
        downloads.push({name:item.name,kind:"direct",format:item.format,status:"error",error:e.message})
      }
    }
    // 2. Already-expanded inline Canvas / Document / Slides panels (导出 / Export)
    const canvasItems=await p.evaluate(ids=>{
      const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
      const afterConf=resp=>{
        const isConf=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
        const cards=[...resp.querySelectorAll('remy-confirmation-card-v2')]
        if(cards.some(c=>[...c.querySelectorAll('button')].some(b=>isConf(b) && !b.disabled))) return ()=>false
        const cut=cards.filter(c=>{
          const btns=[...c.querySelectorAll('button')].filter(isConf)
          return btns.length>0 && btns.every(b=>b.disabled)
        }).at(-1)
        return n=>!cut || (typeof cut.compareDocumentPosition==="function" && !!((cut.compareDocumentPosition(n)&4) && !cut.contains(n)))
      }
      const roots=ids.length?[...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)):[...document.querySelectorAll('.conversation-container')].slice(-1)
      const list=[]
      let idx=0
      for(const r of roots){
        const resp=r.querySelector('model-response')
        if(!resp) continue
        const after=afterConf(resp)
        for(const b of resp.querySelectorAll('button')){
          if(!after(b)) continue
          const aria=(b.getAttribute('aria-label')||"").trim()
          const txt=(b.innerText||"").trim()
          if((/^(导出|Export)$/i.test(aria) || /^(导出|Export)$/i.test(txt)) && isVisible(b)){
            const id=`c${idx++}`
            b.setAttribute('data-gemini-ego-exp',id)
            const hdr=b.closest('[class*="header"],[class*="toolbar"]')||b.parentElement?.parentElement
            const imgAlt=hdr?.querySelector('img[alt]')?.getAttribute('alt')||""
            const altM=imgAlt.match(/^([A-Za-z0-9]{2,8})\s*(?:图标|icon)/i)
            const title=(hdr?.innerText||"").replace(/\b(?:导出|Export|分享|Share|全屏|Fullscreen|关闭|Close|已保存更改)\b/gi,"").trim().split("\n")[0]?.trim()||`canvas_${idx}`
            list.push({id,cid:r.id,name:title.slice(0,80),format:altM?altM[1].toLowerCase():""})
          }
        }
      }
      return list
    },cids)
    for(const item of canvasItems){
      try {
        const res=await exportFromMarkedBtn(`[data-gemini-ego-exp="${item.id}"]`,item)
        if(res.status==="filtered") continue
        if(res.status==="ok") downloads.push({...res.saved,kind:"canvas",format:res.format||pathMod.extname(res.saved.name).slice(1).toLowerCase(),status:"ok"})
        else downloads.push({name:item.name,kind:"canvas",format:item.format,status:res.status,reason:res.reason,menuItems:res.menuItems})
      } catch(e) {
        await closeMenus().catch(()=>{})
        if(e?.downloadAbort) throw e
        downloads.push({name:item.name,kind:"canvas",format:item.format,status:"error",error:e.message})
      }
    }
    // 3. Collapsed document/code cards (打开 -> inline viewer -> 导出)
    const cardItems=await p.evaluate(ids=>{
      const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
      const afterConf=resp=>{
        const isConf=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
        const cards=[...resp.querySelectorAll('remy-confirmation-card-v2')]
        if(cards.some(c=>[...c.querySelectorAll('button')].some(b=>isConf(b) && !b.disabled))) return ()=>false
        const cut=cards.filter(c=>{
          const btns=[...c.querySelectorAll('button')].filter(isConf)
          return btns.length>0 && btns.every(b=>b.disabled)
        }).at(-1)
        return n=>!cut || (typeof cut.compareDocumentPosition==="function" && !!((cut.compareDocumentPosition(n)&4) && !cut.contains(n)))
      }
      const roots=ids.length?[...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)):[...document.querySelectorAll('.conversation-container')].slice(-1)
      const list=[]
      let idx=0
      for(const r of roots){
        const resp=r.querySelector('model-response')
        if(!resp) continue
        const after=afterConf(resp)
        for(const b of resp.querySelectorAll('button[aria-label]')){
          if(!after(b)) continue
          const aria=(b.getAttribute('aria-label')||"").trim()
          if(/^(?:打开[“"]|Open\s*[“"])/i.test(aria) && /^(打开|Open)$/i.test((b.innerText||"").trim()) && isVisible(b)){
            const id=`k${idx++}`
            b.setAttribute('data-gemini-ego-open',id)
            const card=b.closest('[class*="card"],[class*="chip"],[class*="attachment"],[class*="file"],[class*="container"]')||b.parentElement?.parentElement
            const tokens=(card?.innerText||"").split(/\s+/).map(x=>x.trim()).filter(Boolean)
            const badge=tokens.find(t=>/^(CSV|TSV|DOCX|DOC|XLSX|XLS|PDF|PPTX|PPT|YAML|YML|XML|MD|TXT|HTML|RTF|JSON|JSONL)$/i.test(t))||""
            const name=aria.replace(/^打开[“"]|^Open\s*[“"]/i,"").replace(/[”"]$/,"").trim()||"document"
            list.push({id,cid:r.id,name,format:badge.toLowerCase()})
          }
        }
      }
      return list
    },cids)
    for(const item of cardItems){
      if(filterName && !matchesFilter(filterName,[item.name,item.format,item.name+(item.format?"."+item.format:"")])) continue
      await guardTarget(`[data-gemini-ego-open="${item.id}"]`,item.cid)
      try {
        await p.click(`[data-gemini-ego-open="${item.id}"]`)
        await p.waitForFunction(ids=>{
          const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
          const afterConf=resp=>{
            const isConf=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
            const cards=[...resp.querySelectorAll('remy-confirmation-card-v2')]
            if(cards.some(c=>[...c.querySelectorAll('button')].some(b=>isConf(b) && !b.disabled))) return ()=>false
            const cut=cards.filter(c=>{
              const btns=[...c.querySelectorAll('button')].filter(isConf)
              return btns.length>0 && btns.every(b=>b.disabled)
            }).at(-1)
            return n=>!cut || (typeof cut.compareDocumentPosition==="function" && !!((cut.compareDocumentPosition(n)&4) && !cut.contains(n)))
          }
          const roots=ids.length?[...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)):[...document.querySelectorAll('.conversation-container')].slice(-1)
          return roots.some(r=>{
            const resp=r.querySelector('model-response')
            if(!resp) return false
            const after=afterConf(resp)
            return [...resp.querySelectorAll('button')].some(b=>after(b) && !b.hasAttribute('data-gemini-ego-exp') && isVisible(b) && (/^(导出|Export)$/i.test((b.getAttribute('aria-label')||"").trim()) || /^(导出|Export)$/i.test((b.innerText||"").trim())))
          })
        },cids,{timeout:8000})
        const expId=`kc_${item.id}`
        const tagged=await p.evaluate(({ids,expId})=>{
          const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
          const afterConf=resp=>{
            const isConf=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
            const cards=[...resp.querySelectorAll('remy-confirmation-card-v2')]
            if(cards.some(c=>[...c.querySelectorAll('button')].some(b=>isConf(b) && !b.disabled))) return ()=>false
            const cut=cards.filter(c=>{
              const btns=[...c.querySelectorAll('button')].filter(isConf)
              return btns.length>0 && btns.every(b=>b.disabled)
            }).at(-1)
            return n=>!cut || (typeof cut.compareDocumentPosition==="function" && !!((cut.compareDocumentPosition(n)&4) && !cut.contains(n)))
          }
          const roots=ids.length?[...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)):[...document.querySelectorAll('.conversation-container')].slice(-1)
          for(const r of roots){
            const resp=r.querySelector('model-response')
            if(!resp) continue
            const after=afterConf(resp)
            const btn=[...resp.querySelectorAll('button')].find(b=>after(b) && !b.hasAttribute('data-gemini-ego-exp') && isVisible(b) && (/^(导出|Export)$/i.test((b.getAttribute('aria-label')||"").trim()) || /^(导出|Export)$/i.test((b.innerText||"").trim())))
            if(btn){ btn.setAttribute('data-gemini-ego-exp',expId); return true }
          }
          return false
        },{ids:cids,expId})
        if(!tagged) throw Error("Expanded viewer export button not found")
        const res=await exportFromMarkedBtn(`[data-gemini-ego-exp="${expId}"]`,item)
        if(res.status==="filtered") continue
        if(res.status==="ok") downloads.push({...res.saved,kind:"card",format:res.format||item.format||pathMod.extname(res.saved.name).slice(1).toLowerCase(),status:"ok"})
        else downloads.push({name:item.name,kind:"card",format:item.format,status:res.status,reason:res.reason,menuItems:res.menuItems})
      } catch(e) {
        await closeMenus().catch(()=>{})
        if(e?.downloadAbort) throw e
        downloads.push({name:item.name,kind:"card",format:item.format,status:"error",error:e.message})
      }
    }
    // 4. Embedded images (下载图片 / Download image)
    const imgItems=await p.evaluate(ids=>{
      const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
      const afterConf=resp=>{
        const isConf=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
        const cards=[...resp.querySelectorAll('remy-confirmation-card-v2')]
        if(cards.some(c=>[...c.querySelectorAll('button')].some(b=>isConf(b) && !b.disabled))) return ()=>false
        const cut=cards.filter(c=>{
          const btns=[...c.querySelectorAll('button')].filter(isConf)
          return btns.length>0 && btns.every(b=>b.disabled)
        }).at(-1)
        return n=>!cut || (typeof cut.compareDocumentPosition==="function" && !!((cut.compareDocumentPosition(n)&4) && !cut.contains(n)))
      }
      const roots=ids.length?[...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)):[...document.querySelectorAll('.conversation-container')].slice(-1)
      const list=[]
      let idx=0
      for(const r of roots){
        const resp=r.querySelector('model-response')
        if(!resp) continue
        const after=afterConf(resp)
        for(const b of resp.querySelectorAll('button[aria-label="下载图片"],button[aria-label="Download image"]')){
          if(!after(b)) continue
          const box=b.closest('[class*="image"],figure,div')||b.parentElement
          if(!box || !box.getClientRects().length) continue
          const id=`i${idx++}`
          b.setAttribute('data-gemini-ego-imgdl',id)
          box.setAttribute('data-gemini-ego-imgbox',id)
          const img=box.querySelector('img')
          const name=(img?.getAttribute('alt')||`image_${idx}`).trim()
          list.push({id,cid:r.id,name,format:"png",src:img?.src||""})
        }
      }
      return list
    },cids)
    for(const item of imgItems){
      if(filterName && !matchesFilter(filterName,[item.name,item.format,item.name+".png"])) continue
      await guardTarget(`[data-gemini-ego-imgdl="${item.id}"]`,item.cid)
      try {
        if(typeof p.hover==="function") await p.hover(`[data-gemini-ego-imgbox="${item.id}"]`).catch(()=>{})
        const directP=typeof p.waitForEvent==="function" ? p.waitForEvent("download",{timeout:8000}).catch(()=>null) : null
        await guardTarget(`[data-gemini-ego-imgdl="${item.id}"]`,item.cid,{mode:"node",fallback:()=>p.evaluate(id=>document.querySelector(`[data-gemini-ego-imgdl="${id}"]`)?.click(),item.id)})
        const saved=await drainCaptured(item.name,"png",directP)
        downloads.push({...saved,kind:"image",format:pathMod.extname(saved.name).slice(1).toLowerCase()||"png",status:"ok"})
      } catch(e) {
        if(e?.downloadAbort) throw e
        downloads.push({name:item.name,kind:"image",format:"png",status:"error",error:e.message})
      }
    }
    if(beforeClick && cutStamp && typeof cutStamp==="object" && "sig" in cutStamp){
      const {state:freshEnd,abort}=await beforeClick()
      const freshMatch=targetTurn ? freshEnd.turns.find(t=>t.turn===targetTurn) : freshEnd.turns.at(-1)
      const allIds=freshMatch?.containerIds || cids
      const endCheck=await p.evaluate(({allIds,expectedCutSig})=>{
        const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
        const isConf=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
        const containers=[...document.querySelectorAll('.conversation-container')]
        const startIdx=allIds.length ? containers.findIndex(c=>c.id===allIds[0]) : Math.max(0,containers.length-1)
        if(startIdx<0) return {ok:false}
        const liveCuts=[]
        for(let i=startIdx;i<containers.length;i++){
          const c=containers[i]
          if(i>startIdx){
            const qRoot=c.querySelector('user-query .query-text')
            const hasP=qRoot ? [...(qRoot.children||[])].some(ch=>String(ch.textContent||"").trim()) : [...c.querySelectorAll('user-query .query-text-line')].some(x=>String(x.textContent||"").trim())
            if(hasP) return {ok:false}
          }
          const r2=c.querySelector('model-response')
          if(!r2) continue
          const cards=[...r2.querySelectorAll('remy-confirmation-card-v2')]
          if(cards.some(card=>[...card.querySelectorAll('button')].some(b=>isConf(b) && !b.disabled))) return {ok:false}
          const resolved=cards.filter(card=>{
            const btns=[...card.querySelectorAll('button')].filter(isConf)
            return btns.length>0 && btns.every(b=>b.disabled)
          })
          for(const card of resolved){
            const tok=typeof card.getAttribute==="function" ? (card.getAttribute('data-gemini-ego-cut') || "") : ""
            liveCuts.push(c.id+":"+tok)
          }
        }
        return {ok:liveCuts.join(",")===expectedCutSig}
      },{allIds,expectedCutSig:cutStamp.sig})
      if(endCheck && typeof endCheck==="object" && endCheck.ok===false) await abort()
    }
  } finally {
    await closeMenus().catch(()=>{})
    if(dlPage) await dlPage.close().catch(()=>{})
    await p.evaluate(()=>{
      if(window.__geminiEgoOrigOpen){ window.open=window.__geminiEgoOrigOpen; delete window.__geminiEgoOrigOpen }
      if(window.__geminiEgoOrigAClick){ HTMLAnchorElement.prototype.click=window.__geminiEgoOrigAClick; delete window.__geminiEgoOrigAClick }
      delete window.__geminiEgoDl
      for(const attr of ['data-gemini-ego-dl','data-gemini-ego-exp','data-gemini-ego-open','data-gemini-ego-imgdl','data-gemini-ego-imgbox','data-gemini-ego-cut']){
        for(const n of document.querySelectorAll(`[${attr}]`)) n.removeAttribute(attr)
      }
    }).catch(()=>{})
  }
  const summary={
    total:downloads.length,
    ok:downloads.filter(x=>x.status==="ok").length,
    failed:downloads.filter(x=>x.status==="error").length,
    skipped:downloads.filter(x=>x.status==="skipped").length
  }
  await appendEvent("download_done",{downloadDir:outDir,...summary})
  return {downloadDir:outDir,downloads,downloadSummary:summary}
}
// Wheel input belongs to the intended panel only. A hidden panel or a stalled
// wheel falls back to scrolling the same container without moving the document.
async function expand(sidebar,stopSelector=null){
  const selector=sidebar?'a[href^="__BASE_PATH__/"]':'.conversation-container'
  const foundTarget=async()=>!!stopSelector && await p.evaluate(sel=>!!document.querySelector(sel),stopSelector)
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
    if(await foundTarget()) return
    const start=await inspect()
    if(!start) return
    let now=start
    if(start.remaining>4 && start.visible){
      await p.mouse.move(start.x,start.y,{steps:6,label:"定位历史滚动区域"})
      for(let n=0;n<4 && now?.remaining>4 && now.count===start.count;n++){
        const distance=Math.min(850,Math.ceil(now.remaining))
        await p.mouse.wheel(0,sidebar?distance:-distance,{label:"加载更多历史记录"})
        await pause(100)
        if(await foundTarget()) return
        now=await inspect()
      }
    }
    if(!now) return
    if(now.count>start.count){
      if(await foundTarget()) return
      continue
    }
    if(now.remaining>4) await inspect(true)
    try{
      await p.waitForFunction(({selector,count,stopSelector})=>
        (stopSelector && !!document.querySelector(stopSelector)) || document.querySelectorAll(selector).length>count,
        {selector,count:start.count,stopSelector},{timeout:2500})
    }catch(e){
      if(!/timed out/.test(e.message)) throw e
      return
    }
    if(await foundTarget()) return
  }
}
async function list(){
  if(!existing) await open("")
  else await checkPageGate(p,handle?.label||"")
  await p.waitForFunction(()=>document.querySelector('a[href^="__BASE_PATH__/"]'),undefined,{timeout:45000})
  await expand(true)
  return p.evaluate(()=>[...new Map([...document.links].filter(a=>a.origin===location.origin && /^__BASE_PATH_RE__\/[a-zA-Z0-9_-]+$/.test(a.pathname)).map(a=>{
    const id=a.pathname.split("/").pop()
    return [id,{id,title:a.ariaLabel||a.innerText,url:a.href}]
  })).values()])
}
// A visible dialog or snack bar saying that the task quota is full. Only that notice
// may be dismissed, and only through a plain acknowledgement button.
async function taskLimitNotice(dismiss=false){
  return await p.evaluate(({source,dismiss})=>{
    const re=new RegExp(source,"i")
    const hit=[...document.querySelectorAll('mat-dialog-container,[role=dialog],[role=alertdialog],mat-snack-bar-container,simple-snack-bar,.mat-mdc-snack-bar-label')]
      .find(n=>n.getClientRects().length && String(n.innerText||"").length<400 && re.test(n.innerText||""))
    if(!hit) return false
    if(dismiss) [...hit.querySelectorAll('button,[role=button]')].find(b=>/^(知道了|确定|关闭|好的|Got it|OK|Close|Dismiss)$/i.test(String(b.innerText||"").trim()))?.click()
    return true
  },{source:TASK_LIMIT_NOTICE.source,dismiss})===true
}
// Dismiss ONLY Google's benign Digital Wellbeing "Take a break / 休息一下" reminder modal.
// Strictly scoped to the <digital-wellbeing-nudge> component: never touches consent dialogs,
// confirmation cards, CAPTCHAs, text-only lookalikes, or unrelated dialogs.
async function dismissWellbeingDialog(){
  const res=await p.evaluate(()=>{
    const dialogs=[...document.querySelectorAll('mat-dialog-container,[role=dialog],[role=alertdialog]')]
      .filter(n=>n.getClientRects().length)
    for(const d of dialogs){
      if(d.querySelector?.('remy-confirmation-card-v2,iframe[title="reCAPTCHA"]')) continue
      if(/将任务交给\s*Gemini/.test(String(d.innerText || ""))) continue
      const nudge=d.querySelector?.('digital-wellbeing-nudge')
      if(!nudge || !nudge.getClientRects?.().length) continue
      const text=String(nudge.innerText || "")
      if(!(/休息一下|Take a break/i.test(text) && /AI 助理|AI assistant/i.test(text))) continue
      const btns=[...nudge.querySelectorAll('button,[role=button]')].filter(b=>/^(知道了|Got it)$/i.test((b.innerText || "").trim()))
      if(btns.length===1){ btns[0].click(); return "wellbeing_dismissed" }
    }
    return ""
  })
  if(res==="wellbeing_dismissed"){
    await appendEvent("wellbeing_dialog_dismissed")
    await pause(300)
    try {
      await p.waitForFunction(()=>![...document.querySelectorAll('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing')]
        .some(n=>n.getClientRects().length && getComputedStyle(n).pointerEvents!=="none"),undefined,{timeout:2000})
    } catch {}
    return true
  }
  return false
}
// Dialog text and button labels are inspected locally. Never approve an
// account-level change or dismiss unrelated dialogs on a shared page.
async function checkDialog(){
  const dialog=await p.evaluate(()=>{
    const d=[...document.querySelectorAll('mat-dialog-container,[role=dialog],[role=alertdialog]')]
      .find(n=>n.getClientRects().length)
    if(!d) return null
    const text=String(d.innerText || "")
    const btns=[...d.querySelectorAll('button,[role=button]')]
    const labels=btns.map(b=>b.innerText.trim())
    if(/将任务交给\s*Gemini/.test(text) && labels.includes("继续")) return "consent"
    const nudge=d.querySelector?.('digital-wellbeing-nudge')
    if(nudge && nudge.getClientRects?.().length && !d.querySelector?.('remy-confirmation-card-v2,iframe[title="reCAPTCHA"]')){
      const nt=String(nudge.innerText || "")
      if(/休息一下|Take a break/i.test(nt) && /AI 助理|AI assistant/i.test(nt)){
        const ok=[...nudge.querySelectorAll('button,[role=button]')].filter(b=>/^(知道了|Got it)$/i.test((b.innerText || "").trim()))
        if(ok.length===1){ ok[0].click(); return "wellbeing_dismissed" }
      }
    }
    return "other"
  })
  if(dialog==="wellbeing_dismissed"){
    await appendEvent("wellbeing_dialog_dismissed")
    await pause(300)
    try {
      await p.waitForFunction(()=>![...document.querySelectorAll('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing')]
        .some(n=>n.getClientRects().length && getComputedStyle(n).pointerEvents!=="none"),undefined,{timeout:2000})
    } catch {}
    return
  }
  if(dialog==="consent"){
    await safeHandOffAndGate("consent","Gemini task consent required")
  }
  if(dialog==="other" && await taskLimitNotice(true)) throw Error(TASK_LIMIT_ERROR)
  if(dialog) await appendEvent("risk_signal",{signal:"unexpected_dialog"})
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
    await approach(editor,"定位任务输入框")
    await p.click(editor)
    await pause(250)
  }
  check((await guard()).focused,"Lost focus before paste")
}
async function clearSelfDraft(trigger="self_paste_rollback"){
  if(handle?.openedBy==="unknown") return false
  let url=""
  try { url=await p.url() } catch {}
  try {
    const cur=await p.evaluate(sel=>document.querySelector(sel)?.innerText||"",editor)
    if(!cur || !cur.trim()) return false
    const normCur=normalize(cur)
    const normMsg=normalize(args.message||"")
    // Only roll back text provably belonging to our attempted paste (never delete unrelated edits).
    if(!normMsg || (normCur!==normMsg && !normMsg.startsWith(normCur))) return false
    const stashed=await stashDraft(cur,trigger,{url})
    if(!stashed) return false
    return clearEditor(p,normCur)
  } catch { return false }
}
async function pasteMessage(guard,onStart){
  const before=await guard()
  check(before.focused && !before.draft.trim(),"Editor changed before paste")
  await checkDialog()
  check(await p.evaluate(sel=>document.activeElement===document.querySelector(sel),editor),"Lost focus before paste")
  await onStart?.()
  // The global sending slot remains held through this delay, including on paste errors.
  try {
    await p.keyboard.paste(args.message)
  } finally {
    await pause(3000)
  }
}
async function awaitReceipt(prevIds){
  // Wait for a NEW user-prompt container (id not in prevIds) and rendered prompt, or an intervening dialog.
  // Task mode may append empty-prompt system containers immediately after the user turn.
  const known=Array.isArray(prevIds)?prevIds:(prevIds?[prevIds]:[])
  await p.waitForFunction(({known,notice})=>{
    if([...document.querySelectorAll('mat-dialog-container,[role=dialog],[role=alertdialog]')].some(n=>n.getClientRects().length)) return true
    const re=new RegExp(notice,"i")
    if([...document.querySelectorAll('mat-snack-bar-container,simple-snack-bar,.mat-mdc-snack-bar-label')].some(n=>n.getClientRects().length && re.test(n.innerText||""))) return true
    const hit=[...document.querySelectorAll(".conversation-container")].reverse().find(el=>
      el.id && !known.includes(el.id) && !!el.querySelector("user-query .query-text-line, user-query .query-bullet-item, user-query .query-numbered-item"))
    return location.pathname.startsWith("__BASE_PATH__/") && !!hit
  },{known,notice:TASK_LIMIT_NOTICE.source},{timeout:45000})
  // The notice may also accompany a message that did get its turn. Then the reply decides.
  if(await taskLimitNotice(true)){
    if(await refusedUnsent({message:TASK_LIMIT_ERROR},known)) throw Error(TASK_LIMIT_ERROR)
    await pause(300)
  }
  await checkDialog()
}
async function inspectAttachments(){
  const raw=await p.evaluate(()=>{
    const root=document.querySelector('input-area-v2, .input-area-container, .input-area') || document
    const chips=[...root.querySelectorAll('uploader-file-preview, file-preview, [data-test-id*="file-preview"], .file-preview-chip')]
      .filter(n=>n.getClientRects().length && !n.parentElement?.closest('uploader-file-preview, file-preview'))
    const alerts=[...document.querySelectorAll('[role=alert], .mat-mdc-snack-bar-label, simple-snack-bar, mat-snack-bar-container, .error-message, .cdk-overlay-container [role=status]')]
      .filter(n=>n.getClientRects().length).map(n=>(n.innerText || "").trim()).filter(Boolean)
    const busy=!!root.querySelector('uploader-file-preview mat-progress-spinner, uploader-file-preview mat-progress-bar, file-preview mat-progress-spinner, .upload-progress, [aria-label*="正在上传"], [aria-label*="Uploading"]')
    return {chipCount:chips.length,alerts,busy}
  })
  return raw && typeof raw==="object" && "chipCount" in raw ? raw : {chipCount:0,alerts:[],busy:false}
}
async function clearAttachments(expectedMax=0){
  if(handle?.openedBy==="unknown") return false
  try {
    if(expectedMax>0){
      const cur=await inspectAttachments()
      if(cur.chipCount>expectedMax){
        await appendEvent("attach_rollback_skipped_extra_chip",{chipCount:cur.chipCount,expectedMax})
        return false
      }
    }
    await p.evaluate(()=>{
      const root=document.querySelector('input-area-v2, .input-area-container, .input-area') || document
      const btns=[...root.querySelectorAll('uploader-file-preview button, file-preview button, [data-test-id*="file-preview"] button, [aria-label*="移除"], [aria-label*="Remove"]')]
      for(const b of btns){ if(b.getClientRects().length) b.click() }
    })
    await pause(300)
    const rem=await inspectAttachments()
    if(rem.chipCount>0){
      await appendEvent("attach_rollback_failed",{chipCount:rem.chipCount})
      return false
    }
    return true
  } catch {
    await appendEvent("attach_rollback_failed",{reason:"exception"})
    return false
  }
}
async function attachFiles(files,onStart){
  const pre=await inspectAttachments()
  check(pre.chipCount===0,"Existing attachment")
  const zipInputSel=await p.evaluate(()=>{
    if(document.querySelector('images-files-uploader input[type=file][accept*=".zip"]')) return 'images-files-uploader input[type=file][accept*=".zip"]'
    if(document.querySelector('input[type=file][accept*=".zip"]')) return 'input[type=file][accept*=".zip"]'
    return ""
  })
  if(zipInputSel){
    await onStart?.()
    await p.setInputFiles(zipInputSel+' >> nth=0',files)
  }else{
    const btnOk=await p.evaluate(()=>{
      const cands=[...document.querySelectorAll('button[aria-label*="上传"], button[aria-label*="添加"], button[aria-label*="打开上传"], button[aria-label*="Upload"], button[aria-label*="Add file"], button[data-test-id*="upload"], uploader button')].filter(b=>b.getClientRects().length)
      if(!cands.length) return false
      cands[0].setAttribute("data-gemini-ego-upload-btn","1")
      return true
    })
    check(btnOk,"No upload button found")
    try {
      await p.click('[data-gemini-ego-upload-btn="1"]')
      await pause(400)
      const menuInputSel=await p.evaluate(()=>document.querySelector('input[type=file][accept*=".zip"]')?'input[type=file][accept*=".zip"]':"")
      if(menuInputSel){
        await onStart?.()
        await p.setInputFiles(menuInputSel+' >> nth=0',files)
        await closeMenus()
      }else{
        const itemOk=await p.evaluate(()=>{
          const item=document.querySelector('button[data-test-id="local-images-files-uploader-button"]') ||
            [...document.querySelectorAll('[role=menuitem], .mat-mdc-menu-item, button')].find(n=>n.getClientRects().length && /上传文件|Upload files/i.test((n.innerText||"")+" "+(n.ariaLabel||"")))
          if(!item) return false
          item.setAttribute("data-gemini-ego-upload-item","1")
          return true
        })
        check(itemOk,"No upload menu item found")
        const chooserPromise=p.waitForFileChooser({timeout:10000})
        await p.click('[data-gemini-ego-upload-item="1"]')
        const chooser=await chooserPromise
        await onStart?.()
        const setRes=await chooser.setFiles(files)
        if(setRes?.dialog){
          await p.dismissDialog?.().catch(()=>{})
          throw Error("Attachment upload triggered dialog")
        }
        await closeMenus()
      }
    } finally {
      await p.evaluate(()=>{
        document.querySelector('[data-gemini-ego-upload-btn="1"]')?.removeAttribute("data-gemini-ego-upload-btn")
        document.querySelector('[data-gemini-ego-upload-item="1"]')?.removeAttribute("data-gemini-ego-upload-item")
      }).catch(()=>{})
    }
  }
  const rejectRe=/不支持|unsupported|cannot|couldn't|失败|无法|not supported|too large|超出|过大/i
  for(let i=0;i<40;i++){
    await pause(500)
    await checkDialog()
    const att=await inspectAttachments()
    if(att.alerts.some(a=>rejectRe.test(a))){
      throw Error("Attachment rejected: "+att.alerts.find(a=>rejectRe.test(a)).slice(0,120))
    }
    if(att.chipCount===files.length && !att.busy){
      await appendEvent("attach_ok",{attachCount:att.chipCount})
      return att
    }
    if(att.chipCount>files.length) throw Error("Unexpected attachment count")
  }
  throw Error("Attachment chip not ready")
}
// After the click, only call it unsent with all three proofs: Gemini shows the quota
// notice, no new turn exists, and our full text is still in the editor. The last two must
// hold again 3 seconds later, because the page needs a moment to process a real send.
async function refusedUnsent(error,prevIds){
  try {
    if(error.message!==TASK_LIMIT_ERROR && !await taskLimitNotice()) return false
    for(let i=0;i<2;i++){
      if(i) await pause(3000)
      const now=await state(null)
      if(now.busy || !now.turns.every(t=>(t.containerIds||[t.turn]).every(id=>prevIds.includes(id))) ||
        !matchesMessage(now.draft,now.draftLines,args.message)) return false
    }
    return true
  } catch { return false }
}
async function lateReceipt(prevIds){
  for(let i=0;i<30;i++){
    await pause(3000)
    try {
      const now=await state(null)
      const last=now.turns.at(-1)
      if(now.id && last?.turn && !prevIds.includes(last.turn) && matchesMessage(last.prompt,last.promptLines,args.message)){
        await appendEvent("late_receipt",{url:now.url,waitedMs:45000+(i+1)*3000})
        return true
      }
    } catch(e) { if(isHungError(e)) return false }
  }
  return false
}
async function returnToNewChat(){
  if(handle?.openedBy==="unknown") return false
  try {
    const info=await p.evaluate(()=>{
      const sel='a[href="__BASE_PATH__"], a[href^="__BASE_PATH__?"], button[aria-label*="发起新对话"], button[aria-label*="New chat"], a[aria-label*="发起新对话"], a[aria-label*="New chat"]'
      const link=document.querySelector(sel)
      if(link) link.setAttribute("data-gemini-ego-newchat","1")
      return {hasLink:!!link,hasShell:!!document.querySelector('.ql-editor[role=textbox]')}
    })
    if(!info?.hasLink && !info?.hasShell) return false
    try {
      if(info.hasLink) await Promise.race([p.click('[data-gemini-ego-newchat="1"]'),new Promise((_,rej)=>setTimeout(()=>rej(Error("click timeout")),5000))])
      else await Promise.race([p.goto(base,{waitUntil:"domcontentloaded"}),new Promise((_,rej)=>setTimeout(()=>rej(Error("goto timeout")),5000))])
      await p.waitForFunction(()=>location.pathname==="__BASE_PATH__" && !document.querySelector('.conversation-container') && !!document.querySelector('.ql-editor[role=textbox]'),undefined,{timeout:5000})
      return true
    } finally {
      await p.evaluate(()=>document.querySelector('[data-gemini-ego-newchat="1"]')?.removeAttribute("data-gemini-ego-newchat")).catch(()=>{})
    }
  } catch { return false }
}
async function waitOverlaysClear(timeout=5000){
  await p.waitForFunction(()=>!!document.querySelector('mat-dialog-container,[role=dialog],[role=alertdialog]') ||
    ![...document.querySelectorAll('[role=menu],.cdk-overlay-backdrop')]
    .some(n=>n.getClientRects().length && getComputedStyle(n).pointerEvents!=="none"),undefined,{timeout})
}
async function closeMenus(){
  for(let i=0;i<2;i++){
    const open=await p.evaluate(()=>[...document.querySelectorAll('[role=menu],.cdk-overlay-backdrop')]
      .some(n=>n.getClientRects().length && getComputedStyle(n).pointerEvents!=="none"))
    if(!open) return
    if(typeof p.keyboard?.press==="function"){
      await p.keyboard.press("Escape")
      await pause(150)
    }else break
  }
  await waitOverlaysClear(5000)
}
async function send(s) {
  if(!args.id && !s.id && s.draft.trim()){
    if(handle?.openedBy==="unknown"){
      throw Error("No idle Gemini tab")
    }
    const av=await availability()
    const tkey=`${handle?.spaceId??"new"}:${handle?.label??"p1"}`
    const info=await av.trackDraft(tkey,s.draft)
    if(info.stale){
      const stashed=await stashDraft(s.draft,info.isAgent?"known_agent_draft":"stale_new_chat_draft",{url:s.url})
      if(!stashed) throw Error("No idle Gemini tab")
      if(!await clearEditor(p,normalize(s.draft))) throw Error("No idle Gemini tab")
      await av.clearDraftTrack(tkey,info.isAgent)
      s=await state(s.id)
    } else {
      await av.record("not_idle",handle?.spaceId??null,{matched:1,blocked:{draft:1},eligible:1})
      await appendEvent("acquire_blocked",{reason:"new_chat_draft",draftLen:s.draft.length})
      throw Error("No idle Gemini tab")
    }
  }
  check((["completed","ready"].includes(s.status) || s.rateLimited || s.fetchFailed) && !s.draft.trim(),"Busy, unresolved or existing draft")
  await checkDialog()
  for(let modeTry=0;modeTry<2;modeTry++){
    try {
      if(__TASK_MODE__ && !s.task) {
        check(!s.id,"Existing conversation is not in task mode")
        await p.click('loc=role:button[name="任务"]')
        await checkDialog()
        await p.waitForFunction(()=>!!document.querySelector('.ql-editor[role=textbox]') &&
          (!!document.querySelector('chat-window.is-remy-mode') ||
           document.querySelector('.gem-segmented-button-action[aria-pressed=true]')?.innerText.trim()==="任务"),
          undefined,{timeout:15000})
        await p.snapshot()
      }
      if("__MODEL__" && (await state(s.id)).model!=="__MODEL__") {
        await p.click('[data-test-id=bard-mode-menu-button]')
        await p.snapshot()
        await p.click('loc=role:menuitemradio[name*="__MODEL__"]')
        await p.waitForFunction(()=>document.querySelector('[data-test-id=bard-mode-menu-button]')?.innerText.trim()==="__MODEL__")
      }
      break
    } catch(modeErr) {
      if(modeTry===0 && !s.id && !submitting && (isHungError(modeErr) || isStaleControlError(modeErr))){
        await reloadTab(p,base,"stale_controls_reload",{error:modeErr.message})
        const reloaded=await state(s.id)
        if(reloaded.draft.trim()){
          const stashed=await stashDraft(reloaded.draft,"stale_controls_restored_draft",{url:reloaded.url})
          if(!stashed) throw Error("No idle Gemini tab")
          if(!await clearEditor(p,normalize(reloaded.draft))) throw Error("No idle Gemini tab")
        }
        s=await state(s.id)
        check(["completed","ready"].includes(s.status) && !s.draft.trim(),"Busy, unresolved or existing draft")
        await checkDialog()
        continue
      }
      throw modeErr
    }
  }
  await checkDialog()
  await waitOverlaysClear(5000)
  await checkDialog()
  const guard=async()=>{
    const now=await state(s.id)
    check((!__TASK_MODE__ || now.task) && (!"__MODEL__" || now.model==="__MODEL__") && !now.busy && now.turns.at(-1)?.turn===s.turns.at(-1)?.turn,"Mode or conversation changed")
    return now
  }
  check(!(await guard()).draft.trim(),"Existing draft")
  const attachList=Array.isArray(args.attachments)?args.attachments:[]
  check((await inspectAttachments()).chipCount===0,"Existing attachment")
  const prevIds=s.turns.flatMap(t=>t.containerIds||(t.turn?[t.turn]:[]))
  let selfPasted=false,selfAttached=false
  const avSend=await availability()
  const started=Date.now()
  try {
    if(attachList.length){
      await attachFiles(attachList,()=>{selfAttached=true})
    }
    await p.snapshot()
    await focusEditor(guard)
    await pasteMessage(guard,async()=>{selfPasted=true;await avSend.noteSelfPaste(args.message)})
    const typedMs=Date.now()-started
    const button='button[aria-label="发送"]:not([disabled]),button[aria-label="Send message"]:not([disabled])'
    await checkDialog()
    try { await p.waitForSelector(button,{timeout:8000}) }
    catch(error){ await checkDialog(); throw error }
    await p.snapshot()
    await approach(button,"定位发送按钮")
    await checkDialog()
    const afterPaste=await guard()
    check(matchesMessage(afterPaste.draft,afterPaste.draftLines,args.message),"Draft differs, not sent")
    const attCheck=await inspectAttachments()
    const attRejectRe=/不支持|unsupported|cannot|couldn't|失败|无法|not supported|too large|超出|过大/i
    check(
      attCheck.chipCount===attachList.length && !attCheck.busy && (!attachList.length || !attCheck.alerts.some(a=>attRejectRe.test(a))),
      attachList.length?"Attachment changed before send":"Existing attachment"
    )
    check(await p.evaluate(sel=>{
      const button=document.querySelector(sel)
      if(!button) return false
      const b=button.getBoundingClientRect()
      return button.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))
    },button),"Send button is obstructed")
    // A notice left from an earlier refusal must not be taken for the answer to this click.
    if(await taskLimitNotice(true)) throw Error(TASK_LIMIT_ERROR)
    await checkPageGate(p,handle?.label||"")
    submitting=true
    try { await p.click(button) }
    catch(error){await checkDialog();throw error}
    try { await awaitReceipt(prevIds) }
    catch(error){
      // Seen in production: the chat opened only after the 45 seconds. Look on before giving up,
      // because an unclear send stops the whole queue. The checks below still decide.
      if(!/timed out/i.test(error.message) || !await lateReceipt(prevIds)) throw error
    }
    const sent=await state(s.id||null)
    const lastTurn=sent.turns.at(-1)
    check(sent.id && lastTurn?.turn && !prevIds.includes(lastTurn.turn) && matchesMessage(lastTurn.prompt,lastTurn.promptLines,args.message),"Submission uncertain, check history before retry")
    await avSend.clearDraftTrack(`${handle?.spaceId??"new"}:${handle?.label??"p1"}`,true)
    out({status:"sent",id:sent.id,turn:lastTurn.turn,url:sent.url,typedMs,...(attachList.length?{attachCount:attachList.length}:{})})
    return sent
  } catch(error) {
    if(submitting && await refusedUnsent(error,prevIds)){
      submitting=false
      error=Error(TASK_LIMIT_ERROR)
    }
    if(!submitting && error.message!=="Gemini task consent required" && error.message!=="Google verification required"){
      if(selfPasted){
        await clearSelfDraft("self_paste_rollback:"+error.message)
        await avSend.clearDraftTrack(`${handle?.spaceId??"new"}:${handle?.label??"p1"}`,true)
      }
      if(selfAttached) await clearAttachments(attachList.length)
    }
    throw error
  }
}
// Strictly fail-closed closed-grammar validator for Gemini Remy sandbox packaging commands.
// Only approves simple workspace file/archive command chains (no pipes, redirects, variables,
// subshell substitution, or arbitrary code execution) confined to /working_dir/c_<cid>.
function validateSafeSandboxCard(cardText,cmdText,cid){
  const full=String(cardText||"").trim()
  const cmd=String(cmdText||"").trim()
  if(!full || !cmd || !cid || !/^[a-zA-Z0-9_-]+$/.test(cid)) return {ok:false,reason:"empty_card_or_cmd"}
  if(cmd.length>4000) return {ok:false,reason:"cmd_too_long"}
  if(!/(?:^|\n)\s*(?:运行命令|Run command|Execute command)(?=\s|$)/i.test(full)) return {ok:false,reason:"not_run_command"}
  const cwdM=full.match(/(?:^|\n)\s*(?:Cwd|Working directory)\s*:\s*(\/working_dir\/c_([a-zA-Z0-9_-]+)(?:\/[a-zA-Z0-9_.-]+)*)\s*(?:\n|$)/i)
  if(!cwdM || cwdM[2]!==cid || /(?:^|\/)\.\.(?:\/|$)/.test(cwdM[1])) return {ok:false,reason:"cwd_mismatch"}
  for(const m of full.matchAll(/\/working_dir\/c_([a-zA-Z0-9_-]+)/g)){
    if(m[1]!==cid) return {ok:false,reason:"cross_cid_path"}
  }
  if(/(?:^|\n)\s*(?:\.\.\.|…)\s*(?:\n|$)/.test(cmd) || /(?:展开文字|显示更多|查看全部|Show more|See more)/i.test(full))
    return {ok:false,reason:"truncated_card"}
  // Closed shell syntax: forbid pipes, redirects, variable/command expansion, backgrounding, quotes/escapes, semicolons, globs.
  if(/[|`$<>\\'";*?~!]/.test(cmd) || /(?<!&)&(?!&)/.test(cmd) || /&&&/.test(cmd) || /\r|\n/.test(cmd))
    return {ok:false,reason:"disallowed_shell_syntax"}
  const ownPrefix=`/working_dir/c_${cid}`
  const allowedFlags={
    cd:new Set([]),
    mkdir:new Set(["-p"]),
    rm:new Set(["-f"]),
    zip:new Set(["-j","-r","-q","-0","-1","-9","-X","-v"]),
    unzip:new Set(["-l","-t","-q"]),
    ls:new Set(["-l","-a","-la","-lh","-1"]),
    find:new Set(["-maxdepth","-type","-name"]),
    wc:new Set(["-l","-c","-w"]),
    sha256sum:new Set([]),
    md5sum:new Set([]),
    stat:new Set([]),
    file:new Set([]),
    du:new Set(["-h","-s","-sh"]),
    pwd:new Set([])
  }
  const safeToken=/^[a-zA-Z0-9_./:=,@+-]+$/
  const safePath=tok=>{
    if(tok.includes("..")) return false
    if(tok.startsWith("/")) return tok===ownPrefix || tok.startsWith(ownPrefix+"/")
    return true
  }
  const normAbs=p=>p.replace(/\/+/g,"/").replace(/\/$/,"")
  // Allow simple "(cmd1 && cmd2) && cmd3" subshell grouping with balanced parentheses only.
  let depth=0
  for(const ch of cmd){
    if(ch==="(") depth++
    else if(ch===")"){ depth--; if(depth<0) return {ok:false,reason:"unbalanced_parens"} }
  }
  if(depth!==0) return {ok:false,reason:"unbalanced_parens"}
  const flat=cmd.replace(/[()]/g," ").trim()
  const segments=flat.split(/\s*&&\s*/).map(s=>s.trim()).filter(Boolean)
  if(!segments.length || segments.length>12) return {ok:false,reason:"invalid_segment_count"}
  let hasZipCreation=false
  const createdAbsAt=new Map()
  const rmChecks=[]
  for(let idx=0;idx<segments.length;idx++){
    const toks=segments[idx].split(/\s+/).filter(Boolean)
    if(!toks.length) return {ok:false,reason:"empty_segment"}
    const bin=toks[0]
    const flags=allowedFlags[bin]
    if(!flags) return {ok:false,reason:"disallowed_binary"}
    const argsList=toks.slice(1)
    for(const t of argsList){
      if(!safeToken.test(t)) return {ok:false,reason:"unsafe_token"}
      if(t.startsWith("-")){
        if(!flags.has(t)) return {ok:false,reason:"disallowed_flag"}
      } else {
        if(!safePath(t)) return {ok:false,reason:"path_outside_sandbox"}
      }
    }
    const posArgs=argsList.filter(t=>!t.startsWith("-"))
    if(bin==="cd" && posArgs.length!==1) return {ok:false,reason:"invalid_cd_target"}
    if(bin==="unzip" && !argsList.some(t=>t==="-l" || t==="-t")) return {ok:false,reason:"unzip_must_be_readonly"}
    if(bin==="rm"){
      if(!posArgs.length || !posArgs.every(t=>t.startsWith(ownPrefix+"/") && /\.zip$/i.test(t))) return {ok:false,reason:"unsafe_rm_target"}
      for(const t of posArgs) rmChecks.push({path:normAbs(t),idx})
    }
    if(bin==="zip"){
      if(posArgs.length<2 || !/\.zip$/i.test(posArgs[0])) return {ok:false,reason:"invalid_zip_args"}
      hasZipCreation=true
      if(posArgs[0].startsWith(ownPrefix+"/")) createdAbsAt.set(normAbs(posArgs[0]),idx)
    }
  }
  if(!hasZipCreation) return {ok:false,reason:"no_archive_creation"}
  for(const r of rmChecks){
    const zipIdx=createdAbsAt.get(r.path)
    if(zipIdx===undefined || zipIdx<=r.idx) return {ok:false,reason:"rm_target_not_recreated_after"}
  }
  return {ok:true,cwd:cwdM[1]}
}
async function tryAutoApproveSafe(s,turn){
  if(args.action!=="wait" || !args.autoApproveSafe) return null
  if(s.status!=="needs_input" || !s.id || (args.id && s.id!==args.id)) return null
  const last=s.turns.at(-1)
  if(!last || last.turn!==turn || !last.activeConfCard) return null
  await dismissWellbeingDialog()
  const cids=last.containerIds || (turn?[turn]:[])
  const inspectCard=()=>p.evaluate(ids=>{
    const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
    const isConfAction=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
    const isApprove=b=>isVisible(b) && !b.disabled && /^(?:允许|Allow)$/i.test((b.innerText || "").trim())
    const isExpand=b=>isVisible(b) && !b.disabled && /^(?:展开文字|展开|显示更多|查看全部|Show more|Expand|See more)$/i.test((b.innerText || "").trim())
    if(document.querySelector('iframe[title="reCAPTCHA"]') || [...document.querySelectorAll('mat-dialog-container,[role=dialog],[role=alertdialog]')].some(n=>n.getClientRects().length))
      return {ok:false,reason:"modal_or_captcha"}
    const roots=ids.length ? [...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)) : [...document.querySelectorAll('.conversation-container')].slice(-1)
    const active=[]
    for(const r of roots){
      const resp=r.querySelector('model-response')
      if(!resp) continue
      for(const c of resp.querySelectorAll('remy-confirmation-card-v2')){
        if([...c.querySelectorAll('button')].some(b=>isConfAction(b) && !b.disabled)) active.push(c)
      }
    }
    if(active.length!==1) return {ok:false,reason:active.length===0?"no_active_card":"multiple_active_cards"}
    const card=active[0]
    const expBtns=[...card.querySelectorAll('button')].filter(isExpand)
    if(expBtns.length){
      expBtns[0].click()
      return {ok:true,expanded:true}
    }
    const okBtns=[...card.querySelectorAll('button')].filter(isApprove)
    if(okBtns.length!==1) return {ok:false,reason:"ambiguous_approve_button"}
    const cardText=(card.innerText || "").trim()
    const stripped=cardText
      .split("\n")
      .map(l=>l.trim())
      .filter(l=>l &&
        !/^(?:运行命令|Run command|Execute command|不允许|允许|Allow|Don['’]t allow|Deny|Reject|正在等待你输入)$/i.test(l) &&
        !/^(?:Cwd|Working directory)\s*:\s*\/working_dir\/c_[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_.-]+)*$/i.test(l) &&
        !/^This action has been flagged as potentially unsafe\.?$/i.test(l) &&
        !/^请审核你认为可能敏感的操作和信息[。.]?(?:\s*了解相关风险)?$/.test(l)
      )
      .join("\n")
    const codeBlocks=[...card.querySelectorAll('pre,code')].map(n=>(n.innerText || "").trim()).filter(Boolean)
    // Fail closed if code blocks do not account for the entire non-chrome command text.
    if(codeBlocks.length && codeBlocks.join("\n")!==stripped) return {ok:false,reason:"unaccounted_card_text"}
    const cmdText=stripped
    return {ok:true,expanded:false,cardText,cmdText}
  },cids)
  let info=await inspectCard()
  if(!info || !info.ok) return null
  if(info.expanded){
    await pause(350)
    info=await inspectCard()
    if(!info || !info.ok || info.expanded) return null
  }
  const cardHash=(await hashText(info.cardText)).slice(0,16)
  if(Array.isArray(args.approvedCardHashes) && args.approvedCardHashes.includes(cardHash)){
    await appendEvent("remy_confirm_rejected",{turn,cardHash,reason:"duplicate_card_hash"})
    return null
  }
  const verdict=validateSafeSandboxCard(info.cardText,info.cmdText,s.id)
  if(!verdict.ok){
    await appendEvent("remy_confirm_rejected",{turn,cardHash,reason:verdict.reason,cmdLen:info.cmdText.length})
    return null
  }
  // Kernel-atomic (O_CREAT|O_EXCL "wx") pre-click reservation per (job, cardHash) and slot 0..maxApprovals-1:
  // zero read-modify-write races across concurrent workers and durable even against post-click SIGKILL.
  const maxApprovals=Math.max(1,Number(args.autoApproveMax||3))
  const safeKey=String(args.job || s.id).replace(/[^a-zA-Z0-9_-]/g,"_").slice(0,80)
  {
    const fs=await import("node:fs/promises")
    const dir=(await stateDir())+"/approvals"
    await fs.mkdir(dir,{recursive:true,mode:0o700})
    const claimExclusive=async(filePath,body)=>{
      let fh=null
      try {
        fh=await fs.open(filePath,"wx",0o600)
        await fh.writeFile(body,"utf8")
        await fh.sync()
        return true
      } catch(e) {
        if(e?.code==="EEXIST") return false
        throw e
      } finally { if(fh) await fh.close() }
    }
    const hashFile=`${dir}/${safeKey}-h-${cardHash}.lock`
    const payload=JSON.stringify({job:args.job||null,cid:s.id,turn,cardHash,at:Date.now()})
    if(!await claimExclusive(hashFile,payload)){
      await appendEvent("remy_confirm_rejected",{turn,cardHash,reason:"ledger_duplicate_hash"})
      return null
    }
    let slotClaimed=false
    for(let slot=0;slot<maxApprovals;slot++){
      if(await claimExclusive(`${dir}/${safeKey}-s-${slot}.lock`,payload)){ slotClaimed=true; break }
    }
    if(!slotClaimed){
      await fs.unlink(hashFile).catch(()=>{})
      await appendEvent("remy_confirm_rejected",{turn,cardHash,reason:"ledger_cap_reached"})
      return null
    }
  }
  const clicked=await p.evaluate(({ids,expectedText,expectedPath})=>{
    if(location.pathname!==expectedPath) return {ok:false,reason:"path_changed"}
    if(document.querySelector('iframe[title="reCAPTCHA"]') || [...document.querySelectorAll('mat-dialog-container,[role=dialog],[role=alertdialog]')].some(n=>n.getClientRects().length))
      return {ok:false,reason:"modal_or_captcha"}
    const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
    const isConfAction=b=>isVisible(b) && /^(?:允许|不允许|Allow|Don['’]t allow|Deny|Reject)$/i.test((b.innerText || "").trim())
    const isApprove=b=>isVisible(b) && !b.disabled && /^(?:允许|Allow)$/i.test((b.innerText || "").trim())
    const roots=ids.length ? [...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)) : [...document.querySelectorAll('.conversation-container')].slice(-1)
    const active=[]
    for(const r of roots){
      const resp=r.querySelector('model-response')
      if(!resp) continue
      for(const c of resp.querySelectorAll('remy-confirmation-card-v2')){
        if([...c.querySelectorAll('button')].some(b=>isConfAction(b) && !b.disabled)) active.push(c)
      }
    }
    if(active.length!==1) return {ok:false,reason:"card_changed"}
    const card=active[0]
    if((card.innerText || "").trim()!==expectedText) return {ok:false,reason:"card_text_changed"}
    const okBtns=[...card.querySelectorAll('button')].filter(isApprove)
    if(okBtns.length!==1) return {ok:false,reason:"button_changed"}
    okBtns[0].click()
    return {ok:true}
  },{ids:cids,expectedText:info.cardText,expectedPath:new URL(s.url).pathname})
  if(!clicked || !clicked.ok){
    await appendEvent("remy_confirm_rejected",{turn,cardHash,reason:clicked?.reason||"click_aborted"})
    return null
  }
  // Immediately stream durable approval proof to parent scheduler before post-click waiting.
  console.log("APPROVED "+JSON.stringify({id:s.id,previousTurn:turn,cardHash}))
  await appendEvent("remy_confirm_approved",{turn,cardHash,cwd:verdict.cwd,cmdLen:info.cmdText.length})
  let cur=s
  for(let i=0;i<12;i++){
    await pause(1000)
    await checkPageGate(p,handle?.label||"")
    cur=await state(s.id)
    const latest=cur.turns.at(-1)
    const prev=cur.turns.length>=2 ? cur.turns.at(-2) : null
    if(latest && prev && prev.turn===turn && prev.resolvedConfCard && latest.turn!==turn && /^(?:允许|Allow)$/i.test(String(latest.prompt||"").trim())){
      return {id:cur.id,url:cur.url,status:"generating",mode:cur.task?"任务":"对话",model:cur.model,turn:latest.turn,
        approved:true,adoptedTurn:true,previousTurn:turn,cardHash}
    }
    if(latest && latest.turn===turn && !latest.activeConfCard && (latest.resolvedConfCard || cur.status==="generating")){
      if(i>=3) break
    }
  }
  const latest=cur.turns.at(-1)
  if(latest && latest.turn===turn && !latest.activeConfCard){
    return {id:cur.id,url:cur.url,status:"generating",mode:cur.task?"任务":"对话",model:cur.model,turn,
      approved:true,awaitingApproveTurn:true,previousTurn:turn,cardHash}
  }
  return null
}
async function run(){
  if(["list","all"].includes(args.action)){
    const chats=await list()
    const original=args.action==="all" ? await state(null) : null
    if(args.action==="all") for(const chat of chats){
      try { Object.assign(chat,report(await open(chat.id))) }
      catch(e){chat.status="unknown";chat.error=e.message;if(e.gate || /control|ownership|verified|verification|consent/i.test(e.message)) throw e}
    }
    if(args.action==="all" && original.status==="completed" && chats.some(c=>c.id===original.id)) await open(original.id)
    return {scope:"loaded_sidebar",chats}
  }
  if(args.action==="reconcile"){
    // The page of an unclear new-chat send, still held by us. It showed no chat before the click,
    // so a chat with our text that the queue does not know can only come from that click.
    for(const end=Date.now()+args.wait*1000;;){
      let s
      try {
        await checkPageGate(p,handle?.label||"")
        s=await state(null)
      }
      catch(e) {
        if(e.gate) throw e
        if(isHungError(e) || Date.now()>=end) throw e      // Otherwise the page is just changing.
        await pause(3000)
        continue
      }
      const last=s.turns.at(-1)
      if(s.id && last?.turn && !(args.activeChats||[]).includes(s.id) && matchesMessage(last.prompt,last.promptLines,args.message))
        return {id:s.id,turn:last.turn,url:s.url,status:"sent",matched:true}
      if(Date.now()>=end) return {id:s.id,url:s.url,status:"unclear",draft:!!s.draft.trim()}
      await pause(3000)
    }
  }
  let s
  if(args.reuse && existing){
    await checkPageGate(p,handle?.label||"")
    s=await state(args.id)
  } else {
    s=await open(args.id)
  }
  if(args.action==="send") s=await send(s)
  const turn=args.turn||s.turns.at(-1)?.turn
  if(args.action==="wait" && args.adoptApprovedTurn && turn && s.turns.at(-1)?.turn!==turn){
    const latest=s.turns.at(-1)
    const prev=s.turns.length>=2 ? s.turns.at(-2) : null
    if(latest && prev && prev.turn===turn && prev.resolvedConfCard && /^(?:允许|Allow)$/i.test(String(latest.prompt||"").trim())){
      return {id:s.id,url:s.url,status:"generating",mode:s.task?"任务":"对话",model:s.model,turn:latest.turn,
        adoptedTurn:true,previousTurn:turn}
    }
  }
  const end=Date.now()+args.wait*1000
  while(true){
    check(!turn || s.turns.at(-1)?.turn===turn,"Latest turn changed, use read")
    if(!args.wait || ["completed","error","needs_input"].includes(s.status) || Date.now()>=end) break
    await pause(1500)
    await checkPageGate(p,handle?.label||"")
    s=await state(s.id)
  }
  if(args.action==="wait" && args.autoApproveSafe && s.status==="needs_input"){
    const approvedRes=await tryAutoApproveSafe(s,turn)
    if(approvedRes) return approvedRes
  }
  // The page fills in piece by piece after a switch: the opening statement first, the agents
  // and the final answer seconds later. Do not call it running on that first piece alone.
  for(let i=0;i<10 && s.awaitingFinal && !["send","all"].includes(args.action);i++){
    await pause(1000)
    await checkPageGate(p,handle?.label||"")
    s=await state(s.id)
  }
  if(args.action==="read"){await expand(false);await checkPageGate(p,handle?.label||"");s=await state(s.id)}
  if(args.action==="wait" && s.status==="completed"){
    // The page fills in piece by piece after a switch. Believe "completed" only if it holds.
    await pause(1500)
    await checkPageGate(p,handle?.label||"")
    s=await state(s.id)
  }
  for(let i=0;i<20 && s.status==="completed" && s.turns.at(-1)?.filePending && args.action!=="all";i++){
    await pause(1000)
    await checkPageGate(p,handle?.label||"")
    s=await state(s.id)
  }
  for(let i=0;i<10 && s.fetchFailed && args.action!=="all";i++){
    await pause(1000)
    await checkPageGate(p,handle?.label||"")
    s=await state(s.id)
  }
  if(args.action!=="all") s=await ensureJsonCodeView(s,turn)
  const canDownloadTarget=(st)=>{
    const dlMatch=turn ? st.turns.find(t=>t.turn===turn) : st.turns.at(-1)
    if(!dlMatch || dlMatch.activeConfCard || dlMatch.resolvedConfCard || dlMatch.error) return null
    const isLatest=dlMatch===st.turns.at(-1)
    if(isLatest ? st.status!=="completed" : !dlMatch.done) return null
    return dlMatch
  }
  const boundaryKey=(m)=>!m?"":[
    (m.activeContainerIds||m.containerIds||(m.turn?[m.turn]:[])).join(","),
    m.resolvedCardCount||0,
    m.resolvedSig||""
  ].join("|")
  const verifyStateIdentity=()=>{
    if(args.id) check(s.id===args.id,"Unexpected conversation")
    if(turn) check(s.turns.at(-1)?.turn===turn,"Latest turn changed, use read")
  }
  const assertLiveDownload=async(strict=true)=>{
    const abort=async()=>{
      if(!strict) s=await state(s.id)
      const err=Error("Conversation not completed")
      err.downloadAbort=true
      if(!strict) err.downloadInvalidated=true
      throw err
    }
    s=await state(s.id)
    if(!canDownloadTarget(s)) await abort()
    try { verifyStateIdentity() }
    catch(e){ e.downloadAbort=true; throw e }
    return {state:s,abort}
  }
  let verifiedAtomic=false
  if(args.action==="download"){
    check(!!args.downloadDir,"Missing download directory")
    check(!!canDownloadTarget(s),"Conversation not completed")
    await assertLiveDownload(true)
    const startBoundary=boundaryKey(canDownloadTarget(s))
    const dlRep=await downloadArtifacts(s,turn,args.downloadDir,args.downloadName||"",()=>assertLiveDownload(true))
    await assertLiveDownload(true)
    check(boundaryKey(canDownloadTarget(s))===startBoundary,"Conversation not completed")
    s._downloadReport=dlRep
    verifiedAtomic=true
  } else if(args.downloadDir && s.status==="completed"){
    if(canDownloadTarget(s)?.artifacts?.length){
      try {
        await assertLiveDownload(false)
        const startBoundary=boundaryKey(canDownloadTarget(s))
        const dlRep=await downloadArtifacts(s,turn,args.downloadDir,args.downloadName||"",()=>assertLiveDownload(false))
        s=await state(s.id)
        verifyStateIdentity()
        const endMatch=canDownloadTarget(s)
        if(endMatch && boundaryKey(endMatch)===startBoundary) s._downloadReport=dlRep
        verifiedAtomic=true
      } catch(e) {
        if(!e?.downloadInvalidated) throw e
        s=await state(s.id)
        verifyStateIdentity()
        verifiedAtomic=true
      }
    }
  }
  // Repeat live identity & confirmation check atomically right before reporting (P0-11).
  if(!verifiedAtomic && args.action!=="all" && (args.id || s.id || turn)){
    s=await state(s.id)
    verifyStateIdentity()
  }
  if(args.action==="send" && !args.wait && args.attachments?.length && s.id) await returnToNewChat()
  return report(s,args.action==="read")
}
async function scanSidebar(){
  const spaces=(await listTaskSpaces()).filter(x=>x.profileId===profileId)
  const matches=x=>x.recentTabTitles?.some(t=>/Google Gemini|gemini\.google\.com/i.test(t))
  const managed=new Set(args.knownSpaces||[])
  const candidates=spaces.filter(x=>matches(x)||managed.has(x.name)||x.name?.startsWith("Gemini-")||x.id===args.preferred)
  const idle=candidates.filter(x=>x.ownership==="user")
  const {hung,markHung,recent,now}=await availability()
  const stats={candidates:candidates.length,eligible:idle.length}
  if(!idle.length){
    diagnostic={...stats,reason:"no_control"}
    return {status:"failed",error:"No idle Gemini tab",sidebarReady:false,diagnostic}
  }
  const rank=x=>(matches(x)?0:4)+(x.id===args.preferred?0:1)
  const entry=idle.filter(x=>!(recent[x.id]?.until>now))
    .sort((a,b)=>(recent[a.id]?.at||0)-(recent[b.id]?.at||0)||rank(a)-rank(b))[0]
    || [...idle].sort((a,b)=>(recent[a.id]?.at||0)-(recent[b.id]?.at||0)||rank(a)-rank(b))[0]
  if(!args.reuse){
    const fs=await import("node:fs/promises")
    await fs.writeFile((await stateDir())+"/held-space",JSON.stringify({space:entry.id,action:args.action,pid:args.clientPid,at:Date.now()/1000}),{mode:0o600})
  }
  console.log("CLAIMED "+JSON.stringify(entry.id))
  task=await claimTaskSpace(entry.id)
  handle={spaceId:entry.id}
  const allTabs=await task.tabs()
  const sorryTabCount=allTabs.filter(t=>SORRY_URL_RE.test(String(t.url||""))).length
  const tabNum=l=>{const m=/(\d+)$/.exec(String(l||""));return m?Number(m[1]):0}
  const tabs=allTabs.filter(t=>t.label && t.url.startsWith(base) &&
    /^__BASE_PATH_RE__(?:\/[a-zA-Z0-9_-]+)?$/.test(new URL(t.url).pathname))
    .filter(t=>!hung[`${entry.id}:${t.label}`])
    .sort((a,b)=>(a.openedBy==="unknown"?1:0)-(b.openedBy==="unknown"?1:0) || tabNum(b.label)-tabNum(a.label))
  if(!tabs.length && sorryTabCount>0){
    await safeHandOffAndGate("verification","Google verification required",{sorryTabCount})
  }
  const tracked=Array.isArray(args.trackedCids)?args.trackedCids:null
  let lastErr="No healthy Gemini tab for sidebar scan"
  let best=null
  for(const t of tabs){
    p=t.page
    const tkey=`${entry.id}:${t.label}`
    let raw
    try {
      const dest=new URL(await p.url())
      if(dest.pathname.startsWith("/sorry/")){
        await safeHandOffAndGate("verification","Google verification required",{url:dest.origin+dest.pathname,tab:t.label})
      }
      raw=await p.evaluate(trackedList=>{
        if(location.pathname.startsWith("/sorry/") || document.querySelector('iframe[title="reCAPTCHA"]')){
          return {gate:"verification"}
        }
        const consent=[...document.querySelectorAll('mat-dialog-container,[role=dialog],[role=alertdialog]')]
          .some(d=>{
            if(!d.getClientRects().length) return false
            const txt=String(d.innerText||"")
            const labels=[...d.querySelectorAll('button,[role=button]')].map(b=>(b.innerText||"").trim())
            return /将任务交给\s*Gemini/.test(txt) && labels.includes("继续")
          })
        if(consent) return {gate:"consent"}
        const account=document.querySelector('a[gem-open-account-menu]')?.innerText || ""
        const verified=!!account.trim() && __ACCOUNT_MATCH__.every(x=>account.includes(x))
        if(!verified){
          return {originOk:location.origin===new URL("__BASE_URL__").origin,verified:false}
        }
        const visible=el=>{
          if(!el || !el.getClientRects().length) return false
          const r=el.getBoundingClientRect()
          if(r.width<=0 || r.height<=0) return false
          if(typeof el.checkVisibility==="function"){
            return el.checkVisibility({opacityProperty:true,visibilityProperty:true})
          }
          const cs=getComputedStyle(el)
          return cs.visibility==="visible" && Number(cs.opacity||"1")>0
        }
        const sp=document.querySelector('[data-test-id="loading-content-spinner"]')
        const sidebarLoading=visible(sp)
        const nodes=[...document.querySelectorAll('gem-nav-list-item[data-test-id="conversation"]')]
        const idRe=/^[a-zA-Z0-9_-]+$/
        const trackedSet=Array.isArray(trackedList)?new Set(trackedList):null
        const items=Object.create(null)
        let visibleItems=0,hasAnyBadge=false,totalItems=0
        for(const n of nodes){
          totalItems++
          if(!visible(n)) continue
          visibleItems++
          const attrRaw=n.getAttribute("data-conversation-id")||""
          const attrCid=attrRaw.startsWith("c_")?attrRaw.slice(2):attrRaw
          const a=n.querySelector('a[href^="__BASE_PATH__/"]')
          let linkCid=""
          if(a){
            try {
              const u=new URL(a.href,location.origin)
              if(u.origin===location.origin && /^__BASE_PATH_RE__\/[a-zA-Z0-9_-]+$/.test(u.pathname)){
                linkCid=u.pathname.slice("__BASE_PATH__/".length)
              }
            } catch {}
          }
          if(attrCid && linkCid && attrCid!==linkCid) continue
          const cid=attrCid||linkCid
          if(!cid || !idRe.test(cid)) continue
          if(trackedSet && !trackedSet.has(cid)) continue
          const badge=n.querySelector("remy-goal-status-badge")
          let st="idle"
          if(badge){
            const visHit=sel=>[...badge.querySelectorAll(sel)].some(visible)
            const isRun=visHit('.badge-icon.in-progress, .badge-icon.spinning, mat-icon[fonticon="progress_activity"], mat-icon[data-mat-icon-name="progress_activity"], mat-progress-spinner, [role="progressbar"]')
            const isInput=visHit('.badge-icon.needs-input, mat-icon[fonticon="flag"], mat-icon[data-mat-icon-name="flag"]')
            const isUnread=visHit('.badge-icon.unread')
            const hasOther=visHit('.badge-icon, mat-icon')
            const hits=Number(isRun)+Number(isInput)+Number(isUnread)
            if(hits>0) hasAnyBadge=true
            if(hits>1) st="unknown"
            else if(isRun) st="running"
            else if(isInput) st="needs_input"
            else if(isUnread) st="unread"
            else if(hasOther) { st="unknown"; hasAnyBadge=true }
          }
          if(items[cid] && items[cid].state!==st) items[cid]={state:"unknown"}
          else items[cid]={state:st}
        }
        const path=location.pathname
        const rawActive=path.startsWith("__BASE_PATH__/")?path.slice("__BASE_PATH__/".length).split("/")[0]:""
        const activeCid=(idRe.test(rawActive) && (!trackedSet || trackedSet.has(rawActive)))?rawActive:""
        return {
          originOk:location.origin===new URL("__BASE_URL__").origin && path.startsWith("__BASE_PATH__"),
          verified:true,
          sidebarLoading,
          sidebarReady:totalItems>0 && visibleItems>0,
          totalItems,
          visibleItems,
          hasAnyBadge,
          activeCid,
          items
        }
      },tracked)
    } catch(e) {
      if(e.gate) throw e
      if(isHungError(e)){
        await markHung(tkey,true)
        lastErr=e.message
        continue
      }
      lastErr=e.message
      continue
    }
    if(raw?.gate==="verification"){
      await safeHandOffAndGate("verification","Google verification required",{tab:t.label})
    }
    if(raw?.gate==="consent"){
      await safeHandOffAndGate("consent","Gemini task consent required",{tab:t.label})
    }
    if(!raw?.originOk || !raw?.verified){
      lastErr="Gemini account not verified"
      continue
    }
    if(!raw.sidebarReady){
      lastErr="Sidebar not ready"
      continue
    }
    const matchedCount=Object.keys(raw.items||{}).length
    const cand={
      t,
      matchedCount,
      hasAnyBadge:!!raw.hasAnyBadge,
      agentOwned:t.openedBy!=="unknown",
      num:tabNum(t.label),
      result:{
        status:"ok",
        accountVerified:true,
        sidebarReady:true,
        sidebarLoading:!!raw.sidebarLoading,
        totalItems:raw.totalItems||0,
        visibleItems:raw.visibleItems||0,
        hasAnyBadge:!!raw.hasAnyBadge,
        activeCid:raw.activeCid||"",
        sorryTabCount,
        items:raw.items||{},
        diagnostic:{...stats,reason:"scanned",scannedTab:t.label}
      }
    }
    if(!best ||
      cand.matchedCount>best.matchedCount ||
      (cand.matchedCount===best.matchedCount && Number(cand.hasAnyBadge)>Number(best.hasAnyBadge)) ||
      (cand.matchedCount===best.matchedCount && cand.hasAnyBadge===best.hasAnyBadge && Number(cand.agentOwned)>Number(best.agentOwned)) ||
      (cand.matchedCount===best.matchedCount && cand.hasAnyBadge===best.hasAnyBadge && cand.agentOwned===best.agentOwned && cand.num>best.num)){
      best=cand
    }
    // Without trackedCids (or once a tab already covers every tracked conversation), return immediately.
    if(!tracked || tracked.length===0 || matchedCount>=tracked.length){
      break
    }
  }
  if(best){
    handle.label=best.t.label
    handle.openedBy=best.t.openedBy
    return best.result
  }
  diagnostic={...stats,reason:"no_healthy_tab",sorryTabCount}
  return {status:"failed",error:lastErr,sidebarReady:false,sorryTabCount,diagnostic}
}
let submitting=false
try {
  const diskGate=args.action==="diagnose"?null:await checkDiskGate()
  if(diskGate){
    const msg=diskGate==="verification"?"Google verification required":"Gemini task consent required"
    out({status:"failed",error:msg,gate:diskGate,preExistingGate:true,submitting:false})
  } else if(args.action==="scan_sidebar"){
    out(await scanSidebar())
  } else {
    await acquire()
    out(await run())
  }
} catch(e){
  if(!submitting && existing && !args.reuse && handle?.label && isHungError(e)){
    const av=await availability()
    await av.markHung(`${handle.spaceId}:${handle.label}`)
    if(handle.openedBy!=="unknown"){
      await av.record("hung",handle.spaceId,{matched:1,eligible:diagnostic?.eligible})
    }
  }
  out({status:"failed",error:e.message,submitting,...(e.gate?{gate:e.gate,handOffOk:!!e.handOffOk}:{}),...(e.message===TASK_LIMIT_ERROR?{rateLimited:true}:{}),diagnostic})}
