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

## 返工

先把 `origin/main`（`abb873b`）合进分支（`24c2d67`），改法在 `99a920f`，回归查出的单测问题在 `e9e9d14`（见下），文档在其后一个提交。

| 条目 | 改法 | 证据 |
| --- | --- | --- |
| H1 字体与品牌 | `licenses/` 加 `llama-fonts-OFL.txt`（上游 `ui/lib/ui/src/lib/assets/fonts/OFL.txt`）、`llama-brand.txt`、`llama-brand-BRAND-USAGE.md`、`llama-brand-css.txt`（取自锁定的 `@ggml-org/llama-brand` 0.1.0 包）；`versions.txt` 与 `third-party-programs.md` 写明“标志出自 ggml-org/llama-brand”及其许可、`BRAND-USAGE.md` 准许转发 | 工作站两次重编的 `licenses/` 同为 16 个文件、逐字节相同；`versions.txt` 见下 |
| H2 npm 依赖 | 取源码阶段：下 Node 24.24.0（按 sha256），把 `ui/` 拷到临时目录，用同一提交的 `ui/apps/chat/package-lock.json` 跑 `npm ci --ignore-scripts`，再用脚本写的一层配置（上游配置加 `tools/toolchain/llama/vite-licenses.ts` 的插件）`vite build`（不跑 `build-pwa-assets`）。Vite 的 `build.license` 用不上：SvelteKit 的 service worker 构建把客户端那份 `.vite/license.md` 覆盖成只剩 `@sveltejs/kit`；改由这层配置里的插件收集所有非服务端构建里来自 `node_modules` 的包与其许可文件，按 Vite 的格式写成 `licenses/llama-ui-npm.md`。手动补 `vendors/` 下 nerdamer-prime、big-integer、decimal.js 三份许可与 H1 那几份 | 先做的实验：在上游 CI 的检出路径（`/home/runner/work/llama.cpp/llama.cpp`，Svelte 的 CSS 哈希含绝对路径）编，`_app/immutable/**` 的文件名与字节都和 HF 预编包一致，只有 `_app/version.json`（时间戳）、`index.html`、`service-worker.js` 不同、缺 PWA 图标（没跑 `build-pwa-assets`）——所以继续嵌 HF 包，只取许可清单。清单 139 个包，含 `dompurify 3.4.17 ((MPL-2.0 OR Apache-2.0))`、`pdfjs-dist 5.4.54`、`highlight.js 11.11.1`、`dexie 4.4.3`、`katex 0.19.0`、`@lucide/svelte 1.46.0`、`@modelcontextprotocol/sdk 1.32.1`、`svelte-sonner 1.1.1`、`@ggml-org/llama-brand 0.1.0`；这一版没打进 `uuid`。DOMPurify 取 Apache-2.0、`recommended-mcp/` 的商标图在 `versions.txt` 与 `third-party-programs.md` 写明 |
| H3 vendor 许可 | `cpp-httplib.txt`、`xxhash.txt` 直接拷上游 `LICENSE`；加 `rotate-bits.txt`（`vendor/hash/rotate-bits/LICENSE.md`）；公有领域与 Unlicense 部件列进 `versions.txt`：stb_image、miniaudio、sha1/sha256、`common/base64.hpp`，另有 `tools/mtmd/mtmd-helper-video-ffmpeg.cpp` 引入的 `sheredom/subprocess.h`（Unlicense） | 见下 `versions.txt` |
| M1 CA | `mkrootfs.mjs` 的 `WANTS` 加 `'llama.wasm': [CA]`；`/etc/ssl/cert.pem` 原来只在装 python 时建，改为装 python 或 llama 都建 | `rootfs.test.ts` 的 llama 用例对三种点名方式都断言 CA 包与 `cert.pem` 链接，先失败后通过；整个文件 27 过、0 败、2 跳过 |
| M2 夹具 | `fetch-fixtures.mjs`：`llama` 进 `OPTIONAL`，取不到只打一条 `warning:` 并继续；用法注释改成“npm、PyPI、GitHub、Hugging Face”；manifest 描述写明“ggml-org/models-moved 提交 499bc882，出自 karpathy/tinyllamas（MIT）” | `node --check` 过；回归的 fixtures 步骤照常取到 |
| M4 文档 | `third-party-programs.md`：顶部表加 `apps-sc3s2-llama.tgz`；llama 一行写体积与 sha256、`licenses/` 实际的 16 个文件、按 H1/H2 写实，删去“全宽松许可、源码不附” | — |
| 低 | 下载 `curl --retry 3`，失败删 `.part`，sha256 不符删文件；llama.cpp 检出已在钉定提交就 `reset --hard` + `clean -fdx` 复用；`webgpu.h` 抽出的声明表断言非空；`versions.txt` 首行记 h5box 提交（工作树脏时加 `+changes`） | 见下 `versions.txt` |

