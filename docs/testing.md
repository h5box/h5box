# 回归手册

回归入口为 `npm run regress`（`scripts/regress.ts`，选择逻辑在 `scripts/regress-plan.ts`），Docker 并行入口为 `npm run regress:docker`（`scripts/regress-docker.ts`）。命令行参数与规则表以源码为准，本文只记设计取舍、跨模块约定、踩坑与当前未解决的已知偶发。

## 两档

| 档 | 什么时候 | 跑什么 |
| --- | --- | --- |
| `affected`（默认） | 每批合入 `main` 之前 | `typecheck`；改动够得着的 `unit`、`integration`；改动够得着的 `e2e:chromium`、`e2e:firefox`；改动到的步骤文件本身另在 `e2e-noapps:chromium` 跑一遍 |
| `full` | 发版之前；换浏览器镜像或 `node_modules` 之后 | 全部 7 道：加上 `e2e:webkit`（只作记录，不计整体失败，见 [status.md](status.md)）与 `e2e-noapps:chromium` |

- 基准是工作树（含未提交、未跟踪文件）与 `origin/main` 的合并基点；`main` 只在门槛通过后推进。
- **选择器只看得见仓库**：`demo/apps` 程序包、`node_modules` 缓存与夹具、浏览器镜像换了，选择器感知不到（`node.jsexe` 例外，见下文）。换浏览器镜像或依赖跑 `full`；只换程序包里个别程序时，在 `affected` 计划上经 `--plan-file` 加跑用到它们的集成测试及 Chromium/Firefox 步骤文件即可，不必每次跑 `full`（工作站并跑整套约 15–20 分钟）。

## 命令

完整选项见 `scripts/regress.ts` 文件头。容易踩坑的用法与约定：

```sh
npm run --silent regress -- --plan --json > plan.json   # 必须带 --silent，否则 npm 横幅会混进 JSON
npm run regress -- --plan-file plan.json --lane e2e:firefox --out /results
npm run regress -- summary /results                      # 退出码 0 过 / 1 败或缺结果 / 2 目录为空或用法错
npm run regress -- compare a.json b.json                 # 核对两次（如分片与不分片）跑过的用例集合是否一致
```

- **退出码契约**：外层脚本只认退出码（`0` 通过或无待跑、`1` 失败/缺结果/构建失败、`2` 用法或环境错），不解析输出文本。
- **`--jobs` 与容器限额**：默认取 `os.availableParallelism() - 1`；Docker 的 `--cpuset-cpus` 可见，但 `--cpus` 配额不可见，用 `--cpus` 限核时须显式传 `--jobs`。
- **`--shards` 与 `--pages`**：每片起一个独立浏览器实例；WebKit 单页共享内存按最大值计额度（[architecture.md](architecture.md) 缺口 3），须分很多片、同时只跑少量页（`regress:docker` 用 `--shards 999 --pages <核数/2>`）。
- **`--times`**：每轮跑完按文件并入 `<dir>/<道>.json`（没跑到的文件保留上次用时，树里已删的文件清掉），用于单元与集成从长到短排程及浏览器分片；单跑少数文件不会破坏整套排程。
- **`e2e-noapps:chromium`**：当前树存在 `demo/apps` 时，自动把仓库文件复制到临时目录、软链 `node_modules`、在那里构建并跑完再删（复跑失败文件时再复制、构建一次）。
- **手动驱动步骤与跑数**：`tests/e2e/run.mjs` 用 `STEP_FILES=<文件,...>`（`run.mjs` 指内置步骤）或 `STEPS=<正则>` 挑步；`tests/e2e/*-bench.mjs`、WASI 套件（`scripts/wasi-testsuite.ts`，[wasi.md](wasi.md)）与 `tests/integration/wasi-bench.ts` 均为手动脚本，`affected` 与 `full` 都不跑。

### 和工作站一样

云端/本机与工作站按同一份计划跑出的选中项与跳过项应一致，`npm run regress` 自动做以下对齐：

- **环境对齐（无条件执行，`--no-build` 不跳过；`regress:docker` 同样带 `--no-build` 跑各道）**：
  1. **剥离宿主堆上限**：从 `NODE_OPTIONS` 去掉 `--max-old-space-size`、`--max-semi-space-size`、`--max-heap-size`（容器里没有它们；带着跑会让盒内堆上限测试失败或向内核日志打警告），保留 `--use-openssl-ca` 等其余参数。
  2. **对齐浏览器启动参数**：云端容器的 Chromium headless shell 包装脚本默认会切到另一构建并删掉 `--use-angle=swiftshader`（导致 WebGPU 步骤画不出画面）与 `--disable-dev-shm-usage`；`regress.ts` 在未设置时补上 `PLAYWRIGHT_SHELL`（`CHROMIUM_HEADLESS_SHELL=playwright`、`CHROMIUM_KEEP_GL_SWITCHES=1` 等），使启动行为同工作站镜像。
- **跑道前的准备步骤（`--no-build` 跳过这三步，按以下顺序执行）**：
  1. **补齐夹具**：运行 `node tools/nodejs/fetch-fixtures.mjs`（已有跳过，取不到即停；含 npm 工程、`playwright`、`pywebview`）。AArch64 可选第三方程序（`node tests/programs/arm64/fetch.mjs` → `demo/apps/arm64/`）不自动拉取，缺失时 `arm64.test.ts` 与 `52-arm64.mjs` 对应条目带原因跳过。
  2. **按当前树重编盒内 Node**：有 `demo/apps` 时，用与 `regress:docker` 相同的 `scripts/regress-node.ts` 对 `NODE_INPUTS`、`node-native.wasmlib` 与宿主 Node 版本算键，与 `node_modules/.cache/h5box-regress/node.json` 不一致或产物被换过就重编 `node.jsexe`、`node-amaro.js`、`npm.tar.gz` 到 `demo/apps/`；程序包里原有的不直接用。
  3. **构建产物与镜像**：本地跑 `e2e:*`（或无 `demo/apps` 时的 `e2e-noapps:*`）时运行 `node scripts/build.mjs`。

另两项须人工对齐：
- **计划文件**：本地生成 `--plan --json` 交给工作站 `--plan-file`；工作站只拿 `--changed` 时看不到改动前文本，镜像名单改动会退化为全量步骤。
- **程序包**：`demo/apps/` 须与工作站 `--apps` 一致（不入库；解包后跑 `node scripts/build.mjs`）。

## 选择的规则

依赖图与完整规则见 `scripts/regress-plan.ts`（esbuild metafile 含字面量动态 `import()` + 字符串字面量仓库路径 + 构建包 metafile + `RULES`）。跨模块须知道的取舍与边界：

