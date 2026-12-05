# 任务报告：CPython proc 道兼容测试（交付）

- 分支：`task/compat-python-proc`（已 rebase 到最新 `main` `8e319470`）
- 结果文档：`docs/compat/python-proc.md`
- 回归测试：`tests/integration/python-proc.test.ts`
- 待答提问：无
- 程序包：`apps-sc2b.tgz`（CPython 3.14.10，`[Clang 23.1.4]`，`wasm32-linux-muslwali`）
- CPython 3.14.10 源码包（PSF License Version 2）：仅解压至仓库外目录用于运行测试，未入库，交付前已删除源码目录。

## 一、完成了什么

1. **基线采集（全道 26 模块）**：在盒内按 5 批运行 `-j2 --timeout 600` 基线，并对 `-j2` 中受同行 `test_large_pool`（200 进程）96 进程上限波及的 `test_manager` 与因 `WithProcessesTestBarrier` 600s 超时截断的 3 组 `test_processes` 补做 `-j1 -v` 完整摸底，覆盖全部 **2,409 个测试方法**。
2. **全量归类**：逐条核实全部 87 个失败/超时方法与 343 条 XML 跳过（终端 345 条），精准区分内核可小修项、架构固有限制（无跨进程共享内存）、96 进程上限、缺 `_testcapi` 与不适用项。
3. **两类小而准的内核修复**（独立提交、均附 `tests/integration/python-proc.test.ts` 回归测试并与原生 Linux 核对语义）：
   - 修复 1（`9aa4b372`）：`feat:支持 ITIMER_VIRTUAL 与 ITIMER_PROF 间隔定时器`（`src/kernel/task.ts`、`src/kernel/sys/signal.ts`、`src/kernel/acct.ts`）——复用 `acct.ts` 现有 10ms CPU 采样节拍触发 `SIGVTALRM`/`SIGPROF`，`setitimer`/`getitimer` 校验 `which` 与负值参数（`EINVAL`），`fork` 清零、`execve` 保留。**救回 `test_signal` 2 条失败**（`test_signal` 57/57 清零全过）。
   - 修复 2（`c1227506`）：`feat:/proc/<pid>/status 输出 SigPnd/ShdPnd/SigBlk/SigIgn/SigCgt 信号掩码`（`src/kernel/fs/procfs.ts`）——按 Linux 16 位小写十六进制格式输出进程/线程信号掩码。**救回 `test_subprocess.POSIXProcessTestCase.test_restore_signals` 1 条跳过转通过**。
4. **全道复测、空闲性能对照与工作站 Docker 回归**：复测全部 26 个模块 **0 回退**，在 `with-lock.mjs` 队列空闲时完成改前/改后 5 轮中位数验证及原生 vs 盒内 proc 耗时倍数测量；rebase 到最新 `main`（`8e319470`）后通过 `w11-regress/regress.sh` 跑完按改动计划的全部 5 道回归。

## 二、前后通过数与数字表

### 1. 全道 26 模块通过汇总（按测试方法口径，单路完整展开）

| 范围 | 改前（总 / 通过 / 败错 / 跳过 XML） | 改后（总 / 通过 / 败错 / 跳过 XML） | 变化 |
| --- | --- | --- | ---: |
| `core`（5 模块：`test_pty`/`signal`/`subprocess`/`threading`/`mp_main_handling`） | 685 / 616 / 3 / 66 | **685 / 619 / 1 / 65** | **+3**（`test_signal` +2、`test_subprocess` +1） |
| `test_concurrent_futures`（9 子模块） | 394 / 373 / 0 / 21 | 394 / 373 / 0 / 21 | +0（9/9 全过） |
| `test_multiprocessing_{fork,forkserver,spawn}`（12 子模块） | 1330 / 990 / 84 / 256 | 1330 / 990 / 84 / 256 | +0（`manager`/`threads` 6/6 全过；81 败为无跨进程共享内存、3 败为 96 进程上限） |
| **合计（26 模块）** | **2409 / 1979 / 87 / 343**（18/26 全过） | **2409 / 1982 / 85 / 342**（**19/26 全过**） | **+3**（终端跳过 345 → 344；0 回退） |

