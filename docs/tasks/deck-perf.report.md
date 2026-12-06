# DeckCraft（演示）性能与放映全屏卡死排查修复报告

- **分支**：`task/deck-perf`（基于 `main` 提交 `8d166a46`）
- **改动提交**：
  - `d92c9914` `fix:工具链 GLES 换帧背压防慢 GPU 堆积`
  - `8f6865c2` `fix:全屏与指针锁手势窗口以浏览器瞬时激活为准`
  - `1f5a97e5` `perf:优化演示渲染与放映并补放映端到端测试`
- **新程序包**：`w10/apps-sc3e3-deck.tgz`（177,023,908 字节，sha256 `c71bafc87cbc53f3b36ab62d50076a4c20bda1bdfb074fd1bf4c7198abc5da4c`）

---

## 1. 结论摘要

| 问题 | 根因 | 修法 | 关键前后对比（Chromium 4K 150%，3840×2160 物理像素） |
| --- | --- | --- | --- |
| ① 编辑态比“文档”“表格”卡 | 1. 未开 Wasm SIMD128 且 `vello_cpu` 按 `opt-level=z` 编译并启用多线程 `rayon` 线程池，每次编辑/拖动高频建毁线程并回退 `fearless_simd::Fallback` 标量光栅化；<br>2. `craft-host` `ThreadJobs` 每任务新建 OS 线程；<br>3. `CommandStates` 每帧全量重建（~100 条命令 + 查 i18n）；<br>4. 拖动形状期间每帧重绘左侧缩略图；<br>5. 像素转换走逐像素循环。 | 1. `deckcraft.env` 启用 `-C target-feature=+simd128`、为 `vello_cpu`/`vello_common`/`fearless_simd` 设 `opt-level=3`，WALI 上通过 `CRAFT_SKIP_BROWSER_CFG` 关闭 `vello_cpu/multithreading`；<br>2. `deckcraft-craft-host-pool.patch` 在 WALI 改为常驻复用线程池（`KEEP_WARM=4`，`default_lanes=2`）；<br>3. `deckcraft-perf.patch` 按状态哈希缓存 `CommandStates`、拖动时冻结缩略图快照、`!grayscale` 走 `from_rgba_premultiplied` 快速路径。 | 最大化（3840×2055）单次操作延迟与 Worker CPU：<br>• 打字：`15.8 → 12.4 ms`，CPU/op `360.0 → 95.6 ms`（**−73%**）；<br>• 拖动形状：`12.0 → 10.9 ms`，换帧 `3.83 → 3.0`，CPU/op `305.9 → 73.9 ms`（**−76%**）；<br>• 切页：`11.6 → 10.6 ms`，CPU/op `268.2 → 141.1 ms`（**−47%**）。<br>5 类操作中位延迟（`10.6–12.4 ms`）均优于“文档”（`11.8–44.8 ms`），与“表格”（`6.0–6.5 ms`）同量级。 |
| ② 放映点“下一页”才进全屏，随后卡住 | 1. **迟进全屏**：放映首帧先在 CPU 同步光栅化高分幻灯片并上传纹理，之后才刷出 `xdg_toplevel.set_fullscreen`；同时页面手势窗 `GESTURE_MS` 固定 1 s，慢帧或高分负载下易错过 1 s 窗口，直到下次点击（“下一页”）才触发 `grant() → requestFullscreen()`；<br>2. **全屏卡住（极慢阻塞而非真死锁）**：<br>  (a) `ShowTool::update` 每帧无条件调 `cx.set_view(self.show.view)`，引发无限 60 FPS 空转循环；<br>  (b) `show/frames.rs` 对非演讲者视图仍克隆 33.2 MB `ColorImage` 并在 128 MiB 预算里双倍计费，4K 下仅存 1 张幻灯片即频繁淘汰重建；<br>  (c) `tools/toolchain/gles/egl.c` 的 `eglSwapBuffers` 不等 GPU Worker 消费完上一帧，60 FPS 空转 + 33.2 MB `glTexImage2D` 导致命令环积压，主线程在 `glTexImage2D → h5_wait` 连续阻塞 3–14 s，输入与 `Escape` 被排在积压之后（看起来卡死）。 | 1. **放映首帧与手势窗**：WALI 上放映首帧未进入 `Fullscreen` 前推迟一帧调用 `frames::prepare()`（带 50 ms 保底重绘），先刷出 `set_fullscreen`；`src/display/page.ts` 新增 `withinGesture()`，有 `navigator.userActivation` 时以其 `isActive` 为准（上限 5 s，且受屏幕最后按下时刻约束），无该接口时退回 1 s；<br>2. **消除全屏空转与环积压**：<br>  (a) `ShowTool::update` 仅在 `self.show.view != space.view` 时调 `set_view`；<br>  (b) `!retain_source` 时走 `put_picture` 消除 33.2 MB 克隆与双倍计费，WALI 预取延迟 0.12 s 且后台已启用时不额外 `request_repaint`；<br>  (c) `tools/toolchain/gles/{h5ring.h,ring.c,egl.c}` 新增 `h5_pos`/`h5_wait_tail`，`swap interval > 0` 时 `eglSwapBuffers` 等上一帧消费完（双缓冲背压）。 | Chromium 4K 150%（3840×2160）工具栏放映：<br>• `press → set_fullscreen`：`182.1 → 75.8 ms`（`reqFs` `76.2 ms`，立即进全屏）；<br>• 4 s 放映 CPU：`1,108.9 → 148.4 ms`（**7.5× 降幅**）；<br>• 线性内存：`295 → 117 MB`（**−60%**）；<br>• 静止 3 s 换帧：`22 → 0`（**0 换帧、0 GL 调用、0 ms CPU**）；<br>• 3840×2160 翻页首帧延迟：**2.9–5.3 ms**（改前 click/Space 131–133 ms 且连续阻塞 7–14 s）；<br>• `Escape` 退出：改前 4 s 后仍卡在全屏（`fs=true`、207–245 换帧），改后立即退全屏并还原窗口（5–6 换帧）。 |

---

## 2. 复现记录

### 2.1 环境与测试材料

- **主测环境**：Playwright `viewport: { width: 2560, height: 1440 }`, `deviceScaleFactor: 1.5`（浏览器全屏时输出物理像素 3840×2160），Chromium `153.0.8010.12`（主测）与 Firefox `155.0`（对照；注：Playwright 无头 Firefox 的 `devicePixelRatio` 固定为 1 且无头 `requestFullscreen()` 输出为 `1366×768`）。
- **对照环境**：`viewport: { width: 1280, height: 720 }`, `deviceScaleFactor: 1`。
- **测试文稿**：按既有 20 页中文 `.pptx` 生成方式构造（70,334 字节，20 页含中文标题、正文要点、几何形状与演讲者备注），底包为 `w10/apps-sc3e2-deck.tgz`。

### 2.2 问题 ② 放映复现（改前行为）

在改前 `apps-sc3e2-deck.tgz` 上，使用工具栏“从头放映”按钮与 `F5` 启动放映，随后依次通过单击画布、`ArrowRight`、`Space` 翻页并按 `Escape` 退出，记录三时刻（`press → set_fullscreen → requestFullscreen`）、4 秒窗口内换帧与进程 CPU、以及翻页/退出表现：

| 浏览器 / 视口 / 触发 | `press → set_fullscreen` | `press → requestFullscreen` | 进全屏 | 放映前 4 s 换帧（其中 1–4 s 空闲） | 4 s CPU / GPU 忙 / 内存 | 翻页表现（`click` / `ArrowRight` / `Space`） | `Escape` 退出后 |
| --- | ---: | ---: | :---: | ---: | --- | --- | --- |
| Chromium 4K-150% 工具栏 | 182.1 ms | 182.4 ms | 是（3840×2160） | 39（25） | 1,108.9 ms / 77.8 ms / 295 MB | 换帧 35 / 55 / 33；首帧延迟 131.3 / −9.6（已在空转）/ 133.4 ms；步骤间隔拉长至 **11.6 s / 7.1 s**（在 4 s 采样外额外阻塞 3–7.6 s） | **未退出**：仍 `fs=true`、`fullscreen@[3840,2160]`、4 s 内又空转 207 帧 |
| Chromium 4K-150% F5 | —（首轮仅采样） | — | 是（3840×2160） | 45（26） | GPU 80.3 ms | 换帧 54 / 56 / 48；`click → ArrowRight` 耗时 **18.5 s**（额外阻塞 14.5 s），`ArrowRight → Space` 耗时 **7.4 s** | **未退出**：仍 `fs=true`、`fullscreen@[3840,2160]`、245 帧、`ctl` 查询超时 |
| Chromium 720p-100% 工具栏 | 121.2 ms | 121.4 ms | 是（1280×720） | 239（187） | 408.4 ms / 108.6 ms / 93 MB | 持续 **~62 fps 空转**（每 4 s 248–250 帧），首帧 12.6 / 13.8 ms | 退回 `maximized@[1280,570]`（7 帧） |
| Chromium 720p-100% F5 | 28.3 ms | 28.4 ms | 是（1280×720） | 249（187） | 20.3 ms / 87.5 ms / 94 MB | 持续 **~62 fps 空转**（每 4 s 248 帧） | 退回 `maximized@[1280,570]`（7 帧） |
| Firefox 4K-150% 工具栏 | 144.5 ms | 144.7 ms | 是（1366×768） | 238（188） | 767.1 ms / 232.9 ms / 126 MB | 持续 **~62 fps 空转**（每 4 s 249–250 帧），首帧 11.4 / 9.2 / 9.3 ms | 退回 `normal@[1017,560]`（5 帧） |
| Firefox 4K-150% F5 | 53.6 ms | 53.7 ms | 是（1366×768） | 248（188） | 155.0 ms / 172.8 ms / 126 MB | 持续 **~62 fps 空转**（每 4 s 249–251 帧） | 退回 `normal@[1017,560]`（6 帧） |
| Firefox 720p-100% 工具栏 | 144.4 ms | 144.6 ms | 是（1366×768） | 243（188） | 308.2 ms / 193.4 ms / 81 MB | 持续 **~62 fps 空转**（每 4 s 249–250 帧） | 退回 `maximized@[1280,570]`（6 帧） |
| Firefox 720p-100% F5 | 68.0 ms | 68.0 ms | 是（1366×768） | 247（188） | 166.4 ms / 152.6 ms / 90 MB | 持续 **~62 fps 空转**（每 4 s 249 帧） | 退回 `maximized@[1280,570]`（5 帧） |

