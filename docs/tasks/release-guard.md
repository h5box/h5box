# 发版许可守卫补洞（v0.11 发版前必须合入）

背景：附件瘦身（`task/asset-size`）12-12 合入。现在的表都过守卫，复审（最高档）也核过：v0.11 的数据本身合规。
但守卫还有几处能静默放过的洞，数据一改就漏；随 dist 发出的 NOTICE 里还有一句不实。下面的行号指合入时的 main。

## 先读

- `AGENTS.md`（整份）、`docs/tasks/README.md`、`docs/third-party-programs.md` 顶部规则。
- `tools/release/`：`check.sh`、`guard.awk`、`spdx.awk`、`lib.sh`、`stage.sh`、`finalize.sh`、`release.sh`，
  以及 `components.tsv`、`THIRD-PARTY.md.in`、`README-src.md.in`、`README-bin.md.in`、`NOTICE`。

## 分支

从 `origin/main` 开 `task/release-guard`，推到同名分支。只在终跑时用工作站：`~/h5box-toolchain/w316-asset-size/`，单核、加 nice，只用 0–15 号核。

## 要做

1. **表达式为空或以括号开头的直接放过**（`guard.awk` 的 `headlen()` 把半角 `(` 与全角 `（` 都当备注开头，`expr()` 得到空串，
   judge 把空串当“成立”）。`(Apache-2.0 OR MIT) AND LGPL-2.1-only`、`(Vim)`、`（Vim 许可）`、空格子都是 0 FAIL；
   第 2 层同样（把 git 两个文件的许可写成 `(GPL-2.0-only)（…）` 后 `omit upstream expat` 0 FAIL）。改法：空表达式判 FAIL，
   不在半角括号处截断表达式。
2. **名字用“、”“ 与 ”连写会把组件藏起来**（`guard.awk` 的前缀匹配）：`git-remote-http.wasm` 写成 `zlib、Expat`，
   `foot.wasm` 写成 `pixman、GNU Bash` 或 `pixman 与 GNU readline` 都是 0 FAIL，而“、”正是表里自己的列举写法。
   改成按“、”“与”“,”切开后精确匹配，对不上的照样 FAIL。
3. **crate 一级的 copyleft 没查**：`omit crates <prog>` 只查程序自己的许可。用合成的 `crates.tsv` 试过：GPL crate 与 MIT crate
   同链进一个程序时，MIT 那个照样被移出；`skip()` 还把“文件”表里含 “crate” 的条目整条跳过（`链接的 Rust crate（含 … GPL-3.0-only 的 gplcrate）` 0 FAIL）。
   改成对每个 `omit crates` 的程序，逐个判它链进的 crate；含 copyleft 的程序整组不可略。
4. **NOTICE 里的不实一句**：`NOTICE` 说源码附件里有未改的 Qhull 8.0.2（`upstream/qhull/`），而 `components.tsv` 已略去它。改掉；
   `check.sh` 扫“在源码附件里”这类说法时把 `NOTICE` 也算进去（现在只扫 THIRD-PARTY 与两份 README）。
5. 低的几条一并改：
   - 第 1 层的拒绝名单比弱 copyleft 名单窄：备注里写 Vim、Ruby、CC BY-NC-SA、CPL、`LicenseRef-` 的都放过了，两份名单对齐。
   - `linux-uapi` 一行多出第 4 列时静默跳过检查（`onote = NF >= 3` 与 `check.sh` 的 `NF == 3` 不一致）：只认恰好 3 列。
   - 可重复的锁只在 `release.sh` 里：把 `unset XZ_OPT XZ_DEFAULTS GZIP TAR_OPTIONS`、`LC_ALL=C`、`umask 022` 放进 `lib.sh`（或每个脚本开头），
     `--mode` 用 `go+rX`（现在 umask 077 时目录成 `drwxr--r--`）。
   - 源码藏在别的组件上游目录里的（npm 在 `upstream/nodejs/` 里，Artistic-2.0；pip 的 certifi 在 `upstream/python/` 里，MPL-2.0）：
     守卫要能看到，略去宿主组件时对它们也判。
   - 文字：`docs/third-party-programs.md` wordcraft、gridcraft 两行仍写“源码全附”；`README-src.md.in` 按标签取 GitHub 归档的清单漏了
     OpenJPEG、libraqm、SheenBidi、Qhull；Windows 11 自带 tar 能解 xz 只对 2023 年后的更新成立；`README-bin.md.in` 说“别的组件的源码不附”，
     而 Vim 一组、khronos、webgpu-headers 也附着。

## 验收

- 每个洞一个反例，在合入时的 main 上 0 FAIL、改后 FAIL，用守卫原样跑（复审的测试件在 `check.sh` 里，抽出的写法见报告）；
  现有表仍是 0 FAIL。
- 工作站用 `release.sh` 连跑两遍，CHECK-DONE、0 FAIL，附件与 SHA256SUMS 逐字节相同，并与合入时的附件比较：只有改过的文档不同。
  单跑 `stage.sh`/`finalize.sh` 在 `XZ_OPT=-e`、umask 077 下产物不变。
- 报告附命令与原样输出的关键行。

## 不做

- 不改程序包内容、不改瘦身的范围；不碰 llama 的登记（另有 `docs/tasks/llama-licenses.md`，本任务合入后再做）。
