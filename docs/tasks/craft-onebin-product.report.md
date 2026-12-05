# 办公程序合一产品化任务报告（craft-onebin-product）

状态：**已完成全部三部分开发与六条验收**。

## 1. 分支与产物位置

- 分支：`task/craft-onebin-product`（基线 `win/main` `1849a7ce`）
- 工作站产物目录：`/home/admin/h5box-toolchain/w59-onebin/`
  - 候选程序包：`out/apps-sc2c-onebin.tgz`
    - sha256：`d8f6e86a8ad2f529cde7d9ecf7fdbd5269b630d975cc4bcc29951b5a66565829`
    - 大小：`162,336,841` B（142 个文件，较 `w10/apps-sc2b.tgz` 的 `176,409,829` B / 144 个文件减少 `14,072,988` B，约 `-13.42 MiB` / `-7.98%`）
    - 配套清单与校验：`out/apps-sc2c-onebin.files.txt`、`out/apps-sc2c-onebin.sha256`、`out/SHA256SUMS`
    - 基线复现核对：`tar -xzpf` 解开 `w10/apps-sc2b.tgz` 后以 `tar --sort=name --format=gnu --owner=admin:1000 --group=admin:115 --mtime=@0 … | gzip -n` 重打，sha256 `020d34b024dc5f052548c24e41d951569cacbdf84463b2733b15f386513db3b7` 与原包逐字节相同；候选包连打两次 `cmp` 逐字节相同。
  - 预处理后的单二进制：`out/wordcraft/prepared/wordcraft.wasm`、`out/gridcraft/prepared/gridcraft.wasm`（与候选包内逐字节一致），以及对应的构建日志、`crates.txt` 与 `wasm.sha256`。

## 2. 改动与设计决策

### 2.1 配方与补丁（`tools/toolchain/rust/`）

- 正式配方 `craft/wordcraft.env`、`craft/gridcraft.env` 改为只出桌面程序（`CRAFT_PACKAGES` / `CRAFT_BINS` 仅保留 `wordcraft` / `gridcraft`），接入 `patches/wordcraft-one-program.patch` 与 `patches/gridcraft-one-program.patch`。
- 移除原型阶段文件 `craft/{wordcraft,gridcraft}-onebin.env` 与 `patches/{wordcraft,gridcraft}-onebin.patch`。
- 关键实现决策：
  - **最前端分流**：在 `main()` 最开头（日志、配置、窗口与图形栈初始化之前）按 `argv[0]`（`*-cli`）或 `argv[1]`（`ctl` 或上游 CLI 子命令）分流，CLI crate 改为提供库入口链入桌面二进制。
  - **常驻每进程 Unix 域套接字**：`$XDG_RUNTIME_DIR/<app>/control-<pid>.sock`（缺 `XDG_RUNTIME_DIR` 时回退到 `<settings_dir>/<app>/control-<pid>.sock`），目录 `0700`、套接字 `0600`，退出或 `Drop` 时 unlink。
  - **Unix 套接字认证取舍**：依赖目录 `0700` + 套接字 `0600` 权限，不额外写 token 文件（避免 `SIGKILL` 遗留孤立文件、减少 1 次 RTT、补丁更小）；客户端若仍发 `{"method":"auth",...}`，服务端回 `{"id":...,"ok":true,"result":{"authenticated":true}}` 兼容。显式 `--control <port>`（及对应环境变量）保留上游 TCP 监听与完整 token 认证，与 Unix 监听复用同一 `ControlRequest` 通道。
  - **WordCraft 惰性 AccessKit**：仅首个 Unix 客户端连入时才调 `keep_access_tree()`，正常启动零额外辅助树开销；`control.port.is_none()` 的 Start 屏幕判定原样保留。
  - **`ctl` 纯标准库实现**：无新增外部 crate，`ctl --list` 跳过并删除失效套接字，按 `mtime desc, pid desc` 每行输出 `{"pid":...,"socket":...,"documents":[...]}`；默认连最新窗口，`--pid` 定向指定窗口。

### 2.2 镜像脚本与测试（`tools/mkrootfs.mjs`、`tests/`）

- `tools/mkrootfs.mjs`：程序目录缺少独立 `wordcraft-cli.wasm` / `gridcraft-cli.wasm` 时，在镜像中为 `wordcraft` / `gridcraft` 建符号链接 `/usr/bin/wordcraft-cli -> wordcraft`、`/usr/bin/gridcraft-cli -> gridcraft`；`--programs` 点名 `*-cli` 自动映射到桌面程序；旧程序包保持原有独立文件行为。
- `tests/integration/rootfs.test.ts`：补齐合一包（符号链接与别名）与旧包（独立二进制）双布局测试。
- `tests/integration/{wordcraft,gridcraft}.test.ts`、`tests/e2e/steps/99-display-{wordcraft,gridcraft}.mjs`：放宽跳过条件以兼容无独立 `*-cli.wasm` 的程序包；在 page 与 frame 模式各新增双窗口 `ctl` 端到端步骤（桌面启动 → `ctl` 读写校验与像素变化 → 断言 `onPortal` 未触发且 `/proc/net/tcp`、`/proc/net/tcp6` 为空 → 启第二窗口 → `ctl --list` 列出两窗口 → `--pid` 独立编辑验证互不串扰 → `app.quit` 退出与套接字清理）。

