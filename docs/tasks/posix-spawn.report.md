# 报告：`posix_spawn` 不经 fork（第 1 段，云端）

分支 `task/posix-spawn`。第 1 节是动手前定下的设计（做的时候补了两处，标“做时补”；审查后改的标“审查后”）；第 2 节起是做了什么、
验收与数字；第 7 节是审查后的修改。

## 1. 设计

### 1.1 导入：`wali.SYS_h5box_spawn`

与具名信号量的 `wali.SYS_h5box_sem_*` 同一族（WALI 模块里 h5box 自己的系统调用，返回 `long`：子进程的 pid 或 `-errno`）。
libc 在 `posix_spawn.c` 里用 `__import_module__`/`__import_name__` 声明它（dlopen 补丁的做法），不动 `syscall_arch.h`
（那里的上下文是 `wali-musl-process-shared.patch` 的，它排在本补丁之后打）。

```c
long SYS_h5box_spawn(const char *path, const struct fdop *actions, const posix_spawnattr_t *attr,
                     char *const argv[], char *const envp[], const char *search);   // 6 个 i32，结果 i64
```

| 参数 | 内容（wasm32 WALI：指针 4 字节，`long` 8 字节） |
| --- | --- |
| `path` | 程序；`search` 非 0 时是 `posix_spawnp` 的文件名 |
| `actions` | `posix_spawn_file_actions_t.__actions`：musl 的 `struct fdop` 链表里最新加的一个，0 = 没有。musl 头插，`next` 指向更早加的；做的次序是从最早的到最新的。节点：`next@0 prev@4 cmd@8 fd@12 srcfd@16 oflag@20 mode@24 path@28`（NUL 结尾）；`cmd` 是 `fdop.h` 的 `FDOP_CLOSE 1`、`DUP2 2`、`OPEN 3`、`CHDIR 4`、`FCHDIR 5` |
| `attr` | musl 的 `posix_spawnattr_t`（336 字节），0 = 全默认。读 `__flags@0`（int）、`__pgrp@4`、`__def@8` 与 `__mask@136`（各是 128 字节的 `sigset_t`，只读头 8 字节：信号 1–64）；`__prio`、`__pol`、`__fn` 不读 |
| `argv`、`envp` | 以 NULL 结尾的指针数组；NULL 当空 |
| `search` | `posix_spawnp` 时调用者的 `PATH`（没设时 libc 给 musl 的默认 `/usr/local/bin:/bin:/usr/bin`）；`posix_spawn` 时 0 |

- **直接读 musl 的结构，不另定一个**：libc 一侧只剩一次调用，每个程序不带转换代码；读布局的代码只在 `src/runtime/wali/structs.ts`
  （布局不出 wali，照约束）。这两个布局在 musl 里 2013 年后只多过 chdir、fchdir 两种动作；换 libc 时要核对（写进文档）。
  Rust 的 libc crate 0.2.191 给这个目标定义的 `posix_spawnattr_t` 也是 336 字节（std 只把它当不透明的块交给 libc）。
- **同步**：运行时一次 `K.spawn`，阻塞到内核回 pid 或 errno。不在 `prepare-wasm` 的 `ASYNCIFY_IMPORTS` 里，不因它做 Asyncify；
  也不在 `RESTARTABLE` 里（文件动作有副作用，不能整个重来）。回来时照常经 `wrap` 送信号。
- **新旧程序**：不导入它的旧程序不受影响。新 libc 编的程序跑在没有它的旧运行时上，导入落到“未实现，回 ENOSYS”，
  `posix_spawn` 回 `ENOSYS`，不会误起。
- **上限**：一次调用最多 4096 个文件动作（运行时数链表时、内核验请求时各查一次，超过回 `ENOMEM`，同 musl 的 `add*` 分配失败）。
  够把默认 `RLIMIT_NOFILE`（1024）以内的描述符逐个 close 再加几个 dup2；也挡住成环的链表和一个调用独占内核的循环。

### 1.2 内核请求

`SpawnRequest`（`src/kernel/sys/spawn.ts`）加一个可选字段 `posix`，其余字段照旧填：`cwd: null`、`fds: []`、`uid`/`gid: -1`，
`pgid` 是 SETPGROUP 的 `__pgrp`（没有该标志时 -1），`setsid` 是 SETSID。

```ts
posix?: {
  actions: [cmd, fd, srcfd 或 oflag, mode, path][];  // 次序即添加的次序；cmd 用 musl 的 FDOP_* 编号
  sigmask: bigint | null;  // SETSIGMASK 的屏蔽字；null：调用线程的
  sigdef: bigint;          // SETSIGDEF 的信号集；没有该标志时 0
  resetids: boolean;       // RESETIDS
  search: string | null;   // posix_spawnp 的 PATH
}
```

### 1.3 每条语义落在哪

