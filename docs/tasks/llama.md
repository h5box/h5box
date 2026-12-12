# llama.cpp（CPU + WebGPU）正式进盒

背景：12-12 用户定 llama.cpp + WebGPU 进 v0.11。摸底已完（[llama.md](../llama.md)：四合一 `llama.wasm` gzip 7.40 MiB，
CPU 可用，真显卡 WebGPU 预填充约 8 线程 CPU 的 13 倍），盒子一侧的 `libwebgpu` 缺口与 `mm.ts` 的 `pageUp` 都已在主干。
这一件把原型变成正式程序：能编、进默认程序包、命令能用、有回归。是 v0.11 的关键路径，12-16 晚前要能合。

## 先读

- `AGENTS.md`（整份）、`docs/tasks/README.md`、`docs/llama.md`（整份，尤其第 1、6 节）、`prototypes/llama/README.md`。
- `docs/toolchain.md`、`docs/third-party-programs.md`（程序包、许可与源码附件的规矩）、`tools/userland.mjs`、`tools/mkrootfs.mjs`。

## 分支与构建机

- 从 `origin/main` 开 `task/llama`，推到同名分支。代码在你的容器里改、提交、推送。
- 编译与回归只能在工作站（WSL）上跑：用 ssh 工具申请主机 `wsl-123`（会请用户批准一次；你没有 ssh 工具就写进提问停下）。
  工作站没有 GitHub 凭据，但能匿名拉公开仓库：`git fetch https://github.com/h5box/h5box task/llama`。
- 工作站上只用 `~/h5box-toolchain/w315-llama/`（新建）；摸底的产物在 `~/h5box-toolchain/w89-llama/`，只读、可复用。
  规矩见 `AGENTS.md`“项目记忆”的“环境”与 README 的“构建机”：吃多核的命令经 `~/h5box-toolchain/w11-regress/with-lock.mjs` 排队，
  只用 0–15 号核；容器名以 `h5box-` 开头；不用 sudo、不装包；不碰演示站；工作站上的 node 在 `~/h5box-toolchain/w11-regress/hnode/bin/`。
- 程序包都在 `~/h5box-toolchain/apps/`，现行回归默认包是 `apps-sc3r-office.tgz`。

## 要做

1. `tools/toolchain/build-llama.sh`：照 `prototypes/llama/` 的做法从钉死版本的上游源码编出四合一 `llama.wasm`
   （`llama-{cli,server,bench,perplexity}`），可重复（干净目录重编，sha256 一致）；原型里忽略 `SIGPIPE` 的那行补丁删掉（`32480ac` 已修）。
2. 登记进默认程序包：`tools/userland.mjs`、`tools/mkrootfs.mjs` 的 `CLI_ALIASES`（`llama-cli` 等指向 `llama`），桌面与 `agent.md` 若有程序清单一并更新。
   出新包 `~/h5box-toolchain/apps/apps-sc3s-llama.tgz`（`apps-sc3r-office.tgz` 加 llama 的文件，其余逐字节相同），附 `.files.txt` 与 `.sha256`。
3. 许可与源码附件照 `docs/third-party-programs.md`：llama.cpp（MIT）、OpenSSL 等的许可文本与清单；第三方源码与构建产物不进仓库。
4. 回归：
   - 集成测试：用一个许可宽松、几 MB 以内的小模型做夹具（照现有夹具的取法与校验），跑 `llama-cli` 生成几个 token、`llama-server` 起来回一次 `/v1/chat/completions`。
   - 端到端：无头浏览器里 WebGPU 没有 `shader-f16`，要证明自动退回 CPU 且能出结果。
   - 工作站跑 `regress.sh`，`H5BOX_APPS` 指新包，计划照 affected，过了再交。
5. `docs/llama.md` 从“摸底”改成手册口径（怎么用、限制、构建），已做完的待办删掉；`docs/status.md` 的 llama 一行同步。

## 验收

- 干净目录重编两次 `llama.wasm` 的 sha256 一致；体积与摸底的 24.88 MiB / gzip 7.40 MiB 对照。
- 新包与 `apps-sc3r-office.tgz` 的差异只有 llama 的文件（报告贴对比）。
- 工作站上 affected 回归通过，贴 `summary`；新测试单独跑 3 次都过。
- 报告附工作站产物的路径、大小、sha256。

## 不做

- WebGPU 解码瓶颈、超过 2 GiB 的模型、Portal 的 gzip、视觉输入（`libmtmd`）、4B 复测：都记在 `docs/llama.md` 的未解决项里，不在这一件做。
- 不改内核（`src/kernel/`、`src/runtime/`、`src/shared/`、`src/wasm/`）；查出非改不可的写进提问。不动 `.github/`、`tools/release/`。
