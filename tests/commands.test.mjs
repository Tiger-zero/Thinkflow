import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Editor, Node } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import Image from '@tiptap/extension-image'
import { TableKit } from '@tiptap/extension-table'
import { TaskList, TaskItem } from '@tiptap/extension-list'
import UniqueID from '@tiptap/extension-unique-id'
import { history } from '@tiptap/pm/history'
import { executeCommand, insertUploadedFile, menuKey, paletteIds, slashTarget } from '../web/editor/commands.ts'
import { pendingKey, uploadPositions } from '../web/editor/sections.ts'

const paragraph = (text, id) => ({
  type: 'paragraph', attrs: { id }, content: text ? [{ type: 'text', text }] : [],
})

function fixture(text, restricted = false) {
  // A paragraph-only parent is a real schema rejection, even if the heading extension is loaded.
  const onlyParagraphs = Node.create({ name: 'doc', topNode: true, content: 'paragraph+' })
  const editor = new Editor({
    element: null,
    extensions: [
      StarterKit.configure({ trailingNode: false, ...(restricted && { document: false }) }),
      ...(restricted ? [onlyParagraphs] : []),
      Image, TableKit, TaskList, TaskItem.configure({ nested: true }),
      UniqueID.configure({ types: ['paragraph', 'heading','image'] }),
    ],
    content: { type: 'doc', content: [paragraph(text, 'original')] },
  })
  editor.registerPlugin(history())
  editor.registerPlugin(uploadPositions())
  editor.commands.setTextSelection(text.length + 1)
  return editor
}

test('插入被当前结构拒绝时，保留斜杠、选区和块 ID，不生成可撤销操作', () => {
  const editor = fixture('/h1', true)
  const before = editor.state
  assert.equal(executeCommand(editor, 'h1', slashTarget(editor.state.selection)), false)
  assert.deepEqual(editor.getJSON(), before.doc.toJSON())
  assert(editor.state.selection.eq(before.selection))
  assert.equal(editor.can().undo(), false)
})

test('按中英文和已有拼音筛选，菜单与键盘共用顺序和同名候选', () => {
  assert.deepEqual(paletteIds(''), ['p','h1','h2','h3','bullet','ordered','task','quote','image','file','table','code','h4','h5','h6','divider','child'])
  assert.deepEqual(paletteIds('子页'), ['child'])
  assert.deepEqual(paletteIds('zy'), ['child'])
  assert.deepEqual(paletteIds('  TuPiAn '), ['image'])
  assert.deepEqual(paletteIds('待办'), ['task'])
  assert.deepEqual(paletteIds('todo'), ['task'])
  assert.deepEqual(paletteIds('liebiao'), ['bullet','ordered'])
  const menu = { query: 'liebiao', selected: 0 }
  assert.deepEqual(menuKey(menu, {key:'ArrowUp'}), { selected:1 })
  menu.selected = 1
  assert.deepEqual(menuKey(menu, {key:'ArrowDown'}), { selected:0 })
  assert.deepEqual(menuKey(menu, {key:'Enter'}), { id:'ordered' })
  assert.equal(menuKey({query:'不存在', selected:0}, {key:'Enter'}), undefined)
  assert.equal(menuKey(menu, {key:'Escape'}), 'close')
})

test('中文首字母和英文别名可从菜单直接确认，中文顿号照常输入', () => {
  const aliases = {wb:'p', wxlb:'bullet', szlb:'ordered', dblb:'task', yswz:'quote', dmpd:'code',
    tp:'image', IMG:'image', picture:'image', wj:'file', 文件:'file', jdbg:'table', simpletable:'table', fgx:'divider', hr:'divider'}
  for (const [query,id] of Object.entries(aliases)) {
    assert.deepEqual(paletteIds(query),[id],query)
    assert.deepEqual(menuKey({query,selected:0},{key:'Enter'}),{id},query)
  }
  for (const text of ['、tp','甲、乙','、2*3']) assert.equal(slashTarget(fixture(text).state.selection),undefined)
})

