# 报告：发版附件瘦身（task/asset-size）

照任务书做了“要做”1–3：源码附件按许可义务收拢（方案 5.2 第 1 步），程序包整个换成确定性 xz、不拆，文档同步。
在工作站 `~/h5box-toolchain/w316-asset-size/` 上用 v0.10.0 的 stage 与输入、`apps-sc3r-office.tgz`、918b6869 回归的 `node.jsexe` 出了
v0.11.0 的两个附件：程序包 **205,959,804 B**，源码附件 **267,827,200 B**（v0.10.0 是 281,503,110 B 与 1,826,897,920 B；数字是返工后的）。
验收 5 条都跑了，都过；返工见文末“返工”一节；没发版、没上传、没打标签，没改 `src/`、`.github/`。

## 改了什么

| 提交 | 内容 |
| --- | --- |
| feat:源码附件按许可义务收拢 | `tools/release/` 的 `lib.sh`、`stage.sh`、`check.sh`、`components.tsv`、`release.sh`、`THIRD-PARTY.md.in`、`README-src.md.in` |
| feat:程序包换成确定性 xz，不拆 | `finalize.sh`（`xz -6 -T1`）、`check.sh` 解 `.tar.xz`、`README-bin.md.in`、`bench/ci/fetch-apps.mjs`、README 中英文、`docs/images.md` |
| docs:改写源码附件的规矩并记进 v0.11.0 草稿 | `docs/third-party-programs.md`、`docs/releases/v0.11.0.md` |

要点（细节在提交说明与 `docs/third-party-programs.md`“源码附件‘不附’范围与依据”）：

- **两层守卫**（返工后在 `guard.awk`，见“返工”）：① 略去的组件自己的许可要在宽松白名单里；② 它进入的每个文件的许可、同文件每个组件的许可
  都要在白名单加弱 copyleft（MPL-2.0、AFL-2.1、Artistic-2.0、Vim）里，GPL、LGPL 与认不出的一律 FAIL。同一组件在某个文件里取宽松那支时，
  在“文件”表的组件名后写“按 X 用”，X 须是原表达式 OR 的一支（只用在 `node-native.wasmlib` 的 Mbed TLS；它在 git、curl 里仍按 GPL 那支、整包附）。
- **crate**：`omitted()` 只挑所有使用者都被 `omit crates` 点名、`spdx()` 判为宽松、且有自己许可文件的 crate。
  MPL 的 symphonia 16 个、smartstring、acadrust，CC0 的 tiny-keccak，带 OFL 字体的 `epaint_default_fonts`，
  没有许可文件的 `vex-sdk`、`wasip1`、`fortanix-sgx-abi` 留在 `rust/crates/`（23 个 `.crate`）。全部 23 个 Rust 程序都有 `omit crates` 行；
  略去的 crate 有 849 个。
- **upstream**：新加 68 条 `omit upstream`（连原有的共 99 条，其中 linux-uapi 带许可说明）：七款桌面程序与 craft-libs、craft-i18n、storytold 一族的 Git 快照，
  Node.js、CPython、OpenSSL、SQLite、xz、bzip2、Brotli、Zstandard、LVGL、raylib、SDL3、ImGui、foot、fcft、tllist、pixman、Wayland、
  wayland-protocols、libxkbcommon、fontconfig、FreeType、harfbuzz（含 subset）、matplotlib、pandas、lxml、libxml2、libxslt、qhull、
  fonttools、sheenbidi、libraqm、pybind11、regex、typing-extensions、jq、OpenSSH、zip、unzip、winprint、rust-src、Noto Sans SC 与 craft-fonts。
  照旧附的：GPL/LGPL 程序和链进它们的库（含 FFmpeg 的 OpenH264 等编解码库、PCRE2、Expat、ncurses、wali-musl）、libdbus、CA 证书包，
  Vim 一组，以及 `khronos`、`webgpu-headers`（几个单文件，不到 0.8 MB）。
