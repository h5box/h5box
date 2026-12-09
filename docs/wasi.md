# WASI 程序

> 现状：内核直接运行 WASI preview1 / wasi-threads 程序（`wasm32-wasip1`，含 C、Rust、Go、Zig、AssemblyScript、TypeScript 7 `tsc.wasm` 等），不经盒内 `node`。完整函数与分支以源码为准：`src/shared/wasi.ts`（46 个 preview1 函数，与 `node:wasi` 共用）、`src/runtime/wasi.ts`（进程侧人格）、`src/kernel/loader.ts`（识别与缓存）。本文只记设计取舍、跨模块约定、踩坑、实测数字与未解决限制。

## 识别与共核分工

- **识别与拒绝（`src/kernel/loader.ts`）**：带执行权限的 `.wasm` 若导入 `wasi_snapshot_preview1` 或 `wasi`（`wasi-threads`）、**不导入 `wali`** 且导出 `_start`，按 `abi = 'wasi'` 运行。以下回 `ENOEXEC`：
  - `wasi_unstable`（preview1 前的接口：`fd_seek` whence、`filestat.nlink` 宽度、时钟订阅字段布局均不同）；
  - 仅导出 `_initialize`、无 `_start` 的 reactor（库，非程序）。
- **混合导入与未知导入（`src/runtime/process.ts`）**：同时导入 `wali` 与 WASI 的模块按 WALI 运行，其 WASI 导入落为返回 Linux **`-ENOSYS`（-38）** 的桩；`abi = 'wasi'` 下，仅 `wasi_snapshot_preview1` 中未知或签名不匹配的导入允许装载并在调用时返回 WASI **`ENOSYS`（52）**（其余模块未知导入回 `-ENOSYS`，均记一次日志）。
- **无需也不可过 `tools/prepare-wasm.mjs`**：WASI 无 `fork`/`setjmp`/信号处理函数，且 Go `wasip1` 产物会让当前 `prepare-wasm.mjs` 崩溃（未开 `BulkMemoryOpt`，见 [go-wasm.md](go-wasm.md) B4）。代价是没有循环头信号检查，见下文“时钟、设备与信号细节”。
- **与 `node:wasi` 共用一份核心（`src/shared/wasi.ts`）**：按 uvwasi 检查次序实现 46 个函数，差异经 `WasiTable` 与 `createWasi(..., uvwasi)` 隔离——`node:wasi`（`src/nodejs/bindings/wasi.ts`，`uvwasi = true`）维护独立描述符表与 uvwasi 路径沙箱（其相对 uvwasi 的有意差异及 napi-rs 线程开销见 [architecture.md](architecture.md)“WASI 与 napi-rs 的 Wasm 绑定”）；内核直跑（`src/runtime/wasi.ts`，`uvwasi = false`）复用进程描述符并由内核解析路径。
  - **跨模块构建约束**：`scripts/build.mjs` 将 `H5BOX_UVWASI` 定为 `false`，使 esbuild 从 `process.worker.js` 剔除 `node:wasi` 专用分支（由 `tests/unit/wasi-bundle.test.ts` 锁定，常量经 `src/shared/wasi-types/` 内联为数字）。改动 `src/shared/wasi.ts` 后须先 `npm run build:node` 再跑 `nodejs-wasi.test.ts`（其运行打包好的 `demo/apps/node.jsexe`）。
  - **直跑相对 `node:wasi` 的关键行为取舍**：`fd_readdir` 直接 `lseek`（按内核 `d_off` cookie）+ `getdents`，列出 `.`/`..` 与真实 inode 且边读边删不漏项；设时间保留毫秒小数并把 `UTIME_NOW`/`UTIME_OMIT` 交内核（不截整秒）；`fd_fdstat_get` 转成 WASI fdflags（非原始 `F_GETFL`）；`fd_prestat_get` 对非预打开描述符回 `EBADF`（非 `EINVAL`，wasi-libc 与 Go 靠 `EBADF` 停止枚举，同 wasmtime）；`fd_prestat_dir_name` 缓冲不足回 `ENAMETOOLONG`、`path_readlink` 照 `readlink(2)` 截断；`clock_res_get` 报 1 µs（同 WALI，而非 uvwasi 的 1 ns）；`proc_raise` 发给调用线程（`tkill`，同 `raise(3)`，非进程 `kill`）；`fd_renumber(x, x)` 校验 `x` 已打开；零长度读写仍进内核校验描述符；`sock_recv` 填满全部 iovec（至 `MAX_IO_BYTES`）且支持 `RECV_PEEK`（不支持 `RECV_WAITALL`：内核 `recv` 不等满），读到 0 字节回 0（非 `EAGAIN`）；`sock_shutdown` 支持读/写/双向（`how=0` 回 `EINVAL`）。

