# 任务书：办公程序合成一个可执行文件（产品化）

> 2026-12-05 写，交给用户电脑上能连工作站的 agent（要用工作站的工具链）。共用的规矩见 [README.md](README.md)。
> 原型已做完并合入，结论与数字在 [craft-onebin.md](../craft-onebin.md)，补丁与脚本在主干上。这份是把它做成正式功能。

## 用户定的（12-05）

- 办公程序合一做成正式功能：“文档”“表格”各只发一个程序，双击开界面、命令行无头处理文件、命令行控制开着的窗口，不靠 MCP。
- 控制通道不用 TCP 端口：每个窗口一个按进程号命名的 Unix 套接字。原因：盒里的端口不分回环，控制端口一监听就进 `onPortal`
  （演示页列出、可预览、可分享，`stopPortal` 会结束程序），两个窗口还会抢同一个端口。**不改内核**：“只绑回环的端口不进 `onPortal`”
  不可取，Vite 等开发服务器默认只绑 `localhost`，那样它们就预览不了了。

## 要做

### 1. 配方与补丁（`tools/toolchain/rust/`）

1. 发版配方 `craft/wordcraft.env`、`craft/gridcraft.env` 直接带上合一的补丁；删掉 `craft/*-onebin.env`。不再单独产出 `*-cli.wasm`
   （`CRAFT_BINS` 只留桌面版；CLI 的 crate 作为库被桌面版引用）。补丁名可以改得像产品（如 `wordcraft-one-program.patch`），
   照旧不重排上游的文件；分发仍放在 `main()` 最前面，早于日志、设置目录、窗口的任何初始化。
2. 控制通道（两个程序都做）：
   - 桌面版启动就在 `$XDG_RUNTIME_DIR/<程序名>/control-<pid>.sock` 上监听（没有 `XDG_RUNTIME_DIR` 时用设置目录下的同名子目录；
     目录 0700、套接字 0600），退出时删掉自己的套接字。协议照上游的控制协议（一行一条 JSON）；认证留不留由你按补丁大小定，
     留的话令牌文件与套接字放一起、同样按进程号命名。上游的 `--control <端口>` 与环境变量照旧可用（显式要了才开 TCP），不删。
   - `wordcraft ctl [--pid PID] <方法> [参数 JSON]`、`gridcraft ctl …` 同样的用法；`ctl --list` 列出在跑的窗口（进程号、开着的文档）。
     没给 `--pid` 时连最新的一个；连不上的残留套接字跳过并删掉。成功退出 0，回复原样一行到标准输出；失败退出 1、错误到标准错误；
     没有开着的窗口时照直说。只用标准库，不加依赖。GridCraft 上游的 `send <端口>`、`mcp --connect` 照旧。
   - 先核实 `wasm32-wali-linux-musl` 的标准库有 `std::os::unix::net` 且在盒里能用（盒里的 Wayland 与会话总线都是 Unix 套接字）；
     不行就走“提问”，不要退回 TCP。
3. 两个合成产物都不得导入 `SYS_fork`；补丁要能在钉住的提交加已有补丁的干净树上 `git apply --check`。

### 2. 程序包（候选包）

- 照 [third-party-programs.md](../third-party-programs.md) 里 `apps-sc2a-latex.tgz` 那一节的打法：先用同一条 `tar … | gzip -n` 重打
  `w10/apps-sc2b.tgz` 逐字节复现，再换上新的 `wordcraft.wasm`、`gridcraft.wasm`，去掉 `wordcraft-cli.wasm`、`gridcraft-cli.wasm`，
  出 `apps-sc2c-onebin.tgz`（旁边放 `.files.txt` 与 `.sha256`），放自己的目录，**不放进 `w10/`**、不改 `regress.sh`、`preview.sh` 的默认包。
- 预处理用 `tools/prepare-wasm.mjs`，不加 `-O`，同发版。

### 3. 镜像与测试

- `tools/mkrootfs.mjs`：`/usr/bin/wordcraft-cli`、`/usr/bin/gridcraft-cli` 成为指向桌面版的符号链接（包里没有 `*-cli.wasm` 时）；
  旧的包里还有 `*-cli.wasm` 时照旧装那个文件。`programs` 里写 `wordcraft-cli` 等于要 `wordcraft`。`NAMED_ONLY`、`WANTS` 跟着改。
  `tests/integration/rootfs.test.ts` 补两种包的断言。
- 现有用 `/usr/bin/*-cli` 的测试（集成 `wordcraft.test.ts`、`gridcraft.test.ts`，e2e `99-display-wordcraft.mjs`、`99-display-gridcraft.mjs`）
  在新包上照样过；它们按 `*-cli.wasm` 在不在决定跳过的，改成看桌面版。不为了过而放宽已有断言。
