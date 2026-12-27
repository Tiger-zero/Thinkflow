import assert from 'node:assert/strict'
import {test} from 'node:test'
import {Schema} from '@tiptap/pm/model'
import {EditorState, TextSelection} from '@tiptap/pm/state'
import {history, undo} from '@tiptap/pm/history'
import {captureLink, commitLink, referenceLabel} from '../web/editor/references.ts'

const schema = new Schema({
  nodes:{doc:{content:'paragraph+'}, paragraph:{content:'text*'}, text:{}},
  marks:{link:{attrs:{href:{}},inclusive:false}, code:{excludes:'_'}, bold:{}},
})
function setup(text, mark, select = false) {
  const doc=schema.node('doc',null,schema.node('paragraph',null,schema.text(text,mark ? [schema.mark(mark)] : [])))
  const end=1+text.length
  const view={
    state:EditorState.create({schema,doc,plugins:[history()],selection:TextSelection.create(doc,select?1:end,end)}),
    dispatch: tr => { view.state=view.state.apply(tr) },
  }
  return {view, get state(){return view.state}, isEditable:true}
}

test('插入链接保留选区和原始格式，光标离开后不继续写入链接',()=>{
  const editor=setup('说明','bold',true)
  const target=captureLink(editor,'page')
  assert(commitLink(editor,'page',target,'https://example.org','替换'))
  const node=editor.state.doc.firstChild.firstChild
  assert.equal(node.text,'说明')
  assert.deepEqual(node.marks.map(m=>m.type.name),['link','bold'])
  const input=setup('参见')
  input.view.dispatch(input.state.tr.insertText('((原文'))
  const point=captureLink(input,'page')
  assert(commitLink(input,'page',point,'#b-id','摘录',4))
  assert.equal(input.state.doc.textContent,'参见摘录')
  assert(!schema.marks.link.isInSet(input.state.storedMarks ?? input.state.selection.$from.marks()))
  assert(undo(input.state,input.view.dispatch))
  assert.equal(input.state.doc.textContent,'参见((原文')
  assert.equal(referenceLabel({text:'📦'.repeat(60),blockId:'id'}),'📦'.repeat(48)+'…')
})

test('选区失效、切页、中文组词、代码和只读状态都不能套用链接',()=>{
  const editor=setup('文字')
  const target=captureLink(editor,'page')
  const apply=()=>commitLink(editor,'page',target,'#b-id')
  assert.equal(commitLink(editor,'other',target,'#b-id'),false)
  editor.view.composing=true
  assert.equal(apply(),false)
  editor.view.composing=false
  editor.isEditable=false
  assert.equal(apply(),false)
  editor.isEditable=true
  editor.view.dispatch(editor.state.tr.insertText('远程改动'))
  assert.equal(apply(),false)
  assert.equal(editor.state.doc.textContent,'文字远程改动')
  assert.equal(captureLink(setup('代码','code',true),'page'),null)
})
