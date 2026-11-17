# node:sqlite 与 better-sqlite3（box 里的 Node.js）

box 里的 Node 有 `node:sqlite`：SQLite 3.54.1（与 Node v26.13.1 的 `deps/sqlite` 同版本）编进运行时的原生库 `node-native.wasmlib`，绑定照 Node 的 `src/node_sqlite.cc` 移植。文件经 SQLite 自己的 unix VFS 落到 box 的文件系统，锁是内核真正的 fcntl 记录锁，所以 box 里的 Node、Python 的 `sqlite3` 模块和 `sqlite3` 程序可以同时读写一个库。`better-sqlite3` 由替身落到 `node:sqlite` 上，它自己的 JavaScript 照常跑，Drizzle、Kysely 随之可用。本文说明做到了什么、文件与锁、WAL、better-sqlite3 的覆盖面、数字与限制。运行时的整体设计见 `docs/architecture.md`，原生插件见 `docs/node-addons.md`。

## 一句话结论

- **node:sqlite**：`DatabaseSync`、`StatementSync`、迭代器、`Session`、`SQLTagStore`、`backup()`、`limits`、自定义函数与（窗口）聚合、授权、changeset、`createModule` 虚表、`serialize`/`deserialize`、`sqlite.db.query` 诊断通道、常量，行为与错误码照 Node v26.13.1。Node 自己的 23 个 `test-sqlite-*` 文件里 14 个整份通过，其余的失败原因全部归入四类：要 `--expose-gc`、宿主 V8 没有 `using`、WAL、超过 512 MiB 的字符串（见“测试与数字”）。
- **与别的程序共用库文件**：同一种文件格式、同一种锁协议（fcntl 字节区间锁）。Node、Python、`sqlite3` 程序三方同时写一个库（各 150 个事务、带忙等超时）全部落盘、完整性检查通过；写到一半被 `kill -9` 的一方留下的热日志由另一方回滚。同一脚本先在真实 Linux 上跑出同样的输出。
- **WAL**：默认 VFS 没有共享内存，`PRAGMA journal_mode=WAL` 像 SQLite 在这样的 VFS 上那样保持原模式（返回 `delete`）；独占锁模式下 WAL 可用；已经是 WAL 的库文件打开时自动转独占锁模式。box 里的 Python 与 `sqlite3` 程序跨进程同时用 WAL 时，后打开的一方得到 `disk I/O error`（内核拒绝第二个共享映射），不再静默丢事务。
- **better-sqlite3**：替身实现它的插件接口。它自己的测试 361 项里 box 通过 303（原生 363 项通过 360）；不过的是从文件描述符打开（不支持）、WAL、带参数的虚表工厂等，逐项见下文。Drizzle ORM 与 Kysely 端到端通过，输出与原生 better-sqlite3 逐字相同。
- **代价**：原生库从 1.13 MB 变为 2.27 MB，`node.jsexe` gzip 后多 641 KiB；`node -e 0` 慢 2–6 ms（2–6%）；第一次用到原生库（TLS、Brotli、SQLite 等）慢约 20–27 ms。

## 实现了什么

代码：`src/nodejs/bindings/sqlite.ts`（`internalBinding('sqlite')`），`src/nodejs/bindings/diagnostics.ts`（原生诊断通道的订阅计数），C 侧 `tools/toolchain/node-native/sqlite.c`（回调蹦床 `sqcb_*` 与少量辅助 `sq_*`，其余直接导出 SQLite 的 API）。`lib/sqlite.js` 等 Node 自己的 JavaScript 不改。

