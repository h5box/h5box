# AGENTS.md（src/nodejs：实验性的 Node.js 运行时）

## 项目导航
- 简介：box 里的 `/usr/bin/node`。Node 发布版的 `lib/`（不改）跑在 Worker 的 JS 引擎上，本目录
  实现其下的 `internalBinding()`，全部落到内核调用。设计与评估见 `docs/architecture.md` 的
  “Node.js（原型）”。
- 入口：`main.ts`（JS 可执行文件的程序）→ `bootstrap.ts`（per-context、realm、bootstrap、主脚本、
  事件循环）；worker 线程走同一入口，先等创建它的线程经内核转来的 `ThreadStart`
  （`bindings/worker.ts`）。
- 构建：`node tools/nodejs/build.mjs` → `demo/apps/node.jsexe`（不入库，固定 Node v26.13.1 源码包）
  和 `npm.tar.gz`（同一发布版的 npm，镜像用）。文件 = 程序 + `//h5box:data` 行 + Node 的 lib/
  （数据，引擎不解析，`lib.ts` 建索引；公共内置模块的条目头带尾调用的位置；有原生库时它是最后一条）；两个产物都逐字节可复现。
  大而少有进程用的内置模块（`lib.ts` 的 `LIB_FILES`，现在只有 amaro）各成一个文件（`node-amaro.js`，头部带自己的许可），
  镜像放 `$PREFIX/lib/h5box/`（不在 require 的路径上），第一次要时才读（`libSource`）；没有它跑 `.ts` 报 `ERR_NO_TYPESCRIPT`。
  启动用不到的绑定模块（`lazy.ts` 的 `LAZY_MODULES` 表）不进程序：build.mjs 把它们连同只有它们用的代码打成 CommonJS
  模块放在数据段最前（`h5box:module/<名>`），绑定第一次被要时经同一个 `compile` 编译；它们用到的程序自己的模块由
  构建交给它们（`H5BOX_MAIN_MODULES`）。程序自己引用了表里的模块，构建就报错。
- 调用栈：`stack.ts` 让 Firefox、WebKit 里的 `err.stack`、`Error.captureStackTrace`、`prepareStackTrace`
  与 V8 同形（V8 里什么都不装）；设计与取舍见 architecture.md“与 V8 相容的调用栈”。
- 替身：`standins.cjs`（三张表，不打进产物）由 `tools/mkrootfs.mjs` 装进镜像的 `/usr/lib/h5box/`：
  缺的平台包在全局文件夹 `/usr/lib/node/<名>` 有同名小包；加载时抛错的文件由 `bindings/modules.ts`
  换成替身的导出；可执行文件由 `bootstrap.ts` 给每个 Node 进程设变量（进程自己的优先）。替代品
  首次用到时由盒内 npm 装进 `~/.cache/h5box/standins`。设计见 architecture.md“原生依赖的替身”。
- 原生插件（`docs/node-addons.md`：调研表、各包状态）：npm 选中的 wasm32 平台包 → 替身（含 napi-rs 未列入的
  wasm32-wasi 包、`instead` 整个替换、`wrap` 包住导出、`explain` 只说明如 node-gyp）→ `process.dlopen`（`addons.ts`：
  Wasm 的 Node-API 插件经 emnapi 加载，机器码报原因与替代）。emnapi 由 build.mjs 打成 `internal/deps/emnapi`。
- 调试：程序在浏览器开发者工具里按路径下断点（`//# sourceURL`）；`node:inspector` 能加载、说明不可用，
  `--inspect-brk` 让入口模块带 debugger 重编（`bindings/inspector.ts`）。
- 异步上下文（`docs/node-async-context.md`）：`asynccontext.ts` 存当前帧（`async_context_frame` 绑定）、包
  `then`、给改写后的 await 的钩子；`bindings/awaits.ts` 编译前改写程序的 await（lib/ 的在 build.mjs 改写），
  `edits.ts` 不增删换行并记列号映射；循环与绑定的回调在注册或 AsyncWrap 创建时的帧里跑。
