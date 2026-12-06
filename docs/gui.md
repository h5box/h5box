# 图形界面与两条图形 API 的桥：调研与建议

> 状态：调研（2026-11-21）；文中的取舍已由用户暂定按建议（2026-11-22）；一期第 1–3 步已做，第 2 步（真实客户端）做了键盘、
> libwayland-client、SDL3、foot 与 LVGL 的示例，第 4 步做了子表面、光标、弹出窗口与分数缩放（与原方案不同的地方见“第 2 步”
> “第 3 步”“第 4 步之一”“一期收尾与上文不同的地方”），见
> [display.md](display.md)与下面的“一期的分步”；二期第 1 步（GLES → WebGL 的最小通路：GPU Worker、命令环、EGL）已做，见下面的
> “二期第 1 步”；第 2 步（ES 3.0 补齐、执行端提速、raylib 与 Dear ImGui）已做，见“二期第 2 步”。二期之后先做浏览器能力（用户 11-23 定），
> 第一批（指针锁、全屏与键盘锁，frame 由嵌入方用 `allow` 开）已做，见 [display.md](display.md)“指针锁、全屏与键盘锁”。三期第 1 步（4.2 的选型
> 与 webgpu.h → WebGPU 的最小通路）、第 2 步（几个线程、计算、两个窗口、Dear ImGui 的 WebGPU 后端）已做，第 3 步（Rust 的 wgpu：gles 后端与接 libwebgpu 的自定义后端）已做，见 [webgpu.md](webgpu.md)。用来拍板“操作系统 UI”做成什么样、OpenGL ES → WebGL 与 webgpu.h → WebGPU
> 两条桥怎么接、分几期。实测：本机 Playwright 1.63 的 Chromium 153（无头、SwiftShader 软件渲染、4 核容器）；Firefox 155、
> WebKit 26.6（Linux 构建）与同环境的 Chromium 在工作站的容器里（没有 GPU，Mesa 的软件 GL，2026-11-22，见 2.3）。
> GPU 一侧的性能在这两处都量不出来；真的 Safari 与移动版没测。

## 结论与建议

**推荐的总体方案**：浏览器自己当合成器，盒里讲 Wayland。

1. **每个顶层窗口（含弹出菜单、子表面）是页面里的一块 canvas**，由浏览器合成；窗口框、任务栏、启动器是 DOM（形态 A 的外壳），
   默认外壳随 box 附带、可换。单个全屏窗口就是形态 D（展台模式），不另做一套。
2. **盒里的窗口协议直接用 Wayland 的一个子集**（核心 + `xdg-shell` + 剪贴板 + 若干扩展），合成器用 TypeScript 写在一个
   **显示 Worker** 里，不在盒里跑 Weston/wlroots。GTK、Qt、SDL、GLFW、winit（进而 egui、Slint、Bevy）、LVGL、foot 都已有
   Wayland 后端，不必逐个工具包写后端（形态 E 的窗口模型保留，协议换成现成的）。X11 程序以后经 Xwayland 进来（形态 C 不单做）。
3. **图形 API 不在进程 Worker 里调**：每个用 GL 或 WebGPU 的进程配一个 **GPU Worker**（由页面创建，不嵌套在内核 Worker 里），
   持有 WebGL/WebGPU 上下文与该窗口 canvas 的 OffscreenCanvas；进程把调用写进**它自己线性内存里的命令环**，要结果时
   `Atomics.wait`，大块数据由 GPU Worker 直接从进程内存读。程序二进制不用 Asyncify、不依赖 JSPI，三种浏览器同一条路。
4. **两条桥共用**：命令环与门铃、GPU Worker、表面（都从 `wl_surface` 来：EGL 用 `wl_egl_window`，webgpu.h 用
   `WGPUSurfaceSourceWaylandSurface`）、帧节奏、输入、截图。**先做 GLES → WebGL**，再做 webgpu.h → WebGPU。
5. 新增的脚本（显示 Worker、GPU Worker、默认外壳）按需载入，不进现有的三个核心脚本（586 KiB）。

**最关键的依据**（细节与出处在后文各节）：

- **进程 Worker 一阻塞就出不了帧**：实测 Chromium 153，进程式的 Worker 停在 `Atomics.wait` 里时，交给它的 OffscreenCanvas
  （WebGL2 与 2D 都是）在页面上一直是空白，Worker 回到事件循环才出现；Chromium 里已没有 `OffscreenCanvas.commit()`。WebKit 26.6
  一样（2D），Firefox 155 照样出帧（2.3）。WebGPU 的
  `requestAdapter`、`mapAsync`、错误作用域都是 Promise，WebGL 的 fence 与查询按规范“不在当前帧内”就绪。要在进程 Worker 里
  直接调，只能靠 JSPI（Chrome 137、Firefox 153、Safari 27 起，2026-09 才三家齐）或全程序 Asyncify（本项目的数字：体积
  +25%–70%、慢 30%–76%）。命令环（推荐的做法）两样都不要：成批的命令在生产一侧每个 48–93 ns（JS 写；Wasm 会更少），端到端与直接调
  WebGL 同一量级（61–105 ns 对 56–96 ns）；要结果的往返 4–30 µs，而 Chromium 自己的 `getError` 一次就 83–120 µs。
- **Chromium 的三条硬约束决定了 Worker 的布局**（均为本机实测）：一个专用 Worker 里最多 4 个活着的 WebGL 上下文（页面 16 个；
  8 个 Worker 各 4 个能同时活 32 个）→ GPU Worker 按进程分；嵌套的 Worker 里 `requestAnimationFrame` 抛 `NotSupportedError`
  → GPU/显示 Worker 由页面建；开站点隔离时把嵌入页的 OffscreenCanvas 转给跨站 iframe，iframe 画完嵌入页的渲染进程崩溃
  （两次复现；ImageBitmap 反向送回正常）→ frame 模式下屏幕放在 frame 的文档里。
- **体积差两个数量级**：SDL3 的官方示例 812 KiB（gzip 244 KiB），raylib 105 KiB（45 KiB），Slint 示例约 4 MiB（1.7 MiB），
  egui 模板 7.4 MiB（3.0 MiB），Qt 的 helloglwindow 2.8 MB（gzip），GTK 4 一套原生库约 20 MB、Qt 6 Widgets 约 26 MB；
  盒里再跑一个 Weston 是 6.5 MB、Xorg 6.3 MB（Debian 安装大小）。所以合成器不进盒，轻量工具包是主力，GTK/Qt 能跑但要接受下载。

**分期**（工作量是粗估的人周，含测试，不含等待评审）：

| 期 | 可见成果 | 粗估 | 主要风险 |
| --- | --- | --- | --- |
| 一 显示底座 + Wayland 最小集（只有 `wl_shm`） | 页面里出窗口：foot 终端、SDL3 软件渲染的小游戏、LVGL 示例；能拖动、缩放、键鼠、文本剪贴板；`box.display` 给 agent 截图、列窗口、注入输入 | 4–6 | 内核要补 `memfd_create`、宿主一侧的 AF_UNIX 端点、按映射读客户进程的内存；工具包对 D-Bus、udev 的依赖；xkb 键盘布局 |
| 二 GLES → WebGL | GPU Worker 与命令环；EGL（Wayland、surfaceless、pbuffer）；SDL3 的 GL 渲染器、raylib、Dear ImGui、glmark2-es2-wayland 在窗口里跑 | 5–8 | WebGL 与 GLES 的差（第 3 节）；WebKit 的上传入口不收共享内存（多一次拷贝）；每个 Worker 4 个上下文 |
| 三 webgpu.h → WebGPU | 同一 GPU Worker 加 WebGPU；Dawn 的 C++ 示例、wgpu（自定义后端）的 Rust 示例、ImGui 的 WebGPU 后端（第 1 步已做，2026-11-23，[webgpu.md](webgpu.md)：选型定为按 webgpu.yml 自己生成序列化、走 GLES 的命令环；上游核心 webgpu.h 的盒内库 `libwebgpu`、按需载入的 `gpu.webgpu.js`、Wayland 表面、Future 与带超时的 WaitAny，示例 `wgpu-triangle` 在 Chromium 上画出三角形；第 2 步已做：几个线程按程序排的先后用一个设备、计算管线、一个进程两个窗口、Dear ImGui 自己的 SDL3 + WebGPU 示例不改一个文件就跑，示例 `wgpu-compute`、`wgpu-windows`、`imgui-wgpu-demo`；第 3 步已做：Rust 的 wgpu 30 经 gles 后端在 Chromium、Firefox 上画（`wgpu-rs-triangle`，crate 的 wasm32 条件改成“且不是 Linux”、EGL 等静态链进），接 libwebgpu 的自定义后端 `h5box-wgpu`（11-26：只开 WebGPU 的程序不带 wgpu-core、naga、hal，三角形预处理后 2.9 MB，gles 那份 6.6 MB，每帧 17 条命令同 C 的；也可两条都开、拿不到 WebGPU adapter 时退回 gles；示例 `wgpu-rs-triangle-webgpu`、`-both`、`wgpu-rs-compute`；WebGPU 那条的画图待工作站的 Chromium 153 核对）） | 4–6 | Linux 上浏览器支持有限（Chrome 只对部分 GPU 默认开，Firefox Linux 仍在 Nightly）；webgpu.h 的扩展部分不稳定 |
| 四 兼容与打磨（按需挑） | 输入法（`text-input-v3`，浏览器一侧见 [browser-capabilities.md](browser-capabilities.md) 的 D；已做，2026-11-23，[display.md](display.md)“输入法”）、分数缩放、CJK 字体层（已做，同日，[images.md](images.md)“字体”）、Xwayland、给 agent 的界面树、GTK4/Qt6 大程序 | 每项 1–4 | 各项独立，可延后 |

**Firefox、WebKit 实测之后（2026-11-22，2.3）**，与上面的推荐有冲突的两处：

- **WebKit（Playwright 的 26.6，Linux 构建）的专用 Worker 里没有 WebGL**：OffscreenCanvas 在 Worker 里 `getContext('webgl')`、
  `'webgl2'` 都是 null（新建的、页面转过去的都是），2D 有；页面线程上的 WebGL 有，而且收共享内存上的视图。这与 ② 的“GPU Worker
  持有 WebGL 上下文”冲突：在这个 WebKit 里 GLES 桥只能把 WebGL 放在文档的主线程上（页面，或 frame 模式下 frame 的文档），
  或者在它上面不提供 GL。一期（只有 `wl_shm`，显示 Worker 用 2D 画）不受影响；二期开工前先在真的 Safari（macOS；兼容数据说
  Safari 17 起有 OffscreenCanvas 的 WebGL）上确认这是不是只是 Linux 构建的缺口，再定 WebKit 上的退路。
- **Firefox 不让 OffscreenCanvas、ImageBitmap 跨源进出隔离的文档**：嵌入页发给跨源 frame 的 OffscreenCanvas 被拒（控制台：
  “Cannot post message containing a shared memory object to a cross-origin window.”），frame 发上来的 ImageBitmap 一个也没到（无声）。
  frame 模式“每帧把 ImageBitmap 送回嵌入页”这条备选在 Firefox 上走不通，只剩取舍 4 的“屏幕放在 frame 的文档里”；WebKit 两个方向都行。

其余不冲突：Firefox 里阻塞的 Worker 也出帧、没有每个 Worker 4 个上下文的上限、嵌套的 Worker 有 rAF；WebKit 与 Chromium 一样阻塞时
不出帧、ImageBitmap 那条路出帧，嵌套的 Worker 有 rAF；三家都有 JSPI；没有 GPU 的 Linux 上 Firefox 155 与这个 WebKit 都拿不到 WebGPU
的 adapter。决定线程布局的仍是 Chromium 的三条。

**取舍**（2026-11-22 用户定：都按下面的做，暂定；未排期）：

1. 一期内的次序：先做“无头显示”（只有 `wl_shm`，合成到内存出 PNG，Node 宿主也能跑、能进回归）加截图与输入注入，
   页面里的窗口外壳紧随其后；人用的交互桌面与 agent 用的截图加注入都在一期里。
2. 以 Wayland 为主线：现成的 Linux 图形程序与自己写的应用都经它，不另做一套只给自己应用的简单 API。
3. box 带一个默认外壳，可换，按需载入。
4. frame 模式下屏幕放在 frame 的文档里（让 frame 的 iframe 本身可见），不走每帧把 ImageBitmap 送回嵌入页。
5. 体积：文档只推荐轻量工具包（SDL、raylib、Dear ImGui、LVGL、foot）；GTK/Qt 能跑，但不作目标。
6. 字体：CJK 做成按需的镜像层（单区域的 Noto Sans SC 7.9 MiB），默认不带。已做（2026-11-23）：程序包里的 `fonts-noto-sans-sc.tar.gz`，
   打镜像时点名并进去，或做成镜像用 `box.mountImage()` 挂上（[images.md](images.md)“字体”）。
7. 三期的 WebGPU 接受“只在部分平台可用”；JSPI 留作以后可选的直调快路，不作必需。

**一期的分步**：

