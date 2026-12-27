# S0 实施计划 · 复制内容时保持正确的链接目标

> 开发执行者可使用 `superpowers:subagent-driven-development` 或 `superpowers:executing-plans` 按任务执行，逐项勾选验收结果。

**目标**　复制内容时，仅重写副本内部指向同一来源页的块链接，保留跨页、站外和副本范围外的原目标。

**架构**　把地址识别与块 ID 重映射抽成无副作用的 TypeScript 函数。块复制、草稿另存和文件交换分别提供来源上下文，继续使用各自的 ID 生成、合法性校验和持久化逻辑。

**技术栈**　Node.js 24、TypeScript 5.9、Tiptap 3.35.1、ProseMirror、Go 1.26。沿用 Node 测试、Vite 和现有浏览器脚本，无需新增依赖。

**需求依据**　[功能对照与开发路线](../../thinkflow-wolai-roadmap.md) 中的 S0、S2a，以及 [文档交换约定](../../exchange.md)。代码基线为 `60c8f59`。S0 已在云端工作分支 `work` 完成。复现说明以基线版本为准。

## 实施与验收记录

| 提交 | 改动 | 验收结果 |
|---|---|---|
| `2a4f5b7` | [共享链接函数](../../../web/links.ts) 与块复制 | 基线将同 ID 外链错误改为裸锚点。修复后，菜单副本、一次撤销、跨标签复制、原生剪切和刷新读回均通过。 |
| `7cb01fd` | 冲突另存与找回其他草稿 | 复现同源绝对链接仍指向旧页。修复后，同实例链接随副本更新，模拟恢复后的实例保留原绝对地址。保存安全浏览器测试 8 项通过。 |
| `20bfd9d` | Markdown、ZIP 和编辑器点击定位 | 复现查询参数丢失、包外目标误改和旧包来源误判。修复后，通过跨站回源、嵌套块、旧附件大小写和无效清单检查。 |

生产构建已通过 `npm run build` 和 `go build -tags production -trimpath`。Node 测试 21 项通过。独立 PostgreSQL 18.7 临时库中启用搜索计划测试，Go 顶层测试 21 项通过，均无跳过。Chromium 156 的完整工作流 13 项通过，另已验证图文混合粘贴、中文输入、离线重载、Markdown 和 ZIP 导入后点击定位。

云端浏览器限制直接打开本地文件，便携 HTML 使用仅允许回环地址的服务验证。5 万字、100 个标题、30 张图片全部读回，外部请求为零。未运行远程 CI、其他浏览器或 NAS 实机测试。临时服务已停止。

## 全局约束

- 链接识别不授予访问权限。保留 `validHref`、`safeLink` 和 Go `validLink` 的校验。显示为外部链接时仍要通过原有安全检查。
- 不改变保存协议、草稿键、数据库结构、旧版本正文或 ZIP 清单版本。不批量改写历史。未确认来源时，不把带站点或页路径的链接改成本页锚点。
- 复制生成新块 ID，移动保留原 ID，剪切保留原有碰撞检查。普通块副本保留附件 ID，ZIP 导入单独映射附件。
- 编辑器热路径只依赖轻量函数，不能从 `portable.ts` 导入压缩、Markdown 解析或 React 依赖。Node 原生测试使用的模块路径应能直接解析。

## 审查重点

| 风险 | 预期结果 | 对应任务 |
|---|---|---|
| 外站和源页路径相同，甚至块 ID 也相同 | 保持完整外链，协议和非默认端口也参与同源比较 | 1、3 |
| 同站另一页恰好带相同的片段，或同页指向复制范围外 | 目标不变，不能单靠尾部匹配 | 1 |
| 系统剪贴板不含可信来源 | 保留显式页地址，不把当前粘贴页冒充来源页 | 1 |
| 另存时使用从菜单复制的同源绝对地址 | 来源、目标均可确认时跳到副本里的新块 | 2 |
| 跨站 ZIP 混有页内锚点、源站其他页面和附件 | 包内链接按新 ID 重映射，包外依旧回源，附件按清单处理 | 3 |

---

## 复现与正确结果

