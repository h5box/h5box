# rerun-cap 报告

分支 `task/rerun-cap`，从 `origin/main`（`f03318d`）开。没用工作站；浏览器道的真实 `run.mjs` 没跑，由统筹合入前在工作站实跑。

## 做了什么

- `scripts/regress.ts`
  - `mergeRuns` 另记 `stoppedIn`：每页没跑完、又不是整页失败时，停在其中的那个步骤文件（`unfinished` 的子集，取法与原来
    `unfinished` 里的“停在其中的那个”相同：`run.files` 的最后一个）。整页失败的页不记：它已经是 `run.mjs` 的一条失败。
  - 新导出 `failedFirst(r)`，“真失败的文件”只在这里算：第一次的失败所在的文件（不带 `rerun` 的失败，加上 `passedOnRerun`
    里第一次有失败的），并上 `stoppedIn`。复跑前、复跑后的结果都能算：`mergeRerun` 原本就 `...first`，`stoppedIn` 留第一次的。
  - `rerun()`：要复跑的文件不变（失败的加 `unfinished`，照常分片）；上限改数 `failedFirst()`。`note:` 分开写：
    `<n> files failed, more than 5 (and <m> that may not have run to their end): none ran again`。没有可能没跑完的文件时，
    文字与原来一样。
- `scripts/regress-ci.ts` 的 `mergeShards`：跨片合计改用 `failedFirst()`（去掉 `no result` 的失败后逐片算，取并集），合出的
  结果带上 `stoppedIn`。节点道没有 `stoppedIn`，`passedOnRerun` 里都有第一次的失败，所以结果与原来的算法相同（已有用例 `1:` 照过）。
- `docs/testing.md`：
  - “结果文件与汇总”加 `unfinished` 与 `stoppedIn` 一条；
  - “门槛处理原则”改上限一条（口径、例子、`note:` 原样）；
  - Firefox 内容进程崩溃一条去掉“须整道重跑”；
  - GitHub Actions“汇总”一条的口径改为 `failedFirst()`。
- 测试：见下表，共新增 9 个用例。另修了一个已有用例的竞争（见“改了已有的测试”）。

## 验收

| 任务书的规则 | 用例（`tests/unit/`） | 放在 main 的脚本上 |
| --- | --- | --- |
| 一片崩在第 3 个文件、后面 40 个没开始：复跑，都过则通过，`passedOnRerun` 列出 | `regress-rerun` “a page crashes in its 3rd step file, 40 after it not started…” | 失败：42 个（41 个步骤文件加 `run.mjs`）都算进上限，没复跑 |
| 三片各崩一次：3 个真失败，复跑 | “three pages crash once each…”（复跑照样 3 页） | 失败 |
| 6 个文件有失败步骤：不复跑，`note:` 分开写 | “6 step files fail, the last one crashing its page…”（另验 5 个就复跑） | 失败：`note:` 是 `17 files failed…` |
| 整页检查失败、无失败步骤的崩溃：记 1 个，整片复跑 | “a check of the whole page fails, or the page ends with no failed step…” | 失败：11 个超上限 |
| 停在步骤之外、同页别处有失败步骤：两个都算 | “a page stops in a step file outside its steps…” | 失败 |
| 12-12 Firefox 单跑 8 片的实例 | “12-12, Firefox alone in 8 pages…” | 失败 |
| 走真实的 `regress.ts` 主流程（替身 `run.mjs`）：复跑照常分片 | “a browser lane end to end” 第 1 条 | 失败：退出码 1，没复跑 |
| `--no-rerun` 照旧 | 同上第 2 条 | 失败只因断言了 `stoppedIn`（行为本就不变） |
| GitHub Actions 4 片合计同口径 | `regress-ci` “7: across 4 shards…”（4 片各崩一次加 40 个没开始：通过；再加两个失败共 6 个：判败） | 失败：44 个都算进上限 |

- “在现在的脚本上必须失败”的核对：从 `origin/main` 起一棵工作树，只换进新的两个测试文件：46 个里 37 过、9 败，9 个正是新用例。
  `failedFirst` 不存在也会让用例失败，所以又把所有 `failedFirst`/`stoppedIn` 断言删掉再跑：复跑行为的 6 个仍失败；
  通过的只有“两个都算”（只剩那条断言）和 `--no-rerun`（行为本就不变）。
