// Use a disposable workspace. Each case gets its own document and IndexedDB.
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test as nodeTest } from 'node:test'
import { launchTimedBrowser, waitForAsync } from './timed-browser.mjs'
import { diagram } from './manual.mjs'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password, '需要 E2E_ORIGIN、E2E_USER 和 E2E_PASSWORD')
const timing = process.env.E2E_SAVE_TIMING === '1'
// Playwright errors and deep-equality diffs can include request URLs, text
// or keys. In diagnostics keep the failing case, kind and source line only.
const test = !timing ? nodeTest : (name, run) => nodeTest(name, async t => {
  try { await run(t) }
  catch (error) {
    const kind = error instanceof assert.AssertionError ? 'assertion' : error?.name === 'TimeoutError' ? 'timeout' : 'error'
    const line = error?.stack?.match(/save-safety\.mjs:(\d+):/)?.[1]
    throw Error('save diagnostic ' + kind + (line ? ' at line ' + line : ''))
  }
})
const desktop = { width: 1320, height: 850 }
const { browser, closeBrowser } = await launchTimedBrowser('save-safety')
after(closeBrowser)

const doc = (...texts) => ({
  type: 'doc',
  content: texts.map(text => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
})
// Reuse only the login cookie. Each test gets fresh browser storage and pages.
let storageState
async function fixture(t, ...texts) {
  const context = await browser.newContext({ baseURL, storageState, viewport: desktop, serviceWorkers: 'block' })
  t.after(() => context.close())
  const page = await context.newPage()
  if (timing) await page.addInitScript(() => {
    window.saveEvents = []
    window.__thinkflowSaveMark = event => window.saveEvents.push(event)
  })
  page.setDefaultTimeout(8000)
  async function api(path, method = 'GET', data) {
    const response = await context.request.fetch('/api/' + path, { method, data })
    assert(response.ok(), method + ' HTTP ' + response.status())
    return response.json()
  }
  if (!storageState) {
    await api('login', 'POST', { username, password })
    storageState = await context.storageState()
  }
  const { id } = await api('pages', 'POST', { title: t.name + ' ' + randomUUID(), doc: doc(...texts) })
  const path = 'pages/' + id
  const button = name => page.getByRole('button', { name, exact: true })
  const editor = page.locator('.ws-document .tiptap')
  const ready = () => page.locator('.ws-document .tiptap[contenteditable=true]').waitFor()
  const saved = () => page.locator('.ws-status').getByText('已保存到服务器', { exact: true }).waitFor({ state: 'attached' })
  async function append(text) {
    await editor.locator('p').first().click()
    await page.keyboard.press('End')
    await page.keyboard.insertText(text)
  }
  async function server(expected, version, pageId = id) {
    const snapshot = await api('pages/' + pageId)
    assert.deepEqual(snapshot.doc.content.map(n => n.type === 'image' ? '图片' : n.content.map(c => c.text).join('')), expected)
    assert.equal(snapshot.version, version)
  }
  await page.goto('/p/' + id)
  await ready()
  return { page, api, id, path, button, editor, ready, saved, append, server }
}

// Validate the closed schema before comparing only phase names and counters.
// A bad event must never appear verbatim in assertion output.
async function marks(page) {
  const events = await page.evaluate(() => window.saveEvents)
  assert(events.length > 0, 'missing save marks')
  let last = 0
  return events.map(event => {
    const {writer, seq, attempt, at, phase, failedPhase} = event
    assert(Object.keys(event).length === (phase === 'failed' ? 6 : 5))
    assert(Number.isSafeInteger(writer) && writer > 0 && writer === events[0].writer)
    assert(Number.isSafeInteger(seq) && seq > 0 && Number.isSafeInteger(attempt) && attempt >= 0)
    assert(Number.isFinite(at) && at >= last)
    last = at
    if (phase === 'failed') assert(['draft','checkpoint','send','cache'].includes(failedPhase))
    else assert(['edit','draft','checkpoint','send','ack','cache'].includes(phase) && !('failedPhase' in event))
    return [failedPhase ? 'failed-' + failedPhase : phase, seq, attempt]
  })
}

// Stop exactly one request while the user interacts with the editor.
async function pausePost(page, path, send, during) {
  const url = '**/api/' + path
  const release = Promise.withResolvers()
  await page.route(url, async route => {
    await release.promise
    await route.continue()
  }, { times: 1 })
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/' + path) && r.request().method() === 'POST'),
    (async () => {
      try {
        await Promise.all([page.waitForRequest(url), send()])
        await during()
      } finally { release.resolve() }
    })(),
  ])
  assert.equal(response.status(), 201)
  return response.json()
}

