# ARM64 Vulkan ICD → WebGPU 协议与翻译设计（`arm64-vulkan`）

> 状态：第 0 步设计定稿（一期：Compute + Headless；二期 Graphics + Wayland WSI 见文末预留）。
> 本文档说明盒内 AArch64 Vulkan ICD（`libvulkan_h5box.so`）、GPU Worker（`src/gpu/vulkan*.ts` → `dist/gpu.vulkan.js`）与 SPIR-V → WGSL 翻译器（`dist/gpu.naga.wasm`）之间的传输协议、内存模型与着色器改写规则。合入主干时并入手册。

---

## 1. 连接与通道设计

### 1.1 `/dev/gpu` 连接：`GPU_API_WEBGPU` 复用（不新增 `GPU_API_VULKAN`）

进程首次初始化 Vulkan（`vkEnumeratePhysicalDevices`）时打开 `/dev/gpu` 并调用：

```c
ioctl(fd, GPU_IOC_CONNECT /* 0x4801 */, GPU_API_WEBGPU /* 1 */);
```

**复用 `GPU_API_WEBGPU`（1）而不另设 `GPU_API_VULKAN`（2）的理由**：
1. 宿主前提完全相同：Vulkan-on-WebGPU 与 `webgpu.h` 在 GPU Worker 启动阶段需要校验的唯一宿主能力都是 Worker 内存在 `navigator.gpu`（Linux Firefox / WebKit 的 Worker 没有 `navigator.gpu` 时两者同样当即返回 `ENODEV`，共用 `Gpu.unsupported` 缓存）。
2. 零内核增量：`src/kernel/gpu.ts` 与 `src/gpu/protocol.ts` 无需改动，`kernel.worker.js` 体积增量 **0 字节**。
3. 按需懒加载：GPU Worker（`src/gpu/worker.ts`）仍按命令 `op` 号段分派。仅当收到首个 Vulkan 命令（`op ∈ [0x2000, 0x2100)`）时才 `importScripts('gpu.vulkan.js')` 并加载同级 `gpu.naga.wasm`；只用 GLES 或 `webgpu.h` 的进程零额外下载与内存开销。
4. 无 `/dev/gpu` 环境（Node 宿主）或 `GPU_IOC_CONNECT` 返回 `ENODEV` 时，ICD 不报错崩溃，也不阻塞：`vkCreateInstance` 照常成功，`vkEnumeratePhysicalDevices` 返回 `0` 个物理设备（符合 Vulkan 规范；若上层显式要求设备而无可用设备，由调用方按标准处理，进程干净退出）。

### 1.2 AArch64 `ioctl` 边界守卫与不信任客体内存

- **`src/arm64/syscalls.ts`**：将 `GPU_IOC_RING`（`0x4802`）加入 `IOCTL_POINTERS`。原实现仅对 `_IOC_DIR(req) != 0`、0x89xx 套接字与终端表检查 `a[2]`，导致 `0x4802` 绕过地址守卫。加入后，AArch64 传入的环地址 `base` 强制满足 `LOW (0x10000) <= base < 2^32`（否则返回 `-EFAULT`），再经内核 `GpuSession.ring()` 校验 64 字节对齐、魔数/版本、`4 KiB <= size <= 16 MiB` 及 `base + 64 + size <= buffer.byteLength`，保证命令环严格落在 `[0x10000, buffer.byteLength)`，绝不触碰 `< 0x10000` 核心常量与锁区。
- **Worker 侧访存守卫**：`VulkanSession` 读取或写入任何客体指针（`DATA_POINTER`、SPIR-V 字节码、缓冲上传源地址、回读目标地址、查询输出缓冲）前，统一校验 `minAddr <= ptr && len >= 0 && ptr + len <= mem.byteLength`（AArch64 进程 `minAddr = 0x10000`）。
  - **可恢复的协议/着色器/资源错误**（畸形 SPIR-V、不支持的扩展/能力、超出设备限制的 workgroup、无效的 Vulkan 对象句柄等）：返回明确的 `VkResult`（`VK_ERROR_INVALID_SHADER_NV`、`VK_ERROR_FEATURE_NOT_PRESENT`、`VK_ERROR_OUT_OF_DEVICE_MEMORY`、`VK_ERROR_INITIALIZATION_FAILED`、`VK_ERROR_DEVICE_LOST`），不断环，后续正常提交不受影响。
  - **破坏帧结构的非法环命令**（未知 `op`、字数越界、未对齐的命令流指针、指向非法内存的协议头指针）：抛出 `RingError`，由 `GpuSession.dropRing()` 仅作废该环（`loseRing` 写 `STATE_LOST` 并唤醒全部 futex），绝不崩溃 GPU Worker 或影响其他进程/环。

