# llama.cpp（CPU + WebGPU）盒内摸底

> 状态：2026-12-07。已完成 `ggml-org/llama.cpp`（MIT，标签 `b13034`，提交 `04a0341f21138bd25e19bc04ecfd4df38dd0866f`）WALI 构建（CPU `wasm-simd128` 多线程 + `ggml-webgpu` 链盒内 `libwebgpu`）、四合一单程序打包、`libwebgpu` / GPU Worker 缺口实测与修复（已合入主干 `34ebdf4`）、逐 token ID 与 WikiText-2 KLD 冒烟级对照、Chromium/Firefox 统一 `-r 5` 基准（8 线程 `tg128` 达原生 **63%–85%**，其中 0.6B 为 **63%–73%**）、内存与存储上限测量、`llama-cli -hf` 与 `curl` 盒内直下模型、`llama-server` 聊天网页与 OpenAI 兼容接口端到端验证，备好不改动 `demo/apps` 的真显卡测量指南，并在真显卡（Windows 上的 Chrome、NVIDIA Blackwell 显卡）上实测 WebGPU：0.6B `pp512` 为同页 8 线程 CPU 的 **12.9 倍**、`tg128` **1.33 倍**，对同页 CPU 的 `Mean KLD` **0.0078**（低于 CPU 各实现之间的本底）。
> WebGPU 通路与量法见 [webgpu.md](webgpu.md)，多命令合一做法见 [craft-onebin.md](craft-onebin.md)，原型配方、补丁与验证脚本在 [`prototypes/llama/`](../prototypes/llama/README.md)。全文容量与吞吐统一采用二进制单位（`KiB` / `MiB` / `GiB`、`MiB/s`）；`llama-bench` 吞吐不含模型加载耗时，§5.2 加载耗时取 `llama-bench -v` 输出的 `load time`（不含进程启动）。

## 结论

1. **能编、能跑、0 `fork`**：照上游 `wasi:webgpu` 通路，用 `google/dawn` 发布的 `dawn-headers`（`v20260908.214631`）里的 `webgpu_cpp.h` 链盒内 `libwebgpu.a`（`h5box-toolchain:sc3`，LLVM 23.1.4），补 9 个文件 +36/-18 行最小补丁即编出 `llama-cli`、`llama-server`、`llama-bench`、`llama-perplexity` 四个程序并合为单个 `llama.wasm`。全量含 OpenSSL 3.5.9 与 295 项内置聊天网页资源，预处理后 **24.88 MiB**，`gzip -9` **7.40 MiB**（比 4 个独立产物省 **64.3%** 压缩体积），`wali.SYS_fork` / `setjmp` 导入 **0 个**（不经 Asyncify）。
2. **`libwebgpu` 缺口已补齐并实测**：经 `wali-c++ -std=c++20 -H` 核实，`dawn-headers` 的 `webgpu_cpp.h` 直接包含 sysroot `webgpu.h`（`webgpu-headers` 提交 `a1dc7740`），411 项枚举全部符号引用 C 常量并通过内置 694 条布局 `static_assert`；原 `libwebgpu` / GPU Worker 缺 `wgslLanguageFeatures` 回传（`packed_4x8_integer_dot_product` 不可用）、非 4 字节对齐 `writeBuffer` 指针放行（超 32 KiB 报 `RingError` 断环）及 0 字节 `mapAsync` 空指针防护。最小修复已合入主干（`34ebdf4`），并在 Chromium 153 用 `wgpu-probe` 复验通过：13 项 WGSL 语言特性回传正确、0 字节 `mapAsync` 返回非空指针（`ok=1 ptr_non_null=1`）、DP4A + subgroups 计算着色器输出准确（`80 == 80`）、64 MiB 对齐写入 **1,016.4 MiB/s** / 读回 **857.4 MiB/s**、16 MiB 非对齐写入 **1,147.8 MiB/s** 零错误。
3. **WebGPU 推理要 `shader-f16`：软件显卡退回 CPU，真显卡上算得对、预填充快约 13 倍**：工作站无头浏览器为 SwiftShader，虽给出 adapter、`subgroups`（`[4,4]`）、`packed_4x8_integer_dot_product` 与 1 GiB 缓冲上限，但**不提供 `shader-f16`**；上游 `ggml-webgpu` 有 29/62 个着色器使用 `enable f16;`，因此自动干净退回 CPU 并给出明确告警。真显卡按第 8 节实测（Windows 上的 Chrome、NVIDIA Blackwell 显卡，Qwen3-0.6B Q4_K_M，`-r 3`）：`-ngl 99` 的 `pp512` **1,899.6 ± 8.8 t/s**、`tg128` **73.1 ± 0.5 t/s**，同页 8 线程 CPU 为 `147.4 ± 2.4` / `55.1 ± 4.2` t/s；以同页 CPU 为基线的 WikiText-2 前 4 chunk `Mean KLD` **0.00776**、`Same top p` **96.18%**，比盒内 CPU 对原生的本底（`0.0101`、`94.4%`）还小。解码只快 1.33 倍，每 token 约 13.7 ms，瓶颈未查（疑为每 token 的提交与回读往返）。
4. **盒内 CPU 速度已可用，8 线程解码达原生 63%–85%（0.6B 为 63%–73%）**：统一 `-r 5` 两遍交换次序（每格 `n=10`）在 Chromium 153 / Firefox 155 实测 8 线程 `tg128`（受内存带宽约束）：Qwen3-0.6B **64.8 ± 1.7 / 56.5 ± 1.0 t/s**（原生 `89.3 ± 1.2`，**72.5% / 63.3%**）、Llama-3.2-1B **41.1 ± 0.3 / 34.9 ± 0.3 t/s**（原生 `48.6 ± 0.4`，**84.6% / 71.8%**）、Qwen3-1.7B **28.9 ± 0.3 / 24.3 ± 0.3 t/s**（原生 `34.9 ± 0.2`，**82.7% / 69.6%**）；受算力约束的 8 线程 `pp512` 约为原生 AVX-512 + VNNI + BF16 + LLAMAFILE 的 **8.9%–13.8%**（0.6B `141.9 ± 1.7` / `106.7 ± 1.1` vs 原生 `1,025.7 ± 26.2 t/s`），正是真显卡 WebGPU 收益最大的环节。
5. **模型规模上限当前为 ~1.7B–2B 单文件**：0.6B / 1B / 1.7B 从 OPFS `-lm mmap` 的纯模型加载耗时仅 **434 ms / 595 ms / 906 ms**，基准运行峰值线性内存 **834.9 / 1,139.1 / 1,522.7 MiB**。浏览器自身裸 `WebAssembly.Memory({ shared: true, maximum: 65536 })` 在 Chromium 153 与 Firefox 155 均可实增至 **3,968 MiB**（3.875 GiB），但 **2.33 GiB**（2,381.6 MiB）的 Qwen3-4B 单文件在当前盒子下加载报 `ENOMEM`，根因已定位在两处：`-lm mmap` 触发 `src/kernel/mm.ts:46` 的 `pageUp` JS 按位与有符号 32 位溢出（`>= 2 GiB` 变负数）；`-lm none` 触发 32 位 wali-musl `mallocng` 的 `PTRDIFF_MAX`（2 GiB - 1）单次分配上限。
6. **用起来全通（含盒内直下 Hugging Face）**：盒内 `llama-server` 已在 Chromium 桌面内运行，自带聊天网页经 Portal 在盒内浏览器打开并完成对话；盒内 `curl` 与 `python3` 调 `http://127.0.0.1:8080/v1/models`、`/v1/chat/completions` 正常返回。因 Hugging Face 与其 CDN 均允许跨域，盒内经浏览器 `fetch` 网络（免 Wisp 网关、免跨域代理）运行 `llama-cli -hf unsloth/Qwen3-0.6B-GGUF:Q4_K_M` 可直接下载 378.3 MiB 模型到 OPFS 并完成推理（总计 31.5 s，含下载、加载与生成）；`curl -fSL` 直下速度 **15.10 MiB/s**（25.0 s，SHA-256 一致）。

---

## 1. 上游版本、依赖与模型清单

### 1.1 源码与工具链