| 语义 | 在哪 | 做法 |
| --- | --- | --- |
| 继承描述符 | 内核 | 子进程的表是调用者整张表的副本（含 `FD_CLOEXEC` 的：dup2 的来源常是带 CLOEXEC 的管道），文件动作做完再 `closeOnExec()`，同 fork+exec |
| 文件动作 | 内核 | 照添加的次序：`close` 的错误不管（同 musl）；`dup2` 到别的号清 CLOEXEC，到自己时也清（同 Linux 与 musl）；`open` 先占最低的空号、不是目标号再 dup2 过去并关掉（同 musl，所以 `O_CLOEXEC` 只在恰好落在目标号时留着）；`chdir`、`fchdir` 改子进程的目录。任何一步失败，整个调用回那一步的 errno |
| 以谁的身份做 | 内核 | 文件动作与程序查找由一个“代行线程”做：它的进程是替身（父进程的 pid；子进程的描述符表、目录、身份、终端（做时补：`/dev/tty` 是调用者的终端，SETSID 时没有；审查后：只在 SETSID 时是会话首进程，这时打开的第一个无主终端在子进程建好后归它的会话，之前不属于任何进程组）、将进的资源组 `childGroup ?? group`），睡眠与打断转给调用线程。于是路径的搜索权限、`open` 的权限按子进程的身份（RESETIDS 之后），外部挂载的“写要授予”按子进程的组（`SuperBlock.ungranted`：父进程的 `group ∪ childGroup` 可能更宽，不能拿它放行）。`/proc/self` 是父进程（exec 之前的子进程本是父进程的副本：`/proc/self/exe` 相同） |
| 调用期间调用线程的信号 | 内核 | 像 musl 一样全屏蔽（SIGKILL、SIGSTOP 除外），从进入调用一直到子进程建好（做时补：不只是文件动作期间，载入与预留期间同样），回来时恢复，挂着的那时送达。所以打开 FIFO 等对端时只有 SIGKILL 打断（父进程被杀，整个作废、收拾干净；审查后：后面的动作也不再做）；SIGSTOP 停住调用者，等待照旧，SIGCONT 后接着做 |
| 子进程的屏蔽字 | 内核 | SETSIGMASK 用 `attr` 的，否则调用线程调用时的 |
| 子进程的处置 | 内核 | 被忽略的仍忽略（除非在 SETSIGDEF 里），其余回默认，同 exec；SETSIGDEF 的回默认 |
| SETSID、SETPGROUP | 内核 | 同 musl 的次序先 setsid、后 setpgid：两个都要时 `EPERM`（会话首进程不能换组，同 Linux）；`pgrp > 0` 要在同一会话里有这个组，否则 `EPERM`；`pgrp < 0` 在运行时回 `EINVAL` |
| RESETIDS | 内核 | 有效 id 取实际 id（root 连保存的一起改），即 musl 的 `setgid(getgid())`、`setuid(getuid())`，与 `setuid`/`setgid` 共用一份规则（`setIds`）；在文件动作之前，同 musl。审查后：exec 再把保存的 id 设成有效的 |
| SETSCHEDPARAM、SETSCHEDULER、USEVFORK | 不管 | 同 musl：标志收下、不做；`posix_spawnattr_setsched*` 仍回 `ENOSYS`（那些文件不改） |
| nice | 内核 | 子进程继承调用者的 nice（fork 的语义）。调度策略与 CPU 集合不继承（它们在 `sys/admin.ts` 的 fork 钩子里；那组钩子还带动态库与信号轮询页，spawn 用不得），报告里列为差异 |
| `posix_spawnp` 的查找 | 内核（PATH 由 libc 给） | 文件动作只能做一次（`O_CREAT\|O_EXCL` 不能重做），而 `chdir` 改了相对路径的基准，所以查找在动作之后、在内核里。规则照 `__execvpe`：空名 `ENOENT`；名字含 `/` 不查；名字超过 NAME_MAX `ENAMETOOLONG`；逐个目录试（空的一项是当前目录），`ENOENT`、`ENOTDIR` 接着找，`EACCES` 记着接着找，别的错误（含 `ENOEXEC`）就此回；都不行回 `EACCES`（见过时）或最后一个 `ENOENT`/`ENOTDIR`（审查后，同 musl 与 glibc）。不退回 `/bin/sh` |
| 找不到、没有执行权限、`ENOEXEC` | 内核 | 加载器原有的 errno（目录与非普通文件 `EACCES`，没有 `#!` 又不是 wasm 的 `ENOEXEC`），与 Linux 的 `posix_spawn` 相同 |
| 失败不留半个子进程 | 内核 | 能失败的（setsid/setpgid 的检查、RESETIDS、文件动作、查找与载入、`startTask`、内存）都在建 `Process` 之前；失败时副本表整个关掉、SETSID 的动作取到的终端放开，预留还回，此后的步骤不抛（K32）。动作的副作用（`O_CREAT` 建的文件）留下，同 Linux。外部存储的 `Restart`：每个动作、每次载入各自重跑（page-files 的 `step` 做法），不重做前面的动作 |
| 资源限制、记账、内存池 | 内核 | 与 `spawnChild` 同一条路、同一个次序：载入 → `startTask` → `allocMemory` → `newChannel` → `Process` → `limits.join(childGroup ?? group)` → `setImage` |

### 1.4 libc 与 std

- **libc**（`wali-musl-posix-spawn-fork.patch`，名字不改：vfork 与 `__fork_child` 两处仍在它里面）：`posix_spawn.c` 只剩一次导入调用；
  `posix_spawnp.c` 给 PATH。不再用 `__abort_lock`、管道、`pthread_sigmask`、`pthread_setcancelstate`：子进程的处置由内核从它自己
  记的处置一次算出，不经共享内存；没有管道；导入不是取消点（与原来一样，`posix_spawn` 不是取消点）。`system()`、`popen()` 经它，
  不再带 fork。
- **`posix_spawn_file_actions_addclosefrom_np` 不加**：CPython 3.13 的 `subprocess` 只在 glibc 上走 `posix_spawn`
  （`_use_posix_spawn()` 查 `CS_GNU_LIBC_VERSION`），musl 上加了它也不走；要用还得给 Python 打补丁，而 Python 自己就导入 fork
  （`os.fork`、`_posixsubprocess`），省不下 Asyncify。
- **std**（新补丁 `rust-std-wali-spawn.patch`）：`do_fork` 在这个目标上回 `ErrorKind::Unsupported`（std 给 tvOS、watchOS 的同一做法），
  `fork` 不再链进来。原来退回 fork 的情形里两种改走 `posix_spawn`：改了 PATH（含 `env_clear()`）又不是路径的程序，std 照
  `execvpe` 在子进程的 PATH 里逐个目录调 `posix_spawn`（std 自己的文件动作只有 dup2 与 chdir，重做没有副作用）；`setsid(true)`
  用 `POSIX_SPAWN_SETSID`。仍不能用、`spawn()` 回 Unsupported 的：`uid`、`gid`、`groups`、`chroot`、`pre_exec`、`create_pidfd`（unstable）。
  **不留编译期开关**：要它们的程序可以自己调 `libc::fork`（照旧导入 fork、过 Asyncify）；盒里发布的 Rust 程序（rg、fd、wl-copy 等）都不用它们；
  一个 `--cfg` 开关要穿过 `-Zbuild-std` 与 std 的 check-cfg，得不偿失。