- **`part`**：行尾可多给一列打包名；路径列可列多个目录或文件；`.tar.xz` 用 `xz -6 -T1`。LLVM 23.1.4 一行抽
  `runtimes libcxx libcxxabi libunwind libc cmake llvm/cmake llvm/utils/llvm-lit third-party LICENSE.TXT`，
  得 `llvm-project-23.1.4.src-runtimes.tar.xz`（12,259,048 B，原整包 179,272,572 B 进 `archive/`）。
- **`h5box/`**：从上一版整目录照搬改为按清单收：三份文档点名的归档、“构建记录”各提交的工具链、`components.tsv` 读的提交的工具链。
  这样去掉了 17 份不再被引用的工具链（05a16fb、1578a8d、25fccdd、389b60b、560dd10、58df833、7651796、85545e2、8a28436、90c7c90、944b7f3、
  9d7de04、aca413e、bfbf718、c65221e、ca63746、d005a88；aca413e 的整树仍附）与 7 份宽松许可程序的整仓快照
  （node.jsexe 的 4d04a7ab… 及六个桌面程序提交；模板里改为 h5box 仓库的提交链接）。`check.sh` 加了一条：`h5box/` 里没有清单外的归档。剩 33 份，25.4 MB。

## 验收

1. **同一日期两遍逐字节一致、`CHECK-DONE`**（第一轮；返工后在 efcad69 上重跑的两遍见“返工”）：`final.sh` 在 399618b（与分支头的 `tools/release/` 相同）上并行跑两遍
   `release.sh 0.11.0 2026-12-12`（`taskset` 单核、`nice 19`，见“与任务书不同的做法”）。

   ```
   final1: release 0.11.0: 697 s … h5box-apps-0.11.0: sha256sum -c of 2386 files OK … source: sha256sum -c of 330 files OK … CHECK-DONE（0 个 FAIL）
   final2: release 0.11.0: 694 s … 同上 … CHECK-DONE（0 个 FAIL）
   final1 exit 0 / final2 exit 0
   same h5box-apps-0.11.0.tar.xz
   same h5box-apps-0.11.0-source.tar
   same SHA256SUMS
   same archive/SHA256SUMS
   0e1b6766a9835ac799eeddee4cc3f5d110c87c4d0f96dc12405d2ddacad21a1b  h5box-apps-0.11.0.tar.xz
   7486fc42308709d52656ce936d3538465de89fe4346491451e57863f7aba17c4  h5box-apps-0.11.0-source.tar
   ```

   之前在 9ddbd65 上也跑过一遍（`run1`，CHECK-DONE，912 s）；之后只改了模板措辞，最终以上面这对为准。

2. **体积**：源码附件 267,827,200 B ≤ 270 MB；全部附件见下表，合计 ≤ 500 MB。
3. **合规反证**（`neg.sh`，各在一份硬链接的检出副本里改一处、整套 `release.sh` 跑一遍；输出存 `logs/neg-summary.txt`）：

   | 改动 | `release.sh` 退出码 | 守卫报的（节选） |
   | --- | --- | --- |
   | `omit upstream mbedtls` | 1，`CHECK-FAILED: 6 problems` | `Mbed goes into a file whose licence is GPL-2.0-only…`；`Mbed is omitted, but its own licence is Apache-2.0 OR GPL-2.0-or-later` |
   | `omit upstream zlib` | 1，`CHECK-FAILED: 8 problems` | `zlib goes into a file whose licence is GPL-2.0-only…`；`…LGPL-2.1-or-later`；`zlib goes into a file with FFmpeg: LGPL-2.1-or-later` |
   | `omit upstream dbus`（AFL） | 1，`CHECK-FAILED: 3 problems` | `libdbus is omitted, but its own licence is 按 AFL-2.1 用` |
   | `omit upstream ca-certificates`（MPL） | 1，`CHECK-FAILED: 3 problems` | `Mozilla is omitted, but its own licence is MPL-2.0` |
   | `omitted()` 去掉许可筛选（acadrust 等 MPL crate 被移进 archive/） | 1，`CHECK-FAILED: 20 problems` | `rust/crates/acadrust-0.6.6.crate is omitted, but its licence is MPL-2.0`（smartstring、symphonia 16 个、tiny-keccak、epaint_default_fonts 同） |

   acadrust 是 crate，没有 `omit upstream` 那种单独点名的写法；它只能经“某程序的 crate 全略”被带走，所以反证是把筛选拿掉，
   看 `check.sh` 独立的 `spdx()` 核对能不能拦下。每例另有一条“`THIRD-PARTY.md` 仍写着该组件的源码路径”的 FAIL，是模板没跟着改的连带结果。
