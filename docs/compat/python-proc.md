# CPython 3.14.10 测试集兼容报告：proc 道

> 对应任务书：[docs/tasks/compat-python-tests.md](../tasks/compat-python-tests.md)（`proc` 道）。
> 测试环境：Node.js v22.23.5（宿主机 `taskset -c 0-15`）、程序包 `apps-sc2b.tgz`（CPython 3.14.10，`[Clang 23.1.4]`，`wasm32-linux-muslwali`，OpenSSL 3.5.9）。

## 一、范围与运行方式

### 1. 模块清单（共 26 项）

以盒内 `python3 -m test --list-tests`（全集 538 项）为准，`proc` 道展开为 26 个模块，与 `fs`、`net`、`rest` 互不相交：

- 基础进程与信号（5 项）：`test_pty`、`test_signal`、`test_subprocess`、`test_threading`、`test_multiprocessing_main_handling`
- `test_concurrent_futures`（9 项）：`test_as_completed`、`test_deadlock`、`test_future`、`test_init`、`test_interpreter_pool`、`test_process_pool`、`test_shutdown`、`test_thread_pool`、`test_wait`
- `test_multiprocessing_{fork,forkserver,spawn}`（12 项）：各自展开为 `test_manager`、`test_misc`、`test_processes`、`test_threads`

### 2. `Lib/test` 挂载与运行说明

沿用 [python-fs.md](python-fs.md) 与 [python-net.md](python-net.md) 做法：校验同版本 `Python-3.14.10.tar.xz` 的官方 SHA-256（`de414a57119abef52784d8993e341d53aed635fc2b05c2607d9f98a2c5b72032`），确认 `LICENSE` 为 **PSF License Version 2**，仅解压 `LICENSE` 与 `Lib/test` 至仓库外目录（不入库）；启动时以 `--copy <Lib/test>:/usr/lib/python3.14/test` 放进盒内 memfs，结果目录通过 `--mount <out>:/out` 落盒外。

因 `regrtest --fromfile` 会截断拆分子模块包名（见 [python-net.md](python-net.md) 第一节），命令行直接传入顶层模块名；为避免 `test_multiprocessing_*` 内 `WithProcessesTestBarrier` 600s 超时波及其他模块，基线按 5 批在独立 box 中运行（`-j2 --timeout 600`）：

```sh
# 批次 1：core（5 模块）
python3 -m test -j2 --timeout 600 --junit-xml /out/core.xml \
  test_pty test_signal test_subprocess test_threading test_multiprocessing_main_handling
# 批次 2：cf（9 子模块）
python3 -m test -j2 --timeout 600 --junit-xml /out/cf.xml test_concurrent_futures
# 批次 3–5：三组 multiprocessing（各 4 子模块）
python3 -m test -j2 --timeout 600 --junit-xml /out/mp_<m>.xml test_multiprocessing_<m>
```

运行中两处口径说明：
- **JUnit XML 与终端计数的差异**：
  1. CPython 3.14 的 `libregrtest` 对含 `subTest` 失败/错误的测试方法写出空 `<testcase />` 并在 `<testsuite>` 属性按 subTest 累计 `failures`/`errors`（涉及 `test_misc` 2 个方法、`test_processes` 7 个方法）。下表统一按**测试方法**统计（`通过 = 运行 − 失败方法 − 跳过方法`），避免把失败的 subTest 方法误计为通过，并在备注列出 subTest 展开数。
  2. 两处 `subTest` 跳过（`test_threading.SubinterpThreadingTests.test_daemon_threads_not_allowed` 与 `test_concurrent_futures.test_process_pool...test_shutdown_no_wait_max_tasks_gh119592`，各有 2 个 subTest 跳过）在终端计为 2 条跳过、在 JUnit XML 计为 1 个方法级 `<skipped>`，因此 XML 跳过总数比终端少 2。
