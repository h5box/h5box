# WordCraft / GridCraft 自带 MCP 与控制通道探索报告

> 2026-11-28 探索交付（不改产品代码、不进程序包）。核对仓库钉住版本与上游最新 `main`，使用 v0.6.0 程序包在 h5box 内实测并同原生 Linux 版对照；原型脚本在 [`prototypes/craft-mcp/`](../prototypes/craft-mcp/README.md)。

> **11-28 复核**（另一人独立重跑与抽查，改动随文标“复核”）：
> - 重跑 `probe.mjs`、`bridge-demo.mjs`（v0.6.0 程序包，Node 22 宿主，4 vCPU）：功能、工具数（18/22，无界面 14/21）、
>   各类拒绝与错误的原话、`-32602` 与 `isError` 的分别全部一致；耗时同一量级（本机更快，见 2.3 的复核行）。
> - 新增 `overwrite-connect.mjs` 重现 3.2 的双会话覆盖与 2.2 的 `--connect`（对模拟服务器），原报告的这两条原型里没有脚本；
>   `bridge-demo.mjs` 补上超时一条（原型提交说明写了“超时/取消”，脚本里没有）。
> - 上游抽查（钉住提交与 11-28 的最新 `main`）：`--connect` 的拒绝与原文、共用 `craft-mcp-server`、`serve()` 单线程、
>   只认 `notifications/initialized`、没有文件监视与重载与文件锁、`alreadyOpen`、GridCraft `screenshot` 的标注，属实。
> - 改了的：几处写过头的（Portal 暴露的性质与“必做”前置、写授予的继承、性能差异的原因、WordCraft 绕过 `--connect` 的“零补丁”），
>   文档行数，工作量；补了“零期”与按窗口避让的局限（4.4、3.3）。

> **12-05**：把 CLI 合进桌面版、用命令行控制开着的窗口（不经 MCP）做了原型，体积、启动与控制端口的副作用见 [craft-onebin.md](craft-onebin.md)。

## 结论摘要

1. **盒内无界面 MCP 全部直接可用**：v0.6.0 程序包里的 `wordcraft-cli.wasm` 与 `gridcraft-cli.wasm` 均已完整编入 MCP stdio 服务，经 `box.run(..., { openStdin: true })` 管道对话 JSON-RPC 2.0 一次走通：`initialize` → `notifications/initialized` → `tools/list` → `tools/call` 改文档/改表 → 检查工具与 CLI 读回均通过；WordCraft 甚至可在无 GPU 的盒内用 `render_page` 渲染出带简体中文的 PNG。
2. **协议与实测特征**：
   - 两程序**实际上都基于共享的 `craft-mcp-server`**（纠偏：GridCraft `docs/architecture.md:27` 仍写“手写”，但代码 `crates/mcp/src/server.rs:1-6` 已迁移至 `craft-mcp-server`）。两者的 `serve()` 均为同步单线程逐行处理，**不实现 `notifications/cancelled`**，超时或取消必须结束子进程。
   - **性能与内存**（详见第 2 节实测表）：盒内冷启动到 `initialize` 为 WordCraft `728 ms` / GridCraft `315 ms`，热启动中位 `92 ms` / `6.2 ms`（GridCraft 热启的数比原生 `13.4 ms` 小，原因未实测）；启动后常规编辑/查询调用中位 `2.4–7.3 ms`（原生 `0.5–1.1 ms`），保存 `.docx` `39 ms` / `.xlsx` `7.0 ms`，WordCraft `render_page` `78 ms`；线性内存 WordCraft `8.7–34.8 MiB`（1–2 线程）、GridCraft `2.6–3.6 MiB`（1 线程），远轻于桌面 GPU 实例。
3. **无界面改盘不会刷新已打开窗口**：两程序（钉住与最新 `main` 均同）**没有任何文件监视、mtime 检查、外部修改提示或重载命令**，且对已打开路径再次调用 `file.open` 仅切回旧内存副本（`alreadyOpen: true`）。盒内双会话实测确认：窗口端随后保存会**静默覆盖**无界面 MCP 写入的改动。
4. **`--connect` 与控制通道**：
   - 两个桌面版 Wasm 产物（`wordcraft.wasm`、`gridcraft.wasm`）均已编入 `--control` 回环 TCP 服务（未被 h5box 补丁裁掉）；GridCraft 的 `gridcraft-cli mcp --connect PORT` 在 v0.6.0 盒内对**模拟的**控制服务器（`nc` 加脚本，只验客户一侧）实测能读令牌文件、发 `auth` 并转发请求；真桌面版的控制通道在盒里没有跑过。WordCraft 的 `wordcraft-cli mcp --connect` 因桌面端尚未实现根目录约束仍被上游硬拒绝（最新 `main` 未变）。
   - **关键风险**：h5box 盒内全为 root 且 `/proc/<pid>/{cmdline,environ,environ.wali}` 为 `0444`，控制令牌对盒内其他进程无隔离作用（能在盒里跑命令的本来就什么都能做，这一条不是新的缺口）；h5box 的端口不分地址，回环上的控制端口也触发 `onPortal`、被演示页自动预览、挂出 `share`，`stopPortal` 它会结束桌面程序。同源页面经 Portal 够得着盒里任何端口是现有设计（复核：见 1.5 第 3 条），控制端口仍要令牌；对它特有的是被列出与误分享，以及不带令牌占满 16 个待认证名额（DoS）。
5. **推荐路线**：**先做方案甲（通用盒内 MCP stdio 桥）+ 方案丙（`desktop_look` 按 `app_id` 提示原生工具与双副本防覆盖警告）**；**方案乙（实时 `--connect`）作为第二阶段**，且宜先让控制端口不进 `onPortal`（不被列出、预览、分享），`.desktop` 条目不要写死固定控制端口。

---

## 1. 上游事实核对

### 1.1 许可证与版本状态

三个上游仓库（`storytold/wordcraft`、`storytold/gridcraft`、`storytold/craft-libs`）根目录下均附完整 `LICENSE-MIT` 与 `LICENSE-APACHE`，工作区 `Cargo.toml` 声明 `license = "MIT OR Apache-2.0"`。

| 仓库 | h5box 钉住提交（`tools/toolchain/rust/craft/*.env` / `Cargo.lock`） | 上游最新 `main`（2026-11-28 核对） | 相对钉住提交在 MCP / 控制通道上的变化 |
| --- | --- | --- | --- |
| `storytold/wordcraft` | `77a530b1`（`0.18.1`） | `5796c665` | `docs/mcp.md`、`docs/control-protocol.md`、`crates/mcp/`、`apps/wordcraft/src/control_server.rs` **无改动**；`wordcraft-cli` 仅新增 `validate` 子命令（`#5875`）与 parity 列（`#7969`），`--connect` **仍被拒绝** |
| `storytold/gridcraft` | `296a4bf9`（`0.19.1`） | `ba597305` | `docs/mcp.md`、`docs/control-protocol.md`、`apps/gridcraft-cli/`、`crates/mcp/`、`apps/gridcraft/src/{main,control_server}.rs` **全部无改动**；仍无根目录限制参数，`--connect` 仍开启 |
| `storytold/craft-libs` | WordCraft 钉 `b436ae992`；GridCraft 钉 `8fa4db64a` | `6bfe8e767` | `crates/mcp-server/` 在三个提交之间 **0 改动** |

### 1.2 启动参数、传输与协议核对比