重编（`99a920f` 与 `e9e9d14` 各一轮，每轮两份干净克隆，第二份源码放在另一路径，`h5box-toolchain:sc3`，16 核）：四次 `llama.wasm` sha256 都是 `7ec7ad8fe22c874393be120c758e92597e5bb7471b6708939cf4569b29b2dc6e`（与首轮相同），`licenses/` 四次逐字节相同，`versions.txt` 只有首行的 h5box 提交不同；预处理后仍为 `dc47be81…`。`99a920f` 的 `versions.txt`：

```
h5box 99a920f9ec09ee24635f4fd836d2c91ba3e5d41d (libwebgpu, llama/onebin.cpp, patches/llama-wali.patch) Apache-2.0 OR MIT
llama.cpp b13034 04a0341f21138bd25e19bc04ecfd4df38dd0866f MIT https://github.com/ggml-org/llama.cpp (patches/llama-wali.patch)
llama-ui b13034 099e4891f610caa2801a404da0ae0e7f95af83a9c3294bc57bb59202cd290dc9 MIT https://huggingface.co/buckets/ggml-org/llama-ui (dist.tar.gz):
  its npm packages: licenses/llama-ui-npm.md (DOMPurify taken under Apache-2.0)
  Llama Sans and Llama Mono (derived from Geist) OFL-1.1: licenses/llama-fonts-OFL.txt
  logo, icons and colors.css from ggml-org/llama-brand 0.1.0 CC-BY-NC-4.0 AND MIT AND OFL-1.1, passed on as BRAND-USAGE.md allows
  nerdamer-prime MIT, big-integer Unlicense, decimal.js MIT (ui/apps/chat/src/lib/vendors)
  the logos of other services under recommended-mcp are their owners' trademarks, passed on as upstream ships them
cpp-httplib MIT, nlohmann/json MIT, xxHash BSD-2-Clause, rotate-bits MIT (vendor/)
public domain or Unlicense: stb_image.h, miniaudio.h, sha1, sha256 (vendor/hash), common/base64.hpp, sheredom/subprocess.h
dawn-headers v20260908.214631 94c3c9cc0d5fb2e85aebb370fa8d37b71aa34655 BSD-3-Clause https://github.com/google/dawn (b8fad919ef0fe396aff97d0910844884d73f4dc8ab139da59623a7fadefa9b76)
OpenSSL 3.5.9 Apache-2.0 https://openssl-library.org/ (603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a)
webgpu.h 0314dc40d4641dfe9638ae82071926c0a4136a4bf525c54098b58be345e9b4ed (the image's sysroot)
Node.js 24.24.0 e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17 (builds the chat page for its licences; not in llama.wasm)
SOURCE_DATE_EPOCH 1796577907

32212214 7ec7ad8fe22c874393be120c758e92597e5bb7471b6708939cf4569b29b2dc6e llama.wasm
```

新包 `apps-sc3s2-llama.tgz`：`apps-sc3r-office.tgz` 加这次编的 `llama.wasm`，284,740,947 B，sha256 `6093aa650694a176dfda13708ee2604154c706f439fd06fd8b2c29a2498f571b`，与首轮 `apps-sc3s-llama.tgz` 逐字节相同（返工只改许可与脚本，程序没变）；`.files.txt` 158 行，也相同。

回归（`99a920f` 的源码包，`H5BOX_APPS=../apps/apps-sc3s2-llama.tgz`）：

affected（`99a920f`，`--changed` 给分支相对主干改的 21 个文件）：

```
lane                    passed  failed  skipped  groups skipped     time  result
typecheck                    1       0        0               0    2.0 s  ok
unit                      2055       0        1               0     41 s  FAILED (5 jobs)
integration               1885       0        5              11    565 s  ok (4 jobs)
e2e:chromium               594       0        6               0    825 s  ok (2 shards, chromium 153.0.8010.12)
e2e:firefox                530       0       68               0    550 s  ok (3 shards, firefox 155.0)
passed when run again (1):
  e2e:firefox: 99-display-modeling.mjs（第一次 page.evaluate: Target crashed）
```

unit 的失败是我这轮带进来的：`tests/unit/regress.test.ts` 的 6 个用例都报 `tools/toolchain/llama/vite-licenses.config.ts:9:21: ERROR: Could not resolve "./vite.config.ts"`。回归的依赖分析把仓库里每个代码文件都当 esbuild 入口，而那个文件导入的上游配置只在网页的临时副本里才有。`e9e9d14` 改成 `vite-licenses.ts` 只导出插件，由 `build-llama.sh` 在临时副本里写一层四行的配置把两者合起来。改后在 `e9e9d14` 上跑 `full --lane unit`：2108 过、0 败、1 跳过；本机 `npm run test:unit` 2091 过、0 败；两次重编的 `llama-ui-npm.md` 与 `99a920f` 那次逐字节相同。

