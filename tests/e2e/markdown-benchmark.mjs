// Loopback builds sharing a disposable database, asset directory and account.
// E2E_PREVIOUS_ORIGIN adds a third arm. --previous-vs-go skips the baseline.
// E2E_MD_DOC reuses the fixture assets. E2E_MD_INPUT pins import bytes across runs.
// E2E_MD_SAMPLE saves the first warmup export. Recycles all created pages.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { createManual } from './manual.mjs'

const {
  E2E_BASELINE_ORIGIN, E2E_PREVIOUS_ORIGIN, E2E_ORIGIN, E2E_USER: username, E2E_PASSWORD: password,
  E2E_MD_DOC, E2E_MD_INPUT, E2E_MD_SAMPLE, E2E_MD_SHA256,
} = process.env
const baselineOnly = process.argv.includes('--baseline-only')
const previousVsGo = process.argv.includes('--previous-vs-go')
const rounds = Number(process.env.E2E_ROUNDS || 5)
assert(username && password, '需要隔离测试账号')
assert(Number.isSafeInteger(rounds) && rounds >= (baselineOnly ? 1 : 5))
assert(!previousVsGo || (!baselineOnly && E2E_PREVIOUS_ORIGIN), '需要单独指定 previous 和 go 两组')
if (E2E_MD_SAMPLE) assert(isAbsolute(E2E_MD_SAMPLE) && /\.md$/i.test(E2E_MD_SAMPLE), '留存样本需要隔离目录内的 .md 绝对路径')
const targets = []
if (!previousVsGo) targets.push({ name: 'baseline', baseURL: E2E_BASELINE_ORIGIN, samples: [] })
if (!baselineOnly && E2E_PREVIOUS_ORIGIN) targets.push({ name: 'previous', baseURL: E2E_PREVIOUS_ORIGIN, samples: [] })
if (!baselineOnly) targets.push({ name: 'go', baseURL: E2E_ORIGIN, samples: [] })
for (const { baseURL } of targets) {
  const url = new URL(baseURL)
  assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.origin === baseURL, '仅支持回环地址')
}
assert.equal(new Set(targets.map(t => t.baseURL)).size, targets.length, '不同组需使用不同地址')
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] })
const folder = await mkdtemp(join(tmpdir(), 'thinkflow-md-'))
const ids = [], title = '装配手册', attachment = Buffer.from('Checklist: 1, 2, 3.')
const file = join(folder, title + '.md')
const text = node => node.text ?? (node.content || []).map(text).join('')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const pathname = r => new URL(r.url()).pathname
const button = (tab, name) => tab.getByRole('button', { name, exact: true })
let api, saved, manual, extra

async function json(response, status = 200) {
  assert.equal(response.status(), status, pathname(response) + ' HTTP ' + response.status())
  return response.json()
}
function visit(node, fn) {
  fn(node)
  for (const child of node.content || []) visit(child, fn)
}
async function fixture() {
  if (E2E_MD_DOC) {
    // Recycled documents retain their block IDs. Copy the tree and its local links,
    // leaving the existing assets, the input file and the original page alone.
    const doc = JSON.parse(await readFile(E2E_MD_DOC, 'utf8'))
    const replacements = new Map()
    visit(doc, n => {
      if (!n.attrs?.id) return
      const id = randomUUID()
      replacements.set('#b-' + n.attrs.id, '#b-' + id)
      n.attrs.id = id
    })
    visit(doc, n => {
      for (const mark of n.marks || []) {
        const href = replacements.get(mark.attrs?.href)
        if (mark.type === 'link' && href) mark.attrs.href = href
      }
    })
    return doc
  }
  const upload = async (buffer, name, mimeType = 'image/png') =>
    json(await api.post('/api/assets', { multipart: { file: { name, mimeType, buffer } } }), 201)
  const { doc, headings, images } = await createManual(randomUUID(), upload)
  assert.equal(new Set(images.map(i => i.hash)).size, 30)
  const paragraph = doc.content.find(n => n.type === 'paragraph')
  const value = text(paragraph), href = '#b-' + headings.at(-1).id
  paragraph.content = [
    { type: 'text', text: value.slice(0, 8), marks: [{ type: 'link', attrs: { href } }] },
    { type: 'text', text: value.slice(8) },
  ]
  const asset = await upload(attachment, 'checklist.txt', 'text/plain')
  doc.content.push({ type: 'attachment', attrs: { id: randomUUID(), name: asset.name, assetId: asset.id } })
  return doc
}
async function setup() {
  for (const target of targets) {
    const context = await browser.newContext({ baseURL: target.baseURL, locale: 'zh-CN' })
    await json(await context.request.post('/api/login', { data: { username, password }, maxRedirects: 0 }))
    target.reader = await context.newPage()
    target.writer = await context.newPage()
    target.readCDP = await context.newCDPSession(target.reader)
    target.writeCDP = await context.newCDPSession(target.writer)
  }
  api = targets[0].reader.request
  const doc = await fixture()
  manual = {
    doc, characters: text(doc).match(/\p{Script=Han}/gu).length,
    headings: doc.content.filter(n => n.type === 'heading').map(n => ({ id: n.attrs.id, title: text(n) })),
    images: doc.content.filter(n => n.type === 'image').map(n => n.attrs),
  }
  assert.equal(manual.characters, 50000)
  assert.equal(manual.headings.length, 100)
  assert.equal(new Set(manual.images.map(i => i.assetId)).size, 30)
  assert.equal(doc.content.at(-1).type, 'attachment')
  extra = { id: doc.content.at(-1).attrs.assetId }
  saved = await json(await api.post('/api/pages', { data: { title, doc } }), 201)
  ids.push(saved.id)
  for (const { reader, writer } of targets) {
    for (const page of [reader, writer]) {
      await page.goto('/p/' + saved.id)
      await page.locator('.tiptap[contenteditable=true] h2').first().waitFor()
      await verifyImages(page)
    }
    await exchange(reader)
  }
}