| 组件 | 版本 / 提交 | 来源与许可 | 校验（SHA-256） |
| --- | --- | --- | --- |
| `llama.cpp` | 标签 `b13034`，提交 `04a0341f21138bd25e19bc04ecfd4df38dd0866f`（注 1） | `https://github.com/ggml-org/llama.cpp`（MIT） | — |
| `dawn-headers` | 标签 `v20260908.214631`，提交 `94c3c9cc0d5fb2e85aebb370fa8d37b71aa34655`（上游 `.github/workflows/build-wasi.yml` 指定版） | `https://github.com/google/dawn/releases/download/v20260908.214631/dawn-headers-94c3c9cc0d5fb2e85aebb370fa8d37b71aa34655.tar.gz`（BSD-3-Clause） | `b8fad919ef0fe396aff97d0910844884d73f4dc8ab139da59623a7fadefa9b76`（tarball） |
| `OpenSSL` | `3.5.9`（同 `tools/toolchain/build-python.sh`） | `https://github.com/openssl/openssl/releases/download/openssl-3.5.9/openssl-3.5.9.tar.gz`（Apache-2.0） | `603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a` |
| 工具链镜像 | `h5box-toolchain:sc3`（镜像 id `81c2b765023d`，LLVM 23.1.4，sysroot `webgpu.h` 取自 `webgpu-headers` 提交 `a1dc77409bb2b8bd80540cbf4b8db219e123e909`） | 盒内构建镜像 | `0314dc40d4641dfe9638ae82071926c0a4136a4bf525c54098b58be345e9b4ed`（`webgpu.h`） |
| 浏览器镜像 | `h5box-playwright:1.63-all`（Chromium 153、Firefox 155） | 盒内测试镜像 | — |

> 注 1（`b13034` 版本核对）：开工时刻为 2026-12-06T21:15Z（UTC+8 12-07 05:15），`b13034`（2026-12-06T19:13:04Z 发布）为当时最新的**已发布** GitHub Release（`b13035` 于 22:16:10Z 发布）；其后在 17:30Z–20:56Z 合并入主干但发布流水线尚未完成的 6 个提交（`b13035`–`b13040`）仅涉及 HIP、CUDA、SYCL 与 server 工具调用支持，均不触及 `ggml-webgpu` 或 Wasm CPU 后端。

### 1.2 实测模型与评测语料（仅作只读数据，不入库）

| 文件名 | 大小 | 来源地址 | 许可 | SHA-256 |
| --- | ---: | --- | --- | --- |
| `Qwen3-0.6B-Q4_K_M.gguf` | 396,705,472 B（378.3 MiB） | `https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf` | Apache-2.0 | `ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a` |
| `Llama-3.2-1B-Instruct-Q4_K_M.gguf` | 807,694,464 B（770.3 MiB） | `https://huggingface.co/bartowski/Llama-3.2-1B-Instruct-GGUF/resolve/main/Llama-3.2-1B-Instruct-Q4_K_M.gguf` | Llama 3.2 Community License | `6f85a640a97cf2bf5b8e764087b1e83da0fdb51d7c9fab7d0fece9385611df83` |
| `Qwen3-1.7B-Q4_K_M.gguf` | 1,107,409,472 B（1,056.1 MiB / 1.03 GiB） | `https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf` | Apache-2.0 | `b139949c5bd74937ad8ed8c8cf3d9ffb1e99c866c823204dc42c0d91fa181897` |
| `Qwen3-4B-Q4_K_M.gguf` | 2,497,280,256 B（2,381.6 MiB / **2.33 GiB**） | `https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf` | Apache-2.0 | `7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5` |
| `wikitext-2-test.raw`（`wikitext-2-raw/wiki.test.raw`） | 1,290,590 B（1.23 MiB） | `https://huggingface.co/datasets/ggml-org/ci/resolve/main/wikitext-2-raw-v1.zip`（不入库，测试时按需下载解压） | CC-BY-SA 3.0 | `173c87a53759e0201f33e0ccf978e510c2042d7f2cb78229d9a50d79b9e7dd08` |

---

## 2. 编译通路、补丁与四合一单程序体积

### 2.1 编译与补丁要点

参照上游 `docs/build.md` 的 `wasi:webgpu` 路线，将 Dawn 替换为盒内 `libwebgpu.a`（`tools/toolchain/webgpu/wgpu.c` + `gles/ring.c` 编成的仅计算静态库，106.1 KiB）并配一份 `DawnConfig.cmake` 指向 `dawn-headers/include/webgpu_upstream`（其 `webgpu_cpp.h` 面向标准上游 `webgpu.h`）。编译选项：`-O3 -msimd128 -fwasm-exceptions -Wl,--fatal-warnings -Wl,--max-memory=4294967296 -Wl,-z,stack-size=8388608`，`-DGGML_WEBGPU=ON -DGGML_OPENMP=OFF -DGGML_LLAMAFILE=OFF -DLLAMA_SUBPROCESS=OFF`。

对上游 `llama.cpp` 的补丁 [`prototypes/llama/patches/llama-wali.patch`](../prototypes/llama/patches/llama-wali.patch) 共改 9 个文件（+36/-18 行）：

1. **`ggml/src/ggml-webgpu/ggml-webgpu.cpp`**：
   - 在 **7 处** Dawn 专有守卫（`!defined(__EMSCRIPTEN__) && !defined(__wasi__)`）补 `&& !defined(__wali__)`，跳过 Dawn toggles、`ChromiumExperimentalSubgroupMatrix` 与 `ImplicitDeviceSynchronization`。
   - **修复 wasm32 4 GiB+ 显存上限截断**：上游仅在 `device_get_memory()` 将 `maxBufferSize` 钳制到 `UINTPTR_MAX`，但 `buffer_type_get_max_size()`、`buffer_memset()`、`set_tensor_n()` 直接把 `uint64_t` 强转为 32 位 `size_t`；若真显卡回报 `maxBufferSize = 4 GiB`（`0x100000000`），wasm32 会截断为 `0` 导致分块失败或死循环。补丁统一钳制到 `SIZE_MAX & ~size_t(255)`。
   - adapter 存在但缺少 `shader-f16` 时打印明确告警 `ggml_webgpu: adapter lacks required 'shader-f16' feature; falling back to CPU`。
2. **`ggml/src/ggml.c`**：`ggml_print_backtrace()` 的 `fork()` 路径加 `!defined(__wali__)`，保持 **0 个 `wali.SYS_fork` 导入**（无需 Asyncify）。
3. **`common/http.h`**：`common_http_client()` 调用 `signal(SIGPIPE, SIG_IGN)`，避免 `llama-cli -hf` 经盒内 `fetch` 网络下载时被 `SIGPIPE` 杀死。经原生对照核实（用 `b13034` 同一份 `vendor/cpp-httplib/httplib.cpp` + OpenSSL 在原生 Linux 保持默认 `SIGPIPE` 处理直连 `huggingface.co` 3 次及 302 重定向 Range 请求，全部退出码 0）：上游 `httplib::Server`（`httplib.cpp:9416`）与 `llama-server`（`server.cpp:917`）都忽略了 `SIGPIPE`，而 `httplib::Client` / `llama-cli` 没有；`tlsproxy` 在上游答完后关闭连接，和真服务器对 `Connection: close` 的做法一样，不算提前。偏差在内核：主干 `32480ac` 之前，外连 TCP 把对端有序关闭当成连接已断，`sendOutside()` 首次写入就给 `EPIPE` 和 `SIGPIPE`；`32480ac` 起首次写入成功（同 Linux 的 `CLOSE_WAIT`，见 [architecture.md](architecture.md)「套接字语义」）。补丁里忽略 `SIGPIPE` 的那行因此可删，但没在 `32480ac` 上重测过。
4. **`vendor/hash/xxhash/xxhash.h`**：wasm-simd128 下 `<arm_neon.h>`（Emscripten SIMDe 路径）加 `&& defined(__EMSCRIPTEN__)`，避免误用 clang 自带的 ARM 头文件。
5. **`src/models/deepseek41.cpp`**：`std::max<int64_t>` 显式指定类型（WALI `int64_t` 为 64 位 `long`，musl `INT64_C(1)` 为 `long long`）。
6. **4 处（4 个文件）`float` 实参的 `std::lround` → `std::llround`**：这是工具链的已知缺口（详见 [toolchain.md](toolchain.md)「坑」中 `lrint()`、`lround()` 一条）——`double` 实参会选 musl 非模板 `::lround(double)`、不出桩（`tools/mtmd/{mtmd-image,mtmd-subcontext,mtmd}.cpp` 共 5 处 `double` 调用均保持原样，已通过 `-Wl,--fatal-warnings` 验证）；`float`/`long double`/整型实参会命中 sysroot libc++ `<__math/rounding_functions.h>` 直接写死的 `__builtin_lround*`，绕过 `wali-cc` 的 `-fno-builtin-lround*` 并按 32 位 `long` 签出陷入桩。摸底不改工具链，仅将这 4 处 `float` 调用临时改为 `std::llround` 并通过 `-Wl,--fatal-warnings`。

**自带聊天网页与 Portal 兼容性（`-DLLAMA_UI_GZIP=OFF`）**：`llama-server` 默认以 `-DLLAMA_UI_GZIP=ON` 将 295 个网页静态文件预压成 `.gz`，并在收到不含 `Accept-Encoding: gzip` 的请求时回 **`415 Unsupported Media Type`**。h5box 的 Portal Service Worker（`src/portal/sw.ts`）受 Fetch 规范限制无法读取浏览器的禁止头 `Accept-Encoding`，且未对 `Content-Encoding: gzip` 用 `DecompressionStream` 透明解压。改用上游已有的 `-DLLAMA_UI_GZIP=OFF` 后，不仅盒内浏览器打开聊天网页零报错，而且免除了双重 gzip，最终 `llama.wasm` 的 `gzip -9` 体积反而**减少 46.1 KiB**（`.h5img` 减少 21 KiB）。

