# 审计记录

box 里跑的多半是别人写的命令（例如 AI agent 写的）。嵌入方要知道它们做了什么：起了哪些程序、改了哪些文件、连了哪里、碰到了哪些上限。打开审计后，内核把这些按进程和命令记成事件流，放在页面的内存里，可以读、订阅、导出。

先说清楚它是什么、不是什么：

- **这是给嵌入方看的可见性，不是安全边界。** 沙箱的边界仍然是 box 本身（见 [architecture.md](architecture.md)）。审计只记录发生了什么，不阻止任何事；它的取舍（汇总、挤掉旧事件）也意味着它不保证完整。
- **记录里可能有敏感内容**：命令行参数（可能带令牌或密码）、访问的 URL（可能带查询参数）、agent 工具调用的参数和结果摘要。转存或发出去之前请按自己的策略处理。
- **不记的东西**：环境变量、stdin 的内容、文件的内容、读文件（只记改动）、单个系统调用。
- **只在当前页面里。** 刷新就没了；缓冲满了最旧的被挤掉（`dropped` 说明丢了多少）。要留底，就订阅它，把事件存到页面之外（自己的服务器、IndexedDB 等）。
- **远程默认读不到。** 经 agent 通道（[agent-remote.md](agent-remote.md)）连进来的服务器要读审计流，页面必须在 `allow.tools` 里显式写上 `'audit'`；默认集合里没有它。

## 打开与读取

```ts
const box = await boot({ rootfs, audit: true });          // 或 audit: { capacity, capacityBytes, summarize, ignore, perDir }
box.audit.enabled;                                         // true
const { events, last, dropped } = await box.audit.read({ since: 0, limit: 1000 });
const stop = box.audit.subscribe((events) => save(events)); // 之后的新事件，约每 100 ms 一批
const lines = await box.audit.export();                    // 缓冲里的全部，JSON Lines
await box.audit.note({ type: 'turn', text: '…' });         // 页面自己的事件（见下）
```

Node 里是 `bootH5Box({ audit: true })`，也可以直接用 `kernel.audit`（`src/kernel/audit.ts`）。

- `read` 返回 `since` 之后的事件。`last` 是目前最新的 seq，下次把它作为 `since` 传入。`dropped` 是 `since` 之后已经被挤掉、读不到的条数。seq 从 1 起连续编号，中间有缺口就说明丢了。
- 没开审计时，`enabled` 为 `false`，`note()` 静默返回 0（不抛错），`read`、`subscribe`、`export` 报 `EINVAL`。默认不开。

| 选项 | 默认 | 说明 |
|---|---|---|
| `capacity` | 20000 | 缓冲最多保留多少条，超了挤掉最旧的 |
| `capacityBytes` | 8 MiB | 同时按 JSON 字节数限制；最新的一条总会保留 |
| `summarize` | `**/node_modules`、`**/.git`、`**/__pycache__`、`**/site-packages`、`**/.venv`、`**/.npm`、`**/.cache` | 这些目录里的改动只计数不逐条列出（picomatch 模式，匹配绝对路径）；`[]` 表示全部逐条列出 |
| `ignore` | `/proc`、`/dev`、`/sys`、`/run` | 这些目录里的改动完全不记 |
| `perDir` | 16 | 一条命令在同一个目录里最多逐条列出多少个改动，其余只计数 |

## 事件

每条事件都有这些字段：

- `seq`：编号。
- `time`：毫秒时间戳。
- `pid`：进程号。0 表示嵌入方（页面经 API 写文件）或内核自己。
- `cmd`：所属命令（资源组，[limits.md](limits.md)）。嵌入方起的进程是它的 pid；shell 会话里的命令（agent 的 bash 工具）是负数；同一条命令派生出的进程都带同一个 `cmd`。