**现象定性（死锁 vs 极慢阻塞）**：
- **不是死锁，是极慢阻塞 + 命令环积压**：在 4K 150% 最大化窗口下，`slideshow-next-ArrowRight` 期间进程主线程 99.9%（3,548 ms）卡在 `glTexImage2D → h5_wait` 等待 GPU 命令环消费（`slideshow-next-click` 同样卡在 `glTexImage2D` 2,989 ms），但 `swaps` 仍在以 6–14 fps 缓慢推进；约 7–15 秒积压排空后输入才会被处理。因此用户按翻页或 `Escape` 时界面长期无反应，表现为“进全屏后卡住”。
- **关于“点下一页才进全屏”的成因推断**：工作站 20 页测试文稿上改前实测的 `press → set_fullscreen` 全都 ≤ 182.1 ms，并未在工作站上直接复现超过 1 s 错过手势窗的情况。因此“首帧耗时超过 `GESTURE_MS = 1000 ms` 导致 `PageScreen.want()` 错过即时窗口、推迟到下一次点按（点下一页）才经 `gesture() → grant()` 进全屏”属于对更重幻灯片或低配设备的合理推断（工作站 16 核高分剖析下放映启动整段 `wasmActive` 已达 1,629 ms、CPU 1,922 ms）。为同时兜住“首帧先光栅化拖慢 `set_fullscreen`”与“复杂文稿下响应仍可能超过 1 s”两种可能，修复采取双路保护：① WALI 放映首帧先推迟 `frames::prepare()` 立即刷出 `set_fullscreen`；② `PageScreen.want()` 在屏幕保有焦点（`this.focused()`）的前提下以浏览器瞬时激活 `navigator.userActivation.isActive`（上限 5 s）判定手势窗口（第二段已补上 `this.focused()` 约束）。

### 2.3 留存截图说明

改前与改后的完整截图集保存在工作站 `w77-deck-perf/out/screenshots/`，其中关键对比组包括：
- **Chromium 4K-150% 改前**：`before-v2-chromium-4k-150-01-editor.png`（2,399,990 B，编辑态）→ `02-show-toolbar.png`（234,922 B，第 1 页全屏）→ `03-toolbar-click.png` / `ArrowRight.png` / `Space.png`（216,890 B）→ `04-esc-toolbar.png`（**216,890 B，与放映页逐字节同大小，Esc 未退出全屏**）。
- **Chromium 4K-150% 改后**：`after-chromium-4k-150-01-editor.png`（2,400,276 B）→ `02-show-toolbar.png`（228,073 B）→ `03-toolbar-click.png` / `ArrowRight.png` / `Space.png`（215,212 / 216,890 B，逐页切换正常）→ `04-esc-toolbar.png`（**2,378,437 B，立即回到编辑态完整界面**）。
- **Firefox 与 720p 对照、三应用对照**：`{before,after}-{chromium,firefox}-{4k-150,720p-100}-*.png`、`cmp-{before,after}-{chromium,firefox}-{4k-150,720p-100}-{deckcraft,gridcraft,wordcraft}.png`。

---

## 3. 剖析方法与热点表

### 3.1 带 Rust 函数名的 CPU Profile 做法

1. 默认 `prepare-wasm.mjs` 会剥离自定义段（含 `name` 段）。剖析时先用 `prepare-wasm.mjs` 生成改写产物，再从带符号的链接产物（`deckcraft.wasm`）按函数索引表重映射并回填 `name` 自定义段（信号轮询仅在导入表尾部追加 2 个 `h5box.signal_*` 导入，所有定义函数索引统一 `+2`）。
2. 在 Chromium 4K-150%（3840×2160）下通过 CDP `Profiler.enable` / `Profiler.start` 同时采集主页面、进程主 Worker、全部子线程 Worker 的 V8 CPU Profile，并在 GPU Worker 与页面显示层同步记录每次 GL 调用、`glTexImage2D`/`glTexSubImage2D` 字节数、换帧计数、`gpuBusyMs` 与主线程 `pageCpu` / `layouts`。
3. 对 Wasm `name` 段做 Rust v0/legacy 符号反修饰（如 `rustfilt`），按阶段统计各函数自用时（self）与总用时（total）。

### 3.2 各场景剖析对照（Chromium 4K-150%，改前 v4 vs 改后）

| 场景 | 改前耗时 / 换帧 | 改后耗时 / 换帧 | 改前 Worker CPU (user+sys) | 改后 Worker CPU (user+sys) | 改前 GL 调用 / 纹理上传 | 改后 GL 调用 / 纹理上传 | 改前内存 / 线程 | 改后内存 / 线程 | 改后主线程 `pageCpu` / 布局 |
| --- | --- | --- | ---: | ---: | --- | --- | --- | --- | --- |
| `editor-hover` | 1,257 ms / 25 | 1,233 ms / 23 | 462.9 ms (388+75) | 528.8 ms (431+98) | 36,475 / 0 (0 MB) | 33,557 / 0 (0 MB) | 85.2 MB / 2 | 70.4 MB / 5 | 4.27 ms / 0 |
| `editor-thumb-click` | 1,908 ms / 32 | 1,909 ms / 31 | 1,001.5 ms (867+134) | 596.0 ms (560+36) | 46,702 / 7 (15.93 MB) | 45,306 / 7 (15.93 MB) | 85.2 MB / 2 | 70.4 MB / 5 | 2.11 ms / 0 |
| `editor-thumb-scroll` | 1,159 ms / 23 | 1,212 ms / 24 | 560.5 ms (449+111) | 455.2 ms (415+41) | 34,749 / 18 (2.43 MB) | 36,383 / 18 (2.43 MB) | 85.2 MB / 2 | 70.4 MB / 5 | 1.06 ms / 0 |
| `editor-typing-10chars` | 2,119 ms / 27 | 2,123 ms / 34 | **1,842.8 ms** (1,545+298) | **774.9 ms** (655+120) | 47,093 / 20 (54.95 MB) | 59,266 / 20 (54.95 MB) | 85.2 MB / 2 | 70.4 MB / 5 | 1.02 ms / 0 |
| `editor-drag-4k-max` | 2,041 ms / 18 | 2,043 ms / 19 | **1,391.5 ms** (1,101+290) | **361.8 ms** (321+41) | 34,028 / 17 (106.56 MB) | 35,781 / 8 (78.99 MB) | 88.4 MB / 2 | 78.6 MB / 5 | 4.38 ms / 0 |
| `slideshow-start`（橙色按钮，最大化） | 3,505 ms / 27 | 3,504 ms / 10 | **1,921.7 ms** (1,383+539) | **210.8 ms** (160+50) | 6,908 / 10 (168.88 MB) | 4,623 / 8 (117.63 MB) | 270.6 MB / 2 | 116.8 MB / 5 | 0.99 ms / 2 (0.46 ms) |
| `slideshow-idle-3s` | 3,004 ms / **22** | 3,001 ms / **0** | **191.6 ms** (100+92) | **0.0 ms** (0+0) | 2,928 / 0 | **0 / 0** | 270.6 MB / 2 | 116.8 MB / 5 | 1.07 ms / 0 |
| `slideshow-next-click` | 3,003 ms / 24 | 3,004 ms / 7 | **348.5 ms** (203+145) | **131.3 ms** (62+70) | 2,402 / 0（卡在环） | 723 / 1 (33.18 MB) | 270.6 MB / 2 | 116.8 MB / 5 | 1.09 ms / 0 |
| `slideshow-next-ArrowRight` | 3,005 ms / 22 | 3,004 ms / 5 | 10.1 ms（主线程全阻塞） | 73.8 ms (37+37) | 1,248 / 0（卡在环） | 269 / 1 (33.18 MB) | 270.6 MB / 3 | 116.8 MB / 5 | 0.00 ms / 0 |
| `slideshow-escape` | 2,506 ms / 7 | 2,504 ms / 4 | **689.1 ms** (601+88) | **194.3 ms** (139+55) | 5,087 / 5 (83.75 MB) | 4,766 / 4 (50.57 MB) | 270.6 MB / 2 | 116.8 MB / 5 | 2.10 ms / 2 (0.37 ms) |

注：主线程显示层在所有场景中 `pageCpu` 均为 `0.0–4.4 ms`（每帧 `< 0.2 ms`），`layouts` 仅窗口全屏切换时触发 2 次（合计 0.37–0.46 ms），确认瓶颈不在页面主线程或显示合成层。

### 3.3 改前 vs 改后进程 Worker Top 函数对照

| 热点类别 | 改前主要热点函数（`v4-demangled.txt`） | 改后主要热点函数（`after-analyzed.txt`） | 变化说明 |
| --- | --- | --- | --- |
| 光栅化与线程池 | `MultiThreadedDispatcher::record_finished_commands`（`typing` 472 ms、`drag` 323 ms、`thumb-click` 243 ms、`slideshow-start` 147 ms）；子线程 `WebAssembly.Instance`（每次建线程实例化 14–31 ms）+ `fearless_simd::Fallback` 标量路径（`opt-level=z` 编译） | `SingleThreadedDispatcher::bucket_and_rasterize<WasmSimd128, U8Kernel>`（5.0–5.5 ms）+ `Fine<WasmSimd128, U8Kernel>::paint_fill`（4.9–7.8 ms）；子线程 `Instance = 0.0 ms` | Wasm SIMD128 + `opt-level=3` + 停用 `vello_cpu` rayon 线程池 + `craft-host` 线程池复用；单张 4K 幻灯片光栅化从数百毫秒降至 ~13 ms，子线程零重复实例化 |
| 放映空转与全屏状态 | `slideshow-idle-3s`：`Paint_mesh` / `glBufferData`（316 ms）+ `SlideApp::raw_input_hook`（193 ms）+ `I18n::find`（15.9 ms）+ `Session::commands` / `CommandStates::position` | `slideshow-idle-3s`：**0 采样、0 ms、0 换帧** | 消除 `ShowTool::update` 无条件 `set_view` 后放映静止彻底零开销 |
| GL 环阻塞与大纹理克隆 | `slideshow-next-click`：`glTexImage2D → W(h5_wait)` **2,989 ms**；`slideshow-next-ArrowRight`：`glTexImage2D → W` **3,548 ms**；`slideshow-escape`：`glTexImage2D → enterWait` **1,827 ms**；`Vec<Color32>::clone` 16.7 ms | `slideshow-next-click`：纯计算 20 ms，`glTexImage2D` 等 88 ms（单次 33.18 MB 预取上传）；`slideshow-next-ArrowRight`：纯计算 12.8 ms；`slideshow-escape`：纯计算 124.9 ms，无积压 | 消除 33.2 MB `ColorImage::clone()` 与双倍缓存计费 + `eglSwapBuffers` 双缓冲背压，3–3.5 s 阻塞完全消失 |
| 像素格式转换 | `deckcraft_ui_egui::textures::to_color_image`（`slideshow-start` 31.9 ms、`drag` 27.3 ms、`typing` 16.9 ms） | `to_color_image`（`slideshow-start` 13.1 ms、`drag` 6.5 ms） | `!grayscale` 走 `ColorImage::from_rgba_premultiplied` 整块拷贝 |

