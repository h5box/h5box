# 快照：检查点、回滚与克隆

> 状态：已实现（`src/kernel/snapshot.ts`），单元、Node 集成、Chromium 三层测试覆盖。
> 数字是本容器上的量级参考。

嵌入方（agent 的模型循环在 box 外面）要的三件事：

1. **检查点与回滚**：试一种做法之前记下文件系统，不行就退回去。
2. **从准备好的环境起步**：项目与依赖装好一次，存成快照（Blob、文件或 URL），以后每次启动、每个标签页、别的设备都从它起步，按需加载。
3. **克隆**：同一页面里从当前状态起多个 box（并行的 agent），未改动的数据共享。

**范围**：快照只管 box 自己的根文件系统，挂载上的东西（用户磁盘、OPFS、`local` 子目录）不在内。也不含进程状态。唯一的例外是导出：它把 `local` 子目录当时的样子一并带上，从它启动的 box 在同一路径挂上目录时接回（见“`local` 子目录”）。

## 用法

```ts
const cp = await box.snapshot();                  // SnapshotInfo：{ id, time, inodes, recorded, bytes, ms }
await box.restoreSnapshot(cp.id);                 // 默认先结束全部进程；{ processes: 'keep' } 保留
await box.dropSnapshot(cp.id);
await box.listSnapshots();
const { blob } = await box.exportSnapshot(cp.id); // null：当前状态；{ compress: false }：快、不压缩
const b2 = await boot({ rootfs: '/rootfs.h5img', snapshot: blob }); // 或 URL、字节；box.mountImage(blob) 同理
const b3 = await box.clone({ hostname: 'worker-2' });              // 同样的镜像 + 当前状态，选项可覆盖
```

- `box.usage().box.snapshotBytes`：检查点独占的字节，计在 `fsBytes` 里（见“记账”）。
- 每个 box 最多留 64 个检查点（`MAX_SNAPSHOTS`，常量）：到顶时 `snapshot()` 报 `ENOSPC: a box keeps at most 64 snapshots: drop one first`，先放掉一个；导出当前状态（`exportSnapshot(null)`、克隆）用的临时那个不算。
- `box.clone(overrides)`：内核记着这个 box 挂过的每个普通镜像的来源（URL、Blob、字节），克隆按同样顺序挂上它们，再挂一层不压缩导出的当前状态。启动选项默认沿用这个 box 的，但不继承 `storageKey`/`persist`（Node 的 `persistStore`），两个 box 不共用一份持久化。只有经 `boot()`（浏览器）或 `bootH5Box()`（Node）启动的 box 能克隆。
- **agent 工具集**：`Toolkit` 的 `checkpoint()`、`rollback(id, { processes })`、`dropCheckpoint(id)`、`checkpoints()` 给嵌入方用；回滚后 shell 在原目录带着导出的变量重开。给模型的 `checkpoint`、`restore_checkpoint` 默认关，见 [agent.md](agent.md)“给模型的检查点”。
- **远程协议**（版本 1）：`snapshot.take`、`snapshot.restore`、`snapshot.drop`、`snapshot.list`，分组 `snapshot`（页面可不允许）；旧页面答 `unknown_op`。服务器只碰得到自己经远程建的检查点（见“安全边界”）。见 [agent-remote.md](agent-remote.md)。
- 不需要新的 kcall，全走服务层（`service.ts`）。

## 回滚时进程怎么办

| | `processes: 'kill'`（默认） | `processes: 'keep'` |
| --- | --- | --- |
| 进程 | 先全部 SIGKILL（init 除外），像重启 | 照常运行 |
| 看到的文件 | — | 回滚后的树：打开的描述符、工作目录指向同一批 inode，读到快照里的内容；快照之后才建的文件仍可读写，但已不在树里 |
| 进程内存里的状态 | 随进程没了 | **还是旧的**：编辑器的缓冲、构建工具的缓存、开着的 SQLite 连接都以为文件是回滚前的样子，之后写回去可能把回滚覆盖掉或写坏文件；开发服务器经 inotify 能看到改动（像 `git checkout` 了旧提交） |
| 文件锁 | 随进程释放 | 持有锁的进程继续持有（inode 没换） |
| agent 的 shell | 下一条命令换新 shell，回到原目录、带导出的变量（状态文件在 `/tmp`，不受回滚影响） | shell 还在，但它的工作目录若在快照里不存在，就成了已删除的目录 |

