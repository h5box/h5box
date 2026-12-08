# 回归手册

回归是一条命令：`npm run regress`（`scripts/regress.ts`，选择在 `scripts/regress-plan.ts`）。它先由改动算出计划
（跑哪些道、每道里哪些测试文件或步骤文件、各因为哪个改动或哪条规则），打印出来，再按道跑，每道写一个结果文件，
最后汇成一张表、给出结论和退出码。

## 两档

| 档 | 什么时候 | 跑什么 |
| --- | --- | --- |
| `affected`（默认） | 每批合入 `main` 之前 | 类型检查；改动够得着的单元、集成测试文件；改动够得着的浏览器步骤文件，在 Chromium 与 Firefox 各一遍；改了的步骤文件本身另在不带程序包的一道跑一遍 |
| `full` | 发版之前；换了浏览器镜像之后 | 全部：类型检查、单元、集成、Chromium、Firefox、WebKit（只作记录）、Chromium 不带 `demo/apps` |

- 基准是 `origin/main`（main 只在门槛通过后才推进）：`affected` 比的是工作树（含未提交、未跟踪的文件）与它的合并基点。
- WebKit 只作记录：它的失败列在汇总里，不算整体失败（`docs/status.md`“回归与各浏览器”）。
- 选择器只看得见仓库：`demo/apps` 的程序包、`node_modules` 的缓存与夹具、浏览器镜像换了，它不知道（`node.jsexe` 不在此列：
  回归按树自己编，见“和工作站一样”）。浏览器镜像、
  `node_modules` 换了跑 `full`；程序包只换了个别程序，就在 `affected` 的计划上加跑用到它的文件（集成里驱动它的测试文件，Chromium 与
  Firefox 各一个用程序包的步骤文件），照 `--plan-file` 跑，不跑 `full`（整套占工作站约一小时）。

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
- `--out <dir>`：结果文件的目录，默认 `.regress/`（不入库）。`--times <dir>`：各道的用时（默认 `<out>/times/`，每道一个
  `<道>.json`），用来排集成文件的先后与分片；每轮跑完按文件并进去，没跑到的文件留着上次的，树里没了的文件去掉。
- 跑测试的道先取夹具、按树编 `demo/apps/node.jsexe`（下面“和工作站一样”），浏览器的道再 `node scripts/build.mjs` 一次；
  `--no-build` 三样都用已有的（外层脚本先建好时）。
- `e2e-noapps:chromium` 在没有 `demo/apps` 的树里跑：这棵树有 `demo/apps` 时，它把树（git 看得见的文件，没有 `.git` 时按
  `.gitignore`）复制到临时目录、链上 `node_modules`、在那里构建再跑，跑完删掉。
- 浏览器的道跑的是 `tests/e2e/run.mjs`：挑步骤用 `STEP_FILES=<步骤文件,...>`（`run.mjs` 表示写在 run.mjs 里的步骤），
  结果用 `RESULTS=<文件>`；手动的 `STEPS=<正则>` 照旧可用。
- 退出码：0 通过（或没有要跑的）；1 有道失败、缺结果或构建失败；2 用法或环境的错（不是 git 检出又没给 `--changed`、
  `summary` 的目录里既没有结果文件也没有 `plan.json`）。外层脚本只认退出码，不要从输出里猜。
- WASI：`node scripts/wasi-testsuite.ts <检出>` 跑 wasi-testsuite 的 preview1 三组（检出在仓库外、钉提交，[wasi.md](wasi.md)）；跑数用
  `node tests/integration/wasi-bench.ts`（Node 宿主）与 `node tests/e2e/wasi-bench.mjs`（页面里），`--ts <目录>` 加量 `tsc.wasm`。都是手动的。
- 独立跑数脚本（门槛与 `full` 都不跑，要量数字时手动执行，可用 `--only <正则>` 挑项与 `BROWSER=chromium|firefox|webkit` 选浏览器）：
  `node tests/e2e/display-bench.mjs`（显示、外壳、foot、弹窗、LVGL、GL、WebGPU、wgpu-rs、egui 帧率与体积）、
  `node tests/e2e/net-bench.mjs`（HTTP/2 20 请求与 32 MiB 下载、WebCodecs VP9 帧率/延迟、FFmpeg 软硬编解码对比）、
  `node tests/e2e/misc-bench.mjs`（frame 开销、宿主命令 50 次循环、localdir 300 文件 git 与 npm ci 对比、Git 1000 文件 50 提交），
  以及原有的 `*-bench.mjs`（`image`、`integrity`、`agent`、`snapshot`、`volume`、`procstart`、`nodejs`、`node-http2`、`ffmpeg`、
  `lease`：开、关只读文件的租约各起一个 box 交替跑 `filescan`，`docs/compat.md`）。

### 和工作站一样

Node 与 Chromium 的道在云端容器里跑，Firefox 在工作站（`regress:docker`，最后一节）。本地跑出的要与工作站照同一份计划跑的
相同（选中的测试一样、跳过的一样），所以本地也：

- **按树编 `node.jsexe`**：跑测试的道之前，`demo/apps` 里有程序包时，用与 `regress:docker` 同一段代码
  （`scripts/regress-node.ts`）算出它的输入（`NODE_INPUTS`：`tools/nodejs/build.mjs` 打进去的文件）、程序包的原生库、
  这个 Node.js 的版本的摘要，与 `node_modules/.cache/h5box-regress/node.json` 记的不同（或 `node.jsexe`、`npm.tar.gz`
  被换过）就照同一条命令重编进 `demo/apps`。程序包自带的 `node.jsexe` 不用：它不是这棵树的。
- **取夹具**：跑测试的道之前照工作站的准备阶段跑 `node tools/nodejs/fetch-fixtures.mjs`（已有的跳过，取不到就停）：
  不取的话，没取过夹具的机器上 Tailwind、Next.js 等几例与 `66-tailwind` 会跳过，与工作站不一样。
  `playwright`（`playwright-cli` 与 `@playwright/test`，按 lockfile）、`pywebview`（PyPI 上的纯 Python 包，按 SHA-256 核对）也在这里取，
  缺了时用到它们的测试与步骤登记跳过。AArch64 翻译器用到的可选第三方程序（Alpine 静态/动态 BusyBox、OpenSSL、Python 3、Lua、SQLite、bash，
  Debian coreutils 与 glibc，以及本机有 `go` 时编出的 `go-test`）由 `node tests/programs/arm64/fetch.mjs` 按摘要取到 `demo/apps/arm64/`（不入库），
  缺了时 `tests/integration/arm64.test.ts` 与 `52-arm64.mjs` 里依赖它们的用例跳过。
- **去掉宿主的堆参数**：`NODE_OPTIONS` 里的 `--max-old-space-size`、`--max-semi-space-size`、`--max-heap-size` 不传给
  各道（容器里没有它们，V8 按自己的上限），开头打一行 `note:` 说去掉了哪些；`--use-openssl-ca` 之类照留。
- 计划用同一份：本地 `npm run --silent regress -- --plan --json > plan.json`，工作站 `--plan-file plan.json`。工作站只给
  `--changed` 时看不到改动前的文本，镜像制作器的名单改动就按代码算（下面“选择的规则”），选得比本地多。
- **同一个浏览器**：云端容器的 Chromium headless shell 是一层启动脚本，默认起另一个编出来的 Chromium 158，去掉调用方的
  `--use-angle=swiftshader`（WebGPU 的几步带它起浏览器，去掉了画不上页面）与 `--disable-dev-shm-usage`，再加几个开关。
  `npm run regress` 给各道设 `CHROMIUM_HEADLESS_SHELL=playwright` 与撤掉各项改写的变量（没设过时），起的就是 Playwright 1.63.0
  自己下的 Chromium 153.0.8010.12、开关照给，同工作站的镜像；剩下脚本总加的 ANGLE 两项加固与三个字体开关。
- 脚本管不到的要另外对齐：程序包（`demo/apps` 与工作站的 `--apps` 是同一份才跳过得一样）。云端容器里没有它：要在本机跑带程序包的
  浏览器步骤，把工作站的 `w10/apps-<名>.tgz`（约 176 MB）取来解进 `demo/apps/`（不入库），再 `node scripts/build.mjs`。
- 对照（11-27，改 `src/nodejs/bindings/fs.ts` 与 `tests/programs/bin/spin.wasm` 的一份计划，同一份程序包；`regress:docker`
  在本机的 Docker 里，镜像照工作站的拼）：单元 112、集成 370（跳过 1，fetchnet 的 pip，两边同一原因）、Chromium 127
  （跳过 33，`run.mjs` 计划外的步骤）两边跑的、跳过的相同，全过；两边编出的 `node.jsexe`、`npm.tar.gz` 逐字节相同。
  合入后在真工作站上照同一份计划再对一次（47ba498，程序包 `apps-sc1f.tgz`）：工作站单元 113、集成 371（跳过 1，同上）、
  Chromium 127（跳过 33），全过；云端容器单元一样，集成少 3 例、Chromium 少 `66-tailwind` 一步，都是没取过夹具跳过的
  （`compare` 逐道对过，别的都一样）；取了夹具重跑那三例与那一步都过。于是本地也照工作站先取夹具（上面一条）。

## 选择的规则

一个测试文件依赖的是：它（传递地）导入的文件（esbuild 的 metafile，`packages: 'external'`，带字面量的动态导入也算）；
它的代码在字符串里写出的仓库文件（`path.join(root, 'gateway/server.ts')`、`new URL('./x', import.meta.url)`、
`join(import.meta.dirname, '../../tools/mkrootfs.mjs')`；`src/` 里只认相对路径，导入说明符交给 esbuild，`.md` 不认）；
以及下面规则表给它的。`scripts/build.mjs` 依赖它打的每个包的输入，所以跑构建的测试（`pack-dist`）跟着包走。

**按需的动态导入**（`scripts/regress-plan.ts` 的 `LAZY_IMPORTS`，一条一行：哪条边、认哪种写法）只对自己的代码问到它的测试与
步骤算：自己的代码是测试文件与它导入的 `tests/` 下的辅助文件（同下面步骤的 `USES`）。现在两条。一条是 Node 宿主的
`src/node/platform.ts` → `src/display/index.ts`，内核在一个盒第一次 `box.display.enable()` 时才载入，认 `display.enable(`。
把开显示的写法藏在 `src/` 里的测试看不出来，只在全跑时跑。核对（11-27，临时让 `loadDisplay` 记下是哪个测试文件触发的、不入库）：
集成一道全跑 1217 例里真载入显示的是 `display`、`desktop`、`display-drop`、`agent-desktop`、`egui`、`wgpu-rs` 六个文件，都在规则选中的里；
规则另选的 `display-data-control`、`wordcraft` 在本机缺 wl-copy、wl-paste、`wordcraft.wasm` 而跳过，代码里同样开显示；单元一道全跑
与回放里少选的三个步骤都没有载入。只改 `src/display/display.ts` 时集成一道选 9 个：开显示的 8 个与跑构建的 `pack-dist`。
另一条是 agent 工具包的 `src/agent/toolkit.ts` → `src/agent/desktop.ts`，`Toolkit.desktop()` 第一次被调时才载入桌面工具，
认 `.desktop()`、`desktop_look`/`desktop_input`/`desktop_manage`、Claude 的 `'computer'`、`runComputerCall(`。核对（11-27，同样临时记下、
不入库；11-28 带 `demo/apps` 复核）：单元一道全跑（1060 例）与集成一道静态够得着 `toolkit.ts` 的 10 个文件里，真载入的只有
`agent-desktop`（单元 44 次、集成 66 次调用；它也静态导入 `desktop.ts`），规则少选的 `agent`、`agent-images`、`agent-remote`、`limits`、
`lite`、`lite-mount`、`audit`、`hostcmd`、`mount-grants`、`snapshot` 都没载入。只改 `src/agent/desktop.ts` 时单元一道从 11 个减到 5 个、
集成一道从 10 个减到 2 个（`agent-desktop` 与 `pack-dist`），浏览器步骤不变；回放 058932d..e577475：单元 14→12、集成 18→14，少选的同上。

浏览器步骤另看页面加载的包（构建的 metafile 给出“源文件 → 进了哪些包”）：

- 改动进了**核心包**（演示页的 `main.js`、`h5box.js`、`kernel.worker.js`、`process.worker.js`），或进了演示镜像
  （`tools/mkrootfs.mjs` 依赖的文件：`mkimage`、按需程序登记表等），或是 `run.mjs`、`serve.mjs`、`build.mjs`、
  `demo/dev.html`（开发者视图，步骤都开它）：**全部步骤**。步骤用 `mkrootfs` 造镜像时，`mkrootfs` 动态导入的 `src/node`（跑一个内核列 BusyBox 的
  小程序、跑 Python 做字体缓存）不算步骤的依赖：它不进镜像，步骤也不跑它。
- 只进了**边缘包**：用到它的步骤文件。用没用到从步骤文件自己的代码（它与它导入的 `tests/` 下的辅助文件、用例，
  不含别的步骤与测试文件）看（`scripts/regress-plan.ts` 的 `USES`）：
  - `lite.js`、`lite.worker.js` 看 `fallback: 'lite'` 或包名；`frame.js`（及 `frame.html`）看 `frame:`、`frame.html`、`?frame=`；
    `portal.sw.js`、`portal.capture.js` 看 `portal`；`agent.js` 看包名；`audio.js` 看 `.audio.`、`/dev/dsp`。
    浏览器的 `browser.host.js`、`desktop.browser.js`、`portal.agent.js` 看包名、`openBrowser`、`playwright`、`display-browser`；
    AArch64 运行时的 `arm64.js` 看 `\barm64\b`。
  - 显示拆成五样，各看触发它加载的写法：`display.js`、`display.png.js`（第一次截图时载入）、`screen.js`、`display.worker.js`、`shell.js` 看 `.display.`；
    `desktop.js`、`desktop.files.js`（第一个文件窗口时载入）看 `desktop:`（不是 `false`）；`webwin.js` 看 web window；`gpu.worker.js` 看 GPU、GL ES、WebGL 与
    画 GL 的程序名（`es2gears`、`raylib`、`imgui`、`egui`、`sdl3-gl`、`wordcraft`）；`gpu.webgpu.js` 看 `webgpu`、`wgpu`。
    在 Chromium 里逐个步骤文件记下页面与 worker 实际请求的包（11-27，本机程序包缺 foot、Python、GL 示例，那些步骤
    跳过、只核对了跑了的），`USES` 认出的不比实际少；`44-fetch-net` 启动演示页时注册了 `portal.sw.js`，但不用门户，不算。
  - 站点首页的桌面（`demo/index.html` 与它的 `computer.js`）看 `computer.js`：只有 `99-desktop-page.mjs` 开它。
  - 写在 `run.mjs` 里的步骤也这样看。
- **镜像制作器的名单改动**：`tools/mkrootfs.mjs` 的 `NAMED_ONLY`、`NEEDS`、`WANTS`、`WHY`、`DOCUMENT_FONTS` 与
  `tools/userland.mjs` 的 `ON_DEMAND`（`LISTS`）。看得到改动前的文本时（`npm run regress`、`--since`、`replay`），名单外的
  代码一字未改、改了的名单行里只有字面量，就只跑自己代码里写到改了的条目（程序名，或文件名）或名单名的测试与步骤
  （Node 的测试还要导入或写到名单所在的文件：只有经它造镜像的才看得到名单；集成测试都经 `helpers.ts` 到它）；
  只改了名单里的注释不跑。`--changed` 没有改动前的文本，照代码算（进了演示镜像：全部步骤）。
- 服务器端子项目（`gateway/`、`relay/`）和步骤文件自己：按上面的导入与名字，只跑用到它的步骤文件。

规则表（`scripts/regress-plan.ts` 的 `RULES`，理由写在每条里）：

| 规则 | 路径 | 跑什么 |
| --- | --- | --- |
| dependencies | `package.json`、`package-lock.json`、子项目与空包的 `package.json` | 门槛的全部（类型检查、单元、集成、Chromium、Firefox） |
| tsconfig | `tsconfig.json` | 类型检查与全部步骤（esbuild 打包时读它） |
| test-program | `tests/programs/` 下单个程序的 `<名>.c`、`bin/<名>.wasm` | 自己代码里按程序写到 `<名>` 的测试与步骤（`/bin/<名>`、`'<名>'`、`<名>.wasm`、命令行；不算 `node:fs`、`import fs` 这类模块名），`wasm.test.ts`（它读全部构建）：这些程序只执行自己和 toolbox |
| test-programs | `tests/programs/` 的其余（构建脚本、`dl/` 等子目录） | 导入 `helpers.ts`、`mkrootfs.mjs`（装这些程序）的测试，`wasm.test.ts`，全部步骤（镜像的 `/opt/tests`） |
| userland | `userland/` | 导入 `helpers.ts`、`mkrootfs.mjs` 的测试，全部步骤（每个镜像都有 toolbox） |
| fixtures | `tests/fixtures/` | 导入 `fetch-fixtures.mjs` 的测试与步骤（夹具按 lockfile 取），`localdir.test.ts` |
| node-runtime | `node.jsexe` 的输入（`scripts/regress-node.ts` 的 `NODE_INPUTS`：`src/nodejs/`、`src/shared/`、`src/runtime/wali/`、`src/runtime/mem.ts`、`tools/nodejs/build.mjs`、lockfile、`tsconfig.json`；`regress-docker.test.ts` 拿打包的 metafile 核对） | 自己代码里允许 JS 可执行文件的测试与步骤（`jsExecutables:` 不是 `false`、`--js-executables`、`?node=1`）：没有它，盒里跑不了 `node.jsexe` |
| desktop-page | `demo/index.html`（站点首页的桌面） | 开它的步骤（源码里写到 `computer.js` 的） |
| demo-page、browsers、harness | `demo/dev.html`；`tests/e2e/Dockerfile`；`run.mjs`、`serve.mjs`、`build.mjs` | 全部步骤 |
| frame-page | `src/frame/frame.html` | 用 frame 的步骤文件（构建把它复制到 `frame.js` 旁边） |
| arm64-core-build、arm64-core | `src/arm64/core.wasm`；`src/arm64/core/` 与 `tools/arm64/` | 产物 `core.wasm` 改动触发用 `arm64` 的测试与步骤（构建把它复制到 `arm64.js` 旁边）；Rust 核心源码与构建脚本本身不触发（改完重编产物时触发） |
| toolchain | `tools/toolchain/`、`build-programs`、`prepare-wasm`、`fetch-wali-apps`、`tools/nodejs/build.mjs` 等 | 不跑：它们造的东西或在仓库里（改了另有规则）或在仓库外；它们写出的文件名也不算测试的输入（`tools/nodejs/build.mjs` 另按 node-runtime 选） |
| compat、by-hand | `tests/compat/`；量具、手工检查、命令行、跨域代理、示例 | 不跑（手动跑；`.ts` 的有类型检查） |
| release | `tools/release/` | 不跑（发版时在构建机上手动跑，出程序包的附件） |
| declarations | `*.d.ts`、`*.d.mts` | 只有类型检查 |
| docs | `*.md`、`docs/`、`LICENSES/`、`.gitignore` | 不跑 |

另外：只为类型而导入的文件（esbuild 去掉了这种导入）只跑类型检查；任何 `.ts` 改动都跑类型检查；`src/`、`tests/`、`scripts/`
里任何代码文件（`.ts`、`.mjs` 等）改了，单元一道就带上 `tests/unit/wall-clock.test.ts`（下面“宿主时钟被拨”）；计划里只要有测试，
单元一道就带上 `tests/unit/regress.test.ts`（它拿规则核对整棵树）。

**拿不准就全跑**：一个改动的路径既不在任何测试的依赖里、也没有规则管它、又不是文档，计划就跑门槛的全部
（类型检查、单元、集成、Chromium、Firefox 各自全套），并在计划里写出是哪个路径；导入关系建不起来（有导入解析不了）时也一样。
删掉的文件只按规则看（它的导入方随它一起改了，否则导入关系建不起来）。

回放（11-27，`npm run regress -- replay`）：`main` 上 d11e4de 之前的 30 次合并，规则改前改后（单元/集成/步骤，`*` 是全部步骤）
不同的只有下面四次。其余 26 次相同：21 次不跑测试；3 次照旧全部步骤（`run.mjs`、核心包、镜像制作器的代码与 toolbox）；2 次只跑改了的步骤。

| 合并 | 改了什么 | 改前 | 改后 | 少选的为什么与改动无关 |
| --- | --- | --- | --- | --- |
| f293628..ccb7e35 | `src/node/platform.ts` | 8/73/19 | 8/73/3 | 16 步只经 `mkrootfs` 动态导入的 `src/node` 到它，步骤不跑；留下的 3 步经 `http-box.ts` 起 Node 宿主 |
| 33e93d0..cd2466d | `NAMED_ONLY` 加 wl-copy、wl-paste；`src/display` 的剪贴板 | 8/72/77* | 8/72/26 | 镜像只多两个按名装的程序，没写到它们的步骤用不上；剪贴板进 `display.js`，只有用显示的步骤载入 |
| 119329d..7dc4402 | `NAMED_ONLY` 加 egui 四版；egui 的步骤与测试 | 3/71/76* | 2/4/3 | 同上（名单外镜像一字不变）；`regress-docker.test.ts` 只经 `regress-plan.ts` 写到 `mkrootfs.mjs` 的路径 |
| 3f4caa1..82e8dfa | `NAMED_ONLY` 加 wgpu-rs 三版；`src/gpu/webgpu-api.ts` | 4/71/76* | 4/4/5 | 同上；`webgpu-api.ts` 只进 `gpu.webgpu.js`，只有 WebGPU 的步骤载入 |

按需的显示另回放了 `main` 上改过 `src/display/` 的 11 次合并（单元/集成/步骤），不同的三次：

| 合并 | 改了什么 | 改前 | 改后 | 少选的为什么与改动无关 |
| --- | --- | --- | --- | --- |
| 33e93d0..cd2466d | WordCraft 第一部分：数据控制、剪贴板（`src/display/clipboard.ts`、`display.ts`） | 8/72/26 | 4/9/23 | 少的单元 4 个（`frame`、`localdir`、`snapshot`、`volume`）、集成 63 个、步骤 3 个（`40-outbound`、`43-curl-h2`、`55-nodejs-tls`）只经 Node 宿主按需的那条边到显示，自己不开显示，运行时也没载入 |
| 2bd6e5c..5835ac4 | `src/display/protocol.ts` 的许可说明挪走 | 8/70/23 | 4/6/20 | 同上（集成少 64 个） |
| b10ef48..2228ca5 | `src/display/display.ts`：只在包的网页窗口开着时看着登记 | 8/70/23 | 4/6/20 | 同上 |

其余八次相同：frame 焦点那批（1a2dac7..7002b50）与另四批改了每个集成测试都静态导入的 `src/api/display.ts`、`src/api/frame.ts`、
`src/frame/protocol.ts` 或 `src/kernel/display.ts`，集成照旧全选；三批只改只进浏览器包的 `webwin.ts`、`page.ts`、`desktop.ts`，集成本来就只选跑构建的 `pack-dist`。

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
- frame 模式（屏幕在另一个源的 iframe 里）下用 `page.mouse` 按屏幕里的东西：在 `start` 里装 `tests/e2e/frame-focus.mjs` 的
  `pressesReach(p, () => 屏幕的 frame)`（或按前调 `pointerReaches()`）：Chromium 按合成器的命中数据送鼠标，截图或层变了之后那一下
  会落到嵌入页面上；它先把指针挪到那一点、等屏幕的文档收到再按。页面模式不装，除非屏幕里有另一个进程的 iframe（浏览器的标签页带 DIP）：
  窗口变了之后那一下同样会落进刚才在那一点的 iframe（还原后标题栏上的标签页），装 `pressesReach(p, () => p)`（`99-display-browser` 的
  标签页一步）；按完要键盘的照旧用 `clickIn()`。
- 要让页面的 `keyboard` 消息晚到（造它与桌面的调用两条路的先后）：在屏幕所在的文档里 `evaluate(lateKeyboard, [ms, all])`（`frame-focus.mjs`），不另写注入；`99-display-shell-picker`、`-tasks`、`-files` 用它。
- 一次交互只走一条输入的路：页面的指针、键盘与输入法（`page.mouse`、`page.keyboard`、`clickIn()`、CDP 组字），或 `box.display.input()` 注入，不混用。两条路到合成器的先后没有保证，混用时要在中间等一个看得见的条件（程序已经处理了前一下），不能靠固定延时。
- 读也一样：外壳的窗口（记事本、文件窗口）的标题与文件由页面经它的端口告诉显示，`box.display.windows()` 走内核链路，页面显示出新内容时显示未必已经听到。`windows()` 里的 `title`、`path` 要等到要的值（`until`；两个步骤文件里的 `titled`），不在页面的状态之后只读一次。
- 页面里造输入法的事件（`99-display-ime` 的 `synth`、`99-display-egui` 的 `compose`）：照浏览器的做法把组字放在 textarea 原有内容之后、选区跟着后移，不要把 textarea 整个改写成组字串——里面垫着空格（[display.md](display.md)“输入法删它提交过的字”），改写等于输入法把它们删光，程序会收到 16 次退格。输入法删字的序列用浏览器自己的删除造：`99-display-ime-mobile` 的 `imeEdit`（`keyCode` 229 的键带编辑命令，可信事件）。
- 测试自己在页面里读盒子可能正在写的文件（OPFS、目录句柄）：`getFile()` 的快照在文件被写过之后读不了（`NotReadableError`），照产品的做法重取再读（`99-display-shell-notepad` 的 `onDisk`）。
- 跑的东西在自己的代码里写出来（测试或步骤文件，或它导入的 `tests/` 下的辅助文件、用例）：用 JS 可执行文件写
  `jsExecutables: true`（变量也行，只要不是 `false`）、`--js-executables` 或 `?node=1`；用测试程序写它的名字（`/bin/spin`、
  `['spin']`、`spin.wasm`），用镜像里的程序写它的名字；画 GL、WebGPU 的程序名里或步骤里要有 GL、GPU、WebGPU 字样。
  藏在 `src/` 或别的目录里的写法认不出，那样的测试只在全跑时跑。
- 新目录、新种类的文件：`regress.test.ts` 的一致性测试要求树里每个文件都落在导入、名字、规则或文档之一，否则失败并列出来。
- 比较内核里的对象（文件、inode、进程、租约）只断言布尔值（`assert.ok(a === b)`）：`assert.equal`、`deepEqual` 失败时要把
  两边连同背后的整个内核打印出来，见过一次吃到 13.5 GB 被杀，连哪条失败都看不到。字节按长度加 `Buffer.compare` 比
  （`tests/unit/lease.test.ts` 的 `is`、`bytesAre`）。
- 新机制写完，把它拆掉跑一遍它的测试，确认有一条失败、而且失败得干净；没有就是测试没守住它（租约那一批：评审这样查出四处，改完再查又有五处）。

## 宿主时钟被拨

- 时限、超时、轮询到点、耗时一律按单调时钟（`performance.now()`）算：测试进程、页面、Worker 里都是；Node 与浏览器的定时器本来就是。
  墙上时钟（`Date.now()`、`new Date()`）会被对时拨动、被人调、随休眠走过去，按它算的时限提前到点或永不到点。工作站（WSL）上
  墙上时钟 11-22 约每 34 秒被拨前 1.7–2.0 秒，11-24 约每 32 秒 2.7–3.1 秒，这样的失败出过三回（11-18 一批、下面 bash 的 `time`、
  11-24 两处）。12-01 再量：40 秒里两次，各 2.93 秒，相隔 35 秒；那天预览站的巡览脚本（工作站上的，不在仓库里）用 `Date.now()` 量的“表格”首帧
  四遍里两遍多出 2.9 秒，两种时钟同时量十六遍证实是计时的问题（单调时钟下 1.4–2.5 秒，没有慢的一档），巡览与浏览器检查的脚本改成了单调时钟。
- 真要墙上时钟的（与盒里的钟或宿主的钟比、文件时间、当名字或给人看的时间、存下来要跨过 Service Worker 重启的时间）在那一行
  末尾写 `// wall clock: <为什么>`。`tests/unit/wall-clock.test.ts` 读 `src/`、`tests/`、`scripts/` 的全部代码：没标记的
  `Date.now`（调用或取用；赋值与比较不算）、不带参数的 `new Date`、`Date()` 都算失败，列出文件与行号；注释里的不算。
  跨线程的截止仍用墙上时刻（标明理由）：宿主时钟 `performance.timeOrigin + performance.now()` 在线程之间不一定一致，见下面的数。
- 压测：`H5BOX_CLOCK_STEP=<步长 ms>/<间隔 ms>` 加 `node --import ./scripts/clock-step.ts`，墙上时钟每过一个间隔被拨前一个步长：
  `H5BOX_CLOCK_STEP=3000/2000 node --import ./scripts/clock-step.ts --test tests/integration/syscalls.test.ts`；浏览器步骤（先构建）
  `H5BOX_CLOCK_STEP=10000/500 STEP_FILES=97-display-lock.mjs node --import ./scripts/clock-step.ts tests/e2e/run.mjs`。同一时刻跳的有：
  这个线程、从模块起的 worker_threads（Node 下的内核与进程，`eval` 起的不跑 `--import`）、继承环境的子进程（`node --test` 的），以及
  Playwright 开的每个上下文里的页面与 frame（init script）；页面的 Worker、Service Worker 不跳，单调时钟不动。门槛不跑它
  （`regress:docker` 不传这个变量）；自测 `tests/unit/clock-step.test.ts`。
- 宿主时钟在线程、进程之间不一定一致（工作站，等一次真实的拨动 2.9–3.4 s，前后比较 `performance.timeOrigin + now()`）：Chromium 153 里拨动之后
  才起或才第一次读时钟的 Worker 比页面快整整一个步长（2915 ms、3403 ms），之后载入的跨源 frame、另一个上下文的页面也是；Firefox 155 里同一个
  内容进程的 Worker 与 frame 不变，另一个上下文的页面快 3403 ms；Node 的 worker 线程不变（差 0.9 ms）。所以精简 box 的命令行截止仍是墙上时刻。
  盒里的内核与进程 Worker 在 Chromium 里也受影响，量到之后改了（下一条，[architecture.md](architecture.md) 缺口 19）。
- 盒里怎么量的（11-24，工作站，一个只为量写的程序与步骤，不入库）：页面里起一个 box（页面或 frame），先起一个一直在跑的进程，等页面看到
  `Date.now() - performance.now()` 跳 1 s 以上（真实的拨动），立刻、2 秒后各比一次：进程读 `CLOCK_MONOTONIC` 与内核的 `/proc/uptime`（百分之一秒），
  读 `CLOCK_REALTIME` 与它刚让内核盖了时间的文件；一次起 1、3、8 或 16 个进程（复用的、池里预起的、新起的 Worker 都有），再起 timerfd 的绝对 300 ms
  （两种时钟）量多久到点；每轮两次拨动。改之前 Chromium 153 三轮 10 次拨动（2414–3226 ms）：拨动之后新起的 Worker 里两个时钟都快一次拨动
  （页面 2412–3120 ms，frame 2698–3103 ms），隔着两次拨动起的快 4889–4890 ms，94 个读数；timerfd 的 300 ms 要 2715–3420 ms（26 次）；拨动之前起的
  与一直在跑的 80 个读数相差 −0.3–2.1 ms、单调 ±6 ms（uptime 的粒度）。Firefox 155、WebKit 26.6 各一轮各 4 次拨动，各 76 个读数相差 ±1.2 ms、
  ±5 ms，timerfd 300–327 ms。改之后（同一个量法再记下进程盖之前、之后两次读的 `CLOCK_REALTIME`）：Chromium 一轮 4 次拨动（2128–2592 ms，
  页面与 frame；每次拨动之后一次起 16 个，至少 8 个在新起的 Worker 里），108 个读数都不差：内核盖的时间落在两次读之间，或在外面不到 0.24 ms
  （21 个，都在 16 个同时起时），单调 ±5 ms，timerfd 300–308 ms；WebKit 一轮 4 次拨动 108 个、Firefox 一轮 2 次拨动 54 个读数全在两次读之间，
  timerfd 300–317 ms。页面的 `Date.now()`（进程结束后页面上读）比内核盖的时间晚 −0.6–7 ms，改前改后、三种浏览器一样；只有改之前的两轮里
  拨动后的头一批（内核上一次比着宿主的钟还不到 1 s）晚一次拨动（2475、2688 ms，共 9 个）：盒里的钟还没跟上，缺口 17 原有的、至多 1 s。
  浏览器步骤 `10-clock` 的第二步只在页面载入之后宿主的钟被拨过时跑（`HOST_STEP_WAIT=<秒>` 先等这么久，门槛不传）：
  工作站 Chromium `HOST_STEP_WAIT=40 STEP_FILES=10-clock.mjs`，改之前的树 2 遍都败（新起的 Worker 里 `CLOCK_MONOTONIC` 快 2482、2441 ms，
  `CLOCK_REALTIME` 快 2487、2438 ms），改之后 2 遍都过；不等的话碰不碰得上看运气：先跑 `run.mjs` 自己的步骤再跑它的两遍里，改之前的
  一遍这一步跳过（页面载入以来宿主的钟没被拨过），改之后的一遍跑了、过了。上面与下一条“改之后”的数是在差 50–100 ms 的记下、不再问
  （`apart`）加上之前的树上量的，那一改只管不到 100 ms 的差，这些情形里不起作用；合入前的门槛（按改动）里这一步在 Chromium、Firefox 都跑了
  （页面载入以来宿主的钟被拨了 5180、5181 ms）、都过。
