# 回归手册

回归是一条命令：`npm run regress`（`scripts/regress.ts`，选择在 `scripts/regress-plan.ts`）。它先由改动算出计划
（跑哪些道、每道里哪些测试文件或步骤文件、各因为哪个改动或哪条规则），打印出来，再按道跑，每道写一个结果文件，
最后汇成一张表、给出结论和退出码。

## 两档

| 档 | 什么时候 | 跑什么 |
| --- | --- | --- |
| `affected`（默认） | 每批合入 `main` 之前 | 类型检查；改动够得着的单元、集成测试文件；改动够得着的浏览器步骤文件，在 Chromium 与 Firefox 各一遍；改了的步骤文件本身另在不带程序包的一道跑一遍 |
| `full` | 发版之前；换了 `demo/apps`、浏览器镜像之后 | 全部：类型检查、单元、集成、Chromium、Firefox、WebKit（只作记录）、Chromium 不带 `demo/apps` |

- 基准是 `origin/main`（main 只在门槛通过后才推进）：`affected` 比的是工作树（含未提交、未跟踪的文件）与它的合并基点。
- WebKit 只作记录：它的失败列在汇总里，不算整体失败（`docs/status.md`“回归与各浏览器”）。
- 选择器只看得见仓库：`demo/apps`（程序包、`node.jsexe`）、`node_modules` 的缓存与夹具、浏览器镜像换了，它不知道，跑 `full`。

## 命令

```sh
npm run regress -- --plan                    # 只打印计划（相对 origin/main）
npm run --silent regress -- --plan --json > plan.json   # 给外层脚本用的计划（不加 --silent，npm 的横幅会混进 JSON）
npm run regress                              # affected：按计划依次跑完各道，打印汇总
npm run regress -- full --jobs 4 --shards 2  # 整套：集成 4 个文件同时跑，每个浏览器分两个页面
npm run regress -- full --lane e2e:webkit --shards 12 --pages 3   # 分 12 片、同时只开 3 个页面
npm run regress -- --since HEAD~3            # 换一个基准
npm run regress -- --changed changed.txt     # 没有 .git 的树：改动的路径一行一个
npm run regress -- full --lane unit,integration          # 只跑计划里的这几道
npm run regress -- --plan-file plan.json --lane e2e:firefox --out /results   # 照一份计划跑一道
npm run regress -- summary /results          # 把若干结果文件汇成表；有道失败或缺结果时退出码 1
npm run regress -- compare a.json b.json     # 两个结果文件里跑过的用例是否相同
npm run regress -- replay 0ce0fa1..a9be03d   # 对一段历史提交算 affected 的计划，按上一轮用时估时间
npm run regress:docker -- full               # 有 Docker 的机器：备好树，各道各占一组核同时跑（最后一节）
```

- 道：`typecheck`、`unit`、`integration`、`e2e:chromium`、`e2e:firefox`、`e2e:webkit`、`e2e-noapps:chromium`。
- `--jobs <n>`：集成同时跑的测试文件数，默认与单元一样是核数减一（`node --test` 的默认；容器里核数按
  `--cpuset-cpus` 算，`--cpus` 限额它看不见，那时显式给 `--jobs`）。
- `--shards <n>`：浏览器一道把步骤文件分给 n 个页面同时跑。`--pages <m>`：其中最多 m 片同时跑（默认与片数相同），每片
  都是一个新浏览器：WebKit 一页能持有的共享内存按上限计额度（`docs/architecture.md` 缺口 3），要分很多片、同时只跑几片。
  `--parallel`：各道同时跑（默认一道接一道）。
- `--out <dir>`：结果文件的目录，默认 `.regress/`（不入库）；上一轮的结果默认也从这里读，用来排集成文件的先后与分片；
  `--times <dir>` 改从别处读（每轮一个新结果目录时）。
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
| release | `tools/release/` | 不跑（发版时在构建机上手动跑，出程序包的附件） |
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
| /root's volume: … survive a reload; the rest starts afresh | 否 | 是演示页 `/root` 的卷本身的用例，不核对别的步骤留下了什么；随 `run.mjs` 自己的步骤（第 1 片）跑 |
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

发版前 `full` 的汇总里“skipped”只该有集成的两条：`bigfile.test.ts` 的 GiB 级文件（要设 `H5BOX_BIGFILE_GIB`）、
`fetchnet.test.ts` 的 pip（要 `demo/apps` 的 python3 和手备的 wheel 夹具 `node_modules/.cache/h5box-fixtures/pip-http`，
`fetch-fixtures.mjs` 不取它）；整组跳过为 0；`e2e-noapps:chromium` 另有一条说明（没有 `demo/apps`）。多出来的跳过或整组跳过
说明夹具、程序包或 `node.jsexe` 没备齐。步骤文件缺夹具时登记带原因的跳过（`65-vite-react`、`66-tailwind` 用 `ctx.skip(步骤名, 原因)`，
汇总的“skipped”里列出原因，同集成的“needs the … fixture”）；只缺程序包时这两个文件不登记步骤（不带程序包的那一道本来就没有它们）。
条数：带程序包时 Chromium 341、Firefox 339、WebKit 337（不登记调试器 2 步、AV1 2 步），不带时 Chromium 156；
单元 668，集成 1111（1109 过、2 跳过）。（下面各表是当时的数。）

`full` 跑到的用例集合与以前的整套相同，核对办法：单元、集成用的文件就是 `npm run test:unit`、`test:integration` 的通配，
带同样的 `--import`（`regress.test.ts` 核对两边一致），条数与 `npm test` 打印的相同；浏览器不分片时就是不带
`STEPS`/`STEP_FILES` 的 `node tests/e2e/run.mjs`，分片时用 `compare` 比一次分片与不分片的结果文件，应输出“the same tests ran”。

## 怎样加测试才会被选到

- 单元、集成：放在 `tests/unit/*.test.ts`、`tests/integration/*.test.ts`，导入要测的模块（静态导入，或字面量的 `import()`）。
  不经导入读到的文件，把路径写成字面量（`path.join(root, 'x/y.ts')`、`new URL('./x', import.meta.url)`、
  `join(import.meta.dirname, '../../x')`）；读整个目录或 `.md` 的，在 `RULES` 里加一条并写明理由。
- 浏览器：新步骤写成 `tests/e2e/steps/NN-名字.mjs`。Node 一侧用到的模块照上面导入或写出路径（起网关就是
  `path.join(root, 'gateway/server.ts')`）；页面一侧用了边缘包就在源码里照常写（`fallback: 'lite'`、`frame`、`agent.js`），
  `USES` 的模式认得出。新的包要在 `CORE_BUNDLES` 或 `USES` 里登记，`regress.test.ts` 会提醒。缺了夹具之类的前提跑不了的步骤，
  用 `ctx.skip(步骤名, 原因)` 登记（结果文件的 `reason`，汇总里列出），不要不声不响地 `return`。
- 新目录、新种类的文件：`regress.test.ts` 的一致性测试要求树里每个文件都落在导入、名字、规则或文档之一，否则失败并列出来。

## 并行与分片

- 集成测试之间没有共用宿主上的固定端口（宿主一侧都 `listen(0)`，box 里的端口在各自的内核里）；`pack-dist.test.ts`
  在树的副本里构建，不动 `dist/`、`demo/`；浏览器步骤写到 `demo/` 的临时文件名带本次运行的随机后缀、都叫 `e2e-…`
  （`.gitignore` 盖住：同时在列树里文件的单元一道看不见它们）。
- 有上一轮同一道的结果文件时，单元与集成按它的用时从长到短开跑（没有记录的新文件当最长），浏览器的分片按它分
  （最长的先放进最空的一片）；没有就按名字的顺序、按个数均分。`run.mjs` 自己的步骤总在第 1 片。

本机实测（4 核 15 GB，Node 22.23，Chromium 153，带 `demo/apps`；工作站的并发数与片数按那里的实测定）：

| 部分 | 以前 | `npm run regress` |
| --- | --: | --: |
| 单元 535 条 | 50 s（`npm run test:unit`，519 条时） | 51 s |
| 集成 899 条（897 过、2 跳过、2 组整组跳过） | 1249 s（`--test-concurrency=1`） | 2 路 768 / 743 s，3 路 665 / 647 s，4 路 629 / 620 s；3 路按上一轮用时排 609 s |
| Chromium 带 `demo/apps`，285 步（工作站 286：本机的缓存里没有 `vite-tailwind` 夹具，`66-tailwind` 的一步登记为跳过、写明原因） | 560 s（不挑步骤） | 1 片 560 / 604 s；2 片 349 s（合并后 285 步，与 1 片的用例相同） |
| Chromium 不带 `demo/apps`，114 步 | — | 187 s（含复制树、构建） |
| `affected`：只改 `src/lite/worker.web.ts` | — | 类型检查 2 s，单元 1 个文件 4 s，集成 1 个文件 5 s，Chromium 3 个步骤文件 21 步 33 s |

集成是吃满 CPU 的：3 路时各文件用时之和是串行的 1.4 倍，4 路时 1.8 倍，所以 4 核上 3 路之后几乎不再快。
最长的一个文件（`nodejs-frontend.test.ts`，负载下 260 s 上下）定了下限，按用时从长到短开跑就是为此。浏览器分 2 片时
两片各 177、111 步（合计多出的 3 步是每片都跑的 `always` 步骤）。

