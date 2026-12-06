# agent 在服务器上、box 在浏览器里

[agent.md](agent.md) 讲的是模型循环和 box 在同一个页面（或同一个 Node 进程）里的情形。本文讲另一种更常见的部署：

- 模型循环跑在所有者自己的后端服务器上。
- box 跑在最终用户的浏览器标签页里，所在页面是所有者的应用。

浏览器不能监听端口，所以连接由页面主动发起：页面连到后端，在这条连接上把 box 的工具提供出去，后端再把工具调用发过来。

源码：

- `src/agent/remote/`：协议、两端、传输。导出在 `h5box/agent`，浏览器和服务器用同一个包。
- `src/agent/mcp.ts`：MCP 适配。导出在 `h5box/agent/mcp`，只在服务器上用。
- `examples/agent-remote/`：可以直接运行的示例。`sidecar.ts` 也是给非 Node 后端用的 MCP 边车。

## 部署

```mermaid
flowchart TB
  model[("模型 API")]
  subgraph backend["所有者的后端（Node / Deno / Bun）"]
    loop["模型循环：Claude / OpenAI / 通用适配，或任何 MCP 客户端"]
    mcp["createMcpServer（可选）：MCP 服务器，stdio 或 Streamable HTTP"]
    hub["ToolkitHub：校验凭据，每个 box 一个 RemoteToolkit"]
  end
  subgraph tab["最终用户的标签页（所有者的应用）"]
    serve["serveToolkit：按 allow 执行调用"]
    kit["AgentToolkit：shell 会话、后台进程、文件工具"]
    box["box（h5box）"]
  end
  loop --> model
  loop -- "工具调用" --> hub
  mcp -- "工具调用" --> hub
  serve -- "页面发起的 WebSocket：hello 带凭据" --> hub
  hub -- "call / cancel / DATA" --> serve
  serve --> kit --> box
```

## 页面一侧

```ts
import { boot } from 'h5box';
import { AgentToolkit, serveToolkit, webSocketTransport } from 'h5box/agent';

const box = await boot({ rootfs: '/rootfs.h5img' });
const kit = new AgentToolkit(box, { cwd: '/root' });
const server = serveToolkit(kit, () => webSocketTransport('wss://backend.example/agent'), {
  credential: () => fetch('/agent-token').then((r) => r.text()),   // 每次连接取一个新的一次性令牌
  allow: { tools: ['shell', 'read', 'write', 'search'], read: ['/root', '/tmp'], write: ['/root'] },
});
server.onStatus((state, why) => console.log(state, why));   // connecting / online / offline / closed
await server.ready;                                          // 第一次被接受；被拒绝时 reject
```

**`serveToolkit(toolkit, connect, options)`**

`connect` 有两种写法：

- 一个 `Transport`：只用这一条连接。
- 返回 `Transport` 的函数：连接断开后自动重连，间隔从 1 秒起翻倍，最长 30 秒。被拒绝（凭据不对、版本不符）的不再重连。

| 选项 | 说明 |
|---|---|
| `name` | box 在连接上的名字，默认 `box` |
| `credential` | 字符串，或每次连接时调用的函数。原样放进 hello 交给服务器校验，这里不保存、不记日志 |
| `allow.tools` | 允许的操作分组：`exec`、`shell`、`jobs`、`read`、`write`、`search`、`snapshot`（检查点，[snapshots.md](snapshots.md)）、`audit`（读审计流，[audit.md](audit.md)）、`display`（桌面：截图、键鼠、窗口、剪贴板、列出与启动登记的程序，[agent.md](agent.md)“桌面工具”）；默认除 `audit`、`display` 外全部（`DEFAULT_TOOL_GROUPS`） |
| `allow.read`、`allow.write` | 文件工具可读（含搜索）、可改的目录，默认 `/`（整个 box） |
| `limits` | 本侧接受的帧、消息大小和额度（见“协议”） |
| `maxCalls` | 同时在跑的调用数，默认 256，超出回 `busy` |
| `pingMs` | 心跳间隔，默认 15 秒；静默三倍时长就断开 |

返回的 `ToolkitServer` 还可以：

- `add(kit, { name, allow })`：在同一条连接上再提供一个 box。
- `remove(name)`：停掉一个 box，服务器会收到 `gone`。
- `close()`：全部停掉并断开。

页面不会替你关掉 toolkit：它是嵌入方的对象，`kit.close()` 由嵌入方决定什么时候调。

`webSocketTransport(url | socket)` 等 WebSocket 打开后返回 Transport。浏览器、Node ≥ 22、Deno、Bun 自带的 WebSocket 都能用，`ws` 包的也能用。要用别的通道（比如经 `MessagePort` 交给 Service Worker 转发），实现 `Transport` 的四个方法即可：`send`、`close`、`bufferedAmount`、`listen`。

### box 在独立源的 frame 里

`boot({ frame })` 把内核、进程和存储放进专用源上的 iframe，`serveToolkit` 照样能用（e2e 的 81-agent-remote 第三步覆盖）：

- `serveToolkit`、`AgentToolkit` 和 `H5Box` 对象都在嵌入页面里。服务器的调用先到嵌入页面，再经 MessagePort 到 frame 里的内核，与页面自己调 API 是同一条路。
- **WebSocket 由嵌入页面发起**，不是 frame：
  - 服务器看到的 `Origin` 是嵌入页面的源，`--origin` 和 Guard 的列表里要写它。
  - 嵌入页面若有 CSP，它的 `connect-src` 要允许后端的地址。
  - frame 的 CSP 只约束 box 里程序的出网，与这条连接无关，也不因它放宽。
- **凭据只在嵌入页面里。** frame 和 box 里的程序都拿不到它，与 frame 模式下中继令牌留在嵌入方的做法一致。
- **`allow`（分组、路径）由嵌入页面设定。** frame 改不了它。
- 没有发现额外的限制。Firefox、WebKit 下这一步留给三浏览器回归。

## 服务器一侧

```ts
import { WebSocketServer } from 'ws';
import { ToolkitHub, webSocketTransport, runClaudeTools, claudeTools, withAgentNotes } from 'h5box/agent';

const hub = new ToolkitHub({
  authenticate: async (credential) => (await tokens.redeem(credential))?.runId ?? false,   // 嵌入方的校验
});
new WebSocketServer({ port: 8443, maxPayload: 1 << 20 }).on('connection', async (ws) => {
  hub.accept(await webSocketTransport(ws)).catch(() => {});   // 被拒绝的连接在这里结束
});

// 某次 agent 运行：等这个运行的页面连上来
const kit = await hub.toolkit(runId);                      // RemoteToolkit，也是一个 Toolkit
const system = await withAgentNotes(kit, 'You work in a Linux sandbox.');
// ……与 agent.md 里的循环相同：
const { results } = await runClaudeTools(kit, response.content);
```

**`new ToolkitHub(options)`**

