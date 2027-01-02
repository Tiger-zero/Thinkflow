import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { loadWeb } from './web-modules.mjs'

const {copyTitle, pageRequest, sendCreation, requestPrefix, storedCreation} = await loadWeb('pages/creation.ts')
const {localDate, offlineToday} = await loadWeb('pages/today.ts')
const {zipPrefix} = await loadWeb('assets.ts')
const settings = {userId:randomUUID(),instanceId:randomUUID(),timeZone:'Asia/Shanghai',date:'2026-12-28'}
const doc = {type:'doc',content:[{type:'paragraph',attrs:{id:randomUUID()}}]}
const receipt = {id:randomUUID(),version:1,instanceId:settings.instanceId}

test('建页回执丢失后重试完整原请求，块 ID、输入和请求键不变，其他账号和实例隔离',async t=>{
  const saved = new Map(), bodies=[]
  const write = async entries=>{for(const [key,row] of entries) row ? saved.set(key,structuredClone(row)) : saved.delete(key)}
  const request = pageRequest(settings,{title:'副本',doc,parentId:null})
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(saved.size,1)
    assert.equal(url,'/api/pages')
    assert.equal(options.headers['X-Thinkflow-Workspace'],settings.userId+'/'+settings.instanceId)
    bodies.push(JSON.parse(options.body))
    if(bodies.length === 1) throw new TypeError('network')
    return Response.json(receipt)
  })
  await assert.rejects(sendCreation(request,write),/确认/)
  const [key,retry] = [...saved][0]
  assert(key.startsWith(requestPrefix(settings)))
  assert(!key.startsWith(requestPrefix({...settings,userId:randomUUID()})))
  assert(!key.startsWith(requestPrefix({...settings,instanceId:randomUUID()})))
  assert.equal(await sendCreation(retry,write,true),receipt.id)
  assert.deepEqual(bodies[0],bodies[1])
  assert.equal(saved.size,0)
})

test('无法暂存时不提交，明确拒绝的新请求不再重试，原请求在登录失效后继续保留',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({message:'预览已过期'},{status:409}))
  const request=pageRequest(settings,{title:'新页',parentId:null})
  await assert.rejects(sendCreation(request,async()=>{throw new Error('quota')}))
  assert.equal(fetch.mock.calls.length,0)
  const writes=[]
  await assert.rejects(sendCreation(request,async rows=>writes.push(rows[0][1])),/预览已过期/)
  assert.deepEqual(writes,[request,undefined])
  for(const status of [401,403,409]) {
    fetch.mock.mockImplementation(async()=>Response.json({message:'失效'},{status}))
    const writes=[]
    await assert.rejects(sendCreation(request,async rows=>writes.push(rows[0][1]),true))
    assert.deepEqual(writes,[request])
  }
})

test('ZIP 进度仅在建页确认后同事务清除，重试仍能定位进度且不会跨账号清理',async t=>{
  const zipKey=zipPrefix(settings)+'a'.repeat(64)
  const writes=[], write=async rows=>writes.push(structuredClone(rows))
  t.mock.method(globalThis,'fetch',async(_,init)=>{
    assert(!init.body.includes('zipKey'))
    if(writes.length===1) return Response.json({...receipt,instanceId:randomUUID()})
    return Response.json(receipt)
  })
  await assert.rejects(sendCreation(pageRequest(settings,{title:'导入',parentId:null},zipKey),write),/确认/)
  assert.equal(writes.length,1)
  const [key,retry]=writes[0][0]
  await sendCreation(retry,write,true)
  assert.deepEqual(writes.at(-1),[[key,undefined],[zipKey,undefined]])
  await sendCreation(pageRequest(settings,{title:'另一包',parentId:null},'other/'+zipKey),write)
  assert.equal(writes.at(-1).length,1)
})