## 3. 六条验收结果

### 验收 1：体积表、整包对比与 `SYS_fork`（通过）

| 文件 | 版本 | 字节数 | `gzip -6`（字节） | `code` 段 | `data` 段 | imports | `SYS_fork` | sha256（前 16 位） |
| --- | --- | ---: | ---: | ---: | ---: | ---: | :---: | --- |
| `wordcraft.wasm` | 旧包 `apps-sc2b` | 59,874,884 | 23,727,524 | 45,059,139 | 14,598,827 | 172 | 否 | `2ab68671e5dca081` |
| `wordcraft-cli.wasm` | 旧包 `apps-sc2b` | 28,033,625 | 10,567,757 | 20,276,544 | 7,687,063 | 165 | 否 | `faddcfd33b07cb2e` |
| WordCraft 合计（2 文件） | 旧包 `apps-sc2b` | 87,908,509 | 34,295,281 | 65,335,683 | 22,285,890 | — | 否 | — |
| `wordcraft.wasm`（合一） | 候选包 `apps-sc2c-onebin` | 60,033,811 | 23,783,713 | 45,198,583 | 14,618,011 | 172 | 否 | `365904ba6d007d34` |
| WordCraft 差值（vs 旧合计） | — | -27,874,698 | -10,511,568 | -20,137,100 | -7,667,879 | 0（vs 桌面） | — | — |
| `gridcraft.wasm` | 旧包 `apps-sc2b` | 26,229,183 | 9,814,816 | 20,695,130 | 5,439,310 | 167 | 否 | `f2aa496b4478ed6b` |
| `gridcraft-cli.wasm` | 旧包 `apps-sc2b` | 10,121,127 | 3,684,814 | 8,490,689 | 1,600,855 | 151 | 否 | `c6a25e2662dfb74d` |
| GridCraft 合计（2 文件） | 旧包 `apps-sc2b` | 36,350,310 | 13,499,630 | 29,185,819 | 7,040,165 | — | 否 | — |
| `gridcraft.wasm`（合一） | 候选包 `apps-sc2c-onebin` | 26,557,620 | 9,932,032 | 20,996,049 | 5,465,966 | 167 | 否 | `e946d80f47015e99` |
| GridCraft 差值（vs 旧合计） | — | -9,792,690 | -3,567,598 | -8,189,770 | -1,574,199 | 0（vs 桌面） | — | — |
| 整包 `apps-sc2b.tgz` | 旧包（144 文件） | 176,409,829 | — | — | — | — | — | `020d34b024dc5f05` |
| 整包 `apps-sc2c-onebin.tgz` | 候选包（142 文件） | 162,336,841 | — | — | — | — | — | `d8f6e86a8ad2f529` |
| 整包差值 | -2 文件 | -14,072,988（-7.98%） | — | — | — | — | — | — |

- 预处理（`tools/prepare-wasm.mjs` 不加 `-O`）：WordCraft `79,934,118 → 60,033,811` B（76,099 循环，20.1 s），GridCraft `34,719,240 → 26,557,620` B（39,297 循环，11.7 s），两个产物均无 `SYS_fork` 导入、不过 Asyncify。
- `crates.txt` 核对：无新增外部 crate。

### 验收 2：行为一致（通过）

以 `w10/apps-sc2b.tgz` 的独立 `wordcraft-cli.wasm`、`gridcraft-cli.wasm` 为基线：

- `prototypes/craft-onebin/compare-cli.mjs`：14/14 项 `PASS`，`ALL BEHAVIOR COMPARISONS PASSED`。
- `prototypes/craft-onebin/compare-gridcraft-cli.mjs`：10/10 项 `PASS`，`ALL GRIDCRAFT BEHAVIOR COMPARISONS PASSED`。

### 验收 3：Chromium 启动与资源开销及连续 `ctl` 耗时（通过）

环境：工作站 `h5box-playwright:1.63-all`（Chromium `153.0.8010.12`），旧包 `apps-sc2b` 与候选包 `apps-sc2c-onebin` 成对交替各测 3 轮（`bench-acceptance3.mjs`，日志 `log/bench-acceptance3.json`）：

| 应用 | 版本 | 首帧中位（最小–最大，ms） | 进程线程数 | 线性内存（`box.usage()`） | 空转 2s CPU |
| --- | --- | ---: | ---: | ---: | ---: |
| WordCraft | 旧包 `apps-sc2b` | 1,408.7（1,302.9–1,563.8） | 10 | 64.49 MiB | 0 ms |
| WordCraft | 候选包 `apps-sc2c-onebin` | 1,457.8（1,344.8–1,469.9） | 11 | 66.20 MiB（+1.71 MiB） | 0 ms |
| GridCraft | 旧包 `apps-sc2b` | 768.5（760.8–796.7） | 1 | 27.21 MiB | 0 ms |
| GridCraft | 候选包 `apps-sc2c-onebin` | 775.3（683.4–843.9） | 2 | 29.24 MiB（+2.03 MiB） | 0 ms |

