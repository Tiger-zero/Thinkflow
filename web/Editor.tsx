import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { EditorContent, useEditor, useEditorState, type Editor as TiptapEditor } from '@tiptap/react'
import { Fragment, type Node as PMNode } from '@tiptap/pm/model'
import { referenceTarget, unavailableTarget, type ReferenceTarget } from './references/target'
import { blockEdit, type BlockEdit } from './editor/changes'
import { dispatchIsolated } from './editor/transactions'
import { TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { manuscriptExtensions } from './editor/schema'
import LinkDialog from './editor/LinkDialog'
import { captureLink, type LinkTarget } from './editor/references'
import type { SearchSource } from './search/SearchDialog'
import type { InsertChild } from './pages/creation'
import { applyFold, blockOffset, chapters, duplicateFragment, editedTextPath, headingAtLine, moveRange, moveSection, type Chapter } from './editor/sections'
import { commands, executeCommand, menuKey, paletteIds, slashTarget, tableSize, type CommandId, type CommandTarget } from './editor/commands'
import { currentBlock, useFileQueue } from './editor/useFileQueue'
import { PendingFiles, RecentImages, ImagePreview } from './editor/Images'
import type { upload } from './assets'
import { pasteMedia, type PasteFile } from './editor/clipboard'
import Outline from './editor/Outline'
import { Icon } from './editor/icons'
import './editor/editor.css'

interface Props extends SearchSource {
  pageId: string,
  editorRef: React.RefObject<TiptapEditor | null>
  sessionId: string,
  onBacklinks: (blockId: string) => void
  onNewChild: (insert: InsertChild) => void
  onReference: (target: ReferenceTarget, preview: boolean) => void
  title: string,
  numbered: boolean,
  desktopOutline: boolean, mobileOutline: boolean, onCloseOutline: () => void,
  initialOutline?: {id:string, level:number, text:string}[],
  content: any, readOnly?: boolean, jump?: {id: string, seq: number},
  onChange: (patch: BlockEdit, before: PMNode, after: PMNode) => void
  uploadInstanceId?: string
  onUpload: typeof upload
}
interface Point { x: number, y: number }
type Menu = Point & CommandTarget & {query:string, selected:number}
interface Gutter { id: string, top: number }
const formatIds = ['bold','italic','underline','strike','inlineCode','link'] as const
const floatingWidth = formatIds.length * 31 + 8
const tableIds = ['addRow','addColumn','deleteRow','deleteColumn'] as const

function keyHint(id: CommandId) {
  const command = commands[id]
  if ('nativeKey' in command) return command.nativeKey.replace('Mod', /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl')
}
const pageKey = () => location.pathname
function readFolds(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem('thinkflow-folds:'+pageKey()) || '[]')) } catch { return new Set() }
}
function place(x: number,y: number,height: number,width: number): CSSProperties {
  return {left: Math.max(6,Math.min(innerWidth-width-6,x)), top: Math.max(6, Math.min(innerHeight-height-6,y))}
}
function Button({label, icon, onClick, pressed, shortcut}: {label: string, icon: string, onClick: () => void, pressed?: boolean, shortcut?: string}) {
  return <button type="button" className="editor-tool" aria-label={label} title={shortcut ? label+' ('+shortcut+')' : label} aria-pressed={pressed} onMouseDown={e => e.preventDefault()} onClick={onClick}><Icon name={icon} size={18}/></button>
}
function equalOutline(a: Chapter[], b: Chapter[]) {
  return a.length === b.length && a.every((s,i) => s.id === b[i].id && s.title === b[i].title && s.level === b[i].level && s.parent === b[i].parent)
}
function Editor(props: Props) {
  const propsRef = useRef(props)
  propsRef.current = props
  const shell = useRef<HTMLDivElement>(null)
  const [outline, setOutline] = useState<Chapter[]>(() => {
    const parents: Chapter[] = []
    return (props.initialOutline || []).map(h => {
      while (parents.length && parents[parents.length - 1].level >= h.level) parents.pop()
      const entry = {id:h.id,title:h.text || '未命名章节',level:h.level,parent:parents.at(-1)?.id ?? null,start:0,end:0}
      parents.push(entry)
      return entry
    })
  })
  const [folded, setFolded] = useState<Set<string>>(readFolds)
  const [active, setActive] = useState('')
  const [moving, setMoving] = useState<string | null>(null)
  const [gutter, setGutter] = useState<Gutter | null>(null)
  const [blockMenu, setBlockMenu] = useState<(Point & { id: string }) | null>(null)
  const [menu, reactSetMenu] = useState<Menu | null>(null)
  const menuRef = useRef<Menu | null>(null)
  const setMenu = (value: Menu | null) => { menuRef.current = value; reactSetMenu(value) }
  const [floating, setFloating] = useState<Point | null>(null)
  const [link, setLink] = useState<(LinkTarget & {href?:string}) | null>(null)
  const [notice, setNotice] = useState<ReactNode>('')
  const drag = useRef('')
  const [line, setLine] = useState<number | null>(null)
  const dropPosition = useRef(0)
  const dismissedSlash = useRef('')
  const [recentOpen, setRecentOpen] = useState(false)
  const [image, setImage] = useState<HTMLImageElement>()
  const composing = useRef(false)
  const gutterFrame = useRef(0)
  const readOnly = !!props.readOnly
  const linkSource = { pageId: props.pageId, origin: location.origin }
  const actions = useRef<{
    update:(view:EditorView)=>void, key:(e:KeyboardEvent, v:EditorView)=>boolean,
    fileDrop:(files:File[], pos:number)=>void, pasteFiles:(files:PasteFile[])=>void,
  }>({update:()=>{},key:()=>false,fileDrop:()=>{},pasteFiles:()=>{}})
  const editor = useEditor({
    // Wait until the lazy component has mounted before creating the editor view.
    immediatelyRender: false,
    extensions: manuscriptExtensions,
    content: props.content ?? {type:'doc', content:[{type:'paragraph'}]},
    editable: !readOnly,
    shouldRerenderOnTransaction: false,
    editorProps: {
      // Leave room for the sticky bar when moving the caret up with the keyboard.
      scrollThreshold: { top: 76, bottom: 5, left: 0, right: 0 },
      scrollMargin: { top: 84, bottom: 12, left: 0, right: 0 },
      attributes: { class:'editor-prose', lang:'zh-CN', 'aria-label':'文档正文', role:'textbox', 'aria-multiline':'true', spellcheck:'false' },
      handleKeyDown: (view, e) => actions.current.key(e,view),
      handleDOMEvents: {
        compositionstart: () => { composing.current = true; setMenu(null); setFloating(null); return false },
        compositionend: (view) => {
          composing.current = false
          // The commit can arrive before or after this DOM event.
          requestAnimationFrame(() => { if (!view.isDestroyed) actions.current.update(view) })
          return false
        },
      },
      handlePaste(view,e) {
        if (propsRef.current.readOnly) return false
        return pasteMedia(view,e,items=>actions.current.pasteFiles(items),setNotice)
      },
      handleDrop(view,e) {
        const files = Array.from(e.dataTransfer?.files || [])
        if (!files.length || propsRef.current.readOnly) return false
        actions.current.fileDrop(files,view.posAtCoords({left:e.clientX,top:e.clientY})?.pos ?? view.state.selection.from)
        return true
      },
    },
    onFocus({editor}) { actions.current.update(editor.view) },
    onTransaction({editor, transaction}) {
      if (transaction.selectionSet || transaction.docChanged) actions.current.update(editor.view)
      if (!transaction.docChanged || propsRef.current.readOnly || composing.current || !editor.view.hasFocus()) return
      const target = captureLink(editor,propsRef.current.pageId,transaction)
      if (target) {
        setMenu(null)
        setFloating(null)
        setLink(target)
      }
    },
    onUpdate({editor, transaction}) {
      const before = transaction.before, after = editor.state.doc
      const path = transaction.doc === after ? editedTextPath(transaction) : undefined
      const patch = blockEdit(before, after, path)
      if (!patch) return
      if (path) {
        if (path.length === 1 && after.child(path[0]).type.name === 'heading') {
          const heading = after.child(path[0])
          setOutline(old => old.map(c => c.id === heading.attrs.id
            ? {...c, title:heading.textContent || '未命名章节'} : c))
        }
      } else {
        let headings = patch.blocks.some(block => block.type === 'heading')
        for (let i = patch.from; !headings && i < patch.from + patch.removed; i++)
          headings = before.child(i).type.name === 'heading'
        if (headings) {
          const next = chapters(after)
          setOutline(old => equalOutline(old,next) ? old : next)
        }
      }
      // A desktop upload can finish in reading mode. Every accepted change
      // must reach the writer before the next position-based patch.
      propsRef.current.onChange(patch, before, after)
    },
  })
  useLayoutEffect(() => {
    props.editorRef.current = editor
    return () => { props.editorRef.current = null }
  }, [editor, props.editorRef])
  const format = useEditorState({
    editor,
    selector: ({editor: ed}) => ({
      bold: ed?.isActive('bold'),
      italic: ed?.isActive('italic'),
      underline: ed?.isActive('underline'),
      strike: ed?.isActive('strike'),
      inlineCode: ed?.isActive('code'),
      link: ed?.isActive('link'),
      table: ed?.isActive('table'),
    }),
  })
  function showGutter(view: EditorView, pos: number) {
    const node = view.state.doc.nodeAt(pos)
    const dom = view.nodeDOM(pos)
    if (!node?.attrs.id || !(dom instanceof HTMLElement) || !shell.current) return
    const rect = dom.getBoundingClientRect()
    const top = rect.top-shell.current.getBoundingClientRect().top + Math.min(8,Math.max(0,(rect.height-24)/2))
    setGutter(old => old && old.id === node.attrs.id && Math.abs(old.top-top)<1 ? old : {id:node.attrs.id,top})
  }
  function refreshSelection(view:EditorView) {
    if (view.isDestroyed || readOnly || composing.current || view.composing || !view.hasFocus()) return
    const {$from,from,to,empty} = view.state.selection
    // Coalesce layout reads, but keep the slash menu current for the next key.
    if (!gutterFrame.current) gutterFrame.current = requestAnimationFrame(() => {
      gutterFrame.current = 0
      if (!view.isDestroyed && view.hasFocus() && !composing.current && !propsRef.current.readOnly)
        showGutter(view,currentBlock(view).pos)
    })
    if (empty || !($from.parent.isTextblock)) setFloating(null)
    else {
      const at = view.coordsAtPos(from), end = view.coordsAtPos(to)
      setFloating({x: (at.left+end.left-floatingWidth)/2,y:at.top-44})
    }
    const slash = slashTarget(view.state.selection)
    if (slash && dismissedSlash.current !== slash.start+':'+slash.query) {
      const rect = view.coordsAtPos(from), old = menuRef.current
      setMenu({...slash, x:rect.left-4, y:rect.bottom+5, selected:old?.kind==='slash' && old.query===slash.query ? old.selected : 0})
    } else if (menuRef.current?.kind === 'slash') setMenu(null)
    if (!slash) dismissedSlash.current = ''
  }
  actions.current.update = refreshSelection
  useLayoutEffect(() => {
    return () => {
      cancelAnimationFrame(gutterFrame.current)
      gutterFrame.current = 0
    }
  }, [editor])
  useEffect(() => {
    if (!editor) return
    const initial = chapters(editor.state.doc)
    setOutline(cached => equalOutline(cached,initial) ? cached : initial)
  },[editor])
  useLayoutEffect(() => {
    editor?.setEditable(!readOnly, false)
    if (!readOnly) return
    // Close desktop controls that can dispatch commands even on a non-editable view.
    setMenu(null)
    setBlockMenu(null)
    setFloating(null)
    setLink(null)
    setRecentOpen(false)
    setMoving(null)
    drag.current = ''
    setLine(null)
  }, [editor, readOnly])
  useLayoutEffect(() => {
    if (editor) applyFold(editor.view, folded, props.numbered)
  }, [editor, folded, props.numbered])
  const saveFolds = useCallback((ids:Set<string>) => {
    // A jump must reveal its target before scrollIntoView reads the layout.
    if (editor) applyFold(editor.view, ids, props.numbered)
    setFolded(ids)
    try { localStorage.setItem('thinkflow-folds:'+pageKey(),JSON.stringify([...ids])) } catch { /* Folding remains available for this session. */ }
  }, [editor, props.numbered])
  function jumpTo(id:string, writeHash:boolean, focus = true) {
    if (!editor || editor.isDestroyed) return
    const {view} = editor, pos = blockOffset(view.state.doc,id)
    if (pos === null) { setNotice(unavailableTarget); return }
    const next = new Set(folded)
    for (const c of chapters(view.state.doc)) if (c.start < pos && c.end > pos) next.delete(c.id)
    if (next.size !== folded.size) saveFolds(next)
    if (focus && !readOnly) {
      const node = view.state.doc.nodeAt(pos)
      const caret = node?.isTextblock ? pos+1+node.content.size : pos
      view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(caret))))
      // Sync the DOM selection as well, otherwise the browser can restore the pre-jump caret.
      view.focus()
    }
    const dom = view.nodeDOM(pos)
    if (dom instanceof Element) dom.scrollIntoView({block:'start',behavior:'instant'})
    setActive(id)
    if (writeHash) history.replaceState(history.state,'',location.pathname+location.search+'#b-'+encodeURIComponent(id))
    if (props.mobileOutline) props.onCloseOutline()
  }
  const jumpFn = useRef(jumpTo)
  jumpFn.current = jumpTo
  useEffect(() => {
    if (!editor) return
    const follow = () => {
      const hash = location.hash.slice(1)
      if (hash.startsWith('b-')) jumpFn.current(hash.slice(2),false,false)
    }
    const frame = requestAnimationFrame(follow)
    window.addEventListener('hashchange',follow)
    return () => { cancelAnimationFrame(frame); window.removeEventListener('hashchange',follow) }
  },[editor])
  useEffect(() => { if (editor && props.jump?.id) jumpFn.current(props.jump.id,true) },[editor,props.jump?.seq,props.jump?.id])
  useEffect(() => {
    if (!editor) return
    const collect = () => Array.from(editor.view.dom.querySelectorAll<HTMLElement>(
      ':scope > :is(h1,h2,h3,h4,h5,h6)[data-id]:not(.editor-fold-hidden)',
    ))
    let headings = collect()
    let frame = 0
    let scrollRoot:HTMLElement|null = editor.view.dom.parentElement
    while (scrollRoot && !/(auto|scroll)/.test(getComputedStyle(scrollRoot).overflowY)) scrollRoot=scrollRoot.parentElement
    const scan = () => {
      frame=0
      if (editor.isDestroyed) return
      const line = (scrollRoot?.getBoundingClientRect().top ?? 0)+100
      let heading = headingAtLine(headings, line)
      if (headings.length && !heading?.isConnected) {
        // The view may have replaced a heading without changing its title.
        headings = collect()
        heading = headingAtLine(headings, line)
      }
      setActive(heading?.dataset.id || '')
    }
    const scroll = (event:Event) => {
      if (event.target instanceof Element && event.target.closest('.editor-outline,.editor-popup')) return
      if (!frame) frame=requestAnimationFrame(scan)
      if (menuRef.current?.kind!=='slash') setMenu(null)
      setFloating(null); setBlockMenu(null)
    }
    scan()
    document.addEventListener('scroll',scroll,true); window.addEventListener('resize',scroll)
    return () => { document.removeEventListener('scroll',scroll,true); window.removeEventListener('resize',scroll); cancelAnimationFrame(frame) }
  },[editor,outline,folded])
  useEffect(() => {
    const click=(e:PointerEvent) => {
      if (e.target instanceof Element && !e.target.closest('.editor-popup,.editor-gutter,.editor-toolbar,.editor-float,.editor-modal,.editor-prose')) {
        setMenu(null); setBlockMenu(null); setFloating(null)
      }
    }
    document.addEventListener('pointerdown',click)
    return ()=>document.removeEventListener('pointerdown',click)
  },[])
  const jump = useCallback((id:string) => jumpFn.current(id,true), [])
  const fold = useCallback((id:string) => {
    const ids = new Set(folded)
    if (!ids.delete(id)) { jumpFn.current(id,false,false); ids.add(id) }
    saveFolds(ids)
  }, [folded, saveFolds])
  const move = useCallback((source:string,target:string,after:boolean) => {
    if (editor?.isEditable && moveSection(editor.view,source,target,after)) jump(source)
  }, [editor, jump])
  const queue = useFileQueue(editor, {
    instanceId:props.uploadInstanceId, userId:props.userId, pageId:props.pageId, sessionId:props.sessionId,
  },readOnly,props.onUpload,setNotice)
  const {uploader, pickFiles, acceptFiles, queueFiles} = queue
  actions.current.pasteFiles=items=>queueFiles(items.map(item=>item.file),editor?.state.selection.from ?? 0,undefined,items)
  actions.current.fileDrop=queueFiles
  function choose(id:CommandId) {
    if (!editor || editor.isDestroyed || readOnly || composing.current || editor.view.composing) return
    const target = menuRef.current
    setMenu(null); setFloating(null); setBlockMenu(null)
    if (target?.kind === 'slash') dismissedSlash.current = target.start+':'+target.query
    const success = executeCommand(editor,id,target ?? undefined,{pickFiles, newChild:props.onNewChild, editLink(href) {
      const selection = captureLink(editor,props.pageId)
      if (selection) setLink({...selection,href})
      else setNotice('当前位置或选区不支持链接。')
    }})
    // Restore focus now, before the next keystroke reaches the palette input.
    if (id !== 'link' && id !== 'child') editor.view.focus()
    if (!success && target) setNotice('这个位置无法插入所选内容块。')
  }
  actions.current.key = (event, view) => {
    const m = menuRef.current
    if (!m || readOnly || composing.current || view.composing) return false
    const action = menuKey(m,event)
    if (!action) return false
    if (action === 'ignore') return true
    if (action === 'close') {
      if (m.kind === 'slash') dismissedSlash.current = m.start+':'+m.query
      setMenu(null)
    } else if ('id' in action) {
      choose(action.id)
    } else {
      setMenu({...m,selected:action.selected})
      requestAnimationFrame(()=>document.querySelector('.editor-option.selected')?.scrollIntoView({block:'nearest'}))
    }
    return true
  }
  function hit(target:EventTarget|null) {
    if (!editor || !(target instanceof Element)) return null
    const top=target.closest('.editor-prose > *')
    if (!top || !editor.view.dom.contains(top)) return null
    const index=Array.prototype.indexOf.call(editor.view.dom.childNodes,top)
    const pos=editor.view.posAtDOM(editor.view.dom,index),node=editor.state.doc.nodeAt(pos)
    return node ? {pos,node,rect:top.getBoundingClientRect()} : null
  }
  function toolbarMenu(button:HTMLElement) {
    if (menu?.kind === 'toolbar') { setMenu(null); return }
    const r=button.getBoundingClientRect()
    setMenu({kind:'toolbar',query:'',selected:0,x:r.left,y:r.bottom+4})
    setBlockMenu(null)
  }
  function dropAt(e:React.DragEvent, commit:boolean) {
    if (!drag.current || !editor?.isEditable || !shell.current) return
    const target=hit(e.target),from=blockOffset(editor.state.doc,drag.current)
    if (!target || from===null) return
    e.preventDefault(); e.stopPropagation()
    const after=e.clientY>=target.rect.top+target.rect.height/2
    dropPosition.current=target.pos+(after ? target.node.nodeSize:0)
    const source=editor.state.doc.nodeAt(from)!
    if (!commit) {
      let edge = after ? target.rect.bottom : target.rect.top
      if (source.type.name==='heading') {
        const index=chapters(editor.state.doc)
        const a=index.find(s=>s.id===source.attrs.id), b=index.find(s=>s.id===target.node.attrs.id)
        if (!a || !b || a.id===b.id || a.parent!==b.parent || a.level!==b.level) { setLine(null); return }
        if (after) {
          const following = editor.view.nodeDOM(b.end)
          edge=following instanceof Element ? following.getBoundingClientRect().top : editor.view.dom.getBoundingClientRect().bottom
        }
      }
      setLine(edge-shell.current.getBoundingClientRect().top)
      return
    }
    const moved=source.type.name==='heading' ? moveSection(editor.view,drag.current,target.node.attrs.id,after) : moveRange(editor.view,from,from+source.nodeSize,dropPosition.current)
    if (!moved && source.type.name==='heading') setNotice('请拖到同一父章节下的同级标题之前或之后。')
    drag.current=''; setLine(null); setBlockMenu(null)
  }
  async function copyBlockLink(id: string) {
    const url = location.origin + location.pathname + '#b-' + encodeURIComponent(id)
    try {
      await navigator.clipboard.writeText(url)
      setNotice('已复制块链接。')
    } catch {
      setNotice(<>请手动复制块链接<input aria-label="块链接" readOnly autoFocus value={url} onFocus={e=>e.currentTarget.select()} /></>)
    }
  }
  function blockAction(action:string) {
    if (!blockMenu || !editor?.isEditable) return
    const pos=blockOffset(editor.state.doc,blockMenu.id)
    if (pos===null) return
    const node=editor.state.doc.nodeAt(pos)!
    setBlockMenu(null)
    if (action==='link') {
      void copyBlockLink(blockMenu.id)
    } else if (action==='backlinks') {
      props.onBacklinks(blockMenu.id)
    } else if (action==='copy' || action==='delete') {
      const tr = editor.state.tr
      if (action==='copy') tr.insert(pos+node.nodeSize, duplicateFragment(Fragment.from(node), linkSource))
      else tr.deleteRange(pos, pos+node.nodeSize)
      dispatchIsolated(editor.view, tr)
      editor.view.focus()
    } else if (action==='move') setMoving(blockMenu.id)
    else if (action==='fold') fold(blockMenu.id)
  }
  const formatTools = (float=false) => formatIds.map(id => {
    const {label,icon} = commands[id]
    const name = float ? '选区'+label : id==='link' ? '插入链接' : label
    return <Button key={id} label={name} icon={icon} shortcut={keyHint(id)} pressed={format?.[id]} onClick={()=>choose(id)}/>
  })
  const items = menu ? paletteIds(menu.query) : []
  const size = menu ? tableSize(menu.query) : undefined
  const isHeadingMenu=blockMenu && outline.find(c=>c.id===blockMenu.id)
  return <div className={'editor-manuscript'+(props.desktopOutline?'':' outline-closed')+(outline.length?'':' outline-empty')+(readOnly?' is-reading':'')}>
    <div className="editor-work">
      <div className="ws-doc-heading">
        <h1 title={props.title}>{props.title}</h1>
      </div>
      {!readOnly && <div className="editor-controls">
        <div className="editor-toolbar" role="toolbar" aria-label="正文工具栏">
          <button className="editor-insert" aria-expanded={menu?.kind==='toolbar'} onMouseDown={e=>e.preventDefault()} onClick={e=>toolbarMenu(e.currentTarget)}><Icon name="plus"/>插入<Icon name="chevron" size={14}/></button>
          <i/>{formatTools()}<i/>
          <Button label="插入图片" icon={commands.image.icon} onClick={()=>choose('image')}/>
          <Button label="最近图片" icon="recentImages" onClick={()=>setRecentOpen(true)}/>
          <Button label="插入表格" icon={commands.table.icon} pressed={format?.table} onClick={()=>choose('table')}/>
          <Button label="插入分割线" icon={commands.divider.icon} onClick={()=>choose('divider')}/>
          <i/>{(['undo','redo'] as const).map(id =>
            <Button key={id} label={commands[id].label} icon={commands[id].icon} shortcut={keyHint(id)} onClick={()=>choose(id)}/>)}
          {editor && format?.table && <div className="editor-table-tools" role="group" aria-label="表格工具">
            {tableIds.map(id => <button key={id} onMouseDown={e=>e.preventDefault()} onClick={()=>choose(id)}>{commands[id].label}</button>)}
          </div>}
        </div>
      </div>}
      {notice && <div className="editor-notice" role="status">{notice}<Button label="关闭提示" icon="close" onClick={()=>setNotice('')}/></div>}
      <PendingFiles queue={queue} readOnly={readOnly} />
      {editor && recentOpen && !readOnly && <RecentImages key={queue.page} editor={editor} queue={queue} close={()=>setRecentOpen(false)} />}
      {image && <ImagePreview image={image} close={()=>setImage(undefined)} />}
      <div className="editor-paper" ref={shell} onMouseMove={e=>{if (!readOnly && !blockMenu && !drag.current && editor) {const b=hit(e.target);if (b) showGutter(editor.view,b.pos)}}}
        onDragOverCapture={e=>dropAt(e,false)} onDropCapture={e=>dropAt(e,true)}>
        {gutter && !readOnly && <div className="editor-gutter" style={{top:gutter.top}}>
          <button type="button" aria-label="在块后插入" title="在块后插入" onMouseDown={e=>e.preventDefault()} onClick={e=>{const r=e.currentTarget.getBoundingClientRect();setMenu({kind:'plus',anchor:gutter.id,query:'',selected:0,x:r.left,y:r.bottom});setBlockMenu(null)}}><Icon size={14} name="plus"/></button>
          <button type="button" draggable aria-label="块操作与拖动" title="点击操作，拖动排序" onDragStart={e=>{drag.current=gutter.id;e.dataTransfer.effectAllowed='move';e.dataTransfer.setData('application/x-manuscript-block',gutter.id);setBlockMenu(null);setMenu(null)}}
            onDragEnd={()=>{drag.current='';setLine(null)}} onMouseDown={e=>{if (!e.currentTarget.draggable)e.preventDefault()}} onClick={e=>{const r=e.currentTarget.getBoundingClientRect();setBlockMenu({id:gutter.id,x:r.left,y:r.bottom});setMenu(null)}}><Icon size={15} name="grip"/></button>
        </div>}
        {line!==null && <div className="editor-drop-line" style={{top:line}}/>}
        <div onMouseDownCapture={e=>{
          // Opening a reference must leave the primary editor's selection alone.
          if (e.altKey && e.target instanceof Element && e.target.closest('a[href]')) e.preventDefault()
        }} onClickCapture={e=>{
          // Single clicks must leave selection, drag and copy to ProseMirror.
          if (e.target instanceof HTMLImageElement && (readOnly || e.detail===2)) {
            e.preventDefault()
            setImage(e.target)
            return
          }
          if (!(e.target instanceof Element)) return
          const a=e.target.closest<HTMLAnchorElement>('a[href]')
          if (!a || !readOnly && !e.ctrlKey && !e.metaKey && !e.altKey) return
          const target = referenceTarget(a, props.pageId)
          if (!target) return
          const local = target.pageId === props.pageId && target.blockId
          if (!e.altKey && !local && (e.ctrlKey || e.metaKey || e.shiftKey)) return
          e.preventDefault()
          if (!e.altKey && local) jumpTo(local,true)
          else props.onReference(target,e.altKey)
        }}><EditorContent editor={editor}/></div>
      </div>
    </div>
    <Outline items={outline} active={active} folded={folded} numbered={props.numbered} readOnly={readOnly} open={props.mobileOutline} moving={moving} setMoving={setMoving}
      onClose={props.onCloseOutline} onJump={jump} onMove={move} onFold={fold}/>
    <input ref={uploader} type="file" hidden multiple disabled={readOnly} aria-label="选择上传文件" onChange={e=>acceptFiles(e.currentTarget)}/>
    {blockMenu && <div role="menu" className="editor-popup editor-block-menu" style={place(blockMenu.x,blockMenu.y,isHeadingMenu?230:168,194)} onKeyDown={e=>{if (e.key==='Escape')setBlockMenu(null)}}>
      <button role="menuitem" onClick={()=>blockAction('copy')}>创建块副本</button><button role="menuitem" onClick={()=>blockAction('link')}>复制块链接</button>
      <button role="menuitem" onClick={()=>blockAction('backlinks')}>查看此块的反向引用</button>
      {isHeadingMenu && <><button role="menuitem" onClick={()=>blockAction('fold')}>{folded.has(isHeadingMenu.id)?'展开章节':'折叠章节'}</button><button role="menuitem" onClick={()=>blockAction('move')}>移动整章…</button></>}
      <button role="menuitem" className="ws-danger" onClick={()=>blockAction('delete')}>删除此块</button>
    </div>}
    {menu && <div className="editor-popup editor-palette" style={place(menu.x,menu.y,Math.min(326,Math.max(1,items.length)*34+47),230)}>
      {menu.kind==='slash' ? <div className="editor-palette-query">{menu.query?'匹配「'+menu.query+'」':'插入内容块'}</div> :
        <input autoFocus aria-label="搜索内容块" placeholder="搜索内容块…" value={menu.query} onChange={e=>setMenu({...menu,query:e.target.value,selected:0})}
          onKeyDown={e=>{if (editor && actions.current.key(e.nativeEvent,editor.view)) e.preventDefault()}}/>}
      <div className="editor-options" role="listbox" aria-label="插入内容块">{items.map((id,i)=>{
        const {icon,label} = commands[id]
        return <button type="button" key={id} role="option" title={keyHint(id)} aria-selected={i===menu.selected} className={'editor-option'+(i===menu.selected?' selected':'')} onMouseDown={e=>e.preventDefault()} onClick={()=>choose(id)}>
          <b aria-hidden="true">{icon === 'T' || icon.startsWith('H') ? icon : <Icon name={icon} size={18}/>}</b>{label}
          {id === 'table' && size && size !== 'invalid' && ` · ${size.cols} 列 ${size.rows} 行`}
        </button>
      })}
        {!items.length && <span>{size === 'invalid' ? '列数和行数均为 1–10，例 2×3' : '没有匹配的内容块'}</span>}</div>
    </div>}
    {floating && !menu && link===null && !readOnly && <div className="editor-float" role="toolbar" aria-label="选区格式" style={place(floating.x,floating.y,39,floatingWidth)}>{formatTools(true)}</div>}
    {link && editor && !readOnly && <LinkDialog editor={editor} target={link} close={()=>setLink(null)}
      pageId={props.pageId} userId={props.userId} instanceId={props.instanceId} pages={props.pages} recent={props.recent}/>}
  </div>
}

export default memo(Editor)
