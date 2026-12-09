# agent 在服务器上、box 在浏览器里

> 现状：模型循环在嵌入方后端、box 在用户浏览器标签页时，因浏览器不能监听端口，由页面主动发起连接把 box 的工具提供给后端。同进程用法、工具语义与各模型适配见 [agent.md](agent.md)。源码位于 [src/agent/remote/](../src/agent/remote/)（导出于 `h5box/agent`，页面与服务器共用同一份包）、[src/agent/mcp.ts](../src/agent/mcp.ts)（导出于 `h5box/agent/mcp`，仅服务器用）与 [examples/agent-remote/](../examples/agent-remote/)（单用户演示与多用户 MCP 边车）。完整接口、选项与消息字段以源码为准，本文只记设计取舍、跨模块约定、踩坑、协议硬规则、安全边界与限制。

## 两端约定与取舍

- **页面一侧（`serveToolkit`，[src/agent/remote/serve.ts](../src/agent/remote/serve.ts)）**：
  - **所有权与关闭语义**：`ToolkitServer.remove()` / `close()` 只停掉服务并关掉服务器经 `shell.open` 开的额外会话，**不替嵌入方调 `kit.close()`**；但服务器主动发 `close` 操作会调 `kit.close()`（默认会话下次用时重开，额外会话与后台进程一并结束）。
  - **重连与凭据**：`connect` 传 `Transport` 实例只用这一条连接；传工厂函数才在断线后指数退避重连（1 s 起翻倍至 30 s，连上归零；`reconnect: false` 关闭）。`credential` 传函数则每次连接现取（配合一次性令牌）；建连接或取凭据抛错按普通断线重试；收到 `refused` 后等待对端关闭（若对端不关，15 s `WELCOME_MS` 超时后以 `4408` 断开），关闭后（或收到终态关闭码 `4401`/`4409`/`4426`）进入 `closed` 不再重连（尚未连上时 reject `ready`）。
  - **分组与精简 box**：`DEFAULT_TOOL_GROUPS` 默认不含 `audit` 与 `display`（须显式列出）。页面侧在 `allow.tools` 中传未知分组会同步抛 `RemoteError('invalid')`，而服务器侧收到 `BoxInfo.tools` 时忽略未知分组以保向前兼容。精简 box（[lite.md](lite.md)）由页面自动剔除 `jobs`、`snapshot`、`audit`、`display` 四组并置 `mode: 'lite'`。
  - **传输适配**：`webSocketTransport` 兼容浏览器、Node ≥ 22、Deno、Bun 原生 `WebSocket` 与 `ws` 包；经 `MessagePort` 交 Service Worker 等自定义通道只需实现 `Transport` 四法（`send`/`close`/`bufferedAmount`/`listen`）。
