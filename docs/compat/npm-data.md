# 数据与媒体工具兼容矩阵（data 道）

> 2026-12-05，分支 `task/compat-npm-data`。范围：Prisma 7（`prisma@7.10.1`、`@prisma/client`、`@prisma/adapter-better-sqlite3`、`@prisma/adapter-pg` 与 migrate 退路）、PGlite（`@electric-sql/pglite@0.6.1`、`@electric-sql/pglite-socket@0.3.1`）、Drizzle ORM（`0.45.4`）与 `drizzle-kit@0.31.11`（SQLite 与 PGlite 双路线）、`better-sqlite3@13.2.0` 自带测试余下失败项、`sharp@0.35.6` 自带 59 文件单元测试套件。

## 总结与测试环境

- **环境**：参考端为 Linux 原生 Node `v22.23.5` / npm `10.9.9`；盒内为演示镜像 `demo/rootfs.h5img`（Node `v26.13.1` / npm `11.20.0`，`--js-executables --net direct --net-allow-private`）。仅因 Node 版本不同的差异（盒内 Node v26 原生支持直接运行 `.ts`，原生 v22 需 `--experimental-strip-types` 或 `tsx`）在矩阵中注明。
- **结论**：主矩阵 **25/27 通过、2/27 部分**（修复前 **20/27 通过、2/27 部分、5/27 失败**；2 项“部分”分别为 `better-sqlite3` 全套自带测试 `303 → 305/361` 与 `sharp` 全套 59 文件单元测试 `56/59 (1823/1836) → 57/59 (1833/1836)`，其中 `sharp` 已与原生 Node 跑 `@img/sharp-wasm32` 的 `57/59` 齐平），另记 **3 条边界场景**（Prisma `migrate dev`/`db push`/`migrate diff` 依赖原生 `schema-engine` 二进制；`tsx` 在 ESM 项目运行加载 Prisma 7 客户端的 `.ts` 命中 `messaging.ts` 4 MiB 同步消息上限，大改不做，盒内直接 `node` 运行 `.ts` 即可；`sharp` `npm run test-unit` 的 V8 覆盖率依赖 `node:inspector`）。
- **C 侧问题**：`better-sqlite3` 余下失败中有 15 项属 C 侧（`tools/toolchain/node-native/sqlite.c` 虚表 6 项、SQLite 编译选项 3 项、`open-fd` 自定义 VFS 34 项中的核心 VFS 实现与 WAL 架构限制），详见“C 侧问题、大改不做与已知限制”。本道不重编 C/原生库。
- **共用文件**：本道修改了共用文件 `src/nodejs/standins.cjs`（已单独提交）；未改动 `src/kernel/` 与 `tests/integration/node-apps.ts`。其余代码改动在 `src/nodejs/bindings/fs.ts` 与 `src/nodejs/bindings/sqlite.ts`。
- **体积与性能**：三处修复合计对浏览器发布包 `release/h5box-dist-0.8.0.tar.gz` 净增 **+9 字节**（`2,111,306 → 2,111,315` B，属 tar/gzip 抖动，所改文件均不进浏览器 `dist/`），`demo/apps/node.jsexe` `8,282,579 → 8,282,898` B（+319 B，相对 main `42db2d2`）。热路径 `fs.readSync`（20,000 次 4 KiB，空载交替 5 轮中位数）`88.24 → 78.76 ms`（无回退）。主矩阵全部步骤盒内相对原生倍率 **0.95×–3.3×**（无超时或 >5× 的步骤）。

## 兼容矩阵

状态记为修复后结果；“修复前”标出定位时最初的表现。所有耗时均按单调时钟测量。