| 选项 | 说明 |
|---|---|
| `authenticate(credential, { boxes })` | 必填，没有它就不能构造（默认谁都不接受）。返回一个身份字符串（某次运行、某个用户），这个连接上的 box 都归在它名下；返回 `false`/`null` 或抛错就拒绝（4401） |
| `graceMs` | 连接断开后等页面回来的时长，默认 60 秒。超时后这个 box 算丢失 |
| `callTimeoutMs` | 没有自带时限的调用最长等多久，默认 120 秒 |
| `helloTimeoutMs` | 新连接发出 hello 的期限，默认 10 秒 |
| `toolkit` | 各个 RemoteToolkit 的选项，决定给模型的结果长什么样：`maxOutputChars`、`timeoutMs` 等 |
| `log` | 每拒绝一个连接写一行（不含凭据） |

方法：

- `accept(transport)`：跑握手，resolve 为身份字符串，被拒绝时 reject。
- `toolkit(identity, name = 'box', { timeoutMs })`：取这个 box 的 RemoteToolkit，还没连上就等。
- `toolkits(identity?)`：当前所有的 RemoteToolkit。
- `onToolkit(listener)`：每出现一个新的 box 时调用。
- `close()`：断开所有连接，所有 box 都算丢失。

**`RemoteToolkit`**

与 `AgentToolkit` 同属 `Toolkit`：`files`、`jobs`、`shell()`、`exec()`、`notes()`、`close()`，以及给模型的那些方法（`bash`、`readFile`、`editFile`……）。所以 Claude、OpenAI、通用三种适配不用改就能用在它上面，结果与本地逐字相同（集成测试逐项比较）。区别和补充：

- 每个调用都过一次连接。
- `files.resolve` 也是一次往返：相对路径按页面上会话的当前目录解析。
- `jobs.read()`、`jobs.list()` 返回 Promise。
- `openShell({ cwd, env })` 再开一个会话，状态与默认会话互不相干。
- `upload(path, data)`：`data` 可以是字节、字符串、`ReadableStream` 或异步迭代器。文件先写在旁边，写完才改名过去，所以要么完整、要么不在。
- `download(path)` 返回 `ReadableStream`，取消它就取消调用。`readBytes(path)` 一次读完。
- `state`：`online` / `offline` / `lost`，用 `onStatus` 监听；`tools` 是页面允许的分组；`instance` 标识这一次服务；`audit` 表示 box 开着审计；`mode` 为 `'lite'` 时是精简 box（[lite.md](lite.md)）；`images` 表示页面给图（下面的“图片”）。
- `checkpoint()`、`rollback(id, { processes })`、`dropCheckpoint(id)`、`checkpoints()`：box 的检查点（`snapshot` 组，[snapshots.md](snapshots.md)），与 `AgentToolkit` 的同名方法相同，但只涉及服务器自己建的（见操作表）。页面不允许这组（或页面早于它，`tools` 里没有）时抛 `ToolError`，不发调用。
- `auditRead({ since, limit, waitMs })` 读 box 的审计流（页面须允许 `audit`，长轮询最多等 30 秒）；`auditNote(event)` 写一条远程一方的事件（`source: 'remote'`，每秒最多 50 条）。适配器跑工具调用时也经它记 `tool`/`tool-end`（[audit.md](audit.md)）。
- `call(op, args)` 是底层接口，发任意操作。

格式化在服务器一侧做，用的是服务器自己的选项：超时默认值、`maxOutputChars` 都以服务器为准，调用时显式发给页面。

**图片**（[agent.md](agent.md) 的“读图片”）：

- 图在页面一侧读、缩：页面的 `AgentToolkit` 读文件、认图、用浏览器（或它自己的 `resize`）缩放。上限（`maxSide`、`maxBytes`）用服务器一侧
  `RemoteToolkit` 的 `images`，随调用发给页面；服务器一侧的 `resize` 不用。
- 字节不进 JSON：走 DATA 帧（同 `files.download`，按额度），服务器一侧边收边取，收完按自己的上限从字节读出类型与宽高再交给模型，
  页面说的不算；超出上限或不是静图的报错。`allow.read` 照样管着路径。
- 页面不给图时（`BoxInfo.images` 没有：旧版本的页面，或页面 `images: false`），服务器不要图，读到图片照旧报 binary file，
  末尾加一句 `The page serving this sandbox does not give images (an older version, or images turned off there): if this is an image, it cannot be shown to you.`
  旧服务器不要图，新页面照旧回答。都不出错，也不悄悄丢图。

**错误**

| 抛出的 | 何时 |
|---|---|
| `ToolError` | 工具层面的失败，给模型看，适配器会把它变成 `Error: …` 文本：找不到文件、匹配不到、页面不允许 |
| `H5BoxError` | box 的错误，带 `code`/`errno`（如 `ENOENT`） |
| `RemoteError` | 连接或协议的问题，按 `code` 区分，见下 |

`RemoteError` 的 `code`：

- `disconnected`：连接断了，正在跑的调用可能执行了，也可能没有。
- `box_lost`：box 已经不在了。
- `timeout`、`cancelled`、`busy`、`too_large`。
- `not_allowed`（页面没允许读审计流）、`rate_limited`（`audit.note` 超速）。
- `unknown_box`、`unknown_op`、`invalid`、`protocol`、`unauthorized`、`version`、`internal`。

**给模型的说明。** 适配器（Claude、OpenAI、通用工具、MCP）把三种连接上的失败写成工具的错误结果，不静默重发：

- `disconnected`、`timeout`：告诉模型这条调用的结局未知：可能没执行、执行了一部分（正在跑的命令被打断了）或已经完成。不要直接重试，先检查状态（要写的文件在不在、命令留下了什么）；不能执行两次的步骤（往文件末尾追加、数据库迁移、发到别处的请求），尤其要核对之后再重做。
  - 断线时还会说明：box 正在重连，在 `graceMs` 内回来的话，shell 会话（目录、变量）、后台进程和文件都还在。
- `box_lost`：告诉模型环境已经重置，原来的文件、进程和 shell 状态都没了，任务需要的东西要重新准备。

文字在 `RemoteError.message` 里（`client.ts`）。适配器经 `toolkit.ts` 的 `connectionFailure()` 加上 `Error: the outcome of this call is unknown.` 或 `Error: the sandbox was reset.` 的开头。

模型循环要自己判断时，看 `kit.state`：`lost` 时用 `hub.toolkit()` 取新的 box，或结束这次运行。直接调用 `kit.exec()`、`kit.files.*` 等方法时，这些失败仍以 `RemoteError` 抛出。

## 断线、重连、页面刷新

- 每个 box 有一个随机的 `instance`，同一次 `serveToolkit` 里不变，页面刷新后就是另一个。
- **连接断了**：
  - 页面中止这条连接上正在跑的调用：命令被中断，文件传输停止。
  - 服务器对这些调用报 `disconnected`。经适配器（含 MCP）交给模型的结果，写明这条调用结局未知、box 回来后会话与文件都还在，并要求核对状态再重做，尤其是不能执行两次的步骤（文字见上面的“给模型的说明”）。
  - box 进入 `offline`，之后发出的调用排队等它回来，最多 `graceMs`。
