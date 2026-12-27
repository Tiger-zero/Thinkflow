import type { Node as EditorNode } from '@tiptap/pm/model'
import { uuid } from './uuid.js'
import { applyEdit, matchesEdit, type BlockEdit } from './editor/changes'
import { api, HttpError } from './http'
import { draftEntries, list, store, type StorageEntry } from './storage'
import { claimDraft, draftPrefix } from './drafts'
import { copyDoc } from './document'
import { snapshotKey } from './snapshot'
import type { Doc, Draft, Pending, Snapshot, User } from './model'

// Keep the existing public API while the writer owns save ordering and conflict decisions.
export { uuid, api, HttpError, list, store, copyDoc }
export { read } from './storage'
export { tab } from './drafts'
export { emptyDoc } from './document'
export type { Doc, Draft, Page, Snapshot, User } from './model'

type Conflict = Pick<Snapshot, 'doc' | 'version' | 'instanceId'>
type DraftContent = Pick<Draft, 'doc' | 'baseInstanceId' | 'pending'>
export class Writer {
  initialKey = uuid()
  doc: Doc
  initialOutline?: Snapshot['outline']
  initial: Doc
  version: number
  baseInstanceId?: string
  seq: number
  status: string
  dirty: boolean
  pending?: Pending
  conflict?: Conflict
  error = ''
  storageError = ''
  saving = false
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false
  private writes = Promise.resolve()
  private key: string
  private draftPrefix: string
  private listeners = new Set<() => void>()
  private revision = 0
  getRevision = () => this.revision
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private notify() {
    this.revision++
    for (const listener of this.listeners) listener()
  }
  static async open(user: User, page: Snapshot, selected?: string): Promise<Writer> {
    const { draft, session, release } = await claimDraft(draftPrefix(user.id, page.id), selected)
    return new Writer(user, page, draft, session, release)
  }
  constructor(
    public user: User,
    public page: Snapshot,
    draft: Draft | undefined,
    readonly session: string,
    private release: () => void,
  ) {
    this.doc = this.initial = draft?.doc || page.doc
    this.version = draft?.version ?? page.version
    // A draft with an unknown baseline must never inherit the current
    // instance just because it was opened after a restore.
    this.baseInstanceId = draft ? draft.baseInstanceId : page.instanceId
    this.seq = draft?.seq ?? 0
    this.pending = draft?.pending
    this.dirty = !!draft
    this.status = draft ? '草稿已存本机' : '已保存到服务器'
    this.draftPrefix = draftPrefix(user.id, page.id)
    this.key = this.draftPrefix + session
  }
  rememberSession() {
    sessionStorage.setItem(this.draftPrefix, this.session)
  }
  async others() {
    return (await list<Draft>(this.draftPrefix)).filter((x) => x.session !== this.session).sort((a, b) => b.at - a.at)
  }
  private draft(): Draft {
    return {
      doc: this.doc,
      version: this.version,
      baseInstanceId: this.baseInstanceId,
      seq: this.seq,
      pending: this.pending,
      at: Date.now(),
      session: this.session,
      lockProtected: !!navigator.locks,
      title: this.page.title,
    }
  }
  private write(entries: StorageEntry[], fallback?: Draft) {
    // A skipped patch would invalidate subsequent offsets. Repair the entire
    // checkpoint after any failed write, even when later edits were already queued.
    this.writes = this.writes.then(async () => {
      try {
        await store(this.storageError && fallback ? [[this.key, fallback]] : entries)
        if (this.storageError) {
          this.storageError = ''
          this.notify()
        }
      } catch {
        this.storageError = '本机存储失败，请立即下载草稿'
        this.notify()
      }
    })
    return this.writes
  }
  editBlocks = (patch: BlockEdit, before: EditorNode, after: EditorNode) => {
    // On drift, checkpoint the visible document instead of replaying an
    // offset against a different branch of a nested table or list.
    if (!matchesEdit(this.doc, before, patch)) return this.edit(after.toJSON())
    this.edit(applyEdit(this.doc, patch), patch)
  }
  edit(doc: Doc, patch?: BlockEdit) {
    if (this.stopped) return
    const base = !this.dirty ? this.draft() : undefined
    this.doc = doc
    this.seq++
    this.dirty = true
    const snapshot = this.draft()
    const seq = this.seq
    this.status = this.conflict ? '保存版本冲突' : '正在写入本机'
    this.notify()
    const entries = draftEntries(this.key, snapshot, base, patch)
    void this.write(entries, snapshot).then(() => {
      if (this.dirty && this.seq === seq && !this.saving && !this.conflict) {
        this.status = this.storageError ? '本地保存失败' : '草稿已存本机'
        this.notify()
      }
    })
    this.schedule()
  }
  applyMerge(doc: Doc) {
    const latest = this.conflict
    if (!latest) return
    this.version = latest.version
    this.baseInstanceId = latest.instanceId
    this.page = { ...this.page, ...latest, outline: undefined }
    this.pending = undefined
    this.conflict = undefined
    this.error = ''
    this.initial = doc
    this.initialOutline = undefined
    this.initialKey = uuid()
    this.edit(doc)
  }
  schedule(delay = 650) {
    clearTimeout(this.timer)
    if (!this.stopped && this.dirty && !this.conflict) this.timer = setTimeout(() => void this.flush(), delay)
  }
  private knownBaseline(draft: DraftContent = this) {
    return !!draft.baseInstanceId && draft.baseInstanceId === this.page.instanceId &&
      (!draft.pending || draft.pending.baseInstanceId === draft.baseInstanceId)
  }
  copyDraft(origin: string, draft: DraftContent = this) {
    // The page key survives a restore, but the server at this origin may have changed.
    const sameInstance = this.knownBaseline(draft) &&
      (!this.conflict || this.conflict.instanceId === draft.baseInstanceId)
    return copyDoc(draft.doc, { pageId: this.page.id, origin: sameInstance ? origin : undefined })
  }
  private compare({ doc, version, instanceId }: Conflict) {
    this.conflict = { doc, version, instanceId }
    this.status = '保存版本冲突'
  }
  get instanceConflict() {
    return !this.knownBaseline() || this.conflict?.instanceId !== this.baseInstanceId
  }
  checkBaseline() {
    if (this.dirty && !this.knownBaseline()) this.compare(this.page)
  }
  async flush() {
    clearTimeout(this.timer)
    if (!this.dirty || this.saving || this.stopped || this.conflict) return
    if (!navigator.onLine) {
      const seq = this.seq
      await this.writes
      if (this.stopped || this.seq !== seq || this.saving || !this.dirty) return
      this.status = this.storageError ? '本地保存失败' : '草稿已存本机'
      this.notify()
      return
    }
    this.saving = true
    this.error = ''
    let confirmed = false
    try {
      // A draft opened from an offline cache has not seen a live baseline yet.
      if (!this.knownBaseline()) {
        this.compare(await api<Snapshot>('pages/' + this.page.id))
        return
      }
      const request = (this.pending ||= {
        baseVersion: this.version,
        baseInstanceId: this.baseInstanceId,
        key: uuid(),
        doc: this.doc,
        seq: this.seq,
      })
      await this.write([[this.key, this.draft()]])
      this.status = '正在保存'
      this.notify()
      const path = 'pages/' + this.page.id
      const result = await api<{ version: number; headVersion?: number }>(path + '/content', 'PUT', request)
      if (result?.version !== request.baseVersion + 1) throw new Error('保存响应缺少正确的版本号')
      // A lost response can be retried after another tab has saved. The receipt
      // confirms our write, not that its content is still the latest snapshot.
      const headVersion = Math.max(result.headVersion ?? result.version, this.page.version)
      let latest: Snapshot | undefined
      if (headVersion > result.version) {
        latest = this.page.version === headVersion ? this.page : await api<Snapshot>(path)
        if (latest.instanceId !== request.baseInstanceId) {
          this.compare(latest)
          return
        }
        if (!(latest.version >= headVersion) || !latest.doc) throw new Error('未能读取最新版本')
      }
      confirmed = true
      this.pending = undefined
      this.version = result.version
      this.page = latest ?? { ...this.page, doc: request.doc, version: result.version, outline: undefined }
      this.dirty = this.seq !== request.seq
      this.status = this.dirty ? '草稿已存本机' : '已保存到服务器'
      if (latest && this.dirty) {
        this.compare(latest)
      } else if (latest) {
        this.version = latest.version
        this.doc = this.initial = latest.doc
        this.initialOutline = latest.outline
        this.initialKey = uuid()
        this.notify()
      }
      await this.write([
        [snapshotKey(this.user.id, this.page.id), this.page],
        [this.key, this.dirty ? this.draft() : undefined],
      ])
    } catch (e) {
      if (e instanceof HttpError && e.status === 409 && e.data.doc) {
        this.compare(e.data)
      } else {
        if (e instanceof HttpError && [400, 413, 422].includes(e.status)) {
          // A rejected snapshot cannot commit. Keep newer local edits for a fresh request.
          this.pending = undefined
          await this.write([[this.key, this.draft()]])
        }
        this.status = e instanceof HttpError ? '保存失败' : '草稿已存本机'
        this.error = e instanceof HttpError ? e.message : '网络不可用，恢复连接后重试'
      }
    } finally {
      this.saving = false
      if (this.stopped) void this.writes.then(this.release)
      this.notify()
      if (confirmed && this.dirty) this.schedule(50)
    }
  }
  stop() {
    this.stopped = true
    if (!this.saving) void this.writes.then(this.release)
    clearTimeout(this.timer)
    this.listeners.clear()
  }
  async discard() {
    const deletion = this.writes.then(() => store([[this.key, undefined]]))
    this.writes = deletion.catch(() => {})
    this.stop()
    await deletion
  }
}