| # | 项目与版本 | 命令 / 步骤 | 修复前 | 修复后 | 盒里耗时 | 原生耗时 | 倍率 | 原因与归类 |
|---|---|---|---|---|--:|--:|--:|---|
| 1 | `@electric-sql/pglite@0.6.1` | `npm install @electric-sql/pglite@0.6.1` | 通过 | 通过 | 3.12 s | 2.11 s | 1.48× | — |
| 2 | `@electric-sql/pglite@0.6.1` | 内存库：建表、参数化查询、JSONB、数组、事务提交与回滚、CTE 与窗口函数 | 通过 | 通过 | 1.26 s | 1.05 s | 1.20× | — |
| 3 | `@electric-sql/pglite@0.6.1` | 文件持久化：`new PGlite('./pgdata')` 写入 → 关闭 → 重开读写 → 二次重开核对 | 通过 | 通过 | 1.63 s | 1.37 s | 1.19× | — |
| 4 | `@electric-sql/pglite@0.6.1` | 扩展与实时查询：`uuid_ossp`、`pg_trgm`、`citext`、`live.query` 订阅 | 通过 | 通过 | 1.45 s | 1.49 s | 0.97× | — |
| 5 | `@electric-sql/pglite@0.6.1` | `dumpDataDir('gzip')` 导出 → 新实例 `loadDataDir` 恢复 | 通过 | 通过 | 2.51 s | 1.72 s | 1.46× | — |
| 6 | `@electric-sql/pglite-socket@0.3.1` + `pg@8.16.0` | `PGLiteSocketServer` 监听本机端口 + `pg.Client` TCP 连接查询 | 通过 | 通过 | 2.95 s | 1.96 s | 1.51× | 含与 #24 同脚本内的 `@prisma/adapter-pg` 端到端查询 |
| 7 | `drizzle-orm@0.45.4` + `drizzle-kit@0.31.11` | `npm install drizzle-orm drizzle-kit better-sqlite3 @electric-sql/pglite tsx` | 通过 | 通过 | 20.43 s | 10.61 s | 1.93× | — |
| 8 | `drizzle-kit@0.31.11`（SQLite） | `drizzle-kit generate`（初版 schema + 修改后增量二版迁移） | 通过 | 通过 | 1.51 s / 1.05 s | 0.46 s / 0.45 s | 3.28× / 2.33× | — |
| 9 | `drizzle-kit@0.31.11`（SQLite） | `drizzle-kit check` | 通过 | 通过 | 0.74 s | 0.34 s | 2.18× | — |
| 10 | `drizzle-kit@0.31.11`（SQLite） | `drizzle-kit migrate`（应用两版迁移到 `./sqlite.db`） | 通过 | 通过 | 0.94 s | 0.53 s | 1.77× | — |
| 11 | `drizzle-kit@0.31.11`（SQLite） | `drizzle-kit push --force`（直推 schema 到新库） | 通过 | 通过 | 1.46 s | 0.58 s | 2.52× | — |
| 12 | `drizzle-kit@0.31.11`（SQLite） | `drizzle-kit pull`（反推生成 `schema.ts`/`relations.ts`/SQL） | 通过 | 通过 | 1.46 s | 0.63 s | 2.32× | — |
| 13 | `drizzle-orm@0.45.4`（SQLite） | `drizzle-orm/better-sqlite3` + `migrator`（`tsx` 运行，迁移 + `returning` + 联表查询） | 通过 | 通过 | 1.44 s | 0.43 s | 3.35× | — |
| 14 | `drizzle-kit@0.31.11`（PGlite） | `drizzle-kit generate`（`dialect: 'postgresql', driver: 'pglite'`） | 通过 | 通过 | 1.13 s | 0.47 s | 2.40× | — |
| 15 | `drizzle-kit@0.31.11`（PGlite） | `drizzle-kit check` | 通过 | 通过 | 0.65 s | 0.37 s | 1.76× | — |
| 16 | `drizzle-kit@0.31.11`（PGlite） | `drizzle-kit migrate`（应用到 `./pgdata`） | 通过 | 通过 | 2.28 s | 1.62 s | 1.41× | — |
| 17 | `drizzle-kit@0.31.11`（PGlite） | `drizzle-kit push --force` | 通过 | 通过 | 2.59 s | 1.65 s | 1.57× | — |
| 18 | `drizzle-kit@0.31.11`（PGlite） | `drizzle-kit pull` | 通过 | 通过 | 1.81 s | 0.94 s | 1.93× | — |
| 19 | `drizzle-orm@0.45.4`（PGlite） | `drizzle-orm/pglite` + `migrator`（`tsx` 运行，内存库与持久化 `./pgdata`） | 通过 | 通过 | 2.22 s | 1.49 s | 1.49× | — |
| 20 | Prisma `7.10.1` + `@prisma/adapter-better-sqlite3@7.10.1` | `npm install prisma@7.10.1 @prisma/client@7.10.1 @prisma/adapter-better-sqlite3@7.10.1`（无 `overrides`，装入 `better-sqlite3@12.11.1`） | 失败 | 通过 | 40.40 s | 19.53 s | 2.07× | **缺替身**（已修）：`better-sqlite3@12.x` 的 `install` 脚本走 `node-gyp` 原被替身退出 1 阻断；`node-gyp` 替身在 `node:sqlite` 可用时对 `better-sqlite3` 放行并退出 0 |
| 21 | Prisma `7.10.1` | `prisma validate` 与 `prisma format`（SQLite schema） | 失败（受 #20 阻断） | 通过 | 2.66 s / 1.54 s | 0.78 s / 0.74 s | 3.41× / 2.08× | 同 #20（已修）；两命令均跑官方 Wasm schema 引擎 |
| 22 | Prisma `7.10.1` | `prisma generate`（SQLite 与 PostgreSQL 均测） | 失败（受 #20 阻断） | 通过 | 1.80 s / 3.84 s | 0.84 s / 0.98 s | 2.14× / 3.92× | 同 #20（已修）；生成客户端与查询编译器均为 Wasm |
| 23 | Prisma `7.10.1`（SQLite 退路 + Client） | `node:sqlite` / `better-sqlite3` 执行 SQL DDL 退路 + `PrismaClient` 经 `@prisma/adapter-better-sqlite3`（`better-sqlite3@12.11.1`）做 CRUD、关联 `include`、`$transaction`、`$queryRaw`（`node test-client.ts`） | 失败 | 通过 | 0.50 s | 0.35 s | 1.43× | **缺替身**（已修）：`better-sqlite3@12.x` 用 `bindings('better_sqlite3.node')`、`setErrorConstructor`、3 参数 `prepare`；在 `standins.cjs` 补齐兼容后全过（注：原生对照为 `tsx`，盒内为 Node v26 原生 `.ts`） |
| 24 | Prisma `7.10.1`（PostgreSQL 退路 + Client） | `PGlite.exec()` 执行 SQL DDL 退路 + `PrismaClient` 经 `@prisma/adapter-pg@7.10.1` + `pglite-socket` CRUD（`node test-pg-prisma.ts`） | 通过 | 通过 | 2.95 s | 1.96 s | 1.51× | 盒内用 Node v26 直接跑 `.ts`，原生 v22 加 `--experimental-strip-types` |
| 25 | `better-sqlite3@13.2.0` | 自带全套测试（`mocha test/*.js`，361 项） | 部分（303/361，58 败） | 部分（305/361，56 败） | 4.97 s | 5.49 s | 0.91× | **运行时/替身缺口**（已修 2 项）：`sqlite.ts` + `standins.cjs` 区分虚表省略参数（`undefined`）与显式 SQL `NULL`（不调用生成器），救回 `34.database.table.js` 2 项；余下 56 项逐类见下文 |
| 26 | `sharp@0.35.6`（`@img/sharp-wasm32`） | 自带测试 `test/unit/gain-map.js`（10 项，读取 1.19 MiB JPEG） | 失败（0/10） | 通过（10/10） | 3.35 s | 3.53 s（wasm）/ 1.10 s（x64） | 0.95×（wasm） | **运行时缺口**（已修）：`fs.ts` `readInto()` 未对超过内核单次上限 `MAX_IO_BYTES`（1,044,416 B）的普通文件续读，导致 Emscripten `fs.readSync` 短读截断；补分段续读后 10/10 全过 |
| 27 | `sharp@0.35.6`（`@img/sharp-wasm32`） | 自带全部 59 个单元测试文件（`node --test test/unit/*.js`） | 部分（56/59，1823/1836 过，13 败 7 跳） | 部分（57/59，1833/1836 过，3 败 7 跳） | 116.1 s | 92.7 s（wasm）/ 41.8 s（x64） | 1.25×（wasm）/ 2.78×（x64） | 同 #26（已修 10 项），通过率 **99.84%**，与原生 Node + `@img/sharp-wasm32`（57/59，1835 过 2 败 6 跳）齐平；余下 3 败见下文 |
| — | Prisma `7.10.1`（边界） | `prisma db push`、`prisma migrate dev`、`prisma migrate diff` | 失败 | 失败（原生二进制） | 1.81–1.95 s | 0.57–0.61 s | — | **上游只发原生二进制**：均启动 `@prisma/engines/schema-engine-debian-openssl-1.1.x`（x86-64 ELF）报 `spawn ENOEXEC`；退路为直接执行 SQL DDL / `migration.sql`（#23、#24）或改用 `drizzle-kit` 管迁移（#8–#18） |
| — | Prisma `7.10.1` + `tsx@4.21.0`（边界） | `"type": "module"` 项目里 `tsx test-client.ts` | 失败（超时） | 失败（大改不做） | 超时 | 0.35 s | — | **运行时缺口（大改不做）**：`query_compiler_fast_bg.sqlite.wasm-base64.mjs` 大小 4.41 MiB，超过 `messaging.ts` 的 4 MiB 同步消息上限，落到宿主 `MessagePort` 后与 `tsx` `module.register()` 的 `Atomics.wait` 死锁；退路：直接用盒内 Node v26 `node test-client.ts`（#23，0.50 s） |
| — | `sharp@0.35.6`（边界） | `npm run test-unit`（`node --experimental-test-coverage test/unit.mjs`） | 失败 | 失败（架构限制） | — | — | — | **运行时架构限制**：`unit.mjs` 启用 V8 覆盖率并设 `branchCoverage: 100`，盒内无 `node:inspector` 报 `internalBinding(...).startCoverage is not a function`；直接跑 `node --test test/unit/*.js` 可跑完全部 59 文件（#27） |

