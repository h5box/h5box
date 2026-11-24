# AGENTS.md（src/agent：给外部 AI agent 的工具）

## 项目导航
- 简介：模型循环在 box 外（嵌入方的页面或后端），这里把 box 变成它的执行沙箱：shell 会话、后台进程、文件
  工具，以及 Claude、OpenAI、通用函数工具与 MCP 的适配。不调用任何模型 API，不需要凭据。
- 导出：`h5box/agent`（`index.ts`，构建为 `dist/agent.js`，页面与服务器同一个包）；`h5box/agent/mcp`（`mcp.ts`，
  只在服务器上用，不进浏览器包）。
- 核心：`Toolkit`（`toolkit.ts`）把每个结果写成给模型看的文字（截断与取其余的办法、退出码、超时、换 shell、上限的
  说明 `limitNote`、断线与重置 `connectionFailure`）；`AgentToolkit` 在本地 box 上跑，`RemoteToolkit` 跨连接跑。
- 远程：页面 `serveToolkit`（`remote/serve.ts`）发起 WebSocket，按 `allow` 执行；服务器 `ToolkitHub`（`client.ts`）用
  嵌入方的 `authenticate` 校验凭据、按 box 的 `instance` 认重连；帧与额度 `channel.ts`，传输 `transport.ts`。
- 示例：`examples/agent-remote/server.ts`（页面、WebSocket、MCP 的 Streamable HTTP 或 `--stdio`）、`sidecar.ts`
  （后端不是 Node 时的多用户 MCP 边车：一次性 JWT 鉴权页面，`/mcp/<身份>/<box>`，Bearer 密钥）。
- 环境说明：`readAgentNotes`/`withAgentNotes` = 镜像的 `/etc/h5box/agent.md` 加带 `description` 的宿主命令
  （`box.commands()`，“Commands of the host application”一节）；MCP 的资源与远程的 `notes` 给同一份。
- 检查点：`Toolkit` 的 `checkpoint`/`rollback`/`dropCheckpoint` 给嵌入方；给模型的 `checkpoint`、
  `restore_checkpoint` 默认关（`checkpoints` 选项），模型只看得到自己建的，超过 `max`（默认 10）丢最旧的。
- 审计：box 开着审计时，适配器经 `Toolkit.recordCall` 为每个工具调用记 `tool`/`tool-end`（摘要各 1 KiB、命令 id）；
  远程经 `audit.note` 写（`source: 'remote'`，每 box 50/s），`audit.read` 分组要页面放开；`kit.auditNote` 公开。
- 搜索：模型给的通配经 `files.ts` 的 `globPattern`（长度 1024、`globShape` 的形状上限），glob 与 grep 至多
  `searchTimeMs`（默认 10 秒，到点给部分结果与 `stoppedAfterMs`），`walk.ts` 每 50 ms 让出一次事件循环。
- 读图片（`docs/agent.md` 的“读图片”）：`image.ts` 按字节认 PNG、JPEG、WebP、GIF，从文件头读宽高并核对结构；
  `Files.read` 带 `image` 返回 `ImageRead`，`Toolkit.imageOutput` 写给模型的那一行，各适配按自己的 API 带上图；
  页面里用 `canvasResizer` 缩放，Node 用嵌入方的 `resize`；`images: false` 时图片照旧是 binary file。
  不是盒里文件的图走公开的 `toolImage(bytes, 选项)`，与 `fitImage` 共用同一段，报错不带针对文件的建议。
- 桌面工具（`docs/agent.md` 的“桌面工具”）：`desktop.ts` 的 `desktop_look`、`desktop_input`、`desktop_manage`，默认关
  （`desktop` 选项，`kit.offersDesktop`）；坐标是模型上一张图的像素，动作之后默认不回图；Claude 的 computer use 工具集、
  OpenAI 的 `computer_call` 映射到同一组动作；远程是 `display` 组（默认不给，给了等于给执行命令）。
  `desktop.ts` 单独打成 `dist/agent.desktop.js`，`kit.desktop()` 第一次被调时才载入（`build.mjs` 的
  `agentDesktop`）；定义、适配的映射与显示接口（`display-ops.ts`）在 `agent.js` 里。
