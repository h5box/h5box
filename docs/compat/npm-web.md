# Web 框架与模板兼容矩阵（web 道）

> 2026-12-05，分支 `task/compat-npm-web`。范围：Astro（`create-astro@5.3.3` / `astro@7.4.14`：minimal、`@astrojs/node` SSR、`blog` MDX/内容集合、`astro check`）、SvelteKit（`sv@1.7.1` / `@sveltejs/kit@3.5.0`：minimal、demo + Tailwind CSS 4 + `@sveltejs/adapter-node`、`svelte-check`）、Nuxt（`create-nuxt@4.1.1` / `nuxt@4.7.1`：dev + Nitro API、SSR 构建与运行、SSG `generate`、`nuxt typecheck`）、React Router 7 与 8（`create-react-router@7.18.7` 与 `8.5.3`：typecheck、dev、build、`react-router-serve`）、`create-next-app@16.5.0` 默认流程（TypeScript + Tailwind CSS 4 + ESLint + App Router + Cache Components：`lint`、`tsc`、Turbopack/webpack/Rspack）、`create-vite@9.4.0` 余下 8 个模板（`preact`/`preact-ts`、`lit`/`lit-ts`、`solid`/`solid-ts`、`qwik`/`qwik-ts`）。

## 总结与测试环境

- **环境**：参考端为 Ubuntu 24.04 原生 Node `v22.23.5` / npm `10.9.9`；盒内为演示镜像 `demo/rootfs.h5img`（Node `v26.13.1` / npm `11.20.0`，`jsExecutables: true`，Node 宿主 `DirectBackend` 直连网络 + `--net-allow-private`）。
- **结论（基线）**：主流程矩阵 **57/59 通过、2/59 失败**（`create-next-app@16.5.0 --yes` 默认开启 Cache Components 后，`next build --webpack` 在盒内静态预渲染 `/favicon.ico` 时触发 `InvariantError`，进而阻塞 `next start`），另记 4 条边界场景（Next.js 默认 Turbopack `build`/`dev` 与 `--rspack` 归类为 `上游只发原生二进制`；`create-vite@9.4.0` 的 `qwik`/`qwik-ts` 默认 `npm install` 因 `vite@^8.4.0` 与 `@builder.io/qwik@1.20.4` 的 `peer vite: ">=5 <8"` 冲突在原生与盒内同样报 `ERESOLVE`，属 `上游限制`，加 `--legacy-peer-deps` 后完整通过）。
- **C 侧问题**：本道基线未发现需要重编 C 程序或原生库才能修复的问题。
- **需大改未做的项**：无。

## 兼容矩阵

下表为基线实测结果（同一套驱动脚本顺序在原生 Node 与盒内运行；部分步骤处于机器多任务共用状态，最终将复核空闲单跑倍率）。

