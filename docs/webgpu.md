# WebGPU：webgpu.h 到浏览器的 WebGPU

> 状态：图形界面三期第 1 步（2026-11-23，[gui.md](gui.md) 4.2 的选型与一条最小通路），第 2 步（2026-11-24：几个线程、计算、一个进程几个
> 窗口、Dear ImGui 的 WebGPU 后端），第 3 步（Rust 的 wgpu，见“Rust：wgpu”：11-24 gles 后端，11-26 接 libwebgpu 的自定义后端）。盒里的
> C 程序照上游 webgpu.h 写（webgpu-headers 的核心 API），链 h5box 的 `libwebgpu`，在 Wayland 窗口里画；调用经进程的 GPU Worker（二期的
> 那一个）落到浏览器的 WebGPU。选的是**自己按 webgpu.yml 生成序列化、走 GLES 的命令环**（下文“选型”），不用 Dawn wire。只在有 WebGPU
> adapter 的浏览器上能画（取舍 7）；没有时程序得到 webgpu.h 规定的失败。三期第 3 步第 4 项的 eframe 示例使用 GPU Worker 的
> WebGL 2 或经 h5box-wgpu 的 WebGPU，见下文“eframe 0.37 第 4 项”。Dawn 写的 C++ 示例是三期的下一步。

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
  `box.display.screenshot()` 读回它最后一次 present 的那一帧（静止窗口也能截到；未呈现过或重配尺寸后才等下一次 present）。frame 模式一样（GPU Worker 在 frame 的文档里）。
- 示例 `wgpu-compute`（`tools/toolchain/webgpu/wgpu-compute.c`，同样只在镜像点名时进）：计算管线，不建窗口、不链 Wayland，见下文“几个线程”
  与“计算”；`wgpu-windows`：一个进程两个窗口，见“一个进程几个窗口”；`imgui-wgpu-demo`：Dear ImGui 自己的示例，见“现成的程序”。
- 示例 `wgpu-triangle`（`tools/toolchain/webgpu/wgpu-triangle.c`，程序包里，镜像点名才进）：蓝底上一个橙色三角形，顶点缓冲、绑定组里的
  uniform、WGSL；`--frames N` 画 N 帧后读回最后一帧（`mapAsync`）打出中间与角上的像素、销毁设备（打出 `device-lost destroyed`）后退出；
  `--bench N` 量命令的开销与往返；`--immediate` 不等页面的帧；画之前打出 `wait-timeout`（WaitAny 等不会发生的设备丢失：超时 0 与 50 ms）。
  没有 adapter 时打出 `no-adapter 状态 原因`、退出码 3；等待因 Worker 走了而结束不了时打出 `wait-error`、退出码 5（测试用的 `--lose-ring`
  故意放一条 Worker 不认识的命令，走的就是这条）。
- 嵌入方不用做什么：没有程序用 WebGPU 时什么都不载入；用到时 GPU Worker 从它的脚本旁边载入 `gpu.webgpu.js`。

## 选型：Dawn wire 与自己生成的序列化

两条都做到能量（脚本不入库，见“怎样量的”）。A：盒内链 Dawn wire 的客户端，GPU Worker 里放 wire 的服务端加“webgpu.h 落到浏览器
WebGPU”的一层（emdawnwebgpu）。B：按 `webgpu.yml` 自己生成序列化，盒内库写进二期的命令环，GPU Worker 解码后直接调浏览器的 WebGPU。

| | A：Dawn wire | B：生成的序列化（选的） |
| --- | --- | --- |
| 盒内库，链进一个程序（全部函数；`-O2`，strip 后 / gzip -9） | wire 客户端 592,356 / 152,630 字节（`client.wasm` 606,111 / 158,754 减空程序 13,755 / 6,124；不含 Wayland） | 121,560 / 38,644（`all.wasm` 135,315 / 44,761 减空程序；**含** libwayland-client 与表面；6c6ba84 的库，此后 `libwebgpu.a` 只多 298 字节） |
| 只用核心的一小部分时 | 同上：经 proc 表取函数，表把整个客户端都链进来 | 31,452 / 13,069（建、放一个 instance：`core.wasm` 45,207 / 19,186 减空程序） |
| GPU Worker 一侧 | wire 服务端 462,654 / 112,301（`server.wasm` 476,409 / 118,425 减空程序；还没算 emdawnwebgpu 的 `webgpu.cpp` 与 `library_webgpu.js`） | `gpu.webgpu.js` 63,335 / 17,505（按需载入） |
| 生产方每条（setBindGroup + draw） | 只序列化：59–72 ns（本机 Node 里的 box，20 万对，4 次里另有一次离群 203 ns）；writeBuffer 16 字节 63–104 ns；每条 32 字节 | 25–73 ns（浏览器里的 box，1 万对放得下；工作站 25–54、本机 47–73）；writeBuffer 16 字节 26–89 ns |
| Worker 一侧每条 | 服务端在 wasm 里解码、查对象、调一张什么都不做的 proc 表：每条多 30–40 ns（客户端加服务端 94–134 ns）；**不含**之后 emdawnwebgpu 从 wasm 调到 JS、再调 WebGPU 的那段（没量） | 在 JS 里解码再调 WebGPU：每条比直接调多 50–90 ns（执行端 97–194 ns，直接调 50–106 ns，见“数字”） |
| 端到端每条（10 万对，环装不下：Worker 的速度） | 没量（要 emdawnwebgpu，见下） | 173–411 ns（工作站 173–181、本机 255–411；含 WebGPU 自己的调用） |
| 带超时的 WaitAny | 客户端支持（要 `TimedWaitAny`），但它等的是嵌入方喂进来的回程命令：进程阻塞时得另有一个线程读回程、调 `HandleCommands`（多一个 Worker），或改它的 EventManager | futex 等在事件环的门铃上，不多开线程 |
| 头文件 | Dawn 自己的 `webgpu.h`（dawn.json 生成，带 Dawn 的扩展与它的枚举值） | 上游 webgpu-headers 的，原样（sysroot 里） |
| 格式稳定性 | wire 格式只在同一个 Dawn 提交的两端之间成立（Chromium 里两端一起编）：程序静态链客户端、随程序包发，dist 一换就对不上 | op 由生成器保持（给过的不变），描述符的流按 webgpu.yml 的成员；库与 Worker 握手时核对版本，不同就 `requestAdapter` 失败并说原因 |
| 能否脱离 Dawn 的整套构建 | 不能干净地：Dawn 浅克隆 550 MB 加 4 个依赖（jinja2、markupsafe、abseil 29 MB、partition_alloc 6 MB）；生成器要 Python 与 Jinja2；C++20；客户端链 Tint 的 WGSL 特性表（`tint/lang/wgsl/enums.cc`、`feature_status.cc`）与 abseil 的哈希表、`str_format`；Dawn 在 wasm 上假定 Emscripten（`force_crash.h` 用 `EM_ASM`，要宏顶替）；逐个编 59 个文件串行 93 s，链接时又补了 16 个（utils、Tint、abseil） | 只要仓库里已有的：Node 跑生成器（`node tools/gen-webgpu.mjs`，从 webgpu.json），wali-cc 编 4 个 C 文件，`build-webgpu.sh` 2 s |
| 预处理 | 只链客户端就引出 `SYS_fork`、`SYS_execve`（Dawn common 与它用的库里有）：整个程序要过 Asyncify（`client.wasm` 970,472 → 945,101 字节，gzip 246,421，`-O` 预处理 30 s；不带 `-O` 的 bench 1,304,246 → 1,372,482，15 s） | 不 fork：只加信号检查（wgpu-triangle 159,965 → 149,444 字节，gzip 56,886，整个程序含 Wayland 与示例本身） |
| 维护 | 跟 Dawn 的版本走：两端要同时换，Worker 一侧还要 Emscripten 编 | 跟 webgpu.yml 走：重跑生成器（新方法、新成员自动有），特例在 `webgpu-ops.ts` 与 `webgpu.ts` 的几张表里 |

**定 B**：盒内库小一个数量级（同口径 121 KB 对 592 KB，gzip 39 KB 对 153 KB，且 B 的含 Wayland），Worker 一侧 17 KB（gzip）对至少 112 KB；
不用 Dawn 的构建、不用 Emscripten、不用 Asyncify；头文件是上游的；带超时的等待不多开线程；格式由本项目两端一起定。代价是自己维护
序列化与“webgpu.h → JS 字典”的对应（生成器管通用的部分，手写的只是特例，见下）。每条的开销 A 不占优：生产方两者同一量级（A 在 Node
的 box 里量、B 在浏览器的 box 里量，环境不同，不比高低）；A 的服务端在 wasm 里解码比 B 在 JS 里快（每条 30–40 ns 对 50–90 ns），但它之后还要经 emdawnwebgpu 调到 JS（每条一次 wasm 到 JS 的调用
加它的对象表），在本项目里那一层只能是 emdawnwebgpu（要 Emscripten 编）或自己再写，正是 B 本身写的那一层；这段没量，A 的端到端
因此没有数。按 1 万条一帧算，两边每条差几十 ns 是一帧 0.3–0.9 ms，抵不过体积与构建上的差别。

## 怎样做的

- **命令环**：与 GLES 同一个（[gui.md](gui.md)“二期第 1 步”）：每线程一个、在进程自己的内存里，`ring.c` 两个库共用（`h5ring.h`）。
  op 各占一段：GLES 在 1024 以下，webgpu.h 的方法从 `0x1000` 起，库自己的从 `0x1800` 起（`src/gpu/webgpu-ops.ts`）。
- **命令**：`[对象的 id][库给新对象的 id][Future 的 id][参数]`。参数都是定长的（数、对象、枚举、位标志，末尾可带一个 u32 或对象的数组：
  `setBindGroup` 的动态偏移、`submit` 的命令缓冲）就直接是字；否则在字后面是一段“流”：按 `webgpu-api.ts` 里每个结构的成员与种类依次写
  （字符串是长度加字节，可选的指针先一个字，数组先个数，`nextInChain` 里认得的结构写 sType 与成员），短的放进环（≤ 32 KiB），长的按指针、
  命令等 Worker 读完再返回（GLES 的 `DATA_*` 约定）。只有 `write_texture` 与描述符流按字解码、要求 `DATA_POINTER` 4 字节对齐，`writeBuffer`
  （及 `unmap`、`set_immediates`）按字节读、不要求对齐。