> 注：以上通过数含 6 条 CPython `@expectedFailure`（`test_pty` 在 tty 下的 `test_openpty` 1 条，非 tty `< /dev/null` 下直接通过；`test_concurrent_futures.test_interpreter_pool` 5 条 `scripts not supported`）。分模块完整明细见 `docs/compat/python-proc.md`。

### 2. 发布包体积变化（`npm run build && node scripts/pack-dist.mjs`，基于 rebase 后最新 `main` `8e319470`）

| 节点 | 提交 | `h5box-dist-0.8.0.tar.gz` 字节数 | 相对上一步 | 累计增量 | SHA-256 |
| --- | --- | ---: | ---: | ---: | --- |
| 基线（`win/main`） | `8e319470` | 2,111,994 | — | — | `9d6e9917dfe2cc8f12dcf72034a518a7cd4755101714515194cc3ce7d0dcc09d` |
| 修复 1（`ITIMER_VIRTUAL`/`PROF`） | `9aa4b372` | 2,112,679 | **+685 B** | +685 B | `6bf4a120a826db65965f01c7843c13f2761e7b5cf7aaef950422647eb675d7f2` |
| 修复 2（`/proc/<pid>/status` 掩码） | `c1227506` | 2,113,031 | **+352 B** | **+1,037 B** | `ad520c6d0c8226ee237860e7a87c216b8dc4df122d5a03ba7640378d24634db9` |

（rebase 前基于 `4ea2e6d8` 实测：`2,111,357 → 2,112,002 (+645 B) → 2,112,408 (+406 B)`，合计 `+1,051 B`。所有前端/Worker 首屏包 `h5box.js`/`agent.js`/`process.worker.js`/`lite.worker.js` 均 0 字节变化，远低于 2.5 MiB 上限。）

### 3. 性能对照与慢项倍数（`with-lock.mjs --list` 为空，机器空闲实测）

- **改前 vs 改后 5 轮交替**（盒内 `os.fork() + _exit() + waitpid()` × 30；两项修复均不进入系统调用热路径）：
  - 改前（`4ea2e6d8`）：`189.6 / 198.0 / 174.3 / 180.2 / 170.9 ms`，中位数 **180.2 ms**
  - 改后：`183.2 / 173.3 / 185.3 / 185.9 / 185.2 ms`，中位数 **185.2 ms**（区间完全重叠，无退化）
- **比原生慢 5 倍以上的 proc 场景**（原生 Python 3.12.3 vs 盒内 Python 3.14.10，各 3 轮中位数）：
  - `subprocess.run(['python3', '-c', 'pass'])` × 10：`87.2 ms → 328.8 ms`（**3.8×**，未超 5×）
  - `multiprocessing.Pool(2)`（`spawn`）`map(20)`：`28.1 ms → 143.3 ms`（**5.1×**）
  - `multiprocessing.Pool(2)`（`forkserver`）`map(20)`：`32.7 ms → 218.4 ms`（**6.7×**）
  - `ThreadPoolExecutor(4)` `map(100)`：`2.2 ms → 20.3 ms`（**9.2×**）
  - `os.fork() + _exit() + waitpid()` × 30：`15.4 ms → 176.0 ms`（**11.4×**，无硬件 COW + Asyncify 栈展开）
  - `multiprocessing.Pool(2)`（`fork`）`map(20)`：`7.3 ms → 100.1 ms`（**13.7×**）
  - `threading.Thread` start+join × 50：`3.7 ms → 144.0 ms`（**38.9×**，每条 OS 线程对应宿主 `worker_threads` 派发与 Wasm 实例化，属模型固有开销，无法小改消除）

