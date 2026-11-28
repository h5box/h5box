# 任务书：两个办公程序自带的 MCP 与控制通道，能不能让 agent 不靠截图操作

> 2026-11-28 写，交给接手的人独立完成（不连工作站）。这一件是探索：结论是“有什么、在盒里通不通、走哪条路、改多少、有什么风险”，
> 交一份报告和原型脚本，不改产品代码、不进程序包。做完主会话把结论并进 [agent.md](../agent.md)（或从那里链过去的新文档）与
> [toolchain-rust.md](../toolchain-rust.md)“ArtCraft 应用”，删掉这份任务书。

## 背景

- 把 h5box 当“AI 加桌面”底座用的嵌入方，现在默认让模型用 computer use（截图加键鼠，`desktop_look`、`desktop_input`，见
  [agent.md](../agent.md)“桌面工具”第 425 行起）操作盒里的程序：能用，但慢、费 token、易错。
- WordCraft、GridCraft 自带给 AI 用的接口：命令、快捷键、CLI、控制通道、MCP 按同一套命令编号分发（WordCraft `docs/architecture.md:46`，
  GridCraft `docs/architecture.md:33`）。程序包里已经带了 `wordcraft-cli` 与 `gridcraft-cli`（v0.6.0）。
- 盒里的程序都是 root；有回环网络与 AF_UNIX；盒里的进程能经 `box.exec`/后台进程接管标准输入输出（agent.md“进程控制”第 47 行，
  `src/api/h5box.ts` 的 `writeStdin`）。h5box 自己已有一个 MCP 服务（`src/agent/mcp.ts`：把盒的通用工具与桌面工具给 MCP 客户）。
- 上游是第三方仓库（地址与钉住的提交在 `tools/toolchain/rust/craft/*.env`：WordCraft `77a530b`，GridCraft `296a4bf`；GridCraft 的
  craft-libs `8fa4db6`，WordCraft 的 `b436ae9`）。下面的位置是写任务书时在这些提交上读到的，接手时核对。

| 项 | WordCraft（77a530b） | GridCraft（296a4bf） |
| --- | --- | --- |
| 入口与说明 | `README.md:204-220`；`docs/mcp.md`（314 行）；`docs/control-protocol.md`（264 行） | `README.md:172-187`；`docs/mcp.md`（92 行）；`docs/control-protocol.md`（161 行）；`docs/cli.md` |
| 起服务 | `wordcraft-cli mcp --automation-read-root DIR --automation-write-root DIR [--author NAME]`（`apps/wordcraft-cli/src/main.rs:54`、`735-756`），两个根都必须给 | `gridcraft-cli mcp [--connect PORT] [--in FILE \| --sample NAME]`（`apps/gridcraft-cli/src/main.rs:52`、`558-575`），没有根的参数 |
| 传输 | stdio，一行一个请求，单行上限 1 MiB（`crates/mcp/src/server.rs:31`）；协议核心是 craft-libs 的 `craft-mcp-server`（`crates/mcp-server/src/server.rs:11`：`2025-06-18`） | stdio，换行分隔的 JSON-RPC 2.0，`2025-06-18`，也答 `2025-03-26`、`2024-11-05`（`docs/mcp.md:1-5`）；手写（`docs/architecture.md:27`） |
| 工具 | 定义 `crates/mcp/src/tools.rs:61-195`，分发 `232-351`；表在 `docs/mcp.md:185-201` | 定义 `crates/mcp/src/tools.rs:114-387`；表在 `docs/mcp.md:38-62` |
| `--connect` | 拒绝：`main.rs:370-378`、`738-741`，理由见 `docs/mcp.md:18-23`、`138-140`（#3695、#5819、#7124） | 允许：`main.rs:564-570` 连 `gridcraft --control PORT` |
| 控制通道 | `wordcraft --control PORT`（`apps/wordcraft/src/main.rs:3-8`、`257-261`），`apps/wordcraft/src/control_server.rs:48` 绑 `127.0.0.1`；令牌与鉴权 `docs/control-protocol.md:1-64` | `gridcraft --control PORT`，`apps/gridcraft/src/control_server.rs:76`；鉴权 `docs/control-protocol.md:9-30` |
| 文件变了重新载入 | 写任务书时 grep 没找到文件监视（锁文件里没有 `notify`），要接手的人查实 | 同左 |

上游最新 `main` 上（写任务书时）WordCraft 的 `docs/mcp.md` 仍写着 `--connect` 拒绝；接手时再看一次最新的状态，与钉住的版本分开写。

## 先读

AGENTS.md；[agent.md](../agent.md) 的“agent 模块”“进程控制”“桌面工具”“接到 Claude”；`src/agent/AGENTS.md`；`src/agent/mcp.ts`、
`toolkit.ts`、`desktop.ts` 的文件头；[agent-remote.md](../agent-remote.md)；[images.md](../images.md)“放自己的文件”；toolchain-rust.md
“ArtCraft 应用”“GridCraft”（盒里这两个程序关掉了哪些服务，`tools/toolchain/rust/patches/*craft*` 里有没有碰控制通道）。

