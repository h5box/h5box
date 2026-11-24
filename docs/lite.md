# 精简 box：没有共享内存时的模拟 shell

h5box 的每个进程在自己的 Worker 里跑，靠共享内存同步等内核。页面（或 frame）拿不到共享内存时，完整的 box 跑不起来，`boot()` 当即以 `EOPNOTSUPP` 拒绝（[architecture.md](architecture.md) 的“没有共享内存时”）。

`boot({ fallback: 'lite' })` 让这种情形下仍能拿到一个**精简 box**（`LiteBox`）：

- 里面不跑真实程序，而是一个用 JavaScript 写的 bash 模拟器（[just-bash](https://github.com/vercel-labs/just-bash)），配一个内存里的文件系统。
- 够 AI agent 干点轻活：跑命令行（管道、重定向、变量、简单脚本、常用文本命令），读写文件，用 agent 的工具和嵌入方的宿主命令，读写页面挂进来的目录。
- 拿得到共享内存时，`boot()` 照常返回完整的 box，带不带这个选项都一样；不带这个选项时，行为也和以前一样。

## 什么时候会回退

| 情形 | 不带 `fallback` | 带 `fallback: 'lite'` |
| --- | --- | --- |
| 页面跨源隔离（COOP + COEP） | 完整的 box | 完整的 box |
| 页面不隔离、不用 frame | `EOPNOTSUPP` | 精简 box，跑在页面的 Worker 里 |
| 用 frame，frame 隔离（Chromium 137 起靠 `Document-Isolation-Policy`；或嵌入页面隔离） | 完整的 box | 完整的 box |
| 用 frame，frame 不隔离（Firefox、Safari 里嵌入页面不隔离时） | frame 加载完即 `EOPNOTSUPP` | 精简 box，跑在 frame 的源上的 Worker 里 |

```js
const box = await boot({ rootfs, fallback: 'lite', commands });
if (box.mode === 'lite') {
  // box.reason：为什么回退（原本那条 EOPNOTSUPP 错误的消息）
  // box.ignoredOptions：没照办的 boot 选项，如 ['rootfs', 'network']
}
const kit = new AgentToolkit(box);   // 两种 box 都一样用
```

TypeScript 里：

- `boot({ fallback: 'lite' })` 的类型是 `Promise<H5Box | LiteBox>`；不带的仍是 `Promise<H5Box>`。
- 两者都有 `mode`（`'full'` 或 `'lite'`），按它区分。类型从 `h5box` 导入（`import type { LiteBox } from 'h5box'`）。
- `LiteBox` 保留了 `H5Box` 的全部方法名，所以按 `H5Box | LiteBox` 写的代码照常编译。精简 box 没有的方法在运行时拒绝（见下）。

## 能做什么

### 跑命令行：`box.exec`

结果的形状与完整 box 相同：

```ts
{ stdout, stderr, exitCode, signal, timedOut, aborted, truncated, pid, durationMs, limitsHit }
```

| 选项 | 精简 box 里 |
| --- | --- |
| 字符串命令 | 交给模拟的 bash |
| argv 数组 | 第一个词是命令，其余参数原样交给它，不经 shell 解析 |
| `cwd` | 支持，默认 `/`；目录不存在时以 `ENOENT` 拒绝 |
| `env` | 叠加在 `box.env` 之上 |
| `stdin` | 支持字符串或字节；字节按 UTF-8 解成文本再给 |
| `timeoutMs` | 默认 10 分钟（完整 box 没有默认值）。到时 `timedOut: true`，`exitCode: null`，`signal: 'SIGTERM'` |
| `signal` | 中止后 `aborted: true`，在 shell 下一次停顿时生效（见“限制”） |
| `maxOutputBytes` | 每路保留头尾，默认 1 MiB，与完整 box 相同；在 Worker 里截好再交回页面 |
| `encoding: 'buffer'` | 支持 |
| `onStdout`、`onStderr` | **只在命令结束时调用一次**，给的是截过的输出，不是边跑边给 |
| `limits`、`killGraceMs`、`shell` | 不起作用 |

可用的命令：`box.shellCommands` 列出 just-bash 3.6.0 浏览器版里能用的 77 个。其中 `hostname`、`whoami` 换成了本 box 自己的，分别给出 box 的主机名和 `root`：

```
alias awk base64 basename bash cat chmod clear column comm cp cut date diff dirname du echo egrep env expand expr
false fgrep file find fold grep head help history hostname join jq ln ls md5sum mkdir mktemp mv nl od paste printenv
printf pwd readlink rev rg rm rmdir sed seq sh sha1sum sha256sum sleep sort split stat strings tac tail tee time
timeout touch tr tree true unalias unexpand uniq wc which whoami xargs yes
```

- shell 的内建命令另算：`cd`、`export`、`set`、`read`、`test`/`[`、`[[ ]]`、`source`、`eval`、`local`、`declare`、`shift`、`getopts`、`type`、`command` 等。
- 语法覆盖常见的写法：管道；`>`、`>>`、`2>&1`、`<`、here-doc、`<<<`；`&&`、`||`、`;`；`${x:-d}` 一类展开；算术；数组；`[[ =~ ]]`；if、for、while、until、case；函数；`$(…)`、`<(…)`；花括号展开；通配符；`bash`/`sh` 跑脚本、执行 `./s.sh`（认 `#!`，见下面的“脚本文件与 `#!`”）。
- 去掉了四个在浏览器里用不了的命令：`gzip`、`gunzip`、`zcat` 要 node:zlib，`html-to-markdown` 要 DOM。
- just-bash 浏览器版本来就没有的命令（`tar`、`yq`、`xan`、`sqlite3`、`python3`、`js-exec`）以 127 退出，报的是它自己的原话 `command not available in browser environments`。
- `git`、`node`、`curl` 等报 `command not found`。

### 文件

`writeFile`、`readFile`、`readDirectory`、`stat`、`exists`、`createDirectory`、`remove`、`rename`、`symlink`、`chmod`，签名与 `H5Box` 相同，读写的就是 shell 看到的那个文件系统。出错时是 `H5BoxError`，`code` 取自 just-bash 的报错（`ENOENT`、`EEXIST`、`ENOSPC` 等）。

文件系统：

- 开始时只有骨架：`/root`（`HOME`）、`/home`、`/tmp`、`/etc/h5box/agent.md`，加上 just-bash 自己的 `/bin`、`/usr/bin` 桩和 `/dev/null` 等。
- 其余都是嵌入方写进去的或命令写出来的。都在 Worker 的内存里，box 关掉就没了。
- 页面挂进来的目录除外（见下一节），那些在页面的句柄里。
- 总字节受 `limits.fsBytes` 约束，没给时 256 MiB；写满时以 `ENOSPC` 失败。
- **符号链接**（`ln -s`、`box.symlink`）：每个路径先按链接解析好再用，链接可以指向内存里的，也可以指进挂载的目录（`src/lite/linkfs.ts`，在 just-bash 的 `MountableFs` 上面加的一层）。
  - 经指向目录的链接读、写、列、建目录、删、改名、复制，都落在它指向的地方；指进挂载的，每一次改动都经过句柄（只读的、要授予的、句柄自己拒绝的照样拒绝，见下一节）。
  - 写一个指向文件的链接，写的是它指向的文件，链接还是链接；它指向的文件还不存在时，写入把那个文件建出来。
  - `cp` 不带 `-r` 时，源是链接就复制它指向的文件，目标是链接就写进它指向的文件；带 `-r` 时链接照链接复制。两样都同 bash 的 `cp`。just-bash 自己的 `cp` 一律把链接照链接复制：相对的链接换了目录就指空，复制进挂载的目录则 `EPERM`。
  - `rm`、`mv` 一个链接，动的是链接本身；链接绕成圈时 `ELOOP`。
  - 为什么要加这一层：just-bash 3.6.0 与 3.6.1 的内存文件系统只在读的时候解析链接，写文件、追加、建目录、删、改名、复制、改权限都按写出来的路径原样存取，经链接目录写的文件于是存在一个谁也读不到的名字下；`MountableFs` 又按写出来的路径前缀挑文件系统，指进挂载的链接落在被挂载盖住的那块内存里。v0.3.0 及以前就是这样：经链接写“成功”，内容哪里都找不到，挂载也没被改。

### 挂载目录：`box.mount`、`box.unmount`

```js
const box = await boot({ fallback: 'lite' });
// handle：浏览器的 FileSystemDirectoryHandle（选择器、拖放、OPFS），或嵌入方自己写的 DirHandleLike
const info = await box.mount('/home/user', { type: 'directory', handle });
// info: { path, fstype: 'localdir', files, directories, bytes }，只计顶层（其余用到时再列）
await box.mount('/skills', { type: 'directory', handle: skills }, { readOnly: true });
await box.mount('/mnt/project', { type: 'directory', handle: project });
await box.unmount('/mnt/project'); // 有命令行在用时 EBUSY
```

接口与完整 box 相同（[local-dir.md](local-dir.md)），来源只认 `{ type: 'directory', handle }`。

- **句柄一律留在页面。** 页面 `handleAccess` 包好（权限检查在页面：不是 `granted` 就 `EACCES`），经一个 MessagePort 代做 Worker 要的文件操作（`serveAccess`/`portAccess`，同完整 box 的 frame 模式）。所以自己写的句柄与浏览器的句柄一样能用，Worker 在页面里、在 frame 的源上都一样；Worker 删掉了 `navigator`，本来也拿不到 OPFS。
- **自己写的句柄**：实现 `DirHandleLike`（`import type { DirHandleLike, FileHandleLike, WritableLike } from 'h5box'`）。box 调用哪些方法、什么时候、能抛哪些错、并发与时限、`getFile()` 要给真正的 `File`，见 [local-dir.md](local-dir.md) 的“自己写的目录句柄”（两种 box 相同，差别也列在那里）。
- **`getMetadata()`**（可选，不是 File System API 的）：给出 `{ size, lastModified }` 而不读内容。`getFile()` 等于下载的句柄（远程存储）要实现它，否则列目录要对每个文件 `getFile()` 一次（File System API 没有别的办法取大小，浏览器的句柄这样做不读内容）。完整 box 的本地目录也认它。给出的不是非负的安全整数和有限的数时改用 `getFile()`，浏览器自己的句柄不问它，它抛的错就是这个文件的错（[local-dir.md](local-dir.md) 的“可选的 getMetadata()”）。
- **挂载点**：路径上的符号链接先解析，挂在它实际所在的地方：之后用哪个名字访问、授予（`writable`）、卸载都认（`MountInfo.path` 仍是给的那个路径；`box.invalidate()` 的路径按挂载点下面的写法，不解析链接）。不存在就在内存里建；存在就要是目录（否则 `ENOTDIR`）。挂上就盖住内存里原有的内容，卸载后露出来。不能挂 `/`、不能在同一处挂两次（`EBUSY`，同完整 box）；不能挂在另一个挂载里面、也不能把别的挂载包在里面（`EOPNOTSUPP`：just-bash 的 `MountableFs` 不支持，完整 box 可以）。
- **卸载**：不是挂载点 `EINVAL`；有在这个挂载里开始的命令行在跑、或有文件操作正在进行时 `EBUSY`（命令行中途 `cd` 进来的不算）。写入都是整次完成的，返回时没有写了一半的。之后关掉端口，页面放开句柄；box 关掉时也一样。

语义照完整 box 的本地目录，下面是不同的地方：

| 项目 | 精简 box | 完整 box 的本地目录 |
| --- | --- | --- |
| 模式 | 文件、目录一律 `0755` | 文件 `0644`（执行位来自覆盖层），目录 `0755` |
| 执行 | 挂载里的脚本按路径、按 `PATH` 都能跑 | 同（`execAll`，模式显示 `0644` 也不拦） |
| `chmod`、`touch -d` | 成功、不改（只读挂载上 `EROFS`） | 执行位记进覆盖层，其余成功不改 |
| 符号链接、硬链接 | `EPERM`（只读挂载上 `EROFS`） | 符号链接记进覆盖层；硬链接 `EPERM` |
| 大小写不敏感的盘 | 不折叠，按区分大小写处理 | 折叠 |
| 外面的修改 | 下面的“缓存”：1 秒后的下一次访问 | 有 `FileSystemObserver` 时立刻，否则同左 |
| 读 | 整个文件读进 Worker，至多 64 MiB，再大 `EFBIG` | 按块读，不限 |
| 写 | 整文件写回；`>>` 只交出追加的部分（`keepExistingData`，浏览器复制原文件） | 每个打开的文件一个写回句柄 |
| 父目录不存在时写文件 | `ENOENT`（内存里的部分会顺手建父目录，那是 just-bash 自己的做法） | `ENOENT` |
| `local`、`git` 覆盖层 | 不支持（`EOPNOTSUPP`；`git: false` 照收） | 支持 |

- 模式选 `0755`：just-bash 按模式位决定能不能执行（`./x.sh`、`PATH` 里找命令），完整 box 选 `0644` 是为了迁就宿主上 git 的 `core.filemode`，精简 box 没有 git。
- 目录的修改时间是 box 第一次看到它的时刻（存储不给目录的时间）。
- 目录改名（`mv dir other`）逐个移动文件（存储只能移文件，同完整 box），不是原子的：中途失败时已移过去的在新处、其余在原处，不会有两份。
- **`cp`、`mv` 覆盖已有的文件**：just-bash 的这两个命令在目标已经存在时先看它和源是不是同一个文件，看不出来就拒绝（`cannot safely determine whether … are the same file`），靠的是 `stat` 给的文件身份。挂载里没有链接，一条路径就是一个文件，`DirFs` 以“挂载点加路径”作身份：进挂载、出挂载、挂载里面、两个挂载之间的覆盖都照常；复制或移动到文件自己头上（同一个路径，或经一个指进挂载的链接）认得出来，`cp` 报 `are the same file`，`mv` 什么也不做。v0.3.0 及以前不给身份：目标已存在、源或目标又有一个在挂载里时，一律被拒绝。
  - **同一个目录挂在两处**（一个目录和它里面的子目录各挂一处也算）：页面挂载时用句柄的 `isSameEntry()`、`resolve()` 与它正在服务的每个目录比一次，结果随挂载交给 Worker；认出的放进一组，身份是组加组里的路径（`src/shared/dir-overlap.ts`），所以经哪处到的同一个文件身份相同：`cp` 报 `are the same file`，`mv` 什么也不做，`box.rename()` 也是（两个名字分属两个挂载、身份相同时，`linkfs.ts`），从只读的那处也一样。认不出时（自己写的句柄没有这两个方法，又不是同一个对象挂两次）仍当两个目录：在两处之间把一个文件 `mv` 到它自己的名字上，是“复制过去、再删掉原来的”，文件就没了（`cp` 是整份读出再写回，内容不变）。只读、写要授予、缓存仍各自；经一处做的改动（写、建、删、改名）做完后，组里够得着那里的其他挂载忘掉那里的缓存（与 `invalidate()` 同一条路），下一次用到时重新问存储：一处刚建或刚改名的文件，另一处马上看得到、认得出是同一个。没有这一条时另一处 1 秒内的旧列表里没有它，`mv` 到它自己就是先复制再删掉原来的。详见 [local-dir.md](local-dir.md) 的“同一个目录挂在两处”。
- **写要授予**（`box.mount(…, { writable: 'granted' })`，[local-dir.md](local-dir.md) 的“写要授予”）：同样的选项、同样可观察的行为。命令行带 `writable`（`box.exec(cmd, { writable: [挂载点] })`、`LiteShell.run(cmd, { writable })`）时能改这些挂载，只在这一次命令行期间；不带的命令行看到的就是只读挂载（每次命令行一个自己的文件系统视图：写要授予而它没被授予的挂载换成同一个挂载的只读视图，同样的检查、同样的缓存），所以同时在跑的命令行之间不串授予。精简 box 没有后台进程，命令行结束就什么也不剩，收回不用写回（写入本来都是整次完成的）；收回后留下的进程、描述符、共享映射这几条不适用。嵌入方的文件接口不受限。`MountInfo.writable` 同完整 box；不是挂载点 `EINVAL`，与 `readOnly` 同给 `EINVAL`。比 lite.js 旧的 Worker（frame 里的）不认这个选项时卸掉并 `EOPNOTSUPP`。chmod 被拒时 just-bash 的 `chmod` 报的是 `No such file or directory`（它的原话，只读挂载上也一样）。
- 只读挂载上一切写入以 `EROFS` 拒绝，不碰句柄；读写挂载上句柄自己拒绝的按换算表给出 errno（[local-dir.md](local-dir.md) 的“句柄报的错”：自己写的句柄的 `NoModificationAllowedError` 是 `EROFS`，`NotAllowedError` 是 `EACCES`），原样到 box 的文件接口（`H5BoxError` 的 `code`）和命令的报错里，不吞、不变成 `EIO`。
- just-bash 的报错：`rm`、`mkdir`、`cp`、`mv` 的报错里带原来的 errno 和说明；读文件的命令（`cat`、`head`、`grep` 等）不论什么错都报 `No such file or directory`（just-bash 的原话）；重定向打不开文件（只读的挂载、句柄拒绝写入）时同 bash，只有这一条命令失败，退出码 1，报 `bash: 文件: Read-only file system`、`bash: 文件: Permission denied` 这样一行（见“限制”里“文件系统的错误”）。挂载给得出的每个 errno（`EBUSY`、`EFBIG`、`ENOTEMPTY`、`EINVAL`、`EOPNOTSUPP`、`EXDEV`、`ETIMEDOUT` 等）都有 Linux 的 strerror 说法（`shell-hooks.ts` 的 `STRERROR`），都只让这一条命令失败。

缓存：

- 挂载时只列顶层，不读任何文件。
- 目录的列表（名字、类型，文件的大小和修改时间）缓存 1 秒（`RECHECK_MS`，与完整 box 没有观察者时相同），过期后的下一次访问重新列。所以 `ls -R`、`find`、通配、`ls -la`、`stat` 每个目录只列一次，不为取大小读文件（浏览器的句柄，以及带 `getMetadata()` 的句柄）；文件内容只在读它时取（每次读都取最新的）。
- box 自己写完一个文件后问一次它现在的大小和时间；改动失败时忘掉涉及的目录，下次重新列。box 正在改这个挂载时，以 box 的看法为准，改完再核对（同完整 box）。
- 缓存是按路径的一张表（`src/lite/dirfs.ts` 的 `DirFs.forget(路径, 递归)` 丢掉某处及其下）。
- 不用 `FileSystemObserver`：外面（别的标签页、用户的编辑器）的修改最多 1 秒后、在下一次访问时可见。列表按路径缓存、各自过期，所以外面整个换掉的目录（`mv docs docs.old && mv next docs`）连同读过的下级也是 1 秒后看到新的（`lite-mount.test.ts` 确认；完整 box 有观察者时为此另有处理，见 [local-dir.md](local-dir.md) 的“目录被换掉”）。
- 页面自己经句柄改了之后调 `box.invalidate(路径, { recursive })`（同完整 box，[local-dir.md](local-dir.md) 的“缓存与外部修改”）：`DirFs.invalidate` 丢掉这一项所在的列表（是目录还有它自己的，`recursive` 连同下面的；box 不认识的路径，连同缺它的最近一级），正在列的列表回来后也不留，所以返回之后才发起的每次访问都重新列。不调句柄；不在挂载里的路径什么也不做。

用量与代价：

- 挂载里的内容不算进 `limits.fsBytes`。
- 读一个文件整份进 Worker 的内存，至多 64 MiB（与 just-bash 字符串的上限相同，更大的它本来也处理不了）。一条命令行的输出合计 16 MiB 的上限照旧，重定向写进挂载的也算。
- 每次列目录一次到页面的往返（页面里是 `entries()` 加每个文件的 `getMetadata()` 或 `getFile()`）；读一个文件一次；写一个新文件五次（建、开 writer、写、关、问大小）。`>` 先清空再写，是两次写回。
- 端口上的调用没有超时：要等用户确认的句柄可以等任意久，命令自己的时限照常管。
- 数字（Chromium 153，本容器，`56-lite-mount.mjs`；页面里内存中的句柄，带 `getMetadata()`，一万个文件分在 100 个目录）：挂载 2–3 ms；`find . -type f` 150–180 ms、`ls -laR` 320–450 ms、通配 30–40 ms，都不读文件；`grep -rl` 读全部一万个文件 3.7–4.9 s（逐个读，每个约 0.4 ms 的往返）。Worker 在页面里与在 frame 的源上差不多。

### 宿主命令

`boot({ commands, maxCommandCalls })`、`registerCommand`、`unregisterCommand`、`commands()` 与完整 box 相同（[host-commands.md](host-commands.md)）：

- 处理函数在嵌入页面里跑，拿到的 `ctx` 字段相同：`argv`、`env`（只有导出的变量）、`cwd`、`stdin`、`stdout`、`stderr`、`signal`、`box`。
- 返回值与抛错的处理、调用数上限及其文字，都与完整 box 相同。
- 走的是同一份代码（`api/hostcmd.ts`）：精简 box 的 Worker 回答内核回答的那几个服务调用（`hostCommandRead`、`hostCommandWrite`、`hostCommandExit`）。

不同之处：

- **不流式。** stdin 是命令开始时就一次给全的（管道前面的命令已经跑完）；处理函数写的输出攒到它返回，才交给 shell。
- 一次调用至多写 16 MiB。
- 没有终端：`isTTY` 都是 false。
- `ctx.pid` 与 `ctx.cmd` 都是这条命令行的编号，即 `exec` 结果里的 `pid`。
- 命令行超时或被中止时，进行中的调用的 `ctx.signal` 触发，`reason` 是 `ECANCELED`，消息如 `hang ended before its handler did: its command timed out`。

### 脚本文件与 `#!`

执行一个脚本文件时（按路径 `/skills/x/scripts/run a`、`./run`、`"$(dirname "$0")/run"`，或按 PATH 找到的），照 Linux 和 bash 看第一行：`#!解释器 [一个参数]` 执行 `解释器 [参数] 脚本路径 实参…`。精简 box 里没有真的程序，解释器这样找：

- 按路径的最后一段找**命令**：宿主命令、just-bash 自己的命令（`#!/bin/browser run` 是宿主命令 `browser`，argv 为 `['browser', 'run', 脚本路径, 实参…]`）。按命令自己的桩（`/usr/bin/名字`）去执行，所以同名的内建命令（`wait`、`test`……）和 shell 函数不会顶替它。
- `#!/usr/bin/env 名字 [参数…]` 按 `名字` 找，后面的词是它的参数（同 `env -S`；`-S` 写不写都行）。
- 解释器是 `sh`、`bash`（含 `#!/usr/bin/env bash`）：照旧当 bash 脚本跑（去掉第一行；`#!/bin/sh -e` 的选项不起作用）。没有 `#!` 的文件也一样。
- 找不到命令时，解释器若是文件系统里一个带 `#!` 的可执行脚本，就照它再来一层：一条链上至多 4 个脚本（同 Linux 的“4 levels of binfmt rewrites”），再多报 `Too many levels of symbolic links`。解释器是没有 `#!` 的文件时，同 bash（内核报 `ENOEXEC` 后 bash 自己来），把原来的脚本当 shell 脚本跑。
- 都不成：`bash: 脚本: 解释器: bad interpreter: No such file or directory`，退出码 126（不可执行的解释器是 `Permission denied`）。精简 box 里除宿主命令和 just-bash 的命令外没有解释器：`#!/usr/bin/env python3` 就是这样。

传给解释器命令的：

- 脚本路径是绝对路径（just-bash 找到的那个，`./run` 也给 `/skills/x/scripts/run`），解释器能凭它再读到这个文件（宿主命令里 `ctx.box.readFile(ctx.argv[2])`）；shell 脚本里的 `$0` 也是它。
- 标准输入（管道、`<`）、导出的变量、工作目录、超时与中止，都与直接执行这个命令一样。

`bash x`、`sh x`、`source x` 照 bash：不看 `#!`，当 shell 脚本读，也不要执行位。

**执行位。** just-bash 按路径执行文件之前查执行位（三个 x 位有一个就行，不分属主），没有的报 `Permission denied`、退出码 126；按 PATH 找命令时跳过没有执行位的文件（找不到就是 `command not found`、127）；`type`、`command -v`、`which` 同样。目录按路径执行也报 `Permission denied`。解释器是脚本时也要执行位。所以挂载进来的目录里，要能执行的脚本得报带 x 位的模式（如 `0o755`）。`/bin/名字`、`/usr/bin/名字` 的命令桩不看模式。

与 bash 的不同：报错里的脚本路径是绝对路径；解释器链中间一层出错时，报的是那一层（bash 报最外层的脚本和它的解释器）。

### shell 会话与 agent 的工具

`box.openShell({ cwd, env, timeoutMs, maxOutputBytes })` 给一个跨命令保持状态的会话（`LiteShell`）：

- `run(command, { writable })`：`writable` 同完整 box 的会话，授予只给这一条（见“挂载目录”的写要授予）。
- `run(command)` 的结果与 agent 模块的 `ShellSession` 同形（`output`、`stdout`、`stderr`、`exitCode`、`timedOut`、`aborted`、`truncated`、`restarted`、`durationMs`、`limitsHit`）。另有 `cwd()`、`restart()`、`close()`。
- **保留**工作目录和变量：每条命令结束时取 shell 的 `PWD` 和全部变量，下一条从它们开始。
- 整条命令行失败时（上限、超时、中止，或下面“限制”里“文件系统的错误”说的那一种），下一条从这条命令行**开始之前**的目录和变量开始：just-bash 每次执行的状态是隔离的，失败时拿不到那一刻的状态，这一行里先做了的 `export`、`cd` 都不算。
- **不保留**函数和别名：just-bash 的每次执行都从干净的 shell 开始，只能带回变量。
- 带回来的变量在下一条命令里都成了导出的变量。
- `output` 是 stdout 后接 stderr：两路之间的先后保留不了。

agent 模块（[agent.md](agent.md)）：

- `new AgentToolkit(box)` 认得精简 box：bash 工具用这个会话，文件工具与宿主侧的 grep、glob 照常，环境说明照常。
- Claude、OpenAI、通用工具、MCP 四种适配，以及远程通道（`serveToolkit`），都不用改。
- **精简 box 没有的工具不交给模型**：
  - 检查点工具（`checkpoint`、`restore_checkpoint`）：即使 `checkpoints: true`，`genericTools(kit)`、`claudeTools({ checkpoints: kit })`、MCP 都不列出，模型调了也按未知工具处理。判断用 `kit.offersCheckpoints`。
  - 后台任务（`kit.jobs.start`）本来就不是模型的工具，在精简 box 上以 `EOPNOTSUPP` 拒绝。
- 远程通道：
  - 页面的 `BoxInfo` 带 `mode: 'lite'`，`tools` 里去掉 `jobs`、`snapshot`、`audit`；服务器一侧的 `RemoteToolkit.mode` 是 `'lite'`。
  - `files.download` 退回整个读，`files.upload` 先攒齐再整个写。

### 请浏览器保留存储：`box.persistStorage()`

与完整 box 相同：在 box 的存储所在的文档里调 `navigator.storage.persist()`（在 frame 里回退的由 frame 的文档调），返回浏览器的答复；
文档没有 `navigator.storage`（不是安全上下文）时以 `EOPNOTSUPP` 拒绝（[architecture.md](architecture.md) 的“隔离的源”）。

## 不能做什么

需要内核的接口都不支持，统一以 `H5BoxError`（`code` 为 `EOPNOTSUPP`）拒绝，消息如 `EOPNOTSUPP: box.mount() is not available in a lite box, which has no kernel (docs/lite.md)`：

- 返回 Promise 的方法以它拒绝：
  - 进程与终端：`processes`、`kill`、`terminate`、`signalTree`、`startCommand`、`endCommand`、`createTerminal`、`createCustomTerminal`。
  - 上限与用量：`usage`。
  - 流式文件与 Blob：`openFile`、`createFile`、`getFile`。
  - 镜像、覆盖层、卷：`installFiles`、`mountImage`、`readGitIndex`、`sync`、`volumeStatus`。
  - `mount` 只认目录（上一节）：Blob（`files`）、OPFS 的路径（`opfs`；要挂 OPFS 就把 `navigator.storage.getDirectory()` 下的目录句柄当 `directory` 给）、Node 的宿主目录（`host`）、持久卷（`volume`：层要内核来铺，[volumes.md](volumes.md)）、`local` 子目录、`git: true` 都以 `EOPNOTSUPP` 拒绝，消息说明是哪一项。
  - 快照：`snapshot`、`listSnapshots`、`restoreSnapshot`、`dropSnapshot`、`exportSnapshot`、`clone`。
  - Portal 与网络：`fetch`、`connect`、`enablePortals`、`stopPortal`、`capturePortal`、`share`。
- 不返回 Promise 的方法同步抛出：`run`、`webSocket`、`onLimit`、`onPortal`、`onPortalClosed`、`onLog`。
- `box.portalUrl` 是 `null`。
- `box.audit` 与没开审计的 box 一样：`enabled` 为 false，`note()` 给 0，`read()` 以 `EOPNOTSUPP` 拒绝，`subscribe()` 抛 `EINVAL`。

boot 选项里精简 box 照办的：

- `commands`、`maxCommandCalls`；
- `hostname`（`hostname` 命令和 `HOSTNAME`）；
- `limits.fsBytes`；
- `baseUrl`；
- `frame`（frame 的 URL；`connect` 用不上）。

别的选项给了也不起作用，但不会因此拒绝启动：

- `rootfs`、`rootfsSha256`、`snapshot`、`snapshotSha256`、`network`、`jsExecutables`、`memory`、`audit`、`trace`、`stats`、`webcodecs`、`limits.memoryBytes`、`limits.processes`、`limits.tasks`、`limits.fsFiles`。
- 给了的列在 `box.ignoredOptions` 里，控制台另有一条 warn：`[h5box] a lite box does not honor these boot options: …`。
- `workerReuse`、`cacheWorkerScript` 只调完整 box 的性能，不列。

## 给模型的说明

精简 box 启动时写 `/etc/h5box/agent.md`（`src/lite/notes.ts`）。这正是 agent 模块读每个 box 的说明的地方，所以下面这些都照常给出它，并照常附上带说明的宿主命令：

- `readAgentNotes`、`withAgentNotes`、`kit.notes()`；
- 远程通道与 MCP 的说明。

内容（英文）：

```
# This sandbox: a limited shell

This is a lite sandbox: a bash emulator written in JavaScript, running in a web page. It is not Linux, and it runs no programs:
the browser could not give the full sandbox what it needs, so this limited shell stands in for it.

- Commands: alias, awk, base64, … (all 77). The shell's builtins (cd, export, set, read, test, [[ ]], source, eval, ...) work as in bash.
- Not available: git, python, node, npm, pip, compilers, package managers, curl and any network access. Nothing can be installed.
- No servers and no background processes: `&` runs the command in the foreground; there is no job control, kill, ps or trap.
- Each bash call starts where the last one ended (working directory and variables), but functions and aliases do not carry over:
  define them in the same call, or write them to a file and `source` it.
- Pipes are not streamed: each command runs to its end before the next one gets its output.
- Files are kept in memory, from /root (your home) and /tmp; they are gone when the page closes.
- A call stops after 100,000 commands or loop iterations (seq gives at most 100,000 numbers), or when its time is up;
  its output is cut at 16 MiB.
```

## 跑在哪里

模拟的 shell 跑在一个专用的普通 Worker 里（`dist/lite.worker.js`），不用跨源隔离：

- 不用 frame 时，Worker 由 `boot()` 在嵌入页面里起，脚本和 `h5box.js` 放在一起（`baseUrl`，默认 `h5box.js` 所在的目录）。
  - 与页面同源：直接用这个 URL 起。
  - 与页面**不同源**（h5box 从嵌入方自己的源加载进别人的网站，见下面的“跨源部署”）：浏览器不许用别的源的脚本起 Worker，所以先用 `fetch` 取回脚本（CORS，不带凭据），再从 blob: 地址起；Worker 回了话（就绪或失败）就释放这个地址（`src/api/lite-worker.ts`）。
  - `lite.worker.js` 是一个自包含的经典脚本（esbuild 的 iife），里面没有相对自身地址的加载（没有 `importScripts`、`import()`、`import.meta.url`、`self.location`），所以从 blob: 起不缺东西。唯一相对的是末尾的 source map 注释，复制时换成绝对地址并加上 `sourceURL`（与 frame 起 Worker 同一个函数）。
- 用 frame 时，frame 页面在**自己的源上**下载 `lite.worker.js`，以 blob: 起 Worker，Worker 受 frame 的 CSP 约束；嵌入方交给 frame 的内核端口直接交给这个 Worker。
  - 这样 box 的代码仍跑在沙箱的源上，嵌入方选 frame 要的就是这层隔离。
  - 宿主命令的处理函数照旧在嵌入页面里跑。
  - **部署要求**：frame 的源上要多托管 `lite.worker.js`（`dist/` 原样放上去就有）。

不能放在页面主线程：just-bash 的解释器在两条命令之间不让出事件循环。实测（Node 与 Chromium）：

- 忙循环期间定时器一次也没跑，页面会卡到命令结束。
- 放进 Worker 后，页面在命令空转时照常：Chromium 157 里 `while true; do :; done` 跑约 0.3 s，页面每 5 ms 的定时器最多晚 8 ms（`tests/e2e/steps/56-lite.mjs`）。

Worker 收到启动消息、开始服务之前，先从全局对象及其原型上删掉 shell 用不着的东西：

- 联网：`fetch`、`XMLHttpRequest`、`WebSocket`、`WebSocketStream`、`WebTransport`、`EventSource`、`importScripts`；
- 本源的存储：`indexedDB`、`caches`、`cookieStore`、`navigator`；
- 再起 Worker：`Worker`、`SharedWorker`、`BroadcastChannel`。

万一模型的命令找到办法跳出解释器，在这里也够不着网络和本源的存储。just-bash 自己的纵深防御（`defenseInDepth`，执行期间封住 `Function`、`eval` 等）不开：它要 `node:async_hooks`，浏览器版里是空的（`activate()` 直接放行，状态是 `unsupported`），开了也不起作用。

这个 Worker 说的是内核 Worker 的协议（`api/link.ts` 的 `WorkerLink`：`call`、`result`、`event`；`ready` 消息带 `lite`）。它没有的服务方法一律以 `EOPNOTSUPP` 回答。

### 跨源部署：h5box 在嵌入方的源上，页面是别人的网站

嵌进别人网站的浮窗，脚本从自己的源（如 `https://saydo.example/box/`）加载进宿主网站的页面。宿主的 CSP 放行 iframe（`frame-src`）时优先用 frame（box 的代码不在宿主的源上跑）；不放行时只有这条路：不用 frame、`fallback: 'lite'`，`h5box.js`、`lite.js`、`lite.worker.js` 都从嵌入方的源加载。

```js
const { boot } = await import('https://saydo.example/box/h5box.js');
const box = await boot({ fallback: 'lite', commands });   // baseUrl 默认就是 h5box.js 所在的目录
```

宿主网站的 CSP 要放行（它没有 CSP 就什么也不用做）：

| 指令 | 放行 | 为什么 |
| --- | --- | --- |
| `script-src` | 嵌入方的源（或这三个文件） | `h5box.js`、`lite.js` 是模块脚本（`import()`） |
| `connect-src` | 嵌入方的源（或 `lite.worker.js`） | 用 `fetch` 取 `lite.worker.js` |
| `worker-src`（没有它看 `script-src`，再没有看 `default-src`） | `blob:` | 从 blob: 地址起 Worker |

- 不需要 `'unsafe-eval'`、`'wasm-unsafe-eval'`：Worker 里的代码不 `eval`、不编译 WebAssembly。
- blob: 起的 Worker 继承宿主页面的 CSP，又在自己身上删掉联网与存储的全局对象（上面）。它跑在**宿主网站的源**上：与 frame 不同，这里 box 的代码与宿主页面同源，模拟的 shell 万一被跳出，够得着的是宿主的源（只是 Worker，没有 DOM）。

嵌入方的源上的响应头：

- 三个文件都要 `Access-Control-Allow-Origin`（`*` 或宿主网站的源）：模块脚本和 `fetch` 都是 CORS 请求，不带凭据，所以 `*` 可以。
- `Content-Type` 是 JavaScript（模块脚本按 MIME 类型严格检查）。
- `Cross-Origin-Resource-Policy` 要么不发，要么发 `cross-origin`：WebKit（Safari）对 CORS 请求也查它（规范只管 no-cors 的），发 `same-origin`、`same-site` 时它拦下这三个文件（控制台 `Cancelled load to … because it violates the resource's Cross-Origin-Resource-Policy response header`，`import()` 以 `TypeError` 失败；Playwright 的 WebKit 26.6 实测）。Chromium、Firefox 不看它。
- 不需要 COOP、COEP。

不成时 `boot()` 当即拒绝（`H5BoxError`，按 `code` 分；Chromium 153 实测每种都在 150 ms 内，`tests/e2e/steps/56-lite.mjs`）：

| `code` | 情形 | 消息开头 |
| --- | --- | --- |
| `ECONNREFUSED` | 取不到 `lite.worker.js`：服务器没发 CORS 头、宿主 CSP 的 `connect-src` 不放行、网络不通（浏览器不告诉页面是哪一种，控制台里有） | `ECONNREFUSED: cannot download <URL> (<浏览器的说法>): …` |
| `ENOENT`、`EIO` | 服务器回 404，或别的错误状态 | `ENOENT: cannot download <URL>: HTTP 404` |
| `EACCES` | 宿主 CSP 不许从 blob: 起 Worker（Chromium 不抛，Worker 的 `error` 事件没有消息；按规范有的浏览器在 `new Worker` 时抛 `SecurityError`，两种都报这个） | `EACCES: this page may not start a worker from a blob: URL …` |
| `ECONNREFUSED` | 加载不了 `lite.js`：不在、没有 CORS 头、宿主 CSP 的 `script-src` 不放行 | `ECONNREFUSED: cannot load <URL> (…)` |
| `EIO` | `lite.worker.js` 自己出错 | `the lite box's worker failed: <错误>` |

服务器一直不回答时靠浏览器自己的网络超时。

完整 box 的 `kernel.worker.js` 不这样起（不在这次的范围）：不同源时它照旧直接起，浏览器不许。照样做要多的是：内核 Worker 也从下载的文本以 blob: 起（frame 页面就是这样起的，`workerScriptUrl`），它再起的进程 Worker 本来就从 blob: 起（`cacheWorkerScript` 默认开；关掉时按 URL 起，跨源也不行）；镜像（`rootfs`）的 Range 请求要 CORS 并暴露 `Content-Range`；而宿主页面还得跨源隔离（COOP + COEP），这一点嵌入别人网站的脚本做不到，所以这条路实际只剩精简 box。

## 限制

- **命令数与循环。**
  - 用 just-bash 默认（normal 档）的限制：一次执行至多 10 万条命令、每个循环至多 10 万次、函数递归至多 100 层。超过时这一次执行以 126 结束，stderr 说明是哪一项（`too many commands executed (>100000)`）。
  - 生成数据的命令也按 10 万截止：`seq` 至多给 10 万个数，再多就失败（`seq 1 300000` 得到 `bash: seq: iteration limit exceeded (100000)`，退出码 126，一个数也不给；与别的上限一样，整条命令行随之结束，后面的命令不再执行，`||` 也接不住）；`yes` 给满 10 万行后悄悄停下，退出码 0。
  - 所以死循环自己会停：Chromium 里约 0.3 s，Node 里约 0.5 s。
- **截止时间。**
  - 每条命令行都有截止时间（`timeoutMs`，默认 10 分钟），交给 just-bash 自己的 `maxExecutionTimeMs`。不让出的循环也在那时停下。
  - Worker 另有一个定时器，在命令等待时（`sleep`、宿主命令）结束它。
  - 截止时刻从页面发出命令时算起：排在别的命令后面等过的，到 Worker 手里只剩余下的时间；已经过了截止的，不再运行，直接给超时的结果（`timedOut: true`）。
  - 截止随请求以墙上时刻传给 Worker（跨线程、frame 模式下还跨进程），Worker 取“到截止的剩余时间”与原始时长中较小的一个：墙上时钟往回拨时，命令也不会比给它的时长跑得更久；往前跳时，只有正排在别的命令后面等着的那条少了跳的那么多。不用宿主时钟（`performance.timeOrigin + performance.now()`）：Chromium 里 Worker 的可以与页面的差一次拨动那么多、而且一直差下去（工作站实测 3403 ms，[testing.md](testing.md)“宿主时钟被拨”）。
  - just-bash 自己的截止（每条语句前比较）原是按墙上时钟（`Date.now()`）算的，墙上时钟往前跳时在途的命令会提前以超时结束；补丁改成单调时钟（见“补丁”）。
- **中止。**
  - 中止的消息要等 shell 下一次停顿才处理：`sleep`、宿主命令、一次执行结束。
  - 一直空转的命令要等到命令数上限或截止时间，默认限制下不超过约 1 s。
- **超时或中止的命令不给输出。** just-bash 在被中止时丢掉这次执行已有的输出，所以结果里 stdout、stderr 是空的（完整 box 会给出结束前的输出）。
- **卡死。**
  - 页面记着每条在途命令行的截止时刻，用单调时钟（`performance.now()`）记，墙上时钟被调（虚拟机恢复、对时）不影响判定。
  - 判定定时器定在在途命令里最晚的截止之后 5 s。到点时只要还有一条命令行没到截止（可能还在合法地跑），排在它后面的命令就只是等着，不算卡死，判定推迟再看。Worker 腾出手来以后，等着的命令照常拿到自己的结果，过了截止的就是 `timedOut`，box 照常可用。
  - 所有在途命令行都过了各自的截止 5 s 还没有回答时，也不立刻判，而是再等 5 s 看第二眼：这期间只要有任何一条在途命令行得到回答，就不算卡死、照常重设。机器休眠后唤醒时，页面的判定定时器和 Worker 的截止定时器同时到期、先后不定，第二眼让 Worker 有机会先回答。
  - 第二眼仍没有任何回答，才当 Worker 卡死：页面终止它，这个 box 从此每个调用都以 `EIO` 拒绝（`the lite box stopped responding and was shut down …`），由嵌入方重新 `boot()`。真正卡死时，从最晚的截止算起约 10 s 判定。
  - 嵌入方经 `box.onFailure(listener)` 得知（与完整 box 相同，`WorkerLink.stop`）；frame 里的精简 box，frame 没了时也一样（architecture.md“隔离的源”的“frame 没了”）。
  - 剩下的误报只有一种：一条命令自己过了截止 10 s 以上还不让出。shell 在截止时会自己停下，所以正常情况下只有 just-bash 自己出 bug 才会这样。
  - 不悄悄换一个新的 Worker：那等于默默丢掉所有文件。
- **输出。**
  - 一次执行的输出合计至多 16 MiB（含管道中间的数据和重定向到文件的数据）；超过时以 126 结束，stderr 是 `total output size exceeded`。
  - 交回页面之前再按 `maxOutputBytes` 截头尾。
- **不流式。**
  - 管道的每一段跑完才把输出交给下一段，所以 `yes | head` 能结束，是因为 `yes` 有上限。
  - `exec` 的 `onStdout`、`onStderr` 和宿主命令都在结束时一次给。
- **以文本为主。** just-bash 用字符串存数据：非 UTF-8 的字节经过 `printf`、管道、stdin 不一定原样保留；`exec` 的字节 stdin 按 UTF-8 解成文本。
- **文件系统的错误。** 文件系统（含挂载的目录）报错时要以 errno 的名字开头（`EROFS: read-only file system, open '…'`），下面的判断都按它：
  - 重定向（`>`、`>>`、`>|`、`&>`、`2>`、`exec 3>`、`{fd}>`）打不开文件（只读、没有权限、不是目录……）：同 bash，只有这一条命令失败，退出码 1，报 `bash: 文件: Read-only file system` 这样一行（报在出错时 fd 2 所指的地方：`2>&1 >只读/f` 报到 stdout），后面的命令照常执行，`||` 接得住。just-bash 3.6.0 本来让这种错误结束整条命令行，靠 h5box 的补丁（见“依赖与许可”）。不以 errno 名字开头的错误（程序的毛病）照旧结束整条命令行。
  - 自己写文件的命令（`touch`、`mkdir`、`cp`、`mv`、`tee`、`sed -i` 等）自己报错，退出码 1，也只是这一条命令失败；just-bash 的说法不一定对（`tee` 写只读位置报 `No such file or directory`）。
  - 输入重定向 `<`、`<>` 读不到：退出码 1，一律报 `No such file or directory`。
  - 重定向打开之后**写的时候**出错（写满时的 `ENOSPC`）：just-bash 不转成状态，整条命令行以 1 结束，stderr 是 `bash: ENOSPC: …`，后面的命令不再执行；shell 会话停在这条命令行开始之前（见“shell 会话”）。
  - 重定向到不存在的目录里（`echo x > /无/f`）不报错：内存文件系统顺手建出目录（just-bash 的 `InMemoryFs`）。
- **与 bash 的差异**（just-bash 3.6.0 实测）：
  - `&` 在前台顺序执行；
  - 没有 `trap`、`jobs`、`kill`、`ps`、`uname`、`id`；
  - `xargs` 不认 `-I`，也不认 `-n1` 这种连写（`-n 1` 可以）；
  - `ls` 的报错是 `ls: x: No such file or directory`；
  - 报错里偶尔带 just-bash 自己的提示（如 `increase executionLimits.maxCommandCount`）；
  - 符号链接：`ls -l` 不标出链接（显示成它指向的文件或目录）；`find` 不认 `-type l`，也不进链接指向的目录（末尾加 `/` 也一样：要列就给它指向的路径，或用 `ls`、通配符）；没有 `realpath`；路径里的 `..` 先按字面消掉、再解析链接（`/tmp/l/..` 是 `/tmp`，不是 `l` 指向的目录的上一级）；`cp -r` 把链接复制进挂载的目录时 `EPERM`（挂载里放不了链接）。`readlink`、`test -L`、`pwd -P`、`cd -P` 可用。
- **一个 box 一个 Worker。** 命令行可以同时跑（异步交错），但都在这一个线程里：一条空转的命令会让别的命令和文件调用排在它后面，最多等到它触到上限或截止；排在后面的命令过了截止就是超时（见上面的“卡死”），不会让 box 失效。

## 速度

工作站实测（Playwright 1.63：Chromium 153、Firefox 155、WebKit 26.6；提交 5cb8b92，3 遍取中位数）：

| 项目 | Chromium | Firefox | WebKit |
| --- | --: | --: | --: |
| `boot()` 到拿到 box | 70 ms | 73 ms | 31 ms |
| 空转 `while true; do :; done` 到命令上限 | 185 ms | 3632 ms | 267 ms |
| 5000 次循环（每轮一次 `[ ]` 加一次算术赋值） | 76 ms | 1651 ms | 117 ms |
| 连续 200 次 `box.exec('echo hi')` 合计 | 117 ms | 154 ms | 127 ms |
| `grep -c 7`（30 万行、约 2 MB 的文件） | 120 ms | 119 ms | 78 ms |
| `sort -r … \| head -1`（同一文件） | 104 ms | 338 ms | 97 ms |
| `wc -l`（同一文件） | 36 ms | 63 ms | 30 ms |
| `sed -n '$p'`（同一文件） | 37 ms | 129 ms | 72 ms |

- 一次 `exec` 的固定开销三家接近，约 0.6–0.8 ms。
- 处理大文本的单条命令，Firefox 慢 1–3.5 倍。
- 逐条执行 shell 语句（循环）差得最多，且随次数线性增长：Firefox 每轮约 0.32 ms，是 Chromium（约 0.009 ms）的二十多倍、WebKit（约 0.016 ms）的十几倍。
- Firefox 的这个差距约三分之二是自动化环境的代价：Playwright 的 Firefox 经调试器驱动，页面与 Worker 都算调试对象，引擎给每个 Promise 任务抓异步调用栈。关掉 `javascript.options.asyncstack` 后，空转 3653 → 1307 ms，5000 次循环 1619 → 519 ms。真实用户的 Firefox 不开开发者工具时不抓异步栈，应接近后一组数字。
- 剩下的部分（约为 Chromium 的 7 倍、WebKit 的 5 倍）不在“注册的命令”那条路径上：关掉 `javascript.options.asyncstack` 的 Firefox 里，`while true; do :; done` 与只用内建命令的 `while :; do :; done` 到命令上限分别是 1236 ms 与 1294 ms（各 3 遍中位数），Chromium 默认配置是 195 ms 与 185 ms。两条一样慢，所以是 Firefox 执行解释器逐条语句本身的开销，没有再往下定位。
- just-bash 的 `defenseInDepth` 开与不开，三家都测不出差别：它在浏览器版里本来就不起作用（见“跑在哪里”），所以精简 box 不开它。

## 体积

正常启动下载的东西几乎不变。精简 box 的两个产物只在回退时下载。数字是压缩后的产物（gzip 9 级），本分支构建：

| 产物 | 以前 | 现在 | gzip（以前 → 现在） |
| --- | --- | --- | --- |
| `h5box.js` | 57,037 B | 57,600 B（+563） | 21,052 → 21,248 |
| `agent.js` | 122,189 B | 122,891 B（+702） | 42,926 → 43,158 |
| `frame.js` | 9,566 B | 9,961 B（+395） | 4,411 → 4,540 |
| `kernel.worker.js`、`process.worker.js` | 不变 | 不变 | 不变 |
| `lite.js`（页面一侧，回退时 `import()`） | — | 13,496 B | 5,509（br 4,916） |
| `lite.worker.js`（Worker，回退时下载） | — | 1,290,477 B | 364,286（br 291,960） |

- 两个 lite 产物的原始字节数是 2b6d549 的构建（工作站核对；5cb8b92 时是 12,863 B 与 1,290,251 B）；gzip 与 br 两列是更早的分支构建量的，没有随之重量。2b6d549 上 gzip -6 是 5,525 B 与 365,119 B（status.md 的口径）。
- `lite.worker.js` 的绝大部分是 just-bash 浏览器版本身：它已经打成一个压缩过的文件（1.26 MB），摇树不起作用，只导出 `InMemoryFs` 也有 909 KB。所以页面一侧不引用它，全放在 Worker 里。
- 浏览器测试断言：隔离的页面带 `fallback` 时，一个 `lite*.js` 也不请求。
- 挂载目录（`dirfs.ts`、页面一侧的 `handleAccess`/`serveAccess`）加了这些（不带 source map 的构建，对 62b0aa1）：`lite.js` 13,463 → 20,703 B（gzip -9 5,539 → 8,242），`lite.worker.js` 1,290,437 → 1,303,187 B（gzip -9 364,274 → 368,167）；`h5box.js` +51 B。
- 精简 box 没有显示：`box.display` 换成一个只会拒绝的桩（`src/lite/display.ts`：每个调用照没有内核的 `box.display` 拒绝，`EOPNOTSUPP`，同样的错误类型与消息；三个订阅回停止的函数），`lite.js` 29,017 → 24,746 B（gzip -9 10,764 → 9,615；974f65f，后一个数在 7e89502 上又量过一遍）。

## 依赖与许可

- just-bash 3.6.0（npm，Apache-2.0，Vercel 维护）。按“至少发布两周”的规则，没有用 11-16 刚发的 3.6.1：3.6.1 的改动都不是回退要用的。
- 它是 devDependency、版本钉死，由 esbuild 打进 `lite.worker.js`（与 picomatch、ignore 一样）。
- 浏览器版只 import `sprintf-js`（BSD-3-Clause）、`diff`（BSD-3-Clause）、`turndown`（MIT）和 `node:zlib`；最后一个在构建时别名到 `src/lite/zlib.ts` 的桩。
- just-bash 的可选依赖里有两个 Node 原生插件：`node-liblzma`（LGPL-3.0）和 `@mongodb-js/zstd`。
  - `package.json` 的 `overrides` 用 `$名字` 把它们指到 `tools/empty-package`（同名的根 devDependency，一个空包）。
  - 它们不进 `node_modules`，安装时也不跑原生构建脚本。
  - npm 只在全新安装时应用新加的 overrides，已经装过的检出要删掉 lock 里这两项、重装。
- 浏览器版用不到的普通依赖（`typescript` 5、`sql.js`、`run` 等）照常装进 `node_modules`，不进任何产物。

### 补丁

just-bash 没有扩展点的地方，h5box 在加载它的浏览器版（`dist/bundle/browser.js`）时打补丁，不 fork、不拷贝：

- 补丁在 `src/lite/just-bash-patch.ts`：每处是“一段原文 → 替换”，原文在文件里必须恰好出现一次；再在末尾加一个导出 `h5boxHooks`。替换只把事交给 `h5boxHooks` 上的函数，做法写在 TypeScript 里（`src/lite/shell-hooks.ts`，Worker 的服务导入它时装上）。
- 现在三类：
  - 重定向打不开文件时问 `openFailure`，只让这一条命令失败（见“限制”里的“文件系统的错误”）。
  - 命令行的截止（`maxExecutionTimeMs`）的起点与比较从 `Date.now()` 换成 `performance.now()`（三段原文）：墙上时钟被对时拨前时不再提前结束命令（`tests/unit/lite.test.ts` 把 `Date.now` 拨前一小时，原来在途的命令即刻超时）。
  - 解释器方法 `executeUserScript`（执行脚本文件的唯一入口：按路径、按 PATH、hash 表里的都经它；`bash x`、`source x` 不经它）整个交给 `script`，带上文件系统、工作目录、命令表、层数，和三个办法：照 just-bash 原样跑（`shell`）、执行一个命令（解释器的 `runCommand`，带这个脚本的 stdin）、再执行一个脚本（层数加一）。`#!` 的解读全在 `shell-hooks.ts`（见“脚本文件与 `#!`”）。
- 为什么打补丁：just-bash 3.6.0 与 3.6.1 都没有接管“执行一个脚本文件”的扩展点（`.d.ts`、README、`AGENTS.md` 里都没有；3.6.1 的这个函数没变，同样一律当 bash 跑）。在这一层不改它的办法都站不住：包一层文件系统分不清读文件的是 `cat` 还是执行；自定义命令只能按命令名接管，脚本是按路径找到的；AST 变换插件看不到运行时才定下来的命令词（`"$(dirname "$0")/x"`、PATH 里的名字）；重定向的打开失败 just-bash 不看错误的形式，任何错误都抛出（只认它自己不导出的错误类）。截止用哪个时钟没有选项（执行上限只给时长，起点是建立执行上下文时的 `Date.now()`）。
- 打包与直接跑源码走同一份：`scripts/build.mjs` 给 `lite.worker.js` 的 esbuild 加一个 onLoad 插件；Node 用 `node --import ./src/lite/just-bash-register.ts`（`module.registerHooks` 的 load 钩子，`npm run test:unit` 带着它）。Node 的 worker 线程不跑 `--import` 的模块，要先 `import` 这个文件（`tests/unit/lite.test.ts` 的 `threadBox`）。
- 对不上时明确失败：原文找不到或不止一处，构建和导入都以 `… h5box's patch (…) does not fit … written for just-bash 3.6.0` 失败；没打补丁就加载了 just-bash（如单独跑测试文件忘了 `--import`），`shell-hooks.ts` 以 `just-bash/browser is not patched for h5box …` 失败。
- 升级 just-bash 时：先看补丁的每段原文还在不在、意思变没变（压缩后的变量名会变），改 `just-bash-patch.ts` 里的版本号。

## 以后

- **挂载目录的余项**：大小写不敏感的盘上折叠大小写；有 `FileSystemObserver` 时用它代替定时核对；挂载套挂载（要换掉 `MountableFs` 的路由）；`/etc/h5box/agent.md` 写上挂了哪些目录。
- **读镜像里的文本文件。** 用 just-bash 的惰性文件，在 Worker 里按 Range 读 `rootfs` 或导出的快照层，只暴露文本文件。代价有三：要把镜像读取代码搬进 lite 包；要多下载一次索引；镜像里的程序在这里跑不了。
- **后台任务的最小版本。** 用 exec 的 promise 实现，输出要等结束才拿得到。

## 测试

- `tests/unit/lite-mount.test.ts`（Node，页面一侧、Worker 一侧和句柄的端口都是 MessageChannel；句柄是 `tests/integration/dir-handle.ts` 的假句柄）：
  - 读写、列、删、改名、复制、建目录，经 shell 与 box 的文件接口；盖住内存里原有的、卸载后露出来；`MountInfo`。
  - 挂载里的脚本按路径、按 `PATH`、`bash`、`.` 都能跑；`#!/bin/skill run` 的脚本（`skill` 是宿主命令）按路径、按 `PATH` 执行时宿主命令收到 `['skill', 'run', 绝对路径, 实参…]`、stdin 与目录，读得到脚本，退出码照传；`bash 脚本` 照 bash 把它当 shell 脚本跑，不调宿主命令。
  - 带 `getMetadata()` 的句柄：`ls -laR`、`find`、通配、`stat`、`du`、`test -s` 一个文件也不读，每个目录只列一次；外面的修改 1 秒后可见；不带时列目录对每个文件 `getFile()`。
  - 追加只交出尾部；写入失败后缓存与存储一致；只读挂载上 shell 与文件接口的写入都是 `EROFS`、句柄一次写调用也没收到；句柄拒绝的 errno 原样；没有权限、收回权限 `EACCES`。
  - 写要授予：不带授予的命令行十三种改动都 `EROFS`、句柄一次改动也没收到，读、`ls`、`grep -r` 照常；带授予的成功，嵌入方的文件接口不带也成功；一条带一条不带的命令行同时跑、各管各的；`LiteShell` 的授予只给那一条；`writable` 不是挂载点、`readOnly` 加 `granted` 都 `EINVAL`。
  - 符号链接：经指向目录与指向文件的链接读写（内存里的、指进挂载的），shell 与文件接口各一遍，文件都在它该在的地方、没有一个留在写它时用的名字下；指进挂载的每次改动都到了句柄，卸载后被盖住的内存里什么也没有；只读的与要授予的挂载经链接照样 `EROFS`（句柄一次改动也没收到），带授予的成功，句柄拒绝的 `EACCES` 原样；`rm`、`mv` 动的是链接本身，绕圈的 `ELOOP`；`cp` 不带 `-r` 复制的是链接指向的文件（内存里、进挂载、出挂载、盖过目标链接指向的文件），带 `-r` 复制链接本身（进挂载时 `EPERM`）；挂载点的路径经过链接时挂在实际的位置，按两个名字都能访问、授予、卸载。这四条在加这一层之前都失败。
  - `cp`、`mv` 覆盖已有的文件：进挂载、出挂载、挂载里面、从一个挂载到另一个，存储里的内容与剩下的文件逐个核对；复制、移动到文件自己头上（直接，或经指进挂载的链接）不动它。给身份之前这一条失败。
  - 同一个目录挂在两处、加上它里面的子目录（先父后子、先子后父、同一个挂两次各一遍）：`cp`、`mv`、`box.rename()` 到文件自己在另一处的路径（直接与经链接）都不动它，别的文件照常跨挂载移动，卸掉一处后其余照旧；只读、写要授予的那处各管各的；一处刚建、刚改名、刚删的，另一处马上如此（列表还没过期时也是：刚建的文件 `mv` 到它在另一处的路径不动它）。宿主目录里的内容逐个核对；认出重叠、互相告知之前这些用例失败。
  - 21 MiB 的文件读得出，超过 64 MiB 的 `EFBIG` 且不读；挂载点的规则；卸载时 `EBUSY` 的两种情形；不支持的来源；agent 的文件工具、grep、glob、list_dir 在挂载上；卸载与关掉 box 后放开句柄。
  - `box.invalidate()`：返回后立刻 `ls`、`cat`、`stat` 看到页面写的（box 还不知道的文件、深处新建的目录）；目录与 `recursive` 的范围；挂载外的路径不调句柄；`/` 加 `recursive` 覆盖每个挂载；50 与 2000 个文件时之后的一次 `stat` 都只列两次、取十次大小，标记本身零次调用；正在列的列表回来后不留，之后的访问重列。
- `tests/e2e/steps/56-lite-mount.mjs`（Chromium）：不隔离的页面，Worker 在页面里与在 frame 的源上各一遍：页面里自己写的句柄（内存里，带 `getMetadata()`，一个子目录拒绝写入，一个第一次写要等 1.5 s 的“用户确认”）与 OPFS 的目录句柄（真句柄），读、写、列、删、改名、只读（自己写的句柄拒绝写入是 `EROFS`）、页面在外面改了 1 秒后可见、页面经句柄加的文件 `invalidate()` 之后立刻可见（不调时 1 秒内看不到、之后看得到，日志里记着用时）、只读挂载里 `#!/bin/skill run` 的脚本按路径、按 `PATH`、`bash` 三种方式（宿主命令收到绝对路径）、卸载；OPFS 上另验经符号链接的写入（文件接口与重定向写的都在存储里）、`cp` 经链接盖过已有的文件、同一个目录的只读挂载经链接照样 `EROFS`，再把它里面的子目录用另取的句柄挂一处：`cp` 到文件自己在另一处报 same file，`mv`（含从只读那处）、`box.rename()` 不动它，OPFS 里的内容不变。Playwright 的 WebKit 在非持久的浏览器上下文里没有 OPFS（`UnknownError`），那里 OPFS 的部分写明原因后跳过，自己写的句柄照跑。

- `tests/unit/lite.test.ts`（Node，页面一侧与 Worker 一侧经 MessageChannel 相连）：
  - 命令行：语法与常用命令，argv、stdin、环境、目录、字节输出，截头尾与 16 MiB，计数上限、截止时间、中止。
  - 文件：错误的 errno、`fsBytes`、重定向写满时的状态；重定向写只读的挂载只让那一条命令失败（变量、目录照常带下去）。
  - 补丁：原文对得上才打，对不上、打两次都明确失败。
  - 宿主命令：参数、环境、stdin、返回值与抛错、运行时注册与注销、超时时 `signal` 触发、调用数上限。
  - `H5Box` 的每个方法：要么有，要么以 `EOPNOTSUPP` 拒绝。
  - `ignoredOptions`；会话的状态，整条命令行失败后（会话与 agent 的 bash 工具）从它之前的状态接着走。
  - 卡死的判定（判定时长在测试里注入为 50 ms）：
    - Worker 在另一个线程（`worker_threads`）里空转时，排在后面、截止很短的命令得到超时结果，box 照常可用；
    - 页面的墙上时钟往前拨一小时，在途命令照常完成，之后发出的命令仍按给它的时长超时，box 照常可用；
    - 第一眼之后、第二眼之前得到回答，box 照常可用；
    - 两眼都没有回答才 `EIO`，时刻在最晚的截止加两个判定时长之后。
  - agent 的工具与说明；远程通道上的 bash、上传下载，以及 `BoxInfo` 的 `mode` 与分组。
- `tests/unit/lite-scripts.test.ts`：`#!` 的解读；宿主命令作解释器（按路径、`./`、`"$(dirname "$0")/x"`、PATH 里自己的脚本）；stdin、导出的变量、目录、退出码；`env` 形式（含 `-S` 和参数）、shell 解释器、没有 `#!`、`bash x`/`sh x`；找不到或不能执行的解释器（126）、没有执行位的脚本；解释器是脚本（两层、shell 包装、没有 `#!` 的解释器、4 个脚本的上限）；超时与中止传到解释器命令（命令名与内建命令同名）。
- `tests/unit/lite-worker.test.ts`（假的页面）：同源按 URL 起、跨源取回后从 blob: 起并在就绪后释放；各种失败的 `code`，含 `new Worker` 就抛的浏览器。
- `tests/e2e/steps/56-lite.mjs`（三种浏览器）：
  - 不隔离的页面带 fallback 得到精简 box，经 `dist/agent.js` 跑 Claude 与通用工具的调用（含宿主命令、超时、空转、不提供检查点）。
  - 不支持的接口报 `EOPNOTSUPP`；空转时页面的定时器；只下载两个 lite 产物。
  - `#!/bin/browser run` 的脚本执行宿主命令 `browser`，argv 是 `['browser', 'run', 脚本路径, 实参…]`，stdin、目录照传，处理函数读得到脚本。
  - 不带 fallback 仍拒绝。
  - frame 不隔离时由 frame 在自己的源上起 Worker。
  - h5box 从另一个源（带 CORS）加载、`baseUrl` 指到那里：从 blob: 起 Worker、跑命令；宿主 CSP 的 `connect-src`、`worker-src`、`script-src`，服务器没有 CORS、404、脚本出错，各以自己的 `code` 当即拒绝。
  - 隔离的页面带 fallback 仍是完整的 box，且不下载 lite 产物。
- 工作站上的结果：5cb8b92 的整套回归里 `56-lite` 的 6 步在 Chromium、Firefox、WebKit 全过，frame 不隔离时回退的一步 400 / 391 / 358 ms（Firefox、WebKit 不支持 `Document-Isolation-Policy`，那里这正是真实发生回退的情形）；2b6d549 上三种浏览器各 8 步（6 步加启动与控制台检查）全过，单元 399/399。
