# 任务书：wgpu 的自定义后端（接 libwebgpu，走浏览器的 WebGPU）

> 2026-11-26 写，交给接手的人独立完成。做完后把结果并进 [webgpu.md](../webgpu.md) 等手册，删掉这份文件。
> 这是图形界面三期第 3 步剩下的部分（[gui.md](../gui.md) 第三期那一行、[webgpu.md](../webgpu.md)“Rust：wgpu”）。

## 目标

给 Rust 的 wgpu 30 写一个自定义后端（`wgpu::Instance::from_custom`）：wgpu 的调用经 FFI 落到盒里的 `libwebgpu`（本项目的
webgpu.h 实现），再经 GPU Worker 到浏览器的 WebGPU。WGSL 原样交给浏览器，程序里不链 wgpu-core、naga、wgpu-hal。拿不到 WebGPU
adapter 时，程序退回现有的 gles 后端（经 EGL、OpenGL ES 到 WebGL 2）。

项目所有者的取舍：图形界面重性能与体积；WebGPU 只在部分平台可用是接受的（gui.md 取舍 7）。这件事的收益就在这两点上：gles 那条
一个三角形的程序预处理后 6,620,067 字节（gzip 2,090,051），C 直接调 webgpu.h 的同一个三角形 150,149 字节；每帧命令 119 条对 17 条，
Chromium 上起动到第一帧 212–218 ms 对 86–87 ms（webgpu.md“数字”，后者是 C 的 `wgpu-triangle`）。

## 先读

- `CLAUDE.md`、`AGENTS.md`：约定、目录、约束；工作站怎么用，在 AGENTS.md“项目记忆”的环境一条。
- [webgpu.md](../webgpu.md)：整篇。要紧的是“怎样做的”“Future 与等待”“几个线程”“表面”“没有 adapter 时”“限制”“浏览器与测试用的开关”，
  以及“Rust：wgpu”（其中“自定义后端：链得起来吗”“两条后端的比较与建议”“限制”）。
- [toolchain-rust.md](../toolchain-rust.md)“wgpu 与 winit”“第三方 crate”；[toolchain.md](../toolchain.md) 里 WebGPU 一节（`build-webgpu.sh`）。
- [testing.md](../testing.md)：门槛、按改动选测试的规则、在工作站上跑回归。

## 现状

- **libwebgpu**：webgpu-headers 的核心 API（头文件原样，202 个函数都定义），命令经进程的命令环交给 GPU Worker，由它调浏览器的 WebGPU。
  盒内一侧在 `tools/toolchain/webgpu/`（`wgpu.c`、`surface.c`、生成的 `wgpu-gen.h`），生成器 `tools/gen-webgpu.mjs`（读 webgpu-headers 的
  `webgpu.json`），Worker 一侧 `src/gpu/webgpu.ts`、`webgpu-api.ts`、`webgpu-ops.ts`。C 示例 `wgpu-triangle`、`wgpu-compute`、`wgpu-windows`、
  `imgui-wgpu-demo` 都在回归里。
- **gles 后端**（做了）：`tools/toolchain/rust/wgpu-rs-triangle/`（wgpu 30.0.2 加 winit 0.31.0-beta.4 的 Wayland 后端），由 `build-wgpu-rs.sh` 编；
  `patch-wasm-linux.sh` 把几个 crate 的 wasm32 条件改成“wasm32 且不是 Linux”，`static-dl.c` 让 libEGL、libwayland-client 等静态链进。
  Chromium、Firefox 上核对过像素（`tests/e2e/steps/99-display-wgpu-rs.mjs`；Node 上是 `tests/integration/wgpu-rs.test.ts`）。
- **自定义后端**（只探了路，探路程序没入库）：wgpu 只开 `custom`、`std`、`parking_lot`，自己写 `InstanceInterface`、`AdapterInterface`，经 FFI
  调 `wgpuCreateInstance`（要 `TimedWaitAny`）、`wgpuInstanceRequestAdapter`、`wgpuInstanceWaitAny`、`wgpuAdapterGetInfo`。链接产物 409,299 字节，
  没有未定义的符号；在带开关的 Chromium 153 里拿到 “google | swiftshader”。只开 `custom` 的 wgpu 不用改任何 crate。

## 要做的

1. **后端 crate**：在 `tools/toolchain/rust/` 下单独建一个 crate（名字自定），实现 wgpu 30.0.2 的自定义后端接口，即 `src/dispatch.rs` 里的
   各个 `*Interface`（webgpu.md 数的是 29 个 trait、153 个方法），经 FFI 调 libwebgpu。别的 Rust 程序以路径依赖用它；程序只用 wgpu 的公开 API。
