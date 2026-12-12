# regress-rerun 报告

结论：`npm run regress` 一道跑完后自动单独复跑失败的文件一次（≤ 5 个），复跑才过的不判失败、记进结果文件与 `summary`；
`--no-rerun` 关掉；`regress:docker` 里 noapps 切 2 片、排进最先空出的槽。单测、真跑、typecheck、unit 都过；
integration 的 affected 计划不含集成文件（改动只在 `scripts/` 与单测），没有可跑的；墙钟提速云端量不了，下面是推算。

**返工（12-12，统筹审查的 7 条）**：已全改，见文末“返工”一节；下面“做了什么”里与返工冲突的说法以返工一节为准。
分支没有改写：force push 被权限拒了，所以在已推的分支上合进 `origin/main`（2032d61）再提交，而不是 rebase。

## 做了什么

`scripts/regress.ts`（只动复跑与汇总：结果类型、`mergeRuns`、`browserLane` 一行、新函数、`summarize`、`main` 的跑道处）：

- `rerun(first, again)`：道没过时，取失败文件（`failures` 的 `file`）并上浏览器道没跑到的步骤文件（新字段 `unfinished`），
  ≤ `RERUN_AT_MOST`（5）个就单独再跑一次；超过 5 个不跑、`notes` 写明；有失败不带文件（这道根本没跑起来）不复跑。typecheck 不复跑。
- `mergeRerun(first, again, files)`：复跑的文件取第二次的用例、计数、跳过；复跑仍失败的两次失败都留（第二次的带 `rerun: true`）；
  复跑通过的进新字段 `passedOnRerun`（文件 + 第一次的失败）。`ok` 只看合并后的 `failures`；文件用时留第一次的（排程用），道的 `ms` 含两次。
- `mergeRuns` 多收每片的 `units`：非零退出的那片里，没出现在 `run.files` 的步骤文件（没写结果时整片）记进 `unfinished`，
  这样 Firefox 崩溃后没跑到的步骤文件也随着复跑，不必整道重跑（合计仍受 5 个上限）。
- `summarize`：失败行对复跑的那次标 `FAIL (run again)`；单列 `passed when run again (<n>):` 一节（道、文件、第一次失败的名字与前 6 行）；
  `result:` 行尾加 `, <n> passed only when run again`。退出码不变：复跑才过 0，复跑仍失败 1。
- 只记录的道（WebKit）走同一条路，仍只记录。浏览器道复跑照样按 `--shards`/`--pages` 分片（WebKit 仍一文件一页）。

`scripts/regress-docker.ts`：

- `FIRST_FREE = ['e2e-noapps:chromium']` 与 `runSlots()`：各槽先跑自己的道，`FIRST_FREE` 里的道由最先跑完自己各道的槽接走、用那个槽的核。
  `LAYOUT` 不改（noapps 仍和 Chromium 一组，只用于分核），`--slot` 给的布局照旧按给的跑。
- `laneOptions`：noapps 与 Chromium 同规则 `--shards ceil(n/2)`，`full` 的 4 线程槽上就是 2 片。
- `--no-rerun`（`H5BOX_REGRESS_NO_RERUN=1`）传给每道的 `regress`。

`docs/testing.md`：“门槛处理原则”换成新规则（自动复跑一次；复跑才过照常合入但记结果文件与 `summary`；一周内同一条在 `main` 第三次
“复跑才过”统筹开任务修；超过 5 个不复跑；清单用于归类两类结果）；删掉“失败不自动重试”；`76-localdir` 的“不复跑”、
Firefox 崩溃的“必须整道重跑”按新做法改；结果文件一节加复跑的合并口径；工作站 `full` 布局那句改成 noapps 2 片、排最先空出的槽。

新单测 `tests/unit/regress-rerun.test.ts`（11 条）：复跑通过、复跑仍失败、超过 5 个不复跑（恰好 5 个照跑）、没失败或失败不带文件不跑、
浏览器道没跑到的文件随着复跑且 WebKit 仍只记录；端到端在临时小树里真跑 `regress.ts`（标记文件造“第一次败、第二次过”）：
复跑才过退出 0 且结果文件与 `summary` 都有计数、`--no-rerun` 退出 1、复跑仍失败退出 1 且两次失败都在、6 个失败只各跑一次；
noapps 在 `full` 的 4 核上 2 片、由最先空出的槽接走（不排在 Chromium 后）。反证：把 `rerun()` 改成直接返回第一次结果，11 条败 7 条；
把 `FIRST_FREE` 清空，败 1 条（noapps 那条）。