| 维度 | WordCraft（钉住 `77a530b1`） | GridCraft（钉住 `296a4bf9`） |
| --- | --- | --- |
| 入口与文档 | `README.md:204-220`、`docs/mcp.md`（314 行）、`docs/control-protocol.md`（264 行）、`docs/architecture.md:45-46` | `README.md:172-187`、`docs/mcp.md`（92 行）、`docs/control-protocol.md`（161 行）、`docs/cli.md:33-34`、`docs/architecture.md:33` |
| 启动命令 | `wordcraft-cli mcp --automation-read-root DIR --automation-write-root DIR [--author NAME]`（`apps/wordcraft-cli/src/main.rs:54,370-380,734-755`；`automation_args.rs:20-46`） | `gridcraft-cli mcp [--connect PORT] [--in FILE \| --sample NAME]`（`apps/gridcraft-cli/src/main.rs:52,558-589`） |
| 必填参数 | **两个根目录都必填且必须为已存在目录**（`file_access.rs:55-64`、`main.rs:743-745`），缺一或给 `--connect` 均退出码 1 | **无必填参数**，无 `--automation-*-root`（`main.rs:562-584`） |
| 传输与协议版本 | stdio 换行分隔 JSON-RPC 2.0，日志走 stderr；共享 `craft-mcp-server`（`crates/mcp/src/server.rs:8,15,126-135`；`craft-libs/crates/mcp-server/src/server.rs:11-12`：`PROTOCOL_VERSION = "2025-06-18"`，兼容 `2025-03-26`、`2024-11-05`；批量上限 `MAX_BATCH = 1000`，line 22） | **同样使用 `craft-mcp-server`**（`crates/mcp/Cargo.toml:11`、`crates/mcp/src/server.rs:1-6,13,76-80`；纠偏：`docs/architecture.md:27` 写“hand-written JSON-RPC”已过时），协议版本与批量上限相同 |
| 单行上限 `max_line` | **1 MiB**（`1 << 20`，`crates/mcp/src/server.rs:31`），超限回 `-32600` 并继续服务 | **16 MiB**（`16 * 1024 * 1024`，`crates/mcp/src/server.rs:16`） |
| 未知工具 / 参数校验错的返回形态 | `tool_errors_as_results: true`（`server.rs:131`）→ 返回普通 `tools/call` 结果且 `isError: true`（`docs/mcp.md:53-55`） | `tool_errors_as_results: false`（`server.rs:78`）+ `precheck_request`（`server.rs:129-153`）→ 返回 JSON-RPC 错误 `-32602`（`docs/mcp.md:65-67`） |
| 取消与并发 | `craft-mcp-server::Server::serve()` 为同步单线程循环（`craft-libs/.../server.rs:194-207`），通知仅处理 `notifications/initialized`（lines 251-256），**忽略 `notifications/cancelled`** | 同左（共享同一 `serve()` 循环） |
| 能力声明 | `tools: { listChanged: false }`、`resources: { listChanged: false }`、`prompts/list` 为空（`craft-libs/.../server.rs:351-363`）；`serverInfo.websiteUrl` 有值（`server.rs:129`） | 同左；`serverInfo.websiteUrl` 为 `None`（`server.rs:78`） |
| 资源 URI | `wordcraft://document`、`wordcraft://commands`（`crates/mcp/src/server.rs:27-28,99-117`） | `gridcraft://workbook`、`gridcraft://commands`、`gridcraft://functions`（`crates/mcp/src/server.rs:27-29,51-67`） |
| 多文档 / 多窗口寻址 | `list_documents` 返回 `{id, title, path, dirty, active}`；9 个文档工具接受可选整数 `doc`（≥0，不切换活动文档，`tools.rs:52-57,79-158`） | `list_windows` 返回 `[{window, doc, index, title, dirty, active, hidden}]`；16 个工作簿工具接受可选 `window` 或 `doc`（`tools.rs:110-126`） |
| 视觉 / 图片输出 | `render_page`（**headless 可用**）与 `screenshot`（仅桌面）直接在回复里返回 MCP `image` 块（base64 PNG，`tools.rs:31-36,337-348`） | **无无界面渲染工具**；`screenshot`（仅 `--connect`）把 PNG 写到参数指定的 `path` 并返回 JSON 文本（`tools.rs:389-394,620-625`） |
| `--connect` 状态 | **拒绝**（`apps/wordcraft-cli/src/main.rs:374-378,738-740`），但 `wordcraft_mcp::Remote` 实现仍在 `crates/mcp/src/backend/remote.rs:131-160` | **可用**（`apps/gridcraft-cli/src/main.rs:564-571`，`crates/mcp/src/backend.rs:26-151`） |

### 1.3 工具全量清单

下表逐项核对自钉住源码（WordCraft `crates/mcp/src/tools.rs:61-196,234-354`；GridCraft `crates/mcp/src/tools.rs:58-406,627-715`）及盒内实测 `tools/list` 返回。参数名后带 `?` 为可选，无 `?` 为必填。

#### WordCraft（共 18 个工具；`openWorldHint: false`，未设 `destructiveHint`）

| 工具名 | 参数 | `readOnlyHint` | Headless 可用 | 说明（据原文） |
| --- | --- | :---: | :---: | --- |
| `list_commands` | `query?` | 是 | 是 | 列全部命令（钉住版实测 674 条，文档 `docs/mcp.md:189` 仍写“over 270”） |
| `execute` | `command`, `params?`, `doc?` | 否 | 是 | 按命令 ID 执行任意引擎命令 |
| `insert_table` | `values`, `header?`, `style?`, `doc?` | 否 | 是 | 一次插入带数据的表格（最多 1000 行×63 列） |
| `batch` | `commands`, `keepGoing?`, `doc?` | 否 | 是 | 顺序执行多条命令 |
| `new_document` | `template?` | 否 | 是 | 新建文档（`blank\|sample\|letter\|resume\|report`），返回 `id` |
| `open_document` | `path`, `password?` | 否 | 是 | 打开 docx/doc/odt/rtf/md/tex/html/txt/json 等（受 read-root 限制） |
| `save_document` | `path?`, `doc?` | 否 | 是 | 按扩展名保存/导出 docx/pdf/odt/rtf/html/md/tex/txt/png（受 write-root 限制） |
| `type_text` | `text`, `paragraphs?`, `doc?` | 否 | 是 | 在光标处输入文本（`paragraphs: true` 按行分段，上限 10,000 行） |
| `select_text` | `text`, `occurrence?`, `doc?` | 否 | 是 | 选中第 n 次出现的文本 |
| `get_text` | `doc?` | 是 | 是 | 读正文纯文本（不含修订删除） |
| `inspect_document` | `doc?` | 是 | 是 | 返回段落、样式、格式、列表、表格、页眉页脚、选区、页数结构 JSON |
| `render_page` | `page?`, `scale?`, `doc?` | 是 | **是** | 用引擎 `vello_cpu` 渲染指定页为 base64 PNG 图像块（无需 GPU） |
| `list_documents` | — | 是 | 是 | 列已打开文档：`id`, `title`, `path`, `dirty`, `active` |
| `parity` | — | 是 | 是 | 功能目录覆盖率 |
| `screenshot` | — | 是 | 否（仅桌面） | 截取桌面窗口 PNG（headless 报 `NEEDS_APP`，`crates/mcp/src/lib.rs:24-25,92`） |
| `click` | `x`, `y`, `count?`, `button?`, `shift?`, `alt?`, `cmd?`, `ctrl?`, `command?` | 否 | 否（仅桌面） | 窗口坐标点击 |
| `key` | `key`, `shift?`, `alt?`, `cmd?`, `ctrl?`, `command?` | 否 | 否（仅桌面） | 发送按键与修饰键 |
| `ui_inspect` | — | 是 | 否（仅桌面） | 返回 UI 状态、面板、对话框、页面屏幕矩形与光标 |

#### GridCraft（共 22 个工具；全部标注 `destructiveHint: false, openWorldHint: false`）

凡非 `UNTARGETED`（`tools.rs:110`）的 16 个工作簿工具均额外带有可选参数 `window?`, `doc?`（下表以 `(+w/d)` 简记）。