- **握手**：`wgpuCreateInstance` 建环时发 `OWN.instance`（报事件环地址与 `WEBGPU_VERSION`），Worker 回 3 个字：
  `[版本一致与否, Worker 版本, WGSL 语言特性位图]`。握手第 3 字是位图，第 `n` 位对应 `WGPUWGSLLanguageFeatureName`
  枚举值 `n`（1–31；不认识的浏览器特性名忽略）。前后兼容，不提 `WEBGPU_VERSION`：旧库配新 Worker 只读前 2 字；新库配旧 Worker
  时第 3 字未被写、位图为 0。
- **生成**：`tools/gen-webgpu.mjs --from webgpu.json` 写 `src/gpu/webgpu-api.ts`（对象、枚举的 JS 值、结构的成员与种类与 wasm32 下的大小、
  方法与 op；给过的 op 不变）；不带参数时由它与 `webgpu-ops.ts` 写 C 一半 `tools/toolchain/webgpu/wgpu-gen.h`：结构表（偏移取自头文件的
  `offsetof`，大小与表对不上就编不过）、每个方法的编码器、只放命令的 89 个函数、23 种对象的 AddRef/Release。单元测试核对 `wgpu-gen.h`
  是最新的。webgpu.yml 的名字到 WebGPU 的 JS 名（`RGBA8_unorm_srgb` → `rgba8unorm-srgb`）在生成时换好。
- **对象**：库给 id（对象与 Future 一个计数），Worker 记 id 对应什么；建对象不等往返。尺寸、格式、用途、上限、特性、adapter 的信息
  由库自己答（建时记下，或 requestAdapter/requestDevice 的回答里带回）。最后一个引用放掉时库发 `release`，Worker 忘掉它（设备则 `destroy()`
  不做：别的对象还可能引用它，由回收或进程结束时收）。
- **Worker 一侧**（`src/gpu/webgpu.ts`，`gpu.webgpu.js`）：按表解码出 WebGPU 的 JS 字典再调；定长参数的方法走事先建好的调用（不建数组、
  不展开参数）；`writeBuffer` 直接把环里的那段（共享内存上的视图）交给 WebGPU，不拷贝；末尾没给值的参数（webgpu.h 的 undefined）不传：
  Chromium 153 对调热了的 `setBindGroup(i, g, undefined)` 抛“cannot be converted to a sequence”（冷调用不抛；单独的 Worker 里 10 万次从第
  78,273 次起抛，经执行端每次都抛；`setVertexBuffer`、`setIndexBuffer` 末尾的 undefined 10 万次不抛）。`setBindGroup` 有动态偏移时从
  Worker 自己的副本传（起点与长度），不每次建子数组。动态偏移至多 1024 个（`MAX_DYNAMIC_OFFSETS`，远多于哪个布局能有的）：超过时库只放
  个数，Worker 交给 WebGPU 1025 个，得到 WebGPU 自己的校验错误（同 webgpu.h：进 finish 时的错误作用域，或 uncaptured 回调），环照常。
  webgpu.h 与 JS 不一样的几处在 `FIX` 表里：绑定组的 `resource`、没用的绑定类型、缓冲拷贝的 layout 摊平、颜色附件的空洞、管线的 `'auto'`、
  常量数组变成记录、WebGPU 不认的上限（requestDevice 时去掉并记一句日志）。
- **不信任**：没有的对象 id、越出命令的参数、不认识的 sType、指针越出内存，这个环作废（`RingError`，同 GLES；`gpu.webgpu.js` 是单独的包、
  带一份自己的类，Worker 按名字认它，`isRingError`），程序在这个线程上的等待返回 `WaitStatus_Error`；WebGPU 抛的（类型不对）
  当作这个对象所在设备的 uncaptured 错误报给程序。

### Future 与等待

| webgpu.h | 做法 |
| --- | --- |
| `wgpuInstanceRequestAdapter`、`RequestDevice`、`BufferMapAsync`、`DevicePopErrorScope`、`QueueOnSubmittedWorkDone`、`CreateRender/ComputePipelineAsync`、`ShaderModuleGetCompilationInfo`、设备丢失 | 命令带 Future 的 id；Worker 等浏览器的 Promise，兑现后把结果写进进程的**事件环**（库建的 64 KiB 环，同一种布局，方向相反），按一下它的门铃 |
| `wgpuInstanceWaitAny`，超时 0 | 读事件环，看那几个 Future 好了没有，好了的就地调回调 |
| `wgpuInstanceWaitAny`，超时 > 0 | 先记下门铃的值再读，没好就先看门铃一小会（同 GLES 的 `h5_wait`：醒着的 Worker 几微秒就答，从睡眠里醒要几十微秒），再 futex 等在门铃上（WALI 的 `SYS_futex`，按单调时钟、每段至多 100 ms 看一次），醒来再读；要创建 instance 时要了 `TimedWaitAny`，否则是 `WaitStatus_Error`（上游的规定）；一次至多 64 个。这个线程的环作废了，或事件环作废了（任一个放过 webgpu.h 命令的环因坏命令被放弃——它在坏命令之后放的 Future 永远不会有回答；会话结束、Worker 走了），就返回 `WaitStatus_Error`，不再等：一个从没放过命令的线程等别的线程的 Future 也看得出（loseRing 同时改事件环的门铃，睡着的等待醒来） |
| `wgpuInstanceProcessEvents` | 读事件环，调 `AllowProcessEvents` 与 `AllowSpontaneous` 的回调 |
| `AllowSpontaneous` | 在 ProcessEvents、WaitAny 里，以及 `wgpuQueueSubmit`、`wgpuSurfacePresent` 时（事件环里有东西才读）调 |
| uncaptured 错误 | Worker 的 `device.onuncapturederror`（`preventDefault()`，不再上浏览器的控制台）写一条事件，库在上面这些地方读到时调设备的回调 |
| `mapAsync` + `getMappedRange` | 库在进程内存里备一块副本（映射的范围），命令带它的地址；Worker 映射好后把内容拷进副本再答 Future；写映射（含 `mappedAtCreation`）在 `unmap` 时把副本送回（≤ 32 KiB 放进环，否则按指针、等读完） |

事件环满了（不该：库每次等、每次处理事件都读它）Worker 把事件留着，空了再写。设备丢失：`device.lost` 兑现时答丢失的 Future
（`Destroyed`、`Unknown`）；requestDevice 失败时是 `FailedCreation`；程序先放掉了设备，回调的 device 是 NULL（上游的规定）。

### 几个线程

- webgpu.h 的对象属于进程：一个线程建的，别的线程可以接着用（先后由程序自己用锁、条件变量排好）。每线程仍是一个环，Worker 按环各自读，
  环与环之间本来没有先后；库在**换线程**时补上（`gles/ring.c` 的 `follow()`）：一个线程放 webgpu.h 的命令（op ≥ `H5_ORDERED_OP`，即
  0x1000，库自己的 instance、release 也在内）时，若上一条这种命令是别的线程放的，先把那个线程的环推到它最后一条命令的末尾（`HEAD` 用
  比较交换只往前推：那个线程按批告诉 Worker，可能还没说到那里），按它的门铃，等 Worker 读到那里（先空转，再在它的 `TAIL` 上 futex），
  再放自己的。于是先建后用、先用后放（release）与程序给的顺序一样。只有换线程的那一下要等 Worker 读到那里（没有单独量，下文 wgpu-compute
  每轮的时间里含它）；一直在一个线程上，每条
  命令只多一次读与比较（`last`）和一次普通的存（`ended`），量不出来（下文“数字”）。OpenGL ES 的命令不参与：上下文属于线程，换线程由
  `eglMakeCurrent` 管。`h5_close_ring` 与 `follow()` 共用一把锁，一个环关掉之后不会再有线程去读它。
- 线程结束时它的环关掉（`h5CloseRing`）：Worker 先告诉写的一方都读完了、再忘掉这个环；之后新线程的环可能落在同一个地址（内存放掉又
  拿到；没有单独核对它是否真落在同一处），内核照样再交给 Worker，Worker 正在读的环不读第二遍。这两处是这一步补上的（单元测试先在原来的
  代码上失败）：以前线程退出时一直等 Worker 告诉它读完，同一地址的新环内核不再转给 Worker。
- WaitAny 在哪个线程上都看得出等不来了：除了本线程的环，还看进程的事件环。Worker 放弃一个放过 webgpu.h 命令的环（坏命令：它后面放的 Future
  永远没有回答，不管谁在等）、会话关闭时，事件环作废并改门铃，睡在它上面的 WaitAny 醒来返回 `WaitStatus_Error`。只放过 GL 命令的环作废不连累。
- 示例 `wgpu-compute --threads R`（`tools/toolchain/webgpu/wgpu-compute.c`）：每轮三个新线程，第一个建缓冲、计算管线与绑定组并写数据，
  第二个在它建好之后马上用（录、提交、要 work done 与 map 两个 Future 交给第三个），第三个从不放命令、无限期地等两个 Future、核对结果；
  `--lose-ring` 让第二个线程先放一条 Worker 不认识的命令，第三个的等待以 `wait-error 3` 结束。把 `follow()` 的调用去掉编的库跑
  `--threads 20` 在页面与 frame 里都以 `wait-error 3` 失败（第二个线程的环因用到没有的对象被放弃），有它时 20 轮都对。

### 计算

- `wgpu-compute`（一个线程）：4096 个 u32 的 storage buffer 按 256 个一组做组内前缀和（WGSL 的 workgroup 变量与 `workgroupBarrier`），
  `atomicAdd` 求总和；管线用 `createComputePipelineAsync`（WaitAny 等它的 Future），`dispatchWorkgroups` 一遍、`dispatchWorkgroupsIndirect`
  （参数在 Indirect 缓冲里）一遍，每遍先 `clearBuffer`、算完拷进可映射的缓冲、`mapAsync` 读回在 CPU 上逐个核对。写错的着色器在校验错误
  作用域里建：pop 得到 `validation` 与浏览器的说明；拿它异步建管线，回调得 `ValidationError`。这些不用另写：方法与结构由生成器按
  webgpu.yml 给，计算管线的异步与渲染管线同一条路，没给布局时 `FIX` 补 `'auto'`。
- 本机（4 核，SwiftShader）：createComputePipelineAsync 到回调 60–87 ms，一遍分派到读回 21–39 ms。

### 表面

