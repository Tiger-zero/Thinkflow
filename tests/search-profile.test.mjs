import assert from 'node:assert/strict'
import test from 'node:test'
import { scenarios, makePage, sample } from '../scripts/profile-search.mjs'
import { searchDelay } from '../web/searchResults.ts'

test('合成搜索覆盖三种词长和命中率，长词和短词的计时独立于结果数', () => {
  const cases = scenarios(30000)
  assert.equal(cases.length, 9)
  assert.equal(new Set(cases.map(c => c.scene)).size, 9)
  assert.throws(() => scenarios(0))
  const lines = Array.from({length:150}, (_,i) => makePage(i).doc.content.map(p => p.content[0].text)).flat()
  assert.equal(lines.length, 30000)
  for (const {term, scene, total} of cases) {
    assert.equal(lines.filter(line => line.includes(term)).length, total)
    assert.equal(searchDelay(term), scene.startsWith('3') ? 160 : 240)
    assert.equal(scenarios(300000).find(c => c.scene === scene).total, total * 10)
  }
})

test('搜索计时校验响应、结果和帧顺序，禁止把查询词或路径写到样本', () => {
  const item = scenarios(30000).find(c => c.scene === '2-low')
  const row = {input:100, dom:410, frame:422, hits:15, resources:[{startTime:349,responseEnd:399,name:'private'}]}
  assert.deepEqual(sample(item,row), {
    scene:'2-low', hits:15, debounceMs:240, inputToRequestMs:249, requestMs:50,
    responseToDomMs:11, domToFrameMs:12, inputToReadyMs:310, inputToFrameMs:322,
  })
  for (const invalid of [{resources:[]},{resources:[...row.resources,...row.resources]},
    {dom:398},{frame:409},{hits:0},{input:Infinity},{dom:NaN},{input:330}]) {
    assert.throws(() => sample(item,{...row,...invalid}))
  }
})