async function exchange(page) {
  await page.bringToFront()
  await button(page, '更多操作').click()
  await button(page, '导入与导出').click()
  await button(page, '下载 Markdown').waitFor()
}

// V8 used heap and ArrayBuffer backing stores, not total browser memory.
async function measure(cdp, action) {
  await cdp.send('HeapProfiler.collectGarbage')
  const memory = () => cdp.send('Runtime.getHeapUsage')
  const before = await memory()
  let heap = 0, backing = 0, done = false
  const poll = (async () => {
    while (!done) {
      await delay(5)
      const current = await memory()
      heap = Math.max(heap, current.usedSize - before.usedSize)
      backing = Math.max(backing, current.backingStorageSize - before.backingStorageSize)
    }
  })()
  let result
  try { result = await action() }
  finally { done = true; await poll }
  return { ...result, heapGrowthKiB: Math.round(heap / 1024), backingGrowthKiB: Math.round(backing / 1024) }
}

async function exportMD(target) {
  const { reader: page, readCDP, name } = target
  await page.bringToFront()
  const action = button(page, '下载 Markdown')
  await action.click({ trial: true })
  const { x, y, width, height } = await action.boundingBox()
  await page.evaluate(() => performance.clearResourceTimings())
  const requests = []
  // Ignore unrelated background requests such as backup status polling on tab focus.
  const record = r => { if (/^\/api\/(pages|assets)\//.test(pathname(r))) requests.push(r) }
  page.on('request', record)
  let path, result
  try {
    result = await measure(readCDP, async () => {
      const start = performance.now()
      const [download] = await Promise.all([page.waitForEvent('download'), page.mouse.click(x + width / 2, y + height / 2)])
      path = await download.path()
      return { ms: +(performance.now() - start).toFixed(2) }
    })
  } finally { page.off('request', record) }
  let getMs = 0
  assert.deepEqual(requests.map(r => r.method() + ' ' + pathname(r)), name === 'baseline' ? [] : ['GET /api/pages/' + saved.id + '/export.md'])
  if (name !== 'baseline') {
    const query = new URL(requests[0].url()).searchParams
    assert.equal(query.get('version'), String(saved.version))
    assert.equal(query.get('instanceId'), saved.instanceId)
    getMs = await page.evaluate(url => +performance.getEntriesByName(url, 'resource')[0].duration.toFixed(2), requests[0].url())
  }
  target.bytes = await readFile(path)
  const md = target.bytes.toString()
  assert.equal(md.match(/^#{2,3} /gm).length, 100)
  assert.deepEqual([...md.matchAll(/<a id="b-([\da-f-]+)"><\/a>/g)].map(m => m[1]), manual.doc.content.map(n => n.attrs.id))
  assert(md.includes('](#b-' + manual.headings.at(-1).id + ')'))
  for (const id of [...manual.images.map(i => i.assetId), extra.id]) assert(md.includes('/api/assets/' + id))
  return { ...result, bytes: target.bytes.length, getCount: requests.length, getMs }
}

// Record the change/click event itself, excluding file picker and locator waits.
// Stop at preview mount or the next editable document with the new URL.
async function clock(locator, preview) {
  await locator.evaluate((el, preview) => {
    const selector = preview ? '.exchange-preview input' : '.ws-document[aria-busy=false] .tiptap[contenteditable=true] h2'
    const previous = document.querySelector(selector), path = location.pathname
    window.elapsed = null
    performance.clearResourceTimings()
    el.addEventListener(preview ? 'change' : 'click', () => {
      const start = performance.now()
      window.benchmarkStart = start
      const observer = new MutationObserver(() => {
        const current = document.querySelector(selector)
        if (!current || current === previous || (!preview && path === location.pathname)) return
        observer.disconnect()
        window.elapsed = performance.now() - start
      })
      observer.observe(document.body, { attributes: true, childList: true, subtree: true })
    }, { capture: true, once: true })
  }, preview)
}
async function elapsed(page) {
  const ms = await page.waitForFunction(() => window.elapsed, null, { timeout: 15000 })
  return +(await ms.jsonValue()).toFixed(2)
}

// Read native Resource Timing only after the measured interval. The POST includes
// browser queueing, transport and server work. List/page GETs are part of openMs.
async function timeline(page, path, id) {
  return page.evaluate(({ path, id }) => {
    const start = window.benchmarkStart
    const entries = performance.getEntriesByType('resource').filter(r =>
      r.initiatorType === 'fetch' && r.startTime >= start && r.startTime <= start + window.elapsed)
    const post = entries.find(r => r.name === location.origin + path)
    if (!post) throw Error('未找到导入 POST 的资源计时')
    const list = entries.find(r => r !== post && r.name === location.origin + '/api/pages')
    const snapshot = entries.find(r => r.name === location.origin + '/api/pages/' + id)
    const ms = n => +n.toFixed(2)
    return {
      prepareMs: ms(post.startTime - start),
      postMs: ms(post.responseEnd - post.startTime),
      postTtfbMs: ms(post.responseStart - post.startTime),
      openMs: ms(start + window.elapsed - post.responseEnd),
      listGetMs: ms(list?.duration ?? 0),
      pageGetMs: ms(snapshot?.duration ?? 0),
    }
  }, { path, id })
}

async function importMD({ writer: page, writeCDP, name }) {
  await exchange(page)
  const picker = page.getByLabel('选择导入文件')
  await clock(picker, true)
  const posts = []
  const record = req => { if (req.method() === 'POST') posts.push(req) }
  const path = name === 'baseline' ? '/api/pages' : '/api/pages/import.md'
  page.on('request', record)
  let result
  try {
    result = await measure(writeCDP, async () => {
      await picker.setInputFiles(file)
      const previewMs = await elapsed(page)
      assert.equal(posts.length, 0, '预览阶段不能上传')
      assert.equal(await page.getByLabel('新文档标题').inputValue(), title)
      const confirm = button(page, '确认导入')
      await clock(confirm, false)
      const [response] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'POST' && pathname(r) === path),
        confirm.click(),
      ])
      const { id } = await json(response, 201)
      ids.push(id)
      const confirmMs = await elapsed(page)
      assert.equal(new URL(page.url()).pathname, '/p/' + id)
      return { previewMs, confirmMs, totalMs: +(previewMs + confirmMs).toFixed(2) }
    })
  } finally { page.off('request', record) }
  assert.deepEqual(posts.map(pathname), [path])
  if (name !== 'baseline') {
    assert(await posts[0].headerValue('idempotency-key'))
    assert.match(await posts[0].headerValue('content-type'), /^multipart\/form-data/)
  }
  const uploadBytes = Number(await posts[0].headerValue('content-length'))
  assert(uploadBytes > 0)
  const phases = await timeline(page, path, ids.at(-1))
  await verifyPage(page, ids.at(-1))
  return { ...result, ...phases, postCount: posts.length, uploadBytes }
}

async function verifyImages(page) {
  const rendered = await page.locator('.tiptap img').evaluateAll(imgs => Promise.all(imgs.map(async img => {
    img.loading = 'eager'
    await img.decode()
    return [img.getAttribute('src'), img.naturalWidth, img.naturalHeight]
  })))
  assert.deepEqual(rendered, manual.images.map(i => ['/api/assets/' + i.assetId, 640, 272]))
}
async function verifyPage(page, id) {
  const snapshot = await json(await page.request.get('/api/pages/' + id))
  assert.equal(snapshot.version, 1)
  assert.equal(snapshot.title, title)
  const blocks = snapshot.doc.content
  assert.equal(hash(text(snapshot.doc)), hash(text(manual.doc)), '正文不一致')
  assert.deepEqual(blocks.map(n => n.type), manual.doc.content.map(n => n.type))
  const headings = blocks.filter(n => n.type === 'heading')
  assert.deepEqual(headings.map(text), manual.headings.map(h => h.title))
  const href = blocks.find(n => n.type === 'paragraph').content[0].marks[0].attrs.href
  assert.notEqual(headings.at(-1).attrs.id, manual.headings.at(-1).id)
  assert.equal(href, '#b-' + headings.at(-1).attrs.id)
  assert.equal(await page.locator('.tiptap h2, .tiptap h3').count(), 100)
  assert.equal(await page.locator('.tiptap a[href="' + href + '"]').count(), 1)
  assert.deepEqual(blocks.filter(n => n.type === 'image').map(n => n.attrs.assetId), manual.images.map(i => i.assetId))
  assert.equal(blocks.at(-1).attrs.assetId, extra.id)
  assert.equal(await page.locator('.tiptap a[data-attachment]').getAttribute('href'), '/api/assets/' + extra.id)
  assert.deepEqual(await (await page.request.get('/api/assets/' + extra.id)).body(), attachment)
  await verifyImages(page)
}

function summary({ name, samples }) {
  const middle = select => {
    const values = samples.map(select).sort((a, b) => a - b)
    return (values[Math.floor((rounds - 1) / 2)] + values[Math.floor(rounds / 2)]) / 2
  }
  const median = { totalMs: middle(s => s.totalMs) }
  for (const key of ['export', 'import']) {
    median[key] = {}
    for (const metric in samples[0][key]) median[key][metric] = middle(s => s[key][metric])
  }
  return { name, median, samples }
}
try {
  await setup()
  let input
  for (const target of targets) {
    await exportMD(target)
    if (target === targets[0]) {
      if (E2E_MD_SAMPLE) await writeFile(E2E_MD_SAMPLE, target.bytes, { flag: 'wx', mode: 0o600 })
      const bytes = E2E_MD_INPUT ? await readFile(E2E_MD_INPUT) : target.bytes
      input = { source: E2E_MD_INPUT ? 'file' : target.name, bytes: bytes.length, sha256: hash(bytes) }
      if (E2E_MD_SHA256) assert.equal(input.sha256, E2E_MD_SHA256, '导入样本摘要不符')
      await writeFile(file, bytes)
    }
    await importMD(target)
  }
  // Alternate pairs. With three builds, rotate each through all positions,
  // then reverse the direction. Six rounds cover every permutation.
  const [a, b, c] = targets
  const orders = c ? [[a,b,c], [b,c,a], [c,a,b], [c,b,a], [b,a,c], [a,c,b]] : [targets, [...targets].reverse()]
  const order = []
  for (let i = 0; i < rounds; i++) {
    const sequence = orders[i % orders.length]
    order.push(sequence.map(t => t.name))
    for (const target of sequence) {
      const download = await exportMD(target)
      const upload = await importMD(target)
      target.samples.push({ export: download, import: upload, totalMs: +(download.ms + upload.totalMs).toFixed(2) })
    }
  }
  // Read every server export in the oldest participating client, outside timing.
  for (const target of targets.slice(1)) {
    await writeFile(file, target.bytes)
    await importMD(a)
  }
  console.log(JSON.stringify({ chromium: browser.version(), rounds, order, input, characters: manual.characters, images: 30,
    headings: 100, attachments: 1, oldReadsGo: !baselineOnly && !previousVsGo, results: targets.map(summary) }))
} finally {
  try {
    for (const id of ids.reverse()) assert((await api.delete('/api/pages/' + id)).ok(), '未能回收测试页')
  } finally {
    await browser.close()
    await rm(folder, { recursive: true, force: true })
  }
}
