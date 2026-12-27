# 备份期间的写入等待

仅在可丢弃的测试实例执行。演练会写入页面和附件、开启读写分享、持有数据库表锁并创建整站备份。不得连接在线库，也不要与生产实例共用附件和备份目录。

## 重现

在仓库根目录安装 Node 依赖，设置 `CHROMIUM_PATH` 指向可执行的 Chromium。部署验证任务已提供该变量和 `playwright-core`。未设置时尝试 `/usr/bin/chromium`，找不到时只运行普通写入场景并输出 `SKIP`，此时双端验收尚未完成。

- 使用已加载的三个测试镜像，运行 `node tests/e2e/backup-concurrency.mjs`。脚本按现有部署测试约定读取 `THINKFLOW_IMAGE`、`THINKFLOW_COLLABORATION_IMAGE`、`THINKFLOW_POSTGRES_IMAGE`，创建独立 Compose 项目并在退出时销毁。
- 使用已启动的本地隔离服务，运行 `THINKFLOW_PROFILE_DISPOSABLE=1 node tests/e2e/backup-concurrency.mjs --local`。使用生产构建、协作服务和 PostgreSQL 18.7，新库仅初始化管理员。脚本在创建演练资料前检查实例标识，拒绝已有页面或附件的库。向进程注入 `E2E_ORIGIN`、`E2E_USER`、`E2E_PASSWORD` 和同一实例的 `DATABASE_URL`，应用地址限回环，数据库限回环或 Unix 套接字。此模式使用根项目的 `pg` 依赖，保留现场供核对。每轮性能对照使用相同的全新数据集。
- 配置独立的 `TEST_DATABASE_URL` 及匹配版本的 `pg_dump`、`pg_restore` 后，运行 `go test ./server -run 'TestBackup|TestRestorePendingLiveV005|TestLiveRecoveryAndBackup' -count=1 -v`。检查有无跳过。测试另建空库恢复，核对附件哈希、引用、快照版本、未归档协作编辑、访客标记、实例轮换和访问失效。

## 测量口径

固定上传 16 个独立文件，每个 64 KiB，共 1 MiB，分布在 14 个子目录。作者和访客使用隔离的浏览器上下文，先确认一笔访客编辑。脚本锁住测试库的附件表，等真实 `pg_dump` 阻塞后让双方在段落两端输入，并发出一次普通保存和 16 次建页。在 8 个数据库写连接排队时核对读取、健康检查、未确认文本和提交序号。解除阻塞后核对版本、每笔建页结果、双端正文和序号，再写入一笔，最后校验整包。

输出 `C01` 行中的 `failed` 表示本轮是否失败，`failedRequests` 只统计并发发出的备份与写入请求失败数。失败时报告首次出错阶段 `stage` 和超时标记 `timeout`，保留已完成写入数和可得耗时，以非零状态退出。下列时间均为毫秒。

| 字段 | 含义 |
|---|---|
| `readMs`、`healthMs` | 发起请求至解析响应，两项各限 5 秒 |
| `maxWriteMs` | 17 笔 HTTP 写入从发起到解析响应的最大耗时，包含排队、执行和传输 |
| `liveMs`、`reconnects` | 双端输入操作开始至双方正文一致且显示已同步的时间，以及两端初次连接后新建的协作套接字总数。该时长包含浏览器调度和多笔写入，协作服务的 10 秒超时只适用于单次内部请求 |
| `assets`、`assetBytes`、`dirSyncs` | 独立附件数、总字节和 Go 备份路径的目录同步调用数。本例为 14 个子目录、附件根目录、暂存目录和发布父目录，共 17 次 |

管理员手动发起 `POST /api/backups` 时可设置 `X-Thinkflow-Profile: 1`。成功回执额外包含 `profile`。默认回执不变。计时仅随本次响应返回，不写入清单或任务记录。

| `profile.ms` 字段 | 含义 |
|---|---|
| `prepare`、`maintenanceWait`、`register` | 建立专用会话和对账、备份等待取得维护锁、登记任务 |
| `snapshot`、`dump`、`assetList` | 建立暂存目录和导出快照、执行 pg_dump、读取附件清单并提交只读事务 |
| `assetCopy`、`assetReadback`、`assetDirSync` | 附件复制和逐文件落盘、逐文件回读校验、附件目录同步。按阶段累计，无附件时省略 |
| `digest`、`manifest`、`publish` | 数据库文件摘要、写清单和同步暂存目录、原子重命名和同步发布父目录 |
| `unlock`、`finish` | 释放维护锁、更新任务记录和结束专用会话 |
| `maintenanceHeld`、`total` | 从取得维护锁到释放完成、整个服务端任务。两项包含前述阶段，不重复相加 |

本演练人为延长了 `dump` 和持锁时间。评估真实备份速度时应另用无表锁干扰的固定数据集，交替测量基线与候选。同步调用次数可直接核对，耗时还受设备、文件系统和并发负载影响。上线前另做独立空卷恢复、目标 NAS 和 72 小时稳定性测试。出现超时、漏写或恢复差异时停止推广。