同环境下预热 1 次后经 `box.exec` 连续执行 5 次 `ctl`：

- `wordcraft ctl document.inspect`：中位 **57.9 ms**（最小 36.5，最大 120.8；样本 `[56.4, 90.0, 120.8, 36.5, 57.9]`）
- `wordcraft ctl engine.execute`（`text.insert`）：中位 **59.9 ms**（最小 52.4，最大 79.0；样本 `[59.9, 63.6, 79.0, 57.1, 52.4]`）
- `gridcraft ctl cell.get`：中位 **28.6 ms**（最小 17.7，最大 35.0；样本 `[28.6, 19.7, 35.0, 17.7, 34.8]`）
- `gridcraft ctl engine.execute`（`cell.set`）：中位 **15.0 ms**（最小 12.5，最大 23.4；样本 `[23.4, 12.5, 14.7, 15.5, 15.0]`）

### 验收 4：工作站回归与基线对照（通过）

按 `npm run regress -- --plan --json --since win/main` 在工作站用 `H5BOX_APPS=.../apps-sc2c-onebin.tgz` 运行回归（结果目录 `w11-regress/results/w59-src-onebin-540495f7-1205-062423`，耗时 735 s）：

| 道 | 通过 | 失败 | 跳过 | 耗时 | 结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| `typecheck` | 1 | 0 | 0 | 1.6 s | ok |
| `unit` | 71 | 0 | 0 | 8.9 s | ok |
| `integration` | 1,495 | 0 | 3 | 639 s | ok |
| `e2e:chromium`（Chromium 153.0.8010.12） | 529 | 2 | 2 | 658 s | FAILED（2 项非本改动，见下对照） |
| `e2e:firefox`（Firefox 155.0） | 470 | 0 | 56 | 460 s | ok |
| `e2e-noapps:chromium` | 3 | 0 | 28 | 1.3 s | ok |

新增 4 条 `ctl` 端到端步骤在 Chromium 与 Firefox 的结果行（全部一次通过）：

```text
[e2e:chromium 2/2] ok   GridCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on the page (6255 ms)
[e2e:chromium 2/2] ok   GridCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on a frame (4088 ms)
[e2e:chromium 2/2] ok   WordCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on the page (5580 ms)
[e2e:chromium 2/2] ok   WordCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on a frame (5320 ms)
[e2e:firefox 3/3] ok   GridCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on the page (7978 ms)
[e2e:firefox 3/3] ok   GridCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on a frame (6693 ms)
[e2e:firefox 1/3] ok   WordCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on the page (7621 ms)
[e2e:firefox 1/3] ok   WordCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on a frame (8041 ms)
```

- 失败项基线对照（两项均与办公程序无关）：
  - 对失败的 `99-display-appwin.mjs`、`99-display-pywebview.mjs` 单独跑 `e2e:chromium` 对照：
    - 候选包 `apps-sc2c-onebin.tgz`（`w59-src-rerun-540495f7-1205-063842`）：11 过 1 败（`99-display-appwin.mjs` 通过，`99-display-pywebview.mjs` 报 `frame: window closed: timed out (last=false)`）。
    - 基线包 `w10/apps-sc2b.tgz`（`w59-src-rerun-540495f7-1205-064455`）：11 过 1 败（`99-display-appwin.mjs` 通过，`99-display-pywebview.mjs` 报完全相同的 `frame: window closed: timed out (last=false)`）。
  - 结论：两项均非 `apps-sc2c-onebin.tgz` 或本次代码改动引入；`w11-regress/upload/w59-*` 临时文件已全部清理。

### 验收 5：补丁洁净度、`mcp` 与 `--control <port>`（通过）

- **洁净 `git apply --check`**（上游钉定提交 + `patch-craft-platform.sh` + 已有补丁）：
  - `wordcraft-one-program.patch`：退出码 0（`git apply --check OK`）
  - `gridcraft-one-program.patch`：退出码 0（`git apply --check OK`）
- **`mcp` 子命令**（Node 盒内 `verify-mcp.mjs`）：
  - 命令：`/usr/bin/wordcraft mcp --automation-read-root /tmp --automation-write-root /tmp`（stdin 发 `initialize`、`notifications/initialized`、`tools/list`）
    - 输出摘要：退出码 0，`serverInfo={"name":"wordcraft","title":"WordCraft","version":"0.18.1",...}`，`tools/list` 返回 18 个工具（`list_commands,execute,insert_table,batch,new_document,…`）。
  - 命令：`/usr/bin/gridcraft mcp`（同上 JSON-RPC 请求）
    - 输出摘要：退出码 0，`serverInfo={"name":"gridcraft","title":"GridCraft","version":"0.19.1"}`，`tools/list` 返回 22 个工具（`execute_command,list_windows,list_commands,inspect_workbook,read_range,…`）。
