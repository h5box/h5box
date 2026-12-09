# 持久卷：box 自己的、跨刷新保留的文件系统

> 现状：提供独立卷（`box.mount(path, { type: 'volume', store, key, compress?, size? })`）与目录挂载的持久本地子目录（`localVolume`）。程序在内存文件系统（`VolumeFs`）里读写，内核后台按 64 KiB 块差异成批写入 `.h5img` v3 层并分级合并，再次挂载按需读回。实现见 [`src/kernel/fs/volume.ts`](../src/kernel/fs/volume.ts)、[`src/kernel/fs/extfs.ts`](../src/kernel/fs/extfs.ts)（`LocalDirs.kept`）、[`src/shared/volume-store.ts`](../src/shared/volume-store.ts)、[`src/api/h5box.ts`](../src/api/h5box.ts)、[`src/api/volume-store.ts`](../src/api/volume-store.ts)（IndexedDB）、[`src/node/volume-store.ts`](../src/node/volume-store.ts)（宿主目录）。目录挂载见 [local-dir.md](local-dir.md)，层格式与快照见 [snapshots.md](snapshots.md)，配额口径见 [limits.md](limits.md)。

## 为什么与设计取舍

装依赖、解包、`git checkout` 涉及上万个小文件。逐文件的目录挂载每个文件都要跨内核并等 `close` 落盘，这是与盒外实时共享的固有代价——在逐文件共享语义下即使合批最多也只省几倍，无法弥合目录句柄（5–7 ms）与内存文件系统（32 µs）之间两个数量级的差距（实测对照）：

| 做法 | 数字（既有实测） |
| --- | --- |
| 内存文件系统建一个小文件 | 32 µs |
| 目录句柄挂载建一个小文件 | 5–7 ms |
| 快照层，2 万个文件、200 MiB | 写出 0.5 s（不压缩）；从它启动 0.2 s，+38 MiB，按需读 |
| 已移除的逐文件持久化（`persist`），同数据 | 存 0.7 s；恢复 1.4 s，全量读进内存，+225 MiB |

核心原则：**把“程序在哪儿读写”与“数据存在哪儿”分开**——仅需与盒外实时共享的少量文件走目录挂载，其余（缓存、依赖、构建产物、家目录）放卷里，不必按名字逐条拆分。四项既定取舍：

1. **不走“逐文件目录挂载合批”路线**：合批最多省几倍，无法消除与盒外实时共享的跨层开销，因此另建分层内存卷与目录挂载分工。
2. **存放处由嵌入方提供**（`VolumeStore`）：支持自带 `indexedDbVolumeStore`（浏览器）、`hostDirVolumeStore`（Node）或自定义实现；**不提供 OPFS 卷存放实现**。
3. **严格单写者**：同一个 `key` 已被其他 box 挂着即 `EBUSY` 拒绝，不提供只读视图。
4. **不保留旧 `persist` 兼容代码**：旧 `storageKey`/`persist`、`enablePersistence()`、`persistStore` 已彻底移除（整系统跨刷新用快照 [snapshots.md](snapshots.md)）。浏览器里遗留的旧库名 `h5box:<storageKey>`（演示页 `h5box:h5box-demo`，带 `?rootfs=` 的为 `h5box:h5box-demo:<镜像路径>`，位于 box/frame 源）h5box 不读、不迁移、不清，需要清理时由嵌入方自行 `indexedDB.deleteDatabase()`。

## 存放处协议、内置实现与跨源坑

接口定义与端口代理见 [`src/shared/volume-store.ts`](../src/shared/volume-store.ts)（`VolumeStore` 含 `list`/`get`/`put`/`delete` 与可选条件写 `putIf`；`isVolumeStore` 校验这四项为函数且 `putIf` 若给出必为函数，否则 `EINVAL`）。

