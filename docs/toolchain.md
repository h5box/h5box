# C 工具链运行手册

用真实 libc（musl）将 C/C++ 程序编译为 h5box 可运行的 WALI 二进制：编译全部在 Docker 镜像（`tools/toolchain/Dockerfile`）内完成，预处理（Asyncify 与循环头信号检查）在宿主经 `tools/prepare-wasm.mjs` 完成。Rust 工具链见 [toolchain-rust.md](toolchain-rust.md)，GNU 用户态交付与 Debian 差异见 [userland.md](userland.md)，各版程序包构建记录见 [third-party-programs.md](third-party-programs.md)，盒内 C 编译器调研见 [inbox-cc.md](inbox-cc.md)。

## 组成

| 部件 | 版本 | 来源与要点 |
| --- | --- | --- |
| 目标三元组 | `wasm32-unknown-linux-muslwali` | 上游 LLVM（≥ 21）；**`long` 64 位、指针 32 位**，结构体布局同 x86-64 |
| clang / wasm-ld | LLVM 23.1.4 | 官方发布包 `LLVM-23.1.4-Linux-X64.tar.xz`（校验 sha256） |
| libc | wali-musl `243ec00` + `patches/wali-musl-*.patch` | 默认可见性（`-fvisibility=default`）、启用 `long double` 格式化 |
| compiler-rt builtins | wasi-sdk 34（LLVM 23）+ `wali_rt.o` | 构建时 `llvm-objcopy --strip-debug` 剥 DWARF（每程序省 ~23 KB）；带入 `+extended-const` |
| Linux UAPI 头文件 | Linux 6.18.63 x86 + `patches/linux-uapi-*.patch` | `make ARCH=x86_64 headers`，按 Alpine 方式装入 sysroot `include/` |
| libc++ / libc++abi / libunwind | LLVM 23.1.4 `runtimes` | 四套静态库：默认（`lib/`）、位置无关（`lib/pic/`），以及带 Wasm 异常的两套（`lib/eh/`、`lib/pic/eh/`） |

- **宿主构建工具**：镜像自带的非常规依赖及出处见 `Dockerfile`（Mbed TLS 4 必用 `cmake`，dav1d 必用 `meson`/`ninja`，`build-wayland.sh` 要 `bison` 与 `libexpat1-dev`，`build-foot.sh` 要 `gperf`）。
- **Linux UAPI 头文件约定**：仅 `linux/futex.h` 与 musl 重名（内核版为超集、值一致）；`linux-uapi-musl.patch` 去 `struct sysinfo`/`if_tunnel.h` 冲突，`linux-uapi-wali.patch` 补 64 位 `__BITS_PER_LONG` 并禁用 x86 `swab` 内联汇编。**同时包含 libc 与内核头文件时须先含 libc**（如 `<netinet/in.h>` 在 `<linux/in.h>` 之前；`<linux/if_tunnel.h>` 须先含 `<netinet/ip.h>`）。

### C++

`wali-c++`（指向 `wali-cc` 的链接）静态链接 libc++ / libc++abi，支持线程、RTTI、iostream，默认 **`-fno-exceptions`**（让 `throw` 在编译期失败而非运行时崩）。需异常时**编译与链接都须传 `-fwasm-exceptions`**（仅传 `-fexceptions` 无效，`wali-c++` 仍会前置 `-fno-exceptions` 并链无异常库）：

- 采用旧的 WebAssembly 异常编码（`try`/`catch`，LLVM 23 对此目标的默认，Binaryen 132 Asyncify 只认它，`check-dl.py` 盯住）。
- 附加 `-D_LIBCPP_TYPEINFO_COMPARISON_IMPLEMENTATION=2`：各共享库自带 libc++ 且 `-Bsymbolic`，`type_info` 地址不同须改按名比较。
- 可执行文件导出 `__cpp_exception`、`__cxa_begin_catch`、`_ZSt9terminatev`、`__cxa_get_globals_fast` 供运行时报未捕获异常并拒绝 catch 块里的 `fork`/`setjmp`；侧模块自建的 `__cpp_exception` 标签由 `prepare-wasm` 改为导入，由装载器给同线程所有模块共享同一个标签。
- 带异常的侧模块**不能** `--side-asyncify`（`prepare-wasm` 直接拒绝：Asyncify 不能从 `catch` 块展开）。

### 现在的镜像：`h5box-toolchain:sc3`

当前镜像为工作站上的 `h5box-toolchain:sc3`（约 1.7 GB；Rust 镜像同步为 `h5box-toolchain-rust:sc3`，见 [toolchain-rust.md](toolchain-rust.md)）。历史镜像标签按需保留在工作站，旧镜像编出的已发布程序不自动全量重编，仅随修复按需重编（明细见 [third-party-programs.md](third-party-programs.md)）。各里程碑影响兼容与重编决策的差异：

