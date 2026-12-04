# 最终报告：compat-npm-web（web 道）

## 总结

- **分支**：`task/compat-npm-web`（已 rebase 到最新 `main` `29a180ea`）
- **环境**：WSL 工作站 `~/h5box-toolchain/w61-npm-web/repo`；参考端原生 Node `v22.23.5` / npm `10.9.9`；盒内 `demo/rootfs.h5img`（`apps-sc2b.tgz` + `npm run build:node`，Node `v26.13.1` / npm `11.20.0`）。
- **矩阵结果**（详表见 `docs/compat/npm-web.md`）：
  - **修复前**：主流程 **57/59 通过、2/59 失败**（另 4 条边界项）
  - **修复后**：主流程 **59/59 通过、0 失败**（另 4 条边界项，均属上游限制或上游只发原生二进制）

## 修复清单、体积与热路径对照

1. **`Loop.runTimers()` 同 tick 多定时器之间排空微任务队列**（提交 `d738c181`：`src/nodejs/loop.ts`、`src/nodejs/bindings/core.ts`、`src/nodejs/bootstrap.ts`）
   - **救回**：`create-next-app@16.5.0 --yes` 默认 Cache Components 的 `next build --webpack` 静态预渲染（#33）与 `next start`（#34）。
   - **体积（`npm run build && node scripts/pack-dist.mjs`）**：
     - 改前（基于 `f3c4712c`，`defbff3c` 之前）：`release/h5box-dist-0.8.0.tar.gz` = `4,190,413` 字节；`demo/apps/node.jsexe` = `8088 KiB`
     - 改后（同基线）：`release/h5box-dist-0.8.0.tar.gz` = `4,190,403` 字节（`dist/` 代码与 map 增量 **0 字节**）；`demo/apps/node.jsexe` = `8089 KiB`（+1 KiB）
     - rebase 到 `29a180ea`（含 `defbff3c` 去 map `sourcesContent`）后：`release/h5box-dist-0.8.0.tar.gz` = `2,111,350` 字节（远低于 2.5 MiB 上限），`dist/` 相对 `29a180ea` 仍增 **0 字节**。
   - **热路径 5 轮交替对照（空闲机经 `with-lock.mjs`）**：
     - `node -e 0`（×10）：`448.5 [399.6–451.1]` → `411.5 [390.9–422.4] ms`（-8.2%）
     - `setImmediate`（×2000）：`120.7 [105.9–145.3]` → `118.3 [106.0–138.8] ms`（-2.0%）
     - `setTimeout(0)`（×200）：`119.1 [106.2–123.5]` → `113.5 [107.6–126.4] ms`（-4.7%）
     - `fs.writeFileSync` + `readFileSync`（×2000）：`159.9 [145.0–179.3]` → `155.9 [141.7–193.0] ms`（-2.5%）
     - 均无变慢。

## 验收与回归结果

### 定向验证
- `npm run typecheck`：通过（exit 0）
- `node --test tests/unit/wall-clock.test.ts tests/unit/regress.test.ts tests/unit/regress-docker.test.ts tests/unit/nodejs*.test.ts`：`pass 128, fail 0`
- `node --test --test-concurrency=1 tests/integration/pack-dist.test.ts`：`pass 1, fail 0`
- `node --test --test-concurrency=1 tests/integration/nodejs-web.test.ts`：`pass 4, fail 0`（3 例原语 + 1 例离线 Next.js 16.5.0 Cache Components `next build --webpack` + `next start`）
- `node --test --test-concurrency=1 tests/integration/nodejs.test.ts tests/integration/nodejs-async-context.test.ts`：`pass 35, fail 0`
- `node tools/nodejs/run-node-tests.mjs --areas timers`：`56 pass / 3 fail / 0 skip`（95%，3 项失败均为 V8 内部标志 `global.gc` / `%`）

### 正式按改动回归（`w11-regress/regress.sh`，基于 `96ad0e33`，相对 `win/main` `29a180ea`）
- 结果目录：`~/h5box-toolchain/w11-regress/results/w61-npm-web-src-96ad0e33-1205-065650`（程序包 `apps-sc2b.tgz`）：
  ```text
  lane                    passed  failed  skipped  groups skipped     time  result
  typecheck                    1       0        0               0    1.5 s  ok
  unit                       110       0        0               0    9.9 s  ok (5 jobs)
  integration                454       0        1               0    212 s  ok (4 jobs)
  e2e:chromium               101       1       33               0    155 s  FAILED (2 shards, chromium 153.0.8010.12)
  e2e:firefox                 89       0       35               0     80 s  ok (3 shards, firefox 155.0)
  ```
- `e2e:chromium` 唯一失败项：`99-display-pywebview.mjs: pywebview desktop app end-to-end (cross-site frame mode)`（`Error: frame: window closed: timed out (last=false)`），单文件派生计划复跑（`results/w61-npm-web-src-96ad0e33-1205-070306`）仍为 `6 passed / 1 failed` 同错。
  - **归因**：`99-display-pywebview.mjs` 为纯 Python（`pywebview` + `bottle`）显示步骤，不执行 `node.jsexe`（因新增夹具目录 `tests/fixtures/web-next/` 触发 `fixtures` 规则被选中），且该跨站 frame 关窗口超时是主干 Chromium 153 上的已知既有失败（`docs/testing.md` 门槛表 `520c2fa`、`8cc291b`、`defbff3`、`eee39d9` 均逐批记录同一失败）。本次改动涉及的所有 Node 单元、集成（含新增 `nodejs-web.test.ts`）与 Chromium/Firefox 浏览器步骤全部一次通过。

## 交回清单

- **C 侧问题**：无。
- **要大改、没做的清单**：无。
- **上游只发原生二进制**：
  - Next.js 16.5.0 默认 Turbopack（`next build`、`next dev`），退路为 `--webpack`（已验证通过）。
  - Next.js 16.5.0 `--rspack`（`@next/rspack-binding@1.0.3` 仅发 12 个原生平台包，无 `wasm32-wasi`）。
- **上游限制**：
  - `create-vite@9.4.0` 的 `qwik` / `qwik-ts` 模板默认 `npm install` 报 `ERESOLVE`（模板 `vite@^8.4.0` 与 `@builder.io/qwik@1.20.4` 的 `peer vite: ">=5 <8"` 冲突，原生与盒内一致；加 `--legacy-peer-deps` 后构建/开发/预览全通过）。
- **比原生慢 5 倍以上的步骤**：均集中在 Vite 8 Rolldown/lightningcss/Qwik/`sharp` Wasm 绑定及 TS 6 JS 替身对比原生二进制的场景（5.1×–16.1×，详表见 `docs/compat/npm-web.md`），未发现可小改消除的盒内热点。
- **共用文件改动**：无（未改 `src/nodejs/standins.cjs`、`tests/integration/node-apps.ts`、`src/kernel/`）。
- **没做成的 / 偶发 / 待答提问**：无。

## 工作站留存日志（`~/h5box-toolchain/w61-npm-web/logs/`）

- 基线与对照：`base-*-{native,box}.log`、`base2-*-{native,box}.log`、`idle-rr-{native,box}.log`
- 修复复测与热路径基准：`fix1-next-box.log`、`bench-fix1.log`
- 正式回归：`regress-96ad0e33.log`、`regress-rerun2-96ad0e33.log`（完整结果在 `w11-regress/results/w61-npm-web-src-96ad0e33-1205-{065650,070306}`）