| 步 | 内容 | 进度 |
| --- | --- | --- |
| 1 内核底座与无头显示 | `memfd_create` 与封印、宿主一侧的 AF_UNIX 监听端点、按文件找共享映射读客户内存；`src/display/` 的线协议、对象表与无头合成（只有 `wl_shm`，按需出 PNG）；`box.display` 的 `enable`、`windows`、`screenshot`、`input`、`close`；`display.js` 按需载入 | 已做（2026-11-22，[display.md](display.md)） |
| 2 真实客户端 | libwayland-client、xkb 键表，编出 foot、SDL3 软件渲染的示例、LVGL 示例，补它们撞到的内核缺口 | 已做（2026-11-22，[display.md](display.md)“键盘”“真实的客户端”）：XKB 键表、修饰键、`repeat_info`；libwayland-client 1.24.0（不用 libffi）、libxkbcommon 1.13.2、SDL3 3.4.20 用项目的工具链编成静态库（`build-wayland.sh`），一个 libwayland 的 C 测试程序与一个 SDL3 软件渲染的示例进了回归；没撞到内核缺口。foot 也已做（[display.md](display.md)“foot：终端”，[toolchain.md](toolchain.md)“foot”）：foot 1.28.0 连同 pixman、FreeType、Expat、fontconfig、fcft、tllist 静态编出（HarfBuzz、utf8proc 量过不链），字体、fontconfig 缓存与 terminfo 另成数据包，只在点名时进镜像；页面上能打字、跑 bash 与 vim、改大小、翻回滚、经系统剪贴板复制粘贴；没撞到内核缺口。LVGL 9.6.0 的小部件演示也已做（[display.md](display.md)“LVGL：小部件演示”，[toolchain.md](toolchain.md)“LVGL”）：它自带的 Wayland 驱动、软件渲染、内置的位图字体，只在点名时进镜像；页面上能点、拖着滚、打字、滚轮换焦点；撞到的只有 `shm_open`（盒里的 C 库按设计不给），给 LVGL 打了一个改用 `memfd_create` 的补丁，内核与合成器没有缺口 |
| 3 页面里的显示 | 页面建的显示 Worker、每个表面一块 canvas、DOM 外壳（窗口框、任务栏）、键鼠与剪贴板、高分屏、frame 模式 | 已做（2026-11-22，[display.md](display.md)“页面上的屏幕”“窗口管理”“默认外壳”“剪贴板”）：之一，`box.display.attach`/`detach`，页面（frame 模式下是 frame 的文档）建的显示 Worker 把每个顶层窗口画进一块 canvas，键鼠、帧跟 rAF、整数倍的高分屏、frame 模式；之二，窗口管理进合成器（叠放与激活、移动、缩放、最大化、最小化、全屏、客户发起的移动缩放、xdg-decoration），默认外壳（窗口框与面板，按需载入，`shell: false` 可关，`update()`、`onWindows()` 公开），文本剪贴板（盒里程序之间、嵌入方读写、人的手势里与系统剪贴板来往） |
| 4 打磨 | 弹出菜单、子表面、光标形状、分数缩放等 | 已做（2026-11-22，[display.md](display.md)“子表面与光标”“弹出窗口”“分数缩放”）：`wl_subcompositor`、输入区域、`wl_pointer.set_cursor` 与 `wp_cursor_shape_v1`（页面上是 CSS 的光标），页面上每个表面一块 canvas；`xdg_popup` 与 `xdg_positioner`（`xdg_wm_base` 第 3 版：grab、reposition、reactive），`wp_fractional_scale_v1` 与 `wp_viewporter`（页面上逐设备像素）。主选区、输入法等是四期 |

第 1 步与上文不同的地方：合成器先跑在内核的 Worker 里（Node 下在宿主进程里），只经一个窄接口（`src/display/host.ts`：连接上的
字节与描述符、读某个文件在客户眼里的字节）用内核，第 3 步搬进页面建的 Worker 时换掉这一层；`wl_shm` 的缓冲在 commit 时不读，
截图时才从客户的映射读（没有页面上的画面，也就没有上传）。

第 2 步与上文不同的地方：上文以为 SDL3 有 Wayland 的软件渲染即可用，实际上它的 Wayland 驱动没有窗口帧缓冲（软件渲染器与
`SDL_GetWindowSurface` 只能借 GL/Vulkan 的纹理），没有 GL 时报 “Window framebuffer support not available”；补了一个 `wl_shm` 的帧缓冲
（`patches/sdl3-wayland-framebuffer.patch`，两块缓冲、每次更新拷一遍）。二期有了 GL 之后，SDL 默认改走纹理那条，这个补丁仍是没有 GL
时的退路。libwayland 的 libffi 换成按参数个数直接调（wasm32 上消息的参数都是一个 i32），没有移植 libffi。

第 3 步与上文不同的地方（先用最小原型量过，脚本不入库；三种浏览器在工作站的 Playwright 镜像里，同 2.3）：

- **协议留在内核的线程，显示 Worker 只画与出节拍**。上文（第 6 节）让显示 Worker 拿着整个合成器、内核只转连接上的字节。量到的是：
  两个 Worker 之间一次往返（MessageChannel，接收方空闲）在工作站上 Chromium 0.07 ms、Firefox 0.26 ms、WebKit 0.50 ms（本机 Chromium
  0.20 ms），postMessage 一次的发送方开销约 5 µs；合成器在内核线程上的开销是每帧约 4–6 µs（attach、damage、frame、commit 四条，Node，
  1280×800），接到页面上再加约 5–8 µs 发一次绘制（同样 Node 量）。搬过去之后内核每帧仍要转发客户写的那一块并收回答，与留下的协议
  开销同一量级，省不下什么；每帧跨线程的次数两种布局一样（一次绘制、一次回答），而客户的每次往返（`wl_display.sync`、注册表；SDL3
  从启动到第一帧有 3 次阻塞的往返）在搬过去的布局里都多一次跨线程。另外 `DisplayHost.read` 是同步的：显示 Worker 里要么由内核推送
  每块映射的变化（还要处理映射没了、退回读文件内容这一条），要么改成异步、多一次往返。所以改为：合成器与无头时同一份代码、同一处
  （内核的 Worker），页面建的显示 Worker 拿 canvas、读客户内存里的缓冲（内核借出那段视图，`DisplayHost.lend`，不再拷一遍）、跟
  rAF 出节拍；内核里多的只是借出与“读完之前那块内存不回内存池”（`Mm.hold`）。Firefox 155 偶尔读不出这种带共享内存的消息
  （`messageerror`），那时退回拷一份（display.md）。以后要把截图的合成与编码挪出内核线程，可以改由显示
  Worker 从 canvas 合成。
- **上传**：整块 `putImageData`，不按 damage。转换（BGRA → RGBA、预乘 → 直通）要用 Int32Array 的视图：WebKit 26.6 里 Uint32Array
  读出的高位值是浮点，1280×800 一帧要 50–60 ms，Int32 是 0.9 ms（热身的前几帧到 10 ms）。量到 1280×800 一帧转换加放进 canvas：
  Chromium 1.4 + 0.5 ms、Firefox 0.9 + 0.3 ms、WebKit 0.8 + 0.5 ms（工作站，各道同时跑），离 8 ms 很远。
- **frame 模式**：iframe 在 DOM 里一移动就重新载入，box 就没了；`Element.moveBefore()` 保得住（Chromium 153、Firefox 155 实测文档与
  Worker 都还在），WebKit 26.6 没有它，在那里只能 boot 时就把 iframe 放进容器（`frame.parent`）。另外 Playwright 的 Firefox 不往跨源的
  iframe 里送鼠标与键盘事件（一个什么都没有的跨源页面也收不到），frame 模式的真实输入在 Firefox 上没测成；WebKit、Chromium 测了。
- **窗口框由合成器命中，外壳只画**（第 3 步之二）。上文第 7 节的写法是“外壳改窗口框 → configure”，即外壳自己跟着指针、算出位置与大小
  再告诉合成器。改为：外壳的尺寸（标题栏、边、面板）随 `attach` 交给合成器，合成器把框当窗口的一部分命中，框上的按下由它开始移动、缩放
  （与客户发起的 `xdg_toplevel.move`、`resize` 同一套）、两次按下最大化；外壳画框（与 canvas 同一条布局消息摆放）、按光标，按钮只调公开的
  `update()`、`close()`。依据：外壳若自己拖，它的操作走内核的调用通道，指针却走屏幕的消息通道，两条通道之间没有先后，指针可能先到、落在
  框下面别的窗口的表面上，客户收到不该有的 enter、motion、按下；框下面的表面由谁命中也得两边一致。放在合成器里一处算、Node 里可测，
  无头时 agent 也能用 `input()` 拖标题栏（有外壳尺寸时）。代价是自己画外壳（`shell: false`）时合成器不知道它的框：拖动缩放由它自己调
  `update()` 做，框与窗口交错叠放这一版做不到。
- **剪贴板不靠权限**（第 3 步之二）。上文第 7 节：盒 → 页面用 `navigator.clipboard.writeText`，跨源 frame 要 `allow="clipboard-read;
  clipboard-write"`。最小原型（三种浏览器，页面与跨源 frame，工作站，两轮）量到：`document.execCommand('copy')`（在它同步发的 `copy`
  事件里放文本）在按键后 0、30、300 ms 三家都写进系统剪贴板，页面与 frame 一样（Chromium、Firefox 到 2 s 也行，WebKit 2 s 不行，6 s 三家都
  不行；Firefox 的 frame 没测成，Playwright 的 Firefox 不往跨源 iframe 送键）；`writeText` 在 Firefox、WebKit 到 2 s 都行，
  Chromium 无头在页面里被拒（没有授权）、在 frame 里被权限策略拦。所以先 `execCommand('copy')`、不成再 `writeText`，iframe 的 `allow` 不改。页面 → 盒仍是 `paste` 事件的 `clipboardData`，但不可编辑的焦点上
  Firefox、WebKit 把它发到文档（Chromium 发到焦点元素），粘贴的键要放过 `keydown` 的 `preventDefault`（否则没有 `paste`），并让键等到粘贴
  的文本先成为选区。读系统剪贴板的 API 一概不用（要权限或弹窗）。
- **不协商装饰的客户也给框**（第 3 步之二）：xdg-decoration 说不协商的客户“自己看着办”，盒里的简单客户却都不画框（没有框就拖不动），所以
  默认由外壳画，客户要 `client_side` 才不画。

第 2 步之余（foot）与第 4 步之一与上文不同的地方：

- **子表面提前做了**：上文把子表面放在第 4 步，foot 却离不开它（没有 `wl_subcompositor` 时起动即退出，它的叠层等画在子表面上），
  所以与输入区域、光标一起做在 foot 这一步；页面上从“每个窗口一块 canvas”改成“每个表面一块”，窗口是一个元素。
- **光标是浏览器的光标，不是页面画的**：形状直接用 CSS 的光标名，客户的图做成 `data:` 的 PNG 放进 `cursor: image-set(…)`。最小原型（三种
  浏览器，DPR 1 与 2，页面与跨源 frame；Firefox 的 frame 那一格没跑起来）里三家都认，24×24 的图从像素到设好不到 0.5 ms；frame 的 CSP 原先拦下 `data:` 图，为此放行
  `img-src 'self' data:`。页面画一个跟着指针的元素（软件光标）不受 CSP 管，但比系统光标晚一帧，不选。
- **Firefox 里粘贴的键**：Firefox 对不可编辑的焦点只在 Ctrl+V 时发 `paste`，终端用的 Ctrl+Shift+V、Shift+Insert 不发；页面在粘贴的键按下的
  那一刻让屏幕元素可编辑（`paste` 照样拦下），三家三个键都来 `paste`（最小原型）。
- **FreeType 的 setjmp 用 WebAssembly 异常**：它每画一个字形都 `setjmp`，走 box 的 Asyncify 版 setjmp 的话 foot 画字的路径全要插桩；改用
  wasm 的 sjlj（同 libvpx），foot 只为 fork 过 Asyncify。
- **字体不另下载**：DejaVu Sans Mono 取自程序包里 matplotlib 的 wheel（与 DejaVu 的发布包逐字节相同），只带常规与粗体；CJK 仍按取舍 6。

一期收尾（弹出窗口、分数缩放、LVGL）与上文不同的地方：

- **弹出窗口不是自己的一块“顶层”**：上文“每个顶层窗口（含弹出菜单、子表面）是页面里的一块 canvas”。弹出仍是一块 canvas，但放在它父窗口的元素
  里、叠在窗口自己的表面之上，没有外壳的框，不进 `windows()`：它属于父窗口，随窗口移动、提升、最小化，嵌入方的外壳不必管它；代价是
  一个低处窗口的弹出会被上面的窗口盖住（工具提示一类；有 grab 的弹出只属于有键盘的、也就是最上面的窗口）。
- **分数缩放时 canvas 按设备像素摆**：上文“canvas 的像素尺寸 = CSS 尺寸 × devicePixelRatio”。1.25、1.5、1.75 下窗口的位置落在设备像素之间，
  CSS 长度也不精确（Chromium 以 1/64 像素记），浏览器会重采样；最小原型（三种浏览器）里只有“CSS 盒是设备像素、transform 先移到设备像素的
  位置再缩小”逐像素，按 CSS 像素放的、加 `image-rendering: pixelated` 的边缘都被重采样（display.md“分数缩放”）。
- **不支持分数缩放的客户按缩放四舍五入出缓冲**，不是多数桌面合成器的上取整：1.25 下上取整的 2 倍缓冲缩小后的字边陡度 128.8、四舍五入的
  1 倍放大后 80.5（逐像素的 133.6），但 2 倍要画、要传、要转的像素是 1 倍的 3.9 倍；按“看重性能”取四舍五入，1.5、1.75 两者都是 2。
- **SDL3 的菜单不 grab**：SDL 3.4.20 的 Wayland 驱动不调 `xdg_popup.grab`，菜单的键盘只在 SDL 内部转给弹出，“点外面收起”由程序自己做（示例在
  窗口内别处按下、键盘到了别的窗口时关菜单）；grab 与逐级 `popup_done` 由 Python 的测试客户覆盖。SDL3 支持分数缩放，但只对带
  `SDL_WINDOW_HIGH_PIXEL_DENSITY` 的窗口（示例的 `--hidpi`），不带的窗口按 1 倍画、由合成器放大。
- **LVGL 的字体**：上文说 LVGL 的字体引擎可插、可借浏览器栅格化；这里只用它内置的位图字体。内置的 Montserrat 与符号的字形来自 Montserrat 与
  Font Awesome 5 Free，都是 SIL OFL 1.1（LVGL 的许可说明里没写；许可上不挡，程序包里 matplotlib 的 wheel 已带 OFL 的 STIX 字体）。为了体积，
  程序包里的示例默认只带 UNSCII 16（公有领域，块状的等宽字，没有符号）；带 Montserrat 的一份已编好、量过（`LVGL_FONTS=montserrat`）。

### 二期第 1 步：GLES → WebGL 的最小通路

已做（2026-11-23）：按 2.2 的 ② 与 3.3 做通了一条路，真实的程序在页面上画出来（[display.md](display.md)“OpenGL ES 的窗口”，
[toolchain.md](toolchain.md)“OpenGL ES”）。

- **GPU Worker**（`dist/gpu.worker.js`，按需载入，不进核心脚本；`src/gpu/worker.ts`）：每个用 GL 的进程一个。进程第一次用 GL 时开
  `/dev/gpu`（字符设备 10:242，只在有页面的宿主上有）、`ioctl` 连上，内核经 `Platform.requestGpu` 请页面（frame 模式是 frame 的文档）
  建一个，把进程的 `WebAssembly.Memory` 与一个 MessagePort 交给它（`src/kernel/gpu.ts`）；Worker 先试一个 WebGL 2 上下文，答 ready 或
  unsupported。之后每个线程第一次用 GL 时在自己的内存里分一个环（512 KiB），再 `ioctl` 把地址交过去。内核替 Worker 抓着那块内存
  （`Mm.hold`，同显示的画师），到 Worker 说“关了”为止；`execve`、退出、被杀时内核让所有环“失效”（环头的状态字，叫醒在等的线程），
  Worker 丢掉上下文后自己结束；`fork` 的子进程另要一个。
  一个 box 同时最多 8 个 GPU Worker，再要的得 `EBUSY`（EGL 起不来，程序退回软件渲染）：每个都抓着 WebGL 上下文，而一个页面留不了几个
  （Chromium 一次 16 个，超了丢最老的）；不用 frame 时 box 与嵌入页在同一个页面里，丢的可能是嵌入页自己的，要隔开就用 frame。
