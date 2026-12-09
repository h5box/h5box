# 本地目录：把用户电脑上的项目目录读写地挂进 box

> 现状：外部存储（[architecture.md](architecture.md)“外部存储：大文件挂进 box”）的 `shared` 驱动，走 File System API 异步接口，把用户选定或拖入页面的目录（或嵌入方自写的 `DirHandleLike`）就地读写地挂进 box；box 仅能触及该目录。核心实现在 [`src/shared/dir-access.ts`](../src/shared/dir-access.ts)、[`src/kernel/fs/localdir.ts`](../src/kernel/fs/localdir.ts)、[`src/kernel/fs/extfs.ts`](../src/kernel/fs/extfs.ts) 与 [`src/api/git-overlay.ts`](../src/api/git-overlay.ts)。精简 box 亦支持挂载目录句柄（两种 box 对句柄的差别见下文“自己写的目录句柄”，精简 box 完整语义对照见 [lite.md](lite.md)“挂载目录：`box.mount`、`box.unmount`”）。

**挂载与卸载易踩约束**：
- **权限不自动弹窗**：挂载时若句柄提供 `queryPermission()` 则查一次（只读查 `'read'`，读写查 `'readwrite'`），返回非 `'granted'` 即以 `EACCES` 失败，box 绝不弹权限提示；**无此方法（如自写句柄、Firefox/WebKit OPFS 句柄）或其抛错时按 `'granted'` 放行**。拖入的目录句柄默认只有读权限、IndexedDB 取回的旧句柄会退回 `'prompt'`，须由嵌入方在用户手势里先调 `requestPermission()`。
- **按需计数与选项位置**：`box.mount(path, { type: 'directory', handle, local?, localVolume? }, { readOnly?, git?, writable? })` 返回的 `MountInfo`（含 `writable: 'always' | 'granted' | 'never'`）只统计顶层条目（其余按需读）。
- **`box.unmount()` 与盒内 `umount` 的差别**：`box.unmount(path)` 会先停 git 索引跟随并等在途重读结束、落盘 `localVolume`、清掉该挂载的全部 `grants`，并等到全部排队写回完成（`ExtFs.closed`）才返回；盒内 `umount(2)` 同步返回（不等写回完成，也不触发 `unmountStorage` 的 `localVolume` 落盘与 `grants.clear()`），但底层 `ExtFs.release()` 仍会等活跃文件与写队列结束才释放驱动。
- **Node 入口**：`mount(kernel, path, { type: 'directory', handle })`（[`src/node/index.ts`](../src/node/index.ts)）与 `bootH5Box()` 的 `box.mount` 直接把任意 `DirHandleLike` 原样交给同线程内核（`LocalLink.local`，不走端口）；挂载真实宿主目录用 `{ type: 'host' }`。

## 语义映射

File System API 不提供符号链接、硬链接、权限位、属主，也不能设修改时间，语义对照 Linux 的 vfat/exfat（`quiet`）：

