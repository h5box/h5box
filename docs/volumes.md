# 持久卷：box 自己的、跨刷新保留的文件系统

> 状态：设计已定（2026-11-22）；第 1 步（内核里的卷）、第 2 步（嵌入接口）、第 3 步（分级合并、内存紧时放掉已落盘的内容、
> 只写改动的块）、第 4 步（目录挂载的 `local` 子目录落在卷里）与第 5 步（去掉旧的逐文件持久化 `persist`）已做。分步见文末，每步合入后更新“进度”。
> 代码：内核一侧 `src/kernel/fs/volume.ts`（`local` 子目录在卷里的树：`src/kernel/fs/extfs.ts` 的 `LocalDirs.kept`）；存放接口与经端口的
> 协议 `src/shared/volume-store.ts`；页面一侧 `src/api/h5box.ts`（`box.mount` 的 `type: 'volume'` 与目录的 `localVolume`、`volumeStatus`）与
> IndexedDB 的存放实现 `src/api/volume-store.ts`。

## 为什么

装依赖、解包、`git checkout` 这类负载是上万个小文件。逐文件的目录挂载（[local-dir.md](local-dir.md)）每个文件要出内核几次，
`close` 还要等落盘：这是“和盒外实时共享一个目录”的代价，合批最多省几倍。实测（各文档里已有的数字）：

| 做法 | 数字 |
| --- | --- |
| 内存文件系统建一个小文件 | 32 µs |
| 目录句柄挂载建一个小文件 | 5–7 ms |
| 快照层，2 万个文件、200 MiB | 写出 0.5 s（不压缩）；从它启动 0.2 s，多占 38 MiB，文件读到才取 |
| 以前的逐文件持久化（`persist`，第 5 步已去掉），同样的数据 | 存 0.7 s；恢复 1.4 s，全部读进内存，多占 225 MiB |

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
box.volumesPending;               // 同步可读：这只 box 的卷（含 localVolume）有没有还没落盘的改动，见“页面的生命周期”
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

存放处由嵌入方给（用户决定）：一个带四个必需方法与一个可选条件写方法（`putIf`）的对象，放在嵌入方自己的页面里，h5box 把它服务给内核
（frame 模式下也是；`Blob` 按引用传）。h5box 附带现成的实现（IndexedDB；Node 下是宿主的一个目录），也可以自己写：

```ts
interface VolumeStore {
  /** 存着的全部名字。 */
  list(): Promise<string[]>;
  /** 这个名字下存的东西，没有则 null。读的一方只按 slice 读，不整份进内存。 */
  get(name: string): Promise<Blob | null>;
  /** 存到这个名字下，替换原有的；要么整个存上，要么没变。 */
  put(name: string, data: Blob): Promise<void>;
  /** 条件写（比较交换）：仅当该名字当前存的字节与 `expected` 完全一致（为 null 时须不存在）才原子替换；写上回 true，不一致回 false 且不变。 */
  putIf?(name: string, data: Blob, expected: Blob | null): Promise<boolean>;
  /** 删掉这些名字；没有的不算错。 */
  delete(names: string[]): Promise<void>;
}
```

`key` 给卷起名，用来保证同一时刻只有一个 box 挂着它。选项 `compress`（默认 true，同快照导出）、`size`（卷的容量，默认同 tmpfs：4 GiB）。

**存放处怎样到内核**（`shared/volume-store.ts` 的 `serveStore`、`portStore`）：浏览器里内核在 Worker，存放处留在页面：
`box.mount` 开一个 MessageChannel，页面一端由 `serveStore` 接内核的调用（`list`、`get`、`put`、`putIf`、`delete` 请求，各带编号，
应答是结果或存放处抛的错的 `name` 与 `message`；存放处未实现 `putIf` 时不暴露该调用，内核退回 `put`），另一端随挂载调用交给内核，内核一侧是实现 `VolumeStore` 的端口客户端。
`Blob` 原样结构化克隆（按引用，不转成字节）；`get` 给内核的是页面用存放处给的 `Blob` 另做的一个（`new Blob([blob])`，同样按引用；
`src/shared/handoff.ts`，嵌入方给内核的 `Blob` 都这样），内核从不拿存放处自己的那个对象：frame 模式下内核切（`slice()`）嵌入方从 IndexedDB 取出的 `Blob` 时，Chromium 偶尔把 frame 的
渲染进程当作发了坏消息结束掉（[architecture.md](architecture.md)“浏览器差异”缺口 18）。页面不信任来的请求：名字要是字符串，数据要是 `Blob`，否则那次调用以 `TypeError`
失败；`get` 给的东西克隆不了时那次调用以 `DataCloneError` 失败，不会挂着。存放处的错到了内核仍是那个名字与消息，状态和
`sync()` 的错误里写成 `commit failed: QuotaExceededError: …`。frame 模式下端口直接交给 frame 里的内核 Worker（不经 frame 页面），
存放处仍在嵌入方的页面与源上（IndexedDB 是嵌入方源的）；Web Lock 在内核所在的源（frame 的源）上：几个站点共用一个 frame 源时，
`key` 相同就互相挡住（各自的存放处并不相干），这种部署下 `key` 里带上站点自己的前缀。Node 下内核在同一线程，
对象原样交给内核，不走端口。卷没了（`unmount()`、box 自己 `umount`、关停）内核一端发 `end` 并关端口，页面随之关掉自己一端；
挂载被内核拒绝时页面当即关掉。

