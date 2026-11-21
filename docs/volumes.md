# 持久卷：box 自己的、跨刷新保留的文件系统

> 状态：设计已定（2026-11-22）；第 1 步（内核里的卷）与第 2 步（嵌入接口）已实现。分步见文末，每步合入后更新“进度”。
> 代码：内核一侧 `src/kernel/fs/volume.ts`；存放接口与经端口的协议 `src/shared/volume-store.ts`；页面一侧 `src/api/h5box.ts`
> （`box.mount` 的 `type: 'volume'`、`volumeStatus`）与 IndexedDB 的存放实现 `src/api/volume-store.ts`。

## 为什么

装依赖、解包、`git checkout` 这类负载是上万个小文件。逐文件的目录挂载（[local-dir.md](local-dir.md)）每个文件要出内核几次，
`close` 还要等落盘：这是“和盒外实时共享一个目录”的代价，合批最多省几倍。实测（各文档里已有的数字）：

| 做法 | 数字 |
| --- | --- |
| 内存文件系统建一个小文件 | 32 µs |
| 目录句柄挂载建一个小文件 | 5–7 ms |
| 快照层，2 万个文件、200 MiB | 写出 0.5 s（不压缩）；从它启动 0.2 s，多占 38 MiB，文件读到才取 |
| 现有持久化（`persist`），同样的数据 | 存 0.7 s；恢复 1.4 s，全部读进内存，多占 225 MiB |

所以把“程序在哪儿读写”和“数据存在哪儿”分开：**程序只写内存文件系统；落盘由 box 在后台成批做，启动时按需读回**。
逐文件的挂载只留给必须和盒外实时共享的目录（用户磁盘上的项目、嵌入方界面直接读写的少量文档）。

嵌入方的规则只有一条：要和盒外共享的少量文件挂目录，其余（缓存、依赖、构建产物）都放在卷里，不必按名字一条条划。

## 用法

```js
import { boot, indexedDbVolumeStore } from 'h5box';

const box = await boot({ … });
const info = await box.mount('/root', { type: 'volume', store: indexedDbVolumeStore('my-app-home'), key: 'home' });
// info: { path: '/root', fstype: 'volume', writable: 'always', files, directories, bytes }：卷里的全部（bytes 是内容，读没读进来都算）
await box.volumeStatus('/root'); // { pending, gen, committedAt, layers, error }，见“语义”的“落盘失败”
await box.sync();                // 连卷一起落盘，存好才返回；失败则拒绝（状态里有原因）
await box.unmount('/root');      // 先落盘再卸；返回时存放处已有全部改动、key 已放开
```

- 选项：`key`（必给，给卷起名）、`compress`、`size`（见下）。`mount` 的第三个参数里 `readOnly: true`、`writable: 'granted'`、
  `git: true` 对卷不适用，给了就 `EINVAL` 并说明原因（卷是 box 自己的、只有一个 box 挂着，总是可写；模式与链接卷自己存着，没有
  索引可读）；给的是默认值（`readOnly: false`、`writable: 'always'`、`git: false`）不算。`store` 不是有这四个方法的对象也 `EINVAL`。
- 卸载：`box.unmount(path)`，与别的挂载同一个方法；卷先落盘、等它完成，落盘失败则卸载失败（卷照旧挂着）；有进程在里面工作、
  开着里面的文件、里面还挂着别的，都 `EBUSY`，消息说出是什么挡着（“/root is in use: /root/skills is mounted inside it”、
  “process 12 (sleep) works in it”、“process 12 (sleep) has /root/a.txt open”）。
- 精简 box（`fallback: 'lite'`）挂卷以 `EOPNOTSUPP`（即 Linux 的 `ENOTSUP`，同一个号 95）拒绝：层要内核来铺；`volumeStatus` 同样拒绝。
- Node：`import { bootH5Box, hostDirVolumeStore } from 'h5box/node'`，`box.mount('/root', { type: 'volume', store: hostDirVolumeStore(dir), key })`。