- **`--control <port>` TCP 控制通道**（Chromium 盒内 `bench-acceptance3.mjs`）：
  - WordCraft：`/usr/bin/wordcraft --control 7981 /tmp/bench.docx`，生成 `/root/.config/wordcraft/control-key.local-7981`；经 `nc 127.0.0.1 7981` 发 `auth` + `document.inspect`，退出码 0，输出 `{"id":1,"ok":true,"result":{"authenticated":true}}` 与 `{"id":2,"ok":true,"result":{"blocks":[...,"text":"Benchmark document line 1.",...]}}`。
  - GridCraft：`/usr/bin/gridcraft --control 7979 /tmp/bench.xlsx`，生成 `/run/user/0/gridcraft/control-7979.token`；执行 `/usr/bin/gridcraft send 7979 cell.get '{"cell":"A1"}'`，退出码 0，输出 `{"cell":"A1",...,"input":"Benchmark",...}`。

### 验收 6：文档更新与 `tools/release/` 待改清单（通过）

已更新的 5 份文档：
- `docs/craft-onebin.md`（由原型说明改写为正式使用手册）
- `docs/third-party-programs.md`（新增候选包 `apps-sc2c-onebin.tgz` 完整小节）
- `docs/toolchain-rust.md`（更新 WordCraft / GridCraft 为单二进制配方与 `*-one-program.patch`）
- `docs/images.md`（补充合一包 `/usr/bin/*-cli` 符号链接与 `--programs` 别名及旧包兼容）
- `docs/status.md`（更新 WordCraft / GridCraft 现状条目）

#### 主会话发版需改的 `tools/release/` 明细（本次按要求未改 `tools/release/`）

1. **`tools/release/components.tsv`**：
   - 第 215 行（`cargo wordcraft`）：将构建提交号更新为合入本改动后的提交。
   - 第 216 行（`cargo wordcraft-cli`）：删除。
   - 第 217 行（`cargo gridcraft`）：将构建提交号更新为合入本改动后的提交。
   - 第 218 行（`cargo gridcraft-cli`）：删除。
   - 第 304–305 行（`omit crates wordcraft-cli`、`omit crates gridcraft-cli`）：删除。
2. **`tools/release/stage.sh`**：
   - 第 53 行（`PATCHES_COMMIT`）：更新为包含 `*-one-program.patch` 且移除原型 `*-onebin.patch` 的提交。
   - 第 59 行（`DROPPED`）：新增 `./rust/wordcraft-cli.crates.txt`、`./rust/gridcraft-cli.crates.txt` 以及上版旧的 `h5box/h5box-85545e2.tar.gz`、`h5box/h5box-d005a88.tar.gz`、`h5box/toolchain-c65221e.tar.gz`（按相对上一版实际删减项核对）。
   - 第 68–69 行（`WORDCRAFT_CLI_COMMIT`、`GRIDCRAFT_CLI_COMMIT`）：删除，并在第 322 行 `sed` 中移除 `@WORDCRAFT_CLI_COMMIT@`、`@GRIDCRAFT_CLI_COMMIT@`。
3. **`tools/release/THIRD-PARTY.md.in`**：
   - 文件表：删除第 94 行（`wordcraft-cli.wasm`）与第 97 行（`gridcraft-cli.wasm`）；更新第 93、96 行说明为合一可执行文件（含命令行与 Unix 套接字控制）。
   - 构建记录：删除第 250–251 行（`wordcraft-cli`、`gridcraft-cli`）；在第 248–249 行补充 `wordcraft-one-program.patch` / `gridcraft-one-program.patch` 单二进制与常驻 Unix 套接字控制通道说明。
   - 说明段（第 293、297 行）：去掉独立命令行版的表述。
4. **`tools/release/README-bin.md.in`**：
   - 第 21 行：将“WordCraft 与 GridCraft 各自的两个程序”改为各一个合一程序，说明镜像内自动建 `/usr/bin/*-cli` 符号链接且 `--programs` 点名 `*-cli` 自动映射。
5. **`tools/release/README-src.md.in`**：
   - 第 84–85 行：移除 `wordcraft-cli.wasm`、`gridcraft-cli.wasm` 及 `@WORDCRAFT_CLI_COMMIT@`、`@GRIDCRAFT_CLI_COMMIT@`。
   - 第 120、122 行：重编说明改为单二进制构建与预处理，删除独立 `*-cli.wasm` 说明。

## 返工

### 1. 九项返工改动明细