- **`test_pty.PtyTest.test_openpty` 的 `xfail`**：当盒内 stdin 为 tty 时触发 CPython 自身的 `@expectedFailureIfStdinIsTTY`（5 pass + 1 xfail，测试结果为 OK）；当 stdin 非 tty（`< /dev/null`）时 6/6 直接通过。
- **`-j2` 同盒并行干扰**：`test_multiprocessing_{fork,forkserver,spawn}.test_misc.MiscTestCase.test_large_pool` 尝试 `Pool(200)`，瞬间打满盒默认 96 进程上限（[limits.md](../limits.md)），在 `-j2` 模式下波及同盒并行运行的 `test_manager`（`forkserver.test_manager` 因 forkserver 收到 `EAGAIN` 异常退出且残留子进程持管道写端而在 `resource_tracker._stop_locked` 等至 600s 超时；`spawn.test_manager` 在 `WithManagerTestBarrier.test_action` 报 `BlockingIOError: EAGAIN`）。单路 `-j1` 下三组 `test_manager` 均 22–23s **82/82 全过**。
- **`test_processes` 的完整摸底**：三组 `test_processes` 在原样运行中均在 `WithProcessesTestBarrier.test_abort` 死等至 600s 超时（无 XML 落盘），导致后续用例被截断。补测时使用 `regrtest` 自带过滤器 `-i 'WithProcessesTestBarrier*'`（不改任何 CPython 测试代码）跑完其余全部 149/152/152 条用例，并单独用 `-m '*test_single_thread*'` 核实 `WithProcessesTestBarrier.test_single_thread` 3/3 通过、其余 10 × 3 条跨进程 Barrier 死锁。

---

## 二、proc 道前后对照（全部 26 模块）

下表按**测试方法口径**列出全部 26 模块（含 `-j1` 补测展开的 `test_manager` 与 `test_processes`），其中 `xfail` 按 CPython 自身语义计入通过并在备注标出。

| 模块 | 基线（方法：总 / 通过 / 败错 / 跳过） | 修复后（方法：总 / 通过 / 败错 / 跳过） | 通过变化 | 备注 |
| --- | --- | --- | ---: | --- |
| `test_pty` | 6 / 6 / 0 / 0 | 6 / 6 / 0 / 0 | +0 | 全过（tty 下含 1 xfail；`< /dev/null` 下 6/6 直接过） |
| `test_signal` | 57 / 42 / 2 / 13 | **57 / 44 / 0 / 13** | **+2** | **全过**（修 `ITIMER_VIRTUAL`/`ITIMER_PROF`，清零 2 败） |
| `test_subprocess` | 353 / 312 / 0 / 41 | **353 / 313 / 0 / 40** | **+1** | **全过**（补 `/proc/<pid>/status` 信号掩码，跳过 → 通过 +1） |
| `test_threading` | 230 / 217 / 1 / 12 | 230 / 217 / 1 / 12 | +0 | 剩 1 败：`test_finalize_daemon_thread_hang`（无守卫 `import _testcapi`）；终端跳过 13 |
| `test_multiprocessing_main_handling` | 39 / 39 / 0 / 0 | 39 / 39 / 0 / 0 | +0 | 全过 |
| `test_concurrent_futures.test_as_completed` | 25 / 25 / 0 / 0 | 25 / 25 / 0 / 0 | +0 | 全过 |
| `test_concurrent_futures.test_deadlock` | 48 / 48 / 0 / 0 | 48 / 48 / 0 / 0 | +0 | 全过 |
| `test_concurrent_futures.test_future` | 20 / 20 / 0 / 0 | 20 / 20 / 0 / 0 | +0 | 全过 |
| `test_concurrent_futures.test_init` | 12 / 12 / 0 / 0 | 12 / 12 / 0 / 0 | +0 | 全过 |
| `test_concurrent_futures.test_interpreter_pool` | 45 / 42 / 0 / 3 | 45 / 42 / 0 / 3 | +0 | 全过（含 5 xfail：`scripts not supported`） |
| `test_concurrent_futures.test_process_pool` | 132 / 118 / 0 / 14 | 132 / 118 / 0 / 14 | +0 | 全过（终端跳过 15） |
| `test_concurrent_futures.test_shutdown` | 53 / 51 / 0 / 2 | 53 / 51 / 0 / 2 | +0 | 全过 |
| `test_concurrent_futures.test_thread_pool` | 26 / 24 / 0 / 2 | 26 / 24 / 0 / 2 | +0 | 全过 |
| `test_concurrent_futures.test_wait` | 33 / 33 / 0 / 0 | 33 / 33 / 0 / 0 | +0 | 全过 |
| `test_multiprocessing_fork.test_manager` | 82 / 67 / 0 / 15 | 82 / 67 / 0 / 15 | +0 | 全过 |
| `test_multiprocessing_fork.test_threads` | 110 / 76 / 0 / 34 | 110 / 76 / 0 / 34 | +0 | 全过 |
| `test_multiprocessing_fork.test_misc` | 89 / 66 / 3 / 20 | 89 / 66 / 3 / 20 | +0 | 3 败方法（3 fail + 1 err subTest）：`test_large_pool`(1) + `shared_memory`(2) |
| `test_multiprocessing_fork.test_processes` | 160 / 113 / 25 / 22 | 160 / 113 / 25 / 22 | +0 | 原样 600s 超时；展开后 15 `SharedMemory`（36 err + 2 fail subTest）+ 10 跨进程 `Barrier` 死锁，其余全过 |
| `test_multiprocessing_forkserver.test_manager` | 82 / 67 / 0 / 15 | 82 / 67 / 0 / 15 | +0 | 单路 `-j1` 全过（`-j2` 受同行 `test_large_pool` 96 进程上限波及超时） |
| `test_multiprocessing_forkserver.test_threads` | 110 / 76 / 0 / 34 | 110 / 76 / 0 / 34 | +0 | 全过 |
| `test_multiprocessing_forkserver.test_misc` | 90 / 76 / 3 / 11 | 90 / 76 / 3 / 11 | +0 | 同 `fork.test_misc` |
| `test_multiprocessing_forkserver.test_processes` | 163 / 121 / 25 / 17 | 163 / 121 / 25 / 17 | +0 | 同 `fork.test_processes` |
| `test_multiprocessing_spawn.test_manager` | 82 / 67 / 0 / 15 | 82 / 67 / 0 / 15 | +0 | 单路 `-j1` 全过（`-j2` 受同行 `test_large_pool` 波及报 1 `EAGAIN` 错误） |
| `test_multiprocessing_spawn.test_threads` | 110 / 76 / 0 / 34 | 110 / 76 / 0 / 34 | +0 | 全过 |
| `test_multiprocessing_spawn.test_misc` | 89 / 70 / 3 / 16 | 89 / 70 / 3 / 16 | +0 | 同 `fork.test_misc` |
| `test_multiprocessing_spawn.test_processes` | 163 / 115 / 25 / 23 | 163 / 115 / 25 / 23 | +0 | 同 `fork.test_processes` |
| **合计（26 模块，单路完整展开）** | **2409 / 1979 / 87 / 343**（18/26 模块单路全过） | **2409 / 1982 / 85 / 342**（**19/26 模块单路全过**） | **+3** | 消除 2 条内核失败 + 1 条内核跳过，**0 回退**；剩余 85 败方法全部为既定架构限制（无跨进程共享内存 81）、96 进程上限（3）与缺 `_testcapi`（1）；终端跳过 345 → 344 |