4. **只用 part 包重跑工具链的 libcxx 阶段**（`libcxx-part.sh`，经 `with-lock.mjs` 排队，容器 `h5box-w316-libcxx`、`--cpuset-cpus 0-15`）：
   以 `h5box-toolchain:sc3` 为底，先把镜像里现有的 libc++ 挪开，再原样执行 Dockerfile `libcxx` 阶段的 RUN（只把下载与 sha256 核对换成拷 part 包），
   44 s 编完；4 组产物 10 个静态库与 `include/c++` 和镜像里由整包编出的**逐字节相同**：

   ```
   nproc: 16
   stage: 44 s
   same /opt/libcxx/lib/libc++.a … same /opt/libcxx-eh-pic/lib/libunwind.a（10 个）
   same include/c++
   ```

5. **新程序包与 `apps-sc3r-office.tgz` 逐文件一致、fetch-apps 新旧都能取能验**（`cmp-apps.sh`）：

   ```
   new apps/: 159 files; apps-sc3r-office.tgz + node: 159 files
   APPS-IDENTICAL (every file's sha256)
   --- fetch-apps: new h5box-apps-0.11.0.tar.xz
   fetch-apps: archive sha256 verified (0e1b6766…21a1b)
   fetch-apps: internal SHA256SUMS verified (2386 files, 159 under apps/)
   --- fetch-apps: old h5box-apps-0.10.0.tar.gz (bench/apps.lock.json)
   fetch-apps: archive sha256 verified (82502546…d553)
   fetch-apps: internal SHA256SUMS verified (2386 files, 159 under apps/)
   fetch-new: demo/apps the same as the package's apps/
   ```

   比对的底是 `~/h5box-toolchain/apps/apps-sc3r-office.tgz` 解开后换入 `w311-release-prep/node-918b6869/` 的 `node.jsexe`、`node-amaro.js`。

   本地另用 9.9.9 的假包（`.tar.xz` 与 `.tar.gz` 各一）跑过 `fetch-apps.mjs --local-archive`，两种都 verified 并解出。

## 数字

| 附件 | v0.10.0（B） | 本分支出的 v0.11.0（B） | 变化 |
| --- | ---: | ---: | ---: |
| 程序包 | `h5box-apps-0.10.0.tar.gz` 281,503,110 | `h5box-apps-0.11.0.tar.xz` 205,959,804 | −26.8% |
| 源码附件 | `h5box-apps-0.10.0-source.tar` 1,826,897,920 | `h5box-apps-0.11.0-source.tar` 267,827,200 | −85.3% |
| 浏览器运行时 | `h5box-dist-0.10.0.tar.gz` 2,320,557 | 未出（本任务不打 dist；v0.11 主包与伴生包各有 2.0 MiB 上限） | — |
| `SHA256SUMS` | 7,494 | 未出（发版时拼） | — |
| 合计 | 2,110,729,081 | 473,787,004（两个 apps 附件）；加 v0.10.0 大小的 dist 约 476.1 MB，按 dist 与伴生包各取上限 2 MiB 算 ≤ 478.0 MB | 约 −77% |

源码附件内容 267,538,091 B（331 个文件）：`upstream/` 234,997,027、`h5box/` 25,408,130、`rust/` 4,284,024、`patches/` 2,777,425，其余是两份清单与 tar 头。
`archive/`（本地留，不发）961 个文件，1,928,334,139 B。单遍 `release.sh` 在负载下 694–912 s（`xz -6` 单线程打 660 MB 约 5 分钟；v0.10.0 用 gzip 时 387 s）。

