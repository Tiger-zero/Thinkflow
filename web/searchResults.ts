import type { JSONContent } from '@tiptap/core'
import type { Page, Snapshot } from './data'

export type Hit = { pageId: string; title: string; blockId: string | null; text: string }
export type SearchKind = '' | 'titles' | 'body' | 'blocks'

export function searchDelay(query: string) {
  return query && Array.from(query).length < 3 ? 240 : 160
}

function inlineContent({type}: JSONContent) {
  return type === 'paragraph' || type === 'heading' || type === 'footnote' || type === 'codeBlock'
}

// Match docInspector.visit and inspectAsset in server/document.go. Style
// boundaries do not add whitespace, and only the first asset label is indexed.
export function plain(node: JSONContent): string {
  if (node.type === 'hardBreak') return '\n'
  if (node.type === 'image' || node.type === 'attachment') {
    const {alt, name, title} = node.attrs || {}
    return alt || name || title || ''
  }
  if (node.text) return node.text
  return (node.content || []).map(plain).filter(Boolean).join(inlineContent(node) ? '' : '\n')
}

// Search each paragraph in a container separately, keeping its own jump target.
function* searchBlocks(nodes: JSONContent[]): Generator<JSONContent> {
  for (const node of nodes) {
    if (node.content?.length && !inlineContent(node)) yield* searchBlocks(node.content)
    else yield node
  }
}

export function titleHit(page: Page): Hit {
  return { pageId: page.id, title: page.title, blockId: null, text: page.title }
}

// PostgreSQL substring counts Unicode code points. Only decode a small
// window on either side of a match even in a very long paragraph.
function excerpt(text: string, index: number) {
  const before = Array.from(text.slice(Math.max(0, index - 48), index)).slice(-24)
  return before.join('') + Array.from(text.slice(index, index + 250)).slice(0,125 - before.length).join('')
}

// Keep IndexedDB order and append only. Yield even within a single long page,
// so a changed query can interrupt conversion without waiting for the next read.
export async function offlineHits(
  snapshots: AsyncIterable<Snapshot>, pages: ReadonlyMap<string, Page>, query: string,
  signal: AbortSignal, progress: (hits: Hit[]) => void,
  kind: SearchKind = '',
) {
  const term = query.toLowerCase()
  const hits: Hit[] = []
  let processed = 0, shown = 0, lastUpdate = 0
  function publish() {
    if (hits.length === shown || (shown && performance.now() - lastUpdate < 80)) return
    progress(hits.slice())
    shown = hits.length
    lastUpdate = performance.now()
  }
  for await (const snapshot of snapshots) {
    signal.throwIfAborted()
    const page = pages.get(snapshot.id)
    if (!page || page.deletedAt || snapshot.deletedAt) continue
    if ((!kind || kind === 'titles') && page.title.toLowerCase().includes(term)) hits.push(titleHit(page))
    if (kind === 'titles') continue
    for (const node of searchBlocks(snapshot.doc.content)) {
      if (++processed % 512 === 0) {
        publish()
        await new Promise(resolve => setTimeout(resolve, 0))
        signal.throwIfAborted()
      }
      if (kind === 'blocks' && !['paragraph','heading','codeBlock'].includes(node.type ?? '')) continue
      const text = plain(node)
      const index = text.toLowerCase().indexOf(term)
      if (index < 0) continue
      hits.push({
        pageId: page.id, title: page.title, blockId: node.attrs?.id,
        text: excerpt(text, index),
      })
    }
    publish()
  }
  signal.throwIfAborted()
  return hits
}
