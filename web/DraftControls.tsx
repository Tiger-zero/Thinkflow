import { useSyncExternalStore } from 'react'
import type { Writer } from './data'
import { feature } from './feature'
import { Icon } from './icons'
import type { DocNode, Draft } from './model'

const VersionPreview = feature('版本预览', () => import('./VersionPreview'))

function plain(doc: DocNode): string {
  return [doc.text || '', ...(doc.content || []).map(plain)]
    .filter(Boolean)
    .join(doc.type === 'paragraph' || doc.type === 'heading' ? '' : '\n')
}

function downloadDraft(writer: Writer) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify({ title: writer.page.title, doc: writer.doc })], { type: 'application/json' }),
  )
  const a = document.createElement('a')
  a.download = writer.page.title + '.草稿.json'
  a.href = url
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 3000)
}

export function SaveStatus({ writer, hasDrafts }: { writer: Writer; hasDrafts: boolean }) {
  useSyncExternalStore(writer.subscribe, writer.getRevision)
  const status = !writer.dirty && hasDrafts ? '有待找回的本机草稿' : writer.status
  const warning = writer.error || writer.conflict || writer.storageError || hasDrafts
  return (
    <span
      className={'ws-status' + (warning ? ' warn' : writer.saving ? ' saving' : '')}
      role="status"
      title={writer.storageError || writer.error || status}
    >
      <Icon name={warning ? 'warning' : writer.saving ? 'circle' : writer.dirty ? 'file' : 'saved'} size={17} />
      <span>{status}</span>
    </span>
  )
}

export function SaveAlerts({ writer, busy, readOnly, compare, saveCopy }: {
  writer: Writer; busy: boolean; readOnly: boolean; compare: () => void; saveCopy: () => void
}) {
  useSyncExternalStore(writer.subscribe, writer.getRevision)
  return <>
    {writer.storageError && (
      <div className="ws-notice" role="alert">
        {writer.storageError}
        <button onClick={() => downloadDraft(writer)}>下载草稿</button>
      </div>
    )}
    {writer.error && (
      <div className="ws-notice">
        {writer.error}
        <button disabled={readOnly} onClick={() => writer.flush()}>重试保存</button>
      </div>
    )}
    {writer.conflict && (
      <div className="ws-notice">
        {writer.instanceConflict
          ? '站点已恢复或无法确认草稿来源。已保留本机草稿，请核对两个版本后再保存。'
          : '另一个标签页已保存新版本，本机草稿已保留。'}
        <button onClick={compare}>查看两个版本</button>
        <button disabled={busy || readOnly} onClick={saveCopy}>将草稿另存为新页</button>
      </div>
    )}
  </>
}

export function ConflictDialog({ writer, busy, readOnly, close, saveCopy }: {
  writer: Writer; busy: boolean; readOnly: boolean; close: () => void; saveCopy: () => void
}) {
  const { conflict } = writer
  if (!conflict) return null
  return <>
    <div className="ws-compare">
      <div>
        <h3>本机草稿</h3>
        <VersionPreview doc={writer.doc} />
      </div>
      <div>
        <h3>服务器 v{conflict.version}</h3>
        <p>{readOnly ? '只读期间可对照两个版本，恢复编辑后可继续合并。' : '在下方编辑服务器正文，可从本机草稿复制需要保留的内容。'}</p>
        <VersionPreview
          key={conflict.version}
          readOnly={readOnly}
          doc={conflict.doc}
          onMerge={doc => { writer.applyMerge(doc); close() }}
        />
      </div>
    </div>
    <footer>
      <button onClick={() => downloadDraft(writer)}>下载本机草稿</button>
      <button className="ws-primary" disabled={busy || readOnly} onClick={saveCopy}>将草稿另存为新页</button>
    </footer>
  </>
}

export function RecoveryDialog({ drafts, busy, unsaved, onResume, onCopy }: {
  drafts: Draft[]; busy: boolean; unsaved: boolean
  onResume: (session: string) => void; onCopy: (draft: Draft) => void
}) {
  return (
    <div className="ws-list">
      {drafts.map(d => (
        <div className="ws-draft" key={d.session}>
          <span>
            {new Date(d.at).toLocaleString('zh-CN')} · v{d.version}
            <small>{plain(d.doc).slice(-160)}</small>
          </span>
          <button disabled={busy || unsaved} onClick={() => onResume(d.session)}>在原页继续编辑</button>
          <button disabled={busy} onClick={() => onCopy(d)}>另存为新页</button>
        </div>
      ))}
    </div>
  )
}