test('上传跨越只读切换后，删除乙段仍保留图片和丙段', async t => {
  const { page, button, editor, ready, saved, append, server } = await fixture(t, '甲', '乙', '丙')
  await editor.locator('p').first().click()
  await page.keyboard.press('End')
  await button('插入图片').click()
  const image = { name: '插图.png', mimeType: 'image/png', buffer: diagram(1) }
  const asset = await pausePost(page, 'assets', () => page.getByLabel('选择上传文件').setInputFiles(image), async () => {
    await page.setViewportSize({ width: 650, height: 820 })
    await page.locator('.tiptap[contenteditable=false]').waitFor()
  })
  await editor.locator('img').waitFor()
  await page.locator('.editor-uploads').waitFor({ state: 'hidden' })
  await saved()
  await server(['甲', '图片', '乙', '丙'], 2)

  await page.setViewportSize(desktop)
  await ready()
  const second = editor.getByText('乙', { exact: true })
  await second.click()
  await second.hover()
  await button('块操作与拖动').click()
  await page.getByRole('menuitem', { name: '删除此块', exact: true }).click()
  await second.waitFor({ state: 'detached' })
  await saved()
  await server(['甲', '图片', '丙'], 3)
  await page.reload()
  await ready()
  assert.deepEqual(await editor.locator('> *').evaluateAll(nodes => nodes.map(n => n.getAttribute('src') || n.textContent)),
    ['甲', '/api/assets/' + asset.id, '丙'])
  await append('修改')
  await saved()
  await server(['甲修改', '图片', '丙'], 4)
})

test('历史恢复已提交但回读失败时禁止编辑，重试只读取新版', async t => {
  const { page, path, button, editor, ready, saved, append, server } = await fixture(t, '原文')
  await append('第二版')
  await saved()
  await button('版本历史').click()
  await page.getByRole('button', { name: /^v1 ·/ }).click()
  let restores = 0
  page.on('request', req => { if (req.url().endsWith('/history/1/restore')) restores++ })
  const url = '**/api/' + path
  const pending = Promise.withResolvers()
  await page.route(url, route => pending.resolve(route), { times: 1 })
  await Promise.all([page.waitForRequest(url), button('将 v1 恢复为新版').click()])
  const read = await pending.promise
  const editableDuringRead = await page.locator('.ws-document [contenteditable=true]').count()
  await read.fulfill({ status: 503, json: { message: '模拟回读失败' } })
  const retry = button('重新加载页面')
  await retry.or(page.getByText('模拟回读失败')).first().waitFor()
  assert.equal(await page.locator('.ws-document [contenteditable=true]').count(), 0)
  assert.equal(editableDuringRead, 0)
  await server(['原文'], 3)
  await page.route(url, route => route.abort('failed'), { times: 1 })
  await Promise.all([page.waitForEvent('requestfailed', req => req.url().endsWith('/api/' + path)), retry.click()])
  await retry.waitFor()
  assert.equal(await editor.count(), 0, '断网时不能重新打开已过期的缓存正文')
  await retry.click()
  await ready()
  assert.equal(restores, 1)
  assert.equal(await editor.textContent(), '原文')
  await append('继续编辑')
  await saved()
  await server(['原文继续编辑'], 4)
  await page.reload()
  await ready()
  assert.equal(await editor.textContent(), '原文继续编辑')
})

test('冲突另存期间继续输入，副本保留点击时快照，原草稿刷新后仍可另存', async t => {
  const { page, api, id, path, editor, button, ready, append, server } = await fixture(t, '初版')
  const source = await api(path)
  const copies = []
  page.on('request', req => {
    if (req.url().endsWith('/api/pages') && req.method() === 'POST') copies.push(req)
  })
  await api(path + '/content', 'PUT', { baseVersion: 1, baseInstanceId: source.instanceId, key: randomUUID(), doc: doc('另一窗口') })
  await append('草稿')
  const copy = button('将草稿另存为新页')
  const first = await pausePost(page, 'pages', () => copy.click(), () => append('新增内容'))
  await page.locator('button:disabled', { hasText: '将草稿另存为新页' }).waitFor({ state: 'hidden' })
  await server(['初版草稿'], 1, first.id)
  const originalBlock = source.doc.content[0].attrs.id
  assert.equal(copies[0].postDataJSON().copyFrom, id)
  assert.equal(copies[0].postDataJSON().doc.content[0].attrs.id, originalBlock)
  assert.notEqual((await api('pages/' + first.id)).doc.content[0].attrs.id, originalBlock)
  await server(['另一窗口'], 2)
  assert.equal(new URL(page.url()).pathname, '/p/' + id)
  assert.equal(await editor.textContent(), '初版草稿新增内容')
  await page.reload()
  await ready()
  assert.equal(await editor.textContent(), '初版草稿新增内容', '重新打开时未从 IndexedDB 找回新增文字')

  let committed
  await page.route('**/api/pages', async route => {
    const response = await route.fetch()
    assert.equal(response.status(), 201)
    committed = await response.json()
    await route.abort('failed')
  }, { times: 1 })
  await copy.click()
  await page.getByRole('alert').filter({ hasText: '尚未确认建页结果' }).waitFor()
  await server(['初版草稿新增内容'], 1, committed.id)
  await page.reload()
  await ready()
  assert.equal(await editor.textContent(), '初版草稿新增内容')
  await page.route('**/api/pages/*', route => route.fulfill({
    status: 503, json: { message: '模拟副本读取失败' },
  }), { times: 1 })
  await copy.click()
  await page.getByText('模拟副本读取失败').waitFor()
  assert.equal(new URL(page.url()).pathname, '/p/' + id)
  await page.reload()
  await ready()
  assert.equal(await editor.textContent(), '初版草稿新增内容', '副本打开失败时不得删除原草稿')

  await page.route('**/api/pages/*', async route => {
    await append('回读时修改')
    await route.continue()
  }, { times: 1 })
  await copy.click()
  await page.getByText(/另存期间的修改仍在原页草稿中/).waitFor()
  assert.equal(new URL(page.url()).pathname, '/p/' + id)
  await page.reload()
  await ready()
  assert.equal(await editor.textContent(), '初版草稿新增内容回读时修改')

  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/pages') && r.request().method() === 'POST'),
    copy.click(),
  ])
  const finalCopy = await response.json()
  const keys = copies.map(req => req.headers()['idempotency-key'])
  assert.ok(keys.every(Boolean))
  assert.equal(keys.length, 5)
  assert.equal(keys[1], keys[2], '丢回执后刷新仍按同一份草稿重试')
  assert.equal(keys[2], keys[3], '回读失败后刷新不得重复创建')
  assert.equal(new Set(keys).size, 3, '正文改变后需使用新键')
  assert.deepEqual((await api('pages')).filter(p => p.title === source.title + '（草稿副本）').map(p => p.id).sort(),
    [first.id, committed.id, finalCopy.id].sort())
  await page.waitForURL('/p/' + finalCopy.id)
  await ready()
  await server(['初版草稿新增内容回读时修改'], 1, finalCopy.id)
  await page.goto('/p/' + id)
  await ready()
  assert.equal(await editor.textContent(), '另一窗口')
})

