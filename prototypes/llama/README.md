# llama.cpp（CPU + WebGPU）摸底原型

这里放 llama.cpp（`ggml-org/llama.cpp`，MIT，标签 `b13034`，提交 `04a0341f21138bd25e19bc04ecfd4df38dd0866f`）进盒子的最小原型配方、补丁与验证脚本（长期结论见 [`docs/llama.md`](../../docs/llama.md)）。不接进主构建。

## 目录

- `patches/llama-wali.patch`：对上游 `llama.cpp` 的最小 WALI 补丁（9 个文件，+36/-18 行）：
  - `ggml/src/ggml-webgpu/ggml-webgpu.cpp`：在 7 处上游 `__wasi__` 守卫补 `&& !defined(__wali__)`（跳过 Dawn 专有 toggles 与 `ImplicitDeviceSynchronization`）；修复 wasm32 下 4 GiB+ 显卡 `maxBufferSize` 截断为 32 位 `size_t` 变 0 的问题（钳制到 `SIZE_MAX & ~size_t(255)`）；缺少 `shader-f16` 时打印清晰的回退 CPU 告警。
  - `ggml/src/ggml.c`：`ggml_print_backtrace` 的 `fork()` 路径增加 `!defined(__wali__)` 守卫，保持 0 个 `wali.SYS_fork` 导入。
  - `common/http.h`：`common_http_client()` 忽略 `SIGPIPE`：盒内 `fetch` 网络的 `tlsproxy` 在上游答完后关闭连接（同真服务器处理 `Connection: close`），主干 `32480ac` 之前内核外连 TCP 将对端有序关闭当成连接已断、首次写入即给 `EPIPE` 与 `SIGPIPE`，导致 `llama-cli -hf` 的 `SSL_shutdown` 触发 `SIGPIPE`；`32480ac` 起首次写入成功（同 Linux 的 `CLOSE_WAIT`），这行可删，但没在 `32480ac` 上重测过。
  - `vendor/hash/xxhash/xxhash.h`：仅在 `defined(__EMSCRIPTEN__)` 时对 wasm-simd128 走 `<arm_neon.h>`（SIMDe），避开 clang 资源目录误判。
  - `src/models/deepseek41.cpp`：`std::max<int64_t>` 显式类型，消除 WALI 64 位 `long` 与 `INT64_C(1)`（`long long`）的模板推导冲突。
  - 4 处（4 个文件）`float` 实参的 `std::lround` → `std::llround`（`common/imatrix-loader.cpp`、`src/llama-moe-cache.cpp`、`tools/mtmd/mtmd-helper-gen.cpp`、`tools/server/server-common.cpp`），绕开 sysroot libc++ `<__math/rounding_functions.h>` 对非 `double` 重载直接调用 `__builtin_lround*` 导致的 32/64 位 `long` 签名冲突（`double` 实参选 musl 非模板 `::lround(double)`、不出桩，详见 `docs/toolchain.md`「坑」），通过 `-Wl,--fatal-warnings`。
- `wali-toolchain.cmake`：CMake 交叉编译工具链定义（`wasm32`、`wali-cc`/`wali-c++`/`llvm-ar`）。
- `llama-onebin.cpp`：四合一多入口壳（照 `docs/craft-onebin.md`），按 `argv[0]` 基名（`llama-cli`/`llama-server`/`llama-bench`/`llama-perplexity`）或子命令（`llama cli|server|bench|perplexity`）分发。
- `build-libwebgpu.sh`：在 `h5box-toolchain:sc3` 内将 `tools/toolchain/webgpu/wgpu.c` 与 `gles/ring.c` 编成仅计算静态库 `libwebgpu.a`，并生成指向 `google/dawn` `dawn-headers`（`v20260908.214631`，`94c3c9cc`）`include/webgpu_upstream` 的 `DawnConfig.cmake`。
- `build-openssl.sh`：按 `tools/toolchain/build-python.sh` 配方编 OpenSSL 3.5.9 静态库（`linux-generic32 no-asm no-shared`），供 `llama-cli -hf` 经 HTTPS 直下模型。
- `build-wali.sh`：在 `h5box-toolchain:sc3` 内编译独立 4 工具与四合一 `llama.raw.wasm`（`-O3 -msimd128 -fwasm-exceptions -Wl,--fatal-warnings -Wl,--max-memory=4294967296 -Wl,-z,stack-size=8388608 -DLLAMA_UI_GZIP=OFF`；设置 `OPENSSL_DIR` 时启用 `-DLLAMA_OPENSSL=ON`）。
- `build-native.sh`：在宿主机编原生 x86-64 CPU 对照版（GCC `-O3 -DGGML_NATIVE=ON`）。
- `wgpu-probe.cpp`、`run-wgpu-probe-browser.mjs`：`libwebgpu` / GPU Worker 缺口实测探针（`dawn-headers` ABI、原始 13 项 `wgslLanguageFeatures`、大块对齐与非对齐 `writeBuffer` + `mapAsync` 吞吐、0 字节 `MapAsync` 非空指针断言、DP4A + subgroups 计算着色器）。
- `bench-native.sh`：原生 CPU 精确 128 token ID（`llama-server /completion` `return_tokens: true`）、WikiText-2 `llama-perplexity --save-all-logits` 基线与统一 `-r 5` 两遍交换次序 `llama-bench` 对照脚本。
- `bench-llama.mjs`：在 `h5box-playwright:1.63-all` 里驱动 Chromium 与 Firefox 跑回退验证、精确 128 token ID 与 WikiText-2 `--kl-divergence` 对照、统一 `-r 5` 两遍交换次序 `llama-bench`（1/4/8 线程）、模型体积与内存上限（含 4B 的 `mmap`/`none`）和 memfs/OPFS 存储速度。
- `test-hf-download.mjs`：在 Chromium 经 `network: { fetch: true }` 实测 `llama-cli -hf` 与 `curl -fSL` 直下 Hugging Face GGUF 并校验 SHA-256。
- `test-server-chat.mjs`：在盒内桌面起 `llama-server`，验 `curl` 与 Python 调 `/v1/chat/completions`、盒内浏览器开自带聊天网页聊一轮并截 2 张图。

