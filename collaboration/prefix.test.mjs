import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import * as Y from 'yjs'
import { initialState, prepareUpdate } from './document.mjs'

const ticket = () => randomBytes(32).toString('base64url')
process.env.COLLAB_SECRET = ticket()
process.env.THINKFLOW_LIVE_PROFILE = '1'
const { server } = await import('./server.mjs')
const hooks = server.configuration

function plainDoc() {
  const doc = { type:'doc', content:Array.from({length:256}, () => ({
    type:'paragraph', attrs:{id:randomUUID()}, content:[{type:'text', text:'正文'}],
  })) }
  doc.content.at(-1).content[0].text = 'x'.repeat(50000)
  return doc
}

async function open(t, capabilities = {binaryCommit:true, statePrefix:true}) {
  const room = randomUUID() + ':' + randomUUID()
  const doc = plainDoc()
  const calls = [], logs = [], replies = []
  t.mock.method(console, 'log', line => logs.push(JSON.parse(line.slice('TF_PROFILE '.length))))
  t.mock.method(globalThis, 'fetch', async (_, {headers, body}) => {
    let meta, bytes
    if (headers['Content-Type'] === 'application/json') {
      meta = JSON.parse(body)
      if (meta.action === 'join') return Response.json({doc, seq:0, version:1, permit:ticket(), ...capabilities})
      if (meta.action === 'checkpoint') return Response.json({version:2})
      bytes = Buffer.from(meta.state, 'base64')
    } else {
      const offset = 4 + body.readUInt32BE()
      meta = JSON.parse(body.subarray(4, offset))
      bytes = body.subarray(offset)
    }
    calls.push({meta, bytes, wire:Buffer.byteLength(body)})
    return replies.shift() ?? Response.json({seq:meta.seq + 1})
  })
  const context = await hooks.onAuthenticate({token:ticket(), documentName:room})
  const connection = {webSocket:{close() {}}}
  const document = {hasConnection: c => c === connection, getConnections: () => [connection], broadcastStateless() {}}
  const client = new Y.Doc()
  client.clientID = 17
  const seed = await hooks.onLoadDocument({context, document})
  Y.applyUpdate(client, seed)
  const text = client.getXmlFragment('default').get(0).get(0)
  t.after(async () => {
    client.destroy()
    await hooks.onDisconnect({context, document})
  })
  async function sync(payload, type) {
    try { await hooks.beforeSync({context, connection, document, type, payload}) }
    finally { await hooks.afterHandleMessage({context}) }
  }
  async function edit(value, index = 0) {
    const vector = Y.encodeStateVector(client)
    text.insert(index, value)
    await sync(Y.encodeStateAsUpdate(client, vector), 2)
    return Buffer.from(Y.encodeStateAsUpdate(client))
  }
  return {calls, logs, replies, edit, sync, seed}
}

test('a negotiated paragraph prefix reconstructs exact Yjs bytes and retries only an explicit miss', async t => {
  const {calls, logs, replies, edit, seed} = await open(t)
  const first = await edit('甲')
  const second = await edit('乙🌱')
  replies.push(Response.json({needDoc:true}))
  const third = await edit('丙')
  replies.push(Response.json({needDoc:true}, {status:503}))
  await assert.rejects(edit('丁'), /not acknowledged/)
  assert.deepEqual(calls.map(c => c.meta.seq), [0,1,2,2,3])
  assert.deepEqual(calls.map(c => !!c.meta.statePrefix), [false,true,true,false,true])
  // The initial snapshot contains one client and a one-byte client count.
  const tailBytes = seed.length - 1
  for (const [i, base, state] of [[1,first,second], [2,second,third]]) {
    const {meta, bytes} = calls[i]
    assert.deepEqual(meta.statePrefix, {baseBytes:base.length, tailBytes, stateBytes:state.length})
    assert.ok(meta.paragraph && !meta.doc)
    assert.ok(bytes.length > 0 && bytes.length <= 16384)
    assert.ok(Buffer.concat([bytes, base.subarray(-tailBytes)]).equals(state))
  }
  assert.ok(calls[3].bytes.equals(third))
  assert.equal(calls[3].meta.doc.content[0].content[0].text, '丙乙🌱甲正文')
  assert.deepEqual(logs.map(r => r.mode), ['binary','prefix','fallback'])
  assert.deepEqual(logs.map(r => r.stateBytes), [first.length,second.length,third.length])
  assert.deepEqual(logs.map(r => r.bytes), [calls[0].wire,calls[1].wire,calls[2].wire + calls[3].wire])
})

