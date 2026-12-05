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

---

## 第 2 段（工作站）

分支 `task/posix-spawn-2`（基于 `origin/task/posix-spawn` `35eee6ee`），在工作站目录 `~/h5box-toolchain/w65-posix-spawn/` 完成。未改动第 1 段的内核与运行时代码，未出新的工具链镜像标签、未覆盖已有镜像、未改程序包、未动 `w10/`；所有多核编译与计时均经 `w11-regress/with-lock.mjs` 排队并限定 `0-15` 核。

### 1. libc 补丁核对、临时 sysroot 与 C 验证

#### 1.1 在 `wali-musl` `243ec00` 上按 Dockerfile 次序核对全部 `wali-musl-*.patch`

取工作站缓存的 `wali-musl-243ec00.tar.gz`（sha256 `60f0823d2634d9a26b6c62f4a24a4349efa9ece8718d57c75b89ffa5ccb672aa`），并与从 `https://github.com/arjunr2/wali-musl` 检出的 `243ec00c3ffb910375db487d7eb24ea76d1e2c9f` 做 `diff -rq --exclude=.git` 确认内容逐文件一致。按 `tools/toolchain/Dockerfile` 的 `for p in /tmp/patches/wali-musl-*.patch` 次序逐份执行 `git apply --check`：

- 首次检查（第 1 段原补丁）：15 份补丁中 14 份直接通过，仅 `wali-musl-posix-spawn-fork.patch` 在 `src/process/posix_spawn.c` 失败（`_Fork.c`、`posix_spawnp.c`、`vfork.c` 均通过）：
  ```text
  FAIL: wali-musl-posix-spawn-fork.patch
  error: patch failed: src/process/posix_spawn.c:1
  error: src/process/posix_spawn.c: patch does not apply
  ```
- 原因：`wali-musl` `243ec00` 的 `src/process/posix_spawn.c` 把上游 musl 1.2.4 的 14 处 `__syscall(SYS_*, ...)` 改写成了直接调用 `__syscall_SYS_*(...)`（`dup2`/`dup3`/`setsid`/`setpgid`/`setgid`/`getgid`/`setuid`/`getuid`/`dup`/`close`/`fcntl`/`chdir`/`fchdir`/`write`，共 14 处）。
- 修正：对着 `243ec00` 的 `src/process/posix_spawn.c` 重做该段的 `-` 行（`+` 行与其余三个文件不变）。在干净的 `243ec00` 上重跑整套 15 份补丁：
  ```text
  APPLIED: wali-musl-cmsg-align.patch
  APPLIED: wali-musl-cxx-pthread-t.patch
  APPLIED: wali-musl-detached-thread-exit.patch
  APPLIED: wali-musl-dlopen.patch
  APPLIED: wali-musl-exit-on-return.patch
  APPLIED: wali-musl-fcntl-int-arg.patch
  APPLIED: wali-musl-ldbl128.patch
  APPLIED: wali-musl-pidfd-preadv2.patch
  APPLIED: wali-musl-posix-spawn-fork.patch
  APPLIED: wali-musl-process-shared.patch
  APPLIED: wali-musl-progname.patch
  APPLIED: wali-musl-ssize-max.patch
  APPLIED: wali-musl-syscall-var.patch
  APPLIED: wali-musl-timer-create-enosys.patch
  APPLIED: wali-musl-whole-archive.patch
  ALL 15 wali-musl-*.patch APPLIED CLEANLY
  ```

#### 1.2 临时 sysroot 与符号核对

在 `h5box-toolchain:sc2` 容器里按 Dockerfile 的 `config.mak`（`CFLAGS += -fvisibility=default`、`CPPFLAGS = -D__wali_printscan_enable_long_double`）编译补丁后的 wali-musl，以 `sc2` 的 `/opt/wali/sysroot` 为底覆盖 `lib/` 产物，核对 `include/` 除 UAPI 覆盖的 `linux/futex.h` 外逐文件一致。`libc.a` 体积 `1,613,274 → 1,610,906` 字节；`llvm-nm libc.a` 中引用 `SYS_fork` 与 `h5box_spawn` 的全部目标文件：

```text
_Fork.o:          U __syscall_SYS_fork
posix_spawn.o:    U __h5box_spawn
vfork.o:          U __syscall_SYS_fork
```

对照：`h5box-toolchain:sc2` 里 `posix_spawn.o` 原引用 `__syscall_SYS_fork`；`h5box-toolchain:w10` 里还有 `syscall.o`、`__syscall_cp.o`、`pthread_cancel.o` 引用 `__syscall_SYS_fork`。

#### 1.3 `spawn.c`、`system()` / `popen()` 验证与测试更新

用临时 sysroot（`WALI_SYSROOT`）在 `h5box-toolchain:sc2` 编译：

- **`tests/programs/musl/spawn.c`** → `prepare-wasm -O` → 替换 `tests/programs/bin/musl-spawn.wasm`（同时留存 `w65-posix-spawn/out/musl-spawn.wasm`）：
  - 导入：`[wali.SYS_fork, wali.SYS_h5box_spawn, wali.SYS_wait4]`（程序本身测试 `fork()`/`vfork()`，仍过 Asyncify：`55,888 -> 59,280` 字节）。
  - 盒里以 `PATH=/bin:/usr/bin` 运行，输出与 `tests/programs/musl/spawn.expected`（33 行）逐字节一致，内核零告警。
  - `tests/integration/musl.test.ts` 的 spawn 用例改为读取 `spawn.expected`（照 `pidfd` 一条写法）；`npm run typecheck` 通过，`node --test tests/integration/musl.test.ts tests/integration/posix-spawn.test.ts` 全部通过（`23 passed, 0 failed`）。
- **最小 C 程序覆盖 `system()`、`popen()` 读与写**（覆盖 `system(NULL)`、`system("exit 0"/"exit 7"/"echo sys-hello")`、`popen("r")` 多行读与退出码 4、`popen("w")` 写数据经 `tr a-z A-Z` 落文件并回读校验、以及 `popen("w")` 退出码 9；不直接调 `fork()`/`vfork()`）：
  - 导入表：`[wali.SYS_h5box_spawn, wali.SYS_wait4]`，**无 `wali.SYS_fork`**。
  - `node tools/prepare-wasm.mjs ... --no-signal-poll`：`no fork/setjmp imports (46935 -> 46935 bytes, 1 ms)`；`-O` 仅加信号检查（`46935 -> 43309 bytes, 54 ms`）。
  - 盒里（`bootRootfs()`）与宿主原生 Linux（`gcc -O2`，glibc）运行输出逐字节一致（14 行）。

---

### 2. `rg`、`fd` 带 `rust-std-wali-spawn.patch` 重编与实测

#### 2.1 构建与导入表核对

在 `h5box-toolchain-rust:sc1`（钉住 nightly 2026-11-17：`rustc 1.102.0-nightly (5df8c02af 2026-11-16)`）里确认 `rust-std-wali-spawn.patch` 对 `/opt/rust/lib/rustlib/src/rust/library/std/src/sys/process/unix/unix.rs` 干净打上；运行 `build-ripgrep.sh`（ripgrep 15.2.0 + PCRE2 10.49）与 `build-fd.sh`（fd 10.5.2）时以只读挂载替换容器内 `/opt/wali/sysroot`（`self-contained/libc.a` 与 `crt1-command.o` 为指向它的符号链接）和打过补丁的 `unix.rs`，未建新镜像。同时在未改 `h5box-toolchain-rust:sc1` 上编同版本作改前对照，并与 `w10/apps-sc2b.tgz` 现发产物（及 `w10-userland/repo/rust-run1` 的原链接产物）一起在同机测 `prepare-wasm -O`。

导入表与 `prepare-wasm` 结果：

