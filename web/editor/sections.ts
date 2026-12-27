import type { Node as DocNode } from '@tiptap/pm/model'
import { Fragment } from '@tiptap/pm/model'
import { dispatchIsolated } from './transactions.ts'
import { Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state'
import { ReplaceStep } from '@tiptap/pm/transform'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { uuid } from '../uuid.js'
import { remapCopiedHref, type LinkSource } from '../links.ts'
import type { DocNode as StoredNode } from '../model'

export interface Chapter {
  id: string
  title: string
  level: number
  parent: string | null
  start: number
  end: number
}

// Only a heading directly under the document starts a chapter. Table cells,
// blockquotes and list items may contain headings without ending a chapter.
export function chapters(doc: DocNode): Chapter[] {
  const result: Chapter[] = []
  const ancestors: Chapter[] = []
  doc.forEach((node, start) => {
    if (node.type.name !== 'heading') return
    const level = Number(node.attrs.level)
    while (ancestors.length && ancestors[ancestors.length - 1].level >= level) {
      ancestors.pop()!.end = start
    }
    const item = {
      id: String(node.attrs.id || ''), title: node.textContent || '未命名章节',
      level, parent: ancestors.at(-1)?.id ?? null, start, end: doc.content.size,
    }
    ancestors.push(item)
    result.push(item)
  })
  return result
}

// Number actual siblings before applying folds. A skipped heading level
// therefore doesn't produce a zero or duplicate a sibling's number.
export function chapterNumbers(items: readonly Chapter[]) {
  const labels = new Map<string, string>()
  const counts = new Map<string | null, number>()
  for (const {id, parent} of items) {
    const next = (counts.get(parent) ?? 0) + 1
    counts.set(parent, next)
    labels.set(id, (parent ? labels.get(parent) + '.' : '') + next)
  }
  return labels
}

// Build navigation and reorder targets in one pass. A skipped heading level
// starts a separate sibling group, even when the parent is the same.
export function outlineRows(items: Chapter[], folded: Set<string>) {
  const hidden = new Set<string>()
  const depths = new Map<string, number>()
  const groups = new Map<string, Chapter[]>()
  const rows = []
  for (const chapter of items) {
    const { id, parent, level } = chapter
    if (parent && (folded.has(parent) || hidden.has(parent))) {
      hidden.add(id)
      continue
    }
    const depth = parent ? (depths.get(parent) ?? 0) + 1 : 0
    depths.set(id, depth)
    const key = (parent ?? '') + ':' + level
    const siblings = groups.get(key) ?? []
    if (!siblings.length) groups.set(key, siblings)
    rows.push({ chapter, depth, siblings, index: siblings.length })
    siblings.push(chapter)
  }
  return rows
}

// The unfolded top-level headings are in document order. Measure the live
// positions (images and line wrapping can shift them) in logarithmic time.
export function headingAtLine(headings: readonly HTMLElement[], line: number) {
  let lo = 0, hi = headings.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const heading = headings[mid]
    if (!heading.isConnected) return
    if (heading.getBoundingClientRect().top <= line) lo = mid + 1
    else hi = mid
  }
  return headings[Math.max(0, lo - 1)]
}

// Search and reference paths use lowercase UUIDs. Historical documents can
// retain their original casing in both snapshots and the live editor.
function matchesBlockId(value: unknown, id: string) {
  return value === id || typeof value === 'string' && value.toLowerCase() === id
}

export function containsBlock(nodes: StoredNode[], id: string): boolean {
  const key = id.toLowerCase()
  function matches(node: StoredNode): boolean {
    return matchesBlockId(node.attrs?.id,key) || !!node.content?.some(matches)
  }
  return nodes.some(matches)
}

export function blockOffset(doc: DocNode, id: string): number | null {
  const key = id.toLowerCase()
  let found: number | null = null
  doc.descendants((node, pos) => {
    if (found !== null) return false
    if (matchesBlockId(node.attrs.id,key)) { found = pos; return false }
    return true
  })
  return found
}

export function moveSection(view: EditorView, sourceId: string, targetId: string, after: boolean): boolean {
  const index = chapters(view.state.doc)
  const source = index.find(s => s.id === sourceId)
  const target = index.find(s => s.id === targetId)
  if (!source || !target || target.id === source.id || target.level !== source.level || target.parent !== source.parent) return false
  return moveRange(view, source.start, source.end, after ? target.end : target.start)
}

export function moveRange(view: EditorView, from: number, to: number, dest: number): boolean {
  if (dest >= from && dest <= to) return false
  const { state } = view
  const moved = state.doc.content.cut(from, to)
  const tr = state.tr
  tr.delete(from, to)
  const position = dest > to ? dest - (to - from) : dest
  tr.insert(position, moved)
  tr.setSelection(TextSelection.near(tr.doc.resolve(position + 1)))
  dispatchIsolated(view, tr)
  return true
}

