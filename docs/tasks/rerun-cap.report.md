# rerun-cap 报告

分支 `task/rerun-cap`，从 `origin/main`（`f03318d`）开。没用工作站；浏览器道的真实 `run.mjs` 没跑，由统筹合入前在工作站实跑。
复审后返工一轮（见“返工”），下文“做了什么”是返工后的样子。

## 做了什么

- `scripts/regress.ts`
  - `mergeRuns` 逐页另记两样（都只在页没跑完、退出码非零时）：
    - `stoppedIn`：不是整页失败时，停在其中的那个步骤文件（`unfinished` 的子集，取 `run.files` 的最后一个）；
    - `pageWide`：整页失败的页（整页检查 `always` 失败、退出非零却没有失败步骤、没留结果文件）每页一条，记那个失败的名字
      （它记在 `run.mjs` 名下）。同一条 `always` 检查几页都败，`failures` 里合成一条，`pageWide` 里照样每页一条。
    - 复跑后两样都留第一次的（`mergeRerun` 原本就 `...first`），`unfinished` 是复跑那次的；类型注释写明了。
  - 新导出 `failedFirst(rs)`，上限的口径只在这里，收一道的一份或几片结果：
    - 文件：第一次的失败所在的文件（不带 `rerun` 的失败，加 `passedOnRerun` 里第一次有失败的），并上 `stoppedIn`，跨片去重；
    - 页：各片 `pageWide` 的条数相加；
    - `run.mjs` 名下、名字在本片 `pageWide` 里的失败随页算，不再按文件重复算；`run.mjs` 自己的非 `always` 步骤失败才算一个文件；
    - 返回 `files`、`pages`、`count`（两者相加）和 `note:` 用的说法（`6 files`、`4 files and 4 whole pages`、`8 whole pages`）。
  - `rerun()`：要复跑的文件不变（失败的加 `unfinished`，照常分片；整页失败的页照样整片复跑）；上限改数 `failedFirst([first]).count`。
    `note:` 是 `<说法> failed, more than 5 (and <m> that may not have run to their end): none ran again`；只有文件、没有可能没跑完的时，
    文字与原来一样。
  - `summarize`：`passedOnRerun` 分两节。第一次真失败（有失败，或页停在其中）、复跑才过的仍是 `passed when run again (<n>)`；
    页没跑到或没跑完、复跑才跑完的列在 `did not run to their end the first time, passed when run again (<m>)`，按道一行。
    `result:` 行分开写：`<n> passed only when run again, <m> did not run to their end the first time`。
- `scripts/regress-ci.ts` 的 `mergeShards`：跨片合计用 `failedFirst()`（先去掉 `no result` 的失败）；`unfinished`、`stoppedIn` 去重排序，
  `passedOnRerun` 按文件合一（第一次的失败拼起来），`pageWide` 每页一条照拼。节点道没有 `stoppedIn`、`pageWide`，结果与原算法相同。
- `docs/testing.md`：结果文件一节（`unfinished`、`stoppedIn` 与 `pageWide`）、门槛处理原则（复跑通过的两节汇总、上限口径与例子、
  `note:`）、Firefox 内容进程崩溃一条（去掉“须整道重跑”，整页失败每页算 1 个）、GitHub Actions 汇总的跨片口径与去重。

## 验收