**IndexedDB 的存放实现** `indexedDbVolumeStore(name)`（`src/api/volume-store.ts`，从 `h5box` 导出）：页面所在源上名为 `name` 的
一个数据库，一张表 `blobs`，键是名字、值是 `Blob`（经 `putIf` 写的清单存成 `ArrayBuffer`，便于在同一个读写事务里同步逐字节比对；
先前版本以 `Blob` 存下的旧清单在首次 `putIf` 比对匹配后升级为 `ArrayBuffer`）。`put`、`putIf`、`delete` 各是一个读写事务（`durability: 'strict'`，引擎不认就忽略），
事务 abort 即以事务的错误失败（如 `QuotaExceededError`），要么全成、要么没变；`get` 给存着的 `Blob`（浏览器把大的 Blob 存成文件，
读的一方只 slice）；`list` 是 `getAllKeys`。连接在第一次用时打开，别处删库或升级（`versionchange`）、浏览器关了连接时放开，下次用时重开。
WebKit 的无痕（不持久的）会话里 IndexedDB 存不了 `Blob`（`UnknownError`，存字节可以；Chromium、Firefox 没有这个限制）：`put` 碰到这种失败就改存
这个 Blob 的字节并从此都存字节，`get` 把字节包成 `Blob` 给回——卷照常提交，只是每层在内存里多拷一份，数据也只活到那个会话结束。
没有 OPFS 的存放实现。

Node 下的存放实现是 `hostDirVolumeStore(dir)`（`src/node/volume-store.ts`，从 `h5box/node` 导出）：一个名字一个文件；`put` 先写到同目录的
`.put-<随机>`、`fsync` 后改名盖上（整个替换），`putIf` 写好 `.put-<随机>` 后经同目录的锁文件 `.lock-<名字>`（`O_CREAT | O_EXCL`）跨进程串行地读回比对再改名盖上，`get` 是 `fs.openAsBlob`（按片读），以 `.` 开头的名字不算存着的。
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
- **`box.volumesPending`**（只读的布尔值）：这只 box 挂着的卷里有没有还没落盘的改动（各卷 `volumeStatus().pending` 的“或”；
  没有卷时 false），当场读、不问内核，`beforeunload` 里也读得到：有就请浏览器提醒（`event.preventDefault()`），没有就不拦。
  内核在卷变脏时置上、提交完清掉，写在与页面共享的一个 `Int32Array` 里（第一次挂卷前给内核，内核调用 `watchVolumes`）；frame 模式下
  内核在别的源、不共享内存，改由内核在它变化时发事件（`volumes-pending`），读的是最近收到的那个。精简 box 总是 false。
  比内核旧的 frame 不认 `watchVolumes`：挂着卷时总是 true（宁可多问一次），没有卷时 false。
- 自动的那次不报结果：要知道存上没有，嵌入方自己 `await box.sync()`，失败时 `volumeStatus().error` 说原因（如配额满）。
- **存放处会被浏览器清掉**：IndexedDB 的存放处在嵌入方页面的源上。磁盘紧张时，没得到持久授权的源可能被整个清掉，Safari 还会清
  七天没有交互的源。嵌入方可在自己页面上调 `navigator.storage.persist()` 申请免于前一种（浏览器可以不给，Firefox 会弹窗），h5box
  不替它调，见 [browser-capabilities.md](browser-capabilities.md) 的 B。

### 卷里再挂目录

- 卷的挂载点下面可以再挂别的（如 `/root` 是卷，`/root/skills` 挂嵌入方的目录）。里面挂的东西不进卷：卷只存它自己的内存文件
  系统，挂载点那个目录本身在卷里（空的）。下次只挂卷时那里是个空目录，要的话再挂一次。
- 卸载的次序是先里后外：里面还挂着时卸卷得 `EBUSY`（“/root is in use: /root/skills is mounted inside it”），卷照旧挂着、什么也没丢。
- `unmount()` 返回意味着：最后一次落盘已经完成（存放处里有卸载前的全部改动），锁（Web Lock 与同一 JS 环境里的登记）已经放开，
  别的页面或 box 可以立即挂同一个 `key` 并看到这些改动。落盘失败时 `unmount()` 失败，卷照旧挂着。

### 目录挂载的 local 子目录（`localVolume`）

```js
await box.mount('/mnt/project', {
  type: 'directory',
  handle,
  local: ['**/node_modules', '!packages/legacy/node_modules'],
  localVolume: { store: indexedDbVolumeStore('my-app-deps'), key: 'project-deps' },
});
await box.volumeStatus('/mnt/project'); // 同上
await box.unmount('/mnt/project');      // 先落盘再卸，放开 key
```

- **形状**：`{ store, key, compress? }`，含义同 `type: 'volume'` 的（没有 `size`：容量取默认）。没有 `local`（或是空的）却给了、
  不是这个形状（多了别的键、`store` 不是存放处、`key` 是空的、`compress` 不是布尔值）：`EINVAL`，目录与卷都还没打开。
  **不给：与以前完全一样**（只在内存、卸载即丢、快照导出时带上）。
- **卷的树就是目录的树**：这个挂载的全部 `local` 目录都在这一个卷里，各在它从目录根起的路径上（`packages/a/node_modules`），
  加上通往它们的目录，别的什么也没有。挂载时卷照常铺层（文件只带加载器，读到才取）；box 读到它们的上级目录时（磁盘上列出来的、
  box 新建的）接上，磁盘上有同名目录的遮住它（同快照的接回，[snapshots.md](snapshots.md) 的“`local` 子目录”）。
- **卷的语义照搬**（同一个 `Volume`，内存文件系统是它的 `VolumeFs`）：自动落盘的节奏、`box.sync()`、`box.unmount()` 先落盘再卸并放锁
  （落盘失败则卸载失败、挂载照旧）、box 自己 `umount`、`box.shutdown()` 与页面转入后台时落盘、同一个 `key` 被别的 box 或标签页占着
  （单独挂着的卷、另一个目录挂载的 `localVolume`）时整个挂载 `EBUSY`（锁在读目录之前拿）、落盘失败的报告（`volumeStatus(挂载路径)`）、
  `fsBytes` 只计读进内存的部分、frame 模式（存放处留在嵌入页面、经端口服务给内核）。
