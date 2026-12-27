import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const positive = n => Number.isSafeInteger(n) && n > 0
const time = n => Number.isFinite(n) && n >= 0
const fill = n => '按图复核安装记录'.repeat(Math.ceil(n / 8)).slice(0, n)
const share = (total, count, i) => Math.floor(total / count) + Number(i < total % count)

function blockId(seed, i) {
  const h = createHash('sha256').update(seed + '/' + i).digest('hex')
  return [h.slice(0,8), h.slice(8,12), '4' + h.slice(13,16), 'a' + h.slice(17,20), h.slice(20,32)].join('-')
}

// The server enforces global uniqueness of block IDs, even across pages.
export function trialDoc(original, seed) {
  const doc = structuredClone(original)
  let index = 0
  function visit(node) {
    if (node.attrs?.id) node.attrs.id = blockId(seed, index++)
    node.content?.forEach(visit)
  }
  visit(doc)
  return doc
}

export function makeTextDoc({seed, characters, blocks}) {
  assert(seed && positive(blocks) && positive(characters) && characters >= blocks)
  const content = Array.from({length:blocks}, (_, i) => {
    const id = blockId(seed, i)
    return {type:'paragraph', attrs:{id}, content:[{type:'text', text:fill(share(characters, blocks, i))}]}
  })
  return {type:'doc', content}
}

export function dimensions(doc) {
  // Match createManual: count Han in the whole document including headings
  // and cells, but use top-level blocks for the typing layout threshold.
  let characters = 0, images = 0
  function visit(node) {
    if (node.text) characters += (node.text.match(/\p{Script=Han}/gu) || []).length
    if (node.type === 'image') images++
    node.content?.forEach(visit)
  }
  visit(doc)
  return {characters, blocks:doc.content.length, images}
}

export function expandManual(original, characters) {
  const doc = structuredClone(original)
  const extra = characters - dimensions(doc).characters
  const paragraphs = doc.content.filter(node => node.type === 'paragraph').slice(1)
  assert(positive(characters) && extra >= 0 && paragraphs.length)
  paragraphs.forEach((p, i) => { p.content[0].text += fill(share(extra, paragraphs.length, i)) })
  return doc
}

export function quantile(values, q) {
  assert(values.length && values.every(time) && q > 0 && q <= 1)
  return values.toSorted((a,b) => a-b)[Math.ceil(q * values.length) - 1]
}

const smoke = ['cold','warm','blocked']
const weekly = [...smoke, 'cold-200k','cold-500k','text-1999','text-2000','text-2001','text-5000',
  'switch','offline','offline-draft','mobile']
// Separate opt-in suite: normal CI builds do not emit save marks.
const save = ['save-200k','save-1','save-64','save-65','save-all','save-table','save-move']
export function scenarios(profile, n, selected) {
  assert(!selected || selected === 'save', 'unknown case')
  const suite = selected ? save : weekly
  if (profile === 'smoke') return selected ? [...save] : [...smoke]
  if (profile === 'weekly') return [...suite]
  assert(profile === 'nas' && positive(Number(n)), 'Set LONGDOC_PROFILE=smoke|weekly|nas and LONGDOC_N for nas')
  return Array.from({length:Number(n)}, () => suite).flat()
}

export function expectedSize(scene) {
  if (save.includes(scene)) {
    if (scene === 'save-200k') return {characters:200000, blocks:431, images:30}
    if (scene === 'save-table' || scene === 'save-move') return {characters:50000, blocks:431, images:30}
    const blocks = scene === 'save-all' ? 64 : 66
    return {characters:blocks * 100, blocks, images:0}
  }
  assert(weekly.includes(scene), 'unknown scene')
  if (scene.startsWith('text-') || scene.startsWith('offline') || scene === 'mobile')
    return {characters:500000, blocks:scene.startsWith('text-') ? Number(scene.slice(5)) : 5000, images:0}
  return {characters:scene === 'cold-200k' ? 200000 : scene === 'cold-500k' ? 500000 : 50000, blocks:431, images:30}
}

// Rebuild the exact payload only after checking that no paragraph changed
// position or identity. Full requests and patches are mutually exclusive.
export function sentDocument(base, body) {
  if (!('patch' in body)) {
    assert(body.doc?.type === 'doc')
    return body.doc
  }
  assert(!('doc' in body))
  const {paragraphs} = body.patch
  const content = base.content.slice(), seen = new Set()
  assert(Array.isArray(paragraphs) && paragraphs.length > 0 && paragraphs.length <= 64 && paragraphs.length < content.length)
  for (const {index, block} of paragraphs) {
    assert(Number.isInteger(index) && !seen.has(index))
    const original = content[index]
    assert(original?.type === 'paragraph' && block.type === 'paragraph')
    assert(original.attrs?.id && original.attrs.id === block.attrs?.id)
    content[index] = block
    seen.add(index)
  }
  return {...base, content}
}

