import { HttpError, type SiteScope } from '../data'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Editor as TiptapEditor } from '@tiptap/core'
import type { EditorView } from '@tiptap/pm/view'
import { type Asset, checkAsset, imageTypes, rememberImage, type upload } from '../assets'
import { uuid } from '../uuid.js'
import { samePicture, type PasteFile } from './clipboard'
import { commandRange, insertUploadedFile } from './fileInsertion'
import { queueKey, storedFiles, storeFile, type FilePosition, type PendingFile, type QueueScope } from './files'
import { blockOffset, pendingKey } from './sections'

const unavailable = '无法核实站点或草稿来源，请先处理草稿再选择文件。'

// Returning to the same session while its previous editor is unmounting must
// not send an identical upload a second time. No other session uses this key.
const inflight = new Map<string,Promise<Asset>>()
function uploadOnce(p: PendingFile, scope: SiteScope, send: typeof upload) {
  const key = p.page + '/' + p.id
  let result = inflight.get(key)
  if (!result) {
    result = send(p.file,scope,p.id).finally(()=>inflight.delete(key))
    inflight.set(key,result)
  }
  return result
}

export function imageNode(id: string, image: Asset, alt?: string) {
  return {type:'image',attrs:{id,src:'/api/assets/'+image.id,assetId:image.id,
    alt:alt || image.name,width:image.width,height:image.height}}
}

function currentBlock(view: EditorView, $from = view.state.selection.$from) {
  const pos = $from.depth ? $from.before(1) : $from.pos
  return {pos, node: view.state.doc.nodeAt(pos)}
}

