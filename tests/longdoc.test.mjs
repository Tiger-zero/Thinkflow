import test from 'node:test'
import assert from 'node:assert/strict'
import { sentDocument, failureRows, finishTrial, saveMetrics, makeTextDoc, quantile, validateRun, dimensions, expandManual, trialDoc, scenarios } from './e2e/longdoc-samples.mjs'

test('seeded text samples straddle the layout threshold with exact, non-empty Han blocks', () => {
  const doc = makeTextDoc({seed:'n1', characters:500000, blocks:5000})
  assert.equal(doc.content.length, 5000)
  assert.equal(doc.content.map(p => p.content[0].text).join('').length, 500000)
  for (const blocks of [1999, 2000, 2001, 5000]) {
    const options = {seed: 'n1', characters: 500000, blocks}
    const sample = makeTextDoc(options)
    assert.deepEqual(dimensions(sample), {characters: 500000, blocks, images: 0})
    const ids = sample.content.map(p => p.attrs.id)
    assert.equal(new Set(ids).size, blocks)
    assert.ok(sample.content.every(p => p.type === 'paragraph' && p.content[0].text.length))
    assert.deepEqual(makeTextDoc(options), sample)
    assert.notEqual(makeTextDoc({...options, seed:'n2'}).content[0].attrs.id, ids[0])
  }
  for (const blocks of [0, 1.5, 4]) assert.throws(() => makeTextDoc({seed:'n', characters:3, blocks}))
})

test('manual scaling counts table text, leaves the first target, original and uploaded assets intact', () => {
  const paragraph = text => ({type:'paragraph', content:[{type:'text', text}]})
  const original = {type:'doc', content:[
    paragraph('首段。'), {type:'image', attrs:{assetId:'asset'}}, paragraph('扩展'),
    {type:'table', content:[{type:'tableRow', content:[{type:'tableCell', content:[paragraph('表格')]}]}]},
  ]}
  const before = structuredClone(original)
  for (const characters of [50000, 200000, 500000]) {
    const doc = expandManual(original, characters)
    assert.deepEqual(dimensions(doc), {characters, blocks:4, images:1})
    for (const index of [0, 1, 3]) assert.deepEqual(doc.content[index], original.content[index])
  }
  assert.deepEqual(original, before)
  assert.throws(() => expandManual(original, 5))
})

test('nearest rank uses successful samples, rejects empty and invalid inputs', () => {
  assert.equal(quantile(Array.from({length:100}, (_, i) => i+1), .95), 95)
  assert.equal(quantile([90, 10, 5, 1], .5), 5)
  assert.equal(quantile([9, 0], 1), 9)
  for (const values of [[], [-1], [NaN], [Infinity]]) assert.throws(() => quantile(values, .95))
  for (const q of [0, NaN, 1.1]) assert.throws(() => quantile([1], q))
})

const row = {
  scene:'cold', run:1, trial:1, characters:50000, blocks:431, images:30, drafts:0, lines:3,
  visibleMs:50, editableMs:100, imageMs:70, beforeInput2RafMs:30, input2RafMs:25,
  commandMs:6, refreshHz:60, status:'ok',
}
test('missing, invalid and unsuccessful observations cannot masquerade as complete samples', () => {
  validateRun([row], ['cold'])
  assert.throws(() => validateRun([], ['cold']), /cold/)
  assert.throws(() => validateRun([], []))
  for (const key of Object.keys(row)) {
    const missing = {...row}
    delete missing[key]
    assert.throws(() => validateRun([missing], ['cold']), 'invalid ' + key)
    if (typeof row[key] === 'number') for (const value of [-1, NaN, Infinity, null])
      assert.throws(() => validateRun([{...row, [key]:value}], ['cold']), 'invalid ' + key)
  }
  for (const bad of [{scene:'warm'}, {status:'failed'}, {blocks:0}, {run:0}, {drafts:1}, {images:0},
    {input2RafMs:31}, {scene:'blocked', imageMs:99}])
    assert.throws(() => validateRun([{...row, ...bad}], [bad.scene === 'blocked' ? 'blocked' : 'cold']))
  assert.throws(() => validateRun([{...row, scene:'unknown'}], ['unknown']))
  const text = {...row, scene:'text-5000', images:0, blocks:5000, characters:500000, imageMs:null,
    typing:[{kind:'line', lines:1, beforeInput2RafMs:10, input2RafMs:9}]}
  validateRun([text], ['text-5000'])
  assert.throws(() => validateRun([{...text, imageMs:0}], ['text-5000']))
})