- **box 做的，卷跟着做**：box 删掉留在内存里的目录（`npm ci` 先 `rm -rf node_modules`），卷里的随之删掉；box 删掉、移动磁盘上的目录，
  卷里它下面的跟着删掉、移动（移到的地方原有的换掉）。被删的目录下面有卷为磁盘上已经没有的目录留着的，一起删掉，内核日志记一条
  `warn`（“removed with /gone: what its volume kept for gone/y/node_modules”）。通往它们、不再通往任何留着的目录的目录随即去掉。
- **box 没看见的，卷不动**：磁盘上的目录在外面被删、被移走（宿主上切了 git 分支），卷里为它留着的照旧在，box 里看不到；
  那个目录回来时（或 box 在那里 `mkdir`）又接上。
- **再挂时规则不同**：卷里有、这次规则不再留的（没有命中，或被排除）在挂载时删掉，内核日志记一条 `warn` 说出是哪些（“removed what
  local no longer keeps: a/node_modules”）；规则仍留的照旧在，哪怕磁盘上眼下没有它的上级目录；这次才留、卷里没有的同第一次：磁盘上
  有同名目录就遮住它（显示为空），没有就等 box `mkdir`。理由：规则是嵌入方的意图，不再留的就是不要了（留着也再看不到，是删不掉的
  垃圾）；仍留的绝不无声地删。
- **只读挂载、写要授予**：照 `local` 的现状收下：磁盘只读（或要授予），留在内存里的目录照常可写（它们本来不在用户的磁盘上，不在授予管的
  范围内）；磁盘上没有的目录 box 建不了（上级目录只读，`EROFS`）。**精简 box**：`local` 在那里就是 `EOPNOTSUPP`，`localVolume` 也是（同卷）。
- **快照**：落在卷里的不进导出（卷不进快照）；快照存着的 `local` 目录也不接到这样的挂载上（卷是它们唯一的来源），没被接走的照旧由下一次导出带下去。
- frame 里的内核比 h5box.js 旧、不认 `localVolume` 时：`box.mount()` 挂上后问一次 `volumeStatus`，问不到就卸掉并以 `EOPNOTSUPP` 拒绝，不会悄悄只放在内存里。
- 磁盘上被遮住的同名目录原样保留，box 从不读它，见 [local-dir.md](local-dir.md) 的“留在本地的子目录”。

## 语义

- **是另一个文件系统**（`st_dev` 不同）：跨它改名 `EXDEV`，`df` 有自己的一行。不在快照、检查点、回滚之内（同别的挂载）。
- **第一次挂**（存放处没有清单）：挂载点下原有的东西复制进卷（如镜像里 `/root/.bashrc`；镜像的文件只带加载器，不读内容，
  第一次提交时经加载器读出写进层），之后就是卷自己的。以后换了基础镜像，卷里的那几个文件不跟着变（同 Docker 的卷）。
  只复制内存文件系统上的挂载点（根文件系统、tmpfs）；挂载点下别的挂载不复制，卷挂上后被盖住（同 Linux）。
- **只有一个写的**（用户决定）：同一个 `key` 已经被另一个 box 挂着，`mount()` 以 `EBUSY` 失败（“volume "<key>" is in use by
  another box”），不给只读的视图。浏览器里靠 Web Lock（名为 `h5box-volume:<key>`，挂着时一直拿着：嵌入方删存放处之前可以先拿它，拿不到就是有页面挂着；同一个浏览器配置的各标签页；重载时等前一页最多 3 秒），同一个 JS
  环境里（Node 的多个内核）另有一张登记表，立即拒绝；之外的并发（另一台设备写同一个存放处）靠条件写清单（`putIf`，比较交换）发现：发现后
  这个卷不再落盘（`sync()` 以 `EBUSY` 失败，状态里的错误说明是哪一代清单），这次写进去的层删掉，记内核日志，内存里的照常可用
  （自写存放处没实现 `putIf` 时退回提交前核对清单再 `put`，留有核对到写入之间的窗口）。
- **何时落盘**：有改动后安静 1 秒，或者距第一处未落盘的改动满 5 秒；`box.sync()`、卸载时立即落盘并等它完成，内核关停
  （`box.shutdown()`）也先落盘；页面转入后台或离开时立即落盘、不等（见“页面的生命周期”）。`fsync` 不等落盘（数据在内存里，同现在）。
  关页或崩溃丢的是最后一次提交之后的改动；一次提交要么全在、要么全不在。同一时刻只有一次提交，提交途中的改动算下一次的。
- **落盘失败**（存放处报错、配额满）：这一批改动并回未落盘的，5 秒后再试；状态能查到（`pending` 有无未落盘的改动、`gen` 与
  `committedAt` 最近一次提交、`error` 最近的错误，成功一次即清空），内核日志记 `warn`。卸载时落盘失败则卸载失败、卷照旧挂着。
- **存放处坏了**（清单不是 JSON 或字段不对、层缺了、大小或摘要对不上、引用了不在它之前的层）：`mount()` 以 `EIO` 失败并说出
  是哪一个（“volume "<key>": layer-… is missing”），存放处原样不动；绝不当成空卷接着写。挂载只读各层的头与索引，层的内容
  里坏了一个字节要到读那一块时才发现（读那个文件得 `EIO`，同快照层）。
- **容量与计费**：卷里的文件不论内容在内存里还是只在层里，都按大小计入卷的已用（`MemFs.chargeImages`，同 tmpfs 的口径，
  节点也计），超过 `size` 得 `ENOSPC`；落盘前后已用不变；`df` 那一行是卷的大小与这个已用。box 的 `limits.fsBytes` 只计卷在
  内存里的部分（`MemFs.heldBytes`：读进来的、写了的，落没落盘都算），只在层里的不计；节点照旧全部计入 `fsFiles`；卸载后退还。
  挂载时已存的内容照计入已用、不因超出 `size` 而拒绝挂载，之后的写得 `ENOSPC`，删掉东西再写。
