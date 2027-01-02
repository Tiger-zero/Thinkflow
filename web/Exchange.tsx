import {useEffect, useMemo, useRef, useState} from 'react'
import {readMarkdown, textOf, type DocNode} from './markdown'
import {branch, treeHTML, treePackage, type TreeReader, checkDoc, makePackage, MAX_PACKAGE, openPackage, pageMarkdown} from './portable'
import {download} from './assets'
import type {TemplateAttempt, TemplateSelection} from './templateRequest'
import {api, HttpError, uuid, type Page, type Snapshot, type SiteScope, type Writer} from './data'
import './exchange.css'

type Props = {writer?:Writer,saved?:boolean,pages?: Page[],doc?:DocNode,title:string,pageId?:string,scope?:SiteScope,onImport?:(selection:TemplateSelection)=>Promise<void>}
type Summary = {blocks:number,excerpt:string,warnings:string[]}
type Preview = {title:string,file:File,summary:Summary,assets?:number,updated?:boolean,scope?:SiteScope,manifestHash?:string}

function summarize(doc:DocNode, warnings:string[]):Summary {
  const blocks=doc.content || []
  const text=blocks.slice(0,4).map(textOf).join(' ')
  // 360 UTF-16 code units always contain the first 180 code points.
  return {blocks:blocks.length,excerpt:Array.from(text.slice(0,360)).slice(0,180).join(''),warnings}
}
const validWarnings=(items:unknown):items is string[]=>Array.isArray(items) && items.every(w=>typeof w==='string')
function validSummary(value:any):value is Summary {
  return Number.isSafeInteger(value?.blocks) && value.blocks>0 &&
    typeof value.excerpt==='string' && validWarnings(value.warnings)
}

const message=(error:unknown)=>error instanceof Error ? error.message : '文件处理失败，请重试。'
function nameFromHeader(header:string|null) {
  const part=header?.match(/filename\*=UTF-8''([^;]+)/i)
  if(part) {try {return decodeURIComponent(part[1])} catch {return undefined}}
  return header?.match(/filename="([^"]+)"/i)?.[1]
}

async function requestTree(body:Blob,signal:AbortSignal) {
  let result:Response
  try {
    result=await fetch('/api/export/tree',{method:'POST',body,signal,cache:'no-store'})
  } catch (err) {
    // A connection can fail before a response even when navigator.onLine is true.
    if (!signal.aborted && err instanceof TypeError) return
    throw err
  }
  if (!result.ok) {
    // Older servers return a plain Go 404/405. New API validation and
    // authorization errors must never be bypassed with a local download.
    if ([404,405].includes(result.status) && result.headers.get('content-type')?.startsWith('text/plain')) return
    const detail=await result.json().catch(()=>null)
    throw Error(detail?.message || '资料包下载失败，请重试。')
  }
  // Once streaming starts, a broken response may mean an attachment failed
  // its checksum. Do not silently package those same bytes locally.
  const zip=await result.blob().catch(()=>null)
  if (!zip || zip.type!=='application/zip' || !zip.size || zip.size>MAX_PACKAGE ||
      zip.size!==Number(result.headers.get('X-Archive-Size'))) throw Error('资料包下载不完整，请重试。')
  return zip
}

