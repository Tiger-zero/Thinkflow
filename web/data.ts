import type { Node as EditorNode } from '@tiptap/pm/model'
import { SaveTiming, saveTimingEnabled } from './saveTiming'
import { uuid } from './uuid.js'
import { copyDoc } from './document'
import { isId } from './links'
import { applyEdit, matchesEdit, paragraphPatch, type BlockEdit } from './editor/changes'
import { claimDraft, draftPrefix, rememberDraftSession } from './drafts'
import { api, HttpError, rejectedPatch } from './http'
import type { Doc, Draft, Pending, RoomState, Snapshot, User } from './model'
import { draftEntries, list, store, type StorageEntry } from './storage'

// Keep the workspace API stable. The writer coordinates saves, and all callers
// use the same transport, cache policy, draft leases and IndexedDB connection.
export { copyDoc, uuid }
export { api, HttpError, rejectedPatch, scopeHeaders } from './http'
export { emptyDoc, type Doc, type Draft, type Page, type Snapshot, type SiteScope, type RoomState,
  type User, type OnlineUser, type TemplateCopyRequest, type CreateReceipt } from './model'
export { setPagePolicy } from './pagePolicy'
export { cachedPages, clearOfflineIdentity, list, read, store } from './storage'

type Conflict = Pick<Snapshot, 'doc' | 'version' | 'instanceId'>
type DraftContent = Pick<Draft, 'doc' | 'baseInstanceId' | 'pending'>
export class Writer {
  room?: RoomState
  private liveShare = false
  get paused() { return this.liveShare && !this.page.live }
  setLiveShare(enabled: boolean) {
    if (this.liveShare === enabled) return
    this.liveShare = enabled
    if (enabled) clearTimeout(this.timer)
    else this.schedule()
    this.notify()
  }
  observeRoom = (room: RoomState) => {
    if (this.stopped) return
    this.room = room
    this.version = Math.max(this.version, room.version)
    this.notify()
  }
  initialKey = uuid()
  doc: Doc
  initialOutline?: Snapshot['outline']
  initial: Doc
  version: number
  baseInstanceId?: string
  seq: number
  private copy?: Draft['copy']
  private localSeq: number
  private confirmedSeq: number
  private readonly timing = saveTimingEnabled ? new SaveTiming() : undefined
  private storageFailed = false
  get hasUnprotectedEdits() {
    return !this.page.live && this.dirty && this.seq > Math.max(this.localSeq, this.confirmedSeq)
  }
  get storageError() {
    if (!this.storageFailed) return ''
    if (!this.dirty) return '已保存到服务器，离线副本未更新'
    return this.hasUnprotectedEdits ? '本地保存失败' : '本机保存记录未更新'
  }
  get status() {
    if (this.hasUnprotectedEdits) return this.storageFailed ? '最新修改尚未保存' : '正在写入本机'
    if (this.conflict) return '保存版本冲突'
    if (!this.dirty) return '已保存到服务器'
    return this.saving ? '正在保存' : '草稿已存本机'
  }
  dirty: boolean
  pending?: Pending
  conflict?: Conflict
  error = ''
  saving = false
  private checkpointRequired?: Pending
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
    // A room owns the document baseline. Never adopt a pre-existing local
    // draft into it. The recovery dialog still lists drafts for separate copies.
    if (page.live) {
      if (selected) throw new Error('此页正在实时协作，请将本机草稿另存为新页。')
      return new Writer(user, page, undefined, uuid(), () => {})
    }
    const {draft, session, release} = await claimDraft(draftPrefix(user.id,page.id), selected)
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
    this.copy = draft?.copy
    this.dirty = !!draft
    this.localSeq = this.seq
    this.confirmedSeq = draft ? -1 : this.seq
    this.draftPrefix = draftPrefix(user.id,page.id)
    this.key = this.draftPrefix + session
  }
  rememberSession() {
    rememberDraftSession(this.draftPrefix, this.session)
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
      copy: this.copy,
      at: Date.now(),
      session: this.session,
      lockProtected: !!navigator.locks,
      title: this.page.title,
    }
  }
  private write(entries: StorageEntry[], fallback?: Draft, phase: 'draft' | 'checkpoint' | 'cache' = 'draft') {
    // A skipped patch would invalidate subsequent offsets. Repair the entire
    // checkpoint after any failed write, even when later edits were already queued.
    // Capture the queued edit, never the possibly newer seq at completion.
    const seq = this.seq
    const attempt = phase === 'draft' ? 0 : this.timing?.attempt
    const result = this.writes.then(async () => {
      try {
        await store(this.storageFailed && fallback ? [[this.key, fallback]] : entries)
        this.timing?.mark(phase, seq, attempt)
        this.localSeq = seq
        if (this.storageFailed) {
          this.storageFailed = false
          this.notify()
        }
        return true
      } catch {
        this.timing?.mark('failed', seq, attempt, phase)
        this.storageFailed = true
        this.notify()
        return false
      }
    })
    this.writes = result.then(() => {})
    return result
  }
  private persistAttempt(request: Pending): Promise<boolean> {
    // Newer keystrokes belong to the recovery draft, never to this request.
    return this.write([[this.key, { ...this.draft(), pending: request }]], undefined, 'checkpoint')
  }
  retryLocal() {
    if (!this.stopped && this.hasUnprotectedEdits) void this.write([[this.key, this.draft()]])
  }
  editBlocks = (patch: BlockEdit, before: EditorNode, after: EditorNode) => {
    // On drift, checkpoint the visible document instead of replaying an
    // offset against a different branch of a nested table or list.
    if (!matchesEdit(this.doc, before, patch)) return this.edit(after.toJSON())
    this.edit(applyEdit(this.doc, patch), patch)
  }
  edit(doc: Doc, patch?: BlockEdit) {
    if (this.stopped || this.page.live) return
    const base = !this.dirty ? this.draft() : undefined
    this.doc = doc
    this.seq++
    this.dirty = true
    const snapshot = this.draft()
    const seq = this.seq
    this.timing?.mark('edit', seq)
    this.notify()
    const entries = draftEntries(this.key, snapshot, base, patch)
    void this.write(entries, snapshot).then(() => {
      if (this.dirty && this.seq === seq) this.notify()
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
    this.checkpointRequired = undefined
    this.conflict = undefined
    this.error = ''
    this.initial = doc
    this.initialOutline = undefined
    this.initialKey = uuid()
    this.edit(doc)
  }
  schedule(delay = 650) {
    clearTimeout(this.timer)
    if (!this.stopped && !this.page.live && !this.paused && this.dirty && !this.conflict && !this.checkpointRequired) this.timer = setTimeout(() => void this.flush(), delay)
  }
  private knownBaseline(draft: DraftContent = this) {
    return !!draft.baseInstanceId && draft.baseInstanceId === this.page.instanceId &&
      (!draft.pending || draft.pending.baseInstanceId === draft.baseInstanceId)
  }
  private localSource(draft: DraftContent) {
    // A restore can change the instance without changing the address or page ID.
    return this.knownBaseline(draft) &&
      (!this.conflict || this.conflict.instanceId === draft.baseInstanceId) &&
      (!this.user.instanceId || this.user.instanceId === draft.baseInstanceId)
  }
  copyDraft(origin: string, draft: DraftContent = this) {
    return copyDoc(draft.doc, {pageId: this.page.id, origin: this.localSource(draft) ? origin : undefined})
  }
  // A copy from another instance must not turn its absolute links into local
  // references. Keep the conservative client remapping for that case.
  draftInput(draft: DraftContent = this) {
    return this.localSource(draft)
      ? {doc:draft.doc, copyFrom:this.page.id}
      : {doc:this.copyDraft(location.origin,draft)}
  }
  recoveredCopy(draft: Draft) {
    const input = this.draftInput(draft)
    // The original tab may still own this draft. Derive a replay key without
    // writing to its lease. A new baseline can restart the edit sequence.
    if (!input.copyFrom || !isId(draft.session)) return input
    return {...input, copyKey:'recover-' + draft.session + '-' + draft.version + '-' + draft.seq}
  }
  async copyRequest() {
    const {seq} = this
    const {title,parentId} = this.page
    const input = this.draftInput()
    if (!input.copyFrom) return input
    if (this.copy?.seq !== seq || this.copy.title !== title || this.copy.parentId !== parentId)
      this.copy = {seq,title,parentId,key:uuid()}
    const copyKey = this.copy.key
    // Persist before the first POST. A lost acknowledgement or failed read
    // can then be retried from this draft after a reload.
    if (!await this.write([[this.key, this.draft()]]))
      throw Error('无法暂存草稿副本的请求键，请检查本机存储空间。')
    return {...input, copyKey}
  }
  private compare({ doc, version, instanceId }: Conflict) {
    this.conflict = { doc, version, instanceId }
  }
  get instanceConflict() {
    return !this.knownBaseline() || this.conflict?.instanceId !== this.baseInstanceId
  }
  checkBaseline() {
    if (this.dirty && !this.knownBaseline()) this.compare(this.page)
  }
  async flush() {
    clearTimeout(this.timer)
    if (!this.dirty || this.saving || this.stopped || this.conflict || this.page.live || this.paused) return
    if (!navigator.onLine) {
      const seq = this.seq
      await this.writes
      if (this.stopped || this.seq !== seq || this.saving || !this.dirty) return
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
      let request: Pending = (this.pending ||= {
        baseVersion: this.version,
        baseInstanceId: this.baseInstanceId,
        key: uuid(),
        doc: this.doc,
        patch: this.version === this.page.version ? paragraphPatch(this.page.doc, this.doc) : undefined,
        seq: this.seq,
      })
      const path = 'pages/' + this.page.id
      let result: { version: number; headVersion?: number }
      for (;;) {
        // Persist both the recovery snapshot and the exact attempt. A lost
        // acknowledgement must retry the same key, payload and baseline.
        if (this.timing) this.timing.attempt++
        const persisted = await this.persistAttempt(request)
        if (this.checkpointRequired === request) {
          if (!persisted) {
            clearTimeout(this.timer)
            this.error = '全文保存请求未写入本机，请释放存储空间后重试。'
            return
          }
          this.checkpointRequired = undefined
        }
        if (this.paused || this.stopped) return
        this.notify()
        const body = request.patch ? { ...request, doc: undefined } : request
        try {
          result = await api(path + '/content', 'PUT', body, undefined, undefined,
            saveTimingEnabled ? () => this.timing?.send(request.seq) : undefined)
          break
        } catch (error) {
          if (!request.patch || !rejectedPatch(error)) throw error
          this.timing?.finish(false)
          // The full snapshot has a different hash. Journal it with its own
          // key before retrying, keeping any newer keystrokes in this.doc.
          request = this.pending = { ...request, patch: undefined, key: uuid() }
          this.checkpointRequired = request
        }
      }
      if (result?.version !== request.baseVersion + 1) throw new Error('保存响应缺少正确的版本号')
      // A lost response can be retried after another tab has saved. The receipt
      // confirms our write, not that its content is still the latest snapshot.
      const headVersion = Math.max(result.headVersion ?? result.version, this.page.version)
      let latest: Snapshot | undefined
      if (headVersion > result.version) {
        latest = this.page.version === headVersion ? this.page : await api<Snapshot>(path)
        if (latest.instanceId !== request.baseInstanceId) {
          this.timing?.finish(false)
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
      this.confirmedSeq = request.seq
      this.timing?.finish(true)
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
        [this.user.id + '/page/' + this.page.id, this.page],
        [this.key, this.dirty ? this.draft() : undefined],
      ], undefined, 'cache')
    } catch (e) {
      this.timing?.finish(false)
      if (e instanceof HttpError && e.status === 409 && e.data.live) {
        this.setLiveShare(true)
      } else if (e instanceof HttpError && e.status === 409 && e.data.doc) {
        this.compare(e.data)
      } else {
        if (e instanceof HttpError && [400, 413, 422].includes(e.status)) {
          // A rejected snapshot cannot commit. Keep newer local edits for a fresh request.
          this.pending = undefined
          await this.write([[this.key, this.draft()]])
        }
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
