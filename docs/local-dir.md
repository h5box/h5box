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
await box.run('/bin/sh', ['-c', 'cd /mnt/project && git status && npm ci']);
await box.unmount('/mnt/project'); // 有进程在用时 EBUSY；返回时 box 写的都已落盘
```

- **句柄从哪来**：`showDirectoryPicker({ mode: 'readwrite' })`；拖进页面的文件夹（`DataTransferItem.getAsFileSystemHandle()`，只有读权限，要写再 `requestPermission({ mode: 'readwrite' })`）；存在 IndexedDB 里的上次的句柄（重新打开页面后权限回到 `prompt`，要在用户手势里 `requestPermission`）；OPFS 的目录句柄也行（测试就用它）。
- **权限**：挂载时查 `queryPermission()`，不是 `granted` 就失败（`EACCES`，并说明要在用户手势里 `requestPermission`）；box 不弹任何提示。只读挂载（`{ readOnly: true }`）只要读权限。
- **`local`**：`"node_modules"`、`"a/b"` 是从目录根起的路径，`"**/name"` 是任意深度叫这个名字的目录。见下文“留在本地的子目录”。
- **卸载**：`box.unmount(path)` 或 box 里的 `umount`；打开着的文件全部写回后才放手。
- **演示页**：Files 栏的“open a folder”（浏览器有 `showDirectoryPicker` 时出现）挂到 `/mnt/project`，`node_modules` 留在 box 里。
- **Node**：`mount(kernel, path, { type: 'directory', handle })`（`src/node/index.ts`）接受任何实现了所用那部分接口的对象；测试用 `tests/integration/dir-handle.ts` 的假句柄（宿主目录上，行为照 Chromium 实测）。真实的宿主目录在 Node 里用 `{ type: 'host' }`。

> **注意：仓库里提交过的符号链接，在这种挂载上看不见。** API 不给符号链接（不列出、按名字打开是“不存在”），于是 `git status` 把它们报成已删除（` D link`），agent 一句 `git add -A && git commit` 就会把删除提交进去。挂载后、让 agent 动手之前，在每个仓库里运行一次（有测试）：
>
> ```sh
> git ls-files -s | while read -r mode object stage path; do [ "$mode" = 120000 ] && printf '%s\n' "$path"; done | git update-index --skip-worktree --stdin
> ```
>
> 之后 `git status` 不再提它们，`git add -A` 也不会记下删除，磁盘上的链接原样不动。嵌入方可以在 `mount()` 之后自己用 `box.run()` 跑这一句（对挂载点下的每个仓库）。切到一个符号链接不同的分支时，git 试着建链接、得到 `EPERM`，打印 “unable to create symlink … Operation not permitted”，磁盘上的链接仍是原样；那个分支新增的链接显示为 ` D`，不要提交，切回来就好。同样看不见的还有 Chromium 拒绝的名字（`desktop.ini`、`*.lnk` 等），仓库里有的话处理办法相同（按路径设 skip-worktree）。

## 结构

```
 页面                      内核 Worker（或 frame 里的内核 Worker）
 ┌──────────────┐ 句柄（同源可结构化克隆）┌─────────────────────────────────────────────┐
 │ box.mount()  │─────────────────────►│ ExtFs（shared）：树按需读、过期核对、        │
 │              │                      │   大小写折叠、local 子目录（memfs）          │
 │ frame 模式：  │  MessagePort 代理     │ localdir.ts：每个打开的文件一个写回句柄      │
 │ serveAccess  │◄────────────────────►│ dir-access.ts：路径式访问（handleAccess /     │
 └──────────────┘ （句柄留在页面）       │   portAccess），只用异步接口                │
                                       └─────────────────────────────────────────────┘
