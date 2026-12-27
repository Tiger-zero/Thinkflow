// Opt-in, disposable instance only. See docs/live-profiling.md.
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { Client } from 'pg'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password,
  THINKFLOW_PROFILE_DATABASE_URL: connectionString } = process.env
const keys = Number(process.env.THINKFLOW_PROFILE_KEYS ?? 12)
const count = 5000, offset = count / 2, seed = '云端笔记与长文编辑器', chars = '甲乙丙'
const saved = page => page.locator('.live-bar[data-saved=true]').waitFor()
const online = group => Promise.all(group.map(page =>
  page.locator('.live-bar').getByText(group.length + ' 人在线').waitFor()))
async function json(request) {
  const response = await request
  assert(response.ok(), 'HTTP ' + response.status())
  return response.json()
}

// Only retain counts, timings and a rejection flag. Stateless version
// notifications without a user are broadcasts after a successful checkpoint.
function sockets() {
  window.checkpoints = []
  window.updates = 0
  window.WebSocket = class extends WebSocket {
    send(data) {
      const p = window.probe
      // The room is two UUIDs and a colon (one-byte length prefix). Inspect
      // only the Sync/Update header, never the room, token or Yjs payload.
      if (!p?.start.length || !(data instanceof Uint8Array) || data[0] >= 128 ||
          data[1 + data[0]] !== 0 || data[2 + data[0]] !== 2) return super.send(data)
      const bytes = this.bufferedAmount
      const at = performance.timeOrigin + performance.now()
      super.send(data)
      // Hocuspocus drains all pending local updates into one frame.
      if (p.sent.length >= p.local.length) p.unmatched = true
      const frame = p.outgoing.push({at, bytes})
      while (p.sent.length < p.local.length) p.sent.push(frame)
    }
    constructor(...args) {
      super(...args)
      window.socket = this
      this.addEventListener('message', event => {
        const data = new Uint8Array(event.data)
        let i = 0
        function uint() {
          let n = 0, mul = 1
          do {
            n += (data[i] & 127) * mul
            mul *= 128
          } while (data[i++] > 127)
          return n
        }
        const roomLength = uint()
        i += roomLength
        const type = uint()
        // Order checkpoint notices against inbound Yjs updates and successful
        // SyncStatus messages on this socket, independent of other tabs' UI.
        const update = type === 0 && uint() === 2
        if (update) window.updates++
        if (update || (type === 8 && uint() === 1))
          window.lastCommit = performance.timeOrigin + performance.now()
        window.incoming = update && window.probe ? window.probe.incoming.push(window.lastCommit) : null
        if (type !== 5) return
        const length = uint()
        const message = JSON.parse(new TextDecoder().decode(data.subarray(i, i + length)))
        if (message.reason === 'invalid') window.rejected = true
        if (Number.isSafeInteger(message.version) && !message.user)
          window.checkpoints.push(performance.timeOrigin + performance.now())
      })
    }
  }
}

