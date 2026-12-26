import { api, cachedPages, HttpError, read, setPagePolicy, store, uuid, type Page, type Snapshot, type User } from './data'

export type PageScope = { userId: string, instanceId: string, pageId: string }
const snapshotKey = (s: PageScope) => s.userId + '/page/' + s.pageId
const prefix = 'thinkflow/page-denial/'
// Match the snapshot key. A legacy tab may receive its first denial before
// it knows the instance. A successful read must still prove the instance.
const denialKey = (s: PageScope) => prefix + s.userId + '/' + s.pageId
const actorKey = 'thinkflow/workspace'
const actor = (user: User) => user.id + '/' + (user.instanceId || '')
// If a denial cannot be persisted, hold its generation in memory. A later
// online GET may be displayed but never used as an offline copy in this tab.
const disabled = new Map<string, string>()
function generation(s: PageScope) {
  const key = denialKey(s)
  return disabled.get(key) ?? localStorage.getItem(key)
}
export function offlineIdentityMatches(user: User) {
  return !!user.instanceId && localStorage.getItem(actorKey) === actor(user)
}
function sameActor(user: User) {
  return user.instanceId ? offlineIdentityMatches(user) : localStorage.getItem(actorKey)?.startsWith(user.id + '/')
}
const listeners = new Set<(id: string) => void>()
const channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('thinkflow-page-cache')
let session: {user: User; expire: () => void; warn: () => void} | undefined

export function onDenied(listener: (id: string) => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function pageScope(userId: string, pageId: string): PageScope {
  return {userId, pageId, instanceId: session?.user.id === userId ? session.user.instanceId || '' : ''}
}

export function isCurrentWorkspace(userId: string, instanceId: string) {
  const user = session?.user
  return !!user && userId === user.id && instanceId === user.instanceId &&
    offlineIdentityMatches(user)
}

function notify(key: string, failed: boolean) {
  if (!session || !key.startsWith(prefix + session.user.id + '/')) return
  // A sibling may persist a newer denial after this tab ran out of quota.
  // Its storage event must invalidate our in-memory generation as well.
  if (failed || disabled.has(key)) disabled.set(key, uuid())
  if (failed) session.warn()
  for (const listener of listeners) listener(key.slice(key.lastIndexOf('/') + 1))
}

// A storage event invalidates already displayed excerpts, including searches
// still processing an IndexedDB batch. A failed marker needs an independent
// channel: there will be no storage event in other tabs.
addEventListener('storage', e => {
  if (e.key?.startsWith(prefix)) notify(e.key, false)
  if (e.key === actorKey && session && !sameActor(session.user)) {
    const {expire} = session
    session = undefined
    expire()
  }
})
channel?.addEventListener('message', e => {
  if (typeof e.data === 'string') notify(e.data, true)
})

export async function denyPage(s: PageScope): Promise<void> {
  const key = denialKey(s)
  const alreadyDisabled = disabled.has(key)
  const token = uuid()
  disabled.set(key, token)
  try {
    // Never remove the generation, even after reauthorization. A response
    // issued before this denial must remain stale after the next success.
    localStorage.setItem(key, token)
    if (!alreadyDisabled) disabled.delete(key)
    notify(key, false)
  } catch {
    notify(key, true)
    channel?.postMessage(key)
  }
  // Do not touch user-created drafts or the explicit offline library.
  await store([[snapshotKey(s), undefined]]).catch(() => {})
}

export function allowed(s: PageScope, page: Snapshot) {
  return isCurrentWorkspace(s.userId, s.instanceId) && page.id === s.pageId && page.instanceId === s.instanceId && !page.deletedAt &&
    (page.cacheGeneration ?? null) === generation(s)
}

export async function readAllowed(s: PageScope): Promise<Snapshot | undefined> {
  if (!isCurrentWorkspace(s.userId, s.instanceId) || disabled.has(denialKey(s))) return
  const page = await read<Snapshot>(snapshotKey(s))
  if (page && allowed(s, page)) return page
}

export async function* allowedPages(userId: string, pages: ReadonlyMap<string, Page>, signal: AbortSignal) {
  for await (const page of cachedPages(userId, pages, signal)) {
    const scope = pageScope(userId, page.id)
    if (!disabled.has(denialKey(scope)) && allowed(scope, page)) yield page
  }
}

function stale() { return new HttpError(403, {message:'页面不存在或无权查看。'}) }

export async function acceptPage(s: PageScope, page: Snapshot): Promise<void> {
  if (!allowed(s, page)) throw stale()
  if (disabled.has(denialKey(s))) return
  await store([[snapshotKey(s), page]]).catch(() => {})
  if (!allowed(s, page)) throw stale()
}

export async function endPageSession() {
  session = undefined
  localStorage.removeItem(actorKey)
  await store([['identity', undefined]]).catch(() => {})
}

export function beginPageSession(user: User, expire: () => void, warn: () => void, offline = false) {
  const active = session = {user, expire, warn}
  // A legacy /me may know only the account. Don't replace a verified
  // sibling tab's identity while this tab awaits its first full page.
  if (!offline && !sameActor(user)) localStorage.setItem(actorKey, actor(user))
  setPagePolicy({
    start(pageId) {
      const scope = pageScope(user.id, pageId)
      const started = generation(scope)
      return async (status, page) => {
        if (session !== active || !sameActor(active.user)) throw stale()
        if (status === 401 || (page?.instanceId && active.user.instanceId && page.instanceId !== active.user.instanceId)) {
          await endPageSession()
          expire()
          if (page) throw new HttpError(401, {message:'工作区实例已更换，请重新登录。'})
          return
        }
        if (status === 403 || status === 404) return denyPage(scope)
        if (!page) return
        if (page.id !== pageId || page.deletedAt || !page.doc || !page.instanceId) throw stale()
        // Legacy /me responses lack an instance. Only a successful full page
        // can establish it. Never infer it from a cached target.
        if (!active.user.instanceId) {
          active.user = {...user, instanceId: page.instanceId}
          localStorage.setItem(actorKey, actor(active.user))
          await store([['identity', active.user]]).catch(() => {})
        }
        scope.instanceId = page.instanceId
        if (started) page.cacheGeneration = started
        else delete page.cacheGeneration
        if (!allowed(scope, page)) throw stale()
      }
    },
    // Writer.save also checkpoints the server snapshot. Skip only that entry
    // when an in-flight save outlives access, retaining the draft transaction.
    mayStore(key, page) {
      const scope = pageScope(user.id, page.id)
      return key === snapshotKey(scope) && !disabled.has(denialKey(scope)) && !!allowed(scope, page)
    },
  })
}

export async function loadPage(userId: string, id: string, signal?: AbortSignal) {
  let page: Snapshot
  try {
    page = await api<Snapshot>('pages/' + id, 'GET', undefined, signal)
  } catch (e) {
    if (!(e instanceof TypeError) || signal?.aborted) throw e
    return {page: await readAllowed(pageScope(userId, id)), offline: true}
  }
  await acceptPage(pageScope(userId, id), page)
  return {page, offline:false}
}