工作站实测（WSL 里的 Docker，Ryzen 9 7900：给回归的 16 个“核”是 8 个物理核的 16 个线程，62 GiB；Node 22.23.5，
Chromium 153、Firefox 155、WebKit 26.6；带程序包；`npm run regress:docker`，以前的整套是一道接一道、一个容器一个容器跑）。
门槛的几道同时跑，集成 6 个线程、Chromium 4、Firefox 4、类型检查与单元 2，各档 2 遍（秒）：

| 集成 `--jobs` | 浏览器 `--shards` | 集成 | Chromium | Firefox | 单元 | 整轮（含准备） | 失败 |
| --: | --: | --: | --: | --: | --: | --: | --- |
| 4 | 1 | 282 / 284 | 417 / 416 | 651 / 639 | 85 / 86 | 662 / 650 | 0 / 0 |
| 6 | 2 | 295 / 298 | 291 / 289 | 445 / 432 | 90 / 89 | 456 / 443 | 0 / 0 |
| 8 | 3 | 312 / 319 | 260 / 261 | 435 / 460 | 92 / 94 | 446 / 471 | 3 / 1 |

- 集成在 6 个线程上 4 路最快，再多反而慢（文件之间抢 CPU），8 路时负载下的失败露出来（下面“失败”）。浏览器 2 片比 1 片快
  三成到四成，3 片不再快（Firefox 435 / 460 s 对 445 / 432 s）。Firefox 最慢，定了门槛的整轮用时。分片的结果与 1 片的用
  `compare` 比过（Chromium、Firefox 的 2 片、3 片与下面的默认，WebKit 的 12 片对每文件一页）：都是 “the same tests ran”。
- 单独跑与同时跑（同样的线程与参数）：集成 6 路 239 s 对 295 / 298 s，Chromium 2 片 241 s 对 291 / 289 s，
  Firefox 2 片 364 s 对 445 / 432 s：同时跑各慢两成左右（8 个物理核都在忙）。
- WebKit 一页的共享内存按上限计额度：12 片（每片约 4 个步骤文件）时 `12-worker-reuse` 的 600 个进程之后同一页里再起进程都是
  `ENOMEM`，另有 6 步跟着失败；每个步骤文件一个页面（`--shards 99`，47 片）、同时 2 页、4 个线程：435 / 443 s，282 步过 281，
  没过的只是照例的 600 个进程那一步。
- full（16 个线程，各组奇数个线程，与邻组共用物理核）：集成 5 线程 4 路、Chromium 3 线程 2 片、Firefox 3 线程 2 片、WebKit 4、
  其余 1：581 s；集成 4 线程 3 路、Firefox 4 线程：554 s（集成 476 s、Firefox 543 s）。于是按整核分（`LAYOUT`、`pairUp`）。

定下来的配置（`regress:docker` 的默认，`--cpus 0-15`）：门槛是类型检查、单元、集成 6 线程 4 路，Chromium 4 线程 2 片，Firefox
6 线程 3 片；full 是类型检查、单元、集成 4 线程 3 路，Chromium 2 片接不带程序包的 Chromium 共 4 线程，Firefox 4 线程 2 片，
WebKit 4 线程每个步骤文件一页、同时 2 页。连跑（秒；条数是通过 / 失败，集成另有 2 条跳过；WebKit 只作记录）：

| 轮 | 类型检查 | 单元 | 集成 | Chromium | Firefox | WebKit | 不带程序包 | 整轮 | 失败（归类见下） |
| --- | --: | --: | --: | --: | --: | --: | --: | --: | --- |
| 门槛 1 | 2 | 31：535/0 | 339：899/1 | 319：286/0 | 389：284/0 | — | — | 400 | ffmpeg 的 http:// 用例（已修） |
| 门槛 2 | 2 | 31：535/0 | 353：899/1 | 297：286/0 | 352：284/0 | — | — | 397 | worker 的 Atomics 与 BroadcastChannel（没查清） |
| full 1 | 2 | 31：535/0 | 472：900/0 | 317：286/0 | 521：284/0 | 419：279/3 | 171：114/0 | 533 | WebKit：600 个进程、40-http、控制台 |
| 门槛 3 | 2 | 31：535/0 | 354：900/0 | 317：286/0 | 366：284/0 | — | — | 399 | — |
| 门槛 4 | 2 | 31：535/0 | 351：900/0 | 306：285/1 | 352：284/0 | — | — | 396 | make 的 -j2 输出顺序（已修） |
| full 2 | 2 | 32：535/0 | 476：900/0 | 320：286/0 | 519：284/0 | 436：281/1 | 170：114/0 | 532 | WebKit：600 个进程 |
| 门槛 5 | 2 | 31：535/0 | 334：900/0 | 308：286/0 | 382：284/0 | — | — | 394 | — |
| 门槛 6 | 2 | 31：535/0 | 332：898/2 | 296：286/0 | 347：284/0 | — | — | 378 | agent 中止后多一个换行；/dev/webcodecs 协议的 EBUSY |
| 门槛 7 | 2 | 31：535/0 | 333：899/1 | 298：286/0 | 331：284/0 | — | — | 377 | localdir 重读索引（没查清） |
| full 3 | 2 | 31：535/0 | 460：900/0 | 296：286/0 | 527：284/0 | 418：281/1 | 171：114/0 | 538 | WebKit：600 个进程 |
| 门槛 8 | 2 | 31：535/0 | 319：899/1 | 302：286/0 | 374：284/0 | — | — | 385 | agent 中止后多一个换行 |
| 门槛 9 | 5 | 31：535/0 | 344：900/0 | 306：286/0 | 366：284/0 | — | — | 397 | — |
| full 4 | 2 | 31：535/0 | 543：900/0 | 339：286/0 | 646：284/0 | 481：281/1 | 180：114/0 | 658 | WebKit：600 个进程 |
| 门槛 10 | 2 | 31：535/0 | 401：900/0 | 361：286/0 | 435：284/0 | — | — | 448 | — |

前 7 轮在 http:// 与 make 两处测试修正之前的提交上（ad39d5d），后 7 轮在这一批最后的代码上。full 4 与门槛 10 各道慢了两成，
随后看到工作站上别的程序在用 16 号以后的核（16、19 号各约一半），是不是它没有查清。门槛每轮 6.3–7.5 分钟，full 8.9–11 分钟；
条数每轮都与上面“结果文件与汇总”列的相同。

这一批（下面归类里删去的几条修掉之后）的连跑，配置同上，轮与轮之间插着别的批的回归（`regress.sh` 排队，不影响各轮）：先在
c62c374 上跑 1 轮门槛作对照（428 s，过）；46f15b8（目录挂载、agent 会话、`/dev/webcodecs` 的测试、缺夹具的跳过修好）2 轮，第 1 轮
集成又是 worker 的 BroadcastChannel 那条（据此查清修掉），第 2 轮过；7b0a8d5（只给那条用例加了报错的内容）2 轮都过；1a2b339
（worker 的也修好）门槛连跑 10 轮全过，再 1 轮 full：

| 轮 | 类型检查 | 单元 | 集成 | Chromium | Firefox | WebKit | 不带程序包 | 整轮 | 失败 |
| --- | --: | --: | --: | --: | --: | --: | --: | --: | --- |
| 门槛 1 | 1 | 30：541/0 | 373：903/0 | 321：287/0 | 376：285/0 | — | — | 424 | — |
| 门槛 2 | 1 | 30：541/0 | 352：903/0 | 301：287/0 | 365：285/0 | — | — | 400 | — |
| 门槛 3 | 1 | 30：541/0 | 351：903/0 | 321：287/0 | 349：285/0 | — | — | 399 | — |
| 门槛 4 | 1 | 30：541/0 | 350：903/0 | 326：287/0 | 377：285/0 | — | — | 395 | — |
| 门槛 5 | 1 | 30：541/0 | 330：903/0 | 306：287/0 | 339：285/0 | — | — | 378 | — |
| 门槛 6 | 1 | 30：541/0 | 327：903/0 | 286：287/0 | 323：285/0 | — | — | 377 | — |
| 门槛 7 | 1 | 30：541/0 | 324：903/0 | 290：287/0 | 352：285/0 | — | — | 368 | — |
| 门槛 8 | 1 | 30：541/0 | 317：903/0 | 298：287/0 | 413：285/0 | — | — | 425 | — |
| 门槛 9 | 1 | 30：541/0 | 321：903/0 | 272：287/0 | 366：285/0 | — | — | 378 | — |
| 门槛 10 | 1 | 30：541/0 | 314：903/0 | 296：287/0 | 392：285/0 | — | — | 404 | — |
| full 1 | 1 | 30：541/0 | 441：903/0 | 298：287/0 | 517：285/0 | 405：281/2 | 161：114/0 | 529 | WebKit：600 个进程；76-localdir 新加的一步（已修，见下） |
| full 2（ac6e842） | 1 | 30：541/0 | 447：903/0 | 304：287/0 | 507：285/0 | 416：282/1 | 162：114/0 | 519 | WebKit：600 个进程 |