| 任务书 / 复审的规则 | 用例（`tests/unit/`） | 在 main 上 | 在 `c6767db` 上 |
| --- | --- | --- | --- |
| 一片崩在第 3 个文件、后面 40 个没开始：复跑，都过则通过；汇总里 1 个复跑才过、41 个没跑完 | `regress-rerun` “a page crashes in its 3rd step file, 40 after it not started…” | 败 | 败（汇总） |
| 三片各在步骤里崩一次：3 个，复跑 | “three pages crash once each in a step…” | 败 | 过 |
| 三片各在步骤外崩一次（无失败步骤）：3 页，整片复跑 | “three pages crash once each outside their steps…” | 败 | 过 |
| 6 个文件有失败步骤：不复跑，`note:` 分开写（另验 5 个就复跑） | “6 step files fail, the last one crashing its page…” | 败 | 过 |
| 整页检查失败、无失败步骤的崩溃：1 页，整片复跑 | “a check of the whole page fails, or the page ends with no failed step…” | 败 | 过 |
| 停在步骤之外、同页别处有失败步骤：两个都算，汇总都列为复跑才过 | “a page stops in a step file outside its steps…” | 败 | 败（汇总） |
| 12-12 Firefox 单跑 8 片：仍是 3 个，复跑 | “12-12, Firefox alone in 8 pages…”（2 个文件加 1 页） | 败 | 过 |
| 复审反例：4 个失败步骤文件加 4 页在步骤外崩：8 个，不复跑 | “4 step files fail and 4 pages crash outside their steps…” | 败 | 败（算 5，复跑后通过） |
| 复审反例：8 页都没有结果文件：8 个，不复跑 | “8 pages end with no result file…” | 败 | 败（算 1，整道复跑） |
| 复审反例：7 页控制台检查失败：7 个，不复跑 | “7 pages fail the console check…” | 过（旧口径 36 个也超上限） | 败（算 1，复跑） |
| `run.mjs` 自己的步骤失败照算一个文件，与整页失败的页并算 | “a failed step of run.mjs’s own counts as a file…” | 过* | 过* |
| 走真实的 `regress.ts` 主流程（替身 `run.mjs`）：复跑照常分片，汇总分两节 | “a browser lane end to end” 第 1 条 | 败 | 败（汇总） |
| `--no-rerun` 照旧 | 同上第 2 条 | 败（只因断言了 `stoppedIn`） | 过 |
| GitHub Actions 4 片合计同口径 | `regress-ci` “7: across 4 shards…” | 败 | 过 |
| 跨片恰好 5 个通过；整页失败每页算 1 个，`run.mjs` 不重复算 | `regress-ci` “8: exactly 5 across the shards…” | 败 | 败（3 页只算 1 个） |
| 跨片拼 `unfinished`、`stoppedIn`、`passedOnRerun` 去重 | `regress-ci` “3: passedOnRerun, unfinished and stoppedIn…” | 败 | 败 |

表里“在 main 上”“在 `c6767db` 上”是把 `failedFirst`、`pageWide` 的断言（`regress-rerun` 18 行、`regress-ci` 1 行；`failedFirst` 改了签名，旧代码上它们必然失败）
删掉后的结果，只看行为。带 * 的用例删掉后只剩构造，必然通过；不删时它在两处都失败。

- 核对的做法：从 `origin/main`（`7318eaa`）与 `c6767db` 各起一棵工作树，只换进新的两个测试文件：
  - 原样：main 52 个里 36 过 16 败；`c6767db` 52 个里 38 过 14 败。
  - 删掉上述断言：main 38 过 14 败；`c6767db` 44 过 8 败，8 个正是复审要改的：三个反例、跨片边界与页数、去重、汇总分两节（3 个）。
  - 新代码上删与不删都是 52 过 0 败。
- 变异核对（每次只改一处，跑这两个测试文件）：上限 `>` 改 `>=`（`rerun` 2 败、`mergeShards` 1 败）；整页失败每片只算 1 页（4 败）；
  `run.mjs` 随页又按文件算（7 败）；不记 `pageWide`（7 败）；汇总把没跑完的都算复跑才过（3 败）、把页停在其中的不算（1 败）；
  跨片不去重 `unfinished`/`stoppedIn`（2 败）、`passedOnRerun`（2 败）；`pageWide` 跨片去重（1 败）。
- 12-12 实例：工作站上的结果目录这里拿不到，用例照它的形状重建（8 片，两片崩在步骤里，一片在步骤外崩、整片没有失败步骤），
  算出 2 个文件加 1 页，共 3 个。原结果文件是旧代码写的，没有 `stoppedIn`、`pageWide`：两个崩溃文件有失败步骤，第三处是
  `run.mjs` 名下的一条崩溃，没有 `pageWide` 时按文件算 `run.mjs` 1 个，直接拿它算也是 3 个（照那次汇总拼的结果文件算出
  `{"files":["99-display-pdfcraft.mjs","99-display-shell-places.mjs","run.mjs"],"pages":0,"count":3}`）。工作站上核对：

  ```sh
  node --input-type=module -e "import fs from 'node:fs'; import { failedFirst } from './scripts/regress.ts';
  const r = JSON.parse(fs.readFileSync(process.argv[1], 'utf8')); console.log(failedFirst([r]))" <结果目录>/e2e.firefox.json
  ```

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

# 第一轮（c6767db）
$ node --test tests/unit/regress-rerun.test.ts tests/unit/regress-ci.test.ts
# tests 46  # pass 46  # fail 0
$ npm run regress -- full --lane unit
unit                      2100       0        1               5    113 s  ok (3 jobs)
result: passed

