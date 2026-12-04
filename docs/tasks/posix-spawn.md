# 任务书：`posix_spawn` 不经 fork（接内核已有的 `spawn`）

> 2026-12-05 写。分两段：第 1 段在云端做（内核、运行时与补丁的源码），第 2 段在工作站做（编 libc、重链、量数）。
> 共用的规矩见 [README.md](README.md)；这份任务要改内核与运行时，README“不许做”里内核那一条对它不适用。

## 用户定的（12-05）

- 做，分两步：先原型量数，数字好再出新镜像、重链程序。这份任务书是“原型量数”这一步，**不出新的工具链镜像、不换程序包**。
- 体积与性能优先；盒里盒外的边界不能松。

## 背景（主会话核过的）

- wali-musl 的 `posix_spawn()` 现在走 fork（`tools/toolchain/patches/wali-musl-posix-spawn-fork.patch`：WALI 没有共享地址空间的
  `clone`）；`system()`、`popen()` 都经它。程序只要导入 `wali.SYS_fork`，`prepare-wasm` 就给整个程序做 Asyncify
  （WordCraft 当初 94.9 对 58.7 MB、预处理 12 分钟对 19 秒；rg、fd 现在因此大 25%，`docs/toolchain-rust.md`）。
- 内核已有 `spawn`（kcall 230，`src/kernel/sys/spawn.ts`、`Kernel.spawnChild`），只给盒里的 Node 用：请求是结构化的值，
  子进程的描述符表由调用者逐个给出，信号全部默认处置、不屏蔽（libuv 的语义）。Wasm 程序够不着它。
- Rust std 的 `Command` 先试 `posix_spawn`，不行（`pre_exec`、改 uid/gid、groups、chroot、改了 `PATH` 又不是路径）退回 fork；
  两条路都链进来，所以只改 libc，Rust 程序照样导入 `SYS_fork`。std 随程序从源码编，补丁机制已有
  （`tools/toolchain/rust/patches/rust-std-*.patch`，`docs/toolchain-rust.md`）。
- 直接调 `fork()` 的程序（bash、BusyBox、git、Python、vim）不在这份任务里，照旧。

## 第 1 段（云端）：内核、运行时、补丁源码

1. **给 Wasm 程序一个入口**：运行时加一个导入（名字与参数布局由你定，写进文档；照现有 `h5box.*` 导入的做法，
   `src/runtime/dl.ts`、`src/runtime/wali/`），从线性内存读路径、argv、envp、文件动作与属性，转成内核的 `spawn` 请求。
   不认识这个导入的旧程序不受影响；`prepare-wasm` 不因它做 Asyncify（调用是同步的：阻塞到内核回 pid 或 errno）。
2. **内核补 POSIX 的语义**（`spawn` 的请求加字段，盒里 Node 那条路的行为与字节不变）：
   - 描述符：继承调用者所有没标 `FD_CLOEXEC` 的，再按次序执行文件动作（`open`、`close`、`dup2`、`chdir`、`fchdir`；
     `dup2` 到自己时清 `FD_CLOEXEC`，与 Linux 相同）。动作里任何一步失败，整个调用失败并回那一步的 errno，不留下半个子进程。
   - 信号：子进程继承调用线程的屏蔽字与“被忽略”的处置，其余回默认；`POSIX_SPAWN_SETSIGMASK`、`SETSIGDEF` 照 POSIX。
   - `POSIX_SPAWN_SETPGROUP`、`SETSID`、`RESETIDS`；调度类的标志照 musl 现在的做法（不支持的回它现在回的值）。
   - `posix_spawnp` 的查找照 musl 的 `execvpe`（调用者的 `PATH`，`EACCES` 记着继续找）；放 libc 还是运行时由你定，说明理由。
   - 找不到程序、没有执行权限、`ENOEXEC`（musl 的 `posix_spawnp` 不退回 `/bin/sh`）等，`posix_spawn` 的返回值与 Linux 相同。
   - 资源限制、记账、`childGroup`、内存池的预留与归还照 `spawnChild` 现有的次序，不新开一条路。
3. **libc 补丁**（源码，第 2 段去编）：改写 `wali-musl-posix-spawn-fork.patch` 里 `posix_spawn.c` 的部分为调这个导入；
   `vfork()` 仍是 fork，`_Fork.c` 里 `__fork_child` 那一处保留。补丁要能在钉住的 wali-musl 提交加其余补丁上
   `git apply --check`（提交号见 `docs/toolchain.md`“组成”；云端取不到源码就照补丁的上下文手写，并在报告里写明没核对）。
   `posix_spawn_file_actions_addclosefrom_np` 顺手加不加由你按大小定（CPython 3.13 起的 `subprocess` 有它才会在
   `close_fds=True` 时走 `posix_spawn`）。