| 方面 | 做法 |
|---|---|
| 打开选项 | `open`、`readOnly`、`timeout`、`enableForeignKeyConstraints`、`enableDoubleQuotedStringLiterals`、`allowExtension`、`readBigInts`、`returnArrays`、`allowBareNamedParameters`、`allowUnknownNamedParameters`、`defensive`、`limits`，`file:` URI 与 `Buffer`/`URL` 路径 |
| 语句 | `run/get/all/iterate`、`columns()`、`sourceSQL`/`expandedSQL`、具名与匿名参数、BigInt 与 TypedArray/DataView、`setReadBigInts` 等；迭代器带 `%IteratorPrototype%` 与 `return()` |
| 异常 | Node 的“挂起异常”模型：回调里抛的 JavaScript 错误原样传出，SQLite 自己的错误转 `ERR_SQLITE_ERROR`（`errcode`、`errstr`），回调出错后的那次 SQLite 错误被忽略（`SetIgnoreNextSQLiteError`） |
| 回收 | 语句、库、会话被回收时 `FinalizationRegistry` 结束它们（Node 的析构函数）；30 万次不保留结果的 `prepare` 跑完，库的内存不耗尽 |
| `backup()` | 异步按步，每步在事件循环的线程池回合里做（Node 在线程池里做） |
| 线程 | 每个 worker 线程有自己的一份原生库与 SQLite（`SQLITE_THREADSAFE=0`）；`DatabaseSync` 本来就不跨线程 |
| 扩展 | `loadExtension()` 报 `ERR_LOAD_SQLITE_EXTENSION` 并说明原因：box 不能 dlopen 机器码（`SQLITE_OMIT_LOAD_EXTENSION`） |
| 开关 | `--experimental-sqlite` 随原生库默认打开，`process.versions.sqlite` 为 `3.54.1`；运行时不带原生库时没有 `node:sqlite` |
| Web Storage | 关闭（`localStorage` 为 `undefined`），不变 |

## 文件与锁

**VFS**：用 SQLite 自己的 unix VFS（`os_unix.c`），它的文件类系统调用（`open`、`pread64`、`pwrite64`、`fcntl`、`fsync`、`ftruncate`、`unlink` 等）经 WALI 层（`src/runtime/wali/syscalls.ts`，在库的内存上）交给内核，与 box 里 Python、`sqlite3` 程序链接的是同一套代码。默认 VFS 是去掉共享内存方法的 `unix-noshm`（`sqlite.c` 的 `sq_init`，由 `SQLITE_EXTRA_INIT` 注册），原因见“WAL”。`SQLITE_MAX_MMAP_SIZE=0`：库不映射数据库文件。

**内核的锁**（`src/kernel/fs/locks.ts`，`sys/fs.ts` 的 `fcntl`、`flock`），每条先在真实 Linux（6.18）上用无 libc 的 `tests/programs/locks.c` 核对，box 里同样通过（`syscalls.test.ts`）：

- 经典记录锁（`F_GETLK`/`F_SETLK`/`F_SETLKW`）属于进程（描述符表，同 Linux 的 `files_struct`）：关闭该文件的**任一**描述符即释放这个进程在它上面的全部锁；`fork` 不继承，`exec` 保留；进程被信号杀死即释放。
- 区间拆分与合并、升级与降级、`l_len` 为 0（到文件尾以后）与负数、`SEEK_CUR`/`SEEK_END`；`F_GETLK` 报冲突者的类型、区间与 pid；非法请求的 errno 与 Linux 相同。
- `F_SETLKW` 等待，可被信号打断（`EINTR`，`SA_RESTART` 时重来），进程锁有死锁检测（`EDEADLK`）。
- OFD 锁（`F_OFD_*`）属于打开文件描述：与经典锁互相冲突（同一进程也冲突），`fork` 后共享，随最后一个描述符释放。
- `flock(2)` 与 fcntl 锁互不相见（同 Linux），属于打开文件描述，`LOCK_NB` 时 `EAGAIN`，阻塞可被信号打断，转换不是原子的；原来一律成功。`lockf(3)` 在 musl 里就是 fcntl 锁，随之是真的。
- 原生库里的锁属于**线程**：每个线程有自己的一份 SQLite，SQLite 在进程内共享锁状态的那张表（`unixInodeInfo`）不跨线程，所以 WALI 层给库的 `fcntl` 打上“线程”标记，内核按线程记账，线程结束即释放。效果与原生 Node 相同：同一进程的两个 worker 线程互相锁住（集成测试有这一条）。

