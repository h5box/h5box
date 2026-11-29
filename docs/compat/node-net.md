# Node.js 测试兼容结果：net 道（dgram / dns / net / http / https / tls / http2）

> 对应任务书：`docs/tasks/compat-node-tests.md`（net 道）。
> 测试版本：Node.js v26.13.1 `test/parallel`（含 `.js` 与 `--mjs`），默认参数（2 路并行、30 秒超时、1 GiB 堆上限、BusyBox 根文件系统），宿主 Node v22.23.5（V8 12.4）。
> 基线采自 `compat/node-proc` 上完成 `proc` 道评审修订后的提交（`36b0207`，已基于最新 `origin/main` `58dc7ca` 含只读文件租约），复测采自本道全部修复与回归测试完成后（`ecd5eb8`，重编 `node.jsexe` 与 `dist/` 后）。本道无 `TOO_BIG` 跳过项，合计 **1,296** 个测试（`.js` 1,284 个，`.mjs` 12 个）；另全部验证任务书 `misc` 道转交的 **7** 条跨道测试。

## 前后通过率

### 正式 `.js` 测试（`node tools/nodejs/run-node-tests.mjs --areas dgram,dns,net,https,tls,http,http2`）

| 领域 | 改前 通过/失败/跳过 | 改前通过率 | 改后 通过/失败/跳过 | 改后通过率 | 救回 |
| --- | --- | --- | --- | --- | --- |
| dgram | 71 / 4 / 4 | 94.7% | 75 / 0 / 4 | 100.0% | +4 |
| dns | 32 / 0 / 0 | 100.0% | 32 / 0 / 0 | 100.0% | +0 |
| net | 140 / 18 / 1 | 88.6% | 155 / 3 / 1 | 98.1% | +15 |
| https | 57 / 11 / 2 | 83.8% | 61 / 7 / 2 | 89.7% | +4 |
| tls | 117 / 104 / 19 | 52.9% | 180 / 41 / 19 | 81.4% | +63 |
| http | 395 / 19 / 2 | 95.4% | 404 / 10 / 2 | 97.6% | +9 |
| http2 | 265 / 22 / 1 | 92.3% | 277 / 10 / 1 | 96.5% | +12 |
| **合计（`.js`）** | **1,077 / 178 / 29** | **85.8%** | **1,184 / 71 / 29** | **94.3%** | **+107** |

### 补充 `.mjs` 测试（同参数加 `--mjs`）

| 领域 | 改前 通过/失败/跳过 | 改前通过率 | 改后 通过/失败/跳过 | 改后通过率 | 救回 |
| --- | --- | --- | --- | --- | --- |
| dgram (`.mjs`) | 1 / 0 / 0 | 100.0% | 1 / 0 / 0 | 100.0% | 0 |
| dns (`.mjs`) | 0 / 0 / 0 | — | 0 / 0 / 0 | — | 0 |
| net (`.mjs`) | 2 / 0 / 0 | 100.0% | 2 / 0 / 0 | 100.0% | 0 |
| https (`.mjs`) | 0 / 0 / 0 | — | 0 / 0 / 0 | — | 0 |
| tls (`.mjs`) | 2 / 0 / 0 | 100.0% | 2 / 0 / 0 | 100.0% | 0 |
| http (`.mjs`) | 6 / 0 / 0 | 100.0% | 6 / 0 / 0 | 100.0% | 0 |
| http2 (`.mjs`) | 1 / 0 / 0 | 100.0% | 1 / 0 / 0 | 100.0% | 0 |
| **合计（`.mjs`）** | **12 / 0 / 0** | **100.0%** | **12 / 0 / 0** | **100.0%** | **0** |

### 合并总计（`.js` + `.mjs`，共 1,296 个）

| 领域 | 改前 通过/失败/跳过 | 改前通过率 | 改后 通过/失败/跳过 | 改后通过率 | 救回 |
| --- | --- | --- | --- | --- | --- |
| dgram | 72 / 4 / 4 | 94.7% | 76 / 0 / 4 | 100.0% | +4 |
| dns | 32 / 0 / 0 | 100.0% | 32 / 0 / 0 | 100.0% | +0 |
| net | 142 / 18 / 1 | 88.8% | 157 / 3 / 1 | 98.1% | +15 |
| https | 57 / 11 / 2 | 83.8% | 61 / 7 / 2 | 89.7% | +4 |
| tls | 119 / 104 / 19 | 53.4% | 182 / 41 / 19 | 81.6% | +63 |
| http | 401 / 19 / 2 | 95.5% | 410 / 10 / 2 | 97.6% | +9 |
| http2 | 266 / 22 / 1 | 92.4% | 278 / 10 / 1 | 96.5% | +12 |
| **总计** | **1,089 / 178 / 29** | **86.0%** | **1,196 / 71 / 29** | **94.4%** | **+107** |

通过率按实际运行数（不含跳过）计算。改后 **0 回退**（0 个原通过用例转失败，0 个跳过状态变化）。`demo/apps/node.jsexe` 体积由 `36b0207` 的 `8,224,594` B（`8,032 KiB`）在 `68a5bce`/`5627ee5` 增至 `8,247,907` B（`8,055 KiB`，`+23 KiB`），经本轮评审修订后为 `8,257,892` B（`8,064 KiB`，相对 `36b0207` `+32.5 KiB`、相对 `5627ee5` `+9.8 KiB`）；新增的 `js_stream` 绑定登记在 `LAZY_MODULES` 按需加载，常规 JS 进程零额外启动开销与零额外常驻模块。本道（含评审修订）未改动 `src/kernel/` 任何文件。

### 任务书 `misc` 道转交跨道测试（7 / 7 全通过）

