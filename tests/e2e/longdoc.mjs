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
import { isDeepStrictEqual } from 'node:util'
import { chromium, request } from 'playwright-core'
import { waitForAsync } from './timed-browser.mjs'
import { createManual } from './manual.mjs'
import {
  dimensions, expandManual, expectedSize, failureRows, finishTrial, makeTextDoc,
  quantile, saveMetrics, scenarios, sentDocument, trialDoc, validateRun,
} from './longdoc-samples.mjs'

const {E2E_ORIGIN:baseURL, E2E_USER:username, E2E_PASSWORD:password, LONGDOC_PROFILE:profile = 'smoke'} = process.env
const seed = 'longdoc-v1'
let rows = []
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

// Capture the native action and the first *transition* back to saved. Never
// use the initial label or a GET/poll completion as the acknowledgement.
function observeSave(action) {
  const trace = window.saveTrace = {events:[], actions:0}
  const status = document.querySelector('.ws-status')
  const saved = '已保存到服务器'
  if (status?.textContent !== saved) throw Error('initial status')
  window.__thinkflowSaveMark = event => trace.events.push(event)
  document.addEventListener(action, event => {
    if (!event.isTrusted) return
    if (action === 'keydown' && (!event.ctrlKey || event.key !== 'b')) return
    if (action === 'beforeinput' && event.data !== '校') return
    if (action !== 'click' && !event.target.matches('.tiptap')) return
    if (action === 'click' && event.target.closest('button')?.textContent !== '确认移动') return
    trace.actions++
    trace.inputAt = performance.now()
  }, true)
  let dirty = false
  new MutationObserver(() => {
    if (!trace.actions) return
    if (status.textContent !== saved) dirty = true
    else if (dirty) trace.uiAt ??= performance.now()
  }).observe(status, {childList:true, characterData:true, subtree:true})
}

// Make one trusted action per v1 page. Derive the expected v2 independently
// of the outgoing body, including the reordered image and table blocks.
async function performSave(page, scene, expected) {
  const blocks = expected.content
  const editor = page.locator('.ws-document .tiptap[contenteditable=true]')
  await editor.waitFor()
  if (scene === 'save-move') {
    const chapters = blocks.filter(n => n.type === 'heading' && n.attrs.level === 2)
    const [a,b,c] = chapters.slice(1,4).map(n => blocks.indexOf(n))
    blocks.splice(a,c-a,...blocks.slice(b,c),...blocks.slice(a,b))
    const outline = page.locator('[data-outline-id="' + chapters[1].attrs.id + '"]')
    await outline.hover()
    await outline.getByRole('button',{name:'移动整章',exact:true}).click()
    const dialog = page.getByRole('dialog',{name:'移动整章'})
    await dialog.getByLabel('目标章节').selectOption(chapters[2].attrs.id)
    const position = dialog.getByLabel('放置位置')
    const after = (await position.locator('option').allTextContents()).find(s => s.includes('后'))
    assert(after)
    await position.selectOption({label:after})
    await page.evaluate(observeSave, 'click')
    await dialog.getByRole('button',{name:'确认移动'}).click()
    return {action:'click', changed:1}
  }
  const table = scene === 'save-table'
  const typing = table || scene === 'save-200k'
  const changed = typing ? 1 : scene === 'save-all' ? blocks.length : Number(scene.slice(5))
  if (typing) {
    const paragraph = table ? blocks.find(n => n.type === 'table').content[0].content[0].content[0]
      : blocks.find(n => n.type === 'paragraph')
    paragraph.content[0].text += '校'
  } else {
    for (const p of blocks.slice(0,changed)) p.content[0].marks = [{type:'bold'}]
  }
  await editor.evaluate((root, {table, typing, changed}) => {
    const nodes = root.querySelectorAll(table ? 'td p' : ':scope > p')
    const {editor} = root, {view} = editor
    const last = nodes[changed-1]
    const end = view.posAtDOM(last, last.childNodes.length)
    editor.commands.setTextSelection(typing ? end : {from:view.posAtDOM(nodes[0],0), to:end})
    view.focus()
  }, {table, typing, changed})
  const action = typing ? 'beforeinput' : 'keydown'
  await page.evaluate(observeSave, action)
  if (typing) await page.keyboard.insertText('校')
  else await page.keyboard.press('Control+b')
  return {action, changed}
}

