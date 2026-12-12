# readme-perf 报告

## 做了什么

- `bench/ci/readme-card.mjs`（单文件、零依赖）：`--run <id>` 经 `git show origin/gh-pages:data/runs/<id>-*.json` 取三份 run JSON（或 `--dir` 读本地目录、`--ref` 换引用），出 `docs/perf/bench-{en,zh}-{light,dark}.svg`，stdout 打中英 alt 文字；`--fields` 改打下面那张“图上的数 ↔ 字段 ↔ 原值”表。字段缺失时报 `missing …` 退出。
- 设计：960×540；页头（品牌色小方块 + 标题，右侧 bench.h5box.dev）、上排 4 张主数卡片、左下 8 个计算核横条（降序，100% 处品牌色虚线，>100% 的两条用品牌色，其余中性灰，数值在右侧对齐一列，不放图例）、右下侧栏（AI 沙箱 3 行 + 运行时 2 行）、底部一行页脚。浅色白底深字；深色 `#0d1117` 底（GitHub 深色）。系统字栈、无脚本、无外部字体、无 `foreignObject`；`xmllint --noout` 四张都过。
- README 中英：“Performance / 性能”挪到画廊之后、能力一览之前，顶部导航同步（Gallery · Performance · Capabilities）；一节只剩一句标题行 + `<picture>`（深浅两张、`width="840"`、alt 为脚本输出）+ 一行 `<sub>` 链接（bench.h5box.dev、`docs/bench-ci.md`）。旧的三张表、`<details>`、“Compute pays the WebAssembly cost…”与本机测的数全部删掉；“Architecture”里 830 KB / 245 KB 那条未动。
- `docs/bench-ci.md` 第 7 节末加“README 性能卡”小节（选数规则、出图、重出步骤）。`bench/README.md` 讲本地跨运行时套件，与 README 性能卡无关，未改。

## 验收

### 1. 截图（Playwright + Chromium，`deviceScaleFactor: 2`）

四张 SVG 各按 840 px 宽截一张：`readme-perf-shots/bench-{en,zh}-{light,dark}.png`。
README 近似 GitHub 渲染：`marked@15` 渲 README.md / README.zh.md，套 `github-markdown-css@5`（随 `prefers-color-scheme` 切深浅，`<picture>` 也随之换图），内容宽 1012 px，截“性能”一节到下一节标题：`readme-perf-shots/readme-{en,zh}-{light,dark}.png`。

### 2. 图上每个数 ↔ JSON 字段 ↔ 原值（`node bench/ci/readme-card.mjs --run 48805490398 --fields` 原样输出）

| Shown | Run JSON | Field | Raw |
| --- | --- | --- | --- |
| 94% | 48805490398-chromium.json | `summary.categories.kernels.geomeanPctOfNative` | 94.2 |
| 85% | 48805490398-firefox.json | `summary.categories.kernels.geomeanPctOfNative` | 84.7 |
| 91% | 48805490398-arm64.json | `wasmKernels.summary.geomeanPctOfNative` | 91.3 |
| 235 ms | 48805490398-chromium.json | `summary.categories.startup.bootPromptColdMs` | 235.35 |
| 161 ms | 48805490398-chromium.json | `summary.categories.startup.bootPromptWarmMs` | 161.04 |
| 112 ms | 48805490398-chromium.json | `summary.categories.startup.bootReadyColdMs` | 111.7 |
| 259 ms | 48805490398-chromium.json | `summary.categories.desktop.desktopReadyColdMs` | 259.41 |
| 163 ms | 48805490398-chromium.json | `summary.categories.desktop.desktopReadyWarmMs` | 162.97 |
| 0 | 48805490398-chromium.json | `highlights.footprint.desktopWarmKiB` | 0 |
| 1.4 ms | 48805490398-chromium.json | `highlights.primitives exec-warm .h5box.median` | 1.368 |
| 1.8 ms | 48805490398-chromium.json | `highlights.primitives exec-warm .p90.median` | 1.786 |
| 2.6 ms | 48805490398-chromium.json | `highlights.primitives snapshot-create .h5box.median` | 2.64 |
| 7.5 ms | 48805490398-chromium.json | `highlights.primitives snapshot-restore .h5box.median` | 7.505 |
| 100 | 48805490398-chromium.json | `highlights.primitives snapshot-restore .files` | 100 |
| 77 ms | 48805490398-chromium.json | `highlights.primitives box-clone .h5box.median` | 77.07 |
| 247 KB | 48805490398-chromium.json | `highlights.footprint.coreRuntime.brotliBytes` | 247133 |
| 97% | 48805490398-chromium.json | `benchmarks nodejs/tsc-build .paired.pctOfNative.median` | 96.71 |
| 121% | 48805490398-chromium.json | `benchmarks kernels/memops .paired.pctOfNative.median` | 120.88 |
| 101% | 48805490398-chromium.json | `benchmarks kernels/words .paired.pctOfNative.median` | 101.05 |
| 99% | 48805490398-chromium.json | `benchmarks kernels/mandel .paired.pctOfNative.median` | 98.82 |
| 93% | 48805490398-chromium.json | `benchmarks kernels/nbody .paired.pctOfNative.median` | 92.77 |
| 89% | 48805490398-chromium.json | `benchmarks kernels/fannkuch .paired.pctOfNative.median` | 89.36 |
| 89% | 48805490398-chromium.json | `benchmarks kernels/trees .paired.pctOfNative.median` | 89.18 |
| 88% | 48805490398-chromium.json | `benchmarks kernels/qsort .paired.pctOfNative.median` | 87.83 |
| 79% | 48805490398-chromium.json | `benchmarks kernels/sha256 .paired.pctOfNative.median` | 78.91 |
| 153 | 48805490398-chromium.json | `env.browserVersion` | 153 |