## 验收

| 项 | 命令 | 结果 |
| --- | --- | --- |
| 新单测 | `node --import ./src/lite/just-bash-register.ts --test tests/unit/regress-rerun.test.ts` | 11 过 0 败 |
| 既有单测不改照过 | `node --test tests/unit/regress.test.ts tests/unit/regress-docker.test.ts` | 69 过 0 败 |
| 真跑（复跑） | 见下 | 退出 0，`summary` 退出 0 |
| 真跑（`--no-rerun` 对照） | 见下 | 退出 1，`summary` 退出 1 |
| affected 门槛 | `npm run regress -- --since origin/coord/v011 --no-build` | typecheck 1/0、unit 82/0，`result: passed` |
| 整个 unit 道 | `npm run regress -- full --lane unit --no-build` | 2065/0/1（5 组跳过），`result: passed` |
| integration affected 计划 | `npm run regress -- --plan --since origin/coord/v011` | 计划只有 typecheck、unit（5 个文件），没有 integration |

### 真跑

临时文件 `tests/unit/zz-flaky-tmp.test.ts`（没有标记文件就写一个再抛错，有就过；标记文件在 scratchpad），
`npm run regress -- --since origin/coord/v011 --lane unit --no-build --out <dir>`，退出 0；控制台：

```text
[unit] FAIL tests/unit/zz-flaky-tmp.test.ts  0.2 s
[unit] running again: tests/unit/zz-flaky-tmp.test.ts
[unit] passed: 83 passed, 0 failed, 0 skipped in 24 s
```

`npm run regress -- summary <dir>` 原样输出（退出 0）：

```text

lane                    passed  failed  skipped  groups skipped     time  result
unit                        83       0        0               0     24 s  ok (3 jobs)

passed when run again (1):
  unit: tests/unit/zz-flaky-tmp.test.ts
    the first time: fails the first time, passes the second (a marker file)
      Error: the first run: no marker yet
          at TestContext.<anonymous> (file:///home/user/h5box/tests/unit/zz-flaky-tmp.test.ts:7:11)
          at Test.runInAsyncScope (node:async_hooks:214:14)
          at Test.run (node:internal/test_runner/test:1047:25)
          at Test.start (node:internal/test_runner/test:944:17)
          at startSubtestAfterBootstrap (node:internal/test_runner/harness:296:17)

result: passed, 1 passed only when run again
```

`unit.json`：`ok: true`，`counts` 83/0/0，`passedOnRerun` 一条（该文件与第一次的失败）。

删掉标记文件后加 `--no-rerun` 再跑，退出 1；`summary` 原样输出（退出 1）：

```text

lane                    passed  failed  skipped  groups skipped     time  result
unit                        82       1        0               0     23 s  FAILED (3 jobs)

unit: FAIL tests/unit/zz-flaky-tmp.test.ts: fails the first time, passes the second (a marker file)
    Error: the first run: no marker yet
        at TestContext.<anonymous> (file:///home/user/h5box/tests/unit/zz-flaky-tmp.test.ts:7:11)
        at Test.runInAsyncScope (node:async_hooks:214:14)
        at Test.run (node:internal/test_runner/test:1047:25)
        at Test.start (node:internal/test_runner/test:944:17)
        at startSubtestAfterBootstrap (node:internal/test_runner/harness:296:17)

result: FAILED (unit)
```

临时文件与标记文件跑完已删，没提交。

### 整个 unit 道

`npm run regress -- full --lane unit --no-build`，退出 0，没有复跑：

```text
unit                      2065       0        1               5    108 s  ok (3 jobs)

result: passed
```

跳过的 1 条与 5 组：`display.test.ts` 那条显式 skip 与缺 Node 源码包或 `node-native.wasmlib` 的组（本容器没有 `demo/apps`），与手册写的预期一致。

## noapps 的新排法与推算的墙钟（工作站待统筹实测）

`--dry-run --cpus 0-15`（本容器没有成对的线程，按线程分）：noapps 打印在它在 `LAYOUT` 里的槽（与 Chromium 同核）、带 `--shards 2`；
真跑时由 `runSlots` 交给最先空出的槽，`docker.json` 的 `lanes[].cpus` 记它实际用的核。

推算（设旧排法 noapps 1 片整道 N₁ ≈ 300 s，其中复制树 + 构建 B 不随分片缩短，取 30–60 s；2 片各约一半步骤，再按同核两页互扰加 10%）：