### 2.2 四合一前后体积对照

多入口壳 [`prototypes/llama/llama-onebin.cpp`](../prototypes/llama/llama-onebin.cpp) 照 [craft-onebin.md](craft-onebin.md) 按 `argv[0]` 基名（`llama-cli`/`llama-server`/`llama-bench`/`llama-perplexity`）或子命令（`llama cli|server|bench|perplexity`）分发，4 个工具共用 `libllama`、`libggml`、`libggml-webgpu`、`libllama-ui` 与 OpenSSL。全部产物仅经 `prepare-wasm.mjs` 插信号轮询（不加 `-O`，无 Asyncify），**`wali.SYS_fork` 与 `setjmp` 导入均为 0**（仅导 `h5box` 与 `wali` 两个模块）。

| 变体与程序 | 链接后（raw） | 预处理后（prepared） | `gzip -9` | 循环插桩数 | 总导入 / `fork` |
| --- | ---: | ---: | ---: | ---: | ---: |
| **无 OpenSSL（`-DLLAMA_OPENSSL=OFF`，`LLAMA_UI_GZIP=ON`）** | | | | | |
| `llama-cli` | 23,335,715 B（22.25 MiB） | 17,745,675 B（16.92 MiB） | 6,731,082 B（6.42 MiB） | 22,421 | 91 / 0 |
| `llama-server` | 23,160,151 B（22.09 MiB） | 17,614,018 B（16.80 MiB） | 6,690,233 B（6.38 MiB） | 22,259 | 91 / 0 |
| `llama-bench` | 9,494,606 B（9.05 MiB） | 7,424,131 B（7.08 MiB） | 1,901,875 B（1.81 MiB） | 10,796 | 84 / 0 |
| `llama-perplexity` | 13,709,930 B（13.07 MiB） | 9,873,375 B（9.42 MiB） | 2,500,062 B（2.38 MiB） | 15,028 | 84 / 0 |
| 4 工具合计 | 69,700,402 B（66.47 MiB） | 52,657,199 B（50.22 MiB） | 17,823,252 B（17.00 MiB） | — | — |
| **四合一 `llama.wasm`** | **23,613,087 B（22.52 MiB）** | **17,966,268 B（17.13 MiB）** | **6,799,174 B（6.48 MiB）** | 22,903 | 91 / 0 |
| **含 OpenSSL 3.5.9（`LLAMA_UI_GZIP=ON`）** | | | | | |
| 4 工具合计 | 83,076,005 B（79.23 MiB） | 64,203,763 B（61.23 MiB） | 21,841,830 B（20.83 MiB） | — | — |
| **四合一 `llama.wasm`** | **26,972,148 B（25.72 MiB）** | **20,852,501 B（19.89 MiB）** | **7,802,698 B（7.44 MiB）** | 25,354 | 167 / 0 |
| **最终交付：含 OpenSSL 3.5.9 + `LLAMA_UI_GZIP=OFF`（支持 `-hf` 与盒内聊天网页，撤回 3 个 `double` `lround` 文件后重编）** | | | | | |
| `llama-cli` | 31,930,446 B（30.45 MiB） | 25,862,560 B（24.66 MiB） | 7,691,211 B（7.33 MiB） | 24,873 | 167 / 0 |
| `llama-server` | 31,755,135 B（30.28 MiB） | 25,733,634 B（24.54 MiB） | 7,651,820 B（7.30 MiB） | 24,711 | 167 / 0 |
| `llama-bench` | 12,819,221 B（12.23 MiB） | 10,282,532 B（9.81 MiB） | 2,903,530 B（2.77 MiB） | 13,254 | 167 / 0 |
| `llama-perplexity` | 17,041,375 B（16.25 MiB） | 12,795,245 B（12.20 MiB） | 3,503,491 B（3.34 MiB） | 17,486 | 167 / 0 |
| 4 工具合计 | 93,546,177 B（89.21 MiB） | 74,673,971 B（71.21 MiB） | 21,750,052 B（20.74 MiB） | — | — |
| **最终四合一 `llama.wasm`** | **32,207,242 B（30.72 MiB）** | **26,087,613 B（24.88 MiB）** | **7,755,479 B（7.40 MiB）** | 25,354 | **167 / 0** |

四合一节省 **65.1% 预处理体积 / 64.3% `gzip -9` 体积**；单算引入 OpenSSL 3.5.9（同为 `LLAMA_UI_GZIP=ON`：`7,802,698 − 6,799,174 B`）增加 **+0.96 MiB** `gzip -9`（解锁 `llama-cli -hf` HTTPS），再以 `-DLLAMA_UI_GZIP=OFF` 省去 46.1 KiB 后相对无 OpenSSL 版净增约 **+0.91 MiB**。

---

## 3. `libwebgpu` 与 GPU Worker 缺口实测与修复

### 3.1 `dawn-headers` 与 sysroot `webgpu.h` 的头文件与 ABI 核对

在 `h5box-toolchain:sc3` 内用 `wali-c++ -std=c++20 -H -fsyntax-only -I/dawn/include/webgpu_upstream` 检查包含 `<webgpu/webgpu_cpp.h>` 的实际包含树，确认编译仅展开以下四份 WebGPU 头文件（不触及 `dawn-headers` 自带的 `/dawn/include/dawn/webgpu.h`）：

```text
. /dawn/include/webgpu_upstream/webgpu/webgpu_cpp.h          (google/dawn v20260908.214631, 提交 94c3c9cc, sha256 44370912...)
.. /opt/wali/sysroot/include/webgpu/webgpu.h                 (webgpu-headers 提交 a1dc7740, sha256 0314dc40...)
.. /dawn/include/webgpu_upstream/webgpu/webgpu_cpp_chained_struct.h
.. /dawn/include/webgpu_upstream/webgpu/webgpu_enum_class_bitmasks.h
```

核对结果：
- `webgpu_cpp.h` 中全部 **411 个** C++ `enum class` 枚举项均以符号方式直接引用被包含的 sysroot `webgpu.h` 里的 `WGPU*` 常量（0 个硬编码数值字面量、0 个未定义 C 符号）；sysroot `webgpu.h` 仅比 `webgpu_cpp.h` 多出 2 个新增 `WGPUFeatureName` 枚举值（`TextureCompressionUnaligned`、`AtomicVec2uMinMax`），不影响任何已有枚举值。
- `webgpu_cpp.h` 内置 **694 条**编译期 `static_assert`（含 **162 条 `sizeof`**、**365 条 `offsetof`**、**162 条 `alignof`**），在编译时逐结构核对 C++ 包装类与 sysroot `webgpu.h` 的 wasm32 布局，且 `tools/toolchain/webgpu/wgpu-gen.h` 同样对同一份 sysroot `webgpu.h` 执行全量 `_Static_assert(sizeof(WGPU...) == ...)`；两者全部零报错通过，由此确认 `dawn-headers` `v20260908.214631` 与盒内 `libwebgpu.a` 在 C/C++ ABI 上一致。

### 3.2 `wgpu-probe` 构建方式与缺口实测对照

独立探针 [`prototypes/llama/wgpu-probe.cpp`](../prototypes/llama/wgpu-probe.cpp) 编译与打镜像方式：

```sh
# 1. 在 h5box-toolchain:sc3 容器内编 libwebgpu.a 与 wgpu-probe.raw.wasm
bash /repo/prototypes/llama/build-libwebgpu.sh
wali-c++ -std=c++20 -O2 -I/dawn/include/webgpu_upstream \
  /repo/prototypes/llama/wgpu-probe.cpp /work/webgpu-lib/libwebgpu.a \
  -o /work/out/wgpu-probe.raw.wasm

# 2. 盒外预处理并打只含 busybox + wgpu-probe 的最小镜像（约 1.14 MiB）
node tools/prepare-wasm.mjs wgpu-probe.raw.wasm wgpu-probe.wasm
cp demo/apps/busybox.wasm wgpu-probe.wasm "$PROBE_APPS/"
node tools/mkrootfs.mjs wgpu-probe.h5img --apps "$PROBE_APPS" --programs busybox,wgpu-probe
```

经 [`run-wgpu-probe-browser.mjs`](../prototypes/llama/run-wgpu-probe-browser.mjs) 在 Chromium 153（SwiftShader，带 [webgpu.md](webgpu.md) 开关）对比修复前后实测：