- **拿不准就全跑**：任意改动路径若既不在导入/路径字面量依赖里、也无 `RULES` 匹配且非文档（或导入图解析失败），直接回退到全部 5 条门槛道并在计划里列出该路径；删掉的文件按规则判断。
- **按需动态导入（`LAZY_IMPORTS`）**：`src/node/platform.ts → src/display/index.ts` 与 `src/agent/toolkit.ts → src/agent/desktop.ts` 仅当测试或步骤“自己的代码”（本文件及其导入的 `tests/` 辅助文件，不含 `src/`）匹配触发正则时才沿着这条边选中。把触发写法藏在 `src/` 里会导致该测试只在 `full` 里跑。
- **核心包 vs 边缘包**：改动进入 `CORE_BUNDLES`（`main.js`、`h5box.js`、`kernel.worker.js`、`process.worker.js`）、演示镜像（`tools/mkrootfs.mjs` 依赖）或 `run.mjs`/`serve.mjs`/`build.mjs`/`demo/dev.html` 时跑全部步骤；仅进入边缘包时只跑源码命中 `USES` 的步骤。`mkrootfs.mjs` 动态导入的 `src/node`（列 BusyBox applet、生成字体缓存）不进镜像，不算步骤依赖。
- **镜像名单改动（`LISTS`）**：`tools/mkrootfs.mjs` 与 `tools/userland.mjs` 的声明名单在拿得到改动前文本、名单外一字未改且改动行只有字面量时，只选自己代码里提到改动条目或名单名的测试/步骤（Node 测试还须能到达该名单文件）；纯注释改动不跑；无改动前文本（`--changed`）时按普通代码算。
- **附加检查**：仅用于类型导入的文件只跑 `typecheck`；任何 `.ts` 改动都跑 `typecheck`；改动 `src/`、`tests/`、`scripts/` 下代码文件必带 `tests/unit/wall-clock.test.ts`；计划里只要含测试必带 `tests/unit/regress.test.ts`；改动步骤文件必带 `e2e-noapps:chromium` 跑该文件。
- **路径字面量范围与提速边界（`replay` 判断）**：静态路径字面量扫描在 `src/` 内只认相对路径（`./`、`../`），不认仓库根相对路径，且不计 `.md`。实测多数合入触及内核或镜像，而集成测试经 `helpers.ts` 传递依赖整个内核，`affected` 仍近乎跑全套集成与浏览器步骤；日常提速主靠各道并行、浏览器分片以及把 WebKit / `e2e-noapps` 挪到发版前，不必在内核内部过度微调选择规则。

## 收尾的检查

`tests/e2e/run.mjs` 里标 `{ always: true }` 的步骤无论怎么挑步或分片都会运行，目前三条：
- `page is cross-origin isolated and boots`：其余步骤的前提。
- `the process worker script is downloaded once per boot, not once per process`：校验整页每次启动只拉一次 `process.worker.js`。**跨文件约定**：步骤里自己调用 `window.boot()` 起额外 box 时，须在 `finally` 中从 `ctx.requested` 删掉它们产生的 `/process.worker.js` 记录，否则这一步失败。
- `no errors were logged to the browser console`：对任意子集都成立（Firefox 放行 Service Worker 流取消的已知控制台报错，见 [architecture.md](architecture.md)）。

尾部的 `/root` 卷重载、镜像缓存重载、`cacheWorkerScript: false`、`?shell=bash` 故意不标 `always`：它们或是单功能用例，或依赖前面的 Portal 步骤把文件先读入缓存，单挑别的步骤时不成立，只随 `run.mjs` 自身步骤（总在第 1 片）运行。

## 结果文件与汇总

结果结构见 `scripts/regress.ts` 的 `LaneResult`。看汇总与排查时容易漏掉的点：

- **`skipped` 与 `skippedGroups` 分开计**：`describe(..., { skip })` 整组跳过记在 `skippedGroups`，里面的 `it` 不计入 `skipped`，查漏跑时两列都要看。
- **分片合并**：按“步骤文件 + 步骤名 + 同文件内第几次出现”合并；每片都跑的 `always` 步骤只算一次，任一片失败即判失败；某片非零退出但无失败步骤时记为崩溃失败。
- **复跑**：复跑的文件取第二次的用例与跳过，用时仍记第一次的（排程用）；道的 `ms` 含两次。分片的道复跑时照样分片。计数：浏览器道按合并后的用例重数；节点道用 node:test 的计数，减去复跑文件第一次的、加上第二次的（文件没有逐文件汇总——加载就抛错或被杀——时按它的用例数）；`cancelled` 取第二次的（被取消的测试只在失败的文件里，而失败的文件都复跑了）。
- **`unfinished`、`stoppedIn` 与 `pageWide`**：浏览器道一页没跑完时要复跑的步骤文件记在 `unfinished`，其中每页停在其中的那个另记 `stoppedIn`；整页失败的页（整页检查失败、退出非零却没有失败步骤、没留结果文件）不记 `stoppedIn`，按页算的在 `pageWide` 里每页记一条（`run <页号>: <失败的检查，几个用 ; 隔开>`，或 `run <页号>: exited with …`）。整页的失败在 `failures`（复跑后在 `passedOnRerun`）里记在 `run.mjs` 名下、带 `page`，按页算、不按文件算。页过了最后一个步骤文件、死在 `run.mjs` 收尾步骤（含跳过的）时，不记 `stoppedIn`，最后那个文件照样记进 `unfinished` 复跑（页可能就死在它身上）。复跑后 `unfinished` 是复跑那次的，`stoppedIn`、`pageWide` 留第一次的：上限按它们与第一次的失败数（`failedFirst()`）。
- **复跑后道过不过**：没复跑的部分按原判定通过（失败都有文件：节点道里 node:test 判失败而没有失败用例的文件，把被取消的测试或整个文件记成失败），且复跑那次自身判定通过（节点道看 node:test 的 `success`）。复跑时崩溃、卡住或没跑到的文件不算“复跑才过”；复跑本身抛错（如 noapps 重建树失败）时保留第一次的结果，`note:` 记原因。
- **目录保护**：`summary` 目标目录既无结果文件又无 `plan.json` 时以退出码 `2` 报错，不会误判为通过；分片正确性用 `compare` 对照 1 片与 N 片结果，应输出 `the same tests ran`。
- **发版前 `full` 汇总里的预期跳过**（缺包或夹具以外不应多出跳过）：
  - `unit`：1 条（`tests/unit/display.test.ts` 网页窗口注入输入，当前显式标 `skip`）。
  - `integration`：`bigfile.test.ts` 的 GiB 用例（需设 `H5BOX_BIGFILE_GIB`）、`fetchnet.test.ts` 的 pip 用例（需手备 `node_modules/.cache/h5box-fixtures/pip-http`，`fetch-fixtures.mjs` 不取）、`session-bus.test.ts` 的 `portal-demo`（需设 `H5BOX_PORTAL_DEMO`，含 1 个整组跳过）；未跑 `tests/programs/arm64/fetch.mjs` 时另有 `arm64.test.ts` 的可选组跳过。
  - 浏览器道：`e2e-noapps:chromium` 的无 `demo/apps` 说明记在 `notes`（输出 `note:`），不计入 `skipped`，其 `skipped` 另有二十余至三十余条缺程序包跳过（如 `77-volumes`、`97-serial`、`52-arm64`、`99-display-*`）；`98-audio` 在默认浏览器镜像里 Chromium 无头有虚拟输出、出声断言正常通过，跳过的是无声音服务的 Firefox（及 WebKit）；`10-clock` 第二步在页面载入后宿主时钟未被拨时跳过；`52-arm64` 动态链接一步在缺 `demo/apps/arm64/alpine` 时跳过；Firefox 跳过跨源 frame 输入/脚本项；WebKit 跳过无 WebGL/WebGPU/OPFS/指针锁/Web Serial 的项。