```

- `src/shared/dir-access.ts`：`DirAccess` 把目录句柄变成按路径（名字数组）的异步操作：`list`（`entries()` 加每个文件的 `getFile()`，滤掉 Chromium 写入时的 `*.crswap` 交换文件）、`stat`、`file`（`getFile()` 快照）、`create`（先查不存在再建，`getFileHandle({ create })` 本身会打开已有的）、`remove`、`move`（`FileSystemFileHandle.move()`，引擎不支持时复制再删）、`writer`（`createWritable()`）、`foldsCase`（用已有的名字判断大小写，不建任何文件）、`watch`（`FileSystemObserver`）。DOMException 到 errno 的表也在这里（OPFS 驱动共用）。`serveAccess`/`portAccess` 把同一接口搬过 MessagePort。
- `src/kernel/fs/localdir.ts`：驱动与写回句柄（见“写入”）。
- `src/kernel/fs/extfs.ts`：驱动声明 `shared` 后，树按需读、过期后访问时核对（见“缓存与外部修改”）；`foldsCase`、`fileMode`、`LocalDirs` 也在这里。
- 内核的配合：`Restart`（`src/shared/errno.ts`）——查找要先问存储时抛出，系统调用分派（`kernel.ts`）与服务调用（`worker.web.ts`、`LocalLink`）等它然后从头重跑这个调用；抛出点都在调用改动任何东西之前。`SuperBlock.execAll`（`vfs.ts` 的 `mayAccess`）。`close(2)` 等写回（`sys/fs.ts`）。

## 语义映射

File System API 没有符号链接、硬链接、权限位、属主，不能设修改时间。规则与 Linux 上挂一个 vfat/exfat 分区对照如下（本容器的内核没有编进 vfat、exfat，也没有 ext4 的 casefold，装 FUSE 实现又没有权限，所以 vfat 一列取自内核源码 `fs/fat/` 与文档；git 的行为在本容器的真实 Linux 上核对过，见表后）：

| 操作 | 本地目录（box 里） | Linux 的 vfat / exfat | 说明 |
| --- | --- | --- | --- |
| 模式位 | 文件 `0644`，目录 `0755`，属 root | 默认 `fmask`/`dmask` 取自 umask：一律 `0755`；udisks 挂 vfat 带 `showexec`：只有 `.exe`/`.com`/`.bat` 有执行位，其余 `0644` | 选 `0644`：用户已有的仓库多半是 `core.filemode=true`（Linux、macOS 上建的），全显示 `0755` 会让 git 把每个普通文件都报成模式变化，`git commit -a` 会改掉整个仓库的模式；`0644` 只影响本来就是 `100755` 的几个文件 |
| 执行 | 挂载上的任何普通文件都能执行，`access(X_OK)` 成功 | 要有执行位（默认都有） | 模式是编的，不拿它拦执行（`SuperBlock.execAll`），所以 `./build.sh`、`./configure` 照常跑。按 `st_mode` 自己判断的程序（BusyBox 的 `test -x`、bash 在 `PATH` 里找命令）看到的是不可执行 |
| `chmod`、`chown` | 成功、不改 | 表示不了的改动 `EPERM`，带 `quiet` 时成功不改；只改写权限位会设/清只读属性 | 同 `quiet`：tar、`cp -p` 不因此失败；`git init` 由此判定 `core.filemode=false` |
| `utimensat`（`touch -d`、`tar x`、`cp -p`） | 成功、不改；`mtime` 是磁盘上文件最后一次改变的时间（毫秒） | 能存 mtime（2 秒精度） | API 设不了时间。`touch 已有文件` 也不更新时间（见“限制”） |
| 符号链接、硬链接 | `EPERM` | `EPERM` | `git init` 判定 `core.symlinks=false`（仓库里的链接检出成写着目标的普通文件）；`node_modules` 放在磁盘上时 npm 建 `.bin` 链接失败，要 `--no-bin-links`，所以 `node_modules` 应当留在本地 |
| 设备、FIFO、套接字 | `EPERM` | `EPERM` | 普通文件可以 `mknod` |
| 宿主上的符号链接 | 看不到：不列出，按名字打开得 `ENOENT` | — | Chromium 实测（指向目录里、目录外、目录、不存在的都一样），所以 box 出不了所选目录 |
| 宿主上的 FIFO | 一个空的普通文件 | — | Chromium 实测 |
| 大小写 | 挂载时用已有的名字判断：从顶层起（最多看 200 项）找一个含字母的名字，换大小写再查；一个都没有（空目录）就等到第一个含字母的名字出现（box 建的或用户放进来的）再用它判断。从不为此建文件。Windows、macOS（默认的卷）上：查找不区分大小写、保留大小写，只改大小写的改名经一个临时名两步完成 | vfat、exfat：查找不区分大小写、保留大小写 | `git init` 由此判定 `core.ignorecase=true`。比较用 `normalize('NFC').toLowerCase()`（macOS 上同一名字的 NFC/NFD 两种写法也算一个） |
| 名字 | 含 `\`：`EINVAL`；超过 255 字节：`ENAMETOOLONG`；Chromium 拒绝的名字（`desktop.ini`、`*.lnk` 等）：`EINVAL`，磁盘上这些名字也不列出 | 含 `\ : * ? " < > \|` 的名字 `EINVAL` | |
| `rename` | 文件：`move()`；目录：Chromium 不能移目录，逐个建目录、移文件、删旧目录 | 原子 | 不是原子的：页面在目录改名中途关掉，磁盘上可能留下一半 |
| `RENAME_EXCHANGE`、`RENAME_WHITEOUT` | `EINVAL` | 同左 | |
| `statfs` | `f_type` 0x65735546（FUSE），容量与剩余 0 | 分区的真实数字 | API 不告诉磁盘有多大 |
| inode 号、链接数 | 每次挂载重新编号；文件 1 | 由簇号算出，重挂不变 | git 的索引在重新挂载后重新比对一次内容 |
| `inotify` | box 自己的改动；外面的改动在浏览器有 `FileSystemObserver` 时也报（创建、删除、修改） | 只报本机的改动 | 盒内的开发服务器（Vite 等）能看到用户在编辑器里的保存 |
| 只读挂载 | 写类操作 `EROFS` | 同左 | |
| `mmap` | 同外部存储：映射时读进来，`MAP_SHARED` 写回在 `msync`/`munmap` | — | |

