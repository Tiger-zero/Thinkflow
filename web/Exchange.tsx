import type { SiteScope } from './model'
import {useRef, useState} from 'react'
import {readMarkdown, textOf, type DocNode} from './markdown'
import {checkDoc, makePackage, MAX_PACKAGE, openPackage, pageMarkdown, type ImportPackage} from './portable'
import {download} from './assets'
import {preparePackage} from './packageImport'
import './exchange.css'

type Props = {doc?:DocNode,title:string,pageId?:string,scope?:SiteScope,onImport?:(doc:any,title:string,zipKey?:string)=>Promise<void>}
type Preview = {doc:DocNode,title:string,warnings:string[],pkg?:ImportPackage,scope?:SiteScope}

const message=(error:unknown)=>error instanceof Error ? error.message : '文件处理失败，请重试。'
function nameFromHeader(header:string|null) {
  const part=header?.match(/filename\*=UTF-8''([^;]+)/i)
  if(part) {try {return decodeURIComponent(part[1])} catch {return undefined}}
  return header?.match(/filename="([^"]+)"/i)?.[1]
}
export default function Exchange({doc,title,pageId,onImport,scope}: Props) {
  const picker=useRef<HTMLInputElement>(null)
  const [busy,setBusy]=useState('')
  const [notice,setNotice]=useState('')
  const [failed,setFailed]=useState(false)
  const [preview,setPreview]=useState<Preview>()
  const label=title.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').slice(0,120) || '文档'

  async function run(label:string,action:()=>Promise<void>) {
    setBusy(label); setNotice(''); setFailed(false)
    try {await action()} catch(e) {setFailed(true); setNotice(message(e))}
    finally {setBusy('')}
  }
  function md() {
    if (!doc) return
    void run('正在生成 Markdown',async()=>{
      const {markdown,warnings}=pageMarkdown(doc,pageId,location.origin)
      download(markdown,'text/markdown;charset=utf-8',label+'.md')
      setNotice(['已生成 Markdown。',...warnings].join(' '))
    })
  }
  function zip() {
    if (!doc) return
    void run('正在打包正文与附件',async()=>{
      const result=await makePackage(doc,title,pageId,async id=>{
        const response=await fetch('/api/assets/'+id,{cache:'no-store'})
        if(!response.ok) throw Error('无法下载附件 '+id+'（'+response.status+'）。')
        if(Number(response.headers.get('content-length'))>MAX_PACKAGE) throw Error('单个附件超过 128 MiB。')
        return {data:new Uint8Array(await response.arrayBuffer()),mime:(response.headers.get('x-asset-type') || response.headers.get('content-type') || 'application/octet-stream').split(';')[0],name:nameFromHeader(response.headers.get('content-disposition'))}
      },location.origin)
      download(result.zip.slice().buffer,'application/zip',label+'.zip')
      setNotice(['已生成图文包，含 '+result.manifest.assets.length+' 个附件。解压后打开 index.html 即可阅读。',...result.manifest.warnings].join(' '))
    })
  }
  function choose(file:File) {
    setPreview(undefined)
    void run('正在读取文件',async()=>{
      if(file.size>MAX_PACKAGE) throw Error('文件超过 128 MiB。')
      if(/\.zip$/i.test(file.name)) {
        const pkg=await openPackage(new Uint8Array(await file.arrayBuffer()))
        setPreview({doc:pkg.doc,title:pkg.manifest.title,warnings:pkg.manifest.warnings,pkg,scope})
      } else {
        if(!/\.(?:md|markdown|txt)$/i.test(file.name)) throw Error('请选择 Markdown 文件或本应用导出的图文 ZIP。')
        if(file.size>8*1024*1024) throw Error('Markdown 超过 8 MiB。')
        const result=readMarkdown(new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()))
        checkDoc(result.doc)
        setPreview({...result,title:file.name.replace(/\.[^.]+$/,'') || '导入文档'})
      }
    })
  }
  function confirm(p:Preview) {
    if (!onImport) return
    void run('正在导入新文档',async()=>{
      if(p.pkg && (!scope || p.scope?.userId!==scope.userId || p.scope.instanceId!==scope.instanceId))
        throw Error('无法确认原账号和站点，请联网刷新后重新选择图文包。')
      const {doc,zipKey}=p.pkg ? await preparePackage(p.pkg,scope,location.origin) : {doc:p.doc,zipKey:undefined}
      await onImport(doc,p.title.trim() || '导入文档',zipKey)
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
      <label>新文档标题<input maxLength={200} value={preview.title} onChange={e=>setPreview({...preview,title:e.target.value})}/></label>
      <p>{preview.doc.content?.length || 0} 个顶层块 · {preview.pkg?.manifest.assets.length || 0} 个包内附件</p>
      {!!preview.pkg?.manifest.assets.length && <p>上传中断后，可在本机重新选择同一图文包。已上传的附件经核验后会继续使用。</p>}
      <blockquote>{(preview.doc.content || []).slice(0,4).map(textOf).join(' ').slice(0,180) || '（无文本预览）'}</blockquote>
      {!!preview.warnings.length && <ul>{preview.warnings.map((w,i)=><li key={i}>{w}</li>)}</ul>}
      <div className="exchange-actions"><button className="ws-primary" type="button" disabled={!!busy || !preview.title.trim()} onClick={()=>confirm(preview)}>确认导入</button><button type="button" disabled={!!busy} onClick={()=>setPreview(undefined)}>取消</button></div>
    </div>}
    {(busy || notice) && <p role={failed?'alert':'status'} className={failed?'exchange-error':''}>{busy || notice}</p>}
  </section>
}
