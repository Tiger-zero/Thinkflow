// Run only with a disposable account. Each page has a known saved baseline.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(baseURL && username && password)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args:['--no-sandbox'],
})
try {
  const desktop = {width:1360,height:850}
  const context = await browser.newContext({baseURL, viewport:desktop, serviceWorkers:'block'})
  context.setDefaultTimeout(15000)
  const page = await context.newPage()
  async function api(path,method='GET',data) {
    const response = await context.request.fetch('/api/'+path,{method,data})
    assert(response.ok(),method+' HTTP '+response.status())
    return response.json()
  }
  await api('login','POST',{username,password})
  const title = '工作区保护'+randomUUID().slice(0,8)
  const create = (title,text)=>api('pages','POST',{title,doc:{type:'doc',content:[
    {type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text}]},
  ]}})
  const first = await create(title,'保留原文')
  const second = await create(title+'附录','第二页')
  const button = name=>page.getByRole('button',{name,exact:true})
  const more = async name=>{ await button('更多操作').click(); await button(name).click() }
  const editor = page.locator('.ws-document .tiptap')
  const readOnly = ()=>page.locator('.ws-document .tiptap[contenteditable=false]').waitFor()
  await page.goto('/p/'+first.id)
  await editor.locator('p').first().click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('已修改')
  await more('开启阅读保护')
  await readOnly()
  await page.locator('.ws-status').getByText('已保存到服务器',{exact:true}).waitFor({state:'attached'})
  const saved = await api('pages/'+first.id)
  assert.equal(saved.doc.content[0].content.map(n=>n.text).join(''),'保留原文已修改')
  const writes = []
  page.on('request', r=>{
    if (!['GET','HEAD'].includes(r.method()) && r.url().includes('/api/')) writes.push(r.method())
  })
  await editor.locator('p').first().click()
  await page.keyboard.press('Control+z')
  await page.keyboard.insertText('误写')
  await page.keyboard.press('Control+Alt+n')
  await page.keyboard.press('Control+Comma')
  const dialog = page.getByRole('dialog')
  assert.equal(await dialog.count(),0)
  assert.equal(await page.locator('.editor-toolbar,.editor-gutter,.ws-row[draggable=true]').count(),0)
  assert.ok(await button('新建页面').isDisabled())
  assert.equal(await button('我的待办').count(),0)
  await button('版本历史').click()
  await dialog.getByRole('button',{name:/^v1 ·/}).click()
  await dialog.getByLabel('版本正文').waitFor()
  assert.ok(await button('将 v1 恢复为新版').isDisabled())
  assert.ok(await button('取回一段').isDisabled())
  assert.ok(await button('标记 v1 为重要版本').isDisabled())
  await button('关闭').click()
  await button('更多操作').click()
  for(const title of ['分享与协作','只读分享','重命名','创建页面副本','设为个人模板'])
    assert.equal(await button(title).count(),0)
  await button('导出文档').click()
  await button('下载 Markdown').waitFor()
  assert.equal(await page.getByLabel('选择导入文件').count(),0)
  await button('关闭').click()
  await button('搜索').click()
  await dialog.getByRole('searchbox').fill(title+'附录')
  await dialog.getByRole('option').filter({hasText:title+'附录'}).first().click()
  await page.waitForURL('**/p/'+second.id)
  await readOnly()
  await page.reload()
  await readOnly()
  await page.setViewportSize({width:390,height:820})
  assert.equal(await button('＋ 记一笔').count(),0)
  await button('退出阅读保护').click()
  await readOnly()
  await page.setViewportSize(desktop)
  await page.locator('.ws-document .tiptap[contenteditable=true]').waitFor()
  await button('开启编辑保护').click()
  await more('开启阅读保护')
  await button('退出阅读保护').click()
  await readOnly()
  await button('解除编辑保护').click()
  await page.locator('.ws-document .tiptap[contenteditable=true]').waitFor()
  assert.deepEqual(writes,[])
  assert.deepEqual((await api('pages/'+first.id)).doc,saved.doc)
  assert.equal((await api('pages/'+second.id)).version,1)
  console.log('PASS 阅读保护保留已接受的输入和单页锁，切页刷新仍禁写，搜索、预览、导出与移动端退出可用')
} finally {
  await browser.close()
}
