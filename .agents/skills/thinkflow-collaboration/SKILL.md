---
name: thinkflow-collaboration
description: "处理 Thinkflow 逐字同步、多人光标、协作撤销、断线重连后重复或丢字、协作服务重启、分享失权及历史恢复后的旧连接写入。修改或排查 Tiptap 与 Yjs 绑定、Hocuspocus、Go 实时提交或协作存储时主动使用。普通页面的离线草稿与整页保存交给 thinkflow-data-integrity。"
---

# Thinkflow 实时协作回归

## 先确认编辑模式

- 对照 [实时协作说明](../../../docs/realtime.md) 确认分享权限。仅「允许读写」且未限制为「仅允许提交表单」的页面进入实时正文协作。未分享、只读和仅表单页面的作者仍用个人模式。
- 遇到未同步内容，保留原窗口，先复制文字或让访客「下载未同步文本」。不要刷新、清缓存、切换链接或恢复历史来试错。实时输入在确认前只存在当前窗口，不走个人草稿或传统整页保存。

## 沿一次更新定位问题

1. 在 `web/live.tsx`、`web/liveProvider.ts` 和 `web/liveBatch.ts` 核对本地编辑、待发批次、确认和重连。区分本地回显、远端可见和服务端确认。仅建立连接不能显示「已同步」。
2. 查 `server/live.go` 的一次性票据和同源 `/api/live/socket` 升级。连接异常时检查 HTTP 101、反向代理、`APP_ORIGIN` 和两个服务的 `COLLAB_SECRET` 是否一致。保留自托管内网拓扑，不公开 1234 端口。
3. 查 `collaboration/server.mjs`、`collaboration/document.mjs` 和 `server/live_state.go`。先在独立副本校验，Go 提交时复核权限、房间代次、序号和附件范围。正文、Yjs 状态、索引和附件引用应在同一事务更新，成功后才广播。历史归档另行检查。
4. 排查重复内容时，核对已有 Yjs 状态是否被正文再次初始化、未确认批次是否重复应用。检查 `server/live_paragraph.go` 和 `server/live_transport.go`。仅当段落提交明确返回 `needDoc=true`、没有返回序号且房间与连接仍有效，才以相同序号补发一次完整状态和正文。超时、失权或序号冲突时禁止用整页覆盖来重试。
5. 迁移 018 后，通过 `public.live_documents` 视图核对最新状态和待归档正文。`public.live_storage` 的基础快照可能尚未合并增量。涉及前缀或缓存时，结合 `TestLivePrefixRecovery` 检查不依赖内存的恢复结果。

## 按改动选测

在仓库根目录按 [开发指南](../../../docs/development.md) 准备环境。首次运行用 `npm ci` 和 `npm --prefix collaboration ci`。

- 浏览器端批处理与编辑器运行 `npm test`。协作服务运行 `npm --prefix collaboration test`，留意已提交但响应丢失时的重载和重放。
- Go 权限、持久化与恢复运行 `go test -count=1 -v -run '^TestLive' ./server`。用有临时建库权限的独立 `TEST_DATABASE_URL`，核对跳过项。跨模块改动再运行 `go test ./...`。
- 跨端验证使用可丢弃的测试账号和隔离的 Go、协作服务、PostgreSQL 实例。按实时协作说明设置 `E2E_ORIGIN`、`E2E_USER`、`E2E_PASSWORD`，必要时设 `CHROMIUM_PATH`。运行 `node tests/e2e/realtime.mjs`，脚本会创建页面、上传图片并变更分享权限。

## 核对可观察结果

- **并发与撤销**　用作者和访客两个独立浏览器会话同时编辑同一段。双方正文最终一致，光标和选区可见，撤销仅影响自己本次会话的修改。
- **长文多人输入**　合批或性能改动参照[协作诊断](../../../docs/live-profiling.md)，再用三个独立会话在至少 1,024 个顶层块的同一文档中持续交叉输入，检查远端更新、组合输入和逐批确认。双端逐字等待的耗时不能代替三端连续输入结果。
- **真实断线**　参照浏览器用例，将访客设为离线并关闭已存在的 WebSocket，确认断开。双方各输入唯一文字，确认访客未误报同步、可导出文字。原窗口重连后，两端和页面 API 中两份文字都应各出现一次。
- **权限与恢复**　更换链接后旧令牌无法加入，只读和仅表单访客不能加入编辑。结合 `TestLiveQueuedCommitRechecksGeneration` 核对排队写入。恢复历史后授权窗口应重新加载，旧房间的修改不得覆盖恢复结果。
- **另测服务重启**　两端已同步且 API 可读到标记后，关闭测试窗口，仅重启隔离环境的 `collaboration` 服务，保留数据库和文件。用全新浏览器会话打开原页，核对正文、标记次数及权限，再编辑并验证两端同步。页面刷新和重连不能证明服务重启后可恢复。

报告复现步骤、首个不一致环节、实际执行的命令、通过及跳过项。单列服务重启是否实测，隐去票据、分享令牌、密钥与用户正文。
