# WASI 程序

> 2026-12-06。内核直接运行 WASI preview1 的程序（`wasm32-wasip1`：C、Rust、Go、Zig、AssemblyScript、TypeScript 7 的 `tsc.wasm` 等），
> 不经盒里的 `node`。代码：`src/shared/wasi.ts`（preview1 的 46 个函数，与 `node:wasi` 共用）、`src/runtime/wasi.ts`（进程这一侧）、
> `src/kernel/loader.ts`（认出这类程序）。数字是 4 核云端容器上量的，方法见文末。

## 用法

带执行权限的 `.wasm` 就是一个程序，和别的程序一样起：

```sh
chmod +x hello.wasm
./hello.wasm one two; echo "退出码 $?"
echo text | ./upper.wasm | wc -c
/opt/ts71/lib/tsc.wasm -p .          # TypeScript 7 官方的 Wasm 版，Go 编的
```

- 经 `execve`、`posix_spawn`（`system()`、Rust 的 `Command`）、`box.exec`、终端都行；管道、重定向、退出码、参数（含 `argv[0]`）、
  环境、当前目录照进程的来；`ps`、`/proc/<pid>` 里是一个普通进程。
- 终端上 ^C 能结束它，在读、在睡、在算（不做任何调用）时都行；`kill` 的各种信号照默认动作生效。
- 认法：模块从 `wasi_snapshot_preview1` 导入、没有从 `wali` 导入、导出 `_start`。不是这样的回 `ENOEXEC`，消息写明原因：
  - 只有 `_initialize`、没有 `_start` 的 reactor（给嵌入方调用的库，不是程序）；
  - `wasi_unstable`（preview1 之前的接口，同名函数的结构布局不同）。
- 不用过 `tools/prepare-wasm.mjs`（没有 fork、setjmp、信号处理函数可言），也过不了（Go 的产物会让它崩，见 [go-wasm.md](go-wasm.md) B4）。

## 实现

```
execve / posix_spawn ─► loader.ts：导入里有 wasi_snapshot_preview1（或 wasi-threads 的 wasi）、没有 wali ─► abi = 'wasi'
                         └ wasm/module.ts：内存改成共享导入（与 WALI 程序同一步），编好的模块按 inode 缓存
进程 Worker ─► runtime/process.ts buildImports ─► runtime/wasi.ts：preview1 的导入
                                                   └ shared/wasi.ts：46 个函数 ─► 内核调用（K.openat、K.read……）
盒里的 node ─► nodejs/bindings/wasi.ts（uvwasi 的描述符表、路径解析、参数检查）─┘
```

**一份核心**（`src/shared/wasi.ts`）。46 个函数、错误码对照、各结构的布局、`poll_oneoff`、目录项只写一遍，照 uvwasi 的检查次序。
两处不同的东西不在核心里：

| | 核心要的 | `node:wasi`（`nodejs/bindings/wasi.ts`） | 内核直接运行（`runtime/wasi.ts`） |
| --- | --- | --- | --- |
| 宿主 `WasiHost` | 内核调用、三个时钟、随机数、睡眠、字符串编解码 | 运行时的 `Sys`，`Atomics.wait` 睡 | 线程的系统调用通道，睡时可被信号叫醒；被打断的调用重发 |
| 描述符与路径 `WasiTable` | WASI 描述符是进程的哪个描述符、有什么权限、路径通到哪 | uvwasi 的表：自己的编号、权限、路径限制在预打开目录内 | 就是进程的描述符，路径交内核解析 |

`createWasi()` 的参数 `uvwasi` 管那些“uvwasi 这样、Linux 不这样”的细处（下表）；`node:wasi` 的行为没有变，`nodejs-wasi.test.ts` 照旧与原生 Node 逐项比
（它跑的是构建好的运行时 `demo/apps/node.jsexe`，改了核心要先 `npm run build:node`）。`scripts/build.mjs` 的包都把构建期常量 `H5BOX_UVWASI`
定为 false（它们都没有 `node:wasi`），esbuild 把这些分支从 `process.worker.js` 里剔掉；未打包时它没有定义，照参数。

| | `node:wasi`（照 uvwasi） | 内核直接运行 |
| --- | --- | --- |
| `fd_readdir` | 按路径重开目录、整个列一遍再跳过 cookie 项；不列 `.` 与 `..`，`d_ino` 为 0 | 用程序自己的描述符：`lseek` 到 cookie（内核的 `d_off`）再 `getdents`，边读边删不漏项；列出 `.` 与 `..`，带 inode 号（同 Linux 的 `readdir`） |
| 设时间 | 截到整秒，先读时钟与旧时间 | 毫秒的小数照给，`UTIME_NOW`、`UTIME_OMIT` 交内核 |
| 符号链接 | 自己逐级 `readlink`，限制在预打开目录内 | 内核跟随；不跟随时带 `O_NOFOLLOW`、`AT_SYMLINK_NOFOLLOW` |
| `fd_fdstat_get` 的 flags | `F_GETFL` 的原值 | 换成 WASI 的 fdflags |
| 不是预打开目录的描述符 `fd_prestat_get` | `EINVAL` | `EBADF`（wasi-libc、Go 靠它停下，同 wasmtime） |
| `path_symlink` 的目标 | 绝对路径 `EPERM`，目标也得在沙箱内 | 原样建 |
| `sock_shutdown` | 只支持写端 | 读端、写端、两端 |
| `sock_recv` | 只填第一个缓冲区，不收标志，读到 0 字节回 `EAGAIN` | 填满所有缓冲区；`RECV_PEEK` 照 `MSG_PEEK`（`RECV_WAITALL` 不支持：内核的 `recv` 不等满） |
| `fd_renumber(x, x)` | 不看 `x` 就成功 | `x` 没打开时 `EBADF`（同 wasmtime） |
| `proc_raise` | 发给进程 | 发给调用它的线程 |
| `clock_res_get` | 1 ns | 1 µs（同 WALI 的 `clock_getres`） |
| 零长度的读写 | 不进内核 | 进内核核对描述符 |

