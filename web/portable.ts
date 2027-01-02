import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { getSchema } from '@tiptap/core'
import { manuscriptExtensions } from './editor/schema'
import { assetId, exportNotes, safeLink, textOf, writeMarkdown, type DocNode } from './markdown'
import { isId, isWholeSourcePage, localAssetId, localHref, referenceHref, remapCopiedHref, sourceBlockId, type LinkSource } from './links'
import { uuid } from './uuid.js'
import { walkDocument } from './document'
import type { Doc } from './data'

export const MAX_PACKAGE = 128 * 1024 * 1024
const MAX_DOC = 8 * 1024 * 1024
const MAX_ASSETS = 500
const pageLinkWarning = '图文包导入后，指向原页开头的链接会定位到新页首块。'
const assetPath = /^assets\/[a-f0-9-]+\.(?:png|jpeg|webp|gif|avif|pdf|bin)$/i
const extFor = (mime: string) => ({'image/png':'png','image/jpeg':'jpeg','image/webp':'webp','image/gif':'gif','image/avif':'avif','application/pdf':'pdf'} as Record<string,string>)[mime] || 'bin'
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]!))
type Entry = {id:string,name:string,mime:string,path:string,size:number,sha256:string}
type Manifest = {format:'new-level-document',version:1,title:string,pageId?:string,origin?:string,documentSha256:string,assets:Entry[],externalLinks:string[],warnings:string[]}
export type ImportPackage = {manifest:Manifest,doc:Doc,files:Record<string, Uint8Array>,manifestHash:string}
function bytesView(a:Uint8Array) { return a.slice().buffer as ArrayBuffer }
function requireDigest() {
  if (!crypto.subtle) throw Error('图文 ZIP 需要校验文件完整性。请通过 HTTPS 或 localhost 访问，或改用 Markdown。')
}
async function digest(a: Uint8Array) {
  const hash = await crypto.subtle.digest('SHA-256', bytesView(a))
  return Array.from(new Uint8Array(hash), v=>v.toString(16).padStart(2,'0')).join('')
}
function addAnchor(anchors: Map<string,string>, n: DocNode) {
  const id=n.attrs?.id
  if(isId(id)) anchors.set(id.toLowerCase(),id)
}
function packageHref(raw: string, source: LinkSource, ids: ReadonlyMap<string,string>) {
  const safe=safeLink(raw)
  if(!safe) return null
  const local=localHref(safe,source.origin)
  if(isWholeSourcePage(local,source.pageId)) return '#document'
  return remapCopiedHref(local,ids,source)
}
function markdownLinks(doc: DocNode, source: LinkSource, warnings: Set<string>, allBlocks?: Map<string,string>) {
  // Both standalone and packaged Markdown only emit top-level anchors.
  const anchors=new Map<string,string>()
  for(const n of doc.content || []) addAnchor(anchors,n)
  return (href:string)=>{
    const safe=safeLink(href)
    if(!safe) return null
    const target=sourceBlockId(safe,source)?.toLowerCase()
    if(!target) return safe
    if(anchors.has(target)) return remapCopiedHref(safe,anchors,source)
    // Only scan the whole document for standalone Markdown with non-top-level links.
    if(!allBlocks) {
      const ids=new Map<string,string>()
      walkDocument(doc,n=>addAnchor(ids,n))
      allBlocks=ids
    }
    if(!allBlocks.has(target)) {
      warnings.add('文中有未找到目标的块定位链接，已保留原地址。')
      return safe
    }
    let hrefInSource=safe
    if(safe.startsWith('#')) {
      if(!isId(source.pageId) || !source.origin) {
        warnings.add('Markdown 只保留顶层块定位。部分链接缺少来源页，可能无法定位。')
        return safe
      }
      hrefInSource=source.origin+referenceHref(source.pageId,source.pageId)+safe
    }
    warnings.add('Markdown 只保留顶层块定位。嵌套块链接仍指向原页，需要访问原服务器。')
    return hrefInSource
  }
}
export function pageMarkdown(doc:DocNode,pageId:string|undefined,origin:string) {
  const warnings=new Set<string>()
  const md=writeMarkdown(doc,undefined,markdownLinks(doc,{pageId,origin},warnings),true)
  return {markdown:md.markdown,warnings:[...warnings,...md.warnings]}
}
function contentsHtml(doc:DocNode) {
  const blocks = doc.content || []
  const count = blocks.filter(n=>n.type==='tableOfContents').length
  if (!count) return ''
  // Only document-level headings start chapters. Indent by actual ancestry,
  // so the first heading stays at the left even if it starts at level three.
  const levels:number[] = []
  const items:string[] = []
  for (const n of blocks) {
    if (n.type!=='heading' || !isId(n.attrs?.id)) continue
    const level = Number(n.attrs.level)
    while (levels.length && levels.at(-1)! >= level) levels.pop()
    const label = esc(textOf(n) || '未命名章节')
    items.push('<li style="margin-inline-start:'+levels.length+'em"><a href="#b-'+n.attrs.id+'">'+label+'</a></li>')
    levels.push(level)
  }
  const contents = '<strong>页面目录</strong>' + (items.length ? '<ul>'+items.join('')+'</ul>' : '<p>暂无标题</p>')
  // Bound repeated outlines before joining an oversized HTML document.
  if (strToU8(contents).length * count > MAX_PACKAGE) throw Error('图文包解压后超过 128 MiB。')
  return contents
}
function portableHtml(doc:DocNode,title:string,resolve:(n:DocNode)=>string, link:(h:string)=>string|null) {
  const contents = contentsHtml(doc)
  const notes=exportNotes(doc)
  function html(n:DocNode):string {
    const id = isId(n.attrs?.id) ? ' id="b-'+n.attrs.id+'"' : ''
    const c=(n.content||[]).map(html).join('')
    function tag(t:string, extra='') { return '<'+t+id+extra+'>'+c+'</'+t+'>' }
    switch(n.type) {
      case 'doc': return c
      case 'text': {
        const ref=notes.refs.get(n)
        if (ref) return ref.parts.map((text,i)=>
          (i ? '<sup id="note-'+ref.note.number+'-'+(ref.first+i-1)+'"><a href="#b-'+ref.note.id+'">['+ref.note.number+']</a></sup>' : '')+
          (text ? html({...n,text,marks:n.marks?.filter(m=>m.type!=='link')}) : '')).join('')
        let s=esc(n.text)
        for(const m of n.marks||[]) {
          const t=({bold:'strong',italic:'em',code:'code',strike:'del',underline:'u'} as Record<string,string>)[m.type]
          if(m.type==='highlight'){
            const palette:Record<string,string>={yellow:'#fff0a6',green:'#caf2d8',blue:'#cee8ff',pink:'#ffd6e5',purple:'#ead9fe'}
            s='<mark style="background:'+esc(palette[m.attrs?.color]||palette.yellow)+'">'+s+'</mark>'
          }
          if(t) s='<'+t+'>'+s+'</'+t+'>'
          if(m.type==='link') { const href=link(String(m.attrs?.href || '')); if(href) s='<a href="'+esc(href)+'">'+s+'</a>' }
        }
        return s
      }
      case 'heading': return tag('h'+Math.min(6,Math.max(1,Number(n.attrs?.level)||1)))
      case 'tableOfContents': return '<nav'+id+' aria-label="页面目录">'+contents+'</nav>'
      case 'footnote': {
        const note=notes.definitions.get(n.attrs?.id)
        if (!note?.total) return '<aside'+id+'>未引用 '+c+'</aside>'
        const back=Array.from({length:note.total},(_,i)=>'<a href="#note-'+note.number+'-'+(i+1)+'">↩'+
          (note.total>1?String(i+1):'')+'</a>').join(' ')
        return '<aside'+id+'>['+note.number+'] '+c+' '+back+'</aside>'
      }
      case 'paragraph': return tag('p')
      case 'hardBreak': return '<br>'
      case 'horizontalRule': return '<hr'+id+'>'
      case 'codeBlock': return '<pre'+id+'><code>'+c+'</code></pre>'
      case 'blockquote': return tag('blockquote')
      case 'bulletList': case 'taskList': return tag('ul')
      case 'orderedList': return tag('ol',' start="'+(Number(n.attrs?.start)||1)+'"')
      case 'listItem': return tag('li')
      case 'taskItem': return '<li'+id+'>'+ (n.attrs?.checked?'☑ ':n.attrs?.taskState==='doing'?'◐ 进行中 ':n.attrs?.taskState==='cancelled'?'⊘ 已取消 ':'☐ ')+(n.attrs?.taskDate?esc(n.attrs.taskDate)+' ':'')+c+'</li>'
      case 'table': {
        const columns = (n.content?.[0]?.content || []).map(cell => {
          const span = Math.min(1000,Math.max(1,Number(cell.attrs?.colspan) || 1))
          return Array.from({length:span},(_,i) => {
            const width = cell.attrs?.colwidth?.[i]
            return Number.isInteger(width) && width > 0 && width <= 65535 ? '<col style="width:'+width+'px">' : '<col>'
          }).join('')
        }).join('')
        return '<div style="overflow-x:auto"><table'+id+'><colgroup>'+columns+'</colgroup>'+c+'</table></div>'
      }
      case 'tableRow': return tag('tr')
      case 'tableCell': case 'tableHeader': return tag(n.type==='tableCell'?'td':'th',' colspan="'+(Number(n.attrs?.colspan)||1)+'" rowspan="'+(Number(n.attrs?.rowspan)||1)+'"')
      case 'image': return '<figure'+id+'><img loading="lazy" src="'+esc(resolve(n))+'" alt="'+esc(n.attrs?.alt)+'"></figure>'
      case 'attachment': return '<p'+id+'><a download="'+esc(n.attrs?.name)+'" href="'+esc(resolve(n))+'">'+esc(n.attrs?.name || '附件')+'</a></p>'
      default: return '<div'+id+'>'+c+'</div>'
    }
  }
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>${esc(title)}</title><style>body{max-width:54rem;margin:3rem auto;padding:0 1rem;line-height:1.8;font-family:system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}figure{margin:1rem 0}table{border-collapse:collapse}td,th{border:1px solid #aaa;padding:.3rem}pre{padding:1em;background:#f4f4f4;overflow:auto}blockquote{margin-left:0;border-left:3px solid #aaa;padding-left:1em}</style></head><body id="document"><header><h1>${esc(title)}</h1></header><main>${html(doc)}</main></body></html>`
}
export type GetAsset=(id:string)=>Promise<{data:Uint8Array,mime:string,name?:string}>
export async function makePackage(doc:DocNode,title:string,pageId:string|undefined,get:GetAsset,origin:string) {
  requireDigest()
  const entries = new Map<string,Entry>()
  const anchors = new Map<string,string>()
  const refs = new Map<string,{name:string, image:boolean}>()
  const external = new Set<string>()
  const warnings = new Set<string>()
  walkDocument(doc,n=>{
    addAnchor(anchors,n)
    if(n.type==='image' || n.type==='attachment') {
      const id=assetId(n)
      if(!id) throw Error('请先完成图片或附件上传，再下载图文包。')
      refs.set(id,{name:n.attrs?.name || n.attrs?.alt || '', image:n.type==='image' || !!refs.get(id)?.image})
    }
    for(const m of n.marks||[]) if(m.type==='link') {
      const href=localHref(String(m.attrs?.href || ''),origin)
      const id=localAssetId(href)
      if(id && !refs.has(id)) refs.set(id,{name:'',image:false})
    }
  })
  if(refs.size>MAX_ASSETS) throw Error('附件数量超过 500。')
  const docBytes=strToU8(JSON.stringify(doc))
  if(docBytes.length>MAX_DOC) throw Error('正文超过 8 MiB。')
  const files: Record<string, Uint8Array>={'document.json':docBytes}
  let total=docBytes.length
  for(const [id,ref] of refs) {
    const a=await get(id)
    total+=a.data.length
    if(total>MAX_PACKAGE) throw Error('图文包超过 128 MiB。')
    const ext=extFor(a.mime)
    if(ref.image && !['png','jpeg','webp','gif','avif'].includes(ext)) throw Error('图片类型不支持离线打包：'+a.mime)
    const path='assets/'+id+'.'+ext
    entries.set(id,{id,name:a.name || ref.name || id+'.'+ext,mime:a.mime,path,size:a.data.length,sha256:await digest(a.data)})
    files[path]=a.data
  }
  function resolve(n:DocNode) { return entries.get(assetId(n) || '')?.path || '' }
  const normalize=(safe:string|null)=>{
    if(!safe) return null
    const id=localAssetId(safe)
    if(id && entries.has(id)) return entries.get(id)!.path
    return safe.startsWith('/p/') ? origin+safe : safe
  }
  const source={pageId,origin}
  const markdownLink=markdownLinks(doc,source,warnings,anchors)
  const md=writeMarkdown(doc,resolve,href=>{
    const safe=markdownLink(href)
    return safe && normalize(localHref(safe,origin))
  },true)
  md.warnings.forEach(s=>warnings.add(s))
  files['document.md']=strToU8(md.markdown)
  // Only the offline HTML determines which targets are outside the package.
  files['index.html']=strToU8(portableHtml(doc,title,resolve,href=>{
    const safe=packageHref(href,source,anchors)
    if(safe==='#document') warnings.add(pageLinkWarning)
    if(safe?.startsWith('/p/')) external.add(safe)
    return normalize(safe)
  }))
  if(external.size) warnings.add('包外页面链接需要访问原服务器。')
  const manifest:Manifest={format:'new-level-document',version:1,title,pageId,origin,documentSha256:await digest(docBytes),assets:[...entries.values()],externalLinks:[...external],warnings:[...warnings]}
  files['manifest.json']=strToU8(JSON.stringify(manifest,null,2))
  if(Object.values(files).reduce((sum,f)=>sum+f.length,0)>MAX_PACKAGE) throw Error('图文包解压后超过 128 MiB。')
  // Assets are typically compressed images. Stored entries keep large manuals responsive
  // and allow the same bounded size check before any imported data is decompressed.
  const zip=zipSync(files,{level:0})
  if(zip.length>MAX_PACKAGE) throw Error('图文包超过 128 MiB。')
  return {zip,manifest}
}
export function checkDoc(root: DocNode): asserts root is Doc {
  const types = new Set('doc heading paragraph text hardBreak horizontalRule tableOfContents footnote codeBlock blockquote bulletList orderedList taskList listItem taskItem table tableRow tableCell tableHeader image attachment'.split(' '))
  let count=0, blocks=0
  function check(n:DocNode,level:number) {
    if(!n || !types.has(n.type) || ++count>150000 || level>70) throw Error('正文节点格式或层级不受支持。')
    if(n.type!=='doc' && n.type!=='text' && n.type!=='hardBreak' && ++blocks>50000) throw Error('正文超过 50000 个块。')
    if(n.content!==undefined && !Array.isArray(n.content)) throw Error('正文子节点无效。')
    if(n.text!==undefined && typeof n.text!=='string') throw Error('正文文字无效。')
    if(n.type==='text' && (!n.text || n.text.includes('\0'))) throw Error('正文文字无效。')
    if(n.attrs!=null && (typeof n.attrs!=='object' || Array.isArray(n.attrs))) throw Error('正文属性无效。')
    if(n.type==='footnote' && (level!==0 || !isId(n.attrs?.id) || Object.keys(n.attrs).length!==1 || n.text))
      throw Error('脚注必须是仅含块 ID 的顶层文字块。')
    if(n.type==='tableOfContents' && (level!==0 || !isId(n.attrs?.id) || Object.keys(n.attrs).length!==1 || n.content?.length || n.text))
      throw Error('页面目录必须是仅含块 ID 的顶层块。')
    if(n.marks && (!Array.isArray(n.marks) || n.marks.some(m=>!m || !['bold','italic','code','link','underline','strike','highlight'].includes(m.type)))) throw Error('正文格式标记无效。')
    if(n.marks?.some(m=>m.type==='highlight' && !['yellow','green','blue','pink','purple'].includes(m.attrs?.color))) throw Error('高亮颜色无效。')
    n.content?.forEach(c=>check(c,level+1))
  }
  if(root?.type!=='doc' || !root.content?.length) throw Error('缺少文档正文。')
  // The server counts top-level blocks at depth zero.
  check(root,-1)
  // Validate content expressions (e.g. table > row > cell > block) before
  // sending any imported attachments to the server.
  try { getSchema(manuscriptExtensions).nodeFromJSON(root).check() }
  catch { throw Error('正文不符合当前编辑器结构。') }
}
export async function openPackage(bytes:Uint8Array,{preview=false}={}):Promise<ImportPackage> {
  if(!preview) requireDigest()
  if(bytes.length>MAX_PACKAGE) throw Error('图文包超过 128 MiB。')
  let sum=0
  const sizes=new Map<string,number>()
  const files=unzipSync(bytes,{filter:entry=>{
    const name=entry.name
    if(sizes.has(name) || sizes.size>MAX_ASSETS+4 || (!assetPath.test(name) && !['document.json','document.md','index.html','manifest.json','assets/'].includes(name))) throw Error('包中出现重复、越界或不支持的文件路径。')
    sizes.set(name,entry.originalSize)
    sum+=entry.originalSize
    if(entry.compression!==0 || entry.size!==entry.originalSize || sum>MAX_PACKAGE) throw Error('仅接受本应用导出的未压缩图文 ZIP，总容量最多 128 MiB。')
    const json=name==='document.json' || name==='manifest.json'
    if(json && entry.originalSize>MAX_DOC) throw Error('正文或清单过大。')
    // The import form posts the original File. Leave attachment bytes in the
    // archive for Go to verify, while still validating every directory entry.
    return !preview || json
  }})
  if(!files['manifest.json'] || !files['document.json'] || !sizes.has('index.html') || !sizes.has('document.md')) throw Error('图文包缺少必需文件。')
  const m=JSON.parse(strFromU8(files['manifest.json'])) as Manifest
  if(m.format!=='new-level-document' || m.version!==1 || typeof m.title!=='string' || !m.title.trim() || !Array.isArray(m.assets) || m.assets.length>MAX_ASSETS || (m.pageId !== undefined && !isId(m.pageId)) || !Array.isArray(m.externalLinks) || !Array.isArray(m.warnings) || [...m.externalLinks,...m.warnings].some(v=>typeof v!=='string')) throw Error('图文包清单格式不支持。')
  if(m.origin !== undefined) {
    let valid=false
    try {
      const u=new URL(m.origin)
      valid=['https:','http:'].includes(u.protocol) && u.origin===m.origin
    } catch { /* Non-URLs cannot identify the exporting host. */ }
    if(!valid) throw Error('包中来源地址无效。')
  }
  const sha256=/^[a-f0-9]{64}$/
  if(!sha256.test(m.documentSha256) || (crypto.subtle && await digest(files['document.json'])!==m.documentSha256)) throw Error('正文 SHA-256 校验失败。')
  const ids=new Set<string>()
  const assets=new Map<string,Entry>()
  for(const e of m.assets) {
    if(!isId(e.id) || ids.has(e.id) || typeof e.name!=='string' || typeof e.mime!=='string' || e.path!=='assets/'+e.id+'.'+extFor(e.mime) || !sizes.has(e.path)) throw Error('附件路径、格式或清单无效。')
    if(e.size!==sizes.get(e.path) || !sha256.test(e.sha256) ||
        (!preview && (e.size!==files[e.path].length || await digest(files[e.path])!==e.sha256))) throw Error('附件校验失败：'+e.name)
    ids.add(e.id)
    // Older archives may contain two paths for the same UUID. Validate both before deduplicating.
    const key=e.id.toLowerCase(), previous=assets.get(key)
    if(previous && (previous.sha256!==e.sha256 || previous.mime!==e.mime)) throw Error('同一附件 ID 对应不同的文件。')
    assets.set(key,e)
  }
  if([...sizes.keys()].filter(n=>assetPath.test(n)).length!==ids.size) throw Error('存在未登记的附件文件。')
  const doc:DocNode=JSON.parse(strFromU8(files['document.json']))
  checkDoc(doc)
  const warnings=new Set(m.warnings)
  const blockIds=new Set<string>()
  walkDocument(doc,n=>{
    const blockId=n.attrs?.id
    if(blockId!=null && !['doc','text','hardBreak'].includes(n.type)) {
      if(!isId(blockId) || blockIds.has(blockId.toLowerCase())) throw Error('块 ID 无效或重复。')
      blockIds.add(blockId.toLowerCase())
    }
    if((n.type==='image' || n.type==='attachment') && !assets.has(assetId(n) || '')) throw Error('正文引用了缺失的附件。')
    // Older archives did not describe how whole-page links are remapped.
    for(const mark of n.marks||[]) if(mark.type==='link' && isWholeSourcePage(localHref(String(mark.attrs?.href||''),m.origin),m.pageId))
      warnings.add(pageLinkWarning)
  })
  // The verified manifest binds both the document and every attachment's content.
  const manifestHash=crypto.subtle ? await digest(files['manifest.json']) : ''
  return {manifest:{...m,assets:[...assets.values()],warnings:[...warnings]},files,doc,manifestHash}
}

export async function importPackage(pkg:ImportPackage,upload:(file:File,sourceId:string)=>Promise<string>,origin:string) {
  const assets=new Map<string,string>()
  const blockIds=new Map<string,string>()
  const doc=structuredClone(pkg.doc)
  walkDocument(doc,n=>{
    if(n.type==='doc' || n.type==='text' || n.type==='hardBreak') return
    const old=n.attrs?.id
    if(old && (!isId(old) || blockIds.has(old.toLowerCase()))) throw Error('块 ID 无效或重复。')
    const id=uuid()
    if(old) blockIds.set(old.toLowerCase(),id)
    n.attrs={...n.attrs,id}
  })
  for(const e of pkg.manifest.assets) {
    const file=new File([bytesView(pkg.files[e.path])],e.name,{type:e.mime})
    const id=await upload(file,e.id.toLowerCase())
    if(!isId(id)) throw Error('上传后附件 ID 无效。')
    assets.set(e.id.toLowerCase(),id)
  }
  walkDocument(doc,n=>{
    if(n.type==='image' || n.type==='attachment') {
      const id=assets.get(assetId(n) || '')!
      n.attrs={...n.attrs,assetId:id}
      if(n.type==='image') n.attrs.src='/api/assets/'+id
    }
    if(n.marks) n.marks=n.marks.flatMap(m=>{
      if(m.type==='highlight')return [{type:'highlight',attrs:{color:m.attrs?.color}}]
      if(m.type!=='link') return [{type:m.type}]
      // Only the exporting site can establish ownership of absolute links.
      let href=packageHref(String(m.attrs?.href || ''),pkg.manifest,blockIds)
      if(!href) return []
      if(href.startsWith('/p/') && pkg.manifest.origin && pkg.manifest.origin !== origin)
        href=new URL(href,pkg.manifest.origin).href
      const id=localAssetId(href)
      if(id && assets.has(id)) href='/api/assets/'+assets.get(id)
      if(href==='#document') href='#b-'+doc.content?.[0]?.attrs?.id
      return safeLink(href) ? [{type:'link',attrs:{href}}] : []
    })
  })
  return doc
}

// Tree exports are static reading copies, deliberately separate from the
// single-document import format. Only the chosen IDs can become local links.
type TreeItem = { id:string, title:string, parentId:string|null, depth:number }
export function branch(root:string, pages:{id:string,title:string,parentId:string|null,deletedAt:string|null}[]) {
  const children = new Map<string,typeof pages>()
  for (const page of pages) {
    if (page.deletedAt || !page.parentId) continue
    if (!children.has(page.parentId)) children.set(page.parentId,[])
    children.get(page.parentId)!.push(page)
  }
  const first = pages.find(p=>p.id===root && !p.deletedAt)
  const items:TreeItem[] = [], seen = new Set()
  const stack = first ? [{...first, depth:0}] : []
  while (stack.length) {
    const {id,title,parentId,depth} = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    items.push({id,title,parentId,depth})
    const sub = children.get(id) ?? []
    for (let i=sub.length-1;i>=0;i--) stack.push({...sub[i], depth:depth+1})
  }
  return items
}

export type TreeReader = (item:TreeItem)=>Promise<DocNode>

// Both download paths use the same renderer. For online exports the server
// resolves quoted asset paths from the owner's MIME metadata, without sending
// the browser the original files first.
export async function treeHTML(items:TreeItem[], read:TreeReader, origin:string,
  attachment?:(id:string)=>Promise<{path:string,size:number}>) {
  if (!items.length || items.length>100) throw Error('每个资料包可选 1 到 100 页。')
  const included = new Set(items.map(p=>p.id))
  if (included.size!==items.length || items.some(p=>!isId(p.id))) throw Error('页面编号无效。')
  const pages:{id:string,html:string}[]=[]
  const paths = new Map<string,string>()
  const index:string[] = []
  let total=0, omitted=false
  const count = (size:number) => {
    if ((total+=size)>MAX_PACKAGE) throw Error('资料包超过 128 MiB，请减少所选页面。')
  }
  const assetLink = (h:string) => localAssetId(localHref(h,origin))
  for (const item of items) {
    const doc=await read(item)
    const refs=new Set<string>()
    walkDocument(doc,n=>{
      if (n.type==='image' || n.type==='attachment') {
        const id=assetId(n)
        if (!id) throw Error('图片或附件尚未上传完成。')
        refs.add(id)
      }
      for (const m of n.marks || []) {
        const id=m.type==='link' && assetLink(String(m.attrs?.href || ''))
        if (id) refs.add(id)
      }
    })
    for (const id of refs) {
      if (paths.has(id)) continue
      if (paths.size>=MAX_ASSETS) throw Error('附件数量超过 500，请减少所选页面。')
      const {path,size}=attachment ? await attachment(id) : {path:'assets/'+id,size:0}
      count(size)
      paths.set(id,'../'+path)
    }
    const link=(raw:string) => {
      const safe=safeLink(localHref(raw,origin))
      if (safe?.startsWith('#b-')) return safe
      if (safe?.startsWith('/p/')) {
        const [id,hash]=safe.slice(3).split('#')
        if (included.has(id)) return id+'.html'+(hash?'#'+hash:'')
        omitted=true
        return null
      }
      const id=safe && assetLink(safe)
      if (id) return paths.get(id) ?? null
      // Never export an absolute link to a share token or another app route.
      if (safe && new URL(safe,origin).origin!==origin) return safe
      omitted=true
      return null
    }
    const html=portableHtml(doc,item.title,n=>paths.get(assetId(n) || '') || '',link)
      .replace('<header>', '<header><a href="../index.html">返回目录</a>')
    count(strToU8(html).length)
    pages.push({id:item.id,html})
    index.push('<li style="margin-left:'+Math.min(20,item.depth)+'em"><a href="pages/'+item.id+'.html">'+esc(item.title)+'</a></li>')
  }
  const listing=portableHtml({type:'doc'},items[0].title+' · 目录',()=>'',()=>null)
    .replace('<main></main>',()=>'<main><ol>'+index.join('')+'</ol></main>')
  count(strToU8(listing).length)
  return {pages,index:listing,assets:[...paths.keys()],omitted}
}

export async function treePackage(items:TreeItem[], read:TreeReader, get:GetAsset, origin:string) {
  const files:Record<string,Uint8Array> = {}
  const tree=await treeHTML(items,read,origin,async id=>{
    const {data,mime}=await get(id)
    const path='assets/'+id+'.'+extFor(mime)
    files[path]=data
    return {path,size:data.length}
  })
  for(const item of tree.pages) files['pages/'+item.id+'.html']=strToU8(item.html)
  files['index.html']=strToU8(tree.index)
  const zip=zipSync(files,{level:0})
  if (zip.length>MAX_PACKAGE) throw Error('资料包超过 128 MiB，请减少所选页面。')
  return {zip, assets:tree.assets.length, omitted:tree.omitted}
}
