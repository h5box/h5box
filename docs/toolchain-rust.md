# Rust 工具链运行手册

在盒外把 Rust 程序编译成 h5box 能跑的 WALI 二进制：用上游 tier 3 目标 `wasm32-wali-linux-musl`（无预编译 std，经 `-Zbuild-std=std,panic_abort` 随程序从源码编）与侧模块目标 `wasm32-wali-linux-musl-side`，全部在派生自 C 工具链镜像的 Docker 镜像 `h5box-toolchain-rust` 里（C 工具链与预处理见 [toolchain.md](toolchain.md)）。镜像组成、默认环境变量与构建命令见 [`tools/toolchain/rust/Dockerfile`](../tools/toolchain/rust/Dockerfile) 与各 `build-*.sh`、`craft/*.env`，本文只记设计取舍、不直观的约束和坑、跨模块约定、实测数字与已知问题。

## 镜像、构建与运行时边界

- **为什么钉死 nightly**：`-Zbuild-std` 仅 nightly 可用，而该目标没有预编译 std。镜像钉在 `RUST_DATE=2026-11-17`（rustc `1.102.0-nightly 5df8c02af` / LLVM 23.1.5），四个发布包校验来自当天 `channel-rust-nightly.toml` 的 `xz_hash`（不装 rustup；`rust-src` 在 `[pkg.rust-src.target."*"]` 下），同输入逐字节可复现（rg、fd 双编核对）。升级只改 `Dockerfile` 的日期与四个 sha256，并复核 `patches/rust-std-*.patch`。
- **当前镜像 `h5box-toolchain-rust:sc3` 与 `BASE` 默认值坑**：当前使用基于 `h5box-toolchain:sc3` 的 `h5box-toolchain-rust:sc3`（约 2.61 GB，`check-dl.py` 全过），重建时须显式传 `--build-arg BASE=h5box-toolchain:sc3`（`Dockerfile` 默认 `ARG BASE=h5box-toolchain:w12`）。`BASE` 必须与编 C 程序的镜像一致：C 镜像换了 `libc.a`（如 `__main_void.o` 等静态链进每个程序），Rust 镜像须同步重建、程序重编。关键版本演进：`sc1` 起 `syscall()` 不再分派 `fork`、`sc3` 起 `patches/rust-std-wali-spawn.patch` 让 `std::process::Command` 仅走 `posix_spawn`（`wali.SYS_h5box_spawn`），消除 `wali.SYS_fork` 导入从而跳过 Asyncify。
- **构建参数与环境变量坑**：
  - **别直接设 `RUSTFLAGS`**：Cargo 只取一处，会盖掉镜像 `CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS` 里的 `--max-memory`、`--export-table`、`--table-base=2`（留空 0/1 号函数表槽给 `SIG_DFL` 与 Linux `SIG_IGN`，配合下文运行时 `SIG_IGN` 绕法）与 `-C strip=debuginfo`；一律在原值后追加。
  - **为什么必带 `-C strip=debuginfo`**：profile 中的 `strip = "symbols"`（如 rg `release-lto`、fd `release`）会向 wasm-ld 传 `--strip-all`，连 `target_features` 段一起剥掉，导致 `prepare-wasm` 的 Binaryen 报 `hasBulkMemoryOpt` 断言失败。镜像标志排在 profile 之后覆写它，名字段在预处理时反正会去掉。
  - **为什么包一层 `wali-rust-ld`**：rustc 目标定义硬传 `--allow-undefined` 且该版 wasm-ld 后续参数盖不掉，未定义的强符号（wali-musl 缺少的 libc 函数）会静默变成 `env.*` 并在运行时报 `ENOSYS`。`wali-rust-ld` 剥离它改为链接期报错（显式命名的 `wali.SYS_*` 导入不受影响；`gettid` 等弱未定义符号仍能链上、调用即 trap，见下文“wgpu 与 winit”）。
  - **`WASM_MUSL_SYSROOT` 与 `cc` crate**：`cc` 识别该目标后强制读取并追加 `-pthread -mexception-handling -fwasm-exceptions`（C 无展开代码故无害），不设即构建脚本 panic；C++ 依赖经 `cc` crate 未试过。
  - **容器路径与宿主编译器**：`run.sh` 将 `HOME=/tmp`，须把 `CARGO_HOME` 指到持久目录（如 `/work/.cargo-home`）；在镜像里跑原生宿主构建/测试须显式设 `CC_x86_64_unknown_linux_gnu=/usr/bin/gcc`（镜像默认 `CC=wali-cc`）。
- **运行时差异与不支持项**：
  - **panic 只能 `abort`**（不支持 `panic=unwind`）：`execve` 借 JS 异常展开旧栈，而 Wasm `catch_all` 会把 JS 异常一并接住，导致 fork 出的子进程 `exec` 成功后旧程序 Rust 析构仍在跑，经过 `extern "C"` 线程入口即 abort（线程中起子进程必现）。`unwind.c` 拆成两个 `.o` 进 `libunwind.a`，保证 `panic=abort` 不带任何异常处理指令。
  - **回溯为空**：Wasm 看不到自身调用栈，`RUST_BACKTRACE=1` 只印空头（panic 消息与位置正常）。
  - **栈溢出无保护页**：主线程因目标默认 `--stack-first` 溢出会越界以 `SIGSEGV` 结束；子线程栈在堆上（默认 2 MiB，`RUST_MIN_STACK` 可改），溢出会静默写坏内存。
  - **`Command` 仅走 `posix_spawn`**（`sc3` 起，`rust-std-wali-spawn.patch`）：需 `fork` 的 `uid`/`gid`/`groups`/`chroot`/`pre_exec`/`create_pidfd` 返回 `ErrorKind::Unsupported`；改过 `PATH`（含 `env_clear()`）且无斜杠的程序名按 `execvpe` 语义在子进程 `PATH` 逐项 `posix_spawn`；`setsid(true)` 走 `POSIX_SPAWN_SETSID`；`CommandExt::exec` 照旧。直接调 `libc::fork`（如 `wl-copy`）仍导入 `SYS_fork` 并过 Asyncify。
  - **已知上游问题与绕法**：① 上游 std 将所有非 Emscripten 的 wasm 当作无 fd，使 `try_clone_to_owned`（`File`/`TcpStream`/`OwnedFd::try_clone`）报 `Unsupported`（导致 rg 认不出管道 stdin），镜像以 `patches/rust-std-wali-fd.patch` 排除 `target_os = "linux"`；② 上游 `libc` crate 把 `SIG_IGN` 写成 Linux 的 `1` 而 WALI 用 `-2`（`1` 可能是函数表下标），绕法在运行时：`src/runtime/wali/syscalls.ts` 在函数表 1 号无函数时把 `1` 视为忽略（`rg | head` 得以正常退出）。
  - **Rust 主程序尚不能 `-rdynamic` 装共享库**：`--whole-archive` 链 `libc.a` 与 rustc 自带 libc 符号冲突，允许重复后又缺 compiler-rt `__multc3`（`cpowl`）。crate 需 `dlopen` 的 C 库改由静态链 + `static-dl.c` `--wrap` 回答（选型与量数见 [webgpu.md](webgpu.md)“EGL 等库：静态链接，不用侧模块（第 0 项）”）。

## 共享库（侧模块）

机制与限制见 [toolchain.md](toolchain.md)“共享库（动态装载）”、[dynamic-loading.md](dynamic-loading.md) 与 `tools/toolchain/rust/side-target.py`。

- 内置目标的 `cdylib` 是独立 reactor 模块（`relocation-model: static`、自带内存、要 `crt1-reactor.o`），不可被 `dlopen`。镜像生成自定义目标 `wasm32-wali-linux-musl-side`（PIC、空 `libc.a` 复用主程序 libc、PIC 回溯版 `libunwind.a`），须带 `-Z unstable-options`（已写入 `CARGO_TARGET_WASM32_WALI_LINUX_MUSL_SIDE_RUSTFLAGS`）。
- 每个侧模块自带一份 std（`check-dl.py` 编的最小库 1.29 MB）；std 直接导入 `wali.__cl_get_argc` 等，运行时装载器（`src/runtime/dl.ts`）已将其绑定至宿主 `waliImport`。
- **PyO3 / maturin 改名坑**（`tools/toolchain/wheels/build.sh` `maturin_wheel`）：PyO3 构建脚本经 `target-lexicon` 解析 `TARGET`，第 5 段只认二进制格式，遇到 `wasm32-wali-linux-musl-side` 直接 panic；脚本复制目标 JSON 改名为 `wasm32-wali_side-linux-musl`（配 `CARGO_UNSTABLE_JSON_TARGET_SPEC=true`）。maturin 拒绝 wasm32 Linux，故按构建机跑而让 cargo 经 `build.target` 编目标（注意 `wheels/build.sh` 默认 `H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w12`）。
- **未试过**：带 C 代码（`cc` crate）的 Rust 侧模块（`cc` 不认该目标名）。

