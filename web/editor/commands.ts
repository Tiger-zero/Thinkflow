import { canInsertNode, type ChainedCommands, type Editor, type JSONContent, type Range } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import { TextSelection, type Selection } from '@tiptap/pm/state'
import { blockOffset } from './sections.ts'
import { pagePath } from '../links.ts'
import { insertLinkText } from './references.ts'
import type { InsertChild } from '../pages/creation'
import type { FilePosition, PendingFile } from './files'

// Native keys describe the installed extensions. Only menu navigation is handled here.
type Apply = (chain: ChainedCommands, query?: string) => ChainedCommands
type Command = {
  label: string
  icon?: string
  aliases?: string
  nativeKey?: string
} & ({apply:Apply} | {file:PendingFile['kind']} | {dialog:'link'|'child'})
function heading(level: 1 | 2 | 3 | 4 | 5 | 6, label: string) {
  return {
    label, icon: 'H'+level, nativeKey: 'Mod+Alt+'+level,
    aliases: 'heading title 标题'+level+(level <= 3 ? ' biaoti' : ''),
    apply: (chain: ChainedCommands) => chain.setHeading({level}),
  }
}

// A partial size is distinct from an ordinary search. Neither a typo nor a
// number outside 1–10 should silently become the default three-by-three table.
export function tableSize(query = '') {
  const text = query.trim()
  if (!/^\d+[*x×]/i.test(text)) return
  const match = /^(10|[1-9])[*x×](10|[1-9])$/i.exec(text)
  return match ? {cols:Number(match[1]),rows:Number(match[2])} : 'invalid'
}

const insertions = {
  p: {label:'正文', icon:'T', aliases:'段落 paragraph text wb', nativeKey:'Mod+Alt+0',
    apply: c => c.first(({commands,tr}) => [
      () => commands.setParagraph(),
      () => tr.selection.$from.parent.type.name === 'paragraph',
    ])},
  h1: heading(1,'一级标题'), h2: heading(2,'二级标题'), h3: heading(3,'三级标题'),
  bullet: {label:'无序列表', icon:'list', aliases:'bullet list liebiao wxlb', nativeKey:'Mod+Shift+8', apply:c=>c.toggleBulletList()},
  ordered: {label:'有序列表', icon:'ordered', aliases:'ordered list liebiao szlb', nativeKey:'Mod+Shift+7', apply:c=>c.toggleOrderedList()},
  task: {label:'待办列表', icon:'task', aliases:'task todo 任务清单 daiban dblb', nativeKey:'Mod+Shift+9', apply:c=>c.toggleTaskList()},
  quote: {label:'引用', icon:'quote', aliases:'quote yinyong yswz', nativeKey:'Mod+Shift+B', apply:c=>c.toggleBlockquote()},
  image: {label:'图片', icon:'image', aliases:'image tupian photo picture tp img', file:'image'},
  file: {label:'附件', icon:'attach', aliases:'attachment file fujian 文件 wj', file:'attachment'},
  table: {label:'普通表格', icon:'table', aliases:'table biaoge 简单表格 simpletable jdbg',
    apply:(c,query)=>c.command(({state,commands})=>{
      const size = tableSize(query)
      if (size === 'invalid' || !canInsertNode(state,state.schema.nodes.table)) return false
      return commands.insertTable({...size,withHeaderRow:true})
    })},
  code: {label:'代码块', icon:'code', aliases:'code daima dmpd', nativeKey:'Mod+Alt+C', apply:c=>c.toggleCodeBlock()},
  h4: heading(4,'四级标题'), h5: heading(5,'五级标题'), h6: heading(6,'六级标题'),
  divider: {label:'分割线', icon:'divider', aliases:'水平线 hr horizontalrule fgx', apply:c=>c.setHorizontalRule()},
  child: {label:'新建子页', icon:'plus', aliases:'子页面 子文档 page ziye zy', dialog:'child'},
} satisfies Record<string, Command>