门槛每轮 6.1–7.1 分钟，full 8.7–8.8 分钟。full 1 里 WebKit 的 `76-localdir` 新加的一步（两个目录在外面改名互换）失败：WebKit 26.6 的
`FileSystemHandle.move()` 只收 `move(目录, 新名)`，那一步用了一个参数的写法；改成两个参数（ac6e842，只动这一步）之后的 full 2 里它在 WebKit、Firefox 都过。
这一批修掉的（原来列在下面的“产品的问题”“没查清”“测试自己的时限”里）：agent 会话中止 ash 里的命令后多一个换行（ash 等下一行时
被 SIGCHLD 打断读就往 stdout 写换行，到在会话收尾之前；改成按标记归属，`docs/agent.md`）、localdir 重读索引（盒里的程序抢在核对之前
打开了盒外换掉的索引，变化被悄悄记下；`docs/local-dir.md`）、worker 的 Atomics 与 BroadcastChannel（内核丢掉已经结束的线程发出的
relay；新线程把别的线程的广播当成起动消息；`docs/architecture.md` 的消息一节）、`/dev/webcodecs` 协议的 EBUSY（测试改成确定的）。

合入时在合并后的树上各跑一轮（配置同上）：

| 树 | 类型检查 | 单元 | 集成 | Chromium | Firefox | WebKit | 不带程序包 | 整轮 | 失败 |
| --- | --: | --: | --: | --: | --: | --: | --: | --: | --- |
| 1eddeba（这一批合入后，门槛） | 1 | 30：542/0 | 324：903/0 | 301：286/1 | 363：285/0 | — | — | 376 | Chromium：Vorbis 多 832 个样本（下面清单里的已知偶发）；单独复跑这一道 79 s：287/0，记一次 |
| 4ccfc46（再加 Portal 的 CSP 一批，full） | 1 | 30：549/0 | 452：903/0 | 284：292/0 | 511：290/0 | 415：287/1 | 191：119/0 | 524 | WebKit：600 个进程 |
| 03d19a6（再加写要授予的挂载与动态装载的工具链，full） | 1 | 30：551/0 | 452：921/0 | 292：295/0 | 500：293/0 | 413：290/1 | 187：119/0 | 517 | WebKit：600 个进程 |
| d8351cf（再加按端口停服务，full） | 2 | 30：553/0 | 452：934/0 | 298：296/0 | 506：294/0 | 408：290/2 | 187：120/0 | 519 | WebKit：600 个进程；fork 炸弹一步的控制台多一条 `kernel bug in fork`（产品的问题，下一行的树修掉） |
| a98dcb9（再加通道要不到按 `ENOMEM`，full） | 1 | 30：553/0 | 461：936/0 | 311：296/0 | 501：294/0 | 417：288/4 | 188：120/0 | 519 | WebKit：600 个进程；`46-userland` 的页面崩在 `file` 一步，后面 2 步跟着败（见下，下一行的树改了次序） |
| e5ff012（再加文件个数上限、unzip 的文件名、Vorbis 的修复、先内存后通道；程序包换成 `apps-w13.tgz`，full） | 1 | 30：556/0 | 467：948/0 | 301：296/0 | 512：294/0 | 426：291/1 | 188：120/0 | 539 | WebKit：600 个进程 |
| d28c506（再加 agent 读图片与预览页截图，full） | 1 | 41：601/0 | 450：955/0 | 309：306/0 | 528：185/3 | 424：301/1 | 199：130/0 | 553 | Firefox：内容进程崩在 600 个进程一步（缺口 9，见下），那一分片余下的没跑；WebKit：600 个进程 |
| c3e3bff（再加图片的核对并成一份，full） | 1 | 30：601/0 | 484：955/0 | 326：306/0 | 516：304/0 | 440：301/1 | 203：130/0 | 555 | WebKit：600 个进程。Firefox 整道过：上一行的崩溃记一次 |
| 29c1a7b（再加截图时记 fetch 的一层改成共用，按改动） | 1 | 3：48/0 | 3：1/0 | 125：157/0 | 249：157/0 | 36：11/0（只加跑截图的步骤文件） | — | 271 | — |
| unzip 的版本行一批（合入前的分支，代码同 7822bb1；程序包换成 `apps-w14.tgz`，full） | 1 | 30：601/0 | 470：956/0 | 324：306/0 | 533：304/0 | 439：299/3 | 201：130/0 | 558 | WebKit：600 个进程；`40-http` 的 16 MiB 上传与控制台的 `kernel bug in read`（已知偶发，见下） |
| 1eb313c（上一行摘到 `main` 之上、版本号改成 0.3.0；v0.3.0 发版用，full） | 1 | 30：601/0 | 471：956/0 | 304：306/0 | 520：304/0 | 434：299/3 | 204：130/0 | 553 | WebKit：同上一行的 3 步 |
| 06694da（v0.3.0 之后：再加网关的额度与动态装载第 2 步，full） | 1 | 32：620/0 | 488：990/0 | 319：316/0 | 577：314/0 | 457：311/1 | 206：140/0 | 607 | WebKit：600 个进程 |
| ff74079（再加动态装载第 3 步；程序包换成 `apps-w15.tgz`，full） | 1 | 30：620/0 | 464：1007/0 | 316：317/0 | 420：191/1 | 427：312/1 | 197：140/0 | 542 | Firefox：内容进程崩在 600 个进程一步（已知偶发，见下），那一分片余下的没跑；单独复跑这一道 164 s：315/0，记一次。WebKit：600 个进程 |
| 588ef76（再把只供测试的两个大程序挪出镜像，full） | 1 | 30：620/0 | 517：1007/0 | 340：317/0 | 594：315/0 | 474：312/1 | 204：140/0 | 620 | WebKit：600 个进程 |
| ef0eb97（再加 `toolImage()` 的导出，按改动） | 1 | 8：198/0 | 37：153/0 | 9：26/0 | 20：26/0 | — | — | 60 | — |
| ca8ab94（再改截图的大小与报错，full） | 1 | 42：626/0 | 498：1006/1 | 342：318/0 | 584：316/0 | 449：313/1 | 211：141/0 | 618 | 集成：`nodejs-vite` 的构建用例败在原生一侧，报错被用例自己的收尾盖住（新问题，归类见下）；WebKit：600 个进程 |
| 096546a（再让那条用例如实报错，full） | 1 | 30：626/0 | 511：1007/0 | 330：318/0 | 562：316/0 | 472：313/1 | 208：141/0 | 590 | WebKit：600 个进程 |
| fc508cd（再修精简 box 的符号链接与 `cp`/`mv` 覆盖挂载里已有的文件，按改动） | 1 | 7：98/0 | 3：1/0 | 20：21/0 | 22：21/0 | — | — | 35 | — |
| ef8ba38（再加动态装载第 4 步其一：wheel 与 `mkrootfs --wheels`；程序包换成 `apps-d4b.tgz`，full） | 1 | 44：639/0 | 589：1026/0 | 356：320/0 | 626：318/0 | 506：315/1 | 210：141/0 | 667 | WebKit：600 个进程 |
| 0a46b4c（再让同一个目录的几处挂载认出同一个文件、互相告知改动，full） | 1 | 33：653/0 | 576：1039/0 | 350：321/0 | 613：319/0 | 690：315/2 | 212：141/0 | 724 | WebKit：600 个进程；`85-limits` 的 fork 炸弹一步超过 300 s（没查清，见下） |
| 0c2a7da（再加动态装载第 4 步其二：pandas 与带 `.pyc` 的 wheel；程序包换成 `apps-d4p-pyc.tgz`，full） | 1 | 32：656/0 | 611：1048/0 | 374：322/0 | 627：320/0 | 518：317/1 | 209：141/0 | 678 | WebKit：600 个进程 |
| 82909c7（再加重编程序包一批：numpy 的截断、fat 的时区数据、Python 的 bz2/lzma/zstd、zip 的版本行；程序包换成 `apps-d5.tgz`，full；合入的树只比它多文档） | 1 | 32：656/0 | 631：1050/0 | 373：322/0 | 612：320/0 | 525：313/5 | 217：141/0 | 703 | WebKit：600 个进程；`77-rust` 的页面崩了（3 步）；`10-clock` 的时钟读数 20 个盒子里 1 个没有递增（后两类没查清，见下） |
| 354a161（再加 WebKit 里宿主时钟不回退：`hostNow()` 的 origin 每 100 ms 读两次取小的；full） | 1 | 32：659/0 | 623：1050/0 | 381：322/0 | 668：320/0 | 525：317/1 | 216：141/0 | 703 | WebKit：600 个进程（`10-clock` 这一轮过了） |
| 24d10be（再加盒里的墙上时钟跟随宿主：内核读时钟时与 `Date.now()` 比，走开 100 ms 以上就跟着设；full；合入的树只比它多文档） | 1 | 33：664/0 | 628：1051/0 | 386：322/0 | 585：320/0 | 524：317/1 | 210：141/0 | 690 | WebKit：600 个进程 |
| 1ff5ea2（再加动态装载第 4 步其三与第 5、6 步：Pillow 与 lxml、C++ 异常、Rust 写的扩展，三批合在一起；程序包换成 `apps-d6.tgz`，full；合入的树只比它多文档与 wheel 配方里一处不进产物的修正） | 1 | 32：668/0 | 683：1090/0 | 366：338/0 | 608：336/0 | 553：333/1 | 222：155/0 | 756 | WebKit：600 个进程。三批各自合入前的几轮见 [dynamic-loading.md](dynamic-loading.md) 各步的“测试” |
| 1491cc7（再加一个进程 255 个库：libc 的登记表 256 格、运行时读格数、重放时表一次长够、内核留 256 份；程序包换成 `apps-d7l.tgz`，full；合入的树只比它多文档） | 1 | 31：668/0 | 696：1093/0 | 389：339/0 | 638：337/0 | 567：334/1 | 223：156/0 | 767 | WebKit：600 个进程 |
| 545f3f4（再加 matplotlib 的 wheel 与它要的四个纯 Python 包、纯 Python 的 wheel 带 `.pyc`、`mkrootfs --wheels` 连依赖一起装、演示镜像预装 numpy 与 pandas、v0.4.0 的附件脚本；程序包换成 `apps-d7.tgz`，full；合入的就是这棵树） | 1 | 32：668/0 | 747：1105/0 | 415：341/0 | 695：339/0 | 577：336/1 | 224：156/0 | 833 | WebKit：600 个进程 |
| 976782b（再加 matplotlib 的字体缓存随镜像带上：`fontCacheEntries`；full） | 1 | 50：668/0 | 861：1108/0 | 398：341/0 | 648：339/0 | 543：335/2 | 212：156/0 | 968 | WebKit：600 个进程；`45-python` 的线程一步（并行没快起来，负载下，没查清，只作记录）。集成慢在排法（见下“回归脚本自己的”） |
| 44fabc4（再把版本号改成 0.4.0；full） | 1 | 35：668/0 | 933：1108/0 | 566：341/0 | 1060：339/0 | 738：336/1 | 266：155/1 | 1131 | 不带程序包的 `event` 一步：产品的问题（timerfd 的绝对时间按宿主时钟算），没有复跑，修在下一行的树；WebKit：600 个进程。这一轮机器负载高 |
| 6aa95a0（再修 timerfd 的绝对时间，加一条集成测试；full；v0.4.0 发版用的一轮，之后只改文档与出附件脚本里的两个值） | 1 | 35：668/0 | 926：1109/0 | 571：341/0 | 1047：339/0 | 732：336/1 | 225：156/0 | 1111 | WebKit：600 个进程。这一轮机器负载也高（各道比平时慢约四成） |
| 3ba800a（v0.4.0 之后：持久卷第 1 步（内核里的卷）、回归的浏览器容器把 `/tmp` 放进内存、图形界面的调研文档；按改动，等于门槛的全部；合入的树只比它多文档） | 1 | 11：403/0 | 740：1109/0 | 575：341/0 | 573：339/0 | — | — | 811 | 无。加内存盘之前的两轮见下面“Firefox 里本地目录的 1000 个文件” |
| 103dab9（持久卷第 2 步：`box.mount` 的 `volume`、IndexedDB 的存放处、关停与页面离开时的落盘；按改动，等于门槛的全部；合入的树只比它多文档） | 1 | 13：378/0 | 589：1112/0 | 595：350/0 | 562：348/0 | 16：12/0（只跑 `77-volumes`） | — | 786 | 集成 1 条（c730456 一轮 752 s：1111/1）：`bash.test.ts` 的 `time sleep 0.2` 得 real=1.950，见下面“bash 的 `time` 与宿主对时”；修了测试的判定（103dab9）后类型检查与集成重跑（单独跑，11 路），其余各道是 c730456 那一轮的 |
| 51d21e5（图形界面一期第 1 步：`memfd_create`、宿主一侧的 UNIX 套接字、无头显示 `box.display`；合在持久卷第 2 步之上，按改动，等于门槛的全部；合入的树只比它多文档） | 1 | 15：557/0 | 801：1122/0 | 628：352/0 | 583：350/0 | 16：14/0（只跑 `89-display`、`77-volumes`） | — | 836 | 无。合并之前那一批自己的一轮（e749015）败两处，见下面“JS 可执行文件的等待用例”与清单里 `75-bigfile` 一条 |
| bcd5d47（持久卷第 3 步：分级合并、`fsBytes` 只计卷在内存里的部分并在紧时放掉、改过的文件按 64 KiB 的块写；按改动，等于门槛的全部；合入的树只比它多文档） | 1 | 11：227/0 | 714：1122/0 | 554：352/0 | 520：350/0 | 16：12/0（只跑 `77-volumes`） | — | 748 | 无 |
| 5763e53（图形界面一期第 2 步：键盘的 XKB 键表与修饰键、libwayland-client 与 SDL3 的测试客户；合在持久卷第 3 步之上，按改动；程序包换成 `apps-g2.tgz`（`apps-d7.tgz` 加两个显示的测试客户，没有它们时那 3 条集成用例带原因跳过），回归的默认程序包也换成它；合入的树只比它多文档） | 1 | 11：173/0 | 514：1126/0 | 130：26/0 | 133：26/0 | 4：5/0（只跑 `89-display`，SDL3 的示例也过） | — | 544 | 无。合并之前那一批自己的一轮（c715345）也全过 |
| 6896b08（图形界面一期第 3 步之一：页面上的屏幕，`box.display.attach()`、显示 Worker、真实键鼠、整数倍的像素比、frame 模式；按改动，等于门槛的全部；整轮跑在 c7c6efb 上，合入的树比它多 `59-node-debugger` 一处测试的改正与文档） | 1 | 13：319/0 | 716：1125/1；复跑 555：1126/0 | 535：中途退出；改正后重跑 224：356/0 | 562：353/0 | 11：18/0（只跑 `89-display`、`90-display-page`、`56-lite`、`59-node-debugger`） | — | 749 | 集成：盒里 `vite build` 时 Rolldown 的 wasm 绑定 panic（下面清单里的已知偶发，这次在 `nodejs-frontend.test.ts`），单独复跑这一道通过，记一次。Chromium：这一批给 `59-node-debugger` 加的辅助函数定义在 `protocol()` 里面、外面一处调用得 `ReferenceError`，整片在这一步退出（测试自己写错，不是偶发）；改正后（6896b08）本机先跑这个步骤文件，再整道重跑 |
| 14a819c（画面拷进进程内存的途中改用内存的持有计数 `Mm.hold()`，不再存取 `reusable`；按改动，等于门槛的全部；合入的树只比它多文档） | 1 | 11：176/0 | 725：1127/0 | 588：356/0 | 548：353/0 | — | — | 756 | 无 |
| 48676af（持久卷第 4 步：目录挂载的 `local` 子目录落在卷里（`localVolume`）、规则的 `!` 排除、被遮住的目录让上级目录的删除与移动如实失败、卸载时退还 `local` 占的额度；按改动，等于门槛的全部；第一轮跑在 a83d163 上，合入的树比它多两处测试的改正与文档） | 1 | 14：425/0 | 715：1128/0 | 第一轮 801：356/1；改正后整轮 587：357/0 | 第一轮 575：353/1；改正后整轮 576：354/0 | 49：29/0（只跑 `76-localdir`、`77-volumes`，在 a83d163 上） | — | 747（第一轮 817） | 第一轮两处，都不在偶发清单上，按新问题查：`59-node-debugger` 的调用挂在已经消失的目标上（修在测试上）；Firefox 里 frame 模式的页面重新载入不前进（那一步改成关掉再开，登记为没查清）；见下文 |
| 052eb08（持久卷第 5 步：去掉旧的逐文件持久化（`boot()` 的 `storageKey`、`persist`，`box.enablePersistence()`，`src/kernel/persist.ts`），演示页的 `/root` 改挂一个卷；按改动，删掉的文件让各道都跑全；合入的树只比它多文档） | 1 | 35：722/0 | 689：1123/0 | 551：357/0 | 526：354/0 | 66：50/1（只跑 `55-frame`、`56-lite`、`76-localdir`、`77-volumes`；败的一步是 WebKit 的不持久的会话里 IndexedDB 存不了 Blob，见下一行） | — | 744 | 无 |
| 9f62b4d（WebKit 的不持久（无痕）会话里卷也能提交：`indexedDbVolumeStore` 存不了 Blob 时改存字节；`77-volumes` 加一步；按改动，等于门槛的全部；合入的树只比它多文档） | 1 | 4：48/0 | 4：1/0 | 418：358/0 | 314：290/1；单独复跑 225：355/0 | 67：52/0（只跑 `55-frame`、`56-lite`、`76-localdir`、`77-volumes`） | — | 433；复跑 241 | Firefox：内容进程崩在 600 个进程一步（已知偶发，见下），那一分片余下的没跑；单独复跑这一道通过 |
| 9f243dd（图形界面一期第 3 步之二：窗口管理进合成器、页面上的默认外壳、文本剪贴板；审查补了“屏幕没有键盘焦点时不写系统剪贴板”；程序包换成 `apps-g4.tgz`；按改动，等于门槛的全部；合入的树只比它多文档） | 1 | 16：297/0 | 800：1127/0 | 554：365/0 | 513：361/0 | 18：16/0（只跑 `89-display`、`90-display-page`、`91-display-shell`） | — | 836 | 无。合并之前那一批自己的两轮里另有两处，见下面的 `59-node-debugger` 与“没查清（Chromium）：`77-volumes`” |
| 52e5faf（图形界面一期第 2 步之余：foot 终端，子表面、输入区域与光标；审查补了“客户画的光标边长超过 256 的不交给页面”；程序包换成 `apps-g5.tgz`；按改动；合入的树只比它多文档） | 1 | 12：301/0 | 730：1134/0 | 594：379/0 | 602：369/0 | 34：30/0（只跑 `89-display` 到 `92-display-foot`） | — | 762 | 无。合并之前那一批自己的三轮里另有两处，见下面 Firefox 内容进程崩溃一条与“在查（Firefox）：`55-node-workers`” |
| 0a7f862（图形界面一期收尾：弹出窗口、分数缩放、LVGL 演示；程序包换成 `apps-g6.tgz`；按改动） | 1 | 13：316/0 | 878：1140/0 | 650：389/0 | 603：373/1 | 51：40/0（只跑 `89-display` 到 `94-display-lvgl`） | — | 909 | Firefox 败 1 条：`91-display-shell` 点最大化按钮时读到的是窗口框的旧位置（测试自己的竞态：外壳的 layout 与 `windows()` 的应答走两条通道，先后没有保证），改在测试上。合并之前那一批自己的几轮里另有两处，见下面 `55-node-workers` 与 `93-display-popup` |
| 7f53429（再改 `91-display-shell`：先等窗口框落到新位置再点按钮；只重跑两道浏览器，别的道沿用上一行；合入的树只比它多文档） | 1 | — | — | 410：389/0 | 390：374/0 | — | — | 425 | 无 |
| dc23b6e（worker_threads：收件线程阻塞时消息进环后面的溢出区；`55-node-workers` 与集成用例改成循环到标志置位再取；按改动；合入的树只比它多文档） | 1 | 4：62/0 | 749：1137/0 | 633：389/0 | 599：374/0 | 68：32/0（只跑 `55-node-workers`、`55-frame`、`85-limits`、`42-portal-capture`） | — | 773 | 无。合并之前那一批自己的一轮里集成败 1 条，见下面“没查清（集成）：`display.test.ts` 的 SDL3” |
| 93d0c51（图形界面二期第 1 步：GPU Worker、命令环、EGL 与 GLES；审查补了“一个 box 同时最多 8 个 GPU Worker”；程序包换成 `apps-g7.tgz`；按改动；合入的树多一条 rootfs 的测试（本机过）与文档） | 1 | 13：483/0 | 713：1144/0 | 612：395/0 | 586：380/0 | 45：41/0（只跑 `89-display` 到 `95-display-gl`；`95` 在 WebKit 上只跑“EGL 起不来、SDL3 退回软件”，其余以“Worker 里没有 WebGL 2”跳过） | — | 746 | 无 |
| 4573294（图形界面二期第 2 步：ES 3.0 补齐、执行端提速、glGet 就地答、raylib 与 Dear ImGui 的示例、修 Firefox 里 GL 窗口几秒后变空；程序包换成 `apps-g8.tgz`；full；合入的树只多文档） | 1 | 40：805/0 | 966：1144/0 | 652：403/0 | 913：388/0 | 844：385/1（已知的 `12-worker-reuse` 600 个进程 ENOMEM；GL 的步骤以“Worker 里没有 WebGL 2”跳过） | 227：163/3（`77-volumes` 三步，见下面“不带程序包的一道”） | 1098 | 不带程序包的 3 条，早就有的 |

