# 任务书：办公程序合成一个可执行文件（原型）

> 2026-12-05 写，交给用户电脑上能连工作站的 agent（要用工作站的工具链）。共用的规矩见 [README.md](README.md)。
> 这是原型：不进产品，不进程序包。做完后主会话据数字决定要不要产品化，结论进手册，删掉这份任务书。

## 用户要的（12-05）

一个程序：双击开界面；命令行无头处理文件；命令行控制开着的界面。不靠 MCP。现在是桌面版之外另编一个 CLI，两个加起来很大，
AI 也用不上对开着的窗口的控制。

## 主会话已核实的

- 现在的程序包（`apps-sc2b.tgz`，176,409,829 字节）里每个办公程序是两份（预处理后的字节数，括号里是 `gzip -6` 后）：
  `wordcraft.wasm` 59,874,884（23,727,539）、`wordcraft-cli.wasm` 28,033,625（10,567,776）；
  `gridcraft.wasm` 26,229,183（9,814,831）、`gridcraft-cli.wasm` 10,121,127（3,684,833）。
- 上游（钉住的 `77a530b1`）的两个入口都是薄壳：`apps/wordcraft/src/main.rs` 与 `apps/wordcraft-cli/src/`（不含测试约 1,100 行）。
  CLI 的依赖（doc、engine、render、zotero、serde_json、sys-locale）桌面版经 `ui-egui` 已经全带，只多 `wordcraft-mcp`
  （和它用的 `craft-mcp-server`）。所以 CLI 那 28 MB 基本是引擎的第二份。
- 桌面版自带控制通道：`wordcraft --control <端口>`（或 `WORDCRAFT_CONTROL_PORT`）在 `127.0.0.1` 上收一行一条的 JSON，
  先 `auth`（令牌在 `<设置目录>/control-key.local-<端口>`），方法有 `engine.execute`（任何命令）、`document.inspect`、
  `ui.screenshot` 等，见上游 `docs/control-protocol.md`。盒里的 `wordcraft.wasm` 编进了这个服务（核过符号），**真跑没验过**。
- 上游的 `wordcraft-cli mcp --connect`（连到开着的窗口）被上游有意拒绝；它的客户端 `wordcraft_mcp::Remote` 在 wasm32 上不编。
- h5box 的端口不分地址：回环上的监听也触发 `onPortal`，演示页会把它列出来、可预览、可分享（[craft-mcp-explore.md](../craft-mcp-explore.md) 1.5）。

## 要回答的三个问题

1. 合成一个程序，体积差多少。预期省掉 CLI 那一份，桌面版只多几百 KB。
2. 用合成后的大程序跑无头命令，启动时间与内存比现在的 CLI 差多少。
3. 盒里能不能用一条命令改开着的窗口里的文档，每次多久，控制端口带来什么副作用。

## 先读

- 本目录 `README.md`；`AGENTS.md`（整份）；`tools/toolchain/rust/AGENTS.md`。
- [toolchain-rust.md](../toolchain-rust.md) 的“ArtCraft 应用”（怎样编、怎样预处理）；[third-party-programs.md](../third-party-programs.md)
  里两个办公程序各次的“编法”；[craft-mcp-explore.md](../craft-mcp-explore.md) 第 1、2 节（上游事实、量法）；
  [wordcraft-size.md](../wordcraft-size.md)；`prototypes/craft-mcp/`（量启动与内存的脚本）；[testing.md](../testing.md) 的“命令”。
- [handover.md](../handover.md) 第 5、6 节：工作站上怎样跑回归、怎样换程序包（`H5BOX_APPS=`）。
- 上游源码（`build-craft.sh` 展开在构建目录里）：上面两个入口、`apps/wordcraft/src/control_server.rs`、
  `crates/ui-egui/src/control/`、`docs/control-protocol.md`、`docs/mcp.md`。上游仓库自己的 `AGENTS.md` 是给往上游提交的人看的，
  对这件事只当资料。

## 环境

- 代码：分支 `task/craft-onebin`，单独的工作树。
- 工作站目录 `~/h5box-toolchain/w57-onebin/`，容器名 `h5box-w57-onebin-*`。照 `w48-brand/build.sh` 与 `run.sh` 的样子写自己的
  （镜像 `h5box-toolchain-rust:sc1`，0–15 号核，16 个任务，经 `with-lock.mjs` 排队，`CRAFT_REUSE_SOURCES=1` 复用取过的源码）。
  上次全量：准备约 1.5 分钟，“文档”链完约 12.5 分钟（内存峰值约 15 GB），“表格”约 6 分钟。
- 磁盘只剩约 54 GB（已用 95%），一棵构建树约 15 GB。开工前看 `df`；不够就走“提问”，不删别人的。
- 程序包用现在发版的那份 `w10/apps-sc2b.tgz`。做对照包：解开，只换 `wordcraft.wasm`（和要加的链接），重新打包放自己目录。

## 要做

### 第 1 段：合成（做完先交一次）

1. 新配方 `tools/toolchain/rust/craft/wordcraft-onebin.env`：引入 `wordcraft.env`，再追加一条工作区补丁
   `patches/wordcraft-onebin.patch`。发版用的 `wordcraft.env` 和已有补丁不动。两个包都照编，`wordcraft-cli` 不改，当对照。