选择“就地放回同一批 inode + 默认结束进程”，而不是 Linux 式的“换一棵新树、旧进程留在旧树里”（btrfs 子卷换名、overlayfs 丢掉 upper 再 `umount -l`，在本容器实测过 overlayfs）：后者让 agent 的 shell 留在一棵脱离的树里，看到的与新的查找不一致，还要多留一份旧树的内存；就地放回让工作目录、挂载、inotify 都继续有效。

## 什么在快照里

- 根文件系统上的一切：文件、目录、符号链接、硬链接、设备节点、FIFO，属主、三个时间、链接数；套接字不导出。
- **不在内的**（建立时不记，回滚不动，导出不带）：挂载点及其下的一切（`/dev`、`/proc`、外部存储、tmpfs、`local` 子目录）；`/tmp`、`/run`；易失文件。易失与持久化用同一个判断（`persist.ts` 的 `isVolatile`：`VOLATILE_PATHS` 或 `MemFile.volatile`，如 fetch 网络每次启动写的 CA）——持久化不存的，快照也不带、回滚也不动；导出既不写它也不为它写 whiteout，下层的文件透上来，留给下次启动扩充。
- 内核每次启动生成的 `/etc/hostname`、`/etc/hosts`、`/etc/resolv.conf` 等没被改过就不进导出（带了会把网络配置钉死）。

## 设计

### 内存里的检查点

记录（`snapshot.ts` 的 `Rec`）：每个 inode 一条，含 inode 本身的引用、属性；目录另有“名字 → 记录”的表；文件另有内容 `{ data, size, source }`：`data` 是文件当时的缓冲区（未加载的镜像文件是 `null`，`source` 是它的加载器）。

- **建立**：从根往下访问每个 inode，与上一个检查点的记录逐项比较，全同就用旧记录，所以没变的整棵子树共享。硬链接一次只记一次。
- **写时复制**：建立时文件标成 `shared`；之后第一次 `write`/`truncate` 先复制缓冲区（`MemFile.reserve`），检查点手里的那块从此不变。`setContents`、加载器装入内容都换新缓冲区，不用复制。
- **镜像的内容不留**：镜像里没改过的文件（读没读进来都一样）只记它的加载器，不留缓冲区；回滚到它时文件重新变成按需加载。

### 记账

与资源上限（[limits.md](limits.md)）的 `fsBytes` 同一本账：文件字节只计 box 自己写的。检查点占的是“之后改过、删掉的文件的旧内容”，只被检查点持有，所以：

- 检查点刚建时不多计（与文件共用缓冲区）；镜像的内容不计（只留加载器）。
- 写时复制的那一刻，旧内容转成检查点独占，照样计着；新的副本按文件计。总共多出一份旧内容，放不下就 `ENOSPC`，文件不变。删除一个检查点也持有的文件同理：字节从文件转到检查点名下，不退。
- 回滚、放掉检查点时重新数一遍（扫所有检查点与整棵树，约同建一次的时间），什么都不再持有的退还。回滚只会让总数变少或不变（回来的内容本来就在检查点里计着），所以回滚不会因额度失败。
- `box.usage().box.snapshotBytes` 是 `fsBytes` 里检查点独占的部分（`MemFs.retained`，随改动增减，不用扫）；`df` 把它算作已用，像 ZFS 的快照占用。

### 回滚

把记录放回原来的 inode：属性、内容（`thaw`：仍是那块缓冲区就不动，否则换回并标 `shared`）、目录项（不在内的名字保留现状）；不在树里的 inode 链接数归零（打开着的还能读写，同被删除的文件）；检查点之后才建的挂载点，若路径上的目录被回滚掉了，补回路径。改动发 inotify 事件。开着审计时（[audit.md](audit.md)），检查点与回滚各记一条，回滚放回的文件不逐条记。

### 导出：快照就是一层镜像

导出、存储、从快照启动、克隆是同一个机制：快照导出成 `.h5img` 版本 2，一层叠在基础镜像上的差异（格式见下）。

