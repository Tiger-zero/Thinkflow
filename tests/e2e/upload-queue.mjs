// Use a disposable account. Only the first upload is paused, all other requests
// go to the running application and the final document is read from PostgreSQL.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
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

const image = index => ({ name: 'image-' + index + '.png', mimeType: 'image/png', buffer: diagram(index) })
const first = image(1), second = image(2)
const upload = '**/api/assets'
// Reuse only the login cookie. Each test gets fresh browser storage and pages.
let storageState
async function fixture(t) {
  const context = await browser.newContext({ baseURL, storageState, serviceWorkers: 'block' })
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  async function api(path, data) {
    const response = await context.request.fetch('/api/' + path, { method: data ? 'POST' : 'GET', data })
    assert(response.ok(), path + ' HTTP ' + response.status())
    return response.json()
  }
  if (!storageState) {
    await api('login', { username, password })
    storageState = await context.storageState()
  }
  async function create() {
    const title = '队列测试 ' + randomUUID()
    const content = ['甲', '乙', '丙'].map(text => ({ type: 'paragraph', content: [{ type: 'text', text }] }))
    const { id } = await api('pages', { title, doc: { type: 'doc', content } })
    return { id, title }
  }
  const source = await create(), other = await create()
  const editor = page.locator('.ws-document .tiptap[contenteditable=true]')
  const pending = page.locator('.editor-uploads')
  const button = name => page.getByRole('button', { name, exact: true })
  async function select(file, text) {
    await editor.getByText(text, { exact: true }).click()
    await page.keyboard.press('End')
    await button('插入图片').click()
    await page.getByLabel('选择上传文件').setInputFiles(file)
    await pending.getByText(file.name, { exact: true }).waitFor()
  }
  const requests = []
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/api/assets')) requests.push(req)
  })
  const gate = Promise.withResolvers()
  let committed
  t.after(() => gate.resolve())
  await page.route(upload, async route => {
    const fail = await gate.promise
    if (fail === 'lost') {
      const response = await route.fetch()
      assert.equal(response.status(), 201)
      committed = await response.json()
      await route.abort('failed')
    } else if (fail) await route.fulfill({ status: 503, json: { message: '测试上传失败' } })
    else await route.continue()
  }, { times: 1 })
  await page.goto('/p/' + source.id)
  await Promise.all([page.waitForRequest(upload), select(first, '甲')])
  await select(second, '乙')
  assert.equal(requests.length, 1, '首个文件仍在上传')
  async function verify() {
    await pending.waitFor({ state: 'hidden' })
    await page.locator('.ws-status').getByText('已保存到服务器', { exact: true }).waitFor({ state: 'attached' })
    const { doc } = await api('pages/' + source.id)
    const expected = ['甲', first.name, '乙', second.name, '丙']
    assert.deepEqual(doc.content.map(n => n.type === 'image' ? n.attrs.alt : n.content[0].text), expected)
    await page.reload()
    await editor.waitFor()
    assert.deepEqual(await editor.locator('> *').evaluateAll(nodes => nodes.map(n => n.alt || n.textContent)), expected)
    assert.equal(await pending.count(), 0)
  }
  return { page, editor, pending, api, button, requests, release: gate.resolve, verify, source, other, get committed() { return committed } }
}

test('上传中再次选图，两批按原位置自动插入且各上传一次', async t => {
  const { release, verify, requests } = await fixture(t)
  release()
  await verify()
  assert.equal(requests.length, 2)
})

test('首批失败不阻塞下一批，手动重试只补回失败项', async t => {
  const { editor, button, release, verify, requests } = await fixture(t)
  release(true)
  await editor.getByAltText(second.name).waitFor()
  assert.equal(requests.length, 2)
  await button('重试').click()
  await verify()
  assert.equal(requests.length, 3)
})

