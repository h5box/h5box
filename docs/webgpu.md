# WebGPU：webgpu.h 到浏览器的 WebGPU

> 现状：盒内 C/C++ 程序照上游 `webgpu-headers`（`a1dc7740`）核心 API 链静态库 `libwebgpu`，Rust 程序经自定义后端 `h5box-wgpu`（`wgpu::Instance::from_custom`）或 `wgpu` GLES 后端；调用经与 GLES 共用的命令环进进程的 GPU Worker，按需载入 `gpu.webgpu.js` 落到浏览器的 WebGPU。只在浏览器 Worker 能拿到 WebGPU adapter 时可画（[gui.md](gui.md#总体形态与取舍)），否则按 `webgpu.h` 如实失败不挂住。构建命令与校验见 [toolchain.md](toolchain.md)（“WebGPU：libwebgpu 与示例”“raylib 与 Dear ImGui”）及 [toolchain-rust.md](toolchain-rust.md)（“wgpu 与 winit”“eframe 与 winit 0.30”）；Wayland 表面、canvas 托管与静止截图两段时限见 [display.md](display.md)（“OpenGL ES 的窗口”）。

## 选型：Dawn wire 与自己生成的序列化

两条路线都实编实量过（口径见下文“怎样量的”）：**A** 盒内链 Dawn wire 客户端，GPU Worker 放 wire 服务端 + emdawnwebgpu；**B（采用）** 按 `webgpu.yml` 自己生成序列化走 GLES 命令环，GPU Worker 解码直调浏览器 WebGPU。

| 维度 | A：Dawn wire | B：自己生成的序列化（采用） |
| --- | --- | --- |
| 盒内库净增量（全函数，`-O2`，strip / `gzip -9`） | 592,356 / 152,630 B（不含 Wayland）；经 proc 表把整库链进，最小程序同大小 | 121,560 / 38,644 B（含 `libwayland-client`）；只建放 instance 仅 31,452 / 13,069 B |
| GPU Worker 一侧（原始 / `gzip -9`） | 服务端 462,654 / 112,301 B（尚未含 emdawnwebgpu） | `gpu.webgpu.js` 63,335 / 17,505 B（选型期实测，按需载入） |
| 生产方 / Worker 侧每条（`setBindGroup` + `draw`） | 序列化 59–72 ns（Node 盒，20 万对，4 次另有 1 次离群 203 ns）；服务端 wasm 解码 + 空 proc 表多 30–40 ns（**不含** emdawnwebgpu wasm→JS 跨越，未量） | 生产方 25–73 ns（浏览器盒，1 万对）；JS 解码比直调多 50–90 ns（97–194 vs 50–106 ns）；端到端 173–411 ns |
| 带超时的 `WaitAny` | 阻塞期间需另起线程读回程调 `HandleCommands`（多一个 Worker）或改 EventManager | futex 等事件环门铃，不多开线程 |
| 头文件与跨版本兼容 | Dawn 自有 `webgpu.h`；wire 格式只在同一 Dawn 提交间成立，dist 升级即不匹配 | 上游 `webgpu-headers` 原样；生成器保 op 编号，握手核对 `WEBGPU_VERSION`，不匹配令 `requestAdapter` 报双端版本 |
| 构建依赖与预处理 | 浅克隆 550 MB + Jinja2/abseil/partition_alloc/Tint + C++20，wasm 假定 Emscripten；链客户端即引出 `SYS_fork`/`SYS_execve`，整程序被迫过 Asyncify（970 KB → `-O` 预处理 30 s） | 仅 Node 跑 `gen-webgpu.mjs` + `wali-cc` 编 5 个 C 文件（`ring`/`wgpu`/`surface` 与生成的协议、proc 表，`build-webgpu.sh` 2 s）；不导入 `fork`，不过 Asyncify |

**结论**：选 **B**。每条开销上 A 不占优：生产方 A 在 Node 盒量、B 在浏览器盒量，环境不同只属同一量级、不比高低；Worker 侧即便用 Dawn wire 服务端，wasm 解码之后仍绕不开引入 Emscripten 编译 `emdawnwebgpu`（每条再跨一次 wasm→JS 与对象表，未量故 A 无端到端数）或手写 wasm→JS 绑定层——后者正是方案 B 本身。按 1 万条/帧算，解码侧每条差几十 ns 仅 0.3–0.9 ms/帧，远抵不过 5–10× 体积、构建耦合与强制 Asyncify 的代价。

## 怎样做的

- **命令环与指针策略**（`tools/toolchain/gles/ring.c`、`src/gpu/webgpu-ops.ts`、`src/gpu/webgpu.ts`）：与 GLES 共用每线程 512 KiB 环，op 号段 GLES `< 1024`、`webgpu.h` 方法 `0x1000..`、库自有命令 `0x1800..`。纯定长参数（及末尾 `u32`/对象数组）走直传字，其余序列化进流（≤ 32 KiB 内联进环，否则 `DATA_POINTER` 并等 Worker 读完）。**对齐暗约定**：仅 `write_texture` 与描述符流（`streamOf`）按字解码要求 `DATA_POINTER` 4 字节对齐；`writeBuffer`、`unmap`、`set_immediates` 按字节读，放行任意对齐（`ggml-webgpu` 必需）。
- **实例握手与 WGSL 特性位图**：`OWN.instance` 报事件环地址与 `WEBGPU_VERSION`；版本匹配回 3 字 `[1, workerVersion, wgslMask]`（不匹配回 `[0, workerVersion]`，余字清零）。第 3 字第 `n` 位对应 `WGPUWGSLLanguageFeatureName` 值 `n`（1–31，未知浏览器名忽略；`gen-webgpu.mjs` 单独把 `packed4x8_integer_dot_product` 映射为 JS 名 `packed_4x8_integer_dot_product` 并断言枚举不超过 31）。该扩展**未提 `WEBGPU_VERSION`**，保持前后兼容（旧 Worker 配新库第 3 字为 0）。
- **代码生成守卫**：`node tools/gen-webgpu.mjs` 同步生成 `tools/toolchain/webgpu/wgpu-gen.h`（80 个结构体 `_Static_assert` 核对大小）与 `tools/toolchain/rust/h5box-wgpu/src/ffi.rs`（90 个编译期大小断言），`--check` 进 `tests/unit/webgpu.test.ts`；更新 `webgpu.json` 时须带 `--from <文件> --commit <40位哈希>`，既有 op 编号不变。
- **Chromium 153 热调用坑与共享内存拷贝边界**：
  - Worker 侧 `invoker` 必须**省略末尾 `undefined` 参数**——Chromium 153 对冷调用 `setBindGroup(i, g, undefined)` 放行，调热后却抛 `"cannot be converted to a sequence"`（独立 Worker 第 78,273 次起抛，经执行端每次都抛；`setVertexBuffer`/`setIndexBuffer` 10 万次不抛）。
  - `writeBuffer` 内联路径直接把共享内存环视图交给 WebGPU（零拷贝）；`setBindGroup` 动态偏移因 WebGPU 拒收共享内存视图，经 Worker 私有 `Uint32Array(MAX_DYNAMIC_OFFSETS = 1024)` 传入，超过 1024 时库只发个数、Worker 传 1025 个零让 WebGPU 按正常校验错误（进错误作用域或 uncaptured）报错而不作废环。
  - `requestDevice` 对浏览器不认的上限（不在 `adapter.limits` 中）删除并记日志，避免浏览器直接拒绝。
- **信任边界与跨包错误识别**：非法对象 id、越界、未知 `sType` 或对齐错抛 `RingError` 作废该环；`gpu.webgpu.js` 为独立打包自带一份 `RingError` 类，主 Worker 必须按名字判（`isRingError`），不可 `instanceof`。WebGPU 抛出的类型异常转为该对象所属设备的 `uncaptured` 校验错误。
- **设备释放与销毁**：对象最后引用释放仅发 `OWN.release` 让 Worker 忘掉 id，**不调 `device.destroy()`**（其他对象可能仍引用它）；因 Worker 的 `deviceIds`（`Map<GPUDevice, number>`）强引用持有该 `GPUDevice` 直至会话 `close()`，期间 GC 不会回收它，显存须等显式 `wgpuDeviceDestroy` 或会话关闭才释放。

### Future 与等待

- **64 KiB 事件环**：Worker 兑现浏览器 Promise 后反向写入进程共享内存中的事件环并按门铃（环满时暂存 `pending` 每 1 ms 重试）；`device.onuncapturederror` 调 `preventDefault()` 抑制浏览器控制台刷屏。
- **`wgpuInstanceWaitAny`**：`timeout > 0` 要求创建 instance 时启用 `TimedWaitAny` 且一次 ≤ 64 个（否则 `WaitStatus_Error`）。实现先读门铃再排事件，未就绪先短暂自旋 `h5_spin_on` 再经 `wali.SYS_futex` 按单调时钟每次至多睡 100 ms。**保留自旋的依据**：工作站空闲 8 轮交替 A/B 实测纯环往返中位数从 20.0–25.1 µs 降至 **5.1–10.0 µs**（p90 34.9–44.9 → 15.1–30.0 µs，8 轮无重叠），而对慢 Promise（`onSubmittedWorkDone` ~0.8 ms）无额外代价。
- **回调派发与映射拷贝**：`AllowSpontaneous` 与 uncaptured 错误在 `WaitAny`、`ProcessEvents`、`QueueSubmit`、`SurfacePresent` 时排空。`mapAsync` 把映射区间拷进进程内存副本（浏览器 `getMappedRange` 不返回 SAB；`size == 0` 仍分 1 字节保非空指针），写映射（含 `mappedAtCreation`）在 `unmap` 时回传。
- **断环唤醒全进程**：任一放过 WebGPU 命令的环因坏命令被弃，或 GPU 会话关闭时，Worker 作废事件环并按其门铃，令**任意线程**（即使从未发过命令）睡在 `WaitAny` 上都立醒并返回 `WaitStatus_Error`；只放过 GL 命令的环作废不连累 WebGPU。

### 几个线程

- **跨线程定序（`gles/ring.c` `follow()`）**：WebGPU 对象属进程而环属线程，Worker 各自读环本无先后。当线程发 `op >= H5_ORDERED_OP`（`0x1000`，含 `OWN.*`）且上一条此类命令由他线程发出时，`follow()` 用 CAS 把前环 `HEAD` 推至其 `ended`、按铃并等其 `TAIL` 追上（先自旋再 futex）再写本条；GLES（`< 0x1000`）不参与。`h5_close_ring()` 与 `follow()` 共锁防读已关环。**单线程零可见开销**：工作站空闲 8 轮交替 A/B，`wgpu-triangle --bench 10000` 生产方 20.5–26.0 vs 22.3–24.5 ns（另含 1 轮 31.0 ns），端到端 457–603 vs 456–556 ns。
- **关环与同址复用**：线程退出发 `h5CloseRing` 等 Worker 推完 `TAIL` 并移除环后再释放内存；后续新线程若复用同一地址，内核仍转给 Worker，Worker 忽略活跃环的重复登记。

### 表面与多窗口

- 仅认 `WGPUSurfaceSourceWaylandSurface`（余者返回 `NULL` 并打 stderr）；`surface.c` 独立目标文件使无窗口 C 计算程序不链 Wayland；经 `h5box_gpu_v1` 绑定并以 `SURFACE_KEY`（`0x80000000`）与 EGL 表面区分。
- **为何画进离屏双纹理而非直画 canvas**：Chromium 153 最小原型实测，canvas 当前纹理在某任务提交后，一旦任务结束再提交即报 `"Destroyed texture used in a submit"`，而 GPU Worker 在一帧中间会结束任务（等门铃、`TURN_MS = 8 ms`）。因此 `getCurrentTexture` 给 Worker 离屏纹理（加 `COPY_SRC`），`present` 在同一任务内 `copyTextureToTexture` 到 canvas 并留作 `presented` 供静止 `screenshot()` 立即读回，多帧表面在两张纹理间轮换（**代价是每帧一次整帧 GPU 拷贝**，同 GLES 每帧 blit，**且多帧表面多占一张同尺寸显存纹理**；留存 `presented` 本身不再多拷第二遍，纹理初值无定义；静止截屏策略与两段时限见 [display.md](display.md)“OpenGL ES 的窗口”）。顺带支持 sRGB 表面格式（`bgra8unorm-srgb`）：canvas 按去 `-srgb` 的底层格式配置即可拷入。
- **非直观限制**：首帧前显示未给 canvas 时 `present` 至多等 `SURFACE_WAIT_MS = 5 s`，超时退画进 Worker 自有 canvas 并记日志；`wgpuSurfaceGetCapabilities` 报 5 种格式（浏览器偏好格式、其 sRGB、另一种、其 sRGB、`rgba16float`；偏好非 rgba8/bgra8 时默认 `bgra8unorm`）、`Fifo`/`Immediate`、`Opaque`/`Premultiplied`，**但 `box.display.screenshot()` 仅支持 `bgra8*`/`rgba8*`（`rgba16float` 返回 `null`）**，且非 `premultiplied` 截屏强制 alpha=255。
- **多窗口节拍**：Fifo（含 `FifoRelaxed`/`Undefined`）按表面各自在独立 `wl_event_queue` 上等上一帧回调，按实现多线程画多窗口互不阻塞（未专门实测单窗不出帧时另一窗的表现）；单线程顺序 present 多个 Fifo 窗口时一窗停则整循环停（同原生 Wayland）。`Immediate`/`Mailbox` 不等。

### 没有 adapter 时

| 场景 | 程序可见行为（均不挂住，Future 立即或由 Worker 完结） |
| --- | --- |
| Node（无 `/dev/gpu`） | `Unavailable`，`"no GPU here (/dev/gpu: No such file or directory): WebGPU needs a browser page with WebGPU in workers"`，stderr 报一次 |
| 浏览器 Worker 无 `navigator.gpu`（工作站 Firefox 155、WebKit 26.6） | Worker 启动即答 `unsupported`（不载 `gpu.webgpu.js`），内核按 API 缓存，后续进程直得 `ENODEV`（`/dev/gpu: No such device`） |
| 有 `navigator.gpu` 但无 adapter（无头未开开关或 GPU 被拉黑） | `Unavailable`，`"the browser gave no WebGPU adapter (WebGPU is turned off here, or the GPU is blocked)"` |
| `libwebgpu` 与 Worker 版本不符 | `Unavailable`，消息列双端版本 |

`/dev/gpu` 的 `GPU_IOC_CONNECT` 按请求的 API 单独探测并缓存（开 WebGPU 不占 WebGL 探测上下文，WebKit 无 GL 不连累 WebGPU）。**跨 API 坑**：同一进程若**先连 WebGPU 后用 GL**（且此前无进程把 GL 探成不支持），会话已存在不再探测 WebGL 2，`eglInitialize` 成功但到 `eglMakeCurrent` 才报 `EGL_BAD_ALLOC`。

## 现成的程序：Dear ImGui 1.93.0

- 官方 `example_sdl3_wgpu` + `imgui_impl_wgpu` **零源码修改**即可运行，构建见 [toolchain.md](toolchain.md)（“raylib 与 Dear ImGui”）。关键在于编译定义 **`IMGUI_IMPL_WEBGPU_BACKEND_WGVK`**——三种后端宏中 `_DAWN` 要 Dawn C++ 包装、`_WGPU` 调 `wgpu-native` 日志扩展且假设回调同步执行，唯 `_WGVK` 照上游 `webgpu-headers` 核心写；选 `_WGVK` 的代价仅是渲染器自报 `"WGVK"` 并多链入未用的 SPIR-V 退路着色器。另与 GLES 版 `imgui-demo` 相同，因链入 SDL3（消息框 `fork`）整程序仍需过 Asyncify。
- **上游未改的悬空栈指针隐患**：`imgui_impl_wgpu` 建着色器时包校验错误作用域，`pop` 回调选 `AllowSpontaneous` 写入其栈变量且不等就返回；`libwebgpu` 在下一次进库（`submit`/`present`/`WaitAny`/`ProcessEvents`）时才调该回调，届时栈帧已销毁。目前仅因后端内置 WGSL 没错而不触发，自定义出错 WGSL 会踩栈。

## Rust：wgpu

构建脚本（`build-wgpu-rs.sh`、`patch-wasm-linux.sh`、`static-dl.sh`）、`sc1` 去 Asyncify 前后体积与 `wgpu-hal` 2.147 s 栅栏截断补丁见 [toolchain-rust.md](toolchain-rust.md)（“wgpu 与 winit”）。同一源码支持三类编法：`gles`（经 EGL → WebGL 2）、`webgpu`（经 `h5box-wgpu` → WebGPU）、`webgpu gles`（优先 WebGPU、无 adapter 退 GLES）。

### 自定义后端：h5box-wgpu

`tools/toolchain/rust/h5box-wgpu/`（自有 `Apache-2.0 OR MIT`，实现 wgpu 30.0.2 `custom` 的 29 个 trait）参照 `wgpu` 浏览器后端（`src/backend/webgpu.rs`）的映射与 `dawn-wgpu` 接 `webgpu.h` 的写法独立实现，**没有拷第三方代码，不加 `NOTICE`**；只开 `wgpu` 的 `custom`/`std`/`wgsl`，WGSL 原样交浏览器，**零 `wgpu-core`/`naga`/`wgpu-hal`**（`build-wgpu-rs.sh` 检查 `crates.txt` 守卫）。关键设计与约定：

- **为何自生成 `ffi.rs` 而非 bindgen 或 `dawn-wgpu`**：Rust 工具链镜像无 `libclang`，由 `gen-webgpu.mjs` 与 `wgpu-gen.h` 同源生成并做 90 项 `size_of` 编译期断言；`dawn-wgpu` 绑定基于 Dawn `dawn.json`（仅 x86_64/aarch64）并依赖 Dawn 扩展与链接 Dawn，不可用。
- **异步、`poll` 与断 Worker**：回调全用 `AllowSpontaneous`。await 项（adapter/device/error scope/compilation info）在 `wgpuInstanceWaitAny` 上 futex 阻塞（`pollster::block_on` 不空转）；非 await 回调（`map_async`、`on_submitted_work_done`）进待办表，由 `poll(Poll)`（`ProcessEvents`）或 `poll(Wait)`（追加一次 `OnSubmittedWorkDone` 后等待办清空）排空。GPU Worker 消失（`WaitStatus_Error`）时 future 报错、待办回调以失败触发、设备报 `DeviceLostReason::Unknown`（`"the GPU worker is gone"`），不挂住。
- **WebGPU 缺失功能统一报同序校验错误（不 panic）**：光追（BLAS/TLAS）、pipeline cache、外部纹理、非 WGSL / passthrough 着色器、mesh shader、multiview、`multi_draw_*_count`、`clear_texture`、pipeline statistics、pass/encoder 上 `write_timestamp`、非 `Fill` `PolygonMode`、保守光栅化、`ClampToBorder`、原子存储纹理、非 WebGPU 用途位/查询类型/表面色域均通过向 `libwebgpu` 编译一段引用未定义名 `h5box_not_supported_<项>` 的 WGSL 触发浏览器同序校验错误（进当前错误作用域或 uncaptured，代价是一次着色器编译）。唯一有意 `panic` 为未设 handler 时的 uncaptured 错误（与 wgpu 一致）。
- **特性映射边界与 `pick()` 建面次序**：`conv::FEATURES` 仅映射 **16 项** WebGPU 特性（原生特性在 `request_device` 报 `RequestDeviceError`；`webgpu.h` 更新的核心特性如 `subgroups`/`texture-formats-tier1` 尚未在 `h5box-wgpu` 映射），`wgsl_language_features()` 映射 wgpu 30 暴露的 4 项；`downlevel_capabilities()` 报全量，内部计数与内存报告为空，调试捕获为空操作。`pick()` 走 WebGPU 时**先 `request_adapter` 后建表面**（避免无 adapter 时白在页面建 canvas），退 GLES 时**先建表面后 `request_adapter`**（EGL adapter 绑窗口）。注意 `h5box-wgpu` 始终引用 `wgpuInstanceCreateSurface`，因此无窗口 `wgpu-rs-compute` 仍需链 `-lwayland-client`。

### wgpu 与 winit 在 wasm32 的 Linux 上

实测修正早期按常规 Linux 目标的假设（另见 [gui.md](gui.md#两条桥共用底座与-webgpu-衔接)）：上游 `wgpu-hal` 30.0.2 与 `glow` 0.17 对任何非 Emscripten `wasm32` 一律编 WebGL（web-sys）后端并丢弃 `khronos-egl`/`libloading`；`winit` 0.30/0.31 对 `target_family = "wasm"` 一律走 `winit-web`，且其 Wayland 后端总经 `client_system` 调 C `libwayland-client`（`wayland-dlopen` 只决定静态链还是 `dlopen`），键盘经 `xkbcommon-dl` 强制 `dlopen` `libxkbcommon`（缺失即在键盘出现时 `unwrap()` panic）。跨 crate 补丁、GL `GLintptr`/`GLsizeiptr` 6 函数宽度垫片与 `dlsym(RTLD_DEFAULT)` 见 [toolchain-rust.md](toolchain-rust.md#wgpu-与-winit)。另须守住一处 EGL 契约：`gles/egl.c` 必须报 **`EGL_NATIVE_RENDERABLE = EGL_TRUE`**（同 Mesa），否则 `wgpu-hal` 拒认窗口表面（`"gl not compatible with provided surface"`）。

### EGL 等库：静态链接，不用侧模块（第 0 项）

crate 经 `dlopen` 找 `libEGL`/`libwayland-*`/`libxkbcommon`（后续 `static-dl.sh` 亦支持 `fontconfig`/`dbus`），盒内采用静态链 + `--wrap=dlopen,dlsym,dlclose,dlerror`（`static-dl.c` 按构建期生成的符号表回答；4 个基础库初测 46/84/4/108 个符号），而非编 `.so` 侧模块。工作站 `rs4` 同源实测（链接产物字节，未预处理）：

| 维度 | 静态链接 + `static-dl.c`（采用） | 侧模块（`.so`） |
| --- | --- | --- |
| 主程序固定增量 | 0（仅多几 KB 符号表） | `-rdynamic` 导出整份 libc：空程序 15,209 → 804,213 B（**+789,004 B**） |
| 库体积 | 只链用到函数 | 整库装入：libEGL+GLES 85,127 + wayland-client 50,036 + wayland-egl 1,178 + xkbcommon 356,267 B |
| 调用与线程开销 | 直接函数指针（glow 本就如此） | 每次调用过侧模块跳板，每线程各实例化一遍各库（[dynamic-loading.md](dynamic-loading.md)） |

侧模块净多 **0.79–1.28 MB**（未计预处理）且每帧 GL 调用多一层；此外 Rust 主程序做成 `-rdynamic` 本身未通（`--whole-archive libc.a` 与 rustc 自带 libc 重定义，放行重复后仍缺 compiler-rt `__multc3`）。

### 三种编法的比较与建议

数据取自工作站空闲 Chromium 153（带开关，SwiftShader，640×480 Fifo，4 s 采样；原由 `99-display-wgpu-rs.mjs` 测得，现跑数脚本在 `node tests/e2e/display-bench.mjs --only wgpu-rs`），体积与首帧已更新为 `sc1` 去 Asyncify 重编值（`063ca2e`，`g14`→`sc1` 全表见 [toolchain-rust.md](toolchain-rust.md#wgpu-与-winit) 第 3 项）：

| 维度 | `gles` 后端 | 只开 `webgpu` | 两条都开（`webgpu gles`） | C `wgpu-triangle` 对照 |
| --- | --- | --- | --- | --- |
| 预处理后体积 / `gzip -9`（`sc1`） | 4.47 / 1.49 MB | **2.04 / 0.65 MB** | 4.82 / 1.60 MB | 0.15 / 0.06 MB |
| 哪些浏览器可画 | Worker 有 WebGL 2（Chromium、Firefox；Linux WebKit 26.6 无） | 有 WebGPU adapter（当前仅带开关/有 GPU Chromium） | 两者之和 | 同左 |
| 每帧命令 / 字节 / GPU Worker 忙 | 119 条 / 1,520 B / 0.42–0.45 ms（`wgpu-hal` 画进自有渲染缓冲，present 时 `glBlitFramebuffer` 再 `eglSwapBuffers`） | **17 条 / 404 B / 0.16–0.18 ms** | 走哪条同哪条 | 17 条 / 348 B / 0.16 ms |
| 着色器路径 | `naga` 运行时将 WGSL 译成 GLSL 再由 WebGL 编译 | WGSL 原样交浏览器 | 同走的那条 | 同左 |
| 首帧（`sc1` 工作站，进程内 `main()` 至首次 present） | 97–100 ms | **44–47 ms** | 45–49 ms（走 WebGPU） | 81–84 ms（含固定 50 ms `wait-timeout`） |

- **其余环境与计算对照**：三者稳态均跟 60 fps（16.6–16.7 ms），进程 CPU 10 ms 采样均为 0；不带开关 Chromium 153 / 本机 4 核 Chromium 158 中 WebGL 同步等 GPU 进程，GLES GPU Worker 飙至 **13.1–13.2 / 9.9–10.0 ms/帧**，Firefox 155 GLES 为 3.10–3.42 ms/帧（首帧 72–94 ms）。`wgpu-rs-compute`（`sc1`）：651 KB（gz 236 KB），65,536 项一轮 61.4 ms，8 轮跨线程中位 19.7 ms。
- **体积大头（`webgpu` 链接产物 2.62 MB 代码段按 crate 拆解）**：winit+Wayland 743 KB + Rust std/alloc/回溯 539 KB + libc 230 KB，而 wgpu 侧仅 103 KB（`h5box-wgpu` 59 + `libwebgpu` 29 + `wgpu-types` 15 KB）；`gles` 多出 `naga` 864 + `wgpu-core` 477 + `wgpu-hal` 161 KB 与泛型展开。
- **建议**：只面向 WebGPU 浏览器选 `webgpu`（小一半多、首帧快 2 倍多、命令少 6 倍）；需兼容现今 Firefox 或无 GPU 环境选 `webgpu gles`（多 2.78 MB / gz +0.95 MB，走 WebGPU 时与纯 `webgpu` 同速）；纯 `gles` 仅作对照与回归。

### eframe 0.37 第 4 项

四个示例（`egui-glow-demo`、`egui-wgpu-demo`、`egui-webgpu-demo`、`egui-webgpu-gl-demo`）的 `winit 0.30.13` / `WgpuSetup::Existing` 接线与 Noto Sans SC 字体构建见 [toolchain-rust.md](toolchain-rust.md#eframe-与-winit-030)。`h5box-wgpu` 零改动即满足 eframe 全部需求（含偏好格式、缩放重配、暂存写与截图读回）。

**预处理后体积**（`sc1` 无 Asyncify，`063ca2e`，纯 WASM 不含运行时与 CJK 字体；网页 `eframe_template` 约 7.4 / 3.0 MiB gz，完整演示约 11.5 / 4.4 MiB gz 仅作量级对照）：

| 程序 | 链接后（B） | 预处理后（B） | `gzip -9`（B） |
| --- | ---: | ---: | ---: |
| `egui-glow-demo` | 6,734,519 | 5,992,028 | 2,068,293 |
| `egui-wgpu-demo` | 9,639,633 | 8,455,798 | 2,891,015 |
| `egui-webgpu-demo` | 6,868,211 | 6,081,417 | 2,095,764 |
| `egui-webgpu-gl-demo` | 10,102,279 | 8,778,289 | 2,994,921 |

**连续重画实测**（640×480，两遍交换次序，首帧从 `box.exec` 前量到观察到 GPU Worker 首次交换缓冲，含进程启动、口径异于上节进程内 `main()` 计时；首帧后等 1 s 采 4 s；现跑数用 `node tests/e2e/display-bench.mjs --only egui`；WebGPU 两版工作站尚未重跑，先列同机本机 4 核 Chromium 158 相对对照，注意本机 WebGL 同步等 GPU 进程故 GL 列偏慢，不可跨机混比）：

| 环境 | 程序 | 首帧（ms） | 帧间隔（ms） | 进程 CPU（ms/帧） | GPU Worker（ms/帧） | 命令/帧 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 工作站 Chromium 153（SwiftShader，GL 项为 `g12`；`sc1` Glow 首帧降至 269–299 ms） | Glow / wgpu / `wgpu-rs-triangle` | 433–447 / 778–854 / 335–373 | 16.61–16.68 | 0.00 / 0.12–0.46 / 0.00 | 0.41–0.43 / 0.71–0.80 / 0.52–0.56 | 36 / 182 / 119 |
| 工作站 Firefox 155（Xvfb 软件 GL） | Glow / wgpu / `wgpu-rs-triangle` | 263–331 / 340–431 / 216–231 | 16.62–16.70 | 0.00–0.08 | 0.61 / 3.91–3.95 / 3.46–3.58 | 36 / 181–183 / 119 |
| 本机 4 核 Chromium 158（`6ea9ca7`，SwiftShader） | Glow / wgpu | 605–763 / 1,255–1,382 | 16.69–16.84 / 21.44–21.72 | 0.88–1.08 / 6.15–6.43 | 0.81–0.87 / 14.83–15.24 | 36 / 181–182 |
| 本机 4 核 Chromium 158（同批，未留 `--use-angle` 致帧未上屏但 Worker 照常执行呈现） | WebGPU / WebGPU+GL（走 WebGPU） | 641–734 / 690–742 | 16.69–16.76 | 0.00–0.38 | **0.29–0.36** | **29** |

四个程序静止 4 s 均测得 **0 呈现 / 0 GPU 命令 / 0 进程 CPU**。同机比 `webgpu` 比 `glow` 体积仅多 1.5%（gz 1.3%），每帧 GPU Worker 仅为 Glow 的 33–44%（29 vs 36 命令，环字节 19.8 vs 19.4 KB 相当）；`WebGPU+GL` 退回 GL 时走 `wgpu` 同路，另多一次问 adapter（未单独量数）。

**推荐（默认仍选 `glow`）**：受限于 WebGPU 平台覆盖取舍（[gui.md](gui.md#总体形态与取舍)）——无 WebGPU adapter 时纯 `webgpu` 只能退 3，而 `webgpu+gl` 退回四版里最慢的 `wgpu` GLES（命令为 Glow 5 倍、工作站首帧晚近一倍）。待 Firefox/Safari Worker 普遍有 WebGPU 或 Worker 提供软件退路后，纯 `webgpu` 可替代 `glow` 作默认：

| 场合 | 推荐特性 | 理由 |
| --- | --- | --- |
| 普通 eframe 程序 | `glow` | Chromium/Firefox Worker WebGL 2 通用，最小，GL 路最快 |
| 依赖 `egui_wgpu` 接口（如 `Callback`） | `webgpu wgpu`（替代纯 `wgpu`） | 有 adapter 走 WebGPU 比 Glow 更省，无时同纯 `wgpu`，仅多 3.8%（gz 3.6%） |
| 确定目标有 WebGPU adapter | `webgpu` | 比 Glow 仅大 1.5%，GPU Worker 省一半多，无 GL 翻译层 |

## 浏览器与测试用的开关

- **无头 Chromium 必带 5 个开关**：`--enable-unsafe-webgpu --enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader --use-angle=swiftshader`（`WEBGPU_SWITCHES`）。**踩坑**：只加 `--enable-unsafe-webgpu` 能拿到 SwiftShader adapter 但 `mapAsync` 失败；丢掉 `--use-angle=swiftshader`（云端容器 Chromium 158 启动脚本默认剥离它，需 `CHROMIUM_KEEP_GL_SWITCHES=1`，`npm run regress` 自动对齐，见 [testing.md](testing.md#和工作站一样)）会导致计算对但 canvas 不上屏（纯底色 32,32,32）且用过表面后 `mapAsync` 报 `"A valid external Instance reference no longer exists"`。
- **开关仅限测试**：产品代码零开关；7 个 WebGPU 浏览器步骤（`99-display-webgpu*`、`99-display-wgpu-rs`、`99-display-egui` 及三个 GPU Craft 步骤 `99-display-{modeling,cadcraft,photocraft}`，见 [testing.md](testing.md)）均自行另起带开关的 Chromium，不污染主回归浏览器；其中前 4 个步骤还会先在未带开关的浏览器验证纯 WebGPU 程序报 `Unavailable` / 退出码 3（三款 GPU Craft 带 GLES 自动回退，Chromium 下直接起带开关浏览器，不测该项）。
- **Linux Firefox 155 / WebKit 26.6**（工作站无 GPU）：Worker 均无 `navigator.gpu`，程序报 `/dev/gpu: No such device` 退 3，其余画图步骤按因跳过。

## 数字

以下为 Chromium 153 无头带开关（SwiftShader）实测（工作站回归 16 线程 `ca70276`/`0721afc`/`cf514f1` 与 `e63f70b`；本机 4 核容器含 SwiftShader 争核；原由 `99-display-webgpu*.mjs` 产出，现跑数迁至 `node tests/e2e/display-bench.mjs --only webgpu|webgpu-apps`；盒内 `clock_gettime` 粒度 ~5 µs）。按需脚本 `gpu.webgpu.js` 二步快照为 63,414 B（`gzip -9` 17,558 B），示例 `.wasm` 体积见 [toolchain.md](toolchain.md)（“WebGPU：libwebgpu 与示例”“raylib 与 Dear ImGui”）。

| 项 | 本机（4 核） | 工作站 |
| --- | --- | --- |
| `requestAdapter` / `requestDevice`（调用到回调） | 5.5–9.6 / 3.0–4.8 ms（普通 Worker 直调 2.8–3.4 / 1.0–1.5 ms） | 4.3–12.4 / 2.5–2.8 ms |
| 带超时 `WaitAny`（50 ms 空等不发生事件） | 50.2–50.3 ms 后 `TimedOut` | 50.1 ms 后 `TimedOut` |
| 生产方每条（1 万对 `setBindGroup` + `draw` / 16 B `writeBuffer`） | 47–73 / 50–89 ns | 25–54 / 26–35 ns |
| 端到端每条（10 万对，满环：Worker 吞吐） | 255–411 ns | 173–181 ns |
| Worker 独立微基准每条（执行端 vs 直调 WebGPU） | `setBindGroup+draw` 97–194 vs 50–106 ns；`writeBuffer` 189–373 vs 190–270 ns | — |
| 往返：纯经环（201× 连续失败 `requestAdapter`） | 中位 10–35 µs（p90 15–180 µs） | 回归 16 线程中位 10–15 µs（p90 30–85 µs）；空闲 8 轮 A/B 中位 5.1–10.0 µs（p90 15.1–30.0，开 `h5_spin_on`；关自旋 20.0–25.1 µs；比 GLES `glFinish` 4.9 µs 多事件环一段） |
| 往返：`onSubmittedWorkDone`（浏览器 Promise） | 中位 0.79–1.00 ms（p90 0.92–1.34） | 中位 0.77–0.84 ms（p90 0.81–0.99） |
| `wgpu-triangle` 帧间隔（Fifo / Immediate）与 submit→上屏 | Fifo 16.4–16.6 ms / Imm 0.09–0.32 ms / 上屏中位 32.9–33.1 ms（2 帧） | 16.4–16.6 / 0.03–0.09 / 32.9–33.0 ms |
| `wgpu-triangle` 首帧（进程内，含 50 ms `wait-timeout` 与首帧前 `--bench 10000`）/ `wgpu-windows` 双窗 30 帧间隔 | 296–373 ms / — | 231–313 ms / 平均 16.0–16.5 ms（中位 16.5–17.9） |
| `wgpu-compute`（异步建管线 / 单遍算+读回 / 3 线程一轮） | 60–87 ms / 21–39 ms / 67–134 ms | — / — / 50–142 ms（20 轮，页面与 frame） |

### Dear ImGui：OpenGL ES 版与 WebGPU 版

同界面 1280×800 Fifo，同一次启动的带开关 Chromium 153 轮流各跑两遍（起动 1 s 后采 4 s；工作站 4 核回归 `1f2a3dd`/`e63f70b` 共各 4 遍）：

| 项 | `imgui-demo`（OpenGL ES） | `imgui-wgpu-demo`（WebGPU） |
| --- | --- | --- |
| 每帧（工作站 / 本机） | 24.2–29.1 / 30.0–31.5 ms | 59.1–75.6 / 68.0–69.2 ms |
| 进程 CPU（每帧，10 ms 采样） | 5.0–7.0 / 2.9–3.8 ms | 3.4–6.5 / 2.4–2.9 ms |
| GPU Worker 忙 / 空转（每帧） | **20.0–25.2** / 0.65–0.73 ms（本机 27.3–28.4 / 0.64–0.66） | **0.37–0.67** / 0.92–1.07 ms（本机 0.68–0.76 / 0.97–1.02） |
| 每帧命令 / 环内字节（不含大指针） | 62 条 / 41.7–42.0 KB | 39 条 / 7.7–7.9 KB |
| 首帧 / 预处理体积（`gzip -9`） | 292–510 ms / 3.59 MB（1.16 MB） | 232–372 ms / 3.63 MB（1.17 MB） |

**瓶颈归因与优化取舍**：缩窗实测（本机 1280×800 → 640×400 → 320×200：WebGPU 71.6 → 20.0 → 16.7 ms；GLES 29.6 → 17.0 → 16.7 ms）证明慢在 SwiftShader CPU 光栅化，但 WebGPU 版每像素贵约 2.4 倍的原因**尚未查实**（可能与 ImGui WGSL 片元着色器每像素多一次 `pow` gamma，以及 Dawn 与 ANGLE 调用 SwiftShader 方式不同有关）；GLES 的 GPU Worker 长耗时则是 WebGL 同步等 GPU 进程（640×400 降至 3.25 ms）。WebGPU 执行端每帧仅 < 0.7 ms（平均 10–17 µs/条，大头在浏览器 `submit`/整帧拷贝 `present`），**因此不做“生成 switch 派发替代 `invoker`”优化**（仅能省几十 ns/条），留待单帧上万条命令负载再量。

### 怎样量的

- **通用回归/对比口径**：在空闲主机（`with-lock.mjs` 独占）同一浏览器启动内至少跑两遍并交换次序（A→B、B→A）；现行跑数入口为 `node tests/e2e/display-bench.mjs --only webgpu|webgpu-apps|wgpu-rs|egui`（不进回归门槛）。
- **选型 A vs B 脚本（未入库）**：A 取 Dawn `8f149350`（`wali-c++ -std=c++20 -O2 -fno-exceptions -fno-rtti`，镜像 `g5`）编客户端、服务端与同进程 20 万对微基准（Node 盒，服务端 proc 表为空操作）；B 按同口径链全库 `all.c` 与最小 `core.c` 扣空程序比大小，Worker 侧用 esbuild 打包 `webgpu.ts` 喂 JS 环命令对比真 WebGPU 直调。

## 限制

- **仅核心 API**：不做 Dawn / `wgpu-native` 扩展；SPIR-V 着色器、非 Wayland 表面、`MultipleDevicesPerAdapter`、`ShaderSourceSPIRV` 及 `timedWaitAnyMaxCount > 64` 均不支持（请求不支持的 instance 特性或超限令 `wgpuCreateInstance` 返回 `NULL`）。`set_immediates` 仅浏览器提供 `setImmediates` 时可用，否则报 uncaptured 校验错误。`h5box-wgpu` 目前仅映射 16 项 `wgpu::Features` 与 4 项 `WgslLanguageFeatures`（不含 `subgroups`/`texture-formats-tier1` 等较新核心特性）。
- **表面、截屏与混用边界**：`rgba16float` 表面无法被 `box.display.screenshot()` 截屏（返回 `null`）；单进程先连 WebGPU 再用 GL 时缺少 WebGL 2 探测，延后到 `eglMakeCurrent` 报 `EGL_BAD_ALLOC`；放掉设备最后引用不立即释放显存（Worker 的 `deviceIds` 强引用持有至会话 `close()`，提前释放须显式 `destroy()`）；多线程未同步并发操作同一对象为未定义行为（同原生），换线程须等前环排空；Rust/winit 静态 `libxkbcommon` 无 Compose 表（无死键，见 [display.md](display.md)“键盘”）。
- **未测真机（待人测）**：全部画图与性能仅在无头 Chromium SwiftShader（153/158）核对，未实测真 GPU 上的 Chromium（Windows/macOS/ChromeOS/Linux Vulkan）、Firefox 141+（Windows）/ 145+（macOS）Worker WebGPU（各平台支持矩阵见 [gui.md](gui.md#浏览器支持基线截至-2026-11-21)）、Safari 26（macOS/iOS，需确认 Worker `navigator.gpu` 与 OffscreenCanvas `webgpu` 出帧），以及真 GPU 下 ImGui 1280×800 与 eframe 帧时对比（亦未试完整 `egui_demo_app` 或 egui 文件拖入）。
- **后续**：若 Chromium 145 试验的 Worker `mapSync()` 进标准，`mapAsync` 在 Worker 侧可少一次异步；Dawn C++ 示例待后续补；单帧上万条命令负载再评估是否生成 switch 派发。
