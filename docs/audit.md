# 审计记录

> 现状：`boot({ audit: true | AuditOptions })`（Node：`bootH5Box` / `kernel.audit`）在内存中按进程与命令记下事件流，经 `box.audit`（`read` / `subscribe` / `export` / `note`）访问；默认关闭。完整类型、默认值、事件字段与接口见 [`src/kernel/audit.ts`](../src/kernel/audit.ts)、[`src/api/audit.ts`](../src/api/audit.ts)、[`src/kernel/service.ts`](../src/kernel/service.ts)、[`src/agent/toolkit.ts`](../src/agent/toolkit.ts) 与 [`src/agent/remote/serve.ts`](../src/agent/remote/serve.ts)（演示页开发者视图的活动面板见 [`demo/activity.ts`](../demo/activity.ts)，桌面首页未开审计）。本文只记定位边界、设计取舍、跨模块约定、暗坑与实测开销。

## 定位与边界

- **只提供可见性，不是安全边界**：沙箱边界仍是 box（[architecture.md](architecture.md)）。审计只记录不拦截；汇总与环形缓冲挤掉旧事件也决定它不保证完整。
- **记录含敏感信息**：命令行参数（可能带令牌或密码）、URL（含查询串）、agent 工具参数（含桌面 `type` 明文与坐标）与结果摘要，转存或外发前须按策略处理。
- **刻意不记的内容**：环境变量、stdin、文件内容、读文件（仅记改动）、单次系统调用。
- **仅存当前页面内存**：刷新即清空；按条数（默认 20000）与 JSON 字符长度（`capacityBytes` 默认 8 MiB，实按 `JSON.stringify(event).length + 1` UTF-16 码元计，非 UTF-8 字节）挤掉最旧事件，**最新一条总保留**（单条超限也不丢）；`seq` 从 1 连续，缺口与 `dropped` 指示覆盖。需留底须用 `subscribe`（约每 100 ms 批量推送）存到页面外。
- **关闭时的行为差异**：普通 box 未开审计时，`note()` 静默返回 `0`，`read`/`subscribe`/`export` 报 `EINVAL`；精简 box（[lite.md](lite.md)）忽略 `audit` 选项（入 `ignoredOptions`），`note()` 返回 `0`、`subscribe()` 抛 `EINVAL`，但 `read()`/`export()` 经 `LiteService` 报 `EOPNOTSUPP`。

## 归属与记录语义

- **跨模块硬约束**：审计只在内核挂 null 判断字段（`k.audit` 等），不加 kcall、不进分发；`exec`/`exit` 留在内核 `setImage`/`exitHooks`，不可挪入进程 Worker，使记录与 Worker 复用及异常强杀（`SIGKILL`/超时/回滚）解耦。
- **进程与命令**：
  - 文件改动、出网、监听归到发起进程及其所属命令组（`cmd`，[limits.md](limits.md)）：嵌入方启动的进程以自身 pid 为 `cmd`，shell 会话里的命令为负数；shell 自身重定向与内建算到其当前执行命令（`proc.childGroup ?? proc.group`）；嵌入方接口（`box.writeFile` 等）与桌面文件视图（`page-files.ts`）以 `pid: 0`（无 `cmd`）记入。
  - “写要授予”挂载（[local-dir.md](local-dir.md)“写要授予：只有被授予的那条命令能改”）的授予仅记在 `command` 开始事件的 `writable` 字段（获授的需授予挂载点数组，无授予时省略），不另记授予/收回事件，也不标在 `file` 事件上。
  - **仅 `exec` 过的进程记 `exit`**（经 `setImage`：宿主启动、`execve`、`posix_spawn`、JS 子进程）；只 `fork` 未 `exec` 的子进程不记 `exec`/`exit`（但其文件、出网、监听仍归其 `pid`/`cmd`）；`init`（pid 1）不记。`argv` 截断至 4096 字符（`ARGV_CHARS`）。
  - `exit` 与 `command-end` 均经 `queueMicrotask` 延后至 `exitProcess()` 关闭全部文件之后再入流，保证文件关闭与 `files` 冲刷先于结束事件；被 `init` 立即回收的孤儿进程在 `reaped()` 保留 `proc.group`，使 `exit` 仍归原命令。
