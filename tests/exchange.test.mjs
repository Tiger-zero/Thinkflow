import test, {after} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {loadWeb} from './web-modules.mjs'
import documents from './fixtures/documents.json' with {type:'json'}
import {getSchema} from '@tiptap/core'
import {unzipSync,zipSync,strToU8,strFromU8} from 'fflate'

// Validate imported JSON with the same Go schema used by HTTP saves.
const dir=mkdtempSync(join(tmpdir(),'thinkflow-exchange-'))
after(()=>rmSync(dir,{recursive:true,force:true}))
const binary=join(dir,'thinkflow')
execFileSync('go',['build','-o',binary,'.'])
const inspectDoc=doc=>execFileSync(binary,['validate-doc'],{input:JSON.stringify(doc),stdio:'pipe'})

const {validHref,manuscriptExtensions}=await loadWeb('editor/schema.ts')
const {readMarkdown,writeMarkdown,textOf}=await loadWeb('markdown.ts')
const {checkDoc,pageMarkdown,makePackage,openPackage,importPackage}=await loadWeb('portable.ts')
const id=()=>crypto.randomUUID()
const text=(s,marks=[])=>({type:'text',text:s,marks})
const block=(type,content=[],attrs={})=>({type,content,attrs:{id:id(),...attrs}})

