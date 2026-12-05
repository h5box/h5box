# 任务报告：CPython proc 道兼容测试（进行中：基线与归类）

- 分支：`task/compat-python-proc`（基于 `main` `4ea2e6d8`）
- 目标道：CPython 3.14.10 `proc` 道，共 26 个模块（`test_pty`、`test_signal`、`test_subprocess`、`test_threading`、`test_multiprocessing_main_handling`、`test_concurrent_futures` 9 个子模块、`test_multiprocessing_{fork,forkserver,spawn}` 12 个子模块）
- 程序包：`apps-sc2b.tgz`（`python3 -VV`：`Python 3.14.10 [Clang 23.1.4] on linux`）
- 基线 `pack-dist` 体积：`release/h5box-dist-0.8.0.tar.gz` **2,111,357 bytes**（65 files，sha256 `0a2d3fb2bc02054da6bb7ba962766906f7b6872cc87fe936d57253de153cc628`）
- CPython 3.14.10 源码包：仅解压 `LICENSE`（PSF License Version 2）与 `Lib/test` 至仓库外目录，未入库；启动时以 `--copy` 挂载至 `/usr/lib/python3.14/test`，JUnit XML 与日志输出至盒外目录。

## 一、基线结果（全道 26 模块）

采用 `-j2 --timeout 600` 分 5 批在独立 box 中运行，并对 `-j2` 中受同行 `test_large_pool`（200 进程）波及或因 `WithProcessesTestBarrier` 超时截断的模块补充 `-j1 -v` 摸底。

### 1. 基线批次汇总（`-j2 --timeout 600`）

| 批次 | 包含模块 | 耗时 | 结果 | 说明 |
| --- | --- | ---: | --- | --- |
| `core` | `test_pty`、`test_signal`、`test_subprocess`、`test_threading`、`test_multiprocessing_main_handling` | 64s | 3/5 通过，2 失败 | `test_signal` 2 败（`ITIMER_VIRTUAL`/`ITIMER_PROF`）；`test_threading` 1 败（缺 `_testcapi`） |
| `cf` | `test_concurrent_futures`（9 子模块） | 88s | **9/9 全过** | 394 跑 / 373 通过（含 5 xfail）/ 0 败 / 21 跳过（XML；终端 22 含 1 组 2-subTest 跳过） |
| `mp_fork` | `test_multiprocessing_fork`（4 子模块） | 653s | 2/4 通过，1 败 1 超时 | `test_manager`/`test_threads` 过；`test_misc` 3 方法败；`test_processes` 在 `WithProcessesTestBarrier.test_abort` 600s 超时 |
| `mp_forkserver` | `test_multiprocessing_forkserver`（4 子模块） | 673s | 1/4 通过，1 败 2 超时 | `test_threads` 过；`test_misc` 3 方法败；`test_manager` 因与 `test_large_pool` 并行触碰默认 96 进程上限导致 forkserver 报 `EAGAIN`、子进程持管道写端未退而在 `resource_tracker._stop_locked` 600s 超时（单跑 `-j1` 23s 82/82 全过）；`test_processes` 在 `WithProcessesTestBarrier.test_abort` 600s 超时 |
| `mp_spawn` | `test_multiprocessing_spawn`（4 子模块） | 674s | 1/4 通过，2 败 1 超时 | `test_threads` 过；`test_misc` 3 方法败；`test_manager` 因与 `test_large_pool` 并行触碰 96 进程上限在 `WithManagerTestBarrier.test_action` 报 `EAGAIN`（单跑 `-j1` 22s 82/82 全过）；`test_processes` 在 `WithProcessesTestBarrier.test_abort` 600s 超时 |

### 2. 分模块明细（含 `-j1` 补测排除 `WithProcessesTestBarrier` 的完整覆盖）

注：CPython 3.14 的 JUnit XML 对含 `subTest` 失败/错误的测试方法写入空 `<testcase />` 标签且按 subTest 累计 `failures`/`errors` 属性；下表按**测试方法**统计“通过 / 失败方法 / 跳过”，并在备注列出 subTest 展开数。

