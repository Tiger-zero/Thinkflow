import { api } from './http'
import type { Snapshot } from './model'
import { read } from './storage'

export const snapshotKey = (userId: string, pageId: string) => userId + '/page/' + pageId

// Consumers decide whether to persist a fresh result. A preview must never
// overwrite a writer's checkpoint, and HTTP/permission errors never fall back.
export async function loadSnapshot(
  userId: string, pageId: string, options: { signal?: AbortSignal; allowCache: boolean },
) {
  try {
    const page = await api<Snapshot>('pages/' + pageId, 'GET', undefined, options.signal)
    return { page, fromCache: false }
  } catch (error) {
    if (!options.allowCache || options.signal?.aborted || !(error instanceof TypeError)) throw error
    const page = await read<Snapshot>(snapshotKey(userId, pageId))
    if (!page || page.id !== pageId || page.deletedAt) throw new Error('本机还没有这个页面的离线副本')
    return { page, fromCache: true }
  }
}