## 工作站产物（`~/h5box-toolchain/w316-asset-size/`）

| 路径 | 大小（B） | sha256 |
| --- | ---: | --- |
| `out/h5box-apps-0.11.0.tar.xz` | 205,959,804 | `60a1af6ab2a3d78758b2a64c47bcf60acfb993c89c93ca03ba58a8dc4cdacd20` |
| `out/h5box-apps-0.11.0-source.tar` | 267,827,200 | `4a52b353c0fe394e8733098728bee13ce6d79e695a24f63266047b7e413e4ebe` |
| `out/SHA256SUMS` | 186 | 上面两行（返工后两遍终跑出的，与 `release.sh` 出的 `SHA256SUMS` 逐字节相同） |
| `out/archive/` | 961 个文件，1,928,334,139 | 本地留存的不附原包与 `archive/SHA256SUMS`（`sha256sum -c` 通过）；都是 v0.10.0 stage/输入的硬链接，不另占盘 |

`scripts/`：`run.sh`（一遍 `release.sh`）、`final.sh`（两遍并比对）、`neg.sh`（反证）、`neg2.sh` 与 `negq.sh`（返工的反例）、`libcxx-part.sh`、`cmp-apps.sh`、`two.sh`；`logs/`：各次输出（`neg-summary.txt` 是反证汇总）。
克隆与输入（`repo/`、`inputs/`）、各遍的 stage 与反证副本已删；重跑要按上文“推进到基于 0.10.0”重建 `inputs/`、克隆分支到 `repo/`。没有留下容器与后台进程。

## 与任务书、方案不同的做法

- **推进到基于 0.10.0**：`RELEASE_PREV_VERSION` 默认改为 0.10.0、`release.sh`/`stage.sh` 文件头同步。0.9.0 的 stage（`w85-rel090`）12-12 已清理，
  只能以 0.10.0 的 stage（`w290-rel0100/rel/out-1/stage`）为上一版；`inputs/` 由 `w290-rel0100/rel/inputs` 硬链接而来，`node/` 换成
  `w311-release-prep/node-918b6869/`（sha256 与 `stage.sh` 的 `NODE_SHA256` 一致），`dl/` 补了 `llvm-project-23.1.4.src.tar.xz` 的硬链接。
- **`DROPPED` 去掉**，改为按清单收 `h5box/`（见上）；`node.jsexe` 的整树不再进源码附件，所以发版不必再往 `h5box-src/` 放它。
- **发版脚本没走排队锁**：`release.sh` 是单线程的（tar、sha256sum、`xz -T1`），排队时前面有 5 个 llama 回归，按“吃多核的才排队”处理，
  用 `nice -n 19 taskset -c <一个核>` 在 0–15 号核里跑；吃多核的 libcxx 构建排了队。
- **khronos、webgpu-headers 照旧附**（方案把它们算进宽松可链）：几个单文件，改链接要逐个写原始地址，收益不到 0.8 MB。
- **OFL 的 crate 不略去**：`spdx()` 白名单没加 OFL，`epaint_default_fonts` 照附（方案 T6 把它算作可选，0.79 MB）。
- 方案第 3 步（无损裁剪、OpenH264 `part`、重编 modeling）照任务书没做；OpenH264 的 60.3 MB 测试视频仍在源码附件里，是现在最大的一项。

## 拿不准的

- **4 份重打不出的 Git 快照**（wordcraft、craft-i18n e56d2624、craft-fonts、vectorcraft）现在不附，`THIRD-PARTY.md` 写“`git archive` 的 …（本地 archive/ 留原份）”与 sha256；
  按上游提交能取到同样的源码树，但取不到同样字节的 tar.gz。它们都是宽松许可/OFL，没有源码义务，按任务书改链接；若要“下载即可核对 sha256”，只能照旧附（约 57 MB，会超 270 MB）。
