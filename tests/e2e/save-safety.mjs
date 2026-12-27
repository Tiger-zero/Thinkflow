// Use a disposable workspace. Each case gets its own document and IndexedDB.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { chromium } from 'playwright-core'
import { diagram } from './manual.mjs'
import documents from '../fixtures/documents.json' with {type:'json'}
import { copyDoc } from '../../web/document.ts'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password, '需要 E2E_ORIGIN、E2E_USER 和 E2E_PASSWORD')
const desktop = { width: 1320, height: 850 }
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
after(() => browser.close())

// Share only the login cookie so this suite and the other smoke checks fit
// within the server's login limit. Each test still has separate browser storage.
let authState
const doc = (...texts) => ({
  type: 'doc',
  content: texts.map(text => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
})
const fixture = (t, ...texts) => documentFixture(t, doc(...texts))
async function documentFixture(t, initial) {
  const context = await browser.newContext({ baseURL, viewport: desktop, serviceWorkers: 'block', storageState: authState })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  async function api(path, method = 'GET', data) {
    const response = await context.request.fetch('/api/' + path, { method, data })
    assert(response.ok(), method + ' ' + path + ' HTTP ' + response.status())
    return response.json()
  }
  if (!authState) {
    await api('login', 'POST', { username, password })
    authState = await context.storageState()
  }
  const { id } = await api('pages', 'POST', { title: t.name + ' ' + randomUUID(), doc: initial })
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

async function moreAction(button, name) {
  await button('更多操作').click()
  await button(name).click()
}

test('章节编号、文档统计和阅读保护不改正文或版本，移动端和历史入口仍受保护', async t => {
  const heading = (level,text) => ({ type:'heading',attrs:{level},content:[{type:'text',text}] })
  const task = (checked,text,children=[]) => ({
    type:'taskItem',attrs:{checked},content:[...doc(text).content,...children],
  })
  const tasks = {type:'taskList',content:[task(true,'甲', [{type:'taskList',content:[task(false,'乙')]}])]}
  const content = [heading(1,'一'),heading(3,'二'),{type:'blockquote',content:[heading(2,'引')]},
    ...doc(' A　🚀 ').content,tasks,heading(1,'三')]
  const {page,button,editor,api,path,ready} = await documentFixture(t, {type:'doc',content})
  const original = await api(path)
  const writes = []
  page.on('request', r => { if (r.method() !== 'GET' && r.url().includes('/api/')) writes.push(r.url()) })
  await moreAction(button,'显示章节编号')
  const numbers = () => editor.locator('[data-chapter-number]').evaluateAll(nodes=>nodes.map(n=>n.dataset.chapterNumber))
  assert.deepEqual(await numbers(),['1','1.1','2'])
  assert.equal(await editor.locator('h1').first().textContent(),'一')
  const rows = page.locator('.editor-outline-row')
  assert.deepEqual(await rows.locator('[data-chapter-number]').evaluateAll(ns=>ns.map(n=>n.dataset.chapterNumber)),await numbers())
  await rows.first().hover()
  await rows.first().getByLabel('折叠章节').click()
  assert.equal(await rows.count(),2)
  assert.deepEqual(await numbers(),['1','1.1','2'])
  await moreAction(button,'文档统计')
  const dialog = page.getByRole('dialog')
  assert.match(await dialog.innerText(),/非空白字符\s*8/)
  assert.match(await dialog.innerText(),/已完成任务\s*1\s*\/\s*2/)
  await button('关闭').click()
  await moreAction(button,'开启阅读保护')
  await page.locator('.ws-document .tiptap[contenteditable=false]').waitFor()
  await rows.first().getByLabel('展开章节').click()
  await editor.locator('p').first().click()
  await page.keyboard.press('Control+z')
  await page.keyboard.insertText('误写')
  const box = editor.getByRole('checkbox').first()
  if (await box.isEnabled()) await box.click()
  assert.ok(await box.isChecked())
  assert.equal(await page.locator('.editor-toolbar,.editor-gutter,.editor-outline-step').count(),0)
  assert.equal(await page.locator('.ws-row[draggable=true]').count(),0)
  assert.equal(await button('新建页面').isEnabled(),false)
  await button('版本历史').click()
  await page.getByRole('button',{name:/^v1 ·/}).click()
  await page.getByLabel('版本正文').waitFor()
  assert.equal(await button('将 v1 恢复为新版').isEnabled(),false)
  await button('关闭').click()
  await moreAction(button,'导出文档')
  await button('下载 Markdown').waitFor()
  assert.equal(await page.getByLabel('选择导入文件').count(),0)
  await button('关闭').click()
  await page.reload()
  await page.locator('.ws-document .tiptap[contenteditable=false]').waitFor()
  assert.deepEqual(await numbers(),['1','1.1','2'])
  await page.setViewportSize({width:390,height:800})
  await button('退出阅读保护').click()
  assert.equal(await editor.getAttribute('contenteditable'),'false')
  await page.setViewportSize(desktop)
  await ready()
  await moreAction(button,'隐藏章节编号')
  assert.deepEqual(await numbers(),[])
  assert.deepEqual(writes,[])
  assert.deepEqual(await api(path),original)
})

test('阅读保护中搜索折叠长章内的段落会展开并滚动到实际目标', async t => {
  const term = randomUUID()
  const content = [
    { type:'heading', attrs:{level:2}, content:[{type:'text',text:'章节'}] },
    ...doc(...Array(50).fill('说明'),term).content,
  ]
  const { page, button, editor, api, path } = await documentFixture(t, {type:'doc',content})
  await moreAction(button,'显示章节编号')
  await moreAction(button,'开启阅读保护')
  const row = page.locator('.editor-outline-row').first()
  await row.hover()
  await row.getByLabel('折叠章节').click()
  const target = editor.getByText(term,{exact:true})
  await target.waitFor({state:'hidden'})
  await button('搜索').click()
  await page.getByLabel('搜索页名或正文').fill(term)
  await page.getByRole('listbox').getByRole('option').filter({hasText:term}).click()
  await target.waitFor()
  await page.locator('.ws-document[aria-busy=false]').waitFor()
  assert.ok(await target.evaluate(node=>{
    const frame = node.closest('.ws-document').getBoundingClientRect()
    const rect = node.getBoundingClientRect()
    return rect.top>=frame.top && rect.bottom<=frame.bottom+1
  }), '章节已展开，但目标段落不在视口内')
  assert.equal(await editor.locator('h2').getAttribute('data-chapter-number'),'1')
  assert.equal((await api(path)).version,1)
})

test('阅读保护保留已经接受的上传和输入，待上传文件受保护，统计读取最新草稿', async t => {
  const { page, button, editor, saved, append, server } = await fixture(t, '甲')
  await append('乙')
  await moreAction(button,'文档统计')
  const dialog = page.getByRole('dialog')
  assert.match(await dialog.innerText(),/非空白字符\s*2/)
  assert.doesNotMatch(await dialog.innerText(),/任务/)
  await button('关闭').click()
  await saved()
  await editor.locator('p').first().click()
  await page.keyboard.press('End')
  await button('插入图片').click()
  const image = { name:'已选图片.png', mimeType:'image/png', buffer:diagram(1) }
  await pausePost(page, 'assets', () => page.getByLabel('选择上传文件').setInputFiles(image), async () => {
    await moreAction(button,'开启阅读保护')
    await page.getByText(/已接收的上传/).waitFor()
  })
  await editor.locator('img').waitFor()
  await saved()
  await server(['甲乙','图片'],3)
  await button('退出阅读保护').click()
  await page.route('**/api/assets', route=>route.fulfill({status:503,json:{message:'稍后重试'}}), {times:1})
  await editor.locator('p').first().click()
  await button('插入图片').click()
  await page.getByLabel('选择上传文件').setInputFiles(image)
  await button('重试').waitFor()
  await moreAction(button,'开启阅读保护')
  assert.ok(await button('重试').isDisabled())
  assert.ok(await button('移除').isDisabled())
  await button('退出阅读保护').click()
  await button('移除').click()
  await page.locator('.editor-uploads').waitFor({state:'hidden'})
  await server(['甲乙','图片'],3)
})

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

test('同一页旧请求晚到，离线重载仍读取第二次打开时的新版', async t => {
  const { page, api, ready, editor } = await fixture(t, '首页')
  const title = '延迟回读 ' + randomUUID()
  const first = await api('pages', 'POST', { title, doc: doc('第一版') })
  const path = 'pages/' + first.id
  await page.reload()
  await ready()
  const open = page.getByRole('navigation', { name: '工作区页面' }).getByRole('button', { name: title, exact: true })
  const url = '**/api/' + path
  const held = Promise.withResolvers()
  await page.route(url, route => held.resolve(route), { times: 1 })
  await open.click()
  const slow = await held.promise
  const snapshot = await slow.fetch()
  await api(path + '/content', 'PUT', {
    baseVersion: 1, baseInstanceId: first.instanceId, key: randomUUID(), doc: doc('第二版'),
  })
  await open.click()
  await editor.getByText('第二版', { exact: true }).waitFor()
  const finished = page.waitForEvent('requestfinished', request => request === slow.request())
  await slow.fulfill({ response: snapshot })
  await finished
  await page.route(url, route => route.abort('internetdisconnected'), { times: 1 })
  await page.reload()
  await ready()
  assert.equal(await editor.textContent(), '第二版')
})

test('富文本样例保存并恢复历史后，嵌套格式、块 ID 和内部链接一致', async t => {
  const { page, api, path, editor, append, saved, button } = await documentFixture(t, copyDoc(documents.current))
  const before = await api(path)
  await append('已修改')
  await saved()
  const changed = await api(path)
  assert.equal(changed.version, 2)
  assert.equal(changed.doc.content[1].content[0].text, '检查电源已修改')
  assert.deepEqual(changed.doc.content[2], before.doc.content[2])
  await button('版本历史').click()
  await page.getByRole('button', { name: /^v1 ·/ }).click()
  await button('将 v1 恢复为新版').click()
  await editor.getByText('检查电源', { exact: true }).waitFor()
  const restored = await api(path)
  assert.equal(restored.version, 3)
  assert.deepEqual(restored.doc, before.doc)
  assert.equal(await editor.locator('blockquote a').getAttribute('href'), '#b-' + restored.doc.content[0].attrs.id)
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
  await api(path + '/content', 'PUT', { baseVersion: 1, baseInstanceId: (await api(path)).instanceId, key: randomUUID(), doc: doc('另一窗口') })
  await append('草稿')
  const copy = button('将草稿另存为新页')
  const first = await pausePost(page, 'pages', () => copy.click(), () => append('新增内容'))
  await page.locator('button:disabled', { hasText: '将草稿另存为新页' }).waitFor({ state: 'hidden' })
  await server(['初版草稿'], 1, first.id)
  await server(['另一窗口'], 2)
  assert.equal(new URL(page.url()).pathname, '/p/' + id)
  assert.equal(await editor.textContent(), '初版草稿新增内容')
  await page.reload()
  await ready()
  assert.equal(await editor.textContent(), '初版草稿新增内容', '重新打开时未从 IndexedDB 找回新增文字')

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
  await page.waitForURL('/p/' + finalCopy.id)
  await ready()
  await server(['初版草稿新增内容回读时修改'], 1, finalCopy.id)
  await page.goto('/p/' + id)
  await ready()
  assert.equal(await editor.textContent(), '另一窗口')
})

for (const restored of [false, true]) {
  test('草稿另存只更新副本内的链接，' + (restored ? '站点已恢复' : '来源实例一致'), async t => {
    const { page, api, id, path, button, ready, append, server } = await fixture(t, '初版')
    const { instanceId } = await api(path)
    const origin = new URL(baseURL).origin, target = randomUUID()
    const anchor = '#b-' + target, local = '/p/' + id + anchor
    const outside = ['https://other.example' + local, origin + '/p/' + randomUUID() + anchor,
      origin + '/p/' + id + '?mode=view' + anchor]
    const body = doc('目标段')
    body.content[0].attrs = { id: target }
    for (const href of [anchor, local, origin + local, ...outside]) {
      body.content.push({ type: 'paragraph', content: [{ type: 'text', text: '跳转', marks: [{ type: 'link', attrs: { href } }] }] })
    }
    const save = (baseVersion, doc) => api(path + '/content', 'PUT', { baseVersion, baseInstanceId: instanceId, key: randomUUID(), doc })
    await save(1, body)
    await page.reload()
    await ready()
    await save(2, doc('另一窗口'))
    if (restored) {
      await page.route('**/api/' + path + '/content', route => route.fulfill({
        status: 409, json: { doc: doc('另一窗口'), version: 3, instanceId: randomUUID() },
      }), { times: 1 })
    }
    await append('草稿')
    const copy = button('将草稿另存为新页')
    await copy.waitFor()
    async function checkCopy(tab, action) {
      const [response] = await Promise.all([
        tab.waitForResponse(r => r.url().endsWith('/api/pages') && r.request().method() === 'POST'),
        action.click(),
      ])
      assert.equal(response.status(), 201)
      const { id: copyId } = await response.json()
      await tab.waitForURL('/p/' + copyId)
      const { doc: result } = await api('pages/' + copyId)
      const updated = '#b-' + result.content[0].attrs.id
      assert.notEqual(updated, anchor)
      assert.deepEqual(result.content.slice(1).map(n => n.content[0].marks[0].attrs.href),
        [updated, updated, restored ? origin + local : updated, ...outside])
    }
    if (!restored) {
      const other = await page.context().newPage()
      other.setDefaultTimeout(8000)
      await other.goto('/p/' + id)
      await other.getByRole('button', { name: '找回其他草稿' }).click()
      await checkCopy(other, other.getByRole('button', { name: '另存为新页', exact: true }))
      await other.close()
    }
    await checkCopy(page, copy)
    await server(['另一窗口'], 3)
  })
}

async function lostReceipt(t) {
  const f = await fixture(t, '第一版')
  const { page, api, path, append, button, server } = f
  const content = path + '/content'
  const keys = []
  page.on('request', req => {
    if (req.url().endsWith('/api/' + content)) keys.push(req.postDataJSON().key)
  })
  await page.route('**/api/' + content, async route => {
    const saved = await route.fetch()
    assert.equal((await saved.json()).version, 2)
    await route.abort('failed')
  }, { times: 1 })
  await append('本机提交')
  await button('重试保存').waitFor()
  await server(['第一版本机提交'], 2)
  const { instanceId } = await api(path)
  await api(content, 'PUT', { baseInstanceId: instanceId, baseVersion: 2, key: randomUUID(), doc: doc('其他窗口第三版') })
  async function replay(trigger) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/' + content)), trigger(),
    ])
    assert.equal(keys.length, 2)
    assert.equal(keys[0], keys[1])
    assert.equal(response.status(), 200)
    return response.json()
  }
  async function checkHead() {
    await server(['其他窗口第三版'], 3)
    assert.deepEqual((await api(path + '/history')).map(v => v.version), [3, 2, 1])
    const { id } = await api('me')
    await page.waitForFunction(async key => {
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
  const merge = page.getByLabel('编辑合并稿')
  assert.equal(await merge.textContent(), '其他窗口第三版')
  await merge.click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('手工合并')
  const apply = button('采用合并稿并保存')
  assert.ok(await apply.isEnabled())
  await page.setViewportSize({width:650, height:810})
  await page.locator('.ws-document .tiptap[contenteditable=false]').waitFor()
  assert.equal(await merge.getAttribute('contenteditable'),'false')
  assert.ok(await apply.isDisabled())
  assert.ok(await page.getByRole('dialog').getByRole('button',{name:'将草稿另存为新页'}).isDisabled())
  await page.setViewportSize(desktop)
  await ready()
  assert.equal(await merge.getAttribute('contenteditable'),'true')
  assert.equal(await merge.textContent(),'其他窗口第三版手工合并')
  assert.ok(await apply.isEnabled())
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
