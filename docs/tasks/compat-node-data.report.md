# 任务报告：Node.js 测试兼容（data 道）

> 分支：`task/compat-node-data`，基线提交：`f3c4712c`
> 范围：`stream`、`zlib`、`crypto`、`webcrypto`、`buffer`、`string-decoder`、`blob`（`test/parallel`，默认参数 2 路、30 s、1 GiB，宿主 Node v22.23.5）
> 阶段状态：基线完成（正在进行失败分类与空闲复核）

## 初始产物大小（基线 `f3c4712c`）

- `release/h5box-dist-0.8.0.tar.gz`：`4,190,413` B（65 文件，sha256 `8a09b88061d0fbbd2217f2570a59c382823706188e7777597a766e307cd4eac6`，距 4 MiB 上限余 `3,891` B）
- `demo/apps/node.jsexe`：`8,282,038` B

## 基线通过率

### `.js` 测试（643 条，另有 `TOO_BIG` 2 条：`test-buffer-tostring-4gb.js`、`test-buffer-tostring-rangeerror.js`）

命令：`node tools/nodejs/run-node-tests.mjs --areas stream,zlib,crypto,webcrypto,buffer,string-decoder,blob --json ~/h5box-toolchain/w60-node-data/baseline.json`（用时 156 s）

| 领域 | 通过 | 失败 | 跳过 | 通过率（不含跳过） |
| --- | --: | --: | --: | --: |
| stream | 220 | 8 | 0 | 96.5% |
| zlib | 65 | 24 | 0 | 73.0% |
| crypto | 58 | 84 | 25 | 40.8% |
| webcrypto | 39 | 25 | 15 | 60.9% |
| buffer | 59 | 10 | 3 | 85.5% |
| string-decoder | 3 | 1 | 0 | 75.0% |
| blob | 2 | 2 | 0 | 50.0% |
| **合计（`.js`）** | **446** | **154** | **43** | **74.3%** |

### `.mjs` 测试（10 条）

命令：同上加 `--mjs --filter '\.mjs$'`，输出 `~/h5box-toolchain/w60-node-data/baseline-mjs.json`（用时 4 s）

| 领域 | 通过 | 失败 | 跳过 | 通过率（不含跳过） |
| --- | --: | --: | --: | --: |
| stream (`.mjs`) | 3 | 1 | 0 | 75.0% |
| webcrypto (`.mjs`) | 3 | 2 | 1 | 60.0% |
| **合计（`.mjs`）** | **6** | **3** | **1** | **66.7%** |

### 合并总计（653 条）

- 通过 **452** / 失败 **157** / 跳过 **44**，通过率 **74.2%**（452 / 609）。

## 工作站日志与结果

- `~/h5box-toolchain/w60-node-data/baseline.json`
- `~/h5box-toolchain/w60-node-data/baseline-mjs.json`
- `~/h5box-toolchain/w60-node-data/baseline.log`
