# 回归搬上 GitHub Actions（第一段：类型检查、单测、集成）

背景：回归是现在开发最慢的一环。所有车道都排工作站一个队列，一次整套约 21 分钟，偶发吃掉三成多机时。
公开仓库用 GitHub 自带的机器不限时长、能同时跑多个作业：让每个分支推上去自己跑门槛，不再排队。
这一段只搬 typecheck、unit、integration，跑通、量完再定第二段（浏览器道）。

## 先读

- `AGENTS.md`（整份）、`docs/tasks/README.md`、`docs/testing.md`（整份）。
- `scripts/regress.ts`、`scripts/regress-plan.ts` 的文件头与选项。
- `.github/workflows/bench.yml` 与 `bench/ci/fetch-apps.mjs`：程序包怎么从 release 取、怎么验、`node.jsexe` 怎么重编。

## 分支

从 `origin/coord/v011` 开 `task/ci-actions`（这份任务书在那里），推到同名分支。

## 要做

1. 新建 `.github/workflows/regress.yml`（本任务准许新建这一个文件；`.github/` 下别的不动）：
   - 触发：推到 `task/**`、`claude/**`、`coord/**`、`main`；另有 `workflow_dispatch`，可选 `full`。
   - 计划：先一个作业算计划（`npm run regress -- --plan --json`；分支上是对 `origin/main` 的 affected，`main` 与手动 `full` 跑整套），
     后续作业照计划跑（`--plan-file`），计划里没有的道不起作业。
   - typecheck 与 unit 一个作业；integration 按文件切成多片并行（先取 4 片，按历史时长均分，没有历史就按文件名）。
   - 程序包照 bench 的做法：从 v0.10.0 release 取 `h5box-apps-0.10.0.tar.gz`，验 sha256，重编 `node.jsexe`（v0.11 起首行 `//h5box:jsexe 2`），
     用 `actions/cache` 缓存；`node_modules/.cache` 的夹具同样缓存。
   - 最后一个作业把各片的结果文件合起来跑 `npm run regress -- summary`，结论写进 Job Summary，有失败整个运行就失败；
     结果文件作为 artifact 留 14 天。
   - 安全：`permissions: contents: read`；不用任何 secrets；不用 `pull_request_target`；同一分支新推送取消旧运行（`concurrency`）；
     每个作业设 `timeout-minutes`；日志里不出现密钥、个人信息、主机名。
2. 切片要改 `scripts/regress.ts` 时（比如加“只跑第 i 片，共 n 片”），改动要小、带单测、不重构。
   另一个任务 `regress-rerun` 同时在改它（失败复跑与汇总）：你不动跑测试、判结果、汇总那部分。
3. CI 上跑不了的测试（要工具链镜像或工作站的东西）：不删、不跳；查清是哪些、为什么，用现有机制或一个明确的清单标成
   “只在工作站跑”，清单写进 `docs/testing.md`，CI 的 Job Summary 列出这次没跑的。

## 验收

- 在自己分支上推送触发，至少完整跑 3 次。报告列每次各作业耗时、墙钟总时长、测试数、失败及原因（偶发与否）。
- 报告附 CI 上每个测试文件的结果（通过、失败、没跑），统筹拿去和工作站整套对。
- 墙钟目标：typecheck、unit、integration 合起来 15 分钟以内（`wheels.test.ts` 单文件约 10 分钟，是下限；拆它不在本段）。
- 本地跑过改到的单测；`npm run regress -- --plan` 照常。

## 不做

- 浏览器道。报告里写第二段的建议：用哪个镜像（`tests/e2e/Dockerfile` 或 Playwright 官方镜像）、各道切几片、推算多久。
- 不改 `tests/` 下已有的测试，不改 `src/`；不动 `bench.yml`、`arm64-order.yml`；不建 PR。

## 推不上去时

推送若因 workflow 权限被拒：把文件挪到 `docs/tasks/ci-actions.regress.yml`（不在 `.github/` 下）推上来，
报告写清被拒的原样信息，统筹换路推。能在本地验的（计划、切片、汇总）照样验完。
