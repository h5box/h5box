# 回归：失败的测试文件自动复跑一次

背景：12-12 用户定。工作站 12-09～12-12 的 15 次整套只有 3 次一次通过，偶发吃掉 35–39% 的回归机时；
现行规矩“失败不自动重试”让挂一条已知偶发也要重跑整道。

## 先读

- `AGENTS.md`（整份）、`docs/tasks/README.md`、`docs/testing.md`（整份，尤其“门槛处理原则”与已知偶发清单）。
- `scripts/regress.ts`（跑道、写结果文件、`summary`）、`tests/e2e/run.mjs`（浏览器道怎么跑步骤文件）、
  `scripts/regress-docker.ts`（`LAYOUT` 与槽）、`tests/unit/regress.test.ts`。

## 分支

从 `origin/coord/v011` 开 `task/regress-rerun`（这份任务书在那里），推到同名分支。

## 要做

1. `npm run regress`（本地与 `regress-docker` 都经它）：一道跑完后，这道里失败的测试文件
   （unit、integration 的 `.test.ts`，浏览器道的步骤文件）自动单独复跑一次：
   - 复跑通过：这道不算失败；结果文件里这个文件标成“复跑才过”，留第一次的失败信息；`summary` 单列“复跑才过”一节并计数。
   - 复跑仍失败：照旧算失败，两次的失败信息都留。
   - 一道里第一次就失败的文件超过 5 个：不复跑，直接判失败（多半是真坏了，复跑只拖时间）。
   - `--no-rerun` 关掉复跑（查偶发、做对照时用）。
   - 只记录的道（WebKit）同样复跑，仍只记录。
2. `docs/testing.md`“门槛处理原则”改成新规则：失败自动复跑一次；复跑才过的照常合入，但记在结果文件与 `summary` 里；
   同一条在 `main` 上一周内第三次“复跑才过”，统筹开任务修它。删掉“失败不自动重试”和与它矛盾的旧说法，已知偶发清单的用法相应改。
3. `scripts/regress-docker.ts`：整套里 `e2e-noapps:chromium` 只有 1 片、排在 Chromium 之后，尾部约 300 s 只剩它在跑，
   16 核几乎闲着。把它切成 2 片，放进最先空出的槽。云端量不了：改完写清改法与推算的墙钟，工作站由统筹实测。

## 验收

- 单测覆盖：复跑通过、复跑仍失败、超过 5 个不复跑、`--no-rerun`、`summary` 的“复跑才过”计数与退出码、noapps 的新排法。
- 真跑一次：在你的容器里放一个第一次失败、第二次通过的临时测试文件（用标记文件实现，跑完删掉，不提交），
  跑 unit 道，报告贴 `summary` 的原样输出；再加 `--no-rerun` 跑一次对照。
- 云端能跑的道（typecheck、unit，及 integration 的一次 affected 计划）照常过。

## 不做

- 不改 `tests/` 下已有的测试本身（只加你的新单测），不改 `src/`，不动 `.github/`。
- 另一个任务 `ci-actions` 同时在改 `scripts/regress.ts`（加切片选项）：你只动复跑与汇总相关的部分，不重构、不挪别的代码。