| 工具名 | 参数 | `readOnlyHint` | Headless 可用 | 说明（据原文） |
| --- | --- | :---: | :---: | --- |
| `execute_command` | `command`, `params?` `(+w/d)` | 否 | 是 | 按命令 ID 执行任意引擎命令（实测 391 条） |
| `list_windows` | — | 是 | 是 | 列已打开窗口：`window`, `doc`, `index`, `title`, `dirty`, `active`, `hidden` |
| `list_commands` | `search?` | 是 | 是 | 列出或搜索全部命令及参数文档 |
| `inspect_workbook` | `(+w/d)` | 是 | 是 | 工作簿摘要（表、已用区、表对象、图表、名称、选区、撤销栈） |
| `read_range` | `range?`, `sheet?`, `formulas?`, `formatted?` `(+w/d)` | 是 | 是 | 读区域值、公式或格式化显示文本 |
| `write_range` | `range`, `values`, `parse?` `(+w/d)` | 否 | 是 | 写二维数组，`=` 开头作公式，单步撤销 |
| `set_cell` | `cell`, `input` `(+w/d)` | 否 | 是 | 写单个单元格并重算依赖 |
| `get_cell` | `cell` `(+w/d)` | 是 | 是 | 读单个单元格的值、公式、显示文本、样式、合并、批注等 |
| `evaluate_formula` | `formula`, `cell?` `(+w/d)` | 是 | 是 | 在不改表的前提下求值公式 |
| `select` | `range`, `active?` `(+w/d)` | 否 | 是 | 设置选区或切换工作表 |
| `format_range` | `range`, `bold?`, `italic?`, `underline?`, `fontName?`, `fontSize?`, `fontColor?`, `fillColor?`, `numberFormat?`, `horizontalAlign?`, `wrapText?`, `borders?` `(+w/d)` | 否 | 是 | 一次应用多种单元格格式 |
| `insert_chart` | `range`, `type`, `subtype?`, `title?`, `at?` `(+w/d)` | 否 | 是 | 插入图表（17 类） |
| `create_table` | `range`, `style?`, `header?`, `name?` `(+w/d)` | 否 | 是 | 创建结构化表格 |
| `sort_range` | `keys`, `range?`, `header?` `(+w/d)` | 否 | 是 | 多键排序 |
| `filter` | `column`, `range?`, `values?`, `custom?`, `top?`, `blanks?`, `clear?` `(+w/d)` | 否 | 是 | 自动筛选 |
| `open_workbook` | `path` | 否 | 是 | 打开 xlsx/xlsm/xls/xlsb/ods/csv/tsv/txt/json（**无根目录限制**） |
| `save_workbook` | `path?` `(+w/d)` | 否 | 是 | 按扩展名保存 xlsx/csv/tsv/json/html（**无根目录限制**） |
| `new_workbook` | `sample?` | 否 | 是 | 新建空白或示例（`budget\|sales\|grades`）工作簿 |
| `undo` | `steps?` `(+w/d)` | 否 | 是 | 撤销 |
| `redo` | `steps?` `(+w/d)` | 否 | 是 | 重做 |
| `screenshot` | `path` | **是（注）** | 否（仅桌面） | 截桌面窗口 PNG 写入 `path`；**注：该工具实际写磁盘文件，但上游 `tools.rs:393` 标为 `readOnlyHint: true`** |
| `list_functions` | `search?`, `category?` | 是 | 是 | 列全部工作表函数签名与分类（实测 516 个） |

### 1.4 `--connect` 与控制通道现状、WordCraft 拒绝原文、盒内打开代价

1. **WordCraft 拒绝 `--connect` 的上游原文**：
   - `docs/mcp.md:18-22`：
     > **`--connect` is refused for now.** `wordcraft-cli mcp --connect HOST:PORT` bridged an agent to the running app (`wordcraft --control 7981`), with clicks, keys and screenshots. The app doesn't confine its control channel to automation roots yet, so the bridge would give the agent every file the user can reach; it stops with an error pointing to #3695 and #5819.
   - `docs/mcp.md:138-140`：
     > The flags confine the headless server. WordCraft's desktop app has no equivalent flags yet, so a running app (`wordcraft --control`) is not confined, and `--connect` is refused, with the flags or without (#3695, #5819).
   - `apps/wordcraft-cli/src/main.rs:376-378`：
     > `mcp: --connect is refused for now: the desktop app does not confine its control channel to automation roots yet (storytold/wordcraft#3695, #5819). Use the headless server: wordcraft-cli mcp --automation-read-root DIR --automation-write-root DIR`
2. **两个桌面版在 v0.6.0 Wasm 中的控制通道现状**：
   - 核对 `tools/toolchain/rust/patches/*craft*` 与 `demo/apps/{wordcraft,gridcraft}.wasm` 符号串：h5box 补丁裁掉了自更新（`craft-update`）、原生文件对话框（`rfd`）、打印（`craft-print` / `print`）、`xdg-open` / `opener`、系统主题轮询（`zbus`）、系统语音与文件关联、以及 WordCraft 的浏览器宿主（`web-api`/`web-host`），但**完全保留了两个桌面版的控制服务器、令牌生成与 `automation`/`control` 模块**。
   - **WordCraft 桌面版**：`wordcraft --control PORT`（或 `WORDCRAFT_CONTROL_PORT`，`apps/wordcraft/src/main.rs:257-266,460-510,723-731`）绑 `127.0.0.1:PORT`（`control_server.rs:48`），端口必须 1–65535（不支持 `0`）；未给 `--control-token`/`--control-token-file`（或环境变量）时生成 256 位十六进制令牌写进 `$XDG_CONFIG_HOME/wordcraft/control-key.local-<port>`（`0600`，退出时删除，`control_server.rs:28-32,55`；`crates/control-key/src/lib.rs:61-68`）。单行上限 1 MiB、认证超时 10 s、最大并发连接 16（`craft-libs/crates/automation/src/security.rs:27,29,36`）。
   - **GridCraft 桌面版**：`gridcraft --control PORT`（或 `GRIDCRAFT_CONTROL_PORT`，`apps/gridcraft/src/main.rs:3-8,355-382,585-590`）绑 `127.0.0.1:PORT`（`control_server.rs:76`）；未给 `--control-token` / `GRIDCRAFT_CONTROL_TOKEN` 时写 `$XDG_RUNTIME_DIR/gridcraft/control-<port>.token`（缺省 `~/.cache/gridcraft/control-<port>.token`，目录 `0700`、文件 `0600`，**退出时不删文件**，下次启动覆盖，`control_auth.rs:90-106,130-158`）。单行上限 64 MiB、未认证首行上限 4 KiB、认证超时 10 s、最大待认证并发 16（`control_server.rs:23-29`）。
   - **两个远程桥实现差异**：WordCraft `crates/mcp/src/backend/remote.rs` 为惰性重连（`Remote::lazy`）、每次重连重读令牌文件、写操作遇未知结局**不重放**（`docs/mcp.md:32-42`）；GridCraft `crates/mcp/src/backend.rs:36-46,125-135` 启动即连接（连不上直接退出）、只缓存首次令牌不重读、且对**所有方法**失败无条件重试一次（包括写操作）。
3. **在盒内打开 `--connect` 要改什么**：
   - **GridCraft**：**不需要上游补丁**。传 `GRIDCRAFT_CONTROL_PORT` / `--control` 启动桌面版，再跑 `gridcraft-cli mcp --connect PORT` 即可（第 2.3 节已实测 v0.6.0 `gridcraft-cli.wasm` 回环连通）。
   - **WordCraft**：二选一——
     - **路 1（最小补丁，不带桌面根目录隔离）**：改 `apps/wordcraft-cli/src/main.rs:734-755` 约 15–30 行，去掉 `MCP_CONNECT_REFUSED` 拦截并接入已有的 `wordcraft_mcp::Remote::lazy(&addr)`，在工作站 `sc1` 重编 `wordcraft-cli.wasm`；或者由宿主直接经 `box.connect(port)` 按 `docs/control-protocol.md` 驱动已编入 `wordcraft.wasm` 的控制通道（不改上游，但正是绕开上游有意的拒绝：控制通道不受根目录约束，风险同路 1，复核补）。
     - **路 2（对齐上游安全边界）**：等上游完成 `#3695/#5819`，或自行给桌面版控制请求分发套上 `file_access::confine`（约 100–200 行补丁 + 测试 + 重编 `wordcraft.wasm` 与 `wordcraft-cli.wasm`）。

### 1.5 盒内安全边界与风险实查（root、挂载、回环与 Portal）

1. **盒内全部进程均为 `root`（uid 0），且 `/proc` 暴露命令行与环境变量**：
   - `src/kernel/fs/procfs.ts:113,388-391` 中 `/proc/<pid>/cmdline`、`/proc/<pid>/environ`、`/proc/<pid>/environ.wali` 均以 `0o444` 暴露；模式 `0600` 的令牌文件归 root 所有，盒内任意进程均可直接读取。
   - **结论**：无论令牌放文件、命令行还是环境变量，**控制通道对盒内其他进程都不构成隔离**；任何盒内不可信进程（如依赖包脚本或模型跑的 shell 命令）都能拿到令牌、操控已打开窗口并读/写/保存文档。
