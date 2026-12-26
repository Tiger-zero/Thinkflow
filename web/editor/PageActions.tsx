import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/react'
import type { Node } from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'
import { uuid, type Doc, type Page } from '../data'
import Dialog from '../Dialog'
import { canDismissTemplate, type TemplateAttempt, type TemplateSelection } from '../templateRequest'
import { TemplatePicker, templateDoc } from '../Templates'
import { commitBlock } from './blockActions'

export type CreateChild = (child: TemplateSelection | { title: string; doc?: Doc; key: string }) => Promise<string>
export type PageAction = {doc: Node, from:number, to:number} & (
  {kind:'reference', query:string} | {kind:'child', afterBlock?:boolean}
)

function ancestors(page:Page, pages:Map<string,Page>) {
  const result:Page[] = []
  const seen=new Set([page.id])
  let id=page.parentId
  while (id && !seen.has(id)) {
    seen.add(id)
    const parent=pages.get(id)
    if (!parent || parent.deletedAt) break
    result.unshift(parent)
    id=parent.parentId
  }
  return result
}

// Retain an immutable range across the dialog. Even a remote insertion into
// another block invalidates offsets. Never attach a link to an arbitrary range.
export function PageActions({editor, request, pages, parent, create, close, placed, recoverChild}: {
  editor: Editor, request:PageAction, pages:Map<string,Page>, parent:string,
  recoverChild: (attempt: TemplateAttempt) => void,
  create?:CreateChild, close:()=>void, placed:(id:string, title:string, inserted:boolean)=>void,
}) {
  const reference=request.kind==='reference'
  const [text,setText]=useState(reference ? request.query : '')
  const [active,setActive]=useState(0)
  const [saving,setSaving]=useState(false)
  const [error,setError]=useState('')
  const last=useRef<{signature:string,key:string,doc?:Doc} | undefined>(undefined)
  const [attempt, setAttempt] = useState<TemplateAttempt>()
  const submitting=useRef(false)
  // Switching collaboration modes replaces the editor, including this dialog.
  // Transfer any outstanding request to the workspace once the POST settles.
  const pending = useRef<TemplateAttempt | undefined>(undefined)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (!submitting.current && pending.current) recoverChild(pending.current)
    }
  }, [recoverChild])
  const hit=useRef<HTMLButtonElement>(null)
  const available=[...pages.values()].filter(p=>!p.deletedAt)
  const results=reference ? available.filter(p=>p.title.toLowerCase().includes(text.trim().toLowerCase())).slice(0,50) : []
  const existing=reference ? [] : available.filter(p=>p.parentId===parent && p.title===text.trim())
  useEffect(()=>{ hit.current?.scrollIntoView({block:'nearest'}) },[active,text])

  function insert(id:string,title:string) {
    const {doc,from,to}=request
    if (editor.isDestroyed) return
    if (!editor.isEditable || editor.state.doc!==doc) {
      if (reference) return setError('正文已更新，请重新选择要引用的文字。')
      placed(id,title,false)
      close()
      return
    }
    const {tr,schema}=editor.state
    const link=schema.mark('link',{href:'/p/'+id})
    if (reference) {
      tr.removeMark(from,to,schema.marks.link).addMark(from,to,link)
    } else {
      const label=schema.text(title,[link])
      if (request.afterBlock) tr.insert(from,schema.node('paragraph',{id:uuid()},label))
      else tr.replaceWith(from,to,label)
      const end=from+label.nodeSize+(request.afterBlock ? 1 : 0)
      tr.setSelection(TextSelection.create(tr.doc,end)).setStoredMarks([])
    }
    commitBlock(editor.view,tr.setMeta('preventAutolink',true))
    if (!reference) placed(id,title,true)
    close()
  }

  if (reference) return <Dialog title="引用页面" close={close}>
    <label>查找页面
      <input autoFocus type="search" placeholder="输入页名，回车引用" value={text}
        aria-controls="page-action-list" aria-activedescendant={results[active] ? 'page-action-'+active : undefined}
        onFocus={e=>e.currentTarget.select()}
        onChange={e=>{setText(e.target.value);setActive(0)}}
        onKeyDown={e=>{
          if (!results.length || e.nativeEvent.isComposing || e.keyCode===229) return
          if (e.key==='ArrowDown' || e.key==='ArrowUp') {
            e.preventDefault()
            setActive((active+(e.key==='ArrowDown'?1:-1)+results.length)%results.length)
          } else if (e.key==='Enter' && results[active]) {
            e.preventDefault()
            insert(results[active].id,results[active].title)
          }
        }}/>
    </label>
    <p className="ws-template-note">仅添加链接，保留原文和样式。</p>
    <div id="page-action-list" className="ws-list">
      {!results.length && <p>未找到页面，试试更短的关键词。</p>}
      {results.map((p,i)=><button key={p.id} ref={i===active?hit:null} aria-pressed={i===active}
        id={'page-action-'+i} onClick={()=>insert(p.id,p.title)}>{p.title}
        <small>{ancestors(p,pages).map(a=>a.title).join(' / ') || '根目录'}</small>
      </button>)}
    </div>
    {error && <p role="alert">{error}</p>}
  </Dialog>
  async function submit(form: FormData) {
    const title=text.trim()
    if (!create || submitting.current || !title) return
    submitting.current=true
    setSaving(true)
    setError('')
    try {
      if (attempt || form.get('template') === 'page') {
        const id = await create({ title, form, attempt, remember: next => {
          if (!mounted.current && !next.createdId) throw new Error('父页已更换，未发出创建请求。')
          pending.current = next
          setAttempt(next)
        } })
        if (!mounted.current) return
        pending.current = undefined
        insert(id, title)
        return
      }
      const signature=JSON.stringify([title,form.get('template')])
      if (last.current?.signature!==signature)
        last.current={signature,key:uuid(),doc:templateDoc(form)}
      const id=await create({title,doc:last.current.doc,key:last.current.key})
      insert(id,title)
    } catch (e) {
      setError(e instanceof Error ? e.message : '暂时无法创建子页，请重试。')
    } finally {
      submitting.current=false
      if (!mounted.current && pending.current) recoverChild(pending.current)
      setSaving(false)
    }
  }
  const dismiss = () => {
    if (submitting.current || !canDismissTemplate(attempt)) return
    pending.current = undefined
    close()
  }
  const locked = !create || saving || !!attempt
  return <Dialog title="新建子页并插入链接" close={dismiss}>
    <form onSubmit={e=>{e.preventDefault();void submit(new FormData(e.currentTarget))}}>
      <label>子页面名称
        <input autoFocus required maxLength={300} value={text} onChange={e=>setText(e.target.value)} disabled={locked}/>
      </label>
      {existing.map(p=><button key={p.id} type="button" disabled={locked} onClick={()=>insert(p.id,p.title)}>
        使用已有同名子页「{p.title}」
      </button>)}
      <TemplatePicker disabled={locked} pages={available} ancestors={p=>ancestors(p,pages)}/>
      <p className="ws-template-note">{create ? '创建后继续编辑当前页面。撤销链接不会删除子页。' : '当前为只读模式，恢复编辑后可继续创建。'}</p>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" disabled={saving} onClick={dismiss}>取消</button>
        <button className="ws-primary" disabled={!create || saving || !text.trim()}>{saving?'正在创建…':'创建并插入'}</button>
      </footer>
    </form>
  </Dialog>
}
