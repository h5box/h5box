# jspi-threads：用 JSPI 的栈取代“一个线程一个 Worker”的实验

调研报告在 [docs/jspi-threads.md](../../docs/jspi-threads.md)，这里只说每个脚本量什么、怎么跑。都不进产品、不进回归；
结果是本机（4 核 15 GB 的云端容器）单次运行的量级数字，两遍之间同一个数能差三四成。

| 文件 | 量什么 | 怎么跑 |
| --- | --- | --- |
| `micro-bench.mjs`（模块 `micro-wat.mjs`） | E1：JSPI 的原语：普通导入与 `Suspending` 导入、挂起在已兑现的 Promise 与等一个任务、`promising` 调用、并存的挂起栈（建、恢复、每条占多少内存、能有多少）、两条栈互相叫醒、递归深度、栈上有 JS 帧时、异常进挂起的栈、循环头检查的三种写法与按计数切时间片 | `node prototypes/jspi-threads/micro-bench.mjs [--node] [--chromium] [--browser firefox\|webkit] [--quick] [--json 文件]` |
| `worker-cost.mjs` | E2：一个 Worker 的代价：起一个、同时起 16 个、阻塞着的每个占多少内存和线程、两个 Worker 经共享内存互相叫醒 | `node prototypes/jspi-threads/worker-cost.mjs [--browser firefox\|webkit] [--json 文件]` |
| `uni/uni.mjs` | E3 的原型：内核的源码不改，进程 Worker 换成同一线程里的 `UniWorker`，每个线程一条 JSPI 的栈 | 被下面几个脚本用 |
| `uni/fuel.mjs` | 把预处理过的程序里循环头的“读信号字”改成“计数”，给算个不停的线程切时间片 | 被下面几个脚本用 |
| `uni/register.mjs` | 预加载：让这个 Node 进程里的每个内核都跑在原型上，仓库自己的测试原样跑 | `NODE_OPTIONS="--import=$PWD/prototypes/jspi-threads/uni/register.mjs" node --test --test-concurrency=1 tests/integration/basic.test.ts` |
| `uni/tally.mjs` | 比两份 TAP 报告：现有方式下过的用例，原型上哪些不过 | `node prototypes/jspi-threads/uni/tally.mjs <workers.tap> <uni.tap>` |
| `uni/bench.mjs`（`uni/web-kernel.mjs`、`uni/cpu-wat.mjs`、`uni/node.mjs`） | E3 的对照：同一批程序在“每线程一个 Worker”与“全在内核线程”两种方式下，Node 与浏览器（隔离的页面、不隔离的页面） | `node prototypes/jspi-threads/uni/bench.mjs [--node] [--chromium] [--browser firefox\|webkit] [--reps N] [--json 文件]` |
| `uni/slice-cost.mjs` | 计数加时间片比现在的读信号字贵多少（几个会算的程序） | `node prototypes/jspi-threads/uni/slice-cost.mjs [--reps N]` |

- Node 的部分要 `WebAssembly.Suspending`：Node 24.20 起默认有（本机用预装的 `/opt/node24/bin/node`，24.22.3）；仓库平时用的 Node 22 没有，
  脚本在那里跳过 Node 的部分。浏览器用 Playwright 自带的（本机只有 Chromium 158）；`--browser` 是给工作站补量 Firefox、WebKit 用的。
- 整套集成测试的对照（报告 4.2）：

  ```bash
  node --test --test-concurrency=1 --test-reporter=tap --test-reporter-destination=workers.tap "tests/integration/*.test.ts"
  ```

  ```bash
  UNI_CACHE=/tmp/uni-cache NODE_OPTIONS="--import=$PWD/prototypes/jspi-threads/uni/register.mjs" /opt/node24/bin/node --test --test-concurrency=1 --test-timeout=150000 --test-skip-pattern="wait instruction" --test-skip-pattern="spinning in a loop of a library" --test-reporter=tap --test-reporter-destination=uni.tap "tests/integration/*.test.ts"
  ```

  跳过的两条在原型上只会把测试进程永远堵住（报告第 6 节第 3 条），不跳就得手工杀。
- 开关（环境变量）：`UNI_FUEL=0` 不改循环头（没有时间片：不做系统调用的循环会让整个 box 停住）；`UNI_CACHE=<目录>` 把改写过的程序
  按摘要存下来，测试进程之间共用；`UNI_DIRECT=0` 每次内核调用都经通道的编解码（不按引用直调）；`UNI_PIPES=0` 不给管道补“能当场完成
  就同步返回”；`UNI_DEBUG=1` 打印每次等待、重跑与线程异常结束的原因。

## 原型做了什么、没做什么

做了：内核调用在内核线程里直接交给内核（按引用给处理函数，或者经通道给 `Kernel.dispatch`），当场有结果就不等；没有结果时挂起这条栈，
内核答复（`SyscallServer.respond`，原型挂了钩子）、线程被杀或来了信号时恢复。`src/runtime/wali` 的适配函数是围绕“阻塞的调用”写的同步
代码，原样不动：某次内核调用还没有结果时离开适配函数，导入等到结果后把适配函数从头再跑一遍，已经做过的调用从日志里重放。futex、
`nanosleep` 这几个不经内核就等的另写了异步的。信号处理函数、线程入口、`_start` 都经 `WebAssembly.promising` 调。fork（Asyncify 展开、
内核复制内存、子进程倒带）、execve、setjmp/longjmp、线程、信号、动态装载、进程 Worker 复用的那套协议（`ready`、RELEASED）都照原样走。

没做（报告里各有说明）：JavaScript 可执行文件（Node.js 运行时）；库里循环的时间片与 `h5box.call_side`；`memory.atomic.wait` 指令；
CPU 时间的记账；导入前面的 Wasm 垫片（每次调用都付了“必挂起”的钱）；不隔离的页面上把内存改成不共享的（不隔离也建得出共享的
`WebAssembly.Memory`，原型就用它）；`KernelOptions.stats`。重放依赖适配函数“除了内核调用之外没有别的会变的输入、不吞异常、收尾时不再
调内核”，撞上的三处各打了补丁；正式做要把适配层改成能挂起的写法（报告第 7 节）。
