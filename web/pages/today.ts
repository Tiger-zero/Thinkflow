import { api, read, scopeHeaders, store, type CreateReceipt, type Doc, type Page, type SiteScope, type Snapshot } from '../data'
import { receiptId } from './creation'

export type PageSettings = SiteScope & { date: string; timeZone: string }
const settingsKey = ({ userId, instanceId }: SiteScope) => userId + '/page-settings/' + instanceId

export async function accountDate(scope: SiteScope, timeZone?: string) {
  const current = timeZone
    ? await api<PageSettings>('timezone', 'PUT', {timeZone}, undefined, scopeHeaders(scope))
    : await api<PageSettings>('page-settings')
  if (current.userId !== scope.userId || !scope.instanceId || current.instanceId !== scope.instanceId)
    throw new Error('账号或站点已改变，请重新登录。')
  await store([[settingsKey(scope),current]]).catch(() => {})
  return current
}
export function cachedSettings(scope: SiteScope) {
  return read<PageSettings>(settingsKey(scope))
}

// The unique account/date index is the receipt. Reopening a day does not
// grow the action journal or require an additional client-generated key.
export async function dailyPage(settings: PageSettings, doc: Doc) {
  const {date, timeZone} = settings
  const receipt = await api<CreateReceipt>('pages/today', 'POST', {date,timeZone,doc}, undefined, scopeHeaders(settings))
  return receiptId(receipt, settings)
}
export function localDate(timeZone: string, now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {timeZone, year:'numeric', month:'2-digit', day:'2-digit'}).format(now)
}
export const offlineUnavailable = '今日速记需要联网创建，本机没有当日可用的离线副本。'
export function offlineToday(settings: PageSettings, pages: Page[], cached?: Snapshot, now = new Date()) {
  const date = localDate(settings.timeZone, now)
  const page = pages.find(item => item.dailyDate === date)
  if (page?.deletedAt) throw new Error('今日速记已在回收站，请先恢复')
  if (!page || !cached || cached.deletedAt || cached.dailyDate !== date ||
      cached.id !== page.id || cached.instanceId !== settings.instanceId)
    throw new Error(offlineUnavailable)
  return page.id
}