- **为什么普通文件显示 `0644` 而非 `0755`**：OPFS、宿主目录、Blob 挂载无覆盖层，统一显示 `0755`（满足 npm `isexe` 等按模式判断的程序，新库由 git 判 `core.filemode=false`）。本地目录多为宿主已有检出（Linux/macOS 上通常 `core.filemode=true`），真实 Linux（ext4）核对显示全 `0755` 会让 `git status` 把所有普通文件报成模式变更，而全 `0644` 仅影响 `100755` 脚本、再由内存覆盖层补回；**不建议改用户的 `.git/config` 设 `core.fileMode` 或 `core.symlinks`**，否则会破坏宿主 git。
- **可执行不看模式位（`SuperBlock.execAll`）**：挂载上任何普通文件都可直接执行且 `access(X_OK)` 成功，避免 `./build.sh` 因 `0644` 被拦；**暗坑**：自己读 `st_mode` 判断的程序（如 BusyBox `test -x`、bash 在 `PATH` 里搜命令）仍会看到不可执行。
- **固定属性与时间戳（`fixedAttrs`）**：`chmod` 只把执行位记进内存覆盖层，其余位与 `chown`/`utimensat` 静默成功不落盘（避免 `tar`/`cp -p` 失败；`git init` 因执行位可变而判 `core.filemode=true`）；**`touch` 已有文件不更新 `mtime`**。
- **宿主符号链接与 FIFO（Chromium 实测）**：宿主上的符号链接对 API 完全不可见（不列出、打开得 `ENOENT`、不会在同名处建文件；Chromium `LocalFileUtil` 对链接一律答“不存在”，从而天然阻止逃出所选目录），git 仓库跟踪的链接由覆盖层从索引补回；宿主上的 FIFO 表现为空普通文件。
- **不建探测文件的大小写折叠**：挂载时自顶层起广度优先看至多 200 项，取首个含字母且大小写互换后等长（跳过 `ß`/`SS` 与 `.crswap`）的名字反查另一大小写；空目录或无字母名字时延后到首个此类名字出现再判（`learnCase`）。Windows/macOS 默认卷查找不区分大小写、保留原拼写，比较用 `normalize('NFC').toLowerCase()`（统一 macOS NFC/NFD）；只改大小写的 `rename` 经临时名 `.h5box-<8 位字母数字>` 两步完成；`git init` 据此设 `core.ignorecase=true`。
- **名字、链接、目录改名与元数据**：含 `\`、非合法 UTF-8 原始字节（不改写名字）、根下保留名 `.h5box-trash`、Chromium 拒绝的名字（`desktop.ini`、`*.lnk` 等，磁盘上亦不列出）→ `EINVAL`；超 255 字节 → `ENAMETOOLONG`；硬链接 → `EPERM`（跨挂载 `EXDEV`）；`mknod` 仅允许普通文件，设备/FIFO/套接字 → `EPERM`；`RENAME_EXCHANGE`/`RENAME_WHITEOUT` → `EINVAL`。Chromium 不能移目录，目录 `rename` 逐级建新目录、移文件、自深而浅删旧目录，**非原子**。`statfs` 报 FUSE 魔数 `0x65735546`、容量与剩余均为 `0`；每次挂载 inode 重编号（重挂后 git 会重比内容）；`mmap` 映射时读入，`MAP_SHARED` 在 `msync`/`munmap` 写回。

## 覆盖层（执行位与符号链接）

每个本地目录挂载在内存里独享一张覆盖层表，从不写盘（`ExtFs.seed`、`ExtLink`、`ExtFile.setExec`）：

- **来源与优先级**：包括 box 内 `chmod` 执行位、带执行位 `create`（git 检出 `100755`）、`symlink()`，以及从 git 索引播种的 `100755` 与 `120000`。符号链接支持 `lstat`/`readlink`/跟随/`unlink`/`rename`（内存中移动，若覆盖磁盘文件则删磁盘原文件）、随所在目录移动；**磁盘上出现同名真实文件或目录时以磁盘为准、去掉表项**。
- **从 git 索引播种（[`src/api/git-overlay.ts`](../src/api/git-overlay.ts)）**：挂载根有 `.git` 且未传 `{ git: false }` 时，`box.mount()` 调盒内 `git ls-files -s -z` 与 `cat-file --batch`（带 `GIT_OPTIONAL_LOCKS=0`，不写索引；Node 2 链接+1 脚本约 240 ms，Chromium 67 ms），未读目录的表项暂存至首读时套用。有 `FileSystemObserver` 时，外部改 `.git/index` 触发 `outside-change` 事件、防抖 100 ms 后自动重播；无观察者须手动调 `box.readGitIndex(path)`。重播只替换上次播种项，保留 box 自己 `chmod`/`ln -s` 的条目；`box.unmount()` 先停跟随并等在途重读结束，否则重读进程会令卸载报 `EBUSY`。
- **宿主视图差异与卸载即丢**：box 提交的新链接与新执行位不会落盘，宿主 `git status` 会报 `D newlink` 与 `M new.sh`（`100755` → `100644`），宿主用 `git checkout -- <文件>` 即可补齐；未提交的覆盖层项卸载即失。

## 句柄报的错

`src/shared/dir-access.ts` 的 `ERRNO` 换算表与 `fsError()`（本地目录、OPFS、精简 box 共用）将 DOMException 按名译为 errno 并原样传给系统调用与 `H5BoxError.code`，不吞成 `EIO`。易踩规则：

- **`NoModificationAllowedError` 按根句柄出身分流**（挂载时用 `browserHandle(root)` 判一次，整棵树沿用）：
  - **浏览器原生句柄**（本 realm `FileSystemHandle` 实例）→ **`EBUSY`**：仅锁冲突触发（规范为 `createWritable()` 共享锁、`createSyncAccessHandle()` 独占锁；**Chromium 153 实测 `removeEntry()`［含 `recursive`］、`move()`、`remove()` 遇开着同步访问句柄或写入器的文件也抛此错**，`getFile()` 不受影响）。
  - **嵌入方自写句柄**（`!browserHandle`）→ **`EROFS`**：按 DOM 语义表示不可改（如读写 `~` 下只读子树 `~/skills`）。
  - **包装器与跨 realm 坑**：用普通对象包装浏览器句柄时按自写句柄算，若把底层的锁冲突原样抛出会被译成 `EROFS`；要返回 `EBUSY` 须改抛 `InvalidStateError`（两类句柄均为 `EBUSY`）。来自同源另一 realm（如另一 frame）的原生句柄 `instanceof` 不认，同样按自写句柄算。
- **其他引擎与恢复约定**：WebKit 锁冲突报 `InvalidStateError` → `EBUSY`；Firefox 超配额报 `NS_ERROR_FILE_NO_DEVICE_SPACE` → `ENOSPC`；自写句柄 `TimeoutError` → `ETIMEDOUT`；Linux Chromium 非 UTF-8 区域调用前即拦报 `EILSEQ`（见[各浏览器](#各浏览器)）。列目录途中文件消失（`NotFoundError`）跳过；`move()` 未实现或抛 `NotSupportedError`/`TypeError`/`InvalidModificationError` 时自动退回 `getFile()` + `createWritable()` 复制再删；读快照遇 `NotReadableError` 或 `NotFoundError`（`snapshotUnreadable`）重取快照最多 3 次（见“缓存与外部修改”）。

## 自己写的目录句柄

`box.mount(path, { type: 'directory', handle })` 接受实现 `DirHandleLike` / `FileHandleLike` / `WritableLike`（`src/shared/dir-access.ts`，从 `h5box` 导出）的任意对象，完整 box、精简 box 与 frame 模式均可用。

- **路由与收尾**：非 frame 完整 box 把浏览器原生句柄克隆进内核 Worker 直连；frame 模式、精简 box 与自写句柄一律留在嵌入页面，经 `MessagePort` 由 `serveAccess`/`portAccess` 代做（每次操作多一次主线程往返且受页面忙闲影响；经端口返回的 `Blob`/`File` 由 `src/shared/handoff.ts` 重包，原因见 [architecture.md](architecture.md)“浏览器差异”缺口 18）。`WorkerLink.call` 遇不可克隆参数以 `H5BoxError`（`EINVAL` 附 `DataCloneError`）拒绝，不再挂死。卸载时内核先关端口，页面侧 `access.close()` 走句柄端口可能略晚于 `unmount()` 返回（但返回后不会再调句柄）；挂载被拒或 `onFailure` 时当即释放；浏览器里 `box.shutdown()` 仅等 `SHUTDOWN_GRACE_MS`（300 ms；挂卷时先等内核卷提交应答、至多 10 s，但内核 `stop()` 同步触发进程关闭、不等 `ExtFs.closed`）即终结 Worker 并释放页面代做句柄，**不保证慢速进程退出写回全部落盘**（需确保全部落盘应先调 `box.unmount()`）。
- **方法调用与易踩契约**（两种 box 均经 `src/shared/dir-access.ts` 的 `handleAccess()`）：
  - **根校验与可选方法**：挂载时核对 `root.kind === 'directory'` 与 `getFileHandle`（否则 `ENOTDIR`），`root.name` 用作 `/proc/mounts` 的 `directory:<名字>`；`queryPermission({ mode })` 可选（缺省或抛错按 `'granted'` 放行）；`getMetadata()`、`move(dir, name)`（未实现或抛三类错误时退回 `getFile()` + `createWritable()` 复制再删）、`isSameEntry()`/`resolve()`（跨挂载重叠检测，见“同一个目录挂在两处”）均可选。
  - **按路径缓存与 `TypeMismatchError` 依赖**：`getDirectoryHandle()` 与 `getFileHandle()` 按路径缓存，仅在删/移（`forget`）、调用失败或卸载（`close()`）时清除（外部重建同名文件时旧句柄须仍能访问该路径或抛错触发重取）；`stat`、建文件/目录前判存在（`exists`）与大小写探测（`foldsCase`）均依赖 **`getFileHandle()` 对同名目录抛 `TypeMismatchError`**（不存在抛 `NotFoundError`）。
  - **`entries()`、`getFile()`、`createWritable()` 与 `removeEntry()`**：`entries()` 给出的文件句柄其 `h.name` 必须与项名一致（列表记录的是 `h.name` 而非元组键）；`getFile()` 须返回真正的 `File`（或无 `lastModified` 的 `Blob`），普通带方法对象过端口克隆失败报 `EIO`（`DataCloneError`），`lastModified` 须与 `getMetadata()` 一致。完整 box 首次打开即 `getFile()`（哪怕仅 `head -c1` 或读 `#!`），精简 box 每次读整文件（≤ 64 MiB）；自写句柄若给内存副本，外部改写不会使旧快照抛 `NotReadableError`，须等 1 s 核对或 `box.invalidate()`。写入经 `createWritable({ keepExistingData })`（`write({ type: 'write', position, data: Uint8Array })`、`truncate(size)`、`close()`，出错调 `abort()`）；`removeEntry(name, { recursive })` 上**精简 box `rm -r` 单次传 `recursive: true` 删整棵，完整 box 逐项删（`recursive: false`）**。
  - **并发与绝不设超时**：列目录并发上限 256 个 `getMetadata()`/`getFile()`；完整 box 经 `ExtFs.run` 按序串行提交同一挂载的树改动与首次列表（核对不排队），精简 box 与页面代理不排队。h5box 对句柄调用**一概不设超时**（frame 探活只问内核 Worker，不看句柄），以支持需用户确认的慢句柄；命令超时（精简 box 默认 10 min）只结束命令、不取消在途句柄调用（结果丢弃），等候期间完整 box 同一挂载后续改动/首列跟着等、挂死句柄会令 `unmount()` 一直等待或报 `EBUSY`。
  - `FileSystemObserver` 仅观察浏览器原生句柄；自写句柄的外部变化须靠 1 s 核对或 `box.invalidate()`。
