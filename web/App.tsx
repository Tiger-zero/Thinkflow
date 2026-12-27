import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { api, HttpError, read, store, type OnlineUser, type User } from './data'
import { beginPageSession, endPageSession, offlineIdentityMatches } from './pageCache'
import { Brand, Tool } from './Controls'
import { feature } from './feature'
import writing from './writing.svg?inline'

const loading = (
  <main className="ws-loading">
    <Brand />
    <p role="status">正在打开工作区…</p>
  </main>
)
const Workspace = feature('工作区', () => import('./Workspace'), loading)

export function Welcome({ children }: { children: ReactNode }) {
  return (
    <main className="ws-login">
      <Brand />
      <div className="ws-login-content">
        <img className="ws-writing" src={writing} alt="" />
        {children}
      </div>
    </main>
  )
}
export function Login({ initialSetup = false, connected, title = '登录文档工作区' }: { initialSetup?: boolean; title?: string; connected: () => Promise<void> }) {
  const [error, setError] = useState(''),
    [setup, setSetup] = useState(initialSetup),
    [showPassword, setShowPassword] = useState(false),
    [busy, setBusy] = useState(false)
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    const username = String(data.get('username')).trim()
    const password = String(data.get('password'))
    if (!username) return setError('请输入账号')
    if (setup && password !== data.get('confirmation')) return setError('两次输入的密码不一致')
    setBusy(true)
    setError('')
    let created = false
    try {
      if (setup) {
        await api('setup', 'POST', { username, password, token: String(data.get('token')).trim() })
        created = true
      }
      await api('login', 'POST', { username, password })
      await connected()
    } catch (e) {
      if (created || (setup && e instanceof HttpError && e.status === 409)) {
        setSetup(false)
        setShowPassword(false)
        setError('工作区已初始化，请使用管理员账号登录。')
      } else if (e instanceof HttpError) {
        setError(e.status === 401 ? '账号或密码有误，请重新输入' :
          e.status === 429 ? '请求过于频繁，请稍后重试。' : e.message)
      } else setError('连接中断，请刷新页面确认工作区状态。')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Welcome>
      <h1>{setup ? '创建首个管理员' : title}</h1>
      {setup && (
        <p className="ws-setup-hint" id="setup-tip">
          从 Docker 的 <strong>app</strong> 容器日志中复制「Thinkflow 首次初始化码」。如已配置自定义初始化码，请使用该值。
        </p>
      )}
      <form key={setup ? 'setup' : 'login'} onSubmit={submit}>
        {setup && (
          <label>
            初始化码
            <input type="password" name="token" autoComplete="off" placeholder="粘贴一次性初始化码"
              required autoFocus aria-describedby="setup-tip" />
          </label>
        )}
        <label>
          账号
          <input name="username" autoComplete="username" placeholder="请输入账号" required autoFocus={!setup} maxLength={100} />
        </label>
        <div className="ws-password">
          <label htmlFor="password">密码</label>
          <input id="password" name="password" autoComplete={setup ? 'new-password' : 'current-password'}
            type={showPassword ? 'text' : 'password'} placeholder={setup ? '至少 12 个字符' : '请输入密码'}
            required minLength={setup ? 12 : undefined} maxLength={1024} />
          <Tool name={showPassword ? 'hidden' : 'eye'} label={showPassword ? '隐藏密码' : '显示密码'}
            click={() => setShowPassword((visible) => !visible)} />
        </div>
        {setup && (
          <label>
            确认密码
            <input type="password" name="confirmation" autoComplete="new-password" required
              placeholder="再次输入密码" maxLength={1024} />
          </label>
        )}
        {error && <p role="alert">{error}</p>}
        <button className="ws-primary" disabled={busy}>
          {setup ? (busy ? '正在创建…' : '创建管理员') : (busy ? '正在登录…' : '登录')}
        </button>
      </form>
    </Welcome>
  )
}
export function ReaderExit({ onExit }: { onExit: () => void }) {
  const [busy,setBusy] = useState(false)
  const [failed,setFailed] = useState(false)
  async function logout() {
    setBusy(true)
    try {
      await api('logout','POST')
      await endPageSession()
      onExit()
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return <>
    {failed && <p role="alert">未能退出，请联网重试。</p>}
    <button type="button" className="ws-primary" disabled={busy} onClick={logout}>退出登录</button>
  </>
}

type Session = User & { reader?: boolean }
export default function App({ prepareOffline }: { prepareOffline: () => void }) {
  const [user, setUser] = useState<Session | null | undefined>(),
    [setup, setSetup] = useState(false),
    [expired, setExpired] = useState(false),
    [warning, setWarning] = useState(false),
    [failure, setFailure] = useState('')
  const bootstrap = useCallback(async () => {
    setFailure('')
    const connect = (user: User, offline = false) => {
      setExpired(false)
      setWarning(false)
      beginPageSession(user, () => setExpired(true), () => setWarning(true), offline)
      setUser(user)
    }
    try {
      const { id, username, instanceId, reader } = await api<OnlineUser & Session>('me')
      if (reader) {
        await endPageSession()
        setUser({ id, username, reader })
        return
      }
      // Persist identity only. Template capabilities are checked online per operation.
      const u: User = { id, username, instanceId }
      setSetup(false)
      connect(u)
      prepareOffline()
      if (u.instanceId) await store([['identity', u]]).catch(() => {})
    } catch (e) {
      if (e instanceof HttpError && e.status === 401) {
        await endPageSession()
        try {
          const { required } = await api<{ required: boolean }>('setup')
          setSetup(required)
          setUser(null)
        } catch {
          setFailure('暂时无法确认工作区状态，请检查服务后重试。')
        }
        return
      }
      const cached = e instanceof TypeError && (await read<User>('identity').catch(() => undefined))
      if (cached && offlineIdentityMatches(cached)) connect(cached, true)
      else setFailure('无法连接工作区，请检查网络后重试。')
    }
  }, [prepareOffline])
  useEffect(() => {
    void bootstrap()
  }, [bootstrap])
  if (failure)
    return (
      <Welcome>
        <h1>暂时无法打开工作区</h1>
        <p role="alert">{failure}</p>
        <button className="ws-primary" onClick={bootstrap}>重试</button>
      </Welcome>
    )
  if (user === undefined) return loading
  if (!user) return <Login initialSetup={setup} connected={bootstrap} />
  if (user.reader) return <Welcome>
    <h1>请打开收到的分享链接</h1>
    <p>当前账号仅可在线阅读已获授权的页面。</p>
    <ReaderExit onExit={() => setUser(null)} />
  </Welcome>
  return <Workspace key={user.id} user={user} expired={expired} cacheWarning={warning} signout={() => setUser(null)} />
}
