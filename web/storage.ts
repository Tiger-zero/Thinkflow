import { applyEdit, type BlockEdit } from './editor/changes'
import type { Draft } from './model'

export type StorageEntry = [IDBValidKey, unknown]

const workspace = 'thinkflow-workspace'
let opened: Promise<IDBDatabase> | undefined
function db() {
  if (!opened)
    opened = new Promise((resolve, reject) => {
      const req = indexedDB.open(workspace, 1)
      req.onupgradeneeded = () => req.result.createObjectStore('items')
      req.onerror = () => {
        opened = undefined
        reject(req.error)
      }
      req.onsuccess = () => resolve(req.result)
    })
  return opened
}

// A reader may sign in after an author's cookie expires. Keep the author's
// drafts, but don't let the next offline launch open that account.
export async function clearOfflineIdentity() {
  if (typeof indexedDB === 'undefined') return
  if (!opened && indexedDB.databases) {
    const databases = await indexedDB.databases().catch(() => undefined)
    if (databases && !databases.some(db => db.name === workspace)) return
  }
  await store([['identity', undefined]])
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
export async function store(entries: StorageEntry[]) {
  const database = await db()
  return new Promise<void>((resolve, reject) => {
    const tx = database.transaction('items', 'readwrite')
    const items = tx.objectStore('items')
    try {
      for (const [key, value] of entries) {
        if (typeof key === 'string' && key.includes('/draft/')) items.delete(patchKeys(key))
        if (value === undefined) items.delete(key)
        else items.put(value, key)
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

// Pin a new draft's own base with its first patch. Compact periodically to
// bound replay without serializing the entire document on each keystroke.
export function draftEntries(key: string, snapshot: Draft, base?: Draft, patch?: BlockEdit): StorageEntry[] {
  const { seq, at } = snapshot
  if (!patch || seq % 128 === 0) return [[key, snapshot]]
  const entries: StorageEntry[] = base ? [[key, base]] : []
  entries.push([[key, seq], { seq, at, patch }])
  return entries
}
