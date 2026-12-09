# WordCraft / GridCraft 自带 MCP 与控制通道探索

> 现状（2026-11-28 探索，原型脚本在 [prototypes/craft-mcp/](../prototypes/craft-mcp/README.md)）：
> 1. **实时控制桌面窗口已改走 Unix 域套接字 `ctl`（不经 MCP）**：自 2026-12-05 起 WordCraft / GridCraft 等办公程序已合为单文件（`/usr/bin/*-cli` 为符号链接），并常驻每进程 Unix 套接字控制口（见 [craft-onebin.md](craft-onebin.md)），原方案乙（TCP `--control` + `mcp --connect` + 内核隐藏 Portal 端口）不再采用。
> 2. **盒内无界面 MCP 原样保留、桥接未做**：合并二进制中的 `wordcraft mcp` / `gridcraft mcp`（及 TCP `--control`）均原样保留且盒内可直接经 `box.run(..., { openStdin: true })` 运行；原方案甲（`h5box/agent` 通用盒内 MCP 桥）与方案丙（`desktop_look` 原生工具提示）未实现，留待后续统一 MCP 设计（[handover.md](handover.md)）。
>
> 配方与许可清单见 [third-party-programs.md](third-party-programs.md) 与 `tools/toolchain/rust/craft/{wordcraft,gridcraft}.env`（仍钉住 `wordcraft@77a530b1` / `craft-libs@b436ae99` 与 `gridcraft@296a4bf9` / `craft-libs@8fa4db64`；2026-11-28 核对上游最新 `main` 时两者的 MCP 与控制协议无变化）。下文只留读本仓代码推不出的上游协议暗坑、双副本覆盖、盒内安全与回环暴露、实测数字及后续若做 MCP 桥的设计约束。

## 上游 MCP 与控制协议的暗坑

两程序源码不在本仓库内，以下上游实现差异与陷阱无法从 h5box 源码推出：

- **共用同步单线程服务，不支持取消**：WordCraft 与 GridCraft 均基于 `craft-mcp-server`（GridCraft 上游 `docs/architecture.md` 写“手写 JSON-RPC”已过时），stdio 换行分隔 JSON-RPC 2.0、日志走 stderr，协议 `2025-06-18`（兼容 `2025-03-26`/`2024-11-05`），批量上限 `1000`。`Server::serve()` 为同步单线程逐行循环，通知仅认 `notifications/initialized`、**忽略 `notifications/cancelled`**——超时或 `AbortSignal` 必须结束子进程，否则迟到回复会错位污染后续管道。
- **两程序的不对称差异（桥接必做归一化）**：
  - **单行上限 `max_line`**：WordCraft **1 MiB**（超限回 `-32600` 并继续服务），GridCraft **16 MiB**。
  - **未知工具 / 坏参数返回形态**：WordCraft 设 `tool_errors_as_results: true`，回普通 `tools/call` 结果加 `isError: true`；GridCraft 设 `false` + `precheck_request`，回 JSON-RPC 错误 `-32602`。
  - **路径隔离**：WordCraft 无界面 `mcp` **强制同时传入** `--automation-read-root DIR` 与 `--automation-write-root DIR`（目录须已存在，否则退出码 1；越界回 `isError: true`）；GridCraft **没有任何根目录参数**，可读写盒内任意路径。
  - **工具面、无 GPU 渲染与标注缺陷**：
    - WordCraft 共 **18** 工具（**14** 个无界面可用；674 条引擎命令，上游文档写 `>270` 已过时），`screenshot`/`click`/`key`/`ui_inspect` 仅桌面可用（无界面回 `isError: true` / `NEEDS_APP`）；**`render_page` 无界面且无需 GPU 即可用**（`vello_cpu` 直接返回 base64 PNG MCP `image` 块，盒内实测 612×792 含简体中文无方框）；多文档经 `list_documents` + `doc` 参数寻址（**不切换活动文档**）；全量工具未设 `destructiveHint`；资源 `wordcraft://{document,commands}`。
    - GridCraft 共 **22** 工具（**21** 个无界面可用；391 条命令、516 个工作表函数），**无无界面渲染工具**；`screenshot` 仅 `--connect` 可用（无界面回 `isError: true`），把 PNG 写入 `path` 并返回 JSON 文本——**坑：上游源码把 `screenshot` 标为 `readOnlyHint: true`（实际写磁盘），且全量 22 个工具（含写盘工具）均标 `destructiveHint: false`，桥接须覆盖、不得直信上游标注**；多窗口经 `list_windows` + `window`/`doc` 寻址（16 个工作簿工具）；资源 `gridcraft://{workbook,commands,functions}`。