test('尺寸命令按列×行插入，首行表头，能一步撤销到原输入', () => {
  for (const [query,cols,rows] of [['2*3',2,3],['5x2',5,2],['1×1',1,1],['10X10',10,10],['jdbg',3,3]]) {
    const editor = fixture('/'+query)
    const before = editor.getJSON()
    assert.deepEqual(paletteIds(query),['table'],query)
    assert.deepEqual(menuKey({query,selected:0},{key:'Enter'}),{id:'table'})
    assert(executeCommand(editor,'table',slashTarget(editor.state.selection)),query)
    const table = editor.state.doc.firstChild
    assert.equal(table.type.name,'table')
    assert.equal(table.childCount,rows)
    table.forEach((row,_,i)=>{
      assert.equal(row.childCount,cols)
      row.forEach(cell=>assert.equal(cell.type.name,i===0?'tableHeader':'tableCell'))
    })
    assert(executeCommand(editor,'undo'))
    assert.deepEqual(editor.getJSON(),before)
  }
  for (const target of [{kind:'toolbar'},{kind:'plus',anchor:'original'}]) {
    const editor = fixture('')
    assert(executeCommand(editor,'table',{...target,query:'5x2'}))
    const table = editor.state.doc.lastChild
    assert.equal(table.childCount,2)
    assert.equal(table.firstChild.childCount,5)
  }
})

test('尺寸越界或未写完不会插入默认表格、删除触发词或被输入法误确认', () => {
  for (const query of ['0x2','1*0','11x2','2×11','2*','5x2a','2x3x4','99999999999x1']) {
    const editor = fixture('/'+query)
    const before = editor.state
    const menu = {query,selected:0}
    assert.deepEqual(paletteIds(query),[],query)
    assert.equal(menuKey(menu,{key:'Enter',isComposing:true}),undefined)
    assert.equal(menuKey(menu,{key:'Enter'}),'ignore')
    assert.equal(menuKey(menu,{key:'Escape'}),'close')
    assert.equal(executeCommand(editor,'table',slashTarget(editor.state.selection)),false)
    assert.deepEqual(editor.getJSON(),before.doc.toJSON())
    assert(editor.state.selection.eq(before.selection))
    assert.equal(editor.can().undo(),false)
  }
})

test('表格和分割线在受限位置失败时保留原输入，合法分割线可撤销', () => {
  for (const [id,text] of [['table','/2x3'],['divider','/fgx']]) {
    const editor = fixture(text,true)
    const before = editor.getJSON()
    assert.equal(executeCommand(editor,id,slashTarget(editor.state.selection)),false)
    assert.deepEqual(editor.getJSON(),before)
    assert.equal(editor.can().undo(),false)
  }
  const editor = fixture('/fgx')
  assert(executeCommand(editor,'divider',slashTarget(editor.state.selection)))
  assert.equal(editor.state.doc.firstChild.type.name,'horizontalRule')
  assert(executeCommand(editor,'undo'))
  assert.equal(editor.state.doc.firstChild.textContent,'/fgx')
})

test('输入法确认和原生快捷键不由插入菜单拦截', () => {
  const menu = { query: 'h1', selected: 0 }
  for (const event of [
    {key:'Enter',isComposing:true}, {key:'Enter',keyCode:229}, {key:'b',ctrlKey:true},
    {key:'Enter',shiftKey:true}, {key:'ArrowUp',metaKey:true}, {key:'Enter',ctrlKey:true},
  ]) assert.equal(menuKey(menu,event), undefined)
})

test('命令仅作用于有效段首触发词，位置失效、只读、加号目标被删除时不写正文', () => {
  for (const input of ['文本/h1', '/h 1', '//', '、', '/'+'a'.repeat(33)]) {
    assert.equal(slashTarget(fixture(input).state.selection), undefined)
  }
  const editor = fixture('/h1')
  const target = slashTarget(editor.state.selection)
  assert.deepEqual(target, {kind:'slash', start:1, query:'h1'})
  editor.setEditable(false)
  assert.equal(executeCommand(editor,'h1',target), false)
  editor.setEditable(true)
  assert.equal(executeCommand(editor,'h1',{kind:'plus',anchor:'removed'}), false)
  editor.view.dispatch(editor.state.tr.insertText('a'))
  assert.equal(executeCommand(editor,'h1',target), false)
  assert.equal(editor.state.doc.firstChild.textContent, '/h1a')
})

// New blocks get new identifiers, including nested list paragraphs.
const structure = node => JSON.stringify(node.toJSON(), (key,value) => key === 'id' ? undefined : value)