### 1.3 线程模型、唤醒与同步/异步回包

复用 `src/gpu/ring.ts` 的 64 字节头 + 512 KiB 环形命令缓冲布局（魔数 `H5GR`、版本 1）：
- **每线程一环**：AArch64 线程首次发 Vulkan 命令时 `posix_memalign(64, 64 + 512 KiB)` 并 `ioctl(gpu_fd, GPU_IOC_RING, mem)`；线程退出经 `pthread_key_create` 析构函数发 `h5CloseRing`（op `9`）并释放。
- **跨线程保序**：与 `tools/toolchain/gles/ring.c` 一致，通过 `follow()` 在跨线程切换时把上一线程的 `HEAD` 推到 `ended`、按铃并等其 `TAIL >= ended`，确保线程 A 创建的缓冲/管线对线程 B 严格可见。
- **AArch64 唤醒与睡眠**：`SYS_futex(FUTEX_WAKE_PRIVATE, 1)` 在 `src/runtime/wali/syscalls.ts` 直接调用 `Atomics.notify` 唤醒 GPU Worker 的 `waitAsync(BELL)`；等待应答时先空转 `20000` 次，再每段 10 ms 调用 `SYS_futex(FUTEX_WAIT_PRIVATE)`（可及时响应 `SIGKILL`/信号）。
- **同步 vs 异步应答**：
  - **无等待命令**（如 `VK_OP_CREATE_BUFFER`、`VK_OP_DESTROY_*`、`VK_OP_QUEUE_SUBMIT`）：Worker 同步执行后继续消费下一条命令；`VK_OP_QUEUE_SUBMIT` 将 `device.queue.submit()` 与 `onSubmittedWorkDone()` 挂到对应 Fence 的 Promise 表，不阻塞环。
  - **等待应答命令（含异步 Promise）**（如 `VK_OP_HANDSHAKE`、`VK_OP_ENUMERATE_ADAPTER`、`VK_OP_CREATE_DEVICE`、`VK_OP_CREATE_SHADER_MODULE`、`VK_OP_CREATE_COMPUTE_PIPELINE`、`VK_OP_BUFFER_UPLOAD`、`VK_OP_BUFFER_READBACK`、`VK_OP_WAIT_FENCES`、`VK_OP_QUEUE_WAIT_IDLE`、`VK_OP_DEVICE_WAIT_IDLE`）：
    - `VulkanSession` 将该环标记为 `pendingAsync`（防止恶意客体在应答前重叠写入破坏 `r.tail`），启动异步 Promise 并立刻返回 `serve()`，让出 GPU Worker 事件循环（保持 `TURN_MS` 调度，不阻塞页面/其他环）。
    - Promise 兑现后检查 `!this.closed && activeRings.has(base)`，写入客体输出区（如有），调用 `r.answer([vkResult, ...])` 写 `RESULT[0..7]` 并更新 `REPLY`、唤醒客体 futex，再清除 `pendingAsync` 并通知 `host.resume()` 继续处理后续命令。
    - 若进程被 `SIGKILL` 或正常退出，内核 `Gpu.release(proc)` 置 `STATE_LOST`、发 `close`，Worker 立即 `device.destroy()` 并释放全部 `GPUBuffer` / staging buffer / 映射表，未决 Promise 到来时全部丢弃。

---

## 2. 命令号段与定长线协议（`0x2000..0x20ff`）

所有跨进程字段严格定宽（小端 `uint32_t` / 拆为 `(lo, hi)` 两个 `uint32_t` 的 `uint64_t`），不依赖 32/64 位指针宽度。客体地址作为 `uint32_t`（AArch64 用户地址空间 ≤ 2 GiB，ICD 侧发送前校验 `addr >= 0x10000 && addr < 0x100000000ULL`）。

协议版本：`VULKAN_PROTO_VERSION = 1`。对象句柄全部由 ICD 分配单调递增的 `uint32_t` ID（从 1 起），Worker 按 ID 索引真实 WebGPU 对象。