test('scheduled and NAS profiles extend smoke with complete, distinct trials', () => {
  assert.deepEqual(scenarios('smoke'), ['cold','warm','blocked'])
  const weekly = scenarios('weekly')
  for (const name of ['cold','warm','blocked','cold-200k','cold-500k','text-1999','text-2000',
    'text-2001','text-5000','switch','offline','offline-draft','mobile']) assert.ok(weekly.includes(name))
  assert.equal(new Set(weekly).size, weekly.length)
  assert.deepEqual(scenarios('nas', '2'), [...weekly, ...weekly])
  for (const n of [undefined,'0','-1','1.1','abc']) assert.throws(() => scenarios('nas', n))
  assert.throws(() => scenarios('other'))
  assert.throws(() => validateRun([row], ['cold','cold']))
  assert.throws(() => validateRun([row,row], ['cold','cold']))
  assert.throws(() => validateRun([row,row], ['cold']))
  validateRun([row, {...row, run:2, trial:2}], ['cold','cold'])
})

test('trial block IDs are page-local and deterministic, including table cells, while images still reference the upload', () => {
  const manual = {type:'doc', content:[{type:'table',attrs:{id:'t'},content:[{type:'tableRow',attrs:{id:'r'},
    content:[{type:'tableCell',attrs:{id:'c'}}]}]}, {type:'image',attrs:{id:'i',assetId:'asset'}}]}
  const ids = doc => [doc.content[0].attrs.id,doc.content[0].content[0].attrs.id,
    doc.content[0].content[0].content[0].attrs.id,doc.content[1].attrs.id]
  const first = trialDoc(manual, 's1')
  const second = trialDoc(manual, 's2')
  assert.deepEqual(ids(first), ids(trialDoc(manual, 's1')))
  assert.equal(new Set([...ids(first), ...ids(second)]).size, 8)
  assert.equal(second.content[1].attrs.assetId, 'asset')
  assert.deepEqual(ids(manual), ['t','r','c','i'])
})

test('missing heading jumps, line measurements or a failed wrap cannot pass', () => {
  const warm = {...row, scene:'warm', jumpMs:Array(100).fill(15)}
  validateRun([warm], ['warm'])
  assert.throws(() => validateRun([{...warm, jumpMs:[10]}], ['warm']))
  const blocked = {...row, scene:'blocked', imageMs:120, afterLines:4}
  validateRun([blocked], ['blocked'])
  assert.throws(() => validateRun([{...blocked, afterLines:3}], ['blocked']))
  const sample = {kind:'line', lines:1, beforeInput2RafMs:30, input2RafMs:22}
  const threshold = {...row, scene:'text-2000', blocks:2000, images:0, imageMs:null, characters:500000,
    typing:[...Array.from({length:13}, (_,i) => ({...sample, lines:i+1})), {...sample, kind:'wrap'}, {...sample, kind:'peer'}]}
  validateRun([threshold], ['text-2000'])
  for (const bad of [[], threshold.typing.slice(1), [...threshold.typing.slice(1), sample],
    [{...sample, input2RafMs:Infinity}, ...threshold.typing.slice(1)]])
    assert.throws(() => validateRun([{...threshold, typing:bad}], ['text-2000']))
})

test('save trials run independently of smoke and cover the patch limits, table and chapter move', () => {
  const save = ['save-200k','save-1','save-64','save-65','save-all','save-table','save-move']
  assert.deepEqual(scenarios('weekly', undefined, 'save'), save)
  assert.deepEqual(scenarios('nas', '2', 'save'), [...save, ...save])
  assert.throws(() => scenarios('weekly', undefined, 'unknown'))
  assert.throws(() => scenarios('nas', undefined, 'save'))
})

