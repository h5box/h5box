# 阶段报告：compat-npm-web（web 道）

## 当前进度：基线与失败归类完成

- **分支**：`task/compat-npm-web`（基于最新 `main` `f3c4712c`）
- **环境**：WSL 工作站 `~/h5box-toolchain/w61-npm-web/repo`；参考端原生 Node `v22.23.5` / npm `10.9.9`；盒内 `demo/rootfs.h5img`（`apps-sc2b.tgz` + `npm run build:node` 编译 `node.jsexe` 8088 KiB，Node `v26.13.1` / npm `11.20.0`）。
- **基线体积**：`release/h5box-dist-0.8.0.tar.gz` = `4,190,413` 字节（距 4 MiB 上限余 `3,891` 字节），`demo/apps/node.jsexe` = `8088 KiB`。

## 基线矩阵结果（详情见 `docs/compat/npm-web.md`）

- **主流程总计**：**57/59 通过、2/59 失败**
  - Astro `7.4.14`（`create-astro@5.3.3`）：7/7 通过（minimal 创建/安装/dev/build/preview、`@astrojs/node` SSR、`blog` MDX/内容集合、`astro check`）
  - SvelteKit `3.5.0`（`sv@1.7.1`）：6/6 通过（minimal 创建/安装/`check`/dev/build/preview、demo + Tailwind 4 + `@sveltejs/adapter-node` 构建运行）
  - Nuxt `4.7.1`（`create-nuxt@4.1.1`）：6/6 通过（创建/安装、dev + Nitro API、SSR build、`.output/server/index.mjs`、`generate` SSG、`nuxt typecheck`）
  - React Router `7.18.7` 与 `8.5.3`：10/10 通过（两版本各自创建/安装、typecheck、dev、build、`react-router-serve`）
  - `create-next-app@16.5.0` 默认流程：4/6 通过、2/6 失败（创建/安装、`lint`、`tsc`、`dev --webpack` 通过；`build --webpack` 在 Cache Components 预渲染失败并阻塞 `start`）
  - `create-vite@9.4.0` 余下 8 个模板：24/24 通过（`preact`/`preact-ts`、`lit`/`lit-ts`、`solid`/`solid-ts`、`qwik`/`qwik-ts` 加 `--legacy-peer-deps`）
- **边界（4 条，非盒内缺陷）**：
  - Next.js `16.5.0` 默认 Turbopack `build` / `dev`：`上游只发原生二进制`（退路 `--webpack`）
  - Next.js `16.5.0` `--rspack`：`上游只发原生二进制`（`@next/rspack-binding@1.0.3` 无 `wasm32-wasi` 包）
  - `create-vite@9.4.0` `qwik`/`qwik-ts` 默认 `npm install`：`上游限制`（模板 `vite@^8.4.0` 与 `@builder.io/qwik@1.20.4` 的 `peer vite: ">=5 <8"` 冲突，原生与盒内同样 `ERESOLVE`）

## 失败归类

| 类型 | 条目 | 处置 |
|---|---|---|
| 运行时缺口（可小修） | `next build --webpack`（Cache Components 预渲染 `/favicon.ico` 报 `InvariantError: Cannot start capturing immediates again`）→ 阻塞 `next start` | 下一步在 `src/nodejs/loop.ts` + `src/nodejs/bindings/core.ts` 小修（`dist` 增 0 字节），补离线夹具与集成测试 |
| 上游只发原生二进制 | Next.js Turbopack（默认 `build`/`dev`）、`@next/rspack-binding`（`--rspack`） | 记入矩阵边界，不做 |
| 上游限制 | `create-vite@9.4.0` Qwik 模板默认 `npm install` `ERESOLVE` | 记入矩阵边界，测试 `--legacy-peer-deps` 路径 |
| C 侧问题 | 无 | — |
| 需大改未做 | 无 | — |

## 日志路径（工作站 `~/h5box-toolchain/w61-npm-web/logs/`）

- `base-astro-{native,box}.log`、`base2-astro-{native,box}.log`
- `base-sveltekit-{native,box}.log`、`base2-sveltekit-{native,box}.log`
- `base-nuxt-{native,box}.log`、`base2-nuxt-{native,box}.log`
- `base-react-router-{native,box}.log`、`base2-react-router-{native,box}.log`
- `base-next-{native,box}.log`
- `base-vite-extra-{native,box}.log`、`base2-qwik-{native,box}.log`
- `base-extra-{native,box}.log`、`base-extra2-{native,box}.log`
