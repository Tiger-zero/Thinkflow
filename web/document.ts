import { uuid } from './uuid.js'
import { remapCopiedHref, type LinkSource } from './links.ts'
import type { Doc, DocNode } from './model'

export const emptyDoc = (): Doc => ({ type: 'doc', content: [{ type: 'paragraph' }] })

export function walkDocument(node: DocNode, visit: (node: DocNode) => void) {
  visit(node)
  node.content?.forEach(child => walkDocument(child, visit))
}

// Called on demand with the writer's current document, including unsaved edits.
export function documentStats(doc: Doc) {
  const stats = { characters: 0, tasks: 0, completed: 0 }
  walkDocument(doc, node => {
    if (node.type === 'text') {
      for (const char of node.text ?? '') if (!/\s/u.test(char)) stats.characters++
    } else if (node.type === 'taskItem') {
      stats.tasks++
      if (node.attrs?.checked === true) stats.completed++
    }
  })
  return stats
}

export function copyDoc(doc: Doc, source: LinkSource = {}): Doc {
  const result = structuredClone(doc)
  const ids = new Map<string, string>()
  walkDocument(result, (n) => {
    if (n.attrs?.id) {
      const id = uuid()
      ids.set(String(n.attrs.id).toLowerCase(), id)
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