- **命令环**（`src/gpu/ring.ts`，C 一侧 `tools/toolchain/gles/ring.c`）：环头 64 字节（头、尾、门铃、应答、大小、状态、魔数、版本、
  结果 8 个字），命令是 `op | 字数 << 16` 加参数字，放不下就用 PAD 跳回开头。每写 32 KiB、要等应答或等空位时按一次门铃；要结果的命令
  由 Worker 写结果、把“应答”字设成读到的位置，进程先空转 2 万次再 `futex` 等（每段 10 ms，中间看信号）。Worker 空转 0.5 ms 再
  `waitAsync` 门铃，读到一次交换（`eglSwapBuffers`）或做满 8 ms 就让出这个任务，好让浏览器出帧。命令表只有一份（`src/gpu/commands.ts`），
  C 的头文件 `commands.h` 由 `tools/gen-gles.mjs` 生成（单元测试核对是最新的）。
- **隔离**：Worker 只拿到它那个进程的内存。环头不对（不在 64 字节边界、魔数或版本不对、大小不是 4 KiB–16 MiB 的 2 的幂、出了内存）
  `ioctl` 就拒（`EFAULT`、`EINVAL`；一个进程最多 256 个环，再多 `ENOSPC`）；读到没有的 op、字数越界的命令，这个环作废、等它的线程醒来
  得到“丢了”，别的环照常；指针越出内存是 `GL_INVALID_VALUE`（照样应答），WebGL 自己抛的异常也记成 `GL_INVALID_VALUE`。
- **EGL 与 GLES**：C 写、静态链接的 `libEGL.a`、`libGLESv2.a`（Khronos 的头文件；自己的代码 Apache-2.0 OR MIT）。EGL 1.5：Wayland
  （`wl_egl_window`）、surfaceless（`EGL_MESA_platform_surfaceless`）、pbuffer；6 个配置（RGBA8888/RGB888，有无 depth24/stencil8，4×
  多重采样）；ES 2.0、3.0 的上下文都放在 WebGL 2 上；`eglSwapInterval` 0 或 1；窗口改大小走 `wl_egl_window_resize`。GLES 2.0 的 142 个
  入口都有，ES 3.0 另有 33 个（缺的见下）。
- **示例**：`gles2-demo`（转动的贴图三角形，按键换背景，`--frames N` 后退出并打出帧时间）、mesa-demos 的 `es2gears`（eglut 的 Wayland
  部分换成自己的，不要 libdecor）、`sdl3-gl-demo`（SDL3 的 OpenGL ES 2 渲染器与软件渲染器画同样的帧）。

与上文不同的地方（每条先用最小原型或测试定，脚本不入库）：

- **ES 2 的上下文也放在 WebGL 2 上**（3.3 原写 ES 2 → WebGL 1）：一条执行路径；WebGL 2 照收 GLSL ES 1.00。`glGetString(GL_VERSION)`
  两种上下文都报 `OpenGL ES 3.0 (WebGL 2.0 …; h5box)`，与 Mesa 对 2.0 的请求给 3.x 的上下文一样。
- **默认帧缓冲是 Worker 里的一个帧缓冲对象，`eglSwapBuffers` 时才 blit 到 canvas 上**（3.1 原以为照 `preserveDrawingBuffer` 直接画）：
  Chromium 在任何画过的任务结束时就把 Worker 的 WebGL canvas 送去显示，一帧的命令分在几个任务里读时，页面上出现画了一半、被清掉的帧；
  截图也读不到。代价是每帧一次 blit（Emscripten 的 `OFFSCREEN_FRAMEBUFFER` 同样做）。
- **Chromium 153 里 blit 到 canvas 的默认帧缓冲，从第三帧起就丢了**，除非先清一次：最小原型（Worker 里自己的帧缓冲 → canvas）里
  blit、先绑两个目标再 blit、放进 rAF 都只见前两帧；先 `clear` 默认帧缓冲、开 `preserveDrawingBuffer`、改画一个贴图的四边形都行。取先
  `clear`（写掩码临时全开，之后还原）。
- **Firefox 155：Worker 在 rAF 之外画的 WebGL 帧，`flush()` 之后才显示**（原型里不 flush 一直是白的，加一个空的 rAF 也没用）；每次交换
  后 `flush()`。
- **上下文直接建在页面转来的 canvas 上**，不是 Worker 自己的 canvas 加 `transferToImageBitmap`：原型里每帧 CPU 一侧直接画 0.021 ms
  （Firefox 0.045 ms），送 ImageBitmap 2.0 ms（Firefox 1.9 ms）。送 ImageBitmap 只留给“上下文先跟别的表面当前过”这种少见的情形。
- **小数据进环的门槛是 32 KiB**（2.2 原写“≤ 64 KiB，待定”）；更大的按指针，Worker 直接读进程内存，调用等它读完。
- **截图里的 GL 窗口是它最后交换的那一帧**：Worker 留着那一帧的颜色缓冲，`box.display.screenshot()` 当即读回（`readPixels`）；没交换过或
  刚改大小时才等下一次交换，1 s 内没有的窗口不画进去（内核日志里说一句）；读回另有 10 s（[display.md](display.md)“OpenGL ES 的窗口”）。
- **EGL 的原生类型取 Wayland 的指针**：WALI 的 `long` 是 64 位、指针 32 位，Khronos 头文件在 Unix 上默认的 `EGLNativeWindowType`
  （`unsigned long`）与 `struct wl_egl_window *` 大小不同；先包含 `wayland-egl.h` 的文件与没包含的看到的类型就不一样（es2gears 的
  eglut 两个文件对同一个结构的布局不同，跑起来是 “function signature mismatch”）。`egl.pc` 给 `-DWL_EGL_PLATFORM`，库自己用
  `_Static_assert` 核对，客户要用 `pkg-config --cflags egl`。
- **libGLESv2 直接导入 WALI 的 `SYS_futex`**：用 libc 的 `syscall()` 会把所有系统调用（含 `SYS_fork`）链进来，prepare-wasm 就要给整个
  程序做 Asyncify（gles2-demo 大 33%）。

WebGL 与 GLES 的差（3.1）这一步怎么处理的：客户端顶点数组与客户内存里的索引在画的时候按用到的范围传（`h5ClientArray`）；名字由库
给、Worker 第一次用时建对象；uniform 位置是每个程序从 1 起的整数（Emscripten 的做法）；`GL_NUM_PROGRAM_BINARY_FORMATS`、
`GL_NUM_SHADER_BINARY_FORMATS` 是 0，`glShaderBinary` 是 `GL_INVALID_ENUM`；扩展名按 WebGL 实际有的换成 GLES 的名字，外加 WebGL 2 核心
已有的几个 OES/EXT；`glGetError` 先报库自己发现的，再问 Worker（一次往返）；WebGL 的上下文丢了是 `GL_CONTEXT_LOST`。**没做的**（链接
时找不到，`eglGetProcAddress` 给 NULL）：ES 3.0 的 3D 与数组纹理、采样器对象、查询、变换反馈、同步对象（`glFenceSync` 等；EGL 的
fence 由 `glFinish` 顶）、`glMapBufferRange`/`glUnmapBuffer`、程序二进制、非方阵的 `glUniformMatrix*x*`、`glGetInteger64v` 等整数与
带下标的查询、`glTexStorage3D`、`glInvalidateSubFramebuffer`、`glGetInternalformativ`，共 71 个（第 2 步补上了）；ES 3.1 起都没有。EGL 不做的：ES 1、
桌面 GL、OpenVG 的上下文，共享对象的上下文（`EGL_BAD_MATCH`），pixmap 表面，EGLImage，读与画不同的表面（`EGL_BAD_MATCH`），一个
GPU Worker 至多 4 个上下文（Chromium 的上限，再多 `EGL_BAD_ALLOC`）。

**没有 WebGL 的地方**：Node 下没有 `/dev/gpu`，Playwright 的 WebKit（26.6，Linux）Worker 里没有 WebGL 2，GPU Worker 答
unsupported、`ioctl` 得 `ENODEV`。两处 `eglInitialize` 都返回 `EGL_FALSE`、`eglGetError()` 是 `EGL_NOT_INITIALIZED`，stderr 说一次
“libEGL: no GPU here (/dev/gpu: …)”；SDL3 不点名渲染器时退回软件渲染。真 Safari 上 Worker 里有没有 WebGL 2 见第 9 节。Firefox 不让
OffscreenCanvas 跨源进出（2.3 E5）在这里碰不到：frame 模式下屏幕与 GPU Worker 都在 frame 的文档里，canvas 不出这个源。

数字（本机 Chromium 153，4 核，SwiftShader；`tests/e2e/steps/95-display-gl.mjs` 打出的；工作站的见 [display.md](display.md)“数字”）：

| 项 | 数 |
| --- | --- |
| 原型（JS 的生产方，工作站）：每条命令，成批 100 条 | Chromium 生产方 36–46 ns、端到端 55–62 ns；Firefox 56–67 ns、91–116 ns（直接调 `uniform4f` 53–64 ns、68–73 ns） |
| 原型：同步往返（消费方先空转 0.05 ms 以上） | Chromium 中位 < 5 µs；Firefox < 20 µs（计时精度 20 µs） |
| 程序写一条 `glUniform4f`（C，20000 条放得下） | 107 ns |
| 端到端，每条（20 万条，环装不下，Worker 的速度） | 271 ns：WebGL 的 `uniform4f` 约 125 ns（CDP 的采样），其余是解码与分派（Node 里不带 WebGL 量是 90–130 ns） |
| 往返（`glFinish`） | 中位 4.9 µs，p90 10 µs；`glGetError` 130–140 µs（WebGL 自己的 `getError` 就是这么慢） |
| 三角形，交换间隔 0 | 两次交换之间中位 0.05 ms（浏览器显示至多 60 帧） |
| 三角形，交换间隔 1 | 平均 16.41 ms、中位 16.68 ms、p95 17.70 ms（跟页面的帧） |
| 从进程起动到第一帧 | 149 ms |
| 键到帧 | 程序里从键到达到画出它的那一帧结束 16.7 ms；页面 keydown 到截图里看见 87 ms（含 Playwright 截图本身） |
| SDL3（200 个精灵，VSync） | OpenGL ES 渲染器每帧 16.65 ms、进程 CPU 0.06 ms；软件渲染器 16.67 ms、2.72 ms |
| 体积 | `gpu.worker.js` 38 975 字节（gzip -9 12 561）；链进程序的 libEGL+libGLESv2 代码 13 KiB（gles2-demo，只链用到的）到 33 KiB（SDL3 经 `eglGetProcAddress` 全链）；gles2-demo.wasm 136 KiB、es2gears.wasm 121 KiB、sdl3-gl-demo.wasm 1.9 MiB |
| GPU Worker 的内存 | JS 堆用了 1.5 MB（共 3.75 MB；三角形在画时，CDP `Runtime.getHeapUsage`）；WebGL 在 GPU 进程里的部分没量 |

与原型比：程序一侧（C）写一条在工作站上 19.5–28.8 ns，比原型的 JS 生产方（36–46 ns）快；端到端每条工作站 143–158 ns（Firefox 154–158 ns），
是原型（55–62 ns，消费方只认一种命令）与直接调 WebGL（53–64 ns）的 2.5 倍上下，差在解码与分派；本机 271 ns 与原型在本机的 159–306 ns
相当。一帧几千条命令是 1 ms 上下。

### 二期第 2 步：ES 3.0 补齐、执行端提速、两个真实程序

已做（2026-11-23）：

- **ES 3.0 补到 WebGL 2 能给的程度**：第 1 步缺的 71 个入口都有了（采样器、查询、同步对象、`glMapBufferRange` 一组、3D 与数组纹理、
  变换反馈、统一块、非方阵矩阵、整数属性、64 位与带下标的查询、`glGetInternalformativ`、`glInvalidateSubFramebuffer`、程序二进制），
  像素打包与解包缓冲按偏移传数据。`build-gles.sh` 核对 `GLES3/gl3.h` 的每个函数库里都有；`gles3-check` 在真实的 WebGL 上逐类核对 12 项。
  - 其中 vertex-arrays（反复建删顶点数组对象，抓“库随调用越来越慢”）只计库的一份（`apps-flk2` 起）：每段 5000 次（220 KB，环 512 KiB
    装得下），段前 `glFinish` 让 Worker 追上，前 3 段最快的对后面 8 段最快的，后者不到前者 2 倍就算过；不到时再量 8 段，至多 4 回，
    最后仍到 3 倍才算失败（机器忙的一阵会过去，留着东西的库每回都更慢；本机 4 核空载时 40 轮里有 6 轮那 8 段都在 1.7–1.98 倍）。开头先用
    不留东西的同一个绑定把环转一圈：没转过一圈时写得比之后快（空载 0.065 对 0.08 µs）。
    原来按后一半每次的绝对耗时判（10 µs 内）：2 万次装不下环，量的其实是 Worker 的速度，前一半先填空环，前后之比本来就在 2 上下，
    机器一忙就过线（门槛里一次 11.67 µs，前一半 5.65）。工作站同一个 Chromium 里新旧程序（`apps-g12e`、`apps-g13b`）交替各 40 轮，
    空载、CPU 负载、GL 负载、两样都加：后一半的中位 2.16 对 2.16、4.77 对 4.53、2.87 对 2.88、10.61 对 8.55 µs，前后之比都在 2.0–2.3，
    新程序没有变慢；两样都加时两者各有一半过 10 µs。改后（同样的量法，最后定的 3 倍之前按 2 倍判的那一版与它的数一起算）：工作站
    Chromium 空载 60 轮、两样都加 60 轮，Firefox 各 45 轮，本机 Chromium 空载与负载 120 轮，全过，都是第一回就过（比值中位 0.91–1.02）；
    去掉 c0300be 的修复（删顶点数组对象时不摘链表）的库每轮都失败（空载 44 轮比值约 59，两样都加 12 轮 10–38）。旧判定在两样都加的负载
    下 Chromium 三组 40 轮各失败 15、16、12 轮（另一组 20 轮一轮没败）。
  - 栅栏与查询（3.1）：WebGL 的结果要等浏览器转过一轮（WebGL 2 §5）。`glClientWaitSync`（超时大于 0）与 `GL_QUERY_RESULT` 在 Worker 里
    不前进环、让出这一轮再看，超时按单调时钟；等之前 flush 一次（Firefox 对没 flush 的 fence 不保证完成）。`glWaitSync` 只收
    `GL_TIMEOUT_IGNORED`（WebGL 的 `waitSync` 本来什么也不做）。
  - `glMapBufferRange`（3.1）：进程里的一份拷贝；要读或只写一部分时先由 Worker 读回（一次往返），解除映射或显式 flush 时按
    `glBufferSubData` 送回；`GL_MAP_UNSYNCHRONIZED_BIT` 照收、没有意义（拷贝总是一致的）。映射的状态与指针由库答。
  - ETC2/EAC（ES 3.0 核心，没有扩展名）：浏览器有 `WEBGL_compressed_texture_etc` 就开；ETC1 列作 `GL_OES_compressed_ETC1_RGB8_texture`。
