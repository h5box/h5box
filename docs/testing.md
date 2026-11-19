# 回归手册

回归是一条命令：`npm run regress`（`scripts/regress.ts`，选择在 `scripts/regress-plan.ts`）。它先由改动算出计划
（跑哪些道、每道里哪些测试文件或步骤文件、各因为哪个改动或哪条规则），打印出来，再按道跑，每道写一个结果文件，
最后汇成一张表、给出结论和退出码。

## 两档

| 档 | 什么时候 | 跑什么 |
| --- | --- | --- |
| `affected`（默认） | 每批合入 `main` 之前 | 类型检查；改动够得着的单元、集成测试文件；改动够得着的浏览器步骤文件，在 Chromium 与 Firefox 各一遍 |
| `full` | 发版之前；换了 `demo/apps`、浏览器镜像之后 | 全部：类型检查、单元、集成、Chromium、Firefox、WebKit（只作记录）、Chromium 不带 `demo/apps` |

- 基准是 `origin/main`（main 只在门槛通过后才推进）：`affected` 比的是工作树（含未提交、未跟踪的文件）与它的合并基点。
- WebKit 只作记录：它的失败列在汇总里，不算整体失败（`docs/status.md`“回归与各浏览器”）。
- 选择器只看得见仓库：`demo/apps`（程序包、`node.jsexe`）、`node_modules` 的缓存与夹具、浏览器镜像换了，它不知道，跑 `full`。

## 命令

```sh
npm run regress -- --plan                    # 只打印计划（相对 origin/main）
npm run regress -- --plan --json > plan.json # 给外层脚本用的计划
npm run regress                              # affected：按计划依次跑完各道，打印汇总
npm run regress -- full --jobs 4 --shards 2  # 整套：集成 4 个文件同时跑，每个浏览器分两个页面
npm run regress -- --since HEAD~3            # 换一个基准
npm run regress -- --changed changed.txt     # 没有 .git 的树：改动的路径一行一个
npm run regress -- full --lane unit,integration          # 只跑计划里的这几道
npm run regress -- --plan-file plan.json --lane e2e:firefox --out /results   # 照一份计划跑一道
npm run regress -- summary /results          # 把若干结果文件汇成表；有道失败或缺结果时退出码 1
npm run regress -- compare a.json b.json     # 两个结果文件里跑过的用例是否相同
npm run regress -- replay 0ce0fa1..a9be03d   # 对一段历史提交算 affected 的计划，按上一轮用时估时间
```

- 道：`typecheck`、`unit`、`integration`、`e2e:chromium`、`e2e:firefox`、`e2e:webkit`、`e2e-noapps:chromium`。
- `--jobs <n>`：集成同时跑的测试文件数，默认与单元一样是核数减一（`node --test` 的默认；容器里核数按
  `--cpuset-cpus` 算，`--cpus` 限额它看不见，那时显式给 `--jobs`）。
- `--shards <n>`：浏览器一道把步骤文件分给 n 个页面同时跑。`--parallel`：各道同时跑（默认一道接一道）。
- `--out <dir>`：结果文件的目录，默认 `.regress/`（不入库）；上一轮的结果也从这里读，用来分片。
- 浏览器的道先 `node scripts/build.mjs` 一次；`--no-build` 用已有的构建（外层脚本先建好时）。
- `e2e-noapps:chromium` 在没有 `demo/apps` 的树里跑：这棵树有 `demo/apps` 时，它把树（git 看得见的文件，没有 `.git` 时按
  `.gitignore`）复制到临时目录、链上 `node_modules`、在那里构建再跑，跑完删掉。
- 浏览器的道跑的是 `tests/e2e/run.mjs`：挑步骤用 `STEP_FILES=<步骤文件,...>`（`run.mjs` 表示写在 run.mjs 里的步骤），
  结果用 `RESULTS=<文件>`；手动的 `STEPS=<正则>` 照旧可用。
- 退出码：0 通过（或没有要跑的）；1 有道失败、缺结果或构建失败；2 用法或环境的错（不是 git 检出又没给 `--changed`、
  `summary` 的目录里既没有结果文件也没有 `plan.json`）。外层脚本只认退出码，不要从输出里猜。

## 选择的规则

