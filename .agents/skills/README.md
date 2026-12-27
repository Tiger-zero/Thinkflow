# Thinkflow 项目技能

仓库保留 2 项项目自有技能和 3 项第三方技能。更新第三方技能时，请核对上游版本、许可、脚本权限和配套数据。

## 项目自有技能

选用规则和验证命令见根目录的 [AGENTS.md](../../AGENTS.md)。以下两个技能随 Thinkflow 源码和测试同步维护。

- [thinkflow-data-integrity](thinkflow-data-integrity/SKILL.md) 覆盖普通页面保存、离线草稿、幂等重试、历史版本、附件和整站恢复。
- [thinkflow-collaboration](thinkflow-collaboration/SKILL.md) 覆盖多人编辑、光标、撤销、断线重连、权限变化、历史恢复和协作服务重启。

## 第三方技能

| 技能 | 上游版本 | 许可 |
| --- | --- | --- |
| [docker-build-strategies](docker-build-strategies/SKILL.md) | [docker/skills @ 80c327c9d](https://github.com/docker/skills/tree/80c327c9d2303393b0604aa04a61bfe84bb0e739/skills/docker-build-strategies) | [Apache-2.0](docker-build-strategies/LICENSE) |
| [github-actions-efficiency](github-actions-efficiency/SKILL.md) | [github/awesome-copilot @ 72b50b3a8](https://github.com/github/awesome-copilot/tree/72b50b3a8e3730d0d4f715cb8202740894414f74/skills/github-actions-efficiency) | [MIT](github-actions-efficiency/LICENSE) |
| [golang-testing](golang-testing/SKILL.md) | [samber/cc-skills-golang @ 545e9d9aa](https://github.com/samber/cc-skills-golang/tree/545e9d9aaf00df6a5ac8ff6c7bb3f977a6621bbf/skills/golang-testing) | [MIT](golang-testing/LICENSE) |

仓库的 `golang-testing` 来自 Samber，包含并发测试、HTTP 测试、夹具和评测用例。工具箱的同名技能来自 ECC。项目测试优先读上表中的仓库版，需要 ECC 的测试驱动开发示例时可指定 `thinkflow-dev-kit:golang-testing`。

## 按需使用工具箱

下列通用技能由已启用的 Thinkflow 开发工具箱提供，调用时可使用完整名称，例如 `thinkflow-dev-kit:tiptap`。

| 场景 | 工具箱技能 |
| --- | --- |
| 编辑器和 React | `tiptap`、`vercel-react-best-practices` |
| 界面设计与审查 | `frontend-design`、`impeccable`、`ui-ux-pro-max`、`web-design-guidelines` |
| 浏览器复现 | `playwright-cli` |
| 数据库与部署 | `supabase-postgres-best-practices`、`docker-compose-patterns` |

未启用工具箱时，可直接按[开发与验收](../../docs/development.md)运行仓库测试。编辑器协作遵循[自托管方案](../../docs/realtime.md)，部署与恢复参阅 [NAS 部署手册](../../docs/deploy.md)。

## 运行条件

- GitHub Actions Efficiency 做耗时对比需要实际运行记录。仅检查工作流时注明静态分析的局限。
- Docker Build Strategies 推荐使用 Docker 23 及以上版本和 BuildKit。附带的 `scripts/verify-build.sh` 会实际构建本地镜像，静态审查无需执行。
- Go 测试使用项目指定的 Go 版本。数据库测试使用独立的 `TEST_DATABASE_URL`。使用 Samber 的测试生成示例前，先确认环境提供 `gotests`。
- Playwright CLI 需要另行安装 `playwright-cli` 和浏览器。项目自动化测试继续使用 `playwright-core`。
