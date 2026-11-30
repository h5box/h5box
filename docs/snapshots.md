# 快照：检查点、回滚与克隆

> 状态：已实现（`src/kernel/snapshot.ts`），单元、Node 集成、Chromium 三层测试覆盖。
> 数字是本容器上的量级参考。

嵌入方（agent 的模型循环在 box 外面）要的三件事：

1. **检查点与回滚**：试一种做法之前记下文件系统，不行就退回去。
2. **从准备好的环境起步**：项目与依赖装好一次，存成快照（Blob、文件或 URL），以后每次启动、每个标签页、别的设备都从它起步，按需加载。
3. **克隆**：同一页面里从当前状态起多个 box（并行的 agent），未改动的数据共享。

**范围**：快照只管 box 自己的根文件系统，挂载上的东西（用户磁盘、OPFS、`local` 子目录）不在内。也不含进程状态。唯一的例外是导出：它把 `local` 子目录当时的样子一并带上，从它启动的 box 在同一路径挂上目录时接回（见“`local` 子目录”；落在卷里的不带）。

## 用法

```ts
const cp = await box.snapshot();                  // SnapshotInfo：{ id, time, inodes, recorded, bytes, ms }
await box.restoreSnapshot(cp.id);                 // 默认先结束全部进程；{ processes: 'keep' } 保留
await box.dropSnapshot(cp.id);
await box.listSnapshots();
const { blob, sha256 } = await box.exportSnapshot(cp.id); // null：当前状态；{ compress: false }：快、不压缩；sha256：层的摘要
const b2 = await boot({ rootfs: '/rootfs.h5img', rootfsSha256, snapshot: blob, snapshotSha256: sha256 }); // 或 URL、字节；box.mountImage(blob, { sha256 }) 同理；两个摘要可不给（见“格式与完整性”）
const b3 = await box.clone({ hostname: 'worker-2' });              // 同样的镜像 + 当前状态，选项可覆盖
```

- `box.usage().box.snapshotBytes`：检查点独占的字节，计在 `fsBytes` 里（见“记账”）。
- 每个 box 最多留 64 个检查点（`MAX_SNAPSHOTS`，常量）：到顶时 `snapshot()` 报 `ENOSPC: a box keeps at most 64 snapshots: drop one first`，先放掉一个；导出当前状态（`exportSnapshot(null)`、克隆）用的临时那个不算。
- `box.clone(overrides)`：内核记着这个 box 挂过的每个普通镜像的来源（URL、Blob、字节），克隆按同样顺序挂上它们，再挂一层不压缩导出的当前状态。启动选项默认沿用这个 box 的；挂载（卷也在内）不跟着克隆。只有经 `boot()`（浏览器）或 `bootH5Box()`（Node）启动的 box 能克隆。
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
- **不在内的**（建立时不记，回滚不动，导出不带）：挂载点及其下的一切（`/dev`、`/proc`、外部存储、tmpfs、`local` 子目录）；`/tmp`、`/run`；易失文件。易失的判断只有一处（`snapshot.ts` 的 `isVolatile`：`VOLATILE_PATHS` 或 `MemFile.volatile`，如 fetch 网络每次启动写的 CA）：快照不带、回滚不动；导出既不写它也不为它写 whiteout，下层的文件透上来，留给下次启动扩充。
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
- 节点数（`fsFiles`）同一做法：建检查点时记下它持有的节点，之后删掉的照样计着（`snapshotFiles`），回滚、放掉时随同一遍扫描重新数；`df -i` 算作已用。

### 回滚

把记录放回原来的 inode：属性、内容（`thaw`：仍是那块缓冲区就不动，否则换回并标 `shared`）、目录项（不在内的名字保留现状）；不在树里的 inode 链接数归零（打开着的还能读写，同被删除的文件）；检查点之后才建的挂载点，若路径上的目录被回滚掉了，补回路径。改动发 inotify 事件。开着审计时（[audit.md](audit.md)），检查点与回滚各记一条，回滚放回的文件不逐条记。

### 导出：快照就是一层镜像