- **270 MB 余量很小**：267.83 MB。v0.11 再加程序（如 llama.cpp）时，若链进 GPL/LGPL 部件会直接顶到上限；下一步最大的空间在 OpenH264 的 `part`（−59.4 MB）。
- 模板里 `THIRD-PARTY.md` 的“说明”各节我按新做法改了措辞（Rust 程序、Rust 写的 Python 扩展、PdfCraft、三维建模、CAD、图像编辑、h5box 自己的部分），请过目。

## 没做成的

无。

## 返工

先把 origin/main（c1e79e6）合进分支（合并提交 75545cf，没碰 `tools/release/`），改动在 efcad69 与本报告的提交里。

### 逐条改法

| 条 | 改法 |
| --- | --- |
| H1 | `check.sh` 的两层守卫移进新的 `guard.awk`：每条 `omit upstream` 都跑两层，不看 NF；第三列只许 `noted`（现只有 linux-uapi）里的组件带，别的带了就 FAIL，且照样跑两层 |
| H2 | `omit crates <程序>`：程序本身按“文件”表那一行判第 2 层（有 `LICENSES/<程序>/` 的按目录对，否则按 `<程序>.wasm` 那行；`std` 对 rust），许可列先按“按 X 用”取 X，含 GPL 等即 FAIL |
| M1 | 黑名单换白名单：`CRATES_OK`（crate 共用）加 OFL-1.1、UFL-1.0、FTL、bzip2-1.0.6、blessing、curl、PSF-2.0、CNRI-Python、MIT-CMU、libpng-2.0、Qhull、HPND、X11 变体、Info-ZIP、BSL-1.0、Bitstream-Vera 等与 `LicenseRef-{Arev,DEC,matplotlib}`、公有领域；SPDX 判定抽成 `spdx.awk`（`/` 作 AND、括号、`WITH` 例外须在表里）。认不出的一律 FAIL；第 2 层另许 MPL-2.0、AFL-2.1、Artistic-2.0、Vim。说明文字不分大小写再拒一遍 gpl、general public、affero、mpl、epl、cddl、artistic、copyleft、cc-by-sa 等；版本号样的词不在表里也 FAIL。为此把模板里写成散文的许可改成标识（libxkbcommon→LicenseRef-DEC，DejaVu→Bitstream-Vera AND LicenseRef-Arev，matplotlib→LicenseRef-matplotlib，FreeType 写全 `FTL OR GPL-2.0-or-later（按 FTL 用）`） |
| M2 | “按 X 用”的 X 必须是原表达式按 ` OR ` 拆出的一支，“组件”“文件”两表的每格都查 |
| M3 | “文件”表里对不上“组件”任一行的组件名 FAIL；组件与 `LICENSES/` 目录一一对应时精确对，共用一个目录的各行都查；略去的组件一行“文件”也没进也 FAIL |
| M4 | NOTICE 那段改成 `.tar.xz`（0.11.0 前为 `.tar.gz`）与新规矩 |
| M5 | README-src、THIRD-PARTY 的 tzcode/tzdata 与 matplotlib 字体/Qhull 两条、README-bin、third-party-programs.md 里“在源码附件里”的说法按实改；`check.sh` 加一条：略去的组件，三份文档表格外的行写 `upstream/<c>/` 即 FAIL |
| M6 | `docs/releases/v0.11.0.md` 与 `finalize.sh` 文件头：Windows 11 自带 tar；Windows 10 用 7-Zip、Git Bash 或 WSL |
| M7 | 查了 GitHub release：带程序包与源码附件的是 v0.1.0、v0.3.0、v0.4.0、v0.10.0；v0.2.0、v0.5.0–v0.9.0 只挂 `h5box-dist`。third-party-programs.md 的留存说法与 v0.9.0 三行照此改 |
| M8 | `release.sh` 开头 `unset XZ_OPT XZ_DEFAULTS GZIP TAR_OPTIONS`、`export LC_ALL=C`、`umask 022`；tar 加 `--format=gnu`，xz 加 `--check=crc64`（`finalize.sh` 与 `lib.sh` 的 part）；README-src 记打包所用 `tar (GNU tar) 1.35 与 xz (XZ Utils) 5.4.5`（`stage.sh` 现取） |
| M9 | bench-ci.md:207 改为 `.tar.xz（v0.11.0 前为 .tar.gz）` |
| 低 | stage.sh:25 去掉撇号；29 行 Git 快照写上提交号（“sha256 是这一份的，以提交为准”）；GitHub 标签归档注明以 sha256 为准；README-src 补 LGPL-2.1 §6 一句、npm 的 Artistic-2.0 补进只链依据 |

