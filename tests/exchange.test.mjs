import test, {after} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'vite'
import {unzipSync,zipSync,strToU8,strFromU8} from 'fflate'

// Validate imported JSON with the same Go schema used by HTTP saves.
const dir=mkdtempSync(join(tmpdir(),'thinkflow-exchange-'))
after(()=>rmSync(dir,{recursive:true,force:true}))
const binary=join(dir,'thinkflow')
execFileSync('go',['build','-o',binary,'.'])
const inspectDoc=doc=>execFileSync(binary,['validate-doc'],{input:JSON.stringify(doc),stdio:'pipe'})

const server=await createServer({configFile:false,logLevel:'silent',server:{middlewareMode:true,hmr:false},appType:'custom',optimizeDeps:{noDiscovery:true,include:[]}})
after(()=>server.close())
const {validHref}=await server.ssrLoadModule('/web/editor/schema.ts')
const {readMarkdown,writeMarkdown,textOf}=await server.ssrLoadModule('/web/markdown.ts')
const {checkDoc,pageMarkdown,makePackage,openPackage,importPackage}=await server.ssrLoadModule('/web/portable.ts')
const id=()=>crypto.randomUUID()
const text=(s,marks=[])=>({type:'text',text:s,marks})
const block=(type,content=[],attrs={})=>({type,content,attrs:{id:id(),...attrs}})

