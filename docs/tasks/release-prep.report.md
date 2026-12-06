# 发版脚本叠到 0.8.0 上并预演（第一段）交付报告

- 分支：`task/release-prep`（基于 `win/main` `a8103726`）
- 报告生成时间：2026-12-06 07:17 CST（预演日期参数 UTC `2026-12-05`，标记版本 `0.9.0`）
- 范围：第一段（`docs/tasks/release-prep.md`“要做”1–7；第二段“演示”“PDF”待合入后由主会话另行通知）
- 仓库外草稿：`~/h5box-toolchain/w72-rel-prep/record/release-notes-draft.md`（不入库）

## 1. 做了什么

### 1.1 `tools/release/` 改动

- **`tools/release/release.sh`**：文件头说明的上一版与默认程序包示例由 `0.7.0` / `apps-sc2b.tgz` 改为 `0.8.0` / `apps-sc3d-frame.tgz`。
- **`tools/release/stage.sh`**：
  - `RELEASE_PREV_VERSION` 默认值 `0.7.0` → `0.8.0`；文件头说明同步到 `apps-sc3d-frame.tgz`。
  - `NODE_COMMIT=560dd10`、`NODE_SHA256=4ac07f1ced82aacdaa09a82fae6216886b3e63e24199ec51c4b72f552afa9757`（8,298,004 字节，说明见第 5 节）。
  - `PATCHES_COMMIT=560dd10`（共 94 个补丁：相对 `5f9bdc8` 新增 `gridcraft-box-frame.patch`、`gridcraft-one-program.patch`、`rust-std-wali-spawn.patch`、`wordcraft-one-program.patch`，更新 `wali-musl-posix-spawn-fork.patch`）。
  - `DROPPED` 更新为 `./h5box/h5box-366d3dc.tar.gz ./h5box/h5box-85545e2.tar.gz ./h5box/h5box-d005a88.tar.gz ./rust/wordcraft-cli.crates.txt ./rust/gridcraft-cli.crates.txt ./rust/wordcraft.crates.txt ./rust/gridcraft.crates.txt`。
  - 新增 `DROPPED_PROGS='wordcraft-cli gridcraft-cli'` 与 `strip_progs()`：合并 `OLD_BIN/LICENSES/rust-crates/crates.tsv` 与 `OLD_SRC/rust/crates/crates.tsv` 前剔除第 4 列中已从程序包移除的 Rust 程序名（两 CLI 依赖的所有 crate 均被合一后的 `wordcraft`/`gridcraft` 链接，不产生孤立 crate 或改变略去集合）。
  - 移除 `WORDCRAFT_CLI_COMMIT`、`GRIDCRAFT_CLI_COMMIT` 及其模板替换，移除 0.6.0 → 0.7.0 遗留的 `assets/app-icon` 清理。
- **`tools/release/components.tsv`**：
  - `pin d005a88 build-dbus.sh dbus_sha256` 换为 `pin 05a16fb build-dbus.sh dbus_sha256` 与 `pin 560dd10 build-dbus.sh dbus_sha256`。
  - 新增 13 条 `pin 98f684d` 覆盖 `sc3` 上重编的 11 个程序及 `Dockerfile`/`rust/Dockerfile`（`build-sqlite3.sh`、`build-make.sh`、`build-infozip.sh`（仅 `zip`）、`build-sed.sh`、`build-patch.sh`、`build-ncurses.sh`、`build-xz.sh`、`build-procps.sh`、`rust/build-ripgrep.sh`、`rust/build-fd.sh`、`rust/build-wl-clipboard.sh`、`Dockerfile`、`rust/Dockerfile`）。
  - `cargo`：`wl-paste` → `98f684d`，`wordcraft` → `05a16fb`，`gridcraft` → `560dd10`；删除 `cargo wordcraft-cli`、`cargo gridcraft-cli` 及对应的两条 `omit crates`。
- **`tools/release/check.sh`**：
  - `RELEASE_PREV_VERSION` 默认值 `0.7.0` → `0.8.0`。
  - 新增 3 项通用检查（覆盖“移除程序”与“新增补丁”两类新情形）：
    1. 反向检查 `THIRD-PARTY.md`“文件”表：`apps/` 中已不存在的文件若仍留在“文件”表里报 `FAIL`。
    2. 活跃 Rust 程序集合检查：两份 `crates.tsv` 第 4 列、`components.tsv` 的 `omit crates` 行以及源码附件 `rust/*.crates.txt` 若残留已移除程序均报 `FAIL`。
    3. 补丁存在检查：`THIRD-PARTY.md`“组件”表第 7 列提到的每个 `.patch` 名字或通配必须在 `$S/patches/` 至少匹配到一个文件，否则报 `FAIL`。
- **`tools/release/README-bin.md.in`、`README-src.md.in`、`THIRD-PARTY.md.in`**：同步合一后的 WordCraft / GridCraft（移除独立 `*-cli.wasm`，写明 `mkrootfs.mjs` 自动建 `*-cli` 符号链接与 GridCraft 一律由盒子画框）、`sc3` 上重编的 11 个程序与新补丁、`fonts-office.tar.gz` 沿用 `fb83b04`、`h5box` 树与构建记录。

### 1.2 文档与草稿

- **`docs/third-party-programs.md`**：“出附件：`tools/release/`”一节更新脚本现状、记本次 0.9.0 第一段预演、将已发版本（0.8.0、0.7.0、0.6.0、0.5.0、0.4.0）的预演／试做记录各压为 1–2 行，将“下一个版本开始准备时先改”改写为第二段（DeckCraft、PdfCraft 与发版回归后重钉 `NODE_*`），更新 `PATCHES_COMMIT` 当前引用为 `560dd10`。
- **`docs/handover.md`**：第 7 节最后一条更新为第一段已完成、第二段待合入后继续。
- **`~/h5box-toolchain/w72-rel-prep/record/release-notes-draft.md`**（不入库）：按 `w55-rel080/record/release-notes-0.8.0.md` 节次起草 `10ce817..a810372` 之间的主干改动，逐条核对文档与代码；版本号写 `<版本>`，附件与验证数字留空。

## 2. 预演结果与耗时

输入目录：`~/h5box-toolchain/w72-rel-prep/inputs`（由 `w55-rel080/inputs` 复制后更新 `node/` 为回归缓存 `7cbb94c58c9656e9-103b9acff33a0d0f`，`h5box-src/` 去掉 `h5box-{366d3dc,85545e2,d005a88}.tar.gz` 并新增 `git archive` 生成的 `toolchain-{05a16fb,98f684d,560dd10}.tar.gz` 与 `h5box-{05a16fb,560dd10}.tar.gz`，`wheels/` 去掉 `{wordcraft,gridcraft}-cli.crates.txt` 并换成 `w59-onebin`、`w70-gridcraft-frame` 构建输出的 `wordcraft.crates.txt`、`gridcraft.crates.txt`）。