## 怎样加测试才会被选到

### 选择器与结构约定

- **静态可见性**：单元/集成放 `tests/unit/*.test.ts`、`tests/integration/*.test.ts`；不经导入读到的文件把路径写成字面量（`path.join(root, ...)`、`new URL(..., import.meta.url)`、`join(import.meta.dirname, ...)`；注意 `src/` 内只认相对路径 `./` / `../`，仓库根相对路径字面量不会被识别而静默漏选），读目录或 `.md` 的在 `RULES` 登记。
- **步骤文件与边缘包**：新步骤写成 `tests/e2e/steps/NN-名字.mjs`；源码（或它导入的 `tests/` 辅助文件）里显式出现 `USES` / `JS_EXECUTABLES` / 测试程序名 / 镜像程序名 / GL·WebGPU 字样，不要藏在 `src/` 里。新增构建包须登记到 `CORE_BUNDLES` 或 `USES`；树里每个新增文件都须被依赖或规则覆盖（`regress.test.ts` 守卫）。
- **显式跳过**：缺夹具或平台能力时调 `ctx.skip(步骤名, 原因)`，不要静默 `return`。
- **手写 `--plan-file`**：每个选中文件（或 `files: null` 时的 `'*'`）都须在 `why` 里有理由数组，否则开跑即被 `checkPlan()` 拒绝。
- **反证检查**：新机制写完后拆掉它重跑测试，确认至少一条测试失败且报错干净。

### 避坑（不看容易写出偶发或 OOM）

- **比较内核对象只断言布尔值**：对文件、inode、进程、租约用 `assert.ok(a === b)`，不要用 `assert.equal`/`deepEqual`——失败时序列化整个内核对象图曾吃到 13.5 GB 内存被杀；字节按长度 + `Buffer.compare` 比（`tests/unit/lease.test.ts` 的 `bytesAre`）。
- **不要拿 Node 定时器时长和 `performance.now()` 比下界**：Node 定时器按毫秒取整排程会略早触发（本机 400 次 `setTimeout(100)` 有 78 次早到，最短 99.1 ms），改为断言事件先后而非耗时。
- **跨源 frame / DIP 的点击与焦点（`tests/e2e/frame-focus.mjs`）**：
  - `pressesReach(p, () => screenFrame)` / `pointerReaches()`：Chromium 按合成器命中数据送鼠标，截图或层变化后那一下可能落回嵌入页（页内带 DIP 的 iframe 如 `99-display-browser` 同样需要 `pressesReach(p, () => p)`）。
  - `clickIn()`：OOPIF 点击改焦点是异步的，点击后立刻按键会掉到顶层页（工作站压测 7/120 丢键，等 `activeElement === iframe` 后 0/120）。
  - 注入 `keyboard` 消息延迟统一用 `evaluate(lateKeyboard, [ms, all])`。
- **WebKit 缺 `Element.moveBefore` 与指针坐标取整**：
  - WebKit 26.6 没有 `Element.prototype.moveBefore`，frame 模式步骤不能事后 `attach()` 把 iframe 挪进容器（会报 `EOPNOTSUPP`），须先判 `typeof Element.prototype.moveBefore === 'function'`，无则用 `{ frame: { url, parent } }` 直接建在容器内（否则 `99-display-shell-places`、`56-portal-isolation` 一类步骤在 WebKit 必败）。
  - WebKit 会把指针事件 `clientX`/`clientY` 截断为整数，`frame-focus.mjs` 的 `pointerReaches()` 因此放宽到 1 像素以内并来回挪动 2 像素；自写坐标断言勿按小数精确比对。