- **内存紧时放掉**（`VolumeFs.reclaim`、`MemFile.drop`）：一次写（含截短、加长、整份替换）在 `fsBytes` 里放不下时——写的是卷、
  根文件系统还是 tmpfs 都一样——先让各卷放掉已落盘、此后没改、没有打开着的文件在内存里的那份（退回只带加载器，再用时从层里读），
  从最久没用的开始（读进来、打开都算用），够了就停；还不够才 `ENOSPC`（`onLimit` 的 `kind` 是 `fs`）。读进来的不受上限拦：
  读进来之后超出的部分由别的文件让出，让不出就暂时超着，之后的写先放掉它。不放的：没落盘的改动（不为腾地方提前落盘，等定时的
  那次）、打开着的文件（映射着的也开着）、正在改的那个文件自己。没设 `fsBytes` 时什么都不放，读进来的一直留着（同以前，也同镜像
  里的文件）。
- **内核里读卷的文件**：内容随时可能被放掉，所以读进来（`MemFile.load`）之后要在同一段同步代码里用，隔着 `await` 的用 `readAsync`
  （`Vfs.open` 读进来就打开，打开着的不放）；没读进来就读的得 `EIO`，不会读到空内容。改内容只经 `write`、`truncate`、`setContents`
  （卷靠它们记改过的块）。
- **信任**：卷里的内容与存放处同等可信。h5box 用摘要防损坏，防不了能改存放处的人；别把卷挂在放程序的目录上。挂载点不能是 `/`
  （`EINVAL`）。
- **box 自己卸载**（`umount`）：同卸载，落盘后放锁；失败只记日志（挂载已没了）。页面随之放开存放处。套接字节点不存。
- **精简 box** 不读镜像，挂不了卷（`EOPNOTSUPP`，即 `ENOTSUP`）；两种 box 都要读的数据放目录挂载。
- **不适合的**：几百 MiB 以上的大文件：落盘只写改过的 64 KiB 块，但读、改都要整份进内存（不按页读），设了 `fsBytes` 的还要
  容得下它；这类放 OPFS 挂载（就地读写）。

## 存放的格式

存放处里只有两种名字：`manifest`，和每层一个 `layer-<id>`。

- **层**是一个 `.h5img`（版本 3，[snapshots.md](snapshots.md) 的“格式与完整性”），写出器与读取器都是现成的（`encodeImage`、
  `ImageReader`）。内容是相对更早各层的差异：改过、新建的项；whiteout（`w`）；整个换掉的目录（`q`）；只为子项而在的目录（`k`）；
  内容没变、只是改了名或属性的文件写成对更早一层的引用（`b` 指 `lower` 里的第几个，`o` 是那里的偏移），不重写内容；改过一部分的
  写成按顺序的几段（`x`：每段 `[长度, 偏移]` 在本层的内容流里，或 `[长度, 偏移, b]` 在 `lower[b]` 里），改过的块在本层、其余
  引用原来所在的层，各段长度之和是 `s`（只有一段时仍写 `o`、`b`）。`lower` 列出它下面的层（写它时清单里留下的，id 与摘要，
  最早的在前；第一层与整体重写出的层是空表）：挂载时核对每个都是清单里在它之前、摘要相同的层，引用的段都在那一层里。
  硬链接的 inode 只要有一个名字要写，就把它所有的名字写进同一层。
- **清单**是一小段 JSON：`{ version: 2, gen, writer, layers: [{ name, id, sha256, stored, size }] }`。版本 2（第 3 步起，层里可有 `x`）；
  版本 1 照常读，下次提交写成 2；之前的 h5box 见到版本 2 以 `EIO` 拒绝挂载（“the manifest is not valid: version 2”），不会读错。`layers` 从最早到最新；
  `sha256` 是那一层的摘要（头加索引），读的时候每一块都追得到它；`stored`、`size` 是存储的字节数与内容流的长度（算垃圾比例）。
  `gen` 每次提交加一，`writer` 是这次挂载的随机标识：提交前读回清单，`gen`、`writer` 不是自己上次写的就是别处有人在写。
  例外是 `writer` 就是这次挂载自己：那是存放处报了失败、其实存上了的一次 `put`/`putIf`（应答丢了）。这时照常提交，`gen` 接着存放处
  里的那个往上加；那次“失败”的层不在新清单里，此次提交成功后随之清掉（这一批改动已并回未落盘的，新的一层全都带着）。
- 提交的顺序（合并与否都一样）：先在编层与 `put` 之前核对索引树与下层引用，再 `put` 新层，`get` 回来按它的摘要打开（核对存上的就是这一层，之后读这次写出的文件经存放处里的
  这一份，不留编码出的 Blob），再 `get` 清单核对 `gen`、`writer`，支持 `putIf` 时先 `list()` 记下眼下不在新清单里的 `layer-*`，再以 `putIf` 条件写清单（没有 `putIf` 时退回 `put`），最后 `delete` 被合并掉的层以及（条件写成功后的）那些未进清单的层（失败只记日志）。
  `put` 新层之后提交失败会清掉刚存下的层（若清单写入本身报错，则先读回确认清单未引用它再删）。挂载时不清扫，避免删掉别处正在提交的层；断电中途留下的层由下一次条件写提交成功后清掉。

## 写：一次落盘

1. 内存文件系统的改动通知（`MemFs.onChange`）攒成“脏”的 inode 集合。chmod、chown、utimes 原来不通知，已补上
   （`SuperBlock.changed`）；改内容、名字、链接数的各条路（写、截短、`setContents`、共享映射写回、copy_file_range、sendfile、
   fallocate 都经 `MemFile.write`/`truncate`；改名、链接、删除、建目录、符号链接、mknod 经 `MemDir`）都通知，链接与删除还
   通知那个 inode 本身；`Kernel.writeLazyFile` 也通知。落过盘的文件改内容时还记下改过的 64 KiB 块（`MemFile.changes`：写的范围、
   写过末尾时中间的空洞、截短与加长的那一段；整份替换的不记，按整份写）。
