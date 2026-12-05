# Web 框架与模板兼容矩阵（web 道）

> 2026-12-05，分支 `task/compat-npm-web`。范围：Astro（`create-astro@5.3.3` / `astro@7.4.14`：minimal、`@astrojs/node` SSR、`blog` MDX/内容集合、`astro check`）、SvelteKit（`sv@1.7.1` / `@sveltejs/kit@3.5.0`：minimal、demo + Tailwind CSS 4 + `@sveltejs/adapter-node`、`svelte-check`）、Nuxt（`create-nuxt@4.1.1` / `nuxt@4.7.1`：dev + Nitro API、SSR 构建与运行、SSG `generate`、`nuxt typecheck`）、React Router 7 与 8（`create-react-router@7.18.7` 与 `8.5.3`：typecheck、dev、build、`react-router-serve`）、`create-next-app@16.5.0` 默认流程（TypeScript + Tailwind CSS 4 + ESLint + App Router + Cache Components：`lint`、`tsc`、Turbopack/webpack/Rspack）、`create-vite@9.4.0` 余下 8 个模板（`preact`/`preact-ts`、`lit`/`lit-ts`、`solid`/`solid-ts`、`qwik`/`qwik-ts`）。

## 总结与测试环境

- **环境**：参考端为 Ubuntu 24.04 原生 Node `v22.23.5` / npm `10.9.9`；盒内为演示镜像 `demo/rootfs.h5img`（Node `v26.13.1` / npm `11.20.0`，`jsExecutables: true`，Node 宿主 `DirectBackend` 直连网络 + `--net-allow-private`）。
- **结论**：主流程矩阵 **59/59 通过**（修复前 **57/59 通过、2/59 失败**：`create-next-app@16.5.0 --yes` 默认开启 Cache Components 后 `next build --webpack` 在静态预渲染 `/favicon.ico` 报 `InvariantError` 并阻塞 `next start`），另记 4 条边界场景（Next.js 默认 Turbopack `build`/`dev` 与 `--rspack` 归类为 `上游只发原生二进制`；`create-vite@9.4.0` 的 `qwik`/`qwik-ts` 默认 `npm install` 因 `vite@^8.4.0` 与 `@builder.io/qwik@1.20.4` 的 `peer vite: ">=5 <8"` 冲突在原生与盒内同样报 `ERESOLVE`，属 `上游限制`，加 `--legacy-peer-deps` 后完整通过）。
- **C 侧问题**：本道未发现需要重编 C 程序或原生库才能修复的问题。
- **需大改未做的项**：无。
- **共用文件**：本道未修改 `src/nodejs/standins.cjs`、`tests/integration/node-apps.ts` 或 `src/kernel/`，全部修复仅涉及 `src/nodejs/{loop.ts,bindings/core.ts}`；`h5box-dist` 增量 **0 字节**（`4,190,413` → `4,190,403` 字节），`node.jsexe` 由 `8,282,038` 增至 `8,282,513` 字节（+475）。

## 兼容矩阵

状态记为修复后结果；“修复前”标出基线表现。“耗时”为同一套脚本顺序在盒内与原生 Node 运行的实测值（React Router 7/8 经空闲单跑复核）。