| Op | 名称 | 参数字（均为 `uint32_t`） | 应答 `RESULT[0..7]` | 说明 |
| --- | --- | --- | --- | --- |
| `0x2000` | `VK_OP_HANDSHAKE` | `[protoVersion]` | `[vkResult, workerVersion, capsMask]` | 初始化会话并异步加载编译 `gpu.naga.wasm` |
| `0x2001` | `VK_OP_ENUMERATE_ADAPTER` | `[outPtr, outCap]` | `[vkResult, hasAdapter, writtenBytes]` | 调 `navigator.gpu.requestAdapter()`，将实测 `AdapterInfo`、特性位图、全部 `GPUSupportedLimits` 写入 `outPtr` 定长结构 |
| `0x2002` | `VK_OP_CREATE_DEVICE` | `[devId, reqFeaturesMask, outPtr, outCap]` | `[vkResult, writtenBytes]` | 调 `adapter.requestDevice()`（按 adapter 上限请求可用 limits 与特性），绑定 `onuncapturederror` 与 `device.lost`，回写实际设备 limits |
| `0x2003` | `VK_OP_DESTROY_DEVICE` | `[devId]` | 无（或配合 waitIdle） | `device.destroy()` 并释放该设备下全部 GPU 资源 |
| `0x2004` | `VK_OP_ALLOC_MEMORY` | `[devId, memId, sizeLo, sizeHi, memTypeIndex]` | `[vkResult]` | 创建 `GPUBuffer`（`STORAGE\|UNIFORM\|COPY_SRC\|COPY_DST\|INDIRECT`，大小 4 字节对齐）；超限返回 `VK_ERROR_OUT_OF_DEVICE_MEMORY` |
| `0x2005` | `VK_OP_FREE_MEMORY` | `[devId, memId]` | 无 | `gpuBuf.destroy()` 并从对象表移除 |
| `0x2006` | `VK_OP_BUFFER_UPLOAD` | `[devId, memId, dstOffLo, dstOffHi, srcPtr, byteLen]` | `[vkResult]` | `queue.writeBuffer` 从客体内存 `srcPtr` 直接上传至 `gpuBuf`（按需 16 MiB 分片，非 4 字节尾字节安全处理）；答复后客体可复用源缓冲 |
| `0x2007` | `VK_OP_BUFFER_READBACK` | `[devId, memId, srcOffLo, srcOffHi, dstPtr, byteLen]` | `[vkResult]` | `copyBufferToBuffer` → 暂存 `MAP_READ` 缓冲（≤ 16 MiB 分片）→ `mapAsync` → 写入客体 `dstPtr` → 销毁暂存缓冲 |
| `0x2008` | `VK_OP_CREATE_SHADER_MODULE` | `[devId, modId, spvPtr, spvBytes]` | `[vkResult]` | 拷贝客体 SPIR-V，调 `gpu.naga.wasm` 的 `spv_validate()` 校验帧结构与能力；非法 SPIR-V 返回 `VK_ERROR_INVALID_SHADER_NV` 且不断环 |
| `0x2009` | `VK_OP_DESTROY_SHADER_MODULE` | `[devId, modId]` | 无 | 释放缓存的 SPIR-V 字节 |
| `0x200a` | `VK_OP_CREATE_COMPUTE_PIPELINE` | `[devId, pipeId, modId, pcGroup, payloadPtr, payloadBytes]` | `[vkResult]` | `payload` 含入口名、`VkSpecializationInfo` 常量表、管线布局绑定定义；调 `naga` 翻译为 WGSL → `createShaderModule` → `createComputePipelineAsync`；校验/编译错误返回 `VK_ERROR_INVALID_SHADER_NV` 或 `VK_ERROR_INITIALIZATION_FAILED` |
| `0x200b` | `VK_OP_DESTROY_PIPELINE` | `[devId, pipeId]` | 无 | 释放 `GPUComputePipeline` 及关联元数据 |
| `0x200c` | `VK_OP_QUEUE_SUBMIT` | `[devId, fenceId, streamPtr, streamBytes]` | `[vkResult]` | 解码整批命令流（`BindPipeline`、`BindDescriptorSet`、`PushConstants`、`Dispatch`、`DispatchIndirect`、`CopyBuffer`、`FillBuffer`、`UpdateBuffer`、`PipelineBarrier`），编码 `GPUCommandEncoder` 并 `queue.submit()`，为 `fenceId` 登记 `onSubmittedWorkDone` Promise（同时登记到队列最新工作 Promise） |
| `0x200d` | `VK_OP_WAIT_FENCES` | `[devId, waitAll, timeoutLo, timeoutHi, count, fenceId0, ...]` | `[vkResult]` | 等待 1..N 个 Fence 的 Promise（支持 `timeout == 0` 立即轮询、有限超时返回 `VK_TIMEOUT`、`UINT64_MAX` 无限等待） |
| `0x200e` | `VK_OP_GET_FENCE_STATUS` | `[devId, fenceId]` | `[vkResult]` | 同步查询 Fence 完成状态：`VK_SUCCESS` 或 `VK_NOT_READY` |
| `0x200f` | `VK_OP_RESET_FENCES` | `[devId, count, fenceId0, ...]` | 无 | 重置指定 Fence 为未触发状态 |
| `0x2010` | `VK_OP_DESTROY_FENCE` | `[devId, fenceId]` | 无 | 释放 Fence 追踪项 |
| `0x2011` | `VK_OP_QUEUE_WAIT_IDLE` | `[devId]` | `[vkResult]` | 等待设备队列最新 `onSubmittedWorkDone()` 完成 |
| `0x2012` | `VK_OP_DEVICE_WAIT_IDLE` | `[devId]` | `[vkResult]` | 同单队列等待设备空闲 |