// Chromium supplies the same clock reference across these three contexts.
// A single DOM mutation may reveal several buffered keystrokes at once.
function observe(host, {offset, seed, chars, writer}) {
  const now = () => performance.timeOrigin + performance.now()
  const bar = document.querySelector('.live-bar')
  const probe = window.probe = {start:[], visible:[[],[],[]], ack:0, invalid:false,
    local:[], sent:[], outgoing:[], incoming:[], received:[[],[],[]], unmatched:false}
  const {state} = host.editor.view
  const {doc} = state.plugins.find(p => p.key.startsWith('y-sync$')).getState(state).binding
  // This listener runs after the provider has synchronously applied the frame.
  window.socket.addEventListener('message', () => { window.incoming = null })
  window.socket.addEventListener('close', () => { probe.unmatched = true })
  let projected
  doc.on('update', (_bytes, _origin, _doc, tx) => {
    if (tx.local) {
      if (!probe.start.length) return
      probe.local.push(now())
      if (probe.local.length !== probe.start.length) probe.unmatched = true
      return
    }
    // An echo with no Yjs change must not stamp a later DOM mutation. The
    // synchronous PM projection queues its observer before this microtask.
    projected = window.incoming
    queueMicrotask(() => { projected = null })
  })
  host.addEventListener('beforeinput', event => {
    probe.start.push(now())
    if (event.data !== chars[writer]) probe.invalid = true
  }, true)
  new MutationObserver(() => {
    if (bar.dataset.saved === 'true') probe.ack = now()
  }).observe(bar, {attributes:true, attributeFilter:['data-saved']})
  new MutationObserver(() => {
    const at = now()
    probe.visible.forEach((times, i) => {
      const text = host.children[offset + i]?.textContent ?? ''
      const n = text.length - seed.length
      if (n < times.length || text !== seed + chars[i].repeat(n)) probe.invalid = true
      while (times.length < n) {
        if (i !== writer) probe.received[i].push(projected ?? null)
        times.push(at)
      }
    })
  }).observe(host, {subtree:true, childList:true, characterData:true})
}

function stages(probes, writer, index) {
  const p = probes[writer], start = p.start[index]
  const sendFrame = !p.unmatched && p.sent.length === p.start.length ? p.sent[index] : null
  const sent = sendFrame && p.outgoing[sendFrame-1]
  const peers = probes.filter((_,i) => i !== writer)
  const receiveFrames = peers.map(peer => peer.received[writer][index])
  return {
    local:sent ? p.local[index] - start : null,
    send:sent ? sent.at - start : null,
    sendFrame, bufferedBytes:sent?.bytes ?? null, receiveFrames,
    apply:peers.map((peer,i) => receiveFrames[i]
      ? peer.visible[writer][index] - peer.incoming[receiveFrames[i]-1] : null),
  }
}

