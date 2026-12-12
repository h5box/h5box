# ci-actions 报告：门槛的类型检查、单测、集成搬上 GitHub Actions（第一段）

分支 `task/ci-actions`，从 `origin/coord/v011`（6cb0872）开。推送没有被 workflow 权限拒，`.github/workflows/regress.yml` 直接在分支上跑。

## 做了什么

- `.github/workflows/regress.yml`（新建；`.github/` 下别的没动）：
  - 触发：推到 `task/**`、`claude/**`、`coord/**`、`main`；`workflow_dispatch` 可选 `full`。
    另加了一条：提交说明带 `[regress full]` 跑整套（分支上要整套时不必手动触发；本任务的验收就靠它跑）。
  - `plan` 作业：`npm run --silent regress -- [full] --plan --json`（分支对 `origin/main` 的 affected，`main` 与手动 `full` 整套），
    再 `scripts/regress-ci.ts split` 拆成：`base`（typecheck + unit 一个作业）与 `integration-1..4`（按上次用时均分；没有用时按文件名轮流）。
    计划里没有的道不起作业；计划为空时只有 `plan` 与 `summary`。
  - `run` 作业（matrix，`fail-fast: false`）：`npm ci`；夹具缓存；照 bench 用 `bench/ci/fetch-apps.mjs --verify-release-sums --rebuild-node never`
    取 v0.10.0 的 `h5box-apps-0.10.0.tar.gz`、验两层 sha256（档案缓存同 bench 的键）；`node.jsexe`、`node-amaro.js`、`npm.tar.gz`、
    `node_modules/.cache/h5box-nodejs` 与 regress 的戳按 `NODE_INPUTS` 的哈希缓存；然后 `npm run regress -- --plan-file … --times …`，
    重编不重编由 regress 自己的键决定（和工作站一致，产物首行即当前树的 `//h5box:jsexe 2`）。
  - `summary` 作业：各片结果合成一道一份（`regress-ci.ts merge`），`npm run regress -- summary` 的退出码就是运行的结论；
    Job Summary 放 summary 原文 + `regress-ci.ts report`（每个测试文件的结果表、没跑的：只在工作站跑的、计划了没结果的、浏览器道）。
    合并后的结果与各片结果作为 artifact 留 14 天；用时存进 `actions/cache`（`regress-times-<run_id>`，下次 `plan` 用 restore-keys 取最近的）。
  - 安全：`permissions: contents: read`；不用 secrets；没有 `pull_request_target`；`concurrency` 按分支取消旧运行；
    每个作业 `timeout-minutes`（plan 10、run 45、summary 10）；checkout 都 `persist-credentials: false`；action 照 bench 钉提交哈希。
- `scripts/regress-ci.ts`（新建，约 170 行）：`split`、`merge`、`report` 三个子命令与 `WORKSTATION_ONLY` 清单。
  切片用 `regress-plan.ts` 已有的 `shard()`，合并时用 `regress.ts` 已导出的 `mergeTimes()`。
- `tests/unit/regress-ci.test.ts`（新建，8 条；返工后 15 条）：拆分（整套、有用时、没有集成、清单剔光）、合并、丢了结果的片、报告。
- 后补（第 4 次之后自查出来的）：一片的作业没写出结果就结束（超时、机器没了）时，别的片的结果仍凑成一份 `integration.json`，
  而 `summary` 只按道查缺，会判通过。`merge` 现在对照计划，计划里没有结果的文件记为失败（“no result”），整个运行判败。
- `docs/testing.md`：末尾加“GitHub Actions”一节（触发与档、拆计划、缓存、汇总、只在工作站跑的清单、数字）。

**与任务书不同的做法**：切片没有改 `scripts/regress.ts`。CI 把集成拆成 4 份计划文件，每片照现有的 `--plan-file` 跑，
`regress.ts`、`regress-plan.ts` 一行没动，也就不和 `regress-rerun` 冲突；分片的结果在 CI 里合成一份再交给现有的 `summary`。

## 验收

### 推送触发、完整跑的次数

| # | 提交 | 档 | 结论 | 墙钟（建运行到最后一个作业结束） | plan | base | 集成 1 / 2 / 3 / 4 | summary |
| --- | --- | --- | --- | --: | --: | --: | --: | --: |
| 1 | 2a9d461 | full | failure（CI 自己的错，见下） | 903 s | 51 s | 202 s | 264 / 228 / 826 / 325 s | 18 s |
| 2 | b297791 | full | success | 655 s | 52 s | 155 s | 267 / 265 / 564 / 203 s | 31 s |
| 3 | 1f5f4bc | full | success | 536 s | 41 s | 110 s | 466 / 276 / 218 / 237 s | 23 s |
| 4 | 651375b | full | failure（1 条偶发，见下） | 491 s | 42 s | 115 s | 421 / 256 / 264 / 265 s | 19 s |

另有 affected 档（分支上平常的推送）：

| # | 提交 | 计划 | 结论 | 墙钟 | 作业 |
| --- | --- | --- | --- | --: | --- |
| 5 | b999fdd | typecheck + 3 个单元文件（改了 `scripts/regress-ci.ts` 与它的测试） | success | 138 s | plan 55 s、base 46 s、summary 28 s；不起集成作业 |
| 6 | 908849a | 同第 5 次（affected 对的是与 `origin/main` 的合并基点，不是上一次推送：只改文档的推送也带着分支上的全部改动） | success | 141 s | plan、base、summary |

计划为空的路径（只有 plan 与 summary）在 CI 上没碰到，本地验过，见“本地”。

（作业耗时含准备；“跑”这一步本身：第 2 次 base 105 s、集成 236 / 232 / 533 / 171 s；第 3 次 82 s、431 / 239 / 185 / 186 s；第 4 次 86 s、370 / 221 / 230 / 214 s。）