---

## 4. 根因汇总

### 问题 ①（编辑态比“文档”“表格”卡）
1. **CPU 光栅化未用 SIMD 且处于 `opt-level=z` 下的多线程 rayon 风暴**：`deckcraft.env` 原按通用 `opt-level=z` 未带 `+simd128` 编译，且未对 `crates/render` 等排除 `cfg(target_arch = "wasm32")` 以外的多线程分支，导致 `vello_cpu/multithreading` 在 `wasm32-wali-linux-musl` 上启用。每次渲染幻灯片或缩略图都会通过 `rayon` 派发并新建/唤醒 Worker 线程（每个 WALI 线程对应浏览器 Web Worker + `WebAssembly.Instance` 初始化开销 15–30 ms），而每个子线程实际跑在无 SIMD、体积优化的 `fearless_simd::Fallback` 上。
2. **`craft-host` 后台任务未复用线程**：`ThreadJobs::spawn` 对每个缩略图/预取任务 `std::thread::spawn` 新建一次性线程，在 WALI 上直接放大为持续的 Worker 建毁与 Wasm 实例化开销。
3. **每帧重复构建全量命令表与拖动重绘缩略图**：`SlideApp::raw_input_hook` / UI 每帧重建约 100 条命令的 `CommandStates` 并反复查 `I18n`；拖动形状期间 `DeckThumbs` 随文档版本变化每帧触发左侧缩略图重绘与 `glTexImage2D`（`editor-drag-4k-max` 改前 17 次纹理上传 106.56 MB）。
4. **像素转换开销**：`textures::to_color_image` 在非灰度模式下仍逐像素转换而非整块预乘构造。

### 问题 ②（点“下一页”才进全屏，随后卡住）
1. **首帧先光栅化再刷全屏 + 1 s 手势窗过短**：放映首帧进入 `PageKind::Presentation` 时先执行 `frames::prepare()` 同步光栅化当前页，阻塞至本帧 `eframe` 末尾才把 `ViewportCommand::Fullscreen(true)` 刷到 Wayland；同时 `src/display/page.ts` 固定 `GESTURE_MS = 1000`。一旦首帧光栅化 + 线程创建超过 1 s，`PageScreen.want()` 错过即时窗口，把全屏推迟到用户下一次按下（点“下一页”）。
2. **`ShowTool::update` 无限 60 FPS 空转**：`crates/ui-egui/src/show/tool.rs` 每帧无条件调用 `cx.set_view(self.show.view)`，在 `craft-ui-canvas` 中无条件触发重绘，使放映界面静止时仍以 60 fps 持续提交帧。
3. **4K 幻灯片缓存双倍计费 + 33.2 MB 冗余克隆**：`show/frames.rs` 在无演讲者视图（`!show.presenter`）时也克隆整份 3840×2160 RGBA 图像（33.2 MB），并在 `TextureStoreOptions::pages()`（128 MiB 上限）同时计入纹理与源图两份内存（66.4 MB/张），导致 4K 下最多缓存 1 张幻灯片，翻页与预取互相淘汰、持续重光栅化与上传。
4. **GLES 换帧缺少 GPU 背压**：`tools/toolchain/gles/egl.c` 的 `eglSwapBuffers` 只等 Wayland 帧回调（16.7 ms 节拍），不等 GPU Worker 消费完上一帧的命令环。当 60 FPS 空转叠加 33.2 MB `glTexImage2D` 慢消费时，命令环迅速塞满并积累多帧大纹理，主线程在 `glTexImage2D → h5_wait` 连续阻塞 3–14 s，无法及时处理后续翻页和 `Escape`。

---

## 5. 修复方案与 `GESTURE_MS` 决策

### 5.1 工具链 GLES 背压（`d92c9914`）
- `tools/toolchain/gles/h5ring.h`、`ring.c`：新增 `h5_pos()`（返回本线程命令环当前写位置）与 `h5_wait_tail(uint32_t pos)`（自旋 + futex 等待 GPU Worker 将 `H5_W_TAIL` 推进至 `pos`）。已核对 `src/gpu/session.ts` 每次执行 `h5Swap` 后均调用 `r.done()` 并 `Atomics.notify(TAIL)`，不会死等。
- `tools/toolchain/gles/egl.c`：`struct surface` 记录 `swap_thread`、`prev_swap`、`has_prev_swap`；在 `s->interval > 0` 且同线程存在上一帧未消费记录时，`eglSwapBuffers` 先 `h5_wait_tail(s->prev_swap)` 再写入本帧 `h5Swap`，将命令环严格限制在双缓冲（至多 1 帧在途）；`eglMakeCurrent` 解绑时清零标志。`interval == 0` 路径零等待。

### 5.2 页面全屏/指针锁手势窗口与三浏览器实测（`8f6865c2`）
- **为什么需要改**：即使修掉放映首帧阻塞（降至 76 ms），复杂大型幻灯片或低性能设备仍可能耗时略超 1 s；而三大浏览器自身的瞬时用户激活（`navigator.userActivation.isActive`）实测均为 ~5 s。
- **三浏览器实测**（`out/gesture-3browsers.json`，在页面点击后分别延迟 100 / 1,100 / 2,000 / 3,500 / 4,800 / 5,500 ms 检查 `navigator.userActivation.isActive` 并调用 `requestFullscreen()`）：

| 延迟（ms） | Chromium 153.0.8010.12 | Firefox 155.0 | WebKit 26.6 |
| ---: | --- | --- | --- |
| 100 | `isActive=true`，成功 | `isActive=true`，成功 | `isActive=true`，成功 |
| 1,100 | `isActive=true`，成功 | `isActive=true`，成功 | `isActive=true`，成功 |
| 2,000 | `isActive=true`，成功 | `isActive=true`，成功 | `isActive=true`，成功 |
| 3,500 | `isActive=true`，成功 | `isActive=true`，成功 | `isActive=true`，成功 |
| 4,800 | `isActive=true`，成功 | `isActive=true`，成功 | `isActive=true`，成功 |
| 5,500 | `isActive=false`，拒绝（`Permissions check failed`） | `isActive=false`，拒绝（`Fullscreen request denied`） | `isActive=false`，拒绝（`Cannot request fullscreen without transient activation.`） |

- **改动**：`src/display/page.ts` 保留 `GESTURE_MS = 1000` 作为无 `navigator.userActivation` 环境的回退，新增 `ACTIVATION_MS = 5000` 并导出纯函数 `withinGesture(pressed, now, activation)`：当 `navigator.userActivation` 存在时，以 `now - pressed < 5000 && activation.isActive !== false` 判定（保留 `this.pressed` 确保只有用户在屏幕上的按下可触发，页面别处点击不会误触发）。补充单元测试 `tests/unit/display-page.test.ts`（22/22 通过）并在 `docs/display.md` “指针锁、全屏与键盘锁”一节写明。

### 5.3 DeckCraft 补丁与构建配置（`1f5a97e5`）
- `tools/toolchain/rust/craft/deckcraft.env`：
  - `CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS` 启用 `-C target-feature=+simd128`；
  - `CRAFT_SKIP_BROWSER_CFG` 加入 `crates/render/Cargo.toml`、`crates/render/src/renderer.rs`、`crates/ui-egui/src/canvas/picture.rs`、`crates/ui-egui/src/show/render.rs`，使 WALI 上 `vello_cpu` 关闭 `multithreading`；
  - 登记工作区补丁 `deckcraft-perf.patch` 与 vendor 补丁 `craft-host-0.1.0=../patches/deckcraft-craft-host-pool.patch`（均 `--fuzz=0`）。
- `tools/toolchain/rust/patches/deckcraft-craft-host-pool.patch`（147 行）：WALI 下 `ThreadJobs::spawn` 改为复用常驻工作线程池（保留 `KEEP_WARM = 4`、`IDLE_TIMEOUT = 30 s`，按 `idle >= queue.len()` 避免并发竞态漏建线程），`QueueOptions::default_lanes()` 在 WALI 设为 `2`。
- `tools/toolchain/rust/patches/deckcraft-perf.patch`（415 行）：
  - `Cargo.toml`：`[profile.release.package.{vello_cpu,vello_common,fearless_simd}] opt-level = 3`；
  - `crates/ui-egui/src/show/tool.rs`：`if self.show.view != space.view { cx.set_view(self.show.view); }`；
  - `crates/ui-egui/src/show.rs`、`show/ui.rs`：新增 `Show::first_frame`，WALI 上放映首帧且尚未 `WindowState::Fullscreen` 时延后一帧执行 `frames::prepare()`（配 50 ms 保底重绘），确保 `SetFullscreen(true)` 立即刷出；
  - `crates/ui-egui/src/show/frames.rs`：非测试且无演讲者视图（`!retain_source`）时走 `put_picture` 跳过 33.2 MB `ColorImage::clone()` 与双倍计费（128 MiB 缓存可同时保留 3 张 4K 幻灯片）；WALI 上缓存未命中渲染后延迟 0.12 s 再触发后台预取（`prefetch_at`）；多道后台队列下预取提交不再额外 `ctx.request_repaint()`；
  - `crates/ui-egui/src/textures.rs`：`!grayscale` 直接 `ColorImage::from_rgba_premultiplied([w, h], &img.pixels)`；
  - `crates/ui-egui/src/lib.rs`、`app.rs`、`app/catalog.rs`：按 `command_states_key(app)` 缓存 `Tracked<CommandStates>`；
  - `crates/ui-egui/src/panels/thumbs.rs`：`app.session.tool.dragging()` 期间经 `thumb_doc(...)` 冻结缩略图文档快照，松手即刷新。