---

## 三、本次修复清单（TypeScript 内核）

每类修复单独提交，均附带回归测试（[tests/integration/python-proc.test.ts](../../tests/integration/python-proc.test.ts)，第 3 项另有 [tests/programs/itimer.c](../../tests/programs/itimer.c)）并与原生 Linux 核对语义：

| 序号 | 提交说明 | 涉及文件 | 救回测试 | `pack-dist` 字节变化（相对 `8e319470`） |
| ---: | --- | --- | --- | ---: |
| 1 | `feat:支持 ITIMER_VIRTUAL 与 ITIMER_PROF 间隔定时器` | `src/kernel/task.ts`、`src/kernel/sys/signal.ts`、`src/kernel/acct.ts`、`tests/integration/python-proc.test.ts` | **+2**（`test_signal.ItimerTest.{test_itimer_virtual,test_itimer_prof}`，`test_signal` 全过） | `+685 B`（`2,111,994 → 2,112,679`） |
| 2 | `feat:/proc/<pid>/status 输出 SigPnd/ShdPnd/SigBlk/SigIgn/SigCgt 信号掩码` | `src/kernel/fs/procfs.ts`、`tests/integration/python-proc.test.ts` | **+1**（`test_subprocess.POSIXProcessTestCase.test_restore_signals`，跳过 → 通过） | `+352 B`（`2,112,679 → 2,113,031`） |
| 3 | 审查后补修：`setitimer` 按 Linux 的 `timeval_valid` 校验（`tv_sec` 为负、`tv_usec` 不在 [0, 999999] 时 `EINVAL`）；CPU 定时器不早到（设定时把距上一节拍的时间算作已用）；周期从上一次到期点往后推（不再每周期丢最多一个节拍）；`status` 补 `SigQ` | `src/runtime/wali/syscalls.ts`、`src/kernel/acct.ts`、`src/kernel/sys/signal.ts`、`src/kernel/fs/procfs.ts`、`tests/programs/itimer.c`、`tests/integration/{syscalls,sigpoll,python-proc}.test.ts` | +0（CPython 用例不涉及；改前 25 ms 周期每 CPU 秒 31 次、Linux 39 次，5 ms 的一次性定时器最早 0.19 ms 就到期） | `+480 B`（本机构建，`2,113,059 → 2,113,539`） |