存放处由嵌入方给（用户决定）：一个只有四个方法的对象，放在嵌入方自己的页面里，h5box 把它服务给内核
（frame 模式下也是；`Blob` 按引用传）。h5box 附带现成的实现（IndexedDB；Node 下是宿主的一个目录），也可以自己写：

```ts
interface VolumeStore {
  /** 存着的全部名字。 */
  list(): Promise<string[]>;
  /** 这个名字下存的东西，没有则 null。读的一方只按 slice 读，不整份进内存。 */
  get(name: string): Promise<Blob | null>;
  /** 存到这个名字下，替换原有的；要么整个存上，要么没变。 */
  put(name: string, data: Blob): Promise<void>;
  /** 删掉这些名字；没有的不算错。 */
  delete(names: string[]): Promise<void>;
}
```

`key` 给卷起名，用来保证同一时刻只有一个 box 挂着它。选项 `compress`（默认 true，同快照导出）、`size`（卷的容量，默认同 tmpfs：4 GiB）。

**存放处怎样到内核**（`shared/volume-store.ts` 的 `serveStore`、`portStore`）：浏览器里内核在 Worker，存放处留在页面：
`box.mount` 开一个 MessageChannel，页面一端由 `serveStore` 接内核的调用（`list`、`get`、`put`、`delete` 四种请求，各带编号，
应答是结果或存放处抛的错的 `name` 与 `message`），另一端随挂载调用交给内核，内核一侧是实现 `VolumeStore` 的端口客户端。
`Blob` 原样结构化克隆（按引用，不转成字节）。页面不信任来的请求：名字要是字符串，数据要是 `Blob`，否则那次调用以 `TypeError`
失败；`get` 给的东西克隆不了时那次调用以 `DataCloneError` 失败，不会挂着。存放处的错到了内核仍是那个名字与消息，状态和
`sync()` 的错误里写成 `commit failed: QuotaExceededError: …`。frame 模式下端口直接交给 frame 里的内核 Worker（不经 frame 页面），
存放处仍在嵌入方的页面与源上（IndexedDB 是嵌入方源的）；Web Lock 在内核所在的源（frame 的源）上：几个站点共用一个 frame 源时，
`key` 相同就互相挡住（各自的存放处并不相干），这种部署下 `key` 里带上站点自己的前缀。Node 下内核在同一线程，
对象原样交给内核，不走端口。卷没了（`unmount()`、box 自己 `umount`、关停）内核一端发 `end` 并关端口，页面随之关掉自己一端；
挂载被内核拒绝时页面当即关掉。

**IndexedDB 的存放实现** `indexedDbVolumeStore(name)`（`src/api/volume-store.ts`，从 `h5box` 导出）：页面所在源上名为 `name` 的
一个数据库，一张表 `blobs`，键是名字、值是 `Blob`。`put`、`delete` 各是一个读写事务（`durability: 'strict'`，引擎不认就忽略），
事务 abort 即以事务的错误失败（如 `QuotaExceededError`），要么全成、要么没变；`get` 给存着的 `Blob`（浏览器把大的 Blob 存成文件，
读的一方只 slice）；`list` 是 `getAllKeys`。连接在第一次用时打开，别处删库或升级（`versionchange`）、浏览器关了连接时放开，下次用时重开。
没有 OPFS 的存放实现。

Node 下的存放实现是 `hostDirVolumeStore(dir)`（`src/node/volume-store.ts`，从 `h5box/node` 导出）：一个名字一个文件；`put` 先写到同目录的
`.put-<随机>`、`fsync` 后改名盖上（整个替换），`get` 是 `fs.openAsBlob`（按片读），以 `.` 开头的名字不算存着的。
内核一侧的入口是 `mountVolume(kernel, path, store, options)`，`KernelService` 上是 `mountVolume`（store 是对象或端口）、
`unmountVolume`（`unmount` 遇到卷也转给它）、`volumeStatus`，`sync()` 连卷一起落盘，`shutdown()` 先让各卷落盘再停。

