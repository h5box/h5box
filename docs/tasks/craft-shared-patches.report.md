# Craft 共用补丁梳理与 PhotoCraft / CADCraft 摸底报告

- 分支：`task/craft-shared-patches`（基于 `win/main` `71ce5cc39d13428023b052d342e440bd46f16f00`）
- 提交：
  - `6a027e71`：`build:统一 Craft 共用 vendor 补丁命名并合并 craft-window 补丁`
  - `2abcb96f`：`docs:同步 Craft 共用补丁新名并补充新程序补丁清单`
  - `ea8c5a88`：`docs:补充 Craft 共用补丁整理与 PhotoCraft/CADCraft 摸底报告`
  - `5fcac578`：`docs:修正历史构建记录补丁名并完善 Craft 新程序清单`（复审修正）
  - 本报告复审修订随后续提交加入，合入时按 `docs/tasks/README.md` 删除
- 未改动禁止路径：`src/`、`tests/`、`tools/release/`、`.github/`、`w10/` 均未改动

---

## 1. 现状清单

### 1.1 全部补丁使用矩阵（改后文件名；括号内为旧名）

#### A. 配方 `CRAFT_VENDOR_PATCHES`（原 21 份，改后合并减为 20 份）

| 补丁文件 | 目标 crate | WordCraft | GridCraft | DeckCraft | PdfCraft | 归类 / 处理 |
| --- | --- | :---: | :---: | :---: | :---: | --- |
| `craft-dialogs-no-zenity-probe.patch`（原 `wordcraft-craft-dialogs.patch`） | `craft-dialogs-0.1.0` | ✓ | ✓ | ✓ | ✓ | 共用改名，内容未改 |
| `craft-dialogs-wali-portal.patch` | `craft-dialogs-0.1.0` | — | — | — | ✓ | 通用门户补丁，已无程序前缀 |
| `rfd-0.17-no-zenity.patch` | `rfd-0.17.2` | ✓ | ✓ | ✓ | ✓ | 共用，已无程序前缀 |
| `rfd-0.17-wali-portal.patch` | `rfd-0.17.2` | — | — | — | ✓ | 通用门户补丁，已无程序前缀 |
| `zbus-5.19-no-spawn.patch` | `zbus-5.19.0` | ✓ | ✓ | ✓ | ✓ | 共用，已无程序前缀 |
| `craft-theme-default-name.patch` | `craft-theme-0.1.0` | ✓ | ✓ | ✓ | ✓ | 共用，已无程序前缀 |
| `craft-ui-shell-no-wgpu-x11.patch`（原 `wordcraft-craft-ui-shell.patch`） | `craft-ui-shell-0.1.0` | ✓ | ✓ | ✓ | ✓ | 共用改名，内容未改 |
| `craft-print-no-spool.patch`（原 `wordcraft-craft-print.patch`） | `craft-print-0.1.0` | ✓ | ✓ | — | ✓ | 共用改名，内容未改 |
| `craft-ui-contract-no-fc-match.patch`（原 `wordcraft-craft-ui-contract.patch`） | `craft-ui-contract-0.1.0` | ✓ | ✓ | ✓ | ✓ | 共用改名，内容未改 |
| `craft-ui-contract-dialog-focus.patch`（原 `wordcraft-craft-dialog-focus.patch`） | `craft-ui-contract-0.1.0` | ✓ | ✓ | — | ✓ | 共用改名，内容未改（DeckCraft `82ae5969` 已修；PdfCraft `9888a585` 非其后代，仍需本补丁） |
| `craft-window-no-gsettings.patch`（原 `wordcraft-craft-window.patch` + `deckcraft-craft-window.patch`） | `craft-window-0.1.0` | ✓ | ✓ | ✓ | ✓ | 合并为单份（见第 2 节） |
| `craft-latex-written-by.patch` | `craft-latex-0.1.0` | ✓ | — | — | — | 单程序用，已无程序前缀 |
| `deckcraft-craft-ui-contract-fonts.patch` | `craft-ui-contract-0.1.0` | — | — | ✓ | — | DeckCraft 专用（含 `preload_for_ui`、`stack.rs` 与 XDG/HOME 路径） |
| `deckcraft-craft-host-pool.patch` | `craft-host-0.1.0` | — | — | ✓ | — | DeckCraft 专用（常驻线程池） |
| `pdfcraft-craft-ui-contract-cjk.patch` | `craft-ui-contract-0.1.0` | — | — | — | ✓ | PdfCraft 专用（`files.rs` 仅加一行系统字体路径） |
| `pdfcraft-craft-pkcs7.patch` | `craft-pkcs7-0.1.0` | — | — | — | ✓ | PdfCraft 专用 |
| `pdfcraft-craft-font-store.patch` | `craft-font-store-0.1.0` | — | — | — | ✓ | PdfCraft 专用 |
| `pdfcraft-craft-font-manager.patch` | `craft-font-manager-0.1.0` | — | — | — | ✓ | PdfCraft 专用 |
| `pdfcraft-craft-font-catalog.patch` | `craft-font-catalog-0.1.0` | — | — | — | ✓ | PdfCraft 专用 |
| `pdfcraft-rustix-1.1-statx.patch` | `rustix-1.1.6` | — | — | — | ✓ | PdfCraft 专用 |

#### B. 脚本内置 vendor 补丁（`build-craft.sh` / `patch-craft-platform.sh` / `patch-rustix.sh`，按实际存在 crate 自动应用）

| 补丁文件 | 目标 crate | WordCraft | GridCraft | DeckCraft | PdfCraft |
| --- | --- | :---: | :---: | :---: | :---: |
| `winit-0.30-no-kwin-blur.patch` | `winit-0.30.13`（`a517b384`） | ✓ | ✓ | — | — |
| `winit-0.30-no-kwin-blur-0dfcec0e.patch` | `winit-0.30.13`（`0dfcec0e`） | — | — | ✓ | ✓ |
| `linux-raw-sys-0.4-wali.patch` | `linux-raw-sys-0.4.15` | ✓ | ✓ | ✓ | ✓ |
| `rustix-0.38-wali.patch` | `rustix-0.38.44` | ✓ | ✓ | ✓ | ✓ |
| `rustix-1.1-wali-epoll.patch` | `rustix-1.1.6` | ✓ | ✓ | ✓ | ✓ |
| `rustix-1.1-wali-syscall.patch` | `rustix-1.1.6` | ✓ | ✓ | ✓ | ✓ |
| `libc-0.2-wali-cmsg.patch` | `libc-0.2.*` | ✓（0.2.191） | ✓（0.2.190） | ✓（0.2.190） | ✓（0.2.189） |
| `dirs-sys-0.5-no-option-ext.patch` | `dirs-sys-0.5.0` | ✓ | ✓ | ✓ | ✓ |
| `cap-primitives-wali-openat2.patch` | `cap-primitives-4.0.3` | ✓ | — | ✓ | ✓ |
| `ring-wali.patch` | `ring-0.17.14` | ✓ | ✓ | ✓ | ✓ |
| `craft-proof-no-language-data.patch` | `craft-proof-0.1.0` | ✓ | — | — | — |
| `harfbuzz-subset-vendor.patch` | `harfbuzz-subset-sys-*` | ✓ | — | — | — |

#### C. 工作区、取依赖前与翻译补丁（均不合并，各程序独立）