| 测试 | 改后结果 | 解决出处 |
| --- | --- | --- |
| `parallel/test-pipe-stream.js` | 通过 | `proc` 道 + `net` 绑定（`Pipe` 路径与 fd 处理） |
| `parallel/test-process-getactiveresources-track-active-handles.js` | 通过 | `proc` 道 `handleWraps` + 活跃句柄追踪 |
| `parallel/test-listen-fd-cluster.js` | 通过 | `proc` 道 IPC 句柄传递与 `cluster` |
| `parallel/test-tcp-wrap-connect.js` | 通过 | `700d970`（`startConnect` 异步错误派发） |
| `parallel/test-double-tls-client.js` | 通过 | `63c1cd5`（`Conn.read()` 单记录读取 + `TLSWrap` 双层切换） |
| `parallel/test-double-tls-server.js` | 通过 | `63c1cd5`（同上） |
| `parallel/test-socket-writes-before-passed-to-tls-socket.js` | 通过 | `63c1cd5`（`hasActiveWriteFromPrevOwner` / `writesIssuedByPrevListenerDone`） |

## 失败分类计数

### 正式 `.js` 测试（改前 178 → 改后 71；`.mjs` 改前改后均为 0 失败）

| 分类 | 改前 | 改后 | 说明 |
| --- | --- | --- | --- |
| 运行时缺口 | 118 | 11 | 救回 107 条（另解决 7/7 跨道测试）；剩余 11 条为：PKCS#12（`pfx`）解析 8 条（`tls` 6 + `https` 2，盒内已有 DER 解析与 PBE/PBES2 原语，可在 TS 侧实现）；`http2` 3 条（`HTTP2PING` 未接 `async_hooks` 1 条、无 libuv 文件线程池导致同进程同步 `open(FIFO, O_WRONLY)` 阻塞 2 条） |
| C 侧 | 21 | 21 | Mbed TLS 4 / `tools/toolchain/node-native/tls.c` 缺失能力或行为差异（19：`https` 2 + `tls` 17）；undici 内嵌 `llhttp-wasm.js` 缺失导出/回调（2：`http` 2），详见下方“C 侧问题清单” |
| 不支持且不打算 | 37 | 37 | Mbed TLS 4 上游已移除的 TLS 1.0/1.1 与静态 RSA / DHE 套件（14：`tls` 12 + `https` 2）；`--expose-gc`（17：`net` 3、`https` 1、`tls` 2、`http` 6、`http2` 5）；V8 `--allow-natives-syntax` `%` 内建（2：`http`）；OpenSSL 后台线程加载根证书日志（2：`tls`）；V8 堆快照 `createHeapSnapshotStream`（1：`http2`）；C++ 原生 `NODE_DEBUG_NATIVE=http2` 日志（1：`http2`） |
| 测试不适用 | 2 | 2 | `test-tls-alert-handling.js`（因 `process.versions.openssl = '0.0.0-h5box'` 走 OpenSSL 1.1.1 遗留断言）；`test-tls-connect-abort-controller.js`（盒内 `localhost` 仅解析出单条 IPv4 地址 `127.0.0.1`、无 `::1`，绕过多地址 `autoSelectFamily` 而在构造器中止用例中实际连上服务端，服务端残留一条未关连接致 `server.close` 超时） |
| 内核缺口 | 0 | 0 | 无 |
| 测试宿主 | 0 | 0 | 无 |

## 本道修复与救回明细

所有 `net` 道提交均叠在 `compat/node-proc` 基线 `36b0207` 之上（不改写 `<= 36b0207`），不碰 `src/kernel/`：

1. **`dgram` 句柄占用校验、异步发送队列与 `uv` 错误常量**（`1d7a474`；`src/nodejs/{uv,loop}.ts`、`src/nodejs/bindings/{stream,udp}.ts`；回归测试：`tests/integration/nodejs-dgram.test.ts`）：
   - `uv.ts` 补齐 `UV_UNKNOWN`、`ECHARSET`、`EFTYPE` 与 `EAI_*` 错误常量；`Loop.hasWatch()` 识别已被监听的描述符，`UDP.open()` 重复绑定同一 fd 返回 `EEXIST`。
   - `UDP` 实现异步发送队列、`getSendQueueSize()`/`getSendQueueCount()` 及 `--test-udp-no-try-send` 选项；`SocketWrap.listen()` 未绑定时自动绑定并支持默认 backlog 511。
   - **救回 4 条**（`dgram` 达 100.0%）：`test-dgram-bind-fd-error.js`、`test-dgram-create-socket-handle-fd.js`、`test-dgram-send-error.js`、`test-dgram-send-queue-info.js`。

2. **`net`/`TCP`/`Pipe` 绑定与定时器 `nextTick` 竞态**（`700d970`；`src/nodejs/{loop,cli}.ts`、`src/nodejs/bindings/stream.ts`、`src/shared/abi.ts`；新建回归测试：`tests/integration/nodejs-net.test.ts`）：
   - `Loop.runTimers()` 在 `invoke()` 排空 `nextTick` 前先回写下一次到期时间，避免回调中新设短定时器被外层回写覆盖。
   - `cli.ts` 补齐 `--network-family-autoselection-attempt-timeout` 默认值 500；`abi.ts` 与 `stream.ts` 实现 `IP_TOS`/`IPV6_TCLASS` 的 `setTypeOfService`/`getTypeOfService`。
   - `StreamWrap` 修复 `onread` 静态缓冲偏移与轮换、`bytesWritten` 派发即计、`finishShutdown` 传入 handle 参数、`startConnect` 失败统一经 `oncomplete` 异步回报；`Pipe` 校验 `sun_path` 长度、`ENOENT` 映射为 `EACCES`、`fchmod`。
   - **救回 11 条 `net` + 1 条跨道**：`test-net-autoselectfamily-attempt-timeout-default-value.js`、`test-net-autoselectfamily.js`、`test-net-better-error-messages-path.js`、`test-net-boundsocket.js`、`test-net-bytes-written-large.js`、`test-net-onread-static-buffer.js`、`test-net-pipe-with-long-path.js`、`test-net-server-listen-path.js`、`test-net-socket-tos.js`、`test-net-throttle.js`、`test-net-write-slow.js`（及跨道 `test-tcp-wrap-connect.js`）。

