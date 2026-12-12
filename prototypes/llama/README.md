# llama.cpp（CPU + WebGPU）摸底的量数脚本

llama.cpp（`ggml-org/llama.cpp`，MIT，标签 `b13034`，提交 `04a0341f21138bd25e19bc04ecfd4df38dd0866f`）进盒子摸底时的量数与验证脚本（结论见 [`docs/llama.md`](../../docs/llama.md)）。不接进主构建。

## 目录

构建已转正为 `tools/toolchain/build-llama.sh`（补丁 `tools/toolchain/patches/llama-wali.patch`，四合一壳 `tools/toolchain/llama/onebin.cpp`，用法见 [`docs/llama.md`](../../docs/llama.md#1-构建)）。这里只留摸底时的量数与验证脚本：

- `build-native.sh`：在宿主机编原生 x86-64 CPU 对照版（GCC `-O3 -DGGML_NATIVE=ON`）。
- `wgpu-probe.cpp`、`run-wgpu-probe-browser.mjs`：`libwebgpu` / GPU Worker 缺口实测探针（`dawn-headers` ABI、原始 13 项 `wgslLanguageFeatures`、大块对齐与非对齐 `writeBuffer` + `mapAsync` 吞吐、0 字节 `MapAsync` 非空指针断言、DP4A + subgroups 计算着色器）。
- `bench-native.sh`：原生 CPU 精确 128 token ID（`llama-server /completion` `return_tokens: true`）、WikiText-2 `llama-perplexity --save-all-logits` 基线与统一 `-r 5` 两遍交换次序 `llama-bench` 对照脚本。
- `bench-llama.mjs`：在 `h5box-playwright:1.63-all` 里驱动 Chromium 与 Firefox 跑回退验证、精确 128 token ID 与 WikiText-2 `--kl-divergence` 对照、统一 `-r 5` 两遍交换次序 `llama-bench`（1/4/8 线程）、模型体积与内存上限（含 4B 的 `mmap`/`none`）和 memfs/OPFS 存储速度。
- `test-hf-download.mjs`：在 Chromium 经 `network: { fetch: true }` 实测 `llama-cli -hf` 与 `curl -fSL` 直下 Hugging Face GGUF 并校验 SHA-256。
- `test-server-chat.mjs`：在盒内桌面起 `llama-server`，验 `curl` 与 Python 调 `/v1/chat/completions`、盒内浏览器开自带聊天网页聊一轮并截 2 张图。

## 重测

1. 照 `docs/llama.md` 第 1 节编出 `demo/apps/llama.wasm`；评测语料 WikiText-2（`https://huggingface.co/datasets/ggml-org/ci/resolve/main/wikitext-2-raw-v1.zip`，CC-BY-SA 3.0，取 `wikitext-2-raw/wiki.test.raw` 为 `$WORK/models/wikitext-2-test.raw`，不入库）。
2. 打量数镜像（`wgpu-probe` 用 `h5box-toolchain:sc3` 里 `wali-c++ -std=c++20 -O2 -I<dawn-headers>/include/webgpu_upstream wgpu-probe.cpp <libwebgpu.a>` 另编）：
   ```sh
   node tools/mkrootfs.mjs "$WORK/out/llama-bench.h5img" --apps demo/apps \
     --programs busybox,curl,tlsproxy,ca-certificates,python3,foot,fonts-noto-sans-sc,llama
   ```
3. 先跑原生基准与 KLD 基线，再在 `h5box-playwright:1.63-all`（`--init --shm-size=4g`）里跑验证与量数：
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
