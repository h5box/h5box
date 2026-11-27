# 盒内 C 编译器探索原型（`@yowasp/clang`）

给 [docs/inbox-cc.md](../../docs/inbox-cc.md)（探索结论）做实证演示与量数用。**不接进构建、不进程序包、不提交第三方产物**（`@yowasp/clang` 需自行解包到仓库外临时目录）。

## 文件

| 文件 | 做什么 |
| --- | --- |
| `inbox-cc.mjs` | 在盒里的 `/usr/bin/node` 下跑的最小无 libc C 编译器：用 `@yowasp/clang` 照 `tools/build-programs.mjs` 的参数编 `wasm32-unknown-unknown` 程序，再调 `binaryen`（`prepare-wasm`）加信号检查与 Asyncify，输出 `0755` 的盒内可执行文件（支持单文件和 `--batch` 复用进程） |
| `demo.mjs` | 一键端到端最小演示：起盒挂载 `@yowasp/clang` 与 `node_modules/binaryen`，在盒内把 `tests/programs/{hello,jmp,procs}.c`（可选 `userland/toolbox.c`）编译、预处理并装进 `/usr/bin/inbox-*`，在盒里作为原生 WALI 进程运行并校验输出，再与仓库预编译件（及可选的宿主 `clang`）逐项比对导入、导出、内存、函数表与 `target_features` |
| `probe-target.mjs` | 探测 `@yowasp/clang` 对 `wasm32-unknown-linux-muslwali` 的支持：版本、目标列表、预定义宏、`-###` 驱动行为、对照 `tools/toolchain/check-dl.py` 的 7 项 LLVM 默认值、C++ 异常编码（legacy `try/catch` vs `try_table`）以及包体积拆解 |
| `bench.mjs` | 宿主原生 Node 与盒内 Node 的对比基准：WASI C/C++ 冷热编译、11 文件暖编链，以及可选的 `--asyncify`（对 `demo/apps/*.wasm` 测 `prepare-wasm` 耗时） |

## 准备与运行

先在本树完成依赖与盒内 Node 构建，并把 `@yowasp/clang` 解包到仓库外目录（例如 `/tmp/yowasp-clang`）：

```sh
npm install
# 解开 v0.5.0 程序包到 demo/apps/（见 README.md）
npm run build:node
npm run build

mkdir -p /tmp/yowasp-clang/unpacked
npm pack @yowasp/clang@22.0.0-git20695-13 --pack-destination /tmp/yowasp-clang
tar -xzf /tmp/yowasp-clang/yowasp-clang-22.0.0-git20695-13.tgz -C /tmp/yowasp-clang/unpacked
```

然后按需运行（全部在仓库根目录执行）：

```sh
# 1. 无 sysroot 最小演示（盒内编译 + prepare-wasm + 装进 /usr/bin + 盒内运行 + 逐项比对）
node prototypes/inbox-cc/demo.mjs --clang /tmp/yowasp-clang/unpacked/package
# 加上 74 KB 的 toolbox.c，并与宿主 clang 对照（不改动仓库内产物）
node prototypes/inbox-cc/demo.mjs --clang /tmp/yowasp-clang/unpacked/package \
  --programs hello,jmp,procs,toolbox --compare-host

# 2. 探测 wasm32-unknown-linux-muslwali 目标与 LLVM 22 vs 23 差异
node prototypes/inbox-cc/probe-target.mjs --clang /tmp/yowasp-clang/unpacked/package

# 3. 宿主 vs 盒内基准（加 --asyncify 同测 prepare-wasm）
node prototypes/inbox-cc/bench.mjs --clang /tmp/yowasp-clang/unpacked/package --asyncify
```
