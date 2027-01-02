// Use two loopback builds on the SAME disposable database and asset directory.
// This uploads 30 images and moves the synthetic page to the recycle bin.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { unzipSync } from 'fflate'
import { chromium } from 'playwright-core'
import { createManual } from './manual.mjs'

const { E2E_USER: username, E2E_PASSWORD: password, E2E_BASELINE_ORIGIN, E2E_ORIGIN } = process.env
const rounds = Number(process.env.E2E_ROUNDS || 5)
const attachmentMiB = Number(process.env.E2E_ATTACHMENT_MIB || 0)
assert(Number.isSafeInteger(attachmentMiB) && attachmentMiB >= 0 && attachmentMiB <= 32)
assert(username && password && E2E_BASELINE_ORIGIN && E2E_ORIGIN, '需要隔离测试账号、E2E_BASELINE_ORIGIN 和 E2E_ORIGIN')
assert(Number.isSafeInteger(rounds) && rounds >= 5)
for (const base of [E2E_BASELINE_ORIGIN, E2E_ORIGIN]) {
  const url = new URL(base)
  assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.origin === base, '仅支持本机隔离实例')
}
assert.notEqual(E2E_BASELINE_ORIGIN, E2E_ORIGIN)
const title = '图文包验收-' + randomUUID().slice(0, 8)
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] })
let api, id, manual, expectedAssets

async function post(client, path, options) {
  const response = await client.post('/api/' + path, { ...options, maxRedirects: 0 })
  assert(response.ok(), path + ' HTTP ' + response.status())
  return response.json()
}

async function open(name, baseURL, pid) {
  if (pid) assert(/^[1-9]\d*$/.test(pid), '请输入 Go 进程 PID')
  const context = await browser.newContext({ baseURL, locale: 'zh-CN' })
  await post(context.request, 'login', { data: { username, password } })
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  return { name, page, cdp, pid, samples: [] }
}

async function prepare({ page }) {
  await page.goto('/p/' + id)
  await page.locator('.tiptap h2').first().waitFor()
  const images = page.locator('.tiptap img')
  assert.equal(await images.count(), 30)
  await images.evaluateAll(imgs => Promise.all(imgs.map(img => { img.loading = 'eager'; return img.decode() })))
  await page.getByRole('button', { name: '更多操作', exact: true }).click()
  await page.getByRole('button', { name: '导入与导出', exact: true }).click()
  await page.getByRole('button', { name: '下载图文 ZIP' }).waitFor()
}

// V8 heap and ArrayBuffer backing stores are distinct CDP counters, not total
// browser RSS. Linux VmRSS covers the whole Go process, including idle memory.
async function memory({ cdp, pid }) {
  const { usedSize, backingStorageSize } = await cdp.send('Runtime.getHeapUsage')
  assert(Number.isFinite(backingStorageSize), '当前 Chromium 不支持 backingStorageSize')
  const result = { heap: usedSize / 1024, backing: backingStorageSize / 1024 }
  if (pid) result.rss = Number(readFileSync('/proc/' + pid + '/status', 'utf8').match(/^VmRSS:\s+(\d+)/m)[1])
  return result
}

function checkPackage(zip) {
  const files = unzipSync(zip)
  const json = key => JSON.parse(Buffer.from(files[key]).toString())
  const hash = key => createHash('sha256').update(files[key]).digest('hex')
  const manifest = json('manifest.json')
  assert.equal(manifest.format, 'new-level-document')
  assert.equal(manifest.version, 1)
  assert.equal(manifest.pageId, id)
  assert.equal(manifest.title, title)
  assert.equal(hash('document.json'), manifest.documentSha256)
  assert.deepEqual(json('document.json'), manual.doc)
  assert(files['index.html'].length && files['document.md'].length)
  assert.equal(manifest.assets.length, expectedAssets.length)
  for (const { assetId, hash: expected } of expectedAssets) {
    const entry = manifest.assets.find(asset => asset.id === assetId)
    assert.equal(entry.sha256, expected)
    assert.equal(hash(entry.path), expected)
  }
  return files
}

