import type {Page} from '../data'
import type {Hit} from '../searchResults'
import {useWorkspaceSearch} from '../useWorkspaceSearch'
import type {MenuQuery} from './commands'

type BlockHit = Hit & {blockId: string}
const noHits: BlockHit[] = []

export function useBlockReferences(menu: MenuQuery | null, page: string, userId: string, pages: Page[]) {
  const embedding = menu?.kind === 'embed'
  const query = embedding || menu?.kind === 'blockReference' ? menu.query.trim() : ''
  const response = useWorkspaceSearch(query ? {query, userId, pages, kind:'blocks'} : undefined)
  const hint = !query ? (embedding ? '输入其他页面的原文关键词' : '输入要引用的正文片段') : !response ? '正在搜索…' :
    response.error ?? '没有匹配的段落'
  const hits = response?.hits.slice(0,100).filter((h): h is BlockHit => !!h.blockId &&
    (!embedding || (h.pageId!==page && h.text.trim()!=='嵌入原文'))) ?? noHits
  return {hint, hits, offline:response?.offline}
}
