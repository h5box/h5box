# 给 AI agent 用的执行沙箱

> 现状：模型循环跑在 box 外（嵌入页面或后端），box 只执行命令、改文件，不调用任何模型 API、不要凭据。公共 API 入口在 [src/api/h5box.ts](../src/api/h5box.ts)、[src/api/exec.ts](../src/api/exec.ts)；agent 层（`h5box/agent` → `dist/agent.js`，源码 [src/agent/](../src/agent/)，仅依赖公共 API）提供保持状态的 shell 会话、后台进程、文件工具、读图片、桌面工具（默认关）及 Claude / OpenAI / 通用函数工具适配；MCP 适配走独立服务端入口 `h5box/agent/mcp`（[src/agent/mcp.ts](../src/agent/mcp.ts)，不进浏览器包 `dist/agent.js`）。远程部署、协议与 MCP 见 [agent-remote.md](agent-remote.md)；无共享内存回退的精简 box（`LiteBox`）见 [lite.md](lite.md#命令会话宿主命令与-agent)“命令、会话、宿主命令与 agent”。

## 跨模块约定与公共 API 暗坑

- **错误判别**：`dist/agent.js`、`dist/agent.desktop.js` 与源码各带一份 `ToolError` 类，判断必须用 `isToolError(err)`，**不能用 `instanceof`**。
- **单源文本契约**：本地与远程子类（`AgentToolkit`/`RemoteToolkit`）只提供结构化操作、不各自拼模型文案；给模型的文本统一由基类 `Toolkit`（[src/agent/toolkit.ts](../src/agent/toolkit.ts)）、`Desktop` 与各适配层生成，使本地与远程同调用逐字一致。
- **输出截断与 `isError` 边界**：公共 API（`box.exec`）stdout/stderr 各留 1 MiB（超出按 UTF-8 字符边界留头尾，回调 `onStdout`/`onStderr` 给全量）；`Toolkit` 给模型默认截到 `maxOutputChars = 30,000` 字符，`AgentToolkit` 传给会话的 `maxOutputBytes` 为每路 `Math.ceil(maxOutputChars / 2)` 字节（合并流 `output` 为两倍字节后再按字符裁）。bash 工具命令执行返回结果时，**非零退出码不算出错**（只写末尾文本），仅超时、中止、shell 丢失、命令级 CPU 上限击杀或 `writeBackErrors` 才设 `isError: true`（前置参数错、box 错或远程断线在 `guard()` 中同样置 `isError: true`）。
- **进程结束与停服务**：
  - `box.exec` 不给 `stdin` 时立即 EOF（防读 stdin 的程序挂住）；命令中 `&` 放后台的子进程在正常结束时继续运行，超时或中止（`AbortSignal`）时随整个命令组一并结束（`terminateTree` 反复向内核发整树信号直到清空，先 `SIGTERM`+`SIGCONT`，宽限期默认 2000 ms 后 `SIGKILL`）；**中止不抛 `AbortError`**，`box.exec` 与 `sh.run` 均正常 resolve 并返回 `aborted: true`（信号已中止时 `box.exec` 直接返回 `aborted: true, pid: 0`）；被信号结束时 `exitCode` 为 `null`。`box.run` 默认读完 `stdin` 即 EOF，持续写入须带 `{ openStdin: true }`；宿主启动的进程各自成新会话与新进程组首进程。
  - **停会话里的后台服务禁杀 `-pgid`**：会话 shell 无作业控制，后台任务与会话 shell 及同会话别的服务共享 `pgid`；改用 `box.stopPortal(port)`（见 [architecture.md](architecture.md)“Portal：流式响应、原始连接与 WebSocket”的“按端口停服务”）。
- **精简 box 适配要点**：`new AgentToolkit(box)` 无需分支，但 `offersCheckpoints` 与 `offersDesktop` 恒为 `false`、`kit.jobs` 报 `EOPNOTSUPP`、`LiteShell` 仅保工作目录与变量（不保函数/别名，整行失败时状态回退至执行前；详见 [lite.md](lite.md#命令会话宿主命令与-agent)“命令、会话、宿主命令与 agent”）。

## shell 会话（`ShellSession`）

实现见 [src/agent/shell.ts](../src/agent/shell.ts)。优先启动交互式 bash（`--norc --noprofile --noediting -i`，`--noediting` 关 readline 输入回显），缺失时回退 BusyBox `sh -i`；仅含 toolbox 的镜像无法起会话（无 `.`、函数与 `trap`）。默认环境叠加 `TERM=dumb`、`PAGER=cat`、`GIT_PAGER=cat` 并置空 `PS1`/`PS2`/`ENV` 防止提示符与启动脚本污染输出；同一会话内调用串行排队。

- **执行与状态保存**：每条命令写入 `/tmp/.h5box-agent/<id>/cmd.sh`，向 shell 发送 `. cmd.sh </dev/null; __h5box_mark N $?`：在 shell 自身求值以保留状态，强制 `</dev/null` 使读 stdin 的程序立即 EOF 而不吃后续命令；每条命令结束顺带写 `export -p` 与 `$PWD` 至该目录（位于 `/tmp`，快照回滚不动它，换 shell 时据此恢复目录与导出变量）。
- **纯标记归属，不按时间猜**：`__h5box_mark` 将带随机串的标记先打到 stdout、再打到 stderr，并 `return` 原 `$?`。内核按写入先后送达输出，先到的标记（某路被永久重定向时由另一路顶上）即结束命令，后到的丢弃。两次命令间后台任务的输出暂存（每路 64 KiB）并归入下一条命令开头。
- **命令组隔离**：每条命令开 `box.startCommand(shell)` 组，命令期间 shell 起的进程及其全部后代（`&`、`setsid`、双重 fork 被 init 收养、`nohup`）均留在组内，与别的命令/会话/`box.exec`/`kit.jobs` 隔离。`restart()`、`close()` 与换 shell 时一并清理所有历史命令组残留进程。
- **超时与中止策略**：
  - **超时**：先对 `-shellPid` 发 `SIGINT`（交互 shell 丢本行回 `$? = 130`，无作业控制下后台任务忽略 `SIGINT` 继续活，避免超时误杀模型放到后台的服务）；若 `killGraceMs`（默认 1000 ms）内 shell 未回（前台忽略 `SIGINT`），则 `terminateTree` 杀**整条命令的组**（此时该命令起的后台任务也会一并结束并列进 `ended`）并跑 `settle()`；仍不回或 shell 自退出时换新 shell（恢复目录与导出变量，丢失未导出变量、函数、别名与旧后台任务）。
  - **中止**（`AbortSignal`）：先发 `SIGINT`（等待期间每 50 ms 对命令组重发，防正在 `fork`/`exec` 之间的进程漏收首次信号），随后**无论 shell 是否回来**均结束整组、经 `settle()` 发 `jobs >/dev/null 2>&1` 与二次标记回收作业（避免 ash 在后续命令吐 `"Terminated"`，并保持 `cmd.rc ?? 130`），尽可能保留 shell（工作目录、变量、函数与更早命令的后台任务均在；若 shell 仍不回或已退则同超时换壳）。本机 Node 结束 7 个进程（bash）或 5 个（ash）约 **30–90 ms**。
  - **`stopping` 窗口必须从发出 `^C` 即起算**（不等收到命令标记）：内核一轮连续服务多个进程，首标记与作业紧接着写的输出常同轮到达；若等到监听标记才切换归属，bash `( … ) &` 子 shell 收 `^C` 往 stderr 写的换行或 ash 等下一行时被 `SIGCHLD` 打断往 stdout 写的换行会串进下一条命令。
- **上游 bash 竞争补丁**：`^C` 撞上 bash 在 `wait_for` 装 `SIGINT` handler 与存旧 handler 之间会误杀 shell；盒内在系统调用返回递送信号放大了窗口（命令刚起即中止约 1/200 复现），已打 `tools/toolchain/patches/bash-wait-for-sigint.patch` 屏蔽窗口（实测见 [toolchain.md](toolchain.md)“bash”）。

## 文件工具与宿主侧搜索

文件操作见 [src/agent/files.ts](../src/agent/files.ts)、[src/agent/walk.ts](../src/agent/walk.ts)；相对路径在 `AgentToolkit` 里按当前 shell 工作目录解析。

- **为什么 `glob`/`grep` 留在宿主侧**：内核只有一个线程，内核内大搜索会卡住全部进程的系统调用；宿主侧并发（上限 16）发短 `readdir`/`stat`/`readFile` 请求，进程系统调用夹在中间照常响应。同时不依赖镜像自带 `grep`/`find`（toolbox 的 `grep` 无 `-r`），正则用 JS 语法贴近 ripgrep。
- **走树与忽略约定**：`walk` 不进 `/proc`/`/sys`/`/dev`、不跟随符号链接；`grep` 另跳过二进制与 >4 MiB 文件（默认上限 200 匹配，`glob` 默认上限 1000 路径）。`.gitignore` 由 `ignore` 解析，自最近含 `.git` 的仓根向下各级叠合（深覆盖浅，不在仓内仅用搜索范围内规则），点名搜的路径即使被忽略仍照搜（同 `rg`）。默认总是跳过隐藏项（`.` 开头）与 `node_modules`（即使无 `.gitignore`）；**`noIgnore: true` 仅跳过 `.gitignore` 与 `node_modules`，不包含隐藏文件**，搜隐藏项须独立传 `hidden: true`（通用工具对应 `hidden`/`no_ignore`）。`.git` 在 `grep` 中恒跳过（除非搜索起点已在 `.git` 内），而 `glob` 模式显式点名隐藏目录、`node_modules` 或 `.git`（如 `.github/**`、`.git/**`）时会自动进入。
- **通配防回溯上限（`files.ts` `globShape`）**：`picomatch` 扩展通配与正则分组遇构造文件名会回溯数秒（**GHSA-fc5q-39xc-vjpf**），且匹配跑在嵌入方线程上。因此按 ripgrep 读法关闭扩展通配与 `regex`（`( ) | + "` 为字面量；`grep` 的 `glob` 前导 `!` 为排除，同 `rg -g`），并硬限模式 ≤1024 字符与形状（`glob` 与 `grep` 共用）：
  - **重复通配**至多 2 个：每个 `**` 与单路径段内第二个起每个 `*` 各算 1（`*.test.*` 算 1 个，`**/node_modules/**` 与 `*a*a*b` 正好 2 个）。
  - **花括号重叠分支**：花括号后还有通配时，同一位置能同时匹配并接续后文的分支数 × `4^repeats` ≤ 16（2 个重复通配时仅许 1 种；末尾花括号如 `*.{ts,tsx}` 不计）。分支皆字面且后紧跟字面字符 `X` 时，仅短分支 `c` 是长分支 `b` 前缀且 `b[c.length] === X` 才算重叠，故 `**/{test,tests}/**/*.ts` 算 1 种、`{a,a}/` 算 2 种；后接通配/花括号时互为前缀即算（`{a,aa}*` 为 2），分支带通配按分支数算。
  - **依据（单次失败匹配最坏耗时）**：盒内程序可造 255 字符文件名、4096 字符路径；工作站（8 核，Playwright 1.63）冷 / 热，ms：

| 模式 | Node 22 | Chromium 153 | Firefox 155 | WebKit 26.6 |
|---|--:|--:|--:|--:|
| `*a*a*b` | 7.1 / 1.1 | 1.2 / 1.1 | 8.8 / 8.2 | 1.9 / 1.4 |
| `*a*/*a*/*b` | 8.9 / 8.8 | 10.3 / 9.8 | 8.4 / 8.3 | 12.7 / 11.6 |
| `**/a/**/*b` | 8.4 / 8.3 | 9.7 / 9.4 | 8.2 / 8.2 | 47.0 / 32.0 |
| `**/*/**/*b` | 9.2 / 8.7 | 11.1 / 8.9 | 8.2 / 8.1 | 44.9 / 31.9 |
| `**/{a,ab}/**/*b` | 8.8 / 8.7 | 8.9 / 8.6 | 9.1 / 9.1 | 47.0 / 32.2 |
| `**/{test,tests}/**/*b` | 2.5 / 2.4 | 2.4 / 2.2 | 2.1 / 2.0 | 18.2 / 14.2 |
| `**/*.ts`（常用） | 0.05 / 0.01 | 0.04 / 0.01 | 0.04 / 0.01 | 0.20 / 0.04 |
| `**/*a*a*b`（超限，被拒绝） | 15.7 / 15.3 | 17.1 / 18.4 | 13.3 / 13.3 | 35.1 / 22.5 |

  上限内 Chromium/Firefox 与 Node 同档（8–11 ms），WebKit 慢 4–5 倍（热 ~32 ms、冷 45–47 ms）仍在 50 ms 让出切片内；再往上陡增（4 核云端容器 Node 22：`*a*a*a*b` ~0.6 s、`**/a/**/a/**/b` ~4.8 s，有歧义的 `**/{a,a}/**/*b` 为 `**/a/**/*b` 两倍被拒，上限内最慢 14–25 ms）。`picomatch` 不展开花括号，正则长度不随组数指数涨。
- **总时长兜底与事件循环让出**：单次 `glob`/`grep` 单调时钟限 `searchTimeMs`（默认 10 s，兜住深树累加），到点返已找到部分结果与 `stoppedAfterMs`。远程搜索跑在页面侧，须确保页面 `searchTimeMs <` 服务器 `callTimeoutMs`（默认 120 s），否则调用先超时拿不到部分结果。每占线程 **50 ms** 经新宏任务让出（Node 用 `setImmediate`，页面用一次性关掉的 `MessageChannel`）——**不用 `setTimeout`**，因隐藏页面定时器被限频至 ≥1 次/秒，远程托盒页面常在后台。
- **宿主侧 vs 盒内实测代价**（`tests/e2e/agent-bench.mjs`，Chromium 153，本机 4 核容器；每目录 100 文件各 ~1 KB，1% 含 `needle`，glob `**/*.ts` 命中 1/4）：

| 方式 | 文件数 | glob | grep | BusyBox `find`（box 里） | BusyBox `grep -rn`（box 里） |
|---|--:|--:|--:|--:|--:|
| 页面 | 5 千 | 11 ms | 170 ms | 182 ms | 377 ms |
| 页面 | 5 万 | 36 ms | 1590 ms | 659 ms | 2235 ms |
| frame | 5 千 | 5 ms | 211 ms | 193 ms | 308 ms |
| frame | 5 万 | 66 ms | 1854 ms | 692 ms | 2349 ms |

  所有情形无 longtask（≥50 ms），主线程最长停顿 12 ms；搜索期间内核 `box.processes()` 最长 12 ms（空闲 5–6 ms，BusyBox 搜索 6–10 ms），未卡内核；宿主侧 glob 快约一个数量级、grep 比 BusyBox 快 ~30%。保留阈值：若镜像带 `rg` 且 5 万文件下 `rg` 快 ≥2 倍，再给 grep 加 `rg --json` 快路径。

### 读图片

默认开启（`images: false` 可关）；实现见 [src/shared/image.ts](../src/shared/image.ts)、[src/agent/image.ts](../src/agent/image.ts)。读文件工具（`read_file`、Claude `view`）读到 PNG、JPEG、WebP、GIF 时附 `ToolOutput.images` 并配一行英文摘要（`offset`/`limit`/`view_range` 对图片忽略并注明，不报错）；精简 box 同样可用；非盒内文件走 `toolImage()` 共用同逻辑（报错不含盒内命令建议）。

- **认图、完整校验与零信任重读**：按魔数嗅探而非扩展名（SVG 照旧当文本；文本文件恰以 `GIF89a` 开头不似二进制仍当文本读）。结构完整校验（PNG 逐块核 CRC 到 IEND、JPEG 扫到 EOI、GIF 扫到尾块［仅缺尾字节 `0x3b` 仍收，同浏览器］、WebP 核 RIFF 且 VP8X 画布匹配），截断或伪造文件头直接报错不送模型 API（坏图会令整次请求失败）。缩图结果、嵌入方 `resize` 返回与远程页面传回均**从字节重读类型与宽高**，不信别处字段。
- **默认上限依据**：`maxSide = 1600`（贴合 Claude 标准 1568 / 4.7 起 2576 与 OpenAI `high` ~2048，避免模型侧再缩浪费字节；Claude 超 20 图单图限 3000）；`maxBytes = 3,750,000`（base64 恰好 5,000,000 B，落入最严单图上限：Bedrock/Vertex 上 Claude 5 MB base64，Claude API 10 MB）；解码前硬限 `MAX_PIXELS = 8192×8192`（67M px，容 48MP 手机照、RGBA ≤256 MiB，超限不解码也不调 `resize`）。
- **动图与缩放策略**：动图 GIF 按字节无解码切第一帧（保头/全局色表/首帧+图形控制块/尾块、去循环块，Node 也行；Claude 只用首帧、OpenAI 只收静图 GIF）；动图 WebP 与少见 JPEG（无损、分层、算术编码、非 8 位）须转换。页面有 `createImageBitmap`（按 EXIF 自动转正）与 `OffscreenCanvas` 时，缩放或转换才先存原格式（GIF 存 PNG，质量 0.9），仅超字节或仍超字节则铺白底转 JPEG（0.85 → 0.7），仍超则每次缩 ×0.7 转 JPEG（0.7），至长边 ≤16 仍放不下则报错；缩放后二次核对。Node 无画布且未传 `resize` 时，不超限原样给（动图 GIF 给首帧），超限或需转换报 `isError: true` 并给出算好尺寸的 `ffmpeg` 命令建议（有 ffmpeg 时实测可用）。
- **页面缩图实测**（工作站 Playwright 1.63，`tests/e2e/steps/83-agent-images.mjs`，单次 `read_file` 含从 box 读文件，页面 / frame，ms）：

| 图 | Chromium 153 | Firefox 155 | WebKit 26.6 |
|---|--:|--:|--:|
| 3200×2000 截图样 PNG（0.8–3.8 MB）→ 1600×1000 PNG | 135 / 133（866,394 B） | 57 / 52（425,651 B） | 249 / 156（466,399 B） |
| 2400×1600 半噪声半透明 PNG（~5.8 MB，`maxBytes` 1M）→ 1600×1067 白底 JPEG | 167 / 171（242,809 B） | 162 / 169（270,806 B） | 326 / 280（294,718 B） |
| 动图 GIF（3 帧）→ 第一帧（按字节切） | 1 / 2 | 1 / 2 | 1 / 4 |
| 动图 WebP（2 帧）→ 静图 WebP | 3 / 3 | 3 / 1 | 16 / 3 |
| 无损 JPEG（SOF3） | 解不了，报原因 | 同 | 同 |

- **适配与远程坑**：Claude（`tool_result.content` 块数组）、OpenAI Responses（`function_call_output.output` 块数组，`detail` 省略即 `auto`）与 MCP 自动附图；**通用 `runTool`（Chat Completions 等 tool 消息仅支持文本的 API）必须在一轮工具消息后附加 `toolImagesMessage(results)`，否则设 `images: false`**（不然模型被告知图已附却看不到）。审计摘要只记那一行文字，不落图字节。远程由页面读缩并经 DATA 帧传回（上限取服务端、不调服务端 `resize`；旧页面或页面关图时照旧报 binary file 并附说明，见 [agent-remote.md](agent-remote.md)）。

## 环境说明、权限授予、上限、审计与宿主命令

各子系统机理见对应专题手册，此处只记与 agent 层的衔接约束和坑：

- **环境说明与宿主命令**（[host-commands.md](host-commands.md)）：`readAgentNotes`/`withAgentNotes`/`kit.notes()`（含远程与 MCP）读 `/etc/h5box/agent.md` 并附带**有 `description`** 的宿主命令；不带 `description` 的不宣传（适合静默拦下 `git`/`gh` 换实现）。bash 超时/中止触发宿主命令 `ctx.signal`，`ctx.cmd` 与审计 `tool-end.cmds` 对齐；参数/stdin/env 皆不可信，有副作用须自做确认与鉴权。
- **写要授予的挂载**（[local-dir.md](local-dir.md)“写要授予：只有被授予的那条命令能改”）：`writable` 是嵌入方决定（传给 `box.exec`/`sh.run`/`kit.bash`），**绝不进模型工具参数**，适配层均不带；远程通道不支持授予（`RemoteToolkit`/`RemoteShell` 本地即以 `not_allowed` 拒绝，页面侧协议亦不读取或转发 `writable`）。`sh.run` 授予同时涵盖命令组与命令期间的 shell 自身（重定向/内建），命令未跑起时也立即 `endCommand()` 防授予漏留 shell；收回前完成写回，失败列在 `writeBackErrors` 并置 bash 工具 `isError: true`；后台残留进程此后写不进。**易踩坑**：`kit.files`（`write_file`/`edit_file`/Claude 文本编辑）走嵌入方接口，**不受授予限制**（要全部改动经用户确认，须不交给模型或在执行前自行问用户）；`kit.jobs` 不带授予。
- **资源上限**（[limits.md](limits.md)）：`boot({ limits })` 不设时仅默认 96 进程 / 256 任务，跑 agent 须另配 `memoryBytes`（以及按需 `fsBytes`/`fsFiles`）；`ToolkitOptions.limits` 加在每条 bash 命令与每个后台任务上（命令 CPU 到顶只杀该命令组、保留 shell；远程侧 `limits` 只能收紧页面设置）；命中时工具结果附 `limitNote`，嵌入方查 `box.usage()` / `box.onLimit()`。
- **审计记录**（[audit.md](audit.md)“agent 工具调用”）：box 开审计时，适配层经 `Toolkit.recordCall` 记 `tool`/`tool-end`（参数与结果摘要截 1 KiB，`cmds` 关联内核命令组）；**当前实现例外**：`src/agent/mcp.ts` 调 `checkpoint`/`restore_checkpoint` 直接走 `runCheckpointTool` 未包 `recordCall`（内核仍记 `checkpoint`/`rollback`）。`kit.auditNote` 在本地写 `source: 'page'`、远程写 `'remote'`；未开审计不碰 box、零开销。

## 桌面工具（默认关）

开启方式：`new AgentToolkit(box, { desktop: true | DesktopOptions })`（嵌入方自行 `box.display.enable()`，工具不代开），能力判据 `kit.offersDesktop`（精简 box 为 `false`；远程需页面 `allow.tools` 含 `'display'`，见 [agent-remote.md](agent-remote.md)）。工具实现在 [src/agent/desktop.ts](../src/agent/desktop.ts)（→ `dist/agent.desktop.js`），显示接口 `DisplayOps` 在 [src/agent/display-ops.ts](../src/agent/display-ops.ts)（随 `agent.js`）。

分三个工具（`DESKTOP_TOOLS`）的理由：`desktop_look` 只看不动、在 MCP 标 `readOnlyHint` 可免确认；`desktop_input` 用动作列表一次调用跑完一串操作；`desktop_manage` 归并起程序、窗口操作（含 `tile_left`/`tile_right`）与写剪贴板。

- **外壳 DOM 与页面自绘窗口边界**（详见 [desktop.md](desktop.md)“agent 与桌面”“网页窗口”“文件窗口”、[browser.md](browser.md)）：
  - 外壳窗口框、任务栏、桌面图标是页面 DOM，不在截图里也点不到，故靠 `apps`（只列非 `noDisplay`、非 `~/Desktop` 的 `Application`，不列 `Link`）与 `launch`（支持盒内绝对路径 `files` 填 `%f`/`%F`，不给 `uris`/`env`）启程序。
  - `web`（`Type=Link` 或 `openAppWeb` 应用窗口，前者 `pid` 为 0、后者可带真实 `pid`）与 `browser`（内置浏览器）窗口：接上页面（`attach()`）后，整屏截图会合成可见 DOM（整屏中浏览器窗口带标题栏与标签页，单窗截不含标题栏），单窗截亦经页面抓取；无头或抓取失败退回 `#3c4452` 占位 / `EOPNOTSUPP`。（注：`src/agent/generic.ts` 中 `desktop_look` 给模型的描述仍将 `web window` 写作截图空白块，滞后于当前截屏能力。）
  - 内置 `files`（File Explorer）、`tasks`（Task Manager）、`notepad`（Notepad，附路径并提示可能未保存）、`picker`（File chooser，禁 `tile_left`/`tile_right`）窗口：截图恒为空白块、单窗截 `EOPNOTSUPP`、agent 无法打开。
  - 所有页面自绘窗口均**不可被 `desktop_input` 注入键鼠**（事件落到下层窗口或空处），但 `activate`/`close`/移动缩放等窗口操作照常；清单中盒内来源的标题、路径、非常规 `app_id`（非 `/^[\w.-]+$/`）及 `apps` 清单各字段均加引号防伪造行。
- **坐标、同步与输入法暗坑**：
  - 坐标一律为模型所见截图/清单的像素（单窗 `window` 坐标在窗口挪动后仍按新位置生效），换算取像素中点并绑定出图 `output`：输出尺寸/DPR/插拔变化拒 `ESTALE` 并作废旧图；单窗截后窗口改尺寸同样拒绝并要求重截。
  - 非 `move`/`wait` 且后接非 `wait` 动作时带 `sync: true`：等程序应答 `ping` 并提交一帧（至多 500 ms）再发下一动作，免得前后动作落进同一帧被程序乱序处理；经输入法提交文字的等**两帧**（GridCraft/WordCraft 所用 `craft-libs` 会在输入法提交后的下一遍吞掉回车、Esc、退格、Delete、空格）；`type` 仅在整段为**可见 ASCII（`0x20–0x7E`）**且焦点在程序上时由合成器按 CapsLock 逐键发送而不走输入法，既避开吞键又省一帧；含 `\t`、`\n` 或非 ASCII 时，程序启用 `zwp_text_input_v3` 则走输入法提交（触发两帧等待），未启用时 `\t`/`\n` 等有键位字符退回键位发送（无 CapsLock 修正）、无键位字符报错拒绝。动作后不重画的程序每个同步动作都会等满 500 ms。
- **起程序与用户优先仲裁**（[display.md](display.md)“输入的来源与仲裁”“agent 起的新窗口”）：
  - `launch` 带 `source: 'agent'`（远程也在页面侧加）；`run` 经 `kit.jobs.start(..., { env, source: 'agent' })` 启动，传入 `box.display.info().env` 全部三个变量（`XDG_RUNTIME_DIR`、`WAYLAND_DISPLAY`、`DBUS_SESSION_BUS_ADDRESS`）及桌面 `LANG`（不受早于 `enable()` 启动的 shell 缺少变量影响），拿 pid 即调 `box.display.started()`（早于窗口映射）。模型经 bash 或普通 `jobs` 起的图形程序认不出是 agent 来源。
  - 键鼠与窗口操作均带 `source: 'agent'`：遇用户按住/安静期（`EBUSY`）或中途接手（`ECANCELED`）立即停在拒点、列出已完成与未做项，不静默重试。起程序不被用户输入拒绝，但用户操作期间新开的窗落在用户窗口正下方且无键盘，回答附激活指引。
- **截图上限依据与省 token 基线**：
  - 默认长边 ≤1568、像素 ≤115 万（`DESKTOP_MAX_SIDE`/`DESKTOP_MAX_PIXELS`，合成器方块平均缩小，Node 亦可用）。依据（2026-11-24 读，东八）：Claude 视觉标准档长边 1568、≤1568 token（`⌈宽/28⌉×⌈高/28⌉`，高档 2576 / 4784），computer use 超限直接拒，普通图会被 API 二次缩放导致坐标对不上；OpenAI 视觉 32 px 块、`high` 至多 2500 块 / 长边 2048，computer use 建议 `detail: 'original'`（`ToolImage.detail` 由 OpenAI Responses 与 Chat Completions `toolImagesMessage` 透传）。字节超 `images.maxBytes` 时同“读图片”；`images: false` 时拒绝截图、清单照常。

| 项 | Claude（视觉 token） | OpenAI（块） |
|---|--:|--:|
| 1280×800 整屏（无头默认，原样） | 1334 | 1000 |
| 1600×1000 页面输出 → 1356×847 | 1519 | 1161 |
| 3840×2160（DPR 2 大容器）→ 1430×804 | 1508 | 1170 |
| 三个工具定义（`toolDefinitions('anthropic', DESKTOP_TOOLS)`） | 当前 5,935 字符 / 约 1,500 token（按 4 字符估，未跑分词器；增补贴边与内置窗口说明前为 5,538 字符 / 约 1,400 token） | 同 |
| 一次典型文字操作结果 | 约 70 字符 / 约 20 token | 同 |

  一张图约等于文字结果的六七十倍，故 `desktop_input` 默认不回图（只报 0.3 s 内窗口变化），需要时显式 `screenshot: true`。
- **各家 computer use 适配取舍**：
  - **Claude**：`claudeTools({ desktop: kit, computer: true })` 启用 `computer_toolset_20260801`（17 成员全实现，含 `zoom`［坐标仍按整屏］与 `hold_key`［≤300 s，用户接手提前松开］），去掉 `desktop_input` 但保留 `desktop_look`/`desktop_manage`（清单、等待、窗管、程序、剪贴板不在工具集内）。仅认且回传 `toolset_name: 'computer'`；同批一错即停并回 `CLAUDE_COMPUTER_HALT`。**未做旧版 `computer_20251124`**（文档称新模型在 Claude API 只收工具集）。
  - **OpenAI（Responses）**：`OPENAI_COMPUTER_TOOL`（`{ type: 'computer' }`）；`runOpenAIToolCalls` 仅在 `kit.offersDesktop && kit.imageLimits` 且无 `pending_safety_checks` 时执行（有待确认检查或无法出图抛 `ToolError` 时退回 `unhandled`，前者确认后经 `runComputerCall(kit, call, { acknowledged })` 执行）。`scroll_x`/`scroll_y` 按 100 px/格换算（参考未写单位，照集成示例）；`computer_call_output` 无文字字段，动作提示与拒绝放结果的 `notes: [{ call_id, text }]`（由嵌入方决定是否发消息，不擅自伪造 `input`）。`detail: 'original'` 照指南示例（create 参考未列）。
- **审计与隐私**（[audit.md](audit.md)“agent 工具调用”）：桌面调用照常记 `tool`/`tool-end`（Claude 工具集成员记为 `computer.<成员>`，OpenAI `computer_call` 记为 `computer`）；**参数摘要含 `type` 打的明文**与坐标，不落截图字节。
- **按需拆包 `agent.desktop.js` 的取舍与体积**：
  - `desktop.ts` 独立打成 `dist/agent.desktop.js`，`kit.desktop()` 首次调用经 `import('./agent.desktop.js')` 动态载入（失败清空缓存以便下次重试）；须与 `agent.js` 同目录部署（Node 直跑源码载 `desktop.ts`）。不开桌面零下载，合成器首调前不发 `operator`、不起定时器、不建提示。
  - **为什么不连工具定义一起拆**（拆包对比实测，相对 `140ce31`，minify 字节；`gzip -9`）：

| 文件 | 桌面工具前（`140ce31`） | 合入后、拆前 | 只拆执行（当前做法） | 连定义也拆（量过，未做） |
|---|--:|--:|--:|--:|
| `agent.js` | 141,902；50,366 | 182,055；63,981 | 158,823；55,965 | 154,925；54,868 |
| `agent.desktop.js` | — | — | 25,089；9,618 | 29,644；11,179 |

  连定义也拆只再省 3,899 B（gzip 1,099 B），却要让 `claudeTools`/`genericTools`/MCP 建清单变成异步、牵动所有适配，因此放弃。两包不共享模块（合计多 1,857 B / gzip 1,602 B），仅用桌面时下载；当前 `agent.js` 完整体积见 [status.md](status.md)“性能与下载体积”，`display.js`/`screen.js` 见 [display.md](display.md)“操作提示”。
- **桌面工具特有局限**：动作后若无窗口变化须等满 0.3 s 观察窗口变化（有变化立即返回）；`run` 等窗口每 100 ms 轮询 `jobs.list()`；`launch` 起的程序未出窗即退时须等满 `timeout_ms`（无退出事件）；`cursor_position` 仅报 agent 上次落点，用户移动后不准；无 `path` 时拖动为直线 4 步（间隔 15 ms）；Node 下截图超 `maxBytes` 需 `resize`。

## 适配层与 V4A 补丁

实现见 [src/agent/claude.ts](../src/agent/claude.ts)、[src/agent/openai.ts](../src/agent/openai.ts)、[src/agent/generic.ts](../src/agent/generic.ts)、[src/agent/patch.ts](../src/agent/patch.ts)。

- **Claude**：`bash_20250124` 与 `text_editor_20250728` 为 Anthropic 内置类型（无 schema；无 `undo_edit`，此版本本就没有）。`claudeTools` 传入 `{ checkpoints: kit, desktop: kit }` 会按能力自动剔除精简 box/未启用工具（传 `true` 则无条件加入）。
- **OpenAI**：`shell_call` 中某条超时**或中止**后不执行后续命令；Chat Completions 无内置 `apply_patch` 可用 `OPENAI_APPLY_PATCH_FUNCTION` 替代。
- **V4A 补丁自研理由与规范分歧取舍（`patch.ts`）**：不引官方 Agents SDK（会带进 OpenAI 客户端、zod 等），独立小包多为单人早期版本。对照 Codex `apply-patch`（Apache-2.0：`codex-rs/apply-patch` 夹具、`file_update_tests.rs`、`parser.rs`）与 Agents SDK `applyDiff`（MIT：`applyDiff.test.ts`）的测试文本实现（未跑其代码），关键约定与分歧处选择：
  - **无上下文无锚点的新增行**加在文件末尾（随 Codex；Agents SDK 加在光标处）；有锚点则紧接锚点后。
  - **锚点**：单个找不到的 `@@ 行` 略过（容忍统一 diff 头 `@@ -1,2 +1,2 @@`）；叠放多个锚点必须逐个命中否则 `Invalid Anchor`，首锚可回指已过行（随 Agents SDK）。
  - **上下文匹配**：从光标后依次尝试原样 → 去行尾空白 → 去首尾空白 → Unicode 标点归一化为 ASCII（Codex 第四种）；`*** End of File` 优先末尾找；重复无锚点取光标后首处。
  - **文件与解析**：`Add File` 覆盖已有文件（随 Codex）且以换行结尾；多文件依次逐个原子应用，中途失败保留前序改动（Codex 015）；保留每行各自换行符（`\r\n`/`\n`/`\r`）及末行有无换行，新增行用文件众数换行符（持平 `\n`）；容忍标记空白、`<<'EOF'` heredoc、`*** Environment ID:`；仅含 `*** Move to:` 无改动即改名，空补丁或既无改动又无改名的 Update 报错。

## 给模型的检查点（默认关）

`new AgentToolkit(box, { checkpoints: true | { max } })` 开放 `checkpoint` 与 `restore_checkpoint`（[snapshots.md](snapshots.md)）。

- **为什么默认关与回滚影响**：回滚默认以 `SIGKILL` 结束 box 里全部进程（含嵌入方自起服务与后台任务），且检查点保留后续改动文件的旧内容占用内存（计入 `fsBytes`/`fsFiles`），须由嵌入方决定是否授权模型；回滚后 `/tmp`、`/run` 与外部挂载不动，会话下一条命令在原目录带着导出变量重开（未导出变量、函数、别名与旧后台任务丢失；详见 [snapshots.md](snapshots.md)“回滚时进程怎么办”）。
- **隔离与配额**：模型只看得到、只回得了自己建的检查点（碰不到嵌入方调 `kit.checkpoint()` 建的），超出 `max`（默认 10）自动丢最旧模型检查点；但 box 全局上限 64 个由页面与服务端共用，满时报 `ENOSPC` 需嵌入方清理。关闭时这两个工具名留给嵌入方自用（Claude/OpenAI 进 `unhandled`，`runTool` 报 unknown tool）。

## 已知限制

- **非终端与最小镜像**：会话 stdout 不是 tty，依赖终端的程序（`vim`、`less`、`top`）不可用；stdio 全缓冲时 `output` 中 stdout/stderr 先后可能异于终端。仅含 toolbox 的镜像起不了会话（`box.exec` 与文件工具照常）。
- **中断与 shell 副作用**：
  - 交互 shell 收 `SIGINT` 往 stderr 打换行；前台忽略 `^C` 被 `TERM` 杀时 bash 多打 `tcsetattr: Not a tty`（均留在本条输出）。
  - 中止或升级超时跑 `settle()` 会清空 ash 作业表，之后对更早自行结束的后台任务 `wait $pid` 拿不到状态；命令中 `trap '' INT` 后 ash 有时等不回致换 shell（bash 正常）。
  - 永久重定向 shell 自身流（`exec >file`）：单路丢失仍由另一路标记结束；两路均丢只能等满超时。
  - BusyBox 1.36 ash 闲置等下一行时被信号打断 `preadfd()`（未设 `SA_RESTART`，真 Linux 同表现）会往 stdout 写换行，后台任务闲时自退会使下一条命令输出开头多一换行（盒内实测 5/5 复现，bash 无）；会话不按内容猜删。
- **搜索与文件**：`glob`/`grep` 不读 `.git/info/exclude` 与全局 excludes；5 万文件（~50 MB）拷过 Worker 约 2 s（主线程最长停顿 12 ms）；**`grep` 为 JS 正则、无防回溯**（`(a+)+$` 遇构造行、`\s+$` 遇超长行会算很久，时间上限等单行算完才生效）；镜像按需文件被读会触发下载（故默认搜当前目录）；文件工具仅处理 UTF-8 文本与四种图片，编辑整文件重写。
- **图片**：超 16 MiB 图片先被大小检查拒绝（不嗅探头）；Node 无 `resize` 时无法转换动图 WebP 或超限图；浏览器解不了的特殊 JPEG（如无损 SOF3）报错。
- **并发与安全边界**：单会话命令串行排队，文件工具可并行。沙箱边界是 box，模型路径不必限单目录，但 box 内全可读写；出网由 `boot({ network })` 控，JS 可执行默认关，隔离嵌入页用 `boot({ frame })`。
- **测试注意**：单测/集成/e2e 入口见 [src/agent/AGENTS.md](../src/agent/AGENTS.md)；Playwright Firefox 不往跨源 iframe 送鼠标事件、也进不了其文档，`tests/e2e/steps/98-agent-desktop.mjs` 的 frame 步骤跳过真鼠标步、提示仅凭截图核对。