### 1.5 盒里 Node 那条路为什么不受影响

Node 的绑定（`src/nodejs/bindings/process.ts`）不改，请求里没有 `posix`，所以通道上的字节不变；内核在 `posix` 缺省时走原来的每一步，
检查的次序与 errno、子进程的描述符（逐个给出）、信号（全部默认、不屏蔽）、pid 的分配时机都不变。代行线程、调用期间的屏蔽、
文件动作都只在 `posix` 分支里。核对：`jsexe.test.ts` 的 spawn、`syscalls.test.ts` 的两条 K32、盒里 Node 的 `child_process` 测试不改照过。

### 1.6 盒里盒外的边界

这个入口只把内核已有的 `spawn` 给 Wasm 程序，子进程得到的正是 fork+exec 会得到的：继承的描述符、目录、身份、信号。子进程的身份
不高于调用者：RESETIDS 只把有效 id 换成实际 id；exec 把保存的 id 设成有效的（同 Linux 的 execve；各种起程序的路共用 `setImage`），
所以子进程不能凭调用者的保存 id 再 setuid 回去（审查后改：原先保存的 id 照抄调用者的，fork+exec 也一样，见第 7 节 F）。打开、
切目录、查找程序都按子进程的身份与资源组检查，授予不因父进程正在跑的命令组而放宽。没有新的设备、出网或宿主侧的调用；Wasm 程序
本来就能 fork+exec 做到同样的事。

### 1.7 已知与 Linux 不同（小）

- musl/glibc 的子进程会把装了处理函数的 32–34 号（libc 内部信号）设成忽略、带过 exec；这里按 exec 的规则回默认。
- 文件动作里的 `/proc/self` 指父进程（Linux 是子进程：`/proc/self/fd/N`、`/proc/self/cwd` 看的是父进程的表与目录）。
- 子进程不继承调度策略与 CPU 集合（见上表 nice 一行）。
- 调用者在调用中被杀就没有子进程，后面的动作也不做（Linux 的子进程 clone 之后自成一体，照样做完动作、exec）。
- SETSID 的文件动作取到无主终端之后、子进程建好之前（后面的动作等 FIFO 或存储、内存重试都会拉长）：终端的会话记的是调用者的
  pid（替身用它的 pid），前台组为 0（二审后）。这段时间 `TIOCGSID` 看到调用者的 pid、`TIOCGPGRP` 看到 0；终端上的 ^C、^\、^Z 与
  SIGWINCH 不发给任何组，主端关闭（挂断）也不发 SIGHUP 给谁，挂断了的终端不再交给子进程。Linux 上子进程已经建好，这些都落到
  子进程身上（^C 杀掉它、挂断时它收到 SIGHUP）；这里是丢掉。子进程建好时终端改成它的会话与进程组，失败时放开。
- 坏指针（审查后补）：动作链、`attr`、`argv`、`envp` 越界时调用者收到 SIGSEGV（运行时读结构时越界，同别的系统调用读坏指针，
  还没进内核）；`path` 越界当空串，回 `ENOENT`；`search` 越界当空的 PATH，只查当前目录；动作链成环回 `ENOMEM`（数到 4096 个为止）。
  各情形内核不抛、不卡，任务、进程与预留都回原值。

## 2. 做了什么（分支上的提交）

| 提交 | 内容 |
| --- | --- |
| `1f2f99f` docs | 第 1 节设计（这个提交的标题与正文之间少一个空行；想 amend 后强推自己的分支，被权限拒了，就留着） |
| `d18f5a2` feat | 第 1、2 条：运行时导入 `wali.SYS_h5box_spawn`（`runtime/wali/syscalls.ts`、`structs.ts`）；`SpawnRequest.posix` 与它的语义（`kernel/sys/spawn.ts` 的 `posixSpawnSetup`，`Kernel.spawnChild` 分出 `startChild`）；`step()` 从 page-files 挪到 `shared/errno.ts` 共用；`chdir`、`fchdir` 的实现提成函数；第 5 条的集成测试 `tests/integration/posix-spawn.test.ts`（17 条） |
| `14d223e` build | 第 3 条：`wali-musl-posix-spawn-fork.patch` 的 `posix_spawn.c` 改调导入、`posix_spawnp.c` 给 PATH；第 5 条的 `tests/programs/musl/spawn.c` 新用例与 `spawn.expected` |
| `d0ccc35` build | 第 4 条：`tools/toolchain/rust/patches/rust-std-wali-spawn.patch` |
| `8ad1394` docs | 第 6 条：architecture.md（新的“posix_spawn”一条，`spawn`（230）一条）、userland.md、toolchain.md、toolchain-rust.md |
| `35eee6e` docs | 这份报告的第 2–6 节 |

审查后的提交见第 7 节。

没有新的 kcall 号（沿用 `spawn` 230），没有对外的接口与选项；盒里 Node 的绑定一行没动。

## 3. 验收