export const commands = {
  ...insertions,
  bold: {label:'加粗', icon:'bold', nativeKey:'Mod+B', apply:c=>c.toggleBold()},
  italic: {label:'斜体', icon:'italic', nativeKey:'Mod+I', apply:c=>c.toggleItalic()},
  underline: {label:'下划线', icon:'underline', nativeKey:'Mod+U', apply:c=>c.toggleUnderline()},
  strike: {label:'删除线', icon:'strike', nativeKey:'Mod+Shift+S', apply:c=>c.toggleStrike()},
  inlineCode: {label:'行内代码', icon:'code', nativeKey:'Mod+E', apply:c=>c.toggleCode()},
  link: {label:'链接', icon:'link', dialog:'link'},
  undo: {label:'撤销', icon:'undo', nativeKey:'Mod+Z', apply:c=>c.undo()},
  redo: {label:'重做', icon:'redo', nativeKey:'Mod+Shift+Z', apply:c=>c.redo()},
  addRow: {label:'增加一行', apply:c=>c.addRowAfter()},
  addColumn: {label:'增加一列', apply:c=>c.addColumnAfter()},
  deleteRow: {label:'删除行', apply:c=>c.deleteRow()},
  deleteColumn: {label:'删除列', apply:c=>c.deleteColumn()},
} satisfies Record<string, Command>

export type CommandId = keyof typeof commands
type InsertId = keyof typeof insertions
type Slash = {kind:'slash', start:number, query:string}
export type CommandTarget = Slash | {kind:'plus', anchor:string, query?:string} | {kind:'toolbar', query?:string}

const index = (Object.keys(insertions) as InsertId[]).map(id => {
  const {label,icon,aliases} = insertions[id]
  return {id, search:[id,label,icon,aliases].join(' ').toLowerCase()}
})
export function paletteIds(query: string): InsertId[] {
  const q = query.trim().toLowerCase()
  const size = tableSize(q)
  if (size) return size === 'invalid' ? [] : ['table']
  return index.filter(item=>item.search.includes(q)).map(item=>item.id)
}

export function slashTarget({$from,empty}: Selection): Slash | undefined {
  if (!empty || $from.parent.type.name !== 'paragraph' || $from.parentOffset > 33) return
  const typed = $from.parent.textBetween(0,$from.parentOffset,'','\n')
  if (/^\/[^/\s]{0,32}$/.test(typed)) return {kind:'slash', start:$from.start(), query:typed.slice(1)}
}

type MenuAction = 'close' | 'ignore' | {id:InsertId} | {selected:number}
export function menuKey(menu: {query:string, selected:number}, event: KeyboardEvent): MenuAction | undefined {
  if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
  if (event.key === 'Escape') return 'close'
  if (!['Enter','ArrowDown','ArrowUp'].includes(event.key)) return
  const items = paletteIds(menu.query)
  if (!items.length) return event.key === 'Enter' && tableSize(menu.query) === 'invalid' ? 'ignore' : undefined
  if (event.key === 'Enter') return {id:items[menu.selected % items.length]}
  const step = event.key === 'ArrowDown' ? 1 : -1
  return {selected:(menu.selected + items.length + step) % items.length}
}

interface CommandUI {
  newChild: (insert: InsertChild) => void
  editLink: (href: string) => void
  pickFiles: (kind: PendingFile['kind'], prepare: () => FilePosition | null) => void
}