- **上游 `--connect` 与 TCP 控制通道陷阱**：
  - WordCraft 的 `wordcraft-cli mcp --connect` 被上游**有意硬拒绝**（退出码 1，引 `#3695`/`#5819`），因桌面控制通道未实现根目录隔离；尽管 `wordcraft_mcp::Remote::lazy` 仍在源码中，绕开拒绝（解封 CLI 或直连桌面控制口）即等价于放弃根目录约束。
  - 两个 `Remote` 重连语义相反：WordCraft `Remote::lazy` 惰性重连、每次重读令牌文件、**写操作遇未知结局不重放**；GridCraft `Remote` 启动即连（连不上直接退出）、只缓存首次令牌不重读、且**对所有方法失败无条件重试一次（含写操作，有重复写入风险）**。
  - TCP `--control PORT`（合一二进制中显式传参或设 `*_CONTROL_PORT` 时仍启用）：均绑 `127.0.0.1:PORT`（WordCraft 端口须 `1–65535`，不认 `0`）；未通过 `--control-token` / `*_CONTROL_TOKEN`（WordCraft 另支持 `--control-token-file` / `WORDCRAFT_CONTROL_TOKEN_FILE` 读既有文件）指定令牌时，自动写 `0600` 256 位十六进制令牌文件——WordCraft 写 `$XDG_CONFIG_HOME/wordcraft/control-key.local-<port>`（退出时删，单行 1 MiB、16 并发连接），GridCraft 写 `$XDG_RUNTIME_DIR/gridcraft/control-<port>.token`（缺省 `~/.cache/gridcraft/...`，**退出时不删**、下次覆盖，单行 64 MiB、未认证首行 4 KiB、16 待认证连接），认证超时均 10 s；经命令行参数或环境变量直接传令牌时不落盘。

## 无界面改盘与已打开窗口的双副本冲突

核对两程序钉住引擎源码并在盒内以双无界面会话实测（[overwrite-connect.mjs](../prototypes/craft-mcp/overwrite-connect.mjs)；桌面与 CLI 共用引擎 `file.open`/`file.save`，真窗口未在该脚本中复测）：

- **必然静默覆盖**：两程序均**无文件监视**（`Cargo.lock` 无 `notify`/`inotify`）、**保存前不核 `mtime`/摘要**（写临时文件后原子 `rename` 覆盖）、**无 `file.reload`/`file.revert` 命令**，且打开后一次性读完即关 fd（无 `flock`/`fcntl` 锁，`/proc/<pid>/fd` 查不到窗口开着哪个文件）。对已打开路径再调 `file.open` 只激活旧内存副本并返回 `alreadyOpen: true`，不重读磁盘——实测窗口侧随后保存会**静默丢弃**无界面会话写入的全部修改。
- **规避与识别局限**：
  - 实时修改已打开窗口走每进程 Unix 套接字 `ctl`（单实例共用同一 `Session` 与撤销栈；见 [craft-onebin.md](craft-onebin.md)）。注意窗口与控制口并非“一窗一口”：`WindowInfo` 含 `pid` 与 `appId`，**同进程多文档窗口**共享同一 `pid` 控制口（靠 `doc` / `window` 参数寻址），**多进程**各占独立控制口；目前两程序 `tools/toolchain/desktop/{wordcraft,gridcraft}.desktop` 均未设 `SingleMainWindow=true`（且 `box.display.launch()` API 本身每次开新实例），防同一文件开两个桌面进程互覆须靠单实例路由 `file.open` 或启动器登记。
  - 无界面改盘（MCP 或 CLI）应写到新路径或独立 `--automation-write-root` 输出目录，勿原地覆盖已打开文件。
  - **外部识别与参数拦路径不是可靠边界**：`box.display.windows()` 标题只有文件名不含目录；经文件选择框打开的文件不在 `launch(..., { files })` 或 `/proc/<pid>/cmdline` 里且无常驻 fd；桥接按参数名拦路径也拦不住 `execute`/`execute_command` 直接调引擎保存命令。只可作给模型的提示规矩，不能当安全或正确性边界。