- **服务器一侧（`ToolkitHub`、`RemoteToolkit`，[src/agent/remote/client.ts](../src/agent/remote/client.ts)）**：
  - **默认拒绝**：`ToolkitHub` 未传 `authenticate` 拒绝构造；`authenticate` 返回 `false`/`null`/`undefined`/空串或抛错均以 `4401` 拒绝。
  - **选项归属（易混点）**：
    - `RemoteToolkit` 与 `AgentToolkit` 同属 `Toolkit`，Claude、OpenAI、通用与 MCP 各适配层不改代码即可运行，且给模型的输出与本地逐字相同（由集成测试逐项比对锁定）；因此给模型的格式化、默认 `timeoutMs`、`maxOutputChars`、`maxReadLines`、`checkpoints`、`desktop` 与图片上限均以**服务器侧 `RemoteToolkit.options`** 为准并随调用显式下发（如 `shell.run` 显式发 `maxOutputBytes`，默认 `ceil(maxOutputChars / 2)`），不沿用页面 `AgentToolkit` 的值；
    - **页面侧生效的例外项**：`searchTimeMs`（默认 10 s）、`notesPath` 以及继承自 `ShellOptions` 的默认 `cwd`、`env`、`shell`、`stateDir`、`killGraceMs` 均只以**页面侧 `AgentToolkit`** 为准，`RemoteToolkit` 从不读取自身 `options` 中的这些字段（在 `HubOptions.toolkit` 中配置会静默不生效，仅单次调用显式传参的 `cwd`/`env` 等会下发）；若 `HubOptions.callTimeoutMs` 短于页面 `searchTimeMs`，glob/grep 调用会先超时而拿不到部分结果（[agent.md](agent.md)）；
    - **`limits` 只收不放**：命令上限（`memoryBytes`/`tasks`/`cpuMs`）由页面逐项取服务器请求与页面自身 `AgentToolkit.options.limits` 中较小者（非正数回 `invalid`），服务器只能收紧不能放宽（[limits.md](limits.md)）；
    - **图片**：页面负责读与缩，服务器侧 `images.resize` 不用；字节走 `DATA` 帧不进 JSON，服务器收到后**不信页面声明**，按自身 `maxSide`/`maxBytes` 从原始字节重验静图类型与宽高（`display.capture` 的 `maxPixels` 只在页面侧校验，服务器重验 `maxSide`/`maxBytes`）。页面未报 `BoxInfo.images`（旧页面或 `images: false`）时，服务器不请求图，读到图片照旧报 binary file 并附说明“页面不给图”，不悄悄丢图；旧服务器对新页面亦正常互通。
  - **错误分层与不静默重试**：跨包判错须用 `isRemoteError`、`isToolError`、`isH5BoxError`（勿用 `instanceof`）。页面拒绝未放行分组时，**`audit` 与 `display` 回 `RemoteError('not_allowed')`**，其余七组回 `ToolError`（交模型）；服务器调 `exec`/`shell.run` 传 `writable` 在客户端本地直接抛 `RemoteError('not_allowed')`（不上线）。适配层（Claude、OpenAI、通用工具、MCP）经 `toolkit.ts` 的 `connectionFailure()` 将 `disconnected`、`timeout`、`box_lost` 写成给模型的错误结果文本（Claude/通用/MCP 置 `isError: true`，OpenAI `shell_call` 写入 `stderr`、`exit_code: null` 并中止后续命令，`apply_patch_call` 置 `status: 'failed'`；均写明结局未知或环境已重置、须先核对状态再重做非幂等步骤；`computer_call` 因响应无纯文本错误位而直接抛 `RemoteError`），**绝不静默重发**；直接调 `RemoteToolkit` API 仍抛 `RemoteError`。
  - **本地预检与相对路径**：`RemoteToolkit` 的检查点方法在本地查 `tools.includes('snapshot')`，未允许或旧页面直接抛 `ToolError` 不发调用；页面未放行 `display` 时 `kit.display` 为 `null`（`offersDesktop` 为 `false`）；相对路径经 `files.resolve` 按页面默认 shell 会话的当前目录解析。
- **独立源 frame 模式（`boot({ frame })`）**：
  - `serveToolkit`、`AgentToolkit`、`H5Box` 均留在**嵌入页面**，服务器调用先到嵌入页再经 MessagePort 到 frame 内核，与页面自调 API 同路。
  - WebSocket 由**嵌入页面**发起：服务器看到的 `Origin` 是嵌入页源（`--origin` 与 `Guard` 写它），嵌入页 CSP `connect-src` 须允许后端地址；**frame 的 CSP 只约束盒内程序出网，不因远程通道放宽**。
  - 凭据与 `allow`（分组、路径）全留在嵌入页，frame 与盒内程序拿不到也改不了。

## 断线、重连与页面刷新

- 每次 `serveToolkit` 为 box 生成随机 `instance`（同次服务跨重连不变，刷新或重新调用 `serveToolkit` 即换新值）。
- **连接断开**：页面中止该连接上所有在途调用（中断命令、停传文件），**重连后不补发结果**；服务器以 `disconnected` 拒绝在途调用并将 box 置 `offline`，之后的新调用排队等它回来，至多 `graceMs`（默认 60 s）。
- **同 `instance` 重连**：回到 `online` 继续排队的调用；shell 会话（目录、变量）、后台进程、文件以及**服务器自己建的检查点归属集合**都在。若旧半开连接上不再绑定任何 box，服务器以 `4409` 关闭旧连接。
- **同 `(identity, name)` 来了新 `instance`（页面刷新或重新服务）、页面 `remove`/`close` 或超 `graceMs`**：旧 `RemoteToolkit` 永久变为 `lost`（`lostReason` 写原因，之后所有调用报 `box_lost`），`hub.toolkit()` 切到新实例并触发 `onToolkit`。

## MCP 与非 Node 后端

