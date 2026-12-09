# WordCraft 的 Wasm 体积

> **现状与口径**（2026-11-27 体积拆解记录，原型脚本见 [prototypes/wordcraft-size/](../prototypes/wordcraft-size/)）：
> - 本轮排出的两项最大减重已落地：① `z/fat/1` 已写入 [`tools/toolchain/rust/craft/wordcraft.env`](../tools/toolchain/rust/craft/wordcraft.env)；② 自 `sc1` 起消除 `wali.SYS_fork`（跳过 Asyncify），随后将 `wordcraft-cli` 与 `ctl` 合入单文件。**当前交付的 `wordcraft.wasm`**（v0.9.0 / `apps-sc3o-photo.tgz`）为 **60,037,826 B**（`code` 45,201,952 B、`data` 14,618,651 B、`gzip -9` 23,699,317 B / `gzip -6` 23,785,098 B，0 `SYS_fork`，见 [craft-onebin.md](craft-onebin.md) 与 [third-party-programs.md](third-party-programs.md)；去 `SYS_fork` 后独立桌面 94.88 → 58.73 MB / `gzip -9` 32.31 → 23.26 MB 及首帧收益见 [toolchain-rust.md](toolchain-rust.md#artcraft-应用)），未压缩已略小于官方 Web v0.18.1（60.99 MB），`gzip -9` 仍大 1.27 MB（vs 22.43 MB）。
> - 除标明“当前”者外，下文拆解与对照均测自 2026-11-27 `g14` 基线（钉定 WordCraft `77a530b1` / 0.18.1，Rust `5df8c02af` / LLVM 23.1.5，Binaryen 132.0.0；1 MB = 1,000,000 B，`gzip -n -9`），保留读代码推不出来的数据段/crate 构成、Web 对比坑、预处理取舍与未落地的可选裁剪边界。

## 与官方 Web 版的对比口径与坑

- **上游文档的 13 MB（gzip 5 MB）与实发不符**：[部署手册][hosting] 所写数字在公开附件中不存在；最早带 Web 附件的 [v0.1.0][v01] 已是 **31,193,952 B**（`gzip -9` 13,507,242 B），[v0.18.1][v018] 为 **60,994,261 B**，[v0.19.1][v019] 为 **71,109,056 B**。
- **版本号同为 0.18.1 但架构与编译配置不同（勿直接混比）**：官方 Web v0.18.1（`079f478b`）与 v0.19.1（`5d658dc0`）均在迁移新 Craft UI 之前，盒内钉定的 `77a530b1` 已切到带 `craft` facade 与 `craft-ui-contract` 的新线（[源码差异][web-source]）。按上游默认 release（`3/thin/16`，[Cargo.toml][profile]）加 Trunk/wasm-bindgen 0.2.129 + Binaryen 123 `wasm-opt -Oz` 重编 `77a530b1` 的 Web 产物高达 **121.39 MB**；只有 Web 同用 `z/fat/1` + `-Oz` 才降到 **57.03 MB**。官方 Web 与 `g14` 桌面走两条工具链，差额不可单归给某一个平台库。

| 产物 | 合计（B） | `code` 段 | `data` 段 | 压缩体积 | 备注 |
| --- | ---: | ---: | ---: | ---: | --- |
| **当前合一交付 `wordcraft.wasm`** | **60,037,826** | 45,201,952 | 14,618,651 | 23,699,317（`gz9`）/ 23,785,098（`gz6`） | `sc1`+、0 `SYS_fork`、含 CLI/`ctl`/dbus |
| 11-27 桌面链接（`g14`，`z/fat/1`） | 78,243,454 | 45,543,892 | 14,499,166 | 25,649,338（`gz9`） | 含 17,987,642 B `name` 段；Binaryen 去名重写 57.20 MB（另压 3.06 MB `code`、`gz9` −2.53 MB） |
| 11-27 桌面交付（`g14`，含 Asyncify） | 94,875,001 | 80,163,839 | 14,499,166 | 32,312,859（`gz9`） | 当时独立 CLI 交付 42,074,100 B（`gz9` 13.84 MB） |
| 官方 Web v0.18.1（`079f478b`） | 60,994,261 | 40,405,721 | 20,473,429 | 22,430,135（`gz9`） | [发布 CI][ci018]：Rust 1.99.1 + `-Oz` |
| 官方 Web v0.19.1 | 71,109,056 | 50,003,202 | 20,978,732 | 24,754,714（`gz9`） | [发布 CI][ci019]：Rust 1.100.0 + `-Oz` |
| Web 同提交 `77a530b1`（`3/thin/16` + `-Oz`） | 121,389,087 | 97,056,769 | 23,967,300 | 38,491,533（`gz9`） | 链接原重 208.97 MB（含 37.36 MB `name`） |
| Web 同提交 `77a530b1`（`z/fat/1` + `-Oz`） | 57,030,995 | 35,724,932 | 21,074,416 | 22,260,071（`gz9`） | 链接原重 83.46 MB（含 17.49 MB `name`） |

## 桌面数据段（14.50 MB 拆解）

`g14` 桌面 `data` 段 **14,499,166 B**（4 个 passive 段，段记录占 16 B；当前合一+门户版 **14,618,651 B**，多 ~119 KB）；12,165,633 B（83.91%）与源码/构建资源逐字节匹配，另核实 Rust 调用位置记录 205,232 B（合计 12,370,865 B 有实证来源），加 16 B 段记录后余下 2,128,285 B（逐字节未匹配区间含 1,058,370 B 零字节——其中 ≥16 B 连续零段 287,983 B——与 384,783 B 连续可打印 UTF-8，与已核实位置记录有重叠）：

| 类别 | 字节 | 说明与坑 |
| --- | ---: | --- |
| **内嵌字体（合计 47.35%）** | **6,866,082** | WordCraft 自带 13 完整字面（Source Sans/Serif、Inter、JetBrains Mono）4,305,160；egui 5 字体 1,417,504；简中界面子集 638,944（为何保留见 [toolchain-rust.md](toolchain-rust.md#artcraft-应用)）；Craft UI 构建脚本 5 份 Deflate 字体 504,474——**重复坑：其中 Hack/Ubuntu/egui-icons 解压后与 egui 完整字体逐字节相同，第二份白占 321,862 B**（另 2 份 Inter 为不同子集）。办公字体层在 Wasm 外 |
| ICU 数据 + ICC 色彩配置 | 2,560,808 | ICU Postcard/查找表 1,295,764；ICC 配置 1,265,044 |
| Rust 常量、文本与调用位置 | 1,547,044 | 数字数组/字节字面量 538,172；普通字符串/命令目录/XML 402,501；正则与 Unicode 表 271,872；核实调用位置 205,232；源码路径 129,267 |
| SVG 资源 | 444,469 | 含 `craft-ui-contract` 构建脚本生成的 721 枚 SVG（314,090 B） |
| C 静态库常量 | 380,752 | 主要为 fontconfig、xkbcommon、FreeType（现版另链 `libdbus-1.a`） |
| 拼写词表 + 中文 TSV + TLS 根 + 其余 | 571,726 | 内置词表 346,550（`craft-proof-no-language-data.patch` 已跳过可选词典/断字）；中文 TSV 123,886；TLS 根证书 53,104；其余匹配与 16 B 段记录 48,186 |
| 未归因残余 | 2,128,285 | 含填充/对齐、初始化零字节（扫描无法与填充区分）、重定位与 447 条仅核对路径形状的标准库位置记录等 |

官方 Web v0.18.1 与桌面共享同一批 18 个完整字体（原始 5,722,664 B；Web 主动段可略去零字节后占 5,450,415 B，而桌面共享内存用被动段故保留上百万零字节）且未内嵌简中子集，但 Web 总 `data` 段仍比桌面大 ~6 MB（20.47 vs 14.50 MB）。

## 代码段大头与 `craft_ui_contract`（11.07 MB）

`g14` 桌面 `z/fat/1` 链接的 45.54 MB `code` 中，按 Rust v0 定义路径归属函数体字节，**`craft_ui_contract` 独占 11,068,064 B（21,705 个函数体）**，远超其他 crate：

- **92.1% 来自泛型单态化**：带泛型实参的符号占 **10,194,717 B**（19,471 个），集中在 `contract::run::typed`（3,173,796 B；仅 `TypedPass<C>::settle_values` 218 份 / 378,847 B、`editor` 218 份 / 348,450 B）、`contract::items`（3,155,513 B；`ItemsHooks::updated` 32 份 / 1,142,608 B 含两个 crate 各自实例化的 `List<PathBuf>` 各 ~38 KB，`content` 含闭包 805,864 B）与 `contract::body::hooks`（945,488 B），在 List/Table/TileGrid/TabStrip 等控件上重复展开。减重需把泛型入口改委派给共享非泛型核心，不能直接按 11.07 MB 计为可省空间。
- **与可选特性和图标宏无关**：release 仅启用空的 `craft-ui-contract/default`（`color_fonts`/`system_fonts`/`testing`/`snapshot`/`suite` 均关）；`primitives::svg_set`（`IconSet`）代码仅 **1,973 B**（721 枚 SVG 落在 `.data`）。
- **审计必避两坑**：① **`cargo metadata` 会混入测试启用的特性**，查 release 实际特性须看目标 unit graph 或编译日志；② 按符号首个 crate 名归属会把 trait 默认方法、`FnOnce` 适配与跨 crate 泛型实例化错算，须解析 Rust v0 定义路径（`prototypes/wordcraft-size/contract-symbols.mjs`），且**跨 crate 内联与宏展开均会改变归属**（内联计在调用方名下，无法从 Wasm 名称拆出可靠宏开销）；官方 Web 已剥名，下表 Web 列取同提交具名 `-Oz` 诊断副本（前置 `wasm-bindgen` 须传 `--keep-debug --no-demangle` 并配 `wasm-opt -Oz -g`，缺前两项会破坏 v0 符号解析；该副本仅 `code`/`data` 字节数、函数总数与 `data` SHA-256 同普通 `-Oz` 一致，**`code` 段 SHA-256 不同**，仅作归属估计）。
- **`z/fat/1` 收益与未跑 `-Oz` 链接对照（勿误归给 WALI）**：从 `3/thin/16` 切到 `z/fat/1` 使 `craft_ui_contract` 降 **79.4%**（53,708,181 → 11,068,064 B；同提交 Web `-Oz` 从 33.10 MB 降到 8.31 MB）。同 `z/fat/1` 配方**未跑 `-Oz`** 链接时，Web 的 `craft_ui_contract` 为 **11,110,710 B**（21,253 个函数体），反比桌面（11,068,064 B）多 **42,646 B**（来自 Web/WALI 目标条件分支与依赖组合）；下表两列 2.76 MB 差额几乎全来自 `wasm-opt -Oz`，两个具名结果均只作归属诊断。

| 桌面链接前 20 crate（分组列出） | 桌面 `z/fat/1`（B） | 同提交 Web `z/fat/1` `-Oz`（B，— 为未进其前 20） |
| --- | ---: | ---: |
| `craft_ui_contract` / `wordcraft_ui_egui` | 11,068,064 / 2,304,691 | 8,312,838 / 1,857,870 |
| `core` / `alloc` | 4,994,904 / 1,182,027 | 4,038,048 / 770,525 |
| `wordcraft_engine` / `wordcraft_doc` | 1,688,338 / 1,518,375 | 1,541,075 / 1,065,960 |
| `fearless_simd` / `hashbrown` / `vello_cpu` | 1,053,066 / 578,759 / 566,685 | — / — / 1,373,346 |
| `serde_core` / `serde_json` / `serde` | 1,013,677 / 701,659 / 615,753 | 645,337 / 427,003 / 714,180 |
| `skrifa` / `read_fonts` / `harfrust` | 781,220 / 718,407 / 556,088 | 682,227 / 496,329 / — |
| `craft_ui_panels` / `craft_ui_patterns` / `craft_ui_widgets` | 750,558 / 681,281 / 565,640 | 656,848 / 666,747 / 419,698 |
| `craft_docx` / `craft_wordmodel` | 694,739 / 595,471 | 622,295 / 474,255 |

## 减重取舍、预处理坑与首帧实测

各项来自独立实验、不可直接相加；未落地项均测自 11-27 `g14` 含 Asyncify 基线，尚未在 `sc1`+ 合一版重测：

| 手段 | 状态 | 实测 Wasm 差值 | 实测 `gzip -9` 差值 | 代价、坑或结论 |
| --- | --- | ---: | ---: | --- |
| `z/fat/1` 替代 `3/thin/16` | **已落地** | −110.84 MB（链接） | −17.30 MB（链接） | 189.08 → 78.24 MB（code −88.69 / name −19.84 / data −2.10 MB）；三项联合对照（未拆各自贡献），增链接耗时与内存；**未将 `3/thin/16` 跑成可运行对照，未验证 `z` 相对 `3` 的首帧与渲染速度代价**（DeckCraft 已对 `vello_cpu`/`fearless_simd` 局部覆写回 `opt-level=3`，见 [toolchain-rust.md](toolchain-rust.md#deckcraft)） |
| 消除 `SYS_fork`（跳过 Asyncify） | **已落地** | −35.92 MB（探针） | −9.01 MB（探针） | 11-27 分账：Binaryen 去名重写 57.20（另压 3.06 MB `code` / `gz9` −2.53 MB）→ +Asyncify 93.11 → +信号检查 94.88 MB（信号检查仅 +1.76 MB / `gz9` +183 KB）；`sc1` 实测 94.88 → 58.73 MB、首帧 Chromium 快 ~1.0 s / Firefox 快 ~0.7 s（[toolchain-rust.md](toolchain-rust.md#artcraft-应用)） |
| Binaryen `-O` + `shrink=2` | **弃用** | −9.11 MB | −1.45 MB | `-O` 0/1 仅省 3.69 / 3.88 MB（三组 `data` 均少 725 KB）；`-O` 三档均使 **Chromium 首帧变慢（2,665–2,857 → 3,084–3,514 ms，其中 `-O2` 3,084–3,304 ms）**；并行预处理 ~14 → 28 min（单跑默认 12 min） |
| 关闭语言包后端 | 未采用 | −1.63 MB（旧 CLI −3.98 MB） | −537 KB（旧 CLI −1.29 MB） | LTO 后去除 `craft_font_store`/`rustls`/`ureq` 具名体，但**原生桌面其他路径仍编译 `craft-font-store`**（不会从 Cargo 依赖图与 `crates.txt` 彻底移除）；首帧无退化，失去下载/安装/读取语言包能力 |
| 关闭 `egui/monochrome_emoji_fonts` | 未采用 | −778 KB | −454 KB | `data` 少 742,720 B（原字体 742,936 B），首帧无退化；emoji 字形回退或缺失 |
| 裁剪 `.data` / 重构 `craft_ui_contract` | 未采用 | 上限 12.37 / 11.07 MB | 需重测 | 含 322 KB 重复 Deflate 字体与 92.1% 泛型展开；须逐项验证渲染或改上游设计 |
| 显式设 `panic = "abort"` | 无效 | 0 B | 0 B | WALI 与 Web 目标默认即 `panic="abort"`（且 `execve` 展开禁用 unwind，见 [toolchain-rust.md](toolchain-rust.md#镜像构建与运行时边界)） |

- **`tools/prepare-wasm.mjs` 三处不直观行为**：
  - **仅读入重写即压掉 3.06 MB `code`**：即使跳过 Asyncify，Binaryen 读入重编码除剥去 17,987,642 B `name` 段外，还会额外减少 **3,056,652 B `code`**（`gzip -9` −2,530,459 B，78.24 → 57.20 MB）；这也是 `sc1` 0 `SYS_fork` 独立桌面（58.73 MB，含信号检查）反小于链接扣名后 60.26 MB 的原因，单独 `wasm-strip` 剥名达不到该体积。
  - 默认不带 `-O` 时，改 `setShrinkLevel(0/1/2)` 产出与默认**逐字节相同**（未调用 `mod.optimize()`）。
  - 源码中 `if (opts.optimize) mod.optimize()` 位于 `if (asyncify)` 分支内——对当前 0 `SYS_fork` 的 `wordcraft.wasm`，传 `-O` 不会跑全模块优化（且 Craft 程序预处理一律不加 `-O`，见 [toolchain-rust.md](toolchain-rust.md#artcraft-应用)）。
- **首帧实测**（11-27 `g14` 基线，`prototypes/wordcraft-size/first-frame.mjs`，20 页 DejaVu Sans Mono DOCX，正反两轮均通过标题与像素色彩检查）：

| 浏览器 | 交付版 | `-O` 级别 0 | `-O` 级别 1 | `-O` 级别 2 | 关闭 emoji | 关闭语言包 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Chromium 153 | 2,665–2,857 ms | 3,212–3,387 ms | 3,225–3,514 ms | 3,084–3,304 ms | 2,612–2,852 ms | 2,700–2,761 ms |
| Firefox 155 | 2,075–2,194 ms | 2,062–2,270 ms | 2,112–2,121 ms | 2,095–2,239 ms | 2,069–2,151 ms | 2,020–4,260 ms |

Firefox 交替复测两轮得 `-O2` 2,156–2,170 ms、交付版 2,158–3,349 ms、关语言包 2,042–2,054 ms（初测 4,260 ms 未复现）：结论是 `-O` 在 Chromium 稳定倒退、Firefox 无改善，而关 emoji / 语言包均不拖慢首帧。**脚本现状注意**：[prototypes/wordcraft-size/](../prototypes/wordcraft-size/) 中 `build-native-variants.sh`（写死 `h5box-toolchain-rust:g14` 与独立 `wordcraft-cli`）与 `prepare-variant.mjs`（非 `rewrite` 模式断言经 `asyncified`）仅适配 11-27 `g14` 基线；`first-frame.mjs`、`wasm-size.mjs`、`contract-report.mjs` 与 `data-segments.mjs` 仍可用于单文件镜像或带名链接产物分析。

[ci018]: https://github.com/storytold/wordcraft/actions/runs/43121333815/job/130863255739
[ci019]: https://github.com/storytold/wordcraft/actions/runs/45675621011/job/139423842660
[web-source]: https://github.com/storytold/wordcraft/compare/5d658dc033f3139926839bffd6ae0eef558c210c...77a530b1796b7d19cfac3242502bf294751606b9
[hosting]: https://github.com/storytold/wordcraft/blob/77a530b1796b7d19cfac3242502bf294751606b9/packaging/web/README.md
[profile]: https://github.com/storytold/wordcraft/blob/77a530b1796b7d19cfac3242502bf294751606b9/Cargo.toml
[v01]: https://github.com/storytold/wordcraft/releases/tag/v0.1.0
[v018]: https://github.com/storytold/wordcraft/releases/tag/v0.18.1
[v019]: https://github.com/storytold/wordcraft/releases/tag/v0.19.1
