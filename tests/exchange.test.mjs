import test, {after} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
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
const {checkDoc,pageMarkdown,makePackage,openPackage}=await server.ssrLoadModule('/web/portable.ts')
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
  const outside=[other,origin+other,'https://other.example'+local,'https://nas.example'+local,origin+'/p/'+pid]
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
test('ZIP 预览检查离线资源、HTML 转义、哈希及原始块和附件引用',async()=>{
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
  assert.deepEqual(pkg.doc,doc)
  const bad=unzipSync(zip)
  bad[imgSource]=strToU8('corrupt')
  await assert.rejects(openPackage(zipSync(bad,{level:0})),/校验失败/)
  bad['..\/invalid']=strToU8('')
  await assert.rejects(openPackage(zipSync(bad,{level:0})),/不支持的文件路径/)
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
  const cases=['# 中文标题','## 第1章　说明','### Notes 中文','中文，English 123。','正文🚄','第 1 行\n第 2 行',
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