- **`createMcpServer`（[src/agent/mcp.ts](../src/agent/mcp.ts)）**：基于官方 `@modelcontextprotocol/server` v2，提供 7 个通用工具（`checkpoints` 再加 2 个、`desktop` 再加 3 个）、资源 `h5box://environment/agent.md` 与提示 `sandbox`。MCP 取消经 `ctx.mcpReq.signal` 直达盒内中断命令；取不到 box 或抛错时回 `isError: true` 的 `Error: the sandbox is not available: …`。
  - **传函数 vs 传对象坑**：`toolkit` 传工厂函数（如 `() => hub.toolkit(runId)`）可在页面刷新后自动换到新 box，但注册工具时拿不到 `RemoteToolkit`，因此**不会按 `allow.tools` 过滤工具列表**，且 `checkpoints`、`desktop` 默认均 `false`（须在选项显式开启）；传具体 `RemoteToolkit` 对象时按 `allow.tools` 过滤（除非传了 `options.tools` 覆盖）并跟随 `offersCheckpoints`/`offersDesktop`。
  - **工具标注**：`readOnlyHint` 标在 **6** 个工具上（`read_file`、`list_dir`、`glob`、`grep`、`checkpoint`、`desktop_look`）；其余标 `destructiveHint`（`write_file` 为 `false`）与 `openWorldHint`（仅 `bash`、`desktop_manage` 为 `true`）。
  - **Streamable HTTP**：`createMcpHandler(() => createMcpServer(...))` 无状态每请求建实例（兼容 2025 版客户端）；回环监听须挂 `localhostHostValidation()` + `localhostOriginValidation()` 防 DNS 重绑定，非回环须另加鉴权（如 `requireBearerAuth`）。
- **多用户 MCP 边车（[examples/agent-remote/sidecar.ts](../examples/agent-remote/sidecar.ts)、[server.ts](../examples/agent-remote/server.ts)）**：非 Node 后端的推荐接法；已实测与 Python `mcp` 2.3.0 + PyJWT 2.15.1 互通（`httpx2` 读超时须大于长命令时长，如 300 s）。
  - **路由与模式**：设 `H5BOX_TOKEN_SECRET`（建议 ≥ 32 字节随机串）进入边车模式（不设则是单用户演示模式，HTML 内嵌可复用令牌）；HTTP MCP 按无状态路径 `/mcp/<identity>/<box>`（省 box 名为 `box`，页面未连上时工具调用默认最多等 30 s）每请求重建 `McpServer`——页面连上后按该 box 的 `allow.tools` 过滤列表（未连上时回落到工厂函数列出全部 7 个通用工具），且**页面刷新后下一个 HTTP MCP 请求自动路由到新的 box 实例**。边车模式下 `--stdio` 须配 `--identity <id>`（同样传函数、不预过滤；单用户演示模式不传则默认 `local`/`box`）。默认 `createSidecar` 用默认 `ToolkitHub` 选项，不开启 `checkpoints`/`desktop`。
  - **鉴权与坑**：页面令牌为 HS256 JWT，必填 `sub`、`exp`（距今 ≤ 10 min）与一次性 `jti`（**已用表仅在进程内存中，重启边车会忘掉未过期 `jti`**）。页面 WebSocket 入口 `/` 经 [src/node/guard.ts](../src/node/guard.ts) 限流（`maxConnections: 1000`、`maxPerClient: 20`［IPv6 按 `/64`］；无 `Origin` 头客户端只验令牌；放反向代理后须注意每客户端上限），其 `WebSocketServer` 另设 `maxPayload: 1 MiB`。MCP 端设 `H5BOX_MCP_KEY` 后校验 `Authorization: Bearer`（未设仅收本机 Host+Origin）；**坑：`sidecar.ts` 即使设了 `H5BOX_MCP_KEY` 仍会执行 `localhostOriginValidation()`**（无 `Origin` 的服务端客户端放行，但带非回环 `Origin` 的浏览器请求会被拒）。
- **自实现协议的省事做法**：在 `welcome.limits` 中将 `frame` 设为等于 `message`（如 32 MiB）可免收端 `PART` 重组，但**须同步把 WebSocket 服务器的 `maxPayload` 调至略大于该值**（如 `sidecar.ts` 默认 1 MiB，不联动调大则首条超 1 MiB 的大帧即被 WS 层断开）；发往页面超过页面 `frame`（默认 64 KiB）仍须分片（或大文件改走 `files.upload`）；不使用 `files.download`、`files.upload`、带 `image` 的 `files.read` 与 `display.capture` 这四项操作即可不处理 `DATA` 帧。

## 协议（版本 1）