- **为何用 `Blob` 而非字节数组（自写存放处避坑）**：浏览器把 IndexedDB 里的大 `Blob` 直接落盘为文件，Node `hostDirVolumeStore` 经 `fs.openAsBlob` 映射文件，内核读层只按 `Blob.slice()` 分片取块而不整份载入内存。自写 `VolumeStore` 若在 `get()` 里把整层读进内存再包 `Blob`，会失去按需读优势并导致内存暴涨；这也是下文 WebKit 无痕退回存 `ArrayBuffer` 造成每层多拷一份的根因。
- **跨进程 Blob 交接避崩（`shared/handoff.ts`）**：浏览器中内核在 Worker，存放处留在嵌入页经 `MessageChannel` 服务（`serveStore`/`portStore`，Node 同线程直传对象）。`serveStore` 对 `get()` 返回值统一包一层 `new Blob([blob])`（零拷贝按引用），内核绝不直接拿存放处原始对象——绕开 frame 模式下 Chromium 切片嵌入页 IndexedDB `Blob` 偶发因 Mojo `Bad blob references` 杀掉 frame 渲染进程（[architecture.md](architecture.md)“浏览器差异”缺口 18）。页面不信任来自内核的请求（非字符串名、非 `Blob` 参数即 `TypeError`；`get` 返回不可克隆对象即 `DataCloneError` 而不挂起）。
- **`putIf` 协商与四方法退路**：`serveStore` 在存放处未实现 `putIf` 时省略该处理器，但 `portStore` 仍暴露 `putIf`；内核首次提交调用时捕获 `TypeError: no store call putIf` 后置 `noPutIf = true`，退回 `checkWriter` + `put`（留有核对到写入之间的并发窗口，且不再清扫未知孤层）。自写 `putIf` 返回非布尔值以 `EIO` 失败。
- **`indexedDbVolumeStore(name)` 暗坑**（[`src/api/volume-store.ts`](../src/api/volume-store.ts)）：
  - `putIf` 须在开 IDB 事务**前**先将 `data`/`expected` 读成 `ArrayBuffer`（事务内 `await Blob.arrayBuffer()` 会令浏览器自动提交事务而报 `TransactionInactiveError`）；经 `putIf` 写的清单以 `ArrayBuffer` 存入以便后续在单次 `readwrite` 事务内同步比对。旧版本写成 `Blob` 的清单首次 `putIf` 先在事务外比对字节、再进事务核对 `cur.size` 后升级为 `ArrayBuffer`。
  - **WebKit 无痕会话**：IndexedDB 存 `Blob` 抛 `UnknownError`（Chromium/Firefox 无此限）；`put` 首次遇到后将该 `indexedDbVolumeStore` 实例切换为存 `ArrayBuffer`（实例闭包标志 `asBytes`，该实例后续写入均存字节），`get` 包装回 `Blob`——卷照常工作，但每层内存多拷一份且数据随会话结束即失。
  - 事务带 `durability: 'strict'`；遇 `versionchange`（别处删库/升级）或 `onclose` 主动放开连接、下次重开。
