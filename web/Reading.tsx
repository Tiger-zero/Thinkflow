import { useMemo, useState } from 'react'
import { documentStats } from './document'
import type { Doc } from './model'

// View options never enter the document, draft journal or save queue.
export function useLocalFlag(key: string) {
  const [enabled, setEnabled] = useState(() => {
    try { return localStorage.getItem(key) === 'true' } catch { return false }
  })
  function toggle() {
    setEnabled(!enabled)
    try { localStorage.setItem(key, String(!enabled)) } catch { /* Use this tab's value. */ }
  }
  return [enabled, toggle] as const
}

export function DocumentStats({ doc }: { doc: Doc }) {
  const { characters, tasks, completed } = useMemo(() => documentStats(doc), [doc])
  return (
    <div className="ws-list">
      <div><span>非空白字符</span><strong>{characters.toLocaleString('zh-CN')}</strong></div>
      {tasks > 0 && <div><span>已完成任务</span><strong>{completed} / {tasks}</strong></div>}
      <p>统计当前正文，包含折叠章节和未保存的修改，不含页名。</p>
    </div>
  )
}

// Capture a visible block before changing the reading width. The returned
// adjustment must run after layout while the same document is still mounted.
export function captureReadingPosition() {
  const frame = document.querySelector('.ws-document')
  const article = frame?.querySelector('.tiptap')
  if (!frame || !article || frame.scrollTop < 32) return
  const paper = article.getBoundingClientRect(),
    viewport = frame.getBoundingClientRect()
  // The sampling point can fall in a paragraph margin. Probe nearby lines
  // without walking every block in a long document.
  for (const delta of [0, 16, -16, 40, -40]) {
    const point = document.elementFromPoint(paper.left + paper.width / 2, viewport.top + viewport.height / 3 + delta)
    const block = point?.closest('.tiptap [data-id]')
    if (block && article.contains(block)) {
      const top = block.getBoundingClientRect().top
      return () => {
        if (frame.contains(block)) frame.scrollTop += block.getBoundingClientRect().top - top
      }
    }
  }
}