- 代价（工作站，改之前、之后的树轮流，一个 box 里：`clock_gettime` 连读 100 万次三遍，同一个 Worker 接连起 300 个进程，结束用过的 Worker 后
  在新预起的 Worker 里起进程 90 次、按盒子起来以来宿主的钟被拨过没有分两组取中位数；Chromium 4 个 box，Firefox、WebKit 各 3 个）：读一次
  `CLOCK_REALTIME` Chromium 147–168 → 138–166 ns、Firefox 119–153 → 114–137 ns、WebKit 188–197 → 180–195 ns，`CLOCK_MONOTONIC` 128–151 →
  123–148、122–132 → 106–128、89–96 → 83–99 ns（WebKit 另有一遍 2581 ns：那 100 万次中间碰上拨动，它的单调时钟跟着跳，缺口 16）；同一个
  Worker 接连起进程 0.69–1.01 ms，前后一样。新 Worker 头一个进程（中位数）：没拨过钟时 Chromium 3.34、3.23 → 3.28、3.30 ms，Firefox 2.68 →
  2.71 ms，WebKit 4.19 → 4.26 ms；拨过之后 Chromium 3.25、3.25 → 3.58、3.59 ms（这时新 Worker 都要问一次内核），Firefox 2.78 → 2.73 ms，
  WebKit 4.08 → 4.44 ms（各一遍；WebKit 里没有问，这一差算抖动）。问了几次（`boot({ trace: true })` 数 `host_time`，拨动之前、之后各起
  10、20 个新 Worker）：Chromium 0、20 次（每个一次），Firefox、WebKit 0、0 次。
