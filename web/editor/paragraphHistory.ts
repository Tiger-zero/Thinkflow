import type { Editor } from '@tiptap/core'
import { commitBlock } from './blockActions.ts'
import type { Node } from '@tiptap/pm/model'
import { isId } from '../links.ts'
import type { DocNode } from '../model'
import type { Doc } from '../data'

export type ParagraphChange = { doc: Node; current: Node; previous: Node; position: number; index: number }

// Only direct children have a stable, unambiguous replacement range here.
// Never walk into tables, quotes or lists when the same ID changes depth.
function paragraphs(snapshot: Doc) {
  const byId = new Map<string, DocNode | null>()
  for (const node of snapshot.content) {
    const id = node.attrs?.id
    if (node.type !== 'paragraph' || !isId(id)) continue
    const key = id.toLowerCase()
    byId.set(key, byId.has(key) ? null : node)
  }
  return byId
}

export function paragraphChanges(doc: Node, snapshot: Doc): ParagraphChange[] {
  const byId = paragraphs(snapshot)
  const changes: ParagraphChange[] = []
  doc.forEach((current, position, index) => {
    if (current.type.name !== 'paragraph' || !isId(current.attrs.id)) return
    const raw = byId.get(current.attrs.id.toLowerCase())
    if (!raw) return
    const previous = doc.type.schema.nodeFromJSON(raw)
    if (!current.content.eq(previous.content)) changes.push({ doc, current, previous, position, index })
  })
  return changes
}

export function restoreParagraph(editor: Editor, change: ParagraphChange, snapshot: Doc) {
  const { doc, current, previous, position } = change
  if (editor.view.isDestroyed || !editor.isEditable || editor.view.composing || editor.state.doc !== doc)
    throw new Error('正文或编辑状态已变化，请重新对照。')
  const raw = paragraphs(snapshot).get(current.attrs.id.toLowerCase())
  if (!raw || !previous.eq(editor.schema.nodeFromJSON(raw)))
    throw new Error('历史段落已变化，请重新选择版本。')
  previous.check()
  // Leave both paragraph boundaries intact. The existing onUpdate path emits
  // a single text-block patch to the writer, with its usual baseline checks.
  const tr = editor.state.tr.setMeta('preventAutolink', true)
  tr.replaceWith(position + 1, position + current.nodeSize - 1, previous.content)
  commitBlock(editor.view, tr)
}
