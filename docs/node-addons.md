# 原生插件与调试（box 里的 Node.js）

> 现状：box 报告 `linux` / `wasm32`，真实 CPU 机器码 `.node` 不能运行。原生插件按四层依次兜底、不另起一套、项目文件一律不动：**npm 自选 Wasm 平台包 → 替身清单 → `process.dlopen`（emnapi）→ `node-gyp` 明确说明**。替身三张表（`PACKAGES` / `FILES` / `EXECUTABLES`）、`lightningcss` 离线吞错、`esbuild-wasm` stdout/stderr 递归与 TS 7 取舍见 [architecture.md](architecture.md#原生依赖的替身)；源码在 `src/nodejs/standins.cjs`、`src/nodejs/bindings/{addons,inspector}.ts`；专题与完整兼容矩阵见 [node-sqlite.md](node-sqlite.md)、[node-async-context.md](node-async-context.md)、[compat/npm-pm.md](compat/npm-pm.md)、[compat/npm-web.md](compat/npm-web.md)、[compat/npm-data.md](compat/npm-data.md)、[compat/npm-tools.md](compat/npm-tools.md)。

## 包兼容清单

2026-11-17 对 npm 热门原生包在盒内逐一实测，并随兼容道更新（离线集成覆盖见 `tests/integration/nodejs-{addons,frontend,pm,data,tools,web,sqlite,async-context}.test.ts` 与 `nodejs.test.ts`）。

| 分类 | 包与现状 / 替代 |
| --- | --- |
| ✅ npm 自选 Wasm 包 | `rolldown`（`@rolldown/binding-wasm32-wasi`）；`sharp`（`@img/sharp-webcontainers-wasm32` → `@img/sharp-wasm32`，`0.35.6` 自带单元测试 57/59［1833/1836］，与原生跑同 Wasm 包齐平，[compat/npm-data.md](compat/npm-data.md)）；`@tailwindcss/oxide`（`-wasm32-wasi`，Tailwind 4 + Vite 8 构建产物与原生用同 Wasm 包逐字节相同）；`oxc-resolver`、`@rspack/core`（仅对真实 registry 实测，无离线用例） |
| ✅ 替身（未列入可选依赖的 napi-rs Wasm 包） | `oxc-parser`、`oxc-transform`、`oxc-minify`、`unrs-resolver`（开脚本由其 postinstall 装，关脚本由替身补装，离线见 `nodejs-tools.test.ts`）、`@node-rs/argon2`、`@node-rs/bcrypt`、`@node-rs/xxhash`、`@node-rs/crc32`、`@napi-rs/image`（其中 `oxc-transform`/`minify`、`@node-rs/*`、`@napi-rs/image` 仅对真实 registry 实测，无单独离线用例） |
| ✅ 替身（另名 / 改 API / 纯 JS / 内置替代） | `esbuild`（`esbuild-wasm`）；`lightningcss`（`lightningcss-wasm`，兼 `FILES` 兜底 Yarn PnP）；`rollup`（`@rollup/wasm-node`）；`@parcel/watcher`（全版本钉 `@parcel/watcher-wasm@2.5.1`；依赖它与 `lightningcss` 的 `@tailwindcss/cli` 仅对真实 registry 实测，无离线用例）；`@swc/core`（`@swc/wasm` 适配层）；`sass-embedded`（`sass`）；`better-sqlite3`（≤ v12 与 v13 均落 `node:sqlite`，`13.2.0` 自带测试 305/361 见 [compat/npm-data.md](compat/npm-data.md)，覆盖面与限制见 [node-sqlite.md](node-sqlite.md)）；`pnpm` 12.9.1+（`@pnpm/wasm`；10/11 为纯 JS）；`typescript` 7（`typescript@~6.0.3`） |
| ➖ 可选依赖 / 自带 JS 回退 | `msgpackr-extract`（`msgpackr` 纯 JS）；`fsevents`（仅 macOS，盒内走 inotify）；`cpu-features`（`ssh2` 可选）；`bufferutil`、`utf-8-validate`（`ws` 纯 JS）；`dtrace-provider`（编译失败被自身吞掉、降为空实现） |
| ⚠ 部分可用 | `next`（`--webpack` 可用，Turbopack / `--rspack` 需原生绑定，见 [Next.js](#nextjs)）；`prisma` 7（`npm install`、`validate`/`format`/`generate` 与 `PrismaClient` 经 `@prisma/adapter-better-sqlite3` 或 `@prisma/adapter-pg` + `@electric-sql/pglite-socket`［连 PGlite］均可用；`migrate`/`db push` 需原生 `schema-engine` 报 `ENOEXEC`，见 [compat/npm-data.md](compat/npm-data.md)） |
| ❌ 无 Wasm / 仅原生二进制（有替代） | `sqlite3`（异步，用 `node:sqlite` / `better-sqlite3`，或纯 Wasm 方案 `node-sqlite3-wasm`［MIT，同步文件库，实测可用］/ `sql.js`［MIT，内存库可导出］）；`bcrypt`（`bcryptjs` 或 `@node-rs/bcrypt`）；`argon2`（`@node-rs/argon2`）；`node-sass`（已弃用，用 `sass`）；`sodium-native`（`libsodium-wrappers`）；`tree-sitter`、`@ast-grep/napi`（`web-tree-sitter`）；`onnxruntime-node`（`onnxruntime-web`）；`@resvg/resvg-js`（`@resvg/resvg-wasm`，API 不同）；`@napi-rs/canvas`、`canvas`（`canvaskit-wasm`，API 不同）；`re2`（`RegExp` 或 `re2-wasm`）；`oxlint`（ESLint）；`@biomejs/biome`（`@biomejs/wasm-nodejs` 仅有 API 无 CLI；用 Prettier/ESLint）；`turbo`（npm workspaces 脚本）；`@vscode/ripgrep`（盒内有 BusyBox `grep` 与按需 WALI `rg`，[userland.md](userland.md)） |
| ❌ 无 Wasm / 仅原生二进制（无直接替代） | `workerd`（`wrangler dev` 不可用）；`@sentry/cli`（盒外上传 source map）；`lmdb`；`node-pty`；`isolated-vm`；`deasync`；`classic-level` |

## 机制取舍与非直观坑

- **libc 探测为空**：`process.report.getReport()` 返回空壳（`{"libuv":[]}`），npm 与 `detect-libc` 报不出 glibc 也报不出 musl；仅影响声明 `libc` 的平台包，`wasm32` 包均不声明 `libc`，故 npm 自选不受影响（依赖 `detect-libc` 的 `lightningcss`、`@parcel/watcher` 在 `PACKAGES` 中同时登记 gnu/glibc 与 musl）。
- **为什么 `node-gyp` 拦在 `FILES` 而非 `npm_config_node_gyp`**：npm 11/12 的 arborist 不把该配置传给 run-script（只读传入 env）。拦在 `node-gyp/bin/node-gyp.js` 才能统一覆盖 npm 自带与项目自装的 node-gyp（含 `node-gyp-build`、`prebuild-install || node-gyp` 及仅含 `binding.gyp` 的默认脚本），且可选依赖失败照旧被 npm 吞掉。
  - **`better-sqlite3` ≤ v12 特例**：`@prisma/adapter-better-sqlite3` 等依赖 v12（凡走 `node-gyp` `install` 或 `bindings('better_sqlite3.node')` 的 v12 及更早版本均覆盖），`node-gyp/bin/node-gyp.js` 在其 `install` 脚本且 `node:sqlite` 可用时打印说明并退出 `0`；`bindings/bindings.js` 包装须替调用者预算 `module_root`，否则 `bindings` 会沿调用栈把替身文件误认作目标包。
- **替身运行期约束（Yarn PnP、Corepack、缓存与体积）**：
  - Yarn 4 PnP 的 `.pnp.cjs` 替换 `Module._resolveFilename`、不查 `/usr/lib/node`，因此仅挂在 `PACKAGES` 的原生包（如 `oxc-parser`、`@parcel/watcher`）在 PnP 下找不到替身，须改 `nodeLinker: node-modules` / `pnpm` 或在 `FILES` 补入口（`lightningcss/node/index.js` 即为此补；`FILES` / `EXECUTABLES` 项如 `esbuild`、`rollup`、`lightningcss`、`better-sqlite3`、`@swc/core`、`sass-embedded` 均可用）。
  - `ensure()` 启动内嵌 npm 时必须删除 `NODE_OPTIONS`（避免继承 Yarn PnP 的 `--require`/`--import` 钩子拖慢 15× 或超时）并传 `--global=false`（防止 `npm install -g` 穿透）。Corepack 缓存不在 `/node_modules/` 下，故 `standinFileKey` 另按路径后缀加同层 `package.json` `name` 匹配（供 `pnpm@12`）。
  - 首次触发替身须连 registry，之后缓存在 `($XDG_CACHE_HOME 或 ~/.cache)/h5box/standins/<spec>`（实测体积：`oxc-parser` Wasm 包约 1.8 MB、`@swc/wasm` 约 18 MB、`@parcel/watcher-wasm` 约 0.2 MB）；离线可按报错提示预装到缓存目录或在 `package.json` 写 `overrides`/`dependencies`。
  - **生效门控**：运行时的 `FILES` 钩子与 `EXECUTABLES` 环境变量注入仅认 `/usr/lib/h5box/standins.json` 列出的项（缺该文件则两者不生效）；`PACKAGES`（`/usr/lib/node/*`）与 `process.dlopen` 的 `advice()` 直接加载 `/usr/lib/h5box/standins.cjs`，只有镜像整套未打入替身文件（`standinEntries()`）时才零行为。
  - **`@swc/core` 适配层**（项目旁已有同版本 `@swc/wasm` 时 `local` 直接复用）：`@swc/wasm` 缺失的 `bundle`（已弃用）、`analyze`、`newMangleNameCache` 由适配层调用即抛；`jsc.experimental.plugins`（Wasm 插件）须另传插件字节、适配层未做，用到时由 `@swc/wasm` 报错。Next.js 用的是自身的 `@next/swc-wasm-nodejs`，不经 `@swc/core`。
  - **`sass-embedded` 走 `instead` 跳过原文件**：无原生编译器时 npm 会装上纯 JS 平台包 `sass-embedded-all-unknown`，但它不会说嵌入协议、编译必败，故直接截断原入口导出同版本 `sass`；该平台包已依赖 `sass` 且条目设 `local: true`，通常直接复用项目已有 `sass`、无需连网下载。
- **`process.dlopen` 与编 Wasm 版 Node-API 插件的硬约束**（`src/nodejs/bindings/addons.ts`）：
  - **不可用仓库 `wali-cc` 编，也不可过 `tools/prepare-wasm.mjs`**：`tools/toolchain/` 只有 WALI musl、没有 `wasi-libc`；插件跑在 Node 进程里，所需接口是 WASI 而非 WALI，且须保留独立线性内存（不加 Asyncify 与循环头信号检查，见 `tools/build-programs.mjs`）。Wasm 版 Node-API 插件从模块 `napi` 导入 Node-API 函数，导出 `napi_register_wasm_v1`、`malloc`、`free`、`memory`（或导入 `env.memory`）与函数表（`--export-table`），可选导出 `node_api_module_get_api_version_v1`：无 libc 最小插件用带 wasm32 目标的 `clang`（示例 `tests/programs/addons/napi-basic.c`）；需 libc / C++ 的用 `wasi-sdk` 或 Emscripten 配 `emnapi`（`wasm32-wasip1`，`-mexec-model=reactor -Wl,--export-table -Wl,--export=malloc,--export=free`）；Rust 用 napi-rs `--target wasm32-wasip1-threads` 按包加载。
  - **单线程限制与体积**：`process.dlopen` 拒绝导入 `wasi.thread-spawn` 的插件（每线程要起 Worker，须经 napi-rs 自带 `<name>.wasi.cjs` 加载器），不支持 `dlopen` flags。`@emnapi/core` / `@emnapi/runtime`（1.11.3，MIT）由 `tools/nodejs/build.mjs` 打进数据段 `internal/deps/emnapi`（首次用到才编译，引入时实测 `node.jsexe` 约增 180 KB，构建逐字节可复现）。加载 Wasm 插件与 napi-rs Wasm 包时有意压制 `node:wasi` 实验警告（`bootstrap.ts` `quietForWasmBindings`）。
  - 未在替身清单的包若运行期 `require` 不存在的 `.node`，仍报 Node 原生 `Cannot find module`；若文件存在且为 ELF / Mach-O / PE 机器码，`dlopen` 报 `ERR_DLOPEN_FAILED` 并附 `ALTERNATIVES` 替代建议。

## Next.js

- Next 16.4.6（离线夹具 `tests/fixtures/nextjs`，含 `nodejs-web.test.ts` 测 Cache Components）与 16.5.0（[compat/npm-web.md](compat/npm-web.md)）在 `--webpack` 下能开发、构建、运行；并发请求的 `headers()` / `cookies()` 各自隔离（依托 `AsyncLocalStorage`，做法与代价见 [node-async-context.md](node-async-context.md)）。
- **不可用路径**：默认 Turbopack 需原生绑定（Next 明确提示改用 `--webpack`）；`--rspack` 亦不可用（`@next/rspack-binding@1.0.3` 仅发原生平台包，无 `wasm32-wasi`）。
- **Wasm SWC 离线绕法**：联网时 Next 自动下载 `@next/swc-wasm-nodejs`（缓存 `~/.cache/next-swc`，解到 `node_modules/next/wasm`）；离线时须手动把项目里的包拷到 `node_modules/next/wasm/@next/`（上游 bug 见下文）。
- **实测数字**（盒内）：
  - 16.4.6 最小应用（`nextjs` 夹具）：`next dev --webpack` 约 1.5 s 就绪，`next build --webpack` 约 15 s（静态预渲染 `○ /` 同原生），`next start` 0.3 s 就绪；
  - 16.5.0 `create-next-app --yes` 默认模板（TS + Tailwind 4 + Cache Components，[compat/npm-web.md](compat/npm-web.md)）：`next build --webpack` 17.98 s（原生 14.30 s），`next dev --webpack` 9.48 s，`next start` 0.92 s（就绪 600 ms）。

## 调试

- **为何无 `node --inspect` 服务**：程序跑在浏览器 JS 引擎上，页面 JS 碰不到引擎调试接口，只能用浏览器自带开发者工具调试。
- **DevTools、Worker 与 `--inspect-brk`**：CJS 以 `//# sourceURL=/path/file.js`、ESM 以 `//# sourceURL=file:///path/mod.mjs` 编译；每 Node 进程是名为 `h5box-process` 的 Worker（内核默认预起 2 个空闲 Worker，DevTools 自动同步断点）。`--inspect-brk`（命令行或 `NODE_OPTIONS`）把入口模块首行插入 `debugger;` 重编（行号不变；DevTools 未开时为空操作），`--inspect` / `--inspect-brk` / `--inspect-wait` 启动时在 stderr 提示去向。CDP 自动化（`tests/e2e/steps/59-node-debugger.mjs`）须逐层 `Target.setAutoAttach`（页面 → `h5box-kernel` → `h5box-process`，内层 `waitForDebuggerOnStart: true`）才能抢在首行前设断点。
- **`node:inspector` 桩的取舍**：设 `hasInspector: true`（`process.features.inspector === true`，`v8_enable_inspector: 0`）并让 `url()` 返回 `undefined`，使只探测是否在调试的程序（如 Next.js）不崩；`open()` 抛 `ERR_INSPECTOR_NOT_AVAILABLE`、`waitForDebugger()` 抛 `ERR_INSPECTOR_NOT_ACTIVE`；`Session` 允许 `connect()` 但每条命令立即同步以 `ERR_INSPECTOR_COMMAND` 应答——**理由**是 Node REPL 的预览与补全走 `Session`、遇错即跳过从而照常工作，**代价**是依赖 V8 Profiler CDP 的覆盖率工具（Jest `--coverageProvider=v8`、`@vitest/coverage-v8`）被明确拒绝（改用 Istanbul 覆盖率，[compat/npm-tools.md](compat/npm-tools.md)）。
- **未验证项**：仅 Chromium 经 CDP 自动化验证（`59-node-debugger.mjs`）；Playwright 不在 Firefox / WebKit 提供调试协议，两者的 Worker 调试与 `//# sourceURL` 断点**尚未手工验证**（Firefox 预期可用，Worker 列在“线程”下；WebKit 的 Web Inspector 在“源代码”的 Worker 栏，但须注意 JSC 对字符串编译代码在 `err.stack` 中不认 `//# sourceURL`，见 [architecture.md](architecture.md#与-v8-相容的调用栈)，实测断点与脚本名归属时须留意）。

## 已知限制

- **`pnpm` 12**：`12.0.0–12.9.0` 无 `@pnpm/wasm`（12.9.1 起才发），报 `H5BOX_STANDIN_UNAVAILABLE`；`@pnpm/wasm` 主动拒绝 `NODE_EXTRA_CA_CERTS`（代理重签环境改用纯 JS 的 pnpm 11 或 npm / Yarn，[compat/npm-pm.md](compat/npm-pm.md)）。
- **`@parcel/watcher-wasm` 事件差异**：报出的事件比原生多（一次写入发 create + update），与其在浏览器、StackBlitz 行为一致。
- **无 Wasm 的原生程序与异步 `sqlite3`**：无 Wasm 构建的原生可执行文件（`turbo`、`workerd`、`@sentry/cli`、`oxlint`、Prisma `schema-engine`、Next Turbopack/`--rspack`）无解，`@biomejs/wasm-nodejs` 只有 API 无 CLI 未封装；异步 `sqlite3` 包未做替身（估 500–700 行，连同 `better-sqlite3` / WAL 限制见 [node-sqlite.md](node-sqlite.md)）。

## 已知的上游问题与绕法

均在原生 Node 上即可复现，按仓库约定不上报，仅记录绕法：

- **`@parcel/watcher-wasm` 2.5.4–2.6.0 一加载即崩溃**：2.5.4 起 `watcher.wasm` 漏导出 `__indirect_function_table`（`WebAssembly.Module.exports` 中 `kind === 'table'` 为 `[]`，2.5.1 有），导致 `napi-wasm` 1.1.0 在 `Environment.createFunction` 调 `env.table.get(cb)` 抛 `TypeError`。上游须链接加 `--export-table`；**绕法**：替身全版本钉 `2.5.1`（API 相同），上游修好后改回同版本。
- **Next.js 找不到 `node_modules` 里的 `@next/swc-wasm-nodejs`（16.4.6）**：`next/dist/build/swc/index.js` 的 `loadWasmRawBindings('')` 对裸包名做 `import(pathToFileURL('@next/swc-wasm-nodejs').toString())`，解析到当前目录而非 `node_modules`，离线即报 `Failed to load SWC binary`。上游须改为 ``import(`${pkg}/wasm.js`)`` 或先 `require.resolve`；**绕法**：联网让 Next 自下，离线把包拷到 `node_modules/next/wasm/@next/`。
- **Vite 8.0–8.3 配的 Rolldown Wasm 绑定偶发崩溃**：`@rolldown/binding-wasm32-wasi` ≤ 1.3.3 编入 `parking_lot_core` 0.9.12，其 wasm 停靠器直接 panic，盒内空操作 `sched_yield` 在 CPU 超订时更易撞上；绑定 1.3.4（Vite ≥ 8.4）已升至 `parking_lot_core` 0.10.0 修复。**绕法**：升到 Vite ≥ 8.4（查因与复现数字见 [rolldown-wasm-panic.md](rolldown-wasm-panic.md)）。