> **共享内核文件变动提示**：未新增 `kcalls.ts` 编号；第 1、2 项仅触及 `src/kernel/task.ts`、`src/kernel/sys/signal.ts`、`src/kernel/acct.ts`、`src/kernel/fs/procfs.ts`，第 3 项另改 `src/runtime/wali/syscalls.ts` 的 `SYS_setitimer`（只在这个调用里多两次比较），均为局部增量改动，未修改系统调用热路径。第 1、2 项合计压缩发布包体积仅增 **+1,037 B**（`dist/h5box.js`、`dist/agent.js`、`dist/process.worker.js`、`dist/lite.worker.js` 均为 0 字节变化；第 3 项未压缩的 `kernel.worker.js` +294 B、`process.worker.js` +103 B）。
>
> **精度与已知差异**：`ITIMER_VIRTUAL`/`ITIMER_PROF` 由 `acct.ts` 的 10 ms 采样节拍驱动，晚到最多一个节拍（节拍迟到时更晚，单次最多记 2 秒），不早到，周期不漂移；CPU 时间按墙钟记，负载高时按真正用掉的 CPU 看比 Linux 早到。详见 [limits.md](../limits.md)“CPU 时间：采样”。`/proc/<pid>/status` 的 `SigQ` 数的是同一真实用户各进程、线程挂起的信号（盒里信号不排队，每个挂起位算一个），上限是 `RLIMIT_SIGPENDING`。

---

## 四、剩余失败、超时与全部跳过归类计数（修复后）

### 1. 剩余失败与超时（85 个方法）

| 类别 | 方法数 | 涉及模块与根因 |
| --- | ---: | --- |
| **架构固有限制：无跨进程共享内存（`shm_open` 返回 `ENOSYS`）** | 51 | `test_multiprocessing_{fork,forkserver,spawn}`：每组 `test_misc` 2 方法 + `test_processes.WithProcessesTestSharedMemory` 15 方法（17 × 3）。`tools/toolchain/patches/wali-musl-process-shared.patch` 有意让 `shm_open` 返回 `ENOSYS` |
| **架构固有限制：无跨进程共享内存（`MAP_SHARED` 跨进程 Barrier 死锁）** | 30 | `test_multiprocessing_{fork,forkserver,spawn}.test_processes.WithProcessesTestBarrier` 10 × 3（`test_single_thread` 通过，其余 10 条因 `Barrier` 与测试辅助类 `_DummyList` 依赖 `MAP_SHARED` 共享计数而在 `Bunch.wait_for_finished()` 死等至 600s 超时） |
| **不适用：盒默认进程上限 96** | 3 | `test_multiprocessing_{fork,forkserver,spawn}.test_misc.MiscTestCase.test_large_pool`（`Pool(200)` 触发盒默认 96 进程上限报 `EAGAIN`） |
| **缺 `_testcapi`（`--disable-test-modules`）** | 1 | `test_threading.ThreadTests.test_finalize_daemon_thread_hang`（子进程无守卫 `import _testcapi`） |
| **合计** | **85** | 无剩余可小修的 TypeScript 内核缺口 |

### 2. 全部跳过归类（修复后：342 条 XML / 344 条终端）

