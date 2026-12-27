import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { HocuspocusProvider } from '@hocuspocus/provider'
import * as Y from 'yjs'

const ticket = () => randomBytes(32).toString('base64url')
const done = c => c.synced && !c.hasUnsyncedChanges
const text = c => c.document.getXmlFragment('default').get(0).get(0)

async function until(condition) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return
    await delay(30)
  }
  assert.fail('Timed out waiting for sync')
}

// Keep the real WebSocket server and Yjs clients. Only the Go endpoint is simulated.
async function editors(t, count, handle) {
  const room = randomUUID() + ':' + randomUUID()
  const secret = ticket()
  const app = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    assert.equal(request.headers.authorization,'Bearer ' + secret)
    assert.equal(request.headers['x-thinkflow-profile'], undefined)
    const body = Buffer.concat(chunks)
    const binary = request.headers['content-type'] === 'application/vnd.thinkflow.commit'
    if (!binary) assert.equal(request.headers['content-type'], 'application/json')
    const gzip = request.headers['content-encoding'] === 'gzip'
    const raw = gzip ? gunzipSync(body) : body
    const offset = binary ? 4 + raw.readUInt32BE() : 0
    const req = JSON.parse(binary ? raw.subarray(4, offset) : raw)
    assert.equal(req.room, room)
    handle(req, response, binary ? raw.subarray(offset) : null, gzip)
  })
  app.listen(0, '127.0.0.1')
  await once(app,'listening')
  process.env.APP_URL = 'http://127.0.0.1:' + app.address().port
  process.env.BIND_HOST = '127.0.0.1'
  process.env.COLLAB_SECRET = secret
  delete process.env.THINKFLOW_LIVE_PROFILE
  // The module captures the app URL and secret at import time.
  const { server } = await import(`./server.mjs?test=${randomUUID()}`)
  server.configuration.port = 0
  await server.listen()
  const clients = []
  t.after(async () => {
    for (const client of clients) {
      client.destroy()
      client.document.destroy()
    }
    await server.destroy()
    app.close()
  })
  for (let i = 0; i < count; i++) {
    const client = new HocuspocusProvider({
      url: 'ws://127.0.0.1:' + server.address.port, name: room,
      token: ticket, delay: 200, minDelay: 200, maxDelay: 500,
    })
    clients.push(client)
  }
  return clients
}

// Simulate a reply lost *after* PostgreSQL committed. All tabs must resync
// from the database. Replaying the author's edit must not duplicate text.
test('ambiguous commit reloads every peer and replays once', { timeout: 15000 }, async t => {
  let seq = 0, joins = 0, state = '', compressed = 0
  let rejectCommit
  let doc = { type: 'doc', content: [
    { type: 'paragraph', attrs: { id: randomUUID() }, content: [{ type:'text', text:'起点' }] },
  ] }
  const clients = await editors(t, 2, (req, response, bytes, gzip) => {
    if (gzip) compressed++
    assert.equal(bytes, null)
    if (req.action === 'join') {
      assert.equal(req.stateOnly, true)
      joins++
    }
    if (req.action === 'commit') {
      assert.equal(req.seq,seq)
      if (req.doc.content[0].content[0].text.startsWith('拒绝')) {
        rejectCommit = () => response.writeHead(422).end()
        return
      }
      seq++
      doc = req.doc
      state = req.state
      if (seq === 1) return response.writeHead(503).end()
    }
    response.end(JSON.stringify({ seq, version: 1, doc: state ? undefined : doc, state, gzip: true, permit: ticket() }))
  })
  const [a, b] = clients
  await until(() => clients.every(done))
  text(a).insert(0,'甲')
  await until(() => joins >= 4 && clients.every(done) && text(b).toString() === '甲起点')
  assert.equal(seq,1)
  text(b).insert(0,'乙')
  await until(() => clients.every(done) && text(a).toString() === '乙甲起点')
  assert.equal(seq,2)
  assert.equal(doc.content[0].content[0].text,'乙甲起点')
  assert.equal(compressed,0)
  const long = '正文'.repeat(25000)
  text(a).insert(0,long)
  await until(() => clients.every(done) && text(b).toString() === long + '乙甲起点')
  assert.equal(compressed,1)
  assert.equal(doc.content[0].content[0].text,long + '乙甲起点')

  // Hold Go's reply while another peer edits. The rejected update must
  // never be visible or become the base for the next queued commit.
  b.on('stateless', ({payload}) => {
    if (JSON.parse(payload).reason === 'invalid') b.disconnect()
  })
  text(b).insert(0,'拒绝')
  await until(() => rejectCommit)
  assert.equal(text(a).toString(), long + '乙甲起点')
  text(a).insert(0,'通过')
  rejectCommit()
  await until(() => done(a) && seq === 4)
  assert.equal(doc.content[0].content[0].text, '通过' + long + '乙甲起点')
  assert.equal(text(a).toString(), doc.content[0].content[0].text)
})