test('S3 升级沿用原有建页请求和模板版本，账号或站点不匹配时不提供重放',()=>{
  const body={key:randomUUID(),baseUserId:settings.userId,baseInstanceId:settings.instanceId,
    title:'旧请求',parentId:null,sourcePageId:randomUUID(),sourceVersion:2,fromTemplate:true,doc}
  const old={endpoint:'pages',body}
  const saved=storedCreation(settings,old)
  assert.equal(saved.path,'pages')
  assert.deepEqual(saved.body,body)
  assert.equal(storedCreation({...settings,instanceId:randomUUID()},old),undefined)
  assert.equal(storedCreation({...settings,userId:randomUUID()},old),undefined)
  const date='2026-12-28', timeZone='Asia/Shanghai', key='today/'+date+'/'+timeZone
  const day=storedCreation(settings,{endpoint:'today',body:{date,timeZone,key,baseUserId:settings.userId,baseInstanceId:settings.instanceId}})
  assert.equal(day.path,'today')
  assert.equal(day.body.key,key)
})

test('今日速记按账号时区跨午夜，离线仅使用相同站点同日已缓存的存活页',()=>{
  const instant = new Date('2026-12-27T16:00:00Z')
  assert.equal(localDate('Asia/Shanghai',instant),'2026-12-28')
  assert.equal(localDate('America/New_York',instant),'2026-12-27')
  const page = {...receipt,dailyDate:'2026-12-28'}
  assert.equal(offlineToday(settings,[page],page,instant),page.id)
  assert.throws(()=>offlineToday(settings,[{...page,deletedAt:'now'}],page,instant),/回收站/)
  for(const snapshot of [undefined,{...page,instanceId:randomUUID()},{...page,dailyDate:'2026-12-27'}])
    assert.throws(()=>offlineToday(settings,[page],snapshot,instant),/离线/)
})

test('副本名称按字符限制，不截断长标题中的 Unicode 字符',()=>{
  const title='页'+'📖'.repeat(299)
  assert.equal(copyTitle(title),'页'+'📖'.repeat(295)+'（副本）')
})

test('草稿复制保留原始块和作用域，回执丢失后仅在请求头重放同一幂等键',async t=>{
  const copyFrom=randomUUID(), copyKey='recover-'+randomUUID()+'-3-1'
  const input={title:'另存',doc,parentId:null,copyFrom}
  const request=pageRequest(settings,input,undefined,copyKey)
  const saved=[], sent=[]
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    sent.push({url,headers:options.headers,body:JSON.parse(options.body)})
    if(sent.length===1) throw new TypeError('network')
    return Response.json(receipt)
  })
  const write=async rows=>saved.push(structuredClone(rows))
  await assert.rejects(sendCreation(request,write),/确认/)
  assert.equal(await sendCreation(saved[0][0][1],write,true),receipt.id)
  assert.deepEqual(sent[0],sent[1])
  assert.equal(sent[0].url,'/api/pages')
  assert.equal(sent[0].headers['X-Thinkflow-Workspace'],settings.userId+'/'+settings.instanceId)
  assert.equal(sent[0].headers['Idempotency-Key'],copyKey)
  assert.deepEqual(sent[0].body,input)
})

for (const path of ['pages/import','pages/import.md']) {
  test(path+' 回执丢失后从本机恢复相同的原文件、标题、请求键和预览',async t=>{
    const key=randomUUID(), title='导入测试'
    const preview=path.endsWith('.md') ? JSON.stringify({blocks:1,excerpt:'正文',warnings:[]}) : undefined
    const file=new File(['正文'],preview?'test.md':'test.zip')
    const request={...settings,path,body:{title,parentId:null,key,file,preview}}
    const saved=[], sent=[]
    t.mock.method(globalThis,'fetch',async(url,options)=>{
      const {headers,body}=options
      sent.push({url,headers,title:body.get('title'),file:await body.get('file').text(),preview:body.get('preview')})
      if(sent.length===1) throw new TypeError('network')
      return Response.json(receipt)
    })
    const write=async rows=>saved.push(structuredClone(rows))
    await assert.rejects(sendCreation(request,write),/确认/)
    assert.equal(await sendCreation(saved[0][0][1],write,true),receipt.id)
    assert.deepEqual(sent[0],sent[1])
    assert.deepEqual(sent[0],{url:'/api/'+path,headers:{
      'X-Thinkflow-Workspace':settings.userId+'/'+settings.instanceId,'Idempotency-Key':key,
    },title,file:'正文',preview:preview ?? null})
    assert.deepEqual(saved.at(-1),[[requestPrefix(settings)+key,undefined]])
  })
}
