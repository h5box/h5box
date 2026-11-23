# WebGPU：webgpu.h 到浏览器的 WebGPU

> 状态：图形界面三期第 1 步（2026-11-23，[gui.md](gui.md) 4.2 的选型与一条最小通路）。盒里的 C 程序照上游 webgpu.h 写（webgpu-headers 的
> 核心 API），链 h5box 的 `libwebgpu`，在 Wayland 窗口里画；调用经进程的 GPU Worker（二期的那一个）落到浏览器的 WebGPU。选的是**自己
> 按 webgpu.yml 生成序列化、走 GLES 的命令环**（下文“选型”），不用 Dawn wire。只在有 WebGPU adapter 的浏览器上能画（取舍 7）；没有时程序
> 得到 webgpu.h 规定的失败。wgpu 的自定义后端、Dawn 的 C++ 示例、Dear ImGui 的 WebGPU 后端、多窗口与计算管线的全面覆盖是三期后面的批次。

## 用法

```sh
# 镜像 h5box-toolchain:g12（sysroot 里有 webgpu.h），build-wayland.sh 之后：
tools/toolchain/build-webgpu.sh out/webgpu        # libwebgpu.a、webgpu.pc 装进 wayland-root；示例 wgpu-triangle
wali-cc -O2 -o app.wasm app.c $(pkg-config --cflags --libs --static webgpu wayland-client)
```

```c
#include <webgpu/webgpu.h>   // webgpu-headers 的头文件，原样
WGPUInstanceFeatureName timed = WGPUInstanceFeatureName_TimedWaitAny;   // 带超时的 WaitAny 要它（上游的规定）
WGPUInstance instance = wgpuCreateInstance(&(WGPUInstanceDescriptor){.requiredFeatureCount = 1, .requiredFeatures = &timed});
WGPUSurfaceSourceWaylandSurface src = {.chain = {.sType = WGPUSType_SurfaceSourceWaylandSurface}, .display = wl_display, .surface = wl_surface};
WGPUSurface surface = wgpuInstanceCreateSurface(instance, &(WGPUSurfaceDescriptor){.nextInChain = &src.chain});
// 以后照 webgpu.h：requestAdapter、requestDevice（WaitAny 等它们的 Future）、configure、getCurrentTexture、submit、present。
```

- 页面上：程序在 `box.display` 的窗口里画（[display.md](display.md)“OpenGL ES 的窗口”，WebGPU 的表面同样经 `h5box_gpu_v1`）；截图
  `box.display.screenshot()` 有它下一次 present 的那一帧。frame 模式一样（GPU Worker 在 frame 的文档里）。
- 示例 `wgpu-triangle`（`tools/toolchain/webgpu/wgpu-triangle.c`，程序包里，镜像点名才进）：蓝底上一个橙色三角形，顶点缓冲、绑定组里的
  uniform、WGSL；`--frames N` 画 N 帧后读回最后一帧（`mapAsync`）打出中间与角上的像素、销毁设备（打出 `device-lost destroyed`）后退出；
  `--bench N` 量命令的开销；`--immediate` 不等页面的帧。没有 adapter 时打出 `no-adapter 状态 原因`、退出码 3。
- 嵌入方不用做什么：没有程序用 WebGPU 时什么都不载入；用到时 GPU Worker 从它的脚本旁边载入 `gpu.webgpu.js`。

## 选型：Dawn wire 与自己生成的序列化

两条都做到能量（脚本不入库，见“怎样量的”）。A：盒内链 Dawn wire 的客户端，GPU Worker 里放 wire 的服务端加“webgpu.h 落到浏览器
WebGPU”的一层（emdawnwebgpu）。B：按 `webgpu.yml` 自己生成序列化，盒内库写进二期的命令环，GPU Worker 解码后直接调浏览器的 WebGPU。

