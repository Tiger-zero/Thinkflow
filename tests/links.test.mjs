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
