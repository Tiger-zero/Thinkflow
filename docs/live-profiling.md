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
| 协作服务 | mode | json、binary、paragraph、prefix 或 fallback。prefix 仅发送已核验的状态前缀、长度信息及单段修改 |
| 协作服务 | stateBytes、bytes | 最新完整 Yjs 状态的原始字节数、协作服务向 Go 提交的实际请求体字节数 |
| Go | decode、queue、authorize | 读取解码及票据检查、进入事务并等待维护锁、页面锁和授权检查 |
| Go | validate、index、write、commit | 文档和资源检查、变更索引、正文和状态写入、完成事务 |

`work.beforeDispatch` 是从 DOM 观察器开始处理到触发事务的间隔，已包含在 flush 中。插件时间、视图时间及请求各层会相互包含。客户端 relay 已包含协作服务和 Go 工作，不能把各层时间或各阶段 P95 相加。fallback 的协作服务耗时覆盖两次请求，Go 耗时只对应最后一次成功提交。同步确认与对端呈现是不同事件。物理屏幕出光时间未计入。

`TF_PROFILE.bytes` 按内部提交请求体在编码和可选压缩后的长度统计，含元数据，fallback 累计首次请求与完整重发。响应、HTTP 头和传输层开销均未计入。浏览器与协作服务之间的 WebSocket 流量另走一条链路，脚本未统计其总字节数。`prefix` 减少的是内部提交请求体，不能据此推算浏览器带宽节省量。

## 三端连打、停笔与重连

使用同样的独立测试部署和环境变量。在仓库根目录运行以下命令。每次都创建新的 5,000 段测试页和写入链接，使用一个作者、两个免登录访客。成功结束会关闭链接，测试页保留到销毁实例。失败时同样要销毁实例。

```bash
THINKFLOW_PROFILE_DISPOSABLE=1 node scripts/profile-live-three.mjs
```

可选变量 `THINKFLOW_PROFILE_KEYS` 指定每人连打字数，默认 12，范围 2 至 500。可选的 `THINKFLOW_PROFILE_DATABASE_URL` 应指向同一隔离实例的 PostgreSQL 主库。请通过测试环境注入连接信息，避免保存在命令行历史中。省略时不连接数据库。

诊断账号需能查询 WAL 插入位置和 `public.live_documents`。迁移 018 将原表改名为 `public.live_storage`，原表授权随之保留，同名的 `public.live_documents` 是新建视图。升级时请为自定义只读诊断账号重新授予视图查询权限，并复查旧授权。仅受信任的账号可保留基表读取权限。

三端共享本机 Chromium 的时钟基准。每人编辑中间的一个独立段落，按作者、访客一、访客二依次编号 0、1、2。从各端的 `beforeinput` 计至另外两端各自的 DOM 变化。每次都核对三段前缀和输入数量，合批显示的多个字共用该批首次显示的时刻。每笔的 `peers` 按编号列出两位接收者的耗时，`both` 取较大值。所有耗时均为毫秒。

| 字段 | 计时和校验 |
|---|---|
| first | 作者首笔输入，等本地确认、两位访客都看到后再开始连打 |
| burst、burstP95 | 三人同时连打，每轮发完按键再等 30 ms，不逐字等同步。gap 是同一作者上次连打到本次输入的实际间隔。P95 仅对连打各笔的 both 取最近秩 |
| stop、archive | 分别列出各端最后一字的双方可见与本地同步确认。archive 从三人中最后一次输入计至作者收到归档通知，按作者套接字最后一笔更新或成功确认后的消息顺序判定，包含停笔等待 |
| resume | 归档后访客一重新输入一字 |
| reconnect | 访客二断开，另外两人各编辑一字并确认。单列从开始恢复网络至访客二看见两笔修改的时间，另核对三端在线人数 |
| rejected、revoked | 访客二提交含不支持属性的修改，检查明确拒绝、其余两端无新增更新帧或正文变化，重新加入后核对正文。关闭分享后两位访客均退出，旧链接不可再取票，作者读回的快照仅包含已接受的输入 |

每笔 `burst` 另记录以下诊断字段，耗时单位为毫秒。接收端数组与 `peers` 同序，按作者、访客一、访客二的顺序跳过发送者。

| 字段 | 含义 |
|---|---|
| local、send | 从本地 beforeinput 分别到 Yjs 本地 update 事件、调用原生 WebSocket.send 发送 Sync/Update 帧。`send - local` 包含合批和主线程等待 |
| sendFrame、bufferedBytes | 本端的发送帧序号及调用前 WebSocket.bufferedAmount。后者只反映浏览器待发字节数，无法推断服务端待确认笔数 |
| receiveFrames、apply | 各接收端收到的更新帧序号、从该帧 message 事件到观察到正文 DOM 变化的耗时，不含事件派发前的等待及后续绘制 |