| 检查项 | 修复前（`34ebdf4` 之前） | 修复后（主干 `34ebdf4`） | 说明 |
| --- | --- | --- | --- |
| `dawn-headers` `webgpu_cpp.h` vs sysroot `webgpu.h` ABI | **一致**（见 §3.1 `-H` 与 694 条 `static_assert`） | **一致** | `WGPUAdapterInfo.subgroupMinSize`/`MaxSize` 读出 `[4, 4]`，`WGPULimits`、`ShaderF16`、`Subgroups`、`Packed4x8IntegerDotProduct` 吻合 |
| `shader-f16` / `subgroups` 透传 | **均已透传**（SwiftShader 报 `shader_f16=0`、`subgroups=1`） | **均已透传** | `requestDevice` 正确请求并获得 `subgroups`，WGSL `enable subgroups; subgroupAdd()` 实测通过 |
| `wgpuInstanceGetWGSLLanguageFeatures` / `HasWGSLLanguageFeature` | **缺口**：`wgpu.c` 硬编码答空（`count=0`），且 `gen-webgpu.mjs` 未把 `webgpu.yml` 的 `packed4x8_integer_dot_product` 映射为浏览器 JS 名 `packed_4x8_integer_dot_product` | **已修复（实测）**：握手应答第 3 字回传浏览器 `wgslLanguageFeatures` 32 位位图，实测 `count=13, has_packed_4x8_integer_dot_product=1`，`dot4I8Packed` + `subgroupAdd` 计算着色器输出 `80 == 80`（0 错误） | 未改内核，未提 `WEBGPU_VERSION`，前后兼容（见 [webgpu.md](webgpu.md)「怎样做的」） |
| 大块非 4 字节对齐 `writeBuffer`（`ptr % 4 != 0`，`> 32 KiB`） | **缺口**：`src/gpu/webgpu.ts` `withData()` 对所有 `DATA_POINTER` 强制要求 `byteOffset % 4 === 0`，GGUF 权重切片传指针即抛 `RingError` 断开整条 GPU 环 | **已修复（实测）**：仅 `write_texture` 与描述符流要求 `DATA_POINTER` 4 字节对齐，`queue.write_buffer`/`buffer.unmap`/`set_immediates` 放行任意字节对齐指针；1/4/16 MiB 非对齐写入 + 读回全数 `match=1` | 修复前在真显卡上加载含非 4 字节对齐张量偏移的 GGUF 会直接断环 |
| 0 字节 `wgpuBufferMapAsync` | **缺口（初轮代码审读发现）**：`size=0` 时 `wgpu.c` `malloc(0)` 可能令 `b->copy` 为 `NULL` | **已修复并实测**：`wgpu.c` 至少分配 1 字节占位；复审版 `wgpu-probe.cpp` 新增 `MapAsync(Read, 0, 0)` 探针，Chromium 153 实测 **`map_zero_bytes: ok=1 ptr_non_null=1`**（0 uncaptured 错误） | 断言 `GetConstMappedRange(0, 0) != nullptr` 通过 |
| `maxBufferSize` / `maxStorageBufferBindingSize` | **按 adapter 最大值要到**（SwiftShader 均为 `1,073,741,824` = 1 GiB） | **同左** | `src/gpu/webgpu.ts` 用 64 位传输并自动过滤浏览器未知 limit 键；真显卡 4 GiB+ 时配合 `llama-wali.patch` 的 `size_t` 钳制不溢出 |

**Chromium 153 原始 `navigator.gpu.wgslLanguageFeatures` 集合（共 13 项，均在 `WGPUWGSLLanguageFeatureName` 核心枚举 1–13 内，仅枚举 14 `fragment_depth` 浏览器未提供）**：
`packed_4x8_integer_dot_product` (2)、`subgroup_uniformity` (8)、`immediate_address_space` (11)、`subgroup_id` (6)、`linear_indexing` (10)、`readonly_and_readwrite_storage_textures` (1)、`swizzle_assignment` (13)、`unrestricted_pointer_parameters` (3)、`buffer_view` (12)、`pointer_composite_access` (4)、`texture_and_sampler_let` (7)、`texture_formats_tier1` (9)、`uniform_buffer_standard_layout` (5)。

### 3.3 大块传输吞吐（Chromium 153，SwiftShader，修复后 `wgpu-probe` 实测）

| 块大小 | 对齐 `WriteBuffer` | 对齐 `MapAsync` 读回 | 非对齐 `WriteBuffer`（`ptr%4=1`） | 非对齐 `MapAsync` 读回 | 校验 |
| --- | ---: | ---: | ---: | ---: | --- |
| 1 MiB | 2.83 ms（354.0 MiB/s） | 8.92 ms（112.0 MiB/s） | 2.44 ms（410.7 MiB/s） | 5.41 ms（184.8 MiB/s） | `match=1` |
| 4 MiB | 5.02 ms（796.8 MiB/s） | 7.42 ms（539.1 MiB/s） | 4.88 ms（819.7 MiB/s） | 6.76 ms（592.1 MiB/s） | `match=1` |
| 16 MiB | 15.52 ms（1,031.3 MiB/s） | 20.60 ms（776.7 MiB/s） | 13.94 ms（1,147.8 MiB/s） | 16.81 ms（952.1 MiB/s） | `match=1` |
| 64 MiB | **62.97 ms（1,016.4 MiB/s）** | **74.65 ms（857.4 MiB/s）** | — | — | `match=1` |

修复前对齐 64 MiB 实测为写入 60.56 ms（1,056.9 MiB/s）、读回 72.50 ms（882.8 MiB/s），改动零性能回退。按 ~1.0 GiB/s 写入吞吐估算，传完 Qwen3-0.6B（378.3 MiB）权重到显存的命令环拷贝耗时不到 **0.4 s**；`ggml-webgpu` 的权重上传走 `WriteBuffer` 直接读取线性内存，无需 `mapAsync` 中转副本，仅 `get_tensor` / logits 读回经 `mapAsync` 副本。

**未补项（浏览器 WebGPU 规范边界，同上游 `wasi:webgpu` / Emscripten）**：`ChromiumExperimentalSubgroupMatrix` 与 Dawn toggles（`disable_robustness` 等）非标准浏览器 WebGPU API，不透传。

---

## 4. 正确性对照

统一模型 `Qwen3-0.6B-Q4_K_M.gguf`，所有对照在**完全相同的运行选项**下执行。工作站 SwiftShader 不支持 `shader-f16`，盒内 WebGPU 一侧在工作站跑不了；真显卡上按第 8 节量的结果见 §4.2 末行与注 4。

### 4.1 逐 token ID 贪心对照（相同 `llama-server /completion` 选项，128 token）

统一用 `llama-server -m Qwen3-0.6B-Q4_K_M.gguf -c 2048 -ngl 0` 对同一提示词（`Write a detailed technical explanation of how WebAssembly linear memory, SIMD vector instructions, and WebGPU compute shaders work together inside modern web browsers.`）发 `POST /completion`（`n_predict=128, temperature=0, top_k=1, seed=42, return_tokens=true`），直接逐一比对采样器输出的 128 个整数 token ID：

| 对照组 | 选项 | 连续一致前导 token 数 | 首个分叉位置与 token ID（A vs B） |
| --- | --- | ---: | --- |
| 盒内 Chromium `-t 1` vs 盒内 Chromium `-t 4` | 默认（`-fa auto`，`repack` 开） | **128 / 128** | 无分叉（逐 token ID 完全一致） |
| 原生 x86-64 `-t 1` vs 原生 x86-64 `-t 4` | 默认（`-fa auto`，`repack` 开） | **128 / 128** | 无分叉（逐 token ID 完全一致） |
| 原生 x86-64 vs 盒内 Chromium（`-t 1` 与 `-t 4` 同） | 默认（`-fa auto`，`repack` 开） | **4 / 128** | 第 5 个 token（下标 4）：`6813`（`" components"`）vs `14310`（`" technologies"`） |
| 原生 x86-64 vs 盒内 Chromium（`-t 4`） | 相同选项 `--no-repack -fa off` | **15 / 128** | 第 16 个 token（下标 15）：`279`（`" the"`）vs `264`（`" a"`） |
| 原生 x86-64 自身对照（默认 vs `--no-repack -fa off`） | 同一原生二进制切选项 | **0 / 128** | 第 1 个 token（下标 0）：`81917`（`" Explain"`）vs `4895`（`" WebAssembly"`）；盒内切同选项也发生完全相同的 `81917 → 4895` 切换 |

短事实提示（`The capital of France is`，`llama-cli --reasoning off`）下，原生、Chromium SwiftShader、Chromium 无开关、Firefox 四者输出完全一致（`The capital of France is **Paris**.`）。

### 4.2 WikiText-2 困惑度与 `--kl-divergence` 对照（相同选项，`-c 512 --chunks 4 -t 4`）

评测语料采用标准 WikiText-2 测试集（从 `https://huggingface.co/datasets/ggml-org/ci/resolve/main/wikitext-2-raw-v1.zip` 提取 `wikitext-2-raw/wiki.test.raw`，文件不入库），取前 4 个 chunk（共 1,020 个计分 token）。先在原生 x86-64 上以 `--save-all-logits` 生成基线 `.kld`，再分别在原生自身与盒内 Chromium 153 上用 `--kl-divergence --kl-divergence-base` 在**相同选项**下对照：