- 换成单调时钟的那一批（11-24）：拨前 10 s/0.5 s 时 `97-display-lock` 3 步、10 s/0.1 s 时 `91-display-shell` 1 步按墙上时钟的时限提前到点
  失败，换了之后同样的拨法这几个文件全过；3 s/2 s 下 `syscalls`、`volume`、`bash` 的集成测试（留着墙上时钟的比较）全过。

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
| 976782b（再加 matplotlib 的字体缓存随镜像带上：`fontCacheEntries`；full） | 1 | 50：668/0 | 861：1108/0 | 398：341/0 | 648：339/0 | 543：335/2 | 212：156/0 | 968 | WebKit：600 个进程；`45-python` 的线程一步（并行没快起来，负载下，没查清，只作记录）。集成慢在排法：那时各道的用时整份替换，上一轮按改动只跑了几个文件，最长的 `wheels.test.ts` 排到了最后（已改成按文件并进，见“命令”的 `--times`） |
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
| e3ca918（不带程序包时 `77-volumes` 用到 BusyBox 的三步跳过并补上它们留给后面的状态；改了的步骤文件也在不带程序包的一道跑；按改动） | 1 | 3：48/0 | — | 14：13/0 | 21：13/0 | — | 5：10/0 | 38 | 无（前一轮 fb7f182 不带程序包的一道败 4 步：三步整个跳过后，后面几步拿不到前三步留下的 box） |
| dd9e71b（frame 的 `allow` 选项：iframe 按嵌入方列出的能力开放指针锁、全屏等，不列时属性与以前相同；按改动） | 1 | 15：229/0 | 745：1144/0 | 660：403/0 | 649：388/0 | — | — | 826 | 无 |
| 87678bd（浏览器能力第一批：指针锁（相对指针与指针约束两个协议）、全屏与键盘锁、`box.persistStorage()`、frame 的 `allow` 认出 undefined；程序包 `apps-g9.tgz`；按改动，等于门槛的全部。第一轮跑在 ad1410d 上：Chromium 410/1（`90-display-page` 的 frame 一步丢键，查清是测试的竞争并改掉）、Firefox 393/2（`56-lite` 的两步，见下面 Firefox 内容进程崩溃一条）；这里记的是改掉之后的一轮；合入的树只比它多文档） | 1 | 12：483/0 | 702：1146/0 | 667：411/0 | 639：395/0 | — | 1：3/0 | 777 | 无 |
| cc584c6（声音，只播放：盒里的 `/dev/dsp` 到页面上的 AudioWorklet、`box.audio`，SDL3 与 FFmpeg 重编出声；拣到浏览器能力第一批之上；程序包换成 `apps-g9-au1.tgz`；full） | 1 | 37：829/0 | 910：1162/0 | 624：415/0 | 837：399/0 | 826：394/1（已知的 `12-worker-reuse` 600 个进程 ENOMEM） | 234：167/0 | 974 | 无（带声音服务的浏览器镜像另跑 `98-audio`：Firefox 7/0、WebKit 7/0，43 s） |
| 198fe8b（输入法与 CJK 字体层：合成器的 `zwp_text_input_v3`、页面上收组字的 textarea、`input()` 的 `text` 与 `preedit`、foot 打开输入法、Noto Sans SC 做成按需的字体层；拣到声音那一批之上；程序包换成 `apps-g10-au1.tgz`；full） | 1 | 49：835/0 | 870：1167/0 | 608：420/0 | 768：403/0 | 962：396/3（已知的 12-worker-reuse 600 个进程 ENOMEM；`43-curl-h2` 的两步各超过 300 s，见“没查清”） | 231：167/0 | 1063 | 无 |
| 5bf85c0（修 foot 丢输入法提交的字：foot 打补丁，序号落后的 `done` 照协议应用；页面不再把同一任务的组字更新合到任务末尾；程序包换成 `apps-g10b.tgz`（只换 `foot.wasm`）；按改动；跑在拣入之前内容相同的树上） | 1 | 3.5：48/0 | 67：62/0 | 101：76/0 | 75：61/0 | 只跑显示与输入法的步骤：36/0 | 1.2：3/0 | 131 | 无（同一份源码换回 `apps-g10-au1.tgz` 只跑显示的集成测试：35 过 1 败，败的就是丢字那条，800 次丢 6 个） |
| b0f136d（浏览器能力第四批：拖入文件、文件夹与文字，带类型的剪贴板与粘贴图片，屏幕常亮；合入时修了页面的输入打断正在放下的拖入；程序包换成 `apps-g11.tgz`（只换 `sdl3-demo.wasm`）；按改动） | 1 | 18：369/0 | 837：1175/0 | 604：431/0 | 732：414/0 | 只跑 90、91 与两个 99：28/1（只作记录，`91-display-shell` 的 frame 一步页面 30 s 没 load） | 1.7：3/0 | 939 | 无 |
| cf514f1（图形界面三期第 1 步：webgpu.h 经命令环到浏览器的 WebGPU，`gpu.webgpu.js` 按需载入，示例 `wgpu-triangle`；程序包换成 `apps-g12e.tgz`（只多 `wgpu-triangle.wasm`）；按改动；跑在拣入之前代码相同的树上，合入的树只多文档） | 1 | 12：229/0 | 718：1176/0 | 690：437/0 | 605：415/0 | 55：62/0（只跑 89–97 与 99 的显示步骤，含 `99-display-webgpu`；只作记录） | 1.2：3/0 | 806 | 无 |
| 619c6d1（三批合起来：WebGPU 第 1 步之后，frame 里嵌入方交给内核的 Blob 由交出它的页面另做一个，与三期第 2 步（几个线程、计算、两个窗口、ImGui 的 WebGPU 版、GL 程序用新源码重编）；程序包换成 `apps-g13b.tgz`；按改动） | 1 | 14：360/0 | 792：1176/0 | 797：444/1；单独复跑 222：445/0 | 632：416/0 | 三期第 2 步那一批自己的一轮只跑显示与 GPU 的步骤：63/0（只作记录） | 1.8：3/0 | 886；复跑 250 | Chromium 的 `95-display-gl` 里 gles3-check 的 vertex-arrays 超过耗时上限（见“没查清”）；此前前两批合起来的 7c64bcc 集成败在 `display-drop` 的第二次放下，三期第 2 步那一批自己的第二轮集成败在 foot 的 WINCH，都登记为没查清 |
| 23b72a3（图形界面三期第 3 步：Rust 的 wgpu 经 gles 后端画，窗口用 winit 的 Wayland；EGL 的配置报告本机可渲染；程序包换成 `apps-g14.tgz`（只多 `wgpu-rs-triangle.wasm`）；按改动） | 1 | 3.7：48/0 | 767：1177/0 | 776：447/0 | 675：418/0 | 这一批自己的一轮只跑显示与 GPU 的步骤：7/0，38 步带原因跳过（Worker 里没有 WebGL 2 与 WebGPU）；新步骤单独再跑：4/0（只作记录） | 1.2：3/0 | 862 | 一次全绿，没有复跑；Firefox 比上一行多的 2 步是新步骤在自己起的 Xvfb 上画的那几项 |
| 7a1e9c0（门槛上三条失败的修复：拖入等 `accept` 与 `set_actions` 都到再放下、foot 的测试等 shell 回到等输入、gles3-check 的 vertex-arrays 只比同一次运行的前后；程序包换成 `apps-g14b.tgz`（= `apps-g14.tgz` 只换 `gles3-check.wasm`）；按改动） | 1 | 12：253/0 | 581：1177/0 | 311：119/0 | 194：92/0 | 没跑（这一批没有 WebKit 的改动） | 1.6：3/0 | 675 | 一次全绿，没有复跑；这一批在自己的树上（82a6550 之上，带只换了 gles3-check 的 `apps-flk2.tgz`）的两轮门槛也全过；日志里 vertex-arrays 一行 Chromium 0.136 对 0.075 µs、Firefox 0.112 对 0.088 µs，都是第一回就过 |
| e1bd3a6（桌面第 1 步：程序的登记与启动、窗口对上程序、外壳的桌面模式、条目与图标进镜像；程序包换成 `apps-dk1.tgz`（= `apps-g14b.tgz` 加 21 个桌面条目与图标文件，原有的逐字节相同）；按改动） | 1 | 16：409/0 | 1011：1185/1；单独复跑 679：1186/0 | 960：452/0 | 819：422/1；单独复跑 532：423/0 | 只跑 `99-display-desktop`：8/0（跳过 33） | 1.5：3/0 | 1127；复跑 752 | 集成：Next.js 的 `next dev --webpack` 有一个请求 30 s 没应答（清单里“测试自己的时限”那一条，第 2 次）；Firefox：`56-lite` 的页面定时器晚了 306 ms（上限 100 ms），没查清（见下面的清单）。这一轮各道比步数相同的前一轮（这一批合入之前的树，相当于 49d6829：集成 803 s、Chromium 803 s、Firefox 671 s、整轮 918 s）慢 20–26%，机器为什么慢没查；两道单独复跑通过，各记一次。合入之前这一批在自己的树上（b249512 之上，同一个程序包）跑过两轮：第一轮只有 Firefox 的 frame 一步败（测试够不着 frame 的文档，改成看像素），第二轮全过 |
| 8f3a273（foot 的图标换成自己画的：脚本、测试与 NOTICE；程序包换成 `apps-dk1b.tgz`（= `apps-dk1.tgz` 只换 `foot.svg`、`foot.png` 两个文件，别的逐字节相同）；按改动，两个浏览器各加 `99-display-desktop`） | 1 | 3.4：33/0 | 11：10/0 | 6.6：13/0（跳过 33） | 7.6：13/0（跳过 35） | 只跑 `99-display-desktop`：8/0（跳过 33） | 没跑（计划里没有） | 38 | 一次全绿，没有复跑。按改动的计划在浏览器里只选了 `88-dist-package`（因为 NOTICE）；程序包里换的是图标，手工给 Chromium、Firefox 各加上画它们的 `99-display-desktop`，WebKit 单独跑这一步。集成里 `desktop.test.ts` 逐字节比对了新程序包里的两个图标文件 |
| fab035b（给 agent 的桌面工具：`box.display` 的仲裁、缩小的截图与操作提示，`h5box/agent` 的三个工具与各家适配，远程通道的 `display` 一组；程序包不变（`apps-dk1b.tgz`）；按改动，各道全选） | 2 | 15：496/0 | 786：1195/0（跳过 2） | 784：455/0 | 642：426/0（跳过 18） | 只跑 `98-agent-desktop`、`99-display-desktop`：11/0（跳过 33；cc616ed 上同样是 11/0） | 1.4：3/0（跳过 26） | 884；第一轮 825 | 第一轮在 cc616ed 上没有全过（单元 16：496/0、集成 720：1194/1、Chromium 716：455/0、Firefox 526：337/4、跳过 7）：Firefox 的 `12-worker-reuse` 内容进程崩溃，连带同一片里 `40-outbound` 两条、那一片余下的没跑（清单里已知的那一条）；集成的 `syscalls.test.ts` 墙上时钟一条与 Firefox 的 `98-agent-desktop`“提示在闲下来之后消失”一条，经过见上文“11-24 又两处”。第二轮在 fab035b 上（= cc616ed 加两处测试的时限）一次全绿，没有单独复跑。合入之前这一批在自己的树上跑过两轮全过（两个程序包各一轮），WebKit 的记录轮 72/0（跳过 41） |
| 5667958（时钟一批：步骤里的时限换成单调时钟、墙上时钟的检查与标记、`clock-step` 压测；agent 的桌面工具拆成 `agent.desktop.js`；两条偶发重查、`98-agent-desktop` 等合成器听到用户的输入；按改动，各道全选） | 1 | 30：927/0 | 708：1195/0（跳过 2） | 754：455/0 | 587：426/0（跳过 18） | 只跑 `98-agent-desktop`、`88-dist-package`：11/0（跳过 33；发布包里的 `agent.js` 载入了 `agent.desktop.js`） | 79：25/0（跳过 37） | 931 | 无。合入之前这一批在自己的树上另跑过三轮（那些提交不在 main 上）：第一轮只有时钟一批，Firefox 425/1，败的是 `98-agent-desktop`“within the quiet time”（新的，见下文这一步那一条的推测与改法）；加上桌面工具的拆分与那一步的改法之后两轮各道全过（整轮 1059 s、905 s） |
| 5b4fca5（桌面第 2 步第一段：网页窗口——`Type=Link` 的条目经 Portal 开在 iframe 里、与 Wayland 的窗口同一个栈、`webwin.js` 按需载入、`attach()` 的 `web.links`；合入时修了 `attach()`、`detach()` 进行中来的询问绕过 `web.links`；按改动：单元 23 个文件、集成 70 个文件，Chromium 与 Firefox 全部步骤，不带程序包的一道 1 个步骤文件） | 1 | 14：522/0（跳过 1） | 706：1195/0（跳过 2） | 749：464/0（跳过 1） | 601：435/0（跳过 21） | 只跑显示的五个步骤文件（`90-display-page`、`91-display-shell`、`98-agent-desktop`、`99-display-desktop`、`99-display-webwin`）：31/0（跳过 34；网页窗口的页面与 frame 各步都过） | 1.2：3/0（跳过 27） | 842 | 无。合入之前这一段在自己的树上另跑过几轮（那些提交不在 main 上），碰上的已知偶发各记在下文那两条里：Firefox 内容进程崩溃 2 次（都在 `12-worker-reuse` 的 600 个进程一步）、Chromium 浏览器进程退出 1 次（`77-volumes` 的一步） |
| b121334（进程 Worker 的宿主时钟对到内核的：宿主的钟被拨之后起的进程不再比内核快，缺口 19；按改动：单元 21 个文件、集成 70 个文件，Chromium 与 Firefox 全部步骤，不带程序包的一道 1 个步骤文件） | 1 | 12：295/0 | 736：1196/0（跳过 2） | 768：465/0（跳过 1） | 604：436/0（跳过 21） | 只跑 `run.mjs`、`10-clock`、`12-worker-reuse`：37/1（跳过 1：`10-clock` 的新一步，页面载入以来宿主的钟没被拨；败的是已知的“WebKit：600 个进程”） | 14：4/0（跳过 27，含 `10-clock` 的新一步） | 857 | 无。`10-clock` 的新一步在 Chromium、Firefox 都跑了（页面载入以来宿主的钟被拨过）、都过。合入之前这一段在自己的树上另跑过两轮（那些提交不在 main 上），集成各败 1 条：`agent.test.ts` 的 bash “stopping a command” 等不到 `last words`（清单之外，记在下文“没查清（集成）”）、`display.test.ts` 的 foot 输入法 “commits Chinese text…”（下文原有的一条，门槛的负载下头一次见；单独复跑集成一道 1196 个全过） |
| 7e89502（桌面第 2 步第二段：用户正在操作时 agent 起的程序的新窗口不拿键盘、不盖住用户在用的窗口，开出来没有键盘的网页窗口载入完才显示、页面自己抢的键盘收回屏幕，精简 box 的 `box.display` 换成桩；应用包的原型与设计稿；按改动：单元 22 个文件、集成 70 个文件，Chromium 与 Firefox 全部步骤，不带程序包的一道 1 个步骤文件） | 1 | 15：522/0（跳过 1） | 749：1198/0（跳过 2） | 789：469/0（跳过 1） | 643：440/0（跳过 22） | 只跑显示的 17 个步骤文件（`89-display` 到 `99-display-wgpu-rs`，含 `98-agent-desktop`、`99-display-webwin`）：85/0（跳过 42），71 s | 1.3：3/0（跳过 27） | 862 | 无。合入之前这一段在自己的树上另跑过三轮（那些提交不在 main 上，数与归类在 [desktop.md](desktop.md)“第 2 步第二段的工作站门槛”）：前两轮败在这一段自己的新步骤上（产品的问题，已修），第三轮 Firefox 碰上已知的内容进程崩溃、单独复跑通过；WebKit 的记录轮里 `99-display-webwin` 的 `page.goto` 超时 1 次（下文“没查清（WebKit，只作记录）”） |
| d74db3d（应用包第 1 步：登记 `~/.local/share/h5box/apps`、`/usr/share/h5box/apps` 里的包，Portal 从盒里的文件给（`/__portal__/<盒>/app/<id>/`），`launch()` 在网页窗口里开、过 `web.links`；门槛跑在合入之前同一份代码上，与 d74db3d 只差 bf1f88e 改的两份文档；按改动：单元 22 个文件、集成 70 个文件，Chromium 与 Firefox 全部步骤，不带程序包的一道 1 个步骤文件） | 1 | 15：527/0（跳过 1） | 760：1201/0（跳过 2） | 792：471/0（跳过 2） | 696：443/0（跳过 23） | 只跑显示的 18 个步骤文件（`89-display` 到 `99-display-wgpu-rs`，含 `98-agent-desktop`、`99-display-webwin`、`99-display-packages`）：88/0（跳过 42），73 s | 4.0：6/0（跳过 26） | 873 | 无。合入之前这一批在自己的树上另跑过两轮整轮：一轮全绿；一轮集成败 1（`shell.test.ts` 的 ps）、WebKit 的记录轮 `92-display-foot` 败 1，两条都已记在下文 |
| bd76b84（应用包第 1 步与网页窗口输入三处合起来：按着鼠标时 iframe 不接指针事件、落到窗口元素上的按下给页面键盘、键盘在嵌入方的元素上时盒里的页面拿不走；两批各自合入之前的门槛见上一行与 [desktop.md](desktop.md)；按改动：单元 23 个文件、集成 70 个文件，Chromium 与 Firefox 全部步骤，不带程序包的一道 2 个步骤文件） | 1 | 16：550/0（跳过 1） | 871：1201/0（跳过 2） | 881：476/0（跳过 1） | 765：447/0（跳过 25） | 只跑显示的 18 个步骤文件：90/2（跳过 42），74 s；败的两步都是 frame 模式下 `page.goto` 等嵌入方的页面 load 30 s 超时（`99-display-drop`、`94-display-lvgl`），下文已知的那一类 | 4.8：6/0（跳过 27） | 990 | 无 |
| a4a2590（任务栏的启动器按钮成正方形、图标居中，桌面那一步多查按钮是正方形、图标在正中；按改动：单元 3 个文件、集成 1 个文件，Chromium 与 Firefox 各 20 个步骤文件，不带程序包的一道 1 个步骤文件） | 1 | 4.5：52/0 | 4.6：1/0 | 194：131/0（跳过 34） | 111：104/0（跳过 58） | 只跑桌面那一个步骤文件：8/0（跳过 33），10 s | 1.4：3/0（跳过 27） | 233 | 无 |
| 070b214（v0.5.0 定版的树：frame 的通道只服务 frame 自己要调的方法、源码附件只略去第一类、发布件带 `LICENSES/`、版本号 0.5.0；整套） | 1 | 42：967/0（跳过 1） | 990：1202/1（跳过 2）；单跑 11 路两次各 1202/1，按 3 路单跑 559：1203/0（跳过 2） | 791：477/0（跳过 1） | 987：448/0（跳过 25） | 只作记录：75 个步骤文件跑完 74 个，败 2 条（worker 复用 600 个进程；`fd` 的 `-x`/`-X`，那一片随后卡住，到 1 小时时限被停） | 245：171/0（跳过 18） | 3903 | 集成：整套里 bash 会话中止后多一个换行（新，已列）；单跑 11 路时两次都是 worker 的 BroadcastChannel（已列） |
| 875eca2（BusyBox 打开 Unicode 的三项，`ls` 与交互 shell 不再把中文显示成 `?`；程序包换成 `apps-bbu.tgz`（= `apps-dk1b.tgz` 只换 `busybox.wasm`）；按 `affected` 的计划加跑 `userland`、`rootfs` 两个集成文件与 `46-userland`） | 1 | 3：37/0 | 20：247/0 | 11：43/0（跳过 33） | 12：43/0（跳过 33） | 没跑 | 没跑 | 41 | 无 |
| 5a0deae（eframe 0.37 的 `egui-glow-demo`、`egui-wgpu-demo` 与 rustix 0.38、epoll 的补丁；程序包换成 `apps-egui.tgz`（= `apps-bbu.tgz` 加两个示例的 6 个文件）；按 `affected` 的计划经 `--plan-file` 加跑 egui 的 Node 与浏览器文件，结果在 `egui-affected-1126-090430`；`rustix-check`、rg、fd、`wgpu-rs-triangle` 用改过的脚本重编，链接产物逐字节相同，后三个预处理后与程序包里的一致） | 1 | 6.4：52/0 | 1139：1207/0（跳过 2） | 888：485/0（跳过 1） | 1049：456/0（跳过 25） | 只记录 egui 那个步骤文件：4/0（跳过 33），6.5 s | 1.8：3/0（跳过 27） | 1296 | 无 |
| 8efdb1a（合入 egui 的树：5a0deae 之后的 a929273、915eaa3、8efdb1a 只改文档、`NOTICE` 与发版附件的模板；按改动选到的 4 个文件，程序包 `apps-egui.tgz`） | 没跑 | 3.5：35/0 | 3.9：1/0 | 4.2：8/0（跳过 33） | 5.6：8/0（跳过 33） | 没跑 | 没跑 | 29 | 无 |
| af1c53d（合入 wgpu 自定义后端 h5box-wgpu：82e8dfa 把它合到 main 的 3f4caa1 上，`static-dl.sh` 改成 wgpu 与 egui 两个构建共用的函数；af1c53d 改正 `99-display-wgpu-rs` 的两处正则；程序包换成 `apps-wgrs.tgz`（= `apps-egui.tgz` 加 `wgpu-rs-*` 三个新程序、换 `wgpu-rs-triangle`；egui 两个示例逐字节不变，桌面条目与图标改成 LF）；按 `affected` 的计划经 `--plan-file`：单元 4 个文件、集成全部、Chromium 与 Firefox 全部步骤、不带程序包的一道 1 个步骤文件；第一轮跑在 82e8dfa 上，合入的树比它多那处测试的改正与文档） | 1 | 4.7：71/0 | 803：1210/0（跳过 2） | 875：490/0（跳过 1） | 第一轮 760：455/3（跳过 24）；改正后 474：359/1（跳过 17）；单独复跑 279：458/0（跳过 25） | 没跑 | 1.2：3/0（跳过 27） | 971；改正后 529；复跑 318 | 第一轮 Firefox 3 处：`99-display-wgpu-rs` 没有 adapter、退回 GL 两步的正则漏了 libwebgpu 的 “no GPU here”（测试写窄了，af1c53d 改正）；`99-display-webwin` frame 模式打字一步少一个键（下文那一条的第 2 次）。改正后的一轮 Firefox 在 `12-worker-reuse` 碰上内容进程崩溃（下文那一条），那一片余下的没跑，单独复跑这一道 458 步全过。改正后 Chromium 与不带程序包的一道只跑 `99-display-wgpu-rs`：10/0（跳过 33）、3/0（跳过 27）；另单跑这一步量空闲时的数（webgpu.md“Rust：wgpu”） |
| 49fb317（合入 eframe 走 h5box-wgpu：7dc4402 把它合到 main 的 119329d 上，49fb317 给 `99-display-egui` 的两处正则补上 libwebgpu 的 “no GPU here”；程序包换成 `apps-egwg.tgz`（= `apps-wgrs.tgz` 加 `egui-webgpu-demo`、`egui-webgpu-gl-demo` 与它们的桌面条目、图标 6 个文件；同一次编出的 glow、wgpu 两版逐字节不变）；按 `affected` 的计划经 `--plan-file`：单元 3 个文件、集成全部、Chromium 与 Firefox 全部步骤、不带程序包的一道 1 个步骤文件） | 1 | 4.4：52/0 | 997：1212/0（跳过 2） | 968：503/0（跳过 1） | 774：463/0（跳过 25） | 没跑 | 1.4：3/0（跳过 27） | 1125 | 无。WebGPU 两版在带开关的 Chromium 153 里页面与 frame 都画对、读回对，按键、组字、剪贴板、缩放、关窗、静止不重画都过；不带开关的 Chromium 与 Firefox 里 `egui-webgpu-demo` 说明原因、退出 3，`egui-webgpu-gl-demo` 退回 GL，页面与 frame 都过 |
| 6f3da62（合入 WordCraft 第一部分：合成器的 `ext_data_control_v1` 与 wl-copy、wl-paste；cd2466d 把它合了 119329d 之后的 f05b004 合到 main 的 33e93d0 上，6f3da62 把源码附件的补丁目录改成 cd2466d；程序包换成 `apps-clip.tgz`（= `apps-egwg.tgz` 加 `wl-copy.wasm`、`wl-paste.wasm`）；按 `affected` 的计划经 `--plan-file`：单元 8 个文件、集成全部、Chromium 与 Firefox 全部步骤、不带程序包的一道 2 个步骤文件） | 1 | 12：284/0（跳过 1） | 889：1215/0（跳过 2） | 第一轮 852：501/4（跳过 1）；单独复跑 536：504/0（跳过 2） | 第一轮 726：388/1（跳过 25）；单独复跑 468：464/0（跳过 26） | 没跑 | 1.5：3/0（跳过 28） | 1029；复跑 593 | 第一轮两条已知偶发（下文）：Chromium 在 `77-volumes` 浏览器整个退出，同一分片后面 3 步跟着败；Firefox 在 `72-webcodecs` 内容进程崩溃，那一片余下的没跑。两道一起单独复跑全过，`99-display-data-control` 两家都过。合入之前在它自己的分支上跑过三轮：e8483a1 按 `affected`（程序包 `apps-egui-data-control-cmsg.tgz`）全过；586d6fe 复验桌面条目与剪贴板全过；f05b004（合了 119329d）一轮 Firefox 碰上 `99-display-webwin` 的偶发，单独复跑通过 |
| f13c667（WordCraft 第二、三部分，底包 `apps-clip.tgz` 加两个程序、桌面条目、图标与办公字体层。按 `affected` 计划经 `--plan-file` 加跑 WordCraft、镜像、data-control 与 egui 相关文件。结果 `wordcraft-final-f13c667-1127-034938`） | 1 | 4.9：60/0 | 974：1219/0（跳过 2） | 842：507/0（跳过 1） | 963：467/0（跳过 25） | 11：7/0（跳过 34，只作记录） | 2.1：3/0（跳过 27） | 1002 | 无。此前候选树 c0f1659 的字体依赖被覆盖，桌面条目的 `env` 在 toolbox 下无法执行程序，粘贴测试也没有等到文档变更。修复后完整重跑本计划 |
| 92fab47（合入镜像缓存与门槛偶发的修正：69a2bb2 把那条分支的 78af69d 合到 main 的 61dab6f 上——没给摘要时镜像的头与索引每次向服务器要、经浏览器的 HTTP 缓存重验，agent 中止命令时的输出归属，bash 的 `wait_for` 补丁；2da3268 把源码附件的补丁目录改成 4ea7cdc；92fab47 改正重载一步对小镜像的期望；程序包换成 `apps-bsig.tgz`（= `apps-clip.tgz` 只换 `bash.wasm`）；按 `affected` 的计划经 `--plan-file`：单元 21 个文件、集成 72 个文件、Chromium 与 Firefox 全部步骤、不带程序包的一道 2 个步骤文件） | 1 | 21：417/0 | 851：1217/0（跳过 2） | 第一轮 945：498/7（跳过 1）；92fab47 单独复跑 251：505/0（跳过 1） | 第一轮 782：464/1（跳过 24）；2da3268 单独复跑 298：464/0（跳过 26） | 没跑 | 第一轮 10：30/1；92fab47 复跑 9.5：31/0 | 1062；复跑 343、302 | 第一轮两条已知偶发（下文）：Chromium 在 `76-localdir` 浏览器整个退出，同一分片后面 6 步跟着败；Firefox 在 `99-display-webwin` 的 frame 打字少了 1 个键。不带程序包的一道败在重载一步：那个镜像 247,812 字节，比第一次读的 256 KiB 小，Chromium 的缓存只重验文件有的部分（`bytes=0-247811`），测试写死了 `bytes=0-262143`，92fab47 改成按镜像大小算（本机改前败、改后过）。Firefox 155 上重载时头和索引整份重下（206，262 144 字节） |
| a493740（合入 WordCraft 第二、三部分：dbf0d36 把 WordCraft 分支的 231971e 合到 main 的 0280c9b 上，a493740 把源码附件的补丁目录改成 dbf0d36；程序包换成 `apps-wcb.tgz`（= `apps-wordcraft.tgz` 只换 `bash.wasm`）；按 `affected` 的计划经 `--plan-file`：单元 4 个文件、集成 73 个文件、Chromium 与 Firefox 全部步骤、不带程序包的一道 1 个步骤文件） | 1 | 4.2：60/0 | 796：1221/0（跳过 2） | 第一轮 898：506/1（跳过 1）；单独复跑 567：507/0（跳过 1） | 第一轮 716：466/1（跳过 24）；单独复跑 468：467/0（跳过 25） | 没跑 | 1.4：3/0（跳过 27） | 1010；复跑 635 | 第一轮 Firefox 碰上 `99-display-webwin` 的已知偶发；Chromium 败在 `92-display-foot` 的 frame 模式最后一步，新记一条（下文）。两道一起单独复跑全过，`99-display-wordcraft` 两家都过。WordCraft 分支上 f13c667 的一轮见上上一行 |
| ccb7e35（合入 Node 宿主进程 Worker 提速：宿主擦除一次类型、新 Worker 经 load 钩子取现成的 JS，宿主的堆参数盖过上限时警告；程序包 `apps-wcb.tgz`；按 `affected` 的计划经 `--plan-file`：单元 8 个文件、集成 73 个文件、Chromium 与 Firefox 各 19 个步骤文件） | 1 | 12：179/0 | 593：1221/0（跳过 2） | 385：138/0（跳过 34） | 230：104/0（跳过 50） | 没跑 | 没跑 | 685 | 一轮全过。集成一道 593 s，前两轮同样 73 个文件左右是 796、851 s |
| 35be12d（wali-musl 的 `syscall()` 不带 fork：镜像 sc1，wgpu-rs、eframe 示例与 WordCraft 在 sc1 上重编、不再过 Asyncify，WordCraft 起子进程的四处关掉；程序包换成 `apps-sc1.tgz`（= `apps-wcb.tgz` 只换 10 个程序）；计划：单元 1 个文件、集成、Chromium 与 Firefox 全部） | 1 | 4.6：35/0 | 808：1221/0（跳过 2） | 986：507/0（跳过 1） | 824：467/0（跳过 25） | 没跑 | 没跑 | 1092 | 一轮全过 |
| 3f95f7a（合入盒里 Node.js 起线程提速：原生库挪进 `node.jsexe` 的数据段，Node 宿主上运行时与内置模块用宿主留的 V8 代码；程序包 `apps-wcb.tgz`；按 `affected` 的计划经 `--plan-file`：单元 15 个文件、集成 74 个文件、Chromium 与 Firefox 全部步骤。第一次按 11-27 的分工跑：类型检查、单元、集成、Chromium 在 4 核的云端容器，Firefox 在工作站） | 1 | 15：228/0 | 1200：1219/0（跳过 2） | 872：505/0（跳过 3） | 304：467/0（跳过 25，工作站 8 片） | 没跑 | 不在计划里 | 容器 1200 + 872 先后跑；工作站 348 | 全过。容器第一遍不算：本地回归不编 `node.jsexe`，Node 运行时几十组测试被跳过，容器的 `NODE_OPTIONS` 带 `--max-old-space-size`，新加的堆参数警告进了内核日志，13 例查日志的显示测试因此败；手工编出 `node.jsexe`、去掉这个参数重跑全过（这两处现在回归自己做，见“和工作站一样”）。原生库的 6 个单元文件带真库另跑 43/0 |
| 5a75851（合入 wali-musl 的 `syscall()` 不带 fork：把工作站上 wali-syscall-nofork 分支的 cb41d2c 合到 main 的 775a652 上；程序包换成 `apps-sc1.tgz`（= `apps-wcb.tgz` 只换 wgpu-rs、eframe 示例、WordCraft 共 10 个程序，逐个核对过）；按改动计划什么都不选（只改了工具链、发版模板与文档），手工加跑用到这 10 个程序的：集成 `wgpu-rs`、`egui`、`wordcraft`、`rootfs` 4 个文件，两家浏览器各 `99-display-wgpu-rs`、`99-display-egui`、`99-display-wordcraft` 3 个步骤文件。集成与 Chromium 在云端容器，Firefox 在工作站） | 没跑 | 没跑 | 31：36/0 | 77：33/0（其余步骤不在计划里） | 32：22/0（同左） | 没跑 | 没跑 | 容器 108；工作站 54 | 全过。分支在合入之前已在自己的树 35be12d 上跑过整套（上上一行）。手写的计划起先少了每个文件的 `why`，两边一开跑就退出，补上后重跑 |
| 7002b50（合入 frame 模式键盘交接在负载下丢键的修复：帮手分支的 b4b0747；同源网页窗口的页面没键盘时根元素设 `inert`，嵌入方一侧的纪元号，Chromium 的两种乱序；程序包 `apps-sc1.tgz`；按 `affected` 的计划：单元 14 个文件、集成 74 个文件、Chromium 与 Firefox 全部步骤。类型检查、单元、集成、Chromium 在云端容器，Firefox 在工作站） | 1.9：1/0 | 24：287/0 | 1254：1218/1（跳过 2） | 851：505/0（跳过 3） | 321：466/0（跳过 26，工作站 8 片） | 没跑 | 不在计划里 | 容器 851 + 1254 先后跑；工作站 338 | 集成败 1：`nodejs-codecache.test.ts` 读早了（测试自己的竞争，偶发清单），修在 78b84df，下一行跑过。原来偶发的两步都过：Firefox frame 模式 38 个键全进输入框。工作站的第一次带了它不认的 `--shards`，没跑就退出 |
| 78b84df（合入 WordCraft 缺字体提示关掉后打不了字的修复：wordcraft-reopen-input-sc1 的 9a9458d（合并提交 f0cc2bd），craft-libs 关对话框那一帧把层标为退出；程序包换成 `apps-sc1f.tgz`（= `apps-sc1.tgz` 只换 `wordcraft.wasm`，逐个核对过）；加上代码缓存测试的修复。按改动的计划：类型检查、单元 2 个文件，两家浏览器与不带程序包的 `99-display-wordcraft`；手工加跑用到 WordCraft 的集成 `rootfs`、`wordcraft`，连同修好的 `nodejs-codecache` 共 3 个文件。Firefox 在工作站跑的是 f0cc2bd，只少那个测试修复，浏览器不用它） | 2.1：1/0 | 7.4：37/0 | 35：29/0 | 30：6/0（跳过 33） | 16：6/0（跳过 33，工作站） | 没跑 | 2.6：3/0（跳过 27） | 容器 97；工作站 33 | 全过 |
| fda378d（合入回归脚本选得准、本地与工作站一致：队友分支的 436156a（合并提交 47ba498），加上本地也先取夹具（fda378d）；按改动：类型检查、单元 3 个文件、集成 `pack-dist`；云端容器带着宿主的 `--max-old-space-size=8192` 跑，回归自己去掉。另照一份对照计划（改 `fs.ts` 与 `spin.wasm`：单元 6、集成 28、Chromium 22 个文件）在云端容器与真工作站各跑一次，见“和工作站一样”） | 4.8：1/0 | 9.1：66/0 | 25：1/0 | 不在计划里 | 不在计划里 | 没跑 | 不在计划里 | 容器约 40 | 全过。对照：工作站单元 113、集成 371、Chromium 127 全过；容器少的 4 项是没取过夹具跳过的，取了之后都过，别的逐道一样。fda378d 自己的类型检查 1/0、单元 66/0 |
| 954da49（合入只改显示时集成一道只选开了显示的测试：队友分支的 94aa027、d422309，`LAZY_IMPORTS` 一条；按改动：类型检查、单元 3 个文件） | 2.3：1/0 | 8.6：68/0 | 不在计划里 | 不在计划里 | 不在计划里 | 没跑 | 不在计划里 | 容器约 30 | 全过。本机（程序包 `apps-sc1f.tgz`）照只改 `src/display/display.ts` 算的计划，集成一道正好是 9 个文件；运行时核对与回放见“选择的规则” |
| 23ce943（合入盒里 Node.js 的 9 个绑定模块第一次用到才编译：`src/nodejs/lazy.ts` 的 `LAZY_MODULES`，构建把它们放进数据段；其后的 f76a855 只改一个单元测试（`node.jsexe` 的输入清单也核对按需编译的模块）；按 `affected` 的计划：单元 9 个文件、集成 72 个文件、Chromium 18 个步骤文件。类型检查、单元、集成、Chromium 在云端容器，Firefox 在工作站） | 3.2：1/0（f76a855） | 10：113/0（f76a855） | 1240：1217/0（跳过 2） | 294：96/0（跳过 33） | 94/0（跳过 33，工作站，Firefox 155.0） | 没跑 | 不在计划里 | 容器 1240 + 294 先后跑 | 全过。23ce943 上单元败 1：`regress-docker.test.ts` 核对 `node.jsexe` 的输入清单时只打了 `main.ts`，没算按需编译的模块用到的文件，f76a855 修正后类型检查、单元在 f76a855 上重跑全过 |
| 48ffa5e（合入测试减肥：test-diet 的 4984668，测试镜像不压缩并按条目与镜像制作器的导入图缓存、浏览器按 `browser` 字段留代表用例、跑数出门槛、压测减量；其后缓存目录的上限与清理、mount-grants 与 localdir 宿主 git 关掉自动维护；合了 main 的 3a25575。按 `affected` 的计划：各道全部、不带程序包 46 个步骤文件；类型检查在云端容器，其余在工作站；合入的树只比它多缓存默认上限改成 2 GiB 与文档） | 2.2：1/0 | 30：1011/0（跳过 1） | 573：1229/0（跳过 2） | 458：388/0（跳过 1，Chromium 153.0.8010.12） | 305：259/1（跳过 19，Firefox 155.0）；单独复跑 154：351/0（跳过 25） | 没跑 | 98：80/0（跳过 18） | 工作站 682；复跑 185 | Firefox：内容进程崩在 `12-worker-reuse` 一步（`Target crashed`，已知偶发，见下），那一分片余下的没跑；单独复跑这一道全过。前一轮 2472b7e 败 4 项都由缓存清理引起（命中改了 mtime 使 `serve.mjs` 的 ETag 变了、超限删了正被读的 wheels 镜像、墙上时间未注明、一行以 `fs` 结尾被当成测试程序名），48ffa5e 修正 |
| adfa2a9（文件管理器分支合 main 的 bdd1aed 之后：页面改动由 VFS 按不持有授予拒绝、`files.write` 的 `exclusive`、内置包带 `LICENSES.txt`、frame 默认放行下载、测试镜像缓存的 `packages`、Portal 路由不把 blob: 下载当导航；按 `affected` 的计划：各道全部、不带程序包 1 个步骤文件；类型检查在云端容器，其余在工作站） | 2.4：1/0 | 30：1036/0（跳过 1） | 618：1243/0（跳过 2） | 512：390/0（跳过 2，Chromium 153.0.8010.12） | 394：354/0（跳过 26，Firefox 155.0） | 没跑 | 14：6/0（跳过 26） | 工作站 723 | 无。前一轮 a1369d2 的 Firefox 败 1：页面模式 `99-display-files` 等不到下载，单独复跑同样；诊断复跑查明 Portal 路由的 `own()` 把 blob: 地址当成本服务器的（Firefox 155 下载链接的 navigate 事件没有 `downloadRequest`），iframe 被导航到那个 blob，5bc7c8e 修正 |
| 5d25c88（合入盒内 C 编译器的探索：`wasm_web_api` 补齐流式编译，原型不接进构建；Rolldown 绑定 panic 的查因报告，vite 的 5 份夹具升到 Vite 8.4.0（绑定 1.3.4），离线 `npm ci` 用的缓存跟着夹具的 lockfile 走；合了 main 的 e0b9088（文件管理器）。按 `affected` 的计划：单元 3 个文件、集成 24 个，Chromium 与 Firefox 各 15 个步骤文件，不带程序包 2 个；类型检查在云端容器，其余在工作站） | 2.3：1/0 | 5.4：68/0 | 183：323/0（跳过 1） | 110：81/0（跳过 33，Chromium 153.0.8010.12） | 85：79/0（跳过 33，Firefox 155.0） | 没跑 | 6.7：10/0（跳过 29） | 工作站 224 | 前一轮 d66cbeb 败 7 项（集成 3、两个浏览器各 2），都由夹具升级引起：离线 `npm ci` 的缓存只在没有时才填，工作站留着的旧缓存里没有 vite 8.4.0（`ENOTCACHED`），5d25c88 修正。另在工作站压测盒里的 vite 构建（报告的大工程 1500 个模块，6 个盒子各 5 次，与集成一道的 24 个文件 11 路同时跑）：30 次全部成功，panic 0 次 |
| bb54403（合入 Node 测试集 fs 道：`compat/node-fs` 的 10 个提交（procfs 与已删目录里建东西报 `ENOENT`，fs 绑定补全：cp 一族、文件型 Blob、readdir 递归、watchFile、活跃句柄、FSReqCallback 延迟执行），审查时加的定时器 `getLibuvNow` 与 Blob 变更检测两处修复，合了 main 的 f254ab4；按 `affected` 的计划：单元 17 个文件、集成 79 个，Chromium 与 Firefox 全部步骤；不带程序包的一道计划里没有（只给 `--lane` 时 regress:docker 报 `Cannot read properties of undefined (reading 'i')`），另在 70790a5 上照 e2e:chromium 的条目手加一条单跑；类型检查在云端容器，其余在工作站） | 2：1/0 | 12：283/1 | 614：1257/0（跳过 2） | 507：390/1（跳过 1，Chromium 153.0.8010.12） | 389：355/0（跳过 25，Firefox 155.0） | 没跑 | 189：151/0（跳过 21，70790a5） | 工作站 706 | 单元：新加的 `nodejs-timers.test.ts` 读 `Date.now` 的行没注明（`wall-clock.test.ts`），9c45ea6 补上。Chromium：`46-wheels` 读镜像里的 `matplotlib/axes/_base.py` 得 `EIO` 1 次（这一批不碰镜像与浏览器一侧；2472b7e 那轮 Firefox 也有同一步与另一步的镜像 `EIO`），9c45ea6 上按计划单跑这一步与上面两个文件：单元 2/0、集成 1/0、Chromium 6/0（跳过 33）；查清是测试镜像缓存的两处竞争，已修（见下文偶发清单“测试设施的竞争”） |
| 009fec0（合入 npm 负载的 pm 道：`compat/npm-pm` 的 8 个提交（Hash 摘要缓存、无 `#!` 脚本经 `/bin/sh`、包作用域停在 node_modules、ES 模块替身与 pnpm 12 的 `@pnpm/wasm`、PnP 下的 lightningcss、直连后端多地址轮转（待定）），合了 main 的 957f920（copyFile 以 main 的为准），审查时精简 `nodejs-pm.test.ts`（208 → 85 s，门槛里 133 s）；按 `affected` 的计划：单元 12 个文件、集成 80 个，Chromium 与 Firefox 全部步骤，计划里没有不带程序包的一道；类型检查在云端容器，其余在工作站） | 本机：过 | 15：233/0 | 669：1266/0（跳过 2） | 538：390/0（跳过 2，Chromium 153.0.8010.12） | 421：355/0（跳过 25，Firefox 155.0） | 没跑 | 没跑 | 工作站 776 | 无。直连后端多地址轮转在门槛之后撤回（ce1ae68，两个文件回到与 main 相同；工作站一个名字一个地址，这轮本也走不到轮转） |
| 2331ec0（合入 Playwright ≥ 1.65 误判跨进程 iframe 崩溃的绕法：4cebc4d 合了 main 的 4c0506d，2331ec0 给 `55-frame` 崩溃一步补上页面异常的原文、文档措辞与证据对齐；按 `affected` 的计划：单元 2 个文件，Chromium、Firefox、不带程序包各 `55-frame`；类型检查在云端容器，其余在工作站。云端容器（Playwright 1.63.0、Chromium 153）另单跑 `55-frame` 15/0（跳过 26）与 `browser-quirks.mjs` 新加的一条（照旧误发 `crash`、`page.evaluate()` 得 2）；把崩溃对象换成嵌入页面自己时这一步当即失败） | 云端：1/0 | 4.9：52/0 | 不在计划里 | 56：15/0（跳过 33，Chromium 153.0.8010.12） | 40：15/0（跳过 33，Firefox 155.0；崩溃一步只在 Chromium） | 没跑 | 55：15/0（跳过 26） | 工作站 139 | 无 |
| dbf5b77（合入 CPython 测试集 fs 道：`compat/python-fs` 的 10 个提交（FICLONE 一族、AF_UNIX 路径、PEP 383 文件名、readv/writev 的 IOV_MAX、msync、xattr、sched 亲和性、`SEEK_DATA`/`SEEK_HOLE`、`splice`），审查时加的 `splice` 不丢输入管道、名字的其余出口（inotify、`/proc`、宿主目录、`installTree`、`mkimage`、盒里 Node 的 fs 绑定）与 `removexattr` 三处修复，合了 main 的 0631a8d（含 npm 负载的 pm 道）；按 `affected` 的计划：单元 43 个文件、集成 81 个文件、Chromium 与 Firefox 全部；计划里没有不带程序包的一道） | 本机：过 | 19：716/0 | 658：1281/0（跳过 2） | 549：391/0（跳过 1，Chromium 153.0.8010.12） | 433：355/0（跳过 25，Firefox 155.0） | 没跑 | 不在计划里 | 工作站 756 | 无 |
| 1bf7458（合入 GridCraft：`gridcraft-port` 的 9 个提交（作者栏改过）、工作站实编后改通的测试、发版输入与文档，合了 main 的 83cfba6；程序包 `apps-sc1g.tgz`（= sc1f 加 GridCraft 4 个文件）；按 `affected` 的计划：单元 4 个文件、集成 5 个，Chromium、Firefox 各 5 个步骤文件，不带程序包的一道 1 个；类型检查在云端容器，其余在工作站） | 本机：过 | 6：76/0 | 66：124/0 | 57：35/0（跳过 33，Chromium 153.0.8010.12） | 45：26/0（跳过 34，Firefox 155.0） | 没跑 | 2：3/0（跳过 27） | 工作站 96 | 无。合 83cfba6 之前的 9a107c4 那轮 Chromium 败 1：选择框面板列出目录后长高，点在了下移前的位置（测试一侧，62d1ec9 修，62d1ec9 那轮全过） |
| babadc0（合入 GPU 窗口截图的两段时限：分支的 982a6a3（Worker 发 `capturing` 后读回另等至多 10 s，等帧仍 1 s）经 da525c0 合了 main 的 83cfba6，7f692b5 读回超时时内核日志说明、补会话关闭时的两条单元测试，babadc0 文档；撤掉修复时 3 条新单元测试都败；本机 1 个核（`taskset -c 0`）跑 `99-display-webgpu-apps`，修之前 2 轮里 3 步截到 #202020，修之后 3 轮全过；按 `affected` 的计划：单元 11 个文件、集成 81 个文件、Chromium 与 Firefox 全部，计划里没有不带程序包的一道；程序包 `apps-sc1g.tgz`） | 本机：过 | 13：271/0 | 672：1282/0（跳过 2） | 524：390/0（跳过 2，Chromium 153.0.8010.12） | 420：354/0（跳过 26，Firefox 155.0） | 没跑 | 不在计划里 | 工作站 775 | 无 |
| 660e619（合入 Node 测试集 misc 道：`compat/node-misc` 的 14 个提交，审查时加的事件循环阶段回调、Promise 只追踪 lib/ 的、`vm.Script` 编译不执行、amaro 放进 `node.jsexe` 尾段、block_list 与 webstorage 按需编译五处修正，合了 main 的 a5211bd 与 63a3f40；按 `affected` 的计划：单元 29 个文件、集成 88 个文件、Chromium 与 Firefox 全部，计划里没有不带程序包的一道；程序包 `apps-sc1g.tgz`） | 本机：过 | 15：455/0 | 634：1316/0（跳过 2） | 502：392/0（跳过 2，Chromium 153.0.8010.12） | 第一轮 365：281/1（跳过 25）；单独复跑 234：355/2（跳过 25）；两条再单跑 16：39/0（Firefox 155.0） | 没跑 | 不在计划里 | 工作站 740；复跑 279、35 | 第一轮 Firefox 在 `72-webcodecs` 内容进程崩溃（`Target crashed`，已知偶发），那一片余下的没跑；单独复跑这一道 败 2 条：启动时按区间下载镜像那一步多了一段区间（`bytes=1317558-1423813`）、`99-display-wordcraft` 等不到文档画出来，两条再单跑都过，这一批不碰镜像与显示；新加的 6 个集成文件合计约 32 s（4 路） |
| c417c94（exehead 分支：全局 Proxy 的外形一例、node-misc 的下载实测数；按 `affected` 的计划：单元 2 个文件、集成 1 个，计划里没有浏览器的道；程序包 `apps-sc1g.tgz`） | 本机：过 | 3.9：52/0 | 2.0：6/0 | 不在计划里 | 不在计划里 | 没跑 | 不在计划里 | 工作站 22 | 无。先在 02cf84a 上跑过一轮（多一处改启动时镜像请求次数断言的提交，后来撤下）：单元 71/0、集成 6/0、Chromium 393/0（跳过 1）、Firefox 356/0（跳过 26）、不带程序包 29/0，整轮 483 s；两家启动都是 3 个请求、1,016,871 字节 |
| a46ae94（exehead 分支：amaro 单独成 `node-amaro.js`、内核不再认尾段；按 `affected` 的计划：单元 15 个文件、集成 88 个，Chromium 与 Firefox 全部步骤，计划里没有不带程序包的一道；程序包 `apps-sc1g.tgz`） | 本机：过 | 14：247/0 | 675：1318/0（跳过 2） | 569：393/0（跳过 1，Chromium 153.0.8010.12） | 450：357/0（跳过 25，Firefox 155.0） | 没跑 | 不在计划里 | 工作站 787 | 无 |
| 64b7a06（合入静止 GL 与 WebGPU 窗口截图：分支的 a2492cd 经两次合 main（34d9e51、7088a6d、5b4ad33），审查时 GL 改成颜色缓冲轮换（原做法每帧多一次整帧拷贝，软件渲染下 1280×800 每帧多约 8~15 ms）、补同一次交换几路截图与共用上下文的单元测试、静止截图的浏览器检查并进已有步骤不再等 3 秒、GridCraft 不再拨指针；按 `affected` 的计划：单元 12 个文件、集成 88 个，Chromium 与 Firefox 全部步骤，不带程序包 4 个步骤文件；程序包 `apps-sc1g.tgz`） | 本机：过 | 14：385/0（跳过 1） | 667：1318/0（跳过 2） | 562：392/0（跳过 2，Chromium 153.0.8010.12） | 430：356/0（跳过 26，Firefox 155.0） | 没跑 | 1.8：3/0（跳过 30） | 工作站 760 | 无；撤掉产品修复的一轮（只跑这 4 个步骤文件）GL 与 WebGPU 页面一步、egui-webgpu-demo 静止一步、Firefox 的 GridCraft frame 一例败 |
| 9a55f01（多重采样的颜色缓冲轮换在真 WebGL 2 上执行一次：`95-display-gl` 加一步，页面里直接驱动 `GlesContext`（samples 4），只加测试与文档；按 `affected` 的计划：单元 2 个文件，Chromium、Firefox、不带程序包各 `95-display-gl`；程序包 `apps-sc1g.tgz`） | 本机：过 | 5.1：52/0 | 不在计划里 | 21：12/0（跳过 33，Chromium 153.0.8010.12） | 37：12/0（跳过 33，Firefox 155.0） | 没跑 | 1.3：3/0（跳过 27） | 工作站 59 | 无；新的一步 Chromium 199 ms、Firefox 392 ms |
| d467059（合入 desktop_input 按序：分支的 21a6229 的 `sync`（动作之间等程序回 `pong` 并提交一次窗口表面，至多 500 ms，远程透传），审查改成：agent 的可见 ASCII 由合成器逐键按（照顾 CapsLock，`desktop.ts` 与 main 相同），经输入法提交了文字的一批等两次提交（craft-libs 在输入法提交后的下一遍吞回车等键），等不到 `pong` 记日志，按序用例并进共用的 Python 客户端；合了 main 到 7d6df35；撤掉 `sync`、第二次提交、逐键按时各自的用例败。单核诊断（页面模式）：强制走输入法只等一次提交时，同一串名字里有的必败、有的必过（两种浏览器与各轮一致，中文的“汇总.xlsx”也败），等两次全过；GridCraft 第二次提交比第一次晚 Chromium 120–133 ms、Firefox 68–87 ms；foot 输入法文字后只画一帧，`[键入中文, Return]` 802 对 306 ms；按 `affected` 的计划：单元 14 个文件、集成 18 个文件、Chromium 与 Firefox 各 32 个步骤文件、不带程序包 1 个；程序包 `apps-sc1g.tgz`） | 本机：过 | 11：376/0（跳过 1） | 64：238/0 | 240：171/0（跳过 34，Chromium 153.0.8010.12） | 149：137/0（跳过 58，Firefox 155.0） | 没跑 | 1.4：3/0（跳过 27） | 工作站 281 | 无。更早一轮 b620d79 Chromium `99-display-webwin` 败 1 次、单独复跑过，记在下面的偶发清单 |
| d716664（发版的完整门槛：aa34257（desktop_input 按序合入之后的 main）加 release-prep 上只改 `tools/release` 的提交；`full`，程序包 `apps-sc1g.tgz`，`node.jsexe`、`node-amaro.js` 由回归在这棵树上构建） | 工作站：过 | 45：1063/0（跳过 1） | 823：1319/0（跳过 2：`bigfile`、`fetchnet` 的 pip） | 539：394/0（跳过 1，Chromium 153.0.8010.12） | 635：358/0（跳过 25，Firefox 155.0） | 只作记录：694：334/3（跳过 11，WebKit 26.6，79 片同时 2 个）；三个失败的文件单独复跑：`45-python`、`55-frame` 过，`99-display-files` 的 frame 模式仍等不到下载事件（`page.waitForEvent: Timeout 30000ms exceeded while waiting for event "download"`） | 206：151/0（跳过 22） | 工作站 973 | 无（WebKit 只作记录：整轮里 `45-python` 的线程并行 `parallel False`、`55-frame` 经中继 502 而不是 404，单跑都过；`99-display-files` frame 模式的下载两次都败，原因没查） |
| b349dd4（v0.6.0 定版的树：fbbd4aa 加版本号 0.6.0 与程序包说明的源码附件一句；`full`，程序包 `apps-sc1g.tgz`；回归构建的 `node.jsexe`、`node-amaro.js`、`npm.tar.gz` 与 d716664 那轮的逐字节相同） | 工作站：过 | 44：1063/0（跳过 1） | 824：1319/0（跳过 2：`bigfile`、`fetchnet` 的 pip） | 508：393/0（跳过 2，Chromium 153.0.8010.12） | 614：357/0（跳过 26，Firefox 155.0） | 只作记录：665：333/3（跳过 11，WebKit 26.6）：一片开头 `page is cross-origin isolated and boots` 的 `page.goto: Timeout 30000ms exceeded`，`99-display-webgpu-apps` 的 `page.goto` 同样超时，`99-display-files` frame 模式 `Timeout 30000ms exceeded while waiting for event "download"`；后两个文件单独复跑：`99-display-webgpu-apps` 过，`99-display-files` 仍败（同 d716664） | 206：151/0（跳过 22） | 工作站 983 | 无（Chromium、Firefox 各有 `10-clock` 的一步因页面加载后主机时钟没被校而跳过：“the host's wall clock has not been set since the page loaded”） |
| fb291df（安全审查第一批修复：网关接住 WebSocket 的错误并限单条消息 64 KiB + 5 字节、中继只认协议允许的额度并在积压过 512 KiB 时停读访客、页面的 `files.copy` 每一步单独重跑；基于 fbbd4aa；按 `affected` 的计划：单元 17 个文件、集成 88 个文件、Chromium 与 Firefox 全部步骤；程序包 `apps-sc1g.tgz`） | 工作站：过 | 14：318/0 | 749：1320/0（跳过 2：`bigfile`、`fetchnet` 的 pip） | 597：393/0（跳过 2，Chromium 153.0.8010.12） | 467：358/0（跳过 25，Firefox 155.0） | 没跑 | 不在计划里 | 工作站 869 | 无 |
| 82ddcd3（fb291df 合入 v0.6.0 发布后的 main 9119abc，加已知限制与本表的文档；计划同上：单元 17 个文件、集成 88 个文件、Chromium 与 Firefox 全部步骤；程序包 `apps-sc1g.tgz`） | 工作站：过 | 14：318/0 | 745：1320/0（跳过 2，同上） | 第一轮 621：386/7（跳过 2，Chromium 153.0.8010.12）；`76-localdir` 单独复跑 25：19/0（跳过 33） | 500：358/0（跳过 25，Firefox 155.0） | 没跑 | 不在计划里 | 工作站 868；复跑 44 | 已知偶发（下文）：Chromium 在 `76-localdir` 第一步 `page.evaluate: Target page, context or browser has been closed`，浏览器整个退出，同一文件的 7 步跟着败；单独复跑全过 |
| 196d8ec（安全审查第二批：网关先查流数再解析、未升级与未路由连接的上限与时限（IPv6 按 /64）、拖入挂载点用页面的凭据、网关下行 2 MiB、目的地策略补漏、中继撤回分享时中止旧连接、固定 Wisp v1、`files.mkdir` 的 `..`；两份审查与按需载入那条的文档；基于 e3a8e28；按 `affected` 的计划：单元 14 个文件、集成 88 个文件、Chromium 与 Firefox 全部步骤；程序包 `apps-sc1g.tgz`） | 工作站：过 | 15：261/0 | 719：1322/0（跳过 2：`bigfile`、`fetchnet` 的 pip） | 603：394/0（跳过 1，Chromium 153.0.8010.12） | 453：358/0（跳过 25，Firefox 155.0） | 没跑 | 不在计划里 | 工作站 836 | 无 |
| 81f92fd（网关默认日志不记目的地：`--verbose`/`startGateway({ verbose })` 才记，库的日志默认关，被拒的 TCP 流默认记一行不带目的地；基于 460a6d6；按 `affected` 的计划：单元 5 个文件、集成 6 个文件、Chromium 与 Firefox 各 6 个步骤文件） | 工作站：过 | 6.9：98/0 | 69：149/0（跳过 1：`fetchnet` 的 pip） | 60：24/0（跳过 33，Chromium 153.0.8010.12） | 45：24/0（跳过 33，Firefox 155.0） | 没跑 | 不在计划里 | 工作站 104 | 无 |
| a6a2d40（ux/desktop-lang 审查：桌面启动的程序跟随桌面语言（`ScreenInit.lang` → 显示 → `launch()` 的第二层环境）、`%c` 按启动语言取名字、foot 的桌面条目改由 h5box 出；审查删去分支的两张截图、修 `99-display-desktop` 新一步写完条目立刻启动的竞争；基于 bbe2b0f；按 `affected` 的计划：单元 10 个文件、集成 10 个，Chromium、Firefox 各 26 个步骤文件，不带程序包 1 个；程序包换成 `apps-sc1h.tgz`（= `apps-sc1g.tgz` 只换 `foot.desktop`，由这棵树的 `desktop.mjs` 对 sc1g 跑出，其余 143 个逐字节相同），门槛过后回归默认改用它） | 工作站：过 | 8.6：251/0（跳过 1） | 64：86/0 | 212：155/0（跳过 34，Chromium 153.0.8010.12） | 149：121/0（跳过 59，Firefox 155.0） | 没跑 | 1.7：3/0（跳过 27） | 工作站 256 | 无。修之前的 24b6dde 那轮 Firefox 败 1：frame 模式（不双击、不等图标）写完 `lang.desktop` 立刻 `launch()` 得 `ENOENT: no application lang.desktop`（桌面监视时登记表静置 100 ms 后才重读），单独复跑这个文件 7.7 s 同样败；测试改为先等 `apps()` 列出新条目（a6a2d40） |
| 22900ce（build/office-apps：merge/office-apps 的 5d0ddc8 加 GridCraft 沙箱提示改界面名（c65221e）与条目、图标核对（22900ce）；程序包换成 `apps-sc1i.tgz`（= `apps-sc1h.tgz` 换 4 个程序与两个程序的条目、图标，其余 136 个逐字节相同），门槛过后回归默认改用它；按 `affected` 的计划经 `--plan-file` 加跑集成 `rootfs.test.ts` 与两种浏览器的 `99-display-desktop`：单元 3 个文件、集成 2 个，Chromium、Firefox 各 3 个步骤文件，不带程序包 2 个） | 本机：过 | 7.6：74/0 | 18：42/0 | 34：13/0（跳过 33，计划外的 `run.mjs`；Chromium 153.0.8010.12） | 29：13/0（跳过 36，含 `99-display-desktop` 的 3 条 frame 与 DPR；Firefox 155.0） | 没跑 | 1.5：3/0（跳过 28，两个办公步骤因没有程序包跳过） | 工作站 63 | 无。`99-display-wordcraft`（标题“文档”）、`99-display-gridcraft`（没手选语言时 `ui.json` 无 language）两种浏览器都跑到并通过。同一提交另用只含 `wordcraft.test.ts`、`gridcraft.test.ts` 与 `99-display-egui` 的计划补跑（程序包同上）：集成 2.0：4/0，Chromium 42：21/0（跳过 33，计划外的 `run.mjs`），Firefox 32：13/0（跳过 33），工作站 62 |
| d40ff8a（v0.7.0 发版回归的树，其后到标签所在的 c59c531 只动文档、钉 `node.jsexe` 的两行与 README：bdfe4c1 加遗留小项（启动与任务栏、文件窗口、键盘与焦点、WordCraft 步骤的输入次序、缩放下窗口大小的核对）与评审后的修正、版本号 0.7.0、NOTICE、发版脚本；`full`，程序包 `apps-sc1j.tgz`；回归构建的 `node.jsexe` 与 8013405、1115d3c、1d723b2 三轮的逐字节相同，`npm.tar.gz` 与程序包里的逐字节相同；结果 `w48-d40ff8a-1130-032757`） | 工作站：过 | 54：1305/0（跳过 1） | 924：1424/0（跳过 3） | 635：481/0（跳过 3，Chromium 153.0.8010.12） | 762：436/0（跳过 53，Firefox 155.0） | 只作记录：876：390/26（跳过 16，WebKit 26.6）：多数是测试自己的毛病（见 testing.md 的偶发清单）：frame 模式的步骤里帮手等不到指针（WebKit 把指针坐标取整）、非持久上下文里没有 OPFS；其余是超时或时延的断言，其中这一轮新见的三条（`99-display-webwin` 页面一步、`99-display-shell-picker` 只用键盘一步、`50-signal-poll` 的时延）没复跑、没查清，推测是满载或时序；产品在 WebKit 的 frame 模式下指针正常（实测） | 314：229/0（跳过 24） | 工作站 1123 | 这一轮六道首跑全过、没有重跑的。前一轮在 8013405 上（`w48-8013405-1130-023854`）首跑败三处、单独复跑都过（`w48-8013405-1130-025818`）：集成 `nodejs-os-perf` 一条（满载下的计时）、Firefox `99-display-shell-files` 一条（文件窗口里双击文本文件后焦点留在图标上，旧偶发；11-30 查明与选择框“只用键盘”一步同一个根因，`c0b5167` 修了）、Firefox `99-display-shell-keys` 一条（连切 20 次卡在第 16 次）——最后一条查明是产品的毛病（切换面板收走键盘的消息与激活选中窗口的调用不保次序，见 desktop.md），修正并进即 d40ff8a（切换面板 11-30 已整个去掉）；再前一轮在 1115d3c 上（`w48-1115d3c-1130-015433`）Chromium、Firefox 各败 `98-agent-desktop` 一步：步骤没跟上任务栏按钮的行为变化，改了步骤即 8013405 |
| 3b5cfd3（兼容道的集成分支的头：v0.7.0 定版的 c59c531 之上先后并了 npm-tools 道的后续与 node-proc 道（含 net 道）；并入主干的 812ae2b 只多发版后那一个文档提交，两边改的文件不相交；`full`，程序包 `apps-sc1j.tgz`；回归重编的 `node.jsexe` 8,274,053 字节（sha256 `eb2c1054a86b38f0191e1be0af34bc42ebd4374150f7331eb7c8d5705bf7bfd8`），`node-amaro.js`、`npm.tar.gz` 与 v0.7.0 的相同；结果 `w48-3b5cfd3-1130-042342`） | 工作站：过 | 54：1311/0（跳过 1） | 980：1470/0（跳过 3） | 670：481/0（跳过 3，Chromium 153.0.8010.12） | 817：436/1（跳过 52，Firefox 155.0） | 只作记录：931：392/24（跳过 16，WebKit 26.6）：与 v0.7.0 那轮是同一批，少了那轮新见的三条（`99-display-webwin` 页面一步、`99-display-shell-picker` 只用键盘一步、`50-signal-poll` 的时延，这一轮都过），多一条 `12-worker-reuse`（“120 个进程退出与被杀”一步报 `the job never started`，没复跑） | 321：229/0（跳过 24） | 工作站 1164 | Firefox 1 条：`99-display-shell-picker` 页面模式“只用键盘”一步等不到选择框打开，单独复跑过（`w48-3b5cfd3-1130-044351`）；不在偶发清单里：这一轮的改动不碰外壳与显示（`src/nodejs/`、`abi.ts` 一行、内核只给 `/etc/passwd` 与 `/etc/group` 各加一行），v0.7.0 那轮的 WebKit 也败过同一步；根因是产品里屏幕端口的键盘词与桌面的调用两条路不保次序，`c0b5167` 修了（下一行） |
| c0b5167（合入 fix/picker-keys：去掉键盘切换窗口的面板，`Alt` 一律给程序；键盘词随桌面的调用补发、显示按序号只认一次（`page.ts` 的 `ordered`、`display.ts` 的 `keyboardWord()`）；基于 83c2c05；换过修法之后的候选：前一版（压住调用的 2902aa6，候选 e1c45b0）被按改动的回归拦下：Chromium `99-display-shell-snap` frame 的单按 Alt 一步 6 遍败 5 遍（`w48-e1c45b0-1130-051551`），压住的调用放出之前，之后走端口的按键一定先到显示；按 `affected` 的计划：单元 31 个文件、集成 99 个，Chromium、Firefox 两道全部步骤文件（改了 `src/api/link.ts`、`src/kernel/display.ts`，打进 dist 的几个包），不带程序包 5 个步骤文件；程序包 `apps-sc1j.tgz`；结果 `w48-c0b5167-1130-063509`） | 工作站：过 | 22：822/0（跳过 1） | 734：1470/0（跳过 3） | 638：477/1（跳过 4，Chromium 153.0.8010.12） | 524：434/0（跳过 53，Firefox 155.0） | 没跑 | 66：40/0（跳过 26） | 工作站 860 | Chromium 1 条：`99-display-webwin` frame 模式“用户在嵌入页自己的输入框里打字时，抢焦点的页面拿不到键”一步，屏幕拿过一次键盘之后那一段页面拿到 8 个键（只许交接那一瞬间的 1 个）；不在偶发清单里，也不是这棵树带来的：单独跑这个文件，候选 4 遍败 2 遍、主干 83c2c05 3 遍都败（同一条断言），而主干在满载的整套回归里是过的（机器闲时更容易败）；根因是 frame 模式下屏幕按下后的“再拿焦点”排到了用户点回嵌入页之后，`a287428` 修了（下一行） |
| a287428（合入 fix/webwin-keys：frame 模式下屏幕按下后的“再拿焦点”不再把键盘从嵌入页的输入框拿走（`page.ts` 的 `ScreenKeyboard` 记按下之后是否听到过 `to('frame')`），嵌入页晚一个任务还焦点（`frame.ts` 的 `watchKeyboard`）；`99-display-webwin` 多一步注入，“屏幕拿过键盘之后”一段把屏幕收到的键也算进去（页面与屏幕合计至多一个）；基于 9108503；按 `affected` 的计划：单元 13 个文件、集成 99 个，Chromium、Firefox 两道全部步骤文件，不带程序包 1 个步骤文件；程序包 `apps-sc1j.tgz`；结果 `w48-a287428-1130-090405`） | 工作站：过 | 19：291/0（跳过 0） | 745：1469/1（跳过 3） | 669：479/0（跳过 4，Chromium 153.0.8010.12） | 513：433/1（跳过 53，Firefox 155.0） | 没跑 | 2：3/0（跳过 27） | 工作站 870 | 两条，各单跑一次都过（`w48-a287428-1130-091947`）：集成 `display.test.ts` 的“从 `input()` 提交中文”一条报 `the program with the keyboard has no text input enabled`（新见，没复现；这一轮改的 `ScreenKeyboard`、`watchKeyboard` 只在浏览器的页面里跑，Node 上的集成测试执行不到；读代码的推断：测试把“提示符画出来”当作 foot 已启用 text-input，两者没有先后保证）；Firefox `99-display-shell-tasks` 页面模式一步 `Target crashed`（已知的一类）。`99-display-webwin` 各步都过，另在候选上单独跑这个文件 6 遍全过（修之前主干单跑 3 遍都败） |
| d018f32（合入 fix/places、fix/mobile-ime、fix/show-desktop、test/ime-enable-wait：桌面“位置”图标去重与 `desktop.places`（改名、不列）、手机软键盘的回车、方向键与退格、两处只改测试的（`99-display-shell-snap` 的 `Meta+D` 等页面跟上布局再按，集成 `display.test.ts` 提交中文先等 foot 启用 text-input）；基于 50b132e；按 `affected` 的计划：单元 14 个文件、集成 99 个，Chromium、Firefox 两道全部步骤文件，不带程序包 3 个步骤文件；程序包 `apps-sc1j.tgz`；结果 `w48-d018f32-1130-101831`） | 工作站：过 | 18：539/0（跳过 1） | 714：1471/0（跳过 3） | 628：487/0（跳过 3，Chromium 153.0.8010.12） | 478：439/0（跳过 56，Firefox 155.0） | 没跑 | 72：10/2（跳过 26） | 工作站 834 | 不带程序包的那一道 2 步（10 过 2 败、跳过 26，重跑仍败），都在新步骤 `99-display-ime-mobile.mjs`：它要 Python 的客户端与 BusyBox 的行编辑，没有程序包时缺跳过——测试的毛病，带程序包的 Chromium 里这两步都过；补上跳过（42dcbb2），按改动在本机重跑全过（单元 2 个文件 55/0；这个步骤文件在 Chromium 两步都过、Firefox 照旧跳过、不带程序包的 Chromium 跳过并写明原因）；桌面两步先单独跑 11/0（`w48-d018f32-1130-101725`）；另单跑 `99-display-shell-snap` 6 遍、`99-display-webwin` 4 遍全过，集成 `display.test.ts` 3 遍各 37/0 |
| 46b1125（主干头，新会话接手后跑的整套：d018f32 那一批加 42dcbb2 补的跳过，其后只有文档；`full`，程序包 `apps-sc1j.tgz`；结果 `w48-46b1125-1130-114423`） | 工作站：过 | 57：1315/0（跳过 1） | 984：1471/0（跳过 3） | 649：486/0（跳过 4，Chromium 153.0.8010.12） | 776：439/1（跳过 55，Firefox 155.0） | 只作记录：2256：388/32（跳过 17，WebKit 26.6）：已知的两类 21 条（frame 模式等指针的帮手 15 条、没有 OPFS 6 条）；新步骤 `99-display-shell-places` 的 frame 两步（没有 `moveBefore`，测试的毛病）；`73-ffmpeg-webcodecs` 从“VP9 720p”一步起 6 步各超 300 秒（新见：上一轮同一个镜像里这几步 2–33 秒都过；这一片收尾时还挂着，结束它的网页进程后这一道才收尾，所以用时长）；`99-desktop-page`“没取到的文件叫得出名字”一步、`99-display-shell-tasks` 页面一步（这一轮是超 300 秒）、`89-display-portal` frame 的会话总线一步，这三条上一轮也败；上一轮败的 `12-worker-reuse` 这一轮过 | 320：231/1（跳过 25） | 工作站 2537 | 两条，都不在偶发清单里，都查到是测试自己的毛病、注入之后本机必现（偶发清单“查清（测试自己的时序，已改，11-30）”“查清（测试自己的读法，已改，11-30）”两条）：Firefox `99-display-shell-picker` 页面模式“记事本的打开与另存为”一步读到旧的窗口标题（标题走页面的端口、`windows()` 走内核链路，步骤只读一次）；不带程序包的 Chromium `99-display-shell-notepad`“目录句柄”一步 `NotReadableError`（步骤自己读盒子正在写的文件，快照作废）。修正在候选 8df58a8（下一行） |
| 8df58a8（只改测试：a00d669 等指针的帮手认整数坐标、没有 OPFS 的步骤先探测，fac3987 窗口标题等到再读、读 OPFS 的文件时重取快照，8df58a8“位置”的步骤没有 `moveBefore` 时把 frame 建在屏幕的元素里；基于 46b1125；按 `affected` 的计划：单元 2 个文件，Chromium、Firefox 各 29 个步骤文件，不带程序包 4 个，另加 WebKit 记录道同样 29 个；程序包 `apps-sc1j.tgz`；结果 `w48-8df58a8-1130-122644`） | 不在计划里 | 11：55/0 | 不在计划里 | 245：202/0（跳过 36，Chromium 153.0.8010.12） | 234：166/0（跳过 82，Firefox 155.0） | 只作记录：291：146/4（跳过 52，WebKit 26.6）：这 29 个文件在上一行那轮里败 24 条，等指针 15 条、没有 OPFS 6 条、`99-display-shell-places` 2 条都不再败（OPFS 的 6 处带原因跳过，Chromium、Firefox、不带程序包三道里这类跳过是 0）；还败的 4 条：`99-display-shell-tasks` 页面一步（`Processes 20 / 40`，上两轮也败）；帮手修好后才走得到的两条：`99-display-webwin` frame“屏幕的文档晚到”一步（`clickIn` 等不到 iframe 得焦点）、`99-display-shell-notepad` frame 一步（frame 的文档报 `style-src-attr inline` 的 CSP 违规）；`99-display-drop`“屏幕常亮”一步（`hidden: ok,released,ok`，上一行那轮过，新见一次）。都没查 | 48：42/0（跳过 26） | 工作站 356 | 无。另把上一行那轮 WebKit 里不在这 29 个文件的三个败的文件单跑一遍（`w48-8df58a8-1130-123241`，84 秒，24 过 2 败）：`73-ffmpeg-webcodecs` 各步都过（那次卡住没再现）；`89-display-portal` frame 的会话总线一步（`0 !== 1`）、`99-desktop-page`“没取到的文件叫得出名字”一步（WebKit 的导入失败只说 `Importing a module script failed.`，叫不出文件名）仍败 |
| f4e6e75（主干头：8df58a8 加文档，改过测试之后补的整套；`full`，程序包 `apps-sc1j.tgz`；结果 `w48-f4e6e75-1130-124109`） | 工作站：过 | 63：1315/0（跳过 1） | 1068：1471/0（跳过 3） | 708：486/1（跳过 3，Chromium 153.0.8010.12） | 743：245/11（跳过 35，Firefox 155.0） | 只作记录：954：400/7（跳过 23，WebKit 26.6）：还败的四条照旧（`99-desktop-page`、`99-display-shell-tasks` 页面一步、`89-display-portal` frame 一步、`99-display-shell-notepad` frame 的 Tab 那条 CSP）；这一轮另见：有一片 `page.goto` 30 秒没载入开发者视图（那一片没跑）、`55-frame` 的网关与中继一步 `502 !== 404`、`99-display-shell-notepad`“存不下、1 MiB”一步等“没存上”超时（单跑时这一步在 WebKit 要 20 秒）。都没查 | 335：232/0（跳过 25） | 工作站 1277 | Chromium 1 条：`99-display-shell-notepad`“目录句柄”一步，这回是 `NotFoundError`——fac3987 的读法只认 `NotReadableError`，修得不全（偶发清单“查清（测试自己的读法…）”一条）；修正即 3fff48d（下一行）。Firefox 11 条：`12-worker-reuse`“120 个进程”一步 `Target crashed`（已知的那一类，偶发清单“Firefox 的内容进程偶发崩溃”），同一页后面 `40-portal-streams` 8 步、`41-udp` 2 步跟着败在页面已关，那一片余下的没跑（45 过）；整道重跑见下一行 |
| 3fff48d（只改测试：记事本步骤读 OPFS 文件时两种报错都重取快照；基于 53e17bd；按 `affected` 的计划：单元 2 个文件，Chromium、Firefox、不带程序包、另加 WebKit 记录道各 `99-display-shell-notepad`；程序包 `apps-sc1j.tgz`；结果 `w48-3fff48d-1130-131230`） | 不在计划里 | 11：55/0 | 不在计划里 | 12：8/0（跳过 33，Chromium 153.0.8010.12）；另整道重跑 419：486/0（跳过 4） | 15：8/0（跳过 34，Firefox 155.0）；另整道重跑 347：440/0（跳过 55） | 只作记录：37：7/1（跳过 35，WebKit 26.6）：frame 的 Tab 那条 CSP | 9.7：8/0（跳过 26） | 工作站 70；两道整道重跑 489 | 无。上一行那轮败的两道在这棵树上各整道重跑一遍（`w48-3fff48d-1130-131345`）：Chromium 486/0、Firefox 440/0，都过（Firefox 是已知偶发的那一次重跑，记一次） |
| a195ab7（产品修复：完整 box 读挂载的目录句柄里的文件，快照读不了时两种报错（`NotReadableError`、`NotFoundError`）都重取、至多 3 次——别处正整体替换文件的那一下原先得 `ENOENT`；假句柄的 `reading` 与单元测试一条；基于 3fff48d；按 `affected` 的计划：类型检查、单元 8 个文件、集成 99 个，Chromium、Firefox 全部步骤文件，另加 WebKit 记录道全部；程序包 `apps-sc1j.tgz`；结果 `w48-a195ab7-1130-132449`） | 工作站：过 | 19：233/0 | 1203：1471/0（跳过 3） | 802：486/0（跳过 4，Chromium 153.0.8010.12） | 1017：439/0（跳过 56，Firefox 155.0） | 只作记录：1093：415/5（跳过 23，WebKit 26.6）：照旧的四条（`99-desktop-page`、`99-display-shell-tasks` 页面一步、`89-display-portal` frame 一步、`99-display-shell-notepad` frame 的 Tab 那条 CSP），另 `12-worker-reuse`“120 个进程”一步 `EIO: image chunk 6 does not decompress`（没查；这一步在 WebKit 时过时败，缺口 3） | 不在计划里 | 工作站 1365 | 无 |
| 2228a09（a195ab7 之上：精简 box 的读法同样重取，判定挪到 `shared/dir-access.ts` 两种 box 共用（`snapshotUnreadable`、`SNAPSHOT_RETAKES`），精简 box 的单元测试一条；按 `affected` 的计划（相对 3fff48d）：类型检查、单元 21 个文件、集成 99 个，Chromium、Firefox 全部步骤文件，另加 WebKit 记录道全部；程序包 `apps-sc1j.tgz`；结果 `w48-2228a09-1130-134743`） | 工作站：过 | 26：448/0 | 974：1471/0（跳过 3） | 679：487/0（跳过 3，Chromium 153.0.8010.12） | 800：440/0（跳过 55，Firefox 155.0） | 只作记录：916：414/6（跳过 23，WebKit 26.6）：照旧的四条，`99-display-webwin` frame“屏幕的文档晚到”一步（`clickIn` 等不到 iframe 得焦点），另 `91-display-shell` frame 的剪贴板一步 `page.goto` 30 秒没载入（新见一次，没查） | 不在计划里 | 工作站 1150 | 无 |
| a73889e（页面不在安全上下文里时的报错：`boot()` 与桌面页说清是地址的问题（要 https 或 localhost），不再叫人去发响应头（`src/api/isolation.ts`、`demo/desktop.ts`）；单元测试一条、`99-desktop-page` 多一步；基于 71e49ca；按 `affected` 的计划：类型检查、单元 4 个文件、集成 1 个，Chromium、Firefox 全部步骤文件，不带程序包的一道 1 个步骤文件，另加 WebKit 记录道全部；程序包 `apps-sc1j.tgz`；第一轮 `w48-a73889e-1130-153354` 赶上 Windows 宿主的 `explorer.exe` 占满处理器，各步比平时慢 1.7–2.3 倍（下面“失败的归类”里“机器，不是树”一条）；宿主恢复后同一棵树补跑两条浏览器道 `w48-a73889e-1130-160813`） | 工作站：过 | 35：116/0 | 17：1/0 | 第一轮 1217：485/2（跳过 4）；补跑 395：487/0（跳过 4，3 片，Chromium 153.0.8010.12） | 第一轮 1537：439/2（跳过 55）；补跑 312：440/0（跳过 56，5 片，Firefox 155.0） | 只作记录：1598：405/10（跳过 23，WebKit 26.6）：照旧的四条，另 6 条出在机器慢的这一轮（`run.mjs` 第一步 `page.goto` 30 秒没载入，`92-display-foot` 两步，`99-display-drop` 三步——“屏幕常亮”此前见过一次） | 43：17/0（跳过 26） | 工作站 1847，补跑 459 | 第一轮：Chromium 两条、Firefox 一条计时断言超线（机器慢），Firefox `56-lite` 一步内容进程崩溃（已知偶发）；补跑两道都过 |
| 0eb9d95（输入法删它提交过的字：页面的 textarea 在光标前常驻 16 个空格，输入法删几个程序收到几次退格，组字盖住光标前的字时先退格（`src/display/page.ts`）；`99-display-ime-mobile` 加用浏览器自己的删除与组字造的序列、桌面页里真的终端一步，`99-display-ime`、`99-display-egui` 在页面里造事件的帮手照着垫；基于 c4d04dc；按 `affected` 的计划：类型检查、单元 4 个文件、集成 1 个，Chromium、Firefox 各 39 个步骤文件，不带程序包的一道 3 个，另加 WebKit 记录道 39 个；程序包 `apps-sc1j.tgz`。三轮：第一稿 add8839（`w48-add8839-1130-164412`，中途停掉）Chromium 7 步、Firefox 3 步败在 `99-display-egui` 的帮手把 textarea 整个改写（等于删光垫的空格），帮手改掉；9eb65d9 整轮（`w48-9eb65d9-1130-165239`）；合入的 0eb9d95 只比它多改 `99-display-ime-mobile` 里终端一步的前提（看 `demo/apps/foot.wasm`；原先按默认镜像判断，总是跳过），补跑 Chromium 与不带程序包两道（`w48-0eb9d95-1130-171409`）。本机 Chromium：撤掉机制的五种改法各跑这个步骤文件，都败在对应的序列上；换回主干的页面代码，终端一步里 shell 得到的是 `pyPython`） | 工作站：过 | 10：85/0 | 6：1/0 | 9eb65d9 354：245/1（跳过 37）；0eb9d95 110：247/0（跳过 36，8 片，Chromium 153.0.8010.12） | 366：201/0（跳过 88，Firefox 155.0） | 只作记录：383：178/6（跳过 55，WebKit 26.6）：照旧的四条与 `99-display-webwin` frame 一步，另 `99-display-shell-notepad` 的“1 MiB 里打一个字”中位超 100 ms | 2：3/0（跳过 29） | 工作站 448，补跑 152 | 9eb65d9 的 Chromium：`99-display-shell-picker`“只用键盘”一步超时（新见的偶发，主干上也有，下面“没查清（新见，11-30 17:00）”一条）；补跑过 |
| 3cd52ff（选择框盖住有键盘的窗口时键盘先留在屏幕里：被模态窗口盖住的窗口内容成 `inert`，焦点在里面的先交给屏幕的元素（`src/display/page.ts` 的 `layout()`）；`99-display-shell-picker` 加“脚本晚到”一步；基于 061b471；按 `affected` 的计划：类型检查、单元 4 个文件、集成 1 个，Chromium、Firefox 各 39 个步骤文件，不带程序包的一道 1 个，另加 WebKit 记录道 39 个；程序包 `apps-sc1j.tgz`；结果 `w48-3cd52ff-1130-174849`；本机 Chromium：去掉修复，新的一步 2 遍必败；带修复把这个步骤文件 6 份同时跑 60 遍全过（修之前 60 遍败 1–2 遍）） | 工作站：过 | 11：85/0 | 6：1/0 | 331：248/0（跳过 36，Chromium 153.0.8010.12） | 321：202/0（跳过 88，Firefox 155.0） | 只作记录：610：180/5（跳过 55，WebKit 26.6）：照旧的四条与 `99-display-webwin` frame 一步（`99-display-shell-tasks` 那一步等满 300 秒） | 7：11/0（跳过 26） | 工作站 690 | 无 |
| 7547382（只改测试：`99-display-shell-portal` 等不到选择框时报出现场（e080509），各请求照门户的限流节奏发（7547382）；基于 150746e；按 `affected` 的计划：单元 2 个文件，Chromium、Firefox、不带程序包、另加 WebKit 记录道各这一个步骤文件；程序包 `apps-sc1j.tgz`；结果 `w48-7547382-1130-183031`，其后 Chromium 这一个步骤文件再单跑 4 轮都过；WSL 重启之后跑的） | 不在计划里 | 7：55/0 | 不在计划里 | 11：6/0（跳过 34，Chromium 153.0.8010.12） | 10：5/0（跳过 35，Firefox 155.0） | 只作记录：17：6/0（跳过 34，WebKit 26.6） | 1：3/0（跳过 27） | 工作站 42 | 无 |
| a422727c（启动时的请求提前、并行：页面替内核读镜像的第一段，`boot({ preload })` 与 `attach()` 把显示的脚本和画师一起要，镜像把启动要读的排最前，给了摘要时头与索引进缓存；候选 50c5537c，修正 41a79358、a422727c；基于 8557ad6b；按 `affected` 的计划：类型检查、单元 28 个文件、集成 99 个，Chromium、Firefox 全部步骤文件，不带程序包的一道 2 个，另加 WebKit 记录道全部；程序包 `apps-sc1j.tgz`。三轮：50c5537c（`w52-50c5537c-1130-213820`）单元败 1 条——`lite.test.ts` 核对“H5Box 的方法精简 box 都有或都拒绝”，候选给 H5Box 多加了一个内部方法（本机只跑了相关的几个单元文件，漏了它；改成模块里的函数）；41a79358 整轮（`w52-fix1-1130-221038`）拦截道全过，WebKit 一道有一片等满时限、没出结果；合入的 a422727c（`w52-fix2-1201-002654`，跑的树与提交只差两份文档）是 WebKit 记录道里查出的两处：页面的预载标记换成模块脚本、`attach()` 等模块到齐（偶发清单“查清并改掉（产品，12-01）”两条）。表里是最后一轮的数） | 工作站：过 | 25：565/0 | 717：1472/1（跳过 3） | 500：496/0（跳过 4，Chromium 153.0.8010.12） | 557：449/0（跳过 55，Firefox 155.0） | 只作记录：782：425/4（跳过 23，WebKit 26.6）：`99-display-shell-tasks` 页面一步（这回等满 300 秒）、`99-display-webwin` frame 一步、记事本 frame 的 CSP、会话总线 frame 一步；`99-desktop-page`“没取到的文件叫得出名字”一步第一次在 WebKit 通过 | 8：12/0（跳过 26） | 工作站 879 | 集成 1 条，与这批无关：`display-drop.test.ts`“96 MiB 的文件没有整个读进内存”，回收之后还留着 50.0 MiB（此前各轮都是 0）——测试自己的量法，机器忙时回收刚做完那一下数还没落下来：本机加满负载 10 遍败 4 遍（27–52 MiB），改成等它落定之后 12 遍全过（修在这一行之后的提交里） |
| 533b3168（合入“重编程序包时一起做的”与两处小修：fb83b04c——`pidfd_open`、`pidfd_send_signal`、`waitid(P_PIDFD)`、`preadv2`／`pwritev2`（工具链镜像 `sc2`、内核、重编 Python 带 `libc_ver`），镜像默认时间换成 2000-01-01 与三个数据包的 fontconfig 缓存，终端留边，带 `--resize` 的 `gles2-demo`；8f623ad5 盒里 Node 导出的密钥带出整块缓冲区；fde32d23 `display-drop.test.ts` 的量法；基于 a422727c；按 `affected` 的计划：类型检查、单元 47 个文件、集成 99 个，Chromium、Firefox 全部步骤文件，不带程序包的一道 3 个，另加 WebKit 记录道全部；程序包 `apps-sc1j-tc.tgz`（＝`apps-sc1j.tgz` 换 6 个文件，`third-party-programs.md`“候选包 apps-sc1j-tc”）；结果 `w53-2d5a4c8b-1201-005833`，跑的树 2d5a4c8b 与合入的头只差文档。从这一行起仓库里终端与 Python 的测试要配这个包：回归默认的还是 `apps-sc1j.tgz`，并包之前门槛都带 `H5BOX_APPS=../w10/apps-sc1j-tc.tgz`） | 工作站：过 | 29：899/0 | 684：1479/0（跳过 3） | 493：498/0（跳过 2，Chromium 153.0.8010.12） | 512：449/0（跳过 55，Firefox 155.0） | 只作记录：659：425/4（跳过 23，WebKit 26.6）：照旧的四条（任务管理器页面一步、`99-display-webwin` frame 一步、记事本 frame 的 CSP、会话总线 frame 一步） | 2：3/0（跳过 28） | 工作站 802 | 无 |
| d005a88d（“文档”“表格”的打开与保存经 portal 走桌面的选择框：libdbus 的客户库、rfd 与 zbus 的补丁，两个程序绕开选择框的补丁删到只剩必要的，重编两个程序、换两个桌面条目；基于 533b3168（其上 abe227c0 只动文档）；**整套**（`full` 的计划，不按改动：类型检查、单元与集成全部，Chromium、Firefox、不带程序包的一道全部步骤文件，另加 WebKit 记录道全部）；程序包 `apps-sc2a.tgz`（＝`apps-sc1j-tc.tgz` 再换 4 个文件，与 `apps-sc1j.tgz` 差 10 个，`third-party-programs.md`“候选包”）；结果 `w53-d005a88d-1201-014007`，合入的头比跑的树只多文档。六道拦截道都是第一遍全过。这一轮之后回归默认的程序包换成 `apps-sc2a.tgz`（`regress.sh` 改前的一份留作 `regress.sh.bak-sc1j`），不必再带 `H5BOX_APPS`。下一个版本要带的三项到这里齐了，这一轮也是定版候选的整套：它编出的 `node.jsexe` 8,275,481 字节，sha256 `a3bc32c03119ca367537669c79470474dd539ceb8be56f9711c21d4f9ad8b883`） | 工作站：过 | 49：1340/0（跳过 1） | 663：1479/0（跳过 3） | 495：499/0（跳过 3，Chromium 153.0.8010.12） | 525：451/0（跳过 55，Firefox 155.0） | 只作记录：772：425/4（跳过 23，WebKit 26.6）：照旧的四条（任务管理器页面一步等满 300 秒、`99-display-webwin` frame 一步、记事本 frame 的 CSP、会话总线 frame 一步） | 280：241/0（跳过 25） | 工作站 802 | 无 |
| 5f9bdc83（12-01 用户定下跟这一版的三件里的两件：85545e2d——“文档”导出 LaTeX 的头一行换成本构建的名字（`craft-latex` 的一条补丁，重编桌面版与命令行版两个 WordCraft 程序）；5f9bdc83——盒里 Node 的 WebCrypto 做“甲”（Mbed TLS 找素数的筛换成试除、窗口 6，重编原生库；异步的 RSA 生成交给宿主的 WebCrypto，限 1024–4096 位；AES-KW、TurboSHAKE、KangarooTwelve）；基于 d005a88d（其间只有文档与 `tools/release/`）；**整套**（`full`）；程序包 `apps-sc2b.tgz`（＝`apps-sc2a.tgz` 换 `node-native.wasmlib`、`wordcraft.wasm`、`wordcraft-cli.wasm` 三个文件，`third-party-programs.md`“候选包”）；结果 `w54-5f9bdc83-1201-054705`，合入的头比跑的树只多文档。六道拦截道都是第一遍全过。这一轮之后回归与预览站默认的程序包换成 `apps-sc2b.tgz`（改前的脚本留作 `regress.sh.bak-sc2a`、`preview.sh.bak-sc2a`）。这一轮编出的 `node.jsexe` 8,278,504 字节，sha256 `21d276cde89de3ff188e79d913d8202c75f191a6321c1107f1e21dab70dd9edd`；键盘交接那一批进主干后还要在定版的树上再跑一遍整套） | 工作站：过 | 50：1344/0（跳过 1） | 649：1483/0（跳过 3） | 487：500/0（跳过 3，Chromium 153.0.8010.12） | 529：452/0（跳过 55，Firefox 155.0） | 只作记录：630：426/4（跳过 23，WebKit 26.6）：照旧的四条（任务管理器页面一步这次败在进程数到不了 40、`99-display-webwin` frame 一步、记事本 frame 的 CSP、会话总线 frame 一步） | 277：241/0（跳过 25） | 工作站 791 | 无 |
| 034b91a1（frame 模式键盘交接按用户操作的时刻判定：嵌入页的 `keyboard` 消息带自己的时钟读数与手势的时刻，屏幕与自己最近一次按下的时间戳比，手势在后就不再拿键盘；网页窗口的检查在屏幕的文档已没有焦点时不算被抢；基于 5f9bdc83（其间只有文档）；**整套**（`full`）；程序包 `apps-sc2b.tgz`（回归默认的）；结果 `w54-034b91a1-1201-061340`，合入的头比跑的树只多文档。六道拦截道都是第一遍全过。**下一个版本要带的东西到这里齐了，这一轮是定版候选的整套**：它用的 `node.jsexe` 是缓存里与 5f9bdc83 那一轮同一个键的那一份（8,278,504 字节，sha256 `21d276cde89de3ff188e79d913d8202c75f191a6321c1107f1e21dab70dd9edd`；这一批不碰 `src/nodejs/`）。WebKit 记录道少了一条：`99-display-webwin` frame“屏幕的文档晚到”一步第一次通过，新加的两步也过） | 工作站：过 | 47：1352/0（跳过 1） | 654：1483/0（跳过 3） | 497：503/0（跳过 2，Chromium 153.0.8010.12） | 516：453/0（跳过 54，Firefox 155.0） | 只作记录：635：429/3（跳过 23，WebKit 26.6）：任务管理器页面一步、记事本 frame 的 CSP、会话总线 frame 一步 | 276：241/0（跳过 25） | 工作站 800 | 无 |
| 366d3dcc（**v0.8.0 的发版回归**：版本号改为 0.8.0 的提交，`package.json`、`package-lock.json` 与 README 三处；基于 034b91a1（其间只有文档与 `tools/release/`）；**整套**（`full`）；程序包 `apps-sc2b.tgz`；结果 `rel080-366d3dcc-1201-164600`。六道拦截道都是第一遍全过。锁文件带版本号，`node.jsexe` 的缓存键变了、重编了一份（预览站的构建先编出、回归从缓存取用），与 5f9bdc83 那一轮的逐字节相同（8,278,504 字节，sha256 `21d276cde89de3ff188e79d913d8202c75f191a6321c1107f1e21dab70dd9edd`）；`node-amaro.js`、`npm.tar.gz` 与 v0.7.0 的逐字节相同。标签打在它之后只动文档与发版脚本的提交上） | 工作站：过 | 54：1352/0（跳过 1） | 732：1483/0（跳过 3） | 533：502/0（跳过 3，Chromium 153.0.8010.12） | 569：452/0（跳过 55，Firefox 155.0） | 只作记录：693：429/3（跳过 23，WebKit 26.6）：任务管理器页面一步、记事本 frame 的 CSP、会话总线 frame 一步 | 285：242/0（跳过 24） | 工作站 843 | 无 |
| 875d9e33（v0.8.0 之后：开发依赖的两处审计公告——`overrides` 把 `undici` 钉到 7.30.2、锁文件里 `cross-spawn` 升到 7.1.2，`npm audit` 由 4 个包到 0：`undici` 7.29.0 由 `just-bash` 经 `guarded-fetch` 0.1.3 写死带进来，`cross-spawn` 7.0.6（严重）只有测试用的 `@modelcontextprotocol/client` 带，11-30 11:58 那次还没有、发版前没重跑，12-01 18:18 发版后才第一次看到，所以 v0.8.0 的说明写的是“3 条”，release 正文不改（项目所有者 12-01 定）；发出去的东西里没有这两个包；基于主干头 a04ef030（v0.8.0 的标签之后只有文档）；按 `affected` 的计划：`package.json`、`package-lock.json` 归“依赖”一条规则，五道都跑全部文件；程序包 `apps-sc2b.tgz`；结果 `w56-875d9e33-1201-182816`。五道都是第一遍全过。锁文件变了，`node.jsexe` 的缓存键随之变了、重编了一份（`cache/programs/9477702dbc17fb68-eac1bc3d7533efda/`），与发版的那一份逐字节相同（sha256 `21d276cde89de3ff188e79d913d8202c75f191a6321c1107f1e21dab70dd9edd`），`node-amaro.js`、`npm.tar.gz` 也相同；本机改前改后各构建一遍，`demo/dist` 的 52 个文件逐字节相同） | 工作站：过 | 30：1352/0（跳过 1） | 503：1483/0（跳过 3） | 499：502/0（跳过 3，Chromium 153.0.8010.12） | 358：452/0（跳过 55，Firefox 155.0） | 没跑 | 不在计划里 | 工作站 624 | 无 |
| 28c81f4（合入盒里浏览器第 1、2 段：功能分支的 25 个提交统一身份后重放到 main 的 b9e5587 上；按 `affected` 的计划，实为整套计划；**本机云端容器**，4 核，Chromium 153、Firefox 155，程序包与 `node_modules` 比工作站旧） | 1 | 45：889/0 | 1357：1478/8 | 886：275/9 | 939：257/7 | — | 103：105/0 | — | 都是本机环境的：foot 与 WordCraft 相关的 25 处（集成 `desktop`、`display`、`wordcraft` 三个文件，步骤 `92-display-foot`、`99-display-ime`、`99-display-window-fit`、`99-display-wordcraft`）拿 main 的 b9e5587 在同一环境照同一份计划再跑，失败逐条相同；另 `88-dist-package` 把 `dist/` 里 11-28 留下的旧 `portal.app.js` 一起打包、找不到已删依赖的许可而败，随后 `serve.mjs` 的未捕获异常让那一片退出（`run 2: exited with 1 and no failed step`）。接手的人在新容器、Chromium 与 Firefox 159 上对同一棵树跑过整套：集成 101 个文件全过，Chromium 514/3、Firefox 462/1，败的都是 main 在那里也败的 |
| f1980ba（合入 `playwright-cli` 命令提速：3 个提交统一身份后重放到 main 的 e792523 上，另加一个测试修正；按 `affected` 的计划；本机云端容器，同上一行） | 1 | 15：127/1 | 1078：1462/9 | 156：95/0 | 160：85/0 | — | — | — | 单元 1 处是这棵工作树把 `node_modules` 链到了别处（列出的 26 个路径都在树外），main 的检出上同一文件 16/0；集成 8 处同上一行（foot、WordCraft）；`browser.test.ts` 的通道一例在内核发出 `close` 之前就数关闭事件，main 上 3 次败 2 次、候选上 4 次全败（Node 起得快了更容易露出），f1980ba 改成等到两个 `close` 再数，候选上 6 次全过 |
| 8922488（合入应用窗口的底层能力：9 个提交统一身份后重放到 main 的 3ce601a 上，它对 f1980ba 的同一修正已在 main 上，重放时合掉；按 `affected` 的计划，两个浏览器全部步骤；本机云端容器，同上） | 1 | 36：588/1 | 1398：1482/8 | 873：504/14 | 858：447/11 | — | 2.5：3/0 | — | 单元 1 处、集成 8 处同上两行；浏览器里 foot、WordCraft 相关的照旧，另有 `99-display-desktop` 4 步（本机程序包里 foot 的名字是 Foot，不是“终端”）、`99-display-pywebview` 跨站 frame 一步（关窗口超时）：拿 main 的 3ce601a 在同一环境照同一份计划再跑，失败逐条相同，接手的人在 Chromium 159 上这一步过；Firefox 的 `99-display-egui` frame 一步首跑败（wgpu 的 EGL 起不来），main 与候选各单跑一次都过。这一轮两个浏览器都跑全了（523 例）：上面 28c81f4 那一轮第 2 片在 `88-dist-package` 之后崩掉，余下的步骤没跑（只 287 例），由这一轮补上 |
| 063687c（桌面不显示目标已不在的 `.desktop` 链接；按 `affected` 的计划；本机云端容器，同上） | 1 | 17：362/1 | 91：113/8 | 675：263/14 | 612：207/12 | — | 2.2：3/0 | — | 单元、集成与 Chromium 的失败与上一行逐条相同；Firefox 另有 `99-display-egui` 页面一步与 `99-display-wgpu-rs` 回退到 GL 一步首跑败，这两个文件单跑 19/0 |
| 9718f55（演示的桌面页开启 portal，盒里的网页只在 DIP 生效的浏览器里开；按 `affected` 的计划；本机云端容器，同上） | 1 | 15：70/1 | 9.3：1/0 | 31：23/0 | 44：23/0 | — | 31：18/0 | — | 单元 1 处：`regress-docker.test.ts` 的 node.jsexe 输入一条，这个工作树的 `node_modules` 是软链、路径解析到工作树之外；main 的 da672b0 上同环境同样败 |
| 520c2fa（浏览器的标签页移进窗口标题栏：外壳的标题栏给窗口留一格，桌面把浏览器的标签条放进去；按 `affected` 的计划，两个浏览器全部步骤；工作站，`w58-520c2fa-1205-041905`，程序包 `apps-sc2b.tgz`，Chromium 153、Firefox 155） | 1 | 9.1：187/0 | 4.9：1/0 | 440：415/2 | 278：355/1 | — | 34：23/0 | 517 | Chromium 2 处：`99-display-pywebview` 跨站 frame 一步关窗口超时（已知，Chromium 153）；`99-display-browser` 的 `playwright-cli` 一步报快照里没有引用（引用写成了 `f1eN`，步骤只认 `eN`）。Firefox 1 处：`99-display-shell-notepad` 页面模式“目录句柄”一步 `The operation was aborted.`。这三个文件在同一环境对候选与主干的 714cafa 各单跑一遍（`w58r-520c2fa-1205-042920`、`w58-main-714cafa-1205-043035`）：两边都只剩 pywebview 那一步，Chromium 16/1 对 14/1（多的 2 步是这一批新加的），Firefox 8/0 对 8/0。后两处是首跑满载时的偶发，这一批没动 `src/browser/` 与读盘的帮手，见偶发清单 12-05 的两条。本机云端容器先照同一份计划跑过：另败的 `88-dist-package`（`dist/` 里留着旧构建的文件）与 `92-display-foot`、`99-display-desktop` 共 5 步（本机的程序包旧）是本机环境，工作站上都过 |
| 8cc291b（盒里浏览器的首个空白页在路上时不再另赋地址：只改 `src/browser/host.ts`；按 `affected` 的计划；工作站，`w58-8cc291b-1205-050207`，程序包 `apps-sc2b.tgz`，Chromium 153、Firefox 155） | 1.6 | 7.2：71/0 | 4.4：1/0 | 397：388/1 | 235：328/0 | — | — | 439 | 只有 `99-display-pywebview` 跨站 frame 一步关窗口超时（已知，同上一行）；上一行首跑偶发的 `playwright-cli` 一步过了 |
| defbff3（发布件的 source map 不再内嵌源码：`scripts/build.mjs` 加 `sourcesContent: false`，`pack-dist.test.ts` 的上限收到 2.5 MiB；按 `affected` 的计划，两个浏览器全部步骤；工作站，`w48-defbff3-1205-061253`，程序包 `apps-sc2b.tgz`，Chromium 153、Firefox 155） | 1.8 | 8.7：71/0 | 4.4：1/0 | 560：526/1 | 363：465/0 | — | — | 617 | 只有 `99-display-pywebview` 跨站 frame 一步关窗口超时（已知，同上两行） |
| eee39d9（浏览器图标换成三色环加蓝色圆心：只改 `src/display/desktop.ts` 里的一张 SVG；按 `affected` 的计划：单元 6 个文件、集成 1 个、两个浏览器各 25 个步骤文件；工作站，`w48-eee39d9-1205-064549`，程序包 `apps-sc2b.tgz`，Chromium 153、Firefox 155） | 1.5 | 7.2：166/0 | 4.2：1/0 | 226：165/1 | 126：144/0 | — | — | 262 | 只有 `99-display-pywebview` 跨站 frame 一步关窗口超时（已知，同上） |
| 42db2d2（合入 npm web 一道与内核监听队列：前者 5 个提交、后者 6 个统一身份后重放到 main 的 4ea2e6d 上，门槛跑在只差一行文档的 f354686；按 `affected` 的计划：单元 14 个文件、集成 103 个、两个浏览器全部步骤；工作站，`w48-f354686-1205-081738`，程序包 `apps-sc2b.tgz`，Chromium 153、Firefox 155） | 1.5 | 16：363/0 | 539：1516/0 | 582：526/1 | 385：466/0 | — | — | 628 | 只有 `99-display-pywebview` 跨站 frame 一步关窗口超时（已知，同上） |
| 10a27e7（合入 CPython rest、办公程序合一与 Node data 三批：CPython rest 的 3 个提交加主会话审查的修正在 65db02b，办公程序合一 8 个、Node data 18 个（道上 17 个加审查修正）统一身份后依次重放其上，另有一个收尾的文档提交；65db02b 单独先跑过一轮（`w48-65db02b-1205-092703`：1.7 │ 14：253/0 │ 510：1518/0 │ 564：524/2 │ 352：465/0，败的是 pywebview 与下面偶发清单的浏览器截屏一条）；按 `affected` 的计划：单元 15 个文件、集成 106 个、两个浏览器全部步骤、不带程序包的 2 个；工作站，`w48-10a27e7-1205-095659`，程序包 `apps-sc2d-onebin.tgz`（从这一轮起是默认），Chromium 153、Firefox 155） | 1.3 | 14：276/0 | 471：1532/0 | 首跑 567：527/3；整道重跑 139：529/1 | 380：469/0 | — | 1.2：3/0 | 632 | 首跑除已知的 `99-display-pywebview`（同上）外多败两条，都不在这三批改动的范围里，重跑都过，记在偶发清单：`99-display-browser` frame 一步截屏合成里浏览器窗口仍是占位色、`99-display-gridcraft` 选择框一步 Ctrl+S 15 秒内没写盘；整道 Chromium 重跑（`w48-10a27e7-1205-101901`，8 片）只败 pywebview |
| dab7f33（合入 npm data 一道：道上 7 个提交加审查修正与收尾文档各 1 个，统一身份后重放到 main 的 ac7881b 上；按 `affected` 的计划：单元 4 个文件、集成 107 个、两个浏览器全部步骤；工作站，`w48-dab7f33-1205-104604`，程序包 `apps-sc2d-onebin.tgz`，Chromium 153、Firefox 155） | 1.4 | 6.6：94/0 | 479：1538/0 | 547：530/1 | 363：470/0 | — | — | 602 | 只有 `99-display-pywebview` 跨站 frame 一步关窗口超时（已知，同上） |
| 75edbdd（合入 CPython proc 一道：道上 7 个提交加审查修正与收尾文档各 1 个，统一身份后重放到 dab7f33 上；按 `affected` 的计划：单元 22 个文件、集成 108 个、两个浏览器全部步骤；工作站，`w48-75edbdd-1205-110318`，程序包 `apps-sc2d-onebin.tgz`，Chromium 153、Firefox 155） | 1.3 | 16：418/0 | 475：1543/0 | 首跑 543：527/3；整道重跑 153：529/1 | 364：469/0 | — | — | 599 | 首跑除已知的 `99-display-pywebview` 外多败 `42-portal-capture` 两条，整道 Chromium 重跑（`w48-75edbdd-1205-112011`，8 片）只败 pywebview，记在偶发清单；先试的单跑这个文件在主干上也败，见偶发清单 |
| 09dedad（posix_spawn 三段的前两段：第 1 段 26 个提交、第 2 段 3 个，统一身份后变基到 ad566a8 上，加任务书第 3 段；按 `affected` 的计划：单元 51 个文件、集成 109 个、两个浏览器全部步骤；工作站，`w48-09dedad-1205-171808`，程序包 `apps-sc2d-onebin.tgz`（先用旧包看内核的改动），Chromium 153、Firefox 155） | 1.6 | 19：925/0 | 524：1566/0 | 583：529/1 | 381：470/0 | — | — | 646 | 只败已知的 `99-display-pywebview`；云端跳过的要程序包的用例（BusyBox 的 `su`、`sudo`）这次跑了，都过 |
| 09dedad 换新包（同一棵树、同一计划，第 3 段在工作站跑的；`w66-sc3a-1205-174549`，程序包 `apps-sc3a-spawn.tgz`：11 个程序在镜像 sc3 上重编，见第三方清单同名一节） | 1.7 | 20：925/0 | 548：1566/0 | 579：530/1 | 396：469/0 | — | — | 639 | 只败已知的 `99-display-pywebview`：只跑这一步，旧包、新包败在同一处（`w66-pyw-1205-175816`、`w66-pyw-1205-175909`）；合入的头比 09dedad 只多文档与构建脚本头上的注释 |
| 560dd10（表格不论怎么起都由盒子画框：GridCraft 补丁一条、桌面条目去掉环境变量、测试三处；按 `affected` 的计划另加桌面的集成与 `99-display-desktop`、`98-agent-desktop`：单元 3 个文件、集成 2 个、两个浏览器各 3 个步骤文件；工作站，`w70-560dd10-1206-044116`，程序包 `apps-sc3d-frame.tgz`（只换了表格的程序与桌面条目，见第三方清单同名一节），Chromium 153、Firefox 155） | 1.3 | 7.5：85/0 | 5.9：15/0 | 37：17/0 | 35：17/0 | — | 1.1：3/0 | 69 | — |
| 64b1748（合入“演示”：DeckCraft 做成盒里的“演示”并做简体中文，补丁、桌面条目、`mkrootfs.mjs` 的表与测试；任务分支 3 个提交，门槛跑在分支头 64b1748（基于 1607eae），合入时统一身份并成一个重放到 main 的 c59a0f2 上，其间 main 只多了 `tools/release/` 与文档；按 `affected` 的计划：单元 4 个文件、集成 110 个、两个浏览器全部步骤、不带程序包 1 个步骤文件；工作站，`deck-64b1748-1206-094341`，程序包 `apps-sc3e2-deck.tgz`（`apps-sc3d-frame.tgz` 加“演示”的程序与桌面条目，见第三方清单同名一节），Chromium 153、Firefox 155） | 1.3 | 6.0：101/0 | 436：1569/0 | 550：534/1 | 375：474/0 | — | 1.1：3/0 | 628 | 只败已知的 `99-display-pywebview`（frame 模式等窗口关掉超时） |
| ca63526（只改测试：`listen-backlog` 两处在客户端连上之后先等第一行 `acc` 印全再敲第二个 `a`——服务端分三次写这一行，先敲的回显会插进去；按 `affected` 的计划：类型检查、单元 2 个文件、集成 1 个；**本机云端容器**，改的两组在两种套接字上连跑 5 遍） | 3.2 | 37：55/0 | 19：4/0（5 遍都过） | — | — | — | — | — | 同文件里 Node 的一条在本机较旧的程序包上改前也败，与此无关 |
| 329f90e（合入串口：Web Serial 做成按需加载的 `/dev/ttyUSB<n>`，云端对话三段加复审修正共 31 个提交统一身份重放到 main 的 ca63526 上，另加 7f4caa4：WebKit 一道的分片上限 99 → 999（步骤文件到了 100 个；首跑 `serial-77e59b2-1206-104137` 单元只败这一条，其余同下）；按 `affected` 的计划：单元 53 个文件、集成 111 个、两个浏览器全部步骤、不带程序包 4 个步骤文件，另加 WebKit 记录道 `97-serial` 与列启动器菜单的 3 个步骤文件；工作站，`serial-329f90e-1206-132256`，程序包 `apps-sc3e2-deck.tgz`，Chromium 153、Firefox 155、WebKit 26.6） | 1.7 | 26：969/0 | 580：1619/0 | 551：541/1 | 524：481/0 | 66：34/1（记录道） | 40：29/0 | 634 | Chromium 只败已知的 `99-display-pywebview`；WebKit 只败已知的 `99-display-shell-tasks` 页面一步（进程数到不了 40，共享内存额度） |
| 8a84ef1（box.run 不再丢程序最早的输出，盒里浏览器的有头会话不再被抢先开的空白页挡住：4291080 内核随输出交 pid、退出之后不再发，`H5Box` 在途的 spawn 按 pid 暂存补送；8a84ef1 有头会话先登记等界面再要窗口，只改 `src/browser/host.ts`；两个提交都在 main 的 8d166a4 上，合入是快进；4291080 先单独跑过一轮（`stdio-4291080-1206-153458`：Chromium 541/2，败的是已知的 `99-display-pywebview` 与有头 `playwright-cli` 一步，后者查清见偶发清单）；按 `affected` 的计划：单元 14 个文件、集成 111 个、两个浏览器全部步骤，另加 WebKit 记录道 `99-display-browser`；工作站，`stdio-8a84ef1-1206-190301`，程序包 `apps-sc3e2-deck.tgz`，Chromium 153、Firefox 155、WebKit 26.6） | 1.5 | 16：291/0 | 717：1621/0 | 636：534/8 | 557：481/0 | 5.3：4/0（记录道） | — | 759 | Chromium 除已知的 `99-display-pywebview` 外，`76-localdir` 的 “node_modules kept in a volume” 一步浏览器整个退出（偶发清单里那条，同一偏移），同一分片后面 6 步跟着败，只跑这个文件 3 遍都过。`99-display-browser` 另单跑 3 遍：2 遍全过，1 遍败在 frame 模式“标签页进标题栏”一步（主干上同样偶发，见偶发清单） |
| 642632f（合入内核直接运行 WASI 程序与串口授权条键盘可达：WASI 分支的 104 个提交（不要并入主干的那个合并提交）加收尾文档、授权条的 6 个提交，统一身份后依次重放到 main 的 41b6593 上；其后授权条另补注释与单元测试各 1 个（构建产物逐字节不变）和合入文档；按 `affected` 的计划：单元 43 个文件、集成 112 个、两个浏览器全部步骤、不带程序包 3 个步骤文件，另加 WebKit 记录道 `51-wasi`、`97-serial`、`99-display-webwin`；工作站，`wasi-keys-642632f-1206-210122`，程序包 `apps-sc3e2-deck.tgz`，Chromium 153、Firefox 155、WebKit 26.6） | 1.8 | 20：746/0 | 626：1679/0 | 566：549/1 | 552：488/0 | 74：28/0（记录道） | 4.8：7/0 | 676 | Chromium 只败已知的 `99-display-pywebview`（frame 模式等窗口关掉超时）；`51-wasi` 三个浏览器各 4/0，`97-serial` Chromium 10/0、Firefox 10/0（跳过 6），WebKit 没有 Web Serial 跳过 |
| db65e15（合入“PDF”（PdfCraft）：分支 `task/pdfcraft-3` 的 35 个提交统一身份后依次重放到 main 的 7c35b23 上，加三轮复审后的测试加强、文档照实各 1 个，与主干门户的一处竞态修正（页面断开后还在发 `Response` 时，新来的调用立即答 `ServiceUnknown`）；按 `affected` 的计划：单元 13 个文件、集成 113 个、两个浏览器全部步骤、不带程序包 1 个步骤文件，另加 WebKit 记录道 `99-display-pdfcraft`、`89-display-portal`；工作站，`pdf-db65e15-1206-225037`，程序包 `apps-sc3f2-pdf.tgz`，Chromium 153、Firefox 155、WebKit 26.6） | 2.0 | 18：451/0 | 654：1684/0 | 650：556/1 | 588：495/0 | 5.6：5/1（记录道） | 1.4：3/0 | 709 | Chromium 只败已知的 `99-display-pywebview`（frame 模式等窗口关掉超时）；`99-display-pdfcraft` 两个浏览器各 7/0；WebKit 记录道 `89-display-portal` frame 一步败在已记的 `0 !== 1`（11-30 起，没查），`99-display-pdfcraft` 1/0 |
| 389b60b（合入“演示”卡顿与放映的返工：分支 `task/deck-perf-2` 的 10 个提交统一身份后依次重放到 main 的 4d2196e 上（第三方清单两处冲突手解），加复审后的修正 1 个（frame 模式下屏幕失了键盘就不当场要全屏与指针锁、GLES 测试程序写明重编），门槛跑在变基前的 1c3c3ae 上，与 389b60b 只差交接文档 3 行；按 `affected` 的计划：单元 7 个文件、集成 2 个、两个浏览器各 47 个步骤文件、不带程序包 1 个，另加 WebKit 记录道 `99-display-deckcraft`；工作站，`office-1c3c3ae-1206-231313`，程序包 `apps-sc3g-deck-pdf.tgz`，Chromium 153、Firefox 155、WebKit 26.6） | 1.5 | 8.8：127/0 | 3.9：6/0 | 406：311/1 | 340：252/0 | 4.0：4/0（记录道） | 1.3：3/0 | 442 | Chromium 只败已知的 `99-display-pywebview`（frame 模式等窗口关掉超时）；四个办公程序的步骤两个浏览器全过（演示 6、PDF 7、文档 6、表格 5），WebKit 记录道 `99-display-deckcraft` 1/0（没有 Worker 里的 WebGL 2 时以 EGL 错误退出）；计划按文件挑，没挑上跑“演示”命令行与 `ctl` 的集成测试，另用同一个包单跑 `deckcraft`、`desktop`、`rootfs` 三个集成文件：47/0（2、15、30 个，10 s，`officeapps-1c3c3ae-1206-232251`） |
| 517c89a3（**v0.9.0 的发版回归**：版本号改为 0.9.0 的提交，`package.json`、`package-lock.json` 与 README 三处；基于 93540c1（产品代码停在 389b60b，其后只有文档与 `tools/release/`）；**整套**（`full`）；程序包 `apps-sc3g-deck-pdf.tgz`；结果 `rel090-517c89a3-1207-005827`。六道拦截道都是第一遍全过，Chromium 这一轮连已知的 `99-display-pywebview` 也过了。锁文件带版本号，`node.jsexe` 的缓存键变了、重编了一份，与 389b60b 那一轮的逐字节相同（8,298,942 字节，sha256 `fdb06f9f…e369f5`），`node-amaro.js`、`npm.tar.gz` 也相同。标签打在它之后只动文档与发版脚本的提交上） | 工作站：过 | 51：1410/0（跳过 1） | 762：1689/0（跳过 3） | 662：558/0（跳过 3，Chromium 153.0.8010.12） | 661：496/0（跳过 63，Firefox 155.0） | 只作记录：848：438/7（跳过 28，WebKit 26.6）：Wisp 网关一步（502 ≠ 404）、外连一步、桌面页缺文件的提示措辞、记事本 frame 的 CSP、任务管理器一步、Portal 隔离（WebKit 没有 DIP）、`89-display-portal` 的 frame 一步 | 317：253/0（跳过 31） | 工作站 1044 | 无 |
| 6bac81c（/proc 的线程目录不再套 `task`（2281ac8）与 agent 桌面工具 `run` 带桌面的 `LANG`、`launch` 带 `files`（bfa6bd1），嵌入方 12-07 报的；其后到 main 的 4db7a32 只动文档、`prototypes/` 与一个没有桌面条目的图标；按 `affected` 的计划：单元 18 个文件、集成 114 个、两个浏览器全部步骤；工作站，`agentproc-6bac81c-1207-040155`，程序包 `apps-sc3g-deck-pdf.tgz`，Chromium 153、Firefox 155） | 2.5 | 17：596/0 | 571：1690/0 | 675：557/1 | 455：496/0 | — | — | 706 | Chromium 只败已知的 `99-display-pywebview`（frame 模式等窗口关掉超时）；集成里 agent-desktop 新加的 `%F` 一段（本地与远程）、syscalls 与 python-proc 的 /proc 断言都过 |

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