- 新加 e2e 步骤（放进上面两个步骤文件，页面与 frame 各一遍；Firefox 够不到的照已有写法跳过并写原因）：经桌面开“文档”打开一份文档，
  `box.exec` 跑 `wordcraft ctl` 插入一段字、`document.inspect` 读回看得到；窗口的画面变了；整个过程 `onPortal` 没有触发、
  `listeningPorts()` 没有多出端口；再开第二个“文档”，`ctl --list` 两个都在，`--pid` 各改各的。“表格”同样一步（填一格、读回）。

## 先读

- 本目录 `README.md`；`AGENTS.md`（整份，用读文件的工具读）；`tools/toolchain/rust/AGENTS.md`。
- [craft-onebin.md](../craft-onebin.md)（原型的做法与数字）；`tools/toolchain/rust/patches/*-onebin.patch` 与 `prototypes/craft-onebin/`。
- [toolchain-rust.md](../toolchain-rust.md) 的“ArtCraft 应用”；[third-party-programs.md](../third-party-programs.md) 两个办公程序的“编法”与 sc2a-latex 一节；
  [images.md](../images.md)（`programs`）；[testing.md](../testing.md) 的“命令”；[handover.md](../handover.md) 第 5、6 节（工作站回归、`H5BOX_APPS=`）。
- 上游源码（构建目录里展开的）：两个桌面版的 `main.rs` 与控制服务（WordCraft `apps/wordcraft/src/control_server.rs`、`crates/ui-egui/src/control/`，
  GridCraft 的对应处）、`docs/control-protocol.md`。

## 环境

- 代码：分支 `task/craft-onebin-product`，从 `origin/main` 开，单独的工作树。
- 工作站目录 `~/h5box-toolchain/w59-onebin/`，容器名 `h5box-w59-onebin-*`；照 `w57-onebin/` 的 `build.sh`、`run.sh` 写自己的
  （镜像 `h5box-toolchain-rust:sc1`，0–15 号核，16 个任务，经 `with-lock.mjs` 排队，`CRAFT_REUSE_SOURCES=1`）。上次全量：“文档”约 9 分钟、
  内存峰值约 15 GB，“表格”约 4 分钟。开工前看 `df -h ~`（现在约 53 GB 可用，一棵构建树约 15 GB）；不够就走“提问”。

## 不做

- 不改内核（`src/kernel/`、`src/runtime/`、`src/shared/`、`src/wasm/`）、`tools/release/`、`.github/`；`tools/release/` 里要跟着改的
  （`components.tsv` 的 `*-cli` 几行、`stage.sh`、三个模板）列进报告，发版时主会话改。
- 不换演示站、预览站，不改工作站 `w10/`、`w11-regress/` 与 `w48-preview/` 的脚本和默认包；不删 MCP；不联系上游。

## 验收

1. 体积表：两个新产物与 `apps-sc2b.tgz` 里的四个比（字节、`gzip -6`、代码段、数据段），整包前后的字节与文件数；有没有导入 `SYS_fork`。
2. 行为对照：`prototypes/craft-onebin/compare-*.mjs` 拿 `apps-sc2b` 里的 `*-cli.wasm` 当对照，对新的 `*-cli` 链接与 `<程序> <子命令>` 全过。
3. 启动与资源：Chromium 里开“文档”“表格”到首帧的时间、进程的线程数与线性内存，新旧包各量（控制通道常开的代价）；`wordcraft ctl` 5 次的耗时。
4. 工作站回归，`H5BOX_APPS` 指候选包：照 `npm run regress -- --plan --json --since origin/main` 的计划，Chromium 与 Firefox；败的逐条拿
   `apps-sc2b.tgz` 在同一环境同一计划对照，写出哪些是新包带来的。新加的 e2e 步骤贴结果行。
5. 补丁在干净的上游树上 `git apply --check` 通过；`mcp` 子命令与 `--control <端口>` 仍可用（各一条命令与输出）。
6. 文档：`craft-onebin.md` 改成正式功能的手册（用法、控制通道、套接字位置、与上游的差别、数字），`third-party-programs.md` 加候选包一节
   （照 sc2a-latex 那节写：换下的文件表、补丁、编法、导入表、crate 清单、回归），`toolchain-rust.md`、`images.md`、`status.md` 跟着改。

## 交付

照 `README.md`。分支 `task/craft-onebin-product`；工作站目录 `~/h5box-toolchain/w59-onebin/`（候选包、产物、日志、`SHA256SUMS`）。
做完一大步（配方与补丁编通、候选包、回归）各推一次并更新报告。