| | A：Dawn wire | B：生成的序列化（选的） |
| --- | --- | --- |
| 盒内库，链进一个程序（全部函数；`-O2`，strip 后 / gzip -9） | wire 客户端 591,560 / 152,334 字节（`client.wasm` 605,315 / 158,458 减空程序 13,755 / 6,124；不含 Wayland） | 121,560 / 38,644（`all.wasm` 135,315 / 44,761 减空程序；**含** libwayland-client 与表面） |
| 只用核心的一小部分时 | 同上：经 proc 表取函数，表把整个客户端都链进来 | 31,452 / 13,069（建、放一个 instance：`core.wasm` 45,207 / 19,186 减空程序） |
| GPU Worker 一侧 | wire 服务端 462,654 / 112,301（`server.wasm` 476,409 / 118,425 减空程序；还没算 emdawnwebgpu 的 `webgpu.cpp` 与 `library_webgpu.js`） | `gpu.webgpu.js` 63,010 / 17,492（按需载入） |
| 生产方每条（setBindGroup + draw，1 万对放得下） | 没量成：bench 里服务端回答 requestDevice 之后建对象时 abort（见下），只量了大小 | 45–50 ns（本机）；writeBuffer 16 字节 50–73 ns |
| 端到端每条（10 万对，环装不下：Worker 的速度） | 同上 | 350 ns（本机；直接调同样的 WebGPU 加 end、finish 是 195–285 ns） |
| 带超时的 WaitAny | 客户端支持（要 `TimedWaitAny`），但它等的是嵌入方喂进来的回程命令：进程阻塞时得另有一个线程读回程、调 `HandleCommands`（多一个 Worker），或改它的 EventManager | futex 等在事件环的门铃上，不多开线程 |
| 头文件 | Dawn 自己的 `webgpu.h`（dawn.json 生成，带 Dawn 的扩展与它的枚举值） | 上游 webgpu-headers 的，原样（sysroot 里） |
| 格式稳定性 | wire 格式只在同一个 Dawn 提交的两端之间成立（Chromium 里两端一起编）：程序静态链客户端、随程序包发，dist 一换就对不上 | op 由生成器保持（给过的不变），描述符的流按 webgpu.yml 的成员；库与 Worker 握手时核对版本，不同就 `requestAdapter` 失败并说原因 |
| 能否脱离 Dawn 的整套构建 | 不能干净地：Dawn 浅克隆 550 MB 加 4 个依赖（jinja2、markupsafe、abseil 29 MB、partition_alloc 6 MB）；生成器要 Python 与 Jinja2；C++20；客户端链 Tint 的 WGSL 特性表（`tint/lang/wgsl/enums.cc`、`feature_status.cc`）与 abseil 的哈希表、`str_format`；Dawn 在 wasm 上假定 Emscripten（`force_crash.h` 用 `EM_ASM`，要宏顶替）；逐个编 59 个文件串行 93 s，链接时又补了 16 个（utils、Tint、abseil） | 只要仓库里已有的：Node 跑生成器（`node tools/gen-webgpu.mjs`，从 webgpu.json），wali-cc 编 4 个 C 文件，`build-webgpu.sh` 2 s |
| 预处理 | 只链客户端就引出 `SYS_fork`、`SYS_execve`（Dawn common 与它用的库里有）：整个程序要过 Asyncify（`client.wasm` 970,029 → 944,425 字节，gzip 246,216，预处理 28 s；bench 51 s） | 不 fork：只加信号检查（wgpu-triangle 158,334 → 147,905 字节，gzip 56,905，整个程序含 Wayland 与示例本身） |
| 维护 | 跟 Dawn 的版本走：两端要同时换，Worker 一侧还要 Emscripten 编 | 跟 webgpu.yml 走：重跑生成器（新方法、新成员自动有），特例在 `webgpu-ops.ts` 与 `webgpu.ts` 的几张表里 |

**定 B**：盒内库小一个数量级（同口径 121 KB 对 592 KB，gzip 39 KB 对 152 KB，且 B 的含 Wayland），Worker 一侧 17 KB（gzip）对至少 112 KB；
不用 Dawn 的构建、不用 Emscripten、不用 Asyncify；头文件是上游的；带超时的等待不多开线程；格式由本项目两端一起定。代价是自己维护
序列化与“webgpu.h → JS 字典”的对应（生成器管通用的部分，手写的只是特例，见下）。A 的端到端没量成：它的服务端要一张 proc 表，在本项目里
只能是 emdawnwebgpu（要 Emscripten 编）或自己再写一层，正是 B 本身要写的那一层——即使量成，Worker 一侧也是“反序列化 + 再调一层”，
不会比 B 少。

## 怎样做的

- **命令环**：与 GLES 同一个（[gui.md](gui.md)“二期第 1 步”）：每线程一个、在进程自己的内存里，`ring.c` 两个库共用（`h5ring.h`）。
  op 各占一段：GLES 在 1024 以下，webgpu.h 的方法从 `0x1000` 起，库自己的从 `0x1800` 起（`src/gpu/webgpu-ops.ts`）。
