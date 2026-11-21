# 现状与路线图

## 现在能做什么

| 能力 | 状态 |
| --- | --- |
| 进程：`fork`、`execve`、`wait4`、进程组/会话、`#!` 脚本 | ✅ |
| 线程：`pthread` 所需的线程创建 + futex | ✅ |
| 信号：handler、屏蔽字、默认动作、`EINTR`/`SA_RESTART`、`SIGCHLD`、`SIGPIPE`、定时器；计算中的线程也能收到 | ✅ |
| `setjmp`/`longjmp`（包括跨 `fork`） | ✅ |
| 文件系统：内存 FS、`/dev`、`/proc`、软/硬链接、权限、挂载点、`mmap` | ✅ |
| 终端：行规程（规范/原始模式、回显、`^C` `^Z` `^D`）、作业控制、窗口大小 | ✅ |
| 网络：box 内的 TCP / UNIX 套接字、`poll`/`select`，经 UNIX 套接字传描述符与凭据（`SCM_RIGHTS`） | ✅ |
| 出站网络：TCP 连接、UDP 数据报和域名解析。浏览器里两条路：免网关的 fetch 网络（HTTP、HTTPS、WebSocket 交给浏览器的 `fetch()` 与 `WebSocket`，受跨域规则约束；API 密钥由嵌入页面加，不进 box），或自托管的 Wisp 网关（任意 TCP，UDP 按端口放行）；Node 下可直连。出站白名单两条路都管，每个请求有记录；可配上游解析器取 MX、TXT 等记录 | ✅（fetch 网络只有 HTTP/1.1 与 WebSocket；不许跨域的站点要跨域代理或网关） |
| Portal：把 box 里监听的端口暴露成页面可访问的 URL（可放进 iframe），支持流式响应、SSE 和 WebSocket；预览 iframe 里 history 模式的前端路由（React Router、Vue Router）不用配 `base`；`enablePortals({ csp })` 由嵌入方给 Portal 的响应追加一条 CSP（写在 Service Worker 的注册地址里，由它给 box 的每个响应加上，一个源一条、后一次调用的生效；挡住写得不小心的预览页常见的出网方式，不是安全边界，见 [architecture.md](architecture.md) 的“嵌入方追加的 CSP”）；`onPortal` 带上让端口开始监听的进程，`box.stopPortal(port)` 按端口停掉服务，连同起它的那条命令（`npm run dev` 的 npm、shell 脚本），会话的 shell 与别的端口的服务不受影响；`box.capturePortal()` 给 box 的页面截图（页面自己把 DOM 重画成图：一个正在显示的 iframe，或按端口在看不见的 iframe 里新载入一页） | ✅（同源；`frame` 模式下在专用源上） |
| 公网 Portal：`box.share` 显式分享一个端口，经自托管的中继得到公网地址（每个分享一个独立子域名） | ✅（要自己部署中继） |
| 隔离的源：`boot({ frame })` 把 box 放进专用源上的 iframe，box 里的 JavaScript 和 Portal 页面够不着嵌入页面，出网由 CSP 限定；frame 页面带 `Document-Isolation-Policy` 时嵌入页面不必跨源隔离（Chromium 137 起；Firefox、Safari 仍要嵌入页面隔离），没有共享内存时 `boot()` 当即以 `EOPNOTSUPP` 拒绝；iframe 可放进嵌入方给的节点（`frame: { url, parent }`，Shadow DOM 里的也行）；被嵌入页面的 CSP 拦下时当即以 `EACCES` 拒绝，iframe 一直不 load 时 20 秒以 `ETIMEDOUT` 失败；frame 没了（被移出文档、重新加载、导航走、进程崩溃）box 自己知道，调用以 `EIO` 结束，嵌入方经 `box.onFailure` 得知 | ✅ |
| 没有共享内存时的回退：`boot({ fallback: 'lite' })` 不拒绝，给一个精简 box（JavaScript 模拟的 bash 加内存里的文件，够 agent 干轻活；见下面的“精简 box”）；能挂页面给的目录（`mount`、`unmount`、`invalidate`），执行脚本文件时认 `#!`（解释器可以是宿主命令），重定向打不开文件只让这一条命令失败；不用 frame 时 `lite.worker.js` 在别的源上也能起 | ✅（Chromium、Firefox、WebKit 都验证过） |
| 持久化：默认 `/root`、`/home`，也可整盘；只保存与镜像的差异，删除和改名同样保留（IndexedDB）；恢复时只放回 `persist` 的树里的记录，树外的从存储里删掉 | ✅ |
| 外部存储：`box.mount` 把页面选中的本地文件（只读）、浏览器的 OPFS 目录、Node 下的宿主目录挂进 box，内容就地读写、不进内存，几 GiB 的文件可用；`box.getFile` 把结果当 `File` 取回，不读内容 | ✅（三种浏览器验证到 5 GiB；WebKit 的 OPFS 配额约 1 GB） |
| 本地目录：`box.mount` 把用户用目录选择器选中（或拖进页面）的项目目录读写地挂进 box，外面改了文件 box 里约 20 ms 可见；git 仓库的执行位与符号链接取自 git 索引（只在 box 的视图里）；`node_modules` 等可留在 box 的内存里；不往用户目录里留东西；也能挂嵌入方自己写的目录句柄（`DirHandleLike`，可选 `getMetadata()`；完整 box 与精简 box、用不用 frame 都行），页面经句柄改了之后调 `box.invalidate(path, { recursive })` | ✅（用户磁盘上的目录只有 Chromium 能挂；OPFS 的与自己写的句柄三种浏览器都能） |
| 给外部 AI agent 当执行沙箱：`box.exec`（超时与中止结束整棵进程树、输出保留头尾）；`h5box/agent` 的保持状态的 shell 会话（中止一条命令即结束它起的全部进程，shell 留着）、后台进程、文件工具（读文件时 PNG、JPEG、WebP、GIF 作为图片交给模型，过大的先缩小）与 V4A 补丁，接 Claude、OpenAI 的工具调用与通用函数工具；agent 在服务器上时由页面发起连接提供这些工具，另有 MCP 服务器与多用户边车 | ✅ |
| 资源上限：进程的 rlimit 生效；box 的内存、进程数、任务数、文件字节与文件个数上限，单条命令（连同它的整个进程树）的内存、任务数、CPU 时间上限；用量查询与到顶事件；默认最多 96 个进程、256 个任务，挡住 fork 炸弹 | ✅ |
| 快照：内存里的检查点与就地回滚（按文件写时复制）；导出为一层镜像、从它启动；`box.clone()` 克隆出另一个 box；agent 的 checkpoint 与 rollback、远程通道的 `snapshot.*` | ✅ |
| 宿主命令：嵌入方把自己的函数注册成 box 里的命令（`boot({ commands })`、`box.registerCommand`），脚本和 agent 的 shell 像调程序一样调；管道、重定向、退出码、Ctrl-C 与超时（页面一侧的 `AbortSignal`）都照常 | ✅ |
| 审计记录：`boot({ audit })` 按进程与命令记下执行的程序、改动的文件（大目录汇总计数）、出网请求（HTTPS 也归到发起的程序）、监听与到顶，以及 agent 的工具调用；可读、订阅、导出 JSON Lines，远程通道要页面允许才能读；是可见性，不是安全边界（[audit.md](audit.md)） | ✅（只在页面内存里，刷新即无） |
| 用户态：BusyBox 之外，GNU coreutils、grep、sed、findutils、gawk、diffutils、patch、tar、make，xz、zstd、jq、procps、file、tree、zip/unzip、less、rsync、ssh、ripgrep、fd 等，第一次用到才下载；`sudo`、`apt`、`docker` 一类给出说明；agent 常发的命令（参考端有工具的 477 条）435 条与 Ubuntu 完全一致 | ✅（91.2%，按权重 93.9%） |
| JS API：`boot` / `run` / 终端 / 文件 / `fetch` / `onPortal` | ✅ |
| 事件：`epoll`（水平与边沿触发）、`eventfd`、`timerfd` | ✅ |
| 伪终端（`/dev/ptmx`、`/dev/pts`）、`inotify` | ✅ |
| `sendfile`、`copy_file_range`、`signalfd`、UNIX 数据报套接字、System V 消息队列与信号量、POSIX 命名信号量 | ✅ |
| 系统管理：1 号进程、内核日志、挂载表与 `mount`/`umount`、`statfs`、主机名、盒内时钟、调度参数 | ✅ |
| 根文件系统镜像：单文件、按块压缩、按需下载、本地缓存；`.h5img` 版本 3 每块带 SHA-256，`boot({ rootfs, rootfsSha256, snapshot, snapshotSha256 })`、`box.mountImage(…, { sha256 })` 按嵌入方给的摘要核对读到的每个字节；`tools/mkrootfs.mjs --programs` 按清单打镜像、`--extra` 放嵌入方自己的文件（[images.md](images.md)） | ✅ |
| Python：CPython 3.14，带 ssl、sqlite3、pip（镜像里 `pip` 与 `pip3` 都有） | ✅ |
| Node.js：npm、https、`fetch`、`worker_threads`、`node:wasi`、`node:http2`、`node:sqlite` 可用；Vite 8 和 create-vite 的 React、Vue、Svelte 模板能开发、热更新、构建，Tailwind 4 与 Next.js 16（webpack）能开发、构建、运行；原生插件用 Wasm 版；`AsyncLocalStorage` 跨 `await`；能在浏览器的开发者工具里下断点；默认关闭，因为它不在 WebAssembly 沙箱内（见[已知限制](#性能与已知限制)） | 🧪 实验性 |
| 媒体编解码：设备 `/dev/webcodecs` 让 box 里的程序用浏览器原生的编解码器（WebCodecs：H.264、VP8、VP9、AV1、Opus 等），帧数据在进程内存与浏览器之间只拷一次 | ✅（Chromium、Firefox；WebKit 的 VP9、AV1 有浏览器自己的毛病） |
| FFmpeg 9.0（`ffmpeg`、`ffprobe`）：软件编解码与常见的容器、滤镜；编码有 H.264（OpenH264）、VP8/VP9、Opus、MP3、Vorbis、AAC、WebP 等，解码另有 AV1（dav1d）；多线程、SIMD；另有用浏览器编解码器的 `*_webcodecs`（H.264、HEVC、VP8、VP9、AV1、AAC、Opus 的编码与解码，MP3、FLAC、Vorbis 的解码），按名字选，浏览器没有时打开就失败、命令可以退回软件；默认版 LGPL，构建开关可编带 x264、x265 的 GPL 版 | ✅（三种浏览器；软件编解码单线程约是原生的 1/2 到 1/4.5；720p 的 VP8、VP9 编码用浏览器的编码器在 Chromium 里比软件快约 8 倍和 27 倍，H.264 与 OpenH264 相当，AV1 只有浏览器的编码器；从挂载的 2 GiB 文件转码、结果写进 OPFS 时浏览器多占的内存不随文件变大） |
| 发布件：`npm run pack:dist` 把 `dist/` 打成可复现的发布件（`h5box-dist-<版本>.tar.gz` 与 `SHA256SUMS`，带许可文件与清单；[architecture.md](architecture.md) 的“构建与发布件”） | ✅ |
| 浏览器：Chromium、Firefox 全部测试通过（连同 Node 宿主是合并的依据）；WebKit（Playwright 的 Linux 构建）只作记录，最近一轮 335 步过 334，没过的是 600 个进程一步的内存吃紧，没有页面崩溃；真正的 Safari 和移动端没测（见[回归与各浏览器](#回归与各浏览器)） | ✅ / 部分 |

**给外部 agent 当执行沙箱**（[agent.md](agent.md)、[agent-remote.md](agent-remote.md)）：agent 的模型循环跑在 box 外，box 只负责执行，h5box 不调用任何模型 API。公共 API 有 `box.exec`（运行到结束并收集输出；超时或 `AbortSignal` 结束这条命令起的整个进程树，先 TERM 后 KILL；输出每路保留头尾并注明省略了多少）、进程的标准输入流、`box.kill`（负数发给进程组）、`box.terminate`。`h5box/agent`（`dist/agent.js`）在其上给出跨调用保持状态的 shell 会话（交互式 bash 或 ash；超时依次 ^C、TERM、KILL，救不回来才换 shell 并恢复目录与导出的变量；调用方中止一条命令时结束它起的全部进程，放到后台的、脱离了 shell 的也算，shell 与它的目录、变量留着）、后台进程、文件工具和 V4A 补丁，接上 Claude 的 bash 与文本编辑工具、OpenAI 的 shell 与 apply_patch，以及七个通用函数工具；给模型的结果默认至多 30000 字符，截断时说明怎样取其余部分。grep、glob 在宿主侧走树、守 `.gitignore`：Chromium 里 5 万个文件 glob 36 ms、grep 1.6 秒，主线程没有长任务；模型给的通配按 ripgrep 的读法、有长度与形状上限，一次搜索至多 10 秒（到点交回已找到的部分），走树时每 50 ms 让出一次事件循环。agent 在服务器上、box 在用户的浏览器里时，页面发起 WebSocket 把工具提供给服务器（协议有完整的表，可用别的语言实现另一端），断线和页面刷新时如实告诉模型结局未知或环境已重置；同一套工具也以 MCP 服务器提供（stdio 或 Streamable HTTP），后端不是 Node 时用多用户边车。镜像里的 `/etc/h5box/agent.md` 告诉模型环境里有什么、没有什么。命令兼容清单（[compat.md](compat.md)）拿 494 条 agent 常发的命令在 box 与 Ubuntu 里各跑一遍比对。

**本地目录**（[local-dir.md](local-dir.md)）：嵌入页面把用户选中的项目目录（File System Access 的目录句柄）挂进 box，box 里的程序直接读写用户磁盘上的文件，用户在编辑器里改了，box 里约 20 ms 看得到（有 `FileSystemObserver` 时）。语义照 vfat（文件 0644、目录 0755），但 git 仓库的执行位与符号链接取自 git 索引、只在 box 的视图里，所以 `git status` 干净，`commit -a`、`add -A` 不会把它们提交成改动；box 自己 `chmod +x`、`ln -s` 的只进 git、不落盘。写入在关闭、`fsync`、攒到 8 MiB 时写回；删除打开着的文件、探测大小写都不在用户目录里留东西。`local` 列出的子目录（建议 `node_modules`）放在内存里：`npm ci`（1381 个文件）2.5 秒，放在目录上 10.3 秒。目录句柄也可以是嵌入方自己写的：文件在它自己的存储里（服务器上，按需取），实现 box 用到的那部分 File System API 即可，可选的 `getMetadata()` 让列目录不必逐个下载；句柄留在页面、经端口代做，页面经句柄改了目录之后调 `box.invalidate()`，box 的下一次访问就重新核对；句柄报的错按名字换成 errno（自己写的句柄的 `NoModificationAllowedError` 是 `EROFS`）。挂载可以声明**写要授予**（`box.mount(…, { writable: 'granted' })`）：谁都能读，只有嵌入方带着授予跑的那一条命令（`box.exec`、`box.run`、agent 会话的 `sh.run` 的 `writable`）能改，命令一结束就收回、授予期间写的在结果落定前写回，它留在后台的进程从此写不进去；嵌入方自己经 API 的改动不受限。它管的是什么时候能写，不是写的内容（[local-dir.md](local-dir.md) 的“写要授予”）。

**资源上限**（[limits.md](limits.md)）：进程的 rlimit 照 Linux 生效（CPU、`FSIZE`、`AS`/`DATA`、`NOFILE`、`NPROC`，同一份测试程序先在真实 Linux 上通过）；`boot({ limits })` 管整个 box 的内存、进程数、任务数和内存文件系统里的文件字节与节点个数（`fsFiles`：文件、目录、链接各算一个，到顶时再建得 `ENOSPC`），`box.exec`/`box.run` 与 agent 工具的 `limits` 管一条命令起的整个进程树（内存、任务数、CPU 时间，CPU 到顶时整组 `SIGKILL`，结果里说明命中了哪项）；`box.usage()` 查用量，`box.onLimit()` 收到顶事件。不做 OOM killer。默认最多 96 个进程、256 个任务：Chromium 里 bash 的 fork 炸弹止于 96 个进程，主线程最长停顿 10 ms，`terminate` 0.54 秒清空。CPU 按 10 ms 采样各线程的通道状态，不进系统调用路径（往返与 `git status` 的前后耗时在噪声内）。

**宿主命令**（[host-commands.md](host-commands.md)）：嵌入页面注册命令名和一个函数，box 里执行这个命令时函数拿到 `argv`、环境变量、`cwd`、按需读取的 `stdin`、带背压的 `stdout`/`stderr` 和一个 `AbortSignal`，返回退出码或要输出的文本。box 里它是 `/usr/local/bin` 下的一个真实的小程序（toolbox 的桩，经 `/dev/hostcmd` 与页面通信），所以 `which`、管道、`$(…)`、`timeout`、作业控制、资源上限与审计都自然成立；函数不读时桩也不读 stdin，提前敲给下一条命令的输入不会被吃掉。同名的用户文件不覆盖；带说明的命令会列进给模型的环境说明；同时进行的调用默认最多 32 个，超过即失败。frame 模式下函数跑在嵌入页面里，Node 宿主下跑在宿主进程里。这是从沙箱通到页面的口子：参数和输入都不可信，函数要自己鉴权与限流。数字（Worker 复用之后）：Chromium 的页面与 frame 里调一次 2.0–2.3 ms（p95 2.9–4.0 ms；关掉复用 7.1–8.3 ms），Node 宿主 1.4 ms（关掉复用 22 ms），与起一次 `/bin/true` 相当；8 MiB 经管道到 `wc` 约 0.13–0.18 秒（复用之前量的）。浏览器步骤在 Chromium、Firefox、WebKit 都通过。限制：远程一端不能注册（以后加，默认关）；不给窗口大小。

**快照**（[snapshots.md](snapshots.md)）：`box.snapshot()` 把根文件系统此刻的样子记在内存里，不复制文件内容（文件下次被改之前才复制自己那一份），`box.restoreSnapshot(id)` 就地回到那一刻，默认先结束所有进程（可选保留）；挂载的存储、`/tmp`、`/run` 与易失文件不在内。`box.exportSnapshot()` 把快照写成盖在基础镜像上的一层（只有差异，带校验，按需读取），`boot({ snapshot })` 从它启动，`box.clone()` 用它起另一个 box。给模型的 checkpoint 与 restore_checkpoint 工具默认关，模型只能回到自己建的检查点。检查点独占的旧内容计入文件字节上限。数字（约 2.8 万个 inode、200 MiB 的 `node_modules`，Node / Chromium）：建检查点 32–43 / 23–29 ms，回滚一次整个重装 41 / 27–32 ms，压缩导出 3.3 / 5.6 秒（在辅助线程里，不卡系统调用），从导出启动到 shell 约 0.2 秒，克隆 0.6–0.75 秒。浏览器步骤在 Chromium、Firefox、WebKit 都通过（WebKit 的放在持久上下文里跑：Playwright 的临时上下文没有 OPFS）。限制：写时复制按整个文件；层不能链式叠加；`local` 子目录只随导出、不进检查点。

**精简 box**（[lite.md](lite.md)）：页面（或 frame）拿不到共享内存时，`boot({ fallback: 'lite' })` 不再拒绝，而是给一个精简 box（`mode` 是 `'lite'`）：用 JavaScript 写的 bash 模拟器（just-bash 3.6.0）加内存里的文件系统，跑在专用的 Worker 里（用 `frame` 时在 frame 的源上；h5box 放在别的源上时先取回脚本、从 `blob:` 起），启动前摘掉网络与存储接口（just-bash 自己的 `defenseInDepth` 在浏览器版里不起作用，没有用）。能跑命令行（管道、重定向、变量、脚本，77 个常用文本命令；执行脚本文件时照 Linux 认 `#!`，解释器可以是宿主命令）、读写文件、挂页面给的目录（浏览器的或嵌入方自己写的目录句柄）、用 agent 的工具和嵌入方的宿主命令；进程、终端、目录以外的挂载、快照、Portal、网络这些要内核的接口以 `EOPNOTSUPP` 拒绝，给模型的说明里写明这是受限的 shell。拿得到共享内存时照常是完整的 box，精简 box 的两个脚本一个字节也不下载。

已在 Chromium 中实际跑通的 WALI 项目预编译二进制（未做任何修改）：**Lua 5.4、Vim**，以及本仓库自带的 shell 和 30 多个核心工具。`sqlite3` 程序现在由本仓库的工具链自己编（SQLite 3.54.1，带 linenoise 行编辑，与 Python、`node:sqlite` 同一个 SQLite、同一个默认 VFS）。

用本仓库的工具链（`tools/toolchain`，LLVM 23 + wali-musl）从源码编译的 **BusyBox 1.36.1**（350 个 applet）已跑通，集成测试里有 172 项命令检查和 6 项终端交互：交互式 ash（行编辑、历史、补全、作业控制）、管道与脚本、`tar`、`awk`、`sed`、`find`、`vi`、`wget`、`httpd`、`df`、`pstree`、`dmesg`、`logger` 配合 `syslogd`、`mount`、`ipcs`、`chrt`、`top`，以及在伪终端上运行的 `script`。

**bash 5.3** 已跑通：脚本特性（数组与关联数组、`[[ ]]`、进程替换、trap、`set -euo pipefail`、extglob、coproc）和终端上的 readline 编辑、历史搜索、补全、作业控制。

**curl 8.23**（Mbed TLS 4.1、nghttp2 1.71，带 Mozilla 的 CA 证书包）已跑通：GET/POST、重定向、上传下载、HTTPS 证书校验（错的 CA 或主机名会被拒绝）、HTTP/2（HTTPS 上默认协商，`--http1.1` 退回；明文用 `--http2-prior-knowledge` 或 `--http2` 升级；一条连接上并发多个请求）。git 加上了 HTTP 传输，`http://` 和 `https://` 上的 `clone`、`fetch`、`pull`、`push` 可用，服务器支持时走 HTTP/2（`http.version=HTTP/1.1` 退回）。没有 HTTP/3（要 QUIC，用的 TLS 库没有它要的接口）。

同一套工具链编译的 **git 2.56.1** 也已跑通，本地操作全部可用：提交、分支、三种合并、`rebase`、`stash`、`blame`、从路径和 `file://` 克隆、本地仓库之间的 `fetch`/`pull`/`push`、`gc`。它需要 BusyBox 作 `/bin/sh`（自带的简易 shell 不展开 `"$@"`），以及 `/usr/libexec/git-core` 下三个指向 git 的链接。不含 ssh 传输，也没有依赖 Perl、Python、Tcl 的命令。在 Chromium 里对一个 1000 个文件的仓库：`add` 约 0.3–0.7 秒，一次 `commit` 约 0.15–0.2 秒，`status` 约 0.1 秒，`gc` 约 1 秒。

**GNU 用户态与常用工具**（[userland.md](userland.md)）：agent 写的是 Debian 上的命令，BusyBox 的同名 applet 常常不认。镜像里另有 GNU coreutils 9.12、grep 3.12（带 PCRE2）、sed、findutils、gawk、diffutils、patch、tar、make，以及 xz、zstd、jq、procps-ng（`ps`、`pgrep`、`free`）、file、tree、zip/unzip（`unzip` 认 GBK 等非 UTF-8 的文件名：`-O`、`-I` 指定字符集，不指定时不是 UTF-8 的名字按 GB18030 解）、less 与 terminfo、rsync、OpenSSH 的客户端（不带 OpenSSL）、column、envsubst、tzdata、ripgrep、fd；它们在 PATH 上排在 BusyBox 之前，绝对路径也指向它们。程序都在镜像里，但只在第一次运行时下载（Chromium 里 `coreutils --version` 第一次 124 ms，之后 31 ms）。`sudo` 直接执行后面的命令，`apt`、`yum`、`brew`、`docker`、`systemctl` 等打印两行说明（这里没有什么、该用什么）并退出 1。agent 常发的命令里，参考端有工具的 477 条有 435 条与 Ubuntu 24.04 完全一致（91.2%，按权重 93.9%；装这些之前 76.3%）；git 全对，余下的多是 box 里没有的工具（perl、C 编译器、pytest）、`ps` 列出的进程本身不同和 `uname -m` 报 wasm32（[compat.md](compat.md)）。

**Rust 程序**（[toolchain-rust.md](toolchain-rust.md)）：上游 Rust 的 `wasm32-wali-linux-musl` 目标配上本仓库的 wali-musl、链接器包装和运行时就能在盒外编 Rust 程序（钉住日期的 nightly 加 `-Zbuild-std`，`panic=abort`）。首批是 ripgrep 15.2（带 PCRE2，`-P` 可用）与 fd 10.5，两次构建逐字节相同，测试的预期输出来自同一份源码的原生构建。工作站上 `rg -c` 搜 5471 个文件：box 里单线程 280 ms，原生 21–47 ms（每个文件的系统调用都经唯一的内核线程，多线程反而慢）。盒内没有 Rust 编译器。

**HTTP/2（node:http2）**：客户端与服务器、核心 API 与兼容 API、明文（h2c）与 TLS（ALPN 选 `h2`）都可用，底下是编进原生库的 nghttp2；`fetch` 对同时支持两种协议的服务器走 HTTP/2，`@grpc/grpc-js` 在 box 里当客户端、当服务器都能跑。Node 自己的 http2 测试通过 92%。每请求的耗时与 HTTP/1.1 相当；Firefox、WebKit 里明文 HTTP/2 的大响应吞吐约是 HTTP/1.1 的一半。

**出站 UDP**：box 里的程序能向 box 之外收发 UDP 数据报，不改代码——BusyBox 的 `nslookup 名字 服务器`、`ntpd -q`，Python 的 `socket.SOCK_DGRAM`，Node 的 `dgram`。Node 宿主下经直连后端；浏览器里经网关，网关默认不转发 UDP，`--allow-udp 53,123` 按目的端口放行，每条连接每个方向限每秒 50 个数据报、32 KiB。错误照 Linux 对 ICMP 的规矩在已连接的套接字上报，被网关拒绝的目的地之后当场 `EPERM`。一次往返约 0.5–1.2 毫秒（三种浏览器，经本机网关）。

**出站网络**接通后，box 里的 curl 和 git 能访问 box 之外的服务器：同一组 HTTP/HTTPS 用例（证书校验、16 MiB 上传下载、git 的智能协议与哑协议、`push`）分别经直连后端和 Wisp 网关跑通，Node 和 Chromium 里都有。对真实互联网手工试过两次（不在自动测试里）。一次经开发容器的 HTTPS 代理（TLS 由代理重签）：box 里的 git 从 GitHub 克隆了本仓库，curl 取回了 example.com 的页面，pip 从 PyPI 安装了 requests 及其依赖。一次在没有 TLS 拦截的机器上经 Wisp 网关：curl（mbedTLS 加镜像自带的 Mozilla 根证书）校验通过了 example.com、PyPI、npm 和 GitHub 的证书链，git 经 https 克隆了一个公开仓库，Python 的 ssl（OpenSSL）校验通过并用 pip 装了包。BusyBox 的 `wget` 也经 https 取回了 example.com、GitHub 和 PyPI 的内容（它自带的 TLS 不校验证书）。同一台机器上 box 里的 node：`https.get` 和 `fetch` 校验通过并取回了 example.com、npm registry、PyPI、GitHub、Google、Cloudflare、nodejs.org、Wikipedia 的页面（其中三个是 Brotli 压缩的），badssl.com 的错主机名、过期、自签、不可信根四种证书都被拒绝；`npm install express`（65 个包）约 4 秒，`npx cowsay` 能下载并运行。这些检查后来写成了脚本（`tests/e2e/demo-smoke.mjs`）：无头 Chromium 打开跑着的演示页，普通模式和 `frame` 模式各一遍，经网关对真实站点跑 curl、wget、node（`https.get`、`fetch`、过期证书被拒）、`npm install express`（约 5 秒）、`npx`、Python 的 https、`pip install`、`git clone`，并确认 box 里的 Express 服务器出现在页面的 Portal 预览里；两种模式都通过。之后脚本又加上对真实 registry 的前端工程：create-vite 的七个模板各自创建、安装、构建，其中三个再跑开发服务器（预览里显示、热更新、停止后 Portal 消失）和 `npm run preview`，另有 ESLint、svelte-check 和 vitest 的三种环境；共 72 项，全部通过。

**fetch 网络：不要网关**（[fetch-network.md](fetch-network.md)）：box 里的程序照常开 TCP 连接；内核从第一批字节认出 HTTP 或 TLS，TLS 由内核起的辅助进程（box 里的 tlsproxy）用本次启动生成的证书颁发机构终结，请求交给浏览器的 `fetch()` 与 `WebSocket`，响应写回成 HTTP/1.1。这张 CA 并进默认证书包（不持久化），curl、git、Node、npm、Python、pip 不用配置就信任它。什么都不部署时（Chromium 对真实站点实测）：npm、PyPI、Go 模块代理、raw.githubusercontent.com、jsDelivr、unpkg、Hugging Face、SSE、四家 git 托管的 REST API、多数 LLM 的流式接口都能用；git 托管的智能 HTTP、GitHub 的 release 资产与各家的归档下载不带跨域头，要一个跨域代理（`tools/cors-proxy.mjs`，约 80 行，Workers、Deno、Bun、Node 都能跑；经它三家的 `git clone` 实测成功）或网关；项目所有者定了需要 git 时自己部署跨域代理，不用代理的两种补法（REST API 的远程助手、快照加 API 提交）不做。API 密钥由嵌入页面注入（`inject`：只加在 HTTPS 上、不跟随重定向、不走代理），box 的内存、文件和环境里都没有；出站白名单（`allow`）在 fetch 路径与网关路径上都生效；每个请求或连接有一条记录（`onRequest`）。被浏览器拒绝时程序收到 403，正文说明原因和出路。数字：vite-react-ts（51 个包）冷装经 fetch 4.8 秒、经网关 4.2–4.6 秒；HTTPS 约 30–50 MB/s（Mbed TLS 单线程，在 tlsproxy 的 Worker 里）。`boot()` 默认仍没有网络，演示页没有网关时默认打开。 页面一侧还可以只接管某些主机的请求（`handler` 写成按主机的表：动态的头、带 cookie、转去自己的后端），其余主机不绕页面。

**Python 3.14**（CPython 3.14.10，OpenSSL 3.5、SQLite、pip）已跑通：标准库、`subprocess`、线程、`multiprocessing`（`Pool`、`Queue`、锁）、`asyncio`、套接字与 HTTPS、`pip install` 纯 Python 包、终端上的交互式 REPL（含 `^C` 打断死循环）。88 个扩展模块全部静态编入；没有 `ctypes`、`curses`、`readline`、`bz2`/`lzma`、tkinter。速度是原生 CPython 的 1/2 到 1/4。在 Chromium 里第一次启动约 0.7–1.2 秒（下载约 5.7 MiB），之后约 0.1–0.25 秒；加上它，演示镜像从 9.0 MiB 增到 26.4 MiB，但启动时的下载量几乎不变（文件按需下载）。

**Node.js（实验性）**：用户的 JavaScript 跑在浏览器自己的引擎上，内置模块用 Node v26 自己的 `lib/`（不改），它下面的内部绑定实现在本内核之上。Firefox、WebKit 的调用栈不是 V8 的，运行时在这两种引擎里补了一层兼容：错误输出、`Error.captureStackTrace`、`Error.prepareStackTrace` 与原生 Node 同形（WebKit 里程序自己代码的帧没有文件位置），npm 因此在 WebKit 里也能经 HTTPS 装包。镜像里带 npm 和 npx，`npm install` 从真实的 registry 安装（经 https）；Express 5、TypeScript 的 `tsc`、ES 模块（活绑定）、`fetch`、`child_process`、`http`/`https` 的客户端与服务器（Portal 可达）、`crypto` 与 WebCrypto 都能用；`worker_threads` 能用，piscina、tinypool、synckit、terser、prettier、Rollup 和 esbuild 的 Wasm 版都跑过。TLS 与大部分密码学来自编成 Wasm 的 Mbed TLS（含会话复用），`zlib` 的 Brotli 和 Zstandard 来自各自的参考实现，证书用镜像里与 curl、Python 共用的根证书包；`dgram`（只在 box 内）和 `dns.resolve*` 可用。

**前端工程**：`node:wasi` 已实现，napi-rs 发的 Wasm 绑定（rolldown、oxc、Tailwind 4 的 oxide）因此能加载，Vite 8 能用。`npm create vite@latest` 的 react-ts、react、vue-ts、vue、svelte-ts、svelte、vanilla-ts 七个模板照官方文档建好、装好依赖，`npm run dev`（页面出现在 Portal 预览里，改文件后热更新，React 与 Vue 保留组件状态）、`npm run build`（含模板的类型检查）、`npm run preview` 都能用，ESLint、svelte-check、vitest（node、happy-dom、jsdom 三种环境）也能跑。没有 wasm32 构建的原生依赖由镜像里的“替身”代劳，项目文件不用改：lightningcss 用同版本的 lightningcss-wasm，TypeScript 7（Go 写的原生编译器）的 `tsc` 用 TypeScript 6.0 代跑；替身第一次用到时从 registry 装进 `~/.cache`，并打印一行说明。无头 Chromium 对真实 registry 实测：创建加安装 3–14 秒，开发服务器 1–2 秒就绪，热更新约 0.1 秒，构建 1–5 秒。esbuild 与 Rollup 4 的原生绑定同样由替身代劳（同版本的 esbuild-wasm、`@rollup/wasm-node`），所以 Vite 5–7、tsx、tsup 也照文档可用（Vite 7 的 react-ts 模板：构建约 5 秒，开发服务器不到 1 秒就绪）。不能用的：oxlint 只发原生二进制（用 ESLint）；SWC、sass-embedded 现在由替身换成同版本的 `@swc/wasm` 和 `sass`（见下）。Tailwind 4 加 Vite 8 在空目录里安装并构建，产物与原生 Node 逐字节相同。

**原生插件、调试与 AsyncLocalStorage**（[node-addons.md](node-addons.md)、[node-async-context.md](node-async-context.md)）：调研了 50 个带原生插件的包，按四层兜底：npm 自己选中包自带的 wasm32 版本（sharp、rolldown、Tailwind 的 oxide 等）；替身清单换上等价的 Wasm 构建（oxc、`@node-rs/argon2`/`bcrypt`、`@napi-rs/image`、`@parcel/watcher`、SWC、sass-embedded 等）；`process.dlopen` 经 emnapi 加载编成 Wasm 的 Node-API 插件；剩下的（机器码的 `.node`、要 node-gyp 编的）说清原因与替代。box 里的程序以真实路径出现在浏览器的开发者工具里，按文件下断点能命中、读到局部变量，`--inspect-brk` 停在入口（Chromium 验证）。`AsyncLocalStorage` 跨 `await` 传递（引擎没有 AsyncContext，运行时在加载代码时改写 `await`），Node 自己的相关测试从 6/9 到 9/9；Next.js 16 的 `next dev`、`next build --webpack`、`next start` 都能用，并发请求各拿各的请求头与 Cookie；代价是用着 store 的 `then` 链每个反应约 0.25 µs，占一个 Next 请求的 0.3%–0.4%。

**node:sqlite 与 better-sqlite3**（[node-sqlite.md](node-sqlite.md)）：SQLite 3.54.1 编进原生库，绑定照 Node 的 `node_sqlite.cc` 移植（`DatabaseSync`、`StatementSync`、Session、`backup()`、自定义函数与窗口聚合等）；Node 自己的 23 个 sqlite 测试文件 14 个整份通过。内核实现了 Linux 的 fcntl 记录锁、OFD 锁与 `flock`，box 里的 Node、Python、`sqlite3` 程序可以同时读写一个库（三方各 150 个事务无丢失）。better-sqlite3 由替身落到 `node:sqlite` 上（它自己的测试 361 项过 303），Drizzle 与 Kysely 的输出与原生相同。box 里进程不共享内存，三个 SQLite 的默认 VFS 没有共享内存：WAL 只在独占锁模式下可用，要 WAL 时保持回滚日志，数据不丢。

Node 自己的测试：fs、net、http、stream、child-process、worker 等 18 个领域通过约 80%，另测 wasi 100%、dns 100%、http2 92%、dgram 85%、https 84%、zlib 73%、tls 52%、crypto 40%（多为没实现的算法和 OpenSSL 的错误文本）。CPU 密集代码与原生 Node 同速，TLS 的大块传输约 45 MB/s（原生的十分之一，握手约 12 ms）；运行时（`node.jsexe`，连同原生库约 8 MB，gzip 约 2.4 MB，其中 SQLite 约 0.6 MB；`node:sqlite` 合入时 f3b1579 量的，之后没有重量）只在第一次运行 node 时下载，`node -e 0` 约 0.07 秒；带 `demo/apps` 全部产物的演示镜像 50.6 MiB（53,011,741 字节，5ad3112 的构建），启动时的下载量不变。还没有：JS 流上的 TLS 与 HTTP/2；机器码的原生插件（`.node`）跑不了，只能用 Wasm 版；调试只有浏览器的开发者工具，没有 `node --inspect` 的协议端点。它不入库也不默认启用：先 `npm run build:node`（要 TLS、Brotli、Zstandard、HTTP/2 和 SQLite 还得先用工具链编出原生库，见 [toolchain.md](toolchain.md)），启动时再给 `jsExecutables: true`（演示页加 `?node=1`）。设计、证据和缺口清单在 [architecture.md](architecture.md) 的“Node.js（原型）”。

## 回归与各浏览器

合并与推进 `main` 的依据是 Node 宿主、Chromium、Firefox 全绿；WebKit 跑一遍只作记录，能小修的就修，工程量大或会拖慢别的浏览器的延后、记为已知缺口（项目所有者 2026-11-18 定的）。回归是一条命令（[testing.md](testing.md)）：`npm run regress` 由改动算出要跑哪些测试（只改文档不跑；拿不准就全跑），`npm run regress:docker` 在工作站上把各道放进容器同时跑（8 个物理核的 16 个线程）。合入 `main` 的门槛（类型检查、单元、集成、Chromium、Firefox）一轮 6.3–7.5 分钟，发版前的整套（再加 WebKit 与不带 `demo/apps` 的 Chromium）8.9–11 分钟；v0.2.0 时一个容器接一个容器跑，分别约 31、43 分钟。

v0.3.0 发版用的一轮整套（2026-11-20；工作站，WSL 里的 Docker，`h5box-playwright:1.63-all`：Chromium 153、Firefox 155、WebKit 26.6，与前两版同一个镜像；提交 1eb313c，之后到发版只改了文档；`demo/apps` 里的文件与随这一版发的程序包逐字节相同；整轮 553 秒）。括号里是 v0.2.0 那轮（5ad3112）的条数：

| 项目 | 步骤 | 通过 | 失败 | 用时 |
| --- | --: | --: | --: | --: |
| Chromium 153，带 `demo/apps`（2 个页面） | 306（286） | 306 | 0 | 304 s |
| Chromium 153，不带 `demo/apps` | 130（114） | 130 | 0 | 204 s |
| Firefox 155，带 `demo/apps`（2 个页面） | 304（284） | 304 | 0 | 520 s |
| WebKit 26.6，每个步骤文件一个页面、同时 2 页（只作记录） | 302（282） | 299 | 3 | 434 s |
| Node 宿主：类型检查 | — | 通过 | — | 1 s |
| Node 宿主：单元 | 601（486） | 601 | 0 | 30 s |
| Node 宿主：集成（3 个文件同时） | 958（902） | 956 | 0（另跳过 2） | 471 s |

- 比 v0.2.0 那轮多的：单元 115 条（`relay over TLS` 1 条，回归命令自己的测试 48 条，本地目录挂载对盒外改动的 7 条，Portal 的 CSP 7 条，写要授予的挂载 2 条，按端口停服务 2 条，文件个数上限 3 条，agent 读图片 27 条，预览页截图 18 条）；集成 56 条（agent 会话 2 条、worker 线程 2 条、写要授予的挂载 17 条、`dlopen` 的程序 1 条、按端口停服务 13 条、共享内存用尽 1 条、文件个数上限 3 条、unzip 的文件名字符集与版本行 9 条、Vorbis 晚到的结尾 1 条、agent 读图片 7 条）；三种浏览器各 20 步（`76-localdir` 的两个目录互换 1 步，`40-portal-csp` 5 步，`76-mount-grants` 3 步，`42-stop-portal` 1 步，`42-portal-capture` 8 步，`83-agent-images` 2 步），不带程序包的一遍 16 步。分片跑到的用例与不分片时逐条相同（用结果文件比过）。
- WebKit 没过的 3 步都归在一页的内存额度上（[architecture.md](architecture.md) 的缺口 3）：`12-worker-reuse` 的 600 个进程一步（`ENOMEM`，每轮都败）；`40-http` 里经 HTTP 上传 16 MiB 的一步，连同控制台检查（多出两条 `kernel bug in read`），是已知的偶发：工作站同样配置的 28 轮里 6 轮（[testing.md](testing.md)）。
- 集成跳过的 2 条：GiB 级的大文件要设 `H5BOX_BIGFILE_GIB`，pip 要 wheel 夹具。
- 步数的差别：Chromium 比 Firefox 多的 2 步是只在 Chromium 跑的调试器步骤；WebKit 不跑的是 4 步（调试器 2 步、AV1 2 步），另有 2 步照常跑、只是内容不同：帧率一步量的是 VP8 而不是 VP9，大文件一步写 250 MiB 而不是 256 MiB（OPFS 的配额）；它每个步骤文件一个页面（51 片，同时开 2 页），启动与控制台检查两步每片都跑，总数按步骤名去重。
- 依赖：比 v0.2.0 多一个 `@zumer/snapdom` 3.7.1（MIT，打进 `portal.capture.js`，登记在 [NOTICE](../NOTICE)）；`node-liblzma` 与 `@mongodb-js/zstd` 仍换成 `tools/empty-package`，没有原生构建。

这一版相对 v0.2.0 的改动（细节在各条所指的文档里）：

- **Portal 的 CSP 加固**：嵌入方用 `enablePortals({ csp })` 追加的策略以前由 box 的拥有者加进响应，预览页可以冒充一个自编 box 的拥有者、拿到不带策略的同源文档。现在策略写在 Service Worker 的注册地址里，由它给替 box 发出的每个响应加上（三种浏览器的步骤里那条绕法都被拦住）；代价是一个源一条策略、后一次调用的生效，`dist/` 里的 `h5box.js`、`frame.js`、`portal.sw.js` 要同一个版本（[architecture.md](architecture.md) 的“嵌入方追加的 CSP”与“信任模型”）。
- **写要授予的挂载**：把用户的项目目录交给 agent 时，嵌入方可以让挂载“谁都能读、只有带着授予的那一条命令能改”，命令结束即收回（上文“本地目录”一段）。把关只有一处（内核里按调用进程判），用记下存储每一次改动的驱动测过：没有授予时 23 种改动一种也到不了存储。
- **按端口停服务**：`box.stopPortal(port)` 给预览列表的每个端口一个“停止”：结束在这个端口监听的进程，连同起它的那条命令（会话里 `npm run dev &` 的 npm、`sh -c`、node 一起走，会话的 shell 和别的端口的服务不动），端口不再监听才返回；`onPortal` 带上监听进程的 pid。按“谁起的”（命令的组）找范围而不是按进程组：agent 的会话 shell 没有作业控制，后台任务都与它同一个进程组（[architecture.md](architecture.md) 的“按端口停服务”）。顺带修了 `enablePortals()` 把 fetch 网络内部辅助进程的端口也报成 Portal。
- **agent 读图片**（[agent.md](agent.md) 的“读图片”）：读文件工具（`read_file`、Claude 的 `view`）读到 PNG、JPEG、WebP、GIF 时把图片交给模型（按文件开头的字节认，不看扩展名；截断或伪造文件头的报清楚的错）。超过上限（默认长边 1600 像素、3,750,000 字节，即 base64 后 5 MB）的在页面里用画布缩小，动图 GIF 给第一帧；Node 宿主没有画布，超限时告诉模型用盒里的 ffmpeg 做一份小的再读，或由嵌入方给 `resize`。Claude、OpenAI Responses、MCP 的适配自己带上图；通用函数工具的结果多一个 `images`，要调用方交给模型（`toolImagesMessage`），不接的设 `images: false`。远程通道里图片走二进制帧，对端是旧版本时照旧报 binary file 并告诉模型原因。三种浏览器里 3200×2000 的截图缩到 1600×1000 用时 52–249 ms。
- **预览页截图**（[architecture.md](architecture.md) 的“截图”）：`box.capturePortal(iframe 或端口, 选项)` 得到 `{ blob, width, height, missing }`。图由被截的页面自己画（SnapDOM 把 DOM 重画进画布，脚本 `portal.capture.js` 只在截图时载入）：浏览器不让一个页面给别的源的 iframe 截图，所以只能这样。请求只经 Portal 的 Service Worker 交给持有一次性标记的那个文档，图直接回到嵌入方，按不可信内容核对（只收要求的那种图片、有大小上限）。画不进去的（别的源的图片、视频）计入 `missing`；嵌入方追加的 CSP 要放行本源脚本与 `data:` 图片，否则以 `EACCES` 说明缺哪一条。发布件多一个 `portal.capture.js`，要与 `portal.sw.js` 放在一起。三种浏览器、用不用 frame 都测过。
- **动态装载的第 1 步**：工具链镜像 `w12` 的 libc 带 `dlopen`、能编共享库与能装库的主程序，现在运行时对 `dlopen` 一律回答“还不支持”；真正装库是第 2 步（路线图），不在这一版里。
- **文件个数上限与 unzip 的文件名**：`limits.fsFiles` 给内存文件系统的节点个数设上限（上文“资源上限”）；`unzip` 认 GBK 等非 UTF-8 的文件名（[userland.md](userland.md)）。重编的 unzip 与 ffmpeg 在随这一版发的程序包里（[third-party-programs.md](third-party-programs.md)）；unzip 的版本行与 `-v` 标明它是 h5box 改过的构建（Info-ZIP 许可第 3 条）。
- **页面的共享内存用尽时**：WebKit 给一页的共享内存有额度，用尽时内核给新任务要系统调用通道（1 MiB）会失败。以前这没按 `ENOMEM` 处理：`fork` 的父进程得到 `EIO`，子进程却已登记，父进程等它等不完。现在按 `ENOMEM` 拒绝、不留下任何东西；带堆上限的线程被拒绝时漏下的 Worker 与描述符一并修掉（[testing.md](testing.md)）。

v0.3.0 之后已在 `main`、还没发版的（最近一轮整套回归是 545f3f4，程序包 `apps-d7.tgz`，833 秒：单元 668、集成 1107 过 1105 跳过 2、Chromium 341、Firefox 339、不带程序包 156 全过，WebKit 337 过 336，没过的是 600 个进程一步，只作记录）：

- **动态装载的第 2 步**（[dynamic-loading.md](dynamic-loading.md)）：用 `-rdynamic` 编的 C 程序可以 `dlopen` 共享库（`wali-cc -shared` 编，过 `prepare-wasm`；没预处理的拒绝装）。装载器在进程的运行时里，装过的库由内核持有：之后起的线程、`fork` 的子进程、别的进程不再编译；`dlsym`、`RTLD_GLOBAL`、库的依赖（带 `$ORIGIN` 的 RUNPATH、`LD_LIBRARY_PATH`、`/lib`、`/usr/lib`）、线程局部变量、库内的 `setjmp`/`longjmp`、链了 libc++ 的 C++ 库（不含 C++ 异常）都接上。上限：每个进程 255 个库（`h5box-toolchain:d7l` 之前编的程序 63 个，见下面第 7 步）；库的数据与它的文件内容计入进程内存，超了 `dlopen` 失败、进程照常。还不做：`RTLD_NEXT`、`dladdr`、`dl_iterate_phdr`；库的帧在栈上时 `fork` 得 `ENOSYS`（库过 Asyncify 时可以）。三种浏览器里装 1.1 MB 的 SQLite 库 17–23 ms。
- **动态装载的第 3 步**（[dynamic-loading.md](dynamic-loading.md)、[toolchain.md](toolchain.md) 的“C 扩展”）：盒里的 Python 能 `import` 编成共享库的 C 扩展。`python3.wasm` 改用 `-rdynamic` 链接（标准库的 88 个扩展模块仍编在解释器里，启动时不装任何库；预处理后 19.69 MB，比原来大 3.9%，解释器速度不变）；扩展的后缀是 `.cpython-314-wasm32-linux-muslwali.so`，也认 `.abi3.so`，wheel 的平台标签是 `linux_wasm32_wali`；C 扩展里常见的“把函数指针转成参数个数不同的类型再调”在 WebAssembly 里会陷入，照 CPython 在 Emscripten 上的办法给那些调用点加了调用跳板。扩展在构建机上交叉编译（`tools/toolchain/python-cross.sh` 加 setuptools，产物过 `prepare-wasm`）。试过的：自己写的夹具、CPython 的 `xxlimited`（limited API）、PyPI 的 `regex` 与 `markupsafe`，在盒里 import、跨线程、跨 `fork` 都能用。还不做：盒里 `pip install` 现成的 wheel（第 4 步：把预处理过的扩展重新打成 wheel、放 wheel 的索引与 `pip.conf`、numpy 的构建搬到产品脚本上）、C++ 异常、Rust 扩展。新的 `python3.wasm`、`python3-lib.tar.gz` 还只在回归用的程序包里，随下一个带程序包的 release 发出；v0.3.0 程序包里的 Python 不能装扩展。
- **网关的额度**（[architecture.md](architecture.md) 的“网关”）：wisp-js 每写出半个缓冲就补一次额度，不算客户端已发出、还在路上的包；网关一时忙过之后，照协议发送的上传会被它以 0x49 关掉，box 里是连接中途被重置，Node 的 fetch 还把这当成正文结束（上面那条“状态 200、正文为空”）。网关改成只在客户端用完额度、缓冲不过半时才补；有一条不靠负载、修之前必败的单元测试。v0.3.0 的网关还带着这个问题：经网关的大上传在网关忙时可能中途被重置。
- **`toolImage()`**（[agent.md](agent.md) 的“读图片”）：`h5box/agent` 多导出一个函数，把不是盒里文件的图（嵌入方自己渲染的 PDF 页、画的图表）按读文件工具同样的上限交给模型：不超限的原样、超限的在页面里缩小、给不了时抛 `ToolError` 说明原因。与读图片文件是同一段代码。
- **动态装载的第 4 步（其一）**（[dynamic-loading.md](dynamic-loading.md) 的第 4 步、[toolchain.md](toolchain.md) 的“wheel”、[images.md](images.md) 的“Python 包”）：给盒里的 Python 编好的第三方原生包。`tools/toolchain/wheels/build.sh <包>` 从钉了 sha256 的 sdist 交叉编出 wheel（`tools/wheels.mjs` 校验、把扩展过 `prepare-wasm` 后重打、出静态索引）；`mkrootfs --wheels numpy,pyyaml` 构建镜像时按清单装进 site-packages，装法同 pip（盒里 `pip list` 看得到、`pip uninstall` 卸得干净），不给清单时镜像逐字节不变；镜像按块按需取，带不带包启动的请求数与字节相同。现在有 numpy 2.5.5、PyYAML 6.0.3（带 libyaml）、regex、MarkupSafe 四个，程序包多一个 `wheels/` 目录（`apps-d4b.tgz`，只在工作站，未随发版发出）。numpy 的 C++ 异常以补丁去掉（内存不够时是 abort 而不是 `MemoryError`，等第 5 步）；WebAssembly 没有浮点异常的状态位，numpy 的溢出、无效运算警告在盒里不出现。一并修掉的：库导入的 `<fenv.h>` 函数原来得 `ENOSYS`（现在接到程序的 libc）、numpy 把超出 `intp` 的整数截成低 32 位（补丁，报 `OverflowError`）、程序包里的子目录被当成程序装进镜像。pandas 见下一条。
- **动态装载的第 4 步（其二）：pandas**（[dynamic-loading.md](dynamic-loading.md) 的第 4 步、[images.md](images.md) 的“Python 包”）：pandas 3.1.1 编成带 45 个扩展模块的 wheel，它要的 python-dateutil 2.9.0.post0、six 1.17.0 是纯 Python，取项目发布的 wheel 原样；`mkrootfs --wheels numpy,pandas,python-dateutil,six` 装进镜像（镜像多 18.75 MB，按需取，启动的请求数与字节不变）。两个钉在版本上的补丁：窗口聚合的 C++ 容器声明去掉异常（容器长不动时进程中止而不是 `MemoryError`）；两处顶层的 `import ctypes` 挪到用到的地方（盒里的 Python 没有 ctypes：Windows 剪贴板的异常、经交换协议从别的库转来的 frame 用不了）。一个进程 `import pandas` 之后装 54 个库（上限 63；numpy 与 pandas 的 64 个扩展逐个 import，第 64 个得 `ImportError`，解释器照常）。时区读系统的 `/usr/share/zoneinfo`，不要 tzdata 包。编出的 wheel 默认带 unchecked-hash 的 `.pyc`（同标准库）：装进镜像后第一次 `import` 不再编译、盒里不写 `.pyc`，第一次 `import pandas` 在 Node 里约 7 s → 2.7 s，工作站的 Chromium 9.3 → 3.2 s、Firefox 9.1 → 4.8 s（WebKit 10.0 → 10.3 s，没变快，没查），之后每次 1.0–1.3 s；代价是 wheel 与镜像大三到四成。pandas 自带的测试在盒里跑了十组（合入时 51,954 条过，160 条没过，分三类：解释器没带 bz2 与 lzma 31 条、dateutil 读不了盒里的时区文件 127 条、numpy 的宽整数截断 2 条，都在下一条修掉了；另有两个模块因盒里没有 `locale` 命令收集不起来）。顺带：`mkrootfs` 缺依赖的警告按盒里的环境算带条件的 `Requires-Dist`，`wheels.mjs check` 认标签组（`py2.py3-none-any`）。
- **重编程序包一批**（[dynamic-loading.md](dynamic-loading.md) 的第 4 步、[toolchain.md](toolchain.md)、[userland.md](userland.md)、[third-party-programs.md](third-party-programs.md)）：把上两条留下的缺陷修掉，重编受影响的产物，程序包换成 `apps-d5.tgz`（只在工作站，未随发版发出）。① numpy 的一元 ufunc 直接作用于超出 32 位的 Python int 不再悄悄截断：同一个进程里先有过 `np.abs(5)` 之后 `np.abs(2**40 + 7)` 原来得 `np.int32(7)`，根因是 numpy 的标量快路径把 C 的 `long`（盒里 64 位）直接赋给 `npy_intp`（32 位），补丁让放不下的退回主路径、按 int64 算；`nditer` 的四处同类写法（超出 2³¹ 的下标被截成别的合法位置）改成报错。② 时区数据改用 `zic -b fat` 编：python-dateutil 的 `tz.gettz()` 原来把每个时区都当成 UTC，现在到 2037 年都对（`tzdata.tar.gz` 114,476 → 178,811 字节）。③ Python 带上 `bz2`、`lzma`、`compression.zstd`（bzip2 1.0.8、liblzma 5.8.4、libzstd 1.5.7 静态编进解释器，`tarfile`、`zipfile`、`shutil` 的对应格式与 pandas 读写 `.bz2`、`.xz` 的 CSV 都能用）：`python3.wasm` 19.69 → 20.73 MB（+5.3%），启动时间不变，编好的 wheel 不用重编。④ pandas 的 wheel 自带 Neri–Schneider 算法的许可文本（上游的 wheel 漏了）。⑤ Info-ZIP：ZipInfo 页头留着原作者的署名，`zip` 也照 unzip 的做法标明是 h5box 改过的构建。⑥ 出发版附件的脚本入库（`tools/release/`，用 v0.3.0 的输入重跑，两个附件与已发布的逐字节相同）。修完之后 pandas 自带测试的那十组里只剩盒里没有 `locale` 命令的两个模块收集不起来，其余全过。
- **WebKit 里宿主时钟在负载下不再回退**（[architecture.md](architecture.md) “浏览器差异”的缺口 16）：内核与进程读的宿主时钟原来每次都取 `performance.timeOrigin + performance.now()`；WebKit 的 `timeOrigin` 每读一次现算，线程被换下时读数回退 20–40 ms（忙的机器上一个 Worker 8 秒几十次），`clock_gettime`（含 `CLOCK_MONOTONIC`）跟着回退。现在 origin 每 100 ms 读两次取小的；Chromium、Firefox、Node 里读数不变。
- **盒里的墙上时钟跟随宿主**（[architecture.md](architecture.md) “浏览器差异”的缺口 17）：宿主的墙上时钟被调、被对时、机器休眠之后，盒里的 `date` 与文件时间原来从此落后（宿主时钟只管计数；工作站上一个盒 45 秒落后 1.8 秒）。现在内核读时钟时拿 `Date.now()` 比着，走开 100 ms 以上就把盒里的时钟跟着设过去（至多每秒一次；`date -s` 设过的时钟保持与宿主的距离）；`CLOCK_MONOTONIC`、uptime 与时限不动。
- **动态装载的第 4 步（其三）：Pillow 与 lxml**（[dynamic-loading.md](dynamic-loading.md) 的第 4 步、[images.md](images.md) 的“Python 包”）：两个带第三方 C 库的包编成 wheel。Pillow 13.0.0 带 libjpeg-turbo、libpng、FreeType、libwebp、OpenJPEG、zlib（JPEG、PNG、WebP、JPEG 2000、GIF、BMP，FreeType 画字）；lxml 6.1.3 带 libxml2 2.15.4、libxslt（XPath、XSLT、校验），python-docx、openpyxl、python-pptx 在盒里各写读一个文件都对。库里的 setjmp/longjmp（libjpeg、libpng 的错误处理）走 WebAssembly 异常、只在本库内跳，不过 Asyncify。Pillow 一处把 C 的 `long` 直接放进 `Py_ssize_t` 的写法（超出 2³¹ 的编码图块被截成别的合法图块）打了补丁。两个包自带测试的子集与原生对照：Pillow 87 个文件 3,120 过、0 败，lxml 25 个模块 1,939 个、0 败，多出来的跳过都归了类（缺的库、平台差异）。`mkrootfs --wheels pillow,lxml` 镜像多 3.59 MB；`import PIL.Image` 第一次 255–319 ms，`import lxml.etree` 206–219 ms（Node，带 `.pyc`）。
- **动态装载的第 5 步：C++ 异常**（[dynamic-loading.md](dynamic-loading.md) 的第 5 步、[toolchain.md](toolchain.md) 的“C++”）：C++ 能 throw、catch 了。工具链镜像 `h5box-toolchain:d6x` 多带一份有异常的 libc++、libc++abi、libunwind，`wali-c++ -fwasm-exceptions` 编的静态程序、能装库的主程序与共享库，异常在一个模块里、跨模块（程序与库、库与库）都按类型接得住；pybind11 写的扩展把 C++ 异常变成 Python 异常。不给这个开关时一切照旧（默认仍 `-fno-exceptions`，产物与以前逐字节相同，已发布的程序不重编）。运行时为此改了一处根本的做法：`execve`、`longjmp`、线程随进程结束而退出、运行时自己的故障，原来是从导入里抛一个 JavaScript 对象穿过程序的帧，C++ 的清理块（析构函数）会接住它、在不该跑的时候跑；现在一律抛一个引擎不让 `catch_all` 接的对象（陷阱的错误对象，`src/shared/unwind.ts`），三种浏览器与 Node 都验过、有测试守着，bash、Lua、Python 的用时不变。没人接的异常照 libc++abi 的样子说一行然后 `SIGABRT`；catch 块里 `fork` 得 `ENOSYS`、`setjmp` 被拒（原来会悄悄走错）。matplotlib 要的两个 C++ 包 kiwisolver 1.5.1、contourpy 1.4.0 已编成 wheel。
- **动态装载的第 6 步：Rust 写的扩展**（[dynamic-loading.md](dynamic-loading.md) 的第 6 步、[toolchain.md](toolchain.md) 的“C 扩展”）：PyO3 写、maturin 构建的扩展与 C 扩展走同一个入口编成 wheel：jiter 0.19.0、pydantic-core 2.50.5、rpds-py 2026.9.1，连同纯 Python 的 pydantic 2.14.4、annotated-types、typing-extensions、typing-inspection。crate 按 sdist 的 `Cargo.lock` 钉死、可离线重编，链进扩展的 crate 与许可列在 `<包>.crates.txt`（全是宽松许可）。C 的 `long` 64 位、指针 32 位这个组合下 PyO3 没发现截断：三个扩展的导入与解释器的导出逐个比过类型，另用探测扩展把 pyo3-ffi 声明的函数与各种整数转换过了一遍。自带测试与原生结果相同（pydantic-core 5,811 过，pydantic 的 18 个核心模块 3,283 过，jiter 35，rpds-py 132）。`mkrootfs --wheels` 装 pydantic 一族镜像多 2.04 MB；`from pydantic import BaseModel` 第一次 1.5–1.6 s，之后约 0.3 s（Node）。
- **动态装载的第 7 步：一个进程 255 个库**（[dynamic-loading.md](dynamic-loading.md) 的第 7 步）：一个进程能装的共享库从 63 个放宽到 255 个。原来的上限来自 libc 里 64 格的登记表（第 0 项是主程序），numpy、pandas、Pillow、lxml 的扩展全部 import 就要 66 个。现在 libc 的登记表 256 格（工具链镜像 `h5box-toolchain:d7l`，`python3.wasm` 随之重编，只差登记表这一处，速度不变），运行时不再写死格数、按程序自己登记表里的数办事；内核留给下一个进程的已编译的库从 64 份加到 256 份；线程与 `fork` 的子进程追上已装的库时函数表一次长够（装着 200 个库时起线程 90–111 → 68–72 ms）。新旧搭配：旧 libc 编的程序（已发布的程序包里的 `python3.wasm`）在新的 dist 上照常、上限仍是 63；新的 `python3.wasm` 放到旧的 dist 上装不了任何库（import 扩展得 `ImportError`），所以带它的程序包要配这一版起的 dist。18 个 wheel 不用重编。登记表的格子 `dlclose` 之后不还：同一个文件再开不多占，反复装卸不同的文件装到第 255 个为止。
- **动态装载的第 5 步（其二）：matplotlib**（[dynamic-loading.md](dynamic-loading.md) 的第 5 步、[images.md](images.md) 的“Python 包”）：matplotlib 3.11.2 编成 wheel（meson-python 与 pybind11，带 C++ 异常），捆绑 FreeType 2.14.3、HarfBuzz、libraqm、SheenBidi、Qhull 五个 C/C++ 库，后端有 Agg、SVG、PDF、PS；盒里画出的图与 PyPI 上 x86-64 的 wheel 逐像素相同。带两个补丁，修 `long` 比 `size_t`、`ssize_t` 宽引出的截断（FT2Image 的缓冲区大小、pybind11 把 C++ 的 `long` 转成 Python int）。它要的四个纯 Python 包（cycler、fonttools、packaging、pyparsing）取发布的 wheel。`mkrootfs --wheels matplotlib` 让镜像多 24.8 MB、3,323 项（连它要的十个包）；镜像带上 matplotlib 的字体缓存（打镜像时由镜像自己的 Python 生成，`--extra` 放进去的字体在内；自己拼条目的在加完文件之后调 `fontCacheEntries()`），新 box 第一次 `import matplotlib.pyplot` 不再扫字体：Node 里两份只差这份缓存的镜像，第一次 4.2–4.6 → 3.1–3.4 秒（之后 1.7–1.8 秒），浏览器里第一次少取约 2.9 MiB。打这样的镜像多花约 5 秒。与 pandas、Pillow、lxml 一起用、再画等高线与三角剖分是 66 个库，要第 7 步的 `python3.wasm`。
- **`mkrootfs --wheels` 连依赖一起装**（[images.md](images.md) 的“Python 包”）：清单里的包要的别的包，`wheels/` 里有的一并装上（同 pip，不带 `REQUESTED` 标记），不必一个个写；`wheels/` 里和镜像里都没有的给警告。以前只装写了名字的：同一份清单现在打出的镜像可能多出依赖。
- **纯 Python 的 wheel 带 `.pyc`**：程序包里取自发布件的纯 Python 包（python-dateutil、six、pydantic 一族与 matplotlib 要的四个，共十个）也加上编好的 `.pyc`。镜像只读，盒里编出的字节码存不下来，原来每个进程 import 时都重新编译：pydantic 第一次 import 1.60–1.68 → 0.86–0.90 秒。wheel 变大（pydantic 0.49 → 1.43 MB，fonttools 1.25 → 3.68 MB）。
- **演示镜像预装 numpy、pandas**：`npm run build` 打的演示镜像在程序包带这两个包的 wheel 时把它们装好（连 python-dateutil、six；`scripts/build.mjs` 的 `DEMO_WHEELS`），打开演示页就能 `import pandas`。镜像 53.8 → 72.7 MB、6,126 → 9,502 项；索引 142,681 字节，仍在启动第一次读的 256 KiB 里，启动到提示符照旧 3 个请求约 1.0 MB，包的文件用到才取（本机 4 核的 Chromium 里第一次 `import pandas` 3.5 秒，之后 0.9 秒）。嵌入方自己打镜像不受影响，照旧由 `--wheels` 挑。
- **v0.4.0 的附件脚本**（[third-party-programs.md](third-party-programs.md) 的“出附件”）：`tools/release/` 能出带 wheel 的程序包附件与对应源码附件。wheel 与它的源码、许可的对应写在 `components.tsv`（再加一个 wheel 只加几行），`check.sh` 拦下没有行的文件、指不到的许可文本、缺的或 sha256 不符的源码、与 `SHA256SUMS` 对不上的 wheel。用最终的程序包 `apps-d7.tgz` 在工作站试做两遍，逐字节相同：程序包附件 98,992,937 字节（686 个文件，23 个 wheel），源码附件 833,515,520 字节（393 个文件）；发版当天换上发版回归生成的 `node.jsexe` 与发版的那棵树再出一遍。
- **精简 box 的符号链接**（[lite.md](lite.md) 的“文件”）：下游报“精简 box 里经一个指向挂载目录的符号链接写文件，报成功，内容却哪里都找不到”。根因在 just-bash：它的内存文件系统只在读的时候解析符号链接，写的时候按写出来的路径原样存，挂载层又按路径前缀挑文件系统，所以不只是指进挂载的链接，连指向内存里目录的链接也一样（`ln -s /root/dir /tmp/l; echo x > /tmp/l/f` 之后 `f` 谁也读不到）。上游 3.6.1 没有改。h5box 在它的挂载层上加了一层，先把路径按链接解析好再分发：经链接的读写落在它指向的地方，指进挂载的经过句柄（只读、要授予、句柄拒绝的照样拒绝）；`cp` 不带 `-r` 时复制链接指向的文件（just-bash 自己的一律复制链接本身）。v0.3.0 及以前有这个问题。
- **精简 box 里 `cp`、`mv` 覆盖挂载目录中已有的文件**（[lite.md](lite.md) 的“挂载目录”）：核对上一条时实测发现，v0.3.0 及以前目标已存在、源或目标有一个在挂载里时，这两个命令一律以 `cannot safely determine whether … are the same file` 拒绝（just-bash 判同一个文件要 `stat` 给文件身份，挂载的目录没给）。现在给了（挂载点加路径），覆盖照常，复制到自己头上认得出来。同一个目录挂在两处的情形见下一条。
- **同一个目录挂在两处不再毁文件**（[local-dir.md](local-dir.md) 的“同一个目录挂在两处”，[lite.md](lite.md)）：v0.2.0 起，同一个目录挂在两处、或一个目录和它的子目录各挂一处时，把文件复制或移动到它自己在另一处的路径，完整 box 里 `mv` 删掉文件、`cp` 把内容写成等长的 0 字节且退出码 0（一处只读也挡不住），精简 box 里 `mv` 删掉文件。现在挂载时认出重叠（句柄的 `isSameEntry()`、`resolve()`，宿主目录的真实路径；页面服务的句柄由页面比），放进一组：
  - 一个文件经哪处都是同一对设备号与 inode 号（精简 box 是同一个身份），`cp`、`mv` 报 same file；跨这种挂载把文件改名到自己头上什么也不做（BusyBox 的 `mv` 不比较就删目标，靠这一条）。
  - 组里一处的改动落定后另一处马上知道，对存储的操作排成一队。以前两处各有缓存、互不告知：另一处最多 1 秒后才看到，其间经另一处追加同一个文件会盖掉先写的，刚建的文件 `mv` 到它在另一处的路径在精简 box 里照样被删；Node 的宿主目录（挂载时整棵读入）上另一处一直看不到新建的文件。
  - `DirHandleLike` 多了可选的 `isSameEntry()`、`resolve()`：自己写的句柄要把同一个存储挂在几处时实现它们。只读、写要授予仍各挂载各算，不重叠的挂载照旧。余项见“性能与已知限制”。
- **截图的大小**（[architecture.md](architecture.md) 的“截图”）：下游报“默认的视口截图只有 1 像素宽，整页的正常”。复现出来是被截的 iframe 当时只有 1 像素宽（藏起来的预览）：视口截图照它的大小画，整页按文档的滚动宽度画。照 iframe 的大小画是本意，没改；一并查出的四处不对的改了：没显示或没有大小的 iframe 以前悄悄交一张 1 × 1 的图，现在 `EINVAL` 并写明它几乘几；视口宽或高是 0 时以前截成整页，现在同样 `EINVAL`；没写 doctype 的页面（怪异模式）视口截图以前是整页的高，现在是视口；端口方式那个看不见的 iframe 以前会被嵌入页面的样式表改掉大小甚至显出来（`iframe { max-width: 100% }` 之类），现在样式都带 `!important`、不出滚动条，载入后核对大小。预览不在眼前时用端口方式截。
- **镜像里不再带只供测试的两个大程序**：`musl-dl`（v0.3.0 起）与 `dltest`（第 2 步起）用 `-rdynamic` 链接、带着整个 libc（744 KB、813 KB），原先照“内核的测试程序进每个镜像”的办法进了 `/opt/tests`；现在放在 `tests/programs/bin/dl/`，由用到它们的测试自己放进盒里。只有自带 toolbox 的镜像从 971.7 KiB 回到 233.5 KiB（239,083 字节；v0.3.0 是 593.5 KiB）。

门槛的稳定性、已知的偶发与演示：

- **门槛现在是稳的**：各道同时跑之后机器负载高，一批以前碰不上的偶发失败露了出来，当时在最后的代码上连跑 7 轮只有 4 轮全过。逐条查到根因并修掉之后，工作站默认配置下门槛连跑 10 轮全过（每轮 6.1–7.1 分钟，轮与轮之间插着别的回归），整套 2 轮也过。修掉的是：
  - 测试自己的竞争（6 种）：ffmpeg 的信号用例按固定 2 秒发信号、它的 `http://` 用例不等服务器监听、make 用例比 `-j2` 两行输出的先后、worker 里在子进程的 `exit` 而不是 `close` 时读输出、列树时碰上浏览器步骤的临时文件、`/dev/webcodecs` 协议检查靠假编解码器够慢来碰“排空中”的状态。
  - 产品缺陷（5 处，都是并行之后才露出来的）：
    - agent 的 shell 会话中止一条命令时，结束它的后台进程带出来的输出（连同 BusyBox ash 被信号打断读时写的一个换行）进了下一条命令。现在输出只按标记归属，不再按时间。
    - 本地目录挂载：盒外换了文件、盒里的程序抢在核对之前打开了它时，这次变化不算外部修改，git 索引不重读。现在不论盒子先从哪里看到都算。
    - 本地目录挂载：目录在盒外被换成另一个（改名互换）后，盒子一直显示旧目录的内容。现在重读它和读过的下级；盒子自己建、自己挪的目录不因此多列一次。
    - Node 的 worker 线程发完消息随即结束时，内核可能先收到“结束”，把它之前发的消息丢掉。
    - 新线程起动之前收到别的线程的广播，会把它当成起动消息而起不来。
- 后来修掉的：Chromium 里 ffmpeg 用浏览器的 Vorbis 解码器时偶尔多出 832 个样本（共见到 7 次）。浏览器在输入到头之前就交出最后一个输出时，末尾的填充没人认领；改了补丁、重编了 ffmpeg，修之前同一步连跑 100 遍出 10 遍，修之后 0 遍（[testing.md](testing.md)）。
- v0.3.0 之后查清并修掉的：Node 经 TLS（Wisp 网关）上传 16 MiB 偶发“状态 200、正文为空”（工作站 Chromium、WebKit 各 1 次，本机高负载下约五分之一），见下面“v0.3.0 之后”的网关一条。
- 还留着的：Firefox 的内容进程在 600 个进程一步偶尔崩溃（已知的缺口，11-20 的十来轮整套里 2 次，那一道整道复跑通过）；Next.js 的开发服务器在更紧的配置下有过 1 次没在时限内起来；WebKit 一页的内存额度（600 个进程一步每轮都败，`40-http` 偶发）。
- 目录互换那一条剩下的空子：浏览器悄悄丢了记录（也没有说自己漏了）时，盒子自己建的目录之后被外面换掉，要到下一次相关的通知才重读（[local-dir.md](local-dir.md)）。
- 失败的处理办法（不自动重试、已知的单独复跑并记一次）、归类与逐轮的表在 [testing.md](testing.md)。缺夹具而没跑的浏览器步骤现在登记为带原因的跳过，汇总里看得到。
- 演示已更新到 v0.3.0（2026-11-20；6f3c907，照 README 建：`npm ci`、release 的程序包解进 `demo/apps`、`npm run build`；构建出的 `dist` 与发布件逐字节相同，镜像 53,505,948 字节）。对真实站点的检查（`tests/e2e/demo-smoke.mjs`，经网关）在它上面重跑：Chromium 页面模式 86/86（275 s）、frame 模式 25/25（67 s），Firefox 页面模式 86/86（353 s），都是一次通过（更早的 2b6d549 那版有过一次外部站点偶发：经网关连 expired.badssl.com 被拒、重跑通过）。
- 免网关的 fetch 网络对真实站点（7ff9a5b 的演示，[fetch-network.md](fetch-network.md)）：页面注入 OpenAI 密钥的路验证通过（box 不带密钥，服务器回 401，错误里的密钥掩码是页面加的占位密钥）；GitLab 的 REST 归档接口跨域通过但回 406，没拿到归档，原因没查；codeload 与 github.com 的归档链接被工作站的出口代理拦下，那台机器上测不了，不算产品的结果。
- 各组的说明、WebKit 的缺口与它们的数字在 [architecture.md](architecture.md) 的“浏览器差异”。

## 与 BrowserPod 的对照

BrowserPod 是 Leaning Technologies 的产品，按它自己的许可发布，运行时由其托管。下表按它公开的博客和文档整理（2.0 的发布说明 2026-04、深入介绍 2026-05、Rust 支持 2026-08、文档的概览页；截至 2026-11，可能已过时，链接在 [architecture.md](architecture.md) 的“参考与说明”）；本项目是独立实现，没有使用它的任何代码。

| | BrowserPod | h5box（本仓库） |
| --- | --- | --- |
| 内核 | WebAssembly 写的内核，每个 Worker 里一份，系统调用是导入进程序的函数 | TypeScript 内核，独立 Worker，共享内存通道 |
| 用户态 ABI | 自有编译目标 `wasm32-browserpod-linux(-musl)` | WALI 开放规范，上游 LLVM / Rust 工具链 |
| 进程与线程 | 每个进程/线程一个 Worker | 每个进程/线程一个 Worker；进程干净结束后 Worker 留给下一个进程（复用） |
| fork | 编译器插桩 + 异常展开 + 内嵌 Wasm 解释器 | Binaryen Asyncify（预处理步骤） |
| 文件系统 | ext2 块设备镜像，按块流式加载，OPFS/IndexedDB 缓存 | 内存 FS + 按块加载并缓存的镜像 + IndexedDB 持久化（只存差异）；可挂页面的文件、OPFS、用户电脑上的项目目录（读写）；内存里的检查点与回滚，导出为一层镜像、从它启动或克隆 |
| 出站网络 | 经浏览器（HTTP、HTTPS、WebSocket，受 CORS 限制）；或经它的 Edge 网络服务（不受 CORS 限制，任意 TCP，按用量计、有免费额度） | fetch 网络（受 CORS 限制；密钥由页面注入、出站白名单、请求记录；不许跨域的站点可配跨域代理）/ Wisp 网关（开放协议，自己部署，支持 TCP，UDP 按端口放行） |
| Portal | 自动生成的公网随机域名，入站经 Cloudflare Workers | 同源 Service Worker，加可自托管的中继（每个分享一个子域名）；没有托管服务 |
| Node.js | 有：JS 跑在浏览器自己的引擎上 | 实验性：Node 自己的 JS 库跑在浏览器引擎上，绑定实现在本内核之上；npm、https、worker_threads、Vite 8 与 create-vite 的模板、Next.js 16、http2（含 gRPC）、`node:sqlite` 可用，原生插件用 Wasm 版；与页面的隔离靠把 box 放进专用源的 iframe |
| Shell 与工具 | bash、git、BusyBox、curl 等 | BusyBox、bash、git、curl、sqlite3、GNU 用户态（coreutils、grep、sed、findutils、gawk、tar、make 等）、jq、rsync、ssh、ripgrep、fd 自己编译并验证；另有 Lua / Vim |
| Python / Rust / Go | Rust 已支持、Python 初步支持（2026-08）；Go 在 2026-04 的路线图上 | Python 已跑通（CPython 3.14）；Rust 程序在盒外用上游目标编（ripgrep、fd），盒内没有编译器；Go 未做 |
| 给 AI agent 用 | （未对照） | `box.exec`、`h5box/agent` 的会话与文件工具，接 Claude、OpenAI、通用函数工具；页面发起的远程通道与 MCP；资源上限；快照与回滚；审计记录；嵌入方注册的宿主命令 |
| 许可与源码 | 按其文档：Community Licence 可免费使用（含商用），自托管需 Enterprise Licence | Apache-2.0，源码全部在本仓库 |

## 性能与已知限制

在无头 Chromium 里测得的数量级（仅供参考，机器不同会有差异；多数行是早先用 `/opt/tests/bench` 量的，连着起进程两行是 Worker 复用之后用 `procstart-bench.mjs` 量的，见 [process-start.md](process-start.md)）：

| 项目 | 数值 |
| --- | --- |
| 启动到 shell 就绪 | 约 60–110 ms |
| 一次系统调用往返 | 约 3 µs |
| tmpfs 文件读写 | 约 400 MiB/s |
| 进程间管道 | 约 280 MiB/s |
| `fork` + `exit` + `wait`（早先量的） | 约 10 ms |
| bash 里连着 fork + exec `/bin/true`（200 次 1065 ms） | 每个约 5 ms（复用之前约 14 ms） |
| 页面连着起 `/bin/true`（50 次 123 ms） | 每个约 2.5 ms（复用之前约 10 ms） |
| 信号送达正在计算的线程 | 约 0.2–0.7 ms |

下载体积（提交 1eb313c 的构建，即 v0.3.0 的代码；`npm run build` 的产物已 minify，括号里是 gzip -6 之后的大小；“启动到 shell 就绪”是脚本的原始大小加镜像的读取量，镜像本身按块压缩）：

| 内容 | 体积 |
| --- | --- |
| 运行时的三个脚本（`h5box.js` 79.0 KiB、`kernel.worker.js` 407.0 KiB、`process.worker.js` 58.6 KiB） | 544.5 KiB（189.8 KiB） |
| 启动到 shell 就绪（只有自带 toolbox）：再加镜像的第一个请求 256.0 KiB（镜像共 593.5 KiB，607,765 字节） | 约 801 KiB |
| 启动到 shell 就绪（BusyBox 默认系统）：再加镜像的三个 Range 请求 929.9 KiB（演示镜像，Chromium 冷缓存），主要是 shell 本身 | 约 1.44 MiB |
| `frame` 模式另加的页面与脚本（`frame.html`、`frame.js`） | 13.9 KiB（6.1 KiB） |
| Portal 的 Service Worker（`portal.sw.js`） | 22.2 KiB（9.6 KiB） |
| 预览页截图的脚本（`portal.capture.js`，只在截图时由被截的页面载入） | 298.1 KiB（102.0 KiB） |
| agent 层（`dist/agent.js`，嵌入方用到才加载） | 138.1 KiB（49.1 KiB） |
| 精简 box（只在回退时下载：`lite.js` 21.3 KiB、`lite.worker.js` 1.25 MiB） | 1.27 MiB（370.2 KiB） |

比 v0.2.0 的表（5ad3112：三个脚本 522.4 KiB（181.9 KiB），两种启动约 755 KiB、1.42 MiB）大的：`h5box.js` 62.9 → 79.0 KiB，`kernel.worker.js` 401.2 → 407.0 KiB，`frame` 的两个文件 11.7 → 13.9 KiB，`portal.sw.js` 18.3 → 22.2 KiB，`agent.js` 124.8 → 138.1 KiB，新增 `portal.capture.js`。只有 toolbox 的镜像从 232.9 KiB 变成 593.5 KiB，多的几乎都是动态装载第 1 步的测试程序 `/opt/tests/musl-dl`（743,560 字节，gzip 后 359 KiB；内核的测试程序照例装进每个镜像）。启动不读它：仍是一个请求，只是从“整个镜像”变成镜像开头的 256 KiB，所以这一行多的约 46 KiB 里脚本占 22 KiB、镜像占 23 KiB。带 `demo/apps` 全部程序的演示镜像 53,505,948 字节（51.0 MiB，6127 个条目），Chromium 冷缓存启动到 shell 的提示符只读其中 929.9 KiB（3 个 Range 请求，照 `tests/e2e/image-bench.mjs` 的做法量的）。

根文件系统是一个 `.h5img` 镜像：启动只取头和索引（第一个请求 256 KiB，索引之后紧接着就是 shell 的开头），文件在第一次打开时按 256 KiB 的压缩块下载并缓存（版本 3：每块按索引里的 SHA-256 核对，缓存里对不上的丢掉重取；嵌入方给了摘要时头和索引也核对）；刷新后只发一个验证请求，不再下载数据。一万个文件的镜像挂载约 50–75 ms。

已知限制：

- **同时存在的进程数约 120 个。** box 默认最多 96 个进程、256 个任务（`boot({ limits })` 可改），多出的 `fork` 立即得到 `EAGAIN`。Chromium 每个页面最多允许约 123 个 WebAssembly 内存（每个内存固定占用一大段地址空间，与大小无关）；Firefox 约 1000 个；WebKit 按内存的最大值算总额，默认上限 2 GiB 的进程只能同时有约 23 个。超过后 `fork`/`execve` 最多等 2 秒，仍不够就返回 `ENOMEM`，已有进程不受影响。进程一个接一个运行没有数量限制：退出进程的内存和它的 Worker 都会被回收复用；只有在运行用户代码时被杀死的进程，内存要等浏览器垃圾回收。
- **信号在系统调用边界和循环头取。** 经 `prepare-wasm` 处理的程序在计算中也能进 handler、被 `^Z` 停住、收到定时器信号，延迟约 0.2–0.7 ms；代价通常是 0–5% 的速度（解释器的分派循环最坏约 10%）和 2–4% 的体积。没有循环的长代码段和单条很慢的指令要执行完才取信号；没重新处理的旧二进制仍只在系统调用处取。
- **`fork`/`setjmp` 需要预处理。** 没经过 `prepare-wasm` 的二进制调用 `fork` 会得到 `ENOSYS`，`longjmp` 会终止进程；在信号 handler 里 `fork`/`setjmp` 不支持。`vfork` 等同 `fork`：父进程不等子进程 `exec` 或退出就继续运行，子进程改的内存父进程看不到，靠这两点的程序会出错。
- **fetch 网络的限制**：只有 HTTP/1.1（客户端提供 h2 也协商成 HTTP/1.1）；请求体整体缓冲（至多 128 MiB），响应没有 `Content-Length`；看不到真实的重定向状态码（一律 302）和浏览器不暴露的响应头；没有 cookie；只能到允许跨域的服务器，git 本身（clone、fetch、push）要跨域代理或网关；别的 TCP 协议（ssh、数据库、SMTP）和 UDP 都要网关；每个 TLS 连接 fork 一次 tlsproxy（至多 32 个名字同时有）；fetch 网络开着时，对默认证书包就地的改动不持久化（长期的 CA 放 `/usr/local/share/ca-certificates/`）。
- **经网关的出站网络**：UDP 要网关显式放行目的端口（`--allow-udp`，默认关、有限速），端口没人听这类 ICMP 错误报不出来；没有 ICMP、IPv6（`ping` 不可用）；没配网络后端时 `connect()` 到 box 之外返回 `ENETUNREACH`。域名在网关一侧解析，box 里看到的是 198.18.0.0/15 的替身地址，不存在的名字要到连接时才报错；MX、TXT 这类记录要给内核配上游解析器（`network.dns`，查询经 TCP 走网关）才查得到，A 记录仍是替身地址。经 Wisp 时没有半关闭（`shutdown(SHUT_WR)` 对端收不到），连接是否成功要到读写时才知道；下行流量只有 Chromium 能反压，其他浏览器里读得慢的连接会占用内存。外部主机不能主动连进 box。
- **进程之间不共享内存。** 各进程的内存相互独立：`MAP_SHARED` 映射是各进程自己的副本（可写的文件映射在 `msync`、`munmap` 和退出时把变了的字节写回文件，继承下来的匿名共享映射在 `fork` 后各自独立），`shmat` 返回 `EOPNOTSUPP`，`shm_open` 和 `sem_init(pshared)` 返回 `ENOSYS`，`PTHREAD_PROCESS_SHARED` 返回 `ENOTSUP`；两个活着的进程对同一文件相冲突的共享映射（至少一方可写），后来的得到 `ENODEV`（SQLite 的 WAL 因此只在独占锁下用，见 [node-sqlite.md](node-sqlite.md)），`fork` 继承来的拒绝不了。命名信号量、文件锁和经套接字传描述符由内核实现，不受影响。
- **尚未实现**：`splice`/`tee`、`SO_PEERCRED`、`AF_NETLINK`、`capget`、`memfd_create`、实时调度类、WASI 程序（加载时明确拒绝）。未实现的系统调用返回 `ENOSYS`。
- **报告的内存是个设定值。** `free`、`/proc/meminfo`、`sysinfo` 报告的总量默认 2 GiB，可用启动选项 `memory` 改；它本身不限制什么，要真的限制用 `boot({ limits: { memoryBytes } })`（报告的总量取两者较小的）。
- **资源上限的限制**：内存到顶时只让分配失败，不杀进程；默认只限进程数和任务数，跑不可信的负载要同时设 `memoryBytes`（Node 宿主下 fork 炸弹的内存没有别的兜底）；浏览器里量不到 JS 可执行文件（Node）的堆，只有 Node 宿主能给它设堆上限；文件字节只计内存文件系统里 box 自己写的。
- **agent 工具的限制**：shell 会话的输出不是终端（vim、less、top 不能在 bash 工具里用），要 bash 或 BusyBox 的 shell；远程通道拥塞时输出事件会丢一部分（最终结果完整），断线时被打断的调用结局未知；开着 exec、shell 或 jobs 时，路径限制不构成边界；grep 的正则是 JavaScript 的，没有防回溯，构造的行或很长的行会让一次匹配算上数秒，时间上限要等这一行算完才生效（见 [agent.md](agent.md) 的已知限制）；超过形状上限的通配被拒绝，要模型拆开重试；广域网上没量过。
- **BusyBox 里还不能用的**：`logread` 和 `syslogd -C`（要共享内存）、`ip` 系列（要 netlink）、`ifconfig`、`init`；需要设备的 `hwclock`、`lspci`、`fdisk`；需要 ICMP 的 `ping`。`wget` 访问 https 用的是 BusyBox 自带的 TLS，不校验证书（要校验用 curl）。另有 58 个选项没有编进去（硬件、控制台、网卡相关）。
- **bash 的限制**：`time` 的 user 时间是近似值；`printf` 内建命令用 double 而不是 long double。
- **Python 的限制**：`multiprocessing` 里要共享内存的 `Value`、`Array`、`shared_memory`、`Barrier` 不能用，其余（三种启动方式下的 `Pool`、`Queue`、锁、`Manager`）可用；经 C 代码的深递归（很深的嵌套 JSON、递归的 `__repr__`）在浏览器里几百层就以 `SIGSEGV` 结束进程而不是抛 `RecursionError`，纯 Python 递归不受影响；没有 `ctypes`。
- **盒里的 numpy、pandas、dateutil**（[dynamic-loading.md](dynamic-loading.md) 的第 4 步）：
  - python-dateutil 的 `tz.gettz()`（pandas 的 `"dateutil/…"` 时区）只读时区文件里 32 位的那一段：到 2037 年都对，2038 年起给全年标准时间。标准库的 zoneinfo（pandas 默认用它）没有这个年限。
  - pandas 的 `compression="zstd"` 要 zstandard 包，没编；用标准库 `compression.zstd` 的文件对象读写可以。`.bz2`、`.xz` 按文件名直接可用。
  - numpy 的两个参数的 ufunc 对超出 32 位的 Python int 报 `OverflowError`（`np.add(2**40, 1)`：Python int 按默认整数算，盒里是 int32），先转成 `np.int64` 或放进数组。
  - numpy、pandas 的 C++ 部分没有异常（这两个 wheel 仍不带异常编）：容器长不动（内存不够）时进程中止而不是 `MemoryError`；WebAssembly 没有浮点异常的状态位，溢出、无效运算的警告不出现。pyarrow、scipy 还没有。
  - 一个进程最多装 255 个库（numpy、pandas、Pillow、lxml 的扩展全部 import 是 76 个，都装得下）；超出的那个 import 得 `ImportError`、解释器照常。之前编的 `python3.wasm` 仍是 63 个。
  - Pillow 没有 lcms2、libtiff、Raqm、libimagequant（没有 `ImageCms` 与 LAB 转换、TIFF、复杂文字排版），JPEG 不带 SIMD；lxml 读 `.gz` 要传 `decompress=True`（libxml2 2.15），写不出 GBK、GB18030、Big5、EUC-KR（musl 的 iconv 只把它们转成 Unicode；读带声明的文档照常，写可以 `tostring(encoding="unicode").encode("gbk")`）。两个包比原生慢 2–4 倍。
  - matplotlib 没有图形界面的后端（Agg、SVG、PDF、PS 可用）；自带的字体没有中日韩字形，要显示中文得由嵌入方把字体放进镜像（`mkrootfs --extra`）或用 `font_manager.fontManager.addfont()` 加（[images.md](images.md) 的“字体”）；字体缓存随镜像带上，只对 HOME 是 `/root` 的进程有效（别的照旧现建一份），盒里后加的字体要 `addfont` 或删掉缓存；位图大到缓冲区超出 32 位时得 `MemoryError`；`pip uninstall matplotlib` 留下一个空的 `mpl_toolkits` 目录（Linux 上也一样）。
  - Rust 写的扩展里 panic 时整个进程以 `SIGABRT` 结束（原生是能接住的 `PanicException`）；pydantic 一族的测试集里走不到。orjson（许可含 MPL-2.0）、cryptography（要 cffi 与 libffi）没有。
- **C++ 异常的限制**（[dynamic-loading.md](dynamic-loading.md) 的第 5 步）：没人接的异常先跑完一路上的析构函数再 `terminate`（Linux 不跑）；catch 块里、异常带着跑的析构函数里 `fork` 得 `ENOSYS`、`setjmp` 被拒；带异常的共享库不能 `--side-asyncify`；一个库的 catch 块里调另一个库做 `throw;` 找不到当前异常（没测）；不带异常编的代码跨库的 `typeid` 仍按地址比。整套做法依赖引擎“陷阱的错误对象 `catch_all` 接不住”的行为，规范里没找到依据，单元测试与浏览器步骤每次先查引擎。
- **Node.js 不在沙箱内。** WebAssembly 程序只能调用内核；JavaScript 可执行文件（Node 运行时就是一个）却在 Worker 里以它所在的源的权限运行，box 里任何程序都能写一个再执行，从而读写这个源的存储、绕过出站网络策略直接联网。所以默认关闭，执行它得到 `EACCES`；用 `jsExecutables: true` 开启前，要么信任 box 里的内容，要么用 `boot({ frame })` 把 box 放进专用的源（[architecture.md](architecture.md) 的“隔离的源”）。
- **Node.js 的其他限制**：浏览器里 JS 进程没有内存上限（Node 宿主下每个进程的堆默认限 2 GiB，超出按 `SIGKILL` 结束），内存用尽通常让整个标签页崩溃；用到 `http` 的 node 进程占一个 WebAssembly 内存（llhttp），用到 `crypto`、TLS、Brotli、Zstandard 或 HTTP/2 的再占一个，都算在进程数的额度里；Portal 的预览只说 HTTP/1.1，明文 HTTP/2 的服务器在预览里打不开；`dgram` 发往 box 外要网关放行端口；`vm` 的新上下文只是近似；worker 线程不能接收 socket 和 server。
- **前端工程的限制**：没有 wasm32 构建的原生依赖要靠替身（见上文），替身第一次用到时要连 registry（lightningcss-wasm 约 4 MB，TypeScript 6 约 5 MB，esbuild-wasm 约 4 MB，`@rollup/wasm-node` 约 1 MB）；TypeScript 7 的项目实际由 TypeScript 6.0 检查（选项和检查项对齐，报错文字可能不同）；history 模式的前端路由只在预览 iframe 里对应用透明：在顶层标签页里打开 Portal 地址时应用仍看到路径前缀 `/__portal__/<box>/<端口>/`（经中继分享的地址在根上，不受影响）；Portal 文档里同源的子 iframe、右键“在新标签页打开”的导航认不出来，会落到宿主的服务器；嵌入页面用脚本把正在显示预览的 iframe 导航到自己的同源地址，会被当成 Portal 内的导航；经中继分享 Vite 的开发服务器要让它接受中继的域名（演示页配了中继时已经替它设好 `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS`，自己嵌入时要自己设或配 `server.allowedHosts`）。
- **近似实现**：`epoll` 的边沿触发可能比 Linux 多报（不会漏报），`EPOLLEXCLUSIVE` 不做互斥唤醒；`inotify` 对多个硬链接的文件只向第一个链接所在的目录报事件，`IN_DELETE_SELF` 在 `unlink` 时就发出；pty 主端到从端方向没有流控，最多 256 个终端。
- **挂载的近似**：bind 挂载的效果接近 rbind；只读 bind 只拦截创建文件和写方式打开；`nosuid`、`nodev`、`noexec` 只记录不生效。`signalfd` 读到的信号信息里没有发送者。
- Portal：请求体仍整体缓冲；经 Service Worker 的 `fetch()`，Chromium 会把响应体整份读进内存（`box.fetch` 的流是有界的）；页面内的 WebSocket 垫片不覆盖页面创建的 Worker、非 HTML 入口，以及既不允许本源脚本又没有 nonce 的 CSP；公网分享（`box.share`）要求页面一直开着，只有 HTTP/1.1，单个连接的吞吐受每个往返 512 KiB 的限制（往返 50 ms 时约 10 MB/s），box 里看不到访客的地址。`frame` 模式下 Portal 的 URL 只在嵌入页面的 iframe 里有效（浏览器按顶层站点给存储和 Service Worker 分区），而且 Portal 页面是普通网页，不受 frame 的网络策略约束：嵌入方自动加载它，box 里的程序就能借它任意联网；`enablePortals({ csp })` 追加的 CSP 挡得住写得不小心的页面，挡不住存心绕过的（导航带走数据、WebRTC、注销 SW 等，见 [architecture.md](architecture.md) 的“嵌入方追加的 CSP”）。这条策略一个源只有一条：同一个源上的 box 都用最后一次 `enablePortals()` 给的（给了另一条或不给都算；被换掉的 box 在 `onLog` 收到 `warn`），要不同的策略就分到不同的源；它要不放行同源的 worker 脚本（`worker-src 'none'` 或只放 `blob:`）才守得住，否则预览页能重新注册 Service Worker 把它换掉（这样的策略 `enablePortals()` 会记 `warn`）；换策略时预览页正有请求在途的话，Chromium 里接下来第一次导航可能卡住，Firefox、WebKit 里那一刻的请求落空，重新载入即可。
- **浏览器**：自动测试在 Playwright 自带的 Chromium、Firefox、WebKit（都是 Linux 构建）里跑，数字见上面的[回归与各浏览器](#回归与各浏览器)。Chromium、Firefox 全部通过。WebKit 只作记录：速度已与 Chromium 同级，npm 也能经 HTTPS 装包；多线程进程起第一个线程时内核预留内存、预留过的大内存回到池子里循环之后，rg、fd 连跑的卡死没有了（10 遍里 0 遍，之前 1/10），盒内 curl/git 一组也快了（各步合计 33.8 → 25.9 秒）。剩下的问题在 WebKit 自己：共享内存增长时恰好碰上正在建或拆的实例，页面会崩溃（最近一轮没有出现，那一处没修）；一页能同时持有的共享内存按上限算额度，一个页面里长时间起很多进程、或多个 box 并存时会内存吃紧（最近一轮没过的步骤多属这一类）；程序自己代码的调用栈帧没有文件位置；WebCodecs 的 AV1 编码会让页面崩溃、VP9 画面不对。Firefox 的 `frame` 模式能用但终端输出慢（约 4 倍），也不支持 `Document-Isolation-Policy`（用 frame 时嵌入页面仍要隔离）；机器负载高时 Firefox 的内容进程会偶发崩溃（进程频繁起止、关掉一个 box 的时候；Firefox 里的原因没查清），现在进程的 Worker 晚 100 毫秒结束、关 box 时内核先收尾，同样负载下 30 遍测试从崩 10 遍降到 0 遍。各 Worker 读到的时钟相差几十微秒，进程读到的时间与内核给文件盖的时间可能前后差这么多。真正的 Safari（macOS、iOS）和各家的移动版没有测，WebKit 的结论只对 Playwright 的构建成立。细节和数字在 [architecture.md](architecture.md) 的“浏览器差异”。
- 文件系统在内存里，单个文件上限 2 GiB（外部存储上的文件不在内存里，不受此限）；持久化是按文件整体保存的，不保存属主，硬链接恢复成各自独立的文件；它存在 box 所在的源上，同源的 JS（Portal 页面、JavaScript 可执行文件）写得到，恢复只放回 `persist` 的树里的记录，但树里有登录 shell 执行的 `~/.profile`，摘要钉不住它（要钉住就不开持久化、改用带 `snapshotSha256` 的快照，见 [architecture.md](architecture.md) 的“启动时读、同源 JS 写得到的东西”）。来自镜像的文件第一次使用时整份读入内存。镜像更新后，用户改过或删掉的系统文件会一直盖住新版本。
- **镜像格式与摘要**：这一版写的是 `.h5img` 版本 3，v0.1.0 的 `dist` 读不了（`unsupported version 3`），`dist` 与镜像要一起换；新的 `dist` 照常读版本 1、2 的镜像与快照，但它们只有 CRC-32，带摘要时以 `EINVAL` 拒绝（要钉摘要就用新工具重打）。不给摘要时块仍按索引核对，但同源的 JS 能把缓存里的头、索引连同块一起换成另一个镜像的。摘要要放在 box 的源之外（[snapshots.md](snapshots.md) 的“格式与完整性”）。
- **`frame` 没了的判定**：iframe 被摘出文档、重新加载时当即判定；进程崩溃、被导航走时前台 10–11 秒才判定（后台每分钟一眼时 3–4 分钟）；`frame.js` 比 `h5box.js` 旧时只有前两种判定，`enablePortals({ csp })` 以 `EOPNOTSUPP` 拒绝（`portal.sw.js` 旧时 `enablePortals()` 等 10 秒后同样拒绝），所以 frame 的源上的 `dist/` 要与嵌入方打包的 `h5box.js` 同一版本。
- **同一个目录挂在几处的余项**（[local-dir.md](local-dir.md) 的“同一个目录挂在两处”）：两处同时开着同一个文件各写各的，后写回的覆盖先写回的。认不出重叠的两处照旧是互不相干的两个文件系统，`cp`、`mv` 到文件自己在另一处的路径仍会清空或删掉它（v0.2.0、v0.3.0 里所有重叠的挂载都如此）：自己写的句柄没实现 `isSameEntry()`、`resolve()` 又不是同一个对象；完整 box 不用 frame 时浏览器的句柄与自己写的句柄之间；Node 里宿主目录与句柄之间。Node 运行时的 `fs.cpSync` 不比较路径（复制到自己时不报错，内容不变）。
- **外部存储的限制**：页面的文件、OPFS、宿主目录挂载时读整棵目录树，挂载期间外部对目录的改动 box 看不到（本地目录不同：按需读、过期后核对，外面的改动看得到，见 [local-dir.md](local-dir.md)；用户磁盘上的目录只有 Chromium 能挂，`local` 子目录卸载或刷新后要重装）；不存权限、属主和时间（`chmod`、`chown`、`utimensat` 成功但不改，同 vfat），没有符号链接和硬链接；`rename` 不是原子的；页面选中的文件只读；同一个 OPFS 目录同时只能挂进一个 box；WebKit 的 OPFS 配额约 1000 MB，每个文件至少占约 1 MiB、大文件最多按两倍计，删掉的文件不退还用量；Firefox、Chromium 在 OPFS 上建大量小文件慢（每个几到几十毫秒）。
- **精简 box 的限制**（[lite.md](lite.md)）：不是 Linux、不跑程序，只有模拟的 bash 和它自带的命令，没有 git、Python、Node、网络和后台进程；命令超时或被中止时拿不到已有的输出；输出不流式（管道、`onStdout`、宿主命令都是结束后一次给）；空转的循环里中止要等 shell 的计数上限或截止时间；函数与别名不跨调用；文件在内存里（页面给的目录可以挂进来，但不能嵌套挂载，文件一律 `0755`、没有链接，读一个文件至多 64 MiB）；`seq` 至多给 10 万个数；一个 box 一个 Worker，排在长命令后面的命令过了自己的截止就按超时结束；所有在途命令都过了各自的截止约 10 秒（按单调时钟，到点后再等一轮确认）仍不回答才判为卡死，整个 box 以 `EIO` 失效、要重新启动；Firefox 里逐条执行 shell 语句偏慢（测试用的 Firefox 循环每轮约 0.32 ms，其中约三分之二是调试代理抓异步调用栈的代价，关掉后约 0.1 ms；Chromium 约 0.009 ms），处理大文本的单条命令只慢 1–3.5 倍。
- **FFmpeg 的限制**：没有 AV1 的软件编码（留给浏览器的编码器，经 `/dev/webcodecs`）；不直接读 https 地址（`curl -sL … | ffmpeg -i -` 可用，`http://` 直接可用）；程序 26.9 MB（gzip 9.2 MB），第一次运行时下载；没有汇编优化，所以比原生慢（视频解码单线程约 2.2–2.8 倍，VP9 编码约 3.6–4.5 倍，音频 1.7–3.4 倍）；程序的内存随用随长（小任务 28–50 MiB），只有 WebKit 里内核在多线程进程（ffmpeg、git 等）起第一个线程时让它的内存在已映射的部分之后留出 256 MiB（躲开 WebKit 在多线程进程内存增长时的卡死与崩溃；不计入用量，进程结束后随内存回到池子）；浏览器的编码器旋钮少（没有 B 帧、lookahead 之类），各家还有自己的毛病（WebKit 的 VP8、VP9 不按码率，AV1 会让页面崩溃；Firefox 解码给 RGB、没写颜色的流颜色不对）；线程数默认取浏览器报告的核数，限核的容器里 Firefox、WebKit 报的是宿主的核数，软件 VP8 编码会因线程过多而慢一个量级（用 `-threads` 指定）。

## 路线图

目标是功能与 BrowserPod 对等，并给外部 AI agent 当执行沙箱（项目所有者 2026-11-17 定的方向：agent 的模型循环跑在外面，box 只负责执行）。现状：能跑真实命令行程序的沙箱已经成形；Node.js 能装包、联网、开线程，能照官方文档建 Vite、Next.js 项目；agent 需要的工具接口、命令兼容、不要网关的出站网络、本地目录、资源上限、快照、审计和宿主命令都有了，连着起进程的开销靠 Worker 复用降了下来。第一个版本 v0.1.0 只发 GitHub release、不发 npm，附带预编译的第三方程序包与对应的源码（清单在 [third-party-programs.md](third-party-programs.md)）；v0.2.0 同样只发 GitHub release，是给嵌入方的一批能力（镜像按摘要核对、frame 的健壮性、精简 box 挂目录、自己写的目录句柄、发布件），附 `pack:dist` 打的发布件，程序包沿用 v0.1.0 的；v0.3.0 也只发 GitHub release，又是给嵌入方的一批（Portal 的 CSP 加固、写要授予的挂载、按端口停服务、agent 读图片、预览页截图、文件个数上限），发布件之外重发一份程序包（重编了 unzip 与 ffmpeg，Node 运行时按这一版重新生成）。

| 模块 | 进度 | 工作量（已完成部分的估计） |
| --- | --- | --- |
| 内核补全：`epoll`、pty、`inotify`、内存回收，以及 BusyBox 暴露的缺口（`sendfile`、IPC、挂载、内核日志等） | 已完成；另补了文件锁（fcntl、OFD、`flock`）、rlimit、读目录时边读边删不跳项 | 0.5 份 |
| 工具链与真实工具：LLVM ≥ 21 + wali-musl，BusyBox、bash、git、curl、GNU 用户态与常用工具、Rust 程序 | 已完成（curl、git 含 HTTP/2，没有 HTTP/3；GNU 工具、jq、rsync、ssh、rg、fd 等按需下载；Rust 用上游目标在盒外编） | 1–1.5 份 |
| 文件系统：可按块加载的镜像、覆盖层、OPFS 持久化 | 镜像、按块加载、缓存、覆盖层和整盘持久化已完成；镜像格式版本 3 按嵌入方给的摘要核对镜像与快照的每个字节，按清单打镜像、放嵌入方自己的文件（`mkrootfs --programs`、`--extra`）；持久化只放回 `persist` 的树里的记录（同源的 JS 仍写得到树里的文件）；OPFS 可作为外部存储挂载，没有用作根文件系统的持久化后端；用户电脑上的项目目录可读写挂载（Chromium），嵌入方自己写的目录句柄各浏览器都能挂 | 0.5–1 份 |
| 出站网络：DNS、可自托管的网关（TCP，UDP 按端口放行）、免网关的 fetch 网络 | 已完成：Wisp 网关；fetch 网络（密钥由页面注入、白名单、请求记录、跨域代理的参考实现）；经网关的密钥注入（网关解密）按项目所有者的决定暂不做 | 0.5–1 份 |
| Portal：流式响应、WebSocket、公网中继 | 已完成；中继要自己部署，没有托管服务 | 0.5–1 份 |
| Node.js：用户的 JS 跑在浏览器引擎上，内置模块实现在本内核之上 | npm（真实 registry）、https 与 crypto、fetch（含 Brotli、Zstandard）、worker_threads、`node:wasi`、Vite 8 与 create-vite 的七个模板、vitest、dgram 与 `dns.resolve*`、TLS 会话复用、esbuild 与 Rollup 的替身（Vite 5–7、tsx、tsup）、预览里的前端路由、Firefox 与 WebKit 里与 V8 相容的调用栈、http2（nghttp2，含 gRPC）、原生插件的 Wasm 版、开发者工具里调试、`node:sqlite` 与 better-sqlite3、AsyncLocalStorage 与 Next.js 16；还缺 JS 流上的 TLS 与 HTTP/2、`node --inspect` 的协议端点 | 约 1.4 份（之后的插件、sqlite、ALS 一轮未估） |
| 给 AI agent 当执行沙箱：工具接口、远程通道与 MCP、命令兼容、资源上限、快照、审计记录、宿主命令 | 已完成（快照：检查点、回滚、导出与克隆；审计记录；宿主命令：嵌入方的函数注册成 box 里的命令，远程一端注册以后再做） | — |
| 性能：进程启动、系统调用往返 | 已量（复用之前，[compat.md](compat.md)：Node 宿主里连着 fork 每次约 50 ms，其中等 Worker 32–35 ms，Chromium 里 Worker 1–2 ms 就起来、往返占命令清单墙上时间的 32%）；`fstat`/`fstatat` 的结果已改定长（每次少约 2 µs），等回应的自旋怎么调都不快、没改；进程 Worker 复用已合入（[process-start.md](process-start.md)）：进程结束后它的 Worker 留给下一个进程，连着起进程 Node 宿主里快 2–14 倍、Chromium 里 1.3–4 倍（从页面连起 50 个 `/bin/true`：Node 2196 → 152 ms、Chromium 492 → 123 ms；命令清单在 box 里的总耗时 72 → 36 秒）；Firefox、WebKit 也量了（工作站，bash 里 `/bin/true` ×200：487、388 ms）；只读文件在进程一侧读（租约）排在其后 | — |
| 没有共享内存时的精简回退：`boot({ fallback: 'lite' })` 给一个纯 JavaScript 的模拟 shell（just-bash，按需加载） | 已完成（[lite.md](lite.md)；Chromium、Firefox、WebKit 都验证过）：能挂页面给的目录、认 `#!`、h5box 在别的源上时从 `blob:` 起；挂载套挂载、读镜像里的文件、后台任务没做；用 Service Worker 给页面补隔离响应头的办法不做；把所有进程挤进内核线程的“同线程内核”先不做（项目所有者 2026-11-18 定的） | — |
| 隔离：把 box 放进专用源的 iframe，网络由 CSP 限定 | 已完成（三种浏览器都验证过）；frame 页面带 `Document-Isolation-Policy` 时 Chromium 里嵌入页面不必隔离，没有共享内存时当即报 `EOPNOTSUPP`；iframe 可放进嵌入方的节点，被嵌入页面的 CSP 拦下当即 `EACCES`、起不来 20 秒 `ETIMEDOUT`、frame 没了调用以 `EIO` 结束（`onFailure`）；Portal 页面不受网络策略约束，嵌入方可追加一条 CSP（不是边界） | 约 0.2 份 |
| Python | 已完成（CPython 3.14，含 pip 和 `multiprocessing`） | 约 0.5 份 |
| Firefox / Safari 验证、打包发布 | Firefox 全部通过，与 Node、Chromium 一起是合并的依据（负载高时内容进程的偶发崩溃已缓解）；WebKit（Playwright 的构建）只作记录、不拦合并（项目所有者 2026-11-18 定的）：速度、npm 的 HTTPS、rg/fd 连跑的卡死已解决，剩共享内存增长时的崩溃与一页的内存额度（[architecture.md](architecture.md) 的缺口 2、3）；真正的 Safari、移动端没测；发布：只发 GitHub release，v0.1.0 附预编译的程序包与对应源码，v0.2.0 附 `pack:dist` 打的 `dist` 发布件与 `SHA256SUMS`（程序包沿用 v0.1.0 的附件），v0.3.0 两样都带；发布到 npm 按项目所有者的决定以后再说 | — |
| 媒体：WebCodecs、ffmpeg、大文件 | `/dev/webcodecs`、外部存储的挂载（本地文件、OPFS）、FFmpeg 的移植和它里面由 WebCodecs 支撑的编解码器都已完成 | 约 0.5 份 |
| 动态装载（`dlopen`）与 Python 的第三方原生模块 | 进行中（[dynamic-loading.md](dynamic-loading.md)）：方案与原型已做（numpy 在原型里 import 并算对）；第 1 步工具链已合入（`w12` 镜像：libc 的 `dlopen`、`wali-cc -shared` 编共享库、检查脚本）；第 2 步运行时装载器、第 3 步带动态装载的 Python 已合入（v0.3.0 之后，`w13` 镜像）；第 4 步（编好的 wheel、按清单预装进镜像）已有 numpy、pandas（带 python-dateutil、six）、PyYAML、regex、MarkupSafe、Pillow、lxml；第 5 步 C++ 异常（`d6x` 镜像）已合入，带 kiwisolver、contourpy；第 6 步 Rust 扩展已合入，带 jiter、pydantic-core、rpds-py 与 pydantic 一族；第 7 步把一个进程能装的库放宽到 255 个（`d7l` 镜像）；matplotlib（第 5 步其二）已合入。没有 Fortran 编译器，scipy 不在计划里 | 七步已做，余下按包推进 |

- 盒内不做 C、Rust 编译器：要把整个编译器搬进浏览器（clang 与 wasm-ld 编成 Wasm 估计 30–60 MB，是单独的项目）。程序在盒外编好放进 box（[toolchain.md](toolchain.md)、[toolchain-rust.md](toolchain-rust.md)）。
- 依赖网关的（经网关的密钥注入、HTTP/3、更多 UDP）往后放：项目所有者定了优先考虑不部署网关的场景。
- 中继（`relay/`）和网关（`gateway/`）都要自己部署在一台有公网地址的机器上；中继还需要一个专用域名和通配证书。跨域代理（`tools/cors-proxy.mjs`）可以放在 Workers、Deno、Bun 一类的无服务器平台上。
