# node:sqlite 与 better-sqlite3（box 里的 Node.js）

box 里的 Node 有 `node:sqlite`：SQLite 3.54.1（与 Node v26.13.1 的 `deps/sqlite` 同版本）编进运行时的原生库 `node-native.wasmlib`，绑定照 Node 的 `src/node_sqlite.cc` 移植。文件经 SQLite 自己的 unix VFS 落到 box 的文件系统，锁是内核真正的 fcntl 记录锁，所以 box 里的 Node、Python 的 `sqlite3` 模块和 `sqlite3` 程序可以同时读写一个库。`better-sqlite3` 由替身落到 `node:sqlite` 上，它自己的 JavaScript 照常跑，Drizzle、Kysely 随之可用。本文说明做到了什么、文件与锁、WAL、better-sqlite3 的覆盖面、数字与限制。运行时的整体设计见 `docs/architecture.md`，原生插件见 `docs/node-addons.md`。

## 一句话结论

- **node:sqlite**：`DatabaseSync`、`StatementSync`、迭代器、`Session`、`SQLTagStore`、`backup()`、`limits`、自定义函数与（窗口）聚合、授权、changeset、`createModule` 虚表、`serialize`/`deserialize`、`sqlite.db.query` 诊断通道、常量，行为与错误码照 Node v26.13.1。Node 自己的 23 个 `test-sqlite-*` 文件里 14 个整份通过，其余的失败原因全部归入四类：要 `--expose-gc`、宿主 V8 没有 `using`、WAL、超过 512 MiB 的字符串（见“测试与数字”）。
- **与别的程序共用库文件**：同一种文件格式、同一种锁协议（fcntl 字节区间锁）。Node、Python、`sqlite3` 程序三方同时写一个库（各 150 个事务、带忙等超时）全部落盘、完整性检查通过；写到一半被 `kill -9` 的一方留下的热日志由另一方回滚。同一脚本先在真实 Linux 上跑出同样的输出。
- **WAL**：box 里的三个 SQLite（`node:sqlite`、Python、`sqlite3` 程序）用同一个没有共享内存的默认 VFS：`PRAGMA journal_mode=WAL` 像 SQLite 在这样的 VFS 上那样保持原模式（返回 `delete`），几个进程照常同时写、不丢数据；独占锁模式下 WAL 可用；已经是 WAL 的库文件打开时自动转独占锁模式。内核另有兜底：两个进程对同一文件相冲突的共享映射，后来的得到 `ENODEV`。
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

**VFS**：用 SQLite 自己的 unix VFS（`os_unix.c`），它的文件类系统调用（`open`、`pread64`、`pwrite64`、`fcntl`、`fsync`、`ftruncate`、`unlink` 等）经 WALI 层（`src/runtime/wali/syscalls.ts`，在库的内存上）交给内核，与 box 里 Python、`sqlite3` 程序链接的是同一套代码。默认 VFS 是去掉共享内存方法的 `unix-noshm`（`tools/toolchain/sqlite-noshm.c` 的 `sq_init`，由 `SQLITE_EXTRA_INIT` 注册，Python 与 `sqlite3` 程序用同一个文件），原因见“WAL”。`SQLITE_MAX_MMAP_SIZE=0`：库不映射数据库文件。

**内核的锁**（`src/kernel/fs/locks.ts`，`sys/fs.ts` 的 `fcntl`、`flock`），每条先在真实 Linux（6.18）上用无 libc 的 `tests/programs/locks.c` 核对，box 里同样通过（`syscalls.test.ts`）：

- 经典记录锁（`F_GETLK`/`F_SETLK`/`F_SETLKW`）属于进程（描述符表，同 Linux 的 `files_struct`）：关闭该文件的**任一**描述符即释放这个进程在它上面的全部锁；`fork` 不继承，`exec` 保留；进程被信号杀死即释放。
- 区间拆分与合并、升级与降级、`l_len` 为 0（到文件尾以后）与负数、`SEEK_CUR`/`SEEK_END`；`F_GETLK` 报冲突者的类型、区间与 pid；非法请求的 errno 与 Linux 相同。
- `F_SETLKW` 等待，可被信号打断（`EINTR`，`SA_RESTART` 时重来），进程锁有死锁检测（`EDEADLK`）。
- OFD 锁（`F_OFD_*`）属于打开文件描述：与经典锁互相冲突（同一进程也冲突），`fork` 后共享，随最后一个描述符释放。
- `flock(2)` 与 fcntl 锁互不相见（同 Linux），属于打开文件描述，`LOCK_NB` 时 `EAGAIN`，阻塞可被信号打断，转换不是原子的；原来一律成功。`lockf(3)` 在 musl 里就是 fcntl 锁，随之是真的。
- 原生库里的锁属于**线程**：每个线程有自己的一份 SQLite，SQLite 在进程内共享锁状态的那张表（`unixInodeInfo`）不跨线程，所以 WALI 层给库的 `fcntl` 打上“线程”标记，内核按线程记账，线程结束即释放。效果与原生 Node 相同：同一进程的两个 worker 线程互相锁住（集成测试有这一条）。

