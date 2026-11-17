# 原生插件与调试（box 里的 Node.js）

box 里的 `process.arch` 是 `wasm32`：用户的 JavaScript 跑在浏览器自己的引擎上，现成的 `.node` 文件（给真实 CPU 编的机器码）在这里跑不了。本文说明 npm 包的原生插件在 box 里怎样落地：调研表、机制、每个包的状态与证据、已知限制，以及怎样在浏览器的开发者工具里调试 box 里的 Node 程序。运行时的整体设计见 `docs/architecture.md` 的“Node.js”一节，代码在 `src/nodejs/`。

## 一句话结论

能用 WebAssembly 的都用上了，四层，按顺序兜底：

1. **npm 自己选中**：包把 `*-wasm32-wasi`（napi-rs）或 `cpu: wasm32` 的平台包列进可选依赖，npm 按 box 报告的平台（linux、wasm32）装上它，加载器经 `node:wasi` 与 emnapi 跑起来。不用做任何事。
2. **替身清单**（`src/nodejs/standins.cjs`，镜像里的 `/usr/lib/h5box`）：包有等价的 Wasm 构建但 npm 选不到（没列进可选依赖、包名不同、API 不同、加载器顶层就抛错），第一次用到时由盒内 npm 装进 `~/.cache/h5box/standins`，项目文件一律不动。
3. **`process.dlopen`**：`.node` 文件本身是 Wasm 模块（按 emnapi 的约定编的 Node-API 插件）就用 emnapi 实例化；是机器码就报 `ERR_DLOPEN_FAILED`，说清是哪种 CPU 的代码、该用什么替代。
4. **说明**：要编原生插件的安装（node-gyp）不再跑 Python 的 gyp 然后莫名失败，而是一段话说明原因与替代，退出 1。

## 调研表

2026-11-17 在 box 里逐个实测：每个包一个新 box，盒内 npm 对真实 registry `npm install`（装包脚本照常运行），记下装上的平台包，再跑一个最小用例。周下载量取自 npm 的下载统计（当周，百万）。“现状”：✅ 能用；⚠ 部分能用；❌ 不能用（给出说明或替代）；➖ 可选依赖，库自带 JavaScript 回退，缺了照常工作。

