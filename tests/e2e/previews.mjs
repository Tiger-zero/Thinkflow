// Run against a disposable account. Intercept full-page reads to simulate permission changes and races.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { after, test } from 'node:test'
import { chromium } from 'playwright-core'
import { diagram } from './manual.mjs'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password, '需要 E2E_ORIGIN、E2E_USER 和 E2E_PASSWORD')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
after(() => browser.close())

// Share just the authenticated session. Each check needs a clean IndexedDB.
let storageState
const paragraph = (text, href) => ({
  type: 'paragraph', attrs: {id:randomUUID()},
  content: [{type:'text', text, ...(href && {marks:[{type:'link',attrs:{href}}]})}],
})
async function fixture(t, mobile = false) {
  const context = await browser.newContext({
    baseURL, storageState, serviceWorkers: 'block', hasTouch: mobile,
    viewport: mobile ? {width:390,height:844} : {width:1366,height:800},
    reducedMotion: mobile ? 'reduce' : 'no-preference',
  })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(9000)
  const errors = []
  page.on('pageerror', error => errors.push(error))
  page.on('request', r => {
    if (r.url().startsWith('https://example.org/') || r.method() === 'PUT') errors.push(r.url())
  })
  t.after(() => assert.deepEqual(errors, []))
  const api = async (path, data) => {
    const response = await context.request.fetch('/api/' + path, {method: data ? 'POST' : 'GET', data})
    assert(response.ok(), path + ' HTTP ' + response.status())
    return response.json()
  }
  if (!storageState) {
    await api('login', {username, password})
    storageState = await context.storageState()
  }
  const create = async content => (await api('pages', {title: '预览 ' + randomUUID().slice(0,8), doc:{type:'doc',content}})).id
  const fragment = paragraph('来源段落的内容')
  const target = await create([paragraph('首段不应出现在块摘录里'), fragment])
  const file = await context.request.post('/api/assets', {
    multipart: {file: {name:'结构图.png',mimeType:'image/png',buffer:diagram(2)}},
  })
  assert(file.ok())
  const {id:assetId} = await file.json()
  const local = paragraph('本页目标')
  const href = '/p/' + target + '#b-' + fragment.attrs.id
  const id = await create([
    paragraph('引用来源', href), paragraph('本地引用', '#b-' + local.attrs.id),
    paragraph('外部地址', 'https://example.org/path'), paragraph('无效引用', '/p/' + randomUUID()),
    local, ...Array.from({length: 23}, (_,i) => paragraph('正文 ' + i)),
    {type:'image', attrs:{src:'/api/assets/'+assetId, assetId, alt:'结构图'}},
    paragraph('页尾引用',href), paragraph('失效块', '/p/' + target + '#b-' + randomUUID()),
  ])
  const source = '/p/' + id
  await page.goto(source)
  const editor = page.locator('.tiptap')
  const link = editor.getByText('引用来源',{exact:true})
  await link.waitFor()
  return {
    page, context, editor, link, source, href, target, api, img:editor.getByAltText('结构图'),
    card:page.getByRole('region',{name:'链接预览'}), dialog:page.getByRole('dialog',{name:'图片预览'}),
    version: async () => (await api('pages/' + id)).version,
  }
}

test('只预览内部链接，块摘录区分来源，正常点击仍保持编辑，Ctrl 点击打开', async t => {
  const {page, link, editor, card, href, source, version} = await fixture(t)
  await link.hover()
  await card.getByText('来源段落的内容').waitFor()
  assert(!(await card.innerText()).includes('首段'))
  await page.keyboard.press('Escape')
  await card.waitFor({state:'hidden'})
  await link.click()
  assert.equal(new URL(page.url()).pathname,source)
  await page.keyboard.press('Alt+Enter')
  await card.getByText('来源段落的内容').waitFor()
  await editor.getByText('本地引用').hover()
  await card.getByText('本页目标').waitFor()
  await editor.getByText('外部地址').hover()
  await card.waitFor({state:'hidden'})
  await editor.getByText('无效引用').hover()
  await card.getByText('页面不存在或无权查看。').waitFor()
  await link.click({modifiers:['Control']})
  await page.waitForURL(href)
  assert.equal(await version(),1)
})

