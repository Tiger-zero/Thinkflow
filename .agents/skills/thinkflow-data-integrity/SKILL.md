---
name: thinkflow-data-integrity
description: "在 Thinkflow 开发、审查或排查普通页面保存、请求幂等、IndexedDB 离线草稿丢失、旧回执、版本冲突、历史恢复、附件一致性、数据库迁移及整站备份恢复时使用。纯实时同步、光标和房间问题使用 thinkflow-collaboration。"
---

# Thinkflow 数据完整性

先保全正文、未确认草稿、历史和附件。遇到丢稿先将可见内容另存，保留原标签页与 IndexedDB，避免刷新、清缓存或重放写请求。复现时只用隔离的测试站、临时库和目录。日志仅记录脱敏标识、版本、序号和状态，省略正文及凭据。

## 沿受影响的路径核查

1. **普通保存**　从 `web/data.ts` 的 `Writer.flush` 跟到 `server/pages_history.go` 的 `writePage`。记录 `baseInstanceId`、`baseVersion`、`key`、`seq`，区分请求未到、已提交但回执丢失、回执到达后又有输入。模拟丢回执，按原键、基线和载荷重试。只有补丁被明确拒绝并回退全文时，才为这次回退换键并先持久化新请求。
2. **并发与重放**　先校验站点实例，再检查同页请求键，最后检查新写入的基线版本。同键同内容只命中原版本，同键异内容返回 400。跨实例、已清理的同键记录或新请求基线过期应返回 409。若 `headVersion` 超过回执版本，核对最新正文，保留之后输入并在冲突时让用户比较。
3. **离线草稿**　按用户、页面、会话核对草稿锁、待确认请求与编辑序号。测试断网、另一标签页写入、IndexedDB 写失败及恢复连接。旧回执不得清掉较新输入。本地写失败且服务端未确认时，检查界面保留内容、提示风险并允许导出，不能显示已保存。
4. **历史与迁移**　检查 `insertVersion`、索引、附件归属和引用、`head_version` 在同一事务内提交或回滚。恢复历史应追加版本，保留原历史，重复请求不能再追加。涉及活跃房间时联用 `thinkflow-collaboration` 区分尚未确认的输入和已提交但未归档的编辑。迁移在有旧数据的副本上核对当前正文、历史附件、检索与已清理请求的重放行为。
5. **整站恢复**　对照 `server/backup_postgres.go`、`server/backup_files.go` 和 `server/backup_test.go`。核对数据库快照与配套附件、清单和校验值。仅恢复到隔离空目标，验证拒绝损坏包及覆盖、恢复中断后阻止误启动。恢复后抽查正文与附件，确认实例标识轮换、旧登录失效、旧草稿即使版本相同也不能自动覆盖。
6. **跨版本升级**　跨过迁移 018 时按[协作存储升级说明](../../../docs/deploy.md#协作存储升级)确认同步、另存未同步内容、停写和整站备份。停止旧应用与协作服务后再升级，禁止让旧版 Go 写入升级后的库。回退先保全新增内容，在独立项目恢复升级前的备份。

## 按改动选择验证

以 `docs/development.md` 和当前测试源码为准，从仓库根目录执行。先复现风险，再用相同场景验证修复。

- 服务端使用有临时建库权限的独立 `TEST_DATABASE_URL`。运行 `go test -count=1 -v -run 'TestPageConcurrencyReplayHistorySearch|TestPageAttachmentOwnershipAndHistory|TestParagraphPatch|TestTaskPatch' ./server`。备份相关可改用 `-run 'TestBackup|TestRestorePendingLiveV005|TestLiveRecoveryAndBackup'`，准备与数据库同版的 `pg_dump` 和 `pg_restore`。核对目标用例实际执行，跳过不算通过。
- 前端按需运行 `npm test` 和 `npm run build`。编辑或保存改动运行 `node tests/e2e/save-safety.mjs`，用 `E2E_ORIGIN`、`E2E_USER`、`E2E_PASSWORD` 指向可丢弃的测试站和账号，用 `CHROMIUM_PATH` 指定浏览器。离线刷新使用构建后的同源 HTTPS 或 localhost 入口。
- 整站演练需本机 Docker、本地镜像、可绑定的临时目录和 Chromium。按范围运行 `node tests/e2e/backup-compose.mjs` 检查备份恢复，或 `node tests/e2e/restored-draft.mjs` 验证同地址切换站点后的草稿隔离。备份期间写入等待按[并发演练](../../../docs/backup-profiling.md)运行 `node tests/e2e/backup-concurrency.mjs`，核对双端场景实际执行。

交付时说明复现条件、前后版本和草稿状态、实际执行的测试、跳过项及剩余风险。