| # | 项目与版本 | 命令 / 步骤 | 修复前 | 修复后 | 盒里耗时 | 原生耗时 | 倍率 | 原因与归类 |
|---|---|---|---|---|--:|--:|--:|---|
| 1 | Astro `7.4.14`（`create-astro@5.3.3`） | `minimal` 模板创建 + `npm install` | 通过 | 通过 | 38.09 s | 20.41 s | 1.87× | — |
| 2 | Astro `7.4.14` | `npm run dev`（`GET /` 返回 200） | 通过 | 通过 | 10.69 s | 1.74 s | 6.15× | >5×（Vite 8 Rolldown Wasm + SSR 冷启动） |
| 3 | Astro `7.4.14` | `npm run build`（`dist/index.html` 313 B） | 通过 | 通过 | 5.62 s | 0.88 s | 6.40× | >5×（同上，含 Wasm 绑定初始化） |
| 4 | Astro `7.4.14` | `npm run preview`（`GET /` 返回 200） | 通过 | 通过 | 2.87 s | 0.56 s | 5.11× | >5×（Node 与 Astro CLI 冷启动） |
| 5 | Astro `7.4.14` + `@astrojs/node` | SSR 模式（`output: 'server'`）构建 + `node ./dist/server/entry.mjs`（`GET /`） | 通过 | 通过 | 10.18 s | 3.54 s | 2.88× | — |
| 6 | Astro `7.4.14`（`blog` 模板） | MDX / 内容集合 / RSS / Sitemap / `sharp` 创建 + 安装 + 构建 | 通过 | 通过 | 35.55 s | 14.42 s | 2.47× | 仅构建段 13.57 s vs 1.95 s（6.97×，`sharp` Wasm + Vite/MDX） |
| 7 | Astro `7.4.14` + `@astrojs/check` | `npx astro check` | 通过 | 通过 | 10.92 s | 2.80 s | 3.90× | — |
| 8 | SvelteKit `3.5.0`（`sv@1.7.1`，`svelte@5.60.2`，`vite@8.4.1`） | `sv create minimal --types ts --no-add-ons` + `npm install` | 通过 | 通过 | 19.81 s | 12.80 s | 1.55× | — |
| 9 | SvelteKit `3.5.0` | `npm run check`（`svelte-kit sync && svelte-check`） | 通过 | 通过 | 9.23 s | 2.20 s | 4.20× | — |
| 10 | SvelteKit `3.5.0` | `npm run dev`（`GET /` 返回 200） | 通过 | 通过 | 6.67 s | 1.59 s | 4.20× | — |
| 11 | SvelteKit `3.5.0` | `npm run build`（`adapter-auto`） | 通过 | 通过 | 9.01 s | 1.91 s | 4.72× | — |
| 12 | SvelteKit `3.5.0` | `npm run preview`（`GET /` 返回 200） | 通过 | 通过 | 2.78 s | 0.57 s | 4.86× | — |
| 13 | SvelteKit `3.5.0` + Tailwind 4 + `@sveltejs/adapter-node` | `sv create demo --types ts --add tailwindcss=plugins:none` + `adapter-node` 构建与 `node build` 运行（`GET /`） | 通过 | 通过 | 45.94 s | 22.95 s | 2.00× | 仅构建段 17.17 s vs 4.55 s（3.78×）；注：SvelteKit 3 取消 `svelte.config.js`，改在 `vite.config.ts` 的 `sveltekit({ adapter })` 配置 |
| 14 | Nuxt `4.7.1`（`create-nuxt@4.1.1`） | `create-nuxt -t minimal` + `npm install` | 通过 | 通过 | 46.03 s | 37.94 s | 1.21× | — |
| 15 | Nuxt `4.7.1` | `npx nuxt dev`（`GET /` SSR + `server/api/hello.ts` `GET /api/hello` JSON） | 通过 | 通过 | 12.63 s | 2.41 s | 5.25× | >5×（Nitro + Vite Wasm 冷启动） |
| 16 | Nuxt `4.7.1` | `npm run build`（Nitro SSR 构建） | 通过 | 通过 | 10.21 s | 3.38 s | 3.02× | — |
| 17 | Nuxt `4.7.1` | `node .output/server/index.mjs`（`GET /` 返回 200） | 通过 | 通过 | 0.58 s | 0.18 s | 3.23× | — |
| 18 | Nuxt `4.7.1` | `npm run generate`（SSG 输出 `.output/public/index.html`） | 通过 | 通过 | 7.32 s | 2.21 s | 3.32× | — |
| 19 | Nuxt `4.7.1` + `vue-tsc` | `npx nuxt typecheck` | 通过 | 通过 | 7.20 s | 3.36 s | 2.14× | — |
| 20 | React Router `7.18.7`（`create-react-router@7.18.7`，`vite@8.4.1`） | 创建 + `npm install` | 通过 | 通过 | 41.69 s | 21.54 s | 1.94× | — |
| 21 | React Router `7.18.7` | `npm run typecheck`（`react-router typegen && tsc`） | 通过 | 通过 | 8.92 s | 1.43 s | 6.22× | >5×（TS 7 经 JS 版 TS 6 替身，原生为 Go 版 `tsgo`） |
| 22 | React Router `7.18.7` | `npm run dev`（`GET /` 返回 200） | 通过 | 通过 | 3.11 s | 0.83 s | 3.77× | — |
| 23 | React Router `7.18.7` | `npm run build` | 通过 | 通过 | 3.44 s | 0.84 s | 4.09× | — |
| 24 | React Router `7.18.7` | `npm run start`（`react-router-serve`，`GET /` 返回 200） | 通过 | 通过 | 0.69 s | 0.29 s | 2.39× | — |
| 25 | React Router `8.5.3`（`latest`，`vite@8.4.1`） | 创建 + `npm install` | 通过 | 通过 | 18.99 s | 7.56 s | 2.51× | — |
| 26 | React Router `8.5.3` | `npm run typecheck` | 通过 | 通过 | 3.69 s | 1.38 s | 2.69× | — |
| 27 | React Router `8.5.3` | `npm run dev`（`GET /` 返回 200） | 通过 | 通过 | 3.28 s | 0.94 s | 3.50× | — |
| 28 | React Router `8.5.3` | `npm run build` | 通过 | 通过 | 3.21 s | 0.67 s | 4.76× | — |
| 29 | React Router `8.5.3` | `npm run start`（`react-router-serve`，`GET /` 返回 200） | 通过 | 通过 | 0.74 s | 0.29 s | 2.57× | — |
| 30 | Next.js `16.5.0`（`create-next-app@16.5.0 --yes --use-npm`） | 默认创建（TS + Tailwind 4 + ESLint + App Router + Cache Components）+ `npm install` | 通过 | 通过 | 42.97 s | 28.04 s | 1.53× | — |
| 31 | Next.js `16.5.0` | `npm run lint`（ESLint） | 通过 | 通过 | 2.91 s | 1.22 s | 2.38× | — |
| 32 | Next.js `16.5.0` | `npx tsc --noEmit` | 通过 | 通过 | 1.82 s | 1.03 s | 1.77× | — |
| 33 | Next.js `16.5.0` | `npm run build -- --webpack`（含默认 Cache Components 静态预渲染） | **失败** | **通过** | 17.98 s | 14.30 s | 1.26× | **运行时缺口**（已修）：`Loop.runTimers()` 原在同 tick 连跑多个到期定时器未排空微任务，导致 `fast-set-immediate` 报 `InvariantError`；修后与原生一致通过 |
| 34 | Next.js `16.5.0` | `npm run start`（`GET /` 返回 200） | **失败（阻塞）** | **通过** | 0.92 s | 0.40 s | 2.33× | 同 #33（已修）；修后就绪 600 ms，`GET /` 返回 200 |
| 35 | Next.js `16.5.0` | `npm run dev -- --webpack`（`GET /` 返回 200） | 通过 | 通过 | 9.48 s | 7.21 s | 1.31× | — |
| 36 | `create-vite@9.4.0` `preact`（`vite@8.4.1`） | 创建 + `npm install` | 通过 | 通过 | 18.55 s | 13.93 s | 1.33× | — |
| 37 | `create-vite@9.4.0` `preact` | `npm run build` | 通过 | 通过 | 5.23 s | 0.68 s | 7.67× | >5×（Rolldown + lightningcss Wasm） |
| 38 | `create-vite@9.4.0` `preact-ts` | 创建 + `npm install` | 通过 | 通过 | 12.68 s | 6.14 s | 2.07× | — |
| 39 | `create-vite@9.4.0` `preact-ts` | `npm run build`（含 `tsc -b`） | 通过 | 通过 | 8.13 s | 0.59 s | 13.75× | >5×（TS 6 JS 替身 vs 原生 Go `tsgo` + Wasm 打包） |
| 40 | `create-vite@9.4.0` `preact-ts` | `npm run dev`（`GET /` 返回 200） | 通过 | 通过 | 3.53 s | 0.45 s | 7.88× | >5× |
| 41 | `create-vite@9.4.0` `preact-ts` | `npm run preview`（`GET /` 返回 200） | 通过 | 通过 | 2.33 s | 0.41 s | 5.66× | >5× |
| 42 | `create-vite@9.4.0` `lit` | 创建 + `npm install` | 通过 | 通过 | 8.32 s | 5.52 s | 1.51× | — |
| 43 | `create-vite@9.4.0` `lit` | `npm run build` | 通过 | 通过 | 1.67 s | 0.49 s | 3.39× | — |
| 44 | `create-vite@9.4.0` `lit-ts` | 创建 + `npm install` | 通过 | 通过 | 5.83 s | 2.65 s | 2.20× | — |
| 45 | `create-vite@9.4.0` `lit-ts` | `npm run build` | 通过 | 通过 | 2.25 s | 0.34 s | 6.57× | >5× |
| 46 | `create-vite@9.4.0` `lit-ts` | `npm run dev`（`GET /` 返回 200） | 通过 | 通过 | 1.74 s | 0.28 s | 6.19× | >5× |
| 47 | `create-vite@9.4.0` `lit-ts` | `npm run preview`（`GET /` 返回 200） | 通过 | 通过 | 1.47 s | 0.26 s | 5.71× | >5× |
| 48 | `create-vite@9.4.0` `solid` | 创建 + `npm install` | 通过 | 通过 | 16.27 s | 8.25 s | 1.97× | — |
| 49 | `create-vite@9.4.0` `solid` | `npm run build` | 通过 | 通过 | 3.55 s | 0.38 s | 9.29× | >5× |
| 50 | `create-vite@9.4.0` `solid-ts` | 创建 + `npm install` | 通过 | 通过 | 8.26 s | 3.20 s | 2.58× | — |
| 51 | `create-vite@9.4.0` `solid-ts` | `npm run build` | 通过 | 通过 | 4.86 s | 0.54 s | 9.01× | >5× |
| 52 | `create-vite@9.4.0` `solid-ts` | `npm run dev`（`GET /` 返回 200） | 通过 | 通过 | 2.38 s | 0.38 s | 6.36× | >5× |
| 53 | `create-vite@9.4.0` `solid-ts` | `npm run preview`（`GET /` 返回 200） | 通过 | 通过 | 1.98 s | 0.31 s | 6.33× | >5× |
| 54 | `create-vite@9.4.0` `qwik`（`@builder.io/qwik@1.20.4`） | 创建 + `npm install --legacy-peer-deps` | 通过 | 通过 | 20.18 s | 7.57 s | 2.67× | 见边界行（默认安装上游 peerDep 冲突） |
| 55 | `create-vite@9.4.0` `qwik` | `npm run build`（Qwik Wasm 优化器） | 通过 | 通过 | 6.79 s | 0.42 s | 16.14× | >5×（Qwik Wasm 优化器 + Rolldown Wasm） |
| 56 | `create-vite@9.4.0` `qwik-ts` | 创建 + `npm install --legacy-peer-deps` | 通过 | 通过 | 12.98 s | 6.00 s | 2.16× | — |
| 57 | `create-vite@9.4.0` `qwik-ts` | `npm run build` | 通过 | 通过 | 10.00 s | 0.70 s | 14.23× | >5× |
| 58 | `create-vite@9.4.0` `qwik-ts` | `npm run dev`（`GET /` 返回 200） | 通过 | 通过 | 3.20 s | 0.34 s | 9.39× | >5× |
| 59 | `create-vite@9.4.0` `qwik-ts` | `npm run preview`（`serve dist`，`GET /` 返回 200） | 通过 | 通过 | 1.65 s | 1.31 s | 1.26× | — |
| — | Next.js `16.5.0`（边界） | 默认 `npm run build`（Turbopack） | 失败 | 失败（上游限制） | 9.30 s | 6.53 s | — | **上游只发原生二进制**：Turbopack 需原生绑定，Next 明确提示改用 `next build --webpack`（#33） |
| — | Next.js `16.5.0`（边界） | 默认 `npm run dev`（Turbopack） | 失败 | 失败（上游限制） | — | — | — | **上游只发原生二进制**：同上，改用 `next dev --webpack`（#35） |
| — | Next.js `16.5.0`（边界） | `create-next-app --rspack` + `npm run build` | 失败 | 失败（上游限制） | — | — | — | **上游只发原生二进制**：`@next/rspack-binding@1.0.3` 仅发布 12 个原生平台包，无 `wasm32-wasi` |
| — | `create-vite@9.4.0` `qwik` / `qwik-ts`（边界） | 默认 `npm install`（不加 `--legacy-peer-deps`） | 失败 | 失败（上游限制） | 5.90 s | 3.10 s | — | **上游限制**：模板写 `vite@^8.4.0`，而 `@builder.io/qwik@1.20.4` 声明 `peer vite: ">=5 <8"`，原生与盒内同样报 `ERESOLVE` |

