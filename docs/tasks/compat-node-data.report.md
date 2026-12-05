# 任务报告：Node.js 测试兼容（data 道）

> 分支：`task/compat-node-data`，基线提交：`f3c4712c`
> 范围：`stream`、`zlib`、`crypto`、`webcrypto`、`buffer`、`string-decoder`、`blob`（`test/parallel`，默认参数 2 路、30 s、1 GiB，宿主 Node v22.23.5）
> 阶段状态：小修已完成（批次 1–6，共救回 +64 条）；即将全量复跑 data 道、复核剩余失败、测慢用例与热路径性能、写 `docs/compat/node-data.md` 并跑整套回归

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

## 失败分类（基线 157 条：`.js` 154 + `.mjs` 3）

| 分类 | 计数 | 主要分布与典型用例 |
| --- | --: | --- |
| 运行时缺口（可小修候选） | 79 | blob (1)、buffer (6)、string-decoder (1)、stream (2)、zlib (11，含 4 条死循环超时)、crypto (41)、webcrypto (17) |
| 运行时缺口（大改不做） | 7 | `zlib-params`（pako 无 `deflateParams`）、`crypto-pkcs12` / `crypto.js`（PKCS#12）、`crypto-certificate`（SPKAC）、`crypto-subtle-cross-realm`（vm 跨 realm）、`crypto-key-objects-messageport`、`webcrypto-promise-prototype-pollution.mjs` |
| C 侧（原生库缺算法/能力） | 40 | 经典 DH (12)、DSA (3)、素数 (2)、3DES (2)、多素数 RSA (1)、RSA-OAEP 独立 MGF1 (1)、RSA 513 位 (1)、secp224r1 (1)、KEM (1)、WebCrypto 乙/丙不做项 Ed448/X448/KMAC/Argon2/ML-*/SLH-DSA/AES-OCB (16) |
| 不支持且不打算 | 15 | `--expose-gc` (6)、V8 `%` 内建 (3)、`arrayBufferViewHasBuffer` (1)、`--noconcurrent_recompilation` (1)、FIPS (1)、启动快照 (1)、secure-heap (1)、`--trace-sync-io` (1) |
| 测试宿主 | 14 | 宿主 Node 22 (V8 12.4) 不支持 `using` 声明语法：stream (4) + zlib (10) |
| 测试不适用 | 2 | `process.versions.openssl = '0.0.0-h5box'` 走 OpenSSL 1.1.1 遗留断言：`test-crypto-rsa-dsa.js`、`test-crypto-stream.js` |
| 内核缺口 | 0 | 无 |
| **合计** | **157** | — |

说明：基线里的 4 条超时（均为 `zlib`：`test-zlib-from-concatenated-gzip.js`、`test-zlib-from-gzip-with-trailing-garbage.js`、`test-zlib-reject-garbage-after-end.js`、`test-zlib-type-error.js`）均已确认为 `src/nodejs/bindings/zlib.ts` 多 member gzip `while` 循环未更新局部 `strm` 引用导致的死循环，而非机器负载问题。慢用例（`> 2000 ms`）将在机器空闲时与原生 Node 对照测量倍数。

## 修复进展与体积记录

