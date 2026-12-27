import type { Editor, JSONContent, Range } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import { typedCommand, type MenuQuery } from './commands'
import type { EditorState } from '@tiptap/pm/state'
import type { FilePosition, PendingFile } from './files'
import { blockOffset } from './sections'

// Capture without dispatching. The file picker, local staging and the upload
// can all be cancelled. Preserve the slash text until insertion succeeds.
export function fileTarget(editor: Editor, menu?: (MenuQuery & {anchor?: string}) | null) {
  const {doc,selection} = editor.state
  return (): FilePosition | null => {
    if (editor.isDestroyed || !editor.isEditable || editor.view.composing) return null
    if (menu?.kind === 'plus' && menu.anchor) {
      const current = editor.state.doc
      const pos = blockOffset(current,menu.anchor)
      return pos === null ? null : {pos:pos+current.nodeAt(pos)!.nodeSize,anchor:menu.anchor}
    }
    if (editor.state.doc !== doc) return null
    if (menu?.kind !== 'slash') return {pos:selection.from}
    const active = typedCommand(selection.$from)
    const {parent, parentOffset} = selection.$from
    if (active?.kind !== 'slash' || active.start !== menu.start || active.query !== menu.query ||
        !parent.attrs.id || parent.type.name !== 'paragraph') return null
    const offset = parentOffset - (selection.from-menu.start)
    const text = parent.textBetween(offset,parentOffset,'','\n')
    return {pos:selection.from,anchor:parent.attrs.id,trigger:{text,size:parent.content.size,offset}}
  }
}

export function commandRange({doc}: EditorState, {anchor,trigger}: Pick<PendingFile,'anchor'|'trigger'>) {
  if (!trigger) return
  const pos = anchor ? blockOffset(doc,anchor) : null
  const paragraph = pos === null ? null : doc.nodeAt(pos)
  const start = trigger.offset ?? 0, end = start + trigger.text.length
  if (pos !== null && paragraph?.type.name === 'paragraph' && paragraph.content.size === trigger.size &&
      end <= trigger.size && paragraph.textBetween(start,end,'','\n') === trigger.text) {
    return trigger.text.length === trigger.size ? {from:pos,to:pos+paragraph.nodeSize} : {from:pos+1+start,to:pos+1+end}
  }
}

export function insertUploadedFile(editor:Editor, file:Pick<PendingFile,'id'|'anchor'|'trigger'>, node:JSONContent, range:number | Range, manual?: EditorState) {
  if (!file.trigger) return editor.commands.insertContentAt(range,node,{updateSelection:false})
  // A retry can move an orphaned command to the chosen cursor, but only
  // when it was already missing *before* that retry began.
  if (manual) {
    if (manual.doc !== editor.state.doc || !manual.selection.eq(editor.state.selection)) return false
    range = manual.selection.from
  } else {
    const original = commandRange(editor.state,file)
    if (!original) return false
    range = original
  }
  return editor.commands.command(({commands,tr})=>{
    closeHistory(tr)
    // ProseMirror may fit an unsupported block by discarding it. Never commit
    // a transaction that only deleted the original command.
    if (commands.insertContentAt(range,node,{updateSelection:false}) && blockOffset(tr.doc,file.id) !== null) return true
    tr.setMeta('preventDispatch',true)
    return false
  })
}
