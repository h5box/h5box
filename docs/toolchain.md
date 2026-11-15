# C 工具链运行手册

用真正的 libc（musl）把 C 程序编译成 h5box 能跑的 WALI 二进制。工具链全部在 Docker 镜像里，
宿主只需要 Docker；预处理（Asyncify）和运行在有 Node 的 h5box 仓库里做。

## 组成

| 部件 | 版本 | 来源 |
| --- | --- | --- |
| 目标三元组 | `wasm32-unknown-linux-muslwali` | LLVM 上游（≥ 21）；`long` 64 位、指针 32 位，结构体布局同 x86-64 |
| clang / wasm-ld | LLVM 23.1.4 | 官方发布包 `LLVM-23.1.4-Linux-X64.tar.xz`（校验 sha256），只解出编 C 要用的部分 |
| libc | wali-musl `243ec00` + `tools/toolchain/patches/` | 与 WALI 仓库 `wali.toml`、`Makefile` 的做法相同 |
| compiler-rt builtins | wasi-sdk 34 的 wasm32 builtins + `wali_rt.o` | 同 WALI 的 `toolchains/rt_builtins/update.sh` |

版本与 WALI 仓库（2026-10 的 `0aed9c2`，`toolchains/wali.toml`）推荐的一致。镜像约 1.5 GB，从零构建约
4 分钟（大头是下载 2 GB 的 LLVM 发布包），之后改脚本只重建最后几层，几秒钟。

## 构建镜像

```sh
tools/toolchain/build-image.sh          # docker build -t h5box-toolchain tools/toolchain
```

升级版本：改 `Dockerfile` 里的 `ARG`（`LLVM_VERSION` 与 `LLVM_SHA256` 要一起改，`WALI_MUSL_COMMIT`，
`WASI_SDK_VERSION` 与其 sha256），或用 `--build-arg` 覆盖。wasi-sdk 的 LLVM 大版本要和 LLVM 一致。

## 编译

`tools/toolchain/run.sh` 把当前目录挂到容器的 `/work`，以调用者的 uid 运行命令。镜像里：

- `wali-cc`：clang 包装，带目标、sysroot、`-pthread` 和 h5box 需要的链接参数（见下表）。像 `cc` 一样用。
- `wali-configure`：`wali-configure ./configure [参数]`，以交叉编译方式跑 autoconf 脚本。
- 环境变量已设好 `CC=wali-cc AR=llvm-ar RANLIB=llvm-ranlib NM=llvm-nm STRIP=llvm-strip`。

```sh
tools/toolchain/run.sh wali-cc -O2 -o hello.wasm hello.c
tools/toolchain/run.sh sh -c 'wali-configure ./configure --disable-nls && make -j"$(nproc)"'
tools/toolchain/run.sh make CC=wali-cc AR=llvm-ar     # Makefile 自己写死 CC 时
```

链接参数（`wali-cc` 只在生成可执行文件时加）：

| 参数 | 原因 |
| --- | --- |
| `-pthread`（含 `--shared-memory`、atomics、bulk-memory） | 内核把内存改成共享导入；fork、线程都依赖它 |
| `--max-memory=2147483648`、`--export-memory` | 内存上限从这里取；同 `build-programs.mjs` 和 WALI |
| `--export-table`、`--table-base=2` | 信号 handler 是表索引，0、1 留给 `SIG_DFL`、`SIG_IGN` |
| `-z stack-size=1048576` | 主栈 1 MiB（wasm-ld 默认 64 KiB），调用方再传一个会覆盖 |
| `--undefined=__walirt_wasm_memory_size` | 带上 `wali_rt.o` 的两个导出，兼容 WALI 的参考运行时；h5box 不用 |
| `--no-wasm-opt` | PATH 上有 wasm-opt 时 clang 会自动跑它；交给 prepare-wasm 统一处理 |

## 预处理与运行

会 fork、vfork 或 setjmp 的程序（几乎所有用 libc 的程序）先过 Asyncify：