- 实例：工作站上的结果目录这里拿不到，用例照它的形状重建（8 片，两片崩在步骤里，一片在步骤外崩、整片没有失败步骤），
  算出 3 个：`99-display-pdfcraft.mjs`、`99-display-shell-places.mjs`、`run.mjs`。原结果文件是旧代码写的，没有 `stoppedIn`；
  那次三处停的文件，两个有失败步骤，第三个记在 `run.mjs`，所以直接拿它算也该是 3 个。合入前可在工作站核对：

  ```sh
  node --input-type=module -e "import fs from 'node:fs'; import { failedFirst } from './scripts/regress.ts';
  const r = JSON.parse(fs.readFileSync(process.argv[1], 'utf8')); console.log(failedFirst(r))" <结果目录>/e2e.firefox.json
  ```

  照那次的汇总原样拼的结果文件，这里算出来是 `3 failed of 16`。

## 命令与原样输出

`npm run regress -- unit` 不是有效命令（原样：`regress: unknown command unit: affected, full, summary, compare or replay`），
照 llama 报告的做法用 `npm run regress -- full --lane unit`。

```
# 改前（main）
$ npm run typecheck                    → 退出码 0
$ node --test tests/unit/regress-rerun.test.ts tests/unit/regress-ci.test.ts
# tests 37  # pass 37  # fail 0
$ npm run regress -- full --lane unit
unit                      2091       0        1               5    120 s  ok (3 jobs)
result: passed

# 改后
$ npm run typecheck                    → 退出码 0
$ node --test tests/unit/regress-rerun.test.ts tests/unit/regress-ci.test.ts
# tests 46  # pass 46  # fail 0
$ npm run regress -- full --lane unit
unit                      2100       0        1               5    113 s  ok (3 jobs)
result: passed
```

| | 改前 | 改后 |
| --- | --- | --- |
| `regress-rerun` + `regress-ci` | 37 过 0 败 | 46 过 0 败 |
| 新用例放在 main 的脚本上 | 46 里 37 过 9 败 | — |
| `full --lane unit` | 2091 过 0 败 1 跳过（5 组） | 2100 过 0 败 1 跳过（5 组）；修好下面那个用例后连跑两次，都没有复跑才过的 |
| `regress-rerun.test.ts` 同时跑 4 份 ×10 轮（见下） | main：40 次 1 败 | 修前 40 次 10 败，修后 40 次 0 败 |

## 改了已有的测试

`regress-rerun.test.ts` 的 “regress:docker: e2e-noapps:chromium › runs on the first slot to be done…”：

- 第一次跑 `full --lane unit` 时它败了一次，复跑才过（`result: passed, 1 passed only when run again`）。
- 原因：它用真定时器，按 5–80 ms 的先后判 `runSlots` 的排法，机器忙时进程停 40 ms 左右先后就乱。
  单跑 15 次 0 败；同一个文件 4 份并发跑 10 轮，main 上 40 次 1 败，加了新的端到端用例（多起几个进程）后 40 次 10 败。
- 改法：改成测试自己的时钟（`t.mock.timers`，仓库里另有 10 个测试文件这么用）：一毫秒一毫秒地推，推到 `runSlots` 结束。
  时长与断言都没改，修后同样压法 40 次 0 败。
- 变异核对：把浮动的道改成等各槽都完了才跑，这个用例照样报错（`e2e-noapps:chromium` 排到 `e2e:chromium` 之后）。

## 没做的、拿不准的

- 要统筹定的一条写在 `rerun-cap.questions.md`：几页都整页失败时，按文件数只算 `run.mjs` 1 个（现在的做法），还是每页各 1 个。
  已照倾向做完，不卡交付。
- `AGENTS.md` 约束里“失败的测试文件自动复跑一次（≤5 个，`--no-rerun` 关）”：子会话不改 `AGENTS.md`。合入时可以改成
  “（真失败 ≤5 个，崩溃后没开始的不计；`--no-rerun` 关）”。
- `summary` 的 `passed when run again` 一节：停在步骤之外、自己没有失败步骤的文件，后面仍写
  `(its page did not get to it the first time)`，其实它开始过。这种情况少，没改。
- 推送后 GitHub Actions 跑了整套（改了 `regress-ci.ts`，它在 `CI_FILES` 里），`7dedf4c` 的 regress 运行 7 个作业全过，summary 原样：

  ```
  typecheck                    1       0        0               0    3.1 s  ok
  unit                      2117       0        1               0    102 s  ok (3 jobs)
  integration               1882       0        5              12    350 s  ok (3 jobs, 4 shards)
  result: passed
  ```
