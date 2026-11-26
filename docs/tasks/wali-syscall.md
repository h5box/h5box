# 任务书：wali-musl 的 `syscall()` 不带 fork，Rust 程序不再整个过 Asyncify

> 2026-11-27 写，交给接手的人在工作站上独立完成。做完后把结果并进 [toolchain.md](../toolchain.md)、
> [toolchain-rust.md](../toolchain-rust.md)、[webgpu.md](../webgpu.md)、[third-party-programs.md](../third-party-programs.md)
> 与 [status.md](../status.md)，删掉这份文件。

## 目标

- 只是经 `syscall()` 用到 futex 一类调用的程序，不再导入 `wali.SYS_fork`，prepare-wasm 不再给它们做 Asyncify。
- 受益的程序重编进一个新的程序包，量清改前改后的体积与速度，过门槛。
- 真要 fork 的程序（`fork()`、`posix_spawn`、`std::process::Command`）照旧能 fork。

## 现状

- std 的锁（futex）和 parking_lot 经 libc 的 `syscall()` 进内核。wali-musl 的 `syscall()`（`arch/wasm32/syscall_var.h` 的
  `__syscall_vargs`）按号分派到各个调用的导入，`SYS_fork` 也在里面。所以只要链进 `syscall()`，程序就导入 `wali.SYS_fork`，
  prepare-wasm 给整个程序做 Asyncify。只有 std、4 个线程抢一把 `Mutex` 的程序也是这样（toolchain-rust.md“Asyncify”）。
- 代价：wgpu-rs-triangle 预处理前后 5,446,587 → 6,640,574 字节；WordCraft 桌面版 78.24 → 94.88 MB；第一帧更晚，
  每帧多花进程一侧的时间（数在 webgpu.md“数字”与 toolchain-rust.md 的 WordCraft 实测）。
- 用 `Command` 的程序经 `posix_spawn` 导入 fork（`patches/wali-musl-posix-spawn-fork.patch`），这些照旧过 Asyncify。
- `patch-rustix.sh` 的 epoll 修正要加 `--wali-epoll` 才打：egui 的四个示例带了；`wgpu-rs-*` 没带，rustix 1.1 按 16 字节读 epoll
  事件，两个描述符同时就绪时会读错（toolchain-rust.md“rustix 1.1 的 epoll”）。

## 先读

- `CLAUDE.md`、`AGENTS.md`（记忆里的“环境”一条是工作站的规矩）。
- toolchain.md 里 wali-musl 与补丁的部分、`tools/toolchain/Dockerfile`；toolchain-rust.md 的“Asyncify”与镜像一节。
- `tools/prepare-wasm.mjs` 开头（什么导入会触发 Asyncify）；`patches/wali-musl-syscall-var-*.patch`。

## 要做的

1. **libc**：`syscall()` 对 `SYS_fork`、`SYS_vfork` 回 `ENOSYS`，不引用它们的导入。能并进现有的 `wali-musl-syscall-var-*.patch`
   就并，不另起一套。先查 box 里有没有程序真靠 `syscall(SYS_fork)`。
2. **镜像**：C 与 Rust 工具链镜像打新标签（不覆盖 `g12`、`g14` 与别的已有标签），Rust 镜像以新的 C 镜像为底。
3. **哪些程序变了**：程序包里每个链了 `syscall()` 的程序（C 与 Rust），比较改前改后的导入，列出不再要 Asyncify 的、仍要的及原因。
   预计有 `wgpu-rs-*`、egui 四个示例、WordCraft 两个程序、wl-copy、wl-paste、rg、fd；以实测为准。只重编有变化的。
4. **rustix 的 epoll 修正改成默认**：去掉 `--wali-epoll` 这个开关，只留一条路。
5. **程序包**：以当时回归默认用的包为底，只换重编的程序，别的文件逐字节相同（列出比对结果），字节数与 sha256 记进 third-party-programs.md。
6. **量**：改前改后的链接后、预处理后、gzip 后的字节数；工作站空闲时 Chromium 153 上 wgpu-rs-triangle（gles、webgpu）、
   一个 egui 示例、WordCraft 20 页文档的第一帧与每帧进程一侧的时间。口径照 webgpu.md“数字”与 toolchain-rust.md 的 WordCraft 实测。
7. **门槛**：在工作站上跑 Node、Chromium、Firefox。`--plan-file` 用 `npm run -s regress -- --plan --json --since <main>`，
   再加上重编程序的步骤与测试文件（程序包的变化计划看不到）：`99-display-wgpu-rs`、`99-display-egui`、`99-display-wordcraft`、
   `77-rust`、`rust.test.ts`、`wordcraft.test.ts`，以及别的用到这些程序的。
8. **文档与发版模板**：上面几份手册；`tools/release/README-src.md.in` 里重编程序那几行的工具链提交；`stage.sh` 的 `PATCHES_COMMIT`
   改成含全部补丁的提交。

## 不做

- 不改 fork、`posix_spawn` 的做法，不给真要 fork 的程序去掉 Asyncify。
- 不发版，不碰演示。

## 交付

- 从 main 开工。WordCraft 正在合入 main，主会话合好后会告诉你提交；之后再合一次 main，再重编 WordCraft。
- **提交**：在自己的分支上，格式照 CLAUDE.md（中文 `type:说明`，下面每行 `- 描述`），推到远端。
- **回报**：哪些程序不再过 Asyncify、哪些仍要及原因；体积与速度的改前改后；新程序包的路径、字节数与 sha256；
  门槛的结果目录与各道的数；没做的和原因。主会话审过后合入。

## 规矩

- 工作站：只在 `~/h5box-toolchain/` 下用自己的目录（用一个自己的前缀），Docker 名字以 `h5box-` 开头；不装宿主的包、
  不用 sudo、不 `docker prune`，只删自己建的。最多用 0-15 号线程；多核的编译与回归经 `w11-regress/with-lock.mjs` 排队
  （`regress.sh` 自己排队）。
- 别人的东西不动：`w10/` 里已有的包不覆盖；别的目录（`w48-*`、`wordcraft-*`、`egui-*`、`demo-*`）、演示的容器 `h5box-demo`
  与用户自己的仓库都只读或不碰。不打印任何令牌，不看容器的环境变量。
- 许可与隐私：不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
- 先减后增：改完只留一条路径，不留开关与旧镜像的两套配方。