| 包 | 周下载 | 官方的 Wasm 构建 | box 里 npm 装上的 | 现状 | 怎样做到 / 替代 |
|---|---:|---|---|---|---|
| esbuild | 425.5 | esbuild-wasm | 无平台包 | ✅ | 替身（可执行文件，`ESBUILD_BINARY_PATH`） |
| lightningcss | 248.4 | lightningcss-wasm | 无 | ✅ | 替身（缺的平台包） |
| rolldown | 173.0 | @rolldown/binding-wasm32-wasi（列入） | 该包 | ✅ | npm 自己选中 |
| sharp | 167.4 | @img/sharp-wasm32（Emscripten） | @img/sharp-webcontainers-wasm32 → sharp-wasm32 | ✅ | npm 自己选中 |
| rollup | 163.8 | @rollup/wasm-node | 无 | ✅ | 替身（`dist/native.js` 抛错后换导出） |
| @tailwindcss/oxide | 124.3 | -wasm32-wasi（列入） | 该包 | ✅ | npm 自己选中 |
| oxc-parser | 107.5 | @oxc-parser/binding-wasm32-wasi（未列入） | 无 | ✅ | 替身（本轮） |
| next（@next/swc） | 94.4 | @next/swc-wasm-nodejs（Next 自己下载） | sharp 的 Wasm 版 | ⚠ | 见下文“Next.js” |
| unrs-resolver | 85.8 | -wasm32-wasi（未列入） | 它的 postinstall 补装 | ✅ | 关掉脚本时由替身补装（本轮） |
| oxc-resolver | 62.3 | -wasm32-wasi（列入） | 该包 | ✅ | npm 自己选中 |
| @parcel/watcher | 60.2 | @parcel/watcher-wasm（另名，同 API） | 无 | ✅ | 替身，固定 2.5.1（见限制） |
| @swc/core | 58.9 | 无 wasm32-wasi；@swc/wasm（API 不同） | postinstall 装 @swc/wasm | ✅ | 替身：`binding.js` 换成 @swc/wasm 上的适配层 |
| msgpackr-extract | 58.4 | 无 | node-gyp 失败 | ➖ | msgpackr 用纯 JS |
| @napi-rs/canvas | 55.7 | 无 | 无 | ❌ | 说明；canvaskit-wasm（Skia，API 不同） |
| workerd（wrangler） | 53.4 | 无 | 安装脚本报平台不支持 | ❌ | `wrangler dev` 不可用 |
| oxlint | 49.3 | 无 | 无 | ❌ | 说明；用 ESLint |
| turbo | 45.2 | 无（Go 可执行文件） | 无 | ❌ | 它自己说明；用 npm 的 workspaces 脚本 |
| @sentry/cli | 39.4 | 无（Rust 可执行文件） | 安装脚本失败 | ❌ | 在 box 外上传 source map |
| fsevents | 37.5 | 仅 macOS | 作为可选依赖跳过 | ➖ | box 里监视文件走 inotify |
| @biomejs/biome | 27.9 | @biomejs/wasm-nodejs（只有 API，没有命令行） | 无 | ❌ | 它自己说明；用 Prettier/ESLint |
| prisma（@prisma/engines） | 26.5 | 7.x 的客户端与 schema 工具是 Wasm | — | ⚠ | `prisma generate` ✅；`migrate` 要 schema-engine 原生二进制（ENOEXEC） |
| cpu-features | 20.9 | 无 | node-gyp 失败 | ➖ | ssh2 不用它也行 |
| better-sqlite3 | 17.0 | 无 | 包内只有六种平台的 prebuild | ❌ | 见下文“SQLite” |
| @rspack/core | 11.9 | @rspack/binding-wasm32-wasi（列入） | 该包 | ✅ | npm 自己选中，构建通过 |
| bufferutil | 11.8 | 无 | node-gyp 失败 | ➖ | ws 用纯 JS |
| canvas（node-canvas） | 11.1 | 无 | node-gyp 失败 | ❌ | node-gyp 的说明 |
| sass-embedded | 10.5 | sass（同版本、同 API 的纯 JS） | sass-embedded-all-unknown（纯 JS，不支持嵌入模式） | ✅ | 替身：导出换成 sass（本轮） |
| onnxruntime-node | 9.5 | onnxruntime-web | 下载脚本找不到 wasm32 | ❌ | onnxruntime-web |
| utf-8-validate | 9.1 | 无 | node-gyp 失败 | ➖ | ws 用纯 JS |
| oxc-transform | 8.9 | -wasm32-wasi（未列入） | 无 | ✅ | 替身（本轮） |
| bcrypt | 8.8 | 无 | node-gyp 失败 | ❌ | 说明；bcryptjs 或 @node-rs/bcrypt |
| lmdb | 8.2 | 无 | node-gyp 失败 | ❌ | 说明 |
| @resvg/resvg-js | 7.7 | @resvg/resvg-wasm（API 不同） | 无 | ❌ | 说明；@resvg/resvg-wasm |
| re2 | 6.3 | 无 | 自带的 node-gyp 失败 | ❌ | RegExp 或 re2-wasm |
| node-pty | 6.1 | 无 | node-gyp 失败 | ❌ | — |
| @ast-grep/napi | 6.0 | 无 | 无 | ❌ | 说明；web-tree-sitter |
| dtrace-provider | 5.1 | 无 | 编译失败被它自己吞掉 | ✅ | 降级为空实现 |
| tree-sitter | 4.2 | web-tree-sitter | node-gyp 失败 | ❌ | 说明；web-tree-sitter |
| argon2 | 3.8 | 无 | node-gyp 失败 | ❌ | 说明；@node-rs/argon2 |
| @node-rs/argon2 | 3.2 | -wasm32-wasi（未列入） | 无 | ✅ | 替身（本轮） |
| @vscode/ripgrep | 3.0 | 无 | 无 | ❌ | box 里有 BusyBox 的 grep |
| sqlite3 | 2.8 | 无 | prebuild 404 → node-gyp | ❌ | 见下文“SQLite” |
| oxc-minify | 2.7 | -wasm32-wasi（未列入） | 无 | ✅ | 替身（本轮） |
| isolated-vm | 1.6 | 无 | node-gyp 失败 | ❌ | — |
| node-sass | 0.8 | 无（已弃用） | 自带的 node-gyp 失败 | ❌ | 说明；sass |
| sodium-native | 0.7 | 无 | 无 | ❌ | 说明；libsodium-wrappers |
| @node-rs/bcrypt | 0.5 | -wasm32-wasi（未列入） | 无 | ✅ | 替身（本轮） |
| deasync | 0.5 | 无 | 构建脚本报不支持 wasm32 | ❌ | — |
| @napi-rs/image | 0.4 | -wasm32-wasi（未列入） | 无 | ✅ | 替身（本轮） |
| classic-level | 0.3 | 无 | node-gyp 失败 | ❌ | — |

另：@node-rs/xxhash、@node-rs/crc32 同属“发了 wasm32-wasi 却没列入”，替身也覆盖（实测通过）；Tailwind CSS 4 的命令行（@tailwindcss/cli，经 @parcel/watcher 与 lightningcss）可用。