**互操作**（`tests/integration/sqlite-cases.ts` 的 `INTEROP_SCRIPT`，Node 宿主与 Chromium 都跑）：Node、Python、`sqlite3` 程序同时各写 150 个事务（`BEGIN IMMEDIATE`，忙等超时 20 秒），结果各 150 行、`integrity_check` 为 ok；Python 写到一半（`cache_size=2` 迫使页面溢出到库文件）被 `kill -9`，留下热日志，Node 第一次读时回滚并删掉日志；反过来 Node 被杀、Python 回滚；Node 被杀、`sqlite3` 回滚。真实 Linux（原生 Node 22、python3，与 3.54.1 的 `sqlite3` 程序）1.2 秒，box 里 Node 宿主约 15 秒（含启动），Chromium 9.4 秒。

## WAL

**能用的**：

- 默认 VFS 没有 `xShmMap`，SQLite 判定这个连接不支持 WAL：`PRAGMA journal_mode=WAL` 不报错，返回并保持原模式 `delete`（SQLite 在没有共享内存的 VFS 上就是这样）。
- 先 `PRAGMA locking_mode=EXCLUSIVE` 再设 WAL：WAL 可用，索引放在堆里，库文件在连接打开期间独占，`-wal` 文件照常。
- 已经是 WAL 的库文件（别处建的、Python 建的）：`DatabaseSync` 打开时读库头（第 18、19 字节），是 WAL 就先设 `main.locking_mode=EXCLUSIVE`，读写照常，打开期间别的连接与进程得到 `SQLITE_BUSY`（`database is locked`），关闭后它们照常打开。
- 只读打开这样的库做不到（独占模式要写锁）：报 `SQLITE_CANTOPEN`，信息说明原因与办法——不带 `readOnly` 打开，或用 `PRAGMA journal_mode=DELETE` 转换。

**Python 与 `sqlite3` 程序跨进程用 WAL：得到错误，不丢数据**。它们的 SQLite 是默认的 unix VFS，WAL 的索引放在 `-shm` 文件里，各进程 `MAP_SHARED` 映射它，靠这块共享内存互相看见对方提交了哪些帧。box 里进程之间没有共享内存：`MAP_SHARED` 是进程自己的一份拷贝（`src/kernel/mm.ts`），只在 `msync`、`munmap`、退出时写回改过的字节，SQLite 不调 `msync`。原来一个进程提交后，另一个已经打开的进程看不见，它再提交时从自己以为的末尾写帧，覆盖掉前者已提交的帧：不报错、`integrity_check` 为 ok，已提交的事务静默丢失。

现在内核拒绝这种映射：一个进程要 `MAP_SHARED` 映射某文件，而另一个活着的进程已经共享映射着它、且两边至少一方可写，`mmap` 得到 `ENODEV`（只读对只读照常；对方 `munmap` 或退出后放开；命名信号量 `/dev/shm/sem.*` 除外，它的计数在内核里）。SQLite 拿不到 `-shm` 的映射，报 `disk I/O error`（`SQLITE_IOERR_SHMMAP`）。在真实 Linux 上用 `LD_PRELOAD` 让 `-shm` 的 `mmap` 返回 `ENODEV` 核对过：`sqlite3` 程序报 `disk I/O error (10)` 退出 1，Python 抛 `OperationalError: disk I/O error`（`sqlite_errorname` 为 `SQLITE_IOERR_SHMMAP`），不崩溃、不悄悄换成别的模式，开着库的那一方照常读写。box 里同一场景（`sqlite-cases.ts` 的 `SHARING_SCRIPT`）：

