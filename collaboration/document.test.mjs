import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import * as Y from 'yjs'
import { Candidates, initialState, prepareUpdate, safeCursor } from './document.mjs'

const block = (type, attrs, content) => ({ type, attrs: { id: randomUUID(), ...attrs }, content })
const text = (text, marks) => ({ type: 'text', text, marks })
const doc = { type: 'doc', content: [
  block('paragraph', {}, [text('计划')]), block('tableOfContents'),
  block('heading', { level: 2 }, [text('章节', [{ type: 'bold' }])]),
  block('taskList', {}, [block('taskItem', { checked: true }, [block('paragraph')])]),
  block('table', {}, [block('tableRow', {}, [block('tableCell', {}, [block('paragraph')])])]),
  block('image', { assetId: randomUUID(), src: '/image' }),
  block('attachment', { name: '测试文件', assetId: randomUUID() }),
] }
const base = initialState({ doc })

function update(edit, state = base) {
  const replica = new Y.Doc()
  try {
    const root = replica.getXmlFragment('default')
    Y.applyUpdate(replica, state)
    const vector = Y.encodeStateVector(replica)
    edit(root, replica)
    return Y.encodeStateAsUpdate(replica, vector)
  } finally { replica.destroy() }
}

test('stable first-open identities, schema attributes and idempotent replay', () => {
  assert.deepEqual(initialState({ doc }), base)
  assert.equal(prepareUpdate(base, base), null)
  const change = update(root => root.get(0).get(0).insert(0,'今日'))
  const result = prepareUpdate(base, change)
  assert.equal(result.doc.content[0].content[0].text, '今日计划')
  assert.deepEqual(result.doc.content.map(b => b.attrs.id), doc.content.map(b => b.attrs.id))
  assert.equal(result.doc.content[2].content[0].marks[0].type, 'bold')
  assert.equal(result.doc.content[3].content[0].attrs.checked, true)
  assert.equal(result.doc.content[4].content[0].content[0].attrs.id, doc.content[4].content[0].content[0].attrs.id)
  assert.equal(result.doc.content[5].attrs.assetId, doc.content[5].attrs.assetId)
  assert.equal(result.doc.content[6].attrs.name, '测试文件')
  const restored = initialState({ state: Buffer.from(result.state).toString('base64') })
  assert.equal(prepareUpdate(restored, change), null)
})

test('two independent updates converge after reloading persisted state', () => {
  const edits = ['甲', '乙'].map(s => update(root => root.get(0).get(0).insert(0, s)))
  const apply = (a,b) => prepareUpdate(prepareUpdate(base, a).state, b).doc
  const merged = apply(...edits)
  assert.match(merged.content[0].content[0].text,/^(甲乙|乙甲)计划$/)
  assert.deepEqual(merged,apply(...edits.reverse()))
})

test('only the exact committed room snapshot can supply the next isolated draft', () => {
  const cache = new Candidates()
  const room = {seq: 0, state: base}
  const first = update(root => root.get(0).get(0).insert(0, '甲'))
  const second = update(root => root.get(0).get(0).insert(0, '乙'))
  const draft = cache.take(room)
  const accepted = prepareUpdate(room.state, first, draft)
  room.seq++
  room.state = accepted.state
  cache.keep(room, draft)
  cache.take({...room}).destroy()
  const warm = cache.take(room)
  assert.equal(warm, draft)
  assert.deepEqual(prepareUpdate(room.state, second, warm), prepareUpdate(room.state, second))
  // Discard the uncommitted draft. A retry must start from the accepted edit.
  warm.destroy()
  const next = cache.take(room)
  assert.equal(prepareUpdate(room.state, first, next), null)
  assert.equal(prepareUpdate(room.state, first, next), null)
  cache.keep(room, next)
  room.seq++
  const stale = cache.take(room)
  assert.ok(next.isDestroyed)
  cache.keep(room, stale)
  room.state = base
  cache.take(room).destroy()
  assert.ok(stale.isDestroyed)
})

function paragraphs(count) {
  return initialState({doc: {type: 'doc', content: Array.from({length:count}, () =>
    block('paragraph', {}, [text('云端笔记与长文编辑器')]))}})
}

