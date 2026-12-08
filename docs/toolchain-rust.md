# Rust 工具链运行手册

在盒外把 Rust 程序编译成 h5box 能跑的 WALI 二进制。用的是上游 Rust 的 `wasm32-wali-linux-musl` 目标（tier 3，
没有预编译的 std），std 随程序从源码编（`-Zbuild-std`），链接 C 工具链镜像里的 wali-musl。工具链全部在 Docker 镜像
`h5box-toolchain-rust` 里，它派生自 C 工具链镜像 `h5box-toolchain`（见 `docs/toolchain.md`）；预处理和运行与 C 程序相同。

## 组成

| 部件 | 版本 | 来源 |
| --- | --- | --- |
| rustc、cargo、宿主（x86-64）的 std、rust-src | nightly 2026-11-17：rustc 1.102.0-nightly `5df8c02af`（LLVM 23.1.5），cargo `ede6cefea` | static.rust-lang.org 当天的四个发布包，sha256 取自当天的 `channel-rust-nightly.toml`；不装 rustup |
| 目标 | `wasm32-wali-linux-musl`（上游 tier 3） | rustc 自带的目标定义；std 用 `-Zbuild-std` 随程序编 |
| 共享库的目标 | `wasm32-wali-linux-musl-side`（w12 起） | 镜像构建时由 `tools/toolchain/rust/side-target.py` 从内置目标生成，见“共享库” |
| libc | wali-musl（C 工具链镜像里的同一份 `libc.a`） | 放进目标的 self-contained 目录 |
| 链接器 | rustc 自带的 rust-lld，经 `wali-rust-ld` | 见“坑”2 |
| libunwind | `tools/toolchain/rust/unwind.c` | std 在 musl 上要链 `-lunwind`，见下文 |
| std 补丁 | `tools/toolchain/rust/patches/rust-std-*.patch` | 打在镜像里的 rust-src 上，见“坑”5 |

**为什么是 nightly**：`-Zbuild-std` 只有 nightly 有，而这个目标没有预编译的 std。按日期钉死，四个发布包都校验 sha256，
同样的输入得到逐字节相同的程序（rg、fd 各编两遍核对过）。升级：改 `Dockerfile` 的 `RUST_DATE` 和四个 sha256（当天清单里
`[pkg.rustc.target.x86_64-unknown-linux-gnu]` 等的 `xz_hash`，rust-src 在 `[pkg.rust-src.target."*"]`），再看 std 补丁还打不打得上。

## 构建镜像

```sh
docker build --build-arg BASE=h5box-toolchain:w12 -t h5box-toolchain-rust:w12 tools/toolchain/rust
```

`h5box-toolchain-rust:g14` 是以 `h5box-toolchain:g12`（sysroot 里有 webgpu.h）为底、用同一个 Dockerfile 打的（`--build-arg BASE=h5box-toolchain:g12`），
给 wgpu 的程序（下文“wgpu 与 winit”）：它们链 `build-gles.sh`、`build-webgpu.sh` 编的库，这两个脚本要 g12。Dockerfile 没有改。

现在用的是 `h5box-toolchain-rust:sc3`（id `sha256:2c85d7ea09ee…`，2,605,138,404 字节，约 2.61 GB）：同一个 Dockerfile，`--build-arg BASE=h5box-toolchain:sc3`。
与 `h5box-toolchain-rust:sc1` 比 `/opt` 下全部 7,242 项（普通文件与符号链接）的 sha256，只有 3 个文件不同：
`wali/sysroot/lib/libc.a`（承自 sc2 的 `pidfd`/`preadv2` 加 sc3 的 `posix_spawn`，`self-contained/libc.a` 符号链接指向它）、`wali/sysroot/include/sys/uio.h`（承自 sc2 的 `preadv2`/`pwritev2` 与 `RWF_*`，`-rust:sc1` 是基于 sc1 的）与打了 `patches/rust-std-wali-spawn.patch` 的 `rust/lib/rustlib/src/rust/library/std/src/sys/process/unix/unix.rs`。
自 sc3 起，Rust 的 `std::process::Command` 仅走 `posix_spawn`（`wali.SYS_h5box_spawn`），不再链接 `fork`（下文“Asyncify”）。`tools/toolchain/check-dl.py` 在此镜像上全项通过。

上一版是 `h5box-toolchain-rust:sc1`（id `sha256:885e8ae3146c…`，2.6 GB）：同一个 Dockerfile，`--build-arg BASE=h5box-toolchain:sc1`。
sc1 与 g12 只差 `libc.a`，`syscall()` 不再带 fork（toolchain.md“现在的镜像”），Rust 程序因此不再为锁整个过 Asyncify（下文“Asyncify”）。
Rust 一侧的输入（Dockerfile、std 补丁、`unwind.c`、`side-target.py`、`wali-rust-ld`）自 g14 没有改。

`BASE` 是 C 工具链镜像的标签（默认 `h5box-toolchain:w12`），必须与编 C 程序的那个镜像一致：Rust 程序链接它的 `libc.a`，
C 镜像换了 wali-musl 的补丁，Rust 镜像就要以新标签重建、程序重编（`__main_void.o` 等都在每个程序里，校验值随之改变）。
在已有的 C 镜像上约 1 分钟（大头是下载 140 MB 的发布包；w12 在工作站上 42 秒），镜像多约 0.9 GB。工作站上 `w10` 的
`h5box-toolchain-rust:w10` 留着（rg、fd 在它上编）。

镜像做的事（都写在 `Dockerfile` 里）：

- 把 rustc、cargo、宿主 std、rust-src 装到 `/opt/rust`，`PATH` 里有 `cargo`、`rustc`。
- 把 `patches/rust-std-*.patch` 打到 rust-src 上（`-Zbuild-std` 编的就是它）。
- 目标的 self-contained 目录（rustup 给 musl 目标放 crt 与 libc 的地方）放 wali-musl 的 `crt1-command.o`、`libc.a` 和
  `unwind.c` 编的 `libunwind.a`。
- cargo 的配置走环境变量：

| 变量 | 值 | 原因 |
| --- | --- | --- |
| `CARGO_TARGET_WASM32_WALI_LINUX_MUSL_LINKER` | `wali-rust-ld` | 去掉 `--allow-undefined`（“坑”2） |
| `CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS` | `-C link-arg=--max-memory=2147483648 -C link-arg=--export-table -C link-arg=--table-base=2 -C strip=debuginfo` | 与 `wali-cc` 相同的链接参数（内存上限 2 GiB；信号 handler 是函数表下标，0、1 留给 `SIG_DFL` 和 Linux 的 `SIG_IGN`）；保住 `target_features`（“坑”3） |
| `WASM_MUSL_SYSROOT` | `/opt/wali/sysroot` | cc crate 为这个目标编 C 时要（“坑”4） |

基础镜像的 `CC=wali-cc` 等也还在：cc crate 编目标的 C 代码用它。

## 编译自己的程序

在 Cargo 工程的目录里：

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w12 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' \
  tools/toolchain/run.sh cargo build --release --target wasm32-wali-linux-musl -Zbuild-std=std,panic_abort
node tools/prepare-wasm.mjs target/wasm32-wali-linux-musl/release/foo.wasm foo.wasm -O
node bin/h5box.mjs --add foo.wasm foo
```

- `run.sh` 把当前目录挂到 `/work`、以调用者的 uid 运行、`HOME=/tmp`；`CARGO_HOME` 指到工程里，下载的 crate 下次还在。
- `-Zbuild-std=std,panic_abort`：每个工程（每个 profile）第一次编时连 std 一起编，3 个核约 15–20 秒，之后增量。`panic_abort`
  见下面的“panic”。
- 产物在 `target/wasm32-wali-linux-musl/<profile>/`，名字带 `.wasm`。没有过 prepare-wasm 的也能跑，但不能 fork、
  不做循环头的信号检查。在 `h5box-toolchain-rust:sc3`（含 `patches/rust-std-wali-spawn.patch` 与新的 `wali-musl-posix-spawn-fork.patch`，`posix_spawn` 经内核起子进程，不 fork；architecture.md“posix_spawn”）上，`std::process::Command` 只用 `posix_spawn`，只经 `Command` 起子进程的程序不再导入 `wali.SYS_fork`，`prepare-wasm` 不再给它们做 Asyncify（几 MB 的程序预处理从一两分钟降到约 1 秒）。直接调用 `libc::fork` 的程序（如 `wl-copy`）仍导入 `SYS_fork` 并过 Asyncify。
- 要加编译参数时别直接设 `RUSTFLAGS`：它会盖掉镜像给目标的那组参数（cargo 只取一处）。在原值后面追加：
  `CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS="$CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS -C target-cpu=..."`。
- 带 C 代码的 crate（cc crate）直接能编，用镜像里的 `wali-cc`；要链系统库的 `*-sys` crate 经 pkg-config 找它时，设
  `PKG_CONFIG_ALLOW_CROSS=1`、`PKG_CONFIG_ALL_STATIC=1` 和指向用 `wali-configure` 编出的库的 `PKG_CONFIG_PATH`
  （`build-ripgrep.sh` 的 PCRE2 就是这样）。C++ 的依赖没有试过。

### std 里能用的

在 box 里（Node 宿主）逐项试过：命令行参数（std 自己经 `wali.__cl_*` 取）、环境变量、文件与目录（符号链接、硬链接、
改名、`canonicalize`、`set_len`、`read_dir`）、`SystemTime` 与 `Instant`、`thread::sleep`；线程（`spawn`、线程名、
thread-local、`Mutex`/`Condvar`、`RwLock`、`Barrier`、`OnceLock`、`park`、`thread::scope`、`available_parallelism`、
一个 6 线程的工作池跑 2000 个任务），锁是 std 自己的 futex 实现（经 `SYS_futex`，进内核）；`std::process::Command`
（`output`、退出码、管道两头、`env`、`current_dir`、`NotFound`、`kill`、两个子进程用管道相连、被信号杀死的子进程、
4 个线程同时起子进程）；用 `libc::sigaction` 装的 SIGINT、SIGTERM handler（包括在不做系统调用的计算循环里）、默认动作；
`IsTerminal` 与 `TIOCGWINSZ`；`std::net` 的 TCP（回环上的监听与连接、拒绝连接、`localhost` 经 musl 的解析器）；
`libc::mmap` 文件（私有映射、共享映射写回）；stdin；`process::exit`；`File::try_clone`（镜像的 std 补丁之后）。

### 不能用或不一样的

- **panic 只能 abort**（目标的默认）。`-Cpanic=unwind -Ctarget-feature=+exception-handling -Zbuild-std=std,panic_unwind`
  编得出来，`catch_unwind` 也管用，但不支持：h5box 的 execve 用一个 JS 异常把旧程序的栈展开掉，而 WebAssembly 的
  `catch_all` 连 JS 异常也接住。于是 fork 出的子进程 exec 成功之后，旧程序里 Rust 的清理代码（析构）还在跑，经过
  std 不许展开的帧（`extern "C"` 的线程入口）时进程 abort（在线程里起子进程必现）。panic=abort 的程序没有这些代码，
  exec 的展开直接穿过去。
- **回溯是空的**：wasm 代码看不到自己的调用栈，`RUST_BACKTRACE=1` 只打印“stack backtrace:”一行（`unwind.c` 的
  `_Unwind_Backtrace` 不回调）。panic 的消息和位置照常。
- **栈溢出**：wasm 没有保护页。主线程的栈在内存最前面（目标链接时 `--stack-first`），溢出时访存越界，进程以
  SIGSEGV 结束；线程的栈在堆里，溢出会悄悄改坏别的内存。std 给线程的默认栈 2 MiB（`RUST_MIN_STACK` 可改）。
- **`Command` 只用 `posix_spawn`**（`sc3` 镜像起，`rust-std-wali-spawn.patch`）：要 fork 才做得到的 `uid()`、`gid()`、`groups()`、
  `chroot()`、`pre_exec()` 与 `create_pidfd()`（unstable）让 `spawn()` 回 `ErrorKind::Unsupported`；要它们的程序自己调 `libc::fork`
  （照旧导入 `SYS_fork`、过 Asyncify）。改了 `PATH`（含 `env_clear()`）又不带斜杠的程序名，std 照 `execvpe` 在子进程的 `PATH` 里逐个目录
  `posix_spawn`；`setsid(true)`（unstable）走 `POSIX_SPAWN_SETSID`。`CommandExt::exec` 照旧（进程内 `execvp`）。
- 直接调用 wali-musl 没有的 libc 函数（例如 `libc::statx`）是链接错误（“坑”2）；std 自己用到的都在。
- Rust 写的主程序还做不成能装共享库的那种（`-rdynamic` 链接没成：libc 重复定义，放开之后又缺 compiler-rt 的 `__multc3`，见
  [webgpu.md](webgpu.md)“Rust：wgpu”）；crate 要 `dlopen()` 的 C 库静态链进并由 `static-dl.c` 回答。C 的主程序装 Rust 编的库没有问题：
  `cdylib` 用下面的侧模块目标编（[dynamic-loading.md](dynamic-loading.md)）。

## 共享库（侧模块）

内置目标的 `cdylib` 是一个自带内存的独立 reactor 模块（`relocation-model` 是 `static`，链接参数是程序的，还要 self-contained 目录里没有的
`crt1-reactor.o`），不是能被 `dlopen()` 装的侧模块。镜像另有一个目标 `wasm32-wali-linux-musl-side`，`cdylib` 用它编，得到的就是侧模块
（与 `wali-cc -shared` 的一样，见 [toolchain.md](toolchain.md) 的“共享库”；PyO3、maturin 的扩展就是这样的 `cdylib`）：

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w12 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' \
  tools/toolchain/run.sh cargo build --release --target wasm32-wali-linux-musl-side -Zbuild-std=std,panic_abort
# target/wasm32-wali-linux-musl-side/release/<名字>.wasm 就是侧模块，改名成 .so 用
```

- 目标定义由 `side-target.py` 在镜像构建时从内置目标的 JSON（`rustc -Z unstable-options --print target-spec-json`）生成：
  `relocation-model` 改成 `pic`，链接参数换成 `wali-cc -shared` 的那组，去掉程序的链接参数与 `crt1-reactor.o`。放在 rustc 的 sysroot 里
  （`lib/rustlib/wasm32-wali-linux-musl-side/target.json`），rustc 按名字就找得到；同目录 `lib/self-contained/` 放空的 `libc.a`（libc 用主程序的）
  和位置无关的 `libunwind.a`（`unwind.c` 只取回溯那一半：panic 只能 abort）。
- 不是内置的目标，rustc 只在 `-Z unstable-options` 下接受（“custom targets are unstable and require `-Zunstable-options`”）：镜像的
  `CARGO_TARGET_WASM32_WALI_LINUX_MUSL_SIDE_RUSTFLAGS` 带着它和 `-C strip=debuginfo`，链接器同样是 `wali-rust-ld`（环境变量的规矩同上）。
- 每个侧模块带一份 std（`tools/toolchain/check-dl.py` 编的小库 1.29 MB）。std 直接导入 `wali.__cl_get_argc` 等取命令行参数，装载器要把
  这些导入接到运行时自己的实现（第 2 步）。
- `tools/toolchain/check-dl.py` 在这个镜像里跑时也编一个 Rust 侧模块并检查它（见 toolchain.md 的“检查脚本”）。
- PyO3/maturin 的 Python 扩展用这个目标的一份副本编，名字换成 `wasm32-wali_side-linux-musl`（`-Zjson-target-spec`）：PyO3 的构建脚本用
  target-lexicon 解析 `TARGET`，`wasm32-wali-linux-musl-side` 的第五段只能是二进制格式（elf、wasm 等），解析不了即 panic；maturin 不认 wasm32
  的 Linux，照构建机的样子跑，cargo 经 `build.target` 编这个目标。做成了 `tools/toolchain/wheels/build.sh` 的 `maturin_wheel`
  （[dynamic-loading.md](dynamic-loading.md) 的第 6 步）。
- 没试过的：带 C 代码的 crate（cc crate 不认得这个目标名）。

## ripgrep 与 fd

```sh
export H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc3
tools/toolchain/run.sh tools/toolchain/rust/build-ripgrep.sh out/ripgrep   # 下载、校验，编 PCRE2 与 rg，16 核约 40 秒
tools/toolchain/run.sh tools/toolchain/rust/build-fd.sh out/fd             # 约 30 秒
node tools/prepare-wasm.mjs out/ripgrep/rg.wasm demo/apps/rg.wasm -O       # sc3 上不过 Asyncify，约 1.2 秒
node tools/prepare-wasm.mjs out/fd/fd.wasm demo/apps/fd.wasm -O            # sc3 上不过 Asyncify，约 0.8 秒
```

源码是 crates.io 上发布的包（带发布时的 `Cargo.lock`，依赖按 `--locked` 取），sha256 写在脚本开头；共用的部分（下载、
解包、构建、列出链接进去的 crate 与许可证）在 `common.sh`。输出目录里有 `crates.txt`（链接进程序的 crate 和许可证）
和构建日志。源码目录和 cargo 的下载目录不进程序（`--remap-path-prefix`），换个地方编字节也一样。

| 部件 | 版本 | 许可 | 来源 |
| --- | --- | --- | --- |
| ripgrep | 15.2.0（2026-07-15） | Unlicense OR MIT | crates.io `ripgrep-15.2.0.crate`，sha256 `a30750b6…ec71`（同 crates.io 索引的 cksum） |
| fd | 10.5.2（2026-11-07） | MIT OR Apache-2.0 | crates.io `fd-find-10.5.2.crate`，sha256 `f7e6acb7…c72e` |
| PCRE2 | 10.49（2026-09-28） | BSD-3-Clause（带 PCRE2 的例外条款） | GitHub 发布包 `pcre2-10.49.tar.bz2`，sha256 `53c156e1…d384`（同发布页的 digest） |
| 依赖的 crate | 见 `crates.txt` | 全是宽松许可：MIT OR Apache-2.0、Unlicense OR MIT、MIT；encoding_rs 是 (Apache-2.0 OR MIT) AND BSD-3-Clause，unicode-ident 是 (MIT OR Apache-2.0) AND Unicode-3.0 | crates.io，按 `Cargo.lock` 的 checksum |
| Rust 的 std | 同工具链 | MIT OR Apache-2.0（链接进去的 std 依赖另有 Zlib、0BSD 等可选） | rust-src |
| wali-musl | 同 C 工具链 | MIT | C 工具链镜像 |

- **rg**：ripgrep 自己发布二进制用的 profile `release-lto`（fat LTO、一个代码生成单元、panic=abort）。`rg -P`（PCRE2）：
  pcre2-sys 编它自带的 PCRE2 时一律开 JIT，JIT 没有 wasm 后端，也没有开关能关；所以脚本用 `wali-configure` 编 PCRE2
  10.49（静态、只要 8 位、`--disable-jit`），pcre2-sys 经 pkg-config 取它（`PCRE2_SYS_STATIC=0`），脚本核对确实链的是它。
  `rg --pcre2-version` 是“PCRE2 10.49 is available (JIT is unavailable)”。没有 JIT 时 `-P` 慢于默认的正则引擎，
  只在要环视、反向引用时用它。
- **fd**：fd 的 `release` profile（LTO）。去掉了 clap 的 `wrap_help`：它经 terminal_size 用 rustix，rustix（连同
  linux-raw-sys）编不了 wasm32 的 Linux（见“第三方 crate”）。代价是帮助文本按 clap 的固定宽度折行，而不是终端宽度。
  `Cargo.lock` 只少了 terminal_size 一项，构建日志里有差异。

**体积**（字节；gzip 是 `-9`）：

| | 链接产物 | 预处理后 | gzip（预处理后） |
| --- | ---: | ---: | ---: |
| rg（带 PCRE2，w10，过 Asyncify） | 4,383,200 | 5,492,242 | 1,712,853 |
| rg（带 PCRE2，sc3，不过 Asyncify） | 4,371,745 | 3,914,302 | 1,254,558 |
| fd（w10，过 Asyncify） | 3,295,464 | 4,137,395 | 1,312,701 |
| fd（sc3，不过 Asyncify） | 3,285,782 | 2,888,755 | 972,719 |

PCRE2 让 rg 大了约 0.7 MB。在 w10 上两个程序都因 `Command`（rg 的 `--pre`、`-z`，fd 的 `-x`、`-X`）导入 `wali.SYS_fork` 而过 Asyncify（预处理后大 25%）；在 `sc3` 上重编后不再导入 `SYS_fork`、只加信号检查，预处理后分别缩小 28.7%（-1.58 MB，gzip -458 KB）与 30.2%（-1.25 MB，gzip -340 KB），预处理耗时从约 90 s / 50 s 降至 1.2 s / 0.8 s（候选包 `apps-sc3a-spawn.tgz`）。
预处理的结果与机器无关：本机和工作站上预处理出的字节相同。

**验证**：`tests/integration/rust.test.ts`（Node）与浏览器步骤 `tests/e2e/steps/77-rust.mjs`（Chromium）跑
`rust-cases.ts` 的用例，期望输出是同一版本、同一份源码和 `Cargo.lock` 编出的原生程序（x86-64 Linux）对同样的脚本的
输出：普通搜索与行号、`--json`、glob、`-t`/`-T`、隐藏与被 `.gitignore` 忽略的文件、二进制文件、3000 个文件的并行遍历
（多线程与 `-j1`）、stdin、读的一方提前退出（`| head`）、`-P` 的环视、Unicode 类与大小写折叠、`-r`、`-C`；fd 的扩展名、
类型、glob、隐藏与忽略、3000 个文件、`-x`/`-X`、`-0`、退出码。开发时还在 Node 的 5471 个真实文件（Node v26 的 `lib/`
与 `test/parallel/`）上与原生程序对比了 45 条命令，输出全部相同。

**速度**（工作站，Node 宿主限 3 个核，box 的 nproc 是 3；树是上面的 5471 个文件、33 MB；从宿主看一次运行的耗时，
5 次的中位数，模块已编译过；box 里经 BusyBox `sh` 并 `| wc -l`，这两样约占 90 ms；原生是同一源码编的 x86-64 程序，
同样限 3 个核）：

| | box | 原生 |
| --- | --- | --- |
| `rg --version`（启动到退出，不经 shell） | 11–24 ms | 1 ms |
| `rg -c require`，默认线程数（3） | 410–490 ms | 21 ms |
| `rg -j1 -c require` | 280 ms | 47 ms |
| `grep -rc require .`（box 里是 BusyBox，原生是 GNU grep） | 960 ms | 24 ms |

box 里 rg 比 BusyBox grep 快三倍多，但多线程反而慢：每个文件约 10 次系统调用（rg 自己的：约 3 次 `read`，`openat`、
`close` 各一次，有匹配的文件再加一次 `getcwd`、约 3 次失败的 `readlink`、一次 `write`，原生 glibc 下 strace 数出来的
一样；musl 的 `open` 另加一次 `fcntl(F_SETFD)`），全部经单线程的内核 Worker，线程多了只是排队，还要多起几个 Worker。
只列文件（`rg --files`）每个文件 0.2 次。Chromium 里（本机）rg、fd 首次启动约 0.2 秒（含下载），之后约 20 ms。

## wgpu 与 winit

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc1 tools/toolchain/run.sh sh -c 'tools/toolchain/build-wayland.sh out/wayland &&
  tools/toolchain/build-gles.sh out/gles && tools/toolchain/build-webgpu.sh out/webgpu &&
  tools/toolchain/rust/build-wgpu-rs.sh out/wgpu-rs'
