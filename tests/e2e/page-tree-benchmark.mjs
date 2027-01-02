// Two fresh, disposable loopback instances. The benchmark leaves the trees in
// their private databases so subsequent runs cannot include recycled pages.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

const { E2E_BASELINE_ORIGIN, E2E_ORIGIN, E2E_USER: username, E2E_PASSWORD: password } = process.env
const rounds = Number(process.env.E2E_ROUNDS || 40)
const sites = [
  { name: 'baseline', url: E2E_BASELINE_ORIGIN, legacy: true },
  { name: 'go', url: E2E_ORIGIN, legacy: false },
]
assert(username && password && Number.isSafeInteger(rounds) && rounds >= 4 && rounds % 2 === 0)
assert.notEqual(sites[0].url, sites[1].url)
for (const { url } of sites) {
  const u = new URL(url)
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && url === u.origin)
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const report = { chromium: browser.version(), rounds, samples: {} }

async function prepare(site) {
  const context = await browser.newContext({ baseURL: site.url, viewport: { width: 1440, height: 900 } })
  const login = await context.request.post('/api/login', { data: { username, password }, maxRedirects: 0 })
  assert.equal(login.status(), 200)
  const cookie = (await context.cookies()).map(c => c.name + '=' + c.value).join('; ')
  const request = async (method, path, body) => {
    const response = await fetch(site.url + '/api/pages' + path, {
      method, headers: { cookie, 'Content-Type': 'application/json' }, redirect: 'error',
      body: JSON.stringify(body),
    })
    assert.equal(response.status, method === 'POST' ? 201 : 200)
    return response.json()
  }
  site.list = () => request('GET', '')
  assert.equal((await site.list()).length, 0, '请使用两个全新的独立测试账号')
  site.create = async (title, parentId) => (await request('POST', '', { title, parentId })).id
  site.patch = (id, data) => request('PATCH', '/' + id, data)
  site.context = context
  site.ids = []
}

// Alternate the order of the two builds. Each pair of actions restores the
// initial order, including the six unmeasured warm-up actions.
async function measure(name, action) {
  const samples = { baseline: [], go: [] }
  for (let i = 0; i < rounds + 6; i++) {
    for (const site of (i % 4 < 2 ? sites : sites.toReversed())) {
      const ms = await action(site, i % 2 === 0)
      if (i >= 6) samples[site.name].push(+ms.toFixed(3))
    }
  }
  report.samples[name] = samples
  console.error('OK', name)
}

async function timed(action) {
  const start = performance.now()
  await action()
  return performance.now() - start
}

// Verify every intermediate state, including the outward half of each pair.
// Keep the verification read outside the PATCH timer.
async function moveLast(site, move, parentId, position) {
  const { ids, patch, legacy } = site
  const id = ids.at(-1)
  const body = legacy ? { parentId, position } : { move }
  const ms = await timed(() => patch(id, body))
  const group = (await site.list()).filter(p => p.parentId === parentId)
  assert.equal(group[position]?.id, id)
  return ms
}

// Time the production React menu action through the changed sidebar DOM.
// Exclude navigation, menu opening, and Playwright locator overhead.
async function menuStep(site, up) {
  const page = site.page
  const source = page.locator('.ws-row').filter({ has: page.locator('[title="页 99"]') })
  await source.hover()
  await source.getByRole('button', { name: '管理「页 99」' }).click()
  const button = source.getByRole('button', { name: up ? '上移' : '下移', exact: true })
  await button.click({ trial: true })
  return button.evaluate((el, up) => new Promise((resolve, reject) => {
    const nav = el.closest('nav')
    const observer = new MutationObserver(() => {
      const a = nav.querySelector('[title="页 99"]'), b = nav.querySelector('[title="页 98"]')
      if (a && b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) === up) {
        observer.disconnect()
        clearTimeout(timer)
        resolve(performance.now() - start)
      }
    })
    const timer = setTimeout(() => { observer.disconnect(); reject(Error('页面树顺序未更新')) }, 10000)
    observer.observe(nav, { subtree: true, childList: true })
    const start = performance.now()
    el.click()
  }), up)
}

async function check(site) {
  const pages = await site.list()
  assert.deepEqual(pages.filter(p => p.parentId === site.parent).map(p => p.id), site.ids)
  assert.equal(pages.length, site.ids.length + 2)
}

try {
  for (const site of sites) await prepare(site)
  for (const n of [100, 1000]) {
    for (const site of sites) {
      site.parent ??= await site.create('目录')
      site.other ??= await site.create('归档')
      while (site.ids.length < n) site.ids.push(await site.create('页 ' + site.ids.length, site.parent))
      await check(site)
    }
    if (n === 100) {
      for (const site of sites) {
        site.page = await site.context.newPage()
        await site.page.goto('/p/' + site.parent)
        await site.page.locator('.tiptap[contenteditable=true]').waitFor()
      }
      await measure('sidebar100', menuStep)
      for (const site of sites) {
        await site.page.close()
        await check(site)
      }
    }
    await measure('step' + n, (site, up) =>
      moveLast(site, { kind: up ? 'up' : 'down' }, site.parent, up ? n - 2 : n - 1))
    await measure('span' + n, (site, first) =>
      moveLast(site, {
        kind: first ? 'before' : 'after',
        targetId: first ? site.ids[0] : site.ids.at(-2),
      }, site.parent, first ? 0 : n - 1))
    await measure('inside' + n, (site, out) => {
      const targetId = out ? site.other : site.parent
      return moveLast(site, { kind: 'inside', targetId }, targetId, out ? 0 : n - 1)
    })
    for (const site of sites) await check(site)
    // Eight clients click "up" from the same view. Check how many steps
    // actually committed before restoring the starting order outside the timer.
    await measure('concurrent8x' + n, async site => {
      const { ids, parent, legacy, patch } = site
      const id = ids.at(-1)
      const body = legacy ? { parentId: parent, position: n - 2 } : { move: { kind: 'up' } }
      const ms = await timed(() => Promise.all(Array.from({ length: 8 }, () => patch(id, body))))
      const pages = (await site.list()).filter(p => p.parentId === parent)
      assert.equal(pages.length, n)
      assert.equal(pages.findIndex(p => p.id === id), n - 1 - (legacy ? 1 : 8))
      await patch(id, { position: n - 1 })
      return ms
    })
    for (const site of sites) await check(site)
  }
  console.log(JSON.stringify(report))
} finally {
  await browser.close()
}
