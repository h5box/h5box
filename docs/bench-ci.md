# 公开性能基准 CI（`bench-ci`）

本文说明 h5box 公开性能基准流水线的测试内容、运行与对齐方法、统计口径、零门槛复现步骤，以及如何验证每份结果 JSON 的密码学来源证明。

- **公开看板**：<https://bench.h5box.dev/>
- **工作流**：`.github/workflows/bench.yml`
- **驱动与发布脚本**：`bench/ci/`（`fetch-apps.mjs`、`run-ci.mjs`、`arm64-order.mjs`、`arm64-wasm.mjs`、`arm64-mips.mjs`、`node-bench.mjs`、`stats.mjs`、`workloads.mjs`、`publish.mjs`）
- **静态看板源码**：`bench/site/`（发布时同步至 `gh-pages` 孤儿分支）
- **本地跨运行时套件**：见 [bench/README.md](../bench/README.md)（`bench/run.mjs` 保持向后兼容，供研发在本地对比更多运行时）

## 1. 定位与原则

- **公开公证，不做合入门槛**：不配置 `pull_request` 触发，也不作为合入 `main` 的必过检查（日常与发版回归门槛仍由 [testing.md](testing.md) 的 `npm run regress` 承担）。
- **全部跑在 GitHub 免费公共跑机**：主榜使用标准 `ubuntu-24.04`（4 vCPU / 16 GiB RAM）；并行实验性 ARM64 翻译任务使用标准 `ubuntu-24.04-arm`（公开仓库免费，4 vCPU / 16 GiB RAM / 14 GiB SSD；私有仓库为 2 vCPU / 8 GiB 并计分钟数，因此定时任务对私有仓库自动跳过）。不使用大号跑机、付费跑机、macOS、自托管跑机或私有镜像，公开仓库零费用。
- **只与同机原生 Linux 对照**：不引入任何第三方沙箱对比，聚焦“同一台 Linux 机器上，h5box 相当于原生 Linux 的几成 / 慢多少倍”。
- **快项与慢项同页呈现**：纯 Wasm 计算、桌面首屏与高频进程创建、`fork`、单字节系统调用、跨 Worker 管道同页如实披露，绝不因分数不好看静默重跑。
- **主榜与实验性并行轨**：默认公开主榜与 README 徽章仅反映 x86 `ubuntu-24.04` 上的 **Chromium Wasm 路径 + 同机原生 Linux**；`ubuntu-24.04-arm` 上的 **ARM64 翻译（实验性）** 在独立并行 Job 中运行并展示在看板独立章节，失败不阻断主榜发布。数据结构、历史索引（`data/history.json`）、发布脚本与选择器亦预留第 4 阶段（并行接入 **Firefox**）接口。

## 2. 测什么（7 大类，47 个工作负载条目 / 52 项指标）