本场景逐字追加，核对一次输入对应一次 Yjs 本地变更。发送时按当前 Hocuspocus 一次清空整批的行为关联此前尚未发送的变更。接收时只关联本帧触发的远端 Yjs 变更及同步投影，按各段实际新增字数分配同一接收时间。没有正文变化的回显不参与配对。帧号在每端按方向从 1 起算，可因合批重复、回显跳号，不能跨端对号。`peers[i] - send - apply[i]` 包含浏览器收发排队、网络及服务处理。

断线或输入与本地更新数量不符时，该端发送分段置为 `null`。无法关联同步投影时，相应接收分段置为 `null`。出现空值会附带三端 `timeline`，按端列出输入、本地变更、发送、接收及各段 DOM 可见时刻，均相对连打最早一次输入，包含此前的首笔。统计分段时单列缺失数，原始 `both` 仍全部计入 P95。

开启数据库测量后，`databaseSource` 标明数据来源。迁移 018 前读原表（`legacy`），迁移后优先读基表（`storage`）。没有基表 SELECT 权限时改读逻辑视图（`view`），四个物理列大小均记为 `null`。所有路径均独立检查归档后 `pending IS NULL`。

| database 逐阶段字段 | 统计口径 |
|---|---|
| seq、stateBytes | 已提交序号、最新完整 Yjs 状态的原始长度。存在前缀时按前缀原始长度加复用尾部长度计算 |
| stateStoredBytes、pendingBytes | 基底 `state` 和 `pending` 两列各自的 `pg_column_size` |
| prefixBytes、editsBytes | `state_prefix` 和 `edits` 两列各自的 `pg_column_size`。旧库均为 `null`，新库的空 JSON 对象也占字节 |
| clusterWalBytes | 自上一采样点起的**整个集群** WAL 增量。后台活动、其他库写入和检查点均可能影响结果，请使用空闲的独占测试集群 |

列大小反映采样时的存储值，无法直接换算单次写盘量或整表占用。按相邻阶段的序号区间核对成功提交和 Go 的 `write`，该阶段包含状态与正文写入及页面时间更新。三端合批时一次提交可以覆盖多次输入，不能套用上面双端脚本的逐字配对。

脚本出错时返回非零并报告阶段和是否超时。保留失败批次，单列超时和错误。撤权后两位访客都不能再写入、重连补齐正文等正确性条件优先于时延。目标局域网的连打 P95 参考值为 200 ms。单轮本机回环结果不能代表目标 NAS。重复测量时固定设备、网络、负载和输入节奏，记录实际 gap，分批报告结果。

## 缓存边界与内存

使用一次性 PostgreSQL 测试集群，按项目测试说明设置 `TEST_DATABASE_URL`。在仓库根目录运行以下命令。

```bash
go test ./server -run '^TestLiveCache' -count=1 -v
node --expose-gc --test collaboration/document.test.mjs
```

Go 分别提交恰好 2 MiB 正文、10,000 块以及各超限一个单位的快照。超限仍能保存和归档，失效索引应释放。Node 用真实 Yjs 文档分别覆盖 1 MiB 编码状态与 24,000 个结构项，以及各超限一个单位的情况。两端都验证第五间房淘汰最早的候选，其余四间可命中。内存样本使用 Go 每页 10,000 块且正文 2 MiB、Node 每页 6,000 段共 24,000 个结构项。分别记录放入第四间、第五间和释放后的进程堆相对初始值，单位为字节。GC 后的 Go HeapAlloc 和 V8 heapUsed 受运行时与测试框架影响，不能当作进程峰值、总驻留内存或容量阈值。缓存正确性由命中和淘汰断言判断。

### 初始客户端编码复用

当前固定的 Yjs 13.6.33 使用 V1 编码。协作服务只在通过结构校验的纯文本候选上复用初始客户端 1 的编码。候选必须符合原有的状态大小、结构数量和房间数限制，初始客户端至少有 1,024 个结构项。首次计算时由 Yjs 分别生成完整编码和排除客户端 1 的更新，核对前缀后私有保存初始客户端片段及结构项引用。最多四间房，每间额外保留的字节片段小于 1 MiB，另有引用数组和已校验的段落信息。测内存时同时关注 V8 堆、ArrayBuffer 和进程常驻内存。

后续编辑仍由 Yjs 生成其他客户端的全部数据。与上次相比，初始客户端时钟、结构项身份和顺序必须不变。出现删除、客户端 0、客户端总数超过 127 或无法核验的内部结构时使用完整编码。拆分 UTF-16 代理对后即使结构重新合并，文字也可能已被替换。单段内拆分使缓存片段失效，涉及其他段落时还要重建整份正文。升级 Yjs 时复核 V1 字节布局和事务拆分记录，运行逐字节冷暖对照、同段及跨段表情拆分、客户端数量边界、断线和拒绝更新测试。

双方支持 `prefix` 时，单段修改还需核对上次已提交状态和当前状态尾部逐字节相同。两份状态均不得超过 1 MiB，复用尾部至少 64 KiB，新前缀长度为 1 字节至 16 KiB。条件不符则发送完整状态。
