import type { SiteScope } from './model'
import { api, HttpError } from './http'
import { isId } from './links'

export type Asset = { id: string; mime: string; name: string }
export type RecentImage = Asset & { at: number; width?: number; height?: number }

export function zipPrefix({userId,instanceId}: SiteScope) {
  return userId + '/import-zip/' + instanceId + '/'
}

export const imageTypes = ['image/png','image/jpeg','image/webp','image/gif','image/avif']
const headers = (scope: SiteScope) => ({
  'X-Thinkflow-Instance': scope.instanceId,
  'X-Thinkflow-User': scope.userId,
})

export function upload(file: File, scope?: SiteScope) {
  const data = new FormData()
  data.append('file',file)
  return api<Asset>('assets','POST',data,undefined,scope && headers(scope))
}

export function download(data: BlobPart, mime: string, filename: string) {
  const url = URL.createObjectURL(new Blob([data],{type:mime}))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  setTimeout(()=>URL.revokeObjectURL(url),30000)
}

function recentKey({instanceId,userId}: SiteScope) {
  return 'thinkflow/' + instanceId + '/' + userId + '/recent-images'
}

function valid(image: RecentImage) {
  return image && isId(image.id) && imageTypes.includes(image.mime) &&
    typeof image.name === 'string' && Number.isFinite(image.at) &&
    [image.width,image.height].every(value=>value === undefined || (Number.isSafeInteger(value) && value > 0))
}

// Only metadata is retained. The server must still authorize each use.
export function recentImages(scope: SiteScope): RecentImage[] {
  try {
    return JSON.parse(localStorage.getItem(recentKey(scope)) || '[]').filter(valid)
  } catch { return [] }
}

export function rememberImage(scope: SiteScope, asset: Asset & {width?: number; height?: number}, at = Date.now()) {
  const item = {...asset,at}
  if (!valid(item)) return
  const seen = new Set<string>()
  const items = [item,...recentImages(scope)].sort((a,b) => b.at-a.at).filter(image => {
    if (seen.has(image.id)) return false
    seen.add(image.id)
    return true
  })
  try { localStorage.setItem(recentKey(scope),JSON.stringify(items.slice(0,12))) }
  catch { /* A full local cache must not interrupt an upload. */ }
}

export async function checkImage(scope: SiteScope, asset: Asset, signal?: AbortSignal) {
  if (!imageTypes.includes(asset.mime)) throw new Error('图片格式不可用。')
  await checkAsset(scope,asset,signal)
}

export async function checkAsset(scope: SiteScope, asset: Asset, signal?: AbortSignal) {
  if (!scope.instanceId || !scope.userId || !isId(asset.id)) throw new Error('无法核实附件来源。')
  const response = await fetch('/api/assets/'+asset.id,{
    method:'HEAD',headers:headers(scope),cache:'no-store',credentials:'same-origin',signal,redirect:'error',
  })
  if (!response.ok) throw new HttpError(response.status,{message:'附件已失效或当前账号无权使用。'})
  const mime = response.headers.get('Content-Type')
  const actual = mime==='application/octet-stream' ? response.headers.get('X-Asset-Type') || mime : mime
  if (actual !== asset.mime || imageTypes.includes(asset.mime) && mime !== actual)
    throw new Error('附件格式已变化，请重新选择。')
}