const trace = {
  inputAt:5, uiAt:698,
  events:['edit','draft','checkpoint','send','ack','cache'].map((phase, index) => ({
    phase, writer:3, seq:4, attempt:index < 2 ? 0 : 1, at:[6,10,657,661,680,697][index],
  })),
}

test('save clocks start at native input and actual send, ending at durability, matching ack and observed UI', () => {
  const metrics = saveMetrics(trace)
  assert.deepEqual(metrics, {inputToLocalMs:5, sendToAckMs:19, inputToAckMs:675, ackToUiMs:18})
  const save = {scene:'save-200k', run:1, trial:1, characters:200000, blocks:431, images:30, drafts:0,
    status:'ok', action:'beforeinput', request:'patch', bytes:540, changed:1, puts:1, version:2, ...trace, ...metrics}
  validateRun([save], ['save-200k'])
  for (const bad of [{changed:0},{request:'full'},{action:'click'},{puts:2},{bytes:0},{version:3},{sendToAckMs:22},
    {inputAt:NaN},{uiAt:679},{uiAt:null},{events:trace.events.slice(0,5)}]) {
    assert.throws(() => validateRun([{...save, ...bad}], ['save-200k']))
  }
})

test('old ack on the latest edit, failed phases and invalid timestamps cannot become successful measurements', () => {
  saveMetrics(trace)
  for (const [index, change] of [[4,{seq:5}], [4,{at:660}], [4,{attempt:2}], [4,{writer:2}], [0,{attempt:1}],
    [1,{at:Infinity}], [3,{attempt:0}], [3,{seq:1}], [5,{failedPhase:'cache'}], [5,{extra:'unexpected'}]]) {
    const bad = structuredClone(trace)
    Object.assign(bad.events[index], change)
    assert.throws(() => saveMetrics(bad))
  }
  for (const index of [1,2,3,5]) {
    const bad = structuredClone(trace)
    const event = bad.events[index]
    event.failedPhase = event.phase
    event.phase = 'failed'
    assert.throws(() => saveMetrics(bad))
  }
})

test('artifacts mark invalid metrics as failed and count a top-level failure even without any trials', () => {
  const invalid = finishTrial({...row, run:2, trial:7, status:'failed', input2RafMs:Infinity})
  assert.equal(invalid.scene, 'cold')
  assert.equal(invalid.run, 2)
  assert.equal(invalid.trial, 7)
  assert.equal(invalid.status, 'failed')
  assert.equal(invalid.reason, 'validation')
  assert.equal(finishTrial({...row, status:'failed'}).status, 'ok')
  assert.deepEqual(failureRows([], 'login'), [{status:'failed',reason:'login'}])
  assert.deepEqual(failureRows([row], 'browser'), [row, {status:'failed',reason:'browser'}])
  assert.deepEqual(failureRows([invalid], 'validation'), [invalid])
})

test('wire patch is a proper subset with the original paragraphs at distinct original indices', () => {
  const base = makeTextDoc({seed:'wire', characters:670, blocks:67})
  const edit = index => ({index, block:{...base.content[index], content:[{type:'text', text:'改'}]}})
  const patch = (...paragraphs) => ({patch:{paragraphs}})
  const updated = structuredClone(base)
  updated.content[2] = edit(2).block
  assert.deepEqual(sentDocument(base, patch(edit(2))), updated)
  assert.deepEqual(sentDocument(base, {doc:updated}), updated)
  for (const invalid of [patch(), patch({...edit(2), index:1}), patch(edit(1), edit(1)),
    patch({index:1, block:{...edit(1).block,type:'heading'}}), {...patch(edit(0)), doc:updated},
    patch(...Array.from({length:65}, (_,i) => edit(i))), {}]) {
    assert.throws(() => sentDocument(base, invalid))
  }
  assert.throws(() => sentDocument({...base, content:base.content.slice(0,2)}, patch(edit(0), edit(1))))
})
