import { useEffect, useState } from 'react'
import { download } from '../assets'
import { recoverableFiles, storeFile, type PendingFile } from './files'
import { Icon } from './icons'
import type { useFileQueue } from './useFileQueue'

type Queue = ReturnType<typeof useFileQueue>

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

export function RecoverFiles({page,pageId}: {page:string; pageId:string}) {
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
