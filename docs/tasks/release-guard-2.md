# 发版许可守卫补洞第 2 轮（v0.11 发版前必须合入）

背景：`task/release-guard` 12-12 合入。复审（最高档）核过：上一轮点名的写法都已堵住，没有回归，现有表 0 FAIL。
但同类写法还有几处能让 GPL 组件或专有代码 0 FAIL 通过（main 上原本就有，不是上一轮引入的）。下面的行号指合入时的 main。

## 先读

- `AGENTS.md`（整份）、`docs/tasks/README.md`、`docs/third-party-programs.md` 顶部规则。
- `tools/release/`：`guard.awk`、`names.awk`、`says.awk`、`spdx.awk`、`check.sh`、`guard-test.sh`，
  以及 `components.tsv`、`THIRD-PARTY.md.in`、`NOTICE`；`git log` 里上一轮的报告（合入时删了，`git show <合入提交>^2:docs/tasks/release-guard.report.md`）。

## 分支

从 `origin/main` 开 `task/release-guard-2`，推到同名分支。本任务可以改 `tools/release/`。
只在终跑时用工作站：`~/h5box-toolchain/w316-asset-size/`，单核、加 nice，只用 0–15 号核。

## 要做（都要；每条一个以上反例进 `guard-test.sh`）

1. **crate 条目没锚定**（`guard.awk:93` `crates()`：含“链接的 crate”字样的条目整条跳过名字检查）。
   - 0 FAIL 的写法：`GNU Bash（不是链接的 crate）`、`GNU Bash 链接的 crate`、`Bash 链接的 crate`、
     `链接的 Rust crate（含 GNU Bash 与 GNU readline）`，以及 `Expat（C 库，不是链接的 crate）` 加 `omit expat`。
   - 改法：只有整条（去掉括号后）是 `[前缀 ]链接的[ Rust] crate` 时才算 crate 条目。
     前缀按“、”切开，每段必须是“各程序”或 `crates.tsv` 第 4 列里的程序；括号里每一项都要点到 `crates.tsv` 里的一个 crate。
2. **“的”前面为空的段被丢掉**（`names.awk:24`）：`pixman、的 GNU Bash`、`pixman，的 GNU Bash`、`pixman 与 的 GNU Bash` 0 FAIL。改为直接 FAIL。
3. **“不附：”是自由开关**（`guard.awk:162`）：源码格以“不附：”开头的行，既不要求 hosted 行，也不要求 omit 行。
   - 例：删掉 `hosted nodejs npm`，把 npm 的许可改成 GPL-3.0-or-later、源码格改成 `不附：<…>`，结果 0 FAIL；
     新加一行 GPL 的 `GNU foo`，源码格写“不附”，链进 `coreutils.wasm`，也是 0 FAIL。
   - 改法：“不附：”行的 LICENSES 目录必须有一条 `omit upstream` 行点名（现表 86 条都已有，不用改数据）。
4. **备注的识别词太窄**（`guard.awk:129-136`）：备注里写下面这些都 0 FAIL：
   - `文档按 GFDL`、`` 另有部分按 `APSL` ``、`另有部分闭源`、`仅限非商业使用`、`商业授权`
   - `保留所有权利`、`All rights reserved`、`来源不明`、`GNU 通用公共授权`、`Zlib（SDL3）、APSL（另一部分）`

   改法：
   - 把备注改成词白名单。备注里以两个以上大写字母开头、或含 `-` 的 ASCII 词，必须在许可单上，或在一张约 30 词的显式清单里。
     清单取现表实际用到的词：MIT、BSD、PSF、SCOWL、CGATS、ICC、IBM、CJK、GLFW、HACL、ICU4X、SWC、UNSCII、COPYING/LICENSE*、NOTICE、PATENTS、AND/OR、CC/BY/CC0 等。
   - 中文的“授权、权利、闭源、商业、商用、不明、未知”也要识别。
   - 格子里出现全角 ASCII（U+FF01–FF5E）或零宽字符（U+200B–200F、U+2060、U+FEFF）直接 FAIL。
   - 不带版本的 BUSL、MS-PL、NPL、ELv2、Commons Clause，全角的 `ＧＰＬ`，中间夹零宽字符的 `G​PL`，都要 FAIL。
   - 第 2 层同理：`MIT（部分文件按 CDDL / EPL / MS-RL / APSL）` 要 FAIL。
5. **通用的“-”说法能挂在任何行上**（`guard.awk:139-140`）：`Zlib（捆绑件另有许可，见“说明”）`、`Zlib（列的部分另按各自的许可）` 0 FAIL。
   每条“-”说法绑定到读过原文的那几行组件，别的行用就 FAIL。
6. **`guard-test.sh` 只断言 FAIL 行数大于 0**（:137-138）：例如 h2-bash-not-crate 的 FAIL 来自“C 程序”那项，而不是 GNU Bash。
   每个用例带一段期望的 FAIL 文字，对不上算用例失败。旧用例都补上。
7. 低的几条一并改：
   - 格数检查能被抵消（:150）：许可格写 `Zlib|LGPL-2.1-only`、同时删掉 URL 格，0 FAIL。加查 URL 格以 `<http` 开头。
   - `check.sh:308` 用 `ls -A` 查声明文件：路径是文件时，空文件也能过。改成要求非空（`-s`）。
   - `notes()` 与“的”是子串匹配（:174、:180），`pixman（含 a）` 能过。改成精确匹配。
   - “h5box 仓库”豁免（:162）：npm-packages 一行从不在第 1 层判，改成照常判。
   - `says.awk:17-19` 说法太窄：下面这些 0 命中，都要认出来：
     - `source attachment also holds Qhull`
     - `ships Qhull`
     - `源码附件里也有 Qhull`
     - `源码包里有 Qhull`
     - `Qhull 的源码在附件里`
8. 文字照实：
   - `docs/third-party-programs.md:243` 的规则段与守卫对齐：“单上没有的都 FAIL”“凡…都 FAIL”“只有‘链接的 crate’…按 crate 算”这三句；
     Artistic-2.0 在守卫里属弱许可单，不在宽松单。
   - `NOTICE:122` 与 `docs/releases/v0.11.0.md:9` 说给出“每个组件的上游地址与 sha256”，对 certifi 只能借 CPython 那一行成立，照实改。

## 验收

- 上面每个反例在合入时的 main 上 0 FAIL、改后 FAIL，用守卫原样跑；现有表 0 FAIL；`guard-test.sh` 全部用例按期望的 FAIL 文字通过。
- 工作站用 `release.sh` 连跑两遍：CHECK-DONE、0 FAIL，附件与 SHA256SUMS 逐字节相同。
  再与上一轮终跑的附件比较，只允许改过的文档不同（上一轮的值：`h5box-apps-0.11.0.tar.xz` `7ff879a5…`，`-source.tar` `6a055f0a…`）。
- 报告写在 `docs/tasks/release-guard-2.report.md`，附命令和原样输出的关键行；做不到的写明原因。

## 不做

- 不改程序包内容和瘦身范围；不碰 llama 的登记（`docs/tasks/llama-licenses.md`，本任务合入后再派）。
