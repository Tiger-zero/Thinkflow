// Run only with a disposable admin account. Never print reader credentials.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'
import { diagram } from './manual.mjs'

const {E2E_ORIGIN:baseURL,E2E_USER:username,E2E_PASSWORD:password} = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({
  executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args:['--no-sandbox','--disable-dev-shm-usage'],
})
const author = await browser.newContext({baseURL,viewport:{width:1360,height:860}})
const guest = await browser.newContext({baseURL,viewport:{width:390,height:844}})
const tag = randomUUID().slice(0,8)
const name = '读者-'+tag
const errors = [], calls = []
const page = await author.newPage(), reader = await guest.newPage()
for(const tab of [page,reader]) {
  tab.setDefaultTimeout(18000)
  tab.on('pageerror',e=>errors.push(e.message))
}
reader.on('request',r=>{
  const path=new URL(r.url()).pathname
  if(path.startsWith('/api/')) calls.push(path)
})
const button=(tab,label)=>tab.getByRole('button',{name:label,exact:true})
const manage=page.getByRole('dialog',{name:'只读分享'})
const body=reader.getByRole('document',{name:'分享正文'})
const click=label=>button(manage,label).click()
const field=label=>manage.getByLabel(label,{exact:true})
const focus=()=>reader.evaluate(()=>window.dispatchEvent(new Event('focus')))
async function api(path,method='GET',data) {
  const res=await author.request.fetch('/api/'+path,{method,data})
  assert(res.ok(),method+' '+path+' '+res.status())
  return res.status()===204 ? undefined : res.json()
}
async function file(filename,mimeType,buffer) {
  const res=await author.request.post('/api/assets',{multipart:{file:{name:filename,mimeType,buffer}}})
  assert.equal(res.status(),201)
  return res.json()
}
async function grant() {
  await manage.getByRole('combobox',{name:'有效期'}).selectOption('1')
  await click('授权阅读')
  const url=await field('分享链接').inputValue()
  assert.equal(new URL(url).origin,new URL(baseURL).origin)
  assert.match(new URL(url).pathname,/^\/s\/[0-9a-f-]{36}$/)
  assert(!new URL(url).search && !new URL(url).hash)
  return url
}
async function assertUncached() {
  const state=await reader.evaluate(async()=>({
    local:localStorage.length,session:sessionStorage.length,db:(await indexedDB.databases()).length,
    caches:(await caches.keys()).length,registrations:(await navigator.serviceWorker.getRegistrations()).length,
  }))
  assert.deepEqual(state,{local:0,session:0,db:0,caches:0,registrations:0})
}
let scope
try {
  await api('login','POST',{username,password})
  const settings=await api('sharing')
  assert(settings.admin && !settings.enabled,'请在未开启分享的独立测试站点上运行')
  scope={baseUserId:settings.userId,baseInstanceId:settings.instanceId}
  const image=await file('图.png','image/png',diagram(2))
  const attachment=await file('说明.txt','text/plain',Buffer.from('附件正文'))
  const current=await api('pages','POST',{title:'分享测试 '+tag})
  const path='pages/'+current.id
  const child=await api('pages','POST',{title:'私有子页 '+tag,parentId:current.id})
  const paragraph=randomUUID()
  const content=[
    {type:'paragraph',attrs:{id:paragraph},content:[{type:'text',text:'只读内容',marks:[{type:'link',attrs:{href:'/p/'+child.id}}]}]},
    {type:'image',attrs:{id:randomUUID(),assetId:image.id,src:'/api/assets/'+image.id,alt:'说明图'}},
    {type:'attachment',attrs:{id:randomUUID(),assetId:attachment.id,name:'说明.txt'}},
  ]
  const save=(baseVersion,blocks)=>api(path+'/content','PUT',{baseVersion,baseInstanceId:current.instanceId,key:randomUUID(),doc:{type:'doc',content:blocks}})
  await save(1,content)
  await page.goto('/p/'+current.id)
  await page.locator('.ws-document .tiptap').getByText('只读内容').waitFor()
  await button(page,'更多操作').click()
  await button(page,'只读分享').click()
  await click('开启分享')
  await click('新建只读账号')
  await field('新账号名称').fill(name)
  await click('创建账号')
  const secret=await field('登录密码').inputValue()
  assert(secret.length>=24)
  await click('已保存密码')
  assert.equal(await field('读者账号').inputValue(),name)
  assert.equal(await field('登录密码').count(),0)
  const url=await grant()
  const id=new URL(url).pathname.split('/').at(-1)
  const endpoint='/api/shared/'+id
  const imageURL=endpoint+'/assets/'+image.id
  for(const resource of [endpoint,imageURL]) assert.equal((await guest.request.get(resource)).status(),401)
  await reader.goto(url)
  await reader.getByLabel('账号',{exact:true}).fill(name)
  await reader.locator('input[name=password]').fill(secret)
  await button(reader,'登录').click()
  await body.getByText('只读内容').waitFor()
  assert.equal(await body.getAttribute('contenteditable'),'false')
  assert.equal(await body.locator('a[href^="/p/"]').count(),0)
  assert.equal(await body.locator('img').getAttribute('src'),imageURL)
  await body.locator('img').evaluate(img=>img.decode())
  const downloadURL=await body.getByText('说明.txt').getAttribute('href')
  assert.equal(downloadURL,endpoint+'/assets/'+attachment.id)
  const download=await guest.request.get(downloadURL)
  assert.equal(await download.text(),'附件正文')
  assert.match(download.headers()['cache-control'],/no-store/)
  assert(calls.every(p=>p==='/api/login'||p===endpoint||p.startsWith(endpoint+'/assets/')),calls.join(','))
  for(const route of ['pages','pages/'+child.id,path+'/history',path+'/backlinks','assets/'+image.id,'backups','retention'])
    assert.equal((await guest.request.get('/api/'+route)).status(),403,route)
  await assertUncached()
  console.log('PASS 指定账号在线阅读，失效身份拒绝，附件走独立授权，正文链接禁用，读者没有作者接口与离线存储')
  await guest.setOffline(true)
  await reader.getByText(/当前离线/).waitFor()
  assert.equal(await body.count(),0)
  await guest.setOffline(false)
  await body.getByText('只读内容').waitFor()
  await api(path,'PATCH',{title:'新标题 '+tag})
  await focus()
  await reader.getByRole('heading',{name:'新标题 '+tag}).waitFor()
  await save(2,[{type:'paragraph',attrs:{id:paragraph},content:[{type:'text',text:'新的正文'}]}])
  await focus()
  await body.getByText('新的正文').waitFor()
  assert.equal((await guest.request.get(imageURL)).status(),404)
  await api(path+'/history/2/restore','POST',{baseVersion:3,baseInstanceId:current.instanceId,key:randomUUID()})
  await focus()
  await body.getByText('只读内容').waitFor()
  assert((await guest.request.get(imageURL)).ok())
  await click('刷新列表')
  await manage.getByText(/上次访问/).waitFor()
  await click('撤销授权')
  await manage.getByText('本页有效授权（0）').waitFor()
  for(const resource of [endpoint,imageURL,downloadURL]) assert.equal((await guest.request.get(resource)).status(),404)
  await focus()
  await reader.getByText(/分享已失效/).waitFor()
  assert.equal(await body.count(),0)
  await assertUncached()
  console.log('PASS 断网清空，复网、改名和新版自动核对，旧版附件立即失效，撤销后正文和附件均拒绝')
  await field('读者账号').fill(name)
  const again=await grant()
  assert.notEqual(again,url)
  await reader.goto(again)
  await body.getByText('只读内容').waitFor()
  await click('关闭分享')
  assert.equal((await api('sharing')).enabled,true)
  await click('确认关闭并撤销')
  await button(manage,'开启分享').waitFor()
  await click('开启分享')
  await field('读者账号').waitFor()
  assert.equal((await api('sharing')).activeCount,0)
  await reader.reload()
  await reader.getByText(/分享已失效/).waitFor()
  await reader.goto('/')
  await reader.getByRole('heading',{name:'请打开收到的分享链接'}).waitFor()
  assert.equal(await reader.locator('.ws-document').count(),0)
  await button(reader,'退出登录').click()
  await button(reader,'登录').waitFor()
  assert.equal((await guest.request.get('/api/me')).status(),401)
  await assertUncached()
  assert.deepEqual(errors,[])
  console.log('PASS 关闭需确认，重新开启不恢复旧授权，只读账号不能打开工作区，退出后无离线身份')
} finally {
  try {
    if(scope) await api('sharing','PUT',{...scope,enabled:false,confirm:true})
  } finally { await browser.close() }
}