- `wgpuInstanceCreateSurface` 只认 `WGPUSurfaceSourceWaylandSurface`（别的 `NULL`，stderr 说一句）。库在程序的连接上另开一个事件队列、
  绑定 `h5box_gpu_v1`，`get_surface(wl_surface, key)`；key 带最高位（`SURFACE_KEY`），与 EGL 的表面号分开，显示与内核不用改。显示给这个
  表面换一块 canvas 交给该进程的 GPU Worker，与 EGL 一样（一块 canvas 只取一种上下文：这一块取 `webgpu`）。
- **帧画进 Worker 自己的纹理，present 时拷进 canvas 并留作上一帧**：`getCurrentTexture` 从离屏纹理里取（用途加 `COPY_SRC`），`present` 时在同一个任务里
  `copyTextureToTexture` 到 canvas 的当前纹理、提交，并把这张纹理保留为 `presented`（下一次 `getCurrentTexture` 复用再上一张或按需建第二张，多帧表面在两张纹理间轮换，每帧零额外 GPU 拷贝；
  程序拿到的纹理开头是再前一帧的内容或全零，与 canvas 每帧清空、原生交换链内容无定义一样不可依赖），然后让出这个任务好让浏览器出帧。原因（最小原型，Chromium 153 无头加开关）：canvas 的
  当前纹理在一个任务里提交过、任务结束（帧送去显示）之后再提交，报 “Destroyed texture used in a submit”；Worker 会在一帧中间结束任务
  （等门铃、8 ms 一轮），所以不能把 canvas 的纹理直接给程序。代价是每帧一次整帧的 GPU 拷贝（GLES 一侧同样每帧 blit）以及多帧表面多占一张同尺寸显存纹理。sRGB 的格式
  （`bgra8unorm-srgb`）也就能用：canvas 配成不带 srgb 的那种，两者能拷。
- `wgpuSurfaceGetCapabilities`：格式 [浏览器偏好的（`getPreferredCanvasFormat`，requestAdapter 时带回）、它的 srgb、另一种、它的 srgb、
  `rgba16float`]，present 模式 [Fifo、Immediate]，alpha [Opaque、Premultiplied]，用途 RenderAttachment、CopySrc、CopyDst、TextureBinding、
  StorageBinding。
- `wgpuSurfacePresent`：Fifo（与 FifoRelaxed、未定）先等上一帧的帧回调（页面的下一帧，同 EGL 的交换间隔 1），再发 present，然后 attach 一块
  “代表 canvas”的 `wl_buffer`、damage、commit；Immediate、Mailbox 不等。第一帧之前显示还没给 canvas 时，present 等它（至多 5 s，之后画进
  Worker 自己的 canvas，日志里说一句）。
- 截图：表面已有与已提交缓冲一样大的 `presented` 时，`screenshot()` 当即把那一帧拷进缓冲、`mapAsync` 读回（RGBA，bgra 换通道），
  静止的窗口不等新帧；没 present 过或重新 configure 后，请 Worker 在下一次 present 时读回。提交拷贝后先告诉内核 `capturing`，
  读回另有 10 s（[display.md](display.md)“OpenGL ES 的窗口”的截图一条）；读回失败或会话关了，暂存缓冲当即销毁。

### 一个进程几个窗口

- 每个 `wl_surface` 一个 `WGPUSurface`，各自 configure、getCurrentTexture、present；Fifo 的 present 等的是**这个表面**上一帧的帧回调
  （`surface.c` 每个表面一个事件队列与节流），GPU Worker 里每个表面一块 canvas 与自己轮换的离屏纹理，截图里各是自己最后一次 present 的那一帧。
- 示例 `wgpu-windows`（`tools/toolchain/webgpu/wgpu-windows.c`，只在镜像点名时进）：两个 320×240 的窗口、一个设备，每个窗口一个线程画
  （各自的环，先后按上文“几个线程”排），主线程管窗口的事件。每个线程只等自己表面的帧回调，按做法一个窗口的帧慢下来不拖另一个（没专门测
  一个窗口不出帧的情形）；一个线程
  依次 present 几个 Fifo 的表面也行，但那样其中一个不出帧时整个循环跟着停（原生 Wayland 上的 Fifo 同样）。关掉一个窗口：它的线程放掉
  表面（Worker 解除它的 canvas 的配置、忘掉它），主线程再销毁 xdg 与 `wl_surface`，另一个照画；两个都关掉时退出 0。
- 不用改库：表面、帧节奏与截图本来就按表面分。工作站回归里（e63f70b）两个窗口各自 30 帧的间隔平均 16.0–16.5 ms、中位 16.5–17.9 ms（页面与
  frame），关掉一个之后另一个照常出帧。

### 没有 adapter 时

| 哪里 | 程序看到的 |
| --- | --- |
| Node（没有 `/dev/gpu`） | `requestAdapter` 的回调：`Unavailable`，消息 “no GPU here (/dev/gpu: No such file or directory): WebGPU needs a browser page with WebGPU in workers”；stderr 同样一句，只说一次 |
| 浏览器的 Worker 里没有 `navigator.gpu`（工作站的 Firefox 155、WebKit 26.6 实测走这一条） | GPU Worker 启动时就答 unsupported（不载入 `gpu.webgpu.js`），内核记下、以后的进程立刻得 `ENODEV`，内核日志说一次原因；程序同上，`/dev/gpu: No such device` |
| 有 `navigator.gpu` 但浏览器不给 adapter（没开 WebGPU、GPU 被拉黑；Chromium 153 无头不加开关，实测走这一条） | `Unavailable`，消息 “the browser gave no WebGPU adapter (WebGPU is turned off here, or the GPU is blocked)” |
| 程序的 libwebgpu 与 Worker 的版本不同 | `Unavailable`，消息说两边的版本 |

都不挂住：没有 GPU 的路在本地就完成 Future，有 GPU 的路由 Worker 答。`/dev/gpu` 连接时说明要哪种 API（`GPU_IOC_CONNECT` 的参数），
Worker 只查那一种：要 WebGPU 时不再建 WebGL 的探测上下文（不会挤掉页面上别的 WebGL 上下文），某种 API 没有的记录也按 API 分开
（WebKit 上 GL 失败不连带 WebGPU，反之亦然）。

## 现成的程序：Dear ImGui 1.93.0

- `imgui-wgpu-demo` 是 Dear ImGui 自己的 SDL3 + WebGPU 示例（`examples/example_sdl3_wgpu/main.cpp`）加 `imgui_impl_sdl3`、`imgui_impl_wgpu`，
  **一个文件都没改**，链 libwebgpu 与 `build-gles.sh` 的 SDL3（与 OpenGL ES 版的 imgui-demo 同一份）；只在镜像点名时进。
- `imgui_impl_wgpu` 认三种 webgpu.h，编时必须定义其一：`IMGUI_IMPL_WEBGPU_BACKEND_DAWN`（Dawn 的头文件，示例还用 Dawn 的 C++ 包装
  `webgpu_cpp.h`）、`_WGPU`（wgpu-native：多包含它的 `wgpu.h`，示例调它的 `wgpuSetLogCallback`、`wgpuSetLogLevel` 两个扩展，也不等 Future：
  wgpu-native 当场调回调）、`_WGVK`（WGVK：照上游 webgpu-headers 写，示例用 WaitAny 等 adapter 与 device）。libwebgpu 是上游 a1dc7740 的
  核心 API，与第三种一致：**编时定义 `IMGUI_IMPL_WEBGPU_BACKEND_WGVK`，别的不用改**。与 a1dc7740 没有对不上的地方：示例与后端用到的结构、
  枚举与函数都在核心里，编译只有示例自己的一条警告（`CreateWGPUSurface` 在 Linux 上既非 Wayland 也非 X11 时没有返回值，上游的代码）。
  代价只在名字与体积：后端把自己叫 “imgui_impl_wgpu (WGVK, Native)”（`io.BackendRendererName`）；它为 WGVK 带的 SPIR-V 着色器（WGSL 建不成时
  的退路）也编了进来，用不到。
- 表面：示例按 SDL 的窗口属性取 `wl_display`、`wl_surface`（`SDL_PROP_WINDOW_WAYLAND_*`），经后端的 `ImGui_ImplWGPU_CreateWGPUSurfaceHelper`
  建 `WGPUSurfaceSourceWaylandSurface`，与 wgpu-triangle 同一条路；Fifo，alpha `Auto`。
- 要留意的一处（不改）：后端建着色器时包一个校验错误作用域，pop 的回调是 `AllowSpontaneous`，把结果写进它栈上的一个变量，不等就往下走。
  本库的 spontaneous 回调在下一次进库（submit、present、WaitAny、ProcessEvents）时才调，那时那个变量已经不在；回调只在着色器有错时写它，
  后端的 WGSL 没错，所以碰不到。

## Rust：wgpu

三期第 3 步：wgpu 30 的 gles 后端（2026-11-24）与接 libwebgpu 的自定义后端 `h5box-wgpu`（2026-11-26）。示例都在 `tools/toolchain/rust/`，只用 wgpu
的公开 API 与 winit 0.31 的 Wayland 后端，只在镜像点名时进；编法见 [toolchain-rust.md](toolchain-rust.md)“wgpu 与 winit”。

| 程序 | cargo 特性 | 走的路 | 链进的 wgpu |
| --- | --- | --- | --- |
| `wgpu-rs-triangle` | `gles`（默认） | wgpu 的 gles 后端 → h5box 的 EGL → GPU Worker 的 WebGL 2（二期那条） | wgpu、wgpu-core、naga、wgpu-hal、glow |
| `wgpu-rs-triangle-webgpu` | `webgpu` | h5box-wgpu（`Instance::from_custom`）→ libwebgpu → GPU Worker → 浏览器的 WebGPU | wgpu 的 API 层与 wgpu-types |
| `wgpu-rs-triangle-both` | `webgpu gles` | 先 WebGPU，拿不到 adapter 时退回 gles | 两者 |
| `wgpu-rs-compute` | — | h5box-wgpu，没有窗口 | 同只开 WebGPU |

三角形三种编法同一份源码（只换取 adapter 的那个函数）：蓝底上一个橙色三角形（同 wgpu-triangle），`--frames N` 画 N 帧后把最后一帧再画进
一张纹理、读回、打出中间与角上的像素；没有 adapter 时打出 `no-adapter …`、退出码 3；读回失败打出 `read-back-failed …`、退出码 4。计算示例同
`wgpu-compute.c`（存储缓冲、直接与间接 dispatch、`map_async` 读回核对），再核对：一个有错的着色器在校验错误作用域里拿到、它的编译信息、
WebGPU 没有的功能（`clear_texture`）报成错误、几个线程、`destroy()` 之后 device-lost 回调得 `Destroyed`。