test('empty V1 sync frames preserve a committed draft and never advance the sequence', async t => {
  const {calls, edit, sync} = await open(t, {binaryCommit:true})
  await edit('甲')
  await sync(Uint8Array.of(0,0), 1)
  await sync(Uint8Array.of(0,0), 2)
  const next = await edit('乙')
  assert.deepEqual(calls.map(c => c.meta.seq), [0,1])
  assert.ok(calls[1].meta.paragraph)
  assert.equal(calls[1].meta.statePrefix, undefined)
  assert.ok(calls[1].bytes.equals(next))
})

for (const capabilities of [{binaryCommit:true, statePrefix:1}, {binaryCommit:1, statePrefix:true}]) {
  test('prefix negotiation requires both flags to be true ' + JSON.stringify(capabilities), async t => {
    const {calls, edit} = await open(t, capabilities)
    await edit('甲')
    const next = await edit('乙')
    assert.equal(calls[1].meta.statePrefix, undefined)
    assert.ok(calls[1].bytes.equals(next))
  })
}

test('a split seed or an oversized prefix sends the complete state', async t => {
  const {calls, edit} = await open(t)
  await edit('甲')
  const split = await edit('乙', 2)
  const large = await edit('丙'.repeat(5500))
  for (const [i, state] of [[1,split], [2,large]]) {
    assert.equal(calls[i].meta.statePrefix, undefined)
    assert.ok(calls[i].bytes.equals(state))
  }
})

function appender(t, seed) {
  const client = new Y.Doc(), draft = new Y.Doc()
  t.after(() => { client.destroy(); draft.destroy() })
  client.clientID = 17
  Y.applyUpdate(client, seed)
  const text = client.getXmlFragment('default').get(0).get(0)
  return (previous, count = 1) => {
    const vector = Y.encodeStateVector(client)
    text.insert(text.length, 'x'.repeat(count))
    const next = prepareUpdate(previous, Y.encodeStateAsUpdate(client, vector), draft, true, true)
    assert.deepEqual(next.state, Y.encodeStateAsUpdate(client))
    return next
  }
}

test('prefix bounds include an exact 64 KiB tail, 16 KiB prefix and 1 MiB state', t => {
  for (const tailBytes of [65535, 65536, 1048576 - 16384]) {
    const doc = plainDoc()
    const padding = doc.content.at(-1).content[0]
    // Keep the padding length in the same V1 varint range while resizing.
    padding.text = 'x'.repeat(padding.text.length + tailBytes + 1 - initialState({doc}).length)
    const seed = initialState({doc})
    assert.equal(seed.length, tailBytes + 1)
    const append = appender(t, seed)
    const first = append(seed, 1024)
    const second = append(first.state, tailBytes + 16384 - first.state.length)
    assert.equal(second.state.length, tailBytes + 16384)
    assert.equal(!!second.statePrefix, tailBytes !== 65535)
    assert.equal(append(second.state, 1).statePrefix, undefined)
  }
})

test('a same-length change in the previous tail prevents reuse on the wire', t => {
  const seed = initialState({doc:plainDoc()})
  const append = appender(t, seed)
  const first = append(seed)
  const second = append(first.state)
  assert.ok(second.statePrefix)
  second.state[second.state.length - 100] ^= 1
  const third = append(second.state)
  assert.ok(third.paragraph)
  assert.equal(third.statePrefix, undefined)
})
