// Disposable account only. Requires the built app and a secure service worker origin.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

const {E2E_ORIGIN:baseURL, E2E_USER:username, E2E_PASSWORD:password} = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox','--disable-dev-shm-usage'],
})
const context = await browser.newContext({baseURL,viewport:{width:1360,height:840}})
context.setDefaultTimeout(15000)
const page = await context.newPage()
const errors = []
page.on('pageerror',err=>errors.push(err.message))
const button = (name,tab=page)=>tab.getByRole('button',{name,exact:true})
const main = page.locator('.ws-document .tiptap')
const sidebar = page.locator('.ws-sidebar')
const dialog = page.getByRole('dialog')
const tag = randomUUID().slice(0,8)
const text = value=>({type:'text',text:value})
const paragraph = (id,...content)=>({type:'paragraph',attrs:{id},content})
const documentOf = (...content)=>({type:'doc',content})
const settingsPath = 'page-settings'
async function api(path,method='GET',data) {
  const res=await context.request.fetch('/api/'+path,{method,data})
  assert(res.ok(),method+' '+path+' '+res.status())
  return res.status()===204 ? null : res.json()
}
async function more(label) {
  await button('更多操作').click()
  await button(label).click()
}
async function titled(title) {
  await button('新建页面',sidebar).click()
  await dialog.getByLabel('页面名称').fill(title)
}
const snapshot=id=>api('pages/'+id)
const byTitle=async title=>(await api('pages')).filter(p=>p.title===title)
let original
try {
  await api('login','POST',{username,password})
  original=await api(settingsPath)
  const target=randomUUID()
  const linked={...text('查看标题'),marks:[{type:'link',attrs:{href:'#b-'+target}}]}
  const source=await api('pages','POST',{title:'样本 '+tag,doc:documentOf(
    paragraph(target,text('旧内容')),paragraph(randomUUID(),linked),paragraph(randomUUID()))})
  const path='/p/'+source.id
  await page.goto(path)
  await main.getByText('旧内容').waitFor()
  await page.waitForFunction(()=>!!navigator.serviceWorker.controller)

  const updated=page.waitForResponse(r=>r.url().endsWith('/api/pages') && r.request().method()==='GET')
  await more('设为个人模板')
  await updated
  const title='模板副本 '+tag
  await titled(title)
  await dialog.getByLabel('个人模板').selectOption(source.id)
  await dialog.getByLabel('来源正文预览').getByText('旧内容').waitFor()
  const update = await snapshot(source.id)
  update.doc.content[0].content=[text('新内容')]
  await api('pages/'+source.id+'/content','PUT',{baseVersion:update.version,baseInstanceId:update.instanceId,key:randomUUID(),doc:update.doc})
  await button('创建').click()
  await dialog.getByRole('alert').filter({hasText:/重新预览/}).waitFor()
  assert.equal((await byTitle(title)).length,0)
  await button('刷新预览').click()
  await dialog.getByLabel('来源正文预览').getByText('新内容').waitFor()
  const requests=[]
  await page.route('**/api/pages',async route=>{
    if(route.request().method()!=='POST') return route.continue()
    requests.push(route.request().postDataJSON())
    if(requests.length!==1) return route.continue()
    const response=await route.fetch()
    assert.equal(response.status(),201)
    await route.abort('failed')
  })
  await button('创建').click()
  await button('重试原请求').waitFor()
  // Reading this page already proves the instance. A settings outage
  // during startup must not hide a potentially committed request.
  await page.route('**/api/page-settings',route=>route.fulfill({status:503,json:{message:'稍后重试'}}),{times:1})
  await page.reload()
  await main.waitFor()
  await titled(title)
  await button('创建').click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(requests.length,1,'同名同父级的未确认请求应先核对，不应发送第二个键')
  await button('重试原请求').click()
  await page.waitForURL(url=>url.pathname!==path)
  await main.getByText('新内容').waitFor()
  const copies = await byTitle(title)
  assert.equal(copies.length,1)
  assert(requests[0].key)
  assert.deepEqual(requests[0],requests[1])
  const copy=await snapshot(copies[0].id)
  assert.notEqual(copy.doc.content[0].attrs.id,target)
  assert.equal(copy.doc.content[1].content[0].marks[0].attrs.href,'#b-'+copy.doc.content[0].attrs.id)
  assert(!copy.isTemplate)
  await more('创建页面副本')
  await dialog.getByLabel('来源正文预览').getByText('新内容').waitFor()
  await button('创建副本').click()
  await page.waitForURL(url=>url.pathname!=='/p/'+copy.id)
  const second=await snapshot(new URL(page.url()).pathname.split('/').at(-1))
  assert.notEqual(second.doc.content[0].attrs.id,copy.doc.content[0].attrs.id)
  console.log('PASS 模板过期阻止建页，刷新预览后回执丢失，重载按原键重试，副本 ID 与自链接正确')

  const child='子页 '+tag
  await main.locator('p').last().click()
  await page.keyboard.type('/zy')
  await page.getByRole('option',{name:'新建子页'}).click()
  await dialog.getByLabel('页面名称').fill(child)
  await button('创建').click()
  await page.getByText('子页已创建，链接已插入正文。').waitFor()
  const [created]=await byTitle(child)
  assert.equal(created.parentId,second.id)
  assert.equal(await main.getByText(child).getAttribute('href'),'/p/'+created.id)
  await page.keyboard.press('Control+z')
  await main.getByText('/zy').waitFor()
  assert.equal((await byTitle(child)).length,1)
  await button('关闭子页提示').click()
  const release=Promise.withResolvers()
  await page.route('**/api/pages',async route=>{
    if(route.request().method()!=='POST') return route.fallback()
    const response=await route.fetch()
    await release.promise
    await route.fulfill({response})
  },{times:1})
  await main.getByText('/zy').click()
  await page.keyboard.press('End')
  await page.keyboard.press('Backspace')
  await page.keyboard.type('y')
  await page.getByRole('option',{name:'新建子页'}).click()
  await dialog.getByLabel('页面名称').fill('延迟 '+tag)
  const delayed=page.waitForRequest(req=>req.method()==='POST' && req.url().endsWith('/api/pages'))
  await button('创建').click()
  await delayed
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  await page.keyboard.press('Control+k')
  await page.getByRole('searchbox').waitFor()
  release.resolve()
  await page.getByText(/子页已创建，未插入链接/).waitFor({state:'attached'})
  await page.getByRole('searchbox').waitFor()
  await page.keyboard.press('Escape')
  await main.getByText('/zy').waitFor()
  await button('关闭子页提示').click()
  console.log('PASS 子页命令在原位置插入内链，单次撤销后保留子页')

  await more('工作区设置')
  const newZone=original.timeZone==='UTC' ? 'Asia/Shanghai' : 'UTC'
  const changed=page.waitForResponse(r=>r.url().endsWith('/api/timezone'))
  await dialog.getByLabel('今日速记时区').selectOption(newZone)
  assert((await changed).ok())
  await button('关闭').click()
  const settings=await api(settingsPath)
  assert.equal(settings.timeZone,newZone)
  const oldDay=(await api('pages')).find(p=>p.dailyDate===settings.date)
  const other=await context.newPage()
  await other.goto(path)
  await other.locator('.ws-document .tiptap').waitFor()
  const openDay = async tab=>{
    const response=tab.waitForResponse(r=>r.url().endsWith('/api/today'))
    await button('今日速记',tab).click()
    const day=await (await response).json()
    await tab.waitForURL('/p/'+day.id)
    return day.id
  }
  const [day, same]=await Promise.all([openDay(page),openDay(other)])
  assert.equal(day,same)
  assert.equal((await api('pages')).filter(p=>p.dailyDate===settings.date).length,1)
  await other.close()
  await page.goto(path)
  await main.waitFor()
  await context.setOffline(true)
  await button('今日速记').click()
  await page.waitForURL('/p/'+day)
  await main.waitFor()
  if(!oldDay) {
    await main.locator('p').first().click()
    await page.keyboard.insertText('离线速记 '+tag)
    await page.locator('.ws-status').getByText('草稿已存本机',{exact:true}).waitFor()
    await context.setOffline(false)
    await page.locator('.ws-status').getByText('已保存到服务器',{exact:true}).waitFor()
    assert.equal((await snapshot(day)).doc.content[0].content[0].text,'离线速记 '+tag)
    await api('pages/'+day,'DELETE')
    await button('今日速记').click()
    await page.getByRole('alert').filter({hasText:/回收站/}).waitFor()
    assert.equal((await api('pages')).filter(p=>p.dailyDate===settings.date).length,1)
    await api('pages/'+day+'/restore','POST')
  }
  assert.deepEqual(errors,[])
  console.log('PASS 账号时区、双标签同日唯一、已缓存今日页离线接续与回收站保护')
} finally {
  await context.setOffline(false)
  if(original) await api('timezone','PUT',{timeZone:original.timeZone,baseInstanceId:original.instanceId,baseUserId:original.userId})
  await browser.close()
}
