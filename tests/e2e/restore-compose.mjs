// Run from the checkout root. All volumes belong to two fresh, random projects.
import { chromium } from 'playwright-core'
import { createManual } from './manual.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downCompose, psqlArgs, runCompose, writeTestCompose } from './compose-helper.mjs'

const prefix = 'longdoc-drill-' + randomUUID()
const dir = await mkdtemp(join(tmpdir(), prefix + '-'))
const source = prefix + '-a'
const target = prefix + '-b'
const password = randomBytes(18).toString('hex')
const image = process.env.THINKFLOW_IMAGE
function compose(project, args, input) {
  return runCompose(join(dir, project), project, args, input)
}
function checkPostgres(project) {
  const version = compose(project, ['exec','-T','postgres',...psqlArgs(project),'-c','SHOW server_version_num'])
  assert.equal(version, '180007', '恢复演练需使用 PostgreSQL 18.7')
}
async function login(project) {
  const origin = 'http://' + compose(project, ['port','app','8080'])
  const response = await fetch(origin + '/api/login', {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({username:'writer',password})
  })
  assert.equal(response.status, 200, await response.text())
  const cookie = response.headers.getSetCookie()[0].split(';')[0]
  return async (route, method = 'GET', data) => {
    const headers = {cookie}
    let body = data
    if (data && !(data instanceof FormData)) {
      body = JSON.stringify(data)
      headers['content-type'] = 'application/json'
    }
    const response = await fetch(origin + '/api' + route, {method,headers,body})
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${await response.text()}`)
    if (response.status===204) return
    if (response.headers.get('content-type')?.includes('json')) return response.json()
    return Buffer.from(await response.arrayBuffer())
  }
}
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

try {
  for (const project of [source, target]) {
    await writeTestCompose(join(dir, project), { build: !image })
  }
  compose(source, ['up',...(image ? ['--pull','never'] : ['--build']),'-d','--wait'])
  checkPostgres(source)
  compose(source, ['exec','-T','app','thinkflow','init','writer'], password + '\n')
  const api = await login(source)
  const manual = await createManual(prefix, async (buffer, fileName) => {
    const form = new FormData()
    form.append('file',new Blob([buffer],{type:'image/png'}),fileName)
    return api('/assets','POST',form)
  })
  assert.equal(manual.characters, 50000)
  assert.equal(manual.headings.length,100)
  assert.equal(manual.images.length,30)
  const page = await api('/pages','POST',{title:'风管机组装手册'})
  const removed = await api('/pages','POST',{title:'旧手册'})
  const heading = manual.headings[10]
  const bookmark = `/p/${page.id}#b-${heading.id}`
  const doc = manual.doc
  const link = doc.content.find(n=>n.type==='paragraph')
  link.content[0].marks = [{type:'link',attrs:{href:bookmark}}]
  await api('/pages/'+page.id+'/content','PUT',{baseVersion:1,baseInstanceId:page.instanceId,key:randomUUID(),doc})
  const sourceBlock = randomUUID()
  const note = await api('/pages','POST',{title:'维护记录',doc:{type:'doc',content:[
    {type:'paragraph',attrs:{id:sourceBlock},content:[{type:'text',text:'查看手册',marks:link.content[0].marks}]},
  ]}})
  const backlinks = '/pages/'+page.id+'/backlinks?blockId='+heading.id
  const originalLinks = await api(backlinks)
  assert.deepEqual(originalLinks,{ready:true,hasMore:false,items:[{
    pageId:note.id,blockId:sourceBlock,title:'维护记录',text:'查看手册',targetBlockId:heading.id,
  }]})
  await api('/pages/'+removed.id,'DELETE')
  await api('/pages/'+page.id+'/history/1','PATCH',{pinned:true})
  const policy = await api('/retention','PUT',{enabled:false, fullHours:48, hourlyDays:60})
  const originalHistory = await api('/pages/'+page.id+'/history')
  const originalAccount = await api('/me')
  const first = await api('/pages/'+page.id+'/history/1')
  const head = await api('/pages/'+page.id)
  const account = await api('/page-settings')
  const scope = {baseInstanceId:account.instanceId,baseUserId:account.userId}
  await api('/pages/'+note.id,'PATCH',{...scope,isTemplate:true})
  const calendar = await api('/timezone','PUT',{...scope,timeZone:'America/New_York'})
  const today = {key:randomUUID(),...scope,date:calendar.date,timeZone:calendar.timeZone}
  const dailyPage = await api('/today','POST',today)
  await api('/sharing','PUT',{...scope,enabled:true})
  const credentials = await api('/sharing/readers','POST',{...scope,username:'manual-reader'})
  const grant = {username:credentials.username,hours:24}
  const share = await api('/pages/'+page.id+'/shares','POST',{...scope,...grant})
  const readerLogin = (project, data) => fetch('http://'+compose(project,['port','app','8080'])+'/api/login',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)
  })
  const session = await readerLogin(source,credentials)
  assert.equal(session.status,200)
  const cookieOf = res => res.headers.getSetCookie()[0].split(';')[0]
  const oldCookie = cookieOf(session)
  const backupId = compose(source, ['exec','-T','app','thinkflow','backup'])
  assert.match(backupId,/^[0-9TZa-f-]+$/)
  if (!image) {
    for (const service of ['app', 'postgres']) {
      execFileSync('docker', ['tag', source + '-' + service, target + '-' + service])
    }
  }
  compose(target,['up','-d','--wait','--no-build','--pull','never','postgres'])
  checkPostgres(target)
  compose(target,['run','--rm','--no-deps','--pull','never','-v',source+'_backups:/backups:ro',
    'app','thinkflow','restore',backupId])
  compose(target,['up','-d','--wait','--no-build','--pull','never'])
  const restored = await login(target)
  assert.deepEqual(await restored('/setup'), {required:false})
  assert.deepEqual(await restored('/retention'), policy)
  assert.deepEqual(await restored('/me'), originalAccount)
  const snapshot = await restored('/pages/'+page.id)
  assert.notEqual(snapshot.instanceId, head.instanceId)
  assert.deepEqual(snapshot, { ...head, instanceId: snapshot.instanceId })
  const settings = await restored('/page-settings')
  assert.equal(settings.instanceId,snapshot.instanceId)
  assert.equal(settings.timeZone,calendar.timeZone)
  assert.equal((await restored('/pages/'+note.id)).isTemplate,true)
  assert.equal((await restored('/pages/'+dailyPage.id)).dailyDate,calendar.date)
  if (settings.date === calendar.date) {
    const existing = await restored('/today','POST',{...today,key:randomUUID(),baseInstanceId:settings.instanceId})
    assert.equal(existing.id,dailyPage.id)
  }
  assert.deepEqual(await restored(backlinks),originalLinks)
  compose(target,['exec','-T','app','thinkflow','reindex'])
  assert.deepEqual(await restored(backlinks),originalLinks)
  assert.deepEqual(await restored('/pages/'+page.id+'/history'), originalHistory)
  assert.deepEqual(await restored('/pages/'+page.id+'/history/1'), first)
  assert((await restored('/pages')).find(p => p.id === removed.id).deletedAt)
  for (const image of manual.images) assert.equal(sha(await restored('/assets/'+image.assetId)),image.hash)
  for (const query of ['盒','电控','电控盒']) {
    assert((await restored('/search?q='+encodeURIComponent(query))).some(hit => hit.blockId === heading.id))
  }
  assert.equal(head.doc.content[1].content[0].marks[0].attrs.href,bookmark)
  await restored('/pages/'+removed.id+'/restore','POST')
  assert.equal((await restored('/pages/'+removed.id)).title,'旧手册')
  const origin = 'http://' + compose(target,['port','app','8080'])
  const status = await restored('/sharing?pageId='+page.id)
  assert.equal(status.enabled,false)
  assert.equal(status.activeCount,0)
  const oldURL=origin+'/api/shared/'+share.id
  const imageURL=oldURL+'/assets/'+manual.images[0].assetId
  for(const url of [oldURL,imageURL]) {
    assert.equal((await fetch(url,{headers:{cookie:oldCookie}})).status,401)
  }
  const nextScope={...scope,baseInstanceId:snapshot.instanceId}
  await restored('/sharing','PUT',{...nextScope,enabled:true})
  const nextCredentials=await restored('/sharing/readers','POST',{...nextScope,username:grant.username})
  const nextShare=await restored('/pages/'+page.id+'/shares','POST',{...nextScope,...grant})
  assert.notEqual(nextShare.id,share.id)
  assert.equal((await readerLogin(target,credentials)).status,401)
  const headers={cookie:cookieOf(await readerLogin(target,nextCredentials))}
  for(const url of [oldURL,imageURL]) assert.equal((await fetch(url,{headers})).status,404)
  assert.equal((await fetch(origin+'/api/shared/'+nextShare.id,{headers})).status,200)
  console.log('PASS 空卷恢复后默认关闭分享，原读者密码、会话、链接和附件地址失效，同名新读者仅能打开新授权')
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    args:['--no-sandbox','--disable-dev-shm-usage']})
  try {
    const context = await browser.newContext({baseURL:origin})
    const r = await context.request.post('/api/login',{data:{username:'writer',password}})
    assert(r.ok())
    const tab = await context.newPage()
    await tab.goto(bookmark)
    await tab.waitForFunction((id) => {
      const title = document.querySelector('.tiptap [data-id="'+id+'"]')
      if (!title || title.textContent !== '电控盒安装') return false
      const y = title.getBoundingClientRect().top
      return y >= 0 && y < innerHeight
    },heading.id,{timeout:12000})
  } finally { await browser.close() }
  console.log('通过空卷恢复和索引重建，核对了登录、正文、历史版本、重要标记、保留策略、回收站、反向引用、旧书签跳转、三类中文搜索和 30 张图片哈希。')
} finally {
  try {
    for (const project of [target,source]) downCompose(join(dir, project), project, { build: !image })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
