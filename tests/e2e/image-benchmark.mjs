// Use loopback production builds with a disposable account and storage.
// E2E_ORIGIN is required. Add E2E_BASELINE_ORIGIN and E2E_LOCAL_ORIGIN for comparison.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { diagram } from './manual.mjs'

const { E2E_BASELINE_ORIGIN, E2E_LOCAL_ORIGIN, E2E_ORIGIN, E2E_USER: username, E2E_PASSWORD: password } = process.env
const rounds = Number(process.env.E2E_ROUNDS || 6)
assert(username && password && E2E_ORIGIN && Number.isSafeInteger(rounds) && rounds > 0)
const builds = Object.entries({ baseline: E2E_BASELINE_ORIGIN, local: E2E_LOCAL_ORIGIN, candidate: E2E_ORIGIN })
  .filter(([,url]) => url).map(([name, baseURL]) => ({name, baseURL}))
for (const {baseURL} of builds) {
  const url = new URL(baseURL)
  assert(url.origin === baseURL && ['localhost','127.0.0.1','[::1]'].includes(url.hostname), '需要回环地址')
}
assert.equal(new Set(builds.map(t => t.baseURL)).size, builds.length)
const folder = await mkdtemp(join(tmpdir(), 'thinkflow-pictures-'))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
  args: ['--no-sandbox','--disable-dev-shm-usage'] })
const browserCDP = await browser.newBrowserCDPSession()
const round = ms => Math.round(ms*10)/10

async function samples() {
  async function file(name, data, width, height) {
    await writeFile(join(folder, name), data)
    return {name, width, height, bytes: data.length, sha256: hash(data)}
  }
  const page = await browser.newPage()
  const diagrams = [], large = []
  try {
    for (let i = 0; i < 30; i++) diagrams.push(await file('配图-' + (i+1) + '.png', diagram(i), 640, 272))
    if (process.argv.includes('--diagrams-only')) return {diagrams}
    for (const [width,height,format] of [[4032,3024,'jpeg'], [2560,1440,'png'], [3000,2000,'jpeg']]) {
      // Synthetic textures. Encode once, reuse the same disk files across all trials.
      const data = await page.evaluate(({width,height,format}) => {
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')
        const frame = ctx.createImageData(width,height)
        let seed = 8080
        for (let y = 0, i = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
            const value = format === 'png' ? ((x >> 6) ^ (y >> 5)) : seed >>> 26
            frame.data[i++] = (x >> 4) + value
            frame.data[i++] = (y >> 4) + value
            frame.data[i++] = ((x+y) >> 5) + value
            frame.data[i++] = 255
          }
        }
        ctx.putImageData(frame,0,0)
        return canvas.toDataURL('image/'+format,0.9).split(',')[1]
      }, {width,height,format})
      large.push(await file(width+'.'+format, Buffer.from(data,'base64'), width, height))
    }
  } finally { await page.close() }
  return {diagrams, large}
}

async function login(build) {
  const ctx = await browser.newContext({baseURL:build.baseURL})
  try {
    const response = await ctx.request.post('/api/login',{data:{username,password}})
    assert.equal(response.status(),200)
    build.storageState = await ctx.storageState()
  } finally { await ctx.close() }
}

// CDP V8 heap counters omit native image buffers. Sample the Linux renderer
// working set in a fresh context, separately from server-side allocations.
async function monitor() {
  const processes = async () => (await browserCDP.send('SystemInfo.getProcessInfo')).processInfo.filter(p=>p.type==='renderer')
  const start = await processes()
  const rss = async () => {
    const sizes = await Promise.all(start.map(async ({id}) => {
      const stat = await readFile('/proc/'+id+'/status','utf8').catch(()=>null)
      return Number(stat?.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0)
    }))
    return sizes.reduce((a,b)=>a+b,0)
  }
  const initial = await rss()
  let peak = initial, reading = false
  const timer = setInterval(async () => {
    if (reading) return
    reading = true
    peak = Math.max(peak,await rss())
    reading = false
  },10)
  return async () => {
    clearInterval(timer)
    const end = await processes()
    const cpu = start.reduce((total,p)=>total + ((end.find(q=>q.id===p.id)?.cpuTime ?? p.cpuTime) - p.cpuTime),0)
    return { rendererCPUms:round(cpu*1000), rssDeltaKiB:initial ? peak-initial : null }
  }
}