```sh
node tools/prepare-wasm.mjs hello.wasm hello.prepared.wasm -O
node bin/h5box.mjs --add hello.prepared.wasm hello.prepared   # 装到 /usr/bin 后运行
```

放进 `demo/apps/`（不入库）的程序，`npm run build` 时会装进演示页的 `/usr/bin`。

`tests/programs/musl/hello.c`（printf、malloc、fcntl、pthreads、setjmp、fork）就是这样编译的，预处理后的
产物提交为 `tests/programs/bin/musl-hello.wasm`，测试不依赖工具链。

## BusyBox

```sh
tools/toolchain/run.sh tools/toolchain/build-busybox.sh out/busybox   # 下载、校验、配置、编译，约 10 秒
node tools/prepare-wasm.mjs out/busybox/busybox.wasm demo/apps/busybox.wasm -O   # 约 40 秒
node bin/h5box.mjs --add demo/apps/busybox.wasm busybox sh -c 'ls -l / | wc -l'
```

默认 1.36.1（busybox.net 标为 stable 的最新版），`BUSYBOX_VERSION`、`BUSYBOX_SHA256` 可换版本。配置是
`defconfig` 关掉约 70 个选项：几乎都需要 Linux UAPI 头文件（`linux/*.h`、`asm/*.h`、`mtd/*.h`），
wali-musl 不带，而且它们操作的是 box 里没有的硬件、控制台和网卡。输出目录里有 `applets.txt`（336 个）
和 `busybox.config`。编译产物约 1.3 MB，Asyncify 后约 2.0 MB。

## 坑

- **LLVM 要 ≥ 21**。LLVM 20 没有 muslwali 目标，wasm32 的 `long` 是 32 位，编不了 wali-musl。
- **从 `main` 返回不刷 stdio**。wali-musl 的 `_start` 在 `main` 返回后直接 `__proc_exit`，不调 `exit()`：
  atexit 不执行，写到管道或文件的缓冲输出丢失。`patches/wali-musl-exit-on-return.patch` 改为 `exit(r)`。
- **fcntl 读错可变参数**。`fcntl(fd, F_DUPFD_CLOEXEC, 10)` 传的是 int，wali-musl 按 64 位 `long` 读，高 32 位
  是栈上垃圾，随机得到 EINVAL（BusyBox ash 的重定向因此偶发失败）。`patches/wali-musl-fcntl-int-arg.patch`
  改为按 int 读。`prctl` 有同样的问题，未修。
- **`SIG_IGN` 是 -2**。wali-musl 把 `SIG_IGN` 定义成 `(void (*)(int))-2`（1 可能是合法的表索引），h5box
  自带的无 libc 程序用 1。运行时读 `sigaction` 时把 -2 当作 `SIG_IGN`；写回旧值时仍是 1。
- **`syscall()` 只认表里的号**。wali-musl 的 `syscall(n, ...)` 按号查表转成 `wali.SYS_*`；表里没有的号打印
  `Invalid syscall var call -- NR n` 并返回 ENOSYS（例如 `sched_getscheduler`，BusyBox `chrt` 因此失败）。
- **没有 Linux UAPI 头文件**。`#include <linux/...>` 的代码要关掉对应功能，或自己提供头文件。
- **GNU ld 专有参数**。wasm-ld 不认 `--start-group`、`--end-group`、`--warn-common`，`wali-cc` 会去掉
  （wasm-ld 解析静态库与顺序无关）；`-r` 不能和 `--shared-memory` 一起用，`wali-cc` 遇到 `-r` 不加 `-pthread`。
- **空库**。stock musl 会装空的 `libcrypt.a`、`libutil.a`、`libxnet.a`、`libresolv.a`，wali-musl 没有，镜像补上了。
- **不用异常处理**。WALI 的通用参数带 `-fwasm-exceptions -mexception-handling`（给 C++ 用）；C 不需要，
  而且 Binaryen 的 Asyncify 不支持异常处理指令，所以 `wali-cc` 不加。
- **config.sub 不认 `muslwali`**。`wali-configure` 用 `--host=wasm32-unknown-linux-musl`；很老的 config.sub
  连 wasm32 都不认，换成新版即可。