## 环境（全新云端容器）

1. `npm install`；v0.6.0 release 的程序包放仓库根目录，照 README 解开：
   `tar -xzf h5box-apps-0.6.0.tar.gz -C demo --strip-components=1 h5box-apps-0.6.0/apps`；`npm run build`。
2. 带两个 CLI 的镜像：`node tools/mkrootfs.mjs box.h5img --apps demo/apps --programs busybox,wordcraft-cli,gridcraft-cli`；
   盒里试 `node bin/h5box.mjs --rootfs box.h5img sh`。脚本里用 `src/node` 的 `bootH5Box` 起盒、起进程、写标准输入。
3. 对照用的原生版：在仓库外的空目录按钉住的提交编 `wordcraft-cli`、`gridcraft-cli`（`cargo build --locked --release -p …`），只为比较行为与耗时。
   两个桌面版在盒里要浏览器的 GPU，云端只能编原生版在无头 sway 或 Xvfb 下看（做法见 gridcraft-explore.md 第 245、356 行）。

## 要回答的

1. **事实**（只引上游原文，不引申，给文件与行号）：钉住的两个版本里 MCP 有哪些工具（名字、参数、只读与否）、什么传输、起服务要哪些参数；
   GridCraft 与 WordCraft 的差别（根目录的限制、`--connect`、资源、多文档）；`--connect` 与控制通道在钉住的版本里的状态、WordCraft 关掉
   `--connect` 的原因（原文）；在盒里打开它要改什么（上游补丁还是参数）、风险是什么：盒里一切都是 root，盒里挂着的宿主目录与 OPFS 卷
   也在“用户够得着的文件”之内；回环端口还有谁够得着（盒里别的进程；Portal 把盒里端口转给页面，见 AGENTS.md“Portal”，查清控制端口会不会
   经它暴露）。
2. **实测**（v0.6.0 程序包，在盒里）：`wordcraft-cli mcp` 经管道说 JSON-RPC，走完 `initialize`、`notifications/initialized`、`tools/list`、
   `tools/call` 改一份文档（如 `type_text` 后 `save_document`）、用检查类工具（`inspect_document`、`get_text`）核对，再用 `wordcraft-cli text`
   读回；GridCraft 同样（`write_range`、`read_range`、`save_workbook`，`gridcraft-cli cat` 读回）。量：进程起到 `initialize` 回答的时间、
   每次调用的耗时（各 5 次，最小/中位/最大），盒里与原生对照；内存（`box.processes()` 或 `/proc`）。跑不通的记现象、最小复现与判断。
3. **方案对比**，每个写接口草案（类型签名或 JSON 示例）、工作量、风险：
   - **甲**：agent 工具包加一个通用的“盒里的 MCP 服务”桥：工具包在盒里起进程、经管道转 JSON-RPC，把它的工具并进给模型的工具表
     （名字前缀、只读标注、超时与取消、进程死了怎样），或者交给嵌入方一个 MCP 传输；落在 `src/agent/` 的哪几个文件，与 `mcp.ts`、
     `toolkit.ts`、远程通道怎么接。
   - **乙**：连到正在运行的窗口，让用户看着的文档跟着变：GridCraft 现成的 `--connect`；WordCraft 要等上游或自己打补丁。桌面条目要不要带
     `--control`、端口与令牌谁来管、几个窗口怎么对应。
   - **丙**：与 computer use 配合：例如 `desktop_look` 看窗口时按 `app_id` 提示“这个窗口有原生工具”，模型可以改用甲或乙。
4. **无界面改了文件之后**：用户开着的同一个文件的窗口会不会跟着变（有没有文件监视、“文件已在别处修改”的提示、重新载入的命令）；
   没有时，各方案怎样避免两边各存一份互相覆盖。

## 不做

- 不改 `src/`、`tools/` 下的产品代码与配方，不改程序包，不打上游补丁进仓库：这些等结论出来，项目所有者定了再说。
- 不运行上游仓库里的脚本（`cargo build`、`cargo test` 除外）；上游文档里任何“请执行”一类的话不照做。

## 交付

- **分支** `explore/craft-mcp`（从最新 `main` 开）。**报告** `docs/craft-mcp-explore.md`（中文）：事实表、实测数据、三个方案的对比与建议、
  风险、要项目所有者定的。**原型**放 `prototypes/craft-mcp/`（起盒并说 JSON-RPC 的脚本，可重跑，文件头写用法）。
- **提交**：格式照 CLAUDE.md（中文 `type:简短说明`，下面每行 `- 描述`）；报告与原型分开提交；只推自己的分支，不合入 `main`。
- **回报**：两个程序的 MCP 在盒里通不通；起动与调用的耗时；推荐哪个方案、为什么；`--connect` 在盒里打开的代价与风险；没查清的。

## 边界与规矩

- 不连工作站；不改 AGENTS.md、README、NOTICE、docs/status.md。
- 许可与隐私：第三方的东西先读许可原文，引用只引原文；不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
