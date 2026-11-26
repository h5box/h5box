# WordCraft 的 Wasm 体积

盒内桌面版是 **94,875,001 B**。同为 0.18.1 版本号的官方网页版是 **60,994,261 B**，相差 **33,880,740 B**。gzip −9 后分别为 32,312,859 B 和 22,430,135 B，相差 9,882,724 B。上游部署手册写的 13 MB（gzip 5 MB）在公开附件里未找到。最早带 Web 附件的 v0.1.0 实为 31,193,952 B（gzip 13,507,242 B）。v0.19.1 为 71,109,056 B（gzip 24,754,714 B）。[部署手册][hosting] · [v0.1.0][v01] · [v0.18.1][v018] · [v0.19.1][v019]

## 同一口径

桌面和 CLI 取盒内交付的 WordCraft `77a530b1796b7d19cfac3242502bf294751606b9`，用 g14（Rust `5df8c02af`，LLVM 23.1.5）链接。两版的优化配置为 `opt-level=z`、fat LTO、一个 codegen unit。网页官方 v0.18.1 的提交为 `079f478bd85df7bcc567e3bafa7d7219096f9c3c`。按桌面所钉提交再编一份 Web，用来比较可归属的函数体。1 MB = 1,000,000 B，gzip 用 `gzip -n -9`。

发布 Web 的流水线由 Trunk 0.21.14 驱动。v0.18.1 的 CI 用 Rust 1.99.1，v0.19.1 和 `77a530b` 对照用 Rust 1.100.0。后两步用 wasm-bindgen 0.2.129 和 Binaryen 123 的 `wasm-opt -Oz`。盒内钉的提交已换用新的 Craft UI，Web 入口增加了 `craft` facade，craft-libs 和 egui 也换了提交。121.39 MB 的 Web 是这个源码线和上游编译设置的产物。官方 tag 的大小需要与它独立比较。[v0.18.1 发布 CI][ci018] · [v0.19.1 发布 CI][ci019] · [源码差异][web-source]

按 v0.18.1 的 tag、Rust 1.99.1、wasm-bindgen 0.2.129、Binaryen 123 和 CI profile 重建，结果只比官方附件多 665 B，gzip 少 14,005 B，code 少 9,243 B，data 多 9,915 B。CI 在构建前加载了 9,576 B 的 contributor snapshot。它覆盖了构建树里的 `contributors.json`。本地复建还使用了不同的 runner 路径。两份 code 和 data 的摘要不同，所以这项只作为同量级的配方核对。

| 产物 | 合计（B） | code 段 | data 段 | name 段 | 其余 | gzip −9 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 桌面链接 | 78,243,454 | 45,543,892 | 14,499,166 | 17,987,642 | 212,754 | 25,649,338 |
| 桌面交付 | 94,875,001 | 80,163,839 | 14,499,166 | 0 | 211,996 | 32,312,859 |
| CLI 链接 | 33,890,842 | 20,399,232 | 7,659,066 | 5,764,376 | 68,168 | 11,267,312 |
| CLI 交付 | 42,074,100 | 34,347,018 | 7,659,066 | 0 | 68,016 | 13,839,770 |
| 官方 Web v0.18.1 | 60,994,261 | 40,405,721 | 20,473,429 | 0 | 115,111 | 22,430,135 |
| v0.18.1 tag 按 CI 配方重建 | 60,994,926 | 40,396,478 | 20,483,344 | 0 | 115,104 | 22,416,130 |
| 官方 Web v0.19.1 | 71,109,056 | 50,003,202 | 20,978,732 | 0 | 127,122 | 24,754,714 |
| Web 同提交链接，上游 release profile | 208,965,207 | 145,511,415 | 24,495,482 | 37,356,155 | 1,602,155 | 46,554,886 |
| Web 同提交经 wasm-bindgen | 209,237,946 | 137,953,086 | 24,495,482 | 46,319,342 | 470,036 | 41,813,720 |
| Web 同提交再经 wasm-opt -Oz | 121,389,087 | 97,056,769 | 23,967,300 | 0 | 365,018 | 38,491,533 |
| Web 同提交 -Oz，保留原始名称 | 138,356,284 | 97,056,769 | 23,967,300 | 16,967,266 | 364,949 | 40,844,044 |
| Web 同提交，z/fat/1 链接 | 83,462,754 | 43,025,239 | 21,553,202 | 17,485,131 | 1,399,182 | 27,250,055 |
| Web 同提交，z/fat/1 后经 wasm-opt -Oz | 57,030,995 | 35,724,932 | 21,074,416 | 0 | 231,647 | 22,260,071 |
| Web 同提交，z/fat/1 的具名 -Oz | 71,597,737 | 35,724,932 | 21,074,416 | 14,566,884 | 231,505 | 24,751,332 |