2. **FFI 由 webgpu.h 生成，不手写**：可以用 bindgen 按 wasm32 生成（先看 Rust 镜像里有没有 libclang），也可以让 `gen-webgpu.mjs` 从同一份
   `webgpu.json` 写出 Rust 的声明（与 `wgpu-gen.h` 同源，加单元测试核对生成物是最新的）。两条自己比、选一条；结构体按 wasm32 的布局（指针 32 位）。
3. **退路**：先 `Instance::from_custom` 建 instance、`request_adapter`；失败了再 `Instance::new` 只开 `Backends::GL` 重来（webgpu.md“两条后端的
   比较与建议”）。用 cargo 特性选编法：只要 WebGPU（小），或两条都要（带上 gles 后端，约多 5 MB）。程序在 stderr 打出走的是哪条后端。
4. **示例**：`wgpu-rs-triangle` 加上这两种编法（或另起程序，自定），行为与输出同现在（`--frames N`、读回、`no-adapter …` 退出码 3）；
   再加一个 Rust 的计算示例，语义同 `wgpu-compute.c`（存储缓冲、dispatch、`map_async` 读回并核对）。
5. **构建**：`build-wgpu-rs.sh` 编出各个变体（或另写脚本），`crates.txt` 列出链进去的 crate 与许可；预处理照旧用 `tools/prepare-wasm.mjs`。
6. 测试、数字、文档：见下文“验收”“交付”。

## 设计要点

标了“自定”的由你定，定下的写进 webgpu.md。

- **异步与等待**（自定）：wgpu 的 `request_adapter`、`request_device`、`pop_error_scope`、`get_compilation_info` 是 future，`map_async`、
  `on_submitted_work_done` 是回调，`Device::poll` 推进它们；libwebgpu 的 Future 由 `wgpuInstanceWaitAny`（超时大于 0 要 `TimedWaitAny`）与
  `wgpuInstanceProcessEvents` 推进（webgpu.md“Future 与等待”）。要求：`pollster::block_on` 等 future 时不空转，等在 WaitAny 上；`poll` 带等待时
  等到提交的工作做完；`map_async` 的回调在 `poll` 里调到；GPU Worker 走了时等待以错误结束，不挂住。
- **线程**（自定）：不改 crate 时，wgpu 在 wasm32 上把对象当成不能跨线程（网页的语义）；`patch-wasm-linux.sh` 改过条件就照 Linux 编（Send、
  Sync，WALI 有线程）。两条都开的编法反正要改；只开 WebGPU 的改不改自定，但要测一种跨线程用法（例如在另一个线程 `write_buffer` 或
  `submit`），不支持就写明。libwebgpu 多线程的语义见 webgpu.md“几个线程”。
- **表面**：winit 给的 Wayland 句柄（raw-window-handle）转成 `WGPUSurfaceSourceWaylandSurface`；格式、present 模式（Fifo、Immediate）、alpha、
  用途都照 libwebgpu 答的给（webgpu.md“表面”）。
- **特性与上限**：只报 adapter 答的核心 WebGPU 特性，wgpu 的原生特性一律不报。BLAS/TLAS、pipeline cache、外部纹理、SPIR-V 或 GLSL 的
  着色器源等不支持：给 wgpu 的错误（错误作用域或 uncaptured），能不 panic 就不 panic，接口只能 panic 的写明。
- **着色器与错误**：只有 WGSL，原样交给浏览器；编译信息经 `get_compilation_info` 给出。WebGPU 的校验错误进 wgpu 的错误作用域与
  `on_uncaptured_error`；设备丢失进 device-lost 回调（`destroy()` 时是 `Destroyed`）。
- **libwebgpu 不够用时**：先改生成器与 `wgpu.c`，C 示例和现有步骤保持全绿；命令格式有改动要记进 webgpu.md。
- **参考**：wgpu 自己的浏览器后端 `wgpu-30.0.2/src/backend/webgpu.rs`（web-sys 版，4,493 行，MIT OR Apache-2.0），wgpu 类型到 WebGPU 的映射
  几乎一一对应；dawn-wgpu 0.1.2（BSD-3-Clause，跟 wgpu 28，经自定义后端接 Dawn 的 webgpu.h，约 4,000 行），可以看接 webgpu.h 的写法。
  可以照着写；拷了代码就在 `NOTICE` 里记来源，许可照 LICENSE 原文。不用 Dawn 的扩展（dawn-wgpu 不能直接用的原因见 webgpu.md）。

## 不做

- 改 wali-musl 的 `syscall()`（去掉 Rust 程序的 Asyncify 要靠它）：项目所有者 11-26 已同意，另外做，会换工具链镜像。这里照旧用
  现在的镜像、照旧过 Asyncify（预处理后大约大 22%），数字照实写；换了镜像以后重编、重量一次。