// Playwright dispatches callbacks outside the awaited test. Only collect
// requests there so parsing and fetch errors pass through the diagnostic guard.
function observePuts(page, path) {
  const puts = []
  page.on('request', req => {
    if (req.method() === 'PUT' && req.url().endsWith('/api/' + path + '/content')) puts.push(req)
  })
  return puts
}

async function loseReceipt(page, path, send) {
  const url = '**/api/' + path + '/content'
  const pending = Promise.withResolvers()
  await page.route(url, route => pending.resolve(route), { times: 1 })
  await Promise.all([page.waitForRequest(url), send()])
  const route = await pending.promise
  try {
    const saved = await route.fetch()
    assert.equal(saved.status(), 200)
    assert.equal((await saved.json()).version, 2)
  } finally {
    await Promise.all([page.waitForEvent('requestfailed', req => req === route.request()), route.abort('failed')])
  }
}

async function lostReceipt(t) {
  const f = await fixture(t, '第一版')
  const { page, api, path, append, button, server } = f
  const content = path + '/content'
  const puts = observePuts(page, path)
  await loseReceipt(page, path, () => append('本机提交'))
  await button('重试保存').waitFor()
  await server(['第一版本机提交'], 2)
  const { instanceId } = await api(path)
  await api(content, 'PUT', { baseInstanceId: instanceId, baseVersion: 2, key: randomUUID(), doc: doc('其他窗口第三版') })
  async function replay(trigger) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/' + content)), trigger(),
    ])
    const keys = puts.map(req => req.postDataJSON().key)
    assert.equal(keys.length, 2)
    assert.equal(keys[0], keys[1])
    assert.equal(response.status(), 200)
    return response.json()
  }
  async function checkHead() {
    await server(['其他窗口第三版'], 3)
    assert.deepEqual((await api(path + '/history')).map(v => v.version), [3, 2, 1])
    const { id } = await api('me')
    await waitForAsync(page, async key => {
      const db = await new Promise(resolve => {
        const open = indexedDB.open('thinkflow-workspace')
        open.onsuccess = () => resolve(open.result)
      })
      try {
        return await new Promise(resolve => {
          const read = db.transaction('items').objectStore('items').get(key)
          read.onsuccess = () => resolve(read.result?.version === 3 &&
            read.result.doc.content[0].content[0].text === '其他窗口第三版')
        })
      } finally { db.close() }
    }, id + '/page/' + f.id)
  }
  return { ...f, replay, checkHead }
}

test('旧回执重试时已经读到第三版，正文和离线缓存不得回退', async t => {
  const { page, editor, saved, replay, checkHead } = await lostReceipt(t)
  const receipt = await replay(() => page.reload())
  await saved()
  assert.equal(await editor.textContent(), '其他窗口第三版')
  assert.deepEqual(receipt, { version: 2, headVersion: 3 })
  await checkHead()
})

test('旧回执重试期间继续输入，保留草稿并对照最新正文', async t => {
  const { page, path, editor, button, append, ready, replay, checkHead } = await lostReceipt(t)
  await page.route('**/api/' + path, async route => {
    await append('保留这句话')
    await route.continue()
  }, { times: 1 })
  const receipt = await replay(() => button('重试保存').click())
  assert.deepEqual(receipt, { version: 2, headVersion: 3 })
  await button('查看两个版本').click()
  assert.equal(await page.getByLabel('编辑合并稿').textContent(), '其他窗口第三版')
  await checkHead()
  await page.reload()
  await ready()
  await button('查看两个版本').waitFor()
  assert.equal(await editor.textContent(), '第一版本机提交保留这句话')
  await checkHead()
})

test('旧回执需要重新读取正文但请求失败时，保留重试入口和本机文字', async t => {
  const { page, path, editor, button, saved, replay, checkHead } = await lostReceipt(t)
  await page.route('**/api/' + path, route => route.fulfill({
    status: 503, json: { message: '暂时无法读取第三版' },
  }), { times: 1 })
  const retry = button('重试保存')
  await replay(() => retry.click())
  await page.getByText('暂时无法读取第三版', { exact: false }).waitFor()
  assert.equal(await editor.textContent(), '第一版本机提交')
  await retry.click()
  await saved()
  assert.equal(await editor.textContent(), '其他窗口第三版')
  await checkHead()
})