| 类别 | WordCraft | GridCraft | DeckCraft | PdfCraft |
| --- | --- | --- | --- | --- |
| `CRAFT_PREFETCH_PATCHES` | — | `gridcraft-craft-dialogs-dep.patch` | — | `pdfcraft-winprint-dedup.patch` |
| `CRAFT_I18N_PATCHES` | `wordcraft-i18n-brand.patch`、`wordcraft-i18n-start-screen.patch` | —（内置 19 语种） | `deckcraft-i18n-zh-hans.patch` | `pdfcraft-i18n-zh-hans.patch` |
| 渲染器与退出钩子 | `wordcraft-renderer.patch`、`wordcraft-glow-exit.patch` | `gridcraft-renderer.patch` | `deckcraft-renderer.patch` | `pdfcraft-renderer.patch` |
| 桌面服务与子进程 | `wordcraft-desktop-services.patch`、`wordcraft-web-services.patch` | `gridcraft-desktop-services.patch`、`gridcraft-sandbox-wali.patch` | `deckcraft-desktop-services.patch` | `pdfcraft-desktop-services.patch` |
| 字体发现与界面字库 | `wordcraft-ui-font.patch` | `gridcraft-fonts-h5box.patch` | `deckcraft-fonts-h5box.patch` | `pdfcraft-fonts-h5box.patch` |
| 品牌与关于/许可页 | `wordcraft-brand.patch` | `gridcraft-brand.patch` | `deckcraft-brand.patch` | `pdfcraft-brand.patch` |
| 桌面与 CLI 合一 | `wordcraft-one-program.patch` | `gridcraft-one-program.patch` | `deckcraft-one-program.patch` | `pdfcraft-one-program.patch` |
| 系统窗框 | — | `gridcraft-box-frame.patch` | — | `pdfcraft-box-frame.patch` |
| 翻译/语言/其余专项 | `wordcraft-idle.patch` | `gridcraft-file-chooser.patch`、`gridcraft-language.patch` | `deckcraft-i18n.patch`、`deckcraft-perf.patch` | `pdfcraft-no-ocr.patch`、`pdfcraft-no-boa.patch`、`pdfcraft-rsa-sign.patch` |

### 1.2 四个办公程序 `Cargo.lock` 钉定的 Git 仓库提交

| 上游仓库 | WordCraft (`77a530b1`) | GridCraft (`296a4bf9`) | DeckCraft (`078493b2`) | PdfCraft (`1955e563`) |
| --- | --- | --- | --- | --- |
| `storytold/craft-libs` | `b436ae992591173ce53fdb1314421ba2d8897e49`（91 crate） | `8fa4db64a9bb943520259ea95331a303ba788f21`（51 crate） | `82ae5969349f2f70175011e01983eea32e4ae905`（73 crate） | `9888a585552d872ec94734daf064f96a0a25c41e`（86 crate）<br>`8945bdb09b36245a1d442438ce8876377ef430d0`（`craft-nightly` 1 crate） |
| `storytold/egui` | `f5025284445ea19c35f746d96fc0b75468b3f560`（12 crate） | `b9770908e0f304896f9658d239a7b29cf8af1564`（12 crate） | `07c20531f89717e461c0f387dd1f9649553f9321`（11 crate） | `f5025284445ea19c35f746d96fc0b75468b3f560`（12 crate） |
| `storytold/winit` | `a517b3846ee8457d84ee4975110bfda6797c44dc` | `a517b3846ee8457d84ee4975110bfda6797c44dc` | `0dfcec0eb62fda5904137a63a6dd0c3d83295f45` | `0dfcec0eb62fda5904137a63a6dd0c3d83295f45` |
| `storytold/vectorcraft` | `6b3a6b8788ebcb420d69449199cbdf323888d27e` | `6b3a6b8788ebcb420d69449199cbdf323888d27e` | `6b3a6b8788ebcb420d69449199cbdf323888d27e` | `6b3a6b8788ebcb420d69449199cbdf323888d27e` |
| `storytold/winprint.rs` | `64e7afd4d1483512385012c340ecaaaf0f3beb7f`（`craft-winprint-gdi`）<br>`8ae097ef941b432b0e7671b1ec3a506800e65e57`（`winprint`） | 同左 | 同左 | 同左（经 `pdfcraft-winprint-dedup.patch` 去重） |
| `storytold/craft-ai-integrations` | — | — | `d94a3593adcff504eaaad9e5aee4c84fd2f07a72` | — |
| `storytold/harfbuzz` | `f32ed1e548eaa8852bff47e49a90629a013a2faa` | — | — | — |
| `storytold/craft-i18n`（`craft-i18n.rev`） | `e56d26244bbac099bfd42e23fb12f78a4be418a7` | — | `bfed1eb8df6f6fa9afe6e1c6b4683e110fd9560d` | `866aff71dd63d8369eb100b9c432b5af1400c22a` |
| `storytold/craft-fonts`（配方） | `26a79230872f9b2acd3dd68500677e294350ab94` | — | — | — |

### 1.3 同名 vendor crate 在不同程序里是否同一份源码

对四款程序经 `cargo vendor --locked --offline --versioned-dirs` 展开的原始（未打 WALI 补丁）crate 目录（排除 `.cargo-checksum.json`）逐文件算 sha256 并汇总（WordCraft 858、GridCraft 764、DeckCraft 884、PdfCraft 934 个目录）：

- 出现在 ≥ 2 个程序的同名 `<crate>-<version>` 目录共 **862** 个：
  - **792 个**在所有包含它的程序里**逐字节相同**（含全部纯 crates.io crate，以及 `vectorcraft`、`winprint.rs` 等同提交 git crate）；
  - **70 个**虽同名同版本号却**源码不同**，全部来自 git 仓库不同提交（无任何纯 crates.io 差异）：
    - `storytold/craft-libs`：62 个（含 `craft-*`、`hayro-interpret-0.7.0`、`krilla-0.8.2`）；
    - `storytold/craft-libs` 与 crates.io 混用：2 个（`hayro-syntax-0.7.2`、`linesweeper-0.5.0`）；
    - `storytold/egui`：5 个（`eframe-0.37.0`、`egui-0.37.0`、`egui-winit-0.37.0`、`epaint-0.37.0`、`epaint_default_fonts-0.37.0`）；
    - `storytold/winit`：1 个（`winit-0.30.13`）。

关键受补丁 crate 原始目录指纹（sha256 前 8 位；相同指纹表示目录内全部源码逐字节一致）：

