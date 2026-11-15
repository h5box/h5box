# C 工具链运行手册

用真正的 libc（musl）把 C 程序编译成 h5box 能跑的 WALI 二进制。工具链全部在 Docker 镜像里，
宿主只需要 Docker；预处理（Asyncify）和运行在有 Node 的 h5box 仓库里做。

## 组成

| 部件 | 版本 | 来源 |
| --- | --- | --- |
| 目标三元组 | `wasm32-unknown-linux-muslwali` | LLVM 上游（≥ 21）；`long` 64 位、指针 32 位，结构体布局同 x86-64 |
| clang / wasm-ld | LLVM 23.1.4 | 官方发布包 `LLVM-23.1.4-Linux-X64.tar.xz`（校验 sha256），只解出编 C 要用的部分 |
| libc | wali-musl `243ec00` + `tools/toolchain/patches/wali-musl-*.patch` | 与 WALI 仓库 `wali.toml`、`Makefile` 的做法相同 |
| compiler-rt builtins | wasi-sdk 34 的 wasm32 builtins + `wali_rt.o` | 同 WALI 的 `toolchains/rt_builtins/update.sh` |
| Linux UAPI 头文件 | Linux 6.18.63（longterm）x86 + `patches/linux-uapi-*.patch` | kernel.org 发布包（校验 sha256），`make headers`，同 Alpine 的 linux-headers |

版本与 WALI 仓库（2026-10 的 `0aed9c2`，`toolchains/wali.toml`）推荐的一致。镜像约 1.5 GB，从零构建约
4 分钟（大头是下载 2 GB 的 LLVM 发布包），之后改脚本只重建最后几层，几秒钟。

### Linux UAPI 头文件

`linux/*.h`、`asm/*.h`、`asm-generic/*.h`、`mtd/*.h`、`scsi/*.h`、`sound/*.h` 等内核用户态头文件装在 sysroot 的
`include/` 里，和 musl 的放在一起（只有 `linux/futex.h` 两边都有，内核的是 wali-musl 那份的超集，值相同）。
WALI 用 x86-64 的结构体布局，所以取 x86 的 `asm/`。镜像里单独一个阶段从内核发布包做出来：打补丁、
`make ARCH=x86_64 headers`、只留 `.h`（Alpine 的做法，不需要 rsync），约 25 秒，另下载 150 MB。两个补丁：

- `linux-uapi-musl.patch`：Alpine 给 linux-headers 打的两个补丁。`linux/kernel.h` 不再引入与 musl
  `<sys/sysinfo.h>` 冲突的 `struct sysinfo`；`linux/if_tunnel.h` 不再引入与 `<net/if.h>`、`<netinet/in.h>`
  冲突的 `linux/if.h`、`linux/in6.h`。
- `linux-uapi-wali.patch`：WALI 目标不定义 `__x86_64__`（也不定义 `__i386__`，所以其余 x86 头文件都走 64 位
  分支），但 `long` 是 64 位，`asm/bitsperlong.h` 据此给出 `__BITS_PER_LONG` 64；`asm/swab.h` 的 x86 内联
  汇编在 wasm 上不编，改用 `<linux/swab.h>` 的 C 实现。

和在 Alpine 上一样，同时用 libc 与内核头文件时先包含 libc 的（`<netinet/in.h>` 在 `<linux/in.h>` 之前），
libc 头文件会告诉内核头文件哪些结构已经定义过。升级：改 `Dockerfile` 的 `LINUX_VERSION` 与 `LINUX_SHA256`。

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
`defconfig` 关掉 57 个选项：3 个保证单个静态可执行文件；`tc` 编不过（Linux 6.8 从 UAPI 头文件里删了 CBQ，
BusyBox 1.36.1 的 tc 还在用）；其余操作的是 box 里没有的东西：initramfs、块设备与 loop 设备、热插拔事件、
闪存、I2C、看门狗、帧缓冲、虚拟控制台、网卡及其链路层。有了 UAPI 头文件以后，`init`、`setpriv`、
`ifconfig`、`ip`（及 `ipaddr` 等 6 个）、`mke2fs`/`mkfs.ext2`、`mkdosfs`/`mkfs.vfat` 也编进来了。
输出目录里有 `applets.txt`（350 个）和 `busybox.config`。编译产物约 1.3 MB，Asyncify 后约 2.1 MB。

## bash

```sh
tools/toolchain/run.sh tools/toolchain/build-bash.sh out/bash   # 下载、校验、打补丁、配置、编译，约 16 秒
node tools/prepare-wasm.mjs out/bash/bash.wasm demo/apps/bash.wasm -O   # 约 40 秒（不加 -O 约 17 秒）
node bin/h5box.mjs --add demo/apps/bash.wasm bash
```