Firefox 里本地目录的 1000 个文件（`76-localdir`，11-22，修在回归的容器上）：持久卷第 1 步的门槛（7cd4087，按改动）里这一步超过
300 s 的时限，下一步因为它留下的循环还在写而多出一个目录；合入之前的树（07cdd6a）用同一份计划、同样的分核再跑，败在同一处，
所以与那一批无关。这一步在 Firefox 里历来随负载在 17–168 s 之间，这两轮是头一回超时。只跑这一个步骤文件（两种浏览器各一页，
机器空闲）：浏览器的数据目录在容器的磁盘上时 Firefox 65 s（11-19 同样单独跑是 17–18 s），放进内存盘（`--tmpfs /tmp`）5.5 s；
300 个文件的 git 40 s → 5.8 s，`npm ci` 写在目录上 69 s → 13 s，整个文件 216 s → 52 s；Chromium 4.6 s → 3.9 s。同一时候在这块
磁盘上写一个小文件再 `fsync`：空闲时中位 1.1 ms，回归跑着时 10 ms（p90 28 ms）。Firefox 每存一个文件都刷盘，这些步骤量到的是
宿主机的磁盘。浏览器的容器改成 `/tmp` 在内存里之后（3ba800a），同样三道同时跑：这一步 8.8 s，Firefox 整道 792–896 s → 573 s。
上表里此前各轮 Firefox 一道的用时含这部分等磁盘的时间，不能与之后的直接比。

