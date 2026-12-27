import assert from 'node:assert/strict'
import test from 'node:test'
import {randomUUID as id} from 'node:crypto'
import {loadWeb} from './web-modules.mjs'

const {makePackage, openPackage} = await loadWeb('portable.ts')
const {preparePackage} = await loadWeb('packageImport.ts')
const {zipPrefix} = await loadWeb('assets.ts')
const {pageRequest,sendCreation} = await loadWeb('pages/creation.ts')
const origin = 'https://nas.example'
const scope = {instanceId:id(), userId:id()}
const ids = [id(),id()]
const doc = {type:'doc',content:ids.map(assetId=>({
  type:'attachment',attrs:{id:id(),assetId,name:'同名.pdf'},
}))}
const pageId = id()
async function archive(first=1) {
  const {zip} = await makePackage(doc,'重试',pageId,async asset=>({
    name:'同名.pdf',mime:'application/pdf',data:Uint8Array.of(asset===ids[0] ? first : 2),
  }),origin)
  return zip
}

function fixture(t) {
  const saved = new Map(), calls = []
  const journal = {
    read:async key=>structuredClone(saved.get(key)),
    store:async entries=>{
      for(const [key,value] of entries) value ? saved.set(key,structuredClone(value)) : saved.delete(key)
    },
  }
  const control = {head:200,fail:2}
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const {method,headers,body} = options
    if(url==='/api/pages') return Response.json({id:id(),instanceId:scope.instanceId})
    assert.ok(headers['X-Thinkflow-Instance'] && headers['X-Thinkflow-User'])
    if(method==='HEAD') {
      calls.push('HEAD '+url.split('/').at(-1))
      return new Response(null,{status:control.head,headers:{'X-Asset-Type':'application/pdf','Content-Type':'application/octet-stream'}})
    }
    assert.equal(url,'/api/assets')
    const value = new Uint8Array(await body.get('file').arrayBuffer())[0]
    calls.push('POST '+value)
    if(value===control.fail) throw new TypeError('中断')
    return Response.json({id:id(),mime:'application/pdf',name:'同名.pdf'})
  })
  return {control,calls,journal,saved}
}

test('ZIP 第二项中断，重选同包后仅重传失败项，建页确认前保留每份回执',async t=>{
  const {control,calls,journal,saved} = fixture(t)
  const zip = await archive()
  await assert.rejects(preparePackage(await openPackage(zip),scope,origin,journal),/中断/)
  assert.equal(saved.size,1)
  control.fail = 0
  const imported = await preparePackage(await openPackage(zip),scope,origin,journal)
  const [a,b] = imported.doc.content.map(n=>n.attrs.assetId)
  assert.notEqual(a,b)
  assert.deepEqual(calls,['POST 1','POST 2','HEAD '+a,'POST 2'])
  assert.ok(imported.zipKey.startsWith(zipPrefix(scope)))
  assert.ok(saved.has(imported.zipKey))
  const retry = await preparePackage(await openPackage(zip),scope,origin,journal)
  assert.deepEqual(retry.doc.content.map(n=>n.attrs.assetId),[a,b])
  assert.deepEqual(calls.slice(-2),['HEAD '+a,'HEAD '+b])
  await sendCreation(pageRequest(scope,{...retry,title:'导入'}),journal.store)
  assert.equal(saved.size,0)
  const fresh = await preparePackage(await openPackage(zip),scope,origin,journal)
  assert.deepEqual(calls.slice(-2),['POST 1','POST 2'])
  assert.notEqual(fresh.doc.content[0].attrs.id,imported.doc.content[0].attrs.id)
})

test('ZIP 无法暂存进度时不开始上传，无附件时无需上传进度表',async t=>{
  const {calls,journal} = fixture(t)
  journal.store = async()=>{throw Error('quota')}
  await assert.rejects(preparePackage(await openPackage(await archive()),scope,origin,journal),/quota|存储/)
  const body={type:'doc',content:[{type:'paragraph',attrs:{id:id()}}]}
  const {zip}=await makePackage(body,'空页',pageId,assert.fail,origin)
  const page=await preparePackage(await openPackage(zip),scope,origin,journal)
  assert.equal(page.zipKey,undefined)
  assert.deepEqual(calls,[])
})

test('ZIP 未确认身份不传，账号、实例或包内附件内容变化均不能命中旧进度',async t=>{
  const {calls,journal,saved} = fixture(t)
  const pkg = await openPackage(await archive())
  for(const bad of [undefined,{}, {...scope,userId:''},{...scope,instanceId:''}])
    await assert.rejects(preparePackage(pkg,bad,origin,journal),/账号|站点/)
  assert.deepEqual(calls,[])
  for(const site of [scope,{...scope,userId:id()},{...scope,instanceId:id()}])
    await assert.rejects(preparePackage(pkg,site,origin,journal),/中断/)
  await assert.rejects(preparePackage(await openPackage(await archive(3)),scope,origin,journal),/中断/)
  assert.equal(saved.size,4)
  assert.deepEqual(calls,['POST 1','POST 2','POST 1','POST 2','POST 1','POST 2','POST 3','POST 2'])
})

test('ZIP 复用遇到权限、实例或临时故障即停止，只有已失效的 404 附件重新上传',async t=>{
  const {control,calls,journal} = fixture(t)
  const pkg = await openPackage(await archive())
  await assert.rejects(preparePackage(pkg,scope,origin,journal),/中断/)
  control.fail = 0
  for(control.head of [401,403,409,500])
    await assert.rejects(preparePackage(pkg,scope,origin,journal))
  assert.equal(calls.filter(c=>c.startsWith('POST')).length,2)
  control.head = 404
  await preparePackage(pkg,scope,origin,journal)
  assert.deepEqual(calls.slice(-2),['POST 1','POST 2'])
})
