# llama 的许可补全与发版登记（v0.11 发版前必须合入）

背景：`task/llama` 12-12 合入，`tools/toolchain/build-llama.sh` 编 `llama.wasm` 时在旁边出 `licenses/`（16 个文件）与 `versions.txt`。
复审（最高档）认可了字体、标志、vendor 许可与 CA 的改法，但下面几处缺口让发版不合规；它们只能在构建脚本里补
（发版只是照搬 `licenses/`）。另外 llama 还没登记进 `tools/release/`，发版附件里没有它的条目。

## 先读

- `AGENTS.md`（整份）、`docs/tasks/README.md`、`docs/third-party-programs.md`（顶部规则与 `llama.wasm` 一行）。
- `docs/llama.md`、`docs/toolchain.md` 的 llama 一节；`tools/toolchain/build-llama.sh`、`tools/toolchain/llama/vite-licenses.ts`。
- `tools/release/`（`components.tsv`、`THIRD-PARTY.md.in`、`stage.sh`、`check.sh`）与附件瘦身合入后的规则（`task/asset-size`：
  宽松许可“上游链接 + SHA-256”、不附源码，copyleft 照附）。

## 分支

发版守卫补洞（`task/release-guard`）合入后，从 `origin/main` 开 `task/llama-licenses`，推到同名分支。要工作站重编（只为出 `licenses/`）。

## 要做

1. **CSS 引进的包**：`vite-licenses.ts` 只走 JS 块的 `moduleIds`，Tailwind 自己处理的 `@import`、`@plugin` 不进图。
   上游 `ui/apps/chat/src/app.css` 引了 `tailwindcss`、`@tailwindcss/forms`、`@tailwindcss/typography`、`tw-animate-css`，
   HF 包的 `_app/immutable/assets/0.*.css` 里都有它们的代码，清单里没有。按机制补（从 CSS 管线收），不手写四行；
   补完用 HF 包的 CSS 横幅与特征串核对。
2. **只有标题没有正文的两条**：`rehype-katex` 7.0.1、`remark-math` 6.0.0 的 npm 包里没有许可文件，按对应版本的标签
   从 `remarkjs/remark-math` 取 `license`（钉提交与 sha256）。清单生成时遇到没有正文的条目直接报错，不再静默。
3. **NOTICE**：Apache-2.0 §4(d) 要随附 NOTICE。插件只取第一个 `LICEN[CS]E`/`COPYING`，`dexie` 4.4.3 的 `NOTICE` 丢了。
   改成有 `NOTICE` 一并收（全部 139 个包里现在只有 dexie 有）。
4. **清单与嵌进去的网页对得上**：现在只靠一次手工实验说“本地重编与 HF 预编包一致”。在容器里按上游 CI 的检出路径编网页副本，
   `_app/immutable/` 与 HF 包逐字节比对，不一致即构建失败。清单生成前删掉旧的 `llama-ui-npm.md`（免得插件没写时旧文件混过检查）。
5. **记录写实**：
   - KaTeX 内嵌的 20 个字体是 OFL-1.1（不是 MIT），在 `versions.txt` 与 `third-party-programs.md` 写明。
   - `hf-logo.svg` 与 `recommended-mcp/` 的标志一样，是他人商标，按上游原样转发，写进同一条说明。
   - 标志出处：`licenses/` 里写明 `https://github.com/ggml-org/llama-brand`（`BRAND-USAGE.md` 要求在随附的说明里点名来源，
     它自己只写“this repository”）。12-01 的“上游品牌许可文件不放进程序包”针对的是标志已剥掉的程序；llama 的标志随网页进了程序，
     它的许可与 `BRAND-USAGE.md` 必须随附。报告里写一句这个区别。
   - `third-party-programs.md` 的 llama 一行：删掉“按实际打包生成清单与原文”（补完前不实）；OFL 的写法与其他 OFL 行、瘦身规则一致。
   - `json.hpp` 内嵌的 Hoehrmann（MIT）、Loitsch（MIT）、Abseil（Apache-2.0）、Hedley（CC0）声明，`ggml-cpu/ops.cpp` 的 YaRN（MIT）声明，
     `ui/apps/chat/LICENSE`：补进 `licenses/`。
6. **源码记录**：HF 的 `dist.tar.gz` 所在路径会被上游重发覆盖，“链接 + SHA-256”可能失效。这个包 2.7 MB，放进源码附件（钉 sha256）。
7. **发版登记**：`components.tsv`、`THIRD-PARTY.md.in`、`LICENSES/` 按下表登记（表出自 llama 报告），`check.sh` 的守卫
   （白名单、“按 X 用”的 OR 分支）要认得 DOMPurify 取 Apache-2.0 与 `CC-BY-NC-4.0 AND MIT AND OFL-1.1` 这两行，不加例外绕过。
