import type { SiteScope } from './model'
import { pagePolicy } from './pagePolicy'
import { saveTimingEnabled } from './saveTiming'

export function scopeHeaders(scope: SiteScope) {
  return { 'X-Thinkflow-Workspace': scope.userId + '/' + scope.instanceId }
}

export class HttpError extends Error {
  constructor(
    public status: number,
    public data: any,
  ) {
    super(data.message || data.error || '请求失败（' + status + '）')
  }
}
// A legacy server that only understands full docs rejects a patch. Neither
// conflicts nor ambiguous transport failures may switch the request format.
export function rejectedPatch(error: unknown) {
  return error instanceof HttpError && (error.status === 400 || error.status === 413)
}
export async function api<T = any>(
  path: string, method = 'GET', data?: any, signal?: AbortSignal, headers?: Record<string, string>,
  onSend?: () => void,
): Promise<T> {
  // Only a full GET can establish that the page is gone. In particular,
  // /blocks/:id, history, and the private-library filter have other semantics.
  const id = method === 'GET' && /^pages\/([a-f0-9-]{36})$/i.exec(path)?.[1]
  const check = id ? pagePolicy?.start(id.toLowerCase()) : undefined
  const file = data instanceof FormData
  const options: RequestInit = {
    method,
    signal,
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: check ? 'manual' : 'follow',
    headers: data !== undefined && !file ? { ...headers, 'Content-Type': 'application/json' } : headers,
    body: data === undefined ? undefined : file ? data : JSON.stringify(data),
  }
  // Serialization can dominate a large save. Start the network clock only now.
  if (saveTimingEnabled) onSend?.()
  const response = await fetch('/api/' + path, options)
  if (!response.ok) {
    await check?.(response.status)
    throw new HttpError(response.status, (await response.json().catch(() => null)) ?? {})
  }
  if (check) {
    const page = await response.json()
    signal?.throwIfAborted()
    await check(response.status, page)
    return page
  }
  if (response.status === 204) return {} as T
  // A truncated success response must never acknowledge a save or a cleanup.
  return response.json()
}