| # | 项目与版本 | 命令 / 步骤 | 基线 | 盒里耗时 | 原生耗时 | 倍率 | 原因与归类 |
|---|---|---|---|--:|--:|--:|---|
| 1 | Astro `7.4.14`（`create-astro@5.3.3`） | `minimal` 模板创建 + `npm install` | 通过 | 38.09 s | 20.41 s | 1.87× | — |
| 2 | Astro `7.4.14` | `npm run dev`（`GET /` 返回 200） | 通过 | 10.69 s | 1.74 s | 6.15× | >5×（Vite 8 Wasm/Rolldown + SSR 启动开销） |
| 3 | Astro `7.4.14` | `npm run build`（`dist/index.html` 313 B） | 通过 | 5.62 s | 0.88 s | 6.40× | >5×（同上，含首次替身/Wasm 初始化） |
| 4 | Astro `7.4.14` | `npm run preview`（`GET /` 返回 200） | 通过 | 2.87 s | 0.56 s | 5.11× | >5×（Node 启动与 Astro CLI 加载） |
| 5 | Astro `7.4.14` + `@astrojs/node` | SSR 模式（`output: 'server'`）构建 + `node ./dist/server/entry.mjs`（`GET /`） | 通过 | 10.18 s | 3.54 s | 2.88× | — |
| 6 | Astro `7.4.14`（`blog` 模板） | MDX / 内容集合 / RSS / Sitemap / `sharp` 创建 + 安装 + 构建 | 通过 | 35.55 s | 14.42 s | 2.47× | 仅构建段 13.57 s vs 1.95 s（6.97×，`sharp` Wasm + Vite/MDX） |
| 7 | Astro `7.4.14` + `@astrojs/check` | `npx astro check` | 通过 | 10.92 s | 2.80 s | 3.90× | — |
| 8 | SvelteKit `3.5.0`（`sv@1.7.1`，`svelte@5.60.2`，`vite@8.4.1`） | `sv create minimal --types ts --no-add-ons` + `npm install` | 通过 | 19.81 s | 12.80 s | 1.55× | — |
| 9 | SvelteKit `3.5.0` | `npm run check`（`svelte-kit sync && svelte-check`） | 通过 | 9.23 s | 2.20 s | 4.20× | — |
| 10 | SvelteKit `3.5.0` | `npm run dev`（`GET /` 返回 200） | 通过 | 6.67 s | 1.59 s | 4.20× | — |
| 11 | SvelteKit `3.5.0` | `npm run build`（`adapter-auto`） | 通过 | 9.01 s | 1.91 s | 4.72× | — |
| 12 | SvelteKit `3.5.0` | `npm run preview`（`GET /` 返回 200） | 通过 | 2.78 s | 0.57 s | 4.86× | — |
| 13 | SvelteKit `3.5.0` + Tailwind 4 + `@sveltejs/adapter-node` | `sv create demo --types ts --add tailwindcss=plugins:none` + `adapter-node` 构建与 `node build` 运行（`GET /`） | 通过 | 45.94 s | 22.95 s | 2.00× | 仅构建段 17.17 s vs 4.55 s（3.78×） |
| 14 | Nuxt `4.7.1`（`create-nuxt@4.1.1`） | `create-nuxt -t minimal` + `npm install` | 通过 | 46.03 s | 37.94 s | 1.21× | — |
| 15 | Nuxt `4.7.1` | `npx nuxt dev`（`GET /` SSR + `server/api/hello.ts` `GET /api/hello` JSON） | 通过 | 12.63 s | 2.41 s | 5.25× | >5×（Nitro + Vite Wasm 冷启动） |
| 16 | Nuxt `4.7.1` | `npm run build`（Nitro SSR 构建） | 通过 | 10.21 s | 3.38 s | 3.02× | — |
| 17 | Nuxt `4.7.1` | `node .output/server/index.mjs`（`GET /` 返回 200） | 通过 | 0.58 s | 0.18 s | 3.23× | — |
| 18 | Nuxt `4.7.1` | `npm run generate`（SSG 输出 `.output/public/index.html`） | 通过 | 7.32 s | 2.21 s | 3.32× | — |
| 19 | Nuxt `4.7.1` + `vue-tsc` | `npx nuxt typecheck` | 通过 | 7.20 s | 3.36 s | 2.14× | — |
| 20 | React Router `7.18.7`（`create-react-router@7.18.7`，`vite@8.4.1`） | 创建 + `npm install` | 通过 | 43.33 s | 13.92 s | 3.11× | — |
| 21 | React Router `7.18.7` | `npm run typecheck`（`react-router typegen && tsc`） | 通过 | 9.28 s | 1.51 s | 6.14× | >5×（TS 7 经 JS 版 TS 6 替身，原生为 Go 版 `tsgo`） |
| 22 | React Router `7.18.7` | `npm run dev`（`GET /` 返回 200） | 通过 | 3.36 s | 0.87 s | 3.86× | — |
| 23 | React Router `7.18.7` | `npm run build` | 通过 | 3.36 s | 0.87 s | 3.87× | — |
| 24 | React Router `7.18.7` | `npm run start`（`react-router-serve`，`GET /` 返回 200） | 通过 | 0.74 s | 0.29 s | 2.60× | — |
| 25 | React Router `8.5.3`（`latest`，`vite@8.4.1`） | 创建 + `npm install` | 通过 | 20.45 s | 7.81 s | 2.62× | — |
| 26 | React Router `8.5.3` | `npm run typecheck` | 通过 | 6.27 s | 1.34 s | 4.66× | — |
| 27 | React Router `8.5.3` | `npm run dev`（`GET /` 返回 200） | 通过 | 7.36 s | 0.92 s | 8.02× | >5×（待空闲单跑复核） |
| 28 | React Router `8.5.3` | `npm run build` | 通过 | 7.62 s | 0.74 s | 10.30× | >5×（Rolldown/lightningcss Wasm，待空闲复核） |
| 29 | React Router `8.5.3` | `npm run start`（`react-router-serve`，`GET /` 返回 200） | 通过 | 2.44 s | 0.29 s | 8.55× | >5×（待空闲复核） |
| 30 | Next.js `16.5.0`（`create-next-app@16.5.0 --yes --use-npm`） | 默认创建（TS + Tailwind 4 + ESLint + App Router + Cache Components）+ `npm install` | 通过 | 50.93 s | 28.04 s | 1.82× | — |
| 31 | Next.js `16.5.0` | `npm run lint`（ESLint） | 通过 | 3.12 s | 1.22 s | 2.55× | — |
| 32 | Next.js `16.5.0` | `npx tsc --noEmit` | 通过 | 2.11 s | 1.03 s | 2.05× | — |
| 33 | Next.js `16.5.0` | `npm run build -- --webpack`（含默认 Cache Components 静态预渲染） | **失败** | 19.94 s | 14.30 s | — | **运行时缺口**：预渲染 `/favicon.ico` 报 `InvariantError: Cannot start capturing immediates again without finishing the previous task (state: Waiting)`，根因见下文 |
| 34 | Next.js `16.5.0` | `npm run start`（`GET /` 返回 200） | **失败（阻塞）** | — | 0.40 s | — | 因 #33 构建失败未产物，待 #33 修复后复测 |
| 35 | Next.js `16.5.0` | `npm run dev -- --webpack`（`GET /` 返回 200） | 通过 | 10.91 s | 7.21 s | 1.51× | — |
| 36 | `create-vite@9.4.0` `preact`（`vite@8.4.1`） | 创建 + `npm install` | 通过 | 18.55 s | 13.93 s | 1.33× | — |
| 37 | `create-vite@9.4.0` `preact` | `npm run build` | 通过 | 5.23 s | 0.68 s | 7.67× | >5×（Rolldown/lightningcss Wasm） |
| 38 | `create-vite@9.4.0` `preact-ts` | 创建 + `npm install` | 通过 | 12.68 s | 6.14 s | 2.07× | — |
| 39 | `create-vite@9.4.0` `preact-ts` | `npm run build`（含 `tsc -b`） | 通过 | 8.13 s | 0.59 s | 13.75× | >5×（TS 6 JS 替身 vs 原生 Go `tsgo` + Wasm 打包） |
| 40 | `create-vite@9.4.0` `preact-ts` | `npm run dev`（`GET /` 返回 200） | 通过 | 3.53 s | 0.45 s | 7.88× | >5× |
| 41 | `create-vite@9.4.0` `preact-ts` | `npm run preview`（`GET /` 返回 200） | 通过 | 2.33 s | 0.41 s | 5.66× | >5× |
| 42 | `create-vite@9.4.0` `lit` | 创建 + `npm install` | 通过 | 8.32 s | 5.52 s | 1.51× | — |
| 43 | `create-vite@9.4.0` `lit` | `npm run build` | 通过 | 1.67 s | 0.49 s | 3.39× | — |
| 44 | `create-vite@9.4.0` `lit-ts` | 创建 + `npm install` | 通过 | 5.83 s | 2.65 s | 2.20× | — |
| 45 | `create-vite@9.4.0` `lit-ts` | `npm run build` | 通过 | 2.25 s | 0.34 s | 6.57× | >5× |
| 46 | `create-vite@9.4.0` `lit-ts` | `npm run dev`（`GET /` 返回 200） | 通过 | 1.74 s | 0.28 s | 6.19× | >5× |
| 47 | `create-vite@9.4.0` `lit-ts` | `npm run preview`（`GET /` 返回 200） | 通过 | 1.47 s | 0.26 s | 5.71× | >5× |
| 48 | `create-vite@9.4.0` `solid` | 创建 + `npm install` | 通过 | 16.27 s | 8.25 s | 1.97× | — |
| 49 | `create-vite@9.4.0` `solid` | `npm run build` | 通过 | 3.55 s | 0.38 s | 9.29× | >5× |
| 50 | `create-vite@9.4.0` `solid-ts` | 创建 + `npm install` | 通过 | 8.26 s | 3.20 s | 2.58× | — |
| 51 | `create-vite@9.4.0` `solid-ts` | `npm run build` | 通过 | 4.86 s | 0.54 s | 9.01× | >5× |
| 52 | `create-vite@9.4.0` `solid-ts` | `npm run dev`（`GET /` 返回 200） | 通过 | 2.38 s | 0.38 s | 6.36× | >5× |
| 53 | `create-vite@9.4.0` `solid-ts` | `npm run preview`（`GET /` 返回 200） | 通过 | 1.98 s | 0.31 s | 6.33× | >5× |
| 54 | `create-vite@9.4.0` `qwik`（`@builder.io/qwik@1.20.4`） | 创建 + `npm install --legacy-peer-deps` | 通过 | 20.18 s | 7.57 s | 2.67× | 见边界行（默认安装上游 peerDep 冲突） |
| 55 | `create-vite@9.4.0` `qwik` | `npm run build`（Qwik Wasm 优化器） | 通过 | 6.79 s | 0.42 s | 16.14× | >5×（Qwik Wasm 优化器 + Rolldown Wasm） |
| 56 | `create-vite@9.4.0` `qwik-ts` | 创建 + `npm install --legacy-peer-deps` | 通过 | 12.98 s | 6.00 s | 2.16× | — |
| 57 | `create-vite@9.4.0` `qwik-ts` | `npm run build` | 通过 | 10.00 s | 0.70 s | 14.23× | >5× |
| 58 | `create-vite@9.4.0` `qwik-ts` | `npm run dev`（`GET /` 返回 200） | 通过 | 3.20 s | 0.34 s | 9.39× | >5× |
| 59 | `create-vite@9.4.0` `qwik-ts` | `npm run preview`（`serve dist`，`GET /` 返回 200） | 通过 | 1.65 s | 1.31 s | 1.26× | — |
| — | Next.js `16.5.0`（边界） | 默认 `npm run build`（Turbopack） | 失败 | 9.50 s | 6.53 s | — | **上游只发原生二进制**：Turbopack 需原生绑定，Next 明确提示改用 `next build --webpack` |
| — | Next.js `16.5.0`（边界） | 默认 `npm run dev`（Turbopack） | 失败 | — | — | — | **上游只发原生二进制**：同上，改用 `next dev --webpack`（#35 通过） |
| — | Next.js `16.5.0`（边界） | `create-next-app --rspack` + `npm run build` | 失败 | — | — | — | **上游只发原生二进制**：`@next/rspack-binding@1.0.3` 仅发布 12 个原生平台包，无 `wasm32-wasi` |
| — | `create-vite@9.4.0` `qwik` / `qwik-ts`（边界） | 默认 `npm install`（不加 `--legacy-peer-deps`） | 失败 | 5.90 s | 3.10 s | — | **上游限制**：模板写 `vite@^8.4.0`，而 `@builder.io/qwik@1.20.4` 声明 `peer vite: ">=5 <8"`，原生与盒内同样报 `ERESOLVE` |