| 被测端 vs 基线（`Qwen3-0.6B-Q4_K_M.gguf`，`-c 512 --chunks 4 -ngl 0 -t 4`） | `Mean PPL(Q)` | `Mean KLD` | `RMS Δp` | `Same top p` | `Cor(ln PPL)` |
| --- | ---: | ---: | ---: | ---: | ---: |
| 原生默认 vs 原生默认（自对照下限，注 2） | `20.1466 ± 2.2099` | **`0.00000 ± 0.00000`** | `0.001%` | **100.00%** | — |
| 原生 `--no-repack` vs 原生默认（仅关原生 repack） | `20.1969 ± 2.2218` | `0.01050 ± 0.00044` | `2.496%` | `94.71%` | — |
| 原生 `-fa off` vs 原生默认（仅关原生 FA） | `20.2165 ± 2.2211` | `0.01030 ± 0.00045` | `2.498%` | `94.90%` | — |
| 原生 `--no-repack -fa off` vs 原生默认 | `20.1327 ± 2.2010` | `0.01059 ± 0.00042` | `2.715%` | `94.31%` | — |
| **盒内 Chromium 默认 vs 原生默认（相同选项）** | **`20.2628 ± 2.2249`** | **`0.01008 ± 0.00040`** | **`2.439%`** | **`94.41%`** | **99.40%** |
| **盒内 Chromium `--no-repack -fa off` vs 原生 `--no-repack -fa off`（相同选项）** | **`20.2427 ± 2.2192`** | **`0.01036 ± 0.00041`** | **`2.427%`** | **`94.71%`** | **99.38%** |
| **盒内 WebGPU vs 同页盒内 CPU（真显卡，注 4）** | 未记 | **`0.00776 ± 0.00028`** | **`2.160%`** | **`96.18%`** | **99.39%** |

> 注 2：在 `Qwen3-0.6B-Q4_K_M`（28 层，运行期每层均将 F32 激活量化为 `Q8_K`）上，即便是**同一份原生 x86-64 二进制**，仅关 `--no-repack` 或仅关 `-fa off` 就会因累加次序微小差异跨越 `Q8_K` 量化边界，产生 `Mean KLD = 0.0103–0.0106`、`Same top p = 94.3%–94.9%` 的量化本底。此处结论仅依据 `Mean KLD` 与 `Same top p`：盒内 Wasm SIMD128 与原生 x86-64 在相同选项下的 `Mean KLD`（`0.01008` / `0.01036`）和 `Same top p`（`94.41%` / `94.71%`）与上述原生自身本底持平。表格同时如实列出 `Mean PPL(Q)`（盒内相对原生同选项高 +0.58% / +0.55%，约为原生切换选项本底 -0.07%～+0.35% 的 1.7 倍）。`llama-perplexity` 报告的配对 `Mean ln(PPL(Q)/PPL(base))` 不能直接读：`perplexity.cpp:86` 保存 `.kld` 时将 `min_logit` 截断在 `max_logit - 16`，仅截断本身即令原生自对照偏移 `ln(1.01850) = 0.01833`。第一对为 `0.02408 ± 0.01223`，扣掉偏移后 `0.00575 ≈ ln(1.0058)`，与 +0.58% 相符；第二对的基线是另一份 `.kld`，偏移没单独量，不列。注意：**这只是 4 个 chunk（1,020 个计分 token）的冒烟级核对，只能排除 KLD 远大于 0.01 的明显错误**。

> 注 4：Windows 上的 Chrome、NVIDIA Blackwell 显卡，按 §8.3 第 3 步在同一页里先以 `-ngl 0` 存 CPU 基线、再以 `-ngl 99` 对照，选项同上（`-c 512 --chunks 4 -t 4`）。CPU 基线 `PPL = 20.2628 ± 2.2249`，与工作站盒内 Chromium CPU 一行逐位相同。WebGPU 的 `Mean KLD`（`0.00776`，最大 `0.0669`）与 `Same top p`（`96.18%`）都优于盒内 CPU 对原生（`0.0101`、`94.4%`）和原生两条代码路径之间（`0.0103–0.0106`、`94.3%–94.9%`），可下结论：WebGPU 与 CPU 的差别小于 CPU 各实现之间的本底。`Mean PPL(Q)` 当时没记；配对 ln 比值为 `0.00596 ± 0.01221`，这份基线的截断偏移没量，同注 2 不能直接读。每 pass 耗时 CPU 32.4 s、WebGPU 1.6 s。用 `llama cli` 对同一提示贪心生成 128 token，两边都通顺，开头约 8 个词相同后分叉（未比 token ID）。

---

## 5. 性能、加载、内存上限与存储

### 5.1 `llama-bench`（`pp512` / `tg128`，统一 `-r 5`）两遍交换次序实测

照 [webgpu.md](webgpu.md)「怎样量的」在空闲队列（`with-lock.mjs` 独占）下跑两遍：Pass 1 为 `Chromium → Firefox`、线程 `1→4→8`（1B/1.7B 为 `4→8`）；Pass 2 交换为 `Firefox → Chromium`、线程 `8→4→1`（1B/1.7B 为 `8→4`）。**所有模型、所有浏览器及原生对照统一使用 `-r 5`**（每格两遍合计 `n = 10` 个样本），不含模型加载时间。模型经 OPFS 挂载；原生版在同宿主机 `taskset -c 0-15` 上跑两遍交换次序。下表给出 10 样本的 **`均值 ± 标准差`（tokens/s）** 及相对同线程原生的占比；全部 **46 组**实测格子（盒内 Chromium 14 格 + Firefox 14 格 + 原生 18 格）的两遍均值漂移（`|P1−P2|/max(P1,P2)`）均 ≤ 7.4%（**41/46 组 < 4%**，其中盒内 25/28 组、原生 16/18 组且 0.6B–1.7B 原生 14/14 组均 < 4%），此前单次波动大的 0.6B 8 线程 `pp512` 漂移收敛至 **1.6%**。

| 模型（文件大小） | 线程 | 原生 x86-64 `pp512` | 盒内 Chromium `pp512`（占原生） | 盒内 Firefox `pp512`（占原生） | 原生 x86-64 `tg128` | 盒内 Chromium `tg128`（占原生） | 盒内 Firefox `tg128`（占原生） | 盒内峰值线性内存（Cr / Ff） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Qwen3-0.6B Q4_K_M**（378.3 MiB） | 1 | 194.0 ± 0.7 | 22.2 ± 0.2（11.5%） | 16.6 ± 0.0（8.6%） | 62.9 ± 0.5 | 14.2 ± 0.1（22.5%） | 11.4 ± 0.0（18.0%） | 834.9 / 834.4 MiB |
| | 4 | 684.1 ± 21.5 | 78.1 ± 1.2（11.4%） | 59.9 ± 2.3（8.8%，注 3） | 92.5 ± 1.7 | 44.0 ± 1.9（47.6%，注 3） | 37.7 ± 1.1（40.8%） | 834.9 / 834.4 MiB |
| | 8 | 1,025.7 ± 26.2 | 141.9 ± 1.7（13.8%） | 106.7 ± 1.1（10.4%） | 89.3 ± 1.2 | **64.8 ± 1.7（72.5%）** | **56.5 ± 1.0（63.3%）** | 834.9 / 834.4 MiB |
| **Llama-3.2-1B Q4_K_M**（770.3 MiB） | 4 | 392.8 ± 16.9 | 39.9 ± 0.5（10.2%） | 30.8 ± 0.2（7.8%） | 50.3 ± 0.8 | 25.7 ± 0.5（51.1%） | 20.5 ± 0.2（40.8%） | 1,139.1 / 1,138.5 MiB |
| | 8 | 620.5 ± 20.5 | 72.6 ± 0.8（11.7%） | 56.3 ± 0.5（9.1%） | 48.6 ± 0.4 | **41.1 ± 0.3（84.6%）** | **34.9 ± 0.3（71.8%）** | 1,139.1 / 1,138.5 MiB |
| **Qwen3-1.7B Q4_K_M**（1,056.1 MiB / 1.03 GiB） | 4 | 258.3 ± 9.6 | 26.5 ± 0.2（10.3%） | 20.1 ± 0.2（7.8%） | 36.6 ± 0.4 | 18.5 ± 0.4（50.5%） | 14.5 ± 0.3（39.7%） | 1,522.7 / 1,522.2 MiB |
| | 8 | 419.1 ± 12.9 | 48.1 ± 0.5（11.5%） | 37.4 ± 0.3（8.9%） | 34.9 ± 0.2 | **28.9 ± 0.3（82.7%）** | **24.3 ± 0.3（69.6%）** | 1,522.7 / 1,522.2 MiB |
| **Qwen3-4B Q4_K_M**（2,381.6 MiB / 2.33 GiB） | 4 | 102.3 ± 3.8（注 3） | 见 5.3（OOM） | 见 5.3（OOM） | 16.6 ± 0.2 | — | — | — |
| | 8 | 161.8 ± 4.6 | — | — | 15.7 ± 0.1 | — | — | — |