## 描述符、路径与环境

盒内 WASI 程序是普通 Linux 进程，与 WALI 程序看到同一整棵文件系统，**没有 WASI 路径沙箱**；预打开目录只是程序找文件的入口。

- **描述符直接用进程 fd（无独立运行时表）**：**设计理由**：`wasi-threads` 每线程一个 Worker、各持一份运行时，若描述符表放运行时里，线程间看不到彼此打开的文件（`node:wasi` 即如此）；放在内核既天然全线程共享、与 `/proc/<pid>/fd` 和 `/dev/fd/N` 同号，也让相对目录描述符的 `openat` 在目录改名后仍有效。
- **跨线程共享状态与 4096 号上限（`StartMessage.wasiShared`）**：WASI rights 非内核概念，`fd_fdstat_get` 按类型与打开方式现算再减去已收走的权限。内核为每个 WASI 映像配 `32772` 字节共享内存（`WASI_SHARED_BYTES = 4 × (1 + 2 × 4096)`：1 字存预打开目录位图，每 fd 2 字存被收走的 base/inheriting rights）。**4096 号起记不下**：对其收窄权限（`fd_fdstat_set_rights`）或将已收窄权限的 fd `fd_renumber` 到 `≥ 4096` 号报 `ENOTSUP`；回落到根打开（只读）或从已收窄目录打开的新 fd 若落在 `≥ 4096` 号，打开失败报 `EMFILE` 并立即关闭。
- **预打开目录 3、4、5 的顺序约定（跨工具链不可轻改）**：
  - `3 → "."`（cwd）：供取**第一个**预打开目录作 cwd 的工具链（Zig `std.fs.cwd()`、AssemblyScript `as-wasi`）；
  - `4 → "/"`（根）：供 Go（用 `PWD` 拼绝对路径后按**字符串前缀**匹配预打开目录）——**严禁再增加其他绝对路径预打开目录**，否则 `/work/p` 会误匹配 `/work/package.json`；
  - `5 → "."`（cwd）：供 wasi-libc（C、Rust，多个同样匹配时取**最后一个**）。
  - **坑**：父进程继承的 3–5 号 fd 启动时按序移到 ≥ 6 号（故 `prog 3<file` 落在 6 号）；`RLIMIT_NOFILE` 过小移不动时保留原号，该槽不再作为预打开目录（wasi-libc/Go 问到即停）。仅可穿过（`--x`）的目录回退用 `O_PATH` 打开（可查找，列目录报 `EACCES`）；连 `O_PATH` 都打不开时留空，绝不拿 `/` 顶替。预打开标记存上述共享内存并在全线程同步：关掉 3–5 号会清掉标记；`fd_renumber(x, x)` 保持不变，3–5 号之间换号时目标号继承源号标记、源号清空（如 `fd_renumber(4, 5)` 使 5 号变为 `/`），移出 3–5 号或被非预打开 fd 覆盖则标记消失。