// A successful single-action trial has one writer, one edit and one attempt.
// Reject partial or unexpected traces before attaching any events to a row.
export function saveMetrics({inputAt, uiAt, events}) {
  const phases = ['edit','draft','checkpoint','send','ack','cache']
  assert(time(inputAt) && time(uiAt) && events?.length === phases.length, 'save trace')
  const [edit, draft, , send, ack] = events
  assert(positive(edit.writer) && positive(edit.seq) && positive(send.attempt), 'save identifiers')
  let previous = inputAt
  for (const [i, event] of events.entries()) {
    assert(Object.keys(event).length === 5 && event.phase === phases[i], 'save phase')
    assert(event.writer === edit.writer && event.seq === edit.seq, 'save sequence')
    assert(event.attempt === (i < 2 ? 0 : send.attempt), 'save attempt')
    assert(time(event.at) && event.at >= previous, 'save order')
    previous = event.at
  }
  assert(uiAt >= ack.at, 'early confirmation')
  return {inputToLocalMs:draft.at-inputAt, sendToAckMs:ack.at-send.at,
    inputToAckMs:ack.at-inputAt, ackToUiMs:uiAt-ack.at}
}

function validateMetrics(row) {
  const {scene} = row
  const size = expectedSize(scene)
  for (const key of Object.keys(size)) assert(row[key] === size[key], key)
  if (save.includes(scene)) {
    const action = scene === 'save-move' ? 'click' : ['save-200k','save-table'].includes(scene) ? 'beforeinput' : 'keydown'
    const patch = ['save-200k','save-1','save-64'].includes(scene)
    const changed = {'save-1':1,'save-64':64,'save-65':65,'save-all':64}
    assert(row.action === action && row.request === (patch ? 'patch' : 'full'), 'save action')
    assert(row.changed === (changed[scene] ?? 1) && row.drafts === 0, 'save changes')
    assert(row.puts === 1 && row.version === 2 && positive(row.bytes), 'save result')
    for (const [key,value] of Object.entries(saveMetrics(row))) assert(row[key] === value, key)
    return
  }
  assert(row.drafts === Number(scene === 'offline-draft') && positive(row.lines), 'document')
  assert(time(row.refreshHz) && row.refreshHz > 0, 'refreshHz')
  for (const key of ['visibleMs','editableMs','beforeInput2RafMs','input2RafMs','commandMs']) assert(time(row[key]), key)
  assert(row.beforeInput2RafMs >= row.input2RafMs)
  assert(row.images ? time(row.imageMs) : row.imageMs === null, 'imageMs')
  if (scene === 'blocked') assert(row.imageMs > row.editableMs && row.afterLines === row.lines + 1, 'blocked')
  if (scene === 'warm') assert(row.jumpMs?.length === 100 && row.jumpMs.every(time), 'outline')
  if (scene.startsWith('text-') || scene === 'mobile') {
    const samples = row.typing
    const allLines = scene === 'text-2000'
    assert(samples?.length === (allLines ? 15 : 1), 'typing')
    for (const [i, sample] of samples.entries()) {
      assert(sample.kind === (i === 13 ? 'wrap' : i === 14 ? 'peer' : 'line'))
      assert(sample.lines === (i < 13 ? i + 1 : 1))
      assert(time(sample.beforeInput2RafMs) && time(sample.input2RafMs) && sample.beforeInput2RafMs >= sample.input2RafMs)
    }
  }
}

export function finishTrial(row) {
  try {
    validateMetrics(row)
    return {...row, status:'ok'}
  } catch {
    return {...row, status:'failed', reason:'validation'}
  }
}

export function failureRows(rows, stage) {
  return rows.some(row => row.status === 'failed') ? rows : [...rows, {status:'failed', reason:stage}]
}

export function validateRun(rows, expectedScenes) {
  assert(expectedScenes.length && rows.length <= expectedScenes.length, 'empty or unexpected trials')
  const counts = new Map()
  for (const [index, scene] of expectedScenes.entries()) {
    const run = (counts.get(scene) ?? 0) + 1
    counts.set(scene, run)
    const row = rows[index]
    assert(row && row.scene === scene && row.trial === index + 1 && row.run === run && row.status === 'ok', scene)
    validateMetrics(row)
  }
}
