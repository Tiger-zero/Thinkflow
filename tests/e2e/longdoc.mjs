// Disposable owner and isolated data only. Cold means a new browser context,
// never a cold database. A/B runs need equivalent fresh instances and profile.
// Device check (separate report): use the same viewport, seed and profile on
// the target machine with its native Chinese IME. Pause the first PNG at the
// proxy, place the caret at the end of the first paragraph, type "pin", select
// 拼 once via the candidate bar, then resume the PNG. Check focus, collapsed
// caret, scroll and a single commit through save. Repeat at a line boundary.
// Report device, IME, refresh rate and manual results separately from CDP.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, request } from 'playwright-core'
import { waitForAsync } from './timed-browser.mjs'
import { createManual } from './manual.mjs'
import { dimensions, expandManual, expectedSize, makeTextDoc, quantile, scenarios, trialDoc, validateRun } from './longdoc-samples.mjs'

const {E2E_ORIGIN:baseURL, E2E_USER:username, E2E_PASSWORD:password, LONGDOC_PROFILE:profile = 'smoke'} = process.env
const output = process.env.E2E_OUTPUT || await mkdtemp(join(tmpdir(), 'thinkflow-longdoc-'))
await mkdir(output, {recursive:true})
const seed = 'longdoc-v1'
const rows = []
let stage = 'configuration'
async function json(response) {
  try {
    assert(response.ok())
    return await response.json()
  } finally {
    await response.dispose()
  }
}

async function prepare(api, scenes) {
  stage = 'upload'
  const manual = await createManual(seed, (buffer, name) =>
    api.post('/api/assets', {multipart:{file:{name, mimeType:'image/png', buffer}}}).then(json))
  assert.equal(manual.headings.length, 100)
  assert.equal(new Set(manual.images.map(image => image.hash)).size, 30)
  assert.equal(new Set(manual.images.map(image => image.assetId)).size, 30)
  stage = 'fixture'
  const start = (await api.get('/api/pages').then(json)).length
  const docs = new Map()
  const trials = []
  const counts = new Map()
  // Provision all targets before measuring. Every trial gets an unused v1
  // page even when earlier trials have already committed real edits.
  for (const scene of scenes) {
    const size = expectedSize(scene)
    const {characters, blocks, images} = size
    const key = characters + '/' + blocks
    if (!docs.has(key)) {
      const doc = images ? expandManual(manual.doc, characters) : makeTextDoc({seed:key + seed, characters, blocks})
      assert.deepEqual(dimensions(doc), size)
      docs.set(key, doc)
    }
    const run = (counts.get(scene) ?? 0) + 1
    counts.set(scene, run)
    const trial = trials.length + 1
    const template = docs.get(key)
    // Namespace globally unique blocks by this upload in memory, so two
    // disposable accounts with equal directory sizes can share a server.
    const trialSeed = seed + '/' + manual.images[0].assetId + '/' + trial
    const doc = trialDoc(template, trialSeed)
    const title = '长文测量 ' + String(start + trial).padStart(5, '0')
    const {id} = await api.post('/api/pages', {data:{title,doc}}).then(json)
    trials.push({scene, run, trial, title, id, template, trialSeed, ...size})
  }
  const directory = await api.get('/api/pages').then(json)
  assert(trials.every(t => directory.some(p => p.id === t.id && p.version === 1)))
  assert.equal(directory.length, start + trials.length)
  return {trials, pages:directory.length}
}