运行脚本：`~/h5box-toolchain/w72-rel-prep/record/run.sh <out> 2026-12-05`（套 `taskset -c 0-15`，`RELEASE_PREV=~/h5box-toolchain/w55-rel080/out-1/stage`，`RELEASE_APPS=~/h5box-toolchain/w10/apps-sc3d-frame.tgz`）。

### 2.1 两遍耗时与 `check.sh` 统计

| 遍次 | 日志 | stage | finalize | check | 总耗时 | `ok` 行 | `FAIL` | 退出码 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 第 1 遍（`out-1`，保留） | `record/run-1.log` | 36 s | 18 s | 116 s | **170 s** | 146 | **0** | 0 |
| 第 2 遍（`out-2`，验完已删） | `record/run-2.log` | 33 s | 18 s | 166 s | **217 s** | 146 | **0** | 0 |

`check.sh` 关键输出（两遍一致）：

```text
h5box-apps-0.9.0.tar.gz: 165255882 bytes, members:  1676 - 932 d 
h5box-apps-0.9.0-source.tar: 1212928000 bytes, members:  782 - 102 d 
h5box-apps-0.9.0: sha256sum -c of 1674 files OK
h5box-apps-0.9.0-source: sha256sum -c of 781 files OK
apps/: as staged
apps/wheels/SHA256SUMS: each wheel, with its sha256
THIRD-PARTY.md: 144 files in rows, 136 components
wheels: 39 sources, 12 build tools
programs' sources: 40 archives
source: 852 files of 0.8.0's and of this release's inputs, 175 of them in archive/
linux-uapi: omitted on LICENSES/linux-uapi/Linux-syscall-note; 11080 files and members of apps/, no UAPI header among them
ok upstream/llvm/llvm-project-23.1.0.src-compiler-rt.tar.gz: compiler-rt of llvm-project-23.1.0.src.tar.xz, packed again
CHECK-DONE
```

- **两遍逐字节比对（`cmp` / `diff -rq`）**：`h5box-apps-0.9.0.tar.gz`、`h5box-apps-0.9.0-source.tar`、`SHA256SUMS`、`archive/SHA256SUMS` 以及 `archive/` 全部 175 个文件均逐字节相同。
- **`apps/` 核对**：`out-1/stage/h5box-apps-0.9.0/apps/` 共 144 个文件，其中 142 个与 `w10/apps-sc3d-frame.tgz` 逐字节相同，另 2 个为回归缓存的 `node.jsexe`（`4ac07f1c…`）与 `node-amaro.js`（`3f794d0c…`）；`npm.tar.gz`（`4b550dbc…`）在程序包、`inputs/node/`、`apps/` 三处逐字节相同。
- **渲染后文档检查**：`README.md`（程序包与源码）、`THIRD-PARTY.md` 与两份 `crates.tsv`、`git-crates.tsv` 均 0 个 CR 字节、0 个未替换 `@…@` 占位符、`crates.tsv` 与 `git-crates.tsv` 中 0 条 `wordcraft-cli`/`gridcraft-cli` 残留。

### 2.2 两个附件的字节数与 sha256（`~/h5box-toolchain/w72-rel-prep/out-1/`）

| 文件 | 大小（字节） | 成员数（文件） | sha256 |
| --- | ---: | ---: | --- |
| `h5box-apps-0.9.0.tar.gz` | 165,255,882 | 1,676 | `36489b6f35eba0862a019118b458489af3dd4294a8234af4cc6fbeb9b7ccd2ac` |
| `h5box-apps-0.9.0-source.tar` | 1,212,928,000 | 782 | `b1dcdcee0a75975e9e4b530430ae5d0a193e4ebce6c3834584bf9d1d031703a3` |
| `archive/SHA256SUMS`（175 个略去文件，与 0.8.0 逐字节相同） | — | 175 | `3294cf0dcf6e7f63d9310448be75e64ec94da4dcf4474dfceb548fbf9257351b` |

### 2.3 新加 `check.sh` 检查的负例验证

在删除 `out-2/` 前，对其解除硬链接后的临时副本与 `components.tsv` 副本同时注入 5 处缺陷（`THIRD-PARTY.md`“文件”表多出 `ghost-cli.wasm`、`crates.tsv` 残留 `ghost-cli`、`components.tsv` `omit crates` 残留 `ghost-cli`、`rust/` 多出孤立 `ghost-cli.crates.txt`、`THIRD-PARTY.md`“组件”表补丁列写出不存在的 `nonexistent-neg-test.patch`），重打并运行 `check.sh` 退出码 `1`，准确报出全部 5 条 `FAIL`、无误报：

```text
FAIL THIRD-PARTY.md lists apps/ghost-cli.wasm, which is not in apps/
FAIL crates.tsv lists ghost-cli, which is no current Rust program
FAIL components.tsv omits crates of ghost-cli, which is no current Rust program
FAIL rust/ghost-cli.crates.txt belongs to no current Rust program
FAIL THIRD-PARTY.md names patches/nonexistent-neg-test.patch, which the source attachment lacks
CHECK-FAILED: 5 problems
```

## 3. 相对 0.8.0 附件的文件变化

### 3.1 程序包附件（`h5box-apps-0.8.0` 1,676 项 → `0.9.0` 1,674 项；不变 1,655）

- **新增（0 个）**：无。
- **去掉（2 个）**：
  - `apps/gridcraft-cli.wasm`
  - `apps/wordcraft-cli.wasm`
- **变了（19 个）**：
  - `apps/`（15 个）：`fd.wasm`、`gridcraft.desktop`、`gridcraft.wasm`、`make.wasm`、`node.jsexe`、`patch.wasm`、`pgrep.wasm`、`rg.wasm`、`sed.wasm`、`sqlite3.wasm`、`tput.wasm`、`wl-paste.wasm`、`wordcraft.wasm`、`xz.wasm`、`zip.wasm`
  - `LICENSES/`（2 个）：`LICENSES/rust-crates/crates.tsv`、`LICENSES/rust-crates/git-crates.tsv`
  - 文档（2 个）：`README.md`、`THIRD-PARTY.md`

### 3.2 源码附件（`h5box-apps-0.8.0-source` 777 项 → `0.9.0` 781 项；不变 766）

- **新增（9 个）**：
  - `h5box/`（5 个）：`h5box/h5box-05a16fb.tar.gz`、`h5box/h5box-560dd10.tar.gz`、`h5box/toolchain-05a16fb.tar.gz`、`h5box/toolchain-560dd10.tar.gz`、`h5box/toolchain-98f684d.tar.gz`
  - `patches/`（4 个）：`patches/gridcraft-box-frame.patch`、`patches/gridcraft-one-program.patch`、`patches/rust-std-wali-spawn.patch`、`patches/wordcraft-one-program.patch`