3. **经 `MessagePort` 跨 Worker 线程转移 TCP 句柄**（`db8da86`，评审修订 `c11d6d5`；`src/nodejs/bindings/{stream,messaging,fs,worker}.ts`、`src/nodejs/index.ts`；回归测试：`tests/integration/nodejs-net.test.ts`）：
   - `TCP` 实现 `detachForTransfer()` 与 `[NATIVE_TRANSFER]`，直接移交并解绑原 `BoundSocket`、`net.Server`、`net.Socket` 的内核 fd（不经 `F_DUPFD_CLOEXEC` 复制）。
   - 评审修订（`c11d6d5`）改为 Node 式两阶段序列化提交（整条消息克隆成功后再解绑原 TCP/`FileHandle` 句柄，克隆失败时原句柄保持可用且零 fd 泄漏），并新增跨线程共享 `FdLedger` 与端口 `FinalizationRegistry`，在端口关闭、GC 回收、已关端口投递、线程退出或被 `Worker.terminate()` 终止时关闭所有未读的已转移 TCP/`FileHandle` 描述符。
   - **救回 4 条**（`net` 达 98.1%，仅余 3 条 `--expose-gc`）：`test-net-boundsocket-transfer-worker.js`、`test-net-server-transfer-worker.js`、`test-net-socket-transfer-worker-http.js`、`test-net-socket-transfer-worker.js`。

4. **`http` 解析器、连接表、Agent 待读守卫与 WebSocket 掩码**（`c825fd6`、`976519d`；`src/nodejs/bindings/{buffer,stream,http_parser}.ts`、`src/nodejs/index.ts`；新建回归测试：`tests/integration/nodejs-http.test.ts`）：
   - `buffer.ts` 实现 `mask()`（支持重叠视图、各类 `ArrayBufferView` 与 SAB）；`stream.ts` 经 `FIONREAD` 实现 `hasPendingRead()`；`index.ts` 为 `report.getReport()` 补齐空 `libuv` 数组。
   - `http_parser.ts`：仅对 `REQUEST` 解析器按头部区段缓存并强制 `maxHeaderPairs`（超限报 `HPE_HEADER_OVERFLOW`，`RESPONSE` 保持 JS 侧截断）；以 `#freedAbort` 干净中止执行中 `free()` 产生的全部 `HPE_CB_*` 错误并保护重入 `execute()` 的 `#current` 与延迟释放；`close()` 改调私有清理防自定义 `free` 递归；区分 pre-request 空闲与 `headersTimeout` 计时；`consume()` 的 `OnStreamRead` 回调后按 `MakeCallback` 排空 `nextTick`。
   - **救回 9 条**（`http` 达 97.6%）：`test-http-agent-free-socket-pending-read.js`、`test-http-agent-reuse-drained-socket-only.js`、`test-http-max-headers-count-overflow.js`、`test-http-parser-freed-during-execute.js`、`test-http-parser-max-header-pairs-cache.js`、`test-http-pause-no-dump.js`、`test-http-server-close-idle-connections-pre-request.js`、`test-http-server-connection-list-when-close-deferred.js`、`test-http-websocket-mask.js`。

5. **按需加载的 `JSStream` 绑定与 HTTP/2 聚合写 / 优雅关闭**（`ce0b4e6`、`ecd5eb8`；`src/nodejs/bindings/{js_stream,http2}.ts`、`src/nodejs/{lazy,loop}.ts`；回归测试：`tests/integration/nodejs-http2.test.ts`）：
   - 新增 `js_stream.ts` 并登记至 `LAZY_MODULES`（常规启动零开销），实现纯 JS 流上的 `StreamBase` 桥接（`JSStreamSocket`、`readStart`/`readStop`/`writeBuffer`/`writev`/`shutdown`/`emitRead`）。
   - `http2.ts` 对多段 `outgoing` 使用 `writev` 聚合下发以保证对齐填充与吞吐；`sendPendingData()` 在 `h2_send` 丢弃 GOAWAY 后滞后帧导致 `outgoing` 为空且 `want() === 0` 时补调 `maybeNotifyGracefulCloseComplete()`，修复并发优雅关闭挂死；`Loop` 在原生 immediate 后排空微任务与 `nextTick`。
   - **救回 15 条**（`http2` +12 达 96.5%；`tls` +2；`https` +1）：`http2` 全部 12 条（`test-http2-backpressure.js`、`test-http2-bidirectional-write-deadlock.js`、`test-http2-client-connection-tunnelling.js`、`test-http2-client-jsstream-destroy.js`、`test-http2-client-proxy-over-http2.js`、`test-http2-generic-streams-sendfile.js`、`test-http2-generic-streams.js`、`test-http2-padding-aligned.js`、`test-http2-perform-server-handshake.js`、`test-http2-sensitive-headers.js`、`test-http2-session-unref.js`、`test-http2-stream-backpressure-unread-peer.js`）、`test-tls-generic-stream.js`、`test-tls-js-stream.js`、`test-https-empty-write-nested-parser-execute.js`。

