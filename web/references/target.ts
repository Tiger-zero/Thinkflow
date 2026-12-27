import { errorText, HttpError } from '../http'
import { localHref, parseReference } from '../links'
import { loadSnapshot } from '../snapshot'

export type ReferenceTarget = { pageId: string; blockId?: string }
export const unavailableTarget = '目标页面或内容块不可用。'

export async function loadReference(
  userId: string, instanceId: string | undefined, pageId: string, visible: boolean, signal?: AbortSignal,
) {
  const result = await loadSnapshot(userId, pageId, { signal, allowCache: !!instanceId })
  // Online the server may know about a newly created page in a different tab.
  // Offline, a cached document can outlive its entry in the visible page tree.
  if ((result.fromCache && !visible) || result.page.id !== pageId || (instanceId && result.page.instanceId !== instanceId))
    throw new Error(unavailableTarget)
  return result
}

export function referenceTarget(anchor: HTMLAnchorElement, pageId: string) {
  const href = anchor.getAttribute('href') || ''
  return parseReference(localHref(href, location.origin), pageId)
}

export function referenceError(error: unknown) {
  if (error instanceof HttpError && (error.status === 403 || error.status === 404)) return unavailableTarget
  return errorText(error)
}