- **完整 box 与精简 box 对句柄的差别**：完整 box 按块读、每打开文件共用一个写回句柄（见“写入”）、支持大小写折叠、执行位/符号链接覆盖层、`local` 子目录、inotify 与 `FileSystemObserver`，`rm -r` 逐项删；精简 box 每次整文件读写（单文件 ≤ 64 MiB，再大 `EFBIG`；`>>` 用 `keepExistingData` 仅传追加段）、模式一律 `0755`、不折叠大小写、无符号链接/覆盖层/inotify/观察者、`rm -r` 单次 `recursive: true`。两者共用 `handleAccess()`、错误换算、`getMetadata()`、1 s 缓存与 `box.invalidate()`（完整语义对照表见 [lite.md](lite.md)“挂载目录：`box.mount`、`box.unmount`”）。

### 可选的 `getMetadata()`

非 File System API 标准方法：`FileHandleLike.getMetadata?(): Promise<{ size: number; lastModified: number }>`，供 `getFile()` 等价下载的远程句柄在列目录与 `stat` 时免读内容。

- **形状校验与回退**：`size` 须为非负安全整数、`lastModified` 须为有限 `number`（`Date`/字符串/`bigint`/`NaN`/`Infinity`/`null` 均不算）；不合规时不报错，本次退回 `getFile()`。
- **原生句柄绝不调用**：`browserHandle(h)` 为真时一律用 `getFile()`，避免将来浏览器新增同名异义方法。
- **抛错不回退 `getFile()`**：视同该文件错误按 `fsError()` 译为 errno（`NotFoundError` 跳过或返回不存在，其余错直接令本次 `list`/`stat` 失败），避免后端故障时白多一次下载。