### 页面的生命周期

- **自动做的**：有卷挂着时，box 所在的页面（frame 模式下是嵌入方页面）监听 `visibilitychange`（变成 `hidden`）与 `pagehide`，
  各触发一次 `box.sync()`，不等结果；没有卷挂着时不挂这两个监听，最后一个卷没了（卸载、box 自己 `umount`、关停、box 停止）就摘掉。
  页面转入后台（切标签页、最小化、手机上切走）通常还有时间做完一次提交（本机 Chromium：改一个小文件后转入后台，28 ms 提交完）。
- **保证不了的**：关标签页、跳转、浏览器或系统结束页面时，提交可能来不及做完；丢的是最后一次提交之后的改动（一次提交要么全在、
  要么全不在，存放处里不会留下半个）。
- **嵌入方自己**要跳转、关 box 之前：`await box.sync()`（或 `await box.unmount(path)`）。`box.shutdown()` 也先等各卷落盘：
  有卷挂着时它等内核对关停的应答（内核先落盘再停），至多 10 秒，到时仍没答就照旧结束 Worker，并以 `warn` 记一条日志
  （`box.onLog` 收得到，控制台也有）；没有卷时同以前，发出关停后 300 ms 结束。
- 自动的那次不报结果：要知道存上没有，嵌入方自己 `await box.sync()`，失败时 `volumeStatus().error` 说原因（如配额满）。

### 卷里再挂目录

- 卷的挂载点下面可以再挂别的（如 `/root` 是卷，`/root/skills` 挂嵌入方的目录）。里面挂的东西不进卷：卷只存它自己的内存文件
  系统，挂载点那个目录本身在卷里（空的）。下次只挂卷时那里是个空目录，要的话再挂一次。
- 卸载的次序是先里后外：里面还挂着时卸卷得 `EBUSY`（“/root is in use: /root/skills is mounted inside it”），卷照旧挂着、什么也没丢。
- `unmount()` 返回意味着：最后一次落盘已经完成（存放处里有卸载前的全部改动），锁（Web Lock 与同一 JS 环境里的登记）已经放开，
  别的页面或 box 可以立即挂同一个 `key` 并看到这些改动。落盘失败时 `unmount()` 失败，卷照旧挂着。

## 语义

- **是另一个文件系统**（`st_dev` 不同）：跨它改名 `EXDEV`，`df` 有自己的一行。不在快照、检查点、回滚之内（同别的挂载）。
- **第一次挂**（存放处没有清单）：挂载点下原有的东西复制进卷（如镜像里 `/root/.bashrc`；镜像的文件只带加载器，不读内容，
  第一次提交时经加载器读出写进层），之后就是卷自己的。以后换了基础镜像，卷里的那几个文件不跟着变（同 Docker 的卷）。
  只复制内存文件系统上的挂载点（根文件系统、tmpfs）；挂载点下别的挂载不复制，卷挂上后被盖住（同 Linux）。
- **只有一个写的**（用户决定）：同一个 `key` 已经被另一个 box 挂着，`mount()` 以 `EBUSY` 失败（“volume "<key>" is in use by
  another box”），不给只读的视图。浏览器里靠 Web Lock（同一个浏览器配置的各标签页；重载时等前一页最多 3 秒），同一个 JS
  环境里（Node 的多个内核）另有一张登记表，立即拒绝；之外的并发（另一台设备写同一个存放处）靠提交前核对清单发现：发现后
  这个卷不再落盘（`sync()` 以 `EBUSY` 失败，状态里的错误说明是哪一代清单），这次写进去的层删掉，记内核日志，内存里的照常可用。