- 写要授予的挂载（`docs/local-dir.md`）：`sh.run`、`Toolkit.bash` 的 `writable` 只由嵌入方给（工具定义与适配层都不带，
  远程通道拒绝）；会话没把命令跑起来也要 `endCommand`（授予不留在 shell 上）；没写回的在 `writeBackErrors`。
- 精简 box（`docs/lite.md`）：`AgentToolkit` 也接 `LiteBox`，会话是 `LiteShell`（`kit.openShell()` 按 `mode` 选），
  没有后台进程与检查点；给模型的说明是精简 box 自己写进 `/etc/h5box/agent.md` 的那份。
- 核心验证命令：`node --test tests/unit/agent*.test.ts`；`node --test --test-concurrency=1` 跑
  `tests/integration/agent*.test.ts`（镜像按 `demo/apps` 现打，会话的用例缺 BusyBox 即跳过；三种适配在本地与远程
  逐项比对；真实 WebSocket、MCP、边车）与 `audit.test.ts` 的工具与远程部分；浏览器
  `STEPS='80-agent|81-agent-remote|83-agent-images|98-agent-desktop' npm run test:e2e`；
  宿主侧搜索的代价 `tests/e2e/agent-bench.mjs`。

## 项目目录树
```text
src/agent/           禁：绕过公共 API 碰 box（从 src/kernel、src/lite 只取类型）
├── index.ts         h5box/agent 的导出
├── toolkit.ts       Toolkit（给模型的文字）、AgentToolkit、readAgentNotes（/etc/h5box/agent.md）
├── shell.ts         跨调用的 shell 会话：交互式 bash/ash 按文件 source，标记收尾（marker.ts）
├── jobs.ts          后台进程：输出留头尾，直到读走
├── files.ts         按行读、写、精确替换、插入、列目录、stat、glob、grep；通配的读法与上限（globPattern）
├── walk.ts          宿主侧走树：守 .gitignore，每 50 ms 让出一次事件循环
│                    禁：grep、glob 加内核服务或调 box 里的命令（内核只有一个线程，长调用会卡住所有进程）
├── image.ts         图片：认图、文件头与结构、GIF 第一帧、按上限缩放（页面里用画布）
├── desktop.ts       桌面工具：看（窗口、截图、等待、剪贴板、程序）、一串键鼠动作、窗口操作与起程序（→ agent.desktop.js）
│                    禁：被别的模块静态导入值（只经 Toolkit.desktop() 动态载入；导入类型可以）
├── display-ops.ts   工具用的显示接口 DisplayOps、boxDisplay（box.display）、等窗口
├── patch.ts         V4A 补丁（OpenAI 的 apply_patch）
├── text.ts          纯文本工具：引号、行号、替换、裁剪；ToolError
├── claude.ts、openai.ts、generic.ts   三种适配
├── mcp.ts           MCP 服务器（官方 SDK v2）：7 个通用工具（开着桌面多 3 个）、环境说明的资源与提示
│                    禁：MCP SDK 出这里与 examples/（它是开发依赖）
└── remote/          protocol（版本、帧、错误、关闭码）、channel、serve（页面）、client（服务器）、transport
```

## 项目架构图
```mermaid
flowchart TB
  loop["模型循环（嵌入方的页面或后端）"] --> ad["适配：claude / openai / generic / mcp"]
  ad --> tk["Toolkit：给模型的文字"]
  tk --> local["AgentToolkit：ShellSession、Jobs、Files"]
  tk --> remote["RemoteToolkit（client.ts，服务器上）"]
  remote -- "协议版本 1：JSON 文本帧 + PART / DATA 二进制帧" --> serve["serveToolkit（serve.ts，页面里）"]
  serve --> local
  local -- "公共 API：exec、run + openStdin、readDirectory、readFile、kill" --> box["box（h5box）"]
  tk -. "tool / tool-end：box.audit.note，远程经 audit.note" .-> box
```

## 项目文档
- `docs/agent.md`：公共 API 的补充、会话与文件工具的实现、各适配的用法、宿主侧 grep/glob 的测量、已知限制。
- `docs/agent-remote.md`：部署、两端用法、断线与刷新语义、MCP、后端不是 Node 时、协议表与抓包、安全边界、限制。