- **单路输入、双路读序与 Firefox `MessagePort` 滞后**：一次交互只走一条输入通道（浏览器事件或 `box.display.input()`），混用须在中间等程序处理完的可见状态，不可靠固定延时。用户输入与外壳 `title`/`path` 经屏幕的 `MessagePort` 到合成器，而 `box.display.*` / agent 调用走内核 Worker 的 `postMessage`；Firefox 155 中端口消息常晚于紧随其后的内核往返（实测发消息后紧接第 1 次往返时 298–300/300 未到、第 2 次往返后仍 69–112/300 未到，Chromium 仅 0–1/300）。页面操作后立刻调 `box.display.*` 或 agent 工具（如 `98-agent-desktop`、`99-display-shell-picker`）须先轮询确认合成器已收到（如 `operator()`、`titled`），不可只读一次。反向同理：跨站 frame 模式下 `box.display.windows()` 直达内核 Worker，而屏幕文档收到 `ToPage layout` 更新 DOM 是异步的（Chromium 153 点击后 `MessagePort` 投递滞后 ~10–15 ms、晚于 CDP `Runtime.evaluate`），窗口打开或取消最小化后读取/点击外壳按钮（如 `99-display-pywebview`）须轮询等到 DOM 可见且尺寸非零，不可对 `display: none` 节点取 `getBoundingClientRect()` 误当 `(0, 0)` 点击。
- **Firefox `Atomics.wait` 同步等待须循环判标志**（`55-node-workers`、`tests/integration/sqlite-cases.ts` 引用）：worker 在 `store(flag, 1)` 与 `notify` 之间被耽搁时，等待方看到标志已置位直接取走消息（`not-equal`，Firefox 约 1.5%、Node 0.05%–0.5%），下一次单次 `Atomics.wait` 会被上一轮迟到的 `notify` 提前唤醒而读到 `undefined`；同步等待必须循环到标志置位后再取。
- **短命进程 Worker 的 CDP 调用**（`59-node-debugger`）：进程 Worker 在自动附着或 CDP 调用发出后、应答前退出时，协议会抛 `No session with given id`（`-32602`，在未 `await` 的回调里会变成未处理拒绝拖垮整片）或永不返回致步骤等满 300 s。写 CDP 步骤须忽略 `-32602`，并在收到 `Target.detachedFromTarget` 时主动拒绝该目标上所有挂起调用。
- **合成输入法事件**：`99-display-ime`、`99-display-egui` 造组字时须把组字串拼在 textarea 原有内容之后（里面常驻 16 个垫底空格，见 [display.md](display.md)），整框改写等于发 16 次退格；删字序列用 CDP `imeEdit`（`keyCode` 229 + 编辑命令）。
- **盒外读盒内正写的 OPFS/目录文件**：并发替换时 `getFile()` 拿到的快照读 `text()` 可能报 `NotReadableError` 或 `NotFoundError`（Chromium 约 1%），测试里须像产品一样重取快照重试（`99-display-shell-notepad` 的 `onDisk`）。
- **门户限流与节奏**：`99-display-shell-portal` 连续要超过 8 个选择框须按 `PORTAL_LIMITS`（桶深 8、500 ms 回 1）自行控速，否则机器越快越容易撞限流。
- **演示页 `/root` 卷自动提交与 Node 跨端口消息顺序**：演示页存放处为空时，`/root` 卷挂载后静 1 s 自动提交初始文件，会多读镜像块或把初始层并进后续提交——数镜像 Range 次数前须先 `sync()`，卷层数断言写 `1 ≤ layers ≤ gen`。Node 集成里若两个 `MessagePort` 同时就绪（如 `nodejs-codecache.test.ts` 的代码缓存端口与退出端口），libuv 按端口建立顺序派发，测试听到退出后须等一次 `setImmediate` 再读另一端口留下的状态。
- **特定步骤/单测的非直观限制**：
  - `tests/unit/gpu.test.ts`：修改 GPU 执行端后用 `GPU_CALLS=write` 重记 `gpu-calls.json` 并审 diff。
  - `tests/integration/display.test.ts`：`each commit comes once` 依赖同一 `describe` 里前序用例调用 `enable()`，单独 `--test-name-pattern` 挑跑会报 `ENODEV`。
  - **Firefox 无头 WebGL / `Xvfb`**：无头 Firefox 无 X 显示就没有 WebGL；`95-display-gl`、`96-display-gl-apps`、`99-display-wgpu-rs` 自起 `Xvfb`（无则跳过），而 `99-display-egui` 及其导出的 `firefoxWithGl()`（被 `99-display-wordcraft`、`gridcraft`、`deckcraft`、`pdfcraft`、`modeling`、`cadcraft`、`photocraft`、`data-control`、`dnd-apps`、`window-fit` 共用）缺 `Xvfb` 时直接抛错。`95-display-gl` 中 Playwright Firefox 有时漏报 Worker `close`（靠 `evaluate` 2 s 超时判）。
  - **raylib 键态采样**：每帧只采一次，`96-display-gl-apps` 按键须按住 ≥ 60 ms；`97-display-lock` 按键与连续 `F` 间隔须用 300 ms（松开与下一次按下落在同一帧时 raylib 看不到）。
  - **WebGPU 步骤**（`99-display-webgpu*`、`99-display-wgpu-rs`、`99-display-egui`、`99-display-modeling`、`99-display-cadcraft`、`99-display-photocraft` 等）：无头 Chromium 仅带 SwiftShader Vulkan 开关（`WEBGPU_SWITCHES`）才有 WebGPU adapter，由步骤另起带开关的浏览器，不污染主运行浏览器。
  - `98-audio`：默认浏览器镜像无声音服务，Firefox 跳过出声核对（容器里 Firefox `AudioContext` 约需 2 s 启动，且已关上下文的 `AnalyserNode` 保留旧数据，步骤按新流采样率区分）；真出声需用带 PulseAudio 空设备的镜像（工作站 `h5box-playwright:1.63-all-au1`）。无头 Chromium 与 Playwright Firefox 均放行自动播放，自动播放策略须人测（[audio.md](audio.md)）。
  - `97-display-lock` / `99-display-ime` / `99-display-drop`：无头下 Esc 不退指针锁/全屏、锁下真鼠标 `movementX/Y` 不可信、Firefox 无头下 `persistStorage()` 弹窗挂起（测试把 `'pending'` 算过）、无真输入法、CDP 拖放丢非 ASCII 路径、Chromium 必拒 Wake Lock。

## 宿主时钟被拨

- **强制单调时钟**：所有时限、超时、轮询、耗时一律用 `performance.now()`。必须读墙上时钟（与盒内/宿主时钟比对、文件时间、展示/命名、跨 SW 重启、跨线程截止）时，在行尾写 `// wall clock: <理由>`。`tests/unit/wall-clock.test.ts` 扫描 `src/`、`tests/`、`scripts/`，未标注的 `Date.now`、无参 `new Date()`、`Date()` 直接失败。
- **成因（工作站实测）**：WSL 对时会周期性把墙上时钟单步拨前（11-22 约每 34 s 拨前 1.7–2.0 s；11-24 约每 32 s 拨前 2.7–3.1 s；12-01 每 35 s 拨前 2.93 s）。在盒内断言墙上时钟间隔（如 bash `time`）须改用单调时钟或扣除实测墙上与单调时钟之差。
- **压测注入**：`H5BOX_CLOCK_STEP=<步长 ms>/<间隔 ms> node --import ./scripts/clock-step.ts ...`（不进门槛；自测 `clock-step.test.ts`）。同步拨动主线程、模块启动的 `worker_threads`（不含 `eval` 起的）、子进程及 Playwright 页面的 `Date`；不拨页面 Worker、SW 与单调时钟。
- **跨线程宿主时钟分叉与对表实测**（工作站真实拨动，供 [architecture.md](architecture.md) 缺口 19 与 [lite.md](lite.md) 引用）：
  - 真实拨动 2.9–3.4 s 后比较 `performance.timeOrigin + performance.now()`：Chromium 153 拨后新起或首次读钟的 Worker 与跨源 frame 永久快整步（+2915 / +3403 ms）；Firefox 155 同内容进程不变、另上下文页面快 +3403 ms；Node `worker_threads` 不变（差 0.9 ms）。精简 box 跨线程截止因此仍用墙上时刻。
  - 盒内修复验证（`10-clock.mjs` 第二步，可设 `HOST_STEP_WAIT=<秒>` 等待真实拨动）：修前 Chromium 153 新起 Worker 里 `CLOCK_MONOTONIC`/`CLOCK_REALTIME` 快 +2412–3120 ms（两次拨动 +4889 ms），300 ms `timerfd` 实测 2715–3420 ms；修后（`alignHostClock`）108 个读数均落在内核盖章区间内或外偏 ≤ 0.24 ms，`timerfd` 300–308 ms。
  - 成本：连续读 `clock_gettime`（Chromium ~138–166 ns）与同 Worker 连续起进程（0.69–1.01 ms）无变化；未拨钟时 wasm 映像 0 次 `host_time` 往返，拨钟后 Chromium 新 Worker 首个进程多 1 次往返（中位数 3.25 → 3.58 ms），Firefox/WebKit 为 0 次。

## 并行与分片