| 类别 | 条目数 / 指标数 | 内容 | 原生对照 |
| --- | --- | --- | --- |
| **1. 启动到 Shell**（`startup`） | 3 / 6（冷+热） | `boot-ready`（最小 `boot()`）、`boot-first-exec`（`echo hi`）、`boot-shell-prompt`（`dev.html` 出提示符），另记网络传输字节与请求数 | 无（浏览器独有） |
| **2. 桌面首屏**（`desktop`） | 2 / 4（冷+热） | `desktop-ready`（`dataset.state === 'ready'`）、`desktop-splash-gone`（遮罩淡出移除），另记传输字节与 `.h5img` Range 请求数 | 无（浏览器独有） |
| **3. 纯计算核**（`kernels`） | 8 / 8 | `bench/c/kernels.c` 全部 8 项：`nbody`、`fannkuch`、`sha256`、`trees`、`mandel`、`qsort`、`words`、`memops`（直接校验确定性 64 位校验和） | 有（同版 `zig cc` 编为静态 x86_64 musl ELF） |
| **4. 常见 CLI 与 Git**（`tools`） | 10 / 10 | `gzip`、`xz`、`zstd`、`sort`、`sha256`（64 MiB）、`awk`（300 万循环）、`awk-fields`（200 万行）、`sed`、`grep`（5× 扫描 15 MB）、`git-workflow`（400 文件 5 提交确定性仓 `status`×20 + `diff` + `log`） | 有（原生 GNU coreutils + 显式 `gawk` + `zstd` + `git`） |
| **5. 内核路径**（`kernel`） | 10 / 10 | `spawn-300`、`fork-300`、`pipe-256m`、`write-256m`、`read-256m`（后三项同报 MiB/s）、`files-2000`、`stat-10000`、`rm-2000`、`read-lines`（2 万行单字节读）、`bash-loop-100k` | 有（原生临时目录强制走 `/dev/shm` tmpfs） |
| **6. Python 3.14**（`python`） | 9 / 9 | `py-start`（5× `python3 -c pass`）、`py-start-site`（5× 导入标准库）、`bench/py/bench.py` 7 项（`nbody`、`fannkuch`、`json`、`regex`、`words`、`sqlite`、`bigint`） | 有（`uv` 拉取同版 CPython 3.14.10 纯标准库） |
| **7. Node.js 与前端/TS 编译**（`nodejs`，*实验性*） | 5 / 5 | `node-start`（5× `node -e`）、`node-require-100`（5× 加载 100 模块树）、`node-cpu`（素数 + JSON）、`vite-build`（`tests/fixtures/vite` Vite 8 / Rolldown 打包）、`tsc-build`（TypeScript 6.0.3 24 模块严格编译） | 有（同机原生 Node 运行相同脚本与锁死夹具，校验产出逐字节一致） |

### ARM64 翻译并行轨（*实验性*，4 大类 36 项 + 同机 Wasm 列 + 翻译吞吐 + 多线程内存序）

在 `ubuntu-24.04-arm` 上与 `bench-chromium` **并行**运行的 `bench-arm64` Job，复用 `bench/ci/run-ci.mjs --mode arm64` 与 AB/BA 交替配对驱动：

| 类别 | 条目数 | 内容 | 原生对照（同机 ARM64 Linux） |
| --- | ---: | --- | --- |
| **1. 纯计算核**（`kernels`） | 8 | `bench/c/kernels.c` 全部 8 项，同版 `zig cc` 编为静态 `aarch64-linux-musl` ELF | 有（直接运行同一份静态 `aarch64-linux-musl` ELF） |
| **2. 常见 CLI**（`tools`） | 9 | `gzip`、`xz`、`zstd`、`sort`、`sha256`、`awk`、`awk-fields`、`sed`、`grep`（均来自 `bench/prepare.sh` 钉 SHA 的 Debian 13 `arm64` 包）；`git-workflow` 因钉定包不含 `aarch64` `git` 及其依赖链而显式跳过，不回退至 Wasm `git` | 有（直接运行同一批 `a64root` Debian 13 `arm64` 二进制；非 glibc 共享库走独立 `LD_LIBRARY_PATH`，避开与 Ubuntu 24.04 `libc6` 冲突，零包装脚本开销） |
| **3. 内核路径**（`kernel`） | 10 | `spawn-300`、`fork-300`、`pipe-256m`、`write-256m`、`read-256m`、`files-2000`、`stat-10000`、`rm-2000`、`read-lines`、`bash-loop-100k` | 有（同一批 Debian 13 `arm64` `bash` + `coreutils`，临时目录强制 `/dev/shm` tmpfs） |
| **4. Python 3.14**（`python`） | 9 | `py-start`、`py-start-site` + `bench/py/bench.py` 7 项 | 有（同版 `cpython-3.14.10-linux-aarch64-gnu` 纯标准库） |
| **纯计算核 · 同机 Wasm 列**（`wasmKernels`） | 8 | 同一 `bench/c/kernels.c` 编为 `wasm32-wasi`，在同一台 ARM 跑机的 Chromium 内按 x86 主榜方式（`boot({ rootfs: '/rootfs.h5img' })` 后 `kernels.wasm all`）运行 | 有（与同机原生 `aarch64-linux-musl` ELF 重新 AB/BA 交替配对；只用本跑机的数，不取 x86 Job 的结果拼接） |
| **翻译执行吞吐**（`translationMips`） | 3 | `tests/programs/arm64/bin` 的 `compute`、`neon`、`float` 夹具在 Chromium 内单线程反复跑到 `exit(0)` 的稳态 MIPS | 无（报客户指令吞吐，不与原生比） |
| **多线程内存序验证**（`smp order`） | 45 轮 | `tests/programs/arm64/bin/smp order`：Node 宿主解释 + 翻译各 20 轮（同 `.github/workflows/arm64-order.yml`）+ Chromium 翻译 5 轮，每轮各 20 万次 SB / SB+DMB / MP / MP+DMB 与 4 线程 musl 自旋锁（期望 80,000） | 仅验证架构禁止结果计数，不计入速度汇总 |

