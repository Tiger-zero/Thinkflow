import { useEffect, useState } from 'react'
import { api, type Page } from './data'
import { allowedPages, onDenied } from './pageCache'
import { offlineHits, searchDelay, type Hit, type SearchKind } from './searchResults'

type Request = {
  userId: string
  pages: Page[]
  query: string
  kind: SearchKind
  root?: string
  dates?: string
}
type Result = {hits: Hit[], offline?: boolean, partial?: boolean, error?: string}

async function searchWorkspace(
  {userId,pages,query,kind,root,dates}: Request,
  signal: AbortSignal, progress: (result: Result) => void,
): Promise<Result> {
  try {
    const params = new URLSearchParams({q: query})
    if (root) params.set('root',root)
    if (kind) params.set('kind',kind)
    const hits = await api<Hit[]>('search?' + params + (dates || ''), 'GET', undefined, signal)
    return {hits}
  } catch (e) {
    // Never fall back to cached content on an authentication or server error.
    if (signal.aborted || !(e instanceof TypeError)) throw e
    if (dates) throw new Error('离线副本缺少完整时间记录，联网后可按日期筛选。')
  }
  const byId = new Map(pages.map(page => [page.id, page]))
  const hits = await offlineHits(allowedPages(userId, byId, signal), byId, query, signal,
    hits => progress({hits, offline:true, partial:true}), kind)
  return {hits, offline:true}
}

// The search dialog and inline references share cancellation, cache policy
// and cross-tab permission invalidation. Pass no request to stop a lookup.
export function useWorkspaceSearch(request?: Request) {
  const [result, setResult] = useState<(Result & Request)>()
  const {userId,pages,query,kind,root,dates} = request ?? {}
  useEffect(() => {
    setResult(undefined)
    if (!request) return
    const controller = new AbortController()
    const {signal} = controller
    const denied = new Set<string>()
    const unsubscribe = onDenied(id => {
      denied.add(id)
      setResult(prev => prev && {...prev, hits:prev.hits.filter(hit => hit.pageId !== id)})
    })
    const publish = (next: Result) => {
      if (signal.aborted) return
      const hits = denied.size ? next.hits.filter(hit => !denied.has(hit.pageId)) : next.hits
      setResult({...request, ...next, hits})
    }
    const timer = setTimeout(async () => {
      try {
        publish(await searchWorkspace(request,signal,publish))
      } catch (e) {
        publish({hits: [], error: e instanceof Error ? e.message : String(e)})
      }
    }, searchDelay(request.query))
    return () => {
      unsubscribe()
      controller.abort()
      clearTimeout(timer)
    }
  }, [userId,pages,query,kind,root,dates])
  if (result && result.userId === userId && result.pages === pages && result.query === query &&
      result.kind === kind && result.root === root && result.dates === dates) return result
}