| 模块 | `-j2` 状态 | 补测口径（方法数：总 / 通过 / 败错 / 跳过） | 备注 |
| --- | --- | --- | --- |
| `test_pty` | 通过 | 6 / 6（含 1 xfail）/ 0 / 0 | tty 下 `test_openpty` 按 CPython `@expectedFailureIfStdinIsTTY` 报 xfail；非 tty（`< /dev/null`）6/6 全过 |
| `test_signal` | 失败 | 57 / 42 / 2 / 13 | 2 败：`test_itimer_virtual`、`test_itimer_prof` |
| `test_subprocess` | 通过 | 353 / 312 / 0 / 41 | 全过；1 条跳过因 `/proc/self/status` 缺 `SigIgn`（可小修） |
| `test_threading` | 失败 | 230 / 217 / 1 / 12（终端 13） | 1 败：`test_finalize_daemon_thread_hang`（无守卫 `import _testcapi`） |
| `test_multiprocessing_main_handling` | 通过 | 39 / 39 / 0 / 0 | 全过 |
| `test_concurrent_futures.*`（9 子模块） | 9/9 通过 | 394 / 373（含 5 xfail）/ 0 / 21（终端 22） | 全过 |
| `test_multiprocessing_fork.test_manager` | 通过 | 82 / 67 / 0 / 15 | 全过 |
| `test_multiprocessing_fork.test_threads` | 通过 | 110 / 76 / 0 / 34 | 全过 |
| `test_multiprocessing_fork.test_misc` | 失败 | 89 / 66 / 3 / 20 | 3 败方法：`test_large_pool`(96 进程上限)、`test_resource_tracker[shared_memory]`、`test_that_shared_memory_name_with_colons...`(2 subTest) |
| `test_multiprocessing_fork.test_processes` | 600s 超时 | 160 / 113 / 25（15 SharedMemory + 10 Barrier）/ 22 | 排除 `WithProcessesTestBarrier`（11 条中 `test_single_thread` 过、10 条死锁）后 149 条 19s 跑完：仅 `WithProcessesTestSharedMemory` 15 方法（8 错 + 7 subTest 方法含 28 错 2 败）败，其余全过 |
| `test_multiprocessing_forkserver.test_manager` | 600s 超时（`-j2` 邻损） | 82 / 67 / 0 / 15 | 单跑 `-j1` 23s 全过 |
| `test_multiprocessing_forkserver.test_threads` | 通过 | 110 / 76 / 0 / 34 | 全过 |
| `test_multiprocessing_forkserver.test_misc` | 失败 | 90 / 76 / 3 / 11 | 同 `fork.test_misc` |
| `test_multiprocessing_forkserver.test_processes` | 600s 超时 | 163 / 121 / 25（15 SharedMemory + 10 Barrier）/ 17 | 排除 `WithProcessesTestBarrier` 后 152 条 34s 跑完：仅 `WithProcessesTestSharedMemory` 15 方法败，其余全过 |
| `test_multiprocessing_spawn.test_manager` | 失败（`-j2` 邻损） | 82 / 67 / 0 / 15 | 单跑 `-j1` 22s 全过 |
| `test_multiprocessing_spawn.test_threads` | 通过 | 110 / 76 / 0 / 34 | 全过 |
| `test_multiprocessing_spawn.test_misc` | 失败 | 89 / 70 / 3 / 16 | 同 `fork.test_misc` |
| `test_multiprocessing_spawn.test_processes` | 600s 超时 | 163 / 115 / 25（15 SharedMemory + 10 Barrier）/ 23 | 排除 `WithProcessesTestBarrier` 后 152 条 41s 跑完：仅 `WithProcessesTestSharedMemory` 15 方法败，其余全过 |
| **合计（26 模块，单路完整展开）** | **16/26 `-j2` 直接通过** | **2399 / 1959（含 6 xfail）/ 87（含 30 Barrier 死锁）/ 353（XML；终端 355）** | 其中排除架构限制（`shm_open`/跨进程 `MAP_SHARED`）、默认 96 进程上限及缺 `_testcapi` 后，**仅 2 条失败 + 1 条跳过为内核可小修缺口** |