- 原生库：`tools/toolchain/build-node-native.sh`（在工具链镜像里跑）→ `demo/apps/node-native.wasmlib`
  （Mbed TLS + Brotli + zstd + nghttp2 + SQLite），build.mjs 找到就嵌进 node.jsexe 并在文件头注明。没有它照常
  构建：crypto 只剩哈希、KDF、随机数，没有 TLS、Brotli、zstd、HTTP/2 和 node:sqlite，相关测试靠 `nodeHasNative()` 跳过。
- node:sqlite（`docs/node-sqlite.md`）：`bindings/sqlite.ts` 照 node_sqlite.cc，原生库导出 `sq_*`；
  better-sqlite3 由替身的 `betterSqlite3Addon` 落到 `DatabaseSync`（内部符号 `h5box.sqlite.internals`）。
- 核心验证命令：单元 `node --test tests/unit/nodejs*.test.ts`；集成 `node --test --test-concurrency=1`
  跑 `tests/integration/nodejs*.test.ts`（基本、workers、tls、zlib、wasi、vite、frontend、dgram、dns、stack、
  http2 含 gRPC、addons、async-context 含 Next.js、web（同刻定时器间排空）、sqlite；要 `demo/apps/node.jsexe`，缺则跳过）；浏览器
  `STEPS='nodejs|node-|vite|tailwind' npm run test:e2e`（`50-nodejs` 到 `66-tailwind` 十个文件）；盒内 Node
  工程的公共辅助在 `tests/integration/node-apps.ts`；对真实 registry 的七个模板与真实的 HTTP/2 站点在
  `tests/e2e/demo-smoke.mjs`（手工）；Node 自己的测试 `node tools/nodejs/run-node-tests.mjs`（默认 2 路、
  每进程 1 GiB 堆，很吃内存；`--areas wasi` 跑 test/wasi）；数字 `tests/e2e/nodejs-bench.mjs` 等。
- 夹具：wasi 的测试程序取自 Node 源码包的缓存；npm 工程用 `node tools/nodejs/fetch-fixtures.mjs`
  取（`tests/fixtures/` 下各工程钉版本，清单在脚本的文件头），缺了
  相关测试自己跳过；`packedFixture()` 把夹具装下的全部包打成 tarball，由盒内的最小 registry（`REGISTRY`）提供。

## 项目目录树
```text
src/nodejs/
├── main.ts / bootstrap.ts  启动：取宿主原语、建 process 对象、跑 Node 的 bootstrap 与主脚本
├── host.ts                 取下宿主的 Web 原语后删掉非 ECMAScript 全局
├── lib.ts                  Node lib/ 的源码：文件尾部的数据段切片，按需编译
├── lazy.ts                 启动用不到的绑定模块（LAZY_MODULES）：第一次用到时编译
│                           禁：在程序里直接 import 表里的模块（要经 lazy()），也别手写个别的例外
│                           禁：手改 lib/（build.mjs 只做机械变换：esbuild 降级、await 改写），缺的在绑定里补
├── stack.ts                非 V8 引擎里与 V8 相容的调用栈：解析引擎的栈、CallSite、内置模块的编译
├── asynccontext.ts         AsyncLocalStorage 的帧：绑定、带帧的 then、改写后 await 的钩子
├── edits.ts                原处改写源码（不增删换行）与列号映射，栈追踪据此给原列
├── sys.ts                  内核调用：同步调用；可取消的异步 wait_events
├── loop.ts                 libuv 式事件循环：timers / pending / poll / check / close
├── cli.ts                  node 命令行与 NODE_OPTIONS → options 绑定、主脚本选择
├── runtime.ts / uv.ts      共享状态与类型；libuv 错误码
├── standins.cjs            原生 npm 依赖的替身（装进镜像，不进产物）
└── bindings/               internalBinding 的实现。禁：引用全局的 TextDecoder、performance 等（Node 会替换它们），
    │                       宿主的原语只经 Host 或在模块加载时捕获
    ├── core、buffer、fs、stream、process、url、modules、esm（活绑定、全局文件夹回退、eval 钩子）
    ├── awaits、awaitcache、blob   编译时改写 await、改写结果按源码缓存；内存里的 Blob（可克隆）
    ├── icu                 TextDecoder 与 transcode 交给宿主的解码器；字符宽度
    ├── http_parser         llhttp（取自 undici 自带的 Wasm）
    ├── http2               http2 与 stream_pipe：照 node_http2.cc；nghttp2 在原生库（h2_*，回调 h2cb_*）
    ├── wasi                node:wasi 的 WASI 类：uvwasi 的表与路径；46 个函数在 src/shared/wasi.ts
    ├── worker、messaging、serdes、histogram   worker_threads、端口与通道、V8 序列化格式
    ├── native              原生库的加载器：实例化、WALI 垫片、内存拷入拷出；导出 nt_/br_/zs_/h2_/sq_*
    ├── mbedtls、der、keys、asym、x509、crypto   密码学：PSA 常量、DER/PEM、密钥、证书
    ├── tls                 SecureContext、根证书、TLSWrap（接管下层句柄的 onread）
    ├── cares、udp          自写的 DNS 客户端（UDP，截断转 TCP）；dgram 的 udp_wrap 与地址解析
    ├── zlib、nativezlib、brotli、zstd   pako 的 deflate/gzip；原生库的两种流共用 nativezlib
    ├── addons              process.dlopen：Wasm 的 Node-API 插件（emnapi），机器码报原因
    ├── sqlite、diagnostics  node:sqlite（照 node_sqlite.cc，SQLite 在原生库）；原生诊断通道的订阅计数
    └── inspector           node:inspector 能加载、说明不可用；--inspect-brk 的入口重编
```

