import type { Draft } from './model'
import { list, read, store } from './storage'
import { uuid } from './uuid.js'

const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
// Reader-only sessions never claim a writer or create browser storage.
let tab: string | undefined
function writerTab() {
  if (tab) return tab
  const key = 'thinkflow-tab'
  try {
    tab = nav?.type === 'reload' && sessionStorage.getItem(key) || uuid()
    sessionStorage.setItem(key, tab)
  } catch { tab ??= uuid() }
  return tab
}

// A live writer owns its draft until the document closes. The browser also releases
// this lock on a process exit, when sessionStorage may no longer identify the tab.
async function lockDraft(key: string): Promise<(() => void) | undefined> {
  return new Promise((resolve, reject) => {
    navigator.locks.request('thinkflow-workspace/' + key, { ifAvailable: true }, (lock) => {
      if (!lock) return resolve(undefined)
      return new Promise<void>((release) => resolve(release))
    }).catch(reject)
  })
}

export const draftPrefix = (userId: string, pageId: string) => 'thinkflow/' + userId + '/draft/' + pageId + '/'

// A clean page can still have pending uploads. On revisit, Writer.open takes
// over before the previous writer stops. Share only that window's clean lease.
// A completed save can release the draft lock while the same tab still
// has staged files. Cloned tabs do not inherit this in-memory map.
const localSessions = new Map<string,string>()
const leases = new Map<string,{ count:number; release:()=>void }>()
export async function leaseSession(key: string, clean = false) {
  let lease = leases.get(key)
  if (lease && !clean) return
  if (!lease) {
    const release = navigator.locks ? await lockDraft(key) : () => {}
    if (!release) return
    lease = { count:0, release }
    leases.set(key,lease)
  }
  lease.count++
  let released = false
  return () => {
    if (released) return
    released = true
    if (--lease.count === 0) {
      leases.delete(key)
      lease.release()
    }
  }
}

export async function claimDraft(prefix: string, selected?: string) {
  // A window opened from another tab can inherit its sessionStorage. Without
  // exclusive locks, only a reload can safely reuse that window's selection.
  let remembered: string | null = null
  try { remembered = sessionStorage.getItem(prefix) } catch { /* Use a fresh lease. */ }
  const resume = remembered && (nav?.type === 'reload' || localSessions.get(prefix) === remembered)
  const tabId = writerTab()
  const own = remembered && (navigator.locks || resume) ? remembered : tabId
  const candidates = await list<Draft>(prefix)
  const preferred = candidates.find((d) => d.session === (selected || own))
    || (!selected && candidates.length === 1 ? candidates[0] : undefined)
  if (selected && !preferred) throw new Error('此草稿已在另一窗口处理，请重新打开页面。')
  // A browser without Web Locks may be actively writing a
  // draft without holding a lock. Only copy those across sessions by explicit choice.
  const canAdopt = preferred && (preferred.session === own || (navigator.locks && preferred.lockProtected))
  if (canAdopt) {
    const release = await leaseSession(prefix + preferred.session)
    if (release) {
      try {
        const draft = await read<Draft>(prefix + preferred.session)
        if (draft) return { draft, session: preferred.session, release }
        if (selected) throw new Error('此草稿已在另一窗口处理，请重新打开页面。')
      } catch (error) {
        release()
        throw error
      }
      release()
    } else if (selected) {
      throw new Error('另一窗口正在编辑此草稿，请关闭该窗口后继续，或将草稿另存为新页。')
    }
  }
  let session = !preferred && resume && remembered ? remembered : uuid()
  let release = await leaseSession(prefix + session, session === remembered)
  while (!release) {
    session = uuid()
    release = await leaseSession(prefix + session)
  }
  try {
    let copy: Draft | undefined
    if (selected) {
      const draft = await read<Draft>(prefix + selected)
      if (!draft) throw new Error('此草稿已在另一窗口处理，请重新打开页面。')
      copy = { ...draft, session, lockProtected: !!navigator.locks }
      await store([[prefix + session, copy]])
    }
    return { draft: copy, session, release }
  } catch (error) {
    release()
    throw error
  }
}

export function rememberDraftSession(prefix: string, session: string) {
  localSessions.set(prefix, session)
  try { sessionStorage.setItem(prefix, session) }
  catch { /* IndexedDB and the draft lock still protect this session. */ }
}
