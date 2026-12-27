import type { FormEvent } from 'react'
import type { Modal } from './Dialog'
import type { Page } from './model'
import type { PageChange } from './usePageTree'

type Props = {
  modal: Modal
  pages: Page[]
  ancestors: (page: Page) => Page[]
  busy: boolean
  close: () => void
  onSubmit: (change: PageChange) => void
}

export default function PageDialog({ modal, pages, ancestors, busy, close, onSubmit }: Props) {
  const { type, page } = modal
  if (type === 'trash') {
    const removed = pages.filter(item => item.deletedAt)
    return (
      <div className="ws-list">
        {removed.length ? removed.map(item => (
          <div key={item.id}>
            <span>{item.title}</span>
            <button disabled={busy} onClick={() => onSubmit({ type: 'restore', id: item.id })}>恢复页面</button>
          </div>
        )) : <p>回收站为空</p>}
      </div>
    )
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const title = String(form.get('title') || '').trim()
    if (!page) return
    const id = page.id
    if (type === 'delete') onSubmit({ type, id })
    if (type === 'rename') onSubmit({ type, id, title })
    if (type === 'move') onSubmit({ type, id, parentId: String(form.get('parentId') || '') || null })
  }

  const live = pages.filter(item => !item.deletedAt)
  const descendant = (item: Page) => ancestors(item).some(parent => parent.id === page?.id)
  return (
    <form onSubmit={submit}>
      {type === 'rename' && (
        <label>
          页面名称
          <input required maxLength={300} name="title" defaultValue={page?.title} autoFocus placeholder="输入页面名称" />
        </label>
      )}
      {type === 'move' && (
        <label>
          上级页面
          <select name="parentId" defaultValue={page?.parentId || ''}>
            <option value="">工作区根目录</option>
            {live.filter(item => item.id !== page?.id && !descendant(item)).map(item => (
              <option key={item.id} value={item.id}>
                {[...ancestors(item), item].map(p => p.title).join(' / ')}
              </option>
            ))}
          </select>
        </label>
      )}
      {type === 'delete' && <p>将「{page?.title}」及 {live.filter(descendant).length} 个子页面移到回收站？</p>}
      <footer>
        <button type="button" onClick={close}>取消</button>
        <button className={type === 'delete' ? 'ws-primary ws-destructive' : 'ws-primary'} disabled={busy}>
          {type === 'delete' ? '移到回收站' : '确定'}
        </button>
      </footer>
    </form>
  )
}