// Installed before the measured navigation. A fresh document's clock starts
// at navigation start. For an in-app transition use the original click event.
function observe({id, text, blocks, image, switching, blocked}) {
  const m = window.longdoc = {imageMs:null}
  let zero = 0
  const now = () => performance.now() - zero
  const target = () => document.querySelector('.tiptap > p[data-id="' + id + '"]')
  const visible = p => {
    const box = p.getBoundingClientRect()
    const frame = p.closest('.ws-document').getBoundingClientRect()
    return box.top < Math.min(innerHeight, frame.bottom) && box.bottom > Math.max(0, frame.top) &&
      box.left < Math.min(innerWidth, frame.right) && box.right > Math.max(0, frame.left)
  }
  m.lines = p => Math.round(p.getBoundingClientRect().height / parseFloat(getComputedStyle(p).lineHeight))
  m.valid = (p, expected) => {
    const selection = getSelection()
    return document.activeElement === p.parentElement && selection.isCollapsed &&
      selection.focusNode === p.lastChild && selection.focusOffset === p.lastChild.length &&
      p.textContent === expected && visible(p)
  }
  m.focus = p => {
    const editor = p.parentElement.editor
    editor.commands.setTextSelection(editor.view.posAtDOM(p, p.childNodes.length))
    editor.view.focus()
  }
  let found = false, decoding = false
  function ready() {
    const p = target(), root = p?.parentElement
    // Source and destination may share an asset. Never time the image
    // still in the previous editor while the new page is loading.
    const img = image && root?.querySelector('img')
    if (!decoding && img && img.getAttribute('src') === image) {
      decoding = true
      img.decode().then(() => { m.imageMs = now() }, () => { m.broken = true })
    }
    const shown = p && p.textContent === text && visible(p)
    if (shown && !found) {
      found = true
      requestAnimationFrame(() => {
        if (p === target() && visible(p)) m.visibleMs = now()
      })
    }
    if (m.readyMs !== undefined) {
      if (image && !decoding) requestAnimationFrame(ready)
      return
    }
    if (!shown || !root.isContentEditable || !root.editor?.isEditable || root.editor.state.doc.childCount !== blocks)
      return requestAnimationFrame(ready)
    if (image && !decoding) requestAnimationFrame(ready)
    m.firstLines = m.lines(p)
    if (blocked) {
      // Narrow only this trial's target to the last whole line. Use the
      // browser's actual font metrics. The IME commit must add one line.
      const style = document.createElement('style')
      document.head.appendChild(style)
      style.sheet.insertRule('.tiptap > p[data-id="' + id + '"] {}')
      const rule = style.sheet.cssRules[0].style
      let lo = 1, hi = Math.ceil(p.getBoundingClientRect().width)
      while (lo < hi) {
        const width = Math.floor((lo + hi) / 2)
        rule.width = width + 'px'
        if (m.lines(p) > m.firstLines) lo = width + 1
        else hi = width
      }
      rule.width = lo + 'px'
    }
    m.focus(p)
    const frame = p.closest('.ws-document')
    const top = frame.scrollTop
    root.addEventListener('blur', () => { m.lostFocus = true })
    m.check = () => m.valid(p, text + '拼') && !m.lostFocus && frame.scrollTop === top
    m.arm('拼')
    m.readyMs = now()
  }
  // Pair the native events for the same committed character. Both durations
  // end at the same second rAF callback. This is not a presentation timestamp.
  m.arm = character => {
    m.sample = {character, before:0, inputs:0}
  }
  document.addEventListener('beforeinput', event => {
    const s = m.sample
    if (!event.isTrusted || !s || !event.target.matches('.tiptap')) return
    // Browser-observed delay from readiness to the first CDP pre-edit.
    if (m.commandMs === undefined) m.commandMs = now() - m.readyMs
    if (event.data !== s.character) return
    s.before++
    s.start = now()
  }, true)
  document.addEventListener('input', event => {
    const s = m.sample
    if (!event.isTrusted || !s || !event.target.matches('.tiptap') || event.data !== s.character) return
    s.inputs++
    const input = now()
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const end = now()
      s.times = {beforeInput2RafMs:end - s.start, input2RafMs:end - input}
    }))
  }, true)
  document.addEventListener('compositionend', event => {
    if (event.data === '拼' && m.editableMs === undefined && m.check()) m.editableMs = now()
  }, true)
  if (switching) document.addEventListener('click', event => {
    zero = event.timeStamp
    requestAnimationFrame(ready)
  }, {capture:true, once:true})
  else requestAnimationFrame(ready)
}

async function cachedPage(page, snapshot, drafts) {
  // Check the authorized complete record, not merely an entry in the page
  // list. Asset responses are no-store, so offline trials are text-only.
  await page.waitForFunction(() => !!navigator.serviceWorker?.controller)
  await waitForAsync(page, async ({id, instanceId, version, doc, drafts}) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('thinkflow-workspace')
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const items = db.transaction('items').objectStore('items')
    const actor = localStorage.getItem('thinkflow/workspace')
    const user = actor?.split('/')[0]
    const prefix = 'thinkflow/' + user + '/draft/' + id + '/'
    const read = req => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const [identity, cached, count] = await Promise.all([
      read(items.get('identity')), read(items.get(user + '/page/' + id)),
      read(items.count(IDBKeyRange.bound(prefix, prefix + '\uffff'))),
    ])
    db.close()
    return actor === user + '/' + instanceId && identity?.id === user && identity.instanceId === instanceId &&
      cached?.id === id && !cached.deletedAt && cached.instanceId === instanceId && cached.version === version &&
      (cached.cacheGeneration ?? null) === localStorage.getItem('thinkflow/page-denial/' + user + '/' + id) &&
      JSON.stringify(cached.doc) === JSON.stringify(doc) && count === drafts
  }, {...snapshot, drafts})
}