async function navigate(page, id, text) {
  await page.evaluate(id => {
    history.pushState({}, '', '/p/' + id)
    dispatchEvent(new PopStateEvent('popstate'))
  }, id)
  await page.locator('.ws-document .tiptap').getByText(text, { exact: true }).waitFor()
}

async function expectDraftLocks(page, ...ids) {
  await waitForAsync(page, async ids => {
    const locks = (await navigator.locks.query()).held.filter(lock => lock.name.startsWith('thinkflow-workspace/'))
    return locks.length === ids.length && ids.every(id => locks.some(lock => lock.name.includes('/draft/' + id + '/')))
  }, ids)
}

async function draftInAnotherTab(page, id, suffix) {
  const tab = await page.context().newPage()
  tab.setDefaultTimeout(8000)
  await tab.route('**/api/pages/' + id + '/content', route => route.abort(), { times: 1 })
  await tab.goto('/p/' + id)
  await tab.locator('.ws-document .tiptap[contenteditable=true] p').first().click()
  await tab.keyboard.press('End')
  await tab.keyboard.insertText(suffix)
  await tab.getByRole('button', { name: '重试保存' }).waitFor()
  return tab
}

// Only hold the second prefix scan (others), after Writer.open has chosen its
// session. Delay event delivery rather than locking out IndexedDB writes.
async function holdDraftList(page, id, fail) {
  await page.evaluate(({ id, fail }) => {
    const open = IDBObjectStore.prototype.openCursor
    let scans = 0
    IDBObjectStore.prototype.openCursor = function(range, ...args) {
      const cursor = open.call(this, range, ...args)
      if (range?.lower?.endsWith?.('/draft/' + id + '/') && ++scans === 2) {
        IDBObjectStore.prototype.openCursor = open
        const tx = this.transaction
        tx.addEventListener(fail ? 'abort' : 'complete', event => {
          event.stopImmediatePropagation()
          window.releaseDraftList = () => tx.dispatchEvent(new Event(event.type))
        }, { once: true })
        if (fail) tx.abort()
      }
      return cursor
    }
  }, { id, fail })
}

for (const fail of [false, true]) {
  const scenario = fail ? '失败' : '迟到'
  test('草稿列表' + scenario + '时不显示或另存上一页的草稿，当前页仍能保存', async t => {
    const { page, api, id, button, append, saved, server } = await fixture(t, '甲')
    const other = await api('pages', 'POST', { title: randomUUID(), doc: doc('乙') })
    await Promise.all(['一', '二'].map(text => draftInAnotherTab(page, id, text)))
    await page.reload()
    const recover = button('找回其他草稿')
    await recover.click()
    const rows = page.locator('.ws-draft')
    assert.equal(await rows.count(), 2)
    if (fail) await button('关闭').click()

    await holdDraftList(page, other.id, fail)
    await navigate(page, other.id, '乙')
    await page.waitForFunction(() => !!window.releaseDraftList)
    if (fail) {
      await page.evaluate(() => window.releaseDraftList())
      await page.getByRole('alert').filter({ hasText: '草稿' }).waitFor()
    }
    // Exercise a leaked action even when the dialog was closed before navigation.
    const entry = await recover.isVisible()
    if (entry && !await page.getByRole('dialog').isVisible()) await recover.click()
    const copy = rows.getByRole('button', { name: '另存为新页' }).first()
    let creates = 0
    await page.route('**/api/pages', route => {
      if (route.request().method() !== 'POST') return route.continue()
      creates++
      return route.abort()
    })
    if (await copy.isVisible() && await copy.isEnabled()) {
      await Promise.all([page.waitForRequest('**/api/pages'), copy.click()])
    }
    assert.equal(creates, 0, '乙页不得发出甲页草稿的另存请求')
    assert.equal(entry, false)
    assert.equal(await page.locator('.ws-draft').count(), 0)
    assert.equal(await page.getByRole('dialog').count(), 0)
    await append('本页修改')
    await saved()
    await server(['乙本页修改'], 2, other.id)
    await server(['甲'], 1)
    if (!fail) {
      await navigate(page, id, '甲')
      await recover.click()
      await page.evaluate(() => window.releaseDraftList())
      await rows.first().getByRole('button', { name: '在原页继续编辑' }).click()
      await page.getByText(/另一窗口正在编辑此草稿/).waitFor()
      assert.equal(await rows.count(), 2)
    }
  })

  test('草稿列表' + scenario + '时接续的草稿无需再次输入即可自动保存', async t => {
    const { page, api, saved, server } = await fixture(t, '甲')
    const other = await api('pages', 'POST', { title: randomUUID(), doc: doc('乙') })
    const tab = await draftInAnotherTab(page, other.id, '待提交')
    await tab.close()
    await holdDraftList(page, other.id, fail)
    await navigate(page, other.id, '乙待提交')
    await page.waitForFunction(() => !!window.releaseDraftList)
    if (fail) await page.evaluate(() => window.releaseDraftList())
    await saved()
    await server(['乙待提交'], 2, other.id)
    if (!fail) await page.evaluate(() => window.releaseDraftList())
  })
}