**互操作**（`tests/integration/sqlite-cases.ts` 的 `INTEROP_SCRIPT`，Node 宿主与 Chromium 都跑）：Node、Python、`sqlite3` 程序同时各写 150 个事务（`BEGIN IMMEDIATE`，忙等超时 20 秒），结果各 150 行、`integrity_check` 为 ok；Python 写到一半（`cache_size=2` 迫使页面溢出到库文件）被 `kill -9`，留下热日志，Node 第一次读时回滚并删掉日志；反过来 Node 被杀、Python 回滚；Node 被杀、`sqlite3` 回滚。真实 Linux（原生 Node 22、python3，与 3.54.1 的 `sqlite3` 程序）1.2 秒，box 里 Node 宿主约 15 秒（含启动），Chromium 9.4 秒。

## WAL

box 里进程之间没有共享内存：`MAP_SHARED` 是进程自己的一份拷贝（`src/kernel/mm.ts`），只在 `msync`、`munmap`、退出时写回改过的字节。SQLite 的 WAL 靠各进程共享映射 `-shm` 文件里的索引互相看见对方提交了哪些帧，所以在 box 里跨进程用不了。box 里的三个 SQLite（`node:sqlite`、Python 的 `sqlite3` 模块、`sqlite3` 程序）编进同一段代码 `tools/toolchain/sqlite-noshm.c`（`-DSQLITE_EXTRA_INIT=sq_init`），行为一致：

- **默认 VFS 是 `unix-noshm`**：SQLite 的 unix VFS，文件的共享内存方法去掉。SQLite 判定这个连接不支持 WAL：`PRAGMA journal_mode=WAL` 不报错，返回并保持原模式 `delete`（SQLite 在任何没有共享内存的 VFS 上都这样）。几个进程照常用回滚日志同时读写，靠 fcntl 锁协调。
- **独占锁模式下 WAL 可用**：先 `PRAGMA locking_mode=EXCLUSIVE` 再设 WAL，索引放在连接自己的内存里，连接打开期间独占库文件，`-wal` 照常，没有 `-shm`。
- **已经是 WAL 的库文件**（别处建的，或上面那样建的）：每个新连接打开时（SQLite 的自动扩展）读库头第 18、19 字节，是 WAL 就设 `main.locking_mode=EXCLUSIVE`，读写照常；打开期间别的连接与进程得到 `database is locked`，关闭后它们照常打开。
- **只读打开这样的库**做不到（独占模式要写锁）：打开即失败（`SQLITE_CANTOPEN`），信息说明原因与办法——读写打开，或用 `PRAGMA journal_mode=DELETE` 转换。SQLite 会在前面加上 `automatic extension loading failed: `。
- **点名要 unix VFS**（`file:x.db?vfs=unix`）的连接仍有共享内存的 WAL，只在这一个进程里正确；另一个进程再打开同一个库时，按上一条转独占锁，得到 `database is locked`，不会两边各写各的。

`sqlite-cases.ts` 的 `SHARING_SCRIPT`（Node 宿主与 Chromium 都跑）：Python 开着库时，`sqlite3` 程序与 `node:sqlite` 也要 WAL，三方得到的都是 `delete`，各插一行，四行都在，没有 `-wal`、`-shm`；`sqlite3` 程序在独占锁下把库转成 WAL，之后 Python 打开它是 `wal`、`exclusive`，期间 `sqlite3` 与 Node 得到 `database is locked`，只读打开得到上面的说明，Python 关闭后再写照常，`integrity_check` 为 ok；点名 unix VFS 的 Python 开着 WAL 库时，`sqlite3` 程序得到 `database is locked`。原来（重编之前）Python 与 WALI 预编译的 `sqlite3` 程序（SQLite 3.45）用的是带共享内存的 unix VFS：一方提交后另一方看不见，再提交时覆盖掉前者已提交的帧，`integrity_check` 仍是 ok，已提交的事务静默丢失（实测，真实 Linux 上同一场景三行都在）。