## 第三方 crate

- **`rustix`（0.38 / 1.1）与 `linux-raw-sys`**（`tools/toolchain/rust/patch-rustix.sh`，支持 `0.38.*` 与 `1.1.*`；`1.0.x` 须先 `cargo update -p rustix` 升 1.1）：
  - 上游无 wasm32 Linux 支持：即使选 libc 后端，任何 Linux 上仍依赖无 wasm32 模块的 `linux-raw-sys` 且 ioctl 缺 wasm32 编码。常见带入它的 crate 为 `terminal_size`（clap `wrap_help`）与 `tempfile`（Unix 上）；不需要动态终端宽度或仅查 TTY 时，可直接去掉引入它的 feature（如 `fd` 去 `wrap_help`）或改用仅走 libc 的 `std::io::IsTerminal` 代替 `is-terminal`。
  - **rustix 1.1**：`patch-rustix.sh` 置空 `linux-raw-sys`、禁用 `linux_raw_dep`、启用通用 ioctl 编码、修 musl 无 `linux_raw` 时 `STATX__RESERVED` 重复定义（上游组合 bug），并应用 `rustix-1.1-wali-epoll.patch`——**WALI `epoll_event` 为 12 字节 packed（64 位数据在偏移 4），原版按 16 字节对齐在偏移 8，两 fd 同时就绪会错读并打断 Wayland/剪贴板分发**。若 crate 还用到 `statfs`/64 位 syscall 参数或 `fs` `STATX_*` 常量，另需 `rustix-1.1-wali-syscall.patch`（`build-craft.sh` 对 `rustix-1.1.*` 自动打）与 `pdfcraft-rustix-1.1-statx.patch`。
  - **rustix 0.38**：libc 后端仍引用 `linux-raw-sys 0.4` 类型与常量，故为 `0.4.x` 启用按 WALI（32 位指针 + 64 位 `long`）改过的 x86-64 UAPI 模块，并令 `memfd_create` 直调 libc（避开通用 `syscall()` `ENOSYS`）。脚本可同时补 0.38 与 1.1：`--config .cargo/wali-rustix.toml` 切为路径源后不能再 `--locked`，`--vendor DIR` 原地改 vendor 副本可保留 `--locked`。
- **`libc` 控制消息（`SCM_RIGHTS`）坑**：`libc` 按指针宽度算 musl `msghdr`/`cmsghdr` 填充与 `CMSG_ALIGN`，但 WALI 指针 32 位、`c_long` 64 位。不打 `libc-0.2-wali-cmsg.patch` 时，设置选区正常，直到收取选区经 `SCM_RIGHTS` 传管道才失败（`build-wl-clipboard.sh` 与 `build-craft.sh` 自动打）。
- **`pcre2-sys` 与 `*-sys` 经 pkg-config 交叉链库**：`pcre2-sys` 编自带副本硬开无 wasm 后端的 JIT 且无开关，须以 `wali-configure --disable-jit` 编静态 8 位 PCRE2 再由 `PCRE2_SYS_STATIC=0` 配 `PKG_CONFIG_ALLOW_CROSS=1`、`PKG_CONFIG_ALL_STATIC=1`、`PKG_CONFIG_PATH` 供给（见 `build-ripgrep.sh`；其他走 pkg-config 的 `*-sys` crate 同理）。
- **`tikv-jemallocator`**：rg/fd 仅在 64 位 musl 启用，本目标不链。

## ripgrep 与 fd

构建脚本见 `build-ripgrep.sh`、`build-fd.sh`（产物与登记见 [userland.md](userland.md)，体积对照见下文“wgpu 与 winit”第 3 项）。

- **取舍与坑**：rg 链无 JIT PCRE2 10.49（大 ~0.7 MB，`-P` 慢于默认引擎，仅环视/反向引用用）；fd 去掉 clap `wrap_help`（去 `terminal_size`→`rustix`，帮助按固定宽度折行）。从宿主起的进程 stdin 是空管道，rg 会读 stdin 而非搜当前目录，测试脚本须先 `exec </dev/null`。
- **速度实测与多线程反直觉**（工作站，Node 宿主限 3 核 / `nproc=3`，Node v26 5,471 文件 33 MB，5 次中位，box 经 BusyBox `sh` + `| wc -l` 约占 90 ms；对照同源码原生 x86-64）：`rg --version` 11–24 ms（原生 1 ms）；`rg -c require` 默认 3 线程 **410–490 ms** 反而慢于 `rg -j1` **280 ms**（原生 21 vs 47 ms），仍快于 BusyBox `grep -rc` 960 ms——每文件约 10 次系统调用全部经单线程内核 Worker 排队，多线程只增排队与起 Worker 开销（仅列文件 `rg --files` 0.2 次/文件）。本机 Chromium 首次启动含下载约 0.2 s，之后约 20 ms。

## Wayland 剪贴板命令