## 机制

### 1. npm 自己选中 Wasm 平台包

npm 按 `process.platform`/`process.arch`（linux、wasm32）挑可选依赖：列了 `*-wasm32-wasi`（napi-rs 生成的、`cpu` 不限或为 wasm32）或 `cpu: ["wasm32"]` 的包（sharp 的 `@img/sharp-webcontainers-wasm32`）就装上。napi-rs 的加载器在 linux 上找不到 wasm32 的原生构建，转而加载 `<名>.wasi.cjs` 或 `<包>-wasm32-wasi`，后者用 `@napi-rs/wasm-runtime`（emnapi）与 `node:wasi` 实例化，线程是 worker_threads。这条路在第六波就通了（rolldown、oxide），本轮只是确认并测试。npm 判断 libc 时 box 报不出 glibc 也报不出 musl（`process.report` 没有那一项），只对写了 `libc` 的平台包有影响，wasm32 的包都不写。

### 2. 替身清单

`src/nodejs/standins.cjs` 三张表（mkrootfs 按表生成 `/usr/lib/node/<名>` 的小包、`/usr/lib/h5box/bin` 的脚本、`standins.json`），本轮在原有做法上加了几种条目：

- **napi-rs 的 wasm32-wasi 包**（`napiWasi(包, 平台包)`，PACKAGES）：oxc-parser 等发了 `@…/binding-wasm32-wasi` 却没列进可选依赖，npm 永远不装；它们的加载器按名字 `require` 它，落到全局文件夹 `/usr/lib/node` 的同名小包，替身装上同版本的真包、原样导出。失败时照常抛出，napi-rs 的加载器把原因放进它报错的 `cause`。
- **另名同 API 的包**：`@parcel/watcher-linux-wasm32-*` → `@parcel/watcher-wasm`（导出已包了一层，再包一层不改变什么）。
- **API 不同的 Wasm 构建**：`@swc/core/binding.js`（FILES，加载即抛）换成 @swc/wasm 上的适配层：原生绑定那套 `transform`/`parse`/`print`/`minify`（同步与异步、文件版）把 Buffer 里的 JSON 选项和 JSON 语法树转成 @swc/wasm 的参数；@swc/wasm 没有的 `bundle`、`analyze`、名字缓存调用时报错。@swc/core 自己的 postinstall 已把 @swc/wasm 装在旁边时直接用它（`local`）。
- **整个替换**（FILES 的 `instead`）：`sass-embedded/dist/lib/index.js` 不运行，模块直接拿同版本 `sass` 的导出。sass-embedded 要启动 Dart Sass 的原生编译器并用嵌入协议说话，box 里 npm 装上的是它为未知平台准备的纯 JS 包，那个包依赖的正是 `sass`，不会说嵌入协议。
- **只解释**（FILES 的 `explain`）：`node-gyp/bin/node-gyp.js` 不运行，打印“某包@版本 要用 node-gyp 编原生插件，box 里做不到：没有 C/C++ 编译器，插件是真实 CPU 的机器码而 box 只跑 WebAssembly”，加上替代表 `ALTERNATIVES` 里该包的替代，退出 1。npm 自带的、项目自己装的 node-gyp 都经过这个文件；安装脚本是 `node-gyp rebuild`、`node-gyp-build`、`prebuild-install || node-gyp rebuild`，或者只有 binding.gyp 而由 npm 补的默认脚本，都走到这里。可选依赖的失败照旧被 npm 吞掉。原先想用 `npm_config_node_gyp` 换掉 npm 的 node-gyp：npm 11/12 跑安装脚本时并不读它（arborist 不把配置传给 run-script，run-script 只看传入的 env），所以改在文件这一层。
- **包住导出**（FILES 的 `wrap`）：文件照常运行，模块的导出交给替身包一层。better-sqlite3 的 `lib/binding.js` 用它（见“SQLite”）。
- **没有 Wasm 构建的 napi-rs 包**（`noWasm`）：@napi-rs/canvas、@ast-grep/napi 的 `-wasm32-wasi` 名下放一个只说原因的小包，与已有的 oxlint 一样。

运行时这边只多两处钩子：FILES 里的文件编译时先调 `enter(名字, module)`（`bindings/modules.ts` 的 `withStandin`），它可以结束进程（explain）或直接给出导出（instead），否则照旧“先跑原文，抛错再换导出”，跑成了再经 `wrap()`（没有 wrap 的条目原样返回）。