## 修复清单与救回的项目

1. **同 tick 多定时器之间排空宿主微任务队列**（`src/nodejs/loop.ts`、`src/nodejs/bindings/core.ts`，`运行时缺口`）
   - **根因**：`create-next-app@16.5.0 --yes` 默认开启 Cache Components（`cacheComponents: true`），预渲染通过 `fast-set-immediate.external.js` 与 `runInSequentialTasks` 用连续 `setTimeout(..., 0)` 分段调度，并在每段开头设状态为 `Waiting`、通过 `queueMicrotask(() => originalNextTick(...))` 收尾复位。真 Node 在 `lib/internal/timers.js` 的 `listOnTimeout`/`processTimers` 每两个到期定时器之间调 `runNextTicks()` → `task_queue.runMicrotasks()`（C++ 同步执行 `v8::MicrotaskQueue::PerformCheckpoint`）；盒内 `runMicrotasks()` 原为空实现，导致 `Loop.runTimers()` 在单次同步 `processTimers()` 内连跑多个到期定时器，前一个定时器的微任务尚未执行、后一个定时器已进入并抛出 `InvariantError: Cannot start capturing immediates again without finishing the previous task (state: Waiting)`。
   - **修复**：不动 `lib/`；`Loop.runTimers()` 固定当轮 `now` 并在调用 `processTimers(now)` 期间置位 `yieldMicrotasks`，`task_queue.runMicrotasks()` 在该标志为真且异步 id 栈为空（`async_hook_fields[kStackLength] === 0`）时抛出私有哨兵 `Loop.YIELD_MICROTASKS` 中止当次同步循环（`lib/internal/timers.js` 在取出下一个定时器/链表前调 `runNextTicks()`，此时栈为空、队列状态完好），`Loop.runTimers()` 捕获后 `await this.drain()` 彻底排空所有 Promise / `queueMicrotask` 及后续 `nextTick`，再以同一 `now` 续跑剩余到期定时器。定时器回调内部的 `runMicrotasks()`（栈深 ≥1：绑定同步回调 lib 的 MakeCallback，如 http2、TLS、HTTP 解析器喂数据；用户显式调 `process._tickCallback()`）不抛，否则哨兵会穿过绑定成为 `Uncaught Symbol(yieldMicrotasks)`。`Loop.run()` 仅在有到期定时器时 `await this.runTimers()`，无定时器迭代零 Promise 分配。
   - **救回**：**Next.js 16.5.0** `create-next-app --yes` 默认流程的 `next build --webpack` 静态预渲染与 `next start`（#33、#34），以及所有依赖同 tick 多定时器间微任务严格排空的框架/库。
   - **验证**：Node 官方 `timers` 测试套件（`node tools/nodejs/run-node-tests.mjs --areas timers`）56/59 通过（95%，余 3 条均依赖 V8 内部标志 `--expose-gc` / `--allow-natives-syntax`，可运行用例 100% 通过）。
   - **体积**：`h5box-dist-0.8.0.tar.gz` 改前 `4,190,413` 字节 → 改后 `4,190,403` 字节（`dist/` 增量 **0 字节**）；`demo/apps/node.jsexe` `8,282,038` → `8,282,513` 字节（+475）。

