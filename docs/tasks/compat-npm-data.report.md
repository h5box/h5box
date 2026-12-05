# 任务报告：npm 真实负载兼容道（data 道）

> 分支：`task/compat-npm-data`。对照主机原生 Node `v22.23.5` / npm `10.9.9`，盒内 `demo/rootfs.h5img`（Node `v26.13.1` / npm `11.20.0`，`--js-executables --net direct --net-allow-private`）。
> 完整兼容矩阵、修复细节、C 侧与大改不做清单见 [docs/compat/npm-data.md](../compat/npm-data.md)。

## 矩阵通过数（前 / 后）

- **主矩阵**：修复前 **20/27 通过、2/27 部分、5/27 失败** → 修复后 **25/27 通过、2/27 部分、0/27 失败**
  - PGlite `0.6.1` + `pglite-socket@0.3.1`：**6/6 通过**（基线即过）
  - Drizzle ORM `0.45.4` + `drizzle-kit@0.31.11`（SQLite 与 PGlite 双路线）：**13/13 通过**（基线即过）
  - Prisma `7.10.1`（含 SQLite/PostgreSQL 退路与 `PrismaClient`）：**1/5 → 5/5 通过**（救回 `@prisma/adapter-better-sqlite3` 无 `overrides` 安装、`validate`/`format`/`generate` 与 `PrismaClient` SQLite 全流程）
  - `better-sqlite3@13.2.0` 自带测试（361 项）：**部分 303/361（58 败）→ 部分 305/361（56 败）**（救回 `34.database.table.js` 省略参数与显式 `NULL` 参数 2 项；原生 360/363）
  - `sharp@0.35.6` 自带单元测试（59 文件）：**部分 56/59（1823/1836 过，13 败 7 跳）→ 部分 57/59（1833/1836 过，3 败 7 跳，99.84%）**（救回 `gain-map.js` 全部 10/10，与原生 Node 跑 `@img/sharp-wasm32` 的 57/59、1835 过 2 败 6 跳齐平；原生 x64 59/59、1870 过）
- **边界场景（3 条，不计入主矩阵通过数）**：
  1. Prisma `db push` / `migrate dev` / `migrate diff`：**上游只发原生二进制**（`schema-engine` ELF `ENOEXEC`），已验证 SQL DDL / `PGlite.exec()` / `drizzle-kit` 退路。
  2. Prisma 7 ESM 项目用 `tsx` 运行加载生成客户端的 `.ts`：**运行时缺口，大改不做**（`messaging.ts` 4 MiB 同步消息上限，4.41 MiB Wasm base64 触发死锁），盒内直接用 Node v26 `node test-client.ts`（0.50 s）通过。
  3. `sharp` `npm run test-unit`（V8 覆盖率）：**运行时架构限制**（无 `node:inspector` / `startCoverage`），直接 `node --test test/unit/*.js` 可跑完全部 59 文件。

## 修复与体积 / 性能数字表

基准发布包（`defbff3c`，`npm run build && node scripts/pack-dist.mjs`）：`release/h5box-dist-0.8.0.tar.gz` **2,111,306 字节**（`demo/apps/node.jsexe` **8,088 KiB**）。

| 提交 / 改动 | 改动路径 | 救回项 | `h5box-dist` 字节（前 → 后，差值） | `node.jsexe` |
|---|---|---|---|---|
| 1. `385d822f` 大普通文件分段续读 | `src/nodejs/bindings/fs.ts` | `sharp` `gain-map.js` 10/10 及所有 >1 MiB 单次 `fs.read`/`readSync`/`readv` | `2,111,306 → 2,111,304`（`-2` B） | `8,088 KiB`（+0） |
| 2. `3b564429` 虚表省略隐藏参数内部标记 | `src/nodejs/bindings/sqlite.ts` | 配合 #3 救回 `better-sqlite3` 虚表 2 项 | `2,111,304 → 2,111,315`（`+11` B） | `8,088 KiB`（+0） |
| 3. `6f5f5dfa` `better-sqlite3` v12 与虚表替身（共用文件单独提交） | `src/nodejs/standins.cjs` | `@prisma/adapter-better-sqlite3` 开箱安装与运行、`better-sqlite3@12.x`、`better-sqlite3` 测试 303 → 305 | `2,111,315 → 2,111,315`（`+0` B） | `8,088 KiB`（+0） |

注：上述三文件均不进浏览器 `dist/`，字节微小差异属 tar/gzip 抖动。

### 热路径性能对照（空载，`with-lock.mjs --list` 为空，交替 5 轮）

- 20,000 次 4 KiB `fs.readSync`（单调时钟 `performance.now()`）：
  - 改前（`defbff3c`）：`[96.84, 97.56, 88.24, 77.75, 86.07]` ms，中位数 **`88.24 ms`**
  - 改后（含 `fs.ts` 改动）：`[78.12, 93.19, 78.76, 84.68, 77.60]` ms，中位数 **`78.76 ms`**（区间重叠，无回退）