e2e:firefox 单跑一次（`99a920f`，`affected --changed … --lane e2e:firefox`，不加片数），原样结果：

```
lane                    passed  failed  skipped  groups skipped     time  result
e2e:firefox                495       2       68               0    299 s  FAILED (8 shards, firefox 155.0)

e2e:firefox: FAIL 99-display-pdfcraft.mjs: PdfCraft's Open, Save and Save As use the desktop chooser (portal) and fall back to its own chooser without a bus
    page.evaluate: Target crashed
e2e:firefox: FAIL 99-display-shell-places.mjs: places: options that are not names or false are EINVAL
    page.evaluate: Target crashed
e2e:firefox: FAIL run.mjs: run 1: exited with 1 and no failed step
    firefox 155.0: 59 passed, 0 failed, 0 skipped
    page.evaluate: Target crashed
        at Module.default (/work/tests/e2e/steps/55-nodejs-tls.mjs:179:16)
note: e2e:firefox: 16 files failed, more than 5: none ran again

result: FAILED (e2e:firefox)
```

- 不加片数时，只跑这一道的 regress 独占 16 核，自动分成 8 片，不是 3 片（首轮那次单跑也是 8 片）。按 3 片跑的数据是上面 affected 里的 Firefox 道：530 过、0 败，其中 `99-display-modeling.mjs` 崩过一次，重跑后通过。
- 8 片里有 3 片的页面崩了（`Target crashed`），停在 `99-display-pdfcraft.mjs`、`99-display-shell-places.mjs`、`55-nodejs-tls.mjs`，都不是 llama 的步骤。没开始的文件也算进“16 files failed”，超过上限，所以没复跑（主干 `abb873b` 的任务书 rerun-cap 正是这件事）。`74-llama.mjs` 在这次和 affected 那次都过了。

### components.tsv 该写的行

全部是宽松许可或 OFL，按附件瘦身的新规矩都是“上游链接 + SHA-256”，不附源码：

| 组件 | 许可 | 上游与钉 | 源码 |
| --- | --- | --- | --- |
| llama.cpp `b13034`（含 ggml、ggml-webgpu、聊天网页自有代码） | MIT | <https://github.com/ggml-org/llama.cpp> 提交 `04a0341f21138bd25e19bc04ecfd4df38dd0866f`（按提交 `git fetch`，无归档 sha256） | 链接 + 提交 |
| llama-ui 预编包 `dist.tar.gz` `b13034` | MIT（npm 依赖见 `llama-ui-npm.md`） | <https://huggingface.co/buckets/ggml-org/llama-ui> sha256 `099e4891f610caa2801a404da0ae0e7f95af83a9c3294bc57bb59202cd290dc9` | 链接 + SHA-256 |
| 聊天网页的 139 个 npm 包 | 各自许可（DOMPurify 取 Apache-2.0；`@ggml-org/llama-brand` 为 `CC-BY-NC-4.0 AND MIT AND OFL-1.1`） | 上游同一提交的 `ui/apps/chat/package-lock.json`（各包 integrity 在其中） | 链接 + 锁文件 |
| Llama Sans / Llama Mono 字体 | OFL-1.1 | 同 llama.cpp 提交 `ui/lib/ui/src/lib/assets/fonts/` | 链接 + 提交 |
| `@ggml-org/llama-brand` 0.1.0（标志、PWA 图标、图标字形、`colors.css`） | `CC-BY-NC-4.0 AND MIT AND OFL-1.1`，按 `BRAND-USAGE.md` 注明出处转发 | npm 包，integrity 见锁文件 | 链接 + 锁文件 |
| nerdamer-prime、big-integer、decimal.js（`ui/apps/chat/src/lib/vendors/`） | MIT、Unlicense、MIT | 同 llama.cpp 提交 | 链接 + 提交 |
| cpp-httplib、nlohmann/json、xxHash、rotate-bits（`vendor/`） | MIT、MIT、BSD-2-Clause、MIT | 同 llama.cpp 提交 | 链接 + 提交 |
| stb_image、miniaudio、sha1、sha256、`common/base64.hpp`、`sheredom/subprocess.h` | 公有领域 / Unlicense | 同 llama.cpp 提交 | 不附文本，只列名 |
| OpenSSL 3.5.9 | Apache-2.0 | <https://openssl-library.org/> sha256 `603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a` | 链接 + SHA-256（python 已登记同一份） |
| dawn-headers `v20260908.214631` | BSD-3-Clause | <https://github.com/google/dawn> 提交 `94c3c9cc0d5fb2e85aebb370fa8d37b71aa34655`，包 sha256 `b8fad919ef0fe396aff97d0910844884d73f4dc8ab139da59623a7fadefa9b76`，`LICENSE` sha256 `0493f897193af1796d5054659f45ec7d4c5af648fa67a99f01d30e55cc805abc` | 链接 + SHA-256（只用头文件） |
| webgpu-headers、LLVM libc++/libc++abi、h5box `libwebgpu` | BSD-3-Clause、Apache-2.0 WITH LLVM-exception、Apache-2.0 OR MIT | 镜像 sysroot / 本仓库 | 同其他程序 |
| Node.js 24.24.0 | MIT | <https://nodejs.org/> sha256 `e18f625c…`（x64） | 只在构建机上跑，不进程序 |