## 项目架构图
```mermaid
flowchart TB
  lib["Node lib/（数据段，按需编译）"] --> ib["internalBinding（bindings/*）"]
  ib --> loop["loop.ts：epoll、定时器、信号、端口消息"]
  ib --> sys["sys.ts：kcall（SAB 通道）"]
  loop --> sys
  sys --> kernel["内核：fs、socket、spawn(230)、wait_events(231)、thread_create(240)、thread_kill(241)"]
  ib --> native["native.ts → 原生库（一个 Wasm 实例）：Mbed TLS、Brotli、zstd、nghttp2、SQLite"]
  ib --> addons["addons.ts：process.dlopen → emnapi（internal/deps/emnapi）+ node:wasi → 插件的 Wasm 实例"]
  addons -. "机器码：说明与替代" .-> standins["/usr/lib/h5box/standins.cjs（替身清单）"]
  prog["程序代码：CJS、ESM、vm、Function、eval"] -- "编译前改写 await" --> ac["asynccontext.ts：当前帧"]
  ib --> ac
  loop -. "回调在注册时的帧里跑" .-> ac
  ib --> msg["messaging.ts：每方向一个共享环加溢出区；SAB、端口与放不下的走宿主 MessagePort"]
  msg --> serdes["serdes.ts：V8 的值序列化格式（v8.serialize 也用它）"]
  msg -. "唤醒表：每线程一个字" .- loop
  kernel -- "relay：线程间转交 MessagePort / SAB" --> thread["另一个 worker 线程（同一进程）"]
```

## 项目文档
- `docs/architecture.md` 的“Node.js（原型）”：设计、能做什么、证据（Node 测试通过率、真实程序、
  对真实站点的验证、数字）、TLS 与原生库两小节、缺口与估算。
- `docs/toolchain.md`：原生库的构建（版本、sha256、命令、体积）。
- `docs/node-addons.md`：原生插件的调研表、机制、各包状态与证据、SQLite 与 Next.js、调试、已知限制、
  已知的上游问题与绕法（@parcel/watcher-wasm、Next 找不到 `@next/swc-wasm-nodejs`）。
- `docs/node-async-context.md`：AsyncLocalStorage 跨 await 的做法、验证、代价数字与限制。
- `docs/node-sqlite.md`：node:sqlite 与 better-sqlite3 替身：文件与锁、WAL、覆盖面、数字与限制。

## 项目约束
- 编译用户代码的地方（CJS、vm、ESM、`Function` 构造器、直接 eval 的参数）都要改写动态 `import()` 与 await，
  否则落到宿主的加载器、丢帧；全局的 `Function` 因此被换掉。改写一律经 `edits.ts`，不增删换行。