| # | typecheck | unit 通过 / 失败 / 跳过 | integration 通过 / 失败 / 跳过 / 整组跳过 | 文件数（unit / integration） |
| --- | --- | --- | --- | --- |
| 1 | ok | 2077 / 1 / 1 | 1881 / 0 / 5 / 11 | 109 / 129 |
| 2 | ok | 2078 / 0 / 1 | 1881 / 0 / 5 / 11 | 109 / 129 |
| 3 | ok | 2078 / 0 / 1 | 1881 / 0 / 5 / 11 | 109 / 129 |
| 4 | ok | 2078 / 0 / 1 | 1880 / 1 / 5 / 11 | 109 / 129 |

- 第 1 次唯一的失败：`tests/unit/regress.test.ts` “every file of the tree is covered by an import, a name, a rule or documentation”，
  报的是 `ci/plans/*.json`、`out/typecheck.json`：我把计划与结果放在了检出里，被当成没规则的新文件。不是偶发，是 CI 的错；
  b297791 改放 `$RUNNER_TEMP` 后第 2、3 次全绿。
- 第 4 次 1 条：`nodejs-addons.test.ts` “compiles with @swc/core on @swc/wasm as @swc/wasm does”。盒里的 npm 首次装替身
  `@swc/wasm@1.16.22`（从测试在盒里起的 registry）时退出 251：`npm: Z_BUF_ERROR: zlib: unexpected end of file`，
  于是 `standins.cjs` 报 `H5BOX_STANDIN_UNAVAILABLE`。前 3 次同一文件都过（这一片 47 s，9 过 1 败）。
  归类：**新的偶发**，不在 testing.md 的已知偶发清单里，像是盒里 zlib 解包（或 registry 送出的流）偶尔截短；照规矩没复跑。
  查它要改 `src/`（本任务不做），交统筹定是否另派；只有 CI 上见过一次，工作站上没有记录。
- 第 1 次没有上次的用时，按文件名轮流切，`wheels.test.ts` 与 `nodejs-frontend.test.ts` 落在同一片（826 s）；之后按用时切，
  最长一片就是 `wheels.test.ts` 所在的那片（它自己 6–7 分钟）。

### 墙钟目标（15 分钟以内）

达到：有用时之后 491–655 s（8–11 分钟）；没有用时的第一次 903 s（15 分钟）。下限是 `wheels.test.ts`（第 1 次单文件 435 s）加准备约 30 s 与 plan 约 45 s。
每个作业的准备（checkout、`npm ci`、四个缓存、取程序包）缓存命中时约 30 s；没命中时第一次取夹具、编 `node.jsexe` 约 1 分钟。

### CI 上跑不了的测试

没有：整套 109 个单元文件、129 个集成文件都在 CI 上跑完、全过。`WORKSTATION_ONLY` 留空（机制、Job Summary 的列出与单测都在），
`docs/testing.md` 写明了往里登记的规矩。跳过的都是现有的、带原因的 skip，与 testing.md“发版前 full 的预期跳过”一致：

- unit 1：`display.test.ts` 网页窗口注入输入（显式 `skip`）。
- integration：`bigfile.test.ts`（`H5BOX_BIGFILE_GIB`）、`fetchnet.test.ts` pip（`pip-http` 夹具）、`session-bus.test.ts` portal-demo 两条；
  `arm64.test.ts` 9 组、`arm64-persist.test.ts` 2 条（没跑 `tests/programs/arm64/fetch.mjs`）、`arm64-vulkan.test.ts` 1 组
  （没跑 `tools/toolchain/vulkan/fetch-arm64-vulkan.mjs`）。后两类工作站默认也不取；要在 CI 上覆盖，可以给它们加一个缓存与取的步骤（没做，见“建议”）。

### 本地

- `node --test --import ./src/lite/just-bash-register.ts tests/unit/regress-ci.test.ts`：`# pass 8`、`# fail 0`。
- 空计划（只改文档的分支）：`split` 出 `base=false`、`shards=[]`，`merge` 后 `npm run regress -- summary` 打 `result: nothing ran`、退出码 0，
  `report` 打 “Every planned lane and test file ran.”；CI 上这时只有 plan 与 summary 两个作业。
- `npm run regress -- --no-build`（typecheck + 选中的 3 个单元文件）：`result: passed`（typecheck ok，unit 62 passed）。
- `npm run regress -- --plan` 照常：分支上 `typecheck: all`、`unit: 3 file(s)`（`regress-ci.test.ts`、`regress.test.ts`、`wall-clock.test.ts`），
  `.github/workflows/regress.yml` 按现有规则 `ci` 不跑东西。

## 每个测试文件在 CI 上的结果

见文末附表（四次运行；“通过、跳过、用时”取第 4 次）。没跑的文件：无。

## 拿不准的

- `main` 上推送跑整套（任务书写的），9–11 分钟；`coord/**` 按分支对待（affected）。要它们也跑整套，改 `FULL` 那一行。
- 规则 `ci`（`regress-plan.ts`）的说明还写着“AArch64 内存序检查……不是门槛”，现在多了这个门槛；它的选择（改 workflow 不跑测试）仍对，
  说明文字没改（不动 `regress-plan.ts`，留给统筹或 `regress-rerun`）。
- `workflow_dispatch` 只能在默认分支有这个文件后从界面触发，分支上没法验；它走的是和 `main` 同一条 `full` 分支逻辑。
- GitHub 提示 `actions/cache`、`upload-artifact` 等钉的版本跑在 Node 20 上已废弃、被强制用 Node 24（bench.yml 同样）；目前不影响，升级 action 时一起换。

## 建议：第二段（浏览器道）