**装不上替身时**（离线、registry 不通、版本不存在）：一段话说清是哪个包、为什么要装、怎么预先装好，不再转贴 npm 的整段报错。例如：`lightningcss 1.33.0 publishes no build for linux-wasm32 (this box), so h5box installs lightningcss-wasm@1.33.0 in its place when it is first needed, and that failed: the npm registry (…) could not be reached (npm: ECONNREFUSED: …); npm's log: …`，接着给出联网时预先装好的命令 `npm install lightningcss-wasm@1.33.0 --prefix ~/.cache/h5box/standins/lightningcss-wasm@1.33.0`，以及不用替身的写法（package.json 里要加的 overrides 或依赖）。替身只认 `/usr/lib/h5box/standins.json` 列出的文件，镜像不带替身时什么也不做。

### 3. `process.dlopen` 与 Wasm 版 Node-API 插件

`src/nodejs/bindings/addons.ts`。读文件头：

- **Wasm**（`\0asm`）：`new WebAssembly.Module`，导入里有 `wasi_snapshot_preview1` 就配一个 `node:wasi` 的 WASI（预打开 `/`，参数与环境同进程，像原生插件看到的一样），从 `env.memory` 导入内存的按模块导入段里的限制建内存，然后交给 emnapi 的 `instantiateNapiModuleSync`（`@emnapi/core` 1.11.3 与 `@emnapi/runtime` 1.11.3，MIT）。`napi_register_wasm_v1` 返回的对象成为 `module.exports`，与 Node 的 `napi_module_register_by_symbol` 一样。emnapi 由 `tools/nodejs/build.mjs` 用 esbuild 打成一个内置模块 `internal/deps/emnapi`，放在运行时的数据段里（node.jsexe 因本轮增大约 180 KB，大部分是它），与 Node 的 acorn、undici 一样第一次用到才编译；构建仍逐字节可复现。加载这种插件时 `node:wasi` 不打印“实验特性”警告（与 napi-rs 的 Wasm 包一样，box 里它们就是原生插件）。
- **ELF / Mach-O / PE**：`ERR_DLOPEN_FAILED`，消息说明是哪种系统、哪种 CPU 的机器码、box 只跑 WebAssembly，再接替身清单对这个包的建议（从路径里的 `node_modules/<包>` 认出包名）。
- 文件打不开：与 dlerror 同样的格式（`…: cannot open shared object file: No such file or directory`）。

**怎样编一个 Wasm 版插件**：按 emnapi 的约定。插件从模块 `napi` 导入 Node-API 函数，导出 `napi_register_wasm_v1`、`malloc`、`free`、`memory` 与函数表（`--export-table`），可选导出 `node_api_module_get_api_version_v1`。两种做法：

- 不用 libc：任何带 wasm32 目标的 clang 加 wasm-ld 即可，例子是 `tests/programs/addons/napi-basic.c`（自带一个最简的 malloc），由 `tools/build-programs.mjs` 编成 `tests/programs/addons/bin/napi-basic.node`：`clang --target=wasm32-unknown-unknown -O2 -nostdlib -Wl,--no-entry -Wl,--export-table`。
- 用 libc 与 C++：用 emnapi 文档里的做法（wasi-sdk 或 Emscripten，加 `npm i emnapi` 给的头文件与 `libemnapi`），目标选 `wasm32-wasip1`，链接 `-mexec-model=reactor -Wl,--export-table -Wl,--export=malloc,--export=free`。仓库的工具链镜像（`tools/toolchain/`）目前只有 WALI 的 musl，没有 wasi-libc；插件跑在 Node 进程里，所需的系统接口是 WASI 而不是 WALI，所以不能用 wali-cc 编。
- Rust：napi-rs 的 `--target wasm32-wasip1-threads` 产出带加载器的 `*-wasm32-wasi` 包，按包用即可；它的 `.wasm` 要线程，`process.dlopen` 不直接加载（见限制）。

### 4. 运行时为此修的缺口

调研时查出、已修（各有测试）：

- **require(esm) 的门面**：`module_wrap` 的 `createRequiredModuleFacade` 原来直接返回命名空间，带默认导出的 ES 模块被 `require` 时没有 `__esModule: true`，打包工具生成的 CommonJS 于是取不到默认导出。package.json 没写 `"type": "module"` 的项目里，Vite 把 `vite.config.js` 打成 CommonJS，Tailwind 的 Vite 插件因此报 “is not a function”。现在照 module_wrap.cc：`export * from 'original'; export { default } from 'original'; export const __esModule = true;`。
- **vm 上下文的全局代理**：模拟的上下文原来以沙箱对象本身作 `this`、作 `with` 的作用域，新上下文里 `this.RegExp` 取不到（Node 自己的 `internal/util` 这样取 `RegExp`，Next 由此报 `RegExpFromAnotherRealm is not a constructor`），`globalThis.x = …` 写到了真正的全局对象（Next 用 `runInNewContext` 求值 manifest 文件后读不到）。现在 `this`、`globalThis` 与作用域都是一个代理：先找上下文对象，没有的语言内置对象回落到本 realm，写入落到上下文对象；`DONT_CONTEXTIFY` 的上下文就是它自己的代理（`runInContext('this', b) === b`，与 Node 一样）。
- **node:inspector**：原来 `hasInspector: false`，`require('inspector')` 加载即抛，Next 就死在这里。见下文“调试”。

