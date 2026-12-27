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
export function scenarios(profile, n) {
  if (profile === 'smoke') return [...smoke]
  if (profile === 'weekly') return [...weekly]
  assert(profile === 'nas' && positive(Number(n)), 'Set LONGDOC_PROFILE=smoke|weekly|nas and LONGDOC_N for nas')
  return Array.from({length:Number(n)}, () => weekly).flat()
}

export function expectedSize(scene) {
  assert(weekly.includes(scene), 'unknown scene')
  if (scene.startsWith('text-') || scene.startsWith('offline') || scene === 'mobile')
    return {characters:500000, blocks:scene.startsWith('text-') ? Number(scene.slice(5)) : 5000, images:0}
  return {characters:scene === 'cold-200k' ? 200000 : scene === 'cold-500k' ? 500000 : 50000, blocks:431, images:30}
}

export function validateRun(rows, expectedScenes) {
  assert(expectedScenes.length && rows.length <= expectedScenes.length, 'empty or unexpected trials')
  const counts = new Map()
  for (const [index, scene] of expectedScenes.entries()) {
    const size = expectedSize(scene)
    const run = (counts.get(scene) ?? 0) + 1
    counts.set(scene, run)
    const row = rows[index]
    assert(row && row.scene === scene && row.trial === index + 1 && row.run === run && row.status === 'ok', scene)
    for (const key of Object.keys(size)) assert(row[key] === size[key], key)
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
}
