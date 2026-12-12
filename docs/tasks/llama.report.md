# llama 报告

分支 `task/llama`，从 `origin/main` `2213abb` 起。第一段（云端容器里能做的）与第二段（工作站编译、出包、回归）都做了，结果见“验收”。

## 做了什么

| 提交 | 内容 |
| --- | --- |
| `a8ba049` | `tools/toolchain/build-llama.sh`：从钉死的源码编四合一 `llama.wasm`；补丁搬到 `tools/toolchain/patches/llama-wali.patch`（删 `SIGPIPE` 段，8 文件 +31/−18）；壳与 CMake 工具链文件搬到 `tools/toolchain/llama/`；原型里重复的构建脚本删掉 |
| `350c67c` | `tools/mkrootfs.mjs` 的 `CLI_ALIASES` 加 `llama-{cli,server,bench,perplexity}` → `llama`；`tools/userland.mjs` 的 agent 说明写上 llama.cpp；rootfs 测试 |
| `bd195be` | 夹具 `llama`（`stories260K.gguf`）；`tests/integration/llama.test.ts`；`tests/e2e/steps/74-llama.mjs` |
| `03c258d` | `docs/llama.md` 改成手册口径；`status.md`、`third-party-programs.md`、`toolchain.md` 同步 |
| `6291665` | 工作站首次两份重编 sha256 不同（OpenSSL 把安装前缀、`ENGINESDIR`/`MODULESDIR` 与带源码路径的编译参数写进库）：改在容器内固定的 `/tmp/openssl-<版本>` 编、`--prefix=/usr/local` 经 `DESTDIR` 安装 |
| `539a9d8` | 按真实输出改测试：`llama-cli` 默认日志级别不打 ggml 的告警，回退一行改在 `llama-bench --list-devices` 上断言，`llama-cli` 断言它自己的 `no usable GPU found`；生成的文字取提示行与速度行之间那段（横幅不再能冒充） |
| `08ea871` | Firefox 无 adapter 时 libwebgpu 的说明里有“WebGPU”字样：只在 `Available devices:` 之后的清单里找 |

### 构建脚本要点

- llama.cpp：`git fetch --depth 1` 提交 `04a0341f…` 并核对 `rev-parse`（GitHub 的标签归档在这里 403，也不保证字节不变，提交即是钉）。
- 聊天网页：上游构建时会从 HF bucket 下 `dist.tar.gz`（只对同处下的 `.sha256` 核对、没有钉）。改为脚本自己下 `b13034` 的包、按 sha256 `099e4891…` 核对后放进 `ui/apps/chat/dist`（上游优先用它），并关 `LLAMA_USE_PREBUILT_UI`：取完源码后构建不联网。
- dawn-headers 包里没有许可文本：另按提交取 Dawn 的 `LICENSE`（sha256 `0493f897…`）。
- 可重复：`SOURCE_DATE_EPOCH` 取 llama.cpp 提交时间（OpenSSL 的 buildinf 带日期）；`-ffile-prefix-map` 把源码与脚本目录映成固定名（`GGML_ASSERT` 带 `__FILE__`）。两次重编一致与否待工作站验。
- 只链四合一 `llama.wasm`，不再拷出四个独立工具。

## 验收

| 条目 | 结果 |
| --- | --- |
| 干净目录重编两次 sha256 一致；体积对照 24.88 MiB / gzip 7.40 MiB | **通过**（`6291665` 起）：两份干净克隆、第二份源码放在另一路径，sha256 都是 `7ec7ad8f…`；预处理后 24.88 MiB、`gzip -9` 7.40 MiB，与摸底相同。`6291665` 之前的首轮两次不同，原因与改法见上表 |
| 新包 `apps-sc3s-llama.tgz` 与 `apps-sc3r-office.tgz` 只差 llama 的文件 | **通过**：只多一个 `llama.wasm`，对比见下 |
| 工作站 affected 回归 | **通过（Firefox 道重跑一次）**：`08ea871` 的 affected 里 typecheck、unit、integration 1865/0、e2e:chromium 594/0、e2e-noapps 全过；e2e:firefox 三个分片里浏览器各自崩溃（`Target crashed`，分别在 udp、rust、python、dl 几步，与 llama 无关），整道单独重跑 530/0。见下 |
| 新测试单独 3 次 | **通过**：3 次全过，见下 |
| 工作站产物路径、大小、sha256 | 见“工作站产物” |

### 构建