## 程序看到的世界

与同一个盒子里的 WALI 程序一样：整个盒子的文件系统，不多也不少。WASI 的“预打开目录”在这里只是程序找文件的入口，不是边界。

**描述符就是进程的描述符**，编号相同，运行时不另立一张表。理由：

- 多线程（wasi-threads）时每个线程是一个 Worker、各有一份运行时，表要是放在运行时里，一个线程打开的文件别的线程就看不到
  （盒里 `node:wasi` 就是这样，原生 Node 也是）；放在内核里的那张才是全进程共用的。
- `/proc/<pid>/fd`、`/dev/fd/N` 与程序自己的编号一致；路径相对一个目录描述符时由内核的 `openat` 解析，目录改名后也对。
- 每次调用少一层查表，状态少一份。

WASI 的“权限”（rights）不是内核描述符的一部分：`fd_fdstat_get` 报的权限按描述符的类型与打开方式现算，再减去收走的。收走的
（`fd_fdstat_set_rights`）记在内核给每个 WASI 映像的一块共享内存里（`StartMessage.wasiShared`，32 KiB：一个字记预打开目录还在不在，
每个描述符两个字记收走的权限），所有线程照它检查；4096 号起的描述符记不下：收窄它是 `ENOTSUP`，回落到根打开而只读的（见下）、
从收窄过权限的目录打开的落在 4096 号起时打开失败（`EMFILE`，打开的随即关上），别的打开照常。

**0、1、2** 是进程的标准输入输出。终端报成字符设备且没有 seek、tell 两项权限（wasi-libc 的 `isatty()` 靠这个认），管道报成流套接字（同 uvwasi）。

**3、4、5** 是程序启动时运行时打开的三个目录（WASI 程序靠预打开目录找文件，从 3 号起逐个问，问到 `EBADF` 为止）：

| 描述符 | 名字 | 指向 | 给谁 |
| --- | --- | --- | --- |
| 3 | `.` | 当前目录 | 把第一个预打开目录当“自己的目录”的程序：Zig 的 `std.fs.cwd()`、AssemblyScript 的 as-wasi，手写的也多半如此 |
| 4 | `/` | 根 | Go：把路径接上 `PWD` 变成绝对路径，再从名字是它前缀的预打开目录找 |
| 5 | `.` | 当前目录 | wasi-libc（C、Rust）：几个预打开目录都匹配时取最后一个 |

- 从父进程继承来的 3、4、5 号描述符挪到 6 号以后（顺序不变），不挡程序找目录；`prog 3<file` 这样传进来的文件因此在 6 号。
  `RLIMIT_NOFILE` 小得挪不动时继承来的原地不动，那个号就不是预打开目录（wasi-libc、Go 问到它就停）。
- 进程只能穿过（有 x 没有 r）的当前目录或根用 `O_PATH` 打开：路径照样从它找，列它的内容是 `EACCES`。连 `O_PATH` 也打不开的，
  那个号不当预打开目录，不拿根顶替。
- 只有 `/` 一个绝对路径的名字：Go 挑预打开目录时按字符串前缀比（`/work/p` 也是 `/work/package.json` 的前缀），再有一个就会挑错。
- 程序自己关掉或换掉（`fd_close`、`fd_renumber`）这三个之一后，那个号不再报成预打开目录（记在同一块共享内存里，所有线程一致）。

**路径**照 `openat()`：

- 绝对路径从盒子的根找，不管相对哪个描述符给的（WASI 规定要拒绝，这里放行：Zig 等直接把用户给的路径传下来）。
- 相对路径从那个目录描述符找，`..` 能走出去，符号链接照常跟随（含绝对的、指到别处的）。
- 没有“越出预打开目录”这回事；`ENOTCAPABLE` 只来自收走的权限（`fd_fdstat_set_rights`，以及回落到根打开的，见下）。

**wasi-libc 的当前目录**。wasi-libc（wasip1）不知道当前目录：它把相对路径接在自己的 `/` 后面，再去掉开头的斜杠交给预打开目录，
`/etc/hosts` 与 `etc/hosts` 到运行时这里都是“5 号目录下的 `etc/hosts`”，分不出来（`getcwd()` 永远答 `/`，除非程序自己 `chdir`）。
所以 5 号目录下的路径这样定去向（`runtime/wasi.ts` 的 `either()`；当前目录就是 `/` 时不用选）：

1. `.`、`..` 开头的：当前目录。wasi-libc 交来的这类只有 `.` 本身与 `..` 开头的：`./x` 它先去掉 `./`，交来 `x`，照下面几条找。
2. 改动文件系统的调用先在当前目录找：新建、带写权限或 `O_TRUNC` 的打开、删文件、删目录、改名（两头）、建目录、改时间、
   `link` 与 `symlink` 的新名字。当前目录下得 `ENOENT` 时，再看路径从根算的落点：所在目录（内核解析，`..`、符号链接都算上）
   是当前目录或其下的，就照从根算的路径改那里（`instead()`）；在当前目录以外的照旧 `ENOENT`，根下的那个不动。改名两头各自这样定，
   先试只换旧名、再只换新名、再两头都换；`link` 只换新名（旧名照第 3 条找）。所以旧名可以回落到根：在当前目录里建出根下文件的
   硬链接，之后经新名就能改那个文件（下表倒数第二行）。
3. 只看的调用（`stat`、`readlink`、只读的打开）：路径在当前目录下存在就是当前目录的，否则从根算起存在就是根的。
4. 回落到根打开的在整个进程里（所有线程）只读：没有改动类的权限（`RIGHTS_CHANGE`，`fd_fdstat_get` 报的也没有），经它再打开的
   同样没有。例外是当前目录之内的目录：带 `O_DIRECTORY` 打开的，或从根找到时（`lstat`）就是目录的，从已打开的描述符往上看
   （见下），在当前目录或其下就不收。普通文件不看，回落读文件不多调用。Rust 的 `remove_dir_all` 先只读地打开目录
   再经它删：`/work/sub` 删得掉，当前目录以外的（`/etc` 这类）删不动（`ENOTCAPABLE`）。