- **去掉（5 个）**：
  - `h5box/`（3 个）：`h5box/h5box-366d3dc.tar.gz`、`h5box/h5box-85545e2.tar.gz`、`h5box/h5box-d005a88.tar.gz`
  - `rust/`（2 个）：`rust/gridcraft-cli.crates.txt`、`rust/wordcraft-cli.crates.txt`
- **变了（6 个）**：
  - `README.md`
  - `patches/wali-musl-posix-spawn-fork.patch`
  - `rust/crates/crates.tsv`、`rust/git-crates.tsv`
  - `rust/gridcraft.crates.txt`、`rust/wordcraft.crates.txt`

### 3.3 `archive/`（略去源码存档）

- 175 个文件全部不变（0 新增、0 去掉、0 变化），`archive/SHA256SUMS` 与 0.8.0 逐字节相同。

## 4. `w55-rel080/` 前后摘要核对

计算口径：`find . -type f -printf '%s %p\n' | LC_ALL=C sort | sha256sum`，并单独算两个 0.8.0 附件的 sha256（记录保存在 `record/baseline-w55-before.txt` 与 `record/baseline-w55-after.txt`）：

| 项 | 预演前 | 预演与清理后 | 一致 |
| --- | --- | --- | --- |
| 普通文件数 | `2763` | `2763` | 是 |
| 文件名与大小摘要 | `c99e541327cba2c49456b1c12e54befd0c661225c7e9d362a83fdcc043ee91dc` | `c99e541327cba2c49456b1c12e54befd0c661225c7e9d362a83fdcc043ee91dc` | 是 |
| `h5box-apps-0.8.0.tar.gz` | `8d04219e62e1fed549b75504b7acde1c59b86b8122fd74c8c2cbb34b54b35979` | `8d04219e62e1fed549b75504b7acde1c59b86b8122fd74c8c2cbb34b54b35979` | 是 |
| `h5box-apps-0.8.0-source.tar` | `00fb0552db3f38d18ff3e29254251535f88ddd704f5ae99ce77eedcf7503fbda` | `00fb0552db3f38d18ff3e29254251535f88ddd704f5ae99ce77eedcf7503fbda` | 是 |

## 5. 说明与未做项

- **`NODE_COMMIT` 选型**：任务书第 3 条写“先钉现在 main 上最近一轮整套回归缓存里的那份”。核查 `w11-regress/results/runs.txt` 与 `scripts/regress-node.ts`：v0.8.0（`366d3dc`）之后主干尚未跑过 `full` 回归，最近改到 `NODE_INPUTS` 的提交是 `84a48602`；用 `scripts/regress-node.ts` 的 `nodeKey()` 对 `560dd10`（`w70-560dd10-1206-044116`，用 `apps-sc3d-frame.tgz`，六道全过）、`09dedad` 与 `HEAD`（`a810372`）逐一核算，三者得到同一缓存键 `103b9acff33a0d0f`，缓存中 `7cbb94c58c9656e9-103b9acff33a0d0f` 与 `5e43f15ce5b307d7-103b9acff33a0d0f` 的 `node.jsexe` 为同一文件（8,298,004 B，`4ac07f1c…`）。故将 `NODE_COMMIT` 暂钉在 `560dd10`（同时复用 `h5box-560dd10.tar.gz`，不额外增加 9 MB 整树归档），待发版回归后再按“发版当天要人工做的”重钉。
- **未做项**：未触碰 `src/`、`.github/`、Windows 检出工作区及任何已发版本目录／其他任务目录；未跑 `npm run regress`（仅改动 `tools/release/` 与文档，`regress-plan.ts` 计划为空，`docs/handover.md` 第 5 节注明免过门槛）；未做第二段（DeckCraft / PdfCraft）、未发版／打标签。
- **磁盘空间（`df -h ~`）**：开工前 36G → 第 1 遍后 35G → 第 2 遍后 34G → 清理 `out-2/` 与临时目录后 35G（全程均 ≥ 10G）。
- **工作站目录留存**：`~/h5box-toolchain/w72-rel-prep/` 仅保留 `inputs/`、`out-1/`、`record/`（含 `release-notes-draft.md`、`run.sh`、`run-1.log`、`run-2.log`、`run-rev-1.log`、`run-rev-2.log`、`baseline-w55-before.txt`、`baseline-w55-after.txt`、`release-date.txt`）；第二遍输出、临时脚本目录与克隆目录在推送核对完成后清理。

## 6. 第一段复审修正

复审修正基于已推送提交 `cbf2ca45` 并以合并提交 `c4449115` 跟上 `win/main`（`1607eaec`，定版本号 `v0.9.0`），未改写已推历史。时间：2026-12-06 08:30 CST。

### 6.1 逐条修改与核实

1. **`THIRD-PARTY.md.in` `pgrep` 与 `wali-musl-dlopen.patch`（必改）**：
   - 核实：用 `WebAssembly.Module.imports` 扫描 `w10/apps-sc3d-frame.tgz` 全部 11 个 sc3 重编程序：
     - `pgrep.wasm`（159 导入）：含 `wali.h5box_dlopen`、`wali.h5box_dlerror`、`wali.h5box_dlsym`、`wali.h5box_dlclose`（`spawn=0`、`fork=0`）；
     - 其余 10 个（`rg` 158、`fd` 160、`wl-paste` 157、`sqlite3` 74、`make` 66、`zip` 48、`sed` 47、`patch` 159、`tput` 42、`xz` 157）：均无 `wali.h5box_dl*` 导入（前 9 个 `spawn=1`，`xz` `spawn=0`，均 `fork=0`）。
   - 修改：`pgrep.wasm` 行的组件列补上 `h5box 自己的代码`；`wali-musl-dlopen.patch` 行的“进了哪里”改为 `` `python3.wasm`、`pgrep.wasm` ``。
2. **`THIRD-PARTY.md.in` 构建记录 `wordcraft` 行（必改）**：补回“；镜像仍是不带 `wali-musl-pidfd-preadv2.patch` 的 sc1，程序的构建不读这个补丁。”，与 `05a16fb` 及 `gridcraft` 行一致。
3. **`THIRD-PARTY.md.in` `wali-musl-posix-spawn-fork.patch` 行**：按 `1c757bd` 与 `f1b2825` 分两部分写明“1c757bd 起的这一版：在 sc3 上重编的 9 个（`rg.wasm`、`fd.wasm`、`wl-paste.wasm`、`sqlite3.wasm`、`make.wasm`、`zip.wasm`、`sed.wasm`、`patch.wasm`、`tput.wasm`）；之前的版本：f1b2825 起就在各镜像编的、调 `posix_spawn`/`system`/`popen` 的程序里”。
4. **`docs/third-party-programs.md`“第二段（演示、PDF 合入后）要做的”与“每次发版手改的”**：
   - 将原“下一个版本开始准备时先改”改名为“第二段（演示、PDF 合入后）要做的”，Storytold 分叉快照改写为 `git-src` 行（而非 `up`），补齐 `stage.sh` 的每办公程序一套（`*_COMMIT`、整树归档循环、模板占位符替换）与 `check.sh` 专项检查（桌面条目、SVG、补丁、`check-upstream-icons.py`、`desktop.mjs` 名单）。
   - 将通用的换上一版步骤（`RELEASE_PREV_VERSION` 与 `release.sh` 头说明、`RELEASE_PREV`、输入从上一版 `inputs/` 起增减、`DROPPED` 重列）并入常驻的“每次发版手改的”。
