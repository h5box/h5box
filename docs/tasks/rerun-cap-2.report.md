# rerun-cap-2 报告

任务书：[rerun-cap-2.md](rerun-cap-2.md)。五条都做了，每条一个新用例，在 main（69582b2a）上失败、改后通过。

## 分支

这个会话只能推 `task/rerun-cap`，所以没开 `task/rerun-cap-2`：先把 `task/rerun-cap` 快进到 `origin/main`（69582b2a），
再在上面做。分支头见给统筹的消息；合入时从 `task/rerun-cap` 取。

## 改了什么

- `scripts/regress.ts`
  - `failures` 新增 `page` 标记：整页的失败（`run.mjs` 名下的 `always` 检查、无失败步骤的崩溃），复跑后也带到
    `passedOnRerun` 里。`failedFirst()` 按这个标记不算文件，替掉原来按名字去 `pageWide` 里查。
  - `mergeRuns`：一页的 `always` 检查失败分两种。在其他步骤之前的是启动检查，在其后的是收尾检查。
    - 按页记进 `pageWide`：崩溃、启动检查失败，或收尾检查失败而这页没有失败步骤（第 1 条）。
    - 每页一条，写成 `run <页号>: <检查名; 检查名>`（第 3 条）。
    - 整页复跑照旧：只要有失败的 `always` 检查，就复跑这一片的全部文件。
  - `mergeRuns`：最后一个步骤文件的步骤之后还有 `run.mjs` 自己的步骤（含 skip 的）时，不记 `stoppedIn`（第 2 条）；
    最后那个文件照样进 `unfinished` 复跑（返工改回，见下）。
  - `summarize`：小节标题与 `result:` 行都改成 “may not have run to their end the first time”（第 4 条）。
- `scripts/regress-ci.ts` `mergeShards`：多于一片时，带 `page` 的失败（`failures`、`passedOnRerun`）与 `pageWide`
  前面加 `shard <片号>: `；计数仍用合并前、没加前缀的结果（第 5 条）。
- `docs/testing.md`：`pageWide` 的条目格式、`page` 标记、收尾步骤崩时不记 `stoppedIn`（最后那个文件照样复跑）、
  上限口径（哪些页按页算、“`run.mjs` 只在它自己的非 `always` 步骤失败时算一个文件”）、小节标题、CI 片号；
  门槛处理原则写明“页里带 `run.mjs` 时”才复跑它自己的步骤；Firefox 崩溃条照新口径改，补上启动检查失败也按页算。

上限数值（5）、“每页算 1”的总口径、`run.mjs`、`.github/`、`tools/release/` 都没动。

## 每条的用例与在 main 上的结果

用例都在 `tests/unit/regress-rerun.test.ts` 的上限 `describe` 里，第 5 条在 `tests/unit/regress-ci.test.ts`。

| 条 | 用例 | main 69582b2a | 改后 |
| --- | --- | --- | --- |
| 1 | `1: a page with a failed step whose console check fails too counts its failed file, not the page: three such pages run again` | 失败：`counted` 的 `pages` 为 3（期望 0），三页算 6、不复跑 | 过 |
| 2 | `2: a page that dies in run.mjs’s steps after its step files did not stop in the last of them; it runs again all the same` | 失败：`stoppedIn` 为 `['s02.mjs']`（期望无） | 过 |
| 3 | `3: a page whose two checks fail is one entry with its number, counted once; pages with the same check stay apart` | 失败：`files` 为 `['run.mjs']`（期望 `[]`），第二个检查又按文件算了一次 | 过 |
| 4 | `4: a page whose console check failed ran its files to their end: the summary says they may not have` | 失败：标题仍是 “did not run to their end” | 过 |
| 5 | `9: a failure of a whole page says its shard: each shard numbers its pages from 1` | 失败：名字没有 `shard <n>: ` | 过 |

各用例的反向守卫：

- 第 1 条：启动检查失败、5 个文件跟着失败的页，仍算 1 页 + 5 个文件。
- 第 2 条：
  - 收尾步骤被 skip 的页（这页没有 `run.mjs` 文件）同样不记 `stoppedIn`。
  - 两种页都把最后那个文件记进 `unfinished`。
  - 已有的“页停在第 3 个步骤文件”“停在步骤外”两例照旧记 `stoppedIn`。
  - 返工加的 `2: a step file on whose page run.mjs’s steps after the step files die every time fails the lane`
    （复审的两个反例，见下）。
- 第 3 条：三页里第 1、3 页失败，记两条，算 2 页。
- 第 5 条：只有一片时不加前缀。

两个用例文件在 main 上一共 59 个用例，49 过、10 败。败的除上面 5 个新用例，另外 5 个是改了期望的已有用例。
返工加的两个用例在 main 上都过，因为 main 照样复跑最后那个文件、也有启动检查：

- 反例那条钉住返工前（86315f4）的漏洞：在 86315f4 上两种页都判过，改后判败。
- 启动检查那条钉住 `run.mjs` 的写法。

改了期望的已有用例：

- 第 4 条改了措辞，涉及三例：
  - `a page crashes in its 3rd step file…`
  - `a page stops in a step file outside…`
  - 浏览器端到端那例 `each page crashes in its 3rd step file…`