| 程序写的（当前目录 `/work`） | 到运行时 | 去向 |
| --- | --- | --- |
| `note.txt`、`./note.txt`、`sub/a.c` | `note.txt`（`./` 已由 wasi-libc 去掉，照第 2、3 条）、`sub/a.c` | `/work/note.txt`、`/work/sub/a.c` |
| `../x` | `../x` | `/x` |
| `/etc/hosts`（读） | `etc/hosts` | `/etc/hosts`（`/work/etc/hosts` 不存在），只读 |
| `/data/a.txt` 写、截断、删、改名（`/work/data/a.txt` 不存在，`/data/a.txt` 在） | `data/a.txt` | **`ENOENT`**，`/data/a.txt` 不动 |
| `/tmp/out.o`（新建） | `tmp/out.o` | **`ENOENT`**（`/work/tmp` 不存在，`/tmp` 在当前目录以外） |
| `/work/out.o` 新建、写、截断、改名、删；`chdir("/work")` 后的 `out.o` | `work/out.o` | `/work/out.o`（`/work/work` 不存在，从根算在当前目录里） |
| `chdir("/work/sub")` 后的 `../y` | `work/sub/../y` | `/work/y` |
| `/work/../etc/x`、`/work/lnk/x`（`lnk` 指到 `/etc`）新建 | `work/../etc/x`…… | **`ENOENT`**：所在目录 `/etc` 在当前目录以外 |
| `opendir("/work/sub")` 后经它删 | `work/sub` | 删得掉：回落打开的目录在当前目录之内 |
| `chdir("/work")` 后 `opendir(".")`，经它删 | `work` | 删得掉：回落打开的就是当前目录本身 |
| `opendir("/etc")` 后经它删 | `etc` | **`ENOTCAPABLE`**：回落打开的目录在当前目录以外 |
| `/x`（新建） | `x` | `/work/x`：**新建的绝对路径落在当前目录** |
| `out.o`（新建） | `out.o` | `/work/out.o` |
| `/lib/x`，而 `/work/lib/x` 也在 | `lib/x` | `/work/lib/x`：**被当前目录里的同名路径挡住** |
| `link("/data/a.txt", "hl")`，再截断、写 `hl` | `data/a.txt`、`hl` | **改的是 `/data/a.txt`**：旧名照只看的规则回落到根 |
| `/`（`opendir("/")`、`stat("/")`） | `.` | `/work`：**分不清 `/` 与 `.`** |

加粗的是这个办法的界限：从根算的改动只落在当前目录之内，根下的改不了，新建的绝对路径建到当前目录里；同一个相对路径在当前目录和根下都存在时取当前目录的；
`/` 本身指当前目录；`link` 的旧名例外，建在当前目录里的硬链接与根下那个是同一个文件，经它改得动（直接写 `/data/a.txt` 是 `ENOENT`）。
程序 `chdir` 到绝对路径（如 `chdir(getenv("PWD"))`）后，libc 交来的是从根算的完整路径（`out.o` 成了 `work/out.o`）：
落点在当前目录及其下面的读写都找得到（写靠第 2 条），在当前目录以外的写是 `ENOENT`（如 `chdir("/tmp")` 后写 `out.o`）。
`chdir` 到相对路径不受这条影响：libc 把它接在自己记的当前目录后面，`chdir("sub")` 后交来 `sub/x`；`chdir("..")` 记成 `/..`，
之后交来 `../x`，照第 1 条从当前目录找，`/work` 里新建的 `x` 在 `/x`，同 Linux。
“在当前目录之内”按目录本身判（`within()`）：从落点所在的目录逐级往上（`..`，内核解析），看设备号与 inode 号有没有进程当前目录的，
到根为止（不看 5 号此刻是哪个：另一线程可能已 `fd_renumber`、`fd_close` 换掉它）；不按名字。当前目录运行中改了名、原名下又建了同名目录时，
按原名写的路径不算在内（`ENOENT`）；chroot 里同样判得出，不靠 `/proc`；经符号链接进到当前目录的（PWD 那条或别的）算在内。
最后一段是符号链接时照常跟随，同当前目录下的相对路径。当前目录本身（`work`）、`.`、`..` 结尾的不换。
回落到根打开的普通文件即使在当前目录之内也只读（第 4 条，不看）；经符号链接、又没带 `O_DIRECTORY` 打开的目录同样只读。
要按绝对路径改动当前目录以外的文件，从根目录运行（当前目录是 `/` 时没有歧义）。
只看的调用多 1 次 `fstatat`（相对路径存在时），绝对路径多 2 次；回落打开的目录再多往上的那几级：在当前目录之内的是它到当前目录的级数
加 1 次 `fstatat`，以外的是它到根的级数加 2 次，每个线程头一回另多 1 次（当前目录本身）。改动的调用照常不多，在当前目录下得 `ENOENT` 后
每个路径多所在目录往上的那几级（同上）。Node 上回落打开一个目录连关闭约 22 µs，根下四级深的约 33 µs（改前读 `/proc` 的 25–27 µs）。
Go、Zig 这些不经 wasi-libc 的不走这条规则。