- **路径解析**：照 `openat()`，无论相对哪个目录 fd，绝对路径均从 `/` 起（WASI 规定须拒绝，此处放行是因为 Zig 等工具链直接把用户给的绝对路径传进 `path_*`），`..` 可自由越出，符号链接照常跟随；`ENOTCAPABLE` 仅来自收窄过的权限或下述根回落只读限制。
- **wasi-libc 当前目录歧义处理（仅 5 号仍是 `.` 且 `cwd !== '/'` 时生效；Go、Zig 不走此路）**：wasi-libc（wasip1）不知进程 cwd，一律把相对路径拼在 `/` 后再去前导 `/`，因此 `/etc/hosts` 与 `etc/hosts` 到达运行时均为 5 号下的 `etc/hosts`（`getcwd()` 恒答 `/` 除非程序自调 `chdir`）。规则（`runtime/wasi.ts` `either()`/`instead()`/`within()`）：
  1. `.`、`./…`、`..`、`../…` 固定走 cwd（注意：wasi-libc 会先剥去 `./`，且**点文件如 `.env` 不在此豁免之列**，只读时仍会回落到根）。
  2. 只读调用（`stat`、`readlink`、只读 `path_open`）先查 cwd，不存在再查 `/`；经根回落打开的 fd 全进程剥去 `RIGHTS_CHANGE`（且向下继承），**例外**是带 `O_DIRECTORY` 或 `lstat` 确认为目录且经 `within()` 判定在 cwd 或其下的目录（使 Rust `remove_dir_all("/work/sub")` 可删而 `/etc` 得 `ENOTCAPABLE`；普通文件及未带 `O_DIRECTORY` 经符号链接打开的目录不走 `within()`，即便在 cwd 内也保持只读）。
  3. 改动调用（带写/`O_CREAT`/`O_EXCL`/`O_TRUNC` 的 `path_open`、`unlink`/`rmdir`/`rename`/`mkdir`/`utimens`、`link`/`symlink` 新名）先走 cwd；得 `ENOENT` 时若从 `/` 算的**父目录**经内核解析后落在 cwd 或其下（`within()` 沿 `..` 按 `(dev, ino)` 向上比对进程 cwd，不按名字也不靠 `/proc`，cwd 运行中改名、`chroot` 及 5 号被他线程换号时均准确；cwd 本身及 `.`/`..` 结尾不改写；仅查父目录、不拦截末段符号链接，末段跟随行为同当前目录下的相对路径），才改走 `/`（`rename` 依次试换旧名、换新名、两头都换）。
  - **不可消除的边界**：写/删/新建 cwd 之外的绝对路径（如 `/tmp/out.o`、`/work/../etc/x`）一律 `ENOENT`（根下文件不动）；顶层新建 `/x` 会建在 `<cwd>/x`；`<cwd>/lib/x` 会遮蔽 `/lib/x`；`/` 到达时为 `.` 因而指向 `<cwd>`；`path_link` 旧名按只读规则可回落到根，故可在 cwd 内为根下文件建硬链接并经新名修改它；`chdir(相对路径)`（含 `..`）照常，`chdir(绝对路径)` 在 cwd 内可读写、之外写得 `ENOENT`。需要无歧义地修改 cwd 之外的绝对路径时，须从 `/` 运行。
  - **额外调用成本**：只读路径多 1 次 `fstatat`（cwd 命中）或 2 次（回落到根）；回落打开目录与改动 `ENOENT` 回退再多沿 `..` 往上的级数 + 1–2 次 `fstatat`（每线程首次另 +1 次取 cwd；Node 上回落开/关目录约 22–33 µs）。
- **`PWD` 修正与符号链接取舍**：Go `syscall` 不校验就信 `PWD`（`tsc.wasm` 缺 `PWD` 会把 cwd 当 `/`）。运行时仅在给程序的环境副本中（`/proc/<pid>/environ` 原样不变）补上 `PWD=<cwd>`，或把非绝对路径/指向错误 `(dev, ino)` 的 `PWD` 改对。**有意保留经符号链接的 `PWD`**（如 `/lnk → /a/b`），使 Go `os.Getwd()` 同 Linux；代价是 Go 对相对路径按字面消 `..`，`cd /lnk` 后 `../x` 会解析成 `/x`（Linux 为 `/a/x`），两全需用 `cd -P`。
- **时钟、设备与信号细节**：
  - 复用 `src/shared/clock.ts`：单线程每时钟每次读至少递增 1 ns；**`PROCESS_CPUTIME_ID` 与 `THREAD_CPUTIME_ID` 均返回内核采样的进程 CPU 时间（`RUSAGE_SELF`）**。
  - 终端报 `CHARACTER_DEVICE` 且不含 `FD_SEEK`/`FD_TELL`（wasi-libc `isatty()` 靠此判断）；管道报 `SOCKET_STREAM`（同 uvwasi）。
  - 无信号处理函数，仅走默认动作：`^C`/`SIGTERM`/`SIGKILL` 等终止信号由内核直接结束进程，纯计算中的线程同样立刻终止（仅处于用户态纯计算或映像带 Wasm 异常标签的线程会直接终结 Worker、不回池子，在用户态被杀时内存也不复用；停在系统调用或 `poll_oneoff` 睡眠且无异常标签的线程则经 `release()` 展开回到 Worker 池）；`^Z`/`SIGSTOP` 须等线程下一次 WASI 调用返回才停住，被 `SIGSTOP`/`SIGCONT` 打断的调用（`-EINTR`）由 `runtime/wasi.ts` 透明重发。

