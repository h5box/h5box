# 任务书：真实的 npm 负载在盒里跑一遍，记矩阵、补缺口、留回归

> 2026-11-27 写；12-05 起余下的 web、data 两道交用户电脑上的 agent，一道一个任务，共用的规矩、环境与分支见
> [README.md](README.md)“兼容道”（大改不做，体积与性能优先）。做完主会话把矩阵并进 [compat.md](../compat.md)
> 新的一章、各包状态并进 [node-addons.md](../node-addons.md) 与 [status.md](../status.md)，删掉任务书与 `docs/compat/npm-*.md`。

## 背景

- 项目所有者 11-27 定：先做兼容与稳定。接手的只改 TypeScript 一侧（`src/nodejs`、`src/kernel`、替身表），不重编 C/Rust。
- 已验过、不重做（architecture.md“Node.js（原型）”的真实程序、node-addons.md、node-sqlite.md）：npm 从真实 registry 装、Express、
  tsc（TS 7 由 TS 6 代跑）、create-vite 的七个模板与 Vite 5–8、vitest（forks/threads，happy-dom、jsdom）、模板里的 ESLint、
  svelte-check、prettier、terser、Rollup 与 esbuild 的 Wasm 版、tsx、tsup、Tailwind 4、Next.js 16（webpack 一路）、sharp 的基本用法、
  `prisma generate`、better-sqlite3（替身，自带测试 361 过 303）、Drizzle 与 Kysely；turbo、biome、Prisma 的 schema-engine
  （原生可执行文件）已判不可做。compat.md 只有 shell 命令，pnpm、yarn 在那里只记作“盒里没有”。

## 先读

AGENTS.md、`src/nodejs/AGENTS.md`（替身、原生插件）、node-addons.md、architecture.md 的“原生依赖的替身”、
`tests/integration/node-apps.ts` 与 `tools/nodejs/fetch-fixtures.mjs` 的文件头、[testing.md](../testing.md)“怎样加测试”。

## 环境

共用的几步（克隆、程序包、`npm run build:node`、盒里出网、回归）见 README“兼容道”。本道另要：

1. `node tools/nodejs/fetch-fixtures.mjs`；盒里 `node bin/h5box.mjs --rootfs demo/rootfs.h5img --js-executables --net direct --net-allow-private sh`。
2. 原生对照用 README 里的 Node v22（盒里是 v26），只因版本不同的差别在矩阵里注明。
3. 集成单文件 `node --test --test-concurrency=1 tests/integration/nodejs-frontend.test.ts`；`npm run typecheck`；
   浏览器里的步骤（`60-vite.mjs` 等）经 `regress.sh` 跑。

## 道（互不相交，一人一道）

| 道 | 项目（已验过的只复核） |
| --- | --- |
| pm（做完，11-27：[compat/npm-pm.md](../compat/npm-pm.md)） | pnpm（workspace、硬链接与符号链接）、yarn 1 与 4（PnP）、corepack、npm workspaces、`npm ci`、`npm create`/`npm exec` 的机制 |
| tools（做完，11-29，后续 11-30 并入：[compat/npm-tools.md](../compat/npm-tools.md)） | Jest、webpack 5 与它的 dev server、Vitest 的 watch 与覆盖率、`tsc --build`/`--watch`、ESLint 的类型规则、Prettier 整仓 |
| web | Astro、SvelteKit（`sv create`）、Nuxt、React Router 7（Remix 的后继）、`create-next-app` 的默认流程、create-vite 余下的模板 |
| data | Prisma（client、migrate 的退路）、PGlite、Drizzle 与 drizzle-kit、better-sqlite3 剩下的失败、sharp 自带的测试 |

框架官方的脚手架失败时：毛病在 npm create 机制的交 pm 道，在框架自己的归 web 道。

## 要做的（每道）

1. **走一遍**：各项目当前的稳定版，照官方文档建项目、装、开发、构建、测试或运行；同样步骤在原生 Node 上跑一遍作对照。
2. **矩阵**：`docs/compat/npm-<道>.md` 一行一步：项目与版本、命令、通过/失败/部分、盒里与原生的耗时、失败的原因与归类
   （运行时缺口、内核缺口、缺替身、上游只发原生二进制、C 侧）。C 侧只记现象、最小复现与判断，交主会话。
3. **修**：运行时、内核的缺口与缺的替身（`src/nodejs/standins.cjs`），先复现，按“救回几个项目”排。
4. **回归**：修好的项目留夹具 `tests/fixtures/<名>/`（`package.json` 加 lockfile，第三方代码不入库，取夹具的脚本自己发现目录），
   测试放新的 `tests/integration/nodejs-<道>.test.ts`，经 `node-apps.ts` 用盒里的 registry；缺夹具时跳过并写明原因。

## 不做与并行的规矩

- 不做：不重编 C 程序、原生库、程序包；不碰别的道的项目；自动测试不连真实 registry。
- 分支、交之前的 rebase 与回归、几道改同一处的规矩见 README“兼容道”。

## 验收与交付

- 矩阵；每个修复有回归测试、记了 dist 字节的增减（动到热路径的另记前后的中位数），回归全绿；C 侧问题清单（现象、盒里的复现命令、
  判断）；要大改、没做的清单（现象、根因、要改哪里、估计多大）。
- **提交**：格式照 CLAUDE.md（中文 `type:简短说明`，下面每行 `- 描述`），矩阵与每类修复分开提交。**回报**：矩阵的通过数；
  修了什么、各救回哪些项目、dist 各增减多少；交回的 C 侧问题、要大改的与“上游只发原生二进制”的清单；比原生慢得多的步骤与倍数；
  没查清的与偶发的。

## 规矩

- 许可与隐私：第三方的东西先读许可原文；不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
- 修 Bug 先复现、定位根因，带回归测试；不为过测试而改、跳过或删测试；偶发失败先查测试自己的竞争（AGENTS.md 踩坑）。