| 验收 | 结果 |
| --- | --- |
| `npm run typecheck` | 过（`tsc --noEmit` 退出 0；回归的 typecheck 道：`1 passed, 0 failed`；审查后、二审后重跑同样） |
| `npm run regress -- --plan` 里云端能跑的道 | 计划：typecheck、unit（50 个文件）、integration（102 个）、e2e:chromium、e2e:firefox。跑了前四道（`npm run regress -- --lane typecheck,unit,integration,e2e:chromium`）：unit `904 passed, 0 failed`；integration `572 passed, 2 failed, 54 skipped`；e2e:chromium `173 passed, 3 failed, 11 skipped`。5 条失败在改前的树（`origin/main` 的工作树）上单跑同样失败，都是这台机器没有 `demo/apps` 程序包所致（见下）。审查后重跑同样四道：unit `911 passed, 0 failed`；integration `576 passed, 2 failed, 54 skipped`（多的 4 条是新用例）；e2e:chromium `173 passed, 3 failed, 11 skipped`；失败的还是那 5 条、原因相同。二审后再跑：unit `911 passed, 0 failed`；integration `578 passed, 2 failed, 54 skipped`（多的 2 条是二审的新用例）；e2e:chromium `173 passed, 3 failed, 11 skipped`；还是那 5 条。e2e:firefox 没跑（工作站） |
| 新集成测试覆盖第 2 条每一小条，改前败、改后过 | 首版 17 条放到改前的树上：`# tests 17 # pass 0 # fail 17`（15 条 `actual: 238` 即 200 + ENOSYS：导入没实现）；改后 `# pass 17 # fail 0`。审查后加到 21 条：改前的树上 `# tests 21 # pass 0 # fail 21`（18 条 `actual: 238`，1 条 `actual: 60928` 即退出码 238 的等待状态）；审查后 `# pass 21 # fail 0`。二审加到 23 条：新的 2 条在二审修改前的分支上败（终端那条 ^C 的 `actual: 2`，即调用者被 SIGINT 杀了；EINVAL 那条 `Missing expected rejection`），现在 `# tests 23 # pass 23 # fail 0`（单跑与回归里都过）；各条对修改的变异检查见第 7 节 |
| 盒里 Node 起子进程的现有测试不变 | `jsexe.test.ts` 4/4（直接发 `K.spawn` 的探针）、`syscalls.test.ts` 30/30（含两条 K32）、`nodejs-child-process.test.ts` 4 过 1 败、`nodejs-process.test.ts` 5/5；那 1 条改前同样败。审查后重跑（`node --test --test-concurrency=1` 这几份加 `musl`、`gaps`、`limits`、`mount-grants`）：jsexe 4/4、syscalls 30/30、musl 6/6、nodejs-child-process 4 过 1 败（同一条，`1 !== 0`）、nodejs-process 5/5、gaps 4/4、limits 15 过 8 跳过、一组整个跳过（要 BusyBox、Python、Node 运行时）、mount-grants 跳过（要 `demo/apps`） |
| `npm run build && node scripts/pack-dist.mjs` 字节数 | 2,111,463 → 2,115,445（+3,982，上限 2.5 MiB；审查前 2,115,049，二审前 2,115,381），见第 4 节 |
| 起进程的热路径不变慢 | fork+exec、exec、盒里 Node 的 spawn 改前改后各 8 次的中位数都在噪声内、没变慢，见第 4 节 |

失败的 5 条（改前改后一样）：

```
integration: nodejs-child-process.test.ts > inherits blocking stdio pipes across chained child processes   （1 !== 0：根镜像里的 sh/grep 是 toolbox 的，要 BusyBox）
integration: nodejs-misc.test.ts > ...SQLite-backed localStorage...   （ReferenceError: Storage is not defined：node.jsexe 没带原生库）
e2e:chromium: 60-vite.mjs、65-vite-react.mjs   （exec: npm: not found）
e2e:chromium: 77-volumes.mjs   （sh: tar: command not found）
```

第 2 条各小条与测试的对应（`tests/integration/posix-spawn.test.ts`；父程序与探针用 WAT 写、binaryen 汇编，父程序把 musl 的结构
原样摆在自己的内存里调导入，失败时先核对 `wait4(-1, WNOHANG)` 回 `ECHILD` 再以 200 + errno 退出，每条之后核对内核的任务数、进程数与预留都回到原值）：

| 小条 | 用例 |
| --- | --- |
| 描述符继承与 CLOEXEC，open/close/dup2/chdir/fchdir 按次序，dup2 到自己清 CLOEXEC | “inherits the descriptors …”、“opens as musl does …”（open 落在最低号再 dup2）、“changes directory …” |
| 任一步失败回那一步的 errno、不留子进程 | “fails with the errno …”（ENOENT、EBADF、ENOTDIR、动作的错先于程序的错；先前动作建的文件留着） |
| 屏蔽字与忽略的继承、SETSIGMASK、SETSIGDEF；调用者的屏蔽字回来后不变 | “the child keeps the caller's signal mask …” |
| SETPGROUP（0、调用者自己的组、不存在的组与另一会话的组 EPERM、负数 EINVAL）、SETSID、两者同时 EPERM | “POSIX_SPAWN_SETPGROUP and POSIX_SPAWN_SETSID” |
| RESETIDS（root 与非 root；在文件动作之前：重置后打不开 root 的文件） | “POSIX_SPAWN_RESETIDS …” |
| 起的程序（execve、posix_spawn、带 RESETIDS 的）保存的 id 等于有效的 | “a program started (execve, posix_spawn …) has its saved ids …” |
| 找不到、没有执行权限、目录、ENOEXEC、ENOTDIR | “reports a missing program …” |
| posix_spawnp 照 execvpe 查 PATH（EACCES 记着继续、ENOENT/ENOTDIR 继续且都没有时回最后一个、ENOEXEC 停、空项是当前目录、带斜杠不查、空名、超过 NAME_MAX；O_EXCL 的动作只做一次） | “posix_spawnp looks the name up …” |
| 限额：RLIMIT_NPROC、命令组的任务数与内存、RLIMIT_NOFILE（dup2） | “counts against the caller's limits …”；“more file actions than the kernel takes …”（4097 个动作 ENOMEM，一个都没做） |
| 授予按子进程将进的组 | “opens as the child, in the group it joins …” |
| 调用期间屏蔽信号；SIGKILL 结束 FIFO 上的等待且副本表放掉；SIGSTOP 停住调用者、不打断等待 | “holds the caller's signals …” |
| 调用者在动作等存储时被 SIGKILL：后面的动作不做、没有永远的等待 | “a SIGKILL while an action waits for storage …” |
| 副本表在各种结局下都关掉（动作、程序、限额、子进程退出） | “the child's copy of the descriptors goes however the call ends …” |
| 外部存储的 Restart 逐步重跑 | “on storage that must be asked again (Restart) …”（目录句柄挂载 + `injectRestarts`） |
| /dev/tty；动作打开的终端只在 SETSID 时归子进程的会话，失败时放开 | “/dev/tty in a file action …”、“a terminal a file action opens …” |
| nice | “the child keeps the caller's nice value” |