完整消息类型、字段、`Limits` 默认/下限与错误/关闭码见 [src/agent/remote/protocol.ts](../src/agent/remote/protocol.ts)，全部操作参数与校验见 [src/agent/remote/serve.ts](../src/agent/remote/serve.ts) `OPS`（结果字段同 `AgentToolkit` 各方法返回类型）。以下为跨端必须遵守的硬规则与易踩点：

- **帧与字节编码**（`channel.ts`、`protocol.ts`）：文本帧为 UTF-8 JSON `{"t":…}`；二进制帧为 6 B 头 `[kind(1B), flags(1B), id(u32 LE)]` + 负载（`kind`：`1` PART、`2` DATA，其余 `4400`；`flags` 位 0 为 END，其余为 0）。JSON 内二进制字节一律写成 `{"b64":"<RFC 4648 标准 base64，带 =>"}`（`exec` 的 `stdin` 与 `binary: true` 输出）。
- **分片与握手上限**：握手完成前仅收 ≤ 64 KiB 的单文本帧，收二进制帧直接 `4400`。单方向同一时刻**只允许一条 `PART` 消息在途**（小文本帧与 `DATA` 帧可穿插其间，两条 `PART` 不可交错）。拼出字节超接收方 `message` 以 `4400` 断开；发送方应先按对方 `message` 检查，超限时将该调用改回 `too_large` 错误。
- **`DATA` 流与额度**：用于 `files.download`、`files.upload`、`files.read`（带 `image`）与 `display.capture` 四项操作；每帧负载 ≤ 对方 `frame - 6`，**带 END 的末帧（可为空）同样消耗 1 份额度**。流开始时发送方持有对方 `credit` 份额度，接收方按加法发 `credit { id, n }` 补回（参考实现每取走 `max(1, floor(credit / 4))` 帧补发一次）；超额发送即 `4400`。未知或已结束调用 `id` 的 `DATA` 直接丢弃（取消后在途帧）。
- **握手、心跳与版本演进**：
  - 页面连上先发 `hello` 且答复前不得再发别的（早发或 `protocol !== "h5box-agent"` → `4400`）；服务器取双方共同最高 `versions`（无共同版本回 `refused` + `4426`；凭据拒回 `refused` + `4401`），校验前立即从 `hello` 删掉 `credential`。页面收到 `refused` 后等待对端关闭（自实现服务器发完 `refused` 须主动关连接，否则页面干等 15 s 后以 `4408` 断开）；握手完成前页面收到 `welcome`/`refused` 以外消息以 `4400` 断开，收到不在己方 `versions` 中的 `version` 以 `4426` 断开。
  - 时限：服务器等 `hello` 10 s、页面等 `welcome` 15 s、双方心跳 15 s / 静默 3 倍时长（默认 45 s）均以 `4408` 断开；**静默计时必须用单调时钟**（防宿主拨钟误断），收到任何消息均算对方存活。
  - 关闭码重连分界：仅 `4401`、`4409`、`4426` 与收到 `refused` 停止重连；`1000`（对端关）、`1001`、`4400`、`4408`、`1006` 均重连。
  - 版本 1 兼容规则：忽略不认识的 `t` 与 `BoxInfo.tools`，不认识的 `op` 回 `unknown_op`；只加可选字段（如 `limits`、`snapshot.*`、`BoxInfo.audit/mode/images`、`ended`、`display.launch` 的 `files`、`jobs.start` 的 `source`）。
