export interface QueueScope {
  instanceId?: string
  userId: string
  pageId: string
  sessionId: string
}

export function queueKey({instanceId,userId,pageId,sessionId}: QueueScope) {
  const parts = [instanceId,userId,pageId,sessionId]
  if (parts.every(Boolean)) return 'v2/' + parts.map(part=>encodeURIComponent(part!)).join('/')
}

interface FileTarget {
  anchor?: string
  trigger?: { text:string, size:number, offset?: number }
}
export type FilePosition = FileTarget & { pos:number }
export interface PendingFile extends FileTarget {
  id: string, page: string, file: File, kind: 'image' | 'attachment', placeholder?: string, alt?: string, compareId?: string
  at?: number
}

let connection: Promise<IDBDatabase> | undefined
function db() {
  if (!connection) connection = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('thinkflow-pending-files', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('files', { keyPath: 'id' }).createIndex('page', 'page')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => { connection = undefined; reject(request.error) }
  })
  return connection
}
export async function storedFiles(page: string | IDBKeyRange): Promise<PendingFile[]> {
  const handle = await db()
  return new Promise((resolve, reject) => {
    const req = handle.transaction('files').objectStore('files').index('page').getAll(page)
    req.onsuccess = () => resolve(req.result.sort((a,b)=>(a.at || 0)-(b.at || 0)))
    req.onerror = () => reject(req.error)
  })
}

// v1 indexed by pathname only. Never assign such records to a user or
// instance. Old rows are available for explicit local recovery, not retry.
export async function recoverableFiles(page: string, pageId: string) {
  const prefix = page.slice(0,page.lastIndexOf('/')+1)
  const [legacy,sessions] = await Promise.all([
    storedFiles('/p/'+pageId),storedFiles(IDBKeyRange.bound(prefix,prefix+'\uffff')),
  ])
  return [...legacy,...sessions.filter(item=>item.page !== page)]
}
export async function storeFile(file: PendingFile, remove = false) {
  const handle = await db()
  return new Promise<void>((resolve, reject) => {
    const tx = handle.transaction('files', 'readwrite')
    const store = tx.objectStore('files')
    if (remove) store.delete(file.id)
    else store.put(file)
    tx.oncomplete = () => resolve()
    tx.onabort = tx.onerror = () => reject(tx.error)
  })
}