test('离线预览只读当前用户已有快照，服务端拒绝后不回退缓存', async t => {
  const {page, context, link, card, target, source} = await fixture(t)
  await context.setOffline(true)
  await link.hover()
  await card.getByText(/本机没有此页面的副本/).waitFor()
  await context.setOffline(false)
  await page.goto('/p/' + target)
  await page.locator('.tiptap').getByText('来源段落的内容').waitFor()
  await page.goto(source)
  await link.waitFor()
  await context.setOffline(true)
  await link.hover()
  await card.getByText('离线副本').waitFor()
  await card.getByText('来源段落的内容').waitFor()
  await page.keyboard.press('Escape')
  await page.mouse.move(0,0)
  await context.setOffline(false)
  await page.route('**/api/pages/' + target, route => route.fulfill({status:403,json:{message:'forbidden'}}))
  await link.hover()
  await card.getByText('页面不存在或无权查看。').waitFor()
  assert(!(await card.innerText()).includes('来源段落'))
  await page.keyboard.press('Escape')
  await page.mouse.move(0, 0)
  await card.waitFor({state:'hidden'})
  await page.unroute('**/api/pages/' + target)
  await context.setOffline(true)
  await link.hover()
  await card.getByText(/离线副本|本机没有此页面的副本|页面不存在或无权查看/).first().waitFor()
  assert.doesNotMatch(await card.innerText(), /来源段落的内容/)
})

async function dismissPreview(page, card) {
  await page.keyboard.press('Escape')
  await page.mouse.move(0,0)
  await card.waitFor({state:'hidden'})
}

test('另一窗口整页 404 后，旧请求、参考页、离线搜索和正文均不能恢复旧副本，重新授权仅显示新版', async t => {
  const {page, context, editor, link, card, target, source, api} = await fixture(t)
  const path = '**/api/pages/' + target
  const old = await api('pages/' + target)
  const other = await context.newPage()
  other.setDefaultTimeout(9000)
  await other.goto('/p/' + target)
  await other.locator('.tiptap').getByText('来源段落的内容').waitFor()
  await other.goto(source)
  const otherLink = other.locator('.tiptap').getByText('引用来源',{exact:true})
  await otherLink.waitFor()
  const pending = Promise.withResolvers()
  await page.route(path, route => pending.resolve(route), {times:1})
  await Promise.all([page.waitForRequest(path), link.hover()])
  await other.route(path, route => route.fulfill({status:404,json:{message:'页面不存在'}}), {times:1})
  await otherLink.hover()
  await other.getByRole('region',{name:'链接预览'}).getByText(/页面不存在或无权查看/).waitFor()
  await (await pending.promise).fulfill({json:old})
  await card.getByText(/来源段落的内容|页面不存在或无权查看/).waitFor()
  assert.doesNotMatch(await card.innerText(), /来源段落的内容/)
  await dismissPreview(page, card)
  await context.setOffline(true)
  const entry = page.locator('.ws-page-link').filter({hasText:old.title})
  await entry.click({modifiers:['Alt']})
  const side = page.locator('.ws-reference')
  await side.getByText(/没有此页面的副本|无权查看/).waitFor()
  assert.doesNotMatch(await side.innerText(), /来源段落的内容/)
  await side.getByRole('button',{name:'关闭参考页'}).click()
  await page.keyboard.press('Control+k')
  await page.getByRole('searchbox',{name:'搜索页名或正文'}).fill('来源段落的内容')
  await page.getByText('离线搜索仅包含本机已访问的页面').waitFor()
  await page.getByText('未找到相关页面').waitFor()
  await page.getByRole('dialog').getByRole('button',{name:'关闭',exact:true}).click()
  await entry.click()
  await page.getByText(/本机还没有这个页面的离线副本|无权查看/).waitFor()
  assert.doesNotMatch(await editor.innerText(), /来源段落的内容/)
  await context.setOffline(false)
  const doc = old.doc
  doc.content[1].content[0].text = '重新授权的段落'
  const saved = await context.request.put('/api/pages/' + target + '/content', {
    data:{key:randomUUID(), baseVersion:old.version, baseInstanceId:old.instanceId, doc},
  })
  assert(saved.ok())
  await link.hover()
  await card.getByText('重新授权的段落').waitFor()
  await dismissPreview(page, card)
  await context.setOffline(true)
  await link.hover()
  await card.getByText('离线副本').waitFor()
  await card.getByText('重新授权的段落').waitFor()
  assert.doesNotMatch(await card.innerText(), /来源段落的内容/)
})