---

## 6. 改前改后对照数据

### 6.1 放映对照（两种尺寸 × 两个浏览器）

| 浏览器 / 视口 / 触发 | 状态 | `press → set_fullscreen` | `press → reqFs` | 放映 4 s 换帧（1–4 s） | 4 s CPU / GPU 忙 | 内存 | 翻页首帧延迟（`click` / `→` / `Space`） | 翻页 4 s 换帧（`click` / `→` / `Space`） | `Escape` 退出 |
| --- | --- | ---: | ---: | ---: | --- | ---: | --- | --- | --- |
| Chromium 4K-150% 工具栏 | 改前 | 182.1 ms | 182.4 ms | 39（25） | 1,108.9 / 77.8 ms | 295 MB | 131.3 / −9.6 / 133.4 ms（阻塞 3–7.6 s） | 35 / 55 / 33 | **卡死在全屏**（207 帧） |
| Chromium 4K-150% 工具栏 | **改后** | **75.8 ms** | **76.2 ms** | **12（2）** | **148.4 / 40.8 ms** | **117 MB** | **−3.3 / 5.3 / 4.0 ms**（注 1） | **10 / 5 / 4** | **立即退出** → `normal@[2160,1350]`（5 帧） |
| Chromium 4K-150% F5 | **改后** | **107.4 ms** | **107.5 ms** | **8（1）** | **131.9 / 42.4 ms** | **117 MB** | **3.1 / 3.5 / 2.9 ms** | **7 / 5 / 4** | **立即退出** → `normal@[2160,1350]`（6 帧） |
| Chromium 720p-100% 工具栏 | 改前 | 121.2 ms | 121.4 ms | 239（187） | 408.4 / 108.6 ms | 93 MB | 12.6 / 13.8 / −2.2 ms | 250 / 249 / 248 | 退出（7 帧） |
| Chromium 720p-100% 工具栏 | **改后** | **78.4 ms** | **78.7 ms** | **16（1）** | **122.6 / 15.6 ms** | **61 MB** | **5.3 / 6.1 / 4.6 ms** | **19 / 4 / 4** | 退出 → `maximized@[1280,570]`（6 帧） |
| Chromium 720p-100% F5 | 改前 | 28.3 ms | 28.4 ms | 249（187） | 20.3 / 87.5 ms | 94 MB | −1.7 / −1.6 / −1.6 ms（空转） | 248 / 248 / 248 | 退出（7 帧） |
| Chromium 720p-100% F5 | **改后** | **41.8 ms** | **41.9 ms** | **9（1）** | **71.8 / 6.8 ms** | **61 MB** | **3.6 / 4.2 / 2.9 ms** | **5 / 3 / 4** | 退出 → `maximized@[1280,570]`（6 帧） |
| Firefox 4K-150% 工具栏 | 改前 | 144.5 ms | 144.7 ms | 238（188） | 767.1 / 232.9 ms | 126 MB | 11.4 / 9.2 / 9.3 ms | 250 / 249 / 249 | 退出（5 帧） |
| Firefox 4K-150% 工具栏 | **改后** | **86.2 ms** | **86.4 ms** | **14（1）** | **143.5 / 80.5 ms** | **86 MB** | **9.4 / 6.1 / 6.1 ms** | **19 / 4 / 4** | 退出 → `normal@[1017,560]`（5 帧） |
| Firefox 4K-150% F5 | 改前 | 53.6 ms | 53.7 ms | 248（188） | 155.0 / 172.8 ms | 126 MB | 9.9 / 9.0 / 9.6 ms | 251 / 249 / 249 | 退出（6 帧） |
| Firefox 4K-150% F5 | **改后** | **36.7 ms** | **36.7 ms** | **8（1）** | **81.5 / 47.2 ms** | **86 MB** | **13.8 / 3.9 / 4.4 ms** | **6 / 3 / 4** | 退出 → `normal@[1017,560]`（6 帧） |
| Firefox 720p-100% 工具栏 | 改前 | 144.4 ms | 144.6 ms | 243（188） | 308.2 / 193.4 ms | 81 MB | 6.5 / 4.2 / 3.1 ms | 249 / 249 / 250 | 退出（6 帧） |
| Firefox 720p-100% 工具栏 | **改后** | **66.3 ms** | **66.5 ms** | **17（1）** | **122.0 / 35.1 ms** | **65 MB** | **8.6 / 6.1 / 4.7 ms** | **21 / 4 / 4** | 退出 → `maximized@[1280,570]`（8 帧） |
| Firefox 720p-100% F5 | 改前 | 68.0 ms | 68.0 ms | 247（188） | 166.4 / 152.6 ms | 90 MB | 6.5 / 5.8 / 5.6 ms | 249 / 249 / 249 | 退出（5 帧） |
| Firefox 720p-100% F5 | **改后** | **49.2 ms** | **49.2 ms** | **9（1）** | **81.5 / 16.6 ms** | **65 MB** | **6.7 / 5.0 / 3.9 ms** | **6 / 3 / 4** | 退出 → `maximized@[1280,570]`（6 帧） |

注 1：1–4 s 内的 1 次换帧为放映 2.5 s 自动隐藏鼠标光标的一次性定时器（此后的 `slideshow-idle-3s` 为严格 **0 换帧、0 ms CPU**）；3840×2160 下翻一页（预取命中）从按下到首帧交换 **2.9–5.3 ms**，GPU 忙 **1.8–18.1 ms**（含下一页 33.18 MB 后台预取纹理上传）。工具栏模式中 `click` 前出现的一次负值 `−3.3 ms` 是鼠标移动到中心触发的悬浮条帧恰好落在点击前 3.3 ms。

### 6.2 三应用编辑态对照（演示 vs 表格 vs 文档）

每格记为 `中位 / p95 延迟（ms），平均换帧，每帧 Worker CPU / 每次操作 Worker CPU（ms）`。

#### Chromium 4K-150% 最大化（3840×2055）

| 应用 | 掠过工具栏 | 滚动缩略图/文档 | 点击切页 | 文本框打字 | 拖动形状 |
| --- | --- | --- | --- | --- | --- |
| 演示（改前） | 12.9 / 13.6，5.4 帧，14.8 / 79.7 | 12.3 / 13.2，8.9 帧，13.5 / 120.0 | 11.6 / 11.9，8.8 帧，30.5 / 268.2 | 15.8 / 16.6，4.0 帧，90.0 / **360.0** | 12.0 / 13.0，3.8 帧，79.8 / **305.9** |
| **演示（改后）** | **10.9 / 11.4**，5.3 帧，15.4 / 81.3 | **10.8 / 11.4**，8.9 帧，15.1 / 134.9 | **10.6 / 11.4**，8.8 帧，**16.0 / 141.1** | **12.4 / 13.1**，4.0 帧，**23.9 / 95.6** | **10.9 / 11.5**，**3.0 帧**，**24.6 / 73.9** |
| 表格（改后对照） | 6.4 / 121.2，3.6 帧，6.7 / 24.2 | 6.0 / 6.3，6.4 帧，3.9 / 24.7 | 6.3 / 120.4，4.7 帧，4.8 / 22.4 | 6.5 / 120.0，3.1 帧，6.8 / 21.2 | 6.4 / 117.2，3.0 帧，5.9 / 17.7 |
| 文档（改后对照） | 13.5 / 14.3，5.7 帧，23.2 / 131.7 | 13.1 / 13.7，7.3 帧，22.1 / 160.2 | 11.8 / 12.1，3.7 帧，20.6 / 76.3 | 44.8 / 176.9，3.9 帧，287.0 / 1,109.7 | 12.0 / 13.2，3.0 帧，18.0 / 54.1 |

#### Chromium 4K-150% 正常窗口（1920×1200）

| 应用 | 掠过工具栏 | 滚动 | 切页 | 打字 | 拖动 |
| --- | --- | --- | --- | --- | --- |
| 演示（改前） | 13.9 / 15.6，5.7 帧，14.6 / 83.8 | 13.6 / 18.8，11.8 帧，15.5 / 184.0 | 11.6 / 12.6，8.1 帧，20.4 / 165.1 | 13.7 / 14.4，3.9 帧，38.4 / **151.2** | 12.0 / 13.3，4.0 帧，39.7 / **158.9** |
| **演示（改后）** | **12.2 / 13.3**，6.0 帧，14.1 / 84.9 | **11.0 / 12.9**，12.9 帧，13.1 / 169.4 | **10.5 / 10.7**，8.4 帧，**14.4 / 121.3** | **11.4 / 12.3**，3.9 帧，**17.8 / 70.2** | **10.4 / 11.0**，**3.0 帧**，**16.0 / 48.1** |
| 表格（改后对照） | 5.3 / 7.1，3.0 帧，5.7 / 17.2 | 4.9 / 5.2，9.0 帧，5.9 / 53.4 | 4.7 / 4.8，7.9 帧，5.1 / 40.2 | 4.9 / 5.4，3.0 帧，4.1 / 12.4 | 4.6 / 4.8，3.0 帧，3.2 / 9.5 |
| 文档（改后对照） | 15.1 / 16.6，3.0 帧，17.7 / 53.0 | 13.8 / 14.5，9.0 帧，18.6 / 167.8 | 13.1 / 13.4，3.0 帧，14.6 / 43.9 | 13.3 / 14.4，3.0 帧，16.1 / 48.4 | 31.0 / 31.7，2.2 帧，34.1 / 73.9 |

#### Chromium 720p-100% 正常（960×560）与最大化（1280×650）