test('5,000 paragraph warm edits match cold snapshots and never alias previous results', () => {
  const cache = new Candidates()
  const room = {seq: 0, state: paragraphs(5000)}
  const draft = cache.take(room)
  try {
    const first = prepareUpdate(room.state, update(root => root.get(2500).get(0).insert(2, '甲'), room.state), draft)
    room.state = first.state
    room.seq++
    cache.keep(room, draft)
    assert.equal(cache.take(room), draft)
    first.doc.content[0].attrs.id = 'altered'
    first.doc.content[2500].content[0].text = 'altered'
    const payload = update(root => root.get(4999).get(0).insert(0, '乙😊'), room.state)
    const next = prepareUpdate(room.state, payload, draft)
    assert.deepEqual(next, prepareUpdate(room.state, payload))
    assert.equal(first.doc.content[4999].content[0].text, '云端笔记与长文编辑器')
  } finally { draft.destroy() }
})

test('warm validation preserves formatting, raw attributes and structural edits', () => {
  for (const edit of [
    root => root.get(0).get(0).format(0, 1, {bold:{}}),
    root => root.get(1).setAttribute('unknown', 'preserve for Go'),
    root => root.get(1).get(0).delete(0, 10),
    root => root.delete(0, 1),
    root => {
      root.get(0).get(0).insert(2, '左')
      root.get(1).get(0).insert(1, '右')
    },
  ]) {
    const draft = new Y.Doc()
    try {
      const state = paragraphs(3)
      const first = prepareUpdate(state, update(root => root.get(2).get(0).insert(0, '甲'), state), draft)
      const payload = update(edit, first.state)
      assert.deepEqual(prepareUpdate(first.state, payload, draft, true), prepareUpdate(first.state, payload))
    } finally { draft.destroy() }
  }
})

test('external transactions invalidate checked rows and invalid marks still fail', () => {
  const draft = new Y.Doc()
  try {
    const state = paragraphs(3)
    const first = prepareUpdate(state, update(root => root.get(0).get(0).insert(0, '甲'), state), draft)
    draft.getXmlFragment('default').get(1).get(0).insert(0, '外部')
    const changed = Y.encodeStateAsUpdate(draft)
    const next = update(root => root.get(2).get(0).insert(0, '访客'), changed)
    const second = prepareUpdate(changed, next, draft, true)
    assert.deepEqual(second, prepareUpdate(changed, next))
    const malformed = update(root => root.get(1).get(0).format(0, 1, {badMark:{}}), second.state)
    assert.throws(() => prepareUpdate(second.state, malformed, draft, true))
    assert.notDeepEqual(second.state, first.state)
  } finally { draft.destroy() }
})

test('negotiated plain edits retain an exact full fallback across later changes', () => {
  const state = paragraphs(3)
  const draft = new Y.Doc()
  try {
    const first = prepareUpdate(state, update(root => root.get(1).get(0).insert(0, '甲'), state), draft, true)
    assert.equal(first.paragraph, undefined)
    const payload = update(root => root.get(2).get(0).insert(0, '乙'), first.state)
    const full = prepareUpdate(first.state, payload)
    const patch = prepareUpdate(first.state, payload, draft, true)
    assert.equal(patch.doc, undefined)
    assert.deepEqual(patch.state, full.state)
    const block = full.doc.content[2]
    assert.deepEqual(patch.paragraph, {index: 2, id: block.attrs.id, text: block.content[0].text})
    const next = update(root => root.get(2).get(0).insert(0, '丙'), patch.state)
    const third = prepareUpdate(patch.state, next, draft, true)
    assert.notEqual(third.paragraph.text, patch.paragraph.text)
    patch.paragraph.text = 'ignored'
    assert.deepEqual(patch.fullDoc(), full.doc)
    assert.deepEqual(third.fullDoc(), prepareUpdate(patch.state, next).doc)
  } finally { draft.destroy() }
})

test('candidate eviction releases old, closed and oversized drafts', () => {
  const cache = new Candidates()
  const entries = Array.from({length:5}, () => {
    const room = {seq: 0, state: base}
    const draft = cache.take(room)
    cache.keep(room, draft)
    return {room, draft}
  })
  assert.ok(entries[0].draft.isDestroyed)
  for (const {room,draft} of entries.slice(1)) {
    assert.ok(!draft.isDestroyed)
    cache.discard(room)
    assert.ok(draft.isDestroyed)
  }
  for (const room of [{closed:true, state:base}, {state:new Uint8Array(1024*1024+1)}]) {
    const draft = cache.take(room)
    cache.keep(room, draft)
    assert.ok(draft.isDestroyed)
  }
})