## 共用文件改动说明

- 仅改动 `src/nodejs/standins.cjs`（已单独提交，方便主会话与其它兼容道排先后）。未改动 `src/kernel/`、`tests/integration/node-apps.ts`、`tools/release/`、`.github/`。

## 验收与本地验证记录

- `npm run typecheck`：通过（0 错）
- `node --test tests/unit/wall-clock.test.ts tests/unit/regress.test.ts`：**55/55 通过，0 失败**
- `node --test --test-concurrency=1 tests/integration/nodejs-data.test.ts`：**7/7 通过，0 失败**（9.6 s，完全离线）
- `node --test --test-concurrency=1 tests/integration/nodejs-sqlite.test.ts tests/integration/nodejs-addons.test.ts`：**17/17 通过，0 失败**（`vite-tailwind` 组因未拉该夹具跳过）
- 盒内 `sharp@0.35.6` 全套 59 文件（空载复测）：`files 57/59, tests pass=1833 fail=3 skip=7, time=116.1s`（原生 wasm `92.7s`，1.25×；原生 x64 `41.8s`，2.78×）
- 盒内 `better-sqlite3@13.2.0` 全套测试：`tests=358 passes=305 failures=56 pending=0`（4.97 s；原生 5.49 s，0.91×）
- `w11-regress/regress.sh` 容器回归（基于 `win/main` `4ea2e6d8`、提交 `52a52c05`，按改动计划 `typecheck,unit,integration,e2e:chromium,e2e:firefox`）：
  - 主跑 `results/w62-npm-data-src-52a52c05-1205-073845`（655 s）：
    - `typecheck`：**1/1 通过**（1.6 s）
    - `unit`：**94/94 通过**（7.5 s）
    - `integration`（102 文件，含新增 `tests/integration/nodejs-data.test.ts` 全部 7 项 27 s）：**1501/1501 通过、0 失败、3 跳过**（580 s）
    - `e2e:firefox`：**465/465 通过、0 失败、57 跳过**（394 s）
    - `e2e:chromium`：**526 通过、1 失败、2 跳过**（598 s）—— 唯一失败为 `99-display-pywebview.mjs: pywebview desktop app end-to-end (cross-site frame mode)`（`Error: frame: window closed: timed out (last=false)`）
  - 单文件复跑 `results/w62-npm-data-src-52a52c05-1205-075334`（`e2e:chromium`，仅 `99-display-pywebview.mjs`，50 s）：**仍败**（6 过 1 败 33 跳，报错堆栈完全一致）。核对同日未改动 `main` 基线跑批（`results/w58-main-714cafa-1205-043035`、`results/w48-defbff3-1205-061253`），均在同一用例与完全相同的堆栈失败，确认为 `main` 既有问题、与本分支改动无关。
- 工作站留存日志：`~/h5box-toolchain/w62-npm-data/logs/`（基线与复测原始日志 `01-bsq-all.log`、`bsq-box.json`、`base-{pglite,drizzle,prisma,prisma7,pglite-prisma}.log`、`sharp-{box,box-postfix,native,native-wasm}.log`、`verify-fix2-3.log`、`run-postfix-verify.log`），其余临时目录、`node_modules`、构建产物与 `w11-regress/upload/w62-npm-data-*` 已在收尾时清理。

## 交回的 C 侧与大改不做清单（摘要，详表见 `docs/compat/npm-data.md`）

- **C 侧（交回主会话）**：`better-sqlite3` 虚表工厂函数 / 默认禁止 `CREATE VIRTUAL TABLE` / 隐藏列非法运算符（`sqlite.c`，6 项）；SQLite 编译选项 `SQLITE_ENABLE_UPDATE_DELETE_LIMIT`（2 项）与 `SQLITE_TRACE_SIZE_LIMIT=32`（1 项）。
- **大改不做**：
  1. `src/nodejs/bindings/messaging.ts` >4 MiB 跨线程同步 `MessagePort` 旁路（Prisma 7 + `tsx` ESM 卡死；需新生命周期管理且不能挤占 WebKit SAB 配额，估 150–300 行；退路：直接用盒内 Node v26 `node` 运行 `.ts`）。
  2. `better-sqlite3` `new Database(fd, { journalFd })` 自定义 C++ SQLite VFS（34 项，估 500–800 行 C + TS）。
- **上游只发原生二进制**：Prisma `schema-engine`（`db push`/`migrate dev`/`migrate diff` 报 `ENOEXEC`；退路：SQL DDL + `node:sqlite`/`better-sqlite3`/`PGlite` 或 `drizzle-kit`）。
- **待问 / 没做成**：无待答提问；本道规划项全部实测完成，无偶发或未查清的失败。
