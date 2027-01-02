# Thinkflow 技术栈与系统架构

Thinkflow 是面向个人写作、知识管理和 NAS 私有部署的长文档工作区。浏览器用 **React 与 Tiptap** 编辑文档，**Go** 提供网页和 API，**PostgreSQL** 保存页面、历史版本和检索数据。图片、附件与整站备份存放在 NAS 文件系统中。

## 1. 部署架构

默认的 [Compose 模板](../compose.yaml) 启动三个容器，只向宿主机发布应用端口 `8923`。前端构建产物嵌入 Go 可执行文件，协作服务在容器内运行 Node.js，无需 Redis。

```text
浏览器
├── React 工作区与 Tiptap 编辑器
├── IndexedDB 保存本机草稿和待上传文件
└── Service Worker 缓存应用静态资源
       │
       │ 同源 HTTP 与 WebSocket，NAS 端口 8923 映射到容器端口 8080
       ▼
app 容器 · Go 服务
├── 提供网页、登录认证和 /api/ 接口
├── /api/live/socket 转发至 collaboration 容器的 1234 端口
│   └── Hocuspocus 管理连接与光标，通过 Go 校验权限和持久化
├── 经 Compose 内部网络访问 postgres 容器
│   └── PostgreSQL 18.7 保存页面、版本、块索引和附件元数据
└── 读写 NAS 挂载目录
    ├── /data/assets   图片与附件
    └── /backups       整站备份
```