11-24 又两处，同一个原因（agent 的桌面工具合并之后的门槛，cc616ed 一轮）。这天同样的量法（每 20 ms 比一次，110 秒）得到约每 32 秒
被拨前 2.7–3.1 秒（4 次，共 11.6 秒），比 11-22 的大。集成 `syscalls.test.ts` 的“墙上时钟跟随宿主”第一条断言得 −3251.7 ms：内核至多
每秒比一次，宿主时钟刚被拨过、还没到下一次比较时盒里的钟就落后这一截；判定改成问到跟上为止（至多 3 秒，按单调时钟）；在本机把
`Date.now` 拨前 3250 ms 复现（−3249.6 ms），改后同样拨时钟通过。Firefox 的 `98-agent-desktop`“提示在闲下来之后消失”败（提示还在）：
那一步的时限是测试进程里按 `Date.now()` 算的，留给提示消失的余量 3000 ms，与量到的单步一般大——与时钟被拨相符，没有证实：本机
（Chromium）拨前 3250 ms 时通过，拨前 6500 ms 才败出同样的报错（`{ mark, top }` 不为 0）；时限改用 `performance.now()`，同样拨
6500 ms 通过（fab035b）。其余按 `Date.now()` 算时限的随后一并换掉，并加了检查（上面“宿主时钟被拨”）。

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
- 查清（测试自己的竞争，已改，11-29）：Chromium `99-display-wordcraft` 满载时汉字插到句子中间、或存下的文档里没有汉字。步骤混用两条输入的路：页面的点击与组字提交（屏幕的端口）和 `box.display.input()` 注入的按键、Ctrl+S（内核 Worker 的消息），两条路到合成器的先后没有保证，机器一挤就交错。改成同一次交互里点击、按键、组字提交与存盘走同一条路，产品不改；别的步骤里混用的地方逐处清点过，其余的中间都等了看得见的条件。规矩见“怎样加测试才会被选到”。
- 查清、已改（测试自己的毛病，11-30）：WebKit 记录道里 frame 模式的步骤败在 `pointerReaches: the pointer never reached the screen's document`：WebKit 把指针事件的 `clientX/clientY` 截成整数，帮手（`tests/e2e/frame-focus.mjs`）按小数比、差 0.5 以内才算到，坐标带 .5 以上小数的点永远等不到；frame 的文档其实收到了事件（10 秒里三百多个 `pointermove`，那一点上面也没盖东西），产品没毛病。帮手改成差 1 像素以内算到、来回挪 2 像素（两处位置隔 2 像素，另一处的事件不会被认成这一处的）。`99-display-shell-files`、`99-display-shell-notepad` 的 OPFS 几步在 WebKit 败在 `ENODEV: the origin private file system is not available`：WebKit 的非持久上下文里 `navigator.storage.getDirectory()` 一律 `UnknownError`，外壳照常降级；步骤改成先探测：回收站一步只略去“别处的文件要问”那一段并登记跳过，此电脑一步与记事本的两步（OPFS、目录句柄）整步登记跳过。`99-display-shell-places`（位置图标那一批新加的）在 frame 模式下一律事后把 frame 挪进屏幕的元素，WebKit 26.6 没有 `moveBefore`，两步败在 `attach()` 的 `EOPNOTSUPP`；改成没有时用 `{ url, parent }` 直接建在里面（别的步骤文件历来这样做）。这几类从加进来起在 WebKit 就败，按改动的门槛不含 WebKit 一道，到整套才看到（失败的文件单独跑，在这一版之前的主干 bdfe4c1 上同样败）。本机 Chromium 核对过改后的路：强制当作没有 OPFS、强制当作不能挪，各步照样过或带原因跳过。改后（候选 8df58a8，`w48-8df58a8-1130-122644`）WebKit 记录道跑用到帮手的 29 个步骤文件：146 过 4 败（改前同样这些文件败 24 条），`pointerReaches` 的报错 0 条，OPFS 的 6 处带原因跳过，“位置”5 步都过。
- 查清（测试自己的时序，已改，11-30）：Firefox `99-display-shell-picker` 页面模式“记事本的打开与另存为”一步（主干头 46b1125 的整套，满载，`w48-46b1125-1130-114423`）：选了 `b.md`、页面已显示出它的内容，断言里窗口的标题与文件却还是原来的（`note.txt - Notepad`）。标题由页面经它的端口告诉显示，步骤读的 `box.display.windows()` 走内核链路，两条路不保先后，而步骤在页面的状态之后只读了一次。证据：把页面发出的 `title` 消息拖 300 ms（`context.addInitScript` 里改 `MessagePort.prototype.postMessage`，不入库），本机 Chromium 这一步在页面与 frame 两种模式都必败，断言与差异同工作站那一次；`99-display-shell-notepad` 的“打开、打字、存盘”一步也败（标题上的记号只读一次），`99-display-shell-files` 带着延迟不败。两个文件里这类读法改成等到（`titled`，原有的几处等待并进去），带着延迟全过。产品不改。规矩见“怎样加测试才会被选到”。
- 查清（测试自己的读法，已改，11-30）：不带程序包的 Chromium `99-display-shell-notepad` “目录句柄”一步报 `NotReadableError: The requested file could not be read…`（同一轮整套）。连着六次“打一个字、存”之后，步骤自己在页面里轮询 OPFS 上的 `f.txt`：`getFile()` 取到快照之后盒子又存了一次，快照就读不了（浏览器的规矩，[local-dir.md](local-dir.md)；产品读时会重取）。证据：快照取到后停 100 ms 再读，本机 Chromium 必败在同一处、同样的报错；读法改成遇到 `NotReadableError` 重取快照再读（`onDisk`），带着停顿全过。修得不全：补跑的整套（f4e6e75）里 Chromium 同一步又败，这回是 `NotFoundError`。不经盒子在本机 Chromium 量：一边反复 `createWritable()` 替换一个 OPFS 文件、一边读，8 秒 6600 多次读里 68–79 次 `text()` 报 `NotFoundError`（正在替换的那一下；`getFileHandle()`、`getFile()` 一次不败），停 100 ms 再读的才是 `NotReadableError`。读法改成 `text()` 报这两种都重取（3fff48d）：同样的写入下 3970–4718 次读、重取 35–44 次、一次不抛。同一件事在产品里也有：盒里读这样的文件原先约 9% 得 `ENOENT`，见 [local-dir.md](local-dir.md)“缓存与外部修改”。
- 查清（产品的问题，已修，11-30）：Chromium `99-display-shell-picker` 的“file chooser (page): by the keyboard alone”超时在“the chooser, the keyboard in its list”（候选 9eb65d9 的门槛，17:00）：`Ctrl+O` 之后选择框开着、列出了文件，屏幕的 shadow root 里却没有任何元素有焦点（步骤打出的状态里 `active` 是 null）。这一步是 c0b5167 加的，工作站此前 25 轮都过。本机 Chromium 把这个步骤文件 6 份同时跑、连跑 10 轮：候选 60 遍败 1 遍，`page.ts` 换回主干的 60 遍败 2 遍，状态相同——与那次候选无关。根因在外壳：选择框是模态的，它一出现记事本的内容就成了 `inert`，浏览器随后把焦点从里面拿走（落到文档的 body，屏幕之外）；桌面把键盘交给选择框的那一步（`desktop.ts` 的 `keyboard()`）要等框的内容在、显示听到了页面最近的键盘词才做，而且只从屏幕内部接手焦点——文件窗口的脚本这时还没载入（平时靠空闲时预载，机器一挤就没轮到）或键盘词还在路上，轮到它时焦点已经掉出去，它就不动了，选择框要点一下才有键盘。把 `desktop.files.js` 的应答拖 1.5 秒，这一步 3 遍必败、状态相同。修法（3cd52ff）：布局时焦点在被模态窗口盖住的窗口内容里的，屏幕先收到自己的元素上（`page.ts` 的 `layout()`，同窗口消失、隐藏时的做法），等框好了再交过去。新加一步“its script late”把脚本扣到记事本失去键盘之后才放：去掉修复 2 遍必败，带修复同样的并行连跑 60 遍全过。
- 查清（测试没照产品的限流，已改，11-30）：Chromium `99-display-shell-portal` 页面模式一步超时在“the chooser once the handler stopped”：工作站重启 WSL 之后的头一轮（`w48-3cd52ff-after-1130-180953`；同一棵树重启前那一轮过，此前 24 轮都过；本机顺序 12 遍、4 份同时 32 遍不败），随后在工作站上只跑这个步骤文件又败。给超时的报错补上已有的窗口、各客户的输出与内核日志里门户的行（e080509）之后看到：最后那个请求被立即答 2，日志是 `file choosers were opened too often`——门户的令牌桶（`PORTAL_LIMITS`：深 8，每 500 ms 回 1）。这一页连着要 10 个选择框，第 10 个要到头一个之后满 1 秒才有令牌；机器快了四分之一之后，10 个请求在 1 秒之内就都到了。产品不改；步骤在每个请求之前按 `PORTAL_LIMITS` 记自己的账，桶里没有就等到有（7547382；压测的那个程序不记，它本来就是要被桶挡的）。改后工作站上这个步骤文件连跑 5 轮都过。机器变快才露的测试毛病，这是头一条；再有先想到这一类。
- 查清（机器，不是树；11-30 15:35 起的一轮）：候选 a73889e 的门槛第一轮（`w48-a73889e-1130-153354`）整机慢。用时 500 ms 以上的同名步骤合计，是 2228a09 那一轮的 1.73 倍（Chromium，350 步）与 2.28 倍（Firefox，196 步），头两分钟就是 1.5–1.7 倍；今天别的几轮之间只差 5% 上下。三条计时断言因此超线：Chromium `99-display-shell-notepad` 的“1 MiB 里打一个字到下一帧”中位 104.8 ms（上限 100；工作站 38 轮里中位 35.6，此前最大 97.5 与 92.4，都在各道同时跑的轮里——这一条的余量本来就薄）；`99-display-webgpu-apps` 页面模式两个窗口一步，窗口 1 相邻两次呈现平均 70.2 ms、中位 34.0（上限 60；250 轮里中位 16.7、99% 不超过 29.3、此前最大 32.2）；Firefox `85-limits` 映射到内存上限一步主线程最长停顿不小于 200 ms（288 轮里中位 9、最大 45）。原因在 Windows 宿主：主外壳 `explorer.exe` 占着 9–21 个逻辑处理器，全机 100%、其中内核时间八成多，每秒缺页十几万到三十万次，句柄约 14 万个（15:55–16:00 量的；它从什么时候开始的不知道，这一轮开头就已经慢）；工作站里 `vmstat` 的 `st` 是 0，看不出来。它 16:01:07 换了新进程（不是这个会话做的）之后，同一棵树补跑两条浏览器道（`w48-a73889e-1130-160813`）全过，同名步骤的用时回到 2228a09 那轮的0.8 倍上下（只跑两道、分片更多），那三项是 43.2 ms、16.7 ms、12 ms。同时看到的另一处：宿主上 WSL 的 `wslhost.exe`（2.7.11）有 15 个线程自 11-21 起各占满一个核（每秒两百多万次读不到字节的读，全是内核时间；它名下除了一个控制台宿主没有别的子进程），一直在——此前各轮的“平时速度”是带着它量的。11-30 18:07 用户同意后重启了 WSL（先正常停掉在跑的容器，Windows 上 `wsl --shutdown` 再拉起；做法在 [handover.md](handover.md) 第 6 节）：它没了，WSL 空着时整机的处理器占用从 75% 落到 6%。重启前后同一棵树、同一份计划各跑一遍（`w48-3cd52ff-1130-174849` 与 `w48-3cd52ff-after-1130-180953`）：Chromium 一道 331 秒变 268 秒（后一轮里还有一步 30 秒的超时），Firefox 321 秒变 227 秒，整轮 690 秒变 488 秒；用时 500 ms 以上的同名步骤是原来的 0.76 倍（Chromium，218 步）与 0.74 倍（Firefox，187 步）。11-21 到 11-30 之间各轮的用时与计时类的数字是带着那 15 个核的空转量的，不要和此后的直接比。再遇到整轮各步普遍变慢、计时断言成片超线：先拿同名步骤的用时和前一轮比，再到 Windows 主机上看处理器（`Get-Counter '\Processor(_Total)\% Processor Time'`，各进程两次 `TotalProcessorTime` 之差），不要先去改断言。
- WebKit 记录道还败、没查的（11-30，帮手修好之后；记录道不拦合并）：`99-display-shell-tasks` 页面一步进程数到不了 40（`Processes 20 / 40`）；`89-display-portal` frame 的会话总线一步（`0 !== 1`）；`99-desktop-page`“没取到的文件叫得出名字”一步（WebKit 的动态导入失败不带地址，页面只能说“电脑没能启动”；12-01 随“启动更快”一批改掉了，见下面“预载标记”一条）；帮手修好后才走得到的两条：`99-display-webwin` frame“屏幕的文档晚到”一步（12-01 随键盘交接的根治 034b91a1 第一次通过；此前）`clickIn` 等不到 iframe 得焦点，`99-display-shell-notepad` frame 一步在 frame 的文档里记到 `style-src-attr inline` 的 CSP 违规（Chromium、Firefox 没有）——这一条查清了（11-30，带探针在 WebKit 单跑这个文件，`w48-probe-cc9d74d-1130-123745`）：违规的位置是记事本里 Tab 键那一句 `execCommand('insertText', false, '\t')`（`src/display/notepad.ts`），页面的代码没有设过 `style` 属性（`setAttribute`、`cloneNode`、`innerHTML` 都挂了探针，一次没响），是 WebKit 的编辑命令自己加内联样式、被 frame 文档的策略记了一条；制表符照常进了文本（这一步前面的断言都过），页面模式没有这条策略、不报。产品没改：换成 `setRangeText` 就丢了浏览器的撤销；步骤在 WebKit 的 frame 里仍败在“没有违规”那一句。
- 查清并改掉（产品，12-01，“启动更快”一批合入之前）：WebKit 里页面 `<head>` 的 `<link rel="modulepreload">` 让一次没下成的脚本被以后每次重载沿用。这一批起先给演示页加了三行这样的标记，WebKit 记录道里 `99-desktop-page`“没取到的文件叫得出名字”一步因此换了败法：四种情形共用一个上下文时，前一次载入成功的 `screen.js` 被直接拿来用（路由被问 0 次，页面记到的那次请求 1 ms 内就完成），拦不住，页面照常起来；每种情形换成自己的上下文之后，`screen.js` 被拦掉、去掉拦截、点“重试”（`location.reload()`），仍报同一个文件没下到。探针（WebKit 26.6；`w52-exp2-1130-225547`、`w52-base2-1130-225950`、`w52-exp3-1130-232809`）：带标记时连着重载三次（其间等 5 秒）、`location.replace`、等 20 秒再重载都失败，服务器一次没被问到；去掉标记、或把标记换成 `<script type="module" async src>`，重试一次就起来；先去 `about:blank` 再回来也起来；主干（没有标记）重试一次就起来。演示页与 README 换成模块脚本（两种写法一样快，`desktop.md`“演示站的桌面页”的“启动时的请求”）。同一批里页面装载模块失败、浏览器的报文又没带地址时补上地址（WebKit 的报文只有 `Importing a module script failed.`），这一步原先登记的“WebKit 里说不出文件名”也就没有了；步骤的四种情形各用自己的上下文（前一次载入取到的不顶替没来的文件）。
- 查清并改掉（产品，12-01，同一批）：WebKit 里一个模块到了但还没装好时再 `import()` 它，会再向服务器要一次。`12-boot-order`“不预载的 `attach()`：脚本与画师各要一次”一步在 WebKit 记录道 8 次里败 6–7 次（`desktop.js` 两次；`screen.js` 先导入时偶尔换成 `shell.js`）。带页面时间线的探针（`w52-exp3-1130-232809`、`w52-exp4-1130-233222`）：重复的请求正出在“屏幕自己的 `import()` 早于提前的那次导入完成”的那些次，提前的导入先完成的不重复。`attach()` 改成等它要用的模块都到齐再接屏幕（`src/api/display-load.ts` 的 `PageModules`，每个模块只要一次）：同一轮里 16 次 0 次重复，不改的对照 8 次 7 次。Chromium、Firefox 本来就不重复。测试里 WebKit 的缓存被拦截关掉，所以看得到第二次请求；缓存开着时它多半由缓存答复（推断，没量）。
- 查清（机器，不是树；11-30 夜里到 12-01）：WebKit 记录道里量时间的两处读到 3–4 秒——`50-signal-poll` 的 `alarm(1)`（`CHECK failed: el >= 950000 && el < 3000000`，`tests/programs/spin.c:148`）与 `45-python` 信号一条的 `sleep interrupted after 4`，各见一次（候选 50c5537c 的门槛、41a79358 的 WebKit 整道）。工作站（WSL）的墙上时钟在被周期性前拨（上面“宿主时钟被拨”）：12-01 00:13 在宿主上直接量，42 秒里一次 ＋1.993 秒；8 片并行的探针（`w52-exp6-1201-000459`）里各片在同一时刻量到盒里的 `sleep 1` 是 3.9 秒（约每 35 秒一次），而从外面看整条命令只用了 1.2 秒。WebKit 的宿主时钟跟着墙上时钟走（`architecture.md` 缺口 16 里“还在的”），盒里连单调时钟也跟着跳；Chromium、Firefox 不跳。与树无关：探针里页面预取镜像开头的开与关都碰到，约一千次起盒子没有一次卡住或变慢。
- 查到卡在哪、没查到底、没有改（12-01，工作站，WebKit 26.6；主干上也有，记录道不拦合并）：`99-display-shell-tasks` 页面那一步一次起 40 个 `sleep`（`fill()`），约一半的情形等满 300 秒，另一半败在 `Processes 19–27 / 40`。主干与各候选一样（两棵树轮流跑过），页面预取镜像开头与否不相干。是两件事，都出在内核建进程内存的那一句（`kernel/mempool.ts` 的 `new WebAssembly.Memory({ shared: true, … })`）。(1) 起不满 40 个：WebKit 一页同时能持有的共享内存按最大值算额度（`architecture.md` 缺口 3），到头抛 `RangeError: Out of memory`。独立页面重量了一遍，主线程与 Worker 一样：最大值 4 GiB 的 15 块、2 GiB 的 22 块、256 MiB 的 125–126 块、64 MiB 的建到 400 块没到头。进程内存的最大值默认 2 GiB，多出来的进程等 2 秒后 `started` 报 `ENOMEM: cannot allocate memory for a new process`：默认的最小复现里起来 23–32 个，真实步骤里 22–28 个，这一步在 WebKit 里本来就过不了。最小复现约 340 轮里另有 9 轮 40 个几乎全起不来（0–10 个），报的是 `ENOMEM: cannot allocate memory for a new task`，即系统调用通道的共享内存也分不到（额度见底时别的分配跟着失败，缺口 3 里记过；这 9 轮没有单独查）。(2) 等满 300 秒：内核线程进了那一句不回来。证据（加了跟踪的树）：内核的最后一行是 `create: Memory max 32768 begin`，后面没有 `ok` 也没有 `refused`；内核每打一行都在一块共享内存里留底，卡住之后页面读到的最后一条就是这一行、开始与结束的序号相同（打日志已经返回，人在构造函数里），留了底的 54 轮卡住无一例外；卡住后留着不动 45 秒，浏览器容器里约 280 个线程几乎全在睡（futex／poll；每 4 秒一份的 12 份线程表里 11 份没有一个在跑、1 份有 1 个）。页面主线程与同页另一个 box 的内核照常。不是内核在同步等嵌套的 Worker 起来（`new Worker()` 不到 1 ms 就返回），也不是消息没送到。“总是 9 个”：`fill()` 的头 8 个拿的是池里留着的 8 块内存和 8 个复用的 Worker（不用新建），第 9 个新建一块、成了（用了 7.6–8.6 ms），第 10 个再新建就不回来（两遍跟踪一样）。(3) 最小复现（先起 20 个 `sleep` 杀掉，再一次起 40 个；每轮新开一个浏览器上下文）：默认 46/162 轮卡住（多数卡在这 40 个里的第 6 个）；真实步骤 15 遍里 10 遍卡。跟着变的：关掉进程 Worker 的复用（`workerReuse: false`）0/50 轮、真实步骤 0/5（败在 `Processes 24–32 / 40`）；一个个起（等上一个 `started` 再起下一个）0/20；前面不起不杀 0/20；杀完等 5 秒再起 1/20；8 个一组地起 3/20（都卡在头一组里）。Firefox 155.0 20/20、本机 Chromium 158.0.8127.36 15/15 起满 40 个。(4) 不相干的：额度到没到头——把进程内存的最大值限到 256 MiB、64 MiB，不卡的轮里 40 个全起得来，照卡 4/20、2/20，所以它与 (1) 不是一回事；`terminate()`——从不调它也卡 5/20（晚 4 秒调则 0/20，但被杀的 Worker 活着、它们的内存收不回，只起得来 0–13 个）；Worker 对象被回收——留着所有结束了的 Worker 的引用照卡 13/50。(5) 没查清：WebKit 里为什么不回来（拿不到原生栈）。上游主干的源码里，建内存时“快内存”的名额用完或地址预留不成，会先同步做一次整堆回收再试（`WasmMemory.cpp` 的 `tryAllocate`，共享的内存也走这一段），被拒的那些次每次 2–10 ms（5536 次里 5526 次）与此相符；卡在这条路上是推断。为什么要有复用的 Worker 才卡也没查清（与各组实验都不矛盾的一种说法：复用的 Worker 的堆里还留着上一个进程的内存，它接新进程的时候内核正好在建内存；没验证）。纯 JS 的复现没做出来（嵌套 Worker、`Atomics.wait`、在共享内存上实例化、`terminate()`、留垃圾，约 150 轮 0 次），没有能交给上游的最小例子。真 Safari 是同一个引擎，推断会一样，没有实测。(6) 关复用的代价（同机交替 6 轮的中位数，复用开 → 关）：WebKit 里 `/bin/true` 顺序起 1.05 → 4.63 ms／个，一次 8 个 0.93 → 2.38 ms／个，三段管道 7.8 → 21.8 ms／条；Firefox 1.06 → 5.70、1.40 → 4.91、8.3 → 31.1。产品与这一步都没改，怎么办等项目所有者定（`handover.md` 第 3 节）。(7) 原来猜是同一件事的另三步：`12-worker-reuse`“120 个进程”报 `the job never started`（进程表问得到、作业没起来），像 (1) 不像内核停住（推断；工作站同一棵树单跑 6 遍全过，没复现出那条报错）；`44-fetch-net` 的 K2、`45-python` 的 multiprocessing 没有重跑，是 (1)、(2) 还是别的没证实。日志在工作站 `w56-w-webkit-stall/logs/`（各文件头一行是当时的命令），探针步骤与跟踪补丁在同目录 `keep/`。
- 见过一次（11-30 整套，WebKit 记录道，没查）：`73-ffmpeg-webcodecs` 从“VP9 720p”一步起 6 步各超 300 秒（VP8 一步照过），这一片收尾时还挂着、机器空着，结束它的 `WPEWebProcess` 后这一道才收尾（整轮因此 2537 秒）；随后单跑这个文件各步 1–4 秒都过。`99-display-drop`“屏幕常亮”一步在候选 8df58a8 的 WebKit 记录道里败过一次（`hidden: ok,released,ok`），前一轮整套里过。同一天后面三轮（f4e6e75、a195ab7、2228a09）WebKit 里各见一次、没查的：有一片 `page.goto` 30 秒没载入开发者视图（那一片没跑）、`55-frame` 的网关与中继一步 `502 !== 404`、`99-display-shell-notepad`“存不下、1 MiB”一步等“没存上”超时（单跑时这一步在 WebKit 要 20 秒）、`12-worker-reuse`“120 个进程”一步 `EIO: image chunk 6 does not decompress`、`91-display-shell` frame 的剪贴板一步 `page.goto` 30 秒没载入嵌入页。
- 见过一次（11-30 整套，满载；单跑过，没查）：集成 `nodejs-os-perf` 的“tracks event loop milestones … ELD histogram”一条，20 ms 的定时器里一个断言不成立（推测是事件循环延迟的直方图在满载下还没采到样）。
- 见过一次（12-01，本机云端容器 4 核，全部单元文件并行；没抓到是哪一条）：单元 `agent-remote.test.ts` 的 `channel` 一组败 1 条（那一组里有带 50 ms 时限与几处短等待的用例）。当时树上只改了 `package.json`、`package-lock.json` 与 README 里的版本号，这个文件与它测的代码不读版本；随后单跑这个文件 8 遍、整套再跑 5 遍都过，同一棵树在工作站的发版回归里单元一道 1352/0。没有再现的办法，先记着。
- 查清（产品，已改，12-05）：Chromium `99-display-browser` 的 `playwright-cli` 一步偶发“快照里没有引用”（候选 520c2fa 的首跑，满载；单跑都过）：引用写成了 `f1e4` 这样，步骤只认 `e4`。这一版 Playwright（1.66 的预览版）在主帧提交新文档、而原来的地址不是空白页时给主帧换序号，此后的引用带 `f<序号>` 前缀（照样能点）；那一次 `open` 里同一页提交了两回。根因：初始的空白页（`/.blank/`）还在路上时 `Page.navigate` 到了，宿主赋了 `iframe.src`，空白页又随后提交，宿主照“空白页晚到”的老办法让它 `location.assign` 过去，两条路各提交一次。本机复现：把空白页的 150 ms 推迟去掉、转向推迟 2–8 ms，105 次导航里 4 次提交两回。改成空白页在路上时不赋 `src`，等它的招呼来了再转向（2 秒没来才照旧赋，`src/browser/host.ts`）：同样的条件 210 次 0 次，导航用时不变。
- 见过一次（12-05，同一轮；单跑候选与主干都过，没查清）：Firefox `99-display-shell-notepad` 页面模式“目录句柄”一步，连着六次“打一个字、存”之后步骤在页面里读 OPFS 上的 `f.txt`（`onDisk`），`page.evaluate` 抛 `The operation was aborted.`（Firefox 的 `AbortError`），帮手只对 `NotReadableError`、`NotFoundError` 重取。不是上面 11-30 那一条在 Firefox 里的样子：不经盒子在本机 Firefox 155 量，worker 里反复 `createWritable()` 替换、页面里读，8 秒 731 次写、1580 次读一次不抛（Chromium 153 同样的量法 3534 次读里 `NotReadableError` 531 次、`NotFoundError` 39 次）。
- 见过两次（12-05，满载的整套门槛各一次，没查清）：Chromium `99-display-browser` 截屏合成一步，全屏截图里浏览器窗口仍是占位色（`green: 0`、`placeholder: 48300`）：`w48-65db02b-1205-092703` 败在页面模式、`w48-10a27e7-1205-095659` 败在 frame 模式；同一棵树单跑这个文件 3 遍、整道 Chromium 重跑（`w48-10a27e7-1205-101901`）都过，此前两天 31 轮没见过；这两批不碰浏览器与显示一侧。浏览器窗口的内容由页内代理画（`src/browser/host.ts` 的 `captureTabRgbaInternal`，等 4 秒，等不到就留占位色），推测满载时页内代理 4 秒内没回；再见就量这一步的用时。
- 查清（产品，已改，12-06）：Chromium `99-display-browser` 的有头 `playwright-cli` 一步（“unmodified playwright-cli … headed”）偶发 30 秒等不到 Increment：box.run 一批的候选 4291080 在工作站上门槛 1 遍、单跑这个文件 7 遍，这一步败 4 次；同一时段主干 8d166a4 单跑 5 遍没败在这一步；本机两棵树合计 99 遍都过。候选在这一步的事件流（spawn、stdio、exit 的 pid 与时刻）与主干逐条相同，败靠的是主干原有的竞争：有头会话先要窗口、后登记等界面（`src/browser/host.ts`），窗口的界面若抢在回复的续体之前挂上，`attachUi` 看不到有会话在等，就自己开一个 `about:blank` 用户标签页排在自动化标签页前面，步骤点的 `tabs[0]` 是它。余量约 5 ms（回复后 4–18 ms 界面才挂上），负载决定露不露。本机在页面一侧把回复推迟 5–1500 ms：主干 9 次全败、报错原文一致；改成先登记再要窗口（`Promise.all([waitForUi(), env.openBrowserWindow()])`，8a84ef1）后 8 次全过；工作站上修后门槛 1 遍、单跑 3 遍这一步都过。另一种样子（点到了、页面里读回 `Count: 0`）工作站见过、本机没复现，没查清；再见时要失败那一刻的标签条、各 iframe 的 `#count`、进程表与事件序列。
- 见过（12-06，工作站单跑这个文件，没查清）：Chromium `99-display-browser` frame 模式“标签页进标题栏”一步（browser tabs in the title bar）报 `timed out waiting for the keyboard back in the address bar`：主干 8d166a4 单跑 5 遍败 3 遍，8a84ef1 单跑 3 遍败 1 遍；同一时段 4291080 单跑 7 遍与几轮整套门槛都没败在这一步。
- 见过（12-06，本机，没查）：Chromium `99-display-browser` 的 “browser app (frame)” 截屏一步报 `EOPNOTSUPP: window 1 is the browser`：本机整个文件在主干 8d166a4 与候选 4291080 上各跑 8 遍，各败 1 次；工作站没见过。
- 见过一次（12-05，`w48-10a27e7-1205-095659`，满载的整套门槛、程序包 `apps-sc2d-onebin.tgz`；整道 Chromium 重跑过，没查清）：`99-display-gridcraft` 选择框一步的 `saveInPlace`，`Ctrl+S` 之后 15 秒内 `乙.xlsx` 的 mtime 没变；同一个包在做的人那一轮也过。
- 见过一次（12-05，`w48-75edbdd-1205-110318`，满载的整套门槛；整道 Chromium 重跑（`w48-75edbdd-1205-112011`）过，没查清）：Chromium `42-portal-capture` 两条：往页面里 iframe 的输入框打的 5 个 `M` 只到了 4 个（`value: "MMMM"`，焦点在输入框上）；“停掉再起服务工作线程后同样”一条也败（`missing: 1`）。这一批只改内核的 itimer 与 `/proc/<pid>/status`，不碰浏览器一侧。
- 单跑 `42-portal-capture` 这一个文件过不了（12-05，原因没查）：按计划只跑它，候选 75edbdd（`w48-75edbdd-1205-111607`）与主干 dab7f33（`w48-dab7f33-1205-111743`）都败在“不显示的预览被拒……怪异模式”一条（`missing: 1`），整道里这一条都过。这个文件偶发时整道重跑，别单跑。
- 查清（测试自己的时序，已改，11-30；主干 83c2c05 与候选 c0b5167 都见过）：Chromium `99-display-shell-snap` 的 `Meta+D` 一带的超时（先前两次都在 frame 模式）：工作站上单独跑这个文件、两棵树轮流各 10 遍，候选 1 遍、主干 1 遍报 `timed out: Meta+D: all minimized`（主干另有 4 遍败在已去掉的切换面板的 `Alt` 一步，候选没有）；本机候选 32 遍里 1 遍报 `Meta+D: back, Term tiled to the left`；查过（11-30）：与 `99-display-webwin` frame 那一步不是同一个根因——工作站上那几次里 `Meta+D` 之后只有一个窗口最小化，键到了显示、只做了一部分；那一步修了之后工作站 10 遍、本机 8 遍没再出现，遍数不足以下结论；缺显示一侧处理 `Meta+D` 时的打点。后来带打点在工作站单跑 23 遍抓到 2 遍（都在 frame 模式）：按 `Meta+D` 那一刻外壳最后收到的布局里只有一个窗口显示着，另两个还原的布局晚到（一遍晚 12 ms），外壳照最后的布局只最小化了那一个——照最后的布局算是原有设计，步骤原来只等合成器一侧的 `windows()`。步骤改成等页面显示出全部窗口、Term 有键盘再按（还原的那几个布局各注入 300 ms 的延迟：不等必败），改后工作站单跑 30 遍全过；本机见过的 `Meta+D: back, Term tiled to the left` 是同一件事。
- 没查清（11-30 09:31，新见一次）：集成 `display.test.ts` 的“从 `input()` 提交中文”一条报 `the program with the keyboard has no text input enabled`（`w48-a287428-1130-090405`，满载的首跑；单跑 37 条都过；没复现；这一轮改的 `ScreenKeyboard`、`watchKeyboard` 只在浏览器的页面里跑，Node 上的集成测试执行不到；读代码的推断：测试把“提示符画出来”当作 foot 已启用 text-input，两者没有先后保证）；按这个推断把等待条件改成等到 foot 启用为止（f55a965，拿空的预编辑探到不被拒）；候选 d018f32 的回归与另外 3 遍单跑里这个文件都是 37/0，没再出现（原来也只见过一次，这几遍不足以证实推断）。
- 查清（测试自己的时序，已改，11-29）：启动时镜像按区间下载一步（`run.mjs`，原先断言至多 3 个请求）在 660e619 与 d23c0a2 的 Firefox
  门槛里各见过一次 4 个（工作站约 700 次启动里 2 次）。多出的是第 13 块，里面有 `/root` 的 `.bashrc`、`.vimrc`、`README.txt`、`demo.sh`：
  演示页把 `/root` 挂成卷，存放处是空的时候把镜像里 `/root` 的文件拷进卷，挂载后静 1 秒做第一次提交，提交要读这些文件的内容。
  机器一挤，这次提交就赶在断言之前。断言前等 1.5 秒两棵树都必现。改法：这一步先 `sync()` 把这次提交做掉，再数——至多 4 个请求。