`wasm-size.mjs` 统计整个节的 payload，节头计入「其余」。链接版桌面、CLI、Web 同提交的 `name` 段中，函数名子节各为 17,985,712、5,762,442、37,356,077 B（纯名称文本各为 17,527,767、5,599,528、36,526,210 B）。按 crate 排名只加函数体的字节，长度字段另计。Rust v0 路径能识别定义 crate 和泛型的实例化 crate，表里按定义归属。跨 crate 内联计入所在函数，无法归属的符号和无名称的函数另算。

交付桌面相对官方 v0.18.1 的差额可以直接对账。code 多 39,758,118 B，data 少 5,974,263 B，其余多 96,885 B。两边都已经剥离名称。若只从桌面原始链接产物扣除 `name` payload，剩 60,255,812 B。它的 code 比官方 Web 多 5,138,171 B，但 Web 数据更多，总量相近。这个比较使用两条构建流水线的实际产物，不能把 5.14 MB 单独归给某一个平台库。

## 桌面数据段

`data` 的 14,499,166 B 在链接和交付之间逐字节相同，SHA-256 为 `bdbc7fd0a67a5111f5bae65342817ccba0ea3c03531d9e96d6277f258b554a95`。四个 passive segment 的记录占 16 B。归因脚本用源码或构建输出中的完整字节匹配，按 Wasm 内的匹配区间取并集。

| 来源 | 字节 |
| --- | ---: |
| WordCraft 自带的 13 个完整字体（Source Sans 3、Source Serif 4、Inter、JetBrains Mono） | 4,305,160 |
| egui 的 5 个内嵌字体 | 1,417,504 |
| 生成的简中界面子集 | 638,944 |
| Craft UI 构建脚本生成的 5 份 Deflate 字体 | 504,474 |
| ICC 色彩配置 | 1,265,044 |
| ICU 数据（Postcard 数据与编译进常量的查找表） | 1,295,764 |
| Rust 数字数组及字节字面量 | 538,172 |
| 正则 Unicode 区间表及 Unicode 归一化表 | 271,872 |
| SVG 资源 | 444,469 |
| C 静态库的匹配常量（主要是 fontconfig、xkbcommon、FreeType） | 380,752 |
| 拼写字典 | 346,550 |
| Rust 文字（普通字符串、命令参数、命令目录、XML） | 402,501 |
| Rust 源码路径 | 129,267 |
| 中文翻译 TSV | 123,886 |
| TLS 根证书字段 | 53,104 |
| 其他匹配资源 | 48,170 |
| 按源码行列核实的 Rust 调用位置 | 205,232 |
| 段记录 | 16 |
| 余下未归因 | 2,128,285 |

数据中有 12,165,633 B（83.91%）与源码资源逐字节匹配。再按同版 Rust 的位置记录核实 205,232 B，合计 12,370,865 B 有实证来源，剩余 2,128,285 B。字体共 6,866,082 B（47.35%）。其中 Deflate 的 Hack、Ubuntu 和 egui-icons 解压后与前面的 3 个完整字体逐字节相同，第二份占 321,862 B。两份 Deflate Inter 是不同的子集。办公字体层是 Wasm 外的文件。官方 Web v0.18.1 和桌面共有 18 个完整字体，原始资源共 5,722,664 B，Web 的主动段略去其中的零字节后实际占 5,450,415 B。桌面生成的简中子集未匹配到。