**环境**照进程的，只有 `PWD` 特殊：Go（`syscall` 包）不验证就拿它当当前目录，TypeScript 7 的 `tsc.wasm` 没有它就把当前目录当成 `/`。
所以程序总能看到 `PWD`：环境里没有就补上内核的当前目录；有而不是从根起、指向当前目录的路径（按 inode 比，经符号链接的另一条路不算错；`.` 这类相对的要改）就改对。
`/proc/<pid>/environ` 还是原样。经符号链接的 `PWD` 原样保留，Go 的 `os.Getwd()` 因此与 Linux 上一样答 shell 给的那条路；代价在 `..`：
Go 在 wasip1 上把相对路径接在 `PWD` 后面、按字面消掉 `..` 再找，不经内核，`cd /lnk`（指到 `/a/b`）后的 `../x` 是 `/x`，Linux 上是 `/a/x`。
改成真实路径（`/a/b`）`..` 就同 Linux，`Getwd` 却不同了；要两样都同 Linux，从真实路径运行（`cd -P`）。

**其余**：

- 参数照 `execve` 给的，含 `argv[0]`。
- 时钟：读法与 WALI 程序的是同一份（`src/shared/clock.ts`）：每个线程里、每个时钟的读数至少比上一次多 1 ns；`clock_res_get` 同
  WALI 的 `clock_getres`，各时钟都答 1 µs（宿主的时钟在浏览器里 5 或 20 µs 一走，Node 里更细）。两个 CPU 时钟是内核采样的进程
  CPU 时间。随机数取宿主的。
- 退出：`proc_exit(n)` 结束整个进程，状态 `n & 0xff`；`_start` 返回是 0；trap 的状态与 WALI 程序相同（`unreachable`、除零是 SIGILL，
  越界访问是 SIGSEGV，终端与内核日志里有一行 `fatal:`）。
- 信号：WASI 没有信号处理函数，所有信号都走默认动作，由内核执行，所以在算的程序也能被 ^C、SIGTERM、SIGKILL 结束（Worker 被结束，
  不回池子）。停止（^Z、SIGSTOP）要等线程下一次调用返回才停住：没有循环头的信号检查（那是 `prepare-wasm` 加的）。`proc_raise` 发给调用它的线程（同 `raise(3)`；node:wasi 照 uvwasi 发给进程）。
- 导入里 preview1 没有的函数（或声明的签名对不上的）照样能装载，调用时回 WASI 的 `ENOSYS`（52），内核日志记一行。

## 与 WALI 程序的差别

| | WALI 程序 | WASI 程序 |
| --- | --- | --- |
| 接口 | Linux 的系统调用 | preview1 的 46 个函数 |
| 起进程、fork | 有 | 没有（接口里没有） |
| 信号处理函数 | 有 | 没有，只有默认动作 |
| 套接字 | 完整 | 只能用继承来的：`sock_accept`、`sock_recv`、`sock_send`、`sock_shutdown`（Go 的 `net` 在 wasip1 上是进程内的假网络） |
| 当前目录 | 内核的，`chdir` 有效 | 启动时的那个；`chdir` 只在 wasi-libc 自己的账上 |
| 权限位、属主 | `chmod`、`chown` | 接口里没有（Go 的 `Chmod` 静默无效） |
| 只读文件的租约 | 线程自己读，不进内核 | 没接，每次读都进内核 |
| ^Z 停在算的程序 | 循环头检查，随时停 | 下一次调用返回时停 |
| 3、4、5 号描述符 | 随便用 | 固定是三个目录 |
| 时间戳 | 内核存毫秒（双精度，约 244 ns 一格） | 同，接口是纳秒，来回会差几十到一百多纳秒 |
| 内存上限 | `mmap` 时按 box、命令的上限查 | exec 时内存的最大值按剩下的额度封顶，`memory.grow` 超出得 -1；用量按实际大小计（[limits.md](limits.md)） |

## 线程（wasi-threads）

`wasm32-wasip1-threads` 的程序（wasi-sdk 加 `-pthread`、Rust 的同名目标）用 wasi-threads 起线程：导入 `wasi`.`thread-spawn`
（参数是交给新线程的一个 i32，回新线程的号，失败回负数），导出 `wasi_thread_start(tid, arg)`；每个线程是同一个模块在同一块共享内存上的新实例。
内核这边走的就是 WALI 程序 `pthread_create` 的那条路，没有新的内核调用：

```
thread-spawn(arg) ─► runtime/process.ts ─► K.thread_spawn ─► kernel.spawnThread：进程里多一个任务，一个 Worker（池里有就复用）
新线程的 Worker ─► 同一个编好的模块、同一块内存、自己的一份运行时（runtime/wasi.ts，不再开预打开目录）─► wasi_thread_start(tid, arg)
```

- **线程号**就是内核的任务号：`/proc/<pid>/task/` 下列的那个，在 wasi-threads 要的 1..0x1FFFFFFF 之内。
- **内存**：模块导入的那块（wasi-sdk 是 `env`.`memory`；别的名字也行，wasi-threads 自己的测试叫 `foo`.`bar`），内核给的是进程的共享内存。
  V8 上一个线程新长出的内存，别的线程要过一阵才能对它做原子操作，见“限制与以后”。WebKit 上进程起第一个线程时内核让它的内存在末尾之后
  留 256 MiB（[architecture.md](architecture.md) 的缺口 2）；WASI 程序不留：它从内存末尾自己长，留了用不上。主会话在工作站上验过：
  起线程后再长内存（不含另一个线程自旋着碰新地址的那步），WebKit 26.6、Firefox 各 21 次全过，`wasi-bench.mjs` 在 WebKit 26.6 整个跑通。
- **退出**：任何线程 `proc_exit(n)`，整个进程以 `n` 退出；任何线程 trap，整个进程以那个信号结束（同单线程）；`_start` 返回，进程以 0 退出，不等别的线程；
  `wasi_thread_start` 返回只结束这一个线程。在算的、在 `memory.atomic.wait32` 等的、在 `poll_oneoff` 睡的、在读的线程都一并结束。