test('草稿另存回执迟到时不覆盖后续导航', async t => {
  const { page, api, id, button, editor, server } = await fixture(t, '甲')
  const other = await api('pages', 'POST', { title: randomUUID(), doc: doc('乙') })
  await draftInAnotherTab(page, id, '草稿')
  await page.reload()
  await button('找回其他草稿').click()
  const copy = await pausePost(page, 'pages', () => button('另存为新页').click(),
    () => navigate(page, other.id, '乙'))
  const { title } = await api('pages/' + copy.id)
  await page.locator('.ws-page-link').getByText(title, { exact: true }).waitFor()
  await page.locator('.ws-document[aria-busy=false]').waitFor()
  assert.equal(new URL(page.url()).pathname, '/p/' + other.id)
  assert.equal(await editor.textContent(), '乙')
  await server(['甲草稿'], 1, copy.id)
})

test('切页释放干净草稿锁，后台保存完成后再释放未确认页面', async t => {
  const { page, api, id, path, append, server } = await fixture(t, '甲')
  const other = await api('pages', 'POST', { title: randomUUID(), doc: doc('乙') })
  await navigate(page, other.id, '乙')
  await expectDraftLocks(page, other.id)
  await navigate(page, id, '甲')
  await expectDraftLocks(page, id)
  const pending = Promise.withResolvers()
  await page.route('**/api/' + path + '/content', route => pending.resolve(route), { times: 1 })
  await Promise.all([page.waitForRequest('**/api/' + path + '/content'), append('修改')])
  const route = await pending.promise
  try {
    await navigate(page, other.id, '乙')
    await expectDraftLocks(page, id, other.id)
  } finally { await route.continue() }
  await expectDraftLocks(page, other.id)
  await server(['甲修改'], 2)
  await page.context().setOffline(true)
  await navigate(page, id, '甲修改')
  await append('离线')
  await navigate(page, other.id, '乙')
  await expectDraftLocks(page, id, other.id)
  await navigate(page, id, '甲修改离线')
  await expectDraftLocks(page, id)
})

test('直达正文与目录并发读取，目录拒绝时不打开缓存，后续导航优先', async t => {
  const { page, api, path, editor } = await fixture(t, '原页面')
  const other = await api('pages', 'POST', { title: randomUUID(), doc: doc('后续导航') })
  const pending = Promise.withResolvers()
  await page.route('**/api/pages', route => pending.resolve(route), { times: 1 })
  await Promise.all([page.waitForResponse('**/api/' + path), page.reload()])
  const directory = await pending.promise
  await directory.fulfill({ status: 403, json: { message: '无权读取目录' } })
  await page.getByText('无权读取目录').waitFor()
  assert.equal(await editor.count(), 0)
  const delayed = Promise.withResolvers()
  await page.route('**/api/pages', route => delayed.resolve(route), { times: 1 })
  await Promise.all([page.waitForResponse('**/api/' + path), page.reload()])
  await navigate(page, other.id, '后续导航')
  await (await delayed.promise).continue()
  await page.locator('.ws-page-link[aria-current=page]').waitFor()
  assert.equal(await editor.textContent(), '后续导航')
  assert.equal(new URL(page.url()).pathname, '/p/' + other.id)
})

// Keep the network and the cache independently controllable. In particular,
// navigator.onLine stays true when a PUT fails after editing.
async function failDraftStorage(page, id) {
  await page.evaluate(id => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function(value, key) {
      if (String(key).includes('/draft/' + id + '/'))
        throw new DOMException('配额已满', 'QuotaExceededError')
      return put.call(this, value, key)
    }
  }, id)
}

async function downloadText(page) {
  const [download] = await Promise.all([
    page.waitForEvent('download'), page.getByRole('button', { name: '下载草稿', exact: true }).click(),
  ])
  const data = JSON.parse(await readFile(await download.path(), 'utf8'))
  return data.doc.content[0].content[0].text
}

async function doubleFailure({ page, id, path, append, button }) {
  await failDraftStorage(page, id)
  await page.route('**/api/' + path + '/content', route => route.abort('failed'))
  await append('最后一笔')
  await button('重试保存').waitFor()
}

test('本机和网络都失败时，真实提示末笔未保存并可下载', async t => {
  const f = await fixture(t, '原文')
  await doubleFailure(f)
  await f.server(['原文'], 1)
  assert.equal(await downloadText(f.page), '原文最后一笔')
  assert.match(await f.page.locator('.ws-status').innerText(), /最新修改尚未保存/)
  assert(await f.page.evaluate(() => !dispatchEvent(new Event('beforeunload', {cancelable: true}))))
  await f.page.unroute('**/api/' + f.path + '/content')
  await f.button('重试保存').click()
  await f.saved()
  await f.server(['原文最后一笔'], 2)
  assert(await f.page.evaluate(() => dispatchEvent(new Event('beforeunload', {cancelable: true}))))
})

test('服务器确认后本机更新失败，只提示离线副本未更新', async t => {
  const { page, id, append, saved, server } = await fixture(t, '原文')
  await page.evaluate(id => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function(value, key) {
      if (String(key).endsWith('/page/' + id)) throw new DOMException('配额已满', 'QuotaExceededError')
      return put.call(this, value, key)
    }
  }, id)
  await append('服务端确认')
  await saved()
  await server(['原文服务端确认'], 2)
  const notice = page.locator('.ws-notice[role=alert]')
  await notice.waitFor()
  assert.match(await notice.innerText(), /离线副本未更新/)
  assert.doesNotMatch(await notice.innerText(), /请立即下载|尚未保存/)
  if (timing) assert.deepEqual(await marks(page), [
    ['edit',1,0], ['draft',1,0], ['checkpoint',1,1], ['send',1,1], ['ack',1,1], ['failed-cache',1,1],
  ])
  assert(await page.evaluate(() => dispatchEvent(new Event('beforeunload', {cancelable: true}))))
})

