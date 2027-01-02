import { api, copyDoc, uuid, type Doc, type OnlineUser, type Snapshot, type User } from './data'
import { isCurrentWorkspace, pageScope } from './pageCache'
import { isId } from './links'
import { pageRequest, type Creation, type ImportInput, type SourcePreview } from './pages/creation'
import { zipPrefix } from './assets'
import { templateDoc } from './Templates'

export type TemplateAttempt = Creation
export type TemplateSelection = {
  title: string
  form?: FormData
  doc?: Doc
  copyFrom?: string
  copyKey?: string
  imported?: ImportInput
  preview?: Snapshot
  zipKey?: string
  attempt?: Creation
  remember?: (attempt?: Creation) => void
}
export const unverified = () => new Error('无法确认原账号和站点。请返回原工作区，在目录中核实创建结果。')

async function prepareTemplate(current: OnlineUser, title: string, parentId: string | null, form: FormData, saved?: Snapshot): Promise<Creation> {
  const sourceId = form.get('sourcePage')
  if (!isId(sourceId)) throw new Error('请选择来源页面')
  const { id: userId, instanceId } = current
  let preview: SourcePreview | undefined
  if (form.get('template') !== 'page') {
    if (!saved?.revision || saved.id !== sourceId || saved.instanceId !== instanceId) throw new Error('请先确认来源预览。')
    preview = { id: sourceId, revision: saved.revision, version: saved.version, personal: form.get('template') === 'personal' }
  }
  if (current.capabilities?.templateCopyV1 === true) {
    if (!isId(instanceId)) throw unverified()
    return { userId, instanceId, sourceId, path: 'pages/from-template',
      body: { sourceId, title, parentId, instanceId, key: uuid(), preview } }
  }
  const source = preview && saved ? saved : await api<Snapshot>('pages/' + sourceId)
  if (source.id !== sourceId || source.deletedAt || !isId(source.instanceId) ||
      (instanceId !== undefined && instanceId !== source.instanceId)) throw unverified()
  return { ...pageRequest({ userId, instanceId: source.instanceId },
    { title, parentId, doc: copyDoc(source.doc, sourceId), preview }), sourceId }
}

export async function prepareCreation(user: User, parentId: string | null, selection: TemplateSelection): Promise<Creation> {
  const { attempt: prior, form, title, zipKey } = selection
  if (!prior && !form?.get('sourcePage') && !['personal', 'copy', 'page'].includes(String(form?.get('template')))) {
    const {userId, instanceId} = pageScope(user.id, '')
    if (!isCurrentWorkspace(userId, instanceId)) throw unverified()
    const {imported,copyFrom,copyKey} = selection
    if (imported) {
      const path = imported.preview === undefined ? 'pages/import' : 'pages/import.md'
      return {userId, instanceId, path, body:{...imported,title,parentId:null},
        zipKey:imported.manifestHash ? zipPrefix({userId,instanceId}) + imported.manifestHash : undefined}
    }
    return pageRequest({userId, instanceId}, {title, parentId, doc: form ? templateDoc(form) : selection.doc, copyFrom}, zipKey, copyKey)
  }
  // Do not trust a cached identity or a capability observed at login.
  const current = await api<OnlineUser>('me').catch(() => undefined)
  if (!current?.id || current.id !== user.id ||
      (user.instanceId !== undefined && current.instanceId !== user.instanceId)) throw unverified()
  const attempt = prior ?? await prepareTemplate(current, title, parentId, form!, selection.preview)
  const { userId, instanceId, createdId, path, body } = attempt
  if (userId !== current.id || body.parentId !== parentId) throw unverified()
  if (prior && path === 'pages' && current.instanceId === undefined) {
    // Old servers expose their instance only on snapshots. Never rebuild the copy.
    const id = createdId || attempt.sourceId
    if (!isId(id)) throw unverified()
    const page = await api<Snapshot>('pages/' + id).catch(() => undefined)
    if (page?.id !== id || page.instanceId !== instanceId) throw unverified()
  } else if ((path === 'pages/from-template' || current.instanceId !== undefined) &&
             current.instanceId !== instanceId) throw unverified()
  if (!isCurrentWorkspace(userId, instanceId)) throw unverified()
  return attempt
}

export function canDismissTemplate(attempt?: TemplateAttempt) {
  return !attempt || !!attempt.createdId ||
    window.confirm('创建结果尚未确认。关闭后可在工作区重试原请求，请先在目录中核实是否已创建。确定关闭？')
}
