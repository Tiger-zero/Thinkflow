// Run against a production build with a disposable account. Set E2E_TEMPLATE_COPY=1 or 0
// to require a specific server capability, or omit it to exercise the advertised path.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
const expectedCopy = process.env.E2E_TEMPLATE_COPY
if (expectedCopy !== undefined) assert.match(expectedCopy, /^[01]$/)
assert(baseURL && username && password, '需要 E2E_ORIGIN、E2E_USER 和 E2E_PASSWORD')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const page = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
const errors = []
page.on('pageerror', error => errors.push(String(error)))
const sidebar = page.locator('.ws-sidebar')
const editor = page.locator('.ws-document .tiptap')
const outline = page.getByLabel('页内大纲')
const button = (root, name) => root.getByRole('button', { name, exact: true })
const link = title => button(sidebar, title)
const opened = async title => {
  await page.locator('.ws-doc-heading').getByText(title, { exact: true }).waitFor()
  await editor.waitFor()
}
async function snapshot(id) {
  const response = await page.request.get('/api/pages/' + id)
  assert.equal(response.status(), 200)
  return response.json()
}
async function prepare(title, template, parent, source) {
  if (parent) {
    await link(parent).hover()
    await button(sidebar, '在「' + parent + '」下新建子页').click()
  } else await button(sidebar, '新建页面').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('页面名称').fill(title)
  const select = dialog.getByRole('combobox', { name: '页面模板' })
  assert.equal(await select.inputValue(), '')
  await select.selectOption({ label: template })
  if (source) await dialog.getByRole('combobox', { name: '来源页面' }).selectOption(source.id)
  return dialog
}
const pagesPath = '/api/pages', copyPath = '/api/pages/from-template'
const pageRoute = url => url.pathname === pagesPath || url.pathname === copyPath
async function create(title, template, parent) {
  const dialog = await prepare(title, template, parent)
  const sent = page.waitForRequest(r => r.method() === 'POST' && pageRoute(new URL(r.url())))
  await button(dialog, '创建').click()
  const request = await sent
  assert.equal(new URL(request.url()).pathname, pagesPath)
  assert.equal('doc' in request.postDataJSON(), template !== '空白页面')
  await opened(title)
  const result = await snapshot(new URL(page.url()).pathname.split('/').at(-1))
  assert.equal(result.title, title)
  return result
}