- 查清（测试自己的时序，已改，11-29）：`77-volumes` 第一步的 `layers === gen` 在 d23c0a2 的 Firefox 门槛里败过一次（482 次里 1 次）。
  挂载后一秒内 shell 还没写东西时，“拷贝”的那次提交先落成第 1 代、1 层，shell 的提交再把这一小层并进自己的（`Volume.keep()`），
  成了第 2 代、1 层。挂载后等 1.5 秒两棵树都必现。断言改成 `1 ≤ layers ≤ gen`。
- 测试设施的竞争，已修（11-28）：浏览器步骤读测试镜像里的文件偶发 `EIO`（bb54403 的 Chromium、2472b7e 的 Firefox，都在 `46-wheels`）。
  盒里读块时 `HttpSource` 见镜像的 ETag 变了就报“changed on the server”，读文件的程序只得到 `EIO`；`serve.mjs` 的 ETag 是大小加
  毫秒的 mtime。`image-cache.ts` 有两处让同一份镜像的 ETag 中途变：(1) 两个进程同时未命中同一个键（一轮里 Chromium 与 Firefox 的
  `46-wheels` 都在开头一两分钟、各自的进程里），后写完的 `rename` 盖掉先写的，字节相同、inode 与 mtime 不同，先写的那道的页面
  读到一半就 `EIO`；(2) 命中时 `touch` 把 mtime 经 `Date` 写回，utimes 收的是双精度的秒，新写的文件约一半往回落 1 ms。证据：
  bb54403 那轮的 `wheels-wheels` 镜像 23:49:26 由那一轮新写（键变了），两道的这一步按各分片步骤用时累计都落在开轮后约 60–95 s；
  工作站缓存里那份 birth 晚于 mtime、mtime 截到毫秒（被 touch 写回过，没落），另有两份 mtime 是 `.xxx999000`（比 birth 的毫秒早，
  即落过 1 ms）。服务器没有请求日志，当时得到的是哪一种答复没有直接证据；relatime 与淘汰不是原因（命中显式写 atime，2 小时内用过的
  不删），2472b7e 时还有超限删在读的镜像（48ffa5e 已修）。复现：两个进程在空目录里同时 `cachedRootfsImage` 同一个小镜像，比各自拿到的
  inode/mtime 与最后的文件：修之前本机 30 轮 19 轮被换掉，修之后 0 轮；`serve.mjs` 加 `HttpSource` 读一块后把同样字节 rename 过去，
  下一块即 `EIO`。修法：未命中写完用 `link` 发布，已有的不覆盖；`touch` 写回 mtime 所在毫秒的中点。`image-cache.test.ts` 两条
  （模拟另一进程先发布、一个会落 1 ms 的 mtime），修之前都败。`46-wheels` 失败时另报出两份镜像各次答复的状态码与 ETag。