## 与 WALI 的差别

| 方面 | WALI | WASI（直跑） |
| --- | --- | --- |
| 进程与信号 | 支持 `fork`/exec、信号处理函数、循环头信号检查（`^Z` 随时停） | 无 `fork`/exec/信号处理函数；`^Z` 须等下次调用返回才停 |
| 套接字与 fd | 完整套接字；3–5 号自由使用 | 仅继承来的 `sock_accept`/`recv`/`send`/`shutdown`（Go `net` 为进程内假网络）；3–5 号固定为预打开目录，继承的移至 ≥ 6 号 |
| 当前目录与权限位 | 内核 `chdir`、`chmod`/`chown` 生效 | `chdir` 仅改 wasi-libc 内部账本；无 `chmod`/`chown`（Go `Chmod` 静默无效） |
| 只读文件租约 | 线程本地读，不进内核（[compat.md](compat.md)） | 未接入，每次读均进内核 |
| 时间戳分辨率 | 内核存 float64 毫秒（约 244 ns 一格） | 同内核，WASI 纳秒接口往返会有几十至 ~244 ns 舍入差 |
| 内存上限与回收 | `mmap` 时检查上限 | `exec`/`spawn` 时按此刻剩余额度向下分档封顶最大值（`stepDown` 复用池内存），且按声明初始页精确分配、长过的内存不回池；封顶事后不收紧，多 WASI 先后或并发启动再各自增长（或他进程后续占额）均可超额；仅硬 `RLIMIT_AS` 参与封顶，软 `RLIMIT_AS` 与 `RLIMIT_DATA`（软硬均）不封顶（详见 [limits.md](limits.md)） |

## 线程（wasi-threads）

- **复用现有线程路径**：`wasi.thread-spawn(arg)` 走内核 `K.thread_spawn`（不增 kcall），新线程 Worker 在同一块共享内存上实例化同一模块并调用 `wasi_thread_start(tid, arg)`（不再开预打开目录）；线程号为内核任务号（`2..4194304`，落在 wasi-threads 要求的 `1..0x1FFFFFFF` 内）。模块内存导入名不限于 `env.memory`（任意名字均可）。
- **WebKit 256 MiB 预留跳过**：WebKit 首线程预留 256 MiB（[architecture.md](architecture.md) 缺口 2）对 WASI 程序**关闭**（`src/kernel/kernel.ts`），因 WASI 从内存末尾自行 `memory.grow`，预留反而用不上（工作站实测起线程后 `memory.grow` 在 WebKit 26.6、Firefox 155 各 21/21 通过，`wasi-bench.mjs` 在 WebKit 26.6 跑通）。
- **退出语义**：任一线程 `proc_exit(n)` 或 trap 立即结束整个进程（包括自旋、睡在 `memory.atomic.wait32`/`poll_oneoff` 或读阻塞的线程）；`_start` 返回以 0 结束整个进程、不等其他线程；`wasi_thread_start` 返回只结束本线程（最后一个线程退时退出进程）。
- **`thread-spawn` 拒绝条件**：未导出 `wasi_thread_start` → `-ENOSYS`；**模块含主动数据段 → `-EOPNOTSUPP`**（新实例会重放初始数据覆盖已改写的全局变量；`wasi-threads` 工具链产出被动数据段）；任务数到顶 → `-EAGAIN`（[limits.md](limits.md)）；通道 SAB 分配失败 → `-ENOMEM`。

## wasi-testsuite

