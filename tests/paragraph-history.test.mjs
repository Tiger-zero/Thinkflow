import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Editor } from '@tiptap/core'
import { history } from '@tiptap/pm/history'
import StarterKit from '@tiptap/starter-kit'
import UniqueID from '@tiptap/extension-unique-id'
import { paragraphChanges, restoreParagraph } from '../web/editor/paragraphHistory.ts'
import { editedTextPath } from '../web/editor/sections.ts'

const id = n => 'abcdef00-1234-4567-8901-' + String(n).padStart(12,'0')
const text = (value,marks=[]) => ({ type:'text', text:value, marks })
const p = (n,...content) => ({ type:'paragraph', attrs:{id:id(n)}, content })
const doc = (...content) => ({ type:'doc', content })
const nested = value => ({type:'blockquote',attrs:{id:id(9)},content:[p(5,text(value))]})
const heading = n => ({type:'heading',attrs:{id:id(n),level:1},content:[text('标题')]})
function editorFor(...content) {
  const editor = new Editor({
    element:null, extensions:[StarterKit.configure({trailingNode:false}), UniqueID.configure({types:['paragraph','heading','blockquote']})],
    content: doc(...content),
  })
  editor.registerPlugin(history())
  return editor
}

test('按稳定 ID 对照变动段落，不按位置或文字猜测，排除已删除、已转型、嵌套和无变化的内容', () => {
  const editor = editorFor(p(8,text('文字')),heading(3),p(4),nested('新'),p(6,text('未改')),p(1,text('新版')),p(2))
  const old = doc(p(1,text('旧版')),p(2,text('清空')),p(3),heading(4),nested('旧'),p(6,text('未改')),p(7,text('文字')))
  const changes = paragraphChanges(editor.state.doc,old)
  assert.deepEqual(changes.map(item=>item.current.attrs.id),[id(1),id(2)])
  assert.equal(changes[0].previous.textContent,'旧版')
  assert.equal(changes[1].previous.textContent,'清空')
  assert.deepEqual(paragraphChanges(editor.state.doc,doc(p(2,text('重复')),p(2,text('冲突')))),[])
})

test('只替换段落内部，保留 ID、其余节点、格式、链接与换行，单次撤销回到取回前', () => {
  const target=p(1,text('新'))
  target.attrs.id=id(1).toUpperCase()
  const editor=editorFor(p(2,text('前')),target,nested('后'))
  const old=doc(p(1,text('旧',[{type:'bold'}]),{type:'hardBreak'},text('文',[{type:'link',attrs:{href:'/p/'+id(7)}}])))
  editor.commands.setTextSelection(5)
  editor.view.dispatch(editor.state.tr.insertText('改'))
  const before=editor.state.doc
  const [selected]=paragraphChanges(before,old)
  const paths=[]
  editor.on('transaction',({transaction})=>{ if(transaction.docChanged) paths.push(editedTextPath(transaction)) })
  restoreParagraph(editor,selected,old)
  assert.deepEqual(paths,[[1]])
  assert.equal(editor.state.doc.child(0),before.child(0))
  assert.equal(editor.state.doc.child(2),before.child(2))
  const restored=editor.state.doc.child(1)
  assert.equal(restored.attrs.id,id(1).toUpperCase())
  assert.equal(restored.child(0).marks[0].type.name,'bold')
  assert.equal(restored.child(1).type.name,'hardBreak')
  assert.equal(restored.child(2).marks[0].attrs.href,'/p/'+id(7))
  const after=editor.state.doc
  editor.view.dispatch(editor.state.tr.insertText('继续输入',5))
  assert(editor.commands.undo())
  assert(editor.state.doc.eq(after))
  assert(editor.commands.undo())
  assert(editor.state.doc.eq(before))
})

test('仅格式变化及历史空段也可取回，保留相邻段落', () => {
  for(const previous of [p(1),p(1,text('原文',[{type:'italic'}]))]) {
    const editor=editorFor(p(1,text('原文')),p(2,text('不变')))
    const old=doc(previous)
    const [selected]=paragraphChanges(editor.state.doc,old)
    restoreParagraph(editor,selected,old)
    assert.equal(editor.state.doc.firstChild.textContent,previous.content.length?'原文':'')
    if(previous.content.length) assert.equal(editor.state.doc.firstChild.firstChild.marks[0].type.name,'italic')
    assert.equal(editor.state.doc.lastChild.textContent,'不变')
  }
})

test('预览后本机其他段落变动、只读、历史内容变化或目标不再匹配时拒绝取回', () => {
  const old=doc(p(1,text('原文')))
  for(const [adjust,fresh] of [
    [editor=>editor.view.dispatch(editor.state.tr.insertText('编辑',1)),old],
    [editor=>editor.setEditable(false,false),old],
    [()=>{},doc(p(1,text('另一版本')))],
    [()=>{},doc(p(2,text('原文')))],
    [()=>{},doc(heading(1))],
  ]) {
    const editor=editorFor(p(2,text('不变')),p(1,text('新版')))
    const [selected]=paragraphChanges(editor.state.doc,old)
    adjust(editor)
    const before=editor.state.doc
    assert.throws(()=>restoreParagraph(editor,selected,fresh))
    assert.equal(editor.state.doc,before)
  }
})
