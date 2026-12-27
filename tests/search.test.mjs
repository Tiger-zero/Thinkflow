import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recentHits, searchCached } from '../web/search/local.ts'

const text = text => ({ type: 'text', text })
const block = (type, id, ...content) => ({ type, attrs: { id }, content })
const snapshot = (id, title, ...content) => ({
  id, title, parentId: null, version: 2, deletedAt: null, position: 1, instanceId: 'current',
  doc: { type: 'doc', content },
})

test('离线命中表格中的实际段落，按字符截取上下文并保留换行', () => {
  const page = snapshot('manual', '安装手册',
    block('table', 'table', block('tableRow', 'row', block('tableCell', 'cell',
      block('paragraph', 'note', text('图'.repeat(200) + '🚀Think'), text('Flow 电控盒'),
        { type: 'hardBreak' }, text('甲'.repeat(200))),
    ))),
  )
  const [hit, ...others] = searchCached(' thinkflow ', [page], [page], 'current')
  assert.deepEqual(others, [])
  assert.deepEqual(hit, {
    pageId: 'manual', title: '安装手册', blockId: 'note',
    text: '图'.repeat(23) + '🚀ThinkFlow 电控盒\n' + '甲'.repeat(87),
  })
  assert.equal(searchCached('盒\n甲', [page], [page], 'current')[0].blockId, 'note')
  assert.deepEqual(searchCached('盒甲', [page], [page], 'current'), [])
})

test('离线搜索使用首个非空图片或附件描述，短词与通配符做字面匹配', () => {
  const page = snapshot('files', '素材',
    { type: 'image', attrs: { id: 'a', alt: '图%_甲', name: '乙' } },
    { type: 'attachment', attrs: { id: 'b', alt: '', name: '乙附件', title: '图%_甲' } },
    { type: 'image', attrs: { id: 'c', title: '图甲' } },
  )
  const ids = query => searchCached(query, [page], [page], 'current').map(hit => hit.blockId)
  assert.deepEqual(ids('图%_'), ['a'])
  assert.deepEqual(ids('乙'), ['b'])
  assert.deepEqual(ids('图甲'), ['c'])
  assert.deepEqual(ids(''), [])
})

test('离线结果排除不可见、已删除和不同实例的缓存，使用当前页面树里的名称', () => {
  const old = snapshot('p', '旧名字', block('paragraph', 'a', text('安装内容')))
  const renamed = { ...old, title: '安装' }
  const removed = snapshot('deleted', '安装已删除')
  const foreign = { ...snapshot('q', '安装旧站'), instanceId: 'other' }
  const pages = [renamed, { ...removed, deletedAt: '2026-12-01' }, foreign, snapshot('empty', '安装未缓存')]
  const cached = [old, removed, foreign, snapshot('unknown', '安装不可见')]
  assert.deepEqual(searchCached('安装', pages, cached, 'current'), [
    { pageId: 'p', title: '安装', blockId: null, text: '安装' },
    { pageId: 'p', title: '安装', blockId: 'a', text: '安装内容' },
  ])
})

test('没有可确认的站点实例时仅匹配可见页名，不将旧站正文放到新页面下', () => {
  const old = snapshot('p', '原名称', block('paragraph', 'a', text('旧站保留内容')))
  const pages = [{ ...old, title:'新站文档' }, { ...old, id:'q', title:'新站回收页', deletedAt:'2026-12-01' }]
  assert.deepEqual(searchCached('旧站', pages, [old], undefined), [])
  assert.deepEqual(searchCached('新站', pages, [], undefined), [
    { pageId:'p', title:'新站文档', blockId:null, text:'新站文档' },
  ])
})

test('标题先于正文截断，按页名、页面 ID 和文档顺序最多返回 100 项', () => {
  const blocks = Array.from({ length: 105 }, (_, i) => block('paragraph', String(i), text('电控')))
  const pages = [snapshot('z', '电控'), snapshot('b', 'A', ...blocks), snapshot('a', 'A', block('paragraph', 'first', text('电控')))]
  const hits = searchCached('电控', pages, pages, 'current')
  assert.equal(hits.length, 100)
  assert.deepEqual(hits.slice(0, 3).map(h => [h.pageId, h.blockId]), [['z', null], ['a', 'first'], ['b', '0']])
  assert.equal(hits.at(-1).blockId, '97')
})

test('最近访问只显示仍可见的前六个页面，保留访问顺序', () => {
  const pages = Array.from('abcdefgh', id => snapshot(id, id))
  pages[2].deletedAt = '2026-12-01'
  const hits = recentHits(pages, Array.from('hzcbgafed'))
  assert.deepEqual(hits.map(h => h.pageId), ['h', 'b', 'g', 'a', 'f', 'e'])
  assert.equal(hits[0].blockId, null)
})

test('先限定页面及未删后代再截断，未缓存的中间页不会隔断已缓存的后代', () => {
  const outside = Array.from({ length: 100 }, (_, i) => snapshot('other' + i, 'A电控'))
  const root = snapshot('root', '电控手册')
  const middle = { ...snapshot('middle', '目录'), parentId: 'root' }
  const child = { ...snapshot('child', '手册', block('paragraph', 'note', text('电控盒'))), parentId: 'middle' }
  const deleted = { ...snapshot('deleted', '电控'), parentId: 'root', deletedAt: '2026-12-01' }
  const hidden = { ...snapshot('hidden', '电控'), parentId: 'deleted' }
  const pages = [...outside, child, middle, root, deleted, hidden]
  const cached = [...outside, child, root, deleted, hidden]
  const find = rootId => searchCached('电控', pages, cached, 'current', { rootId }).map(h => h.pageId)
  assert.deepEqual(find('root'), ['root', 'child'])
  assert.deepEqual(find('child'), ['child'])
  assert.deepEqual(find('deleted'), [])
  assert.deepEqual(find('unknown'), [])
  assert.ok(!find(undefined).includes('root'))
})

test('正文搜索不让同名标题占用名额，限定标题时不返回嵌套正文', () => {
  const titles = Array.from({ length: 100 }, (_, i) => snapshot('other' + i, 'A电控'))
  const page = snapshot('guide', '电控手册',
    block('blockquote', 'quote', block('paragraph', 'note', text('电控盒'))))
  const pages = [...titles, page]
  const find = (scope, rootId) => searchCached('电控', pages, pages, 'current', { scope, rootId }).map(h => h.blockId)
  assert.deepEqual(find('body'), ['note'])
  assert.deepEqual(find('title', 'guide'), [null])
  assert.deepEqual(find('all', 'guide'), [null, 'note'])
  assert.deepEqual(searchCached('电控', pages, pages, undefined, { scope: 'body' }), [])
  assert.deepEqual(searchCached('电控', pages, [], undefined, { scope: 'title', rootId: 'guide' }).map(h => h.pageId), ['guide'])
})

test('最近记录遵守页面范围，不显示旁支，异常父级循环不重复展开', () => {
  const pages = [
    { ...snapshot('a', '甲'), parentId: 'b' },
    { ...snapshot('b', '乙'), parentId: 'a' },
    snapshot('c', '丙'),
  ]
  assert.deepEqual(recentHits(pages, ['b', 'c', 'a'], 'a').map(h => h.pageId), ['b', 'a'])
  assert.deepEqual(recentHits(pages, ['a', 'b'], 'missing'), [])
})