## 每个包的状态与证据

| 包 | 状态 | 证据 |
|---|---|---|
| Tailwind CSS 4 + Vite 8 | ✅ 新建项目、`npm install`、`vite build` | `tests/integration/nodejs-addons.test.ts`：盒内 registry 提供 vite-tailwind 夹具的全部包，空目录里照 Tailwind 文档安装（断言装上的是 oxide 与 rolldown 的 wasm32-wasi 构建），构建产物与原生 Node 用同样 Wasm 构建的逐字节相同；浏览器步骤 `tests/e2e/steps/66-tailwind.mjs`（Chromium，安装加构建 11.2 秒） |
| lightningcss | ✅ | 同上（Tailwind、Vite 压缩 CSS 都经它的替身）；原有的 `nodejs-frontend.test.ts` |
| sharp | ✅ | 集成测试：生成 PNG、缩放成 JPEG、读出尺寸 |
| oxc-parser（及 transform、minify） | ✅ | 集成测试（parser）；对真实 registry 实测 transform、minify |
| @parcel/watcher | ✅ | 集成测试：创建、删除、子目录、忽略规则、快照与 `getEventsSince` |
| @swc/core | ✅ | 集成测试：transform（同步、异步）、parse + print、minify 与主机上的 @swc/wasm 输出相同 |
| sass-embedded | ✅ | 集成测试：输出与 sass 相同；对真实 registry 实测 Vite 构建 SCSS |
| @node-rs/argon2、bcrypt、xxhash、crc32，@napi-rs/image，unrs-resolver（关脚本） | ✅ | 对真实 registry 实测（替身同一条路，未单独写测试） |
| Wasm 版 Node-API 插件 | ✅ | 集成测试：函数、字符串、回调 JavaScript、抛错，`process.dlopen` 直接调用 |
| 机器码插件、node-gyp | 说明 | 集成测试：ELF（x86-64，better-sqlite3 的路径带替代建议）、Mach-O、文件不存在；两种要 node-gyp 的包（安装脚本、只有 binding.gyp）安装失败并给出说明，不再有 `gyp ERR!` |

夹具：`addons`（@parcel/watcher、@swc/core、oxc-parser、sass-embedded、sharp）、`addons-standins`（替身要装的包与它们的依赖）、`vite-tailwind`，按仓库现有方式取（`node tools/nodejs/fetch-fixtures.mjs`），缺了测试自己跳过。`packedFixture` 现在打包夹具装下的全部包（含嵌套的不同版本），盒内 registry 才能装出 Wasm 包的依赖。

## SQLite

better-sqlite3 与 sqlite3 没有 Wasm 构建。sqlite3（有安装脚本）在 `npm install` 时由 node-gyp 的替身说明原因与替代；better-sqlite3 13 没有安装脚本（包里带六种平台的 prebuild），打开数据库时它的 `lib/binding.js` 的 `getBinding()` 找不到绑定：替身包住这个函数（FILES 的 `wrap`），抛出 `H5BOX_NO_WASM_BUILD` 说明原因与现在能用的替代，原错误作 `cause`；程序自己传了 `nativeBinding` 选项的照常用它。现在可行的路：