5. **消除手写 `DROPPED_PROGS` 与补反向 crate 检查（`lib.sh`、`stage.sh`、`check.sh`）**：
   - `lib.sh` 新增 `rustprogs <sources.tsv>`，统一产出当前活跃 Rust 程序集合（`std`、`ripgrep`、`fd` + rust wheel + `cargo` 行）。
   - `stage.sh` 去掉 `DROPPED_PROGS`，改用 `keep_progs` 仅保留 `rustprogs` 集合内的程序列值，并自动删除合并后不再被链接的孤立 `rust/crates/<nv>.crate`（记入 `skip.list`）与 `LICENSES/rust-crates/<nv>/`。
   - `check.sh` 共用 `rustprogs`（`rustlists` 由其派生），核对两份 `crates.tsv` 的 crate 集合一致，并新增反向检查：`rust/crates/*.crate` 均在 `rust/crates/crates.tsv` 有行、`LICENSES/rust-crates/*/` 均在 `LICENSES/rust-crates/crates.tsv` 有行；同时让 `archive/SHA256SUMS` 的来源核对也过滤 `skip.list`。
6. **`docs/handover.md`**：合并 `win/main`（`1607eaec`）后，第 232 行折行，并将第 49–50 行、第 87 行、第 118–119 行与第 7 节统一为“第一段已完成（工作站 `w72-rel-prep/`，分支 `task/release-prep`），等第二段（“演示”“PDF”合入后）”。
7. **`stage.sh` `NODE_COMMIT` 注释**：去掉工作站目录名与 `HEAD`，改为引用 `docs/testing.md` 门槛表 `560dd10` 一行及 `NODE_INPUTS` 自 `84a4860` 未变。
8. **`docs/third-party-programs.md` 已发版本说明**：去掉不准确的“（各版均两遍逐字节相同）”，改为逐版照实写明（v0.6.0–v0.8.0 与 v0.4.0 两遍逐字节相同，v0.3.0 拿 v0.1.0 `stage/` 重跑与 release 相同，v0.5.0 试做只出了一遍）。
9. **`THIRD-PARTY.md.in` 许可注释**：删掉例外名单中与“sc3 上重编的 11 个程序”重复单列的 `zip.wasm`。
10. **`THIRD-PARTY.md.in` sc3 五行构建记录**（`sqlite3`、`userland-sc3`、`zip`、`rust`、`wl-paste`）：经 `git diff 98f684d^..98f684d -- tools/toolchain/` 核实，该提交对 `tools/toolchain/` 仅改了 `build-sqlite3.sh` 与 `rust/build-{ripgrep,fd,wl-clipboard}.sh` 四处文件头注释；五行末尾均补上该句说明。
11. **`docs/third-party-programs.md` `release.sh` 常驻说明**：补写 `check.sh` 新增的四类检查（“文件”表双向一致、补丁列存在、已移除 Rust 程序、反向 crate 检查）。
12. **发版说明草稿版本号**：随 `win/main` `1607eaec` 将 `~/h5box-toolchain/w72-rel-prep/record/release-notes-draft.md` 中的 `<版本>` 全部改为 `0.9.0`（附件与验证数字仍留 `<待填>`）。
13. **修正 `docs/third-party-programs.md` 既有导入数矛盾**：在工作站用 `WebAssembly.Module.imports(mod)` 核实 `apps-sc2b.tgz`、`apps-sc2d-onebin.tgz`、`apps-sc3a-spawn.tgz`、`apps-sc3d-frame.tgz` 四包，全部为 `wordcraft.wasm` **173** 个（函数 172 + 全局量 `h5box.signal_word` 1，内存为导出不计入）、`gridcraft.wasm` **168** 个（函数 167 + 全局量 `h5box.signal_word` 1）。`sc2d-onebin` 段原记 172、167 漏计全局量，已改为 173、168 并与 `sc3d-frame` 段一并写明数法。

### 6.2 复审修正后两遍预演、与第一段对比及新检查负例

日期参数取当日 UTC `2026-12-06`（`record/release-date.txt` 已更新），`RELEASE_OUT` 用 `out-r1`、`out-r2`（验完删除首轮 `out-1/` 与 `out-r2/`，将 `out-r1/` 保留为 `out-1/`）：

| 遍次 | 日志 | stage | finalize | check | 总耗时 | `ok` 行 | `FAIL` | 退出码 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 复审第 1 遍（保留为 `out-1`） | `record/run-rev-1.log` | 35 s | 20 s | 118 s | **173 s** | 146 | **0** | 0 |
| 复审第 2 遍（验完已删） | `record/run-rev-2.log` | 34 s | 18 s | 114 s | **166 s** | 146 | **0** | 0 |

- **两遍逐字节一致**：`h5box-apps-0.9.0.tar.gz`、`h5box-apps-0.9.0-source.tar`、`SHA256SUMS`、`archive/SHA256SUMS` 与 `archive/` 全部 175 个文件均逐字节相同。
- **复审修正后附件大小与 sha256（现留在 `~/h5box-toolchain/w72-rel-prep/out-1/`）**：
  - `h5box-apps-0.9.0.tar.gz`：`165,255,190` 字节，sha256 `6ed1cc781167ba34bdd37cbbe4f2397e0c5a488894afaa832790a7cca890952a`（1,676 文件成员）
  - `h5box-apps-0.9.0-source.tar`：`1,212,928,000` 字节，sha256 `9187f6dbf6125973b018360a09d2fcba2eeef84726e421ad7af04ace89a05e6a`（782 文件成员）
  - `archive/SHA256SUMS`：sha256 `3294cf0dcf6e7f63d9310448be75e64ec94da4dcf4474dfceb548fbf9257351b`（与第一段及 0.8.0 逐字节相同）
- **相对第一段首轮输出（`out-1`，UTC `2026-12-05`）的变化**：
  - 程序包成员（1,676 个文件 = `SHA256SUMS` 所列 1,674 个 + `SHA256SUMS` 自身 + `apps/wheels/SHA256SUMS`）：0 新增、0 去掉，内容文件**仅 1 项变化：`THIRD-PARTY.md`**（连带 `SHA256SUMS` 中该行摘要更新；其余 1,674 个文件含 `apps/wheels/SHA256SUMS` 逐字节相同）；
  - 源码附件成员（782 个文件 = `SHA256SUMS` 所列 781 个 + `SHA256SUMS` 自身）：**0 新增、0 去掉、0 变化**（全部 782 个文件逐字节相同；tar 外层 sha256 变化仅因日期参数随当日 UTC 由 `2026-12-05` 变为 `2026-12-06`）；
  - `archive/`（175 项）：0 新增、0 去掉、0 变化。
