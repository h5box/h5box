# node:sqlite 与 better-sqlite3（box 里的 Node.js）

> 现状：SQLite 3.54.1（同 Node v26.13.1）编入唯一原生库 `node-native.wasmlib`（`-Os`，构建与当前体积见 [toolchain.md](toolchain.md#nodejs-运行时的原生库)，单库约束见 [architecture.md](architecture.md#原生库brotli-与-zstandard)），`src/nodejs/bindings/sqlite.ts` 照 `node_sqlite.cc` 移植、`lib/sqlite.js` 不改；`--experimental-sqlite` 与 `--experimental-webstorage`（`--localstorage-file` 持久化底层走 `sqlite` 绑定）均随原生库默认开启，无原生库时不可用。文件与锁经 `os_unix.c` + WALI 落到内核，与 Python、`sqlite3` 共用 `tools/toolchain/sqlite-noshm.c`；`better-sqlite3`（≤ v12 与 v13）由 `src/nodejs/standins.cjs` 落到 `DatabaseSync`（其余插件见 [node-addons.md](node-addons.md)）。

## 运行时取舍与非直观机制

- **异常不穿透 Wasm**：JS 回调异常先暂存、回到入口再抛，并置 `ignoreNext`（Node 的 `SetIgnoreNextSQLiteError`）忽略随之而来的一次 SQLite 错误。
- **GC 回收与执行线程**：`FinalizationRegistry` 替代 V8 析构函数释放未显式关闭的库/语句/会话（实测 30 万次不保留结果的 `prepare` 不耗尽 Wasm 内存）；查询与 `backup()` 均在**调用线程**执行（`backup()` 经 `loop.afterPool` 在轮询阶段按步进行，无后台线程池）。
- **每线程一库、Wasm 内存与线程级锁记账**：每 worker 线程独享原生库实例与 `SQLITE_THREADSAFE=0` SQLite（`SQLITE_MAX_MMAP_SIZE=0`，不映射库文件；页缓存、`sqlite3_soft_heap_limit` 按线程隔离，数百 MiB 级字符串/blob 会先在 Wasm 线性内存 OOM 而非 `ERR_STRING_TOO_LONG`）。因各线程不共享 SQLite 内部的 `unixInodeInfo` 锁表，`bindings/native.ts` 传 `threadLocks: true` 让 WALI 给 `fcntl` 置 `lk.thread = 1`，内核改按线程（`task`）而非进程 fd 表记账并在线程退出时释放，使同进程两个 worker 线程像原生 Node 一样互相锁住（内核 `fcntl`/OFD/`flock` 对照 Linux 6.18 的 `tests/programs/locks.c` 验证通过，`flock` 锁类型转换非原子且与 fcntl 互不相见；见 [architecture.md](architecture.md#进程之间传递描述符命名信号量共享映射)）。
- **跨程序互操作证据**：`tests/integration/sqlite-cases.ts` 的 `INTEROP_SCRIPT` 验 Node、Python、`sqlite3` 并发各 150 事务（`BEGIN IMMEDIATE`，20 s 忙等）全部落盘且 `integrity_check` 为 ok，以及 `cache_size=2` 迫使脏页溢出后 `kill -9` 留下的热日志回滚清除（实测三组方向：Python 被杀由 Node 恢复，Node 被杀分别由 Python 与 `sqlite3` 恢复；同一脚本在真实 Linux 跑出相同输出）。实测耗时：真实 Linux（Node 22 + python3 + sqlite3 3.54.1）1.2 s，盒内 Node 宿主约 15 s（含启动），早期 Chromium 实测 9.4 s（当前 `tests/e2e/steps/61-node-sqlite.mjs` 仅跑浏览器跨 Web Worker 线程互锁用例，其余 API/互操作/WAL 仅在 Node 集成测试 `tests/integration/nodejs-sqlite.test.ts` 运行）。

## 无共享内存下的 WAL 约定

盒内 `MAP_SHARED` 为各进程私有副本，`-shm` 索引变更跨进程不可见：重编前用默认 `unix` VFS 实测，一方提交后另一方看不见、再提交会**静默覆盖先提交的帧且 `integrity_check` 仍报 ok**（真实 Linux 同场景不丢行）。盒内三个 SQLite（`node:sqlite`、Python、`sqlite3`）共用 `tools/toolchain/sqlite-noshm.c`（`-DSQLITE_EXTRA_INIT=sq_init`）统一兜底：

- **默认 VFS `unix-noshm`**：去掉文件表的 `xShm*` 方法，`PRAGMA journal_mode=WAL` 不报错并保持 `delete`，多进程照常用回滚日志 + fcntl 并发读写（`SHARING_SCRIPT` 验三方无 `-wal`/`-shm` 且不丢行）。
- **独占锁模式可用 WAL**：先 `PRAGMA locking_mode=EXCLUSIVE` 再切 WAL，索引放连接私有内存、无 `-shm`。
- **已有 WAL 库自动转独占**：自动扩展 `wal_exclusive` 检 `main` 库头偏移 18、19 任一字节为 2 后执行 `PRAGMA main.locking_mode=EXCLUSIVE`，持有期间其余连接/进程得 `database is locked`，关闭后放开。
- **只读打开 WAL 库必失败**：独占锁需写锁，报 `SQLITE_CANTOPEN`（SQLite 自动加前缀 `automatic extension loading failed: `）并提示读写打开或以 `PRAGMA journal_mode=DELETE` 转换。
- **显式 `?vfs=unix` 与内核兜底**：单进程内可用共享内存 WAL，另一进程再开按前述自动扩展转独占并得 `database is locked`。对自带 SQLite 或直接共享映射的程序，内核（`src/kernel/mm.ts`）拒绝第二活进程对同一文件做可写冲突的 `MAP_SHARED` 并返回 `ENODEV`（只读对只读照常，对方 `munmap` 或退出后放开；`/dev/shm` 豁免给命名信号量；`fork` 继承的映射拒绝不了，父子会静默写各自副本，见 [architecture.md](architecture.md#进程之间传递描述符命名信号量共享映射)）；真实 Linux `LD_PRELOAD` 与盒内实测确认 SQLite 遇 `ENODEV` 报 `SQLITE_IOERR_SHMMAP`（`disk I/O error`），不静默降级也不崩溃，且已开着库的一方照常不受影响。

## better-sqlite3 替身：契约、差异与覆盖面

- **跨版本拦截**：v13 拦截 `lib/binding.js`；≤ v12（如 Prisma 7 依赖的 `12.11.1`）由 `node-gyp` 替身在 `better-sqlite3` 的 `install` 脚本中且 `node:sqlite` 可用时退出 0 放行，并包装 `bindings/bindings.js` 仅对 `better_sqlite3(.node)` 回落（替调用者先算 `module_root`，防 `bindings` 从栈上误认替身文件），同时兼容 `setErrorConstructor` 与 3 参数 `prepare`。每份 `better-sqlite3` 各自持有一个插件对象（同进程 v12/v13 互不串 `SqliteError`）；显式传 `nativeBinding` 时照原路径走。
- **跨模块私有契约与行为对齐**：替身经原型不可枚举符号 `Symbol.for('h5box.sqlite.internals')` 向 `node:sqlite` 取 3 项私有能力（语句参数名与 `sqlite3_stmt_readonly`、连接 `sqlite3_total_changes64`、同步按步 `backup`），并经 `createModule` 选项以同一符号传入 `'omittedUndefined'` 标记，让 `node:sqlite` 将省略的隐藏参数填为 `undefined`，从而由替身在遇到显式 SQL `NULL` 时跳过生成器。为对齐行为，替身以 `readBigInts: true` 读整数再按 `safeIntegers` 有损转 `Number`，并在首条语句前不等待锁地设 16 MB 页缓存（`PRAGMA cache_size=-16000`）。
- **与原生差异及 v13.2.0 自带套件（305/361 通过、56 败，原生 linux-x64 360/363；明细见 [compat/npm-data.md](compat/npm-data.md)）**：
  - `new Database(fd)` 不支持（34 败，上游依赖专有 C++ VFS，盒内补齐需在 `node-native` 实现等价 C VFS）；非独占 WAL 与 `AtExit`（8 败：`journal_mode` 保持 `delete`、关闭删 `-wal`/`-shm`、只读连接设 WAL 报错、`wal_checkpoint` 4 项、`AtExit` 1 项）；原生 `.node` 与 `loadExtension`（4 败，其中 3 项原生同败）。
  - C 侧虚表（6 败）：`sqlite.c` 仅实现固定 schema 的表定义对象（eponymous），缺三项能力——带参数工厂函数（`CREATE VIRTUAL TABLE ... USING mod(...)`，4 项）、对 eponymous 模块设 `xCreate = NULL` 以默认禁 `CREATE VIRTUAL TABLE`（1 项）、在 `vt_best_index` 拒绝隐藏列非 `=` 约束（1 项）；省略参数与显式 `NULL` 已支持。
  - 编译选项差异（3 败）：沿用 Node `sqlite.gyp` 而非 `better-sqlite3` `deps/defines.gypi`，缺 `SQLITE_ENABLE_UPDATE_DELETE_LIMIT`（`UPDATE/DELETE … LIMIT` 报语法错）、`SQLITE_TRACE_SIZE_LIMIT=32`（`verbose` 不截断长参数；开启会改变 `node:sqlite` 自身的 `expandedSQL`）、`STAT4`、`soundex()`、`SQLITE_LIKE_DOESNT_MATCH_BLOBS`；另 `node:sqlite` 固定 `OPEN_URI`，`file:` 开头文件名按 URI 解释（原生为 `SQLITE_USE_URI=0`）。
  - 跨 realm 普通对象（`24.statement.bind.js`，1 败）：`standins.cjs` 的 `isPlainObject` 已按原型链判空，失败因盒内单 realm 模拟 `vm` 与宿主共用 `Object.prototype`，测试前置断言先败。
- **ORM 与回归**：`nodejs-sqlite.test.ts` 回归整份通过的 19 个测试文件（151 项，0 败）及 Drizzle 0.45.4 / Kysely 0.29.9（输出与原生逐字相同）；Prisma 7（`@prisma/adapter-better-sqlite3`，依赖 v12.11.1）与 `drizzle-kit` 亦通（[compat/npm-data.md](compat/npm-data.md)）。

## 测试基线、代价与 `-Os` 取舍

- **Node `test-sqlite-*`（`run-node-tests.mjs --areas sqlite`）**：**14/23 直接通过**；余下 9 个文件为：5 个因宿主 Node 22 V8 不认 `using` 整文件解析失败（把 `using` 换写为 `const` 后：database 51/51、named-parameters 12/12、diagnostic-channel 11/12、session 40/43、statement 91/95）；`backup`、`template-tag`、`virtual-table` 3 个各只败在要 `--expose-gc` 的用例（`global.gc`，盒内进程不能单独打开）；`test-sqlite.js` 仅 1/21 子测试败在非独占 `PRAGMA journal_mode=WAL` 返回 `delete`（[compat/node-misc.md](compat/node-misc.md)）。将上述 `using` 换写后，除 WAL 外的残余失败全落入三类：要 `--expose-gc`（4 项）、宿主 V8 缺 `using`/`SuppressedError`（3 项）、构造超过 512 MiB 字符串在 Wasm 内存先 OOM 而非 `ERR_STRING_TOO_LONG`（2 项）。
- **CPython `test_sqlite3`（盒内 `python3 -m unittest test.test_sqlite3`）**：**506/514 通过、8 跳过**（64 位 4、未编入 `_testcapi` 3、未开 FTS4 1）、0 失败；换 `unix-noshm` 前后不变。
- **合入 SQLite 时的体积与启动增量（同树 A/B，Node 宿主同 box 新旧交替 12 次中位数）**：`node-native.wasmlib` 增 1.15 MB（`1,126,318 → 2,275,615 B`，`gzip -9` `434,699 → 919,524 B`），`node.jsexe` 当时 `6,385,936 → 7,997,334 B`（`gzip -9` `1,745,874 → 2,401,921 B`，+641 KiB：库 ~614 KiB + 绑定 JS ~27 KiB，未用 SQLite 的进程亦下载）；`node -e 0` `107→113` / `111→113 ms`（+2–6%）；首用原生库（一次 Brotli 压缩）`145→164` / `154→181 ms`（+19–27 ms，每进程每线程一次编译更大 Wasm）。因启动仅增数个百分点，**不拆第二原生库**（否则破坏每进程 1 块原生库 Wasm 内存以省 Chromium 额度）。
- **`-Os` vs `-O2` 实测（box 内 Node 宿主交替 3 轮中位数，ms）**：`-Os` 小 **589 KB** 且速度在噪声内，定用 `-Os`：

| 负载 | `-Os` | `-O2` |
|---|---:|---:|
| 单事务插入 20 万行 | 653 | 600 |
| 建索引 + 5 万次索引查找 | 3069 | 3132 |
| 5000 × 20 万行连接 ×5 | 245 | 233 |
| FTS5：2 万篇建索引 + 2000 次查询 | 690 | 785 |
| 合计 | 4927 | 5173 |

## 其余限制与暂不做

- **机器码扩展不可加载**：`SQLITE_OMIT_LOAD_EXTENSION`，启用 `allowExtension` 后调用 `loadExtension()` 报 `ERR_LOAD_SQLITE_EXTENSION`。
- **异步 `sqlite3` 包替身（暂不做）**：需 `node-gyp` 放行 + 接管 `lib/sqlite3-binding.js` 经 `DatabaseSync` + `setImmediate` 模拟（估 500–700 行），且长查询仍同步卡住事件循环（原生在线程池）；现用 `node:sqlite` 或 `better-sqlite3`。
- **跨进程共享已编译原生库 `WebAssembly.Module`（暂不做）**：同 box 内编译一次后分发给各进程 Worker，可省每进程/每线程首用 +19–27 ms 编译开销，所有用原生库的进程均受益。
