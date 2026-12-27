import { useCallback, useState, type FormEvent } from 'react'
import { api } from '../http'
import { message as errorText } from '../Participation'
import { isId } from '../links'
import type { Page, SiteScope } from '../model'
import { useRequest } from '../useRequest'
import { ShareList, type Grant } from './ShareList'
import './sharing.css'

type Props = { userId: string; instanceId?: string; page?: Page }
type Overview = SiteScope & { enabled: boolean; admin: boolean; activeCount: number; shares: Grant[] }
type Reader = { username: string; password: string }
type Panel = 'overview' | 'disable' | 'create'

export default function ShareManager({ userId, instanceId, page }: Props) {
  const load = useCallback(async (signal: AbortSignal) => {
    const path = page ? 'sharing?pageId=' + encodeURIComponent(page.id) : 'sharing'
    const result = await api<Overview>(path, 'GET', undefined, signal)
    // The account may have changed in another tab or the site may have been restored.
    if (result.userId !== userId || !isId(result.instanceId) || ((page || instanceId) && result.instanceId !== instanceId))
      throw Error('账号或站点已变化，请刷新后重试。')
    if (typeof result.enabled !== 'boolean' || typeof result.admin !== 'boolean' ||
        !Number.isSafeInteger(result.activeCount) || !Array.isArray(result.shares) ||
        !result.shares.every(s => isId(s.id) && typeof s.username === 'string' && Number.isFinite(Date.parse(s.expiresAt))))
      throw Error('分享信息不完整，请刷新后重试。')
    return result
  }, [userId, instanceId, page])
  const { data, error, refresh } = useRequest(load)
  const [panel, setPanel] = useState<Panel>('overview')
  const [username, setUsername] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')

  if (error) return <p role="alert" className="ws-notice">{error}<button onClick={refresh}>重试</button></p>
  if (!data) return <p role="status">正在读取分享权限…</p>

  const scope = { baseUserId: userId, baseInstanceId: data.instanceId }
  function show(next: Panel) {
    setProblem('')
    setPanel(next)
  }

  async function submit(task: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setProblem('')
    try { await task() }
    catch (err) { setProblem(errorText(err)) }
    finally { setBusy(false) }
  }

  function change(path: string, method: 'POST' | 'PUT' | 'DELETE', fields = {}) {
    void submit(async () => {
      await api(path, method, { ...fields, ...scope })
      setUsername('')
      show('overview')
      refresh()
    })
  }

  function grant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const hours = Number(new FormData(event.currentTarget).get('hours'))
    if (page) change('pages/' + page.id + '/shares', 'POST', { username: username.trim(), hours })
  }

  const overview = panel === 'overview'
  return <div className="share-manager">
    {overview && <p>这里只管理指定账号的阅读权限。免登录链接请到「分享与协作」单独关闭。</p>}
    {problem && <p role="alert" className="ws-notice">{problem}</p>}
    {panel === 'disable' && <>
      <h3>关闭此账号的全部只读分享？</h3>
      <p>将撤销所有页面的 {data.activeCount} 项有效授权。重新开启后，原链接仍会失效。已下载的内容无法收回。</p>
      <footer>
        <button disabled={busy} onClick={() => show('overview')}>取消</button>
        <button className="ws-primary ws-destructive" disabled={busy}
          onClick={() => change('sharing', 'PUT', { enabled: false, confirm: true })}>确认关闭并撤销</button>
      </footer>
    </>}
    {panel === 'create' && data.admin && (
      <NewReader busy={busy} back={name => {
        if (name) setUsername(name)
        show('overview')
      }} create={(name, created) => submit(async () => {
        const reader = await api<Reader>('sharing/readers', 'POST', { ...scope, username: name })
        if (reader.username !== name || !reader.password) throw Error('未收到完整的账号信息，请核对后重试。')
        created(reader)
      })} />
    )}
    {overview && !data.enabled && <>
      <h3>此账号尚未开启只读分享</h3>
      <p>开启后，仍需逐页指定读者账号和有效期。分享链接仅供获授权的账号登录后在线阅读。</p>
      <footer><button className="ws-primary" disabled={busy}
        onClick={() => change('sharing', 'PUT', { enabled: true })}>开启分享</button></footer>
    </>}
    {overview && data.enabled && <>
      {page ? <>
        <h3>「{page.title}」</h3>
        <p>指定账号可在线阅读最新已保存的正文及其附件，不含子页、历史版本和本机草稿。撤销后无法收回已下载的内容。</p>
        <form onSubmit={grant}>
          <div className="share-fields">
            <label>读者账号
              <input required autoComplete="off" placeholder="输入现有账号" maxLength={100} disabled={busy}
                value={username} onChange={event => setUsername(event.target.value)} />
            </label>
            <label>有效期
              <select name="hours" defaultValue="24" disabled={busy}>
                <option value="1">1 小时</option>
                <option value="24">1 天</option>
                <option value="168">7 天</option>
                <option value="720">30 天</option>
              </select>
            </label>
          </div>
          <footer>
            {data.admin && <button type="button" disabled={busy} onClick={() => show('create')}>新建只读账号</button>}
            <button className="ws-primary" disabled={busy || !username.trim()}>授权阅读</button>
          </footer>
        </form>
        <ShareList grants={data.shares} disabled={busy} refresh={refresh}
          revoke={id => change('sharing/' + id, 'DELETE')} />
      </> : <p>已开启只读分享。打开页面后，点“更多操作 → 只读分享”指定读者、复制链接或撤销单项授权。</p>}
      <div className="ws-history-intro share-total">
        <span>指定账号只读分享共 {data.activeCount} 项有效授权</span>
        <button disabled={busy} onClick={() => show('disable')}>关闭分享</button>
      </div>
    </>}
  </div>
}

// Keep the issued password only inside this temporary view.
function NewReader({ busy, create, back }: {
  busy: boolean; create: (name: string, created: (reader: Reader) => void) => void; back: (name?: string) => void
}) {
  const [reader, setReader] = useState<Reader>()
  if (reader) return <>
    <h3>已创建只读账号「{reader.username}」</h3>
    <label>登录密码
      <input readOnly autoComplete="off" value={reader.password} onFocus={e => e.target.select()} />
    </label>
    <p>请保存登录密码，只显示一次。请将密码与链接分开发送。密码丢失时，撤销旧授权并新建账号。</p>
    <footer><button className="ws-primary" onClick={() => back(reader.username)}>已保存密码</button></footer>
  </>
  return <form onSubmit={event => {
    event.preventDefault()
    create(String(new FormData(event.currentTarget).get('name')).trim(), setReader)
  }}>
    <label>新账号名称
      <input name="name" required maxLength={100} autoFocus autoComplete="off" disabled={busy} />
    </label>
    <p>新账号仅能阅读获授权的页面。创建账号后，还需要单独授权。</p>
    <footer>
      <button type="button" disabled={busy} onClick={() => back()}>取消</button>
      <button className="ws-primary" disabled={busy}>创建账号</button>
    </footer>
  </form>
}