6. **TLS CA 证书库、生命周期与流控、X.509/CRL/SPKI、会话票据**（`dea1fe1`、`63c1cd5`、`21fc511`、`8a5280c`、`976519d`；`src/nodejs/{cli}.ts`、`src/nodejs/bindings/{tls,x509,udp}.ts`；回归测试：`tests/integration/nodejs-tls.test.ts`）：
   - **CA 库与 CLI**（`dea1fe1`）：`readPemFile` 去重与尾部换行按源区分；`NODE_EXTRA_CA_CERTS` 缺文件时按 OpenSSL 格式告警并在 `addRootCerts()` 触发；`resetRootCertStore` 校验 `DataView`/PEM/ASN.1、去重并在异常时保持原库不变；支持 `NODE_USE_SYSTEM_CA=1`、Worker `execArgv` 中的 `--use-system-ca` 及 `--tls-min-v1.3` + `--tls-max-v1.2` 冲突报错。
   - **TLSWrap 生命周期、流控与安全上下文**（`63c1cd5`、`976519d`）：`SecureContext._external`、密码套件关键词与 `@SECLEVEL` 校验、多身份 `chains` 公钥匹配（防误报 `ERR_OSSL_X509_KEY_VALUES_MISMATCH`）、默认空口令；`Conn.read()` 每次单记录解密（打通嵌套双重 TLS）并仅在 TLS 1.3 客户端首读一次性探测 `NewSessionTicket`；`setMaxSendFragment` 分片、`hasActiveWriteFromPrevOwner`/`writesIssuedByPrevListenerDone`、`onhandshakedone` 早于 `Finished` 发送、`onclienthello`/`oncertcb` 经 `setImmediate` 延后、`wantRead` 背压 + `readClear` `MakeCallback` 排空 `nextTick`、`onread` 静态缓冲偏移轮换与暂停恢复、隐式 `maybeAutoStart`、`ALPNCallback` 同步 `end()` 与 `newSessionDone()`、`keyCertCtx` 与 SNI 回退、`inDrainFlush` 同轮写完成、`renegotiate()` 错误元信息。
   - **证书链、CRL、SPKI 黑名单与规范化 IP**（`21fc511`）：`Context.identity` 按 `ownAnchors` 补齐待发链；`TLSWrap.orderedChain` 去重并按签发链链接 `issuerCert` 与 `getPeerCertificate(true)`，补齐 `getIssuerCert()`；支持 `allowPartialTrustChain`、多条目 CRL PEM 捆绑包严格 DER 校验与吊销检查、`addBlockedSPKIForTesting`/`clearBlockedSPKIsForTesting`；识别非法 SAN GeneralName 标签（legacy 输出 `'DNS:'`，`X509Certificate.subjectAltName` 抛 `ERR_CRYPTO_OPERATION_FAILED`）；`udp.formatIPv6` 规范化 IPv4 映射 IPv6（`::ffff:a.b.c.d`）。
   - **会话票据与复用限制**（`8a5280c`）：`SecureContext.setSessionIdContext()` 记录状态并在服务端 `requestCert` 且无 `sessionIdContext` 时禁用复用；服务端关闭前 `flushTickets()` 先冲出 TLS 1.3 `NewSessionTicket` 再发 `close_notify`；客户端已复用连接跳过 Mbed TLS 4 冗余票据回调；多张 TLS 1.3 票据按条目对齐 `getTLSTicket()`；TLS 1.3 客户端握手完成但票据未到前由 `getSession()` 返回不可复用占位。
   - **救回 64 条（`tls` +61、`https` +3）+ 3 条跨道**：`test-https-agent-session-reuse.js`、`test-https-agent-tls-policy-reuse.js`、`test-https-truncate.js`，以及 `tls` 领域其余 61 条（含 `test-tls-client-resume.js`、`test-tls-ticket*.js`、`test-tls-crl-bundle.js`、`test-tls-spki-blocklist.js`、`test-tls-peer-certificate*.js`、`test-tls-canonical-ip.js` 等，及跨道 `test-double-tls-{client,server}.js`、`test-socket-writes-before-passed-to-tls-socket.js`）。

## C 侧问题清单（需重编原生库或外部构建产物，本道仅记录不重编）

### 1. undici 内嵌 `llhttp-wasm.js` 缺失两项 Node v26 能力（影响 `http` 2 条）

1. **缺少 `llhttp_set_lenient_header_value_relaxed` 导出（`parallel/test-http-header-value-relaxed.js`）**
   - **现象**：初始化 `HTTPParser` 时传入 `LENIENT_HEADER_VALUE_RELAXED` 标志，解析带控制字符（如 `\x0b`）的头部值仍报 `Parse Error: Invalid header value char`（`HPE_INVALID_HEADER_TOKEN`）。
   - **盒内最小复现**：
     ```sh
     /usr/bin/node -e "const { HTTPParser } = require('_http_common'); const p = new HTTPParser(); p.initialize(HTTPParser.REQUEST, {}, 0, 1 << 9); console.log(p.execute(Buffer.from('GET / HTTP/1.1\r\nX: a\x0bb\r\n\r\n'))?.code)"
     ```
     （输出 `HPE_INVALID_HEADER_TOKEN`；原生 Node 返回解析字节数 `27`。）
   - **判断**：`src/nodejs/bindings/http_parser.ts` 复用 Node 源码树 `deps/undici/undici.js` 内嵌的 `llhttp` Wasm 模块，该构建版本未导出 `llhttp_set_lenient_header_value_relaxed`；若需支持，须在原生库或独立 `llhttp.wasm` 中基于 Node v26 的 `deps/llhttp` 编出完整导出。

2. **缺少 `wasm_on_chunk_extension_name`/`wasm_on_chunk_extension_value` 回调（`parallel/test-http-chunk-extensions-limit.js`）**
   - **现象**：超过 16 KiB 的 chunked extension 未触发 `HPE_CR_EXPECTED`/长度上限拒绝。
   - **盒内最小复现**：
     ```sh
     /usr/bin/node -e "const { HTTPParser } = require('_http_common'); const p = new HTTPParser(); p.initialize(HTTPParser.REQUEST, {}); console.log(p.execute(Buffer.from('POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0;' + 'a=1;'.repeat(5000) + '\r\n\r\n')))"
     ```
     （返回总字节数而非 `Parse Error`。）
   - **判断**：同上，undici 内嵌的 `llhttp` Wasm 未编译 chunk extension 回调表项，JS 侧无法获知扩展字节数。