- **node-sqlite3-wasm**（MIT）：SQLite 编成 Wasm，同步 API，数据库是 box 文件系统里的真实文件（实测建表、插入、查询，文件 8 KiB）。
- **sql.js**（MIT）：内存数据库，可导出到文件（实测通过）。
- **Node 自带的 `node:sqlite`**：要做（主会话已定，排在本轮之后，因为要在工作站重编原生库）。需要的东西：
  - **SQLite**：3.54.1，与 Node 26.13.1 的 `deps/sqlite` 同版本；工具链的 `build-python.sh` 已在取同一个源码包（`sqlite-autoconf-3540100`，sha256 `926ef8d3…6d64e`）。只编合并后的 `sqlite3.c`，进 `node-native.wasmlib`（与 Mbed TLS、nghttp2 同一个实例，约多 600–700 KB）。
  - **编译选项**：Node 的那一组（`deps/sqlite/sqlite.gyp`）：`SQLITE_DEFAULT_MEMSTATUS=0`、`SQLITE_ENABLE_COLUMN_METADATA`、`_DBSTAT_VTAB`、`_FTS3`、`_FTS3_PARENTHESIS`、`_FTS5`、`_GEOPOLY`、`_MATH_FUNCTIONS`、`_PERCENTILE`、`_PREUPDATE_HOOK`、`_RBU`、`_RTREE`、`_SESSION`；box 另加 `SQLITE_THREADSAFE=0`（每个线程一个原生库实例）、`SQLITE_OMIT_LOAD_EXTENSION`（box 里没有 dlopen 机器码）、`SQLITE_OS_OTHER=1` 加一个自己的 VFS。原生库现在不碰 box（只自己处理 mmap 与时钟），SQLite 要读写文件：VFS 的 xOpen/xRead/xWrite/xTruncate/xSync/xFileSize/xDelete/xAccess/xFullPathname/xLock/xUnlock/xCheckReservedLock 写成导入函数，由 TypeScript 经内核调用实现（与 nghttp2 的 `h2cb_*` 回调同一个做法）；锁先按进程内实现，跨进程的锁看内核是否有 fcntl 记录锁再定。xRandomness、xCurrentTime 用宿主的。
  - **原生库要导出的函数**：`sqlite3_` 的 open_v2、close_v2、exec、prepare_v3、step、reset、finalize、clear_bindings、bind_blob64/double/int64/null/text64、bind_parameter_count/index/name、column_count/name/type/int64/double/text/blob/bytes/decltype/database_name/table_name/origin_name、changes64、last_insert_rowid、errcode、extended_errcode、errmsg、errstr、busy_timeout、get_autocommit、db_filename、db_config、limit、sql、expanded_sql、stmt_busy、stmt_status、create_function_v2、create_window_function、aggregate_context、user_data、result_*、value_*（含 dup、free）、set_authorizer、serialize、deserialize、backup_init/step/remaining/pagecount/finish、create_module_v2、declare_vtab、vtab_config，`sqlite3session_` 的 create、attach、changeset、patchset、delete，`sqlite3changeset_apply`；再加回调的蹦床（自定义函数与聚合、窗口函数、授权、changeset 的冲突与过滤、虚表模块）与内存的 alloc/free（原生库已有）。
  - **绑定**：照 `src/node_sqlite.cc`（5430 行）移植 `internalBinding('sqlite')`：`Database`（open/close、exec、prepare、function、aggregate、createModule、setAuthorizer、serialize/deserialize、createSession、applyChangeset、createTagStore、limits、location、isOpen、isTransaction；loadExtension 报不支持）、`Statement`（run/get/all/iterate、columns、expandedSQL、sourceSQL、stat、各种 set*）、`Session`、`SQLTagStore`、`backup()`（Node 在线程池里分步，box 在事件循环里分步）、`constants`，类型转换与错误（`ERR_SQLITE_ERROR` 带 errcode、errstr）照文档；`process.versions.sqlite`。估计 TypeScript 2000–2500 行加 C 胶水 300–500 行，比第八波的 http2（1890 行加 531 行 C）大一些。验证用 Node 自己的 `test/parallel/test-sqlite-*.js`（`run-node-tests.mjs` 加一个领域）。
  - **better-sqlite3 的替身**：接口已留好，就是上面 `getBinding` 失败后调用的 `betterSqlite3(error)`（`standins.cjs`）。有了 `node:sqlite` 后在那里返回一个对象，实现 better-sqlite3 的插件接口（`initialize(SqliteError, …)`、`Database`、`Statement`、`Backup` 等 `lib/methods` 用到的方法），落到 `DatabaseSync` 上；better-sqlite3 自己的 JavaScript 照常跑。估计 300–400 行。Drizzle、Kysely 等用 better-sqlite3 的库随之可用。

## Next.js

Next 16.4.6 在 box 里**能开发、能构建、能运行**（webpack 一路）：

- `npm install next react react-dom` 通过（sharp 的 Wasm 构建）；Next 认出没有原生 SWC，自己下载 `@next/swc-wasm-nodejs`（包缓存在 `~/.cache/next-swc`，解到 `node_modules/next/wasm`），Wasm 绑定加载成功。项目里另装的 `@next/swc-wasm-nodejs` 它找不到（见下文“已知的上游问题与绕法”），离线时把它拷到 `node_modules/next/wasm/@next/` 即可。
- `next build` 默认用 Turbopack，Next 明确报“Turbopack 需要原生绑定”，要用 `--webpack`。
- `next dev --webpack` 约 1.5 秒就绪，页面按需编译后渲染；`next build --webpack` 编译约 15 秒，静态页预渲染（`○ /`，与原生 Node 相同），`next start` 0.3 秒就绪。
- 读请求的服务器组件与路由处理函数（`await headers()`、`cookies()`，中间夹着定时器与 `then`）在两路并发请求下各自拿到自己的请求头与 Cookie，dev 与 start 都是。