bash 的 `time` 与宿主对时（`tests/integration/bash.test.ts`，11-22，修在测试上）：持久卷第 2 步的门槛（c730456）里 `time sleep 0.2`
报 real=1.950，判定要它在 0.2–1 秒之间。那个测试文件整个用了 3.2 s（平时 3.0–3.7 s），sleep 并没有多睡。在工作站上每 10 ms 比一次
墙上时钟与单调时钟：墙上时钟约每 34 秒被单步拨前 1.7–2.0 秒（WSL 的对时；3.5 分钟 7 次，共 12.8 秒）。盒里的墙上时钟跟随宿主
（走开 100 ms 以上就跟着设，至多每秒比一次），bash 的 `time` 量的是墙上时钟：跟随的那一下落在这 0.2 秒里，real 就多出这一截，
与真实 Linux 上对时碰上 `time` 一样。判定改成前后各读一次盒里的墙上时钟减单调时钟，real 的上下限按这段里时钟被设的量放开
（没被设时同原来）。在测试进程里把 `Date.now` 拨前 1750 ms 模拟：旧判定败（real=1.975），新判定过。这台机器上断言盒里
墙上时钟的间隔、窗口 w 秒的测试，每次有约 w/34 的机会碰上；要量间隔用单调时钟，或者照这一条把时钟被设的量算进去。

JS 可执行文件的等待用例（`tests/integration/jsexe.test.ts`，11-22，修在测试上）：图形界面一期第 1 步合并之前的一轮（e749015）里
“wait for events…”报 `after <100 ms`，那一批没碰这里。探针在 `setTimeout(100)` 之后要求 `performance.now()` 已走满 100 ms；
Node 的定时器按取整到毫秒、可能已经过时的循环时刻排，会早到：本机起 400 个 100 ms 的定时器（之间夹着不到 1 ms 的忙等），
78 个早到，最短 99.1 ms。判定改成“定时器到时等待还没结束、同步调用之后才结束”，不再比用时。在 Node 里别拿定时器的时长
去和 `performance.now()` 的差比大小。

浏览器步骤里两处靠时机的（`59-node-debugger`、`56-lite`，11-22，修在测试上）：图形界面一期第 3 步之一合并之前的两轮里各见一次，
都不在清单里。`59-node-debugger`（Chromium）整片退出而没有失败的步骤：进程的 Worker 刚被自动附着就结束了（短命的进程），没人等的
处理函数里对它的调用以 `No session with given id`（-32602）拒绝，成了未处理的拒绝。改成这一种拒绝不算错，别的照旧让这一轮失败。
`56-lite`（Firefox）：空转的 `while true` 本该由 shell 的命令上限结束，工具自己的 30 s 时限在负载下先到（平时约 13 s）；两处时限
放到 120 s，判定仍是“被命令上限结束”。
持久卷第 4 步的门槛（a83d163）里 `59-node-debugger` 又败一次，这回是第一步耗满 300 s：进程的 Worker 在一次调用发出之后、应答之前结束时，
协议不给应答，测试里那次调用永不结束（本机这一步里就见到 2 个目标中途消失，只是没有调用正好挂在上面）。改成收到
`Target.detachedFromTarget` 就让那个目标挂着的调用以“目标没了”结束；设断点与跑 node 各有时限，超时时说出附着的 Worker 数、
停了几次、盒里各进程停在哪个系统调用。改之前的树（765286b）上，独占机器单跑 Chromium 一道（8 分片）时这一步每轮都超时，最小的
复现是 `55-kernel-gaps` 与 `59-node-debugger` 两个文件同一页（6 过 1 败）；带这处修改的树（9f243dd）上同样两个文件同一页 7 步全过
（6.7 s）。