页脚里不是数值的几项（脚本里直接取，不在上表）：`Run 48805490398` ← 参数；`2026-12-11` ← chromium `run.timestampUtc`（`2026-12-11T14:46:20.943Z` 取前 10 位）；`Ubuntu 24.04` ← `env.os`（`Ubuntu 24.04.5 LTS` 取到次版本）；`4 vCPU` ← `env.cpuCores`（4）；`Chromium 153` ← `env.browserVersion`（`153.0.8010.12` 取主版本）。
与任务书表格逐项对得上：94% / 85% / 91%，235 / 161 / 112 ms，259 / 163 ms / 0 字节，1.4 / 1.8 ms，8 条横条 121 101 99 93 89 89 88 79，2.6 / 7.5 / 77 ms，247 KB，97%。

### 3. 确定性

```
$ node bench/ci/readme-card.mjs --run 48805490398 && sha256sum docs/perf/*.svg          # 第 1 次：git show 取数
$ node bench/ci/readme-card.mjs --run 48805490398 --dir <本地拷贝> && sha256sum docs/perf/*.svg   # 第 2 次：--dir 取数
```
dfd4c65fabe4cfa5b9d697fd9dd98ff779db8ad1a6151cd8e510391adea12c6e  docs/perf/bench-en-dark.svg
94659b5e94791359e16a2982c095883103ca9b07b5c1672c9f110afdc6bbd188  docs/perf/bench-en-light.svg
b9feed024f28977af16e4f2c1a52ba1965033c64b7b77f39901c73e236f6f7fa  docs/perf/bench-zh-dark.svg
40e5401aca5fc4fe1782ece0ac54590f330de279cef42a0b961a5f095d0302a7  docs/perf/bench-zh-light.svg
两次 diff 为空（IDENTICAL）；之后用 --fields 再跑一次，sha256 仍相同。
```

### 4. 回归计划与类型检查

```
$ npm run --silent regress -- --plan
plan: affected, 8 changed path(s) since origin/main
  README.md: runs nothing (rule docs: documentation)
  README.zh.md: runs nothing (rule docs: documentation)
  bench/ci/readme-card.mjs: runs nothing (rule by-hand: the benchmark suite (bench/) …)
  docs/bench-ci.md: runs nothing (rule docs: documentation)
  docs/perf/bench-*.svg ×4: runs nothing (rule docs: documentation)
  nothing to run
$ npm run typecheck   → 退出码 0
```

（计划在加入本报告与截图之前跑的；报告与截图都在 `docs/` 下，同属 docs 道。）

## 与任务书不同的做法及理由

- **毫秒取整**：任务书写“≥100 取整、<100 留一位”，但同一份任务书选定的数里克隆是 **77 ms**（原值 77.07，按 <100 留一位会是 77.1）。按统筹定的数为准，脚本的规则为 **≥10 取整、<10 留一位**：表里全部数（235、161、112、259、163、77、2.6、7.5、1.4、1.8）都由它得出。若要严格 <100 留一位，改 `ms()` 一行，图上只有 77 → 77.1 变。
- **等宽数字**：`tabular-nums` 用在主数与两列数值（横条右侧、侧栏右侧）上；标签、副行、页脚不用——Inter 等字体的 `tnum` 会把日期、连字符撑宽（`2026 - 12 - 11`、`re - downloaded`），第一版截图里很难看。
- **悬停层**：dataviz 技能默认要的悬停提示，在 README 的 `<img>` 里不可交互，没有做；数值都直接标在图上，alt 文字带全部数。
- **KB**：247 KB 按 1000 字节计（247133 B），与 README 架构一节 “245 KB brotli” 的口径一致。
- 第 4 张卡片标题用 “Per command (box.exec)” / “一条命令（box.exec）”，副行“warm, median / 热启动，中位数”“p90 1.8 ms”：原拟的 “One command (warm box.exec)” 在 216 px 宽的卡片里溢出。

## 没做成的 / 拿不准的

- 没在真 GitHub 上看渲染（不建 PR、不推 main）；近似渲染里 `<sub>` 行字号与 GitHub 可能略有差别。GitHub 对 `<img>` 里的 SVG 用系统字体，Mac/Windows 上字形会与这里截图（容器里的 Inter、文泉驿）不同，布局按偏宽的字形留了余量。
- 卡片标题、副行没有测量文字宽度，长度是按 13 px 字号手工控制的；以后改文案要重新截图看一眼。