1. **修正 `ctl` 残留套接字清理条件（两份补丁一致，`5182f0b7`）**：
   - 统一收口为 `owner_process_gone(pid)` + `connect_socket(pid, path)`，覆盖 `run_list`、`--pid` 与默认挑最新窗口三处：
     - 仅当 `UnixStream::connect` 返回 `ErrorKind::ConnectionRefused` **且** `/proc` 存在但 `/proc/<pid>` 为 `NotFound` 时才 `remove_file` 清理残留套接字（进程仍在时不删）。
     - 若属主进程仍在而 `connect` 返回 `ConnectionRefused` / `WouldBlock` / `Interrupted`，带按客户端 PID 抖动（`0–14 ms`）的退避序列 `[20, 25, 30, 35, 40, 45, 50, 50, 50, 50, 50, 50]` ms 重试（最坏覆盖监听 backlog=1 下的 8 路并发峰值，不依赖内核 backlog 修复）；重试仍失败则照实报错、非零退出且不删套接字。
     - `EACCES` 等其它错误（包括目录 `read_dir`、显式 `--pid` 的 `symlink_metadata` 以及 `connect` 阶段）一律不删套接字，照实报错并返回非零退出码（`--list` 遇到活套接字连接失败时也会向 stderr 报错并返回退出码 1）。
   - 同时修正了 `unix_socket_dir()` 在缺少 `XDG_RUNTIME_DIR` 时回退路径重复拼接应用名的问题（`wordcraft_control_key::settings_dir()` 与 `gridcraft::app_dirs::config_dir()` 均已包含 `/wordcraft`、`/gridcraft`，改直接返回，不再二次 `.join("<app>")`）。
2. **`--control <port>` TCP 转发补重绘与空闲窗口 20 连续往返实测（`5182f0b7`）**：
   - WordCraft `control-tcp-fwd` 转发每条请求后立即调用 `fwd_host.repaint_in(egui::ViewportId::ROOT, -1.0)`；GridCraft `control-tcp-fwd` 转发后立即调用 `fwd_ctx.request_repaint()`，与 Unix 通道保持一致。
   - 空闲窗口实测（Chromium 153 盒内，窗口打开并完全静置 1.5 s、全程无其它输入，经 TCP 认证后每条请求前再静置 150 ms，连发 20 条，日志 `log/bench-rework.json`）：
     - **WordCraft**（`--control 7981`，`document.inspect {"text":true}`）：20/20 成功，最小 **9.3 ms**、中位 **11.1 ms**、最大 **30.0 ms**（20 条样本：`[14.9, 13.2, 14.1, 11.3, 11.0, 11.1, 11.1, 9.6, 10.2, 14.6, 30.0, 15.8, 10.7, 14.2, 11.3, 10.7, 10.3, 10.3, 9.3, 9.7]`）。
     - **GridCraft**（`--control 7979`，`cell.get {"cell":"A1"}`）：20/20 成功，最小 **9.8 ms**、中位 **13.4 ms**、最大 **19.3 ms**（20 条样本：`[19.3, 14.4, 13.8, 13.7, 14.0, 14.4, 17.7, 11.7, 9.8, 14.3, 13.8, 12.3, 11.7, 10.9, 12.9, 13.1, 13.7, 10.1, 10.9, 9.8]`）。
3. **服务端与 `ctl` 超时对齐（`5182f0b7`）**：
   - 两边服务端回复期限均取自单一共享常量 **60 s**：WordCraft 复用上游 `craft::automation::control::REPLY_DEADLINE`（`60 s`，经 `UNIX_REPLY_DEADLINE` 导出）；GridCraft 在 `apps/gridcraft/src/control_server.rs` 定义共享 `pub const REPLY_DEADLINE: Duration = Duration::from_secs(60)`，TCP 服务端、Unix 服务端与 `ctl` 共用。
   - 两边 `ctl` 读回复超时均定义为 `REPLY_DEADLINE + 10 s` = **70 s**（严格长于服务端期限，确保界面卡住时服务端先返回超时 / 结果未知错误，不会让 `ctl` 提前退出）。
4. **Unix 服务端读空闲超时（`5182f0b7`）**：
   - WordCraft：复用上游 TCP 服务的 `craft::automation::security::IO_TIMEOUT` = **30 s**（同时设于读/写超时，读克隆句柄同样设置）。
   - GridCraft：上游 TCP 服务仅对首帧认证设了限时、认证后无读空闲超时，故 Unix 服务端取 **60 s**（`UNIX_IDLE_TIMEOUT = 60 s`，写超时 `UNIX_WRITE_TIMEOUT = 30 s`）。
   - 盒内实测静默客户端只连不发：WordCraft 在 **30.02 s** 收到服务端 EOF 断连，GridCraft 在 **60.0 s** 收到服务端 EOF 断连，随后新的 `ctl` 调用均正常成功，名额正确释放。