test('单块缺失和主动取消预览不隔离整页', async t => {
  const {page, context, editor, link, card, target, source} = await fixture(t)
  await page.goto('/p/' + target)
  await editor.getByText('来源段落的内容').waitFor()
  await page.goto(source)
  await editor.getByText('失效块').hover()
  await card.getByText('来源内容块已移除。').waitFor()
  await dismissPreview(page, card)
  const path = '**/api/pages/' + target
  const pending = Promise.withResolvers()
  await page.route(path, route => pending.resolve(route), {times:1})
  await Promise.all([page.waitForRequest(path), link.hover()])
  await dismissPreview(page, card)
  await (await pending.promise).abort('aborted')
  await context.setOffline(true)
  await link.hover()
  await card.getByText('离线副本').waitFor()
  await card.getByText('来源段落的内容').waitFor()
})

test('无法持久化拒绝标记时提示并停用离线副本，仍能在线查看新版本', async t => {
  const {page, context, editor, link, card, target, source, api} = await fixture(t)
  await page.goto('/p/' + target)
  await editor.getByText('来源段落的内容').waitFor()
  await page.goto(source)
  await link.waitFor()
  await page.evaluate(() => {
    const full = () => { throw new DOMException('quota','QuotaExceededError') }
    IDBObjectStore.prototype.put = IDBObjectStore.prototype.delete = Storage.prototype.setItem = full
  })
  await page.route('**/api/pages/' + target, route => route.fulfill({status:403,json:{}}), {times:1})
  await link.hover()
  await card.getByText(/页面不存在或无权查看/).waitFor()
  await page.getByRole('alert').filter({hasText:/离线副本/}).waitFor()
  await dismissPreview(page,card)
  await context.setOffline(true)
  await link.hover()
  await card.getByText(/没有此页面的副本|无权查看/).waitFor()
  assert.doesNotMatch(await card.innerText(), /来源段落的内容/)
  await dismissPreview(page,card)
  await context.setOffline(false)
  const fresh = await api('pages/' + target)
  fresh.doc.content[1].content[0].text = '在线授权的新内容'
  fresh.version++
  await page.route('**/api/pages/' + target, route => route.fulfill({json:fresh}), {times:1})
  await link.hover()
  await card.getByText(/在线授权的新内容|页面不存在或无权查看/).waitFor()
  assert.match(await card.innerText(), /在线授权的新内容/)
  await dismissPreview(page,card)
  await context.setOffline(true)
  await link.hover()
  await card.getByText(/没有此页面的副本|无权查看/).waitFor()
  assert.doesNotMatch(await card.innerText(), /来源段落的内容|在线授权的新内容/)
  await dismissPreview(page,card)
  await context.setOffline(false)
  // A subsequent denial in a healthy tab must also invalidate this tab's
  // in-memory generation, even if the prior local marker could not be saved.
  await page.route('**/api/pages/' + target, route => route.fulfill({json:fresh}), {times:1})
  await page.evaluate(id => {
    history.pushState({}, '', '/p/' + id)
    dispatchEvent(new PopStateEvent('popstate'))
  }, target)
  await editor.getByText('在线授权的新内容').waitFor()
  const other = await context.newPage()
  await other.goto(source)
  await other.route('**/api/pages/' + target, route => route.fulfill({status:403,json:{}}), {times:1})
  await other.locator('.tiptap').getByText('引用来源',{exact:true}).hover()
  await other.getByRole('region',{name:'链接预览'}).getByText(/页面不存在或无权查看/).waitFor()
  await page.bringToFront()
  await editor.getByText('在线授权的新内容').waitFor({state:'hidden'})
})