async function jumps(page, headings) {
  const times = await page.evaluate(async ids => {
    const values = []
    for (const id of ids) {
      const button = document.querySelector('[data-outline-id="' + id + '"] .editor-outline-link')
      const start = performance.now()
      button.click()
      for (let n = 0; n < 180; n++) {
        await new Promise(requestAnimationFrame)
        const r = document.querySelector('.tiptap [data-id="' + id + '"]').getBoundingClientRect()
        if (r.top >= 0 && r.top < innerHeight && r.bottom > 0) {
          values.push(performance.now() - start)
          break
        }
      }
    }
    return values
  }, headings.map((_, i) => headings[((i + 1) * 37) % 100].id))
  assert.equal(times.length, 100)
  return times
}

// As in editor-input, use the running ProseMirror constructors so the
// stationary peer really splits the text run around a noneditable widget.
async function addPeer(page) {
  const p = page.locator('.tiptap > p').first()
  await p.hover()
  await page.getByRole('button', {name:'块操作与拖动', exact:true}).click()
  await page.locator('.tiptap > .editor-marked-block').waitFor()
  await p.evaluate(p => {
    const editor = p.parentElement.editor, {view} = editor
    const marks = view.someProp('decorations', get => {
      const set = get(view.state)
      if (set?.find?.().length) return set
    })
    const DecorationSet = marks.constructor, Decoration = marks.find()[0].constructor
    const Plugin = view.state.plugins.find(plugin => plugin.spec.key).constructor
    const pos = view.posAtDOM(p, 0) + 2
    editor.registerPlugin(new Plugin({props:{
      decorations(state) {
        return DecorationSet.create(state.doc, [Decoration.widget(pos, () => {
          const caret = document.createElement('span')
          caret.className = 'live-caret'
          caret.setAttribute('aria-hidden', 'true')
          return caret
        }, {key:'peer', side:10})])
      },
    }}))
  })
  await page.keyboard.press('Escape')
  await p.locator(':scope > .live-caret.ProseMirror-widget').waitFor({state:'attached'})
}

// All layout cases run after first-input and image timing. Use the actual
// wrap point in this browser instead of assuming a particular CJK font.
async function typing(page, scene) {
  const capacity = await page.evaluate(() => {
    const p = document.querySelector('.tiptap > p')
    const range = document.createRange()
    range.setStart(p.firstChild, 0)
    for (let i = 1; i <= p.firstChild.length; i++) {
      range.setEnd(p.firstChild, i)
      if (range.getClientRects().length > 1) return i - 1
    }
  })
  assert(capacity > 6)
  const samples = []
  async function type(kind, lines) {
    stage = 'typing-' + kind + '-' + lines
    const size = kind === 'wrap' ? capacity : capacity * (lines - 1) + 5
    await page.evaluate(size => {
      const p = document.querySelector('.tiptap > p')
      const view = p.parentElement.editor.view
      const from = view.posAtDOM(p, 0)
      view.dispatch(view.state.tr.insertText('文'.repeat(size), from, from + p.textContent.length))
    }, size)
    if (kind === 'peer') await addPeer(page)
    await page.evaluate(() => longdoc.focus(document.querySelector('.tiptap > p')))
    await page.keyboard.press('End')
    const before = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const p = document.querySelector('.tiptap > p')
      longdoc.arm('续')
      return {lines:longdoc.lines(p), contained:getComputedStyle(p).contain.includes('size'),
        scroll:p.closest('.ws-document').scrollTop}
    })
    assert.equal(before.lines, lines)
    assert.equal(before.contained, scene !== 'mobile' && scene !== 'text-1999' && lines <= 12)
    await page.keyboard.insertText('续')
    await page.waitForFunction(() => longdoc.sample.times)
    samples.push(await page.evaluate(({before, size, kind}) => {
      const p = document.querySelector('.tiptap > p'), {sample} = longdoc
      const range = document.createRange()
      range.selectNodeContents(p)
      const box = p.getBoundingClientRect()
      if (sample.before !== 1 || sample.inputs !== 1 || !longdoc.valid(p, '文'.repeat(size) + '续') ||
          p.closest('.ws-document').scrollTop !== before.scroll ||
          longdoc.lines(p) !== before.lines + Number(kind === 'wrap') ||
          range.getBoundingClientRect().bottom > box.bottom + 1 || box.bottom > p.nextElementSibling.getBoundingClientRect().top ||
          (kind === 'peer' && !p.querySelector('.live-caret.ProseMirror-widget'))) throw Error('layout')
      return {kind, lines:before.lines, ...sample.times}
    }, {before,size,kind}))
  }
  for (let n = 1; n <= (scene === 'text-2000' ? 13 : 1); n++) await type('line', n)
  if (scene === 'text-2000') {
    await type('wrap', 1)
    await type('peer', 1)
  }
  if (scene === 'mobile') {
    stage = 'phone-readonly'
    await page.setViewportSize({width:390, height:844})
    await page.locator('.tiptap[contenteditable=false] > p').first().waitFor()
  }
  return samples
}