在逐字节匹配外，从 Wasm 的内存初始化指令读取 `.rodata` 地址，再按 [Rust 位置记录的布局][location] 核对到 12,827 条指针、路径长度和源码行列。另有 447 条标准库记录只验证了路径形状，计在未归因里。逐字节未匹配区间含 1,058,370 个零字节，其中 287,983 B 在连续零段（至少 16 B）。另有 384,783 B 是连续可打印 UTF-8。这些是区间属性，和已验证的位置记录有重叠。

## `craft_ui_contract` 的 11.07 MB

原先的 11,218,351 B 取符号中第一个看起来像 crate 的名字。解析 [Rust v0 定义路径][rust-v0] 后，减去误计的 181,301 B，加回漏计的 31,014 B，剩 11,068,064 B、21,705 个函数体。误差主要来自把 trait 的默认方法和 `FnOnce` 适配代码归给实参类型，或漏掉了定义在这里、以其他 crate 的类型实例化的函数。

| 桌面链接的模块或方法 | 函数体字节 | 函数数 |
| --- | ---: | ---: |
| `contract::run::typed` | 3,173,796 | |
| `contract::items` | 3,155,513 | |
| 其中 `ItemsHooks::updated` | 1,142,608 | 32 |
| 其中 `ItemsHooks::content`（含闭包） | 805,864 | |
| `contract::body::hooks` | 945,488 | |

带泛型实例标识的符号共有 19,471 个，10,194,717 B，占该 crate 函数体的 92.1%。主要是 `TypedPass<C>` 和集合控件的 `ItemsHooks<C>`，在 List、Table、TileGrid、TabStrip 等不同控件类型上重复实例化。仅 `TypedPass<C>::settle_values` 有 218 个函数体、378,847 B，`editor` 也有 218 个、348,450 B。`ItemsHooks::updated` 的 32 个函数体含 31 个主符号路径，两个 `List<PathBuf>` 分别由两个 crate 实例化，各约 38 KB。可考虑让泛型入口把相同的工作交给一个共享实现。需要重新设计和验证这些入口，具名代码的 11.07 MB 不能全算作可省空间。

两个目标的构建均只选 `craft-ui-contract/default`，它是空集合，`color_fonts`、`system_fonts`、`testing`、`snapshot`、`suite` 均未启用。Cargo metadata 可同时列出测试启用的特性，release 的结论取目标的 unit graph 或编译记录。构建脚本生成的 721 个 SVG（314,090 B，已计入数据表）和 5 个压缩字体（504,474 B）分别占数据。包含生成的 `IconSet` 的整个 `primitives::svg_set` 具名模块只有 1,973 B 代码。宏展开和内联会改变归属，不能从 Wasm 名称拆出可靠的宏开销。

把桌面从上游 `3`、thin LTO、16 个 codegen units 改为 `z`、fat LTO、1 个 codegen unit 后，该 crate 从 53,708,181 B 降为 11,068,064 B（少 79.4%）。两份测量都在光标重画补丁前，补丁后的同口径结果仍为 11,068,064 B。网页原始链接同用上游 release 配方，量得 55,722,356 B，比相同配方的桌面多 2,014,175 B。这个差额同时包含目标、依赖、补丁和编译器差异。

在同提交 Web 的具名 `-Oz` 产物中，该 crate 占 33,103,191 B、25,816 个函数体。其中 31,244,778 B 带泛型实参，前三组仍是 `run::typed`、`items::hooks`、`body::hooks`。具名和普通 `-Oz` 输出的代码节大小及函数总数相同，代码节 SHA-256 不同。两份数据节 SHA-256 相同。单独用 `rust-objcopy` 从诊断副本剥名得到 121,389,013 B，代码段原样保留。普通 `-Oz` 的代码归属用具名副本估计。