- **页面重连，instance 相同**：box 回到 `online`，排队的调用接着发。shell 会话（目录、变量）、后台进程、文件都还在。
- **同一个名字来了另一个 instance**（页面刷新了，或又调了一次 `serveToolkit`）：
  - 旧的 RemoteToolkit 永久变为 `lost`，`lostReason` 写明原因，之后每个调用都报 `box_lost`。
  - `hub.toolkit()` 返回新的那个，`onToolkit` 会通知。
- **页面 `remove`/`close`，或 `graceMs` 到了还没回来**：也是 `lost`。
- 旧连接是半开的死连接时，页面重连后服务器用 4409 关掉它。

## MCP

`createMcpServer(toolkit, { tools, name, version })` 用官方 SDK（`@modelcontextprotocol/server`，v2）建一个 MCP 服务器：

- **工具**：通用的那七个，`bash`、`read_file`、`write_file`、`edit_file`、`list_dir`、`glob`、`grep`，JSON Schema 原样交给 SDK（`fromJsonSchema`）校验参数。
  - 只读的四个标了 `readOnlyHint`。
  - 页面没有允许的工具不会列出：比如只允许 `read`、`search` 时，只有 `read_file`、`list_dir`、`glob`、`grep`。
  - `checkpoints: true`（或工具集有 `options.checkpoints`）时再加 `checkpoint`、`restore_checkpoint`，需要页面允许 `snapshot`；默认不给。
- **资源**：`h5box://environment/agent.md`，内容是 box 的 `/etc/h5box/agent.md`。
- **提示**：`sandbox`，一段说明加上环境说明。
- **取消**：MCP 客户端取消请求时，经 `ctx.mcpReq.signal` 一直传到 box 里，命令会被中断。

`toolkit` 可以是一个 Toolkit（本地或远程），也可以是函数，每次调用时现取：例如 `() => hub.toolkit(runId)`，页面刷新后自动换成新的 box。

传输按 SDK 的推荐：

- **stdio**：MCP 客户端自己启动服务器进程时用。
  ```ts
  import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
  await createMcpServer(kit).connect(new StdioServerTransport());
  ```
- **Streamable HTTP**：一个端点服务多个客户端时用。`createMcpHandler(() => createMcpServer(...))` 每个请求建一个实例、不保存会话；它也接受 2025 年版本的客户端，按无状态处理。Node 下用 `@modelcontextprotocol/node` 的 `toNodeHandler` 接到 `http`，前面加 `localhostHostValidation()`、`localhostOriginValidation()`，防 DNS 重绑定。不在回环地址上服务时，还要加上自己的鉴权，例如 SDK 的 `requireBearerAuth`。

**示例**（`examples/agent-remote/server.ts`，核心在 `sidecar.ts`）：

```sh
npm run build                                   # dist/ 与 demo/rootfs.h5img
node examples/agent-remote/server.ts            # 演示：打开 http://127.0.0.1:8095/，MCP 在 http://127.0.0.1:8095/mcp
node examples/agent-remote/server.ts --stdio    # 演示：MCP 走 stdin/stdout，日志在 stderr
```

- **演示模式**：这一个进程同时提供下面三样，工具交给最后连上来的那个页面的 box。
  - 一个启动 box 并调用 `serveToolkit` 的页面。
  - 页面连接用的 WebSocket：路径 `/`，只收本服务器页面的 Origin，令牌嵌在每次下发的 HTML 里。
  - MCP。
- **边车模式**：给了 `H5BOX_TOKEN_SECRET` 时，服务多个用户的多个 box，见下一节。
- **接到 MCP 客户端**：例如 `claude mcp add h5box -- node /path/to/h5box/examples/agent-remote/server.ts --stdio`，或者把客户端指向 HTTP 地址。

## 后端不是 Node 时

很多 agent 的后端用 Python 等语言写。两种接法：

1. **把 MCP 服务器当作一个小的 Node 边车（推荐）。** 后端用自己语言的 MCP 客户端连它，h5box 的协议全由边车处理。
2. **照着下一节的协议自己实现服务器一侧。** 协议只有 JSON 消息加一种 6 字节头的二进制帧。

### MCP 边车

边车就是示例 `examples/agent-remote/server.ts`，代码在 `sidecar.ts`，多个用户的多个 box 由同一个进程服务：

```sh
H5BOX_TOKEN_SECRET=<至少 32 字节的随机串> H5BOX_MCP_KEY=<另一个随机串> \
  node examples/agent-remote/server.ts --listen 0.0.0.0:8095 --origin https://app.example
```

- **页面**：连 `wss://<边车>/`（公网上放在 TLS 反向代理后面），credential 是后端签的令牌。
  - **令牌**是 HS256 的 JWT，用 `H5BOX_TOKEN_SECRET` 签名：
    - `sub` 是身份（如某次 agent 运行的 id）。
    - `exp` 是过期时间，最多 10 分钟以后。
    - `jti` 随机。
  - 每个令牌只能用一次。页面的 `credential` 写成函数，每次连接时向后端取一个新的。
  - 浏览器发来的 `Origin` 必须在 `--origin` 列表里；不带 Origin 的客户端只看令牌。连接数有上限（`src/node/guard.ts`，与网关、中继相同）。
- **后端的 MCP 客户端**：用 Streamable HTTP 连 `http://<边车>/mcp/<身份>/<box 名>`（box 名省略时为 `box`），带上 `Authorization: Bearer $H5BOX_MCP_KEY`；没设 `H5BOX_MCP_KEY` 时，只接受本机的请求（检查 Host 和 Origin）。
- **MCP 请求与 box 的对应**：
  - 每个 HTTP 请求都按路径交给 hub 里“该身份、该名字”的 box。边车不保存 MCP 会话，所以路径就是全部的对应关系。
  - 通常每次 agent 运行用一个 MCP 客户端，URL 里是这次运行的 id。
  - 页面不允许的工具不会列出。
  - 页面还没连上时，工具调用最多等 30 秒，然后给模型一句“the sandbox is not available”。
  - 页面刷新后，下一个调用自动交给新的 box。
- **stdio**：`--stdio --identity <id> --box <名>` 只服务一个 box，适合每次运行启动一个边车进程的后端。

Python 一侧（`mcp` 2.3.0 与 PyJWT 2.15.1 实测过；示例代码不在仓库里）：