- **新增反向 crate 检查的负例验证**：删除 `out-r2/` 前，注入孤立的 `rust/crates/ghost-orphan-0.0.1.crate` 与 `LICENSES/rust-crates/ghost-orphan-0.0.1/LICENSE`，重打并运行 `check.sh` 退出码 `1`，准确报出全部 2 条 `FAIL`、无误报：

```text
FAIL rust/crates/ghost-orphan-0.0.1.crate has no row in rust/crates/crates.tsv
FAIL LICENSES/rust-crates/ghost-orphan-0.0.1/ has no row in LICENSES/rust-crates/crates.tsv
CHECK-FAILED: 2 problems
```

- **清理后核对**：`w55-rel080/` 前后摘要仍一致（2,763 个普通文件，`c99e541327cba2c49456b1c12e54befd0c661225c7e9d362a83fdcc043ee91dc`，两个 0.8.0 附件 sha256 不变）；清理后剩余磁盘空间 `37G`（全程 ≥ 10G）。


---

## 7. 第二段：加入“演示”“PDF”并对准 `apps-sc3g-deck-pdf.tgz`

- 分支：`task/release-prep-2`（基于最新 `win/main` `009918ab`；第一段已合入 `c59a0f2`，旧分支 `task/release-prep` 未改动）
- 报告生成时间：2026-12-07 00:00 CST（两遍预演时间 2026-12-06 23:42–23:53 CST，预演日期参数 UTC `2026-12-06`，版本号 `0.9.0`）
- 程序包：`~/h5box-toolchain/w10/apps-sc3g-deck-pdf.tgz`（`199,942,235` 字节，sha256 `c413a09d5abef8a274b9ee50c09231003304b0d16f6da74bb9bcc81d4071e8e2`，148 个文件；只读核对，相对 `apps-sc3d-frame.tgz` 仅增 `deckcraft.{wasm,desktop,svg}` 与 `pdfcraft.{wasm,desktop,svg}` 6 个文件，其余 142 个文件逐字节相同）
- 仓库外草稿：`~/h5box-toolchain/w72-rel-prep/record/release-notes-draft.md`（不入库）

### 7.1 做了什么

#### `tools/release/` 改动

- **`tools/release/release.sh`**：文件头默认程序包示例由 `apps-sc3d-frame.tgz` 更新为 `apps-sc3g-deck-pdf.tgz`。
- **`tools/release/stage.sh`**：
  - `NODE_COMMIT=389b60b`、`NODE_SHA256=fdb06f9f794a126eb50e2ac0151e9da92b6b0e604d3ca313cbc558b248e369f5`（`8,298,942` 字节）：核查 `git log 1d13b10..009918ab -- <NODE_INPUTS>` 为空（最近改到 `NODE_INPUTS` 是同一批 WASI 合入里的 `1d13b10`，在 `642632f` 之前 22 个提交），取 `389b60b` 合入门槛 `office-1c3c3ae` 回归缓存 `e5f1f0d017a3b21c-8adf19cb5fc0c0ad` 的 `node.jsexe`（`node-amaro.js` 与 `npm.tar.gz` 与 0.8.0 逐字节相同）。
  - 新增 `DECKCRAFT_COMMIT=389b60b`、`PDFCRAFT_COMMIT=8a28436`，接入整树归档 `h5box-$c.tar.gz` 循环与 `@DECKCRAFT_COMMIT@`、`@PDFCRAFT_COMMIT@` 模板替换。`PDFCRAFT_COMMIT` 钉 `8a28436`（PdfCraft `tools/toolchain/` 定型提交，与门槛 `db65e15` 同树且在 `d46e702` GLES 背压前，与 `pdfcraft.wasm` 匹配）；`DECKCRAFT_COMMIT` 钉 `389b60b`（返工合入门槛提交，`tools/toolchain/` 与构建提交 `1a57765` 仅差 `gles/ring.c` 3 行注释与 `gles/ring-test.c`，已写明于 `THIRD-PARTY.md.in`）。
  - `PATCHES_COMMIT=389b60b`（共 125 个补丁，较第一段 94 个新增 31 个“演示”/“PDF”/门户补丁，较 0.8.0 新增 35 个；未改动任何既有 Craft 补丁文件名）。
  - `WHEEL_COMPONENTS.md` 中 crate 许可说明补充标明 `deckcraft` 链接的 16 个 `MPL-2.0` `symphonia` crate。
- **`tools/release/components.tsv`**：
  - 新增 6 条 `pin`：`8a28436` 与 `389b60b` 各自的 `build-dbus.sh`、`build-wayland.sh`、`build-gles.sh`（覆盖 D-Bus、Wayland、SDL3、Khronos 与 Mesa 源码核对）。
  - 新增 9 条 `git-src`：`deckcraft`（`078493b2…`）、`pdfcraft`（`1955e563…`）、`craft-i18n-bfed1eb8`、`craft-i18n-866aff71`、`craft-libs-82ae5969`、`craft-libs-9888a585`、`craft-libs-8945bdb0`、`storytold-egui-07c20531`、`storytold-winit-0dfcec0e`（全长提交哈希与 `docs/third-party-programs.md` 一致）。
  - 新增 2 条 `cargo`：`deckcraft`（`389b60b`）、`pdfcraft`（`8a28436`，附取依赖前补丁 `rust/patches/pdfcraft-winprint-dedup.patch`）。
  - 新增 20 条 `crate-licence`：补齐 19 个缺内置许可 crate 的上游许可原文（`i_key_sort 0.12.0` MIT、`i_overlay 9.1.0` MIT + Apache-2.0、`wuff 0.2.10` MIT，以及 `symphonia*-0.5.5` 全族 16 个 crate 的 `MPL-2.0` `LICENSE`，sha256 `c76f740d1521b9bed9ca7a04ad526c310493c62621b1341d623b431736533b30`）。
  - `deckcraft` 与 `pdfcraft` 均**未**列入 `omit upstream` 或 `omit crates`。
- **`tools/release/check.sh`**：
  - 照 WordCraft / GridCraft 补齐 `deckcraft` 与 `pdfcraft` 的桌面条目、h5box SVG 图标及补丁逐字节比对（含 `deckcraft-*.patch`、`pdfcraft-*.patch`、`craft-dialogs-wali-portal.patch`、`rfd-0.17-wali-portal.patch`、`winit-0.30-no-kwin-blur-0dfcec0e.patch`）。
  - `check-upstream-icons.py` 循环扩展为全部四款办公程序（`wordcraft gridcraft deckcraft pdfcraft`）；`desktop.mjs` 核对名单补入 `deckcraft.{desktop,svg}` 与 `pdfcraft.{desktop,svg}`。