| Vendor crate | WordCraft | GridCraft | DeckCraft | PdfCraft | 结论 |
| --- | :---: | :---: | :---: | :---: | --- |
| `craft-dialogs-0.1.0` | `6048c144` | `126b23a4` | `ab06c0bd` | `6048c144` | W=P 相同；G、D 各自不同 |
| `craft-ui-shell-0.1.0` | `3567d92a` | `6a0adf01` | `1461c868` | `88e25a5d` | 四份均不同（补丁改动段上下文一致） |
| `craft-print-0.1.0` | `8dab7f3d` | `2519612b` | `4f87290c` | `34252eba` | 四份均不同（W/G/P 补丁处上下文一致） |
| `craft-ui-contract-0.1.0` | `8a5035fb` | `8977da1e` | `81f1146b` | `548b9f48` | 四份均不同（D 的 `overlay.rs` 已修 `end_stack_dialog`） |
| `craft-window-0.1.0` | `676e54e6` | `5fc06b70` | `7b0df01a` | `5d9ae3d6` | 四份均不同（W/G/P 为 `gsettings_button_layout`，D 改为 `gsettings_wm_preference`） |
| `craft-theme-0.1.0` | `8c2ea2d6` | `b943bc17` | `d372cbd5` | `c39d05c0` | 四份均不同（`themes/artcraft.json` 头段相同） |
| `craft-host-0.1.0` | `007f7cd4` | `7d65c73f` | `199d051a` | `007f7cd4` | W=P 相同；G、D 不同 |
| `rfd-0.17.2` | `ffc4275d` | `ffc4275d` | `ffc4275d` | `ffc4275d` | 四份逐字节相同 |
| `zbus-5.19.0` | `fb1556e3` | `fb1556e3` | `fb1556e3` | `fb1556e3` | 四份逐字节相同 |
| `winit-0.30.13` | `7d10f0f2` | `7d10f0f2` | `b72befd8` | `b72befd8` | W=G（`a517b384`）相同；D=P（`0dfcec0e`）相同 |
| `eframe-0.37.0` / `egui-0.37.0` | `8be16e49` / `7d24738b` | `c163b6b4` / `802ea118` | `ed0c4ab8` / `37b8e395` | `8be16e49` / `7d24738b` | W=P（`f5025284`）相同；G、D 不同 |
| `egui-winit-0.37.0` | `49e1be99` | `49e1be99` | `0aae0ca9` | `49e1be99` | W=G=P 相同；D 不同 |
| `rustix-0.38.44` / `rustix-1.1.6` | `2d85cba4` / `1be115b5` | 同左 | 同左 | 同左 | 四份逐字节相同 |
| `dirs-sys-0.5.0` / `ring-0.17.14` | `5bb1fe0d` / `680658cc` | 同左 | 同左 | 同左 | 四份逐字节相同 |
| `cap-primitives-4.0.3` | `1a853ee4` | — | `1a853ee4` | `1a853ee4` | W=D=P 逐字节相同 |
| `libc` | `0.2.191` (`515af715`) | `0.2.190` (`fd7343a5`) | `0.2.190` (`fd7343a5`) | `0.2.189` (`027246ae`) | 版本不同（G=D 相同） |

---

## 2. 合并、改名与文档更新

### 2.1 改名与合并明细（提交 `6a027e71`）

- **纯改名 5 份（`git mv`，补丁内容逐字节未改）**：
  1. `wordcraft-craft-dialogs.patch` → `craft-dialogs-no-zenity-probe.patch`
  2. `wordcraft-craft-ui-shell.patch` → `craft-ui-shell-no-wgpu-x11.patch`
  3. `wordcraft-craft-print.patch` → `craft-print-no-spool.patch`
  4. `wordcraft-craft-ui-contract.patch` → `craft-ui-contract-no-fc-match.patch`
  5. `wordcraft-craft-dialog-focus.patch` → `craft-ui-contract-dialog-focus.patch`
- **合并 1 组（2 份合成 1 份）**：
  - `wordcraft-craft-window.patch` + `deckcraft-craft-window.patch` → `craft-window-no-gsettings.patch`。
  - 原因：W/G/P 的函数头是 `pub(super) fn gsettings_button_layout() -> Option<String> {` 且 `.args` 第 4 项为 `"button-layout"`，DeckCraft 重构为 `pub(super) fn gsettings_wm_preference(key: &str) -> Option<String> {` 且 `.args` 第 4 项为 `key`，但两版紧接插入点之后的调用行完全相同且在全文件唯一（`        let mut child = Command::new("gsettings")`）。合并后的补丁以该唯一行作后置上下文（`@@ -373,1 +373,5 @@`），对四个程序均以 `patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1`（W/G/P 偏移 0，D 偏移 +7）和 `git apply --check` 干净通过，且打完的 `src/lib.rs` 与原两份补丁**逐字节相同**。
- **未合并 / 保持原状的说明**：
  - `CRAFT_VENDOR_PATCHES` 中无需要“留两份”的同名功能补丁；
  - `deckcraft-craft-ui-contract-fonts.patch`（加 `preload_for_ui`、`stack.rs` 调用与 XDG/HOME 路径）与 `pdfcraft-craft-ui-contract-cjk.patch`（仅在 `files.rs` 加一行 `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf`）功能与产出不同且各为单程序使用，保持原状；
  - `winit-0.30-no-kwin-blur.patch` 与 `winit-0.30-no-kwin-blur-0dfcec0e.patch` 属 `patch-craft-platform.sh` 既有按提交挑补丁机制（多处删除行与邻行 `PointerGesturesState` 不同，无法以 `--fuzz=0` 合并），保持原状。
- **配方更新**：同步更新 `tools/toolchain/rust/craft/{wordcraft,gridcraft,deckcraft,pdfcraft}.env`。

### 2.2 文档更新（提交 `2abcb96f`、`5fcac578`）

- `docs/toolchain-rust.md`：更新当前配方/现状处的共用补丁新名；在“ArtCraft 应用”末尾新增 `### 给新程序要做的补丁` 清单（含命名规矩、共用 vendor 补丁说明、旧名 → 现名对照表、`build-craft.sh` 对 `rustix-1.1.6` 精确匹配限制、发版清单与 `PATCHES_COMMIT` 先后顺序，以及 8 类工作区/翻译/取依赖前补丁对照表）；GridCraft、DeckCraft、PdfCraft 小节去掉重复的共用补丁列举，只保留各程序专用补丁并链至新清单。
- `docs/third-party-programs.md`、`docs/status.md`、`docs/gridcraft-explore.md`、`docs/portal-chooser.md`：历史构建与探索记录保留当时的旧补丁名与历史事实（含 `docs/third-party-programs.md` 第 969 行“复用 6 份并新增 `deckcraft-craft-window.patch`”、`docs/gridcraft-explore.md` 第 343 行 `src/service.rs 偏移 +113`），并在各文件首次出现旧名处注“（现名 `…`）”。

### 2.3 `tools/release/THIRD-PARTY.md.in` 与 `PATCHES_COMMIT` 更新先后（本分支未改 `tools/release/`）

#### 先后顺序与 `check.sh` 约束

`tools/release/check.sh` 会拿每个程序构建提交（`h5box/toolchain-<commit>.tar.gz`）里的补丁文件，与源码附件按 `PATCHES_COMMIT` 打包出的 `patches/` 逐个比对，并核对 `THIRD-PARTY.md` 列出的补丁文件名均存在于 `patches/`：

- **只改 `THIRD-PARTY.md.in` 补丁名、不挪 `PATCHES_COMMIT`**：`patches/` 里仍是改名前的文件，`check.sh` 第 401 行会报新名补丁缺文件；
- **只挪 `PATCHES_COMMIT` 到改名后、四个程序的构建提交仍是改名前的旧提交**：各程序构建提交的 `rust/patches/` 里仍是旧名补丁，`check.sh` 第 175、195 行会报旧名补丁缺文件。

因此：**下一版（v0.9.0）仍保留旧补丁名，`PATCHES_COMMIT` 不动。** 必须等四个办公程序全部从改名后的树重编、四个程序的构建提交都换到改名提交之后，再把 `tools/release/THIRD-PARTY.md.in` 的下面 4 行与 `PATCHES_COMMIT` **一并修改**。

#### 待全部重编后一并修改的 4 行（`release-prep-2` 分支）