- **何时落盘**：有改动后安静 1 秒，或者距第一处未落盘的改动满 5 秒；`box.sync()`、卸载时立即落盘并等它完成，内核关停
  （`box.shutdown()`）也先落盘；页面转入后台或离开时立即落盘、不等（见“页面的生命周期”）。`fsync` 不等落盘（数据在内存里，同现在）。
  关页或崩溃丢的是最后一次提交之后的改动；一次提交要么全在、要么全不在。同一时刻只有一次提交，提交途中的改动算下一次的。
- **落盘失败**（存放处报错、配额满）：这一批改动并回未落盘的，5 秒后再试；状态能查到（`pending` 有无未落盘的改动、`gen` 与
  `committedAt` 最近一次提交、`error` 最近的错误，成功一次即清空），内核日志记 `warn`。卸载时落盘失败则卸载失败、卷照旧挂着。
- **存放处坏了**（清单不是 JSON 或字段不对、层缺了、大小或摘要对不上、引用了不在它之前的层）：`mount()` 以 `EIO` 失败并说出
  是哪一个（“volume "<key>": layer-… is missing”），存放处原样不动；绝不当成空卷接着写。挂载只读各层的头与索引，层的内容
  里坏了一个字节要到读那一块时才发现（读那个文件得 `EIO`，同快照层）。
- **容量与计费**：卷里的文件不论内容在内存里还是只在层里，都按大小计入卷的已用（`MemFs.chargeImages`，同 tmpfs 的口径，
  节点也计），超过 `size` 得 `ENOSPC`；落盘前后已用不变。与 `limits.fsBytes` 的关系同其他内存文件系统：卷的字节与节点一并计入
  box 的 `fsBytes`、`fsFiles`（根文件系统里镜像的内容不计，卷里的计：那是卷自己的数据），卸载后退还。所以设了 `fsBytes` 的嵌入方，
  卷里存的总量眼下受它限制，哪怕内容没读进内存；第 3 步能把落了盘的内容放掉之后，`fsBytes` 改为只计卷在内存里的部分。挂载时已存的内容照计、
  不因超出 `size` 而拒绝挂载，之后的写得 `ENOSPC`，删掉东西再写。
- **信任**：卷里的内容与存放处同等可信。h5box 用摘要防损坏，防不了能改存放处的人；别把卷挂在放程序的目录上。挂载点不能是 `/`
  （`EINVAL`）。
- **box 自己卸载**（`umount`）：同卸载，落盘后放锁；失败只记日志（挂载已没了）。页面随之放开存放处。套接字节点不存。
- **精简 box** 不读镜像，挂不了卷（`EOPNOTSUPP`，即 `ENOTSUP`）；两种 box 都要读的数据放目录挂载。
- **不适合的**：反复改写的几百 MiB 的大文件（差异按整个文件记，每次落盘重写整份），这类放 OPFS 挂载（就地读写）。

## 存放的格式

存放处里只有两种名字：`manifest`，和每层一个 `layer-<id>`。

- **层**是一个 `.h5img`（版本 3，[snapshots.md](snapshots.md) 的“格式与完整性”），写出器与读取器都是现成的（`encodeImage`、
  `ImageReader`）。内容是相对更早各层的差异：改过、新建的项；whiteout（`w`）；整个换掉的目录（`q`）；只为子项而在的目录（`k`）；
  内容没变、只是改了名或属性的文件写成对更早一层的引用（`b` 指 `lower` 里的第几个，`o` 是那里的偏移），不重写内容。
  `lower` 列出写它时清单里的全部层（id 与摘要，最早的在前；第一层与合并出的层是空表）：挂载时核对每个都是清单里在它之前、
  摘要相同的层。硬链接的 inode 只要有一个名字要写，就把它所有的名字写进同一层。