[块操作](../../../web/Editor.tsx#L535) 和 [原生粘贴](../../../web/editor/schema.ts#L91) 调用 [duplicateFragment](../../../web/editor/sections.ts#L177)。当前函数用 `lastIndexOf('#b-')` 取后缀，只要映射表包含该 ID 就把整个地址换成新锚点。现有 [编辑器测试](../../../tests/editor.test.mjs#L64) 只有内部正例。[Markdown 测试](../../../tests/exchange.test.mjs#L102) 已有可借鉴的站点、端口与跨页反例。

云端 Node 内存实验中，段落 ID 为 `11111111-1111-4111-8111-111111111111`，其文字指向另一站点不同页面，网址末尾带同一段落 ID。调用现有函数后，原绝对链接变成 `#b-新ID`。只替换末尾为片段外 ID，原链接保留。该实验只证明函数行为，尚未在浏览器端复现。

设已知来源为 `https://nas.example:8923/p/P`，`P`、`Q` 是不同页面，`A` 复制为 `A2`，`B` 未被复制。表内字母仅作 UUID 占位。

| 输入 | 复制结果 | 判断 |
|---|---|---|
| `#b-A` | `#b-A2` | 片段内自指 |
| `/p/P#b-A` 或同源绝对写法 | `#b-A2` | 已确认源页和目标块 |
| `/p/Q#b-A` | 原地址 | 不同页 |
| `https://nas.example/p/P#b-A` | 原地址 | 有效端口不同 |
| `https://other.example/p/P#b-A` | 原地址 | 不同站点 |
| `/p/P#b-B`、`/p/P`、带查询参数的绝对地址 | 原地址 | 片段外、整页或包含额外语义 |
| 来源未知的 `/p/P#b-A` | 原地址 | 无法确认页面。只在显式片段内处理裸锚点 |
| `/api/assets/A` | 交给已有附件逻辑 | 块 ID 映射不处理资产地址 |

### 任务 1　修复块复制，保留原生剪切和移动

**新建**　`web/links.ts`。**修改**　`web/editor/sections.ts`、`web/editor/schema.ts`、`web/Editor.tsx`、`web/Workspace.tsx`。**测试**　`tests/editor.test.mjs`。

建议公开接口如下。来源由调用方显式提供，解析函数本身不读取地址栏。

```ts
type LinkSource = { pageId?: string, origin?: string }
function remapCopiedHref(
  href: string, ids: ReadonlyMap<string, string>, source: LinkSource
): string
function duplicateFragment(
  fragment: Fragment, source?: LinkSource
): Fragment
```

- [x] **先写反例。** 在现有测试的 `schema`、`Fragment` 和 `duplicateFragment` 环境内加入以下测试。保留旧正例的“副本内互链”和“附件 ID 未变”断言，把示例 `manual`、`control` 换成有效 UUID 并传明来源页。

```js
test('跨站同块 ID 不改写，源页内部目标随副本移动', () => {
  const pageId = '22222222-2222-4222-8222-222222222222'
  const id = '11111111-1111-4111-8111-111111111111'
  const origin = 'https://nas.example:8923'
  const local = '/p/' + pageId + '#b-' + id
  const outside = 'https://other.example' + local
  for (const href of [outside, local, origin + local]) {
    const mark = schema.mark('link', { href })
    const p = schema.node('paragraph', { id }, schema.text('原文', [mark]))
    const copy = duplicateFragment(Fragment.from(p), { pageId, origin }).firstChild
    assert.notEqual(copy.attrs.id, id)
    assert.equal(copy.firstChild.marks[0].attrs.href,
      href === outside ? outside : '#b-' + copy.attrs.id)
  }
})
```

- [x] 运行 `node --test --test-name-pattern='跨站同块' tests/editor.test.mjs`。旧代码应失败在外链被改成 `#b-…`，不能因导入、夹具或运行时错误而算作复现。
- [x] 加入上表剩余反例，覆盖无来源、同站另一页、不同协议和端口、片段外目标、非链接标记。用有效 UUID，并保留“格式无效时保持原值交给既有校验”的用例。
- [x] 实现 `remapCopiedHref`。先识别严格的裸锚点和规范页路径，绝对地址用 URL 解析并比较 origin。拒绝把带凭据、查询参数、路径前缀或非规范路由的地址折叠为锚点。路径区分大小写，UUID 按既有规则比较，映射输出使用真实新 ID。映射表仍在遍历片段时一次建立。
- [x] 在 `Workspace` 将活动页 ID 显式传给 `Editor`，块菜单调用传 `{pageId, origin: location.origin}`。原生剪贴板无可靠源页时传空上下文。保留 `ManuscriptID` 中移动、剪切、冲突分支以及 Slice 的开合深度。
- [x] 运行 `node --test tests/editor.test.mjs` 和 `npm run build`。全部测试通过，特别核对整章撤销、嵌套段落重放和原始正文未变。独立提交本次修复。

### 任务 2　让草稿另存使用同一规则

**修改**　`web/data.ts`、`web/Workspace.tsx`。**测试**　`tests/e2e/save-safety.mjs`，纯函数用例复用任务 1。建议将 `copyDoc(doc: Doc, source: LinkSource): Doc` 接到同一映射函数。

- [x] 在已有“将草稿另存为新页”流程中构造两个内部写法和一条站外地址。记录原始目标，并确认旧实现只重写相对地址。先运行 `node tests/e2e/save-safety.mjs`，新增的同源绝对地址断言应失败。
- [x] 使用 [现有两遍遍历](../../../web/data.ts#L456)，第一遍建立 ID 映射，第二遍按任务 1 的接口处理链接。两处另存入口均传入草稿所属页，核对旧实例或来源不明的草稿，不能自动认作当前站点的绝对地址。
- [x] 在隔离环境重跑上述脚本及 `npm test`。验证同页内部目标改到副本、外部目标未变。请求期间继续输入，原稿最新内容仍在，不得提前清草稿。独立提交另存路径。

### 任务 3　让交换路径共享判定，保留格式差异

**修改**　`web/portable.ts`、`web/links.ts`。**测试**　`tests/exchange.test.mjs`、`tests/e2e/exchange.mjs`。仅提取共有的页面目标识别步骤。ZIP 的附件映射、跨站地址还原、`#document` 特例与 Markdown 的锚点降级各自保留。

- [x] 在现有交换测试加同站非默认端口、带查询字符串的绝对链接、旧站跨页链接及副本外 ID。先跑 `node --test tests/exchange.test.mjs`。当前 `normalizeHref` 对同源地址只取 pathname 和 hash，带查询参数的合法外部写法应暴露语义丢失。确认现有跨站用例仍通过。
- [x] 提取 `sourceBlockId(href: string, source: LinkSource): string | undefined`，供 `remapCopiedHref` 和交换路径复用。明确区分**包的原始站点**与**本次导入站点**。清单里的 origin 只参与相对地址解释，不能据此请求外站、认证或跳过安全校验。
- [x] 保留现有入口的输出契约。Markdown 导出时还未分配新 ID，先保留本页锚点，再由重读映射。ZIP 使用已验证清单和新 ID 表。不得把字符串拼接当作目标解析，单独测试带查询参数的路径不会被错误归入包内。
- [x] 运行 `npm test`、`npm run build`、`go test -count=1 ./...` 及 `node tests/e2e/exchange.mjs`。确认 Go 文档校验、ZIP 资源校验、原始 HTML 转义、Markdown 往返、跨站回源均通过。独立提交交换路径。

## 放行与回退

浏览器检查使用独立构建、测试账号及临时卷，环境变量与入口见 [README](../../../README.md)。数据库检查需要独立 `TEST_DATABASE_URL`，核对跳过项。用 `node tests/e2e/workflow.mjs` 做真实跨段复制和离线重载，再人工确认不同标签间复制、原生剪切、菜单副本、原文撤销和导出后点击目标。

三个任务按顺序合入。若交换路径异常，可单独撤回任务 3，保留任务 1、2。若来源判定不可靠，先保留显式 URL，暂停新增引用入口。不要恢复整站、清浏览器草稿或自动改写已有快照。已经丢失原始外链的内容需对照历史版本人工确认。