### 自定义后端：h5box-wgpu

`tools/toolchain/rust/h5box-wgpu/`（h5box 自己写的，Apache-2.0 OR MIT）实现 wgpu 30.0.2 `custom` 接口的 29 个 trait：`context.rs`（instance、
等 Future）、`device.rs`（adapter、device、queue、错误、设备丢失、`poll`）、`objects.rs`（各对象、encoder 与 pass）、`surface.rs`、`conv.rs`（wgpu
的值与 webgpu.h 的互换）、`raw.rs`（引用），手写约 2,850 行；`ffi.rs`（2,876 行）是生成的。wgpu 只开 `custom`、`std`、`wgsl`：WGSL 原样交给
浏览器，程序里没有 wgpu-core、naga、wgpu-hal（`build-wgpu-rs.sh` 按 `crates.txt` 核对，失败就停；名字段里也一个没有。`naga-types` 是 wgpu-types
用的只有类型的小 crate）。程序用 `h5box_wgpu::pick()`（或 `instance()`）取 adapter，其余是 wgpu 的公开 API。定下的（都能撤回）：

- **FFI 由 `tools/gen-webgpu.mjs` 写，不用 bindgen**：与 `wgpu-gen.h`、执行端同出 `src/gpu/webgpu-api.ts`（webgpu.h a1dc7740 的表），结构按
  wasm32 的布局，`ffi.rs` 编译时核对 90 个结构的大小；单元测试核对 `ffi.rs` 是生成器现在写的。bindgen 要 libclang，Rust 镜像里没有。生成时
  补正了一处：`WGPUShaderSourceSPIRV.code` 是指针，表里原记成 `u32`，改成指针（`p`，不进命令环）；libwebgpu 本来就不收 SPIR-V，没有程序
  发这一段，`gpu.webgpu.js` 只差 2 字节，别的命令格式不变。
- **异步与等待**：回调都是 `AllowSpontaneous`。wgpu 要 await 的（`request_adapter`、`request_device`、`pop_error_scope`、`get_compilation_info`）
  是一个 future，被 poll 时等在 `wgpuInstanceWaitAny`（带超时的是 `TimedWaitAny`）上：futex 等事件环的门铃，`pollster::block_on` 不空转。
  不 await 的回调（`map_async`、`on_submitted_work_done`）记在 instance 的待办表里，libwebgpu 在下一次进库（WaitAny、ProcessEvents、submit、
  present）时调。`poll(Poll)` 调 ProcessEvents；`poll(Wait)` 先要一次 OnSubmittedWorkDone，再等待办表清空（至多到超时），返回时提交过的工作
  已做完、之前要的 map 回调都调过了。GPU Worker 走了（WaitAny 答 `Error`）：future 以错误结束，待办的回调以失败调到，设备报丢失
  （`Unknown`，“the GPU worker is gone”），都不挂住。
- **线程**：只开 WebGPU 的编法也让 wgpu 照 Linux 把类型当 `Send`、`Sync`：`patch-wasm-linux.sh --webgpu-only` 只改 wgpu 的 `build.rs` 里
  `send_sync` 的条件（其余照旧当网页，wgpu-core、hal、naga 就不进来）。h5box-wgpu 的对象能跨线程（libwebgpu 的引用计数是原子的，命令
  按程序排的先后执行，上文“几个线程”）。计算示例每轮：一个线程建缓冲与 bind group、`write_buffer`，另一个线程录 dispatch、提交、要 map，
  主线程 `poll` 等、核对。
- **wgpu 有、WebGPU 没有的**：报成校验错误，不 panic：光追（BLAS/TLAS 与它们的操作）、pipeline cache、外部纹理、SPIR-V 与 GLSL 的着色器、
  passthrough 着色器、mesh shader、multiview、`multi_draw_*_count`、`clear_texture`、pipeline statistics 与 pass 里、encoder 上的时间戳、
  `PolygonMode` 非 Fill、保守光栅化、`ClampToBorder`、原子存储纹理、WebGPU 没有的用途位与查询类型、表面的色彩空间。做法：向 libwebgpu
  建一个 WGSL 引用没定义的名字（如 `h5box_not_supported_clear_texture`）的着色器模块，浏览器编不过，它的错误（消息里有这个名字）进当时最里层
  的校验错误作用域，没有就进 uncaptured，对象给一个替身。这样错误与浏览器自己的同序（同一个环、同一个作用域栈，几个线程也对），代价是
  一次编译。只剩一处有意的 panic：没有设 uncaptured 处理时的 uncaptured 错误（wgpu 默认的处理也 panic）。
- **特性与上限**：只报 adapter 答的 WebGPU 特性，wgpu 的原生特性一个不报；`request_device` 要了没有的特性或高于 adapter 的上限时得
  `RequestDeviceError`。downlevel 给全的（WebGPU 本来就全）。`get_internal_counters`、内存报告是空的，调试器捕获什么都不做。
- **表面**：winit 的 Wayland 句柄转成 `WGPUSurfaceSourceWaylandSurface`；`get_capabilities` 照 libwebgpu 答的（两种格式与它们的 sRGB 视图、
  RGBA16Float；Fifo、Immediate；Opaque、PreMultiplied）；present 经 queue。
- **错误与设备丢失**：浏览器的校验错误进 wgpu 的错误作用域与 `on_uncaptured_error`；`destroy()` 之后 device-lost 回调得 `Destroyed`；编译
  信息由 `get_compilation_info` 给（浏览器的消息、行与列）。
- **退路与 stderr**：`pick()` 先 WebGPU：`request_adapter`，有了再建表面（WebGPU 的表面是页面上的一块 canvas，没有 adapter 时不建）；开了 `gles`
  时退到只开 `Backends::GL` 的 instance，先建表面再要 adapter（EGL 的 adapter 跟窗口走）。stderr 一行 `h5box-wgpu: backend webgpu` 或
  `h5box-wgpu: backend gl (webgpu: 原因)`；都没有时 `no-adapter` 行里两边的原因都在（`webgpu: …; gl: …`）。
- **没有拷代码**：照着 wgpu 自己的浏览器后端（`src/backend/webgpu.rs`）的映射与 dawn-wgpu 接 webgpu.h 的写法写，代码是自己的，NOTICE 不加。
  dawn-wgpu 不能直接用：它的 FFI 是从 Dawn 的 `dawn.json` 按 x86_64、aarch64 生成的，还用 Dawn 的扩展、要链 Dawn。

### wgpu 与 winit 在 wasm32 的 Linux 上

[gui.md](gui.md) 4.4 的判断与实测不符的几处（wgpu 30.0.2、wgpu-hal 30.0.2、glow 0.17、winit 0.31.0-beta.4 与 0.30.13 的源码）：

- **wgpu-hal 的 gles 在任何 wasm32 上都是 WebGL 那一份**：它的 `build.rs` 是 `webgl: all(target_arch = "wasm32", not(target_os = "emscripten"), gles)`，
  `Cargo.toml` 只在非 wasm32 上依赖 khronos-egl、libloading，在 wasm32 上依赖 web-sys；glow 也按 `target_arch = "wasm32"` 选 web-sys 的那份；wgpu
  本身在 wasm32 上只在开 `webgl` 时才依赖 wgpu-core。所以不改 crate 时，开 `gles` 编出的是浏览器页面的 WebGL 后端，进程 Worker 里用不了。
- **winit 把 `target_family = "wasm"` 一律当网页**（0.30 与 0.31 一样）：Wayland 后端与它的依赖只在“非 wasm”时进来，wasm 上进来的是 winit-web。
  Wayland 后端也不是纯 Rust 的：它用 wayland-backend 的 `client_system`（raw-window-handle 要 C 的 `wl_display *`），`wayland-dlopen` 只决定
  libwayland-client 是链进来还是 `dlopen`。
- **dlopen 不止 libEGL**：wgpu-hal 30 经 khronos-egl `dlopen` libEGL，经 wayland-sys（开着 `dlopen`）装 libwayland-client 与 libwayland-egl；winit
  经 xkbcommon-dl 装 libxkbcommon（这一个没有静态的选项，装不上时 winit-wayland 在键盘出现时 `unwrap()` 失败）。