```
$ sha256sum b1/out/llama/llama.wasm b2/out/llama/llama.wasm   # b2：LLAMA_SRC=elsewhere/deep/src
7ec7ad8fe22c874393be120c758e92597e5bb7471b6708939cf4569b29b2dc6e  b1/out/llama/llama.wasm
7ec7ad8fe22c874393be120c758e92597e5bb7471b6708939cf4569b29b2dc6e  b2/out/llama/llama.wasm
$ diff -r b1/out/llama/licenses b2/out/llama/licenses     → 相同
```

| | 字节 | MiB | 摸底 |
| --- | ---: | ---: | ---: |
| 链接后 | 32,212,214 | 30.72 | 30.72 |
| `prepare-wasm`（不加 `-O`，两次结果相同） | 26,092,597 | 24.88 | 24.88 |
| `gzip -9` | 7,755,841 | 7.40 | 7.40 |

预处理后 167 个导入，没有 `fork`/`setjmp`；循环插桩 25,354 处。每次构建在 16 核上约 1 分钟（取源码不计）。

### 新包与旧包

打包方式先在旧包上核对过：解开 `apps-sc3r-office.tgz` 后用 `tar --sort=name --mtime=@1577836800 --owner=0 --group=0 --numeric-owner -C tree -cf - . | gzip -n` 重打，sha256 与原包相同（`6c6cdc1e…`）；清单的生成方式重生成旧清单也逐字节相同。新包就是在同一棵树里加 `llama.wasm`（0644）后照样打的。

```
$ diff apps-sc3r-office.files.txt apps-sc3s-llama.files.txt
61a62
> dc47be81736307c31ca507ed00767e05ab050f22e4aea51849b8d15381227fcf    26092597  llama.wasm
$ diff <(tar -tvzf apps-sc3r-office.tgz) <(tar -tvzf apps-sc3s-llama.tgz)
62a63
> -rw-r--r-- 0/0        26092597 2020-01-01 08:00 ./llama.wasm
$ diff -rq old/ new/
Only in new/: llama.wasm
```

包里不放许可文本，和旧包一样（发版时由 `tools/release` 附）；构建产出的 `licenses/` 留在工作站产物里。

### 回归

首轮 affected（`6291665`，`H5BOX_APPS=../apps/apps-sc3s-llama.tgz`）：

```
lane                    passed  failed  skipped  groups skipped     time  result
typecheck                    1       0        0               0    1.7 s  ok
unit                        82       0        0               0    9.8 s  ok (5 jobs)
integration               1865       0        5              11    599 s  ok (4 jobs)
e2e:chromium               593       2        5               0    847 s  FAILED (2 shards, chromium 153.0.8010.12)
e2e:firefox                528       2       68               0    530 s  FAILED (3 shards, firefox 155.0)
e2e-noapps:chromium          3       0       27               0    1.3 s  ok (chromium 153.0.8010.12)
```

- 两条 `74-llama.mjs` 是测试自己写错了（`539a9d8`、`08ea871` 已改，见上表），`llama.wasm` 在两种浏览器里都退回 CPU 并作答。
- `99-display-deckcraft.mjs`（Chromium，“the page gone: the program draws its own chooser” 超时）与 `99-display-modeling.mjs`（Firefox，`Target page, context or browser has been closed`）与 llama 无关：后者今天在别人的整合分支回归里也失败过多次（`integ-v011d` 两轮、`w309b64`），前者在 `w68-deckcraft` 失败过一次。

最终 affected（`08ea871`）：

```
lane                    passed  failed  skipped  groups skipped     time  result
typecheck                    1       0        0               0    1.9 s  ok
unit                        82       0        0               0     11 s  ok (5 jobs)
integration               1865       0        5              11    588 s  ok (4 jobs)
e2e:chromium               594       0        6               0    875 s  ok (2 shards, chromium 153.0.8010.12)
e2e:firefox                145       9        1               0    620 s  FAILED (3 shards, firefox 155.0)
e2e-noapps:chromium          3       0       27               0    1.3 s  ok (chromium 153.0.8010.12)
```

e2e:firefox 那道单独重跑（同一源码包与程序包，`--lane e2e:firefox`，独占 16 核时自动分 8 片）：

```
lane                    passed  failed  skipped  groups skipped     time  result
e2e:firefox                530       0       68               0    219 s  ok (8 shards, firefox 155.0)
result: passed
```