## 盒内安全边界与回环 TCP 暴露

- **默认 root 下令牌与套接字权限不隔离同盒进程**：盒内进程默认全为 root（uid 0）；尽管 `src/kernel/fs/procfs.ts` 中 `/proc/<pid>/{environ,environ.wali}` 为 `0o400`（`cmdline` 为 `0o444`），`0600` 令牌文件与 Unix 控制套接字仍归 root 所有，同盒任意 root 进程均可读取或连接。能在盒内跑命令的本就拥有盒内全部权限（不新增盒外缺口），但控制通道无法隔离同盒不可信子进程。
- **挂载目录与 `writable: 'granted'`**：GridCraft 无界面 MCP 与两程序桌面控制通道均无根目录约束，盒内挂载可写宿主目录 / OPFS / 持久卷时可读写整个挂载点。启用 `writable: 'granted'`（[local-dir.md](local-dir.md)）时：读不受限；无授予的无界面 MCP 桥写得 `EROFS`；`box.display.launch()` 无 `writable` 选项，经桌面起的程序不带授予；仅当嵌入方用带 `writable` 的 `box.run()` 启桌面程序时，其整个运行期持有该授予，连其控制通道会借到写权（读源码推断，未实测）。开着 `bash` 时 GridCraft 缺根目录限制不比 `bash` 多给权限（路径限制只约束文件工具，见 [agent-remote.md](agent-remote.md)“安全边界”）；**仅暴露办公 MCP 而不开 `bash` 的嵌入方须知 GridCraft 等价于可读写全盒**。
- **为什么盒内不该用 TCP `--control`（改走 Unix 套接字的理由）**：虽然 `src/kernel/net/ports.ts` 已按 `bindScope` 区分绑定地址处理绑定冲突与盒内路由，但 `Socket.listen()` / `announce()`（`src/kernel/net/socket.ts`）、`listeningPorts()`（`src/kernel/service.ts`）与 `connectFromHost()`（供 `connectPort()` 与 `httpOpen()` 共用）**有意不按绑定地址过滤**——开发服务器默认只绑回环，端口预览正依赖“不分地址、监听即 `onPortal`”（不可把这当 bug 按地址一刀切屏蔽回环，否则会破坏所有回环开发服务器的预览）。其中 `announce()` / `listeningPorts()` 仅跳过 `internalPorts`（目前只登记 fetch 网络的 `tlsproxy`，`portService()` / `stopPortal()` 对其拒 `EPERM`），`hostConnection()` 连 `internalPorts` 也不滤。在 Node 宿主 `bootH5Box()` 中实测监听 `127.0.0.1:7979` 立即触发 `onListen` / `listeningPorts()` 并可由 `box.connect(7979)` 连入（Node 宿主无 `enablePortals()`，未实测浏览器 `onPortal` 回调本身）：
  - 开发者视图（`demo/main.ts`；首页桌面 `demo/desktop.ts` 不订阅 `onPortal`）会把每个 `onPortal` 端口自动塞进预览 iframe（发 HTTP GET 得 502）并挂 `share` 按钮（误点经中继暴露公网）；调 `box.stopPortal(port)` 会直接终止桌面进程。
  - 按 Portal 现有设计，同源页面可经 SW `CONNECT_REQUEST`（`src/portal/sw.ts`、`client.ts`）拿到直达任意监听端口的原始 TCP 流（见 [architecture.md](architecture.md)“Portal：流式响应、原始连接与 WebSocket”与“隔离的源”）；上游本身也按“本机任何程序和网页均可连入”设计、只靠 256 位令牌认证，且 HTTP 请求首行非 `auth` 即立即拒绝并断连，故“同源页面可达回环端口”并非控制口新增缺口，真正对控制口特有的风险是上述误预览/误分享/误杀，以及不可信同源页面连占 16 条未认证连接 10 秒触发 DoS。
  - 正式方案改用每进程 Unix 域套接字（[craft-onebin.md](craft-onebin.md)），彻底绕开端口表与 Portal 副作用，也避免 `.desktop` 写死固定端口导致多进程 `EADDRINUSE` 静默失效。若未来确需隐藏私有 TCP 端口，只需让其不进 `onPortal` / `listeningPorts()`（参照 `internalPorts`，同时挡 `stopPortal`），不必按绑定地址一刀切屏蔽回环，也不必在 SW 中拦截 `CONNECT_REQUEST`。