test('lost prefix receipt reloads the committed state on all three sockets without early broadcast',
  { timeout: 15000 }, async t => {
    const doc = { type:'doc', content:Array.from({length:256}, () => ({
      type:'paragraph', attrs:{id:randomUUID()}, content:[{type:'text', text:'起点'}],
    })) }
    doc.content.at(-1).content[0].text = 'x'.repeat(50000)
    let state, seq = 0, joins = 0, dropReceipt
    const clients = await editors(t, 3, (req, response, bytes) => {
      if (req.action === 'join') {
        assert.equal(req.stateOnly, true)
        joins++
      }
      if (req.action === 'commit') {
        assert.equal(req.seq, seq)
        assert.ok(bytes)
        if (seq === 1) {
          assert.deepEqual(req.paragraph, {index:0, id:doc.content[0].attrs.id, text:'乙甲起点'})
          const {tailBytes, baseBytes, stateBytes} = req.statePrefix
          assert.equal(baseBytes, state.length)
          state = Buffer.concat([bytes, state.subarray(-tailBytes)])
          assert.equal(state.length, stateBytes)
          seq++
          // The state and sequence are durable. Drop the HTTP reply, never
          // acknowledge the old socket or retry the same edit as a full commit.
          dropReceipt = () => response.destroy()
          return
        }
        assert.equal(req.statePrefix, undefined)
        state = bytes
        seq++
      }
      response.end(JSON.stringify({seq, version:1, permit:ticket(), binaryCommit:true, statePrefix:true,
        doc:state ? undefined : doc, state:state?.toString('base64')}))
    })
    const [a, b, c] = clients
    const synced = value => clients.every(client => done(client) && text(client).toString() === value)
    await until(() => synced('起点'))
    text(a).insert(0, '甲')
    await until(() => synced('甲起点'))

    const atClose = new Map()
    for (const client of clients) client.on('close', () => {
      if (!atClose.has(client)) atClose.set(client, text(client).toString())
    })
    text(b).insert(0, '乙')
    await until(() => dropReceipt)
    assert.ok(b.hasUnsyncedChanges)
    assert.equal(text(a).toString(), '甲起点')
    assert.equal(text(c).toString(), '甲起点')
    assert.ok(state.equals(Y.encodeStateAsUpdate(b.document)))
    dropReceipt()
    await until(() => joins >= 6 && synced('乙甲起点'))
    assert.deepEqual(clients.map(client => atClose.get(client)), ['甲起点', '乙甲起点', '甲起点'])
    assert.equal(seq, 2)
    for (const client of clients) assert.ok(state.equals(Y.encodeStateAsUpdate(client.document)))

    text(c).insert(0, '丙')
    await until(() => synced('丙乙甲起点'))
    assert.equal(seq, 3)
    assert.ok(state.equals(Y.encodeStateAsUpdate(c.document)))
  })