- **镜像**：用 Playwright 官方镜像 `mcr.microsoft.com/playwright:v1.63.0-noble` 作 job 的 `container`（版本与 `tests/e2e/Dockerfile` 一致，
  三种浏览器与 Xvfb 都在里面，不用每次构建；`tests/e2e/Dockerfile` 依赖工作站的 `h5box-node:22` 标签，CI 上得先构建，多 2–3 分钟）。
  容器参数照 regress:docker：`--shm-size <页数+1>g`、`--tmpfs /tmp`（Firefox 刷盘）；镜像里的 Node 版本要与工作站对齐（不对就在容器里装 22）。
  `npm run regress` 已自动补 `PLAYWRIGHT_SHELL` 一类环境，照旧用 `--plan-file` + `--lane` + `--shards`。
- **切片**：每片一个作业（4 核一台），每片里 `--shards 1`。按 testing.md 的实测推算：
  - Chromium：4 核云端容器单页 560–604 s、2 片 349 s；切 4 个作业，每片约 150–200 s，加构建（`scripts/build.mjs` 与镜像约 1–2 分钟）与准备，约 5–6 分钟。
  - Firefox：比 Chromium 慢约 1.5 倍（工作站 2 片 364 s 对 Chromium 241 s）；切 4–6 个作业，约 6–8 分钟。
  - `e2e-noapps:chromium`（只在 full 与改了步骤文件时）：1 个作业，约 5 分钟。
  - WebKit（只在 full、只记录）：必须一文件一页（`--shards 999 --pages 2`）；切 3–4 个作业，每个约 10 分钟，不进门槛结论。
  - 门槛整体（含本段）预计仍在 15 分钟内：浏览器作业与集成同时开，最长的是 wheels 那片或 Firefox 的一片。
- 跟着做：把 `--times` 的浏览器用时也存进缓存（`shard()` 已支持），第一次按文件名切、之后按用时；`report` 的表对浏览器道照样可用（按步骤文件）。
- 可选：缓存并取 `tests/programs/arm64/fetch.mjs` 与 `fetch-arm64-vulkan.mjs` 的产物，补上现在跳过的 AArch64 组（工作站 full 默认也跳）。

## 返工（12-12 审查，一轮）

先合入 `origin/main`（bfa6f54，带进 `regress-rerun` 的复跑：`rerun`/`mergeRerun`、结果文件的 `passedOnRerun`、`unfinished`），没有冲突。
每条都补了单测；新测试放在 `tests/unit/regress-ci.test.ts` 末尾，经 `import * as ci` 调用，改前的脚本缺哪个函数只败那一条。

**改前、改后的单测**（同一份新测试文件，`node --test --import ./src/lite/just-bash-register.ts tests/unit/regress-ci.test.ts`）：

| 测试 | 改前（换回 22cebf5 的 `regress-ci.ts`） | 改后 |
| --- | --- | --- |
| 原有 7 条 | ok | ok |
| 1 整道超过 RERUN_AT_MOST | not ok（断言：`m.ok` 为 true） | ok |
| 2 片里有结果、文件没有自己的计数 | not ok（`ci.gather` 不存在） | ok |
| 2 被杀的文件只算一次 | not ok（同上） | ok |
| 2 整片没有结果文件 | not ok（同上） | ok |
| 3 passedOnRerun、unfinished 合各片 | not ok（断言：只有第一片的） | ok |
| 4 有失败的文件标 FAIL | not ok（断言：表里是 ok） | ok |
| 5 改了 CI 自己的文件跑整套 | not ok（`ci.tierOf` 不存在） | ok |
| 6 node.jsexe 的缓存键 = nodeKey | not ok（`ci.nodeCacheKey` 不存在） | ok |
| 合计 | `# pass 7`、`# fail 8` | `# pass 15`、`# fail 0` |

第 1、2 条照审查的复现另在命令行走了一遍（造各片的计划与结果，`merge` 后 `npm run regress -- summary`，改前用旧的 `merge` 用法）：

| 情形 | 改前 | 改后 |
| --- | --- | --- |
| A：12 个文件第一次败、复跑过，4 片各 3 个 | `result: passed, 3 passed only when run again`，退出 0（且只剩第一片的 3 个） | 12 个转回失败，`note: … 12 files failed the first time across the shards, more than 5 …`，`result: FAILED`，退出 1 |
| B：片 1 判过、其中一个文件没有逐文件汇总；片 2 一个文件被杀 | 3 条失败：`n: no result`、`k: k`、`k: no result`，FAILED | 1 条失败：`k: k`，FAILED |

逐条改法：

1. **复跑上限按整道**：`mergeShards` 把各片 `passedOnRerun` 的文件与不带 `rerun` 的失败（不算 `no result`）合成“第一次就失败的文件”，
   超过 `RERUN_AT_MOST`（从 `regress.ts` 导入）时 `ok=false`、复跑才过的连同第一次的失败转回 `failures`、清掉 `passedOnRerun`、记一条 note。
2. **按片查缺**：`merge` 改为 `--plans <dir> --results <dir>`，按 `plans/<part>.json` 找 `results/result-<part>/`；片里有这道的结果文件就照搬
   （`gather()`），整片没有才由 `noResult()` 把它计划的文件记为 `no result`（失败说明里写是哪个作业）。Job Summary 的“no result”只列这一种。
3. `passedOnRerun`、`unfinished` 按各片 flatMap；不再 `...rs[0]`。
4. `report` 的文件表：文件出现在 `failures` 里即 FAIL（复跑才过的标 `ok when run again`）。
5. `regress-ci.ts tier`（`tierOf()`）：对 `origin/main` 合并基点的改动含 `CI_FILES`（`regress.yml`、`regress-ci.ts`）就跑整套；plan 步骤用它定档。
6. `regress-ci.ts node-key` 打出 `nodeKey(树, demo/apps, process.version)`，缓存键 `regress-node-<os>-<它>`；夹具与 node.jsexe 都拆成
   `actions/cache/restore` 与 `actions/cache/save`，“跑”之后只要有结果文件（即夹具与重编都成了）就存（`if: always()` 加这个条件，避免存半份夹具），测试失败也存。

