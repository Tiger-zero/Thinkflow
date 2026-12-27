import { api, HttpError } from '../http'
import { zipPrefix } from '../assets'
import { copyDoc } from '../document'
import { isId } from '../links'
import type { Doc, Page, SiteScope, Snapshot } from '../model'
import { store, type StorageEntry } from '../storage'
import { uuid } from '../uuid.js'

export type PageSettings = SiteScope & { timeZone: string; date: string }
export type PageInput = {
  title: string
  parentId?: string | null
  doc?: Doc
  source?: Snapshot
  fromTemplate?: boolean
  linkChild?: boolean
  zipKey?: string
}
export type InsertChild = (id: string, title: string) => boolean

export function requestPrefix(site: SiteScope) {
  return site.userId + '/page-create/' + site.instanceId + '/'
}
function identity(site: SiteScope, key = uuid()) {
  return { key, baseInstanceId: site.instanceId, baseUserId: site.userId }
}

// Materialize the copy once. Retrying must reuse even the newly generated
// block IDs, not just the key. Do not persist the old source alongside it.
export function pageRequest(site: SiteScope, input: PageInput) {
  const {source, fromTemplate, parentId, linkChild} = input
  const title = input.title.trim()
  if (!title) throw Error('请输入页面名称')
  if ((fromTemplate && !source?.isTemplate) || source?.deletedAt || (source && source.instanceId !== site.instanceId))
    throw Error('来源页面已失效，请重新选择。')
  const body = {
    ...identity(site), title, parentId: parentId || null,
    ...(source ? {
      sourcePageId: source.id, sourceVersion: source.version, fromTemplate: !!fromTemplate,
      doc: copyDoc(source.doc, {pageId: source.id, origin: globalThis.location?.origin}),
    } : input.doc ? {doc: input.doc} : {}),
  }
  return {endpoint: 'pages' as const, title, body, linkChild, zipKey: input.zipKey}
}

export function dailyRequest(settings: PageSettings) {
  const {date, timeZone} = settings
  // A daily page has a natural key. Reopening it should not grow the
  // receipt table on every visit. The server still handles distinct keys.
  const key = 'today/' + date + '/' + timeZone
  return {endpoint: 'today' as const, title: date, body: {...identity(settings, key), date, timeZone}}
}
export type Creation = ReturnType<typeof pageRequest> | ReturnType<typeof dailyRequest>
export function requestKey({body}: Creation) {
  return requestPrefix({userId: body.baseUserId, instanceId: body.baseInstanceId}) + body.key
}

export class Unconfirmed extends Error {
  constructor() { super('尚未确认建页结果。请重试原请求，避免重复创建。') }
}

export async function sendCreation(request: Creation, write = store, replay = false) {
  const key = requestKey(request)
  try { await write([[key, request]]) }
  catch { throw Error('无法暂存建页请求，请检查本机存储空间。尚未发送。') }

  let receipt: {id: string; instanceId: string}
  try {
    receipt = await api(request.endpoint, 'POST', request.body)
    if (!isId(receipt?.id) || receipt.instanceId !== request.body.baseInstanceId) throw new Unconfirmed()
  } catch (err) {
    // Network errors, incomplete JSON and server failures can follow a commit.
    if (!(err instanceof HttpError) || err.status >= 500 || err.status === 408) throw new Unconfirmed()
    // A rejected retry says nothing about the original commit, e.g. when
    // the user signed out after the acknowledgement was lost.
    if (!replay) await write([[key, undefined]])
    throw err
  }
  const cleanup: StorageEntry[] = [[key, undefined]]
  const {baseUserId: userId, baseInstanceId: instanceId} = request.body
  if (request.endpoint === 'pages' && request.zipKey?.startsWith(zipPrefix({userId, instanceId})))
    cleanup.push([request.zipKey, undefined])
  try { await write(cleanup) } catch { throw new Unconfirmed() }
  return receipt.id
}

// Online the server supplies the account's date. Only the offline lookup
// needs the browser clock, including when a tab stays open across midnight.
export function localDate(timeZone: string, now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {timeZone, year:'numeric', month:'2-digit', day:'2-digit'}).format(now)
}

export function offlineToday(settings: PageSettings, pages: Page[], cached?: Snapshot, now = new Date()) {
  const date = localDate(settings.timeZone, now)
  const page = pages.find(item => item.dailyDate === date)
  if (page?.deletedAt) throw Error('今日速记在回收站中，请先恢复页面。')
  if (!page || !cached || cached.deletedAt || cached.dailyDate !== date ||
      cached.id !== page.id || cached.instanceId !== settings.instanceId)
    throw Error('本机没有今日速记的离线副本，请联网后打开或创建。')
  return page.id
}