> 注：`VkBuffer`、`VkDescriptorSetLayout`、`VkPipelineLayout`、`VkDescriptorPool`、`VkDescriptorSet`、`VkCommandPool`、`VkCommandBuffer`、`VkSemaphore`（单进程内二进制与时间线信号量）、`VkEvent` 等纯元数据/录制态对象全部留在 ICD 进程内存中，仅在 `vkCreateComputePipelines` 与 `vkQueueSubmit` 时以紧凑定长字节流一次发给 Worker，最大限度减少跨线程往返次数。

### 2.1 大缓冲分片与零拷贝策略

- **上传（`VK_OP_BUFFER_UPLOAD`）**：Worker 直接通过 `WasmMemory.bytes(srcPtr, chunkLen)` 取客体共享线性内存视图，直接传给 `device.queue.writeBuffer(gpuBuf, dstOffset, view)`——JS 堆 **0 中转拷贝**（已在 `docs/llama.md` 实测吞吐 ~1.0 GiB/s）。单次上传超过 `16 MiB` 时按 `16 MiB` 分片提交；若总长度非 4 字节倍数，末尾 1–3 字节通过读改写或 4 字节对齐填充处理（`VkDeviceMemory` 实际 WebGPU 分配向上对齐到 4 字节）。
- **回读（`VK_OP_BUFFER_READBACK`）**：按 `min(byteLen, 16 MiB)` 分片：`copyBufferToBuffer` → `MAP_READ | COPY_DST` 暂存缓冲 → `mapAsync(READ)` → `dstView.set(mapped)` → `staging.destroy()`，避免大回读时双倍占用浏览器内存。

---

## 3. `VkDeviceMemory` 映射模型

不伪造不存在的零拷贝（ReBAR / UMA 共享内存）：WebGPU 进程无法将浏览器 GPU 显存直接映射进 Wasm 线性内存。ICD 诚实暴露 **2 种内存类型** 和 **2 个内存堆**：

| 类型索引 | `propertyFlags` | 堆索引 | 堆属性与容量 | 实现方式 |
| --- | --- | --- | --- | --- |
| **0** | `VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT` | 0 | `DEVICE_LOCAL`，堆容量 = `max(1 GiB, adapter.limits.maxBufferSize)`（同时 `VkPhysicalDeviceMaintenance3Properties.maxMemoryAllocationSize` 严格如实报 `adapter.limits.maxBufferSize`） | **纯 GPU 侧 `GPUBuffer`**，不占用客体 2 GiB 地址空间；`vkMapMemory` 返回 `VK_ERROR_MEMORY_MAP_FAILED` |
| **1** | `VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT \| VK_MEMORY_PROPERTY_HOST_COHERENT_BIT` | 1 | `0`（宿主可见堆），容量 = `min(512 MiB, adapter.limits.maxBufferSize)` | 客体 `mmap`/`calloc` 影子缓冲 + GPU 侧 `GPUBuffer`；按需同步上传与回读 |