- 运行时注册、稍后才调的程序回调要在注册（或对应 AsyncWrap 创建）时的帧里跑（`inFrame`/`withFrame`）。
- 取下宿主的 Web IDL 方法（`structuredClone` 等）要绑定全局对象，否则 Chromium 报 Illegal invocation。
- 调用栈 API 经 `stack.ts` 在三种引擎可用；JavaScriptCore 里程序代码的帧没有文件，按文件认调用者
  的地方要有不靠栈的退路。内置模块一律经 `builtinWrapper` 编译；不要把每次加载代码都放到 URL 上：
  WebKit 里 Worker 的 `importScripts`（Firefox 的 `URL.createObjectURL`）要经页面主线程往返。
- ES 模块找不到的裸说明符回退到全局文件夹 `$PREFIX/lib/node`（与原生 Node 有意的不同，替身靠它）；
  项目里的同名包优先。worker 线程收不到 SIGCHLD，有子进程时每轮循环最多等 20 ms 查一次退出。
- 只实现了一部分的绑定（crypto）用 `withStandIns`，模块能加载、用到才报错。
- 程序与内置模块只经启动上下文的 `compile` 编译（Node 宿主上进宿主的代码缓存），用户代码不走它。
- 原生插件按四层兜底，不另起一套：npm 自选 → 替身清单一行（被替的包同版本；@parcel/watcher-wasm 例外）→
  dlopen 认 Wasm → 说明。项目的文件一律不动。
- vm 上下文的 `this`、`globalThis` 与 `with` 作用域都是全局代理（modules.ts），不要换回沙箱对象本身。
- 内核默认拒绝执行 JS 可执行文件（`EACCES`），测试和工具都要显式传 `jsExecutables: true`；`host.ts` 删全局对象
  只为避免误用宿主的东西，不得当作安全措施来依赖。
- C 库只进原生库（`tools/toolchain/node-native/`），经 `bindings/native.ts` 加载，每个进程一个实例：
  不再起第二个 Wasm 库（Chromium 每页的 WebAssembly 内存有上限）。
- 密码学的每种原语只有一处实现：Mbed TLS/PSA，它没有的（Ed25519、X25519、哈希与 KDF）用 noble；
  JavaScript 只做格式（PEM、DER、JWK、X.509 字段）和 Node 的 API。
- ALPN 照 lib 给的列表；证书校验的结论认不出的一律当失败。
- 原生库回调进 JS（nghttp2 的 `h2cb_*`）时异常不得穿过 Wasm：先暂存，回到 JS 的调用者再抛（`http2.ts` 的
  `api()`/`call()`）；http2 会话的 nghttp2 在 Close 之后的 immediate 里释放，之后的调用要判空。
- 事件循环的时序照 libuv：connect 的回调、本地答案的 `getaddrinfo` 一律在轮询阶段（`loop.afterPool`），绑定自己的
  immediate 在检查阶段、先于 JS 的（`loop.setImmediate`）；句柄不写 lib 的 `reading` 属性（自己的叫 `wantRead`）。
- TLS 会话是自己的信封（`h5s1`：Mbed TLS 的会话加对端证书链与校验结果），与 OpenSSL 的不通用。
- zlib：Brotli 与 zstd 共用 `nativezlib.ts` 的流管道；所有输入按字节视图读（lib 会原样交来
  Uint16Array、DataView）。
- cares 的查询回调不得在发起查询的调用里同步触发（先 defer）；`resolve4` 与 `lookup` 一样给
  替身地址，真实记录只来自内核配置的上游解析器。
- `host.ts` 删全局对象时连原型链（`WorkerGlobalScope.prototype` 等）上的也删，只留
  `EventTarget.prototype`：程序看到的全局与 Node 一样，可以自己定义 `self` 之类。
- wasi 照 uvwasi：每个实例自己的描述符表与权限，路径规范化并限制在预打开目录内，最后以绝对
  路径调内核；与 uvwasi 有意不同的只有 poll_oneoff（任一就绪即返回、普通文件立即就绪）。函数本身在
  `src/shared/wasi.ts`，内核直接运行的 WASI 程序也用：改它要先重编 node.jsexe 再跑两边的测试（`docs/wasi.md`）。
- 绑定里的空桩（`() => undefined` 之类）只留给“确实没有信息可给”的查询；lib/ 会拿返回值继续算的
  函数要么照 C++ 实现，要么用 `withStandIns` 在调用时报错。