5. **两份补丁 Unix 协议行为对齐（`5182f0b7`）**：
   - **坏请求处理**：两边对齐为对坏 JSON、非法 UTF-8、非 JSON 对象、缺少字符串 `method`、超长行均返回 `{"id":null,"ok":false,"error":"...; closing the connection"}` 并立即断开连接。实测两程序在 `bad_json`、`bad_utf8`、`non_object`、`missing_method` 四种输入下的错误回复与 `closedAfter: true` 完全一致。
   - **单行长度上限**：各自沿用上游 TCP 通道的常量——WordCraft 为 `craft::automation::security::MAX_REQUEST_BYTES`（**1 MiB**），GridCraft 为 `control_server::MAX_LINE`（**64 MiB**）。差异原因：两者各自继承上游引擎与协议的请求载荷规模（GridCraft 批量写入大表单元格/公式载荷上限更大，WordCraft 按上游 `craft-automation` 安全常量收紧至 1 MiB），保持与各自上游 `--control` TCP 协议一致。
6. **端到端画面断言加固（`3ce6680f`）**：
   - `tests/e2e/steps/99-display-wordcraft.mjs` 与 `99-display-gridcraft.mjs` 新增 `settledShot()`（间隔 200 ms 连续两帧 PNG 字节完全一致才取编辑前基线），在 `ctl` 编辑后先断言 `document.inspect` / `cell.get` 含写入内容，再与稳定基线比对像素变化。
7. **8 并发 `ctl` 用例与返工前失败复现（`3ce6680f`）**：
   - **返工前复现**（旧候选包 `apps-sc2c-onebin.tgz`，盒内对同一窗口并发 8 路 `ctl --pid <pid>`，日志 `log/repro-item7-old.json`）：
     - WordCraft（pid 2）：**1 成功 / 7 失败**，窗口进程仍在（`procStillAlive: true`）但套接字被删（`sockBefore: true → sockAfter: false`），首条错误为 `wordcraft ctl: no running WordCraft window with pid 2 (removed stale socket /run/user/0/wordcraft/control-2.sock: Connection refused (os error 111))`，其余 6 条报 `no socket`，`ctl --list` 输出为空。
     - GridCraft（pid 2）：**3 成功 / 5 失败**，窗口进程仍在但套接字被删，首条错误为 `gridcraft ctl: no running GridCraft window with pid 2 (removed stale socket /run/user/0/gridcraft/control-2.sock: Connection refused (os error 111))`，`ctl --list` 输出为空。
   - **返工后**（`apps-sc2d-onebin.tgz`）：两程序 8 并发均 **8/8 成功**、套接字保留、`ctl --list` 仍列出该窗口；已作为正式断言加入两个端到端步骤文件（page 与 frame 模式）。
8. **点窗口关闭按钮退出并删套接字用例（`3ce6680f`）**：
   - 在两个端到端步骤文件中，对第 2 个窗口先经 `ctl` 保存（WordCraft 调 `engine.execute file.save`、GridCraft 调 `app.save`，消除未保存弹窗），聚焦后定位外壳标题栏 `.frame[data-window="<id>"] .bar button.close` 并用真实鼠标点击关闭，断言进程退出且 `control-<pid>.sock` 被删除（仅在 Firefox 跨源 frame 无法查 iframe DOM 时回退到 `app.quit`）。已在 Chromium 与 Firefox 回归全部通过。
9. **文档对齐（`9f922d56`）**：
   - `docs/craft-onebin.md` 补齐两程序与上游完全一致的全部子命令清单（WordCraft 11 个含 `parity`、`zotero`、`help`；GridCraft 13 个含 `convert`、`check`、`sandbox-check`、`commands`、`functions`、`version`、`help`），将回退路径示例更正为 `$XDG_CONFIG_HOME/<app>/control-<pid>.sock` / `~/.config/<app>/control-<pid>.sock`，并补充“文件名与子命令同名时写成 `./info` 这样的路径”。

### 2. 上游源码五项核实结论

1. **WordCraft 的 Unix 服务是否绕过了 `ControlOptions` 的只读/根目录限制？**
   - **没有绕过**。上游 `craft-automation-0.1.0/src/args.rs:58` 中 `ControlOptions` 仅包含 `port: Option<u16>`、`token: Option<String>`、`token_file: Option<PathBuf>`、`sources: Sources` 四个 TCP 监听/令牌配置字段，不含任何只读模式或读写根目录字段；`apps/wordcraft/src/control_server.rs:354` 也仅用它做 TCP 令牌加载。
   - 文件访问边界（`AutomationRoots` / `wordcraft_engine::file_access`）位于 CLI/MCP 入口层（`apps/wordcraft-cli/src/main.rs` 的 `--automation-read-root` / `--automation-write-root`）以及引擎/控制处理层（`crates/ui-egui/src/control/mod.rs` 的 `write_automation_file` 强制 PNG 校验、拒跟符号链接并走 `file_access`）。桌面 TCP 与 Unix 通道将 `ControlRequest` 投递进同一个 `ControlChannel`，经过同一套控制处理逻辑，无任何权限绕过。