```text
--- after rg ---
imports(156): interesting=[wali.SYS_execve, wali.SYS_wait4, wali.SYS_epoll_pwait, wali.SYS_h5box_spawn, wali.SYS_waitid, wali.__wasm_thread_spawn]
rg.wasm (--no-signal-poll): no fork/setjmp imports (4372336 -> 4372336 bytes, 4 ms)
rg.wasm (-O):               signal poll at 6784 loops (4372336 -> 3914814 bytes, 1163 ms)

--- after fd ---
imports(158): interesting=[wali.SYS_execve, wali.SYS_wait4, wali.SYS_epoll_pwait, wali.SYS_h5box_spawn, wali.SYS_waitid, wali.__wasm_thread_spawn, wali.SYS_h5box_sem_wait]
fd.wasm (--no-signal-poll): no fork/setjmp imports (3286446 -> 3286446 bytes, 5 ms)
fd.wasm (-O):               signal poll at 4629 loops (3286446 -> 2889337 bytes, 830 ms)
```

两个程序导入表均**不再有 `wali.SYS_fork`**（`prepare-wasm` 报 `no fork/setjmp imports`，不再过 Asyncify）。

#### 2.2 体积与预处理耗时（字节，gzip 用 `gzip -n -9`，同机 `prepare-wasm -O`）

| 程序 | 版本 | 链接产物 | 预处理后（`-O`） | `gzip -n -9` | `prepare-wasm -O` 耗时 |
| --- | --- | ---: | ---: | ---: | ---: |
| `rg` | 改前（现发 `w10`） | 4,383,200 | 5,492,242 | 1,712,853 | 90,470 ms（90.5 s） |
| `rg` | 改前（`sc1` 未打补丁） | 4,387,811 | 5,485,070 | 1,712,150 | 90,893 ms（90.9 s） |
| `rg` | **改后（`posix_spawn` + std 补丁）** | **4,372,336** | **3,914,814** | **1,254,658** | **1,163 ms（1.16 s）** |
| `rg` | 改后相对现发 `w10` 变化 | -10,864 (-0.2%) | **-1,577,428 (-28.7%)** | **-458,195 (-26.7%)** | **77.8× 提速** |
| `fd` | 改前（现发 `w10`） | 3,295,464 | 4,137,395 | 1,312,701 | 49,993 ms（50.0 s） |
| `fd` | 改前（`sc1` 未打补丁） | 3,300,075 | 4,132,015 | 1,312,816 | 48,420 ms（48.4 s） |
| `fd` | **改后（`posix_spawn` + std 补丁）** | **3,286,446** | **2,889,337** | **972,832** | **830 ms（0.83 s）** |
| `fd` | 改后相对现发 `w10` 变化 | -9,018 (-0.3%) | **-1,248,058 (-30.2%)** | **-339,869 (-25.9%)** | **60.2× 提速** |

注：对 `w10` 原链接产物在本机重跑 `prepare-wasm -O` 所得字节数与 `apps-sc2b.tgz` 里的现发文件逐字节相同（`5,492,242` / `4,137,395`）。改后预处理产物小于链接产物，因 Binaryen 去掉了 `name` 段而仅加信号检查、不加 Asyncify 桩。

#### 2.3 功能验证与发现的第 1 段 `rust-std-wali-spawn.patch` 问题

- 新 `rg.wasm`、`fd.wasm` 装入 `bootRootfs()` 跑完 `tests/integration/rust-cases.ts` 全部 14/14 用例，并另测 `rg --pre`（调用外部预处理脚本）、`rg -z`（调用 `gzip`）、`fd -x /bin/sh`，全部通过，内核零告警。
- **发现第 1 段 `rust-std-wali-spawn.patch` 的语义缺陷（按分工不在此处改行为，交回主会话处理）**：
  另编一个不带依赖的 Rust 小程序实测 `rust-std-wali-spawn.patch` 的每一条分支（不导 `SYS_fork`，`prepare-wasm --no-signal-poll` 报 `no fork/setjmp imports`）：
  ```text
  1. normal posix_spawnp: ok
  2. env_clear + PATH (spawn_in_path) + current_dir: ok
  3. process_group(0): ok
  4. setsid(true): ok
  5. missing in spawn_in_path -> NotFound: ok
  6. uid(): kind=Uncategorized err=Os { code: 94, kind: Uncategorized, message: "Socket type not supported" }
  7. pre_exec(): kind=Uncategorized err=Os { code: 94, kind: Uncategorized, message: "Socket type not supported" }
  ```
  - **根因**：`library/std/src/sys/process/unix/unix.rs:112-113` 在 `self.posix_spawn()` 返回 `Ok(None)` 之后、调用 `self.do_fork()`（第 129 行）之前，对 `#[cfg(target_os = "linux")]` 先执行 `sys::net::Socket::new_pair(libc::AF_UNIX, libc::SOCK_SEQPACKET)?`。h5box 内核不支持 `SOCK_SEQPACKET`，直接返回 `ESOCKTNOSUPPORT`（errno 94，`ErrorKind::Uncategorized`），根本走不到补丁改写的 `do_fork()`，因此 `uid()`/`gid()`/`groups()`/`chroot()`/`pre_exec()`/`create_pidfd()` 目前实际返回 `ESOCKTNOSUPPORT` 而非报告与文档声称的 `ErrorKind::Unsupported`。
  - **建议改法**（供主会话在切镜像前并入 `rust-std-wali-spawn.patch`）：在 `if let Some(ret) = self.posix_spawn(&theirs, envp.as_ref())? { return Ok((ret, ours)); }` 之后、第 112 行之前直接对 `#[cfg(all(target_family = "wasm", target_os = "linux"))]` 返回 `Err(io::const_error!(ErrorKind::Unsupported, ...))`。既让错误类型与文档一致，也能让后续不可达的 `SOCK_SEQPACKET`/`do_exec`/`pidfd` 路径在优化时消除。

#### 2.4 盒里墙上时间：`rg` 搜树与 `fd -x` 起子进程

测试树：`/tmp/bench-rg` 含 30 目录、3,000 文件（每文件 60 行约 2.2 KB，总计 ~6.6 MB，每第 7 个文件含 `needle <idx>`，共 429 个匹配文件）；`/tmp/bench-fd` 含 200 文件。直接执行程序（不经外层 shell），`demo/rootfs.h5img` 里的 `/bin/true` 指向 `/usr/bin/true`（2.35 MB GNU `coreutils`）。每轮开始前检查 `/proc/loadavg` 1 分钟负载 `< 4.0`（否则等待），改前改后在每轮内交替执行（偶轮正序、奇轮反序），各 5 轮取中位数。

**Node 宿主（Node v22.23.5，`bootRootfs()`，`taskset -c 0-15`）：**

| 负载 | 改前 `w10` 中位数 | 改前 `sc1` 中位数 | **改后中位数** | 改后 vs `sc1` | 各轮 1-min load |
| --- | ---: | ---: | ---: | ---: | --- |
| `rg -j1 -c needle`（字面量，预热 3×） | 49.4 ms | 52.5 ms | **49.8 ms** | -5.1%（与 `w10` 持平） | 2.94, 2.94, 2.94, 2.94, 2.94 |
| `rg -j1 -c "quick.*fox.*lazy.*9$"`（默认正则，预热 3×） | 139.9 ms | 139.8 ms | **127.6 ms** | **-8.7%** | 3.77, 3.77, 3.77, 3.77, 3.77 |
| `rg -j1 -P -c "(?<=needle )\d+"`（PCRE2 环视，预热 3×） | 848.5 ms | 852.9 ms | **641.2 ms** | **-24.8%（1.33×）** | 3.42, 3.42, 3.23, 3.23, 3.13 |
| `rg -c needle`（默认多线程，预热 1×） | 122.6 ms | 150.2 ms | **123.8 ms** | -17.6%（与 `w10` 持平） | 2.39, 2.39, 2.39, 3.32, 3.32 |
| `fd -j1 -x /bin/true`（200 文件，`coreutils`） | 2,223.4 ms | 2,198.6 ms | **1,377.5 ms** | **-37.3%（1.60×）** | 3.32, 3.37, 3.34, 3.23, 3.21 |
| `fd -x /bin/true`（默认多线程，200 文件，`coreutils`） | 4,660.2 ms | 5,187.0 ms | **3,609.2 ms** | **-30.4%（1.44×）** | 3.72, 3.93, 3.87, 3.79, 3.84 |