Chromium 里 Vorbis 多 832 个样本（原列在下面“产品的问题”里，已修）：步骤 73 的那几条命令（2 秒 48 kHz 的正弦，libvorbis 编成
Ogg，`vorbis_webcodecs` 解码，比样本数）单独连跑，另加一种确定的时序：输入从一个最后一个包之后再过 1 秒才结束的管道读。
工作站给浏览器容器 2 个线程（`regress.sh … --lane e2e:chromium --slot e2e:chromium=2`，一个只有这一步的计划文件），各 100 遍：
修之前直接读的 10 遍多 832 个样本、管道的 100 遍全多；本机（4 核）各 30 遍：15 遍、30 遍。根因同原来的推测：Chromium 的 Vorbis
解码器给最后一个输出的时间戳早于最后一个包，末尾的填充只能由最后一个输出认领，而 `attach_last_skips` 只在排空（FLUSH 之后）
时判定；浏览器在输入到头之前就交出最后一个输出时，它被当作普通的一帧取走。修法（`ffmpeg-webcodecs.patch`，`end_known`）见
`docs/architecture.md` 的“音频”。修之后同样的配置各 100 遍、本机各 30 遍，都是 0 遍。步骤 73 的 Vorbis 另从这样的管道解一遍，
集成测试 `ffmpeg-webcodecs.test.ts` 用假解码器的 `silence`、`late` 造同样的时序（修之前每次多 832 个样本）。重编的 ffmpeg 与
unzip 换进程序包（`w10/apps-w13.tgz`，别的同 `apps-w11.tgz`）后跑的 full（配置同上，525 s）：类型检查 1，单元 552/0，集成
915/0（2 条跳过），Chromium 292/0，Firefox 290/0，WebKit 287/1（600 个进程），不带程序包 119/0。

失败的归类：

- 测试自己的竞争，已修：ffmpeg 的 SIGINT 用例按固定 2 秒发信号（集成 8 路时 2 遍都失败）、http:// 用例不等 httpd 监听、
  make 用例比 `-j2` 的输出顺序、worker 里在子进程的 `exit` 读输出（集成单独跑 6 路时 1 次）、单元列树时碰上浏览器步骤的临时文件、
  `/dev/webcodecs` 协议检查靠假编解码器每帧 5 ms 让 FLUSH 之后的 send 碰上排空（改成排空要等程序再收一次才结束，`holdflush`）、
  `workers.test.ts` 的 fork 炸弹在 1.5 秒后断言忙着的 Worker 多于 16 个（一批的门槛里见过 15 个；改成之后等到条件成立）、
  Python 的 `http.server` 用例在后台任务自己打开 `server.log` 之前就 `grep` 它（stderr 多一行 No such file，集成整套 1 次；先建好文件）。
- 产品的问题，已修：WebKit 里 fork 炸弹一步的控制台多出 `kernel bug in fork`（1 次，d8351cf 那一轮）。页面的共享内存用尽时
  内核给子进程要系统调用通道（1 MiB）失败，没按 `ENOMEM` 处理，子进程却已登记：父进程得到 `EIO`，等这个子进程等不完。通道改在
  登记之前要，要不到即 `ENOMEM`；带堆上限的线程被拒绝时漏下的 Worker 与描述符一并修掉（`limits.test.ts`、`nodejs-workers.test.ts`）。
- 测试自己的时限，负载过高才露、没改：集成 8 路跑在 6 个线程上时 Next.js 的 `next dev` 在时限内没起来（1 次）。
- 产品的问题，已修：Node 经 TLS（Wisp 网关）上传 16 MiB（`55-nodejs-tls`）偶发“状态 200、正文为空、上传只用平时五分之一的
  时间”，下载是对的（工作站 Chromium、WebKit 各 1 次，本机三批同时跑时约五分之一）。根因在网关：wisp-js
  每写出半个缓冲就补一次额度，值是当时缓冲的空位，不算 box 已发出、还在路上的 DATA，照协议发送的 box 于是超额；网关一时忙
  （测试里它与服务器盒的内核同一线程）之后积压的 DATA 一起到达，排队超过两个缓冲时库以 0x49 关流，box 里是上传中途被重置，
  undici 对没有长度、不保持连接的响应把重置当作正文结束。服务器一侧一切正常（CGI 一直读到连接结束）。网关改为只在客户端
  用完额度、缓冲不过半时补额度（[architecture.md](architecture.md) 的“网关”）；`gateway.test.ts` 用扣住一部分包的慢链路构造
  这个时序（修之前每次 0x49）。本机把整棵进程树钉在一个核上（`taskset -c 0`）连跑这一步：修之前 17 次败 4 次，修之后 32 次
  0 次。这一步对不上时仍打出服务器的回答。
- 没查清（浏览器自己的）：Firefox 的内容进程偶发崩溃（[architecture.md](architecture.md) 的缺口 9，已缓解）：整套里 `12-worker-reuse` 的
  600 个进程一步 `Target crashed`，11-20 的整套里 3 次（动态装载分支的一轮、d28c506 一轮、ff74079 一轮），宿主内核日志都是那一处
  `DOM Worker … segfault at 8`（库内偏移低位 `b30`）。崩了之后同一页后面的步骤文件在步骤之外抛错，那一分片余下的一百多步
  都没跑（汇总里只见“过 185、败 3”），所以这一道必须整道复跑；同一批的下一轮（c3e3bff）Firefox 整道 304 步全过，
  ff74079 单独复跑这一道 315 步全过。11-21 又 1 次：重叠挂载那一批合入前的分支一轮（815fe28，过 224、败 9），单独复跑
  这一道 319 步全过；合入后的树（0a46b4c）那一轮整道过。11-22 又 1 次：9f62b4d 的门槛（过 290、败 1），单独复跑这一道 355 步全过。
  同日再 1 次：foot 那一批合入前的分支一轮（10cb3bc，过 256、败 4，另 3 条是那一批自己的、已修），下一轮（915372e）整道 369 步全过。
- 没查清（Firefox）：`run.mjs` 的 Vim 一步等 30 s 超时 1 次（11-21，Rust 扩展那一批合入前的分支一轮，8ca5f51；那一批没改 `src/`，
  也没改这一步）。终端上打了 `vim /tmp/edited.txt`，30 s 里屏上没等到 `~` 开头的行；同一页此前的步骤用时正常，超时之后紧接着的
  一步（BusyBox，447 ms）也正常。vim 当时其实已经起来、停在普通模式：后面一步打的 `sh` 被它当成命令、进了插入模式，之后在终端上
  打字的 6 步跟着败。此前 92 轮 Firefox 这一步都在 1.1–1.6 s，没有“慢但过了”的。分不清是屏上真的没画出来，还是等待的办法
  （`page.waitForFunction` 每个动画帧看一次）那 30 s 里没有去看。这一步与 Git 一步的等待（`onTerminal`）改成超时时带上：直接问一次
  条件成不成立、半秒里的动画帧数、盒里各进程停在哪个系统调用、屏幕内容，再出现时能分清。同一棵树重跑的一轮整道 321 步全过。
- 产品的问题（没改）：WebKit 一页的内存额度（缺口 3）：600 个进程一步每轮都败，`40-http` 在每页一个步骤文件、同时 2 页时 28 轮里败 6 轮（curl
  段错误或 I/O 错误，控制台 `kernel bug in read/write/recvfrom`；v0.3.0 发版前的两轮都在其中），同时只开 1 页时过了（1 次；这样整道要慢一倍多，没有改默认）。
  `46-userland` 的页面崩在 `file` 一步（`Target crashed`，同一页后面的步骤跟着败）：内核先要通道、后要进程内存的两轮
  （a98dcb9 与它的前一稿）各 1 次，此前五轮没有；只跑这一个步骤文件时改动前后各 3 遍都不崩，要同时开着另一页才露。推测：
  页面的共享内存快用完时，先失败的本来是 `WebAssembly.Memory`，内存池会清空自己、等回收后再试；挪动之后先失败的成了
  通道，没有这一步。e5ff012 改回先内存、后通道（通道仍在登记任何东西之前要），那一轮没有崩。想用只跑 WebKit 一道来对照
  （两棵树轮流各 2 轮），但只跑这一道时它独占全部的核、同时开 8 页，四轮都没有崩（289–291 过），分不出来：证据只有整轮里的
  “先通道 2 轮 2 次、先内存 1 轮 0 次、此前 5 轮 0 次”。
- 没查清（宿主一侧，集成）：`nodejs-vite.test.ts` 的构建用例在整套里败 1 次（11-21，ca8ab94）。败在原生那一半（把夹具拷到
  临时目录，或用原生 Node 跑 `vite build`），box 里的构建还没开始；真正的报错没留下：用例等原生构建通过才把 `vite.config.js`
  写进 box，收尾却总去删它，`box.remove` 的 `ENOENT` 盖住了原来的错误。与那一批的改动（截图）无关。收尾已改（要删的文件在 `try`
  之前写好，原生构建的断言带上退出状态、信号与启动错误，096546a），下一轮同样配置的整套里这条过了；再出现时能看到原因。
- 没查清（上游的程序，集成）：`nodejs-vite.test.ts` 的“builds the project as native Node does with the same binding”在整套里
  败 1 次（11-21，matplotlib 一批合入前的分支一轮，3e1f936；那一批没改 `src/`）：盒里 `vite build` 时 Rolldown 的 wasm 绑定 panic，
  `parking_lot_core-0.9.12/src/thread_parker/wasm.rs:26: Parking not supported on this platform`，随后 `unreachable`。那个文件是
  parking_lot 给没有线程停靠的 wasm 目标的实现：锁一有争用、要停靠线程时就 panic，所以要两个线程恰好抢同一把锁才出现。绑定是
  npm 上发布的 `@rolldown/binding-wasm32-wasi`，不是这里编的；没在原生 Node 上用同一个绑定复现过。下一轮同样的用例过了。
  第 2 次（11-22，图形界面一期第 3 步之一的门槛，c7c6efb）：同一个 panic 出在 `nodejs-frontend.test.ts` 的 react-ts 模板 `npm run build`，
  单独复跑集成一道通过。