## 实测数字（盒内无界面 MCP vs 原生对照）

> **口径注意**：以下 MCP 耗时与内存测于 2026-11-28，使用 **v0.6.0 独立 CLI 产物**（`wordcraft-cli.wasm` 27 MiB、`gridcraft-cli.wasm` 9.7 MiB；原生对照为同提交 Linux x86-64 ELF 74 / 28 MiB，`rustc 1.100.0`），Node 22.23.5 宿主空载串行，脚本 [`prototypes/craft-mcp/probe.mjs`](../prototypes/craft-mcp/probe.mjs)（`--runs 5 --json`）。**当前程序包已合并为单文件**（`wordcraft.wasm` 57.3 MiB、`gridcraft.wasm` 25.3 MiB，[third-party-programs.md](third-party-programs.md)），合并后的 MCP 冷启动编译时间未重测（预计高于下表）；`ctl` 在 Chromium 153 下的实测见 [craft-onebin.md](craft-onebin.md)。

### 启动、调用耗时与内存（2 vCPU Xeon @ 2.30 GHz，5 次 最小 / 中位 / 最大，ms）

| 项 | WordCraft 盒内 | WordCraft 原生 | GridCraft 盒内 | GridCraft 原生 |
| --- | --: | --: | --: | --: |
| 冷启动至 `initialize`（1 次，含首次编译） | **727.8** | — | **315.4** | — |
| 热启动至 `initialize`（同 box 缓存后） | 75.5 / **92.1** / 129.7 | 15.6 / **17.0** / 28.2 | 4.9 / **6.2** / 10.7 | 12.5 / **13.4** / 15.9 |
| `tools/list` | 1.9 / **4.8** / 7.3（6.0×） | 0.7 / **0.8** / 1.0 | 4.7 / **7.0** / 10.5（6.5×） | 1.0 / **1.1** / 1.1 |
| 常规编辑 / 查询（各 4 项中位）¹ | **3.5–7.3**（7.7–11.5×） | **0.5–0.8** | **2.4–3.6**（3.2–5.5×） | **0.7–0.8** |
| 保存（`.docx` / `.xlsx`） | 27.8 / **39.4** / 46.1（5.4×） | 7.0 / **7.4** / 8.6 | 5.4 / **7.0** / 13.0（**0.7×**） | 9.5 / **10.0** / 11.3 |
| `render_page`（612×792 PNG，无 GPU） | 65.5 / **78.1** / 97.8（10.7×） | 7.3 / **7.3** / 12.3 | — | — |
| 线性内存 / 原生 `VmRSS`（初始化 → 基准后）² | 8.71 → **34.78 MiB**（1→2 线程） | 9.64 → 43.38 MiB（1→2） | 2.64 → **3.55 MiB**（1 线程） | 5.67 → 14.39 MiB（1） |

