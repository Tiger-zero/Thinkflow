import { uuid } from './uuid.js'
import { remapCopiedHref, type LinkSource } from './links.ts'
import type { Doc, DocNode } from './model'

export function walkDocument(node: DocNode, visit: (node: DocNode) => void) {
  visit(node)
  node.content?.forEach(child => walkDocument(child, visit))
}

export function copyDoc(doc: Doc, from?: string | LinkSource): Doc {
  const source = typeof from === 'string' ? { pageId: from, origin: globalThis.location?.origin } : from ?? {}
  const result = structuredClone(doc)
  const ids = new Map<string, string>()
  walkDocument(result, (n) => {
    if (typeof n.attrs?.id === 'string' && n.attrs.id) {
      const id = uuid()
      ids.set(n.attrs.id.toLowerCase(), id)
      n.attrs.id = id
    }
  })
  walkDocument(result, (n) => {
    for (const m of n.marks || []) {
      if (m.type !== 'link') continue
      if (typeof m.attrs?.href === 'string') m.attrs.href = remapCopiedHref(m.attrs.href, ids, source)
    }
  })
  return result
}