| Python 开着 WAL 库时 | 结果 |
|---|---|
| `sqlite3` 程序插入一行 | `disk I/O error`，没写入 |
| 另一个 Python 进程读 | `disk I/O error SQLITE_IOERR_SHMMAP` |
| Python 自己再插入 | 照常；它看到的是自己的两行 |
| Python 关闭后 `sqlite3` 程序重做那次插入 | 成功；三行都在，`integrity_check` ok |

各自单独用 WAL（Python、`sqlite3` 程序、`node:sqlite` 先后打开同一个库）照常。Python 的 `mmap` 模块：一个进程读写映射、几个进程同时只读映射同一文件照常；一个进程可写映射着时，另一个进程再映射得到 `OSError: [Errno 19] No such device`，前者关掉后照常。

还剩的：`fork` 继承来的共享映射拒绝不了，父子进程各改各的副本，保持原样（见“限制”）。根治是让 Python 与 `sqlite3` 也用 `unix-noshm`（把 `sq_init` 挪到共用的 C 文件，编它们的 SQLite 时加 `-DSQLITE_EXTRA_INIT=sq_init`），三者的 WAL 行为就一致：要 WAL 就独占。

## better-sqlite3

better-sqlite3 13 包里只有六种平台的预编译插件；box 里它的 `lib/binding.js` 找不到插件时，替身（`src/nodejs/standins.cjs` 的 `betterSqlite3Addon`）给它一个落在 `DatabaseSync` 上的插件对象：`initialize`、`Database`、`Statement`（含迭代器）、`Backup`，以及 `lib/methods` 用到的方法。better-sqlite3 自己的 JavaScript（事务、pragma、函数、聚合、表、backup、serialize 的包装）照常跑；程序自己传了 `nativeBinding` 的照常用它。`node:sqlite` 不公开、替身又需要的几样（参数名、`sqlite3_stmt_readonly`、`sqlite3_total_changes64`、同步按步的 backup）经原型上一个不可枚举的符号键 `Symbol.for('h5box.sqlite.internals')` 取得。

**覆盖**：打开选项（`readonly`、`fileMustExist`、`timeout`、`verbose`、`nativeBinding`，从 `Buffer` 打开即反序列化）；`prepare`、`run/get/all/iterate`、`pluck/expand/raw`、`columns`、`bind`、`safeIntegers` 与 `defaultSafeIntegers`（整数一律按 BigInt 读，再按需转 Number，与它的有损转换一致）；具名（`@`、`:`、`$`）与匿名参数，照它的 Binder 报缺参、多参与不认识的类型；`transaction`（含 `deferred/immediate/exclusive` 与嵌套保存点）、`pragma`（`simple`）、`exec`；`function`（`varargs`、`deterministic`、`directOnly`、`safeIntegers`）与 `aggregate`（`start`、`step`、`inverse`、`result`、窗口）；表定义对象式的 `table()`；`backup`（按步，带进度回调）；`serialize`；`unsafeMode`；`verbose` 在执行前记录展开的 SQL；连接繁忙、迭代中、已关闭的检查；错误转成它的 `SqliteError` 与错误码名（如 `SQLITE_CONSTRAINT_PRIMARYKEY`）；它的构建选项（外键开、双引号字符串关、16 MB 页缓存、defensive）。

**不覆盖**：从文件描述符打开（`new Database(fd)`，34 项测试）；`table()` 的工厂函数（带参数、可 `CREATE VIRTUAL TABLE` 的模块）、对 NULL 与省略参数的处理、拒绝不支持的运算符；编译选项不同造成的（它的 `deps/defines.gypi` 对 Node 的）：`UPDATE/DELETE … LIMIT`（`SQLITE_ENABLE_UPDATE_DELETE_LIMIT`）、`verbose` 截断很长的参数（`SQLITE_TRACE_SIZE_LIMIT=32`）、`STAT4`、`soundex()`、`LIKE` 不匹配 blob（`SQLITE_LIKE_DOESNT_MATCH_BLOBS`），以及文件名以 `file:` 开头时这里按 URI 解释（它是 `SQLITE_USE_URI=0`）；`loadExtension`；WAL（见上）；在 `vm` 新上下文里建的普通对象当具名参数。

