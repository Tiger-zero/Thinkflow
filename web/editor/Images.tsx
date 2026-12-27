import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import Dialog from '../Dialog'
import { checkImage, download, recentImages, type RecentImage } from '../assets'
import { uuid } from '../uuid.js'
import { insertUploadedFile } from './commands'
import { recoverableFiles, storeFile, type PendingFile } from './files'
import { Icon } from './icons'
import { imageNode, type useFileQueue } from './useFileQueue'
import './images.css'

type Queue = ReturnType<typeof useFileQueue>
type Close = {close:()=>void}

export function PendingFiles({queue,readOnly}: {queue:Queue; readOnly:boolean}) {
  const {files,uploading,retry,remove} = queue
  if (!files.length) return null
  return <div className="editor-uploads">
    {readOnly && <div role="status">只读期间保留待上传文件，已接收的上传会继续完成。恢复编辑后可重试或移除。</div>}
    {files.map(p=><div key={p.id}>
      <Icon name="attach"/><span>{p.file.name}</span>
      {uploading===p.id ? '上传中…' : <>
        <span>待上传</span>
        <button disabled={!!uploading || readOnly} onClick={()=>retry(p)}>重试</button>
        <button disabled={!!uploading || readOnly} onClick={()=>remove(p)}>移除</button>
      </>}
    </div>)}
  </div>
}

function RecoverFiles({page,pageId}: {page:string; pageId:string}) {
  const [items,setItems] = useState<PendingFile[]>()
  const [error,setError] = useState('')
  const [removing,setRemoving] = useState('')
  useEffect(()=>{
    let live = true
    recoverableFiles(page,pageId).then(rows=>{if (live) setItems(rows)},
      ()=>{if (live) setError('无法读取本机暂存的文件。')})
    return ()=>{ live = false }
  },[page,pageId])

  async function remove(item: PendingFile) {
    if (removing !== item.id) { setRemoving(item.id); return }
    try {
      await storeFile(item,true)
      setItems(rows=>rows?.filter(row=>row.id !== item.id))
    } catch { setError('无法移除记录。') }
  }
  return <>
    <p>仅显示本页旧版和其他会话的文件。旧版记录缺少账号和站点标识，核对来源后可下载到本机，再手动选择上传。</p>
    {error && <p role="alert">{error}</p>}
    {items?.length===0 && <p role="status">本页没有其他待传文件。</p>}
    {items?.map(item=><div key={item.id} className="file-recovery">
      <span>{item.page.startsWith('/') ? '旧版' : '其他会话'} · {item.file.name}</span>
      <button onClick={()=>download(item.file,'application/octet-stream',item.file.name)}>下载到本机</button>
      {item.page.startsWith('/') && <button onClick={()=>remove(item)}>
        {removing === item.id ? '确认移除' : '移除旧记录'}
      </button>}
    </div>)}
  </>
}

export function RecentImages({editor,queue,close}: Close & {editor:Editor;queue:Queue}) {
  const {scope,page,pageId} = queue
  const [images] = useState(()=>scope ? recentImages(scope) : [])
  const [recovery,setRecovery] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const request = useRef<AbortController | null>(null)
  const [{doc,selection}] = useState(()=>editor.state)
  useLayoutEffect(()=>()=>request.current?.abort(),[])

  async function insert(image: RecentImage) {
    if (!scope || busy) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    try {
      await checkImage(scope,image,controller.signal)
      if (controller.signal.aborted) return
      if (editor.isDestroyed || !editor.isEditable || editor.view.composing || editor.state.doc !== doc ||
          !editor.state.selection.eq(selection)) throw new Error('插入位置已改变，请重新选择。')
      const id = uuid()
      if (!insertUploadedFile(editor,{id},imageNode(id,image),selection.from))
        throw new Error('此位置无法插入图片，请重新选择。')
      close()
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof TypeError ? '无法连接服务器确认访问权限，请联网后重试。' :
        error instanceof Error ? error.message : '无法插入图片。')
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return <Dialog title={recovery ? '找回待传文件' : '最近图片'} close={close}>
    {!page ? <p role="alert">暂时无法核实当前草稿的站点，请先处理草稿。</p> :
    recovery ? <RecoverFiles page={page} pageId={pageId}/> : <>
      <p>{images.length ? '选择本机最近上传的图片，联网核实权限后直接插入。' : '本机尚未记录此账号上传的图片。'}</p>
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">正在核实权限…</p>}
      <div className="recent-images">
        {images.map(image=><button key={image.id} disabled={busy} onClick={()=>insert(image)}
          aria-label={'插入图片「'+image.name+'」'} title={image.name}>
          <img src={'/api/assets/'+image.id} alt="" loading="lazy"/>
          <span>{image.name}</span>
        </button>)}
      </div>
    </>}
    {page && <footer>
      <button disabled={busy} onClick={()=>{setError(''); setRecovery(!recovery)}}>
        {recovery ? '返回最近图片' : '找回待传文件'}
      </button>
    </footer>}
  </Dialog>
}

export function ImagePreview({image,close}: Close & {image:HTMLImageElement}) {
  const [natural,setNatural] = useState(false)
  return <Dialog title="查看大图" close={close}>
    <div className="image-zoom">
      <button aria-label="切换图片缩放" aria-pressed={natural} onClick={()=>setNatural(!natural)}>
        <img src={image.src} alt={image.alt} />
      </button>
    </div>
    <footer>
      <span>{image.alt}</span>
      <button onClick={()=>setNatural(!natural)}>{natural ? '适应窗口' : '原始尺寸'}</button>
    </footer>
  </Dialog>
}