test('窄屏只读时保留已接收的在途上传，下一份文件回到宽屏后手动重试', async t => {
  const { page, editor, api, button, release, requests, verify, source } = await fixture(t)
  await page.setViewportSize({width:390,height:780})
  const reader = page.locator('.ws-document .tiptap[contenteditable=false]')
  await reader.waitFor()
  release()
  const retry = button('重试')
  await reader.getByAltText(first.name).waitFor()
  await page.locator('.ws-status').getByText('已保存到服务器',{exact:true}).waitFor({state:'attached'})
  assert(await retry.isDisabled())
  assert.equal((await api('pages/'+source.id)).version,2)
  await page.setViewportSize({width:1366,height:850})
  await editor.waitFor()
  assert.equal(requests.length,1)
  await retry.click()
  await verify()
  assert.equal(requests.length,2)
})

test('上传已提交但响应丢失，刷新后重试仍使用原附件', async t => {
  const f = await fixture(t)
  f.release('lost')
  await f.editor.getByAltText(second.name).waitFor()
  await f.page.locator('.ws-status').getByText('已保存到服务器', { exact: true }).waitFor({ state: 'attached' })
  await f.page.reload()
  await f.pending.getByText(first.name, { exact: true }).waitFor()
  await f.button('重试').click()
  await f.verify()
  const keys = f.requests.map(req => req.headers()['idempotency-key'])
  assert.equal(keys.length, 3)
  assert.ok(keys[0] && keys[1])
  assert.notEqual(keys[0], keys[1])
  assert.equal(keys[0], keys[2])
  const { doc } = await f.api('pages/' + f.source.id)
  assert.equal(doc.content[1].attrs.assetId, f.committed.id)
  assert.equal(doc.content[1].attrs.id, keys[0], '上传重试沿用待传文件的 ID')
})

test('大图已提交，等待回执时离线刷新，重试保留草稿和原图', async t => {
  const context = await browser.newContext({ baseURL })
  t.after(() => context.close())
  const api = context.request
  assert((await api.post('/api/login', { data: { username, password } })).ok())
  const content = ['甲', '乙'].map(text => ({ type: 'paragraph', content: [{ type: 'text', text }] }))
  const created = await api.post('/api/pages', { data: { title: '离线图片 ' + randomUUID(), doc: { type: 'doc', content } } })
  assert.equal(created.status(), 201)
  const { id } = await created.json()
  const page = await context.newPage()
  const editor = page.locator('.ws-document .tiptap[contenteditable=true]')
  const pending = page.locator('.editor-uploads')
  const status = text => page.locator('.ws-status').getByText(text, { exact: true }).waitFor({ state: 'attached' })
  const keys = []
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/api/assets')) keys.push(req.headers()['idempotency-key'])
  })
  await page.goto('/p/' + id)
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
  const jpeg = await page.evaluate(() => {
    // Let the real server commit. The editor never receives this response before reload.
    const send = window.fetch.bind(window)
    window.fetch = async (url, options) => {
      const response = await send(url, options)
      if (url === '/api/assets' && options?.method === 'POST') {
        window.uploadResult = { status: response.status, asset: await response.json() }
        return new Promise(() => {})
      }
      return response
    }
    const canvas = document.createElement('canvas')
    canvas.width = 1024
    canvas.height = 768
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = 'white'
    for (let i = 0; i < canvas.width; i += 2) ctx.fillRect(i, 0, 1, canvas.height)
    return canvas.toDataURL('image/jpeg').split(',')[1]
  })
  const file = { name: '离线原图.jpeg', mimeType: 'image/jpeg', buffer: Buffer.from(jpeg, 'base64') }
  await editor.getByText('甲', { exact: true }).click()
  await page.keyboard.press('End')
  await page.getByRole('button', { name: '插入图片', exact: true }).click()
  await page.getByLabel('选择上传文件').setInputFiles(file)
  await page.waitForFunction(() => !!window.uploadResult)
  const result = await page.evaluate(() => window.uploadResult)
  assert.equal(result.status, 201)
  await context.setOffline(true)
  await editor.getByText('甲', { exact: true }).click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('离线草稿')
  await status('草稿已存本机')
  await page.reload()
  await editor.getByText('甲离线草稿', { exact: true }).waitFor()
  await pending.getByText(file.name, { exact: true }).waitFor()
  assert.equal(await editor.locator('img').count(), 0)
  assert.equal(keys.length, 1)
  assert.equal((await (await api.get('/api/pages/' + id)).json()).version, 1)
  await context.setOffline(false)
  await status('已保存到服务器')
  await pending.getByRole('button', { name: '重试', exact: true }).click()
  await pending.waitFor({ state: 'hidden' })
  await status('已保存到服务器')
  assert.ok(keys[0])
  assert.deepEqual(keys, [keys[0], keys[0]])
  const { doc } = await (await api.get('/api/pages/' + id)).json()
  assert.deepEqual(doc.content.map(n => n.type === 'image' ? n.attrs.alt : n.content[0].text), ['甲离线草稿', file.name, '乙'])
  const { id: block, assetId, width, height, src } = doc.content[1].attrs
  assert.deepEqual([block, assetId, width, height], [keys[0], result.asset.id, 1024, 768])
  const original = await api.get(src)
  assert.equal(original.status(), 200)
  assert.deepEqual(await original.body(), file.buffer)
  await page.reload()
  await editor.getByAltText(file.name).waitFor()
  assert.equal(await pending.count(), 0)
})

