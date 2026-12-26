import { api, type Doc, type Snapshot, type User } from './data'

export type TemplateAttempt = {
  key: string
  ownerId: string
  instanceId: string
  title: string
  parentId: string | null
  sourceId: string
  doc: Doc
  createdId?: string
}

type Identity = User & { instanceId?: string }
function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
}

export async function submitTemplate(attempt: TemplateAttempt, user: Identity, retry: boolean) {
  const { ownerId, instanceId, title, parentId, doc, key, createdId } = attempt
  const current = await api<Identity>('me').catch(() => undefined)
  const unknown = new Error('无法确认原账号和站点。请返回原工作区，在目录中核实创建结果。')
  if (!current?.id || current.id !== ownerId || user.id !== ownerId || !isId(instanceId) ||
      (user.instanceId !== undefined && user.instanceId !== instanceId)) throw unknown

  if (current.instanceId === undefined && user.instanceId === undefined) {
    // Older servers expose the instance only on snapshots. Never rebuild the copy on retry.
    if (retry) {
      const id = createdId || attempt.sourceId
      const page = await api<Snapshot>('pages/' + encodeURIComponent(id)).catch(() => undefined)
      if (page?.id !== id || page.instanceId !== instanceId) throw unknown
    }
  } else if (current.instanceId !== instanceId) throw unknown

  if (createdId) return createdId
  const receipt = await api<Pick<Snapshot, 'id' | 'instanceId' | 'version'>>(
    'pages', 'POST', { title, parentId, doc, key }, undefined,
    { 'X-Thinkflow-Workspace': ownerId + '/' + instanceId },
  )
  if (!isId(receipt?.id) || receipt.instanceId !== instanceId ||
      !Number.isSafeInteger(receipt.version) || receipt.version < 1)
    throw new Error('无法确认创建结果，请重试原请求或在目录中核实。')
  return receipt.id
}
