import test from 'node:test'
import assert from 'node:assert/strict'
import { parseReference, referenceHref } from '../web/links.ts'

const source = 'abcdef12-3456-4789-8123-000000000001'
const other = 'abcdef12-3456-4789-8123-000000000002'
const blockId = 'abcdef12-3456-4789-8123-000000000003'

test('页面和块引用往返，仅本页块省略页面路径', () => {
  for (const [target, block, href] of [
    [source, null, '/p/' + source],
    [other, undefined, '/p/' + other],
    [source, blockId, '#b-' + blockId],
    [other, blockId, '/p/' + other + '#b-' + blockId],
  ]) {
    assert.equal(referenceHref(source, target.toUpperCase(), block), href)
    assert.deepEqual(parseReference(href, source.toUpperCase()), block ? { pageId: target, blockId } : { pageId: target })
  }
  assert.deepEqual(parseReference('/p/' + source.toUpperCase() + '#b-' + blockId.toUpperCase(), source), { pageId: source, blockId })
})

test('仅允许完整相对内链，不能由无效的块 ID 退化为页面引用', () => {
  const page = '/p/' + other, anchor = '#b-' + blockId
  for (const href of [
    'https://nas.example' + page + anchor, '//nas.example' + page, '/other/..' + page, ' ' + page, page + '/',
    page + '?view=1' + anchor, page + '#', page + anchor + ' ', '/api/assets/' + other, '#document', '#b-x', '/p/x',
  ]) assert.equal(parseReference(href, source), undefined, href)
  assert.equal(parseReference(anchor, ''), undefined)
  assert.throws(() => referenceHref(source, 'x', blockId))
  assert.throws(() => referenceHref(source, source, ''))
})

test('另存草稿时仅在站点实例一致时重写同源绝对地址，原稿和未确认内容保持不变', async () => {
  const {loadWeb} = await import('./web-modules.mjs')
  const {Writer} = await loadWeb('data.ts')
  const origin = 'https://nas.example', instanceId = crypto.randomUUID()
  const anchor = '#b-' + blockId, path = '/p/' + source + anchor
  const outside = ['https://other.example' + path, origin + '/p/' + other + anchor, origin + '/p/' + source + '?mode=view' + anchor]
  const doc = {type:'doc', content:[
    {type:'paragraph',attrs:{id:blockId}},
    ...[anchor,path,origin + path,...outside].map(href=>({
      type:'paragraph',attrs:{id:crypto.randomUUID()},content:[
        {type:'text',text:'跳转',marks:[{type:'link',attrs:{href}}]},
      ],
    })),
  ]}
  const draft = {doc,baseInstanceId:instanceId,version:1,seq:1}
  const original = structuredClone(draft)
  const page = {id:source,doc,instanceId,version:2}
  const writer = new Writer({id:crypto.randomUUID(),instanceId},page,draft,'tab',()=>{})
  function check(copy, sameInstance) {
    const target = '#b-' + copy.content[0].attrs.id
    assert.notEqual(target,anchor)
    assert.deepEqual(copy.content.slice(1).map(n=>n.content[0].marks[0].attrs.href),
      [target,target,sameInstance ? target : origin + path,...outside])
    assert.deepEqual(draft,original)
  }
  check(writer.copyDraft(origin),true)
  check(writer.copyDraft(origin,{...draft,baseInstanceId:undefined}),false)
  check(writer.copyDraft(origin,{...draft,baseInstanceId:crypto.randomUUID()}),false)
  check(writer.copyDraft(origin,{...draft,pending:{baseInstanceId:crypto.randomUUID()}}),false)
  writer.conflict = {...page,instanceId:crypto.randomUUID()}
  check(writer.copyDraft(origin),false)
  writer.conflict = page
  check(writer.copyDraft(origin),true)
})
