import {useState} from 'react'
import type {Editor} from '@tiptap/core'
import type {Page} from '../data'
import Dialog from '../Dialog'
import Search from '../Search'
import {localHref,referenceHref} from '../links'
import {validHref} from './schema'
import {commitLink,referenceLabel,type LinkTarget} from './references'

type Props = {
  editor: Editor
  target: LinkTarget
  pageId: string
  userId: string
  pages: Page[]
  recent: string[]
  ancestors: (page: Page) => Page[]
  close: () => void
}

export function LinkDialog({editor,target,pageId,userId,pages,recent,ancestors,close}: Props) {
  const [address,setAddress]=useState(() => String(editor.getAttributes('link').href || ''))
  const [picking,setPicking]=useState(false)
  const [error,setError]=useState('')
  function apply(href:string, label:string) {
    if (!commitLink(editor,pageId,target,href,label)) return setError('正文或选区已变化，请关闭后重新选择。')
    close()
  }
  return <Dialog title="编辑链接" close={close}>
    {picking ? <>
      <button type="button" onClick={()=>setPicking(false)}>返回输入地址</button>
      <Search initialQuery="" currentId={pageId} userId={userId} pages={pages} recent={recent} ancestors={ancestors}
        onPick={hit=>apply(referenceHref(pageId,hit.pageId,hit.blockId),referenceLabel(hit))}/>
    </> : <form onSubmit={e=>{
      e.preventDefault()
      const url=address.trim()
      if (url && !validHref(url)) return setError('请输入 http、https、邮件地址链接或内部章节链接。')
      apply(localHref(url,location.origin),url)
    }}>
      <label>链接地址<input autoFocus value={address} onChange={e=>setAddress(e.target.value)} placeholder="https:// 或 /p/…#b-…"/></label>
      <button type="button" onClick={()=>{setError('');setPicking(true)}}>选择页面或内容块</button>
      <footer><button type="button" onClick={close}>取消</button><button className="ws-primary">应用</button></footer>
    </form>}
    {error && <p role="alert" className="ws-notice">{error}</p>}
  </Dialog>
}