**它自己的测试**（仓库 `test/`，标签 v13.2.0，`fetch-fixtures.mjs sqlite` 取来并核对提交）：box 里 361 项通过 303、失败 58；原生（同一夹具，linux-x64 预编译）363 项通过 360，失败的 3 项要现场编出的 `.node` 文件。box 的 58 项：文件描述符打开 34，WAL 8（`journal_mode` 不变、关闭时删 `-wal`/`-shm`、只读连接设 WAL 报错、`wal_checkpoint` 4、`AtExit` 1），虚表工厂与细节 8，要 `.node` 文件 4（其中 3 项原生也失败），编译选项 3，`vm` 新上下文 1。集成测试跑整份通过的 19 个文件（151 项）并要求 0 失败。

**ORM**：Drizzle ORM 0.45.4（`drizzle-orm/better-sqlite3`）的建表、批量插入、`returning`、更新、事务、聚合查询，Kysely 0.29.9（`SqliteDialect`）的建表、插入、条件查询、事务、排序，输出与原生 better-sqlite3 逐字相同（集成测试在 linux-x64 上同时跑原生对照）。

**`sqlite3` 包（异步 API）要做什么**：它有安装脚本（`prebuild-install || node-gyp rebuild`），现在 box 里 `npm install` 时 node-gyp 的替身说明原因并失败。要支持需两步：安装时对它放行（替身认出 `sqlite3` 后成功退出，不编译）；再加一个 `FILES` 替身接管 `lib/sqlite3-binding.js`，用 `DatabaseSync` 实现它的 `Database`、`Statement`、`Backup`（回调与事件经 `setImmediate` 异步送出，`serialize`/`parallelize` 在单线程下都是顺序执行，`each` 的逐行回调、`interrupt`、`configure('busyTimeout')`）。查询仍在调用线程上同步执行，长查询会卡住事件循环（原生在线程池里做）。估计 500–700 行。在此之前，用 `node:sqlite` 或 better-sqlite3（替身给出的建议即如此）。

## 测试与数字

- `tests/integration/nodejs-sqlite.test.ts`（用例在 `sqlite-cases.ts`）：`node:sqlite` 的三段脚本与确切输出；三方互操作；better-sqlite3 的两段程序（预期输出取自原生 better-sqlite3）与它整份通过的 19 个测试文件。缺原生库、缺 python3/`sqlite3`/BusyBox、缺 `sqlite` 夹具时各自跳过。Chromium 步骤 `tests/e2e/steps/61-node-sqlite.mjs` 跑同样的脚本与互操作。
- Node 自己的测试（`node tools/nodejs/run-node-tests.mjs --areas sqlite`）：23 个文件 14 个通过。不通过的 9 个：5 个用了 `using` 声明，宿主 V8 不认，整个文件解析失败（把 `using x =` 换成 `const x =` 后：database 51/51、named-parameters 12/12、diagnostic-channel 11/12、session 40/43、statement 91/95）；backup、template-tag、virtual-table 各只败在要 `--expose-gc` 的用例（`global.gc`，盒内进程不能单独打开）；`test-sqlite.js` 只败在 `PRAGMA journal_mode=WAL` 期望返回 `wal`。换写后剩下的失败：要 `--expose-gc` 的 4 项、宿主 V8 没有 `using`/`SuppressedError` 的 3 项、两项构造超过 512 MiB 字符串的用例（库在 Wasm 内存里先分配失败，报 `out of memory` 而不是 `ERR_STRING_TOO_LONG`）。
- better-sqlite3 自己的测试：见上（303/361）。

## 大小、速度与启动

| | 之前 | 之后 |
|---|---:|---:|
| `node-native.wasmlib` | 1,126,318 B（gzip -9 434,699） | 2,274,985 B（gzip -9 919,437） |
| `node.jsexe`（库以 base64 内嵌） | 6,385,936 B（gzip -9 1,745,874） | 7,996,212 B（gzip -9 2,401,773） |

