# AsyncLocalStorage 与异步上下文（box 里的 Node.js）

box 里的 Node 程序跑在浏览器的 JavaScript 引擎上，`AsyncLocalStorage`（以及它依赖的 `AsyncResource`、`executionAsyncResource` 一类）要靠运行时自己把“当前的异步上下文”从发起异步操作的代码带到继续它的代码。本文说明做法、验证、代价与限制。

## 一句话结论

- 每个 store 跟着自己的那条执行线走：`await`（含 `try`/`catch`/`finally`、`for await`、嵌套、异步箭头函数）、Promise 的 `then`/`catch`/`finally`、`setTimeout`/`setInterval`/`setImmediate`、`process.nextTick`、`queueMicrotask`、`EventEmitterAsyncResource`、流（含 Node 自己的 `Readable.from`、`stream/promises`）、fs 回调与 `fs.promises`、HTTP（含 keep-alive 复用的套接字）与 HTTP/2、`eval` 与 `new Function` 编译的代码、ES 模块的顶层 await，与原生 Node 的结果相同。
- Node 自己的 `test-async-local-storage-*`：12 个过 9 个（之前 5 个），剩下 3 个要 `global.gc` 或宿主 V8 不支持的 `using` 语法；相关的 9 个（AsyncResource、EventEmitterAsyncResource、`--async-context-frame` 开关、http2 与流里的 AsyncLocalStorage）全过（之前 6 个）。
- Next.js 16：`next dev --webpack` 与 `next build --webpack` + `next start` 都渲染出页面，读请求的服务器组件与路由处理函数在并发请求下各拿各的请求头与 Cookie（见 [node-addons.md](node-addons.md#nextjs)）。
- 代价：程序启动在这台机器 ±10% 的噪声之内（Vite 构建 +2%、加载 Vite +3…5%、Babel −8…+10%、npm 持平）；纯 `await` 循环同样在噪声内；用着 store 的 `then` 长链慢一倍多（每个反应约 0.25 µs），落到一个 Next.js 请求上约 10–30 µs，占请求时间 0.3%–0.4%。数字与测法见“代价”。

## Node 怎么做，box 为什么要自己做

Node 24 起默认 `--async-context-frame`：当前上下文是一个“帧”（AsyncLocalStorage 到 store 的映射），存在 V8 的 continuation-preserved embedder data 里。V8 在建 promise 反应（`then`、`await`）时记下它、运行反应时设回；lib 自己在定时器、`nextTick`、`queueMicrotask`、`AsyncResource`、未处理的 rejection、流的 `finished` 里捕获与恢复帧；C++ 的每个 AsyncWrap（套接字、文件请求、HTTP 解析器……）在创建时记下帧，回调时设回。

浏览器引擎不把这份数据、也不把 PromiseHook 交给页面里的代码。TC39 的 `AsyncContext` 提案若由引擎实现，本可替代下文的 `await` 改写；运行时没有为它写能力检测，原因有二：没有引擎发布它（Chromium 153、Node 22 宿主上 `typeof AsyncContext` 都是 `undefined`，Firefox、WebKit 也没有）；它只有作用域式的 `Variable.run(value, fn)`，而 Node 的帧是命令式地设的（`enterWith`，lib 在回调前后的“设、恢复”），`async_context_frame` 绑定的 get/set 搭不到它上面——要用它得改写 lib 里所有设帧的地方。引擎发布后再评估。

## 做法

运行时自己保存当前帧（`src/nodejs/asynccontext.ts`），并在四处把它带过去：

1. **lib 的那一半**：`internalBinding('async_context_frame')` 读写这个变量，`--async-context-frame` 照 Node 24 默认打开。lib 的 AsyncLocalStorage、AsyncResource、定时器、`nextTick`、`queueMicrotask` 于是照 Node 自己的代码捕获与恢复帧。
2. **Promise 的反应**：`Promise.prototype.then`（`catch`、`finally` 调它）把回调包成“在调用 `then` 时的帧里运行”。Node 的 primordials 在启动时拿走的是这个包装版，lib 的反应因此也带帧；`Promise.prototype.then` 本身在第一次设帧之前仍是引擎原版（原版有快速路径），之后换成包装版。
3. **`await`**：程序的代码在编译前用运行时已有的 acorn 改写（`src/nodejs/bindings/awaits.ts`），CommonJS 模块、ES 模块、vm 的脚本、`new Function` 的函数体、直接 `eval` 的代码（`eval(x)` 改成 `eval(__h5box_eval(x, …))`，仍是直接 eval；webpack 的 `eval-source-map` 靠它，Next dev 用的就是）都是：

   ```js
   await X
   // 改写为（只在原处加字，不增删换行）
   __h5box_ac.r(await (__h5box_t = X, __h5box_a = __h5box_ac.c(), __h5box_t), __h5box_a, __h5box_a = __h5box_t = void 0)
   ```

   `c()` 在 X 求值之后记下帧（与 V8 一样在 await 那一刻：`enterWith` 的已知局限因此也一样），`r()` 在函数带着值恢复时设回。被 reject 的 await 从 `catch`/`finally` 恢复：同一函数里守着 await 的 `try`，其 `catch`、`finally` 开头加一句“刚才的 await 抛了就设回”；`for await` 在循环前记下帧，每轮开头和循环后设回。局部变量声明在函数体开头（指令之后），表达式体的异步箭头函数变成 `{let …; return 体}`（带着体的括号）。不含 `await` 的函数不看，文件里没有 `await` 的不解析。只需改写 await 的脚本，其编辑按源码（两个 53 位哈希加长度）存在 `$TMPDIR/h5box-awaits-<运行时文件的大小与时间>/`（`src/nodejs/bindings/awaitcache.ts`），worker 线程与之后的进程直接取用，不再加载 acorn。
   Node 自己的 lib/（含 undici、acorn 等 deps）在**构建运行时**时用同样的改写处理一次（`tools/nodejs/build.mjs`）：lib 的异步函数（`Readable.from`、`stream/promises` 的 pipeline……）在 await 之后会调程序的代码。镜像自带的 npm 不改写：它的进程里不跑程序的代码，没有帧可言，省下的是 npm 启动时解析它的约 1 MB 带 `await` 的代码。
4. **事件循环与绑定**：循环的每个回调（文件请求、套接字可读可写、DNS、子进程、信号……）在注册它时的帧里运行，对应 AsyncWrap 在创建时记下帧。lib 会复用的对象照 Node 各自的 AsyncWrap：HTTP 解析器的回调在 `initialize()` 时的帧里运行（keep-alive 套接字上的第二个请求用自己的帧），HTTP/2 流的读、trailers、关闭在流创建时的帧里运行。async_hooks 的 destroy 钩子（`queueDestroyAsyncId`、`registerDestroyHook`）也补上了。

在第一次设帧之前（多数程序从不用 AsyncLocalStorage），2 与 4 什么也不做，改写后的 `await` 只是多两次函数调用。

## 栈与源码位置

改写不增删换行，行号总是程序自己的；列号的移动按文件、按行记下（`src/nodejs/edits.ts`），栈追踪给出程序自己的列：V8 里包住 lib 设的 `Error.prepareStackTrace`，给每个 CallSite 换上原列；Firefox、WebKit 由运行时的栈层（`src/nodejs/stack.ts`）解析时换。加进去的文字算作它所在的位置，所以 `await` 抛出时的异步帧（`at async g (…)`）指向 `await` 本身，与原生 Node 一字不差；`eval` 的代码按它的 `//# sourceURL` 记。浏览器开发者工具里看到的是改写后的源码（同一行里多出 `__h5box_ac…`），按行下断点照常。

## 验证

- `tests/integration/nodejs-async-context.test.ts`（盒内；期望值与原生 Node 22 的输出核对过，`async-context-cases.ts`）：两路请求同时跑上面“一句话结论”的每一种延续，各自看到自己的 store；`enterWith` 在 await 前后的语义；Node 的流；ES 模块顶层 await；CommonJS 与 ES 模块里经过改写的 `await` 抛出的栈，行列与原生相同。Next.js 16（`nextjs` 夹具，无网络）：dev 与 build+start 三个页面，两路并发请求各拿各的 `headers()`、`cookies()`。
- `tests/unit/nodejs-async-context.test.ts`（宿主）：改写的各种形式在 vm 上下文里跑、恢复的帧、行数不变、列号映射与 V8 对原代码报的相同。
- Next 16.4.6 的 node_modules 与本仓库的 node_modules（含各测试夹具与 Node 源码包）里 3899 个含 `await` 的文件改写后再解析，除 21 个用 `using` 的 Node 测试文件（宿主 V8 不认）外全部通过，行数不变。
- Node 自己的测试（`run-node-tests.mjs`，v26.13.1，Node.js 宿主，3 路并行）：

  | 测试 | 之前 | 之后 |
  |---|---|---|
  | `test-async-local-storage-*`（12） | 5/7 | 9/3（`global.gc` 2，`using` 1） |
  | 相关 9 个：`test-async-hooks-asyncresource-constructor`、`-run-in-async-scope-*`（2）、`test-asyncresource-bind`、`test-eventemitter-asyncresource`、`test-http2-async-local-storage`、`test-internal-async-context-frame-{disable,enabled}`、`test-stream-finished-async-local-storage` | 6/3 | 9/0 |
  | 默认 19 个领域（1930 个） | — | 1604/293/33；这 293 个在改动前的运行时上同样失败（逐个对照） |

## 代价

测法：同一台机器（4 核），`bin/h5box.mjs` 在 Node 22 宿主上（V8，与 Chromium 同一引擎）跑，每次一个新 box（临时目录是空的：改写缓存只在进程内的线程之间、同一次运行里命中），改动前（`8c2b6ac` 的运行时，同一镜像）与改动后交替先后，取 7 次的中位数；时间是进程从启动到退出（`performance.now()`），内存是跑 box 的宿主进程的峰值 RSS（内核加运行时，噪声约 ±10 MiB）。依赖树：在 box 里 `npm install vite@8 @babel/core @babel/preset-env`（142 个包，rolldown 的 wasm32-wasi 绑定）。这台机器上同一场景两轮之间差到 ±10%，所以另列最终版本三轮的范围。

| 场景 | 之前 | 之后 | 变化 | 三轮的范围 |
|---|---|---|---|---|
| `node -e 0` | 43 ms，355 MiB | 39 ms，354 MiB | 持平 | −9%…−3% |
| `npm --version` | 288 ms，373 MiB | 281 ms，375 MiB | 持平 | −18%…−2% |
| `npm ls`（142 个包） | 896 ms，402 MiB | 928 ms，402 MiB | +4% | −9%…+4%（不跳过 npm 时 +28%、+15 MiB） |
| Babel：`@babel/preset-env` 转一段代码（CommonJS） | 1116 ms，435 MiB | 1224 ms，438 MiB | +10% | −8%…+10% |
| `import('vite')` | 1001 ms，509 MiB | 1048 ms，505 MiB | +5% | +3%…+5% |
| `vite build`（三个文件的项目） | 1529 ms，567 MiB | 1554 ms，582 MiB | +2% | +2%（未缓存改写结果时 +9%…+12%） |

改写的时间几乎全在解析：npm 的 `npm ls` 加载 533 个文件，93 个含 `await`（985 KiB），acorn 冷启动解析约 210 ms；ES 模块原本就为 import/export 解析，多出的只有走一遍语法树（Vite 与 rolldown 的 2.6 MiB 约 20 ms，跳过不含 `await` 的函数之前约 37 ms）。

await 密集的微基准（先以同样的规模预热，进程内取 5 次最好，7 个进程的中位数）：

```js
async function f(n) { let s = 0; for (let i = 0; i < n; i++) s += await i; return s; }                    // n = 300 万
async function g(n) { let s = 0; for (let i = 0; i < n; i++) { try { s += await Promise.resolve(i); } catch { s = -1; } } return s; }
function h(n) { let p = Promise.resolve(0); for (let i = 0; i < n; i++) p = p.then((v) => v + 1); return p; } // n = 100 万
```


| | 之前 | 之后 | 三轮的范围 |
|---|---|---|---|
| `await` | 141 ms | 153 ms（+9%） | −1%…+9% |
| `try` 里的 `await` | 145 ms | 166 ms（+14%） | −4%…+14% |
| `then` 链 | 222 ms | 262 ms（+18%） | −9%…+18% |
| 在 `als.run()` 里：`await` | 147 ms | 144 ms | −4%…+17% |
| 在 `als.run()` 里：`try` 里的 `await` | 133 ms | 149 ms（+12%） | +10%…+18% |
| 在 `als.run()` 里：`then` 链 | 199 ms | 450 ms（+126%） | +114%…+126% |

（“之前”的 `als.run()` 那几行并不传递 store，只是同样的代码。）不用 store 时的差别在这台机器的噪声里（每个 `await` 至多多几 ns）；用着 store 时每个 `then` 反应多一个闭包，约 0.25 µs，引擎不帮忙就省不掉。

放到真实请求里：数了 nextjs 夹具 `next build --webpack` 之后 `next start` 的每个请求里带着帧的 `then` 反应与 `await` 恢复（一个计数版的运行时，各页先请求 5 次，再连续 30 次取平均；延迟是宿主 `box.fetch` 的中位数）：

| 请求 | `then` 反应 | `await` 恢复 | 按每个反应 0.25 µs 计 | 请求延迟 | 占比 |
|---|---|---|---|---|---|
| 静态页 `/` | 34 | 55 | 9 µs | 2.5 ms | 0.4% |
| 路由处理函数（读 `cookies()`、`headers()`） | 40 | 61 | 10 µs | 3.9 ms | 0.3% |
| 动态页（20 个各读一次请求头与 Cookie 的异步服务器组件） | 119 | 193 | 30 µs | 8.0 ms | 0.4% |

`await` 恢复每次只多几 ns，合起来不到 1 µs。上表 +114%…+126% 那一行是整段只做 `then` 的极端情形；一般的服务器请求里这部分不到千分之五。

做过的缓解：`Promise.prototype.then` 在第一次设帧之前保持原版（`then` 链由 +37% 回到持平）；npm 不改写（`npm ls` 由 +28% 回到持平）；跳过不含 `await` 的函数；lib/ 在构建时改写；**缓存脚本的改写结果**：rolldown 的 Wasm 绑定在主线程和两个 worker 线程里各加载一遍 `@napi-rs/wasm-runtime`（4 个含 `await` 的文件，102 KiB），每个线程都是新的运行时、要冷启动 acorn，加载由约 210 ms 变成约 260 ms，缓存命中后回到约 210 ms。没做的：**只改写程序第一次用 AsyncLocalStorage 之后加载的模块**——用 store 的模块往往在它要用的库之后才加载（或它自己就是触发的那个，编译时还没触发），这些库里的 `await` 不改写就会在别的请求的帧里继续，代价换不来正确。

## 已知限制

- 运行时没有经手编译的代码不改写：间接 `eval`（`(0, eval)(s)`）、`AsyncFunction` 构造器（`Object.getPrototypeOf(async function () {}).constructor`）；`await using` 在作用域结束时的隐式 await 也不改写。这些代码在 await 之后继续于当时的任意帧。
- 运行时自己不认识的回调来源（宿主直接调进来的函数）在当时的帧里运行，而不是注册时的。
- 微任务之间不清帧：没改写的代码（上一条）从 await 恢复时看到的是上一个任务留下的帧，Node 里则是它自己的。
- 浏览器开发者工具显示改写后的源码；列号在栈追踪里映射回去，在“源代码”面板里不映射。
- `test-async-local-storage-run-scope`（`using`）、`-http-parser-leak` 与 `-weak-asyncwrap-leak`（`global.gc`）不过：前者是宿主 V8 的语法，后两者要 V8 的调试开关。