```python
import secrets, time
import httpx2, jwt                                   # pip install mcp pyjwt（httpx2 随 mcp 安装）
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

def page_token(run_id: str) -> str:                  # 交给页面：每次连接一个
    claims = {"sub": run_id, "exp": int(time.time()) + 300, "jti": secrets.token_urlsafe(16)}
    return jwt.encode(claims, TOKEN_SECRET, algorithm="HS256")

async def run_in_box(run_id: str, command: str) -> str:
    http = httpx2.AsyncClient(headers={"Authorization": f"Bearer {MCP_KEY}"}, timeout=httpx2.Timeout(30, read=300))
    async with http, streamable_http_client(f"{SIDECAR}/mcp/{run_id}/box", http_client=http) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            result = await session.call_tool("bash", {"command": command})
            return result.content[0].text            # result.is_error 为真时，文本说明了原因
```

页面一侧不变：`serveToolkit(kit, () => webSocketTransport('wss://sidecar.example/'), { credential: () => fetch('/agent-token').then((r) => r.text()) })`，`/agent-token` 由 Python 后端用 `page_token` 回答。

### 自己实现协议

下一节的表就是全部规则。最小的服务器一侧：

1. 接受 WebSocket。
2. 收 `hello`，校验凭据，回 `welcome`。
3. 每 15 秒发一次 `{"t":"ping"}`。
4. 发 `call`，收 `event`、`result`、`error`。

两处可以省事：

- **不处理 PART。** 在 `welcome` 里把自己的 `frame` 设成与 `message` 相同（如 32 MiB），页面就不会分段发给你。反过来，你发给页面的消息超过页面的 `frame`（默认 64 KiB）时必须分段；大的文件内容可以改用 `files.upload`。
- **不处理 DATA。** 不用 `files.download`、`files.upload`，就不会遇到 DATA 帧。

本节末尾有真实的抓包。

## 协议

版本 1。参考实现是 `src/agent/remote/protocol.ts`，两端在 `serve.ts`、`client.ts`。下面的规则足以用别的语言实现任一端。

### 帧

一条连接上传的是完整的消息：WebSocket 的消息，或别的保留消息边界的通道。

- **文本帧**：一个 UTF-8 的 JSON 对象，`{"t": "<类型>", …}`。
- **二进制帧**：6 字节头加负载。

| 字节 | 内容 |
|---|---|
| 0 | 种类：`1` PART（JSON 消息的一段），`2` DATA（字节流的一段）；别的值以 4400 断开 |
| 1 | 标志：位 0 为 END（消息的最后一段 / 流的结尾），其余位为 0 |
| 2–5 | id，无符号 32 位小端。PART 是发送方给这条消息的编号；DATA 是所属调用的 id |
| 6– | 负载 |

- **PART**：JSON 的 UTF-8 长度超过对方的 `frame` 时，切成若干 PART 帧依次发出，每段负载不超过对方 `frame` 减 6，最后一段带 END；接收方按序拼起来再解析。
  - 每个方向同一时刻只能有一条消息在分段：一条消息的 PART 帧之间可以夹别的文本帧或 DATA 帧，但不能夹另一条消息的 PART 帧。
  - 拼出的长度超过接收方的 `message` 时以 4400 断开。发送方应当先检查，超了就把这次调用改成 `too_large` 错误。
- **DATA**：文件的字节，下载由页面发，上传由服务器发。
  - 每帧负载不超过对方 `frame` 减 6；最后一帧带 END，可以是空的。
  - **额度**：每个 DATA 帧（带 END 的也算）消耗一份额度。一个流开始时，发送方有对方 `credit` 份额度；接收方每取走若干帧，就发 `credit {id, n}` 补回 n 份（加法），发送方额度加 n。这样在途的加上接收方缓冲的，永远不超过 `credit` 帧。超额发送以 4400 断开。
  - 不认识的 id，或已结束的调用的 DATA，直接丢弃（可能是取消之后还在路上的）。

### 限制（limits）

双方在 hello / welcome 里各报自己接受的值，对方必须遵守。低于最小值的以 4400 断开。

| 字段 | 默认 | 最小 | 含义 |
|---|---|---|---|
| `frame` | 65536 | 4096 | 一条传输消息（文本帧按 UTF-8 字节计）的字节数 |
| `message` | 33554432（32 MiB） | 65536 | 拼起来的一条 JSON 消息的字节数 |
| `credit` | 32 | 1 | 每个流对方可以先发的 DATA 帧数 |

握手完成之前，双方只接受不超过 64 KiB 的单个文本帧；这期间收到二进制帧以 4400 断开。

### 握手

1. 页面连上后先发 `hello`，此前此后都不发别的，直到收到回答。
2. 服务器在 10 秒内收不到 `hello` 就以 4408 断开；第一条消息不是 `hello`（或 `protocol` 不对）就以 4400 断开。
3. 服务器从 `versions` 里选两边都支持的最高版本：
   - 没有共同版本：回 `refused`（带上自己支持的 `versions`），再以 4426 关闭。
   - 凭据不被接受：回 `refused {reason: "unauthorized"}`，再以 4401 关闭。
   - 否则回 `welcome`。此后双方都按对方报的 limits 发送。
4. 页面在 15 秒内等不到回答就以 4408 断开。收到 `refused` 后等对方关闭，不再重连。收到 `welcome` 以外的消息以 4400 断开；`version` 不在自己的 `versions` 里以 4426 断开。
5. 握手之后，双方每 15 秒各发一次 `ping`。收到任何消息都算对方还在；45 秒什么都没收到，就以 4408 断开。

### 消息

| `t` | 方向 | 字段（类型） |
|---|---|---|
| `hello` | 页面 → 服务器 | `protocol`（`"h5box-agent"`），`versions`（整数数组，如 `[1]`），`credential`（字符串，可无），`boxes`（BoxInfo 数组，可以为空），`limits`（Limits） |
| `welcome` | 服务器 → 页面 | `version`（整数），`limits`（Limits） |
| `refused` | 服务器 → 页面 | `reason`（字符串），`versions`（整数数组，可无） |
| `box` | 页面 → 服务器 | `box`（BoxInfo）：握手之后加的 box |
| `gone` | 页面 → 服务器 | `box`（名字），`reason`（字符串）：这个 box 不再提供，服务器上它永久丢失 |
| `call` | 服务器 → 页面 | `id`（整数），`box`（名字），`op`（字符串），`args`（对象），`stream`（`true` 或无：要输出事件） |
| `cancel` | 服务器 → 页面 | `id` |
| `event` | 页面 → 服务器 | `id`，`stream`（`"stdout"` 或 `"stderr"`），`data`（base64），`skipped`（整数，可无） |
| `result` | 页面 → 服务器 | `id`，`value`（见“结果”；没有结果的操作为 `null`） |
| `error` | 页面 → 服务器 | `id`，`error`（WireError） |
| `credit` | 双向 | `id`，`n`（正整数） |
| `ping` | 双向 | （无） |

