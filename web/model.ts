export type DocNode = {
  type: string
  text?: string
  attrs?: Record<string, any>
  marks?: { type: string, attrs?: Record<string, any> }[]
  content?: DocNode[]
}
export type Doc = { type: 'doc'; content: DocNode[] }
export type Page = {
  id: string
  title: string
  parentId: string | null
  version: number
  deletedAt: string | null
  position: number
  isTemplate?: boolean
  dailyDate?: string
}
export type Snapshot = Page & { instanceId: string; doc: Doc; outline?: { id: string; level: number; text: string }[] }
export type User = { id: string; username: string }
export type SiteScope = { userId: string; instanceId: string }

export interface Pending {
  baseVersion: number
  baseInstanceId?: string
  key: string
  doc: Doc
  seq: number
}
export interface Draft {
  lockProtected?: boolean
  baseInstanceId?: string
  doc: Doc
  version: number
  seq: number
  pending?: Pending
  at: number
  session: string
  title: string
}