### 3.1 子分配与 WebGPU 别名约束

- 每个 `VkDeviceMemory` 对应一个 `GPUBuffer`（usage 含 `STORAGE | UNIFORM | COPY_SRC | COPY_DST | INDIRECT`）。
- `vkBindBufferMemory(dev, buf, mem, offset)` 仅记录 `(mem, offset)`，同一 `VkDeviceMemory` 子分配的多块 `VkBuffer` 天然共享同一 `GPUBuffer` 的不同偏移。
- `vkGetBufferMemoryRequirements` 返回 `alignment = max(minStorageBufferOffsetAlignment, minUniformBufferOffsetAlignment)`（WebGPU 下 256 字节），`size` 向上对齐到 4 字节，`memoryTypeBits = 0b11`。
- **实测关键发现（WebGPU 同步作用域与同区写入别名规则）**：在真实 Chromium 159 WebGPU 上存在两条硬约束：
  1. 同一 `dispatchWorkgroups` 内，若两个绑定引用同一 `GPUBuffer` 且一个为 `read-only-storage`（或 `uniform` / `indirect`）、另一个为 `storage`（`read_write`），WebGPU 校验拒绝；
  2. 同一 `dispatchWorkgroups` 内，若两个 `storage`（`read_write`）绑定指向同一 `GPUBuffer` 的重叠字节区间（如 `llama.cpp` 的原地 `add`/`mul`/`rope` 算子，输入与输出共用同一张量偏移），WebGPU 同样报 `Writable storage buffer binding aliasing` 拒绝；且 WGSL 规范下 `var<storage, read_write>` 读取被静态判为非一致（non-uniform），导致 `flash_attn` 等含屏障着色器通不过 Tint 一致性校验。
  - **解法**：
    1. `naga` 改写阶段通过全函数写分析（扫描所有 `Store`/`Atomic`/指针 `Call`），将所有**实际未写入**的 Storage Buffer 保留为 `var<storage, read>`（元数据 `kind = "read-only-storage"`），仅被写入的绑定用 `var<storage, read_write>`（`kind = "storage"`）；
    2. `VulkanSession.executeSubmit()` 在每次 dispatch 前检查：凡本次 dispatch 的 `read-only-storage`、`uniform` 或 `DispatchIndirect` 缓冲落在同次 dispatch 某个可写 `storage` 绑定的同一 `GPUBuffer` 上，Worker 自动结束当前 pass 并将该精确切片拷贝到按 `(kind, memId, offset, size)` 去重的临时暂存缓冲后再绑定。权重与 KV cache 位于独立 `GPUBuffer`，0 拷贝；原地算子的只读输入切片安全快照，同时彻底满足 WebGPU 无别名约束与 WGSL 一致性规则。

### 3.2 上传/回读时机与脏区间跟踪

为严格满足 `HOST_COHERENT` 语义（允许程序持久映射且不调 `vkFlushMappedMemoryRanges`/`vkInvalidateMappedMemoryRanges`），同时避免每次提交整块重传 32 MiB 暂存池：

1. **宿主 → GPU 上传**：
   - `vkFlushMappedMemoryRanges`：立即上传所指定区间 `[offset, offset+size)`，并将该区间从 `host_dirty` 清除。
   - `vkUnmapMemory`：若映射区尚未显式 flush 且无未回读的 GPU 写脏区，上传映射区。
   - `vkQueueSubmit`（核心）：扫描待提交命令缓冲实际读取的 `HOST_VISIBLE | HOST_COHERENT` 区间——`vkCmdCopyBuffer` 仅取 `src` 的 `[srcOffset, srcOffset+size)`，`vkCmdDispatch` 取已绑定缓冲区的精确 `[offset, offset+range)`，`vkCmdDispatchIndirect` 取 12 字节——仅当该内存处于已映射状态且该区间未被未等待的 GPU 写入覆盖时，经 `VK_OP_BUFFER_UPLOAD` 上传。
