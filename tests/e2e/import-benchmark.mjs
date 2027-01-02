// Run only with disposable loopback instances and the 50,000-character manual.
// Recycles all created pages. Attachments remain in the disposable store.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { unzipSync } from 'fflate'
import { chromium } from 'playwright-core'

const { E2E_BASELINE_ORIGIN, E2E_ORIGIN, E2E_USER: username, E2E_PASSWORD: password } = process.env
const baselineOnly = process.argv.includes('--baseline-only')
const rounds = Number(process.env.E2E_ROUNDS || 5)
assert(username && password && process.argv[2]?.endsWith('.zip'), '需提供隔离测试账号和示例手册 ZIP 路径')
assert(Number.isSafeInteger(rounds) && rounds >= (baselineOnly ? 1 : 5))
const targets = [{ name: 'baseline', baseURL: E2E_BASELINE_ORIGIN }]
if (!baselineOnly) targets.push({ name: 'go', baseURL: E2E_ORIGIN })
for (const { baseURL } of targets) {
  const url = new URL(baseURL)
  assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && baseURL === url.origin, '仅支持回环地址')
}
assert.notEqual(E2E_BASELINE_ORIGIN, E2E_ORIGIN)
const file = resolve(process.argv[2]), zip = await readFile(file)
const files = unzipSync(zip)
const json = path => JSON.parse(Buffer.from(files[path]).toString())
const manual = json('document.json'), manifest = json('manifest.json')
const attachments = doc => doc.content.filter(n => n.type === 'attachment')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const images = doc => doc.content.filter(n => n.type === 'image')
const text = doc => doc.text ?? (doc.content || []).map(text).join('')
const source = text(manual)
const characters = source.match(/\p{Script=Han}/gu).length
const hashes = images(manual).map(n => manifest.assets.find(a => a.id === n.attrs.assetId).sha256)
assert.equal(characters, 50000)
assert.equal(new Set(hashes).size, 30)
assert.equal(hash(files['document.json']), manifest.documentSha256)
for (const entry of manifest.assets) assert.equal(hash(files[entry.path]), entry.sha256)

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] })
const pathOf = request => new URL(request.url()).pathname
const button = (page, name) => page.getByRole('button', { name, exact: true })
async function body(response, status = 200) {
  assert.equal(response.status(), status, pathOf(response) + ' HTTP ' + response.status())
  return response.json()
}

async function open(target) {
  const context = await browser.newContext({ baseURL: target.baseURL, locale: 'zh-CN' })
  const page = await context.newPage()
  const api = context.request
  await body(await api.post('/api/login', { data: { username, password }, maxRedirects: 0 }))
  const seed = await body(await api.post('/api/pages', { data: { title: '导入验收-' + randomUUID() } }), 201)
  Object.assign(target, { page, api, cdp: await context.newCDPSession(page), ids: [seed.id], samples: [] })
  await page.goto('/p/' + seed.id)
  await page.locator('.tiptap[contenteditable=true]').waitFor()
}

// Start at the DOM event, excluding Playwright's locator and input setup.
// Stop when the preview or the replacement editable document is mounted.
async function clock(locator, preview = false) {
  await locator.evaluate((el, preview) => {
    const selector = preview ? '.exchange-preview input' : '.ws-document[aria-busy=false] .tiptap[contenteditable=true] h2'
    const previous = document.querySelector(selector), path = location.pathname
    window.benchmarkMs = null
    el.addEventListener(preview ? 'change' : 'click', () => {
      const start = performance.now()
      window.benchmarkStart = start
      performance.clearResourceTimings()
      const observer = new MutationObserver(() => {
        const next = document.querySelector(selector)
        if (!next || next === previous || (!preview && path === location.pathname)) return
        observer.disconnect()
        window.benchmarkMs = performance.now() - start
      })
      observer.observe(document.body, { attributes: true, childList: true, subtree: true })
    }, { capture: true, once: true })
  }, preview)
}
async function elapsed(page) {
  const duration = await page.waitForFunction(() => window.benchmarkMs, null, { timeout: 15000 })
  return +(await duration.jsonValue()).toFixed(2)
}