async function run(build, files, verifyBytes) {
  const context = await browser.newContext({baseURL:build.baseURL, storageState:build.storageState, serviceWorkers:'block'})
  const api = context.request
  const created = await api.post('/api/pages',{data:{title:'图片测量 '+randomUUID()}})
  assert.equal(created.status(),201)
  const {id} = await created.json()
  try {
    const page = await context.newPage()
    await page.goto('/p/'+id)
    await page.locator('.tiptap[contenteditable=true] p').first().click()
    await page.getByRole('button',{name:'插入图片',exact:true}).click()
    const input = page.getByLabel('选择上传文件')
    await input.evaluate((el,count) => {
      const editor = document.querySelector('.tiptap[contenteditable=true]')
      const bitmap = window.createImageBitmap
      let bitmapMs = 0, bitmaps = 0
      window.createImageBitmap = async (...args) => {
        bitmaps++
        const t = performance.now()
        try { return await bitmap(...args) }
        finally { bitmapMs += performance.now()-t }
      }
      window.batch = new Promise((resolve,reject) => {
        el.addEventListener('change', () => {
          const start = performance.now()
          const observer = new MutationObserver(() => {
            const images = Array.from(editor.querySelectorAll('img'))
            if (images.length !== count) return
            observer.disconnect()
            const insertMs = performance.now()-start
            const posts = performance.getEntriesByName(location.origin+'/api/assets').filter(e=>e.startTime>=start)
            // Force lazy images into the second measurement only. A faster
            // insertion should not just defer the same cost until display.
            Promise.all(images.map(img=>{ img.loading='eager'; return img.decode() })).then(() => {
              clearTimeout(timeout)
              resolve({insertMs, decodedMs:performance.now()-start, uploads:posts.length,
                postMs:posts.reduce((n,p)=>n+p.duration,0), bitmaps, bitmapMs,
                sizes:images.map(img=>[img.alt,img.naturalWidth,img.naturalHeight])})
            }, reject)
          })
          observer.observe(editor,{childList:true,subtree:true})
          const timeout = setTimeout(()=>reject(Error('图片未全部插入或解码')),30000)
        },{once:true,capture:true})
      })
    }, files.length)
    const stop = await monitor()
    let stats
    try {
      await input.setInputFiles(files.map(f=>join(folder,f.name)))
      stats = await page.evaluate(()=>window.batch)
    } finally {
      const resources = await stop()
      if (stats) Object.assign(stats,resources)
    }
    assert.equal(stats.uploads,files.length)
    const expected = files.map(f=>[f.name,f.width,f.height])
    assert.deepEqual(stats.sizes,expected)
    delete stats.sizes
    await page.locator('.editor-uploads').waitFor({state:'hidden'})
    await page.locator('.ws-status').getByText('已保存到服务器',{exact:true}).waitFor({state:'attached'})
    const {doc} = await (await api.get('/api/pages/'+id)).json()
    const images = doc.content.filter(n=>n.type==='image').map(n=>n.attrs)
    assert.deepEqual(images.map(n=>[n.alt,n.width,n.height]),expected)
    if (verifyBytes) {
      for (const [index, img] of images.entries()) {
        const asset = await api.get(img.src)
        assert.equal(asset.status(),200)
        assert.equal(hash(await asset.body()),files[index].sha256)
      }
    }
    return Object.fromEntries(Object.entries(stats).map(([k,v])=>[k,v==null?null:round(v)]))
  } finally {
    try { assert((await api.delete('/api/pages/'+id)).ok()) }
    finally { await context.close() }
  }
}

try {
  const inputs = await samples()
  const [a,b,c] = builds
  const orders = c ? [[a,b,c],[b,c,a],[c,a,b],[c,b,a],[b,a,c],[a,c,b]] : b ? [[a,b],[b,a]] : [[a]]
  const rows = []
  for (const build of builds) await login(build)
  for (let i = -1; i < rounds; i++) {
    for (const [scenario,files] of Object.entries(inputs)) {
      for (const build of orders[Math.max(0,i)%orders.length]) {
        const row = {iteration:i+1,scenario,build:build.name,...await run(build,files,i===-1)}
        console.error(JSON.stringify(row))
        if (i>=0) rows.push(row)
      }
    }
  }
  console.log(JSON.stringify({chromium:browser.version(),rounds,inputs,rows}))
} finally {
  await browser.close()
  await rm(folder,{recursive:true,force:true})
}
