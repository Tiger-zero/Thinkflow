// Use a disposable workspace. This creates test pages and verifies their committed content.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'
import { diagram } from './manual.mjs'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password, '需要 E2E_ORIGIN、E2E_USER 和 E2E_PASSWORD')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})

try {
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block', viewport: {width:1440, height:900} })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  // Keep Playwright's native chooser interception enabled between quick
  // consecutive key presses and across navigation.
  let choices = 0
  page.on('filechooser', () => choices++)
  async function api(path, data) {
    const response = await context.request.fetch('/api/'+path, { method:data ? 'POST' : 'GET', data })
    assert(response.ok(), path+' HTTP '+response.status())
    return response.json()
  }
  await api('login', {username,password})
  // ProseMirror redoes a block conversion at the end of the changed node.
  // Start at the document end so native redo returns to the heading itself.
  const content = [{type:'paragraph',attrs:{id:randomUUID()}}]
  const {id} = await api('pages', {title:'编辑命令 '+randomUUID(),doc:{type:'doc',content}})
  await page.goto('/p/'+id)
  const editor = page.locator('.ws-document .tiptap[contenteditable=true]')
  const button = name => page.getByRole('button', {name,exact:true})
  const palette = page.getByRole('listbox', {name:'插入内容块'})
  const search = page.getByLabel('搜索内容块')
  const paragraphs = editor.locator('> p')
  const headings = editor.locator('> h2')

  await paragraphs.first().click()
  await page.keyboard.insertText('/h2')
  await palette.waitFor()
  await page.keyboard.press('Enter')
  await headings.first().waitFor()
  await button('撤销').click()
  await headings.first().waitFor({state:'detached'})
  assert.equal(await paragraphs.first().textContent(), '/h2')
  await page.keyboard.press('Control+Shift+z')
  await headings.first().waitFor()
  await page.keyboard.insertText('甲')
  assert.equal(await headings.first().textContent(),'甲')

  await headings.first().hover()
  await button('在块后插入').click()
  await search.fill('h2')
  await search.dispatchEvent('keydown', {key:'Enter',isComposing:true})
  assert.equal(await headings.count(),1)
  await search.press('Enter')
  await page.keyboard.insertText('乙')
  assert.equal(await headings.nth(1).textContent(),'乙')

  await page.keyboard.press('Enter')
  await paragraphs.first().waitFor()
  await button('插入').click()
  await search.fill('二级标题')
  await palette.getByRole('option',{name:'二级标题'}).click()
  await page.keyboard.press('Control+b')
  await page.keyboard.insertText('丙')
  await button('加粗').click()
  await page.keyboard.insertText('丁')
  assert.equal(await headings.nth(2).locator('strong').textContent(),'丙')
  assert.equal(await headings.nth(2).textContent(),'丙丁')

  await page.keyboard.press('Enter')
  await paragraphs.last().waitFor()
  const picked = page.waitForEvent('filechooser')
  await page.keyboard.insertText('/image')
  await palette.waitFor()
  await page.keyboard.press('Enter')
  const chooser = await picked
  await chooser.setFiles([])
  assert.equal(await paragraphs.last().textContent(),'/image')
  await page.locator('.ws-status').getByText('已保存到服务器', {exact:true}).waitFor({state:'attached'})
  const {doc} = await api('pages/'+id)
  assert.deepEqual(doc.content.map(n=>n.type),['heading','heading','heading','paragraph'])
  assert.deepEqual(doc.content.slice(0,3).map(n=>n.attrs.level),[2,2,2])
  assert.deepEqual(doc.content.map(n=>n.content.map(c=>c.text).join('')),['甲','乙','丙丁','/image'])
  assert.equal(new Set(doc.content.map(n=>n.attrs.id)).size,4)
  console.log('PASS 斜杠、加号、工具栏、撤销重做、原生快捷键、输入法保护、取消选图与服务端正文')

  await paragraphs.last().click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('/11x2')
  await palette.getByText(/1.+10/).waitFor()
  await page.keyboard.press('Enter')
  assert.equal(await paragraphs.last().textContent(),'/11x2')
  assert.equal(await editor.locator('table').count(),0)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Shift+Home')
  await page.keyboard.insertText('/2*3')
  await palette.getByRole('option',{name:/2 列 3 行/}).waitFor()
  await page.keyboard.press('Enter')
  const table = editor.locator('table')
  await table.waitFor()
  assert.equal(await table.locator('tr').count(),3)
  assert.equal(await table.locator('th').count(),2)
  assert.equal(await table.locator('td').count(),4)
  await button('撤销').click()
  await table.waitFor({state:'detached'})
  assert.equal(await paragraphs.last().textContent(),'/2*3')
  await page.keyboard.press('Shift+Home')
  await page.keyboard.insertText('/fgx')
  await palette.getByRole('option',{name:'分割线'}).click()
  await editor.locator('hr').waitFor()
  await page.keyboard.insertText('甲、乙')
  await page.keyboard.press('Shift+Home')
  await button('下划线').click()
  assert.equal(await paragraphs.last().locator('u').textContent(),'甲、乙')
  await page.keyboard.press('End')
  await page.keyboard.press('Shift+Home')
  await button('选区删除线').click()
  assert.equal(await paragraphs.last().locator('s').textContent(),'甲、乙')
  await button('行内代码').click()
  assert.equal(await paragraphs.last().locator('code').textContent(),'甲、乙')
  await page.locator('.ws-status').getByText('已保存到服务器', {exact:true}).waitFor({state:'attached'})
  const saved = (await api('pages/'+id)).doc.content
  assert.equal(saved.at(-2).type,'horizontalRule')
  assert.equal(saved.at(-1).content[0].marks[0].type,'code')
  console.log('PASS 无效尺寸保留、列行顺序、撤销、分割线、选区与工具栏格式、服务端正文')

  const slots = Array.from({length:3},()=>({type:'paragraph',attrs:{id:randomUUID()}}))
  const upload = await api('pages',{title:'文件命令 '+randomUUID(),doc:{type:'doc',content:slots}})
  await page.goto('/p/'+upload.id)
  const image = {name:'样图.png',mimeType:'image/png',buffer:diagram(4)}
  const slot = i=>editor.locator('[data-id="'+slots[i].attrs.id+'"]')
  const save = ()=>page.locator('.ws-status').getByText('已保存到服务器',{exact:true}).waitFor({state:'attached'})
  async function select(i,query,file) {
    await slot(i).click()
    await page.keyboard.insertText(query)
    await palette.waitFor()
    const event = page.waitForEvent('filechooser')
    await page.keyboard.press('Enter')
    await (await event).setFiles(file)
  }
  await page.evaluate(()=>{
    const original = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function(...args) {
      if (this.name==='files') {
        IDBObjectStore.prototype.put = original
        throw new DOMException('存储空间不足','QuotaExceededError')
      }
      return original.apply(this,args)
    }
  })
  await select(0,'/tp',image)
  await page.getByText(/无法暂存文件/).waitFor()
  assert.equal(await slot(0).textContent(),'/tp')
  await page.route('**/api/assets',route=>route.fulfill({status:503,json:{message:'上传失败'}}),{times:1})
  await select(1,'/img',image)
  await button('重试').waitFor()
  assert.equal(await slot(1).textContent(),'/img')
  await save()
  await page.reload()
  await button('重试').click()
  await editor.locator('img').waitFor()
  await page.locator('.editor-uploads').waitFor({state:'hidden'})
  await save()
  assert.deepEqual((await api('pages/'+upload.id)).doc.content.map(n=>n.type),['paragraph','image','paragraph'])

  const gate = Promise.withResolvers()
  let attachmentPosts = 0
  page.on('request',request=>{
    if (request.method()==='POST' && request.url().endsWith('/api/assets')) attachmentPosts++
  })
  await page.route('**/api/assets',async route=>{await gate.promise; await route.continue()},{times:1})
  const sending = page.waitForRequest('**/api/assets')
  await select(2,'/wj',{name:'附件.txt',mimeType:'text/plain',buffer:Buffer.from('原文')})
  await sending
  await slot(2).click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('保留新输入')
  gate.resolve()
  await button('重试').waitFor()
  assert.equal(attachmentPosts,1)
  assert.equal(await slot(2).textContent(),'/wj保留新输入')
  await button('重试').click()
  await editor.locator('[data-attachment]').waitFor()
  assert.equal(attachmentPosts,1,'同一页面重试插入已上传文件不能再次创建资产')
  await save()
  const blocks = (await api('pages/'+upload.id)).doc.content
  assert.deepEqual(blocks.map(n=>n.type),['paragraph','image','paragraph','attachment'])
  assert.equal(blocks[0].content[0].text,'/tp')
  assert.equal(blocks[2].content[0].text,'/wj保留新输入')
  assert.equal(choices,4,'取消一次、选择三个文件，每个命令只打开一次选择器')
  console.log('PASS 暂存及上传失败保留原输入、刷新后原位重试、续写时保护正文')
} finally {
  await browser.close()
}
