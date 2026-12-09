# 图形界面与图形 API 桥

> 现状：浏览器直接当合成器，盒内讲 Wayland 子集；OpenGL ES → WebGL 2 与 `webgpu.h` → WebGPU 共用 `/dev/gpu`、进程线性内存命令环与页面（或 frame 文档）创建的 GPU Worker，全部图形模块按需载入、不进核心三脚本。显示与 Wayland 合成器详见 [display.md](display.md)，桌面外壳见 [desktop.md](desktop.md)，`webgpu.h` → WebGPU 与 Rust `wgpu`/`eframe` 详见 [webgpu.md](webgpu.md)，三款大型图形程序的显卡摸底见 [craft-gpu.md](craft-gpu.md)，构建参数与示例体积见 [toolchain.md](toolchain.md) 与 [toolchain-rust.md](toolchain-rust.md)。

## 总体形态与取舍

**现行方案**：每个表面是页面里的一块 `canvas` 由浏览器直接合成，窗口框与面板是可替换的 DOM 外壳（单全屏窗即展台模式），盒内跑现成 Wayland 客户端，TypeScript 写的 Wayland 子集合成器留在内核 Worker（Node 下宿主进程），页面建的画师 Worker（`display.worker.js`）只做借出像素上传与 `requestAnimationFrame` 节拍。

**被否决的形态与理由**：

- **盒内跑 Weston / wlroots（Wasm）**：进程间无共享内存（[architecture.md](architecture.md)“进程之间：传递描述符、命名信号量、共享映射”），`wl_shm` 撞内核共享映射冲突规则（`ENODEV`）；即便放开也要客户 → 合成器 → 合成 → 上传 3 次拷贝（1080p RGBA 8 MB，本机 `TypedArray.set` 0.76 ms），GL 帧还要跨 WebGL 上下文经 `ImageBitmap` 中转，另多背 ~6.5 MB 显示服务器。
- **盒内跑 X11（Xvfb / Xorg）**：下载大（4.5–6.3 MB）、MIT-SHM 同样无共享内存退化为套接字拷贝、浏览器无桌面 GLX；X11 程序留待以后无根 Xwayland 接入。
- **单做 `/dev/fb0` 或 DRM/KMS**：`fb0` 无损伤区域、键表与输入法全须重造；展台工具包（Qt eglfs、SDL kmsdrm、raylib DRM、Slint linuxkms、flutter-pi）大多要求 DRM/KMS + GBM + EGL，模拟量大于 Wayland 子集。
- **自定窗口协议**：需为 SDL、GLFW、winit、GTK、Qt 长期维护多套后端，最终为大工具包仍须补 Wayland。

**几条不直观的架构取舍**：

- **合成器留在内核而非搬进画师 Worker**：工作站实测 Worker 间 `MessageChannel` 往返 Chromium 0.07 ms、Firefox 0.26 ms、WebKit 0.50 ms（本机 Chromium 0.20 ms，发端 ~5 µs），而合成器在内核侧每帧仅 4–6 µs + 5–8 µs 派发（Node，1280×800）。搬走后内核仍须转发客户字节、每帧跨线程次数不变，反令 `wl_display.sync` 等同步往返多一次跨线程并破坏 `DisplayHost.lend` 同步借用客户内存（配合 `Mm.hold`）。画师像素转换（`src/display/pixels.ts`）必须用 **`Int32Array` 而非 `Uint32Array`**：WebKit 26.6 中 `Uint32Array` 读高位转浮点，1280×800 一帧慢至 50–60 ms，`Int32Array` 仅 0.9 ms（热身前几帧可达 10 ms）；整帧转换 + `putImageData` 工作站三家仅 1.2–1.9 ms（[display.md](display.md)“数字”）。
- **窗口框命中归合成器而非外壳**：外壳操作走内核调用通道、指针走屏幕消息通道，两条通道无先后保证；若由外壳自行拖框，指针会先落到框下窗口表面，向客户发出不该有的 `enter`/`motion`/按下事件。故外壳尺寸随 `attach` 交合成器统一命中，外壳只按布局消息绘制；代价是自绘外壳（`shell: false`）失去合成器框命中与交错叠放。
- **工具包、字体、输入法、frame 与 WebGPU 平台取舍**：文档只推荐轻量工具包（SDL3、raylib、Dear ImGui、LVGL、foot），GTK/Qt 可跑但不作目标；CJK 字体按需成层，**不借浏览器字形栅格化**（仅对字体后端可插的 LVGL 字体引擎 / Dear ImGui `ImFontLoader` 成立，GTK/Qt 不现实）——单区域 Noto Sans SC OTF 7.9 MiB、全区域 TTC 18.6 MiB（对比 Debian `fonts-noto-cjk` 91 MB），镜像首次打开按整文件读入，做不到 Google Fonts 将 Noto Sans SC 400 切成 101 片 woff2（共 2.30 MiB、每片中位 25 KiB）按需拉片（除非以后给镜像加部分读取；详见 [images.md](images.md)“放自己的文件”的 CJK 字体层）；输入法用隐藏 `<textarea>` + `zwp_text_input_v3`（不用仅 Chromium 121+ 有的 EditContext，见 [display.md](display.md)“输入法”）；frame 模式屏幕留在 frame 文档内（下节 E5）；WebGPU 接受仅在部分平台可用，不在无 adapter 的浏览器上另做模拟层（`webgpu.md` 中称作取舍 7）。