`release-prep-2` 分支的 `tools/release/THIRD-PARTY.md.in` 中共有 **4 行**引用旧补丁名（第 **199、208、212、217** 行；当前 `win/main` 尚未合入 DeckCraft 与 PdfCraft，仅有第 195、204 两行）：

- **第 199 行**（`win/main` 第 195 行，WordCraft 所钉 `craft-libs` `b436ae99`）：
  - 6 份旧名 `wordcraft-craft-dialogs.patch`、`wordcraft-craft-ui-shell.patch`、`wordcraft-craft-print.patch`、`wordcraft-craft-ui-contract.patch`、`wordcraft-craft-dialog-focus.patch`、`wordcraft-craft-window.patch`
  - 重编后改为：`craft-dialogs-no-zenity-probe.patch`、`craft-ui-shell-no-wgpu-x11.patch`、`craft-print-no-spool.patch`、`craft-ui-contract-no-fc-match.patch`、`craft-ui-contract-dialog-focus.patch`、`craft-window-no-gsettings.patch`（其余 `craft-theme-default-name.patch`、`craft-latex-written-by.patch`、`craft-proof-no-language-data.patch` 不变）
- **第 208 行**（`win/main` 第 204 行，GridCraft 所钉 `craft-libs` `8fa4db64`）：
  - 同上 6 份旧名改为对应的 6 份新名（`craft-theme-default-name.patch` 不变）
- **第 212 行**（`release-prep-2` 新增，DeckCraft 所钉 `craft-libs` `82ae5969`）：
  - 4 份旧名 `wordcraft-craft-dialogs.patch`、`wordcraft-craft-ui-shell.patch`、`wordcraft-craft-ui-contract.patch`、`deckcraft-craft-window.patch`
  - 重编后改为：`craft-dialogs-no-zenity-probe.patch`、`craft-ui-shell-no-wgpu-x11.patch`、`craft-ui-contract-no-fc-match.patch`、`craft-window-no-gsettings.patch`（其余 `craft-theme-default-name.patch`、`deckcraft-craft-ui-contract-fonts.patch`、`deckcraft-craft-host-pool.patch` 等不变）
- **第 217 行**（`release-prep-2` 新增，PdfCraft 所钉 `craft-libs` `9888a585`）：
  - 6 份旧名 `wordcraft-craft-dialogs.patch`、`wordcraft-craft-ui-shell.patch`、`wordcraft-craft-print.patch`、`wordcraft-craft-ui-contract.patch`、`wordcraft-craft-dialog-focus.patch`、`wordcraft-craft-window.patch`
  - 重编后改为对应的 6 份新名（其余 `craft-dialogs-wali-portal.patch`、`craft-theme-default-name.patch` 与 `pdfcraft-craft-*` 专用补丁不变）

---

## 3. 产物逐字节不变验证

### 3.1 四程序 `CRAFT_ACTION=prepare` 同路径逐文件比对

在 `h5box-toolchain-rust:sc3` 容器内固定挂载路径（`/work`、`/craft-src`、`/out`），经 `w11-regress/with-lock.mjs` 排队、限 `--cpuset-cpus 0-15`，对改前（`71ce5cc3`）与改后（`6a027e71`）分别执行 `CRAFT_ACTION=prepare`，对 `$work`（workspace + vendor，0 个符号链接）及附加目录（`i18n`/`fonts`）逐文件按 `LC_ALL=C` 排序生成 `sha256sum` 清单并 `cmp -s` 比对：

| 程序 | 区域 | 改前文件数 | 改后文件数 | 清单总 sha256（改前 = 改后） | `cmp -s` |
| --- | --- | ---: | ---: | --- | :---: |
| **WordCraft** | workspace | 1,294 | 1,294 | `0ea400ca6dcff6e05a6b7e064f9d266ff6c6579c0b8a75533e21fba43d4febf4` | 一致 |
| | vendor | 43,196 | 43,196 | `1e51decd70835300f577579c896df4f824d477fc34af2cf7ea5b605966ca5699` | 一致 |
| | **全部（all）** | **44,490** | **44,490** | **`cdff3dfdcb285970a4c380d50a949fc53d106a610820f866eeeaee1ac23aa796`** | **一致** |
| | aux（i18n+fonts） | 14 | 14 | `5c22209a386b409dda5f02e2a0b9bd42fa9036b2e92f1316399532d6c4ca6a58` | 一致 |
| **GridCraft** | workspace | 922 | 922 | `386cea89826505c9e75e6effb09c3df6eccaecfa930ce6278f12b1c9d6269420` | 一致 |
| | vendor | 38,774 | 38,774 | `634aa45d695f41ece6f095fe815e398be883878f283c4367094b96f1ab01979f` | 一致 |
| | **全部（all）** | **39,696** | **39,696** | **`182c4f088d3edf2a43440d729f911238005d8f84e82770ddd6d94b67c1bcf799`** | **一致** |
| | aux | 0 | 0 | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` | 一致 |
| **DeckCraft** | workspace | 724 | 724 | `adf62c551274d45ae62b9bc55750913d8af682bab809dd6015ee7bd8512012a4` | 一致 |
| | vendor | 45,638 | 45,638 | `9e3ca72bd09594dfd277a38daf0707dadfb960177e5be19af742ecaff30e1606` | 一致 |
| | **全部（all）** | **46,362** | **46,362** | **`5490323b9d0db31c94e457f79c4d8eb5d16e40b00bad11482e995f19487144a2`** | **一致** |
| | aux（i18n） | 11 | 11 | `cb8370304ac6a848dfa0a156bde4a925913c1922263e9fe0f570d1414b39fed0` | 一致 |
| **PdfCraft** | workspace | 1,972 | 1,972 | `cf974d72549fae2eab271c2cd5cef24bad530b2835912c8d30c50d788790c7f9` | 一致 |
| | vendor | 45,859 | 45,859 | `5e8787a398a9eecd969e5979f331d9fc2ad77a354e15172923fab332d08e556b` | 一致 |
| | **全部（all）** | **47,831** | **47,831** | **`ddea3db7af4af9e9559a2c4bb28863fb088b13cb7eff010b9fce8c8502c4fd74`** | **一致** |
| | aux（i18n） | 11 | 11 | `12c5e2b9fc262fcbb739b556d594baff7da90e79763a285dafb9180ce340fe3e` | 一致 |

### 3.2 DeckCraft 改前 / 改后全量构建比对

在 `h5box-toolchain-rust:sc3`（16 核、`HOST_CC=/opt/llvm/bin/clang`、`HOST_CXX=/opt/llvm/bin/clang++`，同一套新鲜编出的 `wayland-root`）经 `with-lock.mjs` 排队分别全量构建，并经 `node tools/prepare-wasm.mjs`（不加 `-O`）预处理：

| 产物 | 字节数 | 改前耗时（cargo / 预处理） | 改后耗时（cargo / 预处理） | sha256（改前 = 改后） | `cmp -s` |
| --- | ---: | --- | --- | --- | :---: |
| `deckcraft.raw.wasm` | 56,456,967 | 403 s / — | 388 s / — | `02026942763d1bd3cbc1c51e7adaa61e8928938350f22fd8ee93b7bbcf7ff6af` | **一致** |
| `deckcraft.wasm` | 40,670,936 | — / 13 s（55,132 循环） | — / 12 s（55,132 循环） | `361231f3be3fee6a4cb0685f52721cd01e8c2abc0972e674673cd8ade4537de1` | **一致** |

注：预处理后的 `deckcraft.wasm` 与当前默认程序包 `w10/apps-sc3g-deck-pdf.tgz` 中的 `deckcraft.wasm` 校验和（`361231f3be3fee6a4cb0685f52721cd01e8c2abc0972e674673cd8ade4537de1`）完全一致。

关键原样输出（摘自 `logs/after-prep.log`）：
```text
OK   wordcraft all: IDENTICAL (44490 files, cdff3dfdcb285970a4c380d50a949fc53d106a610820f866eeeaee1ac23aa796)
OK   gridcraft all: IDENTICAL (39696 files, 182c4f088d3edf2a43440d729f911238005d8f84e82770ddd6d94b67c1bcf799)
OK   deckcraft all: IDENTICAL (46362 files, 5490323b9d0db31c94e457f79c4d8eb5d16e40b00bad11482e995f19487144a2)
OK   pdfcraft all: IDENTICAL (47831 files, ddea3db7af4af9e9559a2c4bb28863fb088b13cb7eff010b9fce8c8502c4fd74)
=== COMPARE BEFORE vs AFTER DECKCRAFT BINARIES ===
OK   deckcraft.raw.wasm: IDENTICAL (56456967 bytes, sha256=02026942763d1bd3cbc1c51e7adaa61e8928938350f22fd8ee93b7bbcf7ff6af)
OK   deckcraft.wasm: IDENTICAL (40670936 bytes, sha256=361231f3be3fee6a4cb0685f52721cd01e8c2abc0972e674673cd8ade4537de1)
```

---

## 4. PhotoCraft 0.23.1 与 CADCraft 0.21.0 摸底（只读、只量）

### 4.1 上游仓库、标签、提交与许可

| 项 | PhotoCraft | CADCraft |
| --- | --- | --- |
| 仓库 | `https://github.com/storytold/photocraft.git` | `https://github.com/storytold/cadcraft.git` |
| 标签 | `v0.23.1`（轻量标签） | `v0.21.0`（轻量标签） |
| 全长提交号 | `45066c48292e92229ada3459a83453439514c83d` | `8c0f7658a3cadea9c9b303bd1cc80b5108328bc6` |
| 提交日期 | `2026-11-11 21:55:05 -0500` | `2026-11-28 21:39:43 +0100` |
| 许可 | `MIT OR Apache-2.0`（含 `LICENSE-MIT`、`LICENSE-APACHE`、`NOTICE`、`ATTRIBUTION.md`） | `MIT OR Apache-2.0`（含 `LICENSE-MIT`、`LICENSE-APACHE`、`NOTICE`、`ATTRIBUTION.md`） |
| `craft-i18n.rev` | `e02939ef009218e81c44e8ec001fbb7603461de4` | 无 |
| 工作区 crate 数 / 外部 vendor crate 数 | 30 / 895（`cargo vendor --versioned-dirs` 直接成功） | 14 / 724（`cargo vendor --versioned-dirs` 直接成功） |