在本容器的真实 Linux（ext4）上核对：一个 `core.filemode=true` 的仓库（5 个普通文件、一个 `100755` 的脚本），把所有文件改成 `0644` 后 `git status` 只报那个脚本，改成 `0755` 后报全部 5 个普通文件；`-c core.filemode=false` 时都不报。用户的仓库要是有可执行文件，在 box 里 `git config core.fileMode false` 一次（vfat、WSL 的 Windows 盘上 git 也是这样用的）。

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
- **缓存**：目录项（名字、类型）和文件的大小、修改时间缓存在内存里，查找、列目录、`stat` 不等存储。
- **核对**：浏览器有 `FileSystemObserver`（Chromium）时，缓存一直有效，直到它报告变化：报告“新增”“删除”时下一次访问重新列那个目录，报告“修改”时重新 `getFile()` 那个文件；box 自己的改动也会被报告回来，与缓存相符的（新增的已有、删除的已没有）直接忽略；它说“不知道哪里变了”时全部作废，说“出错、停了”时改为下面的定时核对。观察者报告的变化还会在约 50 ms 后在后台核对一遍，于是 `inotify` 也能报给 box 里的程序。没有观察者时缓存 1 秒，过期后访问时核对（目录：`entries()` 加每个文件的 `getFile()`；文件：`getFile()`）。
- **访问时核对怎么做到**：VFS 的查找是同步的，问存储是异步的。查找发现要问时抛 `Restart`，调用暂停，问完从头再跑一遍这个系统调用（`restarting()`，最多 64 次）；抛出点都在调用改动任何东西之前（路径解析、`getdents`、`stat`）。这一条由测试守着：只在测试里用的开关 `injectRestarts`（`extfs.ts`）让每个调用在它的每一个核对点都先被重跑一次；一组宽的负载（建目录、追加写、改名、`rm -rf`、执行挂载上的脚本并由它给父进程发信号、分几次读的目录、git 的建库、提交、`git mv`、切分支、带 `local` 的 `npm ci`）在开关开着时重跑两万多次，输出、磁盘上的结果、对磁盘的每类改动的次数都与不开时相同（`localdir.test.ts`）。开关只覆盖调用同步部分里的核对（全部查找都在那里，只有 `execve` 读完文件头之后找解释器那一步在 `await` 之后，而它在任何改动之前）。
- **打开文件时总拿新的快照**（close-to-open）；快照之后文件在外面变了，读快照会失败（`NotReadableError`），句柄重取再读，所以打开着的文件也读到新内容。
- **box 自己在改磁盘时不核对**：有排着队的改动时以 box 自己的看法为准，改完再核对；核对期间 box 改了树，这次结果丢掉。
- **外面删掉了 box 打开着的文件**：之后的读和写回得 `ENOENT`（Linux 上能继续读写那个已删除的文件）。