## 失败归类与根因分析

1. **运行时缺口（可小修）：同 tick 多定时器之间未排空微任务队列（影响 #33、#34：`create-next-app@16.5.0` 默认 `next build --webpack` + `next start`）**
   - **现象**：`create-next-app@16.5.0 --yes` 生成的默认项目在 `next.config.ts` 启用 Cache Components；运行 `next build --webpack` 编译通过后，在静态预渲染 `/favicon.ico` 时抛出：
     `Error [InvariantError]: Invariant: Cannot start capturing immediates again without finishing the previous task (state: Waiting)`，栈位于 `Loop.runTimers`。
   - **根因**：Next.js 的 `fast-set-immediate.external.js` 在分段预渲染（`runInSequentialTasks`）里用连续 `setTimeout(..., 0)` 调度各阶段：每个定时器回调开头调 `DANGEROUSLY_runPendingImmediatesAfterCurrentTask()`，设状态为 `Waiting` 并通过 `queueMicrotask(() => originalNextTick(...))` 在当前定时器结束后收尾、把状态清回 `null`。真 Node 在 `lib/internal/timers.js` 的 `listOnTimeout` / `processTimers` 每两个到期定时器之间调 `runNextTicks()` → `task_queue.runMicrotasks()`（C++ 同步执行 `v8::MicrotaskQueue::PerformCheckpoint`）。盒内运行时（`src/nodejs/bindings/core.ts`）因 JS 无法同步驱动引擎微任务队列，`runMicrotasks()` 是空实现，导致 `Loop.runTimers()` 在单次同步 `processTimers(now)` 里连跑多个到期定时器，第一个定时器的 `queueMicrotask` 还没跑、第二个定时器就已进入并撞上 `state: Waiting`。
   - **修复方案（小修）**：不动 `lib/`，仅改 `src/nodejs/loop.ts` 与 `src/nodejs/bindings/core.ts`（不进 `dist/`，`h5box-dist` 增量 0 字节）：在 `Loop.runTimers()` 调用 `processTimers(now)` 期间置位 `yieldMicrotasks`，`task_queue.runMicrotasks()` 在该标志为真时抛出私有哨兵错误中止当前同步批次（`lib/internal/timers.js` 是在取出下一个定时器前调用 `runNextTicks()`，链表与优先队列状态完好），`Loop.runTimers()` 捕获哨兵后 `await this.drain()` 彻底排空 V8 微任务与 `nextTick`，再以同一个 `now` 续跑剩余到期定时器。单个到期定时器的热路径零额外开销。