| 大类 | 细分类 | 数目（XML） | 涉及模块与说明 |
| --- | --- | ---: | --- |
| **不适用**（327） | `multiprocessing` / `concurrent.futures` 启动方式与模式无关分支 | 172 | `test_multiprocessing_*`：`test_threads`(84)、`test_manager`(33)、`test_misc`(32)、`test_processes`(11) 中 `not appropriate for threads/manager/fork/spawn`、`forkserver specific`、`avoids redundant testing` 等；`test_concurrent_futures`：`Incompatible with fork` / `not applicable`(12，终端 13) |
| | 缺 `_ctypes` / `multiprocessing.sharedctypes`（构建有意裁剪） | 68 | `test_threading`(2)、`test_multiprocessing_*`：`test_manager`(12)、`test_threads`(12)、`test_processes`(42) |
| | Windows 专属 | 42 | `test_subprocess`(32：Windows 28、`msvcrt` 2、`_winapi` 2)、`test_signal`(4)、`test_concurrent_futures`(3)、`test_multiprocessing_*.test_misc`(3) |
| | 测试资源未开（`walltime` / `cpu`） | 30 | `test_signal`(1)、`test_subprocess`(2)、`test_concurrent_futures`(6)、`test_multiprocessing_*`(21：`test_threads` 6、`test_misc` 6、`test_processes` 9) |
| | 盒内默认 root（无非 root 账户） | 8 | `test_threading`(1：`RLIMIT_NPROC`)、`test_subprocess`(1：`RLIMIT_NPROC`)、`test_multiprocessing_*.test_misc`(6：`test needs non-root account`) |
| | 其他平台 / 32 位大内存 / 外部工具 / 固定跳过 | 7 | `test_threading`(3：2.7G/1.4G 内存 2、`Condition._recursion_count` 1)、`test_subprocess`(4：`setreuid`/`setregid` 可用降级分支 2、缺 `strace` 1、Ubuntu 泄漏固定跳过 1) |
| **缺 `_testcapi` / `_testinternalcapi`**（15） | `--disable-test-modules` | 15 | `test_signal`(8)、`test_threading`(6，终端 7 含 1 组 2-subTest)、`test_subprocess`(1：`W_STOPCODE`) |
| **合计（XML）** | | **342** | （终端 344；不适用 327 + 缺 `_testcapi` 15 = 342） |

---

## 五、剩下的每条问题（非“不适用”项逐行清单）

### 1. 剩余失败 / 超时（非“不适用”共 82 方法；另 3 条 `test_large_pool` 属 96 进程上限不适用）

- **`test_threading.ThreadTests.test_finalize_daemon_thread_hang`**（1 条，缺 `_testcapi`）：子进程直接执行 `import _testcapi` 未加守卫，报 `ModuleNotFoundError: No module named '_testcapi'`。
- **`test_multiprocessing_{fork,forkserver,spawn}.test_misc.TestResourceTracker.test_resource_tracker[rtype='shared_memory']`**（3 条，架构限制 / `shm_open` `ENOSYS`）：子进程 `SharedMemory(create=True)` 失败退出，父进程读空名调用 `shm_unlink('')` 报 `EINVAL`。
- **`test_multiprocessing_{fork,forkserver,spawn}.test_misc.TestSharedMemoryNames.test_that_shared_memory_name_with_colons_has_no_resource_tracker_errors`**（3 条，各 2 subTest，架构限制 / `shm_open` `ENOSYS`）：`SharedMemory(create=True, size=100, name=...)` 报 `[Errno 38] Function not implemented`。
- **`test_multiprocessing_{fork,forkserver,spawn}.test_processes.WithProcessesTestSharedMemory`**（15 × 3 = 45 方法，含 7 个 subTest 方法展开 36 err + 2 fail/组，架构限制 / `shm_open` `ENOSYS`）：`test_shared_memory_ShareableList_basics`、`test_shared_memory_ShareableList_pickling`、`test_shared_memory_ShareableList_pickling_dead_object`、`test_shared_memory_SharedMemoryManager_basics`、`test_shared_memory_SharedMemoryManager_reuses_resource_tracker`、`test_shared_memory_SharedMemoryServer_ignores_sigint`、`test_shared_memory_across_processes`、`test_shared_memory_basics`、`test_shared_memory_cleaned_after_process_termination`、`test_shared_memory_name_with_embedded_null`、`test_shared_memory_pickle_unpickle`、`test_shared_memory_pickle_unpickle_dead_object`、`test_shared_memory_recreate`、`test_shared_memory_tracking`、`test_shared_memory_untracking`。
- **`test_multiprocessing_{fork,forkserver,spawn}.test_processes.WithProcessesTestBarrier`**（10 × 3 = 30 方法，架构限制 / 跨进程 `MAP_SHARED` 不共享导致 600s 超时）：`test_abort`、`test_abort_and_reset`、`test_action`、`test_barrier`、`test_barrier_10`、`test_default_timeout`、`test_reset`、`test_thousand`、`test_timeout`、`test_wait_return`。