test('斜杠、工具栏和块后加号插入相同结构，每项可单次撤销及重做', () => {
  for (const [id,type] of [['p','paragraph'], ['h2','heading'], ['h6','heading'], ['bullet','bulletList'],
    ['ordered','orderedList'],['task','taskList'],['quote','blockquote'],['code','codeBlock'],['table','table']]) {
    const slash = fixture('/'+id), toolbar = fixture(''), plus = fixture('原文')
    const before = slash.getJSON()
    assert(executeCommand(slash,id,slashTarget(slash.state.selection)),id)
    assert(executeCommand(toolbar,id),id)
    assert(executeCommand(plus,id,{kind:'plus',anchor:'original'}),id)
    const node = slash.state.doc.firstChild
    assert.equal(node.type.name,type)
    if (type==='paragraph') assert.equal(node.attrs.id,'original')
    assert.equal(node.textContent,'')
    assert.deepEqual(node.toJSON(),toolbar.state.doc.firstChild.toJSON(),id)
    assert.equal(plus.state.doc.firstChild.textContent,'原文')
    assert.equal(plus.state.doc.childCount,2)
    const added = plus.state.doc.lastChild
    assert.equal(added.type.name,type)
    assert.equal(structure(added),structure(node),id)
    if (type==='heading') assert.equal(added.attrs.level,Number(id[1]))
    if (type==='table') {
      assert.equal(node.childCount,3)
      assert.equal(node.firstChild.childCount,3)
      assert.equal(node.firstChild.firstChild.type.name,'tableHeader')
    }
    assert(executeCommand(slash,'undo'))
    assert.deepEqual(slash.getJSON(),before)
    assert(executeCommand(slash,'redo'))
    assert(slash.state.doc.firstChild.eq(node))
  }
})

test('选择、暂存和传输期间不消耗文件命令，不产生历史记录', () => {
  for (const [id,kind,query] of [['image','image','image'],['file','attachment','file'],
    ['image','image','tp'],['image','image','img'],['file','attachment','wj']]) {
    const editor = fixture('/'+query)
    const target = slashTarget(editor.state.selection)
    let pending
    const ui = {pickFiles(type, prepare) { pending = {type,prepare} }}
    assert(executeCommand(editor,id,target,ui))
    assert.equal(editor.state.doc.firstChild.textContent,'/'+query)
    assert.equal(pending.type,kind)
    const position = pending.prepare()
    assert.equal(editor.state.doc.firstChild.textContent,'/'+query)
    assert.equal(editor.can().undo(),false)
    assert.equal(position.anchor,'original')
    assert.equal(position.trigger.text,'/'+query)
    assert.equal(position.pos,query.length+2)
    assert.equal(pending.prepare(),null)
  }
})

function chooseImage(editor, target=slashTarget(editor.state.selection)) {
  let position
  assert(executeCommand(editor,'image',target,{pickFiles(_,prepare){position=prepare()}}))
  assert(position)
  return {id:'upload',...position}
}
const image = {type:'image',attrs:{id:'upload',src:'/api/assets/test'}}

test('文件命令成功时按段落 ID 原子替换，撤销恢复原文，后续文件紧随其后', () => {
  const editor = fixture('/tp')
  const file = chooseImage(editor)
  editor.view.dispatch(editor.state.tr.setMeta(pendingKey,{id:'next',pos:file.pos}))
  editor.view.dispatch(editor.state.tr.insert(0,editor.schema.nodeFromJSON(paragraph('提前添加','new'))))
  const before = editor.getJSON()
  assert(insertUploadedFile(editor,file,image,file.pos))
  assert.equal(editor.state.doc.firstChild.textContent,'提前添加')
  assert.equal(editor.state.doc.lastChild.type.name,'image')
  assert.equal(editor.state.doc.childCount,2)
  assert.equal(pendingKey.getState(editor.state).get('next'),editor.state.doc.content.size)
  assert(executeCommand(editor,'undo'))
  assert.deepEqual(editor.getJSON(),before)
})