- **差异相对“基础”**：内核把自己生成的基础系统登记为基础（`markBaseSystem`），之后挂的普通镜像也是基础；层不是。位置、属性、内容来源都没变的基础项不写；基础有、快照没有的名字写 whiteout；不在原位的目录写成不透明的整目录；内容仍是基础镜像那段的文件（改了名、改了权限的大文件）写成对下层的引用，不复制内容。硬链接的 inode 有一个名字要写，就把所有名字都写进去。
- **压缩**：`compress: true`（默认）每块 deflate，存起来、传到别的设备时用；克隆用 `compress: false`，快几倍到十倍。压缩不在内核线程上做：浏览器里交给辅助 Worker（`src/kernel/packer.web.ts`，最多 min(4, 核数 − 1) 个，各跑 `CompressionStream`，空闲 10 s 结束；页面的策略不许 `blob:` Worker 时退回内核线程），Node 里是 `zlib.deflateRaw`（libuv 的线程池）。各块并行压缩，导出期间 box 照常应答。
- **基础换了**：层只能挂在它记下的那些镜像之上，缺一个就 `EINVAL`（说明缺哪个 id）。发布新版基础镜像时，旧快照要么继续配旧镜像（不可变的 URL），要么在新镜像上重做。
- 从层启动的 box 再导出，仍是基础之上的一层（层里来的内容再写一遍），不链式叠加。

### 从快照启动

`boot({ rootfs, snapshot })`：先挂基础镜像，再挂层（`mountImage` 认出版本 2：核对下层都在，再按 whiteout、不透明目录、引用填进内存文件系统），文件内容第一次打开时才读。来源：Blob（页面选的文件、OPFS 里的文件、IndexedDB 里的 Blob，都按 slice 读，不整份进内存）、URL（同基础镜像：Range 请求加 Cache API）、字节。之后若启用持久化，它的“下层”就包括这层，存的只是快照之上的改动。

### 克隆与共享

| | 共享吗 |
| --- | --- |
| 基础镜像的块 | 共享：URL 来源时 Cache API 里一份，Blob 来源时同一个 Blob；每个 box 有自己的 16 MiB 解压 LRU |
| 快照层（改动的内容） | 共享：浏览器保管的一个 Blob，所有克隆同一份 |
| 已读进内存的文件内容 | 不共享：每个 box 一份，只含它读过的文件 |
| 元数据（inode） | 每个 box 一份（2.2 万项约 10 MiB） |

### `local` 子目录

`local` 列出的目录（如 `node_modules`）是本地目录挂载里的一个 tmpfs（`extfs.ts`），不在根文件系统上，所以不进检查点：`package.json`、锁文件在用户磁盘上，回滚改不了它们，只把 `node_modules` 退回去反而可能与锁文件对不上。

导出带上它们，从快照启动后再挂同一个目录时接回，`npm install` 不必重来：

- **导出**：每个挂着的、有 `local` 的本地目录，box 里已有的 `local` 目录按导出时的样子写进层的 `local` 表（键是 box 里的绝对路径，如 `/root/project/node_modules`），内容跟在根的内容后面。导出哪个检查点都一样，写的是现在的。写的过程中文件共享缓冲区（`MemFile.freeze`），这期间改它先复制一份，导出完退还（`Snapshots.letGo`），所以写出的是开始那一刻的样子。
- **接回**：层挂上时 `local` 表先存在内核里（`imagefs.ts`）。之后 `mount()` 一个本地目录，其 `local` 规则匹配到这些路径时，`ExtFs.localDir()` 用存下的树代替空目录：磁盘上有这个目录的，在列出它时接；没有的（多数情况，`node_modules` 只在 box 里），在读它的父目录时接。文件是惰性的，读到才从层里取。每棵只接一次：接过以后删掉再 `mkdir` 得到空目录（`npm ci`）。
- **没挂的带下去**：从这个层启动、还没挂目录的 box 再导出，没接走的照原样写进新层。挂目录时 `local` 规则不匹配，就不接，留着。
- 路径按挂载时写的比（去掉 `.` 与 `..`，不跟符号链接）。内容过时（锁文件后来变了）由 npm 自己调和。

## 格式与完整性

