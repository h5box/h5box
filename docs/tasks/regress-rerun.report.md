# regress-rerun 报告

结论：`npm run regress` 一道跑完后自动单独复跑失败的文件一次（≤ 5 个），复跑才过的不判失败、记进结果文件与 `summary`；
`--no-rerun` 关掉；`regress:docker` 里 noapps 切 2 片、排进最先空出的槽。单测、真跑、typecheck、unit 都过；
integration 的 affected 计划不含集成文件（改动只在 `scripts/` 与单测），没有可跑的；墙钟提速云端量不了，下面是推算。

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