8. `tools/nodejs/fetch-fixtures.mjs`：llama 夹具取不到只警告可以，sha256 不符必须报错（现在也降成了警告，测试随之静默跳过）。

| 组件 | 许可 | 上游与钉 | 源码 |
| --- | --- | --- | --- |
| llama.cpp `b13034`（含 ggml、ggml-webgpu、聊天网页自有代码） | MIT | `ggml-org/llama.cpp` 提交 `04a0341f21138bd25e19bc04ecfd4df38dd0866f` | 链接 + 提交 |
| llama-ui 预编包 `dist.tar.gz` `b13034` | MIT（npm 依赖见 `llama-ui-npm.md`） | `huggingface.co/buckets/ggml-org/llama-ui`，sha256 `099e4891f610caa2801a404da0ae0e7f95af83a9c3294bc57bb59202cd290dc9` | 随源码附件（第 6 条） |
| 聊天网页的 npm 包 | 各自许可（DOMPurify 取 Apache-2.0；`@ggml-org/llama-brand` 为 `CC-BY-NC-4.0 AND MIT AND OFL-1.1`） | 同一提交的 `ui/apps/chat/package-lock.json` | 链接 + 锁文件 |
| Llama Sans / Llama Mono 字体 | OFL-1.1 | 同提交 `ui/lib/ui/src/lib/assets/fonts/` | 链接 + 提交 |
| `@ggml-org/llama-brand` 0.1.0（标志、PWA 图标、图标字形、`colors.css`） | `CC-BY-NC-4.0 AND MIT AND OFL-1.1`，按 `BRAND-USAGE.md` 注明出处转发 | npm，integrity 见锁文件 | 链接 + 锁文件 |
| nerdamer-prime、big-integer、decimal.js（`ui/apps/chat/src/lib/vendors/`） | MIT、Unlicense、MIT | 同提交 | 链接 + 提交 |
| cpp-httplib、nlohmann/json、xxHash、rotate-bits（`vendor/`） | MIT、MIT、BSD-2-Clause、MIT | 同提交 | 链接 + 提交 |
| stb_image、miniaudio、sha1、sha256、`common/base64.hpp`、`sheredom/subprocess.h` | 公有领域 / Unlicense | 同提交 | 只列名 |
| OpenSSL 3.5.9 | Apache-2.0 | sha256 `603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a` | 链接 + SHA-256（python 已登记同一份） |
| dawn-headers `v20260908.214631` | BSD-3-Clause | `google/dawn` 提交 `94c3c9cc0d5fb2e85aebb370fa8d37b71aa34655`，包 sha256 `b8fad919ef0fe396aff97d0910844884d73f4dc8ab139da59623a7fadefa9b76` | 链接 + SHA-256（只用头文件） |
| webgpu-headers、LLVM libc++/libc++abi、h5box `libwebgpu` | BSD-3-Clause、Apache-2.0 WITH LLVM-exception、Apache-2.0 OR MIT | 镜像 sysroot / 本仓库 | 同其他程序 |

`LICENSES/` 分组建议：`llama.cpp`（含 `llama-ui-npm.md`、字体、brand、vendors 那几份）、`cpp-httplib`、`nlohmann-json`、`xxhash`、
`rotate-bits`、`openssl`、`dawn-headers`、`webgpu-headers`。

## 验收

- 工作站两次干净重编：`llama.wasm` sha256 仍是 `7ec7ad8fe22c874393be120c758e92597e5bb7471b6708939cf4569b29b2dc6e`（程序不变），
  两次 `licenses/` 逐字节相同；第 4 条的比对在构建日志里有一行结论；故意改坏一个 `_app/immutable` 文件，构建失败。
- `llama-ui-npm.md` 里没有空正文的条目；四个 CSS 包、两条 remark/rehype、dexie 的 NOTICE 都在。
- 发版脚本带 llama 的程序包干跑一遍（`release.sh` 到 `check.sh` 过），`THIRD-PARTY.md` 与 `LICENSES/` 里有上表各项。
- 报告附命令与原样输出的关键行，逐条对应上面 8 条。

## 不做

- 不改 `llama.wasm` 的编法、不自己编网页嵌进去、不改 llama 的测试；不碰内核与回归脚本。