`.h5img` 版本 2（`image.ts` 开头有完整说明）：索引多一个 `lower`（叠在哪些镜像之上，按 id），项多四个键：`w`（whiteout：下层这个路径上的东西删掉）、`q`（不透明目录：替换下层的目录而不是合并）、`k`（只为子项而在的目录：下层的保留自己的属性）、`b`（文件内容在第 b 个下层镜像里，`o` 是那里的偏移）；索引还可以有 `local`（box 里绝对路径 → 一棵普通的目录树，不许 `w`、`q`、`k`、`b`，硬链接的键各树自己编号，内容在同一内容流里）。头里原来保留为 0 的 u32 在版本 2 里是索引（存储形式）的 CRC-32。版本 1 不变，照常读；`tools/mkimage.mjs` 只写版本 1，`--check` 读两种版本、核对每一块，说明里面有什么。

从 URL（或文件、Blob）启动时各种损坏怎样发现（`tests/unit/snapshot.test.ts` 的“a snapshot from a URL”逐项验证）：

| 情形 | 何时发现 | 报错 |
| --- | --- | --- |
| 文件被截短（数据区里） | 挂载前：文件长度与头里记的不符 | `EINVAL: not a valid h5img image: the file has N bytes, its header says M` |
| 截在索引里 | 挂载前 | `EINVAL: … truncated index` |
| 索引的任一字节变了 | 挂载前：索引的 CRC-32（版本 2） | `EINVAL: … the index does not match its CRC` |
| 索引能解开但内容不对 | 挂载前：逐字段核对（名字、类型、范围、深度、块表与数据区、对下层的引用不越界） | `EINVAL: … bad …` |
| 某一块的字节变了 | 读到那块时：块表里的 CRC-32 | 那次读 `EIO: image chunk N is corrupt`；box 照常启动，别的文件照常读 |
| box 运行中服务器上的文件被换掉 | 下一次请求：每个响应核对 ETag 与总长 | `EIO: <url> changed on the server; reload` |
| 叠在别的基础镜像上 | 挂载前 | `EINVAL: the snapshot goes over image <id>, which is not mounted` |
| Cache API 里的头或块坏了 | 打开或读时（CRC） | 不报错：丢掉缓存，从源重新取 |

**CRC 够不够**：对意外损坏够，比如下载中断、存储翻转了位、服务器部署到一半、缓存过期。坏了的文件在挂载前或读到那块时报错，不会悄悄读出错的内容（CRC-32 漏掉随机损坏的概率约 2⁻³²）。服务器不发 ETag 时只核对总长，同样长度的替换要到块的 CRC 对不上才发现。

对蓄意篡改不够：能改文件的人也能改 CRC。换成另一个合法的快照（同一基础）不算损坏，照常启动。要防篡改，从可信的源经 HTTPS 发；或者嵌入方整份下载、核对自己记下的 SHA-256 后以 Blob 启动，这样就失去了按需读。按需读也能验证的做法放在“以后”。

## 安全边界

- **导出的快照按敏感数据对待。** 它带走 box 根文件系统里的一切：私钥（`~/.ssh`）、令牌（`~/.npmrc`、`~/.git-credentials`、`.env`）、shell 历史、数据库。层文件不加密；存储、上传、放到 URL 上、交给别的设备之前，嵌入方要像对待用户的磁盘一样决定，必要时先问用户。
- “不在内”的规则不是过滤器：秘密放在 `/root` 下就会被带走。不想进快照的东西放在挂载里（OPFS、本地目录）或 `/tmp`。
- 从别人给的快照启动，等于用别人的根文件系统：它能替换 `/bin` 里的程序、`/etc/profile`。只在 box 的沙箱里运行，信任程度同基础镜像。格式核对保证坏的索引伤不到内核，不保证内容可信。
- 内存里的检查点放掉后，旧内容由垃圾回收释放，不是安全擦除。
- 模型（默认关的工具）只能建、回到自己的检查点（最多 `max` 个，默认 10，挤掉最旧的），不能导出。
- 远程一端（服务器）只能列出、回到、放掉它自己经远程建的检查点：页面一侧按被服务的这个 box 记下 `snapshot.take` 建的（连接断了重连仍认；页面重新服务这个 box 就是新的一份，与 `instance` 同），别的 id（页面用 `box.snapshot()` 建的、用户留的后路）一律按“没有这个检查点”拒绝，答复与 box 对不存在的 id 的一字不差，所以也看不出它在不在。页面自己的 API 不受限制，页面放掉了服务器的检查点，服务器那边也就没了。页面也可以整个不允许 `snapshot` 组；`snapshot.export` 还没有。
- 检查点个数有上限（64）：服务器或模型建满了，页面自己也建不了新的，要先放掉（页面能放掉任何一个）。