test('invalid structures, unrelated roots and incomplete updates cannot change room state', () => {
  const previous = base.slice()
  assert.throws(() => prepareUpdate(base,update(root => root.delete(0, root.length))))
  assert.throws(() => prepareUpdate(base,update((_,d) => d.getMap('extra').set('a', 'b'))))
  const first = update(root => root.get(0).get(0).insert(0,'A'))
  const second = update(root => root.get(0).get(0).insert(1,'B'), prepareUpdate(base,first).state)
  assert.throws(() => prepareUpdate(base, second))
  assert.deepEqual(base, previous)
})

test('only relative cursor positions are relayed', () => {
  const anchor = { type: { client: 1, clock: 2 }, item: null, tname: null, assoc: 0 }
  const head = { type: null, item: { client: 5, clock: 1 }, tname: 'default', assoc: -1 }
  assert.deepEqual(safeCursor({ anchor, head, user: 'ignore' }), {anchor, head})
  for (const value of [null, {}, {anchor}, {anchor, head: {}}, {anchor, head:{tname:'extra'}},
    {anchor, head:{item:{client:-1,clock:0}}}]) assert.equal(safeCursor(value),null)
})

test('highlights preserve their palette color and other marks across room edits', () => {
  for (const color of ['yellow','green','blue','pink','purple']) {
    const marks=[{type:'bold'},{type:'highlight',attrs:{color}}]
    const state=initialState({doc:{type:'doc',content:[block('paragraph',{},[text('检查',marks)]),block('paragraph',{},[text('磁盘')])]}})
    const edit=update(root=>root.get(1).get(0).insert(0,'硬'),state)
    const saved=prepareUpdate(state,edit).doc.content[0].content[0].marks
    assert.equal(saved.find(m=>m.type==='highlight').attrs.color,color)
    assert.ok(saved.some(m=>m.type==='bold'))
  }
})

test('draft cache counts encoded bytes and structures across clients independently', () => {
  const cache = new Candidates()
  // Keep the encoded string length in the same varuint range when padding.
  const sized = n => initialState({doc:{type:'doc',content:[block('paragraph',{},[text('x'.repeat(n))])]}})
  const cap = 1024 * 1024, overhead = sized(cap).byteLength - cap
  const exact = paragraphs(6000) // element, ID, XmlText and content per paragraph
  function check(state, extra, keep) {
    const room = {seq:1, state}
    const draft = cache.take(room)
    const root = draft.getXmlFragment('default')
    Y.applyUpdate(draft, state)
    if (extra) {
      const run = root.get(0).get(0)
      run.insert(run.length, '甲')
      room.state = Y.encodeStateAsUpdate(draft)
    }
    const items = Array.from(draft.store.clients.values()).reduce((n, a) => n + a.length, 0)
    if (state === exact) {
      assert.equal(items, extra ? 24001 : 24000)
      assert.ok(room.state.byteLength < 1024 * 1024)
    } else {
      assert.equal(room.state.byteLength, 1024 * 1024 + (keep ? 0 : 1))
      assert.ok(items < 24000)
    }
    cache.keep(room, draft)
    assert.equal(draft.isDestroyed, !keep)
    const next = cache.take(room)
    assert.equal(next === draft, keep)
    next.destroy()
  }
  check(sized(cap - overhead), false, true)
  check(sized(cap - overhead + 1), false, false)
  check(exact, false, true)
  check(exact, true, false)
})

test('fifth full draft replaces only the oldest, discard releases all survivors', t => {
  const cache = new Candidates()
  const state = paragraphs(6000)
  const rooms = [], destroyed = []
  function sample() {
    global.gc?.()
    return process.memoryUsage().heapUsed
  }
  // Keep draft references off the stack when measuring retained heap.
  function insert(n) {
    const room = {seq:1, state:state.slice()}
    const draft = cache.take(room)
    draft.getXmlFragment('default')
    Y.applyUpdate(draft, room.state)
    draft.on('destroy', () => destroyed.push(n))
    rooms.push(room)
    cache.keep(room, draft)
  }
  const start = sample()
  for (let n = 0; n < 5; n++) {
    insert(n)
    if (n >= 3 && global.gc) t.diagnostic('rooms inserted=' + (n + 1) + ', post-GC heap delta=' + (sample() - start) + ' B')
  }
  assert.deepEqual(destroyed, [0])
  const cold = cache.take(rooms.shift())
  assert.equal(cold.getXmlFragment('default').length, 0)
  cold.destroy()
  rooms.forEach(room => {
    const draft = cache.take(room)
    assert.equal(draft.getXmlFragment('default').length, 6000)
    cache.keep(room, draft)
    cache.discard(room)
  })
  assert.deepEqual(destroyed, [0,1,2,3,4])
  if (global.gc) t.diagnostic('rooms retired, post-GC heap delta=' + (sample() - start) + ' B')
})