### 2. 缺 `_testcapi` / `_testinternalcapi` 导致跳过（15 条 XML / 16 条终端）

- `test_signal.WakeupSignalTests.{test_pending,test_signum,test_wakeup_fd_during,test_wakeup_fd_early,test_wakeup_write_error}`、`WakeupSocketSignalTests.{test_send_error,test_socket,test_warn_on_full_buffer}`（8 条）
- `test_threading`：`SubinterpThreadingTests.test_daemon_threads_not_allowed`（2 subTest）、`ThreadJoinOnShutdown.{test_reinit_tls_after_fork,test_threads_join_2}`、`ThreadTests.{test_daemon_param_value,test_frame_tstate_tracing,test_finalize_runnning_thread}`（6 方法，终端 7 条）
- `test_subprocess.POSIXProcessTestCase.test_wait_returncode`（1 条：`need _testcapi.W_STOPCODE`）

---

## 六、交回主会话的 C 侧、架构限制与大改清单

### 1. `--disable-test-modules` 缺少 `_testcapi` / `_testinternalcapi`（影响 1 条失败 + 15 条跳过）

- **现象**：与 [python-fs.md](python-fs.md) 第六节第 4 项、[python-net.md](python-net.md) 第六节第 2 项一致。`tools/toolchain/build-python.sh` 启用 `--disable-test-modules`，未编译 `_testcapi` 与 `_testinternalcapi`；`test_threading.ThreadTests.test_finalize_daemon_thread_hang` 未做守卫直接 `import _testcapi` 导致失败。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c 'import _testcapi'
  # ModuleNotFoundError: No module named '\''_testcapi'\''
  ```
- **判断**：维持默认程序包不带测试扩展以控制体积；若需跑满测试集可另做可选镜像层。

### 2. 进程间不共享内存（`shm_open` 返回 `ENOSYS`、跨进程 `MAP_SHARED` 不可同步；影响 51 条 `shared_memory` 失败 + 30 条 `Barrier` 死锁）

- **现象**：
  1. `multiprocessing.shared_memory` 调用 `_posixshmem.shm_open()` 直接返回 `OSError(38, 'Function not implemented')`（`tools/toolchain/patches/wali-musl-process-shared.patch` 有意设计）。
  2. `multiprocessing.Barrier`（进程模式）与测试辅助类 `_DummyList` 通过 `multiprocessing.heap.BufferWrapper` 使用 `mmap(MAP_SHARED)` 在父子进程间共享计数器；因 h5box 每个 Wasm 进程持独立线性内存副本，子进程写入父进程不可见，导致 `Bunch.wait_for_finished()` 死等至超时（[toolchain.md](../toolchain.md#python) `multiprocessing` 一条已记明）。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c '
  from multiprocessing import shared_memory
  shared_memory.SharedMemory(create=True, size=64)
  '
  # OSError: [Errno 38] Function not implemented: '\''/psm_...'\''
  ```
- **判断**：属 WebAssembly 进程隔离模型的架构固有限制（非 TypeScript 小改可解；若要支持跨进程共享内存须改变所有进程独立线性内存架构或经内核代理页级同步，改动极大且冲击性能与隔离模型），**不做**。注意 `multiprocessing.Manager().Barrier()` 与多线程 `Barrier`、`Pool`、`Queue`、`Lock`、`Semaphore`、`Event`、`Condition`、`Pipe` 均正常工作。

### 3. 要大改、本次未做的项

除上述“跨进程共享内存”架构限制外，**无**其他需大改才能修通的 `proc` 道失败项。

---

## 七、性能对比与慢项分析（机器空闲实测）

### 1. 改前 vs 改后热路径对照（`4ea2e6d8` vs 修复后，交替 5 轮，机器空闲）