- **HTTPS 归属发起程序、内核辅助进程排除**：
  - fetch 网络（[fetch-network.md](fetch-network.md)）由辅助进程 `tlsproxy`（每连接 `fork` 一子进程）终结 TLS；内核在 `connectInside` 经 `Audit.onBehalf(sock, sink)` 绑定原连接归属，`tlsproxy` 子进程再连往 `FETCH_ADDRESS` 时 `servedBy()` 扫描其 fd 表的 `peer` 找回原程序（`curl`/`pip`/`git`），并发多连接互不串属。
  - 内核自己的辅助进程（`SpawnOptions.helper`，如 `tlsproxy`）及其子进程的 `command`/`command-end`/`exec`/`exit`/文件/监听全部排除，不进记录；正因该排除边界存在，为防盒内替换 `/usr/bin/tlsproxy` 借辅助进程逃避审计（[security/kernel-review.md](security/kernel-review.md) K6），内核以 `watchHelper`/`loadHelper` 仅从普通基础镜像或宿主写入的不可变 Wasm 源加载辅助程序，盒内程序直接执行 `/usr/bin/tlsproxy` 仍照常归到该命令并审计。
- **文件、出网、监听与上限的盲区与约定**：
  - **常规文件写入在最后一次关闭（`File.unref()` 引用归零）时记一条 `create`/`write`**，归属**打开者**而非最后写入或关闭者；未新建、未实际截短（`O_TRUNC` 且原大小 > 0）且写入 0 字节则不记。**`truncate`/`ftruncate`/`fallocate`/`utimensat` 与 `mmap(MAP_SHARED)` 写回不记**（写模式无 `O_TRUNC` 打开后仅做 `ftruncate` 关闭时静默无事件）；`rename` 按源目录归类。
  - `net` 订阅 `NetStack.onRecord`：fetch 网络记 HTTP(S)/WebSocket 与白名单拒绝；经 `{ wisp }` 配置的 Wisp 网关由 `AllowedBackend` 记 TCP 连接打开与白名单拒绝（无字节/结束；Node 直接传裸 `WispBackend` 实例绕过 `outboundBackend` 时不记）；**Node `DirectBackend`（`--net direct`）与所有 UDP 均不记**（详见 [fetch-network.md](fetch-network.md)“与网关的分工、frame 模式与记录”）。
  - `listen` 仅记非 `AF_UNIX` 且不在 `internalPorts` 的单套接字首次监听；`limit` 与 `box.onLimit` 共用节流（同 box 或同命令组同类型每秒至多 1 条，进程自身 `rlimit` 不记）。

## 汇总与目录归类

为防 `npm install` 等批量写入挤爆缓冲，设两层汇总：

