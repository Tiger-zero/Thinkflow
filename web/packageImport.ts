import type { SiteScope } from './model'
import { checkAsset, upload, zipPrefix } from './assets'
import { HttpError } from './http'
import { isId } from './links'
import { importPackage, type ImportPackage } from './portable'
import { read, store } from './storage'

// The page creation journal removes zipKey on a confirmed receipt, including
// after a retry. Until then a re-selected archive can reuse acknowledged uploads.
export async function preparePackage(pkg: ImportPackage, scope: SiteScope | undefined, origin: string, journal = {read, store}) {
  if (!scope || !isId(scope.userId) || !isId(scope.instanceId))
    throw Error('无法确认当前账号和站点，请联网刷新后重新选择图文包。')

  const hasAssets = pkg.manifest.assets.length > 0
  const zipKey = zipPrefix(scope) + pkg.manifestHash
  const ids = hasAssets ? await journal.read<Record<string,string>>(zipKey) ?? {} : {}
  async function checkpoint() {
    try { await journal.store([[zipKey, ids]]) }
    catch { throw Error('无法保存附件上传进度，已暂停导入。请检查本机存储空间。') }
  }
  if (hasAssets) await checkpoint()

  const doc = await importPackage(pkg, async (file, sourceId) => {
    const existing = ids[sourceId]
    if (existing) {
      try {
        await checkAsset(scope, {id: existing, name: file.name, mime: file.type})
        return existing
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) throw error
      }
    }
    const asset = await upload(file, scope)
    if (!isId(asset?.id)) throw Error('上传后附件 ID 无效。')
    ids[sourceId] = asset.id
    await checkpoint()
    return asset.id
  }, origin)
  return {doc, zipKey: hasAssets ? zipKey : undefined}
}