三条关键用例另做了变异检查（临时改坏实现，看用例是否转败，之后恢复）：代行线程改用父进程的资源组 → 授予一条败；去掉调用期间的
信号屏蔽 → FIFO 一条败；文件动作去掉 `step()` → Restart 一条败（`actual: 217` 即 EEXIST）。Restart 一条起初没测到要害（注入只在
`restarting()` 的同步段里生效），变异检查发现后改成让后面的动作碰上真的 Restart（还没读过的子目录）。审查后加的用例各自的
变异检查见第 7 节。

### libc 补丁（第 3 条）

- 云端取不到 wali-musl `243ec00`（不读别的仓库）。从 musl.libc.org 取了上游 1.2.3、1.2.4、1.2.5：原补丁的 `posix_spawn.c` 两段在
  1.2.3/1.2.4 上零偏移地打上（1.2.5 偏 5 行），`fdop.h`、`spawn.h`、`posix_spawnp.c`、`execvp.c` 三个版本相同，所以按 1.2.4 的文件写。
- `git apply --check -v --exclude=src/process/_Fork.c` 在干净的 musl 1.2.4 上：`posix_spawn.c`、`posix_spawnp.c`、`vfork.c` 都过；
  `_Fork.c` 一段与 wali-musl 的不同、在上游核对不了，它与原补丁逐字相同（已经在用）。**没在 wali-musl 243ec00 加其余补丁上核对**：
  `posix_spawn.c` 那一段替换整个文件，要它与 1.2.4 的逐字相同（原补丁的上下文零偏移，说明前 197 行的行数一样）。
  审查后：这个推断不对。243ec00 的 `posix_spawn.c` 用 `__syscall_SYS_dup2(old, new)`、`__syscall_SYS_setsid()`、
  `__syscall_SYS_fcntl(fd, F_GETFD, 0)`，不是上游的 `__syscall(SYS_dup2, …)`，这一段的 `-` 侧对不上、打不上（见第 7 节 A）。
- 打上之后用宿主 clang 18 以 musl 自己的编译参数编 `posix_spawn.c`、`posix_spawnp.c`、`system.c`、`popen.c`：过；`-Wall -Wextra`
  只有 x86 上“未知属性 `__import_module__` 被忽略”两条。`clang --target=wasm32` 编出的目标文件导入表：
  `[ env.__linear_memory, wali.SYS_h5box_spawn ]`。
- `posix_spawn_file_actions_addclosefrom_np` 不加（理由见 1.4）。

### Rust std 补丁（第 4 条）

- 从 static.rust-lang.org 取 Dockerfile 钉的 2026-11-17 nightly（rustc、cargo、host 的 rust-std、rust-src，四个 sha256 都与 Dockerfile 一致），
  照 Dockerfile 装进 scratchpad 的前缀，按序 `patch -p1`：`rust-std-wali-fd.patch`、`rust-std-wali-spawn.patch` 都干净地打上。
- 一个用 `Command`（`output`、`env_clear().env("PATH")`、`current_dir`、`process_group`、`setsid`、`uid`）的小工程：
  `cargo check -Zbuild-std=std,panic_abort --target wasm32-wali-linux-musl --release` 过；改成库再 `cargo build`（只出 rlib、不链接）过。
- std 的目标文件（`libstd-*.rlib` 里的 `.o`）的导入：打补丁的有 `posix_spawn`、`posix_spawnp`、`execvp`，**没有 `fork`**；对照（撤掉本补丁）
  有 `fork`。没链接、没在盒里跑（这里没有 WALI 的 libc.a 与 wasm-ld）。
- 退回的情形回 `Unsupported`、不留编译期开关；因此不能用的 `Command` 用法：`uid()`、`gid()`、`groups()`、`chroot()`、`pre_exec()`、
  `create_pidfd()`（unstable）。原来也退回 fork、现在改走 posix_spawn 的：改了 PATH（含 `env_clear()`）又不带斜杠的程序名、`setsid(true)`。
- 审查后（第 7 节 G）：第 2 段实测设了 `uid()` 等时 `spawn()` 回的是 `ESOCKTNOSUPPORT`（94），不是 `Unsupported`：fork 一路在
  `do_fork()` 之前先建 `SOCK_SEQPACKET` 的 socketpair，盒里没有。改成 `posix_spawn` 不接手就直接回 `do_fork()` 那条错误（同一个常量）。
  build-std 把 std 的 lint 压掉了（`--cap-lints allow`），所以“cargo check 无警告”说明不了什么；改用 cargo 给 std 的 rustc 命令、去掉
  `--cap-lints` 单编 std：未打补丁的原文件、旧补丁、新补丁都只有同样 6 条（在 cargo 外跑才有的 cfg 值与 `panic_unwind`），补丁不加警告。

### `spawn.c`（第 5 条的 C 用例）

在这台 Linux 上用 gcc（glibc 2.39）编、照注释的方式跑，输出存为 `tests/programs/musl/spawn.expected`；用上游 musl 1.2.5（未打补丁，
`musl-gcc -static`）编的同一个程序，新加的各段与它逐行相同，只有原有的 vfork 一行不同（上游 musl 的 vfork 真的共享内存，这个程序
原本就对照 glibc 写）。没有为 WALI 编（第 2 段）。

## 4. 数字

**体积**（`npm run build && node scripts/pack-dist.mjs`；改前是 `origin/main` 的工作树）：