- **为何标为“实验性”且独立展示**：
  1. `boot({ arm64: true })` 默认关闭，定位为兼容现成 Linux AArch64 二进制的翻译路径，与 h5box 默认无 CPU 模拟的 Wasm 直跑主路径不同；
  2. 依赖外部发行版钉 SHA 包（`bench/prepare.sh`），且翻译器限定 ARMv8.0 子集（不暴露 SHA2/AES 加密扩展，影响 `sha256sum` 对比；Linux arm64 上 V8 亦无 Wasm trap 查界优化）；
  3. 因此在看板单独列为“ARM64 翻译（实验性）”一节，不计入主榜与 README 徽章；其任务失败也不阻断 x86 主榜发布（仅在当次运行标注 ARM64 失败）。
- **同机三路对照**：看板 ARM64 计算核表按“原生 ARM64 / h5box Wasm / h5box ARM64”三列并排，顶部副标题为“同机三路对照：默认 Wasm 直跑接近原生，ARM64 动态翻译用于免重编运行现成 Linux 二进制”。Wasm 列的对原生占比来自本跑机上与原生的配对比值（`wasmKernels.summary.geomeanPctOfNative`）。
- **MIPS 口径**：指令数取翻译核心自身的计数器（`src/arm64/core.ts` 的 `coreInterpreter()` 按核心 `CPU_ICOUNT` 累加到 `cpu.count`，翻译执行占比取 `CPU_TRANSLATED`），每个夹具先以纯解释跑一轮得到每轮指令数，翻译后每一轮都须与之逐条相等且以 `exit(0)` 结束，否则整份结果报错、不出数。生产引擎设置（门槛 `HOT`、每次 `run()` 预算 65,536 条），同一线程保留已翻译代码、每轮重载镜像（计入计时），预热到整轮不再编译后取 7 段 ≥150 ms 样本的中位数（`bench/ci/arm64-mips-harness.mjs`）。
- **ARM 宿主内存序检查的意义**：x86 宿主的 TSO 强内存模型会掩盖消息传递（MP）类弱序重排，只有在真实 ARM64 宿主上才能同时实测 SB、SB+DMB、MP、MP+DMB 与自旋锁。结果 JSON 如实写入每宿主/每引擎的通过轮数与禁止结果计数，并在页面显式展示；测出禁止结果时不重试、不隐藏。

### 明确不纳入的项与原因

- **WebKit**：Playwright 在 Linux 上运行的是 GTK/WPE + JSC 构建，并非真 macOS/iOS Safari，且其单页共享内存按最大值计额度的机制易在高频进程测试中触发 `ENOMEM`，公开数字易误导读者。
- **OpenGL ES / WebGPU 渲染帧率**：GitHub 免费公共跑机无物理 GPU，仅能走 SwiftShader 软件光栅化，无法反映真实硬件图形体验。
- **联网 `npm install`**：受外部 registry 延迟影响不可复现；第 7 类使用仓库锁死版本的离线夹具（`tests/fixtures/vite`、`tests/fixtures/standins`）。

