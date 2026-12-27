import { useCallback, useState, type FormEvent } from 'react'
import type { Modal } from '../Dialog'
import { feature } from '../feature'
import { api } from '../http'
import type { Page, Snapshot } from '../model'
import { useRequest } from '../useRequest'
import type { PageInput } from './creation'

const Preview = feature('来源预览', () => import('../VersionPreview'))

type Props = {
  modal: Modal
  pages: Page[]
  busy: boolean
  close: () => void
  submit: (input: PageInput) => void
}

export default function NewPage({modal, pages, busy, close, submit}: Props) {
  const copy = modal.type === 'copy' ? modal.page : undefined
  const templates = pages.filter(item => item.isTemplate && !item.deletedAt)
  const [sourceId, setSourceId] = useState(copy?.id ?? '')
  const load = useCallback(async (signal: AbortSignal) => {
    if (!sourceId) return
    const source = await api<Snapshot>('pages/' + sourceId, 'GET', undefined, signal)
    if (source.id !== sourceId || source.deletedAt || (!copy && !source.isTemplate))
      throw Error('来源页面不可用，请重新选择模板。')
    return source
  }, [sourceId, copy])
  const {data: source, error, refresh} = useRequest(load)
  const disabled = busy || (!!sourceId && !source)
  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled) return
    const title = String(new FormData(event.currentTarget).get('title') ?? '').trim()
    submit({title, parentId: copy ? copy.parentId : modal.parentId, source,
      fromTemplate: !!source && !copy, linkChild: !!modal.insertChild})
  }

  return <form onSubmit={confirm}>
    <label>页面名称
      <input required name="title" maxLength={300} autoFocus placeholder="输入页面名称"
        defaultValue={copy ? copy.title.slice(0, 296) + '（副本）' : ''} />
    </label>
    {!copy && (templates.length > 0 || sourceId) && <label>个人模板
      <select value={sourceId} onChange={event => setSourceId(event.target.value)} disabled={busy}>
        <option value="">空白页</option>
        {templates.map(template => <option key={template.id} value={template.id}>{template.title}</option>)}
      </select>
    </label>}
    {sourceId && <>
      {error ? <p role="alert">{error}</p> : source ? <>
        <p>预览「{source.title}」已保存的第 {source.version} 版，不含本机未同步的更改。</p>
        <Preview key={source.id + '/' + source.version} doc={source.doc} readOnly label="来源正文预览" />
      </> : <p role="status">正在读取最新版本…</p>}
      <button type="button" disabled={busy} onClick={refresh}>刷新预览</button>
    </>}
    {modal.insertChild && <p>创建后在当前段落插入子页链接。撤销链接会保留子页。</p>}
    <footer>
      <button type="button" onClick={close}>取消</button>
      <button className="ws-primary" disabled={disabled}>{copy ? '创建副本' : '创建'}</button>
    </footer>
  </form>
}