## 留在本地的子目录

`local` 列出的目录放在 box 的内存（一个 tmpfs）里：磁盘上已有的同名目录被遮住（box 里看到的是空的），磁盘上没有就在 box 里 `mkdir` 时建在内存里，不碰磁盘。

- 是另一个文件系统（`st_dev` 不同）：跨它改名 `EXDEV`；`rm -rf`、`rmdir` 后再 `mkdir`（`npm ci` 就这样）都行。
- 卸载即丢，也不进持久化：刷新页面（或重新挂载）后要重新 `npm ci`。用户磁盘上的 `node_modules`（宿主上 npm 装的，可能带宿主平台的原生模块）原样保留。
- 占多少内存：react-ts 模板（51 个包，1381 个文件）装完 `du` 是 41 MiB，就是内核 Worker 里多出的文件内容（tmpfs 把内容放在内存里）；大一些的项目（几百个包）是几百 MiB。
- 能不能放进 box 自己可持久化的那一层（没做，估计）：最省事的是让 `local` 的目录由 box 自己文件系统里的一个目录承担（例如 `/var/lib/h5box/local/<嵌入方给的键>/node_modules`，放在持久化的根下面），挂载时接上去，持久化已经会存它：约半天到一天（`LocalDirs` 改为指向一个已有目录、键由嵌入方给、重载后接回、Node 与浏览器重载的测试）。代价是每次同步把几十上百 MiB 写进 IndexedDB。
- 为什么要它：`node_modules` 动辄上万个小文件，每个文件写回一次 `createWritable` 约 2 ms；npm 还要建 `.bin` 符号链接（磁盘上 `EPERM`）。实测见下。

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
| 建 1000 个小文件（shell 循环）、`ls`、删 | 5.5–5.7 s（每个约 5.5 ms：查、建、打开、写回各一次以上的调用；缓存文件句柄之前 6.7 s） | |
| git：init、add、commit、status、log（2 个文件） | 1.6 s | |
| git，300 个文件：建 / `add` / `commit` / `status` / 再 `status` | 1518–1725 / 2929–2973 / 186–225 / 71–97 / 85–113 ms | 59–77 / 136–144 / 79–97 / 49 / 38–52 ms |
| `npm ci`（react-ts 模板，51 个包，1381 个文件，41 MiB，离线缓存） | `node_modules` 留在 box：2.5–3.0 s；放在目录上（`--no-bin-links`）：10.3–11.5 s | |
| `grep -rl` 过 `node_modules/vite/dist` | 留在 box：59–80 ms；在目录上：116–136 ms | |
| frame 模式（页面代做文件操作）：git init、add、commit | 633–730 ms | |

Node 里（假句柄在本机 ext4 上，`localdir.test.ts`）：共用用例 360–1800 ms，`npm ci` 留在内存 3.5 s、放在目录上 6.4 s。

要点：`git status`、读代码、`grep` 都快（读走缓存和快照）；慢在大量建小文件（每个约 5–6 ms，其中 `createWritable` 与关闭约 2.3 ms），所以 `node_modules`、`target/`、`build/` 之类该留在本地；`git add` 大量文件、`git checkout` 切大分支要等几秒。

## 隔离模式（box 在专用源的 iframe 里）

Chromium 153 实测：

