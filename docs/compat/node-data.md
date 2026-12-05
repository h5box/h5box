# Node.js 测试兼容结果：data 道（`stream`、`zlib`、`crypto`、`webcrypto`、`buffer`、`string-decoder`、`blob`）

> 对应任务书：`docs/tasks/compat-node-tests.md`（data 道）与 `docs/tasks/README.md`“兼容道”规矩。
> 测试版本：Node.js v26.13.1 `test/parallel`（含 `.js` 与 `.mjs`），默认参数（2 路并行、30 s 超时、1 GiB 堆上限、BusyBox 根文件系统），宿主 Node v22.23.5（V8 12.4）。
> 基线提交：`f3c4712c`（后变基至 `main` `4ea2e6d`）；小修提交（变基后）：`1a731491`、`31062ae7`、`77641f42`、`f25d3929`、`219cbf02`、`2d0afc32`、`1dfb5649`；另有一批审查修正（见“审查修正”）。
> 原则：大改不做，体积与性能优先；所有修复均留在 `src/nodejs/`（`h5box-dist` 源码零改动），未改 Node 的 `lib/`，未重编 C/Rust 原生库；WebCrypto 乙/丙档（12-01 已定不做）未引入。

## 前后通过率

### `.js` 测试（643 条，另有 `TOO_BIG` 2 条：`test-buffer-tostring-4gb.js`、`test-buffer-tostring-rangeerror.js`）

| 领域 | 改前 通过/失败/跳过 | 改前通过率 | 改后 通过/失败/跳过 | 改后通过率 | 净增通过 |
| --- | --- | --: | --- | --: | --: |
| stream | 220 / 8 / 0 | 96.5% | 220 / 8 / 0 | 96.5% | +0 |
| zlib | 65 / 24 / 0 | 73.0% | 77 / 12 / 0 | 86.5% | +12 |
| crypto | 58 / 84 / 25 | 40.8% | 87 / 54 / 26 | 61.7% | +29 |
| webcrypto | 39 / 25 / 15 | 60.9% | 55 / 9 / 15 | 85.9% | +16 |
| buffer | 59 / 10 / 3 | 85.5% | 64 / 5 / 3 | 92.8% | +5 |
| string-decoder | 3 / 1 / 0 | 75.0% | 4 / 0 / 0 | 100.0% | +1 |
| blob | 2 / 2 / 0 | 50.0% | 3 / 1 / 0 | 75.0% | +1 |
| **合计（`.js`）** | **446 / 154 / 43** | **74.3%** | **510 / 89 / 44** | **85.1%** | **+64** |

### `.mjs` 测试（10 条）

| 领域 | 改前 通过/失败/跳过 | 改前通过率 | 改后 通过/失败/跳过 | 改后通过率 | 净增通过 |
| --- | --- | --: | --- | --: | --: |
| stream (`.mjs`) | 3 / 1 / 0 | 75.0% | 3 / 1 / 0 | 75.0% | +0 |
| webcrypto (`.mjs`) | 3 / 2 / 1 | 60.0% | 3 / 2 / 1 | 60.0% | +0 |
| **合计（`.mjs`）** | **6 / 3 / 1** | **66.7%** | **6 / 3 / 1** | **66.7%** | **+0** |

### 合并总计（653 条）

- 改前：**452 / 157 / 44**（74.2%），总耗时 156 s（含 4 条 `zlib` 死循环超时）。
- 改后：**516 / 92 / 45**（84.9%，净增 **+64** 条通过，另有 `test-crypto-cipheriv-cbc-cts.js` 由 fail 转为 skip，**0 条回退**），总耗时 83 s（`.js` 79 s + `.mjs` 4 s）。
- 其中 `string-decoder` 100%，`blob`、`zlib` 除 `--expose-gc` 与宿主 `using` 语法外 100%，`webcrypto` `.js` 除 12-01 已定不做的乙/丙档算法外 100%。
- 审查修正后（`--jobs 1`）重跑 `zlib`、`buffer`、`string-decoder`、`blob`、`crypto`、`webcrypto` 的 `.js`，逐文件结果与修正前相同；`worker` 及 `messagechannel`/`messageport`/`structuredClone`/`v8-serdes` 等消息相关测试逐文件对比见“审查修正”；`stream` 与 `.mjs` 未重跑。

## 修复汇总、回归测试与体积/性能影响

### 小修批次

