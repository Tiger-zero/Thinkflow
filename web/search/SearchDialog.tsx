import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { api } from '../http'
import { Icon } from '../icons'
import type { Page, Snapshot } from '../model'
import { list } from '../storage'
import { recentHits, searchCached, type Hit, type SearchFilter } from './local'
import './search.css'

export type SearchSource = {
  userId: string
  instanceId?: string
  pages: Page[]
  recent: string[]
}
type Props = SearchSource & {
  onSelect: (hit: Hit, newTab: boolean) => void
  onPreview?: (hit: Hit) => void
  fixedScope?: 'title' | 'body'
}
type Results = { hits: Hit[]; offline?: boolean; error?: string }

function highlight(text: string, term: string) {
  if (!term) return text
  const start = text.toLowerCase().indexOf(term.toLowerCase())
  if (start < 0) return text
  const end = start + term.length
  return <>{text.slice(0, start)}<mark>{text.slice(start, end)}</mark>{text.slice(end)}</>
}

async function search(
  term: string, filter: SearchFilter, { userId, instanceId, pages }: Omit<SearchSource, 'recent'>,
  signal: AbortSignal,
): Promise<Results> {
  if (term.includes('\0') || Array.from(term).length > 500) throw new Error('搜索词无效或过长')
  let path = 'search?q=' + encodeURIComponent(term)
  if (filter.scope && filter.scope !== 'all') path += '&scope=' + filter.scope
  if (filter.rootId) path += '&rootId=' + encodeURIComponent(filter.rootId)
  try {
    const hits = await api<Hit[]>(path, 'GET', undefined, signal)
    return { hits }
  } catch (error) {
    // HTTP failures (including a lost session) and cancellation never authorize
    // an offline read. Only committed snapshots for this account are eligible.
    if (signal.aborted || !(error instanceof TypeError)) throw error
    const cached = instanceId ? await list<Snapshot>(userId + '/page/') : []
    if (signal.aborted) throw error
    return { hits: searchCached(term, pages, cached, instanceId, filter), offline: true }
  }
}

export default function SearchDialog({ userId, instanceId, pages, recent, onSelect, onPreview, fixedScope }: Props) {
  const [input, setInput] = useState('')
  const [filter, setFilter] = useState<SearchFilter>({ scope: fixedScope })
  const [results, setResults] = useState<Results>()
  const [selected, setSelected] = useState(0)
  const searchBox = useRef<HTMLInputElement>(null)
  const selectedRow = useRef<HTMLButtonElement>(null)
  const listId = useId()
  const term = input.trim()
  const { scope = 'all', rootId = '' } = filter
  const roots = useMemo(() => {
    const names = new Map(pages.map(page => [page.id, page.title]))
    const options = pages.map(page => {
      const parent = page.parentId && names.get(page.parentId)
      return <option key={page.id} value={page.id}>{parent ? page.title + '（' + parent + '）' : page.title}</option>
    })
    return { names, options }
  }, [pages])
  const missingRoot = rootId !== '' && !roots.names.has(rootId)
  const recentPages = useMemo(() => recentHits(pages, recent, rootId), [pages, recent, rootId])
  const hits = term ? results?.hits ?? [] : fixedScope === 'body' ? [] : recentPages
  const label = fixedScope === 'body' ? '搜索内容块' : fixedScope === 'title' ? '搜索页面' : '搜索页名或正文'
  const prompt = fixedScope === 'body' ? '输入正文片段…' : fixedScope === 'title' ? '输入页名…' : '输入页名或正文片段…'

  useEffect(() => { searchBox.current?.focus() }, [])
  // Invalidate old selections before painting a changed query or page set.
  useLayoutEffect(() => {
    setSelected(0)
    setResults(undefined)
    if (!term || missingRoot) return
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(async () => {
      try {
        const next = await search(term, filter, { userId, instanceId, pages }, signal)
        if (!signal.aborted) setResults(next)
      } catch (error) {
        if (!signal.aborted) setResults({ hits: [], error: error instanceof Error ? error.message : '搜索失败' })
      }
    }, 160)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [term, filter, userId, pages, instanceId, missingRoot])
  useEffect(() => { selectedRow.current?.scrollIntoView({ block: 'nearest' }) }, [selected, results])

  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    if (!hits.length || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setSelected(index => (index + delta + hits.length) % hits.length)
    } else if (event.key === 'Enter' && hits[selected]) {
      event.preventDefault()
      onSelect(hits[selected], event.ctrlKey || event.metaKey)
    }
  }

  return <>
    <input
      ref={searchBox}
      type="search"
      name="q"
      autoComplete="off"
      aria-label={label}
      aria-controls={listId}
      aria-activedescendant={hits[selected] ? listId + '-' + selected : undefined}
      inputMode="search"
      placeholder={prompt}
      value={input}
      onKeyDown={navigate}
      onChange={event => setInput(event.target.value)}
    />
    <div className={fixedScope ? 'ws-search-filters ws-search-one-filter' : 'ws-search-filters'}>
      {!fixedScope && <label>
        匹配内容
        <select name="scope" value={scope} onChange={event => setFilter({ ...filter, scope: event.target.value as SearchFilter['scope'] })}>
          <option value="all">标题和正文</option>
          <option value="title">仅标题</option>
          <option value="body">仅正文</option>
        </select>
      </label>}
      <label>
        页面范围（含子页）
        <select name="rootId" value={rootId} onChange={event => setFilter({ ...filter, rootId: event.target.value })}>
          <option value="">全部页面</option>
          {missingRoot && <option value={rootId} disabled>页面已移除</option>}
          {roots.options}
        </select>
      </label>
    </div>
    {missingRoot && <p className="ws-notice" role="alert">所选页面已不可用，请重新选择范围。</p>}
    {results?.error && <p className="ws-notice" role="alert">{results.error}</p>}
    {results?.offline && <p role="status">
      {instanceId ? '仅搜索本机已缓存的已同步内容'
        : scope === 'body' ? '暂时无法确认站点版本，无法搜索正文' : '暂时无法确认站点版本，仅搜索可见页名'}
    </p>}
    {!term && hits.length > 0 && <h3>最近文档</h3>}
    <div className={onPreview ? 'ws-results ws-search-preview' : 'ws-results'} id={listId} role="listbox" aria-label={term || fixedScope === 'body' ? '搜索结果' : '最近文档'}>
      {hits.map((hit, index) => <Fragment key={hit.pageId + '/' + hit.blockId}>
        <button
          type="button" role="option" tabIndex={-1}
          title={hit.title} id={listId + '-' + index}
          aria-selected={index === selected} ref={index === selected ? selectedRow : undefined}
          onClick={event => onSelect(hit, event.ctrlKey || event.metaKey)}
        >
          <Icon name="file" />
          <strong>{highlight(hit.title, term)}</strong>
          {hit.text !== hit.title && <span>{highlight(hit.text, term)}</span>}
        </button>
        {onPreview && <button type="button" className="ws-search-side" title={'并排查看「' + hit.title + '」'}
          aria-describedby={listId + '-' + index} tabIndex={index === selected ? 0 : -1}
          onClick={() => onPreview(hit)}>并排查看</button>}
      </Fragment>)}
    </div>
    {!hits.length && !missingRoot && !results?.error && !(results?.offline && !instanceId && scope === 'body') &&
    <p className="ws-search-status" role="status">
      {!term ? '可搜索单个汉字、词语或短句。' : !results ? '正在搜索…' : fixedScope === 'body' ? '未找到相关内容块' : '未找到相关页面'}
    </p>}
  </>
}