2. 到点后在内核线程上一次算完（中间不让出）：拿脏的目录与上次提交时的样子比（每个目录记着当时的项，每个节点记着当时在
   哪些目录里叫什么），得出差异的树：去掉的名字写 whiteout；新来的名字整个写（目录连同里面的一切；那里原来有东西则 `q`）；
   脏目录写属性，其余路过的目录 `k`；脏的文件写它现在的每个名字；硬链接补齐全部名字。内容仍是某一层的（来源是那层的加载器）
   写成引用；记了改过的块、还有没改的块的，改过的块复制出来写进这一层，其余写成对原来那层的引用（`x`）；其余的整份写，先
   `freeze()`（之后有人改它先复制）。要写内容的文件从这时起按“这次写出的样子”记改过的块。清空脏集合，之后的改动算下一次的。
3. 让出去做：要合并的话把被并的层合进来（见“合并”）；`encodeImage` 写成 Blob（压缩用平台的 `packChunk`，同快照导出）→ 上面的
   提交顺序。期间 box 照常应答。
4. 成功：记下新的“上次提交的样子”；这次写出、此后没再变的文件记下内容来源（那一层的加载器；还没读进来的文件此后也从
   那一层读），之后改名不重写、内存紧时可以放掉；期间又改了的，改过的块记在这一层上，下次只写它们。`freeze` 期间被改的文件
   复制出的那份算的账退还。失败：这一批并回脏集合、改过的块并回之前记的，等下一次。

## 合并

层多了启动慢，旧层里被删、被改写的内容是垃圾。

- **分级合并**（平时，`Volume.keep`、`compose`）：每次提交先估这一层有多大（每个改动的节点 64 字节，加要写的内容；改了块的按
  改过的块算；起码 4 KiB），最新的一层（存储的字节数）不超过它的两倍，就把那一层并进这次的层、累计进去，再看下面一层，直到某层
  比累计的两倍还大。于是每层都比它上面所有层加起来的两倍还大：层数是对数级，一个字节随合并被重写的次数也是对数级，底下的大层
  在上面攒到它的一半之前不再重写，对它的引用一直有效。并的做法：被并的几层的索引树（从它们的 Blob 读，不再 `get`）与这次的改动
  按铺层的语义合成一层（whiteout 盖掉下面的；目录合并，下面没有目录或是 whiteout 时成为不透明的；`k` 的取下面的属性；硬链接的键
  重编，每个 inode 由树序里第一个还在的名字带内容）；文件内容落在被并的层上的段复制进新层（同一段只复制一次），落在留下的层上的
  仍是引用；`lower` 是留下的层。
- **整体重写**：垃圾（各层内容流长度之和里不再被活着的文件引用的部分，按提交增量地记；改过的块只算那些块）超过一半且各层内容流
  合计超过 16 MiB，或者分级合并要连最底下那层也并进来（这次加上面各层够它的一半），或者层数到 24（分级合并下到不了），就把活着的
  整棵树重写成一层（差异相对“空”：无 whiteout、无引用）。
- 两种都在同一次提交里做、步骤相同（先 `put` 新层……最后删被并的层），断在任何一步，重新挂载看到的恰是最后一次成功提交的样子，
  留下的层由下一次成功提交清掉。提交成功后，内容（或改动前的样子）在被并的层上的文件改从新层读（`moveSource`；还没读进来的也是），
  所以删掉被并的层不影响它们（正读到一半的那一次若因此失败，改从新层再读）；打开着的文件内容已在内存里。

## 读：挂载

拿锁 → 读清单 → 逐层 `get`、核对大小、按清单里的摘要打开、核对它引用的层与引用的范围（全部核对完才动手）→ 按顺序铺到
卷的内存文件系统上（文件只带加载器；与根文件系统铺镜像、`local` 子目录接回是同一个 `layEntries()`）→ 挂上，开始接改动通知（挂载时不清扫未进清单的层，留到下一次条件写提交后清）。启动的代价随文件个数（索引）而不是字节数。

## 与现有机制的关系

- **`persist`**（以前的逐文件持久化：`boot({ storageKey, persist })`、`box.enablePersistence()`，Node 的 `persistStore`；把 `/root`、`/home`
  或整棵树与镜像的差异逐文件存进 box 所在源的 IndexedDB，启动时全部读进内存）：第 5 步去掉，不留兼容代码，直接用卷（用户定）。
  要跨刷新保留的目录各挂一个卷（演示页把 `/root` 挂成 `indexedDbVolumeStore` 的卷）；原来 `persist: ['/']` 的“整个根文件系统的改动
  跨刷新保留”不再有，整个系统的状态用快照（[snapshots.md](snapshots.md)）。它留在浏览器里的数据 h5box 不读、不迁移、不清：box 所在的源
  （用 frame 时是 frame 的源）上名为 `h5box:<storageKey>` 的 IndexedDB 数据库（演示页的是 `h5box:h5box-demo`，`?rootfs=` 换了镜像的是
  `h5box:h5box-demo:<镜像的路径>`），嵌入方要清就在那个源上 `indexedDB.deleteDatabase('h5box:<storageKey>')`。
- **`local` 子目录**（目录挂载里留在内存的子树）：给了 `localVolume` 时落在一个卷里，于是跨刷新保留（上文“目录挂载的 local 子目录”）；
  规则加了排除（`!`），并修掉了“存储上被遮住的同名目录让父目录删不掉却报成功”（[local-dir.md](local-dir.md)）。
- **快照**：同一种层格式、同一个写出器。卷不进快照；落在卷里的 `local` 子目录不随导出，没给 `localVolume` 的照旧随导出（原计划在落到卷里
  之后去掉这条路，因为不给 `localVolume` 的挂载与以前完全一样而留着）。

## 分步

