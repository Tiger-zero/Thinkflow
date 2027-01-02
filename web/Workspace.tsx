import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from 'react'
import { acceptPage, allowed, endPageSession, onDenied, pageScope, readAllowed } from './pageCache'
import { ThemePicker } from './Theme'
import {CommentBubbles} from './CommentBubbles'
import Trash from './Trash'
import {usePageLayout} from './usePageLayout'
import QuickNote from './QuickNote'
import BackupNotice from './BackupNotice'
import { Tool } from './Controls'
import CommandHelp from './CommandHelp'
import { commentSelection } from './commentAnchor'
import { DailySettings, TemplatePicker } from './Templates'
import { CreationNotice, SourceActions, TimeZone } from './pages/PageActions'
import { usePageCreation } from './pages/usePageCreation'
import { copyTitle } from './pages/creation'
import { useToday } from './pages/useToday'
import { canDismissTemplate, type TemplateAttempt } from './templateRequest'
import Dialog, { type Modal } from './Dialog'
import { feature } from './feature'
import { ReadingProtection, useProtectionPreference, useQuietTools, useReadingDrawer } from './reading'
import Sidebar, { type PageMove, type SidebarHandle } from './Sidebar'
import Search, { plain, selectedText } from './Search'
import Backlinks from './Backlinks'
import ReferencePane, { type Reference } from './ReferencePane'
import './knowledge.css'
import {
  api,
  HttpError,
  scopeHeaders,
  read,
  store,
  Writer,
  type Doc,
  type Draft,
  type Page,
  type Snapshot,
  type User,
} from './data'
import { Icon, PageIcon } from './icons'
import writing from './writing.svg?inline'

const Editor = feature(
  '编辑器',
  () => import('./Editor'),
  <p className="ws-loading" role="status">正在加载编辑器…</p>,
)
const Tasks = feature('我的待办', () => import('./Tasks'))
const MindMap = feature('大纲思维导图', () => import('./MindMap'))
const OfflineLibrary = feature('离线阅读', () => import('./OfflineLibrary'))
const Presentation = feature('演示模式', () => import('./Presentation'))
const Exchange = feature('导入与导出', () => import('./Exchange'))
const VersionHistory = feature('版本历史', () => import('./VersionHistory'))
const VersionPreview = feature('版本预览', () => import('./VersionPreview'))
const Retention = feature('历史版本保留', () => import('./Retention'))
const Backups = feature('备份与恢复', () => import('./Backups'))
const PageGraph = feature('页面关系图', () => import('./PageGraph'))
const ShareManager = feature('只读分享', () => import('./sharing/ShareManager'))
const SharePanel = feature('分享与协作', () => import('./SharePanel'))

type DraftList = { owner: Writer; requestId: number; items: Draft[]; failed?: boolean }
type OpenOptions = {
  refresh?: boolean
  selectedDraft?: string
  directory?: Promise<Page[]>
  afterRestore?: boolean
  canSwitch?: () => boolean
}
const pageUrl = (id: string, block?: string) => '/p/' + id + (block ? '#b-' + block : '')
function readIds(key: string) {
  try {
    return JSON.parse(localStorage.getItem(key) || '[]') as string[]
  } catch {
    return []
  }
}
const noWriter = () => () => {}

function SaveStatus({ writer, hasDrafts }: { writer: Writer; hasDrafts: boolean }) {
  // React preserves a contenteditable selection by traversing the DOM on
  // commit. Avoid two traversals through a long document for every IndexedDB
  // write. Only the text and tooltip change during a burst of local edits.
  const label = useRef<HTMLSpanElement>(null)
  const warning = !!(writer.error || writer.conflict || writer.storageError || hasDrafts)
  useSyncExternalStore(writer.subscribe, () =>
    writer.error || writer.conflict || writer.storageError || writer.paused
      ? writer.getRevision() : writer.saving ? 'saving' : writer.dirty ? 'dirty' : 'saved')
  useLayoutEffect(() => {
    const refresh = () => {
      const span = label.current
      if (!span || !span.parentElement) return
      const text = writer.paused && !writer.hasUnprotectedEdits ? '已暂停整页保存' : !writer.dirty && hasDrafts ? '有待找回的本机草稿' : writer.status
      const title = writer.storageError || writer.error || text
      if (span.textContent !== text) span.textContent = text
      if (span.parentElement.title !== title) span.parentElement.title = title
    }
    refresh()
    return writer.subscribe(refresh)
  }, [writer, hasDrafts])
  return (
    <span
      className={'ws-status' + (warning ? ' warn' : writer.saving ? ' saving' : '')}
      role="status"
    >
      <Icon name={warning ? 'warning' : writer.saving ? 'circle' : writer.dirty ? 'file' : 'saved'} size={17} />
      <span ref={label} />
    </span>
  )
}

function SaveAlerts({ writer, busy, downloadDraft, compare, saveCopy }: {
  writer: Writer; busy: boolean; downloadDraft: () => void; compare: () => void; saveCopy: () => void
}) {
  useSyncExternalStore(writer.subscribe, () =>
    writer.storageError || writer.error || writer.conflict || writer.paused ? writer.getRevision() : null)
  return <>
    {writer.storageError && (
      <div className="ws-notice" role="alert">
        <span>{writer.storageError}</span>
        {writer.hasUnprotectedEdits && '最新修改尚未保存，请下载草稿。'}
        {writer.hasUnprotectedEdits && <button onClick={() => writer.retryLocal()}>重试本机保存</button>}
        {writer.dirty && !writer.paused && <button onClick={downloadDraft}>下载草稿</button>}
      </div>
    )}
    {writer.paused && writer.dirty && <div className="ws-notice" role="alert">
      其他窗口已开启实时协作。为避免覆盖共享正文，请将本机草稿另存为新页。
      <button onClick={downloadDraft}>下载草稿</button>
      <button disabled={busy} onClick={saveCopy}>将草稿另存为新页</button>
    </div>}
    {!writer.paused && writer.error && (
      <div className="ws-notice">
        {writer.error}
        <button onClick={() => writer.flush()}>重试保存</button>
      </div>
    )}
    {!writer.paused && writer.conflict && (
      <div className="ws-notice">
        {writer.hasUnprotectedEdits ? '保存版本冲突，请先下载最新修改。' : writer.instanceConflict
          ? '站点已恢复或无法确认草稿来源。已保留本机草稿，请核对两个版本后再保存。'
          : '另一个标签页已保存新版本，本机草稿已保留。'}
        <button onClick={compare}>查看两个版本</button>
        <button disabled={busy} onClick={saveCopy}>将草稿另存为新页</button>
      </div>
    )}
  </>
}

