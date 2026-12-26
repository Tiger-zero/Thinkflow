import { api, copyDoc, uuid, type CreateReceipt, type Doc, type OnlineUser, type Snapshot, type TemplateCopyRequest, type User } from './data'
import { isCurrentWorkspace } from './pageCache'

// Freeze the transport and payload together. A rollout between attempts must
// never turn an uncertain creation into a write via a different endpoint.
export type TemplateAttempt = {
  ownerId: string
  instanceId: string
  sourceId: string
  createdId?: string
} & (
  | { path: 'pages/from-template'; body: TemplateCopyRequest }
  | { path: 'pages'; body: { title: string; parentId: string | null; key: string; doc: Doc } }
)

export type TemplateSelection = {
  title: string
  form: FormData
  attempt?: TemplateAttempt
  remember: (attempt: TemplateAttempt) => void
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
}

const unverified = () => new Error('无法确认原账号和站点。请返回原工作区，在目录中核实创建结果。')

async function prepare(current: OnlineUser, sourceId: string, title: string, parentId: string | null): Promise<TemplateAttempt> {
  if (!isId(sourceId)) throw new Error('请选择来源页面')
  const { id: ownerId, instanceId } = current
  const key = uuid()
  if (current.capabilities?.templateCopyV1 === true) {
    if (!isId(instanceId)) throw unverified()
    return { ownerId, instanceId, sourceId, path: 'pages/from-template',
      body: { sourceId, title, parentId, instanceId, key } }
  }
  const source = await api<Snapshot>('pages/' + sourceId)
  if (source.id !== sourceId || source.deletedAt || !isId(source.instanceId) ||
      (instanceId !== undefined && instanceId !== source.instanceId)) throw unverified()
  return { ownerId, instanceId: source.instanceId, sourceId, path: 'pages',
    body: { title, parentId, key, doc: copyDoc(source.doc, sourceId) } }
}

export async function submitTemplate(user: User, parentId: string | null, selection: TemplateSelection) {
  const { attempt: prior, remember, form, title } = selection
  // Neither a cached identity nor the capability observed at login is sufficient.
  const current = await api<OnlineUser>('me').catch(() => undefined)
  if (!current?.id || current.id !== user.id ||
      (user.instanceId !== undefined && current.instanceId !== user.instanceId)) throw unverified()
  const attempt = prior ?? await prepare(current, String(form.get('sourcePage') || ''), title, parentId)
  const { ownerId, instanceId, createdId, path, body } = attempt
  if (ownerId !== current.id || body.parentId !== parentId) throw unverified()
  if (prior && path === 'pages' && current.instanceId === undefined) {
    // Old servers expose their instance only on snapshots. Never rebuild the copy.
    const id = createdId || attempt.sourceId
    const page = await api<Snapshot>('pages/' + id).catch(() => undefined)
    if (page?.id !== id || page.instanceId !== instanceId) throw unverified()
  } else if ((path === 'pages/from-template' || current.instanceId !== undefined) &&
             current.instanceId !== instanceId) throw unverified()

  // Legacy sessions learn their instance from the first complete page, even
  // when the User supplied at login still contains only the account.
  if (!isCurrentWorkspace(ownerId, instanceId)) throw unverified()
  if (createdId) return createdId
  if (!prior) remember(attempt)
  const receipt = await api<CreateReceipt>(path, 'POST', body, undefined,
    { 'X-Thinkflow-Workspace': ownerId + '/' + instanceId })
  if (!isId(receipt?.id) || receipt.instanceId !== instanceId ||
      !Number.isSafeInteger(receipt.version) || receipt.version < 1)
    throw new Error('无法确认创建结果，请重试原请求或在目录中核实。')
  remember({ ...attempt, createdId: receipt.id })
  return receipt.id
}

export function canDismissTemplate(attempt?: TemplateAttempt) {
  return !attempt || !!attempt.createdId ||
    window.confirm('创建结果尚未确认。关闭后无法重试原请求，请先在目录中核实是否已创建，再修改参数。确定关闭？')
}