test('切换页面后上传响应不写入新页，原页保留两份待传文件', async t => {
  const { page, editor, pending, api, release, requests, source, other } = await fixture(t)
  async function open({ title, id }) {
    await page.locator('.ws-page-link').getByText(title, { exact: true }).click()
    await page.waitForURL('/p/' + id)
    await editor.waitFor()
  }
  await open(other)
  const finished = page.waitForEvent('requestfinished', req => req === requests[0])
  release()
  await finished
  assert.equal(await editor.locator('img').count(), 0)
  assert.equal(await pending.count(), 0)
  await open(source)
  for (const file of [first, second]) await pending.getByText(file.name, { exact: true }).waitFor()
  assert.equal(await editor.locator('img').count(), 0)
  assert.equal(requests.length, 1)
  for (const { id } of [source, other]) assert.equal((await api('pages/' + id)).version, 1)
})

test('斜杠命令在插入成功前保留，上传失败或原文改变后可以安全重试', async t => {
  const {page,editor,pending,button,release,verify,requests} = await fixture(t)
  release()
  await verify()
  const target = editor.getByText('丙', {exact:true})
  // Enable Chromium's file chooser interception before typing the command.
  // Subscribing on the same turn as Enter can miss the native dialog.
  const picker = page.waitForEvent('filechooser')
  await target.click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('/tp')
  await page.getByRole('option',{name:/图片/,selected:true}).waitFor()
  await page.keyboard.press('Enter')
  await page.route(upload, r=>r.fulfill({status:503,json:{message:'暂不可用'}}), {times:1})
  const file = image(3)
  await (await picker).setFiles(file)
  await button('重试').waitFor()
  await editor.getByText('/tp',{exact:true}).waitFor()
  const gate = Promise.withResolvers()
  t.after(()=>gate.resolve())
  await page.route(upload,async r=>{await gate.promise;await r.continue()},{times:1})
  await Promise.all([page.waitForRequest(upload),button('重试').click()])
  await editor.getByText('/tp',{exact:true}).click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('保留输入')
  await page.keyboard.press('Escape')
  gate.resolve()
  await page.getByText(/原命令或插入位置已更改/).waitFor()
  assert.equal(await editor.getByAltText(file.name).count(),0)
  assert((await editor.textContent()).includes('/tp保留输入'))
  await button('重试').click()
  await pending.waitFor({state:'hidden'})
  await editor.getByAltText(file.name).waitFor()
  assert((await editor.textContent()).includes('/tp保留输入'))
  assert.equal(requests.length,4)
})