- **清单**是一小段 JSON：`{ version: 1, gen, writer, layers: [{ name, id, sha256, stored, size }] }`。`layers` 从最早到最新；
  `sha256` 是那一层的摘要（头加索引），读的时候每一块都追得到它；`stored`、`size` 是存储的字节数与内容流的长度（算垃圾比例）。
  `gen` 每次提交加一，`writer` 是这次挂载的随机标识：提交前读回清单，`gen`、`writer` 不是自己上次写的就是别处有人在写。
  例外是 `writer` 就是这次挂载自己：那是存放处报了失败、其实存上了的一次 `put`（应答丢了）。这时照常提交，`gen` 接着存放处
  里的那个往上加；那次“失败”的层不在新清单里，下次挂载时清掉（这一批改动已并回未落盘的，新的一层全都带着）。
- 提交的顺序：先 `put` 新层，`get` 回来按它的摘要打开（核对存上的就是这一层，之后读这次写出的文件经存放处里的这一份，
  不留编码出的 Blob），再 `get` 清单核对 `gen`、`writer`，再 `put` 清单，最后 `delete` 被合并掉的层（失败只记日志）。
  中途断了，留下的是清单里没有的层：下次挂载时 `list()` 减去清单里的，删掉（只删 `layer-` 开头的名字；没有清单时所有
  `layer-` 都算）。

## 写：一次落盘

1. 内存文件系统的改动通知（`MemFs.onChange`）攒成“脏”的 inode 集合。chmod、chown、utimes 原来不通知，已补上
   （`SuperBlock.changed`）；改内容、名字、链接数的各条路（写、截短、`setContents`、共享映射写回、copy_file_range、sendfile、
   fallocate 都经 `MemFile.write`/`truncate`；改名、链接、删除、建目录、符号链接、mknod 经 `MemDir`）都通知，链接与删除还
   通知那个 inode 本身；`Kernel.writeLazyFile` 也通知。
2. 到点后在内核线程上一次算完（中间不让出）：拿脏的目录与上次提交时的样子比（每个目录记着当时的项，每个节点记着当时在
   哪些目录里叫什么），得出差异的树：去掉的名字写 whiteout；新来的名字整个写（目录连同里面的一切；那里原来有东西则 `q`）；
   脏目录写属性，其余路过的目录 `k`；脏的文件写它现在的每个名字；硬链接补齐全部名字。要写内容的文件 `freeze()`（之后有人
   改它先复制），内容仍是某一层的（来源是那层的加载器）写成引用。清空脏集合，之后的改动算下一次的。
3. 让出去做：`encodeImage` 写成 Blob（压缩用平台的 `packChunk`，同快照导出）→ 上面的提交顺序。期间 box 照常应答。
4. 成功：记下新的“上次提交的样子”；这次写出、此后没再变的文件记下内容来源（那一层的加载器；还没读进来的文件此后也从
   那一层读），之后改名不重写、内存紧时可以放掉。`freeze` 期间被改的文件复制出的那份算的账退还。
   失败：这一批并回脏集合，等下一次。

## 合并

层多了启动慢，旧层里被删、被改写的内容是垃圾。第一步只做整体合并：层数到 24 后下一次提交（层数因此不超过 24），或者垃圾
（各层内容流长度之和里不再被活着的文件引用的部分，按提交增量地记）超过一半且各层内容流合计超过 16 MiB，就把活着的整棵树
重写成一层（同一次落盘，只是差异相对“空”：无 whiteout、无引用），提交清单后删旧层；还没读进来的文件改从新层读。
之后改成分级：只把最新的几层并成一层（更早的层不动，引用因此一直有效），让层的大小成几何级数，层数是对数级；垃圾过半时才
整体重写。

## 读：挂载

拿锁 → 读清单 → 逐层 `get`、核对大小、按清单里的摘要打开、核对它引用的层与引用的范围（全部核对完才动手）→ 按顺序铺到
卷的内存文件系统上（文件只带加载器；与根文件系统铺镜像、`local` 子目录接回是同一个 `layEntries()`）→ 清掉没人要的层 →
挂上，开始接改动通知。启动的代价随文件个数（索引）而不是字节数。