**工具包与显示组件下载体积对照**（用于估计体量；网页版为 2026-11-21 官方示例实测，原生库为 Debian trixie amd64 安装大小，盒内 WALI 体积同量级；盒内四个 `eframe` 示例实测见 [webgpu.md](webgpu.md#eframe-037-第-4-项)）：

| 工具包 / 组件 | 测量口径 | 原始 | gzip -9 | 许可 |
| --- | --- | --- | --- | --- |
| raylib | 官方 `core_basic_window`（Emscripten）wasm；另有 JS 177 / 43 KiB | 105 KiB | 45 KiB | zlib |
| SDL3 | 官方 `renderer/01-clear`、`demo/01-snake` wasm；另有 JS 184 / 44 KiB | 812–818 KiB | 244–246 KiB | zlib |
| Slint | 官方三个示例（wasm-bindgen）wasm | 3.9–4.1 MiB | 1.6–1.8 MiB | GPLv3 / 免版税（非嵌入式）/ 商业 |
| egui（网页构建） | `eframe_template` wasm（JS 146 / 22 KiB）；完整演示 11.5 / 4.4 MiB | 7.4 MiB | 3.0 MiB | MIT / Apache-2.0 |
| Qt 6.12 / Flutter | 官方文档：`helloglwindow`（`wiggly widget` 4.3 MB）；CanvasKit / skwasm | — | 2.8 MB；~1.1–1.5 MB | LGPL/GPL/商业；BSD-3 |
| LVGL | README：MCU 典型界面约 200–300 kB 闪存、100 kB RAM | ~0.2–0.3 MB | — | MIT |
| GTK 4 / Qt 6 Widgets（原生） | `libgtk-4` + glib/cairo/pango/harfbuzz/freetype/fontconfig；`QtCore`+`Gui`+`Widgets`（Quick 另 8.3） | ~20.6 MB / ~26.4 MB | — | LGPL / LGPL·GPL |
| 盒内显示服务器（原生） | Weston 5.0 + libweston 1.5；Xvfb 4.5；Xorg 核心 6.3；TigerVNC 2.9 | 2.9–6.5 MB | — | MIT / MIT / GPL |
| Wayland 客户端库（原生） | `libwayland-client` 94 KB + `libxkbcommon` 317 KB | 0.4 MB | — | MIT |

**先例借鉴与许可红线**：Greenfield（AGPL-3.0，仅借对象模型与 rAF 帧回调思路）、Puter（AGPL-3.0）、noVNC / Xpra HTML5（MPL-2.0）均**不得进入页面脚本**；GTK Broadway（LGPL，一窗一元素先例，无 Wasm GDK 后端）与 Qt for WebAssembly（剪贴板/无障碍/字体思路）仅作参考；Emscripten `library_webgl.js`（MIT/UIUC-NCSA）借鉴了 uniform 位置整数化、像素行字节计算与 `OFFSCREEN_FRAMEBUFFER` 思路；WebVM 2.0（CheerpX 闭源）验证了模拟 KMS 跑 Xorg 但仅到 2D。

## 线程模型、浏览器约束与实测

**为什么用“每进程独立 GPU Worker + 进程线性内存命令环”，否决进程 Worker 直调与混合方案**：

1. **阻塞 Worker 不出帧（E1）**：进程 Worker 在系统调用里 `Atomics.wait` 不回事件循环。Chromium 153（WebGL2 与 2D）和 WebKit 26.6（2D）中，转给阻塞 Worker 的 `OffscreenCanvas` 在页面上一直空白，回到事件循环才显示，且已无 `OffscreenCanvas.commit()`（仅 Firefox 155 阻塞时照常出帧）。自建 `OffscreenCanvas` 再 `transferToImageBitmap()` 送主线程 `bitmaprenderer` 虽在阻塞时出帧，但每帧 CPU 拷贝 ~2 ms（直画仅 0.021–0.045 ms）。
2. **异步语义、JSPI / Asyncify 代价与否决“混合方案”**：WebGPU 核心操作（`requestAdapter`/`mapAsync`/`popErrorScope` 等）全为 Promise，WebGL 2 §5 规定 fence 与查询不在当帧就绪。若在进程 Worker 直调：靠全程序 Asyncify 体积增 **+25%–70%**、速度慢 **30%–76%**；靠 JSPI（Chrome 137 / Firefox 153 / Safari 27）则挂起栈上禁止出现任何 JS 帧（规范必陷入，信号处理函数与 Asyncify 倒带均经过运行时 JS），且上下文钉死在单线程无法跨线程 `eglMakeCurrent`。同时否决**混合方案（GLES 留进程 Worker 直调 + `ImageBitmap` 出帧、仅 WebGPU 走 GPU Worker）**：除须维护两套路径并承担每帧 `ImageBitmap` ~2 ms 拷贝外，GLES 的 fence/查询仍要让出事件循环、上下文同样钉死单线程无法跨线程 `eglMakeCurrent`，而成批调用下瓶颈在 WebGL 自身，省一次线程跳转实测无明显收益；故两条桥统一走 GPU Worker，仅将“GLES 直调 + `ImageBitmap`”留作以后可选的 JSPI 单线程快路。
3. **决定 Worker 布局的四条实测硬约束**：
   - **Chromium 每专用 Worker 最多 4 个活 WebGL 上下文**（超限挤掉最老的；页面 16 个，8 个 Worker 各 4 个可同时活 32 个）→ 按进程分 GPU Worker，单 box 上限 8 个。
   - **Chromium 嵌套 Worker（页面 → Worker → Worker）调 `requestAnimationFrame` 抛 `NotSupportedError`**（Firefox、WebKit 正常）→ GPU Worker 与画师 Worker 必须由页面（或 frame 文档）建，不嵌套在内核 Worker 内。
   - **跨站 iframe 禁转 `OffscreenCanvas` / `ImageBitmap`（E5）**：完整 Chromium 开站点隔离把嵌入页 `OffscreenCanvas` 转给跨站 iframe 绘制后**嵌入页渲染进程崩溃**（WebGL2 与 2D 2/2 复现；无头 shell 同进程不崩；反向送 `ImageBitmap` 5/5 正常）；Firefox 155 拒收跨源 `OffscreenCanvas`（报错含 shared memory object）且无声丢弃反向 `ImageBitmap`（开 `fission.autostart` 同）→ frame 模式屏幕与 GPU Worker 必须留在 frame 文档内，canvas 不出源。
   - **Linux WebKit 26.6 专用 Worker 无 WebGL**：`getContext('webgl'/'webgl2')` 恒为 `null`（仅 2D 与 `bitmaprenderer`，无 `navigator.gpu`）；页面线程有 WebGL 且实测收 SAB 视图（与 MDN 兼容数据说 Safari 不收相反）。故 WebKit 上 EGL 返 `EGL_NOT_INITIALIZED`、SDL3 自动退回软件渲染（真 macOS/iOS Safari 待实测）。

### 浏览器实测矩阵（E0–E8，2026-11-22）

环境：**本机**为 4 核容器 Chromium 153（SwiftShader）；**工作站**为 WSL Docker（16 线程，无 GPU，Playwright 1.63 的 Firefox 155、Linux WebKit 26.6 与同环境 Chromium 153；两轮范围，E5 各模式一轮）。实验脚本不入库。

| 项 | Chromium 153（工作站 / 本机） | Firefox 155（工作站） | WebKit 26.6 Linux（工作站） |
| --- | --- | --- | --- |
| **E0** 可用上下文 | 页面/Worker 全有；WebGPU 须开关走 SwiftShader | 2D/WebGL/WebGL2 全有；`webgpu` 无 adapter（开开关亦“disabled by blocklist”） | 页面全有；**Worker 仅 2D 与 `bitmaprenderer`，无 WebGL/WebGL2/`navigator.gpu`** |
| **E1** 阻塞 0.7 s 出帧 | 转过来的 WebGL2/2D 阻塞空白、回事件循环出现；无 `commit()`；送 ImageBitmap 阻塞即出 | 转过来的 WebGL2/2D 阻塞即出；无 `commit()` | 2D 同 Chromium |
| **E2** SAB 视图 | WebGL1/2、WebGPU（`writeBuffer`/`writeTexture`）、`VideoFrame` 均收；`new ImageData(共享)` 抛 `TypeError`；`getMappedRange()` 给普通 `ArrayBuffer` | WebGL1/2、`VideoFrame` 均收；`ImageData` 抛 `TypeError` | 页面线程 WebGL1/2、`VideoFrame` 均收；`ImageData` 抛 `TypeError` |
| **E3** JSPI（普通导入 / 已兑现 Promise / 下一任务 / `setTimeout(0)` / rAF 60 帧） | 工作站 `5.9–6.5 ns` / `0.09–0.12 µs` / `2.6–2.7 µs` / `4.08 ms` / `975–985 ms`；本机 `7–10 ns` / `0.20–0.22 µs` / `4.6–6.4 µs` / `~4.2 ms` / `982–1036 ms`。WebGPU `requestAdapter+Device` 3.7–3.9（本机 5.9–7.9）ms、提交+`mapAsync` 516–948（本机 525–703；纯 JS 204–449）µs、`popErrorScope` 134–142（126–153）µs | `4.8–5.2 ns` / `3.9 µs` / `7.2–7.5 µs` / `4.13 ms` / `995 ms` | `4.3–5.5 ns` / `0.55 µs` / `4.5–4.7 µs` / `4.05–4.08 ms` / 未跑（无 Worker WebGL） |
| **E4** 1 MiB 命令环原型（JS 生产方，WebGL2 消费方） | 工作站：直调 `uniform4f` `41–48 ns`、100–1000 批端到端 `44–61 ns`、逐条敲门铃 `338–418 ns`、同步往返（空转 50 µs / 睡下 / 停 2 ms 后）`0.7–0.9` / `27–38` / `45–60 µs`、`getError` `120–123 µs`；本机：直调 `56–96`、生产 `48–93`、端到端 `61–105`、逐条 `520–935 ns`、往返中位 `4–30 µs`（停 2 ms `5–95 µs`）、`getError` `83–120 µs` | 直调 `64–80 ns`、生产 `81–114 ns`、端到端 `96–138 ns`、逐条 `148–150 ns`；往返 `0.8` / `31–41` / `40–60 µs`；`getError` `84–92 µs` | 无 Worker WebGL2 未跑 |
| **E5** 跨站 iframe（127.0.0.1 ↔ localhost） | 完整版站点隔离转 `OffscreenCanvas` 致**嵌入页崩**（2/2）；无头 shell 不崩；送 `ImageBitmap` 5/5 正常 | 拒收 `OffscreenCanvas`；反向 `ImageBitmap` 无声丢失（`fission.autostart` 同） | 2D 双方向正常不崩 |
| **E6** 活 WebGL 上下文 | 每 Worker 4、页面 16、8 Worker 共 32 | 单 Worker / 页面各建 40 均活 | Worker 0、页面 16 |
| **E7** 1920×1080 RGBA 上屏 CPU 侧（拷普通数组 / 拷+`putImageData` / `texSubImage2D` 整帧 / 1/8 行 / `VideoFrame+drawImage`） | 工作站 `0.25–0.31` / `0.62–0.67` / `1.16–1.25` / `0.08–0.10` / `3.1–3.2 ms`（本机 `0.76` / `1.41` / `1.21` / `0.10` / `18.8 ms`） | `0.21–0.23` / `0.50–0.73` / `5.7–6.2` / `0.97–0.99` / `1.1–1.5 ms` | 页面线程 `0.13` / `2.55` / `0.13`（`finish()` 似未等完）/ `0.02` / `4.58 ms` |
| **E8** 嵌套 Worker | `rAF` 抛 `NotSupportedError`（定时器可出帧，可拿 WebGPU adapter） | 有 `rAF`（30 帧 488–496 ms） | 2D 有 `rAF`（30 帧 447 ms） |

**无头测试环境坑**：Playwright 无头 Firefox 无 X 显示时拿不到 WebGL，回归步骤须自起 `Xvfb`（见 `tests/e2e/steps/95-display-gl.mjs`；无 GPU 容器内配合 `LIBGL_ALWAYS_SOFTWARE=1` 走 Mesa llvmpipe，E0–E8 实验另开 `webgl.force-enabled`，复测无 GPU Linux Firefox WebGPU 被拉黑则另开 `dom.webgpu.enabled`、`dom.webgpu.workers.enabled`、`gfx.webgpu.ignore-blocklist`）；完整 Chromium 需 `--enable-unsafe-swiftshader` 才有 WebGL；WebGPU 开关见 [webgpu.md](webgpu.md)“浏览器与测试用的开关”。

### 浏览器支持基线（截至 2026-11-21）

| 能力 | Chrome | Firefox | Safari |
| --- | --- | --- | --- |
| OffscreenCanvas 2D / WebGL2 | 69 / 69 | 105 / 105 | 16.4 / 17（Linux WebKit 26.6 仅页面有、Worker 无） |
| Worker `rAF` | 69（嵌套不可） | 99（含嵌套） | 16.4（含嵌套） |
| WebGL2 上传入口收 SAB | 60 | 79（155 实测收） | BCD 标不收（Linux WebKit 26.6 页面线程实测收） |
| WebGPU（主线程与 Worker） | 113（Win/Mac/CrOS）；Linux 144 起 Intel Gen12+、147 起 NVIDIA+Wayland，余需开关 | 141 Win、145/147 macOS（非 SW）；Linux 仍在 Nightly | 26（macOS/iOS/iPadOS/visionOS 26；Linux WebKit 26.6 无 `navigator.gpu`） |
| Worker 同步 `mapSync()` | 145 实验（`--enable-features=WebGPUMapSyncOnWorkers`） | — | — |
| JSPI | 137（2025-05） | 153（2026-07） | 27（2026-09；Linux WebKit 26.6 已带） |
| `Atomics.waitAsync` | 90 | 145 | 16.4（本项目实测不可靠，见 `shared/wait-async.ts`） |
| 活 WebGL 上下文上限 | 页面 16、每 Worker 4（Android 8） | 每主体 300、总 1000 | 16 |

## OpenGL ES → WebGL 2 桥与命令环

实现位于 `src/kernel/gpu.ts`（`/dev/gpu`）、`src/gpu/`（`worker.ts`/`ring.ts`/`session.ts`/`gles.ts`/`commands.ts`/`dispatch.ts`）与 `tools/toolchain/gles/`（静态库 `libEGL.a`、`libGLESv2.a`）。

### GPU Worker、命令环与隔离约束

- **生命周期与不复用**：`/dev/gpu`（`10:242`）仅在浏览器宿主注册（Node 下无此设备，`eglInitialize` 返 `EGL_FALSE` / `EGL_NOT_INITIALIZED` 并打印一次 stderr）。每进程按需由页面或 frame 文档（frame 下经 `blob:` URL 并传原 `url` 供 `importScripts` 找 `gpu.webgpu.js`）建一个 GPU Worker，**不入池复用**：进程 `execve`/退出/被杀时内核将所有环置 `STATE_LOST` 并异或敲醒 `REPLY`/`TAIL`/`BELL`，Worker 销毁上下文后 `self.close()`；内核以 `Mm.hold()` 扣住进程内存直到收到 `'closed'` 才归还内存池。`fork` 子进程经 `pthread_atfork` 丢弃旧 fd 与环，再用时另起新 Worker。
- **并发与校验上限**：
  - 每 box 最多 **8 个**活 GPU Worker（含关闭中尚未报 `'closed'` 者；若 8 槽仅被关闭中 Worker 占满，新 `connect()` 最多等 `CLOSE_WAIT_MS = 100 ms` 再返 `EBUSY`，程序可退软件渲染）。非 frame 模式下 box 与嵌入页共享页面 16 个 WebGL 上下文名额，要隔离须用 frame。
  - 每进程最多 **256 个**环（`ENOSPC`）、**4 个**活 EGL 上下文（`egl.c` 对齐 Chromium 每 Worker 上限，超限 `EGL_BAD_ALLOC`）。
  - `GPU_IOC_RING` 校验 64 字节对齐、魔数/版本、大小 4 KiB–16 MiB 的 2 的幂且在内存内（`arm64` ABI 另要求 `base >= 0x10000`），否则拒 `EFAULT`/`EINVAL`。坏 op 或越界字数仅作废该环并唤醒等它的线程（不崩 Worker、不波及同进程其他 GL 环；放过 WebGPU 命令的环作废会连带作废事件环）；越界指针与 WebGL 异常记为 `GL_INVALID_VALUE` 并照常应答。
- **批处理、内存增长与代码生成**：
  - 每线程首次用时经 `posix_memalign` 分配 512 KiB 环；数据 **≤ 32 KiB（`INLINE_MAX`）内联进环**，更大走指针并同步等 Worker 直读进程内存（内存增长后 Worker 调 `memory.grow(0)` 刷新视图应对 V8 懒通知）。
  - C 侧每写 4 KiB 原子更新 `HEAD`（少做全屏障）、每写 32 KiB 或阻塞等待时敲门铃，同步等待先空转 20,000 次再走 **`wali.SYS_futex`** 每 10 ms 分段等（中间响应信号）。**必须直接导入 `wali.SYS_futex` 而非调 libc `syscall()`**：旧工具链 `syscall()` 会链入 `SYS_fork` 拖全程序过 Asyncify（曾使 `gles2-demo` 涨 33%）。
  - Worker 每读 1/8 环即推进 `TAIL` 实现读写重叠；遇 `h5Swap`、等待浏览器事件或单轮满 `TURN_MS = 8 ms` 经 `MessageChannel` 让出任务（避 `setTimeout(0)` 4 ms 钳制）；空环先空转 `SPIN_MS = 0.5 ms` 再 `reliableWaitAsync` 门铃。
  - 单一命令表 `src/gpu/commands.ts` 经 `node tools/gen-gles.mjs` 生成 C 侧 `commands.h` 与 Worker 侧 `dispatch.ts`（静态 `switch`，避 frame CSP 禁止运行时代码生成；`tests/unit/gpu.test.ts` 验同步并以 `tests/unit/gpu-calls.json` 核对 WebGL 调用序列；op 号一经分配不变以保旧二进制兼容）。静态 `switch` 加批量读环将 Node 纯解码耗时从 67–97 ns 压至 20–28 ns——重构**勿退回**表驱动逐参数按字母解码、每条命令独立 `try/finally`、Map 套 Map 对象表或每条一次原子读，CDP 剖析证实这四项正是 3× 慢的热点。

### 与 WebGL 2 的差异及本地查询

- **统一落 WebGL 2**：ES 2.0 与 ES 3.0 上下文均建在 WebGL 2 上（`glGetString(GL_VERSION)` 一律报 `OpenGL ES 3.0 (WebGL 2.0 …; h5box)`）；`GLES3/gl3.h` 全部函数均有定义（`build-gles.sh` 硬检），ES 3.1+ 不提供（链接不到、`eglGetProcAddress` 返 `NULL`）。
- **桥里补齐项**：
  - **客户端顶点数组与索引**：绘制时按用到范围经 `h5ClientArray` / 临时索引缓冲上传；未绑缓冲的整数属性 `glVertexAttribIPointer` 与“客户端顶点数组配缓冲索引”报 `GL_INVALID_OPERATION`。
  - **`glMapBufferRange` / `glUnmapBuffer` / `glFlushMappedBufferRange`**：进程内存拷贝实现，**读写均支持**（读或未带 `INVALIDATE_*` 的局部写先经 `h5GetBufferSubData` 同步读回，写解除映射或显式 flush 走 `glBufferSubData`；`GL_MAP_UNSYNCHRONIZED_BIT` 接受但无异步语义；无持久映射）。
  - **栅栏与查询**：WebGL 2 §5 要求结果不在当帧就绪，`glClientWaitSync`（超时 > 0）与 `GL_QUERY_RESULT` 未就绪时不推进环、让出任务再查，超时按单调时钟；等前强制 `gl.flush()`（Firefox 对未 flush 的 fence 不保证完成）；`glWaitSync` 仅收 `GL_TIMEOUT_IGNORED`。
  - **对象与扩展**：库自编对象名、Worker 首次绑定建 WebGL 对象；uniform 位置按需查询并按程序从 1 编号（不预取）；启用浏览器支持的 WebGL 扩展（含 `EXT_color_buffer_float`/`half_float`、S3TC/ASTC/BPTC/RGTC/ETC1 及无扩展名的 ES 3.0 核心 `WEBGL_compressed_texture_etc`）并附加 8 个 WebGL 2 核心已有的 OES/EXT 扩展名；无 ETC 时报 `GL_INVALID_ENUM`（不做 CPU 解压）。
- **着色器与运行期 WebGL 2 §5 严检（原样透传）**：着色器源码只收 GLSL ES 1.00 / 3.00，经浏览器 ANGLE 校验与改写（编译/链接日志原样返回），对标识符长度与 `#extension` 位置有比原生 GLES 更严的限制，且无 GLSL ES 3.10+（计算/几何/细分着色器须改走 WebGPU）；运行期按 WebGL 2 §5，`GL_PRIMITIVE_RESTART_FIXED_INDEX` 恒开，**顶点属性别名（vertex attribute aliasing）**、**渲染反馈回路**与**同时读写同一缓冲区**均直接报错。
- **不做并报 GL 错误**：程序/着色器二进制（`GL_NUM_*_BINARY_FORMATS` 报 0，`glGetProgramBinary` 报 `GL_INVALID_OPERATION`，`glProgramBinary`/`glShaderBinary` 报 `GL_INVALID_ENUM`，仅记录 `GL_PROGRAM_BINARY_RETRIEVABLE_HINT`）；`GL_BGRA_EXT`（未实现、不做 CPU 换通道）；`GL_OES_EGL_image_external` 与 `EGLImage`（视频帧走 `/dev/webcodecs`）；`GL_TEXTURE_SWIZZLE_*` 与 `GL_PRIMITIVE_RESTART_FIXED_INDEX`（开关调用按 WebGL 报 `GL_INVALID_ENUM`）；`glGetInternalformativ` 仅支持 `GL_SAMPLES` 与据此算出的 `GL_NUM_SAMPLE_COUNTS`；桌面 GL（需要时盒内叠 MIT 的 gl4es）。
- **本地查询与 `h5Snapshot` 为什么只收 51 项**：
  - `glGetError` 优先报库本地错误；自上次答 `GL_NO_ERROR` 后未写入新命令（`gl->clean == h5_puts`）直接本地答 `GL_NO_ERROR`。
  - `h5Snapshot` 一次取回 **24 个状态 pname（30 字）+ 27 个上限 pname（28 字）**（共 51 项 / 58 字）：上限按上下文永久缓存，状态有效至下一条非查询命令（设成当前已激活单元的 `glActiveTexture` 不失效）；`eglMakeCurrent` 时仅作废状态与 `glGetError` 缓存（同上下文上限仍保留），64 位查询不走快照。
  - **原因**：Chromium 153 对混合/剪刀框/能力开关等调 `getParameter` 需同步问 GPU 进程、单次 **125–140 µs**，Firefox 155 几乎每项 **75–95 µs**，而 `isEnabled` 两家均 **< 0.1 µs**。因此能力开关在 Worker 走 `isEnabled`，快照只收 Dear ImGui OpenGL 3 后端等每帧备份恢复必需的最小集合（全收时单次快照可达 4.4 ms）。

### 默认帧缓冲、浏览器出帧怪癖与 EGL 约定

- **FBO 默认帧缓冲 + 颜色缓冲轮换**：Chromium 在任何绘制过的任务结束即提交并清空 canvas，跨任务的一帧会画半截；故默认帧缓冲用 Worker 内 FBO，`eglSwapBuffers` 时 blit 到 canvas 并轮换上一帧 `front` 颜色缓冲（每帧仍仅 1 次 blit，静止窗口即时截图，见 [display.md](display.md)“OpenGL ES 的窗口”）。上下文直接建在页面转来的 canvas 上（实测直画 Cr 0.021 / FF 0.045 ms vs `transferToImageBitmap` 2.0 / 1.9 ms），仅上下文已建在另一块 canvas 上时（先与别的表面绑定过，或窗口在页面附着显示前已建上下文）才退回 `bitmaprenderer` + `ImageBitmap`。
- **三条必避的浏览器出帧坑**：
  1. **Chromium 153 第 3 帧起 blit 丢失**：直接 blit 到 canvas 默认帧缓冲不被计为重绘，第 3 帧起被清空；实测“先绑双目标再 blit”和“放进 rAF”均无效（仍只见前两帧），先 `clear`、开 `preserveDrawingBuffer` 或改画贴图四边形可行。现取全开写掩码、暂关 scissor/discard 对 canvas 做一次 `gl.clear(COLOR_BUFFER_BIT)` 再 blit（`src/gpu/gles.ts`）。
  2. **Firefox 155 rAF 外 WebGL 不上屏**：Worker 在 rAF 外画完必须调 `gl.flush()` 才显示，实测“补一个空 rAF”无效（`src/gpu/session.ts`）。
  3. **Firefox 155 中转 `OffscreenCanvas` 被 GC 后停显**：内核 `GpuSession.canvases` 必须持有转给 GPU Worker 的 canvas 引用直到进程 exec/退出（否则 ~4 s 或 GC 后变白）。
- **EGL 1.5 约束与坑**（`tools/toolchain/gles/egl.c`）：
  - 支持 `EGL_PLATFORM_WAYLAND_KHR`、`EGL_PLATFORM_SURFACELESS_MESA` 与 pbuffer（6 配置，RGBA8888/RGB888 × 无深模板/depth24+stencil8/4×MSAA）；**不支持** ES 1 / 桌面 GL / OpenVG、共享上下文（`EGL_BAD_MATCH`）、pixmap、EGLImage、读写不同表面（`EGL_BAD_MATCH`）、`EGL_BUFFER_PRESERVED`（仅 `EGL_BUFFER_DESTROYED`，设其他返 `EGL_BAD_MATCH`）；EGL fence 由 `glFinish` 顶。
  - `EGL_NATIVE_RENDERABLE` 必须报 `EGL_TRUE`，否则 `wgpu-hal` GLES 后端拒绝窗口表面。
  - **WALI 64 位 `long` vs 32 位指针**：客户必用 `pkg-config --cflags egl`（带 `-DWL_EGL_PLATFORM`，库内 `_Static_assert` 校验），否则 `EGLNativeWindowType` 宽度与 `wl_egl_window *` 不符，运行期触发 `function signature mismatch`。
  - **`eglSwapBuffers` 间隔 1 双重背压与测试二进制**：间隔 1 时既等 `wl_surface.frame` 回调，也经 `h5_wait_tail`（按环 ID + 无符号 mod-2³² `(tail, next]` 窗口防回绕与换环挂死）等 Worker 读过上一帧（至多 1 帧在途，防慢 GPU 在环里堆积），`eglMakeCurrent` 清记录，间隔 0 两样都不等；既有静态链接 GL 程序需重编才获此背压。**改 `ring.c` 或 `egl.c` 必重编已入库的 `tests/programs/bin/gles-ring.wasm`**（编法见 `tools/toolchain/gles/ring-test.c` 文件头），否则 `tests/integration/gles-ring.test.ts` 测的是旧代码仍绿。
  - **`wl_egl_window_resize`**：本帧未开画（`h5_gl_changes() == s->begun`）当场发 `h5ResizeSurface`，已开画则延至 swap 后（见 [toolchain.md](toolchain.md)“OpenGL ES：libEGL、libGLESv2 与示例”）。
- **GL 客户端坑与 `gles3-check` 回归测法**：
  - SDL3 3.4.20 原版 Wayland 驱动无软件窗口帧缓冲，靠 `patches/sdl3-wayland-framebuffer.patch`（`wl_shm` 双缓冲）作无 GL 退路；带 GL 版须保留手柄子系统以防 Dear ImGui `SDL_INIT_GAMEPAD` 退出。raylib 6.2 走 GLFW 不走 SDL（避 SDL 消息框 fork 拖入 Asyncify；GLFW 绑 `wl_compositor` v3 无 `damage_buffer`，`egl.c` 按表面版本回落 `wl_surface_damage`；`glfw-modules.c` 静态应答 `dlopen`）。更多客户端坑见 [display.md](display.md)“真实的客户端”与 [toolchain.md](toolchain.md)。
  - **`gles3-check` `vertex-arrays` 测法**：为抓类似“删 VAO 不摘链表”的线性退化且不被宿主负载误杀，改用**装得下 512 KiB 环的 5,000 次一段**（220 KB）、段前 `glFinish` 只测库侧、先空转一圈热环（未绕满前写速 0.065 vs 0.08 µs），前 3 段后**先跳过中间 5 段**再比前 3 段最快与后 8 段最快的相对比值（< 2× 即过，最多 4 回、≥ 3× 判败；避免原 2 万次满环绝对 10 µs 门槛在 CPU + GL 双重负载下测成 Worker 速度导致误败——旧判定在 Chromium 双重负载三组 40 轮各败 15/16/12 轮、另一组 20 轮 0 败）。

## 两条桥共用底座与 WebGPU 衔接

GLES 与 `webgpu.h` 共用一套底座（WebGPU 选型对比、事件环、`follow()` 跨线程排序、Rust `wgpu`/`h5box-wgpu`/`eframe` 完整说明与数字见 [webgpu.md](webgpu.md)）：

- **共用机制**：同一命令环与 `ring.c`（GLES op < 1024，`webgpu.h` op ≥ `0x1000`；仅 `≥ 0x1000` 参与跨线程 `follow()` 排序，GLES 由 `eglMakeCurrent` 管）、同一进程 GPU Worker（规范中 **`GPUDevice` 不可跨 Worker 转移**，故 WebGPU 设备同样按进程留在 GPU Worker 内；首用 WebGPU 时按需 `importScripts('gpu.webgpu.js')`，`/dev/gpu` 按 API 分别探测并缓存 `unsupported`——注意先连 WebGPU 后用 GL 时跳过 WebGL 探测，无 WebGL 延迟到 `eglMakeCurrent` 报 `EGL_BAD_ALLOC`）、同一 `h5box_gpu_v1`（WebGPU 表面 key 带最高位 `SURFACE_KEY`）、同一 `wl_surface.frame` 节拍与截图读回通道。
- **一 canvas 一上下文**：`getContext` 取过 `webgl2`/`webgpu`/`2d` 后不可混用，表面在 `wl_shm` 与 GPU 间切换时由显示侧换新 canvas。
- **先 GLES 后 WebGPU 与 WebGPU 选型概要**：GLES 覆盖所有带 Worker WebGL 2 的浏览器（且现成 Linux 图形程序多用 GLES/EGL），而 Linux 上 WebGPU 支持有限（Chrome 仅部分 GPU 默认开、Firefox 仍在 Nightly），故先落地 GLES 再叠 WebGPU。WebGPU 否决 Dawn wire（客户端 strip 后 592 KB 且拖入 `SYS_fork`/Asyncify，wire 格式仅同提交两端兼容）与 `emdawnwebgpu`（带超时的 `WaitAny` 强依赖 Asyncify/JSPI，否则返 `UnsupportedTimeout`，且依赖 Emscripten/Closure），采用按 `webgpu.yml` 生成序列化（`libwebgpu` 含 Wayland 122 KB）；Rust `wgpu` / `winit` 在 `wasm32-wali-linux-musl` 上须经 `patch-wasm-linux.sh` 改条件并静态应答 `dlopen`（`static-dl.c`），自定义后端 `h5box-wgpu` 省去 `wgpu-core`/`naga`/`wgpu-hal`（详述见 [webgpu.md](webgpu.md) 与 [toolchain-rust.md](toolchain-rust.md)）。

## 测过的数字（GLES / GPU Worker）

显示底座与 SDL3 工作站对照见 [display.md](display.md)“数字”，WebGPU 与 `wgpu-rs`/`eframe` 见 [webgpu.md](webgpu.md)“数字”与 [eframe 0.37 第 4 项](webgpu.md#eframe-037-第-4-项)。以下均在无硬件 GPU 的软件渲染（SwiftShader / llvmpipe）下测得；回归步骤 `95-display-gl.mjs` 与 `96-display-gl-apps.mjs` 当前仅作功能验证，性能基准已统一迁至 `tests/e2e/display-bench.mjs`（`--only gl` / `gl-apps`）：

- **模块与示例体积**（`gzip -9`）：`gpu.worker.js` 纯 GLES ES 3.0 后 56,786 B（16,450 B；加 WebGPU 分派后 58,710 B / 17,030 B，见 [webgpu.md](webgpu.md)“数字”）；`gpu.webgpu.js` 63,414 B（17,558 B）；盒内 `libEGL.a` 52 KB、`libGLESv2.a` 61 KB（链入程序代码 13 KiB［`gles2-demo`］至 33 KiB［SDL3 经 `eglGetProcAddress` 全链］）；示例预处理后（`g12`，见 [toolchain.md](toolchain.md)“OpenGL ES：libEGL、libGLESv2 与示例”“raylib 与 Dear ImGui”）：`gles2-demo` 140 KB、`es2gears` 123 KB、`gles3-check` 113 KB、`raylib-demo` 816 KB（270 KB）、`sdl3-gl-demo` 2.26 MB（657 KB）、`imgui-demo` 3.59 MB（1.16 MB）。`gles2-demo` 绘制时 GPU Worker JS 堆已用 1.5 MB / 总 3.75 MB（CDP `Runtime.getHeapUsage`，不含 GPU 进程显存）。

| 项 | 数值 | 出处 / 条件 |
| --- | --- | --- |
| 端到端每条 `glUniform4f`（20 万条满环，优化前 → 后） | Cr `137–150 → 76–86 ns`（终版 `66–72 ns`）；FF `151–184 → 95–102 ns`（终版 `96–107 ns`） | 工作站 Cr 153 / FF 155，5 轮交替（终版 3 轮，未入库脚本）；Node 纯解码 `67–97 → 20–28 ns` |
| C 写一条（2 万条不满环，优化前 → 后） | Cr `24.2–25.8 → 20.8–22.2 ns`；FF `43–47 → 20–26 ns` | 同上（本机 Cr 改前 `107 ns`，端到端 `271 ns`） |
| 同步往返与本地查询 | `glFinish` 中位 **4.9 µs**（p90 10 µs，本机 Cr）；`glGetError` 问 Worker Cr `150–190` / FF `80–120 µs`（本机 Cr `130–140`），本地答测不出（< 5 / 20 µs）；`glGetIntegerv` 问 Worker Cr `165–185` / FF `120–140 µs`，快照答测不出 | 本机 4 核 Cr 153（原 `95-display-gl.mjs`）；工作站 Cr 153 / FF 155（未入库基准脚本） |
| `gles2-demo` / `sdl3-gl-demo`（本机 Cr 153） | 三角形 VSync 中位 `16.68 ms`（p95 `17.70`），间隔 0 中位 `0.05 ms`，首帧 `149 ms`，程序内键到帧 `16.7 ms`（页面键到看见 `87 ms`）；SDL3 200 精灵 VSync CPU：GL `0.06 ms` vs 软件 `2.72 ms` | 本机 4 核 Cr 153（原 `95-display-gl.mjs`，现对应 `display-bench.mjs --only gl`） |
| `raylib-demo`（VSync） | Cr 每帧均 `16.57–16.61` / 中位 `16.66–16.67` / p95 `16.89–16.98 ms`，首帧 `63–76 ms`，页面键到看见 `55–56 ms`（程序内 `16.6–16.9`）；FF 均 `16.61–16.66` / 中位 `16.86–16.94` / p95 `17.30–17.48 ms`，首帧 `80–122 ms`，页面键到看见 `39–41 ms`（程序内 `16.6–17.1`） | 工作站 Cr 153 / FF 155（未入库基准脚本，3–4 次各两轮；现对应 `display-bench.mjs --only gl-apps`） |
| `imgui-demo`（VSync） | Cr 每帧 `16.64–18.03 ms`（收窄快照前 `17.49–17.65`）、首帧 `178–209 ms`、页面键到看见 `60–93 ms`；FF 每帧 `16.63–16.68 ms`、首帧 `123–167 ms`、页面键到看见 `58–60 ms`；每帧均 1.00 次快照（本机 4 核 Cr `33–35 ms`，Worker >85% 空闲，慢在 4 核争抢） | 同上 |

注：上表各“页面键到看见”均为 Playwright 截小图轮询量出，含截图耗时，非纯盒内渲染或输入延迟。

## 已知未解决的问题与未测边界

1. **真机 Safari 与移动端盲区**：macOS/iOS Safari 与移动浏览器均未测；Linux WebKit 26.6 专用 Worker 无 WebGL 2 是否仅限 Linux 构建、真 Safari Worker WebGL 是否收 SAB 视图、以及是否需要“主线程 WebGL 退路”均待真机核对；Linux WebKit `finish()` 在 E7 似未等上传完。
2. **无硬件 GPU 实测**：所有性能数均测自软件渲染（SwiftShader / llvmpipe）；真 GPU 上命令环与直调差距、相对原生 GLES 倍率（预估 CPU 受限 1.5–3×）、Firefox/WebKit 的 WebGPU 通路及跨进程 `ImageBitmap` 代价均未实测。
3. **GLES / EGL 与显示功能缺口**：GL 子表面与弹出窗口（显示侧按表面建 canvas，GL 路径未做/未验，见 [display.md](display.md)“以后”）；共享 GL 上下文与突破每 Worker 4 上下文上限（如 virtual-webgl 式虚拟上下文）；ES 3.1+、桌面 GL、`GL_BGRA_EXT`、`EGL_BUFFER_PRESERVED`、`EGLImage`；Xwayland；无障碍 AT-SPI 桥接 DOM（留待与给 agent 的界面树一起做）。
4. **未查实的外部项**：完整 Chromium 站点隔离跨站转 `OffscreenCanvas` 崩溃是否仅见于 SwiftShader 或上游已立单未查；GTK 4 / Qt 6 在本工具链下的完整依赖（D-Bus/dconf/Wayland 插件）未逐个编译验证。

参考规范与数据来源：Khronos WebGL 2.0 规范 §5、W3C WebGPU 规范、`webgpu-headers`、Emscripten `library_webgl.js`、MDN browser-compat-data（2026-11-21）、WebAssembly JSPI 规范与浏览器版本记录、各浏览器 WebGL 上下文上限工单（Chromium graphics-dev、Firefox bug 1628193、WebKit bug 132833）、Debian trixie 安装大小及各工具包官方示例下载测量（2026-11-21）。