- **命令**：`[对象的 id][库给新对象的 id][Future 的 id][参数]`。参数都是定长的（数、对象、枚举、位标志，末尾可带一个 u32 或对象的数组：
  `setBindGroup` 的动态偏移、`submit` 的命令缓冲）就直接是字；否则在字后面是一段“流”：按 `webgpu-api.ts` 里每个结构的成员与种类依次写
  （字符串是长度加字节，可选的指针先一个字，数组先个数，`nextInChain` 里认得的结构写 sType 与成员），短的放进环（≤ 32 KiB），长的按指针、
  命令等 Worker 读完再返回（GLES 的 `DATA_*` 约定）。
- **生成**：`tools/gen-webgpu.mjs --from webgpu.json` 写 `src/gpu/webgpu-api.ts`（对象、枚举的 JS 值、结构的成员与种类与 wasm32 下的大小、
  方法与 op；给过的 op 不变）；不带参数时由它与 `webgpu-ops.ts` 写 C 一半 `tools/toolchain/webgpu/wgpu-gen.h`：结构表（偏移取自头文件的
  `offsetof`，大小与表对不上就编不过）、每个方法的编码器、只放命令的 89 个函数、23 种对象的 AddRef/Release。单元测试核对 `wgpu-gen.h`
  是最新的。webgpu.yml 的名字到 WebGPU 的 JS 名（`RGBA8_unorm_srgb` → `rgba8unorm-srgb`）在生成时换好。
- **对象**：库给 id（对象与 Future 一个计数），Worker 记 id 对应什么；建对象不等往返。尺寸、格式、用途、上限、特性、adapter 的信息
  由库自己答（建时记下，或 requestAdapter/requestDevice 的回答里带回）。最后一个引用放掉时库发 `release`，Worker 忘掉它（设备则 `destroy()`
  不做：别的对象还可能引用它，由回收或进程结束时收）。
- **Worker 一侧**（`src/gpu/webgpu.ts`，`gpu.webgpu.js`）：按表解码出 WebGPU 的 JS 字典再调；定长参数的方法走事先建好的调用（不建数组、
  不展开参数）；`writeBuffer` 直接把环里的那段（共享内存上的视图）交给 WebGPU，不拷贝；`setBindGroup` 没有动态偏移时只传两个参数
  （Chromium 153 在最小原型里对第三个是 `undefined` 的调用抛“cannot be converted to a sequence”），有时从 Worker 自己的副本传。
  webgpu.h 与 JS 不一样的几处在 `FIX` 表里：绑定组的 `resource`、没用的绑定类型、缓冲拷贝的 layout 摊平、颜色附件的空洞、管线的 `'auto'`、
  常量数组变成记录、WebGPU 不认的上限（requestDevice 时去掉并记一句日志）。
- **不信任**：没有的对象 id、越出命令的参数、不认识的 sType、指针越出内存，这个环作废（`RingError`，同 GLES）；WebGPU 抛的（类型不对）
  当作这个对象所在设备的 uncaptured 错误报给程序。

### Future 与等待

| webgpu.h | 做法 |
| --- | --- |
| `wgpuInstanceRequestAdapter`、`RequestDevice`、`BufferMapAsync`、`DevicePopErrorScope`、`QueueOnSubmittedWorkDone`、`CreateRender/ComputePipelineAsync`、`ShaderModuleGetCompilationInfo`、设备丢失 | 命令带 Future 的 id；Worker 等浏览器的 Promise，兑现后把结果写进进程的**事件环**（库建的 64 KiB 环，同一种布局，方向相反），按一下它的门铃 |
| `wgpuInstanceWaitAny`，超时 0 | 读事件环，看那几个 Future 好了没有，好了的就地调回调 |
| `wgpuInstanceWaitAny`，超时 > 0 | 先记下门铃的值再读，没好就 futex 等在门铃上（WALI 的 `SYS_futex`，按单调时钟、每段至多 100 ms 看一次），醒来再读；要创建 instance 时要了 `TimedWaitAny`，否则是 `WaitStatus_Error`（上游的规定）；一次至多 64 个 |
| `wgpuInstanceProcessEvents` | 读事件环，调 `AllowProcessEvents` 与 `AllowSpontaneous` 的回调 |
| `AllowSpontaneous` | 在 ProcessEvents、WaitAny 里，以及 `wgpuQueueSubmit`、`wgpuSurfacePresent` 时（事件环里有东西才读）调 |
| uncaptured 错误 | Worker 的 `device.onuncapturederror`（`preventDefault()`，不再上浏览器的控制台）写一条事件，库在上面这些地方读到时调设备的回调 |
| `mapAsync` + `getMappedRange` | 库在进程内存里备一块副本（映射的范围），命令带它的地址；Worker 映射好后把内容拷进副本再答 Future；写映射（含 `mappedAtCreation`）在 `unmap` 时把副本送回（≤ 32 KiB 放进环，否则按指针、等读完） |