构建脚本见 `build-wl-clipboard.sh`（用法见 [display.md](display.md#剪贴板)，程序包见 [third-party-programs.md](third-party-programs.md#v060-相对-v050-的改动)）。

- 须用 `wl-clipboard/Cargo.lock`（`rustix 1.1.6`、`libc 0.2.191`，更旧 `libc` 缺 `statx` 常量）并打 `libc-0.2-wali-cmsg.patch`。
- `wl-copy` 直接调 `libc::fork` 后台保活选区，**仍导入 `SYS_fork` 并过 Asyncify**；`wl-paste` 仅经 `Command` 起 `--watch`，在 `sc3` 上跳过 Asyncify（体积见下节第 3 项）。
- 镜像未带 MIME 数据库，自动识别仅分纯文本与二进制；复制 HTML/PNG 须显式 `--type`。

## wgpu 与 winit

构建脚本见 `build-wgpu-rs.sh`（先同 `WAYLAND_SRC` 跑 `build-{wayland,gles,webgpu}.sh`）；后端选型、`h5box-wgpu` 实现与渲染性能见 [webgpu.md](webgpu.md)“Rust：wgpu”。关键约定与坑：

1. **条件编译与抓取顺序**（`patch-wasm-linux.sh`）：必须先全平台 `cargo fetch` 再把 `target_arch = "wasm32"`、`target_family = "wasm"` 改为排除 Linux，否则按 WALI 目标抓不到 `wgpu-core`/Wayland 等 crate。`--webgpu-only` 仅改 `wgpu/build.rs` 的 `send_sync` 加 Linux（保留 `Send`/`Sync` 且剥离 `wgpu-core`/`wgpu-hal`/`naga`，脚本检 `$name.crates.txt` / `crates-webgpu.txt` 守卫）。`winit 0.31` 去掉 rustix `thread`/`system` 改为 `syscall(SYS_gettid)`（wali-musl 无 `gettid()`，链成弱未定义符号调用即 trap）。
2. **静态链 dlopen 库与 GL 宽度垫片**（`static-dl.sh`、`static-dl.c`）：`--wrap=dlopen,dlsym,dlclose,dlerror` 按表回答静态链入的库与 `dlsym(RTLD_DEFAULT)` 的 libc 函数（如 rustix 查 `memfd_create`，静态程序不导出 libc 而通用 `syscall()` 不认它报 `ENOSYS`），并给空 `libdl.a` 供 `libloading`；只开 WebGPU 的 winit 须开 `wayland-dlopen` 免走交叉 pkg-config。**WALI GL 宽度坑**：C `libGLESv2` 的 `GLintptr`/`GLsizeiptr`（`long`）为 64 位，Rust `glow` 按 `isize`（32 位）经函数指针调会直接 trap；`static-dl.c` 劫持 `eglGetProcAddress` 给全部 6 个相关 GL 函数包按 Rust 宽度的垫片，`static-dl.sh` 构建期校验无遗漏。
3. **Asyncify 代价与 `sc1`/`sc3` 收益**（工作站，`-O` 预处理，`gzip -n -9`，单位字节）：`g12` 及之前 `syscall()` 含 `fork` 导致几乎所有带锁 Rust 程序过 Asyncify；`sc1` 去掉 `syscall()` 的 `fork`、`sc3` 让 `Command` 仅走 `posix_spawn`，均不再导入 `SYS_fork`，只插信号检查：

   | 产物 | 改前预处理后（g14 / w10） | gzip -9 | 耗时 | 改后预处理后（sc1 / sc3） | gzip -9 | 耗时 |
   | --- | ---: | ---: | ---: | ---: | ---: | ---: |
   | `wgpu-rs-triangle`（sc1） | 6,640,574 | 2,097,215 | 117 s | 4,473,808 | 1,489,206 | 1.9 s |
   | `wgpu-rs-triangle-both`（sc1） | 7,250,366 | 2,273,472 | 116 s | 4,823,425 | 1,604,573 | 2.1 s |
   | `wgpu-rs-triangle-webgpu`（sc1） | 2,945,345 | 911,444 | 42 s | 2,043,656 | 654,670 | 1.1 s |
   | `wgpu-rs-compute`（sc1） | 972,833 | 324,387 | 16 s | 650,799 | 236,231 | 0.7 s |
   | `rg.wasm`（带 PCRE2，sc3） | 5,492,242 | 1,712,853 | ~90 s | 3,914,302 | 1,254,558 | 1.2 s |
   | `fd.wasm`（sc3） | 4,137,395 | 1,312,701 | ~50 s | 2,888,755 | 972,719 | 0.8 s |
   | `wl-paste.wasm`（sc3） | 1,679,383 | 559,469 | — | 1,129,579 | 380,812 | 0.4 s |

   **待查**：三个 WebGPU `wgpu-rs` 示例在 `f05b004` 与现行共用脚本间自编逐字节一致，但与历史 `apps-wgrs.tgz` 有少量代码/数据段差异（原因未查）。
4. **wgpu-hal 30 GLES 无上限等待被截断为 2.147 秒（共用坑）**：
   - `wgpu-hal 30` GLES 后端把 `timeout: None` 转 `u32::MAX` 后在 `fence.rs` 截成 `i32::MAX` ns（~2.147 s）；WALI 上 `cfg!(any(webgl, Emscripten))` 为假，软件渲染单次提交/读回超 2.147 s 即报 `PollError::Timeout` 及 `MapRangeError("Buffer is not mapped")`（PhotoCraft 中仅令本次 Camera Raw 对话框实例退回 CPU，非永久全局退回）。
   - 统一修法为 `patches/wgpu-hal-30-wali-fence-wait.patch`（仅 WALI + `timeout: None`）：每 2.147 s 片在独立作用域内拿/放 `self.shared.context.lock()` 调 `gl.client_wait_sync` 并 `yield_now()`——**片间必须放锁**，否则并发线程（如后台着色器/合成器编译）会撞 `egl.rs` 的 6 s `try_lock_for` 超时 panic（独立 `wgpu-hal 30.0.2` 探针在 Firefox WebGL 2 复验：旧单锁版 6 s 触发 `SIGABRT`，逐片加解锁版 2/2 跨过 6 s 正常退出 0）。WebGL 上下文丢失时 `src/gpu/gles.ts` 的 `readyNow()` / `glClientWaitSync()` 立即返 `GL_WAIT_FAILED` 退出循环（照上游返 `Ok(false)`）；超 1 片与完成时均记 `log::warn!`。
   - 实测与现状（`prototypes/craft-gpu/photocraft/compare-firefox-fence.mjs`）：2 核争用 Firefox（`--cpuset-cpus 8-9`，10 轮 20 次 `page`）下 PhotoCraft 修前 0/20 过（20/20 退 CPU），修后 20/20 过（到 GPU 中位 10.17 s，单次栅栏等 3.48–4.43 s / 2–3 片；独立 4 核对照两边均 20/20；单核 10 MP 显影另测得跨 5 片 / 9.78 s）。当前仅 `photocraft.env`（`wgpu-hal 30.0.1`）已登记；三维建模（`30.0.2`）与 CADCraft 在 Firefox 走 GLES 时也会落同一路径（CADCraft 本轮未撞到），下次重编时先核线程再按各自锁文件版本登记。

## eframe 与 winit 0.30

eframe 0.37.0、egui-winit 0.37.0、egui-wgpu 0.37.0 仍依赖 winit 0.30.13。为什么选补 `rustix 0.38` 而非升级依赖或绕开 eframe：

| 原型 | 工作站结果 | 取舍 |
| --- | --- | --- |
| 补 `rustix 0.38.44` + `linux-raw-sys 0.4.15` | 补齐 WALI 布局编出最小程序 | 保留 winit/calloop/SCTK 原版依赖，通吃其他 rustix 0.38 程序，**采用** |
| winit 0.30 强升 `rustix 1.1.6` | calloop 0.14.5 + SCTK 0.20.0 + poll 适配过编；SCTK 0.21.1 有 12 处 API 错 | 仅作后备，须长期维护分叉补丁 |
| 直接用 winit 0.31 接 egui | egui-wgpu 0.37 补平台条件后 GLES 过编 | 须重写事件循环与输入，现有 eframe 程序不可直接用 |

- **构建与实现取舍**（脚本 `build-egui.sh`、`egui-demo/`；四版体积与渲染推荐见 [webgpu.md](webgpu.md)“eframe 0.37 第 4 项”）：
  - winit 0.30 留 rustix `thread` 去 X11 的 `system`，关 KDE 窗口模糊（无此协议且协议为 LGPL），剪贴板用 `smithay-clipboard` 去 `arboard`。
  - `webgpu` 特性起动时以 `h5box_wgpu::pick`（不给表面、不开其 `gles`）按 WebGL 2 下限加 adapter 纹理上限建 device，经 `WgpuSetup::Existing` 交 eframe 建表面；双后端退回 eframe 自建 `WgpuSetup::CreateNew`（仅 GL，因 EGL adapter 绑窗口不能先取）。只走 WebGPU 版另打 `patches/egui-wgpu-0.37-webgpu-only.patch`（无 `wgpu-hal` 厂商表）。`egui-demo/src/main.rs` 刻意把两个 WebGPU `NAME` 放文件末尾，保持前面行号不变使 glow/wgpu 两版（含 panic 位置）逐字节一致。
  - **字体取舍**：试验静态链 fontconfig/FreeType/Expat（`system_fonts`）使每程序多 ~1.88 MB（早期符号表漏 `FcFreeTypeQuery`/`FcPatternGetFTFace` 曾令 fontique 载入失败）；交付示例改为 `FontDefinitions` 直读 `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf`（按需安装 `fonts-noto-sans-sc`）。

## ArtCraft 应用

统一构建入口 [`tools/toolchain/rust/build-craft.sh`](../tools/toolchain/rust/build-craft.sh) 与各配方 `craft/*.env`（单一二进制分流与每进程 Unix 套接字 `ctl` 见 [craft-onebin.md](craft-onebin.md)，程序包、许可核查与回归记录见 [third-party-programs.md](third-party-programs.md)，字体层见 [images.md](images.md#放自己的文件)）。通用构建坑：

- **宿主编译器**：`build-craft.sh` 默认 `HOST_CC=/usr/bin/gcc`、`HOST_CXX=/usr/bin/g++`，而镜像未装 `g++`、自带 `/opt/llvm/bin/clang{,++}`；在 `h5box-toolchain-rust:sc3` 里跑时传 `HOST_CC=/opt/llvm/bin/clang HOST_CXX=/opt/llvm/bin/clang++`（供宿主 HarfBuzz subsetter 与构建脚本）。支持 `CRAFT_ACTION=prepare|check|build` 与 `CRAFT_REUSE_SOURCES=1`；改配方/补丁后重跑 prepare，换前缀或工具链须换 `CRAFT_SRC`。
- **更新 C 静态库后强制重链坑**：`build-craft.sh` 见应用私有 `root/` 里已有 `libEGL.a`（及对应 `libfontconfig.a`/`libwebgpu.a`）即不再从 `wayland-root` 重拷，且 Cargo 不把静态库内容计入指纹；更新 Wayland/GLES/libwebgpu 后须**先删 `craft-<app>/root/`、`craft-target/<app>/release/build/<app>/` 及产物 `.wasm`**，否则十几秒“完成”且产出旧二进制（曾导致 `99-display-window-fit.mjs` 复现已修的 EGL 改大小 bug）。
- **禁导入 `wali.SYS_fork`**：大型 Craft 程序（约 26–134 MB）导入 `SYS_fork` 会触发整模块 Asyncify（WordCraft 在 4 核上 >8 分钟跑不完，预处理体积膨胀且首帧慢 ~1 s；Craft 预处理均**不加 `-O`** 只插信号检查）。若意外出现 `SYS_fork`，用 `wasm-opt --print-call-graph` 反查调用链（如曾查出 zbus `unixexec:`/`ibus:` → `async_process`）。
- **自绘窗口图标复现与发版核查**：`tools/toolchain/desktop/<名>-256.png` 由同名 SVG 用 `cargo install resvg --version 0.45.1 --locked` 执行 `resvg -w 256 -h 256` 渲染（同版逐字节一致），经 `CRAFT_STAGE_FILES` 覆盖上游 256/128 px 嵌入位；发版 `tools/release/check.sh` 用 `check-upstream-icons.py` 对四个办公程序（wordcraft、gridcraft、deckcraft、pdfcraft）核查 0 上游图标字节残留。
- **许可审计注意**：`crates.txt` 仅是目标 `cargo tree -e normal`，审许可须结合 `cargo` unit graph 区分目标库、宿主库、过程宏与构建脚本；脚本自动拒绝选入 `aws-lc-rs`。
- **无 GPU 宿主通用退出行为**：全线图形界面均依赖 `/dev/gpu`（WebGL 2 或 WebGPU）；在无 `/dev/gpu` 的 Node 宿主与 Worker 无 WebGL 2 的 Linux WebKit 26.6（真 Safari 未测）上，桌面模式均报无 GPU/EGL 错误（如 `FailedToCreateSurfaceForAnyBackend`）后非零干净退出（退出码 1，无信号中止），CLI 子命令在 Node 照常可用。

**WordCraft（“文档”/`Documents`，`craft/wordcraft.env`，0.18.1 合一单二进制）**（体积拆解见 [wordcraft-size.md](wordcraft-size.md)）：

- **为何保留 639 KB 内嵌简中界面字集**：唯一仍开 `CRAFT_FONTCONFIG=1`（静态链 FreeType/Expat/fontconfig，符号表含 `FcFreeTypeQuery`/`FcPatternGetFTFace`）且按简中翻译改用简中 Noto 字源裁出 1,019 字子集（638,944 B / gz 536,432 B；上游裁日文字体的来源字面少 274 个简中字，必须换源）的程序。g14 实测去掉子集只走 fontconfig（Chromium 首帧 2,409–2,529 → 2,559–2,604 ms，Firefox 1,946–2,463 → 2,058–2,105 ms）正文能画但首帧菜单与按钮全是方框，故保留；文档字体放按需办公字体层（7.43 MB / 层 3.71 MB）。
- **关键修复与实测**：
  - `wordcraft-idle.patch`：上游聚焦光标每 530 ms 闪烁淡入淡出（16 ms/帧），导致静止 4 s 耗 616–774 ms CPU / 22–30 次换帧；WALI 保持常亮后空闲 4 s 降为 **0 ms / 0 换帧**（20 页 DejaVu Sans Mono 文档，Chromium 153 / Firefox 155：首帧 2,364 / 2,007 ms，键入换帧 158 / 113 ms，线性内存 81 / 78 MiB）。
  - `craft-ui-contract-dialog-focus.patch`：缺字体提示关闭后无法键入——对话框退栈但在关闭帧仍登记为模态层，下一帧 egui 清掉正文刚拿回的焦点；补丁将该层标 `exiting` 放开输入占用。
  - 去掉 `SYS_fork`（sc1 vs g14，工作站空闲，`prototypes/wordcraft-size/first-frame.mjs`）：独立桌面预处理 94.88 → 58.73 MB（gz9 32.31 → 23.26 MB，预处理 12 分 02 秒 → 18.6 s；合一单二进制后为 60.04 MB / gz6 23.79 MB，见 [craft-onebin.md](craft-onebin.md)）；打开 20 页文档首帧 Chromium 153 2,869–2,908 → 1,798–1,911 ms、Firefox 155 2,284–2,322 → 1,567–1,677 ms；打字帧间隔 101 → 84–90 ms、进程 CPU 59–67 → 38–40 ms/帧。
  - **已知限制**：上游缺字库提示与内置选择框少数字段仍英文；`xkbcommon` 无 Compose 表不支持死键；`LANG=zh_TW.UTF-8` 退回英文（[desktop.md](desktop.md)）；`craft-latex-written-by.patch` 仅改导出 LaTeX 首行注释。

### GridCraft

配方 `craft/gridcraft.env`（0.19.1 合一单二进制，探索见 [gridcraft-explore.md](gridcraft-explore.md)）。

- **与 WordCraft 的关键差异与坑**：`CRAFT_FONTCONFIG=0`（纯 Rust `skrifa` 直读 `/usr/share/fonts/{noto-sans-sc,office}`，无 C 字体栈、无内嵌简中字面，仍保留 `eframe` `default_fonts` 默认拉丁/Emoji 字体），体积仅为探索估算一半（sc1 独立桌面 25.09 MB / gz9 9.39 MB；合一单二进制 26.56 MB / gz6 9.93 MB，见 [craft-onebin.md](craft-onebin.md)）；内置 19 语种无需 `craft-i18n`，经 `gridcraft-language.patch` 默认跟随 `LANG` 不写死 `ui.json`——**坑：不要设 `GRIDCRAFT_NO_PREFS=1`，它会跳过 `Language::system()` 导致退回英文**；静止无光标闪烁不需 idle 补丁；`gridcraft-box-frame.patch` 在 WALI 上强制系统窗框（不论从桌面或命令行启动均由盒子画框）。
- **实测与注意**（sc1 独立版，工作站，3 行工作簿，页面 / frame）：首帧 Chromium 153 765–790 / 896–970 ms、Firefox 155 848–959 / 760–810 ms（启动同步读 8.3 MB 全量 Noto Sans SC 仍首帧 <1 s 画出中文菜单与单元格，与 WordCraft 只走 fontconfig 首帧成方框形成对照），空闲 4 s 0 ms CPU / 0 换帧，线性内存 27 / 29 MiB（1 线程）。外部写入剪贴板后 Ctrl+V 须等 Wayland offer 读完、标题出现“— Edited”再保存；内置框字段名仍英文；Compose 警告同 WordCraft。截图：[gridcraft-box-desktop-zh.png](gridcraft-box-desktop-zh.png)、[gridcraft-native-chooser-zh.png](gridcraft-native-chooser-zh.png)、[gridcraft-native-sway-zh.png](gridcraft-native-sway-zh.png)。
- **WPS 单元格内嵌图片**（`gridcraft-dispimg.patch`，`=_xlfn.DISPIMG("ID_...",1)` + `xl/cellimages.xml`）：图片载荷共享不克隆并计入 128 MiB 上限；单张超 16 MiB 或累计超限只丢超出的那几张，坏 CRC/坏 deflate 只丢那一张，不毒化整包。样表由 `tests/spreadsheets/make-wps-dispimg.mjs` 合成。

### 选择框经 portal

桌面侧路由与限流见 [desktop.md](desktop.md)“选择框”、协议见 [display.md](display.md)“会话总线与 portal”、调研见 [portal-chooser.md](portal-chooser.md)。

- **构建与去 fork 机制**：`build-craft.sh` 自动调 `tools/toolchain/build-dbus.sh` 编无进程启动的静态 `libdbus-1.a`（`dbus-no-spawn.c` 堵 `fork`/`execv`/`execvp`），由 `static-dl.sh` `dbus` 表（240 符号）答 `rfd` 的 `dlopen("libdbus-1.so.3")`。`zbus` 依赖的 9 个执行器 crate（`blocking`、`event-listener*`、`async-*`、`concurrent-queue`、`fastrand`）在 wasm32 网页分支会直接 panic，已列入 `build-craft.sh` `CRAFT_CFG_CRATES`。堵掉全部 `SYS_fork` 的四处：`dbus-no-spawn.c`、`rfd-0.17-no-zenity.patch`、`zbus-5.19-no-spawn.patch`、`craft-dialogs-no-zenity-probe.patch`（禁 `ldconfig -p`）。更新静态前缀后的重链坑见上文“ArtCraft 应用”。
- **两代判定机制差异与实测**：
  - **WordCraft / GridCraft / DeckCraft**（未加 WALI 门户补丁）：`craft-dialogs` 靠 300 ms 墙钟 `TOO_QUICK` 启发式区分“不可用”与“取消”——**用户取消须在框出现 300 ms 后**，更快空答会重问一次再退自带框；`onFileAsk()` 取消登记返回的 `Response(2)` 被当作取消（`onFileAsk()` 一直不答则永不超时退回，窗口照常收键）。测试可设 `WORDCRAFT_FILE_DIALOG=builtin` / `GRIDCRAFT_FILE_DIALOG=builtin` 强制走自带框。回退到自带框实测耗时按路径分化（本机 Chromium 7 遍，含 ~0.1 s 截图采样）：页面断开 `detach()`（`ServiceUnknown`）为 WordCraft 0.95–1.30 s、GridCraft 0.75–0.96 s、DeckCraft 0.57–0.58 s；无处理函数或无总线更快，分别为 0.51–1.10 s、0.42–0.61 s、0.23–0.26 s；首帧与开销（11-30，4 核 Chromium 158，builtin 模式交替测）：体积 +1.12 / +1.11 MB，WordCraft 首帧差 ≤ 60 ms（~3%）、GridCraft 在噪声内，空闲均 0 ms CPU。
  - **PdfCraft / 三维建模 / PhotoCraft / CADCraft**：四款均带 `rfd-0.17-wali-portal.patch`（跳过无用的 `WaylandWindowIdentifier` `zxdg_exporter_v2` 往返，PdfCraft 省 15 KB；在 `rfd` 层将 `Response(2)` 判为不可用并暴露按次返回 `Result<Option<_>, ()>` 的 `AsyncFileDialog::*_portal()`），但应用侧接线不同：仅 **PdfCraft** 使用 `craft-dialogs` 并另加 `craft-dialogs-wali-portal.patch` 彻底去掉其 300 ms 墙钟 `TOO_QUICK` 判定、按次判回复码（`Response(1)` 取消、`Response(2)` 或 D-Bus 错即不可用；保存经 `zbus` 收到 `2` 按 `Retry -> UseRfd` 退走 `rfd`），也是四款中唯一有自带框回退的；**三维建模**打开/保存均调 `*_portal()` 收到 `Err(())` 记日志后返回 `None`；**PhotoCraft** 打开/选目录调 `*_portal()`，“另存为”直走 `zbus`（`portal_save.rs` 将 `Response(2)` 判为 `Err("file dialog unavailable")` 且 WALI 上不退 `rfd`），不可用时状态栏报错；**CADCraft** 在后台线程调同步 `rfd::FileDialog::save_file()` / `pick_file()`（未调 `*_portal()`），应用侧不区分 `Response(1)` 与 `Response(2)`（两者均落回 `None`、不挂起）。后三款均无自带框回退。

### DeckCraft

配方 `craft/deckcraft.env`（`storytold/slidecraft@078493b2`，界面名“演示”/`Presentations`）。

- **选点与编译取舍**：钉 `078493b2`（v0.20.0 标签缺 `craft-i18n.rev` 与 `craft-dialogs`，此提交带齐且未引入外部启动器耦合；上游会清旧 nightly 标签，须按提交号复现）。启用 `-C target-feature=+simd128` 向量化 `vello_cpu`/`fearless_simd`（**最低 Chrome 91 / Firefox 89 / Safari 16.4**，同步 [browser-capabilities.md](browser-capabilities.md)），并对 `vello_cpu`/`vello_common`/`fearless_simd` 单独设 `opt-level=3`（即使在 fat LTO + cgu=1 下仍省略 `minsize`/`optsize` 使 SIMD 循环展开：4K-150% Chromium ABBA 测拖动/切页/放映 CPU 降 6%–18%，`brotli -11` 仅 +7.3 KiB）。经 `CRAFT_SKIP_BROWSER_CFG` 保持单线程 `vello_cpu`（避免每次渲染建毁 rayon 池并去 `rayon` 依赖）。
- **常驻线程池内存权衡**（`deckcraft-craft-host-pool.patch`）：WALI 设 `default_lanes=2`、`KEEP_WARM=4`（超限闲置 30 s 退，建线程失败立丢任务防 `JobQueue::finish(5s)` 干等）。每常驻 Worker 约占 25–30 MiB 宿主 PSS（满 4 个 ~100–120 MiB），但因去掉旧版 `vello_cpu/multithreading` 造成的 26–27 Worker 堆积，20 页 `.pptx` 整机反降：Chromium 线性内存 69.85 → 55.19 MiB（−21%）、渲染进程 PSS 596.5 → 471.1 MiB（切页后 652.1 → 482.3 MiB）；Firefox 线性内存 86.36 → 58.03 MiB（−33%）、内容进程 PSS 675.5 → 585.3 MiB。
- **体积与盒内实测**（`sc3`，16 核，454 普通依赖，0 `SYS_fork`，预处理 13.9 s）：链接 56.46 MB → 预处理 **40.67 MB**（`gzip -9` 16.17 MB、`brotli -11` 10.74 MB）。`h5box-playwright:1.63-all`（`apps-sc3e4-deck.tgz`，`zh-CN`，3 轮中位，20 页中文 `.pptx`）：
  - Chromium 153：首帧 418 ms（408–439），静置 10 s 0 换帧/0 CPU，20 页冷/热开 440 / 240 ms（10 ms 时间线末帧热开 106–163 ms），线性内存 44.18（英文 36.00）/ 20 页 55.19 MiB（2 / 5–6 线程）。
  - Firefox 155：首帧 315 ms（299–352），静置 10 s 0 换帧/0 CPU，20 页冷/热开 412 / 238 ms（末帧热开 91–161 ms），线性内存 46.16（英文 38.00）/ 20 页 58.03 MiB（2 / 6–7 线程）。
  - **新旧三臂对照与热开测量坑**（较旧包 `apps-sc3e2-deck.tgz`，三臂镜像次序 `A、B、A′、A′、B、A`：A＝旧包+主干页，A′＝旧包+本分支页，B＝新包+本分支页）：A′ 与 A 相同、B 冷开快 20%–30%（证明提速来自程序而非页面代码），`deckcraft-cli bench` 20 页渲染 `298 / 344 → 31 / 32 ms`（Chromium / Firefox）。**热开口径注意**：上表热开 `240 / 238 ms` 是 `ctl file.open` 量到换帧停住 400 ms 再减 400 ms，该脚本每 120 ms 查一次换帧，结果只落在 `233–253` / `362–388 ms` 两档、分不出快慢；改按 10 ms 换帧时间线另量末帧热开，B 较 A′（Chromium `153–204`、Firefox `136–215 ms`）快约 1/4（放映退出后再开两者均 `261–278 ms`）。早期记录 `157 / 158 ms` 属末帧口径，**不可与上表 `240 / 238 ms` 对比**。
- **已知问题与保留元数据**：放映页点击画布聚焦后 `Space` 被 `craft-ui-canvas` 抓手工具拦截不再翻页（点击前按空格或用方向键/点击翻页正常）；导出 `.pptx`/`.deckcraft` 生成器元数据与 MCP 协议标识保留 `"DeckCraft"`。截图：[deckcraft-box-desktop-zh.png](deckcraft-box-desktop-zh.png)、[deckcraft-box-design-zh.png](deckcraft-box-design-zh.png)、[deckcraft-box-chooser-zh.png](deckcraft-box-chooser-zh.png)。

### PdfCraft

配方 `craft/pdfcraft.env`（`v0.23.2`，界面名 `PDF`）。

- **裁剪、签名与门户取舍**：默认关 OCR（省 1.76 MB）与表单脚本 `boa_engine`（省 3.29 MB，零 `boa_*`；12-06 定表单仅静态填写：含 `/OpenAction`/`/AA /{C,K,F}` 脚本的 AcroForm 不崩溃且保留 `/V` 与 `/AP /N`，**已知限制**：XFA 初始化脚本不运行、编辑不回写 `datasets`）。在 `pdfcraft-sign` 复用已有纯 Rust `rsa`（`0.10.0-rc.18`，私钥 DER 缓冲以 `Zeroizing` 包装，零 `aws-lc-rs`）接通 RSA 2048/3072/4096（预处理 +113.5 KB / `gzip -9` +48.7 KB；`craft-pkcs7` 仅保留 `Inner::Rsa` 单元变体，经编译期核实 PdfCraft 不调其私钥实现）。`pdfcraft-winprint-dedup.patch` 合并锁文件 Windows `winprint` 重复版本以过 `cargo vendor --versioned-dirs`；WALI 拒 TCP `--control` 并忽略 `PDFCRAFT_CONTROL_*`（[craft-onebin.md](craft-onebin.md)）；`ui.inspect` 支持 `"viewport": "focused"`。
- **体积、签名耗时与实测**（`sc3`，16 核，523 普通依赖，0 `SYS_fork`，预处理 14.8 s）：`apps-sc3f2-pdf` 链接 78.09 MB → 预处理 **59.42 MB**（`gzip -9` 22.84 MB、`brotli -11` 15.19 MB；带 `winit-0.30-wayland-dnd.patch` 的 `apps-sc3l-dnd` 为 59.42 MB / +2,936 B）。盒内 `sign_id_create`（含 CLI 启动与 PKCS#12 PBKDF2，仅 Chromium 153：RSA 各 5 次、`p256` 3 次）：`p256` 中位 697 ms（最长 1,029），`rsa2048` 836 ms（880），`rsa3072` 1,315 ms（2,281），`rsa4096` 2,319 ms（3,235，大素数搜索尾延迟偶发可达 7.4 s）。桌面实测（`demo/desktop.h5img`，`zh-CN`，100 页中文 PDF）：Chromium 153 首帧 1,081 ms / 开 100 页 244 ms / 翻第 100 页 33 ms / 36.3（3 线程）→ 94.3 MiB（11 线程）；Firefox 155 首帧 395 ms / 开 247 ms / 翻 41 ms / 39.3（3）→ 96.9 MiB（13）；静置 10 s 均 0 换帧。截图：[pdfcraft-reader.png](pdfcraft-reader.png)、[pdfcraft-form.png](pdfcraft-form.png)、[pdfcraft-portal-save.png](pdfcraft-portal-save.png)。
- **38 项进程/线程/信号类导入清单**（共 174 导入 = 172 `wali.*` + 2 `h5box.signal_*`，0 `SYS_fork`/`SYS_vfork`/`SYS_clone`，供 [third-party-programs.md](third-party-programs.md) 引用）：退出（3）`wali.__proc_exit`、`SYS_exit`、`SYS_exit_group`；进程创建与回收（4）`SYS_execve`、`SYS_wait4`、`SYS_waitid`、`SYS_h5box_spawn`；进程/会话控制（8）`SYS_getpid`、`SYS_getppid`、`SYS_gettid`、`SYS_setpgid`、`SYS_getpgid`、`SYS_setsid`、`SYS_getsid`、`SYS_prctl`；线程同步与调度（10）`__wasm_thread_spawn`、`SYS_set_tid_address`、`SYS_set_robust_list`、`SYS_futex`、`SYS_sched_yield`、`SYS_sched_getaffinity`、`SYS_sched_getparam`、`SYS_sched_setparam`、`SYS_sched_getscheduler`、`SYS_sched_setscheduler`；信号（11 + 2）`SYS_rt_sigaction`、`SYS_rt_sigprocmask`、`SYS_rt_sigreturn`、`SYS_rt_sigpending`、`SYS_rt_sigsuspend`、`SYS_sigaltstack`、`SYS_kill`、`SYS_tkill`、`SYS_pidfd_open`、`SYS_pidfd_send_signal`、`SYS_pause` 与 `h5box.signal_word`、`h5box.signal_poll`。

### 三维建模

配方 `craft/modeling.env`（基于 `tangency-labs/solidcraft` `v0.57.0`，不开 `backend-occt`，二进制 `/usr/bin/modeling` + `modeling-cli`）。

- **特性、渲染坑与取舍**：`CRAFT_WEBGPU=1`（优先 WebGPU、自动退 GLES、`H5BOX_FORCE_GL=1` 可强切 GL）、`CRAFT_FONTCONFIG=0`、`+simd128`；以 `--no-default-features --features raytrace-cpu,script` 保留 CPU 光追（+0.44 MiB / gz9 +0.18 MiB）与 Rhai 脚本（+0.98 MiB / gz9 +0.27 MiB，带入未改 `MPL-2.0+` `smartstring 1.0.1`），弃 `bundled-render-library`（+10.21 MiB / gz9 +8.33 MiB）。去掉 `cadmpeg` 后**不能导入 `.fcstd`/`.3dm`/`.usd*`**；`provenance` 置桩（保存无签名链）；导出 STEP 等元数据保留 `"SolidCraft"`；WALI 拒 TCP `--control`。**渲染必带补丁**：`wgpu-hal-30-gles-is-webgl.patch` 设 `is_webgl = true`，否则 `naga` 将 `viewport.wgsl` 的 `@invariant @builtin(position)` 译成 `invariant gl_FragCoord;`，被 WebGL 2 拒绝致 `sc_tris_*` 管线全失败、Firefox 与 Chromium GLES 整窗空白。
- **图标、补丁守卫与 `ui.inspect` 协议坑**：504 枚上游品牌/未列界面图标全部独立重绘为 Apache-2.0（`craft/modeling-icons/`），由 `tests/unit/modeling-icons.test.ts` 与 `tests/unit/modeling-patches.test.ts` 守卫；商标文件经 `CRAFT_REMOVE_FILES` 删除；许可页由 `gen-modeling-licenses.py` 生成。`ui.inspect` 的 `query` 协议坑（`modeling-one-program.patch`）：首次查询**不带 `after_seq`**（强制预约下一帧拿 `pending_seq`；首查带 `after_seq: 0` 若已有缓存会收旧快照），之后带 `after_seq` 轮询至 `seq ≥ pending_seq`；`seq` 为活视口最小已采序号，**不单调**（新视口刚开未画回 0）。
- **体积与盒内实测**（`sc3`，352 依赖，0 `SYS_fork`，预处理 42.9 s）：链接 130.48 MiB → 预处理 **127.44 MiB**（`gzip -9` 44.67 MiB，较 [craft-gpu.md](craft-gpu.md#4-摸底原型基线与未测边界) SolidCraft 摸底原型减 37.73 MiB / gz9 减 19.92 MiB）。`demo/desktop.h5img`（1280×800，`zh-CN`，`Sample Plate`，空闲正反 6 轮范围）：

| 浏览器与后端 | 首帧 | 载入 Sample Plate | 3D 旋转帧间隔（CPU / GPU 忙） | 命令/帧 | 改参重建 | 线性内存（稳态 / 峰值）/ 线程 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Chromium 153（WebGPU · SwiftShader） | 1,495–1,634 ms | 9.32–9.62 s | 138.7–139.3 ms（9.2–10.5 / 0.65–0.71 ms） | 988 | 743–815 ms | 199–202 / 214–221 MiB（23/26） |
| Chromium 153（GLES · SwiftShader） | 1,534–1,623 ms | 5.04–5.13 s | 151.8–152.3 ms（8.6–8.9 / 142–143 ms） | 4,542 | 824–825 ms | 207–209 / 221–222 MiB（23/26） |
| Firefox 155（GLES · llvmpipe） | 1,622–1,674 ms | 3.24–4.84 s | 36.8–37.1 ms（8.8–10.5 / 26.4–26.7 ms） | 4,514 | 490–510 ms | 270–272 / 281–283 MiB（31/33–34） |

三路静置 10 s 均 0 换帧 / 0 CPU（WebGPU `gpuBusy` 仅计录制与异步提交）。截图：[modeling-desktop-zh.png](modeling-desktop-zh.png)、[modeling-part-zh.png](modeling-part-zh.png)、[modeling-icons.png](modeling-icons.png)。

### CADCraft

配方 `craft/cadcraft.env`（`v0.21.0`，界面名 `CAD`，`CRAFT_WEBGPU=1`、`CRAFT_FONTCONFIG=0`、`+simd128`；注意**不要**手跑 `build-dbus.sh`，`build-craft.sh` 自动调用）。

- **关键渲染坑与取舍**（对照 [craft-gpu.md](craft-gpu.md#2-cadcraft-0210)）：
  - **WebGL 2 模板缓冲空白**：上游 `stencil_buffer: 8, depth_buffer: 0` 在 `wgpu-hal` GLES 带 `TEXTURE_BINDING` 走 `GL_TEXTURE_2D`，而 WebGL 2 禁 `GL_STENCIL_INDEX8` 作纹理导致整窗空白；`cadcraft-renderer.patch` 改为 `Depth24PlusStencil8`（`depth_buffer: 24, stencil_buffer: 8`）并补 `gpu.rs` 深度状态（`depth_write_enabled: false`、`CompareFunction::Always`）。三条通路均实证走硬件模板裁剪（`listPrimsInMspace` `207 → 1`、每帧上传字节降 **1.85–2.68×**、像素差分 < 3%）。**注意**：同后端内开硬件模板**命令数略升**（多了遮罩/裁剪 pass 状态切换），[craft-gpu.md](craft-gpu.md#4-摸底原型基线与未测边界) 的 253 对 983 是 WebGPU 与 GLES 跨后端差。
  - `egui-wgpu` 须设 `default-features = false` 去 Vulkan/`ash`；`cadcraft-craft-dwg-wali-build.patch` 收窄 `craft-dwg/build.rs` 条件保留 DWG/DWT（`--dwg-worker` 走 `posix_spawn`，0 `SYS_fork`）；SHX 字体走纯 Rust `craft-shx`（内置 `CADCraft Stroke` 经核为原创 4×6 网格表，非 Hershey/LibreCAD）。着色器无 `@invariant` 不需 `is_webgl` 补丁；本轮未撞 2.147 s 栅栏截断，未引 `wgpu-hal-30-wali-fence-wait.patch`。`Plot Preview` 的 `Print...` 回返进程内 `Plot` 另存 PDF/图，盒内可用；门户打开/另存为经 `cadcraft-desktop-services.patch` 迁入后台线程调阻塞 `rfd`（防桌面选择框打开期间阻塞 Wayland 绘制），并将 `CadApp::logic()` 的 `finish_pick` 提到 `drain_control` 之前，防同 tick 内取消后紧接重开对话框被拒（单测见 `exchange.rs`）；WALI 拒 TCP `--control`（退 2）与 `mcp --connect`/`--launch`。
- **体积、盒内实测与待定项**（`sc3`，358 依赖，0 `SYS_fork`，预处理 10.1 s）：`apps-sc3n-cad` 链接 41.28 MiB → 预处理 **31.25 MiB**（`gzip -9` 12.40 MiB、`brotli -11` 9.09 MiB；较未精简基线省 5.74 MiB / gz9 省 1.48 MiB，主要来自去 `craft-image-codecs`、19 语 `.tsv`、`craft-update`、`zbus`+25 crate）。**三项待定可选裁剪**（估算 gz9）：PDF 导入 ~890 KiB、DWG 读写（`acadrust` MPL-2.0）~920 KiB（建议留）、egui 内嵌 Emoji 字体 457 KiB。空闲工作站正反两遍（`zh-CN`，`apartment.dxf` 47.6 KiB / 331 图元及 `apartment.dwg`）：
  - Chromium WebGPU：冷/热首帧 723–773 / 443–573 ms，开 DXF/DWG 68–74 / 223–244 ms，缩放平移 49–51 ms（273 命令/帧）；
  - Chromium GLES（`H5BOX_FORCE_GL=1`）：冷/热 597–624 / 290–311 ms，开 163–187 / 250–277 ms，缩放 60–77 ms（1,073 命令/帧）；
  - Firefox GLES：冷/热 392–498 / 286–332 ms，开 188–213 / 256–274 ms，缩放 32–33 ms（1,072 命令/帧）；三路静置 10 s 均 0 换帧、整盒含 `--dwg-worker` 峰值 50.9–53.9 MiB / 4 线程（启动 2–3）。
- **下次重编待办**：关于框版权行从 `LICENSE-MIT` 首行读出（`cadcraft-brand.patch:191`）；`depth` 位数选择抽成函数测 `stencil` 0/8（`cadcraft-renderer.patch:71`）。截图：[cadcraft-model.png](cadcraft-model.png)、[cadcraft-layout.png](cadcraft-layout.png)、[cadcraft-portal-save.png](cadcraft-portal-save.png)。

### PhotoCraft

配方 `craft/photocraft.env`（`v0.23.1`，界面名“图像编辑”/`Image Editor`，`CRAFT_WEBGPU=1`、`CRAFT_FONTCONFIG=0`、`+simd128`）。

- **GPU 选路、摸底修复与取舍**：优先 WebGPU、自动退 GLES、`H5BOX_FORCE_GL=1` 强切 GL；保留上游 `DeviceType::Cpu` 退 CPU 画布保护，无头软件渲染测 GPU 须设 `PHOTOCRAFT_FORCE_GPU=1`（状态栏右下黄色“CPU 渲染”角标来自软件适配器 + 该开关，真显卡无；图层名 `Background` 是引擎文档数据非译文）。三处关键修复：① `photocraft-cgroup-wali.patch`（无 `/proc/self/cgroup` 返 `NotConstrained`，防误判 0 字节空闲内存拒开图）；② `photocraft-cameraraw-webgl2.patch`（5 处 `select(vec4<u32>, ...)` 改位掩码避开 Naga GLSL ES 3.00 缺 `mix(uvec4, uvec4, bvec4)` 编不过；盒内 WebGPU vs WebGL 2 逐像素核对画布 MAD `0.225/255`、最大差 `2`、PSNR `54.57 dB`；着色器无 `@invariant` 不需 `wgpu-hal-30-gles-is-webgl.patch`，且该补丁不处理 Naga GLSL 对 `select(vec4<u32>, ...)` 的生成缺陷，不可替代本补丁）；③ `wgpu-hal-30-wali-fence-wait.patch`（见上文“wgpu 与 winit”第 4 项）。功能取舍：关 `parley/complex-scripts` 省 3.63 MiB `icu_segmenter_data`；**未开 `heif`（不能开 `.heic`/`.heif`）**；去掉 `mcp`/`serve`（传入 `mcp`/`serve`/`help` 均报错退 2）；保留 `arboard`+`wl-clipboard-rs` 系统图片剪贴板（+0.35 MiB，0 `fork`）；桌面条目仅认领外壳预览不了的 27 项扩展名（25 MIME，含 `crates/raw` 真解全像素的 10 种 RAW，裁去仅退内嵌 JPEG 的 `cr3`/`srf`/`sr2`/`orf`）；无内置选择框回退，portal 不可用时状态栏报错；WALI 自动化路径不套工作区白名单；`LANG=zh_TW.UTF-8` 退回英文；简中核对无 `translation_gaps_report`，须用 `cargo xtask i18n-report --locale zh-hans`（`zh-hans` 3,680 行多于 `source_keys()` 2,523 项，差额为未入分母的动态 `tr()` 键、上下文键与历史词条）；上游通扫 0 处遥测/网络崩溃上报（仅本地 panic 日志）。
- **内存与局部线程池上限实测**（`photocraft-memory.patch`）：推迟 `rayon_init_threads(1..=4)`、合成器构建线程设 1、9 处局部线程池上限从 16–32 收紧至 4（`scratch_file` 3）、调低光栅/效果/画笔缓存（128/128/32 MiB）；`malloc_tuning::apply()` 在 musl/WALI 上本为空操作，无需处理。单变量撤回 9 处上限对照（`prototypes/craft-gpu/photocraft/bench-{final,cli-caps}.mjs`）：Chromium 10 MP / 24 MP 峰值 248–250 / 334–346 → 291 / 389 MiB、线程 19–25 → 43–46（单独省 **42–49 MiB 与 25–27 线程**并提速 10%–14%）；CLI 10 MP PSD 保存 3.0–4.1 s（54–66 任务）→ 1.6 s（24 任务，快 **2.2×** 且避免撞默认 64 任务上限），代价为 10 MP PNG 编码略慢 ~7%（1,135–1,147 → 1,193–1,279 ms，换少 18 MiB 与任务 22→10），10 MP 高斯模糊持平（任务减半）。撤回合成器构建=1 对 Firefox 首次 Camera Raw 仅差 ~130 ms。
- **体积、实测与待定裁剪项**（`sc3`，442 依赖，0 `SYS_fork`/`SYS_h5box_spawn`，预处理 13.1 s）：`apps-sc3o-photo` 链接 54.29 MiB → 预处理 **41.85 MiB**（`gzip -9` 16.08 MiB、`brotli -11` 12.18 MiB，较摸底基线省 4.96 MiB / gz9 省 2.90 MiB）。`h5box-playwright:1.63-all`（`zh-CN`，`PHOTOCRAFT_FORCE_GPU=1`，两轮交换顺序，10 MP `great-wave.jpg` / 24 MP 缩放图）：
  - Chromium 153（WebGPU）：首帧 722–784 ms / 开 10 MP 2.97–3.15 s / 缩放平移 44–51 ms（756 命令/帧）/ Camera Raw 2,458 ms / 静置 10 s 0 换帧 / 10 MP 248–250 MiB（19–20 线程）/ 24 MP 334–346 MiB（15–25 线程）。
  - Firefox 155（WebGL 2）：首帧 779–798 ms / 开 10 MP 0.82–1.10 s / 缩放平移 26–27 ms（3,186 命令/帧）/ Camera Raw 346–608 ms / 静置 10 s 0 换帧 / 10 MP 166 MiB（9 线程）/ 24 MP 255 MiB（11 线程）。
  - **暂保留的 6 项可选裁剪大块**（按 `wasm-ld --Map` 原始占比）：Wasm 插件宿主（`wasmi*`+`wasmparser` ~0.87 MiB，较适合默认关）、PDF 导入（`hayro*` ~0.85 MiB）、RAW+JXL（~0.86 MiB）、滤镜与人脸液化（~0.96 MiB）、PSD/Affinity（~0.26 MiB）、英文拼写词典（0.21 MiB）。另 `pdfcraft-rustix-1.1-statx.patch` 目前由 PdfCraft 与 PhotoCraft 共用，待统一去前缀改名。截图：[photocraft-workspace.png](photocraft-workspace.png)、[photocraft-cameraraw.png](photocraft-cameraraw.png)、[photocraft-about.png](photocraft-about.png)。

### 给新程序要做的补丁

全部补丁在 `tools/toolchain/rust/patches/`，工作区 8 类模式（渲染器、桌面服务、字体、品牌与许可、单二进制合一、系统窗框、翻译与语言跟随、专项裁剪/性能）直接参照现有 `craft/*.env`。跨程序的命名规矩、隐藏坑与发版红线：

- **命名规矩**：共用 vendor 补丁不带程序前缀（`craft-<crate>-<做什么>.patch` 或 `<外部crate>-<版本>-<做什么>.patch`）；单程序补丁带 `<程序>-` 前缀；因 `craft-libs` 或 `winit` 版本不同无法 `--fuzz=0` 合并而留多份时附提交号前 8 位（如 `winit-0.30-no-kwin-blur-0dfcec0e.patch`、`craft-print-no-spool-6e03f65b.patch`）。
- **精确目录名静默跳过坑**：`build-craft.sh` 对 `rustix-1.1.*` 与 `libc-0.2.*` 用通配，但对 **`cap-primitives-4.0.3`、`craft-proof-0.1.0`、`dirs-sys-0.5.0`、`ring-0.17.14`** 仍按精确目录名匹配，锁了其他版本会被静默跳过，新程序须核对。
- **`craft-libs` 分支非线性坑**：提交时间晚不等于包含早提交修复（例如 PdfCraft `9888a585` 晚于 DeckCraft `82ae5969` 但非其后代，仍需 `craft-ui-contract-dialog-focus.patch`）；一律查源码或以 `patch --dry-run --fuzz=0` 判断。
- **`zbus-5.19-no-spawn.patch` vs `craft-platform-no-zbus.patch` 二选一**：仍需 `zbus`（如经 `craft-dialogs` 调 zbus `SaveFile` 的四款办公程序）用前者禁其拉起外部进程；不依赖 `zbus`（如仅经 `rfd` → `libdbus-1` 调门户的 CADCraft）用后者可连带裁剪 `zbus` 及 25 个异步传递 crate 与轮询线程。经 `patch --dry-run --fuzz=0`（`craft-window-no-gsettings.patch`、`pdfcraft-craft-ui-contract-cjk.patch`）与逐文件/段比对（`craft-window-no-x11.patch`、`craft-platform-no-zbus.patch`）核实：前两者适用全部四款办公程序，`craft-platform-no-zbus.patch` 的补丁文本亦适用全部四款（若不再依赖 `zbus` 时可启用），`craft-window-no-x11.patch` 适用含 `x11rb` 的 GridCraft/DeckCraft（`pdfcraft-craft-ui-contract-cjk.patch` 现由 PdfCraft 与 CADCraft 共用，待四款办公程序统一重编后再去前缀）。
- **`winit-0.30-wayland-dnd.patch` 适用边界**：`storytold/winit` 仅在 `wl_data_device.enter` 读一次 `text/uri-list`。**盒内外壳拖放**时 h5box 合成器在 `drop` 前即返回真实 `text/uri-list`，因此未打补丁的 `storytold/winit` 程序也能直接收到盒内拖放（详见 [display.md](display.md)“拖放”）；仅**盒外（系统）拖放**因浏览器在 `drop` 前不给文件名、合成器返回立即关闭的空管道，会导致未打补丁程序放下后丢 `DroppedFile`。`patch-craft-platform.sh` 检测到 `src/platform_impl/linux/wayland/seat/dnd.rs` 即以 `--fuzz=0` 自动应用本补丁（非空 `enter` 照常发真实 `HoveredFile(path)`，空 `enter` 发 `HoveredFile(PathBuf::new())` 亮起 DropVeil，`drop` 时仍空则补发 `HoveredFileCancelled`；`drop_performed` 时尚无路径则取消旧 reader 重读 `text/uri-list`）。6 个用 `storytold/winit`（`a517b384` / `0dfcec0e`）的程序均适用（CADCraft、PhotoCraft 及 PdfCraft `apps-sc3l-dnd` 已带入，WordCraft/GridCraft/DeckCraft 下次重编自动带上）；**SolidCraft（三维建模）用本地 `vendor/winit` 无 `seat/dnd.rs` 不能共用**，后续单补 `DataDeviceManagerState` + `dnd.rs` 即可，不会与 `vendor/egui` 的 `smithay-clipboard` 冲突（`WinitState::new` 先于 `smithay-clipboard` 建 `wl_data_device`，命中 h5box 的 `deviceOf`）。
- **发版清单与 `PATCHES_COMMIT` 更新顺序（红线）**：`tools/release/check.sh` 会拿每个程序构建提交里的补丁与 `PATCHES_COMMIT` 打出的 `patches/` 逐个比对。因此须等四个办公程序全部从改名后的提交重编并更新构建提交，才能把 `tools/release/THIRD-PARTY.md.in` 里的旧补丁名与 `PATCHES_COMMIT` 一同更新。旧名 → 现名对照（历史记录与当前 `THIRD-PARTY.md.in` 仍留旧名）：

| 旧名 | 现名 | 变化 |
| --- | --- | --- |
| `wordcraft-craft-dialogs.patch` | `craft-dialogs-no-zenity-probe.patch` | 改名 |
| `wordcraft-craft-ui-shell.patch` | `craft-ui-shell-no-wgpu-x11.patch` | 改名 |
| `wordcraft-craft-print.patch` | `craft-print-no-spool.patch` | 改名 |
| `wordcraft-craft-ui-contract.patch` | `craft-ui-contract-no-fc-match.patch` | 改名 |
| `wordcraft-craft-dialog-focus.patch` | `craft-ui-contract-dialog-focus.patch` | 改名 |
| `wordcraft-craft-window.patch`、`deckcraft-craft-window.patch` | `craft-window-no-gsettings.patch` | 合并为单份 |