### 4.2 `Cargo.lock` 关键钉定

| 依赖 | PhotoCraft `v0.23.1` | CADCraft `v0.21.0` |
| --- | --- | --- |
| `storytold/craft-libs` | `6e03f65bf45181db77ba6229716e6624db9eb25b`（12 crate：`craft-{docpath,fonts-build,i18n,jpeg,pdf,print,ui,update}` + `hayro*`）<br>`081078bb1b44aeedfa5bef3d4f13d978dc77510a`（`craft-heif`）<br>`b8f7d93b00dfb8f172938f3d2d796ae62dcfe123`（`craft-pcraft-format`） | `8fa4db64a9bb943520259ea95331a303ba788f21`（50 crate，与 GridCraft 同提交） |
| `storytold/egui` | `6d518fc799681571963842f95b55a6b68431b15a`（0.37.0，11 crate） | `b9770908e0f304896f9658d239a7b29cf8af1564`（0.37.0，11 crate，与 GridCraft 同提交） |
| `storytold/winit` | `a517b3846ee8457d84ee4975110bfda6797c44dc`（0.30.13） | `a517b3846ee8457d84ee4975110bfda6797c44dc`（0.30.13） |
| `storytold/vectorcraft` | — | `6b3a6b8788ebcb420d69449199cbdf323888d27e`（0.18.0，2 crate） |
| `storytold/winprint.rs` | `64e7afd4d1483512385012c340ecaaaf0f3beb7f`（`craft-winprint-gdi`）<br>`bc06a7c48b768eb27a828c7986f6d2868b245ee0`（`winprint`） | — |
| `wgpu` / `wgpu-core` / `wgpu-hal` / `naga` | 均 `30.0.1`（crates.io） | 均 `30.0.1`（crates.io） |
| `egui-wgpu` / `egui_glow` / `glow` / `glutin` | `0.37.0` / `0.37.0` / `0.17.0` / `0.32.3` | `0.37.0` / `0.37.0` / `0.17.0` / `0.32.3` |
| `vello_cpu` | `0.0.8`、`0.2.0` | `0.2.0` |
| `rfd` / `zbus` / `arboard` / `wl-clipboard-rs` | `0.17.2` / `5.19.0` / `3.7.0` / `0.9.4` | `0.17.2` / `5.19.0` / `3.7.0` / `0.9.4` |
| `rustix` / `linux-raw-sys` / `libc` | `0.38.44` & **`1.1.5`** / `0.4.15`, `0.9.4`, `0.12.1` / `0.2.191` | `0.38.44` & `1.1.6` / `0.4.15`, `0.9.4`, `0.12.1` / `0.2.191` |
| `dirs-sys` / `cap-primitives` / `ring` | 无 `dirs-sys` / `4.0.3` / `0.17.14` | `0.5.0` / 无 `cap-primitives` / `0.17.14` |

### 4.3 共用 vendor 补丁对 PhotoCraft / CADCraft 的 `patch --dry-run --fuzz=0` 适用表

在按 `build-craft.sh` 的相同前提（`CRAFT_CFG_CRATES` 先做 `patch-craft-platform.sh` 风格 `wasm32` 条件改写；`*-wali-portal.patch` 叠在基础补丁之后）下对 vendor 出来的同名 crate 试跑 `patch --dry-run --batch --forward --fuzz=0 --no-backup-if-mismatch -p1`：

#### A. 第 2 步之后的共用 `CRAFT_VENDOR_PATCHES`（11 份）

