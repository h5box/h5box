# 基准测试套件

同一组工作负载在 5 种运行方式上各跑 N 次取中位数：本机原生、wasmtime、Node 24 的 `node:wasi`、
h5box（Wasm 程序）、h5box ARM64 JIT。
结果与机器、版本一起写进 `results/<时间>.json`（每次采样）和 `.md`（中位数表）。

| 部分 | 内容 | 跑在哪 |
|---|---|---|
| `kernels` | `c/kernels.c` 8 个计算核（nbody、fannkuch、sha256、trees、mandel、qsort、words、memops），同一份源码编成 x86_64 / aarch64 静态 musl ELF 与 wasm32-wasi，各自计时并输出校验和 | 全部 5 种 |
| `tools` | gzip、xz、zstd、sort、sha256sum、awk、sed、grep 处理 15 MB 数据 | 原生、h5box、JIT |
| `kernel` | 起进程、fork、管道、读写 256 MiB、建删 2000 个文件、bash/ash 循环 | 同上 |
| `python` | 起解释器、导入常用模块，`py/bench.py` 7 项（nbody、fannkuch、json、regex、words、sqlite、bigint） | 同上 |

`suite.sh` 在各环境的 bash 里自己用 `$EPOCHREALTIME` 计时，不另起计时程序；`run.mjs` 只用宿主侧总时长算启动开销
（`*-overhead` 行 = 整次调用时长 − 各项之和）。

## 复跑

```bash
ZIG="python3 -m ziglang" bench/build.sh          # 需 zig 0.14+（pip install ziglang）
UV=uv bench/prepare.sh                           # 两份 CPython 3.14.10 与 aarch64 用户态，放进 bench/.cache
npm run build                                    # 本仓库；若对比另一份检出同样 npm ci && npm run build
NODE24=/path/to/node24/bin/node WASMTIME=/path/to/wasmtime H5BOX_JIT=$PWD node bench/run.mjs --reps 3
```

- 选部分或运行方式：`--parts kernels,python`、`--runtimes h5box,arm64`；`--from results/<时间>.json` 只重出汇总表。缺 `H5BOX_JIT` 时跳过 JIT 一列。
- h5box 用跑 `run.mjs` 的 Node（或 `H5BOX_NODE`）；`node:wasi` 一列须 Node 24：Node 22 的 `node:wasi` 跑 `kernels.wasm` 会段错误退出（139）。
- aarch64 用户态与 CPython 均由 `prepare.sh` 下载进 `bench/.cache`（不入库）。每个发行版包都钉死版本并核对 SHA-256（上游镜像换版 404 时会报错并指出 `bench/prepare.sh` 里需更新的行）：
  - Debian 13（trixie）`arm64` 包（`deb.debian.org`）：`bash`（GPL-3.0+）、`coreutils`（GPL-3.0+）、`gzip`（GPL-3.0+）、`xz-utils` 与 `liblzma5`（0BSD / public domain，辅助脚本 GPL-2.0+）、`zstd` 与 `libzstd1`（BSD-3-Clause OR GPL-2.0）、`grep`（GPL-3.0+）、`sed`（GPL-3.0+）、`gawk`（GPL-3.0+，同时复制为 `awk`）、`libc6`（LGPL-2.1+）、`libgcc-s1`（GPL-3.0-or-later WITH GCC-exception-3.1），以及它们动态链接的共享库：`libtinfo6`（MIT/X11）、`libacl1`（LGPL-2.1+）、`libcap2`（BSD-3-Clause OR GPL-2.0）、`libselinux1`（public domain）、`libpcre2-8-0`（BSD-3-Clause）、`libssl3t64`（Apache-2.0）、`zlib1g`（Zlib）、`liblz4-1`（BSD-2-Clause）、`libxxhash0`（BSD-2-Clause）、`libgmp10`（GPL-2.0+ OR LGPL-3.0+）、`libmpfr6`（LGPL-3.0+）、`libreadline8t64`（GPL-3.0+）、`libsigsegv2`（GPL-2.0+）。
  - Alpine Linux `v3.22` `aarch64` 包（`dl-cdn.alpinelinux.org`）：`busybox`（GPL-2.0）、`musl`（MIT，含 `ld-musl-aarch64.so.1`）。
  - CPython 3.14.10（`python-build-standalone`，经 `uv` 0.13+ 拉取 x86_64 与 aarch64 glibc 构建）：PSF-2.0。
- 浏览器与公开 CI 基准：上面的 `bench/run.mjs` 仅跑在 Node 宿主上；面向公开读者、在 GitHub 免费公共跑机上运行的 CI 流水线位于 `bench/ci/`、`bench/site/` 与 `.github/workflows/bench.yml`：主榜在 `ubuntu-24.04` 跑 **Chromium Wasm 路径对照同机原生 Linux**（7 大类 47 项 / 52 指标），另在免费标准 ARM 跑机 `ubuntu-24.04-arm` 并行跑实验性 **ARM64 翻译对照同机原生 ARM64 Linux**（`kernels`/`tools`/`kernel`/`python` 4 类 36 项 + 真实 ARM 宿主 `smp order` 内存序验证，均附 Sigstore 证明；`bench/prepare.sh` 传 `BENCH_PREPARE_ARCH=aarch64` 可只取 aarch64 CPython）。公开看板见 <https://bench.h5box.dev/>，完整口径、复现与验真步骤见 [docs/bench-ci.md](../docs/bench-ci.md)。
- 浏览器侧 ARM64 + Vulkan 与直接 WebGPU 的对比使用 `demo/vulkan-bench.html`（基线见 `results/20261209-1356-vulkan.{json,md}`）。

## Vulkan 传输与计算基准（浏览器）

在构建完 `demo/` 并就位 `demo/apps/arm64-vulkan/` 后，用 `bench/vulkan.mjs` 启动带 COOP/COEP 响应头的静态服务，在真机桌面浏览器（如 Windows Chrome + 独显）复测：

```bash
npm run build                                    # 生成 demo/dist/gpu.vulkan.js 与 demo/dist/vulkan-bench.js
node bench/vulkan.mjs --port 8280                # 核对产物并起服（默认 8280，双栈监听）；打开 http://localhost:8280/vulkan-bench.html
node bench/vulkan.mjs --compare results/<新>.json # 与基线 results/20261209-1356-vulkan.json 生成对比表（校验适配器并忽略失败行比值）
```