- **信号**只有默认动作，作用于整个进程，同上。
- **描述符**所有线程共用（WASI 描述符就是进程的），一个线程打开的文件别的线程直接用；收窄的权限、关掉的预打开目录也是全进程的（见上文）。
- 不导入 preview1、只导入 `thread-spawn` 的模块（wasi-threads 的测试里有）也按 WASI 程序跑。
- `thread-spawn` **回负数**：模块没导出 `wasi_thread_start`（`-ENOSYS`）；模块有主动数据段（`-EOPNOTSUPP`，内核日志一行：新实例会把初始数据再写一遍，
  盖掉程序改过的；wasi-sdk、Rust 编线程程序时数据段是被动的，由第一个实例写一次）；任务数到了上限（`-EAGAIN`，[limits.md](limits.md)）。

**测试**：`wasi-exec.test.ts` 的 `WASI programs with threads` 一组（4 个线程各加 10 万次原子计数、线程号与 `/proc` 和 `thread-spawn` 的返回一致；
1、2、4 个线程分算同一个和；一个线程开的文件主线程读；一个线程关掉预打开目录、收走权限，主线程照样看到；一个线程回落到根打开的（当前目录以外的）目录，主线程经它也删不了；线程里 `proc_exit`、trap，SIGTERM 结束等着的线程；只导入 `thread-spawn` 的模块；两种拒绝）；
`nodejs-wasi.test.ts` 里 Node 的 `pthread.wasm`（wasi-libc 的 `pthread_create`、`pthread_join`，线程里 `sleep(1)`）从 shell 直接运行，与 `node:wasi` 下相同；
wasi-testsuite 的 wasi-threads 一组 15/15（见下一节）。

**数字**（1 次不计 + 10 次的中位数，ms）。程序是 `wasi-wat.ts` 的 `SPLIT`：2^29 步的整数散列求和平分给 N 个线程，各自算完原子地加进总和，
`_start` 只等；几种线程数算出的和相同，跑数脚本逐次核对。“不算”是同样的程序、0 步：起进程、起 N 个线程、退出。

| | 1 个线程 | 2 个 | 4 个 |
| --- | --: | --: | --: |
| Node 宿主（v22.23.5）：2^29 步 | 265.8 | 143.3 | 76.0 |
| Node 宿主：不算 | 2.60 | 2.63 | 3.45 |
| Chromium 158：2^29 步 | 268.7 | 141.2 | 82.3 |
| Chromium 158：不算 | 1.00 | 1.30 | 2.89 |

2 个线程快 1.85–1.90 倍，4 个快 3.26–3.50 倍（4 核的云端容器，有别的负载）。量法：`node tests/integration/wasi-bench.ts --only threads`、
`npm run build && node tests/e2e/wasi-bench.mjs`。工作站上（主会话量的，16 线程、空闲）：wasi-sdk 25 编的 C 程序，pthread 的矩阵乘（N=768），
1、2、4 个线程 Node 宿主 201.8、107.8、62.9 ms，Chromium 153 203.9、106.1、62.9 ms；4 个线程快 3.21 倍，扣掉主线程的串行段 3.86 倍；
算出的与本机 gcc 编的逐位相同。体积：线程这部分让 `process.worker.js` 多 298 字节（brotli 多 89）、`kernel.worker.js` 多 278 字节，发布包多 402 字节。

## wasi-testsuite