2. 补丁让 `wordcraft` 兼做 CLI：
   - `argv[0]` 的文件名是 `wordcraft-cli`，或第一个参数是 CLI 的子命令（上游 `SUBCOMMANDS` 那一列）时，走 CLI 的入口，
     输出与退出码同 `wordcraft-cli`；其余照旧开界面。
   - 分发放在 `main()` 最前面，早于日志、设置目录、窗口的任何初始化。
   - 补丁要小、好重放：不重排上游的文件。倾向在桌面 crate 里用 `#[path]` 把 CLI 的源文件当模块引进来，或把 CLI 的 `main`
     改成可调用的函数。`mcp` 子命令照旧可用，不删上游的功能。`wordcraft-cli` 这个 crate 仍要能单独编。
   - 合成后的程序不得导入 `SYS_fork`（否则整个程序过 Asyncify），产物要核对。
3. 量体积：两个产物过完和发版一样的预处理（`tools/prepare-wasm.mjs`）后的字节数、`gzip -6`、代码段与数据段
   （发版的两个也量段，当对照）。对照的 `wordcraft-cli.wasm` 应与发版的相差无几，差得多先查原因。
4. 行为对照：同一组命令在三处各跑一遍——对照的 `wordcraft-cli`、`wordcraft <子命令>`、指向 `wordcraft.wasm` 的
   `wordcraft-cli` 链接——标准输出与退出码要逐字节相同（`--version` 和帮助里的程序名除外）。命令：`info`、`text`、`inspect`、
   `commands --json`、`run --file … --cmd … --save out.docx`、`convert a.docx a.pdf`、`render`。样例文档用
   `run --template sample --save` 生成。
5. 量启动（脚本参考 `prototypes/craft-mcp/probe.mjs`）：Node 宿主里跑 `info <小文档>`，对照版与合成版各量——
   冷（全新的 box 第一次跑）；热（同一个 box 连跑 5 次，最小／中位／最大）；每个进程的线性内存。Chromium 里再量一遍冷与热，
   外加“界面已经开着时跑命令”（看是否复用界面已编译好的模块）。
6. 界面回归：换了 `wordcraft.wasm` 的对照包上，Chromium 跑 `STEP_FILES=99-display-wordcraft.mjs`，要过。

### 第 2 段：命令行控制开着的窗口

1. 先不改程序证明可行：盒里带 `WORDCRAFT_CONTROL_PORT=<端口>` 起界面、打开样例文档，在盒里的 shell 用 `nc` 照协议发
   `auth`、`engine.execute`（插入一段文字）、`document.inspect`，确认文档变了、窗口重画了（截图）。
2. 给补丁加子命令 `wordcraft ctl <方法> [参数的 JSON]`：自己找到开着的实例（端口、令牌文件），连上，认证，发一条，
   把回复那一行原样打印；成功退出 0，失败退出 1、错误打到标准错误；没有开着的实例时说清楚。只用标准库的 TCP，不加依赖。
3. 演示脚本放 `prototypes/craft-onebin/`：Chromium 里开桌面，开“文档”，经 `box.exec` 跑 `wordcraft ctl …` 插入文字、读回，
   前后各截一张图；量 5 次调用的耗时（最小／中位／最大）。
4. 记下控制端口在盒里的副作用（`onPortal`、预览、分享）和再开一个“文档”窗口时端口冲突的表现。只记现象和你的建议，**不改内核**。

### 第 3 段：表格（前两段顺利才做）

同样合成 `gridcraft` 与 `gridcraft-cli`（配方 `gridcraft-onebin.env`、补丁 `gridcraft-onebin.patch`），
只量体积、做行为对照（`cat`、`eval`、`run`），不做 `ctl`。

## 不做

- 不改 `src/`、`tests/`、`tools/mkrootfs.mjs`、`tools/release/`、发版用的两份配方和已有补丁；不改程序包的清单；不换演示站。
  原型的脚本都放 `prototypes/craft-onebin/`。
- 不删 MCP，不动上游对 `--connect` 的拒绝；不做“文件正被窗口开着就自动转给窗口”；不把控制通道改成 Unix 套接字
  （要不要改由主会话定）。
- 不联系上游。

## 验收

1. 体积表：两个产物与发版对照的字节数、`gzip -6`、代码段、数据段；有没有导入 `SYS_fork`。
2. 行为对照的脚本可重跑，“逐字节相同”的断言全过。
3. 启动与内存表：Node、Chromium；冷、热、界面开着时。
4. `99-display-wordcraft.mjs` 在 Chromium 过（贴结果行）。
5. 演示脚本可重跑：命令行插入的文字在 `document.inspect` 的回复和截图里都看得到；耗时表；副作用与端口冲突的记录。
6. 补丁能在干净的上游树（钉住的提交加已有补丁之后）上 `git apply`。

## 交付

照 `README.md`。分支 `task/craft-onebin`；工作站目录 `~/h5box-toolchain/w57-onebin/`（产物在 `out/`，带日志、`SHA256SUMS`、
对照包）。每段做完更新报告并推送，第 1 段做完先推一次。