async function measure(target) {
  const { page, cdp, name } = target
  await page.bringToFront()
  const button = page.getByRole('button', { name: '下载图文 ZIP' })
  await button.click({ trial: true })
  const { x, y, width, height } = await button.boundingBox()
  await cdp.send('HeapProfiler.collectGarbage')
  const before = await memory(target), peak = { ...before }
  const requests = []
  const record = request => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/api/assets/') || path.endsWith('/export.zip')) requests.push(request.method() + ' ' + path)
  }
  page.on('request', record)
  let finished = false, path, ms
  const monitor = (async () => {
    while (!finished) {
      await delay(5)
      const current = await memory(target)
      for (const key in peak) peak[key] = Math.max(peak[key], current[key])
    }
  })()
  try {
    // Exclude Playwright's actionability checks, include completion on disk.
    const start = performance.now()
    const [download] = await Promise.all([page.waitForEvent('download'), page.mouse.click(x + width / 2, y + height / 2)])
    path = await download.path()
    ms = performance.now() - start
  } finally {
    finished = true
    page.off('request', record)
    await monitor
  }
  const expected = name === 'baseline' ? expectedAssets.map(i => 'GET /api/assets/' + i.assetId) : ['GET /api/pages/' + id + '/export.zip']
  assert.deepEqual(requests.sort(), expected.sort(), name + ' 导出请求不符')
  target.zip = await readFile(path)
  target.files = checkPackage(target.zip)
  const sample = { ms: +ms.toFixed(2), exportRequests: requests.length, zipBytes: target.zip.length,
    heapGrowthKiB: Math.round(peak.heap - before.heap), backingGrowthKiB: Math.round(peak.backing - before.backing) }
  if (target.pid) Object.assign(sample, { goPeakRSSKiB: peak.rss, goRSSGrowthKiB: peak.rss - before.rss })
  return sample
}

async function compatibility({ zip, files }, { page }) {
  // Exercise the opposite build's real openPackage without persisting a copy.
  await page.getByLabel('选择导入文件').setInputFiles({ name: '验收.zip', mimeType: 'application/zip', buffer: zip })
  const input = page.getByLabel('新文档标题')
  await input.waitFor()
  assert.equal(await input.inputValue(), title)
  assert.ok((await page.locator('.exchange-preview').innerText()).includes(expectedAssets.length+' 个包内附件'))

  // Serve only the unpacked bytes in memory. No server, user session or network.
  const isolated = await browser.newContext({ offline: true })
  const origin = 'https://offline.invalid', unexpected = []
  await isolated.route('**/*', route => {
    const url = new URL(route.request().url()), key = url.pathname.slice(1)
    if (url.origin === origin && Object.hasOwn(files, key))
      return route.fulfill({ contentType: key === 'index.html' ? 'text/html; charset=utf-8' : 'image/png', body: Buffer.from(files[key]) })
    unexpected.push(key)
    return route.abort()
  })
  const offline = await isolated.newPage()
  await offline.goto(origin + '/index.html')
  assert.equal(await offline.title(), title)
  assert.equal(await offline.locator('main h2, main h3').count(), 100)
  const pictures = await offline.locator('img').evaluateAll(imgs => Promise.all(imgs.map(async img => {
    img.loading = 'eager'
    await img.decode()
    return [img.getAttribute('src'), img.naturalWidth, img.naturalHeight]
  })))
  assert.deepEqual(pictures, manual.images.map(i => ['assets/' + i.assetId + '.png', 640, 272]))
  assert.deepEqual(unexpected, [])
  await isolated.close()
}

function summary({ name, samples }) {
  const median = {}
  for (const key of Object.keys(samples[0])) {
    const sorted = samples.map(s => s[key]).sort((a, b) => a - b)
    median[key] = (sorted[Math.floor((rounds - 1) / 2)] + sorted[Math.floor(rounds / 2)]) / 2
  }
  return { name, median, samples }
}

try {
  const baseline = await open('baseline', E2E_BASELINE_ORIGIN, process.env.E2E_BASELINE_PID)
  const current = await open('go', E2E_ORIGIN, process.env.E2E_PID)
  api = current.page.request
  manual = await createManual(randomUUID(), (buffer, name) =>
    post(api, 'assets', { multipart: { file: { name, mimeType: 'image/png', buffer } } }))
  assert.equal(manual.characters, 50000)
  assert.equal(new Set(manual.images.map(i => i.hash)).size, 30)
  expectedAssets = [...manual.images]
  if (attachmentMiB) {
    // Both ZIP writers use Store. Only the payload length changes here.
    const name = '容量测试.bin', buffer = Buffer.alloc(attachmentMiB * 1024 * 1024, 0x61)
    const { id: assetId } = await post(api, 'assets', { multipart: { file: { name, mimeType: 'application/octet-stream', buffer } } })
    manual.doc.content.push({ type: 'attachment', attrs: { id: randomUUID(), name, assetId } })
    expectedAssets.push({ assetId, hash: createHash('sha256').update(buffer).digest('hex') })
  }
  id = (await post(api, 'pages', { data: { title, doc: manual.doc } })).id
  for (const target of [baseline, current]) {
    await prepare(target)
    await measure(target) // warm up both without including them in the medians
  }
  for (let i = 0; i < rounds; i++) {
    for (const target of i % 2 ? [current, baseline] : [baseline, current])
      target.samples.push(await measure(target))
  }
  await compatibility(baseline, current)
  await compatibility(current, baseline)
  console.log(JSON.stringify({ chromium: browser.version(), rounds, attachmentMiB, characters: manual.characters, images: manual.images.length,
    crossPreview: true, offlineDecode: true, results: [baseline, current].map(summary) }))
} finally {
  try {
    if (id) assert((await api.delete('/api/pages/' + id)).ok(), '未能回收测试页面')
  } finally { await browser.close() }
}
