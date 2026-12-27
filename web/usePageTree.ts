import { useEffect, useMemo, useState } from 'react'
import { api } from './http'
import type { Page } from './model'
import { read, store } from './storage'

export type PageChange =
  | { type: 'rename'; id: string; title: string }
  | { type: 'move'; id: string; parentId: string | null }
  | { type: 'delete' | 'restore'; id: string }

function readRecent(key: string): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(key) || '[]')
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string').slice(0, 6) : []
  } catch {
    return []
  }
}

// Only page metadata and recent navigation belong here. Loading a document and
// reconciling a changed page with its active Writer remain workspace decisions.
export function usePageTree(userId: string) {
  const recentKey = 'thinkflow/' + userId + '/recent'
  const [pages, setPages] = useState<Page[]>([])
  const [recent, setRecent] = useState(() => readRecent(recentKey))
  const livePages = useMemo(() => pages.filter(page => !page.deletedAt), [pages])
  const byId = useMemo(() => new Map(pages.map(page => [page.id, page])), [pages])
  useEffect(() => {
    try { localStorage.setItem(recentKey, JSON.stringify(recent)) }
    catch { /* Storage restrictions must not interrupt navigation or autosave. */ }
  }, [recentKey, recent])

  function remember(id: string) {
    setRecent(prev => [id, ...prev.filter(item => item !== id)].slice(0, 6))
  }

  function ancestors(page: Page) {
    const seen = new Set([page.id])
    const chain: Page[] = []
    let id = page.parentId
    while (id && !seen.has(id)) {
      const parent = byId.get(id)
      if (!parent) break
      seen.add(id)
      chain.push(parent)
      id = parent.parentId
    }
    return chain.reverse()
  }

  async function pagesList() {
    const key = userId + '/pages'
    try {
      const all = await api<Page[]>('pages')
      setPages(all)
      await store([[key, all]]).catch(() => {})
      return all
    } catch (error) {
      if (!(error instanceof TypeError)) throw error
      const all = (await read<Page[]>(key)) || []
      setPages(all)
      return all
    }
  }

  async function updatePage(change: PageChange) {
    const path = 'pages/' + change.id
    switch (change.type) {
      case 'restore': await api(path + '/restore', 'POST'); break
      case 'delete': await api(path, 'DELETE'); break
      case 'rename': await api(path, 'PATCH', { title: change.title }); break
      case 'move': await api(path, 'PATCH', { parentId: change.parentId }); break
    }
    return pagesList()
  }

  return { pages, livePages, recent, remember, ancestors, pagesList, updatePage }
}