## 与现有机制的关系

- **`persist`**（逐文件存进 box 所在源的 IndexedDB，启动时全部读进内存）：暂时不动。卷稳定后再定它的去留。
- **`local` 子目录**（目录挂载里留在内存的子树）：改成落在一个卷里，于是跨刷新保留；同时给规则加排除，并修掉
  “存储上被遮住的同名目录让父目录删不掉却报成功”。
- **快照**：同一种层格式、同一个写出器。卷不进快照；`local` 子目录随导出的做法在它落到卷里之后去掉。

## 分步

1. 内核里的卷：存放接口、清单、挂载、落盘、整体合并、锁、失败处理；Node 下的存放实现；随机改动的往返测试与各个断点的测试。
2. 嵌入接口：`box.mount` 的 `type: 'volume'`、把页面里的存放处服务给内核（含 frame）、IndexedDB 的存放实现、`box.sync()`、
   状态、关停等最后一次落盘、页面转入后台时落盘；三种浏览器的端到端测试；真实负载的数字（`npm ci`、2 万个文件）。
3. 分级合并；已落盘的内容在内存紧时放掉（`fsBytes` 随之只计在内存里的部分）；大文件持续写入时的重写放大。
4. `local` 子目录落到卷里，规则加排除，修父目录删除的缺陷。
5. `persist` 的去留（要用户定）。

## 数字

快照基准的同一个夹具（`tests/e2e/snapshot-fixture.mjs`：300 个源文件约 2 MiB，node_modules 2 万个文件 200 MiB），经内核写进
挂在 `/root` 的卷，存放处是宿主的一个目录（`hostDirVolumeStore`）。`node tests/integration/volume-bench.ts`（不进默认测试，
不需要 demo/apps；存放处放在 `$TMPDIR` 下，跑完删掉）。本容器 4 核，单次运行，作量级参考。

| | Node |
| --- | --- |
| 第一次落盘，压缩 / 不压缩 | 4.0 s，层 60.1 MiB / 1.2 s，层 202.4 MiB（含 `fsync`） |
| 改 12 个文件后的落盘 | 15 ms，层 25.8 KiB |
| 在新内核里挂载到可用（2 层 / 1 层） | 136 ms；JS 堆加 ArrayBuffer +13.7 MiB |
| 之后读一遍全部 20 302 个文件（压缩 / 不压缩） | 4.2 / 1.8 s；+237 MiB（内容进了内存，另有各层的块缓存） |
| 整体合并（压缩，文件都还没读进来：从旧层读出再写） | 8.6 s，60.1 MiB |

对照快照的数字（[snapshots.md](snapshots.md)）：导出压缩 3.3 s、不压缩约 0.5 s；从层启动约 0.2 s、+38 MiB（含 shell）。
卷的第一次落盘多了写盘（`fsync`）与读回索引；挂载后多占的是节点、加载器与“上次提交的样子”（每个目录的项、每个节点的名字）。

浏览器：同一个夹具，`node tests/e2e/volume-bench.mjs`（先 `npm run build`；要 demo/apps）在 Chromium 153 里解进挂在 `/root` 的卷，
存放处是 `indexedDbVolumeStore`；浏览器的数据目录在本容器的磁盘上（`$TMPDIR`，不是内存盘），IndexedDB 的用时随磁盘而变。
重载页面后在新 box 里挂载；挂载前已有 3 层（挂载时复制的镜像 `/root`、解包、改 12 个文件）。本容器 4 核，单次运行，作量级参考。