## 项目约束
- 给模型的文字只写在 `Toolkit` 里：适配层不另写，本地与远程的结果逐字相同（集成测试逐项比对）。
- grep、glob 在宿主侧一次一个调用地走树。
- 断线、box 重置时照实告诉模型（结局未知、环境已重置）并建议先核对，不静默重发。
- 协议版本 1 之内只加可选字段，改协议两端一起改（版本号在 `remote/protocol.ts`）；服务器一侧的 `limits` 只能收紧
  （页面取逐项较小者），不合规的值回 `invalid`。
- 改 shell 会话的协议（标记、中断、换 shell）先在真实 bash 与 ash 上核对。
- “这条命令起的进程”只按它的组认（`box.startCommand` 的 id，`usage()` 的 `group`），不按进程树或 pid 差集：中止结束整组、
  超时只在 shell 不回来时；结束了组里的进程后让 shell 读一次 `jobs` 再读标记，它们的输出与作业记录不进下一条命令。
- 会话的输出只按标记归属，不加按时间的等待：先到的标记结束命令；停止一条命令时，从它的标记到 `settle()` 的标记之间到的都归它
  （`ShellSession.stopping`；ash 被 SIGCHLD 打断读时往 stdout 写的换行就在这里）。
- 路径限制（`allow.read`、`allow.write`）只约束文件工具：开着 exec、shell、jobs、display 时不构成边界，文档里照实写。
- 桌面的输入一律带 `source: 'agent'` 与模型上一张图的 `output`；被用户让掉（EBUSY、ECANCELED、ESTALE）照实告诉模型，
  不自己重试；盒里来的字（窗口标题、app id、程序名）加引号再给模型。起程序也带来源：`launch` 带 `source: 'agent'`，`run` 的作业以
  `jobs.start(…, { source: 'agent' })` 起，在页面一侧拿到进程号时就调 `box.display.started()`（远程也在页面一侧，不隔一个来回）。
- 凭据只交给嵌入方的 `authenticate`，随即从消息里删掉，不保存、不写日志；页面只连嵌入方写定的地址。
- 工具调用的审计只在 `recordCall` 记，每个适配入口包一次、不叠加；写审计失败不影响调用，没开审计时不碰 box。
- box 做不到的工具不交给模型：适配层看 `kit.offersCheckpoints`（Claude 用 `claudeTools({ checkpoints: kit })`）；远程页面对
  精简 box 去掉 jobs、snapshot、audit 三组，`BoxInfo.mode` 告诉服务器一侧。
- 模型给的通配先过 `files.ts` 的 `globPattern`（ripgrep 读法、长度与形状上限）再交给 picomatch，远程的访问检查也走它；
  嵌入方给的模式（审计）原样使用。
- 图片的类型与宽高只从字节读：缩出来的、嵌入方 `resize` 给的、远程页面传来的都再读一遍；解码前先过 `MAX_PIXELS`。
- 远程的图片字节只走 DATA 帧；对端没有 `BoxInfo.images` 时服务器一侧不要图，并告诉模型原因。
- 长时间的搜索让出事件循环用新的宏任务（`setImmediate` / MessageChannel），不用 `setTimeout(0)`：隐藏页面的定时器
  被限到每秒一次。

## 项目记忆
- 11-17 21:16 主会话的决定：`dist/agent.js` 页面与服务器同一个包（74 → 108 KiB），暂不拆，发布 npm 时再看。
- 11-18 16:45 用户决定：grep 的正则保护先不加（不引 re2js，也不做 Worker 加超时），已知限制照实写；量到的风险：
  `(a+)+$` 配 28 个字符约 10 秒，`\s+$` 这类在 10 万字符的行上 4–5 秒。
- 11-20 20:47 读图默认开：Claude、OpenAI Responses、MCP 的适配自己带图；通用函数工具（`runTool`）的调用方要把结果的
  `images` 交给模型（`toolImagesMessage`），不接的设 `images: false`，否则模型被告知“已附上”却看不到图。