导出、存储、从快照启动、克隆是同一个机制：快照导出成 `.h5img`（版本 3），一层叠在基础镜像上的差异（格式见下）。

- **差异相对“基础”**：内核把自己生成的基础系统登记为基础（`markBaseSystem`），之后挂的普通镜像也是基础；层不是。位置、属性、内容来源都没变的基础项不写；基础有、快照没有的名字写 whiteout；不在原位的目录写成不透明的整目录；内容仍是基础镜像那段的文件（改了名、改了权限的大文件）写成对下层的引用，不复制内容。硬链接的 inode 有一个名字要写，就把所有名字都写进去。
- **压缩**：`compress: true`（默认）每块 deflate，存起来、传到别的设备时用；克隆用 `compress: false`，快几倍到十倍。压缩不在内核线程上做：浏览器里交给辅助 Worker（`src/kernel/packer.web.ts`，最多 min(4, 核数 − 1) 个，各跑 `CompressionStream`，空闲 10 s 结束；页面的策略不许 `blob:` Worker 时退回内核线程），Node 里是 `zlib.deflateRaw`（libuv 的线程池）。各块并行压缩，导出期间 box 照常应答。
- **基础换了**：层只能挂在它记下的那些镜像之上，缺一个就 `EINVAL`（说明缺哪个 id）。发布新版基础镜像时，旧快照要么继续配旧镜像（不可变的 URL），要么在新镜像上重做。
- 从层启动的 box 再导出，仍是基础之上的一层（层里来的内容再写一遍），不链式叠加。

### 从快照启动

`boot({ rootfs, snapshot })`：先挂基础镜像，再挂层（`mountImage` 认出层：核对下层都在、摘要与层里记的相同，再按 whiteout、不透明目录、引用填进内存文件系统），文件内容第一次打开时才读。来源：Blob（页面选的文件、OPFS 里的文件、IndexedDB 里的 Blob，都按 slice 读，不整份进内存）、URL（同基础镜像：Range 请求加 Cache API）、字节。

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
- **接回**：层挂上时 `local` 表先存在内核里（`imagefs.ts`）。之后 `mount()` 一个本地目录，其 `local` 规则匹配到这些路径时，`ExtFs.localDir()` 用存下的树代替空目录：磁盘上有这个目录的，在列出它时接；没有的（多数情况，`node_modules` 只在 box 里），在读它的父目录（或 box 建它的父目录）时接。文件是惰性的，读到才从层里取。每棵只接一次：接过以后删掉再 `mkdir` 得到空目录（`npm ci`）。
- **没挂的带下去**：从这个层启动、还没挂目录的 box 再导出，没接走的照原样写进新层。挂目录时 `local` 规则不匹配，就不接，留着。
- 路径按挂载时写的比（去掉 `.` 与 `..`，不跟符号链接）。内容过时（锁文件后来变了）由 npm 自己调和。
- **落在卷里的**（目录挂载给了 `localVolume`，[volumes.md](volumes.md) 的“目录挂载的 local 子目录”）：卷不进快照，导出不带它们；这样的挂载也不接快照存着的（卷是它们唯一的来源），没接走的照旧由下一次导出带下去。没给 `localVolume` 的照旧。

## 格式与完整性

`.h5img` 版本 3（`image.ts` 开头有完整说明），普通镜像与层同一个版本号，读的一方只按“版本 3 / 以前”分支：

