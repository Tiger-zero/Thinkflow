import type { DocNode, Page, Snapshot } from '../model'

export type Hit = { pageId: string; title: string; blockId: string | null; text: string }
export type SearchFilter = { scope?: 'all' | 'title' | 'body'; rootId?: string }
const limit = 100

function titleHit(page: Page): Hit {
  return { pageId: page.id, title: page.title, blockId: null, text: page.title }
}

// Follow the current page tree, not the parent stored in an old snapshot. A
// folder needn't have a cached document for its children to be reachable.
function visibleTree(pages: readonly Page[], rootId?: string) {
  const live = pages.filter(page => !page.deletedAt)
  if (!rootId) return live
  const root = live.find(page => page.id === rootId)
  if (!root) return []
  const children = new Map<string, Page[]>()
  for (const page of live) {
    if (!page.parentId) continue
    const group = children.get(page.parentId)
    if (group) group.push(page)
    else children.set(page.parentId, [page])
  }
  const tree = [root]
  const seen = new Set([rootId])
  for (const page of tree) {
    for (const child of children.get(page.id) ?? []) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      tree.push(child)
    }
  }
  return tree
}

export function recentHits(pages: readonly Page[], recent: readonly string[], rootId?: string): Hit[] {
  const byId = new Map(visibleTree(pages, rootId).map(p => [p.id, p]))
  const hits: Hit[] = []
  for (const id of new Set(recent)) {
    const page = byId.get(id)
    if (page) hits.push(titleHit(page))
    if (hits.length === 6) break
  }
  return hits
}

// Match server/document_projection.go: only direct text belongs to a block. In particular,
// the same paragraph must not produce hits for its list, row or table.
function blockText(node: DocNode): string {
  if (node.type === 'image' || node.type === 'attachment') {
    const attrs = node.attrs
    return attrs?.alt || attrs?.name || attrs?.title || ''
  }
  let text = ''
  for (const child of node.content ?? []) {
    if (child.type === 'text') text += child.text ?? ''
    if (child.type === 'hardBreak') text += '\n'
  }
  return text
}

function excerpt(text: string, offset: number): string {
  // PostgreSQL counts characters. Limit the UTF-16 window before expanding
  // code points so a match in a long paragraph doesn't copy the whole block.
  const before = Array.from(text.slice(Math.max(0, offset - 48), offset)).slice(-24)
  const after = Array.from(text.slice(offset, offset + 250))
  return before.concat(after).slice(0, 125).join('')
}

export function searchCached(
  query: string, pages: readonly Page[], cached: readonly Snapshot[], instanceId?: string,
  { scope = 'all', rootId }: SearchFilter = {},
): Hit[] {
  const term = query.trim().toLowerCase()
  if (!term || (scope === 'body' && !instanceId)) return []
  const snapshots = new Map(cached.map(snapshot => [snapshot.id, snapshot]))
  const visible = visibleTree(pages, rootId).filter(page => {
    const snapshot = snapshots.get(page.id)
    return !instanceId || (snapshot && !snapshot.deletedAt && instanceId === snapshot.instanceId)
  }).sort((a, b) => {
    if (a.title !== b.title) return a.title < b.title ? -1 : 1
    return a.id.localeCompare(b.id)
  })

  // Title matches precede all blocks, including blocks in earlier pages.
  const hits: Hit[] = []
  if (scope !== 'body') {
    for (const page of visible) {
      if (page.title.toLowerCase().includes(term)) hits.push(titleHit(page))
      if (hits.length === limit) return hits
    }
  }
  // The active snapshot may be unavailable after a restore. The visible page
  // tree can identify titles, but cannot vouch for a cached body's instance.
  if (scope === 'title' || !instanceId) return hits
  function visit(page: Page, blocks: DocNode[]) {
    for (const node of blocks) {
      if (hits.length === limit) break
      if (node.type === 'text' || node.type === 'hardBreak') continue
      const text = blockText(node)
      const offset = text.toLowerCase().indexOf(term)
      if (node.attrs?.id && offset >= 0) {
        hits.push({ pageId: page.id, title: page.title, blockId: node.attrs.id, text: excerpt(text, offset) })
      }
      if (node.content) visit(page, node.content)
    }
  }
  for (const page of visible) {
    if (hits.length === limit) break
    visit(page, snapshots.get(page.id)!.doc.content)
  }
  return hits
}