async function copyPage(source, fault, parent) {
  const title = (fault ? '重试副本 ' : '副本 ') + randomUUID().slice(0, 8)
  const me = await (await page.request.get('/api/me')).json()
  const enabled = me.capabilities?.templateCopyV1 === true
  if (expectedCopy !== undefined) assert.equal(me.capabilities?.templateCopyV1 ?? false, expectedCopy === '1')
  const posts = [], statuses = [], workspaces = [], paths = []
  let lists = 0, sourceBodyGets = 0, checkedBeforePost = false, switched = false
  // Count the whole operation, including selection, failed requests and retries.
  const observe = request => {
    if (request.method() !== 'GET') return
    const path = new URL(request.url()).pathname
    if (path === pagesPath + '/' + source.id) sourceBodyGets++
    if (path === '/api/me' && !posts.length) checkedBeforePost = true
  }
  page.on('request', observe)
  await page.route(pageRoute, async route => {
    const request = route.request()
    if (request.method() === 'POST') {
      paths.push(new URL(request.url()).pathname)
      workspaces.push(request.headers()['x-thinkflow-workspace'])
      posts.push(request.postDataJSON())
      const response = await route.fetch()
      statuses.push(response.status())
      if (posts.length === 1 && fault === 'receipt') return route.abort('failed')
      if (posts.length === 1 && fault === 'identity') {
        const result = await response.json()
        return route.fulfill({ response, json: { ...result, id: [result.id] } })
      }
      if (posts.length === 1 && fault === 'open') {
        const { id } = await response.json()
        await page.route('**/api/pages/' + id, r => r.abort('failed'), { times: 1 })
      }
      return route.fulfill({ response })
    }
    if (request.method() === 'GET' && posts.length && ++lists === 1 && fault === 'directory')
      return route.fulfill({ status: 503, json: { message: '暂时无法读取目录' } })
    return route.continue()
  })
  try {
    const dialog = await prepare(title, '使用已有页面', parent?.title, source)
    await button(dialog, '创建').click()
    if (fault) await dialog.getByRole('alert').waitFor()
    const retry = dialog.locator('form .ws-primary')
    if (fault === 'receipt') {
      // A rollout or rollback between attempts must not move an uncertain write to another endpoint.
      await page.route('**/api/me', async route => {
        const response = await route.fetch()
        const current = await response.json()
        switched = posts.length === 1
        await route.fulfill({ response, json: { ...current, capabilities: { templateCopyV1: !enabled } } })
      }, { times: 1 })
    }
    if (fault === 'identity') {
      // A malformed success may already have committed. Keep all original parameters frozen.
      assert.equal(await retry.innerText(), '重试创建')
      for (const name of ['页面名称', '页面模板', '来源页面']) assert(await dialog.getByLabel(name).isDisabled())
      page.once('dialog', prompt => prompt.dismiss())
      await button(dialog, '取消').click()
      await dialog.waitFor()
      for (const change of [{ id: randomUUID() }, { instanceId: randomUUID() }]) {
        await page.route('**/api/me', async route => {
          const response = await route.fetch()
          await route.fulfill({ response, json: { ...await response.json(), ...change } })
        }, { times: 1 })
        const checked = page.waitForResponse('**/api/me')
        await retry.click()
        await checked
        await dialog.getByRole('alert').filter({ hasText: '目录' }).waitFor()
        assert.equal(posts.length, 1)
      }
    }
    if (fault) await retry.click()
    await opened(title)
    const pages = await (await page.request.get('/api/pages')).json()
    const created = pages.filter(p => p.title === title)
    console.log(fault || 'copy', paths, statuses, '来源正文 GET', sourceBodyGets, '目录匹配页数', created.length)
    assert.equal(created.length, 1)
    assert.equal(created[0].parentId, parent?.id ?? null)
    assert.equal(new URL(page.url()).pathname, '/p/' + created[0].id)
    assert(checkedBeforePost, '首次创建前应在线核实账号和服务能力')
    if (fault === 'receipt') assert(switched, '重试前应再次核实账号和站点')
    assert.ok(workspaces.every(header => header === me.id + '/' + source.instanceId), '所有创建请求应携带原账号和站点')
    assert.deepEqual(paths, statuses.map(() => enabled ? copyPath : pagesPath))
    const { key } = posts[0]
    assert.ok(key)
    if (enabled) {
      assert.equal(sourceBodyGets, 0)
      assert.ok(!('doc' in posts[0]))
      assert.deepEqual(posts[0], {
        sourceId: source.id, title, parentId: parent?.id ?? null, instanceId: source.instanceId, key,
      })
    } else {
      // A legacy server without instanceId on /me may require a snapshot to recheck identity.
      if (me.instanceId === undefined) assert(sourceBodyGets >= 1)
      else assert.equal(sourceBodyGets, 1)
      assert.deepEqual(Object.keys(posts[0]).sort(), ['doc', 'key', 'parentId', 'title'])
    }
    return { posts, statuses, created, lists }
  } finally {
    page.off('request', observe)
    await page.unroute(pageRoute)
  }
}

// Compare the saved body separately from the IDs of every block, including nested ones.
function bodyAndIds(doc) {
  const ids = new Set()
  const body = structuredClone(doc)
  function collect(node) {
    if (node.type === 'text' || node.type === 'hardBreak') return
    const id = node.attrs?.id
    assert(id && !ids.has(id), '缺失或重复的块 ID')
    ids.add(id)
    delete node.attrs.id
    node.content?.forEach(collect)
  }
  body.content.forEach(collect)
  return { body, ids }
}