低的几条：plan 只算一次（`--plan --json` 后 `--plan-file … --plan` 打印）；summary 与它的上传、存用时改 `!cancelled()`；
夹具键加 `tests/fixtures/**/manifest.json`；run 限 20 分钟；`matrix.part` 走 `env: PART`；测试名改为“…that are in the tree”且真的查了文件在不在；
用法写成 `merge --plans … --results …`；testing.md 的 GitHub Actions 一节写明复跑按整道算上限、按片查缺、缓存的取与存。

**实跑**（954164b，改了 `regress-ci.ts`，plan 自动定为 full）：success，墙钟 506 s；plan 35 s、base 183 s、集成 446 / 275 / 265 / 259 s、summary 18 s；
typecheck ok，unit 2108 过 0 败 1 跳（110 个文件），integration 1881 过 0 败 5 跳 11 整组跳（129 个文件）。
日志核对：plan 打 `plan: full`；夹具键新了（加了 manifest.json）没命中，取完由“存夹具的缓存”存下；node.jsexe 新键没命中、从旧前缀取回，
regress 认戳 `node.jsexe 6f1d3f85b883b443 is built from this tree` 不重编，再存为新键；五个作业的两个存步骤都成功。
本地：`npm run regress -- --no-build`（typecheck + 3 个单元文件）`result: passed`，unit 70 passed。

## 附表：每个测试文件的结果