test('旧回执不能确认本机写入失败的新输入', async t => {
  const { page, path, id, append, button, server, saved } = await fixture(t, '甲')
  const first = Promise.withResolvers()
  const url = '**/api/' + path + '/content'
  const puts = observePuts(page, path)
  await page.route(url, route => first.resolve(route), {times: 1})
  await append('乙')
  const held = await first.promise
  const ack = await held.fetch()
  assert.equal(ack.status(), 200)
  // Fail after the put request succeeds but before the transaction commits.
  await page.evaluate(id => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function(value, key) {
      const request = put.call(this, value, key)
      if (String(key).includes('/draft/' + id + '/'))
        request.addEventListener('success', () => this.transaction.abort())
      return request
    }
    const status = document.querySelector('.ws-status')
    window.falseSave = false
    const observer = new MutationObserver(() => {
      if (['已保存到服务器','草稿已存本机'].includes(status.textContent)) window.falseSave = true
    })
    observer.observe(status, {subtree:true, childList:true, characterData:true})
    window.endWatch = () => { observer.disconnect(); return window.falseSave }
  }, id)
  await append('丙')
  await button('下载草稿').waitFor()
  await page.route(url, route => route.abort('failed'), {times:1})
  await held.fulfill({ response: ack })
  await button('重试保存').waitFor()
  await server(['甲乙'], 2)
  assert.equal(await downloadText(page), '甲乙丙')
  assert.match(await page.locator('.ws-status').innerText(), /最新修改尚未保存/)
  assert.equal(await page.evaluate(() => window.endWatch()), false)
  const beforeRetry = [
    ['edit',1,0], ['draft',1,0], ['checkpoint',1,1], ['send',1,1],
    ['edit',2,0], ['failed-draft',2,0], ['ack',1,1], ['failed-cache',2,1],
    ['failed-checkpoint',2,2], ['send',2,2], ['failed-send',2,2],
  ]
  if (timing) assert.deepEqual(await marks(page), beforeRetry)
  await button('重试保存').click()
  await saved()
  await server(['甲乙丙'], 3)
  const keys = puts.map(req => req.postDataJSON().key)
  assert(keys.length === 3 && keys[0] && keys[1] && keys[0] !== keys[1] && keys[1] === keys[2])
  if (timing) assert.deepEqual(await marks(page), [
    ...beforeRetry, ['failed-checkpoint',2,3], ['send',2,3], ['ack',2,3], ['cache',2,3],
  ])
})

test('保存计时默认关闭，诊断监听器抛错时仍能保存', async t => {
  const { page, append, saved, server } = await fixture(t, '甲')
  await page.evaluate(() => {
    window.countMarks = 0
    window.__thinkflowSaveMark = () => { window.countMarks++; throw Error('listener') }
  })
  await append('乙')
  await saved()
  await server(['甲乙'], 2)
  assert.equal(await page.evaluate(() => window.countMarks), timing ? 6 : 0)
})

if (timing) test('排队的本机事务只确认自己的快照，切页后区分同序号的输入', async t => {
  const {page, api, id, append, server, saved} = await fixture(t, '甲')
  const other = await api('pages', 'POST', {title:randomUUID(), doc:doc('乙')})
  // Hold delivery of completion, with the real transaction already closed.
  await page.context().setOffline(true)
  await page.evaluate(id => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function(value, key) {
      if (String(key).includes('/draft/' + id + '/')) {
        IDBObjectStore.prototype.put = put
        const tx = this.transaction
        tx.addEventListener('complete', event => {
          event.stopImmediatePropagation()
          window.resumeDraft = () => tx.dispatchEvent(new Event('complete'))
        }, {once:true})
      }
      return put.call(this, value, key)
    }
  }, id)
  await append('一')
  await page.waitForFunction(() => !!window.resumeDraft)
  await append('二')
  await page.evaluate(() => window.resumeDraft())
  await page.locator('.ws-status').getByText('草稿已存本机', {exact:true}).waitFor()
  const queued = [['edit',1,0], ['edit',2,0], ['draft',1,0], ['draft',2,0]]
  assert.deepEqual(await marks(page), queued)
  await page.context().setOffline(false)
  await saved()
  await server(['甲一二'], 2)
  assert.deepEqual(await marks(page), [
    ...queued, ['checkpoint',2,1], ['send',2,1], ['ack',2,1], ['cache',2,1],
  ])
  const writer = await page.evaluate(() => window.saveEvents.splice(0)[0].writer)
  await navigate(page, other.id, '乙')
  await append('三')
  await saved()
  await server(['乙三'], 2, other.id)
  assert.deepEqual(await marks(page), [
    ['edit',1,0], ['draft',1,0], ['checkpoint',1,1], ['send',1,1], ['ack',1,1], ['cache',1,1],
  ])
  assert.notEqual(await page.evaluate(() => window.saveEvents[0].writer), writer)
})