网页用同样的构建配方时，`craft_ui_contract` 为 11,110,710 B、21,253 个函数体。它比桌面 z/fat/1 的 11,068,064 B 多 42,646 B，差异为 Web 和 WALI 目标的条件分支与依赖组合。网页 z/fat/1 的具名 `-Oz` 版本为 8,312,838 B、16,875 个函数体，桌面同配置为 11,068,064 B。两个具名结果都只作归属诊断。

函数体字节按 Rust v0 定义路径统计，下面是桌面、CLI 和同提交 Web 的具名 `-Oz` 前 20 个 crate。Web 的这份诊断 Wasm 与普通 `-Oz` 具有相同 code、data 和函数数，保留了 14,566,884 B 的名称段。官方发布 Web 的名称段已剥掉，不能从官方文件恢复 crate 排名。

| crate | 桌面 | CLI | Web 同提交 z/fat/1 |
| --- | ---: | ---: | ---: |
| craft_ui_contract | 11,068,064 |  | 8,312,838 |
| core | 4,994,904 | 2,153,467 | 4,038,048 |
| wordcraft_ui_egui | 2,304,691 |  | 1,857,870 |
| wordcraft_engine | 1,688,338 | 1,632,661 | 1,541,075 |
| wordcraft_doc | 1,518,375 | 1,379,459 | 1,065,960 |
| alloc | 1,182,027 | 662,805 | 770,525 |
| fearless_simd | 1,053,066 | 1,052,880 |  |
| serde_core | 1,013,677 | 856,657 | 645,337 |
| skrifa | 781,220 | 543,185 | 682,227 |
| craft_ui_panels | 750,558 |  | 656,848 |
| read_fonts | 718,407 | 491,469 | 496,329 |
| serde_json | 701,659 | 478,971 | 427,003 |
| craft_docx | 694,739 | 692,941 | 622,295 |
| craft_ui_patterns | 681,281 |  | 666,747 |
| serde | 615,753 | 594,224 | 714,180 |
| craft_wordmodel | 595,471 | 595,629 | 474,255 |
| hashbrown | 578,759 | 298,265 |  |
| vello_cpu | 566,685 | 564,423 | 1,373,346 |
| craft_ui_widgets | 565,640 |  | 419,698 |
| harfrust | 556,088 | 310,309 |  |

## Rust 的 panic

上游 `[profile.release]` 是 `opt-level=3`、thin LTO、16 个 codegen units、`debug=0`，未设 `panic`。Cargo 的 profile 默认值叫 `unwind`，这项会受目标支持情况约束。g14 的 `rustc --print cfg --target wasm32-wali-linux-musl` 返回 `panic="abort"`，目标定义也采用 abort。Web 的 `wasm32-unknown-unknown` 默认值相同。显式设 abort 的预期收益为 0，跳过了重链和首帧对照。[上游 profile][profile] · [Cargo][cargo-panic] · [WALI target][wali-target] · [Web target][web-target]

从 unwind 切到 abort 时，Rust panic 会终止进程，`catch_unwind` 无法接住，展开过程中的析构也不执行。普通 `Result` 错误处理仍由程序照常执行。C++ 异常和 h5box 为 fork 做的 Asyncify 是另外的路径。

## 预处理的分账

同一个 78,243,454 B 的桌面链接产物，用 Binaryen 132.0.0 逐步重写。分段与 gzip 的相邻差值可以相加。探针的前两份中间 Wasm 只用于测量，运行仍需交付版要求的处理。

| 阶段 | Wasm | code | gzip −9 | 相邻 Wasm 差值 | 相邻 gzip 差值 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 链接 | 78,243,454 | 45,543,892 | 25,649,338 |  |  |
| Binaryen 读入并重写，关闭调试名 | 57,198,221 | 42,487,240 | 23,118,879 | −21,045,233 | −2,530,459 |
| 加 Asyncify | 93,113,225 | 78,402,104 | 32,130,169 | +35,915,004 | +9,011,290 |
| 再加信号检查，交付版 | 94,875,001 | 80,163,839 | 32,312,859 | +1,761,776 | +182,690 |

