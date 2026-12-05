# 办公程序合一产品化任务报告（craft-onebin-product）

状态：阶段二已完成（配方与补丁编通、行为对比与 `mcp` 验证通过、候选程序包打包与逐字节复现通过、镜像与测试代码已落盘）；正在执行验收 3 浏览器实测与验收 4 工作站回归。

## 1. 分支与产物位置

- 分支：`task/craft-onebin-product`（基线 `win/main` `1849a7ce`）
- 候选程序包：`/home/admin/h5box-toolchain/w59-onebin/out/apps-sc2c-onebin.tgz`
  - sha256：`d8f6e86a8ad2f529cde7d9ecf7fdbd5269b630d975cc4bcc29951b5a66565829`
  - 大小：`162,336,841` B（142 个文件，较 `w10/apps-sc2b.tgz` 的 `176,409,829` B / 144 个文件减少 `14,072,988` B，约 `-13.42 MiB` / `-7.98%`）
  - 清单与摘要：`apps-sc2c-onebin.files.txt`、`apps-sc2c-onebin.sha256`
  - 基线复现核对：用同样 `tar --sort=name --format=gnu --owner=admin:1000 --group=admin:115 --mtime=@0` 与 `gzip -n` 重打解开的 `w10/apps-sc2b.tgz`（`tar -xzpf`），产物 sha256 `020d34b024dc5f052548c24e41d951569cacbdf84463b2733b15f386513db3b7` 与原包逐字节一致；候选包连打两次 `cmp` 逐字节一致。

## 2. 设计与改动摘要

### 2.1 配方与补丁（`tools/toolchain/rust/`）

- 正式配方 `craft/wordcraft.env`、`craft/gridcraft.env` 改为只出桌面程序（`CRAFT_PACKAGES` / `CRAFT_BINS` 仅保留 `wordcraft` / `gridcraft`），接入 `patches/wordcraft-one-program.patch` 与 `patches/gridcraft-one-program.patch`。
- 删除原型阶段留下的 `craft/*-onebin.env` 与 `patches/*-onebin.patch`。
- 两个正式补丁的设计保持一致：
  - 将 `wordcraft-cli` / `gridcraft-cli` 作为库链入桌面程序；在 `main()` 最开头（日志、配置、窗口栈初始化之前）按 `argv[0]`（`*-cli`）或 `argv[1]` 子命令分流。
  - 桌面模式常驻每进程 Unix 域套接字控制通道：`$XDG_RUNTIME_DIR/<app>/control-<pid>.sock`（无 `XDG_RUNTIME_DIR` 时退到 `<settings_dir>/<app>/control-<pid>.sock`），目录权限 `0700`、套接字 `0600`，进程退出或 `Drop` 时 unlink。
  - 认证取舍：Unix 域套接字依赖目录 `0700` 与套接字 `0600` 权限，不再额外落 token 文件（避免 `SIGKILL` 遗留孤立 token 文件、省去一次握手往返、补丁更小）；若客户端在 Unix 套接字上主动发送 `{"method":"auth",...}`，服务端回 `{"id":...,"ok":true,"result":{"authenticated":true}}` 保持兼容。显式传入 `--control <port>` 时上游 TCP 监听与 token 认证原样保留，并与 Unix 套接字复用同一 `ControlRequest` 通道。
  - WordCraft 的 Unix 套接字服务器在收到首个 Unix 客户端连接时才惰性启用 `keep_access_tree()`，正常启动不额外建立 AccessKit 树；`control.port.is_none()` 的 Start 屏幕判定原样保留。
  - `ctl [--pid PID] <method> [params-json]` 与 `ctl --list` 纯标准库实现（无新增 crate，无 `SYS_fork` 导入）：`--list` 跳过并清理失效套接字，查询各存活窗口的 `ui.inspect`，按 `mtime desc, pid desc` 每行输出 `{"pid":...,"socket":...,"documents":[...]}`；未指定 `--pid` 时连最新窗口；无运行窗口时返回退出码 1 并在 stderr 给出清晰提示。

### 2.2 镜像脚本与测试（`tools/mkrootfs.mjs`、`tests/`）