**内核的兜底**（给别的程序，比如自带 SQLite 的程序或直接用共享映射的）：一个进程要 `MAP_SHARED` 映射某文件，而另一个活着的进程已经共享映射着它、两边至少一方可写时，`mmap` 得到 `ENODEV`；只读对只读照常，对方 `munmap` 或退出后放开；`/dev/shm` 里的文件（musl 的命名信号量在那里，计数在内核里）不受约束；`fork` 继承来的映射拒绝不了。SQLite 遇到它报 `disk I/O error`（`SQLITE_IOERR_SHMMAP`）：在真实 Linux 上用 `LD_PRELOAD` 让 `-shm` 的 `mmap` 返回 `ENODEV` 核对过，`sqlite3` 程序报 `disk I/O error (10)` 退出 1，Python 抛 `OperationalError`，不崩溃、不悄悄降级，开着库的一方照常；box 里重编之前的 Python 与 `sqlite3` 程序同样如此。Python 的 `mmap` 模块：一个进程读写映射、几个进程只读映射同一文件照常；一个进程可写映射着时，另一个进程再映射得到 `OSError: [Errno 19] No such device`。

## better-sqlite3

better-sqlite3 13 包里只有六种平台的预编译插件；box 里它的 `lib/binding.js` 找不到插件时，替身（`src/nodejs/standins.cjs` 的 `betterSqlite3Addon`）给它一个落在 `DatabaseSync` 上的插件对象：`initialize`、`Database`、`Statement`（含迭代器）、`Backup`，以及 `lib/methods` 用到的方法。better-sqlite3 自己的 JavaScript（事务、pragma、函数、聚合、表、backup、serialize 的包装）照常跑；程序自己传了 `nativeBinding` 的照常用它。`node:sqlite` 不公开、替身又需要的几样（参数名、`sqlite3_stmt_readonly`、`sqlite3_total_changes64`、同步按步的 backup）经原型上一个不可枚举的符号键 `Symbol.for('h5box.sqlite.internals')` 取得。

**覆盖**：打开选项（`readonly`、`fileMustExist`、`timeout`、`verbose`、`nativeBinding`，从 `Buffer` 打开即反序列化）；`prepare`、`run/get/all/iterate`、`pluck/expand/raw`、`columns`、`bind`、`safeIntegers` 与 `defaultSafeIntegers`（整数一律按 BigInt 读，再按需转 Number，与它的有损转换一致）；具名（`@`、`:`、`$`）与匿名参数，照它的 Binder 报缺参、多参与不认识的类型；`transaction`（含 `deferred/immediate/exclusive` 与嵌套保存点）、`pragma`（`simple`）、`exec`；`function`（`varargs`、`deterministic`、`directOnly`、`safeIntegers`）与 `aggregate`（`start`、`step`、`inverse`、`result`、窗口）；表定义对象式的 `table()`；`backup`（按步，带进度回调）；`serialize`；`unsafeMode`；`verbose` 在执行前记录展开的 SQL；连接繁忙、迭代中、已关闭的检查；错误转成它的 `SqliteError` 与错误码名（如 `SQLITE_CONSTRAINT_PRIMARYKEY`）；它的构建选项（外键开、双引号字符串关、16 MB 页缓存、defensive）。

**不覆盖**：从文件描述符打开（`new Database(fd)`，34 项测试）；`table()` 的工厂函数（带参数、可 `CREATE VIRTUAL TABLE` 的模块）、对 NULL 与省略参数的处理、拒绝不支持的运算符；编译选项不同造成的（它的 `deps/defines.gypi` 对 Node 的）：`UPDATE/DELETE … LIMIT`（`SQLITE_ENABLE_UPDATE_DELETE_LIMIT`）、`verbose` 截断很长的参数（`SQLITE_TRACE_SIZE_LIMIT=32`）、`STAT4`、`soundex()`、`LIKE` 不匹配 blob（`SQLITE_LIKE_DOESNT_MATCH_BLOBS`），以及文件名以 `file:` 开头时这里按 URI 解释（它是 `SQLITE_USE_URI=0`）；`loadExtension`；WAL（见上）；在 `vm` 新上下文里建的普通对象当具名参数。

**它自己的测试**（仓库 `test/`，标签 v13.2.0，`fetch-fixtures.mjs sqlite` 取来并核对提交）：box 里 361 项通过 303、失败 58；原生（同一夹具，linux-x64 预编译）363 项通过 360，失败的 3 项要现场编出的 `.node` 文件。box 的 58 项：文件描述符打开 34，WAL 8（`journal_mode` 不变、关闭时删 `-wal`/`-shm`、只读连接设 WAL 报错、`wal_checkpoint` 4、`AtExit` 1），虚表工厂与细节 8，要 `.node` 文件 4（其中 3 项原生也失败），编译选项 3，`vm` 新上下文 1。集成测试跑整份通过的 19 个文件（151 项）并要求 0 失败。

**ORM**：Drizzle ORM 0.45.4（`drizzle-orm/better-sqlite3`）的建表、批量插入、`returning`、更新、事务、聚合查询，Kysely 0.29.9（`SqliteDialect`）的建表、插入、条件查询、事务、排序，输出与原生 better-sqlite3 逐字相同（集成测试在 linux-x64 上同时跑原生对照）。

