# Thinkflow 开发历程与验收

[安装与源码构建](../README.md#在-nas-上开始使用) · [技术栈与系统架构](tech-stack.md) · [构建与发布](release.md)

## 开发里程碑

[原始设计方案](../中文长文档编辑器设计方案.md)记录了中文长文编辑器的设计取舍。首版使用 PostgreSQL，按四个里程碑验证从写作到整站恢复的流程。下表的命令在仓库根目录执行，运行前请准备[隔离测试环境](#验收与复现)。

| 里程碑 | 验收范围 | 复现入口 |
| --- | --- | --- |
| M0 可运行写作 | 登录、新建页面、写两个中文段落、更换应用容器后沿用原会话打开原版本 | `node tests/e2e/recreate.mjs` |
| M1 长文与页面树 | 创建子页、改名与原书签、移动页面、回收与恢复。在真实浏览器中整章移动、撤销、跨块复制、斜杠菜单、手机大纲与长文测量 | `node tests/e2e/workspace.mjs`、`node tests/e2e/workflow.mjs` |
| M2 保存与检索 | 离线刷新、多标签冲突、响应丢失后的幂等重试、历史恢复、索引重建、中文短词与三字检索 | 设置具有建库权限的独立 PostgreSQL 测试连接 `TEST_DATABASE_URL` 后运行 `RUN_SEARCH_PLAN=1 go test -count=1 -v ./server` |
| M3 交换与运维 | Markdown 和 ZIP 下载/导入、30 张图校验、空卷还原、用旧书签打开恢复后的手册 | `node tests/e2e/exchange.mjs`、`node tests/e2e/restore-compose.mjs` |

### Go 迁移验证

- [文档交换](exchange.md)支持单页 ZIP 流式导出、确认后导入、Markdown 格式核对和未保存草稿导出。运行 `node tests/e2e/exchange.mjs`、`node tests/e2e/markdown-compat.mjs` 和 `node tests/e2e/save-safety.mjs` 检查真实站点。
- [图片上传](image-upload-tuning.md)保留原件和本机待上传任务。运行 `node tests/e2e/upload-queue.mjs` 检查重试，运行 `node tests/e2e/workspace.mjs` 检查[页面移动](page-tree.md)。
- 开发环境使用 `go run ./cmd/check-compose` 核对 Compose 配置，使用 `go test ./cmd/...` 和 `python3 -m unittest discover -s tests -p 'test_*.py'` 检查工具与流水线。实际发布条件见[构建与发布](release.md)。
- 以上各阶段的性能报告采用当时的隔离构建，早于协作主线合并。当前主线的缩略图预热、实时协作和发布方式有变化，不能直接沿用当时的耗时或部署步骤。

### 历史验收记录

以下报告保留了当时的镜像、依赖和测试环境。旧版本的性能数字仅适用于报告中的样本，当前部署请以 [NAS 部署手册](deploy.md)为准。

- [首版验收](verification.md)使用 5 万汉字、100 个标题和 30 张合成图片，记录了浏览器测量、截图和待实机验证的项目。
- [交付验收](acceptance-2026-11-30/交付验收报告.md)与[编辑和恢复问题复验](reacceptance/复验报告.md)可按问题编号对照初测结果、修复和证据。
- [P1 与 P2 云端验证](p1-p2-verification.md)记录了镜像体积、首屏资源、NAS 目录、备份故障模拟和离线加载。
- [中文检索实验](search-validation.md)记录了查询计划。[文档交换说明](exchange.md)列出了导入导出的格式保真范围。

## 本地开发

在 Linux 下准备 Go 1.26、Node.js 24 和独立的 PostgreSQL 18.7 开发库。备份与恢复需要同版的 `pg_dump`、`pg_restore`。设置开发库的 `DATABASE_URL`，并将 `ASSET_DIR`、`BACKUP_DIR` 指向独立、可读写的目录。

1. 在仓库根目录运行 `npm ci`。要开发实时协作功能，再运行 `npm --prefix collaboration ci`。
2. 运行 `npm start`，默认在端口 8923 启动 Go API。另开终端执行 `npm run dev`，打开 Vite 显示的地址。多人编辑需要同时启动协作服务，见[本地开发与验证](realtime.md#本地开发与验证)。
3. `npm run build` 检查类型并构建前端。`npm run build:app` 生成嵌入前端资源的 `thinkflow`。验证离线刷新时使用构建后的同源入口，并通过 HTTPS 或 localhost 访问。

## 验收与复现

- **单元测试**　`npm test` 检查编辑器、文档交换等功能。`npm --prefix collaboration test` 检查协作服务。
- **数据库测试**　`go test ./...` 运行 Go 测试。设置有临时建库权限的独立 `TEST_DATABASE_URL`，否则数据库测试会跳过。检索计划实验另加 `RUN_SEARCH_PLAN=1`。
- **编辑器输入**　前端构建后运行 `node tests/e2e/editor-input.mjs`，检查中文输入法、表格局部编辑、离线重放和大纲定位。
- **真实服务**　浏览器套件会创建或修改页面。按[安装说明](../README.md#单文件部署)启动独立测试项目，使用可丢弃的账号，通过环境变量传入 `E2E_ORIGIN`、`E2E_USER`、`E2E_PASSWORD`。用 `CHROMIUM_PATH` 指定 Chromium。重建容器的 `recreate.mjs` 还要求 `E2E_PROJECT` 与测试项目名一致。

要在本机用[从源码构建](../README.md#从源码构建)的三个镜像运行浏览器回归，可执行以下命令。脚本会创建并清理独立测试项目。

```sh
CHROMIUM_PATH=/usr/bin/chromium .github/scripts/smoke.sh localhost/thinkflow:local localhost/thinkflow:postgres-18.7 localhost/thinkflow:collaboration
```

### 长文与保存测量

在普通构建上运行 `node tests/e2e/longdoc.mjs`，默认测试 5 万字手册的冷开、暖开和首图阻塞。设置 `LONGDOC_PROFILE=weekly` 可增加大文档、排版阈值、切页和离线场景。`E2E_OUTPUT` 可指定独立的样本目录。

保存分段计时仅用于隔离测试。用 `VITE_SAVE_TIMING=1 npm run build:app` 构建并重启测试实例，再分别运行 `E2E_SAVE_TIMING=1 node tests/e2e/save-safety.mjs` 和 `LONGDOC_CASE=save node tests/e2e/longdoc.mjs`。完成后去掉编译变量，重新构建并切回普通版本。

### 功能与部署回归

| 场景 | 验收范围 | 复现入口 |
| --- | --- | --- |
| 个人写作和知识关联 | 段落引用、参考页、关系图、待办、表格、图片、图表、演示与资料包 | `node tests/e2e/knowledge.mjs`、`node tests/e2e/planner.mjs`、`node tests/e2e/reading-extras.mjs` |
| 实时协作 | 光标和选区、并发编辑、本地撤销、重连、恢复历史、撤销权限 | `npm --prefix collaboration test`、`node tests/e2e/realtime.mjs` |
| 编辑与保存 | 上传期间切换窄屏、分批上传重试、历史恢复后读取失败、冲突另存期间继续输入、旧回执重试 | `node tests/e2e/save-safety.mjs` 和 `node tests/e2e/upload-queue.mjs`。保存安全为必测项，上传队列按改动范围选测。 |
| 个人写作 | 快捷命令和帮助、目录与标题编号、页面引用、模板复用、筛选及子页面跳转 | `node tests/e2e/contents.mjs` 和 `node tests/e2e/templates.mjs` |
| 整站恢复与草稿 | 同一地址切换到恢复站、旧登录失效、同号版本冲突、旧草稿人工合并 | `node tests/e2e/restored-draft.mjs`，使用独立的源站与恢复站 |
| 数据库初始化 | 缺失配置、特殊字符密码、中途退出、新站重启、普通账号与管理员认证 | `node tests/e2e/postgres-init.mjs localhost/thinkflow:postgres-18.7`，仅使用临时卷 |
| NAS 部署 | 空目录单文件启动、网页建号、手动与定时清理、重建容器、恢复重要版本和离线重试保护 | 预先加载三个本地镜像后执行 `E2E_WAIT_RETENTION=1 node tests/e2e/nas-compose.mjs`，脚本自行管理独立项目和账号 |
| NAS 目录权限 | 空目录初始化、非 root 运行、环境变量传入、上传附件与备份归属、权限异常 | `node tests/e2e/nas-permissions.mjs`，使用本地镜像，可用 `THINKFLOW_IMAGE`、`THINKFLOW_COLLABORATION_IMAGE` 和 `THINKFLOW_POSTGRES_IMAGE` 指定测试镜像 |
| 备份期间并发访问 | 真实备份、16 个排队的写请求、正文读取和健康检查 | `node tests/e2e/backup-concurrency.mjs`，脚本会启动并清理独立项目 |
| 备份与恢复 | 三容器启动、NAS 目录权限与非 root 进程、手动与定时备份、多标签通知确认、进程中断后补做、损坏检测、空目录恢复、拒绝覆盖 | `node tests/e2e/backup-compose.mjs`，在本机 Docker 守护进程和可绑定的临时目录中运行 |
| 按需加载与缓存 | 登录页资源、离线模块 | 构建后执行 `node tests/e2e/shell.mjs` |