## 重做方式

1. 准备源码、头文件与评测语料（均不入库）：
   - 检出 `ggml-org/llama.cpp` 标签 `b13034` 并打 `patches/llama-wali.patch`；
   - 下载 `https://github.com/google/dawn/releases/download/v20260908.214631/dawn-headers-94c3c9cc0d5fb2e85aebb370fa8d37b71aa34655.tar.gz` 解压到 `$WORK/dawn-headers`；
   - 下载 WikiText-2 测试集 `https://huggingface.co/datasets/ggml-org/ci/resolve/main/wikitext-2-raw-v1.zip`（CC-BY-SA 3.0），提取 `wikitext-2-raw/wiki.test.raw` 为 `$WORK/models/wikitext-2-test.raw`。
2. 在 `h5box-toolchain:sc3` 容器里挂载仓库到 `/repo`、源码到 `/src`、`dawn-headers` 到 `/dawn`、工作目录到 `/work`，依次运行：
   ```sh
   bash /repo/prototypes/llama/build-libwebgpu.sh
   bash /repo/prototypes/llama/build-openssl.sh
   OPENSSL_DIR=/work/openssl-wali bash /repo/prototypes/llama/build-wali.sh
   # 可选：同时编译 wgpu-probe
   wali-c++ -std=c++20 -O2 -I/dawn/include/webgpu_upstream \
     /repo/prototypes/llama/wgpu-probe.cpp /work/webgpu-lib/libwebgpu.a \
     -o /work/out/wgpu-probe.raw.wasm
   ```
3. 盒外预处理与打摸底镜像（不加 `-O`，同多工具大体积产物）：
   ```sh
   node tools/prepare-wasm.mjs "$WORK/out/wali/llama.raw.wasm" "$WORK/out/wali/llama.wasm"
   node tools/mkrootfs.mjs "$WORK/out/llama-bench.h5img" --apps "$APPS_DIR" \
     --programs busybox,curl,tlsproxy,ca-certificates,python3,foot,fonts-noto-sans-sc,llama
   # wgpu-probe 最小镜像
   node tools/prepare-wasm.mjs "$WORK/out/wgpu-probe.raw.wasm" "$WORK/out/wgpu-probe.wasm"
   node tools/mkrootfs.mjs "$WORK/out/wgpu-probe.h5img" --apps "$PROBE_APPS_DIR" --programs busybox,wgpu-probe
   ```
4. 先跑原生基准与 KLD 基线，再在 `h5box-playwright:1.63-all`（`--init --shm-size=4g`）里跑验证与量数：
   ```sh
   bash prototypes/llama/build-native.sh "$WORK/llama.cpp" "$WORK/build-native" "$WORK/out/native"
   bash prototypes/llama/bench-native.sh "$WORK"
   node /repo/prototypes/llama/run-wgpu-probe-browser.mjs --repo /repo --image /work/out/wgpu-probe.h5img --max-mb 64
   node /repo/prototypes/llama/bench-llama.mjs --repo /repo --image /work/out/llama-bench.h5img \
     --models-dir /work/models --kld-dir /work/out/native-results --mode all --out /work/out/browser-results.json
   node /repo/prototypes/llama/test-hf-download.mjs --repo /repo --image /work/out/llama-bench.h5img \
     --out /work/out/hf-download-results.json
   node /repo/prototypes/llama/test-server-chat.mjs --repo /repo --image /work/out/llama-bench.h5img \
     --models-dir /work/models --shot1 /work/out/llama-server-chat.png --shot2 /work/out/llama-api-desktop.png
   ```