[WebAssembly/wasi-testsuite](https://github.com/WebAssembly/wasi-testsuite) 的 preview1 三组，用它 `prod/testsuite-base` 分支里编好的程序
（提交 `de056c60895ff589996da758c91200cda41feebe`）。脚本 `scripts/wasi-testsuite.ts` 把检出当数据读（先按文件的 sha256 核对），不在宿主上运行其中任何东西：

```sh
git init wasi-testsuite && cd wasi-testsuite            # 仓库外的目录
git fetch --depth 1 https://github.com/WebAssembly/wasi-testsuite de056c60895ff589996da758c91200cda41feebe && git checkout FETCH_HEAD
node scripts/wasi-testsuite.ts <那个目录> [--threads <prod/testsuite-all 的目录>] [--only <正则>] [--verbose]
```

用例的 `root` 目录要当程序的 `/`：这样的用例在它的副本里经 BusyBox 的 `chroot` 跑（要 `demo/apps/busybox.wasm`），其余在空目录里直接跑。
结果（12-06）：**C 13/14，Rust 39/46，AssemblyScript 9/12**。没过的 11 条都是“盒里的程序是 Linux 进程，不是沙箱里的客人”带来的，列在脚本的
`EXPECTED_FAILURES` 里，与它有出入（多过了或多挂了）时脚本退出码 1：

| 用例 | 原因 |
| --- | --- |
| `c/sock_shutdown-invalid_fd` | 把 3 号当成没打开的描述符；这里 3 号总是预打开的目录，得 `ENOTSOCK` 而不是 `EBADF` |
| `rust/dir_fd_op_failures`、`rust/directory_seek` | 要求对目录 `fd_seek` 失败；内核照 Linux 允许（用例自己注明这是与 POSIX 的分歧） |
| `rust/fd_filestat_set`、`rust/path_filestat`、`rust/symlink_filestat` | 把时间设成与另一个差 100 ns 再读回；内核的时间戳是毫秒的双精度数，分辨不了 |
| `rust/interesting_paths` | 要求拒绝绝对路径和 `..` 越出目录；这里照 `openat()` |
| `rust/symlink_create` | 要求拒绝目标是绝对路径的符号链接；这里照 `symlink()` 建 |
| `assemblyscript/environ_get-multiple-variables`、`environ_sizes_get-multiple-variables`、`environ_sizes_get-no-variables` | 数环境变量的个数；这里总有 `PWD` |

逐条核过：把绝对路径、绝对的链接目标临时改成拒绝，`symlink_create` 整条通过，`interesting_paths` 走到下一项（路径末尾带 NUL 要报错，这里照 uvwasi
当作结束符接受），它后面还有“`..` 越出目录要拒绝”；让目录的 `fd_seek` 失败，`dir_fd_op_failures`、`directory_seek` 整条通过。Rust 用例默认的宽松错误码模式；设 `ERRNO_MODE_UNIX` 时 `path_symlink_trailing_slashes` 也不过：
它要 `symlink("source", "target/")`（`target` 是已有的文件）得 `ENOTDIR`，内核与真实 Linux（6.18 上验过）都是 `EEXIST`。

**wasi-threads** 的用例只在另一个分支 `prod/testsuite-all` 上（提交 `3db7f5d1bf71ef31024aa153807e2f243b2e6d24`，同样按 sha256 核对），
同样取到仓库外，加 `--threads <那个目录>` 一起跑：wasi-threads 提案自己的 14 个文本格式用例（12 个是主线程或别的线程 `proc_exit`、`_start` 返回时，
另一个线程分别在算、在 `wait32`、在 `poll_oneoff` 睡、在读；另两个是起线程本身与最小的程序）和一个 wasi-sdk 编的 C 程序 `thread_spawn-simple`，
**15/15**（12-06）。读标准输入的两条要读阻塞住：这一组的程序都拿到一个写端一直开着的管道。

Node 自己的 WASI 测试程序（wasi-libc）也直接跑一遍，与 `node:wasi` 下比输出和退出码（`nodejs-wasi.test.ts`）：22 个相同；`readdir`（数出 `.` 与 `..`）、
`cant_dotdot`、`symlink_escape`（没有沙箱）三个按这里的语义断言。

## 数字

两处量的：**工作站**（主会话量的；16 线程、空闲，Node 宿主 v22.23.5、Chromium 153，与 [go-wasm.md](go-wasm.md) 是同一台）与**云端容器**
（4 核、有别的负载，Node 宿主 v22.23.5、Chromium 158）。一张表里的几列是同一处量的，可比；两处的数不放在一起比。

### 工作站上

**Go 程序**（go-wasm.md B3 的那几个，`go1.27.4` 编的 wasip1 程序；1 次不计、5 次取中位数，ms）：

| 程序 | Node 宿主：直接运行 | Node 宿主：经盒里 `node:wasi` | Chromium 153：直接运行 | Chromium 153：经 `node:wasi` |
| --- | --: | --: | --: | --: |
| `hello` | 2.75 | 45.52 | 1.15 | 67.51 |
| `walk`（20,200 个文件） | 705.9 | 1152.4 | 523.7 | 891.2 |

直接运行 `hello` 快 16.6 倍（Chromium 58.7 倍），`walk` 快 1.63 倍（Chromium 1.70 倍，与 go-wasm.md 盒外原生 Node 跑的 527.6 持平）；
纯计算的几个持平（`chan` 直接运行慢 1.4%–1.9%，其余快 0.2%–6.5%）。`caps` 的 13 项两种跑法逐行相同；直接运行的程序 `SIGINT` 后 69.6 ms 结束。

**`tsc.wasm`** 直接运行（`@typescript/typescript-wasip1-wasm@7.1.1-rc`；1 次不计、10 次取中位数，ms），对盒里现在的 TS 6 替身
（go-wasm.md 的 `e`，在这台工作站上另一次量的，1 次不计、5 次取中位数）：

| 负载 | Node：直接 | Node：TS 6 替身 | Chromium 153：直接 | Chromium：TS 6 替身 |
| --- | --: | --: | --: | --: |
| T1：react-ts 模板 `tsc -b` | 433.2 | 775.4 | 378.8 | 762.6 |
| T2：两个带引用的工程，冷构建 | 865.5 | 1072.9 | 859.4 | 893.3 |
| T2：没有改动 | 15.0 | 164.5 | 13.6 | 185.9 |
| T2：改了上游一个文件 | 120.1 | 403.7 | 123.7 | 361.8 |

四项在 Node、Chromium 里都快过 TS 6 替身；T2 冷构建的 6 个产物两种跑法逐字节相同。线程的数字见“线程”一节。

### 云端容器上

**起停**（从起进程到它退出，同一个盒子里连跑 30 次的中位数，毫秒）。hello 是文本格式写的最小程序：WASI 的写一行、`proc_exit`；WALI 的是同样两个调用。

| | WASI，内核直接运行 | 同样的 WALI 程序 | 同一个 WASI 程序经盒里 `node:wasi` |
| --- | --: | --: | --: |
| Node 宿主（v22.23.5），三轮 | 0.77–1.15 | 0.78–1.01 | 51–55 |
| Chromium 158，两轮 | 1.58、1.83 | 1.54、1.76 | 91.4 |

WASI 程序比 WALI 的多 4 个内核调用（开三个目录、取当前目录），起停在同一档；比经 `node:wasi` 快 50–60 倍，差的就是盒里 Node 进程的启动。

**`tsc.wasm`**（`@typescript/typescript-wasip1-wasm@7.1.1-rc`，53,575,187 字节，Go 1.27.4 编的 wasip1 程序）。负载同 [go-wasm.md](go-wasm.md) 的 T1、T2，
每项 1 次不计、再 10 次取中位数；“经 `node:wasi`”用的是那里的 `prototypes/go-wasm/run-wasi.mjs`。同一台机器、同一个盒子里量的两列可比，
与 go-wasm.md 的数（工作站上量的）不可比。

| 负载 | Node 宿主：直接 | Node 宿主：经 `node:wasi` | Chromium 158：直接 | Chromium 158：经 `node:wasi` |
| --- | --: | --: | --: | --: |
| T1：react-ts 模板 `tsc -b` | 687 | 2136 | 728 | 1018 |
| T2：两个带引用的工程，冷构建 | 1431 | 2885 | 1770 | 1953 |
| T2：没有改动 | 26.4 | 513 | 24.3 | 292 |
| T2：改了上游一个文件 | 195 | 1365 | 256 | 500 |

- 直接运行时内核只编一次模块（按 inode 缓存），之后每次只实例化；经 `node:wasi` 每个进程都要起 Node、再交给引擎编一遍。
- 这个程序头几次运行一次比一次快（引擎边跑边接着优化它那 53 MB 代码），Chromium 里 T1 直接运行的 11 次是
  2769、1135、871、778、712、617、686、730、633、728、673 ms，所以取 10 次；次数少时两列会显得更接近。
- T2 冷构建的 6 个产物两种跑法逐字节相同；注入类型错误时退出码 2，诊断 `pkg-b/src/index.ts(2,34): error TS2345`。
- 一次 T1 的内核调用：直接运行 2961 次（`fstatat` 1320、`fcntl` 405、`fstat` 400、`read` 392、`openat` 213……），经 `node:wasi` 4100 次
  （多出的是 uvwasi 式的逐级 `readlink` 1072 次）。Node 宿主上这些调用合计约 0.1 秒，其余时间都在 Go 程序自己算。

**体积**（`npm run build && node scripts/pack-dist.mjs`，加 WASI 支持前后）：`process.worker.js` 102,996 → 121,730 字节
（+18,734；brotli 33,002 → 39,477），`kernel.worker.js` 533,636 → 535,158（+1,522），发布包 2,118,279 → 2,137,801（+19,522）。
其后 WALI 的 `readv` 读满那处修正让 `process.worker.js` 小 105 字节（brotli 小 5）；连同下面“改前改后”那几处，到合入前发布包是
2,138,119 字节（比加 WASI 支持前 +19,840；同一棵树打两次能差几个字节）。
WASI 的实现在进程 Worker 的脚本里（`src/shared/wasi.ts`、`src/runtime/wasi.ts` 与只有它们用的，共 17,811 字节、brotli 6,146），页面一侧不变；
WASI 的常量在打包时内联成数字（`src/shared/wasi-types/`），只有 node:wasi 用的分支剔掉了（`H5BOX_UVWASI`）。
这两个文件改成进程 Worker 按需载入评估过，可行，这次不做：每个进程 Worker 的脚本少上面那些字节，载入后的堆少约 32 KB（Node 上量的，
gc 后的已用堆）；代价是第一次起 WASI 程序多取一次脚本，页面换了版本时按需取到的那份还可能与在跑的脚本对不上。

**量法**：`node tests/integration/wasi-bench.ts [--ts <解开的包目录>]`（Node 宿主）、`npm run build && node tests/e2e/wasi-bench.mjs [--ts …]`（页面里）。
1% 上下的差别要两棵树在同一个 Node 进程里逐次交替地量（下面几种都是仓库外的脚本，做法照这里）：

- 起停：两棵树各起一个内核，从宿主逐次交替起 `/bin/true`（每块里谁先轮换），100 对一块、40 块；一次报两边一次起停 10% 截尾均值之比，
  按整块重抽样给 95% 区间。哪棵当 A、哪棵先起，四种组合各跑 3 次，12 次取均值与 t 区间，1 分钟负载低于 0.8 才开始。
  同一空闲时段里把改前的树的一份副本也这样对它自己量，看这台机器的零点（再逐次减去同一轮、同一组合里副本那次）。
  工作站用的是同样的逐次交替与四种组合各 3 次。
- 读写热路径：`bench`（系统调用往返、写 1 字节、文件读写、管道、fork）与 `dd 64 MiB | cat | cat`，两棵树逐轮交替 30 轮、两种先后各一回，
  报两边的中位数、逐轮之比的均值与按轮重抽样的 95% 区间。
- 找落点用剖析而不是墙钟：`node --cpu-prof --cpu-prof-interval 100`，主线程与每个 Worker 都记，同一 Node 进程里两棵树交替 6000 对；
  Worker 的帧按模块路径、主线程的按每次起停的时间窗分到两棵树。同一棵树的两份互比当 A/A，比它小的差不算数。

### WALI 程序：改前改后

加 WASI 支持后，工作站量出宿主直接起 WALI 程序（`/bin/true`）慢 +0.552% [+0.196, +0.908]，约每次 3.5 µs，是几处小开销叠加，
不是一个函数。已改掉的：

- 时钟读数改回两个 8 项的 `Float64Array`：一个 16 项（128 字节）的超过 V8 放在堆里的 64 字节，要另分配缓冲区
  （云端剖析找到，云端约每次 3–4 µs，工作站约 0.9 µs）。
- 装导入时 WASI 分支里回 `ENOSYS` 的闭包不取循环变量：取了，V8 就给循环的每一轮建一个上下文，WALI 程序的每个导入也建（云端剖析找到）。
- 照工作站的剖析改的（云端剖析分不出）：内存池不用 `WeakMap` 记“精确”交出的大小，记在交出的那项上、由内核还时带回；
  起进程的消息只有 WASI 程序带 `wasiShared` 键；时钟读数在线程第一次读时钟时才建；WALI 的分块读放在模块级，不再每次起进程建闭包；
  装导入每个导入只判一次是不是 WASI；只为 WASI 程序算剩下的内存额度。

改完，云端照上面的量法对加 WASI 支持前的内核量两回：这几处改之前的那份两回都分得出（+0.78%、+0.84%，区间不含 0）；
改后 +0.02%（第一回，还没改闭包那处）与 +0.25% [−0.26, +0.77]，区间都含 0。但改后逐次减改之前是 −0.58% [−1.45, +0.28]，也含 0，
副本对自己两回的均值也差 0.25 个百分点：零点几个百分点的差云端分不出。工作站照同样做法再量（与改之前那份交替着量，1 分钟负载 0.9–1.6）：
改后 12 次 +0.14% [−0.27, +0.54]，区间含 0，约每次 0.9 µs（95% 上界约 3.6 µs）；同一时段改之前那份 8 次 +0.42% [−0.25, +1.10]，
与上一回的 12 次合起来 +0.50% [+0.20, +0.81]。改后逐次减改之前 −0.32% [−1.08, +0.43] 仍含 0：改后在工作站上量不出变慢，改好了多少分不清。

剩下的，每次起进程几个到几十个 ns，估计合起来在 1 µs 以内（没有单独量）：

- 分配内存时一次 ABI 比较；起进程多算一次映像大小、读一次命令的内存上限；装映像多两次赋值、一次比较；起进程的消息多一次判断。
- 内存池：取、还各一次比较；项里多一个“WASI 程序还回的”标记，让 WALI 程序不拿走它、下一个 WASI 程序才复用得上；
  挑选时对池里每一项（最多 8 项）多读一个字段、多两次比较。
- 算内存用量多一次 ABI 比较（每次起停约调 3 次；不设上限时检查额度那处不调）。
- 装导入一次 ABI 判断、每个导入一次判空；每次读多传几个参数、多两三次比较。读时钟的线程第一次读时建一个对象（不读时钟的进程不建）。
- 装载时按导入的模块建一个集合（每个程序文件一次，按 inode 缓存）；每个 Worker 多载一份 WASI 的实现（Worker 复用）。
- 工作站剖析里 Worker 在 `SYS_mmap` 上等得多的那份：内核的 `mmap` 一路与改前相同，那是 Worker 等主线程回话；
  起进程头几次系统调用正赶上主线程做起进程的那些事，上面已改的几项也在其中（推断，没有单独量）。
- 工作站剖析里主线程的 `channel.release`（退出时的 `Atomics.notify`）与 `kernel.run`（自旋等待）两项，代码与改前相同。

`bench` 的管道一项，工作站量的吞吐低 2.2%（区间 [−15.2%, +9.3%]），判为抖动；云端剖析管道没找到变慢的地方，
分块读挪到模块级前后两种先后各量一回，区间都含 0。改完工作站再量：两种先后各 15 轮，中位数 1,353 对 1,344.5 MiB/s，
差 −0.6%（区间 [−7.7%, +8.2%]），30 轮里改后低的 16 轮，没量出变慢。

## 限制与以后

- `wasi_unstable` 不支持（三处布局不同：`fd_seek` 的 whence、filestat 的 nlink 宽度、时钟订阅多一个字段）；reactor 不能当程序跑。
- 同时导入 `wali` 与 WASI 的模块照旧按 WALI 跑，WASI 的导入是 `ENOSYS` 的桩（[go-threads.md](go-threads.md) 路线 A 要的混合导入没做）。
- wasi-libc 程序的当前目录靠上面的规则近似，界限见那张表（从根算的改动只落在当前目录之内）；`chdir` 不改内核里的当前目录。
- 没有只读文件的租约，读小文件多的程序每次读都进内核。
- ^Z 停不住一直在算的 WASI 程序（见“其余”）。
- 时间戳的分辨率（约 244 ns）是内核的，不只是 WASI 的。
- wasi-threads 的线程不能单独收信号（WASI 没有信号处理函数）。
- **V8（Node.js、Chromium）上，一个线程新长出的内存交给别的线程，对方可能 SIGSEGV。** 一个线程 `memory.grow`（`malloc` 经 `sbrk`
  长内存就是）之后，别的线程要过一阵才知道新的大小，这之前它在新长出的部分做原子操作（原子读、原子写、`rmw`、`cmpxchg`）或
  `memory.fill`、`memory.copy`（开 bulk memory 编的 `memset`、`memcpy`）按旧大小判越界、trap；普通读写不受影响。只在那个线程从对方
  长内存起一直没出 WebAssembly（没调过 WASI 函数）、也没在 `memory.atomic.wait32` 里睡着过（pthread 的锁要等时、条件变量都这样睡）时
  出现：拿到地址后先调一次 WASI 函数（如 `sched_yield`）就没事。WALI 程序的内存由内核长，回应前等别的线程看见（`kernel/sigpoll.ts`）；
  WASI 程序自己长，内核不知道。Firefox、WebKit 没有这回事。量的（Node 22.23.5，4 核；文本格式写的小程序：主线程长一页，隔一段时间
  把新页里的地址交给另一个在纯 WebAssembly 里自旋等着的线程，它拿到就 `cmpxchg`；每次运行 3 回，每次换一份新编的模块，各 100 次）：

  | 长内存到交出地址 | 0.2 ms | 0.5 ms | 1 ms | 2 ms | 5 ms |
  | --- | --: | --: | --: | --: | --: |
  | 自旋只读那个字，失败 | 98% | 32% | 11% | 6% | 2% |
  | 自旋里还做 64 位除法，失败 | 100% | 100% | 45% | 14% | 1% |

  马上交出的 50 次全失败（原子读、原子写、`memory.fill`、`memory.copy` 也是），普通读 0 次；拿到后先调一次 WASI 函数的、在
  `memory.atomic.wait32` 上睡着等叫醒的各 50 次 0 次；隔 50 ms 的 30 次 0 次。同一份模块在同一个 Node 进程里跑过几次之后就量不出来，
  每次新编才每次都有。主会话在工作站用 wasi-sdk 编的 C 程序（两个线程边分配边把新块里的地址交给对方）：Node 22.23.5 50 次 1 次、
  Chromium 153 56 次 3 次，Firefox 155、WebKit 26.6 各 21 次 0 次。
  没修：照 WALI 的办法把 `memory.grow` 换成经内核长、等别的线程看见再回，内核叫不进一个不出 WebAssembly 的 WASI 线程，只能干等
  （没有循环头检查的 WALI 程序也只给 1 ms），上表等 5 ms 还有 1–2%。要可靠得像 WALI 程序那样在每个循环头加检查（装载时改写程序；
  WALI 那边量的代价是慢 0–5%、最坏约 10%，体积 +2–4%），还要让内核知道哪些线程睡在 `memory.atomic.wait32` 里（不然每次长内存都要等
  它们 100 ms），没做。
- preview2（组件模型）、wasi-nn 一类的扩展不在范围内。
