import { useState } from 'react'
import type { ParagraphChange } from './editor/paragraphHistory'
import VersionPreview from './VersionPreview'

type Props = {
  version: number
  changes: ParagraphChange[]
  disabled: boolean
  pending: boolean
  onBack: () => void
  onConfirm: (change: ParagraphChange) => void
}

export default function ParagraphCompare({ version, changes, disabled, pending, onBack, onConfirm }: Props) {
  const [selected, setSelected] = useState(changes[0])
  return <>
    {selected ? <>
      <label>选择段落
        <select autoFocus value={selected.current.attrs.id} disabled={pending} onChange={event => {
          setSelected(changes[event.target.selectedIndex])
        }}>
          {changes.map(({current, index}) => (
            <option key={current.attrs.id} value={current.attrs.id}>
              第 {index + 1} 块 · {current.textBetween(0, Math.min(48, current.content.size), '', ' ') || '空段落'}
            </option>
          ))}
        </select>
      </label>
      <div className="ws-compare" key={selected.current.attrs.id}>
        <div>
          <h3>当前段落</h3>
          <VersionPreview label="当前段落" doc={{type:'doc',content:[selected.current.toJSON()]}} />
        </div>
        <div>
          <h3>v{version} 中的段落</h3>
          <VersionPreview label="历史段落" doc={{type:'doc',content:[selected.previous.toJSON()]}} />
        </div>
      </div>
      <p>仅替换这一段的文字和格式。取回后自动保存，可撤销。</p>
    </> : <p role="status">没有可取回的段落。只对照两个版本中都存在、内容有变化的顶层普通段落。</p>}
    <footer>
      <button disabled={pending} onClick={onBack}>返回版本预览</button>
      {selected && <button className="ws-primary" disabled={disabled} onClick={() => onConfirm(selected)}>
        {pending ? '正在核对历史版本…' : '确认取回此段'}
      </button>}
    </footer>
  </>
}
