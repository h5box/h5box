# 任务书：量 Go 编出的 Wasm 在盒里的表现（Go 路线图第一步，只量不改）

> 2026-12-06 写。用户当天定：Go 进路线图，目标含真多线程，分步做（[status.md](../status.md)“路线图”的 Go 一行）；这是第一步，
> 交用户电脑上的 agent。共用的规矩见 [README.md](README.md)。这份任务**只量、不改产品**：README“兼容道”里“可以小修”的那条
> 不适用，例外只有“不做”里写的两条。做完主会话把结论并进 status.md 与 architecture.md“原生依赖的替身”，删掉任务书与报告。

## 背景

- 盒里没有 Go 的编译目标。Go 写的两个 npm 工具现在经替身（architecture.md“原生依赖的替身”）：esbuild 换成 `esbuild-wasm`
  （官方的 js/wasm 构建），TypeScript 7 换成 JavaScript 写的 TypeScript 6.0（替身包 `@typescript/typescript-linux-wasm32`）。
- TypeScript 7.1（候选版 `7.1.1-rc`，2026-12-04）起另发实验性的官方 `wasip1` 构建 `@typescript/typescript-wasip1-wasm`
  （`lib/tsc.wasm` 53.6 MB，gzip 后 13.4 MB），可以当 WASI 命令跑 `tsc`。盒里的 `node:wasi` 能跑 wasip1 的程序
  （architecture.md“WASI 与 napi-rs 的 Wasm 绑定”）。
- Go 上游：`GOOS=wasip1 GOARCH=wasm` 是正式目标，单线程；32 位的 `wasip1/wasm32` 12 月初合进主干（golang/go#63131，
  预计随 1.28 发布）；Wasm 上的线程不在上游的计划里（golang/go#28631）。
- 路线图的后两步（自己的 `linux/wasm32` 目标、真多线程）怎么做，要看这一步的数。

## 要回答的四个问题

1. 官方 TS 7.1 的 Wasm 版在盒里当 `tsc` 用：比现在的 TS 6 替身快还是慢、占多少内存、首次要取多少字节；查出的错与原生 7.1 是否一样。
2. 现在的 TS 6 替身碰上 TS 7.1 的项目（新选项、新 API）会怎样。
3. 官方 wasip1 目标编出的 Go 程序在盒里：比原生 Go 单线程慢几倍；哪些功能用不了。
4. 多线程值多少：同样的负载，原生 Go 多线程比单线程快几倍。

## 先读

`AGENTS.md`、`src/nodejs/AGENTS.md`（替身）、architecture.md 的“原生依赖的替身”与“WASI 与 napi-rs 的 Wasm 绑定”、
[compat/npm-tools.md](../compat/npm-tools.md)（#19–#22 的做法与数字）、`tests/integration/nodejs-tools.test.ts`
（Project References 那一组）、`tests/integration/nodejs-wasi.test.ts`、`bin/h5box.mjs --help`（`--copy`、`--mount`）。

## 环境

- 工作站目录 `w67-go-measure`，分支 `task/go-wasm-measure`。克隆、`npm ci`、程序包、`npm run build:node`、`npm run build`
  照 README“兼容道”的环境 1–3 步。
- **Go 工具链**：官方当前稳定版的 linux-amd64 包（go.dev/dl，核对下载页给的 sha256），解到 `w67-go-measure/go/`；
  `GOPATH`、`GOCACHE`、`GOMODCACHE` 都指到任务目录里。这是“不装包”的例外：只解压到自己的目录，交付前删。
- **npm 包**（盒外，装进任务目录下各自的前缀目录，版本钉死）：`typescript@7.1.1-rc`、`@typescript/typescript-wasip1-wasm@7.1.1-rc`、
  `typescript@6.0.3`、当前稳定版的 `esbuild` 与同版本的 `esbuild-wasm`。开工时 7.1 的正式版已发布就用正式版，报告里写明版本。
- 原生对照用 README 里的 Node v22（盒里是 v26）。

## 量法（各节共用）

- 每个数字：同一条命令连跑 5 次取中位数，第一次（冷：含取包、编译 Wasm）另记。墙钟时间；盒里的步骤量“盒子起好之后那条命令”
  的用时，起盒子的时间另记一次。在机器空闲时量（`with-lock.mjs --list` 是空的），WSL 里直接跑的命令套 `taskset -c 0-15`。
- 内存：盒外的进程记 `/usr/bin/time -v` 的最大常驻内存；跑 Wasm 的另记线性内存最后的字节数（导出的 `memory`，Wasm 内存只增不减，
  就是峰值）；盒里的步骤记整个宿主进程（`node bin/h5box.mjs …`）的最大常驻内存，同一负载下两种做法各一个数。
- 每个倍数都要能从 `out/` 里的原始数字算出来。没量成的写“没量”和原因，不写估计。

## A. TypeScript 7.1 的官方 Wasm 版