- 块表每块 `[存储长度, 存储形式的 SHA-256]`（64 个小写十六进制数字），头里原来的 u32 是存储形式的索引的 SHA-256 的前 4 字节（没给摘要时核对索引有没有坏）。版本 1、2 的块表是 CRC-32，头里是 0（版本 1）或索引的 CRC-32（版本 2），照常读：浏览器里已有的缓存、v0.1.0 导出的快照都还能用；CRC 的代码只为读它们留着。v0.1.0 的 box 读不了版本 3（`EINVAL: not a valid h5img image: unsupported version 3`），新导出的快照与新打的镜像要配新版本的 h5box。
- 层：索引里有 `lower`（叠在哪些镜像之上，按 id）就是层（版本 2 一定是层，版本 1 一定不是），版本 3 的层还有 `lowerSha256`：每个下层的摘要，与 `lower` 一一对应。项多四个键：`w`（whiteout：下层这个路径上的东西删掉）、`q`（不透明目录：替换下层的目录而不是合并）、`k`（只为子项而在的目录：下层的保留自己的属性）、`b`（文件内容在第 b 个下层镜像里，`o` 是那里的偏移）；索引还可以有 `local`（box 里绝对路径 → 一棵普通的目录树，不许 `w`、`q`、`k`、`b`，硬链接的键各树自己编号，内容在同一内容流里）。
- **镜像的摘要**：文件开头到索引结束（头 + 存储形式的索引）的 SHA-256。块的 SHA-256 在索引里，索引在摘要里，所以给了摘要，读到的每个字节都追得到它。盖住头，是因为数据区从哪里开始也写在头里。演示镜像的索引从 71 602 字节变成 91 824 字节（650 块，每块多约 31 字节；用 base64 是每块约 29 字节，只省 7%，所以用十六进制，与 `sha256sum` 的写法一致），仍在第一次读的 256 KiB（`HEAD_PROBE`）里，打开镜像还是一个请求。
- 写：`tools/mkimage.mjs`（`buildImage` 的结果与命令行都给摘要）、浏览器里的 `encodeImage`（导出快照，`ExportInfo.sha256`）都写版本 3。SHA-256 一律用 `crypto.subtle.digest`（`mkimage` 在 Node 里用 `node:crypto`）：box 能跑的地方都有它，因为共享内存要跨源隔离，跨源隔离只给安全上下文，`crypto.subtle` 也正是安全上下文才有（Chromium 153 实测：`http://<非回环地址>` 上 COOP、COEP 不生效，页面与 Worker 都没有 `SharedArrayBuffer` 也没有 `crypto.subtle`）。精简 box 不读镜像。

**给了摘要时**（`boot({ rootfs, rootfsSha256, snapshot, snapshotSha256 })`、`box.mountImage(image, { sha256 })`，Node 下 `mountImage(kernel, bytes, { sha256 })`）：

- 头和索引先算摘要再用，对不上 `mountImage()`（因而 `boot()`）以 `EIO` 失败，消息里有实际值和期望值：`EIO: <url>: the SHA-256 of the image's header and index is <实际>, not <期望> as given`。
  它们第一次从服务器来（见下面“没给摘要时”）；读到、核对过之后，按摘要存进 Cache API（键 `/.h5box-image/pinned/<摘要>?<URL>`，正文就是头加索引，别的什么也不带）。
  下次挂载先取它：正文的 SHA-256 等于摘要才用，这时**不为头发请求**（`boot()` 在页面一侧也先看一眼有没有，有就不预取）；对不上（别的镜像的头、改了一个字节、截短）丢掉、照旧向服务器要、要到的再存回。
  同源的 JS 写得到这条记录，所以除了由摘要钉住的正文什么都不存、不认：文件的长度取头里记的（摘要管着头），记录上另带的东西不看。
  这个 URL 上的镜像换了（记“块是哪个镜像的”那一条变了）时，别的摘要名下存的头与旧的块一起删掉。
  服务器上的镜像换了而摘要没换：从缓存启动时头不再问服务器，第一次读块时才发现——文件长度与头里记的不同是 `EIO: <url> changed on the server; reload`
  （与运行中文件被换掉同一条检查），长度碰巧相同是那一块 `image chunk N is corrupt`；不是挂载时的两个摘要。