- **WebGL 2 给不了的，照 3.1 报 GL 错误**：程序二进制没有格式（`GL_NUM_PROGRAM_BINARY_FORMATS` 0，`glGetProgramBinary`
  `GL_INVALID_OPERATION`、`glProgramBinary` `GL_INVALID_ENUM`，`GL_PROGRAM_BINARY_RETRIEVABLE_HINT` 照记）；整数的客户端顶点数组
  （`glVertexAttribIPointer` 不绑缓冲）与“客户端顶点数组配缓冲里的索引”是 `GL_INVALID_OPERATION`；`GL_TEXTURE_SWIZZLE_*`、
  `GL_PRIMITIVE_RESTART_FIXED_INDEX`（WebGL 总是开）照 WebGL 是 `GL_INVALID_ENUM`；浏览器没有 ETC 时那些格式 `GL_INVALID_ENUM`
  （不在 CPU 上解压）；`glGetInternalformativ` 只有 `GL_SAMPLES` 与由它数出的 `GL_NUM_SAMPLE_COUNTS`。
- **执行端**（先量后改，脚本不入库）：Node 里不带 WebGL 的解码与分派每条 67–97 ns，CDP 采样里时间在逐个参数按字母解码、每条的
  `try/finally`、Map 套 Map 的对象表、每条一次的原子读；环装不下时写与读不能重叠。改为由命令表生成的 `switch`（`src/gpu/dispatch.ts`，
  frame 的 CSP 不许运行时生成代码）、成批读、每读完八分之一环就把位置还给写的一方；C 一侧记着读到的位置，每写 4 KiB 或按门铃才更新
  头（少做全屏障的原子写）。之后 Node 里解码与分派每条 20–28 ns。改前后的 WebGL 调用序列逐条比对（`tests/unit/gpu-calls.json`）。
- **在进程一侧答的查询**：
  - `h5Snapshot` 一次取回 `SNAPSHOT`（`src/gpu/commands.ts`）列的值，库照 `glGet*`、`glIsEnabled` 的写法答：状态是活动纹理单元、程序、
    2D 纹理、采样器、数组与索引缓冲、顶点数组、画的帧缓冲的绑定，视口与剪刀框，混合的 6 个值，8 个能力开关；上限 28 个。上限取到就
    一直用，状态到下一条可能改它的命令（除查询以外的任何命令）为止；设成已是的纹理单元的 `glActiveTexture` 不算改。不在表里的、64 位的
    照旧问 Worker（一次往返）。
  - 表为什么只有这些：Worker 取每个值调一次 `getParameter`，Chromium 153 对混合、剪刀框、能力开关、面、深度、写掩码、打包对齐等一次
    125–140 µs（同步问 GPU 进程），Firefox 155 几乎每个 75–95 µs；`isEnabled` 两家都不到 0.1 µs。所以能力开关用 `isEnabled`，上限每个
    上下文只读一次，状态只收每帧备份、还原状态的代码（Dear ImGui 的 OpenGL 3 后端）要的；全收时 ImGui 在工作站 Chromium 上每帧
    两轮 17.49、17.65 ms，收窄后六轮 16.64–18.03 ms（四轮在 16.9 以下），差别在噪声边上。
  - `glGetError`：库自己的错误先报；自上次答“没有错误”以来一条命令也没放进环，就本地答 `GL_NO_ERROR`。
  - `eglMakeCurrent` 之后都作废（按线程计）。
- **两个真实程序**（只在程序包里，镜像点名时才进）：
  - **raylib 6.2**（最新稳定版）走它的 GLFW 平台、GLFW 的 Wayland 后端，GLES 3.0，示例 `raylib-demo` 是自己写的（球、点击、空格换背景）。
    取 GLFW 不取 SDL 平台：GLFW 不 fork，不过 Asyncify（预处理后 814 KB）；SDL 的消息框会 fork，整个程序要过 Asyncify（同样链 SDL3 的
    imgui-demo 因此由 2.71 MB 涨到 3.55 MB）；GLFW 一侧的改动只是一个文件：它按名字 `dlopen` 库，`glfw-modules.c` 给出链进来的函数表。
  - **Dear ImGui 1.93.0**（最新稳定版）自己的 SDL3 + OpenGL3 示例，`main.cpp` 原样，`IMGUI_IMPL_OPENGL_ES3`，链 `build-gles.sh` 的 SDL3。
  - 撞到的缺口（各带测试）：GLFW 按版本 3 绑 `wl_compositor`，它的表面没有 `damage_buffer`，EGL 一律发、连接被断（改为按表面的
    版本发 `damage`）；ImGui 的示例 `SDL_Init(SDL_INIT_VIDEO | SDL_INIT_GAMEPAD)`，SDL3 编时关了手柄子系统、起动即退出（改为开，
    它的 Linux 驱动在盒里找不到设备，sdl3-gl-demo 大 11%）；ImGui 每帧的快照在 Worker 里要 4.4 ms（见上）；Firefox 里 GL 窗口的帧
    几秒后就不再上页面（第 1 步起就有，以前的步骤几秒内就结束）：页面的 canvas 经内核的 Worker 转给 GPU Worker，Firefox 155 在转手的
    Worker 放掉它（垃圾回收）之后不再显示——最小原型里转手的 Worker 不留它 4 s 后变空、有回收时立刻变空，留着就一直在；改为内核
    留着它，到这个进程 exec 或退出。
  - 不是缺口的：raylib 每帧读一次键与按钮的状态，同一帧里按下又松开（Playwright 默认）它看不到“按下”；ImGui 点过之后导航光标隐藏，
    空格不触发、要先按方向键；GLFW 起动时说找不到组合键表（`/usr/share/X11/locale`，[display.md](display.md)“以后”）、平台不给窗口
    位置，只是警告。

数字（工作站，Playwright 镜像里的 Chromium 153 与 Firefox 155，没有 GPU；每条命令的“前”是 518a75b 与它的 gles2-demo，与“后”交替跑
5 轮，最终的库另跑 3 轮是 Chromium 66–72 ns、Firefox 96–107 ns；程序的数字是 3–4 次各两轮；脚本不入库）：

| 项 | Chromium 前 → 后 | Firefox 前 → 后 |
| --- | --- | --- |
| 端到端每条（20 万条 `glUniform4f`，环装不下） | 137–150 → 76–86 ns | 151–184 → 95–102 ns |
| 程序写一条（2 万条，环放得下） | 24.2–25.8 → 20.8–22.2 ns | 43–47 → 20–26 ns |
| `glGetError`：要问 Worker 的 / 本地答的 | 150–190 µs / 测不出（盒里时钟一格 5 µs 以下） | 80–120 µs / 测不出（一格 20 µs） |
| `glGetIntegerv`：问 Worker 的 / 快照里的 | 165–185 µs / 测不出 | 120–140 µs / 测不出 |
| raylib-demo：每帧平均、中位、p95（交换间隔 1） | 16.57–16.61、16.66–16.67、16.89–16.98 ms | 16.61–16.66、16.86–16.94、17.30–17.48 ms |
| raylib-demo：起动到第一帧；页面 keydown 到看见（程序里的部分） | 63–76 ms；55–56 ms（16.6–16.9 ms） | 80–122 ms；39–41 ms（16.6–17.1 ms） |
| imgui-demo：每帧（快照收窄前 → 后）；每帧快照 | 两轮 17.49、17.65 → 六轮 16.64–18.03 ms；1.00 次 | 16.68 → 16.63–16.68 ms；1.00 次 |
| imgui-demo：起动到第一帧；页面 keydown 到看见 | 178–209 ms；60–93 ms | 123–167 ms；58–60 ms（修了 Firefox 的缺口之后量的） |
| 体积：`gpu.worker.js`（gzip -9） | 38 975 → 56 786 字节（12 561 → 16 450） | |
| 体积：预处理后（gzip -9） | raylib-demo.wasm 814 396（274 064）、imgui-demo.wasm 3 548 628（1 154 691）、gles3-check.wasm 112 284（44 227）；gles2-demo.wasm 136 289 → 139 890、sdl3-gl-demo.wasm 1 994 777 → 2 215 599 | |

本机（4 核，SwiftShader）Chromium 上 imgui-demo 每帧 33–35 ms：GPU Worker 85% 以上的时间空着，慢在进程与软件渲染争 4 个核，工作站上没有。
页面 keydown 到看见是 Playwright 截一小块图轮询的，含截图的时间。

## 1. “操作系统 UI”的几种形态

| | A 页面里的桌面外壳 | B1 盒里的 Wayland 合成器（Weston/wlroots 编成 Wasm） | B2 JS 合成器、盒里跑标准客户端 | C X11 | D 单工具包全屏 | E 自定的窗口协议 + 各工具包写后端 |
| --- | --- | --- | --- | --- | --- | --- |
| 合成在哪 | 浏览器 | 盒里一个进程，再交给浏览器 | 浏览器（每个表面一块 canvas） | 盒里的 X 服务器 | 不合成（一块全屏） | 浏览器 |
| 软件绘制的像素拷几次 | — | 客户内存 → 合成器内存（内核代拷，进程间没有共享内存）→ 合成 → 上传：3 次 | 上传 1 次（显示 Worker 直接读客户的映射） | X 服务器收图（MIT-SHM 同样没有共享内存，走套接字）→ 上传：2–3 次 | 上传 1 次 | 上传 1 次 |
| GL 程序的帧 | — | 各进程的 WebGL 上下文不能共享纹理，要经 ImageBitmap 进合成器再画一遍 | 0 次 CPU 拷贝：客户的上下文就画在窗口的 canvas 上 | 没有 GLX（WebGL 不是桌面 GL） | 0 次 | 0 次 |
| 输入到出帧多出的环节 | — | 多一个进程、一次套接字往返、多一帧合成 | 页面事件 → 显示 Worker（亚毫秒）→ 客户；与原生 Wayland 相当 | 同 B1，另有 X 协议的往返 | 最少 | 同 B2 |
| 盒内多出的下载 | 无 | Weston 5.0 MB + libweston 1.5 MB，另有 pixman、cairo、xkbcommon（Debian 安装大小，Wasm 估计同量级） | 每个程序带 libwayland-client（94 KB）、libxkbcommon（317 KB） | Xvfb 4.5 MB 或 Xorg 6.3 MB，另加窗口管理器与字体 | 只有工具包 | 只有工具包 |
| 能跑的现成程序 | 只有网页（已有 Portal） | Wayland 程序 | Wayland 程序；X11 程序经 Xwayland | X11 程序 | 展台类工具包（要模拟 fbdev 或 DRM/GBM） | 只有写了后端的工具包 |
| 自己要写的 | 外壳 | Weston 的浏览器后端，外加内核为共享映射开例外 | 合成器（约 3–6 千行 TS，估计）与外壳 | X 服务器的移植与显示后端 | 设备模拟 | 每个工具包一个后端：SDL、GLFW 各数千行，Qt QPA、GTK GDK 各上万行（估计），winit 难进上游 |
| 维护 | 低 | 高（跟 Weston 版本） | 中（协议稳定、按需加扩展） | 高、没人在往前走 | 低 | 高（跟 N 个上游） |

**要下载的体积**（网页版是各项目官方示例的实测或官方文档的数；原生库是 Debian trixie amd64 的安装大小，盒里编成 WALI 的大小估计同量级；
盒里的程序用到一个 `.wasm` 就要整个取下、编译，[status.md](status.md)“性能与下载体积”）：

| 工具包 / 组件 | 量的是什么 | 原始 | gzip -9 | 许可 |
| --- | --- | --- | --- | --- |
| raylib | 官方示例 `core_basic_window`（Emscripten）的 wasm；另有 JS 177 / 43 KiB | 105 KiB | 45 KiB | zlib |
| SDL3 | 官方示例 `renderer/01-clear`、`demo/01-snake` 的 wasm；另有 JS 184 / 44 KiB | 812–818 KiB | 244–246 KiB | zlib |
| Slint | 官方三个示例（wasm-bindgen）的 wasm | 3.9–4.1 MiB | 1.6–1.8 MiB | GPLv3 / 免版税（不含嵌入式）/ 商业 |
| egui | `eframe_template` 的 wasm（JS 146 / 22 KiB）；完整演示 11.5 / 4.4 MiB | 7.4 MiB | 3.0 MiB | MIT / Apache-2.0 |
| Qt 6.12 | 官方文档：helloglwindow；wiggly widget 是 4.3 MB（gzip） | — | 2.8 MB | LGPL / GPL / 商业 |
| Flutter | 官方文档：渲染器本身 CanvasKit 约 1.5 MB、skwasm 约 1.1 MB（下载量） | — | 约 1.1–1.5 MB | BSD-3 |
| LVGL | README：典型界面约 200–300 kB 闪存、100 kB 内存（MCU 上） | 约 0.2–0.3 MB | — | MIT |
| Dear ImGui | 没有可量的官方网页示例（估计几百 KB） | — | — | MIT |
| GTK 4（原生） | libgtk-4 11.3 MB + glib 4.4 + cairo 1.4 + harfbuzz 1.3 + freetype 1.0 + fontconfig 0.6 + pango 0.6 | 约 20.6 MB | — | LGPL |
| Qt 6 Widgets（原生） | QtCore 6.5 MB + QtGui 11.3 + QtWidgets 8.6；Qt Quick 另 8.3 | 约 26.4 MB | — | LGPL / GPL / 商业 |
| 盒里的显示服务器（原生） | Weston 5.0 + libweston 1.5；Xvfb 4.5；Xorg 核心 6.3；TigerVNC 服务器 2.9 | 2.9–6.5 MB | — | MIT / MIT / GPL |