## 比原生慢 5 倍以上的步骤

- **Vite 8 Wasm 工具链 / TS 6 替身**（#2–#4、#6 构建段、#15、#21、#37、#39–#41、#45–#47、#49、#51–#53、#55、#57–#58，约 `5.1×–16.1×`）：主要来自原生端使用 x86-64 原生二进制（Rolldown、lightningcss、Go 版 TypeScript 7 `tsgo`、Qwik 原生优化器、`sharp` 原生库），而盒内运行对应的 WebAssembly 构建或 JS 版 TS 6 替身，叠加盒内 Node Worker 冷启动开销（单次短命令 0.3–0.8 s 基数小，放大了倍率）。未发现可小改消除的盒内热点。

## C 侧问题、上游原生二进制与已知限制

- **C 侧问题清单**：无。
- **需大改未做的项**：无。
- **上游只发原生二进制**：
  - Next.js 16.5.0 默认 Turbopack（`next build`、`next dev`）：需原生绑定，Next 明确报错并提示改用 `--webpack`。
  - Next.js 16.5.0 `--rspack`（`@next/rspack-binding@1.0.3`）：仅发布 12 个原生平台包，无 `wasm32-wasi` 构建。
- **已知限制 / 上游问题**：
  - `create-vite@9.4.0` 的 `qwik`/`qwik-ts` 模板依赖 `vite@^8.4.0`，与 `@builder.io/qwik@1.20.4` 的 `peer vite: ">=5 <8"` 冲突，原生与盒内默认 `npm install` 同样报 `ERESOLVE`；加 `--legacy-peer-deps` 后完整可用。
  - `processImmediate()` 内连续两个 `setImmediate` 回调之间未做同类哨兵中止（Node `lib/internal/timers.js` 的 `processImmediate` 依赖局部变量 `prevImmediate` 处理中断后 `clearImmediate` 队首，重入会导致 `prevImmediate` 为 `undefined`）；Next.js 16.5.0 在 `unpatchedSetImmediate` 路径中将后续检查排进下一轮 check 阶段，不受影响。