- 每一块用之前按索引里的 SHA-256 核对：缓存里的对不上就丢掉、从源取（内核日志记第一块）；源来的对不上，那次读 `EIO: image chunk N is corrupt`（同以前 CRC 的做法），box 照常运行。
- 镜像是版本 1、2（块只有 CRC-32）就拒绝：`EINVAL: … the image is of version 1, whose chunks have no SHA-256: a SHA-256 cannot pin it; write it again …`，哪怕给的正是它的头和索引的摘要。层的下层是版本 1、2 也拒绝（`EINVAL: the snapshot is pinned by its SHA-256, but image <id> below it is of version 1, whose chunks have none`）。
- 摘要是 64 个十六进制数字，大小写都收；别的（短了、多了空白或换行、`sha256-…` 写法、不是字符串）`EINVAL`，什么也不读。`boot()` 在起 box 之前就查，`rootfsSha256` 没有 `rootfs`（`snapshotSha256` 没有 `snapshot`）也是 `EINVAL`。
- `box.clone()` 按原来的摘要再挂同样的镜像；`ImageInfo` 带 `version` 和 `sha256`（读到的头和索引的摘要）。

**没给摘要时**：版本 3 照样按 SHA-256 核对每一块，头里的 4 字节核对索引。头和索引不放进 Cache API，每次打开都向服务器要（`HttpSource.revalidate`：`fetch(…, { cache: 'no-cache' })`；
`boot()` 在起内核 Worker 的同时由页面发这个请求，把 206 的字节、`ETag`、`Content-Range` 随挂载交给内核，内核当作自己第一次读的结果、核对一条不少，有任何不对就丢掉自己再读；
不是 206 或失败时页面不交，内核自己读，请求与以前一样；用 frame 时镜像在 frame 里读，页面不预取），服务器说没变（304）时由浏览器的 HTTP 缓存给出上次收到的那份。同源的脚本写得到 Cache API，写不进 HTTP 缓存，所以缓存里怎么改，box 跑的都是服务器上的镜像（单元测试与浏览器步骤 `12-image-integrity` 实测：缓存里放上另一个镜像的头、索引与块，`X-Image-Id` 写成它的，ETag 照旧，读到的仍是原样，Chromium 里服务器只回一个 304）。块仍在 Cache API 里，按这样读到的索引逐块核对；缓存里另记一条“这个 URL 的块是哪个镜像的”（`/.h5box-image/head?<URL>`，空正文，`X-Image-Id`），镜像换了版本时据此删掉旧块，被改了只会多删、多读。这时信的是服务器：服务器上的镜像换了，box 就跑新的。

剩下的（推出来的标“推断”）：

- **Firefox、WebKit**：Firefox 只有 `bytes=0-` 这样的 Range 走 HTTP 缓存，WebKit 的 NetworkCache 不存 Range 响应（读的源码），所以那里每次启动重新下载第一次读的 256 KiB，代价是下表“每次从服务器读”一栏；给了摘要的嵌入方不付这笔（头在 Cache API 里，上面“给了摘要时”）。Firefox 实测如此：工作站的 Firefox 155 上重载时头和索引重新下载（206，262 144 字节；11-27 门槛 2da3268 的 `run.mjs` 重载一步）；WebKit 没实测。对错不受影响。
- **版本 1、2 的镜像**：块只有 CRC-32，缓存里的块照样换得掉（上表那行），重新写成版本 3 才堵上。
- **删掉、塞满缓存**：只是多读，是拒绝服务，换不掉镜像。
- **这个源上的 SW**：脚本只能是服务器上的（推荐的部署里只有 `portal.sw.js`），它只接 Portal 的地址和 Portal 里的文档、Worker 的请求，镜像的请求原样交给网络，同样经 HTTP 缓存。推断还有一条：SW 重启后从 Cache `h5box-portal-clients`（同源写得到）读回客户端表，写进内核 Worker 的客户端 id，镜像的请求就会被转给某个 box 的端口；这个 id 是浏览器随机给的，页面拿不到。给了摘要，这条也以 `EIO` 失败。
- **服务器与 h5box 的脚本**：换得了它们的人不在这件事里（[architecture.md](architecture.md) 的“启动时读、同源 JS 写得到的东西”）；摘要只钉镜像。

