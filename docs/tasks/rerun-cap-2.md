# 复跑计数的余项：一页的同一失败不重复算，收尾崩溃不误记

背景：`task/rerun-cap` 已于 12-12 合入（`failedFirst()`：真失败的文件加整页失败的页数，≤5 个才复跑；汇总分“复跑才过”与“没跑完”两节）。
复审（最高档）判可合，留下下面几条。都只是多算或归错节：每次都失败的测试不会判成通过，也不会复跑两次。改的时候守住这两点。

## 先读

- `AGENTS.md`（整份）、`docs/tasks/README.md`、`docs/testing.md`“门槛处理原则”“结果文件”两节。
- `scripts/regress.ts` 的 `mergeRuns`、`failedFirst`、`rerun`、`mergeRerun` 与汇总；`scripts/regress-ci.ts` 的 `mergeShards`；
  `tests/unit/regress-rerun.test.ts`、`tests/unit/regress-ci.test.ts`。

## 分支

从 `origin/main` 开 `task/rerun-cap-2`，推到同名分支。不需要构建机；统筹合入前在工作站实跑浏览器道。

## 要做

1. **一页里步骤失败、整页检查也失败时，这页只算它的失败文件**（复审 M1）。现在一页里有失败步骤、同时控制台检查（`LAST_CHECK`）
   也失败，会算“文件 + 页”两个；三页这样就是 6、不复跑（改动前是 4、会复跑；46a81965 的 WebKit 50-nodejs、60-vite 就是这种）。
   整页检查失败的页，只在这页没有失败的步骤文件时才按页算 1。启动检查失败、整页步骤跟着失败的那种（1 页 + 5 个文件）照现状。
2. **页死在 `run.mjs` 收尾步骤时，不把最后一个跑完的步骤文件记成停在其中**（复审 M2）。步骤文件全过，收尾步骤崩
   （Target crashed），随后在步骤外抛错，现在 `stoppedIn` 记了最后一个步骤文件，汇总把它列进“复跑才过”，每周规则会误算它。
   判定：最后一个步骤文件的步骤之后还有 `run.mjs` 自己的步骤（含 skip 的），就不记 `stoppedIn`。
3. **一页的整页失败按页记一条**（复审 L1）。现在只记一页第一个失败的 `always` 检查名，两个都失败时其中一个又按文件算了一次；
   几页的名字相同时还会互相盖掉。改成每页一条（带页号），`docs/testing.md` 里“它自己的非 `always` 步骤失败才算一个文件”照实写。
4. **汇总的小节标题照实**（复审 L2）：“没跑完”那节里有的文件其实跑完了（控制台检查失败的页、步骤外崩溃前已完的文件）；
   标题与 `note:` 一样写“可能没跑完”。
5. **CI 合并后整页失败带上是哪一片**（复审 L3）：现在每片都叫 `run 1: exited with 1 and no failed step`，汇总里重复几行看不出来源。

每条一个用例，在现在的 main 上必须失败、改后通过；报告列出每条用例在 main 上的结果。

## 验收

- `node --test tests/unit/regress-rerun.test.ts tests/unit/regress-ci.test.ts` 与 `npm run typecheck` 过；`npm run regress -- full --lane unit` 过。

## 不做

- 不改上限的数值（5）与“每页算 1”的总口径；不动 `tests/e2e/run.mjs` 的行为；不碰 `.github/`、`tools/release/`。