## 热路径性能对照

在机器空闲时（经 `with-lock.mjs` 排队独占）对改前（`2f9885a3`）与改后（`f645ffb7`）两份 `node.jsexe`（`busybox,node` 镜像）交替各跑 5 轮取中位数（方括号为 `[最小–最大]`）：

| 基准项 | 改前中位数 | 改后中位数 | 变化 |
|---|--:|--:|--:|
| `node -e 0`（×10） | 448.5 [399.6–451.1] ms | 411.5 [390.9–422.4] ms | -8.2%（噪声内/略快） |
| `setImmediate` 链（×2000） | 120.7 [105.9–145.3] ms | 118.3 [106.0–138.8] ms | -2.0%（区间重叠） |
| `setTimeout(0)` 同 tick 并发（×200） | 119.1 [106.2–123.5] ms | 113.5 [107.6–126.4] ms | -4.7%（区间重叠） |
| `fs.writeFileSync` + `readFileSync`（×2000） | 159.9 [145.0–179.3] ms | 155.9 [141.7–193.0] ms | -2.5%（区间重叠） |

上表 ×200 一项看不出差别：200 个同时到期的定时器只多约 1 ms，在该项的波动范围内。定时器阶段本身变慢：每多一个同时到期的定时器多一次宿主任务，约 5 µs；1 万个同时排上的 `setTimeout(0)`（从排第一个到最后一个回调跑完）Chromium 里 10.9 → 61.0 ms，Node.js 宿主下 26.0 → 69.7 ms（4 核，交替各 5 轮取中位数，详见 `docs/architecture.md` 的“事件循环”）。12-05 用户定：照这样合，要与真 Node 一致的次序，不为大批同刻定时器另走近似的路。

