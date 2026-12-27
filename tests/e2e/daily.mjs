// Run against a production build with a fresh disposable account. Creates two daily notes.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password, '需要 E2E_ORIGIN、E2E_USER 和 E2E_PASSWORD')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const desktop = { width: 1440, height: 900 }
const context = await browser.newContext({ baseURL, viewport: desktop, timezoneId: 'Asia/Shanghai' })
context.setDefaultTimeout(10000)
const errors = []
context.on('weberror', error => errors.push(error.error()))
const button = (root, name) => root.getByRole('button', { name, exact: true })
const sidebar = tab => tab.locator('.ws-sidebar')
const editor = tab => tab.locator('.ws-document .tiptap')
const heading = (tab, title) => tab.locator('.ws-doc-heading').getByText(title, { exact: true })
const days = ['', '', '2200-04-05']
let original
const date = offset => days[offset]
const zone = async value => {
  const response = await context.request.put('/api/timezone', {
    headers: {'X-Thinkflow-Workspace': original.userId + '/' + original.instanceId},
    data: {timeZone:value},
  })
  assert.equal(response.status(), 200)
  return (await response.json()).date
}
const setDay = async offset => {
  // These two time zones are 26 hours apart and always have different dates.
  days[offset] = await zone(offset ? 'Pacific/Kiritimati' : 'Etc/GMT+12')
}
async function today(tab, mobile = false) {
  if (mobile) await button(tab, '更多操作').click()
  const response = tab.waitForResponse(r => r.url().endsWith('/api/pages/today'))
  await button(mobile ? tab.locator('.ws-more') : sidebar(tab), '今日速记').click()
  return response
}
async function opened(tab, title) {
  await heading(tab, title).waitFor()
  await editor(tab).waitFor()
  return tab.url()
}

try {
  assert((await context.request.post('/api/login', { data: { username, password } })).ok())
  original = await (await context.request.get('/api/page-settings')).json()
  await setDay(0)
  const tabs = await Promise.all([context.newPage(), context.newPage()])
  await Promise.all(tabs.map(async tab => {
    // While online, a wrong device clock cannot select a different date.
    await tab.clock.setFixedTime(new Date('2199-01-01T00:05:00Z'))
    await tab.goto('/')
    await tab.locator('main').waitFor()
  }))
  const results = await Promise.all(tabs.map(tab => today(tab)))
  assert.deepEqual(results.map(r => r.status()).sort(), [200, 201])
  const [url, otherURL] = await Promise.all(tabs.map(tab => opened(tab, date(0))))
  assert.equal(url, otherURL)
  const [page, other] = tabs
  await other.close()
  assert.deepEqual(await editor(page).locator('h2').allTextContents(), ['今日重点', '待办清单', '今日回顾'])
  console.log('PASS 两个标签页按账号时区并发打开同一个日期页，忽略错误设备时间')

  const task = editor(page).getByRole('checkbox')
  const saved = page.waitForResponse(r => r.url().endsWith('/content') && r.request().method() === 'PUT')
  await task.check()
  assert.equal((await saved).status(), 200)
  const title = '回顾 ' + date(0)
  const dialog = page.getByRole('dialog')
  await button(page, '更多操作').click()
  await button(page.locator('.ws-more'), '重命名').click()
  await dialog.getByLabel('页面名称').fill(title)
  await button(dialog, '确定').click()
  await heading(page, title).waitFor()

  await setDay(1)
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal((await today(page, true)).status(), 201)
  assert.notEqual(await opened(page, date(1)), url)
  assert.equal(await task.isChecked(), false)
  await page.setViewportSize(desktop)
  await setDay(0)
  assert.equal((await today(page)).status(), 200)
  assert.equal(await opened(page, title), url)
  assert(await task.isChecked())
  console.log('PASS 手机跨日新建，返回原日期保留改名和已勾选的待办')

  const row = sidebar(page).locator('.ws-row').filter({ has: button(page, title) })
  await row.hover()
  await button(row, '管理「' + title + '」').click()
  await button(row, '移到回收站').click()
  await button(dialog, '移到回收站').click()
  await row.waitFor({ state: 'hidden' })
  assert.equal((await today(page)).status(), 409)
  await page.getByRole('alert').filter({ hasText: '已在回收站，请先恢复' }).waitFor()
  await button(sidebar(page), '回收站').click()
  await button(dialog.locator('.ws-list > div').filter({ hasText: title }), '恢复页面').click()
  await button(dialog,'确认恢复').click()
  await row.waitFor()
  await button(dialog, '关闭').click()
  assert.equal((await today(page)).status(), 200)
  assert.equal(await opened(page, title), url)
  assert(await task.isChecked())
  console.log('PASS 已回收的速记提示先恢复，恢复后仍打开原页')

  await button(sidebar(page),date(1)).click()
  await opened(page, date(1))
  await page.clock.setFixedTime(new Date(date(0) + 'T12:05:00Z'))
  const requests = []
  page.on('request', r => {
    if (r.method() === 'POST' && /\/api\/pages(\/today)?$/.test(r.url())) requests.push(r.url())
  })
  await context.setOffline(true)
  await page.getByText('离线模式 · 可继续编辑已访问的页面').waitFor()
  await button(sidebar(page), '今日速记').click()
  assert.equal(await opened(page,title), url)
  assert(await task.isChecked())
  console.log('PASS 离线可打开同一站点已缓存的当日速记，无写入')
  await page.clock.setFixedTime(new Date(date(2) + 'T12:05:00Z'))
  await button(sidebar(page), '今日速记').click()
  await page.getByRole('alert').filter({ hasText: '今日速记需要联网' }).waitFor()
  assert.equal(await button(sidebar(page), date(2)).count(), 0)
  await context.setOffline(false)
  await page.getByText('离线模式 · 可继续编辑已访问的页面').waitFor({ state: 'hidden' })
  const pages = await (await context.request.get('/api/pages')).json()
  const notes = pages.map(p => p.title).filter(t => [date(0), title, date(1), date(2)].includes(t))
  assert.deepEqual(notes.sort(), [date(1), title])
  assert.equal(page.url(), url)
  assert.deepEqual(requests, [])
  assert.deepEqual(errors, [])
  console.log('PASS 离线提示联网，未发起新建请求或切换当前页')
} finally {
  if (original) await zone(original.timeZone).catch(() => {})
  await browser.close()
}
