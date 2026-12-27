import { useLayoutEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import Dialog from '../Dialog'
import { referenceHref } from '../links'
import { loadReference, referenceError, unavailableTarget } from '../references/target'
import SearchDialog, { type SearchSource } from '../search/SearchDialog'
import type { Hit } from '../search/local'
import { commitLink, currentLink, referenceLabel, type LinkTarget } from './references'
import { validHref } from './schema'
import { blockOffset, containsBlock } from './sections'

type Props = SearchSource & {
  editor: Editor
  pageId: string
  target: LinkTarget & { href?: string }
  close: () => void
}
const titles = { address: '编辑链接', page: '选择页面', block: '选择内容块' }

export default function LinkDialog({ editor, pageId, target, close, ...source }: Props) {
  const [mode, setMode] = useState(target.mode)
  const [address, setAddress] = useState(target.href ?? '')
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(false)
  const request = useRef<AbortController | null>(null)

  useLayoutEffect(() => {
    const validate = () => { if (!currentLink(editor, pageId, target)) close() }
    validate()
    editor.on('transaction', validate)
    // Back/forward can change the route before the next writer is ready.
    window.addEventListener('popstate', close)
    return () => {
      editor.off('transaction', validate)
      window.removeEventListener('popstate', close)
    }
  }, [editor, pageId, target, close])
  useLayoutEffect(() => () => request.current?.abort(), [])

  function changeMode(next: LinkTarget['mode']) {
    setMode(next)
    setError('')
  }
  function apply(href: string, label?: string) {
    if (href && !validHref(href)) {
      setError('请输入 http、https、邮件地址链接或内部章节链接。')
      return
    }
    commitLink(editor, pageId, target, href, label)
    close()
  }
  async function select(hit: Hit) {
    if (checking) return
    if (!!hit.blockId !== (mode === 'block')) {
      setError(unavailableTarget)
      return
    }
    const controller = new AbortController()
    request.current = controller
    setChecking(true)
    setError('')
    try {
      const visible = source.pages.some(page => page.id === hit.pageId && !page.deletedAt)
      const { page } = await loadReference(source.userId, source.instanceId, hit.pageId, visible, controller.signal)
      if (controller.signal.aborted) return
      // The current page can have unsaved changes since the search index was built.
      if (hit.blockId && (hit.pageId === pageId
        ? blockOffset(editor.state.doc, hit.blockId) === null
        : !containsBlock(page.doc.content, hit.blockId))) {
        setError(unavailableTarget)
        return
      }
      apply(referenceHref(pageId, page.id, hit.blockId), referenceLabel({ ...hit, title: page.title }))
    } catch (error) {
      if (!controller.signal.aborted) setError(referenceError(error))
    } finally {
      if (!controller.signal.aborted) setChecking(false)
    }
  }

  return <Dialog title={titles[mode]} close={close}>
    {error && <p role="alert" className="ws-notice">{error}</p>}
    {mode === 'address' ? <form onSubmit={event => {
      event.preventDefault()
      apply(address.trim())
    }}>
      <label>链接地址<input autoFocus value={address} onChange={event => setAddress(event.target.value)} placeholder="https:// 或 /p/…#b-…"/></label>
      <footer>
        <button type="button" onClick={() => changeMode('page')}>选择页面</button>
        <button type="button" onClick={() => changeMode('block')}>选择内容块</button>
        <button type="button" onClick={close}>取消</button>
        <button className="ws-primary">应用</button>
      </footer>
    </form> : <>
      <div inert={checking}>
        <SearchDialog {...source} fixedScope={mode === 'page' ? 'title' : 'body'} onSelect={select} />
      </div>
      {checking && <p role="status">正在确认引用目标…</p>}
      <footer>
        {target.mode === 'address' && <button type="button" disabled={checking} onClick={() => changeMode('address')}>返回编辑链接</button>}
        <button type="button" onClick={close}>取消</button>
      </footer>
    </>}
  </Dialog>
}
