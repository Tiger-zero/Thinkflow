import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import BackupNotice from './BackupNotice'
import type { Editor as TiptapEditor } from '@tiptap/core'
import { Tool } from './Controls'
import Dialog, { type Modal } from './Dialog'
import { feature } from './feature'
import Sidebar from './Sidebar'
import { Writer } from './data'
import { api, errorText } from './http'
import { upload } from './assets'
import type { Draft, Page, User } from './model'
import { store } from './storage'
import { loadSnapshot, snapshotKey } from './snapshot'
import type { PanelState } from './references/Panel'
import { referenceError, unavailableTarget, type ReferenceTarget } from './references/target'
import { pagePath } from './links'
import { ConflictDialog, RecoveryDialog, SaveAlerts, SaveStatus } from './DraftControls'
import PageDialog from './PageDialog'
import NewPage from './pages/NewPage'
import { CreationNotice, SourceActions, TimeZone } from './pages/PageActions'
import { usePageCreation } from './pages/usePageCreation'
import type { PageInput } from './pages/creation'
import { captureReadingPosition, DocumentStats, useLocalFlag } from './Reading'
import { usePageTree, type PageChange } from './usePageTree'
import SearchDialog from './search/SearchDialog'
import { Icon, PageIcon } from './icons'
import writing from './writing.svg?inline'

const Editor = feature(
  '编辑器',
  () => import('./Editor'),
  <p className="ws-loading" role="status">正在加载编辑器…</p>,
)
const Exchange = feature('导入与导出', () => import('./Exchange'))
const ReferencePanel = feature('引用', () => import('./references/Panel'),
  <div className="ref-panel" role="status">正在读取引用…</div>)
const VersionHistory = feature('版本历史', () => import('./VersionHistory'))
const Retention = feature('历史版本保留', () => import('./Retention'))
const Backups = feature('备份与恢复', () => import('./Backups'))
const ShareManager = feature('只读分享', () => import('./sharing/ShareManager'))

type OpenOptions = {
  selectedDraft?: string
  afterRestore?: boolean
  canSwitch?: () => boolean
}
const noWriter = () => () => {}