`LICENSES/` 目录名建议用 `licenses/` 文件名去掉后缀分组：`llama.cpp`（含 `llama-ui-npm.md`、字体、brand、vendors 那几份）、`cpp-httplib`、`nlohmann-json`、`xxhash`、`rotate-bits`、`openssl`、`dawn-headers`、`webgpu-headers`。

## 工作站产物

| 路径（`~/h5box-toolchain/` 下） | 字节 | sha256 |
| --- | ---: | --- |
| `apps/apps-sc3s-llama.tgz` | 284,740,947 | `6093aa650694a176dfda13708ee2604154c706f439fd06fd8b2c29a2498f571b` |
| `apps/apps-sc3s-llama.files.txt`（158 行） | | `8dde3b57196954fb2155ec93776b3e8e4e9cfbe0dead52668bfa7c75b2c491b9` |
| `apps/apps-sc3s-llama.sha256` | | |
| `apps/apps-sc3s2-llama.tgz`（返工后，与上面逐字节相同）、`.files.txt`、`.sha256` | 284,740,947 | `6093aa650694a176dfda13708ee2604154c706f439fd06fd8b2c29a2498f571b` |
| `w315-llama/art/llama.wasm`（预处理后，包里的那份） | 26,092,597 | `dc47be81736307c31ca507ed00767e05ab050f22e4aea51849b8d15381227fcf` |
| `w315-llama/art/llama.raw.wasm`（链接后） | 32,212,214 | `7ec7ad8fe22c874393be120c758e92597e5bb7471b6708939cf4569b29b2dc6e` |
| `w315-llama/art/licenses/`、`art/versions.txt` | | 见 `w315-llama/SHA256SUMS` |
| `w315-llama/logs/` | | 各轮构建的输出、`build.log`、`openssl.log`、`ui.log`（返工的网页许可构建） |
| `w11-regress/results/w315-llama-*` | | 上面 6 轮回归的结果目录（各轮的 `.log` 也拷进了 `w315-llama/logs/`） |
| `w11-regress/results/w315-llama-99a920f-*`、`w315-llama-e9e9d14-*` | | 返工的回归（affected、Firefox 单跑、unit）；`.log` 也拷进了 `w315-llama/logs/` |

`w315-llama/` 已清到只剩产物与日志（`art/` 的 `licenses/`、`versions.txt` 是 `e9e9d14` 那次编的），`SHA256SUMS` 在其中（55 行）。

## 与任务书不同的做法

- 任务书说“登记进 `tools/userland.mjs`”：`ON_DEMAND` 里加 `{ app: 'llama' }` 什么也不做（程序本来就和其他程序一样进 `/usr/bin`，链接由 `CLI_ALIASES` 建，两处都写会重复），所以只在 `userland.mjs` 的 agent 说明（`RUNTIMES`）里加一行。
- 桌面没有登记程序的清单（llama 不是图形程序），`docs/agent.md` 没有程序清单：都没改。
- `prototypes/llama/` 里与新脚本重复的构建脚本、补丁和壳删掉了，量数脚本留着；`third-party-programs.md` 里“原型补丁”那条随之去掉 llama。

## 拿不准的

- Firefox 的页面崩溃（`Target crashed`）在首轮、返工两轮里都出现过，每次停在不同的非 llama 步骤上；同样只跑 Firefox 一道、分 8 片，首轮那次全过，返工这次崩了 3 片（见“返工”）。原因没查，宜单独开题。
- 首轮里 `99-display-deckcraft.mjs`（Chromium）与 `99-display-modeling.mjs`（Firefox）各失败一次，最终轮都过了；后者在别人的回归里也常失败。
- `llama-ui-npm.md` 里 `rehype-katex` 7.0.1 与 `remark-math` 6.0.0 只有标题（MIT）没有正文：两者的 npm 包里没有许可文件（许可只在上游 monorepo 根目录）。要补就得另按提交取 `remarkjs/remark-math` 的 `license`，这次没做。
- `tools/release/`（`THIRD-PARTY.md.in` 等）按任务书不改：发版前要补 llama 的条目与 `LICENSES/` 目录，交主会话。