## 数字

状态：演示镜像（BusyBox、git 等）启动的 box，`/root/project` 里 300 个源文件（约 2 MiB，git 提交过）加 node_modules（20 000 个文件、200 MiB，大小对数正态，deflate 约 3.6:1），共 27 685 个 inode。生成器 `tests/e2e/snapshot-fixture.mjs`；Node `node tests/integration/snapshot-bench.ts`，Chromium `npm run build && node tests/e2e/snapshot-bench.mjs`（本容器，4 核；单次运行）。

| | Node | Chromium |
| --- | --- | --- |
| 准备（启动、解 tar、git 提交） | 3.6 s；box 内存 327 MiB（缓冲区按倍增长，约 1.6 倍于内容） | 4.2–4.5 s；内核堆 320 MiB |
| 在原 box 里读一遍 node_modules（内容在内存） | 3.5 s | 3.4–4.0 s |
| 建检查点（全新） | 32–43 ms；+7.4 MiB | 23–29 ms；两个共 +4.8 MiB |
| 再建（没改动） / 改 12 个文件后 | 25–35 ms，0 条新记录 / 27–32 ms，17 条，+0.2 MiB | 26–33 ms / 11 ms，17 条 |
| 检查点后第一次追加 64 MiB 的文件（复制）/ 再一次 | 72 / 27 ms | 61–77 / 10 ms |
| 回滚 12 个文件 | 47–54 ms | 32–57 ms |
| 回滚整个 node_modules 的重装加一个 git 分支 | 41 ms（42 943 处改动） | 27–32 ms；之后内核堆 325 MiB（重装的那份已放掉） |
| 导出，压缩 | 3.3 s；60.9 MiB | 5.6 s；60.9 MiB；期间 box 的调用最慢 39 ms 得到应答（压缩在内核线程上时 12.2 s） |
| 导出，不压缩 | 0.42–0.51 s；203 MiB | 0.48–0.66 s；203 MiB；两个 Blob 让浏览器只多 52–63 MiB（大 Blob 在磁盘上） |
| 从导出启动到 shell（压缩 / 不压缩） | 219 / 214 ms（层挂载约 0.1 s）；+38 MiB | 209–219 ms；新内核堆 33.5 MiB，浏览器 +47（不压缩）/ +107 MiB |
| 之后 `git status` | 210–240 ms | 186–258 ms |
| 之后读一遍 node_modules（压缩 / 不压缩） | 6.9 / 4.9 s；+222 MiB | 6.4–6.6 / 4.7–4.8 s；内核堆到 216 MiB |
| 克隆（不压缩导出 + 启动）到 shell | 0.61–0.65 s | 0.75–0.76 s；新内核堆 33 MiB，浏览器 +188–206 MiB（含 Blob） |
| 对照：持久化 `['/']` 同步同一状态 / 重启恢复到 shell | 0.7 s，203 MiB / 1.4 s，+225 MiB | — |

Chromium 的内核堆是 DevTools 协议的 `Runtime.getHeapUsage`（已用的堆加 ArrayBuffer，先回收）；“浏览器”是它全部进程的 RssAnon + RssShmem。和持久化比：持久化逐路径存整份内容、恢复时全部读进内存；快照层按块、按需读，启动快 6 倍多、内存约少 6 倍。镜像格式、按需读、块缓存都是现成的（`image.ts`）；新写的只有内核里只用 Web API 的写出器（`encodeImage`，id 随机，不对整份内容求哈希）和 Blob 来源（`BlobSource`）。CRC-32 顺带改成按 8 字节查表，从 363 MB/s 提到 810 MB/s，读写都受益。

## 测试

