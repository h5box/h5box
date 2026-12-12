# 发版附件瘦身：源码包合规收拢、程序包换 xz（不拆）

背景：v0.10.0 的 release 附件合计约 2.11 GB，其中对应源码包 1.83 GB，已逼近 GitHub 单文件 2 GiB 的上限；程序包 281.5 MB。
工作站上的方案（`~/h5box-toolchain/archive/w292-plan-asset-size/plan.md`）测过：源码包里约 1.43 GB 不是许可义务必带的。
12-12 用户定：**程序包不拆成多个附件**。所以只做方案的第 1 步，再把程序包整个换成 xz，目标全部附件合计 500 MB 以内（推算约 450 MB）。

## 先读

- `AGENTS.md`（整份）、`docs/tasks/README.md`、`docs/third-party-programs.md`（整份）、`tools/release/` 下的脚本与模板。
- 工作站上的方案全文（路径见上）：第 0、1.2、2.2、2.4、5.2 节。照它做，与本任务书不一致的以本任务书为准。

## 分支与构建机

- 从 `origin/main` 开 `task/asset-size`，推到同名分支。本任务准许改 `tools/release/`。
- 发版脚本要在工作站（WSL）上跑：用 ssh 工具申请主机 `wsl-123`（会请用户批准一次）。工作站能匿名拉公开仓库。
- 工作站上只用 `~/h5box-toolchain/w316-asset-size/`（新建）；v0.10.0 的发版输入与产物在 `~/h5box-toolchain/w290-rel0100/`，只读。
  其余规矩同 `AGENTS.md`“环境”与 README“构建机”（排队、0–15 号核、`h5box-` 容器、不用 sudo）。

## 要做

1. **源码包合规瘦身**（方案 5.2 第 1 步，全照做）：`part` 支持多路径与 `.tar.xz`，LLVM 23.1.4 只带用到的目录；
   `check.sh` 守卫拆成两层（GPL/LGPL 整程序及静态链入库一律不许 `omit`；MPL/AFL 只保覆盖模块本身）；
   宽松许可、OFL 字体、无源码义务的组件改成“上游链接 + SHA-256”，原包仍进本地 `archive/`；清掉孤儿快照。Vim 一组留在源码包里（零争议）。
2. **程序包换 xz、不拆**：`h5box-apps-<v>.tar.gz` 改成 `h5box-apps-<v>.tar.xz`（确定性 xz，参数照方案 2.2 的实测选）。
   用到这个包的地方一并改：`bench/ci/fetch-apps.mjs`（和 `bench/apps.lock.json` 的读法，旧的 `.tar.gz` 仍要能读）、
   README 中英文的安装命令（`tar -xf`）、`docs/third-party-programs.md`、`docs/images.md`。
   `modeling.wasm` 内置许可页写的是旧包名：不重编，在 `docs/releases/v0.11.0.md` 草稿里写明新旧名的对应。
3. `docs/third-party-programs.md` 的源码附件规矩照新做法改写（哪些必带、哪些改链接、依据）。

## 验收

- 同一日期连跑两遍 `tools/release/release.sh`，所有附件与 `SHA256SUMS` 逐字节一致，`check.sh` 出 `CHECK-DONE`（0 FAIL）。
- 源码包 ≤ 270 MB；全部附件合计 ≤ 500 MB。报告给出每个附件的字节数，与 v0.10.0 对照。
- 合规反证：临时把一个 GPL/LGPL 静态链入库（如 `mbedtls`、`zlib`）或 MPL 模块（如 `acadrust`）加进 `omit`，`check.sh` 必须 FAIL 并非零退出。
- 只用瘦身后的 LLVM `part` 包重跑工具链镜像的 `libcxx` 阶段能编通（方案 5.2 第 1 步验收 4）。
- 新程序包解开后与 `apps-sc3r-office.tgz`（加回归生成的 `node.jsexe`、`node-amaro.js`）逐文件 sha256 一致；
  `bench/ci/fetch-apps.mjs` 对新旧两种包都能取、能验（本地或工作站跑一次）。

## 不做

- 不拆程序包；不做方案第 3 步（无损裁剪、OpenH264 `part`、重编 `modeling.wasm`）。
- 不发版、不打标签、不上传任何附件；不改 `src/`；不动 `.github/`。