- **并发隔离约定**：集成测试宿主端口一律 `listen(0)`；`pack-dist.test.ts` 在树副本构建；e2e 临时文件写成 `demo/e2e-…-<随机>` 并由 `.gitignore` 忽略，防止并行 `unit` 扫描树文件时看到它们。
- **排程**：有 `--times` 时单元与集成均按用时降序启动（新文件视作最长），浏览器分片贪心塞进最空片（`run.mjs` 固定第 1 片）。
- **并发与分片实测依据**（`scripts/regress.ts` 与 `scripts/regress-docker.ts` 默认值的来源）：
  - **4 核云端容器**：集成吃满 CPU（串行 1249 s → 2 路 768 / 743 s、3 路 665 / 647 s、4 路 629 / 620 s；3 路按上一轮用时排 609 s；3 路总 CPU 为串行 1.4×、4 路 1.8×，最长的 `nodejs-frontend.test.ts` 负载下约 260 s 定了下限），3 路后收益递减；`scripts/regress.ts` 默认按 `os.availableParallelism() - 1` 对齐 `node --test` 默认值（4 核上恰好为 3），多核 Docker 下改为 `Math.round(n * 2 / 3)`。Chromium 2 片把 560–604 s 压到 349 s。
  - **工作站 16 线程 / 8 物理核 Docker**（`regress:docker`，Ryzen 9 7900，62 GiB，集成 6 线程 / Chromium 4 / Firefox 4 / 类型检查与单元 2）：

    | 集成 `--jobs` | 浏览器 `--shards` | 集成 (s) | Chromium (s) | Firefox (s) | 整轮 (s) | 失败 |
    | --: | --: | --: | --: | --: | --: | --- |
    | 4 | 1 | 282 / 284 | 417 / 416 | 651 / 639 | 662 / 650 | 0 / 0 |
    | 6 | 2 | 295 / 298 | 291 / 289 | 445 / 432 | 456 / 443 | 0 / 0 |
    | 8 | 3 | 312 / 319 | 260 / 261 | 435 / 460 | 446 / 471 | 3 / 1 |

    集成超过核数的 2/3 反而更慢且在 8 路露出负载失败；同线程与参数下各道并跑相对单跑各慢约 20%（集成 6 路 239 s → 295 / 298 s、Chromium 2 片 241 s → 291 / 289 s、Firefox 2 片 364 s → 445 / 432 s，8 物理核全忙）。按物理核配对分配（`pairUp` 读 `thread_siblings_list`）优于跨核奇数分配（`full` 581 s → 554 s → 整核切分）。默认 `--cpus 0-15`：门槛给集成 6 线程 4 路、Chromium 4 线程 2 片、Firefox 6 线程 3 片；`full` 各 4 线程（集成 3 路、Chromium 2 片、Firefox 2 片、WebKit `--shards 999 --pages 2`）。noapps 与 Chromium 同规则分 `ceil(线程/2)` 片（`full` 的 4 线程槽 2 片，落到门槛的 6 线程槽时 3 片），不排在 Chromium 后，而由最先跑完自己各道的槽接走（`FIRST_FREE`）；`--dry-run` 与 `docker.json` 的 `slots` 仍把它列在 Chromium 的槽（分核用），实际用的核看 `docker.json` 的 `lanes[].cpus`。WebKit 必须一文件一页（`--shards 999`）的依据：12 片（每片约 4 文件）时，跑完 `12-worker-reuse`（当时 600 进程）后同页后续进程全报 `ENOMEM`、连带拖垮 6 步；改为每文件一页、同时 2 页（4 线程）后其余步骤不再受波及。v0.9.0 整套参考用时：1044 s（详见 [status.md](status.md)）；12-12 noapps 排进空槽后：准备 47 s + 各道 865 s（最晚 Chromium 859 s，noapps 2 片 181 s 接在 Firefox 后）。
  - **浏览器容器 `/tmp` 必须用 tmpfs**：Firefox 写 OPFS/目录句柄每文件都 `fsync`（回归满载时磁盘 `fsync` p90 28 ms，空闲 1.1 ms），数据目录落盘曾让 `76-localdir` 超 300 s；改为 `--tmpfs /tmp` 后单步 65 s → 5.5 s、整文件 216 s → 52 s、Firefox 整道 792–896 s → 573 s。

## 失败的归类

**门槛处理原则**（12-12 起）：一道跑完，这道里失败的测试文件（单元、集成的 `.test.ts`，浏览器道的步骤文件）自动单独复跑一次。浏览器道一页（一片）没跑完时（进程退出码非零且没走到 `run.mjs` 最后一步），还要复跑没开始的步骤文件、停在其中的那个（在步骤之外抛错的也算：它照样记进 `files`；已过最后一个步骤文件、死在 `run.mjs` 收尾步骤时，最后那个文件照样复跑，只是不算停在其中）、以及页里带 `run.mjs` 时它自己的步骤（在步骤文件之后还有几步）；记在 `run.mjs` 名下的整页检查（`always`）失败或退出非零却没有失败步骤时，复跑这一片的全部文件。这些记在结果文件的 `unfinished`（停在其中的那个另记 `stoppedIn`，按页算的整页失败每页一条记 `pageWide`），随失败的文件一起复跑；`--no-rerun` 关掉（查偶发、做对照时用，`regress:docker` 同名选项传给各道）。
- **复跑通过**：这道不算失败，照常合入；结果文件的 `passedOnRerun` 记下文件与第一次的失败信息。`summary` 分两节：第一次真失败（有失败，或页停在其中）、复跑才过的列在 `passed when run again (<n>)`，`result:` 行带上 `<n> passed only when run again`，下面“复跑才过的要记”只数这些；页没跑到或可能没跑完、复跑才跑完的列在 `may not have run to their end the first time, passed when run again (<m>)`，`result:` 行另带 `<m> may not have run to their end the first time`，不算偶发（整页检查失败的页整片复跑，其中跑完了的文件也在这一节）。
- **复跑仍失败**：照旧算失败，`failures` 里两次的都留（第二次的带 `rerun`，汇总里是 `FAIL (run again)`），先按下面的清单归类，不在清单里的按新问题定位。
- **第一次真失败的文件与整页失败的页合计超过 5 个**：不复跑，直接判失败，多半真坏了，复跑只拖时间。只数有失败用例或失败步骤的文件，加上每页停在其中的那个，再加按页算的整页失败（`pageWide`，每页 1 个）：没有失败步骤的崩溃、没留结果文件、启动检查（在其他步骤之前的 `always`）失败的页，以及步骤之后的整页检查失败、这页又没有失败步骤的页；步骤之后的整页检查失败、这页有失败步骤时，只算它的失败文件（不另加 1 页）。整页的失败（带 `page`）都不按文件算，`run.mjs` 只在它自己的非 `always` 步骤失败时算一个文件。没开始的文件与 `run.mjs` 在步骤文件之后的步骤不计数，照样随着复跑：一片崩在第 3 个文件、后面 40 个没开始，算 1 个，这 41 个（第 1 片还有 `run.mjs` 自己的步骤）都复跑，照常分片；三片各在步骤外崩一次算 3 个，复跑这三片；三片各有一个失败步骤、控制台检查也失败，算 3 个，复跑这三片；启动检查失败、5 个文件跟着失败的页算 6 个；4 个文件有失败步骤、另 4 片在步骤外崩，算 8 个，不复跑。口径只在 `scripts/regress.ts` 的 `failedFirst()`，GitHub Actions 跨片合计也用它。`note:` 分开写真失败几个、可能没跑完的几个：`6 files failed, more than 5 (and 40 that may not have run to their end): none ran again`，有整页失败时如 `4 files and 4 whole pages failed, more than 5 (…)`。WebKit 同样复跑，仍只记录；类型检查不复跑。
- **复跑才过的要记**：同一条在 `main` 上一周内第三次“复跑才过”，统筹开任务修它。下面的清单记未解决的偶发，供归类“复跑才过”与“复跑仍失败”；只留未解决的，修掉即删，新出现的补进去。