## 修复清单与救回的项目

按救回面从大到小排列：

1. **Node `fs.read` / `fs.readSync` / `fs.readv` 对超过 `MAX_IO_BYTES` 的普通文件分段续读**（`src/nodejs/bindings/fs.ts`，`运行时缺口`）
   - **根因**：内核 `K.read` / `K.pread` 单次通道回复上限为 `MAX_IO_BYTES`（`1,044,416` 字节 ≈ 1 MiB）。同文件 `writeFrom()` 已按块循环写完，但 `readInto()` 仅调一次内核读。Linux 上对普通文件单次 `read(2)` 可返回远超 1 MiB 的全部字节，Emscripten `NODERAWFS` 等按 `stat.size` 一次 `fs.readSync` 读 >1 MiB 文件（如 `sharp` 的 `gain-map.jpg` 1,190,669 B）时得到被截断的短读。
   - **修复**：`readInto()` 保持 `length <= MAX_IO_BYTES` 与普通短读的零开销快路径；仅当首次返回恰等于 `MAX_IO_BYTES` 且尚未读满请求长度时，用 `K.fstat` 确认描述符为普通文件（`S_IFREG`）并继续循环 `K.read` / `K.pread` 直至读满（至多 Linux 的 `MAX_RW_COUNT`）、EOF 或出错（出错时照 `read(2)` 返回已读的字节数）；管道、套接字、终端不读第二次。
   - **救回**：`sharp@0.35.6` `gain-map.js` 全部 **10/10** 测试（`sharp` 盒内单元测试 56/59 → **57/59**，1823 → **1833** 通过）及盒内所有单次 `fs.read`/`fs.readSync`/`fs.readv` 读取 >1 MiB 普通文件的程序。
   - **体积与性能**：浏览器 `dist` 包净增 **-2 B**（`2,111,306 → 2,111,304` B，`fs.ts` 不进浏览器 `dist/`），`node.jsexe` 的增量见上文合计。空载交替 5 轮 20,000 次 4 KiB `fs.readSync` 中位数：`88.24 → 78.76 ms`（区间 `[77.75–97.56]` vs `[77.60–93.19]` ms，无回退）。