- **`hostDirVolumeStore(dir)` 暗坑**（[`src/node/volume-store.ts`](../src/node/volume-store.ts)）：`put` 写 `.put-<随机>` → `fsync` → 原子 `rename`；`putIf` 借 `.lock-<name>`（`O_CREAT|O_EXCL`）跨进程串行比对改名，锁文件按墙钟 `mtimeMs` 超过 10 s 视为陈旧回收，等待超时 30 s 报 `EBUSY`。空名、`.` 开头或含 `/`/`\`/`\0` 报 `EINVAL`；`.` 开头文件不计入 `list()`。
- **frame 模式下锁源与存放处源分离**：frame 模式端口直连内核 Worker（不经 frame 主线程），存放处仍在**嵌入页源**，但 Web Lock（`h5box-volume:<key>`）落在**内核所在源（frame 源）**。多站点共用同一 frame 源时，相同 `key` 会跨站互相 `EBUSY` 挡住，部署时须给 `key` 加站点前缀。
- **选项与精简 box 边界**：挂载在 `/` 报 `EINVAL`；`mount()` 第三参数给 `readOnly: true`、`writable: 'granted'`、`git: true` 均报 `EINVAL`（默认值不报错）。精简 box（`fallback: 'lite'`）对 `type: 'volume'`、`localVolume` 及 `volumeStatus` 一律 `EOPNOTSUPP`（`ENOTSUP`，95），两种 box 共用的数据放目录挂载。

### 页面的生命周期

- **自动落盘与丢失边界**：只要有卷挂着（含 `localVolume`），页面（frame 模式下为嵌入页）监听 `visibilitychange`（`hidden`）与 `pagehide`，触发不等待结果的 `box.sync()`；最后一个卷卸载/关停/停止后摘除监听。切后台通常来得及完成（本机 Chromium 改小文件 28 ms 提交完），但关标签页、跳转或系统强杀无法保证完成；提交本身原子，最多丢最后一次成功提交之后的改动。
- **`box.shutdown()` 等待上限**：浏览器有卷挂着时，先等内核对 `shutdown`（内核先让各卷 `close()` 落盘）的应答，至多 **10 s**（超时向 `onLog` 与控制台记 `warn`），**之后仍走 300 ms 宽限（`SHUTDOWN_GRACE_MS`）**再终止 Worker；无卷时仅等 300 ms（[`src/api/link.ts`](../src/api/link.ts)）。Node（`LocalLink`）直接等待 `service.shutdown()`，无上述两个定时器。主动跳转/关闭前应显式 `await box.sync()` 或 `await box.unmount(path)`。
- **`box.volumesPending`（同步只读布尔）**：供 `beforeunload` 无异步调用地决定是否拦截离开。非 frame 模式用 4 字节共享 `Int32Array`（`watchVolumes`）；frame 模式跨源无共享内存，改听内核 `volumes-pending` 事件（读最近收到的值）；比 `h5box.js` 旧的 frame 内核不认 `watchVolumes` 时，有卷挂着一律回 `true`（宁多问一次）；精简 box 恒为 `false`。
- **浏览器清理与持久授权**：IndexedDB 处于嵌入页源，磁盘紧张可能被整体清空，Safari 还会清 7 天无交互的源。非 frame 模式下 `box.persistStorage()` 直接调用嵌入页的 `navigator.storage.persist()`，与同源的 `indexedDbVolumeStore` 一并覆盖；**frame 模式**下 `box.persistStorage()` 调用的是 **frame 源**（管镜像缓存与 OPFS），不管嵌入页源上的 `indexedDbVolumeStore`，此时嵌入方须另在嵌入页自行调 `navigator.storage.persist()`（Firefox 会弹窗；见 [browser-capabilities.md](browser-capabilities.md) 的 B）。

### 目录挂载的 local 子目录（`localVolume`）

`local` 匹配/排除规则与被遮住同名目录的语义见 [local-dir.md](local-dir.md)“留在本地的子目录”与 [snapshots.md](snapshots.md)“`local` 子目录”。挂到卷里的特有约定与坑：

- **形状与校验**：`{ store, key, compress? }`（无 `size`，固定默认 4 GiB）；缺 `local`（或为空）、多未知键、空 `key`、非布尔 `compress` 或非法 `store` 均报 `EINVAL`（目录与卷都未打开）。返回的 `MountInfo` 仍只计顶层磁盘项，不含卷里的 `local` 文件。
- **锁命名空间与取锁时机**：`localVolume` 与独立 `type: 'volume'` 挂载共用同一套 `key` 与 Web Lock（`h5box-volume:<key>`）命名空间，同名会互相 `EBUSY` 拒绝。挂载顺序为 `handleAccess`（权限检查；frame 或自写句柄模式先在嵌入页执行再经端口交内核 `portAccess`）→ `localDirDriver`（调 `access.foldsCase()` 最多扫 200 项测大小写折叠）→ `openVolume`（取 `keysInUse` 与 Web Lock）→ `ExtFs.mount`（`driver.list([])` 列根目录，对文件调 `getMetadata()`/`getFile()`）。同 `key` 冲突在 `ExtFs.mount` 前即 `EBUSY` 并 `driver.close()`，不留下挂载，但 `foldsCase` 探查本身早于取锁。
- **树与接回**：卷只存从目录根起通往各 `local` 目录的路径及这些目录本身；盒里列目录或建上级目录时按需接上，遮住磁盘同名目录。
- **box 操作 vs 盒外操作**：box 删/移磁盘目录时，卷里其下保留的子树同步删/移（目标处原有保留树被替换；删掉的目录下若含卷为磁盘上已消失目录留着的子树，连同删除并记 `warn`），并回收不再通往任何保留目录的空路径目录。**磁盘在盒外被删/移（如宿主切分支）时卷不动**，目录回来或 box `mkdir` 时自动接回。
- **重挂时规则变化（`ExtFs.prune`）**：新规则不再保留的子树在挂载时直接删除并记 `warn`（否则成为盒内永不可见也删不掉的垃圾）；仍匹配的即使磁盘上级眼下缺失也保留。
- **只读、授予与快照**：目录只读或 `writable: 'granted'` 时，已存在的 `local` 目录照常可写（不在用户磁盘上），但在只读或未获写授予的磁盘父目录下新建 `local` 目录均报 `EROFS`（`Vfs.readOnlyAt` 同时检查 `readOnly` 与 `ungranted`）。落在卷里的 `local` 不进快照导出，也不接回快照里存的 `local` 目录（未接走的随下次导出带下去）；快照仍保留非 `localVolume` 的 `local` 导出/接回通路（`index.local`、`savedLocalDirs`），是因为未传 `localVolume` 的目录挂载须维持原有自包含行为而刻意留着，并非待删遗留。
- **旧 frame 内核防退化**：挂完后 `box.mount()` 立即探一次 `volumeStatus(path)`；旧内核不认 `localVolume` 导致探不到时，立即 `unmount` 并以 `EOPNOTSUPP` 拒绝，绝不悄悄退回纯内存。

## 语义、配额回收与信任

- **独立文件系统与首次挂载**：`st_dev` 独立（跨挂载 `rename` 报 `EXDEV`，`df` 单独一行，不进快照/检查点/回滚）。存放处无清单时，仅复制内存文件系统（根/tmpfs）挂载点下的原内容（跳过套接字与嵌套挂载；镜像文件保留惰性加载器，首次提交才读内容），之后归卷所有、不随基础镜像升级变（同 Docker 卷）。
- **卷里再挂目录**：内部挂载不进卷（卷只留空挂载点目录）。卸载必须先里后外；有内部挂载、进程工作目录/打开文件、或嵌入方 `box.open()` 句柄占用时均报 `EBUSY` 并指明占用者。`unmount()` 返回即表示最后一次提交已落盘且 Web Lock 与 `keysInUse` 已释放，他页可立即挂同一 `key`。
- **单写者、冲突停止与卸载特例**：同 JS 环境（`keysInUse`）立即 `EBUSY`；同浏览器配置跨标签页走 Web Lock `h5box-volume:<key>`（挂载期间持续持有，重载时最多等 3 s；**此锁名同时是供嵌入方协调的公共契约**：删除或重置存放处如 `indexedDB.deleteDatabase()` 前应先尝试获取该锁，拿不到说明有他页正挂着不可删，frame 模式下锁在 frame 源、嵌入页无法直接取）；跨设备/跨进程共享存放处靠 `putIf` 发现。一旦发现别处写了清单，本卷置 `stopped = true` 永久停写（`sync()` 报 `EBUSY`，`status().error` 写明代数）、删除本次未提交层，内存树仍可读写。**注意**：一般落盘失败（如 `QuotaExceededError`）会使 `unmount()` 失败且卷保持挂载，但已 `stopped` 的卷调用 `unmount()` 会成功卸下（`settle()` 直接放行），避免卷永远卡在挂载表里。另按 K5（`verifiedMount`），`volumeStatus`/`unmount` 核对原 `Mount` 仍在 `path` 未被盒内 `bind`/`move` 或符号链接顶替，否则 `EINVAL`。
- **落盘节奏与特殊路径**：改动后安静 1 s 或距首个未落盘改动满 5 s 触发提交；失败并回脏集 5 s 后重试（`status().error` 记录，成功一次即清）；同一时刻只跑一次提交，途中改动进下一批。`fsync(2)` 不等落盘（仍只写内存）；盒内 `umount(2)` 走 `release()` 异步落盘并放锁，失败只记日志；套接字节点不存。
- **损坏校验与硬上限（K16）**：挂载前全量校验清单（合法 JSON、≤ 1 MiB、≤ 256 层、16–64 位十六进制 `id` 且不重、64 位 `sha256`）与每层大小、头加索引 SHA-256、`lower` 顺序与摘要、段越界，任一不符即 `EIO` 且绝不动存放处（不当空卷重写）。单层索引另受 `image.ts` 上限约束（索引 ≤ 64 MiB、项数含 `x` 段与块表条数均 ≤ 500,000、`chunkSize` ≤ 4 MiB）。数据块损坏在首次读该块时才报 `EIO`。
- **容量、`fsBytes` 淘汰与镜像缓存的区别**：
  - 卷自身 `size`（默认 `MEMFS_CAPACITY` = 4 GiB）经 `chargeImages = true` 对全部文件按大小计费（无论在内存还是只在层里，`df` 报此数，超限 `ENOSPC`；挂载已超限的旧卷不拒，后续写入才 `ENOSPC`）。
  - box 的 `limits.fsBytes` 只计卷在内存里的字节（`MemFs.heldBytes`），`fsFiles` 计全部节点；卸载退还（已删仍开的文件延迟到最后一次关闭退还）。
  - 任意 memfs（卷、根、tmpfs）写入遇 `fsBytes` 不足时，触发 `reclaim()` / `MemFile.drop()` 按 LRU 放掉已落盘、此后未改、空闲的卷文件（退回惰性加载器）再判 `ENOSPC`（`onLimit` `kind: 'fs'`）。读文件不受 `fsBytes` 拦截，读入后超出部分靠淘汰别的文件让出或暂超到下次写入。**不放掉的**：未落盘改动（不为腾空间提前提交）、打开/映射中的文件（`opens > 0`）、**持有只读租约的文件（`leases !== null`）**、正在加载或已删文件、正在改的当前文件。提交期间 `freeze()` 的文件若被并发修改，COW 副本暂计入 `fs.retained` 至提交结束退还。
  - **与根镜像缓存的区别**：卷（`chargeImages = true`）**不参与**根文件系统的 `imageCacheBytes`（默认 64 MiB）回收；未设 `limits.fsBytes` 时，读入内存的卷文件一直留着。
- **内核内部读写卷文件与变更通知红线**：
  - **读**：卷文件内容可能在任意 `await` 间隙被 `drop()`，内核代码在 `MemFile.load()` 后必须在同一段同步代码里消费，跨 `await` 须循环 `load()`（如 `Vfs.open`、`truncate`）或用 `readAsync()`；读未加载文件必抛 `EIO`（不会悄悄读空）。
  - **写与变更通知（`SuperBlock.changed` / `MemFs.onChange`）**：修改文件内容只准走 `MemFile.write`/`truncate`（经 `changing()` 记脏 64 KiB 块并清 `source`，未加载文件 `truncate(0)` 直接清零与清来源）或 `setContents`（清空 `source`/`since`/`blocks` 按整份重写，不记脏块）；绕过三者直接改缓冲区会漏调 `sb.changed(this)`（卷根本不知文件变脏、静默不提交）且未清 `source`（后续提交继续写出指向旧层的过期引用 `b`）。同理，凡内核新增或改动 `MemFs` 节点属性（`chmod`/`chown`/`utimes`，曾因漏通知导致改动不落盘）、目录项或链接数（`MemDir.link`/`unlink` 须同时通知目录和 inode 本身）以及 `Kernel.writeLazyFile`，均须通知 `sb.changed(inode)`，否则卷静默漏提交。
- **信任**：卷内容与存放处同等可信。清单里的层 SHA-256 防损坏，防不了能改存放处的人（不同于摘要钉死的快照，见 [snapshots.md](snapshots.md)）；勿把卷挂在存放可执行程序的目录上。

## 存储格式、提交顺序与合并策略

- **格式与兼容**：存放处仅存 `manifest` 与 `layer-<id>`。层为 `.h5img` v3（[snapshots.md](snapshots.md)“格式与完整性”），部分修改的文件以 64 KiB 块（`BLOCK`）记脏并以 `x`（本层 `[长, 偏]` 或下层 `[长, 偏, b]`）拼段，未改部分仍引用旧层；硬链接任一名字改动即把其全部名字写入同层。清单版本为 **2**（引入 `x`）；版本 1 照常读、下次提交升 2，旧版 h5box 见版本 2 报 `EIO` 拒绝而非错读。
- **提交原子顺序（K15、K17）**：
  1. 编层与 `put` **之前**先跑 `checkImageTree`/`checkExtents`（K15，防止畸形节点在每 5 s 重试里不断向存放处泄层）。
  2. `put` 新层 → `get` 读回并按其 SHA-256 打开（核对落盘并释放编码 Blob，之后改从存放处读；若读回因竞态写入者赢下 CAS 顺手扫掉本层而失败，补跑 `checkWriter` 准确转成 `EBUSY` 停写而非误报可重试 `EIO`）。
  3. `checkWriter` 读清单核对 `gen`/`writer`；若 `found.writer === this.writer`（哪怕 `gen` 更大）仍放行——应对“存上但应答丢失”的旧 `put`/`putIf`，新 `gen` 接其递增并由本次覆盖清理旧层。
  4. 支持 `putIf` 时**必须在 `putIf(manifest, next, expected)` 之前调用 `list()`**（绝不在挂载时清扫，也不在 CAS 后 `list()`，避免误删另一写入者正在提交的层毁卷）；CAS 成功后删除被并旧层与这次预列出的未进清单 `layer-*`（断电孤层）。无 `putIf` 退回 `put`，只删被并层与丢应答旧层。
  5. `put` 新层后中途失败则删该层；但若清单写入已尝试过（`manifestTried`），须先读回清单确认可读且未引用它才删，防止丢应答时删掉已生效层。
- **分级合并与整体重写**：
  - **分级合并**（`Volume.keep`、`compose`）：估新层大小 `4 KiB + 64 B × 脏节点数 + 待写字节（按脏块计）`，自顶向下合并满足 `stored ≤ 2 × holds` 的最新层并累计 `holds`。不变式：每层 > 其上全部层之和的 2 倍，保证层数与写放大均为对数级，底层大层在上方攒到它一半前绝不重写。被并层直接从已有 `BlobSource` 读索引，不再调 `store.get()`。
  - **整体重写**：累计垃圾（各层内容流中不再被引用的字节）超半且内容流总量 > 16 MiB、或分级合并波及最底层、或层数达 24 时，把活树重写成单层（无 whiteout/引用）。
  - **删旧层不伤读**：已打开文件在内存里；未加载/未改文件在提交成功后经 `moveSource` 切到新层加载器，正在读旧层途中遇删报错会在 `MemFile.load()` 捕获后改用新 `this.source` 重读。

## 实测数字

测试与基准：`tests/unit/volume.test.ts`、`tests/unit/security-sec-volume.test.ts`、`tests/integration/volume.test.ts`、`tests/e2e/steps/77-volumes.mjs`、`tests/e2e/steps/76-localdir.mjs`；基准 `node tests/integration/volume-bench.ts`、`node tests/e2e/volume-bench.mjs`（夹具同快照基准 `tests/e2e/snapshot-fixture.mjs`：300 源文件 ~2 MiB + `node_modules` 2 万文件 200 MiB；以下均为 4 核容器单次运行量级参考）。

### Node（`hostDirVolumeStore`，`$TMPDIR`）

| 项 | 结果 |
| --- | --- |
| 首次落盘，压缩 / 不压缩（含 `fsync`） | 3.9 s，60.1 MiB / 0.9 s，202.4 MiB |
| 改 12 个文件后落盘 | 16 ms，25.8 KiB |
| 新内核挂载到可用（2 层 / 1 层） | 135 / 109 ms；JS 堆＋ArrayBuffer +15.2 MiB |
| 挂载后读遍全部 20,302 文件（压缩 / 不压缩） | 3.8 / 1.6 s；+240 MiB（含块缓存） |
| 整体重写（压缩，垃圾过半、未加载文件从旧层重读） | 8.6 s，60.1 MiB |

对比快照（导出压缩 3.3 s / 不压缩 ~0.5 s，启动 ~0.2 s / +38 MiB）：卷首次落盘多了 `fsync` 与索引读回，挂载额外保留上次提交的目录/位置映射；因文件内容按需读块，挂载耗时主要随文件/索引条数而非总字节数增长。分级合并、内存回收与 64 KiB 部分块写（同夹具，未做三项优化前 vs 现行）：

| 项（`volume-bench.ts` `commits`/`memory`/`big`） | 优化前 | 现行 |
| --- | --- | --- |
| 连续 200 次提交（每次改 12 文件，压缩） | 62.2 s；层数 1→24 循环 8 次；写出 485.5 MiB（整体合并占 481.1 MiB） | 6.5 s；层数稳在 2–3；写出 21.0 MiB（160 次分级合并占 20.1 MiB） |
| 200 次后新内核挂载 | 201 ms（9 层） | 144 ms（3 层） |
| `fsBytes` 64 MiB 读遍全部（压缩） | 3.8 s；计费 202.1 MiB；堆＋AB +238 MiB | 3.9 s；计费 ≤64.0 MiB；堆＋AB +99 MiB |
| 　随后写 32 MiB / 再读前 1,000 文件 | `ENOSPC` / 22 ms（全在内存） | 77 ms / 191 ms（已放掉的从层重读） |
| 256 MiB 文件（不压缩）改 1 MiB / 追加 1 MiB 落盘 | 0.95–1.2 s（写 256 MiB）/ 0.8–1.3 s（257–258 MiB） | 12–21 ms（1.0 MiB，第二次并入上一层 2.1 MiB）/ 17–46 ms（1.0 MiB，第二次并入上一层 4.1 MiB） |

### 浏览器（Chromium 153，`indexedDbVolumeStore`，磁盘 `$TMPDIR`）

| 项（`volume-bench.mjs`，2 万文件 200 MiB） | Chromium 压缩 | Chromium 不压缩 |
| --- | --- | --- |
| 解包进卷 | 1.9 s | 1.8 s |
| 首次落盘 | 7.7 s，60.1 MiB | 1.3 s，202.4 MiB |
| 改 12 个文件后落盘 | 23 ms，26.1 KiB | 15 ms，84.4 KiB |
| 重载后挂载（3 层，分级合并后为 2 层） / 首条 `ls` 跑完 | 162 / 366 ms | 107 / 295 ms |
| 列全树＋算两文件摘要 / 读遍 `node_modules` | 0.46 / 5.3 s | 0.39 / 4.0 s |

压缩首次落盘慢于 Node（7.7 s 对 3.9 s）：浏览器走 3 个 `CompressionStream` 辅助 Worker（线程上限 `min(4, 核数 − 1)` 算在 `worker.web.ts`，由 `packer.web.ts` 建 Worker；对照 Node 走 libuv 线程池原生 zlib；同夹具快照导出也要 5.6 s 对 Node 3.3 s）外加 IndexedDB 落盘与读回索引，未拆开测量各占多少。

- **真实负载与后台落盘（`77-volumes.mjs`，Chromium 153，离线 react-ts `npm ci` 1,381 文件 / 44.1 MiB）**：`npm ci` 装 `/tmp` 2.5 s / 装卷 2.1 s（卷即 memfs，差为热缓存）；`box.sync()` 0.78 s（1 层，压缩 9.2 MiB）；重载后挂载 23 ms、首条命令 257 ms；`node` 载入 react/react-dom/typescript（按需从层读）0.38 s。改小文件后切后台：12 ms 起提交、28 ms 完成（同处 `box.sync()` 23 ms）。
- **`localVolume` 实测**（同离线 react-ts `npm ci`；Node `tests/integration/localdir.test.ts` 两次，Chromium 153 `76-localdir.mjs` OPFS 句柄＋IDB 卷各一次）：

| 项 | Node | Chromium 页面 | Chromium frame |
| --- | --- | --- | --- |
| `npm ci` 装进卷 | 3.0–3.6 s | 2.7 s | 2.6 s |
| 卸载（含提交）/ 重载前 `sync()` | 471–611 ms | 785 ms | 763 ms |
| 再挂 | 12–19 ms | 25 ms（见已知限制 4） | 21 ms |
| 再挂后首条用到依赖的命令 | 189–260 ms | 407 ms | 412 ms |
| 对照：不给 `localVolume` 重跑 `npm ci` | 2.7–4.3 s | 2.6 s | — |

## 已知限制与待解问题

1. **大文件不适用**：单文件硬上限 `0x7fffffff`（约 2 GiB − 1，`MemFile`），且读/改须整份入内存（设 `fsBytes` 时还要容得下）；几百 MiB 以上大文件改用 OPFS 挂载。
2. **自定义 4 方法存放处的并发窗口**：未实现 `putIf` 的存放处退回 `checkWriter` + `put`，跨设备/跨进程共享存放处时仍留核对到写入的竞态窗口，且不清扫崩溃孤层。
3. **浏览器清理与 WebKit 无痕退化**：嵌入页源 IndexedDB 可能因磁盘紧张或 Safari 7 天无交互被清；WebKit 无痕会话退为存 `ArrayBuffer`（多份内存拷贝、关会话即丢）。
4. **Chromium 页面模式首挂 OPFS 异常停顿**：`76-localdir.mjs` 中重载后首次挂 OPFS 目录无论带不带卷均耗时约 **2.9 s**（无卷 2,894 ms，随后带卷 25 ms；frame 模式仅 4 ms）——系新内核 Worker 首次使用浏览器目录句柄，与卷无关，根因未查清。
5. **浏览器真多页 `putIf` 并发未在真实浏览器复验**：`indexedDbVolumeStore.putIf` 仅以严格事务模拟 IDB 在单测（`security-sec-volume.test.ts`）验证，未在真实浏览器里制造跨页并发竞态复测（[security/kernel-review.md](security/kernel-review.md) K17）。
6. **关页/强杀无法保证落盘完成**：`pagehide` 尽力触发但不阻塞关闭；仅保提交原子性。另不提供 OPFS 卷存放实现、不存套接字节点、精简 box 不支持卷。
