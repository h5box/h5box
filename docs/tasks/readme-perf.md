# README 性能卡：只摆公开测评里好看的数，做成一张好看的图

12-12 用户定：README 是门面，要好看。性能一节只放公开测评（<https://bench.h5box.dev/>）里**表现好的**数，
不好看的不摆在 README 上（看板上照旧全数公开，README 给一个链接即可）。展示也要好看。

现状：README 的“Performance”一节摆了两张“原生 vs h5box”的表（多数项慢 3–10 倍）和一张带 ARM64 翻译的跨运行时表，
还混着工作站本机测的数。全部换掉。

## 先读

- `AGENTS.md`（整份）、`docs/tasks/README.md`、`docs/bench-ci.md`（第 2、4 节）、`README.md` 与 `README.zh.md` 的“Performance / 性能”一节。
- 数据：`gh-pages` 分支的 `data/runs/48805490398-{chromium,firefox,arm64}.json`（12-11 那次，看板当前的最新一次）。

## 选哪些数（统筹已定，照这个摆）

全部取自 48805490398 这一次（GitHub `ubuntu-24.04` 4 vCPU，Chromium 153，同机原生 Linux 对照，附 Sigstore 证明）：

| 位置 | 数 | 出处（JSON 字段） |
| --- | --- | --- |
| 主数 1 | **94%** 原生速度（8 个 C 计算核几何平均）；副行：Firefox 85% · ARM 跑机 91% | chromium/firefox `summary.categories.kernels.geomeanPctOfNative`；arm64 `wasmKernels.summary` |
| 主数 2 | **235 ms** 冷启动到命令行提示符；副行：热 161 ms · 最小 `boot()` 112 ms | `summary.categories.startup` |
| 主数 3 | **259 ms** 完整桌面就绪（冷）；副行：热 163 ms · 再次打开 0 字节重下 | `summary.categories.desktop`、`highlights.footprint` |
| 主数 4 | **1.4 ms** 一条命令（热 `box.exec` 中位数）；副行：p90 1.8 ms | `highlights.primitives` 的 `exec-warm` |
| 图 | 8 个计算核各自的“相对原生”横条，画 100% 参考线（memops 121%、words 101%、mandel 99%、nbody 93%、fannkuch 89%、trees 89%、qsort 88%、sha256 79%） | chromium 各 `kernels/*` 的 `paired.pctOfNative.median` |
| 侧栏 | AI 沙箱：检查点 2.6 ms、回滚 7.5 ms（改了 100 个文件）、整盒克隆 77 ms；核心运行时 247 KB（brotli）；`tsc` 编译 97% 原生（实验性 Node.js） | `highlights.primitives`、`highlights.footprint.coreRuntime`、`nodejs/tsc-build` |
| 页脚 | 一行小字：跑机、浏览器版本、“同机原生 Linux 对照 · Sigstore 证明”、run 号与日期 | `env`、`run` |

不摆：`tools`、`kernel`、`python` 三类的数和几何平均，Node 的其余项，多核加速比，ARM64 翻译的一切；工作站本机测的数（含 3 µs、应用启动）也不摆。
数字一律由脚本从 JSON 取，不手抄；取整规则写在脚本里（百分比取整，毫秒 ≥100 取整、<100 留一位）。

## 要做

1. `bench/ci/readme-card.mjs`（单文件、零依赖）：读上面三份 run JSON（`--run <id>` 时用 `git show origin/gh-pages:…` 取，也可 `--dir` 给本地目录），
   出 `docs/perf/bench-{en,zh}-{light,dark}.svg` 四张；同时在 stdout 打出中英两段 alt 文字。同样输入两次跑出的文件逐字节一致。
2. 设计（目标：放进 README 一眼好看、截出来可以直接发社交媒体）：
   - 16:9，viewBox 960×540；上排 4 个主数卡片，下排左边计算核横条图、右边侧栏，底部页脚。
   - 品牌色 `#FF6A00` 只做强调（主数、100% 参考线或超过 100% 的条），其余中性灰；浅色底配深字、深色版配 GitHub 深色背景（`#0d1117` 附近）。
   - 字体用系统字栈（英文 `-apple-system, "Segoe UI", Helvetica, Arial`；中文加 `"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC"`），
     数字等宽（`font-variant-numeric: tabular-nums`）；不引外部字体、不用脚本、不用 `foreignObject`（GitHub 会拦）。
   - 图表的配色、标注与留白照 dataviz 技能的做法（会话里有这个技能就先读）；横条直接标数值，不另放图例。
3. README 中英两份：
   - “Performance / 性能”一节挪到“Gallery / 截图画廊”之后、“Capabilities / 能力一览”之前；顶部导航链接顺序同步。
   - 一节只剩：一句话标题行 + `<picture>`（深浅两张，同 logo 的写法，`width="840"`，alt 用脚本打出的文字）+ 一行小字链接：
     完整数据与复现 → bench.h5box.dev、`docs/bench-ci.md`。删掉三张旧表、`<details>`、“计算付的是 WebAssembly 的代价……”那句和本机测的数。
   - 别处提到性能的句子不动（“Architecture”里 830 KB / 245 KB 那条保留）。
4. `docs/bench-ci.md` 加一小节“README 性能卡”：选数规则（只摆好看的，全量在看板）、怎么重出（发版跑完基准后，统筹用新 run 号跑一次脚本）。
   `bench/README.md` 若有需要同步一句。

## 验收

- 四张 SVG 用 Playwright 在 Chromium 里按 README 的宽度（840 px，`deviceScaleFactor: 2`）各截一张，放进报告；再截一张 GitHub 渲染 README 的近似效果
  （本地 `npx marked` 或同等方式把 README.md 渲成 HTML，套 GitHub 的 markdown 样式，浅色与深色各一张）。
- 报告列一张表：图上每个数 ↔ JSON 字段 ↔ 原值，逐个对得上。
- 脚本连跑两次，`sha256sum docs/perf/*.svg` 两次一致。
- `npm run regress -- --plan` 只应选到 docs 道（或按计划跑它选中的道）；`npm run typecheck` 过。

## 不做

- 不改看板（`bench/site/`）、不改 `bench.yml` 与 `.github/`，不改 `gh-pages`，不重跑基准。
- 不动 README 其余各节（画廊、能力表、快速开始等）；不加新的截图。
- 不加新测试文件（脚本的确定性用验收里的两次 sha256 证明）。