| `type` | 字段 | 何时 |
|---|---|---|
| `command` | `kind`（`process` / `shell`），`limits`，`writable`（这条命令得到授予的写要授予的挂载的挂载点，[local-dir.md](local-dir.md) 的“写要授予”；没有就不在） | 一条命令开始：嵌入方起进程，或 shell 会话开始一条命令 |
| `command-end` | `ms`，`cpuMs`，`limits`（起过作用的上限） | 命令结束 |
| `exec` | `ppid`，`path`，`argv`（最多 4096 字符），`cwd` | 进程执行程序 |
| `exit` | `code` 或 `signal`，`cpuMs`，`peakBytes`，`ms` | 进程结束 |
| `file` | `op`，`path`，`mount`，`fs`；`bytes`、`size`、`truncated`（写），`to`（rename），`target`（symlink），`mode`（chmod） | 改动一个文件。写入在最后一次关闭时记一条，包括写了多少字节、关闭时的大小 |
| `files` | `path`，`mount`，`fs`，`ops`（各操作的次数），`bytes`，`since` | 只计数的改动：一条命令在一个目录里的汇总，每秒、命令结束时或读取时报一次 |
| `net` | `record`（`kind`、`host`、`port`、`method`、`url`、`status`、`bytes`、`route`、`ms`、`cut`） | 向外的 HTTP(S) 请求、WebSocket、TCP 连接，包括被白名单拒绝的 |
| `listen` | `port` | 开始监听 TCP 端口 |
| `limit` | `kind`，`scope`，`limit`，`count` | 碰到上限（同 `box.onLimit`） |
| `checkpoint` | `id` | 建了一个检查点（[snapshots.md](snapshots.md)） |
| `rollback` | `id`，`killed`（结束的进程数），`changed`（放回的条目数） | 回滚到检查点 `id`（见下） |
| 其他 | 自定 | `note()` 写入的事件，带 `source` |

`file` 的 `op`：`write`、`create`、`mkdir`、`mknod`、`symlink`、`link`、`unlink`、`rmdir`、`rename`、`chmod`、`chown`。

## 归属

- **进程与命令。** 文件改动、连接、监听都记在做这件事的进程名下，同时带上它所属的命令。shell 自身做的事（重定向写文件、内建命令）算到它当前正在执行的那条命令上。
- **HTTPS 归到发起它的程序。**
  - 经 fetch 网络（[fetch-network.md](fetch-network.md)）出去的 HTTPS，在 box 里是由内核的辅助进程 tlsproxy 解开 TLS 的。tlsproxy 为每个连接 fork 一个子进程。
  - 内核记下每个解开的连接是替谁建的。tlsproxy 的子进程再发请求时，按它手里那条连接找回原来的程序。
  - 所以 `net` 事件的 pid 和 cmd 是发请求的 curl、pip 或 git。两个进程同时请求不同的主机，各归各的（集成测试核对过）。
- **内核的辅助进程不记。** tlsproxy 这类进程（`spawnHelper`）以及它们的子进程，其 `exec`、`exit`、文件、监听都不出现在记录里。

## 汇总

一条 `npm install` 可以写上万个文件，逐条记会把缓冲挤爆，所以有两层汇总：

1. `summarize` 列出的目录（node_modules、.git 等）里的改动只计数，每个目录一条 `files`。
2. 其他目录里，一条命令在同一个目录里只逐条列出前 `perDir` 个改动，其余计入 `files`。
   - 终端里的交互 shell 从开到关算一条命令（agent 的 shell 会话则每条命令各算一条），所以 `perDir` 按整段会话累计：在 `/tmp` 里改过 16 次之后，那里的改动只计数。

**外部存储不受 `perDir` 限制。** 外部存储包括页面打开的本地目录、OPFS 目录、Node 的宿主目录和 Blob 挂载（`fs/extfs.ts` 的各种文件系统）。这些是用户自己的文件，所以每个改动都逐条列出；`summarize` 照常生效，node_modules 仍然只计数。

`/tmp` 和 `/var/tmp` 不在默认的 `summarize` 里：放在那里的脚本和下载的东西照样逐条记录。

**归类的代价。** 一个目录归哪一类（`ignore`、`summarize` 或逐条列出）由它最短的、被模式匹配上的前缀决定。
- 上级已经归过类时就沿用上级的结果，只拿模式测还没归过类的那几层，每层测一次。结果按路径记住，至多 4096 个目录，最早的先丢。
- 结果只取决于路径和模式，模式在记录的整个生命周期里不变，所以改名、删除都不会让记住的结果过时。
- 实测：`mkdir -p` 一条 2047 层的链，以前要占内核线程约 35 秒（每个新目录把所有前缀重测一遍），现在约 70 毫秒。
- 这些模式在内核线程上、对 box 里的程序起的路径名做匹配。不要用会回溯的写法，例如重复的扩展通配、一个路径段里好几个 `*`。

