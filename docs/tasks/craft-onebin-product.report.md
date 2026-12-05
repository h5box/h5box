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