- **调用顺序、流式事件、取消与超时**：
  - **终态唯一与保序**：调用 `id`（`1..2³²−1`）不可与未结束调用重复（否则 `4400`）；每个 `call` 以且仅以一条 `result` 或 `error` 结束，其 `event` 与 `DATA` 都在终态前发出，之后同 `id` 消息一律忽略。分段发送的 `call`，其 `cancel` 与上传 `DATA` 须排在整条 `call` 发完之后；上传时页面可提前回 `error` 令服务器停发 `DATA`。
  - **并发**：调用按到达顺序并发执行；同一 shell 会话串行（`shell: 0` 为默认会话，并行须 `shell.open`）；文件操作无顺序保证。
  - **输出事件反压**：`stream: true` 时每条 `event` 至多 32 KiB 原字节；发送缓冲超 1 MiB（`HIGH_WATER`）时按调用最多暂存 256 KiB，超出丢最早并在下条带 `skipped`。事件仅作进度，最终 `result` 才是完整输出（超 `maxOutputBytes` 保留头尾）。
  - **两类取消**：`exec`、`shell.run`、`jobs.wait`、`files.upload`、`files.download`、`display.wait`、`audit.read` 七项在页面上真正停下并自行回答（`exec`/`shell.run` 回 `aborted: true` 结果；`jobs.wait` 回当前输出；`display.wait` 回当前窗口；`audit.read` 回批次；上传/下载回 `cancelled` 错误）；其余操作立即回 `cancelled` 并丢弃后续结果。客户端对等待自答的调用（`exec`、`shell.run`、`display.wait`）在发 `cancel` 后再宽限 `ABORT_GRACE_MS = 15 s`，超期本地拒 `cancelled`。
  - **客户端截止公式**：`exec` 为 `timeoutMs + killGraceMs + 30 s`（无 `timeoutMs` 不设）；`shell.run` 为 `timeoutMs + 60 s`；`shell.restart` 为 `60 s`；`jobs.wait` 与 `display.wait` 均为 `timeoutMs + 30 s`；`audit.read` 为 `min(waitMs, 30 s) + 30 s`；上传/下载不设截止；其余走 `callTimeoutMs`（默认 120 s）。
- **跨模块操作特殊约定**：
  - `snapshot.*`：页面按被服务 box 记下服务器经 `snapshot.take` 建的 ID（重连仍认，换 `instance` 重置；页面删掉服务器检查点后 `snapshot.list` 自动忘掉）；隔离页面经 `box.snapshot()` 自建的检查点是因为那是用户留的后路，页面自身 API 不受限，而服务器对其调用一律答 `ENOENT: no snapshot <id>`（与不存在 ID 逐字一致，不暴露存在性）。**`snapshot.restore` 不受 `allow.read`/`allow.write` 约束**，回滚整个根文件系统（不含 `/tmp`、`/run` 与挂载目录），且默认 `processes: 'kill'` 先结束盒内全部进程（可选 `'keep'`；[snapshots.md](snapshots.md)）。
  - `audit.read` / `audit.note`：每条连接同时仅允许一个在等长轮询 `audit.read`（上限 `waitMs = 30 s`、`limit = 5000`，第二个回 `busy`；未开审计回 `EINVAL`）。`BoxInfo.audit` 为真时，适配层跑工具调用会自动经 `audit.note` 记录 `tool`/`tool-end`，因此 `audit.note` 默认开放、无分组限制，恒盖 `source: 'remote'` 与当次 `connection`，且与业务自定义 note 共用每 box 令牌桶限速 50/s（突发 100，超限 `rate_limited` 不排队），未开审计回 `{ seq: 0 }`（[audit.md](audit.md)）。
  - **无分组限制操作**：`notes`、`close` 与 `audit.note` 均无分组限制（`group: null`，始终允许）；其中 `notes` 读页面 `notesPath` 且**不受 `allow.read` 路径限制**，`close` 在只读 box 上也可调用并结束默认 shell 会话、额外会话与后台作业。
  - `display.*` 与 `jobs.start`：`display.input`/`update`/`close` 由页面一律加上 `source: 'agent'`（忽略服务器说法）并走席位仲裁，用户优先，被拒报 `box` 类 `EBUSY`/`ECANCELED`/`ESTALE`，操作时页面出现“正在操作”提示（[display.md](display.md)“输入的来源与仲裁”“操作提示”）。`display.launch` 不走仲裁拒绝，由页面同样加上 `source: 'agent'`；它与带 `source: 'agent'` 的 `jobs.start`（`source` 他值 `invalid`；页面在进程启动即调 `box.display.started()` 不隔一次往返，未放行 `display` 时静默不调）所起程序或网页窗口在用户操作时**不抢键盘焦点、开在用户窗口下方**（[display.md](display.md)“agent 起的新窗口”）。页面 `images: false` 时 `display.capture` 回 `ToolError`。
  - 文件读写与搜索：`files.replace`/`files.insert` 路径须**同时**满足 `allow.read` 与 `allow.write`；`files.glob` 校验模式固定前缀在 `allow.read` 内并对结果再过滤；`files.resolve` 只查 `read` 分组不查路径。
  - `LimitHit.kind` 共六种：`memory`、`processes`、`tasks`、`cpu`、`fs`、`files`。

## 安全边界

信任前提：后端与页面均属所有者，浏览器里跑的是所有者授权 agent 的命令。

