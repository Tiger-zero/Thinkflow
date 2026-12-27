import assert from 'node:assert/strict'
import test from 'node:test'
import { loadWeb } from './web-modules.mjs'

const files = await loadWeb('editor/files.ts')
const scope = {instanceId:'site',userId:'owner',pageId:'doc',sessionId:'editing'}

test('待传文件按实例、账号、页、会话隔离，缺少任一标识不启用上传', () => {
  const key = files.queueKey(scope)
  assert.notEqual(key, '/p/doc')
  for (const name of Object.keys(scope)) {
    assert.notEqual(files.queueKey({...scope,[name]:'another'}), key)
    assert.equal(files.queueKey({...scope,[name]:undefined}), undefined)
    assert.equal(files.queueKey({...scope,[name]:''}), undefined)
  }
})

test('最近图片仅跨同账号同站点的页面共享，按实际上传时间排序、去重且忽略非法条目', async t => {
  const storage = new Map()
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
    getItem:key=>storage.get(key) ?? null, setItem:(key,value)=>storage.set(key,value),
  }})
  t.after(()=>delete globalThis.localStorage)
  const assets = await loadWeb('assets.ts')
  const first = {id:'ffffffff-1111-4444-8888-123456789012',mime:'image/png',name:'第一张'}
  const next = {id:'00000000-1111-4444-8888-123456789012',mime:'image/png',name:'第二张'}
  assets.rememberImage(scope,first,230)
  assets.rememberImage(scope,next,240)
  assets.rememberImage(scope,{...first,name:'旧的图片'},200)
  assets.rememberImage(scope,{...first,id:'../invalid'},260)
  assets.rememberImage(scope,{...next,mime:'text/plain'},270)
  assert.deepEqual(assets.recentImages({...scope,pageId:'two',sessionId:'fresh'}).map(i=>i.name), ['第二张','第一张'])
  assert.deepEqual(assets.recentImages({...scope,instanceId:'restored'}),[])
  assert.deepEqual(assets.recentImages({...scope,userId:'other'}),[])
})

test('上传与复用均带实例和账号，复用前拒绝权限过期或类型不符的资源', async t => {
  const assets = await loadWeb('assets.ts')
  const image = {id:'00000000-1111-4444-8888-123456789012',mime:'image/png',name:'手册'}
  const requests = []
  const handler = t.mock.method(globalThis,'fetch',async (url,options)=>{
    requests.push([url,options])
    return options.method === 'POST' ? Response.json(image) :
      new Response(null,{headers:{'Content-Type':'image/png'}})
  })
  await assets.upload(new File(['ok'],'file.png',{type:'image/png'}),scope)
  await assets.checkImage(scope,image)
  assert.deepEqual(requests.map(([url,opts])=>[url,opts.method]),[['/api/assets','POST'],['/api/assets/'+image.id,'HEAD']])
  for (const [,opts] of requests) {
    assert.equal(opts.headers['X-Thinkflow-Instance'],'site')
    assert.equal(opts.headers['X-Thinkflow-User'],'owner')
    assert.equal(opts.cache,'no-store')
  }
  handler.mock.mockImplementation(async ()=>new Response(null,{status:403}))
  await assert.rejects(assets.checkImage(scope,image))
  handler.mock.mockImplementation(async ()=>new Response(null,{headers:{'Content-Type':'text/html'}}))
  await assert.rejects(assets.checkImage(scope,image))
})

test('附件恢复区分未找到和权限变化，按实际下载响应检查非图片类型', async t => {
  const assets = await loadWeb('assets.ts')
  const asset = {id:'00000000-1111-4444-8888-123456789012',mime:'application/pdf',name:'说明.pdf'}
  const handler = t.mock.method(globalThis,'fetch',async ()=>new Response(null,{
    headers:{'Content-Type':'application/octet-stream','X-Asset-Type':asset.mime},
  }))
  await assets.checkAsset(scope,asset)
  await assert.rejects(assets.checkImage(scope,asset))
  for (const status of [404,409]) {
    handler.mock.mockImplementation(async ()=>new Response(null,{status}))
    await assert.rejects(assets.checkAsset(scope,asset),{status})
  }
})