一个测试文件依赖的是：它（传递地）导入的文件（esbuild 的 metafile，`packages: 'external'`，带字面量的动态导入也算）；
它的代码在字符串里写出的仓库文件（`path.join(root, 'gateway/server.ts')`、`new URL('./x', import.meta.url)`、
`join(import.meta.dirname, '../../tools/mkrootfs.mjs')`；`src/` 里只认相对路径，导入说明符交给 esbuild，`.md` 不认）；
以及下面规则表给它的。`scripts/build.mjs` 依赖它打的每个包的输入，所以跑构建的测试（`pack-dist`）跟着包走。

浏览器步骤另看页面加载的包（构建的 metafile 给出“源文件 → 进了哪些包”）：

- 改动进了**核心包**（演示页的 `main.js`、`h5box.js`、`kernel.worker.js`、`process.worker.js`），或进了演示镜像
  （`tools/mkrootfs.mjs` 依赖的文件：`mkimage`、按需程序登记表等），或是 `run.mjs`、`serve.mjs`、`build.mjs`、
  `demo/index.html`：**全部步骤**。
- 只进了**边缘包**：用到它的步骤文件。用没用到从步骤文件（连同它导入的 `tests/e2e/` 下的辅助文件）的源码看：
  `lite.js`、`lite.worker.js` 看 `fallback: 'lite'` 或包名，`frame.js`（及 `frame.html`）看 `frame:`、`frame.html`、`?frame=`，
  `portal.sw.js` 看 `portal`，`agent.js` 看包名（`scripts/regress-plan.ts` 的 `USES`）。写在 `run.mjs` 里的步骤也这样看。
- 服务器端子项目（`gateway/`、`relay/`）和步骤文件自己：按上面的导入与名字，只跑用到它的步骤文件。

规则表（`scripts/regress-plan.ts` 的 `RULES`，理由写在每条里）：

| 规则 | 路径 | 跑什么 |
| --- | --- | --- |
| dependencies | `package.json`、`package-lock.json`、子项目与空包的 `package.json` | 门槛的全部（类型检查、单元、集成、Chromium、Firefox） |
| tsconfig | `tsconfig.json` | 类型检查与全部步骤（esbuild 打包时读它） |
| test-programs | `tests/programs/` | 导入 `helpers.ts`、`mkrootfs.mjs`（装这些程序）的测试，`wasm.test.ts`，全部步骤（镜像的 `/opt/tests`） |
| userland | `userland/` | 导入 `helpers.ts`、`mkrootfs.mjs` 的测试，全部步骤（每个镜像都有 toolbox） |
| fixtures | `tests/fixtures/` | 导入 `fetch-fixtures.mjs` 的测试与步骤（夹具按 lockfile 取），`localdir.test.ts` |
| node-runtime | `src/nodejs/` 的源文件 | 导入 `helpers.ts` 的测试与全部步骤：它们用 `demo/apps/node.jsexe`，那是 `npm run build:node` 由这些源文件打的 |
| demo-page、browsers、harness | `demo/index.html`；`tests/e2e/Dockerfile`；`run.mjs`、`serve.mjs`、`build.mjs` | 全部步骤 |
| frame-page | `src/frame/frame.html` | 用 frame 的步骤文件（构建把它复制到 `frame.js` 旁边） |
| toolchain | `tools/toolchain/`、`build-programs`、`prepare-wasm`、`fetch-wali-apps`、`tools/nodejs/build.mjs` 等 | 不跑：它们造的东西或在仓库里（改了另有规则）或在仓库外；它们写出的文件名也不算测试的输入 |
| compat、by-hand | `tests/compat/`；量具、手工检查、命令行、跨域代理、示例 | 不跑（手动跑；`.ts` 的有类型检查） |
| declarations | `*.d.ts`、`*.d.mts` | 只有类型检查 |
| docs | `*.md`、`docs/`、`LICENSES/`、`.gitignore` | 不跑 |

另外：只为类型而导入的文件（esbuild 去掉了这种导入）只跑类型检查；任何 `.ts` 改动都跑类型检查；计划里只要有测试，
单元一道就带上 `tests/unit/regress.test.ts`（它拿规则核对整棵树）。