| | 改前 | 审查前 | 二审前 | 现在 | 差（现在 − 改前） |
| --- | ---: | ---: | ---: | ---: | ---: |
| `h5box-dist-0.8.0.tar.gz` | 2,111,463 | 2,115,049 | 2,115,381 | 2,115,445 | +3,982 |
| `kernel.worker.js` | 526,058 | 528,726 | 529,007 | 529,133 | +3,075 |
| `kernel.worker.js`（gzip -9） | 179,105 | 180,211 | 180,337 | 180,384 | +1,279 |
| `process.worker.js` | 101,940 | 102,731 | 102,735 | 102,735 | +795 |
| `process.worker.js`（gzip -9） | 36,737 | 37,091 | 37,083 | 37,083 | +346 |

其余产物字节不变。审查后的 +281 字节（kernel.worker.js）是终端的交接与放开、调用者已死的检查、`ENOTDIR`、exec 的保存 id，
减去 RESETIDS 与 `FDOP_*` 去重省下的；二审的 +126 字节是 SETSID 时不记进程组、挂断只发给真持有终端的首进程、挂断过的终端不交给子进程、posix 请求的四个字段的校验。增量就是这个功能本身（请求校验、文件动作、代行线程、PATH 查找、两个结构的读法）；压缩后的代码看过，没有
可去的重复。没能做到“字节不增”：要不增只能把这段放进按需载入的模块，2.7 KB 不到值得的程度，第一次 spawn 还要多等一次载入。

**起进程**（Node 宿主，`helpers.boot()` 的内核，每次一个新内核、先预热一轮再量一轮；N=200；改前、现在按 ABBA 次序各跑 8 次取中位数；
机器空闲时跑；计时脚本在 scratchpad，没入库）。审查后重跑：

| 负载 | 改前中位数 | 现在中位数 | 每个进程（改前 → 现在） |
| --- | ---: | ---: | --- |
| fork+exec：toolbox `sh -c` 连跑 200 个 `/bin/hello` | 447 ms | 450.5 ms | 2.24 → 2.25 ms |
| exec：宿主起 200 次 `sh -c 'exec /bin/hello'` | 668.5 ms | 689.5 ms | 3.34 → 3.45 ms |
| 盒里 Node：`spawnSync('/bin/hello')` 200 次 | 490.5 ms | 535.5 ms | 2.45 → 2.68 ms |
| 同上，只量这一项，ABBA 各 12 次 | 517.5 ms | 516.5 ms | 2.59 → 2.58 ms |
| posix_spawn：WAT 程序经导入起 200 次 `/bin/hello`（stdout 一个 open 动作到 /dev/null） | — | 311.5 ms | 1.56 ms |

审查前的一次（同样 ABBA 各 8 次）：fork+exec 508.5 → 463，exec 737 → 734，Node 599.5 → 571.5，posix_spawn 335.5（ms）。Node 一项在
审查后的 8 次里高了 9%，于是单独再量 12 次，两边相差 1 ms：是噪声。内核调用这一层另量了（2 万次 ENOENT 的 spawn，Node 那条路，
处理函数到 `spawnChild`，两棵树交错 4 组、各 5 轮）：改前每次 4.366 µs，现在 4.456 µs，多 0.09 µs，不到起一个进程所需时间的万分之一。

单次的离散约 ±15%（N=50 时两种次序各跑 5 次，fork+exec 的中位数一次改后高、一次改前高，都在这个范围里）。改动不在 fork、exec、
Node 那条路上：Node 的请求不带 `posix`，处理函数多一次判断（审查后去掉了多的一层 async，见第 7 节 E3）；各条路共用的
`setImage` 多两次赋值（F）。二审的修改都不在这几条路上（替身、挂断、posix 请求的校验；`spawnChild` 里只多一次 `hungUp` 的判断，且只在 posix 取了终端时），没重量。最后一行不能直接与 fork+exec 比（父进程不同：
那边是 toolbox 的 sh），真正的对比在第 2 段（同一个程序里 fork+exec 与 posix_spawn，父进程写过 1 MB 与 100 MB）。

## 5. 没做成的、没核对的

- libc 补丁的 `posix_spawn.c` 一段打不上 wali-musl `243ec00`（审查查出，见第 3 节与第 7 节 A），照分工留给第 2 段重做；没用 WALI 工具链编。
- `spawn.c` 没为 WALI 编；已入库的 `tests/programs/bin/musl-spawn.wasm` 仍是旧 libc（fork）编的，`musl.test.ts` 的断言也没改（改了就在
  新二进制出来之前败）——两样留给第 2 段一起换（`musl.test.ts` 可照 pidfd 那条改成读 `spawn.expected`）。
- std 补丁没链接、没跑：只在真实目标上做了类型检查与 std 的代码生成。
- e2e:firefox 与要 `demo/apps` 程序包的步骤没跑。
- 调用者被杀时，若某一步正在等的外部存储一直不返回，副本表与 SETSID 取到的终端要等那次 await 结束才放（二审提出，这次不改：
  要放得更早，得让存储的请求可以中途作废）。
- 没改 `AGENTS.md`、`docs/handover.md`（照分工留给主会话）。建议：handover 第 87 行“posix_spawn 走 fork …… spawn（230）只给盒里的
  Node 用”改为现状；AGENTS.md 的系统调用链一条可提一句“WALI 的 `SYS_h5box_spawn` 是 `K.spawn` 的 posix 形式”。

## 6. 第 2 段要注意的

1. libc 补丁的 `posix_spawn.c` 那段替换整个文件，它的 `-` 侧是上游 1.2.4 的，与 243ec00 不吻合（审查查出）：对着 243ec00 的文件重做
   `-` 侧（新文件的内容在补丁的 `+` 行里，不用变），再在工作站的 Docker 里对 243ec00 按序打全部 `wali-musl-*.patch`（Dockerfile 的
   `git apply` 循环）核对。分工：在 `task/posix-spawn-2`（基于 `35eee6e`）上做。