| 批次 | 提交 | 涉及文件 | 修复要点 | 救回条数 | 回归测试 | `h5box-dist` 增量 | `node.jsexe` 增量 |
| --- | --- | --- | --- | --: | --- | --: | --: |
| 1 | `1a731491` | `bindings/blob.ts`、`bindings/buffer.ts`、`bootstrap.ts` | `URL.revokeObjectURL` 剥 `blob:nodedata:` 前缀；`safeBytes`/`isDetached` 走缓存槽读取并处理 detached 缓冲区；`stringLengthUtf8` 支持 UTF-8/SAB/detached；`setDetachKey`/`markUntransferable` 拦 `ArrayBuffer.prototype.transfer`；`fill` 负边界报 `ERR_OUT_OF_RANGE`；`string_decoder` UTF-16LE 高位代理+奇数字节 | +7 | `tests/integration/nodejs-buffer.test.ts` | +0 B | +1,835 B |
| 2 | `31062ae7` | `bindings/index.ts`、`bindings/nativezlib.ts`、`bindings/zlib.ts` | 冻结 `zlib.constants` 并补 `Z_MAX_CHUNK=Infinity`；修多成员 gzip `while` 循环未更新局部 `strm` 的死循环（救回 4 条超时）与 `rejectGarbageAfterEnd`；`inflateSetDictionary` 报 `Bad dictionary`；`params()` 更新 pako 压缩等级/策略（多成员与 `params()` 的最终写法见“审查”行）；`writing`/`closeAfterWrite` 保护与未完成帧 `reset()` 报 `ERR_ZLIB_INCOMPLETE_FRAME`；真实槽边界检查 | +12 | `tests/integration/nodejs-zlib.test.ts` | +0 B | +2,914 B |
| 3 | `77641f42` | `bindings/crypto.ts` | `Hash.copy` 终结后报 `ERR_OSSL_EVP_FINAL_ERROR`；XOF（`shake128`/`shake256`）无 `outputLength` 复制回落默认长度（16/32）；非 XOF 拒绝不匹配 `outputLength`；补 `dss1=sha1` 别名；WebCrypto `HashJob` 对 cSHAKE 按位长折算字节 | +5 | `tests/integration/nodejs-crypto.test.ts` | +0 B（-98 B gzip 抖动） | +699 B |
| 4 | `f25d3929` | `bindings/core.ts`、`bindings/buffer.ts`、`bindings/crypto.ts` | PBKDF2/HKDF/Scrypt/EC/Named/AES 作业构造期同步校验；异步 `ondone` 成功首参改传 `undefined`；`CipherBase` 拒 `ctsMode`/`xtsStandard` 与未指定 `authTagLength` 的短 GCM 标签；`SecretKeyGenJob` 区分 Node 向下取整与 WebCrypto 向上取整清零尾位；`KeyObject`/`CryptoKey` 品牌校验；`Mac` 报 `ERR_CRYPTO_MAC_NOT_SUPPORTED`；统一走 `safeBytes`/`copyBytes`/`ownArrayBuffer`/`subBytes` 规避 detached、属性遮蔽与 `Symbol.species`；WebCrypto 结果遮蔽继承 `then`；`async_wrap` 栈容量用闭包防污染；异步 `CryptoJob` 接入 `async_hooks`/`domain` | +20（+1 fail→skip） | `tests/integration/nodejs-crypto.test.ts` | +0 B（+4 B vs 基线 gzip 抖动） | +2,444 B |
| 5 | `219cbf02`、`1dfb5649` | `bindings/keys.ts`、`bindings/asym.ts`、`bindings/x509.ts`、`bindings/crypto.ts` | 补导 `RSA_PKCS1_PSS_PADDING` 与 `OPENSSL_EC_*` 常量（修复 WebCrypto RSA-PSS 静默回退 PKCS#1 v1.5 的真实缺陷）；补 RSA-PSS 默认 `saltLength`、上下限、禁加密与禁 PKCS1 填充；新增 EC 点规范化（支持压缩 02/03、混合 06/07 与曲线校验），修 `ECDH('secp256k1')`、`ECDH.convertKey` 与压缩 SPKI/SEC1 范围校验；补 EC/RSA/OKP JWK 与 raw 密钥类型校验（无原生库单元测试跳过 `d*G` 核对）；PKCS#1 RSA 公钥支持不定长 BER 与尾数据；X.509 名称解析跳过非字符串 ASN.1 节点 | +10 | `tests/integration/nodejs-crypto.test.ts`、`tests/unit/nodejs-tls.test.ts` | +0 B（-12 B vs 基线 gzip 抖动） | +5,077 B |
| 6 | `2d0afc32` | `bindings/messaging.ts`、`bindings/keys.ts`、`bindings/x509.ts`、`bindings/crypto.ts` | `messaging.ts` 新增 `nativeCloners` WeakMap，在保持零自有属性与零原型符号的前提下支持 `KeyObject`/`CryptoKey`/`X509Certificate` 的 `structuredClone`、`MessageChannel`、`Worker` 跨线程克隆与 `markAsUncloneable` | +10 | `tests/integration/nodejs-crypto.test.ts` | +0 B（-7 B vs 基线 gzip 抖动） | +1,653 B |
| 审查 | 见“审查修正” | `bindings/zlib.ts`、`bindings/nativezlib.ts`、`bindings/buffer.ts`、`bindings/crypto.ts`、`bindings/native.ts`、`bootstrap.ts` | `params()` 离开 level 0 时清哈希表（原先输出静默损坏），对 gzip 照 `SetParams` 不生效；多成员 gzip 照 `node_zlib.cc`：成员后非零字节即开新成员，垃圾报 `Z_DATA_ERROR`/`Z_BUF_ERROR`（原先静默吞掉），删去魔数拆分状态；`isUtf8`/短输入 `isAscii`/`update()`/zlib 每块不再新建视图；Brotli/zstd 拷入原生库改用不经 `Symbol.species` 的视图，`Lib.put` 与 `CipherOp.update` 按内部槽长度分配；`reset()`、`fill` 报错文案照 Node | +0 | `tests/integration/nodejs-zlib.test.ts`（+2 条） | 未重测（改动只在 `src/nodejs/`） | -830 B |
| **合计** | — | 全部在 `src/nodejs/` | — | **+64** | 3 个集成测试 + 1 个单元测试 | **+0 B 源码**（变基前 `4,190,413` → `4,190,406` B；变基至 `29a180ea` 后 `2,111,352` B） | **+13,792 B**（本机：`8,282,056` → `8,295,848` B，+0.17%；审查前 `8,296,678` B） |