test('plain updates reuse only intact seed structs and persist byte-exact V1 snapshots', () => {
  let state = paragraphs(500)
  const draft = new Y.Doc()
  try {
    const commit = edit => {
      const payload = update(edit, state)
      const next = prepareUpdate(state, payload, draft, true)
      const expected = prepareUpdate(state, payload)
      assert.deepEqual(next.state, expected.state)
      assert.deepEqual(next.fullDoc?.() ?? next.doc, expected.doc)
      assert.equal(prepareUpdate(next.state, payload), null)
      state = next.state
    }
    const append = root => {
      const text = root.get(170).get(0)
      text.insert(text.length, '甲🌱')
    }
    commit(append)
    const first = draft.store.clients.get(1)[0]
    const write = first.write
    let writes = 0
    first.write = function (...args) { writes++; return write.apply(this, args) }
    commit(append)
    commit(root => root.get(320).get(0).insert(0, '中'))
    assert.equal(writes, 0)
    // Splitting an original text changes the encoded seed even if its
    // state-vector clock did not change. A delete adds a delete set.
    commit(root => root.get(200).get(0).insert(2, '乙'))
    assert.ok(writes > 0)
    writes = 0
    commit(root => root.get(170).get(0).delete(0, 1))
    assert.ok(writes > 0)
    commit(append)
  } finally { draft.destroy() }
})

test('a split and merged surrogate pair cannot reuse stale state or another paragraph', () => {
  for (const index of [0, 1]) {
    const base = initialState({doc: {type: 'doc', content: Array.from({length:256}, () =>
      block('paragraph', {}, [text('甲🌱乙')]))}})
    const replica = new Y.Doc(), draft = new Y.Doc()
    try {
      Y.applyUpdate(replica, base)
      const root = replica.getXmlFragment('default')
      const target = root.get(0).get(0)
      let payload
      replica.on('update', u => { payload = u })
      target.insert(target.length, '初')
      const first = prepareUpdate(base, payload, draft, true)
      replica.transact(tr => {
        // A zero-width delete can cause Yjs to split a surrogate pair
        // and then merge both halves back into the very same Item.
        const clock = root.get(index).get(0)._start.id.clock + 2
        tr.deleteSet.clients.set(1, [{clock, len: 0}])
        target.insert(target.length, '尾')
      })
      const warm = prepareUpdate(first.state, payload, draft, true)
      const cold = prepareUpdate(first.state, payload)
      assert.equal(cold.doc.content[index].content[0].text.slice(0, 4), '甲��乙')
      assert.deepEqual(warm.fullDoc?.() ?? warm.doc, cold.doc)
      assert.equal(warm.state.length, cold.state.length)
      assert.deepEqual(warm.state, cold.state)
    } finally { draft.destroy(); replica.destroy() }
  }
})

test('seed encoder defers to Yjs for client zero and multibyte client counts', () => {
  for (const last of [0, 128]) {
    let state = paragraphs(256)
    const draft = new Y.Doc(), replica = new Y.Doc()
    try {
      Y.applyUpdate(replica, state)
      const text = replica.getXmlFragment('default').get(100).get(0)
      let payload
      replica.on('update', u => { payload = u })
      const ids = last === 0 ? [2, 3, 0] : Array.from({length:127}, (_, i) => i + 2)
      for (const id of ids) {
        replica.clientID = id
        text.insert(text.length, '文')
        state = prepareUpdate(state, payload, draft, true).state
        assert.deepEqual(state, Y.encodeStateAsUpdate(draft))
      }
      assert.equal(draft.store.clients.size, ids.length + 1)
    } finally { replica.destroy(); draft.destroy() }
  }
})