**层与下层**：层的索引按 id 和摘要记下每个下层；挂层时下层要已挂上，而且读到的下层的摘要要等于层里记的（不论给没给层的摘要；对不上 `EINVAL: the snapshot goes over image <id> of SHA-256 <记下的>; the one mounted has <实际的>`）。所以给了层的摘要，整个栈都追到这一个值：层的索引钉住下层的摘要，下层的摘要钉住下层的块。服务器上的下层不是层记下的那个时，给了 `rootfsSha256` 在挂下层时就失败（`EIO`，两个值），没给则到挂层时失败（上面的 `EINVAL`）。

**本地存的快照**（嵌入方存在 box 所在的源的 OPFS、IndexedDB 里的导出；box 自己不往存储里写快照）：能纳入，做法就是导出时记下 `ExportInfo.sha256`、启动时作为 `snapshotSha256` 给回去（浏览器步骤 `12-image-integrity`：存在 OPFS 里的快照改一个字节，启动以 `EIO` 失败）。条件是摘要存在 box 的源上的 JS 写不到的地方：用 frame 时嵌入页面在另一个源上，它的存储、代码、服务器都行；不用 frame 时只能写在嵌入方的代码里或放在服务器上（这个源上的存储都写得到）。内存里的检查点（`box.snapshot()`）只在内核 Worker 的内存里，同源 JS 碰不到，不需要摘要；克隆用的不压缩导出也只在内存里。卷不是快照，摘要钉不住它（它的层由清单里的摘要核对，防得了损坏，防不了改得了存放处的人），见 [volumes.md](volumes.md) 的“信任”。

从 URL（或文件、Blob）启动时各种损坏与改动怎样发现（`tests/unit/image.test.ts` 的“images pinned by SHA-256”、`tests/unit/snapshot.test.ts` 的“a snapshot from a URL”逐项验证，浏览器里是步骤 `12-image-integrity`）：

| 情形 | 何时发现 | 结果 |
| --- | --- | --- |
| 文件被截短（数据区里） | 挂载前：文件长度与头里记的不符 | `EINVAL: not a valid h5img image: the file has N bytes, its header says M` |
| 截在索引里 | 挂载前 | `EINVAL: … truncated index` |
| 索引的任一字节变了 | 挂载前：头里的 4 字节（版本 3：SHA-256 的前 4 字节；版本 2：CRC-32）；给了摘要时先是摘要 | `EINVAL: … the index does not match its SHA-256`；给了摘要：`EIO`（两个值） |
| 索引能解开但内容不对 | 挂载前：逐字段核对（名字、类型、范围、深度、块表与数据区、对下层的引用不越界） | `EINVAL: … bad …` |
| 某一块的字节变了（服务器上） | 读到那块时：块表里的 SHA-256 | 那次读 `EIO: image chunk N is corrupt`；box 照常启动，别的文件照常读 |
| 缓存里的一块被改、CRC-32 补齐（补 4 个字节） | 读到那块时 | 版本 3：丢掉、从源重取那一块（一个 256 KiB 的 Range），读到的是原样；版本 1、2：照收，程序读到被改的字节 |
| 缓存里改成另一个镜像：原来存头和索引的地方放上它的（ETag 照旧）、`X-Image-Id` 写成它的、它的块放进去 | 不用发现：头和索引不从缓存读 | 给没给摘要，读到的都是服务器上的镜像；另一个镜像的块随后删掉，缓存里被换的块按 SHA-256 发现、重取 |
| 给了摘要：缓存里按摘要存的头被换成别的镜像的、改了一个字节、截短 | 挂载时：算出的 SHA-256 不是摘要 | 丢掉，向服务器要，读到的存回；`boot()` 与挂载照常成功 |
| 给了摘要：缓存里那条记录另带了别的（响应头里写上长度、ETag 之类） | 不用发现：只认正文 | 照常从缓存打开，读到的是钉住的镜像 |
| 服务器上的镜像不是钉住的那个 | 给了摘要：打开时 | `EIO: <url>: the SHA-256 of the image's header and index is <实际>, not <期望> as given`，`boot()` 失败 |
| 给了摘要，镜像（或层的下层）是版本 1、2 | 打开时 | `EINVAL`：摘要钉不住只有 CRC 的块 |
| box 运行中服务器上的文件被换掉 | 下一次请求：每个响应核对 ETag 与总长 | `EIO: <url> changed on the server; reload` |
| 叠在别的基础镜像上 | 挂载前 | `EINVAL: the snapshot goes over image <id>, which is not mounted` |
| 下层换成同 id 的另一个镜像（改过的头与索引） | 挂层时：下层的摘要对不上层里记的（版本 3 的层） | `EINVAL: the snapshot goes over image <id> of SHA-256 …; the one mounted has …` |
| 缓存里的块坏了（没给摘要） | 读到那块时 | 不报错：丢掉它，从源重新取 |