两项修复均未进入系统调用热路径（`ITIMER_VIRTUAL`/`ITIMER_PROF` 仅在 `acct.ts` 现有 10ms 采样节拍中对每个进程增加两次 `deadline > 0` 比较，直接量 `enforce()`（假内核、真 `Process` 对象、9 轮中位数）每节拍每进程多约 0.5–2 ns，256 个进程时每节拍多约 0.4 µs，节拍本身 22–87 µs；第 3 项不改这条路径；`/proc/<pid>/status` 仅在读取 procfs 时执行，每次多约 1 µs）。交替 5 轮盒内 `os.fork() + _exit() + waitpid()` × 30：

| 版本 | 5 轮耗时（ms） | 中位数（ms） |
| --- | --- | ---: |
| 改前（`4ea2e6d8`） | 189.6 / 198.0 / 174.3 / 180.2 / 170.9 | **180.2** |
| 改后（两项修复后） | 183.2 / 173.3 / 185.3 / 185.9 / 185.2 | **185.2**（范围重叠，无退化） |

### 2. 原生 Linux vs 盒内 proc 操作耗时倍数（3 轮中位数，机器空闲）

对比宿主机原生 `/usr/bin/python3`（3.12.3）与盒内 `python3`（3.14.10，均 `taskset -c 0-15`）：

| 场景 | 原生中位数（ms） | 盒内中位数（ms） | 倍数（盒/原生） | 归类与说明 |
| --- | ---: | ---: | ---: | --- |
| `subprocess.run(['python3', '-c', 'pass'])` × 10 | 87.2 | 328.8 | **3.8×** | 常规 Wasm 与解释器启动区间（< 5×） |
| `multiprocessing.Pool(2)`（`spawn`）`map(20)` | 28.1 | 143.3 | **5.1×** | 略超 5×：进程 Worker 派发 + Wasm 实例化 |
| `multiprocessing.Pool(2)`（`forkserver`）`map(20)` | 32.7 | 218.4 | **6.7×** | 首次拉起 forkserver + 无硬件 COW 的线性内存复制与 Asyncify |
| `ThreadPoolExecutor(4)` `map(100)` | 2.2 | 20.3 | **9.2×** | 线程创建成本放大（同下） |
| `os.fork() + _exit() + waitpid()` × 30 | 15.4 | 176.0 | **11.4×** | 约 5.9 ms/次：无硬件 COW，需 Asyncify 展开/恢复栈并整块复制已写线性内存（见 [process-start.md](../process-start.md)） |
| `multiprocessing.Pool(2)`（`fork`）`map(20)` | 7.3 | 100.1 | **13.7×** | 同上 |
| `threading.Thread` start+join × 50 | 3.7 | 144.0 | **38.9×** | 约 2.9 ms/线程（对比 Linux `clone()` ~74 µs）：每条线程需从 Worker 池分派宿主 `worker_threads` 并实例化 Wasm 模块，属 Worker 线程模型固有成本，无法小改消除 |

---

## 八、偶发与稳定性说明

- **`test_subprocess.POSIXProcessTestCase.test_send_signal`**：基线 `-j2` 中出现一次 30.08s 耗时（仍通过），随后空闲下连测 15 次（含 0–0.2s 延迟）与修复后复测均为 0.10–0.32s。原因为 `SIGINT` 恰在子进程 `write("x\n")` 返回后、进入 `time.sleep(30)` 的 `clock_nanosleep` 前于 `SYS_clock_gettime` 边界投递，CPython 信号处理器仅置 `tripped_signal` 而 `pysleep()` 在进入睡眠前未再调 `PyErr_CheckSignals()`，导致睡满 30s 后再抛出 `KeyboardInterrupt`；属 CPython 固有预睡竞争窗口，非内核缺陷。
- **`test_signal.ItimerTest`**：修复后连续压测 10 轮 **10/10 全过**（每轮 2.3s）。
- **`test_multiprocessing_{forkserver,spawn}.test_manager` 在 `-j2` 下的邻损**：同盒并行运行 `test_misc.test_large_pool`（`Pool(200)`）触碰 96 进程上限导致邻居报 `EAGAIN`，单路运行 100% 稳定通过（3/3 均 82/82 全过）。
- `tests/integration/python-proc.test.ts` 覆盖两类修复经 Python 可达的行为（含 `task/<tid>/status` 读该线程的掩码、`SigQ` 的位置），并校验运行期间无任何 `fatal:` 或 `unimplemented import` 日志；Python 构造不出的非法 `timeval`、不早到与周期由 `tests/programs/itimer.c` 测（只断言下限与按 CPU 时间计数，负载高时也稳定）。