| 补丁 | 目标 crate | PhotoCraft `v0.23.1` | CADCraft `v0.21.0` | 说明 |
| --- | --- | --- | --- | --- |
| `craft-dialogs-no-zenity-probe.patch` | `craft-dialogs` | **用不着**（无此 crate） | **用不着**（当前 `Cargo.lock` 无此 crate） | CADCraft 钉 `craft-libs@8fa4db64`（同 GridCraft），若后续仿 GridCraft 接入 `craft-dialogs[ui]` 可直接复用 |
| `craft-dialogs-wali-portal.patch` | `craft-dialogs` | **用不着**（无此 crate） | **用不着**（当前无此 crate） | 同上 |
| `rfd-0.17-no-zenity.patch` | `rfd-0.17.2` | **能直接用**（偏移 0） | **能直接用**（偏移 0） | 两程序均含 `rfd 0.17.2` |
| `rfd-0.17-wali-portal.patch` | `rfd-0.17.2` | **能直接用**（偏移 0） | **能直接用**（偏移 0） | 叠在 `rfd-0.17-no-zenity.patch` 之后 4 个文件全过 |
| `zbus-5.19-no-spawn.patch` | `zbus-5.19.0` | **能直接用**（偏移 0） | **能直接用**（偏移 0） | 两程序均含 `zbus 5.19.0` |
| `craft-theme-default-name.patch` | `craft-theme` | **用不着**（无此 crate） | **能直接用**（偏移 0） | PhotoCraft 为旧 `craft-libs@6e03f65b`，无 `craft-theme` |
| `craft-ui-shell-no-wgpu-x11.patch` | `craft-ui-shell` | **用不着**（无此 crate） | **能直接用**（偏移 0） | PhotoCraft 无 `craft-ui-shell` |
| `craft-print-no-spool.patch` | `craft-print` | **要新做一份**（`src/spool.rs` 不存在） | **用不着**（无此 crate） | PhotoCraft 的 `craft-print@6e03f65b` 尚未拆出 `src/spool.rs`，`lpstat`/`lpoptions`/`lp` 子进程直接写在 `src/lib.rs`（第 380、433、807 行） |
| `craft-ui-contract-no-fc-match.patch` | `craft-ui-contract` | **用不着**（无此 crate） | **能直接用**（偏移 0） | PhotoCraft 无 `craft-ui-contract` |
| `craft-ui-contract-dialog-focus.patch` | `craft-ui-contract` | **用不着**（无此 crate） | **能直接用**（偏移 +76 行） | 与 GridCraft 同提交 `8fa4db64`，`overlay.rs` 偏移 +76 干净通过 |
| `craft-window-no-gsettings.patch` | `craft-window` | **用不着**（无此 crate） | **能直接用**（偏移 0） | 合并后的单份补丁在 CADCraft 上 0 偏移通过 |

#### B. `build-craft.sh` / `patch-craft-platform.sh` / `patch-rustix.sh` 内置补丁与单程序参考补丁

| 补丁 | 目标 crate | PhotoCraft `v0.23.1` | CADCraft `v0.21.0` | 说明 |
| --- | --- | --- | --- | --- |
| `winit-0.30-no-kwin-blur.patch` | `winit-0.30.13` | **能直接用**（全 hunk 通过，自动命中 `a517b384`） | **能直接用**（全 hunk 通过，自动命中 `a517b384`） | `patch-craft-platform.sh` 已识别 `a517b384`，`egui-winit` 去 `arboard` 与 `winit` 去 `rustix/system` 亦匹配 |
| `winit-0.30-no-kwin-blur-0dfcec0e.patch` | `winit-0.30.13` | **用不着**（`a517b384` 用上一行） | **用不着**（`a517b384` 用上一行） | — |
| `rustix-0.38-wali.patch` | `rustix-0.38.44` | **能直接用**（偏移 0） | **能直接用**（偏移 0） | `patch-rustix.sh --vendor` 自动处理 |
| `rustix-1.1-wali-epoll.patch` | `rustix-1.1.*` | **能直接用**（`rustix-1.1.5`，偏移 -1） | **能直接用**（`rustix-1.1.6`，偏移 +1） | `patch-rustix.sh --vendor` 匹配 `rustix-1.1.*` |
| `rustix-1.1-wali-syscall.patch` | `rustix-1.1.*` | **能直接用**（`rustix-1.1.5`，偏移 -2） | **能直接用**（`rustix-1.1.6`，偏移 0） | 注：`build-craft.sh:170` 现硬编码 `rustix-1.1.6`，PhotoCraft 需改为通配 `rustix-1.1.*` 时再启用 |
| `libc-0.2-wali-cmsg.patch` | `libc-0.2.191` | **能直接用**（偏移 0） | **能直接用**（偏移 0） | `build-craft.sh` 已按 `libc-0.2.*` 匹配 |
| `dirs-sys-0.5-no-option-ext.patch` | `dirs-sys-0.5.0` | **用不着**（无此 crate） | **能直接用**（偏移 +2） | — |
| `cap-primitives-wali-openat2.patch` | `cap-primitives-4.0.3` | **能直接用**（偏移 0） | **用不着**（无此 crate） | — |
| `ring-wali.patch` | `ring-0.17.14` | **能直接用**（偏移 0） | **能直接用**（偏移 0） | — |
| `craft-proof-no-language-data.patch` / `harfbuzz-subset-vendor.patch` / `craft-latex-written-by.patch` | 对应 crate | **用不着** | **用不着** | 两程序均不依赖 |
| 参考：`deckcraft-craft-ui-contract-fonts.patch` / `pdfcraft-craft-ui-contract-cjk.patch` | `craft-ui-contract` | **用不着** | 均 `--dry-run` 通过（前者 `stack.rs` 偏移 -7） | 仅作后续参考 |
| 参考：`pdfcraft-craft-font-catalog.patch` | `craft-font-catalog` | **用不着** | `--dry-run` 通过（偏移 0） | 仅作后续参考 |
| 参考：`deckcraft-craft-host-pool.patch` | `craft-host` | **用不着** | `--dry-run` 失败（`8fa4db64` 与 `82ae5969` 上下文不同） | 仅作后续参考 |
| 参考：`pdfcraft-rustix-1.1-statx.patch` | `rustix-1.1.*` | `--dry-run` 通过（`rustix-1.1.5`，偏移 0） | `--dry-run` 通过（`rustix-1.1.6`，偏移 0） | 仅作后续参考 |

### 4.4 比四个办公程序多出来的依赖（只记录，不分析）

#### A. 相对四办公程序 `Cargo.lock` 并集净多出的外部 crate

**PhotoCraft `v0.23.1`（共 105 个净多出的外部 crate 名）**：

- **多线程 / 异步 / 执行器 / SIMD 运行时**：
  - `futures 0.3.34`、`futures-executor 0.3.34`（← `rmcp`）
  - `tokio-macros 2.7.2`（← `tokio`）、`tokio-stream 0.1.19`（← `rmcp`）
  - `jxl-threadpool 1.0.0`（← `jxl-oxide` 一族，并依赖 `rayon`/`rayon-core`）
  - `pulp 0.22.3`、`pulp-wasm-simd-flag 0.1.1`、`raw-cpuid 11.6.0`、`reborrow 0.5.5`（← `exr`）
  - `spin 0.9.9`（← `wasmi`）
- **子进程 / 文件系统 / 系统信息 / 硬件输入 / 插件 Wasm 引擎**：
  - `cap-std 4.0.3`（← `photocraft-automation`，并引入 `cap-primitives`）
  - `sysinfo 0.40.1`、`ntapi 0.4.3`、`objc2-io-kit 0.3.2`（← `photocraft-raster`）
  - `exacl 0.13.0`（← `photocraft-format`，ACL 权限库）
  - `wintab 0.1.1`、`wintab-sys 0.1.0`、`winapi 0.3.9`、`winapi-{i686,x86_64}-pc-windows-gnu 0.4.0`（← `photocraft-tablet`）
  - `wasmi 2.0.0`、`wasmi_collections 2.0.0`、`wasmi_core 2.0.0`、`wasmi_ir 2.0.0`、`wasmparser 0.228.0/0.262.0`、`wasm-encoder 0.262.0`、`wat 1.262.0`、`wast 262.0.0`、`leb128fmt 0.1.0`、`string-interner 0.19.0`（← `photocraft-plugins`、`photocraft-engine`）