事件环满了（不该：库每次等、每次处理事件都读它）Worker 把事件留着，空了再写。设备丢失：`device.lost` 兑现时答丢失的 Future
（`Destroyed`、`Unknown`）；requestDevice 失败时是 `FailedCreation`；程序先放掉了设备，回调的 device 是 NULL（上游的规定）。

### 表面

- `wgpuInstanceCreateSurface` 只认 `WGPUSurfaceSourceWaylandSurface`（别的 `NULL`，stderr 说一句）。库在程序的连接上另开一个事件队列、
  绑定 `h5box_gpu_v1`，`get_surface(wl_surface, key)`；key 带最高位（`SURFACE_KEY`），与 EGL 的表面号分开，显示与内核不用改。显示给这个
  表面换一块 canvas 交给该进程的 GPU Worker，与 EGL 一样（一块 canvas 只取一种上下文：这一块取 `webgpu`）。
- **帧画进 Worker 自己的纹理，present 时拷进 canvas**：`getCurrentTexture` 给的是按配置建的纹理（用途加 `COPY_SRC`），`present` 时在同一个任务里
  `copyTextureToTexture` 到 canvas 的当前纹理、提交，然后让出这个任务好让浏览器出帧。原因（最小原型，Chromium 153 无头加开关）：canvas 的
  当前纹理在一个任务里提交过、任务结束（帧送去显示）之后再提交，报 “Destroyed texture used in a submit”；Worker 会在一帧中间结束任务
  （等门铃、8 ms 一轮），所以不能把 canvas 的纹理直接给程序。代价是每帧一次整帧的 GPU 拷贝（GLES 一侧同样每帧 blit）。sRGB 的格式
  （`bgra8unorm-srgb`）也就能用：canvas 配成不带 srgb 的那种，两者能拷。
- `wgpuSurfaceGetCapabilities`：格式 [浏览器偏好的（`getPreferredCanvasFormat`，requestAdapter 时带回）、它的 srgb、另一种、它的 srgb、
  `rgba16float`]，present 模式 [Fifo、Immediate]，alpha [Opaque、Premultiplied]，用途 RenderAttachment、CopySrc、CopyDst、TextureBinding、
  StorageBinding。
- `wgpuSurfacePresent`：Fifo（与 FifoRelaxed、未定）先等上一帧的帧回调（页面的下一帧，同 EGL 的交换间隔 1），再发 present，然后 attach 一块
  “代表 canvas”的 `wl_buffer`、damage、commit；Immediate、Mailbox 不等。第一帧之前显示还没给 canvas 时，present 等它（至多 5 s，之后画进
  Worker 自己的 canvas，日志里说一句）。
- 截图：`screenshot()` 请 Worker 在下一次 present 时把那一帧拷进缓冲、`mapAsync` 读回（RGBA，bgra 换通道）。

### 没有 adapter 时

| 哪里 | 程序看到的 |
| --- | --- |
| Node（没有 `/dev/gpu`） | `requestAdapter` 的回调：`Unavailable`，消息 “no GPU here (/dev/gpu: No such file or directory): WebGPU needs a browser page with WebGPU in workers”；stderr 同样一句，只说一次 |
| 浏览器的 Worker 里没有 `navigator.gpu`（WebKit 26.6 的 Linux 构建；Firefox 不开 `dom.webgpu.enabled`） | GPU Worker 启动时就答 unsupported（不载入 `gpu.webgpu.js`），内核记下、以后的进程立刻得 `ENODEV`，内核日志说一次原因；程序同上，`/dev/gpu: No such device` |
| 有 `navigator.gpu` 但浏览器不给 adapter（没开 WebGPU、GPU 被拉黑；Chromium 无头不加开关） | `Unavailable`，消息 “the browser gave no WebGPU adapter (WebGPU is turned off here, or the GPU is blocked)” |
| 程序的 libwebgpu 与 Worker 的版本不同 | `Unavailable`，消息说两边的版本 |