test('图片宽高与浏览器显示一致，保留方向、动图和上传原件', async t => {
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block' })
  t.after(() => context.close())
  const api = context.request
  assert((await api.post('/api/login', { data: { username, password } })).ok())
  const created = await api.post('/api/pages', { data: { title: '图片尺寸 ' + randomUUID() } })
  assert.equal(created.status(), 201)
  const { id } = await created.json()
  const page = await context.newPage()
  await page.goto('/p/' + id)
  const editor = page.locator('.tiptap[contenteditable=true]')
  await editor.locator('p').first().click()
  const formats = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 243
    canvas.height = 123
    const ctx = canvas.getContext('2d')
    const frame = ctx.createImageData(canvas.width,canvas.height)
    let seed = 7
    for (let i = 0; i < frame.data.length; i++) {
      seed = (Math.imul(1664525,seed) + 1013904223) >>> 0
      frame.data[i] = i % 4 === 3 ? 255 : seed >>> 24
    }
    ctx.putImageData(frame,0,0)
    return ['jpeg','webp','png'].map(type=>canvas.toDataURL('image/'+type).split(',')[1])
  })
  const jpeg = Buffer.from(formats[0], 'base64')
  assert(jpeg.length > 8192)
  // APP1 with TIFF orientation 6. Display width and height are transposed.
  const exif = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000','hex')
  const rotated = Buffer.concat([jpeg.subarray(0,2),exif,jpeg.subarray(2)])
  const gifFrame = '21f904000a0000002c0000000001000100000202440100'
  const gif = Buffer.from('47494638396101000100800000000000ffffff'+gifFrame+gifFrame+'3b','hex')
  // 24 x 12, one AV1 still frame, generated from a solid colour.
  const avif = Buffer.from('AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAbAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAAAYAAAADAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAAjbWRhdAoGGBDvbYBAMhEYAAAAUAAAAAHgCXcpRZmbkA==','base64')
  const png = Buffer.from(formats[2],'base64')
  assert(png.length > 8192)
  const files = [
    ['纹理.png',png,243,123], ['手册.png',diagram(4),640,272], ['原图.jpeg',jpeg,243,123], ['旋转.jpeg',rotated,123,243],
    ['动图.gif',gif,1,1], ['纹理.webp',Buffer.from(formats[1],'base64'),243,123], ['纯色.avif',avif,24,12],
    ['回退.jpeg',jpeg,243,123],
  ]
  // Simulate an older server for one upload. All files are stored normally.
  await page.route(upload, async route => {
    const response = await route.fetch()
    const asset = await response.json()
    if (asset.name === '回退.jpeg') {
      delete asset.width
      delete asset.height
    }
    await route.fulfill({response, json:asset})
  })
  await page.evaluate(() => {
    const decode = window.createImageBitmap
    window.bitmapFiles = []
    window.createImageBitmap = (file, ...args) => {
      window.bitmapFiles.push(file.name)
      return decode(file, ...args)
    }
  })
  await page.getByRole('button',{ name:'插入图片', exact:true }).click()
  await page.getByLabel('选择上传文件').setInputFiles(files.map(([name,buffer])=>({
    name, buffer, mimeType:'image/'+name.split('.')[1],
  })))
  await editor.getByAltText('回退.jpeg').waitFor({state:'attached'})
  await page.locator('.editor-uploads').waitFor({state:'hidden'})
  await page.locator('.ws-status').getByText('已保存到服务器',{exact:true}).waitFor({state:'attached'})
  assert.deepEqual(await page.evaluate(()=>window.bitmapFiles),['旋转.jpeg','纹理.webp','纯色.avif','回退.jpeg'])
  const {doc} = await (await api.get('/api/pages/'+id)).json()
  const images = doc.content.filter(n=>n.type==='image').map(n=>n.attrs)
  const expected = files.map(([name,,w,h])=>[name,w,h])
  assert.deepEqual(images.map(n=>[n.alt,n.width,n.height]),expected)
  for (const [i,img] of images.entries()) {
    const original = await api.get(img.src)
    assert.equal(original.status(),200)
    assert.deepEqual(await original.body(),files[i][1])
  }
  await page.reload()
  await editor.getByAltText('回退.jpeg').waitFor({state:'attached'})
  const display = await editor.locator('img').evaluateAll(async imgs => {
    await Promise.all(imgs.map(img=>{ img.loading = 'eager'; return img.decode() }))
    return imgs.map(img=>[img.alt,img.naturalWidth,img.naturalHeight])
  })
  assert.deepEqual(display,expected)
})