export default function Workspace({ user, signout, expired, cacheWarning }: {
  user: User; signout: () => void; expired: boolean; cacheWarning: boolean
}) {
  const [unsynced, setUnsynced] = useState<{title:string; doc:Doc}[]>()
  const [mindMap, setMindMap] = useState<{doc:Doc,title:string}>()
  const [library, setLibrary] = useState(false)
  const [presentation, setPresentation] = useState<{doc:Doc,title:string}>()
  const [pages, setPages] = useState<Page[]>([]),
    [active, setActive] = useState<Writer>(),
    [restoring, setRestoring] = useState<Writer>(),
    [reloadId, setReloadId] = useState<string>()
  const [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [modal, setModal] = useState<Modal & { attempt?: TemplateAttempt; interruptedChild?: boolean }>(),
    [menu, setMenu] = useState('')
  const [draftList, setDraftList] = useState<DraftList>(),
    [busy, setBusy] = useState(false),
    [online, setOnline] = useState(navigator.onLine)
  const [mobile, setMobileNav] = useState(false),
    [outlineDrawerOpen, setOutlineDrawerOpen] = useState(false),
    [leftClosed, setLeftClosed] = useState(false),
    [desktopOutline, setDesktopOutline] = useState(true),
    [focus, setFocus] = useState(false),
    [pinned, setPinned] = useState(localStorage.getItem('thinkflow-toolbar') === 'true'),
    [showBlocks, setShowBlocks] = useState(false)
  const {font,wide,setFont,setWide,independent,toggle:toggleLayout}=usePageLayout(user.id,active?.page.id)
  const [recent, setRecent] = useState<string[]>(() => readIds('thinkflow/' + user.id + '/recent'))
  const [reference, setReference] = useState<Reference>()
  const [jump, setJump] = useState<{ id: string; seq: number }>()
  const [mobileRead, setMobileRead] = useState(() => matchMedia('(max-width: 760px)').matches)
  const {locked: protectedMode, toggle: toggleProtection} = useProtectionPreference(user.id)
  const writers = useRef(new Map<string, Writer>()),
    activeRef = useRef<Writer | undefined>(undefined),
    request = useRef(0),
    draftRequest = useRef(0)
  const drafts = draftList && draftList.owner === active ? draftList.items : []
  const [interrupted, recoverChild] = useState<TemplateAttempt>()
  useLayoutEffect(() => {
    if (!interrupted || modal || expired || protectedMode) return
    setModal({ type: 'new', parentId: interrupted.body.parentId ?? undefined, attempt: interrupted, interruptedChild: true })
    recoverChild(undefined)
  }, [interrupted, modal, expired, protectedMode])
  const activeEditor = useRef<import('@tiptap/core').Editor | null>(null)
  const sidebarRef = useRef<SidebarHandle>(null)
  const workspaceRef = useRef<HTMLDivElement>(null)
  useReadingDrawer(mobile ? '.ws-sidebar' : null)
  useQuietTools(workspaceRef, focus && !outlineDrawerOpen && !mobile && !menu && !modal)
  const scrollAnchor = useRef<{ element: Element; top: number } | null>(null)
  const rememberReadingPosition = useCallback(() => {
    const frame = document.querySelector('.ws-document')
    const article = frame?.querySelector('.tiptap')
    if (!frame || !article || frame.scrollTop < 32) return
    const paper = article.getBoundingClientRect(),
      viewport = frame.getBoundingClientRect()
    const point = document.elementFromPoint(paper.left + paper.width / 2, viewport.top + viewport.height / 3)
    let block = point?.closest('.tiptap [data-id]')
    // A search dialog hides the document from elementFromPoint. Prefer the
    // active writing position in that case, even after focus moved to search.
    const editor = activeEditor.current
    if (!block && editor && !editor.isDestroyed) {
      const pos = editor.state.selection.$from
      const caret = pos.depth && editor.view.nodeDOM(pos.before(1))
      if (caret instanceof Element) block = caret
    }
    if (block) scrollAnchor.current = { element: block, top: block.getBoundingClientRect().top }
  }, [])
  const closeOutline = useCallback(() => {
    if (mobileRead || focus) setOutlineDrawerOpen(false)
    else {
      rememberReadingPosition()
      setDesktopOutline(false)
    }
  }, [mobileRead, focus, rememberReadingPosition])

  // Only dialogs and recovery UI read each writer revision. During live
  // typing the workspace needs connection transitions, not every save ACK.
  useSyncExternalStore(active?.subscribe ?? noWriter, () => {
    if (modal || active?.paused || active?.room?.lost) return active?.getRevision()
    return active?.page.live ? active.room?.ready : active?.initialKey
  })

  useLayoutEffect(() => {
    const anchor = scrollAnchor.current
    scrollAnchor.current = null
    const frame = anchor?.element.closest('.ws-document')
    if (anchor && frame) frame.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top
  }, [leftClosed, desktopOutline, focus, wide, font, reference, protectedMode])

  function changeProtection() {
    rememberReadingPosition()
    setMenu('')
    toggleProtection()
  }

  const actionable = useCallback(async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(e instanceof TypeError ? '无法连接服务器，请检查网络后重试。' : e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [busy])
  const close = () => {
    setMenu('')
    setModal(undefined)
  }
  const dismiss = () => {
    if (busy && (modal?.type === 'new' || modal?.type === 'logout' || modal?.type === 'delete')) return
    if (!canDismissTemplate(modal?.attempt)) return
    close()
  }
  const manage = useCallback((type: Modal['type'], page?: Page, parentId?: string) => {
    setMenu('')
    if (protectedMode && !['help','search','graph','backlinks','history','compare','recover','settings','logout','exchange'].includes(type)) return
    setModal({ type, page, parentId, query: type === 'search' ? selectedText() : undefined,
      ...(type === 'share' ? commentSelection('.ws-document') : {}) })
    setError('')
  }, [protectedMode])
  const showGraph = useCallback(() => manage('graph'), [manage])
  const stack=useRef<Reference[]>([])
  const lastRef=useRef<Reference|undefined>(undefined)
  const sideRef=useRef<Reference|undefined>(undefined)
  sideRef.current=reference
  const sidePosition=()=>document.querySelector('.ws-reference-body')?.scrollTop
  const showReference = useCallback((id:string, block?:string, file?:Reference['file']) => {
    const previous=sideRef.current
    if(previous){
      stack.current=[...stack.current.slice(-19),{...previous,local:undefined,scroll:sidePosition()}]
    }
    setMenu('')
    setMobileNav(false)
    const writer = activeRef.current
    const local = writer?.page.id === id && allowed(pageScope(writer.user.id, id), writer.page) ? {...writer.page, doc:writer.room?.currentDoc() ?? writer.doc} : undefined
    rememberReadingPosition()
    setOutlineDrawerOpen(false)
    setReference({id,block,file,local:file?undefined:local,seq:performance.now()})
  }, [rememberReadingPosition])
  useEffect(() => {
    const editor = activeEditor.current
    // Search and link previews may temporarily take DOM focus. Hand it back
    // to the existing ProseMirror selection, never to the read-only snapshot.
    if (reference && editor?.isEditable && !editor.isDestroyed && !document.querySelector('dialog[open]')) {
      editor.view.focus()
    }
  }, [reference])
  const closeReference = useCallback(() => {
    rememberReadingPosition()
    if(sideRef.current)lastRef.current={...sideRef.current,local:undefined,scroll:sidePosition()}
    setReference(undefined)
  }, [rememberReadingPosition])
  function reopen(target?:Reference){
    if(!target)return
    rememberReadingPosition()
    setMenu('')
    setReference({...target,seq:performance.now()})
  }
  async function swap(){
    if(!active||!reference||active.page.id===reference.id)return
    if(active.room?.dirty || active.dirty || active.saving){
      setError('请等待当前页同步完成后再互换。')
      return
    }
    const scroll=document.querySelector('.ws-document')?.scrollTop
    const previous=active.page.id
    if(await open(reference.id,reference.block)){
      reopen({id:previous,scroll,seq:performance.now()})
    }
  }
  function fileClick(e:React.MouseEvent){
    const el=e.target instanceof Element && e.target.closest<HTMLAnchorElement>('a[data-attachment][download]')
    if(!el||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey||!/^\/api\/assets\/[a-f0-9-]{36}$/i.test(el.pathname))return
    e.preventDefault()
    const id=el.pathname.split('/').pop()!
    showReference(id,undefined,{id,name:el.download})
  }
  const showHelp = useCallback(() => manage('help'), [manage])
  function toggleTree() {
    if (mobileRead) setMobileNav(v => !v)
    else if (reference && matchMedia('(max-width:1050px)').matches) {
      closeReference()
      setLeftClosed(false)
      setFocus(false)
    } else {
      rememberReadingPosition()
      setLeftClosed(!focus && !leftClosed)
      setFocus(false)
    }
  }
  function toggleOutline() {
    if (reference) {
      closeReference()
      if (!mobileRead && !focus) return setDesktopOutline(true)
    }
    if (mobileRead || focus) setOutlineDrawerOpen(v => !v)
    else {
      rememberReadingPosition()
      setDesktopOutline(v => !v)
    }
  }
  function showDocument(tool:'mindmap'|'present') {
    if (!active || !current) return
    setMenu('')
    const open = tool==='mindmap' ? setMindMap : setPresentation
    // The slash command may just have been consumed in this editor transaction.
    const editor = activeEditor.current
    const doc = editor && !editor.isDestroyed ? editor.getJSON() as Doc : active.room?.currentDoc() ?? active.doc
    open({doc, title:current.title})
  }
  const navigationKeys = useEffectEvent((e: KeyboardEvent) => {
    if (e.repeat || modal || e.getModifierState('AltGraph') ||
        document.querySelector('.editor-shade,dialog[open],.editor-palette') ||
        (e.target instanceof HTMLElement && e.target.closest('input,textarea,select'))) return
    const key = e.code
    if (e.altKey && !e.shiftKey && key === 'KeyN') manage('new')
    else if (e.altKey) return
    else if (!e.shiftKey && e.ctrlKey && (key === 'Backquote' || key === 'Comma')) openToday()
    else if (!e.shiftKey && key === 'Backslash' && !outlineDrawerOpen) toggleTree()
    else if (active && e.shiftKey && key === 'KeyL' && !mobile) toggleOutline()
    else if (active && e.shiftKey && key === 'KeyY') showDocument('present')
    else if (active && e.shiftKey && key === 'KeyU') setShowBlocks(v => !v)
    else return
    e.preventDefault()
    setMenu('')
  })
  const pagesList = useCallback(async (allowCached = true) => {
    const key = user.id + '/pages'
    try {
      const all = await api<Page[]>('pages')
      setPages(all)
      void store([[key, all]]).catch(() => {})
      return all
    } catch (e) {
      if (!allowCached || !(e instanceof TypeError)) throw e
      const all = (await read<Page[]>(key)) || []
      setPages(all)
      return all
    }
  }, [user.id])
  const movePage = useCallback(async (id: string, body: PageMove) => {
    // A lost response may hide a committed step. Refresh without replaying it
    // or treating an old offline snapshot as confirmation of the new order.
    let failure: Error | undefined
    try {
      await api('pages/' + id, 'PATCH', body, undefined, scopeHeaders(pageScope(user.id,id)))
    } catch (e) {
      failure = e instanceof HttpError ? e : new Error('无法确认移动结果，请核对页面树后再操作。')
    }
    let all: Page[]
    try {
      all = await pagesList(false)
    } catch {
      throw new Error(failure ? failure.message + ' 页面树未能刷新。' : '页面已移动，请重新加载以查看最新顺序。')
    }
    for (const page of all) {
      const writer = writers.current.get(page.id)
      if (writer && !page.deletedAt) {
        writer.page = { ...writer.page, parentId: page.parentId, position: page.position }
      }
    }
    if (failure) throw failure
  }, [pagesList, user.id])
  // A save may finish after navigation. Only retire the same inactive writer,
  // after the receipt and its local checkpoint have both been confirmed.
  const releaseInactive = useCallback((writer: Writer) => {
    const page = writer.page
    if (writer === activeRef.current || writers.current.get(page.id) !== writer) return
    if (!page.live && (writer.dirty || writer.saving || writer.pending || writer.conflict ||
        writer.error || writer.storageError || writer.version !== page.version ||
        writer.baseInstanceId !== page.instanceId)) return
    writers.current.delete(page.id)
    writer.stop()
  }, [])
  const open = useCallback(async function open(
    id: string, block?: string, mode: 'push' | 'replace' | 'pop' = 'push',
    { selectedDraft, afterRestore, canSwitch, refresh, directory }: OpenOptions = {},
  ) {
    let approved: { writer: Writer; seq: number } | undefined
    const canLeave = () => {
      const previous = activeRef.current
      if (!previous || (id === previous.page.id && !refresh && !selectedDraft)) return true
      if (previous.hasUnprotectedEdits && previous.storageError) {
        if (approved?.writer === previous && approved.seq === previous.seq) return true
        if (window.confirm('最新修改尚未保存，仅保留在此窗口。确定暂时切页？取消后可下载草稿或重试。')) {
          approved = { writer: previous, seq: previous.seq }
          return true
        }
        if (mode === 'pop') history.replaceState({}, '', pageUrl(previous.page.id))
        return false
      }
      if (!previous.room?.dirty) return true
      if (previous.room.lost) {
        if (window.confirm('连接已失效，本窗口还有未同步的修改。确定放弃这些修改并离开？')) return true
      } else setError('当前页有未同步的修改，请等待同步完成后再切换。')
      if (mode === 'pop') history.replaceState({}, '', pageUrl(previous.page.id))
      return false
    }
    if (!canLeave()) return
    const confirmed = activeRef.current?.room?.lost && activeRef.current.room.dirty
    void Editor.preload()
    const counter = ++request.current
    setLoading(true)
    setMenu('')
    setMobileNav(false)
    setOutlineDrawerOpen(false)
    setError('')
    let fromCache = false
    try {
      let w = writers.current.get(id)
      // Inactive ordinary writers still in the map have a draft or an
      // unresolved save. Reuse them even during the final IndexedDB write.
      if (!w || selectedDraft || refresh) {
        const key = user.id + '/page/' + id
        // After a committed restore the cached snapshot is known to be stale.
        if (afterRestore) await store([[key, undefined]]).catch(() => {})
        const snapshot = api<Snapshot>('pages/' + id).catch(e => {
          if (afterRestore || refresh || !(e instanceof TypeError)) throw e
          fromCache = true
          return readAllowed(pageScope(user.id, id))
        })
        // A direct link starts both reads immediately. A rejected directory
        // must still prevent caching the response or opening a local draft.
        const [page] = await Promise.all([snapshot, directory])
        if (counter !== request.current) return
        if (!page) throw new Error('本机还没有这个页面的离线副本')
        if (!fromCache) await acceptPage(pageScope(user.id, id), page)
        if (counter !== request.current) return
        const next = await Writer.open(user, page, selectedDraft)
        if (!allowed(pageScope(user.id, id), page)) {
          next.stop()
          throw new Error('页面不存在或无权查看。')
        }
        if (!fromCache) next.checkBaseline()
        if (counter !== request.current || (canSwitch && !canSwitch()) || (!confirmed && !canLeave())) {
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
        if (!w.page.live) {
          w.rememberSession()
          w.subscribe(releaseInactive.bind(null, w))
        }
        writers.current.set(id, w)
      }
      if (counter !== request.current) return
      if (activeRef.current !== w) {
        const previous = activeRef.current
        activeRef.current = w
        if (previous) releaseInactive(previous)
        w.initial = w.doc
        w.initialOutline = w.doc === w.page.doc ? w.page.outline : undefined
      }
      setActive(w)
      setReloadId(undefined)
      if (mode !== 'pop') {
        const url = pageUrl(id, block)
        if (location.pathname + location.hash !== url)
          history[mode === 'push' ? 'pushState' : 'replaceState']({}, '', url)
      }
      setJump(block ? { id: block, seq: performance.now() } : undefined)
      setRecent((prev) => {
        const next = [id, ...prev.filter((x) => x !== id)].slice(0, 6)
        // A best-effort preference must never unmount the only copy of a draft.
        try { localStorage.setItem('thinkflow/' + user.id + '/recent', JSON.stringify(next)) }
        catch { /* Keep this window's recent list. */ }
        return next
      })
      // A failed attempt to switch (e.g. a locked draft) leaves the current
      // recovery choices valid. Invalidate them once a writer takes over.
      const list: DraftList = { owner: w, requestId: counter, items: [] }
      draftRequest.current = counter
      setDraftList(list)
      setModal(previous => previous?.type === 'recover' ? undefined : previous)
      w.schedule()
      const current = () => activeRef.current === list.owner && request.current === list.requestId
      void w.others().then(items => {
        if (!current()) return
        setDraftList({ ...list, items })
        if (fromCache && !list.owner.dirty && (items.length > 1 || items.some(d => !d.lockProtected))) {
          setModal(previous => previous ?? { type: 'recover' })
        }
      }, () => {
        if (current()) setDraftList({ ...list, failed: true })
      })
      return counter === request.current && activeRef.current === w
    } catch (e) {
      if (counter === request.current && !afterRestore) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (counter === request.current) setLoading(false)
    }
  }, [user, releaseInactive])
  // Stop automatic retries under the new cookies. Take the recovery copy
  // before unmounting the editor: a room may no longer expose its doc later.
  function finishSession(expired: boolean) {
    request.current++
    // An upload may have completed while the logout request was in flight.
    const copies = [...writers.current.values()].filter(w =>
      w.room?.dirty || (expired ? w.dirty : w.hasUnprotectedEdits))
      .map(w => ({title:w.page.title, doc:w.room?.currentDoc() ?? w.doc}))
    writers.current.forEach(w => w.stop())
    if (copies.length) setUnsynced(copies)
    else signout()
  }
  useLayoutEffect(() => { if (expired) finishSession(true) }, [expired])
  useEffect(() => onDenied(id => {
    const w = writers.current.get(id)
    if (!w || w.dirty || w.saving || w.pending || w.conflict || w.room?.dirty || allowed(pageScope(user.id, id), w.page)) return
    if (w === activeRef.current) {
      activeRef.current = undefined
      setActive(undefined)
      setError('页面不存在或无权查看。')
    }
    writers.current.delete(id)
    w.stop()
  }), [user.id])
  useEffect(() => {
    const initial = request.current
    const deep = location.pathname.match(/^\/p\/([^/]+)\/?$/)?.[1]
    const block = location.hash.startsWith('#b-') ? location.hash.slice(3) : undefined
    const directory = pagesList()
    if (deep) void open(deep, block, 'replace', { directory })
    else void directory.then(all => {
      if (request.current !== initial) return
      const id = recent.find(id => all.some(p => p.id === id && !p.deletedAt)) ||
        all.find(p => !p.deletedAt)?.id
      if (id) void open(id, block, 'replace')
      else setLoading(false)
    }).catch(e => {
      if (request.current !== initial) return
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
    const warn = (e: BeforeUnloadEvent) => {
      if (!activeRef.current?.room?.dirty && ![...writers.current.values()].some(w => w.hasUnprotectedEdits)) return
      e.preventDefault()
      e.returnValue = true
    }
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return
      const shortcut = e.ctrlKey || e.metaKey ? e.key.toLowerCase() : ''
      if (shortcut === 'k' || shortcut === '/') {
        e.preventDefault()
        if (!document.querySelector('dialog[open], .editor-shade')) manage(shortcut === 'k' ? 'search' : 'help')
        return
      }
      if (shortcut) navigationKeys(e)
      if (e.key !== 'F8' && e.key !== 'Escape') return
      if (document.querySelector('dialog[open], .editor-shade')) return
      if (e.key === 'F8') {
        e.preventDefault()
        rememberReadingPosition()
        setOutlineDrawerOpen(false)
        setMobileNav(false)
        setFocus((v) => !v)
      }
      if (e.key === 'Escape') {
        setMenu('')
        setMobileNav(false)
        setOutlineDrawerOpen(false)
      }
    }
    const media = matchMedia('(max-width: 760px)'),
      resize = () => {
        setMobileRead(media.matches)
        setMobileNav(false)
        setOutlineDrawerOpen(false)
      }
    addEventListener('popstate', move)
    addEventListener('beforeunload', warn)
    addEventListener('online', connection)
    addEventListener('offline', connection)
    addEventListener('keydown', key)
    media.addEventListener('change', resize)
    return () => {
      request.current++
      writers.current.forEach((w) => w.stop())
      removeEventListener('popstate', move)
      removeEventListener('beforeunload', warn)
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
  const sourceRef = useRef<Snapshot | undefined>(undefined)
  const scope = { userId: user.id, instanceId: user.instanceId ?? active?.page.instanceId ?? '' }
  const creation = usePageCreation(user, scope.instanceId, pagesList)
  const calendar = useToday(scope, pages, modal?.type === 'settings')
  function openToday() {
    if (protectedMode) return
    setMenu('')
    setMobileNav(false)
    void actionable(async () => {
      const before = request.current
      const {id, offline} = await calendar.today()
      if (!offline) await pagesList().catch(() => {})
      // Do not override a more recent navigation while the NAS was responding.
      if (before === request.current) await open(id)
    })
  }
  async function formSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const title = String(form.get('title') || '').trim(),
      p = modal?.page
    await actionable(async () => {
      if (modal?.type === 'new') {
        if (!modal.attempt && !title) throw new Error('请输入页面名称')
        const createdId = await creation.create({
          title, form, preview: sourceRef.current, attempt: modal.attempt,
          remember: attempt => setModal({ ...modal, attempt }),
        }, modal.parentId)
        if (await open(createdId)) close()
        return
      }
      if (!p) return
      if (modal?.type === 'delete') {
        if (activeRef.current?.room?.dirty) throw new Error('请等待本页同步完成后再移入回收站。')
        if (atRisk(p).length) throw new Error('请先处理未保存的修改。')
        await api('pages/' + p.id, 'DELETE')
      }
      if (modal?.type === 'move') {
        const parent = form.get('parentId')
        if (typeof parent !== 'string') throw new Error('请选择上级页面')
        // A refresh can remove the selected option and silently select root.
        // Always ask for a fresh choice after a failed move.
        close()
        await movePage(p.id, { parentId: parent || null })
        return
      }
      if (modal?.type === 'rename') {
        if (!title) throw new Error('请输入页面名称')
        await api('pages/' + p.id, 'PATCH', { title })
      }
      const all = await pagesList()
      close()
      const a = activeRef.current
      if (a) {
        const latest = all.find((p) => p.id === a.page.id)
        if (!latest || latest.deletedAt) {
          if (a.hasUnprotectedEdits) throw new Error('页面已移除，请下载未保存的草稿。')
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
  const livePages = useMemo(() => pages.filter((p) => !p.deletedAt), [pages])
  const current = livePages.find((p) => p.id === active?.page.id) || active?.page
  const [unresolved, setUnresolved] = useState(0)
  const [remoteVersion, setRemoteVersion] = useState(0)
  const managingShare = modal?.type === 'share'
  const syncMode = useCallback((writer: Writer, enabled: boolean, reset = false) => {
    if (activeRef.current !== writer) return
    writer.setLiveShare(enabled)
    if (!reset && enabled === !!writer.page.live) return
    const canSwitch = () => activeRef.current === writer && !writer.dirty && !writer.saving && !writer.room?.dirty
    if (canSwitch()) void open(writer.page.id, undefined, 'replace', {refresh:true, canSwitch})
  },[open])
  const lastLoss = useRef('')
  useEffect(() => {
    if (active?.room?.ready && !active.room.lost) lastLoss.current = ''
    if (active?.room?.lost && restoring !== active && lastLoss.current !== active.page.id) {
      lastLoss.current = active.page.id
      syncMode(active, !!active.page.live, true)
    }
  },[active,active?.room?.lost,active?.room?.ready,restoring,syncMode])
  const observeSharing = useEffectEvent((writer: Writer, enabled: boolean) => {
    if (!loading) syncMode(writer,enabled)
  })
  useEffect(() => {
    setRemoteVersion(0)
    setUnresolved(0)
    if (!active || managingShare) return
    let live = true, checking = false, timer: number
    const check = async () => {
      if (checking || !live || document.hidden || !navigator.onLine) return
      checking = true
      clearTimeout(timer)
      try {
        const result = await api<{version:number; live?:boolean; unresolved?:number}>('pages/' + active.page.id + '/share')
        if (!live) return
        observeSharing(active, !!result.live)
        setRemoteVersion(result.version)
        setUnresolved(result.unresolved ?? 0)
      } catch { /* A failed check must never interrupt writing. */ }
      finally { checking = false }
      if (live) timer = window.setTimeout(check, 15000)
    }
    void check()
    window.addEventListener('focus',check)
    window.addEventListener('online',check)
    return () => {
      live = false
      clearTimeout(timer)
      window.removeEventListener('focus',check)
      window.removeEventListener('online',check)
    }
  },[active,managingShare])
  const subpages = useMemo(() => livePages
    .filter(p => p.parentId === current?.id)
    .map(({ id, title }) => ({ id, title })), [livePages, current?.id])
  const pagesById = useMemo(() => new Map(pages.map(p => [p.id, p])), [pages])
  const ancestors = useCallback((p: Page) => {
    const ids = new Set([p.id]),
      chain: Page[] = []
    let id = p.parentId
    while (id && !ids.has(id)) {
      const parent = pagesById.get(id)
      if (!parent) break
      ids.add(id)
      chain.unshift(parent)
      id = parent.parentId
    }
    return chain
  }, [pagesById])
  function locateCurrentPage() {
    setMenu('')
    if (mobileRead) setMobileNav(true)
    else if (focus || leftClosed) {
      rememberReadingPosition()
      setFocus(false)
      setLeftClosed(false)
    }
    sidebarRef.current?.revealCurrent()
  }
  async function recoverDraft(draft: Draft, action: 'resume' | 'copy') {
    if (!draftList || activeRef.current !== draftList.owner || draftRequest.current !== draftList.requestId) return
    const source = draftList.owner.page.id
    if (action === 'resume') {
      await open(source, undefined, 'replace', { selectedDraft: draft.session })
      return
    }
    const navigation = request.current
    const id = await creation.create({
      title: copyTitle(draft.title, '（找回的草稿）'), ...draftList.owner.recoveredCopy(draft),
    })
    if (navigation !== request.current || activeRef.current !== draftList.owner) return
    close()
    await open(id)
  }
  async function saveConflictCopy(w: Writer) {
    const seq = w.seq, navigation = request.current
    const copyId = await creation.create({
      title: copyTitle(w.page.title, '（草稿副本）'), ...await w.copyRequest(),
    }, w.page.parentId)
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
    if (w.dirty || w.saving || w.room?.dirty || w.paused) throw new Error('请先处理未同步草稿。')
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
      if (w.dirty || w.saving || w.room?.dirty) return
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
  function downloadDraft() {
    if (active) download(active.page.title, active.room?.currentDoc() ?? active.doc)
  }
  function download(title: string, doc: Doc) {
    const url = URL.createObjectURL(new Blob([JSON.stringify({title, doc})], {type:'application/json'}))
    const a = document.createElement('a')
    a.download = title + '.草稿.json'
    a.href = url
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 3000)
  }
  const titleOf: Record<Modal['type'], string> = {
    help: '快捷输入帮助',
    share: '分享与协作',
    namedShare: '只读分享',
    new: '新建页面',
    rename: '重命名页面',
    move: '移动页面',
    delete: '移到回收站',
    trash: '回收站',
    search: '搜索工作区',
    graph: '页面关系图',
    backlinks: modal?.blockId ? '块反向引用' : '页面反向引用',
    history: '版本历史',
    retention: '历史版本保留',
    backups: '备份与恢复',
    daily: '今日速记设置',
    tasks: '我的待办',
    compare: '对照版本',
    recover: '找回其他草稿',
    settings: '工作区设置',
    logout: '退出登录',
    exchange: protectedMode ? '导出文档' : '导入与导出',
  }
  // Recheck at action time as well. A background PUT can fail or recover
  // while the user is reading a dialog about a different page.
  function atRisk(root?: Page) {
    return [...writers.current.values()].filter(w => {
      if (!w.hasUnprotectedEdits) return false
      const page = pagesById.get(w.page.id) ?? w.page
      return !root || page.id === root.id || ancestors(page).some(p => p.id === root.id)
    })
  }
  const background = [...writers.current.values()].filter(w => w !== active)
  useSyncExternalStore(listener => {
    const off = background.map(w => w.subscribe(listener))
    return () => off.forEach(unsubscribe => unsubscribe())
  }, () => background.filter(w => w.hasUnprotectedEdits).map(w => w.page.id).join(','))
  const blocking = modal?.type === 'logout' || modal?.type === 'delete'
    ? atRisk(modal.page) : []
  const endangered = !modal && background.find(w => w.hasUnprotectedEdits)
  function returnToDraft(w: Writer) {
    close()
    if (w !== active) void open(w.page.id)
  }
  if (unsynced) return <main className="ws-loading">
    <p role="alert">登录已失效。请先下载未同步的草稿，再重新登录。</p>
    {unsynced.map(({title, doc}, i) => <button key={i} onClick={() => download(title, doc)}>下载草稿「{title}」</button>)}
    <button onClick={() => { if (window.confirm('未下载的修改可能丢失，确定离开并重新登录？')) signout() }}>重新登录</button>
  </main>
  const parents = current ? ancestors(current) : []
  const parent = parents.at(-1)
  return (
    <ReadingProtection value={protectedMode}><div
      ref={workspaceRef}
      data-type-size={font}
      data-blocks={showBlocks || undefined}
      className={
        'ws-app ' +
        (focus ? 'focus-mode ' : '') +
        (focus || mobileRead ? 'outline-drawer ' : '') +
        (pinned ? 'toolbar-pinned ' : '') +
        (wide ? 'wide-mode ' : '') +
        (leftClosed ? 'left-closed ' : '') +
        (mobile ? 'nav-open' : '')
      }
    >
      {mobile && <button className="ws-scrim" tabIndex={-1} aria-label="关闭页面树" onClick={() => setMobileNav(false)} />}
      <Sidebar
        ref={sidebarRef}
        user={user} livePages={livePages} current={current} recent={recent}
        mobile={mobile} hidden={focus || leftClosed} menu={menu} busy={busy}
        setMenu={setMenu} closeMobile={() => setMobileNav(false)}
        open={open} side={showReference} today={openToday} manage={manage} ancestors={ancestors} actionable={actionable} movePage={movePage}
      />
      <BackupNotice />
      <div className="ws-main">
        <header className="ws-topbar">
          <Tool
            name="tree"
            label="切换页面树"
            click={toggleTree}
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
                <strong aria-current="page">
                  <button className="ws-locate" aria-label="在页面树中定位当前页"
                    title={[...parents, current].map((p) => p.title).join(' / ') + ' · 在页面树中定位'}
                    onClick={locateCurrentPage}>
                    {current.title}
                  </button>
                </strong>
              </>
            )}
          </nav>
          {active && !active.page.live && <SaveStatus writer={active} hasDrafts={drafts.length > 0} />}
          <div className="ws-top-tools">
            {protectedMode && <button className="ws-protected" aria-label="退出阅读保护" title="退出阅读保护"
              onClick={changeProtection}><Icon name="eye" /><span>阅读保护</span></button>}
            {!protectedMode && current && unresolved > 0 && <button className="ws-icon" title={unresolved+' 条未解决评论'}
              aria-label={unresolved+' 条未解决评论'} onMouseDown={e => e.preventDefault()}
              onClick={() => setModal({type:'share', page:current, discussion:true, ...commentSelection('.ws-document')})}>
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M5 3h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-5 4v-4H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" stroke="currentColor" strokeWidth="1.5"/>
                <text x="12" y="13.4" textAnchor="middle" fontSize="10" fill="currentColor">{unresolved > 99 ? '…' : unresolved}</text>
              </svg>
            </button>}
            <Tool name="search" label="搜索" click={() => manage('search')} />
            {active && !mobileRead && (
              <>
                {!protectedMode && <Tool name="pin" label={pinned ? '取消固定编辑工具栏' : '固定编辑工具栏'} pressed={pinned}
                  click={() => {
                    setPinned(!pinned)
                    localStorage.setItem('thinkflow-toolbar', String(!pinned))
                  }} />}
                <Tool name="history" label="版本历史" click={() => manage('history')} />
              </>
            )}
            {active && (focus || mobileRead || !desktopOutline || reference) && (
              <Tool name="outline" label="显示大纲" expanded={outlineDrawerOpen} click={toggleOutline} />
            )}
            <Tool
              name="focus"
              pressed={focus}
              label={focus ? '退出专注模式' : '进入专注模式'}
              click={() => {
                rememberReadingPosition()
                setFocus((v) => !v)
              }}
            />
            <div data-ws-menu className="ws-more">
              <Tool name="more" label="更多操作" expanded={menu === 'top'} click={() => setMenu(menu === 'top' ? '' : 'top')} />
              {menu === 'top' && (
                <div className="ws-menu">
                  {!protectedMode && <>
                    <button onClick={changeProtection} title="仅在本机保护当前账号的所有页面，不改变分享权限"><Icon name="eye" />开启阅读保护</button>
                    <button onClick={() => manage('new')}><Icon name="plus" />新建页面</button>
                    <button disabled={busy} onClick={openToday}><Icon name="today" />今日速记</button>
                    <button onClick={() => manage('namedShare', current)}><Icon name="eye" />只读分享</button>
                  </>}
                  {current && (
                    <>
                      {!protectedMode && <button onMouseDown={e => e.preventDefault()} onClick={() => manage('share', current)}><Icon name="share" />分享与协作</button>}
                      {active && <button onClick={()=>showDocument('mindmap')}><Icon name="branches" />大纲思维导图</button>}
                      <button onClick={showGraph}><Icon name="branches" />页面关系图</button>
                      <button onClick={()=>manage('backlinks',current)}><Icon name="branches" />反向引用</button>
                      {!protectedMode && <>
                        <SourceActions page={current} busy={busy}
                          copy={() => manage('new', current, current.parentId ?? undefined)}
                          toggle={() => {
                            setMenu('')
                            void actionable(async () => {
                              await api('pages/' + current.id, 'PATCH', {isTemplate: !current.isTemplate}, undefined, scopeHeaders(scope))
                              await pagesList()
                            })
                          }}/>
                        <button onClick={() => manage('rename', current)}><Icon name="newPage" />重命名</button>
                      </>}
                      {mobileRead && <button onClick={() => manage('history')}><Icon name="history" />版本历史</button>}
                      {active && <button onClick={()=>showDocument('present')} title="演示模式 · Ctrl / ⌘ + Shift + Y"><Icon name="present" />演示模式</button>}
                      <button onClick={() => manage('exchange')}><Icon name="exchange" />{titleOf.exchange}</button>
                    </>
                  )}
                  <button
                    onClick={() => {
                      rememberReadingPosition()
                      setWide(!wide)
                      setMenu('')
                    }}
                  >
                    <Icon name="width" />{wide ? '标准宽度' : '宽版正文'}
                  </button>
                  <button onClick={()=>{setMenu('');setLibrary(true)}}><Icon name="file" />离线阅读</button>
                  {!reference&&lastRef.current&&<button onClick={()=>reopen(lastRef.current)}>重开参考页</button>}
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
        {!modal && creation.pending.map(item => <CreationNotice key={item.body.key} item={item} disabled={busy || protectedMode}
          retry={() => void actionable(async () => {
            const before = request.current
            const id = await creation.retry(item)
            if (before === request.current) await open(id)
          })}
          dismiss={() => void actionable(() => creation.dismiss(item))}/>)}
        {endangered && <div className="ws-notice" role="alert">
          「{endangered.page.title}」有未保存的修改，请返回下载草稿或重试。
          <button onClick={() => returnToDraft(endangered)}>返回处理</button>
        </div>}
        {cacheWarning && <div className="ws-notice" role="alert">无法保存访问限制。当前会话已停用该页离线副本，请检查浏览器存储空间。</div>}
        {!online && !active?.page.live && <div className="ws-notice">离线模式 · 可继续{protectedMode || mobileRead ? '阅读' : '编辑'}已访问的页面</div>}
        {active?.room?.lost && <div className="ws-notice" role="alert">
          实时协作已变更。{active.room.dirty && <>本窗口有未同步的修改。<button onClick={downloadDraft}>下载草稿</button></>}
          <button disabled={loading} onClick={() => void open(active.page.id, undefined, 'replace', {refresh:true})}>重新载入</button>
        </div>}
        {active && !active.page.live && !active.paused && remoteVersion > active.version && <div className="ws-notice" role="status">
          本页有新版本 v{remoteVersion}
          <button onClick={() => {
            if (active.dirty || active.saving) return manage('history')
            const revision = active.version
            void open(active.page.id, undefined, 'replace', {refresh:true,
              canSwitch: () => !active.dirty && !active.saving && active.version === revision})
          }}>查看更新</button>
        </div>}
        {active && !active.page.live && <SaveAlerts writer={active} busy={busy || protectedMode} downloadDraft={downloadDraft}
          compare={() => manage('compare')} saveCopy={() => actionable(() => saveConflictCopy(active))} />}
        {draftList?.failed && draftList.owner === active && (
          <div className="ws-notice" role="alert">
            暂时无法读取此页的其他草稿，请重新打开页面后重试。
            <Tool name="close" label="关闭提示" click={() => setDraftList(undefined)} />
          </div>
        )}
        {active && drafts.length > 0 && (
          <div className="ws-notice">
            此页还有其他编辑会话的草稿。<button onClick={() => manage('recover')}>找回其他草稿</button>
          </div>
        )}
        {active && current ? (
          <main className="ws-document" onClickCapture={fileClick} aria-busy={loading}>
            <Editor
              key={active.page.id + '-' + active.initialKey}
              activeEditor={activeEditor}
              userId={user.id} pageId={active.page.id}
              title={current.title}
              pages={livePages}
              onHelp={showHelp}
              recoverChild={recoverChild}
              createChild={child => creation.create(child, active.page.id)}
              openTool={tool=>tool==='mindmap' || tool==='present' ? showDocument(tool) : manage(tool)}
              subpages={subpages}
              onOpenPage={open}
              content={active.initial}
              onReference={showReference}
              onGraph={showGraph}
              recent={recent} ancestors={ancestors}
              onBacklinks={blockId=>{setError('');setModal({type:'backlinks',page:current,blockId})}}
              desktopOutline={desktopOutline && !reference}
              outlineDrawerOpen={outlineDrawerOpen}
              onCloseOutline={closeOutline}
              initialOutline={active.initialOutline}
              onRoom={active.page.live ? active.observeRoom : undefined}
              onChange={active.editBlocks}
              sessionId={active.session} instanceId={active.conflict ? undefined : active.baseInstanceId}
              readOnly={protectedMode || mobileRead || restoring === active || active.paused}
              jump={jump}
            />
            {!protectedMode && unresolved>0 && <CommentBubbles key={active.page.id} role={{pageId:active.page.id}} total={unresolved}
              open={blockId=>setModal({type:'share',page:active.page,discussion:true,blockId})}/>}
          </main>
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
            {!protectedMode && <>
              <p>新建一个页面，开始写第一章。</p>
              <button className="ws-primary" onClick={() => manage('new')}>
                <Icon name="plus" />新建页面
              </button>
              <button className="ws-import" onClick={() => manage('exchange')}>
                <Icon name="import" size={16} />导入 Markdown 或图文包
              </button>
            </>}
          </main>
        ) : (
          <p className="ws-loading">正在读取页面…</p>
        )}
      </div>
      {mobileRead && !protectedMode && <QuickNote scope={scope} blocked={id=>{
        const w=writers.current.get(id)
        return !!(w?.dirty || w?.saving || w?.room?.dirty)
      }} refresh={async id=>{
        await pagesList()
        if(activeRef.current?.page.id===id && !activeRef.current.dirty && !activeRef.current.saving)
          await open(id,undefined,'replace',{refresh:true,canSwitch:()=>!activeRef.current?.dirty})
      }}/>}
      {mindMap && <MindMap {...mindMap} close={()=>setMindMap(undefined)} onJump={id=>setJump({id,seq:performance.now()})}/>}
      {library && <OfflineLibrary user={user.id} pages={livePages} current={current?.id} close={()=>setLibrary(false)}/>}
      {presentation && <Presentation {...presentation} close={()=>setPresentation(undefined)} />}
      {reference && <ReferencePane key={reference.seq} target={reference} userId={user.id}
        back={stack.current.length?()=>reopen(stack.current.pop()):undefined}
        swap={active&&reference.id!==active.page.id&&!reference.file&&!mobileRead?swap:undefined}
        mobile={mobileRead} close={closeReference} onOpen={open} onReference={showReference}/>}
      {modal && (
        <Dialog key={modal.type} title={modal.type === 'new' && modal.page ? '创建页面副本' : titleOf[modal.type]} close={dismiss}>
          {error && (
            <p role="alert" className="ws-notice">
              {error}
            </p>
          )}
          {blocking.map(w => <div className="ws-notice" role="alert" key={w.page.id}>
            「{w.page.title}」有未保存的修改，请先下载草稿或重试。
            <button onClick={() => returnToDraft(w)}>返回处理</button>
          </div>)}
          {['new', 'rename', 'move', 'delete'].includes(modal.type) && (
            <form onSubmit={formSubmit}>
              {(modal.type === 'new' || modal.type === 'rename') && (
                <label>
                  页面名称
                  <input
                    required
                    maxLength={300}
                    name="title"
                    disabled={modal.type === 'new' && (busy || !!modal.attempt)}
                    defaultValue={modal.attempt?.body.title ?? (modal.type === 'new' && modal.page
                      ? copyTitle(modal.page.title) : modal.page?.title)}
                    autoFocus
                    placeholder="输入页面名称"
                  />
                </label>
              )}
              {modal.interruptedChild ? (
                <p className="ws-template-note">父页已切换。继续会核对原请求并打开子页，不再向原文插入链接。</p>
              ) : modal.type === 'new' && <TemplatePicker sourceRef={sourceRef} copy={modal.page} pages={livePages} ancestors={ancestors} disabled={busy || !!modal.attempt} />}
              {modal.attempt?.createdId && !busy && (
                <small className="ws-template-note">页面已创建，重试只会刷新目录并打开页面。</small>
              )}
              {modal.type === 'move' && (
                <label>
                  上级页面
                  <select name="parentId" defaultValue={modal.page?.parentId || ''}>
                    <option value="">工作区根目录</option>
                    {livePages
                      .filter(
                        (p) => p.id !== modal.page!.id && !ancestors(p).some((a) => a.id === modal.page!.id),
                      )
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {[...ancestors(p), p].map((p) => p.title).join(' / ')}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              {modal.type === 'delete' && (
                <p>
                  将「{modal.page!.title}」及{' '}
                  {livePages.filter((p) => ancestors(p).some((a) => a.id === modal.page!.id)).length}{' '}
                  个子页面移到回收站？
                </p>
              )}
              <footer>
                <button type="button" disabled={busy && (modal.type === 'delete' || modal.type === 'new')} onClick={dismiss}>
                  取消
                </button>
                <button className={modal.type === 'delete' ? 'ws-primary ws-destructive' : 'ws-primary'} disabled={busy || blocking.length > 0}>
                  {modal.attempt ? (modal.attempt.createdId ? '重新打开' : '重试创建') :
                    modal.type === 'delete' ? '移到回收站' : modal.type === 'new' ? (modal.page ? '创建副本' : '创建') : '确定'}
                </button>
              </footer>
            </form>
          )}
          {modal.type === 'help' && <CommandHelp />}
          {modal.type === 'namedShare' && <ShareManager userId={user.id} instanceId={active?.page.instanceId ?? user.instanceId} page={modal.page}/>}
          {modal.type === 'share' && modal.page && active && <SharePanel key={modal.page.id}
            pageId={modal.page.id} title={modal.page.title} quote={modal.query} blockId={modal.blockId}
            discussion={modal.discussion} onLocate={id => { close(); setJump({id, seq:performance.now()}) }}
            onModeChange={enabled => syncMode(active, enabled)} liveDirty={!!active.room?.dirty}
            unsaved={active.dirty || active.saving || !!active.room?.dirty}/>}
          {modal.type==='trash'&&<Trash pages={pages} refresh={pagesList}/>}
          {modal.type === 'graph' && current && <PageGraph id={current.id} onOpen={id => {close(); void open(id)}}/>}
          {modal.type === 'backlinks' && modal.page && <Backlinks id={modal.page.id} blockId={modal.blockId}
            pages={livePages} onOpen={(id,block)=>{close(); void open(id,block)}}
            onReference={(id,block)=>{close();showReference(id,block)}} onGraph={showGraph}/>}
          {modal.type === 'search' && (
            <Search currentId={current?.id} initialQuery={modal.query || ''} userId={user.id} pages={livePages} recent={recent} ancestors={ancestors}
              onReference={(id,block) => {close(); showReference(id,block)}}
              onOpen={(id, block) => {
                close()
                void open(id, block)
              }} />
          )}
          {modal.type === 'history' && active && (
            <VersionHistory key={active.initialKey + '/' + active.version} writer={active}
              readOnly={mobileRead || loading || restoring === active || active.paused}
              busy={busy} editorRef={activeEditor} close={close} onSettings={() => manage('retention')}
              onParagraphRestored={id => { close(); setJump({id, seq:performance.now()}) }}
              onRestore={(version, key) => actionable(() => restoreVersion(active, version, key))}
            />
          )}
          {modal.type === 'compare' && active?.conflict && (
            <>
              <div className="ws-compare">
                <div>
                  <h3>本机草稿</h3>
                  <VersionPreview doc={active.doc} />
                </div>
                <div>
                  <h3>服务器 v{active.conflict.version}</h3>
                  {!protectedMode && <p>在下方编辑服务器正文，可从本机草稿复制需要保留的内容。</p>}
                  <VersionPreview
                    key={active.conflict.version}
                    doc={active.conflict.doc}
                    onMerge={protectedMode ? undefined : doc => { active.applyMerge(doc); close() }}
                  />
                </div>
              </div>
              <footer>
                <button onClick={downloadDraft}>下载本机草稿</button>
                <button
                  className="ws-primary"
                  disabled={busy || protectedMode}
                  onClick={() => actionable(() => saveConflictCopy(active))}
                >
                  将草稿另存为新页
                </button>
              </footer>
            </>
          )}
          {modal.type === 'recover' && active && (
            <div className="ws-list">
              {drafts.map((d) => (
                <div className="ws-draft" key={d.session}>
                  <span>
                    {new Date(d.at).toLocaleString('zh-CN')} · v{d.version}
                    <small>{plain(d.doc).slice(-160)}</small>
                  </span>
                  <button
                    disabled={protectedMode || loading || busy || active.dirty || active.saving || active.page.live || active.paused}
                    onClick={() => actionable(() => recoverDraft(d, 'resume'))}
                  >
                    在原页继续编辑
                  </button>
                  <button
                    disabled={protectedMode || loading || busy}
                    onClick={() => actionable(() => recoverDraft(d, 'copy'))}
                  >
                    另存为新页
                  </button>
                </div>
              ))}
            </div>
          )}
          {modal.type === 'retention' && <Retention />}
          {modal.type === 'backups' && <Backups />}
          {modal.type === 'daily' && <DailySettings scope={scope} pages={livePages} ancestors={ancestors} close={close} />}
          {modal.type === 'tasks' && <Tasks userId={user.id} active={active} editor={activeEditor}
            writer={id => writers.current.get(id)} onOpen={(id,block) => { close(); void open(id,block) }} />}
          {modal.type === 'settings' && (
            <div className="ws-list">
              <div>
                <span>当前账号</span>
                <strong>{user.username}</strong>
              </div>
              {current&&<div>
                <span>仅本页设置宽度和字号</span>
                <input aria-label="仅本页设置宽度和字号" type="checkbox" checked={independent} onChange={()=>{rememberReadingPosition();toggleLayout()}}/>
              </div>}
              {independent&&<small className="tf-muted">关闭「仅本页」即可恢复默认布局。仅保存在本机。</small>}
              <div>
                <span>宽版正文</span>
                <input
                  type="checkbox"
                  aria-label="宽版正文"
                  checked={wide}
                  onChange={(e) => {
                    setWide(e.target.checked)
                  }}
                />
              </div>
              <div><span>外观主题</span><ThemePicker /></div>
              <div>
                <span>正文字号</span>
                <select aria-label="正文字号" value={font} onChange={e => {
                  setFont(e.target.value)
                }}>
                  <option value="small">小</option>
                  <option value="normal">标准</option>
                  <option value="large">大</option>
                  <option value="xl">特大</option>
                </select>
              </div>
              <div>
                <span>显示内容块边界</span>
                <input type="checkbox" aria-label="显示内容块边界" checked={showBlocks} onChange={e => setShowBlocks(e.target.checked)}/>
              </div>
              <div>
                <span>专注模式快捷键</span>
                <kbd>F8</kbd>
              </div>
              {!protectedMode && <>
                <TimeZone zone={calendar.zone} disabled={busy} change={zone => void actionable(() => calendar.changeZone(zone))}/>
                <button className="ws-retention-link" onClick={() => manage('daily')}>
                  <Icon name="today" />今日速记设置<Icon name="chev" size={15} />
                </button>
                <button className="ws-retention-link" onClick={() => manage('retention')}>
                  <Icon name="history" />历史版本保留<Icon name="chev" size={15} />
                </button>
                <button className="ws-retention-link" onClick={() => manage('backups')}>
                  <Icon name="saved" />备份与恢复<Icon name="chev" size={15} />
                </button>
              </>}
              <button onClick={() => manage('logout')}>退出登录</button>
            </div>
          )}
          {modal.type === 'logout' && (
            <>
              {!blocking.length && <p>{active?.room?.dirty ? '本页有未同步的实时修改，请等待同步完成后再退出。' : '尚未同步的本机草稿会保留在此浏览器，再次登录同一账号后可以找回。'}</p>}
              <footer>
                <button disabled={busy} onClick={dismiss}>取消</button>
                <button
                  className="ws-primary"
                  disabled={busy || !!active?.room?.dirty || blocking.length > 0}
                  onClick={() =>
                    actionable(async () => {
                      if (atRisk().length) throw new Error('请先处理未保存的修改。')
                      await api('logout', 'POST')
                      await endPageSession()
                      finishSession(false)
                    })
                  }
                >
                  退出登录
                </button>
              </footer>
            </>
          )}
          {modal.type === 'exchange' && (
            <Exchange
              writer={active}
              saved={!!active && !active.dirty && !active.saving && !active.paused &&
                (!active.page.live || !!(active.room?.ready && !active.room.dirty && !active.room.lost))}
              pages={livePages}
              pageId={active?.page.id}
              doc={active?.room?.currentDoc() ?? active?.doc}
              title={active?.page.title || '我的文档'}
              scope={scope}
              onImport={protectedMode ? undefined : async selection => {
                const before = request.current
                const id = await creation.create(selection)
                if (before !== request.current) return
                if (!await open(id)) throw Error('页面已创建，暂时无法打开。请在这里重试，或从页面列表打开。')
                close()
              }}
            />
          )}
        </Dialog>
      )}
    </div></ReadingProtection>
  )
}