| 批次 | 提交 | 修复内容 | 救回测试 | `h5box-dist`（改前 → 改后） | `node.jsexe`（改前 → 改后） |
| --- | --- | --- | --: | --- | --- |
| 1 | `579b925d` | `blob` (`revokeObjectURL`)、`buffer` (detached `isAscii`/`isUtf8`/`stringLengthUtf8`、`setDetachKey`/`transfer`、`fill` 负边界)、`string_decoder` (`utf16le` 高位代理+奇数字节)；新增 `nodejs-buffer.test.ts` | +7（blob +1、buffer +5、string-decoder +1） | `4,190,413` → `4,190,413` (+0 B) | `8,282,038` → `8,283,873` (+1,835 B) |
| 2 | `b3094dab` | `zlib`（冻结 `constants` 与 `Z_MAX_CHUNK=Infinity`、修复多成员 gzip 死循环与跨块魔数/`rejectGarbageAfterEnd`、Bad dictionary、`params()`、写入中/未完成帧 `reset()`、真实槽边界校验）；补充 `nodejs-zlib.test.ts` | +12（zlib 65→77，可执行用例 100%） | `4,190,413` → `4,190,413` (+0 B) | `8,283,873` → `8,286,787` (+2,914 B) |
| 3 | `5a821da0` | `crypto` 哈希/XOF/HMAC/cSHAKE（`Hash.copy` 终结后报 `ERR_OSSL_EVP_FINAL_ERROR`、XOF 无 `outputLength` 复制回落默认长度、非 XOF 拒绝不匹配 `outputLength`、`dss1` 别名、WebCrypto `HashJob` cSHAKE 位长折算）；新增 `nodejs-crypto.test.ts` | +5（crypto +3、webcrypto +2） | `4,190,413` → `4,190,315` (-98 B，gzip 抖动，dist 源码无改动) | `8,286,787` → `8,287,486` (+699 B) |
| 4 | `f493ee32` | `crypto` 作业与边界（PBKDF2/HKDF/Scrypt/EC/Named/AES 构造同步校验、异步 `ondone` 首参 `undefined`、`ctsMode`/`xtsStandard` 与短 GCM 标签拒绝、`SecretKeyGenJob` 位长、`KeyObject`/`CryptoKey` 品牌校验、`Mac` 不支持报错、`safeBytes`/`copyBytes`/`ownArrayBuffer`/`subBytes` 规避 detached/属性遮蔽/`Symbol.species`、WebCrypto 结果遮蔽继承 `then`、`async_wrap` 栈容量防原型污染、异步 `CryptoJob` 接 `async_hooks`/`domain`）；补充 `nodejs-crypto.test.ts` | +20（crypto +14、webcrypto +6；另 1 条 `cipheriv-cbc-cts` 由 fail 转为 skip） | `4,190,315` → `4,190,417` (+102 B，gzip 抖动，dist 源码无改动) | `8,287,486` → `8,289,930` (+2,444 B) |
| 5 | `83c60584` | `crypto` 密钥格式与 RSA-PSS（补导 `RSA_PKCS1_PSS_PADDING`/`OPENSSL_EC_*` 修复 WebCrypto RSA-PSS 静默回落 PKCS#1 v1.5、RSA-PSS 默认 `saltLength`/上下限/禁加密与 PKCS1、EC 压缩/混合点解压与 `ECDH('secp256k1')`、SEC1 私钥范围、EC/RSA/OKP JWK 与 raw 类型校验、PKCS#1 公钥不定长 BER 与尾数据、X.509 跳过非字符串名称）；补充 `nodejs-crypto.test.ts` | +10（crypto +8、webcrypto +2） | `4,190,417` → `4,190,401` (-16 B，gzip 抖动，dist 源码无改动) | `8,289,930` → `8,294,943` (+5,013 B) |
| 6 | `554d0658` | `KeyObject`/`CryptoKey`/`X509Certificate` 结构化克隆与跨线程传递（`messaging.ts` 新增 `nativeCloners` WeakMap 保持零自有/原型符号属性，支持 `structuredClone`/`MessageChannel`/`Worker` 及 `markAsUncloneable`）；补充 `nodejs-crypto.test.ts` | +10（crypto +4、webcrypto +6） | `4,190,401` → `4,190,406` (+5 B，gzip 抖动，dist 源码无改动) | `8,294,943` → `8,296,596` (+1,653 B) |

注：`stream` 剩余 2 条候选（`test-stream-compose.js`、`test-stream-pipeline.js`）经核查分别涉及 `host.ts` 微任务/未处理拒绝转发时序与 HTTP/回环客户端请求头冲刷时序（跨 `net` 层），均归入“大改/跨层不做”。

## 工作站日志与结果

- `~/h5box-toolchain/w60-node-data/baseline.json`
- `~/h5box-toolchain/w60-node-data/baseline-mjs.json`
- `~/h5box-toolchain/w60-node-data/baseline.log`
