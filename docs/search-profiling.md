# C03 浏览器检索复测

使用 Node.js 24、项目依赖和 Chromium，连接只有一个合成测试账号的隔离生产构建。每个规模单独建库。通过环境注入 `E2E_ORIGIN`、`E2E_USER`、`E2E_PASSWORD` 和可选的 `CHROMIUM_PATH`。不要连接有个人资料的站点。

```sh
export THINKFLOW_PROFILE_DISPOSABLE=1
export THINKFLOW_SEARCH_BLOCKS=30000
node scripts/profile-search.mjs --seed
THINKFLOW_SEARCH_RUNS=100 node scripts/profile-search.mjs > samples.json
```

改为 `300000` 后在另一个空实例重复。只有 `--seed` 会创建页面，要求当前目录为空，通过正式 API 依次创建 150 或 1,500 页，每页 200 段。中途失败时不删除现有内容，改用新的测试实例。创建后等数据库统计信息更新。测量命令独立登录，核对页数、标题、版本和回收站标志，复用同一份资料对照两个版本。不要把登录凭据、诊断浏览器配置或服务日志写入报告。

## 样本

每轮覆盖一、二、三字分别低命中、高命中、无结果的九种组合，先预热一轮。场景如 `2-low` 指二字低命中。命中总数与[查询计划测试](search-validation.md)一致。每次替换整个搜索框内容，只测末次输入，使用同一 Chromium 文档的时钟，单位为毫秒。

| 字段 | 边界 |
| --- | --- |
| `debounceMs` | 应用配置的防抖时间，一至二字 240，三字 160 |
| `inputToRequestMs` | 可信输入事件至实际请求开始，含防抖和调度 |
| `requestMs` | Resource Timing 的 `startTime` 至 `responseEnd`，包含浏览器调度、连接、网络与服务器处理 |
| `responseToDomMs` | 响应结束至结果可选或显示空状态 |
| `domToFrameMs` | 结果就绪至下一次动画帧回调，不能代表屏幕实际呈现 |
| `inputToReadyMs`、`inputToFrameMs` | 从输入开始到上述两个时点，均已包含请求 |

脚本核验当前词只有一条请求、结果数量、选中项、焦点及时间顺序。无命中要看到明确的空状态。结尾另测无日期筛选的本地标题检索，必须列出所有标题且不发出全文请求。异常时退出码非零，报告失败阶段和 `timeout` 或 `error`，不输出部分样本。单独运行 `node tests/e2e/reading.mjs`，在另一个可写测试实例核验乱序、失败、离线第 101 条、回车定位及浏览器返回。

## 评判

固定设备、网络、屏幕刷新率、缓存状态与后台负载。先取三批基线评估波动，再交替测基线和候选各三批。每批每场景至少 100 次，按规模和场景分别计算 P95，单列失败和超时。比较 30 万块高命中请求与 150 ms 目标，同时比较输入至首条可打开结果。若排序或定位有误、首条稳定变慢，应回退。本机小样本仅可用于排错。