- winit 0.30、calloop 0.13 与 SCTK 0.19 用 rustix 0.38，winit 0.31 的测试版用 1.x。`patch-rustix.sh` 支持这两组依赖。
  eframe 0.37 走 winit 0.30.13，构建方式与取舍见 [Rust 工具链手册](toolchain-rust.md#eframe-与-winit-030)。

办法是 `tools/toolchain/rust/patch-wasm-linux.sh`：把这几个 crate 从 registry 拷出来，条件里的 `target_arch = "wasm32"`、`target_family = "wasm"` 一律换成
“wasm32 且不是 Linux”，wgpu 就照 Linux 编（类型是 Send、Sync：WALI 有线程），winit 就用 Wayland。机械的替换，不改逻辑；只另改一处：winit 只为
`gettid()` 要 rustix 的 `thread`（winit-wayland 还要 `system`），rustix 的 libc 后端在这个目标上编不出这两块，改为用 `syscall(SYS_gettid)`
（wali-musl 没有 `gettid()`）。只开 WebGPU 的程序用 `--webgpu-only`：wgpu 只改 `send_sync` 那一处（上文），winit 那几个照样改。

### EGL 等库：静态链接，不用侧模块（第 0 项）

二期的 libEGL、libGLESv2 是静态库，盒里没有可 `dlopen` 的 `.so`。两条路：编成侧模块让 crate 照常 `dlopen`，或静态链进程序、让那几次
`dlopen` 落到链进来的函数上。**定静态**：程序链接时 `--wrap=dlopen,dlsym,dlclose,dlerror`，`static-dl.c` 认得 libEGL.so.1、libwayland-client.so.0、
libwayland-egl.so.1、libxkbcommon.so.0 这几个名字（每个程序只认它链了的），从构建时生成的表里答符号（表是各静态库定义、头文件也声明的那些：
46、84、4、108 个），别的名字仍交给 libc 的 `dlopen`。crate 一行不改。量的（字节，链接产物，工作站 rs4；侧模块与主程序用的是同一份源码与库）：

| | 静态（定的） | 侧模块 |
| --- | --- | --- |
| 主程序要多的 | 0（只链用到的） | `-rdynamic`（导出整个 libc、函数表能长）：空程序 15,209 → 804,213，多 789,004 |
| 库 | 在程序里，只留用到的 | libEGL.so.1（连同 GLES）85,127、libwayland-client.so.0 50,036、libwayland-egl.so.1 1,178、libxkbcommon.so.0 356,267，整个装进来 |
| 每次调用 | 程序里的调用（glow 本来就经函数指针） | 进侧模块要过一层包装（记帧数，[dynamic-loading.md](dynamic-loading.md)）；每个线程各实例化一遍各库 |
| 现有的 GL 程序 | 不变（`build-gles.sh` 不用改） | 不变（多编一份 `.so`），但镜像里多四个库 |

侧模块那条比静态至少多 0.79 MB（导出的整个 libc），至多 1.28 MB（再加上四个库里程序用不到的部分），都没算预处理；每帧的 GL 调用也多一层；
静态那条的代价是每个这样的程序要带这张表（几 KB）与 `--wrap` 的链接参数，由 `build-wgpu-rs.sh` 写好。Rust 程序本身做成 `-rdynamic` 的主程序
没做成：`--whole-archive` 的 libc 与 rustc 自己链的那份重复定义，允许重复之后整个 libc 又要 compiler-rt 的 `__multc3`（`cpowl`），rustc 不链它。

### 撞到并补上的

- **EGL 的配置不说能“原生呈现”**：wgpu-hal 在 Linux 上只拿 `EGL_NATIVE_RENDERABLE` 为真的配置向窗口呈现，h5box 的 EGL 原来报假，wgpu 对窗口找不到
  adapter（“gl not compatible with provided surface”）。改为真（同 Mesa，`gles/egl.c`），浏览器步骤先失败后通过。
- **GL 函数的参数宽度**：WALI 的 `long` 64 位、指针 32 位，Khronos 的 `GLintptr`、`GLsizeiptr` 在 h5box 的 libGLESv2 里是 64 位，glow 当 `isize`（32 位）调，
  经函数指针调到就是类型不符的陷阱（按 `khrplatform.h` 与 glow 的类型推出来的，先补上）。`static-dl.c` 让 `eglGetProcAddress` 给这几个函数（`glBufferData`、
  `glBufferSubData`、`glMapBufferRange`、`glFlushMappedBufferRange`、`glBindBufferRange`、`glCopyBufferSubData`）一层按 Rust 宽度的垫片；脚本核对 libGLESv2
  里带这两种参数的函数都有垫片。
- **rustix 先 `dlsym(RTLD_DEFAULT)` 找 libc 的函数**（`memfd_create` 等），找不到才自己 `syscall()`，而 wali-musl 的 `syscall()` 不认 `memfd_create`
  （`ENOSYS`），sctk 建共享内存池就失败、winit 起不来。静态程序不导出它的 libc，`static-dl.c` 让 `dlsym(RTLD_DEFAULT)` 也查一张 libc 的小表（构建时
  从 `libc.a` 与头文件取：`memfd_create`、`getrandom`、`syncfs`、`renameat2`、`statx` 等里 wali-musl 有的）。
- **只开 WebGPU 的 winit 要 `wayland-dlopen`**：不开时 wayland-sys 的构建脚本用 pkg-config 找 libwayland-client，交叉编译时找不到；开了就经
  `dlopen`，落到 `static-dl.c` 的表上（同 gles 那份）。
- 别的不用补：EGL 忽略窗口表面的 `EGL_RENDER_BUFFER`；khronos-egl、wayland-sys、xkbcommon-dl 要的符号表里都有（逐个核对过）；没有撞到内核的缺口。

### 数字

`99-display-wgpu-rs.mjs` 打出的：同一次启动的带开关 Chromium 153 里四个程序轮流各跑两遍，640×480，Fifo，起动 1 s 后量 4 s（口径同上文“Dear ImGui”）；
工作站空闲时单跑这一步（11-26，af1c53d 的树），程序是 `apps-wgrs.tgz` 里的（82e8dfa 编，程序的源码同 8cf1947），gzip 是 zlib 的 9 级。

| 项 | gles 后端 | 只开 WebGPU | 两条都开（走 WebGPU） | wgpu-triangle（C） |
| --- | --- | --- | --- | --- |
| 每帧 | 16.62–16.68 ms | 16.62–16.68 ms | 16.62–16.68 ms | 16.68–16.69 ms |
| 进程一侧的 CPU，每帧（10 ms 一跳的采样） | 0 | 0 | 0 | 0 |
| GPU Worker：执行命令 / 等门铃前空转，每帧 | 0.42–0.45 / 0.62–0.63 ms | 0.16–0.18 / 0.50 ms | 0.16–0.18 / 0.50 ms | 0.16 / 0.53–0.54 ms |
| 每帧的命令、环里的字节 | 119 条、1,520 字节 | 17 条、404 字节 | 同左 | 17 条、348 字节 |
| 起动到第一帧 | 210–257 ms | 60–74 ms | 64–77 ms | 81–82 ms |
| 链接产物（gzip） | 5,446,587（1,629,970） | 2,621,713（733,002） | 5,941,239（1,765,406） | 160,523（61,625） |
| 预处理后（gzip） | 6,640,574（2,106,474） | 2,945,412（916,709） | 7,250,403（2,282,282） | 150,149（57,647） |

- 计算示例：链接产物 804,206（gzip 265,415）、预处理后 972,856（325,938）字节；65,536 个数的那一轮 58.7 ms（建缓冲、管线、dispatch、读回），8 轮
  跨线程的每轮 17.1–24.9 ms（中位 20.3）。
- 本机（4 核的容器，Playwright 带的 Chromium 158，8cf1947 编的同一组）：每帧都跟页面；GPU Worker 执行命令 gles 9.86–9.98 ms（本机的 WebGL 在
  Worker 里同步等 GPU 进程），另三个 0.10–0.17 ms；第一帧 gles 271–296 ms、另三个 78–96 ms；计算示例 95.5 ms、每轮 47.6–65.8 ms。
- 只开 WebGPU 与 C 的同一个三角形每帧一样是 17 条命令（多 56 字节，没有逐条拆开看），GPU Worker 一侧同量；进程一侧采样不到。gles 后端每帧
  119 条（wgpu-hal 画进自己的渲染缓冲，present 时 `glBlitFramebuffer` 到窗口再 `eglSwapBuffers`），GPU Worker 执行命令是只开 WebGPU 的 2.5 倍多。
- **体积的大头**（只开 WebGPU，本机编的链接产物 2,621,709 = 代码 1,685,402 + 数据 388,928 + 名字段 528,922 等；按函数名分 crate，代码字节）：窗口与 Wayland
  743,063（wayland-client 298,650、winit-wayland 216,436、sctk 49,554、libxkbcommon 37,442、wayland-protocols 25,107、libloading 23,939、libwayland-client
  23,572 等），Rust 的 core、std、alloc、hashbrown 与回溯（gimli、rustc-demangle 等）539,346，libc 等 C 229,695，wgpu 一侧 103,376（h5box-wgpu 59,359、
  libwebgpu 28,668、wgpu-types 15,349），程序自己 21,919。gles 那份多的是 naga 863,919、wgpu-core 476,980、wgpu-hal 161,192 与它们在 core、alloc
  里展开的泛型；两条都开的再多 wgpu 的 core 后端分派（wgpu 196,910）。计算示例的代码 586,628：没有 winit，Rust 369,598、wgpu 一侧 99,531。
- 上表的程序过了 Asyncify：g12 的 wali-musl 里 `syscall()` 带 fork，预处理后大 12%（只开 WebGPU）到 22%（gles、两条都开、计算 21%）。
  11-27 换 sc1 重编（063ca2e，`apps-sc1.tgz`），不再导入 fork，只加信号检查：预处理后 gles 4,473,808（gzip 1,489,206）、只开 WebGPU 2,043,656
  （654,670）、两条都开 4,823,425（1,604,573）、计算 650,799（236,231），比链接产物还小（wasm-opt 重写了编码）。各道的对照见
  [toolchain-rust.md](toolchain-rust.md)“wgpu 与 winit”第 3 项。同一棵树（063ca2e）在工作站空闲时单跑这一步两回，只换程序包
  （`apps-wcb.tgz` 对 `apps-sc1.tgz`）：起动到第一帧 gles 222–227 → 97–100 ms、只开 WebGPU 62 → 44–47 ms、两条都开 68–70 → 45–49 ms
  （C 的 wgpu-triangle 两回 81–84 ms）；每帧仍 16.61–16.69 ms、进程一侧 0，GPU Worker 一侧与命令数不变；计算示例那一轮 67.2 → 61.4 ms，
  8 轮跨线程的中位 19.9 → 19.7 ms。

- Firefox 155 的 Worker 里没有 WebGPU，只有 gles 后端画：工作站空闲时（f965b12，`apps-g14` 里那一份）每帧 16.69 ms、进程一侧 0–0.04 ms、
  GPU Worker 3.25–3.42 / 0.68–0.70 ms、第一帧 90–94 ms；af1c53d 的复跑里（Firefox 三片同时跑）3.10–3.13 / 0.66–0.68 ms、第一帧 72–73 ms。
- 整轮回归里（82e8dfa 的门槛，各道同时跑）：gles 每帧 16.61–18.55 ms、进程一侧 0–4.31 ms、GPU Worker 执行命令 0.50–1.70 ms、第一帧 239–401 ms；
  只开 WebGPU 16.68–17.93 ms、0–3.44 ms、0.16–0.32 ms、63–287 ms；C 的 wgpu-triangle 16.62–16.69 ms、0、0.23–0.28 ms、84–118 ms。
- 在不带开关的 Chromium（回归用的那个）里 gles 后端 GPU Worker 执行命令每帧 13.1–13.2 ms：WebGL 在那里慢得多（GL 的命令在 Worker 里同步等
  GPU 进程，[gui.md](gui.md)“二期第 2 步”），帧仍跟页面。

### 三种编法的比较与建议

| | gles 后端 | 只开 WebGPU | 两条都开 |
| --- | --- | --- | --- |
| 程序（预处理后，gzip） | 6.6 MB（2.1 MB） | 2.9 MB（0.9 MB），一大半是 winit 与 Wayland | 7.3 MB（2.3 MB） |
| 哪些浏览器能画 | Worker 里有 WebGL 2 的：Chromium、Firefox；WebKit（26.6，Linux 构建）没有 | 有 WebGPU adapter 的：这里只有带开关的 Chromium | 两者之和 |
| 每帧（三角形） | 119 条命令，GPU Worker 一侧随 WebGL 的同步等待（工作站 0.4–0.5 ms，本机近 10 ms） | 17 条，GPU Worker 0.1–0.2 ms，同 C 的 wgpu-triangle | 走哪条同哪条 |
| 起动到第一帧（工作站） | 210–257 ms | 60–74 ms | 64–77 ms（走 WebGPU） |
| 着色器 | naga 把 WGSL 译成 GLSL，再由 WebGL 编 | WGSL 原样交给浏览器 | 同走的那条 |

**建议**：只面向有 WebGPU 的浏览器的程序只开 `webgpu`（小一半多、第一帧快 3 倍、每帧的命令少 6 倍）；要在今天的 Firefox、没有 GPU 的机器上也能
画的开 `webgpu gles`（多 4.3 MB，走 WebGPU 时与只开 WebGPU 的同快）；只开 `gles` 不再有理由，留着作对照与回归。程序只改取 adapter 的那几行
（`h5box_wgpu::pick`），winit、表面与其余代码不变。

### 限制

- eframe 的 GL 两版需要 GPU Worker 支持 WebGL 2（Node 没有 `/dev/gpu`，工作站的 WebKit Worker 没有 WebGL 2），WebGPU 两版的见下文“eframe 0.37 第 4 项”。
- WebGPU 那条画到页面上、读回在工作站的 Chromium 153（82e8dfa 的门槛：页面与 frame 两种都对）与本机的 Chromium 158（11-27）上都对。本机
  先前的失败（canvas 不上页面，`mapAsync` 失败，程序如实退出 4）是云端容器的启动脚本去掉了开关（下文“浏览器与测试用的开关”）。
  Firefox 155（工作站）的 Worker 里没有 `navigator.gpu`：只开 WebGPU 的
  两个程序说 “no GPU here” 退出 3，两条都开的退回 GL 画对。WebKit 没跑（门槛里只作记录的一道，这次没选）。
- **只有 WebGPU 的核心**：wgpu 的原生特性、上面列的 WebGPU 没有的功能都是校验错误；没有 Dawn、wgpu-native 的扩展。
- 键盘：winit 的键表经静态链进的 libxkbcommon，盒里没有 Compose 文件（stderr 报一行 “couldn't find a Compose file”，同 [display.md](display.md)），
  没有死键组合。
- 只在 SwiftShader 上量过；真 GPU 上没量（要人测）。

### eframe 0.37 第 4 项

`egui-glow-demo` 走 glutin、EGL 与 OpenGL ES，`egui-wgpu-demo` 走 wgpu 30 的 GLES 后端，两者的渲染落到 GPU Worker 的 WebGL 2。
`egui-webgpu-demo` 经 h5box-wgpu（上文“自定义后端”）走浏览器的 WebGPU，不链 wgpu-core、wgpu-hal、naga；`egui-webgpu-gl-demo` 先 WebGPU，
Worker 里没有 adapter 时由 eframe 自己建 GLES 后端。四者用 winit 0.30.13 的 Wayland 后端。构建、WebGPU 怎样交给 eframe（`WgpuSetup::Existing`）
及 Noto Sans SC 回退字体见 [Rust 工具链手册](toolchain-rust.md#eframe-与-winit-030)。

GL 两版在 Chromium 和 Firefox 的页面与 frame 模式都核对了屏幕和盒内像素、关窗、缩放、按键与中文组字、可区分的汉字以及嵌入方读写文本剪贴板。
`--frames 8` 的读回像素也单独检查。Linux 工作站上的 WebKit 与 Node 没有这条渲染通路，两种示例分别报出原因并非零退出。

WebGPU 两版（6ea9ca7；画图与读回在工作站 49fb317 的门槛里核对）：

- 带开关的 Chromium 158（下文“浏览器与测试用的开关”）里，页面与 frame 上的按键、中文组字、剪贴板、缩放、关窗、静止时不呈现都通过，
  stderr 是 `h5box-wgpu: backend webgpu`，没有校验错误（h5box-wgpu 把 uncaptured 错误报成 panic）。画到页面与 `--frames 8` 的读回在 158 上
  也对（11-27，开关留下时；容器的启动脚本去掉它们时 canvas 不上页面、`mapAsync` 失败、程序退出 4）。工作站带开关的 Chromium 153 上
  页面与 frame 的画图、读回与上面的操作都对（49fb317 的门槛）。
- Worker 里没有 adapter 时（不带开关的 Chromium、Node）：`egui-webgpu-demo` 在建窗口之前打出 `egui-webgpu-demo: display or renderer unavailable
  (webgpu: the browser gave no WebGPU adapter (…))`，退出 3，不挂住；`egui-webgpu-gl-demo` 打出 `h5box-wgpu: backend gl (webgpu: …)` 后在 GL 上画，
  页面与 frame 的像素、读回与操作同 GL 两版，都过。工作站的 Firefox 155（Worker 里没有 `navigator.gpu`）同样：只走 WebGPU 的说 “no GPU here”
  退出 3，两条都开的退回 GL 画对（49fb317 的门槛）。WebKit 没跑。
- h5box-wgpu 不用补：eframe 用到的表面能力（libwebgpu 先报 adapter 偏好的格式，eframe 取第一个 RGBA8 或 BGRA8 的非 sRGB 格式，不透明窗口的
  alpha 用 `Auto`）、改大小时重配表面、`write_buffer_with` 的暂存、截图读回（复制管线的 `get_bind_group_layout` 与 `map_async`）、每个视口一个
  表面，现有代码都有。egui-wgpu 只在只走 WebGPU 那版改一处日志（adapter 日志行里的厂商名来自 wgpu-hal 的表）。

| 程序 | 链接后（字节） | 预处理后（字节） | gzip -9（字节） |
| --- | ---: | ---: | ---: |
| `egui-glow-demo` | 6,734,570 | 7,860,657 | 2,711,236 |
| `egui-wgpu-demo` | 9,639,684 | 11,638,048 | 3,910,175 |
| `egui-webgpu-demo` | 6,868,263 | 8,004,217 | 2,760,101 |
| `egui-webgpu-gl-demo` | 10,102,282 | 12,209,076 | 4,067,426 |
| `wgpu-rs-triangle` | 5,432,803 | 6,620,067 | 2,100,385 |

上表是 g12 系镜像的构建，五个盒内程序都做了 Asyncify。11-27 换 sc1 重编（063ca2e，`apps-sc1.tgz`）后都不导入 fork，只加信号检查：

| 程序 | 链接后（字节） | 预处理后（字节） | gzip -9（字节） |
| --- | ---: | ---: | ---: |
| `egui-glow-demo` | 6,734,519 | 5,992,028 | 2,068,293 |
| `egui-wgpu-demo` | 9,639,633 | 8,455,798 | 2,891,015 |
| `egui-webgpu-demo` | 6,868,211 | 6,081,417 | 2,095,764 |
| `egui-webgpu-gl-demo` | 10,102,279 | 8,778,289 | 2,994,921 |
| `wgpu-rs-triangle` | 5,446,535 | 4,473,808 | 1,489,206 |

同口径（Chromium 153 带上文的 WebGPU 开关，640×480，各跑两遍并交换次序，11-27 工作站空闲时），`egui-glow-demo` 首帧 429–431 → 269–299 ms，
帧间隔 16.61–16.69 ms、进程 CPU 0.00 两边一样，GPU Worker 0.62–0.70 与 0.49–0.70 ms/帧，每帧 36 条命令。

这里比较 WASM 文件，不含运行时与另装的 Noto Sans SC。只走 WebGPU 的那版与 Glow 差不多大（多 1.8%）：glow、glutin 换成了
egui-wgpu、wgpu 的前端与 h5box-wgpu；两条都开的比只开 wgpu 多 4.9%（gzip 4.0%）。WebGPU 两版是本机编的，glow、wgpu 两版本机编的与工作站的逐字节相同。
网页版 `eframe_template` 的 WASM 约 7.4 MiB，gzip 约 3.0 MiB，完整网页演示约 11.5 MiB、gzip 约 4.4 MiB。两者的内容与盒内示例各有不同，
数值只用于估计下载量。见 [gui.md](gui.md)。

在空闲的工作站上用 0–7 号逻辑线程串行量，每个窗口 640×480。Chromium 使用 SwiftShader，Firefox 在 Xvfb 上用软件 GL。
每个场景跑两次并交换程序次序。首帧从 `box.exec` 前量到观察到 GPU Worker 第一次交换缓冲，取各场景的最小与最大值。
连续重画在首帧后等 1 秒采样约 4 秒。帧间隔用时长除以呈现次数，进程 CPU 取 `/proc/<pid>/stat` 的用户态与内核态计时，
GPU Worker 取执行命令的时间，不计自旋等待。CPU 的计时步长为 10 ms，表里的 0.00 表示没记到一个计时单位。

| 浏览器 | 程序 | 首帧（ms） | 帧间隔（ms） | 进程 CPU（ms/帧） | GPU Worker（ms/帧） | 命令/帧 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Chromium 153 | Glow | 433–447 | 16.61–16.68 | 0.00 | 0.41–0.43 | 36 |
| Chromium 153 | wgpu | 778–854 | 16.61 | 0.12–0.46 | 0.71–0.80 | 182 |
| Chromium 153 | wgpu-rs-triangle | 335–373 | 16.62 | 0.00 | 0.52–0.56 | 119 |
| Firefox 155 | Glow | 263–331 | 16.69 | 0.00–0.08 | 0.61 | 36 |
| Firefox 155 | wgpu | 340–431 | 16.62–16.70 | 0.00–0.04 | 3.91–3.95 | 181–183 |
| Firefox 155 | wgpu-rs-triangle | 216–231 | 16.69–16.70 | 0.00–0.04 | 3.46–3.58 | 119 |

WebGPU 两版没在工作站上量（现在跑性能用独立脚本 `node tests/e2e/display-bench.mjs --only egui`，每个场景两次并交换次序）。下表是迁移前本机同一口径量的（6ea9ca7）：4 核的容器，Playwright 的 Chromium 158，五个程序都在
步骤自己起的带开关的那个浏览器里，WebGL 与 WebGPU 都是 SwiftShader。本机的 WebGL 在 Worker 里同步等 GPU 进程（上文“数字”），GL 那几版的
GPU Worker 一侧比工作站慢得多，只宜同表相比。量这几行时容器的启动脚本去掉了步骤的开关（下文“浏览器与测试用的开关”），WebGPU 的帧不上页面，GPU Worker 照常执行与呈现。

| 浏览器 | 程序 | 首帧（ms） | 帧间隔（ms） | 进程 CPU（ms/帧） | GPU Worker（ms/帧） | 命令/帧 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Chromium 158（本机） | Glow | 605–763 | 16.69–16.84 | 0.88–1.08 | 0.81–0.87 | 36 |
| Chromium 158（本机） | wgpu | 1255–1382 | 21.44–21.72 | 6.15–6.43 | 14.83–15.24 | 181–182 |
| Chromium 158（本机） | WebGPU | 641–734 | 16.69–16.76 | 0.00–0.33 | 0.29–0.36 | 29 |
| Chromium 158（本机） | WebGPU+GL（走 WebGPU） | 690–742 | 16.69–16.76 | 0.00–0.38 | 0.29–0.30 | 29 |
| Chromium 158（本机） | wgpu-rs-triangle | 527–530 | 17.32–17.68 | 1.94–2.16 | 13.22–13.26 | 119 |

- 四个 eframe 程序静止时的每次 4 秒采样都测得 0 次呈现、0 条 GPU 命令和 0 个进程 CPU 计时单位（工作站上 GL 两版同）。三角形一直重画，只量了连续场景。
- 同机比：WebGPU 那版每帧 GPU Worker 是 Glow 的 33–44%，命令 29 条对 36 条，环里每帧的字节相当（19.8 KB 对 19.4 KB，大头是顶点与索引），
  首帧相当；WebGPU+GL 走 WebGPU 时与只走 WebGPU 的同。走 GL 时（没有 adapter）是 wgpu 那一行的路，另多一次问 adapter，没单独量。

**建议：默认仍选 Glow**，决定性的是取舍 7。WebGPU 两版只在 Worker 里有 WebGPU adapter 的浏览器上走 WebGPU：今天是有 GPU 的 Chromium 与带开关的
Chromium；工作站的 Firefox、WebKit，没有 GPU 的机器（不带开关的无头 Chromium）与 Node 上没有。只走 WebGPU 的那版在那里只能退出 3；两条都开的
那版退回 wgpu 的 GLES 后端，那是四版里最慢的一条（每帧的命令是 Glow 的 5 倍，工作站上首帧晚近一倍）。

| 场合 | 选 | 理由 |
| --- | --- | --- |
| 普通 eframe 程序 | `glow` | 有 Worker WebGL 2 就能画（Chromium、Firefox），体积最小，GL 路上最快 |
| 用了 eframe 的 wgpu 接口（`egui_wgpu::Callback`、已有的 wgpu 代码） | `webgpu wgpu` 代替只开 `wgpu` | 有 adapter 时走 WebGPU、每帧比 Glow 还省，没有时同只开 wgpu；只多 4.9%（gzip 4.0%） |
| 确定有 WebGPU adapter（有 GPU 的 Chromium；Windows、macOS 上的 Firefox、Safari 26 待测，下文“要人测的”） | `webgpu` | 比 Glow 只大 1.8%，同机每帧 GPU Worker 省一半多，首帧相当，没有 GL 的翻译层 |

取舍 7 一变（Firefox、Safari 的 Worker 普遍有 WebGPU，或 GPU Worker 在没有 adapter 的浏览器上另给 WebGPU 的实现），只走 WebGPU 的那版就能代替
Glow 作默认：体积相当、每帧更省。未量实体 GPU，也未试完整 `egui_demo_app` 或 egui 的文件拖入。

## 浏览器与测试用的开关

- **Chromium**：有 GPU 的机器上按 [gui.md](gui.md) 2.4 的平台默认开。**无头的 Chromium 要开关才有可用的 adapter**：只加
  `--enable-unsafe-webgpu` 时 Worker 里有 SwiftShader 的 adapter，但 `mapAsync` 失败；加全
  `--enable-unsafe-webgpu --enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader --use-angle=swiftshader`
  才全通（工作站与本机 Chromium 153 都实测）。**开关只在测试里**：浏览器步骤 `tests/e2e/steps/99-display-webgpu.mjs` 自己另起一个带开关的
  Chromium，跑这一个文件的画图、等待与数字几步；回归里其余步骤用的浏览器一个开关也没加，现有的 GL 步骤不受影响。产品代码不认任何开关：
  同一个文件先在运行用的 Chromium（不带开关）里跑 `wgpu-triangle`，核对它得到“浏览器没给 adapter”（下表第三行）、退出码 3。
- **Firefox 155、WebKit 26.6**（工作站，没有 GPU 的 Linux）：Worker 里没有 `navigator.gpu`（[gui.md](gui.md) 2.3）。步骤核对程序得到的是
  `no-adapter 3 no GPU here (/dev/gpu: No such device)`（退出码 3），其余带原因跳过；WebKit 是只记录的一轮。
- **Chromium 158**（云端容器的 headless shell 默认起的，无头）：这个 shell 是一层启动脚本，默认去掉调用方的
  `--use-angle=swiftshader`、`--use-gl=swiftshader`；那样有 adapter、计算对，但 WebGPU 的 canvas 不上页面也不进 `screenshot()`（32,32,32 的底色），
  用过表面之后 `mapAsync` 失败（“A valid external Instance reference no longer exists”）。设 `CHROMIUM_KEEP_GL_SWITCHES=1` 开关就留下，
  `99-display-webgpu`、`-webgpu-apps`、`-wgpu-rs`、`-egui` 都过（11-27）。`npm run regress` 让它起 Playwright 自己的 Chromium 153、
  开关照给，同工作站（[testing.md](testing.md)“和工作站一样”）。
- 真的 GPU 上的 Chromium、Firefox（Windows、macOS 上默认开）、Safari 26：没测，见“要人测的”。

## 数字

Chromium 153 无头加上面的开关（SwiftShader），`99-display-webgpu.mjs` 打出的；本机 4 核（同时还有别的程序在跑），工作站是回归里的
（16 线程，ca70276、0721afc、cf514f1 三轮；只经环的往返是后两轮）。box 里的计时（`clock_gettime`）粒度约 5 µs。

| 项 | 本机 | 工作站 |
| --- | --- | --- |
| `requestAdapter`、`requestDevice`（程序里从调用到回调） | 5.5–9.6 ms、3.0–4.8 ms（浏览器自己在一个普通 Worker 里 2.8–3.4 ms、1.0–1.5 ms） | 4.3–12.4 ms、2.5–2.8 ms |
| 带超时的 WaitAny，等不会发生的（超时 50 ms） | 50.2–50.3 ms 后 `TimedOut` | 50.1 ms 后 `TimedOut` |
| 生产方每条（C，1 万对 setBindGroup + draw，环放得下） | 47–73 ns（一次 93 ns）；writeBuffer（16 字节）50–89 ns | 25–54 ns；26–35 ns |
| 端到端每条（10 万对，环装不下：Worker 的速度，含 end、finish 与一次往返） | 255–411 ns | 173–181 ns |
| Worker 一侧每条（执行端在普通 Worker 里、喂 JS 写的命令，不在 box 里） | setBindGroup + draw 97–194 ns（直接调 50–106 ns）；writeBuffer 189–373 ns（直接调 190–270 ns） | 没量 |
| 往返：只经环（requestAdapter 要 Vulkan，Worker 当即回答；201 次连着） | 中位 10–35 µs、p90 15–180 µs（9 次） | 中位 10–15 µs、p90 30–85 µs；睡前先看门铃与不看的两个构建交替各 8 轮：中位 5.1–10.0 对 20.0–25.1 µs、p90 15.1–30.0 对 34.9–44.9 µs（下文） |
| 往返：onSubmittedWorkDone（没有新的提交，浏览器的 Promise） | 中位 0.79–1.00 ms、p90 0.92–1.34 ms | 中位 0.77–0.84 ms、p90 0.81–0.99 ms |
| 帧间隔 | Fifo：平均 16.4–16.6 ms、中位 16.6–16.7 ms；Immediate：平均 0.09–0.32 ms（页面至多 60 帧） | 16.4–16.6、16.6–16.7 ms；0.03–0.09 ms |
| 从 submit 到上屏（帧回调） | 中位 32.9–33.1 ms、p95 34.5–34.9 ms（两帧：提交的这一帧下一次上屏，帧回调在其后一帧） | 32.9–33.0、34.9–35.7 ms |
| 从进程起动到第一帧（含 adapter、device、着色器与管线） | 296–373 ms | 231–313 ms |

体积（gzip 都是命令行的 `gzip -9`）：`gpu.webgpu.js` 63,335 字节（17,505），按需载入；`gpu.worker.js` 56,786 → 58,332（16,358 → 16,885）；
`kernel.worker.js` 468,278 → 468,467（160,027 → 160,084）；`frame.js` 16,070 → 16,075（6,814 → 6,818）；`h5box.js`、`process.worker.js`、
`display.js` 不变；wgpu-triangle.wasm 159,965（链接）→ 149,444（预处理后，56,886）。

- **主脚本的增量**：`kernel.worker.js` +189 字节（gzip +57）：`/dev/gpu` 的连接要带 API、按 API 记“没有”、给环找会话（`Gpu.session`），以及
  没有时日志里说一次原因。`gpu.worker.js` +1,546（gzip +527）：启动按 API 查、载入 WebGPU 的部分、按 op 与表面号转给它、按名字认环
  错误。`frame.js` +5：把 GPU Worker 的脚本地址随端口交给页面。
- 经环的往返比 GLES 的 `glFinish`（工作站中位 4.9 µs，[gui.md](gui.md)“二期第 1 步”）多一段：回答经事件环、库读完再调回调。
- **WaitAny 睡前先看一会门铃（`h5_spin_on`）留着**，按量到的数定：工作站上 9549376 的源码编两个 wgpu-triangle（有它的预处理后与 apps-g12e 的逐字节相同；另一个去掉那一行），同一次
  启动的带开关 Chromium 里交替各跑 8 轮 `--bench 10000`（每轮 201 次连着的往返，轮次顺序隔轮对调）。只经环的往返有它中位 5.1–10.0 µs、
  p90 15.1–30.0 µs，没它 20.0–25.1 µs、34.9–44.9 µs，8 轮里没有一轮重叠：Worker 几微秒就答，睡下去再被叫醒要多十几微秒。等浏览器 Promise
  的往返（onSubmittedWorkDone）两者一样（中位 805–825 对 785–830 µs、p90 855–880 对 850–865 µs）：答得慢的等待里先看一会门铃没有显出代价。
- **换线程时排先后（上文“几个线程”）在单线程程序上的开销量不出来**：同一次启动的带开关 Chromium 里（工作站），apps-g12e 的 wgpu-triangle
  （之前）与带 `follow()` 的库重编的（之后）交替各 8 轮 `--bench 10000`：生产方每条（setBindGroup + draw）之前 20.5–26.0 ns、之后 22.3–24.5 ns
  （另一轮 31.0 ns），端到端 457–603 对 456–556 ns，只经环的往返中位 5.1–15.1 对 10.0 µs。`wgpu-compute --threads 20` 的一轮（三个新线程：
  建缓冲与管线、马上用、等两个 Future；含 createComputePipelineAsync 与线程的起停）本机 67–134 ms，工作站回归里 50–142 ms（页面与 frame）。
- 本机 4 个核上 box 的线程与 SwiftShader 争核，端到端偏大；GLES 一侧同样的量本机也比工作站大一倍上下。
- **第 2 步的体积**：`gpu.webgpu.js` 63,335 → 63,414 字节（gzip 17,505 → 17,558）：动态偏移的上限、放弃环时让事件环作废（`lose()`），去掉了
  用不到的 `dynamicOffsets`。`gpu.worker.js` 58,332 → 58,710（16,885 → 17,030）：关环时先告诉写的一方、同一地址的环只读一个、放弃放过
  webgpu.h 命令的环时连带事件环，以及给量用的条数、字节与时间（`self.h5boxGpu`）。`kernel.worker.js` 468,467 → 468,468（160,084 → 160,086）：同一
  地址的环再转给 Worker。`h5box.js`、`process.worker.js`、`frame.js`、`display.js` 不变。`libwebgpu.a` 111,610 → 111,914（ring 6,046 → 6,276：
  `follow()`、比较交换地告诉 HEAD；wgpu 66,962 → 67,035：WaitAny 看事件环、动态偏移的上限），wgpu-triangle.wasm 预处理后 149,444 → 150,149
  （gzip 56,886 → 57,123）。

### Dear ImGui：OpenGL ES 版与 WebGPU 版

同一个界面（Dear ImGui 1.93.0 自己的示例，1280×800，Fifo），同一次启动的带开关 Chromium 153 里轮流各跑两遍（`99-display-webgpu-apps.mjs`
打出的），每遍起动 1 s 后量 4 s：每帧的时间、进程一侧的 CPU（`/proc/<pid>/stat` 的 utime + stime，内核按 10 ms 采样）、GPU Worker 一侧
执行命令的时间与等门铃前空转的时间、每帧读的命令条数与环里的字节（按指针传的大块数据不在内）、起动到第一帧。工作站是两轮回归里的
这一道（这一道 4 个核；1f2a3dd、e63f70b，共各 4 遍），本机 4 核。

| 项 | imgui-demo（OpenGL ES） | imgui-wgpu-demo（WebGPU） |
| --- | --- | --- |
| 每帧 | 工作站 24.2–29.1 ms；本机 30.0–31.5 ms | 59.1–75.6 ms；68.0–69.2 ms |
| 进程一侧的 CPU，每帧 | 5.0–7.0 ms；2.9–3.8 ms | 3.4–6.5 ms；2.4–2.9 ms |
| GPU Worker：执行命令 / 等门铃前空转，每帧 | 20.0–25.2 / 0.65–0.73 ms；27.3–28.4 / 0.64–0.66 ms | 0.37–0.67 / 0.92–1.07 ms；0.68–0.76 / 0.97–1.02 ms |
| 每帧的命令、环里的字节 | 62 条、41.7–42.0 KB | 39 条、7.7–7.9 KB |
| 起动到第一帧 | 292–510 ms；406–419 ms | 232–372 ms；345 ms |
| 程序（预处理后 / gzip -9） | 3,591,243 / 1,161,331 字节 | 3,633,998 / 1,174,364 字节 |

- **慢在 GPU 进程，不在命令环与执行端**：本机把窗口改小再量（`box.display.update`，脚本不入库），WebGPU 版每帧 1280×800 71.6 ms、640×400
  20.0 ms、320×200 16.7 ms（跟页面），OpenGL ES 版 29.6、17.0、16.7 ms：都随像素数降，是 SwiftShader 在 CPU 上光栅化的量；WebGPU 版 GPU Worker
  一侧每帧不到 1.1 ms，进程一侧几毫秒。WebGPU 版每个像素贵约 2.4 倍的原因没查实：ImGui 的 WGSL 片元着色器每个像素一次 `pow`（gamma），
  OpenGL 版的没有；Dawn 与 ANGLE 用 SwiftShader 的方式也不同。真 GPU 上没量（要人测）。
- OpenGL ES 版的 GPU Worker 一侧时间长，是 WebGL 的调用在 Worker 里同步等 GPU 进程（同样随像素数降：640×400 时 3.25 ms）；WebGPU 的调用不等，
  执行命令每帧不到 0.7 ms（工作站），平均每条 10–17 µs，多半是 submit、present（一次整帧的拷贝与提交）、建视图与 pass 这几条在浏览器
  WebGPU 里的开销，生成 switch 只省得了解码那几十纳秒一条：**不是瓶颈，“以后”里的生成 switch 不做**。
- 体积：WebGPU 版多 42,755 字节（gzip 13,033）：libwebgpu 与 `imgui_impl_wgpu`（含它为 WGVK 带的 SPIR-V 着色器）代替 `imgui_impl_opengl3`；
  两个都链 SDL3 带的 EGL 与 GLES（同一份 SDL3）。

## 限制

- 只有核心 API；Dawn、wgpu-native 的扩展不做。`wgpuInstanceGetWGSLLanguageFeatures` 与
  `wgpuInstanceHasWGSLLanguageFeature` 经握手第 3 字的 32 位位图返回浏览器 `navigator.gpu.wgslLanguageFeatures` 中属于
  `webgpu.h` 核心枚举（1–31）的项，不认识的浏览器特性名忽略。SPIR-V 的着色器、Wayland 以外的表面、
  `MultipleDevicesPerAdapter`、`ShaderSourceSPIRV` 两个 instance 特性不给（要了就 `wgpuCreateInstance` 返回 NULL）。
  `set_immediates` 只在浏览器有 `setImmediates` 时才行，否则是 uncaptured 错误。
- **几个线程用 WebGPU**：命令的先后只按程序排好的（上文“几个线程”）；两个线程不排先后地同时用同一个对象（例如同时往一个 pass 里录），
  命令怎样交错不定，同原生实现（webgpu.h 的 encoder、pass 不能几个线程同时用）。几个线程轮流放命令时，每换一次线程等一次 Worker 读完上一个。
- 一个进程的 WebGPU 与 GLES 共用一个 GPU Worker：进程先连 WebGPU、后用 GL 时，WebGL 2 没有探测，没有时到 `eglMakeCurrent` 才失败
  （`EGL_BAD_ALLOC`），而不是 `eglInitialize`。
- 设备放掉（最后一个引用）时 Worker 只忘掉它，GPU 内存等回收或进程结束（`destroy()` 照常立即释放）。
- 只在 SwiftShader 上的 Chromium 核对过画图（工作站 153、云端容器 158）。

## 要人测的

- 有 GPU 的 Chromium（Windows、macOS、ChromeOS；Linux 上 144 起的 Intel Gen12+、147 起的 NVIDIA 加 Wayland）：`wgpu-triangle` 在页面与 frame 里
  画得出、`--bench` 与 `--frames` 的数，与这里的 SwiftShader 比；`imgui-wgpu-demo` 与 `imgui-demo` 1280×800 每帧的时间（这里 WebGPU 版慢在
  SwiftShader 光栅化，真 GPU 上该跟页面）；`wgpu-windows` 两个窗口各自的帧；`wgpu-rs-triangle-webgpu`、`-both` 与 `wgpu-rs-compute`；`egui-webgpu-demo`、`egui-webgpu-gl-demo` 与 Glow 版同机比每帧的数。
- Firefox 141+（Windows）、145/147+（macOS）上 Worker 里的 WebGPU：同上；Linux 上的 Firefox 应得到 `no-adapter`。
- Safari 26（macOS、iOS）：Worker 里有没有 `navigator.gpu` 与 adapter，OffscreenCanvas 的 `webgpu` 上下文出不出帧。

## 以后

- `mapSync()`（Chromium 145 起在 Worker 里试验）若进了标准，`mapAsync` 在 Worker 里可以少一次异步。
- Dawn 写的 C++ 示例（三期的下一步）。
- 热路径若还要快：由生成器写一个 switch（同 GLES 的 `dispatch.ts`）代替事先建好的调用。第 2 步拿 Dear ImGui 量过（上文“数字”），执行端
  每帧不到 0.7 ms、不是瓶颈，没做；一帧上万条命令的程序再量。

## 怎样量的

脚本不入库。A：Dawn 8f149350（2026-11-23 的 main），它的 DEPS 钉的 jinja2、markupsafe、abseil-cpp、partition_alloc；Dawn 的生成器出 wire 的
代码，`wali-c++ -std=c++20 -O2 -fno-exceptions -fno-rtti` 逐个编客户端、服务端与它们要的 common、utils、Tint、abseil 的文件（镜像 g5），链三个
程序：只有客户端（经 `GetProcs()`，全部函数）、只有服务端（proc 表是一张什么都不做的表）、两者在一个进程里的 bench；与一个空的 C++ 程序
比大小（`llvm-strip` 后、gzip -9）。bench：客户端与服务端在同一个 box 进程里（本机 `node bin/h5box.mjs --add`），客户端序列化进内存里
的一段缓冲，先只序列化、再交给服务端的 `HandleCommands`；服务端的 proc 表什么都不做（建对象返回假的句柄，requestAdapter、requestDevice
立即回答），量的是 wire 本身。各 20 万对 setBindGroup + draw、20 万次 writeBuffer，跑 4 次。B：同样
的口径链 `all.c`（`wgpuGetProcAddress` 的表：整个库）与 `core.c`（只建、放一个 instance）。Worker 一侧的每条：`src/gpu/webgpu.ts` 用 esbuild 打进
一个普通 Worker，由 `RingWriter` 写命令、在 Chromium 的真 WebGPU 上执行，与直接调同样的方法比。纹理过不过任务边界：一个 Worker 里取 canvas
的当前纹理，同一个任务里画并提交、隔一个任务再提交、提交后隔 50 ms 再提交，三种各 6 帧，看校验错误与页面上的像素。