- **接入与凭据**：`ToolkitHub` 强制 `authenticate` 校验；凭据走 `hello` 不进 URL 访问日志，校验前即从消息删掉、不保存不记日志；公网须用 `wss:`、WebSocket 升级检查 `Origin`，`maxPayload` 设成略大于 `frame`。
- **分组与路径限制的真实边界**：
  - `allow.read`/`allow.write` 先规范化 `..`、禁止允许目录之下的符号链接穿越，但**只约束文件工具**；**只要开启 `exec`、`shell`、`jobs` 或 `display` 任一组，路径限制即不构成边界**。另注意 `DEFAULT_TOOL_GROUPS` 默认放行 `snapshot`——即便关掉前述四组，留着 `snapshot` 仍可经 `snapshot.restore` 回滚允许目录之外的根文件系统并默认（`processes: 'kill'`）杀掉盒内全部进程（含页面自启进程）；此外 `notes`（含自定义 `notesPath`）、`close` 与 `audit.note` 无分组限制（`notes` 不受 `allow.read` 约束，`close` 在只读 box 上也能结束默认 shell 与后台作业）。
  - **`display` 默认关闭且等价于允许执行任意命令**：截图含用户看到的画面，键鼠与剪贴板直达前台程序（虽一律带 `source: 'agent'`、用户优先且页面有“正在操作”提示，新开窗口在用户操作时不抢焦点），且 `display.launch` 无需 `exec`/`jobs` 即可起登记的程序（含终端）并往终端打字；这一组不分只看与动手。
  - `audit` 默认关闭（含命令行参数、URL 与工具参数）；服务器写的 `audit.note` 仅是远端自述，内核命令与文件事件不依赖它。
- **写要授予的挂载（`writable: 'granted'`，[local-dir.md](local-dir.md)）**：授予只归页面决定，协议无 `writable` 字段且客户端本地拒绝（`not_allowed`）；**坑**：经本通道的文件工具（`files.write` 等）走嵌入方接口、受页面 `allow.write` 管，**不受 `writable: 'granted'` 限制**。
- **沙箱边界仍在 box**：命令碰不到页面与用户的其他数据（需隔离嵌入页用 `boot({ frame })`）；协议不支持服务器令页面连往别处，页面受 `maxCalls`、`limits` 与事件暂存上限约束。

## 限制与数字

- **输出事件可能丢**：发送缓冲拥塞时按调用最多暂存 256 KiB 并丢最旧（带 `skipped` 计数）；需完整输出以 `result` 为准或写文件再下载。
- **断线结局不确定、刷新换 box**：被中止的调用不在重连后补发，由模型先核对状态再决定是否重试；刷新后内存态（shell、后台进程、非卷文件）丢失，持久卷目录文件仍在但服务器看到新 `instance`（[volumes.md](volumes.md)）。
- **往返放大**：`files.resolve` 也要往返，Claude `view` 读文件要 3 次往返（`resolve`+`info`+`read`）、列目录要 4 次（`listDir` 再调一次 `resolve`）；广域网每次工具调用会多几十到数百毫秒。
- **传输临时文件与内存退路**：
  - `upload` 先写成同目录可见临时文件 `.<名>.upload-<随机串>` 再改名（失败删）；`LiteBox` 无 `createFile`/打开文件句柄（按 `box.mode === 'lite'` 分流），上传整份攒在内存后一次写出。
  - `download` 遇只读文件（Blob、只读挂载）或 `LiteBox`（捕获 `EROFS`/`EACCES`/`EOPNOTSUPP`）退回整份读进内存再分块发出。
- **本机实测吞吐与未测项**：`tests/integration/agent-remote.test.ts`（Node 本机）：内存连接 20 MiB 上传约 0.1 s、下载约 0.06 s；本机 WebSocket 8 MiB 上传约 0.06 s、下载约 0.12 s。广域网单流吞吐由 `credit × frame / RTT` 决定（默认 2 MiB/RTT），**未实测**。
- **浏览器覆盖与缺口**：页面侧只用标准 `WebSocket` 与 `crypto.getRandomValues`；`tests/e2e/steps/81-agent-remote.mjs`（含跨源 `frame` 模式）已在 Chromium、Firefox 与 Playwright Linux WebKit 通过（[status.md](status.md) v0.9.0 整套；此前 `7ff9a5b` 亦验证），**真 macOS/iOS Safari 与移动浏览器未测**。
- **未实现项**：远程导出快照（`snapshot.export`，层字节经 `DATA` 回传）尚未实现（[snapshots.md](snapshots.md)）。