## 三、各验收项命令与关键输出

1. **类型检查 & 单元护栏**：
   - 命令：`npm run typecheck`、`node --test tests/unit/wall-clock.test.ts tests/unit/regress.test.ts`
   - 输出：`tsc --noEmit` 退出 0；`tests 55, pass 55, fail 0`。
2. **新增回归测试与相关集成测试**：
   - 命令：`node --test --test-concurrency=1 tests/integration/python-proc.test.ts tests/integration/syscalls.test.ts tests/integration/sigpoll.test.ts tests/integration/limits.test.ts`
   - 输出：`tests 61, pass 61, fail 0`（含修复 2 追加用例后 `python-proc.test.ts` + `syscalls.test.ts` `tests 32, pass 32, fail 0`）。
3. **修复针对性验证与压测**：
   - `python3 -m test -v test_signal`：`Ran 57 tests in 14.383s — OK (skipped=13)`；`ItimerTest` 连跑 10 轮 `10/10` 全过（每轮 `2.3s`）。
   - `python3 -m test -v test_subprocess -m test_restore_signals`：`Ran 1 test in 0.064s — OK`；全模块 `test_subprocess`：`Total tests: run=353 skipped=40 — Result: SUCCESS`。
4. **全道复测**：
   - `core`（`-j2`）：`Total tests: run=685 failures=1 skipped=66`（`4/5` 通过，仅剩 `test_threading.test_finalize_daemon_thread_hang` 缺 `_testcapi`）。
   - `cf`（`-j2`）：`All 9 tests OK. Total tests: run=394 skipped=22`。
   - `mp_{fork,forkserver,spawn}`：`test_manager`/`test_threads` 6/6 全过；`test_misc` 仅剩既定 3 方法；`test_processes`（排除 10 条跨进程 Barrier 死锁）`test_single_thread` 3/3 过，仅剩 `WithProcessesTestSharedMemory` 15 方法 × 3。
5. **工作站 Docker 回归（rebase 到 `8e319470` 后按改动计划）**：
   - 命令：`./regress.sh upload/w63-py-proc-src-a7688391.tar.gz <sha256> --plan-file upload/w63-py-proc-plan-a7688391.json --lane typecheck,unit,integration,e2e:chromium,e2e:firefox --timeout 2400`
   - 结果目录：`~/h5box-toolchain/w11-regress/results/w63-py-proc-src-a7688391-1205-094555`（上传文件已清理）
   - 关键输出：
     ```text
     lane                    passed  failed  skipped  groups skipped     time  result
     typecheck                    1       0        0               0    1.3 s  ok
     unit                       383       0        0               0     15 s  ok (5 jobs)
     integration               1518       0        3               1    475 s  ok (4 jobs)
     e2e:chromium               526       1        2               0    536 s  FAILED (2 shards, chromium 153.0.8010.12)
     e2e:firefox                466       0       56               0    339 s  ok (3 shards, firefox 155.0)
     ```
   - `e2e:chromium` 唯一失败：`99-display-pywebview.mjs: pywebview desktop app end-to-end (cross-site frame mode)`（`Error: frame: window closed: timed out (last=false)`）。核对 `docs/testing.md` 第 541–544 行：该步为当前主干已知失败（`8cc291b`、`defbff3`、`eee39d9`、`42db2d2` 连续四轮门槛均同为 `526/1` 且唯一失败完全相同）；本次新增的 2 条集成回归测试全部通过（`integration` 1516 → 1518/0）。

## 四、交回主会话的 C 侧清单与架构限制（要大改、未做）

