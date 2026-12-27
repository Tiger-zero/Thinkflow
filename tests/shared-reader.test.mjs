import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { loadWeb } from './web-modules.mjs'

const share = randomUUID(), asset = randomUUID()
const endpoint = '/api/shared/' + share
const target = endpoint + '/assets/' + asset
const paper = {title:'设计说明', doc:{type:'doc',content:[{type:'paragraph'}]},
  version:3, username:'读者', expiresAt:new Date(Date.now()+60_000).toISOString()}

test('分享正文按授权重写图片、文件、附件文字链接，不跟随页内、跨页与站外地址', async () => {
  const { readerSerializer, schema } = await loadWeb('sharing/ReaderDocument.tsx')
  const renderer = readerSerializer(share)
  const src = '/api/assets/'+asset
  const image = schema.node('image', {src,assetId:asset,alt:'示意图'})
  const file = schema.node('attachment', {assetId:asset,name:'产品.pdf'})
  assert.equal(renderer.nodes.image(image)[1].src, target)
  assert.equal(renderer.nodes.image(schema.node('image',{src}))[1].src, target)
  assert.equal(renderer.nodes.attachment(file)[1].href, target)
  assert.equal(renderer.nodes.attachment(file)[1].download,'产品.pdf')
  const mark = href => renderer.marks.link(schema.mark('link',{href}), true)
  assert.equal(mark(src)[1].href, target)
  for(const href of ['/p/'+randomUUID(), '#b-'+randomUUID(), 'https://example.org', 'mailto:someone@example.org', src+'?other=1']){
    assert.equal(mark(href)[0],'span')
    assert(!JSON.stringify(mark(href)).includes(href))
  }
  assert.equal(renderer.nodes.image(schema.node('image',{src:'https://example.org/photo.png'}))[0],'span')
  assert.equal(renderer.nodes.attachment(schema.node('attachment',{assetId:'../other'}))[0],'span')
  assert.equal(image.attrs.src,src)
  assert.equal(image.type.spec.toDOM(image)[1].src,src)
  assert.equal(file.type.spec.toDOM(file)[1].href,src)
})

test('在线阅读首次取正文，后续先核权，未变版不重复获取长文，更新后重读', async t => {
  const { readerSnapshot } = await loadWeb('sharing/ReaderAccess.tsx')
  const calls = []
  const signal = new AbortController().signal
  t.mock.method(globalThis,'fetch',async (url, init)=>{
    calls.push([url,init.method])
    assert.equal(init.signal,signal)
    assert.equal(init.cache,'no-store')
    assert.equal(init.credentials,'same-origin')
    if (init.method === 'HEAD') return new Response(null,{headers:{'X-Share-Version':'3'}})
    return Response.json(paper)
  })
  assert.deepEqual(await readerSnapshot(share,undefined,signal), paper)
  assert.equal(await readerSnapshot(share,{version:3},signal), undefined)
  assert.deepEqual(await readerSnapshot(share,{version:2},signal), paper)
  assert.deepEqual(calls,[[endpoint,'GET'],[endpoint,'HEAD'],[endpoint,'HEAD'],[endpoint,'GET']])
})

test('授权拒绝、异常响应或超时不延用旧版，不回退作者接口', async t => {
  const { readerSnapshot } = await loadWeb('sharing/ReaderAccess.tsx')
  const signal = new AbortController().signal
  const handler = t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:401}))
  for(const status of [401,403,404,500]) {
    handler.mock.mockImplementation(async()=>new Response(null,{status}))
    await assert.rejects(readerSnapshot(share,{version:3},signal),{status})
  }
  assert.deepEqual(handler.mock.calls.map(c=>c.arguments[0]),Array(4).fill(endpoint))
  handler.mock.mockImplementation(async()=>new Response(null))
  await assert.rejects(readerSnapshot(share,{version:3},signal))
  for(const expiresAt of ['invalid', new Date(0).toISOString()]) {
    handler.mock.mockImplementation(async()=>Response.json({...paper,expiresAt}))
    await assert.rejects(readerSnapshot(share,undefined,signal))
  }
  await assert.rejects(readerSnapshot('../pages',undefined,signal))
})

test('标题改变但正文版本未变化时仍重读，标题与版本均未变时只核验权限', async t => {
  const { readerSnapshot } = await loadWeb('sharing/ReaderAccess.tsx')
  const updated = {...paper, title:'新标题', revision:'next'}
  const signal = new AbortController().signal
  t.mock.method(globalThis,'fetch', async (_, {method}) => method === 'HEAD'
    ? new Response(null,{headers:{'X-Share-Version':'3','X-Share-Revision':'next'}})
    : Response.json(updated))
  assert.deepEqual(await readerSnapshot(share,{...paper,revision:'prior'},signal), updated)
  assert.equal(await readerSnapshot(share,updated,signal), undefined)
})

test('读者在全新浏览器登录时不创建个人存储，切换旧账号时只移除离线身份', async t => {
  const { clearOfflineIdentity } = await loadWeb('storage.ts')
  let existing=false
  const deleted=[]
  const db={transaction:(name,mode)=>{
    assert.equal(name,'items')
    assert.equal(mode,'readwrite')
    const tx={objectStore:()=>({delete:key=>deleted.push(key)})}
    queueMicrotask(()=>tx.oncomplete())
    return tx
  }}
  globalThis.indexedDB={
    databases:async()=>existing ? [{name:'thinkflow-workspace'}] : [],
    open:()=>{
      const request={result:db}
      queueMicrotask(()=>request.onsuccess())
      return request
    }
  }
  t.after(()=>delete globalThis.indexedDB)
  await clearOfflineIdentity()
  assert.deepEqual(deleted,[])
  existing=true
  await clearOfflineIdentity()
  assert.deepEqual(deleted,['identity'])
})

test('旧媒体节点只有站内 src 或 href 时按授权重写，不把原地址写入 DOM', async () => {
  const { readerSerializer, schema } = await loadWeb('sharing/ReaderDocument.tsx')
  const renderer = readerSerializer(share)
  for(const type of ['image','attachment']) {
    for(const key of ['src','href']) {
      const original = '/api/assets/'+asset
      const raw = {type,attrs:{id:randomUUID(),[key]:original}}
      const spec = renderer.nodes[type](schema.nodeFromJSON(raw))
      assert.equal(spec[1][type === 'image' ? 'src' : 'href'],target)
      assert(!JSON.stringify(spec).includes(original))
    }
  }
})
