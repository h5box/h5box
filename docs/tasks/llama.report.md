# llama 报告（进行中）

分支 `task/llama`，从 `origin/main` `2213abb` 起。第一段（云端容器里能做的）已完；第二段（工作站编译、出包、回归）等批准使用工作站 `wsl-123`。

## 做了什么

| 提交 | 内容 |
| --- | --- |
| `a8ba049` | `tools/toolchain/build-llama.sh`：从钉死的源码编四合一 `llama.wasm`；补丁搬到 `tools/toolchain/patches/llama-wali.patch`（删 `SIGPIPE` 段，8 文件 +31/−18）；壳与 CMake 工具链文件搬到 `tools/toolchain/llama/`；原型里重复的构建脚本删掉 |
| `350c67c` | `tools/mkrootfs.mjs` 的 `CLI_ALIASES` 加 `llama-{cli,server,bench,perplexity}` → `llama`；`tools/userland.mjs` 的 agent 说明写上 llama.cpp；rootfs 测试 |
| `bd195be` | 夹具 `llama`（`stories260K.gguf`）；`tests/integration/llama.test.ts`；`tests/e2e/steps/74-llama.mjs` |
| `03c258d` | `docs/llama.md` 改成手册口径；`status.md`、`third-party-programs.md`、`toolchain.md` 同步 |

### 构建脚本要点

- llama.cpp：`git fetch --depth 1` 提交 `04a0341f…` 并核对 `rev-parse`（GitHub 的标签归档在这里 403，也不保证字节不变，提交即是钉）。
- 聊天网页：上游构建时会从 HF bucket 下 `dist.tar.gz`（只对同处下的 `.sha256` 核对、没有钉）。改为脚本自己下 `b13034` 的包、按 sha256 `099e4891…` 核对后放进 `ui/apps/chat/dist`（上游优先用它），并关 `LLAMA_USE_PREBUILT_UI`：取完源码后构建不联网。
- dawn-headers 包里没有许可文本：另按提交取 Dawn 的 `LICENSE`（sha256 `0493f897…`）。
- 可重复：`SOURCE_DATE_EPOCH` 取 llama.cpp 提交时间（OpenSSL 的 buildinf 带日期）；`-ffile-prefix-map` 把源码与脚本目录映成固定名（`GGML_ASSERT` 带 `__FILE__`）。两次重编一致与否待工作站验。
- 只链四合一 `llama.wasm`，不再拷出四个独立工具。

## 验收

| 条目 | 结果 |
| --- | --- |
| 干净目录重编两次 sha256 一致；体积对照 24.88 MiB / gzip 7.40 MiB | **未跑**：等工作站 |
| 新包 `apps-sc3s-llama.tgz` 与 `apps-sc3r-office.tgz` 只差 llama 的文件 | **未跑**：等工作站 |
| 工作站 affected 回归、新测试单独 3 次 | **未跑**：等工作站 |
| 工作站产物路径、大小、sha256 | 无 |

本容器里跑过的（不是验收项）：

```
$ node --test tests/integration/rootfs.test.ts（--test-name-pattern "llama|combined office"）
ok 2 - llama.cpp (llama.wasm): in the default image, its four tools links to it, any of their names selects it
# pass 2  # fail 0
$ 计划里的 6 个单元测试（dist-budget、regress-docker、regress、userland、wall-clock、wasi-bundle）
# tests 82  # pass 82  # fail 0
$ npm run typecheck        → 退出 0
$ node --test tests/integration/llama.test.ts   → 没有 llama.wasm，整组跳过（预期）
$ node tools/nodejs/fetch-fixtures.mjs llama    → 取到并核对 sha256
```

`npm run regress -- --plan --since origin/main`：改了 `mkrootfs.mjs`/`userland.mjs`，选中全部集成与两种浏览器的整套 e2e，另加 `e2e-noapps:chromium` 跑 `74-llama.mjs`。

## 第二段要做（工作站，`~/h5box-toolchain/w315-llama/`）

1. `git fetch https://github.com/h5box/h5box task/llama`；`tools/toolchain/run.sh tools/toolchain/build-llama.sh` 在两个干净目录各编一次，比 sha256；`prepare-wasm`（不加 `-O`）后记体积与 gzip。
2. 解 `apps-sc3r-office.tgz`，放进 `llama.wasm`，打 `apps-sc3s-llama.tgz`，附 `.files.txt`、`.sha256`，贴与旧包的差异。
3. `H5BOX_APPS` 指新包跑 `regress.sh`（affected），新测试单独跑 3 次。

## 与任务书不同的做法

- 任务书说“登记进 `tools/userland.mjs`”：`ON_DEMAND` 里加 `{ app: 'llama' }` 什么也不做（程序本来就和其他程序一样进 `/usr/bin`，链接由 `CLI_ALIASES` 建，两处都写会重复），所以只在 `userland.mjs` 的 agent 说明（`RUNTIMES`）里加一行。
- 桌面没有登记程序的清单（llama 不是图形程序），`docs/agent.md` 没有程序清单：都没改。
- `prototypes/llama/` 里与新脚本重复的构建脚本、补丁和壳删掉了，量数脚本留着；`third-party-programs.md` 里“原型补丁”那条随之去掉 llama。

## 拿不准的

- 夹具 `stories260K.gguf`：ggml-org 给 llama.cpp CI 用的模型（仓库已改名 `ggml-org/models-moved`，按提交 `499bc882` 钉地址），出自 karpathy 的 llama2.c tinyllamas（MIT）；HF 上那个仓库本身没写许可。
- 聊天网页预编包里打进了 npm 依赖（如 pdf.js，Apache-2.0），包里没有许可文本；脚本把上游 `ui/apps/chat/package.json` 放进 `licenses/` 当清单，是否够用请主会话定。
- `tools/release/`（`THIRD-PARTY.md.in` 等）按任务书不改：发版前要补 llama 的条目与 `LICENSES/` 目录，交主会话。
- 两份新测试在本容器没有 `llama.wasm` 跑不了：`llama-cli` 的 `-st -p … --simple-io` 输出形状、`llama-server` 在盒里的 `/health` 轮询都按上游源码写的，要等工作站实跑核对。
