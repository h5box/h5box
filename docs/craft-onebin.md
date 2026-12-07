# 办公程序合一与命令行控制

WordCraft（界面名“文档”）、GridCraft（界面名“表格”）、DeckCraft（界面名“演示”）、PdfCraft（界面名“PDF”）与三维建模（`modeling`，基于 SolidCraft）在 h5box 中各编译为**单个可执行文件**（`wordcraft.wasm`、`gridcraft.wasm`、`deckcraft.wasm`、`pdfcraft.wasm`、`modeling.wasm`），同时承担三种角色：

1. **桌面应用**：直接启动或双击桌面图标打开图形界面。
2. **无头命令行**：经 `/usr/bin/{wordcraft,gridcraft,deckcraft,pdfcraft,modeling}-cli`（指向对应主程序的符号链接）或 `<app> <子命令>` 处理文件，不初始化窗口或 GPU。
3. **控制已打开窗口**：经 `wordcraft ctl`、`gridcraft ctl`、`deckcraft ctl`、`pdfcraft ctl`、`modeling ctl` 通过每进程 Unix 域套接字直接驱动正在运行的桌面窗口，不经过 MCP，也不占用 TCP 端口。

配方与补丁位于 `tools/toolchain/rust/craft/{wordcraft,gridcraft,deckcraft,pdfcraft,modeling}.env` 与 `tools/toolchain/rust/patches/{wordcraft,gridcraft,deckcraft,pdfcraft,modeling}-one-program.patch`，候选程序包记录见 [third-party-programs.md](third-party-programs.md)。

## 分流规则

桌面版 `main()` 在最开头（早于日志、配置目录、窗口与图形栈初始化）检查命令行：

- `argv[0]` 的基名是 `wordcraft-cli`、`gridcraft-cli`、`deckcraft-cli`、`pdfcraft-cli` 或 `modeling-cli`：直接进入对应 CLI 入口，行为与上游独立 CLI 一致（`--version`、`--help`、全部子命令与退出码）。
- `argv[1]` 是 `ctl`：进入本地 Unix 套接字控制客户端，见下节。
- `argv[1]` 是上游 CLI 的位置子命令：
  - WordCraft（11 个）：`convert`、`info`、`text`、`inspect`、`render`、`run`、`commands`、`parity`、`mcp`、`zotero`、`help`（`wordcraft --help` / `--version` 仍归桌面版，`wordcraft-cli --help` / `--version` 归 CLI）。
  - GridCraft（13 个）：`info`、`convert`、`eval`、`cat`、`run`、`check`、`sandbox-check`、`commands`、`functions`、`mcp`、`send`、`version`、`help`（`gridcraft --help` / `--version` 仍归桌面版，`gridcraft-cli --help` / `--version` 归 CLI）。
  - DeckCraft（13 个）：`info`、`bench`、`render`、`render-transition`、`convert`、`run`、`commands`、`describe`、`app`、`mcp`、`links`、`version`、`help`（`deckcraft --help` / `--version` 仍归桌面版，`deckcraft-cli --help` / `--version` 归 CLI）。
  - PdfCraft（16 个）：`info`、`render`、`text`、`edit`、`combine`、`extract`、`split`、`check`、`check-one`、`audit`、`batch`、`tools`、`run`、`ui`、`mcp`、`help`（`pdfcraft --help` / `--version` 仍归桌面版，`pdfcraft-cli --help` / `--version` 归 CLI）。
  - 三维建模 `modeling`（12 个）：`run`、`eval`、`inspect`、`check`、`script`、`textconv`、`export-snapshot`、`snapshot`、`exec`、`commands`、`licences`、`help`（`modeling --help` / `--version` 仍归桌面版，`modeling-cli --help` / `--version` 归 CLI；已裁剪上游 `mcp` 子命令）。
  直接转入 CLI 入口，以对应无头子命令执行。文件名与子命令同名时写成 `./info` 这样的路径即可走桌面打开文件，不会误判为子命令。
- 其余情形（无参数、文件路径、`--new-window`、`--control <端口>` 等桌面参数）：照常启动图形界面（PdfCraft 与三维建模 `modeling` 在盒内均拒绝 TCP `--control`，见下文）。

CLI crate（`apps/wordcraft-cli`、`apps/gridcraft-cli`、`apps/deckcraft-cli`、`apps/pdfcraft-cli`）改为同时提供库入口供桌面程序静态链入，不重排上游源文件，也不增删上游子命令。

## Unix 域套接字控制通道