### 审查修正

- **`params()` 数据损坏**：pako 的 `deflate_stored` 在 level 0 时累加 `s.matches`，zlib 的 `deflateParams` 离开 level 0 时要清哈希表，原写法没清，之后的块引用过期位置；deflate 解压时报错（`incorrect data check` 或 `unexpected end of file`），raw deflate 无校验和、可能静默解出错数据。现在清表（`matches == 1` 时 zlib 用 `slide_hash`，这里也清表：输出合法，下一块压缩率可能略差）。Node 的 `SetParams` 只处理 deflate 与 raw deflate，gzip 照此不生效。
- **多成员 gzip**：照 `node_zlib.cc` 的循环，成员后只要下一字节非零就重置再解，`'xyz'`、`1f 00 01 02` 报 `Z_DATA_ERROR`，单个 `1f` 报 `Z_BUF_ERROR unexpected end of file`；零填充照旧结束。
- **热路径**：`isUtf8` 直接交给 `TextDecoder`（读内部槽，不经被遮蔽的 getter），只有引擎拒收共享内存时才复制；`isAscii` 对 256 B 以下的 Uint8Array 按内部槽长度原地遍历，更长的照旧建新视图并以视图自身 `length` 为界（V8 才消去逐字节越界检查，比按 getter 长度遍历 Buffer 快约 20%）；zlib/Brotli/zstd 每块用 `checkedBytes()`（Uint8Array 原样，长度取内部槽）。
- **原生库拷贝**：Brotli/zstd 拷入原生库改用 `subBytes()`（原先 `subarray()` 走 `Symbol.species`，可被换成更长的数组写出分配区）；`Lib.put()` 与 `CipherOp.update()` 按内部槽长度分配与传长。
- **取舍**：`Hash`/`Hmac`/`Sign`/`Cipher` 的 `update()` 对 Uint8Array 不再新建视图（与 `main` 相同）。Cipher 长度取内部槽，不受遮蔽影响；JavaScript 哈希（`@noble/hashes`）读的是对象自己的 `length`/`buffer`，自有属性遮蔽了这些的 Buffer 会算出与真 Node 不同的摘要（`main` 亦然，Node 自带测试不覆盖）；要保住这一点，代价是 64 B 小块 `hash.update` 慢约 8–12%。
- **回归测试**：`tests/integration/nodejs-zlib.test.ts` 新增两条（`params()` 0→9→0→6 的 deflate/raw 与输入逐字节比对；成员后三种垃圾与原生 Node 同错），修正前失败、修正后通过。

### 热路径性能对照

盒内计时：`main`（`4ea2e6d`）、分支（审查前）、审查修正后三个构建轮换先后交替 12 轮，每轮新开盒、盒内取 5 次最好值，表中为 12 轮中位数（ms）；`main` 同一构建再测一列作对照，显示噪声（±2–4%）。4 核，计时期间 load1 1.0–1.8（同机另有任务）。

