# release-guard 报告

分支 `task/release-guard`，从 `origin/main` `7318eaa` 开。拿不准的见 `release-guard.questions.md`。

## 做了什么

| 洞 | 改法 |
| --- | --- |
| 1 表达式为空或以括号开头 | `guard.awk` 的 `headlen()` 只在全角“（；，。”处截断，半角括号属于表达式；`judge()` 遇空表达式判 FAIL（“no licence (the expression is empty)”）。第 2 层同样用 `judge()` |
| 2 “、”“ 与 ”连写藏组件 | `names()` 把“文件”条目按“, ”“、”“ 与 ”“，”拆开，逐个与“组件”行的名字（同样拆开、去掉括号与“的”之后的说明）精确比；对不上即 FAIL。括号用 `index()` 扫（`LC_ALL=C` 下多字节字符进不了方括号类）。`THIRD-PARTY.md.in` 里靠前缀才对得上的 8 种条目改成“名字（说明）”，如“Wayland 的 libwayland…”→“Wayland（libwayland…）” |
| 3 crate 级 copyleft | 守卫读 `crates.tsv`：每个 `omit crates` 的程序，它链的每个 crate 都要在宽松或弱许可单上，否则整组不可略；一个也没链也 FAIL。`skip()` 删去，“文件”里写 crate 的条目照判它括号里的许可 |
| 4 NOTICE 的 Qhull | 改成“源码附件不带 Qhull；THIRD-PARTY.md 给上游归档与 SHA-256，以及 qhull-143.patch 的改动、作者与日期”。`check.sh` 的“说 upstream/<c>/ 在附件里”的扫描抽成 `lib.sh` 的 `says_there()`，NOTICE 算进去 |
| 5a 拒绝单与弱许可单对齐 | 拒绝单加 Artistic、Vim、Ubuntu font、EPL、CPL、CDDL、Ruby、copyleft、MS-RL、RPL、CC BY-NC / non-commercial；备注里的 `LicenseRef-…` 当标识判；弱许可单加 Vim、Ubuntu-font-1.0；宽松单加 MIT-0；`spdx.awk` 把带 `+` 的标识当它本身 |
| 5b linux-uapi 第 4 列 | 只认恰好 3 列，多一列 FAIL（“has 4 columns, not 2 or 3”）；`noted` 收进 `lib.sh` 的 `guard_noted`，`check.sh` 与守卫共用 |
| 5c 可复现的锁 | `unset XZ_OPT XZ_DEFAULTS GZIP TAR_OPTIONS`、`LC_ALL=C`、`umask 022` 从 `release.sh` 移进 `lib.sh` 顶部；`stage.sh`、`check.sh` 一开头就读它，`finalize.sh` 也改为读它。`--mode` 改 `u+rw,go+rX,go-w`（`finalize.sh` 与 `lib.sh` 的 `part()`） |
| 5d 藏在别人上游目录里的 | `components.tsv` 新行 `hosted <宿主> <名字> <许可> <apps/ 里的文件> [as-is]`：npm（nodejs，Artistic-2.0，`npm.tar.gz`）、certifi（python，MPL-2.0，`python3-lib.tar.gz`）。宿主被略去时守卫判它的许可和 `LICENSES/<名字>/` 的行；`as-is` 才许弱许可。`check.sh` 另核宿主已附或已略、文件在 |
| 5e 文字 | `docs/third-party-programs.md` wordcraft、gridcraft 两行改“程序源码不附…libdbus（AFL-2.1）源码附”；标签归档清单（`README-src.md.in` 与手册）加 OpenJPEG、libraqm、SheenBidi、Qhull；Windows 11 的 tar 限定“2023 年以后更新过的”（`finalize.sh`、`docs/releases/v0.11.0.md`）；`README-bin.md.in` 写明 Vim 一组、Khronos 头文件、webgpu-headers 另附；手册的守卫规则段与反证段按新规则改 |

**固化成测试（不是再堆文字）**：新增 `tools/release/guard-test.sh <THIRD-PARTY.md> <crates.tsv> <NOTICE>`。它在给的表上
逐个改出反例：原表必须 0 FAIL，每个反例都必须 FAIL，否则非零退出。`check.sh` 每次发版都在本次的表上跑它，并列出 `ok` 行。
它覆盖这次的 21 个反例，加上首审的 5 个。`GUARD_OLD=<目录>` 换用旧的 `guard.awk`/`spdx.awk`，按旧 `check.sh` 的读法只数 FAIL，
用来证明旧守卫放过这些反例。

**名字精确匹配后发现的一处**：harfbuzz-subset 在“文件”表里没有自己的行。旧守卫靠前缀把它配到 matplotlib 的“HarfBuzz”上。
它的组件名括号里写着“构建时”，现在按“只在构建机上跑”豁免第 2 层，打印 `layer 1 checked; only a build runs it`（见 questions 第 3 条）。