**Chromium 153（HeadlessChrome 153.0.8010.12，`h5box-playwright:1.63-all`，`demo/rootfs.h5img`）：**

| 负载 | 改前 `sc1` 中位数 | **改后中位数** | 改后 vs `sc1` | 各轮 1-min load |
| --- | ---: | ---: | ---: | --- |
| `rg -j1 -c needle`（字面量，预热 3×） | 39.1 ms | **38.0 ms** | -2.8% | 2.51, 2.51, 2.51, 2.51, 2.51 |
| `rg -j1 -P -c "(?<=needle )\d+"`（PCRE2 环视，预热 3×） | 838.1 ms | **583.3 ms** | **-30.4%（1.44×）** | 2.51, 2.55, 2.55, 2.55, 2.55 |
| `fd -j1 -x /bin/true`（200 文件，`coreutils`） | 880.6 ms | **506.2 ms** | **-42.5%（1.74×）** | 2.51, 2.51, 2.51, 2.47, 2.47 |

说明：`rg` 字面量搜索（`needle`）热路径在 `memchr` 叶函数内，Asyncify 不插桩叶函数且总耗时（38–50 ms）主要由 3,000 次打开/统计系统调用主导，因此改前改后基本持平；一旦走非叶调用链的正则与 PCRE2 引擎，去掉 Asyncify 立即提速 **8.7%–30.4%**。`fd -x` 每起一个子进程不再拷贝 `fd` 自身堆内存，在 Node 与 Chromium 下均提速 **37%–42.5%**。

---

### 3. 起子进程微基准（`fork+exec` vs `posix_spawn`，写脏 1 MB / 100 MB × 200 次 `/bin/true`）

同一份 C 程序（`spawn_bench.c`）编出两个二进制：
- `spawn_bench_both`（含 `fork` 与 `posix_spawn` 两种分支，过 Asyncify：`44,190 -> 47,802` 字节）
- `spawn_bench_spawnonly`（`-DSPAWN_ONLY`，仅 `posix_spawn`，不导 `wali.SYS_fork`，`prepare-wasm --no-signal-poll` 报 `no fork/setjmp imports`，不过 Asyncify：`41,125 -> 38,973` 字节）

程序先 `malloc(M MiB)` + `memset` + 逐 4 KB 页 `volatile` 写入写脏内存，再用 `CLOCK_MONOTONIC` 仅计 200 次起子进程 + `waitpid` 的耗时（不含写脏阶段，但另记 `dirty_ms` 与宿主总墙上时间）。因为 `demo/rootfs.h5img` 里的 `/bin/true` 链接到 2.35 MB 的 GNU `coreutils`（单次启动本身需 ~2–9 ms，会遮蔽 1 MB 写脏时的 fork 差值），在 Node 与 Chromium 上均分别测了 **`coreutils` `/bin/true`** 与 **轻量 `toolbox` `/bin/true`（56 KB）** 两组，每组交替 5 轮取中位数：

**Node 宿主（200 次 `/bin/true`，中位数 `spawn_ms` 及每次均值）：**

| `/bin/true` 与写脏量 | `fork+exec`（含 Asyncify） | `posix_spawn`（含 Asyncify） | `posix_spawn`（无 Asyncify） | 提速（vs fork） | 去 Asyncify 差 | 各轮 1-min load |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| `coreutils`，1 MB | 1,918.3 ms (9.59) | 1,843.0 ms (9.22) | 1,854.8 ms (9.27) | -3.9% / -3.3% | 噪声内 (+0.6%) | 3.88, 3.73, 3.96, 3.71, 3.91 |
| `coreutils`，100 MB | 8,347.2 ms (41.74) | 2,046.2 ms (10.23) | 2,040.3 ms (10.20) | **4.08× / 4.09×** | -0.3% | 3.75, 3.70, 3.73, 3.91, 3.69 |
| `toolbox`，1 MB | 357.0 ms (1.79) | 256.3 ms (1.28) | 241.1 ms (1.21) | **1.39× / 1.48×** | **-5.9%** (-15.2 ms) | 3.13, 3.13, 3.13, 2.96, 2.96 |
| `toolbox`，100 MB | 7,204.2 ms (36.02) | 255.6 ms (1.28) | 203.3 ms (1.02) | **28.2× / 35.4×** | **-20.5%** (-52.3 ms) | 2.96, 2.88, 2.59, 2.85, 2.71 |

**Chromium 153（200 次 `/bin/true`，中位数 `spawn_ms` 及每次均值）：**

| `/bin/true` 与写脏量 | `fork+exec`（含 Asyncify） | `posix_spawn`（含 Asyncify） | `posix_spawn`（无 Asyncify） | 提速（vs fork） | 去 Asyncify 差 | 各轮 1-min load |
| --- | ---: | ---: | ---: | --- | ---: | --- |
| `coreutils`，1 MB | 842.4 ms (4.21) | 492.0 ms (2.46) | 495.5 ms (2.48) | **1.71× / 1.70×** | 噪声内 (+0.7%) | 2.47, 2.67, 2.67, 2.67, 2.54 |
| `coreutils`，100 MB | 4,492.0 ms (22.46) | 314.6 ms (1.57) | 283.4 ms (1.42) | **14.3× / 15.9×** | **-9.9%** (-31.2 ms) | 2.54, 2.41, 2.30, 2.19, 2.10 |
| `toolbox`，1 MB | 348.1 ms (1.74) | 240.1 ms (1.20) | 238.3 ms (1.19) | **1.45× / 1.46×** | -0.7% | 2.01, 2.01, 1.93, 1.93, 1.93 |
| `toolbox`，100 MB | 4,547.6 ms (22.74) | 125.3 ms (0.63) | 122.5 ms (0.61) | **36.3× / 37.1×** | -2.2% | 1.93, 1.85, 1.79, 1.64, 1.59 |

注：
- 写脏 100 MB 时，`fork+exec` 每次要拷贝父进程约 101 MB 线性内存（200 次即 20 GB），且在 Node 下第 3 轮触发过长 GC/内存回收停顿（47.7 s / 22.9 s）；`posix_spawn` 完全不拷贝父内存，单次稳定在 **0.61–1.28 ms**（`toolbox`）或 **1.42–10.2 ms**（`coreutils`），且耗时与父进程写脏量无关。
- Chromium 里 100 MB 组排在 1 MB 组之后跑，V8 已完成后台编译且内核 Worker 保持热态，因此 100 MB 组的 `posix_spawn` 反而更快（`toolbox` 达 **0.61 ms/进程**）。
- 关于“不过 Asyncify 的那部分差别”：在只做简单循环调用 `posix_spawn`+`waitpid` 的小程序上，父进程自身 Wasm 代码极短，去掉 Asyncify 在 `spawn_ms` 上约再省 **1%–10%**（Node `toolbox` 100 MB 为 20.5%，但受轮次抖动影响）；Asyncify 真正的运行时大头体现在大程序非叶计算（如上节 `rg -P` 省 **25%–30%**）、下载与编译体积（省 **26%–39%**）以及预处理耗时（省 **60×–78×**）。

---

### 4. 程序包盘点与“值不值得出新镜像、重链哪些程序”评估

盘点 `w10/apps-sc2b.tgz` 全部 **73** 个 `.wasm` 程序：
- **34 个**本就不含任何 `ASYNCIFY_IMPORTS`（未过 Asyncify）；
- **1 个**（`lua.wasm`）只导 `wali.setjmp`（不导 `SYS_fork`）；
- **38 个**导入 `wali.SYS_fork`。对照工作站上各程序的未预处理 `.wasm` 符号表与精确调用图（33 个）及源码（`sqlite3`、`git`/`git-remote-http`、`tlsproxy`、`imgui-wgpu-demo`、`vim`），38 个程序逐一归类如下：

#### 4.1 A 类：仅因 `posix_spawn`/`system`/`popen`/Rust `Command` 导入 `SYS_fork`（无直接 `fork`/`vfork`，无 `setjmp`）——重链即彻底去 Asyncify（共 9 个）