| 窗口 / 应用 | 掠过工具栏 | 滚动 | 切页 | 打字 | 拖动 |
| --- | --- | --- | --- | --- | --- |
| 正常 / 演示（改前） | 13.2 / 18.4，4.8 帧，11.7 / 56.2 | 12.2 / 16.5，14.8 帧，10.9 / 161.4 | 11.0 / 11.9，8.3 帧，10.6 / 88.1 | 12.9 / 14.1，3.9 帧，25.7 / **101.2** | 11.0 / 11.6，4.0 帧，21.8 / **87.2** |
| **正常 / 演示（改后）** | **12.0 / 18.0**，4.8 帧，11.8 / 56.6 | **10.8 / 12.6**，15.0 帧，10.7 / 160.2 | **10.0 / 11.2**，8.1 帧，11.3 / 91.2 | **11.2 / 13.0**，3.9 帧，**12.2 / 48.0** | 11.4 / 13.8，**3.0 帧**，**13.3 / 39.9** |
| 正常 / 表格（改后） | 4.8 / 6.6，3.0 帧，2.3 / 6.8 | 4.8 / 5.1，16.0 帧，0.0 / 0.0 | 4.1 / 4.6，12.0 帧，0.1 / 1.0 | 4.5 / 5.0，3.0 帧，0.5 / 1.4 | 5.2 / 5.5，3.0 帧，2.8 / 8.5 |
| 正常 / 文档（改后） | 14.3 / 20.0，3.0 帧，16.1 / 48.3 | 13.5 / 14.7，13.7 帧，15.0 / 204.7 | 12.3 / 12.9，3.0 帧，13.2 / 39.5 | 12.3 / 16.0，3.0 帧，12.7 / 38.1 | 11.3 / 11.7，3.0 帧，12.4 / 37.2 |
| 最大化 / 演示（改前） | 11.3 / 13.9，7.1 帧，10.4 / 74.1 | 11.4 / 11.9，15.1 帧，10.9 / 163.7 | 10.5 / 11.1，9.3 帧，12.3 / 114.7 | 12.8 / 14.0，4.0 帧，24.9 / **99.5** | 10.9 / 11.5，4.0 帧，26.5 / **106.0** |
| **最大化 / 演示（改后）** | **10.7 / 14.6**，7.4 帧，11.9 / 88.2 | **10.4 / 10.9**，15.2 帧，11.1 / 167.8 | **10.0 / 10.6**，9.3 帧，12.0 / 112.0 | **11.5 / 12.6**，4.0 帧，**12.4 / 49.5** | **10.4 / 11.1**，**3.0 帧**，**12.5 / 37.5** |
| 最大化 / 表格（改后） | 4.4 / 5.7，3.0 帧，1.7 / 5.0 | 4.5 / 4.7，15.1 帧，1.2 / 18.8 | 4.2 / 4.4，11.7 帧，0.6 / 7.2 | 4.6 / 5.5，3.0 帧，1.6 / 4.9 | 4.7 / 6.1，3.0 帧，2.3 / 6.8 |
| 最大化 / 文档（改后） | 12.3 / 14.6，7.2 帧，13.3 / 95.9 | 12.4 / 14.7，14.5 帧，14.9 / 216.4 | 12.3 / 12.8，4.5 帧，16.5 / 74.1 | 49.7 / 51.3，5.8 帧，85.7 / 497.0 | 32.2 / 33.6，2.1 帧，35.6 / 74.1 |

#### Firefox 4K-150% 最大化（2560×1370）与 720p-100% 最大化（1280×650）

| 视口 / 应用 | 掠过工具栏 | 滚动 | 切页 | 打字 | 拖动 |
| --- | --- | --- | --- | --- | --- |
| 4K 最大化 / 演示（改前） | 15.6 / 19.5，4.9 帧，14.4 / 70.1 | 15.9 / 18.2，11.3 帧，14.9 / 169.4 | 15.0 / 16.7，8.0 帧，27.6 / **220.5** | 18.3 / 20.3，4.0 帧，41.7 / **166.8** | 15.3 / 16.3，4.0 帧，36.5 / **145.8** |
| **4K 最大化 / 演示（改后）** | **15.3 / 16.6**，5.0 帧，15.8 / 78.8 | **15.4 / 16.4**，11.3 帧，16.4 / 184.6 | 15.1 / 17.0，7.7 帧，**16.8 / 129.3** | **17.7 / 18.6**，4.0 帧，**19.2 / 76.6** | 15.6 / 19.4，**3.0 帧**，**19.9 / 59.7** |
| 4K 最大化 / 表格（改后） | 10.3 / 12.5，3.0 帧，3.3 / 9.9 | 8.9 / 10.2，14.8 帧，4.2 / 61.9 | 9.8 / 10.2，11.8 帧，5.9 / 70.0 | 9.7 / 10.1，3.0 帧，2.8 / 8.4 | 9.8 / 12.7，3.0 帧，1.4 / 4.3 |
| 4K 最大化 / 文档（改后） | 16.4 / 18.0，4.7 帧，16.6 / 78.4 | 16.6 / 21.8，10.3 帧，16.2 / 167.0 | 16.6 / 16.9，3.7 帧，18.7 / 69.0 | 61.7 / 80.3，4.3 帧，246.2 / 1,050.6 | 16.7 / 17.0，3.0 帧，16.6 / 49.9 |
| 720p 最大化 / 演示（改前） | 14.9 / 21.5，6.3 帧，11.6 / 72.4 | 15.0 / 15.6，14.5 帧，12.6 / 182.4 | 14.7 / 15.3，9.4 帧，16.4 / **154.5** | 16.4 / 17.2，4.0 帧，28.8 / **115.1** | 15.0 / 16.8，4.0 帧，30.6 / **122.5** |
| **720p 最大化 / 演示（改后）** | **14.3 / 16.6**，7.1 帧，12.4 / 87.9 | **14.5 / 15.2**，14.7 帧，13.0 / 190.4 | **13.5 / 13.9**，8.9 帧，**13.2 / 117.8** | **15.3 / 16.0**，4.0 帧，**16.1 / 64.3** | **14.5 / 15.0**，**3.0 帧**，**13.5 / 40.5** |
| 720p 最大化 / 表格（改后） | 9.0 / 9.7，3.0 帧，0.9 / 2.8 | 6.7 / 7.8，15.3 帧，0.3 / 5.1 | 6.8 / 7.2，12.0 帧，0.3 / 3.0 | 8.6 / 9.0，3.0 帧，0.7 / 2.0 | 8.7 / 10.6，3.0 帧，1.4 / 4.3 |
| 720p 最大化 / 文档（改后） | 15.6 / 20.9，6.7 帧，15.2 / 101.6 | 15.8 / 18.2，14.4 帧，16.3 / 234.5 | 16.0 / 17.8，4.3 帧，21.3 / 91.6 | 59.4 / 71.2，4.6 帧，114.1 / 524.8 | 37.9 / 41.0，2.1 帧，37.3 / 77.8 |

（Firefox 4K 正常与 720p 正常表现趋势完全一致：打字 CPU/op `127.7 → 71.3 ms`、`103.6 → 62.8 ms`；拖动 CPU/op `147.3 → 43.9 ms`、`105.9 → 39.7 ms`，详见 `w77-deck-perf/out/before-after-summary.txt`。）

### 6.3 热路径不拖慢别处（`docs/display.md` “数字”对照）

本次对显示层仅修改 `src/display/page.ts` 的 `withinGesture()`（非渲染/输入热路径），对 GPU 客户端仅修改 `tools/toolchain/gles/{h5ring.h,ring.c,egl.c}`（`src/gpu/` 零修改）。按 `tests/e2e/display-bench.mjs`（`--only "^(page|gl)$"`）交替对比改前（`main` 的 `dist/screen.js` + 底包 `gles2-demo.wasm`）与改后（`task/deck-perf` 的 `dist/screen.js` + 新 `egl.c` 重编的 `gles2-demo.wasm`）：

| 项 | Chromium 改前（2 轮） | Chromium 改后（2 轮） | Firefox 改前（1 轮） | Firefox 改后（1 轮） |
| --- | --- | --- | --- | --- |
| `page` 1280×800 120 帧 fps | 60 / 60 fps | **60 / 61 fps** | 60 fps | **60 fps** |
| `page` 转换（BGRA→RGBA）/ `putImageData` | 0.9–1.0 / 0.3 ms | **0.9 / 0.2–0.3 ms** | 0.8 / 0.2 ms | **0.8 / 0.2 ms** |
| `page` `attach()` / 首帧 | 10–12 / 19–24 ms | **10–12 / 20–21 ms** | 23 / 42 ms | **17 / 34 ms** |
| `gl` 20k `glUniform4f` put / 200k end-to-end | 16.2–16.5 / 48.6–50.7 ns | **16.2–18.8 / 46.4–50.6 ns** | 16.0 / 72.5 ns | **17.0 / 81.1 ns** |
| `gl` 120 帧 interval 0（median / p95） | 0.02 / 0.07–0.10 ms | **0.02 / 0.07–0.10 ms** | 0.14 / 0.26 ms | **0.16 / 0.26 ms** |
| `gl` 120 帧 interval 1（mean / median / p95） | 16.40–16.53 / 16.65–16.66 / 16.96–16.97 ms | **16.42–16.52 / 16.66–16.67 / 16.88–16.90 ms** | 16.65 / 16.94 / 17.36 ms | **16.57 / 16.86 / 17.40 ms** |
| `gl` `key-to-frame`（page / program） | 66 / 16.59–16.75 ms | **66 / 16.60–16.61 ms** | 49 / 16.88 ms | **51 / 16.86 ms** |
| `sdl3-gl-demo` 180 帧 GL（median / p95 / cpu） | 16.67 / 16.96–16.97 ms / 0.00–0.01 | **16.67 / 16.92–16.94 ms / 0.00** | 16.76 / 17.40 ms / 0.00 | **16.84 / 17.40 ms / 0.11** |

- `90-display-page.mjs` 与 `91-display-shell.mjs` 改前/改后在 Chromium（12/12，`attach` 均 8 ms）与 Firefox（10/10，`attach` 均 10 ms）全部通过且耗时无退化。（注：`display-bench.mjs` 的 `shell` 基准因主干已有窗口自适应最大化规则在改前基线上即触发 `window big not found`，未作为回归判据。）
- 产物增量：`dist/screen.js` `35,246 → 35,302 B`（+56 B；`gzip -9` `12,624 → 12,660 B`，+36 B），`dist/gpu.worker.js`（61,388 B / `gzip -9` 17,869 B）及其他 `dist/*.js` 逐字节不变；`pack-dist` 归档 2,138,587 B（远低于 2.5 MiB 上限）。

---

## 7. 新增端到端测试与改前败/改后过验证