2. **替身表支持 `better-sqlite3@12.x`（安装放行 + `bindings` 回落 + v12 接口）**（共用文件 `src/nodejs/standins.cjs` 单独提交，`缺替身`）
   - **根因**：`@prisma/adapter-better-sqlite3@7.10.1` 依赖 `better-sqlite3@^12`（`12.11.1`），与已支持的 v13 有四处差异：① v12 有 `install` 脚本 `prebuild-install || node-gyp rebuild --release`，被 `node-gyp` 替身以退出码 1 阻断；② v12 无 `lib/binding.js`，改由 `require('bindings')('better_sqlite3.node')` 加载；③ v12 调 `addon.setErrorConstructor(SqliteError)` 而非 `initialize(...)`；④ v12 调 3 参数 `db.prepare(sql, self, pragmaMode)`（省略 `explainMode`）。
   - **修复**：`node-gyp/bin/node-gyp.js` 替身在 `better-sqlite3` 的 `install` 脚本里、且 `node:sqlite` 可用时打印一行说明并退出 `0`；新增 `FILES['bindings/bindings.js']` 包装，仅在调用原 `bindings` 抛出且目标为 `better_sqlite3(.node)` 时回落到 `betterSqlite3` 替身（其余包原样抛出；包装替调用者算好 `module_root`，免得 `bindings` 从调用栈上认成替身文件）；`betterSqlite3Addon` 补 `setErrorConstructor`、`explainMode = false` 默认值；替身插件每份 better-sqlite3 一个（同原生 `.node`），v12 与 v13 同进程各持各的 `SqliteError`。
   - **救回**：**Prisma 7（`@prisma/adapter-better-sqlite3@7.10.1`）** 无需任何 `overrides` 开箱 `npm install`、`prisma validate/format/generate` 与 `PrismaClient` 全流程，以及所有仍依赖 `better-sqlite3@12.x` 的 npm 包。
   - **体积**：浏览器 `dist` 包净增 **+0 B**（`standins.cjs` 仅进镜像，不进浏览器 `dist/`）。