- **BoxInfo**：`{ name, instance, tools, audit?, mode?, images? }`。
  - `name`：非空字符串，同一条连接上不重复。
  - `instance`：非空随机串，每次 `serveToolkit` 都是新的。
  - `tools`：允许的分组，取值见“操作”；不认识的值忽略。
  - `audit`：为 `true` 时 box 开着审计（可无，即没开）。
  - `mode`：为 `"lite"` 时是精简 box（[lite.md](lite.md)），`tools` 里不会有 `jobs`、`snapshot`、`audit`（可无，即完整的 box）。
  - `images`：为 `true` 时页面给图：`files.read` 认 `image` 参数（可无，即不给，读图片报 binary file）。
- **WireError**：`{ kind, code, message, errno? }`，取值见“错误”。
- **LimitHit**：`{ kind, scope, limit, count }`：`kind` 是 `memory`、`processes`、`tasks`、`cpu`、`fs`，`scope` 是 `command`（这条命令自己的上限）或 `box`（box 的上限在它运行期间拒绝过），`limit` 是上限的值（字节、个数、毫秒），`count` 是次数。服务器一侧的适配层据此在给模型的结果里写一句说明（`limitNote`）。
- **base64** 是 RFC 4648 第 4 节的标准字母表，带 `=` 填充。字节放进 JSON 时一律写成 `{"b64": "<base64>"}`（exec 的 `stdin` 和二进制结果）。
- **调用 id**：整数，1 到 2³²−1，每条连接上不与还没结束的调用重复（参考实现从 1 递增）。重复了以 4400 断开。
- 不认识的 `t` 忽略，后续版本可以借此加消息类型。不认识的 `op` 回 `unknown_op` 错误。

**顺序的约束**

- 每个 `call` 以且仅以一条 `result` 或 `error` 结束。它的 `event` 和 DATA 帧都在这条之前发出；之后同一 id 的消息一律忽略。
- 大的 `call` 要分段时，它的 `cancel`（和上传的 DATA）要等它整个发出之后再发：WebSocket 保序，所以先发完 call 即可。
- `cancel` 对已结束或不认识的 id 不起作用。
- 上传时页面可以提前回 `error`（比如路径不允许），服务器见到后停止发送 DATA。

### 结果

| 操作 | `value` 的字段 |
|---|---|
| `exec` | `stdout`、`stderr`（字符串；`binary` 时为 `{b64}`），`exitCode`（整数或 null：被信号结束），`signal`（如 `"SIGTERM"` 或 null），`timedOut`、`aborted`、`truncated`（布尔），`pid`、`durationMs`（整数），`limitsHit`（LimitHit 数组） |
| `shell.run` | `output`（stdout 与 stderr 按到达次序合在一起）、`stdout`、`stderr`，`exitCode`（整数或 null：shell 丢了），`timedOut`、`aborted`、`truncated`，`restarted`（字符串或 null：shell 被换掉的原因与保留了什么），`durationMs`，`limitsHit`，`ended`（`{ pid, comm }` 的数组：停止这条命令时结束的它起的进程；旧页面不给） |
| `shell.open` | `{ shell }`（会话编号，0 是默认会话） |
| `shell.cwd` | 字符串 |
| `jobs.start`、`jobs.list` | JobInfo（数组）：`id`、`pid`、`command`、`running`、`exitCode`（或 null）、`signal`（或 null）、`startedAt`（毫秒时间戳）、`limitsHit`（结束时起了作用的上限） |
| `jobs.read`、`jobs.wait`、`jobs.kill` | JobInfo 加 `stdout`、`stderr`（上次读之后的输出）、`omitted`（丢掉的字节数） |
| `files.resolve` | 字符串（绝对路径） |
| `files.info` | `path`、`type`（`file`、`directory`、`symlink`、`other`）、`size`、`mode`（权限位）、`mtimeMs` |
| `files.readText` | `path`、`text` |
| `files.read` | `path`、`lines`（字符串数组）、`startLine`（从 1 起）、`totalLines`；带 `image` 而读到图片时是 `path`、`image`（原图：`mimeType`、`width`、`height`、`bytes`、`frames`，`odd` 可无）、`given`（给模型的：`mimeType`、`width`、`height`、`bytes`），图的字节在这之前以 DATA 帧发出 |
| `files.list` | 数组：`path`、`type`、`size` |
| `files.glob` | `paths`（排序后的绝对路径）、`truncated` |
| `files.grep` | `matches`（`path`、`line`、`text`，可有 `before`、`after`）、`files`、`filesSearched`、`truncated`、`skipped` |
| `files.write` | `path`、`created`、`bytes` |
| `files.replace` | `path`、`count`、`line`（第一处所在行）、`text`（改后的全文） |
| `files.insert` | `path`、`text` |
| `files.remove` | `path` |
| `files.download`、`files.upload` | `path`、`bytes` |
| `notes` | 字符串（可以为空） |
| `snapshot.take`、`snapshot.list` | SnapshotInfo（数组）：`id`、`time`（毫秒时间戳）、`inodes`、`recorded`（新记下的，其余与上一个共用）、`bytes`、`ms` |
| `snapshot.restore` | `changed`（放回的 inode 与目录项数）、`killed`（先结束的进程号数组）、`ms` |
| 其余（`shell.restart`、`shell.close`、`jobs.forget`、`jobs.killAll`、`snapshot.drop`、`close`） | `null` |

### 错误

| `kind` | `code` | 含义 |
|---|---|---|
| `tool` | `tool` | 给模型看的失败，`message` 可以原样交给模型：找不到文件、匹配不到、页面不允许这组操作或这个路径 |
| `box` | errno 的名字，如 `ENOENT`、`EACCES` | box 里的错误；`errno` 是数值 |
| `remote` | `unknown_box` | 这条连接上没有这个名字的 box |
| `remote` | `unknown_op` | 没有这个操作 |
| `remote` | `invalid` | 参数不对（类型、不存在的 shell 编号） |
| `remote` | `busy` | 同时在跑的调用超过页面的 `maxCalls`（默认 256）；或这条连接上已有一个在等的 `audit.read` |
| `remote` | `not_allowed` | `audit.read` 而页面没在 `allow.tools` 里写 `audit` |
| `remote` | `rate_limited` | `audit.note` 超过每个 box 每秒 50 条（最多攒 100 条），不排队 |
| `remote` | `cancelled` | 不会自己停下的操作收到 `cancel` 后立即这样回答 |
| `remote` | `box_lost` | 调用期间页面停止提供这个 box |
| `remote` | `too_large` | 结果超过服务器的 `message` |
| `remote` | `internal` | 页面上意外的异常 |

参考实现的客户端还会在本地产生这些 `RemoteError`，它们不出现在线路上：

- `disconnected`：连接断了，正在跑的调用结局未知。
- `timeout`：客户端的截止时间到了，已发 `cancel`。
- `cancelled`：本地中止了不会自己停下的调用。
- `box_lost`：box 已永久丢失。
- `unauthorized`、`version`、`protocol`：握手或协议失败。
- 页面一侧还有 `closed`。

### 关闭码