在 `tests/e2e/steps/99-display-deckcraft.mjs` 新增步骤：
`DeckCraft slideshow enters fullscreen on F5, stays idle with 0 swaps, advances slides, and restores window on Escape`
（用 `ctl` 准备两页位置互不重叠的形状 → 点击画布中心并按 `F5` → 验证程序进全屏且页面进入浏览器全屏 → 验证放映静止时 GPU 换帧归零 → 按 `ArrowRight` 翻到第 2 页并校验画布像素变化与 `ctl` 页码推进 → 按 `Escape` 退出全屏并验证窗口恢复 `normal` 与原尺寸）。

| 浏览器 | 改前（`main` `screen.js` + `apps-sc3e2-deck`） | 改后（`task/deck-perf` + `apps-sc3e3-deck`） |
| --- | --- | --- |
| Chromium 153.0.8010.12 | **FAIL**（新步骤败于 `DeckCraft slideshow swaps settle to 0 while idle: false`，其余 5 步均过） | **PASS**（6/6 步全过，新步骤 10,032 ms，0 控制台错误） |
| Firefox 155.0 | **FAIL**（新步骤败于 `DeckCraft slideshow swaps settle to 0 while idle: false`，其余 5 步均过） | **PASS**（6/6 步全过，新步骤 10,243 ms，0 控制台错误） |
| WebKit 26.6（仅记录） | — | 无 Worker WebGL 2，按设计走单步 `exits with an EGL error`（`ok`，1,361 ms，0 控制台错误） |

---

## 8. 构建体积、新程序包与留存产物

### 8.1 `deckcraft.wasm` 体积对照（全项缩小）

工具链：`h5box-toolchain-rust:sc3`，16 核，全量编译 402 s；普通依赖 454 个（确认 `vello_cpu/multithreading` 已关）；`prepare-wasm.mjs`（不加 `-O`）耗时 11.19 s，峰值 RSS 947,172 KB，插信号检查 55,133 处循环（原 61,659），**0 个 `wali.SYS_fork` 导入、不过 Asyncify**（171 导入 = 169 `wali.*` + 2 `h5box.signal_*`）；`check-upstream-icons.py` 核对 18 个上游图标 0 命中、检出 `deckcraft-256.png`。

| 产物 | 原始字节数 | `gzip -n -9` | `brotli -q 11` | 导入数 / `SYS_fork` | sha256 |
| --- | ---: | ---: | ---: | :---: | --- |
| 改前 `deckcraft.wasm`（`apps-sc3e2-deck`，预处理后） | 42,788,803 | 16,629,775（注） | 10,950,687 | 171 / 否 | `ccf9afda2cfebac4cb9757f343938654b6e7ccb696e2cb674ea050785cb9a3cd` |
| 改后链接产物（`deckcraft.wasm`） | 56,456,124（原 58,546,668） | 18,192,345（未带 `-n`） | 11,855,718 | 169 / 否 | `4d028d4c52b86254212397d0a5da84be917d99408705a7ebc7aa90b7d9e98731` |
| **改后预处理产物（`deckcraft.prepared.wasm`）** | **40,670,513** | **16,175,348**（未带 `-n`） | **10,742,810** | 171 / 否 | `27250e7e3ee2e5fa8ad93e98b801bb9e975001860ffe611ba55c064a944dfec0` |
| **净变化（改后 − 改前）** | **−2,118,290（−4.95%）** | **−454,427（−2.73%）** | **−207,877（−1.90%）** | 0 | — |

> 注：第一轮原表误记 `16,629,795` 系对 19 字节文件名未加 `-n` 所致（`gzip -n -9` 实核为 `16,629,775`，与 `docs/toolchain-rust.md`、`docs/third-party-programs.md` 一致；第二段新包统一采用 `gzip -n -6` / `gzip -n -9`）。

**缩小原因**：关闭 `vello_cpu/multithreading` 剥离了 `rayon`/`rayon-core`/`crossbeam-deque` 与多线程分发代码，净缩减远超 `vello_cpu` `opt-level=3`、SIMD128 向量化与线程池补丁带来的增量。

### 8.2 新程序包 `w10/apps-sc3e3-deck.tgz`

- 底包：`w10/apps-sc3e2-deck.tgz`（177,477,306 字节），已验证以 `tar -xzpf` + `LC_ALL=C tar --sort=name --mtime=@0 -cf - . | gzip -n -6` **逐字节复现底包**；
- 仅替换 `deckcraft.wasm`（保持权限 `644`），连续打两次逐字节一致；与 `apps-sc3e2-deck.files.txt` 对比，145 个文件中仅 `deckcraft.wasm` 1 项变更；
- **产物**：
  - `w10/apps-sc3e3-deck.tgz`：**177,023,908 字节**（比底包小 453,398 字节），sha256：`c71bafc87cbc53f3b36ab62d50076a4c20bda1bdfb074fd1bf4c7198abc5da4c`
  - 配套：`w10/apps-sc3e3-deck.sha256`、`w10/apps-sc3e3-deck.files.txt`（未改动 `w10/` 内任何既有文件）。

### 8.3 工作站留存产物（均已登记 `w77-deck-perf/SHA256SUMS`）

- `w77-deck-perf/build-out/deckcraft/deckcraft.prepared.wasm`（40,670,513 B，`27250e7e...`）及 `deckcraft.wasm`（56,456,124 B，`4d028d4c...`）、`build.log`、`prepare-wasm.log`、`crates.txt`
- `w77-deck-perf/build-out/gles/gles2-demo.wasm`（151,278 B）
- `w77-deck-perf/out/`：全部改前/改后 JSON、剖析报告（`profiles/v4-demangled.txt`、`profiles/after-analyzed.txt`）、三浏览器手势实测（`gesture-3browsers.json`）、`display-bench` 对照日志（`dbench-*.log`）、E2E 改前败/改后过日志（`e2e-deckcraft-*.json`）与对比截图（`screenshots/`）
- `w77-deck-perf/SHA256SUMS`（22 项全部 `sha256sum -c` 通过）；大体积临时源码与构建目录（`build-src/`、`craft-libs-src/`、`slidecraft-src/`、`scratch/`）均已清理。

---

## 9. 回归测试结果

- **命令**：`H5BOX_APPS=.../w10/apps-sc3e3-deck.tgz ./regress.sh upload/src-w77-deck-perf.tar.gz <sha256> --plan-file upload/w77-deck-perf-plan.json`（基于 `task/deck-perf` 提交 `1f5a97e5` 与 `--since win/main` 计划，经 `with-lock.mjs` 排队，0–15 号核）
- **结果目录**：`w11-regress/results/w77-deck-perf-1206-192130`（总耗时 417 s）

| 道 | passed | failed | skipped | 耗时 | 结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| `typecheck` | 1 | 0 | 0 | 1.4 s | **ok** |
| `unit` | 114 | 0 | 0 | 6.6 s | **ok** |
| `integration` | 1 | 0 | 0 | 3.5 s | **ok** |
| `e2e:firefox`（46 个步骤文件，含新增放映步骤） | 242 | 0 | 92 | 196 s | **ok** |
| `e2e-noapps:chromium` | 3 | 0 | 27 | 1.2 s | **ok** |
| `e2e:chromium`（46 个步骤文件，含新增放映步骤） | 298 | 3 | 35 | 360 s | FAILED（详见下） |

- **`e2e:chromium` 3 条失败核查与单独复跑**（结果目录 `w11-regress/results/w77-deck-perf-rerun-1206-193358`，2 shards）：
  1. `99-display-pywebview.mjs`（`cross-site frame mode`）：**已知既有失败**（任务书已明确列出）。
  2. `99-display-webgpu.mjs`（`kill: the GPU worker is still there 10 s after`）：高并发下偶发超时，**复跑已 100% 通过**（且本任务零改动 WebGPU / `src/gpu/`）。
  3. `99-display-browser.mjs`（`browser tabs in the title bar (frame): timed out waiting for the keyboard back in the address bar`）：**主干既有失败**——同日未修改 `main`（`8d166a4`）的三次运行（`results/main-8d166a4-1206-164921`、`171633`、`172159`）均在同一断言失败；复跑中另一次偶发的 `unmodified playwright-cli` 在首轮整跑已通过，与本次改动（仅 `withinGesture`）无关。

---

## 10. 红线与合规核查

- 红线路径 `src/kernel/`、`src/runtime/`、`src/shared/`、`src/wasm/`、`tools/release/`、`.github/`：**0 修改**。
- 第一轮未改动 `AGENTS.md`、`README.md`、`NOTICE`、`docs/status.md`、`w10/` 既有包及其他工作目录（第二段按复审要求仅向 `AGENTS.md` “项目记忆”追加 1 条 GLES 换帧背压架构变动）。
- 全部改动、补丁、提交说明与本报告经关键词扫描，不含本地绝对路径、个人信息或无关标识。


---

## 第二段：复审整改与全量复测（`task/deck-perf-2`）

- **基底与分支**：基于 `win/main`（`41b65939`）开 `task/deck-perf-2`，原样无冲突叠入 `task/deck-perf` 的 4 个提交（`ffcbbccb`、`0323f5be`、`9fec6a03`、`a125d63b`），再叠加本轮整改提交。
- **新程序包**：`w10/apps-sc3e4-deck.tgz`（**177,018,325 字节**，sha256 `da2b8544caea79b2bdf2634f8f5403065a4d0fa2e57498c448ae160482ede0f0`，附 `.sha256`、`.files.txt`；较底包 `apps-sc3e2-deck.tgz` 仅替换 `deckcraft.wasm` 1 个文件）。

### 1. 三项必改与改前/改后证据

#### 必改 1：GLES 换帧背压 2 GiB 回绕与换环卡死修复（`3ce95041`）

- **改动**：
  - `tools/toolchain/gles/{h5ring.h,ring.c}`：每个命令环分配原子递增的 64 位代号 `h5_ring_id()`；`h5_wait_tail(uint64_t ring_id, uint32_t pos)` 换用无符号“已写未读”窗口判据 `tail_behind(tail, pos, next) = (uint32_t)(pos - tail) > 0 && (uint32_t)(pos - tail) <= (uint32_t)(next - tail)`，落在窗口外（含落后超 2 GiB 或超过 `next`）及环代号变更一律视为已读直接返回；每次读取 `H5_W_TAIL` 后即检查 `lost(r)`，防止 `loseRing()` 的 `0x40000000` 异或误导判断。
  - `tools/toolchain/gles/egl.c`：表面改为记录 `uint64_t swap_ring`（取代 `pthread_t swap_thread`）；`eglMakeCurrent` 绑定或解绑表面时清除 `has_prev_swap`；文件头注释与 `docs/gui.md`（约 532 行）写明交换间隔 1 时既等页面帧回调也等 GPU Worker 读过上一帧（至多 1 帧在途），间隔 0 都不等；`AGENTS.md` “项目记忆”追加东八时间戳条目。