## 页面与远程的事件（note）

- **页面自己的事件。** `box.audit.note({ type, … })` 让页面写入自己的事件，例如 agent 的一轮对话。
  - 内核的类型不能用，否则报 `EINVAL`。这些类型是 `command`、`command-end`、`exec`、`exit`、`file`、`files`、`net`、`listen`、`limit`、`checkpoint`、`rollback`。
  - 一条事件的 JSON 最多 8 KiB。
- **`source` 由页面一侧写入，事件本身改不了。** 页面直接写的是 `'page'`，经 agent 通道写的是 `'remote'`，并带 `connection`（标识这次连接，每次连上都换新的）。
  - 事件里自带的 `source`、`connection`、`pid`、`cmd`、`seq`、`time` 一律丢掉，pid 恒为 0。所以 note 冒充不了内核的事件。
- **内核自己的标记走另一个入口**（`Audit.mark()`：检查点与回滚），不经过 `note()`。

### agent 工具调用

agent 工具层（[agent.md](agent.md)）的适配器（Claude、OpenAI、通用工具、MCP）在 box 开着审计时，为每个模型发来的工具调用记两条：

- `tool`：`call`（这个 toolkit 内唯一的编号），`name`，`args`（参数的 JSON，截到 1 KiB）。桌面工具（[agent.md](agent.md)“桌面工具”）同样记：
  `desktop_look`、`desktop_input`、`desktop_manage`，Claude 的 computer use 工具集的成员记作 `computer.<成员>`（`computer.left_click`），
  OpenAI 的 `computer_call` 记作 `computer`；`args` 里有模型打的字与坐标，截图的字节不记（结果摘要只有文字）。键鼠本身合成器不另记。
- `tool-end`：`call`，`ms`，`ok`，`result`（结果摘要，截到 1 KiB），`cmds`（这次调用跑过的命令的 `cmd`，可以据此找到这些命令的进程和文件改动）。

页面上的 `AgentToolkit` 直接写，`source` 为 `'page'`。服务器上的 `RemoteToolkit` 经 `audit.note` 写，`source` 为 `'remote'`。后者是远程一方的自述：页面只能确认它来自哪条连接，不能保证内容属实。命令和文件事件仍由内核记录，不依赖这份自述。

## 经 agent 通道

- **`audit.read`**（分组 `audit`，**默认不允许**）：
  - 参数 `since`、`limit`（最多 5000）、`waitMs`。
  - 有事件就立刻返回；没有就最多等 `waitMs`（上限 30 秒），等到新事件或超时。
  - 每条连接同一时刻只能有一个在等的读，第二个回 `busy`。
  - 页面没允许时回 `not_allowed`，错误信息说明要在 `allow.tools` 里加上 `'audit'`。
- **`audit.note`**（不受分组限制）：
  - 参数 `event`，记为 `source: 'remote'`。
  - box 没开审计时静默返回 `{seq: 0}`。
  - 每个 box 按令牌桶限速：每秒 50 条，最多攒 100 条。超了回 `rate_limited`，不排队。
- **能力在握手时告知。** 握手里的 BoxInfo 带 `audit: true`，表示这个 box 开着审计。`RemoteToolkit.audit` 就是这个值。
- 客户端接口：`kit.auditRead({ since, limit, waitMs, signal })`、`kit.auditNote(event)`。

页面允许读取时：`serveToolkit(kit, connect, { allow: { tools: [...DEFAULT_TOOL_GROUPS, 'audit'] } })`。

## 快照与回滚

- **审计流不进快照。** 它在内核的内存里，不在文件系统里，所以不属于检查点，也不进导出的层；`box.clone()` 出的 box 审计流从空开始（是否开着随克隆的启动选项）。
- **检查点**记一条 `checkpoint`，**回滚**记一条 `rollback`，都由内核在 `KernelService.snapshot()`、`restoreSnapshot()` 里经 `Audit.mark()` 写入，不经过 `note()`。agent 的 checkpoint、rollback 工具和远程的 `snapshot.*` 都走这里，另有各自的 `tool`/`tool-end`。
- **回滚不回退审计流。** 检查点之后记下的事件都还在。
- **回滚造成的文件变化不逐条记。** 回滚直接把记录放回 inode，不经过 VFS，审计的挂钩看不到；它改了多少由 `rollback` 的 `changed` 说明。被它结束的进程照常各记一条 `exit`（`signal: 9`）。