### 反例

每例在一份硬链接副本里改一处，整套 `release.sh 0.11.0 2026-12-12` 单核 `nice 19` 跑一遍（`scripts/neg2.sh <例> <old|new>`）；
old 是返工前的分支头 258566e，new 是 efcad69。各例摘要在工作站 `logs/neg2/`。

| 例（条） | 改动 | old：exit / FAIL | new：exit / FAIL（节选） |
| --- | --- | --- | --- |
| ffmpeg-note（H1） | `omit upstream ffmpeg COPYING.LGPLv2.1` | 1 / 2；**不附写法 0 / 0，`CHECK-DONE`** | 1 / 7；不附写法 1 / 5：`ffmpeg goes into ffmpeg.wasm, whose licence is LGPL-2.1-or-later`、`…with LAME: LGPL-2.0-or-later`、`ffmpeg is omitted, but 组件 FFmpeg… is under LGPL-2.1-or-later`、`omit upstream ffmpeg has a licence note, which only linux-uapi may have` |
| crate-prog（H2） | `wl-copy.wasm` 那行许可改成 GPL-3.0-or-later，rust、wl-clipboard-rs 改回附 | 0 / 0，`CHECK-DONE` | 1 / 3：`the program wl-copy (omit crates) goes into wl-copy.wasm… whose licence is GPL-3.0-or-later`（wl-paste、std 同） |
| vim（M1） | `omit upstream vim` | 1 / 2；**不附写法 0 / 0，`CHECK-DONE`** | 1 / 3；不附写法 1 / 1：`vim is omitted, but 组件 Vim（…） is under Vim` |
| dbus-anyx（M2） | `omit upstream dbus`，libdbus 改“按 MIT 用” | 1 / 2；**不附写法 0 / 0，`CHECK-DONE`** | 1 / 4；不附写法 1 / 2：`组件 libdbus…: 按 MIT 用, which is no branch of AFL-2.1 OR GPL-2.0-or-later`、`source/README.md says upstream/dbus/ is there` |
| name-unmatched（M3） | `sdl3-demo.wasm` 那行多写“readline（GPL-3.0-or-later）” | 0 / 0，`CHECK-DONE` | 1 / 1：`文件 sdl3-demo.wasm: readline（GPL-3.0-or-later） is the name of no row of 组件` |
| upstream-text（M5） | “说明”加一行“SDL3 源码在源码附件的 `upstream/sdl3/`” | 0 / 0，`CHECK-DONE` | 1 / 1：`THIRD-PARTY.md says upstream/sdl3/ is there: …` |
| xz-opt（M8） | 环境里 `XZ_OPT=-9e` | 0 / 0，但程序包 `1ea9a680…`、源码附件 `7d347521…`，与同代码的基线 `0e1b6766…`、`7486fc42…` 都不同 | 0 / 0，`60a1af6a…`、`4a52b353…`，与两遍终跑相同 |
| mbedtls（第一轮） | `omit upstream mbedtls` | 第一轮：1 / 6 | 1 / 4：`mbedtls goes into git-remote-http.wasm, whose licence is GPL-2.0-only`、`…with Git: GPL-2.0-only` |
| zlib（第一轮） | `omit upstream zlib` | 第一轮：1 / 8 | 1 / 9：进 `ffmpeg.wasm`（LGPL、LAME）、`git.wasm`、`git-remote-http.wasm`（GPL）各报 |
| dbus（第一轮） | `omit upstream dbus` | 第一轮：1 / 3 | 1 / 4：`dbus is omitted, but 组件 libdbus… is under AFL-2.1` |
| ca-certificates（第一轮） | `omit upstream ca-certificates` | 第一轮：1 / 3 | 1 / 3：`ca-certificates is omitted, but 组件 Mozilla 的 CA 证书包… is under MPL-2.0` |
| crates-unfiltered（第一轮） | `omitted()` 去掉许可筛选 | 第一轮：1 / 20 | 1 / 20：`rust/crates/acadrust-0.6.6.crate is omitted, but its licence is MPL-2.0` 等 |