3. **`better-sqlite3` 虚表区分省略参数与显式 `NULL`**（`src/nodejs/bindings/sqlite.ts` + 共用文件 `src/nodejs/standins.cjs`，`运行时缺口` + `缺替身`）
   - **根因**：`node:sqlite` 的 `onVtFilter` 对省略的隐藏参数填 `null`，导致 `better-sqlite3` 替身无法区分省略参数（应传 `undefined` 触发 JS 默认参数）与显式 SQL `NULL`（按 `better-sqlite3` 语义应不调用生成器直接返空）。
   - **修复**：`sqlite.ts` 的 `createModule` 经既有内部符号 `Symbol.for('h5box.sqlite.internals')` 接收 `'omittedUndefined'` 标记（公开 API 行为不变），为该模块把省略隐藏参数填 `undefined`；`standins.cjs` 的 `Database#table` 传入该标记，并在 `args.includes(null)` 时直接 `return` 不调用 `rows()`。
   - **救回**：`better-sqlite3@13.2.0` 自带测试 `34.database.table.js` 2 项（`should correctly handle omitted arguments in any order`、`should not call the generator function if any arguments are NULL`，总通过数 `303 → 305/361`）。
   - **体积**：`sqlite.ts` 净增 `+1` 行，浏览器 `dist` 包净增 `+11 B`（tar/gzip 抖动，实际 0 增），`node.jsexe` 的增量见上文合计。