- `tests/unit/snapshot.test.ts`（Node，不需要 demo/apps）：随机改动（写、追加、截短、删、建、改名含整目录、chmod、chown、utimes、硬链接、符号链接）途中取 6 个快照，打乱顺序逐个就地回滚，树逐项相同，每一步随改动记的账与重数一遍相同；导出（压缩与不压缩）在新内核里挂在同一镜像上树相同；从层启动的 box 再导出仍是一层；共享与写时复制；`fsBytes` 的账（写时复制与删除时转给检查点、没地方时 `ENOSPC` 且文件不变、回滚与放掉时退还、挪到 `/tmp` 的仍算文件的）；不在内的名字与易失文件；导出只含差异；下层不在时拒绝；从 URL 启动时的截短、索引与块的损坏、服务器上被换掉、叠在别的镜像上，以及 `mkimage --check`；`local` 子目录（假目录句柄）：导出后在新内核里挂同一路径接回（磁盘上有的与没有的、符号链接、硬链接、权限、大文件），只接一次，没挂的 box 再导出带下去，规则不匹配不接，导出途中改文件写出的是开始时的内容且复制的那份导出完退还，`local` 表的核对。
- `tests/unit/agent.test.ts`、`agent-remote.test.ts`：给模型的检查点工具（默认关、上限、只能回到自己的）、`snapshot.*` 与不允许时的拒绝；服务器只列出、回到、放掉自己建的（页面的按没有拒绝，重连后仍认），页面能回到、放掉服务器的。
- `tests/integration/snapshot.test.ts`（Node，需要 BusyBox 与 git，没有就跳过）：git 项目试错后回滚；`kill` 与 `keep`；agent 的 shell 回到原目录；不在内的东西不进导出；fetch 网络扩充的证书包（真实的 `/etc/ssl/certs/ca-certificates.crt`，易失）：回滚不动、导出既不带也不写 whiteout，从导出启动的 box 拿到镜像原来的那份、有网络时并入自己这次的 CA；从导出启动两个 box 各改各的；模型经本地与内存连接建检查点并回滚；`box.clone` 与克隆的克隆。不需要 demo/apps 的：开着持久化时回滚、同步后从持久化重新启动看到的是回滚后的状态（之后新建的没有、删掉的回来、改过的是旧内容，box 的与镜像的文件都在内）；64 个的上限（页面到顶报 `ENOSPC`，模型的工具留 10 个并说明为什么建不了）；真实 box 上服务器碰页面的检查点得到的答复与不存在的 id 相同。
- `tests/e2e/steps/82-snapshots.mjs`（Chromium）：页面里另起的 box 上检查点、试错、回滚；导出后从 Blob、OPFS 里的文件、另一个源上的 frame 里启动；`box.clone()`；OPFS 目录挂载里的 `local` 子目录随导出接回、磁盘上始终没有它。
- 量具：`tests/e2e/snapshot-fixture.mjs`、`tests/integration/snapshot-bench.ts`、`tests/e2e/snapshot-bench.mjs`。

## 限制

- 写时复制按整个文件：检查点之后第一次改一个大文件要复制它（64 MiB 约 60 ms，内存翻倍到检查点放掉为止）。
- 建检查点、回滚都要扫一遍整棵树（3 万个 inode 约 30 ms），不随改动量变小。
- 压缩导出比不压缩的慢约十倍（200 MiB：Node 3.3 s、Chromium 5.6 s），所以克隆用不压缩的。
- 克隆之间已读的内容不共享；层只叠在一组基础镜像上，不链式叠加。
- `local` 子目录只随导出，不进检查点；导出写的是它现在的样子，不是那个检查点时的。按挂载路径接回，换了路径不接。

## 以后

- **零复制克隆**（克隆之间连已读的内容也共享），两条路，估计各 1–2 天，等有真实的并行 agent 负载再定：
  1. 几个 box 共用一个内核 Worker：克隆就是把记录树建成另一棵 inode 树、缓冲区共用（写时复制已有），约 30–50 ms。代价是这些 box 的系统调用排在一个线程上，还要改 Worker 的消息路由；Node 宿主里几乎现成。
  2. 内容放进 SharedArrayBuffer，各内核 Worker 的文件指向它的切片。代价是 SAB 视图交不给 `TextDecoder`、`WebAssembly.compile`、`Blob` 等，整块要等所有 box 都不用才能释放。
- 按块写时复制（大文件改一小段不整份复制），需要改 memfs 的存储结构。
- 链式层：从层启动的 box 导出时只写相对那一层的差异。
- 远程协议的 `snapshot.export`（层的字节经 DATA 帧给服务器，之后用 URL 让页面启动）。
- 防篡改：索引里给每块记 SHA-256，嵌入方钉住头加索引的哈希（如 `snapshot: { url, integrity }`），按需读也能验证。