| 服务 | 默认镜像 | 默认持久化目录（宿主机） |
| --- | --- | --- |
| `app` | [`tiger2896/new_level:latest`](https://hub.docker.com/r/tiger2896/new_level) | `./data/app/assets`、`./data/app/backups` |
| `collaboration` | [`tiger2896/new_level:collaboration`](https://hub.docker.com/r/tiger2896/new_level/tags?name=collaboration) | 无，正文与协作状态由 Go 存入 PostgreSQL |
| `postgres` | [`tiger2896/new_level:postgres-18.7`](https://hub.docker.com/r/tiger2896/new_level/tags?name=postgres-18.7) | `./data/pgdata` |

[应用镜像](../Dockerfile)基于 Debian Slim，包含嵌入前端资源的 Go 程序和 PostgreSQL 18.7 客户端。应用准备好目录权限后切换到普通账号。[协作镜像](../collaboration/Dockerfile)使用 Node.js 24，以非 root 用户运行 Hocuspocus。

三个镜像可以独立更新。要[复现某次发布](release.md#如何复现一次发布)，请使用对应 GitHub Actions 生成的 `thinkflow-compose`，其中记录了各服务的来源标签和镜像摘要。目录权限、密码配置与恢复步骤见 [NAS 部署手册](deploy.md)。

## 2. 技术选型

| 模块 | 技术与版本 | 在 Thinkflow 中的职责 |
| --- | --- | --- |
| 工作区 | React 19.3.1、TypeScript 5.9.3 | 页面树、搜索、模板、版本历史与设置 |
| 编辑器 | Tiptap 3.35.1、ProseMirror | 结构化文档、选区、编辑事务、撤销与重做 |
| 界面 | 原生 CSS、SVG | 响应式布局、工具栏、图标和阅读视图 |
| 附件阅读 | PDF.js 6.5.438、Canvas、TextDecoder | 本地按页渲染 PDF 和只读 UTF-8 文本 |
| 图片检索 | Tesseract.js 7.0.0、Web Worker、WebAssembly | 按需从本站加载简体中文和英文模型，作者确认后保存私有检索文本 |
| 图表预览 | Mermaid 11.17.2 | 由应用分发静态资源，浏览器沙箱按需渲染流程图与时序图 |
| 实时协作 | Tiptap Collaboration、Yjs 13、Hocuspocus 4、Node.js 24 | 正文并发合并，WebSocket 推送编辑、光标及选区 |
| 前端构建 | Node.js 24、Vite 7.3.8 | 开发服务器、按需加载与生产打包 |
| 后端 | Go 1.26、标准库 `net/http`、`embed` | HTTP 路由、业务逻辑、静态资源和数据库迁移文件 |
| 身份认证 | Argon2id、服务端会话 | 密码哈希与登录状态管理 |
| 数据访问 | pgx v5.14.0 | Go 与 PostgreSQL 之间的连接、查询与事务 |
| 数据存储 | PostgreSQL 18.7、JSONB | 页面层级、文档快照、附件元数据、段落引用与待办索引、评论和表单 |
| 中文检索 | `pg_trgm`、GIN 索引、`strpos` | 搜索页名、块正文和作者已确认的图片文字，定位到匹配内容 |
| 本机存储 | IndexedDB、localStorage、Service Worker | 草稿、待上传文件、显示偏好、独立的只读离线副本和静态资源缓存 |
| 文档交换 | Go archive/zip、Goldmark、mdast、micromark、GFM、fflate 0.8.3 | 服务端校验和导入、已保存页面导出、本机预览及草稿导出 |
| 备份与恢复 | PostgreSQL 18.7 的 `pg_dump`、`pg_restore` | 数据库导出、恢复，配合附件文件完成整站备份 |
| 测试 | Go Test、Node.js 测试运行器、Playwright Core 1.65.1、Python unittest | 服务端与数据库测试、编辑器单测、浏览器回归、发布脚本验证 |
| 构建与发布 | Docker Buildx、Compose v2、GitHub Actions、crane、Docker Hub | 按服务构建，在 `linux/amd64` 与 `linux/arm64` 上原生测试，校验摘要后合并已测试的 OCI 镜像清单 |

前端依赖的锁定版本见 [package-lock.json](../package-lock.json)，Go 依赖见 [go.mod](../go.mod)。构建环境和生产镜像以 [Dockerfile](../Dockerfile) 为准。

## 3. 一次编辑如何保存和找回

**普通页面**

1. **编辑正文。** Tiptap 使用 ProseMirror 文档树组织标题、段落、列表和表格。每个内容块都有独立 UUID，移动章节后仍可通过块链接定位。
2. **暂存草稿。** 浏览器将本机草稿和编辑记录写入 IndexedDB。列表和表格中的普通输入按段落记录，结构变化按最终文档核对。网络中断时，可继续编辑已缓存的页面。待上传文件单独暂存。
3. **提交版本。** 仅修改少量已有顶层段落时，浏览器发送变更段落及原块 ID。结构变化和嵌套编辑提交整页。跨页待办只发送目标 ID 和选中的字段。Go 在同一事务中核对站点实例、基线版本和幂等键，应用变更并保存完整历史。
4. **持久化与检索。** `pages` 保存页面层级与当前版本号，`page_versions.doc` 保存 JSONB 快照，`blocks` 保存块 ID、顺序、类型和可检索文本。三个及以上字符的查询可利用三元组索引，一两个字符的查询使用子串匹配。
5. **确认与重试。** 保存提示独立订阅状态。回执丢失后重试时，若服务器已有更新且本机没有新输入，编辑器显示最新正文。若有新输入，保留草稿并提示对照。版本冲突时可合并或另存。
6. **恢复数据。** 单页误改可从[版本历史](deploy.md#历史版本保留)找回。[整站备份](deploy.md#3-创建第一次整站备份)包含已提交的正文和附件，不含登录会话和本机草稿。整站恢复后需重新登录，其他实例的草稿和缺少实例标识的草稿需对照合并或另存。

**读写分享页面**

[浏览器](../web/live.tsx)按连接申请一次性票据，将输入合并成短批次发送。[协作服务](../collaboration/server.mjs)在独立文档上应用更新，交给 [Go](../server/live_state.go) 重新核对授权、块 ID、附件范围和递增序号。PostgreSQL 的 `live_storage` 保存基础快照和已确认的增量，`live_documents` 视图提供最新完整 Yjs 状态和待归档正文。提交成功后才同步给其他参与者，空闲时将正文归入版本历史。光标和选区只存在于当前会话。详见[实时协作](realtime.md)。

### 实时页面目录的存储示例

在正文键入 `/toc` 后按回车，编辑器会插入一个目录块。以下示例包含目录和一个一级标题。

```json
{
  "type": "doc",
  "content": [
    {
      "type": "tableOfContents",
      "attrs": { "id": "7cce9311-a040-4dab-a6cf-f362d1809076" }
    },
    {
      "type": "heading",
      "attrs": { "id": "2fdfbacc-c958-4717-b7c9-ef6607311b29", "level": 1 },
      "content": [{ "type": "text", "text": "出发前的准备" }]
    }
  ]
}
```

目录块只保存自己的 ID。编辑器根据本页顶层标题生成目录，标题改名、换级或移动时同步刷新。自动编号由浏览器渲染，开关保存在本机，编号不会进入正文、搜索索引或导出文件。

### 定位、附件与导出

- **大纲与检索**　大纲通过二分查找定位当前标题。需要重建块定位和搜索索引时，在部署目录执行 `docker compose exec app thinkflow reindex`。
- **上传与恢复**　多批文件按顺序上传，单个文件失败后可以单独重试，后续文件继续处理。回收站恢复页面时优先使用原位置，同级页面遇到排序冲突时依次顺延。
- **最近图片**　Go 在鉴权后按需生成最长边 320 像素的缩略图，只在内存中缓存。插入、放大、识别文字和导出仍使用原图。
- **多页资料包**　在线导出已保存页面时，浏览器生成 HTML，Go 校验页面和附件归属并流式打包。未保存草稿、离线导出和超过请求上限的目录由浏览器打包，所选子页和附件需可读取。详见[页面树资料包](exchange.md#页面树资料包)。

## 4. 代码与文档入口

| 想了解的内容 | 入口 |
| --- | --- |
| 页面管理和搜索 | [工作区](../web/Workspace.tsx) · [搜索界面](../web/Search.tsx) · [服务端检索](../server/search.go) |
| 块模型和快捷输入 | [编辑器](../web/Editor.tsx) · [节点定义](../web/editor/schema.ts) · [命令表](../web/editor/commands.ts) · [图文指南](shortcuts.md) |
| 草稿和离线访问 | [浏览器数据层](../web/data.ts) · [静态资源缓存](../public/sw.js) |
| API 和持久化 | [HTTP 路由](../server/http.go) · [文档校验](../server/document.go) · [数据库表和索引](../migrations/001_thinkflow.sql) |
| 文件、导入导出和备份 | [附件服务](../server/assets.go) · [文档交换说明](exchange.md) · [备份与恢复](deploy.md) |
| 分享与协作 | [协作与断线恢复](realtime.md) · [功能对照和权限范围](wolai-feature-map.md) |
| 构建、测试和发布 | [开发历程与验收](development.md) · [构建与发布](release.md) · [发布工作流](../.github/workflows/dockerhub.yml) |