## 3. 怎么测（触发、对齐、程序包校验与权限）

### 触发与并发

- **发版触发**（`release: types: [published]`）：检出对应版本提交，跑完自动发布至 `gh-pages`，并在历史曲线上以橙环与版本标签高亮。
- **每周定时**（`schedule: '0 3 * * 1'`，周一 03:00 UTC）：持续记录 `main` 演进趋势。*注意*：GitHub 对连续 60 天无提交活动的仓库会自动暂停定时工作流，长期静默期需手动重新启用。
- **手动触发**（`workflow_dispatch`）：默认 `publish=false`（干跑，仅输出 Job Summary 与 Artifact，不污染公开页）；在 `main` 或标签上显式勾选 `publish=true` 才写入 `gh-pages`。
- **并发锁**：`concurrency: { group: bench-ci, cancel-in-progress: false }`，撞车时排队顺序执行、不取消进行中的测试。

### 同机公平对齐

- **同机 AB/BA 交替配对**：每项在同台 VM 内按“第 1 轮先原生后 h5box、第 2 轮先 h5box 后原生……”交替执行，抵消 Azure 共享跑机跨次换机（不同 EPYC/Xeon 节点可达 15%–25% 单核差）与时间热漂移。
- **内存文件系统对等**：h5box 的 `/tmp` 位于内存 `memfs`；原生对照的 `TMPDIR` 强制指向 `/dev/shm`（Linux 内核 `tmpfs`），避免云盘突发限流抖动并实现内存盘对内存盘同口径对比。
- **工具与语言对齐**：
  - 原生显式安装并调用 GNU `gawk`（避免 Ubuntu 默认 `mawk` 带来不对等偏差）与 `zstd`；`sha256sum` 在表格说明中披露原生 x86_64 可用 SHA-NI 硬件指令而 Wasm 无对应指令。
  - 原生 Python 通过 `uv` 拉取与盒内完全同版的 CPython `3.14.10`（`python-build-standalone` x86_64-gnu），仅测纯标准库。
  - 第 7 类实验性 Node.js 在独立 `jsExecutables: true` 的 box 内执行（第 3–6 类保持 `jsExecutables: false`），页面与报告均显式标注其运行在浏览器 JS 引擎而非 Wasm 沙箱内。

### 程序包来源与双重哈希校验

- 程序包版本与压缩包 SHA-256 钉定在 `bench/apps.lock.json`，默认从公开 GitHub Release 下载，Fork 无需任何 Secret。
- `bench/ci/fetch-apps.mjs` 执行**双重校验**：
  1. 核对下载压缩包 SHA-256 与 `bench/apps.lock.json`（及同页 Release `SHA256SUMS`）一致；若小版本发版未重打程序包，自动回退沿用钉定版本。
  2. 解压至临时目录后逐文件核对包内 `SHA256SUMS` 且确认 `apps/` 下无未登记文件；任一校验失败立即以非零退出码中止，不改动 `demo/apps/`。
- 通过复用 `scripts/regress-node.ts` 的 `NODE_INPUTS`，若当前提交相对程序包标签改动了 `src/nodejs/` 等输入，自动重编 `demo/apps/node.jsexe`，保证第 7 类测的是当前代码。

### 工作流安全与权限最小化

- 工作流默认权限仅 `contents: read`。
- `bench-chromium` 与并行的 `bench-arm64` 仅额外授予 `id-token: write` 与 `attestations: write` 用于签发 Sigstore 证明，**没有**仓库写权限。
- `publish` 等待两个基准 Job 均结束再发布（`needs: [bench-chromium, bench-arm64]`），仅授予 `contents: write` 用于向 `gh-pages` 孤儿分支追加提交，**没有** OIDC/证明签发权限，且绝不使用 `--force`。`bench-arm64` 失败或超时不会阻断 `bench-chromium` 主榜发布，仅在当次历史条目中将 ARM64 状态记为失败。
- 所有第三方 Action 均钉定完整的 40 位提交哈希；所有事件输入与上游状态均经环境变量传递，避免脚本注入。