- **`summarize` 目录与 `/tmp`**：命中 `summarize`（默认 `node_modules`/`.git`/`__pycache__` 等）只计数为 `files`；**`/tmp` 与 `/var/tmp` 刻意不在默认 `summarize` 内**，临时脚本与下载物仍逐条列出。规则由内核内置线性时间 Thompson NFA POSIX glob 匹配器（`compileAuditPatterns`，不引入第三方依赖，默认匹配点文件）编译绝对路径：
  - **支持语法**：字面量与 `\` 转义、单段 `*`/`?`、跨段 `**`（含顶层与 `{...}`/扩展通配分支内的 `**/`、`/**`、`/**/`，`+(...)`/`*(...)` 每次重复同样跨段；`/*/**` 与 `/a/*/**` 不匹配父目录自身，`**` 与快速路径一致允许路径含 `\n`，`.*` / `**/.*` 排除 `.` 与 `..` 段）、方括号 `[...]` / `[^...]`（`[^...]` 不匹配 `/`，末尾 `-` 为字面）及全部 14 个 POSIX 字符类（`alnum`/`alpha`/`ascii`/`blank`/`cntrl`/`digit`/`graph`/`lower`/`print`/`punct`/`space`［ASCII］/`upper`/`word`/`xdigit`；`[!...]` 沿用字面 `!` 非取反）、花括号交替 `{a,b}` 与范围 `{1..5}`/`{a..d}`（单范围跨度 ≤ 256、端点为安全整数；任一端点有前导 0（`0` 或 `-0` 后还有数字）时与 bash 一致补零：宽度取两端点中较长者的字符数，负号计入宽度，`{-02..02}` 即 `-02 -01 000 001 002`、`{08..100}` 即 `008`…`100`）、扩展通配 `?(...)`/`*(...)`/`+(...)`/`@(...)` 及否定扩展通配 `!(...)`（含末尾跨段如 `!(/proc|/dev)`、`!(**/node_modules)`、`/a/!(b/**)`，以及段内带后缀如 `/a/!(*.d).ts`、`/a/!(*.d).{ts,tsx}`；`/a/!(foo|bar)/x` 按完整段边界语义匹配 `/a/foobar/x`）、前导 `!` 整条否定。
  - **不支持与加载期校验（`EINVAL`）**：不支持裸 `(a|b)`、后缀 `+` 量词、双引号引字、字面方括号回退、前导 `./` 剥离；未知 POSIX 类（`[[:...:]]`，含 `toString` 等原型链上的名字）、单条超 4096 字符、嵌套深于 16 层、整条规则 NFA（含 `!(...)` 子 NFA）合计超 8192 状态、范围跨度超 256 或端点超出安全整数，以及无法保持清晰线性语义的 `!(...)` 写法（嵌套 `!(...)`、`+(...)`/`*(...)` 内嵌 `!(...)`、非末尾的跨段 `!(a/b)/c`（`**` 独立成 `|`、`{...}`、`@(...)` 选项也算跨段，如 `!({**,foo})/x`）、同段多个 `!(...)`、组内 `!(...)` 后接组外同段后缀如 `{!(foo),bar}.txt`）均在规则加载时直接抛 `EINVAL`。
- **`perDir` 与 `files` 的计数粒度及坑**：
  - 其他目录中，每条命令每目录仅逐条列前 `perDir`（默认 16）次改动，其余汇总为 `files`（计数键 `(cmd, dir)`，表满 4096 项整表清空重计）。**交互终端 shell 从开到关算一条命令**，`perDir` 跨整段会话累计；agent 的 shell 会话每条命令各自开组重计。
  - **`files` 汇总事件按 `(pid, cmd, dir)` 聚合**（同命令内多进程改同目录各自出一条），每秒、已 `exec` 进程结束、命令结束或 `read()` 时冲刷。
  - **外部存储（`ExtFs`：本地目录、OPFS、Node 宿主目录、Blob 挂载）不受 `perDir` 限制**（用户文件逐条列），但 `summarize` 照常生效；**持久卷（`VolumeFs`）继承 `MemFs` 而非 `ExtFs`，仍受 `perDir` 限制**。
- **目录归类缓存与线性匹配**：按最短匹配前缀决定（`ignore` 优先于 `summarize`），沿用已缓存上级结果、仅测未缓存层，缓存至多 4096 条（FIFO 淘汰）；模式在记录生命周期内固定，改名/删除不会令缓存失效。实测（`tests/unit/audit.test.ts`，4 核容器）：`mkdir -p` 2047 层链，每层重测全部前缀占内核线程约 **35 s**，改增量缓存后降为 **~10 ms**。模式全部编译为无回溯的 Thompson NFA（`!(...)` 走单遍反向 NFA），单次匹配最坏时间严格为 $O(|模式|\cdot|路径|)$，重复扩展通配与多 `*`/`**` 均不会在内核线程触发 ReDoS 回溯爆炸。

## 页面、远程事件（note）与快照

- **防冒充与来源边界**：`note()` 拒绝 `KERNEL_TYPES` 与空类型，限制 `JSON.stringify(fields).length ≤ 8192`（UTF-16 码元，不含被剥离字段），并丢弃事件自带的 `seq`/`time`/`pid`/`cmd`/`source`/`connection`（`pid` 恒为 0）。`source`（`'page'` / `'remote'`）与 `connection`（每次连上新生成）只能由页面侧写入；内核全局标记（`checkpoint`/`rollback`）走内部 `Audit.mark()`，不带 `source`。
- **经 agent 通道的开放取舍**：`audit.read` 默认禁止（含命令行/URL 等敏感信息，须页面在 `allow.tools` 显式加 `'audit'`），而 `audit.note` 默认开放且无分组限制（供远端适配层自动上报工具调用），改以每 box 令牌桶限速防刷屏；长轮询上限、限速与握手细节见 [agent-remote.md](agent-remote.md)“协议（版本 1）”。
- **快照与回滚**（[snapshots.md](snapshots.md)）：审计流留在内核内存、不进检查点与导出层，`box.clone()` 从空开始（是否开启随克隆启动选项）；回滚不回退审计流，且因绕过 VFS 直接放回 inode，**不逐条记文件事件**（仅记一条含 `changed` 数的 `rollback`），被杀进程照常各记 `exit`（`signal: 9`）。

### agent 工具调用

- 开审计时，适配层（Claude、OpenAI、通用工具、MCP）经 `Toolkit.recordCall` 记 `tool`/`tool-end`（写审计失败被吞、不影响调用；未开审计不碰 box、零开销；`cmds` 关联内核命令组）。参数与结果摘要按 **1024 字符**（UTF-16 码元，`AUDIT_SUMMARY`）截断；桌面工具同记（含 `type` 明文与坐标，不落截图字节，合成器不另记键鼠；命名与细节见 [agent.md](agent.md)“桌面工具（默认关）”）。
- **当前实现例外**：[`src/agent/mcp.ts`](../src/agent/mcp.ts) 调 `checkpoint`/`restore_checkpoint` 直接走 `runCheckpointTool` 未包 `recordCall`（内核仍记 `checkpoint`/`rollback`，但无 `tool`/`tool-end`）。
- **信任区分**：远程 `RemoteToolkit` 写的 `tool`/`tool-end` 标 `source: 'remote'`，仅属远端自述（页面只证实连接来源、不保内容属实）；内核的进程、文件与出网事件不依赖它。

## 开销

测试入口：`tests/unit/audit.test.ts`、`tests/integration/audit.test.ts`、`tests/e2e/steps/86-audit.mjs`。

**运行时开销**（Node 宿主，git 两项用盒内 1000 文件仓库；改动前、关审计、开审计三棵树交替各跑 5 轮中位数）：

| 项 | 改动前 | 关 | 开 |
| --- | --: | --: | --: |
| 系统调用往返（ns） | 3446 | 3606 | 3331 |
| fork + exit + wait（µs） | 44432 | 43893 | 43815 |
| git status ×30（ms） | 4248 | 4023 | 4055 |
| git clone + 构建（ms） | 23584 | 23175 | 23796 |
| 编辑 3 文件 + npm test + git diff（ms） | 1569 | 1595 | 1572 |
| npm ci，1381 文件（ms） | 2652 | 2433 | 2515 |

- **关审计无可见开销**（与改动前之差小于同树 5 轮波动）。**开审计时挂钩本身占约 0.2%**（`Audit` 方法内计时：clone + 构建 24 s 共约 40 ms；单条约 15 µs 含 JSON 长度计，`exec` 约 45 µs）。上表 clone + 构建“开”慢 2.7% 系 5 轮固定按“关→开”跑所致，倒序先开后关 4 轮实测开着快 0.4%。
- **典型事件量**（开着，JSON Lines）：`git status ×30` 180 条 / 24 KB；`git clone + 构建`（251 次 exec）约 720 条 / 100 KB（Chromium 711 条，改动多半汇总成 `files`）；编辑 + 测试 49 条 / 6.7 KB；`npm ci` 15 条 / 2.4 KB（`node_modules` 仅汇总）。默认上限（20000 条 / 8 MiB）约容 27 次 clone + 构建；Chromium 跑完 238 步 e2e 后缓冲含 10850 条未满。