## 验收

### 反例：合入时的 main 0 FAIL，改后 FAIL

抽法：`guard-test.sh` 自带全部反例，每个是对表的一处改动（`python3` 只替换一次，找不到原文就报错）。旧守卫取自 `git show origin/main:tools/release/{guard.awk,spdx.awk}`，
表用合入时 main 出的附件（工作站 `out/h5box-apps-0.11.0.tar.xz` 里的 `THIRD-PARTY.md`、`crates.tsv`），NOTICE 用 main 的。

```
$ GUARD_OLD=old TMPD=t sh tools/release/guard-test.sh <main 的 THIRD-PARTY.md> <crates.tsv> <main 的 NOTICE>
```

新守卫的结果取自工作站终跑 `check.sh` 的输出（`logs/rg-final1.log`，在本次真正出的表上）：

| 反例 | 洞 | main | 改后（首条 FAIL，截断） |
| --- | --- | --- | --- |
| as-is（原表） | — | 0 | 0 FAIL |
| expr-and-lgpl：SDL3 许可写 `(Apache-2.0 OR MIT) AND LGPL-2.1-only` | 1 | 0 | 15 行：`sdl3 is omitted, but 组件 SDL3 is under (Apache-2.0 OR MIT) AND LGPL-2.1-only` |
| expr-paren-vim：`(Vim)` | 1 | 0 | 1 行：`… is under (Vim)` |
| expr-bracket-only：`（Vim 许可）` | 1 | 0 | 15 行：`… is under no licence (the expression is empty)` |
| expr-empty：空格子 | 1 | 0 | 15 行：同上 |
| layer2-paren：Git 一族写 `(GPL-2.0-only)（…）`，加 `omit upstream expat` | 1 | 0 | 2 行：`expat goes into git-remote-http.wasm, whose licence is (GPL-2.0-only)` |
| names-zlib-expat：`zlib、Expat`，加 `omit upstream expat` | 2 | 0 | 2 行：`expat goes into git-remote-http.wasm, whose licence is GPL-2.0-only` |
| names-pixman-bash：`pixman、GNU Bash` | 2 | 0 | 9 行：`freetype goes into foot.wasm, with GNU Bash (…): GPL-3.0-or-later` |
| names-pixman-readline：`pixman 与 GNU readline` | 2 | 0 | 1 行：`文件 foot.wasm: GNU readline (of pixman 与 GNU readline) is the name of no row of 组件` |
| crate-gpl：`crates.tsv` 加 `gplcrate 1.0.0 GPL-3.0-only wordcraft` | 3 | 0 | 1 行：`the program wordcraft (omit crates) links the crate gplcrate 1.0.0, under GPL-3.0-only` |
| crate-entry-gpl：wordcraft.wasm 条目加 `链接的 Rust crate（含 GPL-3.0-only 的 gplcrate）` | 3 | 0 | 27 行：`craft-libs goes into wordcraft.wasm, with 链接的 Rust crate（…）: gpl` |
| notice-qhull：NOTICE 说 `upstream/qhull/` 在附件里 | 4 | 0 | 1 行：`says …/notice: The release's source attachment holds Qhull 8.0.2 unmodified (upstream/qhull/).` |
| remarks-vim：`Zlib（另有部分按 Vim 许可）` | 5a | 0 | 1 行：`… is under vim` |
| remarks-ruby | 5a | 0 | 1 行：`… is under ruby` |
| remarks-by-nc-sa：`CC BY-NC-SA 4.0` | 5a | 0 | 15 行：`… is under by-nc` |
| remarks-cpl | 5a | 0 | 1 行：`… is under cpl` |
| remarks-licenseref：`LicenseRef-Proprietary` | 5a | 0 | 15 行：`… is under LicenseRef-Proprietary` |
| uapi-four-columns：linux-uapi 行多一列 | 5b | 0 | 9 行：`omit upstream linux-uapi has 4 columns, not 2 or 3` |
| hosted-npm-gpl：npm 的组件行写 GPL-3.0-or-later | 5d | 0 | 1 行：`nodejs is omitted, and so is npm, whose source is in it (as-is): 组件 npm is under GPL-3.0-or-later` |
| hosted-certifi-gpl：certifi 的 hosted 行写 GPL-3.0-only | 5d | 0 | 1 行：`python is omitted, and so is certifi, … under GPL-3.0-only` |
| hosted-certifi-not-as-is：去掉 `as-is` | 5d | 0 | 1 行：`python is omitted, and so is certifi, whose source is in it, under MPL-2.0` |
| omit-vim（首审） | — | 1 | 1 行：`vim is omitted, but 组件 Vim（…） is under Vim` |
| omit-ffmpeg-note（首审） | — | 5 | 5 行：`omit upstream ffmpeg has a licence note, which only linux-uapi may have` |
| anyx-mit（首审） | — | 1 | 1 行：`组件 libdbus（…）: 按 MIT 用, which is no branch of AFL-2.1 OR GPL-2.0-or-later` |
| crate-program-gpl（首审） | — | 5 | 5 行：`wl-clipboard-rs goes into wl-copy.wasm…, whose licence is GPL-3.0-or-later` |
| name-unmatched（首审） | — | 1 | 4 行：`文件 sdl3-demo.wasm: readline (of readline（GPL-3.0-or-later）) is the name of no row of 组件` |

