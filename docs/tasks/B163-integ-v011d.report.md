结论：在 main（cbfc632c）上重建 v0.11 预集成分支，64 条源提交 + 1 条审计修正全部收齐，tsc、单元、集成、Chromium、noapps 全过，发布主包 1,488,039 B 在 2 MiB 红线内；Firefox 整道不稳，其中“桌面页启动报 A network error occurred.”只在 display.apps.js 拆分（ab2daf11）之后出现，待主会话定夺。
收了哪些提交：integ-v011c 32 条、task/dist-budget 9 条、task/pipe-fast 10 条、task/agent-desktop-s1 13 条（只跳过纯报告提交），加 1 条审计补零修正与本报告，共 66 条（`git log --oneline cbfc632c..HEAD`）。
冲突与门槛结果：6 处冲突均两边意图合并；整门槛 typecheck/unit/integration/e2e:chromium/e2e-noapps 全过，e2e:firefox 失败（见“Firefox”节），e2e:webkit 只记录（均为已知基线 + 1 条单跑复核通过的偶发）。

## 基线与来源

| 来源 | 分叉点（均为 main 的祖先） | 收入 | 跳过（纯报告） |
| --- | --- | --- | --- |
| integ-v011c | e23b6696 | 32 | bb956474 |
| task/dist-budget | f6825c87 | 9 | cc3a684f、7ec55245、c9ca6057 |
| task/pipe-fast | 688f511d | 10 | f863b6b2、a3e87528、c5a46ff6、664e6f78 |
| task/agent-desktop-s1 | f6825c87 | 13 | 8da06d6c、3f1be5a2、d3be6d82 |

- 顺序：v011c → dist-budget → pipe-fast → agent-desktop-s1 → 审计修正；cherry-pick 不加 `-x`，标题与正文与原提交逐字一致（64 条逐条核对，无空提交）。
- `docs/tasks/arm64-vulkan-protocol.md` 保留：是设计文档，`src/gpu/vulkan.ts` 引用它，不是报告。
- dist-budget 的 aa30891b 保留：它改的是 `docs/tasks/README.md` 的体积口径，不是报告。

## 冲突（6 处）

1. `bench/README.md`（58ec8462）：main 的“浏览器与公开 CI 基准”条保留；v011c 那条改写为指向 `demo/vulkan-bench.html` 的对比说明，新增的“Vulkan 传输与计算基准（浏览器）”一节保留。
2. `docs/handover.md` 改/删（84cacea2）：main 已删除该内部交接文档，照删；原提交说明里仍提到它，未改说明。
3. 同上（d39336b9）。
4. `src/kernel/kernel.ts` + `src/kernel/loader.ts`（70b7e694）：Loader 构造同时保留 v011c 的 `inUseArm64`（翻译缓存占用集合）与 pipe-fast 的 `warn`（ENOEXEC 原因记内核日志），内核两者都传；别处没有 `new Loader(`。
5. `scripts/pack-dist.mjs` 头注释（ab2daf11）：取 dist-budget 的两包通用描述（已涵盖 display.apps.js），该提交对此文件净改动为零。
6. `src/display/apps.ts` 的 `scan()`（5f0c35dd）：合并 main 57244469 的 `readAt` 与失败复位，和 agent 的“首次扫描完成发 ready”：只在本次扫描仍是最新时记结果、写 `readAt` 并在首次时调 `events.ready`；失败时清 `fresh`、`readAt = 0` 后抛出。

其余自动合并（demo/index.html、demo/dev.html、scripts/regress-plan.ts、scripts/build.mjs、kernel/platform、worker.web、node/platform、docs 若干）由 tsc、单元与整门槛验证。

## 审计补零修正（3bddf8ac）

- `src/kernel/audit.ts`：任一端点有前导 0（`0` 或 `-0` 后接数字）时，宽度取两端点字符数较大者，负号计入；负数按“宽度 − 1”补零后加负号。`{-02..02}` → `-02 -01 000 001 002`。
- `tests/unit/audit.test.ts` 同步：`{-02..02}`、`{02..-02}`、`{-1..01}`、`{-001..1}`、`{08..100}`，期望值均为 bash 5.2 实际输出。
- `docs/audit.md` 同步口径。审计单测 17/17 过；用旧实现跑新测试在 `/a/{-02..02}` 对 `/a/000` 处失败（反证）。

## 门槛（整门槛一次 + 补充）

| 道 | 通过 | 失败 | 跳过 | 结果 |
| --- | --- | --- | --- | --- |
| typecheck | 1 | 0 | 0 | ok |
| unit | 2057 | 0 | 1 | ok |
| integration | 1860 | 0 | 5（11 组） | ok（含 pack-dist、体积预算单测） |
| e2e:chromium | 594 | 0 | 5 | ok |
| e2e:firefox | 352 | 4 | 27 | FAILED（见下） |
| e2e:webkit（只记录） | 459 | 6 | 33 | 记录 |
| e2e-noapps:chromium | 266 | 0 | 40 | ok |

- 跳过均为缺夹具或浏览器能力（arm64 alpine/debian 镜像、arm64-vulkan sysroot、portal-demo、pip wheel、Firefox 无声音输出、跨源 iframe 输入等）。
- node.jsexe 由门槛重建，首行 `//h5box:jsexe 2`，8,300,456 B。
- 本地 `./node_modules/.bin/tsc --noEmit`：0 错误。手跑单元：2041 测，2040 过，1 跳过。
- WebKit 6 条：99-desktop-page 文案、notepad frame style-src-attr、shell-tasks 40 进程、56-portal-isolation moveBefore、89-display-portal 0!==1 均为已知基线；notepad 页面“没地方保存”超时不在基线，单跑复核通过（仅剩已知 frame CSP 一条），归为负载偶发。
- ARM64 补充（夹具齐的容器）：集成 arm64 / arm64-persist / arm64-vulkan 217 测，215 过 0 败 2 跳过（缺 go-test）；Alpine bash 循环冷 147.2 ms → 缓存 98.9 ms；Chromium 四个 arm64 步骤 20 过 0 败。

