import { canInsertNode, type ChainedCommands, type Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import { localStamp, tableSize, typedCommand, type MenuQuery } from './commands'
import { commitBlock } from './blockActions'
import { insertContents } from './Contents'
import { blockOffset } from './sections'

function apply(chain: ChainedCommands, key: string, query: string) {
  if (/^h[1-6]$/.test(key)) return chain.setHeading({level:Number(key[1]) as 1|2|3|4|5|6}).run()
  switch (key) {
    case 'rule': return chain.setHorizontalRule().run()
    case 'toc': return chain.command(({tr})=>insertContents(tr)).run()
    case 'p': return chain.command(({commands,tr})=>
      tr.selection.$from.parent.type.name==='paragraph' || commands.setParagraph()).run()
    case 'bullet': return chain.toggleBulletList().run()
    case 'ordered': return chain.toggleOrderedList().run()
    case 'task': return chain.toggleTaskList().run()
    case 'quote': return chain.toggleBlockquote().run()
    case 'mermaid': return chain.setCodeBlock({language:'mermaid'}).run()
    case 'code': return chain.toggleCodeBlock().run()
    case 'table': {
      const size=tableSize(query)
      if (!size && /^\d+[x*×]/i.test(query)) return false
      return chain.command(({state,commands})=>canInsertNode(state,state.schema.nodes.table) &&
        commands.insertTable({...size,withHeaderRow:true})).run()
    }
    case 'date': case 'time': case 'week': case 'now':
      return chain.insertContent({type:'text',text:localStamp(key)}).run()
    default: return false
  }
}

// Tiptap dispatches even a failed chain. Build on one transaction and commit
// only a successful insertion, with the same undo boundary as block actions.
export function insertCommand(editor: Editor, key: string, menu: (MenuQuery & {anchor?:string}) | null) {
  if (editor.isDestroyed || !editor.isEditable || editor.view.composing) return false
  return editor.commands.command(({tr,chain,view})=>{
    tr.setMeta('preventDispatch',true)
    if (menu?.kind==='slash') {
      const typed=typedCommand(tr.selection.$from)
      if (!tr.selection.empty || typed?.kind!=='slash' || typed.start!==menu.start || typed.query!==menu.query) return false
      tr.delete(menu.start,tr.selection.from)
    } else if (menu?.kind==='plus' && menu.anchor) {
      const pos=blockOffset(tr.doc,menu.anchor)
      if (pos===null) return false
      const end=pos+tr.doc.nodeAt(pos)!.nodeSize
      tr.insert(end,editor.schema.nodes.paragraph.create())
      tr.setSelection(TextSelection.create(tr.doc,end+1))
    }
    if (!apply(chain(),key,menu?.query ?? '')) return false
    if (tr.docChanged || tr.selectionSet) commitBlock(view,tr)
    return true
  })
}