**A0 体积**：三个包（`typescript@7.1.1-rc`、Wasm 包、`typescript@6.0.3`）tarball 与装好后的字节数；`lib/tsc.wasm` 原始、
gzip -9、brotli 最高档的字节数。

**A1 启动脚本** `prototypes/go-wasm/run-wasi.mjs`：用 `node:wasi`（`version: 'preview1'`）把一个 wasip1 的 `.wasm` 当命令跑。
参数原样传，环境变量 `PWD` 设成当前目录，预开的目录由参数给（盒里给 `/`；盒外只给项目目录与包目录），`returnOnExit: true`，
退出码照传；带 `--stats` 时在标准错误上打印编译模块的毫秒数、运行的毫秒数、线性内存最后的字节数。盒内外用同一个脚本，B 节也用它。

**A2 负载**

| 名 | 项目 | 命令 |
| --- | --- | --- |
| T1 小 | create-vite 的 react-ts 模板（照 `tests/integration/nodejs-frontend.test.ts` 的做法建） | `tsc -b` |
| T2 中 | `nodejs-tools.test.ts` 里 Project References 那一组的项目（夹具 `tests/fixtures/tools`） | `tsc -b`：冷构建、无改动的第二次、改上游一个文件后的增量 |
| T3 大 | 本仓库自己的源码（`tsconfig.json`，约 576 个 `.ts`、21 万行） | `tsc --noEmit -p .` |

T3 在盒里用 `--copy` 把检出放进盒子（不带 `.git`、`node_modules/.cache`、`dist`、`demo`）。

**A3 配置**（每个负载一行，每种配置一列：冷、中位数、内存）

| 记号 | 在哪 | 跑什么 |
| --- | --- | --- |
| a | 盒外 | 原生的 `tsc`（Go 编的 7.1.1-rc），线程数不限 |
| b | 盒外 | 同 a，`GOMAXPROCS` 设成 1、2、4、8（第 4 问） |
| c | 盒外 Node v22 | A1 的脚本跑 `tsc.wasm` |
| d | 盒外 Node v22 | TypeScript 6.0.3 的 `tsc`（JavaScript） |
| e | 盒里（Node 宿主） | 现在的替身（TS 6） |
| f | 盒里（Node 宿主） | A1 的脚本跑 `tsc.wasm` |
| g | Chromium 页面里 | e 与 f，只量 T1、T2（见“Chromium”） |

e 用 `typescript@7.1.1-rc` 起不来时改用 `typescript@7.0.2` 量，并在 A5 里记下为什么起不来。

**A4 对不对**：T1–T3 各另存一份、放进一处类型错误。比较 a、c、e、f 的退出码、诊断条数、每条的文件:行:列与 TS 码；
`tsc -b` 的产物清单（文件名与字节数）a 对 f 是否相同。

**A5 功能点**（只试 f，各一行：行 / 不行 / 现象与原样报错）：`--version`；`-p`；`-b` 的增量；`--watch`（改文件后会不会重新检查，
wasip1 没有文件通知，不行就记它怎么表现）；`--pretty` 在终端里与管道里；`--listFiles`；`node_modules/@types` 与 `paths`；
经符号链接的包（pnpm 的布局，夹具 `tests/fixtures/pm`）；^C 能不能停下一次长的检查；同时跑两个。
**现在的替身碰上 7.1**（第 2 问，盒里与原生 Node 各跑一遍，只记录）：新建项目 `npm install -D typescript@7.1.1-rc`，依次试
`npx tsc --version`、`"target": "es2026"`、`--disableDynamicImportExtensionRewriting`、`typescript/sync` 与 `typescript/async`
的最小用例（照包里的 README 或类型声明）、装上 Wasm 包之后的 `typescript/wasm`。每项记：装不装得上、替身有没有接上、结果、原样报错。

**A6 给主会话的结论**：一张总表；“替身换成官方 Wasm 版”的利弊各一句（快慢、内存、首次下载、缺什么功能、7.1 的新东西接不接得上）。
替身表不改，换不换由主会话与用户定。

## B. 官方 wasip1 目标的 Go 程序

**B1 程序**（自己写，放 `prototypes/go-wasm/bench/`，只用标准库，一个程序一个 `main` 包，规模由参数定、调到原生单线程 1–5 秒）：

| 名 | 做什么 |
| --- | --- |
| `hello` | 打印一行退出（量启动） |
| `sha` | `crypto/sha256` 过 512 MB |
| `sort` | 排 2000 万个随机 `int`（定种子） |
| `flate` | `compress/gzip` 压、解 128 MB 的伪随机文本 |
| `json` | `encoding/json` 编、解一个约 50 MB 的结构 |
| `alloc` | 反复建、拆 500 万个结点的树（垃圾回收） |
| `chan` | 两个 goroutine 经无缓冲 channel 来回 500 万次；另一段 1 万个 goroutine 扇出再汇总（协程切换） |
| `par` | 把 `sha` 的活分给 `GOMAXPROCS` 个 goroutine（第 4 问；Wasm 上它等于单线程） |
| `walk` | 遍历一棵约 2 万个文件的目录树（现成的 `node_modules`），读完每个文件、求字节和（系统调用的路径） |
| `caps` | 依次试并打印结果，一项失败不退出：`net.Dial("tcp", …)`、`net.Listen`、`net.LookupHost`、`os/exec` 起 `/bin/true`、`os.Getpid`、`os.Hostname`、`os.Pipe`、`os.Symlink` 与 `Readlink`、`os.Chmod`、`time.Sleep(10ms)` 实际多久、`signal.Notify(SIGINT)` 后等 5 秒（另一边 `kill -INT`）、环境变量与参数、`os.Exit(7)` 的退出码 |