2. **宿主挂载目录与 OPFS / 持久卷在“用户够得着的文件”之内**：
   - GridCraft 全程无根目录限制；WordCraft 桌面控制通道也无根目录限制。若嵌入方把用户本机目录（`box.mount('/mnt/project', { type: 'directory', handle })`）或 OPFS/持久卷挂进盒子，未受根目录约束的 MCP / `--connect` 可读写挂载点内的一切。
   - 若挂载使用了 `writable: 'granted'`（`docs/local-dir.md`）：① 读仍不受阻，未设 `--automation-read-root` 仍可读整个挂载目录；没有授予的进程（桥起的无界面 MCP 默认就是）写它得 `EROFS`；② 推断（未实测）：只有嵌入方用带 `writable` 的 `box.run` 起桌面程序时，它整个运行期都带着授予，连上它的控制通道就借到了这份授予；`box.display.launch()` 没有 `writable`，经桌面起的程序不带授予（复核改）。
3. **回环控制端口会经 h5box Portal 暴露（源码核查 + 盒内实测确认）**：
   - `src/kernel/net/ports.ts:7` 明确写着 `Ports are not told apart by address: the box has one host`——h5box 不区分 `127.0.0.1` 与 `0.0.0.0`。
   - `src/kernel/net/socket.ts:74-75,107-112` 与 `src/kernel/service.ts:776-782`：凡不在 `kernel.net.internalPorts`（目前只登记 fetch 网络辅助进程 `tlsproxy`）的监听 TCP 端口，全部触发 `onListen` → `box.onPortal({ port, url, pid })` 并出现在 `listeningPorts()`。
   - **副作用与风险**（复核：分清设计与控制端口特有的）：
     - **本来的设计**：开发服务器一般只绑回环，端口预览靠的正是“不分地址、监听即 `onPortal`”；同源的页面经路由取得到任何端口（`docs/architecture.md` 第 175 行“路由上没有门”），WebSocket 垫片经 `CONNECT_REQUEST` 连同源服务器（第 180 行）；不用 frame 时预览页与嵌入页面同源、能脚本操纵嵌入页面本身，frame 模式下 Firefox、WebKit 里能操纵 frame 页面（第 227–228 行）。所以“同源页面够得着回环端口”不是控制端口带来的新缺口；上游自己也按“本机任何程序和网页都够得着”设计，只靠令牌（GridCraft `docs/control-protocol.md:11-13`）。
     - **对控制端口才成问题的**：下面的误预览、`share`、`stopPortal`，以及不带令牌占位造成的 DoS。
     - **UI 误预览与误杀**：`demo/main.ts:104-122` 会把每个 `onPortal` 端口自动塞进预览 iframe（发 HTTP GET 到控制端口得到 502，并在端口栏挂出 `share` 按钮）；调 `box.stopPortal(port)` 会直接终止 WordCraft/GridCraft 桌面进程。
     - **同源 Portal 页面可直连原始 TCP**（设计如此，见上）：`src/portal/sw.ts:384-394,440-447`、`src/portal/client.ts:479-489` 与 `src/kernel/service.ts:819-834` 中，任意受 Portal SW 控制的同源页面（含盒内另一端口的不可信预览页）向 SW 发 `CONNECT_REQUEST`（`h5box-portal-connect`）即可拿到直达任意监听端口的原始双向 TCP 流（`connectFromHost(port)` 不校验来源端口，甚至不过滤 `internalPorts`）。
     - **实际攻击面**：HTTP 请求首行非 `auth` 会被两程序的控制服务器立即拒绝并断连；未知 256 位随机令牌时无法执行命令；但不可信同源页面可连开 16 条未认证连接占位 10 秒触发 **DoS**（耗尽 `MAX_CONNECTIONS` / `MAX_PENDING_AUTH`），且若用户误点演示页的 `share` 按钮，该控制端口还会经中继暴露到公网。
   - **盒内实测验证**（复核以 `busybox nc -l -s 127.0.0.1` 重做，结果同；Node 里没有 `enablePortals()`，`onPortal` 本身没有测）：在 `bootH5Box()` 中向 `127.0.0.1:7979` 执行 `bind` + `listen` 后，实测 `kernel.onListen` 立即收到 `{ port: 7979, on: true, pid: 1 }`、`listeningPorts()` 返回 `[7979]`，且 `box.connect(7979)` 成功建立双向 TCP 连接。

---

## 2. 盒内实测与原生对照

### 2.1 环境与方法

- **产物**：v0.6.0 release `h5box-apps-0.6.0.tar.gz`（SHA-256 校验通过）解至 `demo/apps/`（`wordcraft-cli.wasm` 27 MiB、`gridcraft-cli.wasm` 9.7 MiB；桌面版 `wordcraft.wasm` 57 MiB、`gridcraft.wasm` 24 MiB）；镜像由 `node tools/mkrootfs.mjs craft.h5img --apps demo/apps --programs busybox,wordcraft-cli,gridcraft-cli` 打出（491 条目，25.56 MiB，自动带入 `foot-data`、`fonts-noto-sans-sc`、`fonts-office`）。
- **原生对照**：在仓库外按钉住提交 `cargo build --locked --release -p wordcraft-cli` / `-p gridcraft-cli` 编译 Linux x86-64 ELF（`wordcraft-cli` 74 MiB、`gridcraft-cli` 28 MiB；`rustc 1.100.0`，本机环境 `Linux 6.18.57 x86_64`，2 vCPU Intel Xeon @ 2.30 GHz，7.8 GiB 内存，`Node v22.23.5`）。
- **复现命令**：[`prototypes/craft-mcp/probe.mjs`](../prototypes/craft-mcp/probe.mjs)（`--runs 5 --json`），空载串行采集；冷启动为全新 `bootH5Box()` 首次启动进程到 `initialize` 返回（含首次 Wasm 编译），热启动为同一 box 内模块已缓存后 5 次重复起停到 `initialize` 返回；每次工具调用连续测 5 轮取最小/中位/最大。

### 2.2 功能验证结果（均全部通过）