- 目录句柄 `postMessage` 给跨源的 iframe：发送方不报错，接收方只收到 `messageerror`（句柄带着源，不能到另一个源去）。传给同源的 Worker 可以。
- 跨源子 frame 里调 `showDirectoryPicker()`：`SecurityError`（“Cross origin sub frames aren't allowed to show a file picker”）；box 的 frame 本来也是隐藏的，用户拖不到它上面。
- `File`（`getFile()` 的快照，Blob）可以跨源传，frame 里能读。

所以 frame 模式下句柄留在嵌入页面：`box.mount()` 在页面里建 `DirAccess`（权限检查也在页面），开一个 MessageChannel，页面一端由 `serveAccess` 执行文件操作，另一端随挂载调用转给 frame 里的内核。frame 只能发名字数组（每个名字都校验：非空，不是 `.`、`..`，不含 `/`、`\`、NUL）和数据；读文件时页面把快照 `File` 传过去，frame 自己按块读，不用每次往返。代价是每次元数据操作多一次跨进程消息，且依赖页面主线程（页面忙时文件操作跟着等）。frame 页面关掉（嵌入页面也就关了）时，没完成的操作不会结束，同 frame 崩溃时的其他调用。

非 frame 模式下句柄直接克隆给内核 Worker，文件操作不经页面主线程。注意：同源的 JavaScript 可执行文件（默认关闭）能读这个源的 IndexedDB，如果页面把句柄存在那里，它们也拿得到（同“隔离的源”里说的同源风险）。

## 各浏览器

- **Chromium**（桌面版 86 起有目录选择器；`FileSystemObserver` 在 153 里有）：选择器、拖进来的文件夹、观察者，全部可用。e2e 在 Playwright 的 Chromium 里跑：选择器被 Playwright 拦下（`AbortError`），无头模式申请写权限总被拒，所以读写用 OPFS 目录句柄走同一套异步接口；真实本地目录用 DevTools 协议模拟拖放（`Input.dispatchDragEvent` 带 `files`）拿到只读句柄，验证读、只读、外面改了 box 里可见。
- **Firefox、WebKit/Safari**：没有 `showDirectoryPicker()`，拖放也不给目录句柄，**挂不了用户磁盘上的目录**。只能挂 OPFS 的目录句柄（与 `{ type: 'opfs' }` 不同的是走异步接口、按需读、不加 Web Lock），要求引擎有 `createWritable()`（Firefox 111 起；WebKit 较新的版本才有，待复验）；没有 `FileSystemObserver`，外部改动 1 秒内可见。这两个浏览器里的“本地项目”只能是：用户选文件（`<input type=file webkitdirectory>`，只读，`{ type: 'files' }`）或把项目放进 OPFS。本容器只有 Chromium，Firefox、WebKit 的结果由主会话复验。
- WebKit 的 OPFS 按同步访问句柄的容量计配额（`architecture.md` 缺口 12）；这个驱动只用 `createWritable()`，可能正好绕开，没验证。

## 安全边界

- box 能碰到的只有用户选的那个目录及其下：路径是名字数组，从所选句柄一级级 `getDirectoryHandle`/`getFileHandle` 下去，API 不接受 `..`、`/`；宿主上的符号链接在 API 里看不到，跟不出去。frame 模式下页面再校验一遍 frame 发来的每个名字。
- 权限由用户在浏览器里给（选择器、权限提示），box 只能用、不能要；用户在地址栏收回权限后，box 的操作得 `EACCES`，不会卡住（假句柄上验证：收回写权限后写得 `EACCES`、读照常，收回全部后读写都 `EACCES`，命令几秒内结束；无头 Chromium 里没有写权限的真实目录上 `createWritable()` 立即以 `NotAllowedError` 失败，没有等待）。
- box 里是 root，能读写、删除这个目录里的一切（包括 `.git`）。要防 agent 误删，挂只读，或者让它在副本上干。
- box 不往目录里写用户没要求的东西：删除打开着的文件不用回收站（留在内存里），判断大小写不建探测文件。会短暂出现在用户目录里的只有这些中间产物：
  - `<名字>.crswap`：Chromium 写回一个文件时的交换文件（`createWritable()` 到 `close()` 之间）。用户在写回的那几毫秒里看得到；大文件的 writer 一直开着时（攒满 8 MiB 之后，到关闭为止）一直看得到；浏览器在写回中途崩溃时可能残留（是 Chromium 的文件，box 不认也不删）。box 的列表里滤掉了它。
  - `.h5box-<8 个字母数字>`：只在大小写不敏感的盘上、只改大小写的改名（`mv readme README`）时，两步改名之间的临时名，几毫秒；页面在两步之间关掉会留下它（内容完整，改回原名即可）。
  - 目录改名逐个文件进行（Chromium 不能移目录）：改名期间新旧两个目录同时可见，页面中途关掉会各留一半。

## 限制

- 外面同时改同一个文件：后写回的整文件覆盖先写回的；没有锁（不加 Web Lock：用户的编辑器本来就在改）。
- 没有观察者时，外部改动最多 1 秒后、在下一次访问时才可见；box 正在大量写磁盘时外部改动要等它写完。
- `touch 已有文件` 不更新修改时间（`utimensat` 成功不改），依赖 `touch` 触发重建的 `make` 要改用真的改写。
- 建大量小文件慢（每个约 5–6 ms），追加写大文件每次关闭都复制整个文件。
- 读目录时边读边删会跳过项（`rm -r` 一个几百项的目录删不干净）：内存文件系统也一样，是 `src/kernel/fs/file.ts` 里 `getdents` 的位置语义，另一条线在修；测试里暂用 `rm dir/*`。
- 容量（`df`）显示 0；inode 号每次挂载都变；磁盘上的目录与 box 的 `/proc/mounts` 里的 `directory:<名字>` 只有名字，没有完整路径（API 不给）。
- 磁盘上的写入在本容器里只在 OPFS 句柄上量过数字；真实磁盘（Windows、macOS 的大小写不敏感卷，`.crswap` 的去留，`move()` 是否支持本地文件，在看不见的符号链接的名字上新建文件）没测，假句柄按 Chromium 的行为（实测的，及源码里 `LocalFileUtil` 对符号链接一律答“不存在”）模拟了大小写折叠、没有 `move()` 时的复制、不在符号链接处建文件。
- 仓库里的符号链接看不见（见“用法”下的注意）。

## 测试

- `tests/unit/localdir.test.ts`（Node，假句柄）：区段表对照字节数组的随机测试；写回（新文件不复制、追加才复制、两个描述符互见、大文件一个 writer、读已交出的数据先写回、截短再加长读出零）；按需读与过期核对、观察者与 inotify、写的时候保持自己的看法；链接、FIFO、名字；目录逐个移动；大小写折叠，用已有的名字（深处的、box 后来建的）判断而不建文件；删除打开着的文件留在内存（上限、`EBUSY`、`ENOSPC`，磁盘上不留东西）；`local` 子目录；权限（挂载要、收回后 `EACCES`）；经 MessagePort（含越界路径被拒）。
- `tests/integration/localdir.test.ts`（Node，启动 box）：共用用例（`localdir-cases.ts`：读写改名删除、模式与链接、1000 个文件、`grep -r`、git）；外面改了 box 里看得到（1 秒后、有观察者时立刻）；git 看到用户的编辑、宿主的 git 认 box 写的仓库（`git fsck`）；大小写折叠时 `core.ignorecase=true`；收回权限 `EACCES` 不卡；`npm ci`（离线缓存，`node_modules` 在内存与在目录上，量内存）；`Restart` 故障注入下的宽负载；仓库里的符号链接（skip-worktree 之后 `git add -A` 不记删除、宿主上链接原样、不在链接处建文件）。
- `tests/e2e/steps/76-localdir.mjs`（Chromium）：同一组共用用例跑在 OPFS 目录句柄上；页面从外面改、box 写的页面读得到；git 300 个文件对照内存；`npm ci` 对照；拖进来的真实目录只读挂载、宿主上改了 box 里看得到；frame 模式经页面代理；卸载。