**B2 编法**：`GOOS=wasip1 GOARCH=wasm go build`（默认选项；`-ldflags="-s -w"` 的大小另记）与原生 `go build`。
每个二进制记原始与 gzip -9 的字节数。

**B3 配置**：原生（线程不限）、原生 `GOMAXPROCS=1`、盒外 Node v22 的 `node:wasi`、盒里的 `node:wasi`（Node 宿主）；
`sha`、`chan`、`walk` 另量 Chromium。表：用时、相对“原生 `GOMAXPROCS=1`”的倍数、线性内存最后的字节数。
`par` 另列原生 1、2、4、8、16 线程的用时。

**B4 二进制的形状**（给后两步用，只记录）：对 `hello.wasm` 与 `tsc.wasm`，用仓库自己的解析（`src/wasm/`）或
`WebAssembly.Module.imports()`、`exports()` 列出：导入（模块名、个数、名字）、导出、内存的声明（初始页数、有没有上限、
是不是共享的、导入的还是自带的）、全局的个数、数据段的个数与有没有被动段、函数个数、最大的 5 个函数各多少字节、
`target_features` 与 `producers` 段。再各试一次 `node tools/prepare-wasm.mjs <入> <出>`（默认选项）：过不过、用多久、
字节数前后、出来的还能不能跑、慢了多少；拒收就记原样报错，不改工具。

**B5 esbuild**（第 4 问的另一半）：同一个输入（`esbuild src/index.ts --bundle --format=esm --outfile=/dev/null`，
跑不通就换成 `npm run build` 里等价的一步并写明）。盒外：原生 esbuild 在 `GOMAXPROCS` 为 1、2、4、8、16 时的用时，
`esbuild-wasm`（Node v22）的用时；盒里：现在的 esbuild 替身同一条命令的用时。

## Chromium

页面里的量法：在分支上加一个只为这次用的脚本（照 `tests/e2e/nodejs-bench.mjs` 或 `tests/e2e/steps/60-vite.mjs` 的写法
起盒子、装包、跑命令、把用时打印进输出），在回归用的镜像里跑（经 `w11-regress/regress.sh` 只跑它，README“兼容道”环境第 4 步）。
交付时脚本挪到 `prototypes/go-wasm/` 留底，不留在 `tests/e2e/`。跑不通，或要改 `regress.sh`、`scripts/` 才行：不做，写进报告。

## 不做

- 不改 `src/`、`tests/`、`tools/`、`scripts/`、替身表、程序包、镜像、`regress.sh`；不加自动测试。例外两条：
  1. 上面“Chromium”里那个临时脚本（交付时挪走）。
  2. 盒里的 `node:wasi` 有缺口、挡住了 f 或 B3（某个 WASI 调用没实现或行为不对）：先记下哪个调用、参数、盒里与原生 Node
     各自的结果。只动 `src/nodejs/` 里 wasi 绑定的一处小改就能过的，可以改：一个缺口一个提交、带回归测试
     （`nodejs-wasi.test.ts` 的写法）、记 dist 字节的增减，照 README“兼容道”的“只做小而准的修”。别的都不改，写进报告，
     那一项标“被挡住”，接着量其余的。
- 不移植 Go，不改 Go 的源码，不试多线程的实现，不给 Go 程序接 `wali.*`。
- 第三方的东西不进仓库：`tsc.wasm`、Go 工具链、编出的 `.wasm`、npm 包只留在工作站目录；`prototypes/go-wasm/` 里只有源码、
  脚本与 README。

## 交付与验收

- 分支 `task/go-wasm-measure`：`docs/go-wasm.md`（四个问题各一句话的答案放最上面，然后是表与做法）、`prototypes/go-wasm/`
  （脚本、Go 源码、README：重跑各部分的命令）、`docs/tasks/go-wasm-measure.report.md`（照 README）。A 做完推一次，B 做完推一次。
- 工作站 `w67-go-measure/out/`：原始日志（`out/logs/`）、每张表对应的 `.tsv`、`SHA256SUMS`。交付前删掉 Go 工具链、npm 缓存、
  构建树里能重建的东西，目录只剩 `out/`，报告里写大小。
- 验收：四个问题都有数；每个倍数能从 `out/` 里的原始数字算出；每个“用不了”有原样报错；A4 的诊断逐条对过。
