# 基准测试套件

同一组工作负载在 6 种运行方式上各跑 N 次取中位数：本机原生、wasmtime、Node 24 的 `node:wasi`、
h5box（Wasm 程序）、h5box ARM64 JIT（`task/arm64-jit` 分支）、sandbox-b（Linux 进 Wasm + aarch64 模拟）。
结果与机器、版本一起写进 `results/<时间>.json`（每次采样）和 `.md`（中位数表）。

| 部分 | 内容 | 跑在哪 |
|---|---|---|
| `kernels` | `c/kernels.c` 8 个计算核（nbody、fannkuch、sha256、trees、mandel、qsort、words、memops），同一份源码编成 x86_64 / aarch64 静态 musl ELF 与 wasm32-wasi，各自计时并输出校验和 | 全部 6 种 |
| `tools` | gzip、xz、zstd、sort、sha256sum、awk、sed、grep 处理 15 MB 数据 | 原生、h5box、JIT、sandbox-b |
| `kernel` | 起进程、fork、管道、读写 256 MiB、建删 2000 个文件、bash/ash 循环 | 同上 |
| `python` | 起解释器、导入常用模块，`py/bench.py` 7 项（nbody、fannkuch、json、regex、words、sqlite、bigint） | 同上 |

`suite.sh` 在各环境的 bash 里自己用 `$EPOCHREALTIME` 计时，不另起计时程序；`run.mjs` 只用宿主侧总时长算启动开销
（`*-overhead` 行 = 整次调用时长 − 各项之和）。sandbox-b 的开销里含 `--input` 固定等待的约 6 秒，不是开机时间。

## 复跑

```bash
ZIG="python3 -m ziglang" bench/build.sh          # 需 zig 0.14+（pip install ziglang）
NODE24=/path/to/node24/bin/node UV=uv bench/prepare.sh   # sandbox-b、两份 CPython 3.14.10、aarch64 用户态，放进 bench/.cache
npm run build                                       # 本仓库；JIT 分支的检出里同样 npm ci && npm run build
NODE24=... WASMTIME=/path/to/wasmtime H5BOX_JIT=/path/to/jit-checkout node bench/run.mjs --reps 3
```

- 选部分或运行方式：`--parts kernels,python`、`--runtimes h5box,arm64`；`--from results/<时间>.json` 只重出汇总表。缺 `H5BOX_JIT` 时跳过 JIT 一列。
- h5box 用跑 `run.mjs` 的 Node（或 `H5BOX_NODE`）；`node:wasi` 一列须 Node 24：Node 22 的 `node:wasi` 跑 `kernels.wasm` 会段错误退出（139）。
- aarch64 程序（Debian 13 的 `/usr/bin`、Alpine 的 BusyBox、CPython）由 `prepare.sh` 从 sandbox-b 自己的镜像里开机拷出，JIT 与 sandbox-b 跑的是同一批二进制。
- 浏览器：本套件目前只在 Node 宿主上跑，浏览器里的数字没有测。