// One GC before each operation. These are sampled V8 peaks over the starting
// values, not total Chromium memory. Include preview in the import window.
async function sample(cdp, action) {
  await cdp.send('HeapProfiler.collectGarbage')
  const memory = () => cdp.send('Runtime.getHeapUsage')
  const before = await memory()
  let heap = 0, backing = 0, done = false
  const poll = (async () => {
    while (!done) {
      await delay(5)
      const m = await memory()
      heap = Math.max(heap, m.usedSize - before.usedSize)
      backing = Math.max(backing, m.backingStorageSize - before.backingStorageSize)
    }
  })()
  let result
  try { result = await action() }
  finally { done = true; await poll }
  return { ...result, heapGrowthKiB: Math.round(heap / 1024), backingGrowthKiB: Math.round(backing / 1024) }
}

async function submit(target, action, path) {
  const { page } = target
  await clock(action)
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && pathOf(r) === path),
    action.click(),
  ])
  const { id } = await body(response, 201)
  target.ids.push(id)
  const ms = await elapsed(page)
  assert.equal(new URL(page.url()).pathname, '/p/' + id)
  return { ms, request: response.request() }
}

async function snapshot(target) {
  const id = target.ids.at(-1)
  const result = await body(await target.api.get('/api/pages/' + id))
  assert.equal(result.version, 1)
  assert.equal(result.id, id)
  return result
}

async function importZip(target) {
  const { page, cdp, name } = target
  await page.bringToFront()
  await button(page, '更多操作').click()
  await button(page, '导入与导出').click()
  const picker = page.getByLabel('选择导入文件')
  await clock(picker, true)
  const posts = []
  const record = req => { if (req.method() === 'POST' && /^\/api\/(assets|pages|pages\/import)$/.test(pathOf(req))) posts.push(req) }
  const path = name === 'go' ? '/api/pages/import' : '/api/pages'
  page.on('request', record)
  let result
  try {
    result = await sample(cdp, async () => {
      await picker.setInputFiles(file)
      const previewMs = await elapsed(page)
      assert.equal(posts.length, 0, '预览不能上传文件')
      assert.equal(await page.getByLabel('新文档标题').inputValue(), manifest.title)
      const { ms } = await submit(target, button(page, '确认导入'), path)
      return { previewMs, confirmMs: ms }
    })
  } finally { page.off('request', record) }
  assert.deepEqual(posts.map(pathOf), [...Array(name === 'go' ? 0 : manifest.assets.length).fill('/api/assets'), path])
  if (name === 'go') assert(await posts[0].headerValue('idempotency-key'))
  // Chromium may omit file bytes from postDataBuffer. Use actual Content-Length,
  // including multipart framing, excluding headers, GETs and subsequent checks.
  const lengths = await Promise.all(posts.map(async req => Number(await req.headerValue('content-length'))))
  assert(lengths.every(n => n > 0))
  const uploadBytes = lengths.reduce((a, b) => a + b)
  if (name === 'go') assert(uploadBytes >= zip.length)
  const current = await snapshot(target)
  assert.equal(current.title, manifest.title)
  assert.equal(text(current.doc), source)
  const imgs = images(current.doc)
  assert.equal(new Set(imgs.map(n => n.attrs.assetId)).size, 30)
  assert.equal(await page.locator('.tiptap h2, .tiptap h3').count(), 100)
  const decoded = await page.locator('.tiptap img').evaluateAll(nodes => Promise.all(nodes.map(async img => {
    img.loading = 'eager'
    await img.decode()
    return [img.getAttribute('src'), img.naturalWidth, img.naturalHeight]
  })))
  assert.deepEqual(decoded, imgs.map(n => ['/api/assets/' + n.attrs.assetId, 640, 272]))
  for (const [i, img] of imgs.entries()) {
    assert.notEqual(img.attrs.assetId, images(manual)[i].attrs.assetId)
    const response = await target.api.get('/api/assets/' + img.attrs.assetId)
    assert.equal(hash(await response.body()), hashes[i])
    await response.dispose()
  }
  assert.equal(attachments(current.doc).length, attachments(manual).length)
  for (const [i, item] of attachments(current.doc).entries()) {
    const original = attachments(manual)[i].attrs.assetId
    assert.notEqual(item.attrs.assetId, original)
    const response = await target.api.get('/api/assets/' + item.attrs.assetId)
    assert.equal(hash(await response.body()), manifest.assets.find(a => a.id === original).sha256)
    await response.dispose()
  }
  return { current, metrics: { ...result, postCount: posts.length, uploadBytes } }
}