## 二、失败、超时与跳过归类

### 1. 全部失败与超时（87 个测试方法）

| 类别 | 方法数 | 具体项与根因 | 处置 |
| --- | ---: | --- | --- |
| **内核缺口（可小修）** | 2 | `test_signal.ItimerTest.{test_itimer_virtual,test_itimer_prof}`：`src/kernel/sys/signal.ts` 仅实现 `ITIMER_REAL`，对 `ITIMER_VIRTUAL`/`ITIMER_PROF` 直接返回 0 | **本次小修**：复用 `acct.ts` 现有 10ms CPU 采样节拍 |
| **架构固有限制：无跨进程共享内存（`shm_open` 返回 `ENOSYS`）** | 51 | `test_multiprocessing_{fork,forkserver,spawn}`：每组 `test_misc` 2 方法（`TestResourceTracker.test_resource_tracker[shared_memory]`、`TestSharedMemoryNames`）+ `test_processes` `WithProcessesTestSharedMemory` 15 方法 = 17 × 3。`tools/toolchain/patches/wali-musl-process-shared.patch` 有意令 `shm_open` 返回 `ENOSYS` | 不做（架构限制，写入 C 侧/已知差异） |
| **架构固有限制：无跨进程共享内存（`MAP_SHARED` 跨进程 Barrier 死锁）** | 30 | `test_multiprocessing_{fork,forkserver,spawn}.test_processes.WithProcessesTestBarrier` 10 × 3（`test_single_thread` 单进程通过，其余 10 条依赖跨进程 `MAP_SHARED` 同步，在 `Bunch.wait_for_finished()` 死等至 600s 超时） | 不做（架构限制，写入已知差异） |
| **不适用：盒默认进程上限 96** | 3 | `test_multiprocessing_{fork,forkserver,spawn}.test_misc.MiscTestCase.test_large_pool`（`multiprocessing.Pool(200)` 触发默认 96 进程上限报 `EAGAIN`；`-j2` 时还牵连同盒 `test_manager`） | 不适用（`docs/limits.md` 默认护栏） |
| **缺 `_testcapi`（`--disable-test-modules`）** | 1 | `test_threading.ThreadTests.test_finalize_daemon_thread_hang`（子进程直接 `import _testcapi`，测试未加守卫） | 交回 C 侧清单 |

### 2. 跳过归类（353 条 XML / 355 条终端）

| 大类 | 数目（XML） | 说明 |
| --- | ---: | --- |
| **内核缺口（可小修）** | **1** | `test_subprocess.POSIXProcessTestCase.test_restore_signals`（`SigIgn not found in /proc/self/status.`） |
| **缺 `_testcapi` / `_testinternalcapi`** | 15（终端 16） | `test_signal`(8)、`test_threading`(6，含 1 组 2-subTest)、`test_subprocess`(1) |
| **不适用（平台、构建、资源与根权限）** | 337（终端 338） | Windows/msvcrt/`_winapi` 专属、`_ctypes`/`sharedctypes` 有意未编、`start_method`/manager/threads 不适用分支、默认 root（`RLIMIT_NPROC`/`non-root`）、`walltime`/`cpu` 资源未开、32 位大内存（1.4G/2.7G）、无 `strace`、CPython 自身固定跳过 |

### 3. 慢项与偶发现象