- ¹ WordCraft 4 项中位（盒 / 原生，ms）：`new_document` 6.9 / 0.8、`type_text` 3.7 / 0.5、`get_text` 3.5 / 0.5、`inspect_document` 7.3 / 0.6（原生第 1 次样本 109.5 ms 因首次字体/排版初始化，盒内基准前功能校验已预热）。GridCraft 4 项：`write_range`（4×2 含 `SUM`）3.0 / 0.8、`read_range` 3.6 / 0.7、`evaluate_formula` 3.0 / 0.7、`inspect_workbook` 2.4 / 0.7。
- ² 盒内为 `box.usage()` Wasm 线性内存（不含宿主 JS/V8 Worker 开销），原生为 `/proc/<pid>/status` `VmRSS`。WordCraft 首次排版/字体加载后内存涨 ~4× 并拉起辅助线程；GridCraft 全程单线程、增量 <1 MiB。
- **另机复跑（Node 22，4 vCPU，同脚本，无原生对照）**：冷启动 WordCraft 366 ms / GridCraft 180 ms；热启动中位 55 / 5.4 ms；常规调用中位 0.8–4.4 ms，`save_document` 12 ms、`save_workbook` 4.2 ms、`render_page` 39 ms；WordCraft 编辑后 38.8 MiB（4 线程）。量级一致，绝对值随机器变化。
- **两处盒内反超（推断，未实测）**：GridCraft 盒内热启动中位（6.2 ms）快于原生 `child_process.spawn`（13.4 ms），推测与 Worker 复用、模块缓存及两边计时起点有关；`save_workbook` 盒内（7.0 ms）快于原生（10.0 ms），推测因盒内 `/work` 在 `memfs` 而 GridCraft 保存时调 `sync_all` 触发原生真写盘。

### 工具定义体积与 Token 成本

按 `toolDefinitions('anthropic', ...)` 序列化字符数实测（粗估 4 字符 ≈ 1 token，未跑分词器；`DESKTOP_TOOLS` 与 1280×800 整屏截图 1,334 Claude 视觉 token 基线见 [agent.md](agent.md)“桌面工具（默认关）”）：

| 工具集 | 工具数（全量 / 过滤 UI） | Anthropic JSON 字符数 | 粗估输入 token | 相对 1 张 1280×800 截图 |
| --- | --: | --: | --: | --: |
| WordCraft MCP | 18 / 14 | 8,677 / 7,451 | ~2,170 / ~1,860 | ~1.4 张（过滤后） |
| GridCraft MCP | 22 / 21 | 18,527 / 18,212 | ~4,630 / ~4,550 | ~3.4 张（过滤后） |

两者同时常驻约 **6.4k token**（且常驻进程约占 35 + 4 MiB 线性内存），对不处理办公文件的会话偏重，宜默认关闭、按需启用。

## 后续若接盒内 MCP 桥的设计约束与取舍

实时控制运行中桌面窗口的 `ctl`（`/usr/bin/ctl`、`/usr/share/doc/h5box/office-ctl.md`）**已落地**且指引已写入镜像的 `/etc/h5box/agent.md`（`tools/userland.mjs`、`tools/mkrootfs.mjs`），经桌面进程保有**跨调用会话态**（共享 `Session` 与撤销栈）。相对地，面向无界面场景的“零期”验证路线尚未写入 `/etc/h5box/agent.md`：不写桥接代码，仅在 `/etc/h5box/agent.md` 写清无界面一次性 CLI 用法（`wordcraft-cli run`/`text`/`inspect`/`render`、`gridcraft-cli run`/`cat`/`eval`），0 工具定义 token、无需 GPU、靠现有 `bash` 即可改文档/读回/渲染核对，代价是每次起进程（盒内热启动几十毫秒，浏览器未测）、**无跨调用会话态**；可先用它验证下游是否真需要无界面有状态会话，再决定是否投入 ~6.4k token 与常驻内存做盒内 MCP 桥。

若后续按统一 MCP 方向落地盒内 stdio MCP 桥（原型 [bridge-demo.mjs](../prototypes/craft-mcp/bridge-demo.mjs)）或 `desktop_look` 提示，须守住以下设计取舍与约束：

