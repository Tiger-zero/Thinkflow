export type DocNode = {
  type: string
  text?: string
  attrs?: Record<string, any>
  marks?: { type: string, attrs?: Record<string, any> }[]
  content?: DocNode[]
}

export type Doc = { type: 'doc'; content: any[] }
export type Page = {
  id: string
  title: string
  parentId: string | null
  version: number
  createdAt?: string | null
  dailyDate?: string
  isTemplate?: boolean
  deletedAt: string | null
  position: number
}
export type Snapshot = Page & { revision?: string; cacheGeneration?: string; instanceId: string; doc: Doc; live?: boolean; outline?: { id: string; level: number; text: string }[] }
export type SiteScope = { userId: string; instanceId: string }
export type RoomState = { dirty: boolean; lost: boolean; ready: boolean; version: number; currentDoc: () => Doc }
export type User = { id: string; username: string; instanceId?: string }

export type OnlineUser = User & { capabilities?: { templateCopyV1?: boolean } }
export type TemplateCopyRequest = {
  sourceId: string; title: string; parentId: string | null; instanceId: string; key: string
}
export type CreateReceipt = { id: string; instanceId: string; version: number }

export const emptyDoc = (): Doc => ({ type: 'doc', content: [{ type: 'paragraph' }] })

export type ParagraphPatch = { paragraphs: { index: number; block: Doc['content'][number] }[] }
export interface Pending {
  baseVersion: number
  baseInstanceId?: string
  key: string
  doc: Doc
  patch?: ParagraphPatch
  seq: number
}
export interface Draft {
  lockProtected?: boolean
  baseInstanceId?: string
  doc: Doc
  version: number
  seq: number
  pending?: Pending
  copy?: {seq: number; title: string; parentId: string | null; key: string}
  at: number
  session: string
  title: string
}