- **改前复现 vs 改后验证**（`tools/toolchain/gles/ring-test.c` 编译为 `tests/programs/bin/gles-ring.wasm`，并在真实 h5box 内核中经 `tests/integration/gles-ring.test.ts` 运行）：
  - **改前**（`ffcbbccb` 编译为 `gles-ring-before.wasm`，2.5 s 超时）：
    - `window`：`signal=9`（2,523 ms，在 `window.behind-2gib-no-hang` 永久卡死）；
    - `ring-change`：先报 `FAIL ring-change.makecurrent-clears: has_prev_swap=1`，再在 `wait-old-ring-no-hang` 永久卡死（`signal=9`，2,501 ms）；
    - `multi-surface`：`signal=9`（2,502 ms，在 `multi.2gib.swap2-no-hang` 永久卡死）；
    - `lost`：通过（32 ms）。
  - **改后**（`tests/integration/gles-ring.test.ts` **5/5 通过**，总耗时 919 ms）：
    - `window`：通过（89 ms，含 `0xFFFFFE00 → 0x00000100` 跨 `2^32` 窗口内等待、落后超 2 GiB、超 `next` 均不卡）；
    - `ring-change`：通过（18 ms，线程退出后新线程获得新 `ring_id`、`eglMakeCurrent` 清 `has_prev_swap`、旧 `ring_id` 不等待）；
    - `multi-surface`：通过（93 ms，含 interval 1 背压、interval 0 不等、单表面跳越 >2 GiB、双表面交替 40 帧）；
    - `lost`：通过（30 ms，等待前与等待中 `mock_lose_ring` 均立即返回失败且 `EGL_CONTEXT_LOST`）；
    - `stress-wrap`：通过（325 ms，初值设 `0xFFFE0000` 跑 200 次双表面交替换帧跨过 `2^32` 回绕点，再设 `0x7FFE0000` 跑 100 次跨过 `2^31` 边界，0 协议错）。
  - 关联单测 `tests/unit/{wasm,gpu,regress}.test.ts` 113/113 通过。

#### 必改 2：手势窗口补屏幕焦点校验（`bfbc2540`）

- **改动**：`src/display/page.ts` 的 `want()` 照 `copy()` 加上 `this.focused() && withinGesture(...)`；同步改写 `docs/display.md`（约 771–776 行），明确焦点移到页面别处（如嵌入方输入框打字/点按续上整页瞬时激活）后不再当场放行全屏或指针锁，留待下次按下屏幕。
- **改前复现 vs 改后验证**（`tests/unit/display-page.test.ts` 新增 `attachScreen` 焦点移出用例）：
  - **改前**（`0323f5be:src/display/page.ts`）：`display-page.test.ts` 退出码 1（22 通过、**1 失败**：`refuses immediate fullscreen once focus moved elsewhere on the page after a screen press, and grants on the next screen press`）；
  - **改后**：`display-page.test.ts` + `wall-clock.test.ts` **25/25 通过**（0 失败）。

#### 必改 3：文档同步更新

- `docs/toolchain-rust.md`（DeckCraft 节）：补齐 `deckcraft-perf.patch` 与 `deckcraft-craft-host-pool.patch`（7 份工作区 + 10 份 vendor + 1 份翻译）、`+simd128` 浏览器最低版本（Chrome 91、Firefox 89、Safari 16.4）、`CRAFT_SKIP_BROWSER_CFG` 4 个文件、`opt-level=3` ABBA 实测与原因、常驻线程池及 4 Worker 内存代价、新体积/构建时间（414 s）/普通依赖数（454）/信号检查循环数（55,132）与新实测表（线程数更新为 起始 2 / 20 页编辑与放映 Chromium 5、Firefox 6）。
- `docs/browser-capabilities.md`（约 30、276 行）：SIMD128 同步补上 DeckCraft 及浏览器最低版本。
- `docs/third-party-programs.md`（约 955、969 行及新增 `apps-sc3e4-deck.tgz` 一节）：核对并写明 7 份工作区补丁 + 10 份 vendor 补丁 + 1 份翻译补丁，新增 `apps-sc3e4-deck.tgz` 字节、sha256、仅替换 `deckcraft.wasm` 的前后对照及默认包说明。

### 2. 六项复审建议的整改与实测证据

1. **放映 E2E 补齐用户路径（`6adff48c`，`tests/e2e/steps/99-display-deckcraft.mjs`）**：
   - 新增动态定位标题栏橙色“放映”主按钮点击启动、空格（0→1）/方向键（1→2）/点击（2→3）三类翻页像素与页码校验、`F5` 启动；断言按钮/F5 按下到 `requestFullscreen` 均 **< 1,000 ms**；`Escape` 退出连同原始 `x`、`y`、`width`、`height`、`state` 一并核对。
   - **改前实测（Chromium，`win/main` `screen.js` + `apps-sc3e2-deck`）**：**失败**（8/1/33，放映步败于 `DeckCraft slideshow swaps settle to 0 while idle: false`）。
   - **改后实测（`task/deck-perf-2` + `apps-sc3e4-deck`）**：**Chromium 9/0/33 通过**（放映步 11,857 ms）、**Firefox 9/0/33 通过**（放映步 11,950 ms）、WebKit 4/0/33（仅记录，按设计走无 Worker WebGL 2 分支）。
   - 注：发现上游 SlideCraft 行为——放映 `Canvas` 保留 `canvasView` 作用域，点击画布获得焦点后 `MomentaryCommands::Hand` 会拦截 `Space`；点击画布前按 `Space`、或用方向键/点击翻页均正常，已记入 `docs/toolchain-rust.md`。
2. **缩略图松手刷新（`49671dcc`，`deckcraft-perf.patch`）**：
   - 在 `crates/ui-egui/src/app.rs` `AppShell::show` 后检测 `!self.session.tool.dragging()` 且 `thumbs_drag_doc.take()` 取出过冻结快照且 `!Arc::ptr_eq(&saved, &s.doc)` 时补一次 `ctx.request_repaint()`。
   - **零后续输入实测**（拖动蓝色矩形后松手，不再发任何鼠标/键盘/ctl 事件，等 1.5 s）：
     - Chromium：缩略图区域变更 **5,325 px**（蓝色像素位移 **5,037 px**），松手后 5 次换帧即静止（`idleDelta1200ms = 0`）；
     - Firefox：缩略图区域变更 **5,325 px**（蓝色像素位移 **5,052 px**），松手后 5 次换帧即静止（`idleDelta1200ms = 0`）。
3. **`craft-host` 常驻线程池建线程失败丢弃与内存代价（`49671dcc`，`deckcraft-craft-host-pool.patch`）**：
   - 改为仅在 `state.idle > state.queue.len()` 时入队；否则直接把 `job` 移入 `Builder::spawn` 闭包，建线程失败立即同步 drop `job`（释放 `LaneGuard`）并回退 `state.threads`，避免 `JobQueue::finish(5s)` 干等；新增 `WorkerGuard` 防 panic 泄漏计数与 2 个单测（`craft-host` 宿主单测 **16/16 通过**，含 `failed_spawn_drops_job_immediately_and_does_not_stall_finish` 与 `idle_worker_is_reused_across_jobs`）。
   - **4 常驻 Worker 内存实测**（20 页 68,953 B `.pptx`，`sc3e4` 对比 `sc3e2`）：
     - Chromium：`sc3e4` 起始页（2 线程）线性内存 44.18 MiB / 渲染进程 PSS 369.3 MiB → 20 页编辑（5 线程，+3 常驻 Worker，12 Web Workers）线性内存 **55.19 MiB** / 渲染进程 PSS **471.1 MiB**（切页后 482.3 MiB，边际约 25–30 MiB PSS/Worker，4 常驻 Worker 约 100–120 MiB）；对比改前 `sc3e2`（2 活跃线程但因 rayon 残留 26–27 Web Workers）线性内存 69.85 MiB / PSS 596.5 MiB（切页后 652.1 MiB），整体反降 **−14.7 MiB 线性内存、−125 到 −170 MiB 宿主 PSS**。
     - Firefox：`sc3e4` 20 页编辑（6 线程，13 Web Workers）线性内存 **58.03 MiB** / 内容进程总 PSS **585.3 MiB**，对比 `sc3e2` 86.36 MiB / 675.5 MiB，降 **−28.3 MiB 线性内存、−90.2 MiB 宿主 PSS**。
4. **`retain_source` 去 `cfg!(test)` 旁路与过渡帧对齐（`49671dcc`，`deckcraft-perf.patch`）**：
   - `crates/ui-egui/src/show/frames.rs` 改为 `let retain_source = show.presenter;`，`prepare_transition` 亦按 `retain_source` 选择 `put_frame` / `put_picture`；更新 `the_prefetched_frame_is_the_frame_shown_on_entry` 显式设 `show.presenter = true` 并新增 `non_presenter_show_skips_cpu_source_retention_and_respects_retain_source_on_transitions` 覆盖非演讲者预取/过渡与演讲者过渡两路；宿主 `cargo test -p deckcraft-ui-egui --lib show::tests` **45/45 通过**。