下表体积均为字节，gzip 为 `gzip -n -9`；标注“实测”的 6 个已用临时 sysroot（Rust 另带 std 补丁）实际重编并经 `prepare-wasm --no-signal-poll` 确认 `no fork/setjmp imports`、在盒里冒烟运行通过（`sqlite3 .shell`、`make` 执行 recipe、`sed 'e'`、`patch` 均通过）：

| 程序 | 进默认 rootfs | 唯一 `SYS_fork` 来源 | 现发体积（gzip） | 改后体积（gzip） | 实测/预估节省 | 备注 |
| --- | :---: | --- | ---: | ---: | ---: | --- |
| `rg.wasm` | 是 | Rust `Command`（`--pre`/`-z`） | 5,492,242 (1,712,853) | **3,914,814 (1,254,658)** | **-1,577,428 (-28.7%) / gz -458,195 (-26.7%)** | **实测**；预处理 90.5 → 1.16 s |
| `sqlite3.wasm` | 是 | `shell.c` 的 `system()`、`popen()` | 3,555,670 (1,207,956) | **2,167,629 (818,139)** | **-1,388,041 (-39.0%) / gz -389,817 (-32.3%)** | **实测**；预处理 0.77 s |
| `fd.wasm` | 是 | Rust `Command`（`-x`/`-X`） | 4,137,395 (1,312,701) | **2,889,337 (972,832)** | **-1,248,058 (-30.2%) / gz -339,869 (-25.9%)** | **实测**；预处理 50.0 → 0.83 s |
| `wl-paste.wasm` | 否（点名） | Rust `Command`（`--watch`） | 1,679,383 (559,469) | 预估 ~1.18 MB (~410 KB) | 预估 ~-500 KB / gz ~-150 KB | 勘误：`toolchain-rust.md` 称两命令都直接 fork，实核仅 `wl-copy` 调 `libc::fork`，`wl-paste` 只用 `Command::new` |
| `make.wasm` | 是 | `child_execute_job` 仅调 `posix_spawn` | 435,395 (153,973) | **286,862 (113,272)** | **-148,533 (-34.1%) / gz -40,701 (-26.4%)** | **实测**；每条 recipe 起进程不再 fork；预处理 0.14 s |
| `zip.wasm` | 是 | `check_zipfile` 仅调 `popen()`/`system()` | 351,833 (126,627) | 预估 ~260 KB (~98 KB) | 预估 ~-90 KB / gz ~-28 KB | 未重编，调用图确认 |
| `sed.wasm` | 是 | `process_files`（`e` 命令）仅调 `popen()` | 346,347 (116,905) | **294,761 (92,448)** | **-51,586 (-14.9%) / gz -24,457 (-20.9%)** | **实测**；预处理 0.13 s |
| `patch.wasm` | 是 | `systemic`/`version_get` 仅调 `system()`（另含旧 `w10` `syscall`） | 286,304 (105,657) | **209,888 (84,143)** | **-76,416 (-26.7%) / gz -21,514 (-20.4%)** | **实测**；预处理 0.11 s |
| `tput.wasm` | 是 | `send_init_strings` 仅调 `system()` | 144,638 (56,484) | 预估 ~105 KB (~43 KB) | 预估 ~-40 KB / gz ~-13 KB | 未重编，调用图确认 |
| **已实测 6 个小计** | — | — | **14,253,353 (4,610,045)** | **9,763,291 (3,335,492)** | **-4,490,062 (-31.5%) / gz -1,274,553 (-27.6%)** | — |
| **A 类 9 个合计** | 8 默认 + 1 点名 | — | **16,429,207 (5,452,625)** | 预估 ~11.3 MB (~3.99 MB) | **约 -5.1 MB / gz -1.47 MB** | — |

#### 4.2 其余 29 个导入 `SYS_fork` 的程序（重链不能去 Asyncify，原因分列）

| 类别 | 个数 | 程序列表（及现发合计体积 / gzip） | 原因 |
| --- | ---: | --- | --- |
| **B 类：仅 `popen`/`system` 导 fork，但另有 `sigsetjmp`** | 1 | `less`（557 KB / 190 KB） | 仅 `popen`/`system` 引 `SYS_fork`，但另导 `wali.sigsetjmp`，仍必须过 Asyncify；重链仅免去 `popen`/`system` 的 fork |
| **C 类：仅旧 `w10` 的 `syscall()` 导 fork** | 2 | `xz`（378 KB / 143 KB）、`pgrep`（254 KB / 90 KB） | 根本不用 `posix_spawn`/`fork`；在现有 `sc1`/`sc2` 上已不导 `SYS_fork`，出新镜像顺手重编可再省 ~180 KB（gz ~60 KB） |
| **D 类：`posix_spawnp` + `vfork` 回退** | 2 | `sdl3-demo`（1.96 MB / 582 KB）、`sdl3-gl-demo`（2.26 MB / 657 KB） | `SDL_SYS_CreateProcessWithProperties` 同时调 `posix_spawnp` 与 `vfork`（加旧 `syscall`）；不给 SDL3 打去 `vfork` 补丁仍过 Asyncify |
| **E 类：直接调用 `fork()` / `vfork()`** | 24 | `python3`（20.73 MB）、`git`（6.85 MB）、`vim`（6.17 MB，+setjmp）、`git-remote-http`（4.95 MB）、`imgui-wgpu-demo`（3.63 MB）、`imgui-demo`（3.59 MB）、`foot`（3.39 MB）、`coreutils`（2.35 MB，+setjmp）、`bash`（2.31 MB，+sigsetjmp）、`busybox`（2.22 MB，+setjmp/sigsetjmp）、`wl-copy`（1.60 MB）、`ssh`（1.37 MB）、`gawk`（1.32 MB，+setjmp）、`rsync`（1.08 MB）、`tar`（975 KB）、`tlsproxy`（841 KB）、`ssh-keygen`（715 KB）、`find`（564 KB）、`file`（398 KB）、`diff`（335 KB，+setjmp）、`scp`（295 KB）、`xargs`（144 KB）、`sdiff`（110 KB）、`diff3`（103 KB） | 代码直接调 `fork()`（或 `vfork()`），不能靠本改动去 Asyncify。其中 `python3`、`bash`、`busybox`、`coreutils`、`file`、`gawk`、`rsync`、`ssh` 也有 `posix_spawn`/`system`/`popen` 调用，下次随例行升级重编时会顺带免 fork |

#### 4.3 结论：值不值得出新镜像、重链哪些程序

- **值得出新工具链镜像（C 镜像与 Rust 镜像各出一版，前提是主会话先合入第 1 段内核/运行时并修复上文 2.3 节 `rust-std-wali-spawn.patch` 的 `unix.rs:113` 一处）**：
  1. **体积收益立竿见影**：仅重链 A 类 9 个程序（其中 8 个在默认 `demo/rootfs.h5img` 内），就省约 **5.1 MB 未压缩 / 1.47 MB gzip**（已实测的 6 个即省 **4.28 MiB / 1.22 MiB gzip**），其中前三大件 **`rg`、`sqlite3`、`fd`** 占总节省量的 **85%**（实省 4.21 MB / 1.19 MB gzip）。
  2. **运行时性能收益显著**：`fd -x` 提速 **37%–42.5%**，`rg -P` 提速 **25%–30%**，父进程写脏 100 MB 时 `posix_spawn` 比 `fork+exec` 快 **14×–37×**；`make` 的每条 recipe 不再 fork 拷贝堆，`sqlite3` 的 SQL 引擎彻底摆脱 Asyncify 开销。
  3. **构建体验与长期价值**：`rg`/`fd` 预处理从 90 s / 50 s 降至 **1.16 s / 0.83 s**（60×–78×）；以后移植任何使用 `std::process::Command` 的 Rust 应用，不再需要像 WordCraft/GridCraft 那样手工打补丁删掉所有起子进程代码来躲避 Asyncify。