async function measure(browser, api, desktop, fixtures, trial, row) {
  const {scene, id} = trial
  const doc = trialDoc(trial.template, trial.trialSeed)
  const blocked = scene === 'blocked', switching = scene === 'switch'
  const offline = scene.startsWith('offline')
  const context = await browser.newContext({
    ...desktop, serviceWorkers:blocked ? 'block' : 'allow',
    // Handsets are read-only. Measure real Android fallback edits at
    // tablet width, then check the phone breakpoint in typing().
    ...(scene === 'mobile' && {isMobile:true, hasTouch:true, viewport:{width:900,height:1024},
      userAgent:'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' +
        browser.version() + ' Safari/537.36'}),
  })
  const gate = Promise.withResolvers()
  try {
    stage = 'readback'
    const saved = await api.get('/api/pages/' + id).then(json)
    assert(saved.id === id && saved.version === 1 && !saved.live && saved.instanceId)
    assert.deepEqual(saved.doc, doc)
    const first = doc.content.find(block => block.type === 'paragraph')
    const text = first.content[0].text
    const image = doc.content.find(block => block.type === 'image')?.attrs.src
    const page = await context.newPage()
    const ime = await context.newCDPSession(page)
    let intercepted = false, pageError = false, disconnected = false
    page.on('pageerror', () => { pageError = true })
    if (blocked) await page.route(new URL(image, baseURL).href, async route => {
      intercepted = true
      await gate.promise
      await route.continue()
    })
    const url = '/p/' + id
    if (scene === 'warm' || offline) {
      stage = 'warmup'
      await page.goto(url, {waitUntil:'domcontentloaded'})
      const target = page.locator('.tiptap[contenteditable=true] > p').first()
      await target.waitFor()
      if (image) await page.locator('.tiptap img').first().evaluate(img => img.decode())
      await cachedPage(page, saved, 0)
      if (offline) {
        // Chromium can still report navigator.onLine after an offline
        // reload. Require the app's own identity fetch to fail on the wire.
        page.on('requestfailed', request => {
          if (new URL(request.url()).pathname === '/api/me' &&
              request.failure()?.errorText === 'net::ERR_INTERNET_DISCONNECTED') disconnected = true
        })
        await context.setOffline(true)
        if (row.drafts) {
          stage = 'draft'
          await target.evaluate(p => {
            const {view} = p.parentElement.editor
            p.parentElement.editor.commands.setTextSelection(view.posAtDOM(p, 0))
            view.focus()
          })
          await page.keyboard.insertText('D')
          await page.waitForFunction(() => document.querySelector('.ws-status')?.textContent === '草稿已存本机')
          assert.equal(await target.textContent(), 'D' + text)
          await cachedPage(page, saved, 1)
        }
      }
    }
    stage = 'navigation'
    await page.addInitScript(observe, {id:first.attrs.id, text:(row.drafts ? 'D' : '') + text,
      blocks:row.blocks, image, switching, blocked})
    const options = {waitUntil:'commit'}
    if (switching) {
      await page.goto('/p/' + fixtures.trials[0].id, options)
      await page.locator('.tiptap[contenteditable=true] > p').first().waitFor()
      await page.locator('.ws-page-link').getByText(trial.title, {exact:true}).click()
    } else if (scene === 'warm' || offline) await page.reload(options)
    else await page.goto(url, options)
    stage = 'editable-paragraph'
    await page.waitForFunction(() => window.longdoc?.readyMs !== undefined)
    if (offline) {
      stage = 'offline-reload'
      assert(disconnected && await page.evaluate(() => !!navigator.serviceWorker?.controller))
    }
    stage = 'composition'
    await ime.send('Input.imeSetComposition', {text:'pin', selectionStart:3, selectionEnd:3})
    await ime.send('Input.insertText', {text:'拼'})
    stage = 'commit'
    assert(await page.evaluate(() => longdoc.check() && longdoc.editableMs !== undefined))
    if (blocked) {
      stage = 'blocked-image'
      assert(intercepted && await page.evaluate(() => longdoc.imageMs === null && !document.querySelector('.tiptap img').complete))
      row.afterLines = await page.evaluate(() => longdoc.lines(document.querySelector('.tiptap > p')))
      assert.equal(row.afterLines, await page.evaluate(() => longdoc.firstLines + 1))
      gate.resolve()
    }
    stage = 'frames'
    await page.waitForFunction(() => longdoc.sample.times && longdoc.visibleMs !== undefined)
    stage = 'decode'
    if (image) await page.waitForFunction(() => longdoc.imageMs !== null || longdoc.broken)
    stage = 'status'
    await page.waitForFunction(status => document.querySelector('.ws-status')?.textContent === status,
      offline ? '草稿已存本机' : '已保存到服务器')
    if (!offline) {
      stage = 'readback-after-input'
      const committed = await api.get('/api/pages/' + id).then(json)
      const paragraph = committed.doc.content.find(p => p.attrs?.id === first.attrs.id)
      assert(committed.version > 1 && paragraph?.content.map(node => node.text).join('') === text + '拼')
    }
    stage = 'focus'
    const result = await page.evaluate(async () => {
      const frames = []
      for (let i=0; i<8; i++) frames.push(await new Promise(requestAnimationFrame))
      const {visibleMs, editableMs, commandMs, imageMs, firstLines:lines, sample, check, broken} = longdoc
      if (!check() || broken || sample.inputs !== 1 || sample.before !== 1) throw Error('input or image')
      return {visibleMs, editableMs, commandMs, imageMs, lines, ...sample.times,
        periods:frames.slice(1).map((v,i) => v - frames[i])}
    })
    const {periods, ...metrics} = result
    Object.assign(row, metrics, {refreshHz:1000 / quantile(periods, .5)})
    if (scene === 'warm') {
      stage = 'outline'
      row.jumpMs = await jumps(page, doc.content.filter(p => p.type === 'heading').map(p => p.attrs))
    }
    if (scene.startsWith('text-') || scene === 'mobile') row.typing = await typing(page, scene)
    stage = 'browser'
    assert(!pageError)
  } finally {
    gate.resolve()
    await context.close()
  }
}