## 写入

File System API 无原地随机写：`createWritable()` 写旁路交换文件（Chromium `<名字>.crswap`），`close()` 时原子替换；`keepExistingData: true` 会先整份复制原文件。

- **共享写回句柄与刷盘时机**：每个打开文件在全 box 共用一个 `WriteBack` 句柄，写入按合并区段叠在 `getFile()` 快照上，所有 fd/进程立即可见。写回触发点：最后一次 `close`（`close(2)` 同步等待写回并返回其错误，像 NFS，确保 git `lock → close → rename` 顺序与宿主编辑器即时可见；进程退出关闭的在后台写回，错记 `dmesg`）、`fsync`、`rename` 前、`box.getFile()`，以及单文件缓满 **8 MiB** 或单挂载缓满 **64 MiB**（交给长开 writer 使顺序写大文件最多复制原内容一次；若读到已交出未关的数据则先关 writer 落盘再读）；`unlink`（或改名覆盖）打开着的文件走 `WriteBack.detach()`，**仅当已开着超 8 MiB 长开 writer 时先 `finish()` 落盘再读回**，否则直接把快照读入内存并删磁盘文件，不做多余写回。
- **代价与暗坑**：
  - 新文件或 `O_TRUNC` 整覆盖走 `keepExistingData: false`（不复制）；追加、改中间、`ftruncate` 扩长走 `keepExistingData: true`，每次写回复制整文件。
  - **`O_TRUNC` 打开未打开着的已有文件**：先单独写回一次空文件再打开（多一次 `createWritable`）。
  - 盒内外并发写同一文件：各自整文件替换，后 `close` 覆盖先 `close`；盒内有未写回数据时盒内视图优先。写回失败则丢弃未落盘数据、回到磁盘状态（同 Linux）。
  - **删打开着的文件（或改名盖住）**：磁盘立即删掉（不在用户目录建 `.h5box-trash`），剩余快照读进内存继续服务已开 fd 至最后一次关闭；**上限 64 MiB**，超过时删除/盖住报 `EBUSY`，脱盘后写超 64 MiB 报 `ENOSPC`（与 Linux 不同）。

## 缓存与外部修改

- **按需读与内存占用**：挂载只读顶层，子目录首访时才列；缓存挂载期不淘汰。5 万文件树（500 目录 × 100 文件）：挂载 5 ms、堆 +0.3 MiB；`find` 扫全树 1.8 s、堆 +17.7 MiB（约 370 B/项）。
- **核对与观察者**：有 `FileSystemObserver`（Chromium）时缓存持续有效至收到报告：与缓存相符的自身改动忽略，**但已有文件报 `appeared` 仍重取 `getFile()`**（接住 `index.lock` 改名覆盖 `index`）；列表途中收到的报告延后至 `heardLater` 对照；报 `unknown` 全作废、`errored` 退回 1 s 定时核对；收到变化约 50 ms 后后台核对以驱动 `inotify`。无观察者时缓存 `RECHECK_MS = 1000` ms，过期后访问时核对。盒内有排队改动时暂停核对（以盒内看法为准），核对期间若盒内改树（`epoch` 变化）则丢弃该次核对结果并保留待查标记。打开文件恒取新快照（close-to-open）；外面删掉盒内打开着的文件，后续读写报 `ENOENT`（异于 Linux）。
- **目录被换掉**：Chromium 153 实测 `mv docs .swap; mv next docs; mv .swap next` 仅报告目录自身 `moved`，子项零报告。因此已读目录收到 `appeared` 时递归作废其下已读子树并标记已开文件重取快照（有 inotify 监视者约 50 ms 后台核对）。盒内自己 `mkdir`/逐级移目录也会回声 `appeared`，靠 `ExtDir.made` 抵消一次（单测 300 目录 + 600 文件：额外列目录 0 次，无此抵消多出 301–304 次）。无观察者与精简 box 按路径各自 1 s 过期，天然可见换掉的目录。
- **任意入口发现外部修改**：不论列目录、观察者核对还是文件 `open`/`close` 先看到大小/时间变化，均统一经 `ExtFs.saw()` 按外部修改处理（更新属性、发 `IN_MODIFY` 与 `outside-change` 触发 git 索引重读），仅首次见自建文件与 `ExtFile.boxWrote` 除外——防盒内 `git status` 先于核对打开 `.git/index` 把宿主切分支悄悄吞掉。
- **并发整文件替换重取快照**：Chromium 153 实测别处 `createWritable().close()` 替换文件瞬间读快照报 **`NotFoundError`**（而非 `NotReadableError`）：8 s 内页面重写 OPFS 文件约 2500 次同时盒内连读，改前完整 box ~5000 次读报 443–474 次 `ENOENT`、精简 box ~5500 次读报 481–520 次 `EIO`；`snapshotUnreadable` 对两种错重取至多 3 次后，三轮 18,660（完整）/ 14,887（精简）次读均为 0 错（真删掉则败在重取 `getFile()` 得 `ENOENT`）。
- **异步查找 `Restart` 契约**：同步 VFS 查找需问存储时抛 `Restart`（必须在任何状态改动之前），由 `restarting()` 最多重跑 64 次（仅 `execve` 读文件头后查 `#!` 与 arm64 解释器在 `await` 后，亦在不可回头点之前）。测试开关 `injectRestarts` 在 `tests/integration/localdir.test.ts` 宽负载（2 万+ 次重跑）与共用用例（约 1.5 万次重跑）下验得输出与磁盘逐条改动完全一致（仅除外 git racy-index 随时间偶尔多写一次 `.git/index`，无注入亦在 127 与 129 次间波动）。
- **`box.invalidate(path, { recursive })`**：只在内存做标记（0 次句柄调用），保证返回后新发起的访问重查存储（完整 box 仍以排队改动与未写回文件为准）；有 inotify 监视的目录约 50 ms 后后台核对。路径按挂载表规范化、不跟随符号链接；不存在的路径作废最近已读祖先；非目录挂载与 `local` 子目录为无操作；`recursive` 涵盖嵌套目录挂载（核对 `mountedStorageAt` 未被顶替）。单测 50 与 2000 文件对照：`invalidate('/skills', { recursive: true })` 后 `cat /skills/a/SKILL.md` 均只列 3 级目录、与总文件数无关。