**整轮普遍变慢的排查**：若多步耗时同步放大 1.5–2.3×、计时断言成片超线，先拿同名步骤耗时与上轮对比，再检查 Windows 宿主 CPU（如 `explorer.exe` 异常或 `wslhost.exe` 线程空转占用逻辑核——WSL 内 `vmstat` 的 `st` 为 0 看不出来），确认不是宿主机器卡顿后再动断言。

**工作站崩溃日志对表**：WSL 内核 `dmesg` 时间戳比开机秒数多两天多，不可直接换算墙上时间；须拿同一轮容器启动的 `eth0: renamed from veth…` 对 `docker inspect` 的 `StartedAt` 锚定时间（误差 < 1.5 s）。注意 Firefox `DOM Worker` 段错误甚至会落在通过的轮次里（崩溃页不在当前步骤上）；Chromium 崩溃日志里 `Chrome_IOThread` 是主浏览器进程异常退出（页面模式也会发生），勿与 `55-frame` 故意崩掉 frame 进程留下的 `Chrome_ChildIOT` 混淆。

**已查清的浏览器与上游缺陷（产品不改或已绕开）**：
- **Playwright Firefox 跨源隔离页含跨源 iframe 时 `page.reload()` / `location.reload()` 挂死**：一个空跨源 iframe 即复现（`tests/e2e/browser-quirks.mjs`），官方发布版 Firefox 155/160（WebDriver BiDi 与页面自重载）均在 0.15 s 内完成、新盒 0.1–1.1 s 起来；产品不改，步骤改在同上下文另开新页再关旧页（`76-localdir` 先关再开）。
- **Playwright ≥ 1.65 Chromium 杀掉 OOPIF 时误把嵌入页标为 `Page crashed`**：空跨源 OOPIF（`Page.crash` 或 `SIGKILL`）即复现（`tests/e2e/browser-quirks.mjs`）；脱离 Playwright 直连原生 CDP（Chromium 159 headless shell/完整版）及 Playwright 1.63/1.64 均不报错，1.65+ 因 `CRPage` `FrameSession._onTargetCrashed()` 未判主 frame 即销毁全部执行上下文；产品不改，`55-frame.mjs` 改经嵌入页独立 CDP 会话 `Runtime.evaluate` 并监听其自身 `Inspector.targetCrashed`。
- **WebKit 预载标记与并发 `import()`**：(1) `<head>` 中的 `<link rel="modulepreload">` 在 WebKit 26.6 会让失败的模块请求跨重载粘滞（连续重载、`location.replace`、等 20 s 重载仍不重问服务器，须先去 `about:blank`）；演示页因此改用 `<script type="module" async src>`，测试缺文件场景时各情形须用独立上下文。(2) WebKit 中一个模块已到但未就绪时再次 `import()` 会重发网络请求（曾致 `12-boot-order` 6–7/8 败）；`src/api/display-load.ts` 的 `PageModules` 等所需模块齐后再接屏幕，并在浏览器报错不带地址时补拼 URL。

### 当前未解决的已知偶发与失败

**Chromium**：
- **浏览器进程异常退出**（`Target page, context or browser has been closed`，宿主 dmesg 为 `Chrome_IOThread trap int3`，`chrome-headless-shell` 偏移 `0x6c6bde1`，页面模式也会发生，勿与 `55-frame` 的 `Chrome_ChildIOT` 混淆）：在 `76-localdir`（`npm ci`、`localVolume`）与 `77-volumes` 多次出现，连带拖垮同片后续步骤，原因未明。
- **`76-localdir` frame 模式 `BlobRegistry::Register` 杀 frame 进程**（已上 `src/shared/handoff.ts` 绕法）：因原发生率低（改前 1/49 与 0/35、改后 0/48 与 0/42）仅与绕法相符、未完全证伪；**若再出现（复跑才过也算）按新问题查**。
- `99-display-browser`：`browser tabs in the title bar (frame)` 等键盘回地址栏超时；有头 `playwright-cli` 极偶发点击后仍读到 `Count: 0`。
- `99-display-webwin`：`pages that focus themselves…` 偶发漏键（frame 模式若再现先查 `keyboard` 消息 `at`/`now` 与按下时间戳；page 模式在云端容器见过少 1 键 `15 !== 16`）。
- `42-portal-capture`：满载偶发少键或 `missing: 1`。
- 偶见单次负载失败：`77-volumes` 页面 `Target crashed`、`79-cxx` 步骤外 300 s 无进展、`45-python` C 扩展 300 s 超时、`99-display-gridcraft` `saveInPlace` 15 s 写盘超时。

**Firefox**：
- **内容进程偶发崩溃**（`Target crashed`，宿主 dmesg 为 `DOM Worker segfault at 8`，偏移低位 `b30`，[architecture.md](architecture.md) 缺口 9；段错误甚至会落在通过的轮次里）：多见于 `12-worker-reuse`、`56-lite`、`72-webcodecs`、`99-display-shell-tasks`；崩后该片停在其中的文件、没跑到的文件与 `run.mjs` 自身步骤记进 `unfinished` 随失败文件复跑（若是无失败步骤的崩溃或整页检查失败，则是这一片的全部文件）；上限只数停在其中的那个（无失败步骤的崩溃、启动检查失败每页算 1 个；步骤之后的整页检查失败的页没有失败步骤时算 1 个），没跑到的不计数，所以不超过 5 片各崩一次也照样自动复跑，不必整道重跑。
- `56-lite` `page stays smooth`：满载下 5 ms `setInterval` 间隔偶超 100 ms 上限（见过 306 ms，工作站 184 轮中位 20 ms / p95 54 ms；用的是单调时钟，与对时无关）。
- 偶见单次失败：`75-bigfile` 等 `download` 30 s 超时（256 MiB 减肥前平时已 23–34 s，现默认已减至 96 MiB）、`run.mjs` Vim 30 s 超时（超时已附 `onTerminal` 现场）、`99-display-shell-notepad` OPFS 读抛 `AbortError`。