- `test_subprocess.POSIXProcessTestCase.test_send_signal` 在基线 `-j2` 下耗时 30.08s（仍通过）；独立复现 15 次（含 0~0.2s 延迟）均为 0.10~0.32s。原因：`SIGINT` 恰在子进程 `write("x\n")` 返回后、进入 `time.sleep(30)` 的 `clock_nanosleep` 前经 `SYS_clock_gettime` 边界投递，CPython `signal_handler` 仅置 `tripped_signal` 而 `pysleep()` 在 `clock_nanosleep` 前未再调 `PyErr_CheckSignals()`，导致睡满 30s 后抛出 `KeyboardInterrupt`；属 CPython 固有预睡竞争窗口，非内核缺陷。
- 除上述 `WithProcessesTestBarrier` 功能性死锁外，其余 2369 条用例在单路下无异常超时（单模块最慢 `test_multiprocessing_spawn.test_processes` 40.7s、`test_concurrent_futures.test_process_pool` 39.8s）。原生对比基准待修复完成后在机器空闲时补测。

## 三、已完成修复（按类分提交）

### 修复 1：`feat:支持 ITIMER_VIRTUAL 与 ITIMER_PROF 间隔定时器`（`986afeec`）

- **改动文件**：`src/kernel/task.ts`、`src/kernel/sys/signal.ts`、`src/kernel/acct.ts`、`tests/integration/python-proc.test.ts`（涉及共用内核文件，独立提交）
- **做法**：在 `Process` 中增加轻量 `itimerVirtual`/`itimerProf` 字段，复用 `acct.ts` 现有 10ms CPU 采样节拍的 `enforce()` 检查用户态/总 CPU 时间并触发 `SIGVTALRM`/`SIGPROF`；`setitimer`/`getitimer` 校验 `which` 与负值参数（`EINVAL`），`fork` 清零、`execve` 保留；不触及任何系统调用热路径。
- **救回测试**：**+2**（`test_signal.ItimerTest.test_itimer_virtual`、`test_signal.ItimerTest.test_itimer_prof`，`test_signal` 57/57 全过，13 跳过；`ItimerTest` 连跑 10/10 全过）。
- **验证**：`npm run typecheck`、`tests/unit/{wall-clock,regress}.test.ts`（55/55）、`tests/integration/{python-proc,syscalls,sigpoll,limits}.test.ts`（61/61）全过。
- **`pack-dist` 体积**：`2,111,357` → `2,112,002` bytes（**+645 bytes**，sha256 `24e4c1d01615a1c869de57364fa65c3ae8c3b50f6c25ed7efb914c3c9dfab776`）。

### 修复 2：`feat:/proc/<pid>/status 输出 SigPnd/ShdPnd/SigBlk/SigIgn/SigCgt 信号掩码`（`c61f9be9`）

- **改动文件**：`src/kernel/fs/procfs.ts`、`tests/integration/python-proc.test.ts`（涉及共用内核文件，独立提交）
- **做法**：在 `/proc/<pid>/status` 与 `/proc/<pid>/task/<tid>/status` 按 Linux 16 位小写十六进制格式输出 `SigPnd`、`ShdPnd`、`SigBlk`、`SigIgn`、`SigCgt` 五行；不触及任何热路径。
- **救回测试**：**+1**（`test_subprocess.POSIXProcessTestCase.test_restore_signals`，由跳过转通过；`test_subprocess` 353 条 313 过 / 0 败 / 40 跳过）。
- **验证**：`npm run typecheck`、`tests/unit/{wall-clock,regress}.test.ts`（55/55）、`tests/integration/{python-proc,syscalls}.test.ts`（32/32）全过。
- **`pack-dist` 体积**：`2,112,002` → `2,112,408` bytes（**+406 bytes**，两项合计 **+1,051 bytes**，sha256 `b2239497a6524dc8641af92a99a0def7e724a51d56237197ab6c25b9788088cd`）。

## 四、待做收尾

1. 复测 `proc` 道全部 26 个模块（确认 0 回退与最终前后通过数）。
2. 在机器空闲时补充原生耗时对比基准，写全结果文档 `docs/compat/python-proc.md`。
3. rebase 到最新 `main`，用 `w11-regress/regress.sh` 跑按改动计划的完整工作站回归（含 Chromium、Firefox），更新最终报告并清理目录。