test('链接在插入前检查路由大小写与百分号编码，合法目标可由 Go 保存',()=>{
  const uid=id().toUpperCase()
  const linked=href=>({type:'doc',content:[block('paragraph',[text('链接',[{type:'link',attrs:{href}}])])]})
  for(const href of ['/p/'+uid+'#b-'+uid,'#b-'+uid,'/api/assets/'+uid,'https://example.org/完成100%25','mailto:user@example.org']) {
    assert.equal(validHref(href),true,href)
    inspectDoc(linked(href))
  }
  for(const href of ['/P/'+uid,'#B-'+uid,'/API/assets/'+uid,'https://example.org/100%','https://example.org/%2G','https:///missing','mailto:?subject=a']) {
    assert.equal(validHref(href),false,href)
    assert.throws(()=>inspectDoc(linked(href)))
  }
  const {doc,warnings}=readMarkdown('[原文](https://example.org/100%)')
  assert.equal(textOf(doc),'原文')
  assert.ok(warnings.length)
  inspectDoc(doc)
})
test('Markdown 导入保留 GFM 表格、待办、代码和嵌套正文，原始 HTML 不进入编辑器',()=>{
  const md=['## 电控盒安装','','**安装**与[参考书](https://example.org/book)','','- [x] 已核对','- [ ] 待检查','','> 引用','','3. 首项','4. 后项','','| 机型 | 部件 |','|---|---|','| A | 风管 |','','```ts','const count = 2','```','','<script>alert(1)</script>'].join('\n')
  const {doc,warnings}=readMarkdown(md)
  assert.deepEqual(doc.content.map(n=>n.type),['heading','paragraph','taskList','blockquote','orderedList','table','codeBlock'])
  assert.equal(doc.content[2].content[1].attrs.checked,false)
  assert.equal(doc.content[4].attrs.start,3)
  assert.equal(doc.content[6].attrs.language,'ts')
  assert.ok(warnings.some(s=>s.includes('HTML')))
  assert.equal(textOf(doc).includes('alert'),false)
  const serialized=writeMarkdown(doc)
  const again=readMarkdown(serialized.markdown).doc
  assert.equal(textOf(again),textOf(doc))
  assert.notEqual(again.content[0].attrs.id,doc.content[0].attrs.id)
  const target=doc.content[0].attrs.id
  const linked={type:'doc',content:[doc.content[0],block('paragraph',[text('回到章节',[{type:'link',attrs:{href:'#b-'+target}}])])]}
  const anchored=readMarkdown(writeMarkdown(linked,undefined,undefined,true).markdown).doc
  assert.equal(anchored.content[1].content[0].marks[0].attrs.href,'#b-'+anchored.content[0].attrs.id)
  assert.deepEqual(again.content[1].content[0].marks,[{type:'bold'}])
})
test('格式嵌套中的行内代码在预览时降级，正文满足建页校验',()=>{
  const {doc,warnings}=readMarkdown('**前 `M3` 后** 与 [`链接`](https://example.org)')
  assert.doesNotThrow(()=>inspectDoc(doc))
  assert.deepEqual(doc.content[0].content.filter(n=>n.marks?.[0].type==='code').map(n=>n.text),['M3','链接'])
  assert.equal(textOf(doc),'前 M3 后 与 链接')
  assert.deepEqual(doc.content[0].content[0].marks,[{type:'bold'}])
  assert.deepEqual(doc.content[0].content[2].marks,[{type:'bold'}])
  assert.ok(warnings.some(w=>w.includes('行内代码')))
  assert.deepEqual(readMarkdown('`M3`').warnings,[])
})
test('引用式链接和图片、混合待办和空文件均可导入',()=>{
  const aid=id()
  const {doc}=readMarkdown('[资料][m]\n\n![图][f]\n\n[m]: https://example.org/guide\n[f]: /api/assets/'+aid+'\n\n- [x] 待办\n- 普通')
  assert.equal(doc.content[0].content[0].marks[0].attrs.href,'https://example.org/guide')
  assert.equal(doc.content[1].attrs.assetId,aid)
  assert.deepEqual(doc.content.slice(-2).map(n=>n.type),['taskList','bulletList'])
  assert.equal(readMarkdown('').doc.content[0].type,'paragraph')
})
test('Markdown 徽章保留外层链接，空引用及嵌套格式通过预览和服务器校验',()=>{
  const {doc,warnings}=readMarkdown([
    '# 构建', '[![Build](https://example.org/status.png)](https://example.org/build)',
    '[**![中文][logo]**][report]', '[logo]: https://example.org/logo.png\n[report]: https://example.org/report',
    '> <script>omit()</script>', '> [hidden]: https://example.org/secret',
    '无效目标 [标签](#b-d) 和 [网页](https://[])', '结尾',
  ].join('\n\n'))
  checkDoc(doc)
  inspectDoc(doc)
  const [badge,formatted]=doc.content.slice(1,3).map(n=>n.content[0])
  assert.equal(badge.text,'Build')
  assert.deepEqual(badge.marks,[{type:'link',attrs:{href:'https://example.org/build'}}])
  assert.equal(formatted.text,'中文')
  assert.deepEqual(formatted.marks,[{type:'link',attrs:{href:'https://example.org/report'}},{type:'bold'}])
  assert.deepEqual(doc.content.slice(3,5).map(n=>[n.type,n.content[0].type]),[['blockquote','paragraph'],['blockquote','paragraph']])
  assert(!textOf(doc).includes('omit()'))
  assert(textOf(doc).endsWith('无效目标 标签 和 网页结尾'))
  assert(warnings.some(w=>w.includes('图片')) && warnings.some(w=>w.includes('HTML')))
  // A malformed conversion must fail in the preview, before creating a page.
  badge.marks.push({type:'link',attrs:{href:'https://example.org/status.png'}})
  assert.throws(()=>checkDoc(doc))
  assert.throws(()=>inspectDoc(doc))
})
test('Markdown 重新导入时仅重写同源本页块链接，跨页和跨站保持原目标',()=>{
  const origin='https://nas.example:8923',pid=id(),head=block('heading',[text('标题')],{level:2})
  const target='#b-'+head.attrs.id, local='/p/'+pid+target
  const other='/p/'+id()+target
  const outside=[other,origin+other,'https://other.example'+local,'https://nas.example'+local,origin+'/p/'+pid,
    origin+'/p/'+pid+'?mode=read'+target,origin+'/p/'+pid+'?'+target,origin+'/other/..'+local,
    '/p/'+pid+'#b-'+id()]
  const hrefs=[target,local,origin+local,...outside]
  const doc={type:'doc',content:[head,...hrefs.map((href,i)=>block('paragraph',[text('链接'+i,[{type:'link',attrs:{href}}])]))]}
  const exported=pageMarkdown(doc,pid,origin)
  const {doc:copy,warnings}=readMarkdown(exported.markdown)
  checkDoc(copy)
  inspectDoc(copy)
  assert.deepEqual(warnings,[])
  const updated='#b-'+copy.content[0].attrs.id
  assert.notEqual(updated,target)
  assert.deepEqual(copy.content.slice(1).map(n=>n.content[0].marks[0].attrs.href),[updated,updated,updated,...outside])
  const formatted=readMarkdown('<a id="b-'+head.attrs.id+'"></a>\n\n# 标题\n\n[返回**标题**]('+target+')')
  assert.deepEqual(formatted.warnings,[])
  for(const node of formatted.doc.content[1].content)
    assert.equal(node.marks[0].attrs.href,'#b-'+formatted.doc.content[0].attrs.id)
})
test('ZIP 只重映射包内目标，跨站导入时包外链接仍指向来源站点',async()=>{
  const origin='https://nas.example:8923',dest='https://new.example',pid=id()
  const head=block('heading',[text('开头')],{level:2}),path='/p/'+pid
  const anchor='#b-'+head.attrs.id, local=path+anchor,other='/p/'+id()+anchor,missing=path+'#b-'+id()
  const outside=[origin+path+'?mode=read'+anchor,origin+path+'?'+anchor,'https://nas.example'+local,
    'https://other.example'+local,dest+local,origin+'/other/..'+local]
  const hrefs=[anchor,local,origin+local,path,origin+path,other,missing,...outside]
  const doc={type:'doc',content:[head,...hrefs.map((href,i)=>block('paragraph',[text('链接'+i,[{type:'link',attrs:{href}}])]))]}
  const noAssets=()=>assert.fail('不应访问附件')
  const {zip}=await makePackage(doc,'来源页',pid,noAssets,origin)
  const pkg=await openPackage(zip)
  const html=strFromU8(pkg.files['index.html'])
  const external=[origin+other,origin+missing,...outside]
  assert.deepEqual(Array.from(html.matchAll(/href="([^"]+)"/g),m=>m[1]),
    [anchor,anchor,anchor,'#document','#document',...external])
  const imported=await importPackage(pkg,noAssets,dest)
  checkDoc(imported)
  inspectDoc(imported)
  const updated='#b-'+imported.content[0].attrs.id
  const links=doc=>doc.content.slice(1).map(n=>n.content[0].marks[0].attrs.href)
  assert.notEqual(updated,anchor)
  assert.deepEqual(links(imported),[updated,updated,updated,updated,updated,...external])
  assert.deepEqual(links(pkg.doc),hrefs)
})
test('指向引用内段落的链接在 Markdown 保留原址，在 ZIP 的 HTML 和正文中可定位',async()=>{
  const origin='https://nas.example',pid=id(),nested=block('paragraph',[text('目标')])
  const anchor='#b-'+nested.attrs.id,href=origin+'/p/'+pid+anchor
  const doc={type:'doc',content:[block('blockquote',[nested]),block('paragraph',[text('跳转',[{type:'link',attrs:{href}}])])]}
  const {zip}=await makePackage(doc,'引用',pid,assert.fail,origin)
  const pkg=await openPackage(zip)
  for(const md of [pageMarkdown(doc,pid,origin).markdown,strFromU8(pkg.files['document.md'])]) {
    assert.ok(md.includes('[跳转]('+href+')'))
    assert.deepEqual(readMarkdown(md).warnings,[])
  }
  assert.ok(strFromU8(pkg.files['index.html']).includes('href="'+anchor+'"'))
  const imported=await importPackage(pkg,assert.fail,'https://new.example')
  assert.equal(imported.content[1].content[0].marks[0].attrs.href,'#b-'+imported.content[0].content[0].attrs.id)
})
test('旧 ZIP 缺少来源站点时，不用接收站点推断绝对链接',async()=>{
  const origin='https://nas.example',pid=id(),head=block('paragraph',[text('目标')])
  const absolute=origin+'/p/'+pid+'#b-'+head.attrs.id
  const doc={type:'doc',content:[head,block('paragraph',[text('返回',[{type:'link',attrs:{href:absolute}}])])]}
  const {zip,manifest}=await makePackage(doc,'旧包',pid,assert.fail,origin)
  const files=unzipSync(zip)
  delete manifest.origin
  files['manifest.json']=strToU8(JSON.stringify(manifest))
  const pkg=await openPackage(zipSync(files,{level:0}))
  const imported=await importPackage(pkg,assert.fail,origin)
  assert.equal(imported.content[1].content[0].marks[0].attrs.href,absolute)
  files['manifest.json']=strToU8(JSON.stringify({...manifest,pageId:false}))
  await assert.rejects(openPackage(zipSync(files,{level:0})),/清单格式/)
})
test('ZIP 不将带查询参数的站内链接当成待下载的附件',async()=>{
  const origin='https://nas.example',href=origin+'/api/assets/'+id()+'?download=1'
  const doc={type:'doc',content:[block('paragraph',[text('手册',[{type:'link',attrs:{href}}])])]}
  const {zip}=await makePackage(doc,'下载链接',id(),()=>assert.fail('不应访问附件'),origin)
  const pkg=await openPackage(zip)
  assert.equal(pkg.manifest.assets.length,0)
  assert.ok(strFromU8(pkg.files['index.html']).includes('href="'+href+'"'))
})
test('ZIP 用同一份附件处理大小写不同的 UUID，兼容旧清单的原始路径',async()=>{
  const origin='https://nas.example',aid='abcde123-1111-4111-8111-111111111111',upper=aid.toUpperCase()
  const hrefs=['/api/assets/'+upper,origin+'/api/assets/'+aid]
  const doc={type:'doc',content:hrefs.map(href=>block('paragraph',[text('资料',[{type:'link',attrs:{href}}])]))}
  const {zip,manifest}=await makePackage(doc,'附件',id(),async()=>({data:strToU8('说明'),mime:'text/plain'}),origin)
  assert.equal(manifest.assets.length,1)
  const files=unzipSync(zip),entry=manifest.assets[0]
  assert.equal(strFromU8(files['index.html']).split('href="'+entry.path+'"').length-1,2)
  const path=entry.path
  entry.id=upper
  entry.path='assets/'+upper+'.bin'
  files[entry.path]=files[path]
  if(path!==entry.path) delete files[path]
  files['manifest.json']=strToU8(JSON.stringify(manifest))
  const pkg=await openPackage(zipSync(files,{level:0}))
  const newId=id()
  const imported=await importPackage(pkg,async()=>newId,'https://new.example')
  for(const n of imported.content) assert.equal(n.content[0].marks[0].attrs.href,'/api/assets/'+newId)
  // Old exporters could list both spellings of the same file.
  files[path]=files[entry.path]
  manifest.assets.push({...entry,id:aid,path})
  files['manifest.json']=strToU8(JSON.stringify(manifest))
  const old=await openPackage(zipSync(files,{level:0}))
  let uploads=0
  await importPackage(old,async()=>{uploads++;return newId},origin)
  assert.equal(uploads,1)
  files[path]=strToU8('冲突')
  manifest.assets[1].sha256=createHash('sha256').update(files[path]).digest('hex')
  files['manifest.json']=strToU8(JSON.stringify(manifest))
  await assert.rejects(openPackage(zipSync(files,{level:0})),/附件/)
})
test('ZIP 离线资源、HTML 转义、哈希及重新导入时的块和附件映射',async()=>{
  const pid=id(),aid=id(),other=id()
  const head=block('heading',[text('电控盒安装')],{level:2})
  const href='/p/'+pid+'#b-'+head.attrs.id
  const png=Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB98AAAAASUVORK5CYII=','base64'))
  const image=block('image',[],{assetId:aid,src:'/api/assets/'+aid,alt:'图 <现场>'})
  const doc={type:'doc',content:[head,image,block('paragraph',[text('回到章节',[{type:'link',attrs:{href}}]),text('另一页',[{type:'link',attrs:{href:'/p/'+other}}]),text('<img src=x onerror=bad()>')]),block('attachment',[],{assetId:aid,name:'风管.png'})]}
  let gets=0
  const {zip}=await makePackage(doc,'组装手册',pid,async()=>{gets++;return {data:png,mime:'image/png'}},'https://nas.example')
  assert.equal(gets,1)
  const pkg=await openPackage(zip)
  const html=strFromU8(pkg.files['index.html']),markdown=strFromU8(pkg.files['document.md'])
  assert.ok(html.includes('href="#b-'+head.attrs.id+'"'))
  assert.ok(html.includes('id="b-'+head.attrs.id+'"'))
  assert.ok(html.includes('&lt;img src=x onerror=bad()&gt;'))
  assert.ok(!html.includes('<img src=x'))
  const imgSource=/<img loading="lazy" src="([^"]+)"/.exec(html)[1]
  assert.deepEqual(pkg.files[imgSource],png)
  assert.ok(markdown.includes(imgSource))
  assert.deepEqual(pkg.manifest.externalLinks,['/p/'+other])
  const newid=id()
  const imported=await importPackage(pkg,async file=>{assert.deepEqual(new Uint8Array(await file.arrayBuffer()),png);return newid},'https://new.example')
  assert.equal(imported.content[1].attrs.src,'/api/assets/'+newid)
  assert.equal(imported.content[3].attrs.assetId,newid)
  assert.notEqual(imported.content[0].attrs.id,head.attrs.id)
  assert.equal(imported.content[2].content[0].marks[0].attrs.href,'#b-'+imported.content[0].attrs.id)
  const bad=unzipSync(zip)
  bad[imgSource]=strToU8('corrupt')
  await assert.rejects(openPackage(zipSync(bad,{level:0})),/校验失败/)
  bad['..\/invalid']=strToU8('')
  await assert.rejects(openPackage(zipSync(bad,{level:0})),/不支持的文件路径/)
})
