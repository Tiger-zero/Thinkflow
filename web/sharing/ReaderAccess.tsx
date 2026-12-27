import { useEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { api, HttpError } from '../http'
import { isId } from '../links'
import type { Doc } from '../model'

type Snapshot = { title: string; version: number; revision?: string; username: string; expiresAt: string; doc: Doc }
type Status = 'loading' | 'login' | 'denied' | 'offline' | 'failed'
type View = {status: Status} | {status: 'page'; page: Snapshot}

export async function readerSnapshot(id: string, previous: Pick<Snapshot,'version' | 'revision'> | undefined, signal: AbortSignal) {
  const denied = () => new HttpError(404, {})
  if (!isId(id)) throw denied()
  const path = 'shared/' + id
  if (previous) {
    const check = await fetch('/api/' + path, {
      method:'HEAD', cache:'no-store', credentials:'same-origin', redirect:'error', signal,
    })
    if (!check.ok) throw new HttpError(check.status, {})
    const head = Number(check.headers.get('X-Share-Version'))
    if (!Number.isSafeInteger(head) || head < 1) throw Error('无法确认分享版本。')
    const revision = check.headers.get('X-Share-Revision') ?? undefined
    if (previous.version === head && previous.revision === revision) return
  }
  const page = await api<Snapshot>(path, 'GET', undefined, signal)
  if (!(Date.parse(page.expiresAt) > Date.now())) throw denied()
  return page
}

export function useReader(id: string) {
  const [view, setView] = useState<View>({status:'loading'})
  const [attempt, setAttempt] = useState(0)
  function reload() {
    setView({status:'loading'})
    setAttempt(n => n+1)
  }
  useEffect(() => {
    let page: Snapshot | undefined
    let request: AbortController | undefined
    let timer: number, expiry: number
    function clear(status: Status) {
      request?.abort()
      request = page = undefined
      clearTimeout(timer)
      clearTimeout(expiry)
      setView({status})
    }
    async function refresh() {
      if (!navigator.onLine) return clear('offline')
      if (request) return
      const active = request = new AbortController()
      const timeout = window.setTimeout(() => clear('failed'), 15_000)
      try {
        const result = await readerSnapshot(id, page, active.signal)
        if (active.signal.aborted) return
        if (result) page = result
        if (!page) return clear('failed')
        // Keep the expiry independent of the next network response, including
        // when the server becomes unreachable during revalidation.
        const remaining = Date.parse(page.expiresAt) - Date.now()
        if (remaining <= 0) return clear('denied')
        if (result) setView({status:'page', page})
        clearTimeout(expiry)
        if (remaining < 2**31) expiry = window.setTimeout(() => clear('denied'), remaining)
        clearTimeout(timer)
        timer = window.setTimeout(refresh, 10_000)
      } catch (err) {
        if (active.signal.aborted) return
        if (err instanceof HttpError && err.status === 401) clear('login')
        else if (err instanceof HttpError && [403,404].includes(err.status)) clear('denied')
        else clear(navigator.onLine ? 'failed' : 'offline')
      } finally {
        clearTimeout(timeout)
        if (active === request) request = undefined
      }
    }
    const offline = () => clear('offline')
    const focus = () => { if (page) void refresh() }
    const leave = () => flushSync(() => clear('loading'))
    const resume = (event: PageTransitionEvent) => { if (event.persisted) void refresh() }
    window.addEventListener('offline', offline)
    window.addEventListener('online', refresh)
    window.addEventListener('focus', focus)
    window.addEventListener('pagehide', leave)
    window.addEventListener('pageshow', resume)
    void refresh()
    return () => {
      request?.abort()
      clearTimeout(timer)
      clearTimeout(expiry)
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', refresh)
      window.removeEventListener('focus', focus)
      window.removeEventListener('pagehide', leave)
      window.removeEventListener('pageshow', resume)
    }
  }, [id, attempt])
  return {view, reload}
}