## Firefox

整门槛那次 4 条失败都在 73-ffmpeg-webcodecs：`Target crashed` 后 `Target page… closed`，同时内核日志有 `DOM Worker segfault at 8`、ip 低位 `b30`，属 testing.md 记的已知 Firefox 内容进程崩溃。按规矩整道重跑，结果仍不稳，于是做了 A/B 与二分（每次都是 `full --lane e2e:firefox`，8 分片）：

| 树 | 次数 | 失败次数 | 失败内容 |
| --- | --- | --- | --- |
| main cbfc632c | 4 | 0 | — |
| +v011c（d0a00c0c） | 2 | 1 | shell-places `Target crashed` |
| +dist-budget（8af0dbaf） | 2 | 0 | — |
| +pipe-fast（70b7e694） | 2 | 1 | pdfcraft `page… closed` |
| +display.apps.js 拆分（ab2daf11） | 2 | 1 | 99-desktop-page 启动报 `A network error occurred.` |
| +agent 前 8 条（5f0c35dd） | 2 | 2 | 98-agent-desktop 点 webwin 未触发粘性暂停；同上 network error |
| +agent 全部（dd940c40） | 2 | 1 | modeling `page… closed` |
| 全分支 3bddf8ac | 8 | 6 | photocraft 崩溃 / 退出后控制套接字残留 2 次；network error 3 次；整门槛的 ffmpeg 崩溃 1 次 |

归类：

- 崩溃类（`Target crashed` / `page… closed`、photocraft 套接字残留）：每次都伴随 libxul `DOM Worker segfault`，在 v011c、pipe-fast 这些不碰桌面的点也出现，main 那 4 次里也有 segfault（只是没砸中步骤）。归为已知 Firefox 崩溃，次数偏多是否与分支有关，样本不足以下结论。
- **新失败**：99-desktop-page 的 `#reset=yes` 一步，第一次打开桌面即停在“电脑没能启动”，详情 `A network error occurred.`。ab2daf11 之前的树 10 次整道 0 次，之后的树 14 次整道 5 次。机理吻合：ab2daf11 把应用注册表拆成 display.apps.js，桌面启动时 `box.display.apps()` 要在内核 Worker 里同步 `importScripts` 它（`src/kernel/worker.web.ts` 的 `lazy`），这一路在 main 上不经网络（注册表随 display.js 进来，display.js 可由页面预取）；Firefox 里 `importScripts` 失败抛的正是不带 URL 的 `NetworkError: A network error occurred.`，`demo/desktop.ts` 的 `explain()` 认不出文件名，就显示通用失败。单跑 99-desktop-page 2/2 通过，只在整道负载下出现。没有拿到盒内日志里 `display.apps.js could not be loaded` 那一行，根因尚属推断，**未修**。修法候选（需主会话定）：页面像 display.js 一样预取 display.apps.js 交给 Worker；或桌面启动不等应用注册表；不建议只加重试。
- 98-agent-desktop“点有焦点的 webwin iframe 触发粘性暂停”在 Firefox 败 1 次（含该断言的 12 次整道里），是 agent-desktop-s1 新加的断言；testing.md 已记过同一文件在 Firefox 因端口消息晚到的偶发，归为同类偶发，建议 agent 道复核。
- 全分支最后两次整道都全过（528/0/69）。

## 发布包（pack-dist）

- MANIFEST 提交 3bddf8ac（不脏）。
- 主包 `h5box-dist-0.10.0.tar.gz`：45 个文件，1,488,039 B（≈1.42 MiB，红线 2,097,152 B，余 609,113 B），sha256 `bfc5befe8b828c6d026f5b905cb8de87ee476460e787102248b3ed2abd640c2c`。上一轮单包 2,634,316 B 超限的问题已不存在。
- 伴生包 `h5box-dist-0.10.0-maps.tar.gz`：37 个文件，1,144,204 B，sha256 `86ec07416f21da61ffac02633345590a2952a24015ee09afb1d31c46f3087a1b`；`sha256sum -c SHA256SUMS` 通过。
- 主要产物 raw/gz9（B）：h5box.js 112,964/40,822；kernel.worker.js 587,774/200,055；process.worker.js 126,204/46,465；display.js 128,864/43,398；display.apps.js 14,907/6,415；desktop.js 73,639/28,457；gpu.naga.wasm 808,101/257,274；gpu.vulkan.js 41,997/12,872；arm64.cache.js 13,853/5,650；arm64.core.wasm 160,239/61,755。

## 敏感词

对 `git diff cbfc632c..HEAD` 跑任务书给的 grep：0 命中。

## 拿不准 / 待定

1. Firefox 新失败（display.apps.js 懒加载）未修，见上；合入前要不要先修、怎么修，请主会话定。
2. 6 条 v011c 提交的原作者是另一位常驻贡献者（main 历史里已有 172 条），按原样保留。
3. 84cacea2、d39336b9 的说明仍提到已删的 handover.md，为保持原说明未改。
4. 门槛脚本用的浏览器镜像是 1.63-all，不是任务书写的 au1；手跑补充用的是 au1，两者结果一致。
5. WebKit notepad 页面一步的超时：单跑复核通过，归为偶发，未进基线。
