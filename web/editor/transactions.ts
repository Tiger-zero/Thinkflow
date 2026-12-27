import { closeHistory } from '@tiptap/pm/history'
import type { Transaction } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

// One document edit, isolated from typing on either side of the command.
// The second dispatch marks a history boundary without changing the document.
export function dispatchIsolated(view: EditorView, transaction: Transaction) {
  view.dispatch(closeHistory(transaction))
  view.dispatch(closeHistory(view.state.tr))
}
