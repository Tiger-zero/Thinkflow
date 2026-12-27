export type LinkSource = { pageId?: string, origin?: string }

const uuid = '[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}'
const page = new RegExp('^/p/(' + uuid + ')(?:#b-(' + uuid + '))?$')
const anchor = new RegExp('^#b-(' + uuid + ')$')
export const assetPath = new RegExp('^/api/assets/(' + uuid + ')$')

// Only drop the origin when the literal route survives URL parsing intact.
// Credentials, queries and normalized paths (e.g. /other/../p/…) carry extra meaning.
export function localHref(href: string, origin?: string): string {
  if (!origin || href.startsWith('/') || href.startsWith('#')) return href
  const absolute = /^https?:\/\/[^@\\/?#\s]+(\/.*)$/i.exec(href)
  if (absolute && isInternalHref(absolute[1])) {
    try {
      const url = new URL(href)
      if (url.origin === origin && absolute[1] === url.pathname + url.hash) return absolute[1]
    } catch { /* Leave malformed addresses for the caller's validator. */ }
  }
  return href
}

export function isInternalHref(href: string): boolean {
  return page.test(href) || anchor.test(href) || assetPath.test(href)
}

// A clipboard slice has no trustworthy source page. Only bare anchors can
// refer to that slice without additional context.
export function sourceBlockId(href: string, source: LinkSource): string | undefined {
  const local = localHref(href, source.origin)
  const fragment = anchor.exec(local)
  if (fragment) return fragment[1].toLowerCase()
  const match = page.exec(local)
  if (match && match[1].toLowerCase() === source.pageId?.toLowerCase()) return match[2]?.toLowerCase()
}

export function remapCopiedHref(href: string, ids: ReadonlyMap<string, string>, source: LinkSource): string {
  const target = sourceBlockId(href, source)
  const replacement = target && ids.get(target)
  return replacement ? '#b-' + replacement : href
}