1. **C 侧 / 构建清单**：
   - **`--disable-test-modules` 缺少 `_testcapi` / `_testinternalcapi`**：影响 1 条失败（`test_threading.ThreadTests.test_finalize_daemon_thread_hang` 无守卫 `import _testcapi`）+ 15 条跳过（`test_signal` 8、`test_threading` 6/终端 7、`test_subprocess` 1）。建议维持默认程序包不带以控体积。
   - **`wali-musl` `shm_open` 返回 `ENOSYS`**（`tools/toolchain/patches/wali-musl-process-shared.patch` 有意设计）：影响 51 个方法（`test_multiprocessing_{fork,forkserver,spawn}` 的 `test_misc` 2 × 3 + `test_processes.WithProcessesTestSharedMemory` 15 × 3）。属无跨进程共享内存的既定设计。
2. **要大改 / 架构固有限制（未做）**：
   - **跨进程共享内存（`shm_open` + 跨进程 `MAP_SHARED`）**：
     - 现象：51 条 `shared_memory` 测试报 `ENOSYS`，30 条 `WithProcessesTestBarrier` 测试（10 × 3）因 `multiprocessing.Barrier` 与 `_DummyList` 依赖 `MAP_SHARED` 跨进程同步计数而在 `Bunch.wait_for_finished()` 死等至 600s 超时。
     - 根因：h5box 中每个 Wasm 进程持独立线性内存，进程间不共享内存（`MAP_SHARED` 仅维护各自副本），`wali-musl` 有意让 `shm_open` 返回 `ENOSYS`。
     - 要改哪里与规模：需重构内存管理模型或引入跨 Worker 共享页/代理页同步子系统（跨 `src/kernel/mm.ts`、`src/runtime/`、`src/wasm/` 与 `wali-musl`），改动极大且动摇进程隔离边界与热路径性能，按“大改不做、体积与性能优先”不做。
3. **不适用归类汇总**：
   - 失败 3 条：`test_multiprocessing_{fork,forkserver,spawn}.test_misc.MiscTestCase.test_large_pool`（`Pool(200)` 超过盒默认 96 进程上限）。
   - 跳过 327 条（XML；终端 328 条）：启动方式/模式无关分支 172、缺 `_ctypes`/`sharedctypes` 68、Windows 专属 42、`walltime`/`cpu` 资源未开 30、盒内默认 root 8、其他平台/大内存/缺 `strace`/固定跳过 7。
4. **没查清的与偶发**：
   - 没查清的：**无**。
   - 偶发/已知项：
     - `test_subprocess.POSIXProcessTestCase.test_send_signal` 基线 `-j2` 偶现 1 次 30.08s（仍通过），实测复现确认系 CPython `time.sleep` 预睡 `SIGINT` 窗口（空闲 15 次复现与复测均 0.10–0.32s）。
     - `-j2` 下 `test_multiprocessing_{forkserver,spawn}.test_manager` 被同盒并行的 `test_large_pool` 打满 96 进程上限波及；单路 `-j1` 3/3 均 82/82 稳定通过。
     - 工作站回归 `e2e:chromium` `99-display-pywebview` 跨站 frame 关窗口超时（主干 `42db2d2` 已知失败，与本次改动无关）。

## 五、共享文件变动与工作站残留

- **共用内核文件**：`src/kernel/task.ts`、`src/kernel/sys/signal.ts`、`src/kernel/acct.ts`（修复 1，单独提交 `9aa4b372`）；`src/kernel/fs/procfs.ts`（修复 2，单独提交 `c1227506`）。未改 `kcalls.ts`、`abi.ts`、`src/runtime/`、`src/nodejs/`、`tools/release/`、`.github/`。
- **工作站目录保留（`~/h5box-toolchain/w63-py-proc/`）**：已清理 `repo/node_modules`、`repo/demo/apps`、`repo/dist`、`repo/demo/dist`、`repo/demo/rootfs*.h5img`、`py-src` 及临时脚本，仅保留 `repo/`（干净 git 检出）与 `out/`（基线/复测 JUnit XML、日志与 `bench-idle.log`）；`w11-regress/upload/w63-py-proc-*` 已删除；回归结果留存于 `~/h5box-toolchain/w11-regress/results/w63-py-proc-src-a7688391-1205-094555`。