## 演示页

演示页启动时就打开审计。状态栏的 activity 按钮展开活动面板，显示最近 200 条事件，按类型着色；“export JSON Lines” 下载缓冲里的全部事件（`demo/activity.ts`）。

## 开销

量具在 Node 宿主里跑，git 的两项用 box 里一个 1000 个文件的仓库。三棵树交替各跑 5 轮：关审计、开审计、改动前。

| 量（5 轮的中位数） | 改动前 | 关 | 开 |
|---|---|---|---|
| 系统调用往返（ns） | 3446 | 3606 | 3331 |
| fork + exit + wait（µs） | 44432 | 43893 | 43815 |
| git status ×30（ms） | 4248 | 4023 | 4055 |
| git clone + 构建（ms） | 23584 | 23175 | 23796 |
| 编辑 3 个文件 + npm test + git diff（ms） | 1569 | 1595 | 1572 |
| npm ci，1381 个文件（ms） | 2652 | 2433 | 2515 |

- **不开审计时看不出开销。** 每个挂钩点只多一次 null 判断，不加 kcall，也不进分发。上表里“关”与“改动前”的差，都小于同一棵树 5 轮之间的起伏。
- **开着时，挂钩本身花的时间约占 0.2%。** 在 `Audit` 的方法里计时：一次 git clone + 构建约 40 ms（总共约 24 s）。
  - 一条事件约 15 µs，含按 JSON 记字节；`exec` 约 45 µs。
  - 上表里 clone + 构建开着慢 2.7%，是因为那 5 轮固定按“关、开”的顺序跑。倒过来先开后关再跑 4 轮，开着的反而快 0.4%。
- **典型的量**（开着，JSON Lines）：
  - git status ×30：180 条、24 KB；
  - git clone + 构建（251 次 exec）：约 720 条、100 KB（Chromium 里 711 条），以 exec、exit 为主，改动的文件多半汇总成 `files`；
  - 编辑 + 测试：49 条、6.7 KB；
  - npm ci：15 条、2.4 KB，`node_modules` 只记汇总。
  - 按默认上限（20000 条、8 MiB），能装下约 27 次 clone + 构建。
  - 演示页把整套 e2e（238 步，在 Chromium 里）跑完，缓冲里有 10850 条，还没到上限。

## 测试

- **单元**（`tests/unit/audit.test.ts`）：
  - 按条数和字节挤掉最旧的事件，以及 `dropped` 的计算；
  - 多次挤掉之后顺序不乱，批量投递；
  - 保留类型、空类型和超过 8 KiB 的事件被拒绝；
  - `source` 不能伪造，以及 `mark` 的检查点与回滚。
- **集成**（`tests/integration/audit.test.ts`）：
  - 没开审计时的行为；
  - 一条命令的进程和文件归属，`/tmp` 逐条记录；
  - `perDir` 和 `summarize`，宿主目录不受 `perDir` 限制；
  - note 与内核事件分开；
  - 检查点与回滚各一条，回滚放回的文件不逐条记、结束的进程照记 `exit`，回滚后之前的事件还在，克隆的 box 从空开始；
  - 订阅与导出；
  - HTTPS 归到发起的 curl：两个并发的请求各归各的，tlsproxy 不出现；
  - 工具调用的 `tool`/`tool-end` 与命令编号，远程的工具调用记为 `remote`；
  - 远程默认不能读但能写 note，放开后能读，长轮询，每条连接只能有一个在等的读，限速，没开审计时静默。
  - 没有 demo/apps 时，需要 BusyBox、curl 的用例会跳过，其余用自带的工具箱照样运行。
- **e2e**（`tests/e2e/steps/86-audit.mjs`，Chromium）：在演示页的终端里敲一条命令，它的改动出现在活动面板里；导出的 JSON Lines 带 pid。
