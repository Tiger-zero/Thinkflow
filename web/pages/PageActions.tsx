import { useMemo } from 'react'
import { Icon } from '../icons'
import type { Page } from '../data'
import type { Creation } from './creation'

export function SourceActions({page, busy, copy, toggle}: {
  page: Page; busy: boolean; copy: () => void; toggle: () => void
}) {
  return <>
    <button disabled={busy} onClick={copy}><Icon name="copy" />创建页面副本</button>
    <button disabled={busy} onClick={toggle}><Icon name="file" />{page.isTemplate ? '取消个人模板' : '设为个人模板'}</button>
  </>
}

export function TimeZone({zone, disabled, change}: {
  zone?: string; disabled: boolean; change: (zone: string) => void
}) {
  const zones = useMemo(() => Array.from(new Set([
    'Asia/Shanghai', Intl.DateTimeFormat().resolvedOptions().timeZone, 'UTC',
    ...(Intl.supportedValuesOf?.('timeZone') ?? []), ...(zone ? [zone] : []),
  ])), [zone])
  return <div className="ws-zone">
    <span>今日速记时区</span>
    <select aria-label="今日速记时区" disabled={disabled || !zone} value={zone ?? ''}
      onChange={e => change(e.currentTarget.value)}>
      {!zone && <option value="">联网后设置</option>}
      {zones.map(value => <option key={value} value={value}>{value}</option>)}
    </select>
  </div>
}

export function CreationNotice({item, disabled, retry, dismiss}: {
  item: Creation; disabled: boolean; retry: () => void; dismiss: () => void
}) {
  return <div className="ws-notice" role="status">
    <span>「{item.body.title}」建页结果待确认</span>
    <button disabled={disabled} onClick={retry}>重试原请求</button>
    <button disabled={disabled} title="仅从本机清除重试记录，不删除已创建的页面" onClick={dismiss}>忽略此记录</button>
  </div>
}
