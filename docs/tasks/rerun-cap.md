# 复跑的 5 个上限只数真失败的文件

背景：12-12 合入的“失败的测试文件自动复跑一次”（`scripts/regress.ts` 的 `rerun`、`mergeRuns`、`mergeRerun`，
规则见 `docs/testing.md`“门槛处理原则”）把浏览器一页崩溃后**没开始的**步骤文件（`unfinished`）也算进了 5 个的上限。
Firefox 的内容进程偶发崩溃（缺口 9）一崩就是一片里后面几十个文件，于是总超上限、不复跑、整道判失败，要人手整道重跑：

- 12-12 工作站 `full`：Firefox 一片在 `42-portal-routing` 崩，50 个文件，没复跑。
- 12-12 llama 分支的 affected：Firefox 三片各崩一次（`77-rust`、`78-dl`、`45-python`），145 过 9 败，手动重跑这道 530 过 0 败。
- 12-12 llama 返工只跑 Firefox 一道（8 片）：3 片崩在 `99-display-pdfcraft`、`99-display-shell-places`、`55-nodejs-tls`，
  报“16 files failed, more than 5: none ran again”，其中真失败 3 个、其余是没开始的。拿它的结果目录当实例核对。

## 先读

- `AGENTS.md`（整份）、`docs/tasks/README.md`、`docs/testing.md`“门槛处理原则”“结果文件”两节。
- `scripts/regress.ts` 的 `mergeRuns`、`rerun`、`mergeRerun`；`scripts/regress-ci.ts` 的 `mergeShards`（GitHub Actions 上按整道算上限）；
  `tests/unit/regress-rerun.test.ts`、`tests/unit/regress-ci.test.ts`。

## 分支

从 `origin/main` 开 `task/rerun-cap`，推到同名分支。不需要构建机，统筹合入前在工作站实跑。

## 要做

1. 上限只数**第一次真失败的文件**：有失败用例或失败步骤的文件，加上一页停在其中的那个文件（崩在它里面，算 1 个）。
   没开始的文件（`unfinished` 里除去停在其中的那个）和 `run.mjs` 自身的收尾步骤不计数，但照样随失败文件一起复跑。
   整页检查（`always`）失败或无失败步骤的崩溃（现在复跑整片）：记 1 个真失败，整片照样复跑。
2. 真失败的文件 ≤ 5 个时复跑（失败的 + 没跑完的，复跑照常分片）；超过 5 个照旧不复跑、判失败，`note:` 里分开写真失败几个、没跑到几个。
3. `regress-ci.ts` 的 `mergeShards` 按同一口径跨片合计（节点道没有 `unfinished`，口径不变）。把“真失败的文件”的算法放在一处（导出给两边用），不两处各写一份。
4. `summary` 的 `note:` 与 `docs/testing.md` 两节按新口径改；Firefox 崩溃一条里“须整道重跑”的说法同步。

## 验收

- 单测：每条新规则一个用例，在现在的 `regress.ts`/`regress-ci.ts` 上必须失败。至少覆盖：
  一片崩在第 3 个文件、后面 40 个没开始 → 复跑、复跑都过则这道通过且 `passedOnRerun` 列出复跑才过的；
  三片各崩一次 → 3 个真失败、复跑；6 个文件有失败步骤 → 不复跑；整页检查失败 → 整片复跑；
  `--no-rerun` 照旧；GitHub Actions 上 4 片合计同口径。
- `npm run typecheck`、`npm run regress -- unit` 全过；报告附命令与原样输出的关键行。

## 不做

- 不改复跑次数（仍是一次）、不改分片与排程、不碰浏览器步骤与内核；不改 `.github/`。
