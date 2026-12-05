# 报告：`posix_spawn` 不经 fork（第 1 段，云端）

分支 `task/posix-spawn`。这一节是动手前定下的设计；后面各节随每条做完补上。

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
| 以谁的身份做 | 内核 | 文件动作与程序查找由一个“代行线程”做：它的进程是替身（父进程的 pid；子进程的描述符表、目录、身份、将进的资源组 `childGroup ?? group`），睡眠与打断转给调用线程。于是路径的搜索权限、`open` 的权限按子进程的身份（RESETIDS 之后），外部挂载的“写要授予”按子进程的组（`SuperBlock.ungranted`：父进程的 `group ∪ childGroup` 可能更宽，不能拿它放行）。`/proc/self` 是父进程（exec 之前的子进程本是父进程的副本：`/proc/self/exe` 相同） |
| 调用期间调用线程的信号 | 内核 | 像 musl 一样全屏蔽（SIGKILL、SIGSTOP 除外），回来时恢复，挂着的那时送达。所以打开 FIFO 等对端时只有 SIGKILL 打断（父进程被杀，整个作废、收拾干净） |
| 子进程的屏蔽字 | 内核 | SETSIGMASK 用 `attr` 的，否则调用线程调用时的 |
| 子进程的处置 | 内核 | 被忽略的仍忽略（除非在 SETSIGDEF 里），其余回默认，同 exec；SETSIGDEF 的回默认 |
| SETSID、SETPGROUP | 内核 | 同 musl 的次序先 setsid、后 setpgid：两个都要时 `EPERM`（会话首进程不能换组，同 Linux）；`pgrp > 0` 要在同一会话里有这个组，否则 `EPERM`；`pgrp < 0` 在运行时回 `EINVAL` |
| RESETIDS | 内核 | 有效 id 取实际 id（root 连保存的一起改），即 musl 的 `setgid(getgid())`、`setuid(getuid())`；在文件动作之前，同 musl |
| SETSCHEDPARAM、SETSCHEDULER、USEVFORK | 不管 | 同 musl：标志收下、不做；`posix_spawnattr_setsched*` 仍回 `ENOSYS`（那些文件不改） |
| nice | 内核 | 子进程继承调用者的 nice（fork 的语义）。调度策略与 CPU 集合不继承（它们在 `sys/admin.ts` 的 fork 钩子里；那组钩子还带动态库与信号轮询页，spawn 用不得），报告里列为差异 |
| `posix_spawnp` 的查找 | 内核（PATH 由 libc 给） | 文件动作只能做一次（`O_CREAT\|O_EXCL` 不能重做），而 `chdir` 改了相对路径的基准，所以查找在动作之后、在内核里。规则照 `__execvpe`：空名 `ENOENT`；名字含 `/` 不查；名字超过 NAME_MAX `ENAMETOOLONG`；逐个目录试（空的一项是当前目录），`ENOENT`、`ENOTDIR` 接着找，`EACCES` 记着接着找，别的错误（含 `ENOEXEC`）就此回；都不行回 `EACCES`（见过时）或 `ENOENT`。不退回 `/bin/sh` |
| 找不到、没有执行权限、`ENOEXEC` | 内核 | 加载器原有的 errno（目录与非普通文件 `EACCES`，没有 `#!` 又不是 wasm 的 `ENOEXEC`），与 Linux 的 `posix_spawn` 相同 |
| 失败不留半个子进程 | 内核 | 能失败的（setsid/setpgid 的检查、RESETIDS、文件动作、查找与载入、`startTask`、内存）都在建 `Process` 之前；失败时副本表整个关掉，预留还回，此后的步骤不抛（K32）。动作的副作用（`O_CREAT` 建的文件）留下，同 Linux。外部存储的 `Restart`：每个动作、每次载入各自重跑（page-files 的 `step` 做法），不重做前面的动作 |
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

这个入口只把内核已有的 `spawn` 给 Wasm 程序，子进程得到的正是 fork+exec 会得到的：继承的描述符、目录、身份、信号。身份只会降
（RESETIDS 取实际 id）；打开、切目录、查找程序都按子进程的身份与资源组检查，授予不因父进程正在跑的命令组而放宽。没有新的设备、
出网或宿主侧的调用；Wasm 程序本来就能 fork+exec 做到同样的事。

### 1.7 已知与 Linux 不同（小）

- musl/glibc 的子进程会把装了处理函数的 32–34 号（libc 内部信号）设成忽略、带过 exec；这里按 exec 的规则回默认。
- 文件动作里的 `/proc/self` 指父进程（Linux 是子进程：`/proc/self/fd/N`、`/proc/self/cwd` 看的是父进程的表与目录）。
- 子进程不继承调度策略与 CPU 集合（见上表 nice 一行）。
