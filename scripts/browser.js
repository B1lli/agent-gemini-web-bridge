// __NAMES__ are filled in by scripts/gemini from the configuration. Callbacks run in the page
// and cannot see script constants, so the values are inserted as text.
const base = "__BASE_URL__"
const profileId = "__PROFILE_ID__"
const STALE_DRAFT_MS = 20000
const GHOST_TAB_MS = 30000
// Gemini answers an accepted message with exactly this sentence when its task quota is full.
// Anchored to the whole reply so that an answer merely discussing limits never matches.
// The English form is a guess; only the Chinese one has been observed.
const TASK_LIMIT_REPLY = /^(?:当前正在运行的任务过多\s*[（(]\s*上限\s*[：:]\s*\d+\s*个\s*[）)]\s*[。.]?\s*请等待部分任务完成后再启动新任务\s*[。.]?|(?:You have |There are )?too many (?:running |active )?tasks(?: running| currently running)?\s*\((?:limit|max(?:imum)?):?\s*\d+\)[^\n]{0,120})$/i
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
  const hung=Object.fromEntries(Object.entries(saved.hung||{}).filter(([,v])=>v>now-600000))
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
async function clearEditor(page){
  try {
    await page.evaluate(sel=>{
      const box=document.querySelector(sel)
      if(!box) return
      box.focus()
      const range=document.createRange()
      range.selectNodeContents(box)
      const selObj=getSelection()
      selObj.removeAllRanges()
      selObj.addRange(range)
      document.execCommand("delete")
      box.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"deleteContentBackward"}))
    },editor)
  } catch {}
  try {
    const rem=await page.evaluate(sel=>(document.querySelector(sel)?.innerText||"").trim(),editor)
    if(rem && typeof page.keyboard?.press==="function"){
      await page.click(editor)
      await page.keyboard.press("ControlOrMeta+a")
      await page.keyboard.press("Backspace")
    }
  } catch {}
}
const isHungError = err => /Page\.getFrameTree|renderer is probably hung/i.test(String(err?.message||err||""))
const isStaleControlError = err => /matched 0 elements|waitForFunction timed out|waitForSelector timed out|page\.click timed out/i.test(String(err?.message||err||""))
async function waitGeminiReady(targetPage,timeout=30000){
  const dest=new URL(await targetPage.url())
  if(dest.pathname.startsWith("/sorry/") || await targetPage.evaluate(()=>!!document.querySelector('iframe[title="reCAPTCHA"]'))){
    await appendEvent("risk_signal",{signal:"google_verification",url:dest.href})
    await task.handOff()
    throw Error("Google verification required")
  }
  await targetPage.waitForFunction(()=>__ACCOUNT_MATCH__.every(x=>(document.querySelector('a[gem-open-account-menu]')?.innerText||"").includes(x)) && !!document.querySelector('a[gem-open-account-menu]') && document.querySelector('.ql-editor[role=textbox]') && document.querySelector('[data-test-id=bard-mode-menu-button]'),undefined,{timeout})
}
async function reloadTab(targetPage,url,trigger,meta={}){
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
    const tabs=(await task.tabs()).filter(t=>t.label && t.url.startsWith(base) &&
      /^__BASE_PATH_RE__(?:\/[a-zA-Z0-9_-]+)?$/.test(new URL(t.url).pathname))
    const target=new URL(base).pathname+(args.id?"/"+args.id:"")
    tabs.sort((a,b)=>Number(new URL(b.url).pathname===target)-Number(new URL(a.url).pathname===target))
    const blocked={}
    const draftTabs=[]
    const ghostTabs=[]
    const hungTabs=[]
    for(const t of tabs){
      p=t.page
      const tkey=`${entry.id}:${t.label}`
      let s
      try {
        s=await state(null)
      } catch(e) {
        if(isHungError(e) || (e.message==="Gemini account not verified" && e.blankAccount)){
          const reason=isHungError(e)?"hung_renderer":"blank_account"
          hungTabs.push({t,tkey,reason,error:e.message})
          blocked[reason]=(blocked[reason]||0)+1
          continue
        }
        throw e
      }
      // Reads work, actions hung a moment ago. A draft in it belongs to the usual draft handling.
      if(hung[tkey] && !s.draft.trim()){
        hungTabs.push({t,tkey,reason:"hung_renderer",error:"hung in an earlier round",replace:true})
        blocked.hung_renderer=(blocked.hung_renderer||0)+1
        continue
      }
      if(!hung[tkey] && (args.action==="list" || (args.action!=="send" && args.id===s.id) || canLeave(s))){
        await clearDraftTrack(tkey)
        await clearStuckTrack(tkey)
        await record("selected",entry.id,{...stats,matched:tabs.length})
        handle.label=t.label
        existing=true
        return
      }
      if(s.draft.trim()) draftTabs.push({t,s,tkey})
      else if(!s.id && s.busy && t.openedBy!=="unknown") ghostTabs.push({t,s,tkey})
      const why=s.draft.trim()?"draft":s.status
      blocked[why]=(blocked[why]||0)+1
    }
    for(const {t,s,tkey} of draftTabs){
      const info=await trackDraft(tkey,s.draft)
      if(!info.stale) continue
      await stashDraft(s.draft,info.isAgent?"known_agent_draft":"stale_draft",{spaceId:entry.id,label:t.label,url:s.url})
      await clearEditor(t.page)
      p=t.page
      const after=await state(null)
      if(canLeave(after) || (args.action!=="send" && args.id===after.id)){
        await clearDraftTrack(tkey,info.isAgent)
        await record("selected",entry.id,{...stats,matched:tabs.length,recoveredDraft:info.isAgent?"agent":"stale"})
        handle.label=t.label
        existing=true
        return
      }
    }
    for(const {t,s,tkey} of ghostTabs){
      const sig=`${s.url}:${s.turns.length}:${s.turns.at(-1)?.turn||""}`
      const info=await trackStuck(tkey,sig)
      if(!info.stale) continue
      p=t.page
      await appendEvent("ghost_tab_reset",{spaceId:entry.id,tab:t.label,url:s.url,ageMs:info.ageMs})
      await p.goto(base,{waitUntil:"domcontentloaded"})
      await waitGeminiReady(p,30000)
      const reloaded=await state(null)
      if(reloaded.draft.trim()){
        await stashDraft(reloaded.draft,"ghost_tab_restored_draft",{spaceId:entry.id,label:t.label,url:reloaded.url})
        await clearEditor(p)
      }
      const after=await state(null)
      if(canLeave(after)){
        await clearStuckTrack(tkey)
        await clearDraftTrack(tkey)
        await record("selected",entry.id,{...stats,matched:tabs.length,recoveredGhost:true})
        handle.label=t.label
        existing=true
        return
      }
    }
    for(const {t,tkey,reason,error,replace} of hungTabs){
      p=t.page
      // Counts as a failed round until the page works again, so that other spaces get a turn.
      await record("hung",entry.id,{...stats,matched:tabs.length,blocked})
      try {
        if(replace && typeof task.newPage==="function") throw Error(error)
        await reloadTab(p,base,reason+"_reload",{spaceId:entry.id,tab:t.label,error})
      } catch(reloadErr) {
        if(/Google verification required/.test(reloadErr.message) || typeof task.newPage!=="function" || tabs.length>=4) throw replace?Error("No idle Gemini tab"):reloadErr
        const np=await task.newPage()
        p=np
        try { await reloadTab(p,base,reason+"_new_tab",{spaceId:entry.id,tab:t.label,error:reloadErr.message}) }
        catch(e) { try { await np.close?.() } catch {}; throw e }
        // Never close a tab that the user opened: it may hold work that we cannot see.
        if(t.openedBy!=="unknown") try { await t.page.close?.() } catch {}
      }
      const reloaded=await state(null)
      if(reloaded.draft.trim()){
        await stashDraft(reloaded.draft,reason+"_restored_draft",{spaceId:entry.id,label:t.label,url:reloaded.url})
        await clearEditor(p)
      }
      const after=await state(null)
      if(canLeave(after) || (args.action!=="send" && args.id===after.id)){
        await markHung(tkey,false)
        await clearStuckTrack(tkey)
        await clearDraftTrack(tkey)
        await record("selected",entry.id,{...stats,matched:tabs.length,recoveredRefresh:reason})
        handle.label=t.label
        existing=true
        return
      }
    }
    await record(tabs.length?"not_idle":"no_matching_tab",entry.id,{...stats,matched:tabs.length,blocked})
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
    if(!hasPrompt && prev && prev._hasPrompt){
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
    const lastWithAns=[...g._items].reverse().find(x=>x.answer)
    const mergedArtifacts=g._items.flatMap(x=>Array.isArray(x.artifacts)?x.artifacts:[])
    if(tail.error){
      return {
        turn:head.turn,prompt:head.prompt,promptLines:head.promptLines,
        answer:tail.answer||"",done:false,error:tail.error,
        hasJsonViewer:g._items.some(x=>x.hasJsonViewer),
        ...(mergedArtifacts.length?{artifacts:mergedArtifacts}:{}),
        containerIds:g.containerIds
      }
    }
    const done=!!tail.done
    const chosen=tail.answer ? tail : (done && lastWithAns ? lastWithAns : lastWithAns || tail)
    return {
      turn:head.turn,
      prompt:head.prompt,
      promptLines:head.promptLines,
      answer:chosen?.answer || "",
      done,
      // An interim note may follow while agents above still work. A blank last container is not an answer.
      busySpin:!!tail.busySpin || g._items.some(x=>x.agents && x.busySpin),
      ...(chosen?.unread?{unread:true}:{}),
      ...(g._items.some(x=>x.filePending)?{filePending:true}:{}),
      ...(tail.agents || (g._items.some(x=>x.agents) && !tail.answer && !tail.artifacts?.length)?{agents:true}:{}),
      error:"",
      hasJsonViewer:!!chosen?.hasJsonViewer || g._items.some(x=>x.hasJsonViewer),
      ...(mergedArtifacts.length?{artifacts:mergedArtifacts}:{}),
      containerIds:g.containerIds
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
      const treePre=response ? [...response.querySelectorAll('json-yaml-tree-view pre')].map(n=>(n.textContent || "").trim()).filter(Boolean).sort((a,b)=>b.length-a.length)[0] || "" : ""
      const segBtns=response ? [...response.querySelectorAll('.gem-segmented-button-action')].filter(b=>isVisible(b)) : []
      const hasTree=segBtns.some(b=>/^Tree$/i.test((b.innerText || "").trim()))
      const codeBtn=hasTree ? segBtns.find(b=>/^(代码|Code)$/i.test((b.innerText || "").trim())) : null
      let codeText=treePre
      if(!codeText && codeBtn && codeBtn.getAttribute("aria-pressed")==="true"){
        let box=codeBtn.parentElement
        while(box && box!==response){
          const pres=[...box.querySelectorAll('pre')].filter(n=>isVisible(n)).sort((a,b)=>(b.innerText || "").length-(a.innerText || "").length)
          if(pres.length){ codeText=pres[0].innerText.trim(); break }
          box=box.parentElement
        }
      }
      const baseAnswer=[...el.querySelectorAll('model-response message-content')].filter(x=>x.getClientRects().length).map(x=>x.innerText.trim()).join("\n\n")
      // Right after a chat opens, a code block is only a skeleton card with its language label,
      // and its source sits in a hidden <pre> next to it. Judge by structure, never by wording:
      // a block counts as rendered once it has the tree view or a visible <pre> with text.
      const waiting=response ? [...response.querySelectorAll('message-content code-block')].filter(b=>isVisible(b) &&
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
          const aria=(b.getAttribute('aria-label') || "").trim()
          const txt=(b.innerText || "").trim()
          if((/^(导出|Export)$/i.test(aria) || /^(导出|Export)$/i.test(txt)) && isVisible(b)){
            const hdr=b.closest('[class*="header"],[class*="toolbar"]')||b.parentElement?.parentElement
            const rawTitle=(hdr?.innerText || "").replace(/\b(?:导出|Export|分享|Share|全屏|Fullscreen|关闭|Close|已保存更改)\b/gi,"").trim().split("\n")[0]?.trim()||"canvas"
            artifacts.push({kind:"canvas",name:rawTitle.slice(0,80),format:badgeOf(b),action:"export"})
          }
        }
      }
      return {
        turn:el.id,
        prompt:renderLines(promptLines),
        promptLines,
        answer:codeText || baseAnswer,
        hasJsonViewer:!!codeBtn && !codeText,
        ...(unread?{unread:true}:{}),
        // An attachment starts as an empty element. Its card and buttons follow seconds later.
        ...([...(response?.querySelectorAll('generated-file')||[])].some(f=>![...f.querySelectorAll('button')].some(b=>isVisible(b)))?{filePending:true}:{}),
        ...(artifacts.length?{artifacts}:{}),
        done:!!response?.querySelector('button[aria-label="复制"],button[aria-label="答得好"],button[aria-label="Copy"],button[aria-label="Good response"]'),
        // Sub-agents report in a status row below the opening statement. The final answer always
        // arrives in a further container, so a turn that ends with this row is not finished,
        // even though Gemini already offers its copy button and labels the plan "完成".
        ...(response && [...response.querySelectorAll('remy-subagents-status-row')].some(n=>isVisible(n))?{agents:true}:{}),
        busySpin:[...(response?.querySelectorAll('thinking-dots-animation')||[])].some(n=>isVisible(n)) || !!response?.querySelector('mat-progress-spinner,mat-progress-bar,.loading-spinner,[aria-label*="正在思考"],[aria-label*="正在生成"]'),
        error:response?.querySelector('[role=alert],error-message')?.innerText || ""
      }
    })
    const box=get('.ql-editor[role=textbox]')
    const draftLines=box ? extractLines(box) : []
    const stopBtns=[...document.querySelectorAll('button[aria-label="停止回答"],button[aria-label="停止生成"],button[aria-label="Stop response"],button[aria-label="Stop generating"]')]
    const chatToggle=[...document.querySelectorAll('.gem-segmented-button-action')].find(b=>/^(对话|Chat)$/i.test(b.innerText.trim()))
    const activeSeg=[...document.querySelectorAll('.gem-segmented-button-action[aria-pressed=true]')].find(b=>!b.closest('model-response'))?.innerText.trim()
    return {
      verified:!!account.trim() && __ACCOUNT_MATCH__.every(x=>account.includes(x)),
      accountEmpty:account.trim()==="",
      url:location.origin+location.pathname,
      task:activeSeg ? /^(任务|Tasks?)$/i.test(activeSeg) : !!get('chat-window.is-remy-mode'),
      chatToggleName:chatToggle?chatToggle.innerText.trim():"",
      model:get('[data-test-id=bard-mode-menu-button]')?.innerText.trim(),
      progress:get('.remy-plan-pill')?.innerText.trim(),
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
  const progPending=!!s.task && !!last && !!s.progress && !/^(完成|已完成|Completed|Done)$/i.test(s.progress)
  const ansText=String(last?.answer || "").trim()
  const interimBroadcast=!!s.task && ansText.length>0 && ansText.length<400 && !/^[\[{]/.test(ansText) &&
    /(?:并行处理中|正在并行|分\s*\d+\s*组.*并行|子代理.*(?:运行中|处理中|执行中)|等待.*(?:子代理|sub-?agent)|running\s+tasks?\s+in\s+parallel|dispatching\s+(?:\d+\s+)?sub-?agents?|processing\s+in\s+parallel)/i.test(ansText)
  const needsInput=/等待.*确认|需要.*批准|需要.*输入/.test(s.progress)
  s.status=(s.busy || last?.busySpin)?"generating":last?.error?"error":needsInput?"needs_input":
    (progPending || interimBroadcast || last?.agents)?"generating":
    last?.done && (last.answer || last.artifacts?.length)?"completed":!s.id && !last?"ready":"pending"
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
  if(!match?.hasJsonViewer || !match?.done || match?.error) return s
  const cids=match.containerIds || (match.turn?[match.turn]:[])
  const clicked=await p.evaluate(ids=>{
    const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
    const roots=ids.length
      ? [...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id))
      : [...document.querySelectorAll('.conversation-container')].slice(-1)
    let didClick=false
    for(const r of roots){
      const btns=[...r.querySelectorAll('model-response .gem-segmented-button-action')].filter(b=>isVisible(b))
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
      const roots=ids.length
        ? [...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id))
        : [...document.querySelectorAll('.conversation-container')].slice(-1)
      return roots.some(r=>{
        const resp=r.querySelector('model-response')
        if(!resp) return false
        const btns=[...resp.querySelectorAll('.gem-segmented-button-action')].filter(isVisible)
        const hasTree=btns.some(b=>/^Tree$/i.test((b.innerText || "").trim()))
        const codeBtn=hasTree ? btns.find(b=>/^(代码|Code)$/i.test((b.innerText || "").trim())) : null
        if(!codeBtn || codeBtn.getAttribute("aria-pressed")!=="true") return false
        let box=codeBtn.parentElement
        while(box && box!==resp){
          if([...box.querySelectorAll('pre')].some(n=>isVisible(n) && (n.innerText || "").trim().length>0)) return true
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
    const current=await state(null)
    if(current.id===id) return current
    check(canLeave(current),"No idle Gemini tab")
    const path="__BASE_PATH__"+(id?"/"+id:"")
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
    // Every container of the old chat. A task has several, and the last one is not the turn id:
    // compared with that alone, the old content under the new address passed for the new chat.
    const prev=current.turns.flatMap(t=>t.containerIds||[t.turn])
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
  }else{
    await p.goto(id?base+"/"+id:base,{waitUntil:"domcontentloaded"})
    existing=true
  }
  const destination=new URL(await p.url())
  if(destination.pathname.startsWith("/sorry/") || await p.evaluate(()=>!!document.querySelector('iframe[title="reCAPTCHA"]'))){
    await appendEvent("risk_signal",{signal:"google_verification",url:destination.href})
    await task.handOff()
    throw Error("Google verification required")
  }
  await p.waitForFunction(()=>__ACCOUNT_MATCH__.every(x=>(document.querySelector('a[gem-open-account-menu]')?.innerText||"").includes(x)) && !!document.querySelector('a[gem-open-account-menu]') && document.querySelector('.ql-editor[role=textbox]'),undefined,{timeout:90000})
  await state(id)
  await p.waitForSelector("[data-test-id=bard-mode-menu-button]",{timeout:90000})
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
  const result={id:s.id,url:s.url,status:s.status,mode:s.task?"任务":"对话",model:s.model,progress:s.progress,turn:last?.turn,error:last?.error||undefined,rateLimited:s.rateLimited||undefined,fetchFailed:s.fetchFailed||undefined,awaitingFinal:s.awaitingFinal||undefined}
  if(history) result.turns=s.turns.map(({promptLines,containerIds,hasJsonViewer,busySpin,agents,filePending,...rest})=>rest)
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
async function downloadArtifacts(s,targetTurn,outDir,filterName=""){
  const fs=await import("node:fs/promises")
  const crypto=await import("node:crypto")
  const pathMod=await import("node:path")
  await fs.mkdir(outDir,{recursive:true})
  const match=targetTurn ? s.turns.find(t=>t.turn===targetTurn) : s.turns.at(-1)
  if(!match) return {downloadDir:outDir,downloads:[],downloadSummary:{total:0,ok:0,failed:0,skipped:0}}
  const cids=match.containerIds || (match.turn?[match.turn]:[])
  const usedNames=new Set()
  const downloads=[]
  let dlPage=null
  const writeBytes=async(buf,rawName,fallbackStem,fallbackExt)=>{
    const safe=uniqueFilename(sanitizeFilename(rawName,fallbackStem,fallbackExt),usedNames)
    const dest=pathMod.join(outDir,safe)
    const tmp=dest+".gemini-ego-"+process.pid+".tmp"
    await fs.writeFile(tmp,buf)
    await fs.rename(tmp,dest)
    const sha256=crypto.createHash("sha256").update(buf).digest("hex")
    return {name:safe,path:dest,bytes:buf.length,sha256}
  }
  const saveDownloadObj=async(dlObj,fallbackStem,fallbackExt)=>{
    const suggested=typeof dlObj.suggestedFilename==="function"?dlObj.suggestedFilename():""
    const safe=uniqueFilename(sanitizeFilename(suggested,fallbackStem,fallbackExt),usedNames)
    const dest=pathMod.join(outDir,safe)
    const tmp=dest+".gemini-ego-"+process.pid+".tmp"
    await dlObj.saveAs(tmp)
    const buf=await fs.readFile(tmp)
    await fs.rename(tmp,dest)
    const sha256=crypto.createHash("sha256").update(buf).digest("hex")
    return {name:safe,path:dest,bytes:buf.length,sha256}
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
        const safe=uniqueFilename(sanitizeFilename(u.filename,fallbackStem,fallbackExt),usedNames)
        const dest=pathMod.join(outDir,safe)
        await p.fetch(u.url,{saveAs:dest,timeout:30000})
        const buf=await fs.readFile(dest)
        return {name:safe,path:dest,bytes:buf.length,sha256:crypto.createHash("sha256").update(buf).digest("hex")}
      }
      throw Error("Cannot download URL without newPage or fetch")
    }
    if(directPromise){
      const dl=await directPromise
      if(dl) return saveDownloadObj(dl,fallbackStem,fallbackExt)
    }
    throw Error("No download triggered")
  }
  const exportFromMarkedBtn=async(btnSel,meta)=>{
    await p.click(btnSel)
    try {
      await p.waitForFunction(()=>document.querySelectorAll('[role=menuitem],.mat-mdc-menu-item').length>0,undefined,{timeout:5000})
    } catch {
      await closeMenus()
      return {status:"skipped",reason:"export_menu_not_opened"}
    }
    const items=await p.evaluate(()=>[...document.querySelectorAll('[role=menuitem],.mat-mdc-menu-item')].map((n,index)=>({
      index,
      text:(n.innerText||"").trim().replace(/\s+/g," ")
    })).filter(x=>x.text))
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
    await p.evaluate(idx=>{
      const nodes=[...document.querySelectorAll('[role=menuitem],.mat-mdc-menu-item')].filter(n=>(n.innerText||"").trim())
      nodes[idx]?.click()
    },pick.index)
    const saved=await drainCaptured(meta.name,inferredExt,beforeDirect)
    await closeMenus()
    return {status:"ok",saved,format:inferredExt||meta.format||""}
  }
  try {
    await installHooks()
    // 1. Direct download buttons (.zip, .tar.gz, .jsonl, etc.)
    const directItems=await p.evaluate(ids=>{
      const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
      const roots=ids.length?[...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)):[...document.querySelectorAll('.conversation-container')].slice(-1)
      const list=[]
      let idx=0
      for(const r of roots){
        const resp=r.querySelector('model-response')
        if(!resp) continue
        for(const b of resp.querySelectorAll('button[aria-label]')){
          const aria=(b.getAttribute('aria-label')||"").trim()
          if(/^(?:下载[“"]|Download\s*[“"])/i.test(aria) && !/下载图片|Download image|下载应用/i.test(aria) && isVisible(b)){
            const id=`d${idx++}`
            b.setAttribute('data-gemini-ego-dl',id)
            const card=b.closest('[class*="card"],[class*="chip"],[class*="attachment"],[class*="file"],[class*="container"]')||b.parentElement?.parentElement
            const tokens=(card?.innerText||"").split(/\s+/).map(x=>x.trim()).filter(Boolean)
            const badge=tokens.find(t=>/^(ZIP|GZ|TGZ|JSONL|JSON|PDF|CSV|DOCX|XLSX|PPTX|MD|TXT)$/i.test(t))||""
            const name=aria.replace(/^下载[“"]|^Download\s*[“"]/i,"").replace(/[”"]$/,"").trim()||"attachment"
            list.push({id,name,format:badge.toLowerCase()})
          }
        }
      }
      return list
    },cids)
    for(const item of directItems){
      if(filterName && !matchesFilter(filterName,[item.name,item.format,item.name+(item.format?"."+item.format:"")])) continue
      try {
        const directP=typeof p.waitForEvent==="function" ? p.waitForEvent("download",{timeout:8000}).catch(()=>null) : null
        await p.click(`[data-gemini-ego-dl="${item.id}"]`)
        const saved=await drainCaptured(item.name,item.format,directP)
        downloads.push({...saved,kind:"direct",format:item.format||pathMod.extname(saved.name).slice(1).toLowerCase(),status:"ok"})
      } catch(e) {
        downloads.push({name:item.name,kind:"direct",format:item.format,status:"error",error:e.message})
      }
    }
    // 2. Already-expanded inline Canvas / Document / Slides panels (导出 / Export)
    const canvasItems=await p.evaluate(ids=>{
      const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
      const roots=ids.length?[...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)):[...document.querySelectorAll('.conversation-container')].slice(-1)
      const list=[]
      let idx=0
      for(const r of roots){
        const resp=r.querySelector('model-response')
        if(!resp) continue
        for(const b of resp.querySelectorAll('button')){
          const aria=(b.getAttribute('aria-label')||"").trim()
          const txt=(b.innerText||"").trim()
          if((/^(导出|Export)$/i.test(aria) || /^(导出|Export)$/i.test(txt)) && isVisible(b)){
            const id=`c${idx++}`
            b.setAttribute('data-gemini-ego-exp',id)
            const hdr=b.closest('[class*="header"],[class*="toolbar"]')||b.parentElement?.parentElement
            const imgAlt=hdr?.querySelector('img[alt]')?.getAttribute('alt')||""
            const altM=imgAlt.match(/^([A-Za-z0-9]{2,8})\s*(?:图标|icon)/i)
            const title=(hdr?.innerText||"").replace(/\b(?:导出|Export|分享|Share|全屏|Fullscreen|关闭|Close|已保存更改)\b/gi,"").trim().split("\n")[0]?.trim()||`canvas_${idx}`
            list.push({id,name:title.slice(0,80),format:altM?altM[1].toLowerCase():""})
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
        downloads.push({name:item.name,kind:"canvas",format:item.format,status:"error",error:e.message})
      }
    }
    // 3. Collapsed document/code cards (打开 -> inline viewer -> 导出)
    const cardItems=await p.evaluate(ids=>{
      const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
      const roots=ids.length?[...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)):[...document.querySelectorAll('.conversation-container')].slice(-1)
      const list=[]
      let idx=0
      for(const r of roots){
        const resp=r.querySelector('model-response')
        if(!resp) continue
        for(const b of resp.querySelectorAll('button[aria-label]')){
          const aria=(b.getAttribute('aria-label')||"").trim()
          if(/^(?:打开[“"]|Open\s*[“"])/i.test(aria) && /^(打开|Open)$/i.test((b.innerText||"").trim()) && isVisible(b)){
            const id=`k${idx++}`
            b.setAttribute('data-gemini-ego-open',id)
            const card=b.closest('[class*="card"],[class*="chip"],[class*="attachment"],[class*="file"],[class*="container"]')||b.parentElement?.parentElement
            const tokens=(card?.innerText||"").split(/\s+/).map(x=>x.trim()).filter(Boolean)
            const badge=tokens.find(t=>/^(CSV|TSV|DOCX|DOC|XLSX|XLS|PDF|PPTX|PPT|YAML|YML|XML|MD|TXT|HTML|RTF|JSON|JSONL)$/i.test(t))||""
            const name=aria.replace(/^打开[“"]|^Open\s*[“"]/i,"").replace(/[”"]$/,"").trim()||"document"
            list.push({id,name,format:badge.toLowerCase()})
          }
        }
      }
      return list
    },cids)
    for(const item of cardItems){
      if(filterName && !matchesFilter(filterName,[item.name,item.format,item.name+(item.format?"."+item.format:"")])) continue
      try {
        await p.click(`[data-gemini-ego-open="${item.id}"]`)
        await p.waitForFunction(ids=>{
          const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
          const roots=ids.length?[...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)):[...document.querySelectorAll('.conversation-container')].slice(-1)
          return roots.some(r=>[...r.querySelectorAll('model-response button')].some(b=>!b.hasAttribute('data-gemini-ego-exp') && isVisible(b) && (/^(导出|Export)$/i.test((b.getAttribute('aria-label')||"").trim()) || /^(导出|Export)$/i.test((b.innerText||"").trim()))))
        },cids,{timeout:8000})
        const expId=`kc_${item.id}`
        const tagged=await p.evaluate(({ids,expId})=>{
          const isVisible=el=>!!el && el.getClientRects().length>0 && getComputedStyle(el).visibility!=="hidden"
          const roots=ids.length?[...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)):[...document.querySelectorAll('.conversation-container')].slice(-1)
          for(const r of roots){
            const btn=[...r.querySelectorAll('model-response button')].find(b=>!b.hasAttribute('data-gemini-ego-exp') && isVisible(b) && (/^(导出|Export)$/i.test((b.getAttribute('aria-label')||"").trim()) || /^(导出|Export)$/i.test((b.innerText||"").trim())))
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
        downloads.push({name:item.name,kind:"card",format:item.format,status:"error",error:e.message})
      }
    }
    // 4. Embedded images (下载图片 / Download image)
    const imgItems=await p.evaluate(ids=>{
      const roots=ids.length?[...document.querySelectorAll('.conversation-container')].filter(el=>ids.includes(el.id)):[...document.querySelectorAll('.conversation-container')].slice(-1)
      const list=[]
      let idx=0
      for(const r of roots){
        const resp=r.querySelector('model-response')
        if(!resp) continue
        for(const b of resp.querySelectorAll('button[aria-label="下载图片"],button[aria-label="Download image"]')){
          const box=b.closest('[class*="image"],figure,div')||b.parentElement
          if(!box || !box.getClientRects().length) continue
          const id=`i${idx++}`
          b.setAttribute('data-gemini-ego-imgdl',id)
          box.setAttribute('data-gemini-ego-imgbox',id)
          const img=box.querySelector('img')
          const name=(img?.getAttribute('alt')||`image_${idx}`).trim()
          list.push({id,name,format:"png",src:img?.src||""})
        }
      }
      return list
    },cids)
    for(const item of imgItems){
      if(filterName && !matchesFilter(filterName,[item.name,item.format,item.name+".png"])) continue
      try {
        if(typeof p.hover==="function") await p.hover(`[data-gemini-ego-imgbox="${item.id}"]`).catch(()=>{})
        const directP=typeof p.waitForEvent==="function" ? p.waitForEvent("download",{timeout:8000}).catch(()=>null) : null
        await p.evaluate(id=>document.querySelector(`[data-gemini-ego-imgdl="${id}"]`)?.click(),item.id)
        const saved=await drainCaptured(item.name,"png",directP)
        downloads.push({...saved,kind:"image",format:pathMod.extname(saved.name).slice(1).toLowerCase()||"png",status:"ok"})
      } catch(e) {
        downloads.push({name:item.name,kind:"image",format:"png",status:"error",error:e.message})
      }
    }
  } finally {
    await closeMenus().catch(()=>{})
    if(dlPage) await dlPage.close().catch(()=>{})
    await p.evaluate(()=>{
      if(window.__geminiEgoOrigOpen){ window.open=window.__geminiEgoOrigOpen; delete window.__geminiEgoOrigOpen }
      if(window.__geminiEgoOrigAClick){ HTMLAnchorElement.prototype.click=window.__geminiEgoOrigAClick; delete window.__geminiEgoOrigAClick }
      delete window.__geminiEgoDl
      for(const attr of ['data-gemini-ego-dl','data-gemini-ego-exp','data-gemini-ego-open','data-gemini-ego-imgdl','data-gemini-ego-imgbox']){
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
async function expand(sidebar){
  const selector=sidebar?'a[href^="__BASE_PATH__/"]':'.conversation-container'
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
      await p.mouse.move(start.x,start.y,{steps:6,label:"定位历史滚动区域"})
      for(let n=0;n<4 && now?.remaining>4 && now.count===start.count;n++){
        const distance=Math.min(850,Math.ceil(now.remaining))
        await p.mouse.wheel(0,sidebar?distance:-distance,{label:"加载更多历史记录"})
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
    if(/休息一下|Take a break/i.test(text) && /AI 助理|AI assistant/i.test(text)){
      const ok=btns.find(b=>/^(知道了|Got it)$/i.test(b.innerText.trim()))
      if(ok){ ok.click(); return "wellbeing_dismissed" }
    }
    return "other"
  })
  if(dialog==="wellbeing_dismissed"){
    await appendEvent("wellbeing_dialog_dismissed")
    await pause(300)
    return
  }
  if(dialog==="consent"){
    await appendEvent("risk_signal",{signal:"gemini_task_consent"})
    await task.handOff()
    throw Error("Gemini task consent required")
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
  let url=""
  try { url=await p.url() } catch {}
  try {
    const cur=await p.evaluate(sel=>document.querySelector(sel)?.innerText||"",editor)
    if(cur && cur.trim()) await stashDraft(cur,trigger,{url})
  } catch {}
  await clearEditor(p)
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
async function readThinkingLevels(){
  return p.evaluate(()=>{
    const items=[...document.querySelectorAll('.submenu-container gem-menu-item[role=menuitemradio]')]
    return items.map((el,index)=>({
      index,
      label:(el.querySelector('.label')?.innerText||"").trim(),
      checked:el.getAttribute('aria-checked')==="true"
    }))
  })
}
async function ensureHighThinking(s){
  // Gemini hides thinking_level inside 任务 (Remy) mode and resets it to 低 on reload.
  // On new conversations (!s.id), verify/upgrade thinking_level to 高 via 对话 mode before switching to 任务.
  if(s.id || !s.chatToggleName) return null
  await waitOverlaysClear(5000)
  if(s.task){
    await p.click(`loc=role:button[name="${s.chatToggleName}"]`)
    await checkDialog()
    await p.waitForFunction(()=>/^(对话|Chat)$/i.test([...document.querySelectorAll('.gem-segmented-button-action[aria-pressed=true]')].find(b=>!b.closest('model-response'))?.innerText.trim()||""),
      undefined,{timeout:10000})
    await pause(250)
  }
  await p.waitForSelector('[data-test-id=bard-mode-menu-button]',{timeout:15000})
  if("__MODEL__" && (await state(s.id)).model!=="__MODEL__"){
    await p.click('[data-test-id=bard-mode-menu-button]')
    await p.snapshot()
    await p.click('loc=role:menuitemradio[name*="__MODEL__"]')
    await p.waitForFunction(()=>document.querySelector('[data-test-id=bard-mode-menu-button]')?.innerText.trim()==="__MODEL__",undefined,{timeout:10000})
    await waitOverlaysClear(5000)
  }
  await p.click('[data-test-id=bard-mode-menu-button]')
  await p.waitForSelector('[data-test-id=bard-mode-desktop-gem-menu],[role=menu]',{timeout:5000})
  const hasThinking=await p.evaluate(()=>!!document.querySelector('gem-menu-item[value=thinking_level]'))
  if(!hasThinking){
    await closeMenus()
    await appendEvent("thinking_level_unavailable",{reason:"menu_item_missing"})
    return null
  }
  await p.click('gem-menu-item[value=thinking_level]')
  await p.waitForSelector('.submenu-container gem-menu-item[role=menuitemradio]',{timeout:5000})
  const levels=await readThinkingLevels()
  const high=levels.find(x=>/^(高|High)$/i.test(x.label))
  const cur=levels.find(x=>x.checked)
  if(!high){
    await closeMenus()
    await appendEvent("thinking_level_unavailable",{reason:"high_option_missing",levels})
    return null
  }
  if(high.checked){
    await closeMenus()
    return high.label
  }
  await p.click(`.submenu-container gem-menu-item[role=menuitemradio] >> nth=${high.index}`)
  await waitOverlaysClear(5000)
  await p.click('[data-test-id=bard-mode-menu-button]')
  await p.waitForSelector('gem-menu-item[value=thinking_level]',{timeout:5000})
  await p.click('gem-menu-item[value=thinking_level]')
  await p.waitForSelector('.submenu-container gem-menu-item[role=menuitemradio]',{timeout:5000})
  const verified=await readThinkingLevels()
  const highAfter=verified.find(x=>/^(高|High)$/i.test(x.label))
  await closeMenus()
  check(!!highAfter?.checked,"Thinking level high not verified")
  await appendEvent("thinking_level_set",{from:cur?.label||"unknown",to:highAfter.label})
  return highAfter.label
}
async function send(s) {
  if(!args.id && !s.id && s.draft.trim()){
    const av=await availability()
    const tkey=`${handle?.spaceId??"new"}:${handle?.label??"p1"}`
    const info=await av.trackDraft(tkey,s.draft)
    if(info.stale){
      await stashDraft(s.draft,info.isAgent?"known_agent_draft":"stale_new_chat_draft",{url:s.url})
      await clearEditor(p)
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
  let thinkingLevel=null
  for(let modeTry=0;modeTry<2;modeTry++){
    try {
      if(!s.id && s.chatToggleName){
        thinkingLevel=await ensureHighThinking(s)
        s=await state(s.id)
      }
      if(__TASK_MODE__ && !s.task) {
        check(!s.id,"Existing conversation is not in task mode")
        await p.click(`loc=role:button[name="${/^chat$/i.test(s.chatToggleName||"")?"Tasks":"任务"}"]`)
        await checkDialog()
        await p.waitForFunction(()=>!!document.querySelector('.ql-editor[role=textbox]') &&
          (!!document.querySelector('chat-window.is-remy-mode') ||
           document.querySelector('.gem-segmented-button-action[aria-pressed=true]')?.innerText.trim().match(/^(任务|Tasks?)$/i)),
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
          await stashDraft(reloaded.draft,"stale_controls_restored_draft",{url:reloaded.url})
          await clearEditor(p)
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
    out({status:"sent",id:sent.id,turn:lastTurn.turn,url:sent.url,typedMs,...(thinkingLevel?{thinkingLevel}:{}),...(attachList.length?{attachCount:attachList.length}:{})})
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
  if(args.action==="reconcile"){
    // The page of an unclear new-chat send, still held by us. It showed no chat before the click,
    // so a chat with our text that the queue does not know can only come from that click.
    for(const end=Date.now()+args.wait*1000;;){
      let s
      try { s=await state(null) }
      catch(e) {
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
  // The page fills in piece by piece after a switch: the opening statement first, the agents
  // and the final answer seconds later. Do not call it running on that first piece alone.
  for(let i=0;i<10 && s.awaitingFinal && !["send","all"].includes(args.action);i++){
    await pause(1000)
    s=await state(s.id)
  }
  if(args.action==="read"){await expand(false);s=await state(s.id)}
  if(args.action==="wait" && s.status==="completed"){
    // The page fills in piece by piece after a switch. Believe "completed" only if it holds.
    await pause(1500)
    s=await state(s.id)
  }
  for(let i=0;i<20 && s.status==="completed" && s.turns.at(-1)?.filePending && args.action!=="all";i++){
    await pause(1000)
    s=await state(s.id)
  }
  for(let i=0;i<10 && s.fetchFailed && args.action!=="all";i++){
    await pause(1000)
    s=await state(s.id)
  }
  if(args.action!=="all") s=await ensureJsonCodeView(s,turn)
  if(args.action==="download"){
    check(!!args.downloadDir,"Missing download directory")
    check(s.status==="completed" || (turn && s.turns.some(t=>t.turn===turn && t.done)),"Conversation not completed")
    s._downloadReport=await downloadArtifacts(s,turn,args.downloadDir,args.downloadName||"")
  } else if(args.downloadDir && s.status==="completed"){
    const match=turn ? s.turns.find(t=>t.turn===turn) : s.turns.at(-1)
    if(match?.artifacts?.length){
      s._downloadReport=await downloadArtifacts(s,turn,args.downloadDir,args.downloadName||"")
    }
  }
  if(args.action==="send" && !args.wait && args.attachments?.length && s.id) await returnToNewChat()
  return report(s,args.action==="read")
}
let submitting=false
try {await acquire();out(await run())} catch(e){
  if(!submitting && existing && !args.reuse && handle?.label && isHungError(e)){
    const av=await availability()
    await av.markHung(`${handle.spaceId}:${handle.label}`)
    await av.record("hung",handle.spaceId,{matched:1,eligible:diagnostic?.eligible})
  }
  out({status:"failed",error:e.message,submitting,...(e.message===TASK_LIMIT_ERROR?{rateLimited:true}:{}),diagnostic})}