node tools/prepare-wasm.mjs out/wgpu-rs/wgpu-rs-triangle-webgpu.wasm demo/apps/wgpu-rs-triangle-webgpu.wasm -O   # 每个程序一行
```

`build-wgpu-rs.sh` 编四个程序（`PROGRAMS` 可只点其中几个）：`wgpu-rs-triangle/` 的三种编法与 `wgpu-rs-compute/`（[webgpu.md](webgpu.md)
“Rust：wgpu”）。它们只用 wgpu 30.0.2 的公开 API（三角形另用 winit 0.31.0-beta.4 的 Wayland 后端），依赖钉在各自的 `Cargo.lock`；WebGPU 那条
后端是 `h5box-wgpu/`（wgpu 的 `custom` 接口经 FFI 调 libwebgpu，路径依赖）。

| 程序 | cargo 特性 | wgpu 的补丁 | 链的库 |
| --- | --- | --- | --- |
| `wgpu-rs-triangle` | 默认（`gles`） | 全改 | libEGL、libGLESv2、libwayland-client、-egl、libxkbcommon |
| `wgpu-rs-triangle-webgpu` | `--no-default-features --features webgpu` | `--webgpu-only` | libwebgpu、libwayland-client、libxkbcommon |
| `wgpu-rs-triangle-both` | `--features webgpu`（加上默认的 `gles`） | 全改 | 上两行的并 |
| `wgpu-rs-compute` | — | `--webgpu-only` | libwebgpu、libwayland-client（libwebgpu 的表面在 Wayland 上） |

每个程序拷一份项目（连同 `h5box-wgpu/`）到 `$WAYLAND_SRC/wgpu-rs-build/<程序>/` 再编，cargo 的产物在 `$WAYLAND_SRC/wgpu-rs-target/<程序>/`
（各自增量：`RUSTFLAGS` 不同，共用一个目录会互相作废）；要同一个 `WAYLAND_SRC` 里先跑过 `build-wayland.sh`、`build-gles.sh`、
`build-webgpu.sh`（链它们装进根里的静态库）。输出 `<程序>.wasm` 与 `<程序>.crates.txt`（链进去的 crate 与许可）；只开 WebGPU 的程序若列出
wgpu-core、wgpu-hal 或 naga，脚本失败。三件事：

1. **条件编译**：`patch-wasm-linux.sh`（在 `patch-rustix.sh` 之前跑，用法同它：拷出 crate、改、写 `.cargo/wali-wasm.toml` 给 `--config`）。wgpu、
   wgpu-core、wgpu-hal、wgpu-types、glow、winit、winit-core、winit-common、winit-wayland 把一切 wasm32 当网页（选 web-sys、WebGL、winit-web），
   脚本把它们 `Cargo.toml`、构建脚本与源码里的 `target_arch = "wasm32"`、`target_family = "wasm"` 一律换成“且不是 Linux”。`--webgpu-only`
   （只开 WebGPU 的程序）不这样改 wgpu：它照网页的样子不要 wgpu-core、wgpu-hal、naga，只把构建脚本的 `send_sync` 加上 Linux，wgpu 的类型就
   同 Linux 一样是 Send、Sync（WALI 有线程）；wgpu-types 照旧改。另改 winit 一处：它只为
   `gettid()` 要 rustix 的 `thread`（winit-wayland 还要 `system`），rustix 的 libc 后端在这个目标上编不出这两块（用 linux-raw-sys，`patch-rustix.sh`
   把它清空了），改用 `syscall(SYS_gettid)`（wali-musl 没有 `gettid()`）。脚本先 `cargo fetch` 所有平台的 crate：改之前按这个目标取，取不到 wgpu-core、
   Wayland 那些 crate。calloop、polling、sctk、wayland-backend 用 rustix 1.1，照旧由 `patch-rustix.sh` 改。
2. **dlopen 的库静态链进来**：khronos-egl、wayland-sys、xkbcommon-dl 用 libloading `dlopen` libEGL、libwayland-client、libwayland-egl、libxkbcommon。
   wayland-sys 的 `dlopen` 在 gles 那份里由 wgpu-hal 打开，只开 WebGPU 时没人开、它就要 pkg-config 链 libwayland-client：三角形的
   `Cargo.toml` 给 winit 明开 `wayland-dlopen`，三种编法同一条路。脚本按每个程序装的库（上表）写一张表（`static-dl-libraries.c`，含
   `static-dl.c`；GL 的头文件与垫片只在有 EGL 的程序里），从这几个静态库定义、头文件也声明的符号里取，程序链接时加
   `--wrap=dlopen,dlsym,dlclose,dlerror` 与这几个库，表里的库名由表答，别的仍走 libc 的 `dlopen`。选这条的量与理由见 webgpu.md“EGL 等库”。
   libloading 要链 `-ldl`：wali-musl 的 `dlopen` 在 libc 里，脚本给一个空的 `libdl.a`（musl 也这样）。
3. **Asyncify**：std 的 futex（`Mutex` 等）与 parking_lot 经 libc 的 `syscall()` 进内核。g12 的 wali-musl 里 `syscall()` 按号分派到
   每个系统调用的导入，其中有 `SYS_fork`，prepare-wasm 就给整个程序做 Asyncify；一个只有 std、4 个线程抢一把 `Mutex` 的程序也这样。
   sc1 的 `syscall()` 不分派 fork 一类的号（toolchain.md“现在的镜像”），这些程序不再导入 `SYS_fork`，只加信号检查。
   11-27 在工作站上量（`-O` 预处理，gzip 用 `gzip -n -9`，单位字节）：

   | 产物 | 改前预处理后（g14） | gzip | 耗时 | 改后预处理后（sc1） | gzip | 耗时 |
   | --- | ---: | ---: | ---: | ---: | ---: | ---: |
   | wgpu-rs-triangle | 6,640,574 | 2,097,215 | 117 秒 | 4,473,808 | 1,489,206 | 1.9 秒 |
   | wgpu-rs-triangle-both | 7,250,366 | 2,273,472 | 116 秒 | 4,823,425 | 1,604,573 | 2.1 秒 |
   | wgpu-rs-triangle-webgpu | 2,945,345 | 911,444 | 42 秒 | 2,043,656 | 654,670 | 1.1 秒 |
   | wgpu-rs-compute | 972,833 | 324,387 | 16 秒 | 650,799 | 236,231 | 0.7 秒 |

   链接产物两边只差几十字节（改前 5,446,587、5,941,248、2,621,674、804,183）。eframe 示例与 WordCraft 的对照见下文各自一节。
   仍用 `Command` 的程序（上文 rg、fd，下文 `wl-paste`）在 `sc1` 上仍导入 `SYS_fork`、过 Asyncify；在 `h5box-toolchain-rust:sc3`（带 `rust-std-wali-spawn.patch` 与新的 `wali-musl-posix-spawn-fork.patch`）上重编后不再导入 `SYS_fork`、只加信号检查（`wl-copy` 直接调 `libc::fork`，仍过 Asyncify）：

   | 产物 | 改前预处理后（w10/g14） | gzip | 改后预处理后（sc3） | gzip | 预处理耗时（sc3） |
   | --- | ---: | ---: | ---: | ---: | ---: |
   | `rg.wasm` | 5,492,242 | 1,712,853 | 3,914,302 | 1,254,558 | 1.18 秒 |
   | `fd.wasm` | 4,137,395 | 1,312,701 | 2,888,755 | 972,719 | 0.84 秒 |
   | `wl-paste.wasm` | 1,679,383 | 559,469 | 1,129,579 | 380,812 | 0.43 秒 |
4. **坑**：
   - wali-musl 没有 `gettid()`（链得上，调用是陷阱：弱的未定义符号）；`cargo fetch --target` 在改条件之前取不全（见 1）。
   - **wgpu-hal GLES 无上限等待被截断为 2.147 秒（共用坑）**：wgpu-hal 30 在 `src/gles/device.rs:1742-1764` 将 `timeout: None` 转为 `u32::MAX`，再在 `src/gles/fence.rs:159-163` 截断为 `i32::MAX` 纳秒（约 2.147 秒）。WALI 上 `cfg!(any(webgl, Emscripten))` 为假，因此所有经 GLES/WebGL 2 路径的无上限 `device.poll(PollType::Wait { timeout: None })`（含不经应用封装层的直接调用，如导出、读回、批处理等）都会在单次提交/读回超过 2.147 秒（例如并发无头 Firefox + llvmpipe 负载下）时触发 `PollError::Timeout` 及随后的 `MapRangeError("Buffer is not mapped")`（在 PhotoCraft 中，该异常仅使本次 Camera Raw 对话框实例退回 CPU——`gpu_canvas.rs:299` 每次打开对话框新建 `CameraRawGpu`，并非全局永久退回）。
     统一修法为 vendor 补丁 `tools/toolchain/rust/patches/wgpu-hal-30-wali-fence-wait.patch`（`--fuzz=0` 0 偏移，严格限定 `#[cfg(all(target_arch = "wasm32", target_os = "linux"))]`）：`Device::wait` 遇到 `timeout: None` 时经 `Fence::resolve_wait` 取出 `Arc<glow::Fence>` 克隆，循环每片（`i32::MAX` 纳秒，约 2.147 秒）在独立作用域内拿 `self.shared.context.lock()` 调 `gl.client_wait_sync`、出作用域即放锁并 `yield_now()`，直至 `ALREADY_SIGNALED`/`CONDITION_SATISFIED` 或 `WAIT_FAILED`/出错（每片之间放开上下文锁，所以别的线程不会因为 `egl.rs` 的 6 秒锁超时而 panic；WebGL 上下文丢失时 `src/gpu/gles.ts:589-592` 立即返回 `GL_WAIT_FAILED`，循环立即退出并照上游返回 `Ok(false)`；GPU Worker 整体消失的情形与是否有此补丁无关）；超过第一片（约 2.15 秒）与跨片完成时均记 `log::warn!` 带时长与片数（默认 `RUST_LOG` 如 `warn,photocraft*=info` 下直接可见）；非 WALI 平台与显式 `timeout: Some(..)` 均保持原样。受争用的 2 分片 Firefox 负载（`--cpuset-cpus 8-9`，10 轮 = 20 次 `page`）下，修前 `page` 0/20 通过、20/20 退回 CPU；本轮逐片加解锁重编后 20/20 通过、0/20 退回 CPU，到 GPU 最长 11.0 秒（5.68–11.02 秒，中位 10.17 秒），单次栅栏等待 3.48–4.43 秒（2–3 片，20/20 次落盘两条 `WARN`）；独立 4 线程负载（`--cpuset-cpus 8-11`）下两边均 20/20 通过（复现脚本 `prototypes/craft-gpu/photocraft/compare-firefox-fence.mjs`）；另以独立 `wgpu-hal-30.0.2`（与 `30.0.1` 的 `device.rs`/`egl.rs` 锁与等待代码一致）WALI 探针在 Firefox WebGL 2（单逻辑线程、`Device::wait` 6–7 秒）下让后台线程在等待开始 500 ms 后并发执行 `create_buffer`/`create_texture`/`create_render_pipeline` 对照实测，旧单锁补丁在 6 秒锁超时触发 `Could not lock adapter context` panic（`SIGABRT`），逐片加解锁补丁 2/2 正常通过（退出码 0，等待 7.06 秒 / 4 片与 6.05 秒 / 3 片期间后台 GL 调用全部完成，后台实等 6.54 秒与 5.53 秒，首轮确切跨过 6 秒锁超时边界）；真实 PhotoCraft 在单核负载下对 10 MP 样图显影另实测单次等待跨 5 片 / 9.78 秒并落盘两条 `WARN`（因 `gpu-compositor-build` 已在 10 MP 解码前结束，该场景未触发锁争用）。PhotoCraft（`wgpu-hal-30.0.1`）已在 `craft/photocraft.env` 登记；三维建模（SolidCraft，`wgpu-hal 30.0.2`）与 CAD（CADCraft）在 Firefox 走 GLES 时也会遇到同一路径，下次重编时先核线程并按各自锁文件版本在 `CRAFT_VENDOR_PATCHES` 登记即可（本轮不动它们）。

## eframe 与 winit 0.30