手动验证脚本 `scripts/wasi-testsuite.ts`（将检出当数据按 SHA-256 校验，需 `demo/apps/busybox.wasm` 供 `root` 用例做 `chroot`；具体拉取与参数见脚本文件头）。2026-12-06 实测结果：

- **preview1**（`prod/testsuite-base` `@de056c60`）：**C 13/14，Rust 39/46，AssemblyScript 9/12**。全部 11 条失败均因“按 Linux 进程而非沙箱客运行”，已钉在脚本 `EXPECTED_FAILURES`（有出入则退出码 1）：
  - `c/sock_shutdown-invalid_fd`（1）：假定 fd 3 未打开，此处为预打开目录（得 `ENOTSOCK` 非 `EBADF`）；
  - `rust/dir_fd_op_failures`、`rust/directory_seek`（2）：要求目录 `fd_seek` 失败，内核同 Linux 允许；
  - `rust/fd_filestat_set`、`rust/path_filestat`、`rust/symlink_filestat`（3）：测 100 ns 时间差，内核毫秒双精度（~244 ns）分辨不了；
  - `rust/interesting_paths`、`rust/symlink_create`（2）：要求拒绝绝对路径、`..` 越界与绝对符号链接目标，此处按 `openat`/`symlink` 放行；
  - `assemblyscript/environ_*`（3）：数环境变量个数，此处恒有 `PWD`。
  - **暗坑与遮蔽断言核查**：路径末尾带 NUL 字节此处照 uvwasi 当结束符接受（`src/shared/wasi.ts` `pathArg`）；Rust 用例默认宽松错误码，若设 `ERRNO_MODE_UNIX` 另会失败 `path_symlink_trailing_slashes`（对已有文件 `symlink("source", "target/")`，内核与 Linux 6.18 均回 `EEXIST` 而非 `ENOTDIR`）。被首条分歧中止的 Rust 用例已核过余下断言（临时切换对应行为后，`symlink_create`/`dir_fd_op_failures`/`directory_seek` 余下断言全过，`interesting_paths` 后续仅再遇末尾 NUL 与 `..` 越界），无隐藏 bug。
- **wasi-threads**（`prod/testsuite-all` `@3db7f5d1`，`--threads`）：**15/15 全过**（脚本为该组提供写端常开的 stdin 管道，供读阻塞用例等待）。
- **Node 自带 WASI 用例**（`tests/integration/nodejs-wasi.test.ts`）：shell 直跑与盒内 `node:wasi` 逐项比对，22 个单线程用例与 `pthread.wasm` 全部一致；`readdir`（含 `.`/`..`）、`cant_dotdot`、`symlink_escape`（无沙箱）3 个按 Linux 语义断言。

## 数字

脚本：`node tests/integration/wasi-bench.ts [--ts <解开的包目录>] [--only hello|threads|tsc]`、`npm run build && node tests/e2e/wasi-bench.mjs [--ts …]`。下表分两处环境：**工作站**（16 硬件线程空闲，Node v22.23.5，Chromium 153，同 [go-wasm.md](go-wasm.md)）与**云端容器**（4 核有负载，Node v22.23.5，Chromium 158）；**两处数字不可跨表比较**。

- **工作站 — Go 程序**（[go-wasm.md](go-wasm.md) B3，`go1.27.4` `wasip1`，1+5 次中位数，ms）：
  - `hello`：直跑 **2.75**（Node）/ **1.15**（Cr 153）vs 经 `node:wasi` 45.52 / 67.51（快 **16.6× / 58.7×**）；
  - `walk`（20,200 文件）：直跑 **705.9** / **523.7** vs 经 `node:wasi` 1152.4 / 891.2（快 **1.63× / 1.70×**，Cr 与盒外原生 Node 527.6 持平）；纯计算持平（`chan` 慢 1.4%–1.9%，其余快 0.2%–6.5%）；`caps` 13 项逐行一致，`SIGINT` 69.6 ms 结束。
- **工作站 — `tsc.wasm` 直跑 vs TS 6 替身**（`@typescript/typescript-wasip1-wasm@7.1.1-rc`，53.6 MB，直跑 1+10 次 / TS 6 替身见 [go-wasm.md](go-wasm.md) A3 列 `e` 1+5 次中位数，ms）：

