import { api, HttpError, scopeHeaders, store, uuid, type CreateReceipt, type Doc, type SiteScope, type TemplateCopyRequest } from '../data'
import { zipPrefix } from '../assets'
import { isId } from '../links'

export type SourcePreview = { id: string; version: number; revision: string; personal: boolean }
type PageInput = { title: string; parentId: string | null; doc?: Doc; preview?: SourcePreview }

// Freeze the endpoint as well as the generated block IDs. A feature rollout
// must never move an uncertain copy to another endpoint during a retry.
export type Creation = SiteScope & {
  sourceId?: string
  createdId?: string
  zipKey?: string
} & (
  | { path: 'pages/from-template'; body: TemplateCopyRequest & { preview?: SourcePreview } }
  | { path: 'pages'; body: PageInput & { key: string } }
  | { path: 'today'; body: PageInput & { key: string; date: string; timeZone: string } }
)

type LegacyRequest = {
  endpoint: 'pages' | 'today'
  body: PageInput & { key: string; baseUserId: string; baseInstanceId: string; date?: string; timeZone?: string }
  zipKey?: string
}

// The pre-merge S3 client used this same IndexedDB prefix. Preserve the old
// payload and key, including source metadata used for receipt verification.
export function storedCreation(scope: SiteScope, item: Creation | LegacyRequest): Creation | undefined {
  if (!item?.body || typeof item.body.key !== 'string') return
  if ('endpoint' in item) {
    const {userId, instanceId} = scope
    const {body, zipKey} = item
    if (body?.baseUserId !== scope.userId || body.baseInstanceId !== scope.instanceId) return
    if (item.endpoint === 'pages' && isId(body.key)) return { userId, instanceId, path:'pages', body, zipKey }
    const {date, timeZone} = body
    if (item.endpoint === 'today' && date && timeZone && body.key === 'today/' + date + '/' + timeZone)
      return { userId, instanceId, path:'today', body:{...body, title:date, parentId:null, date,timeZone} }
    return
  }
  if (item.userId === scope.userId && item.instanceId === scope.instanceId) return item
}

export function copyTitle(title: string, suffix = '（副本）') {
  return Array.from(title).slice(0, 300 - Array.from(suffix).length).join('') + suffix
}

export function pageRequest(scope: SiteScope, input: PageInput, zipKey?: string): Creation {
  const title = input.title.trim()
  if (!title) throw new Error('请输入页面名称')
  return { userId: scope.userId, instanceId: scope.instanceId, path: 'pages',
    body: { ...input, title, key: uuid() }, zipKey }
}
export const requestPrefix = (s: SiteScope) => s.userId + '/page-create/' + s.instanceId + '/'
export const requestKey = (item: Creation) => requestPrefix(item) + item.body.key

export class Unconfirmed extends Error {
  constructor() { super('尚未确认建页结果，请重试原请求，避免重复创建。') }
}

export function receiptId(receipt: CreateReceipt, scope: SiteScope) {
  if (!isId(receipt?.id) || receipt.instanceId !== scope.instanceId ||
      !Number.isSafeInteger(receipt.version) || receipt.version < 1) throw new Unconfirmed()
  return receipt.id
}

export async function sendCreation(item: Creation, write = store, replay = false) {
  const key = requestKey(item)
  const valid = item.path === 'today'
    ? item.body.key === 'today/' + item.body.date + '/' + item.body.timeZone
    : isId(item.body.key) && (item.path === 'pages' || item.path === 'pages/from-template')
  if (!valid)
    throw new Error('建页请求格式无效，请在目录中核实结果。')
  try { await write([[key, item]]) }
  catch { throw new Error('无法暂存建页请求，请检查本机存储空间。尚未发送。') }

  let id: string
  try {
    const receipt = await api<CreateReceipt>(item.path, 'POST', item.body, undefined, scopeHeaders(item))
    id = receiptId(receipt, item)
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500 || error.status === 408) throw new Unconfirmed()
    // A rejected retry says nothing about the original commit.
    if (!replay) await write([[key, undefined]])
    throw error
  }
  const cleanup: Parameters<typeof store>[0] = [[key, undefined]]
  if (item.zipKey?.startsWith(zipPrefix(item))) cleanup.push([item.zipKey, undefined])
  try { await write(cleanup) } catch { throw new Unconfirmed() }
  return id
}
