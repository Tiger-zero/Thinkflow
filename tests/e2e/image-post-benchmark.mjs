// Run after image-benchmark.mjs on disposable loopback services and storage.
// Compare the pre-migration build, the 8 KiB build and the current build.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const { E2E_BASELINE_ORIGIN: original, E2E_LOCAL_ORIGIN: prior, E2E_ORIGIN: current,
  E2E_USER: username, E2E_PASSWORD: password, ASSET_DIR } = process.env
const servers = { original, prior, current }
assert(username && password && ASSET_DIR)
assert.equal(new Set(Object.values(servers)).size, 3)
for (const origin of Object.values(servers)) assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
const { inputs } = JSON.parse(await readFile(new URL('../../docs/image-upload-results.json', import.meta.url), 'utf8'))
const boundary = '----'+randomUUID()
const contentType = 'multipart/form-data; boundary='+boundary
const samples = []
for (const file of inputs.large) {
  const { name, sha256 } = file
  assert.match(sha256, /^[0-9a-f]{64}$/)
  assert.match(name, /^\d+\.(jpeg|png)$/)
  const data = await readFile(join(ASSET_DIR,sha256.slice(0,2),sha256.slice(2)))
  assert.equal(createHash('sha256').update(data).digest('hex'),sha256)
  const header = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: image/${name.split('.')[1]}\r\n\r\n`
  const body = Buffer.concat([Buffer.from(header),data,Buffer.from(`\r\n--${boundary}--\r\n`)])
  samples.push({ ...file, body })
}

const cookies = {}
for (const [build,url] of Object.entries(servers)) {
  const response = await fetch(url+'/api/login',{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({username,password})})
  assert.equal(response.status,200)
  cookies[build] = response.headers.get('set-cookie').split(';')[0]
  await response.text()
}

const [a,b,c] = Object.keys(servers)
const orders = [[a,b,c],[b,c,a],[c,a,b],[c,b,a],[b,a,c],[a,c,b]]
const rows = []
for (let i = -1; i < 24; i++) {
  const batch = {}
  for (const build of orders[Math.max(0,i)%orders.length]) {
    const start = performance.now()
    for (const file of samples) {
      const response = await fetch(servers[build]+'/api/assets',{method:'POST',redirect:'error',
        headers:{cookie:cookies[build],'Idempotency-Key':randomUUID(),'Content-Type':contentType},body:file.body})
      assert.equal(response.status,201)
      const asset = await response.json()
      assert.equal(asset.name,file.name)
      assert.equal(asset.width,build===a ? undefined : file.width)
      assert.equal(asset.height,build===a ? undefined : file.height)
    }
    batch[build] = +(performance.now()-start).toFixed(3)
  }
  if (i>=0) rows.push(batch)
}
console.log(JSON.stringify(rows))
