# 任务报告：npm 真实负载兼容道（data 道）

> 分支：`task/compat-npm-data`（基线 `defbff3c`）。对照主机原生 Node `v22.23.5` / npm `10.9.9`，盒内 `demo/rootfs.h5img`（Node `v26.13.1` / npm `11.20.0`，`--js-executables --net direct --net-allow-private`）。
> 基准发布包体积（`npm run build && node scripts/pack-dist.mjs`）：`release/h5box-dist-0.8.0.tar.gz` **2,111,306 字节**（`demo/apps/node.jsexe` 8,088 KiB）。

## 阶段一与阶段二：基线与失败归类

### 基线结果总览

1. **PGlite（`@electric-sql/pglite@0.6.1`、`@electric-sql/pglite-socket@0.3.1`）**
   - `npm install`、内存库 CRUD/事务/JSONB/数组/CTE/窗口函数、文件持久化（`new PGlite('./pgdata')` 关闭再重开）、扩展（`uuid_ossp`、`pg_trgm`、`citext`、`live`）、`dumpDataDir('gzip')` + `loadDataDir`、以及 `PGLiteSocketServer` + `pg@8.16.0`：基线 **全部通过**（盒内 1.26–2.95 s，相对原生 1.0×–1.5×）。
2. **Drizzle ORM（`0.45.4`）与 `drizzle-kit@0.31.11`**
   - SQLite（`better-sqlite3@13.2.0`）：`generate`（初版与增量二版）、`check`、`migrate`、`push --force`、`pull` 与 `drizzle-orm/better-sqlite3` + `migrator` 运行时：**全部通过**。
   - PGlite（`@electric-sql/pglite@0.6.1`）：`generate`、`check`、`migrate`、`push --force`、`pull` 与 `drizzle-orm/pglite` + `migrator` 运行时：**全部通过**。
3. **Prisma（`7.10.1` 稳定版：`prisma`、`@prisma/client`、`@prisma/adapter-better-sqlite3`、`@prisma/adapter-pg`）**
   - **失败 1（缺替身，计划小修）**：直接 `npm install @prisma/adapter-better-sqlite3@7.10.1` 失败。该包依赖 `better-sqlite3@^12`（`12.11.1`），其 `install` 脚本执行 `prebuild-install || node-gyp rebuild --release` 被 `node-gyp` 替身以退出码 1 拦截；且 v12 通过 `require('bindings')('better_sqlite3.node')`、`addon.setErrorConstructor(SqliteError)` 与 3 参数 `db.prepare(sql, self, pragmaMode)` 加载，未被现有 v13 替身（`better-sqlite3/lib/binding.js`）覆盖。
   - **通过项（加 `overrides` 绕过 v12 后实测）**：`prisma validate`、`prisma format`、`prisma generate`（SQLite 与 PostgreSQL 均通过）；SQLite `PrismaClient` + `@prisma/adapter-better-sqlite3`（`node test-client.ts`，0.41 s）与 PostgreSQL `PrismaClient` + `@prisma/adapter-pg` 经 `pglite-socket`（`node test-pg-prisma.ts`，2.95 s）的 CRUD/关联/事务/原生查询均通过。
   - **失败 2（上游只发原生二进制）**：`prisma db push`、`prisma migrate dev`、`prisma migrate diff` 均调用 `@prisma/engines/schema-engine-debian-openssl-1.1.x`（x86-64 ELF）报 `spawn ENOEXEC`。退路已验证：通过 `better-sqlite3`/`node:sqlite`/`sqlite3` 或 `PGlite.exec()` 直接执行 SQL DDL（或预生成的 `migration.sql`），或用 `drizzle-kit` 管迁移，再由盒内 `prisma generate` + `PrismaClient` 驱动适配器运行。
   - **失败 3（运行时缺口，大改不做）**：在 `"type": "module"` 项目里用 `tsx` 运行加载了 Prisma 7 客户端的 `.ts` 文件会卡死超时（5/5 必现，而直接用盒内 Node v26 `node test-client.ts` 0.41 s 通过）。根因：`@prisma/client/runtime/query_compiler_fast_bg.sqlite.wasm-base64.mjs` 大小 4,406,173 字节（4.20 MiB）；`tsx` 的 `module.register()` 异步加载线程把文件内容通过 `MessagePort` 回传给阻塞在 `Atomics.wait` + `receiveMessageOnPort` 的主线程，`src/nodejs/bindings/messaging.ts` 的 `RING_MAX`/`SPILL_MAX` 上限均为 4 MiB（4,194,304 字节），超限后退回宿主 `MessagePort`，主线程阻塞期间无法回到事件循环取消息而死锁。不放大 `maxByteLength`（会破坏 `nodejs-workers.test.ts` 的 4 MiB 溢出测试并增大 WebKit 每页 SAB 配额压力），支持任意大小同步跨线程消息需要新的内核态或临时对象生命周期管理，属大改不做。
