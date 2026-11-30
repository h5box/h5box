# 本地目录：把用户电脑上的项目目录读写地挂进 box

AI agent 的模型循环跑在 box 外面，把 box 当执行沙箱，最常做的是在用户的项目上读代码、改文件、跑 git 和构建。这个功能让嵌入页面把用户用目录选择器选中（或拖进页面）的一个目录交给 box，挂到某个路径上：box 里的程序直接读写用户磁盘上的文件，用户在自己的编辑器里改了文件，box 里也看得到。

它是外部存储（`docs/architecture.md` 的“外部存储”）的又一种驱动，走 File System API 的异步接口；box 能碰到的只有用户选的那一个目录。

## 用法

```js
// 在用户手势里（click 处理函数）：选目录，要读写权限。
const handle = await showDirectoryPicker({ mode: 'readwrite' });
const info = await box.mount('/mnt/project', {
  type: 'directory',
  handle,
  local: ['**/node_modules'], // 这些子目录放在 box 的内存里，不碰磁盘
});
// info: { path, fstype: 'localdir', files, directories, bytes }，只计顶层（其余按需读）
// 挂载根是 git 仓库时同时读它的索引（执行位、符号链接，见“覆盖层”）；不要就传 { git: false }
await box.run('/bin/sh', ['-c', 'cd /mnt/project && git status && npm ci']);
await box.unmount('/mnt/project'); // 有进程在用时 EBUSY；返回时 box 写的都已落盘
```

- **句柄从哪来**：`showDirectoryPicker({ mode: 'readwrite' })`；拖进页面的文件夹（`DataTransferItem.getAsFileSystemHandle()`，只有读权限，要写再 `requestPermission({ mode: 'readwrite' })`）；存在 IndexedDB 里的上次的句柄（重新打开页面后权限回到 `prompt`，要在用户手势里 `requestPermission`）；OPFS 的目录句柄也行（测试就用它）。
- **权限**：挂载时查 `queryPermission()`，不是 `granted` 就失败（`EACCES`，并说明要在用户手势里 `requestPermission`）；box 不弹任何提示。只读挂载（`{ readOnly: true }`）只要读权限。
- **`local`**：`"node_modules"`、`"a/b"` 是从目录根起的路径，`"**/name"` 是任意深度叫这个名字的目录；前面加 `!` 是排除（`"!packages/legacy/node_modules"`）。见下文“留在本地的子目录”。
- **`localVolume`**：`{ store, key, compress? }`（同 `type: 'volume'` 的），`local` 的目录落在这个卷里，卸载、刷新后以同样的选项再挂时都在，见 [volumes.md](volumes.md) 的“目录挂载的 local 子目录”。
- **卸载**：`box.unmount(path)` 或 box 里的 `umount`；打开着的文件全部写回后才放手。
- **写要授予**：`{ writable: 'granted' }`：只有嵌入方给了授予的那条命令（`box.exec`、agent 会话的 `sh.run` 带 `writable`）能改，它一结束就收回；读不限。见下文“写要授予”。
- **演示页**：Files 栏的“open a folder”（浏览器有 `showDirectoryPicker` 时出现）挂到 `/mnt/project`，`node_modules` 留在 box 里。
- **自己写的句柄**：`handle` 也可以是嵌入方自己写的对象（`DirHandleLike`，文件在它自己的存储里），两种 box、用不用 frame 都行，见下文“自己写的目录句柄”。
- **精简 box**（没有共享内存时）：同一个 `box.mount` 也能挂目录，句柄留在页面、经端口代做；语义的差别见 [lite.md](lite.md) 的“挂载目录”。
- **Node**：`mount(kernel, path, { type: 'directory', handle })`（`src/node/index.ts`）与 `bootH5Box()` 的 `box.mount` 接受任何实现了所用那部分接口的对象，原样交给同一线程里的内核（`LocalLink.local`，不经端口）；测试用 `tests/integration/dir-handle.ts` 的假句柄（宿主目录上，行为照 Chromium 实测）。真实的宿主目录在 Node 里用 `{ type: 'host' }`。

> **git 仓库：执行位与符号链接只存在于 box 的视图里。** 这个 API 不给磁盘上的符号链接，也不给权限位。挂载根是 git 工作区、镜像里有 git 时，`box.mount()` 用 box 里的 git 读一遍索引（`git ls-files -s -z`，链接的目标用 `git cat-file --batch`），把 `100755` 的文件显示成 `0755`、`120000` 的条目做成符号链接：都只在 box 的内存里（覆盖层），从不写盘。于是 `git status` 干净，`git commit -a`、`git add -A` 不会把可执行文件记成 `100644`、不会把链接记成删除。box 里 `chmod +x`、`ln -s` 也记在覆盖层里，git 照常记成 `100755`、`120000`；但磁盘上没有它们，宿主上的 git 会看到差异（见“覆盖层”）。不想要时 `mount(…, { git: false })`；宿主上切了分支而浏览器没有 `FileSystemObserver` 时，调 `box.readGitIndex(path)`。

## 结构

```
 页面                      内核 Worker（或 frame 里的内核 Worker）
 ┌──────────────┐ 浏览器的句柄（克隆）    ┌─────────────────────────────────────────────┐
 │ box.mount()  │─────────────────────►│ ExtFs（shared）：树按需读、过期核对、        │
 │              │                      │   大小写折叠、local 子目录（memfs 或卷）     │
 │ frame 模式、  │  MessagePort 代理     │ localdir.ts：每个打开的文件一个写回句柄      │
 │ 自己写的句柄： │◄────────────────────►│ dir-access.ts：路径式访问（handleAccess /     │
 │ serveAccess  │ （句柄留在页面）       │   portAccess），只用异步接口                │
 └──────────────┘                      │                                             │
                                       └─────────────────────────────────────────────┘
```

- `src/shared/dir-access.ts`：`DirAccess` 把目录句柄变成按路径（名字数组）的异步操作：`list`（`entries()` 加每个文件的 `getFile()`，句柄有 `getMetadata()`（嵌入方自己的句柄，不读内容就给大小和时间）时用它；滤掉 Chromium 写入时的 `*.crswap` 交换文件）、`stat`（同）、`file`（`getFile()` 快照）、`create`（先查不存在再建，`getFileHandle({ create })` 本身会打开已有的）、`remove`、`move`（`FileSystemFileHandle.move()`，引擎不支持时复制再删）、`writer`（`createWritable()`）、`foldsCase`（用已有的名字判断大小写，不建任何文件）、`watch`（`FileSystemObserver`）。DOMException 到 errno 的表也在这里（OPFS 驱动共用，见“句柄报的错”）。`serveAccess`/`portAccess` 把同一接口搬过 MessagePort（frame 模式、精简 box、嵌入方自己写的句柄）；页面代做的 `file` 交给内核的是页面另做的 `File`（`src/shared/handoff.ts`，原因见 [architecture.md](architecture.md)“浏览器差异”缺口 18）。
- `src/kernel/fs/localdir.ts`：驱动与写回句柄（见“写入”）。
- `src/kernel/fs/extfs.ts`：驱动声明 `shared` 后，树按需读、过期后访问时核对（见“缓存与外部修改”）；`foldsCase`、`fileMode`、`LocalDirs`、覆盖层（`seed`、`ExtLink`，见“覆盖层”）也在这里。服务调用 `overlay` 设覆盖层，外面改了文件时发 `outside-change` 事件。
- `src/api/git-overlay.ts`：从 git 索引算出覆盖层（API 层，`H5Box.readGitIndex`）。
- 内核的配合：`Restart`（`src/shared/errno.ts`）——查找要先问存储时抛出，系统调用分派（`kernel.ts`）与服务调用（`worker.web.ts`、`LocalLink`）等它然后从头重跑这个调用；抛出点都在调用改动任何东西之前。`SuperBlock.execAll`（`vfs.ts` 的 `mayAccess`）。`close(2)` 等写回（`sys/fs.ts`）。

## 语义映射

File System API 没有符号链接、硬链接、权限位、属主，不能设修改时间。规则与 Linux 上挂一个 vfat/exfat 分区对照如下（本容器的内核没有编进 vfat、exfat，也没有 ext4 的 casefold，装 FUSE 实现又没有权限，所以 vfat 一列取自内核源码 `fs/fat/` 与文档；git 的行为在本容器的真实 Linux 上核对过，见表后）：

| 操作 | 本地目录（box 里） | Linux 的 vfat / exfat | 说明 |
| --- | --- | --- | --- |
| 模式位 | 文件 `0644`，覆盖层说可执行的 `0755`；目录 `0755`；属 root | 默认 `fmask`/`dmask` 取自 umask：一律 `0755`；udisks 挂 vfat 带 `showexec`：只有 `.exe`/`.com`/`.bat` 有执行位，其余 `0644` | 选 `0644`：用户已有的仓库多半是 `core.filemode=true`（Linux、macOS 上建的），全显示 `0755` 会让 git 把每个普通文件都报成模式变化；可执行的那些由覆盖层（git 索引、box 的 `chmod`）补上 |
| 执行 | 挂载上的任何普通文件都能执行，`access(X_OK)` 成功 | 要有执行位（默认都有） | 模式是编的，不拿它拦执行（`SuperBlock.execAll`），所以 `./build.sh`、`./configure` 照常跑。按 `st_mode` 自己判断的程序（BusyBox 的 `test -x`、bash 在 `PATH` 里找命令）看到的是不可执行 |
| `chmod`、`chown` | `chmod` 的执行位记进覆盖层（内存里，不写盘），其余位与 `chown` 成功、不改 | 表示不了的改动 `EPERM`，带 `quiet` 时成功不改；只改写权限位会设/清只读属性 | tar、`cp -p` 不因此失败；`git init` 判定 `core.filemode=true`（box 的视图里执行位改得了） |
| `utimensat`（`touch -d`、`tar x`、`cp -p`） | 成功、不改；`mtime` 是磁盘上文件最后一次改变的时间（毫秒） | 能存 mtime（2 秒精度） | API 设不了时间。`touch 已有文件` 也不更新时间（见“限制”） |
| 符号链接 | 成功，记在覆盖层里（内存里，不写盘）：`lstat`、`readlink`、跟随、`rename`、`unlink`、列目录都认它；磁盘上同名的真实文件出现时以磁盘为准 | `EPERM` | box 里的程序（git、npm 的 `.bin`）照常用链接，但卸载就没了、宿主上看不到（见“覆盖层”） |
| 硬链接 | `EPERM` | `EPERM` | |
| 设备、FIFO、套接字 | `EPERM` | `EPERM` | 普通文件可以 `mknod` |
| 宿主上的符号链接 | API 看不到：不列出，按名字打开得 `ENOENT`，也不会在它的名字上建文件；git 仓库里跟踪着的由覆盖层从索引补上（目标照索引） | — | Chromium 实测（指向目录里、目录外、目录、不存在的都一样）与源码（`LocalFileUtil` 对链接一律答“不存在”），所以 box 出不了所选目录 |
| 宿主上的 FIFO | 一个空的普通文件 | — | Chromium 实测 |
| 大小写 | 挂载时用已有的名字判断：从顶层起（最多看 200 项）找一个含字母的名字，换大小写再查；一个都没有（空目录）就等到第一个含字母的名字出现（box 建的或用户放进来的）再用它判断。从不为此建文件。Windows、macOS（默认的卷）上：查找不区分大小写、保留大小写，只改大小写的改名经一个临时名两步完成 | vfat、exfat：查找不区分大小写、保留大小写 | `git init` 由此判定 `core.ignorecase=true`。比较用 `normalize('NFC').toLowerCase()`（macOS 上同一名字的 NFC/NFD 两种写法也算一个） |
| 名字 | 含 `\`：`EINVAL`；不是 UTF-8（盒里程序给的原始字节）：`EINVAL`，不换成别的名字；超过 255 字节：`ENAMETOOLONG`；Chromium 拒绝的名字（`desktop.ini`、`*.lnk` 等）：`EINVAL`，磁盘上这些名字也不列出 | 含 `\ : * ? " < > \|` 的名字 `EINVAL` | |
| `rename` | 文件：`move()`；目录：Chromium 不能移目录，逐个建目录、移文件、删旧目录 | 原子 | 不是原子的：页面在目录改名中途关掉，磁盘上可能留下一半 |
| `RENAME_EXCHANGE`、`RENAME_WHITEOUT` | `EINVAL` | 同左 | |
| `statfs` | `f_type` 0x65735546（FUSE），容量与剩余 0 | 分区的真实数字 | API 不告诉磁盘有多大 |
| inode 号、链接数 | 每次挂载重新编号；文件 1。同一个目录挂在几处时，一个文件经哪处都是同一对设备号与 inode 号（见“同一个目录挂在两处”） | 由簇号算出，重挂不变；bind mount 的几处设备号与 inode 号相同 | git 的索引在重新挂载后重新比对一次内容 |
| `inotify` | box 自己的改动；外面的改动在浏览器有 `FileSystemObserver` 时也报（创建、删除、修改） | 只报本机的改动 | 盒内的开发服务器（Vite 等）能看到用户在编辑器里的保存 |
| 只读挂载 | 写类操作 `EROFS` | 同左 | |
| 写要授予的挂载（`writable: 'granted'`） | 没有授予的进程：同只读挂载，写类操作 `EROFS`；读照常 | — | 见“写要授予” |
| `mmap` | 同外部存储：映射时读进来，`MAP_SHARED` 写回在 `msync`/`munmap` | — | |

