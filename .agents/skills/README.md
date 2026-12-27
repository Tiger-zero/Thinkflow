# Thinkflow 项目技能

从 Thinkflow 仓库根目录或其子目录启动 Codex，即可按任务选用下列技能。每个目录包含独立副本，无需链接到个人技能目录。更新时请同时核对上游版本、许可、脚本权限和配套数据。

| 技能 | 上游版本 | 许可 |
| --- | --- | --- |
| [docker-compose-patterns](docker-compose-patterns/SKILL.md) | [docker/skills @ 80c327c9d](https://github.com/docker/skills/tree/80c327c9d2303393b0604aa04a61bfe84bb0e739/skills/docker-compose-patterns) | [Apache-2.0](docker-compose-patterns/LICENSE) |
| [frontend-design](frontend-design/SKILL.md) | [anthropics/skills @ 719bc4d77](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/frontend-design) | [Apache-2.0](frontend-design/LICENSE.txt) |
| [golang-testing](golang-testing/SKILL.md) | [samber/cc-skills-golang @ 545e9d9aa](https://github.com/samber/cc-skills-golang/tree/545e9d9aaf00df6a5ac8ff6c7bb3f977a6621bbf/skills/golang-testing) | [MIT](golang-testing/LICENSE) |
| [impeccable](impeccable/SKILL.md) | [pbakaus/impeccable @ 6e7765487](https://github.com/pbakaus/impeccable/tree/6e7765487e0753ba4ac7fd9cd8af6b6086e7d78a/.agents/skills/impeccable) | [Apache-2.0](impeccable/LICENSE) |
| [playwright-cli](playwright-cli/SKILL.md) | [microsoft/playwright-cli @ e21cc1fba](https://github.com/microsoft/playwright-cli/tree/e21cc1fbaaff0f57dedc4e1a07f174978f729403/skills/playwright-cli) | [Apache-2.0](playwright-cli/LICENSE) |
| [supabase-postgres-best-practices](supabase-postgres-best-practices/SKILL.md) | [supabase/agent-skills @ c9be0e931](https://github.com/supabase/agent-skills/tree/c9be0e931b7930f7d02126d04774d904c381e7d7/skills/supabase-postgres-best-practices) | [MIT](supabase-postgres-best-practices/LICENSE) |
| [ui-ux-pro-max](ui-ux-pro-max/SKILL.md) | [nextlevelbuilder/ui-ux-pro-max-skill @ 6ee57c6a2](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/6ee57c6a2942d0ab868b022229f5a20c306e9f9a/.claude/skills/ui-ux-pro-max) | [MIT](ui-ux-pro-max/LICENSE) |
| [vercel-react-best-practices](vercel-react-best-practices/SKILL.md) | [vercel-labs/agent-skills @ 18e8440f8](https://github.com/vercel-labs/agent-skills/tree/18e8440f8e9eebe072fe1617bf19af957e942a97/skills/react-best-practices) | [MIT](https://github.com/vercel-labs/agent-skills/blob/18e8440f8e9eebe072fe1617bf19af957e942a97/README.md#license) |
| [web-design-guidelines](web-design-guidelines/SKILL.md) | [vercel-labs/agent-skills @ 18e8440f8](https://github.com/vercel-labs/agent-skills/tree/18e8440f8e9eebe072fe1617bf19af957e942a97/skills/web-design-guidelines) | [MIT](https://github.com/vercel-labs/agent-skills/blob/18e8440f8e9eebe072fe1617bf19af957e942a97/README.md#license) |

## 运行条件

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