export function useFileQueue(editor: TiptapEditor | null, context: QueueScope, readOnly: boolean,
  onUpload: typeof upload, setNotice: (message:string)=>void) {
  const page = queueKey(context)
  const {instanceId, userId} = context
  const scope = useMemo(() => page && instanceId ? {instanceId,userId} : undefined,[page,instanceId,userId])
  const uploader = useRef<HTMLInputElement>(null)
  const fileChoice = useRef<{kind:PendingFile['kind'], prepare:()=>FilePosition|null} | null>(null)
  const [files,setFiles] = useState<PendingFile[]>([])
  const [uploading,setUploading] = useState('')
  const state = useMemo(()=>({
    alive:true, busy:false, epoch:0, jobs:[] as {file:PendingFile;retry:boolean}[], uploaded:new Map<string,Asset>(),
  }),[page,editor])

  useLayoutEffect(()=>{
    state.alive = true
    return () => { state.alive = false; fileChoice.current = null }
  },[state])
  useLayoutEffect(()=>{
    if (!readOnly) return
    fileChoice.current = null
    // Accepted requests can finish and save. Leave unsent files for
    // explicit retry rather than starting the next upload in read-only mode.
    state.epoch++
    state.jobs.length = 0
  },[readOnly,state])
  useEffect(()=>{
    setFiles([])
    setUploading('')
    if (!editor || !page) return
    let active = true
    storedFiles(page).then(restored => {
      if (active && state.alive) setFiles(restored)
    }).catch(()=>{ if (active && state.alive) setNotice('无法读取本机待上传文件。') })
    return () => { active = false }
  },[editor,page,state,setNotice])

  function pickFiles(kind:PendingFile['kind'], prepare:()=>FilePosition|null) {
    if (!page) { setNotice(unavailable); return }
    if (!uploader.current) return
    fileChoice.current = {kind,prepare}
    uploader.current.accept = kind==='image' ? imageTypes.join(',') : ''
    uploader.current.click()
  }
  function acceptFiles(input:HTMLInputElement) {
    const files = Array.from(input.files || []), choice = fileChoice.current
    input.value = ''
    fileChoice.current = null
    if (!choice || !files.length || readOnly || !editor || editor.isDestroyed) return
    const position = choice.prepare()
    if (position === null) { setNotice('这个位置无法插入所选内容块。'); return }
    queueFiles(files,position,choice.kind)
  }
  function markerRange(p:PendingFile, view:EditorView) {
    const pos = p.placeholder ? blockOffset(view.state.doc,p.placeholder) : null
    if (pos === null) return null
    const node = view.state.doc.nodeAt(pos)!
    const intact = node.type.name === 'paragraph' && node.textContent === '待上传：'+p.alt
    return {from:intact ? pos : pos + node.nodeSize, to:pos + node.nodeSize}
  }
  async function removePending(p:PendingFile) {
    await storeFile(p,true)
    state.uploaded.delete(p.id)
    if (state.alive) setFiles(old=>old.filter(item=>item.id!==p.id))
  }
  async function sendFile(p:PendingFile, current:TiptapEditor, retry=false) {
    const {view} = current
    if (!scope) return
    const {epoch} = state
    const active = () => state.alive && !current.isDestroyed && p.page === page
    function comparedSource() {
      const pos = p.compareId ? blockOffset(view.state.doc,p.compareId) : null
      return pos !== null ? view.state.doc.nodeAt(pos)?.attrs.src : null
    }
    const existing = p.placeholder ? blockOffset(view.state.doc,p.placeholder) : null
    const inserted = existing === null ? null : view.state.doc.nodeAt(existing)
    // A previous insertion can succeed even if deleting its IndexedDB entry failed.
    if ((inserted && ['image','attachment'].includes(inserted.type.name)) ||
        (retry && blockOffset(view.state.doc,p.id) !== null)) {
      await removePending(p)
      return
    }
    const src = comparedSource()
    if (src && await samePicture(p.file,src)) {
      if (!active()) return
      if (comparedSource() === src) {
        const marker = markerRange(p,view)
        if (marker && marker.from < marker.to) current.commands.deleteRange(marker)
        await removePending(p)
        return
      }
    }
    if (!active() || epoch!==state.epoch || !current.isEditable) return
    const manual = retry && p.trigger && !commandRange(current.state,p) ? current.state : undefined
    const previous = state.uploaded.get(p.id)
    if (previous) {
      try { await checkAsset(scope,previous) }
      catch (e) {
        if (e instanceof HttpError && e.status === 404) state.uploaded.delete(p.id)
        throw e
      }
      if (!active() || epoch !== state.epoch || !current.isEditable) return
    }
    const asset = previous ?? await uploadOnce(p,scope,onUpload)
    const at = Date.now()
    const isImage = p.kind === 'image' && imageTypes.includes(asset.mime)
    let dimensions: {width:number, height:number} | undefined
    // Legacy servers and orientation-sensitive formats omit layout hints.
    if (isImage && asset.width && asset.height && Number.isSafeInteger(asset.width) &&
        Number.isSafeInteger(asset.height) && asset.width > 0 && asset.height > 0) {
      dimensions = {width:asset.width, height:asset.height}
    } else if (isImage && typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(p.file)
        dimensions = {width:bitmap.width, height:bitmap.height}
        bitmap.close()
      } catch { /* Some browsers can display formats their bitmap decoder cannot open. */ }
    }
    if (isImage && !previous) rememberImage(scope,{...asset,...dimensions},at)
    if (!active()) return
    state.uploaded.set(p.id,asset)
    const anchor = p.anchor ? blockOffset(view.state.doc,p.anchor) : null
    const pos = pendingKey.getState(view.state)?.get(p.id) ?? (anchor!==null ? anchor+(view.state.doc.nodeAt(anchor)?.nodeSize||0) : view.state.doc.content.size)
    const marker = markerRange(p,view)
    const id = marker && marker.from < marker.to ? p.placeholder! : p.id
    const node = isImage ? imageNode(id,{...asset,...dimensions},p.alt)
      : {type:'attachment',attrs:{id,assetId:asset.id,name:asset.name}}
    if (p.placeholder && !marker && !retry) throw new Error('待上传位置已移除，可在光标处重试。')
    const range = marker ?? (p.placeholder && retry ? view.state.selection.from : pos)
    if (!insertUploadedFile(current,p,node,range,manual)) {
      throw new Error(p.trigger ? '原命令或插入位置已更改，请将光标放在目标位置后重试。' : '插入文件失败，请重试。')
    }
    view.dispatch(view.state.tr.setMeta(pendingKey,{id:p.id}))
    await removePending(p)
  }
  async function enqueue(file:PendingFile, retry=false) {
    if (!editor || !state.alive || editor.isDestroyed || !editor.isEditable || file.page !== page) return
    state.jobs.push({file,retry})
    if (state.busy) return
    state.busy=true
    try {
      // Drain newly added batches too. Failed files stay in IndexedDB for
      // explicit retry, without stopping or retrying the rest of the queue.
      while (state.jobs.length && state.alive && !editor.isDestroyed && file.page === page) {
        const job = state.jobs.shift()!
        setUploading(job.file.id)
        try { await sendFile(job.file,editor,job.retry) }
        catch (err) {
          if (state.alive) setNotice('文件尚未插入。'+(err instanceof Error ? err.message : '请重试上传。'))
        }
      }
    } finally {
      state.busy=false
      if (state.alive) setUploading('')
    }
  }
  function queueFiles(input:File[], position:number | FilePosition, kind?:PendingFile['kind'], pasted?: PasteFile[]) {
    if (!editor || readOnly || !input.length) return
    if (!page) { setNotice(unavailable); return }
    // The cursor may have moved while the native file chooser was open.
    const {pos,anchor:target,trigger} = typeof position === 'number' ? {pos:position} : position
    const anchor = target ?? currentBlock(editor.view,editor.state.doc.resolve(pos)).node?.attrs.id
    const entries = input.map((file,i) => ({
      placeholder:pasted?.[i].placeholder, alt:pasted?.[i].alt, compareId:pasted?.[i].compareId,
      page, at:Date.now(), id:uuid(), file, kind:kind ?? (file.type.startsWith('image/') ? 'image' as const : 'attachment' as const),
      // The first selected file owns the command. The rest follow its mapped position.
      anchor, trigger:i===0 ? trigger : undefined,
    }))
    // Register every insertion point immediately. IndexedDB serializes writes
    // to this store, so newly persisted files are queued in selection order.
    const {epoch} = state
    for (const p of entries) {
      editor.view.dispatch(editor.state.tr.setMeta(pendingKey,{id:p.id,pos}))
      void storeFile(p).then(()=>{
        if (!state.alive || editor.isDestroyed || p.page !== page) return
        setFiles(old=>old.some(item=>item.id===p.id) ? old : [...old,p])
        if (epoch===state.epoch) void enqueue(p)
      },()=>{
        if (!state.alive || editor.isDestroyed || p.page !== page) return
        editor.view.dispatch(editor.state.tr.setMeta(pendingKey,{id:p.id}))
        setNotice('无法暂存文件「'+p.file.name+'」，请检查本机存储空间后重新选择。')
      })
    }
  }

  async function remove(p: PendingFile) {
    if (readOnly || state.busy || p.page !== page) return
    try {
      await removePending(p)
      if (state.alive && editor?.isEditable && !editor.isDestroyed) {
        const marker = markerRange(p,editor.view)
        if (marker && marker.from < marker.to) editor.commands.deleteRange(marker)
      }
    } catch (error) { if (state.alive) setNotice(String(error)) }
  }
  function retry(p: PendingFile) {
    if (!readOnly && !state.busy) void enqueue(p,true)
  }
  return {uploader,pickFiles,acceptFiles,queueFiles,scope,page,pageId:context.pageId,
    files:files.filter(p=>p.page === page),uploading,remove,retry}
}