let stage = 'setup'
let db, browser, result, failure
// Playwright and database errors may contain URLs, link fragments or document data.
function fail(error) {
  failure ??= {stage, failed:1, timeout:error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT'}
  process.exitCode = 1
}
try {
  assert(process.env.THINKFLOW_PROFILE_DISPOSABLE === '1' && baseURL && username && password)
  assert(Number.isSafeInteger(keys) && keys >= 2 && keys <= 500)
  if (connectionString) {
    db = new Client({connectionString})
    db.on('error', fail)
    await db.connect()
  }
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH})
  const pages = await Promise.all(Array.from(chars, () => browser.newPage({
    baseURL, viewport:{width:1440,height:950}, serviceWorkers:'block', locale:'zh-CN',
  })))
  const [owner, guest, peer] = pages
  await json(owner.request.post('/api/login', {data:{username,password}}))
  const content = Array.from({length:count}, () => ({type:'paragraph',content:[{type:'text',text:seed}]}))
  const {id} = await json(owner.request.post('/api/pages', {data:{title:'三端计时',doc:{type:'doc',content}}}))
  const path = '/api/pages/' + id
  const {token} = await json(owner.request.put(path + '/share', {data:{mode:'write'}}))
  const editor = page => page.locator('.tiptap[contenteditable=true]').first()
  for (const [writer, page] of pages.entries()) {
    stage = 'navigation' + writer
    await page.addInitScript(sockets)
    await page.goto(writer ? '/share#' + token : '/p/' + id)
    stage = 'bootstrap' + writer
    await saved(page)
    stage = 'selection' + writer
    await editor(page).evaluate(observe,{offset, seed, chars, writer})
    const block = editor(page).locator(':scope > p').nth(offset + writer)
    assert(await block.textContent() === seed)
    await block.click()
    await page.keyboard.press('End')
  }
  stage = 'roster'
  await online(pages)
  stage = 'setup'
  const metrics = {keys, database:[]}
  if (db) {
    // Since 018 the view reconstructs complete values. Measuring the size
    // of those expressions would report a materialized copy, not storage.
    const {rows:[source]} = await db.query(`
      SELECT storage IS NOT NULL AS migrated, has_table_privilege(storage,'SELECT') AS readable
      FROM (SELECT to_regclass('public.live_storage') AS storage) AS tables`)
    metrics.databaseSource = !source.migrated ? 'legacy' : source.readable ? 'storage' : 'view'
  }
  let previous
  async function mark() {
    if (!db) return
    const storage = metrics.databaseSource === 'storage'
    const view = metrics.databaseSource === 'view'
    // WAL is cluster-wide, never attribute it to an individual query.
    const {rows:[row]} = await db.query(`
      WITH mark AS MATERIALIZED (SELECT pg_current_wal_insert_lsn() AS pos)
      SELECT pos, seq::int, CASE WHEN $3 THEN pending IS NULL END AS archived,
        ${storage ? 'COALESCE(octet_length(state_prefix)+tail_bytes,octet_length(state))' : 'octet_length(state)'} AS "stateBytes",
        ${view ? 'NULL' : 'pg_column_size(state)'} AS "stateStoredBytes",
        ${view ? 'NULL' : 'pg_column_size(pending)'} AS "pendingBytes",
        ${storage ? 'pg_column_size(state_prefix)' : 'NULL'} AS "prefixBytes",
        ${storage ? 'pg_column_size(edits)' : 'NULL'} AS "editsBytes",
        pg_wal_lsn_diff(pos,$2::pg_lsn)::float8 AS "clusterWalBytes"
      FROM public.${storage ? 'live_storage' : 'live_documents'}, mark WHERE page_id=$1`, [id, previous, stage === 'stop'])
    const {pos, archived, ...values} = row
    previous = pos
    const prior = metrics.database.at(-1)
    if (stage === 'stop' || stage === 'rejoin') assert.equal(values.seq, prior.seq)
    if (stage === 'stop') assert.equal(archived, true)
    metrics.database.push({stage, ...values})
  }
  const lengths = [0,0,0]
  async function type(writers) {
    await Promise.all(writers.map(i => pages[i].keyboard.insertText(chars[i])))
    for (const i of writers) lengths[i]++
  }
  async function settle(group = pages) {
    return Promise.all(group.map(async (page, i) => {
      await page.waitForFunction(({lengths,i}) => {
        const p = window.probe
        return p.invalid || (p.visible.every((a,j) => a.length >= lengths[j]) &&
          (!lengths[i] || p.ack >= p.start.at(-1)))
      }, {lengths,i})
      await saved(page)
      const result = await page.evaluate(() => window.probe)
      assert(!result.invalid && result.start.length === lengths[i])
      assert.deepEqual(result.visible.map(a => a.length), lengths)
      return result
    }))
  }
  function sample(probes, writer, index) {
    const start = probes[writer].start[index]
    const peers = probes.filter((_, i) => i !== writer).map(p => p.visible[writer][index] - start)
    assert(peers.length === 2 && peers.every(ms => ms >= 0))
    return {writer, peers, both:Math.max(...peers)}
  }
  await mark()
  stage = 'first'
  await type([0])
  const first = await settle()
  metrics.first = sample(first, 0, 0)
  await mark()

  stage = 'burst'
  const begin = lengths.slice()
  for (let k = 0; k < keys; k++) {
    if (k) await sleep(30)
    await type([0,1,2])
  }
  const burst = await settle()
  metrics.burst = begin.flatMap((n,i) => Array.from({length:keys}, (_,k) => ({
    ...sample(burst,i,n+k), ...stages(burst,i,n+k),
    gap:k ? burst[i].start[n+k] - burst[i].start[n+k-1] : null,
  })))
  if (metrics.burst.some(row => row.send === null || row.apply.includes(null))) {
    const zero = Math.min(...burst.map((p,i) => p.start[begin[i]]))
    const relative = t => t - zero
    metrics.timeline = burst.map(p => ({
      input:p.start.map(relative), local:p.local.map(relative), sent:p.outgoing.map(f => relative(f.at)),
      received:p.incoming.map(relative), visible:p.visible.map(a => a.map(relative)),
    }))
  }
  const times = metrics.burst.map(row => row.both).sort((a,b) => a-b)
  metrics.burstP95 = times[Math.ceil(times.length * 0.95)-1]
  await mark()

  stage = 'stop'
  metrics.stop = burst.map((p,i) => ({...sample(burst,i,lengths[i]-1), ack:p.ack-p.start.at(-1)}))
  const last = Math.max(...burst.map(p => p.start.at(-1)))
  const commit = await owner.evaluate(() => window.lastCommit)
  assert(commit >= last)
  await owner.waitForFunction(commit => window.checkpoints.some(t => t >= commit), commit)
  metrics.archive = await owner.evaluate(({commit,last}) => window.checkpoints.find(t => t >= commit)-last,{commit,last})
  await mark()

  stage = 'resume'
  await type([1])
  metrics.resume = sample(await settle(), 1, lengths[1]-1)
  await mark()

  stage = 'reconnect'
  await peer.context().setOffline(true)
  await peer.evaluate(() => window.socket.close())
  await online([owner,guest])
  await type([0,1])
  await settle([owner,guest])
  const restore = await peer.evaluate(() => performance.timeOrigin + performance.now())
  await peer.context().setOffline(false)
  const recovered = await settle()
  await online(pages)
  metrics.reconnect = Math.max(...recovered[2].visible.slice(0,2).map(a => a.at(-1))) - restore
  assert(metrics.reconnect >= 0)
  await mark()

  stage = 'rejection'
  const updates = () => Promise.all([owner,guest].map(page => page.evaluate(() => window.updates)))
  const before = await updates()
  assert(before.every(n => n > 0))
  // One real guest transaction with an unsupported paragraph attribute. It
  // reaches Go's guest allowlist; neither receiver should see even a frame.
  await editor(peer).evaluate((host, index) => {
    const {state} = host.editor.view
    const {type} = state.plugins.find(p => p.key.startsWith('y-sync$')).getState(state).binding
    type.doc.transact(() => {
      const block = type.get(index)
      block.setAttribute('unsupported', true)
      block.get(0).insert(0, '拒')
    })
  }, offset + 2)
  stage = 'invalid'
  await peer.waitForFunction(() => window.rejected)
  const rejoin = peer.getByRole('button', {name:'下载文本并重新加入'})
  stage = 'rejoin'
  await rejoin.waitFor()
  await online([owner,guest])
  await settle([owner,guest])
  await rejoin.click()
  await online(pages)
  assert.deepEqual(await updates(), before)
  assert(await editor(peer).locator(':scope > p').nth(offset+2).textContent() === seed + chars[2].repeat(lengths[2]))
  await mark()

  stage = 'revocation'
  assert((await owner.request.delete(path + '/share')).ok())
  for (const page of [guest,peer]) {
    await page.locator('.tiptap').waitFor({state:'detached'})
    const join = await page.request.post('/api/share/live',{headers:{Authorization:'Bearer ' + token}})
    assert.equal(join.status(),404)
  }
  const {doc} = await json(owner.request.get(path))
  assert.equal(doc.content.length, count)
  for (const [i,n] of lengths.entries())
    assert(doc.content[offset+i].content.map(part => part.text).join('') === seed + chars[i].repeat(n))
  result = {...metrics, rejected:true, revoked:true}
} catch (error) {
  fail(error)
} finally {
  stage = 'cleanup'
  try { await browser?.close() } catch (error) { fail(error) }
  try { await db?.end() } catch (error) { fail(error) }
}
if (failure) console.error(JSON.stringify(failure))
else console.log(JSON.stringify(result, (_,v) => typeof v === 'number' ? Math.round(v*1000)/1000 : v))