- noapps 2 片 N₂ ≈ B + (N₁ − B) / 2 × 1.1 ≈ 180–190 s。
- 旧：整轮 ≈ T_Chromium + N₁，且其余各道比它早约 300 s 跑完（任务书说尾部约 300 s 只剩它），即其余最晚的一道 M ≈ 整轮 − 300。
- 新：整轮 ≈ max(M, T_first + N₂)，T_first（最先空出的槽，一般是类型检查 + 单元 + 集成或 Chromium）≤ T_Chromium ≤ M。
  最坏（T_first = M）省 N₁ − N₂ ≈ 110–120 s；T_first 比 M 早 N₂ 以上时尾巴整个消失，省约 300 s。
  按参考整轮 554 s 算，新整轮约 250–440 s 之间，多半落在 M 附近（noapps 不再是最后一道）。
- 代价：noapps 那槽同时开 2 页，`--shm-size` 随之 3g；noapps 复跑失败文件时会再复制、构建一次树。

## 没做成的、拿不准的、与任务书不同的

- `AGENTS.md` 项目约束（“失败不重试：先归类……”）与 `docs/status.md` 117 行（“失败不自动重试”）、281 行（路线图的这一项）
  还是旧说法：按 README 子会话不改 `AGENTS.md`、`status.md`，请统筹合入时改；`AGENTS.md` 291 行的项目记忆做完可删。
- 汇总里用英文 `passed when run again`（和现有输出一致），文档里称“复跑才过”；`status.md` 281 行写的是“偶发通过”，合入时统一叫法即可。
- “一周内第三次复跑才过”只写成规矩，没有自动统计（跨轮的结果文件不在仓库里，需要时由统筹在 CI 或工作站汇总 `passedOnRerun`）。
- 浏览器道里分片崩溃（退出非零又没有失败步骤）时，失败记在 `run.mjs` 名下，复跑会把 `run.mjs` 自己的步骤也带上（多一个文件，计入 5 个）。
- 与 `ci-actions` 并行改 `scripts/regress.ts`：我动的是结果类型、`mergeRuns`、`browserLane` 里 `inPool` 那一行、`summarize` 与 `main` 的
  `runLane`；参数表只加了 `no-rerun` 一项，合并时若冲突在这几处。

## 返工

统筹审查复现了“每次都复现的真 bug 被判通过（退出 0）”的 3 处，另有 4 处一起改。逐条：

1. **浏览器道，步骤外抛错 / 控制台报错**：`mergeRuns` 对非零退出的一页，若没走到 `run.mjs` 最后一步（`LAST_CHECK`，
   单测核对它确是 run.mjs 最后一个 `step(`），复跑停在其中的文件（`run.files` 最后一个：步骤外抛错的也在里面）、没开始的文件，
   和本页含 `run.mjs` 时的 `run.mjs`；整页检查（`always`）失败或退出非零却没有失败步骤时，复跑这一片的全部文件加 `run.mjs`（超过 5 个就不复跑、判失败）。
2. **含 run.mjs 的那片卡住**：同上，没走到最后一步时 `run.mjs` 也复跑，它在步骤文件之后的步骤都补上。
3. **节点道的判定**：`nodeLane` 里 node:test 判失败（逐文件 `success: false`）而没有失败用例的文件，把被取消的测试（没有就整个文件）记成失败；
   合并后 `ok = 没有剩下的失败 && 复跑那次自身 ok`（节点道就是 node:test 的 `success`）。
4. **计数**：浏览器道按合并后的用例重数；节点道对没有逐文件汇总的文件（加载就抛错、被杀）按它的用例数扣、加。
5. 复跑时崩溃、卡住（在复跑结果的 `unfinished` 里）或根本没跑到的文件不进 `passedOnRerun`；没跑到的补一条 `did not run when run again` 失败。
6. 复跑抛错时返回第一次的结果，`note:` 记 `running <files> again failed: …`。
7. `docs/testing.md`：复跑范围、判定、计数按实现写；Firefox 崩溃一条写明一片二三十个文件时多半超过 5 个、仍要整道重跑；
   noapps 写成 `ceil(线程/2)` 片（门槛 6 线程时 3 片）；`--dry-run` 与 `docker.json` 的 `slots` 仍把它列在 Chromium 槽，实际的核看 `lanes[].cpus`。

### 单测（修前败、修后过）

