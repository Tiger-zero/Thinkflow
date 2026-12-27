import { EditorContent, useEditor } from '@tiptap/react'
import { useLayoutEffect, useState } from 'react'
import { manuscriptExtensions } from './editor/schema'
import type { Doc } from './data'

export default function VersionPreview({ doc, onMerge, readOnly, label, onReady }: {
  doc: Doc; onMerge?: (doc: Doc) => void; readOnly?: boolean
  label?: string; onReady?: (body: HTMLElement) => void
}) {
  const editable = !!onMerge && !readOnly
  const [changed, setChanged] = useState(false)
  const editor = useEditor({
    immediatelyRender: false,
    content: doc,
    extensions: manuscriptExtensions,
    editable,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { 'aria-label': label ?? (onMerge ? '编辑合并稿' : '版本正文'), lang: 'zh-CN' },
    },
    onUpdate: () => setChanged(true),
  })
  // Keep the same editor (and unsaved merge text) across viewport changes.
  useLayoutEffect(() => { editor?.setEditable(editable, false) }, [editor, editable])
  useLayoutEffect(() => {
    if (editor && !editor.isDestroyed) onReady?.(editor.view.dom)
  }, [editor, onReady])
  return (
    <>
      <EditorContent className="ws-preview" editor={editor} />
      {onMerge && (
        <button
          className="ws-primary"
          disabled={!editable || !editor || !changed}
          onClick={() => editor && onMerge(editor.getJSON() as Doc)}
        >
          采用合并稿并保存
        </button>
      )}
    </>
  )
}