- **建议重链清单**：
  - **必重链（A 类核心，9 个）**：`rg`、`sqlite3`、`fd`、`wl-paste`、`make`、`zip`、`sed`、`patch`、`tput`；
  - **顺手重链（C 类 `w10` 遗留，2 个）**：`xz`、`pgrep`（本已在 `sc1` 去 fork，顺带收口）；
  - **不必为此重链**：E 类 24 个直接 `fork` 程序、B 类 `less`（含 `sigsetjmp`）、D 类 SDL3 演示（除非另给 SDL3 去掉 `vfork` 回退）。
- **发版注意**：新镜像编出的程序依赖 `wali.SYS_h5box_spawn`，程序包必须与包含第 1 段内核/运行时的 `dist` 同版发布。

---

### 5. 工作站交付产物与校验和

留在 `~/h5box-toolchain/w65-posix-spawn/out/`（附 `SHA256SUMS` 与计时/验证日志，中间产物已清理）：

| 文件 | 大小（字节） | sha256 |
| --- | ---: | --- |
| `out/musl-spawn.wasm`（同分支 `tests/programs/bin/musl-spawn.wasm`） | 59,280 | `d2d479fe33a09fdfdce8da0920c9c7a1a1707321943bdd5f47cc598ea66dd4f2` |
| `out/rg.wasm`（预处理后，无 `SYS_fork`） | 3,914,814 | `5de071b1c2cb36167a3dc8b6b098db60cf4b0baeda803ae1b6a47c3b2f968769` |
| `out/fd.wasm`（预处理后，无 `SYS_fork`） | 2,889,337 | `80d2cbfc456432d71c5c581b220862114f3763fc7ae86ffd163e53908d21574c` |

日志：`out/bench-node.log`、`out/bench-node-2.log`、`out/bench-chromium.log`、`out/q4-and-std-verify.log`、`out/rg.crates.txt`、`out/fd.crates.txt`、`out/SHA256SUMS`。

---

## 第 3 段（工作站）

分支 `task/posix-spawn-3`（基于 `09dedad8`），在工作站目录 `~/h5box-toolchain/w66-posix-spawn-3/` 完成。未改动 `src/` 与两份补丁，未覆盖或删除已有镜像及 `w10/` 里已有程序包，未改回归与预览站默认包；所有多核构建、重编与回归均经 `w11-regress/with-lock.mjs` 排队并限定 `0-15` 核（开工及每次大构建前检查磁盘余量均在 44–48 GB，高于 15 GB 下限）。

### 1. 工具链镜像：`h5box-toolchain:sc3` 与 `h5box-toolchain-rust:sc3`

| 镜像标签 | 镜像 ID（sha256） | 大小（字节） | 构建耗时 | 关键核对 |
| --- | --- | ---: | ---: | --- |
| `h5box-toolchain:sc3` | `81c2b765023d0c586f3dbdabab408056e44ac9fc1e8b19298a0361dbf4e49939` | 1,697,271,311（1.7 GB） | 425 s（含等锁） | `/opt` 3,332 项与 `sc2` 比仅 `wali/sysroot/lib/libc.a` 不同 |
| `h5box-toolchain-rust:sc3` | `2c85d7ea09ee15f032c5823a56074d578d0e94913fb6db39a10159896f3bb4c5` | 2,605,138,404（2.61 GB） | 40 s | `/opt` 7,242 项与 `-rust:sc1` 比仅 3 个文件不同（下述） |

#### 1.1 `h5box-toolchain:sc3` 核对

- **构建命令**：`H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:sc3 ./tools/toolchain/build-image.sh --cpuset-cpus 0-15`（LLVM、UAPI 阶段命中缓存）。
- **`/opt` 逐项对比 `sc2`（3,332 项，含普通文件 sha256 与符号链接目标）**：仅 1 处不同：
  - `wali/sysroot/lib/libc.a`：`ad7463d04e2eb0bcd71198806c2621d424b4a125a7bdbc76b64ccc6059800d93`（1,613,274 B）→ `6747f8cb86799bd5f43770baf5f6a94d5e7271f71c76407411cdab9aafa603da`（1,610,906 B）。
  - 四份 libc++/libc++abi/libunwind（`lib/`、`lib/pic/`、`lib/eh/`、`lib/pic/eh/`）及全部头文件与工具逐字节相同。
  - 宿主 `dpkg` 清单仅 `libexpat1`、`libexpat1-dev` 随 Ubuntu 安全源更新从 `2.6.1-2ubuntu0.7` 升至 `2.6.1-2ubuntu0.8`（仅宿主构建辅助库，不进目标产物）。
- **`llvm-nm -A /opt/wali/sysroot/lib/libc.a` 符号核对**（筛选 `SYS_fork|h5box_spawn`）：
  ```text
  /opt/wali/sysroot/lib/libc.a:_Fork.o:          U __syscall_SYS_fork
  /opt/wali/sysroot/lib/libc.a:posix_spawn.o:    U __h5box_spawn
  /opt/wali/sysroot/lib/libc.a:vfork.o:          U __syscall_SYS_fork
  ```
- **`tests/programs/musl/spawn.c` 重编对照**：在 `sc3` 上 `wali-cc -O2` 编出 55,888 B，经 `prepare-wasm -O` 输出 59,280 B（sha256 `d2d479fe33a09fdfdce8da0920c9c7a1a1707321943bdd5f47cc598ea66dd4f2`），与分支上的 `tests/programs/bin/musl-spawn.wasm` **逐字节相同**（无需替换）。
- **`tests/programs/musl/hello.c` 对照**：`sc2` 与 `sc3` 以相同输出文件名 `hello.wasm` 编译，均 54,866 B，sha256 均为 `e619b494ca32afb00b54fa3d83429209eec2f344a748a68aa68cdecfbf2bd626`（逐字节相同）。

#### 1.2 `h5box-toolchain-rust:sc3` 核对

- **构建命令**：`docker build --cpuset-cpus 0-15 --build-arg BASE=h5box-toolchain:sc3 -t h5box-toolchain-rust:sc3 tools/toolchain/rust`。
- **`/opt` 逐项对比 `-rust:sc1`（7,242 项，含普通文件 sha256 与符号链接目标）**：仅 3 个文件不同：
  1. `rust/lib/rustlib/src/rust/library/std/src/sys/process/unix/unix.rs`：`15e4fb4a…` → `2864c1db…`（打了 `rust-std-wali-spawn.patch`）。
  2. `wali/sysroot/include/sys/uio.h`：`e2e1a669…` → `41721e79…`（承自 `sc2` 的 `wali-musl-pidfd-preadv2.patch`：`-rust:sc1` 基于 `sc1`，未出过 `-rust:sc2`）。
  3. `wali/sysroot/lib/libc.a`：`3f7e35e9…` → `6747f8cb…`（承自 `sc2` 的 pidfd/preadv2 与 `sc3` 的 posix_spawn；`self-contained/libc.a` 符号链接路径不变，指向此文件）。
  - 其余 7,239 项（含两份 `libunwind.a` 与 `wasm32-wali-linux-musl-side/target.json`）均逐字节相同。
- **`tools/toolchain/check-dl.py`**：在 `h5box-toolchain-rust:sc3` 上全项通过（13 项 `ok`、7 项 `default ... unchanged`、0 项 `FAIL`）。

---

### 2. 重链 11 个程序

8 个 C 程序在 `h5box-toolchain:sc3` 上用分支的 `tools/toolchain/build-*.sh` 构建（`build-ncurses.sh` 设 `JOBS=1` 避开上游 `ncurses-6.6-native` 并行构建 `curses.h` 竞态，其余 `JOBS=16`）；3 个 Rust 程序在 `h5box-toolchain-rust:sc3` 上用 `tools/toolchain/rust/build-{ripgrep,fd,wl-clipboard}.sh` 构建（`RUST_SRC` 放于仓库 `.git` 之外，避免 `rg` 的 `build.rs` 探测外层 `.git` 在版本串附带 `(rev 09dedad857)`）。全部 11 个上游源码包 sha256 与脚本钉定值一致，版本与 `apps-sc2d-onebin.tgz` 完全一致；3 份 Rust `crates.txt` 与之前逐行相同。