| 码 | 含义 | 页面之后 |
|---|---|---|
| 1000 | 正常关闭 | 有重连函数时重连（自己关闭的除外） |
| 1001 | 服务器关闭（ToolkitHub.close） | 重连 |
| 4400 | 对方违反协议：格式不对，超出大小或额度，id 重复 | 重连 |
| 4401 | 凭据不被接受 | 不再重连 |
| 4408 | 超时：没有 hello 或 welcome，或对方静默超过三个心跳间隔 | 重连 |
| 4409 | 同一个 box 已经从新的连接回来，这条旧连接作废 | 不再重连 |
| 4426 | 没有共同的协议版本 | 不再重连 |

重连的间隔从 1 秒起翻倍，最长 30 秒，连上之后归零。

### 操作

参数和结果都是 JSON，类型同 `AgentToolkit` 里对应的方法（[agent.md](agent.md)）。分组为“—”的总是允许。页面先检查分组，再检查路径。

| `op` | 分组 | `args` |
|---|---|---|
| `exec` | exec | `command`（字符串用 `/bin/sh -c`；字符串数组按 PATH 找程序），`cwd`，`env`（对象或 `K=V` 数组），`stdin`（字符串或 `{b64}`），`timeoutMs`，`killGraceMs`，`maxOutputBytes`（每路，默认 1 MiB），`shell`，`binary`（为真时 stdout/stderr 是 `{b64}`），`limits` |
| `shell.open` | shell | `cwd`，`env`，`limits`（这个会话每条命令的默认上限） |
| `shell.run` | shell | `shell`（0 或省略为默认会话），`command`，`timeoutMs`（默认 120000），`maxOutputBytes`，`limits` |
| `shell.restart`、`shell.cwd`、`shell.close` | shell | `shell` |
| `jobs.start` | jobs | `command`，`cwd`，`env`，`limits`，`source`（可选，只能是 `'agent'`：桌面工具的 `run` 带它，页面在作业的进程起来时就调 `box.display.started()`，它的窗口算 agent 的；页面没允许 `display` 时不调；别的值 `invalid`） |
| `jobs.read`、`jobs.forget` | jobs | `id` |
| `jobs.wait` | jobs | `id`，`timeoutMs`（默认 30000） |
| `jobs.kill` | jobs | `id`，`graceMs` |
| `jobs.list`、`jobs.killAll` | jobs | （`killAll` 可加 `graceMs`） |
| `files.resolve` | read | `path` |
| `files.info`、`files.readText` | read | `path` |
| `files.read` | read | `path`，`offset`（从 1 起），`limit`，`image`（`{ maxSide, maxBytes }`，正整数，可无：读到 PNG、JPEG、WebP、GIF 时给图，缩到这个上限；页面不给图时忽略） |
| `files.list` | read | `path`，`depth`（默认 1），`hidden` |
| `files.glob` | search | `pattern`，`path`，`hidden`，`noIgnore`，`limit`（默认 1000） |
| `files.grep` | search | `pattern`（JavaScript 正则），`path`，`glob`，`ignoreCase`，`context`，`maxMatches`（默认 200），`maxFileBytes`，`hidden`，`noIgnore` |
| `files.write` | write | `path`，`content` |
| `files.replace` | write（路径须同时可读） | `path`，`oldStr`，`newStr`，`replaceAll` |
| `files.insert` | write（路径须同时可读） | `path`，`after`（0 为开头），`text` |
| `files.remove` | write | `path`，`recursive` |
| `files.download` | read | `path`：页面发 DATA 帧，最后一帧带 END（文件末尾可能是一个空帧），然后回 `result` |
| `files.upload` | write | `path`，`mode`：服务器在 call 之后发 DATA，最后一帧带 END；页面写完、改名之后回 `result` |
| `snapshot.take`、`snapshot.list` | snapshot | （无）：建一个检查点（box 已有 64 个时 `ENOSPC`）；列出服务器自己建的那些 |
| `snapshot.restore` | snapshot | `id`（整数，须是服务器自己建的），`processes`（`"kill"` 默认，先结束全部进程；`"keep"`）。不受路径限制：整个根文件系统 |
| `snapshot.drop` | snapshot | `id`（须是服务器自己建的） |
| `notes` | — | （无）：环境说明，不受路径限制 |
| `display.info`、`display.windows`、`display.operator` | display（默认不允许） | （无）：`box.display.info()`、`windows()`、`operator()` 的结果 |
| `display.capture` | display | `window`、`region`、`maxSide`、`maxBytes`、`maxPixels`（正整数）：页面截图、按上限缩小（字节超了在页面里转 JPEG），图的字节走 DATA 帧（同 `files.read` 的图），结果 `{ image: { mimeType, width, height, bytes }, area, output, windows }`；服务器一侧从字节核对类型与大小。页面不给图时回 `tool` 类错误 |
| `display.input` | display | `events`（`box.display.input()` 的事件），`output`（可无），`sync`（可选布尔，同 `DisplayInputOptions.sync`）：一律当 agent 的输入（`source: 'agent'`，服务器说什么都一样），用户优先；被拒是 `box` 类错误 `EBUSY`、`ECANCELED`、`ESTALE` |
| `display.update`、`display.close` | display | `window`，`change`（`update`），`output`（可无）：同上，当 agent 的窗口操作 |
| `display.readClipboard`、`display.writeClipboard` | display | （无）；`text`：剪贴板的文本 |
| `display.wait` | display | `until`（`appears`、`closes`、`changes`），`match`（`{ id, title, appId, except }`），`timeoutMs`（至多 60000）：可取消，取消时以当时的窗口回答 |
| `display.apps`、`display.launch` | display | （无）；`app`：程序的 id，`files`（可选，字符串的列表；较旧的页面不认，只起程序）。`box.display.apps()`、`launch(id, { source: 'agent', files })`（[desktop.md](desktop.md)：来源由页面一律加上，同输入），回答程序清单、进程号（开在网页窗口里的 `Link` 是窗口号） |
| `audit.read` | audit（默认不允许） | `since`，`limit`（默认 1000，最多 5000），`waitMs`（没有事件时最多等多久，上限 30000；每条连接同时只有一个在等）：结果 `{ events, last, dropped }` |
| `audit.note` | — | `event`（`{ type, … }`，不能是内核的类型，至多 8 KiB）：结果 `{ seq }`；box 没开审计时 `seq` 为 0 |
| `close` | — | （无）：结束默认会话（下次用时重开）、`shell.open` 开的会话和后台进程 |

`limits`（可无）是一条命令的上限 `{ memoryBytes, tasks, cpuMs }`，各项可无，有就是正数（[limits.md](limits.md) 的“命令的上限”）。页面取它与自己的 `AgentToolkit` 的 `limits` 中逐项较小的那个，所以服务器只能收紧、不能放宽页面定的上限；不合规的值回 `invalid`。没有 `limits` 时用页面自己的。它是可选字段，协议版本仍是 1：旧页面忽略它，结果里也就没有 `limitsHit`（适配层按没有处理）。

相对路径按默认会话的当前目录解析。