1. 内核里的卷：存放接口、清单、挂载、落盘、整体合并、锁、失败处理；Node 下的存放实现；随机改动的往返测试与各个断点的测试。
2. 嵌入接口：`box.mount` 的 `type: 'volume'`、把页面里的存放处服务给内核（含 frame）、IndexedDB 的存放实现、`box.sync()`、
   状态、关停等最后一次落盘、页面转入后台时落盘；三种浏览器的端到端测试；真实负载的数字（`npm ci`、2 万个文件）。
3. 分级合并；已落盘的内容在内存紧时放掉（`fsBytes` 随之只计在内存里的部分）；大文件持续写入时的重写放大。
4. `local` 子目录落到卷里（目录挂载的 `localVolume`），规则加排除，修父目录删除的缺陷。
5. 去掉 `persist`，直接用卷（用户定：不留兼容代码）。

## 数字

快照基准的同一个夹具（`tests/e2e/snapshot-fixture.mjs`：300 个源文件约 2 MiB，node_modules 2 万个文件 200 MiB），经内核写进
挂在 `/root` 的卷，存放处是宿主的一个目录（`hostDirVolumeStore`）。`node tests/integration/volume-bench.ts [文件数] [MiB] [部分]`
（不进默认测试，不需要 demo/apps；存放处放在 `$TMPDIR` 下，跑完删掉；部分是 base、commits、memory、big，默认全跑）。
本容器 4 核，单次运行，作量级参考。

| | Node |
| --- | --- |
| 第一次落盘，压缩 / 不压缩 | 3.9 s，层 60.1 MiB / 0.9 s，层 202.4 MiB（含 `fsync`） |
| 改 12 个文件后的落盘 | 16 ms，层 25.8 KiB |
| 在新内核里挂载到可用（2 层 / 1 层） | 135 / 109 ms；JS 堆加 ArrayBuffer +15.2 MiB |
| 之后读一遍全部 20 302 个文件（压缩 / 不压缩） | 3.8 / 1.6 s；+240 MiB（内容进了内存，另有各层的块缓存） |
| 整体重写（压缩，垃圾过半后的下一次提交，文件都还没读进来：从旧层读出再写） | 8.6 s，60.1 MiB |

第 3 步的三件，同一夹具与容器（`commits`、`memory`、`big` 三部分；“之前”是第 2 步的代码跑同一段）：

| | 之前 | 之后 |
| --- | --- | --- |
| 连续 200 次提交，每次改 12 个文件（压缩） | 62.2 s；层数 1→24 循环 8 次 | 6.5 s；层数一直 2–3 |
| 这 200 次写出的层合计 | 485.5 MiB，其中 8 次整体合并 481.1 MiB | 21.0 MiB，其中 160 次分级合并 20.1 MiB |
| 之后在新内核里挂载到可用 | 201 ms，9 层 | 144 ms，3 层 |
| `fsBytes` 64 MiB，挂载后读一遍全部（压缩） | 3.8 s；计入的一直是 202.1 MiB（挂载时就全计） | 3.9 s；计入的至多 64.0 MiB；JS 堆加 ArrayBuffer +99 MiB（之前 +238 MiB） |
| 　之后写 32 MiB | `ENOSPC` | 77 ms |
| 　之后再读前 1000 个文件（已放掉的从层里读） | 22 ms（都在内存里） | 191 ms |
| 256 MiB 的文件（不压缩）改其中 1 MiB 后落盘 | 0.95–1.2 s，写 256 MiB | 12–21 ms，写 1.0 MiB（第二次并进上一层，2.1 MiB） |
| 　追加 1 MiB 后落盘 | 0.8–1.3 s，写 257–258 MiB | 17–46 ms，写 1.0 MiB（第二次并进上一层，4.1 MiB） |

对照快照的数字（[snapshots.md](snapshots.md)）：导出压缩 3.3 s、不压缩约 0.5 s；从层启动约 0.2 s、+38 MiB（含 shell）。
卷的第一次落盘多了写盘（`fsync`）与读回索引；挂载后多占的是节点、加载器与“上次提交的样子”（每个目录的项、每个节点的名字）。

浏览器：同一个夹具，`node tests/e2e/volume-bench.mjs`（先 `npm run build`；要 demo/apps）在 Chromium 153 里解进挂在 `/root` 的卷，
存放处是 `indexedDbVolumeStore`；浏览器的数据目录在本容器的磁盘上（`$TMPDIR`，不是内存盘），IndexedDB 的用时随磁盘而变。
重载页面后在新 box 里挂载；挂载前已有 3 层（挂载时复制的镜像 `/root`、解包、改 12 个文件；第 2 步时量的，分级合并之后第一层
并进了解包那层，是 2 层）。本容器 4 核，单次运行，作量级参考。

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
| 之后 `box.sync()` | 0.78 s；计时器先提交的 package 文件那一层并了进来，一层，压缩后 9.2 MiB（第 2 步时 0.84 s，两层） |
| 重载页面后挂载 / 到第一条命令（`ls`、`find`）跑完 | 23 / 257 ms（后者含新 box 起第一个进程）；`MountInfo` 1390 个文件、40.0 MiB |
| `node` 加载 react、react-dom、typescript（内容此时才从层里读） | 0.38 s |

页面转入后台：改一个小文件后立刻转入后台，12 ms 后开始提交、28 ms 时提交完；同一处 `box.sync()` 一次 23 ms。

目录挂载的 `localVolume`（第 4 步）：同一个 react-ts 模板的 `npm ci`（离线缓存，1381 个文件、7 个链接）装进目录挂载里留在内存的
`node_modules`，卸载（或 `sync()` 后重新载入页面）再以同样的选项挂上，然后跑第一条用到依赖的命令（`node` 加载 react、react-dom、typescript）；
对照不给 `localVolume`：再挂后要重新 `npm ci`。Node 是 `tests/integration/localdir.test.ts`（宿主目录的存放处，压缩），Chromium 153 是
`76-localdir.mjs`（OPFS 目录句柄加 IndexedDB 的存放处，压缩；数据目录在本容器的磁盘上）。本容器 4 核；Node 两次（第二次与别的集成测试
同时跑），Chromium 一次，作量级参考。