async function main() {
  assert(baseURL && username && password && !process.env.LONGDOC_CASE)
  const scenes = scenarios(profile, process.env.LONGDOC_N)
  const api = await request.newContext({baseURL, extraHTTPHeaders:{origin:baseURL}})
  let browser
  try {
    stage = 'login'
    await api.post('/api/login',{data:{username,password}}).then(json)
    const fixtures = await prepare(api, scenes)
    stage = 'chromium'
    browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',
      args:['--no-sandbox','--disable-dev-shm-usage']})
    const desktop = {baseURL, storageState:await api.storageState(), viewport:{width:1440,height:900},
      locale:'zh-CN'}
    for (const trial of fixtures.trials) {
      const {scene, run, trial:index, characters, blocks, images} = trial
      const row = {scene, run, trial:index, characters, blocks, images, drafts:Number(scene === 'offline-draft'),
        pages:fixtures.pages, browser:browser.version(), visibleMs:null, editableMs:null, imageMs:null,
        beforeInput2RafMs:null, input2RafMs:null, status:'failed'}
      rows.push(row)
      try {
        await measure(browser, api, desktop, fixtures, trial, row)
        row.status = 'ok'
      } catch {
        row.reason = stage
      }
    }
    stage = 'validation'
    validateRun(rows, scenes)
    console.log('PASS longdoc', profile, new Set(scenes).size, 'scenes', rows.length, 'trials')
  } finally {
    await browser?.close()
    await api.dispose()
  }
}

// Only emit allow-listed phase names. Playwright errors can contain the
// page URL, credentials, content or serialized IndexedDB data.
try {
  await main()
} catch {
  process.exitCode = 1
  const failures = rows.filter(r => r.status === 'failed')
  if (!failures.length) rows.push({status:'failed',reason:stage})
  const reasons = new Set(failures.map(row => row.scene + '/' + row.reason))
  console.error('FAIL longdoc', stage, failures.length, 'failed trials', ...reasons)
} finally {
  await writeFile(join(output, 'longdoc.json'), JSON.stringify(rows, null, 2) + '\n')
}