1. **WordCraft（`wordcraft-cli mcp`）**：
   - 无根目录启动：退出码 `1`，stderr 报错要求同时给 `--automation-read-root` 与 `--automation-write-root`。
   - 带 `--connect 127.0.0.1:7981` 启动：退出码 `1`，stderr 返回原文 `MCP_CONNECT_REFUSED`（含 `#3695, #5819`）。
   - 根目录隔离实测：`open_document("/etc/passwd")` 返回 `isError: true`（`automation path rejected: outside the read root /work: /etc/passwd`）；`save_document("/tmp/escape.docx")` 返回 `isError: true`（`automation path rejected: outside the write root /work: /tmp/escape.docx`）。
   - 协议错误形态实测：headless 调 `ui_inspect` 返回 `isError: true`（`` `ui.inspect` needs the desktop app; `wordcraft-cli mcp --connect` is refused until the app confines its control channel to automation roots (#3695) ``，即 `crates/mcp/src/lib.rs` 的常量 `NEEDS_APP`）；未知工具与缺必填参数均返回 `isError: true` 的工具结果（`tool_errors_as_results: true`）。
   - 文档闭环：`new_document` → `type_text("Hello h5box MCP\n第二段中文测试", paragraphs: true)` → `select_text("h5box")` → `execute("format.bold")` → `save_document("/work/probe.docx")` → `get_text` / `inspect_document` / `list_documents` / `resources/read("wordcraft://document")` 全部通过；关闭 stdin 后进程退出码 `0`；随后盒内 `wordcraft-cli text /work/probe.docx` 精确读回两段中英文。
   - 无 GPU 页面渲染：`render_page({ page: 1, scale: 1 })` 成功返回 612×792 base64 PNG（约 7.2 KiB），人工检视图片确认中英文均清晰渲染无方框。
2. **GridCraft（`gridcraft-cli mcp`）**：
   - 协议错误形态实测：未知工具与缺必填参数返回 JSON-RPC `-32602` 错误（非 `isError` 工具结果）；headless 调 `screenshot` 返回 `isError: true`（`screenshot: no UI in headless mode: ...`）。
   - 表格闭环：`write_range` 写入含中文标签与 `=SUM(B2:B3)` 的 4×2 区域 → `read_range` 读回重算值 `1650.0`、`read_range(formulas: true)` 读回 `=SUM(B2:B3)` → `evaluate_formula("=SUM(B2:B3)*1.1")` 得 `1815` → `inspect_workbook` / `list_windows` / `resources/read("gridcraft://workbook")` 全部通过 → `save_workbook("/work/probe.xlsx")`（4,155 B）→ 关闭 stdin 退出码 `0`；盒内 `gridcraft-cli cat /work/probe.xlsx` 与 `--formulas` 精确读回中文、数值与公式。
   - 盒内 `--connect` 回环验证：在盒内起模拟控制服务器监听 `7979`（复核用 `busybox nc -lk` 加一个对每行都答 `ok` 的脚本，见 `overwrite-connect.mjs`）并写入 `/root/.cache/gridcraft/control-7979.token`，运行盒内 `gridcraft-cli mcp --connect 7979`，实测自动读取令牌文件、第一行发 `auth`、再把 `inspect_workbook` 转成 `document.inspect`。模拟服务器什么都答 `ok`，所以这只证明客户一侧与回环连接在盒里通，不证明桌面版的控制通道。

### 2.3 耗时与内存对照（盒内 vs 原生，5 次最小 / 中位 / 最大）

#### 启动到 `initialize` 返回（ms）

| 程序 | 盒内冷启动（首次编译，1 次） | 盒内热启动（5 次 最小 / 中位 / 最大） | 原生 Linux ELF（5 次 最小 / 中位 / 最大） |
| --- | --: | --: | --: |
| `wordcraft-cli mcp` | **727.8** | 75.5 / **92.1** / 129.7 | 15.6 / **17.0** / 28.2 |
| `gridcraft-cli mcp` | **315.4** | 4.9 / **6.2** / 10.7 | 12.5 / **13.4** / 15.9 |

- **复核**（同脚本，Node 22，4 vCPU，没有原生对照）：冷启动 WordCraft 366 ms、GridCraft 180 ms；热启动中位 55 ms / 5.4 ms；常规调用中位 0.8–4.4 ms，`save_document` 12 ms、`save_workbook` 4.2 ms、`render_page` 39 ms；内存同（WordCraft 编辑后 38.8 MiB、4 个线程）。量级与下表一致，绝对值随机器变。
- **观察**：GridCraft 盒内热启动中位（`6.2 ms`）比原生 `child_process.spawn`（`13.4 ms`）小；推断（未实测）与 Worker 复用、模块缓存、两边计时的起点不同有关；WordCraft 盒内冷启动 `728 ms`、热启动 `92 ms`，长驻进程模式（方案甲）下冷/热启动只付一次。

#### WordCraft 单次工具调用耗时（5 次 最小 / 中位 / 最大，ms）

| 工具 / 方法 | h5box 盒内 | 原生 Linux ELF | 中位倍率（盒/原生） |
| --- | --: | --: | --: |
| `tools/list` | 1.9 / **4.8** / 7.3 | 0.7 / **0.8** / 1.0 | 6.0× |
| `new_document` | 1.7 / **6.9** / 8.8 | 0.7 / **0.8** / 0.9 | 9.2× |
| `type_text` | 3.5 / **3.7** / 4.3 | 0.4 / **0.5** / 0.5 | 8.0× |
| `get_text` | 3.2 / **3.5** / 3.8 | 0.3 / **0.5** / 0.5 | 7.7× |
| `inspect_document` | 6.6 / **7.3** / 12.6 | 0.5 / **0.6** / 109.5¹ | 11.5× |
| `save_document`（写 `.docx`） | 27.8 / **39.4** / 46.1 | 7.0 / **7.4** / 8.6 | 5.4× |
| `render_page`（612×792 PNG） | 65.5 / **78.1** / 97.8 | 7.3 / **7.3** / 12.3 | 10.7× |

> ¹ 原生对照中 `inspect_document` 第 1 次样本为 `109.5 ms`（其余 4 次 `0.48–0.80 ms`），原因是原生基准脚本此前未触发过排版/字体初始化，而盒内脚本在基准前已跑过功能校验；第 2–5 次起两者均在热字体缓存状态下对照。

#### GridCraft 单次工具调用耗时（5 次 最小 / 中位 / 最大，ms）

| 工具 / 方法 | h5box 盒内 | 原生 Linux ELF | 中位倍率（盒/原生） |
| --- | --: | --: | --: |
| `tools/list` | 4.7 / **7.0** / 10.5 | 1.0 / **1.1** / 1.1 | 6.5× |
| `write_range`（4×2 含 `SUM`） | 2.4 / **3.0** / 4.0 | 0.8 / **0.8** / 0.9 | 3.7× |
| `read_range`（`A1:B4`） | 2.8 / **3.6** / 6.9 | 0.6 / **0.7** / 0.7 | 5.5× |
| `evaluate_formula` | 2.3 / **3.0** / 4.7 | 0.6 / **0.7** / 0.7 | 4.5× |
| `inspect_workbook` | 2.4 / **2.4** / 3.3 | 0.6 / **0.7** / 0.8 | 3.2× |
| `save_workbook`（写 `.xlsx`） | 5.4 / **7.0** / 13.0 | 9.5 / **10.0** / 11.3 | **0.7×**（盒内更快） |

- **观察**：常规工具调用在盒内全部稳定在 **2.4–7.3 ms**（相比一次 LLM 推理或 `desktop_look` 截图延迟可忽略不计）；`save_workbook` 盒内中位 `7.0 ms` 反超原生 `10.0 ms`，推断（未实测）：盒内 `/work` 在内存文件系统（`memfs`），而 GridCraft 保存时 `sync_all`（`crates/engine/src/io.rs:1098-1120`），原生那边要真写盘。

#### 内存与线程占用（`box.usage()` / `/proc/<pid>/status`）

| 程序 | 阶段 | 盒内线性内存（`box.usage` / `VmRSS`） | 盒内线程数 | 原生 `VmRSS` / `VmHWM` | 原生线程数 |
| --- | --- | --: | --: | --: | --: |
| `wordcraft-cli mcp` | `initialize` 后 | 8.71 MiB（8,924 kB） | 1 | 9.64 / 9.64 MiB | 1 |
| `wordcraft-cli mcp` | 编辑 + `render_page` + 基准后 | **34.78 MiB**（35,612 kB） | 2 | 43.38 / 43.38 MiB | 2 |
| `gridcraft-cli mcp` | `initialize` 后 | 2.64 MiB（2,704 kB） | 1 | 5.67 / 5.67 MiB | 1 |
| `gridcraft-cli mcp` | 编辑 + 保存 + 基准后 | **3.55 MiB**（3,640 kB） | 1 | 14.39 / 14.39 MiB | 1 |

> 注：盒内口径为 Wasm 进程线性内存（不含宿主 JS/V8 Worker 引擎开销），原生口径为内核 `VmRSS`（含 ELF 代码页与共享库页）。两者一致反映出 WordCraft 首次排版/字体加载后内存涨约 4× 并拉起辅助线程（复核时盒内 4 个线程），GridCraft 全程单线程且增量不到 1 MiB。

### 2.4 工具定义体积与 Token 成本对照

按 `toolDefinitions('anthropic', ...)` 序列化后的字符数实测（粗估 4 字符 ≈ 1 token，未跑真实分词器），并与 [`docs/agent.md`](agent.md) 第 478–482 行的桌面工具/截图基线对照：

| 工具集 | 工具数 | Anthropic JSON 字符数 | 粗估输入 token | 备注 |
| --- | --: | --: | --: | --- |
| `GENERIC_TOOLS`（h5box 基础） | 7 | 5,054 | ~1,260 | 常驻 |
| `DESKTOP_TOOLS`（h5box 桌面） | 3 | 5,538 | ~1,385 | 可选（`desktop: true`） |
| 1 张 1280×800 桌面整屏截图 | — | — | 1,334（Claude 视觉） | 每看一次屏幕就消耗一次 |
| WordCraft MCP（全量 / 过滤 UI 工具） | 18 / 14 | 8,677 / 7,451 | ~2,170 / ~1,860 | 覆盖 674 条命令；仅约 1.4 张截图成本 |
| GridCraft MCP（全量 / 过滤 `screenshot`） | 22 / 21 | 18,527 / 18,212 | ~4,630 / ~4,550 | 覆盖 391 条命令、516 函数；约 3.4 张截图成本 |

过滤掉 headless 不可用的 UI 工具后，单个办公程序的全部工具定义成本仅相当于 1.4–3.4 次截图，在多步编辑或公式校对任务中可节省大量 token 与轮次；但若两者同时常驻（~6.4k token）对不处理办公文件的会话偏重，宜按需启用。

---

## 3. 无界面改了文件之后：双副本冲突与规避（问题 4）

### 3.1 源码核查结论

对 WordCraft（`77a530b1` 及最新 `5796c665`）与 GridCraft（`296a4bf9` 及最新 `ba597305`）完整检查 `Cargo.lock`、`crates/engine/src/{cmd/file.rs,io.rs}`、`crates/ui-egui/` 与 `apps/`：

1. **无文件监视**：两者 `Cargo.lock` 均无 `notify` / `inotify` / `kqueue` / `fsevents` / `hotwatch` 等文件监视依赖。
2. **无外部修改检测或重载命令**：
   - WordCraft `file.save`（`crates/engine/src/cmd/file.rs:395-464` → `io.rs:939-943`）与 GridCraft `file.save`（`crates/engine/src/cmd/file.rs:133-183` → `io.rs:1048-1124`）保存前均**不校验磁盘 `mtime` 或内容摘要**，直接写临时文件后原子 `rename` 覆盖目标路径。
   - 两者的 `file.*` 命令表中**均无 `file.reload` 或 `file.revert`**。
   - 打开文件时均一次性读入字节后立即关闭描述符（无常驻 fd、无 `flock`/`fcntl` 文件锁），因此盒内 `/proc/<pid>/fd` 也查不到某个文件正被窗口打开。
3. **重开同一路径不会刷新**：
   - WordCraft `file.open`（`crates/engine/src/cmd/file.rs:250-257`）：若 `s.find_open(path)` 命中，仅激活旧文档并返回 `{"alreadyOpen": true, "id": id}`，**不重新读盘**。
   - GridCraft `file.open`（`crates/engine/src/cmd/file.rs:50-54`）：若 `s.documents()` 已有相同 `path`，仅 `s.set_active(i)` 并返回 `{"index": i, "alreadyOpen": true}`，**不重新读盘**。

### 3.2 盒内双会话实测复现

在 h5box 内用同一镜像开两个并行的 `wordcraft-cli mcp`（及两个 `gridcraft-cli mcp`）会话，模拟“窗口 A 已打开文件 + agent 会话 B 无界面改写同路径”（桌面版与 CLI 共用引擎的 `file.open` / `file.save`，这一点读源码得来；真窗口没有在盒里跑过）。复核用 `overwrite-connect.mjs` 重做，两边结果同下：

- **WordCraft**：A 保存 `/work/shared.docx`（`"v1-user"`）→ B 打开并追加 `" + v2-agent"` 后保存 → A 调 `open_document("/work/shared.docx")` 返回 `{"alreadyOpen": true, "id": 2}` 且 `get_text` 仍为 `"v1-user"` → A 追加 `" + v3-user"` 并 `save_document` 返回 `{"saved": true}`（无报错无提示）→ 磁盘最终内容为 `"v1-user + v3-user"`，**agent 的修改静默丢失**。
- **GridCraft**：A 保存 `/work/shared.xlsx`（`A1="v1-user"`）→ B 写入 `B1="v2-agent"` 并保存 → A 调 `open_workbook("/work/shared.xlsx")` 返回 `{"alreadyOpen": true, "index": 0}` 且 `read_range` 仍为 `[["v1-user", null]]` → A 写 `A2="v3-user"` 并保存（4,045 B，无提示）→ 磁盘最终仅剩 `A1="v1-user"`、`A2="v3-user"`，**agent 写入的 `B1` 静默丢失**。

### 3.3 各方案下如何避免两边互覆

| 场景 / 方案 | 是否存在双副本 | 推荐防覆盖策略 |
| --- | :---: | --- |
| **方案甲（无界面 MCP）** | **有**（若用户正用窗口开着同一文件） | ① **写新副本不覆原文件**（如 `report.edited.docx`，或把 `--automation-write-root` 指到独立输出目录 `/work/out`；GridCraft 没有根，只能靠约定）；② 修改前查 `box.display.windows()`，若窗口标题匹配目标文件名，提示用户先保存关闭再改，或改走副本；③ 嵌入方经 `box.display.launch(..., { files })` 打开的文件可记一张“已签出路径表”，拒绝无界面 MCP 原地覆盖。复核补：②③ 都认不全：标题只有文件名不带目录，程序里经对话框打开的文件不在 `launch` 的 `files` 与 `/proc/<pid>/cmdline` 里，打开后也不留描述符；`execute`/`execute_command` 能经命令存盘，桥按参数名拦路径拦不全，所以这是给模型的规矩，不是边界 |
| **方案乙（`--connect` 连运行中窗口）** | **单实例下无** | 用户与 agent 共用窗口进程内同一个 `Session`（同一份撤销栈、`dirty` 标记准确、屏幕实时更新、用户可 `Ctrl+Z` 撤销 agent 操作）。需避免同一文件开两个独立桌面进程（通过单实例路由 `file.open` 或启动器登记） |
| **方案丙（computer use + 提示）** | 取决于背后配甲还是配乙 | 配**乙**时引导模型直连原生工具；仅配**甲**时，提示语必须明确告知模型“该窗口正打开此文件，无界面工具不会刷新窗口且窗口保存会覆盖磁盘，请写新文件或先关闭窗口” |

---

## 4. 三个方案对比、接口草案与建议

### 4.1 方案甲：通用“盒内 MCP 服务”桥（`InBoxMcpBridge`）

**定位**：不写死 WordCraft/GridCraft，而是给 `h5box/agent` 增加通用的“盒内 stdio MCP 服务桥”，支持任意放在盒里的 stdio MCP 程序（WordCraft、GridCraft，及未来其他 Craft/第三方 MCP 工具）。已编写最小可运行原型 [`prototypes/craft-mcp/bridge-demo.mjs`](../prototypes/craft-mcp/bridge-demo.mjs)。

**落点文件（`src/agent/`）**：
- 新增 `src/agent/mcp-client.ts`：零依赖的换行分隔 JSON-RPC 2.0 客户端（遵守 `src/agent/AGENTS.md` 禁令：不把 `@modelcontextprotocol/server` 引入浏览器包 `dist/agent.js`），可按 `agent.desktop.js` 方式单独拆块按需加载。
- `src/agent/toolkit.ts`：`ToolkitOptions` 新增 `mcp?: Record<string, McpServerSpec>`（或 `kit.connectMcp(spec)`），基类 `Toolkit` 增加 `mcpTools(): FunctionTool[]`（缓存的同步视图）、`callMcpTool(prefixedName, args, opts)`、`close()` 时关闭全部桥接进程；审计统一走现有 `Toolkit.recordCall`。
- `src/agent/generic.ts` / `claude.ts` / `openai.ts`：`genericTools(kit)`、`claudeTools({ mcp: kit })`、各 `run*` 入口在 `kit.mcpTools()` 非空时自动并入并分发（保持现有同步生成工具清单的契约）。
- `src/agent/mcp.ts`：`createMcpServer(kit)` 遍历 `kit.mcpTools()` 一并注册到对外 MCP 服务，保留 `readOnlyHint`；注意 `examples/agent-remote/sidecar.ts:87-91` 每条 HTTP 请求无状态重建 `McpServer`，因此 `RemoteToolkit` 须在连接后缓存工具清单，避免每次请求重拉 `mcp.list`。
- `src/agent/remote/{protocol,serve,client}.ts`：协议 v1 新增可选 `ToolGroup` `'mcp'`（**默认关闭**，同 `'display'`/`'audit'`）及可选字段 `BoxInfo.mcp?: McpBoxTool[]`；由**页面一侧**在 `AgentToolkit` 里配置 MCP 服务与 `--automation-*-root`，远程仅开放 `mcp.list` / `mcp.call` / `mcp.readResource` / `mcp.restart`，**远程服务器不能任意指定命令行或放宽根目录**；工具返回的图片块（如 `render_page`）复用现有 `DATA` 帧与 `toolImage()` 校验。

**接口草案（两种使用形态）**：

```ts
// 形态 1：并入 Toolkit 工具表（推荐，通吃 Claude / OpenAI / generic / MCP 边车）
export interface McpServerSpec {
  /** 工具名前缀，最终暴露为 `<name>__<tool>`（仅限 [A-Za-z0-9_-]）。 */
  name: string;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** 过滤不暴露的工具（例如 headless 下排除 screenshot/click/key/ui_inspect）。 */
  exclude?: string[];
  /** 强制覆盖只读标注（例如纠正 GridCraft screenshot 写盘却标 readOnlyHint: true）。 */
  readOnlyOverride?: Record<string, boolean>;
  /** 单次调用超时，默认 30_000 ms；超时/AbortSignal 时杀进程防管道错位。 */
  timeoutMs?: number;
  /** 进程意外退出或超时被杀后：'never'（默认，照实报错不静默丢失内存文档）或 'on-call'（重起并在结果里加 restarted 说明）。 */
  restart?: 'never' | 'on-call';
}

// 嵌入方初始化（异步握手后，工具清单变为同步只读快照）
const kit = new AgentToolkit(box, { cwd: '/work' });
await kit.addMcpServer({
  name: 'wordcraft',
  command: '/usr/bin/wordcraft-cli',
  args: ['mcp', '--automation-read-root', '/work', '--automation-write-root', '/work', '--author', 'Agent'],
  exclude: ['screenshot', 'click', 'key', 'ui_inspect'],
});
const tools = genericTools(kit); // 同步，含 wordcraft__type_text 等 14 个工具

// 形态 2（可选补充）：向外部 MCP 客户端暴露标准 Transport（仅 Node / 服务器侧）
export function createBoxMcpTransport(box: H5Box, command: string, args?: string[]): Transport;
```

**关键细节**：
- **名字前缀**：`<serverName>__<toolName>`（双下划线，兼容 Anthropic/OpenAI 工具名正则，避免 `.` / `:` 被拒）。
- **错误归一化**：GridCraft 对坏参数回 JSON-RPC `-32602`，WordCraft 回 `isError: true`；桥接层统一转成 `ToolOutput { content: 'Error: ...', isError: true }`。
- **超时与取消**：因 `craft-mcp-server` 同步单线程且忽略 `notifications/cancelled`，超时或 `AbortSignal` 必须结束子进程（`proc.kill` → `terminate`），绝不让迟到的回复污染后续请求的管道。
- **进程死亡语义**：按 `src/agent/AGENTS.md` 原则不静默重放；默认报错说明进程退出信号与未保存内存文档已丢失，提示模型核对磁盘状态。

**工作量与风险**：
- 工作量：本地桥 + `Toolkit` / 四适配接入约 **2–3 人日**；补齐远程通道 `'mcp'` 组与单测/集成测试再加 **2 人日**（共 **4–5 人日**）。复核的估计：**5–7 人日**（本地与远程逐字比对的集成测试、浏览器一道、文档与环境说明都要跟上，远程组要动协议与页面的 `allow`）。
- 风险：无界面改盘与已打开窗口存在双副本覆盖风险（第 3 节）；多个 MCP 服务常驻占内存（WordCraft ~35 MiB + GridCraft ~4 MiB）和工具 token（合起来 ~6.4k token），需按需拉起而非默认全开。

---

### 4.2 方案乙：直连运行中的桌面窗口（`--control` / `--connect`）

**定位**：让 agent 直接驱动用户屏幕上看着的 WordCraft / GridCraft 窗口，编辑实时可见、共享撤销栈、零双副本冲突。

**端口、令牌、`.desktop` 与多窗口映射设计**：
1. **`.desktop` 条目不要写死 `--control PORT`**：两个程序都允许启动多进程，写死端口会导致第二个进程 `EADDRINUSE` 静默无控制通道；且不需 AI 控制的用户也不该白白暴露监听端口。
2. **端口与令牌由启动层按进程动态管理**：嵌入方或 `box.display.launch()` 在开启“桌面控制”模式时，为每个拉起的 Craft 进程分配空闲回环端口（如 19000–19999 段）和 256 位随机令牌，经 `LaunchOptions.env` 传入 `GRIDCRAFT_CONTROL_PORT` + `GRIDCRAFT_CONTROL_TOKEN`（或 `WORDCRAFT_CONTROL_PORT` + `WORDCRAFT_CONTROL_TOKEN`），此时两程序均**不落盘写令牌文件**；映射关系 `pid -> { appId, port, token }` 只留在嵌入方内存中。
3. **多窗口如何对应**：
   - `box.display.windows()` 返回的 `WindowInfo` 包含 `pid` 与 `appId`（`src/display/display.ts:70-82`）。
   - **同进程多窗口**（两程序默认均支持多文档窗口）：共享同一 `pid` 和同一控制端口；连上后用 `list_documents`（WordCraft，`doc` ID）或 `list_windows`（GridCraft，`window`/`doc` ID）定位具体文档。
   - **多进程**：每个进程各自一个 `pid -> (port, token)`；若只想维护一个入口，可给桌面条目加 `SingleMainWindow=true` 并由启动器将新文件转发给已有进程的 `file.open`。
4. **两条连法**：
   - **经盒内 `*-cli mcp --connect PORT`**（复用上游 MCP 工具定义）：GridCraft 零改动即可用；WordCraft 需补丁解开 `wordcraft-cli` 的 `--connect`（~15–30 行 + 工作站重编）或等上游 `#3695/#5819`。
   - **经 `box.connect(port)` 由宿主直接说控制协议**：绕过 `wordcraft-cli` 的 `--connect` 拒绝且省一个 Wasm 进程（零额外内存/启动开销），但宿主需自己维护工具 schema 与 `engine.execute` 映射（维护成本高，不建议重写一套）。

**接口草案**：

```ts
// 嵌入方启动带控制通道的窗口（依赖 h5box 先支持“私有回环端口不进 Portal”）
const pid = await box.display.launch('gridcraft.desktop', {
  files: ['/work/budget.xlsx'],
  control: true, // h5box 分配端口+令牌并标记为 kernel.net.internalPorts（或 privateLoopback），不触发 onPortal
});
const ctrl = box.display.controlOf(pid); // { port: 19001, token: '...', appId: 'ai.storyteller.gridcraft' }

// 接到方案甲的桥：把 headless 换成 --connect
await kit.addMcpServer({
  name: 'gridcraft_live',
  command: '/usr/bin/gridcraft-cli',
  args: ['mcp', '--connect', String(ctrl.port)],
  env: { GRIDCRAFT_CONTROL_TOKEN: ctrl.token },
});
```

**前置条件（必做）**：
- **h5box 侧让控制端口不进 Portal**：在 `src/kernel/net/socket.ts` / `service.ts` 区分仅供控制面使用的私有端口（内核已有给 fetch 网络辅助进程用的 `internalPorts`，可照它开一个由嵌入方登记的口子），使其不触发 `onPortal` / `listeningPorts()`，不被预览、分享、`stopPortal`。复核改：这一步解决的是误预览、误分享、误停与 DoS；令牌本来就是这个端口唯一的门，同源页面能到哪里由 Portal 的现有设计决定（1.5 第 3 条），拒绝 `CONNECT_REQUEST` 不是必须的。
- **与用户输入仲裁配合**：控制通道请求在 `App::logic` 帧间执行，虽不会内存竞争，但仍会与用户按键争抢焦点/选区；执行前应检查 `box.display.operator()`，用户在操作时返回与 `desktop_input` 一致的让权提示。

**工作量与风险**：
- 工作量：仅接 GridCraft + h5box 控制端口屏蔽 + 生命周期/多窗口映射约 **3–5 人日**；若同时给 WordCraft 自打解封补丁（不含桌面根目录隔离）再加 **1–2 人日**（工作站重编 + 浏览器 e2e）；若还要自己补 WordCraft 桌面端根目录隔离（`#3695/#5819`），则增至 **5–8 人日** 且需长期维护上游分叉。
- 风险：
  - WordCraft 桌面版与 GridCraft 均无控制通道根目录约束，盒内挂有可写宿主目录或 OPFS 卷时风险高于方案甲。
  - 盒内全 root 下令牌防不住盒内其他进程。
  - GridCraft `Remote` 在断线重连时不重读令牌且对写操作无条件重试一次（`crates/mcp/src/backend.rs:125-135`），窗口重启后可能出现一次失败或写重放。
  - 本次云端无浏览器 GPU，尚未在真实浏览器里验证 `wordcraft.wasm --control` / `gridcraft.wasm --control` 在 EGL/Wayland 多窗口下的表现，落地方案乙前必须在工作站浏览器实测。

---

### 4.3 方案丙：与 Computer Use 配合（`desktop_look` 提示原生工具）

**定位**：不替代甲或乙，而是在模型使用 `desktop_look` 看窗口列表或 `apps` 时，按 `WindowInfo.appId`（`ai.storyteller.wordcraft`、`ai.storyteller.gridcraft`）自动附一句短提示，让模型知道“不必截图点按钮，有更准更省 token 的原生工具可用”，同时按后端能力提醒防覆盖规矩。

**落点文件**：
- `src/agent/desktop.ts`：`Desktop.describe()`（line 214）与 `Desktop.apps()`（line 306）读取一份 `nativeTools?: Record<string, string>`（键为 `appId` 或 `AppInfo.id`，值为简短提示语，由 `Toolkit` 根据已挂载的 MCP 桥自动生成或由嵌入方传入）。
- `src/agent/toolkit.ts`：`readAgentNotes()` 可同步把已挂载 MCP 服务与适用文件类型附在环境说明里（同现有 `hostCommandNotes()` 的写法，lines 106-116）。

**接口草案与模型看到的输出示例**：

```ts
export interface DesktopOptions {
  maxSide?: number;
  maxPixels?: number;
  /** 按 window.appId 给模型的原生工具提示（可由 Toolkit 根据已连接的 MCP 服务自动填充）。 */
  nativeHints?: Record<string, string>;
}
```

模型调 `desktop_look({ action: 'windows' })` 看到的列表行（仅增加末尾括号短句，每窗口 ~20 token）：

```text
Windows, bottom to top:
- window 2 "budget.xlsx - GridCraft" (ai.storyteller.gridcraft): at 40, 30, 1200x800, has the keyboard
  [native tools available: gridcraft_live__* edits this open window directly; prefer them over desktop_input]
- window 3 "report.docx - WordCraft" (ai.storyteller.wordcraft): at 80, 60, 1200x800
  [headless tools available: wordcraft__* edits .docx files on disk and does NOT refresh this window; save to a new path or close this window before editing to avoid overwrite]
```

**工作量与风险**：
- 工作量：**0.5–1 人日**（只改 `src/agent/desktop.ts` 与单测，零内核/零上游改动）。
- 风险：极低。需注意文案准确区分“实时连接（乙）”与“仅无界面（甲）”，否则反而诱导模型在甲模式下覆盖用户开着的文件；且提示语来自嵌入方/白名单，不直接拼接不可信窗口标题以防提示词注入。

---

### 4.4 三方案综合对比与推荐

| 维度 | 方案甲（盒内通用 MCP 桥） | 方案乙（`--connect` 连运行窗口） | 方案丙（`desktop_look` 原生工具提示） |
| --- | --- | --- | --- |
| **现成可用度（v0.6.0）** | **立即可用**（两程序全通，含 WordCraft `render_page`） | GridCraft 现成；WordCraft 需补丁或等上游 | 依赖甲或乙存在 |
| **改动范围** | 仅 `src/agent/`（~4–5 人日含远程） | `src/kernel/net`（Portal 屏蔽）+ `src/display` + `src/agent` +（可选）WordCraft 补丁（~4–8 人日） | 仅 `src/agent/desktop.ts`（~0.5–1 人日） |
| **用户屏幕上实时看到变化** | 否（无界面改文件） | **是**（共享内存 `Session` 与撤销栈） | — |
| **双副本覆盖风险** | 有（需副本/目录隔离/关闭提醒） | **单实例下消除** | 提示引导规避 |
| **文件访问边界** | WordCraft 强制双根目录；GridCraft 无根目录限制 | 两程序控制通道均无根目录限制；额外受 root/Portal/写授予继承影响 | 无新增攻击面 |
| **通用性** | **高**（任何盒内 stdio MCP 工具通用） | 低（耦合 Craft 专有控制协议、端口与令牌约定） | 中（按 `appId` 通用映射） |
| **资源开销** | 低（WordCraft 9–35 MiB，GridCraft 3–4 MiB，无需 GPU） | 高（需浏览器 GPU + 桌面进程 27–85 MiB + CLI 桥） | 极低（每窗口 ~20 token） |

**推荐路线（分两期）**：
0. **零期（复核补，最省）**：不写代码，在镜像的 `/etc/h5box/agent.md` 里写清两个 CLI 的一次性用法（`wordcraft-cli run --file F --cmd 'id={json}' --save OUT`、`text`、`inspect`、`render`；`gridcraft-cli run --in F --cmd … --out OUT`、`cat`、`eval`），模型用已有的 `bash` 就能改文档、读回、渲染核对；没有跨调用的会话，每次起一个进程（盒内热启动几十毫秒，浏览器未测），工具定义不占 token。约 0.5 人日，可先上，用来看下游是否真需要有状态的会话再做甲。
1. **第一期：方案甲 + 方案丙**。投入小（原报告约 3–6 人日；按 4.1 与 4.3 的数是 4.5–6，复核估 5.5–8）、零上游补丁、同时覆盖 WordCraft 与 GridCraft 及未来所有盒内 MCP 程序，而且无需浏览器 GPU 即可跑通完整文档/表格生成、审校、公式重算与 WordCraft 页面视觉核对（`render_page`）。配合方案丙在 `desktop_look` 里提示模型优先用原生工具并避开已打开窗口的文件路径。
2. **第二期（若产品需要“用户在屏幕上看 AI 现场改当前文档”）**：再做**方案乙**。先在 h5box 内核/Portal 补齐私有控制端口隔离（不进 `onPortal`、拒绝 SW `CONNECT_REQUEST`），再按 `pid` 动态分配端口与令牌接入 GridCraft；WordCraft 则视当时上游 `#3695/#5819` 进度决定是否跟进升级或打最小补丁。

---

## 5. 风险汇总、未查清项与需项目所有者拍板的事项

### 5.1 本次未在云端实测的项（需工作站复验）

- **真实浏览器 GPU 下的桌面 `--control`**：本机云端容器无浏览器 GPU，未在 Chromium/Firefox 中实际拉起 `wordcraft.wasm --control` / `gridcraft.wasm --control` 验证 WebGL2/Wayland 多窗口下控制通道请求唤醒重绘（`request_repaint`）与截图预算表现（仅通过源码核对、Wasm 符号验证及盒内模拟控制服务器验证了 `gridcraft-cli.wasm --connect` 协议栈；原生 Linux 桌面版 `gridcraft --control` 见 [`docs/gridcraft-explore.md`](gridcraft-explore.md) §4.3）。
- **浏览器引擎下的 `wordcraft-cli.wasm` / `gridcraft-cli.wasm` 冷/热启动耗时**：本次计时均在 Node 22 宿主完成，浏览器（V8/SpiderMonkey/JSC）Wasm 编译与 `WorkerPool` 耗时需在工作站三浏览器实测。

### 5.2 需要项目所有者拍板的事项

1. **是否按“先甲+丙，后乙”分期推进？** 若明确近期就要“AI 现场改用户开着的窗口”，需将方案乙提前并排入 Portal 端口隔离改动。
2. **方案甲是否做成通用的 `src/agent/` 能力（暴露 `mcp` 选项与远程 `'mcp'` 工具组），还是先只给嵌入方提供轻量工具函数？** 以及是否接受把 `mcp-client.ts` 拆成按需加载块（同 `agent.desktop.js`）。
3. **工具默认注入与 token 预算策略**：WordCraft（14 工具 ~1.9k token）+ GridCraft（21 工具 ~4.6k token）合计约 6.4k token，建议默认关闭、由嵌入方按镜像显式配置，是否同意？
4. **GridCraft 缺少根目录限制的处置**：在挂了宿主目录或 OPFS 卷的盒子里，GridCraft headless MCP 可读写盒内任意路径。是由 h5box 文档照实声明（同 `bash` 的边界），还是只在镜像/业务层受控，或给 GridCraft 上游/本地加根目录限制？复核意见：开着 `bash` 时它不比 `bash` 多给什么（AGENTS 的约束：路径限制只约束文件工具），照实写文档即可；只给办公工具、不给 `bash` 的嵌入方要知道它等于读写整个盒；`writable: 'granted'` 的挂载对它照样挡写（桥不带授予）；桥按参数拦路径拦不住 `execute_command`，不要当边界宣传。
5. **若做方案乙，WordCraft `--connect` 的取舍**：等上游完成 `#3695/#5819` 后随版本升级，还是接受在 h5box 侧维护一条 ~20 行补丁先解开 `wordcraft-cli --connect`（并明确在文档里标注控制通道无根目录限制）？
6. **若做方案乙，h5box 内核/Portal 端口隔离接口**：是否给 `box.display.launch()` 或内核增加“仅盒内/受控回环端口（不触发 `onPortal`、不进 `listeningPorts()`）”机制？（复核：拒绝 SW 的 `CONNECT_REQUEST`/`fetch` 不是必须的，见 4.2。）
