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
- 精简 box（`docs/lite.md`）：`AgentToolkit` 也接 `LiteBox`，会话是 `LiteShell`（`kit.openShell()` 按 `mode` 选），
  没有后台进程与检查点；给模型的说明是精简 box 自己写进 `/etc/h5box/agent.md` 的那份。
- 验证：`tests/unit/agent*.test.ts`；`tests/integration/agent*.test.ts`（演示镜像；三种适配在本地与远程逐项比对；
  真实 WebSocket、MCP、边车）与 `audit.test.ts` 的工具与远程部分；浏览器步骤 `80-agent`、`81-agent-remote`；
  宿主侧搜索的代价 `tests/e2e/agent-bench.mjs`。

## 项目目录树
```text
src/agent/
├── index.ts         h5box/agent 的导出
├── toolkit.ts       Toolkit（给模型的文字）、AgentToolkit、readAgentNotes（/etc/h5box/agent.md）
├── shell.ts         跨调用的 shell 会话：交互式 bash/ash 按文件 source，标记收尾（marker.ts）
├── jobs.ts          后台进程：输出留头尾，直到读走
├── files.ts         按行读、写、精确替换、插入、列目录、stat、glob、grep；通配的读法与上限（globPattern）
├── walk.ts          宿主侧走树：守 .gitignore，每 50 ms 让出一次事件循环
├── patch.ts         V4A 补丁（OpenAI 的 apply_patch）
├── text.ts          纯文本工具：引号、行号、替换、裁剪；ToolError
├── claude.ts、openai.ts、generic.ts   三种适配
├── mcp.ts           MCP 服务器（官方 SDK v2）：7 个通用工具、环境说明的资源与提示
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
- grep、glob 在宿主侧一次一个调用地走树，不加内核服务、不调 box 里的命令（内核只有一个线程，长调用会卡住所有进程）。
- 断线、box 重置时照实告诉模型（结局未知、环境已重置）并建议先核对，不静默重发。
- 协议版本 1 之内只加可选字段，改协议两端一起改（版本号在 `remote/protocol.ts`）；服务器一侧的 `limits` 只能收紧
  （页面取逐项较小者），不合规的值回 `invalid`。
- 改 shell 会话的协议（标记、中断、换 shell）先在真实 bash 与 ash 上核对。
- “这条命令起的进程”只按它的组认（`box.startCommand` 的 id，`usage()` 的 `group`），不按进程树或 pid 差集：中止结束整组、
  超时只在 shell 不回来时；结束了组里的进程后让 shell 读一次 `jobs` 再读标记，它们的输出与作业记录不进下一条命令。
- 路径限制（`allow.read`、`allow.write`）只约束文件工具：开着 exec、shell、jobs 时不构成边界，文档里照实写。
- 凭据只交给嵌入方的 `authenticate`，随即从消息里删掉，不保存、不写日志；页面只连嵌入方写定的地址。
- 工具调用的审计只在 `recordCall` 记，每个适配入口包一次、不叠加；写审计失败不影响调用，没开审计时不碰 box。
- 远程一端只能列出、回滚、放掉它经远程建的检查点（`serve.ts` 按被服务的 box 记）；页面建的对它等同不存在。
- box 做不到的工具不交给模型：适配层看 `kit.offersCheckpoints`（Claude 用 `claudeTools({ checkpoints: kit })`）；远程页面对
  精简 box 去掉 jobs、snapshot、audit 三组，`BoxInfo.mode` 告诉服务器一侧。
- 只依赖公共 API；MCP SDK 只用在 `mcp.ts` 与 `examples/`（开发依赖，不进浏览器产物）。
- 模型给的通配先过 `files.ts` 的 `globPattern`（ripgrep 读法、长度与形状上限）再交给 picomatch，远程的访问检查也走它；
  嵌入方给的模式（审计）原样使用。
- 长时间的搜索让出事件循环用新的宏任务（`setImmediate` / MessageChannel），不用 `setTimeout(0)`：隐藏页面的定时器
  被限到每秒一次。

## 项目记忆
- 11-17 21:16 主会话的决定：`dist/agent.js` 页面与服务器同一个包（74 → 108 KiB），暂不拆，发布 npm 时再看。
- 11-18 16:45 用户决定：grep 的正则保护先不加（不引 re2js，也不做 Worker 加超时），已知限制照实写；量到的风险：
  `(a+)+$` 配 28 个字符约 10 秒，`\s+$` 这类在 10 万字符的行上 4–5 秒。
- 11-18 踩坑：WebKit 里通配匹配比 Node、Chromium、Firefox 慢 4–5 倍（上限以内热约 32 ms、冷 45–47 ms）。
- 11-19 06:30 行为变化（第 15 件）：中止 shell 命令结束它起的全部进程（含后台与脱离的），shell 保留；超时照旧留后台任务。
  踩坑：box 里 fork 到 exec 之间的进程会漏掉 ^C（还是 shell 的处理函数），中止时对组每 50 ms 补发。
- 11-18 行为变化（随精简 box）：页面不放开 snapshot 组时，`RemoteToolkit` 不再把检查点工具列给模型（以前列出、调用时报错）。