GNU Bash 5.3 加官方补丁 bash53-001…020（即 5.3.20），发布包和每个补丁都校验 sha256，版本和补丁列表写在
脚本里。配置：静态链接、自带的 readline（和 termcap，镜像里没有 ncurses）、作业控制、无 NLS、系统 malloc
（`--without-bash-malloc`）。交叉编译时 configure 跑不了测试程序，脚本按 Linux + musl 的实际情况给出
`bash_cv_*` 等缓存变量（bash 自己的猜测偏保守：没有命名管道、`getcwd(NULL, 0)` 不分配内存、
WCONTINUED 不可用……）；`mksignames` 等辅助程序用镜像里的 gcc 编（信号编号同 x86-64）。输出目录里有
`config.h`、`configure.log`、`build.log`。编译产物约 1.36 MB，Asyncify 后约 1.88 MB（不加 `-O` 约 1.91 MB）。

两处需要绕开：

- **三参数 `main`**。wasm 上 C 启动代码调用两参数的 `main`（clang 改名为 `__main_argc_argv`），bash 的
  `main(argc, argv, env)` 链接不上。bash 本来有 `NO_MAIN_ENV_ARG` 开关（改从 `environ` 取），但只在两个系统上
  声明对应变量，`patches/bash-main-no-env-arg.patch` 补上，脚本编译时加 `-DNO_MAIN_ENV_ARG`。
- **`long double` 的 printf**。wali-musl 的 printf 不支持 `long double`（格式化时 abort），脚本给
  `bash_cv_strtold_broken=yes`，printf 内建命令改用 `double`。

在 box 里验证过的（`tests/integration/bash.test.ts`，Node 与 Chromium）：`-c` 与 `#!/usr/bin/bash` 脚本、管道、
重定向、here-doc 与 here-string、命令与进程替换（`/dev/fd`）、数组与关联数组、`[[ ]]`、算术、函数、子 shell、
trap（EXIT、INT、ERR）、`set -euo pipefail`、`source`、`read`、`printf`、`time`、`ulimit`、`wait`、`exec`、
花括号展开、通配与 extglob/globstar、`$RANDOM`、`/etc/profile` 与 `~/.bashrc`；终端上的提示符、readline
编辑与历史（含 `^R`）、命令与文件名补全、作业控制（`&`、`jobs`、`fg`、`^Z`、`bg`、`kill %1`）、`^C`、
窗口大小变化。

## git

`tools/toolchain/build-git.sh` 编译 zlib 和 git（不含网络传输），用法和盒内布局写在脚本开头：

```sh
tools/toolchain/run.sh tools/toolchain/build-git.sh out/git
node tools/prepare-wasm.mjs out/git/git.wasm demo/apps/git.wasm -O   # 约 2 分钟
```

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
- **Linux UAPI 头文件与 musl 头文件的顺序**。先包含 libc 的再包含内核的（见上文）；反过来会重复定义
  `struct ethhdr` 之类。`linux/if_tunnel.h` 要求先包含 `<netinet/ip.h>`（同 Alpine）。
- **jmp_buf 会被按值复制**。bash 在嵌套求值前后把 `top_level` 整个复制走再复制回来。h5box 的 setjmp 把保存
  状态的编号写在 jmp_buf 里，所以复制回来的 jmp_buf 跳回的是填它的那次 setjmp（以前按地址找，`exit`、
  `set -e` 会死循环）。
- **readline 在重绘时收到 `^C`**。如果 SIGINT 不是在 readline 阻塞读键盘时到达，而是在它还在回显、重绘
  （做别的系统调用）时到达，readline 处理了信号但不调用 bash 的事件钩子，要等下一次按键 bash 才回到新提示符。
  这是 readline 自己的行为，h5box 的系统调用比原生慢，窗口更大；人手打字碰不到，测试里发 `^C` 前稍等即可。
- **GNU ld 专有参数**。wasm-ld 不认 `--start-group`、`--end-group`、`--warn-common`，`wali-cc` 会去掉
  （wasm-ld 解析静态库与顺序无关）；`-r` 不能和 `--shared-memory` 一起用，`wali-cc` 遇到 `-r` 不加 `-pthread`。
- **空库**。stock musl 会装空的 `libcrypt.a`、`libutil.a`、`libxnet.a`、`libresolv.a`，wali-musl 没有，镜像补上了。
- **不用异常处理**。WALI 的通用参数带 `-fwasm-exceptions -mexception-handling`（给 C++ 用）；C 不需要，
  而且 Binaryen 的 Asyncify 不支持异常处理指令，所以 `wali-cc` 不加。
- **config.sub 不认 `muslwali`**。`wali-configure` 用 `--host=wasm32-unknown-linux-musl`；很老的 config.sub
  连 wasm32 都不认，换成新版即可。
- **可变参数 `syscall()` 的分发表不全**。BusyBox 的 `chrt` 经 `syscall()` 调用 `sched_*`，wali-musl 的表里没有
  这几项。`patches/wali-musl-syscall-var-sched.patch` 补上了；`prctl` 的可变参数读法仍有同类问题。