**Node 集成 / 单元**：
- `nodejs-workers.test.ts` BroadcastChannel 50 线程：CPU 不足时 20 s 超时（Node 宿主 Worker 缓存优化前后，4 核空闲墙上 / CPU 耗时 `2.85–3.03 / 10.7–11.6 s → 2.26–2.32 / 8.5–8.7 s`，实测仍需约 0.42 核 CPU，单跑集成 11 路时曾败 3 次；优化做法见 [process-start.md](process-start.md)）；再败看 18 s 线程清单（几十个线程跑 JS 为算力慢，只剩主线程停 `wait_events` 为挂住）与 `/tmp/last-words.js.state`（`49 条、50 个已结束、都是 0` 为丢消息）。不经 `npm run regress` 本地单跑须去掉 `NODE_OPTIONS` 的 `--max-old-space-size`，否则堆上限用例必败。
- Next.js `next dev --webpack`（`tests/integration/nodejs-async-context.test.ts`）：重负载下偶发首请求 30 s（`FETCH_TIMEOUT_MS`）超时（轻载首页编译约 10 s，已排除时钟拨动；`nodejs-web.test.ts` 仅跑 `next build --webpack` 与 `next start`）。
- `shell.test.ts` `lists processes from /proc`：未修的测试竞争——断言 `sh -c ps` 状态为 `S`，高负载下 `ps` 可能抢在 shell 进 `wait4` 前读到 `R`。
- `agent.test.ts` bash `stopping a command`：满载下见过两次缺 `last words`，单跑复现不出。
- 偶见单次负载失败：`display.test.ts` SDL3 1 s 剪贴板等待与 foot 输入法/滚轮（已加空 preedit 探测等待，待长跑确认）、`nodejs-vite.test.ts` 原生构建侧失败、`nodejs-os-perf` ELD 直方图 20 ms 定时器、单元 `agent-remote.test.ts` `channel` 组 50 ms 时限、`nodejs-addons.test.ts` @swc/core 一条盒里 npm 装替身 `@swc/wasm` 报 `Z_BUF_ERROR: zlib: unexpected end of file`（12-12 GitHub Actions 上 4 次整套见 1 次，未查）。

**WebKit（只作记录，不拦合并）**：
- `99-display-shell-tasks` 页面 40 进程一步（[architecture.md](architecture.md) 缺口 3 & 缺口 20）：(1) 单页 2 GiB 共享内存上限仅够约 22 块（实起 19–28 / 40，报 `ENOMEM`）；(2) 开启 `workerReuse` 时杀一批进程后并发建内存约一半轮次卡死在 `src/kernel/mempool.ts` 的 `new WebAssembly.Memory({ shared: true })` 满 300 s——共享内存打底日志 54/54 停在构造函数内，容器 ~280 线程全睡 futex/poll，页面主线程与同页另一 box 照常；`fill()` 总卡在第 10 个进程（前 8 个用池中内存与复用 Worker，第 9 个新建成功，第 10 个新建不回）。最小复现（杀 20 起 40）46/162 轮卡、真实步骤 10/15 卡；顺序起 0/20、前面不起不杀 0/20、关复用 0/55（真实步骤 0/5，仅败在额度不足），但关复用代价大（`/bin/true` 顺序 1.05 → 4.63 ms/个、8 并发 0.93 → 2.38 ms/个、三段管道 7.8 → 21.8 ms/条）。**已排除**：内存额度见底（限 256 / 64 MiB 40 个起得来时仍卡 4/20、2/20）、杀后静置（等 5 s 仍卡 1/20）、缩小批大小（8 个一组仍卡 3/20）、调用 `terminate()`（不调仍卡 5/20；晚 4 s 调 0/20 但内存收不回仅起 0–13 个）、Worker 被回收（留全部引用仍卡 13/50）；纯 JS 模仿 150 轮 0 复现（上游 `WasmMemory.cpp` 同步整堆回收卡住系推断，真 Safari 未测）。
- **内核“先分配进程内存、后分配系统调用通道”次序不可颠倒**（`src/kernel/kernel.ts` 启动 / `fork` / `spawn` 路径源码无注释）：WebKit 共享内存额度见底时，先失败的是 `WebAssembly.Memory` 才会触发内存池清空与 GC 重试；改回先分配通道会绕过重试触发 `Target crashed`（如 `46-userland` `file` 一步；整轮实测先通道 2/2 崩、先内存 0/6 崩，单跑单步不露，须两页并开才现；通道仍须在登记进程之前申请）。
- `99-display-shell-notepad` frame 模式 Tab 键触发 `style-src-attr inline` CSP 违规：WebKit 对 `execCommand('insertText', false, '\t')` 自加内联样式；产品为保留浏览器撤销未改。
- 既有基线失败与其余偶见：v0.9.0 及近期 `full` 仍败的 `99-desktop-page`（缺文件提示措辞）、`40-outbound`（外连一步）、`89-display-portal` frame 会话总线 `0 !== 1`、`56-portal-isolation`（缺 DIP / `moveBefore`）、`55-frame` Wisp 网关与中继 `502 !== 404`；`45-python` 线程一步（高负载偶发 `parallel False`，线程池 4 个各睡 0.5 s 的任务合计超 1.5 s，`tests/integration/python-cases.ts` 引用）；`12-worker-reuse`/`40-http`（16 MiB / `recvfrom`）/`77-rust`/`50-signal-poll` 共享内存额度崩溃或 `EIO`；WSL 对时透传进 WebKit 单调时钟（缺口 16，`50-signal-poll` `alarm(1)` / `45-python` sleep 偶报 3–4 s）；以及 `page.goto` 30 s、`73-ffmpeg-webcodecs`/`43-curl-h2`/`85-limits` 300 s 偶发卡住。

## 测试减肥

当前测试组织的四条规则（改动测试时须守住）：

- **共享不压缩测试镜像缓存**（`tests/integration/image-cache.ts`）：统一 `level: 0` 存于 `node_modules/.cache/h5box-test-images/`（测压缩/格式的用例除外）。键由 `rootfsEntries()` + `extraEntries` + `mkimage`/`mkrootfs` 静态导入图（`keyInputs()`）+ mtime + `fontCache` + 版本算 SHA-256。
  - **三条坑**：(1) `fontCacheEntries()` 经动态导入跑盒内 Python，内核改动若影响字体缓存不进键，须手删缓存目录；有 warning 时本次不入缓存。(2) 写完用 `linkSync` 发布、已有不覆盖（`EEXIST` 忽略）——用 `rename` 覆盖会改 inode/mtime，使 `serve.mjs` 的 ETag 变化，导致并行分片正读到一半报 `EIO`。(3) 命中更新 atime 时把 mtime 写回所在毫秒中点 `(Math.floor(mtimeMs) + 0.5) / 1000`——`utimes` 用双精度秒会截断纳秒导致约一半文件 mtime 回退 1 ms 从而触发 ETag 变化。
  - **淘汰**：超过 `H5BOX_TEST_IMAGE_CACHE_MB`（默认 2048 MiB）按 atime 从旧到新删，但 2 小时内用过的不删（一轮 `full` 约占 0.9 GiB+，删早了正读的片会 `EIO`）。
  - **实测**（2 核容器）：完整镜像命中 2.1 s（软链 1.74 s），对比冷构建 6.0 s、旧 zlib-9 15.6 s。