此前卡在 `Invariant: Expected workStore to be initialized`：Next 把每个请求的状态放在 AsyncLocalStorage 里，运行时的 AsyncLocalStorage 原先过不了 `await`。现在过得了，做法、代价与限制见 [node-async-context.md](node-async-context.md)；顺带补上了 Next 预渲染要用的 `Blob`（`blob` 绑定）。

## 调试

box 里没有 Node 的 inspector：程序跑在浏览器的引擎上，页面里的代码碰不到引擎的调试接口，做不出 `node --inspect` 的 WebSocket 服务。能做到、已验证的是**用浏览器自带的开发者工具调试**：

- 每个文件以 `//# sourceURL=<路径>` 编译：CommonJS 是 `/root/app/main.js` 这样的真实路径，ES 模块是 `file:///root/app/mod.mjs`。开发者工具的“源代码”里按路径能找到，断点照常下（每个 Node 进程是一个名为 `h5box-process` 的 Worker 线程；内核预先起着两个空闲的进程 Worker，开发者工具会把断点同步到所有线程）。
- `node --inspect-brk`（命令行或 `NODE_OPTIONS`）在入口模块的第一行停住：lib 调 `callAndPauseOnStart` 时，运行时把入口模块带一条 `debugger` 语句重编一遍（CommonJS 在包装函数开头，ES 模块在序言的 `yield` 之后，行号不变）。开发者工具开着就停在那里，没开则这条语句什么也不做，程序照常运行。`--inspect`、`--inspect-brk`、`--inspect-wait` 都在启动时打印一行，说明去哪调试。
- `node:inspector` 能加载（`process.features.inspector` 为 true，`url()` 为 undefined，只看“是否在调试”的程序如 Next 照常跑）；`inspector.open()` 抛 `ERR_INSPECTOR_NOT_AVAILABLE`，说明要用浏览器的开发者工具；会话能 `connect()`，但每条命令立即以同样的说明作为错误应答（`ERR_INSPECTOR_COMMAND`），REPL 的预览与补全因此照常；`waitForDebugger()` 抛 `ERR_INSPECTOR_NOT_ACTIVE`。

证据：浏览器步骤 `tests/e2e/steps/59-node-debugger.mjs`（Chromium，经 DevTools 协议：页面会话自动附加内核 Worker，再在它上面自动附加进程 Worker，新 Worker 等调试器设好断点再跑）：按 `/root/app/lib.js` 的行下断点，命中三次并读到局部变量 `n` = 1、2、3；`scriptParsed` 里 main.js、lib.js 以路径出现；`--inspect-brk` 在 CommonJS 与 ES 模块入口都停在第 0 行。`tests/integration/nodejs.test.ts` 测 `node:inspector` 的行为与 `--inspect-brk` 在没有开发者工具时照常运行。

Firefox 与 WebKit：本容器只有 Chromium，Playwright 也只在 Chromium 提供调试协议，**没有验证**。两者的开发者工具都能调试 Worker、都认 `//# sourceURL`，预期可用，需在工作站手工确认（Firefox 的调试器里 Worker 列在“线程”下；Safari 的 Web Inspector 里 Worker 的脚本在“源代码”的 Worker 一栏）。

## 已知限制

- **线程**：`process.dlopen` 不加载要 WebAssembly 线程的插件（导入 `wasi.thread-spawn`）：每个线程要一个 Worker，napi-rs 的包自带的加载器会起，dlopen 直接报错并指向它。
- **@parcel/watcher-wasm**：2.5.4 到当前的 2.6.0 的构建都没有导出函数表，在任何环境里一加载就崩溃（见下文“已知的上游问题与绕法”）；替身因此对所有版本都装 2.5.1（API 相同）。它报的事件比原生的多（一次写入是 create 加 update），与它在浏览器、StackBlitz 里的行为一致。上游修好后改回同版本即可。
- **SWC**：@swc/wasm 没有 `bundle`（spack，已弃用）、`analyze` 与名字缓存；`jsc.experimental.plugins`（Wasm 插件）要另给插件字节，适配层没做，用到时由 @swc/wasm 报错。Next 用的是它自己的 `@next/swc-wasm-nodejs`，不经 @swc/core。
- **替身第一次要连 registry**（与已有的替身相同）：装好后 oxc-parser 的 Wasm 包约 1.8 MB，@swc/wasm 约 18 MB，@parcel/watcher-wasm 约 0.2 MB；之后在 `~/.cache`。sass-embedded 用的 sass 通常已由 npm 装在项目里。
- **运行时错误**：替身只认得清单里的包（better-sqlite3 的 `getBinding` 已包住）。别的包在运行时才 `require` 一个不存在的 `.node`，报的仍是 Node 的 `Cannot find module …/x.node`；它有安装脚本时，npm 安装那一步已由 node-gyp 的替身说明过。替代写在本文与替身清单的 `ALTERNATIVES` 里。
- **原生可执行文件**（turbo、biome、workerd、@sentry/cli、ripgrep、oxlint、Prisma 的 schema-engine）没有办法，除非上游发 Wasm 构建；biome 的 `@biomejs/wasm-nodejs` 只有 API，做一个命令行的替身工作量不小，未做。