| 标签 | 关键变化与保留用途 |
| --- | --- |
| `w10` | 仍用于集成回归道与按原样复现早期程序；含 `ldbl128`、`__progname`、`timer_create→ENOSYS`、`vfork` 复位 tid，但无 `dlopen`、无默认可见性与后续 `syscall()`/`posix_spawn` 改动 |
| `w12` / `w13` | `libc.a` 改 `-fvisibility=default` 并开 `long double` 格式化（`tests/programs/musl/hello.c` 预处理后 53,093 → 56,865 B，+7%；`libc-printscan-long-double.a` 留空库保 coreutils 可链）；加 `wali-musl-dlopen.patch` 与 `wali-musl-whole-archive.patch`；`w13` 加 `__ldso_atfork` 防多线程 `fork` 后子进程 `dlopen` 死锁 |
| `d6x` / `d7l` | `d6x` 加两套带 Wasm 异常的 libc++（`tools/toolchain/wheels/build.sh` 当前默认 C 镜像；Rust 配方默认 `h5box-toolchain-rust:w12`）；`d7l` 将 `H5BOX_DL_MAX_LIBS` 由 64 增至 256（单进程 255 库；运行时按二进制 `__h5box_dl_registry` 内格数办事，旧镜像编的程序仍限 63 库；该登记表为 95,264 B 全零数组，未走 Asyncify 时 `prepare-wasm -O` 不跑 `memory-packing`，任何因 `dlopen` 链入 `h5box_dl.o` 的非 Asyncify 程序［如 `sc3` 的 `pgrep`］未压缩体积会多出约 55–95 KB） |
| `g2` / `g5` / `g12` | 分别增补 `bison`+`libexpat1-dev`（Wayland）、`gperf`（fontconfig）、sysroot `webgpu/webgpu.h`（libwebgpu） |
| `sc1` / `sc2` | `sc1` 从 `syscall()` 移除 `SYS_fork`，只经 `syscall()` 的程序（Rust 锁、`pgrep`、`xz`）不再拉进 Asyncify；`sc2` 在 `syscall()` 补 `pidfd_open`/`pidfd_send_signal` 并在 libc 补 `preadv2`/`pwritev2` 及 `RWF_*` |
| `sc3`（当前） | `posix_spawn`/`posix_spawnp`（连带 `system()`、`popen()`）改调 `wali.SYS_h5box_spawn` 由内核一次起子进程（[architecture.md](architecture.md#架构)），不再导入 `wali.SYS_fork` 免过 Asyncify；`vfork()`/`_Fork()` 照旧经 `__fork_child()` |

- **`sc3` 去 Asyncify 边界**：仅经 `posix_spawn`/`system`/`popen` 起子进程的程序（如 `sqlite3`、`make`、`zip`、`sed`、`patch`、`tput`、`rg`、`fd`、`wl-paste`）在 `sc3` 上重编可免过 Asyncify；直接调 `fork()`/`vfork()` 的程序（python3、git、vim、bash、BusyBox、coreutils、ssh、wl-copy 等）、用 `sigsetjmp` 的 `less`，以及链入 SDL3 的程序（留有 `vfork` 退路：`sdl3-demo`、`sdl3-gl-demo`、`imgui-demo`、`imgui-wgpu-demo`）在 `sc3` 上重编仍去不掉 Asyncify。

## 构建镜像

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:sc3 tools/toolchain/build-image.sh --cpuset-cpus 0-15
```

- BuildKit 识别 `--cpuset-cpus`，容器 `RUN` 内 `nproc` 随之受限；无缓存全量约 4 分钟（大头为下载 2 GB LLVM 包），改 `wali-cc` 或补丁约 1–2 分钟。
- 升级工具链时：`LLVM_VERSION`、`LLVM_SHA256`、`LLVM_SRC_SHA256` 须同步改，`WASI_SDK_VERSION` 的 LLVM 主版本须与 LLVM 一致；升级后必跑 `tools/toolchain/check-dl.py`。

## 编译

调用入口为 `tools/toolchain/run.sh`（环境变量 `H5BOX_TOOLCHAIN_IMAGE`、`H5BOX_DOCKER_ARGS`）、`wali-cc`/`wali-c++` 与 `wali-configure`（详见脚本文件头；Makefile 写死 `CC` 时须命令行覆写 `CC=wali-cc AR=llvm-ar`）。`wali-cc` 附加的常用非常规参数（除 `-pthread` 编/链均加、遇 `-r` 省略，且 `--shared-memory` 仅在 `link`/`shared` 显式加外，其余仅链接可执行文件时附加）：

| 参数 | 原因 |
| --- | --- |
| `-pthread`（链接与 `-shared` 时另加 `--shared-memory`） | 开启 atomics/bulk-memory，内核加载时改写内存为共享导入；遇 `-r`（可重定位链接）自动不加 |
| `--export-memory`、`--max-memory=2147483648` | 内存上限由此决定（2 GiB）；调用方再传会覆盖 |
| `--export-table`、`--table-base=2` | 信号 handler 为表下标，0 留给 `SIG_DFL`，1 留空以兼容把 `SIG_IGN` 写成 `1` 的 Linux 代码（WALI 自身 `SIG_IGN` 为 `-2`，见 [坑](#坑)） |
| `-z stack-size=1048576` | 主栈 1 MiB（wasm-ld 默认 64 KiB），调用方可覆盖 |
| `--undefined=__walirt_wasm_memory_size` | 带入 `wali_rt.o` 导出兼容 WALI 参考运行时（h5box 不用） |
| `--no-wasm-opt` | 阻止 clang 自动调 PATH 上的 `wasm-opt`，留给 `prepare-wasm` 统一处理 |

## 预处理与运行

```sh
node tools/prepare-wasm.mjs in.wasm out.wasm -O
```

- `tools/prepare-wasm.mjs` 做两步：**Asyncify**（仅当导入 `fork`/`vfork`/`setjmp` 一族或 `h5box.call_side` 时；对可执行文件 `-O` 仅在 Asyncify 后生效，侧模块在帧计数与 `--side-asyncify` 下均执行 `-O`）与**循环头信号检查**（所有程序，除非 `--no-signal-poll`；原理与开销见 [architecture.md](architecture.md#信号送达不做系统调用的线程)）。
- 两步幂等，以二进制内的 `asyncify_*` 导出与 `h5box.signal_poll` 导入为判据，可在原件上原地补齐缺步；信号检查总加在 Asyncify 之后。Binaryen 重写会丢弃名字段等调试信息，未走 Asyncify 的程序预处理后反而更小。
- 放进 `demo/apps/*.wasm` 的程序在 `npm run build` 时装入演示镜像 `/usr/bin`。入库单测夹具 `tests/programs/bin/musl-hello.wasm`（源自 `tests/programs/musl/hello.c`）免工具链依赖。

## 共享库（动态装载）

```sh
wali-cc -O2 -fPIC -c ext.c && wali-cc -shared -o libext.so ext.o             # C 侧模块（C++ 用 wali-c++）
wali-cc -O2 -fvisibility=default -rdynamic -o main.wasm main.c               # 可装库的主程序
node tools/prepare-wasm.mjs libext.so libext.so -O && node tools/prepare-wasm.mjs main.wasm main.wasm -O
```

装载器设计见 [dynamic-loading.md](dynamic-loading.md)，`wali-cc -shared`/`-rdynamic` 完整参数见 `tools/toolchain/wali-cc` 文件头，完整示例见 `tests/programs/dl/build.sh`。不直观的约束：

- **可见性陷阱**：Wasm 驱动默认 `-fvisibility=hidden`。`-rdynamic` 只管链接，主程序自身代码须加 `-fvisibility=default`（或属性）才会导出；反之，用 `-fPIC` 编的静态库默认可见，`-rdynamic` 主程序会全部导出——OpenSSL 的 `linux-generic32` 自带 `-fPIC`，曾让 `python3.wasm` 多导出 ~3,500 函数、预处理后多 1.27 MB，不想导出的静态库须显式加 `-fvisibility=hidden`。
- **整份 libc 链入**：`-rdynamic` 以 `--whole-archive` 链入整份 `libc.a`（~1,600 函数，含运行时寻址用的 `__h5box_dl_registry`），程序自定义与 libc 同名的符号（如自带 `malloc`）会重复定义。`wali-musl-whole-archive.patch` 将不可链的 `pthread_cancel`/aio/`mq_notify` 置空（调它们照旧链不上）并将 `__init_tls.c` 的 `SYS_mmap2` 改为 `SYS_mmap`。
- **跨模块 TLS 不支持**：侧模块引用其他模块定义的 `_Thread_local` 变量会在链接期直接失败（`R_WASM_MEMORY_ADDR_TLS_SLEB`）。
- **弱定义本地化**：wasm-ld 对共享库里的弱定义（C++ 内联函数、`operator new`）既导入又导出（`-Bsymbolic` 亦然），`prepare-wasm` 将它们就地绑定回库自身，**不能被其他模块顶替**。
- **侧模块预处理与 `fork`/`setjmp`**：盒内拒绝未过 `prepare-wasm` 的 `.so`。默认给入口包帧计数（`h5box.side_depth`），栈上有库帧时 `fork` 得 `ENOSYS`，库内 `setjmp` 须走 WebAssembly 异常（见 [坑](#坑)）；`--side-asyncify` 可让 `fork`/`setjmp` 穿过库，但库约大 70%、慢 68–76%，且与 `-fwasm-exceptions` 互斥。Rust 侧模块见 [toolchain-rust.md](toolchain-rust.md)。

### 检查脚本

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc3 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' \
  tools/toolchain/run.sh python3 tools/toolchain/check-dl.py out/check-dl
```

不运行程序，静态核对主程序与 C/C++/Rust 侧模块的导入导出、异常标签、TLS、弱符号与依赖满足（工作站 16 线程带 crate 缓存约 13 s）。**升级 LLVM、wasi-sdk 或 Rust 后必跑**：`default ...` 行盯住工具链绕开的 LLVM 默认行为，一旦由 `unchanged` 变为 `CHANGED` 须复查对应绕法。

## BusyBox

默认 1.36.1（`tools/toolchain/build-busybox.sh`），350 个 applet，链接 ~1.35 MB、预处理后 ~2.22 MB（镜像 `g12`）。

- **配置取舍**：`defconfig` 关 58 项（3 项保单静态可执行；`tc` 因 Linux 6.8 UAPI 删 CBQ 编不过；其余为无设备项；**须关 `FEATURE_WGET_OPENSSL`**——否则 `wget` 访问 https 找不到 `openssl` 后的回退依赖 `vfork` 共享内存，关后直用自带 TLS 但**不校验证书**）。
- **Unicode**：开 `LAST_SUPPORTED_WCHAR=0`（支持至 U+2FFFF）、`UNICODE_WIDE_WCHARS`、`UNICODE_COMBINING_WCHARS`（否则 `ls`/交互 shell 中文变 `?`）；**已知限制**：`vi` 仍不认 UTF-8（中文显示 `.`）。
- **编入但不可用**：`logread`/`syslogd -C`（需共享内存）、`ip` 除 `ip link`/`ip addr` 外的子命令（netlink 仅答这两种查询）、`ifconfig`、`init`、`hwclock`/`lspci`/`fdisk`、`ping`（无 ICMP）。

## bash

GNU Bash 5.3.20（5.3 + 官方补丁 001–020，`tools/toolchain/build-bash.sh`；静态、自带 readline/termcap 无 ncurses、系统 malloc），链接 ~1.36 MB、预处理后 ~1.94 MB。

- **三参数 `main`**：wasm 启动只调两参数 `main`，须打 `bash-main-no-env-arg.patch` 并传 `-DNO_MAIN_ENV_ARG` 改读 `environ`。
- **`printf` 精度**：`build-bash.sh` 仍保留 `w12` 前遗留的 `bash_cv_strtold_broken=yes`，故 `printf` 内建当前仍按 `double` 计算；其余 `bash_cv_*` 缓存覆盖 bash 偏保守的交叉编译猜测。
- **`wait_for` SIGINT 竞争**：无作业控制时（agent 会话）装 `wait_sigint_handler` 与存 `old_sigint_handler` 之间若收到 SIGINT 会误杀 shell；盒内系统调用返回递送信号的窗口更大（命令刚起即中断约 1/200 失败，3×800 次实测 11 次 → 打 `bash-wait-for-sigint.patch` 屏蔽窗口后 0 次）。
- **与原生差别**：`time` 的 user 时间为近似值；`printf` 用 double；readline 重绘收 `^C` 行为见 [坑](#坑)。

## curl 与 TLS

`tools/toolchain/build-curl.sh` 静态编译 curl 及其依赖与测试服务器 `tlsproxy`（环境变量与完整 sha256 见脚本头）：

| 部件 | 版本 | 来源 |
| --- | --- | --- |
| curl / libcurl | 8.23.0 | curl.se（`patches/curl-long-wider-than-size_t.patch`） |
| Mbed TLS（含 TF-PSA-Crypto） | 4.1.1（LTS 至 2029-03） | GitHub 发布包（Apache-2.0 OR GPL-2.0-or-later） |
| nghttp2 | 1.71.0（仅库 `--enable-lib-only`） | GitHub 发布包（MIT） |
| zlib | 1.4 | GitHub 发布包（Zlib） |
| Mozilla CA 证书包 | `cacert-2026-11-05.pem` | curl.se/ca（MPL-2.0） |

- **选型与约束**：
  - **Mbed TLS**：纯 C 无汇编不要 perl、体积小（`tlsproxy` 0.58 MB、`curl.wasm` 1.62 MB；OpenSSL 仅库就数 MB 且要链进 curl 与 `git-remote-http` 两份）。代价：4.x 必用 CMake 且去掉了 TLS 1.2 RSA 密钥交换与有限域 DH；musl 下 PSA 熵走 `/dev/urandom`。
  - **免 Asyncify**：`--disable-threaded-resolver`（每线程一个 Web Worker 太贵）加 `curl_disallow_alarm=yes`（禁用 `alarm`+`siglongjmp`，靠 musl 解析器自带 5 s × 2 超时），使 `curl.wasm` 无需 Asyncify（否则 1.44 → 2.17 MB，预处理多 50 s）。
  - **`curl-long-wider-than-size_t.patch`**：去除 `curl_setup.h` 中 `SIZEOF_LONG <= SIZEOF_SIZE_T` 断言并在 `curlx_sltouz()` 补范围检查。
  - **不做 HTTP/3**：网关默认关出站 UDP（[architecture.md](architecture.md#出站-udp)），Mbed TLS 无 QUIC TLS 接口（换 OpenSSL 各大几 MB），且 curl 对 `https://` 默认不启 HTTP/3。
  - **CA 与 `tlsproxy`**：curl/libcurl 默认只读 `/etc/ssl/certs/ca-certificates.crt`（不读目录）；`tlsproxy`（fork 服务器，须过 Asyncify）对非 TLS 握手明文转发，保证演示页 Portal 预览监听端口不报 502。
- **体积与 HTTP/2 实测**：`curl.wasm` 链接 1,621,056 B、预处理后 1,495,206 B（gzip 588 KB，nghttp2 占 ~164 KB）。单核基准（`h2-cases.ts` / `43-curl-h2.mjs` 四遍中位数，本机服经 Wisp 网关，Node 一遍）：

| 宿主 | 20 小请求：H1 依次 / H2 `--parallel` | 32 MiB TLS：H1 / H2 | 32 MiB 明文：H1 / h2c |
| --- | --- | --- | --- |
| Node 直连 / Wisp | 247 / 169 ms；224 / 160 ms | 1.93 / 2.24 s；2.05 / 2.13 s | 0.39 / 0.59 s；0.41 / 0.76 s |
| Chromium 153 | 122 / 98 ms | 2.46 / 2.53 s | 0.99 / 1.26 s |
| Firefox 155 | 147 / 94 ms | 2.90 / 2.91 s | 1.28 / 1.62 s |
| WebKit 26.6 | 199 / 121 ms | 2.60 / 2.68 s | 0.46 / 0.84 s |

真实站点（`demo-smoke.mjs`，github.com favicon 20 请求，三家浏览器）：H1 依次 3.67–3.75 s → H2 并发 0.95–0.98 s。TLS 大文件瓶颈在 Wasm 解密（~13 MiB/s）；明文 h2c 慢 1.3–1.9× 原因未细查。

### Node.js 运行时的原生库

```sh
tools/toolchain/run.sh tools/toolchain/build-node-native.sh out/node-native
cp out/node-native/node-native.wasm demo/apps/node-native.wasmlib
npm run build:node
```

`tools/toolchain/build-node-native.sh` 将五个静态库合编为单个 `node-native.wasm`，复制为 `demo/apps/node-native.wasmlib`（**不可用 `.wasm` 后缀**，否则 `mkrootfs` 与测试会误装进 `/usr/bin`）后由 `npm run build:node` 嵌入 `node.jsexe`；它不是独立进程，**不经 `prepare-wasm`**（运行时接入见 [architecture.md](architecture.md#原生库brotli-与-zstandard)）。

| 部件 | 版本 | 来源与要点（完整 sha256 见脚本头） |
| --- | --- | --- |
| Mbed TLS | 4.1.1 | 同 `build-curl.sh`（`3359a349…`）；另打 `patches/mbedtls-small-factors-trial-division.patch` |
| Brotli | 1.2.1 | GitHub `v1.2.1`（MIT，`98d35d11…`）；`-Os` + `BROTLI_STATIC_INIT_LAZY` |
| Zstandard | 1.5.7 | GitHub（BSD/GPLv2 双许可，按 BSD 用，`eb33e51f…`）；单线程无旧格式 |
| nghttp2 | 1.71.0 | 同 `build-curl.sh`（MIT，`c0f55121…`）；`-Os` |
| SQLite | 3.54.1 | sqlite.org autoconf（公有领域，`926ef8d3…`）；`-Os`，共用 `sqlite-noshm.c`（[node-sqlite.md](node-sqlite.md)） |

- **体积与编译取舍**：总大小 **2,275,722 B**（gzip ~919 KB；加 SQLite 前 1,126,318 B：Mbed TLS 393 KB、Brotli 解码 164 KB / 编码 275 KB、zstd 解码 75 KB / 编码 115 KB、nghttp2 与胶水 104 KB；加 SQLite ~1.15 MB），同输入逐字节可复现。Brotli 用 `-Os`（比 `-O3` 小 89 KB、解压同速）并惰性初始化 ~290 KB 静态字典；zstd 压缩用 `-Os -DZSTD_NO_INLINE`（115 vs 353 KB、速度无差）、解压 `-O2`（75 KB）；nghttp2 用 `-Os`（小 16 KB，DATA 正文不经过它）；Mbed TLS（`node-native/tls-config.h`）熵走宿主 `crypto.getRandomValues`、允许 512 位 RSA、开 `MBEDTLS_GCM_LARGE_TABLE`（无进位乘法下 GHASH 提速约 1 倍）。
- **RSA 素数筛补丁与取舍**：Mbed TLS 4.1.1 对每个素数候选做 167 个奇素数之积的恒定时间 GCD（RSA-2048 约 700 次，callgrind 占 77% 指令）。`mbedtls-small-factors-trial-division.patch` 改为逐个试除（仅筛复合数，米勒-拉宾不变；Node 宿主 96 组均值 1585 → 734 ms，约 2.2×），叠合 `MBEDTLS_MPI_WINDOW_SIZE 6` 中位数 1350 → 584 ms（详见 [compat/node-misc.md](compat/node-misc.md)）。**安全取舍**：试除耗时随候选数变，对同机计时侧信道弱于恒定时间 GCD。

## git

Git 2.56.1 + Expat 2.10.0（`tools/toolchain/build-git.sh` 调用 `build-curl.sh` 共享 libcurl/Mbed TLS/nghttp2/zlib；无 Perl/Python/Tcl 命令）。

- **多调用合一与布局**：`git-remote-http`、`git-http-fetch`、`git-http-push`（唯一用到 expat）、`git-http-backend` 分编共 ~9.1 MB，脚本不改 git 源码重编各主文件重命名 `cmd_main` 经 `git-http.c` 合一为 `git-remote-http.wasm`（链接 3.17 MB、预处理 4.95 MB、gzip 1.74 MB；HTTP/2 占 ~0.18 MB）。依赖 BusyBox `/bin/sh`（toolbox shell 不展开 `"$@"`）与 `/usr/libexec/git-core` 软链（`git-remote-https` 为 https:// 必需，见 [architecture.md](architecture.md#默认系统)）。
- **SSH 与外部服坑**：`ssh://` 走盒内 `ssh`（仅通网关或 Node 直连，fetch 网络不可用，无自动测试）；BusyBox `httpd` 不支持分块请求体与 CGI PUT，推送超 `http.postBuffer`（默认 1 MiB）经 BusyBox `httpd` 会断连（调大 `http.postBuffer` 或换服务器）。将 `H5BOX_NET_HTTP` / `H5BOX_NET_HTTPS` / `H5BOX_NET_WRONG_NAME` / `H5BOX_NET_CA` 指向外部服时，`tests/integration/http-cases.ts`（含 `40-http.mjs`）会直接测外部服。
- **实测数字**：Chromium 对 1,000 文件仓库 `add` 0.3–0.7 s、`commit` 0.15–0.2 s、`status` ~0.1 s、`gc` ~1 s；Node 宿主经 `tlsproxy` 智能克隆小仓 ~1.15 s、推 3 MiB ~1.6 s。

## Python

`tools/toolchain/build-python.sh` 输出 `python3.wasm`、`python3-lib.tar.gz` 与供交叉编译扩展用的 `python3-dev.tar.gz`（不进镜像；需 `wali-musl-ssize-max.patch`，否则启动即报 `too many digits in integer`；`os.pidfd_open`/`os.preadv(flags=)` 需 `sc2`+ 镜像）。

| 部件 | 版本 | 来源与要点 |
| --- | --- | --- |
| CPython | 3.14.10 | python.org（`patches/python-*.patch`）；3.14 `_pyrepl` 只要 `termios`，不要 readline/curses |
| OpenSSL | 3.5.9（LTS 至 2030-04） | GitHub；`ssl` 只认 OpenSSL API；`linux-generic32` 无汇编，**必加 `-fvisibility=hidden`** |
| SQLite | 3.54.1 | sqlite.org；线程安全 + FTS5 + 数学函数，共用 `sqlite-noshm.c`（无共享内存 VFS，防跨进程 WAL 后提交静默覆盖先提交、事务丢失） |
| zlib / libbz2 / liblzma / libzstd | 1.4 / 1.0.8 / 5.8.4 / 1.5.7 | 静态编入，分别支撑 `zlib`/`bz2`/`lzma`/`compression.zstd`（含多线程） |
| pip | 26.2.2 | CPython 自带 `ensurepip` |

- **关键约定与缺失项**：
  - 91 个标准库 C 扩展全静态编入（启动不装库）；**缺失**：`ctypes`、`tkinter`/IDLE/`turtle`、`curses`、`readline`、`dbm.gnu`/`ndbm`（`dbm` 用 `dbm.sqlite3`）、uuid C 部分、`test` 包。
  - 交叉编译须先编同版本构建机 Python（带 zlib 供 `ensurepip`）；`mkrootfs` 补 `/etc/ssl/cert.pem → certs/ca-certificates.crt`（OpenSSL 默认 CA）、`/usr/bin/pip → pip3` 与 `/etc/pip.conf`（关 root 警告与版本检查）。`python-wali-platform.patch` 使 `platform.libc_ver()` 返回 `('musl', '1.2.3')`。
  - **不用 `python314.zip`**：标准库以文件树存放并预编 **unchecked-hash `.pyc`**（镜像文件时间统一为 `IMAGE_EPOCH` 或 `$SOURCE_DATE_EPOCH`，时间戳 pyc 会全部失效重编；源码仅 traceback 时才下载）。Chromium 本地服实测：文件树首次 `python3 -c pass` 下 5.84 MiB / 986 ms、热启动 207 ms；zip 首次即整文件下 14.47 MiB / 1584 ms、热启动 362 ms。
  - **C 栈溢出坑**：脚本把主栈与线程栈均设为 1 MiB（对齐 `wali-cc`，避开 musl 默认 128 KiB），但浏览器引擎栈会先用完——经 C 的深递归（深层 `json.loads`、递归 `__repr__`）在 Chromium 几百层即 `SIGSEGV`（Node 多几倍）而非 `RecursionError`；纯 Python 递归不受影响。
- **`multiprocessing`**：`fork`/`forkserver`（Linux 3.14 默认，走 `SCM_RIGHTS`）/`spawn` 的 `Process`/`Pool`/`Queue`/`Lock`/`Semaphore`/`Event`/`Condition`/`Pipe`/`Manager` 均可用（命名信号量走内核 `wali-musl-process-shared.patch`；须配 `ac_cv_broken_sem_getvalue=no` 否则 `Queue.qsize()` 抛 `NotImplementedError`）。**不可用**：`Value`/`Array`（需 ctypes 与共享内存）、`shared_memory`（`shm_open` 得 `ENOSYS`）、`Barrier`（状态在共享映射副本里，进程间不可见致超时）。
- **体积与微基准**：链接须带 `-Wl,--strip-debug`（CPython 默认带 `-g`，去掉前达 35.8 MB，误删会令预处理前后产物翻倍）；链接 14.18 MB、预处理后 20.73 MB（动态装载 +3.9% / 启动 +2–3 ms；bz2/lzma/zstd 三库 +5.3% / 启动不变），`python3-lib.tar.gz` 12.5 MB。启动基线：Node 新盒首次 `python3 -c pass` 432–469 ms、热启中位 61–75 ms、REPL 出提示符约 0.7 s。以下静态期对照原生无 PGO `gcc -O3` CPython 3.14.10（整体慢 2–4×，sha256 无汇编慢 ~5.5×，Asyncify 占 ~30–60%）：

| 微基准 | 原生 | box（Node） | box（Chromium） |
| --- | --: | --: | --: |
| fib(25) / nbody | 7.7 / 77 ms | 21.5 / 203 ms | 27.6 / 222 ms |
| dict/str / json / regex | 11.5 / 8.2 / 48 ms | 39 / 34 / 115 ms | 38 / 27 / 118 ms |
| sha256 4 MiB / sort 200k | 3.1 / 42 ms | 17 / 102 ms | 18 / 85 ms |

### C 扩展

解释器可 `import` 经 `prepare-wasm` 处理的侧模块 `<名>.cpython-314-wasm32-linux-muslwali.so`（或 `.abi3.so`）。`sysconfig.get_platform()` 为 `linux-wasm32-wali`，pip 只接受 `linux_wasm32_wali` 与 `any` 标签（拒绝 manylinux/musllinux/emscripten/pyodide；Pyodide ABI 在 `long` 宽度/errno/结构体上完全不同，见 [dynamic-loading.md](dynamic-loading.md)）。盒内无编译器，`pip install` 纯 sdist 的 C 扩展会失败。

- **能力边界与坑**：
  - **签名跳板**：`python-wali-trampoline.patch` 仅覆盖 CPython 注册的调用点（`PyCFunction`/getter/setter/`tp_call`，详表见 [dynamic-loading.md](dynamic-loading.md)），类型槽与库间回调签名不符仍会 trap，须逐包修。
  - **扩展栈上 `fork`**：默认帧计数模式下回调里 `os.fork()` 得 `ENOSYS`，须给该包 `asyncify=yes`（`--side-asyncify`），但**与 C++ 异常互斥**。
  - **C++ 异常与 pybind11**：`kiwisolver`/`contourpy`/`matplotlib` 用 `-fwasm-exceptions`；pybind11 3.1.0 把 `long` 经 `ssize_t` 截为 32 位，需打 `wheels/pybind11-long-wider-than-ssize_t.patch`（`matplotlib` 用；`contourpy` 接口仅用 `py::ssize_t`/`size_t` 未打）。
  - **Rust 扩展（PyO3 + maturin）**：`jiter`/`pydantic-core`/`rpds-py` 在 Rust 镜像以目标定义副本 `wasm32-wali_side-linux-musl` 构建（绕过 `target-lexicon` 第五段校验），**`panic=abort` 会以 SIGABRT 杀掉整个进程**（原生为可捕获的 `PanicException`）。
  - **`long` 宽于 `Py_ssize_t` 与无 `ctypes`**：CPython 自身 `sum()`（`python-sum-long-wider-than-ssize_t.patch`）及 Pillow/matplotlib 均曾截断 64 位 `long`；顶层 `import ctypes` 的包须改惰性导入（如 `pandas-lazy-ctypes.patch`）。
- **wheel 构建约定（`tools/toolchain/wheels/build.sh` 与 `tools/wheels.mjs`）**：
  - `build.sh` 默认 C 镜像 `h5box-toolchain:d6x`、Rust 镜像 `h5box-toolchain-rust:w12`（完整配方接口与环境变量见脚本头；23 个配方清单见 `tools/toolchain/wheels/` 与 [third-party-programs.md](third-party-programs.md)）。编译日志出现 `signature mismatch` 即失败；`undated` 守卫禁止把构建日期编入 wheel 破坏可复现性；自动预编 unchecked-hash `.pyc`（`tests/` 除外，`PYC=no` 关）。
  - **易踩配方坑**：
    - 给 setuptools 的 C 编译选项**放 `CPPFLAGS` 而非 `CFLAGS`**（环境变量 `CFLAGS` 会顶掉解释器的优化与 `-DNDEBUG`，`pip_wheel` 拒绝它）；**但 setuptools 编 C++ 只用 `$CXX`/`$CXXFLAGS`**，须显式写 `-O2 -DNDEBUG`（见 `kiwisolver.sh`）。
    - 静态链入的 C 库用 `cmake_lib`（`-fvisibility=hidden`）并以 `linked_in` 复核无符号泄漏（漏链函数会被 wasm-ld 做成导入撞上解释器自带 zlib）；头文件硬编码 `visibility("default")` 的库须在编译期取消导出（FreeType 覆写 `FT_PUBLIC_FUNCTION_ATTRIBUTE`、libwebp `-DWEBP_EXTERN=extern`、OpenJPEG `-DOPJ_STATIC`，见 `pillow.sh`/`matplotlib.sh`）。
    - meson 1.12 编子项目只认全局 `c_args`（`-Dsub:c_args` 无效），构建机 Python 无 lzma 须配方先解 `.tar.xz`，且须关 LTO（`-Db_lto=false`）防止 `sjlj` 降级推迟到链接期丢失标志。
    - 库内 `setjmp`/`longjmp`（libjpeg、libpng、FreeType、Qhull）用 Wasm 异常 + `ffmpeg/sjlj.c` 避开 Asyncify；构建期需 numpy 头文件的包（pandas）用仅含 `get_include()` 与头文件/`.pxd` 的替身包挂上 `PYTHONPATH`。
  - **发布与打镜像前必跑 `node tools/wheels.mjs check`**：pip 26.2.2 不校验本地 wheel 的 `RECORD`，也会照装未预处理 `.so`（到 `import` 才报 `not prepared for h5box`），且 PyYAML 编不出扩展时会静默退回纯 Python；`mkrootfs --wheels` 自动检查（装法见 [images.md](images.md)）。自建扩展手动交叉编译流程见 `tools/toolchain/python-cross.sh` 文件头。

## sqlite3

`tools/toolchain/build-sqlite3.sh` 静态编译 SQLite 3.54.1（同 Python / Node 原生库，公有领域）与 `linenoise` `a473823`（BSD-2-Clause）。

- **取舍与约束**：共用 `sqlite-noshm.c`（WAL 仅独占锁，[node-sqlite.md](node-sqlite.md)）、`SQLITE_MAX_MMAP_SIZE=0`（映射是副本、写不到）、单线程、无 `.load`、无 zlib/Tcl；行编辑用 `linenoise`（只要 `termios`，支持历史与表/列名 Tab 补全，无 `^R` 搜索，避免 GPL readline + curses）。
- **体积与预处理**：`sc3` 起 `.system`/`.shell` 经 `posix_spawn` 不导入 `SYS_fork`，**不过 Asyncify**（链接 2,259,481 B、预处理 2,167,629 B、gzip 818 KB、耗时 ~0.9 s；旧 `w5` 带 Asyncify 为 3.56 MB / gzip 1.21 MB）。

## llama.cpp

`tools/toolchain/build-llama.sh` 输出四合一 `llama.wasm`（`llama-cli`/`llama-server`/`llama-bench`/`llama-perplexity`，CPU + WebGPU，带 OpenSSL）：源码按提交或 sha256 钉死、取完后不联网，可重复构建（取源码时另从 nodejs.org 与 npm 取 Node 和聊天网页的依赖，只为生成许可清单）；取舍、补丁与数字见 [llama.md](llama.md#1-构建)。

## FFmpeg

`tools/toolchain/build-ffmpeg.sh` 输出单个多调用程序 `ffmpeg.wasm`（以 `ffprobe` 软链启动即 `ffprobe`，不改源码经 `ffmpeg/multicall.c` + `multicall.mk` 合成：分开 26.3 + 26.1 MB，合一 26.4 MB；无 ffplay）。

| 部件 | 版本 | 许可 | 默认（LGPL） | GPL（`FFMPEG_GPL=1`） | 来源 |
| --- | --- | --- | --- | --- | --- |
| FFmpeg | 9.0.2 | LGPL-2.1+ / GPL-2.0+ | ✓ | ✓ | ffmpeg.org |
| openh264 | 2.7.0 | BSD-2-Clause（注：Cisco 仅为其官方二进制担 H.264 专利） | ✓ | ✓ | GitHub |
| libvpx（仅编码器） | 1.17.0 | BSD-3-Clause + PATENTS | ✓ | ✓ | GitHub |
| Opus / libogg / libvorbis | 1.6.1 / 1.3.6 / 1.3.7 | BSD-3-Clause | ✓ | ✓ | downloads.xiph.org |
| LAME | 4.0 | LGPL-2.0-or-later | ✓ | ✓ | SourceForge |
| libwebp（含 webpmux/sharpyuv） | 1.6.0 | BSD-3-Clause + PATENTS | ✓ | ✓ | downloads.webmproject.org |
| dav1d | 1.5.4 | BSD-2-Clause | ✓ | ✓ | downloads.videolan.org |
| zlib | 1.4 | Zlib | ✓ | ✓ | GitHub |
| x264 / x265（8 位） | `b35605ac` / 4.2 | GPL-2.0-or-later | | ✓ | videolan.org |
| libc++ / libc++abi & wali-musl | LLVM 23.1.4 / `243ec00` | Apache-2.0 WITH LLVM-exception / MIT | ✓ | ✓ | 工具链镜像 |

- **取舍与约束**：
  - **编解码能力与不做软件 AV1 编码**：默认版 `openh264` 仅支持 H.264 Constrained Baseline（GPL 版 `x264` 才有 High / High 10）；其余外部库补编码器与 dav1d AV1 解码（FFmpeg 自带软解绝大部分格式）。不做软件 AV1 编码：试编 libaom 3.15.3 静态库占 3.8–6.2 MB（程序大 >10%）且无 wasm 汇编过慢，SVT-AV1 快路径为 x86 汇编、rav1e 为 Rust 均未试，由 `av1_webcodecs` 补上；也因此集成测试无法合成 AV1 输入，dav1d 证据依赖 fate-suite 样本（[architecture.md](architecture.md#ffmpeg)）。
  - **不编 `https://`**：FFmpeg 9 中仅 Mbed TLS 列在 `--enable-version3`（LGPLv3/GPLv3）受限列表，OpenSSL ≥ 3.0 不在受限列表、GnuTLS 为 LGPL（注：`build-ffmpeg.sh` 头注释笼统写成都会变 LGPL 3）；三者均未编入，将 TLS 许可与体积取舍留给用户；用 `curl -sL https://… | ffmpeg -i - …` 替代（`http://` 直通）。输入输出设备仅开 `lavfi` 与 `oss` 输出（`/dev/dsp`）。
  - **SIMD、异常与栈**：默认 `-msimd128`（FFmpeg 9 自带手写 wasm SIMD 仅覆盖 HEVC IDCT/SAO，其余全靠编译器自动向量化；不开 relaxed-simd，Safari 27.3 仍为测试版，[browser-capabilities.md](browser-capabilities.md)）；libvpx 每帧 `setjmp` 经 Wasm 异常 + `ffmpeg/sjlj.c` 免 Asyncify；`ffmpeg/startup.c` 设默认线程栈 1 MiB（无保护页防静默溢写；WebKit 内存预留已挪至内核）；补丁 `ffmpeg-configure-pthread-cancel.patch`（见 [坑](#坑)）与 `ffmpeg-webcodecs.patch`（按名选用的 `*_webcodecs`，约 +24 KB，详述与性能见 [architecture.md](architecture.md#ffmpeg)）。
  - **FATE 预处理坑**：构建树里的 `ffmpeg`/`ffprobe` 被 `llvm-strip` 剥了 `target_features` 会令 Binaryen 断言失败，跑 `tools/toolchain/ffmpeg/fate.mjs` 须预处理未剥离的 `ffmpeg_g`/`ffprobe_g`。
  - **体积与复现**：默认版预处理后 26.95 MB（gzip 9.23 MB，只加信号检查，51,863 个循环约 16 s），GPL 版 30.73 MB（gzip 10.28 MB）；逐字节复现须用同名 `FFMPEG_SRC`（configure 参数与 `--prefix` 编进程序）。

## Wayland 客户端栈：libwayland、libxkbcommon、SDL3

`tools/toolchain/build-wayland.sh`（需 `g2`+ 镜像）静态编译客户端库装入 `$WAYLAND_SRC/wayland-root/usr`，并产出 `wl-client.wasm` 与 `sdl3-demo.wasm`。

| 部件 | 版本 | 许可 | 来源（sha256 见脚本头） |
| --- | --- | --- | --- |
| Wayland（client/cursor/egl；构建机 `wayland-scanner`） | 1.24.0 | MIT | gitlab.freedesktop.org（`82892487…`） |
| wayland-protocols（`xdg-shell`、`text-input-unstable-v3`） | 1.45 | MIT（text-input 为 HPND 式） | gitlab.freedesktop.org（`4d2b2a9e…`） |
| libxkbcommon（无 X11/注册表/工具） | 1.13.2 | MIT / X11 / HPND / DEC（见其 `LICENSE`） | GitHub（`acc4d5f7…`） |
| SDL3（Wayland 视频 + 软绘 + OSS 音频） | 3.4.20 | Zlib | GitHub（`f3bb06f5…`） |
| Meson（仅构建期，不进产物） | 1.12.1 | Apache-2.0 | GitHub（`ab0a6ca0…`；libxkbcommon 1.13 要 ≥1.4，镜像为 1.3.2） |

- **关键补丁与约束**：
  - **`wayland-no-ffi.patch`**：wasm32 无 libffi，利用 Wayland 消息参数均为 32 位整数/指针按参数个数（≤20）分派调用；**监听回调必须严格匹配消息参数个数与类型**，否则 Wasm 间接调用直接 trap（x86 上能糊过去）。
  - **libxkbcommon**：盒内无 `/usr/share/X11/{xkb,locale}`，键表全由合成器下发（`xkb_keymap_new_from_names` 失败，启动 stderr 报缺 Compose 文件、无死键）。
  - **SDL3 三补丁**：`sdl3-wayland-framebuffer.patch`（Wayland 驱动无软件帧缓冲，补双 `wl_shm` XRGB8888 缓冲）、`sdl3-wayland-no-egl.patch`（不开 GL 时不查 `egl.pc`）、`sdl3-no-dynapi.patch`（去动态 API 跳转表，示例链接产物由 2.24 MB 降至 1.51 MB）。
  - **预处理与体积**：`wl-client.wasm` 不 fork 不过 Asyncify（预处理 112 KB / gzip 45 KB）；`sdl3-demo.wasm` 因 SDL 消息框（zenity，留有 `vfork` 退路）导入 `fork` **须过 Asyncify**（预处理 1.96 MB / gzip 582 KB）。客户端实测行为见 [display.md](display.md#真实的客户端)。

### 声音（OSS）

盒内经 `/dev/dsp` 播放声音（[audio.md](audio.md)）。sysroot 已有 `sys/soundcard.h`（引 UAPI `linux/soundcard.h`），无需改镜像，各脚本构建后均硬检开关生效：

- **SDL3**（`build-wayland.sh` 与 `build-gles.sh`）：传 `-DSDL_AUDIO=ON -DSDL_OSS=ON`（Linux 默认关），核对 `SDL_AUDIO_DRIVER_OSS`；不设 `SDL_AUDIODRIVER` 即默认走 OSS；音频子系统令三个 SDL 程序各增 42–104 KB。
- **FFmpeg**（`build-ffmpeg.sh`）：传 `--enable-outdev=oss`，核对 `config_components.h`（**非 `config.h`**）中的 `CONFIG_OSS_OUTDEV`；约增 10 KB。

## foot：终端与它的库

`tools/toolchain/build-foot.sh`（需 `g5`+ 镜像，同 `$WAYLAND_SRC` 先跑 `build-wayland.sh`）复制 `wayland-root` 为 `foot-root` 静态编译 `foot.wasm` 与 `fc-cache.wasm`。

| 部件 | 版本 | 许可 | 来源（完整 sha256 见脚本头） |
| --- | --- | --- | --- |
| foot | 1.28.0 | MIT | codeberg.org/dnkl/foot 发布包（带 `.sig` 那份，`ee73c292…`） |
| fcft（Meson 子项目） | 3.3.3 | MIT | codeberg.org/dnkl/fcft（`bb298772…`） |
| tllist（子项目） | 1.1.0 | MIT | codeberg.org/dnkl/tllist（`a1f0ce0d…`） |
| wayland-protocols（子项目） | 1.45 | MIT | 同 [Wayland 客户端栈](#wayland-客户端栈libwaylandlibxkbcommonsdl3)（`4d2b2a9e…`） |
| pixman | 0.46.4 | MIT | cairographics.org（`a098c339…`，无 CPU SIMD） |
| FreeType | 2.15.0 | FTL（FTL/GPL-2.0 取 FTL） | savannah.gnu.org（`93cd47eb…`） |
| Expat | 2.10.0 | MIT | GitHub（`c624ba29…`） |
| fontconfig | 2.18.4 | HPND-sell-variant & MIT & Unicode-TOU | gitlab.freedesktop.org（`95013637…`） |
| HarfBuzz / utf8proc（仅 `FOOT_SHAPING=1`） | 15.2.0 / 2.12.0 | MIT-Modern-Variant / MIT（含 Unicode 数据） | GitHub（`e2ec4909…` / `f564011d…`） |

- **关键坑与取舍**：
  - **必传 `--buildtype=release -Doptimization=2`**：仅给 `-Doptimization=2 -Ddebug=false` 时 Meson 仍为 `debug` 并定义 `_DEBUG`，foot 每次启动会跑单测并因缺 XKB 数据向 stderr 刷错。
  - **FreeType `setjmp`**：光栅化每画字形都 `setjmp()`，改用 Wasm 异常 + `ffmpeg/sjlj.c` 并入 `libfreetype.a` 避开热路径 Asyncify（`foot` 仅因起 shell 的 `fork` 过 Asyncify；`fc-cache.wasm` 不过 Asyncify）。
  - **`foot-ime-done-serial.patch`**：修 foot 1.28.0 丢弃序号落后 `done` 致输入法丢字（[display.md](display.md#输入法)）。
  - **默认不链 HarfBuzz/utf8proc**：实测（开 IME 前对照）`FOOT_SHAPING=1` 令 `foot.wasm` 预处理后由 3.38 MB（gzip 1.13 MB）涨至 4.67 MB（gzip 1.50 MB，gzip +32%）；当前开 IME 打补丁后约 3.39 MB（gzip 1.14 MB）；盒内基础等宽字体无须塑形，组合字符不塑形也能画。
  - **`foot-data.tar.gz`**（410 KB，`tools/toolchain/foot-data.mjs`，需程序包里有 matplotlib wheel）：取 DejaVu Sans Mono 2.35 常规/粗体（省 ~505 KB 斜体，由 `fonts.conf` 斜切），用 `fc-cache.wasm` 在 Node 盒内按 `IMAGE_EPOCH` 预建缓存（配置细节见 [display.md](display.md#foot终端)）。

## CJK 字体层

`node tools/toolchain/fonts-cjk.mjs out/foot demo/apps [--image …]` 产出按需数据包 `fonts-noto-sans-sc.tar.gz`（可选 `.h5img`，用法见 [images.md](images.md)），需 `build-foot.sh` 的 `fc-cache.wasm`。

- **来源与选型**：Noto Sans SC 2.004 常规体 `NotoSansSC-Regular.otf`（8,331,336 B，SIL OFL 1.1，取自 GitHub `notofonts/noto-cjk` `18_NotoSansSC.zip`）。选地区子集 SC（GB 18030 汉字 + 假名，无韩文，7.95 MiB）而非全地区 Mono CJK SC（含韩文两字重 27.8 MB；终端里拉丁字母仍由 DejaVu Sans Mono 绘制、汉字天然双宽，不必用等宽版）；只带常规体靠 fontconfig `embolden` 出粗体省 8.5 MB。
- **缓存目录坑**：`tools/toolchain/fonts/65-noto-sans-sc.conf` 须显式列 `/usr/share/fonts/noto-sans-sc`——`foot-data` 预建的 `/usr/share/fonts` 缓存按目录时间戳命中，不会自动发现新挂载的子目录。

## LVGL：小部件演示

`tools/toolchain/build-lvgl.sh`（依赖 `build-wayland.sh`）静态编译 LVGL 示例，不 fork 不用 setjmp，预处理只加信号检查。

| 部件 | 版本 | 许可 | 来源（完整 sha256 见脚本头） |
| --- | --- | --- | --- |
| LVGL（库与 `demos/widgets`） | 9.6.0 | MIT（`LICENCE.txt`；内置 UNSCII 公有领域，Montserrat 见下） | GitHub tag `v9.6.0.tar.gz`（`b20ee3ac…`） |
| wayland-protocols（`xdg-shell.xml`、`xdg-output-unstable-v1.xml`） | 1.45 | MIT | 同 [Wayland 客户端栈](#wayland-客户端栈libwaylandlibxkbcommonsdl3)（`4d2b2a9e…`） |

- **`patches/lvgl-wayland-memfd.patch`**：LVGL 驱动用 `shm_open`，但盒内 `shm_open` 按设计返 `ENOSYS`（无跨进程共享内存），改为 `memfd_create`（与 libwayland-cursor/SDL/foot 一致）。
- **字体取舍**：默认仅内置公有领域 UNSCII 16（预处理 1.06 MB / gzip 390 KB）；`LVGL_FONTS=montserrat` 带 Montserrat 12–24 与符号（1.16 MB / gzip 441 KB），注意其字形源自 SIL OFL 1.1 而 LVGL 的 `LICENCE.txt` 未标明。客户端配置见 [display.md](display.md#lvgl小部件演示)。

## libdbus：盒里程序的会话总线客户库

`tools/toolchain/build-dbus.sh` 静态编译 `dbus-1.14.10`（dbus.freedesktop.org，`ba1f21d2…`）客户库 `libdbus-1.a`（588 KB），供 rfd 0.17 经 `rust/static-dl.sh` 静态应答 `dlopen("libdbus-1.so.3")`（见 [portal-chooser.md](portal-chooser.md)、[toolchain-rust.md](toolchain-rust.md#选择框经-portal)）。

- **许可**：源码 `COPYING` 为 Academic Free License 2.1 或 GPL-2.0+ 二选一，办公程序取宽松的 **AFL-2.1**。
- **严禁拉入子进程调用**：除 `--disable-x11-autolaunch` 外，`dbus-sysdeps-unix.c` 仍有配置关不掉的 `fork`/`execv`/`execvp` 引用（`unixexec:` 传输等）；脚本用 `CPPFLAGS` 宏重命名并并入 `tools/toolchain/dbus-no-spawn.c`（返回 `ENOSYS`），末尾用 `llvm-nm` 硬检归档不含任何起进程符号，确保链它的 Rust 应用不过 Asyncify。

## OpenGL ES：libEGL、libGLESv2 与示例

`tools/toolchain/build-gles.sh`（需 `g5`+ 镜像，同 `$WAYLAND_SRC` 先跑 `build-wayland.sh`）构建 `libEGL.a`（52 KB）、`libGLESv2.a`（61 KB）装入 `wayland-root`（提供 `egl.pc`/`glesv2.pc`）及 4 个程序（详述见 [gui.md](gui.md)）。

| 部件 | 版本 | 许可 | 来源（sha256 见脚本头） |
| --- | --- | --- | --- |
| Khronos EGL 头文件 | EGL-Registry `00de6df1…` | Apache-2.0 / MIT（`khrplatform.h`） | GitHub 原始文件 |
| Khronos GLES 2/3 头文件 | OpenGL-Registry `6af574a1…` | MIT / Apache-2.0（`*platform.h`） | GitHub 原始文件 |
| mesa-demos（`es2gears`/eglut/`matrix.c`） | 9.0.0 | MIT（文件头声明） | archive.mesa3d.org（`3046a3d2…`） |
| SDL3（另编带 OpenGL ES + 手柄子系统） | 3.4.20 | Zlib | 同 [Wayland 客户端栈](#wayland-客户端栈libwaylandlibxkbcommonsdl3)（`f3bb06f5…`） |

- **代码生成与完备检查**：`node tools/gen-gles.mjs` 从 `src/gpu/commands.ts` 同步生成 `gles/commands.h` 与 `src/gpu/dispatch.ts`（`--check` 进单测）；脚本用 `llvm-nm` 硬检 `GLES3/gl3.h` 声明的全部 `gl*` 均已定义。
- **客户必传 `pkg-config --cflags egl`（`-DWL_EGL_PLATFORM`）**：WALI `long` 64 位、指针 32 位，缺该宏时 `eglplatform.h` 把 `EGLNativeWindowType` 定义为 `unsigned long`，与先含 `wayland-egl.h` 时的指针布局冲突。4 个示例均带 `-Wl,--fatal-warnings` 拦签名冲突。
- **窗口改大小**（`wl_egl_window_resize` 回调）：照 Mesa，本帧尚未开画（自 `eglMakeCurrent`/上次交换以来状态变更命令计数 `h5_gl_changes()` 未变）则当场改尺寸，已开画则延至交换后再改（避免 Worker 改画布尺寸清掉本帧内容）；非当前面延至 `eglMakeCurrent`。解决 eframe（glutin）resize 后紧接画一帧且不调 `eglMakeCurrent` 缩在一角的问题；`libEGL.a` 为静态库，改它须重编客户程序。
- **其余约束与体积**：`ring.c` 直接导入 `wali.SYS_futex`（不走 `syscall()`，兼容 `g5`/`g12` 并避开整张分发表）；`es2gears` 用 `gles/eglut-h5box.c` 替代需 libdecor 的上游 Wayland 层；SDL3-gl 保留 Linux 手柄子系统（Dear ImGui `SDL_INIT_GAMEPAD` 必需，`sdl3-gl-demo` 大 11%）；仅 `sdl3-gl-demo` 因 SDL 消息框过 Asyncify。预处理后体积（镜像 `g12`）：`gles2-demo` 140 KB、`es2gears` 123 KB、`gles3-check` 113 KB、`sdl3-gl-demo` 2.26 MB（gzip 657 KB）。Rust 链接见 [toolchain-rust.md](toolchain-rust.md#wgpu-与-winit)。

## WebGPU：libwebgpu 与示例

`tools/toolchain/build-webgpu.sh`（需 `g12`+ 镜像，同 `$WAYLAND_SRC` 先跑 `build-wayland.sh`）编译 `libwebgpu.a`（112 KB）与 `webgpu.pc` 装入 `wayland-root` 及 3 个示例（详述见 [webgpu.md](webgpu.md)）。

| 部件 | 版本 | 许可 | 来源 |
| --- | --- | --- | --- |
| webgpu-headers `webgpu.h` | `a1dc77409bb2b8bd80540cbf4b8db219e123e909` | BSD-3-Clause | GitHub 原始文件，镜像 sysroot 核对 `webgpu.h`（`0314dc40…`）与 `LICENSE`（`17420d36…`） |
| webgpu-headers `webgpu.json`（仅给生成器） | 同上 | BSD-3-Clause | `5f576cc3…`（生成的 `src/gpu/webgpu-api.ts` 带声明与许可全文） |

- **生成与检查**：`node tools/gen-webgpu.mjs` 同步生成 `webgpu/wgpu-gen.h` 与 `rust/h5box-wgpu/src/ffi.rs`（`--check` 进单测；换 `webgpu.h` 时先 `--from webgpu.json --commit <提交>` 重写 `src/gpu/webgpu-api.ts` 并保持 op 编号）；`wgpu-gen.h` 用 `_Static_assert` 核对结构体大小；脚本硬检 `webgpu.h` 全部 202 个 `WGPU_EXPORT` 均有定义。
- **结构与体积**：`surface.c` 单独成目标文件，无表面的计算程序（`wgpu-compute`）不链 Wayland；与 GLES 共用 `gles/ring.c`（双链只进一份）；全部不过 Asyncify，链接带 `-Wl,--fatal-warnings`。预处理后体积：`wgpu-triangle` 150 KB、`wgpu-compute` 88 KB、`wgpu-windows` 123 KB；链入程序净开销（strip 后扣空程序）：全库含 `libwayland-client` 121.6 KB（gzip 38.6 KB），仅建放一个 instance 31.5 KB（gzip 13.1 KB）。

## raylib 与 Dear ImGui

`tools/toolchain/build-raylib.sh` 与 `tools/toolchain/build-imgui.sh` 均在 `build-wayland.sh` + `build-gles.sh` 之后于同 `$WAYLAND_SRC` 构建；`build-imgui.sh` 还依赖 `build-webgpu.sh` 故需 `g12`+ 镜像。

| 部件 | 版本 | 许可 | 来源（sha256 见脚本头） |
| --- | --- | --- | --- |
| raylib（含 GLFW 3.5.1、Wayland 协议、stb_image_resize2） | 6.2 | Zlib（rprand 部分公有领域；协议 MIT；stb MIT/Unlicense） | GitHub（`df7a1312…`） |
| Dear ImGui（含 SDL3 / OpenGL3 / WebGPU 后端与两官方示例） | 1.93.0 | MIT（`imstb_*.h` MIT/公有领域） | GitHub（`f7bf6bc7…`） |

- **raylib 走 GLFW 不走 SDL**：GLFW 不 fork 故不过 Asyncify（`raylib-demo` 预处理 816 KB / gzip 270 KB），SDL 消息框 fork 会把整个程序拖进 Asyncify（`imgui-demo` 由 2.74 MB 涨至 3.59 MB）。GLFW 逐文件编译并以 `raylib/glfw-modules.c` 替换 `posix_module.c`（静态给函数表，替代 `dlopen`）；无 `libdecor` 时 GLFW 走 `xdg-decoration` 由合成器画框；不含音频/3D 模型/文件格式。
- **Dear ImGui**：官方示例原样编译，GLES 版用 `-DIMGUI_IMPL_OPENGL_ES3` 链 `build-gles.sh` 的 `libSDL3.a`；WebGPU 版用 `-DIMGUI_IMPL_WEBGPU_BACKEND_WGVK`（匹配上游核心 `webgpu.h`）同时链 `webgpu` 与同一份带 EGL 的 SDL3；均带 `-Wl,--fatal-warnings`，GLES 版带 `pkg-config --cflags egl`（WebGPU 版带 `pkg-config --cflags webgpu`）。预处理后体积（镜像 `g12`）：`imgui-demo` 3.59 MB（gzip 1.16 MB）、`imgui-wgpu-demo` 3.63 MB（gzip 1.17 MB）。

## GNU 用户态与常用工具

各 `tools/toolchain/build-<名>.sh` 共用 `tools/toolchain/gnu.sh`（交叉编译 `--prefix=/usr --disable-nls`、按包名打 `patches/<包>-*.patch`、注入 musl 交叉答案并关 gnulib 不可编的 `sigsegv` 恢复、日志出现 `signature mismatch` 即失败）。历史产物在 `w10` 上编，仅经 `posix_spawn`/`syscall()` 拉入 `fork` 的程序（`make`/`zip`/`sed`/`patch`/`tput`/`xz`/`pgrep`）已随 `sc3` 重编去 Asyncify（明细见 [third-party-programs.md](third-party-programs.md)）。各包版本、许可、体积、补丁细节与 Debian 差异见 [userland.md](userland.md)，Rust 写的 `rg`/`fd` 见 [toolchain-rust.md](toolchain-rust.md)。

## 坑

- **LLVM 须 ≥ 21**：LLVM 20 没有 `muslwali` 目标，wasm32 `long` 为 32 位，编不了 `wali-musl`。
- **`long` 64 位而指针 / `size_t` / `ssize_t` / `Py_ssize_t` 32 位**（WALI 最高发坑源）：
  - `SSIZE_MAX`：musl 原定义为 `LONG_MAX`，存入 32 位 `ssize_t` 变负数（致 CPython 启动失败），`wali-musl-ssize-max.patch` 改为 `__INTPTR_MAX__`。
  - `CMSG_SPACE`：musl 原按 4 字节 `size_t` 对齐，x86-64 布局（与 `CMSG_NXTHDR`）按 8 字节 `long` 对齐，多条控制消息会少算缓冲；`wali-musl-cmsg-align.patch` 改为按 `long` 对齐。
  - 可变参数按 `long` 读 `int`：`fcntl(fd, F_DUPFD_CLOEXEC, 10)` 原按 64 位读高 32 位栈垃圾致随机 `EINVAL`，`wali-musl-fcntl-int-arg.patch` 改按 `int` 读。**未修**：`prctl` 仍有同类可变参数问题。
  - C++ `pthread_t`：musl 给 C++ 定义为 `unsigned long`（64 位）与 C 指针（32 位）签名冲突，导致 `pthread_self`/`join` 链接成陷入桩；`wali-musl-cxx-pthread-t.patch` 改为指针宽度。
  - 上游代码里在 `long`/`long long` 中找指针宽整数（`python-pointer-format.patch`、`jq-oniguruma-pointer-width.patch`）或假定 `long` 与 `size_t`/`ssize_t`/指针同宽（如 `long <= size_t` 断言、`%ld` 打 `size_t`、`(long)(void *)-1` 哨兵：curl、findutils、tree、procps、Python `sum()`、Pillow、matplotlib）都会出错。
- **`lrint()` / `lround()` 链接成陷入桩（含 C++ 未修缺口）**：LLVM 内建库调用表按 wasm32 常见的 32 位 `long` 给 `lrint`/`lround`（及 `f`/`l` 变体）签名，与 WALI 64 位 `long` 冲突；wasm-ld 仅报 `function signature mismatch` 警告并生成**调用即陷入的桩**（`-O0` 亦然）。`wali-cc` 已对 C/C++ 统一传 `-fno-builtin-lrint*`/`-fno-builtin-lround*`（对普通函数调用有效，但挡不住显式 `__builtin_*`）；**见到任何 `signature mismatch` 警告都须当错误查**。
  - **未修缺口（C++ `std::lrint` / `std::lround` 非 `double` 重载）**：实测（`sc3` + `-Wl,--fatal-warnings`）`double` 实参会选中 musl 非模板 `::lround(double)`/`::lrint(double)` 不出桩；`float`、`long double` 与整型实参会命中 sysroot libc++ 两份头文件 `include/c++/v1/__math/rounding_functions.h` 与 `__cxx03/__math/rounding_functions.h` 里写死的显式 `__builtin_lround*`/`__builtin_lrint*`，绕过 `-fno-builtin-*` 仍出陷入桩。当前可用 `-Wl,--fatal-warnings` 在链接期拦下并临时改调 `std::llround`/`std::llrint`。**修法与范围**：须在 `Dockerfile` 修补 sysroot 上述两份头文件（`#if defined(__wali__)` 改调 `::lrint*`/`::lround*` 或因 `sizeof(long) == sizeof(long long) == 8` 转调 `__builtin_llrint*`/`__builtin_llround*`；单改 `wali-cc` 拦不住显式内建）；经 `llvm-nm -u` 核实四套 `libc++.a`/`libc++abi.a` 均未引用它们，仅更新头文件、**无需重编四套 `libc++.a`**（曾静默链入陷入桩的 C++ 程序需重编）。
- **`main` 返回不刷 stdio 与分离线程泄漏**：`wali-musl` 原 `_start` 直调 `__proc_exit` 丢缓冲与 atexit，`wali-musl-exit-on-return.patch` 改调 `exit(r)`；原 `__unmapself` 打印 `unmapself TBD` 且每分离线程漏 1 MiB 栈，`wali-musl-detached-thread-exit.patch` 直接 `munmap` 后 `exit`（wasm 之后不再访存，无需换栈）。
- **`SIG_IGN` 是 `-2`**：WALI、`wali-musl` 与 `userland/include/wali.h` 均定义 `SIG_IGN` 为 `(void (*)(int))-2`（`0xfffffffe`，因 1 可能是合法函数表下标）。运行时在 `SYS_rt_sigaction` 中将 Linux 写法 `1`（如 Rust `libc` crate，且表项 1 无函数时）规范为 `-2`，写回旧值也为 `-2`。
- **`syscall()` 查表与去 `SYS_fork`**：`wali-musl` 的 `syscall(n, ...)` 仅认分发表内号，未列号静默回 `ENOSYS`（`wali-musl-syscall-var.patch` 补 `sched_*` 并删 stdout 报错、`sc2` 补 `pidfd_open`/`pidfd_send_signal`）；`sc1` 起移除 `SYS_fork`（防链入 `wali.SYS_fork` 拖全程序过 Asyncify），`syscall(SYS_fork)` 同 `SYS_vfork` 回 `ENOSYS`，要 fork 须直接调 `fork()`。
- **`posix_spawn` 与 `vfork`**：musl 原用 WALI 没有的 `clone(CLONE_VM|CLONE_VFORK)`；`sc3` 起 `wali-musl-posix-spawn-fork.patch` 让 `posix_spawn`/`posix_spawnp`（含 `system()`/`popen()`）改调 `wali.SYS_h5box_spawn` 不再 fork。`vfork()` 仍是 fork，`w10` 起经 `__fork_child()` 复位子进程 tid（防子进程 `abort()`/`raise()` 误发父进程；更早镜像编出的旧程序在 exec 前自发信号仍有此问题）。
- **进程共享同步原语**：进程间不共享内存，`wali-musl-process-shared.patch` 将命名信号量移入内核（`wali.SYS_h5box_sem_*`），`sem_init(pshared=1)` 与 `shm_open` 得 `ENOSYS`，`pthread_*attr_setpshared` 得 `ENOTSUP`。
- **无线程取消**：wasm 无 musl 汇编取消点，`pthread_cancel` 链接不上；configure 若用无原型声明探测会被 wasm-ld 静默链成桩而误判可用（如 `ffmpeg-configure-pthread-cancel.patch` 改查 `<pthread.h>`）。
- **异常与 Asyncify 边界**：Binaryen 132 的 Asyncify 能穿过 `try` 块，**不能从 `catch` 块或异常展开析构函数（`catch_all`）里展开**（余下代码照跑至块尾才陷入）；运行时因此在 catch 块内拒绝 `fork`（`ENOSYS`）与 `setjmp`。
- **库内 `setjmp` 免 Asyncify**：仅在库内跳转的 `setjmp`/`longjmp` 可用 `-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh` 链接 `tools/toolchain/ffmpeg/sjlj.c`（旧异常编码，Node 22 与三家浏览器及 `prepare-wasm` 信号检查均支持；已在 libvpx、FreeType、libjpeg、libpng、Qhull 验证）。从信号 handler `longjmp` 的程序（bash、BusyBox ash）仍走 Asyncify。
- **`jmp_buf` 按值复制**：bash 嵌套求值会整体复制再还原 `top_level`；运行时把快照槽号写入 `jmp_buf` 内（而非按内存地址索引），按值复制安全。
- **`llvm-strip` 剥 `target_features`**：不带参数的 strip 会删所有自定义段导致 `prepare-wasm` 中 Binaryen 断言失败；strip 必加 `--keep-section=target_features`。
- **Linux UAPI 与 musl 头文件包含顺序**：同时包含时须先含 libc 再含内核头文件（否则重复定义 `struct ethhdr` 等；`<linux/if_tunnel.h>` 须先含 `<netinet/ip.h>`），详见 [组成](#组成)。
- **构建与杂项**：
  - `config.sub` 不认 `muslwali`（`wali-configure` 传 `--host=wasm32-unknown-linux-musl`，过旧的须换新版）；`wali-cc` 剥离 GNU ld 的 `--start-group`/`--end-group`/`--warn-common`；镜像已补空库 `lib{crypt,util,xnet,resolv,c-printscan-long-double}.a`。
  - fork 服务器父进程关已移交连接须调 `mbedtls_net_close()` 而非 `mbedtls_net_free()`（后者先 `shutdown()` 断掉子进程连接）。
  - readline 在回显/重绘（系统调用）期间收到 `^C` 不会立刻回调 bash 事件钩子（需下一次按键），盒内系统调用窗口更长，测试发 `^C` 前须稍等。
  - **逐字节复现与目录路径有关**：FFmpeg（configure 参数与 `--prefix`）、CMake 编的 curl/`tlsproxy`/`git-remote-http`（断言路径）、Python（sysconfig）均将源码路径编进产物，比对校验和须使用同名源码目录；Python wheel 换输出目录时仅差 numpy `__config__.py`（记录构建解释器路径）与 Rust/maturin `.dist-info/sboms/`（记录构建目录）。