五个桌面程序启动后**常驻开启**按进程号命名的 Unix 域套接字监听，无需传参或设环境变量：

- **路径**：`$XDG_RUNTIME_DIR/<app>/control-<pid>.sock`（`<app>` 为 `wordcraft`、`gridcraft`、`deckcraft`、`pdfcraft` 或 `modeling`）；未设置 `XDG_RUNTIME_DIR` 时退回到各程序自己的设置目录（`$XDG_CONFIG_HOME/<app>/control-<pid>.sock` 或 `~/.config/<app>/control-<pid>.sock`）。在 h5box 中启用显示（`box.display.enable()`）后 `XDG_RUNTIME_DIR=/run/user/0`，路径固定为 `/run/user/0/{wordcraft,gridcraft,deckcraft,pdfcraft,modeling}/control-<pid>.sock`。
- **权限与清理**：目录模式 `0700`，套接字文件模式 `0600`；进程正常退出（`on_exit` 或服务器对象 `Drop`）时删除套接字文件。
- **不进端口表**：Unix 域套接字不监听任何 TCP 端口，不会触发 `box.onPortal`，也不会出现在 `/proc/net/tcp` 或 `/proc/net/tcp6` 中，避免了演示页 Portal 误报或 `stopPortal` 误杀应用。
- **多窗口互不冲突**：每个窗口进程按自身 PID 独立命名套接字，可以同时运行任意多个文档、表格、演示或 PDF 窗口（PdfCraft 默认单实例转交，需多进程独立窗口时传 `--new-window`）。
- **协议、超时与限制**：沿用上游控制协议的 JSON-lines 帧格式（每行一个 `{"id":...,"method":...,"params":...}`，回复一行 `{"id":...,"ok":true,"result":...}` 或 `{"id":...,"ok":false,"error":...}`）。Unix 域套接字依托目录 `0700` 与套接字 `0600` 权限控制访问，不额外落盘 token 文件（避免 `SIGKILL` 后遗留孤立 token 文件，也省去握手往返）；若客户端在 Unix 套接字上主动发送 `{"method":"auth",...}`，服务端回 `{"id":...,"ok":true,"result":{"authenticated":true}}` 保持兼容。服务端等待界面回复期限同上游（均为 60 秒）；空闲连接读超时（WordCraft 30 秒，同上游 `IO_TIMEOUT`；GridCraft / DeckCraft / PdfCraft 60 秒）后自动断开并释放连接名额（上限 16）；坏请求（非法 UTF-8、坏 JSON、非对象或缺少字符串 `method`、超长行）回复 `{"id":null,"ok":false,"error":"..."}` 后立即断开连接（单行长度上限沿用各自上游 TCP 服务的 1 MiB / 64 MiB）。
- **懒启用辅助树**：WordCraft 与 PdfCraft 仅在首个 Unix 控制客户端连入时（在连接线程中，不阻塞监听线程退出 `join`）调用 `keep_access_tree()`，正常打开文档不产生 AccessKit 额外开销；Start 屏幕仍按上游规则照常显示。

## `ctl` 子命令用法

`ctl` 仅用 Rust 标准库 `std::os::unix::net::UnixStream` 实现，不引入额外依赖：

```sh
# 列出当前所有存活窗口（PID、套接字路径与打开的文档/工作簿/演示/PDF）
wordcraft ctl --list
gridcraft ctl --list
deckcraft ctl --list
pdfcraft ctl --list
modeling ctl --list

# 向最新打开的窗口发送一条控制请求（默认按套接字 mtime 降序、PID 降序选最新）
wordcraft ctl document.inspect '{"text":true}'
wordcraft ctl engine.execute '{"command":"text.insert","params":{"text":"你好"}}'
gridcraft ctl cell.get '{"cell":"A1"}'
gridcraft ctl engine.execute '{"command":"cell.set","params":{"cell":"B2","input":"=SUM(A1:A5)"}}'
pdfcraft ctl ui.state
pdfcraft ctl --out /tmp/shot.png ui.screenshot
modeling ctl solid.cylinder '{"radius":6,"height":20}'

# 指定目标窗口 PID
wordcraft ctl --pid 12 document.inspect '{"text":true}'
gridcraft ctl --pid 15 app.quit
pdfcraft ctl --pid 18 ui.set '{"key":"page","value":"2"}'
modeling ctl --pid 21 app.quit '{"force":true,"ask":false}'
```

行为约定：