- **网络 / MCP / 协议**：
  - `rmcp 3.6.0`、`rmcp-macros 3.7.0`、`darling 0.24.1`、`darling_core 0.24.1`、`darling_macro 0.24.1`、`ident_case 1.0.1`、`schemars 1.2.3`、`schemars_derive 1.2.3`、`serde_derive_internals 0.30.0`、`dyn-clone 1.0.20`、`ref-cast 1.0.27`、`ref-cast-impl 1.0.27`（← `photocraft-automation`）
- **图像编解码 / 排版 / 数学 / CLI / 基准测试（其余 67 个）**：
  - JPEG XL：`jxl-{bitstream,coding,color,frame,grid,image,jbr,modular,oxide,oxide-common,render,vardct}`（← `photocraft-codecs`、`photocraft-raw`）
  - AVIF / HEIF / 私有格式 / PDF：`ravif 0.13.0`、`avif-serialize 0.8.9`、`imgref 1.12.3`、`loop9 0.1.5`、`craft-heif 0.1.0`、`heic-rs 0.1.4`、`craft-pcraft-format 0.1.0`、`fax_derive 0.2.0`、`lopdf 0.38.0`、`nom_locate 5.0.0`、`bytecount 0.6.9`
  - 文本与字体：`parley 0.11.1`、`parley_data 0.11.1`、`fontdb 0.23.0`、`fontconfig-parser 0.5.8`、`unicode-vo 0.1.0`、`icu_casemap 2.3.0`、`icu_casemap_data 2.3.0`
  - 数值 / 哈希 / 压缩：`rustfft 6.4.1`、`num-complex 0.4.6`、`primal-check 0.3.4`、`strength_reduce 0.2.4`、`transpose 0.2.3`、`blake3 1.8.7`、`lz4_flex 0.11.6`、`twox-hash 2.1.4`
  - CLI：`clap 4.6.7`、`clap_builder 4.6.7`、`clap_complete 4.6.11`、`clap_derive 4.6.7`、`clap_lex 1.1.1`、`clap_mangen 0.3.3`、`anstream 1.0.0`、`anstyle-parse 1.0.0`、`anstyle-query 1.1.5`、`anstyle-wincon 3.0.11`、`colorchoice 1.0.5`、`is_terminal_polyfill 1.70.2`、`once_cell_polyfill 1.70.2`、`roff 1.1.1`、`strsim 0.11.1`、`utf8parse 0.2.2`
  - 基准测试（dev）：`criterion 0.8.2`、`criterion-plot 0.8.2`、`alloca 0.4.0`、`anes 0.1.6`、`ciborium 0.2.2`、`ciborium-io 0.2.2`、`ciborium-ll 0.2.2`、`page_size 0.6.0`、`tinytemplate 1.2.1`

**CADCraft `v0.21.0`（共 32 个净多出的外部 crate 名）**：

- **硬件 / 设备访问**：
  - `hidapi 2.6.7`（← `cadcraft`）、`basic-udev 0.1.3`（← `hidapi`）
- **网络 / MCP**：
  - `craft-mcp 0.1.0`（`craft-libs@8fa4db64`，← `cadcraft-mcp`）
- **CAD 格式 / 几何镶嵌 / 空间索引 / CLI（其余 29 个）**：
  - CAD 格式与字体：`acadrust 0.6.6`、`craft-dwg 0.1.0`、`craft-dxf 0.1.0`、`craft-shx 0.1.0`、`oem_cp 2.1.2`、`byteorder 1.5.0`
  - 几何与空间索引：`lyon_geom 1.0.20`、`lyon_path 1.0.19`、`lyon_tessellation 1.0.23`、`float_next_after 1.0.0`、`rstar 0.13.0`、`heapless 0.8.0`、`hash32 0.3.1`
  - CLI：`clap 4.6.7`、`clap_builder 4.6.7`、`clap_complete 4.6.11`、`clap_derive 4.6.7`、`clap_lex 1.1.1`、`clap_mangen 0.3.3`、`anstream 1.0.0`、`anstyle-parse 1.0.0`、`anstyle-query 1.1.5`、`anstyle-wincon 3.0.11`、`colorchoice 1.0.5`、`is_terminal_polyfill 1.70.2`、`once_cell_polyfill 1.70.2`、`roff 1.1.1`、`strsim 0.11.1`、`utf8parse 0.2.2`

#### B. 相对四办公程序 WALI 产物（已剥离项）在 PhotoCraft / CADCraft 工作区直接引入的 GPU / 多线程 / 子进程 / 网络依赖

（以下 crate 在四办公程序的上游 `Cargo.lock` 中也存在，但四办公程序编 WALI 时均已剥离；列出供下一步 GPU 摸底对照）：

| 类别 | PhotoCraft `v0.23.1`（及引入方） | CADCraft `v0.21.0`（及引入方） |
| --- | --- | --- |
| **GPU** | `wgpu 30.0.1`（← `photocraft-gpu`、`photocraft-automation`、`eframe`、`egui-wgpu`）；`wgpu-core`/`wgpu-hal`/`naga 30.0.1`、`ash 0.38.0+1.3.281`、`gpu-allocator 0.28.0`、`khronos-egl 6.0.0` | `egui-wgpu 0.37.0` 与 `naga 30.0.1`（← `cadcraft-ui-egui` 直接依赖）；`wgpu 30.0.1`（← `eframe`、`egui-wgpu`）；`wgpu-core`/`wgpu-hal 30.0.1`、`ash 0.38.0+1.3.281`、`gpu-allocator 0.28.0`、`khronos-egl 6.0.0` |
| **多线程 / 异步** | `rayon 1.12.0` / `rayon-core 1.13.0`（← 13 个工作区 crate：`photocraft-{algo,cms,codecs,compose,engine,gpu,paint,plugins,raster,raw,text,ui-egui,vector}`）；`tokio 1.54.1`（`rt-multi-thread`，← `photocraft-cli`、`photocraft-automation`） | `rayon 1.12.0` / `rayon-core 1.13.0`（← `cadcraft-render`、`acadrust`、`craft-dds`、`craft-image-codecs`）；`tokio 1.54.1`（仅 ← `wasm-bindgen-futures`） |
| **子进程 / 桌面服务** | `open 5.4.5`（← `photocraft`）；`craft-update`（← `photocraft`、`photocraft-ui-egui`）；`craft-print`（← `photocraft-engine`、`photocraft-ui-egui`）；`rfd 0.17.2`、`zbus 5.19.0`（← `photocraft`）；`async-process 2.5.0`（← `zbus`） | `craft-update`（← `cadcraft`、`cadcraft-ui-egui`）；`rfd 0.17.2`、`zbus 5.19.0`（← `cadcraft`）；`webbrowser 1.2.5`（← `egui-winit`）；`async-process 2.5.0`（← `zbus`、`craft-platform`） |
| **网络 / TLS** | `ureq 3.5.0`（← `craft-update`）；`reqwest 0.13.5` / `hyper 1.12.0` / `hyper-rustls` / `tokio-rustls` / `tower-http` / `socket2`（← `sigstore-*`、`winprint`）；`rustls 0.23.46`、`aws-lc-rs 1.18.2`、`ring 0.17.14` | `ureq 3.5.0`（← `craft-update`）；`rustls 0.23.46`、`ring 0.17.14`、`rustls-platform-verifier 0.7.1` |