## 已知的上游问题与绕法

以下是上游的问题，不在 box 里；复现都不用 box，在原生 Node 上即可。

### @parcel/watcher-wasm 2.5.4 起一加载就崩溃

- **现象**：`import { subscribe } from '@parcel/watcher-wasm'` 时抛 `TypeError: Cannot read properties of undefined (reading 'get')`，栈在 napi-wasm 的 `Environment.createFunction`（`env.table.get(cb)`）← `napi_create_function` ← 模块初始化。2.5.1 正常。
- **原因**：包里的 napi-wasm 1.1.0 在 `new Environment(instance)` 里取 `instance.exports.__indirect_function_table` 作函数表，用它把 Wasm 函数指针变成函数。2.5.1 的 `watcher.wasm` 导出这张表；2.5.4、2.5.6、2.6.0 的 `watcher.wasm` 不导出任何表（也不导入），于是 `env.table` 是 undefined。看来是 2.5.4 起换了构建配置（链接时少了导出函数表的选项，如 wasm-ld 的 `--export-table`），JS 一侧没变。
- **核对**（Node 22.23，Linux x64）：

  ```sh
  mkdir r && cd r && npm init -y >/dev/null && npm install @parcel/watcher-wasm@2.6.0
  node -p "WebAssembly.Module.exports(new WebAssembly.Module(require('fs').readFileSync('node_modules/@parcel/watcher-wasm/watcher.wasm'))).filter((e) => e.kind === 'table')"
  # 2.6.0：[]；2.5.1：[ { name: '__indirect_function_table', kind: 'table' } ]
  cat > repro.mjs <<'EOF'
  import { subscribe } from '@parcel/watcher-wasm';
  import { writeFileSync } from 'node:fs';
  await subscribe(process.cwd(), (err, events) => { console.log(err ?? events.map((e) => e.type)); process.exit(0); }, { ignore: ['node_modules'] });
  setTimeout(() => writeFileSync('x.txt', '1'), 300);
  EOF
  node repro.mjs   # 2.6.0：上面的 TypeError；npm install @parcel/watcher-wasm@2.5.1 后：[ 'create' ]
  ```

- **上游的修法**：链接 `watcher.wasm` 时导出 `__indirect_function_table`（parcel-bundler/watcher 的 `wasm` 构建脚本）。
- **我们的绕法**：替身对所有版本都装 2.5.1（见上文“已知限制”），上游修好后改回同版本。

### Next.js 找不到 node_modules 里的 `@next/swc-wasm-nodejs`

- **现象**：没有原生 SWC 的平台上，项目里装了 `@next/swc-wasm-nodejs`（同版本），Next 仍报 `Attempted to load @next/swc-wasm-nodejs, but it was not installed` 并去 registry 下载；离线则 `Failed to load SWC binary`。
- **原因**：`next/dist/build/swc/index.js` 的 `loadWasmRawBindings('')` 对包名做 `import(pathToFileURL('@next/swc-wasm-nodejs').toString())`，得到的是当前目录下的 `file:///…/@next/swc-wasm-nodejs`，从不经 node_modules 解析（16.4.6）。原生平台先加载原生绑定，所以碰不到。
- **核对**（原生 Node 即可）：在装了它的项目里 `node -e "import(require('url').pathToFileURL('@next/swc-wasm-nodejs').toString()).catch((e) => console.log(e.code))"` 打印 `ERR_MODULE_NOT_FOUND`，而 `import('@next/swc-wasm-nodejs/wasm.js')` 能加载。
- **上游的修法**：`importPath` 为空时直接 ``import(`${pkg}/wasm.js`)``（或 `require.resolve` 之后再转 URL）。
- **我们的绕法**：有网时让 Next 自己下载（缓存在 `~/.cache/next-swc`）；离线时把项目里的包拷到 `node_modules/next/wasm/@next/`（见上文“Next.js”）。
