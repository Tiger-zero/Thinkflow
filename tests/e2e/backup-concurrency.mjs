// Hold only a disposable cluster's assets table to keep a real pg_dump
// inside the maintenance window until reads and queued writes overlap.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { downCompose, psqlArgs, runCompose, writeTestCompose } from './compose-helper.mjs'

const local = process.argv[2] === '--local'
const project = 'thinkflow-concurrent-' + randomUUID()
const compose = (...args) => runCompose(dir, project, args)
const psql = psqlArgs(project)
let dir, pool, browser
async function scalar(sql) {
  if (pool) return String((await pool.query({ text: sql, rowMode: 'array' })).rows[0][0])
  return compose('exec', '-T', 'postgres', ...psql, '-c', sql)
}
const locks = async where => Number(await scalar(
  'SELECT count(*) FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND ' + where))
async function waitForLock(where, min = 1) {
  const deadline = performance.now() + 15000
  do {
    if (await locks(where) >= min) return
    await delay(100)
  } while (performance.now() < deadline)
  throw new DOMException('未观测到预期锁', 'TimeoutError')
}

async function blockDump() {
  const sql = "BEGIN; SET LOCAL idle_in_transaction_session_timeout='60s'; LOCK TABLE assets IN ACCESS EXCLUSIVE MODE;"
  if (pool) {
    const client = await pool.connect()
    client.on('error', fail)
    try { await client.query(sql) }
    catch (err) { client.release(true); throw err }
    return async () => {
      try { await client.query('ROLLBACK') }
      finally { client.release() }
    }
  }
  const blocker = spawn('docker', ['exec', '-i', compose('ps', '-q', 'postgres'), ...psql], {
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  blocker.stdin.on('error', fail)
  const closed = once(blocker, 'close').catch(fail)
  blocker.stdin.write(sql + '\n')
  return async () => {
    blocker.stdin.end('ROLLBACK;\n')
    assert.equal((await closed)?.[0], 0)
  }
}

const doc = text => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
const text = page => page.doc.content[0].content[0].text
const paragraph = page => page.locator('.tiptap[contenteditable=true] > p').first()
const saved = page => page.locator('.live-bar[data-saved=true]').waitFor()
async function insert(page, key, value) {
  await paragraph(page).click()
  await page.keyboard.press(key)
  await page.keyboard.insertText(value)
}

async function openPeers(origin, cookie, api) {
  const executablePath = process.env.CHROMIUM_PATH || '/usr/bin/chromium'
  if (!process.env.CHROMIUM_PATH && !existsSync(executablePath)) {
    console.log('SKIP 未提供 Chromium，未执行双端协作叠加场景')
    return
  }
  const { chromium } = await import('playwright-core')
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  const { id } = await api('pages', 'POST', { title: '并发协作', doc: doc('协作') })
  const path = 'pages/' + id
  const { token } = await api(path + '/share', 'PUT', { mode: 'write' })
  const peers = await Promise.all([0, 1].map(() => browser.newPage({ baseURL: origin, serviceWorkers: 'block' })))
  const [owner, guest] = peers
  const sockets = [0, 0]
  peers.forEach((page, i) => {
    page.setDefaultTimeout(10000)
    page.on('websocket', ws => { if (new URL(ws.url()).pathname === '/api/live/socket') sockets[i]++ })
  })
  const [name, value] = cookie.split('=')
  await owner.context().addCookies([{ url: origin, name, value }])
  await Promise.all([owner.goto('/p/' + id), guest.goto('/share#' + token)])
  await Promise.all(peers.map(page => page.locator('.live-bar').getByText('2 人在线').waitFor()))
  assert.match(id, /^[a-f0-9-]{36}$/)
  const seq = async () => Number(await scalar("SELECT seq FROM live_documents WHERE page_id='" + id + "'"))
  async function converge(expected) {
    await Promise.all(peers.map(async page => {
      await paragraph(page).filter({ hasText: expected }).waitFor()
      await saved(page)
      assert.equal(await paragraph(page).textContent(), expected)
    }))
    const visible = performance.now()
    assert.equal(text(await api(path)), expected)
    return visible
  }
  await insert(guest, 'End', '前')
  await converge('协作前')
  const before = await seq()
  assert.ok(before >= 1 && sockets.every(n => n > 0))
  let started
  return {
    async edit() {
      // Opposite ends give deterministic content in either Yjs commit order.
      started = performance.now()
      await Promise.all([insert(owner, 'End', '甲'), insert(guest, 'Home', '乙')])
      await Promise.all(peers.map(page => page.locator('.live-bar[data-saved=false]').waitFor()))
    },
    async checkPending() {
      assert.equal(await paragraph(owner).textContent(), '协作前甲')
      assert.equal(await paragraph(guest).textContent(), '乙协作前')
      assert.equal(await seq(), before)
    },
    async checkCommitted() {
      const liveMs = await converge('乙协作前甲') - started
      assert.equal(await seq(), before + 2)
      await insert(guest, 'End', '后')
      await converge('乙协作前甲后')
      assert.equal(await seq(), before + 3)
      return { liveMs, reconnects: sockets[0] + sockets[1] - 2 }
    },
  }
}

const writes = []
let readMs, healthMs, liveStats, failedRequests = 0
let stage = 'setup', failure, profile
// Never print raw URLs, Playwright errors, assertions or database diagnostics.
function fail(error) {
  failure ??= { stage, timeout: error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT' }
  process.exitCode = 1
}
try {
  if (local) assert.equal(process.env.THINKFLOW_PROFILE_DISPOSABLE, '1', '本地演练需要显式指定可丢弃实例')
  dir = await mkdtemp(join(tmpdir(), project + '-'))
  let origin, user
  if (local) {
    const { E2E_ORIGIN, E2E_USER: username, E2E_PASSWORD: password, DATABASE_URL } = process.env
    assert(E2E_ORIGIN && username && password && DATABASE_URL)
    origin = new URL(E2E_ORIGIN).origin
    const db = new URL(DATABASE_URL)
    assert(['postgres:', 'postgresql:'].includes(db.protocol) && db.searchParams.getAll('host').length <= 1)
    const host = db.searchParams.get('host') || db.hostname
    const loopback = ['127.0.0.1', 'localhost', '[::1]']
    assert(loopback.includes(new URL(origin).hostname) && (host.startsWith('/') || loopback.includes(host)),
      '本地演练仅适用于回环地址和隔离数据库')
    const { Pool } = await import('pg')
    pool = new Pool({ connectionString: DATABASE_URL })
    pool.on('error', fail)
    user = { username, password }
  } else {
    await writeTestCompose(dir, project)
    compose('up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '180')
    origin = 'http://' + compose('port', 'app', '8080')
    user = { username: 'writer', password: randomUUID() }
    runCompose(dir, project, ['exec', '-T', 'app', 'thinkflow', 'init', user.username], user.password + '\n')
  }
  let cookie = ''
  async function api(path, method = 'GET', data, timeout = 60000) {
    const headers = { cookie }
    let body = data
    if (data && !(data instanceof FormData)) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(data)
    }
    if (path === 'backups') headers['X-Thinkflow-Profile'] = '1'
    const response = await fetch(origin + '/api/' + path, {
      method, body, headers, signal: AbortSignal.timeout(timeout),
    })
    assert.ok(response.ok, method + ' HTTP ' + response.status)
    if (path === 'login') cookie = response.headers.getSetCookie()[0].split(';')[0]
    return response.json()
  }
  stage = 'preflight'
  await api('login', 'POST', user)
  const initial = (await api('pages')).length
  if (local) {
    assert.ok((await api('me')).instanceId === await scalar('SELECT instance_id FROM backup_settings'), '应用与测试库不匹配')
    assert.equal(await scalar('SELECT (SELECT count(*) FROM pages) + (SELECT count(*) FROM assets)'), '0',
      '本地演练需要无页面和附件的测试库')
  }
  // Fixed 1 MiB fixture, 16 distinct hashes in 14 child directories.
  stage = 'fixtures'
  for (let i = 0; i < 16; i++) {
    const form = new FormData()
    form.append('file', new Blob([Buffer.alloc(65536, i)]), 'backup.bin')
    await api('assets', 'POST', form)
  }
  stage = 'peers'
  const live = await openPeers(origin, cookie, api)
  const { id, instanceId } = await api('pages', 'POST', { title: '并发读取', doc: doc('备份前') })
  const path = 'pages/' + id
  const table = "locktype='relation' AND relation='assets'::regclass"
  const waiting = "locktype='advisory' AND objid=792614 AND mode='ShareLock' AND NOT granted"
  stage = 'lock'
  const release = await blockDump()
  const requests = []
  let results, overlap = false
  // Observe early HTTP failures immediately so we can always release the lock.
  function enqueue(...args) {
    const start = performance.now()
    const write = args[0] !== 'backups'
    requests.push(api(...args).then(value => {
      if (write) writes.push(performance.now() - start)
      return value
    }).catch(err => { failedRequests++; fail(err) }))
  }
  try {
    await waitForLock(table + " AND mode='AccessExclusiveLock' AND granted")
    stage = 'backup'
    enqueue('backups', 'POST')
    await waitForLock(table + " AND mode='AccessShareLock' AND NOT granted")
    if (live) {
      await live.edit()
      await waitForLock(waiting)
    }
    stage = 'queue'
    enqueue(path + '/content', 'PUT', {
      baseVersion: 1, baseInstanceId: instanceId, key: randomUUID(), doc: doc('备份后'),
    })
    for (let i = 1; i <= 16; i++) enqueue('pages', 'POST', { title: '排队写入 ' + i })
    await waitForLock(waiting, 8)
    stage = 'read'
    const start = performance.now()
    const [page, health] = await Promise.all([
      api(path, 'GET', undefined, 5000).then(p => { readMs = performance.now() - start; return p }),
      api('health', 'GET', undefined, 5000).then(h => { healthMs = performance.now() - start; return h }),
    ])
    assert.ok(readMs <= 5000 && healthMs <= 5000)
    assert.equal(page.version, 1)
    assert.equal(text(page), '备份前')
    assert.equal(health.status, 'ok')
    assert.equal(await locks(waiting), 8)
    assert.equal(writes.length, 0)
    await live?.checkPending()
    overlap = true
  } finally {
    await release()
    if (overlap) stage = 'commit'
    const committed = overlap && live?.checkCommitted().catch(fail)
    results = await Promise.all(requests)
    liveStats = await committed
  }
  if (failure) throw failure
  stage = 'verify'
  const [backup, saved, ...created] = results
  const verified = await api('backups/' + backup.id + '/verify', 'POST')
  assert.equal(verified.assets, 16)
  assert.equal(backup.profile?.assetBytes, 1048576)
  assert.equal(backup.profile.dirSyncs, 17)
  assert.equal(saved.version, 2)
  const current = await api(path)
  assert.equal(current.version, 2)
  assert.equal(text(current), '备份后')
  assert.equal(text(await api(path + '/history/1')), '备份前')
  const pages = await api('pages')
  assert.equal(pages.length, initial + (live ? 18 : 17))
  assert.equal(new Set(created.map(page => page.id)).size, 16)
  created.forEach((page, i) => assert.equal(pages.find(p => p.id === page.id)?.title, '排队写入 ' + (i + 1)))
  assert.equal(writes.length, 17)
  if (live) assert.equal(liveStats.reconnects, 0)
  profile = backup.profile
} catch (error) {
  fail(error)
} finally {
  stage = 'cleanup'
  try { await browser?.close() } catch (error) { fail(error) }
  try {
    if (local) await pool?.end()
    else if (dir) downCompose(dir, project)
  } catch (error) { fail(error) }
  try { if (dir) await rm(dir, { recursive: true, force: true }) } catch (error) { fail(error) }
}
console.log('C01', JSON.stringify({ ...(failure ?? profile), failed:!!failure, failedRequests, readMs, healthMs,
  completedWrites:writes.length, maxWriteMs:writes.length ? Math.max(...writes) : null, ...liveStats }))
if (!failure) console.log('PASS 备份持锁期间读取和健康检查通过，解锁后校验备份及排队写入')