## 留在本地的子目录

`local` 命中的子目录留在 box 内存（独立 tmpfs），遮住磁盘同名目录、绝不碰盘：

- **规则**：`"a/b"`（从挂载根起）与 `"**/name"`（任意深度同名），前加 `!` 排除，与顺序无关（有一条命中且无排除命中才留内存）；仅含排除、`"!"`、`"!**"`、含 `..` 报 `EINVAL`；规则只作用于磁盘目录，内存目录内部不再拆分。跨此边界改名报 `EXDEV`；卸载退还 `fsBytes`/`fsFiles`。快照导出/恢复见 [snapshots.md](snapshots.md)“`local` 子目录”，持久落卷见 [volumes.md](volumes.md)“目录挂载的 local 子目录（`localVolume`）”。
- **被遮住目录的暗坑**：磁盘上的被遮目录永不读不删；盒内删掉遮住磁盘同名目录的 `local` 目录后，磁盘上那份仍在，**下一次核对（或 `invalidate`）时该位置会重新变成一个空的内存目录**（同挂载时）；且其上级目录在磁盘上仍非空，故盒内 `rmdir`/`rm -rf` 或改名覆盖上级目录均得 `ENOTEMPTY`，移动含被遮目录的上级得 `EXDEV`（驱动逐项移，移不走未读的隐藏目录，同 overlayfs）。
- **为什么要它与内存用量**：`node_modules` 等含大量小文件（每文件 `createWritable` 约 2 ms）且 `.bin` 链接落盘只在覆盖层。react-ts 模板（51 包、1381 文件）`du` 41 MiB，Node 内核 GC 后占约 57 MiB ArrayBuffer + <1 MiB 堆（卸载释放）；配 `localVolume` 时 `fsBytes` 仅计已读入内存部分。

## 写要授予：只有被授予的那条命令能改

`box.mount(path, source, { writable: 'granted' })` 让只有被嵌入方显式带 `writable: [挂载点]` 的那条命令可改该挂载，结束即收回，残留后台进程再也写不进；读始终放行。选项与 `readOnly: true` 或 Blob `files` 互斥（`EINVAL`），支持本地目录、OPFS、自写句柄与 Node 宿主目录；`/proc/mounts` 仍显示 `rw`。`local` 子目录属独立 tmpfs，不受授予管辖。

