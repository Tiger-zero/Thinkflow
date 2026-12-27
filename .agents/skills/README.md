# Thinkflow 项目技能

从 Thinkflow 仓库根目录或其子目录启动 Codex，即可按任务选用下列技能。每个目录包含独立副本，无需链接到个人技能目录。更新时请同时核对上游版本、许可、脚本权限和配套数据。

## 项目自有技能

选用规则和验证命令见根目录的 [AGENTS.md](../../AGENTS.md)。以下两个技能随 Thinkflow 源码和测试同步维护。

- [thinkflow-data-integrity](thinkflow-data-integrity/SKILL.md) 覆盖普通页面保存、离线草稿、幂等重试、历史版本、附件和整站恢复。
- [thinkflow-collaboration](thinkflow-collaboration/SKILL.md) 覆盖多人编辑、光标、撤销、断线重连、权限变化、历史恢复和协作服务重启。

## 第三方技能

| 技能 | 上游版本 | 许可 |
| --- | --- | --- |
| [docker-build-strategies](docker-build-strategies/SKILL.md) | [docker/skills @ 80c327c9d](https://github.com/docker/skills/tree/80c327c9d2303393b0604aa04a61bfe84bb0e739/skills/docker-build-strategies) | [Apache-2.0](docker-build-strategies/LICENSE) |
| [docker-compose-patterns](docker-compose-patterns/SKILL.md) | [docker/skills @ 80c327c9d](https://github.com/docker/skills/tree/80c327c9d2303393b0604aa04a61bfe84bb0e739/skills/docker-compose-patterns) | [Apache-2.0](docker-compose-patterns/LICENSE) |
| [frontend-design](frontend-design/SKILL.md) | [anthropics/skills @ 719bc4d77](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/frontend-design) | [Apache-2.0](frontend-design/LICENSE.txt) |
| [github-actions-efficiency](github-actions-efficiency/SKILL.md) | [github/awesome-copilot @ 72b50b3a8](https://github.com/github/awesome-copilot/tree/72b50b3a8e3730d0d4f715cb8202740894414f74/skills/github-actions-efficiency) | [MIT](github-actions-efficiency/LICENSE) |
| [golang-testing](golang-testing/SKILL.md) | [samber/cc-skills-golang @ 545e9d9aa](https://github.com/samber/cc-skills-golang/tree/545e9d9aaf00df6a5ac8ff6c7bb3f977a6621bbf/skills/golang-testing) | [MIT](golang-testing/LICENSE) |
| [impeccable](impeccable/SKILL.md) | [pbakaus/impeccable @ 6e7765487](https://github.com/pbakaus/impeccable/tree/6e7765487e0753ba4ac7fd9cd8af6b6086e7d78a/.agents/skills/impeccable) | [Apache-2.0](impeccable/LICENSE) |
| [playwright-cli](playwright-cli/SKILL.md) | [microsoft/playwright-cli @ e21cc1fba](https://github.com/microsoft/playwright-cli/tree/e21cc1fbaaff0f57dedc4e1a07f174978f729403/skills/playwright-cli) | [Apache-2.0](playwright-cli/LICENSE) |
| [supabase-postgres-best-practices](supabase-postgres-best-practices/SKILL.md) | [supabase/agent-skills @ c9be0e931](https://github.com/supabase/agent-skills/tree/c9be0e931b7930f7d02126d04774d904c381e7d7/skills/supabase-postgres-best-practices) | [MIT](supabase-postgres-best-practices/LICENSE) |
| [tiptap](tiptap/SKILL.md) | [ueberdosis/tiptap @ f0b50fe11](https://github.com/ueberdosis/tiptap/tree/f0b50fe113903669a9d2a633ae38f59260f2c4fe/.agents/skills/tiptap) | [MIT](tiptap/LICENSE.md) |
| [ui-ux-pro-max](ui-ux-pro-max/SKILL.md) | [nextlevelbuilder/ui-ux-pro-max-skill @ 6ee57c6a2](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/6ee57c6a2942d0ab868b022229f5a20c306e9f9a/.claude/skills/ui-ux-pro-max) | [MIT](ui-ux-pro-max/LICENSE) |
| [vercel-react-best-practices](vercel-react-best-practices/SKILL.md) | [vercel-labs/agent-skills @ 18e8440f8](https://github.com/vercel-labs/agent-skills/tree/18e8440f8e9eebe072fe1617bf19af957e942a97/skills/react-best-practices) | [MIT](https://github.com/vercel-labs/agent-skills/blob/18e8440f8e9eebe072fe1617bf19af957e942a97/README.md#license) |
| [web-design-guidelines](web-design-guidelines/SKILL.md) | [vercel-labs/agent-skills @ 18e8440f8](https://github.com/vercel-labs/agent-skills/tree/18e8440f8e9eebe072fe1617bf19af957e942a97/skills/web-design-guidelines) | [MIT](https://github.com/vercel-labs/agent-skills/blob/18e8440f8e9eebe072fe1617bf19af957e942a97/README.md#license) |

## 运行条件

- Tiptap 技能需要 Git。协作相关示例应结合[项目的自托管方案](../../docs/realtime.md)使用。
- GitHub Actions Efficiency 做耗时对比需要实际运行记录。仅检查工作流时注明静态分析的局限。
- Docker Build Strategies 推荐使用 Docker 23 及以上版本和 BuildKit。附带的 `scripts/verify-build.sh` 会实际构建本地镜像，静态审查无需执行。
- Playwright CLI 需要另行安装 `playwright-cli` 和浏览器。项目里的 `playwright-core` 供现有测试使用。
- UI UX Pro Max 使用 Python 3 和自带数据。可在仓库根目录运行 `python3 .agents/skills/ui-ux-pro-max/scripts/search.py "text editor" --domain ux` 检查检索功能。
- Impeccable 的启动脚本会查找匹配的引擎。首次使用可能需要联网下载并校验引擎。第三方声明见 [NOTICE.md](impeccable/NOTICE.md)。
- 执行 Docker Compose 相关检查需要 Docker 和 Compose v2。Go 和数据库测试环境见[开发文档](../../docs/development.md)。

## Vercel 第三方许可

`vercel-react-best-practices` 和 `web-design-guidelines` 由 Vercel 按 MIT 许可提供。

Copyright (c) Vercel and contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