#### 2.1 体积、摘要与预处理耗时（改前为 `apps-sc2d-onebin.tgz` 及同机核对过的原链接产物）

注：除 `sqlite3`（未在工作站保留 `w5` 原链接产物，表中引 `docs/toolchain.md` 记数）外，其余 10 个改前原链接产物均在同机经 `prepare-wasm -O` 复核并产出与 `apps-sc2d-onebin.tgz` 逐字节相同的 sha256；全部 11 个新链接产物经 `prepare-wasm --no-signal-poll` 均打印 **`no fork/setjmp imports`**。

| 程序 | 上游版本（盒内输出一致） | 改前链接（B / sha256） | 改前预处理后（B / sha256） | 改前 `gzip -n -9` | 改前 `-O` 耗时 | 改后链接（B / sha256） | 改后预处理后（B / sha256） | 改后 `gzip -n -9` | 改后 `-O` 耗时 | 预处理差 / gz9 差 |
| --- | --- | --- | --- | ---: | ---: | --- | --- | ---: | ---: | --- |
| `rg` | `ripgrep 15.2.0`（链 PCRE2 10.49，绑定报 10.45） | 4,383,200 `3be34c08…` | 5,492,242 `f28c37b8…` | 1,712,853 | 93,853 ms | 4,371,745 `947d18b5…` | 3,914,302 `7b061fdd…` | 1,254,558 | 1,182 ms（79.4×） | -1,577,940 (-28.7%) / -458,295 (-26.8%) |
| `fd` | `fd 10.5.2` | 3,295,464 `752bf1a1…` | 4,137,395 `e8ea77b7…` | 1,312,701 | 50,770 ms | 3,285,782 `d0d31b26…` | 2,888,755 `a4a557c4…` | 972,719 | 841 ms（60.4×） | -1,248,640 (-30.2%) / -339,982 (-25.9%) |
| `wl-paste` | `wl-paste 0.9.4` | 1,489,638 `c3726ec3…` | 1,679,383 `e5be1758…` | 559,469 | 26,539 ms | 1,455,921 `3047592d…` | 1,129,579 `1d9c0dce…` | 380,812 | 432 ms（61.4×） | -549,804 (-32.7%) / -178,657 (-31.9%) |
| `sqlite3` | `3.54.1`（+linenoise `a473823`） | 2,248,768（文档记） | 3,555,670 `ae5500d2…` | 1,207,956 | ~45 s（文档记） | 2,259,481 `cfe90cef…` | 2,167,629 `83b4b130…` | 818,139 | 902 ms | -1,388,041 (-39.0%) / -389,817 (-32.3%) |
| `make` | `GNU Make 4.4.1` | 299,912 `bc05894f…` | 435,395 `f42ce9f7…` | 153,973 | 7,171 ms | 301,476 `f322a023…` | 286,862 `3eeac256…` | 113,272 | 173 ms（41.5×） | -148,533 (-34.1%) / -40,701 (-26.4%) |
| `zip` | `Zip 3.0`（Debian 3.0-16） | 266,319 `add3debd…` | 351,833 `7f3d82d4…` | 126,627 | 5,553 ms | 267,115 `ccfe93c0…` | 249,083 `435d620a…` | 96,585 | 124 ms（44.8×） | -102,750 (-29.2%) / -30,042 (-23.7%) |
| `sed` | `GNU sed 4.10` | 300,833 `81f56982…` | 346,347 `e117d719…` | 116,905 | 3,845 ms | 301,609 `cbd08cb4…` | 294,761 `628baca5…` | 92,448 | 144 ms（26.7×） | -51,586 (-14.9%) / -24,457 (-20.9%) |
| `patch` | `GNU patch 2.8.1` | 223,728 `64526b10…` | 286,304 `4b173d3a…` | 105,657 | 4,219 ms | 225,962 `777fa68d…` | 209,888 `dab42282…` | 84,143 | 118 ms（35.8×） | -76,416 (-26.7%) / -21,514 (-20.4%) |
| `tput` | `ncurses 6.6.20251230` | 121,012 `d2c1f92b…` | 144,638 `e963c026…` | 56,484 | 1,897 ms | 121,814 `a1e75a0b…` | 114,956 `54fea52c…` | 47,242 | 77 ms（24.6×） | -29,682 (-20.5%) / -9,242 (-16.4%) |
| `xz` | `XZ Utils 5.8.4` | 297,412 `362a14cf…` | 377,818 `0665fa86…` | 143,247 | 3,875 ms | 302,783 `a48c1c94…` | 282,551 `672154ac…` | 117,539 | 141 ms（27.5×） | -95,267 (-25.2%) / -25,708 (-17.9%) |
| `pgrep` | `procps-ng 4.0.7` | 219,247 `685a4cc5…` | 254,064 `53454897…` | 90,444 | 3,099 ms | 321,740 `616c6494…` | 309,105 `94795304…` | 77,090 | 120 ms（25.8×） | +55,041 (+21.7%)* / -13,354 (-14.8%) |
| **合计** | — | — | **17,061,089** | **5,586,316** | — | **12,715,428** | **11,847,471** | **4,054,547** | **4,254 ms** | **-5,213,618 (-30.56%) / -1,531,769 (-27.42%)** |

\* `pgrep` 未压缩体积增大 55 KB（`CODE` 段由 209,566 降至 172,770 B，`-17.6%`；`DATA` 段由 31,345 增至 131,368 B，`+100 KB`；`gzip -n -9` 缩小 13.4 KB）：实核 `llvm-nm` 与 `strings`，`w10` 镜像尚无 `dlopen`，升级到 `sc3`（含 `w12`+ `wali-musl-dlopen.patch`）后 `procps-ng` 的 `numa_init` 链接进 `dlopen("libnuma.so.1")`，带入 `h5box_dl.o` 的 95,264 字节全零 `__h5box_dl_registry`；因不再过 Asyncify，`prepare-wasm -O` 跳过 `mod.optimize()`（含 `memory-packing`），全零段未在未压缩文件里剔除，但压缩后仅占约百字节。

完整预处理后 sha256（见 `w66-posix-spawn-3/out/SHA256SUMS` 与 `w10/apps-sc3a-spawn.files.txt`）：
- `rg.wasm`: `7b061fdd6b859a669095e01200535aa6b28b8576403dab1dec56839028149b5c`
- `fd.wasm`: `a4a557c4d8f37f439d4f4c5c48e0b764b3a3ab134a18a6b43d2bacdf15a43dcf`
- `wl-paste.wasm`: `1d9c0dce63f86381d69cf3563942a88af5b277731967f1ed74b47d3ddcb54a48`
- `sqlite3.wasm`: `83b4b130edccdc169da7e56671059a5f2cebecdd6895e3bdd43a8f120cb98030`
- `make.wasm`: `3eeac25625523a3a96e8aa795f0d37f0a5fa0fc7ba4c11155f3cadbd52dc0c4d`
- `zip.wasm`: `435d620aa42e144e2d931bd5592266d74cd44d811a5abf09d5b215753bcc39df`
- `sed.wasm`: `628baca5203bec25c4fdb10aac37444ae6b3b662b2b9fe3bdba82b47cd4453c3`
- `patch.wasm`: `dab422828dd918303538a2f07a0ba4ed79bc9fbb2dc41622900cb137be82dc1f`
- `tput.wasm`: `54fea52cd819a847fcbe1812562b8bf157bc9bf39ab82e309c62acb13f5424b8`
- `xz.wasm`: `672154ac796f8b489dbe7e452ce1065f1a447f287fbca2cd93007bbc00aa9fbb`
- `pgrep.wasm`: `94795304e7bd08ffb78a0a266f40dbcd877522dadcdf0077bae6cc19e511b11b`

#### 2.2 导入表（`WebAssembly.Module.imports`）改前改后逐条差

全部 11 个程序改后均无 `wali.SYS_fork`，`asyncify_start_unwind` 导出均由 `true` 变为 `false`。