| | Chromium，压缩 | Chromium，不压缩 |
| --- | --- | --- |
| 解包进卷（卷就是内存文件系统） | 1.9 s | 1.8 s |
| 第一次落盘 | 7.7 s，IndexedDB 里 60.1 MiB | 1.3 s，202.4 MiB |
| 改 12 个文件后的落盘 | 23 ms，层 26.1 KiB | 15 ms，层 84.4 KiB |
| 重载后挂载 / 到第一条命令（`ls`）跑完 | 162 / 366 ms | 107 / 295 ms |
| 之后列出全部并算两个文件的摘要 / 读一遍全部 node_modules | 0.46 / 5.3 s | 0.39 / 4.0 s |

压缩的第一次落盘比 Node 慢（7.7 s 对 4.0 s）：浏览器里是 3 个压缩 Worker 用 `CompressionStream`（`packer.web.ts`，核数减一、
至多 4），Node 是原生 zlib 在 libuv 的线程池里；同一夹具的快照导出（压缩）在 Chromium 里也要 5.6 s（Node 3.3 s，[snapshots.md](snapshots.md)），
卷另有写进 IndexedDB 与读回索引。没有拆开量各占多少。

真实负载（`77-volumes.mjs` 的最后一步，Chromium 153，同上的数据目录，单次运行）：react-ts 模板的 `npm ci`（离线缓存，
node_modules 顶层 40 项、1381 个文件、7 个链接，`du` 44.1 MiB），先装进同一 box 的 `/tmp`，再装进挂在 `/work` 的卷。

| | Chromium |
| --- | --- |
| `npm ci` 装进 `/tmp` / 装进卷 | 2.5 / 2.1 s（卷就是内存文件系统；后跑的那次更热，差别不是卷带来的） |
| 之后 `box.sync()` | 0.84 s；这一层压缩后 9.2 MiB（之前一层是计时器提交的 package 文件） |
| 重载页面后挂载 / 到第一条命令（`ls`、`find`）跑完 | 32 / 314 ms（后者含新 box 起第一个进程）；`MountInfo` 1390 个文件、40.0 MiB |
| `node` 加载 react、react-dom、typescript（内容此时才从层里读） | 0.37 s |

页面转入后台：改一个小文件后立刻转入后台，12 ms 后开始提交、28 ms 时提交完；同一处 `box.sync()` 一次 23 ms。

## 测试

- `tests/unit/volume.test.ts`（Node，不需要 demo/apps；存放处在内存里，只供测试）：随机改动（写、追加、截短、删、建、改名
  含整目录、跨目录、盖住已有的、交换，chmod、chown、utimes、硬链接、符号链接、文件与目录互换）三个种子多轮提交，每次提交
  后在新内核里挂同一个存放处，整棵树逐项相同（名字、类型、权限、属主、修改时间、链接数、大小、内容、链接目标、硬链接同一个
  inode），途中有提交进行时的改动、有一次整体合并，存放处里只有清单与它的层；提交与合并的每一步失败或断电：重新挂载看到的恰是
  最后一次成功提交的样子，留下的层被清掉，失败后再提交成功；改名大文件、大目录、只 chmod 的层很小；合并的两个条件；单写者；
  存放处报了失败其实存上的清单（下一次提交照常，那次删掉的文件不回来）；
  各种损坏得 `EIO` 且存放处不动，内容里坏一个字节读时 `EIO`；第一次挂载的复制、再挂载时文件不读、按大小计费、`ENOSPC`、
  `fsBytes`；安静 1 秒与满 5 秒（注入的时钟）、失败 5 秒后重试、`sync()`、卸载、关停；宿主目录的存放实现。
  页面的存放处（同文件，内核在端口后面的 `H5Box`，同浏览器里不用 frame）：经端口的四种调用（`Blob` 原样、存放处的错带名字与
  消息、不像样的请求以 `TypeError` 拒绝、克隆不了的结果以 `DataCloneError` 失败、`end`）；挂着时页面服务存放处，卸载、box 自己卸载、
  被内核拒绝、关停后放开；关停等最后一次落盘（存放处每次 `put` 400 ms，比 300 ms 的宽限长：改之前失败）；内核不应答关停时 10 秒后
  照旧结束并记 `warn`（模拟的时钟）；不适用的选项与不是存放处的对象 `EINVAL`；有卷时页面转入后台或 `pagehide` 落盘，没卷时不监听。