2. **GPU → 宿主回读（脏区间跟踪）**：
   - `vkQueueSubmit` 同时记录本次提交可能写入的 `HOST_VISIBLE` 区间：`vkCmdCopyBuffer` 的 `dst` 精确区间、`vkCmdFillBuffer` / `vkCmdUpdateBuffer` 的精确区间、以及 compute dispatch 中可写 `STORAGE_BUFFER` 绑定区间，挂到该提交关联的 Fence/提交序号上，并并入 `mem->gpu_dirty_ranges`。
   - `vkWaitForFences`（含 `vkGetFenceStatus == VK_SUCCESS`）、`vkQueueWaitIdle`、`vkDeviceWaitIdle`、`vkWaitSemaphores`：等待 GPU 完成后，对当前仍处于 `mapped` 状态且关联到已完成提交的 `HOST_COHERENT` 内存，**仅回读其 `gpu_dirty_ranges` 并集区间**至客体影子内存，再清空对应脏区间后返回 `VK_SUCCESS`。
   - `vkInvalidateMappedMemoryRanges` / `vkMapMemory`：若目标区间与 `gpu_dirty_ranges` 相交，先回读该区间再返回。

> 典型 `llama.cpp` 路径开销：权重上传（staging `src` → `DEVICE_LOCAL` `dst`）只上传精确拷贝切片，0 回读；logits 回传（`DEVICE_LOCAL` `src` → staging `dst`）0 冗余上传，仅在 fence 就绪时回读精确 logits 切片。

---

## 4. `naga`（SPIR-V → WGSL）WebGPU 必需改写清单

翻译器封装为 `tools/toolchain/vulkan/naga-wasm/`（上游 `naga` 31.0.1，`MIT OR Apache-2.0`，仅开 `spv-in` + `wgsl-out`），由 `tools/toolchain/vulkan/build-naga.mjs` 编为 `src/gpu/naga.wasm` 并随构建复制到 `dist/gpu.naga.wasm`。

翻译流程（按序执行，全部在 `gpu.naga.wasm` 内完成）：

1. **SPIR-V 二进制预处理、特化求值与指令降级（`spv_prep.rs`）**：
   - 完整校验 SPIR-V 魔数、头部、指令长度边界（防畸形字节码越界/panic）。
   - 依据 `vkCreateComputePipelines` 传入的 `VkSpecializationInfo`，将 `OpSpecConstant` / `OpSpecConstantTrue` / `OpSpecConstantFalse` 替换为具体 `OpConstant*`，求值 `OpSpecConstantOp`（整数/位/逻辑/比较/转换/Select/CompositeExtract），将 `OpSpecConstantComposite` 转为 `OpConstantComposite`。`spv_validate`（`vkCreateShaderModule` 阶段、尚未传入特化表）中对默认值临时求得 `0` 的 `OpTypeArray` 长度安全钳位为 `1`（避免如 `flash_attn` 默认 `HSV=32` 误拒），`spv_to_wgsl` 阶段严格按真实特化值求值。
   - 解析 `BuiltIn WorkgroupSize` 与 `LocalSizeId` 为确定常数，更新 `OpExecutionMode LocalSize x y z`，彻底解决 WGSL 禁止用 `override` 做函数内局部数组维度（如 `ggml-vulkan` 的 `float temp[NUM_COLS][NUM_ROWS]`）与多维 `workgroup` 内层维度的限制。
   - 能力准入审查：显式拒绝 WebGPU 不支持的硬能力（`Float64`、`CooperativeMatrixKHR/NV`、`PhysicalStorageBufferAddresses`、`RayTracingKHR`、`Int64Atomics` 等），以及在无 `subgroups` 宿主上拒绝 `GroupNonUniform*`，返回可读诊断信息并映射为 `VK_ERROR_INVALID_SHADER_NV`。
   - SPIR-V 指令补齐降级（满足真实 `ggml-vulkan` 着色器集）：
     - `OpUMulExtended` → 纯 32 位 16-bit 拆分无溢出乘（`lo`/`hi` 结构体）；
     - `OpCopyLogical` → 递归多层 `OpCompositeExtract` + `OpCompositeConstruct`；
     - `OpGroupNonUniformElect` → `SubgroupLocalInvocationId == OpGroupNonUniformBroadcastFirst(scope, SubgroupLocalInvocationId)`（缺内置变量时自动补全声明）；
     - 非 `Block` 接口结构体中的 8-bit 整数标量常量类型宽化为 32-bit，`OpBitcast` 到 `v4int8` 降级为 4× `OpBitField{S,U}Extract` + `OpCompositeConstruct`。
