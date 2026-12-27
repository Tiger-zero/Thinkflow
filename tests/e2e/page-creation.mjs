// Run against a disposable account. A committed creation loses its response.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

const { E2E_ORIGIN:baseURL, E2E_USER:username, E2E_PASSWORD:password } = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium', args:['--no-sandbox']})
const page = await browser.newPage({baseURL, viewport:{width:1440,height:940}, serviceWorkers:'block'})
page.setDefaultTimeout(18000)
const button = (name, root = page) => root.getByRole('button',{name, exact:true})
const dialog = page.getByRole('dialog')
const sidebar = page.locator('.ws-sidebar')
const token = randomUUID().slice(0,8)
const title = '恢复建页 ' + token
const saved = '已确认正文 ' + token
const errors = []
page.on('pageerror', error => errors.push(error.message))
const api = async (method, path, data) => {
  const result = await page.request.fetch('/api/' + path, {method,data})
  assert(result.ok(),path + ' HTTP ' + result.status())
  return result.json()
}
const opened = title => page.locator('.ws-doc-heading').getByText(title,{exact:true}).waitFor()
const more = async name => { await button('更多操作').click(); await button(name).click() }
try {
  await api('POST','login',{username,password})
  const source = await api('POST','pages',{title:'来源 '+token,doc:{type:'doc',content:[
    {type:'paragraph',content:[{type:'text',text:saved}]},
  ]}})
  await page.goto('/p/'+source.id)
  await page.locator('.ws-document .tiptap').getByText(saved).waitFor()
  const attempts = []
  await page.route('**/api/pages',async route=>{
    const req=route.request()
    if(req.method()!=='POST' || req.postDataJSON().title!==title) return route.continue()
    attempts.push({payload:req.postDataJSON(),scope:req.headers()['x-thinkflow-workspace']})
    const result=await route.fetch()
    assert.equal(result.status(),attempts.length===1?201:200)
    if(attempts.length===1) return route.abort('failed')
    await route.fulfill({response:result})
  })
  await button('新建页面',sidebar).click()
  await dialog.getByLabel('页面名称').fill(title)
  await dialog.getByLabel('页面模板').selectOption('manual')
  await button('创建',dialog).click()
  await button('重试创建',dialog).waitFor()
  await page.reload()
  await button('重试原请求').waitFor()
  assert.equal(attempts.length,1)
  await button('重试原请求').click()
  await opened(title)
  assert.equal(attempts.length,2)
  assert(attempts[0].scope.endsWith('/'+source.instanceId))
  assert.deepEqual(attempts[1],attempts[0])
  assert.equal((await api('GET','pages')).filter(p=>p.title===title).length,1)
  await button('重试原请求').waitFor({state:'hidden'})
  console.log('PASS 普通建页提交后丢回执，刷新不自动发起请求，手动重放只建一页')
  await button('来源 '+token,sidebar).click()
  await opened('来源 '+token)
  const toggled = page.waitForResponse(r=>r.request().method()==='PATCH' && r.url().endsWith('/'+source.id))
  await more('设为个人模板')
  assert.equal((await toggled).status(),200)
  await more('创建页面副本')
  await dialog.getByText(saved,{exact:true}).waitFor()
  await button('创建副本',dialog).click()
  await opened('来源 '+token+'（副本）')
  await page.locator('.ws-document .tiptap').getByText(saved).waitFor()
  await button('新建页面',sidebar).click()
  await dialog.getByLabel('页面名称').fill('模板新页 '+token)
  await dialog.getByLabel('页面模板').selectOption('personal')
  await dialog.getByRole('combobox',{name:'个人模板',exact:true}).selectOption(source.id)
  await dialog.getByText(saved,{exact:true}).waitFor()
  const edited = saved+' 更新'
  await api('PUT','pages/'+source.id+'/content',{key:randomUUID(),baseInstanceId:source.instanceId,baseVersion:1,
    doc:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text:edited}]}]}})
  await button('创建',dialog).click()
  await dialog.getByText(/来源页面已变化/).waitFor()
  await button('刷新预览',dialog).click()
  await dialog.getByText(edited,{exact:true}).waitFor()
  await button('创建',dialog).click()
  await opened('模板新页 '+token)
  await page.locator('.ws-document .tiptap').getByText(edited).waitFor()
  assert.deepEqual(errors,[])
  console.log('PASS 页面副本与个人模板共用预览，来源变化后阻止创建，刷新预览后保存正确正文')
} finally {
  await browser.close()
}