const nestedParagraph = doc => doc.content.find(n => n.type === 'orderedList').content[0].content[0]
const intro = doc => doc.content.find(n => n.type === 'paragraph')
async function linkSource(source, child) {
  const { id, doc, version, instanceId } = source
  const target = '#b-' + nestedParagraph(doc).attrs.id
  const other = '/p/' + child.id
  // Even a stale cross-page link whose block ID matches ours must keep its page.
  intro(doc).content = [
    ['页内', target], ['本页路径', '/p/' + id + target],
    ['大写标识', '/p/' + id.toUpperCase() + '#b-' + nestedParagraph(doc).attrs.id.toUpperCase()],
    ['另一页', other + '#b-' + intro(child.doc).attrs.id], ['失效的跨页锚点', other + target],
  ].map(([text, href]) => ({
    type: 'text', text, marks: [{ type: 'link', attrs: { href } }],
  }))
  const response = await page.request.put('/api/pages/' + id + '/content', {
    data: { key: randomUUID(), baseVersion: version, baseInstanceId: instanceId, doc },
  })
  assert.equal(response.status(), 200, (await response.text()).slice(0, 120))
  const saved = await snapshot(id)
  assert.deepEqual(intro(saved.doc).content, intro(doc).content)
  return saved
}

try {
  await page.goto('/')
  await page.getByLabel('账号', { exact: true }).fill(username)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await button(page, '登录').click()
  const suffix = randomUUID().slice(0, 8)
  const manual = await create('手册 ' + suffix, '操作手册')
  const headings = ['准备工作', '操作步骤', '结果检查', '常见问题']
  await editor.locator('.editor-contents button').first().waitFor()
  assert.deepEqual(await editor.locator('.editor-contents button').allTextContents(), headings)
  assert.deepEqual(manual.doc.content.map(n => n.type), [
    'tableOfContents', 'heading', 'paragraph', 'heading', 'orderedList', 'heading', 'taskList', 'heading', 'paragraph',
  ])
  const saved = page.waitForResponse(r =>
    r.url().endsWith('/api/pages/' + manual.id + '/content') && r.request().method() === 'PUT')
  await editor.getByRole('checkbox').check()
  assert.equal((await saved).status(), 200)
  const checked = await snapshot(manual.id)
  assert.equal(checked.doc.content.find(n => n.type === 'taskList').content[0].attrs.checked, true)
  const child = await create('每天需要逐项核对的长标题计划 ' + suffix, '每日计划', manual.title)
  assert.equal(child.parentId, manual.id)
  assert.deepEqual(await editor.locator('h2').allTextContents(), ['今日重点', '待办清单', '今日回顾'])
  assert.equal(await editor.getByRole('checkbox').isChecked(), false)
  const grandchild = await create('阅读记录 ' + suffix, '读书笔记', child.title)
  assert.equal(grandchild.parentId, child.id)
  assert.equal(await editor.locator('blockquote').count(), 1)
  console.log('PASS 操作手册目录与待办保存、每日计划子页、读书笔记孙页')

  const source = await linkSource(checked, child)
  const first = await copyPage(source)
  assert.deepEqual(first.statuses, [201])
  const copy = await snapshot(first.created[0].id)
  assert.notEqual(copy.id, source.id)
  assert.equal(copy.version, 1)
  assert.equal(copy.parentId, null)
  const original = bodyAndIds(source.doc), duplicate = bodyAndIds(copy.doc)
  const target = '#b-' + nestedParagraph(copy.doc).attrs.id
  for (const text of intro(original.body).content.slice(0, 3)) text.marks[0].attrs.href = target
  assert.deepEqual(duplicate.body, original.body)
  assert.equal(duplicate.ids.size, original.ids.size)
  for (const id of duplicate.ids) assert(!original.ids.has(id))
  const pages = await (await page.request.get('/api/pages')).json()
  assert(!pages.some(p => p.parentId === copy.id))
  assert(await editor.getByRole('checkbox').isChecked())
  console.log('PASS 复用已保存的正文，重建嵌套块 ID 和本页锚点，保留跨页链接，排除子页面和历史')

  await button(sidebar, '折叠全部子页').click()
  await link(child.title).waitFor({ state: 'hidden' })
  const filter = sidebar.getByRole('searchbox', { name: '筛选页面标题' })
  await filter.fill(grandchild.title)
  await link(grandchild.title).waitFor()
  assert.deepEqual(await sidebar.locator('nav .ws-page-link').allTextContents(),
    [manual.title, child.title, grandchild.title])
  assert.equal(await link(grandchild.title).locator('mark').textContent(), grandchild.title)
  await filter.press('Enter')
  await opened(grandchild.title)
  await button(sidebar, '清空筛选').click()
  await link(child.title).waitFor({ state: 'hidden' })
  await filter.fill(copy.title)
  await link(copy.title).waitFor()
  await button(page, '切换页面树').click()
  await sidebar.waitFor({ state: 'hidden' })
  await button(page, '在页面树中定位当前页').click()
  await link(grandchild.title).waitFor()
  assert.equal(await filter.inputValue(), '')
  assert.equal(await link(grandchild.title).getAttribute('aria-current'), 'page')
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-current') === 'page')
  console.log('PASS 筛选保留祖先路径、回车打开唯一命中、清空后恢复折叠、定位当前页展开并聚焦')

  await link(manual.title).click()
  await opened(manual.title)
  const children = outline.locator('.editor-outline-children button')
  await children.first().waitFor()
  assert.deepEqual(await children.allTextContents(), [child.title])
  const title = children.locator('.editor-outline-link')
  assert(await title.evaluate(el => el.scrollWidth > el.clientWidth), '默认省略超长标题')
  await button(outline, '大纲设置').click()
  await outline.getByLabel('显示完整标题').check()
  assert(await title.evaluate(el => el.scrollWidth <= el.clientWidth), '开启完整标题后文字应换行')
  await outline.getByLabel('包含子页面').uncheck()
  await children.waitFor({ state: 'hidden' })
  await page.reload()
  await opened(manual.title)
  await button(outline, '大纲设置').click()
  assert(await outline.getByLabel('显示完整标题').isChecked())
  assert(!(await outline.getByLabel('包含子页面').isChecked()))
  assert.equal(await children.count(), 0)
  await outline.getByLabel('包含子页面').check()
  await button(outline, child.title).click()
  await opened(child.title)
  assert.equal(new URL(page.url()).pathname, '/p/' + child.id)
  await button(outline, grandchild.title).waitFor()
  console.log('PASS 大纲仅列直接子页面，设置刷新后保留，点击跳转后更新子页面列表')

  const lost = await copyPage(source, 'receipt', manual)
  const refresh = await copyPage(source, 'directory')
  const identity = await copyPage(source, 'identity')
  const open = await copyPage(source, 'open')
  assert.deepEqual(lost.statuses, [201, 200])
  assert.deepEqual(lost.posts[1], lost.posts[0], new Error('建页回执丢失后请求发生改变'))
  console.log('PASS 模板回执丢失后，即使能力改变仍按原路径和原键重试，只创建一个页面')
  assert.equal(refresh.posts.length, 1)
  assert.equal(refresh.lists, 2)
  console.log('PASS 建页后目录读取失败，重试仅刷新目录和打开已建页面')
  assert.deepEqual(identity.statuses, [201, 200])
  assert.deepEqual(identity.posts[1], identity.posts[0], new Error('无效回执后请求发生改变'))
  console.log('PASS 无效回执后保留原参数，账号或站点变化时禁止重发')
  assert.equal(open.posts.length, 1)
  console.log('PASS 建页后正文读取失败，重试不重新建页')
  const blank = await create('空白 ' + suffix, '空白页面')

  // A legacy login learns its instance from the first full page. After a restore,
  // account and page IDs can still match even though that instance has changed.
  const me = await (await page.request.get('/api/me')).json()
  await page.route('**/api/me', route => route.fulfill({ json: { id: me.id, username: me.username } }), { times: 1 })
  await page.reload()
  await opened(blank.title)
  const dialog = await prepare('站点切换 ' + suffix, '使用已有页面', undefined, source)
  await page.route('**/api/me', route => route.fulfill({
    json: { ...me, instanceId: randomUUID(), capabilities: { templateCopyV1: true } },
  }), { times: 1 })
  let writes = 0
  await page.route(pageRoute, route => {
    if (route.request().method() !== 'POST') return route.continue()
    writes++
    return route.abort()
  })
  await button(dialog, '创建').click()
  await dialog.getByRole('alert').waitFor()
  assert.equal(writes, 0, '不能在恢复后的另一个实例上开始复制')
  console.log('PASS 旧服务通过页面确认站点后，新服务切换实例时禁止首次写入')
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