2. 用新 libc 编的程序要新的运行时：旧的 h5box 不认识 `wali.SYS_h5box_spawn`，`posix_spawn` 回 `ENOSYS`。程序包与 dist 要一起换。
3. `spawn.c`：盒里的输出应与 `spawn.expected` 相同（盒里以 `PATH=/bin:/usr/bin` 跑，cwd 由程序自己切到 `/`）；之后换 `musl-spawn.wasm`、
   把 `musl.test.ts` 的那条改成读 `spawn.expected`。
4. rg、fd 带 std 补丁重编后，先看导入表里还有没有 `wali.SYS_fork`（`prepare-wasm` 说 “no fork/setjmp imports” 才算）；还有的话，是别的
   crate 直接调了 `libc::fork`/`posix_spawn` 之外的路，照 toolchain-rust.md 用 `wasm-opt --print-call-graph` 反查。
5. 起子进程的对比（第 3 问）：fork+exec 一侧要 Asyncify，同一个程序两种起法时整个程序仍过 Asyncify（它导入 fork）；只量 posix_spawn
   的话另编一个不 fork 的版本，才看得到“不过 Asyncify”带来的那部分。
6. Python：`os.system` 经 `system()` 走新路；`os.posix_spawn` 直接走；但 Python 自己导入 fork（`os.fork`、`_posixsubprocess`），
   仍过 Asyncify。`subprocess` 在 musl 上不走 posix_spawn（`_use_posix_spawn()` 只认 glibc），行为不变。
7. 审查后的 F（exec 令保存的 id 等于有效的）对 fork+exec 同样生效：BusyBox 的 `su`（`busybox.test.ts`）、`sudo`（`userland.test.ts`）
   的用例要 `demo/apps`，云端跳过了，跑回归时留意它们。std 补丁的 `spawn_in_path` 改成回最后的 `ENOENT`/`ENOTDIR`（第 7 节 E1），重编 rg、fd 时一并带上。

## 7. 审查后的修改

一次独立审查查出下面几条。每条先复现、写成用例（改前败），改后过，再临时把修改改坏看用例转败（变异检查），之后恢复；每条一个
提交，都已推送。验收与数字照第 3、4 节重跑（数字已换成审查后的）。

