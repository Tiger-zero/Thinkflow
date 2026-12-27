import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import UniqueID from '@tiptap/extension-unique-id'
import { history } from '@tiptap/pm/history'
import { captureLink, commitLink, referenceLabel } from '../web/editor/references.ts'
import { blockOffset, containsBlock } from '../web/editor/sections.ts'

const source = '22222222-2222-4222-8222-222222222222'
const href = '/p/33333333-3333-4333-8333-333333333333'
const label = '手册'
const text = (value,format) => ({type:'text',text:value,marks:format ? [{type:format}] : []})
function fixture(content=[], type='paragraph') {
  const editor = new Editor({
    element:null, extensions:[StarterKit.configure({trailingNode:false})],
    content:{type:'doc',content:[{type,content}]},
  })
  editor.registerPlugin(history())
  editor.commands.setTextSelection(editor.state.doc.content.size-1)
  return editor
}

function type(editor, value, meta) {
  const tr = editor.state.tr.insertText(value)
  if (meta) tr.setMeta(meta,true)
  editor.view.dispatch(tr)
  return captureLink(editor,source,tr)
}

test('旧快照及当前文档的嵌套块用 UUID 匹配，不改写原始大小写',()=>{
  const id = 'cafe1234-abcd-4321-9876-12345678babe'
  for (const [stored,query] of [[id.toUpperCase(),id],[id,id.toUpperCase()]]) {
    const content = [{type:'blockquote',content:[{type:'paragraph',attrs:{id:stored},content:[text('节选')]}]}]
    const editor = new Editor({
      element:null, extensions:[StarterKit.configure({trailingNode:false}),UniqueID.configure({types:['paragraph']})],
      content:{type:'doc',content},
    })
    assert.equal(blockOffset(editor.state.doc,query),1)
    assert.equal(containsBlock(content,query),true)
    assert.equal(blockOffset(editor.state.doc,source),null)
    assert.equal(containsBlock(content,source),false)
    assert.equal(editor.state.doc.nodeAt(1).attrs.id,stored)
    assert.equal(content[0].content[0].attrs.id,stored)
  }
})

test('只在新输入的 [[ 或 (( 后触发，在正文中插入，单次撤销恢复完整触发词',()=>{
  for (const [brackets,mode] of [['[[','page'],['((','block']]) {
    const editor = fixture([text('内容')])
    assert.equal(type(editor,brackets[0]),null)
    const target = type(editor,brackets[1])
    assert.equal(target.mode,mode)
    const before = editor.getJSON()
    assert(commitLink(editor,source,target,href,label))
    const p = editor.state.doc.firstChild
    assert.equal(p.textContent,'内容手册')
    assert.equal(p.lastChild.marks[0].attrs.href,href)
    assert(editor.commands.undo())
    assert.deepEqual(editor.getJSON(),before)
    assert(editor.commands.redo())
    assert.equal(editor.state.doc.firstChild.textContent,'内容手册')
    assert.equal(editor.state.doc.firstChild.lastChild.marks[0].attrs.href,href)
  }
})

test('历史回放、粘贴、输入法和不支持链接的位置均不触发',()=>{
  for (const meta of ['composition','paste']) assert.equal(type(fixture(),'[[',meta),null)
  for (const [node,mark] of [['codeBlock'],['paragraph','code']]) {
    const editor = fixture([text('code',mark)],node)
    assert.equal(type(editor,'(('),null)
    assert.equal(captureLink(editor,source),null)
  }
  const editor = fixture([text('甲'),text('乙','code')])
  editor.commands.setTextSelection({from:1,to:3})
  assert.equal(captureLink(editor,source),null)
  const restored = fixture()
  type(restored,'[[')
  let replay
  restored.on('transaction',({transaction})=>{replay=captureLink(restored,source,transaction)})
  restored.commands.undo()
  restored.commands.redo()
  assert.equal(replay,null)
})

test('编辑已有链接保留显示文字，局部选区加链接保留粗体，清空地址只移除链接',()=>{
  const editor = fixture([text('前'),text('保留','bold'),text('文字')])
  editor.commands.setTextSelection({from:2,to:5})
  assert(commitLink(editor,source,captureLink(editor,source),href,label))
  const p = editor.state.doc.firstChild
  assert.equal(p.textContent,'前保留文字')
  assert.deepEqual(p.child(1).marks.map(mark=>mark.type.name).sort(),['bold','link'])
  assert.equal(p.lastChild.marks.length,0)
  editor.commands.setTextSelection(3)
  assert(commitLink(editor,source,captureLink(editor,source),'https://example.org','新显示名'))
  assert.equal(editor.state.doc.firstChild.child(2).marks[0].attrs.href,'https://example.org')
  assert.equal(editor.state.doc.firstChild.textContent,'前保留文字')
  assert(commitLink(editor,source,captureLink(editor,source),''))
  assert.deepEqual(editor.getJSON().content[0].content[1].marks,[{type:'bold'}])
})

test('选择期间换页、正文变化、移动光标或进入只读时不覆盖任何原文',()=>{
  for (const reason of ['换页','正文','选区','只读']) {
    const editor = fixture([text('甲')])
    const target = type(editor,'[[')
    if (reason==='正文') editor.view.dispatch(editor.state.tr.insertText('乙'))
    if (reason==='选区') editor.commands.setTextSelection(1)
    if (reason==='只读') editor.setEditable(false)
    const before = editor.getJSON()
    assert.equal(commitLink(editor,reason==='换页'?'other':source,target,href,label),false)
    assert.deepEqual(editor.getJSON(),before)
  }
})

test('无选区写标题或短摘录，截断不拆分码点，不把换行插入正文',()=>{
  const title = '标题'
  const hit = {pageId:source,title,text:'  甲\n乙  ',blockId:'block'}
  assert.equal(referenceLabel({...hit,blockId:null}),title)
  assert.equal(referenceLabel(hit),'甲 乙')
  assert.equal(referenceLabel({...hit,text:' '}),title)
  const excerpt = referenceLabel({...hit,text:'😀'.repeat(125)})
  assert.match(excerpt,/^😀+…$/u)
  assert(Array.from(excerpt).length<=50)
  const editor = fixture()
  assert(commitLink(editor,source,captureLink(editor,source),href,referenceLabel(hit)))
  assert.equal(editor.state.doc.firstChild.textContent,'甲 乙')
  type(editor,'继续')
  assert.equal(editor.state.doc.firstChild.lastChild.marks.length,0)
  assert(editor.commands.undo())
  assert.equal(editor.state.doc.firstChild.textContent,'甲 乙')
})