重写会剥去 17,987,642 B 名称 payload，还减少 3,056,652 B code。加 Asyncify 的净增加为 35.92 MB，交付文件同时包含信号检查和名称剥离，因此直接减原始链接体积只多出 16.63 MB。四步的 data payload SHA-256 相同。官方 Web v0.18.1 比只重写的桌面大 3,796,040 B，依次加 35,915,004 B 与 1,761,776 B，正好闭合到交付差额 33,880,740 B。实际改 `syscall()` 后的体积和速度由独立实验量，这个机械差值没有换 libc、重新链接或测试 fork 语义。

保留 `prepare-wasm` 默认流水线，分别设 `setShrinkLevel(1)` 和 `setShrinkLevel(2)`。两份输出与交付版逐字节相同，首帧复用交付版的样本。带 `-O` 还会在 Asyncify 后跑 Binaryen 的全模块优化，信号检查随后插入。

| 预处理设置 | 链接体积 | 预处理后 | gzip −9 | 比交付少（Wasm / gzip） | 预处理时间 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 默认，级别 0、1、2 | 78,243,454 | 94,875,001 | 32,312,859 | 0 / 0 | 约 14:10 |
| `-O`，级别 0 | 78,243,454 | 91,184,382 | 31,929,437 | 3,690,619 / 383,422 | 22:46 |
| `-O`，级别 1 | 78,243,454 | 90,994,753 | 31,882,056 | 3,880,248 / 430,803 | 24:36 |
| `-O`，级别 2 | 78,243,454 | 85,762,101 | 30,860,083 | 9,112,900 / 1,452,776 | 28:09 |

三组 `-O` 的 data 均为 13,774,345 B，较默认少 724,821 B，跨三组的 data SHA-256 相同。代码段分别为 77,219,438、77,029,783、71,793,803 B。表内预处理时间来自同一批并行运行的任务。交付时单独跑默认设置用 12:02，两组时间受工作站负载和频率影响。

按目前实测的可节省体积排序，数值来自独立实验，不能简单相加。

| 来源 | 可省的 Wasm | 可省的 gzip | 代价或边界 |
| --- | ---: | ---: | --- |
| `z/fat/1` 替代 `3/thin/16` | 110,836,433 B 链接 | 17,301,595 B 原始链接 gzip | 三项配置一起改变，增加链接时间和内存，未单独量首帧 |
| 去掉 Asyncify | 35,915,004 B 的预处理开销 | 9,011,290 B | 需要 `syscall()` 不再暴露 fork，真正 fork 的程序仍必须保留，等待独立任务的实测 |
| Binaryen 全优化，`-O` 加 shrink 2 | 9,112,900 B | 1,452,776 B | 增加预处理时间，首帧在当前样本中没有改善 |
| 关闭语言包后端 | 桌面 1,629,986 B，CLI 3,982,321 B | 桌面 537,370 B，CLI 1,291,575 B | 失去下载、安装和读取语言包的能力 |
| 关闭 egui 黑白 emoji | 桌面 778,289 B | 453,556 B | emoji 字形回退或缺失，CLI 基本不变 |
| 数据资源 | 可直接核对的 12,370,865 B | 需重新压缩测量 | 包括字体、ICC、ICU、图标和词典，删除每项都要验证显示和文档行为 |
| 去掉链接名称和 Binaryen 重写 | 名称 17,987,642 B，整体重写净少 21,045,233 B | 2,530,459 B | 失去 Wasm 内的函数名诊断信息，运行时依赖的 Asyncify 和信号检查仍需加入 |
| panic 改成 abort | 0 B | 0 B | g14 目标已经是 `panic="abort"`，没有可重链的变化 |

`Asyncify`、编译配置、预处理优化和特性实验分别来自不同的输入，`data` 与名称段也和代码改动有相互影响。表格适合排序候选项，最终选择仍要以对应程序的功能和首帧复测为准。

## 编译配方和功能的对照