| 项 | 提交 | 问题与修改 | 用例与核对 |
| --- | --- | --- | --- |
| A | — | libc 补丁 `posix_spawn.c` 一段的 `-` 侧是上游 1.2.4 的，打不上 243ec00（第 3 节的推断不对） | 照分工这里不改补丁：第 2 段在工作站另开 `task/posix-spawn-2`（基于 `35eee6e`）重做；第 3、5、6 节已改正 |
| B | `37a649a` fix、`579cc79` test | 调用者在某个动作等外部存储（不是睡眠）时被 SIGKILL：`removeTask` 只打断当时的等待，替身不知调用者已死，后面的动作照做，FIFO 上的打开谁也打断不了，副本表与 FIFO 的读者一直留着。改：替身每一步（含 Restart 的重跑）先看调用者是否已结束；它的睡眠把调用者已结束算作打断 | “a SIGKILL while an action waits for storage …”：慢的目录句柄挂载上第一个动作等着时 SIGKILL，后面是 `O_CREAT` 与打开 FIFO。改前败（`no open of the FIFO is waiting 1 !== 0`）；去掉每步的检查 → `O_CREAT` 的文件被建、败；两处都去掉 → FIFO 上留着等待、败。只去掉睡眠那半（`interruptCheck`）这条测不出：每步开头的检查兜住了，它防的是同一步里先等存储、再睡下去的情形。`579cc79`：这条在没有导入的树上原先一直等（父进程立刻退出，到不了慢目录），改成同时等父进程退出，先退出即败 |
| C | `98c92ad` fix | 替身照调用者的 pid 构造，sid 等于 pid，总被当成会话首进程：没有 SETSID 时动作打开无主的 pts 就把它绑到调用者的 pid 上，带 SETSID 的子进程自己反而没有终端。改：只在 SETSID 时算首进程；取到的终端在建子进程时交给子进程的会话与前台组；动作失败、找不到程序、预留被拒、调用者已结束时放开（`abandonChild`，与关副本表一起） | “a terminal a file action opens …”：带不带 SETSID × 调用者有无控制终端四种，子进程以 `TIOCGSID`/`TIOCGPGRP` 对 `getsid`/`getpgid` 核对；`O_NOCTTY`；三种失败后终端回未绑定。四处变异各自转败：不交接、总是首进程、动作失败时不放开、只在一条失败路上放开 |
| 竞态 | `007faeb` test | FIFO 一条的 SIGTERM 一支，写者原是盒里 sh 的 `echo > fifo`：子进程不读 FIFO，若先退出，写者吃 SIGPIPE（退出 141，6 次败 1 次）。改：写者由宿主侧 `O_WRONLY\|O_NONBLOCK` 打开、不写，等调用者结束后再关 | 单跑 12/12；整个文件连跑 3 次都过 |
| SIGSTOP | `54bdccd` test | 报告第 1.7 节原说 SIGSTOP 会以 `EINTR` 打断 FIFO 上的等待，实测相反：调用者停住，等待照常，写者来后子进程起来，SIGCONT 后调用回 0，与 Linux 一致 | FIFO 一条改成 SIGTERM、SIGSTOP、SIGKILL 三种；那句已删 |
| E1 | `a3db3da` fix | `posix_spawnp` 找不到时除见过 `EACCES` 外一律回 `ENOENT`；musl 的 `__execvpe` 与 glibc 回最后一次的 `ENOENT` 或 `ENOTDIR`。内核 `findProgram` 与 std 补丁的 `spawn_in_path` 同改 | posix_spawnp 一条补 `PATH` 末项是文件（`ENOTDIR`）与反过来（`ENOENT`）。本机 glibc 2.39 与 musl 1.2.5 编的同一程序都回 `ENOTDIR`。std 补丁在钉住的 nightly 源码上打上，清掉 `target` 后 `cargo check`（build-std）无错（先故意放一个类型错，确认这样会重查 std；“无警告”当时说多了：build-std 压掉 std 的 lint，警告见 G） |
| E2 | `bf06b5f` test | 测试缺口：预留失败时副本表关不关、SETPGROUP 进别的会话的组 | “the child's copy of the descriptors goes however the call ends …”：父进程持一个管道写端，动作失败、找不到程序、任务数上限、内存上限、子进程跑完五种结局后写端都只剩父进程的一个引用（去掉预留失败时的关闭 → 败；去掉动作失败时的关闭 → 败）；SETPGROUP 一条补另一会话的组 `EPERM`（去掉会话检查 → 败）。让父进程等着的标准输入改成有写者持着的管道（原先没写者，读立刻得到文件尾），资源组授予那条同改 |
| E3 | `d37d60e` perf | 盒里 Node 的 spawn 多走了一层 async（`spawnChild` 外壳再 `return` 内层 `startChild`）。改回 `spawnChild` 即原来的函数体，posix 的信号屏蔽放进 `Kernel.posixSpawn`，由处理函数按 `posix` 字段分流 | 2 万次 ENOENT 的 spawn 内核调用（处理函数到 `spawnChild`，Node 那条路），各 20 轮的每次中位数：基线 4.163 µs，修改前的分支 4.753 µs，现在 4.322 µs（最小值 3.976，低于基线的 4.060）；4 组交错跑 |
| E4 | `8df67b4` refactor | RESETIDS 在 spawn.ts 里重写了一份 setgid、setuid 的规则；`FDOP_*` 运行时与内核各一份。改：抽出 `setIds`（`sys/process.ts`）共用；`FDOP_*` 只在 `shared/kcalls.ts` | RESETIDS 一条与跑 setuid 一类调用的 `gaps`、`limits`、`mount-grants` 集成测试照过 |
| F | `0398e58` fix | 既有问题（不是本任务带来的）：execve、spawn、posix_spawn 起的程序都留着调用者保存的 id，调用者 ruid 1000、euid 2000、suid 0 时新程序 `setuid(0)` 成功，Linux 三种都 `EPERM`。改：在各种起程序共用的 `setImage` 里令 suid = euid、sgid = egid | “a program started (execve, posix_spawn with or without RESETIDS) has its saved ids …”：`setres[ug]id(1000, 2000, 0)` 后三种起探针，`setgid(0)`、`setuid(0)` 都被拒（退出 3）；改前三种都是 0。本机 glibc 的同一程序三种都是 3 |
| G | `664f6d9` fix | 第 2 段实测：设了 `uid()`（`gid`、`groups`、`chroot`、`pre_exec` 同）的 `spawn()` 回 `Os { code: 94, "Socket type not supported" }`，不是补丁头说的 `Unsupported`：`spawn()` 在 `posix_spawn` 给 `None` 之后、`do_fork()` 之前先 `Socket::new_pair(AF_UNIX, SOCK_SEQPACKET)`，盒里的内核对 SEQPACKET 回 `ESOCKTNOSUPPORT`（`sys/net.ts`）。改：WALI 上 `posix_spawn` 不接手就直接回 `ERR_WALI_NO_FORK`，与 `do_fork()` 共用这一个常量；其后的 fork 一路在这个目标上走不到，`spawn` 上只对这个目标 `allow(unreachable_code)`；补丁头照实补一句 | 未打补丁的 unix.rs（rust-src 原包里取）上 `git apply --check` 与 `patch --fuzz=0` 干净打上，结果与改的文件逐字相同；build-std 的 `cargo check`、`cargo build`（只出 rlib）过；去掉 `--cap-lints` 单编 std：警告与原文件相同（不加 allow 时多一条 unreachable statement）；std 的目标文件仍不导入 `fork`。没链接、没在盒里跑（这里没有 WALI 的 libc） |
| H（二审） | `2742890` fix | SETSID 时替身的 pid、sid、pgid 都是调用者的 pid：取到的终端前台组记成调用者的 pid，窗口里 ^C 等发给调用者的组（调用者全屏蔽，回来后被默认动作杀掉，同组的进程当场挨信号）；窗口里主端关闭，SIGHUP、SIGCONT 发给会话号即调用者，交接时又把已挂断的终端记成子进程的会话。改：替身在 SETSID 时进程组为 0（取终端时前台组 0，键盘信号与 SIGWINCH 不发给任何组，交接时照旧写子进程的）；pty 挂断只给 `ctty` 正是这个终端的会话首进程发 SIGHUP（在清 `ctty` 之前判断，正常情形与原来相同）；已挂断的终端不交给子进程 | “a terminal taken for a POSIX_SPAWN_SETSID child is no group's until the child is made …”：SETSID 先打开 pts、再打开要等的 FIFO，窗口里 `tty.input([3])` 与关主端。改前调用者分别以 SIGINT（2）、SIGHUP（1）结束；三处各自去掉都败（第三处去掉时子进程拿到挂断的终端，`/dev/tty` 回 EIO）。syscalls 的 ptmx 挂断一条、display 的“关窗口时 shell 收到 SIGHUP”照过 |
| I（二审） | `3a34fe2` fix | posix 形式的请求没强制 `fds`、`cwd`、`uid`、`gid` 取运行时写死的值，JS 可执行文件能发别的，而 RLIMIT_NOFILE 的 EBADF 一路不放副本表。改：带了就 `EINVAL` | “a request with posix and any of Node's own fields … is EINVAL”：四种各回 EINVAL、内核不占着什么；改前第一种就起了子进程 |
| 改名（二审） | `b51e13f` test | 存储那条里局部的 `reading` 遮住外层的 `reading()` 辅助函数 | 改名为 `storageWaits` |
| D | `bb2887e` docs（标题与正文之间少一个空行，同 `1f2f99f`，不能强推就留着）、`2faaad2`、`bf23970` docs（重跑的数字与验收） | 第 1.3、1.6、1.7 节改正：删掉 SIGSTOP 那句；“身份只会降”加上 exec 的保存 id；补坏指针、调用者中途被杀不产生子进程、终端的窗口；architecture.md 的 posix_spawn、execve 两条同改 | — |
