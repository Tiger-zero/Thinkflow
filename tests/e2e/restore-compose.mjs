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
function sql(project, query) {
  return compose(project, ['exec','-T','postgres',...psqlArgs(project),'-c',query])
}
function checkPostgres(project) {
  const version = sql(project, 'SHOW server_version_num')
  assert.equal(version, '180007', '恢复演练需使用 PostgreSQL 18.7')
}
async function login(project, username = 'writer') {
  const origin = 'http://' + compose(project, ['port','app','8080'])
  const response = await fetch(origin + '/api/login', {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({username,password})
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

function historyInventory(project) {
  // Include both accounts and trashed pages. Keep IDs and document contents out of assertion logs.
  return sha(sql(project, `
    SET TIME ZONE 'UTC';
    SELECT id, username, retention_enabled, retention_full_hours, retention_hourly_days, retention_next_run
      FROM users WHERE NOT is_reader ORDER BY id;
    SELECT p.owner_id, p.head_version, to_jsonb(v)
      FROM page_versions v JOIN pages p ON p.id=v.page_id ORDER BY v.page_id, v.version`))
}

try {
  for (const project of [source, target]) {
    await writeTestCompose(join(dir, project), project, { build: !image })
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
  assert.deepEqual(originalLinks,{more:false,hits:[{
    pageId:note.id,blockId:sourceBlock,title:'维护记录',text:'查看手册',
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
  const today = {...scope,date:calendar.date,timeZone:calendar.timeZone,doc:{type:'doc',content:[{type:'paragraph'}]}}
  const dailyPage = await api('/pages/today','POST',today)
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
  sql(source, `INSERT INTO users(username,password_hash)
    SELECT 'archivist',password_hash FROM users WHERE username='writer'`)
  const archivist = await login(source, 'archivist')
  const sample = await archivist('/pages','POST',{title:'历史清理样本'})
  const route = '/pages/' + sample.id
  for (let version = 2; version <= 4; version++) {
    await archivist(route+'/content','PUT',{
      baseVersion:version-1, baseInstanceId:sample.instanceId, key:randomUUID(),
      doc:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'修订 '+version}]}]},
    })
  }
  await archivist(route+'/history/1','PATCH',{pinned:true})
  const duePolicy = {enabled:true, fullHours:12, hourlyDays:7}
  await archivist('/retention','PUT',duePolicy)
  // Stop the minute worker before aging v1–v3 into one UTC hour and making the policy due.
  compose(source, ['stop','app'])
  sql(source, `
    SET TIME ZONE 'UTC';
    UPDATE page_versions v SET created_at=date_trunc('hour',now())-interval '18 hours'+v.version*interval '1 minute'
      FROM pages p JOIN users u ON u.id=p.owner_id
      WHERE v.page_id=p.id AND u.username='archivist' AND v.version<=3;
    UPDATE users SET retention_next_run=now()-interval '1 hour' WHERE username='archivist'`)
  const inventory = historyInventory(source)
  const backupId = compose(source, ['run','--rm','--no-deps','--pull','never','-T','app','thinkflow','backup'])
  assert.match(backupId,/^[0-9TZa-f-]+$/)
  if (!image) {
    for (const service of ['app', 'collaboration', 'postgres']) {
      execFileSync('docker', ['tag', source + '-' + service, target + '-' + service])
    }
  }
  compose(target,['up','-d','--wait','--no-build','--pull','never','postgres'])
  checkPostgres(target)
  compose(target,['run','--rm','--no-deps','--pull','never','-v',source+'_backups:/backups:ro',
    'app','thinkflow','restore',backupId])
  assert.equal(historyInventory(target), inventory, '启动前账号保留策略、到期时间或版本清单不一致')
  assert.equal(sql(target, `UPDATE users SET retention_next_run=now()+interval '1 day'
    WHERE username='archivist' AND retention_enabled AND retention_next_run<=now() RETURNING 1`),
    '1', '应仅在恢复副本暂缓已到期的自动清理')
  compose(target,['up','-d','--wait','--no-build','--pull','never'])
  const restored = await login(target)
  assert.deepEqual(await restored('/setup'), {required:false})
  assert.deepEqual(await restored('/retention'), policy)
  const snapshot = await restored('/pages/'+page.id)
  assert.equal(originalAccount.instanceId, head.instanceId)
  assert.deepEqual(await restored('/me'), {...originalAccount,instanceId:snapshot.instanceId})
  assert.notEqual(snapshot.instanceId, head.instanceId)
  assert.deepEqual(snapshot, { ...head, instanceId: snapshot.instanceId })
  const settings = await restored('/page-settings')
  assert.equal(settings.instanceId,snapshot.instanceId)
  assert.equal(settings.timeZone,calendar.timeZone)
  assert.equal((await restored('/pages/'+note.id)).isTemplate,true)
  assert.equal((await restored('/pages/'+dailyPage.id)).dailyDate,calendar.date)
  if (settings.date === calendar.date) {
    const existing = await restored('/pages/today','POST',{...today,baseInstanceId:settings.instanceId})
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
  const recovered = await login(target, 'archivist')
  assert.deepEqual(await recovered('/retention'), duePolicy)
  const versions = async () => (await recovered(route+'/history')).map(v => [v.version,v.pinned])
  assert.deepEqual(await versions(), [[4,false],[3,false],[2,false],[1,true]])
  assert.equal((await recovered('/retention/preview','POST',{})).count, 1)
  assert.equal((await recovered('/retention/run','POST',{...duePolicy,confirm:true})).count, 1)
  assert.deepEqual(await versions(), [[4,false],[3,false],[1,true]], '应保留当前版本、小时末版与重要版本')
  assert.deepEqual(await restored('/pages/'+page.id+'/history'), originalHistory)
  console.log('通过：启动前核对保留策略和版本清单，暂缓到期清理，恢复验证后单独清理仅移除 v2。')
  console.log('通过：空卷恢复后可登录，正文、历史版本、重要标记、保留策略、回收站、原锚点浏览器跳转、三类中文搜索和 30 张图片哈希一致。')
} finally {
  try {
    for (const project of [target,source]) downCompose(join(dir, project), project, { build: !image })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