- `tools/mkrootfs.mjs`：当 `appsDir` 没有独立 `wordcraft-cli.wasm` / `gridcraft-cli.wasm` 时，安装 `wordcraft` / `gridcraft` 同时在镜像内建符号链接 `/usr/bin/wordcraft-cli -> wordcraft`、`/usr/bin/gridcraft-cli -> gridcraft`；`programs` 点名 `wordcraft-cli` / `gridcraft-cli` 时自动映射到对应桌面程序；旧程序包（含独立 `*-cli.wasm`）保持原有独立文件行为。
- `tests/integration/rootfs.test.ts`：新增对合一包（符号链接与别名映射）与旧包（独立二进制）两种布局的覆盖用例（23/23 通过，2 条因本目录无 `demo/apps` 跳过）。
- `tests/integration/wordcraft.test.ts`、`tests/integration/gridcraft.test.ts`：跳过条件改为桌面与 CLI 二进制均不存在时才跳过。
- `tests/e2e/steps/99-display-wordcraft.mjs`、`tests/e2e/steps/99-display-gridcraft.mjs`：跳过条件只检查桌面 `.wasm`；新增 page 与 frame 两组 `ctl` 端到端步骤（桌面启动 → `ctl` 读写校验与像素变化 → 核对 `onPortal` 无回调且 `/proc/net/tcp`、`tcp6` 无监听端口 → 启第二个窗口 → `ctl --list` 列出两窗口 → `--pid` 分别独立编辑 → 退出并验证套接字清理）。

## 3. 验收进展

### 验收 1：体积与 `SYS_fork` 核对（已通过）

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

- 预处理耗时（`tools/prepare-wasm.mjs`，不加 `-O`）：
  - WordCraft：`79,934,118 -> 60,033,811` B，插信号检查 `76,099` 处循环，耗时 `20.1s`（release 编链 `8m46s`）。
  - GridCraft：`34,719,240 -> 26,557,620` B，插信号检查 `39,297` 处循环，耗时 `11.7s`（release 编链 `4m18s`）。
- 依赖核对：`out/wordcraft/crates.txt`、`out/gridcraft/crates.txt` 与原型一致，无任何新增外部 crate。

### 验收 2：行为一致（已通过）

以 `apps-sc2b.tgz` 的 `wordcraft-cli.wasm` / `gridcraft-cli.wasm` 为对照，运行原样 `prototypes/craft-onebin/compare-cli.mjs` 与 `compare-gridcraft-cli.mjs`：

- WordCraft：14/14 项 `PASS`（`info`、`text`、`inspect`、`commands --json`、`run`、`convert`、`render`、错误用例、无 root / 拒绝连接的 `mcp`、`wordcraft mcp` 与 `wordcraft-cli mcp` 均为 18 个工具、`--version`、`--help`），输出 `ALL BEHAVIOR COMPARISONS PASSED`。
- GridCraft：10/10 项 `PASS`（`cat`、`cat --csv`、`cat --formulas`、`eval`、`eval --in --json`、`run`、`info --json`、缺文件退出码 1、`help`、`--version`），输出 `ALL GRIDCRAFT BEHAVIOR COMPARISONS PASSED`。

### 验收 3：Chromium 启动与资源开销（进行中）

正在 `h5box-playwright:1.63-all` 中运行成对交替测量（`bench-acceptance3.mjs`，等待工作站排程锁）。完成后补充首帧、线程数、线性内存、2 秒空转 CPU 差值及 5 次连续 `ctl` 耗时。

### 验收 4：工作站回归（待执行）

待验收 3 完成后提交工作站回归（`H5BOX_APPS=.../apps-sc2c-onebin.tgz`，按 `npm run regress -- --plan --json --since win/main` 跑 Chromium 与 Firefox），失败项以 `w10/apps-sc2b.tgz` 同计划对照。

### 验收 5：补丁洁净度、`mcp` 与 `--control <port>`（部分完成，TCP 随验收 3 脚本核验）

- 洁净基线（上游钉定提交 + `patch-craft-platform.sh` + 已有补丁）执行 `git apply --check`：
  - `wordcraft-one-program.patch`：退出码 0（OK）
  - `gridcraft-one-program.patch`：退出码 0（OK）
- Node 盒内 `mcp` 子命令验证（`verify-mcp.mjs`）：
  - `wordcraft mcp --automation-read-root /tmp --automation-write-root /tmp`：退出码 0，`serverInfo.name="wordcraft"`, `version="0.18.1"`，`tools/list` 返回 18 个工具。
  - `gridcraft mcp`：退出码 0，`serverInfo.name="gridcraft"`, `version="0.19.1"`，`tools/list` 返回 22 个工具。
- `--control <port>` TCP 验证：随 `bench-acceptance3.mjs` 在 Chromium 中验证（WordCraft 端口 7981 读 `control-key.local-7981` + `auth` + `document.inspect`；GridCraft 端口 7979 用 `gridcraft send 7979 cell.get`）。

### 验收 6：文档更新与 `tools/release/` 清单（待执行）

回归通过后更新 `docs/craft-onebin.md`、`docs/third-party-programs.md`、`docs/toolchain-rust.md`、`docs/images.md`、`docs/status.md`，并在终版报告中列出主会话发版需改的 `tools/release/` 明细。