`tests/unit/regress-rerun.test.ts` 现 22 条。浏览器部分用贴近 run.mjs 的页面模拟（`page()`：run.mjs 自身步骤在步骤文件前后、未选中时记 skip，
`always` 记在 run.mjs 名下、开始的文件在 finally 里进 `files`、步骤外抛错或卡住即结束本页、任一步骤文件打控制台错误时最后一步失败），
按 `shard()` 分片后经 `mergeRuns` 合并，断言计数与一次干净运行相同。新增：步骤外每次抛错、每次打控制台错误、含 run.mjs 的页卡住一次、
两片里各一个偶发（复跑照样两片，always 与跳过只算一次）、复跑整页崩溃、WebKit 只记录、复跑抛错、复跑漏文件；节点端到端：
复跑时测试被取消、一个文件每次有测试被取消另一个偶发、加载失败一次的计数。

把 `scripts/regress.ts` 换回第一版（`38336e6`，只补导出 `LAST_CHECK` 以便导入）跑同一文件：**22 条败 9 条**：复跑抛错、复跑漏文件、步骤外抛错、控制台报错、含 run.mjs 的页卡住、复跑整页崩溃与三条节点端到端（“两片各一个偶发”与 WebKit 两条旧代码也过）；新代码 22/22。

### 实跑对照

节点道（`tests/unit/` 里的临时文件，`--plan-file` 只含它们，退出码与 `unit.json`）：

| 情形 | 第一版 | 现在 | `--no-rerun` |
| --- | --- | --- | --- |
| N1 第一次抛错、复跑时测试不结束（被取消） | 0，`passed when run again (1)` | 1，`passedOnRerun` 空，`cancelled 1` | 1 |
| N2 a 偶发 + b 每次有测试被取消 | 0，只复跑 a，b 被吞 | 1，a、b 都复跑，a 复跑才过，`cancelled 1` | 1 |
| N3 加载时抛错一次 | 0，计数 2 过 **1 败** `ok` | 0，计数 2 过 0 败 | 1 |

Chromium 153（本容器，`STEP_TIMEOUT=5`，`tests/e2e/steps/` 里的临时步骤文件）：

| 情形 | 第一版 | 现在 | `--no-rerun` |
| --- | --- | --- | --- |
| B1 zz1-ok、zz2 每次步骤外抛错、zz3-ok | 0，复跑 run.mjs、zz3，zz2 一条用例没跑 | 1，复跑全片 4 个，zz2 两次都没跑到，判失败 | 1 |
| B2 zz1-ok、zz4 每次打控制台错误 | 0，复跑 run.mjs 自己的步骤即过；计数 33 过 **1 败** `ok` | 1，复跑全片，控制台检查再败 | 1 |
| B3 run.mjs、zz3-ok、zz5 第一次卡住 | 0，run.mjs 只有 **24/29** 条用例 | 0，复跑 run.mjs 与 zz5，run.mjs 29/29 条，31 过 0 败 | 1（run.mjs 24 条） |

现在的 B1 与 B2 的 `summary` 关键行：

```text
e2e:chromium: FAIL run.mjs: run 1: exited with 1 and no failed step
e2e:chromium: FAIL (run again) run.mjs: run 1: exited with 1 and no failed step
e2e:chromium: FAIL (run again) zz3-ok.mjs: did not run when run again
result: FAILED (e2e:chromium)

e2e:chromium: FAIL run.mjs: no errors were logged to the browser console
e2e:chromium: FAIL (run again) run.mjs: no errors were logged to the browser console
result: FAILED (e2e:chromium)
```

临时文件跑完都已删，没提交。

### 返工后的门槛

| 项 | 命令 | 结果 |
| --- | --- | --- |
| affected（相对 origin/main） | `npm run regress -- --no-build` | typecheck 1/0、unit 93/0（4 个文件），`result: passed` |
| 整个 unit 道 | `npm run regress -- full --lane unit --no-build` | 2076/0/1（5 组跳过），`result: passed` |

### 返工后仍拿不准的

- 整页检查失败或无失败步骤的崩溃要复跑整片：门槛的 Chromium、Firefox 一片二三十个文件，这类失败基本都超过 5 个而不复跑。这是按审查意见做的取舍
  （宁可判失败，不放过）；只有 WebKit 一文件一页、或很少文件的计划能靠自动复跑。
- “没走到最后一步”靠步骤名 `LAST_CHECK` 认，run.mjs 改了最后一步的名字时单测会报。