2. **WordCraft Unix 通道里 `begin_injection` / `end_injection` 是否成对；连接常开对界面有何影响？**
   - 上游 WordCraft 及 `craft-ui-contract` **没有 `begin_injection` 函数**：单次输入注入直接通过 `WindowHost::inject_*`（`craft-ui-contract-0.1.0/src/runtime/egui/injected.rs`）向事件队列压步；仅在最后一条控制连接断开时调用一次 `host.end_injection()`（上游 `craft-automation-0.1.0/src/server.rs:101` 的 `if permit.release() { host.end_injection(); }`），用于取消未跑完的注入步骤、松开注入按住的键/鼠标按钮并恢复 Caps Lock。Unix 通道的 `ActiveGuard::drop` 在 `active.fetch_sub(1) == 1` 时调 `end_injection()`，与上游完全一致。
   - 连接一直开着时（`ActiveGuard` 未释放）：普通查询/编辑命令（`document.inspect`、`engine.execute` 等）不会留下按住状态，`Injected.lanes` / `held` 为空，对界面零影响；只有客户端显式发了 `hold: true` 的 `ui.click` / `ui.key` 且不发 `ui.release` 时，该按键/鼠标键会保持按下，直到发送 `ui.release`、窗口失焦（`input_hook` 在 `WindowFocused(false)` 清理）或 30 s 读空闲超时断开触发 `end_injection()`。
3. **`keep_access_tree()` 在监听线程调用，关窗时是否会与界面线程 `accept.join()` 互等死锁？**
   - 经查上游源码：`host.keep_access_tree()` 调用 `egui::Context::enable_accesskit()`（`egui-0.37.0/src/context.rs:4408`），需要拿 `egui::Context` 内部 `RwLock` 写锁；而在 `eframe-0.37.0/src/native/glow_integration.rs:513-525` 的 `save_and_destroy` 中，界面线程先完成 `egui_ctx.on_exit()` 与 `integration.save()`（不持有 `Context` 锁），之后才调用 `app.on_exit()` → `App::finish()` → `control.shut_down()` → `accept.join()`，因此不会与正常退出路径互锁。
   - 为彻底隔离风险，返工已把 `host.keep_access_tree()` 从监听 `accept` 线程移至单连接处理线程 `serve_unix_connection`（用 `Arc<AtomicBool>` 保证仅首次调用），`accept` 线程不再接触 `egui::Context`，`accept.join()` 完全不依赖 UI 状态。
4. **GridCraft 为何加 `!nightly` 条件；`GRIDCRAFT_CONTROL_PORT` 行为是否变化？**
   - 上游 `apps/gridcraft/src/main.rs:540-547` 已明确规定控制通道仅限 stable 构建（Nightly 遇到 `--control`/`--control-token` 直接退出码 2，且 `control_port` 解析本身就带 `(!nightly).then(...)`，绝不继承 stable 的 `GRIDCRAFT_CONTROL_PORT`/`GRIDCRAFT_CONTROL_TOKEN`）。因此上游 TCP 与 `GRIDCRAFT_CONTROL_PORT` 行为在 stable 和 nightly 上都未改变。
   - 为使代码语义更直观，返工将 `control_server::start_default(enable_unix: bool, port: Option<u16>, ...)` 改为仅用 `enable_unix`（`!nightly`）控制 Unix 监听开关，`if let Some(p) = port` 无条件沿用上游 TCP 逻辑。
5. **`main()` 最前端子命令分发名单是否与上游一一对应（含 `help`、`version`）？**
   - **WordCraft**：核对 `apps/wordcraft-cli/src/main.rs:572-801`，`SUBCOMMANDS` 含 10 项（`convert`, `info`, `text`, `inspect`, `render`, `run`, `commands`, `parity`, `mcp`, `zotero`），另 `match cmd` 接受位置参数 `"help"`（第 800 行；不接受位置参数 `"version"`）。返工在 `dispatch_cli_or_ctl()` 补上 `first == "help"`，至此全部 11 个位置子命令与上游 1-to-1 对应（已实测 `wordcraft help` 与 `wordcraft-cli help` 退出 0）。
   - **GridCraft**：核对 `apps/gridcraft-cli/src/main.rs:123-145`，`SUBCOMMANDS` 包含全部 13 个位置子命令（`info`, `convert`, `eval`, `cat`, `run`, `check`, `sandbox-check`, `commands`, `functions`, `mcp`, `send`, `version`, `help`），与上游 `match` 完全 1-to-1 对应（已实测 `gridcraft help`、`gridcraft version`、`gridcraft-cli version` 均退出 0）。

### 3. 新候选包 `apps-sc2d-onebin.tgz` 与重测数字

