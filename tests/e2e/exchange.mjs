// Only use a disposable account. The pages created by this run go to its recycle bin.
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {chromium,request} from 'playwright-core'
import {unzipSync,zipSync,strFromU8} from 'fflate'
import {diagram} from './manual.mjs'

const baseURL=process.env.E2E_ORIGIN
const username=process.env.E2E_USER,password=process.env.E2E_PASSWORD
if(!baseURL || !username || !password) throw Error('请配置 E2E_ORIGIN、E2E_USER、E2E_PASSWORD。')
const api=await request.newContext({baseURL,extraHTTPHeaders:{origin:baseURL}})
async function json(response){
  if(!response.ok()) throw Error('API '+response.status()+' '+response.url())
  return response.json()
}
const pages=[]
let browser,tab
try{
  await json(await api.post('/api/login',{data:{username,password}}))
  const title='交换验收-'+randomUUID().slice(0,6)
  const head=randomUUID(),nested=randomUUID()
  const origin=new URL(baseURL).origin
  const other=origin+'/p/'+randomUUID()+'#b-'+head
  const originalFile=await json(await api.post('/api/assets',{multipart:{
    file:{name:'安装.txt',mimeType:'text/plain',buffer:Buffer.from('附件原文')},
  }}))
  const initial={type:'doc',content:[
    {type:'heading',attrs:{level:2,id:head},content:[{type:'text',text:'图片安装'}]},
    {type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text:'定位标题'}]},
    {type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text:'阅读模式'}]},
    {type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text:'跨页',marks:[{type:'link',attrs:{href:other}}]}]},
    {type:'blockquote',attrs:{id:randomUUID()},content:[{type:'paragraph',attrs:{id:nested},content:[{type:'text',text:'引用内的原文'}]}]},
    {type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text:'查看原文',marks:[{type:'link',attrs:{href:'#b-'+nested}}]}]},
    {type:'attachment',attrs:{id:randomUUID(),assetId:originalFile.id,name:'安装.txt'}},
    {type:'paragraph',attrs:{id:randomUUID()},content:[{type:'text',text:'格式提示',marks:[{type:'underline'}]}]},
  ]}
  const {id}=await json(await api.post('/api/pages',{data:{title,doc:initial}}))
  pages.push(id)
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',args:['--no-sandbox']})
  const context=await browser.newContext({baseURL,storageState:await api.storageState(),locale:'zh-CN'})
  await context.grantPermissions(['clipboard-read','clipboard-write'],{origin})
  tab=await context.newPage()
  tab.setDefaultTimeout(12000)
  await tab.goto('/p/'+id)
  await tab.locator('.tiptap h2').waitFor()
  const editor=tab.locator('.tiptap[contenteditable=true]')
  await editor.locator('h2').hover()
  await tab.getByRole('button',{name:'块操作与拖动',exact:true}).click()
  await tab.getByRole('menuitem',{name:'复制块链接',exact:true}).click()
  await tab.getByText('已复制块链接。').waitFor()
  const copied=await tab.evaluate(()=>navigator.clipboard.readText())
  assert.equal(copied,origin+'/p/'+id+'#b-'+head)
  const reading=origin+'/p/'+id+'?mode=read#b-'+head
  for(const [label,href] of [['定位标题',copied],['阅读模式',reading]]) {
    await editor.getByText(label,{exact:true}).click()
    await tab.keyboard.press('End')
    await tab.keyboard.press('Shift+Home')
    await tab.getByRole('button',{name:'插入链接',exact:true}).click()
    await tab.getByLabel('链接地址').fill(href)
    await tab.getByRole('button',{name:'应用',exact:true}).click()
    // Same-site page URLs are stored as portable paths unless they carry query parameters.
    const stored=href===copied ? '/p/'+id+'#b-'+head : href
    const linked=editor.locator('a[href="'+stored+'"]')
    await linked.waitFor()
    assert.equal(await linked.evaluate(a=>a.href),href)
  }
  // A query URL must reach the browser intact. Stop native navigation after the editor handles the click.
  const intercepted=await editor.locator('a[href="'+reading+'"]').evaluate(a=>{
    let handled
    document.addEventListener('click',e=>{handled=e.defaultPrevented;e.preventDefault()},{once:true})
    a.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,ctrlKey:true}))
    return handled
  })
  assert.equal(intercepted,false,'带参数的完整地址不应被编辑器截成锚点')
  await editor.locator('p').first().click()
  await tab.keyboard.press('End')
  const chooser=tab.waitForEvent('filechooser')
  await tab.getByRole('button',{name:'插入图片',exact:true}).click()
  const png=diagram(2)
  await (await chooser).setFiles({name:'插图.png',mimeType:'image/png',buffer:png})
  await editor.locator('img').waitFor()
  await editor.locator('img').evaluate(img=>img.decode())
  await tab.locator('.ws-status').getByText('已保存到服务器',{exact:true}).waitFor({state:'attached'})
  const path='/api/pages/'+id
  const saved=await json(await api.get(path))
  const openExchange=async()=>{
    await tab.getByRole('button',{name:'更多操作',exact:true}).click()
    await tab.getByRole('button',{name:'导入与导出',exact:true}).click()
  }
  await openExchange()
  async function exportFile(button){
    const requests=[]
    let markdownRequest
    function record(req) {
      const url=new URL(req.url())
      if(url.pathname.endsWith('/export.md')) markdownRequest=req
      if(/\/export\.(md|zip)$/.test(url.pathname) || url.pathname.startsWith('/api/assets/') || req.method()==='PUT')
        requests.push(req.method()+' '+url.pathname)
    }
    tab.on('request',record)
    try {
      const [file]=await Promise.all([
        tab.waitForEvent('download'),
        tab.getByRole('button',{name:button,exact:true}).click(),
      ])
      assert.equal(await file.failure(),null)
      return {bytes:await readFile(await file.path()),url:new URL(file.url()),name:file.suggestedFilename(),requests,markdownRequest}
    } finally { tab.off('request',record) }
  }
  const online=await exportFile('下载 Markdown')
  const markdown=online.bytes
  assert.deepEqual(online.requests,['GET '+path+'/export.md'])
  const mdURL=new URL(online.markdownRequest.url())
  assert.equal(mdURL.searchParams.get('version'),String(saved.version))
  assert.equal(mdURL.searchParams.get('instanceId'),saved.instanceId)
  assert.equal(online.name,title+'.md')
  // Chromium may report an empty DevTools body for fetch().blob(). Compare
  // the download with the same immutable version read directly from Go.
  assert.deepEqual(markdown,await (await api.get(mdURL.href)).body())
  const warnings=await tab.locator('.exchange [role=status]').innerText()
  assert.match(warnings,/underline|下划线/)
  assert.match(warnings,/顶层块定位/)
  await context.setOffline(true)
  await tab.waitForFunction(()=>!navigator.onLine)
  try {
    const offline=await exportFile('下载 Markdown')
    assert.deepEqual(offline.requests,[])
    assert.ok(offline.bytes.toString().includes('[定位标题](#b-'+head+')'))
    const posts=[]
    const record=r=>{if(r.method()==='POST') posts.push(r.url())}
    tab.on('request',record)
    const text='🚄'.repeat(180)
    await tab.getByLabel('选择导入文件').setInputFiles({
      buffer:Buffer.from(text+'末尾'),name:'离线预览.md',mimeType:'text/markdown',
    })
    assert.equal(await tab.locator('.exchange-preview blockquote').textContent(),text)
    await tab.getByRole('button',{name:'取消',exact:true}).click()
    await tab.locator('.exchange-preview').waitFor({state:'hidden'})
    tab.off('request',record)
    assert.deepEqual(posts,[],'离线预览或取消不得上传文件')
  } finally { await context.setOffline(false) }
  await tab.waitForFunction(()=>navigator.onLine)
  const {bytes:zip,url,requests}=await exportFile('下载图文 ZIP')
  assert.deepEqual(requests,['GET '+path+'/export.zip'],'已保存版本应由服务器直接打包，无需逐个下载附件')
  assert.equal(url.origin,origin)
  assert.equal(url.pathname,path+'/export.zip')
  assert.equal(url.searchParams.get('version'),String(saved.version))
  assert.equal(url.searchParams.get('instanceId'),saved.instanceId)
  const originalNested=origin+'/p/'+id+'#b-'+nested
  assert.ok(markdown.toString().includes('[查看原文]('+originalNested+')'))
  assert.ok(markdown.toString().includes('图片安装'))
  assert.ok(markdown.toString().includes('[定位标题](#b-'+head+')'))
  assert.ok(markdown.toString().includes('[阅读模式]('+reading+')'))
  assert.ok(markdown.toString().includes(other))
  const archive=unzipSync(zip)
  const manifest=JSON.parse(strFromU8(archive['manifest.json']))
  const sha256=bytes=>createHash('sha256').update(bytes).digest('hex')
  assert.equal(manifest.format,'new-level-document')
  assert.equal(manifest.version,1)
  assert.equal(manifest.pageId,id)
  assert.equal(manifest.title,title)
  assert.equal(manifest.origin,origin)
  assert.deepEqual(manifest.externalLinks,[other.slice(origin.length)])
  assert.equal(manifest.documentSha256,sha256(archive['document.json']))
  assert.deepEqual(JSON.parse(strFromU8(archive['document.json'])),saved.doc)
  assert.equal(manifest.assets.length,2)
  const asset=manifest.assets.find(a=>a.path.endsWith('.png'))
  assert.equal(asset.id,saved.doc.content.find(n=>n.type==='image').attrs.assetId)
  assert.equal(asset.sha256,sha256(png))
  assert.equal(asset.path,'assets/'+asset.id+'.png')
  assert.deepEqual(Buffer.from(archive[asset.path]),png)
  const md=strFromU8(archive['document.md']),html=strFromU8(archive['index.html'])
  assert.ok(md.includes('id="b-'+head+'"') && md.includes('[定位标题](#b-'+head+')'))
  assert.ok(md.includes(other) && md.includes(asset.path))
  assert.ok(html.includes('id="b-'+head+'"') && html.includes('href="#b-'+head+'"'))
  assert.ok(html.includes('href="'+other+'"') && html.includes('src="'+asset.path+'"'))
  async function importFile(buffer,name,mimeType,preview){
    if(!await tab.locator('.exchange').isVisible()) await openExchange()
    const endpoint=mimeType==='application/zip'?'/api/pages/import':'/api/pages/import.md'
    const posts=[]
    const record=req=>{
      if(req.method()==='POST') posts.push(req)
    }
    tab.on('request',record)
    await tab.getByLabel('选择导入文件').setInputFiles({buffer,name,mimeType})
    if(name.endsWith('.zip')) await tab.locator('.exchange-preview').getByText(/顶层块定位/).waitFor()
    await tab.getByLabel('新文档标题').fill(title+'-'+name)
    if(preview) assert.match(await tab.locator('.exchange-preview blockquote').textContent(),preview)
    assert.equal(posts.length,0,'预览时不得写入页面或附件')
    const confirm=tab.getByRole('button',{name:'确认导入',exact:true})
    // Let the first POST commit but lose the response. Retry the same preview.
    let committed
    await tab.route('**'+endpoint,async route=>{
      const result=await route.fetch()
      if(!result.ok()) return route.fulfill({response:result})
      committed=await json(result)
      pages.push(committed.id)
      await route.abort('failed')
    },{times:1})
    await confirm.click()
    await tab.locator('.exchange [role=alert]').waitFor()
    assert.deepEqual(posts.map(req=>new URL(req.url()).pathname),[endpoint])
    assert.ok(committed?.id,await tab.locator('.exchange [role=alert]').innerText())
    const key=posts[0].headers()['idempotency-key']
    assert.ok(key,'首次导入需携带请求键')
    const [created]=await Promise.all([
      tab.waitForResponse(r=>new URL(r.url()).pathname===endpoint && r.request().method()==='POST'),
      confirm.click(),
    ])
    tab.off('request',record)
    assert.equal(posts.length,2)
    assert.equal(posts[1].headers()['idempotency-key'],key)
    const page=await json(created)
    assert.deepEqual(page,committed,'重试只返回原页面')
    await tab.waitForURL('**/p/'+page.id)
    const imported=await json(await api.get('/api/pages/'+page.id))
    assert.equal(imported.title,title+'-'+name)
    assert.equal(imported.version,1)
    return imported
  }
  // Simulate a NAS served over HTTP. A changed byte keeps the directory and
  // sizes intact, so the server must detect it before creating a page.
  await tab.evaluate(()=>{Object.defineProperty(crypto,'subtle',{configurable:true,value:undefined})})
  const damaged=unzipSync(zip)
  damaged[asset.path][0]^=1
  const rejectedTitle=title+'-损坏附件'
  await tab.getByLabel('选择导入文件').setInputFiles({
    buffer:Buffer.from(zipSync(damaged,{level:0})),name:'损坏附件.zip',mimeType:'application/zip',
  })
  await tab.locator('.exchange-preview, .exchange [role=alert]').first().waitFor()
  assert.match(await tab.locator('.exchange').innerText(),/服务器.*正文和附件的完整性/)
  await tab.getByLabel('新文档标题').fill(rejectedTitle)
  const [rejected]=await Promise.all([
    tab.waitForResponse('**/api/pages/import'),
    tab.getByRole('button',{name:'确认导入',exact:true}).click(),
  ])
  assert.equal(rejected.status(),400)
  await tab.getByRole('alert').filter({hasText:/附件.*校验失败/}).waitFor()
  assert.ok(!(await json(await api.get('/api/pages'))).some(p=>p.title===rejectedTitle))
  const uploads=[]
  tab.on('request',r=>{if(new URL(r.url()).pathname==='/api/assets' && r.method()==='POST') uploads.push(r.url())})
  const fromZip=await importFile(zip,'图文包.zip','application/zip')
  assert.deepEqual(uploads,[],'原包内两个附件均由 Go 原子导入，无需浏览器逐项重传')
  await tab.evaluate(()=>{delete crypto.subtle})
  console.log('PASS 缺少 crypto.subtle 仍可预览，服务器拒绝损坏附件且未建页，重新选择原包后导入成功')
  await editor.locator('img').evaluate(img=>img.decode())
  const restoredImage=fromZip.doc.content.find(n=>n.type==='image')
  const restoredNote=fromZip.doc.content.find(n=>n.type==='attachment')
  assert.notEqual(restoredNote.attrs.assetId,originalFile.id)
  assert.equal(await (await api.get('/api/assets/'+restoredNote.attrs.assetId)).text(),'附件原文')
  const remaining=await tab.evaluate(()=>new Promise((resolve,reject)=>{
    const open=indexedDB.open('thinkflow-workspace')
    open.onerror=()=>reject(open.error)
    open.onsuccess=()=>{
      const keys=open.result.transaction('items').objectStore('items').getAllKeys()
      keys.onsuccess=()=>resolve(keys.result.filter(key=>typeof key==='string' && (key.includes('/import-zip/') || key.includes('/page-create/'))).length)
      keys.onerror=()=>reject(keys.error)
      open.result.close()
    }
  }))
  assert.equal(remaining,0,'已确认建页后应清除导入请求和旧版上传进度')
  assert.notEqual(restoredImage.attrs.assetId,asset.id)
  const download=await api.get(restoredImage.attrs.src)
  assert.ok(download.ok())
  assert.deepEqual(await download.body(),png)
  const zipAnchor='#b-'+fromZip.doc.content[0].attrs.id
  assert.equal(fromZip.doc.content.find(n=>n.type==='paragraph').content[0].marks[0].attrs.href,zipAnchor)
  assert.equal(await editor.getByText('阅读模式',{exact:true}).getAttribute('href'),reading)
  await editor.locator('a[href="'+zipAnchor+'"]').click({modifiers:['Control']})
  await tab.waitForURL('/p/'+fromZip.id+zipAnchor)
  const newNested=fromZip.doc.content.find(n=>n.type==='blockquote').content[0].attrs.id
  assert.notEqual(newNested,nested)
  const nestedLink=editor.getByText('查看原文',{exact:true})
  assert.equal(await nestedLink.getAttribute('href'),'#b-'+newNested)
  await nestedLink.click({modifiers:['Control']})
  await tab.waitForURL('/p/'+fromZip.id+'#b-'+newNested)
  assert.equal(fromZip.doc.content.flatMap(n=>n.content || []).find(n=>n.text==='跨页').marks[0].attrs.href,other.slice(origin.length))
  const foreign='https://example.org/p/'+id+'#b-'+head
  const extra=['[![Build](https://example.org/status.png)](https://example.org/build)',
    '> <script>omit()</script>', '[跨站]('+foreign+')'].join('\n\n')
  const fromMd=await importFile(Buffer.from(markdown.toString()+'\n\n'+extra),'正文.md','text/markdown')
  assert.ok(fromMd.doc.content.some(n=>n.type==='heading' && n.content[0].text==='图片安装'))
  assert.notEqual(fromMd.doc.content[0].attrs.id,head)
  const marks=label=>fromMd.doc.content.flatMap(n=>n.content || []).find(n=>n.text===label).marks
  assert.deepEqual(marks('Build'),[{type:'link',attrs:{href:'https://example.org/build'}}])
  assert.equal(fromMd.doc.content.findLast(n=>n.type==='blockquote').content[0].type,'paragraph')
  const anchor='#b-'+fromMd.doc.content[0].attrs.id
  assert.equal(marks('定位标题')[0].attrs.href,anchor)
  assert.equal(marks('阅读模式')[0].attrs.href,reading)
  assert.equal(marks('跨页')[0].attrs.href,other)
  assert.equal(marks('查看原文')[0].attrs.href,originalNested)
  assert.equal(marks('跨站')[0].attrs.href,foreign)
  await editor.locator('a[href="'+anchor+'"]').click({modifiers:['Control']})
  await tab.waitForURL('/p/'+fromMd.id+anchor)
  {
    // Keep the note within the four-block preview. Reuse the uploaded asset
    // and distinguish a real line break from a formatting boundary.
    const suffix='说明'+randomUUID().slice(0,8)
    const term='安装'+suffix
    const sample=['正文[^a]。','','安装  ',suffix,'','['+term+'.png]('+restoredImage.attrs.src+')','',
      '[^a]: 安装**'+suffix+'** `29℃`','','    ```txt','    目标温度 26℃','    ```'].join('\n')
    const imported=await importFile(Buffer.from(sample),'脚注.md','text/markdown',/29℃\n目标温度 26℃/)
    const note=imported.doc.content.find(n=>n.type==='footnote')
    const file=imported.doc.content.find(n=>n.type==='attachment')
    const noteText=term+' 29℃\n目标温度 26℃'
    assert.equal(note.content.map(n=>n.type==='hardBreak'?'\n':n.text).join(''),noteText)
    const online=await json(await api.get('/api/search?q='+encodeURIComponent(term)))
    assert.deepEqual(online.map(hit=>hit.blockId),[file.attrs.id,note.attrs.id])
    await editor.locator('aside[data-footnote]').waitFor()
    await tab.route('**/api/search?*',route=>route.abort('internetdisconnected'))
    await tab.keyboard.press('Control+k')
    await tab.getByRole('searchbox',{name:'搜索页名或正文'}).fill(term)
    await tab.getByText('离线搜索仅包含本机已访问的页面').waitFor()
    const results=tab.locator('#ws-search-results[aria-busy=false]')
    await results.waitFor()
    assert.deepEqual(await results.locator('[role=option] > span').allTextContents(),online.map(hit=>hit.text))
    console.log('PASS 脚注代码在预览和保存后保留，离线与在线均命中加粗脚注和附件名，略过跨行文字')
    await tab.getByRole('dialog',{name:'搜索工作区'}).getByRole('button',{name:'关闭',exact:true}).click()
  }
  await openExchange()
  // Simulate different parser output for local preview only. Both requests
  // carry the real, unchanged File through Chromium to the actual Go parser.
  await tab.evaluate(()=>{
    const read=File.prototype.arrayBuffer
    File.prototype.arrayBuffer=function() {
      if(this.name!=='差异.md') return read.call(this)
      File.prototype.arrayBuffer=read
      return Promise.resolve(new TextEncoder().encode('本机摘要').buffer)
    }
  })
  await tab.getByLabel('选择导入文件').setInputFiles({
    buffer:Buffer.from('# 服务器摘要\n\n第二段'),name:'差异.md',mimeType:'text/markdown',
  })
  const differentTitle=title+'-预览差异'
  await tab.getByLabel('新文档标题').fill(differentTitle)
  const excerpt=tab.locator('.exchange-preview blockquote')
  assert.equal(await excerpt.textContent(),'本机摘要')
  const submitMd=async()=> (await Promise.all([
    tab.waitForResponse('**/api/pages/import.md'),
    tab.getByRole('button',{name:/确认导入$/}).click(),
  ]))[0]
  // A lost 409 leaves an unconfirmed journal entry. The next confirmation
  // must keep its key and File, but adopt the server preview the user sees.
  let uncertain
  await tab.route('**/api/pages/import.md',async route=>{
    const response=await route.fetch()
    assert.equal(response.status(),409)
    uncertain=route.request().headers()['idempotency-key']
    await route.abort('failed')
  },{times:1})
  await tab.getByRole('button',{name:'确认导入',exact:true}).click()
  await tab.locator('.exchange [role=alert]').filter({hasText:'尚未确认建页结果'}).waitFor()
  const changed=await submitMd()
  assert.equal(changed.request().headers()['idempotency-key'],uncertain)
  assert.equal(changed.status(),409)
  await excerpt.filter({hasText:'服务器摘要 第二段'}).waitFor()
  await tab.getByRole('button',{name:'再次确认导入',exact:true}).waitFor()
  assert.equal(await tab.getByLabel('新文档标题').inputValue(),differentTitle)
  assert.match(await tab.locator('.exchange-preview').innerText(),/2 个顶层块/)
  assert.ok(!(await json(await api.get('/api/pages'))).some(p=>p.title===differentTitle))
  // The POST succeeded but the list read failed. Keep the old editor
  // and the updated preview, retry only the reads and open the same page.
  await tab.route('**/api/pages',route=>route.fulfill({
    status:503,json:{message:'模拟列表读取失败'},
  }),{times:1})
  const originalURL=tab.url()
  const accepted=await submitMd()
  assert.equal(accepted.request().headers()['idempotency-key'],changed.request().headers()['idempotency-key'])
  const confirmed=await json(accepted)
  pages.push(confirmed.id)
  await tab.locator('.exchange [role=alert]').filter({hasText:'已创建'}).waitFor()
  assert.equal(tab.url(),originalURL)
  const reuploads=[]
  const observeRetry=r=>{if(r.method()==='POST') reuploads.push(r.url())}
  tab.on('request',observeRetry)
  await tab.getByRole('button',{name:'再次确认导入',exact:true}).click()
  await tab.waitForURL('**/p/'+confirmed.id)
  tab.off('request',observeRetry)
  assert.deepEqual(reuploads,[])
  assert.equal(await editor.locator('h1').textContent(),'服务器摘要')
  const chapter=tab.locator('.editor-outline-row').filter({hasText:'服务器摘要'})
  const content=editor.locator('p').filter({hasText:'第二段'})
  await content.waitFor()
  await chapter.hover()
  await chapter.getByRole('button',{name:'折叠章节',exact:true}).click()
  await content.waitFor({state:'hidden'})
  await chapter.getByRole('button',{name:'展开章节',exact:true}).click()
  await content.waitFor()
  assert.equal((await json(await api.get('/api/pages/'+confirmed.id))).version,1)
  console.log('PASS Markdown 导入后列表读取失败只重读，切页后大纲可折叠和展开')
  console.log('PASS Markdown 在线导出及格式提示、离线下载与取消预览、预览差异再次确认和丢回执重试')
  console.log('PASS Markdown 徽章及过滤 HTML 后的空引用可建页，复制的块链接随新页重定位，跨页与跨站链接保留')
  console.log('PASS 页面内上传 PNG、下载 Markdown/图文 ZIP、核对下载内容、ZIP/Markdown 预览并创建新文档、读回像素文件及包内定位链接。')

  // A concurrent save must not silently change the snapshot being exported.
  await tab.goto('/p/'+id)
  await editor.locator('img').evaluate(img=>img.decode())
  const remote=structuredClone(saved.doc)
  remote.content[0].content[0].text='另一窗口的新标题'
  await json(await api.put(path+'/content',{data:{
    key:randomUUID(),baseVersion:saved.version,baseInstanceId:saved.instanceId,doc:remote,
  }}))
  await openExchange()
  // Simulate a plain HTTP browser with no crypto.subtle for this download only.
  await tab.evaluate(()=>{Object.defineProperty(crypto,'subtle',{configurable:true,value:undefined})})
  const pinned=await exportFile('下载图文 ZIP')
  assert.deepEqual(pinned.requests,['GET '+path+'/export.zip'])
  assert.deepEqual(JSON.parse(strFromU8(unzipSync(pinned.bytes)['document.json'])),saved.doc)
  await tab.evaluate(()=>{delete crypto.subtle})
  const pinnedMd=await exportFile('下载 Markdown')
  assert.deepEqual(pinnedMd.requests,['GET '+path+'/export.md'])
  assert.deepEqual(pinnedMd.bytes,markdown)
  await tab.route('**/export.md?*',route=>route.abort('failed'),{times:1})
  const fallback=await exportFile('下载 Markdown')
  assert.deepEqual(fallback.requests,['GET '+path+'/export.md'])
  assert.ok(fallback.bytes.toString().includes('图片安装'))
  assert.match(await tab.locator('.exchange [role=status]').innerText(),/本机/)
  await tab.route('**/export.md?*',route=>route.fulfill({status:404,json:{message:'模拟版本已清理'}}),{times:1})
  await tab.getByRole('button',{name:'下载 Markdown',exact:true}).click()
  await tab.getByRole('alert').filter({hasText:'模拟版本已清理'}).waitFor()
  await tab.route('**/export.zip?*',route=>route.fulfill({status:409,json:{message:'模拟站点已恢复'}}),{times:1})
  await tab.getByRole('button',{name:'下载图文 ZIP',exact:true}).click()
  await tab.getByRole('alert').filter({hasText:'模拟站点已恢复'}).waitFor()
  // An earlier download error must not replace a later export's status.
  const late=Promise.withResolvers()
  await tab.route('**/export.zip?*', async route=>{
    await late.promise
    await route.fulfill({status:404,json:{message:'先前请求失败'}})
  },{times:1})
  const [request]=await Promise.all([
    tab.waitForRequest(r=>r.url().includes('/export.zip?')),
    tab.getByRole('button',{name:'下载图文 ZIP',exact:true}).click(),
  ])
  const handled=tab.waitForEvent('framedetached',f=>f===request.frame())
  try { await exportFile('下载 Markdown') } finally { late.resolve() }
  await handled
  assert.equal(await tab.locator('.exchange [role=alert]').count(),0)
  assert.match(await tab.locator('.exchange [role=status]').textContent(),/已生成 Markdown/)
  await tab.keyboard.press('Escape')
  console.log('PASS 无 crypto.subtle 时原生下载仍使用当前所见版本，服务端拒绝导出时显示原因')

  // Keep an autosave in flight, then let the real server reject its stale baseline.
  const gate=Promise.withResolvers()
  await tab.route('**'+path+'/content',async route=>{
    await gate.promise
    await route.continue()
  },{times:1})
  async function editHeading(suffix){
    await editor.locator('h2').click()
    await tab.keyboard.press('End')
    await tab.keyboard.insertText(suffix)
  }
  async function exportDraft(heading){
    await openExchange()
    const localMd=await exportFile('下载 Markdown')
    assert.deepEqual(localMd.requests,[],'草稿不能请求导出或强制保存')
    assert.ok(localMd.bytes.toString().includes(heading))
    const draft=await exportFile('下载图文 ZIP')
    assert.equal(draft.url.protocol,'blob:')
    assert.deepEqual(draft.requests.sort(),manifest.assets.map(a=>'GET /api/assets/'+a.id).sort())
    const files=unzipSync(draft.bytes)
    assert.equal(JSON.parse(strFromU8(files['document.json'])).content[0].content[0].text,heading)
    assert.deepEqual(Buffer.from(files[asset.path]),png)
    return draft.bytes
  }
  try {
    await Promise.all([tab.waitForRequest(path+'/content'),editHeading('未同步')])
    await exportDraft('图片安装未同步')
  } finally { gate.resolve() }
  await tab.keyboard.press('Escape')
  await tab.getByRole('button',{name:'将草稿另存为新页'}).waitFor()
  await editHeading('继续编辑')
  const local=await exportDraft('图片安装未同步继续编辑')
  await tab.getByLabel('选择导入文件').setInputFiles({buffer:local,name:'本机草稿.zip',mimeType:'application/zip'})
  await tab.locator('.exchange-preview blockquote').filter({hasText:'图片安装未同步继续编辑'}).waitFor()
  // This ZIP comes from the browser's legacy writer, with an unsaved draft.
  // Lose the subsequent GET, then retry from the same preview.
  const confirmLocal=tab.getByRole('button',{name:'确认导入',exact:true})
  const result=async()=>json((await Promise.all([
    tab.waitForResponse('**/api/pages/import'),confirmLocal.click(),
  ]))[0])
  await tab.route(/\/api\/pages\/[0-9a-f-]{36}$/,r=>r.fulfill({status:503,json:{message:'模拟导入回读失败'}}),{times:1})
  const first=await result()
  pages.push(first.id)
  await tab.locator('.exchange [role=alert]').filter({hasText:'已创建'}).waitFor({timeout:3500})
  const retries=[]
  tab.on('request',r=>{if(r.method()==='POST' && r.url().endsWith('/api/pages/import')) retries.push(r)})
  await confirmLocal.click()
  await tab.waitForURL('**/p/'+first.id)
  assert.equal(retries.length,0,'已知建页成功后只需重新读取页面')
  const snapshot=await json(await api.get('/api/pages/'+first.id))
  assert.equal(snapshot.doc.content[0].content[0].text,'图片安装未同步继续编辑')
  assert.notEqual(snapshot.doc.content.find(n=>n.type==='image').attrs.assetId,asset.id)
  await tab.goto('/p/'+id)
  await editor.locator('h2').filter({hasText:'图片安装未同步继续编辑'}).waitFor()
  const latest=await json(await api.get(path))
  assert.equal(latest.version,saved.version+1)
  assert.deepEqual(latest.doc,remote)
  console.log('PASS 保存中和冲突时导出本机草稿，原格式 ZIP 预览、回读失败重试及新页回读，原草稿和服务器正文均保留')
} catch(err) {
  if(tab) console.error('页面提示',await tab.locator('[role=alert]').allTextContents().catch(()=>[]))
  throw err
} finally {
  await browser?.close()
  for(const id of pages.reverse()) {
    const result=await api.delete('/api/pages/'+id)
    if(!result.ok()) throw Error('验收页面回收失败：'+result.status())
  }
  await api.dispose()
}