- **跑数出门槛**：纯计时/体积测量一律放独立 `tests/e2e/*-bench.mjs`，`full` 也不跑。
- **浏览器去重**：纯逻辑集只在 Node 集成全跑；共享 `*-cases.ts` 用 `browser` 字段（`http-cases.ts` 出网另用 `browserOutbound`）标注留给浏览器的代表项及理由，步骤按字段筛选并断言非空，不按下标挑。纯 CLI/无窗口步骤只跑 page，涉显示/输入/存储/隔离的跑 page + frame。
- **压测减量**：规模按机制阈值取最小有效倍数（如 `12-worker-reuse` 120 进程 = 15× 8-worker 池上限、`75-bigfile` 96 MiB = 3× 32 MiB 内核堆上限）。2 核容器同参数实测（`0f5efd8` 对 `test-diet`）：集成 −15.4%、Chromium −48.3%（476 → 356 步）、合计 −25.5%。

## 在有 Docker 的机器上：`npm run regress:docker`

完整参数与环境变量见 `scripts/regress-docker.ts` 文件头（所有 `--<name>` 对应 `H5BOX_REGRESS_<NAME>`）。无 `.git` 树与 `npm ci` 之前均可直接用 Node 运行（仅导入 `node:*` 与 `regress-node.ts`）。

- **挂载与缓存约束**：
  - 依赖按 lockfile、根与各工作区 `package.json`、容器 Node 摘要缓存（保留最近 2 份）并**只读**挂入 `node_modules`；树里原 `node_modules` 须是普通目录而非软链（是软链直接报错）。
  - `node_modules/.cache`（夹具、Node 源码包、测试镜像缓存）可写挂载；准备阶段在 `--integration-image` 里跑 `git --version && node tools/nodejs/fetch-fixtures.mjs`。
  - `--apps` 接受目录或 `.tgz`（解一次缓存 2 份），再硬链并拼上按当前树构建的 `node.jsexe`、`node-amaro.js`、`npm.tar.gz` 后只读挂为 `demo/apps`。
- **容器与锁**：
  - 浏览器容器自动按同时打开页数给 `--shm-size <pages+1>g`，且 `--tmpfs /tmp`（避免 Firefox 刷盘瓶颈）。
  - 缓存内 `run.lock` 与在跑的 `h5box-regress-*` 容器防重叠运行（默认退出码 `2`，加 `--wait` 排队）；收到 INT/TERM/HUP 先停自己起的容器再退出 `130`；单道超 `--timeout`（默认 3600 s）强停并判失败。
  - `<out>`（默认 `.regress/docker`）每轮清空重写，若目录非空且无 `.regress-docker` 标记则拒绝触碰。
- **构建机调用**：集成需要 `git`（`h5box-node:22` 没有），因此传 `--cpus <核> --cache <缓存> --apps <包.tgz> --integration-image h5box-toolchain:w10 --node-dir <Node 目录> --user <uid:gid>`。

## GitHub Actions：`.github/workflows/regress.yml`

门槛里的 `typecheck`、`unit`、`integration` 三道在 GitHub 自带的机器（`ubuntu-24.04`，4 核）上跑；浏览器道仍在工作站。

- **触发与档**：推到 `task/**`、`claude/**`、`coord/**`、`main`；分支跑对 `origin/main` 的 `affected`，`main`、手动 `workflow_dispatch` 选 `full`、提交说明带 `[regress full]`、对 `origin/main` 改了 CI 自己的文件（`regress-ci.ts` 的 `CI_FILES`：`regress.yml`、`regress-ci.ts`）跑整套。同一分支新推送取消旧运行。
- **拆计划**（`scripts/regress-ci.ts split`）：计划里的浏览器道剔出（Job Summary 列为“runs on the workstation”）；`typecheck` 与 `unit` 合一个作业，`integration` 切 4 片，按上次的用时贪心均分（`regress-plan.ts` 的 `shard()`，没有用时按文件名轮流）；计划里没有的不起作业。
- **每个作业**：`npm ci`；程序包照 `bench.yml`，`bench/ci/fetch-apps.mjs --verify-release-sums --rebuild-node never` 取 v0.10.0 并验两层 sha256；夹具（`node_modules/.cache/h5box-fixtures`）与 `node.jsexe`（及 Node 源码）的缓存各拆成取、存两步，`node.jsexe` 的键就是 `regress-node.ts` 的 `nodeKey()`（含完整的 Node 版本，`regress-ci.ts node-key` 打出），跑完只要有结果文件（夹具与重编都成了）就存，测试失败也存；`npm run regress -- --plan-file` 自己按键判断要不要重编。
- **汇总**（`merge` → `npm run regress -- summary` → `report`）：各片合成一份一道的结果文件，退出码即运行结论。片里有这道的结果文件就信片自己的判定；某片整个没有这道的结果文件（作业超时、机器没了）才把它计划的文件记为 `no result` 失败。**复跑按整道算上限**：每片各自复跑，合并时整道第一次真失败的（同一个 `failedFirst()`：各片不带 `rerun` 的失败、`passedOnRerun` 里第一次有失败的、`stoppedIn` 的文件合起来去重，加各片 `pageWide` 的页数；作业没留结果文件的 `no result` 不计）超过 `RERUN_AT_MOST` 就判败，复跑才过的转回失败并记 `note`，与一道里跑一致；`unfinished`、`stoppedIn`、`passedOnRerun` 跨片按文件去重（`run.mjs` 每片都有），`pageWide` 每页一条照拼；各片的页号都从 1 起，合并后 `pageWide` 与整页的失败（带 `page`）前面加上 `shard <片号>: `（只有一片时不加）。Job Summary 带 summary 原文、每个测试文件的结果表（文件出现在 `failures` 里即 FAIL，含被取消的）与没跑的；结果文件 artifact 留 14 天；用时存进 `actions/cache`（`regress-times-*`，被取消的运行不存），给下一次切片。
- **计划与结果放 `$RUNNER_TEMP`**：放在检出里会被 `regress.test.ts`“树里每个文件都有规则”当成没规则的新文件。
- **只在工作站跑**（`scripts/regress-ci.ts` 的 `WORKSTATION_ONLY`，文件 → 原因）：目前为空，整套 129 个集成文件、109 个单元文件都在 CI 上跑。跳过的与上面“发版前 `full` 汇总里的预期跳过”一致，另有 `arm64-persist.test.ts` 两条（同样等 `tests/programs/arm64/fetch.mjs`）与 `arm64-vulkan.test.ts` 一组（未跑 `tools/toolchain/vulkan/fetch-arm64-vulkan.mjs`）。新的测试要工具链镜像或工作站的东西时登记到这张表，不删、不跳。
- **数字**（12-12，整套）：有上次用时时墙钟 8–11 分钟（第一次按文件名切片 15 分钟）；每个作业的准备（装依赖、缓存、程序包）约 30 s；最长一片总是 `wheels.test.ts` 所在的一片（这个文件 6–7 分钟，是下限）。