5. **`opt-level=3` 单独 ABBA 对照量数（Chromium 4K-150%，保留该项）**：
   - 对比 `opt3`（`vello_cpu`/`vello_common`/`fearless_simd` 设 `opt-level=3`）与 `noopt3`（全量 `opt-level=z`），按 `opt3-r1 / noopt3-r1 / noopt3-r2 / opt3-r2` 交替跑两轮：
     - **体积差**：raw `40,582,107 → 40,670,936`（+88,829 B / +0.22%），`gzip -n -9` `16,156,635 → 16,173,930`（+17,295 B / +0.11%），`brotli -q 11` `10,735,240 → 10,742,665`（+7,425 B / +0.07%）。
     - **CPU 收益（两轮区间均不重叠）**：普通窗拖动 `workerMsPerFrame` `17.45 → 15.00 ms`（`[18.5, 16.4]` vs `[15.5, 14.5]`，**−14.0%**）；最大化 4K 拖动 `25.40 → 23.70 ms`（`[26.1, 24.7]` vs `[23.9, 23.5]`，**−6.7%**）；最大化 4K 切页 `17.95 → 16.90 ms`（`[18.4, 17.5]` vs `[17.3, 16.5]`，**−5.8%**）；4K 放映 F5 4 s CPU `168.8 → 155.2 ms`（`[164.8, 172.8]` vs `[150.9, 159.5]`，**−8.1%**）；4K 放映工具栏 4 s CPU `204.2 → 167.2 ms`（**−18.1%**）。
     - **原因与决策**：fat LTO 下 `opt-level=z` 会给函数贴 `minsize`/`optsize` 属性抑制循环展开与 SIMD 向量化；三个光栅化 crate 保留 `opt-level=3` 以 +7.3 KiB brotli 换 6%–18% 4K 渲染 CPU 降幅，明确划算，予以保留并写入 `docs/toolchain-rust.md`。
6. **报告与 `AGENTS.md` 清理**：
   - 删去非仓库脚本名与用户机器/个人信息描述，统一 `gzip -n -9`（改前 `16,629,775`），写明改前“超 1 s 错过手势”属推断及双路兜底机制。

### 3. 体积与程序包三版对照（`sc3e2` / `sc3e3` / `sc3e4`）

| 产物 | 原始字节数 | `gzip -n -6` | `gzip -n -9` | `brotli -q 11` | `code` 段 | `data` 段 | 循环数 / 导入 / `SYS_fork` | sha256 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | :---: | --- |
| `apps-sc3e2-deck`（改前） | 42,788,803 | 16,685,264 | 16,629,775 | 10,950,687 | 35,228,002 | 7,383,239 | 61,659 / 171 / 否 | `ccf9afda…` |
| `apps-sc3e3-deck`（一轮） | 40,670,513 | — | 16,175,348（未带 `-n`） | 10,742,810 | — | — | 55,133 / 171 / 否 | `27250e7e…` |
| **`apps-sc3e4-deck`（本轮最终）** | **40,670,936** | **16,228,355** | **16,173,930** | **10,742,665** | **33,115,824** | **7,378,039** | **55,132 / 171 / 否** | `361231f3be3fee6a4cb0685f52721cd01e8c2abc0972e674673cd8ade4537de1` |
| `sc3e4` 相对 `sc3e2` 变化 | −2,117,867（−4.95%） | −456,909（−2.74%） | −455,845（−2.74%） | −208,022（−1.90%） | −2,112,178 | −5,200 | −6,527 循环 | — |

- 新包 `w10/apps-sc3e4-deck.tgz`：**177,018,325 字节**，sha256 `da2b8544caea79b2bdf2634f8f5403065a4d0fa2e57498c448ae160482ede0f0`；逐字节复现底包 `apps-sc3e2-deck.tgz` 后仅替换 `deckcraft.wasm`，连打两次逐字节一致，145 个文件中仅 `deckcraft.wasm` 变更。

### 4. `display-bench`（`page` + `gl`）与编辑/放映关键数复测

#### 4.1 `tests/e2e/display-bench.mjs --only "^(page|gl)$"`（`win/main` + 原 `gles2-demo` vs `task/deck-perf-2` + 新 `gles2-demo`）

| 浏览器 | 版本 | `page` 120 帧（fps / 耗时） | `attach` / 首帧 | `gles2` 200k put / e2e | `interval 0` 中位 | `interval 1` 中位 / p95 | `key-to-frame`（页 / 程序） | `sdl3-gl-demo` 中位 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Chromium（r1/r2） | 改前 | 59 / 60 fps（2018 / 2002 ms） | 12 / 22 ms | 47.0 / 51.2 ns（e2e 48.9 / 54.3） | 0.02 / 0.02 ms | 16.67 / 16.66 ms（p95 16.93 / 16.86） | 66 / 16.68, 16.61 ms | 16.68 / 16.67 ms |
| Chromium（r1/r2） | **改后** | **60 / 60 fps（1991 / 1988 ms）** | 12–13 / 21–25 ms | **45.2 / 45.6 ns**（e2e 48.1 / 48.7） | **0.02 / 0.02 ms** | **16.67 / 16.66 ms**（p95 16.86 / 16.88） | 66 / 16.68, 16.75 ms | **16.66 / 16.65 ms** |
| Firefox（r1） | 改前 | 51 fps（2358 ms） | 25 / 44 ms | 123.6 ns（e2e 132.1） | 0.18 ms | 16.94 ms（p95 17.32） | 54 / 16.40 ms | 16.90 ms |
| Firefox（r1） | **改后** | **60 fps（2012 ms）** | **23 / 41 ms** | **67.8 ns**（e2e 74.8） | **0.14 ms** | **16.92 ms**（p95 17.28） | **48** / 16.86 ms | **16.88 ms** |

结论：`page` 与 `gl` 热路径零回退，`interval 0` 维持 0.02 / 0.14 ms（不等待），`interval 1` 稳守 16.66–16.92 ms。

#### 4.2 `apps-sc3e4-deck` 编辑与放映关键数（4K-150% 与 720p-100%，Chromium / Firefox）

| 场景（`apps-sc3e4-deck`） | 编辑中位延迟（悬停 / 滚动 / 切页 / 打字 / 拖动，ms） | 编辑静止 1 s 换帧 | 工具栏放映（`setFs` / `reqFs` / 4 s CPU / 内存 / 线程） | F5 放映（`setFs` / `reqFs` / 4 s CPU / 翻页首帧 click,→,Space） | `Escape` 退出 |
| --- | --- | ---: | --- | --- | --- |
| Chromium 4K-150% 最大化（3840×2055） | 10.9 / 11.2 / 11.3 / 12.7 / 11.4 | 0 | 164.4 / 164.8 ms / 171.0 ms / 117 MB / 5 | 106.2 / 106.2 ms / 145.5 ms / 3.3, 3.7, 2.9 ms | 立即退全屏还原 `normal@2160×1350`（5 换帧） |
| Chromium 720p-100% 最大化（1280×650） | 10.4 / 10.7 / 9.7 / 11.1 / 10.4 | 0 | 77.6 / 78.0 ms / 123.0 ms / 57 MB / 5 | 32.0 / 32.0 ms / 71.0 ms / 5.1, 3.9, 3.6 ms | 立即退全屏还原 `maximized@1280×570`（6 换帧） |
| Firefox 4K-150% 最大化（2560×1370） | 15.0 / 15.5 / 14.7 / 17.8 / 15.4 | 0 | 87.8 / 88.0 ms / 143.0 ms / 80 MB / 6 | 37.0 / 37.1 ms / 81.5 ms / 13.7, 5.1, 4.7 ms | 立即退全屏还原 `normal@1017×560`（6 换帧） |
| Firefox 720p-100% 最大化（1280×650） | 14.9 / 14.8 / 13.6 / 16.9 / 15.2 | 0 | 92.0 / 92.2 ms / 143.6 ms / 63 MB / 6 | 48.0 / 48.0 ms / 71.5 ms / 7.6, 5.1, 4.6 ms | 立即退全屏还原 `maximized@1280×570`（5–6 换帧） |

全项与第一轮 `apps-sc3e3-deck` 持平或更稳，两浏览器静止 10 秒均为 0 换帧、0 ms CPU。

### 5. 第二轮回归结果

- **命令**：`H5BOX_APPS=.../w10/apps-sc3e4-deck.tgz ./regress.sh upload/src-w80-deck-perf2.tar.gz <sha256> --plan-file upload/w80-deck-perf2-plan.json`（基于 `task/deck-perf-2` 提交 `c2aa3cf7` 与 `--since win/main` 计划，经 `with-lock.mjs` 排队，0–15 号核）
- **结果目录**：`w11-regress/results/w80-deck-perf2-1206-221237/`（总耗时 ~417 s）

| 道 | passed | failed | skipped | 耗时 | 结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| `typecheck` | 1 | 0 | 0 | 1.3 s | **ok** |
| `unit`（6 个文件，含 `display-page`、`gpu`、`wasm`、`regress`、`wall-clock`） | 122 | 0 | 0 | 7.3 s | **ok** |
| `integration`（2 个文件，含新增 `gles-ring.test.ts`） | 6 | 0 | 0 | 3.8 s | **ok** |
| `e2e:firefox`（46 个步骤文件，含扩展后的 `99-display-deckcraft.mjs`） | 242 | 0 | 92 | 204 s | **ok** |
| `e2e-noapps:chromium` | 3 | 0 | 27 | 1.2 s | **ok** |
| `e2e:chromium`（46 个步骤文件，含扩展后的 `99-display-deckcraft.mjs`） | 300 | 1 | 35 | 352 s | FAILED（仅 1 条已知既有失败，见下） |
| WebKit 26.6（仅记录，`99-display-deckcraft.mjs`） | 4 | 0 | 33 | — | **ok**（无 Worker WebGL 2 分支） |

- **`e2e:chromium` 唯一失败核查**：`99-display-pywebview.mjs`（`pywebview desktop app end-to-end (cross-site frame mode)`: `frame: window closed: timed out`），属 `docs/testing.md` 与 `docs/third-party-programs.md` 记录的已知既有失败（本轮零改动 pywebview 或 frame 逻辑）；其余全部 300 个 Chromium 步骤（含 `99-display-deckcraft.mjs`、`99-display-browser.mjs`、`99-display-webgpu.mjs`）均一次通过。

### 6. 后续

- **既有 GL 程序重编**：本次 GLES 换帧背压修复（`tools/toolchain/gles/{h5ring.h,ring.c,egl.c}`）仅随本轮重编进入 `deckcraft.wasm`（与验证用的 `gles2-demo.wasm`、`gles-ring.wasm`）。既有的“文档”（WordCraft）、“表格”（GridCraft）、“PDF”（PdfCraft）以及程序包里其他静态链接 `libEGL.a` 的 GL 程序（`sdl3-gl-demo`、`es2gears`、`egui-glow-demo`、`raylib-demo` 等）需在各自后续重编发包时才会带上该背压修复；本轮按任务范围不重编它们。