| 程序 | 导入数（改前 → 改后） | 减少的导入 | 新增的导入 |
| --- | :---: | --- | --- |
| `rg.wasm` | 158 → 158 | `wali.SYS_fork`, `wali.SYS_h5box_sem_post`, `wali.SYS_h5box_sem_wait` | `wali.SYS_h5box_spawn`, `wali.SYS_pidfd_open`, `wali.SYS_pidfd_send_signal` |
| `fd.wasm` | 158 → 160 | `wali.SYS_fork` | `wali.SYS_h5box_spawn`, `wali.SYS_pidfd_open`, `wali.SYS_pidfd_send_signal` |
| `wl-paste.wasm` | 157 → 157 | `wali.SYS_fork`, `wali.SYS_h5box_sem_post`, `wali.SYS_h5box_sem_wait` | `wali.SYS_h5box_spawn`, `wali.SYS_pidfd_open`, `wali.SYS_pidfd_send_signal` |
| `sqlite3.wasm` | 80 → 74 | `wali.SYS_dup2`, `wali.SYS_dup`, `wali.SYS_execve`, `wali.SYS_fchdir`, `wali.SYS_fork`, `wali.SYS_getgid`, `wali.SYS_setgid`, `wali.SYS_setpgid`, `wali.SYS_setsid`, `wali.SYS_setuid` | `wali.SYS_clock_nanosleep`, `wali.SYS_getrlimit`, `wali.SYS_h5box_spawn`, `wali.SYS_prlimit64` |
| `make.wasm` | 73 → 66 | `wali.SYS_dup2`, `wali.SYS_fchdir`, `wali.SYS_fork`, `wali.SYS_gettid`, `wali.SYS_setgid`, `wali.SYS_setpgid`, `wali.SYS_setsid`, `wali.SYS_setuid` | `wali.SYS_h5box_spawn` |
| `zip.wasm` | 62 → 48 | `wali.SYS_chdir`, `wali.SYS_dup2`, `wali.SYS_dup`, `wali.SYS_execve`, `wali.SYS_fchdir`, `wali.SYS_fork`, `wali.SYS_getgid`, `wali.SYS_gettid`, `wali.SYS_getuid`, `wali.SYS_setgid`, `wali.SYS_setpgid`, `wali.SYS_setsid`, `wali.SYS_setuid`, `wali.SYS_tkill`, `wali.SYS_write` | `wali.SYS_h5box_spawn` |
| `sed.wasm` | 59 → 47 | `wali.SYS_chdir`, `wali.SYS_dup2`, `wali.SYS_dup`, `wali.SYS_execve`, `wali.SYS_fchdir`, `wali.SYS_fork`, `wali.SYS_getgid`, `wali.SYS_gettid`, `wali.SYS_getuid`, `wali.SYS_setgid`, `wali.SYS_setpgid`, `wali.SYS_setsid`, `wali.SYS_setuid`, `wali.SYS_write` | `wali.SYS_h5box_spawn`, `wali.SYS_lstat` |
| `patch.wasm` | 156 → 159 | `wali.SYS_fork` | `wali.SYS_h5box_spawn`, `wali.SYS_pidfd_open`, `wali.SYS_pidfd_send_signal`, `wali.SYS_set_robust_list` |
| `tput.wasm` | 55 → 42 | `wali.SYS_chdir`, `wali.SYS_dup2`, `wali.SYS_dup`, `wali.SYS_execve`, `wali.SYS_fchdir`, `wali.SYS_fork`, `wali.SYS_getgid`, `wali.SYS_gettid`, `wali.SYS_getuid`, `wali.SYS_pipe2`, `wali.SYS_pipe`, `wali.SYS_setgid`, `wali.SYS_setpgid`, `wali.SYS_setsid`, `wali.SYS_setuid`, `wali.SYS_tkill` | `wali.SYS_getrlimit`, `wali.SYS_h5box_spawn`, `wali.SYS_prlimit64` |
| `xz.wasm` | 156 → 157 | `wali.SYS_fork` | `wali.SYS_pidfd_open`, `wali.SYS_pidfd_send_signal` |
| `pgrep.wasm` | 153 → 159 | `wali.SYS_fork` | `wali.SYS_pidfd_open`, `wali.SYS_pidfd_send_signal`, `wali.SYS_set_robust_list`, `wali.h5box_dlclose`, `wali.h5box_dlerror`, `wali.h5box_dlopen`, `wali.h5box_dlsym` |

注：`SYS_pidfd_open`/`SYS_pidfd_send_signal` 出自 `sc2` 的 `syscall()` 补丁（链入 `syscall()` 的程序自动带上）；`make`/`zip`/`sed`/`tput`/`sqlite3` 大量减少 `dup2`/`setsid`/`setpgid`/`setuid`/`setgid` 等是旧 musl `posix_spawn.c` 子进程逻辑移除所致；`pgrep` 的 `h5box_dl*` 为 `procps-ng` `numa_init` 探测 `libnuma.so.1` 所致。

#### 2.3 同脚本伴随文件对照（均未换入包）

| 文件 | 来源脚本 | 底包字节 / sha256 | `sc3` 新编预处理后字节 / sha256 | 是否相同 | 说明 |
| --- | --- | --- | --- | :---: | --- |
| `wl-copy.wasm` | `build-wl-clipboard.sh` | 1,598,776 `a001a950…` | 1,588,651 `0f443f01…` | 不同 | 直接调 `libc::fork`，仍过 Asyncify；因 `sc3` libc 与 std 补丁微变 |
| `unzip.wasm` | `build-infozip.sh` | 371,400 `c02914e8…` | 376,107 `57112b05…` | 不同 | `w10` → `sc3` libc 变化（自 `w12` 起 `long double` printf 等） |
| `terminfo.tar.gz` | `build-ncurses.sh` | 6,563 `52e50c51…` | 6,563 `52e50c51…` | **逐字节相同** | 宿主 `tic` 产物不受目标 libc 影响 |
| `ps.wasm` | `build-procps.sh` | 260,667 `39108b70…` | 359,720 `068b28fb…` | 不同 | 同 `pgrep`：`sc3` 提供 `dlopen` 后链入 `h5box_dl.o` 登记表 |
| `free.wasm` | `build-procps.sh` | 80,569 `32aa9ec1…` | 76,058 `2d67d2de…` | 不同 | `w10` → `sc3` libc 变化（且去除 `w10` compiler-rt 调试信息） |
| `uptime.wasm` | `build-procps.sh` | 137,694 `746ee422…` | 237,263 `0587ee47…` | 不同 | 同 `pgrep`/`ps`：链入 `h5box_dl.o` 登记表 |

#### 2.4 盒内冒烟验证（与底包逐字对照）

全部 11 个版本命令与 12 项子进程/功能冒烟在 Node 宿主盒内（`demo/rootfs.h5img` 覆盖 `/usr/bin/<程序>`）对底包与新编程序各跑一遍，**输出与退出码逐字节一致、内核零告警**（`wl-paste` 另在集成与浏览器显示步骤验证）：