// Plain typing, IME commits and deletions contained within one text block.
export function editedTextPath(tr: Transaction): number[] | undefined {
  const step = tr.steps[0]
  if (tr.steps.length !== 1 || !(step instanceof ReplaceStep)) return
  const from = tr.before.resolve(step.from)
  if (!from.parent.isTextblock || !from.sameParent(tr.before.resolve(step.to))) return
  if (step.slice.openStart || step.slice.openEnd || step.slice.content.content.some(n => !n.isInline)) return
  return Array.from({ length: from.depth }, (_, depth) => from.index(depth))
}

type ChapterDisplay = { ids: Set<string>, numbered: boolean }
const foldKey = new PluginKey<ChapterDisplay & { decorations: DecorationSet }>('chapter-fold')

function chapterDecorations(doc: DocNode, {ids, numbered}: ChapterDisplay) {
  if (!ids.size && !numbered) return DecorationSet.empty
  const marks: Decoration[] = []
  const outline = chapters(doc)
  const numbers = numbered ? chapterNumbers(outline) : undefined
  let hiddenTo = -1
  const ranges = new Map(outline.filter(s => ids.has(s.id)).map(s => [s.start, s.end]))
  doc.forEach((node, pos) => {
    const label = numbers?.get(node.attrs.id)
    if (label) marks.push(Decoration.node(pos, pos + node.nodeSize, { 'data-chapter-number': label }))
    if (pos < hiddenTo) marks.push(Decoration.node(pos, pos + node.nodeSize, { class: 'editor-fold-hidden' }))
    if (ranges.has(pos)) {
      hiddenTo = Math.max(hiddenTo, ranges.get(pos)!)
      marks.push(Decoration.node(pos, pos + node.nodeSize, { 'data-folded': 'true' }))
    }
  })
  return DecorationSet.create(doc, marks)
}

export function foldPlugin() {
  return new Plugin({
    key: foldKey,
    state: {
      init: () => ({ ids: new Set<string>(), numbered: false, decorations: DecorationSet.empty }),
      apply(tr, old) {
        const display = tr.getMeta(foldKey) as ChapterDisplay | undefined
        if (!display && (!tr.docChanged || (!old.numbered && !old.ids.size))) return old
        if (!display && editedTextPath(tr) !== undefined)
          return { ...old, decorations: old.decorations.map(tr.mapping, tr.doc) }
        const current = display ?? old
        return { ...current, decorations: chapterDecorations(tr.doc, current) }
      },
    },
    props: { decorations(state) { return foldKey.getState(state)?.decorations } },
  })
}
export function applyFold(view: EditorView, ids: Set<string>, numbered = false) {
  const current = foldKey.getState(view.state)
  if (current?.ids === ids && current.numbered === numbered) return
  view.dispatch(view.state.tr.setMeta(foldKey, { ids, numbered }))
}

export const pendingKey = new PluginKey<Map<string, number>>('upload-positions')
export function uploadPositions() {
  return new Plugin({
    key: pendingKey,
    state: {
      init: () => new Map<string, number>(),
      apply(tr, old) {
        const change = tr.getMeta(pendingKey) as { id: string, pos?: number } | undefined
        if (!tr.docChanged && !change) return old
        const next = new Map<string, number>()
        for (const [id, pos] of old) next.set(id, tr.mapping.map(pos))
        if (change?.pos !== undefined) next.set(change.id, change.pos)
        else if (change) next.delete(change.id)
        return next
      },
    },
  })
}

// Used for duplicating a block, including links between nodes in the copy.
export function duplicateFragment(fragment: Fragment, source: LinkSource = {}) {
  const ids = new Map<string, string>()
  fragment.descendants(node => {
    if (node.attrs.id) ids.set(node.attrs.id.toLowerCase(), uuid())
  })
  function copy(content: Fragment): Fragment {
    const nodes: DocNode[] = []
    content.forEach(node => {
      const marks = node.marks.map(mark => {
        if (mark.type.name !== 'link') return mark
        const href = String(mark.attrs.href || '')
        const mapped = remapCopiedHref(href, ids, source)
        return mapped === href ? mark : mark.type.create({ ...mark.attrs, href: mapped })
      })
      nodes.push(node.isText ? node.mark(marks) : node.type.create(
        node.attrs.id ? { ...node.attrs, id: ids.get(node.attrs.id.toLowerCase()) } : node.attrs,
        copy(node.content), marks,
      ))
    })
    return Fragment.from(nodes)
  }
  return copy(fragment)
}