| 基准项 | `main` | 分支 | 修正后 | 修正后 vs `main` | 对照 |
| --- | --: | --: | --: | --: | --: |
| `buffer_ops`（64 KB `byteLength`/`isUtf8`/`isAscii`/`fill` ×400） | 240.75 | 73.99 | 84.90 | **-64.7%** | -0.0% |
| `isUtf8` 11 B ×200k | 18.39 | 28.30 | 18.09 | -1.6% | +3.9% |
| `isUtf8` 64 KB ×400 | 3.09 | 3.18 | 3.08 | -0.3% | +0.6% |
| `isAscii` 11 B ×200k | 16.47 | 8.71 | 3.10 | **-81.2%** | +0.3% |
| `isAscii` 64 KB ×400 | 159.57 | 19.21 | 19.25 | **-87.9%** | +0.1% |
| `cipher.update` 64 B ×200k（`aes-128-ctr`） | 275.73 | 284.05 | 283.48 | +2.8% | -2.0% |
| `hash.update` 64 B ×200k（`sha256`） | 79.44 | 85.64 | 77.83 | -2.0% | +0.3% |
| `hmac.update` 64 B ×200k（`sha256`） | 80.92 | 88.99 | 79.37 | -1.9% | +0.2% |
| `gunzipSync` 280 KB 文本，`chunkSize` 512 ×40 | 88.15 | 88.08 | 85.04 | -3.5% | -2.0% |
| `brotliDecompressSync` 同上 ×40 | 32.70 | 36.07 | 34.58 | +5.7% | -0.6% |

- `cipher.update`：四次独立计时为 -0.8%、-0.2%、+2.4%、+2.8%，落在对照噪声内；每次调用多两次内部槽长度读取（约 1%），换来 `Lib.put` 不按被遮蔽的 `length` 少分配。
- `brotliDecompressSync`：分支 +7%～+12%，修正后 +2%～+6%；只跑两项 zlib 时 +2.0%，去掉 `checkedBytes()` 边界检查的对照构建 +3.3%，余量不在每块调用路径上，未定位。
- `buffer_ops` 比分支慢：分项单测与分支持平或更快，合在一个循环里 V8 内联走向不同；`isUtf8` 改走 `TextDecoder` 后小输入比分支快 36%。

### 慢用例（空闲单跑 > 2000 ms 或较原生 Node 慢 5× 以上）

| 测试 | 盒内单跑耗时 | 原生 Node v22.23.5 | 倍数 | 原因 |
| --- | --: | --: | --: | --- |
| `parallel/test-buffer-write-utf8-two-byte.js` | 1,139 ms | 126 ms | **9.0×** | 纯 JS UTF-8 编码循环对比原生 simdutf/C++ |
| `parallel/test-webcrypto-digest-turboshake-rfc.js` | 8,974 ms | N/A（Node 22 无 TurboSHAKE） | — | 纯 JS `@noble/hashes` 计算多 MB RFC 9861 向量 |
| `parallel/test-stream-finished.js` | 6,116 ms | N/A（Node 22 行为差异） | — | 用例自身包含多组定时器与关闭等待 |
| `parallel/test-crypto-scrypt.js` | 4,574 ms | N/A（Node 22 断言差异；原生 C scrypt 约 40 ms） | **>50×** | 纯 JS `@noble/hashes/scrypt` 执行 `N=16384,r=8` 与 `N=1024,p=16,r=8` |
| `parallel/test-stream-readable-to-web.mjs` | 2,230 ms | 2,102 ms | 1.1× | 定时等待主导，与原生基本一致 |

## 剩余失败分类汇总（92 条：`.js` 89 + `.mjs` 3）

| 分类 | 计数 | 占比 | 说明 |
| --- | --: | --: | --- |
| C 侧（原生库缺算法/能力） | 27 | 29.3% | 经典 DH (13)、DSA (3)、素数 (2)、3DES/旧密码 (2)、多素数 RSA (1)、RSA-OAEP 独立 MGF1 (1)、RSA 513 位 (1)、`secp224r1` (1)、KEM (1)、Mbed TLS X.509 握手拒非字符串 CN (1)、`async-sign-verify` DSA/Ed448 (1) |
| C 侧（WebCrypto 乙/丙不做项，12-01 已定） | 20 | 21.7% | Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC、Argon2（含全部 9 条剩余 `webcrypto` `.js` 失败与 11 条 `crypto` 失败） |
| 不支持且不打算 | 15 | 16.3% | `--expose-gc` (6)、V8 `%` 内建 (3)、`arrayBufferViewHasBuffer` (1)、`--noconcurrent_recompilation` (1)、FIPS (1)、启动快照 (1)、`--secure-heap` (1)、`--trace-sync-io` (1) |
| 测试宿主 | 14 | 15.2% | 宿主 Node 22（V8 12.4）不支持 `using` 声明语法（`stream` 4 + `zlib` 10） |
| 运行时缺口（大改/跨层/取舍不做） | 10 | 10.9% | 见下方“大改/跨层/取舍不做清单” |
| 测试不适用 | 6 | 6.5% | `process.versions.openssl = '0.0.0-h5box'`（`!hasOpenSSL(3)`）走 OpenSSL 1.1.1 遗留断言或 `whirlpool` 分支 |
| 内核缺口 | 0 | 0.0% | 无 |
| **合计** | **92** | **100%** | — |