在本容器的真实 Linux（ext4）上核对：一个 `core.filemode=true` 的仓库（5 个普通文件、一个 `100755` 的脚本），把所有文件改成 `0644` 后 `git status` 只报那个脚本，改成 `0755` 后报全部 5 个普通文件。那个脚本由覆盖层补上执行位。不建议在用户的仓库里设 `core.fileMode false`：它写进用户的 `.git/config`，宿主上的 git 从此也不认执行位。

OPFS、宿主目录、Blob 的挂载仍是一律 `0755`、没有覆盖层：那些是 box 自己的存储，按模式位判断能否执行的工具（npm 的 `isexe` 等）要看到执行位，在上面新建的仓库 git 自己判成 `filemode=false`；本地目录是宿主上已有的检出，要迁就它的索引。

## 句柄报的错

句柄的调用以 DOMException 失败时，按名字换成 errno（`fsError`，`src/shared/dir-access.ts`；OPFS 驱动与精简 box 共用），原样到 box 里的程序（系统调用的返回值）、box 的文件接口（`H5BoxError` 的 `code`）和精简 box 的 shell 的报错里，不变成 `EIO`：

| 名字 | errno | 说明 |
| --- | --- | --- |
| `NotFoundError` | `ENOENT` | 列目录时一个文件在中途没了：跳过；`stat` 时：不存在；读一个快照时：见 `NotReadableError` 一行 |
| `TypeMismatchError` | `ENOTDIR` | 要目录得到文件、要文件得到目录（`stat` 时据此知道是目录） |
| （调用前就拦） | `EILSEQ` | 浏览器认不了非 ASCII 名字（见[各浏览器](#各浏览器)的 Linux 区域一条） |
| `InvalidModificationError` | `ENOTEMPTY` | 不带 `recursive` 删非空目录 |
| `NotAllowedError`、`SecurityError` | `EACCES` | 没有权限、权限被收回 |
| `NoModificationAllowedError` | 浏览器的句柄 `EBUSY`，自己写的 `EROFS` | 见下 |
| `InvalidStateError` | `EBUSY` | WebKit 对“别处占着”的叫法 |
| `QuotaExceededError`（Firefox：`NS_ERROR_FILE_NO_DEVICE_SPACE`） | `ENOSPC` | |
| `TypeError` | `EINVAL` | 引擎不收的名字 |
| `TimeoutError` | `ETIMEDOUT` | 自己写的句柄：它的后端超时 |
| `NotSupportedError` | `EOPNOTSUPP` | `move()` 抛它时改为复制再删，不报错 |
| `NotReadableError` | `EIO` | 快照读不了：文件在快照之后变了（`NotReadableError`），或别处的 `createWritable()` 正在整体替换它（Chromium 这时读快照报 `NotFoundError`，文件其实在）。两种 box 都重取快照再读（判定在 `shared/dir-access.ts` 的 `snapshotUnreadable`），一次读至多重取 3 次，再失败才报；文件真没了，败在重取的 `getFile()` 上（`ENOENT`） |
| 别的名字、不是 DOMException 的错误 | `EIO` | 消息里带原来的名字和消息 |

**`NoModificationAllowedError` 看句柄是谁的**，挂载时 `handleAccess` 看根句柄判一次（`browserHandle()`：是不是这个页面或 Worker 的 `FileSystemHandle` 的实例），整棵树都按它：

- **浏览器自己的句柄**只在“别处占着这个文件”时抛它。规范（File System Standard）里是取锁失败：`createWritable()` 取共享锁、`createSyncAccessHandle()` 取独占锁，有同步访问句柄或写入器开着时失败；规范的 `removeEntry()` 不取锁，但 Chromium 153 实测 `removeEntry()`（含 `recursive` 删一个里面有这样的文件的目录）、`move()`、`remove()` 遇到开着同步访问句柄或写入器的文件也抛它（`getFile()` 不受影响）。驱动在 `createWritable()`（写回）、`removeEntry()`（删除；`move()` 不成时复制后删原文件）、`move()`（改名）上会碰到；`createSyncAccessHandle()` 只有 OPFS 驱动（`{ type: 'opfs' }`）用。所以是 `EBUSY`（“Device or resource busy”），例如另一个标签页的 box 以 `{ type: 'opfs' }` 挂着、开着同一个文件。
- **自己写的句柄**（任何别的对象）抛它，就是 DOM 里“不许改”的意思：嵌入方只读的子树（如读写的 `~` 里只读的 `~/skills`）。是 `EROFS`（“Read-only file system”），与只读挂载的写入一样。
- **包着浏览器句柄的自写句柄**按自己写的算：把里面浏览器句柄的锁冲突原样抛出来，box 里就是 `EROFS`。要 `EBUSY`，把它换成 `InvalidStateError` 再抛（两种句柄都是 `EBUSY`）。从另一个 realm（同源的别的 frame）拿来的浏览器句柄 `instanceof` 不认，也按自己写的算。

## 自己写的目录句柄

`box.mount(path, { type: 'directory', handle })` 的 `handle` 可以是嵌入方自己写的对象：文件在它自己的存储里（服务器上，按需取），只要实现 File System API 里 box 用到的那一部分。类型从 `h5box` 导入（`src/index.ts` 导出，定义在 `src/shared/dir-access.ts`）：

```ts
import type { DirHandleLike, FileHandleLike, WritableLike } from 'h5box';

const home: DirHandleLike = new RemoteDir(api, '/');      // 嵌入方自己的类
await box.mount('/root', { type: 'directory', handle: home }, { git: false });
await box.mount('/skills', { type: 'directory', handle: skills }, { readOnly: true });
// 页面经句柄写了文件之后（box 看不到这种变化）：
await box.invalidate('/root/uploads/photo.png');
```

同一个存储挂在几处（同一个目录两次，或一个目录和它里面的子目录，如 `~` 与 `~/skills` 的来源是一棵树）时，句柄要实现 `isSameEntry()` 与 `resolve()`，box 才认得出那是同一些文件，见“同一个目录挂在两处”。

### 走哪条路

| | 浏览器自己的句柄 | 自己写的句柄 |
| --- | --- | --- |
| 完整 box，不用 frame | 克隆进内核 Worker，在那里直接用 | 留在页面，页面经端口代做（`handleAccess` + `serveAccess`，内核一侧 `portAccess`） |
| 完整 box，frame 模式 | 留在页面，经端口（句柄到不了别的源） | 同左 |
| 精简 box | 留在页面，经端口 | 同左 |
| Node（`bootH5Box`、`mount(kernel, …)`） | — | 原样交给同一线程里的内核 |

- 判别同“句柄报的错”：`browserHandle()`（是不是本 realm 的 `FileSystemHandle`）。以前不用 frame 的完整 box 把任何句柄都放进 `mount` 调用去克隆：对象字面量带函数时 `postMessage` 以 `DataCloneError` 失败（Chromium 153 实测：“`async () => {}` could not be cloned”），类的实例克隆过去只剩字段、没有方法，内核报 `ENOTDIR: not a FileSystemDirectoryHandle`。现在 `WorkerLink.call` 遇到克隆不了的参数以 `H5BoxError`（`EINVAL`，消息里带 `DataCloneError`）拒绝，不再留下永远不回的调用。
- 经端口时与 frame 模式是同一段代码：`git` 选项（box 里的 git 读索引）、`local` 子目录、`readOnly`（页面一侧的 `handleAccess` 就以 `EROFS` 拒绝写入，句柄不会被调用）、卸载、快照导出 `local` 子目录，行为都相同。权限检查（`queryPermission`）在页面里做，不成时以 `H5BoxError`（`EACCES`）拒绝。
- 收尾：卸载时内核一端关掉端口，页面一端随之放开句柄（`access.close()`、关端口；这走的是句柄的端口，可能比 `unmount()` 的返回晚一瞬），`unmount()` 返回之后句柄不再被调用；挂载被内核拒绝（如那里已经挂着）时当即放开；`box.shutdown()` 在内核结束之后（进程结束时关的文件先写回）放开还在服务的；box 自己停止（`onFailure`）时当即放开。
- 代价：每次文件操作多一次页面与内核 Worker 之间的消息往返，并且要页面主线程有空（页面忙时文件操作跟着等）。

### box 会调用的方法

以 `src/shared/dir-access.ts` 的 `handleAccess` 为准（两种 box 都经它；完整 box 的驱动 `localdir.ts`、精简 box 的 `dirfs.ts` 只用它给的接口）：

| 方法 | 什么时候 |
| --- | --- |
| `kind`、`name`、`getFileHandle` 是否为函数 | 挂载时核对根句柄（不是目录句柄就 `ENOTDIR`）；`name` 也是 `/proc/mounts` 里的 `directory:<名字>` |
| `queryPermission({ mode })`（可选） | 挂载时一次：`'read'`（只读挂载）或 `'readwrite'`，不是 `'granted'` 就 `EACCES`；没有这个方法或它抛错时当作有权限 |
| `getDirectoryHandle(name)` | 第一次用到一个目录的路径时一级一级往下（按路径缓存，同一个路径不再调；目录被删、被移、卸载时忘掉） |
| `getDirectoryHandle(name, { create: true })` | `mkdir`（先用 `getFileHandle(name)` 查那里没有东西） |
| `getFileHandle(name)` | 第一次用到一个文件时（按路径缓存）；建文件、建目录前查那里有没有东西（`NotFoundError` 是没有，`TypeMismatchError` 是有一个目录）；完整 box 判断大小写时用换了大小写的名字查 |
| `getFileHandle(name, { create: true })` | 建文件（先查过没有：`create` 本身会打开已有的）；`move()` 不成时复制的目标 |
| `entries()` | 列目录：第一次用到它时、过期后（没有观察者时 1 秒）的下一次访问、`invalidate()` 之后的下一次访问；完整 box 挂载时为判断大小写从顶层起看至多 200 项。给出的文件句柄的 `name` 要与项的名字相同（列目录记的是它） |
| 文件的 `getMetadata()`（可选） | 列目录时每个文件一次、`stat` 一个文件（见下） |
| 文件的 `getFile()` | 没有 `getMetadata()` 时同上；读内容：完整 box 打开一个文件（还没打开着时）取一次快照，快照读不了（`NotReadableError`、`NotFoundError`）时、写回之后、外面改了之后再取；精简 box 每次读整个文件；`box.getFile()`；`move()` 不成时复制 |
| 文件的 `createWritable({ keepExistingData })`，写入器的 `write({ type: 'write', position, data })`、`truncate(size)`、`close()`、`abort()` | 写：完整 box 在写回时（最后一次 `close`、`fsync`、改名或删除之前、攒满 8 MiB，见“写入”），`data` 是 `Uint8Array`；精简 box 每次写整个文件（`>>` 用 `keepExistingData` 只交出追加的部分）。出错时 `abort()` |
| 文件的 `move(dir, name)`（可选） | 改名一个文件（`dir` 是同一棵树里的目录句柄）；没有这个方法、或它抛 `NotSupportedError`、`TypeError`、`InvalidModificationError` 时，改为 `getFile()` + `createWritable()` 复制，再 `removeEntry` 原文件。目录改名是建新目录、逐个移文件、删旧目录 |
| `removeEntry(name, { recursive })` | 删文件、删空目录；精简 box 的 `rm -r` 带 `recursive: true` 一次删整棵（完整 box 逐项删）；`move()` 不成时删原文件 |
| `isSameEntry(other)`、`resolve(possibleDescendant)`（可选） | 挂载时，与已经挂着的目录句柄各比一次（与哪些比、谁来比，见“同一个目录挂在两处”），看是不是同一个目录、谁在谁里面；抛错当作“不是”。没有这两个方法时只认得出同一个对象挂两次 |

`FileSystemObserver` 只观察浏览器自己的句柄：自己写的句柄说不出外面的变化，外面（或页面自己经句柄）改了的要等 1 秒的核对，或由页面调 `box.invalidate()`。

### 调用的并发与时限

- **并发**：列一个目录时，`entries()` 之后至多 256 个 `getMetadata()`（或 `getFile()`）同时在等；不同目录的列表、不同文件的读写可以同时进行。完整 box 对一个挂载的树的改动（建、删、移、写回）以及目录的第一次列表，按发生的顺序一个一个交给句柄（`ExtFs.run`），核对（再列、`stat`）不排队；同一个打开着的文件的写回按序。精简 box 不排队：同时在跑的命令行和 box 的文件调用各自调句柄。经端口时页面一端收到就做，也不排队。
- **不设时限**：句柄的调用 h5box 一概不设超时（`dir-access.ts`、端口、两种 box 的驱动里都没有定时器；frame 的探活看的是 frame 页面与内核 Worker 回不回 ping，不看句柄），所以第一次写要等用户确认很久的句柄照样能用（`56-lite-mount` 里等 1.5 s 的那个）。管时限的是命令自己的：`box.exec` 的 `timeoutMs`（精简 box 默认 10 分钟）、agent 工具的时限；到时命令照常结束（完整 box 结束进程，内核丢掉那次系统调用的结果；精简 box 结束命令行），已经交给句柄的那次调用不取消，句柄回答后结果被丢掉。等着的时候：完整 box 里同一挂载排在它后面的改动和第一次列目录都等它，box 有排队的改动时这个挂载也不核对（以 box 自己的看法为准）；别的挂载不受影响。精简 box 里只有等着的那条命令等。
- 句柄的调用一直不回答，box 也一直等。卸载时：精简 box 有文件操作在进行就 `EBUSY`；完整 box 有进程开着里面的文件、在里面工作就 `EBUSY`，否则从挂载表里拿掉，等排着的调用（如进程退出时关的文件的写回）回答之后 `unmount()` 才返回。

### 读文件：给出真正的 `File`

- `getFile()` 要给出真正的 `File`（或 `Blob`，没有修改时间）：经端口时它被结构化克隆送进 Worker，不是 `Blob` 的对象（带方法的普通对象）克隆不了，那次读以 `EIO` 失败（`what the directory handle gave cannot go to the box (DataCloneError: …)`），不会挂着。`lastModified` 要与 `getMetadata()` 给的一致。
- 代价：读一个文件就是取整个文件。完整 box 第一次打开一个文件就 `getFile()`，哪怕程序只读几个字节（`head -c1`、`file`、执行一个脚本先读文件头）；之后从这份快照里按块读，直到关掉（下次打开再取）。精简 box 每次读都取整个文件（至多 64 MiB）。所以 `grep -r` 走一棵一万个文件的树就是一万次下载；只要大小与时间的地方（`ls -l`、`find`、通配、`stat`、`du`）有 `getMetadata()` 就一个文件也不取。
- 快照之后文件变了：浏览器的快照会读不了（`NotReadableError`；正被整体替换的那一下是 `NotFoundError`），box 据此重取；自己写的句柄给的多半是内存里的副本，一直读得出旧内容，box 要等核对（1 秒，或 `invalidate()`）发现大小、时间变了才重取。

### 两种 box 的差别

精简 box 整文件读写（单个文件至多 64 MiB，再大 `EFBIG`）、不折叠大小写、模式一律 `0755`、没有符号链接与覆盖层、没有 inotify，见 [lite.md](lite.md) 的“挂载目录”。完整 box 按块读、每个打开的文件一个写回句柄（见“写入”）。两者的缓存（1 秒、`invalidate()`）、出错的换算、`getMetadata()` 的规则相同。

### 可选的 `getMetadata()`

- `FileHandleLike.getMetadata?(): Promise<{ size: number; lastModified: number }>` 不是 File System API 的：不读内容就给出文件的大小（字节）和修改时间（毫秒）。`getFile()` 等于一次下载的句柄（文件在嵌入方的服务器上）要实现它：列目录（`entries()` 之后每个文件一次）和 `stat` 用它，读内容时才 `getFile()`。没有它时，列目录要对每个文件 `getFile()` 一次（File System API 没有别的办法取大小；浏览器的句柄这样做不读内容）。
- **返回值的形状**：`size` 是非负的安全整数，`lastModified` 是有限的数（`number`；`Date`、字符串、`bigint`、`NaN`、`Infinity` 都不算）。不是这样（含 `null`、不是对象）时不报错，这一次改用 `getFile()`。
- **浏览器自己的句柄不问**：`browserHandle()` 认出的（`FileSystemHandle` 的实例）一律用 `getFile()`，将来浏览器的句柄长出同名而含义不同的方法也碰不到它。
- **抛错**：是这个文件的错，与 `getFile()` 抛的一样换成 errno（上一节的表），box 怎样对待也一样：`NotFoundError` 是文件已经不在（列目录时跳过它，`stat` 时不存在），别的（`NotAllowedError` → `EACCES`，`TimeoutError` → `ETIMEDOUT`……）让这次列目录或 `stat` 失败。不改用 `getFile()`：那要多一次下载，后端出了问题时多半也一样失败。（引入它的 d269237 起就是这样，现在写定并有测试。）

## 覆盖层（执行位与符号链接）

每个本地目录挂载一张表，只在 box 的内存里，从不写盘（`ExtFs.seed`、`ExtLink`、`ExtFile.setExec`）：

- **执行位**：`chmod` 的执行位（其余位照旧成功不改）、创建文件时模式里的执行位（git 检出 `100755` 的文件就这样）、索引里 `100755` 的文件。显示为 `0755`，否则 `0644`。挂载上任何普通文件本来就能执行（`execAll`，不是 git 仓库的目录没有地方知道执行位），覆盖层管的是显示出来的模式。
- **符号链接**：`symlink()` 成功并记在表里；索引里 `120000` 的条目也做成链接（目标是索引里的内容）。路径解析跟随它，`lstat`、`readlink`、`unlink`、`rename`（在内存里移动，盖住的文件从磁盘上删掉）、列目录都认它；它所在的目录移动时一起走。磁盘上同名的真实文件、目录出现时（用户在宿主上建的），以磁盘为准，表项去掉。
- **从 git 索引播种**（API 层，`src/api/git-overlay.ts`）：`box.mount()` 对目录挂载在挂载根有 `.git` 时做（`{ git: false }` 关掉），用的是 box 里的 git（`ls-files -s -z`、`cat-file --batch`，不写索引），挂载里没读过的目录等读到时再套上；Node 里 2 个链接、1 个脚本约 240 ms，Chromium 67 ms。宿主上换了分支（`.git/index` 在外面变了）时重新播种：有 `FileSystemObserver` 就自动（内核发 `outside-change` 事件，API 防抖 100 ms 后重读），没有就调 `box.readGitIndex(path)`。重新播种只换掉上次播种的，box 自己 `chmod`、`ln -s` 的留着。`box.unmount()` 先停止跟随、等正在跑的重读结束再卸载（重读的 git 在挂载里，否则 `EBUSY`）。
- **宿主上看到什么**（测试里实测）：box 提交之后，box 里新建的链接、新加的执行位在磁盘上都不存在，所以宿主上的 git 报 `D newlink`（链接“被删了”）和 `M new.sh`（`old mode 100755` / `new mode 100644`）。宿主上 `git checkout -- new.sh newlink` 就按仓库补上。box 里 `git init` 的新仓库是 `core.filemode=true`、链接照常，同样只在 box 的视图里成立。
- **卸载即丢**：重新挂载时只有索引里的会回来；box 里建了没提交的链接、执行位就没了。


## 写入

API 只能整文件替换：`createWritable()` 在文件旁写一个交换文件（Chromium 的 `<名字>.crswap`），`close()` 时原子地换到文件的位置；`keepExistingData: true` 先把原文件整份复制进交换文件。没有原地的随机写。

- **每个打开的文件一个写回句柄**，所有描述符、所有进程共用，彼此立即可见。写入先放内存（按偏移排好的区段，相邻的合并），叠在打开时取的快照（`getFile()`）上；读的时候先读快照、再盖上内存里的区段。
- **何时写回**：最后一次 `close`、`fsync`、改名或删除这个文件之前、`box.getFile()`、一个文件在内存里攒到 8 MiB（一个挂载合计 64 MiB）时。`close(2)` 等写回完成并返回它的错误（像 NFS）：git 的“写 lock 文件 → close → rename”在磁盘上的顺序因此是对的，用户的编辑器在 `close` 返回时就能看到内容。进程退出时关闭的文件在后台写回，错误记进内核日志（`dmesg`）。
- **代价**：写回的内容覆盖整个文件时（新文件、`O_TRUNC` 后整个写）不保留旧数据，一次 `createWritable`；否则（追加、改中间、`ftruncate` 加长）`keepExistingData`，浏览器复制整个文件，每次写回都复制一次。
- **大文件**：攒到 8 MiB 时交给一个一直开着的 writer，之后的区段直接写进去，到关闭时才换上；顺序写一个大文件只复制原内容一次（新文件不复制）。读到已经交出去、还没换上的数据时，先关 writer（换上）再读。截短之后再加长，中间读出零。
- **`O_TRUNC` 打开一个没打开着的已有文件**：先单独写回一次空文件，再打开（多一次 `createWritable`）。
- **同一文件，box 里外同时写**：各自整文件替换，后关的覆盖先关的。box 有未写回的数据时，它对这个文件的看法优先（核对时不动它）。
- **写回失败**（权限被收回、磁盘满、文件在外面被删）：这次没写回的数据丢弃，文件回到磁盘上的样子，错误给 `close`/`fsync`/触发写回的那次 `write`（同 Linux 写回出错时的处理）。
- **删除打开着的文件**（`rm`，或改名盖住它）：磁盘上立刻删掉，内容留在 box 的内存里（快照里还没读进来的部分先读进来），打开着的描述符照常读写，最后一次关闭时丢掉，用户目录里不留任何东西。上限 64 MiB：比这大的打开着的文件，删除（或被改名盖住）得 `EBUSY`；留在内存里的文件写到超过 64 MiB 得 `ENOSPC`（Linux 上两者都会成功，有测试）。

## 缓存与外部修改

- **按需读**：挂载只读顶层；第一次查找某个目录里的名字时才列它。`node_modules` 这种几万个文件的目录不碰就不读。
- **缓存**：目录项（名字、类型）和文件的大小、修改时间缓存在内存里，查找、列目录、`stat` 不等存储。一个 5 万个文件的树（500 个目录各 100 个）：挂载只读顶层，5 ms、堆 +0.3 MiB；`find` 读完全部 1.8 s，堆 +17.7 MiB（每项约 370 字节），之后一直留着（挂载期间不淘汰）。
- **核对**：浏览器有 `FileSystemObserver`（Chromium）时，缓存一直有效，直到它报告变化：报告“新增”“删除”时下一次访问重新列那个目录，报告“修改”时重新 `getFile()` 那个文件；box 自己的改动也会被报告回来，与缓存相符的（新增的已有、删除的已没有）不重列目录，但已有的文件报“新增”时仍重新 `getFile()`（可能是别的文件改名盖在了它上面，如 git 把 `index.lock` 改名成 `index`）；正在列的目录收到的报告等列表回来再对照，列表因 box 同时在改盘而作废时再列一次；它说“不知道哪里变了”时全部作废，说“出错、停了”时改为下面的定时核对。观察者报告的变化还会在约 50 ms 后在后台核对一遍，于是 `inotify` 也能报给 box 里的程序。没有观察者时缓存 1 秒，过期后访问时核对（目录：`entries()` 加每个文件的 `getFile()`；文件：`getFile()`）。
- **目录被换掉**（外面 `mv docs docs.old && mv next docs`，或一个新目录在 box 读过它之后才填满）：观察者只报告目录本身（Chromium 153 实测：真实目录里 `mv docs .swap; mv next docs; mv .swap next` 报 `moved .swap from docs`、`moved docs from next`、`moved next from .swap` 三条，里面的东西一条也不报）。所以报告“新增”的目录 box 已经读过时，它和 box 读过的它下面的目录都作废重查（同 `invalidate(…, { recursive: true })`：有 inotify 看着的约 50 ms 后在后台核对，程序收到差异，其余的下一次访问时），打开着的文件下次读时重取快照。box 自己建的、挪过来的目录也会报回来（Chromium：每个目录一条“新增”；目录改名是逐个建目录，每个新目录一条），这一条不算消息、不重列（`ExtDir.made`），所以在挂载上建几百个目录（`npm install`）不多花一次列目录（单元测试量过：300 个目录、600 个文件，列目录 0 次，快照次数与修改之前相同；要是每条“新增”都重查，多出 301–304 次列目录）。没有观察者时每个目录的列表各自过期，换掉的目录过期后按路径重列，同样看得到（测试确认）；精简 box 也是（[lite.md](lite.md)，按路径缓存列表，测试确认）。
- **文件在外面变了，不论 box 先从哪里看到**（列目录、观察者报告后的核对、box 里的程序打开它、打开着的文件关闭时）：都按外部修改对待（文件的大小、时间更新，`inotify` 收到 `IN_MODIFY`，内核发 `outside-change`，git 索引因此重读）。只有 box 自己写过、截短过的那次（`ExtFile.boxWrote`）和 box 新建的文件第一次看到时不算。以前 box 里的程序先于核对打开了文件（盒里在跑 `git status` 时盒外切分支），新的大小与时间就悄悄记下了，之后的核对对得上，索引不再重读（`tests/unit/localdir.test.ts` 把这个次序钉住）。
- **访问时核对怎么做到**：VFS 的查找是同步的，问存储是异步的。查找发现要问时抛 `Restart`，调用暂停，问完从头再跑一遍这个系统调用（`restarting()`，最多 64 次）；抛出点都在调用改动任何东西之前（路径解析、`getdents`、`stat`）。这一条由测试守着：只在测试里用的开关 `injectRestarts`（`extfs.ts`）让每个调用在它的每一个核对点都先被重跑一次；一组宽的负载（建目录、追加写、改名、`rm -rf`、执行挂载上的脚本并由它给父进程发信号、分几次读的目录、git 的建库、提交、`git mv`、切分支、带 `local` 的 `npm ci`）在开关开着时重跑两万多次，输出、磁盘上的结果、对磁盘的改动（逐条，临时文件名归一）都与不开时相同；共用用例（读写改名删除、模式与链接、1000 个文件、`grep -r`、git）逐个在开关下再跑一遍（约一万五千次重跑），同样相同（`localdir.test.ts`）。查到的唯一差别不是重跑造成的：git 有时多重写一次 `.git/index`（它的 racy-index 检查看时间），不注入时两次运行之间也会这样（127 与 129 次改动），比较时把它除外。开关只覆盖调用同步部分里的核对（全部查找都在那里，只有 `execve` 读完文件头之后找解释器那一步在 `await` 之后，而它在任何改动之前）。
- **打开文件时总拿新的快照**（close-to-open）；快照之后文件在外面变了，读快照会失败（`NotReadableError`），句柄重取再读，所以打开着的文件也读到新内容。
- **别处正整体替换这个文件的那一下**（另一个标签页、页面自己的 `createWritable()` 关闭时），Chromium 读快照报的是 `NotFoundError`，文件其实一直在。原先只认 `NotReadableError`，这时盒里的程序得 `ENOENT`：本机 Chromium 153，页面反复替换一个 OPFS 文件（8 秒约 2500 次）、盒里 `box.readFile()` 不停地读，约 5000 次读里 443–474 次 `ENOENT`。现在两种都重取（一次读至多 3 次），同样的做法三轮 18,660 次读 0 次。精简 box 原先也只认 `NotReadableError`（重取一次），同样的做法约 5500 次读里 481–520 次 `EIO`，改后三轮 14,887 次读 0 次。
- **box 自己在改磁盘时不核对**：有排着队的改动时以 box 自己的看法为准，改完再核对；核对期间 box 改了树，这次结果丢掉。
- **外面删掉了 box 打开着的文件**：之后的读和写回得 `ENOENT`（Linux 上能继续读写那个已删除的文件）。
- **嵌入方说变了：`box.invalidate(path, { recursive })`**（两种 box 接口相同，frame 模式也一样）。页面自己经句柄改了目录（把上传的文件写了进去），而句柄说不出变化（自己写的句柄，或没有 `FileSystemObserver` 的浏览器）时调它，box 不必等 1 秒：

  ```js
  await writeUpload(handle, 'uploads/photo.png', blob);         // 页面自己经句柄写
  await box.invalidate('/root/uploads/photo.png');               // 一个文件：box 还不知道它也行
  await box.invalidate('/skills', { recursive: true });          // 一整棵树（例如技能更新了）
  ```

  - **丢掉什么**：这一项本身（它在上级目录里有没有、大小、时间、内容：打开着的文件下次读时重取快照），是目录的话还有它的列表；`recursive` 时连同下面 box 读过的全部目录与打开着的文件，下面还有别的目录挂载时也整个算上（`invalidate('/', { recursive: true })` 是全部目录挂载）。
  - **保证**：`invalidate()` 返回之后才发起的访问（box 里的程序的系统调用、box 的文件接口、命令）一定重新核对：查找、列目录、`stat` 先问存储（打开文件本来就拿新快照）。正在进行的访问不保证（它可能已经拿着之前的列表）。完整 box 照旧有两处以 box 自己的看法为准：box 对这个挂载有排着队的改动时（改完后的下一次访问再核对，标记一直留着），和 box 正在写、还没写回的文件。精简 box 没有这两处（它的写入整次完成，一次 `invalidate()` 之后的访问总是重新列）。
  - **代价**：`invalidate()` 本身不调句柄、不列目录，只做标记（在内存里走一遍 box 读过的那部分树）；之后用到的目录在下一次访问时列一次（与 1 秒过期后的核对相同），没用到的不列。所以 `invalidate('/skills', { recursive: true })` 之后 `cat /skills/a/SKILL.md` 只列根、`skills`、`skills/a` 这几级，与 `/skills` 有多少个文件无关（单元测试对照 50 个与 2000 个文件：两种 box 都是同样几次 `entries()` 加 `skills/a` 里每个文件一次 `getMetadata()`）。
  - **在看着的程序**（完整 box）：标记的目录（或其中的文件）有 inotify 在看着时，不等访问，约 50 ms 后在后台核对一次（同观察者报来的变化），于是程序收到 `IN_CREATE`、`IN_DELETE`、`IN_MODIFY`。精简 box 没有 inotify。
  - **路径**：从根起（相对路径也按根算），去掉 `.`、`..`，不跟随符号链接，按挂载表的写法（挂载时给的路径）。不存在（页面刚建的，box 还不知道）是正常用法：丢掉 box 认识的、离它最近的那一级目录的列表。不在任何目录挂载里（内存、镜像、OPFS 与 Blob 的挂载、`local` 子目录）时什么也不做，照常返回：那里没有会过期的认识（OPFS、Blob 只有 box 自己改），嵌入方也不必先弄清一个路径在不在挂载里（`~` 下面可能只有一部分是）。
  - **什么时候调**：页面经句柄改了内容之后、把结果交给模型之前。用户在别处（编辑器、别的标签页）改的照旧靠观察者或 1 秒的核对。

## 留在本地的子目录

`local` 列出的目录放在 box 的内存（一个 tmpfs）里：磁盘上已有的同名目录被遮住（box 里看到的是空的），磁盘上没有就在 box 里 `mkdir` 时建在内存里，不碰磁盘。

- **规则**：从目录根起的路径（`"node_modules"`、`"a/b"`）、`"**/name"`（任意深度叫这个名字的目录），前面加 `!` 是排除，写法同前两种（`['**/node_modules', '!packages/legacy/node_modules']`）。一个目录要有一条命中、且没有一条排除命中才留在内存里，与先后无关；box 新建的目录、磁盘上列出来的目录都这样判（`ExtFs.isLocal`，只此一处）。只有排除的列表（什么也不留，多半是写错了）、`"!"`、`"!**"`、含 `..` 的以 `EINVAL` 拒绝。规则只看磁盘上的目录：留在内存里的目录里面的一切都在内存里，不再按规则分。
- 是另一个文件系统（`st_dev` 不同）：跨它改名 `EXDEV`；`rm -rf`、`rmdir` 后再 `mkdir`（`npm ci` 就这样）都行。
- 卸载即丢：刷新页面（或重新挂载）后要重新 `npm ci`；卸载后它们占的 `fsBytes`、`fsFiles` 退还。例外是快照：导出时一并带上，从它启动的 box 在同一路径挂上目录时接回（[snapshots.md](snapshots.md) 的“`local` 子目录”）。用户磁盘上的 `node_modules`（宿主上 npm 装的，可能带宿主平台的原生模块）原样保留。
- **落在卷里**（`localVolume: { store, key, compress? }`）：这个挂载的全部 `local` 目录放在一个持久卷里（内存里读写、后台按层增量落盘、再挂时按需读回），卸载、刷新页面后以同样的选项再挂时都在，`npm ci` 不必重来；不给时同上，只在内存里。语义、规则变了怎样、数字见 [volumes.md](volumes.md) 的“目录挂载的 local 子目录”。
- **被遮住的目录**原样留在磁盘上，box 从不读它，也不删它。box 删掉自己的那份之后它仍被遮住（下一次核对时那里又是一个空的内存目录，同挂载时）；所以存储上它的上级目录不是空的：box 里删上级目录（`rmdir`、`rm -rf` 的最后一步）以 `ENOTEMPTY` 失败、上级目录照旧在，把别的目录改名盖到上级目录上也是 `ENOTEMPTY`；移动这样的目录（下面有被遮住的）是 `EXDEV`（驱动逐项移动，移不走 box 没读过的东西；同 overlayfs 对它移不了的目录，`mv` 改为复制再删，删的那一步照样 `ENOTEMPTY`）。以前 box 先从树里拿掉上级目录，存储上因非空删不掉，重新列目录时它又出现。
- 占多少内存：react-ts 模板（51 个包，1381 个文件）装完 `du` 是 41 MiB；在内核里（Node 量的，强制回收之后）是约 57 MiB 的 ArrayBuffer（tmpfs 给文件留的余量）加不到 1 MiB 的堆，卸载后放掉。大一些的项目（几百个包）是几百 MiB。落在卷里时 `fsBytes` 只计读进内存的部分（同卷）。
- 为什么要它：`node_modules` 动辄上万个小文件，每个文件写回一次 `createWritable` 约 2 ms；放在磁盘上时 npm 建的 `.bin` 链接只在覆盖层里（卸载即丢，宿主上没有）。实测见下。

## 写要授予：只有被授予的那条命令能改

把用户的目录交给 AI 写的命令去改时，嵌入方要的往往是：**用户点了“允许”的那一条命令能写；它一结束，它留在后台的程序（`npm run dev &` 之类）再也写不进去**；读不限（预览的服务器要读）。挂载时声明“写要授予”，再在那一条命令上给授予：

```js
await box.mount('/mnt/project', { type: 'directory', handle }, { writable: 'granted' });
await box.exec('npm test', { cwd: '/mnt/project' });          // 没有授予：读得到，改动一律 EROFS
// 用户点了“允许”之后，只这一条带授予跑：
const r = await box.exec('npm run fix', { cwd: '/mnt/project', writable: ['/mnt/project'] });
r.writeBackErrors; // 授予期间写下、收回时没能写回存储的（"路径: 错误"）；没有就不在
// agent kit 的会话（sh.run）与 bash 工具同样：sh.run(cmd, { writable }), kit.bash(cmd, { writable })（docs/agent.md）
```

- **选项**：`writable: 'always'`（默认，同以前）或 `'granted'`；与 `readOnly: true` 同时给是 `EINVAL`（Blob 的 `files` 本来只读，给 `'granted'` 也是 `EINVAL`），别的值 `EINVAL`。来源不限：本地目录、OPFS（目录句柄或 `{ type: 'opfs' }`）、自己写的句柄、Node 的宿主目录。`MountInfo.writable` 是 `'always'`、`'granted'` 或 `'never'`（只读挂载）。`/proc/mounts` 照旧显示 `rw`：那是全局的样子，能不能写看调用者。
- **授予给谁**：一条命令的进程组（内核的命令组，[limits.md](limits.md) 的“命令的上限”那套记账：这条命令起的进程以及它们再起的，`setsid` 的、双重 fork 后被 1 号进程收养的、`nohup` 的都在组里）。
  - `box.exec(cmd, { writable })`、`box.run(path, args, { writable })`：这次起的组，到根进程退出为止。
  - agent kit 的 `sh.run(cmd, { writable })`（`box.startCommand(shell, limits, writable)`）：这条命令的组，**加上会话 shell 自己**在这条命令开着的期间：内建命令和重定向（`echo x > /mnt/a`、`: > /mnt/b`）是 shell 进程自己做的，它不在命令组里（内核看它的 `childGroup`）。
- **`writable` 写挂载点**（`box.mount` 给的路径；相对路径按根算），整个挂载一起授予，没有子目录粒度。不是外部存储的挂载点 → `EINVAL`（`box.exec` 不起这条命令，`sh.run` 不跑它、会话照旧）；挂载本来就随便写的（`'always'`）→ 不起作用也不报错；命令开始之后才挂上的（包括卸载后在同一处重挂的）不在授予里。
- **收回**：`box.exec` 在它的 Promise 落定之前，`box.run` 在 `exited` 落定之前（都是根进程退出时）；`sh.run` 在它的 Promise 落定之前（`box.endCommand()`）。收回分三步，都完成了 Promise 才落定，所以嵌入方拿到结果的那一刻授予已经不在、授予期间写下的已经在存储上：
  1. 组里各进程的共享可写映射里改过的写回（这时它们还有授予）；
  2. 撤掉授予：从此这些进程（和这条命令开着期间的 shell）对这个挂载的改动都是 `EROFS`；
  3. 把这个挂载上排着的改动做完，再把每个开着的文件还压着、本来要到最后一次 `close` 才写回的数据写回（“写入”一节的写回句柄）。只看挂载不看是谁的：会话 shell 留着的描述符、同时带着这个挂载的授予的另一条命令开着的文件，也在这时提前写回一次（不影响它接着写）。
- **收回之后（以及从来没被授予的进程）**对这个挂载的一切改动以 **`EROFS`** 失败，同只读挂载，存储驱动一次改动都收不到：打开来写（`O_WRONLY`、`O_RDWR`、`O_TRUNC`、`O_CREAT` 新建）、建文件、删除、改名（源或目的在这个挂载上；跨挂载的 `mv` 是复制再删，删的那一步 `EROFS`）、建目录、硬链接与符号链接、`truncate`、`chmod`、`chown`、`utimensat`（`touch`）；**已经打开的描述符**的 `write`、`pwrite`、`writev`、`ftruncate`、`fallocate`、`copy_file_range`、`sendfile`；共享可写映射的 `msync` 报 `EROFS`，`munmap` 与进程退出丢掉改过的；`access(W_OK)` 是 `EROFS`。读、`stat`、列目录、执行、inotify 不受影响。
- **授予给的是那条命令开着的那段时间，不是那行字**：box 里是 root，之前没有授予的命令改得了会话 shell 的状态（别名、函数、`PATH`、`trap`）和 box 自己的文件（`/usr/bin` 下的程序、git 的钩子与配置、`node_modules/.bin`），带授予的那条命令跑起来的是这些东西。所以它管住的是**什么时候**能写（用户允许的那一条开着的期间，结束即收回，留在后台的写不进去），不保证写下的**内容**只是那行命令字面上的意思。要更紧：放行之前给用户看要落盘的差异（`git diff` 是读，不要授予），带授予的命令用新起的 `box.exec`（不经会话 shell 的状态），或者干脆让 agent 在副本上干、由嵌入方把结果拷回去。
- **命令没能跑起来**：会话把命令交给 shell 之前就出错时（放命令的位置被占、shell 没了），这条命令的授予当即收回，不留在 shell 上（测试守着：之前的命令留在 shell 里的 `trap` 之后改不了挂载）。
- **按此刻是谁在调用判**：描述符可以被继承到别的组，每次系统调用都按调用进程所在的组（和它开着的命令组）判，不看描述符是谁开的。例：`exec 3>/mnt/c` 让会话 shell 留着 fd 3，下一条没有授予的命令里 `echo y >&3`（shell 自己写）、外部程序往继承来的 fd 3 写，都是 `EROFS`；再下一条带授予的命令里又能写。
- **嵌入方自己的调用不受限**：`box.writeFile`、`createDirectory`、`remove`、`rename`、`chmod`、`symlink`、`openFile`/`createFile` 的写、上传等，以及 agent kit 的文件工具（`kit.files`、`write_file`、`edit_file`，它们走这些接口）。这是受信的一侧自己的动作，要不要先问用户由嵌入方决定。外壳经屏幕要的改动（桌面与文件窗口的 `files`、桌面的默认启动器）不算嵌入方的：它们带不持有授予的身份（`pageCred()`），同没有授予的进程，`EROFS`。所以“写要授予”不是“对谁都只读”：给模型的文件工具照样改得了，要拦就别把它们交给模型，或者在交给 box 之前自己问。
- **内核与 API 起的辅助进程**：`box.mount()` 读 git 索引的 git（`ls-files -s -z`、`cat-file --batch`，带 `GIT_OPTIONAL_LOCKS=0`，`readGitIndex()` 同）和出站网络的 tlsproxy 都没有授予，也都不写挂载（测试守着：带 `git` 挂上一个仓库再读一遍索引，存储一次改动也收不到）。所以没有为辅助进程开例外；以后要写挂载的辅助进程，由嵌入方给它的那条命令授予。
- **没经命令组起的进程**：嵌入方终端里的交互 shell（`createTerminal` 加不带 `writable` 的 `box.run`）没有授予，对这种挂载是只读的。没有“给某个进程长期授予”的接口；要一个能写的终端，就给那次 `box.run` 带 `writable`，授予到它退出。
- **卸载**：相关的授予一并清掉（box 里的程序自己 bind 出来的同一存储也不再有任何授予）；之后在同一处再挂的是新挂载，不在任何已有的授予里。
- **快照与回滚、`box.invalidate()`**：行为不变。快照不含外部挂载；回滚默认先结束全部进程，带授予的命令的根进程就此退出，授予照常收回、写回。
- **写回失败**（用户收回了权限、磁盘满、文件在外面被删）：同“写入”一节，这次没写回的数据丢弃、文件回到存储上的样子；结果里列出，不吞：`ExecResult.writeBackErrors`、`ExitStatus.writeBackErrors`、`ShellResult.writeBackErrors`、`box.endCommand()` 的 `writeBackErrors`，每项是 `挂载点/路径: 错误`；agent kit 的 bash 工具在输出后告诉模型哪个文件没存上（`isError: true`）。
- **各驱动的差别**：本地目录、OPFS 的目录句柄、自己写的句柄（`localdir.ts`）的写入压在内存里，平时到最后一次 `close` 才写回，所以收回时的第 3 步要写回；`{ type: 'opfs' }`（同步访问句柄）和 Node 的宿主目录直接写进存储，第 3 步没有压着的。在授予期间删掉、而还开着的文件，OPFS 与宿主目录要挪进 `.h5box-trash` 等最后一次 `close`：这种挂载上那时不删（`close` 可能在收回之后），留到卸载时删（卸载是嵌入方的动作）。
- **精简 box**：同样的选项与可观察的行为，授予只在那一次命令行期间有效，见 [lite.md](lite.md) 的“挂载目录”。
- **远程通道与 frame**：服务器一侧的 `RemoteToolkit` 不能带 `writable`（`not_allowed`，[agent-remote.md](agent-remote.md)）：授予由页面一侧的嵌入方决定，服务器不能凭一条消息给自己授权。frame 模式下选项原样经 frame 传过去；frame 里的内核比 h5box.js 旧、不认这个选项时，`box.mount(…, { writable: 'granted' })` 卸掉它并以 `EOPNOTSUPP` 拒绝（旧内核把它当成 `readOnly`，挂着的那一会儿是只读的，不会悄悄变成没有限制）。精简 box 的 Worker 同样。
- **审计**：开着时，`command` 事件带 `writable`：这条命令有效的授予的挂载点（[audit.md](audit.md)）。
- **`local` 子目录**（“留在本地的子目录”）在 box 的内存里，是另一个文件系统，不在授予管的范围内：谁都能写，它们本来也不到用户的磁盘上。
- **怎么做到的**：判断只有一处，`SuperBlock.ungranted(proc)`（`src/kernel/fs/inode.ts`）：这个文件系统要授予、调用者是一个进程、它的组和它开着的命令组都不在授予里。每个改动在碰到 `ExtFs` 之前都问它：按路径的（建、删、改名、链接、打开来写）经 `Vfs.readOnlyAt`，属性的经 `Vfs.chmod`、`chown`、`utimes`、`access`，已打开的普通文件的写与改长短经 `Limits.fitWrite`、`fileSizeTo`（`RLIMIT_FSIZE` 本来就在那里按调用者判，write、pwrite、writev、sendfile、copy_file_range、ftruncate、truncate、fallocate 都过），共享映射的写回经 `Mm`。授予在命令组上（`ResourceGroup.grants`）与文件系统上（`SuperBlock.grants`），收回是 `Limits.revoke`，写回是 `ExtFs.writeBack()`。
- **开销**：没有声明“写要授予”的挂载和内存文件系统，每次检查只多一次 `grants === null` 的判断。Node 22（本机 4 核容器）`dd if=/dev/zero bs=1M count=64` 各 7 次、两轮，中位数（ms）：改动前 tmpfs 275 / 301、宿主目录的挂载 172 / 175；改动后 tmpfs 294 / 274、宿主目录的挂载 175 / 174，写要授予的挂载（带着授予）170 / 171。差别在两轮之间的起伏之内。

## 同一个目录挂在两处

嵌入方可能把同一个目录挂在两处（用户选了两次同一个文件夹；一处只读给工具看、一处读写），或者把一个目录和它里面的子目录各挂一处（`~` 与 `~/skills`）。每个挂载在 box 里是一个自己的文件系统：自己的树和缓存，只读、写要授予各管各的。以前它们的设备号不同、inode 各编各的，程序认不出“经两处到的是同一个文件”：`mv /mnt/x/a.txt /mnt/y/a.txt` 删掉了文件（GNU 与 BusyBox 的 mv 都报 `cannot open … No such file`，退出码 1），`cp /mnt/x/b.txt /mnt/y/b.txt` 把内容写成等长的 0 字节、退出码 0；一处只读也挡不住（从只读那处往可写那处 cp、mv）。精简 box 里两处都可写时 mv 与 `box.rename()` 删掉文件。真 Linux 上同一目录的两个挂载点（bind mount）设备号与 inode 号相同，cp、mv 报 `are the same file`。

**现在**：认出重叠的挂载放进一组（`src/shared/dir-overlap.ts`），组里一个文件一个身份。

- **完整 box**：组里的挂载共用一个设备号（组里最早那个挂载的），inode 号按文件在组里的路径给（从组的最上一级算起：一张按路径的表，哪个挂载先问到哪个路径就在那时给号）。所以一个文件经哪处 `stat` 都是同一对 `st_dev`、`st_ino`，列目录的 `d_ino` 也一样；不同的文件号不同。box 改名一个文件，号跟着走（rename(2) 不改 inode 号）；box 删掉它、或列目录发现它不在了，号随之作废，那里再出现的是另一个号。
- **跨这种挂载的 `rename(2)`**：新旧两个名字是同一个文件时什么也不做、返回成功（POSIX 对同一个文件的 rename 就是这样），在这之前照常查两处能不能改（只读、没有授予：`EROFS`），带 `RENAME_NOREPLACE` 是 `EEXIST`；不是同一个文件仍是 `EXDEV`（mv 退回复制再删，同任何两个挂载之间）。`box.rename()` 同样。BusyBox 的 mv 在 `rename()` 得 `EXDEV` 且目标存在时不比较就删掉目标，所以光有相同的设备号与 inode 号还不够，要靠这一条。
- **精简 box**：组里文件的身份（just-bash 的 `FsStat.identity`）是组与组里的路径；just-bash 的 `cp` 报 `are the same file`，`mv` 什么也不做；`box.rename()` 在新旧两个名字分属两个挂载、身份相同时也什么也不做（`src/lite/linkfs.ts`）。

各个程序看到的（`tests/integration/localdir.test.ts`，挂载 `/mnt/x`、`/mnt/y` 是同一个目录、`/mnt/s` 是它的 `sub`）：

| 命令 | 结果 | 磁盘上 |
| --- | --- | --- |
| GNU `mv /mnt/x/a.txt /mnt/y/a.txt`、`cp /mnt/x/b.txt /mnt/y/b.txt`、`cp -r /mnt/x/sub /mnt/y/` | `'…' and '…' are the same file`，退出码 1 | 不动 |
| BusyBox `cp`（含 `-r`） | 同上 | 不动 |
| BusyBox `mv /mnt/x/c.txt /mnt/y/c.txt`、`mv /mnt/s/i.txt /mnt/y/sub/i.txt` | `rename()` 成功（什么也不做），退出码 0 | 不动 |
| 从只读那处 `mv`、`cp` 到可写那处 | GNU 的 `mv`、`cp` 与 BusyBox 的 `cp` 报 same file；BusyBox 的 `mv` 得 `EROFS`（`can't rename`），退出码 1 | 不动 |
| Python `os.path.samefile`、`shutil.copyfile`、`os.rename` | `True`；`SameFileError`；成功、什么也不做（另一个文件 `errno 18`） | 不动 |
| Node `fs.renameSync`、`fs.cpSync` | 成功、什么也不做；本运行时的 `cpSync` 不比路径（`cpSyncCheckPaths` 是空的，Node 自己的会报 `ERR_FS_CP_EINVAL`），但先读整个文件再写回，内容不变 | 不动 |
| `mv /mnt/x/j.txt /mnt/y/j2.txt`（另一个名字） | 复制再删，同任何两个挂载之间 | 移过去了 |

**各挂载各算的**：只读、写要授予（`EROFS` 只看这个挂载与调用者，见“写要授予”）、覆盖层（执行位与符号链接）、`local` 子目录，还有各自的树与缓存。

**一处改了，另一处马上知道**：树与缓存虽然各自，组里的挂载互相告知，对存储的操作排成一队（`src/kernel/fs/extfs.ts` 的 `tell()`、`join()`）。

- 经一处新建、删掉、改名、建目录，或者把写过的文件关上（`fsync`、写回也算），等存储做完，组里够得着那个位置的其他挂载被告知。挂的是别人也在改的存储（目录句柄）的，下一次用到那里时重新问存储，与 `invalidate()` 同一条路；挂的是挂载时整棵读入的存储的（Node 的宿主目录；按名字的 OPFS 目录彼此有锁、挂不重，只在与指向同一处的目录句柄重叠时走到这里，浏览器里没有单独的用例），当即把那个目录重读一遍（新来的目录连同里面的），做改动的那次调用返回时已经读完。
- 组里对存储的操作一个接一个：一处关闭时正在写回的文件，另一处打开时已经是写完的样子。
- 所以一处刚建的文件，另一处看得到，也认得出是同一个文件（`mv`、`cp` 到它在另一处的路径照样报 same file 或什么也不做）；一处追加完，另一处接着追加，两段都在；一处删掉、改名的，另一处不再有旧名字。
- 没有这一条时（修之前，以及认不出重叠时）：另一处最多 1 秒后才看到，这期间经另一处写同一个文件会盖掉先写的（实测：`echo line1 >> /mnt/x/log; echo line2 >> /mnt/y/log` 之后只剩 `line2`）；Node 的宿主目录上，另一处一直看不到新建的文件。
- 不保证的：两处**同时开着**同一个文件各写各的。目录句柄上各自整文件写回，后写回的覆盖先写回的。

**怎么认出重叠**：挂载一个目录时，与已经挂着的每个目录比一次：是同一个、在它里面、还是包着它。比的一方是握着句柄的一方：

| 句柄 | 谁来比 | 怎么比 | 比不了的 |
| --- | --- | --- | --- |
| 浏览器自己的句柄，完整 box 不用 frame | 内核（句柄克隆进内核 Worker） | `isSameEntry()`、`resolve()`，与内核握着的其他句柄比：其他浏览器句柄、`{ type: 'opfs' }` 的目录 | 与页面服务的（自己写的）句柄之间不比 |
| frame 模式（任何句柄）；完整 box 里自己写的句柄 | 页面（`ServedDirs`：页面正在服务的每个目录，挂载一个接一个） | 同上；结果随挂载调用交给内核（页面给每个目录一个号，说清与哪几个号的目录是什么关系） | 同上 |
| 精简 box（任何句柄） | 页面，同上 | 同上；结果交给 Worker | — |
| Node：`mount(kernel, …)`、`bootH5Box()` 的 `box.mount` | 内核（同一线程） | 句柄的 `isSameEntry()`、`resolve()`；`{ type: 'host' }` 按真实路径（链接解析之后）比 | 宿主目录与句柄之间不比 |

- 句柄没有这两个方法（自己写的句柄可以不实现）时，只认得出**同一个对象**挂两次；同一个目录的两个不同对象、一个目录与它里面的子目录，就认不出：它们照旧是互不相干的两个文件系统，cp、mv 到文件自己在另一处的路径照旧会清空、删掉它。所以自己写的句柄要挂同一个存储的几处时，要实现它们，语义照 File System API：`isSameEntry(other)` 是不是同一个目录；`resolve(possibleDescendant)` 从这个目录到那个目录的名字数组（同一个目录是 `[]`，不在里面是 `null`）。抛错当作“不是”；给出的名字不像路径（空、`.`、`..`、含 `/`）也当作“不是”。参数是另一处挂载时给 box 的那个对象本身：包着浏览器句柄的包装，拿到的是另一个包装（混着挂时也可能是浏览器的句柄），要先取出它里面的句柄再转给自己里面的；原样转过去，浏览器因为参数不是 `FileSystemHandle` 抛 `TypeError`，被当作“不是”，重叠就认不出来，没有任何提示。实现之后验一遍：同一个目录用两个不同的对象各挂一处，经两处 `stat` 同一个文件，设备号与 inode 号相同（精简 box：`cp` 到它在另一处的路径报 `are the same file`）。
- frame 里的内核（或精简 box 的 Worker）比页面的 `h5box.js`（`lite.js`）旧时，不认页面给的比较结果，照旧当作不重叠。
- 挂载的先后不论：同一个挂两次、先父后子、先子后父都认；两个各自挂着、互不重叠的目录，后来挂上它们共同的上级时，三处并成一组，后一个原来那组的设备号与 inode 号改成新组的（如同重新挂载一次）。卸掉其中一个，其余照旧在一组。
- 不重叠的挂载照旧：各自的设备号、按挂载各自编的 inode 号，`rename` 跨挂载 `EXDEV`；只多一次判断（组为空）。挂载时多出的是比较：与每个已经挂着的目录一次 `isSameEntry()`、至多两次 `resolve()`。
- 完整 box 里 box 自己的程序 bind 出来的挂载（`mount --bind`）本来就是同一个文件系统，不在此列。

## 性能

Chromium 153，本容器（4 核），持久配置里的 OPFS 目录句柄走异步接口（与本地目录同一条路；真实磁盘上的写入要不到权限，没量）。单次运行，作量级参考。

API 本身（每次操作）：

| 操作 | 时间 |
| --- | --- |
| `getFileHandle`（有 / 没有） | 0.21 / 0.16 ms |
| `getFileHandle({ create })` | 0.63 ms |
| `getFile()` / 再读出一个小文件 | 0.22 / 1.2 ms |
| `createWritable()` + 写 + `close()` | 2.3 ms |
| `keepExistingData`，32 MiB 的文件 / 64 MiB（临时配置） | 95 / 372 ms |
| `move()`（文件）/ `removeEntry` | 0.59 / 0.31 ms |
| `entries()`，300 项 / 1000 项（本地目录，只读） | 7 / 25 ms；本地目录 1000 个文件并行 `getFile()` 77 ms |
| `FileSystemObserver`：外面改了到 box 里看到 | 19–29 ms（OPFS 与真实本地目录都是） |

box 里（e2e `76-localdir.mjs`；“内存”是同一 box 的 `/tmp`）：

| 做什么 | 本地目录 | 内存 |
| --- | --- | --- |
| 共用用例：建、追加、改名、删除 / 模式与链接 / grep -r | 218–236 / 126–150 / 105–137 ms | |
| 建 1000 个小文件（shell 循环）、`ls`、删 | 5.5–6.3 s（每个约 6 ms：查、建、打开、写回各一次以上的调用；缓存文件句柄之前 6.7 s） | |
| git：init、add、commit、status、log（2 个文件） | 1.6 s | |
| git，300 个文件：建 / `add` / `commit` / `status` / 再 `status` | 1518–1725 / 2929–3488 / 186–234 / 71–97 / 85–113 ms | 59–83 / 136–196 / 79–97 / 48–49 / 38–54 ms |
| `npm ci`（react-ts 模板，51 个包，1381 个文件，41 MiB，离线缓存） | `node_modules` 留在 box：2.5–3.0 s；放在目录上：10.3–11.5 s | |
| `grep -rl` 过 `node_modules/vite/dist` | 留在 box：59–80 ms；在目录上：116–136 ms | |
| frame 模式（页面代做文件操作）：git init、add、commit | 633–730 ms | |

Firefox 里同样的操作慢在浏览器自己：每存一个文件它都刷盘，用时随磁盘而变。工作站（24 线程，这一步单独跑）上 Firefox 155 建 1000 个
小文件：浏览器的数据目录在磁盘上 65 s（每个约 65 ms），在内存盘里 5.5 s；300 个文件的 git 一步 40 s / 5.8 s，`npm ci` 写在目录上
69 s / 13 s。同一轮 Chromium 153 建 1000 个小文件 4.6 s / 3.9 s。

Node 里（假句柄在本机 ext4 上，`localdir.test.ts`）：共用用例 360–1800 ms，`npm ci` 留在内存 3.5 s、放在目录上 6.4 s。

要点：`git status`、读代码、`grep` 都快（读走缓存和快照）；慢在大量建小文件（每个约 5–6 ms，其中 `createWritable` 与关闭约 2.3 ms），所以 `node_modules`、`target/`、`build/` 之类该留在本地；`git add` 大量文件、`git checkout` 切大分支要等几秒。

## 隔离模式（box 在专用源的 iframe 里）

Chromium 153 实测：

- 目录句柄 `postMessage` 给跨源的 iframe：发送方不报错，接收方只收到 `messageerror`（句柄带着源，不能到另一个源去）。传给同源的 Worker 可以。
- 跨源子 frame 里调 `showDirectoryPicker()`：`SecurityError`（“Cross origin sub frames aren't allowed to show a file picker”）；box 的 frame 本来也是隐藏的，用户拖不到它上面。
- `File`（`getFile()` 的快照，Blob）可以跨源传，frame 里能读。

所以 frame 模式下句柄留在嵌入页面：`box.mount()` 在页面里建 `DirAccess`（权限检查也在页面），开一个 MessageChannel，页面一端由 `serveAccess` 执行文件操作，另一端随挂载调用转给 frame 里的内核。frame 只能发名字数组（每个名字都校验：非空，不是 `.`、`..`，不含 `/`、`\`、NUL）和数据；读文件时页面把快照 `File` 传过去，frame 自己按块读，不用每次往返。代价是每次元数据操作多一次跨进程消息，且依赖页面主线程（页面忙时文件操作跟着等）。frame 页面关掉（嵌入页面也就关了）时，没完成的操作不会结束，同 frame 崩溃时的其他调用。

非 frame 模式下浏览器自己的句柄直接克隆给内核 Worker，文件操作不经页面主线程；自己写的句柄克隆不过去，同 frame 模式由页面经端口代做（见“自己写的目录句柄”）。注意：同源的 JavaScript 可执行文件（默认关闭）能读这个源的 IndexedDB，如果页面把句柄存在那里，它们也拿得到（同“隔离的源”里说的同源风险）。

## 各浏览器

- **Chromium**（桌面版 86 起有目录选择器；`FileSystemObserver` 在 153 里有）：选择器、拖进来的文件夹、观察者，全部可用。e2e 在 Playwright 的 Chromium 里跑：选择器被 Playwright 拦下（`AbortError`），无头模式申请写权限总被拒，所以读写用 OPFS 目录句柄走同一套异步接口；真实本地目录用 DevTools 协议模拟拖放（`Input.dispatchDragEvent` 带 `files`）拿到只读句柄，验证读、只读、外面改了 box 里可见。
- **Firefox、WebKit/Safari**：没有 `showDirectoryPicker()`，拖放也不给目录句柄，**挂不了用户磁盘上的目录**。只能挂 OPFS 的目录句柄（与 `{ type: 'opfs' }` 不同的是走异步接口、按需读、不加 Web Lock），要求引擎有 `createWritable()`（Firefox 111 起；WebKit 较新的版本才有，Playwright 的 WebKit 26.6 有）；没有 `FileSystemObserver`，外部改动 1 秒内可见。这两个浏览器里的“本地项目”只能是：用户选文件（`<input type=file webkitdirectory>`，只读，`{ type: 'files' }`）或把项目放进 OPFS。工作站上复验过：`^76-` 在 WebKit 上 15 步全过（cda6fde；之前 WebKit 写文件多出空字节，是它的 `write()` 忽略视图的偏移与长度，f26458b 已绕开），Firefox 的整套回归（7ff9a5b）全过。
- **Linux 上的 Chromium，进程不在 UTF-8 区域**（容器里没设 `LANG`）：OPFS 与目录句柄认不了非 ASCII 名字，每个都当成所在的目录（`getFileHandle` 抛 `TypeMismatchError`，`getDirectoryHandle` 给回上级，递归 `removeEntry` 删掉上级），已有的也列不出；纯 OPFS 页面同样复现。box 在路径第一次带这类名字时探一次（`nameCheck`，按挂载缓存），认不了就报 `EILSEQ` 并 `console.warn` 一次。办法：用 `LANG=C.UTF-8` 启动浏览器（e2e 的 `run.mjs` 就这样设）。
- WebKit 的 OPFS 按同步访问句柄的容量计配额（`architecture.md` 缺口 12）；这个驱动只用 `createWritable()`，可能正好绕开，没验证。

## 安全边界

- box 能碰到的只有用户选的那个目录及其下：路径是名字数组，从所选句柄一级级 `getDirectoryHandle`/`getFileHandle` 下去，API 不接受 `..`、`/`；宿主上的符号链接在 API 里看不到，跟不出去；硬链接拦不住：所选目录里一个与目录外的文件硬链接着的文件就是那个文件，API 与 box 都分辨不出，写它就改了外面那份。frame 模式下页面再校验一遍 frame 发来的每个名字。
- 权限由用户在浏览器里给（选择器、权限提示），box 只能用、不能要；用户在地址栏收回权限后，box 的操作得 `EACCES`，不会卡住（假句柄上验证：收回写权限后写得 `EACCES`、读照常，收回全部后读写都 `EACCES`，命令几秒内结束；无头 Chromium 里没有写权限的真实目录上 `createWritable()` 立即以 `NotAllowedError` 失败，没有等待）。
- box 里是 root，能读写、删除这个目录里的一切（包括 `.git`）。要防 agent 误删，挂只读、挂成写要授予（只有嵌入方放行的那条命令能改，见“写要授予”），或者让它在副本上干。
- box 不往目录里写用户没要求的东西：删除打开着的文件不用回收站（留在内存里），判断大小写不建探测文件，覆盖层（执行位、链接）不写盘。只读挂载什么都不建、不改：用一个拒绝一切写入的句柄测过（读文件、跟随链接、`git status`、`git log`、读索引播种都照常，建、写、移、删的调用一次也没有，整棵树包括 `.git` 逐字节不变）。读写挂载上会短暂出现在用户目录里的只有这些中间产物：
  - `<名字>.crswap`：Chromium 写回一个文件时的交换文件（`createWritable()` 到 `close()` 之间）。用户在写回的那几毫秒里看得到；大文件的 writer 一直开着时（攒满 8 MiB 之后，到关闭为止）一直看得到；浏览器在写回中途崩溃时可能残留（是 Chromium 的文件，box 不认也不删）。box 的列表里滤掉了它。
  - `.h5box-<8 个字母数字>`：只在大小写不敏感的盘上、只改大小写的改名（`mv readme README`）时，两步改名之间的临时名，几毫秒；页面在两步之间关掉会留下它（内容完整，改回原名即可）。
  - 目录改名逐个文件进行（Chromium 不能移目录）：改名期间新旧两个目录同时可见，页面中途关掉会各留一半。

## 给 agent 的说明

（收尾时接进 `/etc/h5box/agent.md`。）

- 挂载点（如 `/mnt/project`）是用户磁盘上的真实项目，不是副本：改动在 `close` 时落到用户的文件上，用户也可能同时在编辑器里改；别人的改动 1 秒内可见（Chromium 里几十毫秒）。
- 符号链接和执行位只存在于 box 的视图里：仓库里跟踪着的已由 git 索引补上，自己 `ln -s`、`chmod +x` 的也能用、能提交，但磁盘上没有，用户那边的 git 会看到差异；不要为了“修好”它们去改 git 的配置（`core.fileMode`、`core.symlinks`）。
- `node_modules`（以及挂载时指定的目录）在 box 的内存里，不在磁盘上：卸载或刷新页面就没了，要重新安装（嵌入方把它们放在卷里时保留）。删项目里的目录时 `Directory not empty` 而 `ls` 是空的：磁盘上有被遮住的同名目录，不要绕过去删。
- 不要做：在挂载上 `rm -rf` 大目录前不先看清楚（删的是用户的文件）；把大文件或大量小文件写进挂载（慢，构建产物放 `/tmp` 或留在本地的目录）；依赖 `touch` 改时间。
- 挂载可能要用户允许才能改：改动报 `Read-only file system` 而读得到时，是这条命令没得到允许，不是磁盘坏了；说明要改什么，等用户允许，别绕道（在别处改好再拷回去也拷不回）。后台留着的进程（开发服务器）在命令结束后写不进挂载，生成的东西放 `/tmp`。

## 限制

- 外面同时改同一个文件：后写回的整文件覆盖先写回的；没有锁（不加 Web Lock：用户的编辑器本来就在改）。
- box 自己建的目录等浏览器把它的“新增”报回来一次，那一条不算外面的改动。浏览器说自己漏了记录（`unknown`）或观察者停了的时候，这个等待一并取消，读过的目录全部重列。只有记录悄悄丢了（浏览器没说）时还有空子：外面之后把另一个目录改名盖在它上面、又不报“删除”，box 要到下一次相关的报告或 `invalidate()` 才重读它。
- 没有观察者时，外部改动最多 1 秒后、在下一次访问时才可见（页面自己经句柄改的，`box.invalidate()` 之后立刻可见）；box 正在大量写磁盘时外部改动要等它写完。
- `touch 已有文件` 不更新修改时间（`utimensat` 成功不改），依赖 `touch` 触发重建的 `make` 要改用真的改写。
- 建大量小文件慢（每个约 5–6 ms），追加写大文件每次关闭都复制整个文件。
- 同一个目录挂在几处：两处同时开着同一个文件各写各的，后写回的覆盖先写回的；句柄比不了的认不出，认不出的两处照旧互不相干、互不告知（见“同一个目录挂在两处”）。
- 容量（`df`）显示 0；inode 号每次挂载都变；磁盘上的目录与 box 的 `/proc/mounts` 里的 `directory:<名字>` 只有名字，没有完整路径（API 不给）。
- 磁盘上的写入在本容器里只在 OPFS 句柄上量过数字；真实磁盘（Windows、macOS 的大小写不敏感卷，`.crswap` 的去留，`move()` 是否支持本地文件，在看不见的符号链接的名字上新建文件）没测，假句柄按 Chromium 的行为（实测的，及源码里 `LocalFileUtil` 对符号链接一律答“不存在”）模拟了大小写折叠、没有 `move()` 时的复制、不在符号链接处建文件。
- `local` 的目录不给 `localVolume` 时卸载即丢，刷新页面要重新安装；精简 box 不认 `local`、`localVolume`（`EOPNOTSUPP`）。存储上被遮住的同名目录 box 删不到：它的上级目录在 box 里删不掉（`ENOTEMPTY`）、移不走（`EXDEV`），要在宿主上删。
- 执行位与符号链接只在 box 的视图里（覆盖层）：box 提交了的新链接、新执行位，宿主上的 git 看到的是删除和模式变化；卸载后 box 自己加的、没进索引的就没了。

## 测试

- `tests/unit/localdir.test.ts`（Node，假句柄）：区段表对照字节数组的随机测试；写回（新文件不复制、追加才复制、两个描述符互见、大文件一个 writer、读已交出的数据先写回、截短再加长读出零）；按需读与过期核对、观察者与 inotify、写的时候保持自己的看法；读快照报“不在”（别处正整体替换，假句柄的 `reading`）时重取再读、每次都报时重取三次后 `ENOENT`（修之前这一条败在 `ENOENT`；精简 box 的同一条在 `tests/unit/lite-mount.test.ts`，直接开 `DirFs`）；目录在外面被换掉（观察者报告的与按时钟的，读过的下级与 inotify 一起）、box 自己建和挪的几百个目录报回来时不列目录、文件在外面变了而 box 先打开了它（git 索引照样重读）；链接、FIFO、名字；目录逐个移动；大小写折叠，用已有的名字（深处的、box 后来建的）判断而不建文件；删除打开着的文件留在内存（上限、`EBUSY`、`ENOSPC`，磁盘上不留东西）；覆盖层（没读的目录先存着、磁盘上的真实文件优先、重新播种留下 box 自己的、链接随目录移动、盖住文件）；`local` 子目录；规则的排除（路径的与 `**/name` 的、box 新建的目录照此判、只有排除与不像样的条目 `EINVAL`；改之前排除的目录被当成留在内存里）；被遮住的目录让上级目录删除与被改名盖住 `ENOTEMPTY`、逐项移动 `EXDEV`，之后核对时上级目录仍在、磁盘上原样（改之前 box 里上级目录先没了、之后又出现）；卸载后 `local` 目录占的 `fsBytes`、`fsFiles` 退还（改之前一直计着）；权限（挂载要、收回后 `EACCES`）；`NoModificationAllowedError` 从自己写的句柄是 `EROFS`、从（冒充的）浏览器句柄是 `EBUSY`，`InvalidStateError` 两者都是 `EBUSY`；`getMetadata()` 给出十一种不像样的值时改用 `getFile()`、大小和时间照旧对，浏览器的文件句柄不问它，它抛的 `NotFoundError`、`NotAllowedError`、`TimeoutError` 与 `getFile()` 的一样对待、不改用 `getFile()`；经 MessagePort（含越界路径被拒，`getFile()` 给的克隆不了时 `EIO` 而不是挂着）；`H5Box` 的内核在端口后面（同浏览器里不用 frame）时自己写的句柄由页面经端口代做：读、写、改名、删、只读子树 `EROFS`、`invalidate()`，卸载、被内核拒绝、关掉 box 后放开，权限不足以 `H5BoxError` 拒绝，（冒充的）浏览器句柄照旧交进去克隆。
- `tests/integration/localdir.test.ts`（Node，启动 box）：共用用例（`localdir-cases.ts`：读写改名删除、模式与链接、1000 个文件、`grep -r`、git）；外面改了 box 里看得到（1 秒后、有观察者时立刻）；git 看到用户的编辑、宿主的 git 认 box 写的仓库（`git fsck`）；大小写折叠时 `core.ignorecase=true`；收回权限 `EACCES` 不卡；`npm ci`（离线缓存，`node_modules` 在内存与在目录上，量内存；落在卷里（`localVolume`，宿主目录的存放处）时卸载、再挂后 `node` 加载 react 等，对照重新 `npm ci`）；`Restart` 故障注入下的宽负载与共用用例；覆盖层对照本机的 git（`core.filemode=true` 的仓库，一个 `100755` 的脚本、指向文件和目录的链接：挂载后 `git status` 干净，`git commit -am` 后 `ls-tree` 的模式与链接不变，`chmod +x`、`ln -s` 后 `git add` 记成 `100755`、`120000`，切到增删了链接的分支再切回，宿主上 git 看到的差异，宿主换分支后重新播种：有观察者自动、没有时 `readGitIndex()`）；只读挂载经拒绝写入的句柄不改磁盘；`box.invalidate()` 经 `H5Box` 与服务（box 还不知道的文件、读写与只读两个挂载、不在挂载里的路径与 `local` 子目录什么也不做、`/` 加 `recursive` 覆盖全部挂载）。
- 同一个目录挂在两处：`tests/integration/localdir.test.ts`（Node）先父后子、先子后父、同一个挂两次各一遍：经各处 `stat` 的设备号与 inode 号（同一个文件相同，别的文件、另一个目录的挂载不同），box 新建与改名后（改名不改号），卸掉一处后其余照旧；两个各自挂着的目录、后来挂上它们的上级时并成一组；GNU 与 BusyBox 的 `cp`、`mv`（文件与目录）、`box.rename()` 到文件自己在另一处的路径，别的文件照常跨挂载移动；只读与写要授予各挂载各算；Python 的 `samefile`、`copyfile`、`os.rename`，Node 的 `cpSync`、`renameSync`；没有 `isSameEntry`/`resolve` 的句柄只认同一个对象；`{ type: 'host' }` 按真实路径；一处写、建、改名、删之后另一处马上如此（目录句柄与宿主目录各一条：接着追加、截短重写、刚建与刚改名的文件 `mv`/`cp` 到另一处、子目录的两边、开着的文件接着读到新内容）；两个程序经两处同时往一个目录里建文件，一个不丢。每个用例核对宿主目录里的内容（修之前这些用例全部失败）。`tests/unit/extfs.test.ts`：挂载时整棵读入的存储挂两处，一处的改动在调用返回时另一处已有；为另一处的改动重列目录时，不丢掉这一处正在建的文件。`tests/unit/localdir.test.ts`：内核在端口后面时页面比较它服务的句柄、把结果交给内核，卸掉再挂照样认出。`tests/unit/dir-overlap.test.ts`：路径与句柄的比较（抛错、给错名字当作不是）、组的上移与合并、号随改名走与随删除作废、页面一个一个地挂。`tests/e2e/steps/76-localdir.mjs`（三种浏览器）：OPFS 的真句柄（分开取得的）挂两处加里面一处，不用 frame（内核比）与 frame 模式（页面比）各一遍，`stat`、GNU 与 BusyBox 的 `cp`、`mv`、`box.rename()`，核对 OPFS 里的内容。
- `tests/unit/localdir.test.ts` 里的 `invalidate`：返回后立刻 `ls`、`stat`、读到新内容（打开着的、快照是副本的文件也是）；目录与 `recursive` 的范围；box 不认识的深处路径；目录变成文件；50 与 2000 个文件时之后的一次查找都只列三次、取十次大小，标记本身与其后 150 ms 内零次调用；inotify 看着的目录不经访问就收到创建与修改；box 正在写的文件照旧以 box 的为准；正在列的目录在 `invalidate()` 之后再访问时重列。
- 写要授予（`tests/integration/mount-grants.test.ts`，Node）：两种存储各一遍（宿主目录，驱动记下收到的每个改动；用户磁盘的假句柄，记下落到磁盘上的每个改动）。没有授予的命令（`box.exec` 与会话）跑一整组改动：`touch`（新、旧、`-c -d`）、`>`、`>>`、`: >`、`exec 3>>`、`mkdir`、`rmdir`、`rm`、`mv`（内部、进、出）、`ln`、`ln -s`、`chmod`、`chown`、`truncate`、`dd conv=notrunc`、`cp`、`access(W_OK)`、`gaps map`（共享映射加 `msync`）、Python 的 `os.replace` 与 `open(..., 'r+')`：每一步 `EROFS`，记录里一次改动都没有，读、`ls`、`grep -r` 照常；带授予的同一组全部成功、存储与预期相符。收回：会话的命令、`box.exec`、`setsid`、双重 fork 各留下一个后台任务（留着的描述符、到那时才关的文件、再打开来追加、共享映射）：落定时授予期间写的已在存储上，之后每一种都失败、记录不再增加。会话 shell 的内建命令与重定向在授予的命令里能写，下一条不能（shell 自己写、外部程序继承了写 `exec 3>` 留下的描述符都是 `EROFS`），再下一条带授予的又能写。两个会话、会话加 `box.exec`、一个挂载同时授予两条命令（先结束的不影响另一条）。没有授予的 `httpd` 读挂载、经 Portal 取到。嵌入方的接口与 agent 的文件工具照常改；带 `git` 挂上仓库再读一遍索引，记录为空。`EINVAL`（`readOnly` 加 `granted`、不认的值、不是挂载点）、`'always'` 的挂载不受影响、命令开始后重挂的不在授予里；写回失败出现在 `box.exec`、`sh.run` 的结果与 bash 工具的输出里；审计的 `command` 事件带 `writable`。`tests/unit/localdir.test.ts`：比 h5box.js 旧的内核（把选项当 `readOnly`、不说 `writable`）上卸掉并 `EOPNOTSUPP`。`tests/e2e/steps/76-mount-grants.mjs`（三种浏览器）：OPFS 的目录句柄（不用 frame 与 frame 模式）和 `{ type: 'opfs' }`，`box.exec` 带与不带授予、留下的后台任务、agent 会话的 `sh.run`。
- `tests/e2e/steps/76-localdir.mjs`（Chromium）：同一组共用用例跑在 OPFS 目录句柄上；页面从外面改、box 写的页面读得到；git 300 个文件对照内存；box 里建的仓库重新挂载后由索引补回执行位与链接；`npm ci` 对照；`node_modules` 落在 IndexedDB 的卷里（`localVolume`）：`npm ci`、`sync()`、重新载入页面、再挂，依赖可用、目录上没有 `node_modules`，不用 frame 与 frame 模式各一遍（页面的渲染进程在 `sync()` 开始之后结束时，失败消息写出隔了多久，见 [architecture.md](architecture.md)“浏览器差异”缺口 18）；拖进来的真实目录只读挂载、宿主上改了 box 里看得到；两个目录在外面用改名互换后 box 读到新的（Chromium 是拖进来的真实目录，本进程改名、观察者报告；Firefox、WebKit 是页面用 move() 改名的 OPFS 目录，按时钟重查），记下浏览器报告的记录；frame 模式经页面代理；自己写的句柄（`tests/e2e/memory-dir.mjs`，与 `56-lite-mount` 共用）在不用 frame 与 frame 模式下各一遍：页面经端口代做（`served` 为 1，卸载后 0）、列目录与 `stat` 不读文件（`getFile` 0 次）、读、写、追加、改名、删、只读子树 `EROFS`（shell 与 `writeFile`）、页面写的文件 `invalidate()` 之后立刻可见（不调时 1 秒内看不到、之后看得到，记下用时）、卸载后句柄不再被调用；卸载。Chromium 153 本容器：`invalidate()` 加 `cat` 7–12 ms，整轮不用 frame 1.3 s、frame 1.5 s。