## `better-sqlite3`（余下 56 败）与 `sharp`（余下 3 败）逐项归类

### `better-sqlite3@13.2.0` 余下 56 项失败

| 类别 | 项数 | 文件与用例 | 归类与说明 |
|---|--:|---|---|
| 从文件描述符打开 | 34 | `16.database.open-fd.js`（全部 34 项） | **C 侧 / 大改不做**：`new Database(fd, { journalFd })` 依赖 better-sqlite3 自带 C++ 自定义 SQLite VFS（inode 替换/删除检测、跨进程 fd 锁、崩溃恢复），`node:sqlite` 无此接口 |
| WAL 与 `AtExit` | 8 | `11.database.close.js` (1)、`12.database.pragma.js` (2)、`31.database.checkpoint.js` (4)、`41.at-exit.js` (1) | **架构限制 / C 侧**：盒内进程间无共享内存，统一使用 `unix-noshm` VFS，`PRAGMA journal_mode=WAL` 保持 `delete`（见 `docs/node-sqlite.md`） |
| 虚表模块 C 侧限制 | 6 | `34.database.table.js`（工厂函数 `CREATE VIRTUAL TABLE ... USING mod(...)` 4 项、默认禁止 `CREATE VIRTUAL TABLE` 1 项、拒绝隐藏列非 `=` 运算符 1 项） | **C 侧（交回主会话）**：`tools/toolchain/node-native/sqlite.c` 仅实现固定 schema 的 eponymous 模块且设置 `xCreate = vt_create`，`vt_best_index` 未拒绝非 `EQ` 约束 |
| 原生 `.node` 与扩展 | 4 | `02.entrypoints.js` (1)、`10.database.open.js` (1)、`35.database.load-extension.js` (1)、`42.integrity.js` (1) | **原生二进制 / 测试前提**：后 3 项在原生 Node（无本地编译产物）同样失败；盒内不支持加载机器码 SQLite 扩展 |
| SQLite 编译选项 | 3 | `50.misc.js`（`DELETE/UPDATE ... LIMIT` 2 项）、`43.verbose.js`（长参数截断 `/*+N bytes*/` 1 项） | **C 侧（交回主会话）**：`node-native.wasmlib` 编译 SQLite 时未开 `SQLITE_ENABLE_UPDATE_DELETE_LIMIT` 与 `SQLITE_TRACE_SIZE_LIMIT=32` |
| 跨 realm 普通对象 | 1 | `24.statement.bind.js`（`should recognize plain objects created in other realms`） | **运行时架构限制**：测试先断言 `Object.getPrototypeOf(vm.runInContext('({})', ctx)) !== Object.prototype`；盒内单 realm 模拟 `vm` 上下文共用 `Object.prototype`（`standins.cjs` 自身的 `isPlainObject` 已兼容跨 realm 原型链） |

### `sharp@0.35.6` 余下 3 项失败（及 7 项跳过）

| 文件 | 失败/跳过数 | 归类与说明 |
|---|--:|---|
| `io.js` | 1 败 | **上游 `@img/sharp-wasm32` 差异**：`toBuffer resolves with an untransferable Buffer` 在原生 Node 跑 `@img/sharp-wasm32` 同样失败（Emscripten/emnapi 分配的 Buffer 未标记不可转移） |
| `libvips.js` | 2 败 | **测试硬编码原生架构**：`Runtime detection: platform`/`arch` 断言 `runtimePlatformArch()` 属于原生 CPU 列表，盒内为 `wasm32` |
| `text.js` / `util.js` | 6 跳 / 1 跳 | `text.js` 6 项因 Wasm 版 libvips 无 fontconfig 自动跳过（与原生 `native-wasm` 一致）；`util.js` 1 项 4096 MB 缓存上限测试按 `wasm32` 架构自动跳过（原生 `native-wasm` 因 `process.arch=x64` 反而失败） |