### 2. Mbed TLS 4 与 `tools/toolchain/node-native/tls.c` 能力缺口（影响 `tls` 17 条 + `https` 2 条 = 19 条）

> 注：另有 14 条测试依赖 TLS 1.0/1.1 或静态 RSA / DHE（Mbed TLS 4 上游已移除，归入“不支持且不打算”）；8 条测试依赖 PKCS#12（`pfx`，盒内已有 DER 解析与 PBE/PBES2 原语，可在 TS 侧实现，归入“运行时缺口”）。

1. **未导出密钥日志回调 `keylog`（4 条：`tls` 3 + `https` 1）**
   - 影响：`test-tls-enable-keylog-cli.js`、`test-tls-keylog-sync-write.js`、`test-tls-keylog-tlsv13.js`、`test-https-agent-keylog.js`。
   - **现象**：`--tls-keylog` 或 `socket.on('keylog', ...)` 不触发任何回调，日志为空/不生成文件。
   - **盒内最小复现**：
     ```sh
     /usr/bin/node --tls-keylog=/tmp/k.log -e "const tls=require('tls'),fs=require('fs'); console.log('exists:', fs.existsSync('/tmp/k.log'))"
     ```
   - **判断**：`tls.c` 未通过 `mbedtls_ssl_set_export_keys_cb` 将流量密钥导出到 JS，属较易补齐的 C 侧增强。