**`sqlite3` 包（异步 API）要做什么**：它有安装脚本（`prebuild-install || node-gyp rebuild`），现在 box 里 `npm install` 时 node-gyp 的替身说明原因并失败。要支持需两步：安装时对它放行（替身认出 `sqlite3` 后成功退出，不编译）；再加一个 `FILES` 替身接管 `lib/sqlite3-binding.js`，用 `DatabaseSync` 实现它的 `Database`、`Statement`、`Backup`（回调与事件经 `setImmediate` 异步送出，`serialize`/`parallelize` 在单线程下都是顺序执行，`each` 的逐行回调、`interrupt`、`configure('busyTimeout')`）。查询仍在调用线程上同步执行，长查询会卡住事件循环（原生在线程池里做）。估计 500–700 行。在此之前，用 `node:sqlite` 或 better-sqlite3（替身给出的建议即如此）。

## 测试与数字

- `tests/integration/nodejs-sqlite.test.ts`（用例在 `sqlite-cases.ts`）：`node:sqlite` 的三段脚本与确切输出；三方互操作；跨进程的 WAL 与 `mmap`（`SHARING_SCRIPT`）；better-sqlite3 的两段程序（预期输出取自原生 better-sqlite3）与它整份通过的 19 个测试文件。缺原生库、缺 python3/`sqlite3`/BusyBox、缺 `sqlite` 夹具时各自跳过。Chromium 步骤 `tests/e2e/steps/61-node-sqlite.mjs` 跑同样的脚本与互操作。
- Node 自己的测试（`node tools/nodejs/run-node-tests.mjs --areas sqlite`）：23 个文件 14 个通过。不通过的 9 个：5 个用了 `using` 声明，宿主 V8 不认，整个文件解析失败（把 `using x =` 换成 `const x =` 后：database 51/51、named-parameters 12/12、diagnostic-channel 11/12、session 40/43、statement 91/95）；backup、template-tag、virtual-table 各只败在要 `--expose-gc` 的用例（`global.gc`，盒内进程不能单独打开）；`test-sqlite.js` 只败在 `PRAGMA journal_mode=WAL` 期望返回 `wal`。换写后剩下的失败：要 `--expose-gc` 的 4 项、宿主 V8 没有 `using`/`SuppressedError` 的 3 项、两项构造超过 512 MiB 字符串的用例（库在 Wasm 内存里先分配失败，报 `out of memory` 而不是 `ERR_STRING_TOO_LONG`）。
- better-sqlite3 自己的测试：见上（303/361）。
- CPython 自己的 `test_sqlite3`（源码包的 `Lib/test`，box 里 `python3 -m unittest test.test_sqlite3`）：514 项，通过 506、跳过 8（4 项要 64 位平台，3 项要没编进来的 `_testcapi`，1 项要 Python 的 SQLite 没开的 FTS4），0 失败；换上 `unix-noshm` 前后相同。

## 大小、速度与启动

| | 之前 | 之后 |
|---|---:|---:|
| `node-native.wasmlib` | 1,126,318 B（gzip -9 434,699） | 2,275,615 B（gzip -9 919,524） |
| `node.jsexe`（库以 base64 内嵌） | 6,385,936 B（gzip -9 1,745,874） | 7,997,334 B（gzip -9 2,401,921） |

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

- 跨进程 WAL 只有独占一种（见“WAL”）：同一时间只有一个连接能用 WAL 库，只读连接打不开它。
- `fork` 继承来的共享映射拒绝不了：靠继承的 `MAP_SHARED` 在父子之间传数据的程序，各自改的是自己的副本（内核的兜底只管不是继承来的映射）。
- 不能加载扩展；better-sqlite3 不能从文件描述符打开，虚表只支持表定义对象。
- 每个线程一份 SQLite：页缓存、`sqlite3_soft_heap_limit` 等是每线程的；库占用的内存记在 Wasm 内存里，超大字符串与 blob（数百 MiB）会先在库里分配失败。
- 查询在调用线程上同步执行（与 Node 相同）；`backup()` 的每一步也在主线程上。

## 以后

- **`sqlite3` 包（异步 API）的替身**：做法与工作量见“better-sqlite3”一节末尾，暂不做。
- **一个 box 里的进程共用编译好的原生库模块**：现在每个进程、每个线程第一次用到原生库时各编译一次 2.27 MB 的 Wasm（多出约 20–27 ms，见“大小、速度与启动”）；在 box 里编译一次、把 `WebAssembly.Module` 交给各进程的 Worker，所有用原生库的进程都受益。暂不做。
