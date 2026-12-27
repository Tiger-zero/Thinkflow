import { useReadingProtection } from './reading'
import { HistoryExtract } from './HistoryExtract'
import type {Editor} from '@tiptap/core'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { api, uuid, type Doc, type Writer } from './data'
import { paragraphChanges, restoreParagraph, type ParagraphChange } from './editor/paragraphHistory'
import { Icon } from './icons'
import ParagraphCompare from './ParagraphCompare'
import VersionPreview from './VersionPreview'

type Entry = { version: number; createdAt: string; pinned: boolean; guest?: boolean }
type Props = {
  writer: Writer
  editorRef: RefObject<Editor | null>
  close: () => void
  readOnly: boolean
  busy: boolean
  onSettings: () => void
  onRestore: (version: number, key: string) => Promise<void>
  onParagraphRestored: (id: string) => void
}

const batch = 50
const errorText = (e: unknown) => e instanceof TypeError ? '无法连接服务器，请检查网络后重试。' : String(e)

export default function VersionHistory({ writer, editorRef, close, readOnly, busy, onSettings, onRestore, onParagraphRestored }: Props) {
  const protectedMode = useReadingProtection()
  const { version, page: { id: pageId, live } } = writer
  const unsaved = writer.dirty || writer.saving || writer.paused || !!writer.room?.dirty
  const [entries, setEntries] = useState<Entry[]>([])
  const [more, setMore] = useState(false)
  const [pending, setPending] = useState(true)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<{ version: number; doc: Doc; key: string }>()
  const [review, setReview] = useState<{changes: ParagraphChange[]; seq: number}>()
  const confirmation = useRef<AbortController | null>(null)
  const path = 'pages/' + pageId + '/history'
  const disabled = busy || pending
  const blockReplacement = disabled || readOnly || protectedMode || live || unsaved || !!writer.room || !!writer.conflict

  useLayoutEffect(() => () => confirmation.current?.abort(), [writer, live, readOnly, protectedMode])

  useEffect(() => {
    let live = true
    void api<Entry[]>(path + '?limit=' + (batch + 1))
      .then(rows => {
        if (!live) return
        setEntries(rows.slice(0, batch))
        setMore(rows.length > batch)
      })
      .catch(e => { if (live) setError(errorText(e)) })
      .finally(() => { if (live) setPending(false) })
    return () => { live = false }
  }, [path])

  async function perform(action: () => Promise<void>) {
    if (disabled) return
    setError('')
    setPending(true)
    try {
      await action()
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) setError(errorText(e))
    } finally {
      setPending(false)
    }
  }

  function loadMore() {
    void perform(async () => {
      const rows = await api<Entry[]>(path + '?limit=' + (batch + 1) + '&before=' + entries.at(-1)!.version)
      setEntries(old => old.concat(rows.slice(0, batch)))
      setMore(rows.length > batch)
    })
  }

  function togglePin(entry: Entry) {
    if (protectedMode) return
    void perform(async () => {
      const pinned = !entry.pinned
      await api(path + '/' + entry.version, 'PATCH', { pinned })
      setEntries(old => old.map(v => v.version === entry.version ? { ...v, pinned } : v))
    })
  }

  function select(entry: Entry) {
    void perform(async () => {
      const { doc } = await api<{ doc: Doc }>(path + '/' + entry.version)
      // A retry after a lost response must refer to the same restore operation.
      setPreview({ version: entry.version, doc, key: uuid() })
    })
  }

  function compare() {
    if (!preview || blockReplacement) return
    const editor = editorRef.current
    if (!editor?.isEditable || editor.isDestroyed) return setError('编辑器尚未就绪，请稍后重试。')
    setError('')
    setReview({ changes: paragraphChanges(editor.state.doc, preview.doc), seq: writer.seq })
  }

  function confirm(change: ParagraphChange) {
    if (!review || !preview || blockReplacement) return
    void perform(async () => {
      const controller = new AbortController()
      confirmation.current = controller
      const fresh = await api<{version: number; doc: Doc}>(path + '/' + preview.version, 'GET', undefined, controller.signal)
      if (fresh.version !== preview.version) throw new Error('历史版本已变化，请重新选择。')
      // Another window can start a draft or enable live editing during the read.
      const others = await writer.others()
      if (controller.signal.aborted) return
      if (writer.dirty || writer.saving || writer.pending || writer.conflict || others.length)
        throw new Error('请先处理此页的未同步草稿，再重新对照。')
      const editor = editorRef.current
      if (!editor || editor.isDestroyed || writer.seq !== review.seq || writer.version !== version ||
          writer.paused || writer.page.live || writer.room)
        throw new Error('正文或编辑状态已变化，请重新对照。')
      restoreParagraph(editor, change, fresh.doc)
      onParagraphRestored(change.current.attrs.id)
    })
  }

  if (review && preview) return <div className="ws-history">
    {error && <p className="ws-notice" role="alert">{error}</p>}
    <ParagraphCompare version={preview.version} changes={review.changes} pending={pending}
      disabled={blockReplacement}
      onBack={() => { setReview(undefined); setError('') }} onConfirm={confirm} />
  </div>

  return (
    <div className="ws-history">
      <div className="ws-history-intro">
        <span>{protectedMode ? '阅读保护期间可以预览版本和复制文字。' : '标记为重要的版本将永久保留。'}</span>
        <button disabled={disabled || protectedMode} onClick={onSettings}>保留设置</button>
      </div>
      {error && <p className="ws-notice" role="alert">{error}</p>}
      {pending && !entries.length && <p role="status">正在读取历史版本…</p>}
      <div className="ws-list" aria-busy={pending}>
        {entries.map(v => {
          const pinLabel = v.pinned ? '取消 v' + v.version + ' 的重要标记' : '标记 v' + v.version + ' 为重要版本'
          return (
            <div key={v.version} className="ws-history-row">
              <button disabled={disabled} aria-pressed={preview?.version === v.version} onClick={() => select(v)}>
                v{v.version} · {new Date(v.createdAt).toLocaleString('zh-CN')}
                {v.guest && <small>匿名访客</small>}
                {v.version === version && <small>当前</small>}
              </button>
              <button className="ws-icon" aria-label={pinLabel} title={pinLabel} disabled={disabled || protectedMode}
                aria-pressed={v.pinned} onClick={() => togglePin(v)}>
                <Icon name="pin" />
              </button>
            </div>
          )
        })}
        {more && <button disabled={disabled} onClick={loadMore}>加载更早版本</button>}
      </div>
      {preview && (
        <>
          <VersionPreview key={preview.version} doc={preview.doc} />
          <HistoryExtract key={'extract-' + preview.version} doc={preview.doc} pageId={pageId} editor={editorRef.current} close={close}/>
          <footer>
            {unsaved && <small>{live ? '请等待实时同步完成。' : '请先处理未同步草稿。'}</small>}
            {!live && !writer.room && preview.version !== version &&
              <button disabled={blockReplacement} onClick={compare}>取回一段</button>}
            <button disabled={disabled || unsaved || protectedMode} onClick={() => {
              if (!live || window.confirm('恢复将替换所有协作者正在编辑的正文，未同步的修改可能丢失。确认恢复为新版？'))
                void onRestore(preview.version, preview.key)
            }}>
              将 v{preview.version} 恢复为新版
            </button>
          </footer>
        </>
      )}
    </div>
  )
}
