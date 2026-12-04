# 任务书：Node 自带的测试集对着盒里的 Node 跑，按模块分道补缺口

> 2026-11-27 写；12-05 起余下的 data 道交用户电脑上的 agent，共用的规矩、环境与分支见 [README.md](README.md)“兼容道”
> （大改不做，体积与性能优先）。全部做完，主会话把各道结果并进 [architecture.md](../architecture.md)“Node.js（原型）”的证据表与
> [status.md](../status.md)，删掉这份任务书与 `docs/compat/node-*.md`。

## 背景

- 项目所有者 11-27 定：先做兼容与稳定。接手的只改 TypeScript 一侧（`src/nodejs`、`src/kernel` 等），不重编 C/Rust。
- 已做过（不重做）：`tools/nodejs/run-node-tests.mjs` 跑 v26.13.1（盒里 Node 的版本）的 `test/parallel`；architecture.md 记了
  18 个领域约 80%（1904 个），另有 crypto、tls、https、zlib、wasi、dns、http2、dgram、sqlite 的数与失败原因。
- 没做的：数是几轮前的；默认领域外的（process、os、assert、async-hooks、whatwg、blob 等，以 `ls test/parallel` 为准）
  与 sqlite 以外的 `.mjs` 测试没跑过；“运行时缺口”没逐条修。

## 先读

AGENTS.md、`src/nodejs/AGENTS.md`、architecture.md“Node.js（原型）”、运行器的文件头、[testing.md](../testing.md) 的“命令”与“怎样加测试”。

## 环境

共用的几步（克隆、程序包、`npm run build:node`、盒里出网、回归）见 README“兼容道”。本道另要：

1. `node tools/nodejs/fetch-fixtures.mjs`（夹具）。
2. `node tools/nodejs/run-node-tests.mjs --areas stream,zlib,crypto,webcrypto,buffer,string-decoder,blob --json <盒外>.json`
   （另有 `--filter`、`--verbose`、`SHOW_STDERR=1`；测试取自 `build:node` 下载的同版本源码包）。
3. 集成单文件 `node --test --test-concurrency=1 tests/integration/nodejs-zlib.test.ts`；单元
   `node --import ./src/lite/just-bash-register.ts --test tests/unit/<名>.test.ts`；`npm run typecheck`。浏览器里的步骤（`50-nodejs.mjs` 等）经 `regress.sh` 跑。

## 道（互不相交，一人一道）

| 道 | 领域（`--areas`） | 主要改的地方 |
| --- | --- | --- |
| fs（做完，11-27：[compat/node-fs.md](../compat/node-fs.md)） | fs、path、readline、url | fs 的绑定；内核 `fs/`、`sys/fs` |
| net（做完，11-30：[compat/node-net.md](../compat/node-net.md)） | net、http、https、tls、http2、dgram、dns | 套接字、TLS、http2 的绑定；内核 `net/` |
| proc（做完，11-30：[compat/node-proc.md](../compat/node-proc.md)） | child-process、worker、cluster、process | spawn、worker、管道、信号；内核 `sys/process`、`sys/spawn` |
| data | stream、zlib、crypto、buffer、string-decoder、blob | 流、zlib、crypto 的绑定 |
| misc（做完，11-28：[compat/node-misc.md](../compat/node-misc.md)） | events、util、timers、module、vm、sqlite、wasi 与上面没列的领域 | 其余绑定；`run-node-tests.mjs` 只归这一道改 |

data 道接手时一并看（npm 负载 pm 道审查时对照原生 Node 查出、main 原有）：`crypto` 的 Hash 流结束（`_flush()` 已取过摘要）而 JS 侧
还没 `digest()` 时 `copy()`，原生报 `ERR_OSSL_EVP_FINAL_ERROR`，盒里抛不带 `code` 的错；shake128/256 不带 `outputLength` 的 `copy()`，
原生回到算法的默认长度，盒里沿用原 Hash 的长度。

misc 道交出来的（明细见 [compat/node-misc.md](../compat/node-misc.md) 的剩余失败清单，标“跨道”的）：
- net 道：`test-process-getactiveresources-track-active-handles.js`（`getActiveResourcesInfo()` 列不出 TCP 句柄，同领域另 5 条已过）；
  `test-pipe-stream.js`（AF_UNIX 相对路径绑定得 `EADDRINUSE`，内核）；`test-double-tls-*`、`test-tcp-wrap-connect.js` 等 net/tls 的几条。
- data 道：`test-webcrypto-*` 里属运行时的（密钥克隆与转移、隐藏槽、detached 参数、digest、导入导出 EC），缺算法与生成慢的两类要重编，
  已记进 status.md 的重编汇总。
- fs 道（已做完，留给以后）：`test-fastutf8stream-*` 10 条（`fs.FastUtf8Stream` 的绑定行为、同步写报 `EIO`）。

## 要做的（每道）

1. **基线**：最新 main、默认参数（2 路、30 秒、1 GiB）跑本道全部领域，JSON 放盒外，不入库。
2. **分类**每个失败（计数、举例）：不支持且不打算（`--expose-gc`、`%` 内建、堆快照、inspector 协议、机器码 `.node`）；测试宿主
   （宿主 V8 不认 `using`、`RegExp.escape`）；测试不适用（Windows、要 python3 或 openssl 命令、非 root）；运行时缺口；内核缺口；
   C 侧（原生库没有的算法、llhttp 的构建、BusyBox 的行为）——只记现象、最小复现与判断，交主会话。
3. **修**运行时与内核缺口，一处救回多个测试的先做；先复现，带回归测试。修完复测本道全部领域，前后对照。

## 不做与并行的规矩

- 不做：不改 Node 的 `lib/`；不重编 C 程序、原生库、程序包；不碰别的道的领域。
- 分支、交之前的 rebase 与回归见 README“兼容道”。
- 结果只写 `docs/compat/node-<道>.md`：前后的通过/失败/跳过、分类计数、剩下的每条缺口一行（测试名、原因、归哪类）。
- 回归测试放该模块已有的 `tests/integration/nodejs-<模块>.test.ts`，没有就新建，不往 `nodejs.test.ts` 里堆。

## 验收与交付

- 本道前后的数与分类表；每个修复有回归测试、记了 dist 字节的增减（动到热路径的另记前后的中位数），回归全绿；
  C 侧问题清单（现象、盒里的复现命令、判断）；要大改、没做的清单（现象、根因、要改哪里、估计多大）。
- **提交**：格式照 CLAUDE.md（中文 `type:简短说明`，下面每行 `- 描述`），结果文档与每类修复分开提交。**回报**：前后通过率；
  修了什么、各救回几个测试、dist 各增减多少；交回的 C 侧问题与要大改的；慢的一类与倍数；没查清的与偶发的。

## 规矩

- 许可与隐私：第三方的东西先读许可原文；不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
- 修 Bug 先复现、定位根因，带回归测试；不为过测试而改、跳过或删测试；偶发失败先查测试自己的竞争（AGENTS.md 踩坑）。
