import { useRef, useState } from 'react'

export type Grant = { id: string; username: string; expiresAt: string; lastAccessAt?: string }
type Props = {
  grants: Grant[]; disabled: boolean; refresh: () => void; revoke: (id: string) => void
}
const date = (value: string) => new Date(value).toLocaleString('zh-CN', {hour12: false})

function ShareRow({ item, disabled, revoke }: Pick<Props, 'disabled' | 'revoke'> & { item: Grant }) {
  const input = useRef<HTMLInputElement>(null)
  const [notice, setNotice] = useState('')
  const url = location.origin + '/s/' + item.id
  async function copy() {
    try {
      await navigator.clipboard.writeText(url)
      setNotice('已复制链接')
    } catch {
      input.current?.focus()
      input.current?.select()
      setNotice('请手动复制链接。')
    }
  }
  return <li className="share-row">
    <strong>{item.username}</strong>
    <small>{date(item.expiresAt)} 到期{item.lastAccessAt && ' · 上次访问 ' + date(item.lastAccessAt)}</small>
    <input aria-label="分享链接" ref={input} value={url} readOnly onFocus={event => event.target.select()} />
    <footer>
      <span role="status">{notice}</span>
      <button onClick={copy} disabled={disabled}>复制链接</button>
      <button className="ws-danger" disabled={disabled} onClick={() => revoke(item.id)}>撤销授权</button>
    </footer>
  </li>
}

export function ShareList({ grants, disabled, refresh, revoke }: Props) {
  return <section className="share-list">
    <div className="ws-history-intro">
      <h3>本页有效授权（{grants.length}）</h3>
      <button onClick={refresh} disabled={disabled}>刷新列表</button>
    </div>
    {!!grants.length && <ul>
      {grants.map(item => <ShareRow key={item.id} item={item} disabled={disabled} revoke={revoke} />)}
    </ul>}
  </section>
}