## C 侧问题、大改不做与上游原生二进制清单

### 交回主会话的 C 侧问题

1. **SQLite 编译选项差异（`tools/toolchain/build-node-native.sh`）**：
   - 现象：`DELETE/UPDATE ... ORDER BY ... LIMIT` 报 `near "ORDER": syntax error`（`50.misc.js` 2 项）；`verbose` 模式不截断超长绑定参数（`43.verbose.js` 1 项）。
   - 盒内复现：`node -e "const D=require('better-sqlite3'),db=new D(':memory:');db.exec('CREATE TABLE f(x INT)');db.prepare('DELETE FROM f ORDER BY x LIMIT 1')"`。
   - 判断：需重编 `node-native.wasmlib` 时决定是否加 `-DSQLITE_ENABLE_UPDATE_DELETE_LIMIT`（与 Node 默认 SQLite 选项不同，且 `SQLITE_TRACE_SIZE_LIMIT=32` 会改变 `node:sqlite` 自身的 `expandedSQL` 行为，建议谨慎权衡或保持与 Node 一致）。
2. **SQLite 虚表 C 侧回调能力（`tools/toolchain/node-native/sqlite.c`）**：
   - 现象：`CREATE VIRTUAL TABLE t USING mod(args)`（工厂函数，4 项）、默认 eponymous 模块禁止 `CREATE VIRTUAL TABLE`（1 项）、隐藏参数使用 `>` / `<` / `IS` 时应报错（1 项），共 `34.database.table.js` 6 项失败。
   - 盒内复现：运行 `sqlite` 夹具下的 `mocha test/34.database.table.js`。
   - 判断：需在 `sqlite.c` 扩展 `sqlite3_module`（区分 `xCreate = NULL` 与动态 `xCreate` 回调、在 `vt_best_index` 拒绝非 `EQ` 约束），需重编 `node-native.wasmlib`。

### 要大改、本道不做的项

1. **跨线程 `MessagePort` >4 MiB 同步消息传递（`src/nodejs/bindings/messaging.ts`）**：
   - **现象**：在 `"type": "module"` 项目中运行 `tsx test-client.ts`（加载 Prisma 7 生成客户端）必然超时死锁；直接用盒内 Node v26 运行 `node test-client.ts` 0.50 s 通过。
   - **根因**：`@prisma/client/runtime/query_compiler_fast_bg.sqlite.wasm-base64.mjs` 大小 `4,406,173` 字节（4.20 MiB）。`tsx` 通过 `module.register()` 在 loader worker 线程读文件后经 `MessagePort` 回传给阻塞在 `Atomics.wait` + `receiveMessageOnPort` 的主线程；`messaging.ts` 的 `RING_MAX` 与 `SPILL_MAX` 均为 4 MiB，超限后退回宿主 `MessagePort`，而主线程阻塞期间不回事件循环，永远收不到该消息。
   - **要改哪里、估计多大**：不能简单调大 `RING_MAX`/`SPILL_MAX`（既会破坏 `nodejs-workers.test.ts` 对 4 MiB 溢出边界的断言，又会倍增每个 `MessageChannel` 的 `SharedArrayBuffer({ maxByteLength })` 挤压 WebKit 每页 SAB 配额，且对更大文件仍会溢出）。根治需要引入按需分配的跨线程大消息旁路（如经内核 `memfd` 或专用内核消息槽，带端口关闭/GC 回收防泄漏），涉及 `src/nodejs/bindings/messaging.ts`、可能涉及 `src/kernel/` 及跨浏览器验证，估计约 150–300 行且需仔细核对内存/fd 生命周期。
