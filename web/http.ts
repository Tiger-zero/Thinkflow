export function errorText(error: unknown) {
  if (error instanceof TypeError) return '无法连接服务器，请检查网络后重试。'
  return error instanceof Error ? error.message : String(error)
}

export class HttpError extends Error {
  constructor(
    public status: number,
    public data: any,
  ) {
    super(data.message || data.error || '请求失败（' + status + '）')
  }
}
export async function api<T = any>(path: string, method = 'GET', data?: unknown, signal?: AbortSignal, headers?: Record<string,string>): Promise<T> {
  const file = data instanceof FormData
  const response = await fetch('/api/' + path, {
    method,
    signal,
    cache: 'no-store',
    credentials: 'same-origin',
    headers: data !== undefined && !file ? { ...headers, 'Content-Type': 'application/json' } : headers,
    body: data === undefined ? undefined : file ? data : JSON.stringify(data),
  })
  if (!response.ok) throw new HttpError(response.status, (await response.json().catch(() => null)) ?? {})
  if (response.status === 204) return {} as T
  // A truncated success response must never acknowledge a save or a cleanup.
  return response.json()
}