| | Node | Chromium，页面 | Chromium，frame |
| --- | --- | --- | --- |
| `npm ci` 装进卷 | 3.0–3.6 s | 2.7 s | 2.6 s |
| 卸载（含最后一次提交）/ 重新载入前的 `sync()` | 471–611 ms | 785 ms | 763 ms |
| 再挂 | 12–19 ms | 25 ms（另见下） | 21 ms |
| 再挂之后第一条用到依赖的命令 | 189–260 ms | 407 ms | 412 ms |
| 对照：重新 `npm ci`（`node_modules` 留在内存） | 2.7–4.3 s | 2.6 s | |

再挂加第一条命令约 0.2–0.4 s，重新 `npm ci` 要 2.6–4.3 s（离线缓存已在 box 里；要下载时更久）。Chromium 页面模式下，重新载入后第一次挂
这个 OPFS 目录不论带不带卷都要约 2.9 s（步骤里先只挂目录、不带卷：2894 ms，之后带卷的那次 25 ms；frame 模式只挂目录 4 ms）：是浏览器的
句柄在新的内核 Worker 里第一次用，与卷无关，没有查清在等什么。

## 测试

- `tests/unit/volume.test.ts`（Node，不需要 demo/apps；存放处在内存里，只供测试）：随机改动（写、追加、任意位置写含写过末尾、
  截短与加长、读、删、建、改名含整目录、跨目录、盖住已有的、交换，chmod、chown、utimes、硬链接、符号链接、文件与目录互换）三个
  种子多轮提交，每次提交后在新内核里挂同一个存放处，整棵树逐项相同（名字、类型、权限、属主、修改时间、链接数、大小、内容、链接
  目标、硬链接同一个 inode），途中有提交进行时的改动、多次分级合并与一次整体重写，一个种子的 `fsBytes` 很小（内容放掉又读回），
  存放处里只有清单与它的层；普通提交、分级合并、整体重写的每一步失败或断电：重新挂载看到的恰是最后一次成功提交的样子，留下的层
  被清掉，被并的层以下的层原样，失败后再提交成功；改名大文件、大目录、只 chmod 的层很小；大文件改一块、跨两块、追加、截短、写过
  末尾，层只多改过的块（改之前每次多整份）；第 2 步的代码写出的卷（清单版本 1，`volume-v1.json`）挂上、照常读，再提交为版本 2；
  64 次小提交层数至多 6、底下的大层不再写、每层大于其上一层，垃圾过半时整体重写；单写者；存放处报了失败其实存上的清单（下一次
  提交照常，那次删掉的文件不回来）；各种损坏得 `EIO` 且存放处不动，内容里坏一个字节读时 `EIO`；第一次挂载的复制、再挂载时文件
  不读、按大小计费、`ENOSPC`、`df`；`fsBytes` 只计内存里的：没落盘的不放（`ENOSPC`），落盘后按最久没用的先放、读回时别的让出、
  打开着的与正在改的（按路径截短）不放、比上限还大的文件照读，卸载后全退（改之前写第五个文件就 `ENOSPC`）；安静 1 秒与满 5 秒
  （注入的时钟）、失败 5 秒后重试、`sync()`、卸载、关停；宿主目录的存放实现。
  页面的存放处（同文件，内核在端口后面的 `H5Box`，同浏览器里不用 frame）：经端口的四种调用（`Blob` 原样、存放处的错带名字与
  消息、不像样的请求以 `TypeError` 拒绝、克隆不了的结果以 `DataCloneError` 失败、`end`）；挂着时页面服务存放处，卸载、box 自己卸载、
  被内核拒绝、关停后放开；关停等最后一次落盘（存放处每次 `put` 400 ms，比 300 ms 的宽限长：改之前失败）；内核不应答关停时 10 秒后
  照旧结束并记 `warn`（模拟的时钟）；不适用的选项与不是存放处的对象 `EINVAL`；有卷时页面转入后台或 `pagehide` 落盘，没卷时不监听。
- 目录挂载的 `localVolume`（同文件，假目录句柄、内存里的存放处，经内核的服务）：挂、写（含链接、深处的 `node_modules`）、`sync`、卸载后
  存放处里恰是这些、磁盘上没有，再挂（以及别的 box）都在，读之前不计入 `fsBytes`；同一个 key 被卷或另一个目录挂载占着时 `EBUSY`、
  不留下挂载；规则变了（不再留的删掉并记日志，留的在上级目录不在磁盘上时照旧留着、回来后接上）；box 删、移的目录卷里跟着删、移，不留下
  空的通路，box 新建的上级目录当即接上卷里的，删掉的目录下卷为别处留着的一起删掉并记日志；落盘中途断掉后再挂是最后一次成功提交的样子，
  落盘失败时卸载失败、挂载照旧；只读挂载照收；快照的导出不带；形状不对 `EINVAL`，目录与卷都没打开。页面的存放处：经端口服务（目录与
  存放处各一个）、`volumeStatus`、`sync`、卸载后放开，页面里 `EINVAL` 时什么也不服务，比 h5box.js 旧的内核（不认 `localVolume`）卸掉并
  `EOPNOTSUPP`。这些在改之前全部失败。
- `tests/unit/lite.test.ts`：精简 box 挂卷以 `EOPNOTSUPP` 拒绝、`volumeStatus` 也拒绝；`lite-mount.test.ts`：目录的 `localVolume` 也是。
- `tests/integration/localdir.test.ts`（Node，并在它现有的 box 里）：react-ts 模板的 `npm ci` 落进 `localVolume`（宿主目录的存放处），
  卸载、再挂后 `node` 加载 react、react-dom、typescript 与 `.bin` 的链接都在，目录上没有 `node_modules`；对照重新 `npm ci`（上文“数字”）。
