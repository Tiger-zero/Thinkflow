// Run against a disposable production build with its service worker enabled.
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
  const context = await browser.newContext({ baseURL, viewport: {width:1440,height:900} })
  context.setDefaultTimeout(12000)
  const page = await context.newPage()
  async function api(path,data) {
    const response = await context.request.fetch('/api/'+path,{method:data?'POST':'GET',data})
    assert(response.ok(),path+' HTTP '+response.status())
    return response.json()
  }
  await api('login',{username,password})
  const text = value => ({type:'text',text:value})
  const block = (value='', type='paragraph') => ({type,attrs:{id:randomUUID()},content:value?[text(value)]:[]})
  const tag = randomUUID().slice(0,8)
  const local = '本页注释'+tag, remote = '远程节选'+tag, title = '手册'+tag
  const destination = block(remote)
  const legacyId = ()=>'A'+randomUUID().slice(1).toUpperCase()
  destination.attrs.id = legacyId()
  const other = await api('pages',{title,doc:{type:'doc',content:[
    {type:'blockquote',attrs:{id:randomUUID()},content:[destination]},
  ]}})
  const slots = [block('阅读'),block(),block(),block('保留粗体'),block(local),block('示例','codeBlock'),block(),block(),block(),block()]
  slots[4].attrs.id = legacyId()
  slots[3].content[0].marks = [{type:'bold'}]
  const source = await api('pages',{title:'引用测试'+tag,doc:{type:'doc',content:slots}})
  const root = page.locator('.ws-document .tiptap[contenteditable=true]')
  const row = i=>root.locator('[data-id="'+slots[i].attrs.id+'"]')
  const button = name=>page.getByRole('button',{name,exact:true})
  const dialog = page.getByRole('dialog')
  const saved = ()=>page.locator('.ws-status').getByText('已保存到服务器',{exact:true}).waitFor({state:'attached'})
  async function typeAt(i,value) {
    await row(i).click()
    await page.keyboard.press('End')
    await page.keyboard.type(value)
  }
  async function search(term,scope) {
    const box = dialog.getByRole('searchbox',{name:scope === 'body' ? '搜索内容块' : '搜索页面'})
    await box.fill(term)
    const hit = dialog.getByRole('listbox',{name:'搜索结果'}).getByRole('option')
    await hit.getByText(term,{exact:true}).waitFor()
    assert.equal(await hit.count(),1)
    assert.equal(await dialog.getByRole('button',{name:'并排查看'}).count(),0)
    return box
  }
  const path = '/p/'+other.id
  const cross = path+'#b-'+destination.attrs.id.toLowerCase()
  const anchor = '#b-'+slots[4].attrs.id.toLowerCase()
  await page.goto(path)
  await root.getByText(remote).waitFor()
  await page.waitForFunction(()=>!!navigator.serviceWorker.controller)
  await page.goto('/p/'+source.id)
  await typeAt(0,'[[')
  const box = await search(title,'title')
  await box.dispatchEvent('keydown',{key:'Enter',isComposing:true})
  assert(await dialog.isVisible())
  await box.press('Enter')
  await row(0).locator('a').waitFor()
  assert.equal(await row(0).locator('a').getAttribute('href'),path)
  assert.equal(await row(0).textContent(),'阅读'+title)
  await page.keyboard.press('Control+z')
  assert.equal(await row(0).textContent(),'阅读[[')
  assert.equal(await dialog.count(),0)
  await page.keyboard.press('Control+Shift+z')
  await row(0).locator('a').waitFor()

  await typeAt(1,'((')
  await (await search(local,'body')).press('Enter')
  await row(1).locator('a').waitFor()
  assert.equal(await row(1).locator('a').getAttribute('href'),anchor)
  await typeAt(2,'((')
  await (await search(remote,'body')).press('Enter')
  await row(2).locator('a').waitFor()
  assert.equal(await row(2).locator('a').getAttribute('href'),cross)

  await row(3).click()
  await page.keyboard.press('End')
  await page.keyboard.press('Shift+Home')
  await button('插入链接').click()
  await button('选择页面').click()
  await (await search(title,'title')).press('Enter')
  await row(3).locator('a').waitFor()
  assert.equal(await row(3).locator('strong').textContent(),'保留粗体')
  assert.equal(await row(3).locator('a').textContent(),'保留粗体')
  assert.equal(await row(3).locator('a').getAttribute('href'),path)
  await typeAt(5,'[[')
  assert.equal(await dialog.count(),0)
  await row(6).click()
  const ime = await context.newCDPSession(page)
  await ime.send('Input.imeSetComposition',{text:'[[',selectionStart:2,selectionEnd:2})
  assert.equal(await dialog.count(),0)
  await ime.send('Input.insertText',{text:'组词'})
  await ime.detach()
  assert.equal(await row(6).textContent(),'组词')
  await typeAt(6,'((')
  await dialog.waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  assert.equal(await row(6).textContent(),'组词((')
  console.log('PASS 页面、同页块、跨页嵌套段落、选区格式、撤销与取消')

  await typeAt(7,'[[')
  const denied = await search(title,'title')
  await page.route('**/api/pages/'+other.id,route=>route.fulfill({status:403,json:{message:'权限已变'}}),{times:1})
  await denied.press('Enter')
  await dialog.getByRole('alert').filter({hasText:'目标页面或内容块不可用。'}).waitFor()
  await button('取消').click()
  assert.equal(await row(7).textContent(),'[[')
  await saved()
  const snapshot = await api('pages/'+source.id)
  const hrefAt = (doc,i)=>doc.content[i].content.find(n=>n.marks?.some(m=>m.type==='link')).marks.find(m=>m.type==='link').attrs.href
  assert.deepEqual([0,1,2,3].map(i=>hrefAt(snapshot.doc,i)),[path,anchor,cross,path])

  const tab = await context.newPage()
  await tab.goto('/p/'+source.id)
  await tab.locator('.ws-document .tiptap a[href="'+cross+'"]').waitFor()
  const fresh = '另一标签新建'+tag
  await tab.locator('.ws-sidebar').getByRole('button',{name:'新建页面',exact:true}).click()
  await tab.getByLabel('页面名称').fill(fresh)
  await tab.getByRole('button',{name:'创建',exact:true}).click()
  await tab.locator('.ws-doc-heading').getByText(fresh,{exact:true}).waitFor()
  const newPath = new URL(tab.url()).pathname
  await tab.close()
  await typeAt(9,'[[')
  const match = await search(fresh,'title')
  assert.equal(await dialog.locator('option[value="'+newPath.split('/').at(-1)+'"]').count(),0,'本标签页面树尚未刷新')
  await match.press('Enter')
  await row(9).locator('a').waitFor()
  assert.equal(await row(9).locator('a').getAttribute('href'),newPath)
  await saved()
  assert.equal(hrefAt((await api('pages/'+source.id)).doc,9),newPath)
  await context.setOffline(true)
  await page.reload()
  await typeAt(8,'((')
  // The newly inserted reference is itself an offline body match. Limit the
  // query to the original page so its nested paragraph is the sole result.
  await dialog.getByRole('combobox',{name:/页面范围/}).selectOption(other.id)
  const cached = await search(remote,'body')
  await dialog.getByText(/仅搜索本机已缓存/).waitFor()
  await cached.press('Enter')
  await row(8).locator('a').waitFor()
  assert.equal(await row(8).locator('a').getAttribute('href'),cross)
  await page.locator('.ws-status').getByText('草稿已存本机',{exact:true}).waitFor({state:'attached'})
  await context.setOffline(false)
  await saved()
  assert.equal(hrefAt((await api('pages/'+source.id)).doc,8),cross)
  await row(1).locator('a').click({modifiers:['Control']})
  await page.waitForURL('/p/'+source.id+anchor)
  assert(await row(4).evaluate(node=>node.contains(getSelection().anchorNode)),'小写锚点定位大写 UUID 的原段落')
  console.log('PASS 权限失效保留输入、多标签可读、断网重载、离线引用与联网回读')
} finally {
  await browser.close()
}