**拿不准就全跑**：一个改动的路径既不在任何测试的依赖里、也没有规则管它、又不是文档，计划就跑门槛的全部
（类型检查、单元、集成、Chromium、Firefox 各自全套），并在计划里写出是哪个路径；导入关系建不起来（有导入解析不了）时也一样。
删掉的文件只按规则看（它的导入方随它一起改了，否则导入关系建不起来）。

## 收尾的检查

`run.mjs` 里标了 `always` 的步骤无论怎么挑（`STEPS`、`STEP_FILES`、分片）都跑：

| 步骤 | 每次都跑 | 理由 |
| --- | --- | --- |
| page is cross-origin isolated and boots | 是 | 其余步骤的前提 |
| the process worker script is downloaded once per boot | 是（新改） | 对任何子集都成立：自己起 box 的步骤从 `requested` 里去掉了它们的下载，这一步核对的正是这件事（漏掉过一次，见 f9c168d） |
| no errors were logged to the browser console | 是 | 对任何子集都成立 |
| persistence: … survive a reload | 否 | 是持久化本身的用例，不核对别的步骤留下了什么；随 `run.mjs` 自己的步骤（第 1 片）跑 |
| a reload boots from the cached image | 否 | 要 Portal 那一步在重载前读过的文件已经在缓存里，单挑别的步骤时不成立 |
| boot option cacheWorkerScript: false | 否 | 是这个选项的用例，自成一体；放在下载次数那一步之后 |
| ?shell=bash | 否 | bash 登录 shell 的用例 |

## 结果文件与汇总

每道结束写 `<out>/<道>.json`（`e2e:chromium` 写成 `e2e.chromium.json`），日志是同名的 `.log`（构建的在 `build.log`），
开跑时写 `<out>/plan.json`（照 `--plan-file` 跑时不写：计划文件由外层脚本放进去）。结果文件里有：通过、失败、跳过的
条数（单元与集成同 `node --test` 的数法），**整组跳过的组数**（`describe(…, { skip })` 的组，它里面的用例不计入
“跳过”），每个测试文件或步骤文件的用时与条数，失败用例的名字与报错的前几十行，跳过的原因，每个用例的结果
（`cases`），以及 Node 版本、核数、`demo/apps` 里的文件数、浏览器版本、并发数、片数。

`summary` 把一个目录或若干结果文件汇成一张表，列出失败、跳过的原因（整组跳过的单列）、`plan.json` 里有而没有结果文件的道；
有道失败或缺结果（只作记录的道除外）时退出码为 1；目录里既没有结果文件也没有 `plan.json` 时报错（退出码 2），
指错了目录不会被当成通过。浏览器分了片时，按“步骤文件 + 步骤名”合并：每片都跑的 `always`
步骤只算一次，任何一片失败就算失败。

`full` 跑到的用例集合与以前的整套相同，核对办法：单元、集成用的文件就是 `npm run test:unit`、`test:integration` 的通配，
带同样的 `--import`（`regress.test.ts` 核对两边一致），条数与 `npm test` 打印的相同；浏览器不分片时就是不带
`STEPS`/`STEP_FILES` 的 `node tests/e2e/run.mjs`，分片时用 `compare` 比一次分片与不分片的结果文件，应输出“the same tests ran”。

## 怎样加测试才会被选到

- 单元、集成：放在 `tests/unit/*.test.ts`、`tests/integration/*.test.ts`，导入要测的模块（静态导入，或字面量的 `import()`）。
  不经导入读到的文件，把路径写成字面量（`path.join(root, 'x/y.ts')`、`new URL('./x', import.meta.url)`、
  `join(import.meta.dirname, '../../x')`）；读整个目录或 `.md` 的，在 `RULES` 里加一条并写明理由。
- 浏览器：新步骤写成 `tests/e2e/steps/NN-名字.mjs`。Node 一侧用到的模块照上面导入或写出路径（起网关就是
  `path.join(root, 'gateway/server.ts')`）；页面一侧用了边缘包就在源码里照常写（`fallback: 'lite'`、`frame`、`agent.js`），
  `USES` 的模式认得出。新的包要在 `CORE_BUNDLES` 或 `USES` 里登记，`regress.test.ts` 会提醒。
- 新目录、新种类的文件：`regress.test.ts` 的一致性测试要求树里每个文件都落在导入、名字、规则或文档之一，否则失败并列出来。