## 离线回归夹具与测试

- 夹具：复用现有的 `tests/fixtures/nextjs/`（`next@16.4.6`、`@next/swc-wasm-nodejs@16.4.6`、`react@19.3.1`、`react-dom@19.3.1`）；改前的 `node.jsexe` 在它上面同样报 `InvariantError`，不另设 Next 16.5 夹具。
- 集成测试 `tests/integration/nodejs-web.test.ts`（5 例，完全离线）：
  - 4 例原语测试（仅需 `node.jsexe` + BusyBox）：同 tick 多定时器间 Promise / `queueMicrotask` / 嵌套 `nextTick` 排空（含模拟 `fast-set-immediate` 状态机）、跨延迟链表排空 + 微任务内 `clearTimeout` + 新定时器到期保留 + `process._tickCallback()` 保护 + `AsyncLocalStorage` 上下文保持、前一定时器抛 `uncaughtException` 后剩余定时器照常执行，以及定时器回调里经 JS duplex 给 http2 推数据（排着 nextTick）不被哨兵中断（另需原生库）。
  - 1 例端到端离线回归（需 `nextjs` 夹具，缺则跳过并写明原因）：`cacheComponents: true` + `app/favicon.ico` 下 `next build --webpack` 预渲染通过，随后 `next start` 返回 `/` 与 `/favicon.ico` 200。