`snapshot.*` 是协议版本 1 里后加的：早于它们的页面回 `unknown_op`，它的 `BoxInfo.tools` 里也没有 `snapshot`（参考实现的客户端据此不发）。导出快照（`snapshot.export`，二进制结果走 DATA）留待以后。

服务器只碰得到自己的检查点：页面按被服务的这个 box 记下经 `snapshot.take` 建的（连接断了重连仍认，不按单条连接；页面重新服务这个 box、`instance` 换了，就从头记）。`snapshot.list` 只列这些；`snapshot.restore`、`snapshot.drop` 给别的 id（页面自己用 `box.snapshot()` 建的，用户留的后路）一律答 `box` 类错误 `ENOENT: no snapshot <id>`，与 box 对不存在的 id 的答复相同。页面自己的 API 不受限制。

### 流式输出、取消、超时、排队

- **输出**：`call` 带 `stream: true` 时，exec 和 `shell.run` 的输出一到就以 `event` 发出，每个事件最多 32 KiB 原始字节。
  - 页面的发送缓冲超过 1 MiB 时，事件先按调用暂存，每个调用最多 256 KiB，超出时丢最早的，并在下一个事件里用 `skipped` 说明丢了多少。
  - 最终结果里的输出总是完整的（同 `box.exec`：超出 `maxOutputBytes` 时保留头尾）。所以事件只是进度，结果才算数。
- **取消**：
  - `exec`、`shell.run`、`jobs.wait`、上传、下载会在页面上真的停下，然后照常回答：exec 和 shell 返回带 `aborted: true` 的结果；`jobs.wait` 返回当时的输出；上传和下载回 `cancelled` 错误。
  - 其他操作很短，页面立即回 `cancelled` 错误，丢掉之后的结果。
- **超时**：
  - exec 和 shell 的 `timeoutMs` 在页面执行，超时打断命令，结果里 `timedOut`。
  - 参考实现的客户端另有截止时间，到了就发 `cancel` 并报 `timeout`：
    - exec：`timeoutMs` 加 `killGraceMs` 加 30 秒；没有 `timeoutMs` 就不设截止。
    - shell：`timeoutMs` 加 60 秒。
    - `jobs.wait`：`timeoutMs` 加 30 秒。
    - 上传和下载：不设截止。
    - 其余：120 秒。
  - 死连接由心跳发现。
- **排队**：
  - 调用按到达顺序开始，彼此并发。
  - 同一个 shell 会话一次只跑一条命令，其余排队；要并行就 `shell.open` 再开一个。
  - 文件操作之间没有顺序保证。
- **断线**：页面中止这条连接上正在跑的调用（命令被中断，传输停止），不在重连后补发结果。

### 抓包

下面是参考实现的两端经内存连接的真实往来。凭据是占位的，instance、pid、时长照录。

`P→S` 是页面发给服务器，`S→P` 反之。二进制帧写成头的各字段加负载长度。

hello → welcome → 一次带输出事件的 exec → result：

```text
P→S {"t":"hello","protocol":"h5box-agent","versions":[1],"credential":"eyJhbGciOiJIUzI1NiJ9.…","boxes":[{"name":"box","instance":"0v413c6p113x6d1d4u526r1s","tools":["exec","shell","jobs","read","write","search"]}],"limits":{"frame":65536,"message":33554432,"credit":32}}
S→P {"t":"welcome","version":1,"limits":{"frame":65536,"message":33554432,"credit":32}}
S→P {"t":"call","id":1,"box":"box","op":"exec","args":{"timeoutMs":10000,"command":"echo hello; echo oops >&2; exit 3"},"stream":true}
P→S {"t":"event","id":1,"stream":"stdout","data":"aGVsbG8K"}
P→S {"t":"event","id":1,"stream":"stderr","data":"b29wcwo="}
P→S {"t":"result","id":1,"value":{"stdout":"hello\n","stderr":"oops\n","exitCode":3,"signal":null,"timedOut":false,"aborted":false,"truncated":false,"pid":2,"durationMs":52}}
```

下载 600 KiB（十个 DATA 帧加一个空的 END 帧）；服务器取走 8 帧后补发额度，这条在 result 之后才到，页面忽略它：

```text
S→P {"t":"call","id":2,"box":"box","op":"files.download","args":{"path":"/tmp/f.bin"}}
P→S [binary: kind 2, flags 0, id 2, 65530 bytes]   × 9
P→S [binary: kind 2, flags 0, id 2, 24630 bytes]
P→S [binary: kind 2, flags 1, id 2, 0 bytes]
P→S {"t":"result","id":2,"value":{"path":"/tmp/f.bin","bytes":614400}}
S→P {"t":"credit","id":2,"n":8}
```

取消一条命令：

```text
S→P {"t":"call","id":3,"box":"box","op":"exec","args":{"command":"sleep 30"}}
S→P {"t":"cancel","id":3}
P→S {"t":"result","id":3,"value":{"stdout":"","stderr":"","exitCode":null,"signal":"SIGTERM","timedOut":false,"aborted":true,"truncated":false,"pid":3,"durationMs":202}}
```

## 安全边界

信任关系：

- **后端**是所有者自己的。
- **页面**是所有者的应用。
- **最终用户的浏览器里运行的**，是所有者授权的 agent 发来的命令。

据此：

- **谁能连进来，由嵌入方决定。** 凭据是嵌入方发给页面的一次性令牌或不透明凭据，由嵌入方的 `authenticate` 校验。`ToolkitHub` 必须有这个函数，没有它的连接一律不接受。
  - 凭据在 hello 里，不在 URL 里，所以不会进访问日志。
  - h5box 的代码只把它交给 `authenticate`，随即从消息里删掉，不保存、不写日志。
  - 一次性令牌配合 `credential: () => …`，每次重连现取一个。