- `--list` 扫描目录中的 `control-*.sock`，仅在 `connect` 报 `ECONNREFUSED` 且 `/proc/<pid>` 不存在（属主进程确认已退出）时才删除失效套接字；进程仍在而遇 `ECONNREFUSED`（如并发冲满监听队列）时会短暂重试，仍失败或遇权限等其他错误时照实报错且不删套接字。对存活窗口查询 `ui.inspect`（PdfCraft 查询 `ui.state`），按从新到旧每行输出一个 JSON 对象：`{"pid":<pid>,"socket":"<path>","documents":[...]}`；没有运行窗口时 stdout 为空、stderr 给出提示、退出码 0。
- 发送控制请求时，客户端读回复超时为 70 秒（大于服务端 60 秒的回复期限，确保界面卡住时仍能收到服务端发出的超时与结果未知说明）。可选的 `[params-json]` 默认 `{}`；请求成功且服务端返回 `"ok":true` 时原样打印回复行到 stdout 并以 0 退出；连接失败、没有运行窗口、参数不是合法 JSON 或服务端返回 `"ok":false` 时，将错误写到 stderr 并以 1 退出。PdfCraft 另支持 `--out <file>`，配合 `ui.screenshot` 将回复里的 Base64 PNG 解码写到文件（无 `--socket` 选项）。
- 常用关闭命令：WordCraft 使用 `app.quit '{"force":true}'`（有未保存改动时必须显式 `force:true`），GridCraft 使用 `app.quit`，DeckCraft 使用 `app.quit '{"save":true}'`（仅当所有打开的演示文稿均已有保存路径时先保存再退；含未命名文档时 `save_all()` 返回 `false` 并报错，见 `crates/ui-egui/src/control.rs`；无参数 `{}` 时上游关闭守卫会弹出未保存确认框），PdfCraft 使用 `ui.quit`，三维建模 `modeling` 使用 `app.quit '{"force":true,"ask":false}'`（不带参数时会弹未保存确认框；CAD 引擎命令名可直接作 `<method>` 调用，如 `modeling ctl solid.cylinder '{...}'`，命令清单经 `modeling commands` 或 `modeling ctl engine.commands` 查询）。

## 与上游的兼容与差异

- **上游 TCP `--control <port>`**：WordCraft、GridCraft、DeckCraft 三个程序原样保留上游 TCP `--control <port>`（及 `WORDCRAFT_CONTROL_PORT` / `GRIDCRAFT_CONTROL_PORT` / `DECKCRAFT_CONTROL_PORT`），显式传入时 TCP 监听与 token 文件认证照常工作，并与常驻 Unix 域套接字复用同一条 `ControlRequest` 通道；**PdfCraft 在盒内（WALI）显式拒绝 `--control`、`--control-token`、`--control-token-file` 三个命令行参数**（直接退出非零并提示改用 `pdfcraft ctl` 走 Unix 控制套接字），并**忽略 `PDFCRAFT_CONTROL_*` 环境变量**（WALI 上 `control_options` 被条件编译裁剪，不读这些环境变量、也不会监听 TCP 端口；原生构建不受影响）。**三维建模 `modeling` 在盒内（WALI）同样显式拒绝 `--control`（以退出码 2 退出并提示改用 `modeling ctl`）且忽略 `SOLIDCRAFT_CONTROL_PORT`**，不监听任何 TCP 端口。
- **上游 CLI 子命令原样保留**：`wordcraft mcp`、`gridcraft mcp`、`deckcraft mcp`、`pdfcraft mcp`、`gridcraft send <port>`、`deckcraft app`、`pdfcraft ui` 行为不变。
- **镜像与链接**：`tools/mkrootfs.mjs` 在程序目录缺少独立 `wordcraft-cli.wasm` / `gridcraft-cli.wasm` 时，安装桌面版并自动在镜像内建立 `/usr/bin/wordcraft-cli -> wordcraft`、`/usr/bin/gridcraft-cli -> gridcraft`；DeckCraft、PdfCraft 与三维建模 `modeling` 自接入起即为单一 `deckcraft.wasm`、`pdfcraft.wasm`、`modeling.wasm`，同样建立 `/usr/bin/deckcraft-cli -> deckcraft`、`/usr/bin/pdfcraft-cli -> pdfcraft`、`/usr/bin/modeling-cli -> modeling`；`--programs` 点名 `*-cli` 时自动映射到对应桌面程序（旧程序包对 WordCraft/GridCraft 仍按独立文件安装，见 [images.md](images.md)）。
- **无 `SYS_fork` 导入**：五个合并二进制均不导入 `wali.SYS_fork`，`tools/prepare-wasm.mjs` 只插信号检查、不过 Asyncify。