## 4. 统计口径

- **预热与轮次**：
  - 常驻负载（第 3–7 类）：**1 轮预热（丢弃）+ 5 轮正式采样**（AB/BA 交替）。
  - 冷/热启动负载（第 1–2 类）：**1 轮热身访问（丢弃）+ 7 轮正式采样**，每轮新建空白浏览器上下文测冷启，随后同上下文 `reload()` 测热启。
- **统计量**：
  - **主值**：中位数（`median`），抗共享 VM 单次尖峰干扰。
  - **波动范围**：表格展示四分位距 `P25–P75` 与相对半宽 `±((P75 - P25) / (2 × median))`；展开详情与原始 JSON 保留 `min–max` 与全部原始样本。
  - **相对原生**：对每轮配对分别计算 `pct_i = (native_i / h5box_i) × 100%` 与 `slowdown_i = h5box_i / native_i`，报配对比值的中位数与 `P25–P75`；类别汇总取该类各项比值的**几何平均**。
  - **吞吐量**：`pipe-256m`、`write-256m`、`read-256m` 同时按 `256 / (median_ms / 1000)` 报告 MiB/s。
- **跑机参考分与噪声标记**：
  - 每次运行记录 `/proc/cpuinfo` CPU 型号、内存、内核、操作系统、镜像版本、两侧工具版本、程序包与镜像摘要，以及跑基准前后 `/proc/stat` 差值算出的 `cpuStealPct`。
  - 页头展示当次 `native kernels-wall` 参考分，便于区分“换了不同规格的云端节点”与“h5box 自身性能变化”。
  - 若单项 `IQR / median > 15%` 或当次 `cpuStealPct > 5%`，显式标黄 `noisy`，如实保留、不重跑覆盖。
- **正确性门禁**：每项确定性负载校验输出与原生一致、`kernels` 核对固定 64 位校验和；`problems` 非空时不写出有效结果 JSON、`publish` 拒绝发布。

## 5. 怎么复现

### 方式 A：Fork 后在 GitHub Actions 一键复跑（零 Secret）

1. Fork `h5box/h5box` 到自己的 GitHub 账号；
2. 在 Fork 仓库的 **Actions** 页打开 **Public Benchmarks**，点击 **Run workflow**（保持默认 `publish = false`）；
3. 跑完后直接在 **Job Summary** 查看完整对比表与 SHA-256，并在 **Artifacts** 下载完整原始 JSON 与 Markdown 报告。

### 方式 B：本地 Linux 复跑

前置工具：Node.js ≥ 22.18、`zig` ≥ 0.14、`uv` ≥ 0.13、`gawk`、`zstd`、`git`、`curl`、Playwright Chromium（`NODE_PATH` 可解析 `playwright`）。

```bash
npm ci
node bench/ci/fetch-apps.mjs --verify-release-sums
BENCH_TARGETS="x86_64-linux-musl wasm32-wasi" bash bench/build.sh
npm run build
uv python install --install-dir bench/.cache/pys --no-bin cpython-3.14.10-linux-x86_64-gnu
node tools/nodejs/fetch-fixtures.mjs vite standins

# 完整 Chromium + 原生 Linux 基准
node bench/ci/run-ci.mjs --browser chromium --scale full \
  --out bench-out/local-chromium.json --summary-out bench-out/summary.md
```

若仅做快速本地链路自检（跳过浏览器启动项、缩小迭代规模），可加 `--browser node --scale small --reps 2 --allow-system-python`（`scale: "small"` 或 `--h5box-only` 的 JSON 不会被 `publish.mjs` 接受发布，除非显式传 `--allow-small` 做本地预览）。