- **页面只连向嵌入方写定的地址。** 在公网上用 `wss:`，对端的身份由 TLS 保证。服务器在 WebSocket 升级时应检查 `Origin`，只接受自己应用的源（示例里是这样做的）；`maxPayload` 设成比 `frame` 略大即可。
- **页面决定服务器能做什么。** `allow.tools` 关掉的分组一律拒绝，并以 `ToolError` 告诉模型原因。
- **审计流默认不给服务器读。** 它可能含命令行参数、URL 和工具参数；要读须页面显式允许 `audit`。服务器写的 `audit.note` 标为 `source: 'remote'`，是它的自述（[audit.md](audit.md)）。
- **桌面默认不给服务器用。** 它是用户看着、可能也在用的屏幕：截图里有用户看到的东西，键鼠与剪贴板直接作用于用户眼前的程序；要用须页面显式允许 `display`（与 `audit` 同一个惯例：默认的分组只碰 box 的文件与命令）。允许了，服务器的输入也一律是 agent 的（`source: 'agent'`），用户的输入优先（[display.md](display.md)“输入的来源与仲裁”），页面上有“正在操作”的提示。`display` 也能起盒里登记的程序（`display.launch`，照条目的 `Exec`，不要 `jobs`；它与带 `source` 的 `jobs.start` 起的程序，用户正在操作时新窗口不拿键盘、开在用户的窗口下面，[display.md](display.md)“agent 起的新窗口”）：只允许 `display` 而不允许 `exec`、`jobs` 的页面，服务器仍能起这些程序。**允许 `display` 就等于允许执行命令**：往终端窗口里打字就是任意命令（`launch` 还能自己起一个终端），不比 `exec` 弱，路径限制对它同样不构成边界；这一组不分只看与动手。
- **路径限制只约束文件工具。** `allow.read`、`allow.write` 管的是 `files.*`、`download`、`upload`、`glob`、`grep` 用到的路径：
  - 先规范化 `..`。
  - 允许的目录之下不许经过符号链接。
  - glob 从模式的固定部分起找，这部分也必须在允许的目录里；结果再过滤一遍。
  - **只要开着 `exec`、`shell`、`jobs` 或 `display`，路径限制就不构成边界**：命令能读写 box 里的一切（`display` 能往终端里打字）。只想让 agent 看和改某几个目录时，把这几组都关掉（`display` 本来就默认关）。
- **写要授予的挂载，授予只在页面一侧给。** 页面用 `box.mount(…, { writable: 'granted' })` 挂上的目录（[local-dir.md](local-dir.md) 的“写要授予”），经这个通道跑的命令一律没有授予（`exec`、`shell.run`、`jobs.start` 都不带）：服务器一侧的 `RemoteToolkit` 收到 `writable` 就以 `not_allowed` 拒绝，协议里也没有这一项，服务器不能凭一条消息给自己授权。要让某条命令改它，由页面问过用户后在页面一侧带着授予跑。经这个通道的文件工具（`files.write` 等，页面的 `allow.write` 管）走嵌入方的接口，不受授予限制。
- **沙箱的边界仍然是 box。** 命令碰不到页面、页面的源和用户的其他数据。出网与否由 `boot({ network })` 决定。要把 box 和嵌入页面也隔开，用 `boot({ frame })`：连接和凭据都留在嵌入页面，box 里的程序拿不到（见“box 在独立源的 frame 里”）。
- **服务器不能让页面去连别的地方。** 协议里没有这样的操作。页面的资源也有上限：同时最多 `maxCalls` 个调用，消息和流受 limits 约束，事件暂存有上限。

## 限制

- **输出事件可能丢。** 发送缓冲拥塞时输出事件会丢一部分（有计数）。需要完整输出时，看结果，或者把输出写进文件再下载。
- **断线时的调用状态不确定。** 被中止的调用，页面不会在重连后补发结果，客户端只知道“可能执行了”。适配器会把这一点告诉模型，并建议先检查状态再重试；要不要重试，由模型或循环决定。
- **刷新后的 box 是新的。** 刷新以后，内存里的状态（shell、后台进程、不在卷里的文件）都没了。嵌入方挂成卷的目录（`box.mount(…, { type: 'volume' })`，[volumes.md](volumes.md)）里的文件还在，但服务器看到的是一个新的 instance。
- **每次文件操作都要往返。** `files.resolve` 等也要往返，所以 Claude 的 `view` 要三次往返。广域网上每个工具调用会多出几十到几百毫秒。
- **`upload` 的临时文件。** 文件先写成同目录下的临时文件 `.<名字>.upload-<随机串>`：写入期间看得见它，失败时删掉。
- **`download` 读只读文件时要整个读进内存。** 遇到打不开写的文件（页面的 Blob、只读挂载）时，退回整个读入，再分块发出。
- **测量只在本机做过。** 集成测试的数字：内存连接上 20 MiB 上传约 0.1 秒、下载约 0.06 秒；本机 WebSocket 上 8 MiB 上传约 0.06 秒、下载约 0.12 秒。广域网上每个流的吞吐量由 `credit × frame / RTT` 决定（默认每个往返 2 MiB），没有测。
- **三种浏览器都跑过。** 页面一侧只用了标准的 WebSocket 和 `crypto.getRandomValues`；工作站的整套回归（7ff9a5b）里 Firefox 全过，WebKit 的 `^8[01]-` 一组（`80-agent`、`81-agent-remote`）通过。

## 测试

- `tests/unit/agent-remote.test.ts`：帧与 UTF-8 长度、base64、错误跨线；大消息分段与小消息穿插、超限断开、额度；握手（凭据、版本、静默）；输出事件、取消、截止时间、权限；断线后继续、刷新后丢失、宽限期、多个 box。页面一侧用替身，不启动 box。
- 图片：`tests/unit/agent-images.test.ts`（远程与本地逐项相同、超过额度的图走 DATA、服务器按自己的上限核对页面给的图、路径限制、旧页面与旧服务器）、
  `tests/integration/agent-images.test.ts`（真内核上四种适配在内存连接与本机 WebSocket 上逐项相同；旧页面的退路）。
- `tests/integration/agent-remote.test.ts`：在 Node 里启动演示镜像，覆盖：
  - 经内存连接：exec、会话、后台进程、20 MiB 传输；三种适配在远程和本地的结果逐项相同；路径与分组的限制。
  - 经本机的真实 WebSocket（`ws` 服务器，Node 自带的 WebSocket 客户端）：exec、搜索、取消、断线后接着用、刷新后丢失、错误凭据。
  - MCP：SDK 自带的客户端在进程内列出并调用工具、读资源和提示、取消。
  - 边车（`examples/agent-remote/sidecar.ts`）：两个用户的三个 box 经同一个边车服务，Streamable HTTP 上的 MCP 请求按 `/mcp/<身份>/<box>` 各到各的 box，可以同时进行；只读的 box 只列出读和搜索的工具；没有页面时告诉模型；没带密钥回 401；令牌只能用一次，过期的、签名不对的都被拒绝；不在列表里的 Origin 回 403。
  - 断线时模型看到“结局未知”，box 丢了时看到“环境已重置”（单元测试里也有）。
  - 审计（`tests/integration/audit.test.ts`）：默认读被拒、note 可写；允许后可读、长轮询、每连接一个在等；限速。
  - 桌面（`tests/integration/agent-desktop.test.ts`）：默认不给（`BoxInfo.tools` 里没有 `display`，`offersDesktop` 为假）；页面列出后清单、截图、
    剪贴板、程序清单、输入、等待、出界的报错与本地逐字相同（图比类型与大小）；MCP 列出三个工具、截图是图。
- `tests/e2e/steps/81-agent-remote.mjs`（Chromium）：
  - 页面用 `dist/agent.js` 连到测试起的 WebSocket 服务器；服务器在 box 里执行命令、上传并读回文件、取消命令。
  - 页面停掉之后，服务器得知 box 不在了。
  - frame 模式的 box 由嵌入页面提供：连接来自嵌入页面的源，命令和文件往返照常。