- **`tools/release/THIRD-PARTY.md.in`、`README-bin.md.in`、`README-src.md.in`**：
  - 补齐“演示”“PDF”的文件表、9 个 Git 快照组件表、构建记录、说明、重编方法与提交占位符；未改既有补丁名。
  - 对 `apps-sc3g-deck-pdf.tgz` 全部 `.wasm` 执行 `WebAssembly.Module.imports` 全量扫描并核对 `THIRD-PARTY.md.in`“h5box 自己的部分”：
    - 导入 `wali.SYS_h5box_spawn` 共 **11** 个：`rg.wasm`、`fd.wasm`、`wl-paste.wasm`、`sqlite3.wasm`、`make.wasm`、`zip.wasm`、`sed.wasm`、`patch.wasm`、`tput.wasm`、`deckcraft.wasm`、`pdfcraft.wasm`；
    - 导入 `wali.h5box_dl*` 共 **18** 个：`python3.wasm`、`pgrep.wasm`、`bash.wasm`、`sdl3-{demo,gl-demo}.wasm`、`imgui-{demo,wgpu-demo}.wasm`、`wgpu-rs-triangle*.wasm`（3）、`egui-*-demo.wasm`（4）、`wordcraft.wasm`、`gridcraft.wasm`、`deckcraft.wasm`、`pdfcraft.wasm`。

#### 许可与源码专项核对

- **“演示” Symphonia（`MPL-2.0`）**：`symphonia 0.5.5` 全族 16 个 crate 全部留在源码附件 `rust/crates/symphonia*-0.5.5.crate`（`archive/` 含 0 个），16 份 `MPL-2.0` 全文全部在 `LICENSES/rust-crates/symphonia*-0.5.5/LICENSE`（均匹配 `c76f740d…`）；核对 `lib.sh` 的 `spdx("MPL-2.0") = 0`。
- **“演示”补丁核对**：7 份工作区补丁（`deckcraft-{renderer,desktop-services,fonts-h5box,brand,one-program,i18n,perf}.patch`）、10 份 vendor 补丁（`CRAFT_VENDOR_PATCHES` 9 份 + `winit-0.30-no-kwin-blur-0dfcec0e.patch`）与 1 份简中翻译补丁（`deckcraft-i18n-zh-hans.patch`）全部在 `patches/` 且经 `check.sh` 逐字节核对通过。
- **“PDF”三条发版要求**：
  1. `LICENSES/pdfcraft/` 共 29 个文件，涵盖 `OFL-Inter.txt`、`OFL-JetBrainsMono.txt`、`OFL-DancingScript.txt`、`egui-OFL.txt`、`egui-UFL.txt`、`egui-Hack-Regular.txt`、`egui-emoji-icon-font-mit-license.txt`、`LICENSE_FOXIT`、`CMap-LICENSE.txt`、`LICENSE-lucide.txt`、`LICENSE-freehand-highlighter.txt`、`CGATS_LICENSE.txt`、`ICU4X-LICENSE.txt` 等全部内嵌字体与资源许可；5 份 `LICENSES/craft-libs*/` 目录均带齐 `crates/ui-contract/icons/{lucide,phosphor,carbon,tabler}/LICENSE`（共 20 份）；
  2. `pdfcraft` 不列进 `omit upstream` 或 `omit crates`，核对 `spdx("(MIT OR Apache-2.0) AND OFL-1.1 AND Ubuntu-font-1.0") = 0`；
  3. `components.tsv` 与 `check.sh` 已补登 `pdfcraft` 及 `check-upstream-icons.py --expect tools/toolchain/desktop/pdfcraft-256.png` 核对（清单不含 Boa 与 OCR）。

#### 输入、文档与草稿

- **`~/h5box-toolchain/w72-rel-prep/inputs/`**：在第一段基础上更新 `node/`（`office-1c3c3ae` 缓存的 `node.jsexe`），`h5box-src/` 新增 `h5box-{8a28436,389b60b}.tar.gz` 与 `toolchain-{8a28436,389b60b}.tar.gz`，`wheels/` 新增 `deckcraft.crates.txt`（454 行）与 `pdfcraft.crates.txt`（523 行），`dl/` 新增 9 个按钉定提交打包的上游 Git 快照、120 个 sha256 核对过的 crates.io `.crate` 与 20 份上游 crate 许可文本。
- **`docs/third-party-programs.md`**：更新“出附件：`tools/release/`”的当前状态、将第一段预演压短为 1 行、记入本次第二段预演并更新 `PATCHES_COMMIT` 当前引用为 `389b60b`。
- **`docs/handover.md`**：同步第 1、2、3、7 节为第二段已完成（`w72-rel-prep/`，分支 `task/release-prep-2`），第 1 节不兼容改动同步为 11 个导入 `wali.SYS_h5box_spawn` 的程序。
- **`~/h5box-toolchain/w72-rel-prep/record/release-notes-draft.md`**（不入库）：覆盖至 `009918ab`（含 `71ce5cc` 止的全部功能与两笔文档更新），在“新增”“行为变化与升级须知”“修复”“已知限制”“附件”各节补齐四件（内核直接运行 WASI 程序 → `docs/wasi.md`、串口 → `docs/serial.md`、“演示”与“PDF” → `docs/toolchain-rust.md` / `docs/third-party-programs.md`），附件与验证数字仍留 `<待填>` 待发版当天填写。

### 7.2 预演结果、耗时与负例验证

两遍均以 `~/h5box-toolchain/w72-rel-prep/record/run.sh`（`taskset -c 0-15`，日期参数 UTC `2026-12-06`，版本号 `0.9.0`）顺序执行：

| 遍次 | 日志 | stage | finalize | check | 总耗时 | `ok` 行 | `FAIL` | 退出码 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 第二段第 1 遍（保留为 `out-1`） | `record/run-s2-1.log` | 94 s | 27 s | 177 s | **298 s** | 176 | **0** | 0 |
| 第二段第 2 遍（验完已删） | `record/run-s2-2.log` | 89 s | 27 s | 200 s | **316 s** | 176 | **0** | 0 |

- **两遍逐字节一致**：`cmp` 核对 `h5box-apps-0.9.0.tar.gz`、`h5box-apps-0.9.0-source.tar`、`SHA256SUMS`、`archive/SHA256SUMS` 及 `archive/` 全部 173 个文件均逐字节相同。
- **附件大小与 sha256（现留存 `~/h5box-toolchain/w72-rel-prep/out-1/`）**：
  - `h5box-apps-0.9.0.tar.gz`：`204,548,520` 字节，sha256 `57b4d272699d9641950c61d05ad2708c3ba11a9a385fd2b6b331944da7354453`（2,034 个文件成员；`apps/` 150 个文件 = `apps-sc3g-deck-pdf.tgz` 148 个逐字节相同 + 回归 `node.jsexe` 与 `node-amaro.js`，`npm.tar.gz` 三处相同）
  - `h5box-apps-0.9.0-source.tar`：`1,400,340,480` 字节，sha256 `25ffe26edb70ee25cada0aaa6f06633b7d96b67e4cbbda47ecbb1310a2163a60`（950 个文件成员；两份 `crates.tsv` 均 736 行、`git-crates.tsv` 314 行、`patches/` 125 个）
  - `archive/SHA256SUMS`：173 个文件，sha256 `2d81b363a428ce7d533f5e5ed8a493fb6d52fb93662370564c795727dce1b3aa`