2. **Naga 解析（`naga::front::spv::parse_u8_slice`）**：`adjust_coordinate_space: false, strict_capabilities: false`，仅保留目标入口点。
3. **Push Constants 降级为动态偏移 Uniform Buffer（`ir_lower.rs`）**：
   - 将 `AddressSpace::Immediate` 全局变量改写为 `@group(pcGroup) @binding(0) var<uniform> _vk_pc: _VkPcBuf;`（`struct _VkPcBuf { data: array<vec4<u32>, ceil(size/16)> }`），始终满足 WebGPU 16 字节 uniform 对齐规则，无需依赖 `uniform_buffer_standard_layout`。
   - 所有对 push constant 成员的读取按原 SPIR-V `MemberOffset`/`ArrayStride` 降级为 `_vk_pc.data[word >> 2u][word & 3u]` 字节提取。
   - Worker 侧在每次 `vkQueueSubmit` 为本批次所有 `vkCmdPushConstants` 分配 256 字节对齐的动态偏移槽位（单次 `writeBuffer` + 每次 dispatch `setBindGroup(pcGroup, pcBg, [slotOffset])`），保证同一命令缓冲内连续多次修改 push constants 的 dispatch 互不覆盖。
4. **Binding / Set 映射、别名绑定合一与读写区分**：
   - `set >= maxBindGroups`（4）显式拒收。
   - 按实际写分析区分 `read-only-storage`（`var<storage, read>`）与 `storage`（`var<storage, read_write>`），详见 §3.1。
   - 检测共享同一 `(group, binding)` 的多个全局变量（如 `ggml-vulkan` 的 `data_a` 与 `data_a_packed16` 同占 `(0, 0)`、`data_b` 与 `data_b_v4` 同占 `(0, 1)`），将其合一为单个字节寻址 `_VkRawBuf`（`array<u32>`）。
5. **16-bit / 8-bit 整数、半精度浮点、非对齐存储与 WGSL 常量合法化**：
   - 凡含 `u8`/`i8`/`u16`/`i16`、无 `shader-f16` 时的 `f16`、非 4 字节对齐结构体/数组步长或别名绑定的 Storage Buffer，一律降级为 `array<u32>`（存在子 32 位写入时降级为 `array<atomic<u32>>`，用 `atomicCompareExchangeWeak` CAS 循环实现线程安全写）。
   - 标量/向量读取降级：`u8`/`i8`/`u16`/`i16` 用移位/掩码/`extractBits`，`f16`/`f16vec2` 用 WGSL 1.0 内置 `unpack2x16float`（写入用 `pack2x16float` + CAS）。
   - 局部变量/私域/工作组共享内存中的 `u8`/`i8`/`u16`/`i16` 提升为 `u32`/`i32`；宿主无 `shader-f16` 时 `f16` 提升为 `f32`；实际使用 `Int64` 运算时显式拒收。
   - 非有限浮点常量（`±inf`/`NaN`）与接近 `±f32::MAX`（Naga 十进制输出超 Tint 解析范围）的常量通过函数序言 `var _vk_nf_XXXXXXXX: u32` + `bitcast<f32>` 按精确 IEEE-754 位模式加载；特化死分支中静态为 `0` 的整数除数保护性替换为 `1` 避免 WGSL `DivideByZero` 静态校验失败。