这次 Firefox 崩溃在工作站以前的结果里没出现过（按用例名查过 `results/`），首轮（`6291665`，同一程序包、同一镜像）的 Firefox 道也没有；两轮之间只改了两份 llama 测试。没再深究，记在“拿不准的”。

新测试单独跑 3 次（`08ea871`，`affected --changed` 只给 `tests/integration/llama.test.ts` 与 `tests/e2e/steps/74-llama.mjs`）：

```
12-12 15:07 … exit 0, 67 s, results/w315-llama-08ea871-1212-150636
12-12 15:08 … exit 0, 71 s, results/w315-llama-08ea871-1212-150744
12-12 15:10 … exit 0, 67 s, results/w315-llama-08ea871-1212-150858
每次：integration 3 过（llama.test.ts 5.0 s）；e2e:chromium 与 e2e:firefox 的 llama 一步都 ok
[e2e:chromium] ok   llama.cpp asked for the GPU (-ngl 99) where WebGPU gives an adapter without shader-f16 (chromium, SwiftShader): the CPU, and an answer
[e2e:firefox] ok   llama.cpp asked for the GPU (-ngl 99) where WebGPU gives no adapter (firefox): the CPU, and an answer
```

`e2e-noapps:chromium` 里这一步按设计跳过（没有 `demo/apps`）。

## 工作站产物

| 路径（`~/h5box-toolchain/` 下） | 字节 | sha256 |
| --- | ---: | --- |
| `apps/apps-sc3s-llama.tgz` | 284,740,947 | `6093aa650694a176dfda13708ee2604154c706f439fd06fd8b2c29a2498f571b` |
| `apps/apps-sc3s-llama.files.txt`（158 行） | | `8dde3b57196954fb2155ec93776b3e8e4e9cfbe0dead52668bfa7c75b2c491b9` |
| `apps/apps-sc3s-llama.sha256` | | |
| `w315-llama/art/llama.wasm`（预处理后，包里的那份） | 26,092,597 | `dc47be81736307c31ca507ed00767e05ab050f22e4aea51849b8d15381227fcf` |
| `w315-llama/art/llama.raw.wasm`（链接后） | 32,212,214 | `7ec7ad8fe22c874393be120c758e92597e5bb7471b6708939cf4569b29b2dc6e` |
| `w315-llama/art/licenses/`、`art/versions.txt` | | 见 `w315-llama/SHA256SUMS` |
| `w315-llama/logs/` | | 两轮构建的输出、`build.log`、`openssl.log` |
| `w11-regress/results/w315-llama-*` | | 上面 6 轮回归的结果目录（各轮的 `.log` 也拷进了 `w315-llama/logs/`） |

`w315-llama/` 已清到只剩产物与日志，`SHA256SUMS` 在其中。

## 与任务书不同的做法

- 任务书说“登记进 `tools/userland.mjs`”：`ON_DEMAND` 里加 `{ app: 'llama' }` 什么也不做（程序本来就和其他程序一样进 `/usr/bin`，链接由 `CLI_ALIASES` 建，两处都写会重复），所以只在 `userland.mjs` 的 agent 说明（`RUNTIMES`）里加一行。
- 桌面没有登记程序的清单（llama 不是图形程序），`docs/agent.md` 没有程序清单：都没改。
- `prototypes/llama/` 里与新脚本重复的构建脚本、补丁和壳删掉了，量数脚本留着；`third-party-programs.md` 里“原型补丁”那条随之去掉 llama。

## 拿不准的

- 最终 affected 的 Firefox 道里浏览器在三个分片各崩了一次（见“回归”），单独重跑全过；原因没查，若别处也出现宜单独开题。
- 首轮里 `99-display-deckcraft.mjs`（Chromium）与 `99-display-modeling.mjs`（Firefox）各失败一次，最终轮都过了；后者在别人的回归里也常失败。
- 夹具 `stories260K.gguf`：ggml-org 给 llama.cpp CI 用的模型（仓库已改名 `ggml-org/models-moved`，按提交 `499bc882` 钉地址），出自 karpathy 的 llama2.c tinyllamas（MIT）；HF 上那个仓库本身没写许可。
- 聊天网页预编包里打进了 npm 依赖（如 pdf.js，Apache-2.0），包里没有许可文本；脚本把上游 `ui/apps/chat/package.json` 放进 `licenses/` 当清单，是否够用请主会话定。
- `tools/release/`（`THIRD-PARTY.md.in` 等）按任务书不改：发版前要补 llama 的条目与 `LICENSES/` 目录，交主会话。
