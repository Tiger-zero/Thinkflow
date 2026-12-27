import { useCallback, useState, type MouseEvent } from 'react'
import { pagePath } from '../links'
import VersionPreview from '../VersionPreview'
import { loadReference, referenceError, referenceTarget, unavailableTarget, type ReferenceTarget } from './target'
import { useRequest } from '../useRequest'

type Props = {
  userId: string
  instanceId?: string
  target: ReferenceTarget
  visible: boolean
  onOpen: (target: ReferenceTarget) => void
  onPreview: (target: ReferenceTarget) => void
}

// Read only the committed snapshot. In particular, never enter the main
// workspace's navigation, upload restoration, or draft ownership paths.
export default function ReferencePreview({userId, instanceId, target, visible, onOpen, onPreview}: Props) {
  const {pageId, blockId} = target
  const [missing, setMissing] = useState(false)
  const load = useCallback((signal: AbortSignal) => loadReference(userId, instanceId, pageId, visible, signal),
    [userId, instanceId, pageId, visible])
  const {data, error, refresh} = useRequest(load, referenceError)
  const locate = useCallback((body: HTMLElement) => {
    const frame = body.closest<HTMLElement>('.ws-preview')
    if (!frame) return
    const block = blockId ? body.querySelector<HTMLElement>('[data-id="' + CSS.escape(blockId) + '" i]') : body
    setMissing(!block)
    if (!block) return
    // scrollIntoView also scrolls outer containers and can move the main editor.
    frame.scrollTop = blockId ? frame.scrollTop + block.getBoundingClientRect().top - frame.getBoundingClientRect().top - 12 : 0
  }, [target])

  function follow(event: MouseEvent) {
    if (event.button !== 0 && event.button !== 1) return
    const anchor = event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[href]')
    if (!anchor || anchor.hasAttribute('download')) return
    const destination = referenceTarget(anchor, pageId)
    // A bare fragment belongs to this reference page even in a new tab.
    event.preventDefault()
    if (destination) {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1)
        window.open(pagePath(destination.pageId, destination.blockId), '_blank', 'noopener,noreferrer')
      else onPreview(destination)
    } else if (/^(https?:|mailto:)/i.test(anchor.href)) {
      window.open(anchor.href, '_blank', 'noopener,noreferrer')
    }
  }

  if (error) return <div role="alert">{error} <button onClick={refresh}>重试</button></div>
  if (!data) return <p role="status">正在读取参考页…</p>
  const {page, fromCache} = data
  return <>
    <header>
      <h3>{page.title}</h3>
      <div className="ref-line">
        <span>只读 · v{page.version}{fromCache && ' · 离线副本'}</span>
        <button onClick={refresh}>刷新参考页</button>
        <button onClick={() => onOpen(target)}>打开原文</button>
      </div>
      {missing && <p role="alert">{unavailableTarget}</p>}
    </header>
    <div className="ref-body" onClickCapture={follow} onAuxClickCapture={follow}>
      <VersionPreview key={page.id + '/' + page.version} doc={page.doc} label="参考页正文" readOnly onReady={locate} />
    </div>
  </>
}
