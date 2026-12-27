import { getMarkRange, type Editor } from '@tiptap/core'
import { isHistoryTransaction } from '@tiptap/pm/history'
import { dispatchIsolated } from './transactions.ts'
import type { Mark, Node } from '@tiptap/pm/model'
import { TextSelection, type Transaction } from '@tiptap/pm/state'
import { ReplaceStep } from '@tiptap/pm/transform'
import type { Hit } from '../search/local'

export type LinkTarget = {
  pageId: string
  doc: Node
  selection: TextSelection
  mode: 'page' | 'block' | 'address'
}

export function captureLink(editor: Editor, pageId: string, input?: Transaction): LinkTarget | null {
  if (editor.view.isDestroyed || !editor.isEditable || editor.view.composing) return null
  const { doc, selection, storedMarks, schema } = editor.state
  if (!(selection instanceof TextSelection)) return null
  let mode: LinkTarget['mode'] = 'address'
  const { $from, from, to, empty } = selection
  if (input) {
    // Only newly typed punctuation can open the chooser. Moving the caret,
    // restoring an undo step or pasting a literal example must not reopen it.
    const edit = input.steps.at(-1)
    if (!empty || !(edit instanceof ReplaceStep) || edit.from !== edit.to || from !== edit.from + edit.slice.size ||
        !/[[(]$/.test(edit.slice.content.lastChild?.text ?? '') || $from.parentOffset < 2 ||
        input.getMeta('paste') || input.getMeta('uiEvent') || input.getMeta('composition') !== undefined ||
        isHistoryTransaction(input)) return null
    const pair = $from.parent.textBetween($from.parentOffset - 2,$from.parentOffset,'','\n')
    if (pair !== '[[' && pair !== '((') return null
    mode = pair === '[[' ? 'page' : 'block'
  }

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
  return { pageId, doc, selection, mode }
}

export function referenceLabel(hit: Hit) {
  if (!hit.blockId) return hit.title
  const chars = Array.from(hit.text.trim().replace(/\s+/g,' '))
  return chars.length > 48 ? chars.slice(0,48).join('') + '…' : chars.join('') || hit.title
}

export function currentLink(editor:Editor, pageId:string, target:LinkTarget) {
  return !editor.view.isDestroyed && editor.isEditable && !editor.view.composing && pageId === target.pageId &&
    editor.state.doc === target.doc && editor.state.selection.eq(target.selection)
}

// Shared by the reference chooser and page-creation commands. Clearing the
// stored mark keeps the next keystroke outside the newly inserted link.
export function insertLinkText(tr: Transaction, href: string, label: string, replaceBefore = 0) {
  const {selection, storedMarks} = tr
  const schema = tr.doc.type.schema, link = schema.marks.link
  const marks = link.create({href}).addToSet(storedMarks ?? selection.$from.marks())
  if (!link.isInSet(marks) || !selection.$from.parent.type.allowsMarkType(link)) return false
  const start = selection.from - replaceBefore
  tr.setMeta('preventAutolink',true).replaceWith(start,selection.to,schema.text(label,marks))
  tr.setSelection(TextSelection.create(tr.doc,start + label.length)).removeStoredMark(link)
  return true
}

export function commitLink(editor: Editor, pageId: string, target: LinkTarget, href: string, label = href) {
  if (!currentLink(editor,pageId,target)) return false
  const { selection, schema } = editor.state
  const link = schema.marks.link
  const trigger = target.mode !== 'address'
  const existing = !selection.empty ? selection : !trigger && getMarkRange(selection.$from,link)
  const tr = editor.state.tr.setMeta('preventAutolink',true)
  if (existing) {
    if (href) tr.addMark(existing.from,existing.to,link.create({href}))
    else tr.removeMark(existing.from,existing.to,link)
  } else if (href && label) {
    if (!insertLinkText(tr,href,label,trigger ? 2 : 0)) return false
  }
  if (tr.docChanged) dispatchIsolated(editor.view, tr)
  return true
}