6. **`workgroup`、`subgroup` 与 WGSL 一致性合法化（`wg_fold.rs`）**：
   - **Subgroups**：严格按宿主 `adapter.features.has('subgroups')` 与 `adapter.info.subgroupMinSize/MaxSize` 在 `VkPhysicalDeviceSubgroupProperties` / `VkPhysicalDeviceVulkan11Properties` 如实上报；若着色器使用 subgroup 操作/内置变量，输出 WGSL 顶部自动补齐 `enable subgroups;`。
   - **一致性内置变量提升（`promote_uniform_builtin_privates`）**：将 `naga::front::spv` 复制到 `var<private>` 的只读一致内置变量（`@builtin(workgroup_id)`、`@builtin(num_workgroups)`）提升为函数参数，避免 Tint 把 `var<private>` 读判为非一致。
   - **Workgroup 尺寸折叠（`fold_barrier_free` + `fold_barrier_wg`）**：`VkPhysicalDeviceLimits.maxComputeWorkGroupSize/Invocations` 严格按宿主 `adapter.limits` 上报（SwiftShader 为 `[256, 256, 64]` / `256`）。若某单轴着色器尺寸超限（如 `llama.cpp` 的 `[512, 1, 1]` 或 `[1, 512, 1]`）且不含 subgroup 且倍率 `orig / phys <= 8`：
     - 无屏障/共享内存着色器：入口点循环执行 `orig / phys` 次虚拟调用；
     - 含屏障与 `var<workgroup>` 的着色器（如 `rms_norm_mul_f32_512`）：按屏障切分微区进行锁步粗化（`var<workgroup>` 保持全局共享，`var<function>` 与每道 `var<private>`、跨微区 SSA 溢出均扩展为 `array<T, K>`，结构化屏障控制流留在虚拟道循环外）；
     - 超出上述范围（如含 subgroup 超限、多轴同时超限、倍率 > 8）**显式拒绝**并返回 `VK_ERROR_INVALID_SHADER_NV`。
   - **屏障条件一致性桥接（`uniformize_barrier_conditions`）**：对于 Vulkan 允许的动态一致但 WGSL 静态无法证明的屏障控制分支（如 `flash_attn.comp` 基于 `shared float tmpsh[]` 规约结果 `continue`），由 0 号线程写入 4 字节 `var<workgroup> _vk_ucond: u32` 再经 `workgroupUniformLoad(&_vk_ucond)` 广播，在不引入数据竞争的前提下满足 Tint 静态一致性校验。
7. **Naga 校验、WGSL 生成与反射元数据输出**：
   - 使用与宿主设备匹配的 `naga::valid::Capabilities` 跑 `Validator::validate()`，经 `naga::back::wgsl::write_string()` 输出 WGSL，同时返回紧凑 JSON 元数据（绑定表含 `storage`/`read-only-storage`/`uniform`、push constant 组与大小、物理/虚拟 workgroup 大小、特性标记）供 `src/gpu/vulkan.ts` 构建精确的 `GPUBindGroupLayout` 与 `GPUPipelineLayout`。

---

## 5. 体积核实（一期最终实测）

- 基线构建（改造前 `origin/main`）：`h5box-dist-0.9.0.tar.gz` = `2,266,085 B`（`2.161 MiB`），距 `pack-dist.test.ts` 的 `2.5 MiB`（`2,621,440 B`）上限余量 `355,355 B`（`347.0 KiB`）。
- 正式 `src/gpu/naga.wasm`（`naga` 31.0.1，`features = ["spv-in", "wgsl-out"]`, `opt-level = "z"`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true` + `wasm-opt -Oz`）：
  - 空壳探针：原始 `596,177 B`（`582.2 KiB`），`gzip -9` **`187,242 B`（`182.8 KiB`）**；
  - 含完整第 4 节全部改写（含屏障粗化与一致性桥接）的最终 `src/gpu/naga.wasm`：原始 **`808,101 B`（`789.2 KiB`）**，`gzip -9` **`254,724 B`（`248.8 KiB`）**——约为 1.5 MiB 闸门的 16.2%；
  - `dist/gpu.vulkan.js`：原始 **`30,345 B`（`29.6 KiB`）**，`gzip -9` **`9,158 B`（`8.9 KiB`）**——约为 80 KiB 闸门的 11.2%；
  - `release/h5box-dist-0.9.0.tar.gz`：**`2,546,104 B`（`2.428 MiB`）**，距 `2.5 MiB` 上限仍有 `75,336 B`（`73.6 KiB`）余量，通过 `tests/integration/pack-dist.test.ts`。

---

## 6. 二期预留（本期不做）

二期（Graphics + Wayland WSI）复用同一套命令环、`GPU_API_WEBGPU` 会话与 `gpu.vulkan.js` / `gpu.naga.wasm`：
- 保留 `0x2080..0x20ff` op 号段给 Surface / Swapchain / RenderPass / Framebuffer / GraphicsPipeline / Image / Sampler / ImageView。
- Wayland WSI 直接复用现有 `h5box_gpu_v1` 协议与 `SURFACE_KEY`（与 `libwebgpu` 相同：离屏双缓冲纹理轮换、`present` 拷入 `OffscreenCanvas`、`box.display.screenshot()` 读回 `presented` 纹理）。
