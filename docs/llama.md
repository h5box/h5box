# llama.cpp（CPU + WebGPU）

`llama.wasm` 是 llama.cpp（`ggml-org/llama.cpp` `b13034`，`04a0341f`，MIT）的四个工具合成的一个程序：`llama-cli`、`llama-server`、`llama-bench`、`llama-perplexity` 都是指向它的链接（按 `argv[0]` 分派，也可 `llama cli|server|bench|perplexity`）。CPU 上用 wasm-simd128 与线程；浏览器的 WebGPU 有 `shader-f16` 时，`-ngl` 把层放到 GPU（经 [webgpu.md](webgpu.md) 的 `libwebgpu`），否则自动退回 CPU。它在默认程序包里，镜像里与其他程序一样按需下载（`tools/mkrootfs.mjs` 的 `CLI_ALIASES` 建四个链接）；构建见 [第 1 节](#1-构建)。

> 数字来自 12-07 的摸底：`google/dawn` `dawn-headers` `v20260908.214631`（`94c3c9cc`，上游 `.github/workflows/build-wasi.yml` 指定版，BSD-3-Clause，tarball SHA-256 `b8fad919ef0fe396aff97d0910844884d73f4dc8ab139da59623a7fadefa9b76`）、OpenSSL `3.5.9`、`h5box-toolchain:sc3`（LLVM 23.1.4，sysroot `webgpu.h` `a1dc7740`）与 `h5box-playwright:1.63-all`（Chromium 153、Firefox 155）。量数与验证脚本见 [`prototypes/llama/`](../prototypes/llama/README.md)，多入口合一见 [craft-onebin.md](craft-onebin.md)。容量与吞吐用二进制单位；`llama-bench` 不含模型加载耗时，加载耗时取 `llama-bench -v` 的 `load time`（不含进程启停）。
> 实测外部数据（不入库，SHA-256 供重测核对口径）：`Qwen3-0.6B-Q4_K_M.gguf`（378.3 MiB，`unsloth/Qwen3-0.6B-GGUF`，Apache-2.0，SHA-256 见 `prototypes/llama/test-hf-download.mjs`）、`Llama-3.2-1B-Instruct-Q4_K_M.gguf`（770.3 MiB，`bartowski/Llama-3.2-1B-Instruct-GGUF`，Llama 3.2 Community License，`6f85a640a97cf2bf5b8e764087b1e83da0fdb51d7c9fab7d0fece9385611df83`）、`Qwen3-1.7B-Q4_K_M.gguf`（1,056.1 MiB / 1.03 GiB，`unsloth/Qwen3-1.7B-GGUF`，Apache-2.0，`b139949c5bd74937ad8ed8c8cf3d9ffb1e99c866c823204dc42c0d91fa181897`）；
> `Qwen3-4B-Q4_K_M.gguf`（2,381.6 MiB / 2.33 GiB，`Qwen/Qwen3-4B-GGUF`，Apache-2.0，`7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5`）、`wikitext-2-test.raw`（1.23 MiB，`ggml-org/ci` `wikitext-2-raw-v1.zip`，CC-BY-SA 3.0，`173c87a53759e0201f33e0ccf978e510c2042d7f2cb78229d9a50d79b9e7dd08`）。

## 用法

```sh
# 模型放挂载的 OPFS 或宿主目录（放 /tmp、/root 等内存文件系统要占两倍内存）
llama-cli -m /mnt/work/Qwen3-0.6B-Q4_K_M.gguf -t 4 -tb 4 -c 2048 -p 'Hello' -st
# 开了 fetch 网络（boot({ network: { fetch: true } })）可直下 Hugging Face
LLAMA_CACHE=/mnt/work/llama-cache llama-cli -hf unsloth/Qwen3-0.6B-GGUF:Q4_K_M -t 4 -tb 4 -c 2048
# 本机接口与聊天网页：Portal 把端口给页面，盒里 curl/python 直接连
llama-server -m /mnt/work/model.gguf -c 2048 -t 4 --port 8080 &
curl -s http://127.0.0.1:8080/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"Hi"}],"max_tokens":32}'
llama-bench --list-devices        # 有 WebGPU 设备时列出；-ngl 99 把层放到 GPU
```

- **务必显式给 `-t`、`-tb`、`-c`**：`llama-cli` 默认 `-tb` 取 `hardware_concurrency`、自带本地 server 循环（`-t 4` 实测峰 23–31 线程）；Qwen3 不给 `-c` 会按 `n_ctx_train=40960` 要 >4 GiB KV cache 而失败。
- **WebGPU 要 `shader-f16`**：缺它（无头 Chromium 的 SwiftShader）时 `ggml_webgpu` 打一行告警并退回 CPU；Firefox 的 Worker 没有 `navigator.gpu`，`--list-devices` 报 `(none)`，同样走 CPU（`tests/e2e/steps/74-llama.mjs` 按浏览器给的三种情况断言）。
- **模型大小**：单文件实测到 1.7B（1.03 GiB）；`> 2 GiB` 的单文件 `-lm none` 撞 32 位 musl 单次分配上限 `2 GiB − 1`，用上游 `llama-gguf-split --split-max-size 1G` 分片；`-lm mmap` 的 4B 待复测（第 6 节）。
- **限制**：聊天网页按 `LLAMA_UI_GZIP=OFF` 编（Portal 不转 `Accept-Encoding`，见第 1 节）；自带网页注册 PWA `service-worker.js` 在 Portal 根下 404，不影响聊天；视觉输入（`libmtmd` 已编入）未测。

## 结论（摸底）

1. **零 `fork`、四合一省 64% 体积**：四个工具合编一个 `llama.wasm`（含 OpenSSL 3.5.9 与内置聊天网页，预处理后 **24.88 MiB**、`gzip -9` **7.40 MiB**，0 `wali.SYS_fork`/`setjmp`，不过 Asyncify）。
2. **`libwebgpu` 缺口已合入主干（`34ebdf4` / `61fe617`）**：握手回传 `wgslLanguageFeatures`、放行非 4 字节对齐 `writeBuffer` 指针与 0 字节 `mapAsync` 防护（[webgpu.md](webgpu.md#怎样做的)），`wgpu-probe` 64 MiB 对齐写/读 **1,016.4 / 857.4 MiB/s**、16 MiB 非对齐写 **1,147.8 MiB/s** 零错。
3. **真显卡 WebGPU**（Windows Chrome、NVIDIA Blackwell，0.6B `-r 3`）：`pp512` 达同页 8 线程 CPU 的 **12.9×**、`tg128` **1.33×**，对同页 CPU `Mean KLD` **0.00776**（低于 CPU 实现间本底）。
4. **CPU**：Chromium 153 / Firefox 155 8 线程 `tg128`（受内存带宽约束）达原生 **63%–85%**，`pp512`（受算力约束）为原生 AVX-512 的 **8.9%–13.8%**；OPFS `-lm mmap` 加载 0.6B–1.7B 仅 **434–906 ms**。
5. **端到端**：`llama-server` 自带聊天网页与 `/v1/*` 接口在盒内跑通；`network: { fetch: true }` 免网关直下 378.3 MiB 模型 `curl` **15.10 MiB/s**、`llama-cli -hf` 全程 **31.5 s**。

## 1. 构建

```sh
tools/toolchain/run.sh tools/toolchain/build-llama.sh out/llama     # h5box-toolchain:sc3 或更新
node tools/prepare-wasm.mjs out/llama/llama.wasm demo/apps/llama.wasm   # 不加 -O，同其他大体积程序
```

脚本取钉死的源码（llama.cpp 按提交 `git fetch` 并核对，已在该提交的检出直接复用；聊天网页的预编包 `dist.tar.gz`、`dawn-headers`、OpenSSL、Node.js，各按 sha256，对不上即删），之后构建不联网；打 [`patches/llama-wali.patch`](../tools/toolchain/patches/llama-wali.patch)（8 个文件 +31/−18 行），编仅计算的 `libwebgpu.a`（不带 Wayland 的 surface）、OpenSSL 静态库与上游四个工具，再用 [`llama/onebin.cpp`](../tools/toolchain/llama/onebin.cpp) 把四个工具的实现链成一个程序。出 `llama.wasm`、`licenses/`、`versions.txt` 与日志。可重复：`SOURCE_DATE_EPOCH` 取 llama.cpp 提交的时间，源码与构建目录经 `-ffile-prefix-map` 映射成固定名（断言信息带 `__FILE__`）；OpenSSL 会把构建目录、安装前缀与编译参数写进库，故在容器内固定的 `/tmp/openssl-<版本>` 编、`--prefix=/usr/local` 经 `DESTDIR` 安装。12-12 工作站实测：两份干净克隆（第二份源码放在另一路径）各编一次 sha256 均为 `7ec7ad8f…`，链接后 32,212,214 B（30.72 MiB），预处理后 26,092,597 B（**24.88 MiB**，`prepare-wasm` 两次结果相同）、`gzip -9` 7,755,841 B（**7.40 MiB**），167 个导入、无 `fork`/`setjmp`，与摸底一致。

- **聊天网页的许可清单按实际打包生成**：`package.json` 不等于打进包的东西。取源码阶段在 `ui/` 的临时副本里用同一提交的 `ui/apps/chat/package-lock.json` 跑 `npm ci --ignore-scripts`（Node 24 自带 npm 11；npm 10 拒收该锁文件），再以 脚本写的一层配置（上游 vite 配置加 [`llama/vite-licenses.ts`](../tools/toolchain/llama/vite-licenses.ts) 的插件） `vite build`（跳过 `build-pwa-assets`），收集客户端与 service worker 两次构建里所有来自 `node_modules` 的包及其许可原文，写成 `licenses/llama-ui-npm.md`（139 个包）。不用 Vite 自带的 `build.license`：SvelteKit 的 service worker 构建会覆盖客户端那份，只剩 `@sveltejs/kit`。实测在上游 CI 的检出路径编出的 `_app/immutable/**` 与 HF 预编包逐字节相同（Svelte 的 CSS 哈希含绝对路径），故仍嵌 HF 包，自编结果只取许可清单。另拷字体 `OFL.txt`、`@ggml-org/llama-brand` 的 `LICENSE`/`BRAND-USAGE.md`/`css/LICENSE` 与 `vendors/` 下三份许可；`llama.wasm` 链 OpenSSL，`mkrootfs` 随它装 CA 包与 `/etc/ssl/cert.pem`。
- **头文件与 ABI 核对**：`DawnConfig.cmake` 指向 `dawn-headers/include/webgpu_upstream`（不触及 `dawn/webgpu.h`）；`wali-c++ -std=c++20 -H` 核实 `webgpu_cpp.h` 直接包含 sysroot `webgpu.h`（`a1dc7740`），全量 **411** 项 C++ 枚举均符号引用 C 常量（sysroot 仅多 2 个新增 `WGPUFeatureName`），内置 **694** 条 `static_assert` 与 `wgpu-gen.h` `_Static_assert` 全过。仅计算版 `libwebgpu.a` 对 `wgpuInstanceCreateSurface` 写空桩以避开 Wayland。非标准 `ChromiumExperimentalSubgroupMatrix`、`ImplicitDeviceSynchronization` 与 Dawn toggles 不透传（同 `wasi:webgpu` / Emscripten，`ggml-webgpu.cpp` 7 处 Dawn 守卫补 `&& !defined(__wali__)`）。
- **wasm32 4 GiB+ 显存上限截断坑**：上游仅在 `device_get_memory()` 钳制 `maxBufferSize`，而 `buffer_type_get_max_size()`（`maxBufferSize`）、`buffer_memset()`、`set_tensor_n()`（后两处 `maxStorageBufferBindingSize`）将 `uint64_t` 直转 32 位 `size_t`；真显卡回报 `4 GiB`（`0x100000000`）时会截成 `0` 致分块失败或死循环，补丁统一钳制到 `SIZE_MAX & ~size_t(255)`。
- **零 `fork` 与链接约束**：CMake 须关 `-DLLAMA_SUBPROCESS=OFF` 且 `ggml.c` `ggml_print_backtrace()` 的 `fork()` 路径须加 `!defined(__wali__)`，否则拉入 `wali.SYS_fork` 迫使整程序过 Asyncify；链接须带 `-Wl,--max-memory=4294967296`、`-Wl,-z,stack-size=8388608`（否则 `tools/toolchain/wali-cc` 默认 2 GiB 内存上限与 1 MiB 主栈）及 `-Wl,--fatal-warnings`（拦截 `lround` 陷入桩）。
- **其余补丁坑**（[`llama-wali.patch`](../tools/toolchain/patches/llama-wali.patch)）：
  - `vendor/hash/xxhash/xxhash.h`：wasm-simd128 下 `<arm_neon.h>`（Emscripten SIMDe 路径）须加 `&& defined(__EMSCRIPTEN__)`，避免误用 clang 自带 ARM 头文件；`src/models/deepseek41.cpp` 须显式 `std::max<int64_t>`（WALI `int64_t` 为 64 位 `long`，musl `INT64_C(1)` 为 `long long`）。
  - 4 处 `float` 实参 `std::lround` → `std::llround`：临时绕开 sysroot libc++ 对非 `double` 重载直调 `__builtin_lround*` 签出陷入桩的已知缺口（详见 [toolchain.md](toolchain.md#坑)，5 处 `double` 调用不出桩无需改）。
  - 摸底时 `common/http.h` 为 `llama-cli -hf` 忽略 `SIGPIPE` 的那行已删：主干 `32480ac` 起对端有序关闭后首写成功（同 Linux `CLOSE_WAIT`，见 [architecture.md](architecture.md#出站网络)「套接字语义」）。
- **Portal 聊天网页必开 `-DLLAMA_UI_GZIP=OFF`**：默认 `-DLLAMA_UI_GZIP=ON` 将 295 项静态文件预压为 `.gz`，请求不含 `Accept-Encoding: gzip` 时回 `415 Unsupported Media Type`。h5box Portal 侧受三重约束：① 受 Fetch 规范限制，`src/portal/sw.ts` 读不到浏览器的禁止请求头 `Accept-Encoding`；② `src/kernel/net/http.ts` 将 `accept-encoding` 归入 `HOP_HEADERS` 剥离并固定发 `Accept-Encoding: identity`；③ `sw.ts` 剥离 `content-encoding`（且对导航 HTML 还会注入 shim）而不做透明解压。若要支持 gzip，不能只去掉头剥离，还须由 SW/内核主动补发 `Accept-Encoding: gzip` 并用 `DecompressionStream('gzip')` 解压。改为 `-DLLAMA_UI_GZIP=OFF` 既消除 415 又免双重 gzip，`llama.wasm` `gzip -9` 还省 **46.1 KiB**（`.h5img` −21 KiB）。

| 产物（含 OpenSSL 3.5.9 + `LLAMA_UI_GZIP=OFF`，`prepare-wasm` 不加 `-O`） | 链接后 | 预处理后 | `gzip -9` | 循环插桩 | 总导入 / `fork` |
| --- | ---: | ---: | ---: | ---: | ---: |
| 独立 4 工具合计（`cli` 7.33 / `server` 7.30 / `bench` 2.77 / `perplexity` 3.34 MiB gz） | 89.21 MiB | 71.21 MiB | 20.74 MiB | — | 各 167 / 0 |
| **四合一 `llama.wasm`** | **30.72 MiB** | **24.88 MiB** | **7.40 MiB** | 25,354 | **167 / 0** |

四合一节省 **65.1% 预处理 / 64.3% `gzip -9` 体积**；引入 OpenSSL 3.5.9（同 `LLAMA_UI_GZIP=ON`：7.44 vs 无 OpenSSL 四合一 6.48 MiB `gzip -9`）增 **+0.96 MiB**，叠加 `UI_GZIP=OFF` 后净增约 **+0.91 MiB**。

## 2. `libwebgpu` 核对与大块传输吞吐（Chromium 153 SwiftShader）

握手传 `wgslLanguageFeatures` 位图、放行非对齐 `writeBuffer` 指针与 0 字节 `mapAsync` 防护已合入主干（`34ebdf4` / `61fe617`，机制见 [webgpu.md](webgpu.md#怎样做的)、[Future 与等待](webgpu.md#future-与等待)）。其中非对齐 `writeBuffer` 源于 GGUF 权重切片存在非 4 字节对齐偏移且超 32 KiB 走 `DATA_POINTER` 路径：修复前真显卡加载会直接抛 `RingError` 断环，而无头 SwiftShader 因缺 `shader-f16` 回退 CPU 不会触及该路径。修复后经 `wgpu-probe`（`prototypes/llama/run-wgpu-probe-browser.mjs`）在 Chromium 153 SwiftShader 实测：回传 13 项 WGSL 语言特性（核心枚举 1–14 中仅 `fragment_depth` 浏览器未提供，`packed_4x8_integer_dot_product=1`）、`subgroups`（`[4, 4]`）+ DP4A 计算着色器输出 `80 == 80`、0 字节 `MapAsync(Read, 0, 0)` 返回非空指针（`ok=1 ptr_non_null=1`）、`maxBufferSize` / `maxStorageBufferBindingSize` 按 adapter 最大值透传（SwiftShader 1 GiB）；全部传输校验 `match=1`：

| 块大小 | 对齐 `WriteBuffer` | 对齐 `MapAsync` 读回 | 非对齐 `WriteBuffer`（`ptr%4=1`） | 非对齐 `MapAsync` 读回 |
| --- | ---: | ---: | ---: | ---: |
| 1 / 4 / 16 MiB | 354.0 / 796.8 / 1,031.3 MiB/s | 112.0 / 539.1 / 776.7 MiB/s | 410.7 / 819.7 / **1,147.8 MiB/s** | 184.8 / 592.1 / **952.1 MiB/s** |
| 64 MiB | **1,016.4 MiB/s**（62.97 ms） | **857.4 MiB/s**（74.65 ms） | — | — |

修复前对齐 64 MiB 为 1,056.9 / 882.8 MiB/s（零回归）。`ggml-webgpu` 权重上传直走 `WriteBuffer` 读线性内存（无需 `mapAsync` 副本，按 ~1 GiB/s 传 378.3 MiB 0.6B 权重约 <0.4 s），仅 `get_tensor` / logits 读回经 `mapAsync` 副本。

## 3. 正确性对照（`Qwen3-0.6B-Q4_K_M`）

- **逐 token ID 贪心对照**（`llama-server -c 2048 -ngl 0`，`POST /completion` `n_predict=128, temp=0, top_k=1, seed=42`）：盒内 Chromium `-t 1` vs `-t 4` **128/128** 一致，原生 `-t 1` vs `-t 4` **128/128** 一致；原生 vs 盒内默认 **4/128**（第 5 处 `6813` vs `14310`）、相同 `--no-repack -fa off` **15/128**（第 16 处 `279` vs `264`）；而**同一原生二进制**切默认 vs `--no-repack -fa off` 在第 1 个 token 即分叉（`81917 → 4895`，盒内切同选项发生完全相同切换）。短事实提示（`The capital of France is`，`--reasoning off`）原生、Chromium（有无开关）、Firefox 四者输出完全一致（`**Paris**.`）。
- **WikiText-2 KLD（冒烟级：前 4 chunk = 1,020 计分 token，`-c 512 --chunks 4 -t 4`）**：

| 被测端 vs 基线（相同选项） | `Mean PPL(Q)` | `Mean KLD` | `RMS Δp` | `Same top p` | `Cor(ln PPL)` |
| --- | ---: | ---: | ---: | ---: | ---: |
| 原生默认 vs 原生默认（自对照） | `20.1466 ± 2.2099` | `0.00000` | `0.001%` | `100.00%` | — |
| 原生切选项（`--no-repack` / `-fa off` / 同关）vs 原生默认 | `20.1969` / `20.2165` / `20.1327` | `0.01050` / `0.01030` / `0.01059` | `2.496%`–`2.715%` | `94.31%`–`94.90%` | — |
| **盒内 Chromium 默认 vs 原生默认** | `20.2628 ± 2.2249` | **`0.01008 ± 0.00040`** | `2.439%` | **`94.41%`** | `99.40%` |
| **盒内 Chromium `--no-repack -fa off` vs 原生同选项** | `20.2427 ± 2.2192` | **`0.01036 ± 0.00041`** | `2.427%` | **`94.71%`** | `99.38%` |
| **真显卡 WebGPU（`-ngl 99`）vs 同页盒内 CPU（`-ngl 0`，Blackwell Chrome）** | 未记 | **`0.00776 ± 0.00028`** | `2.160%` | **`96.18%`** | `99.39%` |

- **量化本底与测法坑**：① `Q4_K_M` 28 层每层将 F32 激活量化为 `Q8_K`，同一原生二进制切 `--no-repack`/`-fa off` 即有 `Mean KLD 0.0103–0.0106` / `Same top p 94.3%–94.9%` 本底；盒内 CPU KLD 与之持平（`Mean PPL(Q)` 高 +0.58%/+0.55%，原生切选项为 −0.07%–+0.35%），真显卡 WebGPU 低于 CPU 实现间本底（最大 KLD `0.0669`；同页 CPU 基线 `PPL = 20.2628 ± 2.2249` 与工作站 Cr CPU 逐位相同；每 pass CPU 32.4 s / WebGPU 1.6 s；`llama cli` 贪心 128 token 开头 ~8 词相同后分叉、未比 ID）。4 chunk 仅属冒烟级，只能排除明显错误。② **`.kld` 截断偏移坑**：`llama-perplexity` 报告的配对 `Mean ln(PPL(Q)/PPL(base))` 不可直接读——`perplexity.cpp:86` 保存 `.kld` 时将 `min_logit` 截断在 `max_logit - 16`，原生自对照即偏移 `ln(1.01850) = 0.01833`（盒内 Cr 默认报 `0.02408 ± 0.01223`，扣偏移后 `0.00575 ≈ ln 1.0058`；真显卡 WebGPU 报 `0.00596 ± 0.01221`，未单量该基线偏移）。

## 4. 性能、加载、内存上限与存储

### CPU 与真显卡 WebGPU `llama-bench`（`pp512` / `tg128`，OPFS）

CPU 基准按 [webgpu.md](webgpu.md#怎样量的) 在空闲队列（`with-lock.mjs` 独占、原生 `taskset -c 0-15`）跑两遍交换次序（Chromium/Firefox 互换、线程序反转），统一 `-r 5`（每格 `n=10`，均值 ± 标准差 t/s）。全部 46 格两遍均值漂移 `|P1−P2|/max` ≤ 7.4%（41/46 格 < 4%；超 5% 仅 0.6B 4t FF `pp512` 7.1%、0.6B 4t Cr `tg128` 7.4%、原生 4B 4t `pp512` 6.0%）：

| 模型（文件大小） | 线程 | 原生 `pp512` | 盒内 Cr `pp512`（占原生） | 盒内 FF `pp512`（占原生） | 原生 `tg128` | 盒内 Cr `tg128`（占原生） | 盒内 FF `tg128`（占原生） | 峰值线性内存（Cr / FF） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Qwen3-0.6B**（378.3 MiB） | 1 | 194.0 ± 0.7 | 22.2 ± 0.2（11.5%） | 16.6 ± 0.0（8.6%） | 62.9 ± 0.5 | 14.2 ± 0.1（22.5%） | 11.4 ± 0.0（18.0%） | 834.9 / 834.4 MiB |
| | 4 | 684.1 ± 21.5 | 78.1 ± 1.2（11.4%） | 59.9 ± 2.3（8.8%） | 92.5 ± 1.7 | 44.0 ± 1.9（47.6%） | 37.7 ± 1.1（40.8%） | 834.9 / 834.4 MiB |
| | 8 | 1,025.7 ± 26.2 | 141.9 ± 1.7（13.8%） | 106.7 ± 1.1（10.4%） | 89.3 ± 1.2 | **64.8 ± 1.7（72.5%）** | **56.5 ± 1.0（63.3%）** | 834.9 / 834.4 MiB |
| **Llama-3.2-1B**（770.3 MiB） | 4 | 392.8 ± 16.9 | 39.9 ± 0.5（10.2%） | 30.8 ± 0.2（7.8%） | 50.3 ± 0.8 | 25.7 ± 0.5（51.1%） | 20.5 ± 0.2（40.8%） | 1,139.1 / 1,138.5 MiB |
| | 8 | 620.5 ± 20.5 | 72.6 ± 0.8（11.7%） | 56.3 ± 0.5（9.1%） | 48.6 ± 0.4 | **41.1 ± 0.3（84.6%）** | **34.9 ± 0.3（71.8%）** | 1,139.1 / 1,138.5 MiB |
| **Qwen3-1.7B**（1,056.1 MiB） | 4 | 258.3 ± 9.6 | 26.5 ± 0.2（10.3%） | 20.1 ± 0.2（7.8%） | 36.6 ± 0.4 | 18.5 ± 0.4（50.5%） | 14.5 ± 0.3（39.7%） | 1,522.7 / 1,522.2 MiB |
| | 8 | 419.1 ± 12.9 | 48.1 ± 0.5（11.5%） | 37.4 ± 0.3（8.9%） | 34.9 ± 0.2 | **28.9 ± 0.3（82.7%）** | **24.3 ± 0.3（69.6%）** | 1,522.7 / 1,522.2 MiB |
| **Qwen3-4B**（2.33 GiB） | 4 / 8 | 102.3 ± 3.8 / 161.8 ± 4.6 | 12-07 OOM，见下 | 12-07 OOM，见下 | 16.6 ± 0.2 / 15.7 ± 0.1 | — | — | — |

- **真显卡 WebGPU**（Windows Chrome、NVIDIA Blackwell、`Qwen3-0.6B-Q4_K_M` OPFS、同页 `-r 3`，t/s）：WebGPU `-ngl 99 -t 4` **`pp512` 1,899.6 ± 8.8 / `tg128` 73.1 ± 0.5** vs CPU `-t 4` `85.8 ± 0.1` / `44.6 ± 0.5`、CPU `-t 8` `147.4 ± 2.4` / `55.1 ± 4.2`（对 8 线程 CPU **`pp512` 12.9×、`tg128` 1.33×**；对 4 线程 22.1× / 1.64×）。`llama cli` 128 token：WebGPU 预填充 330.5 / 生成 51.9 t/s vs 4 线程 CPU 83.1 / 37.4 t/s；`--list-devices` 报 `WebGPU (2048 MiB, 2048 MiB free)`。工作站无硬件显卡且无 `emsdk`，未测 Emscripten 对照。
- **`llama-cli` 线程与上下文坑**：`llama-bench -t N` 严格起 `N` 线程，但 `llama-cli` 默认 `-tb` 取 `hardware_concurrency` 且内置本地 server 循环（`-t 4` 实测峰 23–31 线程），且 Qwen3 默认 `n_ctx_train=40960` 省略 `-c` 会尝试 >4 GiB KV cache 致 `ggml-alloc` 失败——使用务必显式传 `-tb` 与 `-c`（如 `-t 4 -tb 4 -c 2048`）。

### OPFS 加载、3–4B 内存上限与存储避坑

OPFS 加载（`-p 1 -n 1 --no-warmup -t 4 -v`：`load time`（含启停总耗时）/ 峰值线性内存）；OPFS 经同步 `FileSystemSyncAccessHandle`（`src/kernel/opfs.web.ts`）由 `mm.mmap` 按 1 MiB 块直读进线性内存，无 memfs 第二份副本，`-lm mmap` 吞吐约 **1.1 GiB/s**：

| 模型 | Cr `-lm mmap` | Cr `-lm none` | FF `-lm mmap` | FF `-lm none` |
| --- | ---: | ---: | ---: | ---: |
| Qwen3-0.6B（378.3 MiB） | **434 ms**（568 ms）/ 494.7 MiB | 593 ms（703 ms）/ 424.6 MiB | 501 ms（936 ms）/ 494.1 MiB | 568 ms（990 ms）/ 488.4 MiB |
| Llama-3.2-1B（770.3 MiB） | **595 ms**（720 ms）/ 829.8 MiB | 1,066 ms（1,199 ms）/ 847.6 MiB | 767 ms（1,355 ms）/ 854.5 MiB | 855 ms（1,371 ms）/ 847.0 MiB |
| Qwen3-1.7B（1,056.1 MiB） | **906 ms**（1,024 ms）/ 1,172.4 MiB | 1,316 ms（1,432 ms）/ 1,168.6 MiB | 866 ms（1,285 ms）/ 1,171.9 MiB | 1,149 ms（1,559 ms）/ 1,168.0 MiB |

- **3–4B 内存上限与当前代码状态**：Chromium 153 与 Firefox 155 裸 `WebAssembly.Memory({ shared: true, maximum: 65536 })` 均可 `.grow()` 至 **3,968 MiB**（3.875 GiB）。12-07 测 2.33 GiB `Qwen3-4B` 两路均报 OOM：① `-lm mmap`（峰 51.6 MiB 退出）原因为 `src/kernel/mm.ts` `pageUp` 按位 `&` 在 `>= 2 GiB` 溢出变负——**该行已在主干 `29594bfd` 改为 `Math.ceil(n / PAGE_SIZE) * PAGE_SIZE`（`sys/misc.ts`/`syscalls.ts` 均传 `>>> 0`，`tests/unit/mm.test.ts` 已测超限时 `>= 2 GiB` 长度拒返 `ENOMEM`，未测实际映射成功），但 `29594bfd` 后尚未重测 4B `-lm mmap`**；② `-lm none` 仍触及 32 位 wali-musl `mallocng` 的 `PTRDIFF_MAX`（`2 GiB − 1`）单次分配上限（请求 2,375.91 MiB），`> 2 GiB` 模型推荐上游 `llama-gguf-split --split-max-size 1G` 分片。
- **存储配额、速度与两处避坑**：Cr 153 / FF 155 `navigator.storage.estimate()` 均为 **10.0 GiB**；`dd`（1 MiB 块，256 MiB–1 GiB 含 `ls`/`rm` 折算）Cr memfs 544–575 / OPFS 580–636 MiB/s，FF memfs 883–1,016 / OPFS 646–683 MiB/s（1 GiB 含关闭落盘与删除 349，`dd` 自身 687）；流式落盘 2.33 GiB 4B 至 OPFS 仅 Cr **9.1 s**（262 MiB/s）/ FF **5.6 s**（425 MiB/s）零内存暴涨。**避坑**：① 模型与 `.kld` 绝不放 `memfs`（`/tmp`、`/root`），加载会占 **2× 内存**，应放挂载的 OPFS（`dev.html` 默认 `/mnt/work`，`demo/files.ts`）或宿主目录；② Chromium 无痕上下文（`browser.newContext()`）页面 `fetch().blob()` 装 >1 GiB（1.03 GiB 1.7B）触及 ~1 GiB 内存 Blob 上限（`TypeError: Failed to fetch`），流式写 OPFS 或盒内 `curl`/`llama-cli -hf` 不受此限。
- **盒内直下 Hugging Face**：`huggingface.co` 与其 CDN（`us.aws.cdn.hf.co`）均返回 `Access-Control-Allow-Origin` 与 `Access-Control-Expose-Headers`，开 `network: { fetch: true }` 即免 Wisp 网关与 CORS 代理经 `tlsproxy` 直下；Cr 153 落 OPFS 实测 378.3 MiB 0.6B：`llama-cli -hf`（`LLAMA_CACHE=/mnt/work/llama-cache`）**31.5 s**（含下模型+加载+生成 47.6 t/s，~12.0 MiB/s），`curl -fSL` **25.0 s**（**15.10 MiB/s**，SHA-256 一致）。

## 5. 服务端、回退与真显卡复测要点

- **`llama-server` 端到端**（Cr 153 桌面，`prototypes/llama/test-server-chat.mjs`，截图：[聊天网页](./llama-server-chat.png)、[桌面并排](./llama-api-desktop.png)）：`/health` 200；盒内 `curl` 调 `/v1/models`（34 ms）与 `/v1/chat/completions`（预填充 81.1 / 生成 48.1 t/s）、`python3` `urllib.request` 均通（KV 前缀缓存 `cached_tokens > 0`）；盒内浏览器开 `http://127.0.0.1:8080/` 流式对话正常（78.85 / 29.07 t/s）。自带网页尝试注册 PWA `service-worker.js` 在 Portal 根下返回 404，不影响聊天。
- **无 WebGPU / 无 `shader-f16` 回退**：三种场景（Cr SwiftShader 缺 `shader-f16`、Cr 无 WebGPU 开关、FF 155 Worker 无 `navigator.gpu`；通用 `/dev/gpu` 与无 adapter 报错见 [webgpu.md](webgpu.md#没有-adapter-时)）均干净退回 CPU、`llama-bench --list-devices` 报 `(none)`、`llama-cli` 退 0（含加载 1.77–2.07 s、生成 39.2–47.9 t/s，输出一致）；Firefox 控制台有传统 Wasm EH `try` 弃用提示（`wali-cc -fwasm-exceptions` 默认旧编码，不影响运行）。
- **真显卡复测要点（不碰 `demo/apps`）**：复制 `demo/apps/` 到临时目录加入 `llama.wasm`，用 `tools/mkrootfs.mjs` 另打 `demo/llama.h5img`（已被 `.gitignore` 忽略），开 `dev.html?rootfs=llama.h5img`（`demo/main.ts`，自动挂 OPFS `/mnt/work` 并开 `fetch` 网络），模型与 `.kld`（4 chunk 约 296 MiB）放 `/mnt/work`；用 `llama bench --list-devices` / `-ngl 99` vs `-ngl 0` / `llama perplexity --kl-divergence` 验证，测完删 `demo/llama.h5img` 与 `/mnt/work` 缓存。

## 6. 未解决项

- **WebGPU 解码瓶颈与多卡覆盖**：Blackwell 上 `tg128` 仅快 8 线程 CPU **1.33×**（约 13.7 ms/token），瓶颈未查（疑为每 token 提交与回读往返）；缺 AMD/Intel/核显/多浏览器数据，以及 `> 2 GiB` 模型走 WebGPU 能否加载（`--list-devices` 报 `2048 MiB`）。
- **3–4B 单文件复测**：`mm.ts` `pageUp` 已随 `29594bfd` 修复但尚未重测 4B `-lm mmap`（及端到端验证 `>= 2 GiB` 地址通路）；`-lm none` 仍受 32 位 musl `mallocng` `2 GiB − 1` 单次分配上限约束（需分片）。
- **可选与未测项**：`tools/toolchain/Dockerfile` 修补 sysroot libc++ `std::lround`/`std::lrint` 可省去补丁里 4 处 `float` 绕行（[toolchain.md](toolchain.md#坑)）；Portal 若要支持 gzip 响应须同改 `src/kernel/net/http.ts` 与 `src/portal/sw.ts`（保持 `-DLLAMA_UI_GZIP=OFF` 可跳过）；视觉输入（`libmtmd`）未测。