桌面在同一 WALI 目标上、补光标重画前，`3/thin/16` 到 `z/fat/1` 使链接产物由 189,080,498 B 降到 78,244,065 B，少 110,836,433 B。gzip 后从 42,950,737 B 降到 25,649,142 B。code 少 88,691,137 B，名称段少 19,835,981 B，data 少 2,096,784 B。CLI 同样少 26,405,960 B 链接体积、5,435,582 B gzip。这是三项编译参数的联合对照，交付已采用体积配置。未把大一档的桌面产物作为可运行对照，无法给这个组合单列首帧和各参数贡献。

在同一份 g14 已补丁源码的副本上改两处。一项移除 `egui/monochrome_emoji_fonts`，原样两份字体合计 742,936 B，在桌面 data 实际少 742,720 B。代价是两份随 egui 的 emoji 字形，可能回退到其他字体或缺字。另一项用已有的网页版分支停用语言包后端，同时保留 UI、文档字体和其他功能。盒内会失去语言包下载、安装和从共享字体存储读取这些包的能力。原生桌面的其他路径仍会编译 `craft-font-store`，但这一变体中已经找不到 `craft_font_store`、`rustls`、`ureq` 的具名函数体。两个变体的最终 Wasm 都还导入 `wali.SYS_fork`。两份交付链接文件已用相同输入重编并核对 SHA-256。

| 桌面配置 | 链接 | 预处理后 | gzip −9 | 相对交付少（Wasm / gzip） |
| --- | ---: | ---: | ---: | ---: |
| 交付 | 78,243,454 | 94,875,001 | 32,312,859 | 0 / 0 |
| 关闭 egui 黑白 emoji | 77,460,872 | 94,096,712 | 31,859,303 | 778,289 / 453,556 |
| 关闭语言包后端 | 76,990,695 | 93,245,015 | 31,775,489 | 1,629,986 / 537,370 |

| CLI 配置 | 链接 | 预处理后 | gzip −9 | 相对交付少（Wasm / gzip） |
| --- | ---: | ---: | ---: | ---: |
| 交付 | 33,890,842 | 42,074,100 | 13,839,770 | 0 / 0 |
| 关闭 egui 黑白 emoji | 33,890,055 | 42,072,761 | 13,840,340 | 1,339 / −570 |
| 关闭语言包后端 | 30,827,599 | 38,091,779 | 12,548,195 | 3,982,321 / 1,291,575 |

CLI 本身不带 egui 字体。一次选择编两个 bin 时，Cargo 会合并共同依赖的特性，再由 LTO 决定保留哪些代码。emoji 变体的 CLI 数据段长度仍为 7,659,066 B，约 1 KB 的改动没有实际下载收益。

## 复测

脚本都在 [prototypes/wordcraft-size](../prototypes/wordcraft-size)。工作站用 `git archive` 展开 h5box 源码，读其 `package-lock.json` 钉住的 Binaryen。编译和浏览器任务经 `w11-regress/with-lock.mjs` 排队。gzip 版本是 GNU 1.12。

```sh
bench=prototypes/wordcraft-size
base=$HOME/h5box-toolchain
native=$base/wordcraft-build/out/delivery
audit=$base/wordcraft-size-audit
web=$base/wordcraft-web-audit
bash "$bench/fetch-web.sh" "$web/published"
bash "$bench/build-web.sh" "$web"
bash "$bench/build-web.sh" "$web" --size-profile
bash "$bench/build-web.sh" "$web" --v0.18.1

node "$bench/wasm-size.mjs" --gzip --functions "$audit/desktop.jsonl" "$native/wordcraft.wasm" > "$audit/desktop.json"
node "$bench/contract-report.mjs" "$audit/desktop.jsonl" > "$audit/desktop-contract.json"
node "$bench/wasm-size.mjs" --gzip "$native/wordcraft-cli.wasm" "$web/published/v0.18.1/wordcraft-web.wasm"

node --max-old-space-size=8192 "$bench/prepare-variant.mjs" "$PWD" "$native/wordcraft.wasm" "$audit/baseline.wasm" stages 0
node --max-old-space-size=8192 "$bench/prepare-variant.mjs" "$PWD" "$native/wordcraft.wasm" "$audit/rewrite.wasm" rewrite 0
for level in 0 1 2; do
  node --max-old-space-size=8192 "$bench/prepare-variant.mjs" "$PWD" "$native/wordcraft.wasm" "$audit/opt$level.wasm" opt "$level"
done
bash "$bench/build-native-variants.sh" "$PWD" "$base/wordcraft-build" "$audit/native-rebuild" "$(command -v node)"
```

