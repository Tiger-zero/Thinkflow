import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadWeb } from './web-modules.mjs'

const sessions = new Map()
Object.defineProperty(globalThis, 'sessionStorage', {configurable:true, value:{
  getItem:key => sessions.get(key) ?? null, setItem:(key,value) => sessions.set(key,value),
}})
const data = await loadWeb('data.ts')

test('同一标签重启干净的编辑器接续独占会话，旧 Writer 释放不能提前解锁', async () => {
  const { leaseSession } = await loadWeb('drafts.ts')
  const key = 'thinkflow/account/draft/page/session'
  const first = await leaseSession(key)
  assert.ok(first)
  const next = await leaseSession(key,true)
  assert.ok(next)
  first()
  assert.equal(await leaseSession(key),undefined)
  next()
  // The platform drops a Web Lock asynchronously after its callback resolves.
  if (navigator.locks) await navigator.locks.request('thinkflow-workspace/' + key,
    {signal:AbortSignal.timeout(1000)}, () => {})
  const owner = await leaseSession(key)
  assert.ok(owner)
  owner()
})

test('HTTP 请求支持取消，JSON、表单与无内容响应保持同一协议', async t => {
  const controller = new AbortController()
  const fetch = t.mock.method(globalThis,'fetch',async () => new Response(null,{status:204}))
  assert.deepEqual(await data.api('search?q=x','GET',undefined,controller.signal), {})
  const [path,options] = fetch.mock.calls[0].arguments
  assert.equal(path,'/api/search?q=x')
  assert.equal(options.signal,controller.signal)
  assert.equal(options.credentials,'same-origin')
  assert.equal(options.cache,'no-store')
  await data.api('pages','POST',{title:'文档'})
  const json = fetch.mock.calls[1].arguments[1]
  assert.equal(json.headers['Content-Type'],'application/json')
  assert.deepEqual(JSON.parse(json.body),{title:'文档'})
  const file = new FormData()
  await data.api('assets','POST',file)
  const form = fetch.mock.calls[2].arguments[1]
  assert.equal(form.body,file)
  assert.equal(form.headers,undefined)
})

test('冲突保留服务器快照，损坏的成功回执不能确认保存', async t => {
  const conflict = {message:'冲突',version:3,doc:data.emptyDoc()}
  const fetch = t.mock.method(globalThis,'fetch',async () => Response.json(conflict,{status:409}))
  await assert.rejects(data.api('pages/a/content','PUT',{}), error => {
    assert.ok(error instanceof data.HttpError)
    assert.equal(error.status,409)
    assert.deepEqual(error.data,conflict)
    return true
  })
  fetch.mock.mockImplementation(async () => new Response('{"version":'))
  await assert.rejects(data.api('pages/a/content','PUT',{}),SyntaxError)
})

test('兼容入口复用同一 HTTP 客户端、存储和复制函数，仅读取不建立写作会话', async () => {
  const http = await loadWeb('http.ts')
  const storage = await loadWeb('storage.ts')
  const docs = await loadWeb('document.ts')
  assert.equal(data.api,http.api)
  assert.equal(data.HttpError,http.HttpError)
  assert.equal(data.copyDoc,docs.copyDoc)
  assert.equal(sessions.has('thinkflow-tab'),false, '读取页面和发请求不能建立写作会话')
  for(const name of ['read','list','store']) assert.equal(data[name],storage[name])
})

test('首条补丁与基线一起入库，第 128 次编辑压实为完整快照', async () => {
  const { draftEntries } = await loadWeb('storage.ts')
  const key = 'thinkflow/account/draft/page/session'
  const patch = { from:0, removed:1, blocks:[{type:'paragraph'}] }
  const base = { doc:data.emptyDoc(), seq:0, at:1 }
  const first = { ...base, seq:1, at:2 }
  assert.deepEqual(draftEntries(key,first,base,patch),[[key,base],[[key,1],{seq:1,at:2,patch}]])
  const next = { ...base, seq:127, at:3 }
  assert.deepEqual(draftEntries(key,next,undefined,patch),[[[key,127],{seq:127,at:3,patch}]])
  const checkpoint = { ...base, seq:128, at:4 }
  assert.deepEqual(draftEntries(key,checkpoint,undefined,patch),[[key,checkpoint]])
  assert.deepEqual(draftEntries(key,first,base),[[key,first]])
})