// Simulate a concurrent save, then time the actual "save draft as new page"
// button. Exclude conflict setup, autosave delay and subsequent verification.
async function saveCopy(target, current) {
  const { api, page, cdp } = target
  const remote = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '并发版本' }] }] }
  await body(await api.put('/api/pages/' + current.id + '/content', { data: {
    doc: remote, key: randomUUID(), baseVersion: 1, baseInstanceId: current.instanceId,
  } }))
  await page.locator('.tiptap h2').first().click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('（副本）')
  const action = button(page, '将草稿另存为新页')
  await action.waitFor()
  const result = await sample(cdp, async () => {
    const { ms, request } = await submit(target, action, '/api/pages')
    assert.equal(request.postDataJSON().copyFrom, target.name === 'go' ? current.id : undefined)
    // Separate browser preparation (including the draft checkpoint) from
    // the POST and the subsequent page list, read and editor mount.
    const portions = await page.evaluate(() => {
      const start = window.benchmarkStart
      const post = performance.getEntriesByName(location.origin + '/api/pages')
        .find(r => r.initiatorType === 'fetch' && r.startTime >= start)
      return {
        prepareMs: +(post.startTime - start).toFixed(2),
        postMs: +(post.responseEnd - post.startTime).toFixed(2),
        openMs: +(window.benchmarkMs - (post.responseEnd - start)).toFixed(2),
      }
    })
    return { ms, ...portions, uploadBytes: Number(await request.headerValue('content-length')) }
  })
  const copy = await snapshot(target)
  const heading = text(manual.content[0])
  assert.equal(text(copy.doc), heading + '（副本）' + source.slice(heading.length))
  assert.notEqual(copy.doc.content[0].attrs.id, current.doc.content[0].attrs.id)
  assert.deepEqual(attachments(copy.doc).map(n => n.attrs.assetId), attachments(current.doc).map(n => n.attrs.assetId))
  assert.deepEqual(images(copy.doc).map(n => n.attrs.assetId), images(current.doc).map(n => n.attrs.assetId))
  assert.equal(text((await body(await api.get('/api/pages/' + current.id))).doc), '并发版本')
  return result
}

// A direct browser fetch pair with identical bytes and one fresh key per pair.
async function retryAsset({ page, name }) {
  const png = Buffer.from(files[manifest.assets[0].path]).toString('base64')
  const result = await page.evaluate(async png => {
    const form = new FormData(), key = crypto.randomUUID()
    form.append('file', new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))], { type: 'image/png' }), '配图.png')
    const ids = new Set(), times = []
    for (let i = 0; i < 2; i++) {
      const start = performance.now()
      const res = await fetch('/api/assets', { method: 'POST', body: form, headers: { 'Idempotency-Key': key } })
      if (res.status !== 201) throw Error('重复上传 HTTP ' + res.status)
      ids.add((await res.json()).id)
      times.push(+(performance.now() - start).toFixed(2))
    }
    return { firstMs: times[0], retryMs: times[1], distinctIDs: ids.size }
  }, png)
  assert.equal(result.distinctIDs, name === 'go' ? 1 : 2)
  return result
}

async function run(target) {
  const { current, metrics } = await importZip(target)
  return { zip: metrics, copy: await saveCopy(target, current), upload: await retryAsset(target) }
}
function summary({ name, samples }) {
  const median = {}
  for (const key in samples[0]) {
    median[key] = {}
    for (const metric in samples[0][key]) {
      const values = samples.map(s => s[key][metric]).sort((a, b) => a - b)
      median[key][metric] = (values[Math.floor((rounds - 1) / 2)] + values[Math.floor(rounds / 2)]) / 2
    }
  }
  return { name, median, samples }
}

try {
  for (const target of targets) {
    await open(target)
    await run(target)
  }
  for (let i = 0; i < rounds; i++)
    for (const target of i % 2 ? [...targets].reverse() : targets) target.samples.push(await run(target))
  console.log(JSON.stringify({ chromium: browser.version(), rounds, characters, zipBytes: zip.length,
    verifiedImages: hashes.length, verifiedAttachments: attachments(manual).length, retryBytes: manifest.assets[0].size, results: targets.map(summary) }))
} finally {
  try {
    for (const { api, ids } of targets)
      for (const id of ids?.reverse() || []) assert((await api.delete('/api/pages/' + id)).ok(), '未能回收测试页')
  } finally { await browser.close() }
}