- **路径**：`/home/admin/h5box-toolchain/w59-onebin/out/apps-sc2d-onebin.tgz`（原 `out/apps-sc2c-onebin.tgz` 未覆盖，sha256 仍为 `d8f6e86a…`）
- **大小**：`162,337,207` B（142 个文件，连打两次 `cmp` 逐字节一致；较 `apps-sc2b.tgz` 减少 `14,072,622` B / `-7.98%`，较 `apps-sc2c-onebin.tgz` 仅增 `+366` B）
- **sha256**：`718b221d9158264e8b40242b1c3cb8cf7f416dc4b2670707db95be2182ed9c28`
- **体积与导入（预处理后，不加 `-O`）**：
  - `wordcraft.wasm`：`60,037,826` B（`gzip -6` `23,785,098` B，`code` `45,201,952`，`data` `14,618,651`，imports `172`，`SYS_fork` **否**，sha256 `5927153d6e188666…`，76,100 循环，17.9 s；较 `apps-sc2c` `+4,015` B）
  - `gridcraft.wasm`：`26,560,607` B（`gzip -6` `9,932,984` B，`code` `20,998,649`，`data` `5,466,350`，imports `167`，`SYS_fork` **否**，sha256 `386bd571e482075a…`，39,298 循环，7.1 s；较 `apps-sc2c` `+2,987` B）
- **CLI 一致性**：`compare-cli.mjs` 14/14 PASS，`compare-gridcraft-cli.mjs` 10/10 PASS。
- **Chromium 153 对称交替 3 轮首帧与资源**（`log/bench-ff-v2.json`，两包 rootfs 均不含 `python3`）：
  - WordCraft：`apps-sc2b` 中位 1,268.9 ms（1,206.9–1,299.1）→ `apps-sc2d-onebin` 中位 **1,282.3 ms**（1,218.2–1,413.5），线程 10 → 11，线性内存 64.49 → 66.20 MiB（+1.71 MiB），静置 2s CPU 0 ms。
  - GridCraft：`apps-sc2b` 中位 1,668.7 ms（642.9–1,695.7）→ `apps-sc2d-onebin` 中位 **816.4 ms**（699.1–1,660.4；快路径均约 643–699 ms，两包偶发同一 ~1 s 首帧边界），线程 1 → 2，线性内存 27.21 → 29.24 MiB（+2.03 MiB），静置 2s CPU 0 ms。
- **连续 5 次 `ctl` 耗时**（`log/bench-rework.json`）：WordCraft 读中位 **80.8 ms** / 写中位 **54.4 ms**；GridCraft 读中位 **30.7 ms** / 写中位 **15.3 ms**。
- **补丁洁净度**：`wordcraft-one-program.patch`（809 行）与 `gridcraft-one-program.patch`（760 行）均通过洁净 `git apply --check`。

### 4. 返工后工作站回归与 `99-display-appwin.mjs` 核查

- **回归结果目录**：`w11-regress/results/w59-src-v2-3ce6680f-1205-083645`（直接调 `regress.sh`，`H5BOX_APPS=.../out/apps-sc2d-onebin.tgz`，计划与上次相同，总耗时 638 s，`w11-regress/upload/w59-*` 已清空）：

| 道 | 通过 | 失败 | 跳过 | 耗时 | 结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| `typecheck` | 1 | 0 | 0 | 1.3 s | ok |
| `unit` | 71 | 0 | 0 | 7.1 s | ok |
| `integration` | 1,495 | 0 | 3 | 522 s | ok |
| `e2e:chromium`（Chromium 153.0.8010.12） | 530 | 1 | 2 | 580 s | FAILED（仅 1 项既有 `99-display-pywebview.mjs`） |
| `e2e:firefox`（Firefox 155.0） | 469 | 0 | 57 | 378 s | ok |
| `e2e-noapps:chromium` | 3 | 0 | 28 | 1.3 s | ok |

- **强化后的 4 条 `ctl` 端到端步骤**（含稳定画面基线、8 并发与点击关闭按钮清理套接字）全部一次通过：

```text
[e2e:chromium 1/2] ok   GridCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on the page (6161 ms)
[e2e:chromium 1/2] ok   GridCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on a frame (6287 ms)
[e2e:chromium 2/2] ok   WordCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on the page (6421 ms)
[e2e:chromium 2/2] ok   WordCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on a frame (5986 ms)
[e2e:firefox 2/3] ok   GridCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on the page (5897 ms)
[e2e:firefox 2/3] ok   GridCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on a frame (4483 ms)
[e2e:firefox 3/3] ok   WordCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on the page (6660 ms)
[e2e:firefox 3/3] ok   WordCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on a frame (5835 ms)
```

- **`99-display-appwin.mjs` 核查结果**：本轮带 `apps-sc2d-onebin.tgz` 的全 6 道并行回归中，`99-display-appwin.mjs` **全部 5/5 项一次通过**（总耗时 9,063 ms，无超时）；`99-display-wordcraft.mjs` 与 `99-display-gridcraft.mjs` 的每个步骤均使用独立浏览器上下文并在 `finally` 中等待办公进程全部退出、套接字移除后调用 `box.shutdown()` 与 `context.close()`，无残留窗口、线程或内存。唯一失败项 `99-display-pywebview.mjs`（`frame: window closed: timed out`）与此前在 `apps-sc2b.tgz` 基线上复现的错误完全相同。