# 返工后
$ npm run typecheck                    → 退出码 0
$ node --test tests/unit/regress-rerun.test.ts tests/unit/regress-ci.test.ts
# tests 52  # pass 52  # fail 0
$ npm run regress -- full --lane unit
unit                      2106       0        1               5    112 s  ok (3 jobs)
result: passed
```

| | 改前（main） | 第一轮（`c6767db`） | 返工后 |
| --- | --- | --- | --- |
| `regress-rerun` + `regress-ci` | 37 过 0 败 | 46 过 0 败 | 52 过 0 败 |
| 新用例放在旧代码上（原样 / 删掉 `failedFirst`、`pageWide` 断言） | 36 过 16 败 / 38 过 14 败 | 38 过 14 败 / 44 过 8 败 | — |
| `full --lane unit` | 2091 过 0 败 1 跳过（5 组） | 2100 过 0 败 1 跳过（5 组） | 2106 过 0 败 1 跳过（5 组），没有复跑才过的 |

## 返工（复审一轮）

- **整页失败按页计**（原 `rerun-cap.questions.md` 唯一一问，结论按页计，文件已删）：第一轮几页整页失败都只算 `run.mjs` 1 个，
  上限对它们失效（复审的三个反例）。改法见“做了什么”的 `pageWide` 与 `failedFirst()`；复跑范围不变。
- **汇总不再把没跑完的文件算成复跑才过**：一页 43 个文件崩 1 次，第一轮打印 `passed when run again (42)`；现在是
  `passed when run again (1)` 与 `did not run to their end the first time, passed when run again (41)`，
  `result: passed, 1 passed only when run again, 41 did not run to their end the first time`。每周第三次“复跑才过”开修复任务的
  规则只数前一节（`testing.md` 已写）。钉死旧措辞的端到端用例一并改了。
- **排槽的假时钟用例**：推时钟的循环加了上界（1000 次，最长的槽 80 次），`runSlots` 不结束时用例失败，不再空转。
- **跨片**：补“恰好 5 个”的边界（`>=` 的变异现在会失败）；`unfinished`、`stoppedIn`、`passedOnRerun` 去重。
- **`stoppedIn` 的类型注释**写明复跑后取自第一次。
- **不用改的一处**：`run.mjs` 收尾步骤崩了之后又在步骤外抛，`started.slice(-1)` 会把已跑完的最后一个步骤文件记进 `stoppedIn`，
  多算 1 个。多算只会更早判失败、不会放过，按复审意见不改。

## 改了已有的测试

`regress-rerun.test.ts` 的 “regress:docker: e2e-noapps:chromium › runs on the first slot to be done…”（第一轮改，返工加上界）：

- 第一轮第一次跑 `full --lane unit` 时它败了一次，复跑才过（`result: passed, 1 passed only when run again`）。
- 原因：它用真定时器，按 5–80 ms 的先后判 `runSlots` 的排法，机器忙时进程停 40 ms 左右先后就乱。
  单跑 15 次 0 败；同一个文件 4 份并发跑 10 轮，main 上 40 次 1 败，加了新的端到端用例（多起几个进程）后 40 次 10 败。
- 改法：改成测试自己的时钟（`t.mock.timers`，仓库里另有 10 个测试文件这么用）：一毫秒一毫秒地推，推到 `runSlots` 结束，
  最多推 1000 次。时长与断言都没改，修后同样压法 40 次 0 败。
- 变异核对：把浮动的道改成等各槽都完了才跑，这个用例照样报错（`e2e-noapps:chromium` 排到 `e2e:chromium` 之后）。

其余改动的断言都是本分支第一轮加的用例；main 上已有用例的断言没改（`note:` 在只有文件时措辞照旧）。

## 没做的

- `AGENTS.md` 约束里“失败的测试文件自动复跑一次（≤5 个，`--no-rerun` 关）”：子会话不改，统筹合入时改。
- 第一轮 `7dedf4c` 推送后 GitHub Actions 跑了整套（改了 `regress-ci.ts`，它在 `CI_FILES` 里），7 个作业全过：

  ```
  typecheck                    1       0        0               0    3.1 s  ok
  unit                      2117       0        1               0    102 s  ok (3 jobs)
  integration               1882       0        5              12    350 s  ok (3 jobs, 4 shards)
  result: passed
  ```

  返工推送后的结果见下一节。

## 返工推送后的 GitHub Actions

`b489346` 的 regress 运行（改了 `regress-ci.ts`，跑整套）7 个作业全过，没有复跑才过的，summary 原样：

```
typecheck                    1       0        0               0    2.3 s  ok
unit                      2123       0        1               0     84 s  ok (3 jobs)
integration               1882       0        5              12    414 s  ok (3 jobs, 4 shards)
result: passed
```
