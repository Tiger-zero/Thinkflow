// Only run on an isolated account. --seed creates 150 or 1,500 real pages.
// The measurement path never creates or edits content. See docs/search-profiling.md.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { searchDelay } from '../web/searchResults.ts'

export function scenarios(blocks) {
  assert([30000, 300000].includes(blocks))
  const low = blocks / 2000
  return [
    ['low', ['盒','电控','电控盒'], [low,low,low]],
    ['high', ['录','记录','风管组'], [blocks,blocks,blocks-low]],
    ['zero', ['锚','锚链','锚链环'], [0,0,0]],
  ].flatMap(([group,terms,totals]) => terms.map((term,i) =>
    ({scene:(i+1)+'-'+group, term, total:totals[i]})))
}

const title = i => '参考册' + String(i).padStart(4, '0')

export function makePage(i) {
  const content = Array.from({length:200}, (_, j) => {
    const marker = i % 10 === 0 && j === 30 ? '电控盒安装' : '风管组件'
    const text = '第'+i+'册第'+j+'项。核对物料清单，记录本次工程的装配结果与照片编号。'+marker+'。'
    return {type:'paragraph',content:[{type:'text',text}]}
  })
  return {title:title(i), doc:{type:'doc',content}}
}

// Resource Timing and user events share one document clock. Treat the frame
// callback as a separate observation, not a screen presentation timestamp.
export function sample({scene,term,total}, {input,dom,frame,hits,resources}) {
  assert.equal(resources.length, 1)
  const {startTime, responseEnd} = resources[0]
  const debounceMs = searchDelay(term)
  assert.equal(hits, Math.min(100, total))
  assert([input,startTime,responseEnd,dom,frame].every(t => Number.isFinite(t) && t >= 0))
  assert(input + debounceMs - 2 <= startTime && startTime <= responseEnd && responseEnd <= dom && dom <= frame)
  return {scene,hits,debounceMs,inputToRequestMs:startTime-input, requestMs:responseEnd-startTime,
    responseToDomMs:dom-responseEnd,domToFrameMs:frame-dom,inputToReadyMs:dom-input,inputToFrameMs:frame-input}
}

let stage = 'configuration'

async function measure(page,cases,runs,blocks) {
  await page.keyboard.press('Control+k')
  const q = page.getByRole('searchbox',{name:'搜索页名或正文'})
  await q.waitFor()
  const samples = []
  // Warm every query once. Never mix the local title filter with online queries.
  for (let round=0; round<=runs; round++) {
    for (const item of cases) {
      stage = 'timing ' + item.scene
      await q.press('Control+a')
      await q.evaluate((input,term) => {
        performance.clearResourceTimings()
        const trace = window.searchTrace = {}
        const root = input.closest('dialog')
        input.addEventListener('input', e => {
          if (!e.isTrusted || input.value !== term) return
          trace.input = performance.now()
          const observer = new MutationObserver(() => {
            const list = root.querySelector('#ws-search-results[aria-busy=false]')
            if (!list) return
            const first = list.querySelector('#ws-hit-0[aria-selected=true]:enabled')
            const empty = root.querySelector('.ws-search-empty')
            if (first) {
              if (!first.textContent.includes(term) || input.getAttribute('aria-activedescendant') !== first.id) return
            } else if (empty?.textContent !== '未找到相关页面') return
            trace.dom = performance.now()
            observer.disconnect()
            trace.hits = list.querySelectorAll('[role=option]').length
            requestAnimationFrame(() => {
              trace.frame = performance.now()
              trace.visible = !!(first || empty).getClientRects().length && document.activeElement === input
              trace.resources = performance.getEntriesByType('resource').filter(e => {
                const url = new URL(e.name)
                return url.pathname === '/api/search' && url.searchParams.get('q') === term
              }).map(({startTime,responseEnd}) => ({startTime,responseEnd}))
            })
          })
          observer.observe(root,{childList:true,subtree:true,attributes:true,characterData:true})
        },{capture:true,once:true})
      },item.term)
      await page.keyboard.insertText(item.term)
      await page.waitForFunction(() => window.searchTrace.frame !== undefined)
      const trace = await page.evaluate(() => window.searchTrace)
      assert(trace.visible)
      const row = sample(item,trace)
      if (round) samples.push(row)
    }
  }
  stage = 'local titles'
  let searches = 0
  page.on('request', req => { if (new URL(req.url()).pathname === '/api/search') searches++ })
  await page.getByLabel('仅搜索标题').check()
  await q.fill('参考册')
  const titles = blocks / 200
  await page.getByText('已显示 '+titles+' 条结果',{exact:true}).waitFor()
  assert.equal(await page.locator('#ws-search-results [role=option]').count(),titles)
  // A local result can render before an accidental debounced request.
  await page.waitForTimeout(searchDelay('字') + 100)
  assert.equal(searches,0)
  return {blocks,runs,titles,samples}
}

async function run() {
  const {E2E_ORIGIN:baseURL, E2E_USER:username, E2E_PASSWORD:password, CHROMIUM_PATH} = process.env
  const blocks = Number(process.env.THINKFLOW_SEARCH_BLOCKS)
  const cases = scenarios(blocks)
  const seed = process.argv[2] === '--seed'
  const runs = Number(process.env.THINKFLOW_SEARCH_RUNS ?? 1)
  assert(process.argv.length === (seed ? 3 : 2))
  assert(Number.isSafeInteger(runs) && runs > 0)
  assert(process.env.THINKFLOW_PROFILE_DISPOSABLE === '1' && username && password && baseURL)
  const {chromium} = await import('playwright-core')
  const browser = await chromium.launch({executablePath:CHROMIUM_PATH || '/usr/bin/chromium'})
  try {
    const page = await browser.newPage({baseURL,serviceWorkers:'block',viewport:{width:1440,height:900}})
    async function request(path,data) {
      const res = await page.request.fetch('/api/'+path, {
        method:data ? 'POST' : 'GET',data,headers:{origin:baseURL},maxRedirects:0,
      })
      try {
        assert(res.ok())
        return await res.json()
      } finally {
        await res.dispose()
      }
    }
    stage = 'login'
    await request('login', {username,password})
    stage = 'fixture'
    const count = blocks / 200
    if (seed) {
      assert.equal((await request('pages')).length, 0)
      for (let i=0; i<count; i++) await request('pages',makePage(i))
    }
    const pages = await request('pages')
    assert.equal(pages.length, count)
    assert(pages.every((p,i) => p.title === title(i) && p.version === 1 && !p.deletedAt))
    if (seed) return {blocks,pages:count}
    stage = 'navigation'
    await page.goto('/p/'+pages[0].id)
    await page.locator('.ws-document .tiptap[contenteditable=true]').waitFor()
    return await measure(page,cases,runs,blocks)
  } finally {
    await browser.close()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await run()))
  } catch (error) {
    // Playwright errors may include private test data or the request URL.
    console.error('Search profile failed',stage,error.name === 'TimeoutError' ? 'timeout' : 'error')
    process.exitCode = 1
  }
}
