import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { loadWeb } from './web-modules.mjs'

const {pageRequest, dailyRequest, sendCreation, localDate, offlineToday, requestPrefix} = await loadWeb('pages/creation.ts')
const {zipPrefix} = await loadWeb('assets.ts')
const settings = {userId:randomUUID(),instanceId:randomUUID(),timeZone:'Asia/Shanghai',date:'2026-12-28'}
const source = {id:randomUUID(),instanceId:settings.instanceId,isTemplate:true,version:5,
  doc:{type:'doc',content:[{type:'paragraph',attrs:{id:randomUUID()}}]}}

test('建页回执丢失后重试完整原请求，块 ID、输入和请求键不变，其他账号和实例隔离',async t=>{
  const saved = new Map(), bodies=[]
  const write = async entries=>{ for(const [key,row] of entries) row ? saved.set(key,structuredClone(row)) : saved.delete(key) }
  const request = pageRequest(settings,{title:'副本',source,fromTemplate:true})
  const {body} = request
  assert.notEqual(body.doc.content[0].attrs.id,source.doc.content[0].attrs.id)
  assert.equal(body.sourceVersion,5)
  assert.equal(body.sourcePageId,source.id)
  assert.equal(body.fromTemplate,true)
  assert.equal(body.baseUserId,settings.userId)
  assert.equal(body.baseInstanceId,settings.instanceId)
  const receipt = {id:randomUUID(),version:1,instanceId:settings.instanceId}
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(saved.size,1)
    assert.equal(url,'/api/pages')
    bodies.push(JSON.parse(options.body))
    if(bodies.length === 1) throw new TypeError('network')
    return Response.json(receipt)
  })
  await assert.rejects(sendCreation(request,write),/确认/)
  const [key,retry] = [...saved][0]
  assert(key.startsWith(requestPrefix(settings)))
  assert(!key.startsWith(requestPrefix({...settings,userId:randomUUID()})))
  assert(!key.startsWith(requestPrefix({...settings,instanceId:randomUUID()})))
  assert.equal(await sendCreation(retry,write),receipt.id)
  assert.deepEqual(bodies[0],bodies[1])
  assert.equal(saved.size,0)
})

test('无法暂存时不提交，明确拒绝的请求不继续重试，模板失效不会退化成空白页',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({message:'预览已过期'},{status:409}))
  assert.throws(()=>pageRequest(settings,{title:'副本',source:{...source,instanceId:randomUUID()}}))
  assert.throws(()=>pageRequest(settings,{title:'副本',fromTemplate:true}))
  const request=pageRequest(settings,{title:'新页'})
  await assert.rejects(sendCreation(request,async()=>{throw new Error('quota')}))
  assert.equal(fetch.mock.calls.length,0)
  const writes=[]
  await assert.rejects(sendCreation(request,async rows=>writes.push(rows[0][1])),/预览已过期/)
  assert.deepEqual(writes,[request,undefined])
})

test('ZIP 进度仅在建页确认后同事务清除，重试仍能定位进度且不会跨账号清理',async t=>{
  const zipKey=zipPrefix(settings)+'a'.repeat(64)
  const writes=[], write=async rows=>writes.push(structuredClone(rows))
  const receipt={id:randomUUID(),instanceId:settings.instanceId}
  t.mock.method(globalThis,'fetch',async(_,init)=>{
    assert(!init.body.includes('zipKey'))
    if(writes.length===1) throw new TypeError('network')
    return Response.json(receipt)
  })
  await assert.rejects(sendCreation(pageRequest(settings,{title:'导入',zipKey}),write),/确认/)
  assert.equal(writes.length,1)
  const [key,retry]=writes[0][0]
  await sendCreation(retry,write,true)
  assert.deepEqual(writes.at(-1),[[key,undefined],[zipKey,undefined]])
  await sendCreation(pageRequest(settings,{title:'另一包',zipKey:'other/'+zipKey}),write)
  assert.equal(writes.at(-1).length,1)
})

test('今日速记按账号时区跨午夜，离线仅使用相同站点同日已缓存的存活页',()=>{
  const instant = new Date('2026-12-27T16:00:00Z')
  assert.equal(localDate('Asia/Shanghai',instant),'2026-12-28')
  assert.equal(localDate('America/New_York',instant),'2026-12-27')
  const page = {...source,dailyDate:'2026-12-28'}
  assert.equal(dailyRequest(settings).body.date,settings.date)
  const key = dailyRequest(settings).body.key
  assert.equal(dailyRequest({...settings}).body.key,key)
  assert.notEqual(dailyRequest({...settings,timeZone:'UTC'}).body.key,key)
  assert.notEqual(dailyRequest({...settings,date:'2026-12-29'}).body.key,key)
  assert.equal(offlineToday(settings,[page],page,instant),page.id)
  assert.throws(()=>offlineToday(settings,[{...page,deletedAt:'now'}],page,instant),/回收站/)
  for(const snapshot of [undefined,{...page,instanceId:randomUUID()},{...page,dailyDate:'2026-12-27'}])
    assert.throws(()=>offlineToday(settings,[page],snapshot,instant),/离线/)
})

test('重试时登录过期或已切换站点不能丢掉待确认请求',async t=>{
  const request = pageRequest(settings,{title:'会话切换'})
  let status = 401
  t.mock.method(globalThis,'fetch',async()=>Response.json({message:'请重新登录'},{status}))
  for(status of [401,403,409]) {
    const writes=[]
    await assert.rejects(sendCreation(request,async rows=>writes.push(rows[0][1]),true))
    assert.deepEqual(writes,[request])
  }
})
