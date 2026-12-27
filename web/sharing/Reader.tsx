import { Login, ReaderExit, Welcome } from '../App'
import { Brand } from '../Controls'
import { feature } from '../feature'
import { clearOfflineIdentity } from '../storage'
import { useReader } from './ReaderAccess'
import './reader.css'

const ReaderDocument = feature('分享正文', () => import('./ReaderDocument'))

export default function Reader({id}: {id: string}) {
  const {view, reload} = useReader(id)
  if (view.status === 'login') return <Login title="登录后阅读分享页" connected={async () => {
    await clearOfflineIdentity().catch(() => {})
    reload()
  }} />
  if (view.status === 'loading') return <main className="ws-loading" role="status">正在核对阅读权限…</main>
  if (view.status !== 'page') return <Welcome>
    <h1>暂时无法阅读</h1>
    <p role="alert">{view.status === 'denied' ? '分享已失效，或当前账号无权查看。'
      : view.status === 'offline' ? '当前离线，分享内容仅可在线查看。' : '无法确认阅读权限，请联网重试。'}</p>
    {view.status === 'denied' ? <ReaderExit onExit={reload} /> :
      <button className="ws-primary" onClick={reload}>重试</button>}
  </Welcome>

  const {page} = view
  return <main className="shared-reader">
    <header>
      <Brand />
      <span className="reader-name" title={page.username}>{page.username}</span>
      <ReaderExit onExit={reload} />
    </header>
    <article>
      <div className="reader-info">
        <strong>只读分享</strong>
        <span>第 {page.version} 版</span>
        <time dateTime={page.expiresAt}>{new Date(page.expiresAt).toLocaleString('zh-CN')} 到期</time>
      </div>
      <h1>{page.title}</h1>
      <ReaderDocument share={id} doc={page.doc} />
    </article>
  </main>
}
