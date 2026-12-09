# 架构说明

## 架构

```
 页面主线程                    内核 Worker                         进程 Worker × N
┌───────────────┐ postMessage ┌───────────────────────┐ 系统调用通道  ┌────────────────────┐
│ H5Box API     │◄───────────►│ KernelService          │◄────────────►│ ProcessRuntime      │
│ xterm.js      │             │ └ Kernel               │ (SAB+Atomics) │ ├ WALI 适配层       │
│ Service Worker│             │   VFS · tty · pipe     │               │ └ Wasm 实例         │
│ (Portal)      │             │   net · signal · mm    │◄─ 共享线性内存 ┤   一个进程或线程    │
└───────────────┘             └───────────────────────┘               └────────────────────┘
```

- **内核**（`src/kernel/`）是单线程 TypeScript，跑在独立的 Worker 里，不依赖浏览器 API，所以同一份代码也能在 Node 里跑。
- **同步系统调用**（`src/shared/channel.ts`）。每个线程有一块 `SharedArrayBuffer` 通道：进程写入请求后 `Atomics.wait` 阻塞，内核处理完再唤醒。阻塞式的 Linux 代码因此不用改。内核侧用 `Atomics.waitAsync` 等门铃（浏览器自己的实现不可靠时用辅助 Worker，见[浏览器差异](#浏览器差异)；判定的经过记在内核日志里，`dmesg` 可见），并在有活动时短暂自旋，一次往返约 1–3 µs。浏览器叫醒等门铃的内核要几十微秒，是一次调用的几十倍，所以在浏览器里内核做完最后一件事后再找 0.5 ms 活儿才去等（`Platform.idleSpinMs`），否则一个接一个发调用的进程每次都要叫醒它。
- **线程自己读文件**（`src/kernel/lease.ts`、`src/runtime/wali/lease.ts`；做法、收回的时机与数字见 [compat.md](compat.md#只读文件的租约做了)）。线程只读打开 memfs 上的普通文件时，`openat` 的应答带一份租约：文件的属性、不超过 16 KiB 的文件的全部内容，和线程通道末尾的一个“租约字”（文件偏移加一）。此后这个描述符的 `read`、`pread`、`lseek`、`fstat`、`close` 在线程自己的 Worker 里答，不进内核；内核要经这个描述符做事、文件的内容或属性有变、有人开始用 inotify 看它或给它加锁时，把租约字原子地换成 0 收回，换出来的就是偏移。“有变必先收回”是结构保证的：stat 看得见的属性只能经 `Inode` 的 setter 改，`MemFile` 的长度与原地改字节只有 `len`、`reserve()` 两个入口，都先收回；只看不动的遍历（`FdTable.entries()`、`held()`）不收回。进程之间仍然不共享内存：字节是内核按这次打开交给这一个线程的副本。`boot({ fileLeases: false })` 关掉，`trace` 打开时也不发。
- **ABI 适配**（`src/runtime/wali/`）在进程 Worker 里把 `wali.SYS_*` 翻译成内核调用。内核只处理普通数据（字符串、数字、对象），不知道任何内存布局。第二种 ABI 是 WASI preview1（`src/runtime/wasi.ts`，[wasi.md](wasi.md)）：同样在进程 Worker 里翻译，加它没有新增内核调用，装载器只多认一种映像。
- **加载时改写**（`src/wasm/module.ts`）。每个程序的线性内存被改成“共享的导入内存”，由内核创建并持有，这是 `fork`（复制内存）、线程（多个实例共用内存）和 `mmap`（内核驱动增长）的基础；函数表和可变全局变量被导出，用于调用信号 handler、给 fork 出的子进程恢复栈指针。只改接口段，不碰代码。
- **fork**。Wasm 不能复制调用栈。`fork()` 触发 Asyncify 把栈展开保存到线性内存，内核把父进程的内存复制给子进程（只复制在用的区间：映像、映射着的与程序自己长出来的，`Mm.liveRanges`；先复制、后实例化，见[process-start.md](process-start.md)的“内存池的清零”），父子双方再各自“倒带”回到调用点。
- **posix_spawn**（`wali.SYS_h5box_spawn`：`src/runtime/wali/syscalls.ts`；内核 `spawn` 的 `posix`：`src/kernel/sys/spawn.ts`）。wali-musl 的
  `posix_spawn`、`posix_spawnp`（`system()`、`popen()`、Rust 的 `Command` 都经它）不 fork：一次同步的内核调用起子进程，程序不因它导入
  `SYS_fork`、不过 Asyncify。导入是 `long SYS_h5box_spawn(path, actions, attr, argv, envp, search)`（6 个 i32；回 pid 或 -errno），后三样直接是
  musl 的结构（wasm32：指针 4 字节，`long` 8 字节），0 表示没有：`actions` 是 `posix_spawn_file_actions_t.__actions`，即 `struct fdop` 链表里
  最新加的一个（`next@0 prev@4 cmd@8 fd@12 srcfd@16 oflag@20 mode@24 path@28`，`next` 指向更早加的；`cmd` 是 `fdop.h` 的 1 close、2 dup2、
  3 open、4 chdir、5 fchdir）；`attr` 是 `posix_spawnattr_t`（336 字节，读 `__flags@0`、`__pgrp@4`，128 字节的 `sigset_t` `__def@8`、`__mask@136`
  只读头 8 字节）；`search` 是 `posix_spawnp` 时调用者的 `PATH`。布局只在 `runtime/wali/structs.ts` 里读，换 libc 版本时核对 musl 的
  `fdop.h`、`spawn.h`。内核照 musl 的子进程做：调用者描述符表（含 CLOEXEC 的）的副本上按添加的次序做文件动作，再 close-on-exec；屏蔽字取
  调用线程的（或 SETSIGMASK 的），被忽略的处置留着（SETSIGDEF 的除外），其余回默认；SETPGROUP、SETSID、RESETIDS、nice 同 fork+exec；
  `posix_spawnp` 在动作之后照 `__execvpe` 查 PATH（EACCES 记着接着找，都没有时回最后一个 ENOENT 或 ENOTDIR，`ENOEXEC` 不退回 `/bin/sh`）。
  文件动作与查找由“代行线程”做：它的进程是替身（父进程的 pid，子进程的描述符、目录、身份、终端与将进的资源组；只在 SETSID 时是会话
  首进程，这时打开的第一个无主终端归子进程的会话，在子进程建好前不属于任何进程组），权限与“写要授予”按子进程算，睡眠与打断转给调用线程；调用期间调用线程的信号全屏蔽
  （SIGKILL、SIGSTOP 除外），同 musl：SIGSTOP 停住调用者、不打断动作的等待。能失败的都在建进程之前：失败时副本表关掉、取到的终端放开、
  预留还回，不留子进程；调用者被杀后不再做后面的动作；外部存储的 Restart 只重跑那一步（`step()`）。一次最多 4096 个文件动作
  （`SPAWN_MAX_ACTIONS`，多了 `ENOMEM`）。与 Linux 的小差别：文件动作里的 `/proc/self` 是父进程；子进程不继承调度策略与 CPU 集合；装了
  处理函数的 32–34 号信号回默认（musl 设成忽略）；调用者在调用中被杀就没有子进程（Linux 的子进程照样 exec）；SETSID 取到终端后、子进程建好前，终端上的 ^C
  与挂断不发给谁（Linux 发给已建好的子进程）。
- **setjmp/longjmp**。`setjmp` 保存一份展开后的栈快照；`longjmp` 用 JS 异常把栈展开到顶，再用快照倒带回 `setjmp` 处。Lua 的 `pcall`/`error` 就是靠它工作的。
- **execve**。展开当前程序，在同一个 Worker 里实例化新镜像，pid 不变；保存的 uid、gid 取有效的（`setImage`，各种起程序的路共用；盒里没有 set-ID 程序）。
- **动态装载**（`src/runtime/dl.ts`、`src/kernel/dl.ts`；方案与证据见 [dynamic-loading.md](dynamic-loading.md)）。`wali-cc -rdynamic` 链的程序能
  `dlopen()` 预处理过的共享库（侧模块，带 `dylink.0` 的 `.so`）：库的数据从 `mmap` 来、计入进程内存，函数在函数表的尾部；每个线程的实例
  各装一份，按 libc 里登记表（`__h5box_dl_registry`，在进程内存里，fork 复制、execve 丢掉）的同一顺序装，得到同样的地址与表下标。
  dlopen 返回之前，内核看各线程通道的状态字、必要时置它的信号字，确认其余线程都已装上或会在回到程序之前装上（线程个数不限）；内核为每个
  进程持有它装过的库（文件当时的内容与编好的模块），新线程、fork 的子进程、之后的进程不重读、不重编，文件之后怎样变都不影响已装的进程。
  fork 的子进程在同样的地址重新实例化各库、不重拷数据。没过 Asyncify 的库（默认）在栈上时 fork 得 `ENOSYS`、主程序的 setjmp 被拒；
  库可选过 Asyncify（`prepare-wasm --side-asyncify`），fork 与 setjmp 就能穿过它。装过带异常标签的库的进程，它的 Worker 不复用。
- **嵌入方管进程**（`src/kernel/service.ts`）。`spawn` 带 `openStdin` 时服务持有标准输入管道的写端（`writeStdin` 在管道满时等，`closeStdin` 后程序读到 EOF）；`kill` 的 pid 为负时发给进程组（同 kill(2)）；进程列表带 `pgid`、`sid`。宿主启动的进程各自是新会话和新进程组的首进程，连同它的后代成一个**命令组**（后代被 init 收养仍在组内）；`terminate`（`signalTree`）一次给组、后代和它领头的进程组发信号，循环到全部消失；`startCommand`/`endCommand` 让常驻 shell 的每条命令各成一组。组上可设资源上限（`src/kernel/limits.ts`：上限只在增长入口检查，CPU 时间由 `acct.ts` 每 10 ms 采样各线程通道的状态字，不进系统调用路径；见 [limits.md](limits.md)）。`box.exec` 与给 agent 的一层（`src/agent/`，只用公共 API，单独打包为 `dist/agent.js`；见 [agent.md](agent.md)、[agent-remote.md](agent-remote.md)）都建在这些之上。
- **内存回收**（`src/kernel/mempool.ts`）。浏览器每页只能同时持有约 120 个 Wasm 内存，退出进程的内存要等 GC 才释放，所以内核把用完的内存放进一个小池（≤ 8 个、合计 ≤ 128 MiB、单个 ≤ 64 MiB，都按写过的区间算：映像、交出过的与程序自己长出来的，`Mm.writtenRanges`；野指针写到这些之外的不算，见 process-start.md），给下一次 spawn、execve、fork 用（`maximum` 相同才复用）：给 exec/spawn 的在空闲时间里一片一片清零，给 fork 子进程的不清零、由父进程的内容盖住、余下的旧内容再清掉（细节与数字见 [process-start.md](process-start.md)）。能否复用由通道的 DEAD 标记判定：进程死亡时内核把各线程的通道状态换成 DEAD；线程只有在系统调用返回或本地等待（futex、sleep）结束时用 CAS 回到 IDLE 才会重入用户代码，CAS 失败就停住（`park()`；Worker 要留给下一个进程时才被叫醒、展开，见下一条）。死亡时每个线程都在系统调用或本地等待里，内存才可复用，否则交给 GC。池里没有合适的且新建失败时，先改用较小的最大值（逐次减半，不低于 64 MiB 和映像的初始大小：WebKit 按最大值算一页的额度，见[浏览器差异](#浏览器差异)的缺口 3；程序声明的最大值只是它导入的内存的上限，内核按实际的最大值管 `mmap`），这样的内存回到池里只给声明同一最大值的程序；仍不行才最多重试 2 秒再报 `ENOMEM`。
- **进程 Worker 复用**（`src/kernel/workerpool.ts`）。进程或线程干净结束时，内核把它通道的状态字换成 RELEASED，停着的线程在 `park()` 里抛 `ThreadReleased`，异常穿过 Wasm 栈回到 Worker 的事件循环，Worker 回到池子，下一个 fork、exec 或线程直接用（复用的 Worker 里实例化也快一个量级）。跑过 JavaScript 可执行文件的、映像或装过的库带异常标签（段或导入）的、在用户代码里被杀的照旧结束。Worker 堆里拖住的旧内存按内存的身份记账、有上限；安静 30 秒后用过的 Worker 全部结束。开关 `workerReuse`（默认开）；设计、界限、各浏览器的数字见 [process-start.md](process-start.md)。
- **信号**在系统调用边界和循环头（见[信号送达不做系统调用的线程](#信号送达不做系统调用的线程)）递送给 handler；默认动作（终止、停止）由内核直接执行，所以死循环的进程也能被 `SIGKILL`/`^C` 杀掉。
- **文件系统**（`src/kernel/fs/`）：VFS + 内存文件系统 + devfs + procfs。根文件系统是一个镜像文件，文件内容第一次打开时才按需下载（见下一节）；根文件系统上读入内存且未改动的空闲镜像文件内容按最近使用上限回收（默认 64 MiB，`imageCacheBytes`，计入 `/proc/meminfo` 的 `Cached`），可执行文件编译后优先释放 memfs 副本。页面的文件、OPFS、宿主目录和用户电脑上的项目目录可以挂进来，就地读写（见[外部存储](#外部存储大文件挂进-box)与 [local-dir.md](local-dir.md)）。
- **声音**（`src/kernel/dsp.ts`、`src/audio/`）：OSS 的 `/dev/dsp`，每个流一个共享内存里的环；页面（或 frame 的文档）按流的采样率建 AudioContext，AudioWorklet 直接读环（见 [audio.md](audio.md)）。
- **串口**（`src/kernel/serial.ts`、`src/serial/`）：用户在浏览器里授权的口（Web Serial）成 `/dev/ttyUSB<n>`。每个口一个内核的 `Tty`（行规程照旧），驱动是它的“硬件一侧”（`TtyPeer`）：改波特率等参数时关了重开浏览器的口，控制线、break、拔插照 Linux 的 usb-serial。驱动是按需的 `serial.js`（内核 Worker 用 `importScripts` 载，内核自己的类由入口交给它），第一次用 `box.serial` 或开机发现授权过的口时才载；页面一侧的选择框与 frame 里的条在 `serial.page.js`（见 [serial.md](serial.md)）。
- **出站网络**：内核不直接联网，经 `NetBackend` 交给 Wisp 网关、Node 直连或免网关的 fetch 网络（见[出站网络](#出站网络)与 [fetch-network.md](fetch-network.md)）。
- **Portal**（`src/portal/sw.ts`）。Service Worker 拦截 `/__portal__/<box>/<端口>/…`，转给拥有该 box 的页面，页面再对 box 的 TCP 端口发起 HTTP 请求。通过 Portal 加载的文档里用绝对路径引用的资源也会被路由回同一个 Portal。
- **持久卷**（`src/kernel/fs/volume.ts`）。要跨刷新保留的目录各挂一个卷（存放处由嵌入方给，如 IndexedDB）：内存里读写，后台按层增量落盘，再挂时按需读回（[volumes.md](volumes.md)）。根文件系统的其余部分每次启动从镜像重建；整个系统的状态用快照（[snapshots.md](snapshots.md)）。

## 根文件系统镜像

一个根文件系统发布为一个 `*.h5img` 文件。启动只读它的头和索引；文件内容在第一次打开时整块读出，只下载用到的部分。

**格式**（`src/kernel/fs/image.ts` 开头有完整说明）。三段，整数小端：

- 头，48 字节：魔数 `\x89h5img\r\n`、版本（3；1、2 是以前写的，照常读）、核对索引的 4 字节（版本 3：存储形式的索引的 SHA-256 的前 4 字节；版本 2：它的 CRC-32；版本 1 为 0）、索引和数据区的位置与长度。
- 索引：raw deflate 压缩的 JSON。`root` 是目录树，每项用短键（`n` 名字、`m` 含类型的 st_mode、`u`/`g` 属主、`t` mtime 毫秒、`s`/`o` 普通文件的大小和在内容流中的偏移、`l` 符号链接目标、`r` 设备号、`c` 子项按名字排序、`i` 硬链接键：同键的项是同一个 inode，只有树序第一项带属性，后面的项只有 `n` 与 `i`，多一个键整份镜像就不收；第一项没铺上的（在 `/dev`、`/proc` 这类留着的挂载点下）后面的名字也不铺）；`chunks` 是块表（每块 `[存储长度, 存储形式的 SHA-256（小写十六进制）]`，版本 1、2 是 CRC-32）；`id` 用作缓存键：`mkimage` 写的是内容的 SHA-256 前 128 位，内核导出的层是随机的。
- **镜像的摘要**：文件开头到索引结束这一段（头 + 存储形式的索引）的 SHA-256。嵌入方给了它（`boot({ rootfsSha256 })`、`box.mountImage(url, { sha256 })`），读到的每个字节都追得到它：头和索引直接比，每块按索引里的 SHA-256 比。盖住头是因为数据区的位置也在头里。怎样拿到、各种改法何时发现，见 [images.md](images.md) 与 [snapshots.md](snapshots.md)“格式与完整性”。v0.1.0 的 box 读不了版本 3（`unsupported version 3`）。
- 数据区：所有普通文件内容按“目录先放自己的文件、再递归子目录”的顺序拼成内容流（同一目录的文件相邻，相同内容只存一次），切成 256 KiB 的块，每块单独 raw deflate，压缩后不更小就原样存放（存储长度等于原长即为未压缩）。
- 支持普通文件、目录、符号链接、硬链接、字符/块设备、FIFO；套接字不入镜像。读入时校验全部字段（名字、类型、范围、深度 ≤ 2048、块表与数据区长度一致），损坏或截断的镜像在挂载前以 `EINVAL` 拒绝；块的 SHA-256（版本 1、2：CRC）不符或解压失败时那次读以 `EIO` 失败。

**构建**：`tools/mkimage.mjs`（库函数 `buildImage`/`writeImage`/`entriesFromDirectory` 加命令行），输入是宿主目录和/或条目列表，后者覆盖前者，写版本 3 并打印镜像的摘要（`sha256 <十六进制>` 一行；库函数的结果里是 `sha256`）。同样的输入（且同一 zlib）得到逐字节相同的输出；宿主目录默认属主记为 0，`--mtime`（默认取 `SOURCE_DATE_EPOCH`）统一时间。`node tools/mkimage.mjs --check [--sha256 <十六进制>] <文件>...` 像 box 那样读三种版本的镜像、核对每一块，说明里面有什么并打印摘要（版本 1、2 写“CRC-32 only”：摘要钉不住它们的块）；给了 `--sha256` 时还像给了摘要的 box 那样核对它；有损坏或对不上时退出码 1。`tools/mkrootfs.mjs` 用它生成演示用的 `demo/rootfs.h5img`，所有时间取 `SOURCE_DATE_EPOCH`（未设置时为 0），所以内容不变时镜像 id 与摘要都不变，浏览器里缓存的块继续有效。

**读取**（`image.ts`）：`ImageSource` 有两种实现：`HttpSource`（Range 请求；服务器忽略 Range 回 200 时改为整份下载后从内存读；每个响应都核对 ETag 和总长，文件在服务器上变了就报错要求刷新）和 `BytesSource`（内存中的字节，Node 与测试用）。`ImageReader`：

- 第一次读取 256 KiB（一个块，`HEAD_PROBE`）：头和（通常）整个索引；索引更大时再读一次剩余部分。这次读到的数据区开头留着（演示镜像里紧接索引的是 shell 的开头），后面读块时不再请求这部分。
  浏览器里 `boot()` 起内核 Worker 的同时由页面去要这一段，一个 206 随挂载交给内核，内核当作自己第一次读的结果、检查一条不少，不对就丢掉自己读（`src/shared/image-head.ts`、`HttpSource.adopt`），省一个串行往返；frame 模式下镜像在 frame 里读，页面一侧不预取（还没做）。
- 读文件时算出覆盖的块；内存里有的直接用，正在取的等同一个 Promise，其余的先查持久缓存，再把相邻的缺块合成一个 Range 请求。解压用 `DecompressionStream('deflate-raw')`。
  请求在网络层失败（含正文中途断开）或得 5xx、429、408 时隔约 100 ms、300 ms、1 s 再试（共 3 次，box 停了即止），仍不成才 `EIO`；
  ETag 变了、404、416、长度或 `Content-Range` 不对立刻 `EIO`。各次读互不等待：退避只让等同几块的读等着。
- 解压后的块放在按字节计的 LRU 里（默认 16 MiB）。
- 持久缓存是 Cache API（缓存名 `h5box-images`，经 `Platform.openCache` 注入，Node 下没有）：压缩块存在 `<镜像源>/.h5box-image/<id>/<块号>`；头和索引不放这里（嵌入方给了摘要时例外：按摘要存一份、核对过才用，[snapshots.md](snapshots.md)“格式与完整性”）：每次向服务器要（`cache: 'no-cache'`），304 时由浏览器的 HTTP 缓存给（Chromium；Firefox、WebKit 推断不缓存 Range 响应，每次重新下载）。`…/head?<镜像 URL>` 只记这个 URL 的块是哪个镜像的（`X-Image-Id`，空正文），镜像换了版本时据此在后台删掉旧 id 的块。这个缓存在 box 所在的源上，那里的 JS 都写得到：块与索引里的 SHA-256 对不上就丢掉、从源重取；HTTP 缓存它们写不进，所以换不掉镜像，见 [snapshots.md](snapshots.md)“格式与完整性”。

**挂载**（`src/kernel/fs/imagefs.ts`）：按索引直接构造 memfs 的目录、符号链接、设备节点，普通文件成为懒加载文件，加载器从镜像读出整个文件。镜像项替换同路径的已有项，目录合并，`/dev`、`/proc` 挂载点不动。memfs 仍是可写层：镜像里的文件可以照常改写、删除、改名、新建。每个镜像 inode 记下它在镜像里的位置（目录 + 名字）和 mode、mtime、size（快照的导出据此认出还是基础系统原样的项）。

**API**：浏览器 `boot({ rootfs: 'rootfs.h5img', rootfsSha256 })`；任意时刻 `box.mountImage(url | bytes | Blob, { sha256 })` 再挂一个镜像（返回 id、版本、摘要 `sha256`、项数、内容大小、耗时）；Node 下 `mountImage(kernel, bytes, { sha256 })`（`src/node/index.ts`），命令行 `h5box --image file.h5img`。摘要是 64 个十六进制数字，大小写都收，别的写法 `EINVAL`。`box.installFiles()`（按 URL 懒加载单个文件）保留。`scripts/serve.mjs` 支持 Range、ETag 和 304。

**测量**：`npm run build && node tests/e2e/image-bench.mjs`（Chromium，`scripts/serve.mjs`）。演示镜像（26 个文件，10.6 MiB → 3.4 MiB）冷启动到提示符 2 个请求 78 KiB，刷新后 1 个 304、0 字节；生成的镜像（10 036 个文件、10 698 项，70 MiB → 36 MiB）挂载 53–75 ms（含取索引），冷启动 3 个请求 165 KiB，读树深处一个小文件 1 个请求（一个块），刷新后同样只有 1 个 304。按 SHA-256 核对的代价（`tests/e2e/integrity-bench.mjs`，改前改后）见 [snapshots.md](snapshots.md)“格式与完整性”。

**层**：快照导出成的镜像是一层（版本 3；v0.1.0 导出的是版本 2），叠在它记下的镜像之上（按 id，版本 3 还记下它们的摘要 `lowerSha256`），多了 whiteout、不透明目录和对下层内容的引用，还可带本地目录挂载里 `local` 子目录的树（再挂同一路径时接回）；各种损坏与改动怎样发现，见 [snapshots.md](snapshots.md)“格式与完整性”。

**限制**：文件第一次使用时整份读入（大文件没有部分读取）；根文件系统上未改动且未打开、无映射与租约的镜像文件内容合计超过上限（默认 64 MiB，`imageCacheBytes`）时按最近使用释放并在下次使用时重读（编译后的可执行文件优先释放，侧模块与 memfs 写时复制共享同一缓冲）；没有独立的 overlay 文件系统，改动不会写回镜像。

## 能运行什么程序

内核实现的是 **WALI**（[WebAssembly Linux Interface](https://github.com/arjunr2/WALI)）：每个 Linux 系统调用是一个名为 `wali.SYS_<name>` 的 Wasm 导入，结构体布局与 x86-64 Linux 一致（指针为 32 位）。这是一个开放规范，LLVM（≥ 21，`wasm32-unknown-linux-muslwali` 目标）和 Rust（tier 3 `wasm32-wali-linux-musl`）上游都已支持，所以不需要自己维护编译器。

三种拿到可运行程序的方式：

1. **无 libc 的小程序**（本仓库的测试程序和自带 userland 就是这样写的）。包含 [`userland/include/wali.h`](../userland/include/wali.h)，用任意带 wasm32 目标的 clang 即可编译：

   ```bash
   npm run build:programs
   ```

2. **带完整 libc（musl）的真实软件**。用 WALI 工具链（LLVM ≥ 21 + [wali-musl](https://github.com/arjunr2/wali-musl)）编译，然后做一次预处理：

   ```bash
   node tools/prepare-wasm.mjs in.wasm out.wasm
   ```

   预处理用 Binaryen 给用到 `fork` 或 `setjmp` 的程序做 Asyncify，并在所有程序的循环头加信号检查（见[信号送达不做系统调用的线程](#信号送达不做系统调用的线程)）。工具链的镜像与各程序的构建脚本在 `tools/toolchain/`，在 Docker 里运行（[toolchain.md](toolchain.md)）；BusyBox、bash、git、curl、Python、FFmpeg、sqlite3 和 GNU 用户态（[userland.md](userland.md)）都是这样编的。

3. **现成的二进制**：`npm run fetch:apps` 拉取 WALI 项目预编译的 lua、vim、bash（它的 sqlite3 不再用：sqlite3 由 `tools/toolchain/build-sqlite3.sh` 自己编，与 Python、Node 同一个 SQLite）。lua、vim 已在 Chromium 里验证；**bash 尚未验证**。

4. **Rust 程序**：上游 Rust 的 `wasm32-wali-linux-musl` 目标配上镜像里的 wali-musl，在派生的镜像 `h5box-toolchain-rust` 里编，预处理与运行同 C 程序（[toolchain-rust.md](toolchain-rust.md)）；镜像里的 ripgrep、fd 是这样来的。

5. **WASI preview1 的程序**（`wasm32-wasip1`：wasi-sdk 的 C、Rust、Go、Zig、AssemblyScript 的产物，TypeScript 7 官方的 `tsc.wasm`）：不用本仓库的工具链，也不用预处理，
   加上执行权限就能直接运行。它们是普通进程，但接口只有 preview1 的 46 个函数（加 wasi-threads 起线程的 `thread-spawn`）：没有 fork、信号处理函数、自己建套接字（[wasi.md](wasi.md)）。

按需下载的程序在 `tools/userland.mjs` 一行一个登记，`tools/mkrootfs.mjs` 据此装进镜像、加命令的链接（[userland.md](userland.md)）。

## 开发与测试

```bash
npm run typecheck
```

```bash
npm test
```

```bash
npm run test:e2e
```

- `npm test`：单元测试和集成测试。集成测试在 Node 里启动真实内核，运行 `tests/programs/` 里的 C 程序（文件系统、进程、信号、setjmp、mmap、线程、套接字）和自带的 shell，包括模拟终端上的交互会话。
- `npm run test:e2e`：用 Playwright 在 Chromium 里打开演示页，像用户一样在终端里敲命令，并测试 JS API、Portal（含 iframe）、演示页 `/root` 的卷跨刷新保留、根文件系统镜像的按需下载与刷新后走缓存，以及 worker 脚本每次启动只下载一次。需要本机已安装 Playwright 和 Chromium。如果执行过 `npm run fetch:apps`，还会额外跑 Lua、SQLite、Vim。`BROWSER=firefox|webkit` 换浏览器，`STEPS=<正则>` 只跑部分步骤，`STEP_TIMEOUT=<秒>` 改每步上限（见[浏览器差异](#浏览器差异)）。
- 改了 `userland/` 或 `tests/programs/` 下的 C 代码后，用 `npm run build:programs` 重新编译（需要 clang 和 wasm-ld）。编译产物已提交，所以不改 C 代码就不需要 clang。
  产物的字节随 clang 的版本变：入库的程序是 clang 20 编的（2026-11-28 用 20.1.2 全部重编，`tests/programs/` 里除 `reuse.wasm`、`userland/` 里除
  `toolbox.wasm` 之外都逐字节相同；18、19 编出来的都不同），提交新编的程序前用同一个版本，免得别人重编时对不上。
- 调试时给内核传 `trace: true` 可以打印每一次系统调用。程序卡住时看 `box.processes()`：每个进程的 `threads` 给出各线程所在的内核调用和系统调用通道的状态（`idle`：在跑自己的代码；`request`：请求发出了、内核还没接手；`response`：内核答了、线程还没取走），由此分得出是哪一侧没动。
- 构建产物默认是压缩过的，并附带 source map（只有位置，不内嵌源码：发布包小一半，源码看仓库；12-05 用户定）；
  需要可读的输出时用 `node scripts/build.mjs --no-minify`。发布包的上限 2.5 MiB（`pack-dist.test.ts`；12-05 约 2.1 MB）。
- `npm run test:compat`：agent 常发的 494 条 shell 命令在跑脚本的 Linux 与 box 里各跑一遍，比较退出码与输出（约 5 分钟，`-- --save` 存基线）；`npm run profile:compat`：系统调用与进程启动的画像（约 45 分钟）。都不进 `npm test`，见 [compat.md](compat.md)。内核的统计开关 `KernelOptions.stats`（默认关）记每种调用的次数与内核处理时间。
- 期望必须来自 Linux 的测试程序（如 `tests/programs/limits.c`）用 `tests/programs/native/` 里 `wali.h` 的 Linux 版在真实 Linux 上编、跑，再在 box 里跑同一份（见那里的 README）。
- 跑在 box 里的第三方 npm 包不入库，是测试夹具：`node tools/nodejs/fetch-fixtures.mjs` 按 `tests/fixtures/<名字>/` 的 package.json 和 package-lock.json 把它装进 `node_modules/.cache/h5box-fixtures/<名字>/`，装法与 box 里一样（`npm ci --cpu=wasm32 --os=linux`，于是装上原生包的 Wasm 版）；要访问 npm registry。现有：`vite`（create-vite 9.3.4 的 vanilla 模板）、`vite-react-ts`（react-ts 模板加 `npm install -D vitest`）、`vite-vue-ts`、`vite-svelte-ts`、`standins`（镜像的替身要装的 lightningcss-wasm 与 TypeScript 6，测试用 `packedFixture()` 打成 tarball，由 box 里的最小 registry `REGISTRY` 提供，不连互联网）。缺夹具时用它的测试（`nodejs-vite.test.ts`、`nodejs-frontend.test.ts`、浏览器步骤 `60-vite`、`65-vite-react`）自己跳过。

### 构建与发布件

`npm run build` 写出 `dist/`：`h5box.js`（`boot()` 与公共 API）、`agent.js`（`h5box/agent`）、`lite.js`（精简 box 的页面一侧，
回退时才加载）、`kernel.worker.js`、`process.worker.js`、`lite.worker.js`、`portal.sw.js`、`portal.capture.js`（Portal 的文档截图时才载入，
见 Portal 的“截图”）、`display.js`（显示，`box.display.enable()` 时内核 Worker 才载入，见 [display.md](display.md)）、`display.bus.js`（显示的会话总线与文件选择 portal，盒里的程序第一次连总线时内核 Worker 才载入）、`audio.js` 与 `audio.worklet.js`（声音，程序第一次放声时页面或 frame 的文档才载入，见 [audio.md](audio.md)）、`screen.js`、`shell.js`、`desktop.js`、`webwin.js`、`display.worker.js`、`gpu.worker.js`、`gpu.webgpu.js`（显示在页面一侧的部分与 GPU，用到时才载入，见 [display.md](display.md)）、`agent.desktop.js`（`h5box/agent` 的桌面工具，第一次用到时载入）、`frame.html` 与 `frame.js`（frame 模式的专用源上要放的就是这一目录），各带 `.map`。嵌入方把整个目录放在同一个路径下即可（Worker 与 SW 按 `h5box.js` 的地址找）。

**发布件**（`npm run pack:dist`，`scripts/pack-dist.mjs`）：先清掉 `dist/` 重新构建，再把它打成 `release/h5box-dist-<版本>.tar.gz`
（版本取 `package.json`），旁边写 `SHA256SUMS`；不改 CI、不发 release。

- 包里是一个目录 `h5box-dist-<版本>/`：构建实际写出的全部文件，加 `LICENSE`、`NOTICE`、`LICENSES/`（`NOTICE` 指到的许可原文，整份）、`THIRD-PARTY-LICENSES.txt`、`MANIFEST.json`。
- `THIRD-PARTY-LICENSES.txt`：从各 `.map` 的 `sources` 认出打进去的 npm 包（另加 just-bash 自己的构建里带着的 re2js、ieee754，
  源码映射看不到它们），逐个写版本、许可、在哪些文件里，附上它安装时带的许可文件全文。现在是 `agent.js` 的 picomatch、ignore，
  `kernel.worker.js` 的 picomatch，`lite.worker.js` 的 just-bash（Apache-2.0）、re2js、ieee754、sprintf-js、diff、turndown，`portal.capture.js`
  的 @zumer/snapdom（MIT）。这些在 `NOTICE` 里原本只有名字、许可与版权行，许可全文以前不随产物走；打包时某个包没有许可文件，或 `NOTICE`
  没提到它，就报错停下（`scripts/licenses.mjs`）。
- `MANIFEST.json`：`{ name: "h5box-dist", version, commit, files: [{ path, bytes, sha256 }] }`，`commit` 是打包时的提交，跟踪的文件
  有改动时带 `-dirty`（并在 stderr 警告）。
- `SHA256SUMS`：第一行是包本身，其后是包里每个文件（`h5box-dist-<版本>/…`），即 `sha256sum` 的格式。下载后
  `sha256sum -c --ignore-missing SHA256SUMS` 核包，`tar -xzf` 解开后 `sha256sum -c SHA256SUMS` 逐个核文件。release 附件里的那一份
  在后面另接同一个 release 的其他附件（程序包与它的源码）各一行；没下载它们时，解开后也带 `--ignore-missing`。
- 可复现：条目按名字排序，属主 0:0、不带用户名与组名，时间都取 `$SOURCE_DATE_EPOCH`（没有就是提交的时间），gzip 头不带时间、
  系统字节固定为 Unix；tar 由 `tools/tar.mjs` 写（快照测量的夹具也用它），gzip 用 Node 自带的 zlib，不加依赖。同一个提交、同一套
  依赖（`package-lock.json`）下两次打包逐字节相同；不同版本的 Node 里 zlib 可能压得不同，那时包本身的 sha256 会变，里面每个
  文件的不变。v0.4.0 发布的包（提交 0b24a77，Node 22）23 个文件、2,752,907 字节（约 2.6 MiB；解开 10,262,409 字节、约 9.8 MiB，其中 `.map` 约 7.4 MiB），两次打包逐字节相同，解开后 `sha256sum -c --ignore-missing SHA256SUMS` 全部 OK（v0.3.0 的是 23 个文件、2,661,825 字节；v0.2.0 的 21 个文件、2,282,754 字节，没有 `portal.capture.js` 与它的 `.map`）。
- `--out <目录>` 换输出目录；`--no-build` 打现成的 `dist/`（浏览器测试在自己构建之后用）。退出码 0 写好，1 打不出（构建失败、
  `dist/` 是空的、缺许可），2 用法不对。
- 测试：`tests/integration/pack-dist.test.ts` 构建并打包两次，比较包与 `SHA256SUMS`，解开后 `sha256sum -c`，核清单、许可文件、
  tar 头（顺序、属主、时间）与 gzip 头；浏览器步骤 `tests/e2e/steps/88-dist-package.mjs` 打这一轮构建出的包、`sha256sum -c`、
  解开后只用 `scripts/serve.mjs` 托管它（演示镜像放在旁边），页面里用包里的文件起完整的 box 并经 `agent.js` 跑命令、起 frame
  模式的 box、在没有跨源隔离的页面上起精简 box。

## 参考与说明

- BrowserPod：[发布说明](https://labs.leaningtech.com/blog/browserpod-annoucement)、[1.0](https://labs.leaningtech.com/blog/browserpod-10)、[2.0](https://labs.leaningtech.com/blog/browserpod-20)、[架构深入](https://labs.leaningtech.com/blog/browserpod-deep-dive)、[Rust 支持](https://labs.leaningtech.com/blog/browserpod-rust)、[4.0](https://browserpod.io/blog/browserpod-40/)、[文档](https://browserpod.io/docs/overview)
- WALI：[仓库](https://github.com/arjunr2/WALI)、[规范](https://wasm-thin-kernel-interfaces.github.io/WALI/specification/)
- 本仓库以 Apache-2.0 许可发布（见 `LICENSE` 和 `NOTICE`）。构建工具依赖 Binaryen、esbuild、TypeScript；演示页面使用 xterm.js。
- 本仓库的其他文档：现状与路线图 [status.md](status.md)；给外部 agent 的执行沙箱 [agent.md](agent.md)、跨连接与 MCP [agent-remote.md](agent-remote.md)；免网关的出站网络 [fetch-network.md](fetch-network.md)；本地目录 [local-dir.md](local-dir.md)；资源上限 [limits.md](limits.md)；宿主命令 [host-commands.md](host-commands.md)；快照 [snapshots.md](snapshots.md)；审计记录 [audit.md](audit.md)；进程启动与 Worker 复用 [process-start.md](process-start.md)；GNU 用户态与按需程序 [userland.md](userland.md)；按清单打镜像 [images.md](images.md)；命令兼容与系统调用画像 [compat.md](compat.md)；工具链 [toolchain.md](toolchain.md)、[toolchain-rust.md](toolchain-rust.md)；Node.js 的原生插件与调试 [node-addons.md](node-addons.md)、异步上下文 [node-async-context.md](node-async-context.md)、`node:sqlite` [node-sqlite.md](node-sqlite.md)。

## Portal：流式响应、原始连接与 WebSocket

**内核侧**（`src/kernel/net/http.ts`，`KernelService` 的 portal 段）。宿主连到 box 的 TCP 端口（`NetStack.connectFromHost`）后得到一个流（宿主不能等：端口的队列满了也照样排进去，见“出站网络”的“box 内的监听队列”），用编号指代：`connectPort(port)` 是原始连接，`httpOpen(port, req)` 发出一个请求、`httpHead(id)` 等响应头；之后 `streamRead`（空数组表示结束）、`streamWrite`、`streamShutdown`（半关闭）、`streamClose`。`HostConnection` 是宿主这一端：读在关闭时立即返回，写等到 box 收下为止。`HttpExchange` 按 Content-Length、chunked（含扩展和 trailer）或“读到连接关闭”去掉正文的分帧；HEAD、204、304 没有正文，跳过 1xx 中间响应，没被要求却回 101 时报错；正文一结束就关连接，所以 keep-alive 的服务器也不会让请求挂住。请求里逐跳头（Connection、Upgrade、Host 等）不转发，固定带 `Accept-Encoding: identity` 和 `Connection: close`，请求体仍整体发送。

**背压**：内核只在页面要数据时才从套接字读（每次至多 64 KiB），所以服务器最多领先读者一个套接字接收缓冲（256 KiB）加一次读，写满后在 `write` 里阻塞。读者取消、fetch 被中止或 iframe 关闭时页面调用 `streamClose`，服务器随后读到 EOF 或写得到 `EPIPE`。注意 Chromium 的 `fetch()` 即使脚本不读也会把响应体全部读进内存（对普通网络服务器同样如此，实测 64 MiB），所以经 SW 的 `fetch()` 里，服务器只在浏览器这一侧不再收时才停下；`box.fetch` 的流没有这个问题。

**页面侧**（`src/portal/client.ts`）。`box.fetch(port, { stream: true, signal })` 在响应头到达时返回，`body` 是按需拉取的 `ReadableStream`；不带 `stream` 时结果与以前相同（整份正文，30 秒超时，错误码不变），只是改为在同一条流上读完。`box.connect(port)` 返回 `{ readable, writable, closed, close() }`：关闭 `writable` 是半关闭，取消 `readable` 或中止 `writable` 关闭整个连接，两端都结束时自动释放。被丢弃且没读完的响应体由 `FinalizationRegistry` 兜底关闭。

**Service Worker 协议**（`src/portal/protocol.ts`、`sw.ts`）。SW 不再把请求广播给所有页面，而是先问“谁拥有 box X”（每个窗口一个 MessageChannel，拥有者回 `owner`，10 秒无人认领回 502；列出之后已经不在的窗口跳过，WebKit 往它发消息抛 `NotFoundError`），再在该通道上发 `fetch`。拥有者把响应体作为可转移的 `ReadableStream` 交回（不能转移流的浏览器退回整体字节），SW 再经一个 `highWaterMark: 0` 的中转流交给浏览器，背压和取消因此一路传到内核；`event.waitUntil` 让 SW 活到正文结束，请求的 `signal` 中止时 SW 发 `cancel`。

**Portal 的名字**（`protocol.ts` 的 `Portal`、`portalAt`、`portalName`）：`<box>/<端口>`，地址、垫片的属性、SW 记住的客户表（与它在 Cache 里的
那份）、前端路由的前缀都按它。应用包的 `<box>/app/<id>` 删掉之后不再认：Cache 里记着这种名字的旧客户读回时丢掉，`/__portal__/<box>/app/…` 是站点自己的。

**WebSocket**（`src/portal/websocket.ts`）。`BoxWebSocket` 在任意字节流上实现 RFC 6455 客户端和浏览器的 `WebSocket` 接口：握手（Sec-WebSocket-Key/Accept，SHA-1 用 `crypto.subtle`，子协议协商，拒绝未请求的扩展）、带掩码的帧、文本（严格 UTF-8）与二进制（`binaryType` blob/arraybuffer）、分片重组（中间可夹控制帧）、自动回 pong、关闭握手（关闭码与原因校验，服务器 5 秒不回应按 1006 处理）、`bufferedAmount`。不支持扩展（无压缩）。`box.webSocket(port, path, protocols, { headers })` 把它接在 `box.connect` 上。

**WebSocket shim**（`src/portal/shim.ts`）。SW 看不到 WebSocket，所以它给经 Portal 导航得到的 HTML 文档（`mode: navigate` 且 `text/html`）在开头插入 `<script src="<SW 脚本自身>" data-h5box-portal="<box>/<端口>">`：放在 BOM、空白、注释和 doctype 之后，不改变文档模式；同一个脚本在页面里运行时不注册 SW，而是替换 `window.WebSocket`，并让前端路由在根上（见下文“前端路由”）。同源 URL（即 Portal 文档自己的服务器，含 `/__portal__/<box>/<端口>/…` 形式和相对路径）改走 box：shim 把一个 MessagePort 发给 SW，SW 找到拥有者后把端口转交，拥有者打开 `box.connect` 并把 `readable`/`writable` 转移给文档，之后 SW 不再参与；握手带 `Origin` 和 `document.cookie`。其他 URL 交给浏览器原生的 WebSocket，`instanceof WebSocket` 对两者都成立。文档在用连接期间持有一个 Web Lock（名字随请求交给拥有者，拥有者也去申请它）：WebSocket 关闭或文档消失（iframe 被移除、导航离开）时浏览器释放锁，拥有者随即关闭连接。MessagePort 的关闭和 `pagehide` 都不可靠（实测 Chromium 里被移除的 iframe 的连接不会因此关闭），所以用锁。CSP 头里有 nonce 时插入的脚本带上同一个 nonce。

shim 不覆盖的情况：文档创建的 Worker（里面仍是原生 WebSocket）；不是 HTML 的入口（SVG、PDF、经 `fetch` 取回再写入的 HTML、`srcdoc`、`about:blank` 和 `document.write` 出来的文档）；CSP 既不允许本源脚本也没有 nonce 的页面；在 shim 运行前保存了 `WebSocket` 引用的代码不存在（shim 是文档的第一个脚本）。HttpOnly cookie 和服务器经 Portal 设置的 cookie 不会出现在握手里（SW 构造的响应不能设置 cookie，这是 Portal 原有的限制）。

**前端路由**（`src/portal/routing.ts`）。history 模式的路由（React Router、Vue Router）按 `/`、`/about` 写路由表，Portal 文档的地址却带着 `/__portal__/<box>/<端口>` 前缀，一条也不匹配。所以 Portal 文档在 frame 里（预览，frame 模式下也是）时，第一个脚本在应用运行前用 `history.replaceState` 去掉前缀：应用看到的路径与在根上一样，不用配 `base`、`basename`。

去掉前缀之后，SW 认不出不带前缀的导航属于哪个 Portal（实测三家，复现在 `tests/e2e/browser-quirks.mjs`）：Firefox、WebKit 导航的 `FetchEvent.clientId` 总是空的，`replacesClientId` 三家都没有；Chromium 给的是被替换的那个文档，不论导航由谁发起（同源父页面改 iframe 的地址、地址栏也一样）；referrer 去前缀后与宿主自己的地址无从区分。所以前缀由文档自己补回，SW 只认 URL 的前缀和带前缀的 referrer，不再按 clientId 认导航（顺带修掉 Chromium 里在顶层 Portal 标签页的地址栏输入宿主的 `/about` 会进 box 的问题）：

- 文档在自己的 frame 里发起的跨文档导航（点链接、`location.href`、`location.reload()`、GET 与 POST 表单，含同源父页面用脚本对它的导航）：在 Navigation API 的 `navigate` 事件里取消，改去带前缀的地址（POST 按事件的 `formData` 重新提交，`enctype` 照原表单；重载先把当前条目改回带前缀再 `location.reload()`）。嵌入页面自己的链接、表单指向这个 frame 的（`sourceElement` 不在本文档里）不动，到宿主的服务器。
- 打开到别处的链接（`target` 是别的窗口、Ctrl/Shift/Meta/中键、`download`）在点击的那一刻带上前缀；`window.open`、`Worker`、`SharedWorker` 的同源地址加前缀（Worker 的请求于是凭 referrer 认得出 Portal；WebKit 按 URL 在文档之间共用 Worker 脚本，两个 Portal 的 `/worker.js` 也会混用，见“浏览器差异”）。
- 文档离开时（`beforeunload`）把自己的会话历史条目改回带前缀，后退、前进回到 box。不用 `pagehide`：WebKit 在因后退而离开时，`pagehide` 里的 `replaceState` 改不到那个条目。
- SW 这边：子资源按发请求的客户端认（文档导航的 `resultingClientId`、Worker 脚本请求的 `resultingClientId`），再按带前缀的 referrer。客户端表另存一份在 Cache（`h5box-portal-clients`，60 秒后清掉已不在的客户端）：浏览器会停掉空闲的 SW，重启后内存里的表是空的，而去了前缀的文档没有别的东西说明自己属于哪个 Portal（SW 的 `clients.matchAll()` 给的 `Client.url` 也说明不了：文档 `replaceState` 之后，Chromium 153、Firefox 155、WebKit 26.6 给的都还是载入时的地址，`browser-quirks.mjs`）；重启后表读回来之前，不认识的客户端的请求等它读完（宿主自己的请求这时经 `fetch()` 转发）。Portal 交付的子资源加 `Cache-Control: no-store`（WebKit 的内存缓存按 URL 把前一个文档取过的资源直接给后一个文档，包括另一个 Portal 同路径的资源）。box 里的服务器回的 `Location`（`/login`、`/dir/` 这样的重定向，相对地址或 `http://localhost:<端口>/…`）改写成 Portal 的地址，否则重定向就出了 Portal。

顶层标签页（演示页非 frame 模式下的 Portal 链接、Portal 文档里 `target=_blank` 的链接）**不去前缀**：从浏览器工具栏刷新、地址栏回车都不经过文档，SW 无从知道一个不带前缀的地址属于 box（实测：工具栏刷新请求的就是去了前缀的地址，Firefox、WebKit 的 clientId 为空，Chromium 的 clientId 与在这个标签页里打开宿主的 `/about` 时相同），去了前缀就会在刷新时打开宿主的页面。顶层里应用照旧看到前缀（同改动前），文档发起的导航仍补上前缀；要在根上，用 `box.share`（经中继的地址本来就在根上）或项目自己配 `base` 加 `basename`。没有 Navigation API 的浏览器不去前缀（实测的 Chromium 153、Firefox 155、WebKit 26.6 都有）。

认不准、落到宿主的服务器的情况（不接管）：Portal 文档里同源的子 iframe（`<iframe src="/x">` 或相对地址：子 frame 的导航由浏览器发出，SW 只看到去了前缀的 referrer）；右键“在新标签页打开”、把链接拖出去；`target` 到别的窗口的表单；跨源的嵌入方（frame 模式）把预览导航到 frame 源上不带前缀的地址。另外：应用自己用 Navigation API 的 `intercept()` 做路由的，同源导航会先被这里取消、变成整页导航（主流路由用 History API，不受影响）；导航没有真正发生时（服务器回 204、下载、`beforeunload` 提示后留下；WebKit 的 `beforeunload` 先于 `navigate` 事件，被别的监听者取消的导航也算），文档的地址带着前缀，直到应用下一次 `pushState`；WebKit 里 POST 得到的文档上 `pushState` 出来的条目，在文档换掉后再后退到它时，WebKit 有时把它当跨文档导航（重新 POST 到不带前缀的地址）。

**测试**：浏览器步骤 `tests/e2e/steps/42-portal-routing.mjs`（box 里两个 Python 写的单页应用服务器，任何路径回同一个页面，没有 Python 时跳过）：首屏按 `/` 匹配；`pushState` 后重载仍是应用、仍在该路由；点链接、`location.href`、后退、深链接、`target=_blank` 都到同一台服务器；每个文档的样式表、模块、`fetch`、Worker、`import()` 按绝对路径都到它自己的服务器；两个 Portal 同在 `/about` 不串；普通静态页的相对链接、服务器的目录重定向、GET 与 POST 表单；演示页自己的 `/about`（预览里演示页的链接、iframe、标签页）到演示页的服务器；顶层标签页保留前缀，点链接与刷新仍到 box；Chromium 里停掉 SW 后（DevTools 协议）去了前缀的文档仍认得出。`tests/e2e/demo-smoke.mjs` 的 `routing()`：create-vite 的 react-ts 模板加 `react-router-dom`，开发服务器在预览里首屏、切路由、重载后仍在该路由。

**嵌入方追加的 CSP**（`box.enablePortals({ csp })`，`PortalOptions.csp`；frame 模式与不用 frame 都有，不用 frame 时照旧再给 `serviceWorkerUrl`）。

```js
await box.enablePortals({
  csp: "default-src 'self'; connect-src 'self' https://api.example wss://api.example; img-src 'self' data:; " +
    "worker-src 'none'; frame-src 'none'; form-action 'self'; base-uri 'self'",
});
```

- **做什么**：这个 box 的每个 Portal 响应多一条 `Content-Security-Policy`，排在 box 里服务器的头之前，服务器的头原样不动（它自己的 CSP 照常生效）；SW 自己替 box 回的错误页（502）也带。浏览器对一个响应的每条策略都执行，所以只能收紧：预览页的 fetch、XHR、`sendBeacon`、WebSocket、EventSource、图片、脚本、样式、字体、媒体、Worker（从 URL 起的 Worker 的策略来自它的响应，也带着这条；blob: 的继承创建者的）只能去它放行的地方。经 WebSocket shim 连 box 自己服务器的连接不出浏览器，不归 `connect-src` 管；shim 是同源的外部脚本（`portal.sw.js` 自己），策略的 `script-src`（没有时 `default-src`）要放行 `'self'`，否则它加载不了，预览页里连 box 自己服务器的 WebSocket 就不通。浏览器步骤（`40-portal-csp`，Chromium 153）实测：带 `script-src 'self'`、`connect-src 'self' …` 时预览页 `new WebSocket` 连 box 里服务器的回显照常收发（嵌入页面上的 box 与 frame 里的都是）；`script-src` 换成 `'unsafe-inline'` 后垫片被拦下（控制台 `Loading the script '…/dist/portal.sw.js' violates … "script-src 'unsafe-inline'"`），`WebSocket` 还是浏览器自己的，连到 Portal 所在源的真实服务器，握手失败（`Unexpected response code: 404`），页面得到 `error` 事件。
- **怎样传到追加它的地方**：`enablePortals()` 把它放进 Portal 的 SW 的注册地址（`portal.sw.js?csp=<编码后的策略>`，`protocol.ts` 的 `portalWorkerUrl`）：不用 frame 时嵌入页面注册，用 frame 时随 `portals` 请求交给 frame 页面、由它注册。SW 从自己的 `location` 读出，`sw.ts` 的 `boxResponse()` 是它替 box 发出的每个响应的唯一出口（带前缀的、按 referrer 或 client 路由的、SW 重启后从缓存恢复的 client 的，以及它自己的 502），在那里把策略放在头列表的第一位；拥有者交回服务器的头原样，谁答 SW 的 `OwnerQuery` 都一样。注册里有等着接手的 SW 时，正在服务的 SW 加的是等着的那个的（见“换策略”）。插进文档的 shim 用不带策略的地址。单元测试（`tests/unit/portal.test.ts`）在假的 SW 运行时里逐一过这些路径，并核对 `sw.ts` 只在 `boxResponse()` 里造 `Response`：以后加新的响应种类绕不过它。编码后的地址最长约 12 KB（4096 个都要转义的字符），限制请求行的服务器（nginx 默认 8 KB）要放宽，否则注册失败、`enablePortals()` 报错。
- **SW 重启后**：策略在注册里，浏览器结束空闲的 SW、有请求时再起，照样有；拥有者不在（box 关了、页面没了）就是带着策略的 502。浏览器步骤里经 DevTools 协议停掉两个 SW（嵌入页面源上的与 frame 源上的，`runningStatus` 先 `stopped` 再 `running`）再取：停之前载入的文档不带前缀的子资源（client 从 SW 的缓存读回）、带前缀的、新打开的预览都带，都生效。
- **一个源一条策略**：同一个 SW 注册管这个源上所有 box，策略以这个源上最后一次 `enablePortals()` 为准：给了不同的（包括不给）就重新注册、覆盖旧的，不报错；与现在的相同时注册不变（不重新安装）。被换掉策略的 box 在 `onLog` 收到一条 `warn`（新 SW 安装时告诉这个源上的各窗口，frame 模式经 frame 回到嵌入方）。这是行为变化，以前每个 box 各一条：同一个源上的页面要给同一条策略，要不同的就分到不同的源（frame 的子域名，见“隔离的源”的部署）。不报错，是因为嵌入方升级换了策略时，访客还开着的旧标签页不能把新标签页卡住；这样做安全，是因为能注册 SW 的只有拥有者一侧（见“信任模型”）。
- **换策略**：注册换成新的脚本要安装、激活；旧的 SW 还有请求在途时浏览器让新的等着（Chromium 在请求不断时一直等，见下）。所以正在服务的 SW 一看到注册里有装好、等着接手的 SW，就改加那个的策略（仍只来自注册）。`enablePortals()` 先静等新 SW 接手至多 3 秒，再问正在服务的 SW 加的是哪条（`PolicyQuery`），不一致就再问；10 秒内仍不一致以 `ETIMEDOUT` 拒绝，问不出（`portal.sw.js` 比 `h5box.js` 旧）以 `EOPNOTSUPP` 拒绝。于是从有到有的切换中没有一个响应不带策略，`enablePortals()` 返回之后的都是新的（浏览器步骤：预览页不停地取，换策略前后 box 的每个响应都带旧的或新的，返回之后取的都是 box 的、新的；Firefox、WebKit 接手那一刻转给源上服务器的不是 box 的响应，见下）；从有到无是嵌入方自己要的。先静等再问：旧 SW 正在处理消息时新的装好，Chromium 就让新的一直等到这个源上下一次导航，而那次导航交给旧的、旧的随即被换下，异步回答的导航就永远不结束（不依赖 h5box 的复现在 `tests/e2e/browser-quirks.mjs`，Chromium 153 本机与工作站各 3 次里 2 次复现，另 1 次新 SW 在请求当中就接手了）；Portal 的导航都是异步回答的，所以换策略时预览页正忙，接下来第一次导航可能卡住，重新载入就好。Firefox 155、WebKit 26.6 不像这样一直等（`browser-quirks.mjs` 里请求停下 2 秒内都已接手），但接手那一刻旧 SW 上还没答完的请求被转给源上自己的服务器（工作站上本批的步骤运行里，Firefox 换策略 5 次有 4 次碰上：3 次记下是源上服务器的 404，另 1 次在加这个区分之前，只记下没有策略；WebKit 5 次里 1 次，控制台里是那两个地址的 404）（测试里是它的 404，不带策略，不是 box 的响应；部署里是嵌入方服务器对这个地址的回答），那一刻的预览请求因此落空，同样重新载入就好。
- **版本**：frame 的回复里带它的 SW 说的策略和 `worker: true`；与要的不一致，或者不是 SW 说的（`frame.js` 比 `h5box.js` 旧：不懂 csp 的，或者 v0.2.0 那样由 frame 页面自己往响应里加、预览页冒充得了的）时 `enablePortals()` 以 `EOPNOTSUPP` 拒绝。`portal.sw.js` 比 `h5box.js` 旧时问不出策略，10 秒后 `EOPNOTSUPP`（frame 模式下由 frame 报出，错误码随回复带回）。部署时 frame 的源上 `dist/` 的文件要来自同一个版本（与嵌入方打包的 `h5box.js` 不一致时还有“frame 没了”一节说的后果）。
- **前提：策略不放行同源的 worker 脚本**。同源的页面读得到注册地址，改不了：改要重新注册，而 `serviceWorker.register` 受文档自己的 CSP 的 `worker-src` 管（回落 `worker-src` → `child-src` → `script-src` → `default-src`）。浏览器步骤里预览页注册一个不存在的同源脚本，看服务器收没收到这个请求（收到即放行，得 404 的 `TypeError`）：

  | 预览页的策略 | Chromium 153 | Firefox 155 | WebKit 26.6 |
  | --- | --- | --- | --- |
  | `worker-src 'none'` | 拦下（`SecurityError`），服务器没收到 | 同左 | 同左 |
  | `worker-src blob:`（blob: 的 Worker 照起） | 拦下（`SecurityError`） | 同左 | 同左 |
  | 没有 `worker-src`、`child-src`，`script-src 'self'` | 放行，服务器收到（`TypeError`） | 同左 | 同左 |

  所以这条策略守得住要 `worker-src 'none'` 或只放 `blob:`（blob: 的 Worker 继承策略），或者没有 `worker-src`、`child-src` 时 `script-src`（再没有时 `default-src`）不放行同源的地址；`'strict-dynamic'` 放行不是解析器插入的脚本，也算放行（按规范）。放行了的，预览页可以先注销、再用别的 `?csp=`（或不带）注册 `portal.sw.js`。`enablePortals()` 见到这样的策略在 `onLog` 记一条 `warn`（`portalPolicyLeak`，把 host 源一律当作放行同源）。
- **校验**（`portalPolicyError`）：不是字符串、空、超过 4096 字符、含不可打印的或非 ASCII 字符（CR、LF、NUL、制表符……：能注入别的头）、含逗号（变成两条策略）或双引号（浏览器按逗号拆头列表时双引号里的逗号不拆，会把后面服务器的策略并进来）都以 `EINVAL` 拒绝，什么也不注册。

**信任模型**：这条 CSP 是给写得不小心或被诱导（比如模型被提示注入）的预览页加的一道限制，挡住它常见的出网方式；它不是边界，存心绕过的页面绕得过去。核对过的事实与绕法（“实测”是浏览器步骤 `40-portal-csp`，三家都跑，停 SW 的一步只在 Chromium；其余是按规范与文档的判断）：

- 预览页与 box 的 frame 同源（Portal 的 URL 在 frame 的源上），同一个嵌入页面下同一分区；不用 frame 时与嵌入页面同源。
- 同源的窗口互相能脚本访问，访问到的窗口用它自己的策略：实测 frame 模式下预览页能访问同一 box 的别的预览页，访问不了 frame 页面（`frame.html` 带 DIP，在自己的 agent cluster 里，抛 `SecurityError`）；Firefox、WebKit 不支持 DIP，预览页能操纵 frame 页面（实测，`56-frame-reach.mjs`；经它调内核只剩 frame 自己的调用，见 [desktop.md](desktop.md)“网页窗口/安全”），借它的 `fetch` 就能去 frame 的策略放行的地方（网关、`connect`、fetch 网络的主机，即 box 本来能去的地方），也能借它重新注册 SW（frame 的 `worker-src` 放行 `portal.sw.js`）、换掉或去掉这条策略。不用 frame 时预览页能操纵嵌入页面本身（实测）。
- 能读写这个源的 IndexedDB、Cache、localStorage，能 `navigator.serviceWorker.getRegistration()` 再 `unregister()`：这些不归 CSP 管。注销后新的导航都到 frame 的源的服务器，Portal 停摆（拒绝服务）。
- 能注册 SW 的只有拥有者一侧：不用 frame 时是嵌入页面，用 frame 时是 frame 页面（它只认 `parent` 的 `FrameStart`，只按嵌入方的 `portals` 请求注册）；预览页被它自己的 `worker-src` 拦着（上表，三家实测）。SW 脚本的请求不经 SW，只能来自这个源的服务器（推荐的部署里那只有 h5box 的文件），所以预览页即使放行了也注册不了自己写的 SW，只能换 `portal.sw.js` 的 `?csp=`。“一个源一条策略、后注册的生效”因此只让拥有者一侧换策略；例外就是上一条说的：Firefox、WebKit 里预览页借 frame 页面，不用 frame 时借嵌入页面。
- **我们这边堵上的**：冒充拥有者（预览页替一个自编的 box id 抢答 SW 的 `OwnerQuery`，再把自己导航到那个 box 的地址，拿到自己准备的同源文档；以前这个文档不带策略，能起 Worker、能向别的主机发请求，只靠自我导航，`frame-src 'none'`、`sandbox` 都挡不住）：策略由 SW 按注册加，谁答都带（实测：那个文档向别的主机的 `fetch` 被拦、Worker 起不来、注册 SW 被拦）；抢答真 box 的 id 也一样（同一个出口，没有单独测）。不带前缀、按 referrer 路由的导航带（实测）。SW 重启后（策略在注册里，实测）。注入别的头（校验）。服务器的头削弱或吞掉这条（排在最前、没有逗号与双引号；服务器的策略只能再收紧）。`frame.js` 旧于 `h5box.js`（回报不是 SW 说的即拒绝）。换策略的空档（正在服务的 SW 加等着接手的那个的，实测）。
- **嵌入方用这条 CSP 能堵的**：
  - 同源但不是 Portal 响应的文档（frame 的源上的 404、静态文件）没有这条 CSP，预览页把它放进子 iframe、借它的窗口 `fetch`，就到了别的主机：实测能到；带上 `frame-src 'none'`（或 `child-src 'none'`）就挡住（实测）。`about:blank`、`srcdoc`、`blob:` 的子文档继承这条，不算。
  - 弹窗：`window.open` 一个同源地址得到顶层页面（第一方分区，没有这个 SW），同样不带 CSP；CSP 管不了 `window.open`，在策略里写 `sandbox allow-scripts allow-same-origin`（不给 `allow-popups`），或者给预览的 iframe 加同样的 `sandbox` 属性（未实测）。
  - 表单：`form-action`、`base-uri` 不回落到 `default-src`，要单写。
  - 重新注册 SW：`worker-src 'none'`（或只放 `blob:`），见上面的“前提”。
- **堵不上的**：
  - 导航本身：页面把自己导航走（`location = 'https://x/?<数据>'`、链接、`<meta http-equiv=refresh>`），数据在 URL 里带走；CSP 没有管导航的指令（`navigate-to` 没有实现），嵌入方只能事后从 iframe 的 `load` 看出来。
  - CSP 管不到的出口：WebRTC（`RTCPeerConnection` 连任意 STUN/TURN 主机）、DNS 预解析（未实测）。
  - 违规报告：box 里服务器自己的 CSP 可以带 `report-uri`、`report-to`（和 `Reporting-Endpoints` 头），报告发往那里，不受这条的 `connect-src` 管，页面自己制造违规、把数据放进被拦的地址就送出去了。要堵得删服务器的报告指令，与“只追加、不改服务器的头”相违，所以不做。
  - 存心的页面：先注销 SW 再造同源文档；Firefox、WebKit 里操纵 frame 页面（借它的网络，或借它重新注册 SW 换掉策略）；不用 frame 时与嵌入页面同源，这条 CSP 对它毫无意义；策略放行同源 worker 脚本时注销再用别的 `?csp=` 注册；把同一个嵌入页面里另一个同源预览导航到这个源上不是 Portal 的地址，再脚本访问它（用自己文档里 `target` 指向它的链接或表单，`routing.ts` 不接管别的文档的元素发起的导航，`frame-src` 也管不到已有的 iframe 的导航；按规范推断，未实测）。同一个源上的 box 共用最后一次给的策略，要不同的策略就分到不同的源。

**按端口停服务**（`box.stopPortal(port, { graceMs })`，`KernelService.portService`）：给预览列表每个端口一个“停止”，按端口停掉在监听的程序，连同起它的那条命令。

- **`PortalInfo.pid`**：让这个端口开始监听的进程（调用 `listen()` 的那个），内核在 `listen` 事件里带出，`enablePortals()` 补报已在监听的端口时用页面按事件记下的。它是服务器本身，不是起它的 `npm`、shell。宿主自己的套接字为 0；frame 的 `dist/` 比 `h5box.js` 旧（事件里没有 pid）时也是 0。
- **结束谁**：持有这个端口监听套接字的每个进程（fork 之后共用一个的、`SO_REUSEPORT` 的几个，都算）各自往上找根：父进程存在、不是 init、与它在同一个组（`limits.ts` 的组，`box.usage()` 的 `group`：宿主起的进程各一组，`box.exec()`、`box.run()`、agent 的后台任务；shell 会话的每条命令一组，`box.startCommand()`；进程出了树也不出组），又不是终端的 shell（有终端的会话首进程：嵌入方终端里交互 shell 起的作业都在它的组里），就继续往上，停下处是根。结束根和它所起的，范围同 `box.terminate(根)`：它的后代、它领头的进程组，宿主起的还有它的整个组。先 SIGTERM（停住的补 SIGCONT），`graceMs`（默认 2000）后还在的 SIGKILL（`exec.ts` 的 `endProcesses`，按开始时列出的进程号，父进程先走、被 init 收养的也跟得上）。
- **例子**（`tests/integration/stop-portal.test.ts` 各一条）：
  - 会话里 `npm run dev &`：根是 npm（父进程会话 shell 在自己的组里，不在这条命令的组），npm 与它经 `sh -c` 起的 node（sh 没把自己换成 node 时还有 sh）一起走；会话 shell、这个会话里别的端口的服务都不受影响，下一条命令照常。
  - `box.exec('npm run dev')`：根是 exec 起的进程（父进程是 init），整条命令结束，exec 的 Promise 以 `SIGTERM` 落定。
  - 一条命令里 `(cd a && srv) & (cd b && srv) &`：两个子 shell 的父进程都是会话 shell，只停对应的那个。
  - 同一父进程起的两个服务（脚本里 `srv1 & srv2; wait`）：根都是这个脚本，一起停；要分开停，各起在自己的命令里。
  - 双重 fork 交给 init 的守护进程：根是它自己，只停它和它的后代，它那条命令里别的不受影响。
  - 终端里交互 shell 起的作业：根是 shell 下面那一层（作业的首进程），shell 不停。终端里再开一层交互 shell（不是终端的控制进程）时，根会是那层 shell，它被一起停掉。
- **为什么不靠进程组**：agent 的会话 shell 不在终端上，没有作业控制，`npm run dev &` 起的后台进程不另起进程组，与会话 shell、会话里别的后台服务同组（测试里核实：会话 shell 和两条命令起的后台服务 pgid 都是 shell 的 pid）。嵌入方拿进程组号 `box.kill(-pgid)` 会连别的服务一起停（会话 shell 自己是交互式的，忽略 SIGTERM）。组是 box 自己记的“谁起的”，按命令分，正合用；终端里有作业控制，作业的边界在终端 shell 之下，规则里单独停在它下面。
- **何时返回**：端口不再监听才 resolve（`onPortalClosed()` 已照常报过一次，内核的事件先于调用的结果到），值是被结束的进程号（开始时还活着的，升序）。没人监听：`[]`，停止是幂等的，点“停止”时服务恰好自己退了不报错。结束了这些进程端口却还在监听：`EBUSY`，写明还持有它的进程（`pid (comm)`），或“没有 box 里的进程持有”（宿主自己的套接字、在 UNIX 套接字里传递途中的描述符）；例如服务器收到 SIGTERM 时 fork 一个另开会话的子进程把套接字交给它（停止期间新起的进程不在开始时的名单里）。内核辅助进程的端口（`internalPorts`）`EPERM`，不是端口号 `EINVAL`。
- **frame 与精简 box**：frame 模式照常经内核的端口调用；frame 的 `dist/` 比 `h5box.js` 旧（内核没有 `portService`）时以 `EOPNOTSUPP` 拒绝。精简 box 没有监听端口，`stopPortal` 与别的要内核的方法一样以 `EOPNOTSUPP` 拒绝（[lite.md](lite.md)）。
- **审计**：同 `box.kill()`，不另记事件：被结束的进程各有一条 `exit`，带 `signal`（15，或 SIGKILL 的 9）。
- **测试**：集成 `stop-portal.test.ts`（上面的例子，外加 fork 与 `SO_REUSEPORT` 的几个持有者、忽略 SIGTERM 的服务器、交出套接字时的 `EBUSY`、宿主的套接字与内核的端口、`npm run dev`、审计）；单元 `frame.test.ts`（pid 的来源、旧内核的 `EOPNOTSUPP`）；浏览器步骤 `tests/e2e/steps/42-stop-portal.mjs`（不用 frame 与 frame 各一遍：起服务、Portal 出现、停、Portal 消失、进程都不在）。

**截图**（`box.capturePortal(target, options)`，`api/capture.ts`；文档一侧 `portal/capture.ts`，重画 `portal/capture-draw.ts`）：给 box 里的页面拍一张图（给模型看页面现在的样子、做缩略图）。浏览器没有给 iframe 截图的接口（`getDisplayMedia` 要用户授权、截的是屏幕），所以由页面自己把 DOM 重画成图，画不进去的资源计数报回。

```js
const { blob, width, height, missing } = await box.capturePortal(previewIframe);          // 预览框现在的样子
const page = await box.capturePortal(5173, { path: '/about', fullPage: true, scale: 2 }); // 不开预览，全新载入
```

- **`target`**：页面上显示这个 box 的页面的 iframe：截它现在的样子（滚动位置、输入框里打的字、页面改过的状态），大小就是 iframe 里视口的大小；或端口：h5box 在嵌入页面里放一个 iframe（`width` × `height`，默认 1280 × 800，有真实大小、参与布局，固定在视口左上、`opacity: 0`、不接指针事件，`sandbox="allow-scripts allow-same-origin"`：不能弹窗、弹对话框、导航嵌入页面），载入 `path`（默认 `/`），等 `load`，截完拿掉。它的样式都带 `!important`、不出滚动条（`scrolling="no"`，页面自己照样能滚）：嵌入页面的样式表里给 iframe 的规则（常见的 `iframe { max-width: 100% }`）改不了它的大小、也显不出它，滚动条占宽度的浏览器里视口也是整的 `width` × `height`（Chromium 实测不加时少 15 像素）；载入后核对它确实是要的大小，不是（嵌入页面的 `<body>` 没显示之类）就 `EIO`。这是一次全新的载入，不是用户眼前那个页面的状态；页面自己开的连接随 iframe 拿掉而关（浏览器步骤核对了 SSE 连接在 box 里的服务器那头结束）。放在视口外不行：三家都几乎不给视口外的 iframe 动画帧（`browser-quirks.mjs`），页面不画、“两帧”等不到。
- **没显示的预览**：iframe 方式截的是它眼下显示的那一块，所以它得有大小。没显示（`display: none`、`hidden`、在收起的面板里）或被压得没有宽或高的 iframe 没有东西可截，当即 `EINVAL`，写明它现在是几乘几；iframe 自己有大小、里面的视口却是 0（只剩内边距）时由文档回 `EINVAL`。两种都不再交一张 1 × 1 的图。只剩 1 像素宽的照它的样子截：图 1 像素宽，`fullPage` 则是页面在 1 像素宽的视口里排出来的样子。预览不在眼前时要截图，用端口方式（按给的 `width` × `height` 全新载入），或者藏预览的时候留着它的大小、放在视口里（`opacity: 0`、`pointer-events: none`，端口方式自己就是这样做的），别用 `display: none`、别把它压成 0 或 1 像素。滚动条占宽度的浏览器里，iframe 方式的图是视口去掉滚动条的那部分。
- **选项**：`fullPage` 截整个文档（从顶上起，滚动宽 × 滚动高），而不是视口里现在滚到的那块；`scale`（默认 1，至多 8）是每 CSS 像素几个像素；`type` 是 `image/png`（默认）、`image/jpeg`、`image/webp`，`quality` 0–1；`delayMs` 是 `load`（与 `document.fonts.ready`）之后再等多久，默认两帧（页面最后改的已排版、画出；每帧至多等 100 ms，不画的页面不久等）；`timeoutMs` 默认 15000，到时 `ETIMEDOUT`，写明卡在哪一段（载入、文档确认标记、画）；`signal` 中止时以它的 reason 拒绝，并告诉文档不必再交。iframe 方式给 `path`、`width`、`height`，或别的不合的值，`EINVAL`。
- **上限**：图每边至多 16384 像素、共 64M 像素（`fullPage` 的长页在那里截断；视口本身超出时 `EFBIG`），文件至多 64 MiB（超出 `EFBIG`）。`width`、`height` 是图的像素（CSS 大小乘 `scale`），`blob.type` 只会是要的那种。
- **请求的路径**：嵌入方先向那个 iframe 的窗口直接 postMessage 一个一次性的随机标记（只是标记，不是请求；文档最多留 16 个、60 秒），文档确认收到（回给发来的窗口）后，再经 Portal 的 SW 发“持有这个标记的文档来画”（不用 frame 时嵌入页面直接发给自己源上的 SW；用 frame 时经 frame 的控制通道交给 frame 页面，由它发给 frame 源上的 SW）。SW 只问它认得的、这个 box（端口方式还有这个端口）的文档（`portalClients`，SW 被浏览器停过又起来后从 Cache 读回），持有标记的那个说“是我”，SW 把请求方的 MessagePort 转给它，图从那里直接回到嵌入方，SW、frame 都不经手；没有谁持有时 `ENOENT`。标记用过即作废。先确认再发请求，是因为窗口消息与 SW 的消息之间没有先后保证。
- **为什么只经 SW**：能给 SW 发消息的只有它这个源的页面（不用 frame 时是嵌入页面，用 frame 时是 frame 页面），文档只认 SW 转来的请求，不认窗口直接发来的。别的站点即使拿到预览窗口的引用（比如它是 `window.open` 的 opener），能发的只有标记，要不到图（浏览器步骤：另一个站点的页面打开 box 的页面，发标记、伪造的查询与请求，只收到标记的确认）。同源的页面（box 自己的页面、同一个源上别的 box 的页面）本来就能脚本访问这个文档、直接读它的 DOM，截图没有给它们多什么。
- **重画**：在单独的 `dist/portal.capture.js`（SnapDOM 3.7.1，MIT，版本钉死在 `package.json`），文档收到请求时才以自己的脚本载入（与 `portal.sw.js` 同一个目录、同一个查询串，带 shim 的 nonce），每个文档都插的 `portal.sw.js` 只多了标记与转请求（压缩后的脚本 19,394 → 22,648 字节，gzip 8,569 → 9,837）；`portal.capture.js` 305,017 字节（gzip 约 104 KB），只在截图时取一次。SnapDOM 把 SVG 图里载不进的东西内联（样式、图片、字体：SVG 图一个外部资源都不取），补上序列化丢掉的（画布的内容、输入框的值、元素的滚动位置、伪元素），把 `<foreignObject>` 作为 `data:` 图画到画布上（`blob:` 的在 Chromium、WebKit 里污染画布），再按 `type` 编码。视口与整页都给 SnapDOM 一个文档坐标的矩形（`position: fixed` 的元素画在视口里的位置）。视口的大小由我们取滚动元素（`document.scrollingElement`）的 `clientWidth` × `clientHeight`，不含滚动条：标准模式是 `<html>`，怪异模式（页面没写 doctype）是 `<body>`。SnapDOM 自己的 `clip: 'viewport'` 一律按 `<html>` 算，怪异模式下 `<html>` 与内容一样高，视口截图成了整页；它的宽或高是 0 时又不裁，同样成了整页，所以不用。整页是滚动宽 × 滚动高，至少一个视口；画布的底色取根元素的背景，没有时取 body 的（它会传到画布上），再没有是白色。每次都不用 SnapDOM 的缓存（`cache: 'disabled'`、`invalidate`），页面改过之后截到的是改过的。取资源只用文档自己的 `fetch()`，受它的策略管，不经嵌入页面或 frame 页面代取。
- **与嵌入方追加的 CSP**：截图要两样都放行：本源的脚本（`script-src-elem`，没有时 `script-src`，再没有时 `default-src`：`'self'`、主机源、nonce 或 `'strict-dynamic'` 都算；shim 本来就要它）和 `data:` 图片（`img-src`，没有时 `default-src`）；`connect-src 'self'` 让文档取得到自己的图片、样式、字体（不放行的计入 `missing`）。不要求放宽 `worker-src`、`frame-src`、`connect-src`（SnapDOM 起不了 Worker、iframe 时照样画）。下游那条 `default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self'; img-src 'self' data: blob:; worker-src 'none'; frame-src 'none'; form-action 'self'; base-uri 'self'` 下三家都能截（浏览器步骤）。`enablePortals({ csp })` 给的策略不放行时当即 `EACCES`，写明缺哪一条（`img-src must allow data:`、`script-src must allow 'self'`），不载入任何东西；box 里服务器自己的策略不放行时文档自己发现，同样 `EACCES`（先载一张 1 像素的 `data:` 图，看策略的 `securitypolicyviolation`；截图脚本被拦时按它的违规事件）；服务器的策略连 shim 都拦下时文档不会确认标记，到时 `ETIMEDOUT`（说明里提到 shim）。端口方式的 iframe 是嵌入页面的子 frame：嵌入页面自己的 CSP 的 `frame-src` 拦下时 `EACCES`（同 `boot({ frame })`）。不交白图。
- **`missing`**：没能画进去的资源个数：截图向文档的 `fetch()` 要而没要到的地址（跨源且不许读的图片、背景图、字体、样式表；被策略拦下的；404），一个地址算一个；读不了的画布（被跨源图片污染的）、跨源的子 iframe、画不了的 `<object>`/`<embed>`（按 SnapDOM 的警告，各算一个；后者没测）；读不了当前画面的 `<video>`（跨源的）。没能内联的 `<img>` 画成灰色的占位块，其余照画。截图期间页面自己的 `fetch()` 失败的也会算进去。
- **画不出来、画得不一样的**：跨源的子 iframe（占位）；没有 `preserveDrawingBuffer` 的 WebGL 画布由 SnapDOM 等下一帧再读（没测）；滚动条、原生控件、光标与选中、`<select>` 展开的下拉不一定与页面上一样（没逐一核对），动画只是那一刻；整页时 `position: fixed` 的元素画在页面当时滚到的那一屏里（Chromium 实测，不在文档顶上）；根元素上有 `zoom` 或 `transform` 的页面，图按它放缩（`html { zoom: .5 }` 的 1280 × 720 视口截成 2560 × 1442，Chromium 实测，没处理）。
- **三家的差异**（工作站实测，`browser-quirks.mjs` 的“portal capture”一组）：`foreignObject` 的 SVG 经 `data:` 画到画布三家都读得回；经 `blob:` 在 Chromium、WebKit 里污染画布（`SecurityError`），Firefox 不污染。SVG 图里写的样式表、图片、背景图、字体三家都不取。DOM 原样序列化后画布的内容、输入框里打的字、元素的滚动位置三家都丢，`::before` 照画（规则在内联的 `<style>` 里），`<video>` 在 Chromium 是暗的一块、Firefox 画出海报、WebKit 什么也没有。`toBlob('image/webp')` 三家都给 WebP（测的是 Linux 构建；不编 WebP 的浏览器给别的类型时以 `EOPNOTSUPP` 拒绝，不交回别的类型）。视口外的 iframe：Chromium 跨源的 1 帧、同源的照给，Firefox 同源跨源都 1 帧，WebKit 都是 0 帧；视口内 `opacity: 0` 的三家都给（WebKit 跨源的半速）。测试里 Playwright 的键盘到不了 Firefox 里别的源的 frame（点一下只给 frame 焦点、不给输入框；页面自己聚焦了输入框，按键也进不去；`frameLocator` 也进不去那个 frame，等 30 秒超时），所以 Firefox 里 frame 模式的预览由页面自己经浏览器的编辑命令打字（`execCommand('insertText')`），别处都是点一下再用键盘打。
- **数字**（1280 × 800 的已知页面，一次截图从调用到拿到图；Chromium 是本机，Firefox、WebKit 是工作站上同一步骤的一轮）：视口 Chromium 139–168 ms、Firefox 104–127 ms、WebKit 158–214 ms；整页（3000 高）115–147 / 122–134 / 775–833 ms；`scale: 2` 111–149 / 117–136 / 195–230 ms。PNG 视口约 9–27 KB（三家编码不同），整页约 25–91 KB。
- **信任模型**：图是 box 里的页面说了算的不可信内容：页面能画任何东西，也能冒充别的页面的样子。嵌入方这边只核对它是一张要的那种类型的图（按文件头认 PNG、JPEG、WebP，宽高读自文件头），不交回 SVG，大小有上限。把它当图片用（`createImageBitmap()`、`<img>`、交给模型），不要当 HTML 或 SVG 插进页面。谁要得到图：只有这个源上能给 SW 发消息的页面（嵌入页面，或 frame 页面替嵌入方），见上面“为什么只经 SW”。
- **版本**：SW 回答策略查询时说它转截图请求（`capture: true`），frame 的回复也说（它与它的 SW 都会）；`portal.sw.js` 或 `frame.js` 比 `h5box.js` 旧时 `capturePortal()` 以 `EOPNOTSUPP` 拒绝；`portal.capture.js` 缺了或版本不对，文档以 `EOPNOTSUPP` 回。没先 `enablePortals()` 时 `EINVAL`，端口没在监听时 `ECONNREFUSED`。精简 box 没有 Portal，`EOPNOTSUPP`（[lite.md](lite.md)）。
- **测试**：单元 `tests/unit/capture.test.ts`（选项与默认值、策略的判断、标记只用一次与过期、文档回答的核对（类型、文件头、大小、错误码）、在假的 SW 运行时里跑真的 `sw.ts`：只问这个 box（端口）的文档、持有标记的画、SW 重启后从缓存认得、坏请求；版本；嵌入方一侧对假文档的超时、中止与错误，没有大小的 iframe 当即被拒、不发任何东西）、`frame.test.ts` 一条（frame 说转才转，带端口）；浏览器步骤 `tests/e2e/steps/42-portal-capture.mjs`（不用 frame 与 frame、带下游那条 CSP 与不带，各一个 box，各在自己的源上：端口方式的已知页面（尺寸、各色块、文字、同源图片、2D 画布、内联与外链样式），跨源且不许读的图片计 1、其余照画，截完 iframe 已拿掉、页面的 SSE 连接在 box 里已关；`fullPage` 的高度、`scale: 2` 的尺寸、JPEG；iframe 方式打过的字与滚到的位置、地址去了前缀；没显示的与没有视口的预览 `EINVAL`、1 像素宽的照截，嵌入页面给 iframe 写了 `display: none`、`width: 300px !important`、`max-width`、`min-height` 时端口方式仍是要的 1600 × 700，怪异模式的长页截成视口、`fullPage` 才是整页，地址带 `#锚点` 的截在它滚到的地方；Chromium 里停掉 SW 后仍能截；嵌入方与服务器自己的策略不够时 `EACCES`；别的窗口直接发的要不到图；最后按端口停掉服务器、Portal 消失，控制台只有预期的拒绝）。

**测试服务器**：toolbox 的 `httpd` 除静态文件外提供 `/_stream`（chunked，可调块数、间隔、大小）、`/_events`（SSE，读到关闭为止）、`/_bytes`（带 Content-Length 的大下载）、`/_ws`（WebSocket 回显，另有 `/ping`、`/frag`、`/close`、`/bye` 几个测试命令），`delay=` 参数模拟长轮询；这些端点各由一个 fork 出的子进程服务，日志里记下连接是正常结束还是被客户端断开。`httpd` 忽略 SIGPIPE，客户端断开不再杀死服务器。测试：`tests/integration/portal.test.ts`（Node，含用内核套接字写的异常服务器）、`tests/unit/portal.test.ts`（shim 插入位置；嵌入方的 CSP：校验、进出注册地址、放行同源 worker 脚本的判断与 `warn`；在假的 SW 运行时里跑真的 `sw.ts` 与 `client.ts`：各种响应路径都带、排在最前且服务器的头原样、冒充拥有者也带、拥有者不加、一个源一条策略与被换掉的通知、等着接手时的策略、旧的或起不来的 SW；`Response` 只在 `boxResponse()` 里造）、`tests/e2e/steps/40-portal-streams.mjs`（Chromium），前端路由见上。嵌入方的 CSP 的浏览器步骤 `tests/e2e/steps/40-portal-csp.mjs`：嵌入页面的源上一个带策略的 box、frame 里一个带，另一个源的页面上一个不带，各跑一个自己发头的服务器（JavaScript 可执行文件 `tests/e2e/portal-csp-server.ts`：`/strict` 带它自己的 `img-src 'self'`，`/plain` 不带）；预览页对放行的主机 fetch、图片、WebSocket 照常，对另一台主机都被拦（那台主机一个请求也没收到），`/strict` 上放行的主机的图片也被服务器自己的策略拦下，响应的 CSP 头是“嵌入方的, 服务器的”；不带的 box 与以前一样（头里只有服务器的）；不合法的值 `EINVAL`；冒充拥有者得到的文档带着策略；按 referrer 的导航带；`worker-src` 管 SW 的注册（上表）、放行时 `warn`；Chromium 里停掉 SW 后仍在；同源第二个 box 给另一条策略后两个 box 都带它、第一个收到 `warn`，给同一条时注册不变；换策略时不停地取，每个响应都带策略、返回之后都是新的；同源的 404 文档放进子 iframe 能绕过、`frame-src 'none'` 挡住；控制台只有这些拒绝，都绑定到具体的地址。

## 默认系统

**镜像里的系统**（`tools/mkrootfs.mjs`，`npm run build` 写出 `demo/rootfs.h5img`）随 `demo/apps` 里有什么而定（只挑一部分程序、
缺了文件会怎样、命令行与例子见 [images.md](images.md)）：

- 每个镜像都有 `/bin/toolbox`。没有 BusyBox 时 toolbox 就是整个用户态：`/bin/<applet> -> toolbox`，与以前相同，新克隆的仓库照样能构建、启动、通过全部测试。
- 有 BusyBox 时：二进制在 `/bin/busybox`；构建时在 Node 里起一个内核运行 `busybox --list-full`（约 0.3 秒），得到每个 applet 及其目录，不保存列表副本；每个 applet 像 `busybox --install -s` 那样成为 `/bin`、`/sbin`、`/usr/bin`、`/usr/sbin` 下指向 `/bin/busybox` 的符号链接（1.36.1 共 350 个），`/bin/sh` 是 ash。toolbox 只保留自己的名字，它的命令用 `/bin/toolbox httpd …` 调用。
- 其余程序装到 `/usr/bin/<名字>`；另有 `/usr/bin/busybox -> /bin/busybox`，所以每个可选程序都能在 `/usr/bin` 找到。
- bash：`/bin/bash -> /usr/bin/bash`、`/etc/bash.bashrc`（提示符等）、`/root/.bashrc`（只转读 bash.bashrc：本仓库编译的 bash 没有定义 `SYS_BASHRC`，交互式非登录 shell 只读 `~/.bashrc`）。
- git：`/usr/libexec/git-core/git-{upload-pack,receive-pack,upload-archive} -> /usr/bin/git` 和空的 `/usr/share/git-core/templates`，即 `tools/toolchain/build-git.sh` 开头说的最小布局；`/bin/sh` 是 BusyBox，所以 `"$@"` 能正确传递。
- Python 的包：演示镜像在程序包带 numpy、pandas 的 wheel 时把这两个包装好（连它们要的 python-dateutil、six；`scripts/build.mjs` 的 `DEMO_WHEELS`，做法同 `mkrootfs --wheels numpy,pandas`），早先的程序包没有这些 wheel 就不装。镜像因此是 72.7 MB、9,502 项（不装是 53.8 MB、6,126 项），索引 142,681 字节仍在第一次读的 256 KiB 里，启动取的数据不变。嵌入方打自己的镜像时装哪些包由 `--wheels` 定（[images.md](images.md) 的“Python 包”）。
- 演示站桌面页的镜像 `demo/desktop.h5img` 装得最全（12-08 用户定，好在演示站上找问题）：程序包里的每个程序（连同 `NAMED_ONLY` 的图形示例、`wl-copy`、`wl-paste`），`wheels/` 里的每个 Python 包（`scripts/build.mjs` 的 `desktopPrograms`、`wheelsOf`，`mkrootfs` 的 `allPrograms`）。开发者视图的 `rootfs.h5img` 也是浏览器测试起盒子的镜像，内容照上一条不变。用 `apps-sc3l-dnd` 量：桌面镜像 140.7 → 203.0 MB、12,293 项，索引 126,487 → 228,829 字节，仍在第一次读的 256 KiB 里；但紧接索引、装着启动要读的条目与图标的第一块（`DESKTOP_FIRST`）超出第一次读 53,878 字节，冷启动时内核另要一次（以前随第一次读回来）。
- 登录文件：`/etc/profile`（含 sbin 的 PATH、`PAGER=less`、`umask 022`、彩色提示符 `root@h5box:~# `、bash 登录时转读 bash.bashrc、`/etc/profile.d/*.sh`）；`/etc/shells` 按实际有的 shell 生成。`/etc/motd` 与演示页的快捷命令随配置变化（BusyBox 时是 `httpd -fvv -p 8080 -h /srv/www &` 和 `wget -qO- localhost:8080`）；演示页没开 JS 可执行文件时，把欢迎文本里的 `node` 显示成 `node (?node=1)`（镜像里的 motd 不变）。镜像在 `/opt/arm64/` 带仓库自带的 AArch64 示例程序（`hello`、`compute`、`threads` 及 `README`，原始 ELF 在 `/opt/arm64/bin/`）；演示页地址加 `?arm64=1` 开翻译、`?arm64=interp` 只解释（默认关，没开时欢迎文本显示 `/opt/arm64/hello (?arm64=1)`，从页面控制台调 `window.boot()` 默认沿用同一设置）。`/etc/passwd`、`hosts` 等仍由内核在启动时生成。

**谁从它启动**：演示页的终端运行登录 shell：有 BusyBox 时是 `/bin/sh -l`（ash），带 `?shell=bash` 时是 `/bin/bash -l`，否则是 toolbox 的 `sh`（它不接受选项）。`h5box --rootfs demo/rootfs.h5img` 只用这个镜像启动（不再预装 toolbox），没有命令时同样进入登录 shell。集成测试用 `tests/integration/helpers.ts` 的 `bootRootfs()`（`apps: false` 得到只有 toolbox 的镜像），原有的 `boot()` 行为不变。

**下载量**：BusyBox 成为 shell 后，冷启动要下载它：3 个请求共约 845 KiB（原来 2 个请求约 78 KiB），刷新后仍只有一个 304。`/bin/busybox`、`/bin/toolbox` 与 `/etc` 在内容流里相邻，shell 和登录文件落在同一段连续的块里。

**跨刷新保留什么**：根文件系统每次启动由内核的基础系统与镜像重建，box 里的改动只在内存里。要保留的目录各挂一个卷（[volumes.md](volumes.md)；演示页把 `/root` 挂成 `indexedDbVolumeStore` 的卷，别的标签页占着它时这一页的 `/root` 只在内存里）；整个系统的状态（装的包、改过的系统文件）用快照导出、从它启动（[snapshots.md](snapshots.md)）。以前的逐文件持久化（`boot({ storageKey, persist })`）已经去掉，它留在浏览器里的数据见 [volumes.md](volumes.md) 的“与现有机制的关系”。

## 外部存储：大文件挂进 box

box 的文件原来都在内存里（memfs）或来自只读镜像，单个文件到几百 MB 就到头了。外部存储把内存之外的存储挂进 box，程序就地按块读写，偏移一路 64 位（JS 数，到 2^53）：页面选的本地文件（`File`/`Blob`，只读）、浏览器的私有文件系统（OPFS，读写，刷新后还在）、Node 下的宿主目录（读写，语义同 OPFS，所以同一套测试在 Node 里跑）。

**本地目录**（用户电脑上的项目目录，File System Access 的目录句柄）是建在同一个 `ExtFs` 上的又一种驱动（`src/kernel/fs/localdir.ts`），不同在于它声明 `shared`：树按需读、过期后在访问时核对（有 `FileSystemObserver` 时外面的改动约 20 ms 可见），而不是像下文的三种那样挂载时读整棵树。目录句柄经 `src/shared/dir-access.ts` 变成按路径的异步操作（frame 模式下、以及嵌入方自己写的句柄，句柄留在嵌入页面，经 MessagePort 代理；页面经句柄改了之后调 `box.invalidate()`）。查找要先问存储时内核抛 `Restart`（`src/shared/errno.ts`），等存储答复后从头重跑这个系统调用，抛出点都在改动任何东西之前；git 仓库的执行位与符号链接放在只在内存里的覆盖层（`ExtLink`、`SuperBlock.fixedChmod`），由 `src/api/git-overlay.ts` 从 git 索引播种。语义、写回、覆盖层与数字见 [local-dir.md](local-dir.md)。

**结构**（`src/kernel/fs/extfs.ts`）：

- `ExtFs` 是一个 `SuperBlock`，下面是窄的驱动接口 `ExtDriver`（`list`、`open`、`create`、`mkdir`、`remove`、`move`、`usage`、`blob`、`close`；句柄 `read`、`write`、`truncate`、`size`、`flush`、`close`），路径是从存储根起的名字数组，错误是 `KError`。驱动由宿主一侧给：Blob 驱动 `fs/blobs.ts`（只用 `Blob`，浏览器与 Node 通用）；OPFS 驱动 `kernel/opfs.web.ts`、宿主目录驱动 `node/hostdir.ts`，内核经 `Platform.openStorage(kind, location, readOnly)` 拿到（同 `openCache` 的给法，内核不碰 DOM 和 Node 的 API）。
- 树在内存里：挂载时把整棵树（名字、大小、修改时间）读进来，之后查找、列目录都不等驱动。挂载期间别处对这个目录的改动 box 看不到：OPFS 用 Web Lock（`h5box-opfs:<目录>`，上层目录共享、本目录独占，等 3 秒，照顾刷新时旧页面还没走）挡住别的标签页和 box 同时挂同一目录或其上下层，嵌入页面自己的代码不该去改它。
- 内容：每个打开的文件一个驱动句柄，所有描述符、所有进程共用，彼此立即可见。OPFS 的同步访问句柄和 node:fs 的读写是同步的；Blob 的读是异步的，`File.read` 返回 Promise，系统调用分派本来就等 Promise；`pread`、`pwrite`、`sendfile`、`copy_file_range` 经 `File.preadAsync`/`pwriteAsync`，加载器经 `Inode.readAsync`。Blob 驱动按 1 MiB 块 `slice().arrayBuffer()`，顺着读时预读后两块，整个挂载共用 16 块的缓存，命中缓存的读同步返回。
- 改树：在内存里立即生效，同时把驱动要做的事排进一个串行队列（`ExtFs.run`），驱动看到的顺序与 box 一致；打开要排在之前的改动之后。发起改动的系统调用（`mkdirat`、`mknodat`、`unlinkat`、`renameat`、`truncate`、`ftruncate`）等驱动做完（`takeStorageWork`），驱动的错误（`ENOSPC`、`EBUSY`）照样回到程序；建文件、建目录失败时从树里撤回。`close` 不 flush（同 close(2)），`fsync` 刷句柄并等队列清空。
- 停放：三种浏览器的 OPFS 都不许移动或删除开着同步访问句柄的文件（`NoModificationAllowedError`，WebKit 叫 `InvalidStateError`；复现在 `browser-quirks.mjs`），POSIX 允许。内核在这种改动前关掉句柄，驱动做完再在文件的新位置重开，其间对这个文件的读写等着（mmap 写回暂存，句柄回来后写入）。删除打开着的文件就是把它移进存储根下隐藏的 `.h5box-trash`，最后一次关闭时删掉；挂载时清掉上次（页面关掉、崩溃）留下的。宿主目录驱动走同一条路，所以 Node 下的测试覆盖这段逻辑。
- 目录改名：驱动能移动目录（Firefox、WebKit 的 OPFS，node:fs）就整个移，停放其中打开的文件；Chromium 的 OPFS 没有目录的 `move()`，就逐个建目录、移文件（打开的照样停放）、自深而浅删旧目录，中途失败时旧目录不删、不丢文件。

**语义**（与 ext4 的差别；不支持的按 vfat 在 Linux 上的表现给 errno）：

| 操作 | 外部存储 | 依据、说明 |
| --- | --- | --- |
| 创建、读写、`pread`/`pwrite`、`lseek`、`truncate`/`ftruncate`、`fallocate`（不带标志）、`fsync`、`rename`（含 `RENAME_NOREPLACE`）、`unlink`、`mkdir`、`rmdir`、`readdir`、`stat`、`sendfile`、`copy_file_range` | 同 ext4，偏移 64 位 | 超过 4 GiB 的文件有测试（Node、三种浏览器） |
| 删除或改名覆盖打开着的文件、改名打开着的文件 | 同 ext4（停放） | OPFS 本身不许 |
| 别的标签页或 box 占着 | 挂载时 `EBUSY`（Web Lock）；页面别处开着某个文件的同步访问句柄时，打开它得 `EBUSY` | |
| 存储满 | `ENOSPC` | OPFS 的配额：`QuotaExceededError`；Chromium 临时配置不报错的那两种情形也查出来（见下） |
| 符号链接、硬链接 | `EPERM`（从别的文件系统链进来先得 `EXDEV`，同 Linux） | vfat |
| `mknod` 设备、FIFO、套接字（含 `bind` UNIX 套接字） | `EPERM`；普通文件可以 | vfat |
| `chmod`、`chown` | 成功、不改：一律 0755、属 root | vfat 带 `quiet`（不带时是 `EPERM`，tar、cp -p 会因此失败）；git 由此判定 `core.filemode=false` |
| `utimensat`（`touch -d`、`tar x`、`cp -p`） | 成功、不改 | vfat 能存 mtime，这里存不了；报错同样会让 tar、cp -p 失败。`mtime` 是存储记的修改时间 |
| `RENAME_EXCHANGE`、`RENAME_WHITEOUT` | `EINVAL` | vfat |
| 名字 | 含 `\`：`EINVAL`（vfat 也拒绝，Chromium 的 OPFS 拒绝）；超过 255 字节：`ENAMETOOLONG`；根下的 `.h5box-trash` 保留（`EINVAL`）；区分大小写 | 三种浏览器的 OPFS 都区分大小写；macOS 上的 Safari 没测 |
| `statfs` | `f_type` 0x65735546（FUSE）；OPFS 的总量与剩余取 `navigator.storage.estimate()`（整个源的配额），宿主目录取所在文件系统，Blob 是文件总大小、剩余 0；缓存 2 秒 | |
| inode 号、链接数 | 每次挂载重新编号；文件 1 | git 的索引因此在重新挂载后重新比对内容 |
| 只读（Blob，或 `readOnly`） | 写类操作 `EROFS`；盒里把它重新挂成可写 `EACCES`（同 Linux 对写保护的设备），只读或 bind 的重新挂载照常；驱动自己也拒一切改动 | |
| `mmap` | 同 memfs：映射时把范围复制进进程内存；可写的 `MAP_SHARED` 在 `msync`、`munmap`、退出时写回改了的字节。Blob 这类异步的，映射前先把范围读进来（只读，没有可写共享映射） | SQLite 的 WAL（`-shm` 的共享映射）在一个进程里可用；另一个进程同时打开得到 `disk I/O error`（第二个共享映射被拒绝），同 memfs |
| `inotify` | 同 memfs（创建、删除、改名、修改、打开、关闭） | 只报 box 自己的改动 |
| 快照 | 挂载点及其下不进检查点、不进导出（[snapshots.md](snapshots.md)） | 有测试 |

**API**：`box.mount(path, source, { readOnly, writable })` 返回 `{ path, fstype, writable, files, directories, bytes }`，挂载点不存在就建；`writable: 'granted'` 时只有带授予的那条命令（`box.exec`、agent 会话的 `sh.run` 的 `writable`）能改、它结束即收回（[local-dir.md](local-dir.md) 的“写要授予”）；`source` 是 `{ type: 'files', files }`（`FileList`、`File[]`，或 `{ path, blob }`；File 的 `webkitRelativePath` 保留子目录）、`{ type: 'opfs', directory: 'a/b' }`（根下的子目录，不存在就建，绝不挂根；frame 模式下是 frame 那个源的 OPFS）、`{ type: 'host', directory }`（Node）。`box.unmount(path)`：有进程在用（工作目录、打开的文件，或嵌入方用 `openFile` 开着的）时 `EBUSY`，否则等存储放手（关句柄、放锁）后返回；box 里的 `umount` 也行，最后一个文件关闭后放手。`box.getFile(path)` 给出 `File`：OPFS 与 Blob 挂载上的不读内容（OPFS 的 `getFile()`、原来的 Blob），宿主目录上不超过 64 MiB 的当场从核对过的描述符读一份、更大的给 `fs.openAsBlob()`（读时才读），memfs 上的复制一份；页面拿去 `URL.createObjectURL()` 下载或交给 `<video>`。之后若 box 改写这个文件，读这个 `File` 看到的是新内容或失败（Chromium 按原大小读到新内容）。frame 模式下 `File`、`Blob` 经内核的 MessagePort 结构化克隆，三种浏览器验证。Node：`mount(kernel, path, source)`、`unmount(kernel, path)`（`src/node/index.ts`）；命令行 `h5box --mount 目录:/路径[:ro]` 改为真正的挂载（像 `docker -v`），原来拷进内存的行为改名 `--copy`。

**演示页**（`demo/files.ts`）：侧栏 Files：选文件或拖到页面上，出现在 `/mnt/files`（累加；有程序在用时提示）；OPFS 的 `h5box-demo/work` 挂在 `/mnt/work`（另一个标签页占着、没有 OPFS 时写出原因）；输入路径下载。

**像 ffmpeg 这样顺序读输入、顺序写输出、偶尔回头改文件头的程序**：

- 输入在 `/mnt/files`（Blob）：`read` 按块取，顺着读有预读，回头（`lseek` 后读）只是取别的块；每次没命中缓存的读要等一次 Blob 读取（几十微秒到毫秒）。`mmap` 输入会先把映射范围整个读进来。几个进程读同一输入共用句柄与缓存。
- 输出在 `/mnt/work`（OPFS）：`write`、`pwrite`、回头改文件头（`lseek`+`write`）、`ftruncate` 都同步落到同步访问句柄，大小以内存里的为准；到配额尽头得 `ENOSPC`。写完 `close` 不 flush，要落盘保证就 `fsync`。
- 注意：输出不能写到 Blob 挂载（`EROFS`）；先写临时文件再 `rename` 的做法会停放（关、移、重开，几毫秒）；进程还在写时 `getFile()` 拿到的可能不完整，等它退出再取；建大量小文件慢（下表），分段输出很多小文件时明显；内存只随每次读写的块走（下表）。

**ffmpeg 在外部存储上**（联合验证）。`bigfile-cases.ts` 里的一个共用用例（Node 的宿主目录、三种浏览器的 OPFS 都跑，需要 `ffmpeg.wasm`）：35 MB 的原始视频写进存储（Matroska：索引在文件末尾，写完回头改文件头）；靠索引定位到接近末尾的一帧，与生成器给出的同一帧逐位相同；转成 VP9 + Opus 的 WebM；再流拷贝成 `+faststart` 的 MP4（写完整个文件后挪动数据，把索引放到前面），两个产物各数出 100 帧。浏览器里另有一步用大文件（`75-bigfile.mjs`）：与大文件同样大的 720p 原始视频写进 OPFS，`getFile()` 取出当作 File 挂载（与页面选中的本地文件走同一条路），ffmpeg 从它定位取帧、缩成 360p 转成 WebM 写回 OPFS，页面把 `getFile()` 取出的结果交给 `<video>` 播放，尺寸与时长相符。工作站（3 个核，一次一个容器）：

| 输入（720p 原始帧） | Chromium | Firefox |
| --- | --- | --- |
| 231 MiB，175 帧 | 3.0 s；浏览器进程最多 +408 MiB；内核 Worker 的堆 +27 MiB，回收后 +0 | 3.1 s；+277 MiB |
| 2016 MiB，1525 帧（`BIGFILE_MIB=2048`） | 12.1 s；+428 MiB；内核 Worker 的堆 +81 MiB，回收后 +0 | 14.8 s；+306 MiB |

输入大了 9 倍，浏览器多占的内存几乎不变：它主要是 ffmpeg 自己的内存（解码、缩放、编码的缓冲；量的时候程序还在启动时预先增长 256 MiB，去掉之后 Chromium 里 231 MiB 那一行是 +351 MiB），内核不留住文件内容。两个浏览器写出的 WebM 大小相同（451 KiB、4088 KiB）。WebKit 里共用用例通过（2.5 秒）；大视频一步排到时 1000 MB 的配额只剩 35 MiB（缺口 12），打印原因后跳过。

同一步之后再用浏览器的编码器转一遍（`-c:v vp9_webcodecs -c:a opus_webcodecs`，其余相同；ffmpeg 打开编码器时说浏览器没有就记一笔、不算失败）：同样数出 175 帧，页面同样能播放，内核 Worker 的堆回收后同样 +0。231 MiB 的输入，Chromium 两种编码器都是 2.0 秒，Firefox 软件 3.0 秒、浏览器的 5.1 秒：360p 的实时档软件编码本来就快，时间花在读 231 MiB 的原始帧和缩放上，这里看不出浏览器编码器的优势（720p 的对比见“FFmpeg”一节的“浏览器的编解码器”）。

**测量**（`tests/programs/bigio.c`：1 MiB 块顺序写（含 `fsync`）与读、随机 4 KiB `pread`、建/列/删 1000 个 100 字节的文件；Node 是 `H5BOX_BIGFILE_GIB=<n> node --test tests/integration/bigfile.test.ts`，浏览器是 `BIGFILE_MIB=<n> STEPS=^75- node tests/e2e/run.mjs`，持久配置）：

| | Node（本机容器） | Chromium | Firefox | WebKit |
| --- | --- | --- | --- | --- |
| 存储 | 宿主目录（ext4） | OPFS（持久配置） | OPFS（持久配置） | OPFS（持久配置，配额 1000 MB） |
| 顺序写 / 读（文件大小） | 598 / 577 MiB/s（4 GiB） | 600 / 620 MiB/s（5 GiB） | 609 / 900 MiB/s（5 GiB） | 704 / 1082 MiB/s（250 MiB） |
| 随机 4 KiB `pread` | 17 µs | 17 µs | 122 µs | 72 µs |
| 作为 File（Blob 挂载）顺序读 | 376 MiB/s（1 GiB，`fs.openAsBlob()`） | 425 MiB/s（5 GiB，OPFS 的 `getFile()`）；页面选中的本地文件 426 MiB/s（5 GiB） | 915 MiB/s；选中的 780 MiB/s（5 GiB） | 442 MiB/s（250 MiB）；选中的 517 MiB/s（5 GiB） |
| 建 1000 个小文件（每个）/ 列目录 / 删（每个） | 0.18–0.45 ms / 11 ms（2000 个）/ 0.02–0.06 ms | 3.2 ms / 7 ms / 0.65 ms | 12–62 ms / 9 ms / 5–8 ms | 1.6 ms / 4 ms / 0.45 ms |

对照：memfs（`/tmp`）上同样的程序，写 330、读 808 MiB/s，随机读 6 µs，建一个小文件 32 µs、删 6 µs。浏览器的数字来自工作站（24 核里分到 5 核，`h5box-playwright:1.63-all`，提交 556370c），单次运行，作量级参考；Firefox 建、删文件的时间随磁盘忙闲在 12–62 ms 之间（同一步几轮里测到的），慢在浏览器自己：裸 OPFS 的建文件、开句柄、关句柄依次约 2.2、4.6、3.9 ms。5 GiB 的文件在三种浏览器里都与宿主的 SHA-256 一致：box 里 `sha256sum` 读 OPFS 上的、读 `getFile()` 取出再挂成 File 的、读页面选中的，以及经演示页下载到宿主的。

内存：Node 下取测试进程的 `process.memoryUsage()`（内核就在这个进程里），浏览器取持久配置那个浏览器全部进程的常驻匿名与共享内存（`/proc/<pid>/status` 的 `RssAnon + RssShmem`，WebAssembly 的内存是共享内存；不算进程映射的文件页 `RssFile`，那是系统的页缓存，可以丢弃；按命令行里的配置目录找到主进程及其子孙），每 200–250 ms 采样，报每一段的峰值减去这一段开始时。Node：读写 1 GiB 与 4 GiB 时，堆分别多 65 / 68 MiB、ArrayBuffer 多 52 / 28 MiB、RSS 多 145 / 156 MiB，不随文件变大。Chromium 里经 DevTools 协议直接量内核 Worker 的 V8 堆（`Runtime.getHeapUsage`：已用的堆加 ArrayBuffer，每秒取一次），每段开始和结束各强制回收一次：256 MiB 时峰值多 17–26 MiB，5 GiB 时多 68–155 MiB（读 Blob 的一段最多），回收之后每段都回到开始时（+0），即内核不留住任何内容，峰值是还没回收的块（每块 1 MiB，读一次就是垃圾）；e2e 对此有断言（峰值 < 256 MiB、回收后 < 32 MiB）。整个浏览器的进程，256 MiB → 5 GiB：Chromium 写读 OPFS +71 → +57 MiB、读 File +51 → +161、读选中的文件 +48 → +165；Firefox +76 → +76、+391 → +547、+0 → +498；WebKit（OPFS 与 File 都是 250 MiB）+85 → +65、+295 → +280，读选中的文件 +207 → +321。文件大了 20 倍，多出的内存在几百 MiB 以内、不跟着长。Firefox、WebKit 量不到 Worker 的堆，读 Blob 时多出的几百 MiB 归因于垃圾回收的时机（同一段代码在 Node 和 Chromium 里回收后为零），没有进一步查证。

**测试**：`tests/unit/extfs.test.ts`（一个按 OPFS 最严格行为写的假驱动：开着的文件不许再开、移动、删除，不能移目录，会满，稀疏文件所以能测 5 GiB 的偏移）；`tests/integration/bigfile.test.ts`（宿主目录与 `fs.openAsBlob()`，`bigfile-cases.ts` 里的 cp、dd、sha256sum、tar、git、SQLite、超过 4 GiB 的稀疏文件、删除与覆盖打开着的文件、vfat 式的 errno；`/proc/mounts` 与 `statfs`；`mem` 测试程序在挂到 `/tmp` 的存储上跑私有与共享映射；存储上的程序直接执行；API；`H5BOX_BIGFILE_GIB` 时的大文件）；`tests/e2e/steps/75-bigfile.mjs`（演示页选文件、`/mnt/work` 的挂载或原因；持久配置里：同一组用例跑在 OPFS 与 Blob 上，重载后 OPFS 的数据还在，大文件写进 OPFS、读、`getFile()` 取出、经演示页下载、作为 File 再挂、在页面里选中，每次与宿主的校验和比较，采样内存；frame 模式下选文件、OPFS、取出）。

**限制**：

- 挂载时读整棵树：很大的目录树挂载要时间（OPFS 每个文件一次 `getFile()`，0.1–0.3 ms），挂载期间外部对目录的改动看不到。
- 不是原子的：`rename` 是驱动的 move（OPFS 单个文件的 move 是否原子没查），Chromium 的目录改名逐个文件；页面在改名中途关掉，存储上可能留下一半。
- Playwright 的 WebKit 临时上下文没有 OPFS（`getDirectory()` 失败，演示页写出原因）；持久上下文的配额 1000 MB，文件按句柄的容量计用量（每个新文件约 1 MiB 起，随增长翻倍，见“浏览器差异”的缺口 12），删掉的文件不退还，超过一次后配额降到 5 MiB，那个配置之后什么也写不进去（`browser-quirks.mjs`）。Chromium 的临时配置（隐身、Playwright 的 `newContext()`）把 OPFS 放在内存里，上限随机器的内存（本机 15 GB 的容器里约 800 MiB，工作站 62 GB 时 1 GiB 还放得下），超过之后 `truncate()` 什么也不做、`write()` 返回 2^32−8，驱动核对大小和字数，报 `ENOSPC`。真正的 Safari 没测。
- 建文件慢：浏览器自己的开销（持久配置下 Chromium 的 `getFileHandle(create)` 约 1 ms、开句柄 0.5 ms、写 0.3 ms、关 0.3 ms，Firefox 依次约 2.2、4.6、0.3、3.9 ms，WebKit 都约 0.2 ms），所以 git 这类大量小文件的操作比 memfs 慢；工作站上 Firefox 的这几项受磁盘忙闲影响很大（同一步测过 12 ms 和 61 ms 一个文件）。
- 同一描述符上并发的两个 `read`（两个线程共用一个描述符）不串行，位置可能乱。
- 宿主目录驱动不显示设备、FIFO、套接字。宿主上的符号链接显示成链接本身（`readlink` 得到目标的文字），由内核在 box 自己的树里跟随：挂载内的相对链接照常能用，指到挂载之外的（`../外面`、venv 的 `/usr/bin/python3.12`）解析到 box 里同名的路径，没有就是 `ENOENT`，绝不到宿主上去跟。box 能删、能改名这些链接（动的是链接本身），不能在宿主目录里新建链接（`EPERM`，同前）。
- 驱动不跟随宿主上任何一级的链接：每个调用（列目录、打开、新建、建目录、删除、整份替换、改名两端、交给嵌入方的 Blob）先逐级 `lstat` 路径上的每个目录（是链接 `ELOOP`，不是目录 `ENOTDIR`），最后一级用不跟随的方式（`O_NOFOLLOW`、`O_EXCL`、`lstat`、`rename`、`unlink`），打开另加 `O_NONBLOCK` 并核对是普通文件（FIFO、设备不打开）。核对与使用在同一段同步代码里，box 的别的调用插不进来；宿主上别的进程恰在两者之间把目录换成链接的窗口不在威胁模型里（它们本来就能碰宿主的文件）。交给嵌入方的 Blob（`getFile`）分两档：不超过 64 MiB 的当场从这样打开的描述符读进内存；更大的同样核对后交 `fs.openAsBlob()`，读时 Node 才按路径读——盒里改名换掉路径上的目录后，路径指向的可能是别处的文件，但 Node 只读大小与修改时间都与当初一样的文件，而盒里的程序设不了宿主文件的修改时间（驱动没有这个入口；要加就先看这条前提），冒充不了。拦不住的：宿主上指向挂载之外文件的**硬链接**——它与原文件是同一个文件、没有“指向”可看，驱动分辨不出，盒里读写它就是读写外面那个文件；要挂载的目录里不该有这样的硬链接（符号链接则拦得住，见上）。代价：每次打开、改动多几次 `lstat`。4 层深的 5120 个文件（内核直接驱动，本机空载时轮流各 7 轮的中位数）：挂载时读整棵树 45 → 57 ms，逐个打开读 55 → 88 ms（每个约多 6 µs），逐个截短重写 84 → 151 ms；`stat` 不经驱动，不变（kernel-review.md K1）。存储拒绝一次改名（宿主上那里已有东西）时，内核把两个目录照存储重读一遍，树与宿主一致。

## 出站网络

box 里的程序（curl、git，BusyBox 的 `wget`、`nc`、`telnet`、`nslookup`、`ntpd`）不改代码就能连外部主机、解析域名、收发 UDP 数据报。浏览器开不了 TCP，所以内核不直接联网，而是把连接交给创建内核时给定的**网络后端**（`src/kernel/net/backend.ts`：按主机名或地址加端口建 TCP 连接，带双向的量控；可选的数据报一面见下文“出站 UDP”）。四种实现：

- **Wisp 客户端**（`src/kernel/net/wisp.ts`，浏览器和 Node 通用）：线上协议是 [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) v1.2，内核的全部 TCP 连接和 UDP 流复用一个 WebSocket。照规范自己实现（报文很小）；`@mercuryworkshop/wisp-js` 是 LGPL，不进内核产物。能对接任何符合 v1 的服务器。
- **直连**（`src/node/net.ts`，Node 宿主）：`node:net` 建连接、`node:dgram` 收发数据报、`node:dns` 解析名字，按同一套目的地策略过滤，命令行和测试不用网关也能联网。
- **fetch 网络**（`src/kernel/net/fetch.ts` 等，浏览器与 Node 通用，不要网关）：`FetchBackend` 的每个连接先由 `Sniffer` 看程序发出的第一批字节：HTTP 请求行交 `HttpBridge`（明文；头按 `fetch-rules.ts` 的表取舍）；TLS 记录交内核起的 tlsproxy 辅助进程（box 里的一个进程，用本次启动的 CA 现签的证书终结 TLS，`certs.ts`），它解出的明文再连回 `HttpBridge`；别的协议重置连接。`HttpBridge` 用浏览器的 `fetch()`（WebSocket 握手用 `WebSocket`）发出，响应重新分帧写回；要加注入的头、或嵌入方给了 `handler` 的请求，经 `PageFetch`（`fetch-page.ts`）交给嵌入页面去做（`src/api/fetchnet.ts` 回答），密钥因此不进内核、frame 和 box。只有 HTTP(S) 与 WebSocket，受浏览器的跨域规则约束。设计、信任、头的规则、能到哪里与限制见 [fetch-network.md](fetch-network.md)。
- **无**：默认，与以前一样，只有 box 自己的地址可达，`connect()` 到别处、发往别处的数据报都返回 `ENETUNREACH`。

**组合与记录**（`src/kernel/net/route.ts` 的 `outboundBackend`）：只有网关时是 `AllowedBackend(Wisp)`；只有 fetch 时是 `FetchBackend`；两者都有时是 `RouteBackend(FetchBackend, AllowedBackend(Wisp))`，按主机分：`hosts` 与 `inject` 的主机走 fetch，其余 TCP 和全部 UDP 走网关（不按协议分：HTTPS 要在知道服务器许不许跨域之前就定下由谁解密）。出站白名单 `allow` 两条路都管：fetch 路径在连接时与浏览器跟随重定向之后查，`AllowedBackend` 在每个连接与数据报上按程序要的名字查（不在名单里的 `connect()` 得到 `EPERM`），网关再用 `--allow-host` 在服务器一侧查一次；名字的匹配规则在 `src/shared/hosts.ts`，内核与网关共用。每个请求或连接的结局（主机、方法、状态、字节数、走的是直连、代理、注入、网关、被拒还是失败、耗时）是一条 `NetRecord`，经 `NetStack.onRecord`（`kernel.net.onRecord`）交给订阅者（页面的 `onRequest`、Node 的 `network.onRequest`）。内核辅助进程（tlsproxy）监听的端口登记在 `NetStack.internalPorts`，不通告给嵌入方，它的内存由 `SpawnOptions.rlimits`（`RLIMIT_AS` 32 MiB）限住。

**地址**（沿用 QEMU 用户态网络的布局，`addr.ts`）：box 是 10.0.2.15；10.0.2.2 是后端所在的机器，连它等于连那台机器的 127.0.0.1（网关默认拒绝回环）；10.0.2.3 是 box 的 DNS 服务器（只听 53 端口，TCP 与 UDP）。回环和 box 自己的地址留在 box 内。只有 IPv4：AF_INET6 连外部、发往外部都返回 `ENETUNREACH`，AAAA 查询回答空记录。不支持 ICMP（`ping` 不可用）。

**box 内的监听队列**（`socket.ts`，TCP 与 UNIX 域的流套接字）：同 Linux。`listen()` 的 backlog 按无符号数取、限到 somaxconn（4096），所以 -1 要的是最大（Rust std 的 `UnixListener::bind` 传 -1，`TcpListener::bind` 传 128）；队列里的连接多于 backlog 才算满，backlog N 排得下 N+1 个（0 排得下 1 个）；对监听中的套接字再调 `listen()` 改 backlog，改大了叫醒等着的连接。队列满时，UNIX 域的阻塞 `connect` 等到有空位：每次醒来按名字重新找监听者，`SO_SNDTIMEO` 到了 `EAGAIN`，被信号打断 `EINTR`（`SA_RESTART` 的处理函数之后接着等），监听者关了 `ECONNREFUSED`；等着的时候别的线程关了这个描述符，连接照样做完再关（调用持有套接字）；非阻塞的当即 `EAGAIN`。box 里自己连自己的 TCP 像 Linux 重发 SYN 那样在后台接着连：阻塞的等着（被信号打断时连接在后台继续，同出站的连接），非阻塞的回 `EINPROGRESS`，有了空位就连上（poll 报可写），监听者没了 `SO_ERROR` 是 `ECONNREFUSED`；连上之前 `send` 等着（非阻塞 `EAGAIN`）、`recv` 等着或 `EAGAIN`。与 Linux 不同的：有了空位当即连上（Linux 要等下一次重传，重传在第 1、3、7 秒……），一直没有空位就一直等（Linux 重传约 127 秒后 `ETIMEDOUT`），TCP 的 `connect` 不看 `SO_SNDTIMEO`（出站的也不看）。宿主连进 box 的端口（`connectFromHost`：Portal、fetch 网络的 TLS 终结）不能让页面等，也不该因程序一时没 accept 就被拒：队列满了照样排进去，至多 4097 个（如同 box 外的客户端一直重发到程序 accept 为止）。

**box 内的 UDP**（`socket.ts`、`udp.ts`）：同 Linux 一台主机上的样子。IP 选项（`IP_TTL`、多播的 TTL、环回与接口、IPv6 的跳数）照 Linux 的取值范围与错误码收下；`bind` 到 box 没有的地址得到 `EADDRNOTAVAIL`；超过 65507 字节（IPv6 65527）的数据报 `EMSGSIZE`。多播：套接字在 box 自己的接口上加入组（任意源或指定源，至多 20 个），发往组的数据报到达 box 里加入了该组、绑在该端口的套接字（发送方 `IP_MULTICAST_LOOP` 开着时，Linux 也把多播环回给本机），box 外谁也收不到。广播（255.255.255.255、10.0.2.255）要先设 `SO_BROADCAST`，否则 `EACCES`，到达 box 里绑在该端口的套接字。已连接的套接字只收来自对端的数据报；发往 box 里无人监听的端口后，下一次调用得到 `ECONNREFUSED`（Linux 对 ICMP 端口不可达的处理）。绑在任意地址的发送方以数据报的目的地址为源地址，多播与广播以 10.0.2.15 为源。`SO_RCVBUF`/`SO_SNDBUF` 按 Linux 的规矩报告（限到 212992 再加倍），box 的缓冲不变：每个套接字的接收队列至多 256 个数据报，并照 Linux 的规则在已存的字节超过 256 KiB 后丢弃新到的（再多一个也收下），box 外来的数据报同样如此。

**名字在 box 外解析**（`dns.ts`）：Wisp 服务器自己解析 CONNECT 里的主机名，所以 DNS 服务器不查名字，而是给每个名字分配一个替身地址（198.18.0.0/15，保留给基准测试、不会被路由），A 查询回答它；`connect()` 到替身地址时内核把它换回名字发出去，字面地址原样发出。PTR 查询返回对应的名字，AAAA 回答空，其他类型 `NOTIMP`，`localhost` 按 RFC 6761 答 127.0.0.1，字面地址答它自己。这样对禁止 UDP 或禁止直接用地址的 Wisp 服务器也能用，服务器上按主机名的过滤照样有效；直连后端走同一条路。代价：不存在的名字要到连接时才失败；替身地址只在本内核里有意义，约 13 万个用完后按最近最少使用复用。有后端时 `/etc/resolv.conf` 写 `nameserver 10.0.2.3`。UDP 和 TCP 的 53 端口都能用，UDP 回答超过 512 字节截断并置 TC。报文编解码自己写：现成的库依赖 Node 的 Buffer。

**上游解析器**（可选，`KernelOptions.dns`，`"主机[:端口]"`，默认 53）：MX、TXT、SRV、NS、CNAME、SOA、CAA、NAPTR 等真实记录只有真的解析器才有。配置了上游时，DNS 服务器把自己不回答的查询（上面这些类型、ANY，以及替身段以外地址的 PTR）原样转给它，用 DNS over TCP 走普通的 `NetBackend.connect`：任何 Wisp 网关都能带，不需要网关开 UDP，网关的目的地策略照样管它（`--ports` 要放行 53；上游是公网地址，私有网段的检查不碍事）。每个查询一条连接，5 秒没有回答就回 SERVFAIL；转给 UDP 客户端的回答超过 512 字节时只回头部和问题并置 TC，客户端改用 TCP 再问（box 的 DNS 服务器的 TCP 端照样转发）。不配置时一切照旧：A 给替身地址，PTR 只认替身地址，其他类型 `NOTIMP`。A 查询在两种情况下都由 DNS 服务器自己用替身地址回答，所以 `dns.resolve4` 与 `dns.lookup` 给出的都是替身地址，它们能拿去连接（连接时换回名字交给后端），这对只按名字放行的网关也成立；真实地址在 box 里看不到，只有转给上游的 ANY 里的 A 记录是真实地址（网关允许按地址连接时才连得上）。网关一侧不改：不提供“用网关所在机器的解析器”的入口——那台机器的解析器可能是 fake-IP 代理（工作站上就是）或内网专用的，而经普通连接问公网解析器对任何 Wisp 网关都成立，也仍受网关策略约束。

**套接字语义**（`socket.ts`、`outbound.ts`）：阻塞 `connect` 等后端答复，可被信号打断（连接在后台继续，SA_RESTART 重启后接着等）；非阻塞返回 `EINPROGRESS`，进行中再调返回 `EALREADY`，完成后 poll/epoll 报可写，`SO_ERROR` 取出错误，再调一次 `connect` 报告一次结果，然后是 `EISCONN`。连接被重置时先读完已到的数据，再报一次错误，之后读到 EOF、写得到 `EPIPE`。对端正常关闭（后端报 FIN、再报没有错误的关闭；fetch 网络与 Wisp 连着报）照 Linux 的 CLOSE_WAIT：读完已到的数据后是 EOF；第一次非零长度的写成功、数据丢弃（真实主机回 RST），之后的写 `EPIPE`（不带 `MSG_NOSIGNAL` 的投 `SIGPIPE`），在那之前零长度的写返回 0；poll 在那一次写之前报 `POLLIN|POLLRDHUP|POLLOUT`，之后才加 `POLLHUP`；本端 `shutdown(SHUT_WR)` 过的写照旧立即 `EPIPE`。直连后端的写真的发出，之后的写何时失败由对端主机的 RST 定。与 Linux 的差别：RST 到了之后、下一次写之前，Linux 的 `SO_ERROR` 是 `EPIPE`、poll 带 `POLLERR`，box 里没有（box 内的 TCP 回环也是）。`getsockname` 给 10.0.2.15 和临时端口，`getpeername` 给程序连的地址（替身地址也一样）；常见选项照收（不生效）。

**Wisp 的限制与应对**：
- 没有“已连接”确认：`connect()` 在 CONNECT 发出后就成功；目标拒绝、不可达等随后作为套接字错误出现（`SO_ERROR`、下一次读）。关闭原因映射：0x41、0x48 → `EPERM`，0x42 → `EHOSTUNREACH`，0x43、0x47 → `ETIMEDOUT`，0x44 → `ECONNREFUSED`，0x02 → 正常结束（EOF），0x01、0x03、0x49 在流有过数据或额度之前算连接失败（`ECONNREFUSED`），之后算 `ECONNRESET`；握手阶段 0x04、0xc0–0xc2 → `EACCES`；WebSocket 连不上 → `ENETUNREACH`，中途断开 → 所有流 `ECONNRESET`，下次连接重开。
- 没有半关闭：`shutdown(SHUT_WR)` 只在 box 内生效（之后写得到 `EPIPE`），对端收不到 FIN，靠对端 EOF 才回应的协议不能用。
- CLOSE 会丢掉服务器还没写出的数据：box 关闭套接字时，若最近写过数据，CLOSE 推迟到最后一次写之后 1 秒再发。
- 只有客户端到服务器方向有量控：按 CONTINUE 给的额度（以报文个数计，每个 DATA 至多 32 KiB）发送，额度用完写者阻塞或得到 `EAGAIN`。服务器到客户端方向，box 没读走的数据按流暂存（每流先放进 256 KiB 的接收缓冲）；有 `WebSocketStream`（Chromium）时，各流暂存合计超过 4 MiB 就停止读 WebSocket，读走一半后再继续，内存有界，代价是所有流一起等最慢的读者；只有普通 `WebSocket`（Node、Firefox、Safari）时无法反压，暂存没有上限。
- 不用 Wisp v2（INFO、扩展、密码认证）：客户端不发 `Sec-WebSocket-Protocol`，即请求 v1；认证用协议建议的 URL 路径前缀。

**直连后端**的流控是真实的：每流最多投递 256 KiB 未读数据，超出就暂停 socket；写缓冲不超过 256 KiB。它能报告连接成功与否，错误码直接来自操作系统（`ECONNREFUSED`、`ETIMEDOUT` 等），名字解析失败为 `EHOSTUNREACH`。

**网关**（`gateway/`）：`@mercuryworkshop/wisp-js` 的服务端（LGPL-3.0，只是网关的依赖）外加默认安全的检查：
- 令牌是 URL 路径前缀（`ws://主机:端口/<令牌>/`，常数时间比较），路径不对在 WebSocket 建立前就以 404 拒绝（也就没有 wsproxy 端点）；命令行未给令牌时生成随机令牌，打印含令牌的 URL。
- 带 `Origin` 头的请求只接受白名单里的来源（默认一个也不接受）；不带的（非浏览器）只需令牌。令牌写进前端（`boot({ network: { wisp } })`）就等于公开：看过页面的人都能拿去，用脚本把网关当 TCP/UDP 代理，出口是网关的地址；公开部署给 `--allow-host`、`--ports`（别放行 25 之类），令牌泄露只能重启换令牌。
- 目的地：wisp-js 先解析名字，检查解析出的地址（回环、私有、链路本地、CGNAT、保留、组播等），再连这个地址，不再解析，所以指向私有地址的公网名字同样被拒（0x48）。网关自己的目的地套接字再用 `src/node/netpolicy.ts` 查一次，补上库的列表漏掉的 NAT64、IPv4 转换地址等（这时报 0x03），并加连接超时（30 秒）和空闲超时。`--allow-private` 放开私有类（测试要连回环）；`--allow-net <CIDR>` 只放开私有类里的指定网段：网关所在机器用 fake-IP 模式的代理时，域名都被解析到 198.18.0.0/15，不放开这一段就只有直连的站点可达（这时库自己的检查关掉，由网关的那一道检查单独把关，被拒的连接报 0x03）。可选端口白名单 `--ports`（只管 TCP）。UDP 默认关闭，`--allow-udp` 按端口打开（见下文“出站 UDP”）。
- WebSocket 由网关自己接收（`ws` 包），再交给库的 `ServerConnection` 的子类：库自己的 `routeRequest` 会在 info 级日志里打出含令牌的请求路径，子类还要接管 UDP 流的打开。客户端发来的一条消息至多一个 Wisp 包的大小 `5 + 65535` 字节（`MAX_MESSAGE`：最大的载荷是 UDP 数据报，至多 65,527 字节；内核的 TCP DATA 至多 32 KiB），超了以 1009 关这条 WebSocket（额度按包数计，不限大小时一个流能让网关收下 128 个任意大的包）；违反 WebSocket 协议的帧以 1002 关这一条，别的连接照旧（不接 `error` 时整个网关进程会退出）。
- 限制：同时打开的 WebSocket 总数（256）和每个客户端地址的数目（16），客户端的单条消息至多 64 KiB + 5 字节（超了以 1009 关这条 WebSocket，见上一条），每个 WebSocket 的流数（64，TCP 与 UDP 合计），WebSocket 和连接空闲 10 分钟关闭（不发保活 ping），UDP 流空闲 2 分钟关闭。解析中的流也算流数（先查再解析，一个客户端同时至多这么多个解析）。下行每条 WebSocket 待发至多 2 MiB（`SEND_BUFFER`；库原是 32 MiB），超了它的流停读目的地。
- 还没要 WebSocket 的连接（令牌检查之前，谁的都算；HTTPS 时含握手）：同时至多 64 个、每个客户端地址 16 个，10 秒内没要就关（`--max-pending`、`--max-pending-per-client`、`--head-timeout`，`startGateway` 的 `maxPending`、`maxPendingPerClient`、`headTimeoutMs`）；超了当即关掉、不回答。客户端地址按 IPv4 计、IPv6 按 /64 计（每客户端的 WebSocket 数同样，`src/node/guard.ts` 的 `clientKey`）。依据：浏览器连上即发请求，连接只在这里停几毫秒，16 与每客户端的 WebSocket 数相同。反向代理后面所有客户端同一个地址：把 `--max-per-client`、`--max-pending-per-client` 调到 `--max-connections`、`--max-pending`，由代理按客户端限。一个页面开多条流不受影响（流都在一条 WebSocket 里，按 `--max-streams`）；一个地址后面多个页面各占一条 WebSocket，按 `--max-per-client`。
- 日志：默认不记任何一条流的目的地（主机、端口、解析出的地址），放行的、被拒的、失败的都一样；记启动与监听、致命错误，被拒的 WebSocket 与流（客户端地址与原因，如 `refused 203.0.113.5: not an allowed destination`）、未升级的连接触到上限（每秒至多一行）、第一次超出 UDP 限速。`--verbose`（`startGateway({ verbose: true })`）才记目的地：这些行带上 `to 主机:端口`，库的 info 级逐流日志（`opening new TCP stream to 主机:端口`，写到控制台）也打开，近似访问记录；`--quiet` 只留启动与致命错误，不能与 `--verbose` 同给。客户端地址默认仍记。令牌不进日志。只说 Wisp v1：带子协议的客户端也不走 v2 的握手。
- wisp-js 的已知问题与处理：流数上限少算一个（已加一）；它自带的 TCP 套接字在对端关闭时会清空尚未转发的数据（已用自己的套接字类代替）；它每写出半个缓冲（64 个包）就补一次额度，值是当时缓冲的空位，不算客户端在这之前发出、还在路上的 DATA，照协议发送的客户端于是超额，网关一时忙过之后积压的 DATA 一起到达、排队超过两个缓冲时，库以 0x49 关流，box 里是上传中途被重置（Node 的 fetch 对没有长度的响应把重置当作正文结束，得到“200、正文为空”）：网关接管 TCP 流的额度（`creditWhenSpent`），只在客户端用完额度（没有在途的包）且缓冲不超过一半时补，值为缓冲的空位，排队不超过一个缓冲，代价是每半个缓冲以上多等一个往返；连接失败一律报 0x03，对端重置也报 0x02（box 里看到的是 EOF，之后第一次写照正常关闭成功）。它的设置是进程级的，一个进程只能跑一种配置的网关。

**API**：浏览器 `boot({ network: { wisp: 'wss://主机/令牌/', dns?: '1.1.1.1' } })`（相对 URL 按页面解析；frame 模式同样传过去），fetch 网络与两条路共用的选项是 `network: { fetch, allow, onRequest }`（[fetch-network.md](fetch-network.md) 的“配置”；Node 的 `network.fetch`，命令行 `h5box --net fetch`）；Node `createKernel({ network, dns? })`，`network` 可以是 `{ wisp, dns? }`、`'direct'`、`{ direct: true, allowPrivate, ports, lookup, dns? }` 或任何 `NetBackend`；命令行 `h5box --net direct [--net-allow-private]` 或 `h5box --net wss://主机/令牌/`，加 `--dns 主机[:端口]` 给上游解析器；网关 `node gateway/main.ts --origin https://… [--allow-private] [--ports 80,443] [--allow-udp 53,123] [--allow-host 主机]`（`--allow-host` 在解析之前按客户端给的名字放行，不在其中的流以 `WISP_BLOCKED` 拒绝）；演示页加 `?net=<网关 URL，含令牌>` 就给 box 接上网络，再加 `&dns=<解析器>` 给上游。内核停止时关闭后端的 WebSocket。

**测试**：`tests/unit/wisp.test.ts`（客户端对手工报文：握手、额度、关闭原因、多流交错、接收窗口、延迟 CLOSE、重连、`WebSocketStream` 停读）、`tests/unit/gateway.test.ts`（令牌路径、来源、策略、解析后检查、流数与连接数、照协议发送而包还在路上时的额度、空闲）、`tests/unit/netpolicy.test.ts`、`tests/unit/dns.test.ts`、`tests/unit/outbound-socket.test.ts`（对端正常关闭与重置后的写、`SIGPIPE` 与 poll 位，假后端、假 WebSocket 里的 Wisp 服务器、fetch 网络的 HTTP/1.0 应答）；`tests/integration/outnet.test.ts` 分别经进程内 wisp-js 网关和直连后端跑 `tests/programs/outnet.c`（阻塞与非阻塞连接、双向大流量、背压、本地半关闭、对端关闭后的首写与 poll、重置、错误码、手工 DNS 查询与按名字连接），有 BusyBox 时跑 `wget`、`nc`、`nslookup`；`tests/integration/outnet-http.test.ts` 让 box 里的 curl 和 git 经两种后端跑 `http-cases.ts` 的全部用例，服务器在另一个 box 里，端口桥接到本机回环（`http-box.ts` 的 `outsideServers`）；浏览器步骤 `tests/e2e/steps/40-outbound.mjs` 另起一个连 Wisp 网关的 box，两类检查都做。HTTP/2：`tests/integration/outnet-h2.test.ts` 让 curl 和 git 经两种后端对测试进程里原生 Node 的 http2 服务器（`h2-cases.ts`：TLS 上的 ALPN、明文的 h2c 与 `Upgrade: h2c`）跑 `CURL_H2_CASES`、`GIT_H2_CASES`（默认协商与退回、一条连接上的并发流、32 MiB 上传下载与慢的接收方、`RST_STREAM`/`REFUSED_STREAM`/`GOAWAY`、trailers、gzip；git 的 clone、push、fetch，超过 `http.postBuffer` 的推送），git 的请求由它转给 `outsideServers` 里的 `git http-backend`；浏览器步骤 `tests/e2e/steps/43-curl-h2.mjs` 经 Wisp 网关跑同样的用例并记下 HTTP/2 与 HTTP/1.1 的耗时。慢的接收方一项也说明：经 Wisp 而 WebSocket 不能反压时（Node、Firefox、WebKit），HTTP/2 的流量窗口（curl 每连接 10 MiB）照样让服务器停下来等，box 里暂存的未读数据不超过窗口；HTTP/1.1 在这条路上没有这道限制。上游解析器：`tests/unit/dns.test.ts` 用假后端后面手写的上游测转发、UDP 截断、分段到达、NXDOMAIN、上游超时与连不上；`tests/integration/nodejs-dns.test.ts` 让 box 里的 node 经 box 的 DNS 服务器问测试里手写的上游（UDP 与 TCP 同一端口），与本机 Node（c-ares）直接问它的结果逐项相同。box 内 UDP：`tests/integration/nodejs-dgram.test.ts`；出站 UDP 见下文“出站 UDP”。

**限制**：见上面 Wisp 的各条和下文“出站 UDP”的限制；没有 ICMP、IPv6；`SO_LINGER` 为 0 时关闭发出重置只有直连后端做得到（Wisp 只能正常关闭）；`/proc/net` 不显示 eth0 和默认路由；外部主机不能主动连进 box（那是 Portal 的事）。

### 出站 UDP

box 里的程序向 box 外收发 UDP 数据报，不改代码：BusyBox 的 `nslookup 名字 服务器`、`ntpd -q`，Python 的 `socket.SOCK_DGRAM`，Node 的 `dgram`。网关一侧默认关闭。

**结构**：`NetBackend` 可选的一面 `datagram(sink)`（`backend.ts`）给 box 的每个 UDP 套接字一个端点：`send(主机, 端口, 数据)` 不阻塞、不当场失败（数据报放不下就丢，返回 false），`sink.onDatagram(主机, 端口, 数据)` 只报来自发过去的目的地的数据报，`sink.onError(主机, 端口, errno 名)` 报后来知道的失败。没有这一面的后端（自定义的、旧的）照旧 `ENETUNREACH`。内核一侧在 `udp.ts` 的 `UdpOutside`：套接字第一次发往 box 外时建端点，关闭时关掉；目的地换算与 TCP 共用 `dns.ts` 的 `backendHost`/`boxAddress`。
- **Wisp**（`wisp.ts`）：每个（套接字，目的地）一个 UDP 流（CONNECT 的流类型 0x02），由第一个数据报打开；DATA 即一个数据报，两个方向都是；UDP 流没有 CONTINUE，也不计额度。UDP 流与 TCP 共用 WebSocket 的流数，所以一条 WebSocket 至多 32 个 UDP 流：再开就关最久不用的那个（像 NAT 回收映射，不报错），一分钟两个方向都没有数据报的流也关（`udpIdleMs`，网关那边是两分钟，客户端先关，免得往网关已关的流里发）。WebSocket 打开前每个目的地至多存 32 个数据报，WebSocket 待发的字节超过 1 MiB 时丢包。套接字关闭时 CLOSE 在它最后一个数据报 1 秒后才发（wisp-js 收到 CLOSE 就扔掉还没发出的数据报，“发完就关”的程序会丢最后一个），回收的流立即发。WebSocket 断了，在途的数据报丢失，下一个数据报重开（不报错）。
- **直连**（`src/node/net.ts`）：每个 box 套接字一个未连接的宿主套接字（按地址族各一个），发往所有目的地，对端看到同一个源端口；只收发去过的地址和端口（NAT 的地址与端口相关过滤；两个名字指向同一地址和端口时，算最后发往的那个）；名字每个目的地查一次，查名字期间至多存 32 个；宿主的发送队列超过 256 KiB 时丢包；策略（`allowPrivate`、`allowNets`、`ports`）与 TCP 相同，10.0.2.2 仍是宿主回环。关闭时还在查名字的数据报至多再等 5 秒发出。

**语义**（套接字一侧，`socket.ts`、`udp.ts`）：
- 地址：替身地址发往它代表的名字（后端去解析：网关上按名字的策略照样有效），10.0.2.2 发往后端所在机器的回环，其他 IPv4 地址原样；回来的数据报以 box 发去的地址为源（`recvfrom` 给替身地址、10.0.2.2 或那个 IP 和端口）。名字过期的替身地址 `EHOSTUNREACH`。10.0.2.3 只有 53 端口有 DNS 服务器，别的端口没人听（已连接的套接字下一次接收得到 `ECONNREFUSED`）。
- 未绑定的套接字发往 box 外时绑到 10.0.2.15 和临时端口；绑在任意地址的套接字 `connect()` 到 box 外后 `getsockname` 给 10.0.2.15（Linux 取路由的源地址），`connect(AF_UNSPEC)` 解除后还原为 0.0.0.0。`connect()` 只记下对端，不碰后端（不发包），所以“连一下 8.8.8.8 看本机地址”的写法照常。已连接的套接字只收对端的数据报。
- 不出 box 的：多播与广播（只到 box 里的套接字，广播要 `SO_BROADCAST`，否则 `EACCES`）；IPv6（`ENETUNREACH`）；ICMP。
- 错误：发送当场只报能当场知道的——超过 65507 字节 `EMSGSIZE`（同 box 内），端口 0 `EINVAL`，没有后端或后端没有 UDP `ENETUNREACH`。后端后来报的错误照 Linux 对 ICMP 错误的处理：已连接到该目的地的套接字在下一次接收（`recv`、`read`、`SO_ERROR`，poll 报 `POLLERR`）时报一次；未连接的不报。被策略拒绝（`EPERM`：网关没开 UDP、端口不在白名单、目的地被拒）另外记在套接字上（最多 256 个目的地），之后发往它的数据报当场 `EPERM`，像本机防火墙那样。Wisp 的关闭原因：0x41、0x48 → `EPERM`，0x42 与 0x03（wisp-js 对解析不了的名字也报 0x03）→ `EHOSTUNREACH`，0x44 → `ECONNREFUSED`，0x49（流太多）→ `ENOBUFS`，0x02 不报；WebSocket 连不上 → `ENETUNREACH`。端口没人听（ICMP 端口不可达）两种后端都报不了：网关和直连后端的宿主套接字收到 ICMP 只丢那一个数据报，wisp-js 也没有途径把它转成关闭原因。
- 发送从不阻塞，也不 `EAGAIN`：后端放不下的数据报丢掉、照样返回长度（Linux 对网卡队列满的 UDP 也是这样，只有开了 `IP_RECVERR` 才报 `ENOBUFS`）。接收队列至多 256 个数据报、256 KiB（见“box 内的 UDP”），读得慢的程序丢的是新到的。乱序、丢包、重复都原样交给程序。

**网关的 UDP 策略**（`gateway/server.ts`）：默认关：UDP 流一律以 0x48 拒绝，box 里看到 `EPERM`。`--allow-udp 53,123` 只放行列出的目的端口，没有“全部”的简写；QUIC（443/udp）、游戏、VoIP 只在显式列出时可用，那时还要调高限速。UDP 流不经 wisp-js 的过滤，由网关自己打开（`GatewayConnection` 继承库的 `ServerConnection`，覆盖 `create_stream`）：端口 → 与 TCP 合计的流数（`--max-streams`，0x49）→ 名字合法（0x41）→ 解析（不了 0x42）→ 解析后的地址过 `netpolicy.ts`（0x48：回环、私有、链路本地、CGNAT、保留、多播、广播、NAT64、6to4、Teredo，`--allow-private`/`--allow-net` 照 TCP 放开）→ 连接（`connect()` 过的 `dgram` 套接字：操作系统只交来自目的地的数据报，别人往这个端口发的被丢掉）。每条 WebSocket 一个限速（两个方向各一对令牌桶，桶里存一秒的量，非空就放行一个数据报，大数据报可以透支）：默认每秒 50 个数据报、32 KiB（`--udp-pps`、`--udp-bytes`），超出的数据报丢掉，第一次超出时记一行日志。UDP 流两分钟没有数据报就关（0x02）。理由：DNS 查询与回答、NTP 每个几十到几百字节，一个解析器每秒几个到十几个查询；50 个、32 KiB 足够这些用途，又让滥用的上限可算（下面）。

**放大与滥用的上限**（默认值；客户端地址每个至多 16 条 WebSocket，网关至多 256 条）：
- 网关不会成为反射器：它只向 box 指定的目的地发、源地址是它自己；它的 UDP 套接字是连接过的临时端口，别人发来的被操作系统丢掉；收到的数据报只经 WebSocket 交回 box，网关从不因收到 UDP 而发 UDP。伪造源地址的流量打不到第三方。
- 一个页面（一个客户端地址）最多让网关向外发每秒 16 × 50 = 800 个数据报、16 × 32 KiB = 512 KiB（约 4 Mbit/s），首秒再加桶里的一秒和每条至多一个 64 KiB 的透支；整个网关每秒 12 800 个、8 MiB（约 64 Mbit/s）。页面为每个字节付出同样多的 WebSocket 流量（加 5 字节帧头），对外没有字节上的放大。
- 带回 box 的同样至多每页面每秒 800 个、512 KiB，整个网关 8 MiB。网关自己的网卡上收到的取决于放行的协议：53 放行时，一个 60 字节的查询可以换回约 4 KB（EDNS 常见上限），每页面每秒 800 个查询约 3.2 MB/s 落到网关（被限速的部分丢在网关，不再转给页面）；这只伤网关自己，不伤第三方。NTP 的普通请求与回答一样大（48 字节）；它的 monlist（mode 7，放大数百倍）多数服务器早已关掉，也只伤网关。11211（memcached）、1900（SSDP）、19（chargen）这类放大数百上千倍的端口不要放行。
- 扫描：每页面每秒至多 800 个数据报、同时至多 16 × 64 个流，目的地照样受地址策略约束。
- 名字过滤：放行 53 等于让 box 自己去问任何解析器、再按地址连接；本网关没有按名字的过滤（目的地按解析后的地址查），这不削弱它的策略；在前面加了按名字过滤的部署不应放行 53。box 自己的 DNS 服务器（替身地址）不经 UDP，不受影响。

**API**：不加选项：后端能做就做，做不到就 `ENETUNREACH`。浏览器 `boot({ network: { wisp } })` 照旧，UDP 能否出去由网关决定；Node 的 `'direct'` 与 `{ direct: true, … }` 直接可用，命令行 `h5box --net direct`；`WispOptions.udpIdleMs` 改 Wisp 的空闲回收；自定义后端实现 `datagram()` 即可（类型从 `src/node/index.ts` 导出）。网关：`--allow-udp`、`--udp-pps`、`--udp-bytes`（`startGateway` 的 `udpPorts`、`udpPacketsPerSec`、`udpBytesPerSec`）。

**测试**：`tests/unit/wisp-udp.test.ts`（Wisp 客户端对手工报文：每目的地一个流、DATA 即数据报、WebSocket 打开前的暂存、关闭原因、流数上限与最久不用的回收、空闲回收、延迟 CLOSE、积压时丢包、WebSocket 断开）；`tests/unit/gateway-udp.test.ts`（真实网关对内存里的原始 Wisp 客户端和本机的 UDP 服务器：默认关、白名单、名字与解析后的地址检查、与 TCP 合计的流数、两个方向的限速、只收目的地、空闲关闭）；`tests/integration/outnet-udp.test.ts`（经进程内网关和直连后端跑 `outnet.c` 的 udp 各模式：边界、空数据报与 65507 字节、`EMSGSIZE`、`EINVAL`、IPv6、两端的名字、40 个目的地按名字两轮、`EPERM` 先在接收时再当场、400 个 1400 字节的乱序有丢的洪水给晚读的程序、往返与吞吐；BusyBox `nslookup` 与 `ntpd -q`、Python、Node `dgram`；真实的网关进程 `--allow-udp` 与默认拒绝；直连后端的默认策略、没有后端、网关不可达）；浏览器步骤 `tests/e2e/steps/41-udp.mjs`（另起连网关的 box：BusyBox `nslookup` 两个查询同一套接字、回答晚 100 ms，`outnet udp`，往返与吞吐，网关默认关时 `EPERM`）；对真实互联网：`tests/e2e/demo-smoke.mjs` 的 `udp()`（网关带 `--allow-udp 53,123`：`nslookup example.com 8.8.8.8`、`ntpd` 问 pool.ntp.org）。

**证据与数字**（第八波，工作站 WSL，Docker 限两个核）：三种浏览器（Chromium 153、Firefox 155、WebKit 26.6）里用网关的四个步骤文件（`40-outbound`、`41-udp`、`55-frame`、`55-nodejs-tls`）全过；演示容器的网关加 `--allow-udp 53,123` 后，`demo-smoke` 的两项在三种浏览器的页面与 frame 两种模式全过：8.8.8.8 给出 example.com 的真实 A 与 AAAA 记录，`ntpd` 从 pool.ntp.org（经网关所在机器的 fake-IP 代理）拿到时间，偏移 0.1–0.3 秒。这台机器到 8.8.8.8 的 UDP 本身就丢包（不经 h5box 从容器里直接问：50 个回答丢 9 个，问 223.5.5.5 丢 0 个），`nslookup` 在 5 秒内只重发一次，偶尔两次都丢（`*** Can't find …: No answer`），所以 smoke 至多跑三遍。当时 Firefox 里这样的失败更多，后来查明主要是另一个原因：`nslookup` 的两个查询得到了同一个 ID（“浏览器差异”的缺口 14，已修）。一次往返与每秒能往返的数据报（`outnet udpbench`：64 字节，200 次依次往返的平均；再一秒内至多 32 个在途；本机回环上的回显服务器，工作站，两遍的范围）：

| 宿主 | 往返 | 数据报/秒 |
| --- | --- | --- |
| Chromium 153，经网关 | 0.51–0.59 ms | 6 700–7 200 |
| Firefox 155，经网关 | 1.0–1.2 ms | 2 300–2 700 |
| WebKit 26.6，经网关 | 0.75–0.76 ms | 4 700–4 800 |
| Node 宿主，经进程内网关 | 0.69 ms | 11 400 |
| Node 宿主，直连后端 | 0.48 ms | 22 000 |

这些数字测的是 box 的系统调用和 WebSocket，不是网关的限速（测试时调到了不限）；默认限速下每条 WebSocket 每秒 50 个。内核 Worker 的产物多 5,019 字节（gzip 后 1,304）。

**限制**：没有 ICMP，端口不可达报不出来；只有 IPv4；`IP_RECVERR`、`IP_PMTUDISC`、`IP_TOS` 照收不生效；box 外的多播、广播不做；`connect()` 不预先打开流，所以网关的拒绝最早在第一个数据报之后才知道；Wisp 一侧流数有限（32），对上百个目的地轮流说话的程序（P2P、扫描器）会不停地回收流、丢掉回收前的回答；直连后端两个名字指向同一地址和端口时，回答算给最后发往的那个名字；直连后端的宿主套接字只在 box 套接字关闭时关。

## 公网 Portal 与中继

Portal 原本只在拥有 box 的页面里可达（SW 同源转发、`box.fetch`、`box.connect`、`box.webSocket`）。**中继**（`relay/`，任何人都可以部署）给端口一个谁都能打开的公网地址：页面显式分享一个端口，访客打开 `https://<id>.<中继域名>/`，连接经中继和页面送进 box。

**线上协议**（`src/portal/tunnel.ts`）。页面对中继保持一个 WebSocket（每个中继一个，承载这个 box 在该中继上的全部分享）。二进制消息是 Wisp v1 报文（编解码在 `src/shared/wisp.ts`，内核的 Wisp 客户端也用它），角色反过来：中继接受访客连接，为每个连接开一个流（CONNECT，host 字段是分享的 id，port 是 box 里的端口）；页面把流接到 box 的那个端口（`connectPort` 等流接口，与 `box.connect` 相同）。两端都是 h5box 自己的，所以与 Wisp 有三处不同：
- **双向额度**：两边一开始都在流 0 上发 CONTINUE（每个新流的初始额度，16 个包），之后接收方等发送方用完全部额度、且收到的都已交出去，再发 CONTINUE(流, 16)；发送方的额度设为该值（Wisp 的“剩余缓冲”语义）。只在对方用完时补额度，才不会把在途的包算错：接收方任何时候最多攒一份额度（16 × 32 KiB = 512 KiB），多了算协议错误：两边都核对，CONTINUE 的值（流 0 的初始额度也一样）大于 16，或发送方还有没用完的额度时又来 CONTINUE，都关闭整个 WebSocket（否则持令牌的页面给一个 2³²−1 的额度再不读，中继就把访客上传的全部收进内存）。没有额度就不从端点读，所以哪一边读得慢，另一边的写者就停下，页面、内核、中继都没有无界缓冲。代价是每个流每个往返最多 512 KiB（页面到中继往返 50 ms 时约 10 MB/s）。
- **半关闭**：空的 DATA 表示这个方向结束（相当于 FIN，不占额度）；两个方向都结束并交付后，两边各自忘掉这个流，不发 CLOSE。
- **CLOSE 立即中止**整个流（双向、丢弃排队的数据），原因码沿用 Wisp。违反协议（坏报文、超额度、未知类型、对不接受连接的一方发 CONNECT）关闭整个 WebSocket。

文本消息是 JSON 控制消息：页面发 `{type:'share', secret, port}`，中继回 `{type:'shared', id, url}` 或 `{type:'refused', id, reason}`；`unshare` 撤销；同一 id 被另一个连接认领时中继给原连接发 `unshared`；页面每 30 秒发 `ping`，75 秒听不到中继任何消息就断开重连。中继每 30 秒发 WebSocket ping，没回 pong 的页面被断开。

**id 与重连**：id = SHA-256(“h5box share id” + 密钥) 的前 160 位，32 个小写 base32 字符（一个 DNS 标签）。只有持有密钥的页面能算出并认领这个 id；WebSocket 断开后页面按 1、2、4…30 秒退避重连，用同一密钥重新注册，URL 不变；中继发现同一 id 由另一个连接注册时转给新连接（重新加载的页面、或中继还没察觉旧连接已断）。发给中继的不是分享的密钥本身，而是以它为键对中继主机名做的 HMAC-SHA-256，所以同一个密钥用在两个中继上，一个中继也冒领不了另一个中继上的 URL。

**API**：`const share = await box.share(port, { relay: 'wss://中继/令牌/', secret? })`，得到 `{ port, url, secret, state, onStatus(listener), close() }`；`state` 是 `online`、`offline`（连接断了、正在重连）或 `closed`（`close()`，或被另一个持有同一密钥的页面认领）。不给 `secret` 时随机生成，`share.secret` 可以保存下来，下次（比如重新加载后）传入就得到同一个 URL；至少 22 个字符。端口没有服务器监听时分享照样存在，访客得到 502。Node 里 `bootH5Box()` 得到的 `box.share` 完全相同（用 Node 22 自带的 WebSocket）。`box.shutdown()` 关闭全部分享。开发者视图（`/dev.html`）加 `?relay=<中继 URL，含令牌>` 后每个 Portal 旁边有 share 按钮，分享后显示公网 URL，再按一次停止；不带参数时与以前一样。

**中继**（`relay/server.ts`，命令行 `relay/main.ts`）只监听一个端口。每个连接先读第一个请求的头（最多 16 KiB、10 秒），按 Host 路由：`<id>.<域名>` 是分享，头和之后的所有字节原样经隧道双向转发，keep-alive、chunked、流式响应、SSE、WebSocket 升级都不需要中继理解；未知 id 回 404。其他 Host 是控制端点：`/<令牌>/` 上的 WebSocket，检查与网关相同（路径令牌常数时间比较、浏览器 Origin 白名单、总数与每地址连接数，代码在 `src/node/guard.ts`，网关和中继共用），其余请求 404。坏请求 400，头太大 431，超时 408，超限 503；box 拒绝连接或页面断开时，若还没给访客回过任何字节，回 502 并说明原因，否则直接断开。访客连接断了（重置、空闲超时）而流正在等额度时，中继主动中止这个流，页面随即关掉 box 里的连接。中继自己从不发起连接，不是代理。日志只记 id 的前 6 个字符，令牌只在启动时打印一次。

**默认限制**：页面连接 256 个、每地址 16 个；每个页面连接 8 个分享；连到分享的访客连接共 512 个，每个分享 64 个；还在发第一个请求头的（与被拒、正在关的）另计，共 128 个、每个客户端地址 32 个（`--max-pending`、`--max-pending-per-client`，IPv6 按 /64），超了当即关掉、不回答，页面连控制端点也走这里，所以分享满了不挡页面（依据：浏览器连上即发请求，32 够几个浏览器同在一个地址后面，各至多 6 条；反向代理后面把 `--max-per-client`、`--max-pending-per-client` 调到 `--max-clients`、`--max-pending`）；访客连接空闲 10 分钟关闭；WebSocket 消息最大 32 KiB + 5 字节；页面侧每个隧道最多 256 个流。中继内存上界约为每个访客连接 64 KiB（预读）+ 512 KiB（待写），默认上限下最坏约 300 MiB，小机器调低 `--max-connections`。发往一个页面的待发字节（WebSocket 的 `bufferedAmount`）超过一份额度（`MAX_BACKLOG`，512 KiB）时，这个页面的各流先不读访客（每 10 ms 看一次），访客连接在 TCP 上停住；不读的页面让中继至多攒 512 KiB 加每流一个 DATA（流在读访客之前查，查过的还能发一个），`relay.backlog` 是当前的合计。

**安全属性**：
- 分享必须显式发起，一个端口一个分享；页面只把流接到自己分享的端口，中继（哪怕不可信）也连不到 box 里别的端口（CONNECT 的 id 或端口不符一律以 0x41 拒绝）。中继返回的 URL 必须是 http: 或 https:。
- 每个分享是独立的源：浏览器的同源策略把分享彼此隔开，也把它们和中继的控制端点隔开；访客浏览器里的 cookie、localStorage、Service Worker 都按分享分开（这是 SW Portal 做不到的，box 里的服务器设置的 cookie 也照常生效）。
- 令牌（URL 路径前缀）防止陌生人用你的中继发布内容；浏览器只接受白名单里的来源；不带 Origin 的客户端（Node）只需令牌。令牌交给了页面就等于公开：看过页面的人都能拿去，在你的域名下发布任何内容（所以要用专用域名，见下）。页面撤回分享、或另一个连接认领了它时，中继自己中止它的旧连接。
- box 看到的访客地址都是 10.0.2.2（宿主），中继不添加 `X-Forwarded-For`（它不改写请求）。

**部署**：
- 用一个**专用域名**（不要用主站的域名或其子域）：`relay.example` 和 `*.relay.example` 都解析到中继。分享的内容由任何持令牌的人决定，钓鱼、恶意内容都会挂在这个域名下，运营者要为此负责（滥用处理、令牌只给可信的人、Origin 白名单）。
- **cookie 与公共后缀列表**：在列表收录之前，`<id>.relay.example` 上的页面可以设置 `Domain=relay.example` 的 cookie，它会发给所有其他分享（cookie 注入、会话固定），所有分享也同属一个“站点”（SameSite 挡不住分享之间的请求）。正式部署应把域名提交到 Public Suffix List 的私有段（github.io、ngrok 等的做法）；同源策略本身不受影响。
- **TLS 二选一**：一是中继直接提供（`--tls-cert`、`--tls-key`，证书覆盖 `relay.example` 和 `*.relay.example`，通配证书要用 DNS-01 验证申请），ALPN 只协商 http/1.1，因为 HTTP/2 会让浏览器把证书覆盖的多个分享合并到一条连接上，而中继按连接路由；二是放在 TLS 代理后面，代理必须按 TCP 转发（每个客户端连接对应一条上游连接，如 HAProxy `mode tcp`、nginx `stream`、云负载均衡的 TCP 监听），或用 HTTP 反向代理但关闭上游 keep-alive（连接池会把不同分享的请求塞进同一条上游连接）并关闭响应缓冲。代理后面所有页面是同一个地址，要调大 `--max-per-client`；`--public-url https://relay.example` 告诉中继对外的地址。
- **没有路径模式**（`https://relay.example/<id>/`）：那样所有分享同源，任何一个分享的脚本都能读其他分享的内容、cookie 和存储，还能注册作用域覆盖别人的 Service Worker，而且 box 里的服务器大多假设自己在根路径。所以只做子域名模式。
- 本地试用：`node relay/main.ts --origin http://127.0.0.1:8080`，打印控制 URL；Chromium 把 `*.localhost` 解析到回环，分享地址 `http://<id>.localhost:8091/` 直接可用（Playwright 的 Firefox 和 WebKit 也通过了中继步骤）。

**测试**：`tests/unit/tunnel.test.ts`（内存里的两端：双向流与半关闭、双向额度、中止与拒绝、协议错误、id）、`tests/unit/relay.test.ts`（按 Host 路由、控制端点的令牌/来源/连接数、分享数与每分享连接数、坏请求与超大请求、认领与重连、两侧慢读者、中途断开的 WebSocket 和访客、心跳、TLS 与 ALPN）、`tests/unit/share.test.ts`（页面侧对真中继和恶意中继：URL 与密钥、只连分享的端口、502、拒绝与连不上、被认领、断线重连保持 URL）；`tests/integration/share.test.ts`（真内核：toolbox httpd 的页面、chunked、SSE、64 MiB 慢读下载、WebSocket 回显，内核套接字上的 POST 服务器，有 BusyBox 时它的 httpd 作为第二个分享，关闭后与未知 id 的 404）；浏览器步骤 `tests/e2e/steps/45-relay.mjs`（演示页 `?relay=` 的 share 按钮，另一个浏览器上下文从分享自己的源加载页面、流式响应和 WebSocket 回显，关闭后 404）。

**限制**：页面必须一直开着（后台标签页的计时器被节流，心跳按最慢每分钟一次设计）；只有 HTTP/1.1；访客连接空闲 10 分钟被断开（暂停很久的下载也算）；box 看不到访客地址；吞吐受每往返 512 KiB 的额度限制；页面关闭后 URL 失效，重新打开并传入同一 `secret` 才恢复。

## 隔离的源

WebAssembly 程序只能调用内核给它的导入。有两样东西不受这个约束，而且以嵌入页面的源的权限运行：**JavaScript 可执行文件**（Node.js 原型，以及 box 里任何程序写出的带魔数的文件）在这个源的进程 Worker 里运行；**Portal 页面**由这个源的 Service Worker 交付，脚本与嵌入页面同源（放进 iframe 预览，它就能操纵 `parent.document`）。它们都能读写这个源的存储（IndexedDB、Cache、localStorage、cookie），绕过出站网络的策略直接联网。`boot({ frame })` 把 box 放进另一个源上的 iframe：那个源上除了 box 什么都没有，嵌入页面经 postMessage 与它交谈，API 不变。

**威胁模型**。不可信的是 box 里的一切：程序（WebAssembly 和 JavaScript）、它们写的文件、它们的服务器经 Portal 交付的页面。可信的是嵌入页面、h5box 自己的脚本（`frame.html`、`frame.js`、各 Worker 脚本）和托管 frame 源的服务器。要保护的是嵌入页面的源（DOM、存储、cookie、凭据）和网络（box 只能经网关出去，目的地由网关的策略把关）。不保护的：box 自己的数据不受其中的程序侵犯（程序是 root）；同一分区里的几个 box 彼此之间（见“部署”）。

**结构**（`src/api/frame.ts` 是嵌入方一侧，`src/frame/` 是 frame 一侧）：

```
 嵌入页面（app.example）                 frame（sandbox.example，隐藏的 iframe）
┌─────────────────────┐   内核端口    ┌──────────────────────────────────────────┐
│ H5Box API（不变）    │◄────────────►│ 内核 Worker（blob:）── 进程 Worker ×N（blob:）│
│ box.share → 中继     │   控制端口    │ frame.js：启动内核、加 CSP、注册并回答 SW    │
│                     │◄────────────►│ Portal SW · IndexedDB · Cache（镜像）       │
└─────────────────────┘              └──────────────────────────────────────────┘
```

- **握手**：`boot()` 建一个 `<iframe allow="cross-origin-isolated" sandbox="allow-scripts allow-same-origin allow-downloads" hidden>`。`frame.js` 一运行就向父窗口发 hello（并开始下载 `kernel.worker.js` 和 `process.worker.js`）；嵌入方核对 `event.source` 是这个 iframe、`event.origin` 是 frame 的源，再以 frame 的源为 targetOrigin 发 `FrameStart`：启动参数和两个 MessagePort。`frame.js` 运行后先自查共享内存（见下面的“没有共享内存时”），没有就什么也不下载，收到 `FrameStart` 当即经内核端口回答，`boot()` 以 `EOPNOTSUPP` 拒绝。嵌入页面自己的 CSP 不放行 frame（`frame-src`，没有它时 `child-src`、`default-src`）：等待期间收到这个页面的 `securitypolicyviolation`（只算强制执行的策略，report-only 的不算；被拦的地址是 frame 的 URL 或它的源，各浏览器报的不同；事件是 composed 的，iframe 在 shadow root 里也收得到）就当即以 `EACCES` 拒绝，消息里是拦下它的那条指令连同取值（`EACCES: this page's Content-Security-Policy refuses the frame <URL>: its "frame-src 'self'" must allow <frame 的源>`），不必等 load。iframe 加载完 5 秒还没有 hello（错误页、被别的策略拦下、不是 `frame.html`）则 `boot()` 以 `ETIMEDOUT` 失败并说明需要的头；iframe 加进页面 20 秒既没有 `load` 也没有 hello（Firefox、WebKit 里被策略拦下的加载不触发 `load`，地址不通；浏览器没报上面的事件时）也以 `ETIMEDOUT` 失败，说明可能是哪些策略。iframe 都随之移除。
- **内核端口**原样转交给内核 Worker（`BootMessage.port`）：调用、结果和事件直接在嵌入页面和内核 Worker 之间走，frame 的主线程不在数据通路上。`H5Box` 一行不改，只是 link 换成这个端口上的 `WorkerLink`。内核 Worker 在两个端口上都接受调用（frame 自己回答 SW、显示屏幕时也要调用），事件只发给嵌入方，启动结果两边都告诉。frame 那一条只接受 frame 一侧自己调的（`FRAME_CALLS`：Portal 的流与只读的文件，`display` 的屏幕操作与包的文件；流与文件只认它自己开的），别的 `EACCES`（`kernel/frame-gate.ts`；frame 一侧经由它推出的类型 `FrameKernel` 调，多调一个方法编不过）；`boot` 只认第一条。
- **控制端口**上的请求：`portals`（为某个 box id 注册 SW 并回答它，可带它的 CSP）、`ping`（见下面的“frame 没了”；内核端口上也有 `ping`，由 box 的 Worker 回答）、`display`（[display.md](display.md)“页面上的屏幕”）、`persist`（`box.persistStorage()`：frame 的文档调 `navigator.storage.persist()`，见下面的“存储的持久授权”）、`serial`（`box.serial.request()`：frame 的文档浮一条让用户点、开选择框，回复带选好的口的 `getInfo()`，见 [serial.md](serial.md)）和 `keyboard`（键盘去了嵌入方页面上的元素、或从那里进了 frame：[desktop.md](desktop.md)“网页窗口”；带嵌入方的 `performance.now()`（`now`）与手势的时刻（`at`），frame 据此把它与屏幕上最近一次按下按用户操作的先后排，而不是按消息到达的先后；缺这两个字段的（更旧的 h5box.js）frame 仍按到达先后判，更旧的 frame.js 不理它们，两种混用都是原来的行为，握手不拒绝）；frame 的回复只有成功与否和错误文本、`pong`，另有内核 Worker 报错时的 `failed`（同 Worker 的 `error` 事件）与 `keyboard`（`away` 是听到了；`taken` 是盒里的页面自己拿走了键盘，嵌入方把它还回去）。嵌入方不信任 frame 发来的任何东西：box 的页面与 frame 同源，能篡改 frame 页面，所以 Portal URL 由嵌入方按 frame 的 URL 自己算，`pong` 只当“还活着”。Firefox、WebKit 里盒里的页面碰得到 frame 的文档（实测）：经它调内核只剩 frame 自己的那些调用（上一条），但仍能冒充屏幕、给嵌入方发假的 `failed`、`keyboard`；能做到什么、仍剩下什么、给嵌入方的建议见 [desktop.md](desktop.md)“网页窗口/安全”。
- **frame 没了**（`src/api/frame.ts` 的 `watchFrame`）：iframe 被摘出文档、被导航走或重新加载，frame 的渲染进程崩溃（box 里的 JS 程序吃光内存时会这样）或被浏览器结束（“浏览器差异”缺口 18）。判定之后 box 被关掉、内存里的状态全丢，所以宁可晚几秒发现，也不误杀一个还能用的 box。嵌入方从握手起（启动期间也算）每秒看一眼（`WATCH_MS`）：
  - iframe 不在文档里（`isConnected`）当即判定；此后发出的调用不出门、当即失败，不必等下一眼。
  - 同源的页面又发 hello（重新加载、iframe 在 DOM 里被挪动）当即判定。
  - 否则同时发两个 `ping`：控制端口上的由 frame 页面的主线程回 `pong`，内核端口上的由 box 的 Worker（内核的，或精简 box 的）在消息处理里当即回 `pong`（`src/kernel/worker.web.ts`、`src/lite/service.ts`，不进内核的调用队列；`WorkerLink.onPong`）。任一个回答就算活着；欠着时不再发。
  - 两个信号各自独立：内核端口直通 Worker，frame 页面的主线程被占住时 box 照常能用（只有 Portal 暂时不通）。主线程会被同源的页面占住：没有 DIP 的地方（Firefox、WebKit，不带 DIP 的 Chromium）预览页与 frame 页面共用事件循环，预览页的死循环、开发者停在预览页的断点上、Firefox 里的 `alert()` 都能超过 10 秒；这时 Worker 回答，不判定（浏览器步骤实测：frame 页面的主线程空转 15 秒，其间的调用 1 ms 内返回，之后也不判定）。反过来 Worker 在忙（同步的长循环、调试器停在 Worker 里）而主线程活着，也不判定。启动期间 Worker 还没起来，由主线程顶着。进程崩溃、页面被导航走时两边都没了，才判定。
  - **只在回过 `pong` 之后按沉默判定**：`h5box.js` 打在嵌入方的包里，frame 的源上的 `dist/` 另外部署，滚动发布、HTTP 缓存里的旧 `frame.js` 都会让两边版本不一致。从没回过 `pong` 的 frame（比 `h5box.js` 旧）只有前两种判定（与 v0.1.0 一样，没有崩溃的判定），不误杀；不回只会让它自己少一种判定，不违背“不信任 frame 发来的内容”。
  - **判定的条件**：一个 `ping` 没有回音，自它发出起至少有 3 眼（`MISSES`）见它没回，**并且**至少过了 10 秒（`SILENCE_MS`，单调时钟 `performance.now()`）。
  - **时限**：前台和每秒一眼的后台都是 10–11 秒（实测 Chromium 153：导航到 `about:blank` 10.9 s、`Page.crash` 10.9 s；摘出文档与重新加载当即）；Chromium 把隐藏超过 5 分钟的页面的链式定时器降到每分钟一次，这时是没回的 `ping` 发出后 3 分钟、frame 没了之后 3–4 分钟，标签页回到前台后剩下的眼按每秒走。
  - **不误报**：回答走消息事件，浏览器不对它降频；定时器降频只是让眼变稀，每两眼之间 `pong` 早已回来。标签页或电脑睡醒时，过期的定时器只算一眼，接下来的两眼各隔至少 1 秒，`pong` 早到了。3 眼加 10 秒的理由：只按眼数（原来的 10 眼）后台要等 10 分钟，这期间调用一直挂着；只按时间，睡醒时过期的那一眼就会误判；两者都要，前台由 10 秒决定，后台由 3 眼决定，睡醒后还有至少 2 秒等回答。内核不回答某个调用、长时间没有调用都与判定无关。
  - 判定后与精简 box 卡死时一样：box 结束（iframe 移除、端口关闭），进行中的调用、运行中进程的 `exited` 和之后的每个调用都以同一个错误结束（`EIO: the box's frame stopped responding and was shut down (<原因>); boot a new one`，原因是 `its iframe was taken out of the document`、`its page was loaded again` 或 `neither its page nor the box's worker has answered for 10 s`），`box.shutdown()` 当即结束，`box.onFailure(listener)` 的监听者得知一次（`WorkerLink.stop`，见下面）。
  - 判定不靠 MessagePort 的关闭（Chromium 里被移除的 iframe 的端口不报告关闭）。部署时 frame 的源上 `dist/` 的文件要来自同一个版本。
- **嵌入页面重新载入、离开**：iframe 连同内核与进程的 Worker 随页面卸载，box 结束（不在卷里的都没了；有卷时 `pagehide` 里开始提交，不等完），新页面重新 `boot()`。官方发布的 Firefox 155、160 实测（[testing.md](testing.md) 的“查清”一条）：重新载入（浏览器的、页面里的 `location.reload()`）、再载入同一地址、去 `about:blank`、跳到同站别的页面再回来（不进 bfcache）、`shutdown()`（约 0.3 s）后在同一页重新 `boot()` 都正常，新页面的 box 0.1–1.1 s 内起来。Playwright 的 Firefox 导航后跟丢这种页面（“浏览器差异”），浏览器步骤在那里关掉页面另开一页。

**存储的持久授权**：`box.persistStorage(): Promise<boolean>` 在 box 的存储所在的文档里调 `navigator.storage.persist()` 并返回浏览器的答复，
免得空间不够时浏览器清掉镜像缓存与 OPFS 挂载：不用 frame 时在嵌入页面上，用 frame 时由 frame 的文档调（经控制端口，不设时限：Firefox
先问用户；frame 总会作答，没有 `navigator.storage` 时以 `EOPNOTSUPP` 答；比 `h5box.js` 旧的 `frame.js` 在 hello 里不声明这一项，直接
`EOPNOTSUPP`）。卷的存放处在嵌入方的源上，那边由嵌入方自己在页面上调 `navigator.storage.persist()`。精简 box 一样（在 frame 里回退的也由
frame 的文档调）；Node 下答 true（宿主的文件与内存没有谁会清）。实现是 `KernelLink.persist`：`openFrame` 挂在 frame 的 `WorkerLink` 上，
Node 的 `LocalLink` 答 true，都没有时由本页 `persistHere()` 调。

**谁运行什么**：

| 部分 | 在哪里 | 理由 |
| --- | --- | --- |
| 内核、进程、镜像缓存（Cache API） | frame | 与源绑定的东西都在 frame 的源上 |
| 卷的存放处（嵌入方给的，如 IndexedDB） | 嵌入方，经端口服务给 frame 里的内核 | 是嵌入方的数据（[volumes.md](volumes.md)） |
| Portal 的 SW 及回答它 | frame | SW 只管自己源上的 URL；`enablePortals()` 的 `serviceWorkerUrl` 被忽略，用 frame 旁边的 `portal.sw.js` |
| `box.fetch`、`box.connect`、`box.webSocket`、`onPortal`、`portalUrl()`、`stopPortal` | 嵌入方，经内核端口 | 本来就是 link 上的调用；字节直达内核 |
| `box.share` 和中继的 WebSocket | 嵌入方 | 分享是嵌入方的决定。中继的 URL 含令牌，放进 frame 就等于交给 box：程序能直连中继、用令牌发布任意内容；CSP 也就不必放行中继 |

**网络策略**。`frame.js` 收到启动参数后、启动任何 Worker 之前，以 `<meta http-equiv="Content-Security-Policy">` 加入（`src/frame/protocol.ts` 的 `framePolicy`，策略加上后只能再收紧）：

```
default-src 'self'; script-src 'self' blob: 'unsafe-eval' 'wasm-unsafe-eval';
worker-src blob: <frame 旁的 portal.sw.js>; connect-src 'self' <网关 URL> <connect…>;
object-src 'none'; base-uri 'none'; form-action 'none'
```

- 每个 Worker 都从 blob: URL 启动，继承创建者的策略：内核 Worker 由 frame 用下载的脚本文本创建，进程 Worker 由内核同样创建（`cacheWorkerScript: false` 在 frame 里无效），程序里再起的 blob: Worker 也一样。从 URL 加载的 Worker 的策略来自那个响应的头，会逃出策略，所以 `worker-src` 不含 `'self'`；唯一的 URL 是 `portal.sw.js`（注册 SW 也受 `worker-src` 管），把它当专用 Worker 启动时它什么也不做。
- `connect-src` 管 fetch（含 `no-cors`）、XHR、WebSocket、EventSource、WebTransport、`Cache.add`；`script-src` 管 `importScripts` 和动态 `import()`；字体、图片等落到 `default-src 'self'`。被拒的请求不离开浏览器：浏览器测试里两台服务器都没有收到任何请求，Worker 里触发 `securitypolicyviolation`。允许执行代码（`'unsafe-eval'`，JavaScript 可执行文件和 Node.js 运行时都靠 `new Function`）和编译 WebAssembly：策略管的是网络，不是代码。
- **嵌入方怎样放行**：`network.wisp` 自动加入（完整 URL，路径以 `/` 结尾按前缀匹配，令牌在路径里）；`boot({ frame: { url, connect: [...] } })` 再加：路径以 `/` 结尾放行它下面的一切，否则只放行这一个资源；只收 http(s) 和 ws(s)，`;`、`,`、`'` 百分号编码，没有查询和片段。注意 CSP 的协议匹配：`ws:` 的源也匹配同一主机的 `wss:`、`http:`、`https:`。
- `'self'` 是 frame 的源本身：静态文件、Portal、镜像。所以 frame 的源上不能有别的东西。镜像由 frame 里的内核按 Range 读，放在 frame 的源上（推荐），或者列进 `connect` 并让服务器允许 CORS（`Range`、`If-None-Match` 要预检，`Content-Range` 要 `Access-Control-Expose-Headers`）；`installFiles()` 的 URL 同理。
- **不覆盖**：
  - **box 的程序经 Portal 交付的页面**。它是普通网页，不在这个策略下：能任意联网（文档的图片、脚本、导航、表单、WebRTC 本来就拦不住），与 frame 同源（同一分区），能读写这个源的存储、操纵 frame 页面（Firefox、WebKit，实测；Chromium 里 frame 页面带 DIP，实测访问不了；够得着什么见 [desktop.md](desktop.md)“网页窗口/安全”）。用户打开它是这样，嵌入方自动打开它也是这样：演示页把每个 Portal 预览在 iframe 里，所以 box 里的程序只要监听一个端口、给出一个页面，就能越过网络限制。要网络限制对 box 的程序也成立，嵌入方不要自动加载 Portal 页面；`enablePortals({ csp })` 能给这些页面加一条策略（见“Portal”的“嵌入方追加的 CSP”），挡得住写得不小心的页面，挡不住存心绕过的。它够不着嵌入方：跨源，DOM、存储、cookie 都隔开（浏览器测试验证）。
  - **网关**：box 的程序（JavaScript 的也一样）能直接连网关，用它的令牌，这与内核的网络等价；目的地由网关的策略把关。策略文本里有网关的 URL（含令牌），程序看得到。连网关的是 frame 里的内核，网关的 `--origin` 要写 frame 的源；连中继的是嵌入页面，中继的写嵌入方的源。
  - 中继的 WebSocket 在嵌入页面里，不受这个策略约束；访客只到达分享的端口。
  - 资源耗尽和侧信道：box 能让 frame 的进程忙死、耗尽内存或崩溃（JS 进程没有内存上限）；Spectre 类攻击由跨源隔离和站点隔离（frame 在另一个渲染进程里）缓解，不由 h5box 保证。

**头和属性**。box 要的共享内存（SharedArrayBuffer）在 frame 里，嵌入页面一侧不用它（`src/index.ts`、`src/api/`、`src/agent/` 里除了不用 frame 时的那道检查，没有用到 `SharedArrayBuffer`、`Atomics`、`crossOriginIsolated`；内核端口上的消息都是普通的结构化克隆）。frame 得到跨源隔离有两条路，部署方两样头都发：

| | 嵌入页面 | `frame.html` | 浏览器 |
| --- | --- | --- | --- |
| frame 自己隔离 | 不要求 | `Document-Isolation-Policy: isolate-and-require-corp` | Chromium 137 起（Chrome 的公告：先是桌面版）；Firefox、Safari 不支持 |
| 嵌入页面隔离 | `Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: require-corp` | `Cross-Origin-Embedder-Policy: require-corp`，iframe 委派 `cross-origin-isolated` | 所有浏览器 |

- `frame.html`：`Cross-Origin-Embedder-Policy: require-corp`、`Cross-Origin-Resource-Policy: cross-origin`（嵌入页面的 COEP 要求跨源嵌入的文档声明允许）、`Document-Isolation-Policy: isolate-and-require-corp`。DIP 的取值与 COEP 对应：`require-corp` 对 `isolate-and-require-corp`，`credentialless` 对 `isolate-and-credentialless`（两个都实测隔离）。只带 DIP 不带 COEP 的 frame 在不隔离的页面里也隔离，但隔离的页面（COEP）不加载它（实测无回音），所以 COEP 照发。建议再加 `Content-Security-Policy: frame-ancestors <嵌入方的源>`，限定谁能嵌入（只能用头，meta 不支持）。COOP 对 iframe 无效。
- 嵌入页面：隔离（COOP + COEP）时两条路都通；不隔离时只有支持 DIP 的浏览器里通，别的浏览器里 `boot()` 当即以 `EOPNOTSUPP` 拒绝（嵌入方可以据此降级）。有 CSP 的话 `frame-src` 要放行 frame 的源（不放行时 `boot()` 当即以 `EACCES` 拒绝）；Permissions-Policy 禁 `cross-origin-isolated` 只挡得住第二条路。
- iframe（`boot()` 自己建）：`allow="cross-origin-isolated"`：第二条路要它，这个权限默认只给同源的 frame，必须委派；第一条路不看它。`sandbox="allow-scripts allow-same-origin allow-downloads"`：frame 要它的源（存储、SW）和脚本，另放行下载，别的都不给（弹窗、导航顶层页面、表单）。放行下载意味着盒里的页面（网页窗口里的页面）与外壳的文件窗口能发起下载，不经用户手势也能下（Chromium 153 里实测，见 [status.md](status.md) 的已知限制）：这是项目所有者 11-27 定的取舍（不做开关）。对跨源的 frame，这两个标志合用并不能让它摘掉沙箱。
- **嵌入方按需开放的浏览器能力**：`boot({ frame: { url, allow: [...] } })`（`FrameOptions.allow`，类型 `FrameCapability[]`）。不给时 iframe 的两个属性与上一条逐字相同；给了时按下表加，次序固定（与给的次序无关，重复的只加一次）；不认识的名字（含 `undefined`、空位、不是数组）在建 iframe 之前以 `EINVAL` 拒绝，不默默忽略。映射是纯函数 `frameAttributes()`（`src/api/frame.ts`）。

  | 能力 | 加在哪里 | 开了之后谁用 |
  | --- | --- | --- |
  | `'pointer-lock'` | `sandbox` 加 `allow-pointer-lock` | 显示：程序锁指针时 frame 的文档锁浏览器的指针（[display.md](display.md)“指针锁、全屏与键盘锁”）；不开时程序拿不到锁，内核日志说怎么开 |
  | `'fullscreen'` | `allow` 加 `fullscreen` | 显示：程序要全屏时 frame 的文档进浏览器的全屏（frame 的 iframe 随之占满显示器）；不开时只在容器里全屏，日志说怎么开 |
  | `'screen-wake-lock'` | `allow` 加 `screen-wake-lock` | 显示：程序抑制空闲（`zwp_idle_inhibit_manager_v1`）、它的窗口显示着时 frame 的文档要 Screen Wake Lock（[display.md](display.md)“常亮”）；不开时拿不到，日志说怎么开 |
  | `'autoplay'` | `allow` 加 `autoplay` | 以后：声音，没有人在 frame 里点过时也能出声 |
  | `'clipboard-write'` | `allow` 加 `clipboard-write` | 显示：盒里复制的文本写进系统剪贴板时 `execCommand('copy')` 没成的退路（`navigator.clipboard.writeText`，Chromium 的 frame 里要它；`execCommand` 不要）；把图片写进系统剪贴板没做（display.md“剪贴板”）。粘贴与拖入不要权限 |
  | `'serial'` | `allow` 加 `serial` | 串口：frame 的文档与内核 Worker 能用 Web Serial（`getPorts()`、`requestPort()`）；嵌入方的 `box.serial.request()` 由 frame 浮一条让用户在 frame 里点，选择框从那一下打开（[serial.md](serial.md)） |

  这些都只是让 frame 的文档能向浏览器要，要不要、什么时候要由 box 的代码定（指针锁、全屏只在人的手势里）；嵌入页面自己的
  Permissions-Policy 不许的，委派也给不了。安全上多出来的是：开了 `pointer-lock` 后 box 里的程序能在人点击屏幕之后藏起光标、拿相对移动
  （Esc 放开），开了 `fullscreen` 后能在人按键、点击之后让 frame 占满显示器（浏览器显示退出的提示）。
- iframe 放在哪里：默认加进 `document.body`；`boot({ frame: { url, parent } })` 放进嵌入方给的节点（`Element` 或 `ShadowRoot`，Shadow DOM 里的也行），嵌入别人网站的浮窗可以只动自己的根节点。
  - 握手不看 iframe 在哪棵树里：核对的是 `event.source` 为 iframe 的 `contentWindow`、`event.origin` 为 frame 的源（Chromium 153 实测：closed shadow root 里的节点和 shadow root 本身都照常启动、调用）。
  - `boot()` 失败（`ETIMEDOUT`、`EOPNOTSUPP` 等）和 `shutdown()` 时 iframe 照常从这个节点里移除。
  - 节点不在文档里时 `boot()` 当即以 `EINVAL` 拒绝（`EINVAL: frame.parent is not in the document`）：不在文档里的 iframe 不加载，否则会一直等下去。
  - **启动后嵌入方把这个节点（或它的祖先）从文档里摘掉，或者挪到别处**（DOM 的移动等于摘掉再插入，iframe 会重新加载）：iframe 的页面被卸载，内核 Worker 连同其中的进程随之结束，不在卷里的文件都没了。box 随即失效（见上面的“frame 没了”：摘出文档在下一眼或下一个调用时判定，挪动后重新加载的页面一发 hello 就判定），`onFailure` 得知；要重新 `boot()`，把节点插回去不能恢复（重新加载的 frame 页面没有人跟它握手）。改动之前 Chromium 153 实测摘掉后立刻发的调用还有回答，1 秒后的调用一直没有回答，Firefox、WebKit 两次都没有回答。
- Chromium 153 实测（Playwright 的 headless shell 与完整 Chromium 结果相同，跨站的 iframe）：嵌入页面不隔离、frame 带 COEP 和 DIP 时，frame 的 `crossOriginIsolated` 为 true，有 SharedArrayBuffer；`allow` 去掉、写成 `cross-origin-isolated 'none'`、去掉 `sandbox` 都一样。嵌入页面隔离时，带 DIP 的 frame 没有 `allow` 也隔离，只带 COEP 的没有 `allow` 就不隔离。frame 里从 blob: 起的专用 Worker 继承隔离，Worker 里再起的也继承（内核与进程 Worker 就是这样起的）：`crossOriginIsolated`、SharedArrayBuffer、共享的 WebAssembly.Memory、`Atomics.wait`、把 SharedArrayBuffer 发给 Worker 都可用。工作站的整套回归（7ff9a5b）里：Firefox 不支持 DIP，嵌入页面不隔离时 `boot()` 当即以 `EOPNOTSUPP` 拒绝（13 ms）；WebKit 的 `56-frame-isolation` 5 步全过（步骤接受两种结果，没有记下走的是哪一种）。
- frame 下载的脚本和镜像与它同源，不需要 CORP。`portal.sw.js` 不在源的根目录时要 `Service-Worker-Allowed: /`：Portal 的 URL 是 `/__portal__/…`，SW 的作用域必须覆盖它。Portal 的响应由 SW 加上 COEP 和 `CORP: cross-origin`（原有）；Portal 页面不需要隔离，不加 DIP。
- 本地：`scripts/serve.mjs` 给 `frame.html` 发 `CORP: cross-origin` 和 `Document-Isolation-Policy: isolate-and-require-corp`、给 `*.sw.js` 发 `Service-Worker-Allowed: /`；测试用的 `createServer(dir, { isolated: false })` 不发 COOP、COEP，`{ documentIsolation: false }` 不发 DIP。`http://127.0.0.1:<端口>` 和 `http://localhost:<端口>` 是两个源（也是两个站点），一个服务器同时服务两者：`http://127.0.0.1:8080/dev.html?frame=http://localhost:8080/dist/frame.html`（开发者视图加 `?node=1`、`?net=` 照常）。

**没有共享内存时**。`boot()` 先查 box 将要运行的地方：不用 frame 查嵌入页面，用 frame 只由 frame 查自己（`src/api/isolation.ts`）。三项任一不成立都算没有：`crossOriginIsolated`、`SharedArrayBuffer` 存在、能建出共享的 `WebAssembly.Memory`（Chromium 在不隔离的文档里也建得出，所以第一项是 Chromium 里起作用的那项）。错误是 `H5BoxError`，按 `code` 判断：

| `code` | 什么时候 | 多快（Chromium 153） |
| --- | --- | --- |
| `EOPNOTSUPP` | 没有共享内存：不用 frame 时在嵌入页面，用 frame 时在 frame 里。消息以固定的 `EOPNOTSUPP: no shared memory for h5box` 开头，接着是在哪里（`in this page` 或 `in the frame <URL>`）、原因，和两条出路 | 不用 frame 0.3 ms；用 frame 时 frame 一加载完就回，调用到拒绝约 20 ms，frame 只下载了 `frame.html` 和 `frame.js` |
| `EACCES` | 嵌入页面的 CSP（`frame-src`、`child-src` 或 `default-src`）不放行 frame 的源；消息说明是哪条指令 | 浏览器报出违规就拒绝（Chromium 153 实测：响应头的 `frame-src`、`<meta>` 的 `default-src` 加 closed shadow root 都在 10 ms 内） |
| `ETIMEDOUT` | frame 页面没有开始：地址错（404）、被 COEP 或 CORP 拦下（或被 CSP 拦下而浏览器没报违规）、不是 h5box 的 `frame.html`、服务器不回 | iframe 的 `load` 之后 5 秒（Chromium 给被拦下的加载一个错误页，也触发 `load`）；一直没有 `load` 时，加进页面 20 秒（Firefox、WebKit 里被策略拦下的加载不触发 `load`） |

```js
try {
  box = await boot({ frame: 'https://sandbox.example/h5box/frame.html', rootfs });
} catch (err) {
  if (err.code !== 'EOPNOTSUPP') throw err;
  // 这个浏览器里 box 跑不起来：降级（不提供终端、改到服务器上执行……）
}
```

20 秒是这样定的：`frame.html` 加 `frame.js` 约 10 KB，hello 在下载内核之前就发，慢的移动网络上也只是几个来回；再长，嵌入方回退（如改用不带 frame 的精简 box）要等得太久。内核 Worker 自己还有一道检查（没有 SharedArrayBuffer 时报 `EIO`），正常走不到。

**回退到精简 box**：`boot({ fallback: 'lite' })` 在上面会报 `EOPNOTSUPP` 的情形下不拒绝，而是给一个精简 box（`LiteBox`，`mode` 为 `'lite'`，[lite.md](lite.md)）。

- 它是 JavaScript 模拟的 bash（just-bash）加内存里的文件，跑在一个普通 Worker 里，不需要共享内存。
- 用 frame 时由 frame 在自己的源上起这个 Worker，脚本是 `lite.worker.js`。
- 命令行、文件、宿主命令、agent 的工具照常用，需要内核的接口统一以 `EOPNOTSUPP` 拒绝。
- 页面一侧的 `lite.js` 和 Worker 的 `lite.worker.js` 只在回退时下载：隔离的页面带这个选项仍得到完整的 box，一个也不下载。
- 浏览器步骤 `56-lite` 在 Chromium、Firefox、WebKit 都过；Firefox、WebKit 不支持 DIP，frame 不隔离时那里真的走这条回退（数字见“浏览器差异”的支持矩阵）。

**部署**：

- 把 `dist/`（`frame.html`、`frame.js`、`kernel.worker.js`、`process.worker.js`、`portal.sw.js`）原样放到一个**专用的域名**上，与嵌入方是不同的可注册域名（不要用主站的子域名：同站的子域名能设置主站域名的 cookie，Portal 页面的表单和导航是带 SameSite cookie 的同站请求）。上面只有 h5box 的静态文件和镜像，不设 cookie，不跑别的服务：box 的程序能读它上面的一切。
- **存储分区**：Chromium（Firefox、Safari 也一样）按顶层站点给跨站 iframe 的存储和 SW 分区。于是：
  - 不同的嵌入方（顶层站点）用同一个沙箱域名，box 的存储和 SW 也彼此隔开；不分区的浏览器里则共用，所以用 `frame-ancestors` 限定嵌入方。
  - 同一个嵌入方下的多个 box 同源同分区：镜像缓存、Portal 彼此可达，一个 box 的 Portal 页面还能操纵另一个 box 的 frame 页面。只有互相信任的 box（同一个用户的东西）才能共用一个源；否则每个 box（或每个信任域）用自己的子域名 `<id>.sandbox.example`（通配 DNS 和证书，同一份静态文件），子域名之间是不同的源；把域名报进 Public Suffix List，它们也就是不同的站点，cookie 隔开（同中继）。
  - 不同的用户在各自的浏览器里，本来就隔开；服务器上只有静态文件，没有用户数据，所以所有用户可以共用一个沙箱域名。
  - Portal URL 只在嵌入页面的 iframe 里有效：在新标签页里打开它是顶层页面、第一方分区，那里没有这个 box 的 SW。给别人看用 `box.share`。演示页在 frame 模式下把 Portal 链接打开在预览里。嵌入页面自己发请求用 `box.fetch`：页面的 `fetch()` 不经 frame 的 SW。
  - 阻止第三方存储的浏览器设置下，frame 里的镜像缓存和 SW 可能不可用（未验证）。
- 生产环境用 https，网关用 wss。

**代价**（Chromium 153，浏览器步骤 `55-frame.mjs`，同一页面里各启动 4 次取后 3 次的中位数，调用和回显各取中位数与 p90；4 核容器，几次运行的范围）：

| | 页面里 | frame 里 |
| --- | --- | --- |
| 启动（镜像已缓存） | 40–63 ms | 61–87 ms |
| 一次调用（`box.exists`），中位 / p90 | 0.05–0.06 / 0.07–0.08 ms | 0.04–0.06 / 0.06–0.08 ms |
| 终端回显（输入到输出事件），中位 / p90 | 0.06–0.07 / 0.08–0.14 ms | 0.03–0.07 / 0.05–0.14 ms |
| 终端输出 `seq 1 50000`（339 KB），BusyBox 的 seq | 454–812 ms | 507–629 ms |
| 同上，toolbox 的 seq（没有 BusyBox 时） | 58–69 ms | 42–55 ms |

启动多出的约 20–30 ms 是 iframe 文档、`frame.js` 和两个 Worker 脚本的下载（重新验证）以及从 blob: 启动内核 Worker。调用和终端输出看不出差别：端口直通内核 Worker。上表是 `frame.html` 还不带 DIP 时测的：Playwright 默认的 Chromium（headless shell）不做站点隔离，那时 frame 与嵌入页面同在一个渲染进程（嵌入页面主线程忙 600 ms，frame 的定时器也停着）。带 DIP 的 frame 进自己的进程，同一步骤里 frame 的调用与回显中位数变成 0.11–0.16 ms（页面里仍是 0.05 ms），是跨进程的 MessagePort 的代价，不是 DIP 本身：完整的 Chromium（`channel: 'chromium'`，有站点隔离）里 frame 带不带 DIP 都在自己的进程，调用、回显都约 0.1 ms，与嵌入页面不隔离时一样。演示页冷启动（新的浏览器上下文）状态栏显示约 200 ms。

**启动时读、同源 JS 写得到的东西**。box 所在的源（不用 frame 时是嵌入页面的源，用 frame 时是 frame 的源）上，写得到这个源的存储的 JS 有：JavaScript 可执行文件（`jsExecutables`，Node.js 运行时就是这个源的 Worker 里的 JS）、Portal 页面（预览在 iframe 里的、桌面的网页窗口里的也是；网页窗口不用嵌入方动手，盒里一个 Link 条目加 `launch()` 就开，用 frame 时默认放行，见 [desktop.md](desktop.md)“网页窗口”的“安全”）、不用 frame 时嵌入页面上的一切脚本。下表是启动时会读的、它们写得到的东西：一次越界改了它们，以后起的 box 读进来，就成了长期驻留。

| 东西 | 启动时怎么读 | 被改之后 | 现在 |
| --- | --- | --- | --- |
| 镜像的头和索引 | **没给摘要**：每次向服务器要（`boot()` 起内核 Worker 的同时由页面先要，一个 206 随挂载交给内核，内核照常核对），304 时由 HTTP 缓存给；Cache API `h5box-images` 的 `/.h5box-image/head?<URL>` 只记块是哪个镜像的。**给了摘要**（`rootfsSha256`、`snapshotSha256`、`mountImage(…, { sha256 })`）：第一次从服务器来，之后按摘要存进 Cache API（`/.h5box-image/pinned/<摘要>?<URL>`），下次先取缓存、算出的 SHA-256 对上摘要才用，这时不发请求；对不上丢掉、照旧向服务器要 | 没给摘要：改那条记录：多删、多读块。给了摘要：把缓存里的头换成别的镜像的、改一个字节、截短 | **堵上**（11-27 起；以前头和索引存在 Cache API，换得掉）：没给摘要时 JS 写不进 HTTP 缓存。给了摘要：缓存里的头先核对摘要，换成别的、改一个字节的都丢掉重取（浏览器步骤 `12-image-integrity`、单元测试 `image.test.ts` 逐项）；这条记录只存头与索引本身，文件长度取头里记的，没有别的可改；服务器上的镜像不是钉住的那个：从缓存启动时头不再问服务器，读第一块时报 `EIO: … changed on the server; reload`（长度碰巧相同是那一块 `corrupt`），不从缓存启动时对不上摘要 `EIO` |
| 镜像缓存里的块（`/.h5box-image/<id>/<块号>`） | 读到哪块取哪块 | 程序的字节被改 | 版本 3：按索引里的 SHA-256 核对，对不上丢掉重取（给没给摘要都这样）。版本 1、2 只有 CRC-32，补 4 个字节就对上 |
| 嵌入方存在这个源上的快照（OPFS、IndexedDB 里的导出，`boot({ snapshot })`） | 按 slice 读 | 同上 | 给了 `snapshotSha256`：**堵上**（层的索引还钉住下层的摘要）。条件见下面“摘要放在哪里” |
| Portal 的 Service Worker 的注册 | 浏览器按注册把 Portal 的请求交给它；注册地址里带嵌入方的 CSP（`?csp=`），SW 按它给 box 的每个响应加上 | 注销：Portal 停摆（拒绝服务）。重新注册只能用这个源的服务器上已有的脚本（SW 脚本的请求不经 SW，也不能是 `blob:`），推荐的部署里那只有 h5box 的文件，但能换掉或去掉 `?csp=`（盒里的页面实测做得到，三家各一轮） | 靠别的手段：`enablePortals({ csp })` 带 `worker-src 'none'`（或只放 `blob:`），Portal 页面就注册不了（三家实测），放行时 `enablePortals()` 记 `warn`；专用 Worker 里没有 `navigator.serviceWorker`（Chromium 153 实测），frame 里 CSP 的 `worker-src` 也只放行 `portal.sw.js`。注销堵不上 |
| SW 脚本本身 | 浏览器自己存，不在 Cache API 里 | — | JS 写不到 |
| Portal SW 的客户端表（Cache `h5box-portal-clients`） | SW 重启后读回 | 把一个文档的子资源导到同一个源上别的 box 或端口 | 堵不上；只影响已经打开的文档（客户端 id 每个文档随机），不进以后起的 box |
| h5box 的脚本（`frame.html`、`frame.js`、各 Worker 脚本） | 每次向服务器要（HTTP 缓存） | — | JS 写不进 HTTP 缓存；换得了它们的只有 SW（注册那一行）和服务器。嵌入方核对部署的文件用 `pack:dist` 的 `SHA256SUMS`，嵌入页面里的 `h5box.js` 可加 SRI |
| localStorage、cookie | h5box 不读 | — | — |
| 挂进 box 的 OPFS 目录、页面给的目录、卷（嵌入方的存放处，如 IndexedDB） | 嵌入方挂载时 | box 里的程序读到被改的文件 | 不是 box 启动的输入，是嵌入方给的数据；同源的 JS 写得到（卷用摘要防损坏，防不了改得了存放处的人） |

- **摘要放在哪里**：摘要不能存在 box 的源上，那里的 JS 能把它连同镜像一起换掉。用 frame 时嵌入页面在另一个源上，存在嵌入方的代码、存储、服务器都行；不用 frame 时只能写在嵌入方的代码里（打包进去）或向服务器要。不用 frame 时还有一层：Portal 页面在 iframe 里预览时能直接操纵嵌入页面（见下一段），它活着的时候改什么都行；摘要防的是“改了缓存、等以后的 box”这一种。
- **`pack:dist` 的 `SHA256SUMS` 与镜像的摘要各管什么**：前者是 h5box 的代码（`dist/`），嵌入方部署前核对，上线后靠服务器和 TLS，浏览器里没有东西按它核对 Worker 脚本（`new Worker` 没有 integrity）；后者是 box 跑的数据（镜像），浏览器每次读都按它核对，因为数据缓存在同源 JS 写得到的地方。两样都要：代码被换了，核对摘要的代码本身也就不可信了。
- **都堵不上的**：同源的 JS 删掉缓存（只是多下载）、注销 SW、用掉存储配额，都是拒绝服务；没给摘要时，头、索引与块一起换掉。

**不用 frame 的嵌入方要知道**：box 的一切与嵌入页面同源。WebAssembly 程序仍只能调用内核，出站网络只经网关；但 JavaScript 可执行文件（默认关闭）能读写这个源的全部存储、带着 cookie 请求这个源、绕过网关直接联网；Portal 页面与嵌入页面同源，在 iframe 里预览它就等于让 box 的程序在嵌入页面里执行脚本（`parent.document`、页面上的全局对象都够得着）。所以不要开 `jsExecutables` 运行不可信的代码，不要在页面里加载不可信程序的 Portal 页面（取数据用 `box.fetch`，给人看用 `box.share`，它的每个分享是独立的源），或者把整个应用放到一个专用的源上。

**测试**：`tests/unit/frame.test.ts`（CSP 源表达式与策略、端口上的 `WorkerLink`、没有共享内存的错误连同错误码经端口传到 `boot()`、由别处提供的 Portal、嵌入页面的 CSP 拦下 frame 时的 `EACCES` 与不算数的违规；假时钟（定时器与 `performance.now()`）下的 `watchFrame`：一小时没有调用、内核不回答某个调用、每分钟一眼、睡一天都不误判，主线程不回而 Worker 回（反过来也一样）一小时不判定，两边都不回时没回的 `ping` 发出后 10 秒判定、每分钟一眼时第 3 眼判定，从没回过 `pong` 的 frame 不按沉默判定、摘出文档与重新加载照判，摘出文档、重新加载各自的判定与错误，`H5Box.onFailure`、运行中进程的 `exited`；`tests/unit/lite.test.ts`：精简 box 的 Worker 在命令行运行时也当即回 `pong`）；浏览器步骤 `tests/e2e/steps/55-frame.mjs`：在另一个浏览器上下文里以 `?frame=&node=1&net=` 打开演示页，嵌入方的源里先放好金丝雀（IndexedDB、Cache、localStorage）；终端、程序、文件、信号、演示页 `/root` 的卷跨重载保留（存放处在嵌入方的源上，frame 的源上有镜像缓存、没有嵌入方的金丝雀）、Portal（预览 iframe、`box.fetch`、流、`box.webSocket`、Portal 页面里经 shim 的 WebSocket）、经 Wisp 网关的出站网络、经中继分享；JavaScript 可执行文件 `tests/e2e/frame-probe.ts` 在 box 里看到 frame 的存储而看不到金丝雀，对嵌入方的源和第三台主机的 fetch（含 `no-cors`）与 WebSocket 被策略拒绝（两台服务器都没收到请求），从 URL 启动 Worker 被拒，连网关成功；有 `node.jsexe` 时 Node.js 运行时在策略下执行代码并编译 WebAssembly；box 交付的页面在嵌入页面的 iframe 里读不到 `parent.document` 和嵌入方的存储；测上表的代价（嵌入页面隔离，`frame.html` 也带 DIP）；frame 没了的四种情形（根节点摘出文档、iframe 导航到 `about:blank`、重新加载 `frame.html`、Chromium 里经 DevTools 协议 `Page.crash` 掉 frame 的进程）下，运行中进程的 `exited`、之后的调用都以那个 `EIO` 结束、`onFailure` 得知一次、`shutdown()` 当即结束，各自的用时在时限内；frame 页面的主线程空转 15 秒（Playwright 在 frame 的文档里执行；Firefox 的 Playwright 够不着这个 frame，跳过），其间每秒一个调用都照常返回（Chromium 里 frame 有自己的进程，1 ms 内），之后也不判定、命令照常运行；嵌入页面的 CSP 不放行 frame 的源时 `boot()` 当即以 `EACCES` 拒绝、iframe 被移除（响应头的 `frame-src`；`<meta>` 的 `default-src`，iframe 在 closed shadow root 里），report-only 的策略照常启动。浏览器步骤 `tests/e2e/steps/56-frame-isolation.mjs`：嵌入页面不发 COOP/COEP（断言它的 `crossOriginIsolated` 为 false）；frame 带 DIP 时启动，frame 的 `crossOriginIsolated` 为 true，跑命令、四个线程的 `/opt/tests/threads`，Portal 经 `box.fetch` 和 iframe；frame 不带 DIP 时 `boot()` 以 `EOPNOTSUPP` 在 2 秒内拒绝（实测约 20 ms），frame 只下载了 `frame.html` 和 `frame.js`；不用 frame 时同样的错误码；frame 地址错时 `ETIMEDOUT`。Firefox、WebKit 下第一项接受“启动成功”或“当即 `EOPNOTSUPP`”两种结果（工作站上两家都过，Firefox 是后者）。

**限制**：在 Playwright 的 Chromium、Firefox、WebKit（Linux 构建）里验证（见[浏览器差异](#浏览器差异)），没在真正的 Safari 里验证；Portal 不能在单独的标签页里打开（分区）；镜像要放在 frame 的源上或列进 `connect`；frame 的渲染进程崩溃、页面被导航走时，前台 10–11 秒后才判定（后台每分钟一眼时 3–4 分钟，见“frame 没了”）；`frame.js` 比 `h5box.js` 旧时没有这种判定；不用 frame 时内核 Worker 与嵌入页面同一个进程，没有这种判定；嵌入页面不隔离只在支持 `Document-Isolation-Policy` 的浏览器里可行（Chromium 137 起；Firefox、Safari 仍要嵌入页面隔离：Firefox 实测当即 `EOPNOTSUPP`，WebKit 按文档推断）。

## 信号送达不做系统调用的线程

以前 handler 只在线程进入内核（从系统调用返回）时运行，进程停止也只在那里生效：不做系统调用的循环收不到被捕获的信号（Lua 的 `while true do end` 不理 ^C），^Z 停不下它，定时器在它里面不响。现在每个循环头都检查一次。

**检查**（`tools/prepare-wasm.mjs`，加在 Asyncify 之后）。每个循环 `(loop $L body)` 改写成：

```
(loop $outer                                   ;; 原来的节点
  (block $done (result T)
    (block $poll
      (br $done (loop $L                       ;; body 里的跳转仍然指向 $L
        (br_if $poll (i32.atomic.load8_u (global.get $signal_word)))
        body)))
    (call $signal_poll)
    (br $outer)))                              ;; 回到 $L 的开头
```

热路径上只有一次全局变量读、一次单字节原子读和一个不跳的分支。取信号的调用放在内层循环之外：循环里只要有调用（哪怕从不执行），V8 就会少把循环里的值留在寄存器里，把检查写成循环体开头的 `if (word) call` 时 BusyBox 的 `sha256sum`、`gzip` 慢 13–18%，一个小解释器循环慢 25–45%。单字节读不需要对齐检查，是最便宜的原子读；原子读保证引擎不会把它提到循环外面。没有跳转指向的循环只执行一次，不加。导入是 `h5box.signal_word`（不可变 i32 全局变量，本线程信号字的地址）和 `h5box.signal_poll`（无参数、无返回值），名字在 `src/wasm/module.ts`。

**信号字**（`src/kernel/sigpoll.ts`）在进程自己的线性内存里：带检查的镜像启动时，内核在它的 mmap 区映射一页，每个线程占一个 4 字节的槽（第一个空槽；一页 1024 个，不够再映射一页），地址经 `StartMessage.signalWord` 交给该线程的实例，不假定固定地址。内核让它等于“本线程有未阻塞的待处理信号，或者进程已停止”，在 `recalcSignals`、停止、继续和每个新实例启动时（spawn、execve、线程、fork 复制内存之后）更新：

- 多线程：每线程一个字，阻塞了某个信号的线程不会因为它反复进内核；进程级信号被别的线程取走后，其余线程的字在它们下一次 `sig_take` 时清零。
- fork：子进程的内存是父进程的副本，这几页的位置随之继承（fork 钩子）；复制之后内核重写子进程的字，因为复制带过来的是父进程的值。
- execve：新内存（新建，或由 MemoryPool 清零过），重新映射。进程退出后内核不再写它的内存，所以回收复用的内存不会被写到。
- 没有检查的程序（没有这两个导入）不映射、不写，行为与以前完全相同；JS 进程之类没有 `signalPoll` 的镜像同样不受影响。

**运行时**（`src/runtime/process.ts`）。`signal_poll` 走从系统调用返回时的同一条路：`deliverSignals()` 用 `sig_take` 取信号、调用 handler、`sig_done`；进程停止时内核不处理它的请求，`sig_take` 一直等到 SIGCONT，^Z、SIGSTOP 因此停得住计算中的线程。handler 里的 `longjmp`/`siglongjmp` 和在系统调用处一样，用 JS 异常穿过 `signal_poll` 回到 `setjmp`（BusyBox ash 的 SIGINT handler 就是这样回到提示符的）。实例正在启动（start 函数）或 Asyncify 正在倒带时不能取信号，而检查之后还会回到循环头：这时运行时把自己的字清零让循环走下去，并记下这件事；下一个导入返回时（倒带总在 fork/setjmp 的导入里结束）照常 `deliverSignals()`，其中的 `sig_take` 让内核把字重新设好。

**预处理**：默认给 `prepare-wasm` 处理的每个二进制都加（包括不需要 Asyncify 的），`--no-signal-poll` 不加；`build-programs.mjs` 编出的自带程序都带检查。幂等：已有 `h5box.signal_poll` 导入就不再加，已经 Asyncify 过的二进制可以原地升级（步骤见 `docs/toolchain.md`）。Binaryen 不认识的指令（如异常处理的 `try_table`）会让这一步报错，这时用 `--no-signal-poll`。

**代价**（Node 22 与 Chromium，4 核机器上同时有别的负载，新旧交替各跑 7 轮取中位数，噪声约 ±5%）：

| 负载 | Node：墙钟 / CPU | Chromium：墙钟 / CPU |
| --- | --- | --- |
| BusyBox `sha256sum` 32 MiB | +2.9% / +10% | +4.8% / −1.5% |
| BusyBox `gzip -c` 32 MiB | +3.5% / +2.0% | +3.7% / +6.4% |
| Lua：3000 万次 `for` 循环 | −0.7% / −2.7% | +7.5% / +1.0% |
| Lua：`fib(32)`，以函数调用为主 | +10.5% / +9.1% | −0.9% / +1.4% |
| bash：5 万次 `while` | +4.6% / +1.0% | +7.4% / +7.2% |
| ash：3000 次 `while` | +6.3% / 0% | +2.6% / +6.5% |
| `git gc`，git 测试的 1000 个文件、50 次提交的仓库 | −0.1% / −2.4% | 未测 |
| `/opt/tests/bench`（系统调用为主） | 在噪声内 | 在噪声内 |

比较的是同一份二进制加检查前后（加检查前的那份经过同样的 Binaryen 读写，体积不变）；CPU 是整个 Node 进程或浏览器各进程的 CPU 时间，含内核 Worker。典型的代价是 0–5%，与噪声同量级。最坏的是解释器的分派循环：每执行一条虚拟机指令都要过一次循环头，Lua 以函数调用为主的代码在 Node 里慢约 10%（单独复测 15 轮，最快一轮 +11%），Chromium 里没有测出来。检查写成循环体开头的 `if` 时，同样的 `sha256sum`、`gzip` 慢 13–18%，所以用上面的结构。代码体积：每个循环约 24 字节，第三方程序 +1.8%（Lua）到 +4.1%（BusyBox），vim +1.9%、git +2.3%、bash +2.9%、curl +3.1%；自带的小程序循环密，+15–22%（toolbox 69.6 KB → 82.0 KB）。预处理多花约 1 秒（git 约 4 秒）。由此默认对所有程序打开：慢几个百分点，换来任何程序都能被 ^C、^Z 和定时器打断；在意这点性能、又不需要在计算中途收信号的程序用 `--no-signal-poll`。

**延迟**：从另一个进程或线程发出信号到计算中的线程进入 handler，Node 里中位数 0.3–0.5 ms、最大 3–9 ms，Chromium 里中位数 0.15–0.7 ms、最大 0.5–7 ms（`tests/programs/spin.c` 每次运行各测 20 次并打印；最大值出现在机器忙的时候）。时间几乎都花在两次跨 Worker 的内核往返上（发送方的 `kill` 和接收方的 `sig_take`），检查本身是纳秒级的。定时器照常：20 ms 的 `setitimer` 10 次共 201–207 ms，`alarm(1)` 1000–1001 ms。

**测试**：`tests/programs/spin.c`（无 libc）在自旋循环里测 handler（并报延迟）、`setitimer` 和 `alarm` 的时间、从 handler `siglongjmp` 出来（带与不带信号掩码）、SIGSTOP/SIGTSTP 停住自旋的子进程和 SIGCONT 恢复（`waitpid(WUNTRACED)`、`WCONTINUED`）、`tgkill` 给自旋的线程而另一个线程在睡、进程级信号由没阻塞它的自旋线程取走、fork 之后和 execve 之后的自旋子进程；`tests/integration/sigpoll.test.ts` 跑它，原地升级 `musl-hello.wasm`（唯一不带检查提交的程序）并运行，在终端上测程序捕获 ^C，有 `demo/apps` 时测 Lua 的 ^C 和 BusyBox ash、bash 的 ^C、^Z、`fg`、`timeout`；浏览器步骤 `tests/e2e/steps/50-signal-poll.mjs` 在演示页的终端上做同样的事。

**限制**：检查只在循环头，不含循环的一长段代码（以及单条耗时的 `memory.copy`、`memory.fill`）执行完才会收到信号，但这样的代码很快就会结束或进入循环。信号字的那页和其他匿名映射一样在程序的地址空间里，程序自己 `munmap` 它或用 `MAP_FIXED` 盖住它时，内核仍会往那里写一个字节。

## 进程之间：传递描述符、命名信号量、共享映射

每个进程有自己的线性内存，进程之间不共享任何内存。Python 的 `multiprocessing` 和 Node 的子进程句柄需要的两样东西因此放在内核里：经 UNIX 套接字传递的描述符，和命名信号量。

**传递描述符**（`SCM_RIGHTS`、`SCM_CREDENTIALS`，`src/kernel/net/scm.ts`）：`sendmsg` 的控制数据由 WALI 适配层（`src/runtime/wali/sockets.ts`）按 x86-64 布局解析，`cmsghdr` 之间按 8 字节对齐，同 Linux 和 `CMSG_NXTHDR`（wali-musl 的 `CMSG_SPACE` 原按 4 字节算，`patches/wali-musl-cmsg-align.patch` 改正）；内核只拿到描述符号和凭据（kcall `sendto` 多一个 `control` 参数）。消息持有打开文件的引用：流套接字按字节位置标记，读到带描述符的数据就连同取走，并在这段数据的末尾停下（Linux 在那条消息之后停下）；数据报随数据报走。`recvmsg`（kcall `recvfrom` 多一个 `maxFds`）按控制缓冲区放得下的个数装进接收方的描述符表，其余关闭并置 `MSG_CTRUNC`；`MSG_PEEK` 装入额外的引用；`read()` 没有控制缓冲区，带来的描述符全部关闭；支持 `MSG_CMSG_CLOEXEC`。限制同 Linux：一条消息至多 253 个（`EINVAL`），非 root 用户在途的描述符不超过 `RLIMIT_NOFILE`（`ETOOMANYREFS`），只用于 UNIX 域（其他套接字 `EINVAL`）。套接字关闭时，排在它上面的描述符一并关闭。套接字本身也能在途，只被在途消息引用的环（例如把套接字发给它自己）谁也收不到，`collect()` 像 Linux 的 `unix_gc` 那样找出它们并清空队列：候选是引用全部来自在途消息的套接字，从还被外面引用的候选出发标记可达的，剩下的是垃圾；在某个套接字只剩在途引用时运行。`SO_PASSCRED` 打开时收到的数据带着发送方的 pid、uid、gid（只有 root 能在 `SCM_CREDENTIALS` 里填别人的，否则 `EPERM`），没有凭据的数据报告为 pid 0、uid/gid 65534。

**命名信号量**（`src/kernel/sys/psem.ts`，kcall 181–183）：musl 的 `sem_open` 把信号量放在 `/dev/shm/sem.名字` 文件里，各进程 `MAP_SHARED` 映射它，在里面用原子操作和 futex，这里行不通。`patches/wali-musl-process-shared.patch` 让 `sem_open` 照旧建文件、写入初值、映射（不重名的创建、`O_EXCL`、权限和 `sem_unlink` 都由文件系统负责），`sem_wait`、`sem_trywait`、`sem_timedwait`、`sem_post`、`sem_getvalue` 遇到进程共享的 `sem_t` 改调导入 `wali.SYS_h5box_sem_wait`、`_post`、`_getvalue`，以 `sem_t` 的地址为名。内核由地址找到这个进程的共享文件映射，以（inode，偏移）为键保管计数和等待队列，初值取自映射里 `sem_open` 写入的值。引用就是映射本身：`fork` 继承，`exec` 和 `sem_close`（`munmap`）丢弃，计数与文件同在。等待可被信号打断（`EINTR`；`SA_RESTART` 的 handler 之后自动重来）。

**做不到的，明确失败**：未命名的进程共享信号量和互斥量只能放在共享内存里，所以 `sem_init(pshared=1)` 得到 `ENOSYS`，`pthread_{mutex,cond,rwlock,barrier}attr_setpshared(PTHREAD_PROCESS_SHARED)` 得到 `ENOTSUP`，`shm_open` 得到 `ENOSYS`（POSIX 共享内存对象只为在进程间共享内存而存在），System V 的 `shmat` 仍是 `EOPNOTSUPP`。`MAP_SHARED` 映射是各进程自己的副本，`fork` 的子进程拿到父进程的副本；可写的文件映射在 `msync`、`munmap` 和退出时只写回自上次写回以来变了的字节（只读的不写回），所以几个进程改同一个文件的不同部分，改动都留在文件里。保留这种写回是因为单个进程用映射改文件（Python 的 `mmap`、SQLite 的 WAL）和各进程写互不相交的区段都靠它；它不让进程看到彼此的改动。所以一个进程要 `MAP_SHARED` 映射某文件，而另一个活着的进程已经共享映射着它、且两边至少一方可写时，`mmap` 得到 `ENODEV`（`src/kernel/mm.ts`；只读对只读照常，对方 `munmap` 或退出后放开）：否则 SQLite 的 WAL（`-shm` 里的索引）会让后提交的一方覆盖先提交的，静默丢事务，现在第二个进程得到 `disk I/O error`（`SQLITE_IOERR_SHMMAP`，与真实 Linux 上 mmap 失败时相同，见 `docs/node-sqlite.md`）。`/dev/shm` 里的文件不受这条约束：musl 的命名信号量在那里（`sem_open` 先建临时文件再改名），计数在内核里。`fork` 继承来的共享映射拒绝不了，保持原样。继承下来的匿名共享映射在各进程里各自变化，这无法察觉，也就无法报错：`multiprocessing.Barrier` 的状态在这样的内存里，跨进程等待会超时。

**文件锁**（`src/kernel/fs/locks.ts`）：fcntl 的记录锁、OFD 锁与 `flock` 照 Linux 实现（原先 `F_SETLK` 与 `flock` 一律成功）：关闭即放锁、fork 与 exec 后的归属、被杀时释放、拆分与合并、升级、`l_len` 为 0 与负数、`F_GETLK` 报的 pid、`F_SETLKW` 遇信号、`EDEADLK`，OFD 锁与经典锁互不相认；每种情形先用不带 libc 的 `tests/programs/locks.c` 在 Linux 上核对再在 box 里通过。Node 原生库里的 SQLite 的锁按线程记账。box 里的 Node、Python、`sqlite3` 程序因此能同时读写一个库（[node-sqlite.md](node-sqlite.md)）。

**冲突的共享映射**（`src/kernel/mm.ts`）：`MAP_SHARED` 是各进程自己的副本，两个进程同时共享映射同一个文件、至少一方可写时结果必然不对（带 `-shm` 的 SQLite WAL 会悄悄丢事务）。所以请求某文件的共享映射时，如果另一个活着的进程已有它的共享映射，并且这次请求可写或那边有可写的，就以 `ENODEV` 拒绝；只读对只读照常，对方解除映射或退出后放开；`/dev/shm` 整个豁免（musl 的命名信号量在那里，计数在内核里）；`fork` 继承来的拒绝不了。box 里的三个 SQLite 另用没有共享内存的默认 VFS（`tools/toolchain/sqlite-noshm.c`），这条规则是给别的程序的兜底。

**套接字选项**（同一轮补上，Node 自己的测试会查）：`SO_LINGER` 为 0 时 `close` 重置连接，box 里的对端先读完已到的数据，再读到一次 `ECONNRESET`，之后是 EOF，写得到 `EPIPE`；出站连接经直连后端发 RST（Wisp 不能，照常关闭）；没被 accept 的连接在监听者关闭时也被重置。端口的共享按 Linux 的规则（`src/kernel/net/ports.ts`）：都设了 `SO_REUSEADDR` 的套接字可以绑同一端口，但其中只能有一个监听；同一用户都设了 `SO_REUSEPORT` 的可以同时监听，连接（UDP 是数据报）按对方端口分给它们。`SO_RCVTIMEO`、`SO_SNDTIMEO` 限定阻塞的收、发和 `accept`，到时得到 `EAGAIN`。accept 出来的连接继承监听者的选项。

**与 Linux 核对过的两处 TCP 行为**（第八波，Node 的测试暴露）：对端正常关闭（不是重置）之后，TCP 的第一次写成功、数据丢弃，之后的写才 `EPIPE`（带 `SIGPIPE`），读一直是 EOF——Linux 上那一次写的时候还不知道对方不要了，对端主机回的 RST 到了才知道；原来 box 里第一次写就 `EPIPE`，只写一次就读应答的客户端会被 `SIGPIPE` 杀掉。UNIX 套接字照旧立即 `EPIPE`（Linux 也是），对端重置过的连接也是。只关了发送方向（`shutdown(SHUT_WR)`）的对端照常收得到。另一处：监听在任意地址（0.0.0.0、`::`）时，连接两端报的都是客户端连的那个地址——客户端的 `getpeername`、accept 得到的套接字的 `getsockname`（原来是监听者的 0.0.0.0）；连 0.0.0.0 算连回环；没绑定或绑在任意地址的客户端以这个地址为源地址；IPv4 的地址在 IPv6 套接字上写成映射地址；Portal 从宿主进来的连接到的是 10.0.2.15。两处都用同一段程序在真实 Linux 上跑过再定的，`tests/programs/net.c` 逐条断言。随后补齐 `net` 道兼容时，端口表按地址族与 `IPV6_V6ONLY` 隔离：`0.0.0.0` 上的监听不再接受发往 `::1` 的连接（反过来 `::` 在 `IPV6_V6ONLY=1` 时也不再接受 IPv4，默认 `IPV6_V6ONLY=0` 的 `::` 照旧双栈接受）；`socket()` 按协议族校验协议号，ICMP 数据报套接字（ping 用的 `IPPROTO_ICMP`）现返回 `EPROTONOSUPPORT`（不再被当成 UDP 建出来）。

**测试**：`tests/programs/gaps.c`（无 libc：传描述符的各种情形、截断、关闭与回收、`ETOOMANYREFS`、凭据、跨 fork；`copy_file_range`；套接字选项；用三个导入直接测信号量，含跨 fork 的等待；共享文件映射的写回；内存的报告），`tests/integration/gaps.test.ts` 在 Node 里跑它，浏览器步骤 `tests/e2e/steps/55-kernel-gaps.mjs` 在另一个 box 里跑；`python-cases.ts` 的 `PY_MP_CASE` 测 `multiprocessing`（Node 和 Chromium）。

## WebCodecs 设备

box 里的程序（第一个用户是 ffmpeg）经 `/dev/webcodecs` 用浏览器自己的编解码器（WebCodecs）：原生代码，常有硬件加速，比编成 Wasm 的软件编解码器快几倍。打开一次设备是一个编解码会话。

**为什么在内核里**：进程是自己 Worker 里的同步 Wasm，算的时候不转事件循环，回调和 Promise 式的 WebCodecs 对象放不进去；内核 Worker 的事件循环一直在转，又持有每个进程的线性内存。所以编解码对象在内核 Worker 里，设备给程序的是它们习惯的阻塞调用加 `poll`：

```
进程 Worker（同步 Wasm）                   内核 Worker
codec.c / ffmpeg                           CodecSession（src/kernel/webcodecs.ts）
 ioctl(WC_IOC_SEND, 平面的地址) ───────►   核对区段 → host.send(进程内存的视图)
                                             └ new VideoFrame(内存) → encoder.encode()
 ioctl(WC_IOC_RECV, 平面的地址) ───────►   输出队列 → frame.copyTo(进程内存, layout)
 poll(POLLIN | POLLOUT)                    WaitQueue：输出到达、dequeue、出错、排空结束
```

**分层与拷贝**：C 的结构体（`userland/include/h5box-webcodecs.h`）只有 WALI 适配层（`src/runtime/wali/webcodecs.ts`）认识，它把 ioctl 号换成 ABI 中立的命令（`src/shared/webcodecs.ts`），把结构体换成普通的值；像素格式、种类、颜色在 C 里是数字，在内核里是 WebCodecs 的名字。帧数据不走系统调用通道（通道 1 MiB，一帧 1080p 的 I420 就 3 MB）：值里带的是进程线性内存里的区段（地址、大小、行距），与 `mmap`/`munmap`、`set_tid_address`、命名信号量传给内核的地址一样是 ABI 中立的线性内存偏移；内核核对它们在内存之内（否则 `EFAULT`）、能装下要的形状，把整块内存的视图交给宿主。于是每个方向只有一次拷贝：编码时 `VideoFrame` 的构造函数从进程内存读，解码后 `copyTo` 直接写进进程内存，包也一样（`EncodedVideoChunk` 的构造函数、`chunk.copyTo`）。宿主差异走 `Platform.webcodecs`（`CodecHost`，浏览器一侧在 `src/kernel/webcodecs.web.ts`）。

**异步写进进程内存**：`VideoFrame.copyTo` 返回 Promise（Chromium、Firefox、WebKit 实测都在调用返回前就写完了，但规范不保证）。复制在途时进程被杀，它的内存不能交给下一个进程：复制期间这块内存的 `Mm.reusable` 置为 false，复制结束后进程还在、内存还是它的才恢复，于是退出和 `execve` 时 `MemoryPool` 不收它。

**协议**（ioctl，`h5box-webcodecs.h` 有完整说明）：

| 命令 | 参数 | 结果 |
| --- | --- | --- |
| `WC_IOC_CONFIGURE` | `wc_config`：种类（视频/音频 × 编码/解码）、配置文本、解码器的 description（avcC 等）、`WC_CONFIG_QUERY` | 0；`EOPNOTSUPP` 不支持，`EINVAL` 配置有误。带 QUERY 只问不建（`isConfigSupported`）。再次配置：改参数（新的 description、码率）而不丢队列；出错之后则新建 |
| `WC_IOC_SEND` | `wc_buffer`：原始帧（格式、尺寸、平面、可选编码尺寸、颜色、`WC_KEY` 强制关键帧、逐帧量化值）、音频（格式、采样率、声道、帧数、平面）或包（`planes[0]`、`WC_KEY`），时间戳与时长（µs），`timeout_ms` | 0；没有空位时等到有（`EAGAIN`：超时或 `O_NONBLOCK`）；`EBADMSG` 解码器要关键帧；`EBUSY` 正在排空 |
| `WC_IOC_RECV` | `timeout_ms`、要的格式（0 为原样；视频可转 RGBA/RGBX/BGRA/BGRX）、目标平面（不给则只描述） | 填好下一个输出的描述：类型（包、视频、音频、`WC_EOS`）、时间戳、时长、关键帧、`WC_NEW_CONFIG`、格式、可见与编码尺寸、显示尺寸、采样率、声道、帧数、颜色（H.273 码点）、紧凑时的总字节数；复制成功才取走；平面太小 `ENOSPC`（描述照填，输出留着）；codec 出错后排完已有输出得 `EIO` |
| `WC_IOC_FLUSH` | — | 0，开始排空；最后一个输出之后是 `WC_EOS`，一直留到下一次送入或重置 |
| `WC_IOC_RESET` | — | 丢掉所有输入输出，用最后的配置新建 codec |
| `WC_IOC_STATUS` | `wc_status` | 种类、状态、两个队列的长度、编码器给解码器的 codec 字符串与 description、出错原因 |

配置是文本：WebCodecs 的成员名加值（`codec=vp09.00.10.08 width=1280 height=720 bitrate=2000000 latencyMode=realtime avc.format=annexb`），每种会话一张允许的名单，名字拼错就是 `EINVAL`。这样以后加选项不用改 ABI。

**流量控制**：codec 没取走的输入（`encodeQueueSize`/`decodeQueueSize`）不超过 8，等着取走的输出也不超过 8（解码器在帧没关时会停：输出复制完立刻关）；`POLLOUT` 就是“现在能送”，`POLLIN` 是“有输出或 `WC_EOS`”，出错时 `POLLERR`。等待都可被信号打断（`EINTR`，`SA_RESTART` 自动重来）。没有 `dequeue` 事件的浏览器每 2 ms 看一次队列。会话数每个 box 至多 32（每个都可能占着页面的硬件编解码器）。

**收尾**：会话是文件，进程退出关掉描述符时（最后一个引用）关闭 codec 和所有还没取走的帧，唤醒等待者；阻塞在 `WC_IOC_RECV` 里被杀的线程照常被打断。

**开关**：`boot({ webcodecs: false })` 不建设备；默认开，浏览器没有 WebCodecs 时也没有设备（`open` 得 `ENOENT`，程序退回软件路径）。Node 宿主没有。frame 模式下内核 Worker 在 frame 的源里，照样可用（本机 Chromium 验证）。

**放弃的方案**：实现 Linux 的 V4L2 mem2mem 有状态编解码接口，让 FFmpeg 的 `*_v4l2m2m` 和 GStreamer 不改就能用。数了 FFmpeg 的封装（`libavcodec/v4l2_*.c`）：21 种 ioctl（`REQBUFS`、`QUERYBUF`、`QBUF`/`DQBUF`、`STREAMON`/`OFF`、`G/S/TRY_FMT`、`ENUM_FMT`、`G/S_SELECTION`、`CROPCAP`、`S_PARM`、`G/S_EXT_CTRLS`、`SUBSCRIBE_EVENT`/`DQEVENT`、`ENCODER_CMD`/`DECODER_CMD`、`QUERYCAP`）、两种事件、约 15 个控制、18 个 V4L2 像素格式，缓冲区要 `mmap`（每帧在 FFmpeg 里再 memcpy 一次进出），而且没有音频；V4L2 的语义（固定数量的缓冲区、分辨率变化事件、捕获队列重新协商）与 WebCodecs 的（对象化的帧、Promise 式排空、codec 字符串、description、硬件偏好）对不上，翻译层比设备本身大得多。也看过现成的：libav.js 与 libavjs-webcodecs-bridge（ISC）在 JavaScript 里桥接 FFmpeg 的数据结构和 WebCodecs，libavjs-webcodecs-polyfill 反过来用 FFmpeg 实现 WebCodecs，FFmpeg 上游没有 WebCodecs 封装；它们都不在 Wasm 里的 FFmpeg 内部，用不上，codec 字符串的生成可以参考 bridge。

**各浏览器有什么**（DedicatedWorker 里 `isConfigSupported`，Playwright 1.63 的 Linux 构建与 Google Chrome，工作站上的容器，没有 GPU；“编/解”是编码/解码）：

| | Chromium 153 | Chrome 157 | Firefox 155 | WebKit 26.6 |
| --- | --- | --- | --- | --- |
| H.264 | 编/解（编码要偶数尺寸、受 level 限制，4K 不编） | 同 Chromium | 编/解（4K 编，8K 不编） | 编/解；FFmpeg 编的流解出来不对（见下） |
| HEVC | 无 | 无（要硬件） | 无 | 编/解（报支持，没实测） |
| VP8 | 编/解（编到 8192²） | 同 | 编/解 | 编/解 |
| VP9 | 编/解（含 10 位） | 同 | 编/解（含 10 位） | 报编/解，编码与解码的画面都错（见下）；10 位无 |
| AV1 | 编/解（10 位只解） | 同 | 编/解（含 10 位） | 解对；编码器崩（见下） |
| AAC | 解 | 解（Linux 版不编） | 解 | 编/解 |
| Opus | 编/解 | 编/解 | 编/解 | 编/解 |
| MP3、FLAC、PCM、μ-law | 解 | 解 | 解 | 报编/解；MP3 解实测出错 |
| Vorbis | 解 | 解 | 编/解 | 报编/解 |
| `hardwareAcceleration: prefer-hardware` | 都不支持（没有 GPU） | 同 | 解码报支持（忽略这个提示） | 都报支持 |
| 码率模式 quantizer | VP9、AV1 | 同 | 全部 | 抛 TypeError |

没测：真的 Chrome、Edge、Safari 在有 GPU 的机器上（硬件编解码、HEVC），macOS 与 Windows 上的 AAC 编码，移动版。

**行为**（`tests/e2e/browser-quirks.mjs` 有能复现的几条）：

- 共享内存：三家的 `VideoFrame`、`EncodedVideoChunk`、`copyTo` 都收 SharedArrayBuffer（整块 Wasm 内存加 layout 偏移）。WebKit 的 `AudioData` 构造函数不收（`TypeError: SharedArrayBuffer is not allowed`）；设备第一次用到音频时拿构造函数问一次，不收就两个方向都走私有副本（音频每次几 KB）。WebKit 的 `AudioData.copyTo` 不做转换时（不给格式或给它自己的格式，平面、交错都一样）让网页进程崩溃、不抛异常，转成别的格式则正常；所以在那里按原格式取音频时，先按同一样本类型的另一种排布（平面换交错、交错换平面）拷出，再在设备里排回去。原先 ffmpeg 的 `opus_webcodecs`、`aac_webcodecs` 解码第一次取输出就让 WebKit 的页面崩溃；第一阶段的测试程序要的是别的格式，没碰到。
- layout：Firefox 和 WebKit 的 `VideoFrame` 构造函数按 `layout` 取平面时取错地方（不带 layout 的紧凑平面正确；`copyTo` 的 layout 正确）。设备先在启动时测一次：平面在进程内存里一个接一个紧挨着时直接取那一段、不带 layout（三家都对，也是常见情况），不紧挨着且 layout 不可信时先拷成紧凑的一份（多一次拷贝；这份的大小原先按第一个不在位的平面截断，`VideoFrame` 抛 RangeError，Firefox、WebKit 里 ffmpeg 滤镜给出的帧都送不进去，已改）。
- 解码输出的格式：Chromium、WebKit 给 I420（VP9 在 Chromium 里编码尺寸按 64 对齐，可见区域照常），Firefox（Linux）一律 BGRX，而 `copyTo` 只能转成 RGB 系，转不回 YUV：程序拿到的就是 BGRX（ffmpeg 里是 `bgr0`）。没有帧的 `AudioData`（Firefox 的 Vorbis 解码器开头给一个）不算输出。
- 时间戳原样往返（µs，负数和 2⁴⁰ 都行）；编码器的输出按输入顺序；x264 带 B 帧的流，Chromium、Firefox 的解码器按显示顺序出帧，每帧带着它那个包的时间戳；WebKit 给出的时间戳是错的（重复）。
- 延迟：Chromium 的编码器一进一出；Firefox 的 H.264 编码器先攒约 40 帧，VP9、AV1 在 `latencyMode: quality` 下攒 25、35 帧，期间 `encodeQueueSize` 为 0（所以设备不限制 codec 内部攒着的帧）。解码器可能留着最后几帧直到排空（Chromium 的 AV1 一帧也不出），x264 的 B 帧流要 4 个包才出第一帧。
- `flush` 之后：解码器要关键帧（三家都在 `decode()` 里同步抛 `DataError`，设备报 `EBADMSG`）；编码器接着编，Chromium 下一个输出是普通帧，Firefox、WebKit 是关键帧。`reset()` 之后要重新 `configure()`，设备的 `WC_IOC_RESET` 重建。
- 坏数据：Chromium 解析关键帧头，假的关键帧在 `decode()` 里同步抛 `DataError`（会话照常）；之后的坏包、以及 Firefox、WebKit 的坏包，经 error 回调报 `EncodingError` 并关闭 codec（设备变为出错，`EIO`，`WC_IOC_STATUS` 给出原文）；WebKit 的 VP8 解码器对假的关键帧既不报错也不出帧。
- H.264：`avc.format: 'avc'` 的编码器在第一个包的元数据里给 avcC（Chromium 32 字节，Firefox 39，WebKit 29），`annexb` 不给；解码时有 description 就按 avcC 解，没有就按 Annex B（有没有 AUD、SEI 都行），长度前缀的数据不给 description 在 Chromium 同步抛 `DataError`。
- 奇数尺寸：Chromium 把 I420 的编码尺寸向上取偶，WebKit 照收，Firefox 直接拒绝奇数尺寸的 I420 帧；`wc_buffer` 可以给比画面大的编码尺寸（平面按它算，可见区域是画面），测试程序就这样送 641×361。H.264 编码器三家都只要偶数。
- 没关的解码帧：三家的软件解码器在攒着 120 帧不关时照常出帧（硬件解码器会停，没测）。
- 长时间不用被回收：Chromium 会回收后台页面里不活动的硬件编解码器（`QuotaExceededError`）。这里没有 GPU，没测；设备把它当作出错（`EIO`），`WC_IOC_RESET` 或重新配置即可再用。
- WebKit 26.6（Linux）：FFmpeg 编的 VP9 与 H.264 斜坡图（320×240）解出来亮度平均差 47 级，自家的 VP9 编码再解码 PSNR 约 9 dB；自家的 H.264（720p）往返却正常（45 dB），VP8、AV1 解 FFmpeg 的流也正常（57 dB）；均匀的灰色帧解得对，所以不是整体偏移，原因没查清（排除了平面位置的写法：解码输出用的是 `copyTo` 不带 layout）。AV1 编码器编到十来帧就让网页进程崩溃（10 帧不崩，12 帧崩，与是否留着解码帧无关）。浏览器步骤先在单独的页面里试每种编解码器，崩的跳过；画面不对时再在页面里直接用 WebCodecs 做同样的事，也不对就是浏览器自己的问题，记下不算失败。

**数字**（工作站上独占的 5 个核，Playwright 的三种浏览器，两轮的范围；“直接”是同一页面里一个 Worker 直接用 WebCodecs 做同样的事：同样的画面、配置、队列深度，帧从缓冲区建，解码帧都 `copyTo` 出来；WebKit 的 VP9 画面是错的，用 VP8）：

| `latencyMode: realtime`，经设备 / 直接 | Chromium 153（VP9） | Firefox 155（VP9） | WebKit 26.6（VP8） |
| --- | --- | --- | --- |
| 720p 编码 | 146–149 / 173（另一轮直接的只有 43，机器忙） fps | 71–72 / 66–67 fps | 194 / 224 fps |
| 720p 解码（含复制出来） | 532–568 / 502–563 fps | 202–237 / 236–243 fps | 766 / 585 fps |
| 1080p 编码 | 62–75 / 72–75 fps | 31–33 / 31–32 fps | 92 / 82 fps |
| 1080p 解码 | 248–267 / 257–288 fps | 95–112 / 93–100 fps | 257 / 242 fps |
| 720p 往返的 PSNR（30 帧） | VP9 47、H.264 48、AV1 48、VP8 42 dB | VP9、AV1、H.264 41，VP8 32 dB（BGRX，亮度由 RGB 反算） | VP8 36、H.264 45 dB |

Google Chrome 157（同一台机器，单次）经设备：H.264 720p 编码 191、解码 1144 fps，1080p 107 / 735 fps，PSNR 47 dB；协议检查也通过。

经设备与直接的差在两轮之间的波动之内（编码 −16% 到 +13%，解码 −17% 到 +31%，正负都有；除去 Chromium 那一轮直接编码的异常值），看不出系统性的损失：每帧多出的是两三次系统调用（微秒级）和内核线程上的一次拷贝。这份拷贝的开销：本机 Chromium 里一帧 1080p 建帧中位数 0.60 ms（最长 3.7 ms），`copyTo` 中位数 0.42 ms（最长 2.8 ms）；探针单独测，建帧 Chrome 0.14、Firefox 0.69、WebKit 0.10 ms，`copyTo` 0.06–0.07 ms。它会推迟别的进程的系统调用：另一个进程连续做 `getppid`，Chromium 里空闲时 p99 < 16 µs，编解码 1080p 时 p99 < 32–128 µs，2 秒里有 45–115 次超过 1 ms；对照用 `write` 把同样多的帧写进 `/dev/null`，p99 < 16–32 µs，几乎没有超过 1 ms 的。按每帧 0.5 ms 算，1080p 每秒 60 帧占内核线程约 3%，所以编解码对象留在内核 Worker；要是以后成了问题，可以把它们放到一个辅助 Worker（它拿得到进程内存的 SharedArrayBuffer，拷贝就在那里做，代价是每帧多一次 postMessage）。

**限制**：输出不确定（编码器、浏览器、机器都会变），测试比 PSNR 的下限，不比哈希；WebCodecs 的码控旋钮少（码率、码率模式、逐帧量化值、`latencyMode`、`scalabilityMode`；没有 GOP 长度，关键帧要逐帧要求；没有 B 帧、profile 之外的编码参数）；分辨率上限各家不同（见上表与 `isConfigSupported`）；Firefox 的解码输出是 RGB；WebKit 的几处毛病见上；硬件加速、真实的 Safari、移动版都没测。

**测试**：`tests/programs/codec.c`（无 libc）：合成一段会动的画面，编码再解码回来，打印包数、帧数、字节、编解码帧率与 PSNR；音频同理（双音正弦，比电平）；`protocol` 查协议的每条规则与错误；`concurrent` 多进程同时用；`hold` 带着会话卡在等待里（给“被杀时收尾”用）；`latency` 量别的进程的系统调用延迟。`tests/integration/webcodecs.test.ts` 在 Node 里用假的编解码宿主（`fake-codecs.ts`：无损的“编解码器”，可以慢、卡住、失败、按 B 帧顺序出包、慢慢复制）跑它们，并核对被杀之后 codec 和帧都关了、复制在途的内存没有回到池里；浏览器步骤 `tests/e2e/steps/72-webcodecs.mjs` 用真的 WebCodecs，最后量上面的数字。

## FFmpeg

FFmpeg 9.0.2 由真实工具链编出（构建、版本、许可见 `docs/toolchain.md` 的“FFmpeg”），默认版 LGPL，GPL 版另带 x264、x265；
演示镜像放默认版。`ffmpeg` 与 `ffprobe` 是同一个程序。这一节先讲软件编解码，浏览器的编解码器（`*_webcodecs`）在最后的
“浏览器的编解码器”。

**线程**：FFmpeg 9 的命令行本身就是多线程的，每个输入的解复用、每路解码、每个滤镜图、每路编码、每个输出的复用各一个线程，
编解码器再按 `-threads` 开帧线程或片线程，滤镜按 `-filter_threads`；box 里每个线程是一个 Worker。`-threads` 的默认值（0，
自动）取 `sched_getaffinity` 报的核数，即宿主的核数（Node：`os.availableParallelism()`，浏览器：
`navigator.hardwareConcurrency`）。每个线程的栈 1 MiB（`tools/toolchain/ffmpeg/startup.c`）。

**SIMD**：用 simd128 编（FFmpeg 自带的 wasm 例程只有 HEVC 的 IDCT 和 SAO，其余是编译器对各库的自动向量化）。
`tools/prepare-wasm.mjs` 按程序的 `target_features` 认得 SIMD 与异常处理指令（单元测试 `wasm.test.ts` 用一个两样都有的
模块验证信号检查加进去后算出的结果不变）；strip 时要留下这个段（见 toolchain.md 的“坑”）。FATE 的 checkasm 把 HEVC 的
那几个 simd128 例程与 C 版本比对，相同。开与不开的差别（`FFMPEG_SIMD=0` 的对照版，Node 宿主，单线程，交替跑 5 轮取中位数）：
OpenH264 编码快 21%，MPEG-4 编码快 30%，libvpx 的 VP9 实时编码约快 20%，AAC 约 15%（这两项是工作站上较吵的 2 轮），H.264
解码没有差别（FFmpeg 的 H.264 C 代码不被向量化）。代价是程序大 2.6 MB。

**信号**：ffmpeg 不 fork，libvpx 的 setjmp 改用 WebAssembly 异常（见 toolchain.md），所以只加循环头的信号检查，不做
Asyncify。^C（SIGINT）在 1 秒内（BusyBox `date` 的精度）停下编码并把文件收尾（MP4 写完 moov），退出码 255；`q` 从 stdin
（终端或管道）同样收尾、退出码 0；4 个线程的 720p VP9 编码也一样。检查的代价（同一程序加与不加，Node 宿主，单线程，交替跑
5 轮取中位数，墙钟 / 整个 Node 进程的 CPU）：H.264 解码 +4% / 0%，OpenH264 编码 +7% / +3%，MPEG-4 编码 −2% / +3%，都在噪声
附近，所以照常加。不加检查的 ffmpeg 也能被 ^C 和 `q` 及时停下（它的线程每帧都在条件变量上做系统调用），这一点也试过。

**内存与引擎缺口**：程序的内存上限是 2 GiB（`wali-cc` 的默认，`FFMPEG_MAX_MEMORY` 可改），实际大小随用随长。内核在自己的线程里
增长进程的内存；V8 让进程的其他线程迟一步（它们下一次栈检查或调出 WebAssembly 时）才知道新的大小，在这之前，那些线程对新内存
做**原子读改写**会以越界陷入（试过普通写和原子写，不会）。多线程程序里，一个线程在另一个线程刚映射的内存上加锁、通知条件变量
（新线程的栈上的等待节点、刚分配的 `AVBuffer` 的引用计数）就会碰上：带线程的 ffmpeg 每 100 次约有 1 次死于 SIGSEGV（FATE 第一轮
2635 个测试里 52 个，栈都停在原子操作上）。起初的办法在 ffmpeg 这边：`startup.c` 在启动时、任何线程出现之前，映射再解除
256 MiB，把内存一次增长到位；代价是每个 ffmpeg 进程的内存从约 270 MiB 起步，而资源上限按“交出过的最高地址”记内存，这 256 MiB
也永远记进用量。后来根因在内核里修了（缺口 13），预增长在第九波从程序里去掉。WebKit 例外：那里多线程进程的内存增长时页面会卡死
或崩溃（缺口 2），所以浏览器平台只在 WebKit 里让内核在进程起第一个线程时让它的内存在映射末尾之后至少留 256 MiB（`Platform.threadReserveBytes`，
`Mm.reserve`：只增长 wasm 内存，不交出地址，所以不计入用量和上限（`docs/limits.md`）；预留过的内存用完回池子，见缺口 2；`KernelOptions.threadReserveBytes`
可在测试里强制开关），等于把预增长从程序挪进了内核、只在需要的引擎里做。集成测试 `syscalls` 用 `growrace` 核对：64 MiB 的
预留下它起线程之后的前 16 次 4 MiB 映射不增长内存，整遍增长 8 次（不预留 22 次，第一次映射就增长）；`growrace` 数的是
WebAssembly 内存的页数，不是 `ru_maxrss`（后者按交出的地址计，每次新映射都涨）。

**去掉预增长的验证**（工作站；两个程序只差 `startup.c` 的这一处：按原样重编的一份与此前线上的逐字节相同，去掉预增长的一份小
48 字节）：

- Node 宿主，每次一个新 box：720p 的 4 线程 VP9 编码再 4 线程解码、360p 的同一任务、H.264 的帧线程与片线程解码，各 100 次，
  全部正常退出，内核日志里没有一次陷入（288、252、325 s）；旧程序各 50 次（151、120、157 s），每次用时相当。
- FATE（不需要样本的部分，每个程序一个新 box；`ffmpeg`、`ffprobe` 先过 prepare-wasm，内核靠循环头的检查叫正在计算的线程来看
  新的大小）：2844 个全部通过，没有一个死于 SIGSEGV（5 个核约 30 分钟；另有一个不算测试的 `make` 目标 `dash_mpd_timing.mpd`
  出错，此前就有）。
- 三种浏览器，同一个页面里两个程序轮流各跑 40 轮（每轮一次 720p 的 4 线程 VP9 编码和一次 4 线程解码，各 80 个进程）：都没有
  失败；每轮用时的中位数 Chromium 859 → 870 ms，Firefox 1257 → 1304 ms，WebKit 1724 → 1748 ms；程序的内存从固定的 270 MiB
  变为编码 184 MiB、解码 64 MiB（Firefox 里解码 102 MiB：容器里它报宿主的核数，线程多），`testsrc2` 0.2 秒的小任务 28–50 MiB；
  `-version` 的启动 Chromium 15 → 14 ms，Firefox 22 → 12 ms，WebKit 17 → 13 ms；Chromium 转码 231 MiB 输入（大文件一步）时
  浏览器多占的内存 +418、+411 → +351 MiB。
- 浏览器步骤里跑 ffmpeg 的四组（`70`、`72`、`73`、`75`）：Chromium、Firefox 各跑一遍（工作站，不预增长的程序），都是 53 步
  全过；这一遍 Chromium 转码 231 MiB 输入时浏览器多占 +318 MiB。
- WebKit 的 ffmpeg 一组（`^70-`，一个新页面 16 步）不带内核预留时 4 遍全部卡死（缺口 2）；带上内核预留，与线上的程序轮流各 30 遍：

  | | 遍数 | 全过 | 卡死 | ffmpeg 段错误（139） | 页面崩溃 | ffmpeg 各步合计（中位数） |
  | --- | --- | --- | --- | --- | --- | --- |
  | 线上的程序（启动时预增长） | 30 | 30 | 0 | 0 | 0 | 25.4 s |
  | 不预增长的程序 + 内核预留 | 30 | 30 | 0 | 0 | 0 | 25.4 s |

- 内核预留对所有带线程的进程生效，所以也看了 WebKit 里 git 带线程的那一组（`^40-`，与线上的内核轮流各 30 遍）：

  | | 遍数 | 全过 | 卡死 | 页面崩溃 | Portal 的大下载失败 | 盒内 curl/git 一步（中位数） |
  | --- | --- | --- | --- | --- | --- | --- |
  | 线上的内核 | 30 | 27 | 1 | 0 | 2（1 遍 `DataCloneError`，1 遍超时） | 12.3 s |
  | 带内核预留 | 30 | 26 | 0 | 0 | 4（都是 `DataCloneError`，缺口 3） | 14.3 s |

  失败上分不出两边。代价是慢：带线程的 git 进程的内存一下长过 256 MiB，超过内存池收的上限（64 MiB），退出后不再复用、
  要新建（推断这是慢的来路）；出站一步 19.4 → 20.3 s，全过的遍每遍 45 → 50 s（中位数）。

没有做的：真正的 Safari；几十分钟以上的长任务。

**证据**：

- 集成测试 `tests/integration/ffmpeg.test.ts`（用例在 `ffmpeg-cases.ts`，没有 ffmpeg.wasm 时跳过；输入全部由 lavfi 合成，
  仓库里没有媒体文件）：一个程序两个名字与许可；FFV1（Matroska）、PNG、FLAC、PCM 逐位相同；H.264（OpenH264）、VP8、VP9、
  MPEG-4、MJPEG 的 PSNR ≥ 38 dB，GIF ≥ 20，WebP ≥ 30；Opus、MP3、Vorbis、AAC 的 SI-SDR ≥ 20 dB；容器 MP4、Matroska、WebM、
  MOV、AVI、MP3、Ogg、WAV、GIF、WebP，流拷贝；`ffprobe -of json`；scale、overlay（取像素验颜色）、concat、aresample；
  `pipe:0`/`pipe:1` 与对管道的 ffprobe、分片 MP4 写到管道；输入前和输出后的 `-ss` 落在同一帧；1 与 4 个线程（H.264 的帧线程与
  片线程、VP9、FFV1 的片、缩放的滤镜线程）结果相同；`-movflags +faststart`；SIGINT 与 `q`；盒内 BusyBox httpd 上的 `http://`
  输入与经 HTTP 的定位、`wget -O - | ffmpeg -i -`；`-benchmark` 报的内存；Node 的 `child_process.spawn('ffmpeg')` 与 Python 的
  `subprocess` 经管道调用。Node 宿主下全部 15 项约 80 秒。
- 浏览器步骤 `tests/e2e/steps/70-ffmpeg.mjs`：除 HTTP 一个（它要监听 TCP 端口）以外的全部用例，以及让页面自己解码 ffmpeg 的
  产物：`createImageBitmap` 读 PNG 帧的像素，浏览器能放 VP9 时用 `<video>` 读 WebM 的尺寸和时长（三种浏览器都能放）。工作站上
  （3 个核，一次一个容器）三种浏览器这一组全部通过，用时 Chromium 约 20 秒、Firefox 约 38 秒、WebKit 约 24 秒；首次运行一个请求下载程序
  8.6–8.9 MiB，约 0.2–0.6 秒，之后启动 8–16 ms。
- FFmpeg 自己的测试 FATE（`tools/toolchain/ffmpeg/fate.mjs`，不需要样本的部分，Node 宿主，工作站 9 核 `make -j9`，约
  40 分钟）：**2844 个测试全部通过**。分三步得到：第二轮完整跑 2844 个，2652 个通过，没有一个程序出错退出，192 个失败都是
  运行器没把文件放进 box（`md5:` 后面的相对路径、HLS 播放列表里的分片、concat 列表里的文件）；改了运行器之后把这 192 个连同
  第一轮失败过的共 269 个重跑，只剩 `seek-hls`（主播放列表的 `EXT-X-MEDIA` 里的子播放列表）；再改一次后它也通过。2844 个里
  97 个是 checkasm（有 wasm 例程可比的只有 HEVC 的 IDCT 和 SAO）。第一轮（还没有 `startup.c` 的内存预增长，内核也还没修）
  2635 个里 52 个死于 SIGSEGV，原因见上面“内存”；去掉预增长之后又完整跑了一遍，见“去掉预增长的验证”。运行器自身的限制：
  每个程序一个新 box（约 0.3 秒的启动），只按参数里的路径和列表文件拷进拷出文件，所以 FATE 用的是构建树里分开链接、没过
  prepare-wasm 的 ffmpeg 和 ffprobe。没有跑要样本的部分（fate-suite 约 1.5 GB，没取）。
- AV1 解码（dav1d）：没有 AV1 编码器就合成不出输入，集成测试里没有。在工作站上取 fate-suite 的 6 个 AV1 样本（`av1/`
  下的 annexb、decode_model、film_grain、frames_refs_short_signaling、non_uniform_tiling、switch_frame），box 里的 ffmpeg 用
  `-c:v libdav1d`（1 和 4 个线程）解出的每帧 md5 与原生同版本的 dav1d 相同：5 个与带汇编的相同，switch_frame 与不带汇编的
  相同（这个样本原生带汇编与不带汇编自己就有两帧不同）。

**体积**：一个程序 26.4 MB，预处理后 26.9 MB，gzip 9.2 MB（GPL 版 30.1 / 30.7 / 10.3 MB）；ffmpeg 与 ffprobe 分开时是
26.3 + 26.1 MB。首次运行只下载程序本身（镜像按块取，浏览器步骤报出下载量）。能砍的：大头是 FFmpeg 自己支持的几百种格式。
只留常用的（H.264、HEVC、VP8、VP9、AV1、MPEG-4、MPEG-2、MJPEG、PNG、GIF、WebP、AAC、MP3、Opus、Vorbis、FLAC、PCM、FFV1 的
编解码，MP4/MOV、Matroska/WebM、MP3、Ogg、WAV、FLAC、GIF、图片序列、HLS、MPEG-TS、concat 的容器，三十来个常用滤镜，
file、pipe、http、tcp 协议）试编出来是 13.7 MB，约为全量的一半，做法是 `FFMPEG_CONFIGURE_ARGS` 里成对的
`--disable-decoders --enable-decoder=…`；默认版没有这样裁，留给用户定。不带 SIMD 是 23.7 MB（自动向量化让代码多了 2.6 MB）。

**速度**（`tests/e2e/ffmpeg-bench.mjs`，工作站的 9 个核（`--cpuset-cpus 10-18`，机器上同时有别人的负载），每项三次取中位数，
秒；括号里是相对带汇编的原生的倍数）。原生是 `tools/toolchain/ffmpeg/build-native.sh` 编的同版本、同库的 FFmpeg（gcc，
带汇编的一列另带 x264，测的命令用不到它）；box 里是演示镜像的默认版（预处理过，带信号检查）。输入：1920x1080、25 fps、6 秒
（150 帧）带时间噪声的 testsrc2，x264 High、CRF 23；3840x2160 的同样内容 2 秒；60 秒立体声 48 kHz。编码都写到 `-f null`。

| 命令 | 原生 | 原生 `--disable-asm` | Node 宿主 | Chromium | Firefox | WebKit |
| --- | --- | --- | --- | --- | --- | --- |
| 解码 H.264 1080p，1 线程 | 0.98 | 1.72（1.8） | 2.64（2.7） | 2.12（2.2） | 2.54（2.6） | 2.80（2.8） |
| 解码 H.264 1080p，8 线程 | 0.26 | 0.44（1.7） | 1.23（4.7） | 0.67（2.5） | 0.87（3.3） | 3.88（15） |
| 1080p 转 H.264（OpenH264），1 线程 | 1.13 | 1.90（1.7） | 3.07（2.7） | 2.83（2.5） | 3.21（2.9） | 6.61（5.9） |
| 1080p 转 H.264（OpenH264），8 线程 | 1.15 | 1.95（1.7） | 3.20（2.8） | 2.86（2.5） | 3.30（2.9） | 6.24（5.4） |
| 1080p 转 VP9 720p（libvpx 实时档），1 线程 | 1.24 | 3.91（3.2） | 4.46（3.6） | 4.44（3.6） | 5.58（4.5） | 20.0（16） |
| 1080p 转 VP9 720p（libvpx 实时档），8 线程 | 0.77 | 1.74（2.3） | 2.61（3.4） | 1.94（2.5） | 2.40（3.1） | 26.5（34） |
| 1080p 转 MPEG-4，1 线程 | 0.97 | 1.93（2.0） | 2.38（2.5） | 2.47（2.6） | 2.46（2.5） | 5.91（6.1） |
| 1080p 转 MPEG-4，8 线程 | 0.51 | 0.80（1.6） | 1.80（3.6） | 1.34（2.6） | 1.58（3.1） | 5.85（12） |
| 4K 转 VP9 1080p，1 线程 | 1.58 | 3.72（2.4） | 4.45（2.8） | 4.86（3.1） | 5.85（3.7） | 12.3（7.8） |
| 4K 转 VP9 1080p，8 线程 | 0.72 | 1.72（2.4） | 2.89（4.0） | 2.16（3.0） | 2.87（4.0） | 17.9（25） |
| 60 秒音频转 AAC | 0.58 | 0.62（1.1） | 1.20（2.1） | 1.00（1.7） | 1.55（2.7） | 1.41（2.4） |
| 60 秒音频转 MP3（LAME） | 0.37 | 0.39（1.1） | 0.91（2.5） | 0.66（1.8） | 1.15（3.1） | 0.93（2.5） |
| 60 秒音频转 Opus | 0.34 | 0.44（1.3） | 0.83（2.4） | 0.66（1.9） | 1.16（3.4） | 0.83（2.4） |

单线程时 box 是原生的 1.7–4.5 倍（除 WebKit 外三者接近，Chromium 最快）。差距的大头是没有汇编：与 `--disable-asm` 的原生
比，视频是 1.1–1.7 倍，音频（以函数调用为主）1.5–3.0 倍。多线程伸缩得比原生差：1080p 解码 8 线程在原生快 3.7 倍，Chromium 3.2 倍，Firefox 2.9 倍，Node 2.1 倍，
WebKit 反而更慢；OpenH264 的编码器在这个命令下不按 `-threads` 分线程（原生也一样）。WebKit 慢一个量级是已知的缺口 2
（系统调用密集时慢，见“浏览器差异”）：FFmpeg 的线程之间靠条件变量交接每一帧，futex 往返多。测这张表时工作站上同时有
别人的负载，同一项在不同时刻能差 20–30%，各列之间的比较只到这个精度。**WebKit 一列是在给 WebKit 提速（缺口 2 的那一轮
修改）之前量的**，提速之后重测如下（最终的 `ffmpeg.wasm`，工作站 3 个核，所以线程数是 1 和 3；同一轮的 Chromium 作对照；
秒，每项三次取中位数）：

| 命令 | WebKit，1 / 3 线程 | Chromium，1 / 3 线程 |
| --- | --- | --- |
| 解码 H.264 1080p | 1.82 / 1.63 | 1.67 / 0.88 |
| 1080p 转 H.264（OpenH264） | 3.91 / 3.98 | 2.12 / 2.10 |
| 1080p 转 VP9 720p（libvpx 实时档） | 14.1 / 20.2 | 3.93 / 3.21 |
| 1080p 转 MPEG-4 | 3.80 / 3.88 | 2.01 / 1.91 |
| 4K 转 VP9 1080p | 9.54 / 14.1 | 3.58 / 2.64 |
| 60 秒音频转 AAC、MP3、Opus（1 线程） | 1.10、0.68、0.63 | 0.74、0.48、0.52 |

WebKit 单线程解码已与 Chromium 相当，编码慢 1.8–3.6 倍（VP9 最多），多线程不见好，VP9 反而更慢。这已经不是系统调用慢
（缺口 2 修了）；是 JavaScriptCore 编出的代码慢还是线程交接慢，没有再查。

**内存**（同上的命令，峰值；原生是 `-benchmark` 报的 maxrss，box 里是程序内存的大小，它只增不减，所以就是峰值；box 的数字是
程序还在启动时预先增长 256 MiB 时量的，下限约 270 MiB，去掉之后没有重量）：1080p 的这几项在原生 36–290 MiB、box 里
270–295 MiB；4K 转 1080p 的 VP9，1 线程原生 403 MiB、box 363 MiB，8 线程原生 630 MiB、box 624 MiB。程序声明的上限 2 GiB 对 4K、8 线程绰绰有余，1 GiB 也够这些命令，
但 HEVC 的 4K 帧线程、长 lookahead 的编码会更多。WebKit 按上限计共享内存的额度（缺口 3），ffmpeg 在那里多占的是“上限”
而不是实际用量；把上限降到 1 GiB 能让 WebKit 同时容下更多进程，代价是大任务 `ENOMEM`。这里保持 2 GiB（与其他程序一致，
`FFMPEG_MAX_MEMORY` 可改），额度的根本办法属于内存管理那项工作（分配失败时减半重试，见缺口 3 的建议）。

### 浏览器的编解码器（`*_webcodecs`）

`tools/toolchain/patches/ffmpeg-webcodecs.patch` 给 FFmpeg 加了经 [WebCodecs 设备](#webcodecs-设备) 用浏览器编解码器的
编解码器：`h264`、`hevc`、`vp8`、`vp9`、`av1`、`aac`、`opus` 的 `*_webcodecs` 解码器与编码器，`mp3`、`flac`、`vorbis` 的
`*_webcodecs` 解码器（configure 的外部库 `webcodecs`，两个版本都开）。它们不是默认的：`-c:v vp9_webcodecs` 按名字选，
FFmpeg 自己的编解码器照旧是默认，探测流参数也不用它们（`AV_CODEC_CAP_AVOID_PROBING`）。一次 `open("/dev/webcodecs")`
是一个会话；公共部分（打开、错误、codec 字符串、格式对照）在 `libavcodec/webcodecs.c`，解码器 `webcodecsdec.c`，
编码器 `webcodecsenc.c`。

**用不了时**：打开编解码器就失败、说清楚，命令可以 `||` 换软件的：box 里没有设备（浏览器没有 WebCodecs、Node 宿主、
`boot({ webcodecs: false })`）是 `ENODEV` 和 “There are no WebCodecs in this box …: use a software encoder/decoder
instead.”；浏览器没有这个编解码器或这个配置（`isConfigSupported` 说不）是 `EOPNOTSUPP` 和 “This browser's WebCodecs
cannot encode/decode this (<配置>): use a software encoder/decoder instead.”。用着时 codec 出错（`EncodingError` 之类）是
`AVERROR_EXTERNAL`，带浏览器的原文；坏数据是 `AVERROR_INVALIDDATA`；30 秒没有任何进展（浏览器的 codec 卡住，WebKit 的 Vorbis
解码器就这样）也停下。

**收发与延迟**：两边都是 `receive_frame`/`receive_packet` 式：有输出就取，设备有空位（`POLLOUT`，至多 8 个在途）就送，
都不行就 `poll` 等；FFmpeg 那边暂时没有输入就返回 `EAGAIN`。浏览器攒着的帧（Firefox 的 H.264 编码器约 40 帧，Chromium
的 AV1 解码器直到排空一帧不出）只表现为延迟：输入结束时 `WC_IOC_FLUSH`，取到 `WC_EOS` 为止。`avcodec_flush_buffers`
（定位）是 `WC_IOC_RESET`；之后解码器要关键帧，此前的包丢掉并警告一次（设备的 `EBADMSG`）。

**时间戳**：设备里是微秒，进出按 `pkt_timebase`/`time_base` 换算。解码帧的 pts 是浏览器给回的那个包的时间戳，`pkt_dts`
不给；带 B 帧的流（显示顺序与解码顺序不同）浏览器按显示顺序出帧、各带自己包的时间戳，所以与 FFmpeg 解出的逐帧相同
（浏览器步骤用一段 x264 的 IBBP 流核对，MP4 与 MPEG-TS 两种封装，三家都对）。没有时间戳的包用 dts，再没有就接着上一个推。
编码器：WebCodecs 不给 dts，也没有 B 帧的选项，但 Firefox 的 H.264 编码器出 B 帧（包按解码顺序来，pts 乱序）。VP8、VP9、
AV1 和音频的 dts 就是 pts；H.264、HEVC 的第 k 个包的 dts 取第 k 个送进去的帧的时间戳、再提前重排所需的量（前 8 个包先留住
量出来），于是 dts 递增且不晚于 pts，MP4 照常写 ctts。

**extradata**：解码时 avcC/hvcC（首字节 1）作 description；Annex B 的参数集（MPEG-TS、裸流的 extradata）拼在第一个关键包
前面；AAC 的 AudioSpecificConfig、Vorbis 的 Xiph 三个头原样，FLAC 补成 “fLaC”+STREAMINFO，Opus 的 OpusHead 把 pre-skip
改成 0 再给（见下面音频）。编码时 H.264、HEVC 要 Annex B（`avc.format=annexb`），参数集在流里；容器要在头里放 extradata
时（`AV_CODEC_FLAG_GLOBAL_HEADER`：MP4、Matroska 等，VP8/VP9 不需要）在初始化时编一帧黑画面（音频 20 ms 静音）扔掉，取
浏览器给的 description，没有就从关键包里取 SPS/PPS（AV1 取序列头 OBU），再 `WC_IOC_RESET` 从头开始；MP4 的复用器自己把
Annex B 的参数集换成 avcC。Opus 总要（OpusHead）。流中途配置变了，包上带 `AV_PKT_DATA_NEW_EXTRADATA`。

**码率与关键帧**：WebCodecs 的旋钮少，对照是：`-b:v`/`-b:a` → `bitrate`（默认不给，由浏览器定）；`-rc cbr|vbr|cq` →
`bitrateMode`；`-qp N` → 每帧的量化值（`bitrateMode=quantizer`，VP9、AV1 0–63，H.264、HEVC 0–51）；`-g N` → 每 N 帧
要一个关键帧（WebCodecs 没有 GOP，关键帧逐帧要，默认 250），`-force_key_frames` 给的 I 帧也要关键帧；`-realtime 1` →
`latencyMode=realtime`（默认 quality）；`-scalability_mode`、`-hw prefer-hardware|prefer-software`。codec 字符串由 profile、
level、尺寸、帧率、像素格式算（H.264 默认 High、level 按尺寸与帧率查 A-1 表；VP9 的 profile 跟着像素格式；AV1 Main），
`-codec_string` 可以直接给。没有 B 帧、lookahead、tune 之类：要它们就用软件编码器。

**像素格式与颜色**：编码器收 `yuv420p`、`nv12`、`bgr0`、`rgb0`、`bgra`、`rgba`（HEVC、VP9、AV1 另收 `yuv420p10le`），其余由
FFmpeg 自动插入的缩放转换；平面连同行距原样交给设备（每帧只有设备那一次拷贝）。奇数尺寸的 4:2:0 帧拷进偶数尺寸的
缓冲区、补上最后一行一列，可见区域还是原尺寸（Firefox 拒收奇数尺寸，H.264 编码器三家都只要偶数）。颜色：Chromium 的
编码器在帧的色彩空间与它编码用的不同时会转换样本，帧标 BT.709 时 VP9、H.264 的画面就偏了（PSNR 从 50 多降到 22 dB），不标
时 VP9、AV1、H.264 也偏；所以默认告诉浏览器帧是 BT.601（范围照帧的），样本原样编进去，FFmpeg 自己的颜色标记写进容器；
`-browser_color 1` 改为如实告诉浏览器。解码器出浏览器给的格式（`I420` → `yuv420p`，`I420P10`、`NV12`、`I420A`、`I422`、
`I444` 同理，Firefox 的 `BGRX` → `bgr0`，不认识的要 `BGRA`），帧的颜色是浏览器报的。试过把容器里的颜色作为解码配置的
`colorSpace` 交给浏览器：Firefox 转 RGB 时不理它（见下面的数字），没有留下。

**音频**：编码器收常见的 8 种采样格式（交错与平面），每次多少样本都行（`frame_size` 为 0）。包的时间戳和时长按送进去的帧
算（FFmpeg 的 `AudioFrameQueue`，与它自己的编码器一样）：第一包从 `-initial_padding` 开始（Opus 的 pre-skip，取自
OpusHead），最后一包截到真有的样本，于是 Ogg、MP4 的时长准确；浏览器自己给的时间戳把延迟和补齐都算成了样本。解码时开头
要跳过的样本（编码器延迟）和结尾的补齐由容器经包的 `AV_PKT_DATA_SKIP_SAMPLES` 告诉解码器，FFmpeg 在解码器之后照常裁掉；
浏览器出帧有延迟，`ff_get_buffer` 给帧的是最后送进去那个包的属性，所以按时间戳把它交给对应的输出，结尾的补齐若没有对上
（Chromium 的 Vorbis 解码器最后一帧的时间戳更早）就在排空时交给最后一帧。浏览器也可能在输入到头之前就交出最后一帧：还有
更晚的包的补齐没认领时，取一个音频输出之前先向 FFmpeg 要下一个包，到头了当即排空、再看它是不是最后一帧，还没有下一个包就
让它留在设备里（以前这一帧被当作普通的一帧取走，补齐没人认领，Vorbis 多出 832 个样本）。浏览器要原样出帧，FFmpeg 才裁得对：Chromium
把时间戳为负的音频丢掉或挪到 0（AAC 的第一包整个不出，MP3 的第一包标成 0），WebKit 给负时间戳的输出标的数不对，所以
音频的时间戳进浏览器时加 2³² µs、出来减掉；Opus 的 pre-skip 给浏览器时改成 0（Chromium 会自己跳，再加 FFmpeg 跳一次就错开）。
解码出错时报一次，同一个流后面的包丢掉（ffmpeg 的命令行遇到解码错误会接着要帧，一直报同一个错就停不下来）。

**三种浏览器里**（`tests/e2e/steps/73-ffmpeg-webcodecs.mjs`，工作站 3 个核，Playwright 1.63 的浏览器；源是 720p、30 fps、2 秒的
testsrc2，标 BT.601；`-b:v 4M -g 30` 写进 Matroska；时间是整条命令的毫秒数，含生成源画面的 0.2 秒（Firefox 0.45 秒）；PSNR
是对源逐帧；解码是把浏览器编出的文件解到 `-f null`，和 FFmpeg 自己的解码器比）：

| | Chromium 153 | Firefox 155 | WebKit 26.6 |
| --- | --- | --- | --- |
| VP8 编码，对 libvpx | 761 / 5902 ms，43.5 dB，4.0 Mb/s | 13978 / 70308 ms，46.4 dB，4.0 Mb/s | 598 / 34234 ms，33.4 dB，0.69 Mb/s（不听码率） |
| VP9 编码，对 libvpx-vp9 | 701 / 18782 ms，40.3 dB，2.6 Mb/s | 3788 / 20072 ms，44.5 dB，2.7 Mb/s | 1541 / 38831 ms，30.5 dB，74 kb/s |
| AV1 编码（没有软件编码器） | 659 ms，44.0 dB，3.6 Mb/s | 3392 ms，48.7 dB；每个关键帧后多一个 | 单独页面里一试就崩，跳过 |
| H.264 编码，对 OpenH264 | 542 / 538 ms，44.2 dB | 1135 / 799 ms，47.7 dB；带 B 帧 | 692 / 691 ms，39.6 dB |
| 解码 VP8、VP9、AV1、H.264，对 FFmpeg 的 | 175/216、204/251、216/320、179/217 ms | 426/486、457/501、448/635、484/528 ms | 167/272、184/330、—、214/285 ms |
| 解出的画面 | 四种都与 FFmpeg 逐帧相同 | `bgr0`；VP8 48.7 dB；其余约 26 dB（见下） | VP8、H.264 逐帧相同；VP9 9.7 dB（浏览器自己的错） |
| 带 B 帧的 H.264（MP4、MPEG-TS） | 30 帧，时间戳、画面都与 FFmpeg 的相同 | 时间戳相同，画面是 RGB | 时间戳、画面都相同 |
| Opus 编码再解码 | 2.006 秒，SI-SDR 42.2 dB（两个解码器一样） | 2.006 秒，42.2 dB | 2.000 秒（编码器丢掉最后不足一帧的样本，解出 95688 个），43.6 dB（两个解码器一样） |
| AAC | 无编码器（报 cannot encode）；解码与 FFmpeg 的 107.6 dB | 无编码器；解码逐位相同 | 有编码器（1.98 秒，电平差 0.1 dB）；解码逐位相同 |
| MP3、FLAC、Vorbis 解码 | 96.8 dB、逐位相同、103.8 dB | 71.8 dB、逐位相同、102.1 dB | MP3、FLAC 报 `EncodingError: Decode error`，Vorbis 30 秒没有进展后报错（三者 `isConfigSupported` 都说支持） |
| 浏览器没有的 | HEVC 编码：cannot encode，退回 libvpx | 同左 | 10 位 VP9 编码：同上 |

编码快：Chromium 里浏览器的 VP8 编码比 box 里的 libvpx 快约 8 倍、VP9 约 27 倍，AV1 编码则只有浏览器有；H.264 与
OpenH264 差不多（Chromium 的 H.264 编码器就是 OpenH264）。解码只快 1.1–1.8 倍：FFmpeg 自己的解码器在 box 里已经够快，
浏览器那边还要多一次拷贝。三家都是同一轮（最终的程序），各跑过 4 轮以上，数字的波动在 20% 以内。

Firefox、WebKit 的 libvpx 两格不能拿来算倍数：那是线程过多时的数字。box 的 CPU 数取 `navigator.hardwareConcurrency`，
ffmpeg 默认按它开线程；测试的容器限在 3 个核上，Chromium 报 3，Firefox 报宿主的 24，WebKit 报 8（它的上限）。libvpx 的 VP8
编码线程等邻行的进度时是空转的（`sched_yield` 的循环，`vp8/common/threading.h`），线程比核多就互相拖住。同一条 VP8 命令给
`-threads 3` 之后，Firefox 从 69 秒降到 6.3 秒（1 个线程 6.9 秒），WebKit 从 36 秒降到 9 秒（1 个线程 6.9 秒），与 Chromium 的
6 秒同级。VP9 不受影响（Firefox 默认 21.0 秒，3 个线程 21.9 秒；WebKit 3 个线程 33 秒，慢在别处）。核数与实际相符的机器上
没有这回事；在限核的容器、虚拟机里跑时给 `-threads`。WebKit 的 VP8、VP9 编码器还不按给的码率编（0.69 Mb/s 与 74 kb/s，要的是
4 Mb/s），它的快也不可比。

**第一阶段那几处浏览器问题在 ffmpeg 里的样子**：WebKit 的 AV1 编码器让页面崩溃：ffmpeg 拦不住（崩的是整个页面，box 一起没了），
`isConfigSupported` 又说支持，所以在 WebKit 里不要用 `av1_webcodecs`，测试先在单独页面里试。WebKit 的 VP9：编出的流码率极低
（74 kb/s）、画质 30 dB，它自己的解码器解出的画面是错的（9.7 dB），ffmpeg 不报错；用 VP8 或 H.264。Firefox 的解码输出是 BGRX：
ffmpeg 拿到 `bgr0`，滤镜会自动转换；比特流里没写颜色的 VP9、H.264（Firefox 自己的编码器编出的就没写），以及 720p 的 AV1，Firefox
转 RGB 用的既不是它报的 BT.709，也不是 601、2020 的任一种范围，转回 YUV 只有约 26 dB；比特流写了颜色（libvpx 照帧的标记写，
或者编码时加 `-bsf:v vp9_metadata=color_space=bt601`、`h264_metadata=colour_primaries=6:transfer_characteristics=6:matrix_coefficients=6`）
就对（53 dB）。所以在 Firefox 里要逐帧准确的画面，用软件解码器，或让编出的流带上颜色。

**测试**：`tests/integration/ffmpeg-webcodecs.test.ts`（Node，假的编解码宿主 `fake-codecs.ts`，没有带补丁的 ffmpeg.wasm 时
跳过）逐位核对管道：没有设备与浏览器不支持时的报错和退回软件、逐帧相同（含奇数尺寸、29.97 fps 的时间基）、`-g` 与
`-force_key_frames` 的关键帧位置、排空与背压（解码器攒帧、乱序出包、两路编码同时）、AAC 与 Opus 在两种采样格式下无损
往返、重排的 H.264 编码器的 dts（递增、不晚于 pts、pts 一帧不少）、extradata 来自初始化时编的一帧、codec 出错时的原文
（编码器停下；解码器报一次，后面的包丢掉而不是一直报同一个错）。浏览器步骤 `tests/e2e/steps/73-ffmpeg-webcodecs.mjs` 用真的
WebCodecs，量出上面的数字。

## 浏览器差异

**测了什么**：Playwright 1.63 自带的三个浏览器：Chromium 153.0.8010.12、Firefox 155.0、WebKit 26.6，都是 Linux 构建，无头，在工作站的 Docker 镜像 `h5box-playwright:1.63-all`（`h5box-playwright:1.63` 加 `npx playwright install --with-deps firefox webkit`）里跑 `BROWSER=<浏览器> node tests/e2e/run.mjs`，`demo/apps` 齐全（Node 运行时带原生库），夹具齐全（Vite 的步骤）。**没测**：真正的 Safari（macOS、iOS）和各家的移动版。Playwright 的 WebKit 是 WebKitGTK/WPE 一系的 Linux 构建，平台层（运行循环、内存预留、Worker 的线程）与 macOS、iOS 上的 Safari 不同，下面写“WebKit”的结论只对这个构建成立，下面 WebKit 的几处问题在 Safari 里是否存在都不知道；Firefox 是 Playwright 打过补丁的构建（Juggler 协议），Playwright 自己的问题单独标出。

**怎样跑**：`BROWSER=chromium|firefox|webkit`（默认 chromium）；`STEPS=<正则，不分大小写>` 只跑名字匹配的步骤和文件名匹配的步骤文件（例如 `STEPS=55-frame`、`STEPS='sysmisc|40-portal'`），启动和最后的控制台检查总跑；`STEP_TIMEOUT=<秒>`（默认 300）：`page.evaluate` 自己不超时，一步挂住就记失败、接着跑下一步；步骤文件在步骤之外的代码（查程序在不在、关 box）挂住同样的时间，这次运行就此结束，并报出页面是否还能求值、第一个 box 的内核是否还应答、它的每个线程在哪个内核调用里（`box.processes()` 的 `threads`）。步骤文件经 `ctx.browserName` 区分浏览器。结果逐步打印，最后一行是浏览器版本和通过、失败、跳过的数目。`tests/e2e/browser-quirks.mjs` 是下表里浏览器和 Playwright 行为的最小复现，不依赖 h5box，浏览器或 Playwright 升级后跑一遍就知道哪些还在。

**支持矩阵**（v0.4.0 发版用的一轮在 [testing.md](testing.md) 门槛表的 6aa95a0 一行：各道同时跑，Chromium 341 步、Firefox 339 步全过，WebKit 337 步过 336。下面的表与各条是 v0.2.0 发版用的一轮，那时一个容器接一个容器跑：工作站 WSL 里的 Docker，`h5box-playwright:1.63-all`，与 v0.1.0 那轮同一个镜像，提交 5ad3112；之后到发版只多了一个测试的修正 d8b2de7 与文档、版本号。括号里是 v0.1.0 那轮（f678d45）的步数。合并与推进 `main` 的依据是 Node、Chromium、Firefox 全绿，WebKit 只作记录——项目所有者 11-18 定的，能小修的就修，其余记为下面的缺口。Chromium、Firefox 一个页面跑完全部；WebKit 分 25 组、每组一个新页面，用默认的 Worker 复用）：

| 项目 | 步骤 | 通过 | 失败 | 整轮用时 |
| --- | --: | --: | --: | --: |
| Chromium 153.0.8010.12，带 `demo/apps` | 286（259） | 286 | 0 | 375 s |
| Chromium 153，不带 `demo/apps` | 114（88） | 114 | 0 | 155 s（含重建页面） |
| Firefox 155.0，带 `demo/apps` | 284（257） | 284 | 0 | 580 s |
| WebKit 26.6，25 组，默认复用（只作记录） | 282（255） | 281 | 1 | 各组合计 10 分 37 秒 |
| Node 宿主：类型检查 | — | 通过 | — | — |
| Node 宿主：单元 | 486（419） | 486 | 0 | 40 s |
| Node 宿主：集成 | 902（885） | 899 | 1（另跳过 2：GiB 级大文件要 `H5BOX_BIGFILE_GIB`，pip 要 wheel 夹具） | 804 s |

- **比 v0.1.0 那轮多的**：单元 67 条、集成 17 条；浏览器各 27 步（不带 `demo/apps` 时 26 步：`76-localdir` 要 BusyBox，整组不跑）：`12-image-integrity` 2、`40-portal-csp` 7、`55-frame` 5、`56-lite` 3、`56-lite-mount` 4、`76-localdir` 1、`88-dist-package` 5。三种浏览器里这些步骤都过，各家不同的地方见下一条。
- **新步骤在 Firefox、WebKit 上**（各家的控制台说法、事件与先后不同，测试的预期照实际对齐过；错误码与结果三家相同）：
  - `12-image-integrity`（改 Cache API 里的镜像缓存：没给摘要时 box 跑换进去的程序，给了时丢掉重取；服务器上的镜像不符 `EIO`；写法不对 `EINVAL`；存在 OPFS 里的快照带 `snapshotSha256` 启动、改一个字节后 `EIO`）与 `55-frame` 的“frame 模式下带摘要启动”在三家都过。Firefox 里 OPFS 那一段真的跑了（从 OPFS 里带摘要的快照启动 86 ms）；Playwright 的 WebKit 临时上下文没有 OPFS，那一段按设计跳过并打日志。
  - `40-portal-csp`：Firefox 把图片与 frame 被 CSP 拒绝、WebSocket 连不上当页面错误报出（带 `[JavaScript Error: "` 前缀），report-only 说 “(Report-Only policy) … would block”；WebKit 里被 `frame-src 'none'` 拦下的子 iframe 照样触发 `load`，里面是继承了策略的空文档，它的 `fetch` 被 `connect-src` 拒（`TypeError`），那台主机同样一个请求也没收到。停掉 SW 再起的一步只在 Chromium 做（别的浏览器里测试停不了 SW，只记日志）。
  - `55-frame`：Firefox、WebKit 里被策略拦下的 frame 加载不触发 `load`，靠 20 秒的总时限结束（`ETIMEDOUT`）；嵌入页面的 CSP 拦下 frame 时三家的控制台说法不同（WebKit：“appears in neither the frame-src directive nor the default-src directive”），`boot()` 都当即 `EACCES`（Chromium 约 5–10 ms）。frame 进程崩溃的一步只在 Chromium 做（经 DevTools 协议 `Page.crash`，10.9 s 判定）；“frame 页面主线程空转 15 秒”一步在 Playwright 进不去跨源 frame 的浏览器里（Firefox：`contentFrame()` 抛异常）照设计跳过。
  - `56-lite` 跨源两步：Firefox 七种不放行的情形错误码与用时都对，只是控制台说法不同；WebKit 对 CORS 模式的模块加载与 `fetch` 也执行 CORP，嵌入方的源上 CORP 要么不发、要么发 `cross-origin`（[lite.md](lite.md) 的“跨源部署”）。
  - `56-lite-mount`：WebKit 的临时上下文没有 OPFS，OPFS 句柄那部分跳过并写明原因，自己写的句柄照跑。`76-localdir` 的自己写的句柄一步：Firefox、WebKit 里 `unmount()` 的答复先于句柄端口上的结束到达，页面放开句柄晚一瞬（三家 `unmount()` 之后句柄都没再被调用）。
- **WebKit**（没有页面崩溃、没有段错误，没有哪一组被强停）：没过的仍是照例的一步，`12-worker-reuse` 的 “worker reuse: 600 processes exiting and killed, threads, fork and exec, process groups”（`ENOMEM`，页面内存吃紧，缺口 3）。第 1 组首轮因内存吃紧另败 3 步（Git 并行检出时写文件失败、bash `ENOEXEC: Out of memory`、控制台多一条 `kernel bug in write`），复跑 36/36 全过：WebKit 内存压力下的偶发，旧日志里有同类。
- **集成的 1 条失败**：`tests/integration/rootfs.test.ts` 的 “a later file replaces …” 要把宿主文件 `chown` 成别的用户，要 root，而工作站以 uid 1000 跑（`EPERM`）；d8b2de7 改成不是 root 时不 chown、断言这个文件不属于 root，要证明的“镜像里属主一律 0”不变。本机以 uid 1000、gid 115 复跑这一组 6 项全过。
- **步数的差别**：Chromium 比 Firefox 多的 2 步是只在 Chromium 跑的调试器步骤（`59-node-debugger`）；WebKit 不跑的是 4 步：调试器的 2 步、AV1 的 2 步（编码器让页面崩溃，缺口 8）；另有 2 步照常跑、只是内容不同——帧率一步量的是 VP8 而不是 VP9，大文件一步写 250 MiB 而不是 256 MiB（OPFS 的配额）。WebKit 分 25 组，“启动”与“控制台检查”两步每组都跑，总数按步骤名去重。
- **更早几轮**（v0.1.0 及以前）里没过、现已解决或判为偶发的：`cacheWorkerScript: false` 一步的下载次数断言（8b37fa5 改成这一步关掉复用）、`^40-` 在 7ff9a5b 那轮的页面内存吃紧（之后各轮全过，缺口 3）、`^44-` 一步的偶发超时（缺口 15）、两条按墙上时间计时的 Wisp 用例因工作站的墙上时钟前跳而“不到时限就超时”（之后时限一律用单调时钟，ff9a770、54940d5）。`56-frame-isolation`：Firefox 不支持 `Document-Isolation-Policy`，嵌入页面不隔离时当即以 `EOPNOTSUPP` 拒绝（13 ms）；`56-lite` 里“frame 拿不到共享内存时在自己的源上起精简 box”一步 Chromium 400 ms、Firefox 391 ms、WebKit 358 ms（5cb8b92 那轮量的）。
- 测试脚手架的小笔误（没改）：Firefox 的日志里打印 “npm install over HTTPS in Chromium”，浏览器名在步骤里写死了。

早先各轮（第八波，148 步）的分组表里记下的几处测试自己的竞争已经改掉，现在的步骤照此写：Vite 的热更新要先等客户端在控制台说 `[vite] connected.` 再改文件（不然服务器发出的更新没人收；WebKit 里它可能在页面显示之后十来毫秒才连上）；盒内 TLS 代理的端口要等 `httpd` 应答之后才起 `tlsproxy`，演示页在预览的服务器停掉时先清空预览、300 ms 后再切（否则控制台多出 502）；量内核 Worker 堆的辅助函数从页面的内核 Worker 里挑一个应答的来问。控制台报错带地址和所在的步骤。

对真实互联网（`tests/e2e/demo-smoke.mjs`，工作站，经网关，对 v0.3.0 的演示，6f3c907）：Chromium 页面模式 86/86（275 s）、frame 模式 25/25（67 s），Firefox 页面模式 86/86（353 s），都是一次通过（v0.1.0 的演示上步数相同，用时 273、63、310 s）。早先的演示上：2b6d549 那版 Chromium 页面第一遍 “page: node refuses an expired certificate” 经网关连 expired.badssl.com 被拒（`ECONNREFUSED`），重跑通过，是外部站点偶发；7ff9a5b 那版另做过新功能的冒烟（终端里 `notify hello` 在状态栏显示，活动面板列出对应的 exec 与 exit），Chromium、Firefox 都过。同在 7ff9a5b 的演示上，免网关的 fetch 网络对真实站点的三项复验见 [fetch-network.md](fetch-network.md)“不部署任何服务器时能做什么”：页面注入 OpenAI 密钥的路走通；GitLab 的 REST 归档接口跨域通过但回 406；codeload 与 github.com 的归档链接被工作站的出口代理拦下，测不了。WebKit 只在更早的一轮跑过这份检查（页面模式）：一个页面连续跑到第 67 项（又一个 Vite 工程的构建）300 秒没有结果，分不清是缺口 2 的卡死还是缺口 3 的额度；换新页面、不跑七个模板那一段，44 项里 43 项通过，剩下的是一条来源没查清的 `Cannot load blob: … due to access control checks` 控制台报错。

**数字**（第八波那一轮：工作站，24 核；最多三个容器同时跑，Chromium、Firefox 取自一个页面跑完全部的那一遍，WebKit 取自各组；单次运行，作量级参考；Worker 复用之前）：

| | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| 启动（页面里，镜像已缓存，取后 3 次中位数）/ frame 里 | 49 / 56 ms | 56 / 65 ms | 43 / 68 ms |
| 一次调用（`box.exists`）中位数：页面里 / frame 里 | 0.09 / 0.07 ms | 0.08 / 0.34 ms | 0.06 / 0.54 ms |
| 终端回显中位数：页面里 / frame 里 | 0.09 / 0.11 ms | 0.12 / 0.36 ms | 0.10 / 0.56 ms |
| 终端输出 `seq 1 50000`（339 KB）：页面里 / frame 里 | 0.36 / 0.32 s | 0.55 / 2.3 s | 0.41 / 0.42 s |
| 发给计算中线程的信号，延迟中位数（handler / tgkill） | 296 / 254 µs | 240 / 300 µs | 280 / 340 µs |
| `alarm(1)` | 1000 ms | 1001 ms | 1000 ms |
| `python3 -c`（解释器已下载过）| 65 ms | 39 ms | 106 ms |
| node 脚本带一个子进程 | 173 ms | 118 ms | 137 ms |
| Git 的集成用例一步 | 16 s | 24 s | 17 s |
| 盒内 curl/git 对 HTTP(S) 服务器一步 | 21 s | 47 s | 21 s（通过的那些次） |
| Python 的 multiprocessing 用例 | 0.6 s | 1.3 s | 2.1 s |
| 16 MiB 经 TLS 和 Wisp：下载 / 上传 | 0.7 / 1.4 s | 1.0 / 2.3 s | 0.6 / 1.8 s |
| npm 经 HTTPS 安装一个包（含解包 npm 自己） | 1.1 s | 6.4 s | 2.6 s |
| worker 线程上线 / 消息往返 | 69 ms / 291 µs | 128 ms / 745 µs | 112 ms / 1235 µs |
| Vite（vanilla）：开发服务器就绪 / 热更新 / 构建 | 1.3 s / 31 ms / 1.1 s | 2.8 s / 56 ms / 2.6 s | 2.5 s / 118 ms / 2.6 s |
| Vite（React）：开发服务器就绪 / Fast Refresh / 构建（含装替身） | 1.5 s / 53 ms / 5.3 s | 2.8 s / 74 ms / 11.1 s | 2.9 s / 96 ms / 8.8 s |
| WebCodecs 经设备，720p：VP9 编码 / 解码（WebKit 一列是 H.264） | 115 / 354 fps | 71 / 219 fps | 160 / 772 fps |

进程启动（Worker 复用之后，最近一轮的工作站，`procstart-bench.mjs --modes page`，ms，Firefox / WebKit；Chromium 的前后对照在 [process-start.md](process-start.md)，是另一台机器上量的）：新建 Worker 到它处理完第一条消息 12.3–23.2 / 4.3–7.6；页面连着起 `/bin/true` ×50 67.5 / 54.6；bash 里 `/bin/true` ×200 487 / 388；五段管道连着 ×20 320.5 / 287.6；`git status --short` ×30 273.8 / 196.6；Python 连着 fork ×20 67.9 / 96.1。池子：Firefox 新建 37 个 Worker、复用 1765 次、被拖住的内存 11 块（100 MiB），WebKit 新建 25 个、复用 1777 次、8 块（94 MiB）。

内核的基准程序（`/opt/tests/bench`，单独跑，数字来自缺口 2 的表）：系统调用往返 Chromium 1.1–1.2 µs、Firefox 1.5–1.8 µs、WebKit 1.6–1.7 µs；tmpfs 读写 702–722 / 1275–1417 / 1404–1611 MiB/s。上一轮 WebKit 的 7.1 µs 是等待方式被误判时量的。

**动态装载**（`78-dl`，[dynamic-loading.md](dynamic-loading.md) 第 2 步的两轮工作站回归，3b23d6c 与 53ff5b2；Firefox 只有后一轮跑到）：装库并调用、
依赖、线程（在等、在算、之后起的）、fork 与它的拒绝、库内经 WebAssembly 异常的 longjmp（也从经函数表调的函数里跳出）、SQLite、
坏文件表，三家结果相同；坏文件被拒的说明前缀相同，后面跟的引擎的编译、链接错误原文各家不同（测试只比前缀）。dlopen 在进程的
Worker 里同步 `new WebAssembly.Module`，三家的 Worker 里都没有大小限制（Chromium 只在主线程限制同步编译的大小，内核与进程都不在主线程）。
用时（单次，两轮的写两个数；编的是 2 KB 的相同函数拼成的模块，函数多、内容简单）：

| | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| 程序里 dlopen SQLite（1.1 MB，含编译、实例化、第 0 项与握手） | 17.3 / 23.0 ms | 22.7 ms | 18.5 / 17.1 ms |
| Worker 里同步编 4 MB 的模块 | 13.9 / 17.2 ms | 9.6 ms | 7.2 / 12.6 ms |
| Worker 里同步编 16 MB 的模块 | 71.8 / 21.7 ms | 38 ms | 22.4 / 34 ms |
| 一张函数表每次长 1024 格、长到 2^20 格 | 44.9 / 51.5 ms | 4.4 ms | 117 / 153 ms |

Node 里（同为 V8）同步编 1.1 MB 的 SQLite 只要 1.6–3 ms，函数到第一次被调时才编；浏览器里各家实际编了多少、第一次调用还要多付多少没量。

**为兼容做的处理**：

| 差异 | 在哪里 | 处理 |
| --- | --- | --- |
| `Atomics.waitAsync` 不可靠，两处：带超时的等待要等线程的事件循环因为别的事转动才结束，只等这一件事的线程永远等不到；等待建立期间到达的唤醒会丢，内核等门铃时就此不醒（进程的请求已经发出，内核没有接手：`npm` 一启动就卡死，`git fetch` 等多进程管道挂死） | WebKit 26.6 | 异步等待一律经 `shared/wait-async.ts`。`nativeWaitAsyncWorks()` 让一个只做这一件事的 Worker 依次做三次 1 ms 超时的等待，每次由定时器发起、相隔 20 ms，三次都在 25 ms 内结束才算原生的可信（Chromium、Firefox 约 70 ms 得出结论，WebKit 第一次就等不到，Worker 起来 2 秒后定为这一次不可信）。2 秒从探测 Worker 报说起来了算起，启动另有 10 秒：Firefox、WebKit 起 Worker 要经页面主线程，页面主线程每次忙 2.5 s 时 Firefox 的探测 Worker 5 次里 4 次 3 秒内没起来、1 次 5 秒才起来，原来的判据（从创建算 2 秒）5 次全判成不可信，这就是缺口 11 里 Firefox 被误判的来路（只把 CPU 占满不会：两个核上再跑两个忙循环、页面里两个空转的 Worker，Chromium、Firefox 各 20 次每次等待都是 1–2 ms）。一次不过隔 2、10、30 秒再探，有一次过就改用浏览器自己的（之后启动的 JavaScript 可执行文件也随启动消息改用），四次都不过才定下来；每次的经过以 info 记进内核日志（`waitAsync: the host's own (probe 1: worker up after 14 ms, waits of 1.2, 1.3, 1.1 ms)` 之类），浏览器步骤 `11-wait-async` 从 `dmesg` 断言 Chromium、Firefox 用自己的、WebKit 用辅助 Worker。重试不让 WebKit 更容易被误判：工作站上照探测的做法试了 WebKit 70 次（空闲 30 次，两个忙循环 10 次，页面主线程每次忙 100 ms 20 次、2.5 s 10 次，每次等 3 秒），第一次等待一次也没有结束过，而一次探测要三次都按时结束。在调用它的线程里试不出来，因为忙碌线程的事件循环本来就在转（最初的做法，把 WebKit 误判成可信，表现为偶发停顿、定时器晚到）；只做一次、不限时也不够：第六波的判据（一次 1 ms 的等待，结束了就算可信）在页面的第一个 box 里约 40–50 ms 就结束了，WebKit 又被当成可信（工作站上一页连着启动 9 个 box，只有第一个误判；单独的页面里，Worker 在页面加载时或之后、从页面或从 Worker 启动、启动后马上再起 3 个 Worker、先忙 100 ms、给它发消息、父线程分配 200 MB，各 5 次都等不到：是什么转了它的事件循环没查清），内核等门铃时丢唤醒，要等别的事（演示页每秒查一次进程列表）才醒，这就是缺口 2 的慢。`reliableWaitAsync()` 在可信之前和不可信时用辅助 Worker：每个进行中的等待一个，用 `Atomics.wait` 阻塞，醒来 postMessage（blob: 启动，frame 的策略也允许），在等时放在一个集合里（下一行），用完留着下次用。内核（主循环的门铃、`wait_events` 的取消字）经 `Platform.waitAsync` 用它；JavaScript 可执行文件（Node 运行时的事件循环）经 `ScriptContext.waitAsync`，内核把判定随启动消息带给进程。辅助 Worker 只认字的变化：只 `notify` 不改值，还没开始等的 Worker 就收不到，所以 `wait_events` 结束时先把取消字置成非 0 再 `notify`（原来只 `notify`：强制不可信的构建里 10 个读管道的 node 进程跑完，内核留下 9 个永远等在已退出线程的取消字上的辅助 Worker；改后 0 个） |
| 一个 Worker 只被它自己的 `onmessage` 引用时，即使正阻塞在 `Atomics.wait` 里、醒来还要回消息，也会被结束，那条消息永远不来 | Firefox | 辅助 Worker 在等时放进一个集合，收到它的消息再取出（`reliableWaitAsync`）。复现在 `browser-quirks.mjs`（内核的用法：一个 Worker 每 2 ms 敲一次门铃，另一个经同一个辅助 Worker 等每一次，空闲时才引用它）：Firefox 每次在第 1200 次左右的等待上再也等不到回音，Chromium、WebKit 10 秒里约 2500 次全回；同样的用法在等时也引用着辅助 Worker 时 Firefox 不停。等的时候只做一次、在 Worker 里造 10 秒垃圾，或者 5000 次靠超时结束的等待，都不出现。缺口 11 里 Firefox 卡住的就是它：卡住时内核开着一次门铃的等待（门铃早已变了），Playwright 的 Worker 列表里那个辅助 Worker 不见了 |
| 机器负载高时，进程频繁起止或关掉一个 box 会让内容进程崩溃（缺口 9） | Firefox | 进程的 Worker 在进程退出 100 ms 之后才结束（`kernel/worker.web.ts` 的 `TERMINATE_DELAY_MS`）；关 box 先让内核结束进程和它们的 Worker，300 ms 之后才结束内核自己的 Worker（`api/link.ts` 的 `SHUTDOWN_GRACE_MS`），`box.shutdown()` 因此返回 Promise |
| 叫醒等门铃的内核要几十微秒（Chromium 自己的 `waitAsync` 中位数约 25 µs，WebKit 经辅助 Worker 一来一回两次消息约 40 µs），一次系统调用只要 1–2 µs：内核原来空转约 200 次就去等，一个接一个发调用的进程几乎每次都要叫醒它 | 三种浏览器，Firefox、WebKit 明显 | 浏览器里内核做完最后一件事后再找 0.5 ms 活儿才去等（`Platform.idleSpinMs`，Node 里不设），其间每 0.1 ms 让出一次宏任务，免得新进程 Worker 的消息、睡眠进程的定时器被拖住（只自旋不让出时，Chromium 里连续 fork 的场景慢了约 10%）；0.1–0.5 ms 效果相近，1 ms 没有更快。数字见缺口 2 |
| 一页能同时持有的共享 WebAssembly 内存按最大值算总额（缺口 3） | WebKit | 分配被拒时内核把最大值逐次减半再试（`kernel/mempool.ts`，不低于 64 MiB 和映像的初始大小）。一页里的第二个 box（出站网络那一步）原来 `git clone` 报 `cannot exec 'git-remote-http': Out of memory`，修改前单独跑也是这样；现在它拿到 1 GiB 或 512 MiB 的内存，照常通过 |
| `performance.timeOrigin + performance.now()` 与 `Date.now()` 相差可达约 1 ms，正负都有；同是前者，两个 Worker 读到的也差一个精度单位（Chromium 5 µs，Firefox、WebKit 20 µs）：一个 Worker 写下读数、另一个一看到就读自己的，可能更早 | 前一条 Firefox 总是、Chromium 在负载下；后一条三种都是 | 内核与进程统一用 `hostNow()`（`shared/channel.ts`），Node 运行时用宿主的同一个时钟，不再用 `Date.now()`。墙上时钟是门铃页里的 `BoxRealtime`：宿主时钟加 clock_settime 的偏移，但不早于最后一次设定的时间（缺口 10）；宿主的墙上时钟走开了，内核把它跟着设过去（缺口 17）。启动时刻、进程起始时刻、uptime 也用 `hostNow()`。进程的 `clock_gettime` 读数逐次至少多 1 纳秒（缺口 14） |
| `performance.timeOrigin` 不是常数：每读一次都由单调时钟、墙上时钟先后各读一次现算，线程在两次之间被换下时，这一次的 origin 晚了它等的那么久，下一次读 `timeOrigin + now()` 就比上一次早（`browser-quirks.mjs`：工作站 4 个核上 12–24 个忙线程时，一个 Worker 里 8 秒回退 1 ms 以上 32–50 次，最多 40 ms；空闲时 origin 也在约 0.4 ms 以内摆动） | WebKit（Chromium、Firefox、Node 里是常数） | `hostNow()` 每 100 ms 才读一次 origin，读两次取小的（晚的那次只会偏大），之间只读 `performance.now()`；宿主的时钟被调时照旧跟上，至多晚 100 ms（缺口 16） |
| Worker 的 `performance.timeOrigin` 按它第一次用到时钟那一刻的墙上时钟算：宿主的墙上时钟被拨（对时、手动调、休眠之后）之后才起（或才第一次读时钟）的 Worker，`timeOrigin + now()` 比页面与此前的 Worker 快（或慢）整整一次拨动，一直如此（工作站 11-24：拨前 2.9 s 之后起的 Worker 快 2915 ms，之前起、读过时钟的不变，之前起、之后才读的快 3403 ms；之后载入的跨源 frame 快 3403 ms）。Firefox 同一个内容进程里的 Worker 与 frame 不受影响，另一个进程的页面同样快 3403 ms；Node 的 worker 线程不受影响（差 0.9 ms） | Chromium（进程之间：两者都是） | 精简 box 跨线程的截止仍用 `Date.now()`（只在等着时碰上拨动才吃亏）。内核与进程的 `hostNow()` 同样受影响（盒里量到：拨动之后起的进程 Worker 里 `CLOCK_MONOTONIC` 与盒里的墙上时钟比内核的快内核起来以来的各次拨动之和）：进程 Worker 跑每个映像之前比一次（内核随映像发它的 `wallAhead()`），两边不一样才问内核要它的宿主时钟（一次往返，答得慢时至多三次），差 100 ms 以上就把自己的对过去（缺口 19，[testing.md](testing.md)“宿主时钟被拨”） |
| 一个线程增长了共享的 WebAssembly 内存之后，别的线程要到下一次栈检查（循环头、函数入口）或调出 WebAssembly 才知道新大小，在那之前对新增部分的原子读改写越界陷入（普通读写不会）；新线程的实例有时一开始就以为内存比实际小，批量操作（`memory.copy`）也越界 | V8（Chromium、Node.js）；Firefox、WebKit 没有 | 内核增长了进程的内存之后，这个进程的任何系统调用都先等别的线程看见新大小再返回（`kernel/sigpoll.ts` 的 `growthSeen`，缺口 13）；新线程的实例建好后运行时 `memory.grow(0)`，让引擎把大小告诉它；内存每次至少多长八分之一，减少增长的次数。复现在 `browser-quirks.mjs`（Chromium 4000 次增长 1 次陷入，Firefox、WebKit 各 8000 次 0 次）和 `tests/programs/growrace.c` |
| 只剩 reader 在读（或已转交给 Service Worker）的 `ReadableStream` 对象会被回收，流本身还活着 | WebKit 的门户响应体；复现脚本里 Chromium 也是 | 门户响应体用 `FinalizationRegistry` 兜底关闭被丢弃的流，原来登记的是流对象，WebKit 里长下载、SSE 和 frame 里的 `box.fetch` 读到一半连接就被关掉；改为登记流的底层 source（`portal/client.ts`），它与流同生死 |
| 页面取消 Service Worker 流式交付的响应体时，控制台报 “A ServiceWorker intercepted the request and encountered an unexpected error” | Firefox | 浏览器行为，不经 h5box 也一样（复现脚本），无从避免；e2e 的控制台检查在 Firefox 放过这一条（门户的流步骤故意取消），真实站点的检查也放过（预览离开已停服务器的页面时偶尔正有响应在传） |
| 被 CSP 拒绝的 WebSocket：Chromium 触发 error 事件，Firefox 的构造函数抛 `NS_ERROR_CONTENT_BLOCKED`，WebKit 抛 `SecurityError` | Firefox、WebKit | 都是拒绝，请求都没离开浏览器；frame 步骤按浏览器给期望值 |
| 一个新的 SW（`skipWaiting()`）在旧的有请求在途时装好，请求停了也一直等，直到这个源上下一次导航；那次导航交给旧的，旧的随即被换下，它异步回答的这次导航永远不结束（`browser-quirks.mjs`，看时机，要多跑几次） | Chromium 153（本机与工作站各 3 次里 2 次）；Firefox 155、WebKit 26.6 请求停下 2 秒内都已接手，但接手那一刻在途的请求转给源上的服务器 | Portal 的 SW 在等着的那个接手前就加它的策略，换策略不靠接手；`enablePortals()` 先静等接手、这期间不给旧的发消息（发了更容易等下去）。换策略时预览页正忙，接下来第一次导航可能卡住，重新载入就好；浏览器步骤换完策略先做一次 SW 不回答的导航再往下 |
| 第三方 frame 里的 Service Worker 读 `new Blob([…]).stream()` 得 `NotFoundError`，`respondWith` 失败、导航得不到文档 | WebKit 26.6（frame 模式；两轮都这样，换成直接造的流后一轮通过，没有单独复现） | Portal 的 SW 把拥有者交回的整份正文直接放进一个块的 `ReadableStream`，不经 Blob |
| Worker 里被策略拒绝的请求不触发 `securitypolicyviolation` 事件 | WebKit | 请求同样被拒、没有离开浏览器（两台服务器都没收到）；frame 步骤在 WebKit 不查这个事件，只查服务器的记录 |
| 带 `<foreignObject>` 的 SVG 图经 `blob:` 画到画布上会污染画布（`getImageData`、`toBlob` 抛 `SecurityError`），经 `data:` 不会（`browser-quirks.mjs`） | Chromium、WebKit（Firefox 两种都不污染） | 截图只用 `data:` 图（SnapDOM 也是），所以截图要策略放行 `data:` 图片（Portal 的“截图”） |
| 视口外的 iframe 几乎不给动画帧：Chromium 跨源的 1 帧（同源照给），Firefox 同源跨源都 1 帧，WebKit 0 帧；视口内 `opacity: 0` 的照给（WebKit 跨源的半速） | 三种都是 | 截图的端口方式把 iframe 放在视口内、`opacity: 0`、不接指针事件；文档里“两帧”的等待每帧至多 100 ms |
| `<iframe allow="cross-origin-isolated">` 不认识（控制台警告），跨源隔离的顶层页面下跨源 iframe 照样隔离 | Firefox | 不用处理 |
| 不支持 `Document-Isolation-Policy`：嵌入页面不隔离时 frame 也不隔离 | Firefox（实测）、WebKit（按文档） | 那里嵌入页面仍要 COOP + COEP；否则 `boot({ frame })` 当即以 `EOPNOTSUPP` 拒绝（Firefox 13 ms，见“隔离的源”）。`56-frame-isolation.mjs` 在这两家接受启动成功或这个错误 |
| 不隔离的文档里也建得出共享的 `WebAssembly.Memory` | Chromium | 判断有没有共享内存时三项都查，Chromium 里起作用的是 `crossOriginIsolated`（`api/isolation.ts`） |
| 默认的 headless shell 不做站点隔离：跨站的 frame 与嵌入页面同在一个渲染进程，带 DIP 的 frame 才进自己的进程 | Playwright 的 Chromium | 只影响数字：`55-frame` 里 frame 的调用与回显中位数 0.05 → 0.11–0.16 ms（跨进程的 MessagePort）；完整的 Chromium 本来就分进程 |
| 跨进程 iframe（OOPIF）的渲染进程崩溃时（`Page.crash` 或直接 `SIGKILL` 杀掉它的进程），Chromium 只在 iframe 目标上发 `Inspector.targetCrashed`，嵌入页面本身的渲染进程照常存活；但 Playwright 的 `CRPage` `FrameSession._onTargetCrashed()` 不区分主 frame 与子 frame、一律调 `page._didCrash()`（1.63、1.64 上已误发 `page.on('crash')`，只是 `page.evaluate()` 照常），1.65.0 起 `FrameManager.dispose()` 在 `_didCrash()` 时对每个 frame 调 `_onDetached(error)` 拆掉所有执行上下文，此后对仍活着的嵌入页面调 `page.evaluate()` 一律报 `Page crashed`。与沙箱、COOP/COEP、SharedArrayBuffer、Service Worker、WebGL/WebGPU 无关，一个空跨进程 iframe 就复现（`browser-quirks.mjs`）；脱离 Playwright 直连 Chromium 159（headless shell 与完整版）以及 Playwright 1.63.0、1.64.1 配 Chromium 159 / Chrome 158 都不报此错（[testing.md](testing.md) 的“查清”一条） | Playwright ≥ 1.65 的 Chromium（实测 1.65.0、1.65.1；1.66.0-alpha-2026-11-27 源码同此；Chromium 158、159 同现） | 产品代码不改（真实浏览器里嵌入页面不受影响）。`55-frame.mjs` 故意崩掉 frame 进程的那一步在崩溃前另开嵌入页面自己的 CDP 会话（`newCDPSession(q)`），崩溃后经它 `Runtime.evaluate` 读 `window.crashed`，并监听该会话自身的 `Inspector.targetCrashed`（嵌入页面真崩时立即失败） |
| Playwright 的浏览器上下文里，重载之后 Cache API 是空的，之后的 `put` 也存不住（持久上下文正常） | Playwright 的 WebKit | h5box 不用改（缓存不在时照常按块下载）；“重载走缓存”一步在 WebKit 另开 `launchPersistentContext` 验证 |
| `page.route()` 收不到被 Service Worker 接管的页面发出的请求，页面拿到的是服务器的 404 | Playwright 的 WebKit | 往 box 里放夹具文件的步骤（Vite 的两个）不用路由，从测试自己起的服务器取（`tests/e2e/host-files.mjs`，每次 16 个：一次挂起几千个请求，Chromium 报 `ERR_INSUFFICIENT_RESOURCES`） |
| 机器负载高时，经 Service Worker 加载的同源 iframe 在 Playwright 里一直是 about:blank（`frames()`、`frameLocator` 都进不去），而文档其实已经加载完（从页面里看 `contentDocument`，地址、内容都对；Service Worker 一侧的日志也是完整的一次响应） | Playwright 的 Firefox | Portal 预览一步从页面里检查 iframe 的文档，不经 Playwright 的 frame。同一类的另一种表现：预览里的文档在第一个脚本里换掉地址（前端路由）之后，Playwright 有时只收到新地址的提交，认为原来那次导航一直没完成，`frame.title()` 返回 `Loading <URL>`、`frame.evaluate` 不返回；真实站点检查里 Express 的预览每次如此（服务器只收到一次请求，页面里看文档是完整的），`demo-smoke.mjs` 在页面模式下因此也问页面自己的 iframe |
| 跨源隔离的页面里有跨源 iframe 时，Playwright 看不到 iframe 的 URL、进不去它；页面一导航（goto、reload、页面自己的 `location.reload()`）就等不到 load，之后的 `evaluate` 也没有回音。页面本身照常运行（页面自己发的心跳请求一直在），导航也照常完成：新页面载入、其中的 box 重新启动（服务器收到新页面的请求，页面自己报告）。协议里驱动只报主 frame 的导航开始与 load，不报提交；跨源 iframe 只报 attached、不报提交。Playwright 的偏好关掉了跨进程 iframe，跨源隔离的页面里的跨源 iframe 却仍在自己的进程里（实测内容进程 2 个，不隔离或同源时 1 个），推断是驱动跟不上跨进程的 iframe。一个空的跨源 iframe 就够，不隔离或同源时不出现；官方发布的 Firefox 155、160 没有这个问题（[testing.md](testing.md) 的“查清”一条） | Playwright 的 Firefox | frame 步骤不再依赖 Playwright 进 iframe：frame 的隔离和存储由 box 里的 JavaScript 可执行文件报告（原有），预览和 Portal 页面里的 WebSocket 垫片由 Portal 页面 postMessage 报告，重载换成同一上下文里先开新页面、再关旧页面（新页面启动时旧页面仍持有存储锁，与重载相同；`76-localdir` 是关掉再开）；Playwright 进得去的浏览器照旧直接检查 frame 的文档 |
| 新页面初始的 about:blank 也报 load | Playwright 的 Firefox | e2e 只数演示页的 load（检查 worker 脚本每次启动只下载一次时用） |
| 导航的 `FetchEvent.clientId`：总是空的；Chromium 给的是被替换的文档（父页面、地址栏发起的也是），不是发起导航的文档；`replacesClientId` 三家都没有 | Firefox、WebKit；Chromium 另一种 | Portal 的 SW 只按 URL 的前缀和带前缀的 referrer 认导航；预览里去了前缀的文档自己把前缀补回（`portal/routing.ts`，见“Portal”一节的“前端路由”） |
| 文档因后退而离开时，`pagehide` 里的 `history.replaceState` 改不到要离开的条目（文档自己导航离开时改得到） | WebKit | 改回带前缀的地址放在 `beforeunload` 里做，三家都生效 |
| 内存缓存按 URL 把前一个文档取过的子资源给后一个文档，不经 SW：Worker 脚本的请求 SW 看不到，`resultingClientId` 认不出这个 Worker；另一个 Portal 同路径的资源也会拿来用 | WebKit | Portal 交付的子资源加 `Cache-Control: no-store`；Portal 文档的 Worker 用带前缀的地址启动，它的请求凭 referrer 认得出 Portal |
| 两个 Worker 同时加载同一个脚本，后一个不受 SW 控制（它的请求直接到服务器） | WebKit | 不同 Portal 的 Worker 地址各带前缀，不再共用；同一个 Portal 里同时启动同一脚本的几个 Worker 仍会这样（缺口 7） |
| 调用栈不是 V8 的：`err.stack` 是 `fn@file:line:col`、没有 “Name: message” 头，不调 `Error.prepareStackTrace`；JavaScriptCore 对字符串编出的代码不给脚本名（`//# sourceURL` 不起作用），严格模式下消除尾调用 | Firefox、WebKit | Node 运行时的兼容层 `src/nodejs/stack.ts`：照 V8 的 API 生成栈、CallSite、`captureStackTrace`；JavaScriptCore 里程序加载的公共内置模块从 `blob:` URL 加载、去掉尾调用（见 Node.js 一节的“与 V8 相容的调用栈”） |
| Worker 里的 `importScripts` 要经页面主线程往返（页面主线程阻塞 1 秒，Worker 里的一次 `importScripts` 就等 1 秒）；`URL.createObjectURL` 同样 | WebKit；Firefox 的 `createObjectURL` | 只在没有别的办法时用：JavaScriptCore 里程序加载的公共内置模块（每个约 1.2 ms），程序自己的模块不经 URL |
| 限核的容器（cgroup 的 cpuset）里 `navigator.hardwareConcurrency` 是宿主的核数：3 个核的容器里 Firefox 报 24，WebKit 报 8（它的上限），Chromium 报 3 | Firefox、WebKit | box 的 CPU 数跟着它，多线程程序按它开线程；等待时空转的（libvpx 的 VP8 编码）线程过多会慢一个量级（见 FFmpeg 一节“浏览器的编解码器”的数字），这种环境里给程序指定线程数 |
| `VideoFrame` 的构造函数按 `layout` 取平面时取错位置（不带 layout 的紧凑平面正确） | Firefox、WebKit | 第一次有程序向 WebCodecs 设备问某个编解码器时测一次：平面在进程内存里紧挨着时不带 layout 取那一段，否则先拷成紧凑的一份（`kernel/webcodecs.web.ts`） |
| `AudioData` 不收 SharedArrayBuffer | WebKit | 测出后音频经私有副本（每次几 KB） |
| `AudioData.copyTo` 不做转换（不给格式或给它自己的格式）时让网页进程崩溃 | WebKit | 拿构造函数测出 WebKit（它不收共享内存）后，按同一样本类型的另一种排布拷出、在设备里排回 |
| 时间戳为负的音频被丢掉或挪到 0（AAC 的第一包不出，MP3 的第一包标成 0）；WebKit 给负时间戳的输出标的数不对 | Chromium、WebKit | ffmpeg 的解码器把音频时间戳加 2³² µs 再给浏览器，出来减掉 |
| Opus 编码器给的包时长不是包自己的（WebKit 说 4096 个样本，包是 960）；Opus 解码器按 OpusHead 的 pre-skip 自己跳 | WebKit；Chromium | ffmpeg 的编码器按包的 TOC 字节算样本数；解码时给浏览器的 pre-skip 改成 0，由 FFmpeg 照常裁 |
| H.264 编码器出 B 帧（包按解码顺序来，WebCodecs 不给 dts） | Firefox | ffmpeg 的编码器按帧送入的顺序推出 dts，前 8 个包先留住、量出重排要的提前量 |
| 比特流里没写颜色的 VP9、H.264（及 720p 的 AV1）转成 RGB 时颜色不对（约 26 dB）；自家编码器编的就没写 | Firefox | 记为浏览器的问题；要准确的画面用软件解码器，或编码时用 `vp9_metadata`、`h264_metadata` 写上颜色 |
| 编码器不按 `bitrate`（VP8 0.7 Mb/s、VP9 74 kb/s，要的是 4 Mb/s）；MP3 解码报编解码器出错 | WebKit | 照实报出；用 H.264 |
| 解码输出一律 BGRX，`copyTo` 转不回 YUV | Firefox（Linux） | 设备照实交出格式（`WC_FMT_BGRX`），测试程序由 RGB 反算亮度 |
| AV1 编码器十来帧后让网页进程崩溃；VP9 编解码、FFmpeg 编的 H.264 解码画面不对 | WebKit | 浏览器步骤 `72-webcodecs` 先在单独页面里试每种编解码器，崩的跳过；画面不对时与页面直接用 WebCodecs 比较，同样不对就记为浏览器的问题（见 [WebCodecs 设备](#webcodecs-设备)） |
| OPFS：开着同步访问句柄的文件不能移动、删除（`NoModificationAllowedError`，WebKit 是 `InvalidStateError`），也不能再开一个句柄 | 三种都是 | 内核停放这个文件（关句柄、改动、重开），删除的移进 `.h5box-trash` 等最后一次关闭（外部存储）；两种异常名都报 `EBUSY` |
| OPFS：目录没有 `move()` | Chromium | 目录改名逐个建目录、移文件 |
| OPFS：`move(名字)` 少了目录参数就报 `TypeError`；移到开着的文件上会把它替换掉；文件能盖掉目录 | WebKit；后一条 Firefox 也是 | 驱动总用 `move(目录, 名字)`，内核只往没有东西的地方移 |
| OPFS：名字里不许有 `\` | Chromium | 所有外部存储都拒绝（`EINVAL`，同 vfat） |
| 临时配置的 OPFS 在内存里，超过上限（随机器的内存：15 GB 的容器里约 800 MiB）之后 `truncate()` 不做也不报错，`write()` 返回 2^32−8 | Chromium（隐身、Playwright 的 `newContext()`） | 驱动核对 `getSize()` 和写入的字数，报 `ENOSPC`；e2e 的 OPFS 用例在持久上下文里跑 |
| `truncate()` 超过配额时抛 `NS_ERROR_FILE_NO_DEVICE_SPACE`，不是 `QuotaExceededError` | Firefox | 两个名字都报 `ENOSPC` |
| 临时上下文里没有 OPFS（`getDirectory()` 报 `UnknownError`） | Playwright 的 WebKit | 演示页的 `/mnt/work` 写出原因；e2e 的 OPFS 用例在持久上下文里跑，快照的浏览器步骤也挪了进去（cda6fde，之前 `82-snapshots` 在 WebKit 失败的就是这个） |
| `FileSystemWritableFileStream.write()` 收到 `Uint8Array` 视图时写进整个底层缓冲区，视图的偏移与长度被忽略（三次 7 字节的写入得到 28 字节，再改名后文件末尾多一截 NUL） | WebKit | 交给 `write()` 之前，不是整块缓冲区的视图先复制成完整的一份（`shared/dir-access.ts` 的 `wholeView()`，f26458b）；测试的假目录句柄照 WebKit 的样子写整个缓冲区，没有这个修复时本机就有 11 项失败 |
| `crypto.subtle.digest` 不收共享内存（SharedArrayBuffer）上的视图，抛 `TypeError`：规范的行为（WebIDL 的 `BufferSource` 不带 `[AllowShared]`），不是哪家的缺陷 | Node 与三种浏览器（Node 22、Chromium 153 的说法：“must not be shared”“is a view on a SharedArrayBuffer, which is not allowed”） | 算 SHA-256 前，不在普通 ArrayBuffer 上的视图先复制一份（`src/shared/sha256.ts`）：`box.mountImage(字节)` 给的可能就是这种视图，不复制时带摘要打开就失败（`tests/unit/image.test.ts` 有这一项） |
| `TextDecoder.decode` 不收共享内存上的视图，抛 `TypeError`（“The provided ArrayBufferView value must not be shared”） | Chromium 153（实测；Node 22 收） | 通道与进程内存里的字节解码成字符串前先复制（`src/shared/codec.ts` 的 `utf8Decode` 与消息解码）；只在 Node 里跑的测试看不出这一条 |

**已知缺口**（找到原因的写原因，没找到的如实写）：

1. **WebKit：npm 走不了 HTTPS**（已修，第七波）：npm 的 HTTPS agent 建在 agent-base 上，它没被告知协议时看调用栈里有没有含 `node:https:` 的行；JavaScriptCore 对字符串编出的代码不给脚本名，`https.request` 又以尾调用结束、那一帧被消除，于是报 `ERR_INVALID_PROTOCOL: Protocol "https:" not supported. Expected "http:"`。现在由 Node 运行时的调用栈兼容层处理（见 Node.js 一节的“与 V8 相容的调用栈”）：程序加载的公共内置模块从 `blob:` URL 加载、不带尾调用，帧是 `node:https:3:…`。WebKit 的 `^55-` 一组全部通过（含 npm 经 HTTPS 安装），`demo-smoke.mjs` 在 WebKit 里对真实的 registry `npm install`、`npx`、create-vite 也通过。
2. **WebKit：系统调用密集的程序慢一个量级，而且不稳（已修）**。原因是上表第一行的误判：第六波的判据在页面的第一个 box 里把 WebKit 自己的 `waitAsync` 判成可信，内核等门铃时丢唤醒，要等别的事来转它的事件循环。查法：在同一页面里跑几秒就完的小场景（`git status` 30 次、`seq 1 50000` 到终端、管道 1 字节读 3000 行、`/opt/tests/bench`），给内核临时插桩（各内核调用的耗时、每次等门铃的时长分布、内存池的分配与失败，没有提交）。git 的进程几乎全部时间都在等系统调用的回应，内核处理这些调用一共只用了几十毫秒；内核等门铃 6–9 千次，绝大多数不到 0.1 ms，但每个场景有 16–22 次超过 0.5 s（约 1 s，正是演示页查进程列表的周期），加起来就是全部的慢。改了判据、用上辅助 Worker 以后不再停顿，但一次叫醒是两次消息，`git status` 30 次仍要 0.85 s、终端输出 1.9 s（Chromium 0.3 s、0.2 s），于是有了上表第二行的自旋。排除的：内存额度（这几个场景里分配失败 0 次，新建的内存不超过 8 个，其余都从池里取；一页两个 box 时另有问题，见缺口 3）、大程序的实例化（`git --version` 50 次两边差不多，实例化每次 1–2 ms，没有重新编译的迹象）、`memory.grow`（`git status` 30 次只有 9 次，共 0.3 ms）、终端输出的 postMessage（内核处理 5 万次 write 共约 0.12 s）、让出宏任务的 MessageChannel（WebKit 每次约 13 µs）。

   工作站上单独跑、修改前后交替各 3 次（ms；bench 一行是系统调用往返 µs 和 tmpfs 读写 MiB/s）：

   | | WebKit 前 → 后 | Chromium 前 → 后 | Firefox 前 → 后 |
   | --- | --- | --- | --- |
   | `git status` 30 次 | 8981–12147 → 305–372 | 325–378 → 262–276 | 587–717 → 353–372 |
   | `seq 1 50000` 到终端 | 1953–4977 → 170–197 | 210–224 → 195–209 | 279–1326 → 217–232 |
   | 管道 1 字节读 3000 行（ash 的 `read`） | 86–2939 → 62–74 | 61–70 → 57–66 | 876–917 → 728–782 |
   | `/opt/tests/bench` | 1.5–2.8 µs、12–38 MiB/s → 1.6–1.7 µs、1404–1611 MiB/s | 1.1–1.2 → 1.1–1.2 µs、529–646 → 702–722 MiB/s | 1.9–2.2 → 1.5–1.8 µs、974–980 → 1275–1417 MiB/s |

   e2e（WebKit 分组，每组一个新页面，修改前各 1 次、修改后 1–3 次）：Git 的用例一步 142.9 s → 7.3–9.7 s，盒内 curl/git 一步 99.9 s → 10.8–13.8 s，经网关的 curl/git 一步原来因缺口 3 失败、现在 15.5–16.5 s，Python 的集成用例原来因 `alarm` 晚到失败、现在 6.2 s；终端输出（测 frame 代价的一步）1.9 s → 0.25 s，frame 里 2.4 s → 0.26 s；multiprocessing 6.6 s → 1.2 s。发给计算中线程的信号延迟中位数没有变好：修改前 140 / 100 µs（handler / tgkill），修改后 180–260 / 180 µs，辅助 Worker 叫醒内核比 WebKit 自己的 `waitAsync`（不丢的时候）慢几十微秒；上面数字表里的 500 / 381 µs 是十个容器并行时量的。Firefox 的管道 1 字节读仍是 Chromium 的十几倍，没有再查（内核里 `poll`、`read` 的处理本身就比 Chromium 慢十几倍，只解释得了一部分）。

   **剩下的不稳**：WebKit 里多线程进程的内存增长时，页面偶发卡死或崩溃。从第七波起它主要出现在盒内 curl/git 一步（git 的
   `pack.threads`、`index.threads` 设成 1 时 20 次全过），历轮的次数：修改前后 15–25%，合并第七波后 8 遍 3 遍，其后两轮
   14 遍 0 遍、10 遍 1 遍，第八波收尾 11 遍 1 遍。第九波找到一个几乎必现的复现：不在启动时预增长的 ffmpeg（见“FFmpeg”）让
   ffmpeg 一组（`^70-`）4 遍卡死 4 遍，借它查清了卡死，崩溃只查到位置。

   - **卡死**：内核 Worker 停在 `new WebAssembly.Memory` 里不返回（给内核插桩，把最后几步经 BroadcastChannel 留给页面：查过的
     每一次都是这一调用之后再没有记录）。用带 gdb 的镜像在卡住时取网页进程全部线程的栈（库是剥离的，靠 `.eh_frame` 和 WebKit
     崩溃宏里嵌的函数名认帧）：内核线程在 `Wasm::Memory::tryCreate` → `BufferMemoryManager::tryAllocateFastMemory` →
     `Heap::collectSync` 里等自己的堆回收完；一页的 8 个 fast memory 全被占着（从内存里读出：上限 8、在用 8），这时每次新建
     内存都要先同步做一次完整回收。内核堆的收集线程在并发阶段等标记结束，全页共用的 7 个标记辅助线程却都停在另一个堆的
     标记里（从各线程停等的地址看出：内核线程等的是自己堆的状态字，收集线程等同一个堆的标记条件，辅助线程等的是另一个堆的）；
     那个堆的收集由它自己的线程推进，而它停着——推断是某个进程线程在 `Atomics.wait` 里等内核（JSC 在这里不释放堆的访问权）。
     互等：内核等收集，收集等辅助线程，辅助线程等那个线程，那个线程等内核。读的是上游 wpewebkit-2.50 的源码，不是这个构建的版本。
   - **崩溃**：宿主内核日志里两种，同一个函数：增长共享内存的线程（内核）在 `SharedArrayBufferContents::tryGrow` 里逐个更新
     用这块内存的各线程的实例（`updateMatchingCachedMemoriesConcurrently`），读到某个实例的内存是空指针（段错误，地址 0x10），
     或内存列表比模块声明的短（libstdc++ 的 `std::span` 下标检查，`abort`）。推断是碰上了正在建或正在拆的实例；SIGABRT 没有
     打出消息，归到这里是因为这个函数里只有这一处会 `abort`。`tests/e2e/browser-quirks.mjs` 有不依赖 h5box、在同一处崩溃的
     最小复现（共享内存增长时恰好有用过它的 Worker 被 terminate）。第七、八波在 git 上试过、当时看不出效果的（那时分不出卡死和
     崩溃）：内核不自旋、辅助 Worker 只收一次缓冲区、池里的内存静置 20 / 200 ms 再复用、线程实例化期间不增长内存、线程退出后
     留到进程退出再 terminate 它的 Worker。项目所有者定了不把镜像里的 git 改成默认单线程（11-17）。
   - **试过的**：只改实验树，`^70-`（不预增长的 ffmpeg），每遍一个新页面：

     | 变体 | 结果 |
     | --- | --- |
     | 不改 | 4 遍卡死 4 遍 |
     | 只加插桩 | 3 遍过，1 遍卡死 |
     | 有过第二个线程的进程的内存不再复用（多建内存） | 4 遍卡死 4 遍 |
     | 进程起第一个线程时内核把内存一次增长 256 MiB | 8 遍全过 |
     | 不复用，且不建上限超过 256 MiB 的内存 | 4 遍不卡（其中 1 遍 ffmpeg 段错误 139），2 遍卡死 |
     | 内存改由一个只做这件事的 Worker 新建（内核不再同步回收） | 10 遍 0 卡死（对照 3 遍）；加压 6 遍 0（对照 3 遍） |
     | 进程线程等待时每 50 ms 分配一个小 ArrayBuffer，让自己的堆把收集推进下去 | 3 遍里 1 遍卡死，没再试 |

     专用 Worker 一度合入（25445a5），又撤回（54cd2f1）：WebKit 里只有内核堆自己的回收才放得掉内核放下的内存，内核不再同步
     回收以后，一页的地址空间反复见底——`^40-` 每遍有 5–8 次新建被拒（交回内核再试才建成），Portal 的大下载 30 遍失败 14 遍
     （`DataCloneError`、`Load failed`，一次 WebKit 自己报 `SharedBuffer::tryCreateArrayBuffer Unable to create buffer.
     Requested size was 65536`），撤掉它的同一棵树 8 遍全过、带它的 8 遍坏 3 遍；页面崩溃 30 遍 2 遍对 1 遍。
   - **现在的做法**：不在 JSC 里继续深挖（这是 Playwright 的 Linux 构建，不是 Safari）。卡死与崩溃都发生在“进程有线程时内存
     增长”，所以 WebKit 里让它少增长：进程起第一个线程时（`Kernel.spawnThread`，只在第一个），内核让它的内存在映射末尾之后
     至少留 256 MiB（`Platform.threadReserveBytes`，只在 WebKit；`Mm.reserve` 的语义是“映射末尾之后留这么多”，复用来的内存已经
     够大就不再长，不是在现有大小上再加），对所有带线程的进程生效；超过这么多的多线程任务仍会增长，仍可能碰上。第九波的数
     （工作站，3 个核，一次一个容器；那时的语义是一次增长 256 MiB）：

     | `^70-`，轮流各 30 遍 | 全过 | 卡死 | ffmpeg 段错误（139） | 页面崩溃 |
     | --- | --- | --- | --- | --- |
     | 线上的程序（启动时预增长），内核不预留 | 30 | 0 | 0 | 0 |
     | 不预增长的程序，内核预留 | 30 | 0 | 0 | 0 |

     | `^40-`，轮流各 30 遍 | 全过 | 卡死 | 页面崩溃 | Portal 的大下载失败 |
     | --- | --- | --- | --- | --- |
     | 线上的内核，不预留 | 27 | 1 | 0 | 2 |
     | 内核预留 | 26 | 0 | 0 | 4（`DataCloneError`，缺口 3） |

     第九波时的代价：带预留的内存超过内存池收的上限（64 MiB），退出后进不了池子，每个进程新建一块、等垃圾回收；`^40-` 里盒内
     curl/git 一步的中位数 12.3 → 14.3 s（见“FFmpeg”）；rg、fd 这类多线程的短命进程连跑时这种内存越积越多，又会卡死（`^77-`
     卡死：1578a8d 0/8、6a37ec1 0/5、5dc04dd 1/2、47b3796 4/9）。
   - **Worker 复用时一并改的（0792e7a；只在有预留的平台上生效，Chromium、Firefox、Node 的行为与复制量不变）**：
     - 预留过的大内存回池子：任何映像拿到比池子按整块收的上限（64 MiB）还大的内存——上一个有预留的进程留下的——都把多出来的
       当预留（`Kernel.setImage` 里 `Mm.reserve(0)`），按交出过的部分算脏，用完回池子；可能开线程的映像（导入
       `__wasm_thread_spawn`：rg、fd、git、python3 等）取内存时先挑大的，别的先挑不大的。
     - fork 只复制父进程写过的部分（`Mm.dirtyBytes`），上一个主人留下、复制没盖到的再清掉。中间版本曾让可能开线程的映像在 exec
       时就拿预留：git 及其子进程每个约 300 MiB，fork 又整块复制，Node 里那一步 478 次 fork 有 269 次是大内存、复制合计约 40 s；
       WebKit 上盒内 curl/git 一步从 11.5 s 变成 19–34 s，保守配置（`shareHeld: false`）干脆用尽页面内存（6 遍一遍也没过）。
     - 工作站对照（WebKit；基线是复用之前的 e02b5fe，轮流跑）：`^77-`（rg、fd）连跑的卡死基线 1/10（上一轮 4/9），默认复用 0/10，
       各步合计中位数 3.0 s；Node 上模拟 20 轮 rg、fd，新长出的 256 MiB 内存从 40 块降到 4 块（关掉复用 7 块）。`^40-` 各步合计
       中位数基线 33.8 s → 25.9 s（e7bce88，6 遍里 5 遍干净；盒内 curl/git 一步 9.6–11.1 s 对基线 11.8–12.7 s，经网关的一步
       8.7–10.8 s 对 15.2–16.8 s），没干净的 1 遍是门户流 `DataCloneError` 加 SSE 超时，没有崩溃，记为内存吃紧（缺口 3）。
     - 默认策略：WebKit 用默认的 Worker 复用（`kernel/worker.web.ts` 的平台不设 `workerReuse`）。保守配置在 WebKit 上不可用（会
       用尽页面内存），只留作诊断开关；关掉复用的对照（00eb2bc 上 `^40-` 8 遍）崩 1 次（就是下面那一处）、卡 1 次。以后若默认
       配置的崩溃不多于关掉复用，删掉 `shareHeld` 及其测试。做法与数字见 [process-start.md](process-start.md) 的“内存池的清零”。
   - **没解决的**：内核增长内存时别的线程的实例正在建或拆的竞态（崩溃的那一处仍在：复用之后旧实例挂在旧内存上直到那个堆
     回收它，窗口可能更长；最近一轮整套里没有出现），以及多线程进程超出预留后的增长（卡死）。真正的 Safari 没有测。
3. **WebKit：一页能同时持有的共享 WebAssembly 内存按最大值算总额**（约 32–60 GiB 的地址空间预留）：最大值 4 GiB 的 15 个，2 GiB（所有程序和 Node 原生库的默认）23 个，1 GiB 38 个，256 MiB 130 个，64 MiB 约 500 个；Chromium 不论大小 124 个，Firefox 约 1000 个。内存池留着的空闲内存（≤ 8 个）也占额度。一页里第二个 box 的 `git clone` 因此报 `Out of memory`（出站网络那一步，修改前单独跑也复现：第一个 box 的池里留着内存，第二个 box 的 2 GiB 分配被拒，等 2 秒 GC 也没有腾出来）。现在分配被拒时内核把最大值逐次减半再试（见上表），这一步拿到 1 GiB 或 512 MiB 的内存照常通过。没做的：空闲的 box 不会把池里的内存让给别的 box（GC 之前一直占额度）；Node 原生库的内存（2 GiB，在进程 Worker 里建）没有改，这一轮的 Node 步骤里没有碰到。合并后的复测补充两点。（1）Node 原生库的内存确实会碰到：WebKit 一个页面跑完全部 97 步试了两次（96/97、90/97），失败都在后段的 Node 步骤，原生库实例化时报 `RangeError: Out of memory`，以及随后的 TLS、npm、Vite 步骤；分组跑（每组一个新页面）没有碰到。可做的是把原生库声明的上限从 2 GiB 降到几百 MiB（要重编原生库，zstd 的极端参数会受限）。（2）减半重试让一个页面能把额度用到只剩几十 MiB，而普通的 ArrayBuffer 也从同一份额度里分：整组跑 8 遍里有 1 遍，在两个 box 的步骤之后 Portal 的大下载失败，内核的 `write` 里 `slice` 抛错，Service Worker 报 `DataCloneError: Failed to deserialize value`。之后单跑“两个 box 的步骤加 Portal 的步骤”，带减半重试 20 遍全过，不带的对照 20 遍全过；整组的对照 6 遍里有 1 遍报了原来的 `cannot exec … Out of memory`。所以减半重试保留；但额度见底时的表现从“新进程起不来”变成了“可能连带别的分配失败”，要根治得让空闲的内存池和别的 box 让出内存。第八波收尾的一轮，整组 11 遍里又有 1 遍：同一步（两个 box 的步骤之后 Portal 的大下载）页面读流时报 `H5BoxError: Out of memory`，Service Worker 的 `respondWith` 随后报 `RangeError: Out of memory`，SSE 与页面里的 WebSocket 垫片两步跟着失败。

   合并到 0792e7a 这一批里的观察（WebKit，工作站）：
   - **Worker 复用开着时偶有内存吃紧**：整套回归 7ff9a5b 里 `^40-` 一组 7 步加控制台检查失败——内核 `read` 里套接字缓冲区的 `take()` 分配失败（控制台报 `kernel bug in read`）、`ENOEXEC: Out of memory`、`DataCloneError`、预览流失败；`12-worker-reuse` 的 600 个进程一步 `ENOMEM: cannot allocate memory for a new process`。都没有页面崩溃与卡死。同一轮 Firefox 的 `12-worker-reuse` 另跑 3 遍全过（被拖住的内存最多 13–14 块，没有 `ENOMEM`）。之后 WebKit 的 `^40-` 单独连跑对照：默认复用 6/6 干净，各步合计中位数 26.5 s（25.8–27.7）；关掉复用 6/6 干净，27.2 s（25.8–30.2）。整套那一遍里这一组的 8 步失败没有再出现，记为偶发，WebKit 的默认仍是默认复用；下一轮整套（5cb8b92）里这一组 13 步全过，只剩 `12-worker-reuse` 那一步 `ENOMEM`。推断：一个页面跑完前面许多组之后，复用让 Worker 的堆拖住旧内存更久（见 [process-start.md](process-start.md) 的“复用的 Worker 的堆会积累什么”），在按最大值算额度的 WebKit 上更容易见底；`12-worker-reuse` 的 `ENOMEM` 没有单独对照。
   - **“映射内存到上限”之后页面一时缺内存**：资源上限一组（`^85-`）里那一步之后，Python 分配到 `MemoryError` 的一步里内核用 `DecompressionStream` 解压镜像块时抛错（`Out of memory`），读文件得到 `EIO`（4 遍里 3 遍）。测试把 Python 耗尽内存的一步挪到那一步之前（f26458b，之后 WebKit 4 遍全过），产品代码没改。建议以后：解压镜像块时的 `Out of memory` 报成 `ENOMEM`，或者重试一次。
4. **Firefox：frame 模式下的调用和终端输出慢**：frame 在另一个进程里，跨进程的 MessagePort 往返约 0.26 ms（Chromium 0.11 ms），`seq 1 50000` 的终端输出 4.2 s（页面里 1.4 s）。功能正常。
5. **Node 运行时在 WebKit 里，程序的帧没有文件**：错误输出、`Error.captureStackTrace`、`prepareStackTrace` 的 CallSite 在 Firefox、WebKit 里已与 V8 同形（第七波，见 Node.js 一节的“与 V8 相容的调用栈”；原先只打出一串帧，看不到消息，napi-rs 的包加载 `node:wasi` 时还多打实验特性警告）。剩下的：JavaScriptCore 里程序自己的代码（CommonJS、ES 模块、vm 脚本）从字符串编出，帧只有函数名，位置是 `<anonymous>`，未捕获的错误没有出错的源码行，depd、callsites、源码映射、测试框架找不到文件，`new Function` 里相对路径的 `import()` 找不到模块，Node 只对用户代码打的弃用警告（`url.parse()` 等）对依赖也打；让它们从 URL 加载能补上，但每次 require 都要经页面主线程往返（见上表），没有做。程序代码里的尾调用照样被消除；被程序接住的引擎错误直接读 `e.stack` 是 JavaScriptCore 的格式。
6. **出站网络没有反压**：Firefox、WebKit 没有 `WebSocketStream`，Wisp 客户端退回普通 WebSocket，box 读得慢时暂存不设上限（原有的说明，见出站网络一节）。
7. **WebKit：同一脚本同时启动的几个 Worker，只有第一个经过 SW**（上表）。Portal 文档里成批启动同一脚本的 Worker（Worker 池）时，后面几个的请求不经 Portal、直接到宿主的服务器。没有修：SW 看不到这些 Worker，页面里能做的只是让它们的地址各不相同（比如加查询串），那会改变应用看到的 `location` 与模块的身份，没做。
8. **WebKit 的 WebCodecs**：AV1 编码器让网页进程崩溃，VP9 的编码和解码、FFmpeg 编的 H.264 的解码画面不对，带 B 帧的 H.264 解出的时间戳不对，`AudioData` 不收共享内存（已绕过）；画面不对的原因没查清。Firefox 的解码输出是 BGRX。细节与复现见 [WebCodecs 设备](#webcodecs-设备) 和 `tests/e2e/browser-quirks.mjs`。
9. **Firefox：内容进程偶发崩溃（已缓解；Firefox 里的原因没查清）**。Playwright 报 `Target crashed` 或 `Page crashed`，宿主内核日志每次都是同一处：`DOM Worker … segfault at 8 … libxul.so`，库内偏移 0x371DB30。与机器负载相关：3 个核、负载 5–10 时 `run.mjs` 自己的 36 步每遍有两到五成会崩，机器空闲时几十遍不崩；第六波的代码同样会崩，关掉内核空转、换回上一轮的 Service Worker 或 `waitAsync` 探测、去掉 VideoFrame 探测都照样崩，所以不是哪一处改动引起的。出在两种时候：进程频繁起止（“连续 400 个进程”一步最多，其次是“API: kill a running process”），和关掉一个 box 之后。对照都是两棵树在同一组核上轮流跑、其余相同（Firefox，3 个核，一次一个容器；“崩”指那一遍内容进程崩溃）：①保留被结束的 Worker 的引用 30 秒：16 遍里崩 6 遍，对不保留的 4 遍，没用。②进程退出 100 ms 之后才结束它的 Worker：“连续 400 个进程”一步从 46 遍里 8 遍降到 0 遍，但关 box 之后的那种还在（46 遍里 3 遍）。③临死的线程先空转 50 ms 再睡下：12 遍里 6 遍没过，对 11 遍里 5 遍，没用，所以不是“结束的那一刻 Worker 正要入睡”。④在②之上加有序关停：**30 遍里崩 10 遍降到 30 遍里 0 遍**。有序关停指关 box 时先让内核结束它的进程和进程的 Worker，300 ms 之后才结束内核自己的 Worker；原来浏览器里 `shutdown()` 直接结束内核的 Worker，它的子 Worker 连同还没结束干净的一起由浏览器拆。现在的代码就是④：`kernel/worker.web.ts` 的 `TERMINATE_DELAY_MS`、`api/link.ts` 的 `SHUTDOWN_GRACE_MS`，`box.shutdown()` 因此返回 Promise，在 box 的 Worker 都结束之后完成。WebKit、Chromium 里没有变差（工作站，3 个核，WebKit 两棵树轮流）：盒内 curl/git 所在的一组，改之前 6 遍里 2 遍全过（3 遍各有一到三步失败，1 遍卡死），改之后 6 遍全过（样本小，只当作没有变差）；`run.mjs` 自己的 36 步两边各 3 遍全过；Chromium 一个页面跑完 130 步，只有 sysmisc 的时钟检查一步没过（缺口 10，那棵树里还没有它的修复）。没做到的：最小复现没做出来：照内核的做法在页面里起止 Worker 的三个版本（只有 JS、带 WebAssembly 的调用栈、共享模块与共享内存并按内核的节奏），Firefox 里共结束约 96,400 个 Worker 没有崩过，这几个探测也就没有留在 `browser-quirks.mjs` 里；页面在进程退出后的 100 ms 之内被关掉或跳走时，还没结束的 Worker 由浏览器拆，这条路没有单独的对照数据（④的 30 遍里页面重载、跳转各有几次，没有崩）；不是 Playwright 的构建、不在容器里时是否出现不知道。
10. **clock_settime 之后进程读到的时间比刚设的早（已修）**。各 Worker 的宿主时钟（`performance.timeOrigin + performance.now()`）各按自己的精度取整、带各自的抖动，一个 Worker 写下读数、另一个一看到就读自己的，可能早一个精度单位（`browser-quirks.mjs`：Chromium 5 µs，Firefox、WebKit 20 µs；原来记的“差不到 1 毫秒”是 `Date.now()` 与它的差，见上表）。`clock_settime` 由内核按自己的时钟算偏移，进程随即读时钟，`sysmisc` 设的是整秒，早一微秒秒数就小一：内核空转让一次调用只要几微秒之后常碰到。现在墙上时钟是门铃页里的 `BoxRealtime`（`shared/channel.ts`）：偏移之外存着最后一次设定的时间，读时取“宿主时钟 + 偏移”与它的较大者；内核、WALI 进程、Node 运行时（原生库与 `node:wasi` 读的墙上时钟）都经它读。两个值是 64 位字、用 Atomics 读写，设定先写下限、后写偏移，读取先读偏移、后读下限，并发的读者只可能看到“旧偏移 + 新下限”：往后设时读到刚设的时间，往回设时读到设之前的时钟，都等于读在设定之前或之后；调用返回之后的读者两个新值都看得到（单元测试 `realtime` 注入相差 0.7 ms 的宿主时钟，确定复现原来早一秒的读数）。往回设时下限就是新的较早时间，设定后约一个精度单位内各 Worker 的“宿主时钟 + 偏移”都越过它，它就不起作用了。浏览器步骤 `10-clock` 每次一个新 box 连续跑 `sysmisc`（默认 20 次，`SYSMISC_RUNS` 可调）。各 300 次，修改前 → 后：Chromium（本机）3 → 0，Firefox（工作站）20 → 0，WebKit（工作站）4 → 0，失败都是这一条检查。剩下的：各 Worker 之间那一个精度单位的差没有消除，进程读的时间与内核盖的文件时间仍可能前后差几十微秒（`make` 一类按“现在”比较文件时间的程序在一两个时钟单位内可能误判），测试里没有这样的检查；`Date.now()` 在 Node 运行时里仍是宿主的时间，不随 clock_settime 走。
11. **`waitAsync` 被判成不可信时，Firefox 里内核偶发卡住（已修）**。判成不可信之后内核等门铃改走辅助 Worker（上表第一行），这条路径原是给 WebKit 走的。卡住的原因是 Firefox 结束了内核正等着的辅助 Worker（上表第二行）：强制一律不可信、带诊断的构建在工作站上（两个核）跑 `run.mjs` 自己的 36 步，第一遍就卡在“连续 400 个进程”，卡住时内核开着一次门铃的等待（门铃的值已经变了，117 秒没有回音），进程的请求停在 `request`，Playwright 列出的 Worker 里没有那个辅助 Worker；正常时它在列表里。辅助 Worker 在等时放进集合之后，同样的构建在 Firefox 里跑 3 遍、36 步全过（另跑 4 遍不再卡住）。Firefox 被误判的来路是启动探测 Worker 要经页面主线程：页面主线程忙时探测 Worker 起来就要几秒，原来的 2 秒时限从创建算起，于是超时（上表第一行的数字；在 3 个核上跑 Vite 的两组时 4 遍里 3 遍这样，现象是 `npm run dev` 没有输出）。现在时限从 Worker 起来算起，失败后隔 2、10、30 秒再探，每次的经过记进内核日志。工作站上两个核、两个忙循环、页面主线程每次忙 100 ms 的条件下，每种浏览器连续启动 20 个 box：Chromium、Firefox 各 20 个都是第一次探测就用浏览器自己的（Firefox 的探测 Worker 437–897 ms 才起来），WebKit 20 个都是辅助 Worker。
12. **WebKit：OPFS 的配额**：Playwright 的 WebKit 持久上下文里配额是 1000 MB，而且文件占的用量比它的大小多：`browser-quirks.mjs` 里量到 100 个 100 字节的文件占 100 MiB（每个新文件起步约 1 MiB），一个 37 MiB 的文件占 64 MiB（随增长翻倍），全部删掉之后用量不退（同一个会话里没有退还，之后会不会没查）；Chromium、Firefox 同样的操作分别是 0、37 MiB，删掉即退。推断是按同步访问句柄的容量计费，这是驱动唯一的写入方式。后果：e2e 的外部存储一组实际只写了约 450 MB，用量到了 965 MB（按步骤量的：125 MiB 的稀疏文件 +256、git 的一个小仓库 +72、250 MiB 的大文件加 1000 个小文件 +520），排在后面的“ffmpeg 转大视频”一步在 WebKit 里因此没有空间、跳过（ffmpeg 读写 OPFS 在 WebKit 里由 35 MB 的共用用例覆盖）；大量小文件的目录（git 仓库、`node_modules`）放在 WebKit 的 OPFS 上很快会用完配额。一次 `truncate()` 超过配额（`QuotaExceededError`）之后配额降到 5 MiB，那个配置再也写不进东西。e2e 在 WebKit 里把 OPFS 上的文件限在配额的八分之一、四分之一，几 GiB 的输入改用页面选中的本地文件。可能的对策（没做）：小文件不经同步访问句柄、改用 `createWritable()` 整个写入。真正的 Safari 的配额策略不同（按磁盘比例），没测。
13. **V8：内核增长了多线程进程的内存之后，别的线程的原子操作越界（已修）**。V8 把共享内存的新大小告诉别的线程是懒的：要等它们下一次栈检查（循环头、函数入口）或调出 WebAssembly；在那之前，它们对新增部分的原子读改写（`cmpxchg` 等）按旧大小判越界、陷入（普通读写不会；Node 22 里原子写 4000 次也有 1 次）。h5box 的内存由内核在自己的线程里增长（mmap），拿到地址的线程把它交给别的线程（锁、条件变量、缓冲池），别的线程若一直在 WebAssembly 里没调出，就 SIGSEGV：ffmpeg 带线程时约百次一次（栈停在 `a_cas`、`av_buffer_allocz`），ffmpeg 因此曾在启动时预先增长 256 MiB。修好之后这一预增长在 Chromium、Firefox、Node 里不再需要，第九波从程序里去掉了（验证见“FFmpeg”）；WebKit 里由内核在进程起第一个线程时让内存在映射末尾之后留 256 MiB 代替（缺口 2）。`browser-quirks.mjs` 的复现：Chromium 每 4000 次增长陷入 1 次，Firefox、WebKit 各 8000 次 0 次。修法（上表）的代价落在起线程上：进程起线程时内存若恰好增长，创建它的线程要等新线程的 Worker 跑起来（至多 100 ms）才拿到回应。Python 的 `http.server` 每个请求起一个线程，刚启动时头一个请求因此要 80–90 ms（本机 Chromium，关掉等待时 17–19 ms），第三个起就没有差别；整轮里多线程的步骤（Git、盒内 curl/git、ffmpeg 4 线程、Python 的集成用例）合并前后用时没有可见的变化。可以再省：还没开始跑的线程不必等（它起来时会 `memory.grow(0)`），但内核分不清“没开始”和“在跑自己的代码”，要线程在共享内存里自己标一下，留作以后。
14. **进程连续两次读时钟得到同一个值（已修）**。浏览器把 `performance.now()` 取整（Chromium 5 µs，Firefox、WebKit 20 µs），墙上时钟还要经过一个以毫秒为单位的双精度数（现在的纪元毫秒数下分辨率约四分之一微秒），所以 `clock_gettime` 相邻两次读数常常一样；Linux 的时钟是纳秒级的，相邻读数实际上总不相同，程序默认了这一点。musl 的 `res_mkquery()` 用墙上时钟的纳秒数造 DNS 查询的 ID；BusyBox 的 `nslookup` 一次发 A、AAAA 两个查询，按 ID 认回答：两个查询同一个 ID 时，第二个回答被当成第一个的重复丢掉，重发也一样，最后报 `*** Can't find …: No answer`（musl 自己的 `getaddrinfo` 遇到相同的 ID 会改掉一个，不受影响）。第八波出站 UDP 的步骤在工作站的 Firefox 里 3 遍失败 1 遍，起初当成丢包；让测试的 DNS 服务器记下每个查询的 ID 之后：Firefox 60 次查询里 2 次两个 ID 相同，失败的正是这 2 次。现在 `clock_gettime`（WASI 程序的 `clock_time_get` 也一样）的读数在每个线程里、对每个时钟至少比上一次多 1 纳秒（`src/shared/clock.ts`）；比上一次早 1 毫秒以上是时钟被拨回，照实给。多出来的至多是一个取整单位里读的次数那么多纳秒，宿主时钟一动就被追上，不累积。修改后同一个探针在三种浏览器里各 200 次查询，没有相同的 ID，也没有失败；`sysmisc` 加了一项（两个时钟各连读 2000 次必须严格递增，改之前在 Chromium 里必然失败，Node 宿主的时钟够细、不失败）。剩下的：不同线程、不同进程之间的读数仍可能相同或前后差一个取整单位（缺口 10 末尾）；`gettimeofday` 是微秒级的，相邻读数相同在 Linux 上也常见，没有改。

   现在内核在任何系统调用返回之前，先等这个进程的别的线程都看见了每一次增长（`kernel/sigpoll.ts` 的 `growthSeen`，`Mm.grows` 计数）：在系统调用或本地等待里的线程本来就看得见（回到 WebAssembly 之前要跑运行时的 JavaScript），正在跑用户代码的线程由内核置它的信号字，它在下一个循环头调 `signal_poll`、经 `sig_take` 进内核，这次进来（或它先做的任何调用、进入本地等待）就算看见了；100 ms 还没进来的（没被调度，或还没开始跑）不再等；没有循环头检查的二进制（`--no-signal-poll`）没法叫，只给它 1 ms。单线程进程不多付任何代价；内存每次至少多长八分之一（原来至少 1 MiB），增长次数随之变少。

   这一等让 V8 的另一处常见了：新线程的实例有时以为内存比实际小，它的批量操作（`memory.copy`）和原子操作在那之外越界，要到引擎下一次告诉它大小才好。不预增长的 ffmpeg（当时用 `FFMPEG_RESERVE_MIB=0` 编）在 Node 里每次一个新内核跑一段 4 线程的 VP9 编码再解码：修改前的内核 100 次里 2 次陷入，都在刚起的线程里；只加内核的等待时两组各 20 次里各 6 次，也都在刚起的线程里（`memory.copy`），大概因为创建线程的一方这时常停在系统调用里。新线程实例化之后运行时立即 `memory.grow(0)`（V8 借此把大小告诉所有线程，`runtime/process.ts`）之后，两组各 20 次全过。新实例为什么会以为内存小没有查清：纯 Node 的模仿（预先启动的 Worker 收到内存、实例化、同时另一线程增长）不复现。

   验证：测试程序 `tests/programs/growrace.c`（集成测试 `syscalls` 跑 3 遍）：一个线程每圈在没有循环、没有调用的代码里花几微秒，再看主线程放下的地址、在那里 `cmpxchg`，主线程每轮 mmap 4 MiB（每遍增长约 22 次，最初几次线程还在启动）。Node 里修改前 10 遍 10 遍陷入，修改后 10 遍全过；主线程先 sleep 50 ms 的变体修改前 12 遍全不过、修改后全过。不预增长的 ffmpeg，每次一个新内核跑一段 4 线程的 VP9 编码再解码：修改前 100 次里 2 次陷入（都在刚起的线程里越界），修改后 100 次全过；修改后同一用例预增长与不预增长的 ffmpeg 各 50 次用时 143、144 s。多线程 git 不变慢（Node 里 1000 个文件、50 次提交的用例，修改前后交替各 2 遍：`git status` 298/351 → 239/286 ms，`git gc` 1482/1997 → 2190/1499 ms，在噪声之内）。

15. **WebKit：fetch 网络一组的一步偶发超时（没能定位）**。`^44-` 里 “headers the page adds never enter the box; a handler for every host, and one by host; an allowlist” 一步在 e7bce88 上 WebKit 跑了 2 遍、都超时（同组 7 步里只有它；Firefox 同组 5 步全过）。重建树之后把这一步按各种拆法跑了 18 遍，全过，没能定位；当时那棵树刚被 `^40-`、`^77-` 的多遍对照用过，记为偶发。整套回归 7ff9a5b、5cb8b92、54940d5 里 `^44-` 一组都全过；a182912 那轮这一步又卡满 300 秒超时（同组其它步骤都过），f678d45 那轮一次就过（1537 ms），5ad3112 那轮也过，仍记为偶发。12-01 查到 WebKit 里内核会停在建共享内存的那一句里（缺口 20），这一步卡满 300 秒可能是同一件事，没有证实。
16. **WebKit：宿主时钟在负载下回退（已修）**。82909c7 一轮 WebKit 的 `10-clock` 里 20 个盒有 1 个败在 `sysmisc.c:380`（同一个时钟连读 2,000 次、每次都要比上一次大）。`hostNow()` 原来每次都读 `performance.timeOrigin + performance.now()`；WebKit 的 `timeOrigin` 每读一次现算（上表），线程在它读单调时钟与读墙上时钟之间被换下时，这一次的和偏大、下一次就回退，回退 1 ms 以上的进程的 `clock_gettime` 当作时钟被调回、照实给出（缺口 14 只顶住 1 ms 以内的）。`CLOCK_MONOTONIC` 同样受影响（它也从 `hostNow()` 来）。改成 origin 每 100 ms 读两次取小的（`shared/channel.ts` 的 `hostClock`）：同样的负载下四轮各 8 秒，页面与 Worker 都是 0 次回退，同一时段原来的读法 43 次、最多 24.6 ms；Chromium、Firefox、Node 里 origin 是常数，读数与原来逐位相同，每次少读一个属性。单元测试用“每读一次现算、偶尔晚 20 ms”的假时钟守着（改之前回退 20 ms）。还在的：WebKit 的 origin 跟着宿主的墙上时钟走，宿主对时的时候盒里的时钟（连同 `CLOCK_MONOTONIC`）一起跳——工作站是 WSL，墙上时钟相对单调时钟约每 30 秒被前调 0.7–0.8 秒（40 秒里量到 690 与 802 ms 两次），WebKit 的探测里 origin 也这样前跳；Chromium、Firefox 的 origin 不变，盒里的单调时钟不跳，墙上时钟由内核跟着宿主的设（缺口 17）。
17. **盒里的墙上时钟不跟宿主的走（已修）**。宿主时钟 `performance.timeOrigin + performance.now()` 在 Chromium、Firefox、Node 里从固定的 origin 起只管计数：宿主的墙上时钟被调、被对时、机器休眠之后，它都不知道，盒里的 `date`、文件时间从此落后（或超前）。工作站是 WSL，墙上时钟相对单调时钟约每 30 秒被前调 0.7–0.8 秒，Node 里的一个盒 15 秒后落后 911 ms、45 秒后 1794 ms；机器休眠时 `performance.now()` 停不停因浏览器与系统而异（没测），停的地方盒里的时间就落后休眠的那么久。现在内核拿 `Date.now()` 比着（`BoxRealtime.follow`）：它相对宿主时钟比上次又走开 100 ms 以上时，把盒里的时钟照样往前或往后设这么多，等于一次 `clock_settime`——各 Worker 立刻读到，`date -s` 设过的时钟与宿主保持原来的距离；`Date.now()` 只用来量走开了多少，不当时间用（它与宿主时钟差约 1 ms，上表）。比的时机：内核每次读自己的时钟时（给文件盖时间、`/proc` 等；页面一侧经 API 写的文件也在内），至多每秒一次；进程读时钟不经内核，所以有线程在跑时记账的滴答（`kernel/acct.ts`）也让它比。不另设定时器，空闲的盒不被叫醒；一个不发系统调用、只在进程里读时钟的循环至多晚一秒看到。`CLOCK_MONOTONIC`、uptime 与各种时限不动。100 ms 以内的偏差不跟（宿主慢慢对时的那种，积到 100 ms 才一次设过去；往回设时进程读到时钟回退，同 Linux 上被对时）。WebKit 的宿主时钟自己跟着墙上时钟走（缺口 16），内核比的时候现读 origin，两者不会叠加。改之后同样的量法（工作站，Node 里一个空闲的盒，每 5 秒读一次）：宿主时钟在第 25 秒落后到 687 ms，盒里的时钟 50 秒里与 `Date.now()` 始终相差不到 1 ms。
18. **Chromium：frame 的渲染进程在卷提交时被浏览器结束（绕法已上，没证实已修）**。实测到的（Chromium 153，工作站的容器里，1 次）：frame 模式下
    `sync()` 开始约 0.2 s 后，浏览器的 stderr 是 `Terminating render process for bad Mojo message: Received bad user message: Bad blob
    references in BlobRegistry::Register`，同时 frame 的文档 `Target crashed`、它的 Worker 全部关闭、那个渲染进程从进程表里没了，
    嵌入方页面照常；嵌入方 10 s 后才由探活发现（见“隔离的源”的“frame 没了”）。那时存放处里 `/root` 的卷多了一层、清单没换，
    也就是提交在写完层之后、写清单之前断的：这一段里内核读回刚写的层并 `slice()` 它，那是嵌入方从 IndexedDB 取出、经端口交给
    frame 的 `Blob`（不是内核自己做的）。推断的（读的 Chromium 是 main 分支的源码，不是 153 的；三个不用 h5box 的最小复现共跑了约
    7 万轮都没复现）：浏览器登记一个引用别的 `Blob` 的新 `Blob` 时，要被引用者回答的 UUID 在 Blob 登记表里，不在就当作恶意的
    渲染进程结束它；IndexedDB 给出的 `Blob` 由 IndexedDB 自己的读取器回答 UUID，它在登记表里的那一份是另外异步登记、没人引用时
    撤掉的，回答的 UUID 不一定在表里。绕法（`src/shared/handoff.ts`）：嵌入方给的 `Blob` 一律由交出它的页面另做一个
    （`new Blob([b])`，`File` 另做成同名、同时间的 `File`；按引用、不复制，内容与类型不变）再交给内核，内核只切页面登记过的 `Blob`。
    经过它的入口：卷的存放处的 `get`（`serveStore`）、页面代做的目录的读文件（`serveAccess` 的 `file`：frame 模式、精简 box、
    嵌入方自己写的句柄，句柄给什么 `Blob` 都可能）、`mountImage()`（`boot()` 的 `rootfs`、`snapshot` 与 `clone()` 也走它）、
    `mount()` 的 `files`、`box.display.input()` 放下的文件、`box.display.writeClipboard()` 的 `Blob`。用不用 frame 都这样做
    （不用 frame 时没出过，也说不清不会出）。代价（Chromium 153，本机）：另做一个约 0.14 ms（`File` 约 0.11 ms），之后切片读 64 KiB
    与切原来的一样（各约 0.6–0.9 ms）。不经过它的：浏览器自己给 frame 或页面的 `Blob`（粘贴的图片、从系统拖进来的文件、页面代做
    之外由内核自己 `getFile()` 的目录句柄）在内核所在的进程里拿到，不是 IndexedDB 的；内核自己做的（导出的快照、卷的层）是它自己登记的。
    没定的：frame 模式下引用 IndexedDB 的 `Blob` 的那个新 `Blob` 现在由嵌入方页面登记，浏览器的那项检查要是在那里不过，结束的会是
    嵌入方的页面；改后的对照里没见过（frame 的一半 89 遍），不用 frame 的证据也只是没出过。改前改后的数字低（改前 1/49 与 0/33），
    与绕法相符、不足以证明，见 [testing.md](testing.md)；上游问题没有上报。
19. **Chromium：宿主的墙上时钟被拨之后起的进程 Worker，宿主时钟比内核的快（已修）**。量到的（工作站，Chromium 153，等 WSL 真实的拨动，
    页面与 frame 两种，三轮 10 次拨动；量法与每次的数见 [testing.md](testing.md)“宿主时钟被拨”）：拨动之后起的进程 Worker 里，
    `CLOCK_MONOTONIC` 比 `/proc/uptime`、`CLOCK_REALTIME` 比内核刚给文件盖的时间快整整一次拨动（2412–3120 ms），隔着两次拨动起的快两次之和
    （4889–4890 ms = 2414 + 2476 ms），之后一直如此；拨动之前起的（包括池里预起、拨动之后才跑第一个进程的）与一直在跑的进程不差。frame 模式下
    （内核在 frame 里，进程 Worker 是内核 Worker 的子 Worker）一样。用户看得见的：新进程的 `date` 比内核盖的文件时间晚（宿主的钟往回拨时
    应是早，`make`、`tar` 会报文件时间在将来：推断，没量）；两个进程的 `CLOCK_MONOTONIC` 差几次拨动，谁快看各自的 Worker 何时起；进程交给内核的绝对时刻按内核的钟比：
    timerfd 的 `TFD_TIMER_ABSTIME`（两种时钟）晚这么多到点（300 ms 的要 2715–3420 ms，26 次）。在进程里按自己的钟等的不受影响（读代码：futex 的
    绝对超时、`clock_nanosleep` 的 `TIMER_ABSTIME` 换成本 Worker 的单调时钟等，`sem_timedwait` 换成相对的再交给内核；poll、select、epoll 本是
    相对的）。Node.js 运行时（JS 可执行文件）的墙上时钟、`process.hrtime` 与线程的起点同样从 Worker 自己的 origin 算（读代码，没量）。
    Firefox 155、WebKit 26.6 各一轮（各 4 次拨动，页面与 frame）哪个进程都不差。原因见上表：Worker 的 `performance.timeOrigin` 是它自己的，
    盒里量到的是按 Worker 起来时的墙上时钟算（进程 Worker 一载入就取 `performance`；与上表的“第一次用到时钟那一刻”是不是一回事，没分开量）。
    现在内核随每个映像发它的 `wallAhead()`（`Date.now()` 比它的宿主时钟快多少），进程 Worker 跑映像之前算自己的，两者之差比它上次问过之后
    又变了 50 ms 以上才问内核要它的宿主时钟（`K.host_time`，内核现读 origin）：自己在这次往返之前、之后各读一次，内核读钟在两次之间，差就在
    两端算出的数之间，往返超过 1 ms 时再问、至多三次、取交集，取中间；减去剩下的一半仍差 100 ms 以上，就把自己的宿主时钟移过去
    （`shared/channel.ts` 的 `alignHostClock`、`hostSkew`）。100 ms 与盒里的墙上时钟跟宿主的用同一个界（缺口 17）：Firefox、WebKit（两边都
    现读 origin，它跟着墙上时钟走，缺口 16）不移，Node 的 worker 线程隔着拨动差 0.9 ms 不移，WebKit 晚读到的 origin 也不当作拨动。移的量并进
    每 100 ms 读一次的 origin，读一次时钟不多做事；宿主的钟没被拨过时 wasm 映像不多一次往返，读数与原来逐位相同；差 50–100 ms 的（宿主慢慢对时积下的）
    问一次、记下、不移，之后不再问。每个映像都比一次：拨动正落在内核读数与 Worker 读数之间时，差着的两边可能看着一样，下一个映像比出来。
    Node.js 运行时（JS 可执行文件不经上面这一段）每次起来自己问一次（答得慢时至多三次；Node 下数过：连起三次各 1 次往返，同一个盒里的 wasm 映像 0 次）、把 `host.timeOrigin` 移过去，不看宿主的钟
    拨没拨过：这一次往返的耗时没量，“移过去”也没在真差着的时候跑过。内核 Worker 是参照，不移；页面一侧不按自己的钟给内核时间
    （API 只用 `performance.now()` 量时长），内核晚于页面起也就没有关系（读代码）。精简 box 不用宿主时钟，截止仍是墙上时刻（上表）。
    改之后同样的量法：Chromium 4 次拨动之后起的进程（16 个同时起时至少一半在新起的 Worker 里）108 个读数，内核盖的时间都落在进程盖之前、之后两次
    读的 `CLOCK_REALTIME` 之间或外面不到 0.24 ms，timerfd 300–308 ms；Firefox、WebKit 照旧不差；`10-clock` 的新一步在改之前的树上 2 遍都败、
    改之后都过。代价：读一次时钟、同一个 Worker 接连起进程与改之前一样；没拨过钟时 wasm 映像一次也不问（三种浏览器都数过）；拨过之后 Chromium 里
    每个新 Worker 头一个进程问一次，3.25 → 3.58 ms（数都在 [testing.md](testing.md)）；`process.worker.js` 多 550 字节（gzip 224），
    `kernel.worker.js` 多 168 字节（gzip 90），别的产物不变。还在的：100 ms 以内的差不移（宿主慢慢对时积下的、
    Node 的 0.9 ms）；Node.js 运行时原生库读的 `CLOCK_MONOTONIC` 是 Worker 自己的 `performance.now()`（从 Worker 起来算，不是从盒子起来），
    原来就这样，没有改。没验证的：WebKit 里现读 origin 比原来勤了（每个映像内核与 Worker 各读一次），缺口 16 的负载对照没有重做；
    Worker 问内核的那几次都读到晚了 100 ms 以上的 origin 的话会移错，到它的下一个映像才比回来（推断，没碰上过）；宿主的钟往回拨没量过。
    测试：单元测试 `realtime` 注入起点各不相同的宿主时钟；集成测试让每个映像都去问（起动、线程、fork 与 exec）；`sysmisc`
    加 `kernel-clocks`（进程的两种时钟与内核的 uptime、盖的文件时间相差不到 0.1 s）；浏览器步骤 `10-clock` 的第二步在页面载入之后宿主的钟被拨过时
    （工作站）在演示的 box 里一次起 12 个 `sysmisc kernel-clocks`（池里至多留 8 个空闲的，至少 4 个在新起的 Worker 里），别处跳过。
20. **WebKit：内核建共享内存的那一句有时不回来，这个 box 就停住了（没有改，12-01）**。条件是页面里刚结束过一批进程、开着进程 Worker 的复用、紧接着连着起很多个进程（池里留的内存不够、要新建）：内核线程进了 `new WebAssembly.Memory({ shared: true, … })` 不回来，线程都在等、不占处理器，页面与同页别的 box 照常，这个 box 要重新载入页面才恢复。与缺口 3 的额度不是一回事（最大值限到 64 MiB、40 个都起得来时照卡）。实测的两种情形：先杀 20 个再一次起 40 个，46/162 轮；`99-display-shell-tasks` 页面一步，15 遍里 10 遍。关掉复用 0/55，一个个起 0/20；关复用起进程慢 2.6–4.4 倍（`/bin/true` 1.05 → 4.63 ms／个）。WebKit 里的原因没查到底（上游源码里建内存不成会先同步做一次整堆回收，卡在这条路上是推断），纯 JS 的最小复现没做出来；真 Safari 没有实测（推断一样）。经过、数字与没查清的在 [testing.md](testing.md) 偶发清单 12-01 的一条。

上一轮记的两条已经不成立：Firefox 里 Node 的 worker_threads 起不来（合并前端工程一轮之后两遍都通过，那一轮改了线程间消息的路径；没有单独定位是哪一处改动修好的），WebKit 的 `alarm(1)` 晚到约 0.5 秒（`waitAsync` 的误判所致）。Chromium 的整轮测试曾偶发卡住（旧基线上另一台机器 6 遍里 3 遍、工作站上 1 遍；CPU 空闲，卡点都紧邻 Playwright 的请求拦截 `page.route`/`unroute` 或由它供给的请求），不再用请求拦截之后工作站 10 遍、本机 5 遍没有再出现，原因没有证实；再出现时运行器会报出卡住时的状态。

## Node.js（原型）

一个限时的探索，目的是弄清楚在 box 里提供 Node.js 要花多少功夫、走哪条路，之后又做了一轮兼容性（worker_threads、内存上限、llhttp、ES 模块活绑定、启动）。结论在本节末尾。代码标为实验性：`src/nodejs/`（运行时）、`tools/nodejs/`（构建与 Node 自带测试的运行器），产物 `demo/apps/node.jsexe` 不入库。

### 设计

**做法**：用户的 JavaScript 跑在浏览器自己的引擎上（JIT），就在进程 Worker 里；Node 的内置模块直接用 Node 自己的 JavaScript 部分（发布版源码里的 `lib/`，MIT，不改一行），我们只实现它下面的 `internalBinding()`（`fs`、`tcp_wrap`、`stream_wrap`、`process_wrap`、`timers`……），全部落到 h5box 的内核调用上。这也是 Node 自己的分层：`lib/` 之下本来就是 C++ 绑定和 libuv，这里换成 TypeScript 和内核。

**JavaScript 可执行文件**（`src/kernel/loader.ts`）：首行 `//h5box:jsexe 1` 的文本文件，其余是一个函数体，Worker 用一个参数（启动上下文：通道、门铃、pid、tid、argv、env）调用它（`src/runtime/script.ts`）。函数体之后可以有一行 `//h5box:data`，其后是数据，引擎不解析，作为 `ctx.data` 交给程序。加载器按 inode 缓存源码；这种镜像没有 Wasm 模块，也没有线性内存，内核不为它分配内存（`allocMemory` 返回 null，fork 返回 `ENOSYS`）。`/usr/bin/node` 就是这样一个文件，和其他程序一样在镜像里、第一次 exec 时才按需读出；不跑 node 的 Worker 既不下载也不求值它。`node x.js`、`box.run('/usr/bin/node', …)`、`#!/usr/bin/env node`、shell 里 fork+exec 都走同一条 exec 路径。

**构建**（`tools/nodejs/build.mjs`）：取固定版本的 Node.js 源码包（v26.13.1，当前的 Active LTS，sha256 校验，缓存在 `node_modules/.cache/h5box-nodejs`），把 `lib/` 和 `deps/` 里的 acorn、minimatch、undici 共 431 个内置模块各自包成 `module.exports = function (exports, require, module, process, internalBinding, primordials) {…}`，用 esbuild 降级引擎可能缺的语法（`using` 声明）。运行时的程序（约 370 KiB）之后是数据段：每个内置模块一条“id 长度\n源码”（公共模块的条目头另带它的尾调用的位置，见下文“与 V8 相容的调用栈”），启动时只扫一遍条目头，每个模块是这一个大字符串的切片，第一次 require 时才编译（`src/nodejs/lib.ts`）。原先这些源码是程序里的字符串字面量，4 MB 每次都要被解析一遍。系统常量（errno、信号、open 标志、zlib、http2 的常量）取自构建机上的 Node，要求构建机是 Linux，和 box 一致。产物逐字节可复现：内置模块按 id 的顺序写入（原先按 esbuild 转换完成的先后，每次不同），本机（Node 22.23.4）和工作站容器（Node 22.23.5，路径不同）编出的 `node.jsexe` sha256 相同。少有进程用的大内置模块不进 `node.jsexe`：擦 TypeScript 类型的 amaro（3.7 MB，内含 swc 的 Wasm）单独写成旁边的 `node-amaro.js`（头部带 amaro 与 swc 的许可），镜像放 `/usr/lib/h5box/`，进程第一次擦类型时才读（`lib.ts` 的 `LIB_FILES`），不跑 `.ts` 的 box 不下载它；没有这个文件时跑 `.ts` 报 `ERR_NO_TYPESCRIPT`，同不带 TypeScript 的 Node 构建。

**没有线性内存的进程**：内核调用本来就与 ABI 无关，参数和结果是值（`shared/codec.ts`），字节就是 `Uint8Array`，所以 `read`、`write`、`recvfrom` 等原样可用（`src/nodejs/sys.ts`）。新增的 kcall（`src/kernel/sys/spawn.ts`）都不是 Linux 系统调用；其中只有 `spawn` 另经 WALI 的 `SYS_h5box_spawn` 给 Wasm 程序的
posix_spawn 用（见上文“posix_spawn”），其余 WALI 程序不会导入：

- `spawn`（230）：posix_spawn。JS 进程不能 fork，子进程的描述符表由调用者直接给出（子进程第 i 号描述符 = 父进程的哪一个，或 -1），另有工作目录、进程组（沿用 / 新建 / 加入）、新会话（`detached`）、uid/gid；子进程的信号全部是默认处置、不屏蔽，与 libuv 一致。PATH 查找在运行时里做（execvp 的语义）。请求带 `posix` 时（Wasm 程序的 posix_spawn）
子进程照 fork+exec 的样子起，见上文“posix_spawn”；Node 的请求不带它，行为不变。
- `wait_events`（231）：可取消的 epoll_wait，见下。
- `thread_create`（240）、`thread_kill`（241）：worker_threads，见下。

**事件循环**（`src/nodejs/loop.ts`）：libuv 的各阶段（timers → pending → poll → check → close），Node 的 timers、immediates、nextTick 照它们的约定接在上面（`timers`、`task_queue` 绑定）。空闲时在内核里等事件，**用异步的等待（`ScriptContext.waitAsync`：`Atomics.waitAsync`，或它不可靠的浏览器里的辅助 Worker）而不是 `Atomics.wait`**：同步阻塞会冻住 Worker 自己的事件循环，宿主异步完成的东西就永远完成不了——`WebAssembly.compile/instantiate`（undici 自带的 HTTP 解析器和很多 npm 包都用）和其他宿主异步 API。等待期间如果有代码要做同步调用（例如 WebAssembly 编译完成后的回调写文件），它把通道头的 `CH_CANCEL` 置位、通知内核，wait_events 立即返回已就绪的事件，结果留给事件循环，然后照常发同步调用（`Sys.call`）。新的定时器、immediate、nextTick、要监视的描述符、别的线程发来的消息同样会取消等待。等待超时为 0 时直接同步问一次，省一次宿主任务队列的往返。微任务：JavaScript 没有同步排空微任务队列的办法（Node 在 C++ 里调 V8 的 `PerformMicrotaskCheckpoint`），所以每个阶段之后让出一次宿主任务（浏览器里是 MessageChannel，Node.js 宿主下是它的 `setImmediate`），promise 任务在那时跑，再跑 nextTick 队列，直到两者都空。定时器阶段的两个回调之间也排空：lib 的 `processTimers` 在两个到期定时器之间调 `runNextTicks()`，那里的 `runMicrotasks()` 抛一个私有哨兵退出 `processTimers`（定时器队列完好），`runTimers()` 让出一次宿主任务后以同一个 `now` 接着跑；只在异步 id 栈为空时抛，回调里（绑定同步回调 lib 的 MakeCallback、程序自己调 `process._tickCallback()`）调到的不抛，否则会连回调的调用者一起退掉。immediate 之间还没有：同一检查阶段多个 immediate 之间的 promise 任务推迟到阶段末尾（lib 的 `processImmediate` 找下一个时靠局部变量 `prevImmediate`，退出再进就丢了）。代价是每多一个同时到期的定时器多一次宿主任务，约 5 µs：1 万个同时排上的 `setTimeout(0)`（从排第一个到最后一个回调跑完）在 Chromium 里由 10.9 ms 变成 61.0 ms，Node.js 宿主下由 26.0 ms 变成 69.7 ms（4 核，改前改后交替各 5 轮取中位数）。回调抛出的异常走 Node 自己的 `process._fatalException`，被 `uncaughtException` 接住后同一阶段剩下的定时器和 immediate 照常执行（同 `Environment::RunTimers`、`CheckImmediate`）。信号：运行时用占位处置（非 DFL/IGN）接住要处理的信号，`wait_events` 被 EINTR 打断后 `sig_take` 取出、交给 `process.on('SIGINT')` 等；默认动作（终止、停止）仍由内核执行，所以死循环的 node 照样能被 ^C 杀掉。同步调用遇到 EINTR 先取走信号再重试（SA_RESTART，与 libuv 相同）。子进程退出靠 SIGCHLD + `wait4(WNOHANG)`。异步 `fs.read` 读管道、套接字或终端时先在循环里等它可读（监视一个 dup 出的描述符）再读：libuv 在线程池里阻塞，这里不能阻塞循环。

**流与网络**（`bindings/stream.ts`）：TCP、UNIX socket、管道、TTY 都是 epoll 上的描述符：可读时读，写时先直接写，写不完的在可写时续写，完成后在 pending 阶段回调。运行时自己创建的 socket 是非阻塞的；继承来的 stdio 共享打开文件描述，不改它的标志：只在就绪后读，写则阻塞（POSIX 上 Node 的 stdout/stderr 本来就是同步的）。HTTP 解析器（`bindings/http_parser.ts`）是 llhttp——Node 自己用的解析器——的 WebAssembly 版：Node 自带的 undici 里就有它（base64），运行时从 undici 的源码里取出、每个进程编译一次，粘合层照 `node_http_parser.cc` 写（回调收集起始行和头部、头部大小限制、31 个一批交给 lib/、llhttp 的错误码与原因、`getCurrentBuffer()`）。这份 llhttp 构建没有 chunk 扩展的回调，也没有 `kLenientHeaderValueRelaxed`。`http.createServer` 经 Portal 可达，`http.get`、`fetch()`（Node 自带的 undici）经出站网络可达外部服务器。

**dgram 与 dns**（`bindings/udp.ts`、`cares.ts`）：`udp_wrap` 照 `udp_wrap.cc` 与 libuv 写在内核的数据报套接字上：套接字在第一次需要时建，发送、连接、接收、加入多播组之前没绑定的先绑到任意地址和空闲端口；发送立即完成（box 的 UDP 从不阻塞），多个缓冲合成一个数据报，返回长度加一（同步完成），出错直接返回错误；收到的数据报逐个交给 `onmessage`（每个至多 64 KiB）；选项先做 libuv 的检查（TTL 的范围、地址的写法），再交给内核，box 做不到的（加入不存在的接口、发到 box 外）得到 Linux 的错误，多播与广播只到达 box 里的套接字（见“出站网络”的“box 内的 UDP”）；IPv4 与 IPv6（本机回环）都有。`cares_wrap` 是自己写的 DNS 客户端，走事件循环（每个查询一个 UDP 套接字和一个 timerfd）：照 c-ares 的做法依次问各个服务器（已连接的 UDP 套接字，端口不通就知道），每轮超时加倍（不超过 `maxTimeout`），回答被截断时同一个查询改走 TCP；回答按 `cares_wrap.cc` 对 c-ares 解析结果的处理变成 Node 的结果（A/AAAA 跟着 CNAME 走、TTL 取链上最小，MX、SRV、SOA、CAA 带 `type`，NAPTR 只在 ANY 里带，ANY 的各类带类型的记录、TXT 的分块），错误是 c-ares 的码（`ENOTFOUND`、`ENODATA`、`ETIMEOUT`、`ECONNREFUSED`、`ESERVFAIL`、`EREFUSED`、`EBADNAME`、`ECANCELLED`……）。服务器默认取 `/etc/resolv.conf`（box 的 10.0.2.3），`setServers` 可改，有查询在途时改不了（同 Node）。`dns.lookup`（getaddrinfo）依次查字面地址、`/etc/hosts`、`/etc/resolv.conf` 里的服务器，现在也是异步的；`lookupService` 查 `/etc/hosts` 再反查 PTR。box 的 DNS 服务器对 A 给替身地址，所以 `resolve4` 的结果与 `lookup` 相同、能拿去连接；MX、TXT 等真实记录要给内核配上游解析器（见“出站网络”）。

**worker_threads**（`bindings/worker.ts`、`messaging.ts`、`serdes.ts`；内核侧 `src/kernel/sys/spawn.ts`）：一个 Worker 是 box 进程的一个线程（同样的描述符、工作目录、pid），在自己的 Worker 里从头跑这个运行时。

- 创建：`thread_create(limits)` 由内核起一个线程（`Kernel.spawnScriptThread`，所有信号都屏蔽，由主线程接），返回 `{ tid, fd }`；fd 是一个 eventfd（close-on-exec、非阻塞），线程结束时变为可读，读出结束方式（正常结束或被 `thread_kill` 结束、崩溃、超出堆上限，`src/shared/thread.ts`）。父线程的循环监视它，到时再从共享的控制块读退出码，调 lib/ 的 `onexit`。`terminate()` 是 `thread_kill(tid)`：内核结束那个线程，宿主终止它的 Worker，死循环也停得下来。
- 起步数据：内核调用传不了 MessagePort 和 SharedArrayBuffer，线程之间用“relay”：线程向内核发一条带 transfer 列表的宿主消息，内核核对收件线程属于同一进程后转给它的 Worker（`ScriptContext.post`/`onmessage`，`ProcessWorker` 包装每个进程 Worker）。新线程启动后先等父线程转来的 `ThreadStart`（它的那一端通道、唤醒表、env、execArgv、resourceLimits），再跑 `is_not_main_thread`、`does_not_own_process_state` 两个 switch 和 `internal/main/worker_thread`：`parentPort`、`workerData`、worker 的 stdio、未捕获异常都是 Node 自己的实现。
- 消息（`messaging.ts`）：一个 MessageChannel 是两个环，每个方向一个 SharedArrayBuffer（环可增长，16 KiB 起，环与溢出区都空时最多长到 4 MiB；收件线程阻塞时环放不下的消息进环后面的溢出区，自上次取空起至多 4 MiB）；消息按 V8 的值序列化格式写进收件方的环，所以收件线程即使阻塞在 `Atomics.wait` 里，也能用 `receiveMessageOnPort` 同步取到（synckit、piscina、Node 的模块钩子都这样用）。共享内存带不走的——SharedArrayBuffer、MessagePort、WebAssembly 模块、环与溢出区都放不下的消息——走为这个通道建的宿主 MessagePort（要等收件线程回到事件循环才到，其后的消息等它，这一点与 Node 不同）（第一次需要时建，最迟在一端离开本线程时），两条路的消息按每个方向的序号合并，顺序与发送顺序一致。唤醒：进程的所有线程共享一张唤醒表（SharedArrayBuffer，每线程一个字），环记着收件线程的字，发件方写完就 `Atomics.notify`；循环空闲时同时等内核和这个字。Worker 退出时，父线程先等经宿主的消息到齐（最多 1 秒）再发 `exit`；线程正常退出时关闭它的通道和句柄。BroadcastChannel 的消息经 relay 发给进程的每个线程。线程发完消息随即结束时，内核可能先收到它结束的系统调用、后收到它经 Worker 发出的 relay：照样转交（`kernel/sys/spawn.ts` 的 `relay()`，以前丢掉，等回音的线程就一直等）；新线程从 `thread_create` 起就在唤醒表里，别的线程的广播可能先于它的起动消息到达，它不把那条当起动消息（`bootstrap.ts`，以前因此起不来，以退出码 1 结束），也不收（它还没有通道，同 Node：通道只收建好之后发的）。
- 序列化（`serdes.ts`）：V8 的值序列化格式（第 15 版）的 JavaScript 实现，字节与 V8 一致（单元测试与宿主的 `v8.Serializer` 逐字节比较，并互相读对方的输出）。它同时是 `v8.serialize`/`deserialize`（`serdes` 绑定）、`structuredClone`（带 transfer）和 child_process 的 advanced 序列化（`ipc_serdes` 绑定）。lib/ 的可传递对象（`kTransfer`/`kClone`/`kDeserialize`）、绑定自己的对象（`FileHandle` 作为同一张描述符表里的 fd 传过去）都支持。
- 资源上限：Node.js 宿主下，带 `resourceLimits` 的线程跑在用这些上限新建的宿主 Worker 里，超出时线程单独结束，父线程收到 `ERR_WORKER_OUT_OF_MEMORY`；浏览器里只能报告这些值。
- 差异：不是独立的 V8 isolate 的那些东西做不了（`getHeapSnapshot`、CPU/堆 profile、`v8.getHeapStatistics` 的真实值）；`SHARE_ENV` 当作复制；`trackUnmanagedFds` 不跟踪被 `terminate()` 掉的线程打开的 fd；每个线程是一个完整的运行时（一个 Worker，约 11 MiB 堆），比 Node 的线程重。

**启动与代码缓存**（`src/runtime/script.ts`、`codecache.node.ts`）：每个进程、每个线程在自己的 Worker 里从头启动运行时：解析程序（约 200 K 字符；启动用不到的 9 个绑定模块在数据段里，第一次用到时才经同一个 `compile` 编译，`src/nodejs/lazy.ts`）、编译启动时的 86 个内置模块（约 780 K 字符）、跑 Node 的 bootstrap，每个约 60 ms（各段见 [process-start.md](process-start.md)“盒里 Node.js 的新线程与新进程”）。程序与内置模块只经启动上下文的 `compile` 编译：浏览器里是引擎的 `Function`（Chromium 不给 Worker 的脚本缓存代码，经 URL 加载也不缓存）；Node.js 宿主上是 `vm.Script`，源码照 `new Function` 的样子包好、文件名为空，`toString()`、行列与栈行都相同（帧不是 eval 帧，`getFileName()` 是 `''`）。宿主进程把 V8 的代码留在一个可增长的 SharedArrayBuffer 里，按源码的 SHA-1 取（V8 自己只核对源码长度与版本），交给之后的进程 Worker 原地读；运行时启动完（主脚本跑过）时，Worker 把没取到的编译结果回传，含启动中惰性编译的函数。盒里程序的代码经间接 eval 编译，不进缓存；一个构建至多一条程序加 431 条内置模块，`node -e 0` 留约 1.4 MB，加载过全部公共模块约 2.7 MB，宿主进程至多留 16 MiB（几个构建合计，满了不再收）。

**内存上限**：Wasm 进程的上限是线性内存的最大值，JS 进程的堆和 ArrayBuffer 却在它的 Worker 里，内核看不到。Node.js 宿主下每个进程 Worker 都是带 `resourceLimits` 的 `worker_threads` Worker：`createKernel({ memoryLimitMb })`，默认 2048 MiB（V8 的老生代；ArrayBuffer 不算），0 表示用 V8 的默认值；下限 16 MiB，再小 V8 连快照都反序列化不了，会以致命错误结束整个宿主进程。一个进程超出时宿主报 `ERR_WORKER_OUT_OF_MEMORY`，内核把它当作被 SIGKILL 杀掉的进程（和 Linux 的 OOM killer 一样，shell 里是 137），在它的终端上打印原因；Node 测试的运行器默认给每个进程 1 GiB。浏览器里没有每个 Worker 的上限：Chromium 的每个 Worker 是一个 isolate，有自己的堆上限，但碰到时通常是整个渲染进程（标签页）崩溃，不会只结束那个 Worker；跨源隔离的页面能用 `performance.measureUserAgentSpecificMemory()` 按 Worker 统计内存，但它是异步的、结果要等到下一次 GC，只能事后杀掉超标的进程，挡不住一次分配就吃光内存的程序，所以没有做。

**ES 模块**（`bindings/esm.ts`）：JavaScript 不能从源码造模块记录、再链接到别的记录，所以 `module_wrap` 绑定用 acorn（Node 自带的那份）把每个模块改写成一个生成器函数：参数是依赖的命名空间对象，导出用 getter 登记，序言之后先停一次。整个图链接完、任何模块运行之前，每个模块先跑到这里，于是循环依赖里函数声明已经可用，`let`/`const`/`class` 在暂时性死区里（读它抛 ReferenceError），与 V8 一样；然后按依赖顺序跑完，有顶层 await 的是 async 生成器。导入的名字是活绑定：做一遍作用域分析，把每个引用（嵌套作用域里重新声明的除外）改写成读导出方命名空间的属性。解析、格式判断、CommonJS 互操作、`require(esm)`、`import.meta`、入口都由 Node 自己的 ESM 加载器驱动，和驱动 V8 时一样。差异：CommonJS 的导出名用正则近似 cjs-module-lexer。所有编译的源码里的动态 `import()` 都被改写成 `__h5box_import(引用者, …)`：否则引擎会用宿主自己的加载器解析它——在 Node.js 宿主下那就是宿主的 Node，能 `import('fs')` 拿到宿主的文件系统。

**与宿主隔离**（`src/nodejs/host.ts`）：启动时先取下需要的几样 Web 标准原语（`performance.now`、`crypto.getRandomValues`、`queueMicrotask`、`MessageChannel`、`structuredClone`、`TextEncoder/Decoder`、`URL`、未处理拒绝的通知），然后删掉全局对象上 ECMAScript 以外的所有属性，Node 的 bootstrap 再定义自己的 `process`、`Buffer`、定时器、`console`、`URL`、`fetch`……。Node.js 宿主下（集成测试，每个进程是一个 `worker_threads` Worker）程序看不到宿主的 `process`、`require`、内置模块和文件系统，集成测试检查这一点。

**这不是安全边界**：删掉全局对象挡住的是无意的依赖，挡不住存心的代码。WebAssembly 程序只能调用内核给它的导入，JavaScript 可执行文件却是在 Worker 里以嵌入页面的源的权限运行（Node.js 宿主下是宿主进程的权限），而 box 里任何程序都能写出一个带魔数的文件再执行它，等于跳出 box：能读写这个源的存储、绕过出站网络的策略直接联网。所以内核默认不执行这类文件，`execve` 得到 `EACCES`（和 noexec 挂载一样）；启动时显式给 `jsExecutables: true` 才放行（`boot()`、`createKernel()`；命令行 `h5box --js-executables`；演示页 `?node=1`）。Node.js 宿主上的代码缓存（上文“启动与代码缓存”）由盒里的 node 进程回传、宿主进程留给之后的进程和线程用，可信程度与 JavaScript 可执行文件相同；它只在 `jsExecutables` 打开时才有：宿主把第一个 JavaScript 可执行文件交给某个 Worker 之后，才把缓存给它、收它回传的代码。要让不可信的 JavaScript 在 box 里跑，得让 box 所在的源里没有别的东西可拿，WebContainers 也是这么做的：用 `boot({ frame })` 把 box 放进专用源上的 iframe，见“隔离的源”。

**引擎差异**：Node 测试用的 Node 22（V8 12.4）没有 `Float16Array`，给 primordials 一个占位类；`using` 由构建降级。错误栈在 V8 里经 `Error.prepareStackTrace` 由 Node 自己格式化，SpiderMonkey、JavaScriptCore 里由运行时照 V8 的 API 补上（见下文“与 V8 相容的调用栈”）；CommonJS 模块第一行的列号多了包装函数的长度。V8 里 eval 编出的代码（CommonJS 模块）的 CallSite 没有 `getFileName()`（原生 Node 有），文件名只在 `getScriptNameOrSourceURL()` 里。

### 能做什么

`node script.js`、`-e`、`-p`、`-`、REPL（终端上，带 Node 26 的语法高亮）、`--version`；argv、env、cwd、退出码、`process.exit`、`process.exitCode`、未捕获异常（与 Node 相同的源码行 + 箭头 + 栈）、未处理的 Promise 拒绝；管道与终端上的 stdio；SIGINT/SIGTERM 的默认动作和空闲时的 `process.on('SIGINT')`。内置模块：`fs`（同步、回调、promises、FileHandle、`watch`（内核的 inotify）、`watchFile`）、`path`、`os`、`events`、`util`、`buffer`、`stream`、`string_decoder`、`timers`（含 `timers/promises`）、`url`、`querystring`、`assert`、`readline`、`repl`、CommonJS `require`（node_modules、package.json `main`/`exports`、JSON）、ES 模块（静态与动态 import、活绑定与循环依赖、顶层 await、`import.meta`、包的 `exports` 条件）、`child_process`（`spawn`、`exec`、`execFile`、`spawnSync`、`execSync`，PATH 查找；`fork` 与 JSON 或 advanced 序列化的消息）、`worker_threads`（`Worker`：文件、`eval`、`workerData`、`argv`、`env`、`execArgv`、`resourceLimits`、stdio、`terminate()`、退出码与错误；`MessageChannel`/`MessagePort`：克隆、转移 ArrayBuffer 与 MessagePort、共享 SharedArrayBuffer、`receiveMessageOnPort`；`BroadcastChannel`；线程间 `Atomics.wait`/`notify`）、`v8.serialize`/`deserialize`、`structuredClone`、`net`、`http`（服务器与客户端）、`http2`（客户端与服务器，核心 API 与兼容 API，h2c 与 TLS 上经 ALPN 的 h2，推送、trailers、`respondWithFile`，见下文“HTTP/2（node:http2）”）、`fetch`（HTTP/1.1 与 HTTP/2）、`dgram`、`dns`（`lookup` 与 `resolve*`、`Resolver`、promises 版）、`zlib`（deflate/inflate/gzip 经 pako，Brotli 与 Zstandard 经原生库，见下文“原生库、Brotli 与 Zstandard”）、`crypto`、`tls`、`https`（含会话复用，见下文“TLS、HTTPS 与 crypto”）、`vm`（`runInThisContext`，新上下文用 `with` 近似）、`perf_hooks` 的计时、`wasi`（preview1，见下文“WASI 与 napi-rs 的 Wasm 绑定”）、`TextDecoder` 的全部 WHATWG 编码与 `buffer.transcode`（经宿主的解码器，`bindings/icu.ts`）、`node:test` 能加载。

### 证据

**Node 自己的测试**（`node tools/nodejs/run-node-tests.mjs --areas <领域>`，v26.13.1 的 `test/parallel` 里名字以这些领域开头的全部测试，BusyBox 系统，每个测试一个 node 进程，30 秒超时，Node.js 宿主；通过率不算跳过的）。“之前”是原型（前 12 个领域取自原型的测量，3 路并行；后 6 个领域是本轮开始时用原型的运行时测的），“之后”是本轮结束时（2 路并行，每进程 1 GiB 堆）：

| 领域 | 之前 通过/失败/跳过 | 之前 | 之后 通过/失败/跳过 | 之后 | 之后的主要失败原因 |
|---|---|---|---|---|---|
| path | 16/0/1 | 100% | 16/0/1 | 100% |  |
| events | 8/0/0 | 100% | 8/0/0 | 100% |  |
| url | 13/2/0 | 87% | 13/2/0 | 87% | Windows 路径的校验、一处废弃警告 |
| timers | 52/7/0 | 88% | 52/7/0 | 88% | V8 调试开关（`%` 内建语法、`--expose-gc`）；promise 化定时器在子进程里的输出 |
| buffer | 56/13/3 | 81% | 56/13/3 | 81% | `%` 内建语法（3）；`Buffer()` 废弃警告“调用者在不在 node_modules 里”的判断（3） |
| util | 21/11/2 | 66% | 21/11/2 | 66% | `util.inspect` 看不到 V8 内部（Proxy、Promise 状态）；宿主 V8 的正则（重复命名组）；SIGINT watchdog |
| stream | 204/24/0 | 89% | 205/23/0 | 90% | Brotli（5）；测试文件里的 `using`（宿主 V8，4）；JSStream（3）；`Blob`（2） |
| module | 26/6/4 | 81% | 26/6/4 | 81% | `RegExp.escape`（宿主 V8）；内置模块的实验开关；改过 `Object.prototype` 之后的健壮性 |
| net | 123/35/1 | 78% | 124/34/1 | 78% | 把 socket、server 传给 worker（要可传递的 TCP 句柄，4）；`BlockList`（3）；`--expose-gc`（3）；只存不生效的套接字选项 |
| http | 360/54/2 | 87% | 384/30/2 | 93% | TLS（6）；`--expose-gc`（3）；`%` 内建语法（2）；llhttp 的这份 Wasm 构建没有 chunk 扩展回调和宽松头部值；超时 |
| child-process | 95/16/3 | 86% | 98/13/3 | 88% | fork 传 socket/server（要 SCM_RIGHTS，多为超时，6）；dgram；box 里没有 python3 |
| fs | 225/39/14 | 85% | 226/38/14 | 86% | 替换绑定函数来模拟失败的测试（FileHandle 的错误路径）；`using`（5）；`readdir` 的 `withFileTypes` 细节；`openAsBlob`、`statfs` 字段 |
| worker | 3/137/3 | 2% | 106/34/3 | 76% | V8 内部（堆快照、CPU/堆 profile、`--expose-gc`）；http2 与 JSStream（4）；vm 上下文；async_hooks 不报告句柄；`SHARE_ENV`、`trackUnmanagedFds` |
| zlib | 33/56/0 | 37% | 33/56/0 | 37% | Brotli（19）；`using`（10）；Zstandard（8）；ZIP 归档 API 的实验警告 |
| readline | 21/0/0 | 100% | 21/0/0 | 100% |  |
| dns | 14/18/0 | 44% | 14/18/0 | 44% | dgram（11：Node 的测试用 UDP 假服务器）；`resolve*` 没有 |
| vm | 27/73/0 | 27% | 27/73/0 | 27% | 新上下文只是近似（`with`）；`vm.SourceTextModule`（vm 模块）；对原始值 contextify（“Invalid value used as weak map key”） |
| cluster | 56/22/5 | 72% | 57/21/5 | 73% | 超时（14：传递句柄要 SCM_RIGHTS）；dgram（4） |
| 合计 | 1353/513/38 | 73% | 1487/379/38 | 80% | 1904 个测试 2 路并行约 18 分钟；另有 5 个按 `os.totalmem()` 造几 GB 数据的测试不跑。前 12 个领域：85% → 87% |

这张表是加入 Brotli 之前测的。加入之后重测 zlib：43/46/0（48%），Brotli 的测试全部通过，剩下的是 Zstandard（17）、测试文件里的 `using`（10）和 `--expose-gc`。TLS 那一组的三个领域另测：crypto 57/85（40%）、tls 107/114（48%）、https 51/17（75%），原因见下文“TLS、HTTPS 与 crypto”。

网络补缺一轮（Zstandard、TLS 会话复用、dgram、`dns.resolve*`）前后，同一个运行器（2 路并行、每进程 1 GiB 堆，同一台机器）：zlib 43/46/0（48%）→ 65/24/0（73%），Zstandard 相关的 19 个全部通过（`test-zlib-zstd-*` 9 个，其余是同时测几种编码的），顺带修了 TypedArray 输入按元素而不是按字节切的错（pako 一路也是）；剩下的是 `zlib.zip` 的实验语法（宿主 V8，10）、`--expose-gc`、pako 一路的 `params()`、`rejectGarbageAfterEnd` 与字典的细节。tls 108/113/19（49%）→ 116/105/19（52%），https 52/16/2（76%）→ 57/11/2（84%）：会话相关的多数转绿，仍失败的会话测试多要 OpenSSL 的会话格式或行为细节（`test-tls-ticket`、`test-tls-client-resume` 检查票据内容与事件次数，`test-https-agent-session-eviction` 要 TLS 1.0），其余是 JSStream、PKCS#12、keylog、OCSP。dgram 5/70/4（7%）→ 64/11/4（85%）：剩下的是 cluster 里共享 UDP 句柄（要传递句柄，5）、`BlockList`、`--test-udp-no-try-send`、打开别的类型的 fd。dns 14/18/0（44%）→ 32/0/0（100%）。cluster 57/21/5 → 57/22/4：原先因 dgram 缺失而失败的 4 个（和原先跳过的 1 个）现在跑得起来，卡在 worker 之间传递 UDP 句柄（超时）。

失败里有一类是测试宿主的问题：集成测试和这个运行器跑在 Node 22 上（V8 12.4），它缺 `using`、`RegExp.escape`、重复命名捕获组，Chromium 里没有这些问题（表里的 `SyntaxError: Unexpected identifier` 多半是 `using`）。另一类要 V8 的调试开关（`--allow-natives-syntax`、`--expose-gc`）或 V8 的内部（堆快照、profile、promise hook），JavaScript 里做不到。

**真实程序**（Node.js 宿主；这一轮测的时候 TLS 还没合入，包是在宿主上用 npm 取下后拷进 box 的；box 里的 npm 现在能直接从真实 registry 安装，见下文“TLS、HTTPS 与 crypto”的证据）：

- piscina 4.9（worker 池；worker 里用 `Atomics.wait` 加 `receiveMessageOnPort` 取任务）：16 个数质数的任务，320000 以下 27608 个，0.7 秒。为它补了 `perf_hooks.createHistogram()`。
- tinypool 2.2（vitest 用的池，ES 模块）：通过，0.5 秒。
- synckit 0.12（同步调用 ES 模块 worker：`Atomics.wait` 加 `receiveMessageOnPort`）：通过，两次调用连 worker 启动 0.3 秒。它的预加载路径写在 NODE_OPTIONS 的双引号里，为此照 Node 的规则解析 NODE_OPTIONS。
- terser 5.51：通过，0.4 秒。prettier 3.10（ES 模块、动态加载插件）：通过，0.9 秒。
- Rollup 4.68 的 WebAssembly 版（@rollup/wasm-node）：打包两个模块并摇树，0.5 秒。
- esbuild 0.28 的 WebAssembly 版（esbuild-wasm，Go 编成 Wasm）：命令行从 stdin 转换 TypeScript 0.33 秒；JS API（`transform()`，以服务方式跑在经管道通信的子进程里）0.66 秒。为它把读管道的异步 `fs.read` 改成先在循环里等可读，原来同步阻塞住了整个子进程。
- Vite 8.3（`npm create vite@latest -- --template vanilla` 的项目）：开发服务器、热更新和 `vite build` 都能用，见下文“WASI 与 napi-rs 的 Wasm 绑定”。box 里 `process.arch` 是 `wasm32`，npm 自动装上打包器 rolldown 的 Wasm 绑定 `@rolldown/binding-wasm32-wasi`（napi-rs 生成），它要 `node:wasi`。在演示里对真实 registry 查出、已修的：ES 模块导入没有 `exports` 的包（靠 `main` 或 `index.js`）一律失败，`fs.legacyMainResolve` 原是空桩，已按 node_file.cc 的规则实现。
- create-vite 9.3.4 的模板 react-ts、react、vue-ts、vue、svelte-ts、svelte、vanilla-ts（照文档 `npm create vite@latest app -- --template <模板>`，再 `npm install`）：`npm run dev`、预览里的页面、改组件后的热更新（React 的 Fast Refresh 与 Vue 保留组件状态，Svelte 5 的热更新本来就不保留）、`npm run build`（含模板的类型检查 `tsc -b`、`vue-tsc -b`）、`npm run preview`、svelte-ts 的 `npm run check`（svelte-check）、React 模板 ESLint 变体（`--eslint`，或交互时选 ESLint）的 `npm run lint` 都能用，不改项目的任何文件。构建里两样原生依赖没有 wasm32 的包，由镜像的替身代劳（见下文“原生依赖的替身”）：Vite 8 压缩 CSS 的 lightningcss，react-ts 与 vanilla-ts 模板的 TypeScript 7（Go 写的编译器）。不能用的：React 模板默认的 linter oxlint（只发原生二进制，报错里说明并指向 ESLint）。见下文“前端模板”。
- vitest 5.1（`npm install -D vitest`）：`npx vitest run` 在默认的 forks 池（child_process.fork 与 IPC）和 threads 池里都通过；happy-dom 与 jsdom 环境加 Testing Library 渲染 React 组件、点按钮都通过。为 jsdom 补了两处：它的依赖 `@exodus/bytes` 加载时就要 `new TextDecoder('utf-16le', { fatal: true })`，运行时原来按“没有 ICU 的 Node”构建，这样的 TextDecoder 报 `ERR_NO_ICU`，现在 `internalBinding('icu')` 交给宿主的 TextDecoder（`bindings/icu.ts`，WHATWG 的全部编码，`buffer.transcode`、字符宽度也在这里）；`vm.runInContext('this', 上下文)` 原来给的是宿主的全局对象（jsdom 于是改了真全局的原型链），现在是上下文对象。
- Tailwind CSS 4.3（`@tailwindcss/vite`）：npm 自动选中 `@tailwindcss/oxide-wasm32-wasi`，构建通过（CSS 优化同样经 lightningcss 的替身）。Sass：`sass`（纯 JavaScript）可用；`sass-embedded` 装得上，但它在不认识的平台上退回的纯 JS 版不支持嵌入模式，编译失败，改装 `sass` 即可（Vite 两者都认）。
- Vite 5–7、tsx、tsup（Rollup 4 与 esbuild 的原生包都没有 wasm32 版）：原来要手工 `"overrides": { "rollup": "npm:@rollup/wasm-node@^4", "esbuild": "npm:esbuild-wasm@^0.25" }` 后全新安装（不加时 `npm install` 失败在 esbuild 的 postinstall：`Unsupported platform: linux wasm32 LE`），现在由镜像的替身代劳，照文档即可，见下文“原生依赖的替身”“前端模板”。
- 没试：jest。
- 原型已测过的 npm（含从 box 里的 registry 安装）、Express 5、tsc 照常可用（集成测试与原型的记录）。

**数字**：

- 运行时 4392 KiB，gzip 后 1052 KiB（原型 4357 / 1040 KiB；其中 Node 的 lib/ 约 4150 KiB，最大的是 undici 573 KiB、acorn 151 KiB；运行时约 8800 行 TypeScript）。
- `node -e 0`：Chromium（`node tests/e2e/nodejs-bench.mjs`）第一次 164 ms、之后中位数 72 ms（66–92；原型的测量是约 200 ms 与 92 ms）；Node.js 宿主下 9 次的中位数从 116 ms 降到 76 ms（同一台机器、同一时段先后测原型与现在的运行时）。省下的是解析 4 MB 字符串字面量（lib/ 改成数据段）；剩下的大头是编译 bootstrap 要的约 120 个内置模块，Node.js 宿主下另有宿主为 `.ts` 的 Worker 脚本做类型剥离的开销。
- `require()` 一棵 100 个模块的树：比 `node -e 0` 多 32 ms。CPU 密集脚本：box 里 932 ms，本机原生 Node 796 ms（这次 1.17 倍，机器与别的任务共用；原型测得 0.98 到 1.06 倍）。
- worker 线程：从 `new Worker()` 到 `online`，Chromium 中位数 67 ms（61–89），Node.js 宿主下约 70–85 ms；消息往返（经 parentPort 回显，1000 次的平均）Chromium 282 µs、Node.js 宿主约 315 µs；同步往返（`Atomics.wait` 加 `receiveMessageOnPort`）Chromium 128 µs、Node.js 宿主约 155 µs。每个线程都是一个完整的运行时：Chromium 里一个空闲线程的 JS 堆（GC 后）7.4–8.0 MiB，与一个空闲的 node 进程相同，此外是 Worker 和 isolate 本身的开销；Node 的线程共享进程的很多东西，要轻得多。

### TLS、HTTPS 与 crypto

**选型**：TLS 和大部分密码学用 Mbed TLS 4.1.1（Apache-2.0，与 box 里 curl 用的是同一份固定、校验过的源码包）编成的 WebAssembly 库；Ed25519、X25519 用 @noble/curves，哈希、HMAC、PBKDF2、HKDF、scrypt 用原有的 @noble/hashes（都是 MIT、同步、经过审计）。只用 noble 不行：没有 RSA，也没有 TLS（宽松许可的纯 JS TLS 1.3 实现没有成熟的）。OpenSSL 3 也是 Apache-2.0，与 Node 最接近，但 libcrypto 加 libssl 编成 Wasm 有好几 MB；Mbed TLS 的整个库 377 KiB，PSA Crypto 的 API 是同步的，正合 Node 的同步 API。Mbed TLS 没有 EdDSA、scrypt，这两样才用 noble；没有重复实现：每种原语只有一处。

**结构**：Mbed TLS 在运行时的原生库里（见下文“原生库、Brotli 与 Zstandard”）。`tools/toolchain/node-native/tls.c` 是薄薄一层 C 导出（`nt_*`：PSA 的密钥与运算、RSA 的 PSS 与裸运算、证书链与私钥、记录走内存缓冲的 TLS 连接），`tls-config.h` 是 Mbed TLS 的配置；`bindings/mbedtls.ts` 只有 PSA 的常量、错误文本和第一次用到时的 `psa_crypto_init`。没有原生库时 crypto 只有哈希、HMAC、各种 KDF 和随机数，用到其余的报 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`。熵来自宿主的 `crypto.getRandomValues`。JavaScript 负责全部格式：PEM、DER（PKCS#1、PKCS#8 含加密的 PBES2、SPKI、SEC1、旧式加密 PEM）、JWK、X.509 的字段（`bindings/der.ts`、`keys.ts`、`x509.ts`），按 OpenSSL 的写法输出（名字、日期、指纹、subjectAltName）；运算交给 PSA（`asym.ts`、`crypto.ts`）。

**crypto 绑定**：AES 的 GCM、CCM、CBC、CTR、ECB、CFB、OFB，ChaCha20-Poly1305（流式 update，auth tag，AAD）；RSA 的 PKCS#1 v1.5 与 PSS（任意盐长与 MGF1）签名、OAEP 与 PKCS#1 加解密、`privateEncrypt`/`publicDecrypt`、`RSA_NO_PADDING`；ECDSA（P-256、P-384、P-521、secp256k1，DER 与 IEEE P1363）；Ed25519；ECDH（`createECDH`、`diffieHellman()`）与 X25519；HKDF、scrypt、PBKDF2；RSA、EC、Ed25519、X25519 的密钥生成；KeyObject 的 PEM、DER、JWK、raw 导入导出与 `asymmetricKeyDetails`；`X509Certificate` 与旧式证书对象；WebCrypto `subtle`（Node 的 lib 建在这些 job 上：digest、HMAC、RSA-PSS、RSASSA-PKCS1-v1_5、RSA-OAEP、ECDSA、ECDH、Ed25519、X25519、AES-GCM/CBC/CTR、ChaCha20-Poly1305、HKDF、PBKDF2 的 generate/import/export/sign/verify/encrypt/decrypt/derive）。没有：经典 Diffie-Hellman（`createDiffieHellman`、modp 组）、DSA、Ed448/X448、ML-DSA/ML-KEM、AES-KW 与 OCB、DES 与 3DES（Mbed TLS 4 已删）、PKCS#12（`pfx`）、素数生成与检测、`v8` 层面的 KeyObject 跨线程传递。

**TLS**（`bindings/tls.ts`）：`SecureContext` 收下 CA、证书链、私钥、协议版本、套件与曲线；`TLSWrap` 接管下面的 TCP 或管道句柄（换掉它的 `onread`，Node 的 TLSWrap 也是把自己挂成下层流的监听者）：socket 读到的密文喂给 Mbed TLS，Mbed TLS 产生的记录写回 socket，明文经同一个 `streamBaseState` 交给 TLSSocket；每个连接一份 `mbedtls_ssl_config`（ALPN、验证模式、SNI 都是按连接的）。服务器先自己解析 ClientHello（`parseClientHello`），Node 的 `SNICallback`、`ALPNCallback`、会话回调可以异步选定 context，再交给 Mbed TLS。和 Node 一样，握手时证书照验，结论事后由 `verifyError()` 给出，错误码按 OpenSSL 的名字（`UNABLE_TO_VERIFY_LEAF_SIGNATURE`、`DEPTH_ZERO_SELF_SIGNED_CERT`、`CERT_HAS_EXPIRED`……），主机名由 lib 的 `checkServerIdentity` 检查；握手失败的错误也用 OpenSSL 的 reason 与 `ERR_SSL_*` 码。支持 TLS 1.2 与 1.3、SNI、ALPN、客户端证书、`rejectUnauthorized`、`ca`/`cert`/`key`/`passphrase`、`getPeerCertificate(true)` 的完整链、会话复用（见下）。没有：`exportKeyingMaterial`、重协商、OCSP、PSK、keylog，TLS 1.0/1.1（Mbed TLS 4 没有），以及 JS 流上的 TLS（`JSStream`，例如 `new TLSSocket(duplex)`）。

**会话复用**：客户端：TLS 1.2 在完整握手之后、TLS 1.3 在每收到一张 NewSessionTicket 时，`tls.c` 用 `mbedtls_ssl_get_session` 与 `mbedtls_ssl_session_save` 存下一个可恢复的会话，绑定据此发 `'session'` 事件、给 `getSession()`；`setSession()`（`session` 选项、`https.Agent` 的会话缓存）在握手前用 `mbedtls_ssl_set_session` 交还，`getTLSTicket()` 给票据。服务器：每个 SecureContext 一个 Mbed TLS 的票据模块，密钥来自 Node 的 48 字节票据密钥（名字的前 4 字节作票据密钥名，HMAC 与 AES 两段合成一个 AES-256-GCM 密钥），`setTicketKeys`/`getTicketKeys` 换的就是它（换了之后旧票据作废，同 OpenSSL），`sessionTimeout` 是票据的有效期（到期后 Mbed TLS 自己换一把随机密钥）；TLS 1.3 握手后发两张票据（同 OpenSSL），`secureOptions` 带 `SSL_OP_NO_TICKET` 时不发；有 `newSession`/`resumeSession` 监听时，TLS 1.2 的会话 ID 缓存交给应用（Mbed TLS 的会话缓存回调接到这两个事件上）。是否复用：Mbed TLS 握手结束后不留记录，所以 `nt_conn_handshake` 一步一步地执行握手，没经过服务器的 Certificate（TLS 1.2 从 ServerHello 直接到 ChangeCipherSpec，TLS 1.3 从 EncryptedExtensions 直接到 Finished）就是复用。会话在 Node 的 API 里是一个信封：版本、对端证书链与校验结果，再加 Mbed TLS 保存的会话——复用的握手里没有证书，而 Mbed TLS 保存的 TLS 1.3 会话既不含证书也不含校验结果，`verifyError()`、`getPeerCertificate()` 于是取信封里的。Node 自己的 lib 再给它包一层服务器名（只拿给同一个名字用），格式与 OpenSSL 的 ASN.1 会话不同，两边的会话不能互换。

**握手之后的握手消息**：TLS 1.3 的服务器在握手后发 NewSessionTicket（OpenSSL 和各大站点都发，常与第一个响应在同一段里）。Mbed TLS 分两步处理：碰到它的那次调用返回 `WANT_READ` 并把状态机停在“待处理”，下一次调用（读或写）才处理它，返回 `RECEIVED_NEW_SESSION_TICKET`，这一次什么也没读、什么也没写。在套接字上工作的调用方会发现套接字仍可读而再调一次；这里对端发来的字节已全部在内存缓冲里，没有什么能把调用方带回来，所以 `nt_conn_read` 只要有进展（消耗了输入，或状态机动了）就继续读，`nt_conn_write` 碰到刚处理完的票据就重试。这个库自己的服务器不发票据，所以测试里专门有一组对原生 Node（OpenSSL）服务器的用例。

**ALPN 与 HTTP/2**：客户端提供的协议原样交给 Mbed TLS（服务器按自己的偏好选）。`fetch`（undici）声明 `http/1.1, h2`，同时支持两者、偏好 `h2` 的服务器（原生 Node 的 `allowHTTP1`、各大站点）于是走 HTTP/2，`https.get` 不声明协议、仍是 HTTP/1.1；HTTP/2 本身见下文“HTTP/2（node:http2）”。

**根证书**：用 box 的 CA 证书包 `/etc/ssl/certs/ca-certificates.crt`（`SSL_CERT_FILE` 可改），再加 `NODE_EXTRA_CA_CERTS`；`tls.rootCertificates` 和 `getCACertificates('bundled')` 返回的也是它。不内置 Node 自己的列表，理由：两者同源（Mozilla 的列表，curl 发布的那份就是从它抽出来的）；整个 box 只有一个信任库，curl、git、Python 和 node 看到的一样，在 box 里改一处（比如加公司的 CA）全都生效；运行时不必多带 200 KiB。代价：box 里没有这个文件时只能用 `ca` 或 `NODE_EXTRA_CA_CERTS`，与 curl 相同。

**证据**：`tests/integration/nodejs-tls.test.ts` 把 box 里的结果和本机 Node（OpenSSL）对照：对方加密的、签名的这边解密、验证，反之亦然（AES-GCM/CBC/CTR/ECB/CCM、ChaCha20-Poly1305、RSA PKCS#1/PSS、ECDSA P-256/P-384、Ed25519、加密 PKCS#8、旧式加密 PEM、JWK、ECDH、X25519、HKDF、PBKDF2、scrypt、OAEP）；同一张证书的 `X509Certificate` 字段与旧式对象和 OpenSSL 的逐项相同。HTTPS：`https.get` 与 `fetch` 到盒外的 HTTPS 测试服务器（`http-box.ts` 的 `outsideServers`）对的 CA 通过、错的 CA 得到 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`、错的名字得到 `ERR_TLS_CERT_ALTNAME_INVALID`，16 MiB 上传下载；box 里的 `https.createServer` 被 box 里的 curl（Mbed TLS）、Python（OpenSSL）和 node 客户端带验证访问，流式响应；npm 从 HTTPS registry 安装包（`NODE_EXTRA_CA_CERTS`）；对宿主上原生 Node（OpenSSL）的服务器：握手后带会话票据的保持连接与关闭的连接、1 MiB、握手后隔一会儿才写的请求，以及同时提供 HTTP/2 的服务器。浏览器步骤 `tests/e2e/steps/55-nodejs-tls.mjs` 在 Chromium 里做同样的事（盒外服务器经 Wisp 网关）。单元测试 `tests/unit/nodejs-tls.test.ts`：DER/PEM、密钥格式、证书字段、ClientHello 解析，以及库里两个连接在内存中的 TLS 1.3/1.2 握手。会话复用（`nodejs-tls.test.ts` 的最后一组，以对端 OpenSSL 自己的 `isSessionReused()` 为准）：box 的客户端对本机 Node 的服务器，TLS 1.3（两张票据、两个 `'session'` 事件）与 1.2 的票据，`session` 选项与 `getSession()` 给的会话都能恢复，给别的服务器名的会话不用；`https.Agent` 的第二、三个请求是复用的；本机 Node 的客户端对 box 的服务器，TLS 1.3 与 1.2 的票据，`SSL_OP_NO_TICKET` 时经 `newSession`/`resumeSession` 按会话 ID 恢复，两个 box 服务器共用 `getTicketKeys()` 的密钥时互相认票据、另一个不认；box 对 box 两个版本都复用，`sessionTimeout` 过后不再复用。真实站点（工作站上经网关）：`https.Agent` 对 www.google.com、www.cloudflare.com、www.facebook.com、pypi.org、example.com（TLS 1.3）和 registry.npmjs.org（TLS 1.2）的第二、三个请求都复用了会话，`maxVersion: 'TLSv1.2'` 对 www.google.com 也复用；github.com 两个版本都不复用，本机 Node 对它也一样。

**对真实站点**（手工，不在自动测试里；一台没有 TLS 拦截的机器，box 在 Node 宿主下经 Wisp 网关出网，根证书是镜像里的 Mozilla 列表）：`https.get` 访问 example.com、registry.npmjs.org、pypi.org、github.com、www.google.com、www.cloudflare.com 都校验通过（TLS 1.3，npm registry 是 1.2）；badssl.com 的错主机名、过期、自签、不可信根分别得到 `ERR_TLS_CERT_ALTNAME_INVALID`、`CERT_HAS_EXPIRED`、`DEPTH_ZERO_SELF_SIGNED_CERT`、`SELF_SIGNED_CERT_IN_CHAIN`；`npm install is-number` 约 2 秒，`npm install express`（65 个包）约 4 秒，装出的 Express 应用能响应请求。`fetch` 取回了 example.com、www.cloudflare.com、nodejs.org（Brotli），github.com、www.google.com、wikipedia.org、npm registry、PyPI（gzip）；www.facebook.com 回的是 Zstandard，`fetch` 以“Zstandard is not supported”失败。镜像里的 `npm install`（带 audit）约 2 秒，`npx --yes cowsay` 能下载并运行。上面两条（会话票据、HTTP/2）和 Brotli 都是这次验证发现的：仓库里的测试服务器原先都是 Mbed TLS，不发票据、没有 HTTP/2、不压缩，与真实站点差在这几处，现在各有对原生 Node 服务器的用例。浏览器里的同类检查写成了脚本 `tests/e2e/demo-smoke.mjs`（手工运行）：无头 Chromium 打开一个跑着的演示，普通模式和 frame 模式各一遍，经网关对真实站点跑 curl、wget、node、npm、pip、git，并看 box 里的 Express 服务器出现在页面的预览里；合入前两种模式都通过。

真实 registry：直连后端（信任这个容器出网代理的 CA），`npm install is-number` 2.9 秒，`npm install express`（65 个包）4.8 秒，装好的包能 `require`。

Node 自己的测试（`run-node-tests.mjs --areas crypto,tls,https`，v26.13.1 的 test/parallel，BusyBox 系统，2 路并行，30 秒超时，Node.js 宿主，通过率不算跳过的）：

| 领域 | 通过 | 失败 | 跳过 | 通过率 | 主要失败原因 |
|---|---|---|---|---|---|
| crypto | 57 | 85 | 25 | 40% | `process.versions.openssl` 是 `0.0.0-h5box`，测试于是按 OpenSSL 1.1 的错误文本断言（绑定给的是 OpenSSL 3 的）；C++ 里做的参数校验没做全（约 17）；没实现的：经典 DH（11）、DSA、Ed448/X448、ML-DSA/ML-KEM/SLH-DSA、PKCS#12、素数、3DES；经 worker_threads 传 KeyObject |
| tls | 107 | 114 | 19 | 48% | JS 流上的 TLS（`JSStream`，16；net 道已补上，现状见 [compat/node-net.md](compat/node-net.md)）；会话复用与 ticket；TLS 1.0/1.1 和静态 RSA 套件（Mbed TLS 4 没有）；PKCS#12；keylog、trace、OCSP、PSK；超时（12，其中一些是 HTTP 解析器不把 ClientHello 当作非法请求） |
| https | 51 | 17 | 2 | 75% | `pfx`；会话复用；`--expose-gc` |
| 合计 | 215 | 216 | 46 | 50% | 477 个测试 2 路并行共 5.5 分钟 |

**数字**：

- 体积：`node.jsexe` 从 4,461,796 字节（gzip 后 1,057,790）变为 5,076,204（gzip 后 1,302,535），即多 614 KB（+14%）、gzip 后多 245 KB（+23%）。其中 JavaScript（新绑定与 @noble/curves）约 100 KB、gzip 后 37 KB；其余是原生库（那时只有 Mbed TLS）：385,132 字节（gzip 158 KB），以 base64 嵌入后是 513 KB、gzip 后约 208 KB。不带库构建的运行时只多那 100 KB。
- 库的实例化：第一次用到时约 13 ms（Node.js 宿主）。
- 握手（TLS 1.3、X25519、ECDSA P-256 证书，客户端和服务器在同一个进程里，含 TCP 连接，20 次的中位数）：box 里 12 ms（几次测量 8–13 ms），本机原生 Node 2.0–2.4 ms。
- 会话复用（同上，客户端与服务器在同一进程，20 次的中位数，与本轮的 Node 测试同时跑）：TLS 1.3 完整握手 15.0 ms、复用 10.7 ms（PSK 加 ECDHE，仍做一次密钥交换），TLS 1.2 完整 17.9 ms、复用 3.0 ms；本机原生 Node 依次是 2.7、1.6、1.8、1.0 ms。
- 大块传输（同上，64 MiB）：box 里 41–47 MB/s，原生 Node 474–551 MB/s（它用 AES-NI）。box 里优先 ChaCha20-Poly1305：单线程里 Mbed TLS 的 ChaCha20-Poly1305 约 130–200 MB/s，AES-GCM 52–62 MB/s（开了 GCM 大表；不开时 33–43 MB/s，那时 TLS 只有 14 MB/s）。
- 经出站网络：16 MiB 下载约 2.0 秒、上传约 3.8 秒（Node.js 宿主，直连后端）；Chromium 里经 Wisp 网关下载 1.0 秒、上传 2.2 秒。服务器一侧是另一个 box 里的 BusyBox httpd 和 tlsproxy，它是瓶颈。Chromium 里 npm 从 box 内的 HTTPS registry 安装一个包（含解开 npm 本身）1.8 秒，Node.js 宿主下 1.3 秒。

**限制**：原生库有自己的 WebAssembly 内存，用到 crypto、TLS、Brotli 或 Zstandard 的 node 进程因此各占一个（Chromium 每页约 120 个的额度）；它的内存和 JS 堆一样不受内核限制。会话的票据时间取进程自己的单调钟（`performance.now`），TLS 1.3 的会话存到别的进程里再用时票据年龄不对，服务器可能不接受，于是退回完整握手。算法与错误文本向 OpenSSL 3 看齐，但不是逐字节相同（例如 PSA 的错误只有原因，没有 OpenSSL 的函数名）。

### 原生库、Brotli 与 Zstandard

**原生库**：绑定下面用到的 C 库编成一个 WebAssembly 模块：`tools/toolchain/node-native/`（`native.c` 启动与内存分配，`tls.c` Mbed TLS，`brotli.c` Brotli，`zstd.c` Zstandard，`http2.c` nghttp2，`sqlite.c` SQLite 的回调与 `node:sqlite` 的导出，见 [node-sqlite.md](node-sqlite.md)），`build-node-native.sh` 在工具链镜像里编出 `node-native.wasm`，放 `demo/apps/node-native.wasmlib`（扩展名不是 `.wasm`，测试和 mkrootfs 才不会把它装进 `/usr/bin`）。`tools/nodejs/build.mjs` 找到它就以 base64 放进 `node.jsexe` 数据段的最后一条（`h5box:native`，文件头注明；数据段不经引擎解析，起进程、起线程不为它花时间），找不到照常构建：那样没有 TLS、Brotli、Zstandard 和 HTTP/2，crypto 只剩哈希、KDF 和随机数，用到的地方报 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`。`bindings/native.ts` 是唯一的加载器：进程第一次用到时同步实例化（Worker 里的 `new WebAssembly.Module` 不限大小），之后 crypto、tls、zlib 和 http2 共用这一个实例和它的（共享）内存，拷入拷出（`Lib`）也在这里；库回调绑定（nghttp2 的回调）经模块 `env` 的导入，由绑定登记（`setCallbacks`）。只要一个库、每进程一个实例，是因为 Chromium 每页约 120 个 WebAssembly 内存，全部进程共用。它是链接了 wali-musl 的 WALI 程序，`_start` 只为跑 musl 的初始化，经 `exit()` 返回；它的几个系统调用（malloc 的匿名 mmap、证书有效期要的时钟）由加载器在这块内存上就地实现，不进内核。

**Brotli**：Google 的 brotli 1.2.1（MIT，与 Node v26 自带的同一版本），解码器和编码器都有。`bindings/brotli.ts` 照 `node_zlib.cc` 的 `BrotliDecoderContext`/`BrotliEncoderContext` 实现 `BrotliDecoder`/`BrotliEncoder`：`init(params, writeState, callback, dictionary)`（参数设不上报 `ERR_ZLIB_INITIALIZATION_FAILED`；原始字典）、`write`/`writeSync`（剩下的输入与输出空间写进 `writeState`，异步的在下一个 pending 阶段回调）、`reset`（重放参数；写入进行中时抛错）、`close`（写入进行中时推迟）；错误经 `onerror` 给 Node 的码：`ERR__ERROR_FORMAT_*`（解码器的错误保留到 `reset`）、`ERR_BROTLI_COMPRESSION_FAILED`，`FINISH` 时输入停在流中间是 `Z_BUF_ERROR`。于是 `lib/zlib.js` 的用法都照常：`brotliDecompress*`、`createBrotliDecompress`、`brotliCompress*`、`createBrotliCompress`、`flush()`，以及 undici 对 `Content-Encoding: br` 的用法（`flush`、`finishFlush` 都是 `BROTLI_OPERATION_FLUSH`，到一块解一块）。和 Node 一样一次 write 调一次 `BrotliDecoderDecompressStream`/`BrotliEncoderCompressStream`。`lib/zlib.js` 每当输出缓冲（默认 16 KiB）写满就带着剩下的输入重发这次 write，每次都把输入全拷进库会是平方级的：解码器每次拷入至多 64 KiB，结果不变、内存有界；编码器拿到这次 write 的全部输入，只拷一次（重发时认得出是同一段的剩余），因为它的大小提示、进而参数取自其中（切片会让大输入多出约 15%），这样输出与本机 Node（brotli 1.1.0）的相同。编码器的静态字典索引（约 290 KB 的表）在第一个编码器创建时才算（`BROTLI_STATIC_INIT_LAZY`，约 3 ms），不占库的体积，只解码的进程也不算它。Brotli 用 `-Os` 编：比 `-O3` 小 89 KB，速度测不出差别。库里的流在 `close()` 或对象被回收时释放。

**证据**：`tests/unit/nodejs-brotli.test.ts` 不经 box 驱动绑定：输入在每个位置切成两段、输出一次一个字节，reset，写入中的 close，100 个 1 MiB 的流之后库的内存不长，没有库时构造报错。`tests/integration/nodejs-zlib.test.ts` 在 box 里与本机 Node 互验：本机压缩的 0–11 各质量、窗口 10–24、大窗口、文本模式、空输入、随机数据；3 MiB 的同步、异步和切成任意块（1 字节到 3000 字节）的流式解压，含 undici 的 flush 设置；box 压缩（各质量、窗口、逐次 flush 的流、字典）由本机解压；损坏、截断、带尾随垃圾的数据，错误码、errno、消息与本机逐项相同。`nodejs-tls.test.ts` 对本机 Node（OpenSSL）的 HTTPS 服务器：`fetch` 默认的 Accept-Encoding 拿到 br，指定时拿到 gzip 或不压缩，正文都对；服务器分四次 flush 的 br 流，每一块都在服务器发下一块之前到了 box 里的读者手里。浏览器步骤 `55-nodejs-tls.mjs`：box 里的 HTTPS 服务器发本机压缩的 br 正文，`fetch` 解出，box 再压缩、本机解压。Node 自己的 zlib 测试（89 个）从 33 个通过（37%）变为 43 个（48%），Brotli 的全过；剩下的是 Zstandard（17）、实验的 `zlib.zip`（宿主 V8 不认它的语法，10）、`--expose-gc` 和 pako 那边的细节（`params()`、`Bad dictionary`、写入中的 reset 不报错）。

**数字**：原生库从 385,230 字节（只有 Mbed TLS）变为 824,681：解码器加 164 KB，编码器再加 275 KB。`node.jsexe` 从 5,076,603 字节（gzip -9 后 1,302,717）变为 5,666,048（1,523,354），多 589 KB、gzip 后多 221 KB，其中解码器约 96 KB、编码器约 124 KB（库以 base64 嵌入，gzip 后约是原始字节 gzip 的 1.3 倍）。实例化约 15 ms（原来约 13 ms）。速度（Node.js 宿主）：box 里解压 16 MiB 约 155–230 MB/s，本机 Node 约 480–640 MB/s；直接驱动绑定约 200 对 420 MB/s；压缩在质量 4 约为本机的 0.6–0.75 倍，质量 11 约 0.85 倍。

**Zstandard**：Meta 的 zstd 1.5.7（按 BSD 许可使用，与 Node v26 的 `deps/zstd` 同一版本），压缩与解压都有。`bindings/zstd.ts` 照 `node_zlib.cc` 的 `ZstdCompressContext`/`ZstdDecompressContext` 实现 `ZstdCompress`/`ZstdDecompress`，与 Brotli 共用 `nativezlib.ts` 里的流管道（写入、`writeState`、reset、close、输入只拷一次或分片拷入）：`init(params, pledgedSrcSize, writeState, callback, dictionary, rejectGarbageAfterEnd)`（承诺大小的类型与范围检查，参数设不上报 `ERR_ZSTD_PARAM_SET_FAILED`，字典装不上报 `ERR_ZLIB_DICTIONARY_LOAD_FAILED`）；解压逐帧进行，跳过可跳过帧，最后一帧之后的数据默认忽略、`rejectGarbageAfterEnd` 时报 `ERR_TRAILING_JUNK_AFTER_STREAM_END`，`ZSTD_e_end` 时输入停在帧中间报 `Z_BUF_ERROR`；压缩时一帧以 `ZSTD_e_end` 结束后核对承诺大小（`ZSTD_error_srcSize_wrong`），已经输出了一部分的未完成帧不许 reset（`ERR_ZLIB_INCOMPLETE_FRAME`）；zstd 自己的错误给出它的消息、Node 的 `ZSTD_error_*` 名和错误码。库编的时候不带线程：`nbWorkers`、`jobSize`、`overlapLog` 照收，压缩在调用线程上做（输出与单线程的相同）。fetch 的 `Content-Encoding: zstd`（undici 用 `ZSTD_e_continue`/`ZSTD_e_end` 和 `windowLogMax` 23）因此可用。zstd 的源码直接编进归档（它自己的构建要线程和程序），没有旧格式、没有字典训练器；压缩部分用 `-Os` 加 `ZSTD_NO_INLINE`：115 KB 而不是 `-O2` 的 353 KB，输出相同、速度测不出差别；解压部分（75 KB）用 `-O2`。

**证据（Zstandard）**：`tests/unit/nodejs-zstd.test.ts` 不经 box 驱动绑定：本机 Node 压缩的数据在每个位置切成两段、输出一次一个字节地解出，压缩结果与本机逐字节相同，flush 后未结束的帧在 `ZSTD_e_end` 时报 `Z_BUF_ERROR`，reset 的规则，写入中的 reset 与 close，100 个 1 MiB 的流之后库的内存不长。`tests/integration/nodejs-zlib.test.ts` 在 box 里与本机 Node（22.23，自带 zstd 1.5.7 的 zlib）互验：本机压缩的各级别（-5 到 19）、窗口 10 与 27、长距离匹配、校验和、两帧相连、前置可跳过帧、字典、需要 `windowLogMax` 的宽窗口，3 MiB 的同步、异步与切成任意块的流式解压（含 undici 的设置）；box 压缩的各级别与本机逐字节相同，逐次 flush 的流、字典、承诺大小、`nbWorkers` 由本机解出；损坏、截断、尾随数据、乱数据的错误码、errno 与消息与本机相同（Node 26 才有的截断与 `rejectGarbageAfterEnd` 按 Node 26 的代码断言）。`nodejs-tls.test.ts`：对选 zstd 的本机 Node HTTPS 服务器，`fetch` 默认的 Accept-Encoding 拿到 zstd 并解出；分四次 flush 的 zstd 流，每一块都在服务器发下一块之前到了读者手里。真实站点：www.facebook.com 回 zstd，`fetch` 解出完整页面（工作站上经网关）。Node 自己的 zlib 测试（89 个）的变化见“证据”一节后的说明。

**数字（Zstandard 与会话复用）**：原生库从 824,681 字节变为 1,022,262（zstd 解码器 75 KB、编码器 115 KB，TLS 会话复用的导出 8 KB）；以 base64 嵌进 `node.jsexe` 后 gzip 多 105 KB（解码器约 38 KB、编码器约 63 KB）。`node.jsexe` 从 5,702,743 字节（gzip -9 后 1,537,530）变为 5,992,050（1,650,689），连同本轮的 JS（dgram、DNS 客户端、会话、zstd 绑定）和文件头里 zstd 的许可共多 289 KB、gzip 后多 113 KB。速度（Node.js 宿主，16 MiB 文本样的数据）：box 里解压约 350–360 MB/s，本机 Node 约 900–1000 MB/s；压缩（级别 3）box 约 560–620 MB/s，本机约 3200 MB/s。直接驱动绑定（19.5 MB 混合数据）：解压 650–830 对 850–1500 MB/s，级别 1/3/9 压缩为本机的 0.35–0.6 倍，级别 19 与本机相同（都约 0.7 MB/s）。

### HTTP/2（node:http2）

**选型**：nghttp2 1.71.0（MIT，Node v26 自带的是 1.70.0）编进原生库，`internalBinding('http2')` 照 Node 的 `node_http2.cc` 用 TypeScript 写（`bindings/http2.ts`），`lib/` 不改。没走纯 TypeScript 的帧层与 HPACK：Node 的 `lib/internal/http2` 依赖的是 nghttp2 的行为（错误码与 `nghttp2ErrorString`、何时自己发 GOAWAY 或 RST_STREAM、设置的校验、流的状态与窗口），Node 自己的测试按这些断言；自己写要重做 HPACK（静态表、哈夫曼解码）、十种帧、流状态机、流控与这些行为，估计 3000 行以上，再一一对齐。代价是体积：nghttp2 加胶水让原生库大 104 KB（gzip 后 43 KB），`node.jsexe` 从 6,032,065 字节变为 6,202,243（大 170 KB；gzip -9 后 1,639,855 变为 1,704,771，大 65 KB；含绑定的 JS 和文件头里 nghttp2 的许可）；内存在已有的那个库实例里，不多起 Wasm 实例。

**结构**：`tools/toolchain/node-native/http2.c` 是薄胶水（`h2_*`）：会话、提交各种帧、设置与状态的读取；nghttp2 的回调经模块 `env` 的导入（`h2cb_*`）带着会话号回到绑定，帧的字段展开成参数。分配器按会话计数（Node 的 `maxSessionMemory` 要算 nghttp2 占的内存）。`bindings/http2.ts` 是 `Http2Session`、`Http2Stream`（StreamBase：`readStart`/`readStop`/`writeBuffer`/`writev`/`shutdown`）、ping 与 settings、共享的状态数组和常量（隐藏常量 `NGHTTP2_HCAT_*`、`STREAM_OPTION_*` 等照 Node 不可枚举），逐个函数对应 `node_http2.cc`：

- 时序照 Node：`Http2Scope` 在最外层结束时把写排进原生 immediate（`loop.setImmediate`，检查阶段、在 JS 的 immediate 之前，`RunAndClearNativeImmediates` 的次序）；nghttp2 收数据期间不发送、`Close()` 推迟到收完、取消码的 RST_STREAM 排队（`pending_rst_streams_`）、收数据时销毁的流推迟清理。调用 JS 照 MakeCallback：从循环来的（套接字读到数据、写完成）每个回调之后跑 nextTick；JS 调进绑定再触发的回调和原生 immediate 里的是嵌套的，异常交还给调用方（或走未捕获异常）；nghttp2 的回调一律接住异常，不让它穿过 Wasm 栈。
- 会话接管套接字句柄的 `onread`（Node 的 `PushStreamListener`），出错与 EOF 交还给原来的监听者，写经句柄的 `writeBuffer`；TCP 与 TLS（`TLSWrap`）句柄都行。
- 数据少拷：套接字读到的一块拷进库一次，DATA 的正文交给 JS 时是这块读到的数据的视图（同 Node 的切片）；发出的 DATA 不进库：数据源答 `NGHTTP2_DATA_FLAG_NO_COPY`，帧头由 nghttp2 给，正文直接取流的写队列（`OnSendData`）。写请求在数据上了套接字后完成，流控窗口满时就不完成：这就是背压。读暂停的流不放窗口，恢复时才 `consume`。
- 会话销毁时 GOAWAY 发出，nghttp2 的会话在之后的一个原生 immediate 里释放（那时栈上不会有对它的调用），之后的调用照 Node 的结果（流的提交得到 `NGHTTP2_ERR_STREAM_CLOSED`）。
- `respondWithFD`/`respondWithFile` 用的 `internalBinding('stream_pipe')` 只做了“文件进 Http2Stream”这一种：流要数据时（`EmitWantsWrite`）读一块（在原生 immediate 里，Node 在线程池里读），管道与套接字等可读了再读。
- 性能条目：有 `http2` 观察者时会话与流结束发 `Http2Session`/`Http2Stream` 条目（`performance` 绑定的 `setupObservers` 现在记下回调）。
- 为它改的别处：`loop.ts` 加原生 immediate 和“线程池完成”（轮询阶段报告：本地答案的 `getaddrinfo` 也在这里回调，同 libuv）；`stream.ts` 的 connect 回调一律在轮询阶段（套接字可写时，同 libuv；原来立即连上时在 pending 阶段，对端还没 accept）、句柄自己的读状态与 lib 的 `reading` 属性分开（TLS 套接字的 `reading` 是 lib 的访问器，TLS 状态释放后为空）、关闭后 fd 置 -1；`fs` 的 `FileHandle` 记下偏移与长度。

**证据**：`tests/integration/nodejs-http2.test.ts`（Node 宿主，盒外是本机的原生 Node）：盒内客户端对原生服务器的 h2c 与 TLS（ALPN 选 h2，`fetch` 也是，`https.get` 退回 HTTP/1.1）、300 KB 的 POST 回显、一个会话上 50 路并发、16 MiB 响应的背压（盒内暂停读 1 秒期间服务器只写出窗口加套接字缓冲的量，远小于 16 MiB）、trailers、RST_STREAM、服务器推送、GOAWAY（带不透明数据）、settings 与 ping 往返；原生客户端对盒内的 h2c 服务器各 8 MiB 上下行（盒内服务器先暂停读）、30 路并发、trailers、推送、RST_STREAM、GOAWAY，对盒内的 TLS 服务器 ALPN 选 h2、不带 ALPN 的 `https.get` 走 HTTP/1.1；盒内客户端与服务器互连；`@grpc/grpc-js` 1.14.7（夹具 `tests/fixtures/grpc`）的一元、服务器流、客户端流、双向流，盒内既当客户端也当服务器。9 个用例约 12 秒。Node 自己的测试（`run-node-tests.mjs --areas http2`，288 个，2 路并行约 2 分钟）：之前 18/269/1（6%，只有常量与模块加载），之后 264/23/1（92%）；失败的：JS 流上的 HTTP/2（`JSStream`，14）；V8 内部（`--expose-gc`、堆快照，4）；async_hooks 不报告 `HTTP2PING` 资源、`AsyncLocalStorage` 不跟着流的回调（3，含 `test-http2-debug` 跑的子测试）；`respondWithFile` 一个 FIFO（2：运行时的异步 `fs.open` 是同步的，打开 FIFO 等不到同进程里的写者）。connect 的回调改在轮询阶段（同 libuv）之后，同一个运行器上别的领域露出三处与 Linux、libuv 的差别，都已修：对端关闭后的第一次写、回环连接两端的地址在内核（见“进程之间”一节的“与 Linux 核对过的两处 TCP 行为”），`socket.resetAndDestroy()` 在运行时（`reset()` 原来只是普通关闭，现在照 `uv_tcp_close_reset` 先设 SO_LINGER，对端读到 `ECONNRESET`）。修完之后 net 由 128/30/1 变为 134/24/1，http 由 390/24/2 变为 393/21/2，dns、tls、https 与之前相同（116/105/19、57/11/2）。浏览器步骤 `tests/e2e/steps/58-node-http2.mjs`：盒内经 UNIX 套接字（演示页不会预览）的明文与 TLS 往返，4 MiB 上下行、推送、trailers；经 Wisp 网关对盒外原生服务器，`http2.connect` 与 `fetch` 协商到 h2、`https.get` 是 HTTP/1.1；工作站上 Chromium、Firefox、WebKit 都通过（Node 的其他步骤 `50`、`55`、`57`、`60`、`65` 三种浏览器也照旧通过）。对真实站点（`tests/e2e/demo-smoke.mjs` 的 `http2Sites`，工作站上 Chromium 经网关，真实的证书链）：www.google.com、www.cloudflare.com、nghttp2.org 的 `http2.connect` 与 `fetch` 都协商到 h2（`fetch` 的连接经 undici 的诊断通道看 ALPN）。`tests/unit/nodejs-http2.test.ts`：常量（含隐藏的）、打包的 SETTINGS、nghttp2 的错误文本与本机 Node 相同。

**数字**（`tests/e2e/node-http2-bench.mjs`：盒内一个 node 进程里服务器与客户端，UNIX 套接字；200 个小 GET 依次发、一个 32 MiB 的响应；工作站，两个核，三遍的中间值）：

| | HTTP/1.1 | HTTP/2（h2c） | HTTPS/1.1 | HTTP/2 over TLS |
|---|---|---|---|---|
| Chromium | 0.39 ms、140 MB/s | 0.33 ms、137 MB/s | 0.39 ms、61 MB/s | 0.32 ms、63 MB/s |
| Firefox | 0.75 ms、152 MB/s | 0.78 ms、81 MB/s | 0.72 ms、64 MB/s | 0.79 ms、45 MB/s |
| WebKit | 1.49 ms、152 MB/s | 1.11 ms、75 MB/s | 0.83 ms、65 MB/s | 0.75 ms、46 MB/s |
| Node.js 宿主 | 0.66 ms、119 MB/s | 0.68 ms、106 MB/s | 0.68 ms、58 MB/s | 0.56 ms、52 MB/s |

每请求的耗时 HTTP/2 与 HTTP/1.1 相当或略少（一个会话上不必等连接）；大响应在 Chromium 和 Node 宿主下相当，在 Firefox、WebKit 里 h2c 约是 HTTP/1.1 的一半、TLS 上少约 30%：HTTP/2 每 16 KiB 一帧，每帧一次进出 JavaScript 回调，每次读到的数据还要拷进库的共享内存，这两种引擎在这几处慢（没再细分）。一个会话在库里约占 22 KB（100 个会话让库的内存长 2.2 MB）。体积见上文“选型”。

**限制**：Portal 对 box 的端口只说明文的 HTTP/1.1，`http2.createServer`（h2c，不认 HTTP/1.1 的请求）的服务器在预览里打不开，TLS 的服务器本来就打不开；要在预览里看，同一个应用另开 `http.createServer`。这一轮不改 Portal。JS 流上的 HTTP/2（套接字不是 StreamBase 句柄时 lib 用的 `JSStream`，例如代理隧道里的流）没有，和 TLS 的同一个缺口。`process.versions` 里没有 `nghttp2`。会话与流对 `maxSessionMemory` 计的自身大小是估计值（Node 用 `sizeof`）。异步上下文（`AsyncLocalStorage`）不跟着流的回调走，async_hooks 不报告 `HTTP2PING` 等资源（运行时的通病）。

### WASI 与 napi-rs 的 Wasm 绑定

**为什么要它**：box 里 `process.arch` 是 `wasm32`，npm 安装 napi-rs 生成的原生包（rolldown、oxc 等）时，从它们的平台包里挑中 `*-wasm32-wasi`：一个按 WASI preview1 编出的 Wasm 模块，加上 napi-rs 的加载器。加载器要 `node:wasi` 的 `WASI`、`@napi-rs/wasm-runtime`（emnapi，用 JavaScript 实现 N-API）、一块共享的 `WebAssembly.Memory`（rolldown 的是 initial 16384 页、maximum 65536 页，即 1 GiB 起、上限 4 GiB 的虚拟空间，用到才占）和 `worker_threads`：每个 Wasm 线程是一个 Worker（包里的 `wasi-worker.mjs`），主线程把 Module 和 Memory 发给它，它自己建一个 `WASI` 再实例化，线程之间靠共享内存上的 `memory.atomic.wait`。Vite 8 的打包、模块转换、依赖扫描都在 rolldown 里，所以这是 Vite 8 能不能跑的关键。

**WASI 绑定**（`src/nodejs/bindings/wasi.ts`；46 个函数本身在 `src/shared/wasi.ts`，与内核直接运行的 WASI 程序共用，这里留的是 uvwasi 的描述符表、路径解析、参数检查与 `WASI` 类，分工见 [wasi.md](wasi.md)）：照 Node 的 `node_wasi.cc` 和它用的 uvwasi（0.0.23）实现 `internalBinding('wasi')` 的 `WASI` 类，`lib/wasi.js` 不改。preview1 的 46 个函数是原型上可枚举的方法（`lib/wasi.js` 用 for-in 逐个 bind），参数检查同 C++ 的慢路径：个数不对、uint32 不是数、64 位值不是 BigInt 都返回 EINVAL，没有内存时抛 `ERR_WASI_NOT_STARTED`，指针越界返回 EOVERFLOW。与 uvwasi 一样，每个实例有自己的描述符表（WASI 描述符 → 本进程的描述符、类型、权限、路径）：stdio 直接指向选项给的描述符（不复制），每个预打开先 realpath 再打开目录；权限按 uvwasi 的表推出并检查（ENOTCAPABLE）。路径照 uvwasi 解析：拼上描述符的映射路径后规范化、确认没出沙箱、换成真实路径，查找标志要求时跟随最后一段的符号链接（最多 32 次），然后以绝对路径交给内核（`openat`、`fstatat`、`mkdirat`、`linkat`……）。`fd_readdir` 也照 uvwasi：每次按路径重新打开目录、跳过 cookie 之前的项，不列 `.` 和 `..`，`d_ino` 为 0；设时间截到整秒（libuv 只给秒）；`fd_fdstat_get` 的 flags 是 `F_GETFL` 的原值。`proc_exit` 结束整个进程（`exit_group`，与 C 的 `exit()` 一样，在 worker 线程里也是），`random_get` 取宿主的随机数（分块，不直接写共享内存）。`poll_oneoff`：只有时钟时在 `Atomics.wait` 里睡，有描述符时用内核的 `poll`（阻塞整个线程，Node 里也是）。与 uvwasi 的差别：有一个描述符就绪就返回（uvwasi 等到所有描述符都就绪或超时）；普通文件立即就绪（uvwasi 在 epoll 上注册失败，整个调用返回 EPERM）；`sock_*` 用在本进程自己的套接字上（uvwasi 只认它自己预开的套接字，Node 不开放这个选项）。没有新增 kcall。

**线程与消息**：加载器在主线程同步编译 12 MB 的模块（Worker 里的 `new WebAssembly.Module` 不限大小）并实例化，emnapi 预先起好 rolldown 配置的线程池；Module 和共享内存经 worker_threads 的消息走宿主端口（`serdes.ts` 的 host-carried 路径），线程起来后各自实例化同一个模块。原有的 worker_threads、消息、`Atomics.wait` 都照常工作；在真实负载下另外查出、已修的缺口：

- 浏览器里 Worker 的全局对象从 `WorkerGlobalScope.prototype` 继承 `self`、`location`、`importScripts` 等，`host.ts` 原先只删全局对象自己的属性，这些还在；`wasi-worker.mjs` 要 `Object.assign(globalThis, { self: globalThis, … })`，在只有 getter 的 `self` 上抛错，Wasm 线程起不来。现在原型链上的这些也删掉（`EventTarget.prototype` 留着：宿主的 MessagePort 继承它），与 Node 一样没有 `self`。
- `cares_wrap.convertIpv6StringToBuffer` 是空桩：`server.listen(port, 'localhost')` 解析出 `::1` 后要用它判断链路本地地址，于是所有监听 localhost 的服务器都失败（Vite 默认如此）。按 `uv_inet_pton` 实现。
- `--eval` 的默认值是空串而不是 `false`：`util.parseArgs()` 靠它的长度判断有没有 `-e`，原先把脚本路径也当成了位置参数（Node 的 wasi 测试因此全部失败）。

**Vite**：`vite`（开发服务器）与 `vite build` 在 Node 宿主的内核里和 Chromium 里都能跑。`box.fetch(5173, …)` 取到页面和转换后的模块，Portal 的 iframe 里页面能显示；`box.writeFile` 改样式表后，内核的 inotify 让 Vite 的监视器看到变化，热更新经 HMR 的 WebSocket（走 Portal 的垫片）推到页面，页面不刷新就更新；改不接受热更新的模块则整页重载。`vite build` 的产物与原生 Node 用同一个 Wasm 绑定得到的逐字节相同。

- **Host 头**：Portal 转给 box 里服务器的请求（Service Worker、`box.fetch`、WebSocket 垫片）一律带 `Host: localhost:<端口>`，不论页面部署在哪个域名下，Vite 的 `server.allowedHosts` 检查都放行（localhost 总是允许的）。垫片的 WebSocket 带页面的 `Origin`，Vite 于是要求 URL 里的令牌，它自己的客户端会带上。经中继公网分享（`box.share`）时，中继把访客的连接原样转进来，`Host` 是公网域名，Vite 回 403、拒绝 HMR 的 WebSocket。没有改 Portal：要改就得在中继的字节流上解析每一个 HTTP 请求并改写，而且服务器生成的绝对 URL 会指向 localhost；和 ngrok 一类隧道一样，由项目配置 `server.allowedHosts`（例如 `['.中继的域名']`），或在 box 的环境里设 Vite 认的 `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=.中继的域名`。演示页带 `?relay=` 时替用户设好：box 的默认环境（`box.env`）加上这个变量，值取中继 URL 的主机名（中继打印给页面的 URL 就在它的公网主机上，即分享的域名；是 IP 地址时不设），终端里启动的 Vite 于是放行访客。没有放进 `box.share()`：分享时服务器早已在跑，环境变量只在进程启动时起作用，而且库不该替某一种开发服务器的约定做主。集成测试里验证了两种 Host 的结果；在工作站上经真实的中继（公网域名设成非 localhost 的 `relay.test`）分享演示页里的 Vite：不配置时 `/` 和 `/@vite/client` 都是 403，设了环境变量后都是 200。（中继在本机测试时的公网域名是 `*.localhost`，Vite 恰好放行，看不出这个问题。）
- **lightningcss**：Vite 8 构建时默认用 lightningcss 压缩 CSS，而它不发 napi-rs 的 Wasm 平台包（它的 Wasm 版是另一个包 `lightningcss-wasm`，API 相同，自带 napi 的 Wasm 运行时）。现在由镜像的替身代劳，模板项目原样 `npm run build` 即可，见下文“原生依赖的替身”；手工的办法仍是安装前在 package.json 里加 `"overrides": { "lightningcss": "npm:lightningcss-wasm@^1.33.0" }`（npm 只在全新安装时应用新的 override），或配置 `build.cssMinify: false`。开发服务器不受影响（默认用 PostCSS）。

**证据**：Node 自己的 wasi 测试（`run-node-tests.mjs --areas wasi`，test/wasi 的 26 个，含线程的 pthread、poll、符号链接与沙箱）全部通过。`tests/integration/nodejs-wasi.test.ts` 用同一个驱动脚本、同样的文件，在原生 Node 和 box 里各跑一遍 Node 的 wasi 程序（读写、stat、readdir、符号链接与越界、参数与 stdin、时钟、poll、退出码、线程），输出与退出码必须一致，另外逐项比对绑定本身的行为（参数检查、错误、导入对象）。`tests/integration/nodejs-vite.test.ts`（夹具见上文“开发与测试”）：`vite build` 与原生 Node 的产物逐字节比对；开发服务器的页面、模块转换、令牌、两种 Host、样式表的热更新和模块的整页重载、停止后端口关闭。浏览器步骤 `tests/e2e/steps/60-vite.mjs`：`npm run dev`，Portal 的 iframe 里显示页面，改样式表后页面不刷新就更新，停止后 Portal 消失，再 `npm run build`。`tests/e2e/demo-smoke.mjs` 对真实 registry 跑 create-vite → 安装 → 开发服务器 → 预览里的页面 → 热更新 → 停止 → 构建（当时用 overrides 换上 lightningcss-wasm，现在用替身）：在工作站上（没有 TLS 拦截，经 Wisp 网关）普通模式和 frame 模式都通过，create-vite 加安装 20 个包 8.7–9.0 秒，从 `npm run dev` 到就绪 0.9 秒，热更新 27–39 ms，换上 lightningcss-wasm 重新安装再构建 4.6 秒。演示页的预览原先在显示的服务器停止后仍停在它的页面上，Vite 的客户端于是不断探问已停止的端口（控制台里一串 502）：现在换到剩下的最新一个 Portal（`demo/main.ts`）。

**数字**（Vite 8.3.8 的模板项目）：

- 开发服务器就绪：Node 宿主下 Vite 自报 1.4–1.8 秒（同一台机器上原生 Node 用同一个 Wasm 绑定 0.35 秒）；Chromium 里 1.4–1.6 秒，从 `npm run dev` 算起 2.4 秒。线程：主线程加 2 个 worker 线程（原生 Node 跑同一个绑定是 13 个系统线程，其中多数是 V8 与 libuv 的）。
- 热更新：从 `box.writeFile` 到页面上的样式变化 50–110 ms（Chromium），到 WebSocket 收到更新 26–51 ms（Node 宿主）。
- `vite build`：Node 宿主 2.0–2.7 秒，Chromium 里 `npm run build` 2.0–2.2 秒；原生 Node 用同一个 Wasm 绑定 0.49 秒。
- 内存：Node 宿主下开发服务器让宿主进程的 RSS 增加约 300 MiB（3 个 Worker，各是一个完整的 Node 运行时，加上 12 MB 模块的编译结果和共享内存里用到的页）；原生 Node 整个进程 140 MiB。

**限制**：每个 Wasm 线程是一个完整的运行时 Worker，比原生的线程重（见上文 worker_threads）；与 Node 一样，每个线程的 `WASI` 实例有自己的描述符表，一个线程打开的 WASI 描述符在别的线程里无效。Chromium 每页约 123 个 WebAssembly 内存：rolldown 的线程共用一块，加上 HTTP 解析器的一块，一个 Vite 进程占 2–3 个。

### 原生依赖的替身

**问题**：有的 npm 包只发原生构建，在 box（linux-wasm32）里失败，而同样的代码另有 Wasm 版（lightningcss 与 lightningcss-wasm、esbuild 与 esbuild-wasm、Rollup 4 与 @rollup/wasm-node），或者它的命令有 JavaScript 的等价物（TypeScript 7 的 `tsc` 是 Go 写的 TypeScript 6 的移植）。失败的方式有三种：加载一个按平台命名、wasm32 没有的包（lightningcss、TypeScript 7）；一个文件加载时按平台挑原生绑定，不认识的平台直接抛错（Rollup 4 的 `dist/native.js`）；按平台找原生可执行文件，不认识就抛错，只认一个环境变量指定的路径（esbuild 的安装脚本与 JS API，`Unsupported platform: linux wasm32 LE`，`ESBUILD_BINARY_PATH`）。后两种没有可替的包名。用户照文档建的项目于是在 box 里装不上或构建失败，而要用户改 package.json（overrides）就不叫开箱可用。

**做法**（`src/nodejs/standins.cjs`，我们自己的代码，不打进运行时）：三张表，各管一种失败，每项说它替谁、装什么、怎么用、不用替身时手工怎么配。第一次用到时，替身找到被替的包的版本，用 box 里的 npm 把同版本的替代品装进用户的缓存目录（`$XDG_CACHE_HOME` 或 `~/.cache`，下的 `h5box/standins/<规格>`，先装进临时目录再改名，几个进程同时装也不冲突，`--prefer-offline` 让 npm 先用自己的缓存），打印一行说明，以后直接用。项目的 package.json、lockfile、配置都不动。镜像带 Node 运行时时，`tools/mkrootfs.mjs` 把这个文件放到 `/usr/lib/h5box/standins.cjs`，再按表生成：

- `PACKAGES`（缺的包）：在 `/usr/lib/node`（Node 的全局文件夹 `$PREFIX/lib/node`，`require()` 在项目的 node_modules 都找不到时最后找这里）为每个名字放一个同名的小包，它的 `index.js` 只是调 `standins.cjs`；替身从调用它的模块往上找被替的包的版本。
- `FILES`（加载时抛错的文件，键是 node_modules 之下的路径，如 `rollup/dist/native.js`）：运行时的 CommonJS 加载器（`bindings/modules.ts` 的 `compileFunctionForCJSLoader`，`require` 和 ES 模块导入 CommonJS 都经过它）编译表里的文件时，把原文包进一个函数照常执行，抛错了才把 `module.exports` 换成替身给的导出（同版本 @rollup/wasm-node 的 `dist/native.js`，五个函数与原生绑定相同）。原文先跑：哪天 Rollup 支持了这个平台，替身就不起作用。ES 模块看到的导出名取自原文（`module.exports.parse = …`），与替身的一致。
- `EXECUTABLES`（可执行文件）：在 `/usr/lib/h5box/bin/<名>` 放一个 node 脚本，并把“变量=路径”写进 `/usr/lib/h5box/standins.json`；每个 Node 进程启动时（`bootstrap.ts`），这里的变量排在进程自己的环境之前，进程有同名变量就用进程的。esbuild 于是在安装脚本里照它自己的规矩把 `bin/esbuild` 和 `lib/main.js` 改成指向这个脚本（`applyManualBinaryPathOverride`），再以 `--version` 校验；没跑安装脚本时（`--ignore-scripts`、`npm i -g` 时 npm 不跑脚本、拷来的 node_modules），JS API 运行时读这个变量。脚本取版本：JS API 以 `--service=<版本>` 启动它，而且要求版本一致，就照这个装；命令行取启动它的那个 esbuild 的版本（父进程的 `/proc/<pid>/cmdline` 里的脚本，全局安装与 npx 的缓存也对），再不行用当前目录往上找到的 esbuild。装好后在本进程里跑 esbuild-wasm 的 `bin/esbuild`，参数原样。
- `standins.json` 同时列出 `FILES` 的路径，运行时在进程里读一次（文件不在就什么也不做）。

**环境变量放在哪一层**：读 `ESBUILD_BINARY_PATH` 的只有 Node 进程（esbuild 的安装脚本、JS API、`bin/esbuild` 都是 JavaScript），所以放在 Node 运行时：它是覆盖全部入口的最小一层。比较过的几层：`/etc/profile` 只管登录 shell，演示页终端里的命令有，`box.run('npm', …)`、`sh -c`、测试里带显式环境的 `kernel.spawn` 都没有；box 的默认环境（`box.env`）在公共 API 层，与镜像无关，盖不到不经 `box.run` 的启动（`kernel.spawn` 的显式环境、`h5box` 命令行）和 `env -i`，镜像不带替身时还会让 esbuild 每次警告 `Ignoring bad configuration`；Node 运行时一层覆盖 `box.run()`、演示页的终端、npm 的生命周期脚本（npm 是 Node 进程，脚本继承它的环境）、Vite 等起的子进程、显式环境与 `env -i`、worker 线程（沿用父线程的环境）。没覆盖的：不是 Node 的程序看不到它（终端里 `echo $ESBUILD_BINARY_PATH` 为空，npm 脚本里有），这对 esbuild 没有影响；进程自己把它设成空串时照用户的意思不管（esbuild 退回按平台找，报 `Unsupported platform`）；镜像里没有 `standins.json`（自定义镜像）时不加。代价是每个 Node 进程启动时多读一个小文件（4 个系统调用）：Node 宿主下 `node -e 0` 改前 101–109 ms、改后 101–111 ms，测不出差别。

| 缺的或失败的 | 替谁 | 用什么 | 怎么用 |
|---|---|---|---|
| `lightningcss-linux-wasm32-gnu`、`-musl`（包） | lightningcss（Vite 8 压缩 CSS、Tailwind 4） | 同版本的 `lightningcss-wasm`（同一份 Rust 代码，它的 Node 入口同步实例化） | 导出原生绑定的四个函数 `transform`、`transformStyleAttribute`、`bundle`、`bundleAsync` |
| `@typescript/typescript-linux-wasm32`（包） | TypeScript 7（Vite 8 的 react-ts、vanilla-ts 模板） | `typescript@~6.0.3`（7.0 由它移植，检查与选项相同） | 包里的 `lib/tsc` 是一个 node 脚本，TypeScript 7 的启动器 spawn 它，它再跑 6.0 的 `bin/tsc` |
| `@oxlint/binding-wasm32-wasi`（包） | oxlint（React 模板默认的 linter） | 没有：oxlint 只发原生二进制 | 抛出说明，指向模板的 ESLint 变体 |
| `rollup/dist/native.js`（文件） | Rollup 4 的原生绑定（Vite 5–7、tsup） | 同版本的 `@rollup/wasm-node`（Rollup 每个版本都发） | 原文抛错后，它的 `dist/native.js` 的导出给原文的模块 |
| `ESBUILD_BINARY_PATH`（可执行文件） | esbuild（Vite 5–7、tsx、tsup、esbuild 本身） | 同版本的 `esbuild-wasm`（esbuild 每个版本都发，同一份 Go 代码） | `/usr/lib/h5box/bin/esbuild` 跑它的 `bin/esbuild`；esbuild-wasm 自己不认这个变量，已用 overrides 换上它的项目照旧 |

**为什么在全局文件夹**：这是 Node 自己给“项目之外的包”的位置，require 本来就找。不能放 `/node_modules`：npm 把离当前目录最近的、有 `package.json` 或 `node_modules` 的上级目录当作项目根，于是在没有 package.json 的目录里 `npm install express` 会装到 `/` 并出错（工作站上对真实 registry 查出）。TypeScript 7 用 `import.meta.resolve` 找它的平台包，而 ES 模块的解析不看全局文件夹，所以运行时补了一条（`bindings/esm.ts`）：ESM 加载器找不到的裸说明符，若 `$PREFIX/lib/node` 里有这个包，就照 require 的解析给出它；项目里的同名包仍然优先，别的找不到的照样 `ERR_MODULE_NOT_FOUND`。这是与原生 Node 有意的一处不同，只在原本要报错时生效。

**取不到时**（离线、registry 不可达、版本不存在）：说明里有哪个包、哪个版本没有 wasm32 的构建、npm 的报错原文，以及手工的办法（要加的 `overrides`，删掉 node_modules 与 lockfile 后重装）。lightningcss 的加载器会吞掉加载错误、改报“找不到 .node 文件”，所以它的替身照样加载，等到调用时才抛出；命令类的替身（tsc、esbuild）打印说明后以 1 退出，esbuild 的 JS API 把它的标准错误原样给用户，随后报自己的错；Rollup 的替身在加载时抛出，原来的错误作为 `cause`。Vite 7 先加载 Rollup，所以离线构建先看到 Rollup 的说明。

**esbuild-wasm 的一个毛病**：它的 `bin/esbuild` 把写 fd 1、2 的 `fs.writeSync` 改成经 `process.stdout`/`stderr` 写；标准输出是文件（重定向，或 `box.run` 的输出）时 Node 为它建的流本身用 `fs.writeSync` 写，流若在改之后才建，就自己调自己，原生 Node 里也一样（`esbuild-wasm --version > 文件` 14 秒后什么也没写、退出码 0）。替身在跑它之前先建好这两个流。

**同类的包**（box 里实测，Node 宿主经直连后端连真实 registry，11-17 复查）：

| 包 | 现状 | 办法 | 工作量 |
|---|---|---|---|
| rolldown、oxc、Tailwind 4 的 oxide | 有 napi-rs 的 `*-wasm32-wasi` 包，npm 自动选中，可用（Tailwind 4.3 的命令行与 `@tailwindcss/vite`） | 不用做 | — |
| lightningcss | 没有 wasm32 平台包，有 lightningcss-wasm | 替身（已做） | — |
| TypeScript 7 | Go 的原生二进制；7.0 没有 Wasm 版，7.1（候选版 `7.1.1-rc`，2026-12-04）起另发实验性的官方 `wasip1` 构建 `@typescript/typescript-wasip1-wasm`（tarball 14.1 MB；`lib/tsc.wasm` 53.6 MB，gzip 后 13.4 MB） | 替身跑 TypeScript 6.0（已做）。官方 Wasm 版经盒内 `node:wasi` 能跑（12-06 实测，[go-wasm.md](go-wasm.md)）：诊断与产物同原生 7.1 一致；Node 宿主上比 TS 6 替身慢 1.31–1.74 倍、宿主多占 368–752 MiB、首次下载大 3.13 倍、没有 `--watch`；Chromium 里同一页连跑第二次起反超（0.69–0.82 倍），原因没查实。暂不换。现替身碰上 7.1 才有的 `target: es2026`、新选项与 `typescript/sync`、`typescript/async` 都失败 | 未估 |
| esbuild（Vite 5–7、tsx、tsup） | 没有 wasm32 的包，安装脚本与 JS API 识别平台时就抛错 | 替身（已做）：`npm install` 照常，命令行、JS API、tsx、tsup、Vite 5、6、7 的开发服务器与构建都可用 | — |
| Rollup 4 的原生绑定（Vite 5–7、tsup） | `dist/native.js` 对不认识的平台直接抛错并建议 `@rollup/wasm-node` | 替身（已做） | — |
| SWC（`@swc/core`）、sass-embedded，以及 oxc、`@node-rs/*`、`@napi-rs/image`、`@parcel/watcher` 等带原生插件的包 | 第十一波起由替身接管（SWC 接到同版本的 `@swc/wasm`，sass-embedded 换成 `sass`），见 [node-addons.md](node-addons.md) 的调研表与各包状态 | 替身（已做） | — |
| oxlint | 1.94 仍只发原生二进制 | 用 ESLint（可用） | 要自己编 wasm32-wasi 的 napi 包，不在本项目范围 |
| Tailwind 3、PostCSS、autoprefixer、postcss-cli | 纯 JavaScript，可用 | 不用做 | — |

**测试**：`tests/integration/nodejs-frontend.test.ts`（替身从 box 里的 registry 安装：构建、第二次走缓存、离线时的报错与 overrides 的写法、oxlint 的说明、没有 package.json 的目录里 npm 照常装在本目录且不动 `/usr/lib/node`；Vite 7 的 react-ts 模板构建与原生 Node 按 overrides 换上 Wasm 版后的产物逐字节相同、开发服务器里 esbuild 转换 TypeScript 并预打包依赖，tsx、tsup，`npm install esbuild` 跑安装脚本后命令行的输出到文件与管道、从别的目录运行，变量的默认值与进程自己的值，离线时 esbuild 与 Rollup 的说明），`nodejs.test.ts`（全局文件夹里的包被 import 与 import.meta.resolve 找到，项目里的同名包优先）。夹具 `vite7-react-ts`、`tsx-tsup`、`standins-bundlers`（box 里的 registry 提供的 esbuild-wasm、@rollup/wasm-node 与 esbuild 本身）。

### 前端模板

create-vite 9.3.4 的模板在 box 里照官方文档用（数字是 Vite 8.3.8 与各模板当时的依赖）：

- **Node 宿主**（`tests/integration/nodejs-frontend.test.ts`，react-ts、vue-ts、svelte-ts 三个模板的夹具，从演示镜像启动；这台 4 核容器与别的任务共用）：`npm run build`（含类型检查，替身从 box 里的 registry 装）react-ts 9.0–10.9 秒、vue-ts 9.7 秒、svelte-ts 加 `npm run check` 14.1 秒，产物与原生 Node 用同样的 Wasm 绑定（rolldown、lightningcss-wasm）构建的逐字节相同；开发服务器就绪 2.1–2.7 秒（svelte 5.6 秒，首次预打包依赖），改组件后 26–80 ms HMR 的 WebSocket 收到 `js-update`（组件接受自己的更新，不整页重载）；`vite preview` 能取到页面和资源；`npx vitest run` forks 5.2–5.4 秒、threads 4.5 秒（含 npx 启动）。
- **Chromium**（浏览器步骤 `65-vite-react`）：react-ts 的 `npm run dev` 2.6–2.7 秒就绪，Portal 里点两次计数器，改 `App.tsx` 后 75–78 ms Fast Refresh 原地更新，计数仍是 2、页面没有重载；`npm run build`（`tsc -b` 与 CSS 压缩，替身从 box 里的 registry 装）8.1 秒。
- **工作站对真实 registry**（`tests/e2e/demo-smoke.mjs`，无头 Chromium、经 Wisp 网关）：七个模板的创建、安装、构建都通过；react-ts、vue-ts、svelte-ts 的开发服务器在演示页的预览里显示、热更新、停止后 Portal 消失、`npm run preview`；React ESLint 变体的 lint、svelte-check 通过；vitest 的 node、happy-dom、jsdom 三种环境都通过。普通模式与 frame 模式共 72 项检查全部通过；create-vite 加安装 3–14 秒（模板依赖多少不一），`npm run build` 1.2–4.6 秒（第一次另要装替身），开发服务器 1.0–1.8 秒就绪，热更新 81–103 ms。中继：演示页配了不是 localhost 的中继域名时，终端里启动的 Vite 经分享的公网 URL 返回 200，访客页面里 HMR 的 WebSocket 连上。
- **Vite 5–7、tsx、tsup**（esbuild 与 Rollup 4 的替身，见上节）：工作站对真实 registry（`demo-smoke.mjs` 的 `bundlers()`，Chromium）：create-vite 7.1.3 的 react-ts（Vite 7.3.8、esbuild 0.28.2、Rollup 4.68.4）创建加安装 23–34 秒（esbuild 的安装脚本里装好 esbuild-wasm），`npm run build` 5.1–5.4 秒（第一次另装 @rollup/wasm-node），开发服务器 0.7–0.8 秒就绪，预览里点计数器后改 `App.tsx`，92–118 ms 原地更新、计数仍是 1；vue-ts 安装 5–11 秒、构建 2.9–3.5 秒、开发服务器 0.9 秒、热更新 75–88 ms；Vite 5 的 vue-ts（esbuild 0.21.5）安装 9.5–10.1 秒、构建 3.0–3.3 秒；`npm install -D esbuild tsx tsup typescript` 后 `npx esbuild` 的版本与打包 1.2–1.6 秒、`npx tsx` 0.9–1.3 秒、tsup 打 ESM 与 CJS 0.8–1.0 秒。普通模式与 frame 模式共 90 项检查全部通过（新增的 18 项只在普通模式）。Node 宿主对真实 registry（直连后端）：Vite 7 react-ts 安装 27 秒、构建 6–8 秒、开发服务器 2.2 秒；Vite 5.4.21 与 6.4.6（esbuild 0.25.12）的 vue-ts 构建 6 秒、开发服务器 1.9–2.2 秒；`npm i -g tsx` 后的 `tsx`（npm 不跑全局安装的脚本，靠运行时的变量）、`npm i -g --allow-scripts=esbuild esbuild` 后的 `esbuild`、空目录里的 `npx esbuild@0.27.0` 都可用。集成测试（box 里的 registry）：Vite 7 构建 8.4–12.4 秒（含装两个替身），开发服务器 1.6–2.2 秒。
- **终端里的开发体验**（Node 宿主的终端会话与演示页）：Vite 的颜色输出与清屏、`h`/`r`/`q` 加回车的快捷键、Ctrl-C 停止并释放端口（27 ms 回到提示符）、再次启动都正常；在 box 里用 vim、`sed -i`、先写临时文件再 `mv` 覆盖、追加写入改文件，都在 50–150 ms 内触发热更新；`npm install` 在终端上有 npm 的进度动画和结尾的统计。启动时原来主线程和每个 Wasm 线程各打一行 “WASI is an experimental feature”：napi-rs 的 Wasm 平台包（`*-wasm32-wasi`，在 box 里它们就是别处的原生插件）加载 `node:wasi` 时不再警告，用户代码自己加载的照旧警告。

为这些查出、已修的运行时缺口：`import.meta.resolve` 一调就挂住（用了 Node 26 以前的 `resolveSync` 签名，改为照 module_wrap.cc 用 lib 注册的初始化函数）；`new Function('p', 'return import(p)')` 里的 `import()` 落到宿主的加载器（TypeScript 编出的 CommonJS 保留动态 import 的写法，svelte-check 读配置就用它）：全局的 `Function` 换成先改写 `import()` 的版本；CommonJS 的导出名没认出 Rollup 与 Babel 的 `Object.keys(x).forEach(… exports[k] = x[k] …)` 再导出（`import { computed } from 'vue'` 因此失败）；`process.execve` 拿掉（JS 程序换不了自己，TypeScript 7 的启动器于是改用 spawn，也不再白打它的实验特性警告）；同一线程里两端之间带 SharedArrayBuffer 的消息绕宿主走、`receiveMessageOnPort` 当即取不到（sync-message-port 因此报错），现在直接交给对端；worker 线程里起的子进程退出时从不报告（信号都交给主线程），现在 worker 线程有子进程时每轮最多等 20 ms、查一次 `wait4(WNOHANG)`；宿主的 `structuredClone` 没绑定全局对象，Chromium 里换了接收者就抛 Illegal invocation；没有 ICU 与 vm 的 `this`（jsdom，见上文 vitest 一条）。

**限制**：oxlint、SWC、sass-embedded 见上；替身第一次要连 registry（lightningcss-wasm 的 tarball 3.9 MB、装好 15.5 MB，TypeScript 6 的 4.6 MB、23.3 MB，esbuild-wasm 的 3.9 MB、14.5 MB，@rollup/wasm-node 的 0.8 MB、3.4 MB），之后在 `~/.cache` 里（演示页的 `/root` 是卷，跨刷新保留）；esbuild-wasm 每启动一次要编译 14 MB 的 Wasm（Vite、tsx 每个进程一次，开发服务器里不再重复）；tsup 的 `--dts` 要 TypeScript 的编译器 API，TypeScript 7 没有，要另装 `@typescript/typescript6`（原生 Node 也一样）；history 模式的前端路由在预览里可用、在顶层标签页里仍带着 Portal 的前缀，见“Portal”一节的“前端路由”。

### 与 V8 相容的调用栈

**问题**：Node 的 lib 和不少 npm 包把 V8 的调用栈 API 当作前提：`err.stack` 是 “Name: message” 加一行一帧的 `    at fn (file:line:col)`，第一次读时经 `Error.prepareStackTrace(err, callSites)` 生成（Node 装了自己的，Node 的错误因此带 `[ERR_*]`）；`Error.captureStackTrace(obj, fn)` 给任何对象这样一个栈，去掉 fn 那一帧及以上；`Error.stackTraceLimit` 限制帧数（默认 10）。还有代码按栈里的文件认调用者：agent-base（npm 的 HTTPS agent 建在它上面）没被告知协议时，看栈里有没有含 `node:https:` 的行；depd（express 用）、callsites、get-caller-file、源码映射、测试框架找调用者或出错的文件。运行时把 Node 的 lib 和程序都从字符串编出（`new Function`、间接 eval，带 `//# sourceURL`），三种引擎（Playwright 1.63 的 Chromium 153、Firefox 155、WebKit 26.6，在工作站上用不依赖 h5box 的探针测）表现不同：

| | V8 | SpiderMonkey | JavaScriptCore |
| --- | --- | --- | --- |
| `err.stack` | V8 的格式，`prepareStackTrace` 生效 | `fn@file:line:col` 一行一帧，没有头；`Error.prototype` 上的 getter | 同左的文本，每个错误创建时就有的自有属性 |
| 字符串编出的代码的帧 | 有 sourceURL | 有 sourceURL | 只有函数名（`request@`），`//# sourceURL`、`//@ sourceURL` 都不认；经 URL 加载的脚本（`importScripts(blob:)`）才有位置 |
| `captureStackTrace`、`stackTraceLimit` | 有 | 有（引擎格式；默认 128；定义成访问器时引擎不读） | 有（引擎格式；默认 100）；`Error` 本身构造时略去构造器的帧，`RangeError` 等不略 |
| 尾调用 | 不消除 | 不消除 | 严格模式下消除（`https.request` 以 `return ReflectConstruct(ClientRequest, args)` 结尾，它那一帧不在栈里） |

**做法**（`src/nodejs/stack.ts`）：每个运行时 Worker 启动时按行为判一次：`Error.prepareStackTrace` 被以 CallSite 数组调用的是 V8，什么都不装（原来的路径，集成测试检查）。别的引擎装一层兼容：把引擎的栈文本解析成帧（名字、文件、行、列；SpiderMonkey 为匿名函数编的名字 `outer/<`、JavaScriptCore 的 `global code` 当作无名，V8 不显示的 `call`、`apply`、`construct` 原生帧去掉），包成有 V8 那些方法的 CallSite，在第一次读 `stack` 时照 V8 的方式生成：调用 Node 交给 errors 绑定 `setPrepareStackTraceCallback` 的回调（与 Node 的 C++ 让 V8 做的一样：`overrideStackTrace`、`Error.prepareStackTrace`、带 `[ERR_*]` 的默认格式）。SpiderMonkey 经 `Error.prototype.stack` 的 getter；JavaScriptCore 没有可挂的地方，九个错误构造器换成包装函数（`Reflect.construct` 出引擎的错误，给它一个 `stack` 访问器；原型、`constructor`、静态属性、继承关系照旧，自己那几帧的数目启动时量一次），引擎自己抛出的错误在运行时先见到它的地方换上：未捕获异常的路径，以及 `util.inspect`（它先问 types 绑定的 `isNativeError`）。`Error.captureStackTrace(obj, fn)` 与 `Error.stackTraceLimit`（默认 10）照 V8 的语义，fn 按名字在帧里找（这两个引擎的帧只有名字和位置）。V8 的路径不变，除了启动时的一次判别没有开销。

JavaScriptCore 另有两处：

- **帧里的文件**：只有经 URL 加载的代码有。程序在 Node 的引导之后加载的公共内置模块（`https`、`http`、`net`、`tls`……，不是 `internal/` 的）从 `blob:` URL 用 `importScripts` 加载，运行时把 URL 映回 `node:<id>`，帧于是是 `node:https:3:7350`；URL 加载失败（例如策略不许 `blob:` 脚本）时照旧从字符串编。其余的代码（引导时加载的内置模块、程序自己的 CommonJS 与 ES 模块、vm 脚本）照旧从字符串编，帧没有位置（格式照 V8：`at fn (<anonymous>)`）。
- **尾调用**：构建时用 Node 自带的 acorn 找出公共内置模块里的尾调用（74 个模块里 44 个有，共 419 处），位置记在数据段的条目头里（约 4 KB）；在消除尾调用的引擎里，编译前把每处放进 `try{…}finally{}`（`return f()` 变成 `try{return f()}finally{}`，箭头函数的 `=> f()` 变成 `=>{try{return f()}finally{}}`），语义不变、不再是尾调用，`https.request` 那一帧于是在栈里。只做公共模块：内部模块的帧本来就没有位置，留着也没人认。程序自己的代码不改，它的尾调用照样消除。

**为什么只给程序加载的公共内置模块用 URL**：最初的方案是凡有文件名的代码（程序的 CommonJS、ES 模块、全部公共内置模块）都从 `blob:` URL 加载，JavaScriptCore 里程序的帧也就有文件、行、列。量下来有两个问题：WebKit 里 Worker 的 `importScripts` 要经页面的主线程往返（页面主线程阻塞 1 秒时，Worker 里的一次 `importScripts` 也等了 1001 ms；Chromium 不等；Firefox 的 `URL.createObjectURL` 也要主线程），box 里每个进程的每次 require 都会因此受页面忙闲的影响；每个模块 0.6–1.5 ms，插桩计数下 `node -e 0` 要从 URL 加载 13 个模块（16 ms），`npm -v` 94 个（78–81 ms），Vite 开发服务器到就绪 105 个（147–161 ms），交替测量 `npm -v` 从 207–216 ms 变为 298–358 ms。现在的范围是 agent-base 这类代码真正要的（`node:https`），引导时那十来个公共模块不走 URL，`node -e 0` 不付这个代价。

**放弃的其他办法**：给内置模块导出的函数加 `displayName`（JavaScriptCore 的帧用它；第六波试过）：尾调用消除让那一帧根本不在栈里，而且改了 lib 对象的属性；构建期对所有引擎去掉尾调用：改了 V8 的代码，而 V8 不需要；自己维护“正在哪个内置模块的入口里”：要包装导出的函数（函数的身份变了），合成的帧也放不进引擎的栈里正确的位置。

**对按栈认调用者的代码意味着什么**（JavaScriptCore 里程序的帧没有文件）：

- agent-base（以及按同样办法判断的 https-proxy-agent 等）：三种引擎里都对；npm 经 HTTPS 安装在 WebKit 里通过。
- depd（express、body-parser 用）：它在被 require 时就用 `prepareStackTrace` 取 CallSite 并调 `getFileName()`。改动前在 Firefox、WebKit 里拿到的是字符串，`require('depd')` 就抛 TypeError（真实的 depd 2.0.0 在工作站上验证，所以那时 express 在这两个浏览器里加载不了）；现在 Firefox 里弃用提示与原生 Node 相同（`at main.js:2:27`），WebKit 里位置是 `<anonymous>:null:null`。（V8 里 depd 把 eval 编出的 CommonJS 模块当作 eval 代码，打出 `at main.js, <anonymous>:2:27`，是 V8 路径原有的差异。）
- Node 自己只对 node_modules 以外的代码打的弃用警告（`url.parse()` 的 DEP0169、`Buffer()` 的 DEP0005、`punycode`）：`isInsideNodeModules` 跳过没有文件的帧，都跳过时取默认值（打），与 Node 的 C++ 相同；JavaScriptCore 里程序的帧都没有文件，于是依赖里的调用也打（真实 registry 上 Vue 模板的 `npm run build` 多一行 DEP0169）。
- callsites、caller、get-caller-file：SpiderMonkey 里与 V8 相同；JavaScriptCore 里得到 `null` 的文件名。
- 源码映射（source-map-support、`--enable-source-maps`）、测试框架的报错位置：SpiderMonkey 里有文件和行列；JavaScriptCore 里程序的帧没有位置，映射不了。
- 运行时自己按栈认调用者的三处：napi-rs 的 Wasm 包加载 `node:wasi` 时不打实验特性警告（`bootstrap.ts`），JavaScriptCore 里改看正在加载的 CommonJS 模块（`Module._cache` 里最后一个还没加载完的，即顶层正在运行的那个），三种引擎都不再多打；`new Function` 里 `import()` 的引用者（`esm.ts` 的 `callerFile`）与 `util.getCallSites` 的文件：JavaScriptCore 里没有（前者于是按没有引用者解析，相对说明符找不到）。

**证据**：`tests/integration/nodejs-stack.test.ts`（Node 宿主，V8）：运行时什么都没装、V8 自己格式化与捕获；共用的用例（`stack-cases.ts`）全部通过；兼容层的纯函数（解析、CallSite、默认格式、按名字找帧、去掉尾调用）用 Firefox 155 与 WebKit 26.6 里录下的栈文本；构建列出的尾调用在一段样例上的结果，以及运行时里每个公共模块去掉尾调用后都能编译、`https.request` 的那一处在其中。浏览器步骤 `tests/e2e/steps/57-node-stack.mjs` 在三种浏览器里跑同一组用例（期望按测出来的能力分：帧里有没有程序的文件）：未捕获错误与引擎自己抛的错误的输出、`console.log` 引擎的错误与 Node 的错误（`TypeError [ERR_INVALID_ARG_TYPE]` 加 `code`）、`captureStackTrace` 去掉 fn 及以上、`prepareStackTrace` 的 CallSite、`stackTraceLimit`、镜像里 npm 自带的 agent-base 对 https 与 http 的 `protocol`、`node:wasi` 的警告、`new Function` 里的 `import()`、`util.getCallSites`。Node 自己的测试（error、errors、console、util 四个领域 69 个）改动前后结果相同（51 通过、15 失败、3 跳过）。工作站（`node.jsexe` 与本机逐字节相同）：Chromium、Firefox 一个页面跑完全部 84 步，全过；WebKit 分 7 组（加上 `^57-`），全过，`^55-` 一组含 npm 经 HTTPS 安装。`tests/e2e/demo-smoke.mjs` 在 WebKit 里对真实的 registry（page 模式，经 Wisp 网关）：`npm install is-number express`、`npx cowsay`、Express 经 Portal、create-vite 的各模板安装、开发服务器、热更新、构建、vitest 都通过（56 项里 53 项）；没过的三项：Vue 的两个模板 `npm run build` 成功但多打一行 DEP0169（见上，文本里的 “errors” 让检查判失败），以及控制台里四个 502（Portal 预览一带，没有查）。

**数字**：`node.jsexe` 从 6,020,742 字节（gzip -9 后 1,633,026）变为 6,031,079（1,639,429），多 10 KB、gzip 后多 6 KB（兼容层约 6 KB，尾调用表约 4 KB），本机与工作站容器编出的仍逐字节相同；与这一波的替身合在一起是 6,031,671 字节（1,639,677），两台机器的 sha256 相同（`74d4b528…`）。启动的代价按计数量（工作站，演示页里一个 box，插桩的运行时记下兼容层每样工作的次数与耗时）：WebKit 里 `node -e 0` 约 1.7 ms（装层 0.5 ms、改尾调用 0.3 ms、从 URL 加载 1 个模块 0.85 ms），`npm -v` 约 15 ms（从 URL 加载 11 个模块 13–15 ms），Vite 开发服务器到就绪约 48 ms（35 个 44–46 ms）；每个从 URL 加载的模块约 1.2 ms，比从字符串编多约 1.1 ms。Firefox 里兼容层的工作合计不到 4 ms（`captureStackTrace` 39 次 2–3.5 ms、装层 0.3 ms）。Chromium 什么都不做。同一台机器上把改动前后的演示交替跑（五次取中位数，四轮），WebKit 的 `node -e 0` 57 对 60 ms、`npm -v` 231 对 271 ms、Vite 就绪 1256 对 1206 ms，Firefox、Chromium 也在 ±15% 内来回：工作站同时在跑别的任务，这个噪声比上面的代价大，看不出差别。热路径不受尾调用改写的影响：WebKit 里 `path.join`（以尾调用结束）30 万次 77–105 ms，改写前后与改动前相同，`path.resolve`、`util.format`、`emit`、`url.parse` 也是。

**限制**：JavaScriptCore 里程序的帧没有文件（见上），未捕获错误因此没有出错的源码行；程序代码里的尾调用照样消除；引擎自己抛出的错误（`null.x` 的 TypeError 等）若被程序接住后直接读 `e.stack`，读到的是 JavaScriptCore 的格式（经 `util.inspect`、`console.log` 或未捕获的路径才换成 V8 的）。fn 按名字找：同名的函数会认错，fn 不在栈里时与 V8 一样得到空栈（JavaScriptCore 消除了它那一帧时也是）。CallSite 里引擎给不出的（`getThis`、`getFunction`、`getTypeName`、`isConstructor`、eval 的来源）是 V8 在拿不到时给的值；V8 打印的 `Object.`、`new ` 前缀没有。没测真正的 Safari。

### 缺口、办法与估算

估算的单位是“份”：2026-11-16 之前本项目的全部工作（内核与文件系统、进程、信号、终端、套接字、进程运行时、fork/setjmp、公共 API、演示页及其测试）。原型约 0.2 份，这一轮约 0.15 份。

| 领域 | 现状 | 办法与库 | 风险 | 估算 |
|---|---|---|---|---|
| crypto | 大部分可用（见上文“TLS、HTTPS 与 crypto”）；缺经典 DH、DSA、Ed448/X448、PQC、PKCS#12、素数 | DH 与素数用 Mbed TLS 的 bignum 导出；Ed448/X448 用 noble-curves；PKCS#12 在 JS 里解析、PBE 交给 PSA | 低中：剩下的多是少用的算法和 OpenSSL 的错误细节 | 0.1 |
| tls / https | 可用（客户端与服务器、TLS 1.2/1.3、SNI、ALPN、验证、会话复用与票据；npm 可经 HTTPS 安装），Node 测试 tls 81.4%、https 89.7%（[compat/node-net.md](compat/node-net.md)） | `exportKeyingMaterial`、keylog、重协商与 PSK（要改原生库）、PKCS#12、跨进程的 TLS 1.3 会话（票据时间用进程的单调钟） | 低中 | 0.03 |
| zlib | deflate/gzip（pako）、Brotli 与 Zstandard（原生库）可用，fetch 声明的四种编码都能解 | 剩下的多是测试文件里的 `using`（宿主 V8）、`zlib.zip` 的实验语法、`--expose-gc` 与 pako 的细节 | 低 | 0.01 |
| worker_threads | 可用（见上），Node 测试 76% | 剩下的多是 V8 内部（堆快照、profile、`--expose-gc`）、http2、JSStream；`SHARE_ENV` 可用共享内存里的环境表做 | 低 | 0.03 |
| vm | `runInThisContext` 可用；新上下文用 `with` 近似；`vm.SourceTextModule` 没有 | 真正的独立 realm 只有 ShadowRealm（未发布）或 iframe（只在页面里，Worker 中没有） | 高：做不完全，只能近似 | 0.1 |
| ES 模块 | 可用，活绑定 | `module.register` 的加载钩子（要钩子线程，worker_threads 已有） | 低 | 0.03 |
| dns | `lookup`、`resolve*`、`Resolver` 可用（自写的客户端）；真实的 MX、TXT 等记录要给内核配上游解析器（经 TCP 走网关），A 永远是替身地址 | 剩下的是 `test-dns.js` 的个别断言；跨 box 的 `resolve4` 不给真实地址是设计如此 | 低 | 0.01 |
| ICU | `hasIntl` 为 true，`internalBinding('icu')` 经宿主（`bindings/icu.ts`）：TextDecoder 有 WHATWG 的全部编码（含 fatal），`buffer.transcode` 支持 ascii、latin1、ucs2、utf8；`process.versions` 没有 icu | 字符宽度的东亚宽度用 lib 不带 ICU 时的区间近似，要精确得带一张 EastAsianWidth 的表 | 低 | 0.01 |
| wasi | 可用：preview1 全部 46 个函数，Node 自带的 wasi 测试 26/26；rolldown（Vite 8）的 Wasm 绑定在多个线程里工作 | 剩下：uvwasi 的预打开套接字（Node 不开放）、`poll_oneoff` 与 uvwasi 的细微差别（见下文） | 低 | 0.01 |
| dgram | 可用：box 内同 Linux 一台主机（单播、多播、广播、IPv6 回环）；发往 box 外的 IPv4 经网络后端（直连后端；Wisp 网关开了 `--allow-udp` 时），错误照 ICMP 的规矩在已连接的套接字上报（见“出站网络”的“出站 UDP”） | cluster 里共享 UDP 句柄要传递句柄；`--test-udp-no-try-send` 的排队发送；box 外的多播、IPv6 不做 | 低 | 0.01 |
| http2 | 可用（nghttp2 进原生库，见上文“HTTP/2（node:http2）”），Node 测试 96.5%，`@grpc/grpc-js` 能跑 | 剩下的多是 V8 内部（`--expose-gc`、堆快照）、原生调试日志、`HTTP2PING` 的 async_hooks（1）、FIFO 的同步 `fs.open`（2），见 [compat/node-net.md](compat/node-net.md) | 低 | 0.03 |
| HTTP/1 | llhttp，Node 测试 93% | 剩下的是 TLS、`--expose-gc`、chunk 扩展回调（llhttp 自己编 Wasm 可补） | 低 | 0.02 |
| cluster | 72%：多为传递句柄和 dgram | 内核已有 SCM_RIGHTS（见“进程之间”），绑定接上 `sendto` 的 `rights` 后做 `cluster` 的 round-robin | 低中 | 0.03 |
| 原生插件 | Wasm 版可用：npm 自选的 wasm32 包、替身、`process.dlopen` 经 emnapi 加载 Wasm 的 Node-API 插件；机器码的 `.node` 报原因与替代（[node-addons.md](node-addons.md)） | 剩下的是只发原生二进制的包（oxlint、turbo、biome 等），要上游发 Wasm 构建 | 中 | — |
| inspector | 用浏览器的开发者工具调试：脚本以真实路径出现，断点可命中，`--inspect-brk` 停在入口；`node:inspector` 能加载、`open()` 说明不可用（[node-addons.md](node-addons.md) 的“调试”） | 要 `node --inspect` 得自己做一个 CDP 端点 | 中 | 0.1 |
| 启动 | Node.js 宿主下 `node -e 0` 中位数约 76 ms，浏览器见上 | 剩下的大头是编译 Node 的 lib（每次约 120 个模块）：给常用模块做代码缓存要能把编译结果存下来再喂给引擎，Web 平台上只有经 HTTP 缓存或 Service Worker 的脚本 URL 能享受 Chromium 的代码缓存 | 中 | 0.05 |

另有几处是引擎层面的限制，只能近似：微任务不能同步排空（见上；Node 的定时器测试里有可见差异）；没有 promise hook 和 continuation-preserved embedder data，`AsyncLocalStorage` 跨 `await` 靠运行时改写 `await` 与包住 `then`（[node-async-context.md](node-async-context.md)），间接 eval 与 `AsyncFunction` 构造器里的不改写；`util.inspect` 看不到 Promise 状态、Proxy 目标和 Map 迭代器内容；async_hooks 不报告句柄的创建，`why-is-node-running` 一类工具看不到它们。

**与其他做法比较**：

- Deno 的 Node 兼容层（`ext/node/polyfills`，MIT）：它是 Node `lib/` 的一份改写，下面是 Deno 的 ops 与资源表、`Deno.*` 命名空间和 Deno 自己的 Web API。要用它得先模拟 Deno 的运行时，再在其上模拟 Node；直接实现 Node 的绑定少一层，而且能直接跑 Node 自己的测试。
- 把 JavaScript 引擎编成 Wasm（QuickJS-NG，MIT）：好处是它是普通的 WALI 进程，fork、同步阻塞都现成；但内置模块仍要从头写（Node 的 `lib/` 依赖 V8 特性，跑不进 QuickJS），而且是解释执行，CPU 密集代码比 JIT 慢一个数量级以上。本方案与原生同速，这是它给不了的。
- unenv 一类的垫片：面向“在别的运行时里让 Node 代码能打包”，`fs`、`child_process`、`net` 多是空实现，跑不了 npm、tsc 这样的真实程序。

### 建议

照这条路继续。用不改的 Node `lib/` 加自己的绑定，现在跑得动 npm（含从 registry 安装）、Express、tsc、`fetch`、ES 模块、Portal 上的 HTTP 服务器，以及 worker 池（piscina、tinypool）、同步调用 worker 的库（synckit）、prettier、terser、Rollup 和 esbuild 的 Wasm 版；CPU 速度与原生相同，Node 自己的测试在所测 18 个领域通过约 80%。TLS/https 与 crypto、Brotli、把 box 放进独立的源（跑不可信 JS 的前提）已在同一轮做完；之后一轮补了 Zstandard、TLS 会话复用、dgram 与 `dns.resolve*`。Vite 8 与 create-vite 的 React、Vue、Svelte、vanilla 模板照文档能用（开发、热更新、构建与类型检查、预览、ESLint、vitest；打包器 rolldown 发 napi-rs 的 Wasm 绑定，经 `node:wasi`），没有 wasm32 构建的原生依赖由镜像的替身代劳（含 esbuild 与 Rollup 4：Vite 5–7、tsx、tsup 也照文档能用）。第八波做了 HTTP/2（nghttp2 进原生库，`@grpc/grpc-js` 能跑）；下一步是出站 UDP（先定网关的 UDP 策略）。Next 这类依赖 SWC 原生二进制的工具，要等它们发 wasm32-wasi 的 napi 包。