export function executeCommand(editor: Editor, id: CommandId, target: CommandTarget = {kind:'toolbar'}, ui?: CommandUI): boolean {
  if (!editor.isEditable || editor.view.composing || editor.view.isDestroyed) return false
  // A toolbar click can arrive while a different slash command is still open.
  if (target.kind === 'slash' && id in insertions && !paletteIds(target.query).some(item=>item===id)) return false
  const command: Command = commands[id]
  if ('dialog' in command) {
    if (!ui) return false
    if (command.dialog === 'child') {
      const {doc, selection} = editor.state
      if (target.kind !== 'plus' && (!selection.empty || !selection.$from.parent.type.allowsMarkType(editor.schema.marks.link))) return false
      let used = false
      ui.newChild((id,title) => {
        if (used || editor.view.isDestroyed || !editor.isEditable || editor.view.composing ||
            editor.state.doc !== doc || !selection.eq(editor.state.selection)) return false
        used = true
        return insert(editor,target,c => c.command(({tr}) => insertLinkText(tr,pagePath(id),title)))
      })
      return true
    }
    ui.editLink(String(editor.getAttributes('link').href || ''))
    return true
  }
  if ('file' in command) {
    if (!ui) return false
    // Choosing a file creates a pending position only. A failed upload must
    // leave the original text intact, even if the user has since moved on.
    const {doc,selection} = editor.state
    let prepared = false
    ui.pickFiles(command.file, () => {
      if (prepared || !editor.isEditable || editor.view.composing || editor.view.isDestroyed) return null
      prepared = true
      if (target.kind === 'plus') {
        const {doc} = editor.state
        const pos = blockOffset(doc,target.anchor)
        return pos === null ? null : {pos:pos+doc.nodeAt(pos)!.nodeSize,anchor:target.anchor}
      }
      if (editor.state.doc !== doc) return null
      if (target.kind === 'toolbar') return {pos:selection.from}
      const active = slashTarget(selection), paragraph = selection.$from.parent
      if (!active || active.start !== target.start || active.query !== target.query || !paragraph.attrs.id) return null
      return {pos:selection.from,anchor:paragraph.attrs.id,trigger:{text:'/'+active.query,size:paragraph.content.size}}
    })
    return true
  }
  if (id in insertions) return insert(editor,target,command.apply)
  return command.apply(editor.chain()).run()
}

function insert(editor: Editor, target: CommandTarget, apply: Apply) {
  return editor.commands.command(({chain,tr}) => {
    // Nested chains share one transaction. Tiptap dispatches it even when a
    // command returns false, unless explicitly cancelled before the outer run.
    function cancel() {
      tr.setMeta('preventDispatch', true)
      return false
    }
    closeHistory(tr)
    if (target.kind === 'slash') {
      const active = slashTarget(tr.selection)
      if (!active || active.start !== target.start || active.query !== target.query) return cancel()
      tr.delete(target.start,tr.selection.from)
    } else if (target.kind === 'plus') {
      const pos = blockOffset(tr.doc,target.anchor)
      if (pos === null) return cancel()
      const end = pos + tr.doc.nodeAt(pos)!.nodeSize
      tr.insert(end,editor.schema.nodes.paragraph.create())
      tr.setSelection(TextSelection.create(tr.doc,end+1))
    }
    if (!apply(chain(),target.query).run()) return cancel()
    return true
  })
}

// Persist only the command and its paragraph ID. A mapped position alone
// cannot distinguish a moved paragraph from its replacement after a reload.
export function insertUploadedFile(editor:Editor, file:Pick<PendingFile,'id'|'anchor'|'trigger'>, node:JSONContent, range:number | Range, retry=false) {
  const {anchor,trigger} = file
  if (!trigger) return editor.commands.insertContentAt(range,node,{updateSelection:false})
  const {doc,selection} = editor.state
  const pos = anchor ? blockOffset(doc,anchor) : null
  const paragraph = pos === null ? null : doc.nodeAt(pos)
  if (pos !== null && paragraph?.type.name === 'paragraph' && paragraph.content.size === trigger.size &&
      paragraph.textBetween(0,trigger.text.length,'','\n') === trigger.text) {
    const to = trigger.text.length === trigger.size ? pos+paragraph.nodeSize : pos+1+trigger.text.length
    range = {from:pos,to}
  } else if (retry) {
    range = selection.from
  } else return false

  return editor.commands.command(({commands,tr})=>{
    closeHistory(tr)
    // ProseMirror may fit an unsupported block by discarding it. Never commit
    // a transaction that only deleted the original command.
    if (commands.insertContentAt(range,node,{updateSelection:false}) && blockOffset(tr.doc,file.id) !== null) return true
    tr.setMeta('preventDispatch',true)
    return false
  })
}