- 产品的问题，已修：WebKit 里 fork 炸弹一步的控制台多出 `kernel bug in fork`（1 次，d8351cf 那一轮）。页面的共享内存用尽时
  内核给子进程要系统调用通道（1 MiB）失败，没按 `ENOMEM` 处理，子进程却已登记：父进程得到 `EIO`，等这个子进程等不完。通道改在
  登记之前要，要不到即 `ENOMEM`；带堆上限的线程被拒绝时漏下的 Worker 与描述符一并修掉（`limits.test.ts`、`nodejs-workers.test.ts`）。
- 测试自己的时限，负载过高才露、没改：集成 8 路跑在 6 个线程上时 Next.js 的 `next dev` 在时限内没起来（1 次）。11-24 又 1 次（e1bd3a6 的门槛，集成 4 路）：
  `next dev --webpack` 已就绪，头一批请求（开发模式下现编页面）里有一个 30 s 没应答（`box.fetch` 的时限）；这个测试文件那一轮用了 145 s（工作站 184 轮里
  通过的中位 99 s、95% 不超过 130 s、最长 186 s）。那一轮各道比步数相同的前一轮（相当于 49d6829）慢 20–26%（集成 1011 对 803 s、Chromium 960 对 803 s、
  Firefox 819 对 671 s、整轮 1127 对 918 s），机器为什么慢没查。用例不开显示：不开显示时走得到的那一批的代码，只有挂载表变化时叫一声的钩子（没人听时什么也不做）。
  单独复跑集成通过（这个文件 107 s）。到点的是 `src/portal/client.ts` 的 `FETCH_TIMEOUT_MS`（产品一侧的时限）。
  11-24 对照“宿主时钟被拨”重查，没有复现、也找不到会因此丢请求的地方：(1) 请求路上的时限都按单调时钟——`box.fetch` 的 30 s 是宿主的 `setTimeout`；每个请求新开
  连接、带 `Connection: close`（没有 keep-alive 的竞争）；盒里 Node 的定时器按 `host.now()`，HTTP 服务器的头与请求时限按 http_parser 绑定的单调
  时钟；内核的 poll、epoll、futex、nanosleep 按 `performance.now()` 的截止。看得见拨动的只有盒里 JS 的 `Date.now()`（就是宿主的墙上时钟，
  next、webpack 都用）与文件时间（盒里的钟，跟宿主至多晚 1 秒）。(2) Node 的 worker 线程在宿主时钟被拨之后才起的，`timeOrigin + now()` 仍与主
  线程一致（工作站隔着一次 3342 ms 的拨动，差 0.9 ms），`hostNow()` 不会在内核与进程之间分叉。(3) 注入：`scripts/clock-step.ts` 把测试进程、内核
  （盒里的钟跟着走）与盒里 Node 的墙上时钟一起拨（本机核对：盒里的 node 4.5 s 里 `Date.now()` 多走 20 s，`date` 跟着），工作站上每轮删掉 `.next`
  重起 `next dev --webpack` 发同样的头一批请求：拨 3 s/4 s、10 s/5 s 各 4 轮（每轮碰上 3–6 次拨动），3 s/1 s 24 轮（每轮 16–19 次，合计约 440 次拨动），
  不拨 8 轮（其中 4 轮碰上工作站真的拨动），全部应答；首页现编 8.8–11.2 s，`/dyn` 3.8–4.7 s，`/api` 0.5–0.9 s，拨不拨一样。门槛里两次失败都在整套并行的
  负载下，这些试验是轻载的，所以只能说时钟被拨不是充分条件。剩下的推测是负载：轻载时首页现编约 10 s，失败那一轮这个文件用了 145 s（中位 99 s），离 30 s 只有
  三倍的余量；没证实。测试改成请求失败时报出各请求的发出时刻与用时、next 的输出，再出现时看首页是现编得慢还是没有应答。
