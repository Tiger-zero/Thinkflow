// Run only against a disposable workspace. Two different branches share a unique query.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password, '需要 E2E_ORIGIN、E2E_USER 和 E2E_PASSWORD')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
try {
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block' })
  context.setDefaultTimeout(10000)
  const post = async (path, data) => {
    const response = await context.request.post('/api/' + path, { data })
    assert.ok(response.ok(), path + ' ' + response.status())
    return response.json()
  }
  await post('login', { username, password })
  const term = 'ThinkFlow' + randomUUID().slice(0, 8)
  const note = randomUUID()
  const block = (type, ...content) => ({ type, content })
  const paragraph = { ...block('paragraph', { type: 'text', text: '前'.repeat(200) + term + ' 电控盒' }), attrs: { id: note } }
  const folder = await post('pages', { title: '安装与设备检查步骤 ' + randomUUID() })
  const bookTitle = '手册 ' + randomUUID()
  const book = await post('pages', {
    title: bookTitle, parentId: folder.id,
    doc: block('doc', block('table', block('tableRow', block('tableCell', paragraph)))),
  })
  const home = await post('pages', { title: term })
  const page = await context.newPage()
  const writes = []
  context.on('request', req => {
    if (req.method() !== 'GET' && new URL(req.url()).pathname.startsWith('/api/pages')) writes.push(req.url())
  })
  const dialog = page.getByRole('dialog', { name: '搜索工作区' })
  const input = dialog.getByRole('searchbox', { name: '搜索页名或正文' })
  const field = dialog.getByRole('combobox', { name: '匹配内容' })
  const root = dialog.getByRole('combobox', { name: /页面范围/ })
  const rows = dialog.getByRole('listbox').getByRole('option')
  const result = rows.getByText(bookTitle, { exact: true })
  async function query(change, filters) {
    const [response] = await Promise.all([page.waitForResponse('**/api/search?*'), change()])
    assert.equal(response.status(), 200)
    assert.deepEqual(Object.fromEntries(new URL(response.url()).searchParams), { q: term.toLowerCase(), ...filters })
  }
  const search = async () => {
    await page.keyboard.press('Control+k')
    await input.waitFor()
    assert(await input.evaluate(el => document.activeElement === el))
  }

  await page.goto('/p/' + book.id)
  await page.locator('.ws-document .tiptap td').waitFor()
  await page.getByRole('navigation', { name: '工作区页面' }).getByRole('button', { name: term, exact: true }).click()
  await page.waitForURL('/p/' + home.id)
  await search()
  await result.waitFor()
  await input.press('ArrowDown')
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  assert(await dialog.isVisible())
  assert.equal(new URL(page.url()).pathname, '/p/' + home.id)

  // A completed but delayed request must not replace results for a newer query.
  const slow = Promise.withResolvers()
  await page.route('**/api/search?*', route => slow.resolve(route), { times: 1 })
  await Promise.all([page.waitForRequest('**/api/search?*'), input.fill('old-' + randomUUID())])
  const held = await slow.promise
  await query(() => input.fill(term.toLowerCase()), {})
  await rows.getByText(/电控盒/).waitFor()
  await held.fulfill({ json: [] })
  await input.press('ArrowDown')
  const [tab] = await Promise.all([context.waitForEvent('page'), input.press('Control+Enter')])
  const link = '/p/' + book.id + '#b-' + note
  await tab.waitForURL(link)
  await tab.close()
  assert.equal(new URL(page.url()).pathname, '/p/' + home.id)
  await query(() => field.selectOption('title'), { scope: 'title' })
  await rows.getByText(term, { exact: true }).waitFor()
  assert.equal(await rows.count(), 1)
  await query(() => root.selectOption(folder.id), { scope: 'title', rootId: folder.id })
  await dialog.getByText('未找到相关页面').waitFor()
  await query(() => field.selectOption('body'), { scope: 'body', rootId: folder.id })
  await result.waitFor()
  assert.equal(await rows.count(), 1)
  await query(() => field.selectOption('all'), { rootId: folder.id })
  await result.waitFor()
  await input.fill('')
  await dialog.getByRole('heading', { name: '最近文档' }).waitFor()
  assert.equal(await rows.count(), 1)
  assert.equal(await result.count(), 1)
  await dialog.getByRole('button', { name: '关闭' }).click()
  await dialog.waitFor({ state: 'hidden' })

  await search()
  await context.setOffline(true)
  await input.fill(term.toLowerCase())
  await dialog.getByText(/仅搜索本机已缓存/).waitFor()
  await rows.getByText(/电控盒/).waitFor()
  await page.setViewportSize({ width: 360, height: 720 })
  await root.selectOption(folder.id)
  await result.waitFor()
  assert.equal(await rows.count(), 1)
  assert(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), '窄屏下长页名不能挤出弹窗')
  await field.selectOption('title')
  await dialog.getByText('未找到相关页面').waitFor()
  await field.selectOption('body')
  await result.waitFor()
  await input.press('Enter')
  await page.waitForURL(link)
  await page.locator('.ws-document .tiptap td').waitFor()
  await context.setOffline(false)
  await page.setViewportSize({ width: 1320, height: 850 })

  // A login failure is never a reason to reveal previously cached search hits.
  await search()
  await page.route('**/api/search?*', route => route.fulfill({
    status: 401, json: { message: '请重新登录' },
  }), { times: 1 })
  await input.fill(term)
  await dialog.getByRole('alert').filter({ hasText: '请重新登录' }).waitFor()
  assert.equal(await result.count(), 0)
  await page.goBack()
  await dialog.waitFor({ state: 'hidden' })
  await page.waitForURL('/p/' + home.id)
  assert.deepEqual(writes, [])
  console.log('PASS 最近页、输入法、过期响应、新标签、认证失败、在线和窄屏离线范围筛选及定位均未写入正文')
} finally {
  await browser.close()
}