- `tests/unit/lite.test.ts`：精简 box 挂卷以 `EOPNOTSUPP` 拒绝、`volumeStatus` 也拒绝。
- `tests/integration/volume.test.ts`（Node，经公开的 `box`，宿主目录的存放处，要 demo/apps 的 BusyBox）：挂在 `/root`，shell 建的
  文件、目录、符号链接、硬链接、FIFO、权限与修改时间，`box.sync()`、关停后新 box 挂同一个存放处逐项相同（关停前没提交的也在）；
  `volumeStatus` 的各字段；同一个 key 第二个 box 挂得 `EBUSY`；进程在里面工作时卸载得 `EBUSY` 并说出是哪个进程；不适用的选项、
  挂在 `/`、空 key `EINVAL`；卷里再挂宿主目录：里面的文件不进卷（新 box 只挂卷时那里是空目录），里面还挂着时卸卷 `EBUSY`
  并说出是哪个挂载，先卸里面的再卸卷成功。
- `tests/e2e/steps/77-volumes.mjs`（本机只跑了 Chromium；不用 Chromium 独有的接口）：IndexedDB 存放处挂 `/root`、写、`sync`、重载页面后
  再挂内容相同；写 16 MB 随机内容后立刻关停，下一个 box 有它；同一浏览器的第二个页面挂同一个 key 得 `EBUSY`，第一个页面关掉后挂上；
  一个页面的 `unmount()` 返回后另一个页面立刻挂上并看到刚写的；页面转入后台（改写 `visibilityState` 并派发事件）、不调 `sync()`，
  在安静的 1 秒之内开始提交（存放处记下第一次 `put` 的时刻；计时器的提交不会早于改动后 1 秒），随后提交完；frame 模式的往返（存放处在嵌入方页面的源上）；`put` 抛 `QuotaExceededError` 时 `sync()` 失败、状态说出原因，
  恢复后提交成功；精简 box 得 `EOPNOTSUPP`；`npm ci` 的真实负载（上文“数字”）。
- `tests/e2e/volume-bench.mjs`：浏览器的基准（手动跑）。
- `tests/unit/persist.test.ts`：只 chmod、chown、utimes 的改动由后台同步存下（补通知之前失败）。

## 进度

- 2026-11-22：方向与三项取舍由用户定下（存放处由嵌入方给；同一个卷的第二个 box 拒绝；不走逐文件挂载合批这条路）。
- 第 1 步完成：内核里的卷（`src/kernel/fs/volume.ts`）、存放接口、Node 的存放实现、单元测试与基准；属性改动补上通知；
  铺层（`layEntries`）与从树生成条目（`nodeEntry`、`plainEntry`、`contentPiece`）由镜像挂载、`local` 子目录、快照导出与卷共用。
  整体合并删掉旧层不影响开着的文件：打开时内容已经读进内存（`Vfs.open`），实测在宿主目录的存放处上合并之后照常读出。
- 第 2 步完成：`box.mount` 的 `type: 'volume'`、`box.volumeStatus()`；存放处经端口服务给内核（frame 模式也是）；`indexedDbVolumeStore`
  （`h5box`）与 `hostDirVolumeStore`（`h5box/node`）；有卷时 `box.shutdown()` 等内核对关停的应答（至多 10 秒），页面转入后台或离开时
  落盘；`box.unmount()` 在用时的 `EBUSY` 说出是什么挡着（`mountBusy` 给原因，卷与别的外部存储都是）；精简 box 拒绝。
  测试在 Node 与 Chromium 上通过；Firefox、WebKit 合入时在工作站跑。`VolumeInfo` 去掉了：`mountVolume` 服务返回 `MountInfo`，
  代数与层数看 `volumeStatus`。