> 注 3：全部 46 组格子中两遍漂移在 5%–7.5% 的共 3 格：0.6B 4 线程的 Firefox `pp512`（Pass 1 `62.1 ± 0.4`，Pass 2 `57.7 ± 0.4`，差 7.1%）与 Chromium `tg128`（Pass 1 `42.3 ± 0.9`，Pass 2 `45.7 ± 0.3`，差 7.4%），以及原生 4B 4 线程 `pp512`（Pass 1 `99.1 ± 2.6`，Pass 2 `105.5 ± 1.0`，差 6.0%）；其余 43/46 格两遍漂移均 ≤ 4.6%。

- **线程数观察**：`llama-bench -t N` 实测峰值线程数严格为 `N`（1/4/8）。但 `llama-cli` 默认 `-tb`（batch 线程）取 `hardware_concurrency` 且内置本地 server 循环，`-t 4` 时观测到峰值 23–31 个线程，使用建议同时显式传 `-tb`（如 `-t 4 -tb 4`）与 `-c`（如 `-c 2048`；Qwen3 默认 `n_ctx_train=40960`，省略 `-c` 会尝试为 KV cache 分配超 4 GiB 导致 `ggml-alloc` 失败）。
- **盒内 WebGPU 速度**：工作站无硬件显卡且 SwiftShader 无 `shader-f16`，那里没测；工作目录无预装 `emsdk`，上游 Emscripten 对照按「不动系统」原则跳过。真显卡按 §8.3 量（Windows 上的 Chrome、NVIDIA Blackwell 显卡，Qwen3-0.6B Q4_K_M，模型在 OPFS，`-r 3`，`均值 ± 标准差` t/s）：

| 同一页里 | `pp512` | `tg128` |
| --- | ---: | ---: |
| WebGPU `-ngl 99 -t 4` | **1,899.6 ± 8.8** | **73.1 ± 0.5** |
| CPU `-ngl 0 -t 4` | 85.8 ± 0.1 | 44.6 ± 0.5 |
| CPU `-ngl 0 -t 8` | 147.4 ± 2.4 | 55.1 ± 4.2 |

WebGPU 对 8 线程 CPU：`pp512` **12.9×**、`tg128` **1.33×**（对 4 线程 22.1×、1.64×）；解码每 token 约 13.7 ms，瓶颈未查（疑为每 token 的提交与回读往返）。`llama cli` 贪心 128 token：WebGPU 预填充 330.5、生成 51.9 t/s，4 线程 CPU 为 83.1、37.4 t/s。`--list-devices` 报 `WebGPU (2048 MiB, 2048 MiB free)`；这是否就是单缓冲上限、>2 GiB 模型走 WebGPU 能否加载，未测。

### 5.2 加载耗时与模式对比（OPFS，`-p 1 -n 1 --no-warmup -t 4 -v`）

下表「加载耗时」取 `llama-bench -v` 输出的纯模型加载时间 `load time`（不含进程启动与 1 token 推理；括号内为含进程启停的总墙钟耗时），「峰值内存」为该次进程的峰值线性内存：

| 模型（文件大小） | Chromium `-lm mmap`（加载 / 总耗时 / 峰值内存） | Chromium `-lm none`（加载 / 总耗时 / 峰值内存） | Firefox `-lm mmap`（加载 / 总耗时 / 峰值内存） | Firefox `-lm none`（加载 / 总耗时 / 峰值内存） |
| --- | ---: | ---: | ---: | ---: |
| Qwen3-0.6B（378.3 MiB） | **434 ms**（568 ms）/ 494.7 MiB | 593 ms（703 ms）/ 424.6 MiB | 501 ms（936 ms）/ 494.1 MiB | 568 ms（990 ms）/ 488.4 MiB |
| Llama-3.2-1B（770.3 MiB） | **595 ms**（720 ms）/ 829.8 MiB | 1,066 ms（1,199 ms）/ 847.6 MiB | 767 ms（1,355 ms）/ 854.5 MiB | 855 ms（1,371 ms）/ 847.0 MiB |
| Qwen3-1.7B（1,056.1 MiB） | **906 ms**（1,024 ms）/ 1,172.4 MiB | 1,316 ms（1,432 ms）/ 1,168.6 MiB | 866 ms（1,285 ms）/ 1,171.9 MiB | 1,149 ms（1,559 ms）/ 1,168.0 MiB |

OPFS 下内核用同步 `FileSystemSyncAccessHandle` 直接分块读入线性内存（无 memfs 额外一份驻留内存），`-lm mmap` 吞吐达 **~1.1 GiB/s**，加载 1.03 GiB 模型不到 1 秒。

### 5.3 3–4B 模型上限定位与大文件存储实测

- **裸 `WebAssembly.Memory` 上限**：在 Chromium 153 与 Firefox 155 里直接构造 `new WebAssembly.Memory({ initial: 16, maximum: 65536, shared: true })` 并逐级 `.grow()`，**两者均实测成功增至 `3,968 MiB`（3.875 GiB）无报错**。
- **为什么 Qwen3-4B（2.33 GiB / 2,381.6 MiB 单文件）当前加载失败**：
  1. `-lm mmap`：`llama_model_load: error loading model: mmap failed: Out of memory`（峰值仅 51.6 MiB 即退出）。定位到 **`src/kernel/mm.ts:46`** `const pageUp = (n: number): number => (n + PAGE_SIZE - 1) & ~(PAGE_SIZE - 1);` —— JS 按位 `&` 把 `>= 2 GiB` 的长度截成有符号 32 位负数（`2,497,280,256` 变为 `-1,797,685,248`）。
  2. `-lm none`：`ggml_aligned_malloc: insufficient memory (attempted to allocate 2375.91 MB)`（`llama.cpp` 内部日志按 MiB 输出标签写作 MB）。定位到 32 位 wali-musl `mallocng` 拒绝超过 `PTRDIFF_MAX`（`0x7fffffff` = 2 GiB - 1）的单次分配。
  3. 本次摸底按「不改内核」未动 `src/kernel/mm.ts`；正式支持 3–4B 需在 `mm.ts` 全面审计 `>= 2 GiB` 地址/长度的无符号算术（把 `pageUp` 改为 `Math.ceil(n / PAGE_SIZE) * PAGE_SIZE` 等），并推荐对 > 2 GiB 模型使用上游 `llama-gguf-split --split-max-size 1G` 分片（真显卡 WebGPU 路径能否绕开这两处，未测）。
- **盒内大文件存储配额与速度**：
  - `navigator.storage.estimate()`：Chromium 153 与 Firefox 155 均报告 **10.0 GiB** 配额（`10,737,418,240 B`）。
  - 盒内端到端写入吞吐（`dd if=/dev/zero bs=1048576 count=N && ls -lh && rm -f`，按 `N MiB / 总墙钟时间` 折算，单位统一为 **MiB/s**）：
    - Chromium 153：`memfs` 256 MiB **544 MiB/s**（0.47 s）、512 MiB **575 MiB/s**（0.89 s）；**OPFS** 256 MiB **636 MiB/s**（0.40 s）、512 MiB **590 MiB/s**（0.87 s）、1,024 MiB **580 MiB/s**（1.77 s）。
    - Firefox 155：`memfs` 256 MiB **883 MiB/s**（0.29 s）、512 MiB **1,016 MiB/s**（0.50 s）；**OPFS** 256 MiB **646 MiB/s**（0.40 s）、512 MiB **683 MiB/s**（0.75 s）、1,024 MiB **349 MiB/s**（2.94 s，含关闭落盘与删除；`dd` 自身写入阶段 687 MiB/s）。
    - 流式落盘 **2.33 GiB**（2,381.6 MiB）`Qwen3-4B` 到 OPFS：Chromium **9.1 s**（262 MiB/s）、Firefox **5.6 s**（425 MiB/s），全程零内存暴涨。
  - **关键避坑**：
    1. 切勿把几百 MiB–数 GiB 模型放在 `memfs`（`/tmp`、`/root`）：加载时线性内存再拷一份会占 **2× 模型内存**；应放进挂载的 **OPFS**（演示页 `dev.html` 默认挂在 **`/mnt/work`**，见 `demo/files.ts:80`）或宿主目录。
    2. Chromium 无痕上下文（`browser.newContext()`）下用页面 `fetch().blob()` 装 `> 1 GiB` 的 `Qwen3-1.7B` 会触及 ~1 GiB 内存 Blob 上限（`TypeError: Failed to fetch`），而流式写入 OPFS 或经盒内 `curl` / `llama-cli -hf` 直写 OPFS 不受此限。