- `7 pages fail the console check`：第 3 条把 `pageWide` 改成带页号，7 条不再同名。
- CI 用例 8：
  - 手造的崩溃失败补上 `page` 标记，这是 `mergeRuns` 现在产出的形状。
  - 期望的 `pageWide` 加上片号：`shard 4: …`、`shard 5: …`（第 5 条）。

没有删、跳过或放宽已有用例；上面改的都是这五条要改的输出本身。

## 变异检查

在返工后的代码上逐个注入变异，跑两个用例文件（基线 59 过），每个都至少有用例失败，跑完逐个还原：

| 变异 | 失败的用例数 |
| --- | --- |
| 第 1 条：有失败步骤也按页算 | 1 |
| 第 1 条：启动检查不特殊处理 | 1 |
| 第 2 条：去掉“已过步骤文件”的判断 | 1 |
| 第 2 条：skip 的收尾步骤不算 | 1 |
| 第 2 条：最后那个文件不复跑（返工前的写法） | 2 |
| 第 3 条：条目不带页号 | 3 |
| 第 3 条：只记第一个检查 | 1 |
| 第 3 条：整页的失败照样按文件算 | 9 |
| 第 3 条：检查不打 `page` 标记 | 4 |
| 复跑时丢掉 `page` 标记 | 1 |
| 第 4 条：用回旧标题 | 3 |
| 第 5 条：不加片号 | 2 |

## 与任务书的出入（请统筹看）

1. **分支**：在 `task/rerun-cap` 上，不是 `task/rerun-cap-2`，原因见上。
2. **第 1 条的“失败的步骤文件”**：按“这页有失败的非 `always` 步骤”判，`run.mjs` 自己的非 `always` 步骤失败也算。
   这时那一步按文件算 `run.mjs`，不另加 1 页。
3. **启动检查**：指记录在这页其他（非 `always`）步骤之前的 `always` 检查；一页只有 `always` 步骤时也算启动检查。
   这样不用写死检查名，`run.mjs` 改名或加检查也不用跟着改。前提（`run.mjs` 第一个 `await step` 是 `always` 的启动检查）
   由用例 `run.mjs: its first step is an always check, the start of a page` 钉住，与 `LAST_CHECK` 那条一样读源码。
4. **第 2 条只改 `stoppedIn`**：最后那个文件不算停在其中、不计数，但照样进 `unfinished` 复跑。页里带 `run.mjs` 时，
   收尾步骤随 `run.mjs` 复跑。偶发时它列在 “may not have run to their end”。
5. **旧结果文件**：改动前写的结果文件没有 `page` 标记，用 `failedFirst()` 重算时，其中的整页失败会把 `run.mjs`
   多算 1 个文件（一道里最多多 1 个：`run.mjs` 只算一次）。新跑的结果不受影响；12-12 那份真实结果文件里有整页失败的话，
   重算会比 3 多 1。

## 返工（复审一轮）

- **M1**：86315f4 让最后那个文件也不进 `unfinished`，结果每次都会发生的收尾崩溃复跑不到、判过。现在 `unfinished` 照样收
  最后那个文件（`started.slice(-1)`），`stoppedIn` 仍不记。计数不变：带 `run.mjs` 的页算 1（`run.mjs`），main 算 2。
  - 用例 2 的 `unfinished` 断言改成 `[run.mjs, s02.mjs]`，不带 `run.mjs` 的那页断言 `['s02.mjs']`。
  - 新用例收复审的两个反例：
    - 页 `[run.mjs, s01, s02, s03]`，s03 在页上就让收尾步骤崩：复跑 `[run.mjs, s03]`。
    - 不带 `run.mjs` 的页，s02 偶发败一次、s05 在页上就让页死在收尾：复跑 `[s02, s05]`。
    - 两种页在 86315f4 上都判过（`true !== false`），改后都判败。
  - 为此 `lane()` 加了可选的 `then`，用来改写每页。
- **L2**：`docs/testing.md` 门槛处理原则写明“页里带 `run.mjs` 时”才复跑它自己的步骤；Firefox 崩溃条补上启动检查
  失败也按页算；报告上面第 4 条同样写明前提。
- **L3**：加用例钉住“`run.mjs` 第一个 `await step` 是 `always` 的启动检查”。
- **L1（已知，不改）**：页里的步骤文件一步都没记（都在步骤外抛错或没有步骤）就死在收尾时，找不到最后一个步骤文件的步骤，
  照旧记 `stoppedIn`。这和 main 的行为相同，不更差。

## 验收

| 命令 | main 69582b2a | 改后 |
| --- | --- | --- |
| `node --test tests/unit/regress-rerun.test.ts tests/unit/regress-ci.test.ts` | 52 过 / 0 败（新用例放上去：59 个，49 过、10 败） | 59 过 / 0 败 |
| `npm run typecheck` | — | 退出 0 |
| `npm run regress -- full --lane unit` | — | `result: passed`，2114 过、0 败、1 跳过（另 5 组按缺包跳过），96 s |

浏览器道没在这里跑（容器里没有程序包），按任务书由统筹在工作站实跑。
GitHub Actions `regress`（返工前 86315f4，改了 `regress-ci.ts`，跑整套）：全绿，`result: passed`；typecheck 1/0，
unit 2129/0（1 跳过），integration 1882/0（5 跳过、12 组跳过，4 片），没有复跑。返工后的见下。
返工后（2a0c2b6）：全绿，`result: passed`；typecheck 1/0，unit 2131/0（1 跳过），integration 1882/0（4 片），没有复跑。