## 交回的 C 侧清单（附盒内最小复现）

> 注：下表列出依赖 `node-native.wasmlib`（Mbed TLS 4 / PSA Crypto）扩展的能力缺口；WebCrypto 乙/丙档（Ed448、X448、KMAC、Argon2、AES-OCB、ML-KEM、ML-DSA、SLH-DSA）已按 12-01 决定标记为不做，仅列于汇总便于追踪。

1. **经典 Diffie-Hellman（FFDH）**（影响 13 条：`test-crypto-dh*.js`、`test-crypto-keygen-dh-classic.js`、`test-crypto-job-error-parity.js`）
   - 最小复现：`node -e "require('crypto').getDiffieHellman('modp14').generateKeys()"` → `Error: crypto: DiffieHellmanGroup is not supported by this runtime`
2. **DSA 密钥生成与签名**（影响 4 条：`test-crypto-keygen-async-dsa*.js`、`test-crypto-keygen-invalid-parameter-encoding-dsa.js`、`test-crypto-async-sign-verify.js`）
   - 最小复现：`node -e "require('crypto').generateKeyPairSync('dsa', { modulusLength: 1024, divisorLength: 160 })"` → `Error: crypto: DsaKeyPairGenJob is not supported by this runtime`
3. **大素数生成与素性检验**（影响 2 条：`test-crypto-prime.js`、`test-crypto-negative-zero.js`）
   - 最小复现：`node -e "require('crypto').generatePrimeSync(64)"` → `Error: crypto: RandomPrimeJob is not supported by this runtime`
4. **旧对称密码算法（3DES / RC4 / Blowfish 等）**（影响 2 条：`test-crypto-cipheriv-decipheriv.js`、`test-crypto-classes.js`）
   - 最小复现：`node -e "require('crypto').createCipheriv('des-ede3-cbc', Buffer.alloc(24), Buffer.alloc(8))"` → `Error: Unknown cipher`
5. **多素数 RSA（超过 2 个素数）**（影响 1 条：`test-crypto-rsa-multiprime-jwk.js`）
   - 最小复现：导入含 `oth` 字段的多素数 RSA JWK 后签名/导出，Mbed TLS `mbedtls_rsa_context` 仅支持 2 素数。
6. **RSA-OAEP 独立 `mgf1Hash`**（影响 1 条：`test-crypto-rsa-oaep-mgf1.js`）
   - 最小复现：`node -e "const c=require('crypto'),{publicKey,privateKey}=c.generateKeyPairSync('rsa',{modulusLength:1024}); const e=c.publicEncrypt({key:publicKey,oaepHash:'sha256',mgf1Hash:'sha1'},Buffer.from('a')); console.log(c.privateDecrypt({key:privateKey,oaepHash:'sha256',mgf1Hash:'sha1'},e))"`（PSA `PSA_ALG_RSA_OAEP` 未开放与主哈希不同的 MGF1 哈希）。
7. **非 8 倍数位长 RSA 生成（如 513 位）**（影响 1 条：`test-crypto-keygen-bit-length.js`）
   - 最小复现：`node -e "require('crypto').generateKeyPairSync('rsa', { modulusLength: 513 })"` → `ERR_CRYPTO_OPERATION_FAILED: operation not supported`（Mbed TLS PSA 拒绝 513 位模长）。
8. **椭圆曲线 `secp224r1`**（影响 1 条：`test-crypto-keygen-invalid-parameter-encoding-ec.js`）
   - 最小复现：`node -e "require('crypto').generateKeyPairSync('ec', { namedCurve: 'secp224r1' })"` → `ERR_CRYPTO_INVALID_CURVE`（原生 Mbed TLS 未启用 P-224）。
9. **KEM（`crypto.encapsulate`/`decapsulate`）**（影响 1 条：`test-crypto-encap-decap.js`）
   - 最小复现：`node -e "const c=require('crypto'); const {publicKey}=c.generateKeyPairSync('rsa',{modulusLength:1024}); c.encapsulate(publicKey)"` → `Error: crypto: KEMEncapsulateJob is not supported by this runtime`
10. **Mbed TLS TLS 握手阶段拒收含非字符串 CN 的 X.509 证书**（影响 1 条：`test-crypto-x509-name-non-string.js`；`X509Certificate.toLegacyObject()` 本身已修通）
    - 最小复现：用 Node 夹具 `x509-name-non-string.pem` 起 `tls.createServer` 并 `tls.connect` → `ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE`。
