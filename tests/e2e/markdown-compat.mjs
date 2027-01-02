// Run against a disposable local service. Compare the online and offline
// implementations by meaning, not by Markdown punctuation or generated IDs.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'vite'
import { request } from 'playwright-core'

const { E2E_ORIGIN: baseURL, E2E_USER: username, E2E_PASSWORD: password } = process.env
assert(username && password && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(baseURL).hostname))
const vite = await createServer({ configFile: false, logLevel: 'silent', server: { middlewareMode: true, hmr: false },
  appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] } })
const { readMarkdown, textOf } = await vite.ssrLoadModule('/web/markdown.ts')
const { checkDoc, pageMarkdown } = await vite.ssrLoadModule('/web/portable.ts')
const api = await request.newContext({ baseURL, extraHTTPHeaders: { origin: baseURL } })
const pages = []

// Ignore text segmentation and mark ordering while checking every formatted
// run, hierarchy, list start, heading level, code language and anchor target.
function canonical(doc) {
  checkDoc(doc)
  const ids = new Map()
  function index(n) {
    if (n.attrs?.id) {
      assert(!ids.has(n.attrs.id))
      ids.set(n.attrs.id, String(ids.size))
    }
    n.content?.forEach(index)
  }
  index(doc)
  function walk(n) {
    const attrs = { ...n.attrs }
    delete attrs.id
    const marks = (n.marks || []).map(m => {
      let href = m.attrs?.href
      if (href?.startsWith('#b-') && ids.has(href.slice(3))) href = '#' + ids.get(href.slice(3))
      return href ? m.type + '=' + href : m.type
    }).sort()
    const content = []
    for (const child of n.content || []) {
      const next = walk(child), prev = content.at(-1)
      if (prev?.type === 'text' && next.type === 'text' && prev.style === next.style) prev.text += next.text
      else content.push(next)
    }
    return { type: n.type, attrs, text: n.text, style: JSON.stringify(marks), content }
  }
  return walk(doc)
}

async function importMD(source, title) {
  const { doc, warnings } = readMarkdown(source)
  const preview = { blocks: doc.content.length, warnings,
    excerpt: Array.from(doc.content.slice(0, 4).map(textOf).join(' ')).slice(0, 180).join('') }
  const response = await api.post('/api/pages/import.md', {
    headers: { 'Idempotency-Key': randomUUID() },
    multipart: { title, preview: JSON.stringify(preview),
      file: { name: '测试.md', mimeType: 'text/markdown', buffer: Buffer.from(source) } },
  })
  assert.equal(response.status(), 201, title + ' ' + await response.text())
  const { id } = await response.json()
  pages.push(id)
  const saved = await (await api.get('/api/pages/' + id)).json()
  assert.equal(saved.version, 1)
  assert.deepEqual(canonical(saved.doc), canonical(doc))
  return saved
}