- 没查清（宿主一侧，集成）：`nodejs-workers.test.ts` 的“delivers what threads post just before they end (BroadcastChannel)”单跑集成一道时
  败 1 次（11-21，字体缓存一批的 976782b，11 路同时跑；18 s 后进程 `exit null`）。用例走 `boot()`、不经镜像，与那一批的改动无关；
  同一棵树的整套里这条过了。与上面 worker 的 Atomics 与 BroadcastChannel 那条可能是同一件事，没有新的证据。
- 查清（测试自己的竞争，已修）：`55-node-workers` 的同步调用在 Firefox 里败过 2 次（11-22）。步骤只等一次 `Atomics.wait`：worker
  在 `store(flag, 1)` 与 `notify` 之间被耽搁时，主线程看到 flag 就取走回话（`not-equal`），下一次调用的等待随即被上一次迟到的 notify
  叫醒（`ok`，flag 仍是 0），回话还没发，`receiveMessageOnPort` 得 `undefined`。原生 Node 照样（store 与 notify 之间加 200 µs 即可复现）；
  Firefox 里 `not-equal` 约占 1.5%（Node 0.05%–0.5%）。步骤与集成用例改成循环到标志置位再取（dc23b6e、498329a）；按这个比例折算的
  失败率比见到的低约 4 倍，修后再出现就是别的原因。查的途中另修了一个真问题：收件线程阻塞时未取的消息超过 16 KiB 就同步取不到
  （环后面加溢出区，03ffb94）。
- 没查清（WebKit，只作记录）：`93-display-popup` 开第三个浏览器上下文时页面 30 s 没 load 1 次（11-22，弹出窗口那一批合入前的
  记录轮 8d0abc5），单跑过了。
- 浏览器步骤 `95-display-gl` 的两点：无头的 Firefox 没有 X 显示就没有 WebGL，这一步自己起 Xvfb（机器上没有就跳过并写明）；Playwright 的
  Firefox 有时不报 Worker 的 close，“GPU Worker 收掉了”按 2 s 内还答不答 `evaluate` 判断。
- 浏览器步骤 `96-display-gl-apps`：raylib 与 Dear ImGui 的示例在页面上的帧、截图与键鼠，外加一步数字（raylib 每帧只读一次键的状态，
  同一帧里按下又松开它看不到，测试按住 60 ms）。`95-display-gl` 二期第 2 步加了三步：gles3-check、第 3 版 `wl_compositor` 上的帧、
  几秒后帧仍上页面。单元 `gpu.test.ts` 的 `gpu-calls.json` 是每条 GLES 命令在 GPU Worker 里产生的 WebGL 调用序列，执行端改了要
  `GPU_CALLS=write` 重记、看过 diff 再提交。
- 不带程序包的一道：`77-volumes` 的三步用到 BusyBox 的 find、stat，没有 demo/apps 时却不跳过，从加这些步骤的 185f780（11-21）起就败；
  按改动的门槛原来不跑这一道，所以一直没被看到。已修：没有 busybox.wasm 时这三步跳过（8e411ac）；改了的步骤文件本身现在也在这一道跑。
- 没查清（Chromium）：`95-display-gl` 的 GL（frame）一步按键 60 s 没送到程序 1 次（11-23，图形界面二期第 2 步合入前的 7bd550c 一轮）；
  工作站 3 路并行 30 次、本机 14 次、之后两轮整套都过，没能复现。
- 没查清（集成）：`display.test.ts` 的 SDL3 一条在 Ctrl+C 之后等 1 s 剪贴板仍为空 1 次（11-23，worker_threads 那一批合入前的门槛
  735d1ae，4 路同时跑）；那一批只改了 `src/nodejs/`，这个文件不开 JS 可执行文件。再出现时把那一处的等待放宽并打印用时。
- 回归脚本自己的（没修）：`regress:docker` 每轮把各道的用时抄进缓存的 `times/`，按改动跑的一轮只跑了几个文件，抄进去的就只有这几个的
  用时；下一轮整套拿不到别的文件的用时，集成一道按字母序排，最长的 `wheels.test.ts` 排到最后（11-21 的 976782b 一轮集成 861 s，
  各文件用时之和反而比上一轮少）。再跑一轮整套就恢复。比较集成一道的用时前先看上一轮是不是整套。
- 没查清（WebKit，只作记录）：`45-python` 的线程一步在整套里败 1 次（11-21，字体缓存一批的 976782b）：输出里是 `parallel False`，
  即线程池里四个各睡 0.5 s 的任务合起来用了 1.5 s 以上（测试自己的时限）；机器负载高，同一步在别的轮次与另两种浏览器都过。
- 没查清（WebKit，只作记录）：`73-ffmpeg-webcodecs` 的 VP8、VP9、H.264 720p 三步在整套里各超过 300 s 1 次（11-20，动态装载第 2 步的 0551e21，
  第 37/49 组；页面没崩，那个容器的 CPU 约 1%，像在等什么，步骤没有输出，宿主内核日志里没有对得上的；在这里停掉了那一轮），之后同样
  条件的一轮（d23e434，同一组）三步 46、52、4 s 过，没有再现；那一轮另有 `56-lite` 的 “an isolated page with fallback” 一步
  `page.goto` 30 s 超时 1 次（此前 34 轮都过）。
  11-21 又两步各超过 300 s 1 次，步骤没有输出、`page.evaluate` 一直没返回（页面崩了它会立刻抛错）：`66-tailwind` 的 “a new project, npm install, vite build”（重叠挂载那一批
  合入前的分支一轮，815fe28）、`85-limits` 的 fork 炸弹一步（合入后的 0a46b4c 一轮；这一步不碰挂载）；同一天另两轮整套
  （wheel 的分支，没有这一批的改动）这两步都过，带着这一批改动的下一轮（0c2a7da）也都过。
  11-21 另两类各 1 次（82909c7 一轮，那一批没改 `src/`，也没改这两步的测试）：`77-rust` 的页面在 fd 的几步里崩了（`Target crashed`，同一页后面
  的 2 步跟着败；fd 并行遍历 3,000 个文件，与上面“一页的内存额度”那一类像，没取证）；`10-clock` 的 `sysmisc` 在 20 个盒子里有 1 个
  败在 `sysmisc.c:380`（同一个时钟连读 2,000 次、每次都要比上一次大）：已查清并修掉——WebKit 的 `performance.timeOrigin` 每读一次
  现算，负载下线程被换下时宿主时钟回退 20–40 ms（[architecture.md](architecture.md) “浏览器差异”的缺口 16）。
  同一天 `50-signal-poll` 的页面也崩了 1 次（`Target crashed`，带走 2 步；Pillow 与 lxml 那一批合入前的分支一轮，48b8fed，那一批
  没改 `src/`；同一棵树加一个提交的下一轮与合并后的 1ff5ea2 一轮都过），没取证。
- 查清并修掉（WebKit，11-22）：持久卷第 5 步之后 `55-frame` 的“`/root` 的卷跨重新载入”在 WebKit 上败，`commit failed: UnknownError: Error preparing
  Blob/File data to be stored in object store`。不是 frame 的事：WebKit 26.6 在不持久的会话（Playwright 的 `browser.newContext()`，相当于 Safari 的
  无痕窗口）里 IndexedDB 存不了 `Blob`，存 `ArrayBuffer` 可以；Chromium、Firefox 两种会话都能存（一个小页面在三种浏览器、两种会话里各试过）。
  此前卷的步骤都跑在持久的会话里所以没碰到，`55-frame` 用的是不持久的。`indexedDbVolumeStore` 改成存不了时存字节（[volumes.md](volumes.md)），
  `77-volumes` 加了不持久会话里的一步（用不用 frame 都跑）。