- 盒内可见的构造器名（`MessagePort`、`MessageChannel`、`v8.Serializer`……）要显式
  `defineProperty('name')`：产物 minify 会改名。lib/ 会改 `MessagePort` 的原型链：它是普通函数，
  内部状态放 WeakMap，不靠继承。
- 监听宿主 MessagePort 用 Node 风格的 `on('message')`（有就用）：在本运行时替换全局后才加载的
  宿主 undici 会继承本运行时的 `Event`，宿主的 `dispatchEvent` 随即拒收。
- 消息先走共享环，环放不下的进它后面的溢出区（自上次取空起至多 4 MiB），两处都能被
  `receiveMessageOnPort` 同步取到；带 SAB、端口、Wasm 模块或溢出区也满了的走宿主端口，要等收件线程
  回到事件循环才到、其后的消息等它，按每方向的序号合并；两端都在本线程时不经宿主，直接进对端
  的队列。线程退出前要让父线程等到经宿主的消息到齐（`settled()`）。
- 线程间的东西只经内核转交（`ScriptContext.post` → relay），只发给同一进程的线程。
  发件线程结束后，它之前发出的照样转交；新线程起动之前收到的广播不当起动消息、也不收（它还没有通道）。
- `sys.ts` 的通道不认 `ST_RELEASED`、`host.ts` 改了 Worker 的全局：要让 JS 程序的 Worker 进内核的复用池，先补这两处。

## 项目记忆
- 11-16 16:40 踩坑：`HTTPParser.getCurrentBuffer()` 要在 `kOnExecute` 回调期间可用（服务器的
  upgrade 头、`rawPacket`）；解析器内部字段用 `#私有`，测试和 lib/ 会在解析器对象上放属性。
- 11-16 16:40 踩坑：异步 `fs.read` 读管道/终端不能同步阻塞（esbuild-wasm 的服务模式因此死锁）：
  先在循环里等可读。NODE_OPTIONS 里的双引号要按 Node 的规则解析。
- 11-16 16:40 踩坑：取消内核里的等待（`CH_CANCEL`）要同时敲门铃，否则内核约 150 ms 后才看到；
  唤醒字要先置位再检查，不然丢唤醒。
- 11-16 17:30 踩坑：Node 26 的 `Readable.read()` 不带参数只返回第一块，TLS 明文要像 OpenSSL 那样
  合并上交；Chromium 的 `getRandomValues` 不接受共享内存的视图；`mbedtls_strerror` 不认 PSA 的
  状态码。
- 11-17 04:00 踩坑：JavaScriptCore 构造 `Error` 时略去构造器的帧，`RangeError` 等不略（包装函数自己
  占几帧要实测）。WebKit 里 JS 可执行文件拿到 `nativeWaitAsync=false`，事件循环走辅助 Worker。
- 11-16 21:10 踩坑：undici 的 `fetch` 对 https 声明 `br, gzip, deflate, zstd`，对端选哪个就得会
  哪个（四种现在都有）。
- 11-17 12:10 第八波：http2 用 nghttp2 进原生库、照 node_http2.cc 移植（Node 的 http2 测试 92%，gRPC 能跑）。
  Firefox、WebKit 里明文 HTTP/2 的大响应吞吐约是 HTTP/1.1 的一半（每 16 KiB 一帧都进出一次 JS 回调）；
  Portal 只说 HTTP/1.1。子代理取的默认（用户可改）：nghttp2 用 `-Os`；`process.versions` 不加 nghttp2。
- 11-17 12:10 踩坑：`nodeHasNative()` 认 node.jsexe 文件头里的 `NATIVE_NOTE`：改了它而不重编 node.jsexe，依赖原生库的
  九个测试套件会静默跳过。Node 的管道句柄没有 getsockname（lib 的 `address()` 于是给出路径）。
- 11-17 19:16 第十一波 A：原生插件与调试器要做（用户 11-17 18:15），常见前端/Node 项目的原生插件要能装能用。
  子代理取的默认（可改）：emnapi 进运行时数据段（约 180 KB）；inspector 会话的命令以错误应答（REPL 靠它）。
- 踩坑（由根文件移来）：npm 11 不跑全局安装的脚本，嵌套的 npm 会继承
  `npm_config_global`。与原生 Node 互验时跑测试的是 Node 22、box 里是 26（按 26 断言）；起着服务器时用 spawn 调原生程序。
