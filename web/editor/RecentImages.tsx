import { useCallback, useEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { api, scopeHeaders, uuid } from '../data'
import { checkImage, recentImages, type Asset, type RecentImage } from '../assets'
import { useRequest } from '../useRequest'
import Dialog from '../Dialog'
import { RecoverFiles } from './PendingFiles'
import { imageNode, type useFileQueue } from './useFileQueue'
import { insertUploadedFile } from './fileInsertion'
import type { FilePosition } from './files'

type Props = {
  editor: Editor, queue: ReturnType<typeof useFileQueue>, position: FilePosition, close: () => void
}

export default function RecentImages({editor, queue, position, close}: Props) {
  const {scope,page,pageId} = queue
  const [recovery,setRecovery] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const request = useRef<AbortController | null>(null)
  const [{doc,selection}] = useState(()=>editor.state)
  useEffect(()=>()=>request.current?.abort(),[])
  const load = useCallback(async (signal: AbortSignal) => {
    if (!scope) return []
    const remote = await api<Asset[]>('assets/images','GET',undefined,signal,scopeHeaders(scope))
    const images = new Map<string,Asset | RecentImage>()
    for (const item of [...recentImages(scope),...remote]) {
      if (!images.has(item.id)) images.set(item.id,item)
    }
    return [...images.values()]
  },[scope])
  const {data:images,error:failed,refresh} = useRequest(load)

  async function insert(image: Asset) {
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
      if (!insertUploadedFile(editor,{...position,id},imageNode(id,image),position.pos))
        throw new Error('此位置无法插入图片，请重新选择。')
      close()
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof TypeError ? '无法连接服务器核实权限，请联网后重试。' :
        e instanceof Error ? e.message : '无法插入图片。')
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  return <Dialog title={recovery ? '找回待传文件' : '最近图片'} close={close}>
    {!page ? <p role="alert">暂时无法核实当前草稿的站点，请先处理草稿。</p> :
    recovery ? <RecoverFiles page={page} pageId={pageId}/> : <>
      <p>点选图片即可复用。若页面已分享，访客也能看到插入的图片。</p>
      {error && <p role="alert">{error}</p>}
      {failed ? <p role="alert">{failed}<button onClick={refresh}>重新加载</button></p> :
        !images ? <p role="status">加载中…</p> : !images.length ? <p>上传过的图片会显示在这里。</p> :
        <div className="tf-gallery">{images.map(item =>
          <button key={item.id} disabled={busy} onClick={() => insert(item)} title={item.name}>
            <img loading="lazy" decoding="async" src={'/api/assets/'+item.id+'?thumbnail=1'} alt="" />
            <span>{item.name}</span>
          </button>)}
        </div>}
      <footer><button disabled={busy} onClick={()=>setRecovery(true)}>找回待传文件</button></footer>
    </>}
  </Dialog>
}