`node.jsexe` gzip 后多 641 KiB，其中库约 614 KiB、绑定的 JavaScript 约 27 KiB。没用 SQLite 的人也下载这些。启动（Node 宿主，同一个 box 里新旧运行时交替各 12 次，取中位数）：`node -e 0` 107→113 ms 与 111→113 ms（两轮），第一次用到原生库（一次 Brotli 压缩）145→164 ms 与 154→181 ms：多出的是编译更大的 Wasm 模块，每个进程每个线程一次。`node -e 0` 只动了几个百分点，不值得把 SQLite 拆成第二个库（那还要打破“一个进程一份原生库”）；更有效的是后续让一个 box 里的进程共用编译好的 `WebAssembly.Module`，所有用原生库的进程都受益。

**-Os 还是 -O2**（box 里，Node 宿主，交替各 3 轮，中位数，毫秒）：

| 负载 | -Os | -O2 |
|---|---:|---:|
| 一个事务里插入 20 万行 | 653 | 600 |
| 建索引并做 5 万次索引查找 | 3069 | 3132 |
| 5000 行与 20 万行连接 ×5 | 245 | 233 |
| FTS5：2 万篇文档建索引、2000 次查询 | 690 | 785 |
| 合计 | 4927 | 5173 |

差别在噪声之内，-Os 小 589 KB，用 -Os。

## 构建

`tools/toolchain/build-node-native.sh` 在 `h5box-toolchain:w7-ffmpeg` 镜像里编原生库：SQLite 取官方合并源码包 `sqlite-autoconf-3540100.tar.gz`（sha256 `926ef8d3eab93fbf6e06011901273eec076b25594a4e1cdadd50c987f4f6d64e`，与 `build-python.sh` 同一个包），Node 的编译选项（`deps/sqlite/sqlite.gyp`：FTS3/FTS5、RTREE、GEOPOLY、SESSION、PREUPDATE_HOOK、MATH_FUNCTIONS、PERCENTILE、DBSTAT、RBU、COLUMN_METADATA 等）加 box 的 `SQLITE_THREADSAFE=0`、`SQLITE_OMIT_LOAD_EXTENSION`、`SQLITE_MAX_MMAP_SIZE=0`、`SQLITE_EXTRA_INIT=sq_init`。两次构建逐字节相同，`node.jsexe` 两次构建也相同。SQLite 是公有领域（public domain），没有许可证义务；`node.jsexe` 头部的说明列上了它。

## 限制

- 跨进程 WAL 只有独占一种（见“WAL”）；box 里的 Python、`sqlite3` 程序同时打开一个 WAL 库，后来的得到 `disk I/O error`。
- `fork` 继承来的共享映射拒绝不了：父进程开着 WAL 库时 `fork`，子进程接着用这个连接（SQLite 本就不许），或任何靠继承的 `MAP_SHARED` 在父子之间传数据的程序，各自改的是自己的副本。
- 不能加载扩展；better-sqlite3 不能从文件描述符打开，虚表只支持表定义对象。
- 每个线程一份 SQLite：页缓存、`sqlite3_soft_heap_limit` 等是每线程的；库占用的内存记在 Wasm 内存里，超大字符串与 blob（数百 MiB）会先在库里分配失败。
- 查询在调用线程上同步执行（与 Node 相同）；`backup()` 的每一步也在主线程上。

## 以后

- **`sqlite3` 包（异步 API）的替身**：做法与工作量见“better-sqlite3”一节末尾，暂不做。
- **一个 box 里的进程共用编译好的原生库模块**：现在每个进程、每个线程第一次用到原生库时各编译一次 2.27 MB 的 Wasm（多出约 20–27 ms，见“大小、速度与启动”）；在 box 里编译一次、把 `WebAssembly.Module` 交给各进程的 Worker，所有用原生库的进程都受益。暂不做。
