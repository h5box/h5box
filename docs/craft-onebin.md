# 办公程序合一与命令行控制

> 现状：7 款办公与创作程序（`wordcraft`、`gridcraft`、`deckcraft`、`pdfcraft`、`modeling`、`cadcraft`、`photocraft`）各编为单个 `.wasm`（0 `wali.SYS_fork`、不过 Asyncify），集桌面、无头 CLI（`/usr/bin/<app>-cli` 链接或 `<app> <子命令>`）与常驻每进程 Unix 域套接字 `ctl` 于一体。配方与补丁在 `tools/toolchain/rust/craft/*.env`、`patches/*-one-program.patch`（加 `{wordcraft,deckcraft}-ctl.patch`）；镜像链接见 [images.md](images.md#程序选择依赖与取舍)，盒内 `/usr/bin/ctl` 与 `/usr/share/doc/h5box/office-ctl.md` 见 `tools/userland.mjs`，现行 7 份体积与许可见 [third-party-programs.md](third-party-programs.md)，单程序构建坑见 [toolchain-rust.md](toolchain-rust.md#artcraft-应用)，取代 MCP/TCP 的背景见 [craft-mcp-explore.md](craft-mcp-explore.md)。

## 设计取舍与跨模块约定

- **为何用每进程 Unix 套接字而非 TCP / MCP**：不进端口表与 `/proc/net/tcp*`，不会触发 `box.onPortal` 或被 `stopPortal` 误杀；按 PID 命名（`$XDG_RUNTIME_DIR/<app>/control-<pid>.sock`，`box.display.enable()` 后固定 `/run/user/0/<app>/`）避免多窗口 `EADDRINUSE`；目录 `0700` / 套接字 `0600` 替代 token 文件，省认证往返且防 `SIGKILL` 留孤立 token（仍兼容主动发 `{"method":"auth"}` 回 `{"authenticated":true}`）。
- **入口分流与同名文件绕法**：`main()` 早于图形与配置初始化按 `argv[0]`（`*-cli`）→ `ctl` → 位置子命令分流（完整列表见各 `*-one-program.patch`；**`modeling` 例外：先判 `ctl` 再判 `argv[0]`**，且认 `solidcraft-cli`/`modeling-cli`，故 `modeling-cli ctl` 进 `ctl`）；`<app> --help`/`--version` 归桌面、`<app>-cli` 归 CLI，文件名撞子命令时写路径（如 `./info`）。`cadcraft` 在分流前先答 `--dwg-worker`。
- **懒启用辅助树**：`wordcraft`、`deckcraft`、`pdfcraft` 仅在首个控制客户端连入时于连接线程调 `host.keep_access_tree()`（不阻塞监听线程 `join`），常规打开无 AccessKit 开销。
- **选窗排序、失效套接字守卫与超时配合**：无 `--pid` 与 `--list` 均按套接字 `mtime` 降序、PID 降序选最新（同秒启动或碰过文件时间会影响选窗）；仅在 `ECONNREFUSED` 且 `/proc/<pid>` 确认不存在时删套接字（`photocraft` 直接判 `Path::exists()` 未另查 `/proc` 目录；活进程遇监听队列满只退避重试、不删文件）；服务端等界面回复期限 **60 s**、客户端读超时 **70 s**，确保先收到服务端超时回复（除 `modeling` 仅回普通超时外，余 6 款均区分是否已开始/结果未知）。
- **盒内 `/usr/bin/ctl` 约束**（`tools/userland.mjs`）：仅镜像含 BusyBox 或 bash 时安装（纯 toolbox 镜像无 POSIX shell，只放 `office-ctl.md`）；**无参** `ctl --list` 先扫目录里的 `control-*.sock` 再调对应程序，避免空闲列表触发按需 `.wasm` 下载（带 `<app>` 时直接 `exec <app> ctl --list`），并过滤 `"no running ... windows"` 提示保持静默、将退 0 但带其他非空 stderr 的结果转为退 **1**。

## 各程序行为差异与易踩坑

- **WALI 拒 TCP `--control` 与裁剪分化**：`wordcraft`/`gridcraft`/`deckcraft` 保留上游 TCP `--control` 及 `*_CONTROL_PORT`（复用同一 `ControlRequest` 通道）；`pdfcraft`、`modeling`、`cadcraft`、`photocraft` 在盒内拒 `--control`（`pdfcraft`/`modeling`/`photocraft` 同时拒 `--control-token*`）并忽略对应环境变量（`PDFCRAFT_CONTROL_*`、**`SOLIDCRAFT_CONTROL_PORT`**［`modeling` 沿上游前缀而非 `MODELING_`］、`CADCRAFT_CONTROL_PORT`、`PHOTOCRAFT_CONTROL_*`；原生构建不受影响）。另：`cadcraft` 禁 `mcp --connect`/`--launch`，`modeling` 裁 `mcp`（留 `licences`/`licenses`），`photocraft` 裁 `mcp`/`serve`、主入口传 `mcp`/`serve`/`help` 退 2（`photocraft-cli help` 仍走 clap）且忽略 `PHOTOCRAFT_AUTOMATION_{READ,WRITE}_ROOT`。
- **单实例与回退目录**：`pdfcraft` 默认仍走单实例转交，开第二独立进程与套接字须传 `--new-window`（`modeling`/`photocraft` 在 WALI 关单实例）；无 `XDG_RUNTIME_DIR` 时 `cadcraft`/`photocraft` 先读 `*_CONFIG_DIR`，其余回退 XDG/settings 目录。
- **服务端限额与断连**：并发连接上限均 **16**；空闲连接读超时后自动断开并释放名额（`wordcraft`/`deckcraft` 走上游 `IO_TIMEOUT` **30 s**，`gridcraft`/`pdfcraft`/`modeling`/`cadcraft`/`photocraft` 为 **60 s**）；单行上限 `wordcraft`/`pdfcraft` **1 MiB**、`photocraft` **4 MiB**、`gridcraft` **64 MiB**、`deckcraft`/`cadcraft` **256 MiB**（`cadcraft` 全局缓冲 **512 MiB**、满队回 `busy`/`not-run`），`modeling` 沿上游 `MAX_LINE`；坏请求（超长行、坏 JSON、非对象或缺 `method`）回复错误 JSON 后**立即断开连接**（非法 UTF-8 亦断连）。
- **`ctl` 跨程序分歧**（脚本解析易踩坑）：
  - **错误流与退出码**：服务端回 `"ok":false` 时除 `modeling`/`photocraft` 外其余 5 款 stdout 为空、纯文本写 stderr（退 1），**`modeling`/`photocraft` 把 JSON 错误行打到 stdout**（退 1）；无参调 `<app> ctl` 这两款打 stdout 退 0、余 5 款写 stderr 退 1；`photocraft ctl` 参数错（含非对象 params，且不认 `--pid=`/`--out=` 等号写法）退 **2**，`/usr/bin/ctl` 仅未知命令或未装程序退 **2**（转发后沿用各程序退出码）。
  - **`--list` 与 `--out`**：`pdfcraft` 查 `ui.state`、余查 `ui.inspect`；**`modeling` 键名为 `"state"`（非 `"documents"`）**；无存活窗口时除 `modeling` 静默外，余 6 款均 stdout 为空、stderr 写 `"no running ... windows"` 提示并退 0（无参 `/usr/bin/ctl --list` 过滤该提示保持静默）；连错退出码 `photocraft` 无活窗时写首条连错到 stderr 仍退 **0**（经无参 `/usr/bin/ctl --list` 会因非空 stderr 转退 1）、有活窗时静默略过连错退 0（仅读目录失败退 1），`modeling` 仅无一存活时退 1，余 5 款有任一连错即退 1。`--out <file>` 仅 4 款支持：`pdfcraft`（解码 `ui.screenshot` `base64` 并从 stdout 剥除）、`cadcraft`（`ui.screenshot` 注入 `path`/复制，`ui.render` 解码并剥除）、`modeling`（仅 `ui.screenshot` 注入绝对 `path`）、`photocraft`（写盘但 stdout 仍保留原 base64）。
- **关闭命令、命令发现与待重编补丁**：
  - 关闭：`wordcraft` 脏文档须 `app.quit '{"force":true}'`；`deckcraft` 脏文档 `app.quit '{}'` 弹关闭守卫、`{"save":true}` 遇未命名脏文档报错，须先 `file.save '{"path":"..."}'`；`pdfcraft` 用 `ui.quit`（`ui.commands` 须存活窗口，离线用 `pdfcraft-cli tools`）；`modeling` 须 `app.quit '{"force":true,"ask":false}'`（`ui.inspect` 序号坑见 [toolchain-rust.md](toolchain-rust.md#三维建模)）；余 3 款用 `app.quit`。
  - `deckcraft-cli commands` 位置参数是子串过滤，传 `--json` 静默空输出（退 0），取 JSON 用 `deckcraft ctl engine.commands`。
  - **包未重编差异**：主干配方已含 `wordcraft-ctl.patch`（`file.open`/`file.new`/`file.newFromTemplate` 离启动页）与 `deckcraft-ctl.patch`（直接以引擎/UI 命令作 `<method>` 与 `engine.commands` 搜索），但 `apps-sc3o-photo.tgz` 仍为 v0.9.0 旧份（[third-party-programs.md](third-party-programs.md)），重编前 `wordcraft` 停在启动页、`deckcraft` 须经 `engine.execute` 包装。

## 实测数据（合一 vs 拆分基线）

测于 2026-12-05，`h5box-toolchain-rust:sc1` 合一候选包 `apps-sc2d-onebin.tgz` 对照拆分基线 `apps-sc2b.tgz`（预处理后、不加 `-O`、0 `SYS_fork`；现行 7 款体积见 [third-party-programs.md](third-party-programs.md)）：

| 产物 | 方案 | 字节数 | `gzip -6`（B） | `code` 段 | `data` 段 | imports |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `wordcraft` + `-cli` | 拆分 `apps-sc2b`（2 文件） | 87,908,509 | 34,295,281 | 65,335,683 | 22,285,890 | 172 / 165 |
| `wordcraft.wasm` | 合一 `apps-sc2d-onebin` | 60,037,826 | 23,785,098 | 45,201,952 | 14,618,651 | 172 |
| `gridcraft` + `-cli` | 拆分 `apps-sc2b`（2 文件） | 36,350,310 | 13,499,630 | 29,185,819 | 7,040,165 | 167 / 151 |
| `gridcraft.wasm` | 合一 `apps-sc2d-onebin` | 26,560,607 | 9,932,984 | 20,998,649 | 5,466,350 | 167 |

相比独立桌面版，合入 CLI 与控制口仅增 **163 KB**（WordCraft，`gz6` +58 KB）与 **331 KB**（GridCraft，`gz6` +118 KB）；两程序合计省 **37.7 MB**（`gz6` 14.1 MB），整包 `.tgz` `176,409,829 → 162,337,207 B`（−14.07 MB / −7.98%，144 → 142 文件）。

工作站 `h5box-playwright:1.63-all`（Chromium 153.0.8010.12），两包交替 3 轮开小文档/工作簿至首帧，静置 1 s 采内存/线程，量 2 s 空闲 CPU；`ctl` 为预热 1 次后 `box.exec` 连跑 5 次中位：

| 应用 | 版本 | 首帧中位（范围，ms） | 线程 | 线性内存（`box.usage()`） | 静置 2s CPU | `ctl` 中位（范围，ms） |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| WordCraft | 拆分 `apps-sc2b` | 1,268.9（1,206.9–1,299.1） | 10 | 64.49 MiB | 0 ms | — |
| WordCraft | 合一 `apps-sc2d-onebin` | 1,282.3（1,218.2–1,413.5） | 11 | 66.20 MiB（+1.71 MiB） | 0 ms | `document.inspect` **80.8**（41.6–92.5）；`engine.execute(text.insert)` **54.4**（35.4–65.5） |
| GridCraft | 拆分 `apps-sc2b` | 1,668.7（642.9–1,695.7） | 1 | 27.21 MiB | 0 ms | — |
| GridCraft | 合一 `apps-sc2d-onebin` | 816.4（699.1–1,660.4） | 2 | 29.24 MiB（+2.03 MiB） | 0 ms | `cell.get` **30.7**（18.3–37.4）；`engine.execute(cell.set)` **15.3**（14.4–17.2） |

常驻监听线程阻塞在 `accept()` 上，静置 CPU 增量为 0；线性内存多 1.7–2.0 MiB（1 条监听线程栈及合并入的 CLI 段）。