**以前的 CRC**：对意外损坏够（漏掉随机损坏的概率约 2⁻³²），对存心改不够：补 4 个字节就能让一块的 CRC-32 对上（`tests/unit/image-forge.ts` 的 `forgeCrc`：CRC-32 对 GF(2) 是仿射的，解一个 32 × 32 的方程组），连索引一起改则什么都发现不了。版本 3 的块换成 SHA-256；没有嵌入方给的摘要时，索引就是服务器给的那份（“没给摘要时”），钉不住服务器。

**代价**（Chromium 153，本容器 4 核，`npm run build && node tests/e2e/integrity-bench.mjs`：每格三次取中位数，表里是几次运行的中位数的范围；改前是同一脚本在改动前的树上，镜像是版本 1）：

| | 改前（版本 1，CRC-32） | 版本 3，没给摘要 | 版本 3，给了摘要 |
| --- | --- | --- | --- |
| 启动到 shell（演示镜像 50.6 MiB、650 块；`boot()` 加一条 `sh -c 'echo'`），缓存空 | 140–149 ms | 137–152 ms | 128–149 ms |
| 同上，缓存满 | 131–138 ms | 122–132 ms | 141–150 ms（交替跑时 119–132 ms，没给的 118–144 ms） |
| 读一个 50 MiB 镜像的全部块（200 块不可压缩，50 个 1 MiB 文件），缓存空 | 681–711 ms | 667–743 ms | 670–771 ms |
| 同上，缓存满 | 321–334 ms | 313–350 ms | 324–359 ms |

看不出差别，几次运行之间的起伏比它大。一块 256 KiB：`crypto.subtle.digest` 在 Chromium 的 Worker 里 0.17 ms（约 1.5 GB/s），原来 JS 写的 CRC-32 是 0.21 ms；Node 里依次算 0.28 ms、并发 0.17 ms，CRC-32 0.29 ms。头和索引的摘要多算约 90 KiB，不到 0.1 ms。导出快照时每块多算一次 SHA-256（按上面的速度估算，200 MiB 约 0.1–0.2 s，没有实测）。

**头和索引每次向服务器要的代价**（11-27，Chromium 158，本容器；口径同上表，加一行 DevTools 限速的缓存满启动，它也管内核 Worker 的请求。镜像是同规模的代用品：BusyBox 加填充，54.2 MiB、597 块、索引 99 576 字节，因为这里拿不到发布的程序。改前、改后各两轮交替跑，表里是两轮中位数的范围；“每次从服务器读”是比较时的原型：不用 HTTP 缓存，每次都下载第一次读的 256 KiB，Firefox、WebKit 推断就是这样，它那一栏是原型脚本五次的中位数，同一脚本量的改前依次是 148 / 137、131 / 122、215 / 206 ms）：

| 启动到 shell（没给摘要 / 给了摘要） | 改前（头和索引在 Cache API） | 现在（HTTP 缓存重验） | 每次从服务器读 |
| --- | --- | --- | --- |
| 缓存空 | 161–163 / 141–158 ms | 145–152 / 147–149 ms | 141 / 141 ms |
| 缓存满 | 140–154 / 139–155 ms | 129–149 / 148–150 ms | 142 / 136 ms |
| 缓存满，40 ms、10 Mbit/s | 207–218 / 210–218 ms | 194–217 / 203–211 ms | 422 / 418 ms |
| 缓存满时服务器每次发的 | 一个 304，0 字节 | 同左 | 一个 206，262 144 字节 |
| 断网（页面已载入） | 起不了：约 2 ms 失败 | 同左 | 同左 |