#### 复跑 ARM64 翻译轨（实验性）

在 ARM64 Linux 机器上（如 `ubuntu-24.04-arm`）完整复跑：

```bash
npm ci
BENCH_PREPARE_ARCH=aarch64 bash bench/prepare.sh
BENCH_TARGETS="aarch64-linux-musl wasm32-wasi" bash bench/build.sh
npm run build
node bench/ci/run-ci.mjs --mode arm64 --browser chromium --scale full \
  --a64-root bench/.cache/a64root \
  --kernels-native bench/out/kernels.aarch64-linux-musl \
  --kernels-arm64 bench/out/kernels.aarch64-linux-musl \
  --memory-order --order-rounds 20 --browser-order-rounds 5 \
  --arm64-wasm-kernels --kernels-wasm bench/out/kernels.wasm --arm64-mips \
  --out bench-out/local-arm64.json --summary-out bench-out/summary-arm64.md
```

在 x86_64 Linux 机器上只能运行 h5box 翻译一侧（无法原生执行 aarch64 二进制），可加 `--h5box-only --scale small --reps 1 --warmup 0` 做单侧链路验证。翻译吞吐也可脱离浏览器单独在 Node 下测：`node bench/ci/arm64-mips.mjs [--programs compute,neon,float] [--out mips.json]`。

## 6. 怎么验证 Sigstore 证明（防手改）

基准 Job 在产出 `<run_id>-chromium.json` 与 `<run_id>-arm64.json` 后分别立即调用 `actions/attest-build-provenance` 向公开不可篡改的 Sigstore Rekor 透明日志签发构建来源证明；下游 `publish` Job 逐字节原样复制两份文件到 `gh-pages/data/runs/` 并分别用 `cmp` 校验字节完全一致。**即使仓库维护者手动修改了 `gh-pages` 中的任意数字，也无法伪造通过校验的证明。**

安装 [GitHub CLI (`gh`)](https://cli.github.com/) 后，对公开页上的任意历史记录执行（ARM64 结果将文件名改为 `<run_id>-arm64.json`）：

```bash
# 以具体 run_id 替换 <run_id>（公开页每条记录下方已自动生成可一键复制的命令）
curl -fsSLO "https://bench.h5box.dev/data/runs/<run_id>-chromium.json"
gh attestation verify "<run_id>-chromium.json" \
  --repo h5box/h5box \
  --signer-workflow h5box/h5box/.github/workflows/bench.yml
```

- **验证通过**：证明该 JSON 文件的 SHA-256 确实由 `h5box/h5box` 的 `.github/workflows/bench.yml` 在对应提交与 `run_id` 下原样产出。
- **验证失败**：若文件被改动哪怕一个字节，或并非由该工作流产出，`gh attestation verify` 立即报错退出。
- 90 天内还可点击公开页的 **Actions 日志** 链接，对照标准输出中不可编辑的 `sha256sum` 与 Job Summary 表格做双重互验。

## 7. 仓库维护说明

- **发版更新程序包**：若新版本更新了 `h5box-apps-<ver>.tar.gz`，在打正式标签前同步更新 `bench/apps.lock.json` 的 `tag`、`asset`、`sha256`；未重打程序包的小版本无需改动。
- **GitHub Pages 与分支保护**：仓库 Settings → Pages 选择 **Deploy from a branch** → `gh-pages` / `/ (root)`；建议为 `gh-pages` 建 Repository Ruleset，禁止 force-push 与删除分支，仅允许受控自动发布追加提交。
- **第 4 阶段（Firefox）扩展**：在 `.github/workflows/bench.yml` 新增与 `bench-chromium` 并行的 `bench-firefox` Job（`run-ci.mjs --browser firefox` 已内置 `/dev/shm` 临时目录支持），并在 `publish` Job 中以 `--run <firefox.json>` 或 `--browser-status firefox=failed:<url>` 传入 `publish.mjs`，Firefox 失败不阻断 Chromium 主榜更新。