2. **未导出 TLS 扩展与连接信息 API（4 条：`tls`）**
   - 影响：`test-tls-exportkeyingmaterial.js`、`test-tls-finished.js`、`test-tls-client-getephemeralkeyinfo.js`、`test-tls-set-sigalgs.js`。
   - **现象**：`exportKeyingMaterial()` 抛 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`；`getFinished()`/`getPeerFinished()` 返回 `undefined`；`getEphemeralKeyInfo()` 返回 `{}`；`setSigalgs()`/`getSharedSigalgs()` 为空桩。
   - **盒内最小复现**：
     ```sh
     /usr/bin/node -e "const tls=require('tls'); const s=new tls.TLSSocket(); console.log(s.getFinished(), s.getEphemeralKeyInfo(), s.getSharedSigalgs())"
     ```
   - **判断**：需在 `tls.c` 中导出 `mbedtls_ssl_export_keying_material`、Finished verify_data、ECDHE 协商曲线及签名算法配置接口。

3. **无 TLS 1.2 重协商与 PSK 预共享密钥（6 条：`tls` 5 + `https` 1）**
   - 影响：重协商 3 条（`test-tls-disable-renegotiation.js`、`test-tls-sni-context-renegotiate.js`、`test-https-client-renegotiation-limit.js`）；PSK 3 条（`test-tls-psk-{circuit,errors,alpn-callback-exception-handling}.js`）。
   - **现象**：`renegotiate()` 始终返回 `ERR_SSL_WRONG_SSL_VERSION`；配置 `pskCallback` 时握手报 `sslv3 alert handshake failure` 或超时。
   - **判断**：`tls.c` 未启用 `MBEDTLS_SSL_RENEGOTIATION` 与 PSK 回调接口；如需补齐须在 `tools/toolchain/node-native/tls.c` 重编。

4. **Mbed TLS 4 握手验证、证书扩展与票据元数据差异（5 条：`tls`）**
   - 影响：`test-tls-client-auth.js`（缺少 `SSL_VERIFY_FAIL_IF_NO_PEER_CERT` 仅在无客户端证书时发 alert 的模式）、`test-tls-name-constraints-cn.js`（Mbed TLS 4 拒识 critical `Name Constraints` `2.5.29.30`）、`test-tls-peer-certificate-encoding.js`（Mbed TLS 4 拒收 EKU 仅含 `clientAuth` 的服务端证书 `agent5-cert.pem`）、`test-tls-client-cert-resumption.js`（TLS 1.3 服务端票据未嵌入对端客户端证书）、`test-tls-resume-servername.js`（服务端票据未绑定 SNI `servername`，且后半段用 PSK）。
   - **判断**：均属 Mbed TLS 4 内部状态机或 `tls.c` 票据打包逻辑差异，需在 C 侧适配（如在 `nt_conn_new` 暴露自定义验证回调或在票据辅助数据中附带 SNI / 客户端证书摘要）。

## 剩余失败清单（逐条，共 71 条，全部为 `.js`）

| 测试 | 原因 | 分类 |
| --- | --- | --- |
| `parallel/test-net-connect-memleak.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-net-write-fully-async-buffer.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-net-write-fully-async-hex-string.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-https-agent-additional-options.js` | 依赖旧版 `TLSv1_method`（Mbed TLS 4 仅支持 TLS 1.2/1.3，`ERR_SSL_NO_PROTOCOLS_AVAILABLE`） | 不支持且不打算 |
| `parallel/test-https-agent-keylog.js` | 依赖 `keylog` 事件（`tls.c` 未导出 Mbed TLS 密钥日志回调） | C 侧 |
| `parallel/test-https-agent-pfx-object-array-reuse.js` | 依赖 PKCS#12（`pfx`，未实现；可用盒内 DER 与 PBE/PBES2 原语在 TS 侧实现） | 运行时缺口 |
| `parallel/test-https-agent-session-eviction.js` | 依赖旧版 `TLSv1_method`（Mbed TLS 4 不支持 TLS 1.0） | 不支持且不打算 |
| `parallel/test-https-client-renegotiation-limit.js` | 依赖 TLS 1.2 重协商（`tls.c` 未实现重协商） | C 侧 |
| `parallel/test-https-pfx.js` | 依赖 PKCS#12（`pfx`，未实现；可在 TS 侧实现） | 运行时缺口 |
| `parallel/test-https-server-connections-checking-leak.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-tls-alert-handling.js` | `process.versions.openssl = '0.0.0-h5box'` 使 `hasOpenSSL(3)` 为 `false`，测试转而断言 OpenSSL 1.1.1 遗留字段 `err.function === 'ssl3_get_record'` | 测试不适用 |
| `parallel/test-tls-cli-max-version-1.2.js` | 测试含 TLS 1.0/1.1 的版本协商矩阵（Mbed TLS 4 仅支持 TLS 1.2/1.3） | 不支持且不打算 |
| `parallel/test-tls-cli-max-version-1.3.js` | 同上，含 TLS 1.0/1.1 版本矩阵 | 不支持且不打算 |
| `parallel/test-tls-cli-min-version-1.0.js` | 依赖 TLS 1.0（Mbed TLS 4 不支持） | 不支持且不打算 |
| `parallel/test-tls-cli-min-version-1.1.js` | 依赖 TLS 1.1（Mbed TLS 4 不支持） | 不支持且不打算 |
| `parallel/test-tls-cli-min-version-1.2.js` | 含 TLS 1.0/1.1 版本矩阵（Mbed TLS 4 不支持） | 不支持且不打算 |
| `parallel/test-tls-cli-min-version-1.3.js` | 含 TLS 1.0/1.1 版本矩阵（Mbed TLS 4 不支持） | 不支持且不打算 |
| `parallel/test-tls-client-auth.js` | 缺少 `SSL_VERIFY_FAIL_IF_NO_PEER_CERT`（空客户端证书须在握手层发 alert，而非由 JS `verifyError` 事后报错） | C 侧 |
| `parallel/test-tls-client-cert-resumption.js` | Mbed TLS 4 的 TLS 1.3 服务端会话票据未嵌入对端客户端证书 | C 侧 |
| `parallel/test-tls-client-getephemeralkeyinfo.js` | `tls.c` 未导出协商 ECDHE 临时密钥信息（`getEphemeralKeyInfo()` 返回 `{}`） | C 侧 |
| `parallel/test-tls-client-mindhsize.js` | 测试 DHE 最小模长（Mbed TLS 4 不含 DHE 密码套件） | 不支持且不打算 |
| `parallel/test-tls-connect-abort-controller.js` | 盒内 `localhost` 仅解析单条 IPv4 地址 `127.0.0.1`（无 `::1`），绕过多地址 `autoSelectFamily` 而在构造器中止用例中实际连上服务端，服务端残留一条未关连接致 `server.close` 超时 | 测试不适用 |
| `parallel/test-tls-connect-memleak.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-tls-disable-renegotiation.js` | 依赖 TLS 1.2 重协商（`tls.c` 未实现） | C 侧 |
| `parallel/test-tls-enable-keylog-cli.js` | 依赖 `--tls-keylog` 写出密钥日志（`tls.c` 未导出 keylog 回调） | C 侧 |
| `parallel/test-tls-env-extra-ca-with-options.js` | 含 PKCS#12（`pfx`）子用例（未实现；可在 TS 侧实现） | 运行时缺口 |
| `parallel/test-tls-exportkeyingmaterial.js` | `tls.c` 未导出 `mbedtls_ssl_export_keying_material` | C 侧 |
| `parallel/test-tls-finished.js` | `tls.c` 未导出 Finished verify_data（`getFinished()`/`getPeerFinished()` 返回 `undefined`） | C 侧 |
| `parallel/test-tls-getcipher.js` | 强制协商静态 RSA 套件 `AES256-SHA256`（Mbed TLS 4 仅支持 ECDHE） | 不支持且不打算 |
| `parallel/test-tls-getprotocol.js` | 测 `TLSv1_method`/`TLSv1_1_method`（Mbed TLS 4 不支持 TLS 1.0/1.1） | 不支持且不打算 |
| `parallel/test-tls-honorcipherorder.js` | 客户端限定静态 RSA 套件 `AES128-GCM-SHA256:AES256-SHA256:AES128-SHA256`（Mbed TLS 4 不支持静态 RSA） | 不支持且不打算 |
| `parallel/test-tls-invalid-pfx.js` | 断言 PKCS#12（`pfx`）解析错误码（未实现；可在 TS 侧实现） | 运行时缺口 |
| `parallel/test-tls-keylog-sync-write.js` | 依赖 `keylog` 事件同步落盘（`tls.c` 未导出 keylog 回调，等待事件超时） | C 侧 |
| `parallel/test-tls-keylog-tlsv13.js` | 依赖 TLS 1.3 `keylog` 事件（`tls.c` 未导出 keylog 回调） | C 侧 |
| `parallel/test-tls-min-max-version.js` | 完整 TLS 1.0–1.3 协议版本矩阵（Mbed TLS 4 不支持 TLS 1.0/1.1） | 不支持且不打算 |
| `parallel/test-tls-multi-key.js` | 前两组多身份 RSA/EC 均通过，第 3 组混用 PKCS#12（`pfx`，未实现；可在 TS 侧实现）报错 | 运行时缺口 |
| `parallel/test-tls-multi-pfx.js` | 依赖 PKCS#12（`pfx`，未实现；可在 TS 侧实现） | 运行时缺口 |
| `parallel/test-tls-name-constraints-cn.js` | Mbed TLS 4 拒识 critical `Name Constraints` 扩展（`2.5.29.30`） | C 侧 |
| `parallel/test-tls-ocsp-callback.js` | 测试夹具使用 PKCS#12（`pfx`，未实现；可在 TS 侧实现）加载服务端证书 | 运行时缺口 |
| `parallel/test-tls-off-thread-cert-loading-system.js` | 断言 OpenSSL 后台线程加载根证书的 stderr 调试日志（盒内同步加载） | 不支持且不打算 |
| `parallel/test-tls-off-thread-cert-loading.js` | 同上，断言 OpenSSL 后台线程加载根证书日志 | 不支持且不打算 |
| `parallel/test-tls-peer-certificate-encoding.js` | Mbed TLS 4 拒收 EKU 仅含 `clientAuth` 的服务端夹具证书 `agent5-cert.pem` | C 侧 |
| `parallel/test-tls-pfx-authorizationerror.js` | 依赖 PKCS#12（`pfx`，未实现；可在 TS 侧实现） | 运行时缺口 |
| `parallel/test-tls-psk-alpn-callback-exception-handling.js` | 依赖 PSK 预共享密钥回调（`tls.c` 未实现 PSK，握手超时） | C 侧 |
| `parallel/test-tls-psk-circuit.js` | 依赖 PSK 预共享密钥（`tls.c` 未实现 PSK） | C 侧 |
| `parallel/test-tls-psk-errors.js` | 依赖 PSK 预共享密钥错误处理（`tls.c` 未实现 PSK） | C 侧 |
| `parallel/test-tls-resume-servername.js` | Mbed TLS 4 服务端票据未绑定 SNI `servername`（且后半段用 PSK） | C 侧 |
| `parallel/test-tls-set-sigalgs.js` | `tls.c` 未导出签名算法设置/查询接口（`setSigalgs`/`getSharedSigalgs`） | C 侧 |
| `parallel/test-tls-sni-context-renegotiate.js` | 依赖 TLS 1.2 重协商（`tls.c` 未实现） | C 侧 |
| `parallel/test-tls-transport-destroy-after-own-gc.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-tls-write-error.js` | 手写 `TestTLSSocket` 仅提供静态 RSA 套件 `TLS_RSA_WITH_AES_256_CBC_SHA`（Mbed TLS 4 拒收静态 RSA 导致未收到服务端证书） | 不支持且不打算 |
| `parallel/test-http-agent-domain-reused-gc.js` | 子进程以 `--expose-gc` 触发 GC 回收验证（盒内不支持 `--expose-gc`） | 不支持且不打算 |
| `parallel/test-http-chunk-extensions-limit.js` | undici 内嵌 `llhttp-wasm.js` 缺少 `wasm_on_chunk_extension_*` 回调，无法计量 chunk extension 字节数 | C 侧 |
| `parallel/test-http-client-leaky-with-double-response.js` | 依赖 `--expose-gc`（`setInterval(global.gc, 300)` 收到 `undefined`） | 不支持且不打算 |
| `parallel/test-http-header-value-relaxed.js` | undici 内嵌 `llhttp-wasm.js` 缺少 `llhttp_set_lenient_header_value_relaxed` 导出 | C 侧 |
| `parallel/test-http-parser-bad-ref.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-http-parser-cached-callbacks.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-http-same-map.js` | 使用 `--allow-natives-syntax` 的 V8 `%` 内建语法（`SyntaxError: Unexpected token '%'`） | 不支持且不打算 |
| `parallel/test-http-server-connections-checking-leak.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-http-server-keepalive-req-gc.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-http-websocket-mask-fast.js` | 使用 `--allow-natives-syntax` 的 V8 `%` 内建语法（`SyntaxError: Unexpected token '%'`） | 不支持且不打算 |
| `parallel/test-http2-createwritereq.js` | 依赖 `--expose-gc`（`process.nextTick(globalThis.gc)` 收到 `undefined`） | 不支持且不打算 |
| `parallel/test-http2-debug.js` | 启动 `test-http2-ping.js` 并断言 C++ 原生 `NODE_DEBUG_NATIVE=http2` 日志格式 | 不支持且不打算 |
| `parallel/test-http2-file-reset-pending-write.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-http2-ping-settings-heapdump.js` | 依赖 V8 堆快照 API（`TypeError: createHeapSnapshotStream is not a function`） | 不支持且不打算 |
| `parallel/test-http2-ping.js` | `http2.ts` 未接入 `HTTP2PING` 的 `async_hooks` `init`/`before`/`after`/`destroy` 回调 | 运行时缺口 |
| `parallel/test-http2-removed-stream-headers-outlive-session.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-http2-respond-file-error-pipe-offset.js` | 无 libuv 文件线程池，同进程内异步 `fs.writeFile(fifo, ...)` 在主线程阻塞于 FIFO 写端打开（超时） | 运行时缺口 |
| `parallel/test-http2-respond-file-with-pipe.js` | 同上，同进程内 `fs.open(fifo, 'w')` 阻塞于 FIFO 写端打开导致读端无法执行（超时） | 运行时缺口 |
| `parallel/test-http2-session-gc-while-write-scheduled.js` | 依赖 V8 `--expose-gc`（`TypeError: globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-http2-write-finishes-after-stream-destroy.js` | 依赖 `--expose-gc`（`process.on('exit', globalThis.gc)` 收到 `undefined`） | 不支持且不打算 |

## 评审修订（接续 `5627ee5`）

独立评审后逐项修清（每项独立提交，均先在父提交跑败回归测试再修复）：

1. **恢复默认密码套件列表优先 ChaCha20**（`6b534a2`）：识别 Node 默认 TLS 1.3 / TLS 1.2 列表时照旧将 ChaCha20 排在首位，用户显式指定非默认套件列表时保序。盒内回环 TLS 下载 16 MiB（7 次中位数）：改前（`5627ee5`，`TLS_AES_256_GCM_SHA384`）`1437.1 ms` `[1375.5–1659.8 ms]`（`11.1 MB/s`），改后（`TLS_CHACHA20_POLY1305_SHA256`）`598.6–632.4 ms` `[498.9–744.1 ms]`（`25.3–26.7 MB/s`，提升约 2.3–2.4×）。
2. **服务端 SNI 上下文 CA 隔离**（`c35a44a`）：SNI 上下文自带 `key`/`cert` 或 `ca` 时不再回退基础上下文 CA（仅在 SNI 上下文既无 `ca` 又无 `key`/`cert`、如仅设 `ciphers` 时保留基础 CA），与真 Node 对齐。
3. **修复部分信任链校验绕过**（`1296fb1`）：`Anchors`/`Context` 按签发者签名补链并校验链顶必须为信任库内的自签锚点，拒收对端伪造自签根绕过 `allowPartialTrustChain: false`。
4. **CRL 签名与 `thisUpdate`/`nextUpdate` 校验**（`23b373f`、`3ad02f7`）：`x509.ts` 提取共用 `verifySigned` 校验 CRL 签名算法一致性与签名、`thisUpdate`/`nextUpdate` 时间窗，`verifyError()` 依次报 `CRL_SIGNATURE_FAILURE` → `CRL_HAS_EXPIRED` → `CRL_NOT_YET_VALID` → `CERT_REVOKED`。
5. **跨线程转移 TCP/`FileHandle` 防描述符泄漏**（`c11d6d5`）：改为两阶段序列化提交（整条消息序列化成功后再解绑原句柄，失败时原句柄保持可用且 0 泄漏），新增共享 `FdLedger` 与端口 `FinalizationRegistry` 回收未读/关闭端口/终止线程的描述符。
6. **加固 HTTP 与 HTTP/2 弱回归测试**（`346a2ee`）：HTTP 补 `req.socket.emit('error')` 在 headers+body 同块场景（在 `976519d^` 上确认失败）；HTTP/2 改为客户端保持打开、服务端先 `sess.close()` 再 `setImmediate(() => sess.origin(...))`（在 `ecd5eb8^` 上确认挂死）。
7. **换 CA 复用 TLS 会话沿用原校验结果**（`876d4fd`）：完整握手阶段即将部分信任链判定写入 `verifyFlags`（`VERIFY_PARTIAL_CHAIN`）随会话封包保存，复用会话时沿用原 `verifyFlags` 并跳过新上下文的部分信任链与 CRL 重检，与真 Node 一致（CRL 的结果不随会话保存，见“已知差异”）。
8. **握手只补一遍信任链**（第二次评审后）：`1296fb1` 起补链逐级验签，且握手时的部分链检查、`verifyError()`、`getPeerCertificate(true)` 各走一遍，盒内回环握手速率降约 40%。现在补全链按连接缓存（收到新链或复用会话时清空），验签结果按两张证书的字节记在有界表里；校验规则不变，回到 `5627ee5` 与主干的噪声之内。
9. **密钥轮换证书**（第二次评审后）：自签发而非自签名的证书不再当作根，补链越过它；只信任它时按部分链拒绝，两向均与 OpenSSL 一致。

## 已知差异与说明

- **复用会话不带 CRL 结果**：在 `rejectUnauthorized: false` 的连接上对被 CRL 吊销的证书建立的会话，复用到严格连接时盒内报已认证，真 Node 报 `CERT_REVOKED`（部分链结果随会话保存，CRL 结果没有）。`https.Agent` 的会话缓存按 `rejectUnauthorized` 区分，常规用法碰不到；服务端方向仍报未认证。
- **同一签发者的多份 CRL**：一份过期、一份有效时真 Node 取有效的那份并放行，盒内逐份检查、报 `CRL_HAS_EXPIRED`；两份都有效、只有一份吊销时真 Node 放行，盒内报 `CERT_REVOKED`。
- **缺某一级的 CRL**：传了 `crl` 但链上某一级没有对应签发者的 CRL 时，真 Node 报 `UNABLE_TO_GET_CRL`，盒内跳过该级。
- **补链时同名候选验签不过**：对端发来的候选签发者验签不过时仍取第一个同名候选；当 `ca` 里同时放了中间证书与一张与其真实签发者同名的自签根时盒内接受，真 Node 报 `CERT_SIGNATURE_FAILURE`。
- **`honorCipherOrder` 与 TLS 1.3**：Mbed TLS 4 的 TLS 1.3 服务端按客户端次序选套件，服务端显式列表加 `honorCipherOrder` 对 TLS 1.3 不生效（TLS 1.2 生效）。
- **终止线程与在途描述符**（推断，未复现）：`Worker.terminate()` 后父线程立即回收并关闭发往该线程、尚未读取的描述符；若被终止线程在宿主真正停下前仍取到该消息，拿到的是已关闭的描述符号。

- **`TLSWrap` 预票据 `getSession()`**：TLS 1.3 客户端在握手刚完成但服务端 `NewSessionTicket` 尚未到达前，`getSession()` 返回 4 字节不可复用占位 `Buffer`（与 OpenSSL 暴露不可复用的初始 `SSL_SESSION` 一致，`openSession()` 会安全忽略它并走完整握手）；票据到达后切换为可复用会话包，已复用连接保持原会话且不再重发 `'session'` 事件。
- **多身份 `key`/`cert` 数组**：`SecureContext` 保留全部 `setCert` 链用于 `setKey` 公钥匹配与配对，但受限于 Mbed TLS 4 `nt_conn_new` 仅接单个自有证书链参数，实际握手时使用最后匹配的一组身份。
- **非 CA 中间证书与畸形 SAN 标签的错误码**：未置 `CA:TRUE` 的中间证书在真 Node 报 `INVALID_PURPOSE`，盒内（Mbed TLS 4）报 `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`；含畸形 SAN 标签的证书在真 Node 报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`，盒内报 `ALTNAME_INVALID`。
- **`http2.ts` `sendPendingData()` 的 `!socket` 分支**：逐路径核查确认 `this.socket` 仅在 `consume()` 之前或 `finishClose(..., socketClosed = true)` 之后为 `null`，后者已置 `CLOSED`（`destroyed === true`，函数入口即返回），不会漏调优雅关闭完成通知。
- **偶发项核验**：本道 1,296 条中最初在 2 路并发下偶发超时的 `parallel/test-http2-origin-set-max-size.mjs` 已定位并修复根因（`ecd5eb8`），修后 2 路并发连续 20/20 次全过（均约 1.28 s）；其余 1,196 条通过项未见偶发失败。