都不挂住：没有 GPU 的路在本地就完成 Future，有 GPU 的路由 Worker 答。`/dev/gpu` 连接时说明要哪种 API（`GPU_IOC_CONNECT` 的参数），
Worker 只查那一种：要 WebGPU 时不再建 WebGL 的探测上下文（不会挤掉页面上别的 WebGL 上下文），某种 API 没有的记录也按 API 分开
（WebKit 上 GL 失败不连带 WebGPU，反之亦然）。

## 浏览器与测试用的开关

- **Chromium**：有 GPU 的机器上按 [gui.md](gui.md) 2.4 的平台默认开。**无头的 Chromium 要开关才有可用的 adapter**：只加
  `--enable-unsafe-webgpu` 时 Worker 里有 SwiftShader 的 adapter，但 `mapAsync` 失败；加全
  `--enable-unsafe-webgpu --enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader --use-angle=swiftshader`
  才全通（工作站与本机 Chromium 153 都实测）。**开关只在测试里**：浏览器步骤 `tests/e2e/steps/99-display-webgpu.mjs` 自己另起一个带开关的
  Chromium，跑这一个文件的步骤；回归里其余步骤用的浏览器一个开关也没加，现有的 GL 步骤不受影响。产品代码不认任何开关。
- **Firefox 155、WebKit 26.6**（工作站，没有 GPU 的 Linux）：拿不到 adapter（[gui.md](gui.md) 2.3）。步骤核对程序得到的是 `no-adapter`
  （退出码 3），其余带原因跳过。
- 真的 GPU 上的 Chromium、Firefox（Windows、macOS 上默认开）、Safari 26：没测，见“要人测的”。

## 数字

本机（4 核，Chromium 153 无头加上面的开关，SwiftShader；`99-display-webgpu.mjs` 打出的）；工作站的在下表之后补。

| 项 | 数 |
| --- | --- |
| `requestAdapter`、`requestDevice`（程序里从调用到回调） | 5.2–7.7 ms、3.5–4.8 ms（浏览器自己在一个普通 Worker 里 2.8–3.4 ms、1.0–1.5 ms，浏览器起来后的第一个页面 22.6、31.3 ms） |
| 生产方每条（C，1 万对 setBindGroup + draw，环放得下） | 45–50 ns；writeBuffer（16 字节）50–73 ns |
| 端到端每条（10 万对，环装不下：Worker 的速度，含 end、finish 与一次往返） | 350 ns；同样的调用在 Worker 里直接调（加 end、finish）195–285 ns |
| Worker 一侧每条（执行端在普通 Worker 里、喂 JS 写的命令，不在 box 里） | setBindGroup + draw 149–186 ns（直接调 50–106 ns）；writeBuffer 320–373 ns（直接调 193–270 ns） |
| 往返（onSubmittedWorkDone，没有新的提交） | 中位 0.84–0.88 ms，p90 约 1.0 ms（浏览器自己的 Promise 在 Worker 里 40–200 µs） |
| 帧间隔 | Fifo：平均 16.5–16.6 ms、中位 16.6 ms；Immediate：平均 0.10–0.12 ms（页面至多 60 帧） |
| 从 submit 到上屏（帧回调） | 中位 32.7–33.0 ms、p95 34.7–35.1 ms（两帧：提交的这一帧下一次上屏，帧回调在其后一帧） |
| 从进程起动到第一帧 | 263–305 ms（含 adapter、device、着色器与管线） |
| 体积 | `gpu.webgpu.js` 63,010 字节（gzip -9 17,492），按需载入；`gpu.worker.js` 56,786 → 58,300（16,358 → 16,945）；`kernel.worker.js` 468,278 → 468,467（160,027 → 160,084）；`h5box.js`、`process.worker.js` 不变；wgpu-triangle.wasm 158,334（链接）→ 147,905（预处理后，gzip 56,905） |

- **主脚本的增量**：`kernel.worker.js` +189 字节（gzip +57）：`/dev/gpu` 的连接要带 API、按 API 记“没有”、给环找会话（`Gpu.session`），以及
  没有时日志里说一次原因。`gpu.worker.js` +1,514（gzip +587）：启动按 API 查、载入 WebGPU 的部分、按 op 与表面号转给它。