// The modal may stay open across edits and acknowledgements. Choose the exact
// snapshot at click time, without forcing a save or sending a draft.
function snapshotURL(writer:Writer | undefined, format:'md'|'zip') {
  if (!writer || writer.page.live || writer.paused || !navigator.onLine || writer.dirty || writer.saving || writer.conflict ||
      !writer.baseInstanceId || writer.baseInstanceId!==writer.page.instanceId) return
  const query=new URLSearchParams({version:String(writer.version),instanceId:writer.page.instanceId})
  return '/api/pages/'+writer.page.id+'/export.'+format+'?'+query
}
async function markdownSnapshot(url:string) {
  const response=await fetch(url,{cache:'no-store'})
  if(!response.ok) throw new HttpError(response.status,(await response.json().catch(()=>null)) ?? {})
  if(!/^text\/markdown\b/i.test(response.headers.get('Content-Type') || '')) throw Error('未收到 Markdown 文件，请检查登录状态。')
  const warnings=JSON.parse(decodeURIComponent(response.headers.get('X-Markdown-Warnings') || '[]'))
  if(!validWarnings(warnings)) throw Error('无法读取 Markdown 格式提示。')
  return {markdown:await response.blob(),warnings}
}
// Let the download manager stream the attachment to disk. Only a non-download
// response (e.g. a pruned version) renders in the frame, leaving the editor intact.
function downloadSnapshot(url:string, onError:(message:string)=>void) {
  const frame=document.createElement('iframe')
  frame.hidden=true
  frame.sandbox.add('allow-same-origin','allow-downloads')
  frame.src=url
  const cleanup=setTimeout(()=>frame.remove(),120000)
  frame.onload=()=>{
    clearTimeout(cleanup)
    let message='无法下载图文包，请检查网络或登录状态后重试。'
    try {
      const error=JSON.parse(frame.contentDocument?.body.textContent || '')
      if(typeof error.message==='string') message=error.message
    } catch { /* A proxy may have returned a non-JSON error. */ }
    frame.remove()
    onError(message)
  }
  document.body.append(frame)
}
export default function Exchange({writer,saved=false,pages=[],doc,title,pageId,onImport,scope}: Props) {
  const tree=useMemo(()=>branch(pageId || '',pages),[pageId,pages])
  const [selected,setSelected]=useState(new Set<string>())
  const picker=useRef<HTMLInputElement>(null)
  const submission=useRef<{title:string,key:string,attempt?:TemplateAttempt} | null>(null)
  const operation=useRef(0)
  const transfer=useRef<AbortController | null>(null)
  useEffect(()=>()=>transfer.current?.abort(),[])
  const [busy,setBusy]=useState('')
  const [notice,setNotice]=useState('')
  const [failed,setFailed]=useState(false)
  const [preview,setPreview]=useState<Preview>()
  const label=title.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').slice(0,120) || '文档'

  async function run(label:string,action:()=>Promise<void>) {
    operation.current++
    setBusy(label); setNotice(''); setFailed(false)
    try {await action()} catch(e) {setFailed(true); setNotice(message(e))}
    finally {setBusy('')}
  }
  function md() {
    const doc=writer?.room?.currentDoc() ?? writer?.doc
    if (!doc) return
    const url=snapshotURL(writer,'md')
    void run('正在生成 Markdown',async()=>{
      // navigator.onLine can remain true when the NAS cannot be reached.
      const saved=url && await markdownSnapshot(url).catch(e=>{
        if(!(e instanceof TypeError)) throw e
      })
      const {markdown,warnings}=saved || pageMarkdown(doc,pageId,location.origin)
      download(markdown,'text/markdown;charset=utf-8',label+'.md')
      setNotice([url && !saved?'连接中断，已使用本机正文生成 Markdown。':'已生成 Markdown。',...warnings].join(' '))
    })
  }
  async function fetchAsset(id:string,signal?:AbortSignal) {
    const response=await fetch('/api/assets/'+id,{cache:'no-store',signal})
    if(!response.ok) throw Error('无法下载附件 '+id+'（'+response.status+'）。')
    if(Number(response.headers.get('content-length'))>MAX_PACKAGE) throw Error('单个附件超过 128 MiB。')
    return {data:new Uint8Array(await response.arrayBuffer()),mime:(response.headers.get('x-asset-type') || response.headers.get('content-type') || 'application/octet-stream').split(';')[0],name:nameFromHeader(response.headers.get('content-disposition'))}
  }
  function exportTree() {
    if (!doc || !pageId) return
    const items=tree.filter(item=>item.id===pageId || selected.has(item.id))
    void run('正在生成离线资料包',async()=>{
      const controller=new AbortController()
      transfer.current=controller
      const {signal}=controller
      const read:TreeReader=async item=>{
        signal.throwIfAborted()
        if (item.id===pageId) return doc
        const snapshot=await api<Snapshot>('pages/'+item.id)
        if (snapshot.parentId!==item.parentId || snapshot.deletedAt || snapshot.title!==item.title)
          throw Error('页面结构已更改，请刷新后重新选择。')
        return snapshot.doc
      }
      const finish=(zip:BlobPart,assets:number,omitted:boolean)=>{
        signal.throwIfAborted()
        download(zip,'application/zip',label+'-资料包.zip')
        setNotice('已生成 '+items.length+' 页、'+assets+' 个附件。解压后打开 index.html。'+
          (omitted?'未选页面的链接仅保留文字。':''))
      }
      // Keep drafts on this device. Very large HTML manifests exceed the
      // normal JSON API request limit and still use the local packer.
      if (saved && navigator.onLine) {
        const {omitted,...manifest}=await treeHTML(items,read,location.origin)
        const body=new Blob([JSON.stringify(manifest)],{type:'application/json'})
        if (body.size<=16*1024*1024) {
          const zip=await requestTree(body,signal)
          if (zip) return finish(zip,manifest.assets.length,omitted)
        }
      }
      const result=await treePackage(items,read,id=>fetchAsset(id,signal),location.origin)
      finish(result.zip.slice().buffer,result.assets,result.omitted)
    })
  }
  function zip() {
    const doc=writer?.room?.currentDoc() ?? writer?.doc
    if (!doc) return
    const url=snapshotURL(writer,'zip')
    if (url) {
      const id=++operation.current
      setFailed(false)
      setNotice('请在浏览器下载列表查看进度。解压后打开 index.html 阅读，格式提示见 manifest.json。')
      downloadSnapshot(url,error=>{
        if (operation.current!==id) return
        setFailed(true)
        setNotice(error)
      })
      return
    }
    void run('正在打包正文与附件',async()=>{
      const result=await makePackage(doc,title,pageId,fetchAsset,location.origin)
      download(result.zip.slice().buffer,'application/zip',label+'.zip')
      setNotice(['已生成图文包，含 '+result.manifest.assets.length+' 个附件。解压后打开 index.html 即可阅读。',...result.manifest.warnings].join(' '))
    })
  }
  function choose(file:File) {
    submission.current=null
    setPreview(undefined)
    void run('正在读取文件',async()=>{
      if(file.size>MAX_PACKAGE) throw Error('文件超过 128 MiB。')
      if(/\.zip$/i.test(file.name)) {
        const pkg=await openPackage(new Uint8Array(await file.arrayBuffer()),{preview:true})
        const {title,warnings,assets}=pkg.manifest
        const notice=crypto.subtle
          ? '确认导入时，服务器会校验全部附件。'
          : '当前浏览器无法校验文件。确认导入时，服务器会校验正文和附件的完整性。'
        setPreview({title,file,scope,manifestHash:pkg.manifestHash,assets:assets.length,summary:summarize(pkg.doc,[notice,...warnings])})
      } else {
        if(!/\.(?:md|markdown|txt)$/i.test(file.name)) throw Error('请选择 Markdown 文件或本应用导出的图文 ZIP。')
        if(file.size>8*1024*1024) throw Error('Markdown 超过 8 MiB。')
        const result=readMarkdown(new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()))
        checkDoc(result.doc)
        const title=file.name.replace(/\.[^.]+$/,'') || '导入文档'
        setPreview({title,file,scope,summary:summarize(result.doc,result.warnings)})
      }
    })
  }
  function confirm(p:Preview) {
    if (!onImport) return
    void run('正在导入新文档',async()=>{
      if(!scope || p.scope?.userId!==scope.userId || p.scope.instanceId!==scope.instanceId)
        throw Error('无法确认原账号和站点，请联网刷新后重新选择文件。')
      const title=p.title.trim() || '导入文档'
      if(submission.current?.title!==title) submission.current={title,key:uuid()}
      const item=submission.current
      try {
        await onImport({
          title,attempt:item.attempt,remember:attempt=>{item.attempt=attempt},
          imported:{key:item.key,file:p.file,manifestHash:p.manifestHash,
            preview:p.assets===undefined ? JSON.stringify(p.summary) : undefined},
        })
      } catch(e) {
        if(p.assets===undefined && e instanceof HttpError && e.status===409 && validSummary(e.data.preview)) {
          // A replay after a lost response still has the prior preview. Only
          // replace that field for the next explicit confirmation.
          const prior=item.attempt
          if (prior?.path==='pages/import.md' && !prior.createdId)
            item.attempt={...prior,body:{...prior.body,preview:JSON.stringify(e.data.preview)}}
          setPreview({...p,summary:e.data.preview,updated:true})
        }
        if(e instanceof TypeError) throw Error('未收到导入结果，请检查网络并在当前预览中重试。')
        throw e
      }
      setPreview(undefined)
      setNotice('已创建导入文档。')
    })
  }
  return <section className="exchange" aria-label="导入与导出">
    {doc && <div className="exchange-section">
      <h3>导出文档</h3>
      <p>Markdown 保留常用排版和顶层块定位。图文 ZIP 还保留嵌套段落定位、原始正文和附件，支持离线阅读和重新导入。</p>
      <div className="exchange-actions">
        <button type="button" disabled={!!busy || !doc} onClick={md}>下载 Markdown</button>
        <button type="button" disabled={!!busy || !doc} onClick={zip}>下载图文 ZIP</button>
      </div>
      {tree.length>0 && <details className="tf-tree-export">
        <summary>按页面树导出资料包</summary>
        <p>当前页使用打开的正文，子页使用服务器上的内容。只导出所选页面及附件，不含讨论、答卷和历史。最多 100 页、128 MiB，仅供离线阅读。</p>
        <div className="exchange-actions">
          <button disabled={!!busy} onClick={()=>setSelected(new Set(tree.map(p=>p.id)))}>全选子页</button>
          <button disabled={!!busy} onClick={()=>setSelected(new Set())}>只选当前页</button>
        </div>
        <div className="tf-tree-list">
          {tree.map(item=><label key={item.id} style={{paddingLeft:Math.min(10,item.depth)*12}}>
            <input type="checkbox" disabled={!!busy || !item.depth} checked={!item.depth || selected.has(item.id)}
              onChange={e=>{
                const next=new Set(selected)
                if (e.target.checked) next.add(item.id)
                else next.delete(item.id)
                setSelected(next)
              }} />
            {item.title}
          </label>)}
        </div>
        <button disabled={!!busy} onClick={exportTree}>下载资料包 ZIP（{tree.filter(item=>!item.depth || selected.has(item.id)).length} 页）</button>
      </details>}
    </div>}
    {onImport && <div className="exchange-section">
      <h3>导入为新文档</h3>
      <p>选择 UTF-8 Markdown 或本应用导出的图文 ZIP。普通 Markdown 会分配新块 ID。</p>
      <input ref={picker} type="file" accept=".md,.markdown,.txt,.zip" hidden aria-label="选择导入文件" onChange={e=>{
        const f=e.target.files?.[0]
        e.target.value=''
        if(f) choose(f)
      }}/>
      <button type="button" disabled={!!busy} onClick={()=>picker.current?.click()}>选择文件…</button>
    </div>}
    {onImport && preview && <div className="exchange-preview">
      <label>新文档标题<input disabled={!!busy || !!submission.current?.attempt} maxLength={200} value={preview.title} onChange={e=>setPreview({...preview,title:e.target.value})}/></label>
      <p>{preview.summary.blocks} 个顶层块 · {preview.assets || 0} 个包内附件</p>
      <blockquote>{preview.summary.excerpt || '（无文本预览）'}</blockquote>
      {!!preview.summary.warnings.length && <ul>{preview.summary.warnings.map((w,i)=><li key={i}>{w}</li>)}</ul>}
      <div className="exchange-actions"><button className="ws-primary" type="button" disabled={!!busy || !preview.title.trim()} onClick={()=>confirm(preview)}>{preview.updated?'再次确认导入':'确认导入'}</button><button type="button" disabled={!!busy} onClick={()=>setPreview(undefined)}>取消</button></div>
    </div>}
    {(busy || notice) && <p role={failed?'alert':'status'} className={failed?'exchange-error':''}>{busy || notice}</p>}
  </section>
}