test('上传中续写、替换段落或失去插入能力时保留正文，不删除同名命令', () => {
  for (const change of ['续写','改写','同名','受限']) {
    const editor = fixture('/img',change==='受限')
    const file = chooseImage(editor)
    if (change==='续写') editor.view.dispatch(editor.state.tr.insertText('保留'))
    if (change==='改写') editor.view.dispatch(editor.state.tr.insertText('/abc',1,5))
    if (change==='同名') editor.view.dispatch(editor.state.tr.setNodeMarkup(0,null,{id:'other'}))
    const before = editor.getJSON()
    assert.equal(insertUploadedFile(editor,file,image,file.pos),false)
    assert.deepEqual(editor.getJSON(),before)
    if (change==='续写') {
      assert(insertUploadedFile(editor,file,image,file.pos,true))
      assert.equal(editor.state.doc.firstChild.textContent,'/img保留')
      assert.equal(editor.state.doc.lastChild.type.name,'image')
    }
  }
})

test('文件命令只替换光标前的触发词，保留原有后文', () => {
  const editor = fixture('/tp原文')
  editor.commands.setTextSelection(4)
  const file = chooseImage(editor)
  assert(insertUploadedFile(editor,file,image,file.pos))
  assert.equal(editor.state.doc.firstChild.type.name,'image')
  assert.equal(editor.state.doc.lastChild.textContent,'原文')
})

test('加号选文件不预写空段落，上传完成后在目标块后插入', () => {
  const editor = fixture('甲')
  const file = chooseImage(editor,{kind:'plus',anchor:'original'})
  assert.equal(editor.state.doc.childCount,1)
  assert.equal(editor.can().undo(),false)
  assert(insertUploadedFile(editor,file,image,file.pos))
  assert.equal(editor.state.doc.firstChild.textContent,'甲')
  assert.equal(editor.state.doc.lastChild.type.name,'image')
})

test('格式按钮、表格增删均作用于当前选区', () => {
  const editor = fixture('文字')
  editor.commands.selectAll()
  for (const id of ['bold','italic','underline','strike','inlineCode']) {
    const mark = id==='inlineCode' ? 'code' : id
    assert(executeCommand(editor,id))
    assert(editor.isActive(mark))
    assert(executeCommand(editor,id))
    assert(!editor.isActive(mark))
  }
  assert.equal(executeCommand(editor,'addRow'),false)
  assert(executeCommand(editor,'table'))
  assert(executeCommand(editor,'addRow'))
  assert(executeCommand(editor,'addColumn'))
  assert.equal(editor.state.doc.firstChild.childCount,4)
  assert.equal(editor.state.doc.firstChild.firstChild.childCount,4)
  assert(executeCommand(editor,'deleteRow'))
  assert(executeCommand(editor,'deleteColumn'))
  assert.equal(editor.state.doc.firstChild.childCount,3)
  assert.equal(editor.state.doc.firstChild.firstChild.childCount,3)
})

test('工具栏选文件后仍插在打开时的段落，正文变化后拒绝使用旧偏移', () => {
  const editor = fixture('甲')
  editor.view.dispatch(editor.state.tr.insert(editor.state.doc.content.size, editor.schema.nodeFromJSON(paragraph('乙','second'))))
  let confirm
  const ui = {pickFiles(_kind, prepare) { confirm = prepare }}
  editor.commands.setTextSelection(2)
  assert(executeCommand(editor,'image',{kind:'toolbar'},ui))
  editor.commands.setTextSelection(5)
  assert.equal(confirm().pos,2)
  assert.equal(editor.state.selection.from,5)

  assert(executeCommand(editor,'file',{kind:'toolbar'},ui))
  editor.view.dispatch(editor.state.tr.insertText('变更',1))
  assert.equal(confirm(),null)
  assert.equal(editor.state.doc.firstChild.textContent,'变更甲')
})

test('子页创建前保留命令，成功只插入一次内链，撤销不影响子页；选区过期不能改写', () => {
  const pageId = '11111111-1111-4111-8111-111111111111'
  for (const moved of [false, true]) {
    const editor = fixture('/zy')
    let finish
    assert(executeCommand(editor, 'child', slashTarget(editor.state.selection), {
      newChild: insert => { finish = insert },
    }))
    assert.equal(editor.getText(), '/zy')
    if (moved) editor.commands.setTextSelection(1)
    assert.equal(finish(pageId,'案例'), !moved)
    assert.equal(finish(pageId,'案例'), false)
    if (!moved) {
      assert.equal(editor.getText(), '案例')
      assert.equal(editor.getJSON().content[0].content[0].marks[0].attrs.href, '/p/'+pageId)
      assert(editor.commands.undo())
    }
    assert.equal(editor.getText(), '/zy')
  }
})