Chromium 里与改前分不出来；读 50 MiB 的两行也一样（缓存空 586–647 → 532–631 ms，缓存满 305–316 → 289–319 ms）。断网本来就起不了：h5box 的 Worker 脚本每次也向服务器要（`Cache-Control: no-cache`），三种做法一样；只有镜像的服务器连不上时，三种都约 50 ms 以 `EIO: cannot fetch <url>: Failed to fetch` 失败，不挂起。

## 安全边界

- **导出的快照按敏感数据对待。** 它带走 box 根文件系统里的一切：私钥（`~/.ssh`）、令牌（`~/.npmrc`、`~/.git-credentials`、`.env`）、shell 历史、数据库。层文件不加密；存储、上传、放到 URL 上、交给别的设备之前，嵌入方要像对待用户的磁盘一样决定，必要时先问用户。
- “不在内”的规则不是过滤器：秘密放在 `/root` 下就会被带走。不想进快照的东西放在挂载里（OPFS、本地目录）或 `/tmp`。
- 从别人给的快照启动，等于用别人的根文件系统：它能替换 `/bin` 里的程序、`/etc/profile`。只在 box 的沙箱里运行，信任程度同基础镜像。格式核对保证坏的索引伤不到内核，不保证内容可信；摘要（`snapshotSha256`）保证的是“就是记下摘要时的那个快照”，同样不是内容可信。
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

Chromium 的内核堆是 DevTools 协议的 `Runtime.getHeapUsage`（已用的堆加 ArrayBuffer，先回收）；“浏览器”是它全部进程的 RssAnon + RssShmem。镜像格式、按需读、块缓存都是现成的（`image.ts`）；新写的只有内核里只用 Web API 的写出器（`encodeImage`，id 随机，不对整份内容求哈希）和 Blob 来源（`BlobSource`）。CRC-32 顺带改成按 8 字节查表，从 363 MB/s 提到 810 MB/s，读写都受益。

## 测试