`data-segments.mjs` 的第二个参数是 `build-craft.sh` 保存的 `src/craft-wordcraft`，第三个是 Cargo 的 `build/wordcraft-ui-egui-*/out/craft-fonts-ui`。保留同一个 Cargo build 树，以便扫描别的 crate 生成的资源。第一个 Wasm 是主样本，其余参数可以给交付版与官方 Web。输出记录来源、区间、内容摘要与未归属统计。

首帧用同一个 `apps-wcb.tgz` 和 20 页 DOCX（每页一段，DejaVu Sans Mono）。用 `first-frame.mjs images APPS DOCX NAME=WASM …` 生成镜像，只替换桌面 Wasm。运行 `node scripts/build.mjs` 后，在 Playwright 容器中用 `first-frame.mjs browser chromium|firefox OUTPUT_DIR NAME …`。脚本每次开新上下文和盒，从 `box.exec` 前量到文档标题出现且窗口截图有内容，第二轮反转顺序。截图和逐次计时写到指定目录。

| 浏览器 | 交付版 | `-O` 级别 0 | `-O` 级别 1 | `-O` 级别 2 | 关闭 emoji | 关闭语言包 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Chromium 153 | 2,665–2,857 ms | 3,212–3,387 ms | 3,225–3,514 ms | 3,084–3,304 ms | 2,612–2,852 ms | 2,700–2,761 ms |
| Firefox 155 | 2,075–2,194 ms | 2,062–2,270 ms | 2,112–2,121 ms | 2,095–2,239 ms | 2,069–2,151 ms | 2,020–4,260 ms |

重复交替 Firefox 的 `-O2`、交付版和语言包变体各两次，得到 `-O2` 2,156–2,170 ms、交付版 2,158–3,349 ms、语言包变体 2,042–2,054 ms。原先的 4,260 ms 没有重现，首帧样本中没有看到内容缺失。所有组合的截图色彩数量和标题检查都通过。

[ci018]: https://github.com/storytold/wordcraft/actions/runs/43121333815/job/130863255739
[ci019]: https://github.com/storytold/wordcraft/actions/runs/45675621011/job/139423842660
[web-source]: https://github.com/storytold/wordcraft/compare/5d658dc033f3139926839bffd6ae0eef558c210c...77a530b1796b7d19cfac3242502bf294751606b9
[hosting]: https://github.com/storytold/wordcraft/blob/77a530b1796b7d19cfac3242502bf294751606b9/packaging/web/README.md
[profile]: https://github.com/storytold/wordcraft/blob/77a530b1796b7d19cfac3242502bf294751606b9/Cargo.toml
[v01]: https://github.com/storytold/wordcraft/releases/tag/v0.1.0
[v018]: https://github.com/storytold/wordcraft/releases/tag/v0.18.1
[v019]: https://github.com/storytold/wordcraft/releases/tag/v0.19.1
[cargo-panic]: https://doc.rust-lang.org/cargo/reference/profiles.html#panic
[wali-target]: https://github.com/rust-lang/rust/blob/5df8c02afdf6b882bc301442cea70f026e3d3974/compiler/rustc_target/src/spec/base/linux_wasm.rs
[web-target]: https://doc.rust-lang.org/rustc/platform-support/wasm32-unknown-unknown.html#unwinding
[rust-v0]: https://doc.rust-lang.org/rustc/symbol-mangling/v0.html#symbol-path
[location]: https://github.com/rust-lang/rust/blob/5df8c02afdf6b882bc301442cea70f026e3d3974/library/core/src/panic/location.rs