test('旧版会话接口不返回实例时，新窗口等待整页验证不会使已验证窗口退出', async t => {
  const {page, context, link, target, source, api} = await fixture(t)
  const {id, username} = await api('me')
  await context.route('**/api/me', route => route.fulfill({json:{id,username}}))
  await page.reload()
  await link.waitFor()
  const other = await context.newPage()
  const pending = Promise.withResolvers()
  const path = '**/api/pages/' + target
  await other.route(path, route => pending.resolve(route), {times:1})
  await Promise.all([other.goto('/p/' + target), other.waitForRequest(path)])
  try {
    await page.bringToFront()
    await page.keyboard.press('Control+k')
    const search = page.getByRole('searchbox',{name:'搜索页名或正文'})
    await search.or(page.getByRole('heading',{name:'登录文档工作区'})).waitFor()
    assert(await search.isVisible())
    assert.equal(new URL(page.url()).pathname,source)
  } finally {
    await (await pending.promise).continue()
  }
  await other.locator('.tiptap').getByText('来源段落的内容').waitFor()
})

test('同一会话内整页请求返回新实例时，旧登录失效且离线重载不能复用旧身份', async t => {
  const {page, link, card, target, api} = await fixture(t)
  const fresh = {...await api('pages/' + target), instanceId:randomUUID()}
  await page.route('**/api/pages/' + target, route => route.fulfill({json:fresh}), {times:1})
  await link.hover()
  const login = page.getByRole('heading',{name:'登录文档工作区'})
  await login.or(card.getByText(/页面不存在或无权查看|来源段落的内容/)).first().waitFor()
  assert(await login.isVisible())
  await page.route('**/api/me', route => route.abort('internetdisconnected'))
  await page.reload()
  await page.getByRole('heading',{name:'暂时无法打开工作区'}).waitFor()
  assert.equal(await page.locator('.tiptap').count(),0)
})

test('整页 401 使会话失效，重新登录同一实例后仍可使用未拒绝的离线副本', async t => {
  const {page, context, editor, link, card, target, source, api} = await fixture(t)
  await page.goto('/p/' + target)
  await editor.getByText('来源段落的内容').waitFor()
  await page.goto(source)
  await page.route('**/api/pages/' + target, route => route.fulfill({status:401,json:{}}), {times:1})
  await link.hover()
  await page.getByRole('heading',{name:'登录文档工作区'}).waitFor()
  await page.reload()
  await link.waitFor()
  assert.equal((await api('me')).instanceId, (await api('pages/' + target)).instanceId)
  await context.setOffline(true)
  await link.hover()
  await card.getByText('离线副本').waitFor()
  await card.getByText('来源段落的内容').waitFor()
})

test('整页 401 时能下载尚未写入本机的最后一笔草稿', async t => {
  const {page, context, editor, link, card, target} = await fixture(t)
  await context.setOffline(true)
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function(value, key) {
      if (String(key).includes('/draft/')) throw new DOMException('quota','QuotaExceededError')
      return put.call(this, value, key)
    }
  })
  await editor.getByText('本页目标',{exact:true}).click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('未写入的末笔')
  await page.getByText('本地保存失败', {exact:true}).waitFor()
  await page.route('**/api/pages/' + target, route => route.fulfill({status:401,json:{}}), {times:1})
  await link.hover()
  await page.getByText(/登录已失效/).waitFor()
  await card.waitFor({state:'hidden'})
  const [backup] = await Promise.all([
    page.waitForEvent('download'), page.getByRole('button',{name:/下载草稿/}).click(),
  ])
  const {doc} = JSON.parse(await readFile(await backup.path(), 'utf8'))
  assert(doc.content.some(node => node.content?.some(child => child.text?.endsWith('未写入的末笔'))))
})

test('同账号换实例后，旧实例的正文不能从离线预览中出现', async t => {
  const {page, context, editor, link, card, target, source, api} = await fixture(t)
  await page.goto('/p/' + target)
  await editor.getByText('来源段落的内容').waitFor()
  const me = await api('me')
  const current = await api('pages/' + source.split('/').pop())
  const instanceId = randomUUID()
  await page.route('**/api/me', route => route.fulfill({json:{...me,instanceId}}))
  await page.route('**/api/pages/' + current.id, route => route.fulfill({json:{...current,instanceId}}))
  await page.goto(source)
  await link.waitFor()
  await context.setOffline(true)
  await link.hover()
  await card.getByText(/离线副本|本机没有此页面的副本|页面不存在或无权查看/).first().waitFor()
  assert.doesNotMatch(await card.innerText(), /来源段落的内容/)
})