| 负载 | Node：直跑 / TS 6 | Chromium 153：直跑 / TS 6 |
| --- | --: | --: |
| T1：react-ts `tsc -b` | **433.2** / 775.4 | **378.8** / 762.6 |
| T2：冷构建（6 产物逐字节同） | **865.5** / 1072.9 | **859.4** / 893.3 |
| T2：无改动 | **15.0** / 164.5 | **13.6** / 185.9 |
| T2：改上游一文件 | **120.1** / 403.7 | **123.7** / 361.8 |

- **云端容器 — 起停与 `tsc.wasm`**（ms）：
  - **最小 `hello` 起停**（1+30 次中位数）：直跑 WASI **0.77–1.15**（Node 三轮）/ **1.58、1.83**（Cr 158 两轮），与同功能 WALI（0.78–1.01 / 1.54、1.76；WASI 仅多 4 次内核调用：3 `openat` + `getcwd`）同档，比盒内 `node:wasi`（51–55 / 91.4）快 **50–60×**。
  - **`tsc.wasm` 直跑 vs 经 `node:wasi`**（1+10 次中位数）：T1 Node **687** / 2136、Cr 158 **728** / 1018；T2 冷 **1431** / 2885、**1770** / 1953；T2 无改动 **26.4** / 513、**24.3** / 292；T2 改一文件 **195** / 1365、**256** / 500。**量数坑**：直跑按 inode 缓存编译模块，且引擎在头 5–6 次仍持续优化 53 MB 代码（Cr T1 前 11 次：2769→1135→871→778→712→617…），次数少会低估直跑优势。T1 内核调用直跑 2961 次 vs `node:wasi` 4100 次（多 1072 次 uvwasi 逐级 `readlink`；Node 侧调用合计 ~0.1 s，大头在 Go CPU）。
- **多线程加速**（1+10 次中位数，1 / 2 / 4 线程，ms）：
  - 云端容器 `SPLIT` 2²⁹ 步（括号为 0 步空跑）：Node **265.8 / 143.3 / 76.0**（2.60 / 2.63 / 3.45），Cr 158 **268.7 / 141.2 / 82.3**（1.00 / 1.30 / 2.89）——2 线程 **1.85–1.90×**，4 线程 **3.26–3.50×**。
  - 工作站 wasi-sdk 25 C pthread 矩阵乘（N=768，逐位同本机 gcc）：Node **201.8 / 107.8 / 62.9**，Cr 153 **203.9 / 106.1 / 62.9**——4 线程 **3.21×**（扣主线程串行段 **3.86×**）。
- **体积与不按需载入的取舍**：WASI 含线程共使 `process.worker.js` 增约 **19.0 KB**（brotli 约 +6.6 KB）、`kernel.worker.js` 增约 **1.8 KB**、发布包总增约 **20.2 KB**（其中 `shared/wasi.ts` + `runtime/wasi.ts` 占 17,811 B / brotli 6,146 B，线程占发布包 +402 B）。**评估过进程 Worker 按需载入但放弃**：虽可省去上述字节与每 Worker 约 **32 KB** 堆（Node GC 后实测），但首次起 WASI 多一次脚本拉取，且页面更新部署后按需脚本可能与在跑 Worker 版本错配。
- **对 WALI 热路径的影响与 V8 性能坑（改代码勿退回）**：引入 WASI 初期工作站曾量出 `/bin/true` 起停退步 **+0.552% [+0.196, +0.908]**（约 3.5 µs，多处小开销叠加）；逐项消除后，工作站同进程交替 A/B 复测 `/bin/true` 起停 **+0.14% [−0.27, +0.54]**、`bench` 管道吞吐 **−0.6% [−7.7%, +8.2%]**，均含 0（无显著回归）。保住零回归依赖以下非直观写法：
  1. `ClockReadings`（`src/shared/clock.ts`）必须保留**两个 8 项 `Float64Array`**（各 64 B，放 V8 堆内）并在首次读时钟时懒建——合并为一个 16 项（128 B）会触发堆外缓冲分配（每次起进程慢 ~0.9 µs 工作站 / 3–4 µs 云端）；
  2. `ProcessRuntime.buildImports`（`src/runtime/process.ts`）中 WASI `ENOSYS` 闭包**不可捕获循环变量 `imp`**，否则 V8 为循环每一轮建块上下文、拖慢 WALI 导入；
  3. `StartMessage` 仅 WASI 映像附带 `wasiShared` 键（`src/kernel/kernel.ts`）；`MemoryPool`（8 常规槽 + 至多 2 大内存槽）将 `exact` 存在 `Pooled`/`Mm` 上（不用 `WeakMap`），并以 `kept` 作为排序键让 WALI 优先挑非 WASI 归还的内存、尽量留给下一个 WASI 复用（非硬禁，池内无别块同上限内存时 WALI 仍会取走）；
  4. `src/runtime/wali/syscalls.ts` 的分块读 `readChunks` 须留在模块级，不可收回 `createWaliSyscalls` 闭包内（否则每次起进程重建闭包，拖慢起停）。
