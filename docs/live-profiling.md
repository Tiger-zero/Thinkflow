# 协作输入性能诊断

仅在可丢弃的测试实例上运行。脚本会创建一份 5,000 段的测试页并开启读写分享。测试使用同一台机器上的 Chromium，作者与免登录访客分属两个隔离的浏览器上下文。双方各写 12 字，每次等待对端正文变化和保存确认后才继续。这是定位耗时的诊断场景，不能替代正常速度的连续输入测试。

## 运行

1. 使用项目现有的三容器测试环境。仅给临时的 collaboration 服务注入环境变量 `THINKFLOW_LIVE_PROFILE=1`，启动一个日志为空的实例，不要同时运行其他协作写入。默认不记录这类耗时，正式部署模板无需修改。
2. 在仓库根目录使用已安装的 Node 依赖和 Chromium。通过测试环境注入 `E2E_ORIGIN`、`E2E_USER`、`E2E_PASSWORD` 和需要时的 `CHROMIUM_PATH`。入口地址应可信。下方的 Compose 命令应指向同一测试项目。
3. 运行以下命令。仅合并满足一对一序号约束的两份记录，避免把其他会话的请求关联到同一输入。

```bash
set -euo pipefail
out=$(mktemp -d)
THINKFLOW_PROFILE_DISPOSABLE=1 node scripts/profile-live.mjs > "$out/browser.json"
docker compose logs --no-color --no-log-prefix collaboration |
  sed -n 's/^TF_PROFILE //p' > "$out/server.jsonl"

jq -s --slurpfile b "$out/browser.json" '
  if length == 24 and (map(.seq) == [range(1;25)])
    and (map(.id) == [range(1;25)])
    and (($b[0] | map(.seq)) == map(.seq))
  then [range(0;24) as $i | {client:$b[0][$i], service:.[$i]}]
  else error("请使用独立的全新实例检查序号")
  end' "$out/server.jsonl" > "$out/profile.json"
```

测试结束后销毁临时实例和共享测试页。重复运行时使用新的诊断实例。生产性能对照应关闭诊断开关，也不要注入浏览器探针。

## 读数

时间单位为毫秒。各进程只计算自己的持续时间。日志不记录正文、令牌、用户、页面或房间标识。服务端的 id 仅为本进程计数，seq 只在当前房间内有意义。

| 位置 | 字段 | 含义 |
|---|---|---|
| 浏览器 | send、relay、apply | 输入到发出更新、发出到对端收到、收到到正文 DOM 变化 |
| 浏览器 | visible、ack | 输入到对端正文 DOM 变化、输入到本地显示已同步 |
| sender、peer | work、plugins | 当前视图的 DOM 变更、事务、渲染和各插件回调的包含时间 |
| sender | input、frame、after | 从 beforeinput 到 input 捕获、下一次帧回调和其后的定时任务，均为近似响应指标 |
| 协作服务 | queue、prepare、pack、request | 房间排队、准备候选、编码和压缩、请求 Go 并读取响应 |
| 协作服务 | mode、bytes | json、binary、paragraph 或 fallback，以及实际内部请求体字节数 |
| Go | decode、queue、authorize | 读取解码及票据检查、进入事务并等待维护锁、页面锁和授权检查 |
| Go | validate、index、write、commit | 文档和资源检查、变更索引、正文和状态写入、完成事务 |

`work.beforeDispatch` 是从 DOM 观察器开始处理到触发事务的间隔，已包含在 flush 中。插件时间、视图时间及请求各层会相互包含。客户端 relay 已包含协作服务和 Go 工作，不能把各层时间或各阶段 P95 相加。fallback 的协作服务耗时覆盖两次请求，Go 耗时只对应最后一次成功提交。同步确认与对端呈现是不同事件。物理屏幕出光时间未计入。

## 三端连打、停笔与重连

使用同样的独立测试部署和环境变量。在仓库根目录运行以下命令。每次都创建新的 5,000 段测试页和写入链接，使用一个作者、两个免登录访客。成功结束会关闭链接，测试页保留到销毁实例。失败时同样要销毁实例。