- 查清（Playwright 的 Firefox，不是浏览器、也不是 h5box）：box 在跨源 frame 里的页面，`page.reload()` 不前进（11-22，持久卷第 4 步的
  门槛，`76-localdir` 的“装、重新载入、再挂”一步的 frame 模式）。就是 [architecture.md](architecture.md)“浏览器差异”里 Playwright 的
  Firefox 跟丢页面那一条：跨源隔离的页面里有跨源 iframe 时，页面一导航 Playwright 就再也看不见它，浏览器自己照常载入。工作站实测（11-22）：
  - Playwright 的 Firefox 155：`page.reload()` 15 s 超时、之后 `evaluate` 不答的同时，服务器 10–60 ms 内收到新页面与 `frame.html` 的请求，
    新页面的 box 0.15–0.3 s 内重新启动、跑完一条命令（页面自己向服务器报告）；页面自己 `location.reload()`、跳到同站别的页面也一样被
    跟丢。一个空的跨源 iframe（没有 Worker，不用 h5box）就够；嵌入页面不隔离、iframe 同源时不出现，iframe 的 `sandbox`、`allow`、
    `hidden` 无关。先 `shutdown()` 或先拿掉 iframe 就不出现，是因为导航时页面里已经没有跨源 iframe。最小复现是 `browser-quirks.mjs`
    的那一条（也报出浏览器是否又载入了页面）。
  - 官方发布的 Firefox 155.0 与 160.0.1（不带 Playwright 的补丁），演示页 `?frame=`、只用 h5box 的页面（frame 里的 box 跑着 `sleep`）、
    只有跨源 iframe 与两层 Worker（最里层停在 `Atomics.wait`）的页面：经浏览器自带的 WebDriver BiDi 重新载入、`goto` 同一地址、去
    `about:blank`、页面里 `location.reload()` 都在 0.15 s 内完成，之后求值正常；不接任何自动化、由页面自己重新载入时，新页面的 box
    0.1–1.1 s 内重新启动、能用。跳到同站别的页面再回来（不进 bfcache，回来是重新载入）、`shutdown()`（约 0.3 s）后在同一页重新
    `boot()`、先 `shutdown()` 再重新载入也都正常；换上 Playwright 的偏好（`playwright.cfg`）也一样。
  - 所以不改产品代码；`76-localdir` 在 Firefox 的 frame 模式下照旧关掉页面另开一页（`55-frame` 的重载本来就是另开一页）。
- 没查清（Chromium）：`77-volumes` 的页面 `Target crashed` 1 次（11-22，图形界面一期第 3 步之二合并之前的 ad02a05 一轮，2 分片；
  那一批没碰卷），同一页余下的 6 步跟着失败。这一片之前跑过 `55-frame` 里故意让 frame 的进程崩掉的一步，宿主内核日志里这一轮只有
  那一次崩溃（int3）。没能复现：单跑 `77-volumes` 2 遍、与 `55-frame` 同一页在两棵树上各 1 遍、整道 3 遍都过，合并后的门槛
  （9f243dd）也过。再出现时留下浏览器的崩溃转储与那一页的控制台输出，再定是浏览器的还是我们的。
- 没查清（Firefox）：`75-bigfile` 的“256 MiB 写进 OPFS、读、`getFile()`、下载、再挂成 File”一步等 `download` 事件 30 s 超时 1 次
  （11-22，图形界面一期第 1 步合并之前的 e749015 一轮，那一批没碰这一步；代码相同的下一轮与合并后的一轮都过）。这一步在 Firefox 里
  整步 23–34 s（此前 8 轮都过），离 Playwright 默认的 30 s 本来就近；再出现时先量下载事件之前各段的用时，再定是放宽时限还是查浏览器。

门槛的某一道失败时不自动重试，先对照上面的归类：是“产品的问题”“没查清”“测试自己的时限”里列着的已知偶发，就单独复跑那一道
（`--lane <道>`），通过才算过，并在这一批的合入记录里记一次；不在里面的按新问题处理（定位、归类，修掉或补进这张清单）。
这张清单是待修的，修掉一条删一条。

以前一个容器接一个容器跑：门槛约 31 分钟，整套约 43 分钟（WebKit 25 组合计 10 分 37 秒）。

对最近十来批合入的回放（`replay`）：多数批次改到内核或镜像，`affected` 也几乎是集成与浏览器的全套（集成文件都经
`helpers.ts` 导入整个内核）；只改文档的批次什么都不跑，只动步骤文件的只跑那一个文件加 `always` 步骤。所以平时的快主要靠
各道并行、浏览器分片和 WebKit 与不带程序包的一遍挪到发版前。

## 在有 Docker 的机器上：`npm run regress:docker`

一条命令（`scripts/regress-docker.ts`）：备好树，各道一个容器、各占一组核同时跑，结果进同一个目录，最后 `summary`，
退出码就是结论（0 通过，1 有道失败或缺结果，2 用法或环境的错，130 被中断）。它在有 Docker 的机器上直接用 Node 跑，不导入树里
任何东西（`npm ci` 之前就能用），没有 `.git` 的树也行：

```sh
npm run regress:docker -- full --apps h5box-apps.tgz --cpus 0-15             # 发版前：整套
npm run regress:docker -- full --lane typecheck,unit,integration,e2e:chromium,e2e:firefox   # 门槛的几道
npm run --silent regress -- --plan --json > plan.json                         # affected：在检出里算计划，
npm run regress:docker -- --plan-file plan.json                               # 再照它跑
npm run regress:docker -- affected --changed changed.txt                      # 没有 .git：改动的路径一行一个
npm run regress:docker -- full --dry-run --cpus 0-15                          # 只看各道的核与 docker 命令
```

准备（每一步按需）：

- 依赖：按 `package-lock.json`、根与各工作区（`file:` 包）的 `package.json`、Node 镜像的摘要，`npm ci` 一次放进缓存，只读挂到
  各容器的 `node_modules`；树里的 `node_modules` 只是挂载点（是链接时报错）。缓存留最近用过的两份。
- `node_modules/.cache`（夹具、Node 源码包、npm 缓存）：缓存里一个目录挂进去；先在集成镜像里跑 `tools/nodejs/fetch-fixtures.mjs`
  （缺的才取，要 npm registry；顺带核对这个镜像有 git：`localdir.test.ts`、`pack-dist.test.ts` 在宿主一侧用它）。
- 程序包：`--apps` 给目录或 `.tgz`（`.tgz` 解一次）；不给就用树里的 `demo/apps`，都没有时要它的用例跳过。它的程序加上按
  输入摘要打的 `node.jsexe`、`npm.tar.gz`（输入：`src/`、`tools/nodejs/`、`package-lock.json`、程序包里的 `node-native.wasmlib`、
  Node 镜像；没变就用缓存里的）拼成 `demo/apps`，只读挂进各容器，树里的不动。
- 构建一次（`scripts/build.mjs`），算计划（`full`、`affected --changed` 或 `--plan-file`），写进 `<out>/plan.json`。

然后按 `LAYOUT` 的份额把 `--cpus` 分成几组、互不重叠（同组的道一个接一个；能配成对时按物理核分，同一个核的两个线程
在同一组，见 `thread_siblings_list`），每道一个容器 `--cpuset-cpus`，
`--plan-file /res/plan.json --lane <道> --no-build --out /res --times /times` 加 `laneOptions` 按核数给的 `--jobs`、`--shards`、
`--pages`；浏览器的 `/dev/shm` 按同时开的页面数给，它的 `/tmp`（Playwright 把浏览器的数据目录建在这里）放在内存里（`--tmpfs`）：
Firefox 每存一个文件都刷盘，数据目录在磁盘上时写文件的步骤用时由宿主机的磁盘决定（下面“Firefox 里本地目录的 1000 个文件”）。这一轮的结果文件留在缓存里，给下一轮排集成文件的先后、分片。

- 只停自己起的容器（起时记下的名字 `h5box-regress-<pid>-<道>`）；收到 INT、TERM、HUP 时先停它们再退出；某道超过 `--timeout`
  （默认 3600 s）按名字停，没写出结果的道在汇总里算失败。
- 同一台机器同时起两轮：缓存里的 `run.lock`（进程还在）或有 `h5box-regress-` 开头的容器在跑，就以退出码 2 报错；`--wait` 排队。
- `<out>`（默认 `.regress/docker`）每轮清空重写：各道的 `.json`、`.log`、容器输出 `.out`，`prepare.log`，`summary.txt`，
  `docker.json`（每步与每道的核、参数、秒数、退出码）。不是本命令建的非空目录不碰。

每台机器不同的走参数或环境变量（`--cpus` 即 `H5BOX_REGRESS_CPUS`，其余同理）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--cpus` | 本进程能用的核 | 留给别的程序的核不要列进来 |
| `--cache` | `~/.cache/h5box-regress` | 依赖、`node_modules/.cache`、程序包、`node.jsexe`、上一轮用时、锁 |
| `--apps` | 树里的 `demo/apps` | 程序包目录或 `.tgz` |
| `--user` | 运行者的 uid:gid | 容器里的用户 |
| `--node-image`、`--browser-image`、`--integration-image` | `h5box-node:22`、`h5box-playwright:1.63-all`、同 node | 后两个对着 `tests/e2e/Dockerfile`；集成的镜像要有 git |
| `--node-dir` | 无 | 一个 Node（`<dir>/bin/node`），挂进每个容器、放在 PATH 最前（给没有 Node 的镜像） |
| `--slot <道>[+<道>]=<核数>`、`--options <道>=<参数>` | `LAYOUT`、`laneOptions` | 逐次改分组与各道的参数（试验或核数很不同的机器） |
| `--lane`、`--timeout`、`--wait`、`--dry-run` | | 见上 |

工作站（16 个线程即 8 个物理核；集成要 git，`h5box-node:22` 没有）的入口脚本只放源码包、核对摘要，再这样调：
`--cpus 0-15 --cache <缓存目录> --apps <程序包.tgz> --integration-image h5box-toolchain:w10 --node-dir <放 Node 的目录>
--user 1000:115`。用时、各档的比较与失败见上面“并行与分片”的工作站实测。