eframe 0.37.0、egui-winit 0.37.0 与 egui-wgpu 0.37.0 仍依赖 winit 0.30.13。winit 0.31.0-beta.4
已经用上 rustix 1.x，egui 的已发布版本和上游主分支仍走 0.30。开工时核对了
[crates.io 的 eframe 索引](https://index.crates.io/ef/ra/eframe)与[上游清单](https://github.com/emilk/egui/blob/0.37.0/Cargo.toml)。

| 原型 | 工作站上的结果 | 取舍 |
| --- | --- | --- |
| rustix 0.38.44 与 linux-raw-sys 0.4.15 | 用 WALI 布局补齐 libc 后端所需的原始类型，在 g14 上编出最小程序 | 保留 winit、calloop 与 SCTK 的原版依赖，也能支持其他 rustix 0.38 程序，采用这条 |
| winit 0.30 换成 rustix 1.1.6 | calloop 0.14.5、calloop-wayland-source 0.4.1、SCTK 0.20.0 加一处 poll 参数适配，原生与 WALI 的编译检查都通过。SCTK 0.21.1 有 12 个 API 错误 | 可作为后备，需要长期维护 winit 的依赖与调用补丁 |
| 直接用 winit 0.31 接 egui | egui-wgpu 0.37.0 补平台条件后，GLES 标签原型通过 WALI 编译检查 | 应用要自己处理事件循环、输入与绘制，现有的 eframe 程序需改写 |

在仓库根目录先用 `npm run build` 生成浏览器模块，再用 sc1 构建。`build-egui.sh` 与三角形示例使用同一个 Wayland、GLES 与
libwebgpu 前缀，每种渲染器编出一个程序：

| 程序 | 特性 | 渲染 | 静态链的 C 库 |
| --- | --- | --- | --- |
| `egui-glow-demo` | `glow` | glutin、EGL、OpenGL ES | libEGL、libGLESv2、libwayland-client、-egl、libxkbcommon |
| `egui-wgpu-demo` | `wgpu` | wgpu 的 GLES 后端 | 同上 |
| `egui-webgpu-demo` | `webgpu` | wgpu 经 h5box-wgpu 到浏览器的 WebGPU；没有 wgpu-core、wgpu-hal、naga | libwebgpu、libwayland-client、libxkbcommon |
| `egui-webgpu-gl-demo` | `webgpu wgpu` | 先 WebGPU，没有 adapter 时 eframe 自己建 GLES 后端 | libwebgpu 加 GLES 那几个 |

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc1 tools/toolchain/run.sh sh -ec '
  tools/toolchain/build-wayland.sh out/wayland
  tools/toolchain/build-gles.sh out/gles
  tools/toolchain/build-webgpu.sh out/webgpu
  tools/toolchain/rust/build-egui.sh out/egui
'
for app in egui-glow-demo egui-wgpu-demo egui-webgpu-demo egui-webgpu-gl-demo; do
  node tools/prepare-wasm.mjs "out/egui/$app.wasm" "demo/apps/$app.wasm" -O
done
node tools/toolchain/desktop.mjs demo/apps
node tools/mkrootfs.mjs demo/rootfs.h5img --apps demo/apps \
  --programs busybox,egui-glow-demo,egui-wgpu-demo,egui-webgpu-demo,egui-webgpu-gl-demo,fonts-noto-sans-sc
```

这四个示例和字体层只在点名时进镜像。用 `npm run serve -- --root .` 从仓库根目录提供文件，同源页面可以这样启动示例。

```html
<div id="screen" style="width: 800px; height: 600px"></div>
<script type="module">
  import { boot } from '/dist/h5box.js';
  const box = await boot({ rootfs: '/demo/rootfs.h5img' });
  await box.display.enable();
  await box.display.attach(document.querySelector('#screen'));
  box.run('/usr/bin/egui-glow-demo');
</script>
```

换成其他三个名字运行别的渲染器。`--frames N` 取第 N 帧的两个像素，输出后退出。`--continuous` 用来测连续重画。
走 WebGPU 的两版在 stderr 说走了哪条路，措辞同 `h5box_wgpu::pick`：`h5box-wgpu: backend webgpu`，或
`h5box-wgpu: backend gl (webgpu: 原因)`。只走 WebGPU 的那版没有 adapter 时在建窗口之前打出
`egui-webgpu-demo: display or renderer unavailable (webgpu: 原因)`、退出码 3。
`crates.txt` 是四种构建的清单，`crates-<渲染器>.txt` 分列；`build-egui.sh` 查 `crates-webgpu.txt` 里没有 wgpu-core、wgpu-hal、naga。
四个产物都要过预处理；在 sc1 上编，它们不导入 `wali.SYS_fork`，只加信号检查，不过 Asyncify（数字见 [webgpu.md](webgpu.md)“egui”的表）。

依赖以 `egui-demo/Cargo.lock` 为准。`patch-wasm-linux.sh` 带显式 crate 列表，把 WALI 放进原生平台分支。
winit 0.30 保留 rustix 的 `thread`，去掉 X11 用的 `system`。剪贴板用 smithay-clipboard，将文本经 Wayland 传给显示端。
KDE 窗口模糊在 WALI 构建里关闭。glow 经 glutin 使用 EGL。wgpu 用 `wgpu_no_default_features`，`wgpu` 特性只开 GL 后端。
GL 的三版经 GPU Worker 的 WebGL 2。`static-dl.sh` 复用三角形示例的链接与符号表处理，每版按自己的链接行调 `static_dl_link`。

`webgpu` 特性起动时用 `h5box_wgpu::pick`（不给表面、不开它的 `gles`）取 WebGPU 的 adapter，以 WebGL 2 的下限加 adapter 的纹理尺寸建
device，经 `WgpuSetup::Existing` 交给 eframe；窗口的表面由 eframe 在这个 instance 上建。另开 `wgpu` 时退回的是 eframe 自己的
`WgpuSetup::CreateNew`（只开 GL 后端），EGL 的 adapter 按窗口取，所以不先取。只走 WebGPU 的那版用自己的工程副本
（`egui-build/webgpu/`），wgpu 以 `patch-wasm-linux.sh --webgpu-only` 打补丁；egui-wgpu 在这一版里另打
`patches/egui-wgpu-0.37-webgpu-only.patch`：它的 adapter 日志行按 wgpu-hal 的表写厂商名，这一版没有 wgpu-hal，只写厂商号（同网页版）。
新加的两个名字放在 `main.rs` 的末尾，前面的行号与 glow、wgpu 两版编时相同（panic 信息里的位置在程序里）：两版逐字节不变。

移植其他 eframe 程序时，按示例的 `Cargo.toml` 选 Wayland、剪贴板和一个渲染器。
用自己的 `Cargo.lock` 跑配方中的两个补丁脚本，使用它们生成的 Cargo 配置与同一组静态链接选项。
渲染特性、平台依赖、字体与预处理可参照 `build-egui.sh` 和 `egui-demo/`。

`system_fonts` 试验把 fontique 需要的 fontconfig、FreeType 和 Expat 静态链进去，每个程序的链接产物约多 1.88 MB。
试验版的静态符号表少了 `FcFreeTypeQuery` 和 `FcPatternGetFTFace`，fontique 因此没载入系统字体。
交付版用 `FontDefinitions` 读取 `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf`
并加入回退列表，字体仍由镜像点名安装。中文输入经 winit 的 Wayland text-input-v3，使用盒里已有的输入法通道。

## Wayland 剪贴板命令

`build-wl-clipboard.sh` 从钉定的上游归档构建 `wl-clipboard-rs-tools` 0.9.4 的 `wl-copy` 与 `wl-paste`。
两个命令走纯 Rust 的 Wayland 后端，与 WordCraft 的剪贴板库同版。按 `rust/wl-clipboard/Cargo.lock` 取 crate。
锁文件将 rustix、libc 更新到 1.1.6、0.2.191，和 egui 示例相同。`wl-copy` 直接调用 `libc::fork`（后台常驻提供选区），仍过 Asyncify；`wl-paste` 仅经 `std::process::Command`（`--watch`）起子进程，在 `h5box-toolchain-rust:sc3` 上不再导入 `wali.SYS_fork`，预处理只加信号检查（1,679,383 → 1,129,579 字节，gzip -9 559,469 → 380,812 字节，预处理约 0.43 秒）。

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc3 tools/toolchain/run.sh \
  tools/toolchain/rust/build-wl-clipboard.sh out/wl-clipboard
for app in wl-copy wl-paste; do
  node tools/prepare-wasm.mjs "out/wl-clipboard/$app.wasm" "demo/apps/$app.wasm" -O
done
```

这份配方单独给 libc 打 `libc-0.2-wali-cmsg.patch`。Rust libc 按指针宽度判断 musl 的 `msghdr`、`cmsghdr` 填充，
但 WALI 的指针 32 位、C `long` 64 位。补丁补上控制消息的填充和 8 字节对齐。
原版能设置选区，直到收取选区需要经 `SCM_RIGHTS` 传管道时才失败。补丁不改共享的构建配方。

由镜像通过 `--programs wl-copy,wl-paste` 点名安装。用前启用显示。复制 HTML、PNG 时用
`--type text/html`、`--type image/png` 指定类型。程序包未带 MIME 识别数据库，自动识别仅区分普通文本与二进制。
用法和权限见 [剪贴板](display.md#剪贴板)，程序包见 [第三方程序清单](third-party-programs.md#v060-相对-v050-的改动)。

## ArtCraft 应用

`tools/toolchain/rust/build-craft.sh` 接收应用配方和输出目录。`craft/wordcraft.env` 钉住 WordCraft 0.18.1
的提交 `77a530b1796b7d19cfac3242502bf294751606b9`，经 `wordcraft-one-program.patch` 将命令行入口、常驻每进程 Unix 域套接字控制通道与 `ctl` 子命令合入单个 `wordcraft.wasm`（不再单出 `wordcraft-cli.wasm`，镜像内以符号链接 `/usr/bin/wordcraft-cli -> wordcraft` 提供，详见 [craft-onebin.md](craft-onebin.md)）。craft-libs、egui 与 winit 分叉
由应用的 `Cargo.lock` 钉住。应用和资源用 `git archive` 展开，保留 LF。同系列的表格程序 GridCraft 见下文
[GridCraft](#gridcraft)（配方 `tools/toolchain/rust/craft/gridcraft.env`，探索报告见 [gridcraft-explore.md](gridcraft-explore.md)）。

用 sc1 的容器，先以同一 `WAYLAND_SRC` 运行 `build-wayland.sh` 和 `build-gles.sh`。容器另需宿主
`gcc` 和 `g++`。构建界面字体的 HarfBuzz 在宿主运行，由 `HOST_CC`、`HOST_CXX` 选编译器
（默认 `/usr/bin/gcc`、`/usr/bin/g++`），目标的 C/C++ 仍用 WALI 工具链。

```sh
# 在具备 Wayland/GLES 静态前缀和宿主编译器的 sc1 容器内
tools/toolchain/rust/build-craft.sh tools/toolchain/rust/craft/wordcraft.env out/wordcraft
# 在盒外预处理链接产物（不加 -O）
mkdir -p out/wordcraft/prepared
node tools/prepare-wasm.mjs out/wordcraft/wordcraft.wasm out/wordcraft/prepared/wordcraft.wasm
```

默认先按锁文件取齐各平台源包，再以 `cargo vendor` 统一放置 Git 和 registry 依赖。Cargo 在副本中
展开了 workspace 继承的清单字段，WALI 补丁可按同一格式处理。被改的源包保留版本和许可，清空
`.cargo-checksum.json` 的 `files`。构建离线并带 `--locked`。要拆开探路，可用
`CRAFT_ACTION=prepare` 只备源码和清单，再用 `CRAFT_REUSE_SOURCES=1 CRAFT_ACTION=check` 检查；
改配方或补丁后重新备源码，切换工具链或静态库前缀时另设 `CRAFT_SRC`。输出的 `crates.txt` 是
选定目标的普通依赖清单，审许可时还要从 Cargo 的 unit graph 区分目标库、宿主库、宏和构建脚本。

平台脚本只处理配方选定的 crate，把网页用的 wasm 条件加上 Linux 例外。涉及架构指令和 SIMD 的
文件留给单独的补丁。winit 0.30 走 Wayland 和 rustix 0.38，rustix 1.1 也启用 WALI epoll 布局。
cap-primitives 沿用上游在没有 `openat2` 时的逐级查找。libc 的控制消息沿用剪贴板命令的补丁。
ring 走 wasm32 的 C 实现，下载字体的代码可编入。WordCraft 用 eframe 的 Glow 渲染器，保留
egui 自己的 AccessKit 树。构建去掉平台读屏器、自动更新和 X11 窗口。打开与保存框走桌面的选择框
（见下“选择框经 portal”），文档剪贴板经 `ext_data_control_v1`。

FreeType、Expat 和 fontconfig 与 foot 共用 `build-font-libs.sh` 的配方。静态表也提供
`FcFreeTypeQuery`、`FcPatternGetFTFace`。翻译只取 `craft-i18n.rev` 对应的 `locales/zh-hans`，
经 `CRAFT_I18N_PATCHES` 打上 `wordcraft-i18n-brand.patch` 与 `wordcraft-i18n-start-screen.patch`（补上首页“最近”为空时的
提示 `Files you open show here.`），不取字典或断字表。配方从 craft-fonts 取
Noto Sans CJK SC，按翻译裁出界面用字，文档字体仍由 fontconfig 查找。工作区末尾另打不分平台的
`wordcraft-brand.patch`，把界面可见名称与窗口标题改为简中“文档”/其余语言 `Documents`、去掉标题栏/侧栏/功能区/按键提示/偏好设置里的所有
Discord 入口及“关于”里的官网与源码外链（示例文档的社区链接、`wordcraft-cli` 的 MCP 说明里的社区一句也去掉，`websiteUrl` 改为上游源码地址），并重写“关于”首屏（保留上游版本与版权行、说明基于开源项目 WordCraft）加程序内“许可”页（纯文本上游源码地址与
`NOTICE`/`LICENSE-MIT`/`LICENSE-APACHE` 原文）。窗口内嵌的 256 px 与 128 px PNG 图标在构建前由
`CRAFT_STAGE_FILES` 覆盖为本项目的 `tools/toolchain/desktop/wordcraft-256.png`，桌面条目（`Name=Documents`、`Name[zh_CN]=文档`）与
`wordcraft.svg` 均来自 `tools/toolchain/desktop/`（Apache-2.0）。两个程序用 `opt-level=z`、fat LTO 和一个 codegen unit 链接，
在 sc1 上编，预处理只加信号检查，不过 Asyncify。按 [镜像用法](images.md#放自己的文件) 选装，程序包见 [第三方清单](third-party-programs.md)。

启用显示后，可用 `box.display.launch('wordcraft.desktop', { files: ['/tmp/example.docx'] })` 从桌面条目打开文档。
条目不设选择框的环境变量（11-30 起；`apps-sc1j-chooser.tgz` 之前的条目设 `WORDCRAFT_FILE_DIALOG=builtin`）：打开与保存问桌面的选择框，
没有页面或页面没有桌面时退回程序自己画的框；设 `WORDCRAFT_FILE_DIALOG=builtin` 仍可只用自己的（测试里用）。用 `LANG=zh_CN.UTF-8` 选择简体中文。
CLI 转换示例：`wordcraft-cli convert input.txt output.docx`，用 `wordcraft-cli text output.docx` 读回文本。

在 g14（rustc 1.102.0-nightly `5df8c02af`）上的测量以字节为单位，下表的 gzip 用 `gzip -n -9`。

| 产物 | 上游 release 链接体积 | 体积优化后链接体积 | 预处理后 | gzip -9 | 预处理耗时 / 峰值 RSS |
| --- | ---: | ---: | ---: | ---: | --- |
| wordcraft | 189,080,498 | 78,243,454 | 94,875,001 | 32,312,859 | 12 分 02 秒 / 2.59 GiB |
| wordcraft-cli | 60,296,802 | 33,890,842 | 42,074,100 | 13,839,770 | 6 分 10 秒 / 1.29 GiB |

桌面版链接产物的代码、函数名和数据段分别为 45.54、17.99 和 14.50 MB。CLI 分别为 20.40、5.76 和
7.66 MB。按函数符号粗分，两个程序各约有 0.47 MB 的 fontconfig、FreeType 和 Expat 代码，桌面版的
Glow 与 glutin 约 0.05 MB，zbus 与 zvariant 约 0.001 MB。内联代码归入调用方。构建图里没有 wgpu。
桌面版内嵌的五份 egui 字体共 1,417,504 字节，另有下表的简中子集。CLI 没有嵌入这六份字面。
上表是 g14 的构建，两份预处理产物都因 `wali.SYS_fork` 过了 Asyncify，函数名段被去掉，代码段变成 80.16 与 34.35 MB。
11-27 在 sc1 上重编（四处起子进程的地方关掉，见 [第三方清单](third-party-programs.md)），两个程序不再导入 fork：

| 产物 | 链接体积 | 预处理后 | gzip -9 | 预处理耗时 / 峰值 RSS |
| --- | ---: | ---: | ---: | --- |
| wordcraft | 78,167,250 | 58,726,667 | 23,259,821 | 18.6 秒 / 1.15 GiB |
| wordcraft-cli | 33,890,789 | 27,706,595 | 10,422,170 | 11.4 秒 / 0.63 GiB |

预处理后的代码段是 44.02 与 19.98 MB。改前的 g14 构建同机重编，预处理与已发布的逐字节相同，用时 12 分 39 秒与 5 分 47 秒。
打开 20 页文档的第一帧（`prototypes/wordcraft-size/first-frame.mjs`，工作站空闲，各两遍）：Chromium 153 2,869–2,908 → 1,798–1,911 ms，
Firefox 155 2,284–2,322 → 1,567–1,677 ms。带 WebGPU 开关的 Chromium 153 里第一次交换缓冲 2,498–2,521 → 1,592–1,610 ms；之后点进正文、
隔 300 ms 打 10 个字的 4 秒里，帧间隔 100.7–101.2 → 83.9–89.5 ms，进程 CPU 59–67 → 37.7–39.6 ms/帧，GPU Worker 1.7–1.8 → 2.1 ms/帧，
每帧约 1,355 条命令。
官方网页版 v0.18.1 实测为 60.99 MB，gzip 后为 22.43 MB。分段、crate 与实验构建见
[WordCraft 体积测量](wordcraft-size.md)。

按 Rust 符号的定义路径，桌面链接版的 `craft_ui_contract` 为 11.07 MB，
`wordcraft_ui_egui` 为 2.30 MB，`wordcraft_engine` 加 `wordcraft_doc` 为 3.21 MB，
`core` 加 `alloc` 为 6.18 MB。类型的单态化与跨库内联会影响归属。
桌面的数据段含 6.87 MB 字体，另有 ICC、ICU、图标、词典和常量。

| 字体来源 | 字体数据 | gzip -9 或字体层 |
| --- | ---: | ---: |
| g14 按简中翻译裁过的内嵌界面字体 | 638,944 | 536,432 |
| 现有 Noto Sans SC 字体层 | 8,331,336 | 7,209,006 |
| Carlito、Caladea、Liberation 的 20 个字面 | 7,426,636 | 3,714,631（办公字体层） |

g14 的简中界面子集覆盖翻译中的全部 1,019 个 CJK 字符，轮廓与原字面相同。全量 Noto Sans SC 同样覆盖，
上游裁日文字体的来源字面少 274 字。度量兼容的文档字体若内嵌，7,426,636 字节是字体本身的量，
还没有用重链接测量程序的实际增量。交付时将它们放在按需的 [文档字体层](images.md#放自己的文件)。

去掉简中子集后重链并预处理，桌面版为 94,236,698 字节，gzip 后为 31,774,868 字节，少 539,551 字节。
CLI 的链接产物逐字节相同。两版都用现有的 Noto Sans SC 层打开同一页文档，每种浏览器交替各跑两次。

| 浏览器 | 内嵌简中子集的首帧（ms） | 只走 fontconfig 的首帧（ms） |
| --- | ---: | ---: |
| Chromium 153 | 2,409–2,529 | 2,559–2,604 |
| Firefox 155 | 1,946–2,463 | 2,058–2,105 |

只走 fontconfig 时，正文的简中能画出，首帧的菜单和按钮仍是方框。保留内嵌子集，界面首帧可读。

用现有字体层做临时镜像，Node 上的 CLI 把中英文 TXT 转成 DOCX 并用 `text` 读回。桌面版在
Chromium 153 和 Firefox 155 的页面与 frame 中打开该文档，截图有内容，标题为 `roundtrip - WordCraft`，
关闭后退出 0。Node 与 Linux WebKit 26.6 报没有 GPU，退出 1。设 `LANG=zh_CN.UTF-8` 后菜单和
状态栏为简体中文。上游缺字库提示和选择框的少数字段仍有英文。文档要用镜像里未装的 Aptos 时会显示缺字体提示。

交付回归在 Chromium 与 Firefox 的页面和 frame 验证中文编辑、保存、读取剪贴板的 HTML 与纯文本，以及把嵌入方给的
HTML 粘入后保存，CLI 转回 HTML 核对粗体。Chromium 页面另验 WordCraft 和 egui 双向传文字。两种浏览器的页面都另用一份
要 Aptos 的文档（盒里没有，会弹缺字体提示），验证关掉提示后的键入和内置选择框另存、关闭、重开。看到文档标题后直接用浏览器键入，不再点正文，保存后用 CLI 核对文字。

旧探针在确认文件名后立刻发 `End` 和 `!`。`display.input()` 返回时选择框可能还没处理完 `Enter`，截图中查找的文件名
已变成 `.docx!`。按退格再确认就能打开。用已有字体重开时，原窗口保有 Wayland 键盘，第一笔输入可保存。

文档用到未安装的 Aptos 时会显示缺字体提示，以前关掉提示后不能键入，Chromium 和 Firefox 都会。原因：合成器照旧把键送给原窗口，
但 WordCraft 的正文失了焦。对话框已经从栈上移除，craft-libs 却还在关闭的这一帧把它登记为模态层，下一帧 egui 便清掉正文刚拿回的
焦点（点一下正文能恢复）。改法：构建配方里 craft-ui-contract 的第二条补丁 `craft-ui-contract-dialog-focus.patch`，在关闭帧把该
对话框的层标为退出，保留这一帧的绘制顺序，并结束它对输入的占用。宿主的无窗口对照确认关闭子框后父框仍占用输入，关掉最后一个框后
编辑框能接收文字。

带补丁在 sc1 上重编后（`w10/apps-sc1f.tgz`，见 [third-party-programs.md](third-party-programs.md)），两家浏览器的
`99-display-wordcraft.mjs` 都默认测这一步：打开要 Aptos 的文档，关掉提示，经内置选择框另存、重开后再关一次，然后不点正文直接
键入，并用 CLI 核对保存的 DOCX。旧的 `apps-sc1.tgz` 在等待文档变为已编辑时失败，新包通过。

| 浏览器 | 打开一页文档至观察到有效画面（页面 / frame，ms） | 空闲线性内存 | 线程 |
| --- | --- | ---: | ---: |
| Chromium 153 | 2,619–2,905 / 2,499–2,595 | 72 MiB | 10 |
| Firefox 155 | 2,009–2,418 / 1,967–2,076 | 73 MiB | 10 |

开始时间取 `box.exec` 前，画面以约 70 ms 间隔检查。有效画面后等 1 秒，再取 4 秒的进程 CPU。
浏览器各测两次，`box.usage()` 的用户态和内核态计量增量均为 0。页面模式的 GPU Worker 也没有交换缓冲。

20 页的探针文档用 DejaVu Sans Mono，每页一段，中间有显式分页。两个浏览器都在页面模式打开，
键入一个 `x` 后按 Ctrl+S，由 CLI 读回修改后仍有首尾两页的内容。键入到观察到交换缓冲以约 5 ms 间隔检查。

| 浏览器 | 20 页文档到可见画面（ms） | 键入到换帧（ms） | 期间进程 CPU（ms） | 首帧后空闲 4 秒进程 CPU（ms） | 线性内存 / 线程 |
| --- | ---: | ---: | ---: | ---: | --- |
| Chromium 153 | 2,666 | 124 | 123 | 616（22 次换帧） | 85 MiB / 10 |
| Firefox 155 | 2,012 | 99 | 102 | 774（30 次换帧） | 78 MiB / 10 |

20 页这组每种浏览器各跑一次，用的是光标修复前的程序。光标每 530 ms 改变亮灭，
淡入淡出时每 16 ms 请求一次重画。选中文字时没有淡入淡出，计时仍唤醒界面。
`wordcraft-idle.patch` 在 WALI 保持聚焦光标常亮，键入时的移动动画和 IME 上报照旧。

用交付的 Wasm 重测 20 页文档。打开后、点击光标后、整篇选中、键入后，各静置 4 秒。
表里的首帧与键入耗时取观察到的第一次换帧。换帧计数和截图采样会影响键入数字。

| 浏览器 | 启动到首次换帧 | 键入到换帧 | 各段空闲 CPU / 换帧 | 线性内存 / 线程 |
| --- | ---: | ---: | ---: | ---: |
| Chromium 153 | 2,364 ms | 158 ms | 0 ms / 0 | 81 MiB / 10–11 |
| Firefox 155 | 2,007 ms | 113 ms | 0 ms / 0 | 78 MiB / 10–11 |

键入后两个浏览器都观察到 4 次换帧。复制能读到首末页，保存后 CLI 能读回修改。

在固定 g14、相同容器路径与同一套静态库的条件下，将共用脚本换回 `f05b004`，重编后四个
`wgpu-rs-*` 和两个 egui 示例的链接产物逐字节相同。用 w10 同样对照的 `rustix-check` 也相同。
`rg`、`fd`、GLES 三角形与两个 egui 示例预处理后和 `apps-wgrs.tgz` 内逐字节一致。该包内
另三个 WebGPU 程序与两次对照重编有少量代码和数据段差异。两套脚本在相同条件下输出相同，差异的
具体构建输入待查。共用字体库前后的 `foot.wasm`、`fc-cache.wasm` 也相同。

移植其他 ArtCraft 应用时，按各自的锁文件复核 Git 分叉、目标依赖和许可。用 eframe 自带的绘制路径
可选 Glow；有 wgpu 绘制回调的应用需单独核对其后端要求。翻译、字体、桌面服务和文件对话框由各应用
的配方与补丁选择。

ArtCraft 家在 storytold 名下公开的别的应用：PhotoCraft、LightCraft、FilmCraft、DesignCraft、VectorCraft、PdfCraft、
EffectCraft、DeckCraft（仓库 slidecraft）、GridCraft（仓库 sheetcraft，已重定向至 gridcraft）、CADCraft、TextureCraft 与 ArtCraft Launcher。
除 Craft Anything 还在 eframe 0.36 外都是 eframe 0.37，用 storytold/winit 的同一个提交 `a517b384`；egui 分叉和 craft-libs
各钉各的提交。EffectCraft、LightCraft、TextureCraft 直接用 wgpu，CADCraft 用 egui-wgpu，要走 h5box-wgpu（[webgpu.md](webgpu.md)）。

### GridCraft

`craft/gridcraft.env` 钉住 GridCraft 0.19.1 的提交 `296a4bf9a64a738c255877b546548a8594264092`，经 `gridcraft-one-program.patch` 将命令行入口、常驻每进程 Unix 域套接字控制通道与 `ctl` 子命令合入单个 `gridcraft.wasm`（不再单出 `gridcraft-cli.wasm`，镜像内以符号链接 `/usr/bin/gridcraft-cli -> gridcraft` 提供，详见 [craft-onebin.md](craft-onebin.md)），以 `opt-level=z`、`lto=fat`、`codegen-units=1` 控体积。应用自身的 `Cargo.lock` 钉住
`storytold/craft-libs@8fa4db64`、`storytold/egui@b9770908` 与 `storytold/winit@a517b384`。工作站实编命令与 WordCraft 同形：

```sh
tools/toolchain/rust/build-craft.sh tools/toolchain/rust/craft/gridcraft.env out/gridcraft
mkdir -p out/gridcraft/prepared
node tools/prepare-wasm.mjs out/gridcraft/gridcraft.wasm out/gridcraft/prepared/gridcraft.wasm
```

为不破坏 `wordcraft.env` 的前提下支持 GridCraft，`build-craft.sh` 做了几处泛化：

1. **`CRAFT_PREFETCH_PATCHES`**：在 `cargo fetch --locked` 与 `cargo vendor` 之前对工作区应用补丁（`wordcraft.env` 默认为空）。
2. **可选 `craft-i18n.rev` 与 `CRAFT_I18N_PATCHES`**：源码里没有 `craft-i18n.rev` 时不拉外部翻译仓库，并 `unset CRAFT_I18N_DIR CRAFT_I18N_REQUIRED`，来源清单也省略这一行；有外部翻译时可在展开后对其打 `CRAFT_I18N_PATCHES`。
3. **`CRAFT_FONTCONFIG`（默认 1）**：为 0 时跳过 `build-font-libs.sh`，`static_dl` / `static_dl_link` 只保留 EGL、GLESv2、Wayland 与 xkbcommon（不链 fontconfig/FreeType/Expat），并按 `libEGL.a` 是否存在及是否残留 `libfontconfig.a` 判定静态前缀是否重建。
4. **`CRAFT_STAGE_FILES`**：在工作区补丁后把仓库里的自绘窗口图标 PNG（`wordcraft-256.png`、`gridcraft-256.png`）覆盖到上游嵌入路径（256 px 与 128 px），确保产物不含上游图标字节；发版时 `tools/release/check.sh` 用同目录的 `check-upstream-icons.py` 对两个 wasm 核对。两张 PNG 由同名 SVG 渲染：`cargo install resvg --version 0.45.1 --locked` 后 `resvg -w 256 -h 256 tools/toolchain/desktop/<名>.svg tools/toolchain/desktop/<名>-256.png`，同一版本重渲逐字节相同。
5. **`CRAFT_WEBGPU`（默认 0）**：为 1 时程序走 WebGPU、拿不到适配器退 WebGL 2：把 `h5box-wgpu/` 放进构建目录（取依赖前补丁把它接进工作区），`wgpu`、`wgpu-core`、`wgpu-hal`、`wgpu-types` 进平台条件改写的列表，链 `libwebgpu.a`（没有就提示先跑 `build-webgpu.sh`，私有根里缺它时重铺）。`h5box-wgpu` 对 wgpu 只写 `30`，具体版本跟各程序自己的锁文件。
6. **`CRAFT_STAGE_FILES` 可以是目录**（整个目录覆盖过去，三维建模用它换掉全部界面图标），**`CRAFT_REMOVE_FILES`** 在暂存之后删掉工作区里的文件或目录（上游的品牌素材、商标图标）。
7. **`rustix-1.1-wali-syscall.patch` 认 vendor 里所有 `rustix-1.1.*`**（PhotoCraft 锁的是 1.1.5）。只有某个程序用到的 crate （如 PhotoCraft 的 `sysinfo`）由它的配方 `CRAFT_CFG_CRATES+=(…)` 加，不进共用列表。

补丁清单（标“不分平台”的对所有平台生效，其余只对 `all(target_arch = "wasm32", target_os = "linux")` 生效；除接入 `craft-dialogs` 的取依赖前补丁外不动锁文件）：

- **`gridcraft-craft-dialogs-dep.patch`**（取依赖前）：从已钉住的 `craft-libs@8fa4db64` 接入 `craft-dialogs[ui]`，锁文件仅新增 `craft-browse` 与 `craft-dialogs` 两个同仓库 crate（均为 `MIT OR Apache-2.0`，0 个新增 crates.io 依赖）。
- **`gridcraft-renderer.patch`**：WALI 上 `eframe` 改为 `glow` + `wayland`（去 `wgpu`、`accesskit`、`x11`），`winit` 去 `x11` 与 `wayland-csd-adwaita-notitle`（一并剥离 `sctk-adwaita`）；补 Glow 版 `on_exit`。
- **`gridcraft-sandbox-wali.patch`**：WALI 上从 `crates/sandbox` 剥离 `landlock`、`seccompiler`、`libc`、`nix`，将沙箱实现切至 `unsupported` 分支并停用 `launch`/`probe`/`sandbox-check` 子进程。
- **`gridcraft-desktop-services.patch`**：WALI 上从 `apps/gridcraft` 与 `crates/ui-egui` 剥离 `craft-print`、`craft-update`、`rfd`、`zbus`（连带去掉 `ureq`/`rustls`/`ring`），关闭 `xdg-open`、打印子进程、`rfd::MessageDialog`、自更新与 4 秒 D-Bus 主题轮询线程；保留 `arboard`（`wayland-data-control`）剪贴板。
- **`gridcraft-fonts-h5box.patch`**：WALI 上跳过 `fontconfig_arabic()`（去 `fc-match` 子进程），在 `cjk_han_simplified()` 补 `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf`，在 `font_setup.rs::candidates()` 补 `/usr/share/fonts/office`（`carlito/`、`caladea/`、`liberation-*/`）。
- **`gridcraft-file-chooser.patch`**：新增 `crates/ui-egui/src/app/file_chooser.rs` 并把 `craft-dialogs` 的 `FileService` / `FilePanels` 接到打开、另存为、导出（CSV/HTML/PDF）、保存副本与插入图片；WALI 上始终启用（11-30 起请求先问系统的框，即桌面经 portal 给的；框开不出来才画内置的，`GRIDCRAFT_FILE_DIALOG=builtin` 时只画内置的；原生版同样可用这个变量选内置的），同时为模态框补齐快捷键与焦点保护。
- **`gridcraft-language.patch`**（独立补丁，不分平台）：默认跟随系统语言（`Language::system()`），不再在退出时把未手动选过的语言写入 `ui.json`；只有用户在“视图”功能区、“文件 › 选项”或 `app.language.set` 明确选过才持久化 `"language"`，并提供“系统 / System”选项切回跟随系统（旧家目录里已存过的 `ui.json` 不迁移）。
- **`gridcraft-brand.patch`**（不分平台）：可见名称与初始标题改为简中“表格”/其余 18 种语言 `Spreadsheets`（稳定版打开文件后的窗口标题仍仅显示文件名），去掉 macOS 菜单及翻译里的 Discord 与官网项，重写“关于”首屏（保留上游版本与版权行、说明基于开源项目 GridCraft）并新增程序内“许可”页（纯文本上游源码地址与 `NOTICE`/`LICENSE-MIT`/`LICENSE-APACHE` 原文）。
- **`gridcraft-box-frame.patch`**：WALI 上不论怎么起都用系统标题栏（等于一直设着 `GRIDCRAFT_SYSTEM_TITLEBAR=1`），由盒子画框，只有一套窗口按钮。12-06 前这个变量只写在桌面条目里，从命令行起的（例如 agent 起的）自己画标题行与按钮，与从图标起的并存。
- **`gridcraft-one-program.patch`**（不分平台）：将 `gridcraft-cli` 以库方式链入桌面二进制，在 `main()` 最开头按 `argv[0]` 与子命令分流；桌面模式常驻每进程 Unix 域套接字控制通道（`$XDG_RUNTIME_DIR/gridcraft/control-<pid>.sock`，目录 `0700`、套接字 `0600`），新增纯标准库 `ctl` 子命令并保留上游 `--control <port>`、`send` 与 `mcp`（WordCraft 对应补丁为 `wordcraft-one-program.patch`，细节与实测见 [craft-onebin.md](craft-onebin.md)）。
- **vendor 补丁**：无 GridCraft 专用 vendor 补丁；复用 [给新程序要做的补丁](#给新程序要做的补丁) 中的 9 份共用补丁（不含两份 WALI 门户补丁；`craft-ui-contract-dialog-focus.patch` 在 `src/runtime/overlay.rs` 偏移 +76）以及脚本内置基础补丁。

与 WordCraft 的主要差别：

- **无 C 字体栈、无内嵌简中字面**：GridCraft 用纯 Rust 的 `skrifa` 直接扫描 `/usr/share/fonts`，`CRAFT_FONTCONFIG=0`；盒内通过镜像 `WANTS` 点名携带 `fonts-noto-sans-sc.tar.gz` 与 `fonts-office.tar.gz`（`gridcraft-cli` 不需要字体层）。
- **内置翻译与语言切换**：19 种语言（含简体中文 `zh.rs`）已编进 `crates/ui-egui`，启动时读 `LANG` / `LC_ALL`；经 `gridcraft-language.patch` 后默认跟随系统语言而不写死 `ui.json`。注意不要设 `GRIDCRAFT_NO_PREFS=1`，该开关会跳过 `Language::system()` 导致退回英文。
- **无空闲重绘循环**：静止时不闪烁光标，不需要 `wordcraft-idle.patch`。
- **桌面条目与标题栏**：`tools/toolchain/desktop/gridcraft.desktop`（`Name=Spreadsheets`、`Name[zh_CN]=表格`）不设环境变量（11-30 起不再设 `GRIDCRAFT_FILE_DIALOG=builtin`，12-06 起不再设 `GRIDCRAFT_SYSTEM_TITLEBAR=1`，见 `gridcraft-box-frame.patch`）；桌面图标用本项目的 `tools/toolchain/desktop/gridcraft.svg`，内嵌窗口图标由 `CRAFT_STAGE_FILES` 换为 `tools/toolchain/desktop/gridcraft-256.png`（Apache-2.0）。

不连工作站的验证：`CRAFT_ACTION=prepare` 按真实顺序把全部补丁以 `--fuzz=0` 打上；用假的 `git`、`cargo` 等对照，`wordcraft.env`
展开的 55 条命令与 `prepare.log` 前后一致；钉住的 nightly 对 `wasm32-wali-linux-musl` 离线 `cargo check` 通过；打了补丁的原生
Linux 版在无头 sway 下验证了简体中文、内置选择框的打开与另存、导出 CSV 与 PDF、双向剪贴板和公式（截图
[gridcraft-native-chooser-zh.png](gridcraft-native-chooser-zh.png)、[gridcraft-native-sway-zh.png](gridcraft-native-sway-zh.png)）。

11-28 在工作站用 sc1（rustc `5df8c02af`）实编，8 个任务、8 个核：取源码、vendor 到两个程序链完共 7 分 10 秒，峰值 RSS 6.8 GiB；
cargo 编译 5 分 29 秒，其中桌面版最后的 fat LTO 链接约 2 分 18 秒、CLI 约 1 分钟（按产物与最后一个依赖库的时间差）。WALI 目标的
普通依赖 383 个，构建图里没有 wgpu、ring、rustls、fontconfig、FreeType。两个程序都不导入 `wali.SYS_fork`（与 WordCraft 一样导入
`SYS_execve`，不触发 Asyncify），`prepare-wasm.mjs` 只加信号检查。

| 产物 | 链接体积 | 预处理后 | gzip -9 | 预处理耗时 / 峰值 RSS | 导入 |
| --- | ---: | ---: | ---: | --- | ---: |
| gridcraft | 32,728,832 | 25,088,914 | 9,394,894 | 8.5 秒 / 0.62 GiB | 167 |
| gridcraft-cli | 12,991,054 | 10,121,063 | 3,666,871 | 3.9 秒 / 0.40 GiB | 150 |

比探索时按 WordCraft 估的（桌面 42–50 MB、CLI 18–25 MB）小一半：没有 C 字体库与内嵌字体，也没有 WordCraft 的排版、DOCX、
拼写与 craft-proof。打开一个三行的工作簿到观察到有效画面（`box.exec` 前计时，约 30 ms 查一次窗口截图），每种各两次：

| 浏览器 | 首帧（页面 / frame，ms） | 首帧后空闲 4 秒的进程 CPU | 线性内存 / 线程 |
| --- | --- | ---: | ---: |
| Chromium 153 | 765–790 / 896–970 | 0 ms | 27 MiB / 1 |
| Firefox 155 | 848–959 / 760–810 | 0 ms | 29 MiB / 1 |

首帧里菜单与单元格的简体中文都画出来了（8.3 MB 的 Noto Sans SC 在启动时同步读，仍远快于 WordCraft 的 2.0–2.4 s）。静止时不换帧。
盒内程序包 `w10/apps-sc1g.tgz` 与两浏览器的测试见 [第三方清单](third-party-programs.md)。
改名后（界面名“文档”“表格”）11-28 两个程序同机重编（`w48-brand/`，16 个任务、0–15 号核，与回归经 `with-lock.mjs` 排队）：取源码到 vendor
WordCraft 1 分 23 秒、GridCraft 34 秒；cargo 编译 WordCraft 12 分 24 秒（含字体库，峰值 RSS 14.4 GiB）、GridCraft 6 分 14 秒（6.8 GiB）；
预处理 34、29、18、11 秒。链接体积与预处理后的大小见 [第三方清单](third-party-programs.md) 的 `apps-sc1i`。补丁改过预期的四处上游测试
（示例文档字数 355、mcp 的 `tests::differential` 11 条、engine 的 `inserting_a_column…`、i18n 的 `language_is_omitted…`）在同一容器以原生目标跑过
（原生构建脚本要设 `CC_x86_64_unknown_linux_gnu=/usr/bin/gcc`，镜像的 `CC` 是 WALI 的）。

盒里的行为（`99-display-gridcraft.mjs` 测选择框、剪贴板与“打开”另开的窗口，标题栏看截图）：

- 标题栏：合成器画框与标题，GridCraft 只画自己的工具行，没有第二套窗口按钮，不论从桌面条目还是命令行起（`gridcraft-box-frame.patch`；
  `99-display-gridcraft.mjs` 断言窗口由盒子画框）。与 WordCraft 一样用系统标题栏（桌面模式截图
  [gridcraft-box-desktop-zh.png](gridcraft-box-desktop-zh.png)）。
- 内置选择框：另存为与打开在 1200×900 的窗口里居中，“File name”框在窗口的 (468–659, 452)；字段名仍是英文（与 WordCraft 相同）。
- 剪贴板：复制单元格给出纯文本与 HTML；外部写入后 Ctrl+V 要等 Wayland 的 offer 读完，标题出现“— Edited”后再保存。
- 每个工作簿一个窗口（DocWindows）：Ctrl+N 与“打开”都新开一个 Wayland 窗口，第二个窗口能画、能关，进程不退。
- GridCraft 静止时不出帧；截图读 GL 窗口最后交换的那一帧（[display.md](display.md)“OpenGL ES 的窗口”），静止时也截得到。
- `xkbcommon` 报找不到 `zh_CN.UTF-8` 的 Compose 文件，只影响死键组合，与 WordCraft 相同。

### 选择框经 portal

11-30 起两个程序的打开、保存、另存为经桌面的选择框回答（[portal-chooser.md](portal-chooser.md)第 7 节第 3 步），程序回到上游的路径：rfd 0.17.2 在运行时
`dlopen("libdbus-1.so.3")` 调 portal 的 `OpenFile`，craft-dialogs 的保存经 zbus 5.19.0 调 `SaveFile`（为拿回用户选的文件类型）。构建上多的：

- **libdbus 1.14.10**（`tools/toolchain/build-dbus.sh`，静态客户库，[toolchain.md](toolchain.md)“libdbus”）：`build-craft.sh` 在每个应用的私有根里编一次，
  `static-dl.sh` 的 `dbus` 项（240 个 `dbus_*`）回答 rfd 的 `dlopen`，链接加 `-ldbus-1`。许可按 AFL 2.1 取（[第三方清单](third-party-programs.md)）。
- **zbus 一族的执行器 crate**（blocking、event-listener、event-listener-strategy、async-lock、async-channel、async-broadcast、async-executor、concurrent-queue、fastrand）
  把 wasm32 一律当网页：不改时 `blocking` 的 `spawn` 在盒里直接 panic。它们进 `build-craft.sh` 的 `CRAFT_CFG_CRATES`，`patch-craft-platform.sh` 把条件改成“不含 Linux”
  （原型是 `patch-wasm-linux.sh` 对单个工程做的）。这些 crate 别处也用，两个 CLI 的链接产物因此也变了（WordCraft 的 CLI 多约 380 KB，GridCraft 的多 484 字节；没进候选包）。
- **不起子进程**（起了，程序就导入 `SYS_fork`，`prepare-wasm` 给整个程序做 Asyncify：WordCraft 的 79.7 MB 在本机 4 核上 8 分钟以上跑不完，小例子都要 66 秒）：
  libdbus 三个失败桩（`dbus-no-spawn.c`）；`rfd-0.17-no-zenity.patch`（zenity 的 `run` 失败，选择框与消息框都走它）；`zbus-5.19-no-spawn.patch`（zbus 为 `unixexec:`、`ibus:`
  地址带着 async-process，`Command::spawn` 与 `process::run` 失败）；`craft-dialogs-no-zenity-probe.patch`（探测的 `ldconfig -p` 在盒里不跑；消息框答 `Unavailable`，由程序自己的框接）。
  最后一条之外的三条是第一次链出来才全找到的：看导入表有没有 `SYS_fork`，有就用 `binaryen` 的 `wasm-opt --print-call-graph` 反查是谁调的（zbus 的 `Transport::connect` →
  `async_process::Child::new` → `posix_spawnp`／`fork`）。
- **静态库前缀要是当前树出的**：本批第一次编用了前一轮（`w48-brand/`）的 `ws/wayland-root`，里面的 `libEGL.a` 是 EGL 改大小那一帧画错修复之前的；程序别的都对，
  `99-display-window-fit.mjs` 的“WordCraft restored: drawn at the size of its window”却败（本机 Chromium 两遍都败，旧包都过）。换用同一树的 `build-wayland.sh`、`build-gles.sh`
  重出的前缀重编后才过。换了树或库的配方后，先重出前缀、删掉各应用工作目录里的 `root/`（`build-craft.sh` 见 `root/` 在就不再复制）；cargo 不把静态库的内容当指纹，要再删掉桌面程序那个 crate 的构建目录
  （`craft-target/<应用>/release/build/<应用>/`）与它的 `.wasm`，否则 `cargo build` 十几秒就“完成”、产物与旧的逐字节相同。
- **主题名**：`craft-theme-default-name.patch` 把默认主题的显示名“ArtCraft”改成“Default”（id 不变），见[第三方清单](third-party-programs.md)“上游名字的残留”。
- **LaTeX 导出的头一行**：`craft-latex-written-by.patch`（只在 `wordcraft.env`，GridCraft 不依赖 `craft-latex`）把导出文件第一行的上游名字与网址换成
  `% Written by Documents (based on the open-source project WordCraft).`；上游源码里没有别处读这行（导入端把它当普通注释），见[第三方清单](third-party-programs.md)“上游名字的残留”。

首帧、空闲与内存（11-30，本机云端容器 4 核、Chromium 158、软件 GL，同一个脚本把旧程序 `apps-sc1j` 与新程序交替各跑多遍；窗口标题出现、截图有内容才算首帧，随后等 1 秒再看 4 秒的进程 CPU，线性内存取 `box.usage()`；
两个都带 `*_FILE_DIALOG=builtin`，量的是启动本身）：

| 程序 | 旧 首帧（ms） | 新 首帧（ms） | 空闲 4 秒 CPU | 线性内存（旧 → 新） |
| --- | --- | --- | ---: | ---: |
| WordCraft（6 遍；前一次 4 遍：2,165–2,300 对 2,232–2,287） | 1,723–1,859（中位约 1,828） | 1,837–2,047（中位约 1,890） | 0 ms / 0 ms | 54.8 → 54.8 MiB |
| GridCraft（6 遍；前一次 8 遍中位 1,364 对 1,371） | 937–1,104（中位约 1,000） | 933–1,102（中位约 967） | 0 ms / 0 ms | 27.2 → 27.3 MiB |

WordCraft 的首帧最后一组慢约 60 ms（3%），前一组量不出差别，GridCraft 量不出差别；预处理后的体积 +1.12 MB（WordCraft）与 +1.11 MB（GridCraft）。

程序一侧的行为（`tests/e2e/office-chooser.mjs`，`99-display-wordcraft.mjs`、`99-display-gridcraft.mjs` 的新步骤，Chromium 本机与工作站）：桌面上的“打开”是发起窗口的模态框，选的文件就是程序打开的文件，
键入后保存写进它；Esc 与取消按钮不开任何东西（**取消要在框出现 300 ms 之后**：craft-dialogs 把更快的空回答当成 portal 没能显示、重问一次，这是上游的做法）；另存为换类型，文件是那个类型；
没有名字的新文档保存时问放哪；页面断开后（`detach()`，portal 离开总线）与程序启动时 `DBUS_SESSION_BUS_ADDRESS` 指向不存在的套接字（没有总线）两种情形，下一次“打开”由程序自己的选择框回答
（带一行说明系统的框开不出来），在那个框里键入路径回车能打开文件。从按键到框画出来（步骤每 0.1 秒左右截一次窗口的图找它，数里含这个间隔；本机 Chromium，步骤共跑了 7 遍的范围）：

| 情形 | WordCraft | GridCraft | DeckCraft | 怎么来的 |
| --- | ---: | ---: | ---: | --- |
| 页面断开（`detach()`），portal 不占名字 | 0.95–1.30 秒 | 0.75–0.96 秒 | 0.57–0.58 秒 | `ServiceUnknown`；rfd 的 zenity 回退（补丁让它立即失败）后，craft-dialogs 对 300 ms 内的空回答重问一次、再答 `Unavailable`（读源码） |
| 页面接着、没有桌面也没有处理函数 | 0.51–1.10 秒 | 0.43–0.50 秒 | 0.23–0.25 秒 | portal 立即答 2，同上 |
| 没有总线（地址指向不存在的套接字） | 0.53–0.92 秒 | 0.42–0.61 秒 | 0.24–0.26 秒 | 连不上，同上 |
| 嵌入方的处理函数一直不答 | 不退回 | 不退回 | 不退回 | 设计如此（没有时限替用户取消）：程序一直等，窗口照常收键、改文档；处理函数取消登记，那个请求答 2，程序当取消 |
| 用户取消（Esc、按钮） | 立即 | 立即 | 立即 | 响应码 1，不退回；要在框出现 300 ms 之后 |

### DeckCraft

DeckCraft（`storytold/slidecraft`，界面名“演示”/`Presentations`）的配方在 `tools/toolchain/rust/craft/deckcraft.env`，与 GridCraft 共用 `build-craft.sh` 与同一套 Wayland/GLES/libdbus 静态库前缀。钉住 slidecraft main@078493b2（2026-12-04，v0.20.0 之后 591 个提交，Cargo 版本号仍是 0.20.0；完整提交号 `078493b2ad78c0cb0839fcd243919fdcc0859dea`，附注 nightly 标签 `v0.20.0-nightly.20261205.47458753541.1.g078493b2ad78`，上游会清掉旧的 nightly 标签，按提交号仍可复现）：最初的 `v0.20.0` 标签（`99f845c6`）尚无 `craft-i18n.rev` 与 `craft-dialogs`，`078493b2` 带齐两套基础设施且尚未引入与外部启动器耦合的自动化改动。

应用自身的 `Cargo.lock` 钉住五个 git 仓库，配套 `craft-i18n.rev` 钉住翻译仓库：

- `storytold/craft-libs`：`82ae5969349f2f70175011e01983eea32e4ae905`
- `storytold/egui`：`07c20531f89717e461c0f387dd1f9649553f9321`
- `storytold/winit`：`0dfcec0eb62fda5904137a63a6dd0c3d83295f45`
- `storytold/vectorcraft`：`6b3a6b8788ebcb420d69449199cbdf323888d27e`
- `storytold/craft-ai-integrations`：`d94a3593adcff504eaaad9e5aee4c84fd2f07a72`
- `craft-i18n.rev`：`bfed1eb8df6f6fa9afe6e1c6b4683e110fd9560d`

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc3 tools/toolchain/run.sh sh -ec '
  tools/toolchain/build-wayland.sh out/wayland
  tools/toolchain/build-gles.sh out/gles
  tools/toolchain/rust/build-craft.sh tools/toolchain/rust/craft/deckcraft.env out/deckcraft
'
node tools/prepare-wasm.mjs out/deckcraft/deckcraft.wasm demo/apps/deckcraft.wasm
node tools/toolchain/desktop.mjs demo/apps
```

补丁清单（均以 `patch --fuzz=0` 验证干净应用）：

- **工作区补丁**（`tools/toolchain/rust/patches/deckcraft-*.patch`）：
  - `deckcraft-renderer.patch`：WALI 下改用 `eframe` `glow` + `wayland`，去掉 `wgpu`、`accesskit`、`x11`、`links` 与 `gpu-startup`，同步 `Cargo.lock` 的 `glow` 依赖边。
  - `deckcraft-desktop-services.patch`：WALI 下去掉 `craft-update`、`cpal`（移入 `audio` 特性）与直接 `rfd` 消息框；`SystemReader::unwatched()`；字体目录关闭 1 Hz 轮询（`store_poll: None`）；文本插入符默认不闪烁（`caret_blink: Some(false)`）；`eframe::App::ui` 改调 `FilePanels::pump_with` 接入 `craft-dialogs` 内置回退选择框与替换确认框，并照 `gridcraft-file-chooser.patch` 用 `answered || shows_modal() != before` 判断重画（避免逐帧构造对话框列表以及连续弹窗漏重画）。
  - `deckcraft-fonts-h5box.patch`：`crates/fonts` 增加中文字体代换表与 `Noto Sans SC` 后备；WALI 下启用 `SystemCandidates` 并把解析后的界面语言传给 `FontStack::new`，与 `deckcraft-craft-ui-contract-fonts.patch` 配合在中文界面时只读一份界面字体、不内嵌中文字体（`CRAFT_FONTCONFIG=0`），中文界面以外不预读。
  - `deckcraft-brand.patch`：界面名与窗口标题改为 `Presentations` / `演示`，去掉外部官网与社区链接、重写“关于”并加许可页；另存为同时提供 `.deckcraft` 与 `.pptx` 两种文件类型筛选，使桌面 portal 选择框可直接切换导出格式；同步改掉坏文件/加密文件报错与提示（`engine/src/cmd/file.rs:169,174,198,512`、`engine/src/cmd/format/painter.rs:145`、`format/src/lib.rs:95`、`format/src/chart_parts.rs:53,65`）及示例文稿正文（`engine/src/sample.rs:24,117`）里的上游名字。仍保留的上游名字仅限两类非界面元数据：① 存出文件的生成器元数据（`crates/pptx/src/lib.rs:63` 的 OOXML `docProps/app.xml` 写 `"DeckCraft"`，`crates/format/src/lib.rs:26` 的 `.deckcraft` 清单写 `"DeckCraft 0.20.0"`）；② MCP 协议标识与工具描述（`crates/mcp/src/server.rs` 的 `serverInfo.name: "deckcraft"`、`DOC_URI: "deckcraft://document"`、`COMMANDS_URI: "deckcraft://commands"` 与 `INSTRUCTIONS`，`crates/mcp/src/tools.rs` 的 `APP_ONLY`、主题列表 `"DeckCraft"` 与 `"screenshot"` 描述，以及 `crates/mcp/src/backend.rs`、`headless.rs` 的连接/命令行提示）。
  - `deckcraft-one-program.patch`：将 `deckcraft-cli`（13 个子命令，含 `mcp`）合入单一 `deckcraft` 二进制，增加常驻每进程 Unix 域套接字控制通道（`$XDG_RUNTIME_DIR/deckcraft/control-<pid>.sock`）与 `ctl` 子命令（见 [craft-onebin.md](craft-onebin.md)）。
  - `deckcraft-i18n.patch`：在 `LANGUAGES` 加入 `zh-hans`；为 `AppShell` 设置 OS 窗口标题（`演示`、`<文档名>`、`<文档名> — 已编辑`）；为画布与切换预览的占位提示（“单击此处添加标题/副标题/文本”）接入本地化回调；补齐母版按钮（含 `Menu::new(tl!("Slides Per Page"))`）、主题/模板名与相册对话框主题显示名（`dialogs/photo_album.rs:272` 走 `theme_display_name`，保留内部主题 ID `"DeckCraft"`）、形状分类、状态栏校对语言与“切换/切出”上下文区分。
  - `deckcraft-perf.patch`：为 `vello_cpu`、`vello_common`、`fearless_simd` 三个光栅化热路径 crate 设 `opt-level = 3`（即使在 fat LTO + `codegen-units = 1` 下仍省略 LLVM 的 `minsize`/`optsize` 函数属性，使 SIMD128 循环可展开与向量化；4K-150% Chromium ABBA 单独对照测得拖动/切页/放映 CPU 降 6%–18%，`brotli -q 11` 仅 +7.3 KiB / +0.07%，`gzip -n -9` +16.9 KiB / +0.11%）；按状态哈希缓存 `CommandStates`；拖动画布期间冻结缩略图快照，拖动结束且文档变更时在 `AppShell::show` 后补一次 `ctx.request_repaint()` 确保松手零后续输入也能刷新缩略图；`!grayscale` 走 `ColorImage::from_rgba_premultiplied`；放映首帧未进 `Fullscreen` 前推迟一帧 `frames::prepare()`（先刷出 `set_fullscreen`）、`ShowTool::update` 仅在视图变化时调 `set_view`、非演讲者视图走 `put_picture`（`retain_source = show.presenter`，`prepare_transition` 亦按 `retain_source` 区分，避免 4K 下克隆 33.2 MiB 帧与双倍计费；`show::tests` 45/45 覆盖两路）、WALI 后台预取延后 0.12 s。
- **翻译补丁**（`CRAFT_I18N_PATCHES`）：`deckcraft-i18n-zh-hans.patch` 打在钉住的 `craft-i18n`（`bfed1eb8df6f6fa9afe6e1c6b4683e110fd9560d`）上，补齐 `locales/zh-hans/deckcraft.tsv`（1,984 条，含 46 条覆盖）与 `locales/zh-hans/common.tsv`（1,568 条），缺条数为 0，启动日志零 `interface catalogs:` 缺失警告；术语用中文办公软件的通行说法，与 `wordcraft.tsv` 和上游 `GLOSSARY.md` 一致。
- **依赖（vendor）补丁**：共用部分见 [给新程序要做的补丁](#给新程序要做的补丁)（复用 7 份，不需 `craft-print-no-spool.patch`、`craft-ui-contract-dialog-focus.patch` 与两份 WALI 门户补丁，另由 `patch-craft-platform.sh` 按 `winit@0dfcec0e` 自动选用 `winit-0.30-no-kwin-blur-0dfcec0e.patch`）；DeckCraft 专用 2 份：`deckcraft-craft-ui-contract-fonts.patch`（往 `OnDemandFonts` 的简繁字体列表加 `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf` 及用户目录回退路径，并在中文界面时由 `preload_for_ui` 预读一份与按需加载共用、非中文界面不预读）、`deckcraft-craft-host-pool.patch`（WALI 上 `QueueOptions::default_lanes() = 2`，`ThreadJobs` 改用常驻线程池 `KEEP_WARM = 4`、超出部分闲置 30 s 退出；无空闲线程时直接把任务移入 `Builder::spawn` 闭包，建线程失败立即丢弃任务释放 `LaneGuard`，不让 `JobQueue::finish(5s)` 干等；`craft-host` 单测 16/16 通过）。
- **目标特性与单线程光栅化**（`tools/toolchain/rust/craft/deckcraft.env`）：
  - 启用 `-C target-feature=+simd128` 使 `vello_cpu` / `fearless_simd` 走 Wasm SIMD128 向量化光栅化，**浏览器最低要求 Chrome 91、Firefox 89、Safari 16.4**（同步见 [browser-capabilities.md](browser-capabilities.md)）。
  - 通过 `CRAFT_SKIP_BROWSER_CFG` 跳过 4 个文件（`crates/render/Cargo.toml`、`crates/render/src/renderer.rs`、`crates/ui-egui/src/canvas/picture.rs`、`crates/ui-egui/src/show/render.rs`）的 `wasm32` 条件改写，使 WALI 上保持单线程 `vello_cpu`（不启用 `vello_cpu/multithreading`，避免每次渲染建毁 rayon Web Worker 池并剥离 `rayon`/`rayon-core` 依赖）。
- **常驻线程池的内存代价**：WALI 上最多保活 `KEEP_WARM = 4` 个后台 Worker，每个 Worker 持有一份共享同一块线性内存的 `WebAssembly.Instance` 与 JS 线程隔离。在 Chromium 上从 2 线程（起始页）升至 5 线程（20 页 `.pptx` 稳态，多 3 个常驻 Worker，线性内存增 11.0 MiB）时，渲染进程宿主 PSS 增 101.8 MiB（Private_Dirty 增 109.2 MiB，约合每个常驻 Worker 25–30 MiB 宿主 PSS，满 4 个约 100–120 MiB）；但因去掉了原先 `vello_cpu/multithreading` 每次渲染建毁 rayon 线程造成的 26–27 个进程 Worker 堆积，20 页 `.pptx` 整体内存反而显著低于改前 `apps-sc3e2-deck.tgz`：Chromium 线性内存 `69.85 → 55.19 MiB`（−21%）、渲染进程 PSS `596.5 → 471.1 MiB`（切页后 `652.1 → 482.3 MiB`，降 125–170 MiB）；Firefox 线性内存 `86.36 → 58.03 MiB`（−33%）、内容进程总 PSS `675.5 → 585.3 MiB`（降 90.2 MiB）。
- **已知上游行为**：放映页 `show/ui.rs` 内的 `Canvas` 保留了 `canvasView` 作用域，而 `craft-ui-canvas` 的 `MomentaryCommands::Hand` 在该作用域绑定了 `Space`；一旦点击过幻灯片画布把焦点放进 `Canvas`，再按空格会被抓手工具拦截而不再翻页（点击画布前按空格、或用方向键/点击翻页均正常）。
- **图标与桌面条目**：`tools/toolchain/desktop/deckcraft.{svg,desktop}` 与 `deckcraft-256.png`（自绘，不含上游图标或商标；`CRAFT_STAGE_FILES` 替换上游 4 处内嵌图标路径，经 `tools/release/check-upstream-icons.py` 核对 18 个上游图标 0 命中且在偏移 `0x200b2a9` 检出 `deckcraft-256.png`）。Linux/WALI 已默认使用 `TitleBarPref::System`，`deckcraft.desktop` 直接写 `Exec=deckcraft %F`。

实编与盒内实测（`h5box-toolchain-rust:sc3`，`rustc 1.102.0-nightly 5df8c02af`、LLVM 23.1.5，16 核，`opt-level=z` + 3 个光栅化 crate `opt-level=3`、fat LTO、1 codegen unit、`+simd128`、含 `tools/toolchain/gles/{ring.c,egl.c}` 换帧背压；`prepare-wasm.mjs` 不加 `-O`）：全量构建 414 秒；普通依赖 454 个，不含 `wgpu`、`cpal`、`craft-update`、`fontconfig`、`freetype`、`aws-lc-rs`、`rayon`；预处理 13.86 秒（挂钟 14.12 秒）、峰值 RSS 0.99 GiB（1,032,924 KB），插信号检查 55,132 处循环，**0 个 `wali.SYS_fork` 导入、不过 Asyncify**（171 个导入 = 169 个 `wali.*` + 2 个 `h5box.signal_*`）。

| 产物 | 字节数 | `gzip -6` | `gzip -9` | `brotli -q 11` | `code` 段 | `data` 段 | 导入数 | `SYS_fork` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| `deckcraft.raw.wasm`（链接后） | 56,456,967 | 18,270,116 | 18,192,106 | 11,855,405 | 34,360,966 | 7,378,039 | 169 | 否 |
| `deckcraft.wasm`（预处理后） | 40,670,936 | 16,228,355 | 16,173,930 | 10,742,665 | 33,115,824 | 7,378,039 | 171 | 否 |

盒内实测（工作站 `h5box-playwright:1.63-all`，`LANG=zh_CN.UTF-8`，候选包 `w10/apps-sc3e4-deck.tgz`，各 3 轮取中位；经 `display.launch` 直接启动并测至首帧；20 页中文 `.pptx` 为 68,953 字节，含形状、中文标题/要点与备注；英文界面 `LANG=en_US.UTF-8` 另测起始页验证不预读简中字体）：

| 浏览器 | 启动到首帧（中位 / 范围，ms） | 首帧后静止 10 秒换帧 / CPU | 20 页 `.pptx` 打开（热 / 冷中位，ms） | 线性内存（简中起始 / 英文起始 / 简中 20 页，MiB） | 线程数（起始 / 20 页编辑与放映） |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium 153.0.8010.12 | 418（408–439） | 0 / 0 ms | 240 / 440 | 44.18 / 36.00 / 55.19 | 2 / 5–6 |
| Firefox 155.0 | 315（299–352） | 0 / 0 ms | 238 / 412 | 46.16 / 38.00 / 58.03 | 2 / 6–7 |

同一量法的新旧对照（12-06，工作站，脚本与上表相同；A＝`apps-sc3e2-deck.tgz` 加当时主干的页面代码，B＝本包加本分支的页面代码，A′＝`apps-sc3e2-deck.tgz` 加本分支的页面代码，次序 A、B、A′、A′、B、A，两个浏览器各跑一遍，每格 3 次取中位，下表是两轮中位的范围，ms）。热打开是在开着的进程里经 `ctl` 的 `file.open` 再开同一份文稿，量到换帧停住 400 ms 为止，再减去这 400 ms。

| 浏览器 | 启动到首帧 A / A′ / B | 20 页冷打开 A / A′ / B | 20 页热打开 A / A′ / B |
| --- | ---: | ---: | ---: |
| Chromium 153 | 485–495 / 449 / 439–448 | 594–650 / 597–641 / 458–504 | 242–364 / 252–372 / 243–250 |
| Firefox 155 | 334–341 / 351–362 / 322–327 | 591–602 / 537–605 / 366–457 | 242–253 / 241–248 / 244–252 |

冷打开 B 快两到三成，A′ 与 A 相同，快的来自程序本身，不是页面代码。热打开一栏分不出快慢：脚本每 120 ms 查一次换帧，数只落在 233–253 与 362–388 ms 两档（每轮 3 次里第一次都在高的一档）。按 10 ms 记换帧时间线另量一遍（同一路径、不同路径各两次，每种 1 次）：开着一份再开第二份，最后一帧 A′ 在 Chromium 153–204 ms、Firefox 136–215 ms，B 在 106–163 ms、91–161 ms，B 约快四分之一；放映退出后再开，两者都在 261–278 ms。盒里 `deckcraft-cli bench` 渲染这 20 页，A′ 298 / 344 ms，B 31 / 32 ms（Chromium / Firefox）。20 页时的线程数 B 两轮量到 5、6（Chromium）与 6、7（Firefox），底包都是 2；20 页时的线性内存 B 少 15–24 MiB（Chromium 54.86–56.63 对 71.81–75.81，Firefox 58.04–60.03 对 78.37–82.03）。此前记下的“演示”热开 157 / 158 ms 是旧脚本量到的最后一帧，与这里 A′ 的 153 / 136 ms 相近，不能与上表的热打开一栏比。

盒内中文桌面实机截图：[deckcraft-box-desktop-zh.png](deckcraft-box-desktop-zh.png)、[deckcraft-box-design-zh.png](deckcraft-box-design-zh.png)、[deckcraft-box-chooser-zh.png](deckcraft-box-chooser-zh.png)。程序包、许可说明与回归记录见 [第三方清单](third-party-programs.md)。

### PdfCraft

`craft/pdfcraft.env` 钉住 PdfCraft `v0.23.2` 的提交 `1955e5635f37405e001a086eb00f06762d3296a7`（`MIT OR Apache-2.0`），外部翻译仓库 `craft-i18n` 由源码中的 `craft-i18n.rev` 钉住 `866aff71dd63d8369eb100b9c432b5af1400c22a`，应用自身的 `Cargo.lock` 钉住 `storytold/craft-libs@9888a585`（及 `vectorcraft` 传递钉定的 `8945bdb0`）、`storytold/egui@f5025284`、`storytold/winit@0dfcec0e`、`storytold/vectorcraft@6b3a6b87` 与 `storytold/winprint.rs@64e7afd4`。与 GridCraft、DeckCraft 同形，经 `pdfcraft-one-program.patch` 将 `pdfcraft-cli`、常驻每进程 Unix 域套接字控制通道（`$XDG_RUNTIME_DIR/pdfcraft/control-<pid>.sock`）与 `ctl` 子命令合入单个 `pdfcraft.wasm`（镜像内建 `/usr/bin/pdfcraft-cli -> pdfcraft` 符号链接），盒里禁用 TCP `--control`，以 `opt-level=z`、`lto=fat`、`codegen-units=1` 控体积。

主干的 `patch-craft-platform.sh` 已按 `Cargo.lock` 中 `winit` 的提交号自动选择补丁，PdfCraft 钉住的 `winit@0dfcec0e` 自动命中 `winit-0.30-no-kwin-blur-0dfcec0e.patch` 与 `winit-0.30-wayland-dnd.patch`（无需独立 winit 补丁或环境变量）。工作站实编命令（在 `h5box-toolchain-rust:sc3` 镜像里跑，`HOST_CC=/opt/llvm/bin/clang HOST_CXX=/opt/llvm/bin/clang++`）：

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc3 tools/toolchain/run.sh sh -ec '
  tools/toolchain/build-wayland.sh out/wayland
  tools/toolchain/build-gles.sh out/gles
  HOST_CC=/opt/llvm/bin/clang HOST_CXX=/opt/llvm/bin/clang++ \
    tools/toolchain/rust/build-craft.sh tools/toolchain/rust/craft/pdfcraft.env out/pdfcraft
'
node tools/prepare-wasm.mjs out/pdfcraft/pdfcraft.wasm demo/apps/pdfcraft.wasm
node tools/toolchain/desktop.mjs demo/apps
```

补丁清单（共 17 份 PdfCraft 专用补丁 + 复用 11 份通用 vendor 补丁 + 自动选用的 `winit-0.30-no-kwin-blur-0dfcec0e.patch`，均通过 `--fuzz=0` 验证；除取依赖前去重 `winprint` 外不改 `Cargo.lock`）：

- **`pdfcraft-winprint-dedup.patch`**（取依赖前）：合并 `Cargo.lock` 里 Windows 专用 `winprint` 的两个重复版本，让 `cargo vendor --versioned-dirs` 通过。
- **`pdfcraft-renderer.patch`**：WALI 上将 `apps/pdfcraft` 与 `crates/ui-egui` 的 `eframe` 改为 `glow` + `wayland`（去掉 `wgpu`、`accesskit`、`x11`、`links`），移去 `apps/pdfcraft` 的 `wayland-client` 与 `compositor_gpu`，固定选用 Glow 渲染器（不改动 `winit` 的 `wayland-dlopen` 或 `csd-adwaita-notitle`）。
- **`pdfcraft-desktop-services.patch`**：WALI 上关闭 `craft-update`、联网检查更新、外链打开、打印与 `xdg-open`；保留 `rfd` + `zbus` 经 portal 的文件选择框与 `arboard` 剪贴板。`CRAFT_SKIP_BROWSER_CFG` 保持 `crates/sign` 走纯 Rust RustCrypto（不选 `aws-lc-rs`）及 `updates.rs` 走禁用分支。
- **`pdfcraft-fonts-h5box.patch`**：`CRAFT_FONTCONFIG=0`，直接从 `/usr/share/fonts/noto-sans-sc` 与 `/usr/share/fonts/office` 发现字体；无内嵌字体的中文 CID PDF 可直接用 `NotoSansSC-Regular.otf` 渲染与导出 PNG。
- **`pdfcraft-no-ocr.patch`**：默认关闭文字识别（`ocrs`/`rten` 及 `pdfcraft-ocr-worker`），移除 OCR 依赖，避免联网下载模型与体积开销（约省 1.76 MB 预处理体积）。
- **`pdfcraft-no-boa.patch`**：表单只能静态填写，自动计算与校验不做（12-06 用户定）；`crates/js` 的 `boa_engine` 改为默认关闭的可选特性 `boa`（链接产物零 `boa_*` crate），导出 `pdfcraft_js::ENGINE = cfg!(feature = "boa")` 与 `pdfcraft_engine::JS_ENGINE`。无 `boa` 时引擎直接走上游“关闭 JavaScript”路径（`Session::default()` 将 `js_off` 置为 `!ENGINE`，`set_javascript` / `javascript` 始终受 `ENGINE` 约束，首选项对话框隐藏 JavaScript 页），占位执行函数兜底也返回 `rc: true`、`value = event.value`、`realm_untouched: true`。打开含 `/OpenAction`、`/AA /C`（计算）、`/AA /K`（自定义 Keystroke）与 `/AA /F`（自定义 Format）脚本的表单 PDF 不崩溃、不报错，AcroForm 静态填写后 `/V` 与 `/AP /N` 外观流均正确保留填入文本（计算脚本静默不执行）；同时受上游关闭 JavaScript 的语义影响，XFA 表单的初始化脚本不会运行，编辑 XFA 表单也不会回写 `datasets`。
- **`pdfcraft-rsa-sign.patch`**：在 `pdfcraft-sign`（`crates/sign/src/keys.rs`）的 WALI 分支上复用依赖图里已有的纯 Rust `rsa`（`0.10.0-rc.18`，`std` + `hazmat`）与 `getrandom`，接通 RSA 2048/3072/4096 密钥生成、PKCS#8/PKCS#12 载入与 PKCS#1 v1.5 签名（不引入 `aws-lc-rs`、不新增 crate；私钥编码的 `d`/`p`/`q`/`dp`/`dq`/`qinv` 6 个 DER 缓冲及 `SEQUENCE` 拼接缓冲照上游 EC 做法全部以 `Zeroizing` 包装）。`craft-pkcs7` 仅经 `pdfcraft-craft-pkcs7.patch` 切换 `aws-lc-rs` 的 cfg 并将 `Inner::Rsa` 保留为单元变体（经全树检索与编译期将 `craft_pkcs7::PrivateKey`/`pkcs12` 限为 `pub(crate)` 核实，PdfCraft 只用它的 DER、`cms::sign_with` 闭包、公钥/方案、吊销与时间戳，不调用其私钥实现）。对照无 RSA 构建的体积代价：预处理后原始 **+113,548 B**（≤ +150 KB）、GNU `gzip -n -9` **+48,657 B**（≤ +50 KB）、`brotli -q 11` **+38,397 B**；盒内 `sign_id_create`（只在 Chromium 153 量过；RSA 三种各 5 次，`p256` 基线只跑了 3 次 `[693, 697, 1029]`，中位 697 ms / 最长 1,029 ms；都含 CLI 启动与 PKCS#12 PBKDF2）：`rsa2048` 中位 **836 ms** / 最长 **880 ms**，`rsa3072` 中位 **1,315 ms** / 最长 **2,281 ms**，`rsa4096` 中位 **2,319 ms** / 最长 **3,235 ms**（上一轮同法 5 次中位 2,361 ms / 最长 7,426 ms，因大素数搜索尾延迟偶发可达数秒；三种规格中位均低于 3 秒，WALI 上三者均保留）；集成测试覆盖 `sign_id_create`（`rsa2048`）、`sign_document`、`sign_trust`/`sign_list` 读回验签及 Node `crypto`（OpenSSL）对 PDF 内 CMS 签名的独立验签。
- **`pdfcraft-brand.patch`**：界面与窗口标题中英文统一叫 `PDF`，去上游商标、Discord 与外链，重写“关于”并内置纯文本开源许可；窗口图标由 `CRAFT_STAGE_FILES` 换为自绘 `tools/toolchain/desktop/pdfcraft-256.png`（由 `pdfcraft.svg` 经 `resvg` 渲染），桌面条目 `tools/toolchain/desktop/pdfcraft.desktop` 带 `MimeType=application/pdf;` 且 `Exec=pdfcraft %F`（不设环境变量）。
- **`pdfcraft-one-program.patch`**：合入 `pdfcraft-cli` 与每进程 Unix 套接字控制口 + `ctl` 子命令（`--list`、`--pid`、`--out`；详见 [craft-onebin.md](craft-onebin.md)）；WALI 上拒绝 `--control`、`--control-token`、`--control-token-file` 命令行参数并忽略 `PDFCRAFT_CONTROL_*` 环境变量（不监听 TCP）；`ui.inspect` 支持可选参数 `"viewport": "focused"` 以查询当前聚焦的子视口（如“首选项”独立窗口）。
- **`pdfcraft-box-frame.patch`**：WALI 上 `requires_native_frame` 恒返回 `true`，无论从桌面条目还是命令行启动都由盒子画窗框，避免 `app.ron` 关掉系统标题栏。
- **`pdfcraft-i18n-zh-hans.patch`**（`CRAFT_I18N_PATCHES`）：补齐 `v0.23.2` 简体中文缺失与框架词条（`translation_gaps_report`：5,109 条英文里 0 条缺失、0 行跳过、18 条专有缩写/格式词保留英文），原生 Linux 无头环境 9 个界面视图截图验收。
- **vendor 补丁**：共用部分见 [给新程序要做的补丁](#给新程序要做的补丁)（全部 11 份共用补丁均启用，含当前仅 `pdfcraft.env` 启用的 2 条通用 WALI 门户补丁 **`rfd-0.17-wali-portal.patch`** 与 **`craft-dialogs-wali-portal.patch`**——WALI 上跳过无用的 `WaylandWindowIdentifier` `zxdg_exporter_v2` 线程/往返，彻底去掉墙钟 `TOO_QUICK`/300 ms 判定与进程全局计数器，改为逐次请求按门户回复码区分：`Response(1)` 一律是用户取消不弹内置框，`Response(2)` 或 D-Bus 错一律是门户不可用，`rfd` 暴露按次返回 `Result<Option<_>, ()>` 的 `AsyncFileDialog::{pick_file,pick_files,pick_folder,save_file}_portal()`，`craft-dialogs` 的 `portal.rs` zbus `SaveFile` 路径在 WALI 上亦无条件将 `2` 判为 `Retry -> UseRfd`；另由 `patch-craft-platform.sh` 自动选用 `winit-0.30-no-kwin-blur-0dfcec0e.patch`）；PdfCraft 专用 **6** 份：`pdfcraft-craft-ui-contract-cjk.patch`、`pdfcraft-craft-pkcs7.patch`（只改 `aws-lc-rs` 的 cfg，保留 `Inner::Rsa` 单元变体）、`pdfcraft-craft-font-{store,manager,catalog}.patch`、`pdfcraft-rustix-1.1-statx.patch`。

工作站 `h5box-toolchain-rust:sc3`（16 核）实编（`cargo tree` 普通依赖 **523** 个，与无 RSA 版逐行一致；零 `boa_*`、`aws-lc-sys`、`ring`、`pipewire-sys`、`libspa-sys`、`clang-sys`、`drm-sys`、`gbm-sys`、`fontconfig`、`renderdoc`、`wgpu`、`ocrs`、`rten`、`ureq`、`rustls`、`accesskit_winit`、`atspi`；**0 个 `wali.SYS_fork`/`SYS_vfork`/`SYS_clone` 导入**，`prepare-wasm.mjs` 只在 83,586 处循环插信号检查、不走 Asyncify，耗时 14.8 秒）：

| 产物 | 字节 | GNU `gzip -6` | GNU `gzip -9` | `brotli -11` | 函数 / 导入 |
| --- | ---: | ---: | ---: | ---: | --- |
| 带表单脚本对照（链接 / 预处理） | 82,331,465 / 62,620,452 | — | 26,291,944 / 23,779,430 | 17,231,022 / 15,824,981 | 105,582 / 172→174 |
| M1+M2 无 RSA 对照（预处理 `buildA`） | 59,329,000 | 22,883,309 | 22,803,245 | 15,154,277 | 99,059 / 174 |
| M1+M2+M3 含 RSA 对照（预处理 `buildB`） | 59,442,548 | 22,932,170 | 22,851,902 | 15,192,674 | 99,196 / 174 |
| 上一候选 `apps-sc3f-pdf` `pdfcraft.wasm`（预处理） | 59,427,451 | 22,927,284 | 22,849,663 | 15,189,355 | 99,117 / 174 |
| **当前默认（`apps-sc3f2-pdf`）** `pdfcraft.raw.wasm` | 78,085,433（78.09 MB） | 25,339,696 | 25,224,800 | 16,533,129 | 99,097 / 172 |
| **当前默认（`apps-sc3f2-pdf`）** `pdfcraft.wasm` | **59,420,103（59.42 MB）** | **22,927,284** | **22,843,337（22.84 MB）** | **15,188,794（15.19 MB）** | **99,097 / 174** |
| 带 Wayland 拖放补丁（`apps-sc3l-dnd`）`pdfcraft.raw.wasm` / `pdfcraft.wasm` | 78,090,280 / **59,423,039**（+2,936 B） | — | — / **22,844,704**（+1,367 B） | — | — / 174（0 `SYS_fork`） |

注：导入数按 `WebAssembly.Module.imports` 全部导入计（链接后 172 个 `wali.*`；预处理后 174 个 = 172 个 `wali.*` + `h5box.signal_word` 与 `h5box.signal_poll`）。其中进程、线程与信号类导入共 **38 项**（36 个 `wali.*` + 2 个 `h5box.signal_*`）：进程退出（3）`wali.__proc_exit`、`SYS_exit`、`SYS_exit_group`；进程创建与回收（4）`SYS_execve`、`SYS_wait4`、`SYS_waitid`、`SYS_h5box_spawn`；进程/会话标识与控制（8）`SYS_getpid`、`SYS_getppid`、`SYS_gettid`、`SYS_setpgid`、`SYS_getpgid`、`SYS_setsid`、`SYS_getsid`、`SYS_prctl`；线程创建、同步与调度（10）`__wasm_thread_spawn`、`SYS_set_tid_address`、`SYS_set_robust_list`、`SYS_futex`、`SYS_sched_yield`、`SYS_sched_getaffinity`、`SYS_sched_getparam`、`SYS_sched_setparam`、`SYS_sched_getscheduler`、`SYS_sched_setscheduler`；信号（11 + 2）`SYS_rt_sigaction`、`SYS_rt_sigprocmask`、`SYS_rt_sigreturn`、`SYS_rt_sigpending`、`SYS_rt_sigsuspend`、`SYS_sigaltstack`、`SYS_kill`、`SYS_tkill`、`SYS_pidfd_open`、`SYS_pidfd_send_signal`、`SYS_pause` 与预处理插入的 `h5box.signal_word`（global）、`h5box.signal_poll`（零 `SYS_fork`/`SYS_vfork`/`SYS_clone`，不触发 Asyncify）。裁剪与增项实测（预处理后）：关 OCR 省 1,759,497 B；关表单脚本省 3,290,141 B；接通纯 Rust RSA 增 +113,548 B（gzip -9 +48,657 B）；跳过 `WaylandWindowIdentifier` 后省 15,097 B；本轮回退 `craft-pkcs7` 无用 RSA 代码并改为逐次门户判定后再缩减 **7,348 B**（GNU `gzip -9` -6,326 B、`brotli -11` -561 B，净较初版无脚本产物 +89,792 B）。

盒内桌面实测（`demo/desktop.h5img`，`lang: 'zh-CN'`，无头 Chromium 153 与 Firefox 155）：

| 浏览器 | 点图标到首帧 | 静置 10 秒换帧 | 打开 100 页中文 PDF | 翻至第 100 页 | 线性内存（启动 → 100 页后 / 线程） |
| --- | ---: | ---: | ---: | ---: | --- |
| Chromium 153 | 1,081 ms | 0 | 244 ms | 33 ms | 36.3 MiB（3） → 94.3 MiB（11） |
| Firefox 155 | 395 ms | 0 | 247 ms | 41 ms | 39.3 MiB（3） → 96.9 MiB（13） |

盒内简体中文界面、中文无内嵌字体 PDF 与批注、静态 AcroForm 表单填写及桌面门户另存为截图见 [pdfcraft-reader.png](pdfcraft-reader.png)、[pdfcraft-form.png](pdfcraft-form.png)、[pdfcraft-portal-save.png](pdfcraft-portal-save.png)。端到端测试 `tests/e2e/steps/99-display-pdfcraft.mjs` 覆盖页内与隔离 frame 启动、中文界面校验、翻页与中文批注保存读回、静止零换帧（连续 1 秒无换帧稳定后再测 3 秒 0 换帧）、带 `/OpenAction`、`/AA /C`、`/AA /K` 与 `/AA /F` 脚本的表单静态填写（校验 `/V` 与 `/AP /N` 外观流；并经 `ui.inspect {"viewport":"focused"}` 落到“首选项”独立子视口，先做正对照命中 `填写与签名`，再核对 `JavaScript` 命中 0）、“打开”与“另存为”区分门户 `Response(2)`（立即与延迟 500 ms 均弹内置选择框）和 `Response(1)`（快速取消不弹内置框且程序照常）、桌面 portal 选择框与三类无总线回退（另存为仅提供 PDF 单格式，见 `office-chooser.mjs`）、以及双窗口 `ctl` 与零 TCP 端口监听；集成测试 `tests/integration/pdfcraft.test.ts` 另覆盖盒内 RSA 2048 位证书创建、签名、读回验签及 Node `crypto`（OpenSSL）独立验签。程序包（`w10/apps-sc3f2-pdf.tgz`）、许可核查与回归记录见 [第三方清单](third-party-programs.md)。

### 三维建模

`craft/modeling.env` 钉住 `tangency-labs/solidcraft` `v0.57.0` 的提交 `7e2995b7b28dc8bde00ff9159c191839a95634f6`（`MIT OR Apache-2.0`，不开 `backend-occt`），在盒里命名为“三维建模”/`3D Modeling`（可执行文件 `/usr/bin/modeling`，软链 `/usr/bin/modeling-cli -> modeling`，桌面条目 `tools/toolchain/desktop/modeling.desktop`，应用图标沿用主干既有 `tools/toolchain/desktop/modeling.svg`）。与办公套件同形，单二进制合入命令行与每进程 Unix 域套接字控制口（`$XDG_RUNTIME_DIR/modeling/control-<pid>.sock`）及 `ctl` 子命令，盒里禁用 TCP 控制口；特性上以 `--no-default-features --features raytrace-cpu,script` 保留 CPU 光追（预处理后 `+0.44 MiB` / `gzip -9` `+0.18 MiB`）、Rhai 订货编码脚本引擎（`+0.98 MiB` / `+0.27 MiB` `gzip -9`）以及 `schemars`（AI 所需的 `commands --schemas`），关掉内置贴图库 `bundled-render-library`（`+10.21 MiB` / `+8.33 MiB` `gzip -9`）、`profile` 与 `usage-stats`，以 `opt-level=z`、`lto=fat`、`codegen-units=1`、`+simd128` 控体积。

实编命令（在 `h5box-toolchain-rust:sc3` 镜像中执行，`HOST_CC=/opt/llvm/bin/clang HOST_CXX=/opt/llvm/bin/clang++`）：

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc3 tools/toolchain/run.sh sh -ec '
  tools/toolchain/build-wayland.sh out/wayland
  tools/toolchain/build-gles.sh out/gles
  tools/toolchain/build-webgpu.sh out/webgpu
  HOST_CC=/opt/llvm/bin/clang HOST_CXX=/opt/llvm/bin/clang++ \
    tools/toolchain/rust/build-craft.sh tools/toolchain/rust/craft/modeling.env out/modeling
'
node tools/prepare-wasm.mjs out/modeling/modeling.wasm demo/apps/modeling.wasm
node tools/toolchain/desktop.mjs demo/apps
```

界面图标与品牌处理：上游 `ATTRIBUTION.md` 中归 `LicenseRef-SolidCraft-Brand` 的 497 个界面图标原稿，连同目录里未列出的 7 个图标（`flat/prefs_pen.svg`、`flat/sort_by.svg`、`model/c_group.svg`、`model/end_plate.svg`、`model/extrude_cut.svg`、`model/jog.svg`、`model/overhang_analysis.svg`），共 **504** 个全部由本项目独立重画（`Apache-2.0`，位于 `tools/toolchain/rust/craft/modeling-icons/{flat,model,small,workspace}/`，分布为 `flat` 105、`model` 385、`small` 10、`workspace` 4，见该目录 `README.md` 风格规范），构建时经 `CRAFT_STAGE_FILES` 整目录覆盖至上游 `crates/look/icons/design/svg/`（`crates/look/build.rs` 仅生成 `include_str!` 索引表，运行时由 `solidcraft-look`/`solidcraft-color` 按 `palette.toml` 角色着出浅色、深色、工作区 accent 与红绿/蓝黄色盲变体）。图标静态检查仅保留纯 TypeScript 单元测试 `tests/unit/modeling-icons.test.ts`（`node --test tests/unit/modeling-icons.test.ts`，核对 504 枚齐全、合法 `64×64` 视框、含半线宽全部落在 `[6, 58]` 安全框内、无文字/图片/外链、颜色角色合法、半透明属性仅白名单放行 `flat/style_translucent.svg` 且与 `ATTRIBUTION.md` 504 行 `Apache-2.0` 一一对应）。第三方商标图标 `flat/discord.svg`、`flat/kofi.svg` 以及 `assets/branding`、`assets/icons/app` 经 `CRAFT_REMOVE_FILES` 在暂存阶段整文件删除；上游原有 60 个 `MIT OR Apache-2.0` 图标保留。代表性对照图见 [modeling-icons.png](modeling-icons.png)。

补丁清单（1 份取依赖前补丁 + 7 份工作区补丁 + 3 份 vendor 补丁，干净目录重编通过，并由单元测试 `tests/unit/modeling-patches.test.ts` 校验首行摘要及全部 `#[path]`、`#[cfg_attr(..., path = "...")]` 与新增 `mod X;` 指向补丁新建文件，附三项反例单测；复用主干共用 `build-craft.sh`）：

- **`modeling-h5box-wgpu-dep.patch`**（取依赖前）：在 `apps/solidcraft` 新增 `modeling` 二进制入口与 WALI 下的 `h5box-wgpu` 路径依赖。
- **`modeling-renderer.patch`**（工作区）：启用 `webgpu` + `gles` 双后端，经 `h5box_wgpu::pick` 优先选 WebGPU、自动回退 GLES；WALI 上剥离 X11、AccessKit、软件渲染器与不用的 winit/egui-winit 后端特性。
- **`modeling-trim.patch`**（工作区）：关掉 `apps/solidcraft` 对 `solidcraft-cli` 的默认特性依赖使 `raytrace-cpu` / `profile` 开关独立生效，删去盒里不可用或用不上的模块与依赖——启动子进程的 `watchdog::supervise()` 与 `gpu_probe::run_for_launch()`、`keyring`/`zbus` 密钥链、`space-mouse` 硬件通信（`hidapi`/`smed-client`/LCD）、`craft-plugin-wasm`（`wasmtime`）、`mcp`/`mcp-server`、`cadmpeg`、`solidcraft-quicklook`、`kernel-probe`、`egui_demo_lib`、崩溃/问题上报、匿名统计、检查更新、外链社区按钮、以及 `Ubuntu-Light.ttf`/`NotoEmoji` 与多套无用内嵌字体。功能取舍说明：去掉 `cadmpeg` 后无法导入 FreeCAD（`.fcstd`）、Rhino（`.3dm`）与 OpenUSD（`.usd*`）；将 `provenance` 置为存根后保存设计时不写入签名链；导出文件（如 STEP）元数据中的生成程序名照 DeckCraft 先例仍保留 `"SolidCraft"`。
- **`modeling-brand.patch`**（工作区）：去除上游商标、应用图标代码（`app_icon.rs`）与顶栏/启动页标志（改绘 `modeling.svg` 同款等轴角支架），统一代码、英文词表、快捷键/剪贴板/格式筛选与标准错误中的可见程序名为“三维建模”/`3D Modeling`，“关于”保留许可第 2 条允许的归属声明与完整第三方许可页（通过 `CRAFT_STAGE_FILES` 暂存由 `craft/gen-modeling-licenses.py` 生成的 `craft/modeling-third-party-licenses.txt` 至 `THIRD-PARTY-LICENSES.txt`，含 299 个外部 crate 逐字许可全文（附 `smartstring 1.0.1` MPL-2.0 §3.2 源码获取说明，指向源码附件 `h5box-apps-<version>-source.tar` 的 `rust/crates/`）、全部 6 份内置字体的版权声明及 OFL-1.1/Hack/MIT 逐字许可全文（含 Adwaita Mono 符号子集 `SolidCraftDrawingSymbols.ttf` 与 `egui-icons.ttf`），文末列出静态链接 C 库的名称与许可（C 库逐字许可全文随程序包附件 `h5box-apps-<version>.tar.gz` 的 `h5box-apps-<version>/LICENSES/<组件>/` 分发）），将 `ATTRIBUTION.md` 原有 497 行改为 `Apache-2.0`、补增 7 行 `Apache-2.0` 并去掉 `crates/look/Cargo.toml` 的品牌许可声明。
- **`modeling-one-program.patch`**（工作区）：合入 `solidcraft-cli` 与每进程 Unix 域套接字控制口（`$XDG_RUNTIME_DIR/modeling/control-<pid>.sock`）及 `ctl` 子命令（`--list`、`--pid`、直接调用 1,090 条 CAD 命令及 `engine.script`），并为 `ui.inspect` 增加按需跨视口采集实绘 egui 文本的 `query` 参数（收到 `query` 时直接从 `ctx.input(|i| i.raw.viewports)` 取当前活视口集合、对尚未采到目标序号的视口调用 `request_repaint_of` 并预约下一帧采集，响应返回当前快照及 `seq`/`pending_seq`，调用方首次查询不带 `after_seq`（这时一律预约下一帧，拿到的 `pending_seq` 才保证晚于这次查询；首次就带 `after_seq: 0` 且已有数据会直接收下旧快照），之后带 `after_seq` 轮询直至 `seq ≥ 首次响应拿到的 pending_seq`；`seq` 是活视口里最小的已采序号，不单调：新视口刚开、还没画时回到 0；每帧开销：从第 1 帧起至首次查询前，每视口每次绘制多 1 次 `IdTypeMap` 读取（未查时跳过），首次查询后的常规非采集帧每视口每次绘制多 2 次 `IdTypeMap` 读取（`collect_seq` 与 `done` 键），仅在视口关闭的帧于 `apply_viewport_output` 清除该视口的 `done` 键与文本缓存，不再每帧维护活视口列表）；WALI 上拒绝 `--control` 开启 TCP 监听，`--help` 与 `ctl --help` 写明用 `modeling commands` / `modeling ctl engine.commands` 查命令清单。
- **`modeling-box-frame.patch`**（工作区）：WALI 上强制由盒子绘制系统窗框，避免出现双套标题栏按钮。
- **`modeling-portal-fonts.patch`**（工作区）：WALI 上直读 `/usr/share/fonts/noto-sans-sc` 加载简中字体（`CRAFT_FONTCONFIG=0`），并接入 `rfd` + D-Bus `FileChooser` 门户对话框（打开框筛选设计 `.sc`/`.scprt`/`.scasm`/旧 `.solidcraft`/`.json`、工程图 `.scdwg` 及 STEP/IGES/STL/3MF/OBJ/GLB/glTF/DXF 等导入格式；另存为框仅筛选设计 `.sc`/`.scprt`/`.scasm`/`.json` 与工程图 `.scdwg`，旧 `.solidcraft` 仅支持打开，交换格式走“导出”；门户不可用时写一条 stderr 日志并当作取消）。
- **`modeling-i18n-zh.patch`**（工作区，独立简中翻译补丁，仅含简中词条）：修正 `assets/locales/zh.json`（234 条：去掉“三维建模”两侧多余空格、清空 16 条 Discord/Ko-fi 词条、统一装配 `Joint` 为“联接”及“旋转/滑块/圆柱”）、`assets/locales/pending/*.json`（12 文件 33 条，含修正 `ui.generator.written_as` 为“规范写为”及 `drive.rigid` 等联接译名统一）及 `crates/ui-text/locales/zh.json`（8 条：5 条改名 + 3 条联接译名）；默认 `language = "system"` 在 WALI 上随 `LANG` 自动切简体中文（`LANG=zh_TW.UTF-8` 按主语言子标签回退简体中文，已实测）。
- **vendor 补丁**（3 份）：`rfd-0.17-no-zenity.patch`、`rfd-0.17-wali-portal.patch`（与 `pdfcraft.env` 共用）与 `wgpu-hal-30-gles-is-webgl.patch`。其中 `wgpu-hal-30-gles-is-webgl.patch` 改 `wgpu-hal-30.0.2/src/gles/adapter.rs`（`cfg!(any(webgl, Emscripten, all(target_arch = "wasm32", target_os = "linux")))`）令 WALI 上将 GLES 后端标记为 `is_webgl = true`：不加此补丁时，`naga` 在编译三维建模视口着色器 `viewport.wgsl` 的 `@invariant @builtin(position)` 时会生成 `invariant gl_FragCoord;`，被 WebGL 2 拒绝导致全部 `sc_tris_*` 渲染管线创建失败、窗口在 Firefox（WebGL 2）与 Chromium GLES 回退路径上整窗空白（WebGPU 路径不受影响）。

`h5box-toolchain-rust:sc3`（`rustc 1.102.0-nightly`，`LLVM 23.1.5`）实编结果（`cargo tree` 目标依赖 **352** 个 crate，含 `rhai` 带入的 1 个 `MPL-2.0+` crate `smartstring v1.0.1`（原样未改，发版源码包随附）与 1 个 `CC0-1.0` `tiny-keccak v2.0.2`，0 个单一许可 GPL / LGPL / AGPL crate；未重建镜像，干净目录重编，`libwebgpu.a` 由 `build-webgpu.sh` 从合入 `e129f4b9`（含 `34ebdf46`/`61fe617b`）后的 `wgpu.c` 现编（113,390 B，sha256 `d27733b8…`）；`prepare-wasm.mjs` 耗时 42.9 秒，在 181,629 处循环插入信号检查、**未触发 Asyncify**，174 个导入 = 172 `wali.*` + 2 `h5box.signal_*`，**0 个 `wali.SYS_fork`**）：

| 产物 | 字节 | GNU `gzip -6` | GNU `gzip -9` | 对比基线（仅比预处理后与 `gzip -9`） |
| --- | ---: | ---: | ---: | --- |
| 摸底原型（[craft-gpu.md](craft-gpu.md) §3，`prepare-wasm` 预处理后） | 173,193,626（165.17 MiB） | — | 67,733,122（64.60 MiB） | 基线 |
| `modeling.raw.wasm`（去 `name` 节，仅参考） | 136,822,436（130.48 MiB） | — | — | 未预处理 |
| **`modeling.wasm`**（`prepare-wasm.mjs` 预处理，含 `raytrace-cpu` + `script` + 许可页） | **133,629,847（127.44 MiB）** | **47,029,738（44.85 MiB）** | **46,842,862（44.67 MiB）** | **−37.73 MiB（−22.8%） / −19.92 MiB（−30.8%）** |

按项实测增量（同树同构建参数四路对照）：`raytrace-cpu` `+0.44 MiB` 预处理 / `+0.18 MiB` `gzip -9`（保留）；`craft-script`（Rhai 1.27）`+0.98 MiB` / `+0.27 MiB` `gzip -9`（保留）；两者同开 `+1.42 MiB` / `+0.44 MiB` `gzip -9`；`bundled-render-library` `+10.21 MiB` / `+8.33 MiB` `gzip -9`（超 5 MiB，不留）。

盒内桌面实测（`demo/desktop.h5img`，`1280×800`，`lang: 'zh-CN'`，内置 `Sample Plate`，按 [webgpu.md](webgpu.md)“怎样量的”在空闲时段正反两遍交换次序跑满 6 轮，下表为两遍范围）：

| 浏览器与后端 | 点图标到首帧 | 载入 Sample Plate | 静置 10 秒换帧 / CPU | 3D 旋转帧间隔（CPU / GPU 忙） | 每帧命令 / 字节 | 改参数重建（命令 / +换帧） | 线性内存（稳态 / 峰值） | 线程数（稳态 / 峰值） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Chromium 153（WebGPU · SwiftShader） | 1,495–1,634 ms | 9,316–9,617 ms | 0 / 0 ms | 138.7–139.3 ms（9.2–10.5 / 0.65–0.71 ms） | 987–989 / 61–62 KB | 743–815 / 746–818 ms | 199.4–202.2 / 214.2–221.4 MiB | 23 / 26 |
| Chromium 153（GLES · ANGLE SwiftShader） | 1,534–1,623 ms | 5,038–5,127 ms | 0 / 0 ms | 151.8–152.3 ms（8.6–8.9 / 142.3–143.2 ms） | 4,542 / 113 KB | 824–825 / 827–828 ms | 206.6–209.1 / 220.7–222.4 MiB | 23 / 25–26 |
| Firefox 155（GLES · Xvfb llvmpipe） | 1,622–1,674 ms | 3,241–4,844 ms | 0 / 0 ms | 36.8–37.1 ms（8.8–10.5 / 26.4–26.7 ms） | 4,514 / 96–97 KB | 490–510 / 494–516 ms | 270.1–271.7 / 280.6–283.3 MiB | 31 / 33–34 |

注：WebGPU 后端下 `gpuBusyMsPerFrame` 仅计命令录制与异步 `queue.submit`，SwiftShader 光栅化在浏览器 GPU 进程中异步完成，每帧总间隔为 139 ms 对 GLES 152 ms，每帧命令数为 988 对 GLES 4,542；静置 10 秒三条路径换帧数与 CPU 耗时均为 0。

盒内简体中文界面实机截图（均展示复审重绘后的界面图标）：[modeling-desktop-zh.png](modeling-desktop-zh.png)、[modeling-part-zh.png](modeling-part-zh.png)、[modeling-icons.png](modeling-icons.png)。单元测试 `tests/unit/modeling-icons.test.ts` 与 `tests/unit/modeling-patches.test.ts` 分别校验 504 枚图标/`ATTRIBUTION.md` 与补丁摘要头/`#[path]` 存根；集成测试 `tests/integration/modeling.test.ts` 覆盖盒内 `modeling`/`modeling-cli` 版本、帮助（含 `engine.script`）、1,090 条命令清单与 `--schemas`、构建 `.sc`、STEP 导出与回读、CPU 快照 PNG、Rhai 订货编码生成器（`generator.parse`/`code`/`insert`）、内置许可页（299 外部 crate 与 6 份字体版权及逐字许可、`smartstring` 指向源码附件 `h5box-apps-<version>-source.tar` `rust/crates/`，以及静态 C 库名称/许可清单与指向程序包附件 `h5box-apps-<version>.tar.gz` `LICENSES/<component>/` 的归属断言）、拒绝 `--control` 与无 GPU 干净退出；浏览器测试 `tests/e2e/steps/99-display-modeling.mjs` 覆盖 Chromium（页面与跨源 frame 模式，断言 `BrowserWebGpu`、`gpu.webgpu.js` 与 stderr `h5box-wgpu: backend webgpu`）和 Firefox（页面与跨源 frame 模式，断言 `Gl` 与 stderr 回退行）经 `display.launch` 启动、实绘简体中文（`inspectPaintedText` 带最终断言谓词按 `after_seq` 轮询直至 `seq ≥ pending_seq` 且谓词满足，页面轮与 frame 轮均精确断言 `matches` 为 `['实体', '实体1']` 与 `['原点']`，Chromium 页面轮另覆盖同 `ViewportId` 弹出视图窗口关后经撤销提示重开再查 `ui.inspect` 不卡住）、每进程 Unix 套接字控制口（零 TCP 监听）、`ctl` 新增圆柱体（实体数 1 → 2）与 `file.save_as` 后 `eval` 回读、`engine.script`、CPU 光追 `render.start` / `render.export` 出图、`Ctrl+O` 经门户打开 STEP 并核对完整窗口标题与几何、无处理函数（先观测 `file_picker_busy === true` 后取消登记得 Response 2）与无总线（先匹配 stderr 门户/D-Bus 失败日志）两种不可用情形不挂起、3 秒静止零换帧与干净退出（以及 WebKit 无 worker WebGL 2 干净退出）。候选程序包（`w10/apps-sc3i5-modeling.tgz`）、许可核查与回归记录见 [第三方清单](third-party-programs.md)。

### CADCraft

`craft/cadcraft.env` 钉住 CADCraft `v0.21.0` 的提交 `8c0f7658a3cadea9c9b303bd1cc80b5108328bc6`（`MIT OR Apache-2.0`），应用自身 `Cargo.lock` 钉住 `storytold/craft-libs@8fa4db64`、`storytold/egui@b9770908`、`storytold/winit@a517b384` 与 `storytold/vectorcraft@6b3a6b87`（无外部 `craft-i18n` 仓库，译文在 `crates/ui-egui/src/i18n/`）。与四款办公程序同形，经 `cadcraft-one-program.patch` 将 `cadcraft-cli`、常驻每进程 Unix 域套接字控制口（`$XDG_RUNTIME_DIR/cadcraft/control-<pid>.sock`）与 `ctl` 子命令合入单个 `cadcraft.wasm`（镜像内建 `/usr/bin/cadcraft-cli -> cadcraft` 符号链接），盒里禁用 TCP `--control` 与 `mcp --connect`/`--launch`，以 `opt-level=z`、`lto=fat`、`codegen-units=1`、`CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS+=" -C target-feature=+simd128"` 控体积并启用 Wasm SIMD128。

与走 Glow 的办公程序不同，CADCraft 的画布管线建立在 `egui-wgpu` / `wgpu 30` 之上，配方启用 `CRAFT_WEBGPU=1` 同时编入 `h5box-wgpu` 与 `wgpu/gles` 两条后端，启动时经 `h5box_wgpu::pick` 优先选用浏览器 WebGPU（Chromium），无 WebGPU adapter 时自动回退 WebGL 2（Firefox 与未开 WebGPU 的 Chromium；设 `H5BOX_FORCE_GL=1` 可强制走 GLES），WebKit 因 Worker 内无 GPU 优雅退出。`patch-craft-platform.sh` 按 `winit@a517b384` 自动应用 `winit-0.30-no-kwin-blur.patch` 与 `winit-0.30-wayland-dnd.patch`（`build-craft.sh` 在干净 `wayland-root` 上现编 `libwebgpu.a`，`113,390 B`，sha256 `d27733b8…`）。工作站实编命令（在 `h5box-toolchain-rust:sc3` 镜像里跑，`HOST_CC=/opt/llvm/bin/clang HOST_CXX=/opt/llvm/bin/clang++`）：

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc3 tools/toolchain/run.sh sh -ec '
  tools/toolchain/build-wayland.sh out/wayland
  tools/toolchain/build-gles.sh out/gles
  tools/toolchain/build-dbus.sh out/dbus
  tools/toolchain/build-webgpu.sh out/webgpu
  HOST_CC=/opt/llvm/bin/clang HOST_CXX=/opt/llvm/bin/clang++ \
    tools/toolchain/rust/build-craft.sh tools/toolchain/rust/craft/cadcraft.env out/cadcraft
'
node tools/prepare-wasm.mjs out/cadcraft/cadcraft.wasm demo/apps/cadcraft.wasm
node tools/toolchain/desktop.mjs demo/apps
```

摸底（[craft-gpu.md](craft-gpu.md) 第 2 节）记录的三处渲染与编译问题在 `v0.21.0` 上全部独立成补丁并验证通过：

1. **WebGL 2 模板缓冲空白（`cadcraft-renderer.patch`）——改 `Depth24PlusStencil8` 保留硬件模板裁剪**：上游默认 `stencil_buffer: 8, depth_buffer: 0`（`Stencil8`）在 `wgpu-hal` GLES 后端带 `TEXTURE_BINDING` 时走 `GL_TEXTURE_2D`，而 WebGL 2 上 `GL_STENCIL_INDEX8` 不是纹理格式（仅支持 renderbuffer），导致整窗空白。WALI 上改为 `depth_buffer: 24, stencil_buffer: 8`（`TextureFormat::Depth24PlusStencil8` → `GL_DEPTH24_STENCIL8`），并在 `crates/ui-egui/src/gpu.rs` 为含深度通道的格式补全 `depth_write_enabled: Some(false)` 与 `depth_compare: Some(wgpu::CompareFunction::Always)`（附 `depth_format_from_bits(24, 8)` 与 `gpu.rs` 深度状态单测）。Chromium WebGPU、Chromium GLES（强制）与 Firefox GLES（自动回退）三条通路均以 `stencil=Some(Depth24PlusStencil8)` 完整渲染，且 `Layout1` 多边形裁剪视口（`mview.polygonal` + `mspace`）经默认与 `CADCRAFT_STENCIL=0` 像素差分（差异 < 3%）、`listPrimsInMspace`（`1` 对 `207`）与每帧上传字节减少 `1.85–2.68×` 确证三条通路均走 GPU 模板管线精确裁剪、无需退回 `CADCRAFT_STENCIL=0`。
2. **`egui-wgpu` 默认特性带入 Vulkan（`cadcraft-renderer.patch`）**：根 `Cargo.toml` 改为 `egui-wgpu = { version = "0.37", default-features = false }`，同时去掉 `eframe` 的 `x11`/`accesskit`/`links`，产物 0 个 `wgpu/vulkan` 与 `ash`。
3. **`craft-dwg/build.rs` 条件与 `hidapi`（`cadcraft-craft-dwg-wali-build.patch`、`cadcraft-desktop-services.patch`）**：`craft-dwg` 的 `build.rs` 将 `arch == "wasm32"` 收窄为 `arch == "wasm32" && os != "linux"`，使 WALI 保留 DWG 支持；`hidapi`（SpaceMouse 硬件）在 WALI 上排除。盒内实测 `acadrust`（`MPL-2.0`，未开启 `rayon` 特性）加 `--dwg-worker` 子进程（走 `posix_spawn`，0 个 `SYS_fork`）的 DXF↔DWG 双向往返（`AC1018` / `AC1032` / `.dwt`）与 GUI `app.open` / `app.save` 读写 DWG 全部正常，因此 DWG/DWT 保留进默认产物、`cadcraft.desktop` 的 `MimeType` 与选择框筛选。
4. **关于两份其他分支的 `wgpu-hal 30` 补丁**：① 三维建模使用的 `wgpu-hal-30-gles-is-webgl.patch`（规避 `@invariant @builtin(position)` 在 WebGL 2 生成 `invariant gl_FragCoord;`），CAD 的画布着色器不含 `@invariant`，在 Chromium GLES 与 Firefox WebGL 2 上均实测正常，**不需要**该补丁；② 图像编辑分支记录的 `wgpu-hal 30` GLES 后端在 WALI 上将 `device.poll(Wait { timeout: None })` 截断为约 2.147 s 的问题（共用修复 `wgpu-hal-30-wali-fence-wait.patch` 在图像编辑分支），本分支未引入该补丁，且在 Firefox 155 GLES 端到端测试（含 `Layout1` 读回与像素差分）及两遍基准实测中**未碰到**等 GPU 超时或读回失败。
5. **打印预览 `Print...`**：`Plot Preview` 对话框内的 `Print...` 按钮回返进程内 `Plot` 对话框并经门户另存为写出 PDF/图像（不依赖系统打印假脱机服务），在盒内可正常使用。

补丁清单（8 份工作区补丁 + 11 份 vendor 补丁，其中新增 2 份共用 WALI `craft-libs` 补丁与 1 份 CAD 专用 `craft-dwg` 补丁，另由 `patch-craft-platform.sh` 自动应用 `winit-0.30-no-kwin-blur.patch` 与 `winit-0.30-wayland-dnd.patch`，全部通过 `--fuzz=0` 验证）：

- **`cadcraft-renderer.patch`**：启用 `h5box-wgpu` + `wgpu/gles` 双后端与 `h5box_wgpu::pick`，`egui-wgpu` 设 `default-features = false`，WALI 上启用 `Depth24PlusStencil8` 并修补 `gpu.rs` 深度状态（带宿主单测）。
- **`cadcraft-no-extra-codecs.patch`**：以 `image`（`png`/`jpeg`/`bmp`/`tiff`）+ `png 0.18` 替换 `craft-image-codecs`（去掉 EXR/DDS/JPEG XL/QOI 等 11 个冷门编解码器、IJG `jpeg-encoder` 与 `rayon` 线程池）；配合 `CRAFT_SKIP_BROWSER_CFG` 让 `crates/render` 走单线程分支。
- **`cadcraft-desktop-services.patch`**：WALI 上去掉 `craft-update`（连同 `ureq`/`rustls`/`ring`/根证书）、`hidapi` 与 SpaceMouse 菜单、19 份非中英文界面 `.tsv`、`zbus` 及 3 条主题/动画轮询线程、`fault::install_report_hook` 与阻塞 `MessageDialog`；门户打开/另存为选择框改为后台线程调用 `rfd`（经 `libdbus-1` 到桌面门户），避免阻塞界面渲染，并修复 `exchange.rs` 同 tick 内取消后紧接着重开对话框的逻辑（带单测）。
- **`cadcraft-fonts-h5box.patch`**：`CRAFT_FONTCONFIG=0`，UI 界面中文与图纸 TTF/OTF 缺字回退均优先命中 `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf`，不调用 `fc-match`。图纸 SHX 字体走纯 Rust `craft-shx`（按 `FONTMAP` → 当前图纸目录 → 选项字体目录 → `CADCRAFT_SHXPATH` 查找，缺省回退内置单线字库 `CADCraft Stroke` 及系统 TTF/OTF；经核 `crates/fonts/src/stroke.rs@8c0f7658` 文件头声明原创且为 4×6 整数网格手工表，上游提交史 `d9ab00c5..8c0f7658` 均由 CADCraft 仓库内编写，未取自 Hershey 或 LibreCAD `.lff`，详见 [第三方清单](third-party-programs.md)）。
- **`cadcraft-brand.patch`**：中英文界面名与动态窗口标题统一为 `CAD`（`"{title}{mark} — CAD"` / `"CAD"`），去掉工具栏“分享”按钮、上游外链、`credits.rs` 与 `egui_extras`，重写“关于”并增加内置开源许可页，补齐 `Units`/`Plot Preview`/`autosave` 与 `fault.rs`（10 条）的国际化包装；窗口图标由 `CRAFT_STAGE_FILES` 换为自绘蓝紫配色 `tools/toolchain/desktop/cadcraft-256.png`，桌面条目与图标为自绘 `cadcraft.{desktop,svg}`（`check-upstream-icons.py` 核对 0 命中上游图标）。
- **`cadcraft-one-program.patch`**：合入 `cadcraft-cli` 与每进程 Unix 套接字控制口 + `ctl` 子命令（`--list`、`--pid`、`--out`；详见 [craft-onebin.md](craft-onebin.md)）；WALI 上拒绝 TCP `--control`（退出码 2）、忽略 `CADCRAFT_CONTROL_PORT`、拒绝 `mcp --connect`/`--launch`；`--help` 与报错不指向镜像里没有的文档，`ctl --help` 写明用 `control.methods` / `engine.commands` / `cadcraft commands` 查命令清单，`ctl` 可把 CAD 命令名、别名与 `ui.*` 直接作为 `<method>` 调用。
- **`cadcraft-box-frame.patch`**：WALI 上一律强制由盒子画标题栏与窗框（`with_decorations(true)`、`integrated_titlebar = false`）。
- **`cadcraft-i18n-zh.patch`**：补齐 `v0.21.0` 简体中文 701 条缺口（含 `fault.rs` 10 条），宿主单测 `i18n::tests::translation_gaps` 输出 `zh: nothing missing`，默认 `Preference::Auto` 跟随系统 `LANG`（`zh_TW` 映简体中文、`de_DE`/`ko_KR` 回退英文）。
- **vendor 补丁**：复用 8 份既有补丁（`rfd-0.17-no-zenity`、`rfd-0.17-wali-portal`、`craft-theme-default-name`、`craft-ui-shell-no-wgpu-x11`、`craft-ui-contract-no-fc-match`、`craft-ui-contract-dialog-focus`、`pdfcraft-craft-ui-contract-cjk`（现由 PdfCraft 与 CADCraft 共用）、`craft-window-no-gsettings`），新增 2 份共用 WALI 补丁（`craft-window-no-x11.patch` 与 `craft-platform-no-zbus.patch`，后者裁剪 `zbus` 异步栈与 25 个传递 crate）及 1 份 CAD 专用补丁（`cadcraft-craft-dwg-wali-build.patch`）。

工作站 `h5box-toolchain-rust:sc3`（16 核，`rustc 1.102.0-nightly 5df8c02af`、LLVM 23.1.5，干净构建约 3m）实编结果：普通依赖由摸底的 445 个缩至 **358** 个（含 `+simd128` 启用的 `simdutf8 0.1.5`；0 个 `wgpu/vulkan`、`ash`、`hidapi`、`ureq`、`rustls`、`ring`、`zbus`、`rayon`、`x11rb`、`craft-image-codecs`、`jpeg-encoder`、`egui_extras`、`fontconfig`、`accesskit_winit`、`atspi`），**0 个 `wali.SYS_fork`/`SYS_vfork`/`SYS_clone` 导入**，`prepare-wasm.mjs`（不加 `-O`）仅在 48,238 处循环插信号检查、不走 Asyncify，耗时 10.1 秒：

| 产物 | 字节 | GNU `gzip -6` | GNU `gzip -9` | `brotli -11` | 函数 / 导入 |
| --- | ---: | ---: | ---: | ---: | --- |
| 摸底未精简对照（`docs/craft-gpu.md`，预处理，445 crate） | 38,469,608（36.69 MiB） | — | 14,451,326（13.78 MiB） | — | — / 175 |
| 本轮未精简基线对照（预处理，444 crate） | 38,787,717（36.99 MiB） | — | 14,552,189（13.88 MiB） | — | — / 175 |
| **当前默认（`apps-sc3n-cad`）** `cadcraft.raw.wasm` | 43,284,245（41.28 MiB） | 14,562,923 | 14,491,368（13.82 MiB） | 10,425,409（9.94 MiB） | 63,684 / 173 |
| **当前默认（`apps-sc3n-cad`）** `cadcraft.wasm` | **32,772,693（31.25 MiB）** | **13,044,872** | **13,004,224（12.40 MiB）** | **9,528,121（9.09 MiB）** | **63,684 / 175** |

注：导入数按 `WebAssembly.Module.imports` 计（链接后 173 个 `wali.*`；预处理后 175 个 = 173 个 `wali.*` + 2 个 `h5box.signal_*`，其中子进程创建走 `SYS_h5box_spawn`，0 个 `fork`/`vfork`/`clone`）。相对未精简基线，链接原始净省 **−7.18 MiB**（−7,529,680 B），预处理后净省 **−5.74 MiB**（−6,015,024 B），`gzip -9` 净省 **−1.48 MiB**（−1,547,965 B）。精简归属估算与三项拿不准的保留项（均按 `gzip -9` 估算）：

| 类别 | 项目 | 对应补丁 / 说明 | `gzip -9` 省下（估算） |
| --- | --- | --- | ---: |
| 已删 | `craft-image-codecs`（11 种冷门解码器 + IJG `jpeg-encoder` + `rayon` 线程池） | `cadcraft-no-extra-codecs.patch` + `CRAFT_SKIP_BROWSER_CFG` | ~390–460 KiB |
| 已删 | 19 份非中英文界面 `.tsv`（1,465 KiB `.data` 资产） | `cadcraft-desktop-services.patch` | 428 KiB |
| 已删 | `craft-update` 自更新 + `ureq`/`rustls`/`ring`/根证书（518 KiB） | `cadcraft-desktop-services.patch` | ~356 KiB |
| 已删 | `zbus` + 25 个异步传递 crate 与 3 条轮询线程 | `craft-platform-no-zbus.patch` + `cadcraft-desktop-services.patch` | ~134 KiB |
| 已删 | `craft-window` 的 X11 `x11rb`、`gsettings`、`hidapi`（SpaceMouse）、`egui_extras`/`credits` | `craft-window-no-{x11,gsettings}.patch`、`cadcraft-{brand,desktop-services}.patch` | ~25 KiB |
| 已删 / 抵消 | 单态化连带收缩（~205 KiB）减去新增合一 CLI/`ctl`/MCP/701 条简中/DND（+~59 KiB） | `cadcraft-{one-program,i18n-zh}.patch`、`winit-0.30-wayland-dnd.patch` | ~146 KiB 净省 |
| 保留（待定） | **PDF 导入**（`hayro-*` + `vello_cpu` + 14 份 Foxit PFB + `cmaps.brotli`） | 删掉可再省近 0.9 MiB 并去掉 16 份 BSD-3/CC0 资产 | 预计可省 ~890 KiB |
| 保留（待定） | **DWG 读写**（`acadrust` `MPL-2.0` + `craft-dwg`） | 盒内 DWG/DWT 读写正常，核心 CAD 格式，建议保留 | 预计可省 ~920 KiB |
| 保留（待定） | **egui 内嵌 Emoji 字体**（`NotoEmoji-Regular.ttf` + `emoji-icon-font.ttf`，726 KiB） | 随 `egui/default_fonts` 带入，CAD 界面基本不需大号 Emoji | 预计可省 457 KiB |

盒内实测（空闲工作站，`loadavg 1.23`，经 `with-lock.mjs` 独占运行，两遍交换次序：`chromium-webgpu` → `chromium-gles` → `firefox-gles` 与逆序，`LANG=zh_CN.UTF-8`，上游 `examples/apartment.dxf` `48,769 B` / `47.6 KiB` / 331 图元及其转换出的 `apartment.dwg`，三条通路均开启 `Depth24PlusStencil8` 硬件模板裁剪）：

| 通路 | 点图标冷首帧 (ms) | 开 DXF / GUI 开 DWG (ms) | 热启动首帧 (ms) | 缩放平移间隔 (ms) / 命令/帧 | `Layout1` MSPACE 平移 GPU 模板 vs CPU `PolyClip` (ms / 命令 / 字节/帧) | 静置 10 秒换帧 | 峰值内存（进程 / 含 worker 整盒）/ 线程 |
| --- | ---: | ---: | ---: | --- | --- | ---: | --- |
| **Chromium 153 WebGPU**（SwiftShader） | 722.6–772.7 | 67.7–73.5 / 222.5–244.2 | 443.4–572.6 | 49.38–50.91 / 273 | GPU: **65.27–67.21** / 277–278 / **7.5–7.6 KiB** (`prims=1`)<br>CPU: 66.82–68.16 / 256 / 20.2 KiB (`prims=207`) | **0** | 37.5 / 52.0–52.4 MiB / 4（启动 2） |
| **Chromium 153 GLES**（强制 `H5BOX_FORCE_GL`） | 596.5–623.7 | 163.3–186.9 / 250.3–276.6 | 290.1–311.4 | 59.95–77.28 / 1,073–1,074 | GPU: **77.30–86.83** / 1,123–1,128 / **16.4 KiB** (`prims=1`)<br>CPU: 77.49–77.70 / 1,008–1,011 / 34.5–34.6 KiB (`prims=207`) | **0** | 38.7–38.9 / 53.2–53.9 MiB / 4（启动 2–3） |
| **Firefox 155 GLES**（自动回退 WebGL 2） | 391.9–497.9 | 187.9–212.8 / 256.1–273.8 | 285.5–331.9 | 32.23–32.74 / 1,072 | GPU: **40.38–43.57** / 1,123 / **16.2 KiB** (`prims=1`)<br>CPU: 41.83–42.76 / 1,002 / 29.7–30.5 KiB (`prims=207`) | **0** | 38.8 / 50.9–53.0 MiB / 4（启动 2） |
| **WebKit 26.6** | 起不来（退出码 1，`FailedToCreateSurfaceForAnyBackend`） | — | — | — | — | — | — |

注：同一后端下开启 `Depth24PlusStencil8` 硬件模板裁剪时，**命令数不会下降**（WebGPU `256 → 277–278`、Chromium GLES `1,008–1,011 → 1,123–1,128`、Firefox GLES `1,002 → 1,123`）——[craft-gpu.md](craft-gpu.md) 第 2.3 节记录的 `253` 对 `983` 是 WebGPU 与 GLES **跨后端**的差别，并非同一后端下 GPU 与 CPU 裁剪的差别；同一后端内 GPU 模板需要额外提交模板遮罩 pass（`Stencil::Mask`）与视口内模型绘制 pass（`Stencil::Inside`）的管线/模板状态切换命令，因此命令数略升。确证模板管线在用的实据是同轮对比中的三项实测：`listPrimsInMspace` 由 `207` 降至 `1`（跳过 CPU `PolyClip` 展开）、每帧发往 GPU 环的上传字节减少 **1.85–2.68 倍**（WebGPU `20.2 → 7.5–7.6 KiB`、Chromium GLES `34.5–34.6 → 16.4 KiB`、Firefox GLES `29.7–30.5 → 16.2 KiB`），以及默认与 `CADCRAFT_STENCIL=0` 截图在五边形边界内外的像素差分 < 3%。与 [craft-gpu.md](craft-gpu.md) 摸底相比（不同主机负载、`libwebgpu.a` 版本与画布高度，仅作参考），启动线程由 9–10 条降至 **2–3 条**（GUI 开 DWG 时主进程峰值 **4 条**，整盒含 `--dwg-worker` 峰值线性内存 **50.9–53.9 MiB**），静置 10 秒三条通路均为 **0 换帧**。

盒内桌面中文实机截图（Chromium WebGPU、`lang: 'zh-CN'`、1280×800）：[cadcraft-model.png](cadcraft-model.png)（模型空间、完整中文界面与蓝紫配色 CAD 图标）、[cadcraft-layout.png](cadcraft-layout.png)（`Layout1` 五边形硬件模板裁剪视口与 `MSPACE`）、[cadcraft-portal-save.png](cadcraft-portal-save.png)（桌面门户“另存为”，可见 `图形 (DWG)` 筛选与 `apartment.dwg`）。集成测试 `tests/integration/cadcraft.test.ts` 与端到端测试 `tests/e2e/steps/99-display-cadcraft.mjs` 覆盖 CLI/DWG（`AC1018`/`AC1032` 双向往返）与 `.dwt` 往返、`12+2` 编辑保存读回、导出 SVG/PDF 经 `cadcraft-cli info` 读回与 PNG IHDR 校验、Chromium WebGPU（页内/frame 精确日志确证）、Chromium 强制 GLES（带 WebGPU 开关下由 `H5BOX_FORCE_GL=1` 强制走 GL）、Firefox 自动回退 WebGL 2（页内/frame 精确匹配无 adapter 回退原因）、WebKit 无 GPU 精确错误链退出、中文界面与多语回退、`Layout1` 硬件模板与 `CADCRAFT_STENCIL=0` 像素差分、GUI 开 DWG/DWT（核对 `drawing.inspect` 实体数与 `box.audit` 中 `--dwg-worker` 子进程 `exec`）与保存、真实门户选择与取消后单次重开（无重试循环）、`Response(2)`（核对页面侧请求计数与重开）/无总线（核对 `cadcraft.log` D-Bus 连接失败与重开）不挂起、直接读 `/proc/net/tcp{,6}` 零监听、静止 10 秒零换帧与零控制台报错。程序包（`w10/apps-sc3n-cad.tgz`）、许可核查与整套回归记录见 [第三方清单](third-party-programs.md)。

下次重编 CADCraft 时一并做：关于框的版权行从 `LICENSE-MIT` 读出首行，不写死（`cadcraft-brand.patch:191`）；depth 位数的选择（`cadcraft-renderer.patch:71`）抽成函数，测 `stencil` 为 0 与 8 两种。

### PhotoCraft

`craft/photocraft.env` 钉住 PhotoCraft `v0.23.1` 的提交 `45066c48292e92229ada3459a83453439514c83d`（`MIT OR Apache-2.0`），外部翻译仓库 `craft-i18n` 由源码中的 `craft-i18n.rev` 钉住 `e02939ef009218e81c44e8ec001fbb7603461de4`，应用自身的 `Cargo.lock` 钉住 `storytold/craft-libs@6e03f65b`（及 `b8f7d93b`）、`storytold/egui@6d518fc7`、`storytold/winit@a517b384` 与 `storytold/winprint.rs@64e7afd4`。与 GridCraft、DeckCraft、PdfCraft 同形，经 `photocraft-one-program.patch` 将 `photocraft-cli`、常驻每进程 Unix 域套接字控制通道（`$XDG_RUNTIME_DIR/photocraft/control-<pid>.sock`）与 `ctl` 子命令合入单个 `photocraft.wasm`（镜像内建 `/usr/bin/photocraft-cli -> photocraft` 符号链接），盒里禁用 TCP `--control`，以 `opt-level=z`、`lto=fat`、`codegen-units=1` 控体积。

与前四个办公程序不同，PhotoCraft 的画布与滤镜直接依赖 `wgpu`（`eframe` 开 `wgpu` 渲染器）：构建时设置 `CRAFT_WEBGPU=1`（`build-craft.sh` 同步暂存 `h5box-wgpu`、向 `CRAFT_CFG_CRATES` 追加 `wgpu`/`wgpu-core`/`wgpu-hal`/`wgpu-types` 并链 `-lwebgpu`），同时开启 `wgpu` 的 `webgpu` 与 `gles` 两条后端，运行时经 `h5box_wgpu::pick` 优先选 WebGPU（Chromium），拿不到 adapter 自动退 GLES / WebGL 2（Firefox），亦支持 `H5BOX_FORCE_GL=1` 强制退 GLES。上游遇到 `DeviceType::Cpu`（软件渲染器）时跳过 GPU 画布的保护原样保留；真显卡上 Chromium 自动走 WebGPU、Firefox 自动退 WebGL 2，无头容器的软件渲染测试与量数则通过 `PHOTOCRAFT_FORCE_GPU=1` 覆盖。

实编命令（在 `h5box-toolchain-rust:sc3` 镜像里跑，`HOST_CC=/opt/llvm/bin/clang HOST_CXX=/opt/llvm/bin/clang++`，先准备 Wayland、GLES 与 WebGPU 静态库）：

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc3 tools/toolchain/run.sh sh -ec '
  tools/toolchain/build-wayland.sh out/wayland
  tools/toolchain/build-gles.sh out/gles
  tools/toolchain/build-webgpu.sh out/webgpu
  HOST_CC=/opt/llvm/bin/clang HOST_CXX=/opt/llvm/bin/clang++ \
    tools/toolchain/rust/build-craft.sh tools/toolchain/rust/craft/photocraft.env out/photocraft
'
node tools/prepare-wasm.mjs out/photocraft/photocraft.wasm demo/apps/photocraft.wasm
node tools/toolchain/desktop.mjs demo/apps
```

配方 `tools/toolchain/rust/craft/photocraft.env` 复用主干统一后的 `build-craft.sh`（`CRAFT_WEBGPU=1`、`CRAFT_CFG_CRATES+=(sysinfo)`、`PHOTOCRAFT_BUILD_SHA` 钉至上游提交 `45066c48...`；`rustix-1.1-wali-syscall.patch` 与 `winit-0.30-wayland-dnd.patch` 由脚本自动覆盖 `rustix-1.1.5` 与 `winit@a517b384`，`libwebgpu.a` 由 `build-webgpu.sh` 从仓库 `tools/toolchain/webgpu/wgpu.c` 现编为 `113,390 B`，sha256 `d27733b8...`）。补丁清单（共 12 份 PhotoCraft 专用工作区/译文补丁 + 1 份版本化 vendor 补丁 `craft-print-no-spool-6e03f65b.patch` + 复用 5 份通用 vendor 补丁，全部通过 `--fuzz=0`；除取依赖前引入 `h5box-wgpu`/`photocraft-cli`/`base64` 外不动锁文件）：

- **`photocraft-h5box-wgpu-dep.patch`**（取依赖前）：在 `apps/photocraft/Cargo.toml` 与 `Cargo.lock` 接入 `photocraft-cli`（`default-features = false`）、`photocraft-gpu`、`wgpu`、`h5box-wgpu`、`pollster = "0.4"` 与 `base64 = "0.23"`。
- **`photocraft-renderer.patch`**：WALI 上 `eframe` 切至 `wgpu_no_default_features` + `wayland`，去掉 `accesskit`、`x11`、`wayland-csd-adwaita-notitle`；经 `h5box_wgpu::pick` 优先 WebGPU、拿不到退 GLES，支持 `H5BOX_FORCE_GL=1` 并将选定适配器写入 `gpu_startup` 哨兵；保留上游 `DeviceType::Cpu` 保护与 `crates/gpu/src/health.rs` 原样（WALI GLES 2.147 秒无上限栅栏截断已统一由 `wgpu-hal-30-wali-fence-wait.patch` 在 `wgpu-hal` 层解决，见上文 `wgpu 与 winit` 坑 4），支持 `PHOTOCRAFT_FORCE_GPU=1` 供测试与量数。
- **`photocraft-cgroup-wali.patch`**（摸底修复）：`crates/raster/src/memory/system.rs` 的 `cgroup_limits()` 拆为 WALI / 非 WALI 双 `cfg` 函数，WALI 上读不到 `/proc/self/cgroup` 时直接返回 `CgroupLimits::NotConstrained`，避免把空闲内存误判为 0 字节而拒开图片。
- **`photocraft-cameraraw-webgl2.patch`**（摸底修复）：将 `crates/gpu/src/camera_raw_tone.wgsl` 中 5 处 `select(vec4<u32>, ...)` 改写为位掩码与算术运算（`vec4<u32>(cond)` 与 `select_u4`），解决 Naga GLSL 后端在 WebGL 2 上编不过、Camera Raw 预览退回 CPU 的问题；盒内 Chromium（WebGPU）与 Firefox（WebGL 2）同参数 GPU 显影逐像素核对：画布内 MAD `0.225/255`、最大单通道差 `2`、`100.00%` 像素误差 ≤ 2、PSNR `54.57 dB`，全窗口 `1280×730` MAD `0.193/255`、最大单通道差 `5`、`100.00%` 像素误差 ≤ 2、PSNR `55.25 dB`。另经逐文件核查，上游 4 份 `.wgsl` 与 `shaders.rs` 中 3 份内联 WGSL 着色器均未使用 `@invariant` 或 multiview，且三维建模所用的 `wgpu-hal-30-gles-is-webgl.patch` 不处理 Naga GLSL 对 `select(vec4<u32>, ...)` 的生成缺陷，故 PhotoCraft 不需要引入该补丁。
- **`photocraft-desktop-services.patch`**：WALI 上停用 `craft-update`、联网、外链、单实例 TCP、`--safe-gpu` 子进程重启、`gsettings`/`ldconfig`/`nvidia-smi`/X11/打印/数位板，并在 `Cargo.toml` 中按目标条件剔出 `craft-update`、`ureq`、`rustls`、`ring`、`photocraft-ipp`、`plist`、`open`、`photocraft-tablet`；**保留** `arboard`（`wayland-data-control`）与 `wl-clipboard-rs` 系统图片剪贴板（与 PdfCraft、GridCraft 一致：盒内经 Wayland `ext_data_control_v1` 读写图片剪贴板，盒外到宿主机系统剪贴板由桌面外壳与嵌入方 API 管，不引入任何 `fork`）；打开/另存为经 portal 走桌面选择框（`portal_save.rs` 对响应码 2 返回 `Unavailable`；PhotoCraft 无内置文件选择框回退，portal 不可用时在状态栏报错而不卡死）。
- **`craft-print-no-spool-6e03f65b.patch`**（vendor `craft-print-0.1.0`，对应 `craft-libs@6e03f65b`）：恢复 `not(target_arch = "wasm32")` 条件，去掉 `lpstat`/`lpoptions`/`lp`。
- **`photocraft-fonts-h5box.patch`**：`CRAFT_FONTCONFIG=0`，停用 `fc-match`/`fc-list`，界面简中优先读 `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf`。
- **`photocraft-size.patch`**：WALI 上关闭 `crates/text` 的 `parley/complex-scripts`（保留 `rayon`），由 LTO 剔除 3.63 MiB 的 `icu_segmenter_data` 词典数据（`photocraft.map` 中占 `0 B`）。
- **`photocraft-brand.patch`**：界面与窗口标题中英文统一为 `图像编辑` / `Image Editor`，清理英文提示中的上游品牌名，在 `SHELL_COMMANDS`、`menus/items.rs` 与 `links::COMMANDS` 中彻底移除 `help.discord`/`help.website`/`help.artcraftWebsite`/`help.github`/`help.reportIssue`，重写“关于”并内置纯文本开源许可页；窗口图标经 `CRAFT_STAGE_FILES` 换为自绘 `tools/toolchain/desktop/photocraft-256.png`（由 `photocraft.svg` 经 `resvg` 渲染），`tools/release/check-upstream-icons.py` 对 `assets/app-icon/`（14 项）与 `docs/brand/`（9 项）均核查 `0` 残留；桌面条目 `tools/toolchain/desktop/photocraft.desktop` 仅认领外壳预览不了的 27 项扩展名（25 个 MIME），含 17 项专业位图/工程（`pcraft`/`psd`/`psb`/`tif`/`tiff`/`tga`/`exr`/`qoi`/`pnm`/`pbm`/`pgm`/`ppm`/`ora`/`kra`/`krz`/`pdn`/`hdr`）及 `crates/raw` 真能解出完整传感器像素的 **10 种相机 RAW**（`dng`/`cr2`/`nef`/`nrw`/`arw`/`pef`/`rw2`/`raf`/`3fr`/`fff`；已核对解码实现裁去仅退回内嵌 JPEG 预览的 `cr3`/`srf`/`sr2`/`orf`），不认领外壳可预览的常见位图与仅支持编码的 `jxl`。**HEIF 取舍**：上游桌面正式版在 `apps/photocraft/Cargo.toml:11-13` 默认启用 `heif` 特性，本配方为控制体量与依赖未开启 `heif`，故盒内不能打开 `.heic`/`.heif`。
- **`photocraft-box-frame.patch`**：WALI 上窗框固定交由盒子绘制（`decorated = true`，不画自绘窗口按钮）。
- **`photocraft-one-program.patch`**：合入 `photocraft-cli`（WALI 去掉 `mcp`/`serve` 及 `rmcp`/`tokio`/`schemars`，传入 `mcp`/`serve`/`help` 时报错并退出码 2）、每进程 Unix 域套接字控制口（`ConnectionLimiter` 16 连接上限、`take(4 MiB + 1).read_until` 有界读行、60 s 读超时、坏 UTF-8/坏 JSON/缺 `method` 立即断开、原地命令名派发，不再另建请求）与 `ctl` 子命令（仅在 `ECONNREFUSED` 且 `/proc/<pid>` 不在时删陈旧套接字、进程仍在时退避重试；`--list` 空窗口输出 stderr 提示；`base64` 0.23 解码；隐藏 `--new-instance` 与 `--automation-*-root`；拒绝 TCP `--control`；`--help` 不指向镜像外文档，`ctl --help` 写明查方法与命令清单的方式）。注意：WALI 上 `automation` 路径不套上游工作区白名单（Unix 套接字仅限盒内本用户，与盒内文件隔离模型一致）。
- **`photocraft-memory.patch`**：WALI 上将 `rayon_init_threads(1..=4)` 推迟到 CLI/`ctl`/标志派发之后（CLI 仅对并行子命令 `convert`/`run`/`batch`/`droplet` 初始化）、GPU 合成器构建线程设为 1、9 处按核心数扩展的局部线程池（`texels`、`scratch_file`、`io/pixels`、`codecs/png`、`format/store`、`psd/compression`、`compose/effects/{blur,distance}`、`vector/feather`）上限由 16–32 收紧至 4（`scratch_file` 上限 3，即至多 2 个额外读句柄），并调低光栅暂存预算（128 MiB / 下限 32 MiB）、效果/堆叠缓存（128 MiB）与画笔缓存（32 MiB）；恢复上游默认的 `history_states = 50` 与 `memory_usage_mb = DEFAULT_MEMORY_USAGE_MB`（保留 32 位 1,536 MiB 封顶）；`malloc_tuning::apply()` 在 musl/WALI 上本身即为空操作。
- **`photocraft-i18n-zh-hans.patch`**（`CRAFT_I18N_PATCHES`）：按 `(src.lower(), ctx, src)` 排序增补 1,089 条简中词条、删去 19 条无用品牌旧行并校对术语（`Blade Curvature`→`叶片弯度`、统一`许可：`）；**简中统计口径**：使用上游自带 `cargo xtask i18n-report --locale zh-hans`（PhotoCraft 无 `translation_gaps_report`），其 `source_keys()` 从 `crates/ui-egui/src` 与 `crates/engine/src` 提取 `tl!()`、`trn()`（计入 `@plural`）、`menu_catalog.rs`、`menus.rs` 与 `CommandSpec` 标签，实测 `zh-hans: 2523/2523 (100.00%), kept=27, zh-hans: none missing`（0 条目录校验错误；`de` 的 2,906 行与 `zh-hans` 的 3,680 行多出动态 `tr()` 键、上下文键与历史词条；`smart_svg_ui.rs` 用文件内 `fn tr(&str)` 不计入分母且 WALI 已禁用外部 SVG 编辑器）。默认语言走上游 `crates/ui-egui/src/i18n/system.rs` 的 `system_lang()`（经 `sys_locale::get_locales()` 读 `LANG`/`LC_*`）：盒内实测 `LANG=zh_CN.UTF-8` 显示简中与标题 `图像编辑`，`LANG=C.UTF-8` 显示英文与 `Image Editor`，`LANG=zh_TW.UTF-8` 因只带 `zh-hans` 目录退回英文并显示 `Image Editor`。
- **复用通用 vendor 补丁**：`rfd-0.17-no-zenity.patch`、`rfd-0.17-wali-portal.patch`、`zbus-5.19-no-spawn.patch`、`wgpu-hal-30-wali-fence-wait.patch`（`wgpu-hal-30.0.1`）、`pdfcraft-rustix-1.1-statx.patch`（`rustix-1.1.5`；该补丁目前由 PdfCraft 与 PhotoCraft 共用，保留现名待主会话统一去前缀改名）。
- **遥测与崩溃上报审计**：通扫上游工作区源码 0 处遥测、Sentry、Crashpad 或网络崩溃上报；仅有本地 panic hook（`apps/photocraft/src/crash_guard.rs` 写入本地 `~/.config/photocraft/logs/photocraft.log` 并以 `catch_unwind` 保护打开的文档）与本地启动哨兵 `gpu-starting.json`，联网自更新（`craft-update`）与外链提单（`help.reportIssue`）已全部编掉。

`h5box-toolchain-rust:sc3`（16 核）实编（`crates.txt` 共 **442** 个依赖，含恢复系统剪贴板带回的 `arboard`/`wl-clipboard-rs`/`x11rb`；零 `craft-update`、`ureq`、`rustls`、`ring`、`rmcp`、`tokio`、`schemars`、`photocraft-ipp`、`plist`、`open`、`photocraft-tablet`；**0 个 `wali.SYS_fork`/`SYS_vfork`/`SYS_clone`/`SYS_h5box_spawn` 导入**，`prepare-wasm.mjs` 在 62,034 处循环插信号检查、不走 Asyncify，耗时 13.1 秒）：

| 产物 | 字节 | GNU `gzip -n -6` | GNU `gzip -n -9` | `brotli -11` | 导入 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 基线对照（摸底补丁，未合入 CLI，预处理后） | 49,083,802（46.81 MiB） | — | 19,901,862（18.98 MiB） | — | 176 |
| **当前默认（`apps-sc3o-photo`）** `photocraft.raw.wasm` | 56,922,630（54.29 MiB） | 18,700,837（17.83 MiB） | 18,623,257（17.76 MiB） | — | 174 |
| **当前默认（`apps-sc3o-photo`）** `photocraft.wasm` | **43,886,831（41.85 MiB）** | **16,913,948（16.13 MiB）** | **16,861,253（16.08 MiB）** | **12,770,007（12.18 MiB）** | **176** |

注：恢复 `arboard` + `wl-clipboard-rs` + `x11rb` 系统剪贴板（连同 `ctl` 与 `base64` 修订）较首轮无剪贴板版净增 `+0.35 MiB`（`gzip -n -6` `+0.13 MiB`）；本轮合入 `winit-0.30-wayland-dnd.patch`、现编 `libwebgpu.a` 并改由逐片加解锁版 `wgpu-hal-30-wali-fence-wait.patch` 处理 GLES 栅栏等待后，预处理产物较摸底基线减少 **4.96 MiB（−10.6%）**，`gzip -9` 减少 **2.90 MiB（−15.3%）**。

暂保留的可选大块（按 `wasm-ld --Map` 原始占比，**本轮全部保留**，供后续按需裁剪）：

| 可选大块 | 涉及 crate / 资源 | 原始占比（link map） | 关闭影响与建议 |
| --- | --- | ---: | --- |
| RAW + JPEG XL | `photocraft_raw` (0.203 MiB) + `jxl_*` (0.544 MiB) + `brotli` 字典 (0.117 MiB) | **~0.86 MiB** | 关闭后不能直接打开相机 RAW / 导出 `.jxl`；视定位决定 |
| Wasm 插件宿主 | `photocraft_plugins` (0.050 MiB) + `wasmi*` (0.567 MiB) + `wasmparser` (0.250 MiB) | **~0.87 MiB** | 盒内无插件商店，较适合默认关闭 |
| PDF 导入栅格化 | `craft_pdf` + `hayro*`（含 Foxit 14 字体与 CMap） | **~0.85 MiB** | 关闭后不能把 PDF 当图片导入（盒内已有独立“PDF”程序） |
| 滤镜算法与人脸液化 | `photocraft_algo` (0.860 MiB) + `libfacedetection.bin` (0.102 MiB) | **~0.96 MiB** | 核心滤镜功能，建议保留 |
| PSD / Affinity 格式 | `photocraft_psd` (0.176 MiB) + `photocraft_affinity` (0.079 MiB) | **~0.26 MiB** | 专业工程格式，建议保留 |
| 英文拼写词典 | `assets/dict/en_US-scowl-50.txt.gz` | **0.209 MiB** | 文字图层英文拼写检查，可按需关闭 |

盒内实测（`h5box-playwright:1.63-all`，`LANG=zh_CN.UTF-8`，软件渲染下加 `PHOTOCRAFT_FORCE_GPU=1` 走真 GPU 路径；空闲时两轮交换浏览器顺序——第 1 轮 Chromium → Firefox，第 2 轮 Firefox → Chromium；10 MP 样本 `great-wave.jpg` 取自上游 `docs/images/multi-channel-editing/great-wave.jpg` 3859×2594，24 MP 样本 `photo-24mp.jpg` 6000×4000 / 3,906,211 B 由其经 `ffmpeg -loglevel error -y -i great-wave.jpg -vf scale=6000:4000:flags=lanczos -q:v 4 photo-24mp.jpg` 生成并另起干净进程独立量峰值；复现脚本见 `prototypes/craft-gpu/photocraft/bench-final.mjs` 与 `bench-cli-caps.mjs`）：

| 浏览器（后端） | 点图标到首帧（ms） | 开 10 MP（ms） | 10 MP 缩放平移帧间隔 / GPU Worker 忙（ms） | Camera Raw GPU 显影（ms） | 静止 10 秒换帧 | 10 MP 峰值内存 / 线程 | 24 MP 峰值内存 / 线程 |
| --- | ---: | ---: | --- | ---: | ---: | --- | --- |
| Chromium 153（WebGPU） | 721.9 / 784.4 | 3,154.1 / 2,973.0 | 44.0–51.4 / 0.5–0.6（756 命令/帧） | 2,458 / 2,458 | 0 / 0 | 248–250 MiB / 19–20 | 334–346 MiB / 15–25 |
| Firefox 155（WebGL 2） | 779.4 / 797.7 | 1,101.2 / 820.9 | 26.3–27.1 / 18.5–19.0（3,186–3,187 命令/帧） | 608 / 346 | 0 / 0 | 166 MiB / 9 | 255 MiB / 11 |

内存与局部线程池单项对照（两份单变量变体均以正式 `photocraft.env` 为底，仅撤回 `photocraft-memory.patch` 对应 hunk）：① **`photocraft-nothreadcap.wasm`**（仅撤回 `photocraft-memory.patch` 中 9 处局部线程池上限 hunk：`crates/codecs/src/codecs/png.rs`、`crates/compose/src/effects/{blur,distance}.rs`、`crates/format/src/store.rs`、`crates/io/src/pixels.rs`、`crates/psd/src/compression.rs`、`crates/raster/src/scratch_file.rs`、`crates/ui-egui/src/canvas/gpu_canvas/texels.rs`、`crates/vector/src/feather.rs`，保留全局 `rayon_init_threads(1..=4)`、`compositor_build = 1` 与缓存预算）：Chromium 10 MP 峰值升至 `291 MiB / 46 线程`（打开 `3,422 ms`）、24 MP 升至 `389 MiB / 43 线程`（打开 `3,338 ms`），即 9 处上限单独省下 **42–49 MiB** 与 **25–27 线程**并提速约 10%–14%；CLI 10 MP 单项（两轮）显示 10 MP PSD 保存（`psd/compression`）从 `3,025–4,072 ms`（54–66 任务）提速至 `1,586–1,613 ms`（24 任务，快 **2.2×** 且避免触发默认 64 任务上限），10 MP PNG 编码从 `1,135–1,147 ms`（171–174 MiB / 22 任务）变为 `1,193–1,279 ms`（153–155 MiB / 10 任务），10 MP 高斯模糊（r=12）保持同速（`1,441–1,464 ms` vs `1,453–1,483 ms`）而任务数减半（10 vs 22）。② **`photocraft-compdefault.wasm`**（仅撤回 `crates/ui-egui/src/canvas/gpu_canvas/compositor_build.rs` 1 处 hunk，恢复上游 `(n/2).max(1)`）：Firefox 首次 Camera Raw 仅差约 130 ms（`3,351–3,401 ms` vs `3,194–3,273 ms`）。不加 `PHOTOCRAFT_FORCE_GPU` 时，两家浏览器在软件渲染器下均自动回退 CPU 画布，验证上游 `DeviceType::Cpu` 保护未失效。

盒内简体中文工作区、Camera Raw GPU 显影与“关于图像编辑”截图见 [photocraft-workspace.png](photocraft-workspace.png)、[photocraft-cameraraw.png](photocraft-cameraraw.png)、[photocraft-about.png](photocraft-about.png)（说明：状态栏右下黄色“CPU 渲染”角标来自无头容器的软件渲染适配器加 `PHOTOCRAFT_FORCE_GPU=1`，上游 `render_path.rs` 在 `DeviceType::Cpu` 下始终展示该角标、真显卡上不出现；图层面板中的 `Background` 是引擎给打开图片起的默认图层名，见上游 `crates/engine/src/cmd/image_cmds.rs:1195`，属于文档数据而非界面译文）。端到端测试 `tests/e2e/steps/99-display-photocraft.mjs` 在 Chromium（WebGPU，页面与跨源 frame）、Firefox（WebGL 2，页面与跨源 frame）及 WebKit（无 GPU Worker 时干净退出）上全面验证：后端识别与连启哨兵、`LANG=zh_CN.UTF-8`/`C.UTF-8`/`zh_TW.UTF-8`、Unix 套接字 `ctl`（含直接命令调用与零 TCP/TCP6 监听）、双向系统图片剪贴板（`writeClipboard`→`edit.paste` 与 `edit.copy`→`readClipboard` 像素核对）、Camera Raw GPU 提交像素变化、静止 3 秒 0 换帧、默认 CPU 回退、桌面双击 `.psd` 打开及真实 portal 打开（35 项筛选）/编辑/保存/另存为（切换格式 `current_filter`）/取消/断连；集成测试 `tests/integration/photocraft.test.ts` 验证 CLI/`--help`/`ctl --help`/`mcp`/`serve`/`help` 退出码 2、`ctl --list` 空窗口提示、拒绝 `--control`、`.pcraft` 中文图层 `edit.fill` 及 JPG/WebP 转换逐像素读回。程序包（`w10/apps-sc3o-photo.tgz`）、许可核查与回归记录见 [第三方清单](third-party-programs.md)。

### 给新程序要做的补丁

补丁均在 `tools/toolchain/rust/patches/`，命名规矩：

- 多个程序共用的 vendor 补丁不带程序前缀：`craft-libs` 系命名为 `craft-<crate>-<做什么>.patch`（例如 `craft-dialogs-no-zenity-probe.patch`，外部 crate 如 `rfd-0.17-no-zenity.patch`）；
- 只供单个程序使用的补丁（工作区补丁与单程序专用 vendor 补丁）带程序前缀（`<程序>-…`）；
- 同一件事因 `craft-libs` 版本不同、无法以 `patch --fuzz=0` 合并而需留两份时，文件名带对应 `craft-libs` 提交号的前 8 位（同 `winit-0.30-no-kwin-blur-0dfcec0e.patch`）。

移植新的 ArtCraft 应用时，先在配方的 `CRAFT_VENDOR_PATCHES` 里按依赖复用共用 vendor 补丁：`craft-dialogs-no-zenity-probe.patch`、`craft-dialogs-wali-portal.patch`、`rfd-0.17-no-zenity.patch`、`rfd-0.17-wali-portal.patch`、`craft-theme-default-name.patch`、`craft-ui-shell-no-wgpu-x11.patch`、`craft-print-no-spool.patch`、`craft-ui-contract-no-fc-match.patch`、`craft-ui-contract-dialog-focus.patch`（`craft-libs` 不同分支提交不构成线性先后——例如 PdfCraft 钉的 `9888a585` 虽晚于 DeckCraft 的 `82ae5969`，但不是它的后代，仍未包含该修复；是否需要应核对 `craft-ui-contract/src/runtime/overlay.rs` 的 `end_stack_dialog` 或直接以 `patch --dry-run --fuzz=0` 验证，不能按提交时间判断）、`craft-window-no-gsettings.patch`（单份同时覆盖 `gsettings_button_layout` 与 `gsettings_wm_preference`）、`craft-window-no-x11.patch`；**`zbus-5.19-no-spawn.patch` 与 `craft-platform-no-zbus.patch` 二选一**——程序本身仍需链接 `zbus`（例如经 `craft-dialogs` 走 zbus `SaveFile` 门户的四款办公程序）用 `zbus-5.19-no-spawn.patch`（保留 `zbus` 但禁其拉起外部 `dbus-launch`/`dbus-daemon`），程序不依赖 `zbus`（例如仅经 `rfd` → `libdbus-1` 调门户、关闭桌面主题/动画轮询的 CADCraft）用 `craft-platform-no-zbus.patch`（整块去掉 `zbus` 及其 25 个异步传递依赖与轮询线程）；另注 `pdfcraft-craft-ui-contract-cjk.patch` 现已由 PdfCraft 与 CADCraft 共用（4 款办公程序对应 `files.rs` 逐字节一致，待办公程序一并重编后再去程序前缀）。

四款办公程序 `craft-libs` 共用补丁经 `patch --dry-run --fuzz=0` 与逐文件比对核实：`craft-platform-no-zbus.patch` 与 `pdfcraft-craft-ui-contract-cjk.patch` 适用全部四款，`craft-window-no-x11.patch` 适用含 `x11rb` 的 GridCraft 与 DeckCraft：

| 补丁 | WordCraft (`b436ae99`) | GridCraft (`8fa4db64`) | DeckCraft (`82ae5969`) | PdfCraft (`9888a585`) |
| --- | --- | --- | --- | --- |
| `craft-window-no-gsettings.patch` | 通过（偏移 0） | 通过（偏移 0） | 通过（偏移 +7） | 通过（偏移 0） |
| `craft-window-no-x11.patch` | 不适用（无 `x11rb`） | 可共用（与 CAD 同提交） | 可共用（逐字节一致） | 不适用（无 `x11rb`） |
| `craft-platform-no-zbus.patch` | 可共用（三文件一致） | 可共用（三文件一致） | 可共用（Linux `zbus` 段一致） | 可共用（三文件一致） |
| `pdfcraft-craft-ui-contract-cjk.patch` | 通过（偏移 0） | 通过（偏移 0） | 通过（偏移 0） | 通过（偏移 0） |

其余基础 vendor 补丁由 `build-craft.sh`、`patch-craft-platform.sh` 与 `patch-rustix.sh --vendor` 自动应用；`rustix-1.1-wali-syscall.patch` 打在所有 `rustix-1.1.*` 上；`cap-primitives-4.0.3`、`dirs-sys-0.5.0`、`ring-0.17.14` 仍按精确目录名，别的版本会被静默跳过，新程序锁了别的版本时要核对。

**winit 0.30 Wayland 拖放共用补丁（`winit-0.30-wayland-dnd.patch`）**：
`storytold/winit` 分叉（四个办公程序以及 PhotoCraft、CADCraft 共用）已自带 `src/platform_impl/linux/wayland/seat/dnd.rs`（`a517b384` 与 `0dfcec0e` 两提交该文件逐字节一致），但只在 `wl_data_device.enter` 时调用一次 `offer.receive("text/uri-list")`、在 `drop_performed` 时不再重新拉取。对于**盒内外壳拖放**，h5box 合成器在 `drop` 之前就返回真实的 `text/uri-list` 路径（拖动经过的程序也能看到路径，这是 Wayland 的常态，盒内程序本就以 root 运行），因此默认程序包里未打补丁的 `storytold/winit` 程序也能直接收到盒内拖放；而对于**盒外（系统）拖放**，浏览器在 `drop` 之前不给文件名，合成器对 `drop` 前的 `receive` 只能立刻关闭空管道，未打补丁的 `storytold/winit` 会缓存空列表并在放下时丢掉全部 `DroppedFile` 事件。`winit-0.30-wayland-dnd.patch`（4 个 hunk）在 `enter` 读到非空路径（盒内拖动）时照常发真实 `WindowEvent::HoveredFile(path)`；仅当 `enter` 读到空列表（盒外浏览器拖动）时发 `WindowEvent::HoveredFile(PathBuf::new())` 占位，使 Craft 程序的 DropVeil 在盒外悬停时亮起（不再影响盒内拖动），若 `drop` 时列表仍为空则补发 `WindowEvent::HoveredFileCancelled`；在 `drop_performed` 时若尚无路径（空或仍在读）则取消旧 reader、重新 `offer.receive("text/uri-list")` 并 `conn.flush()`，读完后再 `finish()`/`destroy()` 并派发 `WindowEvent::DroppedFile`。`patch-craft-platform.sh` 在检测到 `src/platform_impl/linux/wayland/seat/dnd.rs` 时自动以 `--fuzz=0` 应用，不改动 `Cargo.toml` 或 `state.rs`。

各程序 `winit` 版本与 `patch --dry-run --batch --forward --fuzz=0 --no-backup-if-mismatch -p1` 适用表：

| 程序（上游提交） | `winit` 来源与版本 | 是否已有 `seat/dnd.rs` | `winit-0.30-wayland-dnd.patch`（`--fuzz=0`） | 说明 |
| --- | --- | :---: | :---: | --- |
| WordCraft（`77a530b1`） | `storytold/winit@a517b384`（0.30.13） | 是 | **能共用**（偏移 0） | 下次重编自动带上 |
| GridCraft（`296a4bf9`） | `storytold/winit@a517b384`（0.30.13） | 是 | **能共用**（偏移 0） | 下次重编自动带上 |
| DeckCraft（`078493b2`） | `storytold/winit@0dfcec0e`（0.30.13） | 是 | **能共用**（偏移 0） | 下次重编自动带上 |
| PdfCraft（`1955e563`） | `storytold/winit@0dfcec0e`（0.30.13） | 是 | **能共用**（4/4 hunks，偏移 0） | 已重编验证（默认包内未打补丁版本亦支持盒内拖放；打补丁重编版在 Chromium 页面/跨源 frame 与 Firefox 页面上盒内拖放、盒外悬停 DropVeil 亮起与离开恢复、盒外拖放打开 PDF 均通过） |
| CADCraft（`v0.21.0`） | `storytold/winit@a517b384`（0.30.13） | 是 | **已重编带入**（偏移 0） | `apps-sc3n-cad.tgz`（沿用 `out-2` `cadcraft.wasm`）已由 `patch-craft-platform.sh` 自动打上并验证 |
| PhotoCraft（`v0.23.1`） | `storytold/winit@a517b384`（0.30.13） | 是 | **已重编带入**（偏移 0） | 与 WordCraft / GridCraft 同提交；已随 `apps-sc3o-photo.tgz`（沿用 `out-4` `photocraft.wasm`）带此补丁重编验证 |
| SolidCraft（`v0.57.0`，`7e2995b7`） | 本地路径 `vendor/winit`（0.30.13） | **否** | **不能共用**（无 `seat/dnd.rs`） | 基于上游 winit 0.30.13 加本地手势改动，缺少 `DataDeviceManagerState` 与 `seat/dnd.rs`；且其 `vendor/egui` 用 `smithay-clipboard`，后续单补 `DataDeviceManagerState` + `dnd.rs` 即可（`WinitState::new` 先于 `smithay-clipboard` 建 `wl_data_device`，命中 h5box 的 `deviceOf`） |

旧名与现名对照（历史构建记录和提交中保留当时的旧名）：

| 旧名 | 现名 | 变化 |
| --- | --- | --- |
| `wordcraft-craft-dialogs.patch` | `craft-dialogs-no-zenity-probe.patch` | 改名，内容未改 |
| `wordcraft-craft-ui-shell.patch` | `craft-ui-shell-no-wgpu-x11.patch` | 改名，内容未改 |
| `wordcraft-craft-print.patch` | `craft-print-no-spool.patch` | 改名，内容未改 |
| `wordcraft-craft-ui-contract.patch` | `craft-ui-contract-no-fc-match.patch` | 改名，内容未改 |
| `wordcraft-craft-dialog-focus.patch` | `craft-ui-contract-dialog-focus.patch` | 改名，内容未改 |
| `wordcraft-craft-window.patch` | `craft-window-no-gsettings.patch` | 与下一行合并为单份 |
| `deckcraft-craft-window.patch` | `craft-window-no-gsettings.patch` | 与上一行合并为单份 |

发版清单（`tools/release/THIRD-PARTY.md.in`）与 `PATCHES_COMMIT` 的更新须在重编之后：`tools/release/check.sh` 会拿每个程序构建提交里的补丁与 `PATCHES_COMMIT` 打包出的 `patches/` 逐个核对，因此须等四个办公程序全部从改名后的提交重编并更新构建提交，再把 `THIRD-PARTY.md.in` 里的补丁名与 `PATCHES_COMMIT` 一同修改。

工作区补丁改各程序自己的目录（`apps/<程序>/`、`crates/ui-egui/` 等），不合并也不做模板；按类别照下面清单逐项编写（各补丁的细则见上文对应程序小节）：

| 类别 | 做什么 | WordCraft | GridCraft | DeckCraft | PdfCraft | 三维建模（`modeling`） | CADCraft | PhotoCraft |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 渲染器与窗口后端 | WALI 上切目标渲染后端（Glow/Wayland 或 WebGPU+GLES），剥离 X11、AccessKit、不用的渲染器与 CSD | `wordcraft-renderer.patch`、`wordcraft-glow-exit.patch` | `gridcraft-renderer.patch` | `deckcraft-renderer.patch` | `pdfcraft-renderer.patch` | `modeling-h5box-wgpu-dep.patch`（取依赖前）、`modeling-renderer.patch` | `cadcraft-renderer.patch`（含 `Depth24PlusStencil8`） | `photocraft-renderer.patch` |
| 桌面服务与子进程 | 停用自更新、外链、打印/主题轮询、音频/硬件/沙箱及盒内不可跑的子进程与宿主服务 | `wordcraft-desktop-services.patch`、`wordcraft-web-services.patch` | `gridcraft-desktop-services.patch`、`gridcraft-sandbox-wali.patch` | `deckcraft-desktop-services.patch` | `pdfcraft-desktop-services.patch` | `modeling-trim.patch` | `cadcraft-desktop-services.patch`（含非阻塞门户 `rfd`） | `photocraft-desktop-services.patch`、`craft-print-no-spool-6e03f65b.patch` |
| 字体发现与界面字库 | 对接盒内字体层（`/usr/share/fonts/noto-sans-sc`、`/usr/share/fonts/office`）或界面字集，跳过 `fc-match` | `wordcraft-ui-font.patch` | `gridcraft-fonts-h5box.patch` | `deckcraft-fonts-h5box.patch` | `pdfcraft-fonts-h5box.patch` | `modeling-portal-fonts.patch` | `cadcraft-fonts-h5box.patch` | `photocraft-fonts-h5box.patch` |
| 品牌、外链与关于页 | 改为盒内统一界面名，去上游商标/Discord/外链，重写“关于”并加许可页（图标另经 `CRAFT_STAGE_FILES` 替换） | `wordcraft-brand.patch` | `gridcraft-brand.patch` | `deckcraft-brand.patch` | `pdfcraft-brand.patch` | `modeling-brand.patch`（504 界面图标经 `CRAFT_STAGE_FILES` 覆盖、`CRAFT_REMOVE_FILES` 删商标） | `cadcraft-brand.patch` | `photocraft-brand.patch` |
| 桌面与 CLI 合一 | 将 `*-cli` 合入桌面二进制，增加每进程 Unix 套接字控制口与 `ctl` 子命令（见 [craft-onebin.md](craft-onebin.md)） | `wordcraft-one-program.patch` | `gridcraft-one-program.patch` | `deckcraft-one-program.patch` | `pdfcraft-one-program.patch` | `modeling-one-program.patch` | `cadcraft-one-program.patch` | `photocraft-one-program.patch` |
| 系统窗框 | WALI 上强制由盒子画标题栏与窗口按钮，不因启动方式出现双套按钮 | —（默认系统框） | `gridcraft-box-frame.patch` | —（默认系统框） | `pdfcraft-box-frame.patch` | `modeling-box-frame.patch` | `cadcraft-box-frame.patch` | `photocraft-box-frame.patch` |
| 翻译与语言跟随 | 补齐简中词条、去掉上游社区词条、默认跟随系统语言或补窗口标题本地化 | `wordcraft-i18n-brand.patch`、`wordcraft-i18n-start-screen.patch`（`CRAFT_I18N_PATCHES`） | `gridcraft-language.patch`（内置 19 语种） | `deckcraft-i18n.patch`、`deckcraft-i18n-zh-hans.patch`（`CRAFT_I18N_PATCHES`） | `pdfcraft-i18n-zh-hans.patch`（`CRAFT_I18N_PATCHES`） | `modeling-i18n-zh.patch` | `cadcraft-i18n-zh.patch`（内置 `en` + `zh`） | `photocraft-i18n-zh-hans.patch`（`CRAFT_I18N_PATCHES`） |
| 按需专项补丁 | 取依赖前补锁、选择框接入、静止零换帧、功能裁剪（OCR/脚本/编解码/加密）与性能优化 | `wordcraft-idle.patch` | `gridcraft-craft-dialogs-dep.patch`（取依赖前）、`gridcraft-file-chooser.patch` | `deckcraft-perf.patch` | `pdfcraft-winprint-dedup.patch`（取依赖前）、`pdfcraft-no-ocr.patch`、`pdfcraft-no-boa.patch`、`pdfcraft-rsa-sign.patch` | `modeling-trim.patch`、`modeling-portal-fonts.patch`（`rfd-0.17-wali-portal.patch` + `wgpu-hal-30-gles-is-webgl.patch`） | `cadcraft-no-extra-codecs.patch` | `photocraft-h5box-wgpu-dep.patch`（取依赖前）、`photocraft-cgroup-wali.patch`、`photocraft-cameraraw-webgl2.patch`、`photocraft-size.patch`、`photocraft-memory.patch` |

## 第三方 crate

- **rustix**（连同 linux-raw-sys）：没有 wasm32 Linux 的支持。rustix 在这个目标上自己会选 libc 后端，但它的
  `Cargo.toml` 在任何 Linux 上都依赖 linux-raw-sys，而 linux-raw-sys 只有真实内核架构的模块，编不过；rustix 的 ioctl
  编码也按架构选，没有 wasm32。用到它的常见 crate：terminal_size（clap 的 `wrap_help`）、tempfile（Unix 上）；
  is-terminal 0.4.17 不用它。两种办法：
  - 去掉带进它的 feature（fd 就是这样），或换用只经 libc 的写法（`std::io::IsTerminal` 代替 is-terminal）。
  - **可选的配方**（rustix 1.1）：`tools/toolchain/rust/patch-rustix.sh` 在工程目录里把 `Cargo.lock` 里的 rustix 和
    linux-raw-sys 从 registry 拷到 `.cargo/wali-rustix/`，改四行，写出 `[patch.crates-io]` 的 `.cargo/wali-rustix.toml`，
    构建时 `--config` 它（`Cargo.lock` 里这两项随之变成路径来源，不能再 `--locked`）：

    ```sh
    H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w10 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' tools/toolchain/run.sh sh -c \
      'tools/toolchain/rust/patch-rustix.sh && cargo build --release --config .cargo/wali-rustix.toml --target wasm32-wali-linux-musl -Zbuild-std=std,panic_abort'
    ```

    四处：linux-raw-sys 开头加一行 crate 级的 `cfg`，在这个目标上是空 crate；rustix 的构建脚本在 wasm32 上不启用
    linux-raw-sys（等于 `--cfg rustix_no_linux_raw`），ioctl 号用通用编码（同 x86-64，WALI 用它的 ABI），libc 后端的
    `statx` 在“musl、不用 linux-raw-sys”时把 `STATX__RESERVED` 定义了两次（上游没有目标走这条路，是 rustix 的 bug）。
    测试工程 `tools/toolchain/rust/rustix-check/`（terminal_size 0.4.4、tempfile 3.27、clap 4.6 带 `wrap_help`，rustix
    1.1.6）：不打补丁 6 个编译错误；打了之后在 box 里 60 列的终端上 terminal_size 得到 (60, 20)、clap 的帮助按 60 列折行，
    管道里得到 None、按默认宽度，tempfile 的三种用法都对。1.0.x 仍需用 `cargo update -p rustix` 到 1.1。
  - **rustix 0.38**：libc 后端仍引用 linux-raw-sys 的常量和类型，因此在 0.4.15 上为 WALI 启用 x86-64 的模块。
    WALI 的指针是 32 位，C `long` 是 64 位。模块复用 x86-64 UAPI，按 WALI 调整信号与套接字缓冲区的布局。
    libc 后端使用 WALI 的 `msghdr`、`cmsghdr` 和对齐规则，以便传递 `SCM_RIGHTS`。futex 使用 64 位时间的普通调用号，
    `openat2` 的号按 libc 的参数类型传。`memfd_create` 直接调已链接的 libc 函数，避免通用 `syscall()` 报 `ENOSYS`。
    `patch-rustix.sh` 可同时为 0.38/0.4 与 1.1/0.12 打补丁，各用自己的 Cargo patch 键。
    `tools/toolchain/rust/rustix-038-check/` 在原生 x86-64 Linux 和盒里验证了 ABI、epoll 的 64 位值、描述符传递、
    `FIONREAD`、futex 超时和唤醒、`gettid`、临时文件。旧的 `rustix-check` 重编后链接产物逐字节相同。
  - **rustix 1.1 的 epoll**：egui 的两个 calloop 版本经 polling 读取 rustix 1.1 的事件，原本按 16 字节取数据。
    WALI 的布局是 12 字节，64 位数据位于第 4 字节。两个描述符同时就绪时，错读会打断 Wayland 事件和剪贴板的分发。
    `patch-rustix.sh` 补上布局，用它的程序（egui、wgpu-rs、WordCraft、wl-clipboard）都带。`rustix-epoll-check/`
    在原生 Linux 和盒内都读回了两个完整的 64 位值。
- **pcre2-sys**：见上面的 rg。
- **jemalloc**（tikv-jemallocator）：rg、fd 只在 64 位 musl 上用它，这个目标不链。
- **libc crate 的 `SIG_IGN`**：它给这个目标的 `SIG_IGN` 是 Linux 的 1，wali-musl 和 h5box 用 -2（1 可以是函数表下标）。
  std 启动时用它忽略 SIGPIPE；h5box 的 `rt_sigaction` 在程序的函数表 1 号没有函数时把 1 当作忽略（Linux 本来就是 1），
  所以 Rust 程序在 `| head` 之后正常退出。这是 libc crate 的问题（上游），绕法就是这条运行时规则。

## 坑

1. **目标要的 self-contained 文件不存在**。目标定义让 rustc 链接 rustup 会随 musl 目标发的 `crt1-command.o`，还链
   `-lc` 与 `-lunwind`；tier 3 的目标没有这些。镜像把 wali-musl 的放进 self-contained 目录，`libunwind.a` 由 `unwind.c`
   编：std 的 unwind crate 把这个目标当普通 Linux，调 Itanium 的展开接口，而 wasm 自己展开，只剩 panic=unwind 的抛出
   （带 `__cpp_exception` 标签的 wasm 异常，同 LLVM libunwind 的 `Unwind-wasm.c`）和回溯的空实现。两部分是归档里的两个
   目标文件，panic=abort 的程序不带异常处理指令。
2. **`--allow-undefined`**。rustc 的目标定义总给 wasm-ld 这个参数，而且这一版 wasm-ld 里后面的参数盖不掉它：没有定义的
   符号（wali-musl 没有的 libc 函数）变成从 `env` 的导入，h5box 运行时给 ENOSYS 并在内核日志里记一行。`wali-rust-ld`
   去掉它，没定义的符号就是链接错误，同 `wali-cc`。WALI 的系统调用是带名字的导入（`wali.SYS_*`），不受影响。
3. **`strip = "symbols"` 去掉 `target_features`**。rustc 对 wasm 的 `strip=symbols` 是 wasm-ld 的 `--strip-all`，连
   `target_features` 段一起去掉，prepare-wasm 的 Binaryen 就断言失败（`hasBulkMemoryOpt`，同 C 工具链 `llvm-strip`
   的坑）。rg 的 `release-lto`、fd 的 `release` 都这样设。镜像的 `-C strip=debuginfo` 排在 profile 的参数之后、优先；
   名字段在预处理时反正会去掉。
4. **cc crate 要 `WASM_MUSL_SYSROOT`**。cc 认得这个目标：加 `--sysroot=$WASM_MUSL_SYSROOT -pthread`，还有
   `-mexception-handling -fwasm-exceptions`（对 C 无害，C 没有展开代码）。不设就在构建脚本里 panic。
5. **std 认为 wasm 上不能复制描述符**。std 对 `all(target_family = "wasm", not(target_os = "emscripten"))` 一律让
   `try_clone_to_owned` 返回 Unsupported（本意是 WASI），WALI 也算 wasm：`File::try_clone`、`TcpStream::try_clone`、
   `OwnedFd::try_clone` 都失败，ripgrep 因此认不出管道来的 stdin，一直搜当前目录。`patches/rust-std-wali-fd.patch` 按 std
   别处（`sys/env_consts.rs`）的写法排除 `target_os = "linux"`，四处。这是 std 的问题（上游），绕法就是这个补丁。
6. **`RUSTFLAGS` 盖掉目标的参数**：见上文“编译自己的程序”。
7. **rg 读 stdin**：stdin 是管道或文件时 rg 搜 stdin 而不是当前目录（原生也是）。从宿主起的程序拿到的 stdin 是一个空管道，
   测试脚本里先 `exec </dev/null`。