- **第二段新增 `check.sh` 负例验证**：删除第 2 遍输出前，在临时副本中同时改坏 `apps/deckcraft.desktop`、`apps/pdfcraft.svg`、`patches/pdfcraft-box-frame.patch` 与 `apps/deckcraft.wasm` 中嵌入的 `deckcraft-256.png` 字节（偏移 `0x200b2b9`），重算两份内层 `SHA256SUMS` 并打包后跑 `check.sh`，退出码 `1`，准确报出全部预期 `FAIL`、无误报：

```text
FAIL apps/ differs from work/apps.sha256
FAIL apps/deckcraft.desktop is not 389b60b's
FAIL apps/pdfcraft.svg is not 8a28436's
FAIL patches/pdfcraft-box-frame.patch is not 8a28436's
FAIL apps/deckcraft.wasm: holds an upstream app icon or not deckcraft-256.png (check-upstream-icons.py)
FAIL apps/deckcraft.desktop is not what tools/toolchain/desktop.mjs puts there
FAIL apps/pdfcraft.svg is not what tools/toolchain/desktop.mjs puts there
CHECK-FAILED: 7 problems
```

### 7.3 相对 0.8.0 附件的文件变化

按 `SHA256SUMS` 逐项比对 `w55-rel080/out-1`（0.8.0）与 `w72-rel-prep/out-1`（0.9.0 第二段）：

- **程序包附件**（`h5box-apps-0.8.0` 1,676 项 → `0.9.0` 2,032 项；不变 1,655）：
  - **新增（358 个）**：
    - `apps/`（6 个）：`apps/deckcraft.{desktop,svg,wasm}`、`apps/pdfcraft.{desktop,svg,wasm}`
    - `LICENSES/`（352 个）：`LICENSES/rust-crates/`（201，含 16 份 `symphonia*-0.5.5/LICENSE`）、`LICENSES/craft-libs-{82ae5969,8945bdb0,9888a585}/`（各 35 = 105）、`LICENSES/pdfcraft/`（29）、`LICENSES/storytold-egui-07c20531/`（7）、`LICENSES/deckcraft/`（5）、`LICENSES/craft-i18n-{866aff71,bfed1eb8}/`（各 2 = 4）、`LICENSES/storytold-winit-0dfcec0e/`（1）
  - **去掉（2 个）**：`apps/gridcraft-cli.wasm`、`apps/wordcraft-cli.wasm`
  - **变了（19 个）**：`apps/` 15 个（`node.jsexe`、`wordcraft.wasm`、`gridcraft.wasm`、`gridcraft.desktop`、sc3 重编的 11 个程序）、`LICENSES/rust-crates/{crates,git-crates}.tsv` 2 个、`README.md`、`THIRD-PARTY.md`
- **源码附件**（`h5box-apps-0.8.0-source` 777 项 → `0.9.0` 949 项；不变 766）：
  - **新增（177 个）**：
    - `h5box/`（9 个）：`h5box-{05a16fb,560dd10,8a28436,389b60b}.tar.gz`、`toolchain-{05a16fb,98f684d,560dd10,8a28436,389b60b}.tar.gz`
    - `patches/`（35 个）：第一段 4 个 + 第二段“演示”“PDF”与门户补丁 31 个
    - `rust/`（124 个）：`rust/{deckcraft,pdfcraft}.crates.txt`（2）+ `rust/crates/*.crate`（122 = 新增 120 个 + 自 `archive/` 移回 2 个）
    - `upstream/`（9 个）：9 个 Storytold 上游 Git 快照归档
  - **去掉（5 个）**：`h5box/h5box-{366d3dc,85545e2,d005a88}.tar.gz`（3）、`rust/{wordcraft,gridcraft}-cli.crates.txt`（2）
  - **变了（6 个）**：`README.md`、`patches/wali-musl-posix-spawn-fork.patch`、`rust/crates/crates.tsv`、`rust/git-crates.tsv`、`rust/{wordcraft,gridcraft}.crates.txt`
- **`archive/`**（175 项 → 173 项；不变 173，新增 0，变化 0）：
  - **去掉（2 个）**：`rust/crates/idna-1.1.0.crate`、`rust/crates/libc-0.2.189.crate`（因被新加入的“演示”/“PDF”链接，不再只属于 `omit crates` 程序，自动从 `archive/` 移回源码附件）。

### 7.4 `w55-rel080/` 前后摘要、磁盘与留存

- **`w55-rel080/` 核对**：`baseline-w55-before.txt` 与第二段后重算的 `baseline-w55-after.txt` `cmp` 逐字节一致——普通文件数 `2763`、文件名与大小摘要 `c99e541327cba2c49456b1c12e54befd0c661225c7e9d362a83fdcc043ee91dc`、`h5box-apps-0.8.0.tar.gz`（`8d04219e…`）与 `h5box-apps-0.8.0-source.tar`（`00fb0552…`）均未变。
- **磁盘空间（`df -h ~`）**：第二段开工前 `32G` → 取输入与第 1 遍后 `27G` → 第 2 遍后 `23G` → 清理旧输出与第 2 遍输出后 `29G`（全程 ≥ 10G）。
- **未做项**：未触碰 `src/`、`.github/`、Windows 检出工作区、`w10/`、`w55-rel080/`、`w83-craft-patches/` 或其他任务目录；未改既有补丁文件名；未发版、未打标签、未推 `main`。
- **工作站留存**：`~/h5box-toolchain/w72-rel-prep/` 仅保留 `inputs/`、`out-1/`（第二段第 1 遍产出，`SHA256SUMS` 与 `archive/SHA256SUMS` 均核对通过）、`record/`（草稿、运行脚本、一二两段日志与前后基线摘要）；`repo/`、`scratch/` 与多余输出均在推送完成后清理。

### 7.5 第二段复审修正

基于已推提交 `272d1d5e` 追加新提交，不改写已推历史。时间：2026-12-07 00:43 CST（两遍预演 00:30–00:41 CST，日期参数沿用 UTC `2026-12-06`，版本号 `0.9.0`）。

#### 逐条修改与核实