| 文件 | 第 1 次 | 第 2 次 | 第 3 次 | 第 4 次 | 通过 | 跳过 | 用时 (s，末次) |
| --- | --- | --- | --- | --- | --: | --: | --: |
| `tests/integration/agent-desktop.test.ts` | ok | ok | ok | ok | 11 | 0 | 13.4 |
| `tests/integration/agent-images.test.ts` | ok | ok | ok | ok | 7 | 0 | 4.9 |
| `tests/integration/agent-remote.test.ts` | ok | ok | ok | ok | 20 | 0 | 11.3 |
| `tests/integration/agent.test.ts` | ok | ok | ok | ok | 39 | 0 | 15.0 |
| `tests/integration/api.test.ts` | ok | ok | ok | ok | 9 | 0 | 1.2 |
| `tests/integration/arm64-persist.test.ts` | ok | ok | ok | ok | 19 | 2 | 12.6 |
| `tests/integration/arm64-vulkan.test.ts` | ok | ok | ok | ok | 0 | 0 | 0.4 |
| `tests/integration/arm64.test.ts` | ok | ok | ok | ok | 79 | 0 | 33.9 |
| `tests/integration/audio.test.ts` | ok | ok | ok | ok | 17 | 0 | 11.7 |
| `tests/integration/audit.test.ts` | ok | ok | ok | ok | 14 | 0 | 6.6 |
| `tests/integration/bash.test.ts` | ok | ok | ok | ok | 22 | 0 | 6.8 |
| `tests/integration/basic.test.ts` | ok | ok | ok | ok | 3 | 0 | 1.4 |
| `tests/integration/bigfile.test.ts` | ok | ok | ok | ok | 12 | 1 | 11.1 |
| `tests/integration/browser.test.ts` | ok | ok | ok | ok | 5 | 0 | 2.0 |
| `tests/integration/busybox.test.ts` | ok | ok | ok | ok | 182 | 0 | 11.8 |
| `tests/integration/cadcraft.test.ts` | ok | ok | ok | ok | 2 | 0 | 6.8 |
| `tests/integration/cli.test.ts` | ok | ok | ok | ok | 17 | 0 | 23.9 |
| `tests/integration/curl.test.ts` | ok | ok | ok | ok | 9 | 0 | 17.0 |
| `tests/integration/cxx.test.ts` | ok | ok | ok | ok | 14 | 0 | 2.7 |
| `tests/integration/deckcraft.test.ts` | ok | ok | ok | ok | 2 | 0 | 8.1 |
| `tests/integration/desktop.test.ts` | ok | ok | ok | ok | 18 | 0 | 15.3 |
| `tests/integration/display-data-control.test.ts` | ok | ok | ok | ok | 3 | 0 | 0.9 |
| `tests/integration/display-drop.test.ts` | ok | ok | ok | ok | 8 | 0 | 6.5 |
| `tests/integration/display.test.ts` | ok | ok | ok | ok | 37 | 0 | 71.8 |
| `tests/integration/dl.test.ts` | ok | ok | ok | ok | 38 | 0 | 17.3 |
| `tests/integration/egui.test.ts` | ok | ok | ok | ok | 4 | 0 | 2.2 |
| `tests/integration/fetchnet.test.ts` | ok | ok | ok | ok | 22 | 1 | 60.0 |
| `tests/integration/ffmpeg-webcodecs.test.ts` | ok | ok | ok | ok | 10 | 0 | 35.8 |
| `tests/integration/ffmpeg.test.ts` | ok | ok | ok | ok | 15 | 0 | 80.5 |
| `tests/integration/gaps.test.ts` | ok | ok | ok | ok | 4 | 0 | 9.3 |
| `tests/integration/git-http.test.ts` | ok | ok | ok | ok | 5 | 0 | 15.4 |
| `tests/integration/git.test.ts` | ok | ok | ok | ok | 11 | 0 | 24.7 |
| `tests/integration/gles-ring.test.ts` | ok | ok | ok | ok | 5 | 0 | 2.1 |
| `tests/integration/gridcraft.test.ts` | ok | ok | ok | ok | 8 | 0 | 10.5 |
| `tests/integration/hostcmd.test.ts` | ok | ok | ok | ok | 23 | 0 | 10.5 |
| `tests/integration/image-cache.test.ts` | ok | ok | ok | ok | 9 | 0 | 0.8 |
| `tests/integration/image.test.ts` | ok | ok | ok | ok | 7 | 0 | 3.2 |
| `tests/integration/jsexe.test.ts` | ok | ok | ok | ok | 5 | 0 | 5.3 |
| `tests/integration/kstats.test.ts` | ok | ok | ok | ok | 4 | 0 | 2.8 |
| `tests/integration/lease.test.ts` | ok | ok | ok | ok | 10 | 0 | 14.7 |
| `tests/integration/limits.test.ts` | ok | ok | ok | ok | 24 | 0 | 32.9 |
| `tests/integration/listen-backlog.test.ts` | ok | ok | ok | ok | 17 | 0 | 5.5 |
| `tests/integration/localdir.test.ts` | ok | ok | ok | ok | 34 | 0 | 51.5 |
| `tests/integration/memfs-cache.test.ts` | ok | ok | ok | ok | 10 | 0 | 3.8 |
| `tests/integration/modeling.test.ts` | ok | ok | ok | ok | 2 | 0 | 11.0 |
| `tests/integration/mount-grants.test.ts` | ok | ok | ok | ok | 17 | 0 | 8.2 |
| `tests/integration/musl.test.ts` | ok | ok | ok | ok | 7 | 0 | 7.2 |
| `tests/integration/net.test.ts` | ok | ok | ok | ok | 3 | 0 | 2.5 |
| `tests/integration/nodejs-addons.test.ts` | ok | ok | ok | FAIL | 9 | 0 | 47.5 |
| `tests/integration/nodejs-async-context.test.ts` | ok | ok | ok | ok | 7 | 0 | 68.7 |
| `tests/integration/nodejs-buffer.test.ts` | ok | ok | ok | ok | 4 | 0 | 2.1 |
| `tests/integration/nodejs-child-process.test.ts` | ok | ok | ok | ok | 6 | 0 | 3.3 |
| `tests/integration/nodejs-cli.test.ts` | ok | ok | ok | ok | 4 | 0 | 3.2 |
| `tests/integration/nodejs-codecache.test.ts` | ok | ok | ok | ok | 2 | 0 | 4.3 |
| `tests/integration/nodejs-crypto.test.ts` | ok | ok | ok | ok | 4 | 0 | 4.6 |
| `tests/integration/nodejs-data.test.ts` | ok | ok | ok | ok | 6 | 0 | 20.5 |
| `tests/integration/nodejs-dgram.test.ts` | ok | ok | ok | ok | 3 | 0 | 4.0 |
| `tests/integration/nodejs-dns.test.ts` | ok | ok | ok | ok | 3 | 0 | 4.5 |
| `tests/integration/nodejs-frontend.test.ts` | ok | ok | ok | ok | 17 | 0 | 162.2 |
| `tests/integration/nodejs-fs.test.ts` | ok | ok | ok | ok | 11 | 0 | 2.9 |
| `tests/integration/nodejs-http.test.ts` | ok | ok | ok | ok | 4 | 0 | 2.1 |
| `tests/integration/nodejs-http2.test.ts` | ok | ok | ok | ok | 11 | 0 | 13.7 |
| `tests/integration/nodejs-misc.test.ts` | ok | ok | ok | ok | 5 | 0 | 3.9 |
| `tests/integration/nodejs-net.test.ts` | ok | ok | ok | ok | 5 | 0 | 3.2 |
| `tests/integration/nodejs-os-perf.test.ts` | ok | ok | ok | ok | 5 | 0 | 3.3 |
| `tests/integration/nodejs-pm.test.ts` | ok | ok | ok | ok | 9 | 0 | 99.7 |
| `tests/integration/nodejs-process.test.ts` | ok | ok | ok | ok | 5 | 0 | 3.1 |
| `tests/integration/nodejs-sqlite.test.ts` | ok | ok | ok | ok | 8 | 0 | 19.4 |
| `tests/integration/nodejs-stack.test.ts` | ok | ok | ok | ok | 18 | 0 | 3.9 |
| `tests/integration/nodejs-timers.test.ts` | ok | ok | ok | ok | 2 | 0 | 2.2 |
| `tests/integration/nodejs-tls.test.ts` | ok | ok | ok | ok | 35 | 0 | 41.2 |
| `tests/integration/nodejs-tools.test.ts` | ok | ok | ok | ok | 17 | 0 | 61.6 |
| `tests/integration/nodejs-typescript.test.ts` | ok | ok | ok | ok | 5 | 0 | 3.5 |
| `tests/integration/nodejs-url.test.ts` | ok | ok | ok | ok | 2 | 0 | 1.8 |
| `tests/integration/nodejs-util.test.ts` | ok | ok | ok | ok | 6 | 0 | 2.9 |
| `tests/integration/nodejs-vite.test.ts` | ok | ok | ok | ok | 2 | 0 | 7.9 |
| `tests/integration/nodejs-vm.test.ts` | ok | ok | ok | ok | 6 | 0 | 3.0 |
| `tests/integration/nodejs-wasi.test.ts` | ok | ok | ok | ok | 9 | 0 | 28.6 |
| `tests/integration/nodejs-web.test.ts` | ok | ok | ok | ok | 5 | 0 | 57.0 |
| `tests/integration/nodejs-workers.test.ts` | ok | ok | ok | ok | 19 | 0 | 13.3 |
| `tests/integration/nodejs-zlib.test.ts` | ok | ok | ok | ok | 15 | 0 | 14.6 |
| `tests/integration/nodejs.test.ts` | ok | ok | ok | ok | 30 | 0 | 8.6 |
| `tests/integration/npm-build.test.ts` | ok | ok | ok | ok | 4 | 0 | 9.2 |
| `tests/integration/office-ctl.test.ts` | ok | ok | ok | ok | 6 | 0 | 13.5 |
| `tests/integration/outnet-h2.test.ts` | ok | ok | ok | ok | 20 | 0 | 114.9 |
| `tests/integration/outnet-http.test.ts` | ok | ok | ok | ok | 26 | 0 | 107.0 |
| `tests/integration/outnet-udp.test.ts` | ok | ok | ok | ok | 23 | 0 | 19.2 |
| `tests/integration/outnet.test.ts` | ok | ok | ok | ok | 31 | 0 | 14.4 |
| `tests/integration/pack-dist.test.ts` | ok | ok | ok | ok | 1 | 0 | 8.6 |
| `tests/integration/page-files.test.ts` | ok | ok | ok | ok | 30 | 0 | 1.7 |
| `tests/integration/pdfcraft.test.ts` | ok | ok | ok | ok | 4 | 0 | 14.3 |
| `tests/integration/photocraft.test.ts` | ok | ok | ok | ok | 1 | 0 | 4.5 |
| `tests/integration/portal.test.ts` | ok | ok | ok | ok | 11 | 0 | 2.9 |
| `tests/integration/posix-spawn.test.ts` | ok | ok | ok | ok | 23 | 0 | 4.5 |
| `tests/integration/python-ext.test.ts` | ok | ok | ok | ok | 17 | 0 | 38.3 |
| `tests/integration/python-fs.test.ts` | ok | ok | ok | ok | 16 | 0 | 8.8 |
| `tests/integration/python-net.test.ts` | ok | ok | ok | ok | 16 | 0 | 7.6 |
| `tests/integration/python-proc.test.ts` | ok | ok | ok | ok | 2 | 0 | 5.0 |
| `tests/integration/python-rest.test.ts` | ok | ok | ok | ok | 2 | 0 | 3.7 |
| `tests/integration/python.test.ts` | ok | ok | ok | ok | 30 | 0 | 80.1 |
| `tests/integration/pywebview.test.ts` | ok | ok | ok | ok | 4 | 0 | 12.3 |
| `tests/integration/reuse.test.ts` | ok | ok | ok | ok | 16 | 0 | 11.6 |
| `tests/integration/rootfs.test.ts` | ok | ok | ok | ok | 33 | 0 | 28.2 |
| `tests/integration/rust.test.ts` | ok | ok | ok | ok | 17 | 0 | 10.5 |
| `tests/integration/security-fork-pool.test.ts` | ok | ok | ok | ok | 3 | 0 | 4.6 |
| `tests/integration/security-sec-fsbytes.test.ts` | ok | ok | ok | ok | 5 | 0 | 4.5 |
| `tests/integration/security-sec-grant.test.ts` | ok | ok | ok | ok | 8 | 0 | 4.7 |
| `tests/integration/security-sec-kmem.test.ts` | ok | ok | ok | ok | 6 | 0 | 6.6 |
| `tests/integration/security-sec-misc.test.ts` | ok | ok | ok | ok | 3 | 0 | 2.9 |
| `tests/integration/serial.test.ts` | ok | ok | ok | ok | 50 | 0 | 24.1 |
| `tests/integration/session-bus.test.ts` | ok | ok | ok | ok | 7 | 1 | 35.6 |
| `tests/integration/share.test.ts` | ok | ok | ok | ok | 6 | 0 | 4.8 |
| `tests/integration/shell-files.test.ts` | ok | ok | ok | ok | 19 | 0 | 7.5 |
| `tests/integration/shell-tasks.test.ts` | ok | ok | ok | ok | 4 | 0 | 3.2 |
| `tests/integration/shell-trash.test.ts` | ok | ok | ok | ok | 9 | 0 | 1.3 |
| `tests/integration/shell.test.ts` | ok | ok | ok | ok | 17 | 0 | 2.6 |
| `tests/integration/sigpoll.test.ts` | ok | ok | ok | ok | 8 | 0 | 12.5 |
| `tests/integration/snapshot.test.ts` | ok | ok | ok | ok | 10 | 0 | 7.4 |
| `tests/integration/stop-portal.test.ts` | ok | ok | ok | ok | 13 | 0 | 8.9 |
| `tests/integration/syscalls.test.ts` | ok | ok | ok | ok | 38 | 0 | 14.4 |
| `tests/integration/unzip-charset.test.ts` | ok | ok | ok | ok | 10 | 0 | 3.8 |
| `tests/integration/userland.test.ts` | ok | ok | ok | ok | 41 | 0 | 22.1 |
| `tests/integration/volume.test.ts` | ok | ok | ok | ok | 3 | 0 | 3.7 |
| `tests/integration/wasi-exec.test.ts` | ok | ok | ok | ok | 50 | 0 | 16.6 |
| `tests/integration/webcodecs.test.ts` | ok | ok | ok | ok | 8 | 0 | 5.0 |
| `tests/integration/wgpu-rs.test.ts` | ok | ok | ok | ok | 4 | 0 | 2.2 |
| `tests/integration/wheels.test.ts` | ok | ok | ok | ok | 64 | 0 | 369.2 |
| `tests/integration/wordcraft.test.ts` | ok | ok | ok | ok | 2 | 0 | 4.6 |
| `tests/integration/workers.test.ts` | ok | ok | ok | ok | 17 | 0 | 35.6 |
| `tests/unit/agent-desktop.test.ts` | ok | ok | ok | ok | 22 | 0 | 1.2 |
| `tests/unit/agent-images.test.ts` | ok | ok | ok | ok | 30 | 0 | 1.7 |
| `tests/unit/agent-remote.test.ts` | ok | ok | ok | ok | 24 | 0 | 4.3 |
| `tests/unit/agent.test.ts` | ok | ok | ok | ok | 49 | 0 | 3.6 |
| `tests/unit/arm64-core.test.ts` | ok | ok | ok | ok | 93 | 0 | 1.5 |
| `tests/unit/arm64-decode.test.ts` | ok | ok | ok | ok | 73 | 0 | 0.4 |
| `tests/unit/arm64-elf.test.ts` | ok | ok | ok | ok | 11 | 0 | 0.4 |
| `tests/unit/arm64-jit.test.ts` | ok | ok | ok | ok | 191 | 0 | 39.5 |
| `tests/unit/arm64-persist-format.test.ts` | ok | ok | ok | ok | 14 | 0 | 0.5 |
| `tests/unit/arm64-random.test.ts` | ok | ok | ok | ok | 20 | 0 | 11.8 |
| `tests/unit/arm64-share.test.ts` | ok | ok | ok | ok | 29 | 0 | 1.6 |
| `tests/unit/arm64-syscalls.test.ts` | ok | ok | ok | ok | 15 | 0 | 1.2 |
| `tests/unit/audio.test.ts` | ok | ok | ok | ok | 15 | 0 | 0.3 |
| `tests/unit/audit.test.ts` | ok | ok | ok | ok | 17 | 0 | 0.9 |
| `tests/unit/bench-ci.test.ts` | ok | ok | ok | ok | 5 | 0 | 0.2 |
| `tests/unit/browser.test.ts` | ok | ok | ok | ok | 9 | 0 | 0.3 |
| `tests/unit/capture.test.ts` | ok | ok | ok | ok | 22 | 0 | 3.3 |
| `tests/unit/cli-args.test.ts` | ok | ok | ok | ok | 8 | 0 | 0.7 |
| `tests/unit/clock-step.test.ts` | ok | ok | ok | ok | 3 | 0 | 1.2 |
| `tests/unit/codec.test.ts` | ok | ok | ok | ok | 15 | 0 | 0.3 |
| `tests/unit/desktop.test.ts` | ok | ok | ok | ok | 32 | 0 | 0.8 |
| `tests/unit/dir-overlap.test.ts` | ok | ok | ok | ok | 6 | 0 | 0.1 |
| `tests/unit/display-agent-mark.test.ts` | ok | ok | ok | ok | 2 | 0 | 0.1 |
| `tests/unit/display-arbiter.test.ts` | ok | ok | ok | ok | 12 | 0 | 0.1 |
| `tests/unit/display-page.test.ts` | ok | ok | ok | ok | 38 | 0 | 0.8 |
| `tests/unit/display-preload.test.ts` | ok | ok | ok | ok | 8 | 0 | 0.5 |
| `tests/unit/display-web-links.test.ts` | ok | ok | ok | ok | 4 | 0 | 0.3 |
| `tests/unit/display.test.ts` | ok | ok | ok | ok | 169 | 1 | 9.5 |
| `tests/unit/dist-budget.test.ts` | ok | ok | ok | ok | 1 | 0 | 0.8 |
| `tests/unit/dns.test.ts` | ok | ok | ok | ok | 13 | 0 | 0.3 |
| `tests/unit/dylink.test.ts` | ok | ok | ok | ok | 8 | 0 | 0.1 |
| `tests/unit/execveat.test.ts` | ok | ok | ok | ok | 3 | 0 | 0.7 |
| `tests/unit/extfs.test.ts` | ok | ok | ok | ok | 16 | 0 | 0.3 |
| `tests/unit/fetchnet.test.ts` | ok | ok | ok | ok | 28 | 0 | 0.6 |
| `tests/unit/frame.test.ts` | ok | ok | ok | ok | 49 | 0 | 2.7 |
| `tests/unit/gateway-udp.test.ts` | ok | ok | ok | ok | 10 | 0 | 3.3 |
| `tests/unit/gateway.test.ts` | ok | ok | ok | ok | 20 | 0 | 4.2 |
| `tests/unit/gpu-vulkan.test.ts` | ok | ok | ok | ok | 20 | 0 | 1.3 |
| `tests/unit/gpu.test.ts` | ok | ok | ok | ok | 53 | 0 | 0.6 |
| `tests/unit/guard.test.ts` | ok | ok | ok | ok | 2 | 0 | 0.1 |
| `tests/unit/handoff.test.ts` | ok | ok | ok | ok | 4 | 0 | 0.3 |
| `tests/unit/hostcmd.test.ts` | ok | ok | ok | ok | 15 | 0 | 0.3 |
| `tests/unit/hostdir.test.ts` | ok | ok | ok | ok | 7 | 0 | 0.4 |
| `tests/unit/image.test.ts` | ok | ok | ok | ok | 49 | 0 | 6.0 |
| `tests/unit/keys.test.ts` | ok | ok | ok | ok | 1 | 0 | 0.1 |
| `tests/unit/lease.test.ts` | ok | ok | ok | ok | 19 | 0 | 1.0 |
| `tests/unit/limits.test.ts` | ok | ok | ok | ok | 9 | 0 | 0.3 |
| `tests/unit/lite-mount.test.ts` | ok | ok | ok | ok | 27 | 0 | 4.2 |
| `tests/unit/lite-scripts.test.ts` | ok | ok | ok | ok | 7 | 0 | 1.1 |
| `tests/unit/lite-worker.test.ts` | ok | ok | ok | ok | 2 | 0 | 0.2 |
| `tests/unit/lite.test.ts` | ok | ok | ok | ok | 25 | 0 | 8.3 |
| `tests/unit/localdir.test.ts` | ok | ok | ok | ok | 41 | 0 | 2.9 |
| `tests/unit/memfs-cache.test.ts` | ok | ok | ok | ok | 7 | 0 | 0.3 |
| `tests/unit/mempool.test.ts` | ok | ok | ok | ok | 17 | 0 | 3.1 |
| `tests/unit/mm.test.ts` | ok | ok | ok | ok | 17 | 0 | 0.2 |
| `tests/unit/modeling-icons.test.ts` | ok | ok | ok | ok | 4 | 0 | 0.3 |
| `tests/unit/modeling-patches.test.ts` | ok | ok | ok | ok | 5 | 0 | 0.2 |
| `tests/unit/netpolicy.test.ts` | ok | ok | ok | ok | 6 | 0 | 0.3 |
| `tests/unit/node-codecache.test.ts` | ok | ok | ok | ok | 4 | 0 | 0.1 |
| `tests/unit/node-platform.test.ts` | ok | ok | ok | ok | 3 | 0 | 0.5 |
| `tests/unit/nodejs-async-context.test.ts` | ok | ok | ok | ok | 6 | 0 | 0.4 |
| `tests/unit/nodejs-brotli.test.ts` | ok | ok | ok | ok | 6 | 0 | 0.7 |
| `tests/unit/nodejs-http2.test.ts` | ok | ok | ok | ok | 4 | 0 | 0.4 |
| `tests/unit/nodejs-tls.test.ts` | ok | ok | ok | ok | 12 | 0 | 0.8 |
| `tests/unit/nodejs-zstd.test.ts` | ok | ok | ok | ok | 6 | 0 | 0.7 |
| `tests/unit/nodejs.test.ts` | ok | ok | ok | ok | 23 | 0 | 0.6 |
| `tests/unit/notice-licenses.test.ts` | ok | ok | ok | ok | 1 | 0 | 0.1 |
| `tests/unit/outbound-socket.test.ts` | ok | ok | ok | ok | 11 | 0 | 0.4 |
| `tests/unit/pipe.test.ts` | ok | ok | ok | ok | 8 | 0 | 0.3 |
| `tests/unit/portal.test.ts` | ok | ok | ok | ok | 18 | 0 | 3.4 |
| `tests/unit/prepare-side.test.ts` | ok | ok | ok | ok | 11 | 0 | 1.0 |
| `tests/unit/ranges.test.ts` | ok | ok | ok | ok | 3 | 0 | 0.1 |
| `tests/unit/realtime.test.ts` | ok | ok | ok | ok | 16 | 0 | 0.3 |
| `tests/unit/regress-ci.test.ts` | ok | ok | ok | ok | 7 | 0 | 0.3 |
| `tests/unit/regress-docker.test.ts` | ok | ok | ok | ok | 16 | 0 | 0.7 |
| `tests/unit/regress.test.ts` | FAIL | ok | ok | ok | 53 | 0 | 18.8 |
| `tests/unit/relay.test.ts` | ok | ok | ok | ok | 18 | 0 | 8.2 |
| `tests/unit/run-events.test.ts` | ok | ok | ok | ok | 5 | 0 | 0.3 |
| `tests/unit/security-sec-fsbytes.test.ts` | ok | ok | ok | ok | 13 | 0 | 4.0 |
| `tests/unit/security-sec-misc.test.ts` | ok | ok | ok | ok | 10 | 0 | 0.9 |
| `tests/unit/security-sec-volume.test.ts` | ok | ok | ok | ok | 11 | 0 | 1.1 |
| `tests/unit/serial-bar.test.ts` | ok | ok | ok | ok | 6 | 0 | 0.1 |
| `tests/unit/serial-line.test.ts` | ok | ok | ok | ok | 20 | 0 | 0.4 |
| `tests/unit/serve.test.ts` | ok | ok | ok | ok | 3 | 0 | 0.3 |
| `tests/unit/session-bus.test.ts` | ok | ok | ok | ok | 38 | 0 | 6.4 |
| `tests/unit/share.test.ts` | ok | ok | ok | ok | 7 | 0 | 1.6 |
| `tests/unit/shell-files.test.ts` | ok | ok | ok | ok | 74 | 0 | 1.9 |
| `tests/unit/shell-notepad.test.ts` | ok | ok | ok | ok | 20 | 0 | 0.4 |
| `tests/unit/shell-place.test.ts` | ok | ok | ok | ok | 16 | 0 | 0.5 |
| `tests/unit/shell-tasks.test.ts` | ok | ok | ok | ok | 5 | 0 | 0.4 |
| `tests/unit/siginfo.test.ts` | ok | ok | ok | ok | 9 | 0 | 0.6 |
| `tests/unit/snapshot.test.ts` | ok | ok | ok | ok | 19 | 0 | 3.1 |
| `tests/unit/trap.test.ts` | ok | ok | ok | ok | 2 | 0 | 0.5 |
| `tests/unit/tty.test.ts` | ok | ok | ok | ok | 9 | 0 | 0.2 |
| `tests/unit/tunnel.test.ts` | ok | ok | ok | ok | 7 | 0 | 0.4 |
| `tests/unit/unix-socket.test.ts` | ok | ok | ok | ok | 11 | 0 | 0.4 |
| `tests/unit/unwind.test.ts` | ok | ok | ok | ok | 2 | 0 | 0.2 |
| `tests/unit/userland.test.ts` | ok | ok | ok | ok | 9 | 0 | 0.1 |
| `tests/unit/vfs.test.ts` | ok | ok | ok | ok | 8 | 0 | 0.3 |
| `tests/unit/volume.test.ts` | ok | ok | ok | ok | 32 | 0 | 13.0 |
| `tests/unit/wait.test.ts` | ok | ok | ok | ok | 3 | 0 | 0.1 |
| `tests/unit/wall-clock.test.ts` | ok | ok | ok | ok | 2 | 0 | 0.5 |
| `tests/unit/wasi-bundle.test.ts` | ok | ok | ok | ok | 1 | 0 | 0.4 |
| `tests/unit/wasm.test.ts` | ok | ok | ok | ok | 9 | 0 | 1.3 |
| `tests/unit/webgpu.test.ts` | ok | ok | ok | ok | 30 | 0 | 0.7 |
| `tests/unit/wheels.test.ts` | ok | ok | ok | ok | 11 | 0 | 0.3 |
| `tests/unit/wisp-udp.test.ts` | ok | ok | ok | ok | 10 | 0 | 2.6 |
| `tests/unit/wisp.test.ts` | ok | ok | ok | ok | 13 | 0 | 3.0 |
| `tests/unit/workerpool.test.ts` | ok | ok | ok | ok | 16 | 0 | 30.2 |