11. **WebCrypto 乙/丙不做项（12-01 已定，影响 20 条）**：Ed448、X448、ML-DSA、ML-KEM、SLH-DSA、AES-OCB、KMAC、Argon2。

## 大改 / 跨层 / 体积取舍不做清单（10 条）

1. **`test-buffer-indexof.js`**：L659 断言 `new Buffer.prototype.lastIndexOf()` 抛错包含函数名；`tools/nodejs/build.mjs` 启用 `minifySyntax` 省略匿名函数名，若开 `keepNames` 会明显增大 `node.jsexe` 体积，权衡后不做。
2. **`test-stream-compose.js`**：`duplexify.js` 在下一个 `nextTick` 才接住拒绝，但 `host.ts` 将宿主 `unhandledRejection` 提前转发到盒内；改宿主微任务与未处理拒绝时序属跨层大改，不做。
3. **`test-stream-pipeline.js`**：L276 HTTP 客户端 `pipeline(rs, req)` 在上游推入数据前先冲刷无体 GET 请求头，服务端先见 `req.complete === true` 而不报 `ERR_STREAM_PREMATURE_CLOSE`；属 `net`/HTTP 时序（跨道），不做。
4. **`test-crypto-pkcs12.js` 与 `test-crypto.js`**：缺少 PKCS#12 容器（`parsePKCS12`）及历史 OpenSSL 引擎/旧密码路径，工程量大且使用面窄，不做。
5. **`test-crypto-certificate.js`**：缺少 Netscape SPKAC（`Certificate.verifySpkac` 等），使用面极窄，不做。
6. **`test-crypto-subtle-cross-realm.js` 与 `test-crypto-key-objects-messageport.js`**：依赖 `vm.createContext` 真跨 realm 原型隔离与 `moveMessagePortToContext`，属 `vm` 跨 realm 大改，不做。
7. **`test-webcrypto-promise-prototype-pollution.mjs` 与 `test-webcrypto-prototype-pollution.mjs`**：前者需全链路隔离被污染的 `Promise.prototype.then`；后者已顺手修掉 `async_wrap` 的 `pushAsyncContext` 栈容量读取污染，但 L199 全局污染 `TypedArray.prototype.length` 会波及 `der.ts`/`keys.ts` 及第三方 `@noble/*` 全链路，改造成本远大于收益，不做。

## 逐条剩余失败清单（92 条）

