import { Tool } from '../Controls'
import Dialog from '../Dialog'
import type { ReferenceTarget } from './target'
import Backlinks from './Backlinks'
import ReferencePreview from './ReferencePreview'
import './panel.css'

export type PanelState = { kind: 'backlinks' | 'preview'; target: ReferenceTarget }
type Props = {
  panel: PanelState
  userId: string
  instanceId?: string
  visible: boolean
  mobile: boolean
  close: () => void
  onOpen: (target: ReferenceTarget) => void
  onPreview: (target: ReferenceTarget) => void
}

export default function Panel({panel, userId, instanceId, visible, mobile, close, onOpen, onPreview}: Props) {
  const {target, kind} = panel
  const preview = kind === 'preview'
  const title = preview ? '并排参考' : '反向引用'
  const content = preview
    ? <ReferencePreview key={target.pageId} {...{target, userId, instanceId, visible, onOpen, onPreview}} />
    : <Backlinks key={target.pageId + '/' + target.blockId} target={target} onOpen={onOpen}
        onPreview={mobile ? undefined : onPreview} />
  if (mobile) return preview ? null : <Dialog title={title} close={close}>{content}</Dialog>
  return <aside className="ref-panel" aria-label={title}>
    <div className="ref-line ref-heading">
      <h2>{title}</h2>
      <Tool name="close" label={preview ? '关闭参考页' : '关闭反向引用'} click={close} />
    </div>
    {content}
  </aside>
}