export default function Workspace({ user, signout }: { user: User; signout: () => Promise<void> }) {
  const { pages, livePages, recent, remember, ancestors, pagesList, updatePage } = usePageTree(user.id)
  const [active, setActive] = useState<Writer>(),
    [restoring, setRestoring] = useState<Writer>(),
    [reloadId, setReloadId] = useState<string>()
  const [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [modal, setModal] = useState<Modal>(),
    [menu, setMenu] = useState('')
  const modalRef = useRef(modal)
  useLayoutEffect(() => { modalRef.current = modal }, [modal])
  const [drafts, setDrafts] = useState<Draft[]>([]),
    [busy, setBusy] = useState(false),
    [online, setOnline] = useState(navigator.onLine)
  const [mobile, setMobileNav] = useState(false),
    [mobileOutline, setMobileOutline] = useState(false),
    [leftClosed, setLeftClosed] = useState(false),
    [desktopOutline, setDesktopOutline] = useState(true),
    [focus, setFocus] = useState(false)
  const [pinned, togglePinned] = useLocalFlag('thinkflow-toolbar')
  const [wide, toggleWide] = useLocalFlag('thinkflow-wide')
  const [protectedMode, toggleProtection] = useLocalFlag('thinkflow/' + user.id + '/reading')
  const [numbered, toggleNumbers] = useLocalFlag('thinkflow/' + user.id + '/numbering')
  const [jump, setJump] = useState<{ id: string; seq: number }>()
  const [mobileRead, setMobileRead] = useState(() => matchMedia('(max-width: 760px)').matches)
  const [panel, setPanel] = useState<PanelState>()
  const [childResult, setChildResult] = useState<{ id: string; inserted: boolean }>()
  const locked = protectedMode || !!restoring
  const readOnly = mobileRead || locked
  const writers = useRef(new Map<string, Writer>()),
    activeRef = useRef<Writer | undefined>(undefined),
    request = useRef(0)
  const restorePosition = useRef<(() => void) | undefined>(undefined)
  const editorRef = useRef<TiptapEditor | null>(null)
  const rememberReadingPosition = useCallback(() => {
    restorePosition.current = captureReadingPosition()
  }, [])
  const closeOutline = useCallback(() => {
    if (mobileRead) setMobileOutline(false)
    else {
      rememberReadingPosition()
      setDesktopOutline(false)
    }
  }, [mobileRead, rememberReadingPosition])

  // Ordinary edits update only the status and alerts. Dialogs read the live
  // document, while a baseline swap must remount the editor immediately.
  const needsDocument = modal && ['exchange', 'history', 'compare', 'recover', 'search', 'stats'].includes(modal.type)
  useSyncExternalStore(active?.subscribe ?? noWriter, () => needsDocument ? active?.getRevision() : active?.initialKey)

  useLayoutEffect(() => {
    restorePosition.current?.()
    restorePosition.current = undefined
  }, [leftClosed, desktopOutline, focus, wide, protectedMode, numbered, panel])

  function showPanel(next?: PanelState) {
    if (modal?.type !== 'search') rememberReadingPosition()
    if (!next && !readOnly) {
      document.querySelector<HTMLElement>('.ws-document .editor-prose')?.focus({preventScroll:true})
    }
    setMenu('')
    setMobileOutline(false)
    setModal(undefined)
    setPanel(next)
  }

  function visitReference(target: ReferenceTarget, preview = false) {
    if (preview && !mobileRead && active) showPanel({kind:'preview', target})
    else if (pages.some(page => page.id === target.pageId && page.deletedAt)) {
      setPanel(undefined)
      setError(unavailableTarget)
    } else void open(target.pageId, target.blockId)
  }

  function changeDisplay(toggle: () => void) {
    rememberReadingPosition()
    toggle()
    setMenu('')
  }

  const actionable = async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const close = () => {
    setMenu('')
    setModal(undefined)
  }
  async function open(
    id: string, block?: string, mode: 'push' | 'replace' | 'pop' = 'push',
    { selectedDraft, afterRestore, canSwitch }: OpenOptions = {},
  ) {
    void Editor.preload()
    const counter = ++request.current
    setChildResult(undefined)
    setLoading(true)
    setPanel(undefined)
    setModal(current => current && ['search','history','child','copy','sharing'].includes(current.type) ? undefined : current)
    setMenu('')
    setMobileNav(false)
    setMobileOutline(false)
    setError('')
    let fromCache = false
    try {
      let w = writers.current.get(id)
      // Clean documents are reloaded when revisited so another tab's saves are visible.
      if (!w || selectedDraft || (!w.dirty && activeRef.current !== w)) {
        const key = snapshotKey(user.id, id)
        // After a committed restore the cached snapshot is known to be stale.
        if (afterRestore) await store([[key, undefined]]).catch(() => {})
        const {page, fromCache: cached} = await loadSnapshot(user.id, id, {allowCache: !afterRestore})
        // A second navigation may already have cached a newer snapshot.
        if (counter !== request.current) return
        fromCache = cached
        if (!fromCache) await store([[key, page]]).catch(() => {})
        if (counter !== request.current) return
        const next = await Writer.open(user, page, selectedDraft)
        if (!fromCache) next.checkBaseline()
        if (counter !== request.current || (canSwitch && !canSwitch())) {
          next.stop()
          return
        }
        if (selectedDraft) {
          if (w?.dirty || w?.saving) {
            next.stop()
            throw new Error('请先处理当前页的草稿，再选择要接续的版本。')
          }
          close()
        }
        w?.stop()
        w = next
        w.rememberSession()
        writers.current.set(id, w)
      }
      if (counter !== request.current) return
      if (activeRef.current !== w) {
        w.initial = w.doc
        w.initialOutline = w.doc === w.page.doc ? w.page.outline : undefined
      }
      activeRef.current = w
      setActive(w)
      setReloadId(undefined)
      if (mode !== 'pop') {
        const url = pagePath(id, block)
        if (location.pathname + location.hash !== url)
          history[mode === 'push' ? 'pushState' : 'replaceState']({}, '', url)
      }
      setJump(block ? { id: block, seq: performance.now() } : undefined)
      remember(id)
      const others = await w.others()
      if (counter === request.current) {
        setDrafts(others)
        if (fromCache && !w.dirty && (others.length > 1 || others.some(d => !d.lockProtected))) {
          manage('recover')
        }
      }
      w.schedule()
      return counter === request.current && activeRef.current === w
    } catch (e) {
      if (counter === request.current && !afterRestore) setError(referenceError(e))
    } finally {
      if (counter === request.current) setLoading(false)
    }
  }
  useEffect(() => {
    let live = true
    void pagesList()
      .then(async (all) => {
        if (!live) return
        const deep = location.pathname.match(/^\/p\/([^/]+)\/?$/)?.[1]
        const id =
          deep ||
          recent.find((id) => all.some((p) => p.id === id && !p.deletedAt)) ||
          all.find((p) => !p.deletedAt)?.id
        if (id)
          await open(id, location.hash.startsWith('#b-') ? location.hash.slice(3) : undefined, 'replace')
        else setLoading(false)
      })
      .catch((e) => {
        setError(String(e))
        setLoading(false)
      })
    const move = () => {
      const id = location.pathname.split('/')[2]
      if (id) void open(id, location.hash.slice(3) || undefined, 'pop')
    }
    const connection = () => {
      setOnline(navigator.onLine)
      if (navigator.onLine) writers.current.forEach((w) => w.schedule(0))
    }
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      if (document.querySelector('dialog[open]')) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        manage('search')
      }
      if (e.key === 'F8') {
        e.preventDefault()
        rememberReadingPosition()
        setMobileOutline(false)
        setMobileNav(false)
        setPanel(undefined)
        setFocus((v) => !v)
      }
      if (e.key === 'Escape') {
        setMenu('')
        setMobileNav(false)
        setMobileOutline(false)
      }
    }
    const media = matchMedia('(max-width: 760px)'),
      resize = () => {
        setMobileRead(media.matches)
        if (media.matches) setPanel(current => current?.kind === 'preview' ? undefined : current)
        setMobileNav(false)
        setMobileOutline(false)
      }
    addEventListener('popstate', move)
    addEventListener('online', connection)
    addEventListener('offline', connection)
    addEventListener('keydown', key)
    media.addEventListener('change', resize)
    return () => {
      live = false
      request.current++
      writers.current.forEach((w) => w.stop())
      removeEventListener('popstate', move)
      removeEventListener('online', connection)
      removeEventListener('offline', connection)
      removeEventListener('keydown', key)
      media.removeEventListener('change', resize)
    }
  }, [])
  useEffect(() => {
    if (!menu) return
    const handler = (e: PointerEvent) => {
      if (!(e.target as Element).closest('[data-ws-menu]')) setMenu('')
    }
    addEventListener('pointerdown', handler)
    return () => removeEventListener('pointerdown', handler)
  }, [menu])
  const manage = (type: Modal['type'], page?: Page, parentId?: string) => {
    // The native modal obscures the reading position while selecting a result.
    if (type === 'search') rememberReadingPosition()
    if (type === 'settings' || (type === 'exchange' && !active)) void creation.refreshSettings()
    setMenu('')
    setModal({ type, page, parentId })
    setError('')
  }
  const creation = usePageCreation(user.id, active?.page.instanceId, pages, pagesList,
    () => { if (modalRef.current === modal) close() })

  function openToday() {
    setMenu('')
    setMobileNav(false)
    void actionable(async () => {
      const navigation = request.current
      const id = await creation.today()
      if (navigation === request.current) await open(id)
    })
  }

  async function create(input: PageInput) {
    const navigation = request.current
    const id = await creation.createPage(input)
    if (navigation !== request.current || modalRef.current !== modal) {
      if (input.linkChild) setChildResult({id, inserted:false})
      return
    }
    close()
    if (input.linkChild) {
      const inserted = modal?.insertChild?.(id, input.title) ?? false
      setChildResult({id, inserted})
      return
    }
    await open(id)
  }
  async function changePage(change: PageChange) {
    await actionable(async () => {
      if (change.type === 'rename' && !change.title) throw new Error('请输入页面名称')
      const all = await updatePage(change)
      if (change.type === 'restore') return
      close()
      const a = activeRef.current
      if (a) {
        const latest = all.find((p) => p.id === a.page.id)
        if (!latest || latest.deletedAt) {
          a.stop()
          writers.current.delete(a.page.id)
          activeRef.current = undefined
          setActive(undefined)
          const next = all.find((p) => !p.deletedAt)
          if (next) await open(next.id)
          else history.replaceState({}, '', '/')
        } else {
          a.page = { ...a.page, ...latest, version: a.version }
        }
      }
    })
  }
  const current = livePages.find((p) => p.id === active?.page.id) || active?.page
  const instanceId = active?.conflict?.instanceId ?? active?.page.instanceId
  async function saveConflictCopy(w: Writer) {
    const seq = w.seq, navigation = request.current
    const copyId = await creation.createPage({
      title: w.page.title + '（草稿副本）', doc: w.copyDraft(location.origin), parentId: w.page.parentId,
    }, true)
    if (navigation !== request.current || activeRef.current !== w) return
    close()
    // The source stays editable during both the POST and the subsequent read.
    const canSwitch = () => {
      if (activeRef.current === w && w.seq === seq) return true
      setError('已创建草稿副本。另存期间的修改仍在原页草稿中，请继续处理。')
      return false
    }
    if (!canSwitch()) return
    const switched = await open(copyId, undefined, 'push', { canSwitch })
    if (!switched) return
    if (writers.current.get(w.page.id) !== w || w.seq !== seq) return
    writers.current.delete(w.page.id)
    await w.discard()
  }
  async function restoreVersion(w: Writer, version: number, key: string) {
    if (w.dirty || w.saving) throw new Error('请先处理未同步草稿。')
    const id = w.page.id
    setRestoring(w)
    try {
      await api('pages/' + id + '/history/' + version + '/restore', 'POST', {
        baseVersion: w.version, baseInstanceId: w.baseInstanceId, key,
      })
      if (activeRef.current !== w) return
      close()
      // A pending upload may have finished while the server was restoring.
      // Let that writer resolve the version conflict instead of discarding it.
      if (w.dirty || w.saving) return
      activeRef.current = undefined
      setActive(undefined)
      writers.current.delete(id)
      w.stop()
      setReloadId(id)
      await open(id, undefined, 'replace', { afterRestore: true })
    } finally {
      setRestoring(undefined)
    }
  }
  const parents = current ? ancestors(current) : []
  const parent = parents.at(-1)
  return (
    <div
      className={
        'ws-app ' +
        (focus ? 'focus-mode ' : '') +
        (pinned ? 'toolbar-pinned ' : '') +
        (wide ? 'wide-mode ' : '') +
        (leftClosed ? 'left-closed ' : '') +
        (mobile ? 'nav-open' : '')
      }
    >
      {mobile && <button className="ws-scrim" aria-label="关闭页面树" onClick={() => setMobileNav(false)} />}
      <Sidebar
        user={user} livePages={livePages} current={current} recent={recent}
        mobile={mobile} hidden={focus || leftClosed} menu={menu} busy={busy} locked={locked}
        setMenu={setMenu} closeMobile={() => setMobileNav(false)}
        open={open} openToday={openToday} manage={manage} ancestors={ancestors} actionable={actionable} pagesList={pagesList}
      />
      <BackupNotice />
      <div className="ws-main">
        <header className="ws-topbar">
          <Tool
            name="tree"
            label="切换页面树"
            click={() => {
              if (mobileRead) setMobileNav((v) => !v)
              else {
                rememberReadingPosition()
                setLeftClosed(!focus && !leftClosed)
                setFocus(false)
              }
            }}
          />
          <nav className="ws-crumb" aria-label="页面路径">
            {!current && <span>工作区</span>}
            {current && (
              <>
                {parents.length > 1 && (
                  <div data-ws-menu className="ws-more">
                    <Tool name="more" label="查看所有上级页面" click={() => setMenu(menu === 'path' ? '' : 'path')} />
                    {menu === 'path' && (
                      <div className="ws-menu">
                        {parents.map((p) => (
                          <button key={p.id} title={p.title} onClick={() => void open(p.id)}>
                            <PageIcon id={p.id} title={p.title} parent />
                            <span>{p.title}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {parent && (
                  <>
                    <button className="ws-parent" title={parent.title} onClick={() => void open(parent.id)}>
                      <PageIcon id={parent.id} title={parent.title} parent />
                      <span>{parent.title}</span>
                    </button>
                    <Icon name="chev" size={16} />
                  </>
                )}
                {!parent && <PageIcon id={current.id} title={current.title} parent={livePages.some(p => p.parentId === current.id)} />}
                <strong title={[...parents, current].map((p) => p.title).join(' / ')} aria-current="page">
                  {current.title}
                </strong>
              </>
            )}
          </nav>
          {active && <SaveStatus writer={active} hasDrafts={drafts.length > 0} />}
          <div className="ws-top-tools">
            {protectedMode && <button className="ws-protected" aria-label="退出阅读保护" title="退出阅读保护"
              onClick={() => changeDisplay(toggleProtection)}><Icon name="eye" /><span>阅读保护</span></button>}
            <Tool name="search" label="搜索" click={() => manage('search')} />
            {active && !mobileRead && (
              <>
                {!readOnly && <Tool name="pin" label={pinned ? '取消固定编辑工具栏' : '固定编辑工具栏'}
                  pressed={pinned} click={togglePinned} />}
                <Tool name="history" label="版本历史" click={() => manage('history')} />
              </>
            )}
            {active && !focus && (mobileRead || !desktopOutline || panel) && (
              <Tool name="outline" label="显示大纲" click={() => {
                setPanel(undefined)
                if (mobileRead) setMobileOutline(true)
                else {
                  rememberReadingPosition()
                  setDesktopOutline(true)
                }
              }} />
            )}
            <Tool
              name="focus"
              pressed={focus}
              label={focus ? '退出专注模式' : '进入专注模式'}
              click={() => {
                rememberReadingPosition()
                setPanel(undefined)
                setFocus((v) => !v)
              }}
            />
            <div data-ws-menu className="ws-more">
              <Tool name="more" label="更多操作" expanded={menu === 'top'} click={() => setMenu(menu === 'top' ? '' : 'top')} />
              {menu === 'top' && (
                <div className="ws-menu">
                  {!locked && <button onClick={() => manage('new')}><Icon name="plus" />新建页面</button>}
                  {!locked && mobileRead && <button disabled={busy} onClick={openToday}><Icon name="calendar" />今日速记</button>}
                  {current && (
                    <>
                      {!locked && <button onClick={() => manage('rename', current)}><Icon name="newPage" />重命名</button>}
                      {!locked && <SourceActions page={current} busy={busy}
                        copy={() => manage('copy', current)}
                        toggle={() => { setMenu(''); void actionable(() => creation.toggleTemplate(current)) }} />}
                      {mobileRead && <button onClick={() => manage('history')}><Icon name="history" />版本历史</button>}
                      {!locked && <button onClick={() => manage('sharing', current)}><Icon name="share" />只读分享</button>}
                      <button onClick={() => manage('exchange')}><Icon name="exchange" />{locked ? '导出文档' : '导入与导出'}</button>
                      <button onClick={() => manage('stats')}><Icon name="stats" />文档统计</button>
                      <button onClick={() => showPanel({kind:'backlinks',target:{pageId:current.id}})}>
                        <Icon name="branches" />反向引用
                      </button>
                      <button onClick={() => changeDisplay(toggleNumbers)}><Icon name="numbering" />{numbered ? '隐藏章节编号' : '显示章节编号'}</button>
                      {!locked && <button onClick={() => changeDisplay(toggleProtection)}><Icon name="eye" />开启阅读保护</button>}
                    </>
                  )}
                  <button onClick={() => changeDisplay(toggleWide)}>
                    <Icon name="width" />{wide ? '标准宽度' : '宽版正文'}
                  </button>
                  <button onClick={() => manage('settings')}><Icon name="settings" />工作区设置</button>
                </div>
              )}
            </div>
          </div>
        </header>
        {error && !modal && (
          <div role="alert" className="ws-notice">
            {error}
            <Tool name="close" label="关闭提示" click={() => setError('')} />
          </div>
        )}
        {!online && <div className="ws-notice">离线模式 · 可继续{readOnly ? '阅读' : '编辑'}已访问的页面</div>}
        {creation.pending.map(item => <CreationNotice key={item.body.key} item={item} disabled={locked || busy}
          retry={() => actionable(async () => {
            const id = await creation.retry(item)
            if (item.endpoint === 'pages' && item.linkChild) setChildResult({id, inserted: false})
            else await open(id)
          })}
          dismiss={() => actionable(() => creation.dismiss(item))} />)}
        {childResult && <div className="ws-notice" role="status">
          {childResult.inserted ? '子页已创建，链接已插入正文。' : '子页已创建，未插入链接。可用 [[ 搜索并插入。'}
          <button onClick={() => void open(childResult.id)}>打开子页</button>
          <Tool name="close" label="关闭子页提示" click={() => setChildResult(undefined)} />
        </div>}
        {active && <SaveAlerts writer={active} busy={busy} readOnly={readOnly}
          compare={() => manage('compare')} saveCopy={() => actionable(() => saveConflictCopy(active))} />}
        {active && drafts.length > 0 && (
          <div className="ws-notice">
            此页还有其他编辑会话的草稿。<button onClick={() => manage('recover')}>找回其他草稿</button>
          </div>
        )}
        {active && current ? (
          <div className="ws-reading-area">
            <main className="ws-document" aria-busy={loading}>
              <Editor
                key={active.page.id + '-' + active.initialKey}
                pageId={active.page.id}
                editorRef={editorRef}
                sessionId={active.session}
                uploadInstanceId={active.baseInstanceId === instanceId ? instanceId : undefined}
                userId={user.id}
                instanceId={instanceId}
                pages={livePages}
                recent={recent}
                onBacklinks={blockId => showPanel({kind:'backlinks',target:{pageId:active.page.id,blockId}})}
                onReference={visitReference}
                onNewChild={insertChild => {
                  setError('')
                  setModal({type: 'child', parentId: active.page.id, insertChild})
                }}
                title={current.title}
                content={active.initial}
                desktopOutline={desktopOutline && !panel}
                mobileOutline={mobileOutline}
                onCloseOutline={closeOutline}
                initialOutline={active.initialOutline}
                onChange={active.editBlocks}
                onUpload={upload}
                readOnly={readOnly}
                numbered={numbered}
                jump={jump}
              />
            </main>
            {panel && <ReferencePanel panel={panel} userId={user.id} instanceId={instanceId} mobile={mobileRead}
              visible={livePages.some(page => page.id === panel.target.pageId)}
              close={() => showPanel()} onOpen={visitReference} onPreview={target => visitReference(target,true)} />}
          </div>
        ) : reloadId && !loading ? (
          <div className="ws-loading" role="alert">
            <p>历史版本已恢复，暂时无法读取最新正文。</p>
            <button className="ws-primary" onClick={() => void open(reloadId, undefined, 'replace', { afterRestore: true })}>
              重新加载页面
            </button>
          </div>
        ) : !loading ? (
          <main className="ws-empty">
            <img className="ws-writing" src={writing} alt="" />
            <h1>我的文档</h1>
            <p>{locked ? '当前为只读状态。' : '新建一个页面，开始写第一章。'}</p>
            <button className="ws-primary" disabled={locked} onClick={() => manage('new')}>
              <Icon name="plus" />新建页面
            </button>
            <button className="ws-import" disabled={locked} onClick={() => manage('exchange')}>
              <Icon name="import" size={16} />导入 Markdown 或图文包
            </button>
          </main>
        ) : (
          <p className="ws-loading">正在读取页面…</p>
        )}
      </div>
      {modal && (
        <Dialog key={modal.type} type={modal.type} close={close}>
          {error && (
            <p role="alert" className="ws-notice">
              {error}
            </p>
          )}
          {['new', 'child', 'copy'].includes(modal.type) && (
            <NewPage modal={modal} pages={livePages} busy={busy || locked} close={close}
              submit={input => actionable(() => create(input))} />
          )}
          {['rename', 'move', 'delete', 'trash'].includes(modal.type) && (
            <PageDialog modal={modal} pages={pages} ancestors={ancestors} busy={busy} close={close} onSubmit={changePage} />
          )}
          {modal.type === 'search' && (
            <SearchDialog
              userId={user.id}
              instanceId={instanceId}
              pages={livePages}
              recent={recent}
              onPreview={active && !mobileRead ? ({pageId,blockId}) => visitReference({pageId,blockId:blockId ?? undefined},true) : undefined}
              onSelect={({ pageId, blockId }, newTab) => {
                if (newTab) window.open(pagePath(pageId, blockId), '_blank', 'noopener,noreferrer')
                else void open(pageId, blockId ?? undefined)
              }}
            />
          )}
          {modal.type === 'stats' && active && <DocumentStats doc={active.doc} />}
          {modal.type === 'history' && active && (
            <VersionHistory key={active.page.id + '/' + active.version} writer={active} editorRef={editorRef}
              busy={busy} readOnly={readOnly} onSettings={() => manage('retention')}
              onParagraphRestored={id => { close(); setJump({ id, seq: performance.now() }) }}
              onRestore={(version, key) => actionable(() => restoreVersion(active, version, key))}
            />
          )}
          {modal.type === 'compare' && active && (
            <ConflictDialog writer={active} busy={busy} readOnly={readOnly} close={close}
              saveCopy={() => actionable(() => saveConflictCopy(active))} />
          )}
          {modal.type === 'recover' && active && (
            <RecoveryDialog
              drafts={drafts}
              busy={busy || readOnly}
              unsaved={active.dirty || active.saving}
              onResume={selectedDraft => actionable(async () => {
                await open(active.page.id, undefined, 'replace', { selectedDraft })
              })}
              onCopy={draft => actionable(() =>
                create({title: draft.title + '（找回的草稿）', doc: active.copyDraft(location.origin, draft)})
              )}
            />
          )}
          {modal.type === 'retention' && <Retention />}
          {modal.type === 'backups' && <Backups />}
          {modal.type === 'sharing' && !locked && (
            <ShareManager userId={user.id} instanceId={active?.page.instanceId} page={modal.page} />
          )}
          {modal.type === 'settings' && (
            <div className="ws-list">
              <div>
                <span>当前账号</span>
                <strong>{user.username}</strong>
              </div>
              <div>
                <span>宽版正文</span>
                <input
                  type="checkbox"
                  aria-label="宽版正文"
                  checked={wide}
                  onChange={toggleWide}
                />
              </div>
              <div>
                <span>专注模式快捷键</span>
                <kbd>F8</kbd>
              </div>
              <TimeZone zone={creation.settings?.timeZone} disabled={busy || locked || !online}
                change={zone => actionable(() => creation.setTimeZone(zone))} />
              <button className="ws-retention-link" disabled={locked} onClick={() => manage('sharing')}>
                <Icon name="share" />只读分享<Icon name="chev" size={15} />
              </button>
              <button className="ws-retention-link" disabled={locked} onClick={() => manage('retention')}>
                <Icon name="history" />历史版本保留<Icon name="chev" size={15} />
              </button>
              <button className="ws-retention-link" disabled={locked} onClick={() => manage('backups')}>
                <Icon name="saved" />备份与恢复<Icon name="chev" size={15} />
              </button>
              <button onClick={() => manage('logout')}>退出登录</button>
            </div>
          )}
          {modal.type === 'logout' && (
            <>
              <p>尚未同步的草稿会保留在此浏览器，再次登录同一账号后可以找回。</p>
              <footer>
                <button onClick={close}>取消</button>
                <button
                  className="ws-primary"
                  disabled={busy}
                  onClick={() => actionable(signout)}
                >
                  退出登录
                </button>
              </footer>
            </>
          )}
          {modal.type === 'exchange' && (
            <Exchange
              scope={active ? {instanceId:active.page.instanceId,userId:user.id} : creation.settings}
              pageId={active?.page.id}
              doc={active?.doc}
              title={active?.page.title || '我的文档'}
              onImport={locked ? undefined : (doc, title, zipKey) => create({title, doc, zipKey})}
            />
          )}
        </Dialog>
      )}
    </div>
  )
}