- 没查清（Firefox）：`56-lite` 的“page stays smooth”页面定时器晚了 306 ms（上限 100 ms）1 次（11-24，e1bd3a6 的门槛；那一步空转的循环用了 17.6 s）。
  工作站 184 轮里中位 20 ms、95% 不超过 54 ms，此前最大的是 83 ms 与下面 Firefox 崩溃那一条里的 113 ms。光是机器忙解释不了：循环用了 18.0–24.0 s 的
  另外五轮，定时器最晚 83 ms。`lite.worker.js` 与 `process.worker.js` 同合入之前逐字节相同；`lite.js` 变了（`BoxDisplay` 多四个方法，这一步不调）。
  单独复跑 Firefox 一道通过（循环 9810 ms、最晚 29 ms）。再出现先看循环的用时：不慢而仍超限的按新问题查；断言本身排在后面加固。
  11-24 对照“宿主时钟被拨”重查，不是它：晚多少是页面里 5 ms 的 `setInterval` 相邻两次回调的 `performance.now()` 之差（单调时钟），墙上时钟被拨
  进不来，若是 `Date.now()` 跨了一次拨动，差会接近 3000 ms 而不是 306 ms。工作站 Firefox 155 同一种循环，页面的墙上时钟按 3 s/2 s 拨（init script）
  15 轮、不拨 15 轮（其中 3 轮碰上工作站真的拨动 3.1 s），循环 4.7–7.3 s，没有一次晚 30 ms 以上；本机 Chromium 拨动落在循环里也一样。是不是负载下
  主线程被占（GC、内容进程被换下）没取证。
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
  11-23 又 1 次，在别的步骤上：指针锁那一批合入前的 ad1410d 一轮（过 393、败 2），`56-lite` 的 “an isolated page with fallback” 一步 `Target crashed`，
  同一分片的前一步“page stays smooth”页面定时器晚了 113 ms（上限 100 ms；此前 154 次都不超过 79 ms）。这两步走不到那一批改的代码
  （`lite.worker.js` 与两个核心 Worker 逐字节没变）；内核日志最近的两条仍是那一处签名，但 WSL 上它的时间戳对不上真实时间，没法确认就是这一次。
  11-27 又 1 次：测试减肥那一批的 48ffa5e（工作站，过 259、败 1，又是 `12-worker-reuse`），单独复跑这一道 351 步全过。
  没有单独复跑：改掉另一处测试竞争之后的下一轮（87678bd）Firefox 整道 395 步全过。
  同日再 1 次：foot 那一批合入前的分支一轮（10cb3bc，过 256、败 4，另 3 条是那一批自己的、已修），下一轮（915372e）整道 369 步全过。
  11-26 又 1 次：wgpu 合入的门槛改正测试之后那一轮（af1c53d，过 359、败 1），单独复跑这一道 458 步全过。
  11-27 又 1 次，在 `72-webcodecs` 的 “boot({ webcodecs: false }) leaves the device out” 一步：WordCraft 第一部分合入的门槛（6f3da62，
  过 388、败 1），内核日志是同一处签名（`DOM Worker` segfault at 8，低位 `b30`）；与 Chromium 一道一起单独复跑，这一道 464 步全过。
  11-23 又 1 次：Blob 绕法那一批合入前在它自己的树上的第二轮门槛（过 413、败 1），`56-lite` 那一步 `Target crashed`，内核日志是
  同一处签名；单独复跑这一道 414 步全过。
  11-24 又 2 次，都在 600 个进程一步：网页窗口那一批合入前在它自己的树上的两轮（提交不在 main 上；过 277、败 1 与过 349、败 1），
  内核日志里对得上后一轮的一条是同一处签名；后一轮的树单独复跑这一道 435 步全过（跳过 21）。
  同日再 1 次，也在 600 个进程一步：agent 起的新窗口那一批合入前在它自己的树上的第三轮（内容同 38c2514；过 302、败 1，同一分片余下的没跑），
  内核日志没有对；单独复跑这一道 439 步全过（跳过 22），合入后的树（7e89502）那一轮整道过。
  同日再 1 次，也在 600 个进程一步：网页窗口拖过 iframe 那一批合入前在它自己的树上的第一轮（过 285、败 4，其中 1 条是那一批自己的步骤、已修）；这次同一
  分片后面的步骤照跑，`40-outbound` 的两步败在 `Target page, context or browser has been closed`；内核日志没有对。没有单独复跑：下一轮整道（443 过，
  败的 1 条又是那一批自己的步骤）没有再崩。
  11-30 又 1 次：接手后补跑的整套（f4e6e75，过 245、败 11），`12-worker-reuse` 的“120 个进程退出与被杀”一步 `Target crashed`，同一页后面的 `40-portal-streams`、`41-udp` 共 10 步败在页面已关，那一片余下的没跑；在只多一处测试修正的 3fff48d 上整道重跑 440 步全过（`w48-3fff48d-1130-131345`）。宿主内核日志没看。
  同日再 1 次：候选 a73889e 的门槛第一轮（过 439、败 2，另一条是上面“机器，不是树”一条里的计时断言），`56-lite` 的“an isolated page with fallback”一步
  `Target crashed`（第三次落在这一步），同一页后面的步骤照跑；补跑整道 440 步全过。这回内核日志对上了时间：WSL 上内核日志的时间戳比开机秒数
  多出两天多，直接换算不准，改拿同一轮容器启动时的 `eth0: renamed from veth…` 记录对 `docker inspect` 的 `StartedAt`（另拿预览与演示容器
  14:15:53、14:17:12 的启动核对，差 1.5 秒以内）：同一处签名（`DOM Worker` segfault at 8，低位 `b30`）落在 15:40:51，正在两次查看之间
  （15:40:29 还没有失败，15:45:53 已有）。照这样换算，今天这个签名共 4 条：12:42:31（f4e6e75 整套里 `12-worker-reuse` 那次）、13:18:47
  （3fff48d 两道那一轮）、13:59:25（2228a09 那一轮）、15:40:51；中间两轮 Firefox 都全过——段错误不一定落在步骤正用着的页面上，实际发生的比败出来的多。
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
- 原因查明、夹具升级后消除（上游的程序，集成；[rolldown-wasm-panic.md](rolldown-wasm-panic.md)：绑定 1.2.19 带的 `parking_lot_core` 0.9.12
  在 wasm 上一停靠就 panic，盒里空操作的 `sched_yield` 让它更容易撞上；夹具升到 Vite 8.4.0、绑定 1.3.4 后没有这条路）：
  `nodejs-vite.test.ts` 的“builds the project as native Node does with the same binding”在整套里
  败 1 次（11-21，matplotlib 一批合入前的分支一轮，3e1f936；那一批没改 `src/`）：盒里 `vite build` 时 Rolldown 的 wasm 绑定 panic，
  `parking_lot_core-0.9.12/src/thread_parker/wasm.rs:26: Parking not supported on this platform`，随后 `unreachable`。那个文件是
  parking_lot 给没有线程停靠的 wasm 目标的实现：锁一有争用、要停靠线程时就 panic，所以要两个线程恰好抢同一把锁才出现。绑定是
  npm 上发布的 `@rolldown/binding-wasm32-wasi`，不是这里编的。下一轮同样的用例过了。
  第 2 次（11-22，图形界面一期第 3 步之一的门槛，c7c6efb）：同一个 panic 出在 `nodejs-frontend.test.ts` 的 react-ts 模板 `npm run build`，
  单独复跑集成一道通过。
- 多半查清（宿主一侧，集成，缺 CPU）：`nodejs-workers.test.ts` 的“delivers what threads post just before they end (BroadcastChannel)”单跑
  集成一道、11 路时败过 3 次（11-21 的 976782b 一次，11-25 的 070b214 两次），都是 20 s 到了进程 `exit null`；整套里与按 3 路
  单跑都过。用例走 `boot()`、不经镜像，起 50 个线程、各起一份 Node 运行时。“分到的 CPU 不够”在本机证实到这一步：用 cgroup
  的配额只给这一例一个核的一部分，它就以同样的样子败——20 s 时没跑完，随后正常结束（`all 50`、退出 0），18 s 时的线程清单
  里还有 20–44 个线程在跑 JS（`-, channel request` 或 `idle`），一次也没挂住。门槛上那 3 次没有线程清单，是不是这样要等下一次。
  11-27 Node 宿主起 Worker 变便宜（[process-start.md](process-start.md)“Node 宿主的新 Worker”）后整例 CPU 10.7–11.6 s →
  8.5–8.7 s。各种限制下的墙上时间（改前 → 改后，4 核 16 GB 的云端容器）：空闲 2.85–3.03 → 2.26–2.32 s；`taskset` 1 个核
  10 遍 9.7–10.5 → 6.8–8.4 s；配额半个核 5 遍 19.8–21.6 s（4 遍过 20 s）→ 16.8–17.9 s（都没过）；0.4 个核 5 遍 25.5–27.5 →
  20.0–22.1 s（都过 20 s）；旁边跑集成一道 `full` 11 路时循环 60 遍都过，中位 3.9 → 3.4 s、最慢 9.2 → 5.9 s。所以要的 CPU
  从平均约半个核降到约 0.42 个核：会少败，更挤的机器上仍会。再败时看 18 s 的线程清单（几十个线程、多在跑 JS 是慢；只剩主
  线程在 `wait_events` 是挂住）与 `/tmp/last-words.js.state`（丢了消息是“49 条、50 个已结束、都是 0”）。不经 `npm run regress`
  （它自己去掉，见“和工作站一样”）在本机跑这一文件，要去掉 `NODE_OPTIONS` 里的 `--max-old-space-size`，否则堆上限那一例必败
  （[limits.md](limits.md)；起 box 时有警告）。
- 查清（测试自己的竞争，已修）：`55-node-workers` 的同步调用在 Firefox 里败过 2 次（11-22）。步骤只等一次 `Atomics.wait`：worker
  在 `store(flag, 1)` 与 `notify` 之间被耽搁时，主线程看到 flag 就取走回话（`not-equal`），下一次调用的等待随即被上一次迟到的 notify
  叫醒（`ok`，flag 仍是 0），回话还没发，`receiveMessageOnPort` 得 `undefined`。原生 Node 照样（store 与 notify 之间加 200 µs 即可复现）；
  Firefox 里 `not-equal` 约占 1.5%（Node 0.05%–0.5%）。步骤与集成用例改成循环到标志置位再取（dc23b6e、498329a）；按这个比例折算的
  失败率比见到的低约 4 倍，修后再出现就是别的原因。查的途中另修了一个真问题：收件线程阻塞时未取的消息超过 16 KiB 就同步取不到
  （环后面加溢出区，03ffb94）。
- 没查清（WebKit，只作记录）：`93-display-popup` 开第三个浏览器上下文时页面 30 s 没 load 1 次（11-22，弹出窗口那一批合入前的
  记录轮 8d0abc5），单跑过了。11-23 又 1 次，在 `91-display-shell` 的 frame 一步（嵌入页 30 s 没 load；拖入那一批合入前 b0f136d 的记录轮）。
- 浏览器步骤 `95-display-gl` 的两点：无头的 Firefox 没有 X 显示就没有 WebGL，这一步自己起 Xvfb（机器上没有就跳过并写明）；Playwright 的
  Firefox 有时不报 Worker 的 close，“GPU Worker 收掉了”按 2 s 内还答不答 `evaluate` 判断。
- 浏览器步骤 `96-display-gl-apps`：raylib 与 Dear ImGui 的示例在页面上的帧、截图与键鼠，外加一步数字（raylib 每帧只读一次键的状态，
  同一帧里按下又松开它看不到，测试按住 60 ms）。`95-display-gl` 二期第 2 步加了三步：gles3-check、第 3 版 `wl_compositor` 上的帧、
  几秒后帧仍上页面。单元 `gpu.test.ts` 的 `gpu-calls.json` 是每条 GLES 命令在 GPU Worker 里产生的 WebGL 调用序列，执行端改了要
  `GPU_CALLS=write` 重记、看过 diff 再提交。
- 不带程序包的一道：`77-volumes` 的三步用到 BusyBox 的 find、stat，没有 demo/apps 时却不跳过，从加这些步骤的 185f780（11-21）起就败；
  按改动的门槛原来不跑这一道，所以一直没被看到。已修：没有 busybox.wasm 时这三步跳过，并在原地补上它们留给后面的状态（8e411ac、e3ca918）；改了的步骤文件本身现在也在这一道跑。
- 浏览器步骤 `98-audio`：回归的浏览器镜像里没有声音服务，Firefox 的 AudioContext 跑不起来，出声的核对带原因跳过（只核对“听不到时程序不卡”）；
  Firefox、WebKit 真出声要另跑一轮带 PulseAudio 空设备的镜像（工作站上 `h5box-playwright:1.63-all-au1`，Dockerfile 在 `au1/pw-image/`）：
  `regress.sh … --plan-file <只含 98-audio 的计划> --browser-image h5box-playwright:1.63-all-au1`，约 45 s。无头 Chromium 不管自动播放的开关都放，
  Playwright 给 Firefox 的配置也让它总放：两家自己的规则看不出来（[audio.md](audio.md) 的“要人测”）；容器里 Firefox 的上下文约 2 s 才跑起来；
  关掉的上下文的 AnalyserNode 留着最后的数据（步骤按新流的采样率认）。`tests/e2e/audio-bench.mjs` 是量数用的，不在回归里。集成测试
  `ffmpeg -f oss` 一条要程序包里的 ffmpeg 带 oss 输出（`apps-g9-au1` 起），旧程序包下失败；`sdl3-demo --beep` 一步在旧程序包下带原因跳过。
- 浏览器步骤 `99-display-ime`：无头浏览器里没有真的输入法。Chromium 用 CDP 的 `Input.imeSetComposition`、`Input.insertText`（浏览器自己发的组字事件），
  再跑一遍页面里造的组字事件；Firefox、WebKit 用 Playwright 的 `keyboard.insertText` 与页面里造的组字事件。页面造的组字每次更新各占一个任务
  （同一任务里的更新与结束是各次 preedit 加恰好一次提交）。Firefox 不往跨源 frame 里送输入、WebKit 锁不了指针，这两项带原因跳过。
  foot 一步要程序包里的 foot 带输入法（`apps-g10` 起），字形的核对还要字体层 `fonts-noto-sans-sc.tar.gz`；集成测试里 foot 输入法与字体层一组、
  `wl-client --text-input` 一条同样：旧程序包下都带原因跳过，所以换程序包之后要看这几条是“过”而不是“跳过”。
- 集成测试里 foot 输入法一组的“every commit reaches the terminal…”：先按键或先 `preedit`，隔 0、2、5、20 ms 再 `text`，一次接一次各 40 次（原各 100 次），
  `cat` 收到的字须一个不少、不重、不乱序。它要打过补丁的 foot（`apps-g10b` 起）：在带输入法、没打补丁的 foot（`apps-g10`、`apps-g10-au1`）上
  是失败而不是跳过（原 800 次丢 6–12 个，现 320 次约 96% 检出率；同 `ffmpeg -f oss` 那条的道理）。“each commit comes once…”（Python 客户、wl-client、sdl3-demo）新旧程序包都过；
  这一条靠同一个 describe 里前面的用例打开显示，单独用 `--test-name-pattern` 挑它会以 `ENODEV` 失败。
  `99-display-ime` 的 foot 一步也要打过补丁的 foot：页面不再合并同一任务里的更新与结束，没打补丁的 foot 上这一步可能丢字而失败（偶发，不是跳过）。
- 浏览器步骤 `99-display-drop`：页面里造的拖动（带造的 `DataTransfer` 的 `DragEvent`）三家都跑，Chromium 另跑浏览器自己的拖动（CDP 的
  `Input.dispatchDragEvent` 带磁盘上的文件，无头版里非 ASCII 的路径给不出文件）。WebKit 里造的 `DataTransfer` 的 `dropEffect` 设不上：先试设一次，
  设不上就不核对它。“一直没等到结束的拖动”一步只造 `dragenter`、`dragover`，再让真鼠标在屏幕上动。`sdl3-demo` 一步要会打印拖放事件的
  sdl3-demo（`apps-g11` 起），旧程序包下带原因跳过；常亮在无头的 Chromium 里一律被拒，Wake Lock 用页面里的哨兵核对。
- 浏览器步骤 `99-display-webgpu`：每种浏览器先在运行用的那个里核对“没有 adapter”（程序拿到 `requestAdapter` 的失败、退出 3；不带开关的
  无头 Chromium、没有 GPU 的 Firefox 与 WebKit 都走这条）。Chromium 再由这一步自己起一个带开关的浏览器（`--enable-unsafe-webgpu
  --enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader --use-angle=swiftshader`，开关只在这一步）画三角形：
  截图取像素核对颜色与位置、读回、错误作用域、设备丢失、带超时的等待、环作废时等待报错、杀掉与关机后 GPU Worker 10 s 内收掉，页面与 frame
  两种；运行用的浏览器与别的步骤不加开关。要程序包里的 `wgpu-triangle.wasm`（`apps-g12e` 起），旧程序包下带原因跳过。页面模式里
  `--lose-ring` 之后紧接着杀进程，理论上可能要等上一个 GPU Worker 关掉（没出现过）。
- 浏览器步骤 `99-display-webgpu-apps`：`wgpu-compute`（计算管线、几个线程，无窗口只跑 page）、`wgpu-windows`（一个进程两个窗口）、`imgui-wgpu-demo`；
  与 GL 版 `imgui-demo` 比每帧数字的跑数移至 `node tests/e2e/display-bench.mjs --only webgpu-apps`；开关与“没有 adapter”的核对同 `99-display-webgpu`；
  程序包里没有这些程序（`apps-g13b` 起）时带原因跳过。
- 浏览器步骤 `99-display-wgpu-rs`：Rust 的 wgpu 画三角形（[webgpu.md](webgpu.md)“Rust：wgpu”），核对页面上与 `screenshot()` 的像素、最后一帧的读回、
  GPU Worker 随退出而去。gles 后端（`wgpu-rs-triangle`）在运行用的浏览器里画（Firefox 的无头模式下 Worker 没有 WebGL，步骤在自己起的 Xvfb 上另起
  一个 Firefox，同 `95-display-gl`）；那里没有 WebGPU adapter：`-webgpu` 与 `wgpu-rs-compute` 退出 3，`-both` 退回 GL 画对（stderr 说退了）。
  Chromium 再由步骤自己起带开关的浏览器（开关同 `99-display-webgpu`）：`-webgpu` 在页面与 frame 里画、`-both` 走 WebGPU 读回对，计算示例
  （直接与间接 dispatch、错误作用域、编译信息、`clear_texture` 报成校验错误、8 轮跨线程、`destroy()` 得 `Destroyed`）；与 `wgpu-triangle`
  轮流量每帧数字的跑数移至 `node tests/e2e/display-bench.mjs --only wgpu-rs`。WebKit 的 Worker 没有 WebGL 与 WebGPU：四个程序都退出 3。程序包里没有 `wgpu-rs-triangle.wasm`
  （`apps-g14` 起）时整步跳过，没有另三个（`apps-wgrs` 之前的包）时只跑 gles 的那几步。集成 `wgpu-rs.test.ts`：Node 里四个程序都得到没有 adapter、
  原因各说一次、退出码 3，不挂住。云端容器里这些开关要留下才画得上页面（上面“和工作站一样”）。
- 浏览器步骤 `99-display-egui` 在 Chromium 与带 Xvfb 的 Firefox 上测 GL 的两种渲染器，核对页面和 frame 的帧、按钮、文本、缩放、关窗和读回像素，
  `--frames 8` 之前在页面上核对静止时 2 秒内 0 次呈现（`egui-webgpu-demo` 这时再截一次窗口，看得到画面、不因截图呈现）。Playwright 的 Firefox 无法操作跨源 frame 的文档。那一路用 `box.display.input()` 给 Wayland
  发键鼠及组字，其余场景通过浏览器事件输入。走 WebGPU 的两版（没有时整段跳过）：Chromium 里步骤自己起带开关（同 `99-display-webgpu`）的浏览器，
  两版在页面与 frame 上同样核对，stderr 是 `h5box-wgpu: backend webgpu`；运行用的浏览器 Worker 里没有 adapter 时，`egui-webgpu-demo` 说明原因、
  退出 3，`egui-webgpu-gl-demo` 说 `backend gl (webgpu: …)` 后在 GL 上照 GL 两版核对。没有 Worker WebGL 2 时核对 GL 三版的退出码和报错。
  集成 `egui.test.ts` 在 Node 核对四版各自的失败（EGL、libwebgpu 各报一次，只走 WebGPU 的退出 3）。开关同上，要留下。
  两份 rustix ABI 夹具另在原生 Linux 和盒内各自运行，核对输出。
  GL 的两个示例从 `apps-egui.tgz` 起在程序包里，WebGPU 的两个从 `apps-egwg.tgz` 起。量性能用独立脚本 `node tests/e2e/display-bench.mjs --only egui`，每个场景两次并交换次序，数字不设回归阈值。
- 剪贴板控制协议的门槛用带 `wl-copy`、`wl-paste` 的程序包。`affected` 的计划须包含
  `display-data-control.test.ts` 与 Chromium、Firefox 的 `99-display-data-control.mjs`，没有选到时经 `--plan-file` 加上。
  两个浏览器还要有 `egui-glow-demo`，验证普通 Wayland 客户端和两个命令互通。WebKit 只作记录。
- WordCraft 的门槛用 `apps-wordcraft.tgz`。把集成 `wordcraft.test.ts`、`rootfs.test.ts` 和两种浏览器的 `99-display-wordcraft.mjs`
  加入 `affected` 计划，并保留上面的剪贴板与 egui 步骤。页面和 frame 都验证 DOCX 的绘制、简中输入、保存和富文本粘贴。
  Chromium 页面另测内置选择框和 egui 互相粘贴。Node 与 WebKit 核对桌面版无 GPU 时会报错退出。
- 浏览器步骤 `98-agent-desktop`（[agent.md](agent.md) 的“桌面工具”、[display.md](display.md) 的“输入的来源与仲裁”）：页面上的屏幕 1600×1000、
  截图缩到 1356×847，agent 照缩过的图点中 C 客户的窗口；真鼠标按着时 agent 的输入被拒、松开后等过安静时间再做；agent 按着键时用户一动先替它
  松开、下一次调用被告知；点外壳的面板、桌面模式下按任务栏或启动器也算用户的输入；容器变了大小旧坐标被拒、重新截图后点中；“正在操作”的
  提示与 agent 的指针在屏幕的 shadow root 里、闲下来后消失（页面截图里也核对颜色）；另一个源的 frame 里同样。Playwright 的 Firefox 不往跨源
  frame 里送鼠标：那里用真鼠标的几步带原因跳过，提示只在截图里看。`H5BOX_SHOTS=<目录>` 留一张带提示的页面截图。单元 `display-arbiter`、
  `display-agent-mark`、`agent-desktop`；集成 `agent-desktop.test.ts`（真实的 Wayland 客户、输入法的中文、两家电脑工具的调用，
  `--test-concurrency=1`）。
- 浏览器步骤 `99-display-desktop`（[desktop.md](desktop.md) 的“测试”）：外壳的桌面模式——关着时不载入 `desktop.js`、面板同以前；页面与 frame 里的桌面图标、
  双击起 foot、带图标的任务栏按钮、启动器菜单与键盘、没出窗口的提示、嵌入方的选项、DPR 2 取大一号的图标；自己打一个点名 busybox、bash、foot、
  sdl3-demo 的镜像，跑完即删；程序包里没有 foot 的条目（`apps-dk1` 起）时带原因跳过。Playwright 的 Firefox 对跨源 frame 既不能执行脚本也不送输入：
  那里只核对页面截图的像素与 `apps()`、`launch()`，其余带原因跳过。单元与集成 `desktop.test.ts`：解析、登记、图标、启动、等窗口、看目录（单元里的
  时间用假时钟，不看机器快慢），Node 里演示镜像与点名 foot 的镜像上的登记与启动。
- 浏览器步骤 `52-arm64.mjs`（[arm64-jit.md](arm64-jit.md)）：核对 `boot()` 关着 `arm64` 时拒绝 AArch64 ELF 且不加载 `arm64.js`；
  开着时按需加载 `arm64.js` 与 `arm64.core.wasm`，分别在只解释（`{ jit: false }`）与默认翻译下跑静态夹具（启动、线程、信号、fork、`smp` 内存序与热改代码、
  `compute` 二次执行复用翻译缓存）；若 `node tests/programs/arm64/fetch.mjs` 已取到 `demo/apps/arm64/alpine/`，再跑动态链接的 BusyBox 连 musl `ld.so` 三遍，缺了时该步跳过。
- 浏览器步骤 `97-display-lock`：无头浏览器里 Esc 不放开指针锁与全屏（步骤在屏幕的文档里调 `exitPointerLock()`、`exitFullscreen()`），锁着时真鼠标的
  移动量不可信（在页面里派发带 `movementX/Y` 的 `pointermove`）；Playwright 的 WebKit 没有窗口焦点、锁不了指针，Firefox 够不着跨源 frame 的文档、
  也不往里送输入，这几处带原因跳过；raylib 一步在两次 F 之间等 300 ms（松开与下一次按下落在它的同一帧里就看不到），程序包里的 raylib-demo 没有
  `--lock` 时（`apps-g8`）带原因跳过；`persistStorage()` 在 Firefox 的页面上要问用户，无头时“还没答”算过。
- 查清（测试自己的竞争，已修，11-23）：显示的步骤在跨源 frame 里点完立刻按键，键偶发没送到程序（`90-display-page` 的 frame 一步，指针锁那一批
  合入前的 f1ccd18、ad1410d 两轮各 1 次；`95-display-gl` 的 frame 一步，7bd550c 一轮 1 次，原来记作没查清）。Chromium 把这种 frame 放在它自己的进程里，
  键按浏览器进程记的焦点送；点击改焦点是异步的，紧跟的键仍送到顶层页面（顶层的 `keydown` 收到它，顶层的 `blur` 在其后）。工作站上 6 路并行
  加 8 个忙循环：立刻按 7/120 丢键（指针锁那一批之前的 dist 4/60、之后的 3/60，与那一批的改动无关），等顶层文档的 `activeElement` 是那个 iframe
  再按 0/120。`90`–`97` 的点击都改用 `tests/e2e/frame-focus.mjs` 的 `clickIn()`（40e88d8）；人按键总在点击之后几十毫秒，产品不改。
- 没查清（集成）：`display.test.ts` 的 SDL3 一条在 Ctrl+C 之后等 1 s 剪贴板仍为空 1 次（11-23，worker_threads 那一批合入前的门槛
  735d1ae，4 路同时跑）；那一批只改了 `src/nodejs/`，这个文件不开 JS 可执行文件。再出现时把那一处的等待放宽并打印用时。
- 没查清（Chromium）：`45-python` 的 “C extension modules” 一步超时 1 次（超过 300 s；11-23，声音一批合入前在它自己的树上的一轮，本机复跑 1.66 s 过，
  之后三轮整道都过）。
- 没查清（WebKit，只作记录）：`43-curl-h2` 的 “git clone, push and fetch through a Wisp gateway” 与 “timings of 20 small requests and 32 MiB
  downloads” 两步在整套里各超过 300 s 1 次（11-23，输入法一批的 198fe8b；同一分片里前一步 curl 经 Wisp 的 HTTP/2 用例 17 s 过）；这两步那一批没改，
  这份清单里此前没有它们的记录，没有单独复跑。
- 没查清（WebKit，只作记录）：`92-display-foot` 的 frame 模式 “ls drew its directories in blue” 败 1 次（11-24，应用包第 1 步合入前在它自己的
  树上，2228ca5，只跑显示的 18 个步骤文件、八片同时跑）：`ls --color` 之后等显示静下来再截屏数蓝色的点，没数够；工作站留下的结果里第一次。那一批
  没碰 foot、屏幕与画师（`screen.js`、`display.worker.js` 逐字节相同），这一步不开 Portal、不用登记；没复跑。
- 没查清（WebKit，只作记录）：`90-display-page` 败 1 次（11-23，输入法一批合入前的一轮，对应 main 上的 fe73872）：`waitForFunction` 之后读
  `windows()` 找不到 sdl3-demo；这一步那一批没改，同一批前后两轮都过。
- 没查清（WebKit，只作记录）：`92-display-foot` 的 “foot at devicePixelRatio 1.5” 败 1 次（11-24，网页窗口拖过 iframe 那一批合入前的一轮，
  显示的 17 个步骤文件两片同时跑）；那一批没碰 foot 与画字，同一批之后两轮、以及在它的基线（bf1f88e 的产品）上只跑两个步骤文件的一轮都过。
- 没查清（WebKit，只作记录）：`45-python` 的线程一步在整套里败 1 次（11-21，字体缓存一批的 976782b）：输出里是 `parallel False`，
  即线程池里四个各睡 0.5 s 的任务合起来用了 1.5 s 以上（测试自己的时限）；机器负载高，同一步在别的轮次与另两种浏览器都过。
