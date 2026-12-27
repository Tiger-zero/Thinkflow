import { getMarkRange, type Editor } from '@tiptap/core'
import { commitBlock } from './blockActions.ts'
import type { Mark, Node } from '@tiptap/pm/model'
import { TextSelection, type Transaction } from '@tiptap/pm/state'
import type { Hit } from '../searchResults'

export type LinkTarget = {
  pageId: string
  doc: Node
  selection: TextSelection
}

export function captureLink(editor: Editor, pageId: string): LinkTarget | null {
  if (editor.isDestroyed || !editor.isEditable || editor.view.composing) return null
  const { doc, selection, storedMarks, schema } = editor.state
  if (!(selection instanceof TextSelection)) return null
  const { $from, from, to, empty } = selection

  // Tiptap can apply a mark to only part of a selection. Reject the whole
  // request when one of its ranges is code or otherwise excludes links.
  const link = schema.marks.link
  if (!link || !$from.parent.type.allowsMarkType(link)) return null
  const conflicts = (marks: readonly Mark[]) => marks.some(mark => mark.type !== link && mark.type.excludes(link))
  if (empty) {
    if (conflicts(storedMarks ?? $from.marks())) return null
  } else {
    let allowed = true, text = false
    doc.nodesBetween(from,to,node=>{
      if (node.isText) text = true
      if ((node.isTextblock && !node.type.allowsMarkType(link)) || (node.isInline && conflicts(node.marks)) ||
          (node.isBlock && node.isAtom)) allowed = false
      return allowed
    })
    if (!allowed || !text) return null
  }
  return { pageId, doc, selection }
}

export function referenceLabel(hit: Hit) {
  if (!hit.blockId) return hit.title
  const chars = Array.from(hit.text.trim().replace(/\s+/g,' '))
  return chars.length > 48 ? chars.slice(0,48).join('') + '…' : chars.join('') || hit.title
}

function currentLink(editor:Editor, pageId:string, target:LinkTarget) {
  return !editor.isDestroyed && editor.isEditable && !editor.view.composing && pageId === target.pageId &&
    editor.state.doc === target.doc && editor.state.selection.eq(target.selection)
}

// Shared by inline references and the link dialog. Clearing the
// stored mark keeps the next keystroke outside the newly inserted link.
function insertLinkText(tr: Transaction, href: string, label: string, replaceBefore = 0) {
  const {selection, storedMarks} = tr
  const schema = tr.doc.type.schema, link = schema.marks.link
  const marks = link.create({href}).addToSet(storedMarks ?? selection.$from.marks())
  if (!link.isInSet(marks) || !selection.$from.parent.type.allowsMarkType(link)) return false
  const start = selection.from - replaceBefore
  tr.setMeta('preventAutolink',true).replaceWith(start,selection.to,schema.text(label,marks))
  tr.setSelection(TextSelection.create(tr.doc,start + label.length)).removeStoredMark(link)
  return true
}

export function commitLink(editor: Editor, pageId: string, target: LinkTarget, href: string, label = href, replaceBefore = 0) {
  if (!currentLink(editor,pageId,target)) return false
  const { selection, schema } = editor.state
  const link = schema.marks.link
  const existing = !selection.empty ? selection : !replaceBefore && getMarkRange(selection.$from,link)
  const tr = editor.state.tr.setMeta('preventAutolink',true)
  if (existing) {
    if (href) tr.addMark(existing.from,existing.to,link.create({href}))
    else tr.removeMark(existing.from,existing.to,link)
  } else if (href && label) {
    if (!insertLinkText(tr,href,label,replaceBefore)) return false
  }
  if (tr.docChanged) commitBlock(editor.view, tr)
  return true
}
