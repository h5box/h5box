# 阶段报告：compat-npm-web（web 道）

## 当前进度：修复、热路径验证与离线回归完成，待跑正式 `regress.sh` 回归

- **分支**：`task/compat-npm-web`（基于 `main` `f3c4712c`）
- **环境**：WSL 工作站 `~/h5box-toolchain/w61-npm-web/repo`；参考端原生 Node `v22.23.5` / npm `10.9.9`；盒内 `demo/rootfs.h5img`（`apps-sc2b.tgz` + `npm run build:node`，Node `v26.13.1` / npm `11.20.0`）。

## 矩阵通过数（详情见 `docs/compat/npm-web.md`）

- **修复前**：主流程 **57/59 通过、2/59 失败**（另 4 条边界项）
- **修复后**：主流程 **59/59 通过、0 失败**（另 4 条边界项，均属上游限制或上游只发原生二进制）

## 修复清单、体积与热路径对照

1. **`Loop.runTimers()` 同 tick 多定时器之间排空微任务队列**（提交 `f645ffb7`：`src/nodejs/loop.ts`、`src/nodejs/bindings/core.ts`、`src/nodejs/bootstrap.ts`）
   - **救回**：`create-next-app@16.5.0 --yes` 默认 Cache Components 的 `next build --webpack`（#33）与 `next start`（#34）。
   - **体积（`npm run build && node scripts/pack-dist.mjs`）**：
     - 改前：`release/h5box-dist-0.8.0.tar.gz` = `4,190,413` 字节；`demo/apps/node.jsexe` = `8088 KiB`
     - 改后：`release/h5box-dist-0.8.0.tar.gz` = `4,190,403` 字节（`dist/` 增 **0 字节**，余量仍为 ~3.9 KB）；`demo/apps/node.jsexe` = `8089 KiB`（+1 KiB）
   - **热路径 5 轮交替对照（空闲机经 `with-lock.mjs`）**：
     - `node -e 0`（×10）：`448.5` → `411.5 ms`（-8.2%）
     - `setImmediate`（×2000）：`120.7` → `118.3 ms`（-2.0%）
     - `setTimeout(0)`（×200）：`119.1` → `113.5 ms`（-4.7%）
     - `fs` 读写（×2000）：`159.9` → `155.9 ms`（-2.5%）
     - 均无变慢。

## 验收与定向测试输出

- `npm run typecheck`：通过（exit 0）
- `node --test tests/unit/wall-clock.test.ts tests/unit/regress.test.ts tests/unit/regress-docker.test.ts tests/unit/nodejs*.test.ts`：`pass 128, fail 0`
- `node --test --test-concurrency=1 tests/integration/pack-dist.test.ts`：`pass 1, fail 0`
- `node --test --test-concurrency=1 tests/integration/nodejs-web.test.ts`：`pass 4, fail 0`（3 例原语 + 1 例离线 Next.js 16.5.0 Cache Components `next build --webpack` + `next start`）
- `node --test --test-concurrency=1 tests/integration/nodejs.test.ts tests/integration/nodejs-async-context.test.ts`：`pass 35, fail 0`
- `node tools/nodejs/run-node-tests.mjs --areas timers`：`56 pass / 3 fail / 0 skip`（95%，3 项失败均为 V8 内部标志 `global.gc` / `%`）
- 正式回归（`w11-regress/regress.sh`）：待下一步先 rebase 到最新 `main` 后执行并填入结果。

## 交回清单

- **C 侧问题**：无。
- **要大改、没做的清单**：无。
- **上游只发原生二进制**：Next.js 16.5.0 Turbopack（默认 `build`/`dev`，退路 `--webpack`）；Next.js `--rspack`（`@next/rspack-binding@1.0.3` 无 `wasm32-wasi`）。
- **上游限制**：`create-vite@9.4.0` 的 `qwik`/`qwik-ts` 模板默认 `npm install` 报 `ERESOLVE`（原生同样失败，退路 `--legacy-peer-deps`）。
- **共用文件改动**：无（未改 `standins.cjs`、`node-apps.ts`、`src/kernel/`）。
- **待答提问**：无。