| 测试 | 领域 | 分类 | 原因 |
| --- | --- | --- | --- |
| `parallel/test-blob-stream-gc.js` | blob | 不支持且不打算 | 依赖 `--expose-gc` 主动触发 GC |
| `parallel/test-buffer-backing-arraybuffer.js` | buffer | 不支持且不打算 | 依赖 V8 内部 `arrayBufferViewHasBuffer` 判断延迟分配的 backing store |
| `parallel/test-buffer-indexof.js` | buffer | 运行时缺口（大改/取舍不做） | L659 断言 `new Buffer.prototype.lastIndexOf()` 报错含函数名；`tools/nodejs/build.mjs` 开 `minifySyntax` 省略匿名函数名，开 `keepNames` 会显著增大 `node.jsexe` |
| `parallel/test-buffer-isutf8-isascii-fast.js` | buffer | 不支持且不打算 | 依赖 V8 `--allow-natives-syntax`（`%` 内建指令） |
| `parallel/test-buffer-swap-fast.js` | buffer | 不支持且不打算 | 依赖 V8 `--allow-natives-syntax`（`%` 内建指令） |
| `parallel/test-buffer-write-fast.js` | buffer | 不支持且不打算 | 依赖 V8 `--allow-natives-syntax`（`%` 内建指令） |
| `parallel/test-crypto-certificate.js` | crypto | 运行时缺口（大改/取舍不做） | Netscape SPKAC（`Certificate.verifySpkac` 等）未实现，使用面极窄不做 |
| `parallel/test-crypto-async-sign-verify.js` | crypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-crypto-cipheriv-decipheriv.js` | crypto | C 侧 | 原生库缺 3DES（`des-ede3-cbc`）/RC4/Blowfish 等旧对称密码算法 |
| `parallel/test-crypto-classes.js` | crypto | C 侧 | 原生库缺 3DES（`des-ede3-cbc`）/RC4/Blowfish 等旧对称密码算法 |
| `parallel/test-crypto-dh-constructor.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-dh-curves.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-dh-errors.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-dh-generate-keys.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-dh-leak.js` | crypto | 不支持且不打算 | 依赖 V8 选项 `--noconcurrent_recompilation` |
| `parallel/test-crypto-dh-group-setters.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-dh-modp2-views.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-dh-modp2.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-dh-odd-key.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-dh-padding.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-dh-shared.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-dh.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-dh-stateless.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-encap-decap.js` | crypto | C 侧 | KEM（`encapsulate`/`decapsulate`，RSA-KEM/EC-KEM/ML-KEM）未接入原生库 |
| `parallel/test-crypto-eddsa-variants.js` | crypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-crypto-fips.js` | crypto | 不支持且不打算 | FIPS 模式不在 h5box 目标范围 |
| `parallel/test-crypto-getcipherinfo.js` | crypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-crypto-hkdf.js` | crypto | 测试不适用 | `process.versions.openssl` 为 `0.0.0-h5box`（`!hasOpenSSL(3)`）触发 OpenSSL 1.1.1 分支并测 `whirlpool`；其余同步校验已修 |
| `parallel/test-crypto-job-error-parity.js` | crypto | C 侧 | L177 测经典 DH 密钥生成/协商（原生 Mbed TLS 未接经典 FFDH） |
| `parallel/test-crypto-key-objects-messageport.js` | crypto | 运行时缺口（大改/取舍不做） | L86 `moveMessagePortToContext` 跨 `vm` realm 后 `!(port instanceof Object)`，属 `vm` 跨 realm 大改 |
| `parallel/test-crypto-key-objects-raw.js` | crypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-crypto-key-objects.js` | crypto | 测试不适用 | `!hasOpenSSL(3)` 在 L351 断言 OpenSSL 1.1.1 `PEM routines:get_name` 错误格式，后续并测 DSA/DH |
| `parallel/test-crypto-keygen-async-dsa-key-object.js` | crypto | C 侧 | DSA 密钥生成/签名（`DsaKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-keygen-async-dsa.js` | crypto | C 侧 | DSA 密钥生成/签名（`DsaKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-keygen-async-elliptic-curve-jwk.js` | crypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-crypto-keygen-dh-classic.js` | crypto | C 侧 | 经典 Diffie-Hellman（`DiffieHellman`/`DiffieHellmanGroup`/`DhKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-keygen-bit-length.js` | crypto | C 侧 | Mbed TLS PSA 不支持 513 位非 8 倍数 RSA 模长生成 |
| `parallel/test-crypto-keygen-eddsa.js` | crypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-crypto-keygen-invalid-parameter-encoding-dsa.js` | crypto | C 侧 | DSA 密钥生成/签名（`DsaKeyPairGenJob`）未接入原生库 |
| `parallel/test-crypto-keygen-invalid-parameter-encoding-ec.js` | crypto | C 侧 | 曲线 `secp224r1` 未在原生 Mbed TLS 启用 |
| `parallel/test-crypto-keygen-raw.js` | crypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-crypto-keygen.js` | crypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-crypto-negative-zero.js` | crypto | C 侧 | 大素数生成/检验（`RandomPrimeJob`/`CheckPrimeJob`）未接入原生库 |
| `parallel/test-crypto-pkcs12.js` | crypto | 运行时缺口（大改/取舍不做） | PKCS#12 容器解析（`parsePKCS12`）未实现，需完整实现 PKCS#12/RC2/PBES1 等（大改） |
| `parallel/test-crypto-pqc-key-objects-ml-dsa.js` | crypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-crypto-pqc-key-objects-ml-kem.js` | crypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-crypto-pqc-key-objects-slh-dsa.js` | crypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-crypto-prime.js` | crypto | C 侧 | 大素数生成/检验（`RandomPrimeJob`/`CheckPrimeJob`）未接入原生库 |
| `parallel/test-crypto-random-cache-snapshot.js` | crypto | 不支持且不打算 | 依赖 V8 启动快照（`--build-snapshot`） |
| `parallel/test-crypto-randomfillsync-trace-sync-io.js` | crypto | 不支持且不打算 | 依赖 `--trace-sync-io` 同步 I/O 告警钩子 |
| `parallel/test-crypto-rsa-multiprime-jwk.js` | crypto | C 侧 | 多素数 RSA（`oth` 超过 2 个素数）Mbed TLS 不支持 |
| `parallel/test-crypto-rsa-oaep-mgf1.js` | crypto | C 侧 | RSA-OAEP 独立 `mgf1Hash`（与 `oaepHash` 不同）PSA Crypto 接口未暴露 |
| `parallel/test-crypto-rsa-dsa.js` | crypto | 测试不适用 | `!hasOpenSSL(3)` 断言 OpenSSL 1.1.1 错误文案与 `function` 字段，且含 DSA 路径 |
| `parallel/test-crypto-secure-heap.js` | crypto | 不支持且不打算 | 依赖 OpenSSL `--secure-heap` 锁页内存 |
| `parallel/test-crypto-sign-verify.js` | crypto | 测试不适用 | L58 断言 OpenSSL 错误栈遗留细节（`bye, bye, library`），后续含 DSA/自定义错误栈行为 |
| `parallel/test-crypto-stream.js` | crypto | 测试不适用 | `!hasOpenSSL(3)` 断言 OpenSSL 1.1.1 错误字段（且测历史流式 `Cipher`/非 AEAD 遗留 cipher） |
| `parallel/test-crypto-subtle-cross-realm.js` | crypto | 运行时缺口（大改/取舍不做） | `vm.runInNewContext` 跨 realm 隔离的 `SubtleCrypto`/`CryptoKey` 原型链，属 `vm` 跨 realm 大改 |
| `parallel/test-crypto-x509.js` | crypto | 测试不适用 | `!hasOpenSSL(3)` 走 OpenSSL 1.1.1 遗留断言期望 RSA-PSS SPKI 为 294 B（本运行时输出 OpenSSL 3 的 292 B） |
| `parallel/test-crypto.js` | crypto | 运行时缺口（大改/取舍不做） | 综合历史用例覆盖旧式 cipher/OpenSSL 引擎/PKCS#12/DH 等多项，属大改或 C 侧 |
| `parallel/test-crypto-x509-name-non-string.js` | crypto | C 侧 | `X509Certificate.toLegacyObject()` 已修复跳过非字符串 CN；L65 TLS 握手阶段 Mbed TLS 原生 X.509 解析器拒绝含非字符串 CN 的证书 |
| `parallel/test-stream-compose.js` | stream | 运行时缺口（大改/取舍不做） | `duplexify.js` 下一个 tick 才捕获拒绝，宿主 `unhandledRejection` 先于盒内 `nextTick` 触发；改微任务/拒绝转发属跨层大改 |
| `parallel/test-stream-duplex-destroy.js` | stream | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-stream-iter-broadcast-waiter-cleanup.js` | stream | 不支持且不打算 | 依赖 `--expose-gc` 主动触发 GC |
| `parallel/test-stream-iter-transform-buffering.js` | stream | 不支持且不打算 | 依赖 `--expose-gc` 主动触发 GC |
| `parallel/test-stream-pipeline.js` | stream | 运行时缺口（大改/取舍不做） | L276 HTTP 客户端 `pipeline(rs, req)` 在推送前先冲刷无体 GET 头，属 `net`/HTTP 时序（跨道） |
| `parallel/test-stream-readable-dispose.js` | stream | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-stream-transform-destroy.js` | stream | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-stream-writable-destroy.js` | stream | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-webcrypto-derivebits-cfrg.js` | webcrypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-webcrypto-derivebits.js` | webcrypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-webcrypto-derivekey-cfrg.js` | webcrypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-webcrypto-derivekey.js` | webcrypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-webcrypto-export-import-cfrg.js` | webcrypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-webcrypto-keygen.js` | webcrypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-webcrypto-sign-verify-eddsa.js` | webcrypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-webcrypto-sign-verify.js` | webcrypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-webcrypto-wrap-unwrap.js` | webcrypto | C 侧（WebCrypto 乙/丙不做项） | 依赖 Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、AES-OCB、KMAC 或 Argon2（12-01 已定不做） |
| `parallel/test-zlib-invalid-input-memory.js` | zlib | 不支持且不打算 | 依赖 `--expose-gc` 主动触发 GC |
| `parallel/test-zlib-unused-weak.js` | zlib | 不支持且不打算 | 依赖 `--expose-gc` 主动触发 GC |
| `parallel/test-zlib-zip-edgecases.js` | zlib | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-zlib-zip-encoding.js` | zlib | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-zlib-zip-files.js` | zlib | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-zlib-zip-fuzz.js` | zlib | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-zlib-zip-property.js` | zlib | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-zlib-zip-security.js` | zlib | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-zlib-zip-sync.js` | zlib | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-zlib-zip-writable.js` | zlib | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-zlib-zip-zip64.js` | zlib | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-zlib-zip.js` | zlib | 测试宿主 | 宿主 Node 22（V8 12.4）不支持 ES `using` 显式资源管理语法 |
| `parallel/test-stream-iter-consumers-dump.mjs` | stream | 不支持且不打算 | 依赖 `--expose-gc` 主动触发 GC |
| `parallel/test-webcrypto-promise-prototype-pollution.mjs` | webcrypto | 运行时缺口（大改/取舍不做） | 需全链路隔绝被污染的 `Promise.prototype.then`，与当前 `host.ts`/TS Promise 架构冲突（大改） |
| `parallel/test-webcrypto-prototype-pollution.mjs` | webcrypto | 运行时缺口（大改/取舍不做） | 已修 `pushAsyncContext` 栈容量防污染；L199 污染全局 `TypedArray.prototype.length` 后，TS 侧 `der.ts`/`keys.ts` 与第三方 `@noble/*` 全链路 `.length` 均受影响，全量改写成本过高 |