## 实测数据

以下数据取自 `h5box-toolchain-rust:sc1` 正式配方编出的候选包 `apps-sc2d-onebin.tgz` 与发版基线 `apps-sc2b.tgz` 的对照。

### 体积（预处理后，不加 `-O`）

| 文件 | 方案 | 字节数 | `gzip -6`（字节） | `code` 段 | `data` 段 | imports | `SYS_fork` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | :---: |
| `wordcraft.wasm` + `wordcraft-cli.wasm` | 旧包 `apps-sc2b`（2 文件合计） | 87,908,509 | 34,295,281 | 65,335,683 | 22,285,890 | 172 / 165 | 否 |
| `wordcraft.wasm` | 合一 `apps-sc2d-onebin`（1 文件） | 60,037,826 | 23,785,098 | 45,201,952 | 14,618,651 | 172 | 否 |
| `gridcraft.wasm` + `gridcraft-cli.wasm` | 旧包 `apps-sc2b`（2 文件合计） | 36,350,310 | 13,499,630 | 29,185,819 | 7,040,165 | 167 / 151 | 否 |
| `gridcraft.wasm` | 合一 `apps-sc2d-onebin`（1 文件） | 26,560,607 | 9,932,984 | 20,998,649 | 5,466,350 | 167 | 否 |
| 整包 `.tgz`（144 → 142 文件） | `apps-sc2b` → `apps-sc2d-onebin` | 176,409,829 → 162,337,207 | — | — | — | — | — |

相比独立桌面版，合并 CLI 与常驻 Unix 控制通道仅增加 163 KB（WordCraft，gzip -6 多 58 KB）与 331 KB（GridCraft，gzip -6 多 118 KB）；两个程序合计省去 37.7 MB 原始体积（gzip -6 省 14.1 MB），整包压缩后减少 14.07 MB（-7.98%）。

### 行为一致

以 `apps-sc2b.tgz` 中的独立 `wordcraft-cli.wasm`、`gridcraft-cli.wasm` 为基线，运行 `prototypes/craft-onebin/compare-cli.mjs`（14 项）与 `compare-gridcraft-cli.mjs`（10 项），`*-cli` 符号链接与 `<app> <子命令>` 两种入口的标准输出与退出码全部通过（`info` 排版耗时与 `--version`/`--help` 程序名按预期区分）。

### 启动、常驻资源开销与 `ctl` 耗时（Chromium 153）

在工作站 `h5box-playwright:1.63-all`（Chromium 153.0.8010.12）中，旧包 `apps-sc2b` 与候选包 `apps-sc2d-onebin` 交替各跑 3 轮（打开同一份小文档/小工作簿至首帧，静置 1 秒后采内存与线程，再量 2 秒空闲 CPU 差值）：

| 应用 | 版本 | 首帧中位（最小–最大，ms） | 进程线程数 | 线性内存（`box.usage()`） | 静置 2s CPU |
| --- | --- | ---: | ---: | ---: | ---: |
| WordCraft | 旧包 `apps-sc2b` | 1,268.9（1,206.9–1,299.1） | 10 | 64.49 MiB | 0 ms |
| WordCraft | 合一 `apps-sc2d-onebin` | 1,282.3（1,218.2–1,413.5） | 11 | 66.20 MiB（+1.71 MiB） | 0 ms |
| GridCraft | 旧包 `apps-sc2b` | 1,668.7（642.9–1,695.7） | 1 | 27.21 MiB | 0 ms |
| GridCraft | 合一 `apps-sc2d-onebin` | 816.4（699.1–1,660.4） | 2 | 29.24 MiB（+2.03 MiB） | 0 ms |

常驻 Unix 监听线程阻塞在 `accept()` 上，静置 CPU 增量为 0；线性内存多 1.7–2.0 MiB（1 条线程栈及合并进来的 CLI 代码与数据段）。同环境中通过 `box.exec` 连续执行 5 次 `ctl`（预热 1 次后）：

- `wordcraft ctl document.inspect`：中位 **80.8 ms**（41.6–92.5 ms）；`wordcraft ctl engine.execute`（`text.insert`）：中位 **54.4 ms**（35.4–65.5 ms）。
- `gridcraft ctl cell.get`：中位 **30.7 ms**（18.3–37.4 ms）；`gridcraft ctl engine.execute`（`cell.set`）：中位 **15.3 ms**（14.4–17.2 ms）。
