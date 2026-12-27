import {useEffect, useState} from 'react'
import {api, uuid, type SiteScope, type Snapshot} from './data'
import {dailyDoc} from './Templates'
import {accountDate, cachedSettings, dailyPage, localDate} from './pages/today'
import Dialog from './Dialog'
import './next.css'

type Target = {id:string,title:string,date:string,shared:boolean}
type Draft = {key:string,kind:string,page:string,date:string,text:string,instance?:string}
function fresh():Draft {
  return {key:uuid(),kind:'text',page:'',date:'',text:''}
}

export default function QuickNote({scope,blocked,refresh}:{
  scope:SiteScope,blocked:(id:string)=>boolean,refresh:(id:string)=>Promise<void>
}){
  const {userId,instanceId}=scope
  const storage='thinkflow/'+userId+'/quick-note'
  const [open,setOpen]=useState(false)
  const [draft,setDraft]=useState<Draft>(fresh)
  const [targets,setTargets]=useState<Target[]>([])
  const [message,setMessage]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [online,setOnline]=useState(navigator.onLine)
  const [stored,setStored]=useState(true)
  useEffect(()=>{
    if(!open)return
    let alive=true
    function load(){
      setOnline(navigator.onLine)
      const site={userId,instanceId}
      const date=navigator.onLine ? accountDate(site).then(s=>s.date)
        : cachedSettings(site).then(s=>s && localDate(s.timeZone))
      void date.then(value=>{
        if(alive && value)setDraft(d=>d.date ? d : {...d,date:value})
      }).catch(()=>{})
      if(navigator.onLine)api<Target[]>('capture').then(list=>{if(alive)setTargets(list)},()=>{if(alive)setOnline(false)})
    }
    load()
    window.addEventListener('online',load)
    window.addEventListener('offline',load)
    return ()=>{alive=false;window.removeEventListener('online',load);window.removeEventListener('offline',load)}
  },[open,userId,instanceId])
  function save(next:Draft){
    setDraft(next)
    try{localStorage.setItem(storage,JSON.stringify(next));setStored(true)}catch{setStored(false)}
  }
  function change(patch:Partial<Draft>){
    setError('')
    save({...draft,...patch,key:uuid(),instance:undefined})
  }
  function start(){
    let item=fresh()
    try{const value=localStorage.getItem(storage);if(value)item=JSON.parse(value)}catch{setStored(false)}
    setDraft(item);setOpen(true);setMessage('');setError('')
  }
  const day=draft.date ? targets.find(t=>t.date===draft.date) : undefined
  const target=draft.page?targets.find(t=>t.id===draft.page):day
  async function submit(){
    if(busy||!draft.text.trim())return
    setBusy(true);setError('')
    try{
      if(!navigator.onLine){save(draft);setOnline(false);return}
      let id=draft.page
      if(!id){
        const current=await accountDate(scope)
        if(draft.date && draft.date!==current.date){
          save({...draft,date:current.date})
          throw Error('账号日期已变化。请核对新的日期或改选原页面，再次保存。')
        }
        id=await dailyPage(current,dailyDoc())
      }
      if(blocked(id))throw Error('此页有未同步的修改，请先保存或改选其他页面。')
      const page=await api<Snapshot>('pages/'+id)
      const payload={...draft,page:id,instance:draft.instance??page.instanceId}
      save(payload)
      const result=await api<{title:string}>('capture','POST',{key:payload.key,page:id,text:draft.text,kind:draft.kind,instance:payload.instance})
      try{if(JSON.parse(localStorage.getItem(storage)||'null')?.key===draft.key)localStorage.removeItem(storage)}catch{/* local storage unavailable */}
      setDraft(fresh());setMessage('已记入「'+result.title+'」')
      await refresh(id).catch(()=>setMessage('已记入「'+result.title+'」，请刷新页面查看。'))
    }catch(e){setError(e instanceof Error?e.message:'暂时无法保存，请重试。')}
    finally{setBusy(false)}
  }
  return <>
    <button className="tf-quick" onClick={start}>＋ 记一笔</button>
    {open&&<Dialog title="记一笔" close={()=>{if(!busy)setOpen(false)}}>
      {message?<div role="status">{message}<footer><button className="ws-primary" onClick={()=>setOpen(false)}>完成</button></footer></div>:
      <form className="tf-note" onSubmit={e=>{e.preventDefault();void submit()}}>
        <fieldset disabled={busy}>
          <div className="tf-tabs">{[['text','文字'],['link','网址'],['task','待办']].map(([id,label])=><button key={id} type="button" aria-pressed={draft.kind===id} onClick={()=>change({kind:id})}>{label}</button>)}</div>
          <textarea autoFocus aria-label="速记内容" placeholder={draft.kind==='link'?'https://…':'记录此刻的想法…'} maxLength={10000} value={draft.text} onChange={e=>change({text:e.target.value})}/>
          <label>追加到私人页面<select value={draft.page} onChange={e=>change({page:e.target.value})}>
            <option value="">今日速记 · {draft.date || '联网后确认日期'}{day?' · '+day.title:''}</option>
            {targets.filter(t=>!t.shared || t.id===draft.page).map(t=><option key={t.id} value={t.id}>{t.title}{t.shared?' · 已分享':''}</option>)}
          </select></label>
          <small role="status">{!stored?'本机存储不可用，关闭前请复制内容。':!online?'仅存本机 · 联网后请确认再提交。':target?.shared?'该页已分享，草稿仅存本机。请改选未分享页。':'只追加到未分享的页面。关闭后保留本机草稿。'}</small>
          {error&&<p role="alert">{error}</p>}
          <footer><button type="button" onClick={()=>{change(fresh());setOpen(false)}}>清空草稿</button>
            <button className="ws-primary" disabled={!online||!draft.text.trim()||target?.shared}>保存速记</button></footer>
        </fieldset>
      </form>}
    </Dialog>}
  </>
}