if (timing) test('诊断仅在验证版本、新页头和实例后确认原请求', async t => {
  const { page, path, append, button, server, api } = await fixture(t, '甲')
  const url = '**/api/' + path
  const puts = observePuts(page, path)
  await page.route(url + '/content', route => {
    return route.fulfill({json:puts.length === 1 ? {version:3} : {version:2, headVersion:3}})
  })
  await append('乙')
  await button('重试保存').waitFor()
  const head = await api(path)
  await page.route(url, route => route.fulfill({json:{...head, version:3, instanceId:randomUUID()}}), {times:1})
  await page.route(url, route => route.fulfill({json:head}), {times:1})
  await Promise.all([page.waitForResponse(url), button('重试保存').click()])
  await button('重试保存').waitFor()
  await button('重试保存').click()
  await button('重新登录').waitFor()
  const keys = puts.map(req => req.postDataJSON().key)
  assert(keys.length === 3 && keys[0] && new Set(keys).size === 1)
  await server(['甲'], 1)
  assert.deepEqual(await marks(page), [
    ['edit',1,0], ['draft',1,0], ['checkpoint',1,1], ['send',1,1], ['failed-send',1,1],
    ['checkpoint',1,2], ['send',1,2], ['failed-send',1,2],
    ['checkpoint',1,3], ['send',1,3], ['failed-send',1,3],
  ])
})

test('后台页退出与删除上级目录前列出未保存内容，取消后可找回', async t => {
  const f = await fixture(t, '原文')
  const { page, api, id, button, path } = f
  const title = '目录' + randomUUID()
  const parent = await api('pages', 'POST', {title})
  await api(path, 'PATCH', { parentId: parent.id })
  const sourceTitle = (await api(path)).title
  await page.reload()
  await f.ready()
  await doubleFailure(f)
  const destructive = []
  page.on('request', r => {
    if (r.url().endsWith('/api/logout') || r.method() === 'DELETE') destructive.push(r.url())
  })
  const prompts = []
  page.on('dialog', async dialog => {
    prompts.push(dialog.message())
    if (prompts.length === 1) await dialog.dismiss()
    else await dialog.accept()
  })
  const leave = () => page.evaluate(id => {
    history.pushState({}, '', '/p/' + id)
    dispatchEvent(new PopStateEvent('popstate'))
  }, parent.id)
  await leave()
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /未保存/)
  assert.equal(new URL(page.url()).pathname, '/p/' + id)
  await leave()
  await page.locator('.ws-doc-heading').getByText(title, {exact:true}).waitFor()
  assert.equal(prompts.length, 2)
  assert(await page.evaluate(() => !dispatchEvent(new Event('beforeunload', {cancelable: true}))))
  const dialog = page.getByRole('dialog')
  await button('更多操作').click()
  await button('工作区设置').click()
  await button('退出登录').click()
  await dialog.getByText(/未保存/).first().waitFor()
  assert((await dialog.innerText()).includes(sourceTitle))
  assert.equal(await dialog.getByRole('button', {name:'退出登录',exact:true}).isEnabled(), false)
  await dialog.getByText('取消', {exact:true}).click()
  const sidebar = page.locator('.ws-sidebar')
  await sidebar.getByRole('button', { name:title, exact:true }).hover()
  await button('管理「' + title + '」').click()
  await button('移到回收站').click()
  await dialog.getByText(/未保存/).first().waitFor()
  assert((await dialog.innerText()).includes(sourceTitle))
  assert.equal(await dialog.getByRole('button', {name:'移到回收站'}).isEnabled(), false)
  await dialog.getByText('取消', {exact:true}).click()
  assert.deepEqual(destructive, [])
  // Even the recent-page preference may fail once the quota is exhausted.
  await page.evaluate(() => {
    Storage.prototype.setItem = () => { throw new DOMException('配额已满', 'QuotaExceededError') }
  })
  await button('返回处理').click()
  await f.editor.getByText('原文最后一笔').waitFor()
  assert.equal(await downloadText(page), '原文最后一笔')
})

test('离线存储空间恢复后可手动补存最后一笔，无需再输入', async t => {
  const { page, button, id, append, server, editor, ready } = await fixture(t, '原文')
  await page.evaluate(() => { window.originalPut = IDBObjectStore.prototype.put })
  await failDraftStorage(page, id)
  await page.context().setOffline(true)
  await append('末笔')
  await button('下载草稿').waitFor()
  await page.evaluate(() => { IDBObjectStore.prototype.put = window.originalPut })
  await button('重试本机保存').click()
  await page.locator('.ws-status').getByText('草稿已存本机', { exact: true }).waitFor()
  assert(await page.evaluate(() => dispatchEvent(new Event('beforeunload', {cancelable: true}))))
  await page.context().setOffline(false)
  await page.reload()
  await ready()
  assert.equal(await editor.textContent(), '原文末笔')
  await page.locator('.ws-status').getByText('已保存到服务器', { exact: true }).waitFor()
  await server(['原文末笔'], 2)
})