- 本机 4 个核上 box 的线程与 SwiftShader 争核，端到端与往返偏大；GLES 一侧同样的量本机也比工作站大一倍上下（[gui.md](gui.md)“二期第 1 步”）。

## 限制

- 只有核心 API；Dawn、wgpu-native 的扩展不做。`wgpuInstanceGetWGSLLanguageFeatures` 答空（浏览器的 `wgslLanguageFeatures` 没有问），
  `HasWGSLLanguageFeature` 是 0。SPIR-V 的着色器、Wayland 以外的表面、`MultipleDevicesPerAdapter`、`ShaderSourceSPIRV` 两个 instance 特性不给
  （要了就 `wgpuCreateInstance` 返回 NULL）。`set_immediates` 只在浏览器有 `setImmediates` 时才行，否则是 uncaptured 错误。
- **几个线程同时用 WebGPU**：每线程一个环，Worker 按环各自读，环与环之间没有先后。单线程（或一个线程建、只在它上面用）的程序照常；
  一个线程建的对象另一个线程马上用，可能 Worker 先读到用它的那条（`no object`，那个环作废）。以后在换线程时同步一次（EGL 换线程的做法）。
- 一个进程的 WebGPU 与 GLES 共用一个 GPU Worker：进程先连 WebGPU、后用 GL 时，WebGL 2 没有探测，没有时到 `eglMakeCurrent` 才失败
  （`EGL_BAD_ALLOC`），而不是 `eglInitialize`。
- 设备放掉（最后一个引用）时 Worker 只忘掉它，GPU 内存等回收或进程结束（`destroy()` 照常立即释放）。
- 只测了 SwiftShader 上的 Chromium 153。

## 要人测的

- 有 GPU 的 Chromium（Windows、macOS、ChromeOS；Linux 上 144 起的 Intel Gen12+、147 起的 NVIDIA 加 Wayland）：`wgpu-triangle` 在页面与 frame 里
  画得出、`--bench` 与 `--frames` 的数，与这里的 SwiftShader 比。
- Firefox 141+（Windows）、145/147+（macOS）上 Worker 里的 WebGPU：同上；Linux 上的 Firefox 应得到 `no-adapter`。
- Safari 26（macOS、iOS）：Worker 里有没有 `navigator.gpu` 与 adapter，OffscreenCanvas 的 `webgpu` 上下文出不出帧。

## 以后

- 换线程时同步，几个线程用一个设备。`mapSync()`（Chromium 145 起在 Worker 里试验）若进了标准，`mapAsync` 在 Worker 里可以少一次异步。
- wgpu 的自定义后端（Rust）、Dawn 写的 C++ 示例、Dear ImGui 的 `imgui_impl_wgpu`、计算管线与多窗口的覆盖（三期后面的批次）。
- 热路径若还要快：由生成器写一个 switch（同 GLES 的 `dispatch.ts`）代替事先建好的调用。

## 怎样量的

脚本不入库。A：Dawn 8f149350（2026-11-23 的 main），它的 DEPS 钉的 jinja2、markupsafe、abseil-cpp、partition_alloc；Dawn 的生成器出 wire 的
代码，`wali-c++ -std=c++20 -O2 -fno-exceptions -fno-rtti` 逐个编客户端、服务端与它们要的 common、utils、Tint、abseil 的文件（镜像 g5），链三个
程序：只有客户端（经 `GetProcs()`，全部函数）、只有服务端（proc 表是一张什么都不做的表）、两者在一个进程里的 bench；与一个空的 C++ 程序
比大小（`llvm-strip` 后、gzip -9）。bench 在 box 里跑到 requestDevice 之后建对象时 abort（服务端的空 proc 表不够真实），没有再追。B：同样
的口径链 `all.c`（`wgpuGetProcAddress` 的表：整个库）与 `core.c`（只建、放一个 instance）。Worker 一侧的每条：`src/gpu/webgpu.ts` 用 esbuild 打进
一个普通 Worker，由 `RingWriter` 写命令、在 Chromium 的真 WebGPU 上执行，与直接调同样的方法比。纹理过不过任务边界：一个 Worker 里取 canvas
的当前纹理，同一个任务里画并提交、隔一个任务再提交、提交后隔 50 ms 再提交，三种各 6 帧，看校验错误与页面上的像素。