- **授予范围与防顶替**：按挂载点整挂载授予（无子目录粒度；非外部存储挂载点 → `EINVAL`；`'always'` 挂载 → 无操作；命令启动后新挂/重挂不在授予里；内核经 `mountedStorageAt` 核对当前仍在原挂载点的确是原 `Mount`，防盒内 `mount --bind`/`--move` 顶替转移授予）。授予绑定到命令组（含 `setsid`/双重 fork/被 1 号进程收养/`nohup` 后代；`startCommand`/`sh.run` 另覆盖命令期间的会话 shell 自身 `childGroup` 以支持内建与重定向）。**每次系统调用按当下调用者判，不看 fd 开自谁**（如 `exec 3>/mnt/c` 留下的 fd 在下条无授予命令里写得 `EROFS`，再下条有授予命令里可写）。
- **三步收回（在 `exec`/`run`/`endCommand` Promise 落定前完成）**：① 写回该组进程的共享可写映射变动（此时仍有授予）→ ② 撤掉授予（从此所有写操作、已开 fd 写入/截短/`msync` 均报 `EROFS`，`munmap`/退出丢弃脏页，驱动收不到任何改动）→ ③ 排空该挂载写队列并调 `ExtFs.writeBack()` 把全部已开文件的未写回数据落盘（按挂载扫，也会提前刷回同时持授予的其他命令或会话壳开着的文件，不影响其继续写）。写回失败不吞，列进 `writeBackErrors`（`ExecResult`/`ExitStatus`/`ShellResult`/`endCommand`，agent bash 工具置 `isError: true`）。会话把命令交给 shell 前出错时立即调 `endCommand()` 收回，防先前 `trap` 滥用。
- **安全边界与豁免（易踩坑）**：
  - **管的是“何时能写”，不保证写入内容字面合规**：盒内是 root，先前无授予命令可改会话 shell 状态（别名/函数/`PATH`/`trap`）、`/usr/bin`、git 钩子与配置或 `node_modules/.bin`。要更紧须先审 `git diff`、用新 `box.exec` 跑带授予命令，或在副本上干。
  - **嵌入方自身 API 不受限**：`box.writeFile`/`remove`/`rename` 与 agent `kit.files` 走嵌入方通道不受授予拦（若要模型改动全经确认，切勿无确认暴露 `kit.files`）。
  - **外壳 UI 与辅助进程无授予**：桌面/文件窗口 `files`、默认启动器与显示拖入均用 `pageCred()`（`grantless`），对要授予挂载报 `EROFS`；内核/API 辅助进程（`readGitIndex` 带 `GIT_OPTIONAL_LOCKS=0` 的 git、`tlsproxy`）无授予且零写入；不带 `writable` 的交互终端只读，无“长期授予”接口。卸载会清空该 `SuperBlock` 全部授予（含盒内 bind 挂载）。
- **与快照回滚的交互**：快照不含外部挂载，但默认回滚（`processes: 'kill'`）会结束带授予命令的根进程，从而触发授予收回并把授予期间尚未落盘的缓冲数据**写回磁盘**（不会丢弃未落盘改动）。
- **驱动与版本兼容**：OPFS 与宿主目录对删掉仍开着的文件挪入 `.h5box-trash`，在 `'granted'` 挂载上延迟至卸载才清理（因最后 `close` 可能晚于收回）。向旧版 frame 内核或旧精简 Worker 传 `writable: 'granted'` 时，协议发对象 `{ readOnly, writable }`，旧端将其按真值当 `readOnly` 挂成只读（安全 fail-closed），客户端见 `info.writable === undefined` 后立即卸载并拒以 `EOPNOTSUPP`。远程通道（`not_allowed`）、精简 box、命令组与审计记录见 [agent-remote.md](agent-remote.md)、[agent.md](agent.md)、[lite.md](lite.md)、[limits.md](limits.md)、[audit.md](audit.md)。
- **开销**：未开授予仅多一次 `grants === null` 判断。Node 22（4 核容器）`dd if=/dev/zero bs=1M count=64`（每轮 7 次 × 2 轮，中位数 ms）：改前 tmpfs 275/301、宿主目录 172/175；改后 tmpfs 294/274、宿主目录 175/174、带授予宿主目录 170/171（噪声内）。

## 同一个目录挂在两处

同一目录挂两处或父子目录各挂一处时，若各自独立编号，GNU/BusyBox `mv` 到自身另一挂载路径会删掉文件、`cp` 会写清为空字节（即使从只读处往可写处也一样），精简 box 的 `mv`/`box.rename()` 也会删文件。现由 [`src/shared/dir-overlap.ts`](../src/shared/dir-overlap.ts) 编组共享身份：