- `tests/unit/snapshot.test.ts`（Node，不需要 demo/apps）：随机改动（写、追加、截短、删、建、改名含整目录、chmod、chown、utimes、硬链接、符号链接）途中取 6 个快照，打乱顺序逐个就地回滚，树逐项相同，每一步随改动记的账与重数一遍相同；导出（压缩与不压缩）在新内核里挂在同一镜像上树相同；从层启动的 box 再导出仍是一层；共享与写时复制；`fsBytes` 的账（写时复制与删除时转给检查点、没地方时 `ENOSPC` 且文件不变、回滚与放掉时退还、挪到 `/tmp` 的仍算文件的）；不在内的名字与易失文件；导出只含差异；下层不在时拒绝；从 URL 启动时的截短、索引与块的损坏、服务器上被换掉、叠在别的镜像上，以及 `mkimage --check`；`local` 子目录（假目录句柄）：导出后在新内核里挂同一路径接回（磁盘上有的与没有的、符号链接、硬链接、权限、大文件），只接一次，没挂的 box 再导出带下去，规则不匹配不接，导出途中改文件写出的是开始时的内容且复制的那份导出完退还，`local` 表的核对。
- `tests/unit/agent.test.ts`、`agent-remote.test.ts`：给模型的检查点工具（默认关、上限、只能回到自己的）、`snapshot.*` 与不允许时的拒绝；服务器只列出、回到、放掉自己建的（页面的按没有拒绝，重连后仍认），页面能回到、放掉服务器的。
- `tests/integration/snapshot.test.ts`（Node，需要 BusyBox 与 git，没有就跳过）：git 项目试错后回滚；`kill` 与 `keep`；agent 的 shell 回到原目录；不在内的东西不进导出；fetch 网络扩充的证书包（真实的 `/etc/ssl/certs/ca-certificates.crt`，易失）：回滚不动、导出既不带也不写 whiteout，从导出启动的 box 拿到镜像原来的那份、有网络时并入自己这次的 CA；从导出启动两个 box 各改各的；模型经本地与内存连接建检查点并回滚；`box.clone` 与克隆的克隆。不需要 demo/apps 的：64 个的上限（页面到顶报 `ENOSPC`，模型的工具留 10 个并说明为什么建不了）；真实 box 上服务器碰页面的检查点得到的答复与不存在的 id 相同。
- `tests/e2e/steps/82-snapshots.mjs`（Chromium）：页面里另起的 box 上检查点、试错、回滚；导出后从 Blob、OPFS 里的文件、另一个源上的 frame 里启动；`box.clone()`；OPFS 目录挂载里的 `local` 子目录随导出接回、磁盘上始终没有它。
- 摘要（“格式与完整性”）：`tests/unit/image.test.ts` 的“images pinned by SHA-256”：版本 3 的写法；v0.1.0 写的版本 1 与改写回版本 1 的镜像照常读；缓存里一块被改、CRC-32 补齐，版本 3 发现并只重取这一块，版本 1 照收；缓存里放上另一个镜像的头、索引与块、记它的 id，给没给摘要读到的都是服务器上的、另一个的块删掉；服务器上的镜像不是钉住的那个 `EIO`（消息带两个值）；版本 1 带摘要 `EINVAL`；不合法的写法 `EINVAL` 且不发请求。`tests/unit/snapshot.test.ts` 的“a snapshot from a URL”：层记下下层的摘要，钉住的层在钉住或没钉住的下层上照常；服务器上被改的层 `EIO`；同 id 的另一个下层（改写过的索引）不论钉不钉都 `EINVAL`；版本 1 的下层上的层能挂、钉不住；v0.1.0 的版本 2 层照常读、钉不住；克隆按原来的摘要再挂、经 API 不合法的写法 `EINVAL`。`tests/integration/rootfs.test.ts`：`mkrootfs` 打印的摘要与 `buildRootfs` 的结果、`od`/`head`/`sha256sum` 算出的相同，`mkimage --check` 读三种版本的输出、`--sha256` 的三种结果。浏览器步骤 `tests/e2e/steps/12-image-integrity.mjs`（见“格式与完整性”）；量具 `tests/e2e/integrity-bench.mjs`。
- 量具：`tests/e2e/snapshot-fixture.mjs`、`tests/integration/snapshot-bench.ts`、`tests/e2e/snapshot-bench.mjs`。

## 限制

- 写时复制按整个文件：检查点之后第一次改一个大文件要复制它（64 MiB 约 60 ms，内存翻倍到检查点放掉为止）。
- 建检查点、回滚都要扫一遍整棵树（3 万个 inode 约 30 ms），不随改动量变小。
- 压缩导出比不压缩的慢约十倍（200 MiB：Node 3.3 s、Chromium 5.6 s），所以克隆用不压缩的。
- 克隆之间已读的内容不共享；层只叠在一组基础镜像上，不链式叠加。
- `local` 子目录只随导出，不进检查点；导出写的是它现在的样子，不是那个检查点时的。按挂载路径接回，换了路径不接。落在卷里的不随导出。

## 以后

- **零复制克隆**（克隆之间连已读的内容也共享），两条路，估计各 1–2 天，等有真实的并行 agent 负载再定：
  1. 几个 box 共用一个内核 Worker：克隆就是把记录树建成另一棵 inode 树、缓冲区共用（写时复制已有），约 30–50 ms。代价是这些 box 的系统调用排在一个线程上，还要改 Worker 的消息路由；Node 宿主里几乎现成。
  2. 内容放进 SharedArrayBuffer，各内核 Worker 的文件指向它的切片。代价是 SAB 视图交不给 `TextDecoder`、`WebAssembly.compile`、`Blob` 等，整块要等所有 box 都不用才能释放。
- 按块写时复制（大文件改一小段不整份复制），需要改 memfs 的存储结构。
- 链式层：从层启动的 box 导出时只写相对那一层的差异。
- 远程协议的 `snapshot.export`（层的字节经 DATA 帧给服务器，之后用 URL 让页面启动）。