- eframe 的 GLES 示例见 [webgpu.md](../webgpu.md#eframe-037-第-4-项)。这份任务不接 eframe，也不做 Dawn 写的 C++ 示例、
  webgpu.h 的扩展与各实现的私有扩展或实体 GPU 的测量。
- 不动 GLES 那条执行端与二期的 GL 程序。

## 验收

1. **只开 WebGPU 的编法**：在带开关的 Chromium 里（照 `99-display-webgpu.mjs` 的做法：步骤自己起一个带开关的 Chromium，产品代码不认开关），
   页面与 frame 两种都画出三角形：页面上与 `box.display.screenshot()` 里像素对，读回的最后一帧对，退出 0，GPU Worker 随之结束。
2. **没有 adapter 的地方**（不带开关的 Chromium、Firefox、WebKit、Node）：只开 WebGPU 的编法打出 `no-adapter …`、退出码 3，不挂住。
3. **两条都开的编法**：带开关的 Chromium 走 WebGPU；Firefox 退回 GL 并画对（核对像素）；WebKit 同现在，得到 EGL 的失败、退出 3；Node 退出 3。
4. **计算与错误**：计算示例结果对；一次故意的校验错误能在错误作用域里拿到；`destroy()` 设备时 device-lost 回调拿到 `Destroyed`。
5. **线程**：一种跨线程用法能用，或写明不支持与原因。
6. **数字**（工作站，机器空闲；口径同 webgpu.md“数字”：640×480、Fifo、起动 1 s 后量 4 s）：三种编法（只 WebGPU、只 gles、两条都开）
   的体积（链接产物、预处理后、gzip -9）与每帧数字（进程一侧 CPU、GPU Worker 执行命令、每帧的命令数与环里的字节、起动到第一帧），与 C 的
   `wgpu-triangle` 并列。只开 WebGPU 的程序里不能有 wgpu-core、naga、wgpu-hal（用 `cargo tree` 或符号核对），体积要列出大头。
7. **不退步**：现有的 WebGPU 与 GL 步骤（`99-display-webgpu*.mjs`、`99-display-wgpu-rs.mjs`、`95-display-gl.mjs` 等）与集成测试照旧通过。

## 交付

- 在自己的分支上提交，格式照 CLAUDE.md（中文 `type:说明`，下面每行 `- 描述`）。合入 `main` 前过 testing.md 的门槛：`npm run regress`
  （按改动）在 Node、Chromium、Firefox 全绿；程序包里换了或加了程序时，在 `affected` 的计划上加跑用到它的文件（`--plan-file`），不跑 `full`；
  WebKit 只作记录。失败先归类，只有 testing.md 列为已知偶发的才能单独复跑。
- 程序包：新程序放进工作站上的一个新包（`w10/apps-<名>.tgz`，不覆盖已有的），并在 [third-party-programs.md](../third-party-programs.md)
  “下一个带程序包的版本要加的（未发布）”一节写清。新程序在 `tools/mkrootfs.mjs` 的 `NAMED_ONLY`（只在点名时进镜像）、
  `tools/release/components.tsv`、`tools/toolchain/desktop/`（有窗口的才要）各加一条。
- 文档：重写 webgpu.md 的“Rust：wgpu”（做法、取舍、限制、数字、建议），补 toolchain-rust.md 的编法，改 gui.md 第三期那一行和 status.md 的
  WebGPU 一行，在 testing.md 记门槛；目录有变就改 AGENTS.md。最后删掉这份任务书。
- 回报：一段结论（能不能用、体积、性能、限制、没做的）加上数字表。

## 工作站与规矩

- 编译和浏览器回归在工作站上做（AGENTS.md“项目记忆”的环境一条）：一切放在 `~/h5box-toolchain/` 里和以 `h5box-` 开头的 Docker 里，另起
  自己的目录，不动别人的目录、`h5box-demo` 容器和已有的程序包；吃 CPU 的命令经 `w11-regress/with-lock.mjs` 排队，合计最多 16 个线程
  （0–15 号）；临时文件和大文件用完就删。
- 工具链镜像：Rust 用 `h5box-toolchain-rust:g14`（以 `h5box-toolchain:g12` 为底，sysroot 里有 webgpu.h）；在自己的机器上就照 toolchain.md、
  toolchain-rust.md，用仓库里的 Dockerfile 建。
- 许可：项目是 Apache-2.0；新链进来的 crate 要宽松许可，逐个读 LICENSE 原文；不用 BrowserPod 的代码或资源。文档与提交里不写个人信息。