- 没查清（WebKit，只作记录）：`73-ffmpeg-webcodecs` 的 VP8、VP9、H.264 720p 三步在整套里各超过 300 s 1 次（11-20，动态装载第 2 步的 0551e21，
  第 37/49 组；页面没崩，那个容器的 CPU 约 1%，像在等什么，步骤没有输出，宿主内核日志里没有对得上的；在这里停掉了那一轮），之后同样
  条件的一轮（d23e434，同一组）三步 46、52、4 s 过，没有再现；那一轮另有 `56-lite` 的 “an isolated page with fallback” 一步
  `page.goto` 30 s 超时 1 次（此前 34 轮都过）。
  11-24 `page.goto` 30 s 超时又 1 次，在别的步骤文件上：只跑显示的 17 个步骤文件、八片同时跑的记录轮里，`99-display-webwin` 页面模式的
  “raised in turn with foot by z-index…” 一步打开嵌入方的页面（`/embedder`，等 `load`）没等到（agent 起的新窗口那一批合入前的第二轮，内容同 08d54f5）；
  走到这里还没有起盒（盒是页面载入之后才起的），这一步是那一批之前就有的；同样的记录轮另四轮（2bfd15f、38c2514、7e89502 与此前 5b4fca5 的五个文件一轮）都过。
  同日又 1 次，在 `99-display-drop` 的 frame 一步（嵌入方的页面 30 s 没 load；网页窗口拖过 iframe 那一批合入之前在自己的树上的门槛，17 片两片同时跑），那一批没改这个步骤文件，
  同一批此前两轮这一步都过。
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
- 查清（Playwright ≥ 1.65 的 Chromium，不是 Chromium 159、也不是 h5box）：`55-frame.mjs` 里“故意崩掉 frame 进程”一步在云端容器的 Chromium 159.0.8154.6 上报 `page.evaluate: Page crashed`（11-27，测试减肥前后都出现）。实测证明不是 Chromium 159 的回退，而是 Playwright 1.65.0 暴露了它自己 `CRPage` 的已有缺陷（[architecture.md](architecture.md)“浏览器差异”）：
  - **现场与隔离条件**：`cdp.send('Page.crash')` 崩掉跨进程 iframe（OOPIF）的渲染进程后，Chromium 只销毁了 iframe 的渲染进程（渲染进程 2 → 1）并在 iframe 目标上发 `Inspector.targetCrashed`；嵌入页面 `q` 自身的渲染进程照常活着（它的心跳日志继续输出，经它自己的 CDP 会话 `Runtime.evaluate('1+1')` 得 2、自身未收 `Inspector.targetCrashed`）。脱离 h5box，用一个空跨源 OOPIF（去掉 `sandbox`、`allow`、COOP/COEP、SharedArrayBuffer、Service Worker、WebGL/WebGPU，甚至不调 `Page.crash` 改用 `SIGKILL` 直接杀掉 OOPIF 的渲染进程 PID）都同样复现；最小复现见 `tests/e2e/browser-quirks.mjs` 的 `Playwright marks the page crashed when an out-of-process iframe crashes`。
  - **版本二分与脱离 Playwright 验证**：脱离 Playwright、直接通过原生 WebSocket CDP 驱动 Chromium 159.0.8154.6（headless shell 与完整版两种）运行同一套 h5box frame 崩溃检测，嵌入页面均存活，10.7–10.9 s 后 `onFailure` 与 `sleeper.exited` 按预期报 `EIO`、`shutdown()` 正常结束。同一脚本做 Playwright × Chromium 矩阵：Playwright 1.63.0 与 1.64.1 配 Chromium 159.0.8154.6（shell 与完整版）及 Chrome 158.0.8127.36 均触发误报的 `page.on('crash')` 但 `page.evaluate()` 仍返回 `2`；Playwright 1.65.0 与 1.65.1 配同样的 Chromium 159 与 Chrome 158 则均报 `page.evaluate: Page crashed`。
  - **上游根因（未上报）**：`playwright-core` 的 `CRPage` `FrameSession._onTargetCrashed()` 没有判断 `this._isMainFrame()` 就调 `this._page._didCrash()`（1.63.0–1.66.0-alpha-2026-11-27 皆如此；它的 WebKit 驱动对子 frame 目标只 `dispose` 而不调 `_didCrash()`）。Playwright 1.63–1.64 的 `FrameManager.dispose(error)` 没拆掉主 frame 的执行上下文所以 `q.evaluate()` 侥幸通过；1.65.0 改为对每个 frame 调 `frame._onDetached(error)` 销毁其执行上下文，导致此后对嵌入页面的 `page.evaluate()` 立即以 `Page crashed` 拒绝。
  - **处理**：产品代码不动。`55-frame.mjs` 该步在崩溃前另开嵌入页面自己的 CDP 会话（`newCDPSession(q)`），崩溃后改经它 `Runtime.evaluate` 读 `window.crashed`，同时监听该会话自身的 `Inspector.targetCrashed` 保证嵌入页面真崩时立刻失败。
- 没查清（Chromium）：`77-volumes` 的页面 `Target crashed` 1 次（11-22，图形界面一期第 3 步之二合并之前的 ad02a05 一轮，2 分片；
  那一批没碰卷），同一页余下的 6 步跟着失败。这一片之前跑过 `55-frame` 里故意让 frame 的进程崩掉的一步，宿主内核日志里这一轮只有
  那一次崩溃（int3）。没能复现：单跑 `77-volumes` 2 遍、与 `55-frame` 同一页在两棵树上各 1 遍、整道 3 遍都过，合并后的门槛
  （9f243dd）也过。再出现时留下浏览器的崩溃转储与那一页的控制台输出，再定是浏览器的还是我们的。
- 查到了直接原因、绕法已上、没证实已修（Chromium）：`76-localdir` 的 “node_modules kept in a volume (localVolume)” 一步，frame 模式下
  `npm ci` 写进卷之后的 `h5box.sync()` 不返回，10 s 后探活以 “neither its page nor the box's worker has answered” 停掉 box（11-23 的门槛与
  对照里 4 次，都在用 `apps-g11` 的轮次里）。加了取证之后抓到 1 次：`sync()` 开始后约 0.2 s，浏览器的 stderr 是 “Terminating render process
  for bad Mojo message: … Bad blob references in BlobRegistry::Register”，frame 的文档 `Target crashed`、它的 Worker 全没了，嵌入方的页面照常，
  宿主内核日志里没有记录（进程是浏览器结束的）；存放处里多了一层而清单还是上一代，即层写完、清单没写就断了。这一段内核把刚写的层读回来切片读，
  被切的是嵌入方从 IndexedDB 取出、经端口交给 frame 的 Blob。绕法见 [architecture.md](architecture.md) 的缺口 18（5997f24）：嵌入方交给内核的
  Blob 一律由交出它的页面另做一个（`src/shared/handoff.ts`）。机理是按 Chromium main 的源码推断的，不用 h5box 的最小复现约 7 万轮没复现。
  修前修后都用 `apps-g11`：只跑 75–77 的计划，修前带取证的 35 轮 0 次、修后 42 轮 0 次；只跑 76、页面与 frame 交替，修前 49 轮 1 次、修后 48 轮
  0 次。发生率本来就低，这些数只说明与绕法相符。程序包这一层（两包做出的镜像只差 sdl3-demo，从第 364 块起错位）怎么牵连没查。这一步失败时报错
  里写明页面的渲染进程是否在 `sync()` 之后结束、隔了多久（8613ffe）。修后再出现按新问题查，不复跑。
- 没查清（Chromium）：浏览器整个退出 8 次（11-23：上一条的两轮换包对照里各 1 次，79f6050 用 `apps-g10b`、5b82aeb 用 `apps-g11`；上一条取证与
  修后的循环里 3 次，其中 1 次在修后）：都在 `76-localdir` 的 “npm ci with node_modules in the box, against on the directory” 一步（页面模式，
  不用 frame），`Target page, context or browser has been closed`，同一分片后面 4 步跟着败；宿主内核日志里是浏览器进程 `Chrome_IOThread` 的
  `trap int3`（`55-frame` 故意崩掉的是 frame 的进程，记作 `Chrome_ChildIOT`；这几轮都没跑 `55-frame`），指令地址都在同一处；截下的浏览器
  stderr 在退出前没有消息。只跑 75–77 的 77 轮里出现 3 次，比上一条常见；与上一条的关系没建立，上一条的绕法不碰它。
  11-24 又 1 次，在别的步骤上：网页窗口那一批合入前在它自己的树上的一轮（提交不在 main 上；Chromium 过 460、败 5），`77-volumes` 的
  “the page going to the background commits without sync(), within the quiet second” 一步，同样的报错、同一分片后面 4 步跟着败
  （其中一步是 `browserContext.newPage` 报的：浏览器没了）。内核日志的缓冲区里只有一条浏览器进程 `Chrome_IOThread` 的 `trap int3`
  （指令在 `chrome-headless-shell` 里的偏移 `0x6c6bde1`；此前几次的偏移没记下），按它前后各轮 `55-frame` 留下的 `Chrome_ChildIOT`
  推算落在这一轮里（内核日志的时间戳与墙上时钟对不上，只推得到前后几分钟）。没有复跑那棵树（它的提交后来改写过）。
  11-27 又 1 次：WordCraft 第一部分合入的门槛（6f3da62，Chromium 过 501、败 4），`77-volumes` 的 “a box in a frame on another origin, its store
  on this page's origin” 一步，同样的报错，同一分片后面 3 步跟着败；内核日志里 `Chrome_IOThread` 的 `trap int3` 偏移同样是 `0x6c6bde1`。
  Chromium、Firefox 两道一起单独复跑全过。
  11-27 第 2 次：镜像缓存那一批合入的门槛（2da3268，Chromium 过 498、败 7），`76-localdir` 的 “node_modules kept in a volume” 一步，
  同样的报错，同一分片后面 6 步跟着败；内核日志里 `Chrome_IOThread` 的 `trap int3` 偏移同样是 `0x6c6bde1`。两条 Chromium 道单独复跑全过。
  12-06 又 1 次：box.run 一批的门槛（8a84ef1，Chromium 过 534、败 8），同一步、同样的报错，同一分片后面 6 步跟着败；内核日志里是
  工作站这次启动以来唯一一条 `Chrome_IOThread` 的 `trap int3`，偏移同样是 `0x6c6bde1`。只跑这个文件 3 遍都过（各 19/0）。
- 没查清（Chromium）：`79-cxx` 的步骤全部通过之后，这个步骤文件在步骤之外 300 s 没有进展 1 次（11-23，Blob 绕法那一批合入前在它自己的树上的
  第一轮门槛，Chromium 过 379、败 1），当时页面与内核都还在回答；疑是卡在关掉页面代做的目录服务（`served.close()`），没证实。本机跑 3 遍都过，
  那一批单独复跑 Chromium 一道 431 步全过（不算数），整轮重跑的下一轮这一道也全过。11-24 本机单跑这个文件 21 遍
  （6 遍空载、15 遍加 6 个忙线程）都过，没复现；单跑重现不了门槛里分片的上下文。
- 推测的原因（机制实测，原处没复现；测试已改，11-24）：Firefox 的 `98-agent-desktop` 页面一步“within the quiet time”败 1 次（时钟一批的第一轮门槛，此前没出现过）：
  用户松开鼠标之后 agent 的那一下没有得到“used it just now”。用户的输入经屏幕自己的 MessagePort 到合成器，agent 的调用经内核 Worker 的
  `postMessage`，Firefox 里端口上的消息常晚于页面之后才开始的往返（工作站 Firefox 155：发一条之后紧接着往返，第一次往返时 300 次里 298–300 次
  还没到，两次往返之后 69–112 次；Chromium 0–1 次），松开还没到时合成器当用户还按着。之前多数时候过，是 Playwright 的 `evaluate` 本身的往返给了
  余量。原处没复现：轻载下 Firefox 与 Chromium 各 40 次 `mouse.up()` 之后立即问 `operator()`，合成器每次都已听到松开；那一次失败的原话没留下。
  改成等合成器听到（`operator()` 不再 holding，或 who 是 user）再让 agent 动，面板按钮与启动器的三处同理；失败时报出 agent 收到的原话与
  距松开的毫秒数。仲裁按到达的先后，写进 [display.md](display.md)“输入的来源与仲裁”。改后的三轮门槛 Firefox 都全过（门槛记录里 5667958 一行）。
- 查清并修掉（产品，11-24）：集成 `display-drop.test.ts` 的 “drops files on a window that takes them …” 第二次放下被拒 1 次（7c64bcc 的门槛）。
  合成器收到 `accept`、`set_actions` 里的第一样就算程序答复了；测试的客户每条消息单独写一次，负载下另一样晚到一两毫秒，判定时动作还是 none，
  于是 `leave`。不是程序慢，也不是 `DECIDE_MS` 到了：归类的 51 次被拒都是 enter 之后 1–6 ms 收到 `accept` 随即判定。改成两样都到才算答复
  （55ccb23，单元测试先败后过；只发一样的客户现在等满 1 s 才 `leave`）。工作站带负载：修前放文件夹 500 次里 9 次被拒，frame 的 Blob 绕法之前的
  9549376 上 200 次里 1 次（不是那一批带来的），修后 300 次与加重负载的 600 次都是 0 次。
- 查清（测试自己的竞争，已修，11-24）：集成 `display.test.ts` 的 foot 一组 “resized, the shell has the new rows and columns” 改大小之后没等到
  WINCH 1 次。改大小落在 `stty` 还占着终端时，信号发给 stty 的组；落在 bash 刚收回终端、readline 还没装上自己的处理函数时，trap 要等下一个键
  才跑。真实 Linux 的 bash 5.2 两种都一样（后一种把 `rt_sigaction` 拖慢 30 ms 后复现），内核的语义没有问题，只是负载下这两段在这里长到几十毫秒。
  测试改成等 bash 停在 `poll` 再改大小（88b47f1）：本机带负载修前两组 40 轮各 3、7 次不跑，修后两组 40 轮 0 次。
- 查清（判定受负载左右，已改，11-24）：`95-display-gl` 的 gles3-check “vertex-arrays” 超过 10 µs 1 次（619c6d1 的门槛）。新程序没有变慢：
  `apps-g12e` 与 `apps-g13b` 的 gles3-check 在同一个页面里交替各 40 轮，空载、12 个忙线程、3 个 GL 循环、两样都加四种负载下后半段的中位数
  是 2.16 对 2.16、4.77 对 4.53、2.87 对 2.88、10.61 对 8.55 µs。原判定量到的是 GPU Worker：2 万轮写约 880 KB，装不下 512 KiB 的环，写的一方
  要等空位，机器一忙就过了绝对上限。改成只计库的一份、与同一次运行的开头比（66c0061；要 `apps-g14b` 起的 gles3-check，旧程序照旧按绝对值判）：
  工作站 Chromium、Firefox 空载与带负载共 210 轮、本机 120 轮都是第一回就过；拿掉 c0300be 修复的库每轮都败（比值 10–59）。那种库在负载下
  每轮要 45–60 s，接近这一步 60 s 的等待：可能报成超时而不是 FAIL 行，两者都算失败。
- 没查清（集成，只在比门槛重的负载下，只作记录）：foot 输入法的 “commits Chinese text…” 2 次、“scrolls back with the wheel” 1 次（11-24，查上面
  三条时：集成的 6 个核上 3 个 `display.test.ts` 加放下的循环，再加 6 个忙线程）；错误信息没留下，没查。门槛的负载下 11-24 出现 1 次
  （进程 Worker 宿主时钟那一批合入前的一轮，“commits Chinese text…”：`input()` 报 `EINVAL`，有键盘的程序没开 text input），单独复跑
  集成一道 1196 个全过。
- 没查清（集成）：`agent.test.ts` 的 “gives what stopping a command brings out to that command, not to the next (bash)” 等不到
  `last words` 1 次（11-24，进程 Worker 宿主时钟那一批合入前的第一轮，输出只有 `started`）；那一批不碰 shell 会话与信号。工作站
  两棵树（改之前、之后）各两个容器同时跑这一条（每个 2 核）10 分钟，bash 各 124 次都过，没复现；但那一批新加的往返（映像跑之前问内核要
  宿主时钟）在 Node 里只在映像起动正跨着宿主的钟被拨时才走到，这个对照碰上它的机会很小。合入时另在本机把内核随映像发的 `wallAhead`
  改偏 1 s（不入库），让每个映像都问：整份 `agent.test.ts` 两路同时各跑 20 遍，40 遍 37 条全过。读代码：`host_time` 在内核里当场答，
  不等、不看信号；进程被停住时这一次往返变长，只让那一次的界变宽，再问的收窄。原因仍没查清。12-08 内存那一批（`mem-1038c26`）的门槛又见
  1 次，同一棵树单跑这一份 3 遍（各 39 条）都过。
- 查清（测试自己的竞争，没修）：集成 `shell.test.ts` 的 “lists processes from /proc” 要 `sh -c ps` 在 `ps` 读 `/proc` 时是 `S`，1 次是 `R`
  （11-24，应用包第 1 步合入前在它自己的树上的门槛，2228ca5：集成 1200 过 1 败，输出 `66 1 R sh -c ps`、`67 66 R ps`；那一批没碰内核的进程、
  procfs 与 toolbox，`kernel.worker.js` 只多转一个显示的调用）。`procState()` 只在每个线程都在内核里等着时报 `S`；shell 与 ps 各在自己的
  Worker 上，shell 的 `wait4` 还没到内核（fork 之后、或请求还在通道上）时 ps 已读了 `/proc`，负载高时露出来。要修得让 ps 在 shell 确定
  睡下之后才读（不靠加等待）。
- 没查清（Firefox）：`75-bigfile` 的“256 MiB 写进 OPFS、读、`getFile()`、下载、再挂成 File”一步等 `download` 事件 30 s 超时 1 次
  （11-22，图形界面一期第 1 步合并之前的 e749015 一轮，那一批没碰这一步；代码相同的下一轮与合并后的一轮都过）。这一步在 Firefox 里
  整步 23–34 s（此前 8 轮都过），离 Playwright 默认的 30 s 本来就近；再出现时先量下载事件之前各段的用时，再定是放宽时限还是查浏览器。
- 查清（测试自己的竞争，已修，11-27）：集成 `nodejs-codecache.test.ts` 的 “holds the runtime's scripts once node has run …” 跑完
  `node -e 0` 读宿主留的代码只有 8 字节 1 次（门槛 7002b50 的集成一道，3 路同时跑）。工作线程在运行时起好后经自己的端口交出代码，
  进程退出经另一个端口回来；两个同时排着时 libuv 按端口建立的先后处理，测试先听到退出就读了。改成每次跑完等一次 `setImmediate`
  （78b84df），同一轮里排着的消息先交到：本机 4 个核占满时循环跑，改前 20 遍败 2，改后 40 遍全过。
- 查清并修掉（产品，11-27）：frame 模式下键盘交接在负载下丢键。Firefox `99-display-webwin` 的“pages that focus themselves while the user
  types in the embedder's own input …”败 4 次（三次少 1 个键，一次 37 个只进 23 个、焦点停在 iframe 上），Chromium `92-display-foot` 的
  “closed with the frame's button …”打进 foot 的一行没执行 1 次，都在各道同时跑时。Firefox 的三处：页面跨进程的 `focus()` 让 frame 的脚本停
  30–54 ms，事后拿回的空当里按键落进页面；嵌入方窗口 `blur` 时 `activeElement` 还是 body、几个任务后才成 iframe，漏问 frame；还过一次之后
  Firefox 下次不发窗口 `blur` 就换成 iframe，frame 先到的 `taken` 被丢掉，焦点卡在 iframe。Chromium 的两处：点进 foot 的按下抢在嵌入方迟到的
  `to('page')` 前面（frame 随后误答 `taken`，嵌入方拿回焦点），或抢在排着队的 `blur` 前面（`focus()` 当成没事，`blur` 随后清掉焦点）。改法见
  [desktop.md](desktop.md) 网页窗口“键盘交接”（7002b50 合入）。2 核云主机加 `stress-ng --cpu 2` 循环：Firefox 的聚焦循环改前 10 遍败 8、改后
  30 遍全过，整个步骤文件 5 遍全过；Chromium 的两种乱序用探针压出（改前必败），改后 10/10、4/4，`92-display-foot` 5 遍全过。
- 没查清（Chromium）：`99-display-webwin` frame 模式的“pages that focus themselves while the user types in the embedder's own
  input …”败 1 次（11-28，门槛 b620d79，各道同时跑）：`after the screen had the keyboard: no key in the page (it got "jklmnop")`
  ——屏幕拿过键盘再还给嵌入方的输入框之后，用户打的 7 个键进了自己拿焦点的页面（Chromium 的 frame 至多容 1 个）。那一批只在这条
  路上多了对空集合的一次遍历，与它无关；单独复跑这个文件 19/0。再出现时先看键盘交接的纪元号与 `taken` 的先后。
  12-01 起 frame 模式的键盘交接多按用户操作的先后排（[desktop.md](desktop.md)“键盘交接”）：再出现时先看 `keyboard` 消息的 `at`、`now` 与屏幕按下的时间戳（再拿被撤的是这一条路）。
- 见过（Chromium，12-06，云端容器，没查）：`99-display-webwin` 页面模式（web windows (page)）的“pages that focus themselves …”
  少收 1 个键（`15 !== 16`）：串口授权条第三轮复审整跑这个文件时败 1 次；这一步单跑 20 次，主干 8d166a4 败 1 次（同一断言）、那一批 20/20。
- 没查清（WebKit，只作记录）：`99-display-webwin` 页面模式的“what an agent starts while the user types in foot opens under it and gets no key”
  败 1 次（11-25，303de82 的记录轮，显示的 18 个步骤文件加 `56-frame-reach`、八片同时跑）：foot 收到的少了一个 `h`。
  同一代码只跑这一个步骤文件两轮、2bd6e5c 两轮都过。那一批的改动在页面模式下不起作用（没有嵌入方的端口）。

门槛的某一道失败时不自动重试，先对照上面的归类：是“产品的问题”“没查清”“测试自己的时限”里列着的已知偶发，就单独复跑那一道
（`--lane <道>`），通过才算过，并在这一批的合入记录里记一次；不在里面的按新问题处理（定位、归类，修掉或补进这张清单）。
这张清单是待修的，修掉一条删一条。

以前一个容器接一个容器跑：门槛约 31 分钟，整套约 43 分钟（WebKit 25 组合计 10 分 37 秒）。

对最近十来批合入的回放（`replay`）：多数批次改到内核或镜像，`affected` 也几乎是集成与浏览器的全套（集成文件都经
`helpers.ts` 导入整个内核）；只改文档的批次什么都不跑，只动步骤文件的只跑那一个文件加 `always` 步骤。所以平时的快主要靠
各道并行、浏览器分片和 WebKit 与不带程序包的一遍挪到发版前。

## 测试减肥

11-27 按项目所有者定的四条改完测试本身，结论如下：

- **镜像不压缩并共用**（`tests/integration/image-cache.ts`）：集成与浏览器步骤的测试镜像一律用 `level: 0`，缓存在
  `node_modules/.cache/h5box-test-images/`（专门测压缩与格式的测试不动）。缓存键不手列输入：先调 `rootfsEntries()` 加 `extraEntries`，
  把每个条目的路径、类型、权限、属主、时间、链接目标与字节内容，连同两个镜像制作器经静态 import 用到的本仓库文件的文本（`keyInputs()`：
  esbuild 的导入图，不跟动态导入，含决定镜像格式的 `src/kernel/fs/image.ts`；`image-cache.test.ts` 另按源码文本求一遍核对）、
  版本号与 `fontCache` 开关算 SHA-256；命中直接读或软链，未命中才跑 `fontCacheEntries()` 并原子落盘（`link`，别的进程先放好的不覆盖：盖掉会让正读它的页面 `EIO`）。字体缓存的内容是盒里的
  python3 经动态导入的内核跑出来的，这部分代码不进键：改了内核而字体缓存跟着变时，删掉缓存目录重来。给 `fontCacheEntries()` 传入 `onWarning`：
  一旦报 warning（字体缓存未生成），镜像仅本次使用，不写入共享缓存目录。目录有总量上限：命中时更新文件的访问时间（mtime 写回所在毫秒的中点，毫秒不变：
  `scripts/serve.mjs` 拿它做 ETag，改了正在读镜像的页面就报镜像变了），写入后按访问时间从旧到新删，直到镜像合计不超过
  `H5BOX_TEST_IMAGE_CACHE_MB`（默认 2048）MiB；刚写的那份与 2 小时内用过的不删（一轮里别的道、别的片可能正读着，
  工作站一轮全跑用到的镜像约 0.9 GiB 加 wheels 的几份，删了就是页面读到一半 EIO）。2 核云端容器实测缓存耗时：带 `demo/apps` 完整镜像（6200 条、
  166.5 MiB）`cachedRootfsImage` 命中约 2.1 s（其中 `rootfsEntries` 约 1.2 s，含 `busyboxApplets` 起一次内核约 240 ms，摘要约 0.6 s；
  `linkCachedImage` 命中约 1.74 s），相对不压缩冷构建约 6.0 s、旧版 zlib-9 约 15.6 s；按 `--programs` 打的小镜像（`busybox,bash`）冷构建
  约 334 ms、命中约 232 ms。
- **跑数出门槛**：只为打印计时或 `gzip -9` 体积的步骤全部移出 `tests/e2e/steps/` 与 `run.mjs`，归入手动运行的独立脚本
  `tests/e2e/display-bench.mjs`、`net-bench.mjs`、`misc-bench.mjs`（见上文“命令”；同一步里的功能断言留在门槛内），`full` 也不跑。
- **浏览器去重**：纯逻辑用例集（curl、git、HTTP/2、Python、C 扩展、userland、wheels、Node TLS/HTTP2/SQLite、Vite、Tailwind、FFmpeg、
  bigfile、Rust、dlopen、C++ 异常）在 Node 集成里全跑；浏览器步骤按上文偶发清单里记过浏览器/Firefox/WebKit/frame 独有问题的条目与引擎/宿主差异留代表项，
  纯 CLI 的 `66-tailwind.mjs` 移除（由 `nodejs-frontend.test.ts` 覆盖），纯命令行/无窗口步骤（`83-agent-images`、`99-display-webgpu-apps` 的
  `wgpu-compute`）只留 page 遍，涉及显示、输入、存储与隔离的步骤留 page 与 frame 双遍。共享 `*-cases.ts` 里被浏览器留下的条目统一以 `browser`
  （`http-cases.ts` 出网另用 `browserOutbound`）字段写明理由与记录，步骤按该字段筛选并断言非空，不按下标挑。
- **压测减量**：次数与规模减到足以捕获泄漏与池子轮转，大文件仍高于“不进内存”上限（32 MiB 内核堆上限的 3 倍）：`workers.test.ts`（约 1800 →
  约 240 进程）、`display.test.ts` foot 输入法（`100 × 8` → `40 × 8`）、`localdir-cases.ts`（1000 → 200 文件）、`run.mjs`（400 进程/300 命令 →
  60 进程/50 命令）、`10-clock.mjs`（20 → 6 盒）、`12-worker-reuse.mjs`（600 → 120 进程，15× 8-worker 池上限）、`56-lite-mount.mjs`（10000 →
  1000 文件）、`75-bigfile.mjs`（256 → 96 MiB，5000 → 500 随机读，1000 → 200 文件，ffmpeg 限 3 s ≈ 100 MiB）。

2 核云端容器同参数对照（改前：`origin/main` `0f5efd8`，其中集成与 Chromium 相对 `47ba498` 代码零改动；改后：`test-diet`；v0.5.0 程序包，
冷缓存，`--jobs 2`、`--shards 2 --pages 2`）：

| 道 | 改前 | 改后 | 省下 | `compare` 对照 |
| --- | ---: | ---: | ---: | --- |
| `typecheck` | 5.6 s | 4.7 s | −0.9 s | 1 vs 1 |
| `unit` | 164.4 s | 164.0 s | −0.4 s | 1011 vs 1011（`the same tests ran`） |
| `integration`（`--jobs 2`） | 2782.6 s | 2354.3 s | **−428.3 s（−15.4%）** | 1210 vs 1210（无删减，仅 3 条减量压测改名） |
| `e2e:chromium`（`--shards 2 --pages 2`） | 1410.4 s | 728.7 s | **−681.7 s（−48.3%）** | 476 → 356 步（净减 120 步：去重与跑数出门槛） |
| 合计（串行四道） | 4363.0 s | 3251.7 s | **−1111.3 s（−25.5%）** | 无新增失败 |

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

- 依赖：按 `package-lock.json`、根与各工作区（`file:` 包）的 `package.json`、容器里的 Node（Node 镜像的摘要，给了 `--node-dir`
  再加它的 `bin/node` 的摘要），`npm ci` 一次放进缓存，只读挂到
  各容器的 `node_modules`；树里的 `node_modules` 只是挂载点（是链接时报错）。缓存留最近用过的两份。
- `node_modules/.cache`（夹具、Node 源码包、npm 缓存）：缓存里一个目录挂进去；先在集成镜像里跑 `tools/nodejs/fetch-fixtures.mjs`
  （缺的才取，要 npm registry；顺带核对这个镜像有 git：`localdir.test.ts`、`pack-dist.test.ts` 在宿主一侧用它）。
- 程序包：`--apps` 给目录或 `.tgz`（`.tgz` 解一次）；不给就用树里的 `demo/apps`，都没有时要它的用例跳过。它的程序加上按
  摘要打的 `node.jsexe`、`npm.tar.gz`（与 `npm run regress` 同一段代码，`scripts/regress-node.ts`：`NODE_INPUTS`、程序包里的
  `node-native.wasmlib`、容器里的 Node；没变就用缓存里的）拼成 `demo/apps`，只读挂进各容器，树里的不动。
- 构建一次（`scripts/build.mjs`），算计划（`full`、`affected --changed` 或 `--plan-file`），写进 `<out>/plan.json`。

然后按 `LAYOUT` 的份额把 `--cpus` 分成几组、互不重叠（同组的道一个接一个；能配成对时按物理核分，同一个核的两个线程
在同一组，见 `thread_siblings_list`），每道一个容器 `--cpuset-cpus`，
`--plan-file /res/plan.json --lane <道> --no-build --out /res --times /times` 加 `laneOptions` 按核数给的 `--jobs`、`--shards`、
`--pages`；浏览器的 `/dev/shm` 按同时开的页面数给，它的 `/tmp`（Playwright 把浏览器的数据目录建在这里）放在内存里（`--tmpfs`）：
Firefox 每存一个文件都刷盘，数据目录在磁盘上时写文件的步骤用时由宿主机的磁盘决定（下面“Firefox 里本地目录的 1000 个文件”）。各道把用时按文件并进缓存的 `times/`（挂成 `/times`），给下一轮排集成文件的先后、分片。

- 只停自己起的容器（起时记下的名字 `h5box-regress-<pid>-<道>`）；收到 INT、TERM、HUP 时先停它们再退出；某道超过 `--timeout`
  （默认 3600 s）按名字停，没写出结果的道在汇总里算失败。
- 同一台机器同时起两轮：缓存里的 `run.lock`（进程还在）或有 `h5box-regress-` 开头的容器在跑，就以退出码 2 报错；`--wait` 排队。
- `<out>`（默认 `.regress/docker`）每轮清空重写：各道的 `.json`、`.log`、容器输出 `.out`，`prepare.log`，`summary.txt`，
  `docker.json`（每步与每道的核、参数、秒数、退出码）。不是本命令建的非空目录不碰。

每台机器不同的走参数或环境变量（`--cpus` 即 `H5BOX_REGRESS_CPUS`，其余同理）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--cpus` | 本进程能用的核 | 留给别的程序的核不要列进来 |
| `--cache` | `~/.cache/h5box-regress` | 依赖、`node_modules/.cache`、程序包、`node.jsexe`、各道用时、锁 |
| `--apps` | 树里的 `demo/apps` | 程序包目录或 `.tgz` |
| `--user` | 运行者的 uid:gid | 容器里的用户 |
| `--node-image`、`--browser-image`、`--integration-image` | `h5box-node:22`、`h5box-playwright:1.63-all`、同 node | 后两个对着 `tests/e2e/Dockerfile`；集成的镜像要有 git |
| `--node-dir` | 无 | 一个 Node（`<dir>/bin/node`），挂进每个容器、放在 PATH 最前（给没有 Node 的镜像） |
| `--slot <道>[+<道>]=<核数>`、`--options <道>=<参数>` | `LAYOUT`、`laneOptions` | 逐次改分组与各道的参数（试验或核数很不同的机器） |
| `--lane`、`--timeout`、`--wait`、`--dry-run` | | 见上 |

工作站（16 个线程即 8 个物理核；集成要 git，`h5box-node:22` 没有）的入口脚本只放源码包、核对摘要，再这样调：
`--cpus 0-15 --cache <缓存目录> --apps <程序包.tgz> --integration-image h5box-toolchain:w10 --node-dir <放 Node 的目录>
--user 1000:115`。用时、各档的比较与失败见上面“并行与分片”的工作站实测。
