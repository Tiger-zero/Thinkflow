// Use an isolated browser context and a disposable Thinkflow account.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'
import { diagram } from './manual.mjs'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox','--disable-dev-shm-usage'],
})
try {
  const context = await browser.newContext({baseURL, viewport:{width:1360,height:850}, serviceWorkers:'block'})
  context.setDefaultTimeout(15000)
  const page = await context.newPage()
  async function api(path,method='GET',data) {
    const response = await context.request.fetch('/api/'+path,{method,data})
    assert(response.ok(),method+' '+path+' HTTP '+response.status())
    return response.json()
  }
  await api('login','POST',{username,password})
  const upload = await context.request.post('/api/assets',{
    multipart:{file:{name:'示意图.png',mimeType:'image/png',buffer:diagram(1)}},
  })
  assert(upload.ok())
  const {id:assetId} = await upload.json()
  const text = (text, marks) => ({type:'text',text,marks})
  const p = (id,...content) => ({type:'paragraph',attrs:{id},content})
  const target = randomUUID(), other = randomUUID(), nested = randomUUID(), quote = randomUUID()
  const quoted = value => ({type:'blockquote',attrs:{id:quote},content:[p(nested,text(value))]})
  const doc = (...content) => ({type:'doc',content})
  const link = '#b-'+other
  const original = doc(
    p(target,text('取回这段',[{type:'bold'}]),text('跳转',[{type:'link',attrs:{href:link}}])),
    p(other,text('历史首段')),quoted('历史引用'),p(randomUUID(),text('已删除的段落')),
  )
  const current = doc(
    p(other,text('保留首段')),p(target,text('当前内容')),quoted('保留嵌套内容'),
    {type:'image',attrs:{id:randomUUID(),src:'/api/assets/'+assetId,assetId,alt:'保留图片'}},
  )
  const {id,instanceId:baseInstanceId} = await api('pages','POST',{title:'历史段落 '+randomUUID(),doc:original})
  const path = 'pages/'+id
  const save = (baseVersion,doc) => api(path+'/content','PUT',{key:randomUUID(),baseInstanceId,baseVersion,doc})
  await save(1,current)
  const before = await api(path)
  const writes=[]
  page.on('request', request => {
    if(request.method()==='PUT' && request.url().endsWith('/'+path+'/content')) writes.push(request.postDataJSON())
  })
  const button = name => page.getByRole('button',{name,exact:true})
  const dialog = page.getByRole('dialog')
  const root = page.locator('.ws-document .tiptap')
  const saved = () => page.locator('.ws-status').getByText('已保存到服务器',{exact:true}).waitFor({state:'attached'})
  async function review() {
    await button('版本历史').click()
    await dialog.getByRole('button',{name:/^v1 /}).click()
    await button('取回一段').click()
    const select = dialog.getByRole('combobox',{name:'选择段落'})
    assert.equal(await select.locator('option').count(),2)
    await select.selectOption(target)
    await dialog.getByLabel('当前段落').getByText('当前内容').waitFor()
    await dialog.getByLabel('历史段落').getByText('取回这段').waitFor()
  }
  await page.goto('/p/'+id)
  await root.getByText('当前内容').waitFor()
  await review()
  await page.setViewportSize({width:390,height:820})
  await dialog.getByRole('button',{name:'确认取回此段',disabled:true}).waitFor()
  await page.setViewportSize({width:1360,height:850})
  await dialog.getByRole('button',{name:'确认取回此段',disabled:false}).waitFor()
  assert.equal(writes.length,0)
  await page.route('**/api/'+path+'/history/1',route=>route.fulfill({
    status:404,json:{message:'历史版本不存在'},
  }),{times:1})
  await button('确认取回此段').click()
  await dialog.getByRole('alert').filter({hasText:/历史版本/}).waitFor()
  await button('关闭').click()
  assert.equal(await root.locator('p').nth(1).textContent(),'当前内容')
  assert.equal(writes.length,0)
  console.log('PASS 历史段落仅列同 ID 的顶层普通段落，窄屏禁止取回，复核时版本已清理则不写入')

  await review()
  await button('确认取回此段').click()
  await dialog.waitFor({state:'hidden'})
  await root.getByText('取回这段').waitFor()
  assert.equal(await root.locator('strong').textContent(),'取回这段')
  await saved()
  const restored = await api(path)
  assert.equal(restored.version,3)
  assert.equal(writes.length,1)
  assert.equal(writes[0].baseVersion,2)
  assert.equal(restored.doc.content[1].attrs.id,target)
  assert.equal(restored.doc.content[1].content[1].marks[0].attrs.href,link)
  for(const i of [0,2,3]) assert.deepEqual(restored.doc.content[i],before.doc.content[i])
  await page.keyboard.press('Control+z')
  await root.getByText('当前内容').waitFor()
  await saved()
  assert.equal((await api(path)).version,4)
  assert.equal(writes.length,2)
  console.log('PASS 取回仅替换选中段落，保留位置、ID、格式、链接及其他图片和嵌套块，普通保存可一次撤销')

  await review()
  const second = await context.newPage()
  await second.route('**/api/'+path+'/content',route=>route.abort())
  await second.goto('/p/'+id)
  await second.locator('.ws-document .tiptap').getByText('当前内容').click()
  await second.keyboard.insertText('另一窗口')
  await second.getByRole('button',{name:'重试保存'}).waitFor()
  await page.bringToFront()
  await button('确认取回此段').click()
  await dialog.getByRole('alert').filter({hasText:/草稿/}).waitFor()
  assert.equal(writes.length,2)
  await button('关闭').click()
  await second.unroute('**/api/'+path+'/content')
  await second.getByRole('button',{name:'重试保存'}).click()
  await second.locator('.ws-status').getByText('已保存到服务器').waitFor({state:'attached'})
  const remote = await api(path)
  assert.equal(remote.version,5)
  await second.close()
  await page.bringToFront()
  await review()
  await button('确认取回此段').click()
  await button('查看两个版本').waitFor()
  assert.deepEqual((await api(path)).doc,remote.doc)
  assert.equal(writes.length,3)
  assert.equal(writes[2].baseVersion,4)
  console.log('PASS 其他窗口有未同步草稿时拒绝取回，后续服务器并发变化沿用原有冲突机制')
} finally {
  await browser.close()
}