### 5.4 模型在盒内怎么来（Hugging Face 直下实测）

实测 `huggingface.co` 与其 CDN（`us.aws.cdn.hf.co`）均返回 `Access-Control-Allow-Origin` 与 `Access-Control-Expose-Headers`，因此盒内启用免网关 `network: { fetch: true }` 即可直接走 HTTPS（经 `tlsproxy` 终结 TLS），**无需 Wisp 网关或 CORS 代理**。在 Chromium 153 实测下载 `Qwen3-0.6B-Q4_K_M.gguf`（378.3 MiB）到 OPFS：

| 方式 | 命令（以挂在 `/mnt/work` 的 OPFS 为例） | 耗时与口径 | 实测速度 | 校验与结果 |
| --- | --- | ---: | ---: | --- |
| **`llama-cli -hf`** | `LLAMA_CACHE=/mnt/work/llama-cache llama cli -hf unsloth/Qwen3-0.6B-GGUF:Q4_K_M -c 2048 -t 4 ...` | **31.5 s**（含下模型 + 加载 + 生成） | ~12.0 MiB/s（折算总耗时） | `exitCode=0`，自动缓存到 OPFS 并完成推理（47.6 t/s） |
| **`curl -fSL`** | `curl -fSL -o /mnt/work/qwen3-0.6b.gguf https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf` | **25.0 s**（纯下载） | **15.10 MiB/s** | `exitCode=0`，HTTP 200，SHA-256 与上游完全一致 |

---

## 6. 用起来：`llama-server` 聊天网页与本机 API

在 Chromium 153 桌面模式下启动 `llama-server -m /models/Qwen3-0.6B-Q4_K_M.gguf --host 127.0.0.1 --port 8080 -c 2048 -t 4 -ngl 0 --reasoning off --alias Qwen3-0.6B-Q4_K_M`（[`prototypes/llama/test-server-chat.mjs`](../prototypes/llama/test-server-chat.mjs)）：

- **`/health`**：`200 {"status":"ok"}`。
- **盒内 `curl`**：
  - `GET http://127.0.0.1:8080/v1/models` 返回 `Qwen3-0.6B-Q4_K_M` 元数据（34 ms）。
  - `POST http://127.0.0.1:8080/v1/chat/completions` 返回 `"The capital of France is Paris."`（`prompt_tokens=21, completion_tokens=8`，预填充 81.1 t/s，生成 48.1 t/s）。
- **盒内 `python3`（标准库 `urllib.request`）**：调用 `POST http://127.0.0.1:8080/v1/chat/completions` 返回 `"17 multiplied by 23 equals 391."`（`prompt_tokens=25, completion_tokens=14`；`cached_tokens` 各次运行不同但都非 0，KV 前缀缓存生效）。
- **盒内桌面浏览器**：双击桌面「浏览器」打开 `http://127.0.0.1:8080/`，加载自带 Llama Chat 网页（`-DLLAMA_UI_GZIP=OFF`），输入问题流式生成回复并显示速率统计（`78.85 tk/s` prompt / `29.07 tk/s` eval）。注：自带聊天网页尝试注册 PWA `service-worker.js` 在 Portal 根下返回 404，不影响聊天功能。

![盒内浏览器打开 llama-server 自带聊天网页完成一轮对话](./llama-server-chat.png)

![盒内桌面并排展示浏览器聊天网页与终端内 curl / python3 调用 OpenAI 兼容接口](./llama-api-desktop.png)

---

## 7. Firefox 与无显卡 / 无 `shader-f16` 时的回退

实测三种无可用 WebGPU 的场景（[`prototypes/llama/bench-llama.mjs`](../prototypes/llama/bench-llama.mjs) `--mode fallback`），全部**干净退回 CPU、退出码 0、无崩溃无卡住、提示明确**：

| 场景 | `llama-bench --list-devices` 与 stderr 提示 | `llama-cli` 生成结果与总耗时（含加载） |
| --- | --- | --- |
| Chromium 153 + SwiftShader（有 adapter、缺 `shader-f16`） | `Available devices: (none)`；`ggml_webgpu: adapter lacks required 'shader-f16' feature; falling back to CPU` | `exit=0`，1.85 s（生成 46.9 t/s），输出 `The capital of France is **Paris**.` |
| Chromium 153 无 WebGPU 开关（无 adapter） | `Available devices: (none)`；`ggml_webgpu: Failed to get an adapter: the browser gave no WebGPU adapter (WebGPU is turned off here, or the GPU is blocked)` | `exit=0`，1.77 s（生成 47.9 t/s），输出一致 |
| Firefox 155（Worker 无 `navigator.gpu`） | `Available devices: (none)`；`libwebgpu: no GPU here (/dev/gpu: No such device): WebGPU needs a browser page with WebGPU in workers` | `exit=0`，2.07 s（生成 39.2 t/s），输出一致（控制台有传统 Wasm EH `try` 弃用提示，不影响运行） |

---

## 8. 在你的浏览器里量（真显卡测量指南）

本节使用本次摸底编出的四合一 `llama.wasm`（或摸底包，不随发版发布），**不修改 `demo/apps/` 与默认 `demo/rootfs.h5img`**，另打一个临时镜像 `demo/llama.h5img`（`demo/*.h5img` 已在 `.gitignore` 忽略），测完删掉这一个文件即可还原。

> [!IMPORTANT]
> 测真显卡 WebGPU 通路需使用已包含主干 `34ebdf4`（握手回传 `wgslLanguageFeatures` 位图与放行非 4 字节对齐 `writeBuffer` 指针）的代码构建出的 `dist/`，否则真显卡上传非对齐权重切片会触发 `RingError`。

### 8.1 准备演示站（不碰 `demo/apps`）

先确认本地已照仓库 [`README.md`](../README.md) 准备好 `demo/apps/` 并跑过 `npm run build`；然后把 `demo/apps/` 拷到临时目录、加入 `llama.wasm`，用 `tools/mkrootfs.mjs` 单独打出 `demo/llama.h5img` 并起静态服务：

```sh
npm run build
APPS=$(mktemp -d) || exit 1
cp -a demo/apps/. "${APPS:?}/"
# 任选其一：直接复制单独的 llama.wasm，或从摸底包仅提取 ./llama.wasm
cp <llama.wasm 路径> "${APPS:?}/llama.wasm"
# 或：tar -xzf <摸底包路径>.tgz -C "${APPS:?}" ./llama.wasm
node tools/mkrootfs.mjs demo/llama.h5img --apps "${APPS:?}"
rm -rf "${APPS:?}"
npm run serve
```

这里没带 `--wheels`，镜像里没有演示站默认装的 numpy、pandas，不影响量数。

用带真实独立或集成显卡的 **Chrome / Edge** 打开带 `?rootfs=llama.h5img` 参数的开发者视图：`http://localhost:8080/dev.html?rootfs=llama.h5img`（见 `demo/main.ts:232-236`）。`dev.html` 会自动把浏览器 **OPFS** 挂载在 **`/mnt/work`**（见 `demo/files.ts:80`），并默认开启免网关 `fetch` 网络。**模型请务必存放在 `/mnt/work` 下，不要放进 memfs 的 `/tmp`**（避免加载时模型文件 + 线性内存双份常驻内存，见 §5.3）。测完执行 `rm -f demo/llama.h5img` 即可清理，`demo/apps/` 全程未改动。

### 8.2 在盒内终端确认显卡识别并取模型

1. **检查 WebGPU 设备**：
   ```sh
   llama bench --list-devices
   ```
   真显卡且支持 `shader-f16` 时应看到 `WebGPU` 设备（而非 `(none)`）；如带 `-v` 跑一次，日志会打印 `ggml_webgpu: adapter_info:`、是否启用 `subgroups` 与 `packed_4x8_integer_dot_product`。

2. **在盒内直接下载小模型到 `/mnt/work`**（经浏览器 `fetch` 网络直连 Hugging Face，免网关）：
   ```sh
   curl -fSL -o /mnt/work/qwen3-0.6b.gguf \
     https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf
   ```
   （也可直接一步用内置 `-hf` 缓存到 `/mnt/work` 并试聊：`LLAMA_CACHE=/mnt/work/llama-cache llama cli -hf unsloth/Qwen3-0.6B-GGUF:Q4_K_M -c 2048 -ngl 99 -p "Hello" -n 64 --single-turn --reasoning off`。）
   如需继续测 1B / 1.7B，可下载 `Llama-3.2-1B-Instruct-Q4_K_M.gguf`（770.3 MiB）或 `Qwen3-1.7B-Q4_K_M.gguf`（1.03 GiB）到 `/mnt/work/`（地址见 §1.2）。

### 8.3 跑 `llama-bench` 与 WebGPU 正确性对照

