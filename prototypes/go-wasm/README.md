# Go Wasm 测量原型与脚本

本目录存放 Go 路线图第一步（只量不改产品）所用的 WASI 启动脚本、Wasm 二进制检查工具、Chromium 页面基准脚本与 Go 基准源码（不含任何第三方二进制或构建产物）。结论与数据表见 [`docs/go-wasm.md`](../../docs/go-wasm.md)。

## 文件

- `run-wasi.mjs`：经 `node:wasi`（`preview1`、`returnOnExit: true`）将任意 wasip1 `.wasm` 当命令运行，盒内外共用；支持 `--preopen <path|guest=host>`、`--argv0 <name>`、`--stats`。
- `inspect-wasm.mjs`：解析 `.wasm` 模块二进制结构（导入、导出、内存、全局、函数、数据段、最大 5 个函数、`target_features`、`producers`），并与 `WebAssembly.Module.imports()`/`exports()` 交叉核对；支持 `--json`。
- `chromium-bench.mjs`：在回归浏览器镜像（`h5box-playwright:1.63-all`）中驱动演示页 `dev.html?node=1`，实测 A3 `g`（T1、T2 的 `e` 与 `f`）和 B3（`sha`、`chan`、`walk`）。
- `bench/`：10 个仅用标准库的 Go 基准程序（`hello`、`sha`、`sort`、`flate`、`json`、`alloc`、`chan`、`par`、`walk`、`caps`），每个目录一个 `main` 包。

## 重跑 A 节示例命令

设 `$WASM_PKG` 为装好的 `@typescript/typescript-wasip1-wasm@7.1.1-rc` 目录，`$PROJ` 为目标项目目录：

```bash
# 盒外（Node v22+）
cd "$PROJ"
node --no-warnings /path/to/prototypes/go-wasm/run-wasi.mjs \
  --stats --preopen "$PROJ" --preopen "$WASM_PKG" \
  "$WASM_PKG/lib/tsc.wasm" -b

# 盒内（Node 宿主）
node bin/h5box.mjs --rootfs demo/rootfs.h5img --js-executables \
  --copy "$WASM_PKG:/opt/ts71-wasm" \
  --copy "$PROJ:/work/proj" \
  --copy /path/to/prototypes/go-wasm:/opt/runner \
  sh -c 'cd /work/proj && node --no-warnings /opt/runner/run-wasi.mjs --stats --preopen / /opt/ts71-wasm/lib/tsc.wasm -b'
```

## 重跑 B 节示例命令

设 `$GO` 为官方 `go1.27.4` 可执行文件，`$OUT_BINS` 为编译产物输出目录（位于仓库外）：

```bash
# B2: 编译全部 10 个程序（原生、wasip1 默认、wasip1 -s -w）
cd prototypes/go-wasm/bench
for p in hello sha sort flate json alloc chan par walk caps; do
  "$GO" build -o "$OUT_BINS/native/$p" "./$p"
  GOOS=wasip1 GOARCH=wasm "$GO" build -o "$OUT_BINS/wasm/$p.wasm" "./$p"
  GOOS=wasip1 GOARCH=wasm "$GO" build -ldflags="-s -w" -o "$OUT_BINS/wasm-stripped/$p.wasm" "./$p"
done

# B3: 单项示例（盒外原生 / 盒外 WASI / 盒内 WASI）
GOMAXPROCS=1 "$OUT_BINS/native/sha" -mb 3072
node --no-warnings prototypes/go-wasm/run-wasi.mjs --stats "$OUT_BINS/wasm/sha.wasm" -mb 3072
node bin/h5box.mjs --rootfs demo/rootfs.h5img --js-executables \
  --copy "$OUT_BINS/wasm:/opt/bins" --copy prototypes/go-wasm:/opt/runner \
  sh -c 'node --no-warnings /opt/runner/run-wasi.mjs --stats --preopen / /opt/bins/sha.wasm -mb 3072'

# B4: 检查二进制形状与 prepare-wasm.mjs
node prototypes/go-wasm/inspect-wasm.mjs "$OUT_BINS/wasm/hello.wasm"
node prototypes/go-wasm/inspect-wasm.mjs "$WASM_PKG/lib/tsc.wasm"
node tools/prepare-wasm.mjs "$OUT_BINS/wasm/hello.wasm" /tmp/hello.prep.wasm
node tools/prepare-wasm.mjs "$WASM_PKG/lib/tsc.wasm" /tmp/tsc.prep.wasm

# B5: esbuild 多线程扩展与 esbuild-wasm
for p in 1 2 4 8 16; do
  GOMAXPROCS=$p /path/to/esbuild src/index.ts --bundle --format=esm --outfile=/dev/null
done
node /path/to/esbuild-wasm/bin/esbuild src/index.ts --bundle --format=esm --outfile=/dev/null
```

## 重跑 Chromium 页面实测命令

设 `$MEASURE` 包含 `workloads/{t1,t2}`、`pkgs/{ts71,ts60,ts71-wasm}`、`bins/wasm/{sha,chan,walk}.wasm`、`walktree/` 与 `b3-scales.json`，`$REPO` 为已 `npm run build:node && npm run build` 的仓库检出：

```bash
docker run --rm --name h5box-w67-chromium --cpuset-cpus 0-15 --user "$(id -u):$(id -g)" \
  -e HOME=/tmp --shm-size 4g --tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777 \
  -v "$REPO:/work:ro" -v "$MEASURE:/measure" -w /work \
  h5box-playwright:1.63-all \
  node /work/prototypes/go-wasm/chromium-bench.mjs --measure-dir /measure --out /measure/out
```
