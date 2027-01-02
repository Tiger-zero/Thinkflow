# Thinkflow · 中文长文档工作区

Thinkflow 是一款可在 NAS 上自托管的中文写作工具，适合整理个人笔记、编写操作手册和多人协作。文档、附件和历史版本都保存在自己的服务器上。

- **长文写作**　用左侧页面树归类文档，在连续画布上跨段编辑。右侧大纲随标题更新，移动整章时，正文、图表和定位链接一起保留。
- **知识整理**　用手机记录灵感，用全文搜索、段落引用和反向链接串联笔记。可以按标题生成演示稿，或导出思维导图和图文资料包。
- **保存与协作**　普通页面支持本机草稿和版本恢复。分享链接默认只读，也可以开放多人编辑，或只允许访客填写表单。

[操作手册](docs/features.md) · [快捷输入](docs/shortcuts.md) · [分享与协作](docs/realtime.md) · [导入与导出](docs/exchange.md)

## 在 NAS 上开始使用

准备 Docker Engine、Docker Compose v2 和空闲端口 **8923**。可直接使用预构建镜像，也可[从源码构建](#从源码构建)或[离线安装](docs/deploy.md#离线制作与导入)。

**已有站点请先备份，并按[升级说明](docs/deploy.md#5-升级与排查)操作。** 当前版本使用 PostgreSQL 18.7，切勿直接挂载其他大版本的数据库目录。

### 单文件部署

1. 新建独立的 Compose 项目。将 [compose.yaml](compose.yaml) 复制到仓库外的私有空目录，例如 `/volume1/docker/thinkflow/`。进入该目录，执行 `chmod 600 compose.yaml`。
2. 在私有终端运行三次 `openssl rand -hex 32`，将三个不同的随机值按下表填入副本中对应服务的 `environment`。保留默认的 `DB_NAME`、`DB_USER` 和 `COLLAB_URL`，无需另建 `.env`。

| 随机值 | 填写字段 | 所属服务 |
| --- | --- | --- |
| 第一个 | `DB_PASSWORD` | `app` 和 `postgres`，两处相同 |
| 第二个 | `POSTGRES_PASSWORD` | 仅 `postgres` |
| 第三个 | `COLLAB_SECRET` | `app` 和 `collaboration`，两处相同 |

**请勿提交或分享填好密钥的文件。** 如需调整[数据目录和账号权限](docs/deploy.md#nas-目录与权限)，请在首次启动前完成。

在私有部署目录中运行以下命令。

```sh
docker compose config --quiet
docker compose up -d --wait
docker compose logs app
```

在可信局域网打开 `http://NAS的局域网IP:8923`。输入日志中最新的「Thinkflow 首次初始化码」，设置账号和至少 12 个字符的密码，创建首个管理员。也可[通过命令行建号](docs/deploy.md#首个管理员)。公网访问请先[配置 HTTPS 和 WebSocket 反向代理](docs/deploy.md#网络与存储)。

首次登录后，建议到「设置 → 备份与恢复」[创建并导出整站备份](docs/deploy.md#3-创建第一次整站备份)，另行妥善保存私有配置文件。

### 从源码构建

先在源码根目录构建三个镜像。

```sh
docker build -t localhost/thinkflow:local .
docker build -t localhost/thinkflow:collaboration ./collaboration
docker build -t localhost/thinkflow:postgres-18.7 ./deploy/postgres
```

按[单文件部署](#单文件部署)准备私有配置。**启动前**，将 `app`、`collaboration`、`postgres` 的 `image` 依次改为上面三个本地镜像名，将三处 `pull_policy` 都设为 `never`。再回到私有部署目录，按上面的步骤启动并创建管理员。

## 文档

[NAS 部署、备份与恢复](docs/deploy.md) · [技术栈与系统架构](docs/tech-stack.md) · [开发历程与验收](docs/development.md) · [构建与发布](docs/release.md) · [S0–S4 合并与升级核对](docs/thinkflow-wolai-roadmap.md)

[页面树排序](docs/page-tree.md) · [图文包导出](docs/zip-export.md) · [导入与副本](docs/zip-import.md) · [Markdown 兼容性](docs/markdown.md) · [图片上传复测](docs/image-upload-tuning.md)