1. **WebGPU（全卸载到显卡） vs 盒内 CPU 对照**（统一 `-r 5`，建议交换次序各跑两遍）：
   ```sh
   # WebGPU（真显卡）
   llama bench -m /mnt/work/qwen3-0.6b.gguf -ngl 99 -p 512 -n 128 -r 5 -t 4
   # 同页 CPU 对照（4 线程与 8 线程）
   llama bench -m /mnt/work/qwen3-0.6b.gguf -ngl 0 -p 512 -n 128 -r 5 -t 4,8
   ```

2. **显存占用与加载耗时**（加 `-v` 看 `WebGPU` 显存 buffer 字节数与 `load time`）：
   ```sh
   llama bench -m /mnt/work/qwen3-0.6b.gguf -ngl 99 -p 1 -n 1 -r 1 --no-warmup -t 4 -v
   ```

3. **WebGPU vs CPU 正确性核对（WikiText-2 `llama-perplexity --kl-divergence`）**：
   先取标准 WikiText-2 测试集（不入库）到 `/mnt/work`，再以同页 CPU 的 logits 为基线对照 WebGPU：
   ```sh
   curl -fSL -o /mnt/work/wikitext-2-raw-v1.zip \
     https://huggingface.co/datasets/ggml-org/ci/resolve/main/wikitext-2-raw-v1.zip
   python3 -c "import zipfile; open('/mnt/work/wiki.test.raw','wb').write(zipfile.ZipFile('/mnt/work/wikitext-2-raw-v1.zip').read('wikitext-2-raw/wiki.test.raw'))"

   # 先在盒内 CPU 生成基线 logits（4 chunks 约 296 MiB，落在 OPFS /mnt/work）
   llama perplexity -m /mnt/work/qwen3-0.6b.gguf -f /mnt/work/wiki.test.raw \
     -c 512 --chunks 4 -ngl 0 -t 4 --save-all-logits /mnt/work/cpu-base.kld

   # 再在相同选项下用 WebGPU 相对 CPU 基线算 PPL 与 KL 散度
   llama perplexity -m /mnt/work/qwen3-0.6b.gguf -f /mnt/work/wiki.test.raw \
     -c 512 --chunks 4 -ngl 99 -t 4 --kl-divergence --kl-divergence-base /mnt/work/cpu-base.kld
   ```
   另可照 §4.1 用 `llama server /completion`（`return_tokens: true`）逐个比对 WebGPU 与 CPU 贪心前 128 个整数 token ID（下面这段脚本没在盒里实跑过）：
   ```sh
   python3 - <<'PY'
   import json, subprocess, time, urllib.request
   PROMPT = "Write a detailed technical explanation of how WebAssembly linear memory, SIMD vector instructions, and WebGPU compute shaders work together inside modern web browsers."
   def run_tokens(ngl, port):
       p = subprocess.Popen(["llama", "server", "-m", "/mnt/work/qwen3-0.6b.gguf",
           "--host", "127.0.0.1", "--port", str(port), "-c", "2048", "-t", "4", "-ngl", str(ngl)],
           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
       try:
           for _ in range(150):
               try:
                   if urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2).status == 200:
                       break
               except Exception:
                   time.sleep(0.2)
           body = json.dumps({"prompt": PROMPT, "n_predict": 128, "temperature": 0.0, "top_k": 1, "seed": 42, "return_tokens": True}).encode()
           req = urllib.request.Request(f"http://127.0.0.1:{port}/completion", data=body, headers={"Content-Type": "application/json"})
           with urllib.request.urlopen(req, timeout=300) as r:
               return json.loads(r.read().decode())["tokens"]
       finally:
           p.terminate(); p.wait()
   gpu = run_tokens(99, 18081)
   cpu = run_tokens(0, 18082)
   same = next((i for i, (a, b) in enumerate(zip(gpu, cpu)) if a != b), min(len(gpu), len(cpu)))
   print(f"matched prefix: {same}/{min(len(gpu), len(cpu))}", "" if same == len(gpu) == len(cpu) else f"first diff at {same}: gpu={gpu[same]} cpu={cpu[same]}")
   PY
   ```
   测完可 `rm -f /mnt/work/cpu-base.kld /mnt/work/wikitext-2-raw-v1.zip` 回收空间；OPFS 里的模型（`/mnt/work/qwen3-0.6b.gguf` 起 378 MiB）与 `-hf` 用的 `/mnt/work/llama-cache` 也还在，不用了一并删掉。

4. **顺手试 `llama-server` 聊天网页**：
   ```sh
   llama server -m /mnt/work/qwen3-0.6b.gguf --host 127.0.0.1 --port 8080 -c 2048 -ngl 99 -t 4 --reasoning off
   ```
   在演示页的 Portal 面板或桌面内置浏览器打开 `http://127.0.0.1:8080/`。

### 8.4 看哪几个数

- `llama-bench` 表格里 `pp512` 与 `tg128` 的 `均值 ± 标准差`（tokens/s，`-r 5`）：重点看 WebGPU 相对盒内 4/8 线程 CPU 的加速比（尤其是 `pp512` 预填充）。
- `-v` 日志里的 `ggml_webgpu: adapter_info:`、`load time = ... ms`、`WebGPU` 显存 buffer 占用（MiB）与 `Host` 内存占用，以及 `box.usage()` / 任务管理器里的峰值线性内存。
- `llama perplexity --kl-divergence` 输出的 `Mean PPL(Q)`、`Mean KLD`（参考 CPU 本底 ~`0.01`）、`Same top p`、`Cor(ln PPL)`，以及无 GPU Worker 报错或设备丢失。

---

## 9. 正式合入要做的事与工作量估计

真显卡上 WebGPU 已实测算得对、预填充快约 13 倍（§4.2 注 4、§5.1），正式接入主干所需工作拆解如下：

| 项 | 具体改动 | 估计工作量 | 必要性 |
| --- | --- | --- | --- |
| 1. `libwebgpu` 与 GPU Worker | 已合入主干 `34ebdf4`（握手传 `wgslLanguageFeatures`、WGSL 特性名查表、放行非对齐 `writeBuffer` 指针、0 字节 `mapAsync`、全套单测与 `webgpu.md`），`libwebgpu.a` 不在工具链镜像里，各程序构建时由 `tools/toolchain/build-webgpu.sh` 从仓库现编（`build-craft.sh` 只在 wayland-root 里没有时才编，复用旧 wayland-root 的要先删掉它；不提 `WEBGPU_VERSION`，已发布程序无需重编） | **已合入主干**（待重建镜像内 `libwebgpu.a`） | **必需** |
| 2. 工具链 libc++ `std::lround`/`std::lrint` 缺口 | 按 [toolchain.md](toolchain.md)「坑」在 `Dockerfile` 修补 sysroot 两份 `__math/rounding_functions.h`（不需重编四套 `libc++.a`），去掉 `llama-wali.patch` 里 4 处 `float` `std::llround` 绕行 | 0.5 天 | 推荐（一并惠及后续 C++ 程序） |
| 3. 内核 `>= 2 GiB` 线性内存无符号审计 | 修复 `src/kernel/mm.ts:46` `pageUp` 等有符号 32 位按位运算溢出，审计 `mm.ts` 与 `sys/misc.ts` 在 2–4 GiB 区间的 `mmap`/`munmap`/`mremap` 边界并加单测（支撑 3–4B 单文件模型） | 1–2 天 | 支持 3–4B 时必需 |
| 4. Portal SW 透明支持 `Accept-Encoding: gzip`（可选） | 在 `src/portal/sw.ts` 对静态/一般请求补发 `Accept-Encoding: gzip` 并在响应带 `Content-Encoding: gzip` 时用 `DecompressionStream('gzip')` 解压（或保持 `llama` 构建用 `-DLLAMA_UI_GZIP=OFF`，gzip 后体积相当） | 0.5–1 天（可先跳过） | 可选 |
| 5. 正式构建脚本与打包登记 | 将 `prototypes/llama/` 整理为 `tools/toolchain/build-llama.sh` + 补丁与按需登记（`tools/userland.mjs`、`tools/mkrootfs.mjs` 的 `CLI_ALIASES` 加 `llama-{cli,server,bench,perplexity} -> llama`），视定位决定进默认包还是按需下载（7.40 MiB gzip） | 1 天 | **必需** |
| 6. 真显卡 WebGPU 余项与回归用例 | 第 8 节基准与 KLD 已在一块 NVIDIA Blackwell 上跑通；还缺其他厂商与集成显卡的数、解码只快 1.33 倍的瓶颈（每 token 提交与回读往返）；在 `tests/integration/` 或 `tests/e2e/` 增加小模型/回退 smoke 用例 | 1 天 | **必需** |
| 7. 多模态（`mtmd`）/ 本地模型给外部 Agent | 本次已顺带编入 `libmtmd`，未测视觉输入；给 AI 当本地推理后端与模型持久化目录约定留待后续需求 | 视需求 | 后续 |

总计：合入核心能力并进入按需/正式程序包约 **2.5–4 人天**（含 3–4B 的 `mm.ts` 无符号修复）。
