import { useCallback, useState } from 'react'
import { api } from '../http'
import { referenceHref } from '../links'
import { referenceError, type ReferenceTarget } from './target'
import { useRequest } from '../useRequest'

type Source = ReferenceTarget & { title: string; text: string; blockId: string; targetBlockId: string | null }
type Result = { items: Source[]; ready: boolean; hasMore: boolean }
type Props = {
  target: ReferenceTarget
  onOpen: (target: ReferenceTarget) => void
  onPreview?: (target: ReferenceTarget) => void
}
const limit = 20

export default function Backlinks({target, onOpen, onPreview}: Props) {
  const [offset, setOffset] = useState(0)
  const [blockId, setBlockId] = useState(target.blockId)
  const {pageId} = target
  function filter(block?: string) {
    setOffset(0)
    setBlockId(block)
  }
  const load = useCallback((signal: AbortSignal) => {
    const params = new URLSearchParams({limit: String(limit), offset: String(offset)})
    if (blockId) params.set('blockId', blockId)
    return api<Result>('pages/' + pageId + '/backlinks?' + params, 'GET', undefined, signal)
  }, [pageId, blockId, offset])
  const {data, error, refresh} = useRequest(load, referenceError)

  return <div className="ref-links">
    <div className="ref-line">
      <strong>{blockId ? '引用此块' : '引用本页或页内块'}</strong>
      {blockId && <button onClick={() => filter()}>查看全页引用</button>}
      <button aria-label="刷新反向引用" onClick={() => offset ? setOffset(0) : refresh()}>刷新</button>
    </div>
    <p className="ref-caption">仅列出其他页面已保存的相对内链，不含旧绝对地址。</p>
    {error ? <p role="alert">{error}</p> : !data ? <p role="status">正在查找引用…</p> :
      !data.ready ? <p role="status">索引准备中，请稍后刷新。</p> : <>
        {!data.items.length && <p role="status">{offset ? '已到末页。' : '暂无引用。'}</p>}
        {data.items.map(source => {
          const {pageId, blockId: sourceBlock, targetBlockId} = source
          const origin = {pageId, blockId: sourceBlock}
          return <article key={[pageId, sourceBlock, targetBlockId].join('/')}>
            <div className="ref-line"><strong>{source.title}</strong>
              <small>{targetBlockId ? '块引用' : '页面引用'}</small></div>
            <p>{source.text}</p>
            <div className="ref-line">
              <a href={referenceHref(target.pageId, pageId, sourceBlock)} onClick={event => {
                if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
                event.preventDefault()
                onOpen(origin)
              }}>回到原文</a>
              {onPreview && <button onClick={() => onPreview(origin)}>并排查看</button>}
              {!blockId && targetBlockId && <button onClick={() => filter(targetBlockId)}>仅看此块</button>}
            </div>
          </article>
        })}
        {(offset > 0 || data.hasMore) && <nav className="ref-line" aria-label="反向引用分页">
          <button disabled={!offset} onClick={() => setOffset(offset - limit)}>上一页</button>
          <span>第 {offset / limit + 1} 页</span>
          <button disabled={!data.hasMore} onClick={() => setOffset(offset + limit)}>下一页</button>
        </nav>}
      </>}
  </div>
}