说明：

- ffmpeg-note、vim、dbus-anyx 只改 `components.tsv` 时，旧 `check.sh` 并非 0 FAIL，但 2 条 FAIL 都来自一致性检查，不是许可守卫：
  `THIRD-PARTY.md gives upstream/<c>/… which the source attachment does not have` 与 `组件 <c>: names upstream/<c>/, which is omitted`，
  报的是模板那一行仍写着源码路径。所以每例另跑一个“不附写法”（`COH=1`）：把“组件”那行照略去的组件该有的样子改成“不附：<上游地址>”与 sha256。
  旧代码上这三例都是 exit 0、0 FAIL、`CHECK-DONE`，许可守卫确实被绕过；新代码上都 FAIL、exit 1，报的有许可、第三列或“按 X 用”。
- dbus-anyx 的不附写法在新代码上没有第 1 层那条，因为“按 MIT 用”让第 1 层按 MIT 判了；拦住它的是 M2。另一条 FAIL 是
  `README-src` 的 WordCraft 构建说明写着 `upstream/dbus/`，即 M5 的新规则（dbus、dbus-anyx 同）。
- xz-opt 不会 FAIL，因为改法是让环境变量不起作用，而不是去检查它：旧代码出的附件跟着 `XZ_OPT` 变了，新代码出的与终跑逐字节相同。
- 第一轮的 5 例在新代码上照样 FAIL。mbedtls 比第一轮少 2 条：第一轮的黑名单看见它自身许可 `Apache-2.0 OR GPL-2.0-or-later` 里的 GPL
  就报（“its own licence”与“with Mbed”两条），白名单按 OR 取 Apache-2.0 那支，判得过；拦它的是第 2 层，它进了 GPL 的 `git-remote-http.wasm`。

### 两遍终跑与体积

`final.sh` 在 efcad69 上并行跑两遍（6、7 号核），两遍都 `CHECK-DONE`、0 个 FAIL、exit 0（771 s、779 s），程序包、源码附件、`SHA256SUMS`、
`archive/SHA256SUMS` 逐字节相同；守卫给 121 条“layers 1 and 2 checked”。

```
60a1af6ab2a3d78758b2a64c47bcf60acfb993c89c93ca03ba58a8dc4cdacd20  h5box-apps-0.11.0.tar.xz      205,959,804 B
4a52b353c0fe394e8733098728bee13ce6d79e695a24f63266047b7e413e4ebe  h5box-apps-0.11.0-source.tar  267,827,200 B
```

体积：程序包比第一轮（205,979,836 B）小 20,032 B，解开后大 10,240 B。两包成员清单相同，包内 `SHA256SUMS` 只有
`README.md`、`THIRD-PARTY.md` 两行不同（措辞改了）；第一轮也已是 gnu 格式、CRC64 校验（本机 tar 1.35 与 xz 5.4.5 的默认值），
所以 `--format=gnu`、`--check=crc64` 只是把默认值钉死，不改字节；体积的变化只来自这两份文档改了之后 xz 的压缩结果。
源码附件大小不变（README 多 1,070 B，tar 按 10 KiB 记录补齐，总长没变）、sha256 变了：包内 `SHA256SUMS` 只有 `README.md` 一行不同，
其余成员与第一轮逐字节相同；`archive/SHA256SUMS` 与第一轮相同。