1. **`tools/release/THIRD-PARTY.md.in` `deckcraft` 构建记录（必改）**：
   - 核实 `tools/toolchain/build-gles.sh`（第 100–104、137 行）：`ring.c` 以 `-O2` 编成 `ring.o` 并归档进 `libGLESv2.a` 由 DeckCraft 链接，不参与构建的只有 `gles/ring-test.c`。
   - 核实 `git diff 389b60b..009918ab -- tools/toolchain/` 为空（`009918a` 的 `tools/toolchain/` 与 `@DECKCRAFT_COMMIT@` 逐文件相同）。
   - 只读核实 `~/h5box-toolchain/w83-craft-patches/logs/deckcraft-build-before.log`：在同一镜像 `h5box-toolchain-rust:sc3`、主干 `009918a` 上重编 DeckCraft，`deckcraft.raw.wasm` 为 `56,456,967` 字节（sha256 `02026942…`，55,132 处信号检查），`deckcraft.wasm` 为 `40,670,936` 字节（sha256 `361231f3be3fee6a4cb0685f52721cd01e8c2abc0972e674673cd8ade4537de1`），与程序包里的逐字节相同。
   - 已将 `THIRD-PARTY.md.in` 的 `deckcraft` 行改为照实描述并附上上述重编实证。
2. **`tools/release/README-src.md.in` 第 16 行（必改）**：
   - 去掉 `@NODE_COMMIT@` 旁的“（亦为 DeckCraft 配方树）”，改为单列 `@DECKCRAFT_COMMIT@：DeckCraft`。
   - `stage.sh` 解耦核实：`DECKCRAFT_COMMIT` 在第 67 行独立读自 `components.tsv` 的 `cargo deckcraft` 行，第 179–181 行整树归档循环为 `for c in "$NODE_COMMIT" "$WORDCRAFT_COMMIT" "$GRIDCRAFT_COMMIT" "$DECKCRAFT_COMMIT" "$PDFCRAFT_COMMIT"`，第 339 行 `sed` 也分别替换 `@NODE_COMMIT@` 与 `@DECKCRAFT_COMMIT@`。在临时目录中将 `NODE_COMMIT` 改为 `deadbee` 实跑该段循环与模板替换，`SRC/h5box/` 同时生成 `h5box-deadbee.tar.gz` 与 `h5box-389b60b.tar.gz`（连同另三款办公程序共 5 个归档），`README-src.md` 亦独立展开为 `deadbee：node.jsexe…；…389b60b：DeckCraft`。
3. **`tools/release/check.sh` 统一四款办公程序补丁核对**：
   - 先核实 `git diff --diff-filter=MD`：`05a16fb`（42 个）、`560dd10`（44 个）、`8a28436`（73 个）相对 `PATCHES_COMMIT` `389b60b`（75 个）在 `tools/toolchain/rust/patches/*.patch` 上均只增不改。
   - 将 `gridcraft`、`deckcraft`、`pdfcraft` 三段补丁核对全部统一为照 `wordcraft` 那样逐文件比对各自提交的整个 `rust/patches/*.patch` 目录（覆及全部共用补丁）。
4. **`docs/third-party-programs.md` 补留第一段 `inputs/` 增减**：在第一段压短行下增补 1 行写明第一段相对 `w55-rel080/inputs/` 的 `node/`、`h5box-src/` 与 `wheels/` 增改，使第二段“在第一段 `inputs/` 基础上增改”在报告删除后仍自洽。
5. **订正 `NODE_INPUTS` 最后修改提交**：核实 `git log 1d13b10^..009918ab -- package-lock.json src/nodejs src/runtime/mem.ts src/runtime/wali src/shared tools/nodejs/build.mjs tsconfig.json` 仅命中 `1d13b10c`（`src/runtime/wali/syscalls.ts`，同一批 WASI 合入，在 `642632f` 之前 22 个提交）。已同步订正 `stage.sh`、`docs/third-party-programs.md` 与本报告 7.1 节。
6. **`tools/release/stage.sh` `DROPPED` 注释**：补上 `DECKCRAFT_COMMIT` 与 `PDFCRAFT_COMMIT`。
7. **`docs/handover.md`**：按复审要求未改动。

#### 修正后两遍预演与对比

| 遍次 | 日志 | stage | finalize | check | 总耗时 | `ok` 行 | `FAIL` | 退出码 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 复审第 1 遍（保留为 `out-1`） | `record/run-s2r-1.log` | 96 s | 26 s | 177 s | **299 s** | 176 | **0** | 0 |
| 复审第 2 遍（验完已删） | `record/run-s2r-2.log` | 90 s | 27 s | 175 s | **292 s** | 176 | **0** | 0 |

- **两遍逐字节一致**：`cmp` 核对 `h5box-apps-0.9.0.tar.gz`、`h5box-apps-0.9.0-source.tar`、`SHA256SUMS`、`archive/SHA256SUMS` 与 `archive/` 全部 173 个文件均逐字节相同。
- **新附件大小与 sha256（现留存 `~/h5box-toolchain/w72-rel-prep/out-1/`）**：
  - `h5box-apps-0.9.0.tar.gz`：`204,544,612` 字节，sha256 `fc27ed8e08f9cfce0153381aa74b822603ab3962fa8099f704f842c4c11166bd`（2,034 文件成员）
  - `h5box-apps-0.9.0-source.tar`：`1,400,340,480` 字节，sha256 `4c220e87346f8f72c14c1d48f2638e2afffb65586b8b300451d159912b50ce84`（950 文件成员）
  - `archive/SHA256SUMS`：173 个文件，sha256 `2d81b363a428ce7d533f5e5ed8a493fb6d52fb93662370564c795727dce1b3aa`（与修正前完全相同）
- **相对第二段前次产出的变化**：程序包 2,032 项中仅 `THIRD-PARTY.md` 1 项变化，源码包 949 项中仅 `README.md` 1 项变化，`archive/` 173 项零变化。
- **共用补丁负例验证**：删除第 2 遍输出前，在临时副本中仅向源码包内的 `patches/wordcraft-craft-window.patch` 末尾追加 1 字节并重算源码包内 `SHA256SUMS` 重打，单独运行 `check.sh` 退出码 `1`，四款办公程序的提交均准确报出 `FAIL`（首行 `apps/ differs from work/apps.sha256` 因临时目录未带 `work/apps.sha256`）：

```text
FAIL apps/ differs from work/apps.sha256
FAIL patches/wordcraft-craft-window.patch is not 05a16fb's
FAIL patches/wordcraft-craft-window.patch is not 560dd10's
FAIL patches/wordcraft-craft-window.patch is not 389b60b's
FAIL patches/wordcraft-craft-window.patch is not 8a28436's
CHECK-FAILED: 5 problems
```

- **基线与磁盘**：`w55-rel080/` 前后摘要仍逐字节一致（`2763` 文件、`c99e5413…`，两个 0.8.0 附件 sha256 不变）；磁盘剩余空间开工前 `33G` → 第 1 遍后 `31G` → 清理旧 `out-1` 后 `32G` → 第 2 遍后 `31G` → 清理 `out-s2r-2/` 后 `32G`（全程 ≥ 10G）。