- **复用上游 MCP schema，不宿主重写控制协议映射**：将实时控制窗口或办公能力暴露为 MCP 工具时，对比过“经 `*-cli mcp` 复用上游 schema”与“由宿主直连控制协议并自己翻译工具调用”两条路；后者虽省一个 Wasm 进程，但宿主须自维护两程序全部 40 个工具的 schema 与 `engine.execute` 映射，维护成本高，**已否决**（即使控制通道已改走 Unix 套接字 `ctl`，后续若考虑把 `ctl` 封装成 MCP 工具仍面对同一取舍，不建议重写一套）。
- **包边界与拆块**：须用零依赖 JSON-lines 客户端（`src/agent/AGENTS.md` 禁把 `@modelcontextprotocol/server` 引入浏览器包 `dist/agent.js`），可照 `agent.desktop.js` 按需拆块。
- **同步工具表与无状态边车**：`genericTools`/`claudeTools`/`createMcpServer` 同步生成工具清单，且 `examples/agent-remote/sidecar.ts` 每条 HTTP 请求重建 `McpServer`——桥须在初始化握手后缓存只读工具快照（`RemoteToolkit` 亦须缓存，勿每请求重拉）。
- **命名、错误与标注归一化**：前缀用 `<server>__<tool>`（避 `.`/`:` 被模型 API 正则拒）；把 `-32602` 与 `isError: true` 统一为 `ToolOutput { isError: true }`；支持过滤无界面不可用工具并覆盖上游错标（如 GridCraft `screenshot` 错标 `readOnlyHint: true` 以及全量工具标 `destructiveHint: false`）。
- **取消与进程死亡语义**：超时或 `AbortSignal` 必须结束子进程（`proc.kill()` → `box.terminate(pid)`，防单线程服务迟到回复错位）；进程意外退出或被杀**不静默重放**（照 `src/agent/AGENTS.md` 报错说明未保存内存文档已丢失，提示模型核对磁盘）。
- **远程通道边界**：若接入 `src/agent/remote/`，作为默认关闭的 `ToolGroup`；命令与 `--automation-*-root` 只能由页面侧配置，远程不得指定任意命令或放宽根目录；图片块（`render_page`）复用 `DATA` 帧并经 `toolImage()` 从字节重验。
- **与 `desktop_look` 配合（防提示注入与误覆盖）**：按 `WindowInfo.appId`（`ai.storyteller.wordcraft`、`ai.storyteller.gridcraft`）附提示语时，文案须来自嵌入方/白名单、**不拼接不可信窗口标题**，且严格区分“实时改窗（`ctl`）”与“无界面改盘（不刷新窗口、会互覆）”。若经控制通道实时驱动窗口，执行前还应配合 `box.display.operator()` 用户优先仲裁（请求虽在 `App::logic` 帧间执行无内存竞争，仍会与用户按键争焦点与选区；见 [display.md](display.md)“输入的来源与仲裁”）。

## 未测项与待定项

- **未实测项**：
  1. 浏览器（Chromium / Firefox / WebKit）中 `wordcraft` / `gridcraft` MCP 模式的冷/热启动耗时，以及合一单文件后的 MCP 启动增量（本文 MCP 耗时均测自 Node 22 + v0.6.0 独立 `*-cli.wasm`）。
  2. 真实浏览器 GPU 下桌面版 TCP `--control` + `gridcraft-cli mcp --connect` 的端到端表现（含 WebGL2/EGL + Wayland 多窗口下的 `request_repaint` 唤醒重绘与截图预算表现）：[overwrite-connect.mjs](../prototypes/craft-mcp/overwrite-connect.mjs) 仅在盒内用 `busybox nc` 模拟服务器（对每行均答 `ok`）实测**通过**了 `gridcraft-cli mcp --connect 7979` 的客户侧与回环链路（自动读 `/root/.cache/gridcraft/control-7979.token`、首行发 `auth`、把 `inspect_workbook` 转成 `document.inspect`），未验证桌面版控制端本身；Unix 套接字 `ctl` 已另在 Chromium 实测，见 [craft-onebin.md](craft-onebin.md)；原生 Linux 桌面版控制实测见 [gridcraft-explore.md](gridcraft-explore.md)。
  3. 经带 `writable` 的 `box.run()` 启桌面程序时控制通道继承写授予的实测。
- **待定项**：盒内 stdio MCP 桥是否及如何并入后续统一 MCP 架构（[handover.md](handover.md)）；办公 MCP 工具的默认关闭策略，以及 GridCraft 缺少根目录限制在“无 `bash` 仅办公 MCP”场景下的边界约定。