---

## 5. 没做成的 / 拿不准的 / 偏差说明

- **没做成的**：无。
- **拿不准的**：无待拍板阻塞项；提请主会话合入审查时留意一处实现细节：
  1. `craft-window-no-gsettings.patch` 仅以唯一的后置上下文行 `let mut child = Command::new("gsettings")` 锚定，已验证在四款办公程序与 CADCraft 上 `patch --fuzz=0` 与 `git apply --check` 均无警告通过且产物逐字节相同（复审已确认通过）。
  （原说明中 `docs/status.md` 第 507 行已按复审意见恢复旧名并注现名，见第 7 节。）
- **环境说明**：首次运行 `build-wayland.sh` 时，`gitlab.freedesktop.org` 拉取 `wayland-protocols-1.45.tar.xz` 停滞在 12 KB；取消后从只读旧目录复制经脚本 sha256 校验的上游源码包至本任务 `wayland-src/`，仍在本任务目录内基于当前树全量重编 `wayland-root` 与 `libEGL`/`libGLESv2`，并确保改前/改后 DeckCraft 使用完全同一份前缀。

---

## 6. 工作站留存文件与校验和

任务目录 `~/h5box-toolchain/w83-craft-patches/` 已删除所有构建目录（`craft-src/`、`wayland-src/`、`repo/node_modules/`）、四个 `.wasm` 体积产物、上游源码副本与临时脚本（磁盘剩余恢复至 33 GB），仅保留：

- `repo/`（62 MB）：`task/craft-shared-patches` 干净工作树；
- `logs/`（2.2 MB）：改前/改后四程序 `prepare` 日志、两次 DeckCraft 构建日志与 PhotoCraft/CADCraft 摸底日志；
- `checksums/`（91 MB）：改前/改后四程序 `summary.txt`、`manifest-{workspace,vendor,all,aux}.sha256`、`{raw,patched}-vendor-crates.sha256`、`deckcraft-binaries.sha256` 及 `survey/{photocraft,cadcraft}/{meta.txt,patch-dryrun.txt,vendor-crates.txt}`；
- `SHA256SUMS`（8.0 KB）：覆盖 `logs/` 与 `checksums/` 全部 73 个留存文件的 sha256 清单。

---

## 7. 复审修正

按复审意见在 `task/craft-shared-patches`（`ea8c5a88` 之上追加提交，未变基、未强推，仅改文档与报告，未改配方、补丁与脚本，未重编）逐条修正如下：

1. **必改 1 — 历史构建/探索记录保留旧名并加对照表**（提交 `5fcac578`）：
   - `docs/third-party-programs.md`：第 561、575、969、1006 行恢复当时构建所用的旧补丁名，各旧名在文件内首次出现处注“（现名 `…`）”；第 969 行恢复当时的事实“复用 6 份并新增 `deckcraft-craft-window.patch`（现已合并入 `craft-window-no-gsettings.patch`）”，不再写“复用 7 份”。
   - `docs/status.md`：第 507 行（11-27 记录）恢复 `wordcraft-craft-dialog-focus.patch`（现名 `craft-ui-contract-dialog-focus.patch`）。
   - `docs/gridcraft-explore.md`（2026-11-27 探索报告）：全篇恢复当时的 `wordcraft-craft-*` 旧名，首次出现处（第 9、134–138 行）注现名，第 174、343 行原样保留 `src/service.rs 偏移 +113`。
   - `docs/portal-chooser.md`（2026-11-29 调研与 11-30 `apps-sc1j-chooser.tgz` 记录）：全篇（第 27、68、236 行）恢复 `wordcraft-craft-dialogs.patch`，首次出现处（第 27 行）注现名。
   - `docs/toolchain-rust.md`：`### 给新程序要做的补丁` 新增 7 项旧名 → 6 项现名对照表；当前配方与现状处（第 486、632 行及新清单）继续使用新名。
   - 全仓扫描 `docs/` 下全部旧名/新名引用，确认除上述历史记录外无其他写有提交号或日期的构建记录被误改。
2. **必改 2 — 改写报告 2.3 并补 `toolchain-rust.md` 先后说明**（提交 `5fcac578` + 本报告修订）：
   - 重写本报告 §2.3：写明 `release-prep-2` 分支 `tools/release/THIRD-PARTY.md.in` 有 4 行旧名（第 199、208、212、217 行，而 `win/main` 只有 195、204 两行），写明 `check.sh`（第 175、195、401 行）对程序构建提交与 `PATCHES_COMMIT` 的双向校验约束，明确下一版保持旧名与 `PATCHES_COMMIT` 不动、待四个程序都从改名后的树重编后再把 4 行与 `PATCHES_COMMIT` 一并修改；`tools/release/` 照旧未改。
   - `docs/toolchain-rust.md` `### 给新程序要做的补丁` 补一句说明上述先后顺序，不写行号。
3. **建议 3 — 修正 `craft-ui-contract-dialog-focus.patch` 上游修复说明**（提交 `5fcac578` + 本报告 §1.1）：
   - 删去易误导的“`craft-libs@82ae5969` 起上游已修”，改为说明 `craft-libs` 不同分支提交不构成线性先后（PdfCraft 的 `9888a585` 虽晚于 `82ae5969`，但不是其后代，仍未修），是否需要以 `src/runtime/overlay.rs` 的 `end_stack_dialog` 或 `patch --dry-run --fuzz=0` 为准。
4. **建议 4 — 写明 `build-craft.sh` 对 `rustix-1.1.6` 的精确匹配限制**（提交 `5fcac578`）：
   - 在 `docs/toolchain-rust.md` `### 给新程序要做的补丁` 明确写出 `build-craft.sh` 对 `rustix-1.1-wali-syscall.patch` 当前按精确目录名只认 `rustix-1.1.6`（`cap-primitives-4.0.3`、`dirs-sys-0.5.0`、`ring-0.17.14` 同理），别的 `rustix 1.1.x`（如 PhotoCraft 的 `rustix-1.1.5`）会被静默跳过，留待正式移植时一并修改脚本；本轮未改脚本。
5. **建议 5 — 消除 `docs/toolchain-rust.md` 各程序小节共用补丁重复列举**（提交 `5fcac578`）：
   - 精简 GridCraft（原第 569 行）、DeckCraft（原第 700 行）、PdfCraft（原第 763 行）小节的 vendor 补丁说明，共用补丁统一链至 `[给新程序要做的补丁](#给新程序要做的补丁)`，各小节只写本程序专用补丁及复用范围/门户差异。
6. **建议 6 — 补写补丁命名规矩**（提交 `5fcac578`）：
   - 在 `docs/toolchain-rust.md` `### 给新程序要做的补丁` 写明三条规矩：共用补丁不带程序前缀（`craft-<crate>-<做什么>.patch`）、单程序补丁带程序前缀、同一件事因 `craft-libs` 版本不同留两份时附对应提交号前 8 位。
7. **验证**：
   - `git diff ea8c5a88 -- tools/` 为空；
   - `git diff --name-only win/main..HEAD` 仅含 `tools/toolchain/rust/{craft,patches}/`（来自首轮提交 `6a027e71`）与 `docs/`；
   - 本轮修改的全部 6 个 Markdown 文件均为 LF 换行（0 处 CRLF），未改动 `AGENTS.md`、`src/`、`tests/`、`tools/release/`、`.github/`、`w10/`。