main 侧原样输出（节选）：

```
as-is: 0 FAIL lines
expr-and-lgpl: 0 FAIL lines
…（洞 1–5 的 21 个反例都是 0）
hosted-certifi-not-as-is: 0 FAIL lines
omit-vim: 1 FAIL lines, FAIL vim is omitted, but 组件 Vim（WALI 项目预编译，未改源码） is under Vim
omit-ffmpeg-note: 5 FAIL lines, FAIL omit upstream ffmpeg has a licence note, which only linux-uapi may have
```

### 工作站终跑

`~/h5box-toolchain/w316-asset-size/`。仓库取 main 加本分支提交（bundle），inputs 同上一任务。`scripts/run.sh` 跑 `timeout 3600 nice -n 19 taskset -c 15 sh release.sh 0.11.0 2026-12-12`；
`scripts/final.sh` 在 15 号核上先后跑两遍。

```
final1 exit 0
final2 exit 0
same h5box-apps-0.11.0.tar.xz
same h5box-apps-0.11.0-source.tar
same SHA256SUMS
same archive/SHA256SUMS
-rw-r--r-- 1 admin admin 267827200 Dec 12 18:14 rel/final1/h5box-apps-0.11.0-source.tar
-rw-r--r-- 1 admin admin 205977148 Dec 12 18:14 rel/final1/h5box-apps-0.11.0.tar.xz
1956067ea9c4baf139bc3f805ce678d64fa21ef8153fea0cb7667ada9b1b1cc5  h5box-apps-0.11.0.tar.xz
99daf9666a5b74d7232212a7453cb1bd971c3e000c765a0586c561b32637de68  h5box-apps-0.11.0-source.tar
```

两遍的 `check.sh` 都是 `grep -c '^FAIL'` → 0，`CHECK-DONE`，分别用时 684 s、688 s。守卫的输出里有 `nodejs: 1 rows of 组件, 1 hosted, …`、
`python: 1 rows of 组件, 1 hosted, …` 和 `harfbuzz-subset: … layer 1 checked; only a build runs it`，guard-test 的 26 行都是 `ok`。

与合入时的附件（`out/`：xz `60a1af6a…`，源码包 `4a52b353…`）逐文件比 sha256（`scripts/cmp-merged.sh`）：

```
files: 2718 merged, 2718 now
```

有差异的只有 `h5box-apps-0.11.0/README.md`、`THIRD-PARTY.md`、`SHA256SUMS`，以及 `h5box-apps-0.11.0-source/README.md`、`SHA256SUMS`，都是改过的文档或随之变的校验文件。
`tar -tv` 的权限与属主统计相同（`modes and owners: same`）。xz 大 17,344 B（205,959,804 → 205,977,148），是文档改动带来的；源码包大小不变。

### 单跑 stage.sh、finalize.sh

`scripts/alone.sh`：不经 `release.sh`，先单跑 `stage.sh`，再单跑 `finalize.sh`。环境是 `XZ_OPT=-e`、`TAR_OPTIONS=--owner=5`、`LC_ALL=de_DE.UTF-8`、`umask 077`，
同在 15 号核、nice 19。产物与终跑第一遍比：

```
stage.sh exit 0
finalize.sh exit 0
same h5box-apps-0.11.0.tar.xz
same h5box-apps-0.11.0-source.tar
same SHA256SUMS
ALONE-DONE
```

本地另用一个假 stage 比过：main 的 `finalize.sh` 在 umask 022 下出的包，与新 `finalize.sh` 在 umask 077、`XZ_OPT=-e`、`TAR_OPTIONS=--owner=5` 下出的，
两份 sha256 相同；main 的在 umask 077 下目录是 `drwxr--r--`、sha256 不同，新的是 `drwxr-xr-x`。

## 没做的、与任务书不同的

- 程序包内容与瘦身范围未改；llama 的登记未碰。
- THIRD-PARTY.md 的“文件”表有 8 种条目改了写法（名字加括号说明），这是程序包里的文档，不是程序。
- 工作站上的终跑用一个核、先后两遍（上一任务是两核并行）。
- 工作站交付前已清理：删了 `repo/`、`inputs/`（硬链接）、`rel/` 和上一任务留下的 `fx.tgz`。留下 `out/`（合入时的附件）、`out-rg/`（本次的两个附件、
  `SHA256SUMS`、`archive-SHA256SUMS`）、`logs/rg-*.log` 和 `scripts/`。