- **微秒级回归排查口径**：云端 4 核容器副本对自己的 A/A 均值误差约 **0.25 个百分点**，分不出 <1% 的起停差；排查微秒级回归须在空闲工作站将两棵树放在同一 Node 进程内逐次交替 A/B（轮换先后并配同树 A/A 零点对照），找落点用 `node --cpu-prof --cpu-prof-interval 100`（主线程与 Worker 同记）配 A/A 基线，比 A/A 噪声小的差不算数（不用墙钟拆段）。

## 已知问题与限制

- **V8（Node、Chromium）跨线程 `memory.grow` 可致 SIGSEGV（未修）**：线程 A 调 `memory.grow`（如 `malloc`/`sbrk`）后，V8 不会立即同步新大小给别的线程；线程 B 在新页做原子操作（`load`/`store`/`rmw`/`cmpxchg`）或 `memory.fill`/`memory.copy`（开 bulk memory 编的 `memset`/`memcpy`）会按旧大小判越界 trap（普通读写不受影响），直到 B 离开过 Wasm（调任意 WASI 函数）或在 `memory.atomic.wait32`（pthread 锁等待与条件变量走它）里睡过。Firefox、WebKit 无此问题。
  - **实测**（Node 22.23.5，4 核，每次新编模块跑 100 次，线程 B 纯 Wasm 自旋等新页地址后 `cmpxchg`；同模块在同 Node 进程复用几次后会测不出）：长内存到交出地址间隔 0.2 / 0.5 / 1 / 2 / 5 ms 时，自旋读失败率 **98% / 32% / 11% / 6% / 2%**（带 64 位除法为 100% / 100% / 45% / 14% / 1%），立即交出 50/50 全败；调一次 WASI 函数、经 `wait32` 唤醒或间隔 50 ms 均 0 败。工作站 wasi-sdk 双线程分配器复现：Node 22.23.5 **1/50**、Chromium 153 **3/56**、Firefox 155 **0/21**、WebKit 26.6 **0/21**。
  - **为何不修与绕法**：WALI 由内核增长并经 `kernel/sigpoll.ts` `growthSeen` 等他线程看见，但 WASI 自行 `memory.grow`、内核不可介入也不可能叫停纯 Wasm 线程（无循环头检查的 WALI 也只干等 `UNPOLLED_MS = 1 ms`，上表 5 ms 仍有 1–2% 失败）；可靠修复须装载时加循环头检查（WALI 侧代价：慢 0–5%、最坏 ~10%，体积 +2–4%）且追踪睡在 `memory.atomic.wait32` 的线程（否则每次增长干等 `POLLED_MS = 100 ms`），暂不做。程序绕法：拿到他线程新分配地址后先调一次 WASI 函数（如 `sched_yield`），或经 `wait32` 同步。
- **其余未支持项**：不支持 `wasi_unstable`、reactor、preview2（组件模型）与 `wasi-nn` 等扩展；不支持 `wali` + WASI 混合导入（[go-threads.md](go-threads.md) A 路所需）；无只读文件租约；`^Z` 停不住纯计算循环；wasi-threads 线程不能单独收信号；时间戳受内核 ~244 ns 分辨率限制；wasi-libc 当前目录受上述近似边界限制。