```bash
THINKFLOW_PROFILE_DISPOSABLE=1 node scripts/profile-live-three.mjs
```

可选变量 `THINKFLOW_PROFILE_KEYS` 指定每人连打字数，默认 12，范围 2 至 500。可选的 `THINKFLOW_PROFILE_DATABASE_URL` 应指向同一隔离实例的 PostgreSQL 主库，只需允许查询 `live_documents` 和 WAL 插入位置。请通过测试环境注入连接信息，避免保存在命令行历史中。省略时不连接数据库。

三端共享本机 Chromium 的时钟基准。每人编辑中间的一个独立段落，按作者、访客一、访客二依次编号 0、1、2。从各端的 `beforeinput` 计至另外两端各自的 DOM 变化。每次都核对三段前缀和输入数量，合批显示的多个字共用该批首次显示的时刻。每笔的 `peers` 按编号列出两位接收者的耗时，`both` 取较大值。所有耗时均为毫秒。

| 字段 | 计时和校验 |
|---|---|
| first | 作者首笔输入，等本地确认、两位访客都看到后再开始连打 |
| burst、burstP95 | 三人同时连打，每轮发完按键再等 30 ms，不逐字等同步。gap 是同一作者上次连打到本次输入的实际间隔。P95 仅对连打各笔的 both 取最近秩 |
| stop、archive | 分别列出各端最后一字的双方可见与本地同步确认。archive 从三人中最后一次输入计至作者收到归档通知，按作者套接字最后一笔更新或成功确认后的消息顺序判定，包含停笔等待 |
| resume | 归档后访客一重新输入一字 |
| reconnect | 访客二断开，另外两人各编辑一字并确认。单列从开始恢复网络至访客二看见两笔修改的时间，另核对三端在线人数 |
| rejected、revoked | 访客二提交含不支持属性的修改，检查明确拒绝、其余两端无新增更新帧或正文变化，重新加入后核对正文。关闭分享后两位访客均退出，旧链接不可再取票，作者读回的快照仅包含已接受的输入 |

开启数据库测量后，`database` 逐阶段记录已提交序号、Yjs 状态字节数、待归档 JSONB 的存储字节数和自上个采样点起的**整个集群** WAL 增量。归档后待归档值应为空。后台活动、其他库写入和检查点均可能影响 WAL，请使用空闲的独占测试集群。协作服务的 `TF_PROFILE` 中 `stateBytes` 是原始 Yjs 状态大小，`bytes` 计入传输编码与回退重发。按相邻阶段的序号区间核对成功提交和 Go 的 `write`，该阶段包含状态与正文写入及页面时间更新。三端合批时一次提交可以覆盖多次输入，不能套用上面双端脚本的逐字配对。

脚本出错时返回非零并报告阶段和是否超时。保留失败批次，单列超时和错误。撤权后两位访客都不能再写入、重连补齐正文等正确性条件优先于时延。目标局域网的连打 P95 参考值为 200 ms。单轮本机回环结果不能代表目标 NAS。重复测量时固定设备、网络、负载和输入节奏，记录实际 gap，分批报告结果。

## 缓存边界与内存

使用一次性 PostgreSQL 测试集群，按项目测试说明设置 `TEST_DATABASE_URL`。在仓库根目录运行以下命令。

```bash
go test ./server -run '^TestLiveCache' -count=1 -v
node --expose-gc --test collaboration/document.test.mjs
```

Go 分别提交恰好 2 MiB 正文、10,000 块以及各超限一个单位的快照。超限仍能保存和归档，失效索引应释放。Node 用真实 Yjs 文档分别覆盖 1 MiB 编码状态与 24,000 个结构项，以及各超限一个单位的情况。两端都验证第五间房淘汰最早的候选，其余四间可命中。内存样本使用 Go 每页 10,000 块且正文 2 MiB、Node 每页 6,000 段共 24,000 个结构项。分别记录放入第四间、第五间和释放后的进程堆相对初始值，单位为字节。GC 后的 Go HeapAlloc 和 V8 heapUsed 受运行时与测试框架影响，不能当作进程峰值、总驻留内存或容量阈值。缓存正确性由命中和淘汰断言判断。
