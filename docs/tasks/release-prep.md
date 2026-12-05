# 发版脚本叠到 0.8.0 上并预演

用户 12-06 定：四件（WASI 直接运行、串口、“演示”、“PDF”）做完就准备发版，版本号 0.9.0（12-06 用户定），发布时间等用户定。
这份先把 `tools/release/` 从“出 v0.8.0”改到“下一版叠在 0.8.0 上”，拿现在的默认程序包预演通过；
“演示”“PDF”合入后，主会话在同一个对话里说，再做第二段。

## 先读

- `AGENTS.md`、[README.md](README.md)（共用规矩；本任务例外：`tools/release/` 要改）。
- [第三方清单](../third-party-programs.md)：
  - “出附件：`tools/release/`”整节，照它的“下一个版本开始准备时先改”一条，以及 v0.8.0 两个附件、两轮预演的记录做。
  - “v0.8.0 相对 v0.7.0 的改动”下面三节没随版本发出的候选包：`sc2d-onebin`、`sc3a-spawn`、`sc3d-frame`。
    程序包相对 0.8.0 变了的就是这三节写的，各节末尾“发版时”一条要做。
- [交接](../handover.md)第 7 节；`tools/release/` 全部，包括各变量上面的说明和 `components.tsv` 的文件头。

## 要做

1. 默认的上一版改成 0.8.0：
   - `stage.sh`、`check.sh` 里的 `RELEASE_PREV_VERSION`；
   - `release.sh` 头上的说明；
   - `RELEASE_PREV` 用 `w55-rel080/out-1/stage`。
2. 程序包从 `apps-sc2b.tgz` 换到 `apps-sc3d-frame.tgz`。三节候选包换了的每个文件，下面这些地方对应的行都要跟上：
   - 涉及的文件：`components.tsv`、`stage.sh`（`DROPPED`、`PATCHES_COMMIT`）、`THIRD-PARTY.md.in`、`README-src.md.in`、`README-bin.md.in`；
   - 要跟上的内容：构建提交、补丁、crate 清单，以及去掉的两个命令行版。
3. `node.jsexe`：`NODE_COMMIT`、`NODE_SHA256` 先钉现在 main 上最近一轮整套回归缓存里的那份，做法同 0.8.0 预演；
   发版回归之后由主会话再重钉。
4. 输入放 `w72-rel-prep/inputs`：从 `w55-rel080/inputs` 复制，再照 `RELEASE_INPUTS` 的说明增减（新的 `git archive` 树、crate 清单）。
5. 预演：
   - 版本号用 0.9.0；日期取当时的 UTC 日期（发布那天再按当天重出）。
   - 同样的输入出两遍。两遍的两个附件、`SHA256SUMS`、`archive/` 都要逐字节相同。
   - `check.sh` 没有 `FAIL`。
   - 附件里的 `apps/` 与 `apps-sc3d-frame.tgz` 逐个文件相同；`node.jsexe`、`node-amaro.js` 照例取回归的。
   - 出附件前后，`w55-rel080/` 的文件名与大小的摘要、它两个附件的 sha256 都不变。
   - 有现有检查盖不住的新情形，就给 `check.sh` 加检查，并写明加了什么。
6. 文档：
   - 清单“出附件”一节记这次预演和脚本的现状，写法照 0.8.0 两轮预演；已发版本的预演记录各压到一两行。
   - “下一个版本开始准备时先改”一条改写成第二段要做的事。
   - 交接第 7 节最后一条跟上。
7. 发版说明草稿：
   - 节照 `w55-rel080/record/release-notes-0.8.0.md` 来，写 `10ce817` 之后主干上的改动。
   - 每条都回到文档或代码核实，不凭提交标题写。
   - 版本号写 0.9.0，附件与验证两节的数字留空。
   - 放 `w72-rel-prep/record/release-notes-draft.md`，不进仓库。

## 第二段（主会话说了再做）

“演示”“PDF”合入主干、合并后的程序包定下来以后：

- 加这两个程序：`cargo` 行、crate 清单、上游源码、补丁、许可。
  “演示”带的 Symphonia 是 MPL-2.0，源码附件要附它的源码。
- 程序包换成合并的那个，再预演两遍。
- 发版说明草稿补上这四件。

## 不做

- 不发版、不打标签、不建 release、不推 main，不在 Windows 主机上做事。
- `w55-rel080/`、`w50-rel070/` 等已发版本的目录只读；`w10/` 的包不覆盖；`src/` 不改。
- 版本号与日期不写进脚本和模板。

## 环境

- 工作站目录 `~/h5box-toolchain/w72-rel-prep/`，分支 `task/release-prep`，照 `HOST.md` 建克隆。
- 出附件轻（每遍约 3 分钟），不用排队。
- 盘紧：12-06 只剩约 30 GB，开工前和每遍出附件前都看 `df -h ~`。
  - 剩不到 10 GB 就停下，照 README 的“提问”问。
  - 验完只留一遍的输出和 `record/`，第二遍的输出删掉。
- 同时在跑 `23-deckcraft`、`24-pdfcraft`（目录 `w68-deckcraft`、`w69-pdfcraft`），别碰。