## 并行与分片

- 集成测试之间没有共用宿主上的固定端口（宿主一侧都 `listen(0)`，box 里的端口在各自的内核里）；`pack-dist.test.ts`
  在树的副本里构建，不动 `dist/`、`demo/`；浏览器步骤写到 `demo/` 的镜像文件名带本次运行的随机后缀。
- 有上一轮同一道的结果文件时，单元与集成按它的用时从长到短开跑（没有记录的新文件当最长），浏览器的分片按它分
  （最长的先放进最空的一片）；没有就按名字的顺序、按个数均分。`run.mjs` 自己的步骤总在第 1 片。

本机实测（4 核 15 GB，Node 22.23，Chromium 153，带 `demo/apps`；工作站的并发数与片数按那里的实测定）：

| 部分 | 以前 | `npm run regress` |
| --- | --: | --: |
| 单元 519 条 | 50 s（`npm run test:unit`） | 52 s |
| 集成 899 条（897 过、2 跳过、2 组整组跳过） | 1249 s（`--test-concurrency=1`） | 2 路 768 / 743 s，3 路 665 / 647 s，4 路 629 / 620 s；3 路按上一轮用时排 609 s |
| Chromium 带 `demo/apps`，285 步 | 560 s（不挑步骤） | 1 片 560 s；2 片 349 s（合并后 285 步，与 1 片的用例相同） |
| Chromium 不带 `demo/apps`，114 步 | — | 187 s（含复制树、构建） |
| `affected`：只改 `src/lite/worker.web.ts` | — | 类型检查 2 s，单元 1 个文件 4 s，集成 1 个文件 5 s，Chromium 3 个步骤文件 21 步 33 s |

集成是吃满 CPU 的：3 路时各文件用时之和是串行的 1.4 倍，4 路时 1.8 倍，所以 4 核上 3 路之后几乎不再快。
最长的一个文件（`nodejs-frontend.test.ts`，负载下 260 s 上下）定了下限，按用时从长到短开跑就是为此。浏览器分 2 片时
两片各 177、111 步（合计多出的 3 步是每片都跑的 `always` 步骤）。

对最近十来批合入的回放（`replay`）：多数批次改到内核或镜像，`affected` 也几乎是集成与浏览器的全套（集成文件都经
`helpers.ts` 导入整个内核）；只改文档的批次什么都不跑，只动步骤文件的只跑那一个文件加 `always` 步骤。所以平时的快主要靠
各道并行、浏览器分片和 WebKit 与不带程序包的一遍挪到发版前。

## 在有 Docker 的机器上把各道放进容器同时跑

镜像：`tests/e2e/Dockerfile`（`h5box-playwright:1.63-all`，三种浏览器；Node 一侧用 `h5box-node:22` 或同一个镜像）。

1. 准备树：`git archive <提交> | tar -x -C <树>`；依赖按 `package-lock.json` 的摘要缓存（摘要相同就复用上次 `npm ci`
   出来的 `node_modules`，放在卷里挂进各容器）；`node_modules/.cache` 里的夹具（`node tools/nodejs/fetch-fixtures.mjs`）、
   Node 源码包与 npm 缓存要先备齐，缺了的测试整组跳过（汇总里会列出原因）；程序包解进 `<树>/demo/apps`。另备一棵不带
   `demo/apps` 的树给 `e2e-noapps:chromium`（同一提交再解一份），或者让这一道自己复制。
2. 计划与构建各一次：`npm run regress -- full --plan --json > plan.json`（`affected` 时没有 `.git` 用 `--changed`），
   `npm run build`（不带程序包的那棵树也建一次）。
3. 每道一个容器，用 `docker run --cpuset-cpus` 分核（单元的并发数按它算），结果写进同一个目录（文件名按道，不重）：
   `npm run regress -- --plan-file plan.json --lane <道> --no-build --out /results [--jobs n | --shards n]`。
   各容器共用一棵树时，浏览器步骤与 `pack-dist` 不会互相写坏文件（见上）；树放在容器里各自一份也可以。
4. 把 `plan.json` 也放进 `/results`，全部结束后 `npm run regress -- summary /results`：哪道没写出结果也算失败，退出码即结论。