- **统一身份与跨挂载 `rename` 特例**：同组挂载共用最早成员的 `st_dev` 及按组顶相对路径分配的 `st_ino`（改名随走、删除作废）；**跨同组两挂载对同一 `(dev, ino)` 调 `rename(2)`/`box.rename()`** 在验过两处可写与 `RENAME_NOREPLACE`（`EEXIST`）后直接无操作返回 0（不同文件仍 `EXDEV`）——**必不可少，因 BusyBox `mv` 遇 `EXDEV` 且目标存在时不比 inode 直接删目标**。实测（`tests/integration/localdir.test.ts`）：GNU `mv`/`cp` 与 BusyBox `cp` 报 `are the same file`（退出 1）；BusyBox `mv` 无操作退出 0（只读往可写报 `EROFS` 退出 1）；Python `samefile` 为 `True`、`copyfile` 报 `SameFileError`、`os.rename` 无操作；Node `fs.renameSync` 无操作、**`fs.cpSync` 报 `ERR_FS_CP_EINVAL`**（均不动磁盘）。
- **各自独立与共享串行**：只读、写要授予、覆盖层、`local` 子目录与树缓存仍各挂载独立；但存储操作并入同一串行队列（`ExtFs.join`），一处变更落盘后经 `tell()` 通知同组其他挂载（`shared` 挂载下次访问重查；整树预读的非 `shared` 挂载——Node 宿主目录及与目录句柄重叠的 `{ type: 'opfs' }`——当即重读受影响目录再返回），避免 1 s 缓存窗口内后写盖前写或看不到新建文件。**不保证**：两处同时打开同一文件各写各的（仍后写回盖先写回）。挂载顺序无关，后挂共同上级时合并分组并切至新组 `dev`/`ino`（同重挂）。精简 box 身份机制见 [lite.md](lite.md)“挂载目录：`box.mount`、`box.unmount`”。
- **检测盲区与自写句柄坑**：
  - 谁来比：非 frame 完整 box 的原生句柄与 `{ type: 'opfs' }` 由内核比；frame、自写句柄与精简 box 由页面（`ServedDirs` 串行）比并把结果带给内核/Worker；Node `{ type: 'host' }` 按 `realpathSync` 比。**比不了**：内核里的原生句柄 vs 页面服务的自写句柄；Node 宿主目录 vs 目录句柄；旧版 frame 内核/精简 Worker 会忽略重叠结果。
  - **自写句柄未实现 `isSameEntry()`/`resolve()`** 时只认同一 JS 对象挂两次，两个不同对象或父子目录会静默退回互不相干（`cp`/`mv` 仍毁文件）。**包装器坑**：两方法收到的是另一处传给 `mount()` 的包装对象本身，包着浏览器原生句柄的包装器须先解包再转发，直接转发会令浏览器抛 `TypeError` 而被静默当作“不重叠”；`resolve()` 返回非法段名（空、`.`、`..`、含 `/`/`\`/NUL）同样被静默当作“不重叠”。

## 性能

Chromium 153，本机 4 核容器，持久配置 OPFS 目录句柄（走同一异步接口；单次量级参考）：

| API 操作（每次） | 耗时 | box 内负载（`76-localdir.mjs`） | 本地目录 | 内存 `/tmp` |
| --- | --- | --- | --- | --- |
| `getFileHandle`（有 / 无）/ `{ create }` | 0.21 / 0.16 / 0.63 ms | 共用用例：读写改名删 / 模式与链接 / `grep -r` | 218–236 / 126–150 / 105–137 ms | — |
| `getFile()` / 读小文件 | 0.22 / 1.2 ms | 建 1000 小文件（shell 循环）+ `ls` + 删 | 5.5–6.3 s（~6 ms/个） | — |
| `createWritable()` + 写 + `close()` | 2.3 ms | git 2 文件：init/add/commit/status/log | 1.6 s | — |
| `keepExistingData` 32 / 64 MiB（临时配置） | 95 / 372 ms | git 300 文件：建 / `add` / `commit` / `status` / 再 `status` | 1518–1725 / 2929–3488 / 186–234 / 71–97 / 85–113 ms | 59–83 / 136–196 / 79–97 / 48–49 / 38–54 ms |
| `move()`（文件）/ `removeEntry` | 0.59 / 0.31 ms | `npm ci`（react-ts 51 包 1381 文件 41 MiB 离线） | `local`: 2.5–3.0 s；落盘: 10.3–11.5 s | — |
| `entries()` 300 / 1000 项（本地只读） | 7 / 25 ms（1000 并行 `getFile` 77 ms） | `grep -rl` `node_modules/vite/dist` | `local`: 59–80 ms；落盘: 116–136 ms | — |
| `FileSystemObserver` 外部改动可见 | 19–29 ms（OPFS 与真实目录同） | frame 模式 git init/add/commit；自写句柄 `invalidate`+`cat` | 633–730 ms；7–12 ms（整轮 1.3 s / frame 1.5 s） | — |

- **Firefox 刷盘差异**（工作站 24 线程单跑，Firefox 155 每文件刷盘，数据目录落磁盘 / 内存盘）：建 1000 小文件 **65 s**（~65 ms/个）/ 5.5 s，300 文件 git 40 s / 5.8 s，`npm ci` 落盘 69 s / 13 s；同轮 Chromium 153 建 1000 小文件 4.6 s / 3.9 s。
- **Node 假句柄（ext4，`localdir.test.ts`）**：共用用例 360–1800 ms，`npm ci` 内存 3.5 s / 落盘 6.4 s。
- **要点**：读代码、`git status`、`grep` 走缓存和快照很快；瓶颈在批量建小文件（约 5–6 ms/个），`node_modules`/`target/`/`build/` 应放 `local`。

## 隔离模式（box 在专用源的 iframe 里）

Chromium 153 实测：① 目录句柄跨源 `postMessage` 给 iframe 发送方不报错、接收方收 `messageerror`（同源 Worker 可传）；② 跨源子 frame 调 `showDirectoryPicker()` 抛 `SecurityError`；③ `getFile()` 拿到的 `File` 快照可跨源传，frame 拿到后自行按块读。因此 frame 模式下句柄留在嵌入页面，由 `serveAccess` 经 `MessagePort` 代做并校验每个路径段（非空、非 `.`/`..`、不含 `/`/`\`/NUL），代价是多一次跨进程往返且依赖嵌入页主线程；frame 崩溃时由探活以 `EIO` 结束 box 并触发 `onFailure` 释放页面代做的句柄（[architecture.md](architecture.md)“隔离的源”），嵌入页自身关闭时未完成的写入不会完成。非 frame 模式下若开 `jsExecutables`（默认关），盒内 JS 可读同源 IndexedDB 里存的句柄（[architecture.md](architecture.md)“隔离的源”）。

## 各浏览器

- **Chromium**（桌面 86+ 有选择器，153 有 `FileSystemObserver`）：选择器、拖入文件夹与观察者全可用。Playwright 无头模式拦选择器（`AbortError`）且拒写权限，故 e2e 读写测 OPFS 目录句柄，真实磁盘目录用 CDP `Input.dispatchDragEvent` 测只读与外部修改。
- **Firefox / WebKit（Safari）**：无 `showDirectoryPicker()`、拖放亦不给目录句柄，**无法挂载用户磁盘目录**（替代方案：用 `<input type=file webkitdirectory>` 只读挂 `{ type: 'files' }`，或将项目导入 OPFS），仅能挂 OPFS 目录句柄（走异步、按需读、无 Web Lock，须有 `createWritable()`：Firefox 111+、Playwright WebKit 26.6+）或自写句柄；无 `FileSystemObserver`（外部改动 1 s 内可见）。WebKit 的 `FileSystemWritableFileStream.write(view)` 忽略视图偏移与长度写整底层缓冲，`src/shared/dir-access.ts` 用 `wholeView()` 拷贝绕开。WebKit OPFS 句柄配额坑（[architecture.md](architecture.md)“浏览器差异”缺口 12）此驱动只用 `createWritable()` 或可绕开（未实测）。
- **Linux Chromium 非 UTF-8 区域（容器未设 `LANG`）**：OPFS 与目录句柄会把每个非 ASCII 名字当作当前目录（`getFileHandle` 报 `TypeMismatchError`、`getDirectoryHandle` 返回上级、递归 `removeEntry` **会删掉上级目录**），且**磁盘上已有的非 ASCII 文件也列不出**。`nameCheck` 仅在请求路径本身含非 ASCII 字符时探测 `é.h5box-name-probe` 一次，命中即报 `EILSEQ` 并 `console.warn` 一次（因此对纯 ASCII 目录 `ls` 会静默漏掉已有非 ASCII 文件而不报 `EILSEQ`/无告警）；须以 `LANG=C.UTF-8` 启动浏览器。

## 安全边界

- **目录禁闭与硬链接缺口**：每级只传校验过的单段名字、API 拒 `..`/`/`，宿主符号链接不可见、逃不出去；**但拦不住硬链接**（所选目录内指向目录外的硬链接无法分辨，写它即改外面那份）。
- **权限与 root 风险**：box 只能用不能要权限，地址栏收回后立得 `EACCES` 不卡死。盒内是 root，对挂载目录有完全读写删权限（含 `.git`），防误改靠 `readOnly`、`writable: 'granted'` 或用副本。
- **磁盘干净度与仅有的三种临时产物**：不建 `.h5box-trash`、不建大小写探测文件、覆盖层不写盘（只读挂载经拒写句柄实测写类调用 0 次、整树含 `.git` 逐字节不变）。读写挂载仅可能短暂留下：① `<名字>.crswap`（Chromium 写回交换文件，超 8 MiB 长开 writer 期间持续存在，浏览器崩时可能残留，box 列表已滤掉）；② `.h5box-<8 位字母数字>`（大小写不敏感盘上只改大小写改名的中间名，中途关页残留，改回即可）；③ 目录改名中途关页导致新旧目录各留一半。

## 限制

- 盒内外并发写同一文件无锁（不加 Web Lock），后写回整文件覆盖先写回。
- 若浏览器静默丢弃 `FileSystemObserver` 记录（且不发 `unknown`/`errored`），自建目录的 `ExtDir.made` 可能吃掉后续一次无 `disappeared` 的外部目录覆盖，须等下次相关事件或 `invalidate()` 才重读。
- 无观察者时外部改动至多滞后 1 s 且到下次访问才可见；盒内有排队磁盘写时外部改动需等写完。
- `touch` 已有文件不改 `mtime`（依赖 `touch` 触发的 `make` 需真实改写）；批量建小文件慢（~5–6 ms/个），追加大文件每次写回复制整文件。
- 重叠挂载同时打开同一文件各写各的后写回覆盖先写回；无法互比的挂载组合（见“同一个目录挂在两处”）仍互不相干。
- `df` 显示 0；重挂后 inode 重编；`/proc/mounts` 仅显示 `directory:<名字>`（API 不给完整路径）。
- 真实磁盘上的写入（Windows/macOS 大小写不敏感卷、`.crswap` 行为、本地文件 `move()` 支持、在不可见符号链接同名处新建）未在 CI 真盘实测，浏览器读写测于 OPFS 句柄、Node 测于按 Chromium 行为建模的假句柄。
- `local` 未配 `localVolume` 时卸载即丢；精简 box 拒收非空 `local`、`localVolume` 与 `{ git: true }`（`EOPNOTSUPP`）；被遮住的磁盘目录令其上级在盒内删不掉（`ENOTEMPTY`）、移不走（`EXDEV`），须在宿主删。
- 执行位与符号链接仅在盒内覆盖层：box 提交的新链接/执行位在宿主 git 表现为删除/模式变化，未提交项卸载即丢。

> 测试入口：`tests/unit/localdir.test.ts`、`tests/unit/dir-overlap.test.ts`、`tests/unit/extfs.test.ts`、`tests/unit/lite-mount.test.ts`、`tests/integration/localdir.test.ts`、`tests/integration/mount-grants.test.ts`、`tests/e2e/steps/76-localdir.mjs`、`tests/e2e/steps/76-mount-grants.mjs`。