const anchor = randomUUID()
const cases = {
  结构: '# 文稿\n\n## 章\n\n中文正文。\n下一行  \n强制换行\n\n---\n\n> 引用\n>\n> - 子项\n> - 第二项',
  列表: '3. 有序甲\n4. 有序乙\n   - 嵌套项\n\n- [x] 已办\n- [ ] 待办\n- 普通',
  行内: '中文 **粗体**与*斜体*、~~删除~~、`M3` 和 [链接](https://example.org/a?b=1&x=2)。',
  混合标记: '**甲 *乙* 丙** 和 [开头**链接**结尾](https://example.org)\n\n**前 `M3` 后**',
  表格: '| 列一 | 列二 |\n| --- | --- |\n| **甲** | `a\\|b` |\n| 乙 | 文字\\|说明 |',
  代码: '````ts\nconst n = "```";\nreturn 3\n````\n\n行内 ``abc`d``。',
  转义: '中文 &amp; &#x4e2d; \\*字面星号\\* &lt;code&gt;\n\n1\\. 普通文字\n\n\\- 仍是普通文字',
  锚点: '<a id="b-' + anchor + '"></a>\n\n## 一节\n\n[返回**本节**](#b-' + anchor + ')',
  过滤: '[![Build](https://example.org/status.png)](https://example.org/build)\n\n[文档][ref] 与 [标签](./relative.md)\n\n[ref]: https://example.org/book\n\n<script>alert(1)</script>',
  自动链接: '访问 https://example.org/handbook?a=b&c=d 或 <test@example.org>\n\n[邮件](mailto:someone@example.com)',
  相邻强调: '**粗体***斜体*与***叠加***。\n\n**前**[**中**](https://example.org)**后**',
  中英文: '中文**重要**样例 A_B_C + 2 \\* 3，使用 C++。\n\n段落 **文本。** 下一段。',
  特殊空白: '正文中保留空格 &amp; \\* 星号\n\n> 第一行\n> 第二行\n\n    code()',
  标题与转义: '标题\n===\n\n[地址](https://example.org/a(b)c) 和 [网址](https://example.org/100%25)',
  安全: '[标签](javascript:alert) 与 [原文](data:text/plain,test) 和 [格式](https://example.org/100%)',
  中文标点强调: '&#x7532;**。**&#x4E59;',
  缩进表格: '  | 甲 | 乙 |\n  | --- | --- |\n  | 丙 | 丁 |',
  目录: '[toc]\n\n## 章节\n\n\\[toc] 文字\n\n[TOC]',
  复杂脚注: '正文[^a]。\n\n[^a]: 安装**要求** `29℃`\n\n    ```txt\n    目标温度 26℃\n    ```',
  脚注: '正文[^b]\n\n[^a]: 资料\n\n[^b]: 备注',
  未引用脚注: '文章\n\n[^a]: 资料',
  空文件: '',
  换行: '\uFEFF# 指南\r\n\r\n首行\r\n下一行  \r\n硬换行\r\n\r\n```js\r\nvar a=1;\r\n```',
  不齐整表格: '| 甲 | 乙 |\n| --- | --- |\n| 丙 | 丁 | 戊 |\n| 己 |',
  转义网址: '标题 https\\://example.org/news?a=b\\&c=d 与 www\\.example.org 和 test\\@example.org',
  中文网址: 'https://example.org/中文_a?x=b&c=d\n\nhttps\\://example.org/中文\\_a?x=b\\&c=d\n\nuser\\@example.org',
  网页地址: 'https://example.org/a_b?x=y&next=1\n\nwww.example.org\n\ntest@example.org',
  换行任务: '- [x] 任务链接 [手册](https://example.org)\n  补充\n  - [ ] 子任务',
  中文代码: '```中文\n内容\n```',
  带括号自动链接: '<https://example.org/a(b)c?x=1&y=2>',
}

try {
  assert((await api.post('/api/login', { data: { username, password } })).ok())
  // This punctuated pair becomes one URL with malformed userinfo in
  // the legacy parser. Go must request confirmation before dropping it.
  const adjacent = 'www\\.example.org，test\\@example.org'
  const { doc, warnings } = readMarkdown(adjacent)
  const preview = { blocks: 1, excerpt: textOf(doc), warnings }
  const key = randomUUID()
  const submit = summary => api.post('/api/pages/import.md', {
    headers: { 'Idempotency-Key': key },
    multipart: { title: '相邻网址和邮箱', preview: JSON.stringify(summary),
      file: { name: '链接.md', mimeType: 'text/markdown', buffer: Buffer.from(adjacent) } },
  })
  const conflict = await submit(preview)
  assert.equal(conflict.status(), 409)
  const revised = (await conflict.json()).preview
  assert.equal(revised.excerpt, preview.excerpt)
  assert.deepEqual(revised.warnings, ['相对或不支持的链接保留了标签文字，未导入目标。'])
  const retry = await submit(revised)
  assert.equal(retry.status(), 201)
  const { id } = await retry.json()
  pages.push(id)
  const saved = (await (await api.get('/api/pages/' + id)).json()).doc
  assert.equal(textOf(saved), preview.excerpt)
  assert(saved.content[0].content.every(n => !n.marks?.length))
  console.log('PASS 相邻网址和邮箱需重新确认')

  let failed = 0
  for (const [name, source] of Object.entries(cases)) {
    try {
      const page = await importMD(source, name)
      const response = await api.get('/api/pages/' + page.id + '/export.md?version=1&instanceId=' + page.instanceId)
      assert.equal(response.status(), 200)
      const online = await response.text()
      const offline = pageMarkdown(page.doc, page.id, baseURL)
      assert.deepEqual(JSON.parse(decodeURIComponent(response.headers()['x-markdown-warnings'])), offline.warnings)
      const expected = canonical(readMarkdown(offline.markdown).doc)
      await importMD(offline.markdown, name + '-本机生成')
      assert.deepEqual(canonical(readMarkdown(online).doc), expected)
      const roundtrip = await importMD(online, name + '-回读')
      assert.deepEqual(canonical(roundtrip.doc), expected)
      console.log('PASS', name)
    } catch (e) {
      failed++
      console.error('FAIL', name, e.message.slice(0, 1300))
    }
  }
  assert.equal(failed, 0)
} finally {
  try {
    for (const id of pages) assert((await api.delete('/api/pages/' + id)).ok())
  } finally {
    await api.dispose()
    await vite.close()
  }
}