test('同一正文经编辑器、块复制、草稿另存、Markdown 和 ZIP 往返后均可保存',async()=>{
  const schema=getSchema(manuscriptExtensions)
  const {duplicateFragment}=await loadWeb('editor/sections.ts')
  const {copyDoc}=await loadWeb('document.ts')
  const {current}=documents
  const original=structuredClone(current)
  const edited=schema.nodeFromJSON(current)
  const copied=edited.copy(duplicateFragment(edited.content)).toJSON()
  const origin='https://nas.example',pid=id()
  const {zip}=await makePackage(current,'格式样例',pid,assert.fail,origin)
  const imported=await importPackage(await openPackage(zip),assert.fail,origin)
  const markdown=readMarkdown(pageMarkdown(current,pid,origin).markdown).doc
  for(const doc of [edited.toJSON(),copied,copyDoc(current),markdown,imported]) {
    checkDoc(doc)
    inspectDoc(doc)
    assert.equal(textOf(doc),textOf(current))
    const [bold,,link]=doc.content[2].content[0].content
    assert.equal(bold.marks[0].type,'bold')
    assert.equal(link.marks[0].attrs.href,'#b-'+doc.content[0].attrs.id)
  }
  for(const doc of [copied,markdown,imported])
    assert.notEqual(doc.content[0].attrs.id,current.content[0].attrs.id)
  assert.deepEqual(current,original)
})
test('旧正文在导入时补 ID，错误结构和重复标记在前后端均被拒绝',async()=>{
  for(const doc of documents.invalid) {
    assert.throws(()=>checkDoc(doc))
    assert.throws(()=>inspectDoc(doc))
  }
  const {legacy}=documents
  assert.throws(()=>inspectDoc(legacy))
  const origin='https://nas.example'
  const {zip}=await makePackage(legacy,'旧版',id(),assert.fail,origin)
  const imported=await importPackage(await openPackage(zip),assert.fail,origin)
  assert.equal(textOf(imported),textOf(legacy))
  assert.ok(imported.content[0].attrs.id)
  checkDoc(imported)
  inspectDoc(imported)
})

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
test('Markdown 不将重复锚点指向任一同名块，空段落的锚点也不会落入后一段',()=>{
  const target=id(),anchor='<a id="b-'+target+'"></a>',link='[目标](#b-'+target+')'
  const {doc,warnings}=readMarkdown([anchor,'甲',anchor.toUpperCase(),'乙',link].join('\n\n'))
  assert.equal(doc.content.at(-1).content[0].marks[0].attrs.href,'#b-'+target)
  assert.ok(warnings.some(w=>w.includes('重复')))
  const empty=block('paragraph'),after=block('paragraph',[text('下一段',[{type:'link',attrs:{href:'#b-'+empty.attrs.id}}])])
  const imported=readMarkdown(pageMarkdown({type:'doc',content:[empty,after]},id(),'https://nas.example').markdown)
  assert.deepEqual(imported.warnings,[])
  assert.equal(textOf(imported.doc.content[0]),'')
  assert.equal(imported.doc.content[1].content[0].marks[0].attrs.href,'#b-'+imported.doc.content[0].attrs.id)
  inspectDoc(imported.doc)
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
  const md=readMarkdown(strFromU8(pkg.files['document.md']))
  assert.ok(pkg.manifest.warnings.some(w=>w.includes('首块')))
  assert.deepEqual(md.warnings,[])
  for(const link of md.doc.content.slice(4,6)) assert.equal(link.content[0].marks[0].attrs.href,origin+path)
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
test('已不存在的块保留原锚点并提示，不能指向新文档的首块',async()=>{
  const origin='https://nas.example',pid=id(),missing='#b-'+id()
  const doc={type:'doc',content:[block('paragraph',[text('已删除',[{type:'link',attrs:{href:missing}}])])]}
  const standalone=pageMarkdown(doc,pid,origin)
  const {zip}=await makePackage(doc,'失效引用',pid,assert.fail,origin)
  const pkg=await openPackage(zip)
  for (const warnings of [standalone.warnings,pkg.manifest.warnings]) assert.ok(warnings.some(w=>w.includes('未找到目标')))
  const markdown=readMarkdown(standalone.markdown)
  assert.ok(markdown.warnings.some(w=>w.includes('未找到目标')))
  for (const imported of [markdown.doc,await importPackage(pkg,assert.fail,origin)])
    assert.equal(imported.content[0].content[0].marks[0].attrs.href,missing)
})
test('嵌套块裸锚点在 Markdown 提示回源，在 ZIP 离线页和重新导入时指向实际段落',async()=>{
  const origin='https://nas.example',pid=id(),nested=block('paragraph',[text('表格原文')])
  const anchor='#b-'+nested.attrs.id,path='/p/'+pid,other='/p/'+id()+anchor
  const link=href=>block('paragraph',[text('查看',[{type:'link',attrs:{href}}])])
  const table=block('table',[block('tableRow',[block('tableHeader',[nested])])])
  const doc={type:'doc',content:[table,link(anchor),link(anchor),link(other)]}
  const standalone=pageMarkdown(doc,pid,origin)
  const {zip}=await makePackage(doc,'表格',pid,assert.fail,origin)
  const pkg=await openPackage(zip)
  assert.deepEqual(pkg.manifest.externalLinks,[other])
  for(const warnings of [standalone.warnings,pkg.manifest.warnings])
    assert.equal(warnings.filter(w=>w.includes('Markdown') && w.includes('顶层')).length,1)
  for(const md of [standalone.markdown,strFromU8(pkg.files['document.md'])]) {
    const {doc:copy,warnings}=readMarkdown(md)
    assert.deepEqual(warnings,[])
    for(const n of copy.content.slice(1,3)) assert.equal(n.content[0].marks[0].attrs.href,origin+path+anchor)
    assert.ok(copy.content[3].content[0].marks[0].attrs.href.endsWith(other))
    inspectDoc(copy)
  }
  const html=strFromU8(pkg.files['index.html'])
  assert.ok(html.includes('id="'+anchor.slice(1)+'"') && html.includes('href="'+anchor+'"'))
  const imported=await importPackage(pkg,assert.fail,'https://new.example')
  const paragraph=imported.content[0].content[0].content[0].content[0]
  assert.notEqual(paragraph.attrs.id,nested.attrs.id)
  assert.equal(imported.content[1].content[0].marks[0].attrs.href,'#b-'+paragraph.attrs.id)
  assert.equal(imported.content[3].content[0].marks[0].attrs.href,origin+other)
  inspectDoc(imported)
  const unknown=pageMarkdown(doc,undefined,origin)
  assert.ok(unknown.warnings.some(w=>w.includes('顶层')))
  assert.ok(unknown.markdown.includes('('+anchor+')'))
})
test('Markdown 展平多段表格时保留段内的页面和顶层块引用',()=>{
  const origin='https://nas.example',pid=id(),head=block('paragraph',[text('目标')])
  const other='/p/'+id(),anchor='#b-'+head.attrs.id
  const links=[anchor,other].map((href,i)=>block('paragraph',[text('引用'+i,[{type:'link',attrs:{href}}])]))
  const table=block('table',[block('tableRow',[block('tableHeader',links)])])
  const result=pageMarkdown({type:'doc',content:[head,table]},pid,origin)
  assert.ok(result.warnings.some(w=>w.includes('展平')))
  const {doc}=readMarkdown(result.markdown)
  const cell=doc.content[1].content[0].content[0].content[0]
  assert.deepEqual(cell.content.flatMap(n=>n.marks?.map(m=>m.attrs.href)||[]),['#b-'+doc.content[0].attrs.id,other])
  inspectDoc(doc)
})
test('指向引用内段落的链接在 Markdown 保留原址，在 ZIP 的 HTML 和正文中可定位',async()=>{
  const origin='https://nas.example',pid=id(),nested=block('paragraph',[text('目标')])
  const anchor='#b-'+nested.attrs.id,href=origin+'/p/'+pid+anchor
  const doc={type:'doc',content:[block('blockquote',[nested]),block('paragraph',[text('跳转',[{type:'link',attrs:{href}}])])]}
  const {zip}=await makePackage(doc,'引用',pid,assert.fail,origin)
  const pkg=await openPackage(zip)
  const standalone=pageMarkdown(doc,pid,origin)
  assert.ok(standalone.warnings.some(w=>w.includes('顶层')))
  for(const md of [standalone.markdown,strFromU8(pkg.files['document.md'])]) {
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
test('Markdown 仅将独立的顶层 [toc] 段落识别为目录，转义文字、代码及引用可往返',()=>{
  const md=['\uFEFF[TOC]  ','## 标题','\\[toc]','&#91;toc]','`[toc]`','```\n[toc]\n```','> [toc]','- [toc]','正文 [toc]'].join('\r\n\r\n')
  const {doc,warnings}=readMarkdown(md)
  assert.deepEqual(warnings,[])
  const exported=writeMarkdown(doc)
  assert.match(exported.markdown,/^\[toc\]\n/)
  assert.deepEqual(exported.warnings,[])
  for(const d of [doc, readMarkdown(exported.markdown).doc]) {
    assert.deepEqual(d.content.map(n=>n.type),['tableOfContents','heading','paragraph','paragraph','paragraph','codeBlock','blockquote','bulletList','paragraph'])
    assert.deepEqual(d.content.slice(2).map(textOf),[...Array(6).fill('[toc]'),'正文 [toc]'])
    assert.equal(d.content[4].content[0].marks[0].type,'code')
    assert.deepEqual(Object.keys(d.content[0].attrs),['id'])
    checkDoc(d)
    inspectDoc(d)
  }
  const linked=readMarkdown('[toc]\n\n[toc]: https://example.org').doc
  assert.equal(linked.content[0].content[0].marks[0].type,'link')
})
test('图文 ZIP 保留动态目录，离线 HTML 用顶层标题生成安全的页内链接',async()=>{
  const origin='https://nas.example'
  const first=block('heading',[text('<标签> & 标题')],{level:2})
  const second=block('heading',[],{level:4})
  const nested=block('heading',[text('引用内')],{level:1})
  const toc=block('tableOfContents')
  const doc={type:'doc',content:[toc,first,block('blockquote',[nested]),second,block('tableOfContents')]}
  const {zip}=await makePackage(doc,'目录',id(),assert.fail,origin)
  const pkg=await openPackage(zip)
  const html=strFromU8(pkg.files['index.html'])
  const navs=[...html.matchAll(/<nav [^>]+>(.*?)<\/nav>/gs)]
  assert.equal(navs.length,2)
  assert.equal(navs[0][1],navs[1][1])
  assert.ok(navs[0][1].includes('href="#b-'+first.attrs.id+'">&lt;标签&gt; &amp; 标题</a>'))
  assert.ok(navs[0][1].includes('href="#b-'+second.attrs.id+'">未命名章节</a>'))
  assert.ok(!navs[0][1].includes(nested.attrs.id))
  assert.equal(html.split('id="b-'+first.attrs.id+'"').length,2)
  assert.equal(strFromU8(pkg.files['document.md']).match(/^\[toc\]$/gm).length,2)
  const imported=await importPackage(pkg,assert.fail,origin)
  assert.equal(imported.content[0].type,'tableOfContents')
  assert.notEqual(imported.content[0].attrs.id,toc.attrs.id)
  inspectDoc(imported)
  for(const invalid of [block('blockquote',[toc]),block('tableOfContents',[text('目录')]),block('tableOfContents',[],{entries:[]})]) {
    const invalidDoc={type:'doc',content:[invalid]}
    assert.throws(()=>checkDoc(invalidDoc))
    assert.throws(()=>inspectDoc(invalidDoc))
  }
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

test('资料包只读取勾选页面，同名页面独立、去重附件，未选链接只保留文字',async()=>{
  const {branch, treePackage}=await loadWeb('portable.ts')
  const root=id(), child=id(), other=id(), asset=id(), target=id(), origin='http://nas'
  const page=(id,parentId,deletedAt=null)=>({id,parentId,deletedAt,title:'同名 <script>'})
  const tree=branch(root,[page(root,null),page(child,root),page(other,root),page(id(),child,'yesterday'),page(id(),null)])
  assert.deepEqual(tree.map(p=>[p.id,p.depth]),[[root,0],[child,1],[other,1]])
  const link=href=>text('参考内容',[{type:'link',attrs:{href}}])
  const seen=[]
  let count=0
  const result=await treePackage(tree.slice(0,2),async item=>{
    seen.push(item.id)
    return {type:'doc',content:[
      block('image',[],{assetId:asset, src:'/api/assets/'+asset}),
      block('paragraph',[link(origin+'/p/'+child+'#b-'+target), link('/p/'+other), link(origin+'/share#secret')]),
    ]}
  },async key=>{
    assert.equal(key,asset)
    count++
    return {data:new Uint8Array([0,1]),mime:'image/png'}
  },origin)
  assert.equal(count,1)
  assert.deepEqual(seen,[root,child])
  const files=unzipSync(result.zip)
  assert.equal(Object.keys(files).length,4)
  assert.ok(files['pages/'+child+'.html'])
  assert.ok(strFromU8(files['index.html']).includes('同名 &lt;script&gt;'))
  const html=strFromU8(files['pages/'+root+'.html'])
  assert.ok(html.includes(child+'.html#b-'+target))
  assert.ok(html.includes('../assets/'+asset+'.png'))
  assert.ok(html.includes('参考内容'))
  assert.ok(!html.includes(other) && !html.includes('secret') && !html.includes(origin))
  assert.equal(result.omitted,true)
  await assert.rejects(treePackage(Array(101).fill(tree[0])),/100 页/)
})

test('merged cells keep their position in Markdown and retain spans and widths in portable HTML',async()=>{
  const cell=(s,attrs)=>block('tableCell',[block('paragraph',[text(s)])],attrs)
  const doc={type:'doc',content:[block('table',[
    block('tableRow',[cell('合并',{rowspan:2,colspan:2,colwidth:[120,230]}),cell('右侧')]),
    block('tableRow',[cell('备注')]),
  ])]}
  const {markdown,warnings}=writeMarkdown(doc)
  assert(warnings.some(w=>w.includes('展平合并')))
  assert(warnings.some(w=>w.includes('列宽')))
  assert.equal(textOf(readMarkdown(markdown).doc.content[0].content[1].content[2]),'备注')
  const pkg=await makePackage(doc,'检查表',id(),async()=>assert.fail(),'https://example.org')
  const html=strFromU8(unzipSync(pkg.zip)['index.html'])
  assert(html.includes('colspan="2" rowspan="2"'))
  assert(html.includes('<col style="width:230px">'))
})

test('脚注内的围栏代码、缩进代码和引用里的代码按文字保留，换行与空行可往返',()=>{
  for(const [source,expected] of [
    [['    ~~~txt','    目标温度 26℃','','    允许偏差 ±1℃','    ~~~'],'目标温度 26℃\n\n允许偏差 ±1℃'],
    [['        目标温度 26℃','        允许偏差 ±1℃'],'目标温度 26℃\n允许偏差 ±1℃'],
    [['    > ~~~txt','    > <温度>26℃</温度>','    > ~~~'],'<温度>26℃</温度>'],
  ]) {
    const {doc,warnings}=readMarkdown(['正文[^a]。','','[^a]: 示例','',...source,'','    结束'].join('\r\n'))
    assert.ok(warnings.some(w=>w.includes('脚注中的复杂块')))
    const note=doc.content.at(-1)
    assert.equal(note.type,'footnote')
    assert.equal(textOf(note),'示例\n'+expected+'\n结束')
    assert.ok(note.content.every(node=>node.type==='hardBreak' || (node.type==='text' && !/[\r\n]/.test(node.text))))
    checkDoc(doc)
    inspectDoc(doc)
    const again=readMarkdown(writeMarkdown(doc).markdown).doc
    assert.equal(textOf(again.content.at(-1)),textOf(note))
  }
})

test('脚注多处复用，Markdown 与离线 ZIP 往返后仍可跳转',async()=>{
  const {doc,warnings}=readMarkdown('上册[^a]，下册[^b]，再读[^a]。\n\n[^b]: 第二本\n\n[^a]: **第一本**')
  assert.deepEqual(warnings,[])
  inspectDoc(doc)
  checkDoc(doc)
  const a=doc.content.at(-1).attrs.id
  const refs=doc.content[0].content.filter(n=>n.text==='※')
  assert.equal(refs.length,3)
  assert.equal(refs[0].marks[0].attrs.href,'#b-'+a)
  assert.equal(refs[2].marks[0].attrs.href,'#b-'+a)
  const {markdown}=writeMarkdown(doc)
  assert.match(markdown,/上册\[\^1\]，下册\[\^2\]，再读\[\^1\]。/)
  assert.match(markdown,/\[\^1\]: \*\*第一本\*\*/)
  inspectDoc(readMarkdown(markdown).doc)
  const origin='https://example.org'
  const {zip}=await makePackage(doc,'来源',id(),()=>assert.fail(),origin)
  const files=unzipSync(zip)
  const html=strFromU8(files['index.html'])
  assert(html.includes('id="note-1-2"><a href="#b-'+a+'">[1]</a>'))
  assert(html.includes('href="#note-1-1"') && html.includes('href="#note-1-2"'))
  const copy=await importPackage(await openPackage(zip),()=>assert.fail(),origin)
  assert.notEqual(copy.content.at(-1).attrs.id,a)
  assert.equal(copy.content[0].content[1].marks[0].attrs.href,'#b-'+copy.content.at(-1).attrs.id)
  inspectDoc(copy)
  for (const bad of [
    block('footnote',[],{number:5}),
    block('footnote',[block('paragraph')]),
    block('blockquote',[block('footnote')]),
  ]) {
    const invalid={type:'doc', content:[bad]}
    assert.throws(()=>checkDoc(invalid))
    assert.throws(()=>inspectDoc(invalid))
  }
})

test('脚注与后续文字合并为单个链接时，导出保留文字和每个脚注号',async()=>{
  const note=block('footnote',[text('第一本')])
  const source=block('paragraph',[text('※续※',[{type:'link',attrs:{href:'#b-'+note.attrs.id}}])])
  const doc={type:'doc',content:[source,note]}
  const {markdown}=writeMarkdown(doc)
  assert.match(markdown,/\[\^1\]续\[\^1\]/)
  const {zip}=await makePackage(doc,'书',id(),()=>assert.fail(),'https://example.org')
  const html=strFromU8(unzipSync(zip)['index.html'])
  assert(html.includes('</sup>续<sup id="note-1-2">'))
})

test('ZIP 预览在确认导入前拒绝重复的块 ID',async()=>{
  const paragraph=block('paragraph',[text('重复')])
  const {zip}=await makePackage({type:'doc',content:[paragraph,paragraph]},'重复块',id(),null,'https://nas.example')
  await assert.rejects(openPackage(zip),/块 ID/)
})

test('导入预览只解出清单与正文，仍校验正文哈希及附件的路径和大小',async()=>{
  const aid=id()
  const doc={type:'doc',content:[block('attachment',[],{assetId:aid,name:'手册.pdf'})]}
  const {zip}=await makePackage(doc,'手册',id(),async()=>({data:strToU8('data'),mime:'application/pdf'}),'https://nas.example')
  const files=unzipSync(zip)
  const path='assets/'+aid+'.pdf'
  files[path][0]^=1
  const damaged=zipSync(files,{level:0})
  await assert.rejects(openPackage(damaged),/附件校验失败/)
  const preview=await openPackage(damaged,{preview:true})
  assert.deepEqual(Object.keys(preview.files).sort(),['document.json','manifest.json'])
  assert.deepEqual(preview.doc,doc)
  const check=archive=>openPackage(zipSync(archive,{level:0}),{preview:true})
  await assert.rejects(check({...files,'document.json':strToU8(JSON.stringify(doc)+' ')}),/正文 SHA-256 校验失败/)
  await assert.rejects(check({...files,[path]:strToU8('wrong size')}),/附件校验失败/)
  delete files[path]
  await assert.rejects(check(files),/附件路径/)
})

test('Markdown 本机预览在扩展不齐整的表格前限制总单元格数',()=>{
  const grid='a|'.repeat(300)+'\n'+'-|'.repeat(300)+'\n'+'a|\n'.repeat(100)
  assert.throws(()=>readMarkdown(grid),/表格/)
})

test('带锚点的导出文件保留定位和格式，复杂 Markdown 继续遵守原有块边界',()=>{
  const ids=Array.from({length:6},id)
  const anchor=i=>'<a id="b-'+ids[i]+'"></a>'
  const entry=(i,s)=>anchor(i)+'\n\n'+s
  const source=[
    entry(0,'## 目录'),entry(1,'[跳转](#b-'+ids[3]+') 与 **重点**'),
    entry(2,'| A | B |\n| --- | --- |\n| 甲 | 乙 |'),entry(3,'末尾'),
  ].join('\n\n')+'\n'
  const result=readMarkdown(source)
  assert.deepEqual(result.doc.content.map(n=>n.type),['heading','paragraph','table','paragraph'])
  const nodes=result.doc.content
  assert.equal(nodes[1].content[0].marks[0].attrs.href,'#b-'+nodes[3].attrs.id)
  assert.equal(nodes[1].content.at(-1).marks[0].type,'bold')
  assert.equal(textOf(nodes[2]),'AB甲乙')
  assert.deepEqual(result.warnings,[])
  // A blank line between two lists does not in itself prevent their merger.
  for(const marker of ['- 项目','1. 项目']) {
    const lists=readMarkdown([entry(0,marker),entry(1,marker),entry(2,'[返回](#b-'+ids[1]+')')].join('\n\n')).doc.content
    assert.equal(lists.length,3)
    assert.equal(lists[2].content[0].marks[0].attrs.href,'#b-'+lists[1].attrs.id)
  }
  const literal=entry(0,'~~~\n\n'+entry(1,'文字\n~~~'))
  assert.equal(textOf(readMarkdown(literal).doc),'\n'+anchor(1)+'\n\n文字')
  const mixed=entry(0,'[链接][def]')+'\n\n[def]: https://example.org\n\n'+entry(1,'文本')
  assert.equal(readMarkdown(mixed).doc.content[0].content[0].marks[0].attrs.href,'https://example.org')
  const raw=entry(0,'<script>\n\n'+entry(1,'隐藏\n</script>'))+'\n\n'+entry(2,'显示')
  assert.equal(textOf(readMarkdown(raw).doc),'显示')
})

test('Markdown 加速预览与整篇 GFM 解析结果相同，包括不带格式的中文正文和边界语法',()=>{
  const tags=Array.from({length:6},()=>'<a id="b-'+id()+'"></a>')
  const compare = (source) => {
    const normalized = input => {
      const result=readMarkdown(input)
      checkDoc(result.doc)
      return JSON.stringify(result,(key,value)=>key==='id'?undefined:value)
    }
    // A leading blank line is semantically neutral and bypasses parseExport.
    assert.equal(normalized(source),normalized('\n'+source),source.slice(0,200))
  }
  const cases=['[toc]','\\[toc]','&#91;toc]','# 中文标题','## 第1章　说明','### Notes 中文','中文，English 123。','正文🚄','第 1 行\n第 2 行',
    '中文  ','# 标题 ###','##   说明','## 章节 *强调*','www.example.org','a@example.org','&amp; 字符实体',
    '\\*转义\\*','> 引用','* 列表','- [x] 待办','---','    缩进代码','~~~js\nconst a = 2\n~~~',
    '\`行内代码\`','[示例](https://example.org)','<b>原始标签</b>','| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |']
  for(const item of cases) {
    compare([tags[0],'# 目录',tags[1],item,tags[2],'尾段',tags[3],'**末尾**'].join('\n\n')+'\n')
  }
  compare([tags[0],'## 标题',tags[1],'中文正文。',tags[2],'English 012'].join('\n\n'))
  compare([tags[0],'正文！\n## 第二节\n正文！'].join('\n\n'))
  compare('<a id="b-dead"></a>\n\n标题')
  compare([tags[0],'首段',tags[1],'末段'].join('\r\n\r\n'))
})