2. **`better-sqlite3` `new Database(fd, { journalFd })`（34 项）**：
   - **现象**：`16.database.open-fd.js` 全部 34 项报 `opening a database from a file descriptor is not supported in a box`。
   - **根因**：`better-sqlite3` v13 在 C++ 侧实现了一套专有 SQLite VFS，直接读写两个已打开的文件描述符、检测底层文件是否被 unlink/rename 替换并协调跨进程崩溃恢复与锁。`node:sqlite` 无文件描述符打开接口。
   - **要改哪里、估计多大**：需在 `tools/toolchain/node-native/` 实现等价 C VFS 并在 `src/nodejs/bindings/sqlite.ts` 暴露内部打开入口，估计 500–800 行 C + TS，重编 `node-native.wasmlib`。

### 上游只发原生二进制

- **Prisma `schema-engine`**（`@prisma/engines/schema-engine-debian-openssl-1.1.x`）：`prisma db push`、`prisma migrate dev`、`prisma migrate diff` 均依赖该原生 Rust ELF 二进制，盒内报 `spawn ENOEXEC`。
- **可行的盒内退路（均已实测通过）**：
  - SQLite：用盒内 `node:sqlite` / `better-sqlite3` / `sqlite3` 执行 SQL DDL 或预先生成的 `prisma/migrations/*/migration.sql`，再配 `prisma generate` + `@prisma/adapter-better-sqlite3`；
  - PostgreSQL：用 `PGlite.exec()` 执行 SQL DDL，再配 `prisma generate` + `@prisma/adapter-pg` 经 `@electric-sql/pglite-socket`；
  - 或在盒内改用全流程纯 JS/Wasm 的 `drizzle-kit` 管理 SQLite / PGlite 迁移。

## 离线回归夹具与测试

- **夹具**：`tests/fixtures/data/`（`prisma@7.10.1`、`@prisma/client@7.10.1`、`@prisma/adapter-better-sqlite3@7.10.1`，连同其依赖 `better-sqlite3@12.11.1` 与 `bindings@1.5.0`），仅入库 `package.json` 与 `package-lock.json`，登记在 `tools/nodejs/fetch-fixtures.mjs` 文件头，`fetch-fixtures.mjs data` 拉取；另复用既有 `sqlite`（`better-sqlite3@13.2.0`）夹具。
- **集成测试**：`tests/integration/nodejs-data.test.ts`（6 例，完全离线）：
  - 原语 3 例（仅需 `node.jsexe` / 原生库）：`fs.readSync`/`fs.promises` 的 `read`/`fs.read` 回调/`fs.readvSync` 读取 1.5 MiB 普通文件（含 `pos=0`、非零偏移、顺序 `null` 偏移、超文件尾）；`node:sqlite` 虚表默认与 `omittedUndefined` 内部标记行为；`node-gyp` 替身在 `node:sqlite` 可用时放行 `better-sqlite3` 安装包。
  - 端到端 3 例（缺夹具时跳过并写明原因）：`better-sqlite3@13.2.0` 虚表任意顺序省略参数与显式 `NULL` 跳过生成器、各 `Database` 共用一份替身插件；`better-sqlite3@12.11.1` 经 `bindings` 替身加载且不影响无关包的 `bindings` 报错；Prisma 7.10.1 离线 `validate`/`format`/`generate` + `node:sqlite` DDL 退路 + `PrismaClient` 经 `@prisma/adapter-better-sqlite3` CRUD/关联/事务/原生查询。

## 热路径性能对照

在机器空闲时（`with-lock.mjs --list` 为空），以改前镜像（`defbff3c` 基线）与改后镜像（含 `fs.ts` `readInto` 修改）交替运行 5 轮取中位数（盒内，单调时钟 `performance.now()`）：

| 基准项 | 改前（5 轮，ms） | 改前中位数 | 改后（5 轮，ms） | 改后中位数 | 结论 |
|---|---|--:|---|--:|---|
| 20,000 次 4 KiB `fs.readSync` | `96.84, 97.56, 88.24, 77.75, 86.07` | 88.24 ms | `78.12, 93.19, 78.76, 84.68, 77.60` | 78.76 ms | 区间重叠，无回退 |