for (const status of [400, 413]) {
  test('补丁改全文时检查点失败，阻止发送且丢失回执后重放同一请求 ' + status, async t => {
    const { page, button, id, path, append, server, saved, ready } = await fixture(t, '甲', '乙')
    await page.evaluate(id => {
      const put = IDBObjectStore.prototype.put
      window.rejectedKeys = []
      window.quotaFull = true
      IDBObjectStore.prototype.put = function(value, key) {
        if (window.quotaFull && String(key).includes('/draft/' + id + '/') && value.pending && !value.pending.patch) {
          window.rejectedKeys.push(value.pending.key)
          throw new DOMException('配额已满', 'QuotaExceededError')
        }
        return put.call(this, value, key)
      }
    }, id)
    const puts = observePuts(page, path)
    const url = '**/api/' + path + '/content'
    const first = Promise.withResolvers()
    await page.route(url, route => first.resolve(route), { times: 1 })
    await append('改')
    const held = await first.promise
    const patch = held.request().postDataJSON()
    assert.ok(patch.patch)
    await append('新增')
    await page.locator('.ws-status').getByText('正在保存', {exact:true}).waitFor()
    await held.fulfill({status, json:{message:'旧服务拒绝补丁'}})
    await button('重试保存').waitFor()
    assert.equal(puts.length, 1)
    await server(['甲', '乙'], 1)
    assert.equal(await downloadText(page), '甲改新增')
    await button('重试保存').click()
    await page.waitForFunction(() => window.rejectedKeys.length >= 2)
    await button('重试保存').waitFor()
    assert.equal(puts.length, 1)
    const rejected = await page.evaluate(() => {
      window.quotaFull = false
      return window.rejectedKeys
    })
    assert.notEqual(rejected[0], patch.key)
    assert.equal(new Set(rejected).size, 1)
    await loseReceipt(page, path, () => button('重试保存').click())
    await button('重试保存').waitFor()
    const full = puts[1].postDataJSON()
    assert.ok(full.doc && !full.patch)
    assert.equal(full.key, rejected[0])
    await server(['甲改', '乙'], 2)
    if (timing) assert.deepEqual(await marks(page), [
      ['edit',1,0], ['draft',1,0], ['checkpoint',1,1], ['send',1,1], ['edit',2,0], ['draft',2,0],
      ['failed-send',1,1], ['failed-checkpoint',2,2], ['failed-checkpoint',2,3],
      ['checkpoint',2,4], ['send',1,4], ['failed-send',1,4],
    ])
    // Rehydrate both the failed attempt and the newer edit from IndexedDB.
    await page.reload()
    await ready()
    await saved()
    assert.deepEqual(puts[2].postDataJSON(), full)
    await server(['甲改新增', '乙'], 3)
    if (timing) assert.deepEqual(await marks(page), [
      ['checkpoint',2,1], ['send',1,1], ['ack',1,1], ['cache',2,1],
      ['checkpoint',2,2], ['send',2,2], ['ack',2,2], ['cache',2,2],
    ])
  })
}

test('补丁断网后原样重试，遇到 409 保留两版且不转发全文', async t => {
  const { page, path, api, button, append, server, editor } = await fixture(t, '甲', '乙')
  const attempts = observePuts(page, path)
  await page.route('**/api/' + path + '/content', route => route.abort('failed'), { times: 1 })
  await append('本机')
  await button('重试保存').waitFor()
  assert.ok(attempts[0].postDataJSON().patch)
  await api(path + '/content', 'PUT', {
    baseVersion: 1, baseInstanceId: (await api(path)).instanceId, key: randomUUID(), doc: doc('另一窗口', '乙'),
  })
  await button('重试保存').click()
  await button('查看两个版本').waitFor()
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts[1].postDataJSON(), attempts[0].postDataJSON())
  if (timing) assert.deepEqual(await marks(page), [
    ['edit',1,0], ['draft',1,0], ['checkpoint',1,1], ['send',1,1], ['failed-send',1,1],
    ['checkpoint',1,2], ['send',1,2], ['failed-send',1,2],
  ])
  assert.equal(await editor.locator('p').first().textContent(), '甲本机')
  await server(['另一窗口', '乙'], 2)
})

test('退出请求已发出时保持弹窗，禁止关闭后继续输入', async t => {
  const { page, button } = await fixture(t, '退出前')
  const dialog = page.getByRole('dialog')
  const pending = Promise.withResolvers()
  await page.route('**/api/logout', route => pending.resolve(route), { times: 1 })
  await button('更多操作').click()
  await button('工作区设置').click()
  await button('退出登录').click()
  await dialog.getByRole('button', {name:'退出登录', exact:true}).click()
  const route = await pending.promise
  const response = await route.fetch()
  storageState = undefined
  try {
    assert.equal(response.status(), 204)
    await page.keyboard.press('Escape')
    assert(await dialog.isVisible())
    assert(await dialog.getByRole('button', {name:'取消', exact:true}).isDisabled())
  } finally { await route.fulfill({response}) }
  await page.getByRole('heading', {name:'登录文档工作区'}).waitFor()
})

test('退出后即使旧身份删除失败，离线刷新也不能打开原账号的目录', async t => {
  const { page, button } = await fixture(t, '旧账号的页面')
  await page.evaluate(() => {
    const remove = IDBObjectStore.prototype.delete
    IDBObjectStore.prototype.delete = function(key) {
      if (key === 'identity') throw new DOMException('写入失败', 'AbortError')
      return remove.call(this, key)
    }
  })
  await button('更多操作').click()
  await button('工作区设置').click()
  await button('退出登录').click()
  await page.getByRole('dialog').getByRole('button', {name:'退出登录', exact:true}).click()
  storageState = undefined
  await page.getByRole('heading', {name:'登录文档工作区'}).waitFor()
  // Fail only API requests so the production shell still loads with SW blocked.
  await page.route('**/api/**', route => route.abort('internetdisconnected'))
  await page.reload()
  const offline = page.getByRole('heading', {name:'暂时无法打开工作区'})
  await offline.or(page.locator('.ws-sidebar')).first().waitFor()
  assert.equal(await page.locator('.ws-sidebar').count(), 0)
  assert(await offline.isVisible())
})
