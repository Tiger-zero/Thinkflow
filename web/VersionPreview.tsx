import { EditorContent, useEditor } from '@tiptap/react'
import { useLayoutEffect, useState } from 'react'
import { manuscriptExtensions } from './editor/schema'
import type { Doc } from './data'

type Props = {
  doc: Doc
  label?: string
  reference?: { block?: string }
  onMerge?: (doc: Doc) => void
  onView?: (root: HTMLElement) => void
}

export default function VersionPreview({ doc, label, onMerge, reference, onView }: Props) {
  const [changed, setChanged] = useState(false)
  const editor = useEditor({
    immediatelyRender: false,
    content: doc,
    extensions: manuscriptExtensions,
    editable: !!onMerge,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { 'aria-label': label ?? (onMerge ? '编辑合并稿' : reference ? '参考页正文' : '版本正文'), lang: 'zh-CN' },
    },
    onUpdate: () => setChanged(true),
  })
  useLayoutEffect(() => {
    if (editor) onView?.(editor.view.dom)
  }, [editor,onView])
  const [missing, setMissing] = useState(false)
  useLayoutEffect(() => {
    if (!editor || !reference?.block) return
    const target = editor.view.dom.querySelector<HTMLElement>('[data-id="' + CSS.escape(reference.block) + '" i]')
    setMissing(!target)
    if (!target) return
    target.classList.add('ws-reference-target')
    const pane = target.closest<HTMLElement>('.ws-reference-body')
    if (pane) {
      const rect = target.getBoundingClientRect()
      pane.scrollTop += rect.top - pane.getBoundingClientRect().top - Math.max(0,(pane.clientHeight-rect.height)/2)
    }
    return () => {target.classList.remove('ws-reference-target')}
  }, [editor, reference])
  return (
    <>
      {missing && <p role="status">来源段落已移除。</p>}
      <EditorContent className="ws-preview" editor={editor} />
      {onMerge && (
        <button
          className="ws-primary"
          disabled={!editor || !changed}
          onClick={() => editor && onMerge(editor.getJSON() as Doc)}
        >
          采用合并稿并保存
        </button>
      )}
    </>
  )
}