表里的 egui 是网页构建。盒内四个 eframe 示例的体积和帧时间见 [webgpu.md](webgpu.md#eframe-037-第-4-项)。
| Wayland 客户端库（原生） | libwayland-client 94 KB、libxkbcommon 317 KB | 0.4 MB | — | MIT |

**选 A + B2（含 E 的窗口模型、D 作为全屏模式）**，不选的理由：

- **B1**：进程之间没有共享内存（[architecture.md](architecture.md)“进程之间”），而 `wl_shm` 正是“客户与合成器共享映射同一个
  memfd”。合成器 `mmap` 客户的池子会撞上内核现行的规则（一个活着的进程可写地共享映射着、另一个再映射 → `ENODEV`），即便放开，
  每次提交也只能由内核整块拷过去（一帧 1080p 的 RGBA 8 MB，本机 `TypedArray.set` 0.76 ms），合成完再上传一次；GL 客户的帧要从
  它的 WebGL 上下文经 ImageBitmap 进合成器的上下文，再被浏览器合成一次。多一层合成器、多一帧延迟、多 6–10 MB 下载，换不来什么。
- **C**：X 服务器大（同上），GLX 在浏览器里没有底，现代工具包默认走 Wayland；X11 程序以后用 Xwayland（无根模式，每个 X 窗口变成
  一个 Wayland 表面）接进 B2 即可。
- **D 单做**：最便宜的是 `/dev/fb0` + evdev（估计 1 人周），但只能一个全屏程序、没有损伤区域（每帧整屏上传）、输入法与布局都要另做；
  展台类工具包（Qt eglfs、SDL kmsdrm、raylib DRM、Slint linuxkms、flutter-pi）多数要 DRM/KMS + GBM + EGL，模拟量比 B2 的核心还大。
  在 B2 里一个全屏的 `xdg_toplevel` 就是 D。
- **E 自定协议**：开头省掉 `xdg-shell` 的状态机与 xkb 键表，但每个工具包一个后端要长期跟上游；最后为了 GTK、Qt 还得补 Wayland。
  不如一开始就讲 Wayland（只实现用得到的部分）。

**现成项目能借鉴什么**（只借思路的注明了原因）：

| 项目 | 做法 | 许可 | 借什么 |
| --- | --- | --- | --- |
| Greenfield | 浏览器里的 Wayland 合成器，TypeScript + WebGL；本地 Wasm 客户只支持 shm，GL 客户未做；远程程序走视频流 | AGPL-3.0 | 只看设计（AGPL 不能进页面脚本）：协议对象模型、用 rAF 发 `frame` 回调 |
| WebVM 2.0（CheerpX） | 模拟 `/dev/dri/card0` 与 KMS，Xorg 不改，i3；只支持 2D，3D 打算走 WebGPU | 前端 Apache-2.0，CheerpX 闭源 | 说明“模拟 KMS 跑 Xorg”可行但只到 2D |
| GTK Broadway | GTK 自己的浏览器后端，GTK 跑在服务器上、经 WebSocket 把每个顶层窗口画成页面里单独的元素 | LGPL | 窗口与页面元素一一对应的先例；GTK 没有 Wasm 版的 GDK 后端 |
| Qt for WebAssembly | 每个容器元素是一个 `QScreen`；无障碍靠“影子”HTML 元素；剪贴板要用户手势 | LGPL/GPL/商业 | 剪贴板、无障碍、字体的处理办法 |
| daedalOS / OS.js / Puter | 网页桌面（窗口、任务栏、文件管理） | MIT / BSD-2 / AGPL-3.0 | 外壳的交互，前两个可以借代码 |
| noVNC、Xpra HTML5 | 远程桌面的网页客户端 | MPL-2.0 | 只能作为盒内程序的资源，不进页面脚本；可用来零代码验证（Xvnc + noVNC 经 Portal），不作产品路线 |
| virtual-webgl | 多个“虚拟”WebGL 上下文共用一个真上下文 | BSD 式 | 上下文共享与绕开上下文个数上限 |

## 2. 图形 API 放在哪个线程

### 2.1 约束

进程的 Worker 在系统调用里 `Atomics.wait`，程序跑着就不回事件循环（[architecture.md](architecture.md)“架构”）。实测（E1，Chromium 153，
无头 shell 与完整版结果相同）：

| 进程式 Worker 画完后阻塞 0.7 s，期间截页面 | 阻塞时 | 回到事件循环后 |
| --- | --- | --- |
| 转过来的 OffscreenCanvas，WebGL2 | 空白 | 出现 |
| 转过来的 OffscreenCanvas，2D | 空白 | 出现 |
| 同上，调 `commit()` | 方法不存在 | 出现 |
| 自建 OffscreenCanvas → `transferToImageBitmap()` → `postMessage` → 页面的 `bitmaprenderer` | **出现** | 出现 |

另两种浏览器（工作站，2.3）：WebKit 26.6 与 Chromium 一样，转过来的 2D 画布阻塞时空白、回到事件循环后出现，送 ImageBitmap 的那条
阻塞时也出现（它的 Worker 里没有 WebGL，只测了 2D）；Firefox 155 里转过来的 WebGL2、2D 在阻塞时就出现。所以要照顾到的仍是
Chromium 与 WebKit 的行为。

此外：WebGPU 的 `requestAdapter`、`requestDevice`、`mapAsync`、`onSubmittedWorkDone`、`popErrorScope`、`createRenderPipelineAsync`、
`device.lost` 都是 Promise；WebGL 2 规范要求 fence 与查询的结果“不在发出它的那一帧内”就绪（§5 “Sync objects' results…”
“Queries' results…”），`clientWaitSync` 的超时有上限；Chromium 里嵌套的 Worker 没有 `requestAnimationFrame`（E8；Firefox、WebKit 有）。

### 2.2 三种做法

| | ① 进程 Worker 里直接调（换帧、等待处让出） | ② GPU Worker 持有上下文，进程写命令环 | ③ 混合（GLES 直调 + ImageBitmap 出帧，WebGPU 走 ②） |
| --- | --- | --- | --- |
| 让出靠什么 | JSPI（或全程序 Asyncify） | 不用让出：进程只阻塞，GPU Worker 自己转事件循环 | GLES 不让出，WebGPU 同 ② |
| 每次调用 | 直接调 WebGL：`uniform4f` 56–96 ns；JSPI 一次挂起 0.2 µs（Promise 已兑现）到 4.6–6.4 µs（等一个任务） | 写环 48–93 ns（JS），成批时端到端 61–105 ns；要结果的往返 4–30 µs，空闲后的第一次 5–95 µs（中位） | GLES 同 ①，WebGPU 同 ② |
| 上传要不要多拷 | 不用（WebGL/WebGPU 收共享内存上的视图） | 小数据拷进环（Wasm 里 memcpy）；大数据改成同步、由 GPU Worker 直接读进程内存，不多拷 | 同 ① / ② |
| fence、查询、`mapAsync` | 要在换帧处让出才前进 | 自然前进；等待就是进程阻塞到 GPU Worker 回答 | GLES 的 fence 仍要让出 |
| 多线程 GL | 上下文钉死在一个 Worker；不能换线程 `eglMakeCurrent`，不能共享 | 任何线程都写自己的环；换线程、共享上下文（虚拟上下文）都能做 | 同 ① |
| 对程序二进制的要求 | 入口要经 `WebAssembly.promising` 包装；挂起的栈上不能有 JS 帧（规范：有就陷入），信号处理函数、Asyncify 倒带经过运行时的 JS，在那里挂起不行；没有 JSPI 就要全程序 Asyncify（+25%–70% 体积、慢 30%–76%） | 无 | GLES 部分无要求（出帧走 ImageBitmap），但等 fence、查询仍要让出 |
| 浏览器 | JSPI：Chrome 137（2025-05）、Firefox 153（2026-07）、Safari 27（2026-09） | OffscreenCanvas 的 WebGL：Chrome 69、Firefox 105、Safari 17；Worker 里的 WebGPU：见 2.4 | 同左两列 |
| 上下文个数 | 每进程 ≤ 4（Chromium 每 Worker 上限） | 每个 GPU Worker ≤ 4，按进程分 Worker | 同 ① |
| 代价 | 改运行时的入口与信号路径；旧浏览器没有 | 每个图形进程多一个 Worker（毫秒级启动、几 MB）；要写编解码两侧 | 两套路径 |

**推荐 ②**。① 的收益（省掉一次线程跳转）在测量里看不出来：成批时瓶颈在 WebGL 自身；它的代价落在程序二进制与运行时上，
且 fence、查询、`mapAsync` 都要求程序在恰当的地方让出，而 GL 程序习惯 `glClientWaitSync` 或忙等查询。浏览器的 GPU 进程本来
就是 ②：Chromium 里 `getError` 一次 83–120 µs（E4，SwiftShader），WebGL 程序本就该少做同步查询。JSPI 已三家齐，可留作以后的
快路（例如只给“GLES 直调 + ImageBitmap 出帧”的单线程游戏），先不做。

**② 的细节**：

- **环放在进程自己的线性内存里**（每线程一个，库在第一次用时 `mmap`），内核把这个进程的 `WebAssembly.Memory` 交给它的 GPU Worker
  （同 [WebCodecs 设备](architecture.md#webcodecs-设备) 把进程内存的视图交给宿主）。门铃与回答用同一块里的字（`Atomics.notify` /
  `waitAsync`，沿用 `shared/wait-async.ts` 的判据与内核的“空转一会儿再等”）。内存增长后 GPU Worker 重新取 `memory.buffer`。
- **GL 的语义是“调用返回时数据已取走”**，所以异步的命令不能只带指针：≤ 64 KiB（阈值待定）拷进环；更大的（纹理、缓冲）发同步命令，
  GPU Worker 用进程内存的视图直接调 `texImage2D`/`bufferData`/`writeBuffer`，进程等它回答。兼容数据说 WebKit 的 WebGL 不收共享
  内存上的视图，要先拷进一块普通的 ArrayBuffer；Playwright 的 WebKit 26.6 在页面线程上实测是收的（E2），它的 Worker 里又没有
  WebGL（见“结论与建议”），真 Safari 上再核对。
- **少做同步**：仿 Chromium 的 GLES2 客户端与 Emscripten，在进程一侧缓存状态（绑定、视口、`glGet*` 的常量、uniform 位置在链接时
  一次取全），`glGetError` 默认同步（正确），可开“只报已知的”模式。
- **GPU Worker 由页面建**（frame 模式由 frame 页面建），内核经页面要一个、再把进程内存与通道交过去：嵌套的 Worker 没有 rAF。
- **隔离**：一个 GPU Worker 只拿到它那个进程的内存，读不到别的进程；它解码的是不可信的数据，越界只得到异常。WebGL/WebGPU 自身
  校验每个调用。资源耗尽（显存、上下文个数）按 box 的上限管（[limits.md](limits.md)）。
- **进程的生与死**：`fork` 的子进程不继承上下文（Linux 上也不可用）；`execve`、退出、被杀时内核通知 GPU Worker 释放上下文与 canvas，
  Worker 回池子。

### 2.3 实测（Chromium 153、Firefox 155、WebKit 26.6；脚本不入库，见第 8 节）

本机（4 核，Chromium 153）：

| 项 | 数字 |
| --- | --- |
| E2 共享内存上的视图（`WebAssembly.Memory({ shared: true })`） | WebGL1/2 的 `bufferData`、`bufferSubData`、`texImage2D`、`texSubImage2D`、`readPixels`、`getBufferSubData`、`uniformMatrix4fv`，WebGPU 的 `writeBuffer`、`writeTexture`、`VideoFrame` 都收；`new ImageData(共享)` 抛 TypeError；`getMappedRange()` 给的是普通 ArrayBuffer（映射的数据总要拷一次） |
| E3 JSPI | 普通导入 7–10 ns；挂起在已兑现的 Promise 0.20–0.22 µs，等到下一个任务 4.6–6.4 µs，等 `setTimeout(0)` 约 4.2 ms（嵌套定时器的钳制）；挂起中由 rAF 驱动 60 帧 982–1036 ms；经 JSPI 的 `requestAdapter`+`requestDevice` 5.9–7.9 ms，提交 + `mapAsync` 525–703 µs（纯 JS 204–449 µs），`popErrorScope` 126–153 µs |
| E4 命令环（两个 Worker、1 MiB 环、消费方持 WebGL2） | 直接调 `uniform4f` 56–96 ns；经环每批 100–1000 条时生产方 48–93 ns/条、端到端 61–105 ns/条，每条都发门铃 520–935 ns/条，消费方在批之间睡下时 65–159 ns/条；同步往返（不碰 GL）中位 4–30 µs，停 2 ms 后的第一次中位 5–95 µs、p99 0.1–6 ms（4 核上三个忙等的线程，抖动大）；`getError` 本身 83–120 µs |
| E5 跨站 iframe（嵌入页 127.0.0.1，frame 在 localhost） | 无头 shell（同进程）：转 OffscreenCanvas、送 ImageBitmap 都行；完整 Chromium 加站点隔离：转 OffscreenCanvas → iframe 画完后**嵌入页崩溃**（2/2），送 ImageBitmap 5/5 正常 |
| E6 活着的 WebGL 上下文 | 一个专用 Worker 4 个（`webgl`、`webgl2` 一样，多建的把最老的挤掉），页面 16 个，8 个 Worker 各 4 个同时活 32 个 |
| E7 一帧 1920×1080 RGBA 从共享内存上屏（CPU 一侧） | 拷成普通数组 0.76 ms；拷贝 + `putImageData` 1.41 ms；`texSubImage2D` 直接读 1.21 ms，只传 1/8 的行 0.10 ms；`VideoFrame` + `drawImage` 18.8 ms（不用） |
| E8 嵌套的 Worker（页面 → Worker → Worker） | `requestAnimationFrame` 抛 `NotSupportedError`；用定时器画的帧照常出；WebGPU 的 adapter 拿得到 |

工作站（WSL 里的 Docker，16 个线程，没有 GPU：Xvfb 加 Mesa 的 llvmpipe 软件 GL；Playwright 1.63 的三种浏览器，无头；两轮的范围，
E5 各模式一轮）。WebKit 的 Worker 里没有 WebGL，标“2D”的是只用 2D 的变体，标“页面线程”的是同样的检查放在页面上跑：

| 项 | Firefox 155 | WebKit 26.6（Linux） | Chromium 153（同环境对照） |
| --- | --- | --- | --- |
| E0 拿得到的上下文 | 页面与专用 Worker 里 2D、WebGL、WebGL2 都有；`webgpu` 上下文有，adapter 没有（开了开关也是“disabled by blocklist”） | 页面上都有；**专用 Worker 里只有 2D 与 `bitmaprenderer`，`webgl`、`webgl2` 为 null**（新建的与页面转过来的都是）；没有 `navigator.gpu` | 都有；adapter 是 SwiftShader（要开关） |
| E1 阻塞的 Worker 出帧 | 转过来的 WebGL2、2D 阻塞时就出现；没有 `commit()` | 2D：转过来的阻塞时空白、回到事件循环后出现；送 ImageBitmap 阻塞时出现 | 同本机 |
| E2 共享内存上的视图 | WebGL1/2 各入口都收；`new ImageData(共享)` 抛 TypeError；`VideoFrame` 收 | 页面线程：WebGL1/2 各入口都收（兼容数据说不收）；`ImageData` 抛 TypeError；`VideoFrame` 收 | 同本机 |
| E3 JSPI | 有；普通导入 4.8–5.2 ns；挂起在已兑现的 Promise 3.9 µs，等下一个任务 7.2–7.5 µs，`setTimeout(0)` 4.13 ms；挂起中由 rAF 驱动 60 帧 995 ms | 有（Playwright 的 26.6 已带）；4.3–5.5 ns；0.55 µs；4.5–4.7 µs；4.05–4.08 ms；rAF 一项要 WebGL，没跑 | 5.9–6.5 ns；0.09–0.12 µs；2.6–2.7 µs；4.08 ms；975–985 ms；`requestAdapter`+`requestDevice` 3.7–3.9 ms，提交 + `mapAsync` 516–948 µs，`popErrorScope` 134–142 µs |
| E4 命令环 | 直接调 `uniform4f` 64–80 ns；每批 100–1000 条时端到端 96–138 ns/条、生产方 81–114 ns/条，逐条 148–150 ns；同步往返：消费方忙等或先空转 50 µs 时中位 0.8 µs，直接睡下 31–41 µs；停 2 ms 后第一次中位 40–60 µs；`getError` 84–92 µs | 消费方拿不到 WebGL2，没跑 | 41–48 ns；44–61 ns/条，逐条 338–418 ns；0.7–0.9 µs，直接睡下 27–38 µs；45–60 µs；`getError` 120–123 µs |
| E5 跨站 iframe | 嵌入页发给 frame 的 OffscreenCanvas 被拒（“Cannot post message containing a shared memory object to a cross-origin window.”），frame 发上来的 ImageBitmap 一个也没到；开 `fission.autostart` 一样 | 2D：转 OffscreenCanvas 画得出，送 ImageBitmap 5/5；两轮一样，不崩 | 同本机：无头 shell 都行；完整版加站点隔离转 OffscreenCanvas 后嵌入页崩溃（WebGL2 与 2D 都崩），送 ImageBitmap 5/5 |
| E6 活着的 WebGL 上下文 | 一个 Worker 建 40 个都活，页面 40 个都活（没有每 Worker 4 个的上限；8 个 Worker 各 4 个共 32） | Worker 里 0；页面 16 | 每 Worker 4、页面 16、8 个 Worker 共 32 |
| E7 一帧 1920×1080 上屏（CPU 一侧） | 拷贝 0.21–0.23 ms；拷贝 + `putImageData` 0.50–0.73 ms；`texSubImage2D` 直接读 5.7–6.2 ms，1/8 的行 0.97–0.99 ms；`VideoFrame` + `drawImage` 1.1–1.5 ms | 页面线程：0.13；2.55；0.13（`finish()` 看来没等上传完，只作参考），0.02；4.58 ms | 0.25–0.31；0.62–0.67；1.16–1.25，0.08–0.10；3.1–3.2 ms |
| E8 嵌套的 Worker | 有 rAF，30 帧 488–496 ms；帧照常出 | 有 rAF（2D），30 帧 447 ms；帧照常出 | rAF 抛 `NotSupportedError`；定时器画的帧照常出；adapter 拿得到 |

### 2.4 浏览器支持（截至 2026-11-21；“实测”的出自 2.3）

| 能力 | Chrome | Firefox | Safari | 出处 |
| --- | --- | --- | --- | --- |
| OffscreenCanvas（2D） | 69 | 105 | 16.4 | [5] |
| OffscreenCanvas 上的 WebGL/WebGL2 | 69 | 105 | 17；实测 WebKit 26.6（Linux）页面上有、专用 Worker 里没有 | [4] |
| Worker 里的 rAF | 69（嵌套的不行） | 99（实测嵌套的也有） | 16.4（实测 WebKit 26.6 嵌套的也有） | [4] |
| WebGL2 上传入口收共享内存 | 60 | 79（实测 155 收） | 不收；实测 WebKit 26.6（Linux）页面线程上收 | [4] |
| WebGPU（主线程） | 113（Win/Mac/ChromeOS）；Linux 144 起 Intel Gen12+、147 起 NVIDIA 且 Wayland，其余要开关 | 141 Windows；145/147 macOS；Linux 只在 Nightly，预计 2026 年（实测 155 在没有 GPU 的 Linux 上开了开关也没有 adapter） | 26（macOS/iOS/iPadOS/visionOS 26）；实测 WebKit 26.6（Linux）没有 `navigator.gpu` | [1] |
| Worker 里的 WebGPU、OffscreenCanvas 的 `webgpu` 上下文 | 同上（144 起含 Linux 的那部分） | 141，同上平台，Service Worker 除外 | 26 | [4] |
| WebGPU 在 Worker 里同步映射 `mapSync()` | 145 起实验，要 `--enable-features=WebGPUMapSyncOnWorkers` | — | — | [10] |
| JSPI | 137（2025-05-27） | 153（2026-07-21） | 27（2026-09-14）；实测 WebKit 26.6（Linux）已有 | [2][3] |
| `Atomics.waitAsync` | 90 | 145 | 16.4（本项目实测不可靠） | [4] |
| 活着的 WebGL 上下文 | 页面 16、每专用 Worker 4（E6 实测；Android 8） | 每主体 300、总 1000（实测一个 Worker、页面各 40 个都活） | 16（实测 WebKit 26.6 页面 16） | [17] |

## 3. OpenGL ES → WebGL

### 3.1 差异：桥里补什么、补不了什么

| 差异（WebGL 1/2 规范的“与 OpenGL ES 的差异”） | 桥里怎么做 | 代价 |
| --- | --- | --- |
| 没有客户端顶点数组（必须绑缓冲区） | 画之前按 `first + count`（或扫索引的最大值）把用到的范围传进临时缓冲（Emscripten 的 `FULL_ES2` 就这样做） | 每次画多一次上传；索引在客户内存里时要扫一遍 |
| 没有 `glMapBufferRange`/`glUnmapBuffer` | 只写的映射：在进程里 `malloc` 一块，解除映射时当 `bufferSubData` 发（同 `FULL_ES3`）；读映射用同步的 `getBufferSubData` | 一次拷贝；`MAP_UNSYNCHRONIZED`、持久映射做不到 |
| fence：`clientWaitSync` 超时有上限，结果不在当帧就绪 | 等 fence 就是进程阻塞到 GPU Worker 看见它就绪（GPU Worker 会回事件循环，所以会前进） | 延迟到下一个事件循环回合（亚毫秒到一帧） |
| 查询结果不在当帧就绪 | 同上；轮询式的程序照常 | 同上 |
| 没有程序二进制 | `GL_NUM_PROGRAM_BINARY_FORMATS` 报 0 | 程序退回每次编译 |
| 着色器只收 GLSL ES 1.00/3.00（再经浏览器的 ANGLE 校验与改写）；标识符长度、`#extension` 位置有额外限制 | 原样透传，链接失败的日志原样给 | GLSL ES 3.10+（计算、几何、细分）没有：要 GLES 3.1+ 的程序只能改走 WebGPU |
| 压缩纹理：ETC2/EAC 不保证，S3TC/ASTC 等按扩展有无 | 扩展表按 WebGL 实际有的映射成 GLES 的名字；没有的格式报不支持（不做 CPU 解压） | — |
| `GL_BGRA_EXT`、`GL_OES_EGL_image_external`、`EGLImage` | BGRA 上传时就地换通道（CPU）；外部纹理与 EGLImage 不做（视频帧走 `/dev/webcodecs` 拿到像素再上传） | BGRA 每次上传多一遍 |
| `PRIMITIVE_RESTART_FIXED_INDEX` 总是开、顶点属性别名、反馈与读写同一缓冲区等是错误 | 不改，照 WebGL 报错 | 少数程序行为不同 |
| 默认帧缓冲：`preserveDrawingBuffer` 默认否、没有前缓冲 | `eglSwapBuffers` 后内容无定义，与 `EGL_BUFFER_DESTROYED` 一致；`EGL_BUFFER_PRESERVED` 时开 `preserveDrawingBuffer` | 开了会慢一些 |
| 桌面 GL（`glBegin`、GL 2.1/3.3 core、桌面 GLSL） | 不做；需要时盒里用 gl4es（MIT，把 GL 2.1 翻成 GLES 2）叠在上面 | gl4es 自己的开销 |

### 3.2 能复用的

- **Emscripten 的 WebGL 库**（`src/lib/libwebgl.js` 4263 行、`libwebgl2.js` 1023 行、`libegl.js` 667 行；MIT 或 UIUC/NCSA 双许可）：
  对象 id 表、uniform 位置的整数化、扩展名的对应、像素上传的尺寸计算、`FULL_ES2`（客户端数组）与 `FULL_ES3`（只写的
  `glMapBufferRange`，不支持读与不同步）都在。它直接读 `HEAPU8`，改成从命令环取参数即可，逻辑可以搬（许可宽松）。
  胶水的体积：Emscripten 给 raylib 的基本窗口生成的整份 JS（GL、GLFW 与运行时）177 KiB、gzip 43 KiB，给 SDL3 的示例 184 KiB、
  44 KiB（官方示例实测）；只算 GL 的解码一侧估计 60–120 KiB（压缩后 15–30 KiB），**估计，待实测**。
- **API 表从注册表生成**：Khronos 的 `gl.xml`、`egl.xml`（Apache-2.0）生成盒内 C 一侧的桩（每个函数把参数写进环）与 JS 一侧的分派表；
  手写的只有上表的特例。盒内的 `libGLESv2`、`libEGL` 估计 30–60 KiB Wasm（估计）。
- 共享上下文与绕开每 Worker 4 个的上限：virtual-webgl（BSD 式）的做法，多个 GL 上下文在一个 WebGL 上下文上保存/恢复状态，
  先不做，用到再加。

### 3.3 EGL 与窗口系统

- 显示：`eglGetPlatformDisplay` 支持 `EGL_PLATFORM_WAYLAND_KHR`（主路）与 `EGL_PLATFORM_SURFACELESS_MESA`（离屏、测试）；
  `EGL_DEFAULT_DISPLAY` 等同 Wayland（`WAYLAND_DISPLAY`）。
- 配置：固定的一小张表（RGBA8888 有无 depth24/stencil8、4× MSAA），对应 WebGL 的上下文属性；ES 2 → WebGL 1，ES 3.0 → WebGL 2。
- 表面：`wl_egl_window`（盒里自带 libwayland-egl 的四个函数）建窗口表面：EGL 经一个私有的 Wayland 扩展告诉显示 Worker
  “这个 `wl_surface` 由我画”，显示 Worker 给它换一块新的 canvas、把 OffscreenCanvas 交给这个进程的 GPU Worker；pbuffer 是 GPU
  Worker 里的帧缓冲对象（WebGL 的上下文必须挂在某块 canvas 上，pbuffer 不能是独立的 drawable）。
- `eglSwapBuffers`：把环推给 GPU Worker 并记一个“出帧”标记；交换间隔 1 时既等显示 Worker 的帧回调（页面 rAF），也经 `h5_wait_tail` 等 GPU
  Worker 读过同一条环上的上一帧（按环代号与“已写未读”窗口判，至多 1 帧在途，防止慢 GPU 在环里堆积），间隔 0 时两样都不等；`eglMakeCurrent`
  绑定或解绑表面时清掉上一帧记录。“文档”“表格”“PDF”等既有的 GL 程序要重编才带上这一背压。改 `ring.c`、`egl.c` 要重编
  `tests/programs/bin/gles-ring.wasm`（`ring-test.c` 编成，编法在它的文件头）：`tests/integration/gles-ring.test.ts` 跑的是这个提交进仓库的
  二进制，不重编仍过，测的是旧代码。`wl_egl_window_resize` 改 OffscreenCanvas 的宽高。`eglMakeCurrent` 按线程记当前上下文，换线程时同步一次保证次序。

### 3.4 预期性能

CPU 一侧：WebGL 自身的校验与浏览器的 GPU 进程通信是大头（同一个 `uniform4f` 直接调 56–96 ns），命令环再加同一量级、可与之流水；
同步的查询每个几十微秒，桥里用缓存把它们挡掉。GPU 一侧与同样内容的 WebGL 网页相同（ANGLE 翻成 D3D/Metal/Vulkan）。
与原生 GLES 比整体慢多少没有可引用的公开数字，**估计 CPU 受限的程序慢 1.5–3 倍，待在有 GPU 的机器上实测**。

## 4. webgpu.h → WebGPU

### 4.1 现状

- `webgpu.h` 的核心部分在 2025-09 宣布稳定（Chrome 的 “New in WebGPU 141”），但只指上游定义的核心 API，不含 Dawn、emdawnwebgpu 的扩展，
  “最好用所链接的那个实现自带的 webgpu.h”。上游头文件 6774 行、约 207 个导出函数，带机器可读的 `webgpu.yml`（BSD-3-Clause），
  里面有 `WGPUSurfaceSourceWaylandSurface`。
- 实现：Dawn（Chromium）、wgpu-native（Firefox 一系；上游 README 仍写着它还没跟上稳定版）、emdawnwebgpu（Dawn 给 Emscripten 的，
  建在浏览器 WebGPU 之上；Emscripten 的文档只指向它，远程端口要 Emscripten 4.0.10+）。

### 4.2 能复用的

- **emdawnwebgpu**：`library_webgpu.js`（2814 行，MIT，来自 Emscripten）+ `webgpu.cpp`（2218 行，BSD-3，Dawn）。前者是“webgpu.h 调用 →
  浏览器 WebGPU”的逐个对应与结构体解码，GPU Worker 一侧可以照搬逻辑；后者管对象引用计数与 Future 表。它的限制正是本项目要绕开的：
  带超时的 `WaitAny` 必须有 Asyncify 或 JSPI（源码里没有时返回 `UnsupportedTimeout`）。官方要求开 Closure 才小。
- **Dawn wire**（`dawn_wire`，BSD-3）：Chromium 渲染进程与 GPU 进程之间就是用它把 webgpu.h 序列化成命令流，含对象 id、Future 回传。
  盒内链它的客户端一侧、GPU Worker 里放“wire 服务端 + emdawnwebgpu”的 Wasm，可以少写一整层序列化；体积与能否脱离 Dawn 的构建单独编，
  **待实测**。另一条是按 `webgpu.yml` 自己生成序列化（与 GLES 一侧同一套生成器）。三期开头用一周比较两者。
- **比较过了（三期第 1 步，2026-11-23，[webgpu.md](webgpu.md)“选型”）**：定为自己生成序列化。wire 客户端链进程序 strip 后约 592 KB（gzip
  153 KB），还引出 `SYS_fork`、要整个程序过 Asyncify；生成的 `libwebgpu` 连同 libwayland-client 约 122 KB（gzip 39 KB）。wire 的格式只在同一个
  Dawn 提交的两端之间成立、头文件是 Dawn 自己的、带超时的 WaitAny 要另一个线程读回程；Dawn 的构建要 550 MB 源码、Python 与 Jinja2、
  Tint 与 abseil，在 wasm 上假定 Emscripten。emdawnwebgpu 没有引入：Worker 一侧的对应（webgpu.h 的结构 → WebGPU 的 JS 字典）由生成的表
  做，特例几条手写。

### 4.3 等待语义在阻塞的进程里怎么落地

| webgpu.h | 做法 |
| --- | --- |
| `wgpuInstanceWaitAny`，超时 0 | 查完成队列（共享内存里的一段），已完成的就地调回调 |
| `wgpuInstanceWaitAny`，超时 > 0（`TimedWaitAny`） | 进程 `Atomics.wait` 在完成计数上，直到 GPU Worker 那边的 Promise 兑现或超时；与 Dawn 原生的语义相同，不需要 Asyncify/JSPI |
| `wgpuInstanceProcessEvents` | 同超时 0，只调 `AllowProcessEvents` 模式的回调 |
| `AllowSpontaneous` 回调 | 规范允许在任意线程、任意时刻调；落在该进程下一次进入库的调用里（或 `ProcessEvents`），不另起线程 |
| `mapAsync` + `getMappedRange` | 兑现后 GPU Worker 把映射的内容拷进进程内存里的一块（`getMappedRange` 给的不是共享内存，这次拷贝躲不掉，emdawnwebgpu 也拷）；写映射在 `unmap` 时拷回 |
| `requestAdapter`/`requestDevice`/`popErrorScope`/`createRenderPipelineAsync`/`device.lost` | 都是 Future：GPU Worker 等 Promise，兑现后写完成队列 |
| `wgpuSurfacePresent` | 记一个“出帧”标记；GPU Worker 执行完这一批后回到事件循环，浏览器呈现 `getCurrentTexture()` 的那张 |

实测的等待本身（E3，SwiftShader）：提交 + `mapAsync` 在 GPU Worker 里 204–449 µs，经命令环再加一次往返（4–30 µs）。Chromium 在试的
Worker 专用 `mapSync()` 若进了标准，GPU Worker 里可以省掉一些异步链，但对进程一侧没有影响。

已照上表落地（三期第 1 步，[webgpu.md](webgpu.md)“Future 与等待”），与上表不同的地方：完成队列是进程里的一个**事件环**（与命令环同一种
布局、方向相反），超时 > 0 时进程 futex 等在它的门铃上；`AllowSpontaneous` 的回调也在 `wgpuQueueSubmit`、`wgpuSurfacePresent` 时调；
present 不直接呈现 `getCurrentTexture()` 的那张：帧画进 GPU Worker 自己的纹理，present 时拷进 canvas 的当前纹理（canvas 的纹理过不了任务
边界，Worker 会在一帧中间结束任务）。

### 4.4 Rust 与各工具包

- **wgpu** 按 `target_family = "wasm"` 判定非原生（`wgpu/build.rs`）：在 `wasm32-wali-linux-musl` 上，`webgpu`/`webgl` 后端走 web-sys 与
  wasm-bindgen（要页面的 JS 胶水，进程 Worker 里没有、也会阻塞），用不了；`gles` 后端在 `target_os = "linux"` 时开，经 EGL 调 GLES，
  **二期之后就能用**（wgpu-hal 动态装 `libEGL`，盒里有 `dlopen`）；`custom` 特性允许第三方后端（`Instance::from_custom`）：
  dawn-wgpu（BSD-3，2026-11 的 0.1.2，跟 wgpu 28）就是经自定义后端把 wgpu 接到 Dawn 的 webgpu.h 上的先例，三期照这个做一个接本项目 webgpu.h 的。
- **winit** 的 Wayland 后端关掉 `wayland-dlopen` 时是纯 Rust 的协议实现，开着则 `dlopen` libwayland-client（盒里也行），接上显示 Worker
  即可；egui、Slint、Bevy 跟着它。
- **实测（三期第 3 步，[webgpu.md](webgpu.md)“Rust：wgpu”），与上面不同的地方**：wgpu-hal 的 `gles` 在任何非 Emscripten 的 wasm32 上都编成 WebGL
  那一份（web-sys），khronos-egl、libloading 只在非 wasm32 上是依赖，glow 也一样；winit 0.30、0.31 都把 `target_family = "wasm"` 当网页，Wayland
  后端总用 C 的 libwayland-client（`client_system`，`wayland-dlopen` 只决定链进来还是 `dlopen`），键盘经 xkbcommon-dl 一律 `dlopen` libxkbcommon。
  `tools/toolchain/rust/patch-wasm-linux.sh` 把这几个 crate 的 wasm32 条件改成“且不是 Linux”，dlopen 的库静态链进程序（`static-dl.c` 答那几次
  `dlopen`），wgpu 30 + winit 0.31 的程序就不改一行地画。补上 rustix 0.38 的 WALI 适配后，eframe 0.37 用 winit 0.30.13 跑 Wayland，
  glow 与 wgpu 的 GLES 后端都经 WebGL 2。自定义后端做成了 `h5box-wgpu`（11-26，webgpu.md“Rust：wgpu”），eframe 的 wgpu 渲染器经它
  走 WebGPU（另两个示例；测量与选哪种见 [webgpu.md](webgpu.md#eframe-037-第-4-项)）；dawn-wgpu 0.1.2 不能直接用（dawn-rs 只有 x86_64、aarch64 的绑定，用 Dawn 的扩展）。
- **Dawn 写的 C++ 程序**：链盒内的 `libwebgpu`（本项目的 webgpu.h 实现），只用核心 API 的不用改；用了 Dawn 扩展的要改。
- **SDL3、GLFW、Dear ImGui**：窗口走 Wayland，渲染各自已有 GL 或 WebGPU 后端（ImGui 有 `imgui_impl_wgpu`），不用改。已核对（三期第 2 步，
  [webgpu.md](webgpu.md)“现成的程序”）：ImGui 1.93.0 的 SDL3 + WebGPU 示例一个文件不改就跑；它的后端认 Dawn、wgpu-native、WGVK 三种
  webgpu.h，WGVK 那种照上游写，编时定义它即可。

## 5. 两条桥一起

**只做一份的**：

| 部件 | GLES 与 webgpu.h 共用的内容 |
| --- | --- |
| 命令环与门铃 | 记录格式（操作码、长度、参数）、批与同步、大块数据直读、内存增长后重取视图；操作码各占一段 |
| GPU Worker | 每个图形进程一个，页面建；管 WebGL 上下文（≤ 4）与 GPUDevice（`GPUDevice` 不能转给别的 Worker，所以设备也按进程） |
| 表面 | 都从 `wl_surface` 建（`wl_egl_window`、`WGPUSurfaceSourceWaylandSurface`）；显示 Worker 分配 canvas，决定它交给谁 |
| 帧节奏 | `wl_surface.frame`、交换间隔、`WGPUPresentMode_Fifo` 都挂在显示 Worker 的帧时钟（页面 rAF）上 |
| 输入、截图 | 与 API 无关，全在显示 Worker |

三期第 1 步之后（[webgpu.md](webgpu.md)）：命令环、门铃与 `ring.c` 两个库共用（GLES 的 op 在 1024 以下，webgpu.h 的从 `0x1000` 起）；GPU Worker
同一个，WebGPU 的部分（`gpu.webgpu.js`）在进程第一次用时才载入，`/dev/gpu` 连接时说明要哪种 API；表面都经 `h5box_gpu_v1`（WebGPU 的表面号带
最高位），显示与内核没有改；Fifo 等的是同一个帧回调；截图同样读 GPU Worker 留着的最后一帧。第 2 步：环仍是每线程一个，webgpu.h 的命令在
`ring.c` 里跨线程按程序排的先后（换线程时等 Worker 读完上一个线程的环，[webgpu.md](webgpu.md)“几个线程”），GLES 的不参与（上下文属于线程，
EGL 管）；线程结束时关环、同一地址的新环照读，两个 API 都受益。

**一块 canvas 只能取一种上下文**（`getContext` 取过 `webgl2` 就取不到 `webgpu`、`2d`）：显示 Worker 按表面的内容类型分配——
`wl_shm` 的表面由它自己用 2D 上下文画（不占 WebGL 名额）；第一次有 EGL 或 WebGPU 表面建在某个 `wl_surface` 上时，换一块新的 canvas
放在同一个位置，OffscreenCanvas 交给该进程的 GPU Worker；客户换回 shm 或换 API 时再换一块。子表面各是一块 canvas，所以一个窗口里
可以混着 GL 与软件绘制（例如视频放在子表面里）。

**先做 GLES**：WebGL2 在三家的 Worker 里都有（Safari 17 起）；本项目的浏览器矩阵是 Linux 构建，而 Linux 上的 WebGPU 只有 Chrome 对部分
GPU 默认开、Firefox 仍在 Nightly，这里只能靠 SwiftShader 开关测；现成的 Linux 图形程序用 GLES/EGL 的远多于 webgpu.h。

**最小可用范围**：GLES 是 ES 2.0 全部 + ES 3.0 里 WebGL2 有的部分、EGL 1.5 子集（上节）、客户端顶点数组、只写映射、扩展映射；
先不做 ES 3.1+、程序二进制、EGLImage、共享上下文。webgpu.h 是上游稳定的核心 API、Future 的三种模式与带超时的 `WaitAny`、
Wayland 表面、错误作用域、设备丢失；不做各实现的私有扩展。webgpu.h 的这些三期第 1 步都有了（202 个函数都定义，按核心 API 的全部方法生成；
在浏览器里核对过的是示例用到的那部分，[webgpu.md](webgpu.md)“限制”）；第 2 步在浏览器里加核了计算管线（异步建、直接与间接分派、
着色器的校验错误）、几个线程用一个设备、一个进程两个表面与 Dear ImGui 的整个 WebGPU 后端。

## 6. 显示 Worker 与内核要补的

- **显示 Worker**（页面建，按需载入；第 3 步改为协议留在内核的线程、显示 Worker 只画与出节拍，见“一期的分步”之后）：
  Wayland 线协议编解码（由协议的 XML 生成；wayland 与 wayland-protocols 都是 MIT），实现
  `wl_compositor`、`wl_surface`、`wl_region`、`wl_subcompositor`、`wl_shm`（ARGB8888/XRGB8888）、`wl_seat`（指针、键盘、触摸）、`wl_output`、
  `xdg_wm_base`/`xdg_surface`/`xdg_toplevel`/`xdg_popup`、`zxdg_decoration_manager_v1`（服务端装饰，外壳画窗口框）、`wl_data_device`
  （文本剪贴板），之后按需加 `wp_viewporter`、`wp_fractional_scale_v1`、`wp_cursor_shape_v1`、`zwp_text_input_v3`、相对指针与指针约束。
  窗口表、焦点、层叠、帧回调、截图、输入注入都在这里。Node 宿主下同一份逻辑把 shm 表面合成到内存（无头显示）。
- **内核**：`memfd_create`（现在没有；libwayland 与工具包用它建共享池与键表）；宿主一侧的 AF_UNIX 端点（现有的 `connectFromHost` 只有 TCP），
  连同 `SCM_RIGHTS` 送来的描述符；按（inode，偏移）找出可写地共享映射着它的进程与地址，给显示 Worker 读（已有的冲突检查本来就记着
  这些映射）；把进程的 Memory 交给 GPU Worker。
- **`wl_shm` 的语义怎么守**：客户 `commit` 时显示 Worker 直接从客户的映射读损伤区域，读完就发 `wl_buffer.release`（协议允许早释放），
  客户可以少备几块缓冲。内存在客户自己的线性内存里，没有共享内存这一层；键表（compositor → 客户）是只读的 memfd，客户私有映射即可。

## 7. 绕不开的实际问题

| 问题 | 做法 | 代价 |
| --- | --- | --- |
| 文字与字体 | 外壳（DOM）用浏览器的字体，0 字节；盒里的工具包（FreeType + HarfBuzz + fontconfig）要字体文件：默认带一个拉丁字体，CJK 做成按需的镜像层。借浏览器栅格化只对“字体后端可插”的工具包成立（LVGL 的字体引擎、Dear ImGui 的 `ImFontLoader`），GTK/Qt 不现实 | Noto Sans SC 单区域 OTF 7.9 MiB，全区域的 TTC 18.6 MiB，Debian 的 fonts-noto-cjk 装上 91 MB；镜像的文件第一次打开整份读入。对照：Google Fonts 把 Noto Sans SC 400 切成 101 片 woff2、共 2.30 MiB（每片中位 25 KiB），网页只取用到的片——盒里的 FreeType 做不到这样，除非以后给镜像加部分读取 |
| 输入法 | 窗口获得焦点时在光标处放一个隐藏的 `<textarea>`（xterm.js 的办法），收 `composition*` 事件，经 `zwp_text_input_v3` 给客户（GTK、Qt、SDL3、winit 支持）；不支持它的程序只收得到按键 | 候选框位置要客户报（`set_cursor_rectangle`）；EditContext 只有 Chrome 121+ 有，暂不用 |
| 剪贴板 | 页面 → 盒：在 `paste` 事件里同步读 `clipboardData`（不要权限），作为 `wl_data_offer` 给焦点客户；盒 → 页面：复制的按键在页面里是用户手势，显示 Worker 从客户的管道读到文本后 `navigator.clipboard.writeText` | Firefox、Safari 只认手势内的写；读剪贴板的 API 要权限或弹提示；跨源的 frame 要 `allow="clipboard-read; clipboard-write"` |
| 高分屏与缩放 | canvas 的像素尺寸 = CSS 尺寸 × `devicePixelRatio`；整数倍走 `wl_output.scale`，分数走 `wp_fractional_scale_v1` + `wp_viewporter`；监听 DPR 变化（缩放、换屏）重发 configure | `devicePixelContentBoxSize` Safari 没有，那里按 DPR 取整，可能差一像素 |
| 键鼠与触摸 | `KeyboardEvent.code` → evdev 键码 → `wl_keyboard.key`，键表是预先生成的 xkb 文本（每种布局约几十 KB，默认 us）；Pointer Events → `wl_pointer`/`wl_touch`；拖动用指针捕获；游戏要相对移动时 `requestPointerLock`（要用户手势；已做，经 `zwp_pointer_constraints_v1`，见 display.md）；光标形状直接映射 CSS `cursor`（`cursor-shape-v1` 的名字就是 CSS 的） | 用户的物理布局只有 Chrome 能读（`navigator.keyboard.getLayoutMap`），其余让用户选 |
| 无障碍 | 外壳（DOM）自带；canvas 里的应用对读屏器不可见。Linux 应用的无障碍走 AT-SPI（D-Bus），桥到 DOM（像 Qt 的“影子元素”）工作量大，放四期，与“给 agent 的界面树”一起做 | 在那之前 GUI 程序对读屏器是黑盒 |
| 窗口大小变化 | 外壳改窗口框 → `xdg_toplevel.configure` → 客户按新尺寸提交；GL 表面 `wl_egl_window_resize` 改 OffscreenCanvas 宽高（清空绘图缓冲） | 客户画好前显示旧帧拉伸或留边，与原生合成器一样 |
| 截图与 agent 的操作 | 像素都在 box 手里，不像 Portal 截图那样重画 DOM：显示 Worker 按层叠把各窗口的最后一帧画进一块 OffscreenCanvas 出 PNG（GL 表面在交换时留一份 ImageBitmap，或建上下文时开 `preserveDrawingBuffer`）；`box.display.windows()` 给标题、`app_id`、位置；`box.display.input([...])` 从显示 Worker 注入事件，与真实输入同路，不要焦点与权限 | GL 表面留帧每帧多一次 GPU 拷贝，只在有人要截图时开 |
| frame 模式 | 屏幕放在 frame 源上的文档里（让 box 的 iframe 可见并给它尺寸，或在同一个源上另放一个“屏幕”iframe，经 MessagePort 连内核）；输入事件就在那个文档里发生 | 嵌入页要给 iframe 位置与焦点；把 ImageBitmap 送回嵌入页也可行（E5），每帧跨进程一次，代价待实测 |

## 8. 实验怎么做的

实验脚本没有入库：一个 Node 静态服务器发 COOP/COEP，Playwright 打开页面，结果写回 `window.__done`；截屏取像素判断
“出没出帧”。E1 出帧与阻塞、E2 共享内存视图、E3 JSPI（`wat2wasm` 编的小模块，导入用 `WebAssembly.Suspending`、导出用
`WebAssembly.promising`）、E4 命令环（生产方是阻塞的 Worker，消费方持 WebGL2，消费方三种等法：忙等、`Atomics.wait`、`waitAsync`，
各加 0/50 µs 的空转）、E5 跨站 iframe（同一服务器的 127.0.0.1 与 localhost）、E6 上下文上限、E7 上屏路径、E8 嵌套 Worker。WebGPU 用
`--enable-unsafe-webgpu --use-webgpu-adapter=swiftshader` 一类开关；完整 Chromium 要 `--enable-unsafe-swiftshader` 才有 WebGL。
E3、E4 各跑两轮，表里是范围；4 核上同时有三个忙等的线程，尾延迟不可信。

Firefox 155、WebKit 26.6 与对照的 Chromium 153（2026-11-22）在工作站的 Playwright 镜像（`h5box-playwright:1.63-all`）里跑，同一个
服务器与 Playwright 的三种 `launch`：容器里起 Xvfb，`LIBGL_ALWAYS_SOFTWARE=1` 让 Mesa 的 llvmpipe 给出 GL（不这样，无头的 Firefox
拿不到 WebGL），浏览器的数据目录在内存盘上。Firefox 开 `webgl.force-enabled`，测 WebGPU 的页再开 `dom.webgpu.enabled`、
`dom.webgpu.workers.enabled`、`gfx.webgpu.ignore-blocklist`，E5 的“完整版”在 Firefox 是 `fission.autostart`。WebKit 的 Worker 里
没有 WebGL，为它补了只用 2D 的 E1、E5、E8，放在页面线程上跑的 E2、E7，和一页 E0（页面、页面上的 OffscreenCanvas、专用 Worker
里各能拿到哪些上下文）；这几页三种浏览器都跑了。

## 9. 没查实与待实测

- 真的 Safari（macOS）与移动版没测：WebKit 的 Worker 里没有 WebGL 是不是只是 Linux 构建的缺口，它的 WebGL 收不收共享内存上的视图
  （兼容数据说不收，Linux 构建的页面线程上收）；WebKit 的 `finish()` 看来不等上传完（E7 的那两个数只作参考）。
- 二期第 1 步在真 Safari 上没试：GPU Worker 拿不拿得到 WebGL 2、页面转去的 OffscreenCanvas 出不出帧；拿不到时现在是 `EGL_NOT_INITIALIZED`，
  要不要做“WebGL 放在文档的主线程上”的退路，等核对之后再定。
- WebGPU 在 Firefox、WebKit 上一项也没测成（没有 GPU 的 Linux 上都没有 adapter）。
- 有 GPU 的机器上：命令环与直接调的差、整体比原生慢多少（3.4 的“1.5–3 倍”是估计；二期第 1 步的数字都是软件 GL 上的）、ImageBitmap
  跨进程送回嵌入页的每帧代价。
- 体积的估计：GPU Worker 的脚本与盒内 `libGLESv2`/`libEGL` 已量（“二期第 1 步”），显示 Worker 的见 [display.md](display.md)“数字”；Dawn wire 编成 WALI 的大小、生产方每条与服务端解码已量（[webgpu.md](webgpu.md)“选型”），它经 emdawnwebgpu 的端到端没量；
  Dear ImGui 没有官方的网页示例可量（库本身四个源文件，估计几百 KB）；LVGL 只有它自己报的“典型界面 200–300 kB 闪存”。
- 工具包在本项目工具链下的实际依赖（GTK 对 D-Bus/dconf、Qt 的 Wayland 插件、SDL3 的 libdecor）没逐个编过。
- 完整 Chromium 里跨站转 OffscreenCanvas 崩溃是否已有上游的问题单、是否只在 SwiftShader 下出现，没查。

## 来源

1. gpuweb，WebGPU Implementation Status（维基，2026-10-02 编辑）：https://github.com/gpuweb/gpuweb/wiki/Implementation-Status
2. web-features，JavaScript promise integration（Baseline 2026-09-14）：https://web-platform-dx.github.io/web-features-explorer/features/wasm-jspi
3. MDN，Firefox 153 release notes（2026-07-21，“JS-PI is now enabled”）：https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/153
4. MDN browser-compat-data（main 分支，2026-11-21 取）：`api/OffscreenCanvas`、`api/WorkerNavigator`、`api/WebGL2RenderingContext`（各
   `*_accepts_SharedArrayBuffer`）、`api/DedicatedWorkerGlobalScope`、`javascript/builtins/Atomics`、`api/EditContext`、`api/ResizeObserverEntry`、
   `api/Window`（`queryLocalFonts`）、`api/Clipboard`：https://github.com/mdn/browser-compat-data
5. web-features，OffscreenCanvas：https://web-platform-dx.github.io/web-features-explorer/features/offscreen-canvas
6. Khronos，WebGL 2.0 Specification §5 “Differences Between WebGL and OpenGL ES 3.0”（源文件取自 KhronosGroup/WebGL 的 main，2026-11-21）：https://registry.khronos.org/webgl/specs/latest/2.0/
7. W3C，WebGPU（`writeBuffer`/`writeTexture` 收 `AllowSharedBufferSource`，`getMappedRange` 返回 `ArrayBuffer`；gpuweb/gpuweb 的 `spec/index.bs`，2026-11-21）：https://gpuweb.github.io/gpuweb/
8. webgpu-headers，Asynchronous Operations：https://webgpu-native.github.io/webgpu-headers/Asynchronous-Operations.html ；头文件与 `webgpu.yml`（BSD-3-Clause）：https://github.com/webgpu-native/webgpu-headers
9. Chrome for Developers，What's New in WebGPU (Chrome 141)（2025-09-24，webgpu.h 稳定）：https://developer.chrome.com/blog/new-in-webgpu-141
10. Chrome for Developers，What's New in WebGPU (Chrome 145)（2026-01-28，Worker 里的 `mapSync()`）：https://developer.chrome.com/blog/new-in-webgpu-145
11. Dawn，emdawnwebgpu README：https://dawn.googlesource.com/dawn/+/HEAD/src/emdawnwebgpu/pkg/README.md ；源码 `third_party/emdawnwebgpu/pkg/webgpu/src/`（`library_webgpu.js`、`webgpu.cpp`，2026-11-21 的 main）；许可 BSD-3-Clause：https://dawn.googlesource.com/dawn
12. Emscripten，OpenGL support：https://emscripten.org/docs/porting/multimedia_and_graphics/OpenGL-support.html ；WebGPU support：https://emscripten.org/docs/porting/multimedia_and_graphics/WebGPU-support.html ；`src/lib/libwebgl.js`、`libwebgl2.js`、`libegl.js` 与 LICENSE（MIT 或 UIUC/NCSA）：https://github.com/emscripten-core/emscripten
13. wgpu，`wgpu/build.rs` 的 cfg 别名（trunk，2026-11-21）：https://github.com/gfx-rs/wgpu/blob/trunk/wgpu/build.rs ；自定义后端：https://docs.rs/wgpu/25.0.0/wgpu/custom/index.html ；dawn-wgpu 0.1.2（BSD-3-Clause）：https://docs.rs/dawn-wgpu
14. WebAssembly CG，JS Promise Integration Overview（挂起时栈上有非 Wasm 的帧即陷入）：https://github.com/WebAssembly/js-promise-integration/blob/main/proposals/js-promise-integration/Overview.md ；V8，Introducing JSPI（2024-07-01）：https://v8.dev/blog/jspi
15. Qt 6 文档，Qt for WebAssembly（6.12；下载体积、字体、无障碍、剪贴板、窗口与容器）：https://doc.qt.io/qt-6/wasm.html
16. Flutter 文档，Web renderers（CanvasKit 约 1.5 MB、skwasm 约 1.1 MB）：https://docs.flutter.dev/platform-integration/web/renderers
17. WebGL 上下文上限：Chromium graphics-dev “max-active-webgl-contexts question”：https://groups.google.com/a/chromium.org/g/graphics-dev/c/fmNedEEAYpA ；Firefox bug 1628193（每主体 300、总 1000）：https://bugzilla.mozilla.org/show_bug.cgi?id=1628193 ；WebKit bug 132833（16 个）：https://bugs.webkit.org/show_bug.cgi?id=132833
18. Greenfield（AGPL-3.0）：https://github.com/udevbe/greenfield ；FOSDEM 2024 “Greenfield: Wayland in the browser, an update”：https://fosdem.org/2024/schedule/event/fosdem-2024-3219-greenfield-wayland-in-the-browser-an-update/
19. Leaning Technologies，WebVM 2.0（2024-11-13；KMS、Xorg、i3、只有 2D）：https://labs.leaningtech.com/blog/webvm-20 ；前端 Apache-2.0：https://github.com/leaningtech/webvm
20. 示例的下载体积（2026-11-21 下载后按 gzip -9 与 brotli 计）：https://www.egui.rs/ 、https://emilk.github.io/eframe_template/ 、https://slint.dev/demos/ 、https://examples.libsdl.org/SDL3/ 、https://www.raylib.com/examples.html
21. Debian trixie 的包与安装大小（amd64，2026-11-21）：https://packages.debian.org/trixie/ （libgtk-4-1、libglib2.0-0t64、libcairo2、libpango-1.0-0、libharfbuzz0b、libfontconfig1、libfreetype6、libqt6core6t64、libqt6gui6、libqt6widgets6、weston、libweston-14-0、xvfb、xserver-xorg-core、libwayland-client0、libxkbcommon0、fonts-noto-cjk）
22. Noto CJK：https://github.com/notofonts/noto-cjk ；Google Fonts CSS API（Noto Sans SC 400 的分片）：https://fonts.googleapis.com/css2?family=Noto+Sans+SC
23. LVGL README（MIT；典型界面约 100 kB RAM、200–300 kB 闪存）：https://github.com/lvgl/lvgl ；Dear ImGui（MIT）：https://github.com/ocornut/imgui ；Slint 许可（GPLv3 / 免版税 / 商业，免版税不含嵌入式）：https://github.com/slint-ui/slint/blob/master/LICENSE.md
24. GNOME Discourse，把 libadwaita 应用编成 WebAssembly（没有 Wasm 的 GDK 后端）：https://discourse.gnome.org/t/compile-libadwaita-application-developed-in-rust-to-webassembly/11165
25. 许可（各仓库的 LICENSE，2026-11-21）：daedalOS MIT、OS.js BSD-2-Clause、Puter AGPL-3.0、noVNC MPL-2.0、xpra-html5 MPL-2.0、v86 BSD-2-Clause、
    foot MIT、wayland/wayland-protocols/weston MIT、gl4es MIT、virtual-webgl BSD 式；Khronos `gl.xml`、`egl.xml` Apache-2.0
26. 本仓库：[architecture.md](architecture.md)（架构、WebCodecs 设备、进程之间、隔离的源）、[status.md](status.md)（下载体积）、
    [dynamic-loading.md](dynamic-loading.md) 与 [toolchain.md](toolchain.md)、[toolchain-rust.md](toolchain-rust.md)（Asyncify 的代价）