4. **`better-sqlite3@13.2.0` 自带测试余下 58 项失败**（基线盒内 **303/361**，原生 **360/363**）
   - **2 项（运行时/替身缺口，计划小修）**：`34.database.table.js` 的 `should correctly handle omitted arguments in any order` 与 `should not call the generator function if any arguments are NULL`。根因：`src/nodejs/bindings/sqlite.ts` `onVtFilter` 把省略的隐藏参数填为 `null`，替身无法区分省略参数（应为 `undefined` 以触发默认参数）与显式传入 SQL `NULL`（应不调用生成器直接返空）。
   - **34 项（C 侧 / 大改不做）**：`16.database.open-fd.js`（`new Database(fd, { journalFd })` 依赖自定义 C++ SQLite VFS、inode 替换检测与跨进程 fd 锁）。
   - **8 项（架构限制 / C 侧）**：WAL 相关（`11.database.close.js` 1、`12.database.pragma.js` 2、`31.database.checkpoint.js` 4、`41.at-exit.js` 1），盒内进程间无共享内存，统一用 `unix-noshm` VFS。
   - **6 项（C 侧，交回主会话）**：`34.database.table.js` 其余 6 项（工厂函数 `CREATE VIRTUAL TABLE ... USING mod(...)` 4 项、默认禁止 `CREATE VIRTUAL TABLE` 1 项、拒绝隐藏列非 `=` 运算符 1 项，均在 `tools/toolchain/node-native/sqlite.c`）。
   - **3 项（C 侧编译选项，交回主会话）**：`50.misc.js` 2 项（`SQLITE_ENABLE_UPDATE_DELETE_LIMIT`）、`43.verbose.js` 1 项（`SQLITE_TRACE_SIZE_LIMIT=32`）。
   - **4 项（原生二进制 / 测试前提）**：`02.entrypoints.js` 1、`10.database.open.js` 1、`35.database.load-extension.js` 1、`42.integrity.js` 1（其中后 3 项原生亦失败）。
   - **1 项（运行时架构限制）**：`24.statement.bind.js`（断言 `vm.createContext` 新对象的原型不等于宿主 `Object.prototype`，单 realm 模拟 `vm` 限制）。
5. **`sharp@0.35.6` 自带单元测试（59 文件）**
   - 基线：盒内（`@img/sharp-wasm32`）**56/59 文件、1823 通过 / 13 失败 / 7 跳过**；原生 Node + `@img/sharp-wasm32` **57/59 文件、1835 通过 / 2 失败 / 6 跳过**；原生 x64 **59/59 文件、1870 通过 / 0 失败 / 0 跳过**。
   - **10 项（运行时缺口，计划小修）**：`gain-map.js` 全部 10 项报 `VipsJpeg: premature end of JPEG image`（`native-wasm` 10/10 全过）。根因：`gain-map.jpg` 为 1,190,669 字节（> 1 MiB）；`src/nodejs/bindings/fs.ts` `readInto()` 仅调一次 `K.read`/`K.pread`，被内核单次通道上限 `MAX_IO_BYTES`（1,044,416 字节）截断，返回短读（复现：`fs.readSync(fd, buf, 0, 1200000, 0)` 仅返 `1044416`）。同文件的 `writeFrom()` 已按块循环，而 `readInto()` 未对超 `MAX_IO_BYTES` 的普通文件续读。
   - **1 项（上游 Wasm 差异）**：`io.js` 的 `toBuffer resolves with an untransferable Buffer`，在原生 Node 跑 `@img/sharp-wasm32` 同样失败。
   - **2 项（测试硬编码原生架构）**：`libvips.js` 的 `Runtime detection: platform`/`arch` 断言 `runtimePlatformArch()` 在原生平台列表中，盒内为 `wasm32`。
   - **边界**：`npm run test-unit`（`test/unit.mjs`）开启 V8 覆盖率，盒内报 `internalBinding(...).startCoverage is not a function`（无 `node:inspector`）；直接跑 `node --test test/unit/*.js` 可完整执行全部 59 个文件。

### 计划的小修（3 项，均小而准、零热路径回退）

1. **[已完成] `src/nodejs/bindings/fs.ts`**：`readInto()` 保持 `length <= MAX_IO_BYTES` 与短读的零开销快路径；仅当返回字节恰等于 `MAX_IO_BYTES` 且尚未读满请求长度、且 `fstat` 确认为普通文件（`S_IFREG`）时继续分段读完。
   - **验证**：`npm run typecheck` 通过；`sharp` `gain-map.js` 从 `0/10` 升至 **`10/10` 全过**（`sharp` 盒内单元测试 56/59 → **57/59**，1823 → **1833 通过**，对齐原生 Node + `@img/sharp-wasm32`）。
   - **体积**：`release/h5box-dist-0.8.0.tar.gz` `2,111,306` → `2,111,304` 字节（`-2` B，属 tar 压缩抖动，实际 0 增）；`demo/apps/node.jsexe` 保持 `8,088 KiB`。
   - **性能（初测，待空载复核）**：`with-lock.mjs --list` 当时有两项回归在跑；20,000 次 4 KiB `fs.readSync` 交替 5 轮中位数 `254.61` → `212.52` ms，待机器空闲时复测记录最终中位数。
2. **`src/nodejs/standins.cjs`（共用文件单独提交）**：支持 `better-sqlite3` v12（`node-gyp` 替身在 `node:sqlite` 可用时对 `better-sqlite3` 放行并退出 0；`bindings/bindings.js` 包装在找不到 `better_sqlite3.node` 时回落到 `betterSqlite3` 替身；补 `setErrorConstructor` 与 3 参数 `prepare` 兼容；每次返回独立实例以支持同进程共存多版本）。预计救回 `@prisma/adapter-better-sqlite3` 开箱安装与运行及所有依赖 `better-sqlite3@12.x` 的包。
3. **`src/nodejs/bindings/sqlite.ts` + `src/nodejs/standins.cjs`**：通过内部选项让 `better-sqlite3` 虚表的省略隐藏参数传 `undefined` 而非 `null`，并在替身中对显式 `null` 参数直接返空。预计救回 `better-sqlite3` `34.database.table.js` 2 项（303 → 305）。