- `tests/e2e/steps/76-localdir.mjs`（Chromium；Firefox、WebKit 合入时在工作站跑）：OPFS 目录句柄加 IndexedDB 的卷，`npm ci`、`sync()`、
  重新载入页面、再挂，依赖可用、目录上没有 `node_modules`，不用 frame 与 frame 模式各一遍。
- `tests/integration/volume.test.ts`（Node，经公开的 `box`，宿主目录的存放处，要 demo/apps 的 BusyBox）：挂在 `/root`，shell 建的
  文件、目录、符号链接、硬链接、FIFO、权限与修改时间，`box.sync()`、关停后新 box 挂同一个存放处逐项相同（关停前没提交的也在）；
  `volumeStatus` 的各字段；同一个 key 第二个 box 挂得 `EBUSY`；进程在里面工作时卸载得 `EBUSY` 并说出是哪个进程；不适用的选项、
  挂在 `/`、空 key `EINVAL`；卷里再挂宿主目录：里面的文件不进卷（新 box 只挂卷时那里是空目录），里面还挂着时卸卷 `EBUSY`
  并说出是哪个挂载，先卸里面的再卸卷成功。
- `tests/e2e/steps/77-volumes.mjs`（Chromium、Firefox 的回归里跑；WebKit 只作记录，12 个步骤都过）：IndexedDB 存放处挂 `/root`、写、`sync`、重载页面后
  再挂内容相同；写 16 MB 随机内容后立刻关停，下一个 box（`fsBytes` 8 MiB）有它，读过后内存里的有界、放掉后从 IndexedDB 读回相同，
  改其中一块后提交的层不到 1 MiB；同一浏览器的第二个页面挂同一个 key 得 `EBUSY`，第一个页面关掉后挂上；
  一个页面的 `unmount()` 返回后另一个页面立刻挂上并看到刚写的；页面转入后台（改写 `visibilityState` 并派发事件）、不调 `sync()`，
  在安静的 1 秒之内开始提交（存放处记下第一次 `put` 的时刻；计时器的提交不会早于改动后 1 秒），随后提交完；frame 模式的往返（存放处在嵌入方页面的源上）；`put` 抛 `QuotaExceededError` 时 `sync()` 失败、状态说出原因，
  恢复后提交成功；精简 box 得 `EOPNOTSUPP`；`npm ci` 的真实负载（上文“数字”）。
- `tests/e2e/volume-bench.mjs`：浏览器的基准（手动跑）。
- `tests/unit/volume.test.ts` 另有一条：只 chmod、utimensat、chown 的改动各自记为待提交、提交后再挂相同（原在去掉的 `persist.test.ts`；
  去掉 chown 的通知即失败）。

## 进度

- 2026-11-22：方向与三项取舍由用户定下（存放处由嵌入方给；同一个卷的第二个 box 拒绝；不走逐文件挂载合批这条路）。
- 第 1 步完成：内核里的卷（`src/kernel/fs/volume.ts`）、存放接口、Node 的存放实现、单元测试与基准；属性改动补上通知；
  铺层（`layEntries`）与从树生成条目（`nodeEntry`、`plainEntry`、`contentPiece`）由镜像挂载、`local` 子目录、快照导出与卷共用。
  整体合并删掉旧层不影响开着的文件：打开时内容已经读进内存（`Vfs.open`），实测在宿主目录的存放处上合并之后照常读出。
- 第 2 步完成：`box.mount` 的 `type: 'volume'`、`box.volumeStatus()`；存放处经端口服务给内核（frame 模式也是）；`indexedDbVolumeStore`
  （`h5box`）与 `hostDirVolumeStore`（`h5box/node`）；有卷时 `box.shutdown()` 等内核对关停的应答（至多 10 秒），页面转入后台或离开时
  落盘；`box.unmount()` 在用时的 `EBUSY` 说出是什么挡着（`mountBusy` 给原因，卷与别的外部存储都是）；精简 box 拒绝。
  测试在 Node、Chromium、Firefox 上通过，WebKit 上卷的 9 个步骤通过（只作记录）。`VolumeInfo` 去掉了：`mountVolume` 服务返回 `MountInfo`，
  代数与层数看 `volumeStatus`。
- 第 3 步完成：分级合并（每层大于其上各层之和的两倍；整体重写只在垃圾过半等时候）；`fsBytes` 只计卷在内存里的部分，放不下时先放掉
  已落盘、没改、没打开着的内容（最久没用的先放）；改过的文件只写改过的 64 KiB 块，其余引用旧层（层的条目加 `x`，清单升为版本 2，
  版本 1 照读）。测试在 Node、Chromium、Firefox 上通过，WebKit 上卷的 12 个步骤通过（只作记录）。
  审查补了两处：内容正读着时所在的层被并走，那一次读失败后改从新层再读；读的途中被删掉的文件不留在“在内存里的文件”表里。
- 第 4 步完成：目录挂载的 `localVolume`（`openVolume` 打开卷、接在目录的挂载上，`local` 的内存文件系统换成卷的；卸载经 `unmountStorage`
  先落盘）；规则加排除；被遮住的同名目录让上级目录删除 `ENOTEMPTY`、逐项移动 `EXDEV`；另修卸载目录挂载时 `local` 目录的额度不退还。
  单元、集成与 Chromium 的浏览器步骤在本容器通过；Firefox、WebKit 没跑（合入时在工作站跑）。
- 第 5 步完成：去掉旧的逐文件持久化（`boot()` 的 `storageKey`、`persist`，`box.enablePersistence()`，Node 的 `persistStore` 与
  `MemoryPersistStore`，`src/kernel/persist.ts`），不留兼容代码；`box.sync()` 只提交卷，返回 `Promise<void>`；快照用的 `isVolatile` 挪进
  `snapshot.ts`；演示页的 `/root` 改挂卷。
