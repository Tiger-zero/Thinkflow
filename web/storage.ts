import { applyEdit, type BlockEdit } from './editor/changes'
import type { Draft, Page, Snapshot } from './model'
import { pagePolicy } from './pagePolicy'

export type StorageEntry = [IDBValidKey, unknown]

let opened: Promise<IDBDatabase> | undefined
function db() {
  if (!opened)
    opened = new Promise((resolve, reject) => {
      const req = indexedDB.open('thinkflow-workspace', 1)
      req.onupgradeneeded = () => req.result.createObjectStore('items')
      req.onerror = () => {
        opened = undefined
        reject(req.error)
      }
      req.onsuccess = () => resolve(req.result)
    })
  return opened
}
export async function clearOfflineIdentity() {
  // A reader in a fresh profile must not create a private workspace.
  if (typeof indexedDB === 'undefined') return
  const databases = await indexedDB.databases?.().catch(() => undefined)
  if (!opened && databases && !databases.some(db => db.name === 'thinkflow-workspace')) return
  await store([['identity', undefined]]).catch(() => {})
}

// The string key holds a complete checkpoint.
// Numeric sequence numbers sort compound keys in replay order in IndexedDB.
function patchKeys(key: string) {
  return IDBKeyRange.bound([key, 0], [key, Infinity])
}
async function loadDrafts(range: IDBKeyRange): Promise<Draft[]> {
  const database = await db()
  return new Promise((resolve, reject) => {
    const tx = database.transaction('items')
    const items = tx.objectStore('items')
    const drafts: Draft[] = []
    const scan = items.openCursor(range)
    scan.onsuccess = () => {
      const cursor = scan.result
      if (!cursor) return
      const draft: Draft = cursor.value
      const journal = items.getAll(patchKeys(String(cursor.key)))
      journal.onsuccess = () => {
        for (const entry of journal.result) {
          draft.doc = applyEdit(draft.doc, entry.patch)
          draft.seq = entry.seq
          draft.at = entry.at
        }
        drafts.push(draft)
        cursor.continue()
      }
    }
    tx.oncomplete = () => resolve(drafts)
    tx.onabort = () => reject(tx.error || new Error('读取草稿失败'))
  })
}
export async function read<T>(key: string): Promise<T | undefined> {
  if (key.includes('/draft/')) return (await loadDrafts(IDBKeyRange.only(key)))[0] as T | undefined
  const database = await db()
  return new Promise((resolve, reject) => {
    const req = database.transaction('items').objectStore('items').get(key)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}
export async function list<T>(prefix: string): Promise<T[]> {
  if (prefix.includes('/draft/')) return await loadDrafts(IDBKeyRange.bound(prefix, prefix + '\uffff')) as T[]
  const database = await db()
  return new Promise((resolve, reject) => {
    const req = database
      .transaction('items')
      .objectStore('items')
      .getAll(IDBKeyRange.bound(prefix, prefix + '\uffff'))
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}
// Close each cursor transaction before processing text, so searching never
// holds a read lock over a long document or delays the next draft write.
export async function* cachedPages(userId: string, pages: ReadonlyMap<string, Page>, signal: AbortSignal) {
  const database = await db()
  const prefix = userId + '/page/'
  let after = ''
  do {
    signal.throwIfAborted()
    const range = IDBKeyRange.bound(after || prefix, prefix + '\uffff', !!after)
    after = ''
    const batch = await new Promise<Snapshot[]>((resolve, reject) => {
      const tx = database.transaction('items')
      const scan = tx.objectStore('items').openCursor(range)
      const entries: Snapshot[] = []
      let scanned = 0
      scan.onsuccess = () => {
        const cursor = scan.result
        if (!cursor || signal.aborted) return
        const key = String(cursor.key)
        if (pages.has(key.slice(prefix.length))) entries.push(cursor.value)
        scanned++
        if (entries.length === 4 || scanned === 64) after = key
        else cursor.continue()
      }
      tx.oncomplete = () => resolve(entries)
      tx.onabort = () => reject(tx.error || new Error('读取离线副本失败'))
    })
    signal.throwIfAborted()
    yield* batch
  } while (after)
}
export async function store(entries: StorageEntry[]) {
  const database = await db()
  return new Promise<void>((resolve, reject) => {
    const tx = database.transaction('items', 'readwrite')
    const items = tx.objectStore('items')
    try {
      for (const [key, value] of entries) {
        if (typeof key === 'string' && key.includes('/draft/')) items.delete(patchKeys(key))
        if (value === undefined) items.delete(key)
        else if (typeof key !== 'string' || !key.includes('/page/') || pagePolicy?.mayStore(key, value as Snapshot)) {
          items.put(value, key)
        }
      }
    } catch (error) {
      tx.abort()
      reject(error)
      return
    }
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error || new Error('本机存储不可用'))
    tx.onerror = () => reject(tx.error)
  })
}

// Pin a new draft's baseline in the same transaction as its first edit.
// Periodic snapshots bound replay time, including nested block patches.
export function draftEntries(key: string, snapshot: Draft, base?: Draft, patch?: BlockEdit): StorageEntry[] {
  const { seq, at } = snapshot
  if (!patch || seq % 128 === 0) return [[key, snapshot]]
  const entries: StorageEntry[] = base ? [[key, base]] : []
  entries.push([[key, seq], { seq, at, patch }])
  return entries
}