4. **Rust std 补丁**（源码）：这个目标上 `Command::spawn` 不再退回 fork。退回的那几种情形回 `Unsupported` 还是
   留一个编译期开关，由你按“程序不导入 `SYS_fork`”这个目的定，写明哪些 `Command` 的用法因此不能用。
5. **测试**（云端能跑的）：云端没有 C 工具链，用 `binaryen`（已是开发依赖）把手写的 WAT 汇成小模块，直接调这个导入，
   在 Node 宿主的集成测试里核对上面每一条语义（每个文件动作、失败时的 errno 与不留子进程、屏蔽字与忽略的继承、
   进程组与会话、`PATH` 查找、限额）；盒里 Node 的 `child_process` 现有测试全过。`tests/programs/musl/spawn.c` 按新语义
   补用例（源码与期望输出，第 2 段编）。
6. **文档**：`docs/architecture.md` 里 `spawn`（230）与 fork 两处、`docs/userland.md` 的补丁一条、`docs/toolchain-rust.md`
   “Asyncify”一条照实改；新导入的布局写清楚。

## 第 2 段（工作站）：编、测、量

第 1 段合入或其分支定下之后另行下发，这里只列要回答的问题：

1. 补丁过的 libc 编进一个临时的 sysroot（不动现有镜像的标签），`spawn.c`、`system()`、`popen()`、Python 的
   `os.posix_spawn` 与 `os.system` 在盒里与真实 Linux 输出相同。
2. rg、fd 带 std 补丁重编：不再导入 `SYS_fork`；预处理后的字节数、gzip、预处理耗时改前改后；`rg` 搜一棵树、
   `fd -x` 起子进程的墙上时间改前改后（机器空闲时两边轮流各 5 次取中位数）。
3. 起子进程本身：同一个程序里 fork+exec 与 `posix_spawn` 各起 200 次 `/bin/true` 的中位数，父进程写过 1 MB 与 100 MB 两种。
4. 给出“值不值得出新镜像、重链哪些程序”的数字表。

## 先读

- `AGENTS.md`；`docs/architecture.md` 的 fork、信号、`spawn`（230）几节；`docs/process-start.md`。
- `src/kernel/sys/spawn.ts`、`src/kernel/kernel.ts` 的 `spawnChild` 与 `execve` 那条路（描述符、信号在 exec 时怎样处理）；
  `src/kernel/sys/process.ts`、`src/kernel/sys/signal.ts`；`src/runtime/wali/syscalls.ts`、`src/runtime/process.ts`。
- `tools/toolchain/patches/wali-musl-posix-spawn-fork.patch`、`docs/userland.md` 里它的一条；`tools/prepare-wasm.mjs` 里
  判断要不要 Asyncify 的那一段；`tools/toolchain/rust/patches/`。

## 不做

- 不出新的工具链镜像，不重编程序包里的程序，不改 `tools/release/`、`.github/`。
- 不改 fork、`vfork` 的行为；不动盒里 Node 的 `spawn` 语义。
- 不为这件事加对外的接口与选项。

## 验收

- `npm run typecheck`；`npm run regress -- --plan` 列出的道里云端能跑的全过（带程序包的步骤云端没有，写进报告由主会话在工作站跑）。
- 新的集成测试覆盖第 1 段第 2 条的每一小条；改之前它们败、改之后过。
- 盒里 Node 起子进程的现有测试不变；`npm run build && node scripts/pack-dist.mjs` 的字节数改前改后写进报告
  （上限 2.5 MiB，`pack-dist.test.ts`）。
- 起进程的热路径不变慢：`tests/e2e/procstart-bench.mjs` 或等价的 Node 宿主计时，fork、exec、盒里 Node 的 spawn 改前改后各 5 次的中位数。

## 交付

分支 `task/posix-spawn`，报告 `docs/tasks/posix-spawn.report.md`（照 README“交付”）：设计（导入的名字与布局、放 libc 还是运行时的
几处取舍）、每条验收的结果、没核对的（如补丁没在真源码上 `git apply --check`）、第 2 段要注意的。每做完一条推一次。
