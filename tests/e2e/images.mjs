// Isolated test account only. Keep cookies, IndexedDB and localStorage shared
// between the two tabs. A failed HTTP response must never re-scope a file.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'
import { diagram } from './manual.mjs'

const { E2E_ORIGIN:baseURL, E2E_USER:username, E2E_PASSWORD:password } = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({
  executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args:['--no-sandbox','--disable-dev-shm-usage'],
})
try {
  const context = await browser.newContext({baseURL,serviceWorkers:'block',viewport:{width:1366,height:850}})
  context.setDefaultTimeout(15000)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror',error=>errors.push(error.message))
  async function api(path,data) {
    const response = await context.request.fetch('/api/'+path,{method:data?'POST':'GET',data})
    assert(response.ok(),path+' '+response.status())
    return response.json()
  }
  const make = ()=>api('pages',{title:'图片 '+randomUUID(),doc:{type:'doc',content:[
    {type:'paragraph',content:[{type:'text',text:'插入位置'}]},
  ]}})
  await api('login',{username,password})
  const user = await api('me')
  const source = await make(), target = await make()
  const main = page.locator('.ws-document .tiptap')
  const button = name=>page.getByRole('button',{name,exact:true})
  const save = ()=>page.locator('.ws-status').getByText('已保存到服务器',{exact:true}).waitFor({state:'attached'})
  async function focus() {
    await main.getByText('插入位置',{exact:true}).click()
    await page.keyboard.press('End')
  }
  async function choose(name) {
    await focus()
    await button('插入图片').click()
    await page.getByLabel('选择上传文件').setInputFiles({name,mimeType:'image/png',buffer:diagram(3)})
  }
  const uploads = [], checks = []
  context.on('request',request=>{
    const path = new URL(request.url()).pathname
    if (path==='/api/assets' && request.method()==='POST') uploads.push(request)
    if (path.startsWith('/api/assets/') && request.method()==='HEAD') checks.push(request)
  })
  await page.goto('/p/'+source.id)
  await choose('原图.png')
  await main.getByAltText('原图.png').waitFor()
  await save()
  const first = (await api('pages/'+source.id)).doc.content.find(node=>node.type==='image')
  assert(first)
  const src = first.attrs.src

  await page.goto('/p/'+target.id)
  await focus()
  await button('最近图片').click()
  const recent = page.getByRole('dialog',{name:'最近图片'})
  const insert = button('插入图片「原图.png」')
  async function deny(route) {
    if (route.request().method()==='HEAD') return route.fulfill({status:403})
    await route.continue()
  }
  await page.route('**'+src,deny)
  await insert.click()
  await recent.getByRole('alert').waitFor()
  assert.equal(await main.locator('img').count(),0)
  await page.unroute('**'+src,deny)
  await insert.click()
  const image = main.getByAltText('原图.png')
  await image.waitFor()
  await save()
  const reused = (await api('pages/'+target.id)).doc.content.find(node=>node.type==='image')
  assert.equal(reused.attrs.assetId,first.attrs.assetId)
  assert.notEqual(reused.attrs.id,first.attrs.id)
  assert.equal(uploads.length,1)
  assert.equal(checks.length,2)
  for (const request of [uploads[0],...checks]) {
    const headers = await request.allHeaders()
    assert.equal(headers['x-thinkflow-instance'],source.instanceId)
    assert.equal(headers['x-thinkflow-user'],user.id)
  }
  console.log('PASS 最近图片复用实时核对权限，拒绝失效目标，通过后分配新块且不重复上传')

  const zoom = page.getByRole('dialog',{name:'查看大图'})
  await image.click()
  assert.equal(await zoom.count(),0)
  assert(await main.evaluate(el=>document.activeElement===el))
  await page.keyboard.press('Control+a')
  assert.match(await page.evaluate(()=>getSelection().toString()),/插入位置/)
  await image.dblclick()
  await zoom.waitFor()
  await page.keyboard.press('Escape')
  await zoom.waitFor({state:'hidden'})
  console.log('PASS 编辑时单击图片保留编辑器焦点与全选，双击放大')

  await page.setViewportSize({width:390,height:780})
  await page.locator('.ws-document .tiptap[contenteditable=false]').waitFor()
  await image.click()
  await zoom.waitFor()
  assert.equal(await zoom.locator('img').getAttribute('src'),new URL(src,baseURL).href)
  await zoom.getByText('原始尺寸',{exact:true}).click()
  await zoom.getByText('适应窗口',{exact:true}).waitFor()
  await page.keyboard.press('Escape')
  await zoom.waitFor({state:'hidden'})
  assert.equal((await api('pages/'+target.id)).version,2)
  console.log('PASS 窄屏只读放大、原始尺寸、退出均不改正文版本')

  await page.setViewportSize({width:1366,height:850})
  await page.route('**/api/assets',route=>route.fulfill({status:503,json:{message:'稍后重试'}}),{times:1})
  await choose('待传.png')
  await button('重试').waitFor()
  const pending = page.locator('.editor-uploads')
  await pending.getByText('待传.png',{exact:true}).waitFor()
  await page.reload()
  await pending.getByText('待传.png',{exact:true}).waitFor()
  const other = await context.newPage()
  await other.goto('/p/'+target.id)
  await other.locator('.ws-document .tiptap').getByText('插入位置').click()
  await other.getByRole('button',{name:'最近图片',exact:true}).click()
  await other.getByRole('button',{name:'找回待传文件'}).click()
  await other.getByText('其他会话 · 待传.png').waitFor()
  assert.equal(await other.locator('.editor-uploads').count(),0)
  await other.close()
  assert.equal(uploads.length,2)

  // Add a row in the old v1 shape. It must never appear in the live retry list.
  await page.evaluate(async id=>{
    const open = indexedDB.open('thinkflow-pending-files')
    await new Promise((resolve,reject)=>{
      open.onerror = ()=>reject(open.error)
      open.onsuccess = ()=>{
        const tx=open.result.transaction('files','readwrite')
        tx.objectStore('files').put({id:crypto.randomUUID(),page:'/p/'+id,kind:'attachment',
          file:new File(['legacy'],'旧文件.txt',{type:'text/plain'})})
        tx.oncomplete = ()=>{open.result.close();resolve()}
        tx.onabort = ()=>reject(tx.error)
      }
    })
  },target.id)
  await page.reload()
  await pending.getByText('待传.png',{exact:true}).waitFor()
  assert.doesNotMatch(await pending.innerText(),/旧文件/)
  await focus()
  await button('最近图片').click()
  assert.equal(await button('插入图片「待传.png」').count(),0)
  await button('找回待传文件').click()
  await page.getByText('旧版 · 旧文件.txt').waitFor()
  const download = page.waitForEvent('download')
  await button('下载到本机').click()
  assert.equal((await download).suggestedFilename(),'旧文件.txt')
  await button('移除旧记录').click()
  await button('确认移除').click()
  await page.getByText('本页没有其他待传文件。').waitFor()
  await button('关闭').click()
  assert.equal(uploads.length,2)
  console.log('PASS 本会话重载接续，另一标签不接管，失败上传不进入最近图片，旧版文件显式下载与移除')

  // Simulate a restored site / switched account with the same page UUID.
  for (const path of ['pages/'+target.id,'me']) {
    const old = await api(path)
    const changed = path==='me' ? {...old,id:randomUUID()} : {...old,instanceId:randomUUID()}
    await page.route('**/api/'+path,route=>route.fulfill({json:changed}),{times:1})
    await page.reload()
    await focus()
    await button('最近图片').click()
    await recent.getByText(/本机尚未记录/).waitFor()
    await button('找回待传文件').click()
    await page.getByText('本页没有其他待传文件。').waitFor()
    assert.equal(await pending.count(),0)
  }
  assert.equal(uploads.length,2)
  await page.reload()
  await pending.getByText('待传.png',{exact:true}).waitFor()
  await button('移除').click()
  await pending.waitFor({state:'hidden'})
  assert.equal((await api('pages/'+target.id)).version,2)
  assert.deepEqual(errors,[])
  console.log('PASS 同页地址切换账号或恢复站点后，不能读取之前的待传队列或复用列表')
} finally { await browser.close() }
