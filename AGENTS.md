# Thinkflow 开发指南

Thinkflow 是面向中文长文写作和 NAS 私有部署的工作区。先读与任务相关的代码、测试和[架构说明](docs/tech-stack.md)。沿用已有组件、存储协议和部署方式，依赖版本以仓库锁文件和 `go.mod` 为准。

## 按任务选用技能

按任务主动选用[仓库技能](.agents/skills/README.md)，先读对应的 `SKILL.md`。表中其余技能可从已启用的 Thinkflow 开发工具箱（`thinkflow-dev-kit`）按需读取。没有工具箱时，依照本指南、项目文档和现有测试执行。跨模块问题组合使用，只加载相关参考资料。第三方示例与本项目不一致时，遵循项目约束。

| 任务 | 优先使用 | 项目关注点 |
| --- | --- | --- |
| 输入法、选区、撤销、扩展、长文卡顿 | `tiptap`、`vercel-react-best-practices` | 在 `web/` 检查 Tiptap 3 与 ProseMirror 事务、中文组合输入和 React 重渲染范围 |
| 丢稿、重复保存、版本冲突、附件或备份恢复 | `thinkflow-data-integrity` | 从 `web/data.ts` 跟到 `server/pages_history.go`，核对客户端状态和数据库提交结果 |
| 多人编辑、光标、重连、分享失权 | `thinkflow-collaboration` | 沿 `web/liveProvider.ts`、`server/live.go`、`collaboration/` 和 `server/live_state.go` 排查，涉及历史恢复时联用数据完整性技能 |
| Go API、权限、测试、迁移与中文检索 | [仓库版 `golang-testing`](.agents/skills/golang-testing/SKILL.md)、`supabase-postgres-best-practices` | 沿用 net/http、pgx 和自托管 PostgreSQL，核对 `migrations/`、短词与三字检索的结果和执行计划 |
| 界面设计、审查和浏览器复现 | 设计选 `impeccable`、`frontend-design` 或 `ui-ux-pro-max`，审查用 `web-design-guidelines`，复现用 `playwright-cli` | 保持工作区现有视觉语言，检查键盘、焦点、窄屏与长标题。自动化回归沿用 `playwright-core` 和 `tests/e2e/*.mjs` |
| NAS 部署、镜像构建、流水线耗时 | 按问题选用工具箱中的 `docker-compose-patterns`、`docker-build-strategies` 或 `github-actions-efficiency` | 对照 `compose.yaml`、相关 Dockerfile、`.github/workflows/` 和 `scripts/ci_plan.py` |

## 必须保护的行为

- **先保护未同步的内容。** 出现丢稿风险时先保留原窗口，复制或导出可见文字。不要先刷新、清除站点数据、重放写入或恢复旧版本。日志和提交中不放正文、凭据、分享令牌或真实备份。
- **区分个人写作和实时协作。** 个人模式检查 IndexedDB 草稿、请求幂等和版本基线，旧回执不得清除更新的输入。本地写入失败且服务端未确认时不能显示已保存。实时模式未确认输入只在当前窗口，按[协作协议](docs/realtime.md)验证重连、权限与提交确认。
- **保持自托管。** 沿用 Yjs 和内网 Hocuspocus，由 Go 经同源 `/api/live/socket` 鉴权并负责持久化。默认 Compose 保持 `app`、`collaboration`、`postgres` 三个服务，仅暴露应用端口。保留 NAS 目录挂载、权限和恢复能力。
- **只在隔离环境做破坏性验证。** 整站恢复要配对数据库快照和附件，使用独立空目标，验证旧会话和旧草稿不能覆盖新站。详见 [NAS 部署手册](docs/deploy.md)。
- **优化要有可比证据。** 长文性能记录文档规模、设备和前后数据。按问题参考[备份写入等待](docs/backup-profiling.md)、[协作输入](docs/live-profiling.md)或[中文检索](docs/search-profiling.md)。CI 分开比较总耗时与各作业累计运行时间，保留测试覆盖、发布条件和 amd64、arm64 支持。发布规则见[构建与发布](docs/release.md)。

## 按改动验证

以下命令均从仓库根目录执行。参照[开发与验收](docs/development.md)准备 Node.js 24、Go 1.26 和独立 PostgreSQL 18.7 测试库，按改动选择相关检查。

- 前端首次运行 `npm ci`，修改后运行 `npm test` 和 `npm run build`。编辑器输入用 `node tests/e2e/editor-input.mjs`，长文性能用 `node tests/e2e/longdoc.mjs`。
- 协作服务首次运行 `npm --prefix collaboration ci`，修改后运行 `npm --prefix collaboration test` 和 `node tests/e2e/realtime.mjs`。
- Go 运行 `go vet ./...` 和 `go test -count=1 -v ./...`。数据库测试要设置有临时建库权限的独立 `TEST_DATABASE_URL`，检索计划另设 `RUN_SEARCH_PLAN=1`。检查跳过项，勿将跳过计为通过。
- 真实浏览器回归使用隔离测试站、可丢弃账号和 Chromium，按脚本设置 `E2E_ORIGIN`、`E2E_USER`、`E2E_PASSWORD`、`CHROMIUM_PATH`。编辑与保存改动必测 `node tests/e2e/save-safety.mjs`。离线刷新用构建后的同源 HTTPS 或 localhost 入口。
- 涉及 CI 选择逻辑时运行 `python3 -m unittest discover -s tests -p 'test_ci_plan.py'`。涉及部署和恢复时按开发文档选测 NAS 权限、容器重建、备份及恢复后的草稿隔离。

交付时列出实际改动、执行的检查、结果与未验证的风险。区分本地测试、GitHub Actions 和 NAS 实机结果。