async function measureSave(page, api, saved, row) {
  stage = 'save-navigation'
  const path = '/api/pages/' + saved.id
  const puts = []
  page.on('request', req => {
    if (req.method() === 'PUT' && req.url().endsWith('/content')) puts.push(req)
  })
  await page.goto('/p/' + saved.id)
  const expected = structuredClone(saved.doc)
  stage = 'save-action'
  const action = await performSave(page, row.scene, expected)
  stage = 'save-ui'
  await page.waitForFunction(() => saveTrace.uiAt !== undefined, undefined, {timeout:15000})
  stage = 'save-readback'
  const result = await api.get(path).then(json)
  assert(result.id === saved.id && result.instanceId === saved.instanceId && result.version === 2)
  // Normalize only schema defaults (e.g. table cell spans). Require exact
  // equality of the sent document and the document read from the server.
  assert(await page.evaluate(({expected, actual}) => {
    const {schema} = document.querySelector('.ws-document .tiptap').editor
    const normalize = doc => JSON.stringify(schema.nodeFromJSON(doc).toJSON())
    return normalize(expected) === normalize(actual)
  }, {expected, actual:result.doc}))
  stage = 'save-request'
  assert(puts.length === 1 && new URL(puts[0].url()).pathname === path + '/content')
  const body = puts[0].postDataJSON()
  assert(body.key && body.baseVersion === 1 && body.baseInstanceId === saved.instanceId)
  assert(isDeepStrictEqual(sentDocument(saved.doc, body), result.doc))
  if (body.patch) assert(body.patch.paragraphs.length === action.changed)
  stage = 'save-timing'
  const {actions, inputAt, uiAt, events} = await page.evaluate(() => saveTrace)
  assert(actions === 1)
  const metrics = saveMetrics({inputAt, uiAt, events})
  assert(body.seq === events[0].seq)
  Object.assign(row, action, metrics, {inputAt, uiAt, events, puts:puts.length, version:result.version,
    request:body.patch ? 'patch' : 'full', bytes:puts[0].postDataBuffer().length})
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
    if (scene.startsWith('save-')) {
      await measureSave(page, api, saved, row)
      stage = 'browser'
      assert(!pageError)
      return
    }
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
  assert(baseURL && username && password)
  const scenes = scenarios(profile, process.env.LONGDOC_N, process.env.LONGDOC_CASE)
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
        pages:fixtures.pages, browser:browser.version(), status:'failed'}
      if (!scene.startsWith('save-')) Object.assign(row, {visibleMs:null, editableMs:null, imageMs:null,
        beforeInput2RafMs:null, input2RafMs:null})
      try {
        await measure(browser, api, desktop, fixtures, trial, row)
        rows.push(finishTrial(row))
      } catch {
        rows.push({...row, reason:stage})
      }
    }
    stage = 'validation'
    validateRun(rows, scenes)
    stage = 'cleanup'
    return new Set(scenes).size
  } finally {
    await Promise.all([browser?.close(), api.dispose()])
  }
}

// Only emit allow-listed phase names. Playwright errors can contain the
// page URL, credentials, content or serialized IndexedDB data. Filesystem
// errors may expose the output path.
try {
  const output = process.env.E2E_OUTPUT || await mkdtemp(join(tmpdir(), 'thinkflow-longdoc-'))
  await mkdir(output, {recursive:true})
  let sceneCount
  try {
    sceneCount = await main()
  } catch {
    process.exitCode = 1
    rows = failureRows(rows, stage)
    const failures = rows.filter(r => r.status === 'failed')
    const reasons = new Set(failures.map(row => row.scene ? row.scene + '/' + row.reason : row.reason))
    console.error('FAIL longdoc', stage, failures.length, 'failed trials', ...reasons)
  }
  await writeFile(join(output, 'longdoc.json'), JSON.stringify(rows, null, 2) + '\n')
  if (sceneCount) console.log('PASS longdoc', profile, sceneCount, 'scenes', rows.length, 'trials')
} catch {
  process.exitCode = 1
  console.error('FAIL longdoc artifact')
}