test('底部链接的预览向上展开，点击定位原文跳到来源块', async t => {
  const {page, editor, card, href} = await fixture(t)
  const last = editor.getByText('页尾引用')
  await last.evaluate(el => el.scrollIntoView({block:'end'}))
  await last.hover()
  await card.getByText('来源段落的内容').waitFor()
  const box = await card.boundingBox()
  assert(box.y >= 0 && box.y + box.height <= (await last.boundingBox()).y)
  await card.getByRole('button',{name:'定位原文'}).click()
  await page.waitForURL(href)
  await editor.getByText('来源段落的内容').waitFor()
})

test('图片在编辑时单击选中，键盘、按钮和双击可放大，关闭还原阅读位置', async t => {
  const {page, editor, img, dialog, version} = await fixture(t)
  await img.click()
  assert(await img.evaluate(el => el.classList.contains('ProseMirror-selectednode')))
  const top = await img.evaluate(el=>el.getBoundingClientRect().top)
  await page.keyboard.press('Space')
  await dialog.waitFor()
  const button = name => dialog.getByRole('button',{name,exact:true})
  const width = async () => (await dialog.locator('img').boundingBox()).width
  await button('实际大小').click()
  assert.equal(await width(),640)
  await button('放大').click()
  assert((await width()) > 640)
  await button('复位').click()
  assert.equal(await width(),640)
  await button('适应宽度').click()
  assert((await width()) > 640)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  assert(await editor.evaluate(el=>document.activeElement===el))
  assert.equal(await img.evaluate(el=>el.getBoundingClientRect().top),top)
  await img.dblclick()
  await button('关闭').click()
  await img.hover()
  await page.getByRole('button',{name:'查看大图'}).click()
  await button('关闭').click()
  assert.equal(await version(),1)
})

test('触屏只读，预览按钮与正文链接分开，图片可直接点开', async t => {
  const {page, editor, link, img, dialog, card, href, version} = await fixture(t,true)
  await editor.getByRole('button',{name:'预览链接'}).first().tap()
  await card.getByText('来源段落的内容').waitFor()
  await card.getByRole('button',{name:'关闭预览'}).tap()
  await editor.getByRole('button',{name:'查看大图'}).tap()
  await dialog.getByRole('button',{name:'关闭'}).tap()
  await img.tap()
  await dialog.getByRole('button',{name:'实际大小'}).tap()
  await dialog.getByRole('button',{name:'关闭'}).tap()
  await link.tap()
  await page.waitForURL(href)
  assert.equal(await version(),1)
})

test('旧版接口的新窗口首次读取即被拒绝时，已验证的窗口不能使用迟到的旧响应', async t => {
  const {page, context, link, card, target, api} = await fixture(t)
  const {id, username} = await api('me')
  const path = '**/api/pages/' + target
  await context.route('**/api/me', route => route.fulfill({json:{id, username}}))
  await page.reload()
  await link.waitFor()
  const pending = Promise.withResolvers()
  await page.route(path, route => pending.resolve(route), {times:1})
  await Promise.all([page.waitForRequest(path), link.hover()])
  const held = await pending.promise
  const old = await held.fetch()
  const other = await context.newPage()
  await other.route(path, route => route.fulfill({status:403,json:{message:'当前页面无权查看'}}))
  await other.goto('/p/' + target)
  await other.getByText('当前页面无权查看').waitFor()
  await held.fulfill({response:old})
  await page.bringToFront()
  await card.getByText(/来源段落的内容|页面不存在或无权查看/).waitFor()
  assert.doesNotMatch(await card.innerText(), /来源段落的内容/)
  await dismissPreview(page, card)
  await context.setOffline(true)
  await link.hover()
  await card.getByText(/离线副本|没有此页面的副本|无权查看/).first().waitFor()
  assert.doesNotMatch(await card.innerText(), /来源段落的内容/)
})