| 项 | 盒内命令 | 退出码与输出（改前、改后完全一致） |
| --- | --- | --- |
| `rg --pre` | `rg --pre /tmp/smoke/pre.sh --no-heading --sort path NEEDLE_PRE a.txt b.txt` | `rc=0`: `a.txt:beta NEEDLE_PRE` / `b.txt:epsilon NEEDLE_PRE` |
| `rg -z` | `rg -z --no-heading needle c.txt.gz` | `rc=0`: `hello compressed needle` |
| `fd -x` | `fd -e txt -j1 -x sh -c 'echo "ITEM:$1"' _ {} \| sort` | `rc=0`: `ITEM:./a.txt` / `ITEM:./b.txt` |
| `fd -X` | `fd -e txt -X sh -c 'for x in "$@"; do echo "BATCH:$x"; done' _ {} \| sort` | `rc=0`: `BATCH:./a.txt` / `BATCH:./b.txt` |
| `sqlite3` | `sqlite3 :memory: ".shell echo FROM_SHELL" ".system echo FROM_SYSTEM" "SELECT 6*7;"` | `rc=0`: `FROM_SHELL` / `FROM_SYSTEM` / `42` |
| `make` | `make -C /tmp/smoke/mk`（含 `$(shell echo MAKE_SHELL_OK)` 与两条 recipe） | `rc=0`: `RECIPE:MAKE_SHELL_OK` / `RECIPE_SUB_OK` |
| `zip -T` | `zip -q -T test.zip hello.txt && unzip -p test.zip hello.txt` | `rc=0`: `ZIP_RC=0` / `zip payload 123` |
| `sed` | `printf 'echo SED_CMD_E\n' \| sed 'e'` 与 `printf 'echo SED_SUBST_E\n' \| sed 's/.*/&/e'` | `rc=0`: `SED_CMD_E` / `SED_SUBST_E` |
| `patch` | `patch -s orig.txt < change.diff && cat orig.txt` | `rc=0`: `line1` / `line2_patched` / `line3` |
| `tput` | PTY 下 `tput -T xterm-256color init`、`tput -T xterm-256color reset`、`cols` | `rc=0`: `rc_init=0 rc_reset=0 cols=80 init=1b5b21701b5b3f333b346c1b5b346c1b3e1b5b3f36396c reset=1b631b5d313034071b5b21701b5b3f333b346c1b5b346c1b3e1b5b3f36396c` |
| `xz` | `xz -c xz.in > xz.in.xz && xz -dc xz.in.xz > xz.out && cmp xz.in xz.out` | `rc=0`: `XZ_ROUNDTRIP_OK` / `The quick brown fox jumps over the lazy dog 0123456789` |
| `pgrep -l` | `/usr/bin/sleep 5 & pgrep -l sleep` | `rc=0`: `<PID> sleep` |
| `wl-paste` | `display-data-control.test.ts` 与浏览器 `99-display-data-control.mjs` | 集成 3/0、Chromium 2/0、Firefox 2/0 全通过 |

---

### 3. 新程序包 `w10/apps-sc3a-spawn.tgz`

- **路径**：`~/h5box-toolchain/w10/apps-sc3a-spawn.tgz`（同目录 `apps-sc3a-spawn.files.txt`、`apps-sc3a-spawn.sha256`）。
- **大小**：`160,791,464` 字节（底包 `apps-sc2d-onebin.tgz` 为 `162,337,207` 字节，净减少 **1,545,743 字节 / -0.95%**）。
- **sha256**：`dc95a5e21dc09d8505c45d5e8290cb1315c9aabbb7b4a3a97144716fedced6b9`。
- **可复现与差异核对**：
  1. 用 `tar --sort=name --format=gnu --owner=admin:1000 --group=admin:115 --mtime=@0 … | gzip -n` 重打底包 `apps-sc2d-onebin.tgz`，sha256 `718b221d9158264e8b40242b1c3cb8cf7f416dc4b2670707db95be2182ed9c28`，与原包逐字节相同（`cmp` 退出 0）。
  2. 以 `0644` 替换 11 个 `.wasm` 后连打两遍，`cmp` 逐字节相同；解包后共 142 个文件，与底包 `.files.txt` 比对恰差这 11 个文件，其余 131 个逐字节相同；外层文本文件 0 个 CR。

---

### 4. 回归与底包对照

- **主回归**（`H5BOX_APPS=../w10/apps-sc3a-spawn.tgz`，计划 `npm run regress -- --plan --json --since win/main` 覆盖第 1、2 段全部改动；结果目录 `w11-regress/results/w66-sc3a-1205-174549`）：

| 道 | passed | failed | skipped | groups skipped | 用时 | 结论 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `typecheck` | 1 | 0 | 0 | 0 | 1.7 s | ok |
| `unit` | 925 | 0 | 0 | 0 | 20 s | ok |
| `integration` | 1,566 | 0 | 3 | 1 | 548 s | ok |
| `e2e:chromium`（Chromium 153.0.8010.12） | 530 | 1 | 2 | 0 | 579 s | FAILED（1 条既有，下核） |
| `e2e:firefox`（Firefox 155.0） | 469 | 0 | 57 | 0 | 396 s | ok |

- 关键相关文件全过：集成 `rust.test.ts` 17/0、`userland.test.ts` 41/0、`display-data-control.test.ts` 3/0、`musl.test.ts` 6/0、`posix-spawn.test.ts` 23/0、`nodejs-sqlite.test.ts` 8/0；Chromium 与 Firefox 各自的 `46-userland.mjs` 2/0、`77-rust.mjs` 2/0、`99-display-data-control.mjs` 2/0、`61-node-sqlite.mjs` 1/0、`99-display-wordcraft.mjs` 6/0、`99-display-gridcraft.mjs` 5/0。
- **失败对照**（唯一失败为 `e2e:chromium` 的 `99-display-pywebview.mjs`: `pywebview desktop app end-to-end (cross-site frame mode)`，报错 `Error: frame: window closed: timed out (last=false)`）：
  - 在同一棵树（`09dedad8`）上以同一单步骤计划分别跑底包与新包：
    - 底包 `apps-sc2d-onebin.tgz`（`w11-regress/results/w66-pyw-1205-175816`）：`e2e:chromium` 6 passed / 1 failed / 33 skipped，**完全相同的报错**；
    - 新包 `apps-sc3a-spawn.tgz`（`w11-regress/results/w66-pyw-1205-175909`）：`e2e:chromium` 6 passed / 1 failed / 33 skipped，**完全相同的报错**。
  - 确认系既有问题（同 `third-party-programs.md` 中 `apps-sc2d-onebin.tgz` 回归记录），非新包引入。

---

### 5. 没做成的、拿不准的与注意事项

- `sqlite3.wasm` 未在工作站找到 `w5` 时期的未预处理原链接产物，其改前链接体积与预处理耗时沿用 `docs/toolchain.md` 既有记录（改前预处理后体积、gzip 与 sha256 均由 `apps-sc2d-onebin.tgz` 实测）；其余 10 个程序均已用原链接产物在同机复核。
- `pgrep.wasm` 因 `sc3` 提供 `dlopen` 链入 `h5box_dl.o` 全零登记表且不再过 Asyncify 时 `prepare-wasm -O` 跳过 `memory-packing`，未压缩体积比 `w10` 大 55 KB（代码段小 36.8 KB，gzip -9 小 13.4 KB）；按任务书“不改 `src/`、用分支现有脚本”未另作裁剪。
- `build-ncurses.sh` 的宿主 `tic` 构建在 `JOBS=16` 时偶现上游 `curses.h` 并行生成竞态，本次构建传 `JOBS=1` 绕过，未修改 `build-ncurses.sh` 构建逻辑。
- `tools/release/` 未改（按分工留待发版时更新 `components.tsv` 与模板）；回归与预览站默认程序包未换。

---

### 6. 工作站交付产物与日志

留在 `~/h5box-toolchain/w66-posix-spawn-3/out/`（附 `SHA256SUMS`，临时构建目录与 `w11-regress/upload/` 临时文件均已清理）：
- `out/prepared/`：11 个预处理后的 `.wasm`（与 `w10/apps-sc3a-spawn.tgz` 逐字节一致）
- `out/crates/`：`rg.crates.txt`、`fd.crates.txt`、`wl-clipboard.crates.txt`
- `out/apps-sc3a-spawn.files.txt`、`out/apps-sc3a-spawn.sha256`、`out/SHA256SUMS`
- 日志：`out/build-sc3-c.log`、`out/build-sc3-rust.log`、`out/build-11-programs.log`、`out/rebuild-rust-clean.log`、`out/build-package.log`、`out/baseline-stats.txt`、`out/baseline-smoke.json`、`out/new-smoke.json`、`out/compare-11.log`、`out/base-prepare-bench.log`、`out/regress-sc3a.log`、`out/regress-pywebview-cmp.log`、`out/regress-pywebview-cmp2.log`
- 新包位于 `~/h5box-toolchain/w10/apps-sc3a-spawn.{tgz,files.txt,sha256}`。

