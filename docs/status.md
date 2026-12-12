# 现状与路线图

一页总览：现在能做什么、哪里不行、下一步做什么。机制、数字与测法在各专题手册（各行的链接）；逐批的经过、历次回归与已做完的事在 git 历史与各版本的 release 说明里，当前回归规则与已知偶发见 [testing.md](testing.md)，这里不记。

**当前版本 v0.9.0**（12-07 01:42 东八；标签 v0.9.0 在 c086812，[release](https://github.com/h5box/h5box/releases/tag/v0.9.0)）：附 dist 发布件、程序包与 `SHA256SUMS`。
程序包是发版回归所用的 `apps-sc3g-deck-pdf` 加那一轮编出的 `node.jsexe`、`node-amaro.js`（150 个文件）；对应源码附件照常生成、核对，不上传，
大小与 sha256 在 [third-party-programs.md](third-party-programs.md#v090-相对-v080-的改动)。只发 GitHub release、不发 npm（项目所有者定的，以后再说）。
更早的版本看各自的标签与 release 说明；v0.9.0 的 release 说明里的“已知问题”都在下文的已知限制里。

- **随 v0.9.0 发出的**（12-01 至 12-06 合入；行为变化与已知问题见 release 说明）：盒里浏览器、桌面应用窗口与 Portal 的 DIP 隔离（[browser.md](browser.md)）；
  办公程序合一与控制通道（[craft-onebin.md](craft-onebin.md)），表格一律由盒子画框；`posix_spawn` 不经 `fork`、11 个程序去 Asyncify 重编（[process-start.md](process-start.md)）；
  内核监听队列、盒里 Node 与 npm、CPython 的兼容道；内核直接运行 WASI 程序（[wasi.md](wasi.md)）；串口（[serial.md](serial.md)）；新程序“演示”与“PDF”（[toolchain-rust.md](toolchain-rust.md)）；
  发布件的 source map 不再内嵌源码；`box.run` 不丢早到的输出。程序包的改动见 [third-party-programs.md](third-party-programs.md#v090-相对-v080-的改动)。
- **演示站**：首页是桌面、开发者视图在 `/dev.html`（[desktop.md](desktop.md)“演示站的桌面页”）；每批改了代码的提交进主干后跟着换。

## 现在能做什么

### 内核与系统

| 能力 | 状态 |
| --- | --- |
| 进程：`fork`、`execve`、`wait4`、进程组/会话、`#!` 脚本；`posix_spawn` 不经 `fork`（[process-start.md](process-start.md)） | ✅ |
| 线程：`pthread` 所需的线程创建 + futex | ✅ |
| 信号：handler、屏蔽字、默认动作、`EINTR`/`SA_RESTART`、`SIGCHLD`、`SIGPIPE`、定时器；计算中的线程也能收到 | ✅ |
| `setjmp`/`longjmp`（包括跨 `fork`） | ✅ |
| 文件系统：内存 FS、`/dev`、`/proc`、软/硬链接、权限、挂载点、`mmap`、文件锁（fcntl、OFD、`flock`） | ✅ |
| 终端：行规程（规范/原始模式、回显、`^C` `^Z` `^D`）、作业控制、窗口大小；伪终端（`/dev/ptmx`、`/dev/pts`） | ✅ |
| box 内的 TCP / UNIX 套接字（流与数据报）、`poll`/`select`，经 UNIX 套接字传描述符与凭据（`SCM_RIGHTS`） | ✅ |
| `epoll`（水平与边沿）、`eventfd`、`timerfd`、`signalfd`、`inotify`、`sendfile`、`copy_file_range`、`splice`、System V 消息队列与信号量、POSIX 命名信号量 | ✅ |
| `pidfd_open`、`pidfd_send_signal`、`waitid(P_PIDFD)`、`preadv2`/`pwritev2` | ✅（程序要用 `sc2` 起的工具链编；程序包里的 CPython 自 v0.8.0 起就是）；没做 `PIDFD_THREAD`、`pidfd_getfd` |
| 系统管理：1 号进程、内核日志、挂载表与 `mount`/`umount`、`statfs`、主机名、盒内时钟、调度参数 | ✅ |
| 资源上限（[limits.md](limits.md)）：进程的 rlimit；box 的内存、进程数、任务数、文件字节与个数；单条命令连同进程树的内存、任务数、CPU 时间；用量与到顶事件；默认最多 96 个进程、256 个任务，挡住 fork 炸弹 | ✅ |
| 快照（[snapshots.md](snapshots.md)）：内存里的检查点与就地回滚（按文件写时复制），导出为一层镜像、从它启动，`box.clone()` | ✅ |

### 存储与镜像

| 能力 | 状态 |
| --- | --- |
| 根文件系统镜像（[images.md](images.md)）：单文件 `.h5img`、按块压缩、按需下载、本地缓存；版本 3 每块带 SHA-256，嵌入方给了摘要（`rootfsSha256`、`snapshotSha256`、`mountImage(…, { sha256 })`）时核对读到的每个字节；`mkrootfs --programs` 按清单打镜像、`--extra` 放自己的文件、`--wheels` 装 Python 包 | ✅ |
| 外部存储（[architecture.md](architecture.md)“外部存储”）：页面选中的本地文件（只读）、OPFS 目录、Node 的宿主目录挂进 box，就地读写、不进内存；`box.getFile` 取回 `File` | ✅（三种浏览器验到 5 GiB） |
| 本地目录（[local-dir.md](local-dir.md)）：用户选中或拖进页面的项目目录读写挂进 box，外面改了约 20 ms 可见；git 的执行位与符号链接取自索引；`node_modules` 等可留在内存或卷里；嵌入方自己写的目录句柄（`DirHandleLike`）也能挂，`box.invalidate()` 告知变化；挂载可声明“写要授予” | ✅（用户磁盘上的目录只有 Chromium 能挂；OPFS 与自己写的句柄三种浏览器都能） |
| 持久卷（[volumes.md](volumes.md)）：`box.mount(path, { type: 'volume', store, key })` 把目录挂成卷，内容在内存里、改动成批作为一层存进嵌入方给的存放处（附 IndexedDB 的实现），上万个小文件照内存的速度跑；跨刷新保留靠卷，整个系统靠快照；旧的逐文件持久化（`storageKey`、`persist`）已去掉 | ✅（Node、Chromium、Firefox 的回归全过，WebKit 上卷的步骤通过） |

### 网络与 Portal

| 能力 | 状态 |
| --- | --- |
| 出站网络（[fetch-network.md](fetch-network.md)、[architecture.md](architecture.md)“出站网络”）：TCP、UDP 与域名解析。浏览器里两条路：免网关的 fetch 网络（HTTP、HTTPS、WebSocket 交给浏览器，受跨域规则约束；API 密钥由页面注入、不进 box），或自托管的 Wisp 网关（任意 TCP，UDP 按端口放行）；Node 下可直连；出站白名单两条路都管，每个请求有记录；curl、git、npm、pip 不用配置 | ✅（fetch 网络只有 HTTP/1.1 与 WebSocket；不许跨域的站点要跨域代理或网关） |
| Portal（[architecture.md](architecture.md)“Portal”）：box 里监听的端口成页面可访问的 URL（流式响应、SSE、WebSocket；预览里 history 模式的前端路由不用配 `base`）；`enablePortals({ csp })` 追加一条 CSP；`box.stopPortal(port)` 停掉服务连同起它的命令；`box.capturePortal()` 截图 | ✅（同源；`frame` 模式在专用源上） |
| 公网 Portal：`box.share` 经自托管的中继得到公网地址，每个分享一个子域名（[architecture.md](architecture.md)“公网 Portal 与中继”） | ✅（要自己部署中继） |

### 嵌入方用的

| 能力 | 状态 |
| --- | --- |
| JS API：`boot` / `run` / `exec` / 终端 / 文件 / `fetch` / `onPortal`；Node 宿主（[README](../README.md)） | ✅ |
| 隔离的源（[architecture.md](architecture.md)“隔离的源”）：`boot({ frame })` 把 box 放进专用源上的 iframe，box 里的 JavaScript 与 Portal 页面够不着嵌入页，出网由 CSP 限定；frame 带 `Document-Isolation-Policy` 时 Chromium 137 起嵌入页不必跨源隔离；`frame.allow` 按需开放浏览器能力；frame 没了时调用以 `EIO` 结束、经 `box.onFailure` 告知 | ✅ |
| 没有共享内存时的回退：`boot({ fallback: 'lite' })` 给精简 box（[lite.md](lite.md)）：JavaScript 模拟的 bash（just-bash）加内存里的文件，能挂页面给的目录、认 `#!`、用 agent 工具与宿主命令；要内核的接口以 `EOPNOTSUPP` 拒绝 | ✅（Chromium、Firefox、WebKit 都验过） |
| 宿主命令（[host-commands.md](host-commands.md)）：嵌入方的函数注册成 box 里的命令（`boot({ commands })`、`box.registerCommand`），管道、重定向、退出码、Ctrl-C 与超时照常；一次调用约 2 ms | ✅（远程一端不能注册） |
| 审计记录（[audit.md](audit.md)）：`boot({ audit })` 按进程与命令记下执行的程序、改动的文件、出网请求（HTTPS 也归到发起的程序）、监听与到顶、agent 的工具调用；可读、订阅、导出 JSON Lines；是可见性，不是安全边界 | ✅（只在页面内存里，刷新即无） |
| 浏览器能力（[browser-capabilities.md](browser-capabilities.md)）：指针锁、全屏与键盘锁（[display.md](display.md)“指针锁、全屏与键盘锁”）、屏幕常亮、`box.persistStorage()` 请浏览器保留存储；frame 里由 `frame.allow` 打开 | ✅（WebKit 上全屏通过、指针锁跳过） |
| 发布件（[architecture.md](architecture.md)“构建与发布件”）：`npm run pack:dist` 打成可复现的主包 `h5box-dist-<版本>.tar.gz` 与 `SHA256SUMS`，以及 source map 的伴生包 `h5box-dist-<版本>-maps.tar.gz` 与 `SHA256SUMS.maps`（v0.11 起 `.map` 拆进伴生包，可叠解到主包目录），两包都带许可文件与清单 | ✅ |

### 显示、图形与桌面

| 能力 | 状态 |
| --- | --- |
| 显示（[display.md](display.md)）：`box.display.enable()` 之后 Wayland 客户（`wl_shm`、`xdg_shell` 的子集，子表面、弹出窗口、光标、分数缩放）连得上、出帧、收键鼠；`attach(容器)` 把窗口画进页面的 canvas（默认外壳带标题栏与面板）；文本与带类型的剪贴板、拖入文件与文字（盒外拖进来，或从外壳的文件窗口、桌面拖到程序窗口；[display.md](display.md)“拖放”）、输入法（`zwp_text_input_v3`）；嵌入方列窗口、截图、注入输入；显示的模块用到才载入 | ✅（Node、Chromium、Firefox 的回归全过，WebKit 上显示的步骤通过）；没有拖出、键表只有 US |
| 真实的客户：foot 1.28.0、SDL3、LVGL 9.6.0、raylib 6.2、Dear ImGui 1.93.0，示例只在镜像点名时带上（[display.md](display.md)“真实的客户端”、[gui.md](gui.md)）；CJK 字体层按需装（[images.md](images.md)） | ✅ |
| OpenGL ES（[gui.md](gui.md#opengl-es--webgl-2-桥与命令环)）：GL 程序经 `/dev/gpu` 由页面建的 GPU Worker 在 WebGL 2 上画；`libEGL`、`libGLESv2` 静态链接，ES 2.0 与 3.0；一个 box 同时至多 8 个 GPU Worker | ✅（Chromium、Firefox；WebKit 的 Worker 里没有 WebGL 2，EGL 如实起不来、SDL3 退回软件渲染） |
| WebGPU（[webgpu.md](webgpu.md)）：webgpu.h 的程序经同一条命令环调浏览器的 WebGPU，多线程、计算管线、多窗口；Rust 的 wgpu 走 gles 后端或自定义后端 `h5box-wgpu`，eframe 0.37 两种都能（[webgpu.md](webgpu.md#eframe-037-第-4-项)） | ✅（带开关的 Chromium 核对了像素；没有 adapter 时如实失败，两条都开的退回 GL；有 GPU 的浏览器要人测） |
| 桌面（[desktop.md](desktop.md)）：`attach(容器, { desktop })` 给桌面图标、任务栏与启动器（按 `.desktop` 登记）、贴边与显示桌面、文件窗口（就是桌面：回收站、撤销、拖动、预览）、此电脑与属性、记事本、任务管理器、外壳自己的选择框（盒里程序经 portal 的 `FileChooser` 也用它）、网页窗口（`Type=Link` 的页面开在 iframe 里）；只按电脑浏览器做 | ✅（单元、集成、Chromium 页面与 frame、Firefox 页面有测试；Playwright 的 Firefox 够不着跨源 frame，那里只核对像素与接口） |
| 盒里的浏览器（[browser.md](browser.md)）：原版 `playwright-cli`、`@playwright/test` 不改就能操作盒自己的网站（盒里冒充的 Chromium 讲 CDP 的子集，宿主浏览器渲染）；桌面上有浏览器应用；pywebview 后端、`h5box-webapp`、`webview-nodejs` 把本地 Web 服务开成应用窗口（公开的协议 v1） | ✅ Chromium（页面与跨站 frame） |
| 办公与创作程序（[craft-onebin.md](craft-onebin.md)、[toolchain-rust.md](toolchain-rust.md)、[third-party-programs.md](third-party-programs.md)）：“文档”WordCraft 0.18.1、“表格”GridCraft 0.19.1、“演示”DeckCraft、“PDF”PdfCraft 0.23.2，以及“图像编辑”PhotoCraft 0.23.1、“CAD”CADCraft 0.21.0、“三维建模”SolidCraft 0.57.0（`modeling`，504 枚自绘界面图标），7 款各合为单个二进制（桌面、CLI 与每进程 Unix 套接字 `ctl`，配 `/usr/bin/ctl` 助手），简中界面、portal 选择框与剪贴板；后三款优先 WebGPU、自动退回 WebGL 2；PDF 表单仅静态填写 | ✅（Chromium、Firefox 的页面与 frame；CLI 在 Node 也能用；桌面版要 Worker 里的 WebGL 2，WebKit 没有） |

### 外设与媒体

| 能力 | 状态 |
| --- | --- |
| 声音（[audio.md](audio.md)）：`/dev/dsp`（OSS）只播放，经共享内存里的环到 AudioWorklet；`box.audio` 管状态、音量与恢复；SDL3、FFmpeg 不改就出声 | ✅（Node、Chromium、Firefox 的回归全过）；录音、ALSA 没做，真扬声器要人测 |
| 串口（[serial.md](serial.md)）：Web Serial 授权的口成 `/dev/ttyUSB<n>`（热插拔、termios2、TIOCM*），pyserial、esptool、mpremote 能用；入口有桌面菜单、`box.serial`、`boot({ serial: true })` | ✅（Node、Chromium；只有 Chromium 系与 Firefox 151 起有；真设备待测） |
| 媒体编解码（[architecture.md](architecture.md)“WebCodecs 设备”）：`/dev/webcodecs` 让程序用浏览器原生的编解码器（H.264、VP8、VP9、AV1、Opus 等），帧数据只拷一次 | ✅（Chromium、Firefox；WebKit 的 VP9、AV1 有浏览器自己的毛病） |
| FFmpeg 9.0（[architecture.md](architecture.md)“FFmpeg”）：软件编解码与常见容器、滤镜，多线程、SIMD；`*_webcodecs` 用浏览器的编解码器（浏览器没有时打开就失败、可退回软件）；默认 LGPL，可编带 x264、x265 的 GPL 版 | ✅（三种浏览器；软件编解码单线程约是原生的 1/2 到 1/4.5；720p 的 VP8、VP9 编码用浏览器的编码器快约 8 倍、27 倍（Chromium）） |

### 程序与语言

| 能力 | 状态 |
| --- | --- |
| 用户态（[toolchain.md](toolchain.md)、[userland.md](userland.md)）：BusyBox 1.36.1、bash 5.3、curl 8.23（HTTP/2）、git 2.56.1（含 HTTP 传输）、sqlite3、GNU coreutils 等、jq、rsync、ssh、ripgrep、fd，Lua、Vim；第一次用到才下载；`sudo`、`apt`、`docker` 一类给出说明；agent 常发的命令（参考端有工具的 477 条）435 条与 Ubuntu 完全一致（[compat.md](compat.md)） | ✅（91.2%，按权重 93.9%） |
| Python（[toolchain.md](toolchain.md)“Python”）：CPython 3.14，ssl、sqlite3、pip、线程、`multiprocessing`、asyncio；C、C++、Rust 写的扩展经 `dlopen` 装（[dynamic-loading.md](dynamic-loading.md)），编好的 numpy、pandas、Pillow、lxml、matplotlib、pydantic 等由 `mkrootfs --wheels` 装进镜像；演示站开发者视图预装 numpy、pandas，桌面页装上程序包里全部 23 个 | ✅（速度是原生的 1/2 到 1/4） |
| WASI preview1（[wasi.md](wasi.md)）：`wasm32-wasip1` 的程序（C、Rust、Go、Zig、TypeScript 7 的 `tsc.wasm`）加执行权限直接运行，不经盒里的 `node`；wasi-threads 也能起 | ✅ |
| AArch64 程序（[arm64-jit.md](arm64-jit.md)）：内核认出静态与动态链接的 aarch64 Linux ELF，进程 Worker 按需载入 Rust 核心解释并把热代码翻译成 Wasm；`boot({ arm64 })` 默认关，开了默认翻译（`{ jit: false }` 只解释） | 🧪 实验性（默认关；三浏览器 `52-arm64` 已过，未在 ARM 宿主实测） |
| Rust 程序在盒外用上游的 `wasm32-wali-linux-musl` 目标编（[toolchain-rust.md](toolchain-rust.md)）；盒内没有 C、Rust 编译器 | ✅ |
| Node.js（[architecture.md](architecture.md)“Node.js（原型）”）：用户的 JS 跑在浏览器的引擎上，内置模块用 Node v26 自己的 `lib/`；npm（真实 registry）、https、`worker_threads`、`node:http2`（含 gRPC）、`node:sqlite`，Vite 8、Next.js 16、Tailwind 4 能开发与构建；原生插件用 Wasm 版或替身（[node-addons.md](node-addons.md)）。默认关闭（不在 WebAssembly 沙箱内，见已知限制），`jsExecutables: true` 打开 | 🧪 实验性 |

### 给 agent 当执行沙箱

agent 的模型循环跑在 box 外，box 只负责执行，h5box 不调用任何模型 API（项目所有者 2026-11-17 定的方向）。

| 能力 | 状态 |
| --- | --- |
| `box.exec`（超时与中止结束整棵进程树、输出保留头尾）、`box.kill`、`box.terminate`；`h5box/agent`：保持状态的 shell 会话、后台进程、文件工具（读图片、`toolImage()`）与 V4A 补丁，接 Claude、OpenAI 与通用函数工具；镜像里的 `/etc/h5box/agent.md` 告诉模型环境里有什么（[agent.md](agent.md)） | ✅ |
| agent 在服务器上时由页面发起连接提供工具，另有 MCP 服务器（stdio、Streamable HTTP）与多用户边车（[agent-remote.md](agent-remote.md)） | ✅ |
| 桌面工具（[agent.md](agent.md)“桌面工具”）：`desktop_look`、`desktop_input`、`desktop_manage`，默认关；坐标按模型上一张图；一套键鼠两个人用时用户优先（`EBUSY`、`ECANCELED`、`ESTALE`，[display.md](display.md)“输入的来源与仲裁”） | ✅；内置外壳窗口（`files`/`tasks`/`notepad`/`picker`）的内容不在截图里（`attach()` 后 `web`/`browser` 窗口会合成进截图），经 bash 起的程序认不出是 agent 起的 |

## 回归与各浏览器

- **合入 `main` 的依据**：Node 宿主、Chromium、Firefox 全绿。WebKit 跑一遍只作记录，能小修的就修，工程量大或会拖慢别的浏览器的延后、
  记为已知缺口（项目所有者 2026-11-18 定的）。回归是一条命令（[testing.md](testing.md)）：`npm run regress` 由改动算出要跑什么（只改文档不跑，拿不准就全跑），
  `npm run regress:docker` 在工作站上各道同时跑；两档：每批合入前的 `affected`，发版前的整套 `full`（再加 WebKit 与不带程序包的 Chromium）。
- **现在的整套**：v0.9.0 的发版回归（12-07，517c89a3，程序包 `apps-sc3g-deck-pdf.tgz`），六道拦截道第一遍全过：类型检查过，单元 1410/0/1、集成 1689/0/3、
  Chromium 153 558/0/3、Firefox 155 496/0/63、不带程序包的 Chromium 253/0/31（过/败/跳过）；WebKit 26.6 只作记录 438/7/28，没过的 7 条
  已登记在 [testing.md](testing.md#当前未解决的已知偶发与失败)（Wisp 网关一步、外连一步、桌面页缺文件的提示措辞、记事本 frame 的 CSP、任务管理器一步、Portal 隔离（WebKit 没有 DIP）、
  `89-display-portal` 的 frame 一步）；之后各批的门槛见 git 历史。
- **没测的**：真正的 Safari（macOS、iOS）与各家的移动版没有自动测试，WebKit 的结论只对 Playwright 的 Linux 构建成立；手机上只有 Android 的 Edge 手测过（[display.md](display.md)“输入法”）。
- **已知失败与偶发**：去处是 [testing.md](testing.md#失败的归类)“失败的归类”（未解决的偶发清单与处理原则）；各浏览器的缺口与数字在 [architecture.md](architecture.md#浏览器差异)“浏览器差异”。
  失败的测试文件自动复跑一次，复跑才过的单列计数（12-12 起，见 testing.md“门槛处理原则”）。
- **还留着的**（近来常见）：Firefox 的内容进程偶发崩溃（`Target crashed`，缺口 9：`12-worker-reuse`、`72-webcodecs`、`99-display-shell-tasks`，多在六道同时跑时；遇到就单跑那个文件）；
  WebKit 的缺口 3（任务管理器一步起不满 40 个进程）与缺口 20（见已知限制“浏览器”）；满载下的计时类断言。

## 与 BrowserPod 的对照

BrowserPod 是 Leaning Technologies 的产品，按它自己的许可发布，运行时由其托管。下表按它公开的博客和文档整理（2.0 的发布说明 2026-04、深入介绍 2026-05、Rust 支持 2026-08、4.0 的发布说明 2026-11-16、文档的概览页；截至 2026-12，可能已过时，链接在 [architecture.md](architecture.md) 的“参考与说明”）；本项目是独立实现，没有使用它的任何代码。

| | BrowserPod | h5box（本仓库） |
| --- | --- | --- |
| 内核 | WebAssembly 写的内核，每个 Worker 里一份，系统调用是导入进程序的函数 | TypeScript 内核，独立 Worker，共享内存通道 |
| 用户态 ABI | 自有编译目标 `wasm32-browserpod-linux(-musl)` | WALI 开放规范，上游 LLVM / Rust 工具链 |
| 进程与线程 | 每个进程/线程一个 Worker | 每个进程/线程一个 Worker；进程干净结束后 Worker 留给下一个进程（复用） |
| fork | 编译器插桩 + 异常展开 + 内嵌 Wasm 解释器 | Binaryen Asyncify（预处理步骤） |
| 文件系统 | ext2 块设备镜像，按块流式加载，OPFS/IndexedDB 缓存 | 内存 FS + 按块加载并缓存的镜像 + 持久卷（按层增量落盘，存放处由嵌入方给，如 IndexedDB）；可挂页面的文件、OPFS、用户电脑上的项目目录（读写）；内存里的检查点与回滚，导出为一层镜像、从它启动或克隆 |
| 出站网络 | 经浏览器（HTTP、HTTPS、WebSocket，受 CORS 限制）；或经它的 Edge 网络服务（不受 CORS 限制，任意 TCP，按用量计、有免费额度） | fetch 网络（受 CORS 限制；密钥由页面注入、出站白名单、请求记录；不许跨域的站点可配跨域代理）/ Wisp 网关（开放协议，自己部署，支持 TCP，UDP 按端口放行） |
| Portal | 自动生成的公网随机域名，入站经 Cloudflare Workers | 同源 Service Worker，加可自托管的中继（每个分享一个子域名）；没有托管服务 |
| Node.js | 有：JS 跑在浏览器自己的引擎上 | 实验性：Node 自己的 JS 库跑在浏览器引擎上，绑定实现在本内核之上；npm、https、worker_threads、Vite 8 与 create-vite 的模板、Next.js 16、http2（含 gRPC）、`node:sqlite` 可用，原生插件用 Wasm 版；与页面的隔离靠把 box 放进专用源的 iframe |
| Shell 与工具 | bash、git、BusyBox、curl 等；4.0 加了 ripgrep、fd、OpenSSH | BusyBox、bash、git、curl、sqlite3、GNU 用户态（coreutils、grep、sed、findutils、gawk、tar、make 等）、jq、rsync、ssh、ripgrep、fd 自己编译并验证；另有 Lua / Vim |
| 包管理器 | npm；4.0 起每个 Pod 内置 Rust 版 pnpm 12（发布说明称比 npm 快得多，没有锁文件时尤其明显；没给数字，也没说怎么编进去的） | npm、npx、pnpm 10/11/12、Yarn 1/4、Corepack，23 个主流程场景全过（[npm-pm.md](compat/npm-pm.md)）；pnpm 12 经 `@pnpm/wasm` 替身跑、比原生慢，编成盒里的原生程序在路线图上 |
| Python / Rust / Go | Rust 已支持、Python 初步支持（2026-08）；Go 未上线：2026-04 的路线图排在 2026-07，2026-08 改说年底前，4.0 的发布说明称在做 `GOARCH=wasm32` / `GOOS=linux` 的编译目标（不改源码的 Go 程序，带真多线程），没给日期 | Python 已跑通（CPython 3.14）；Rust 程序在盒外用上游目标编（ripgrep、fd），盒内没有编译器；Go：官方 `wasip1` 目标编的程序由内核直接运行（[wasi.md](wasi.md)，缺网络、子进程、信号处理；倍率见 [go-wasm.md](go-wasm.md)），自己的编译目标在路线图上；Go 写的 esbuild 经它自己的 Wasm 版替身可用，TypeScript 7 由 TypeScript 6.0 的替身代跑 |
| 外设 | （未对照） | 串口：浏览器授权的 USB 转串口、开发板成 `/dev/ttyUSB<n>`（Web Serial；pyserial、esptool、mpremote）；声音 `/dev/dsp`（只播放） |
| 给 AI agent 用 | （未对照） | `box.exec`、`h5box/agent` 的会话与文件工具，接 Claude、OpenAI、通用函数工具；页面发起的远程通道与 MCP；资源上限；快照与回滚；审计记录；嵌入方注册的宿主命令 |
| 许可与源码 | 按其文档：Community Licence 可免费使用（含商用与生产；4.0 起不要账号与 API 密钥、不计量、不收遥测），自托管与再分发需 Enterprise Licence | Apache-2.0，源码全部在本仓库 |

## 性能与已知限制

### 性能与下载体积

无头 Chromium 里的数量级（仅供参考，机器不同会有差异；多数行是早先用 `/opt/tests/bench` 量的，连着起进程两行用 `procstart-bench.mjs`，见 [process-start.md](process-start.md)）：

| 项目 | 数值 |
| --- | --- |
| 启动到 shell 提示符（从开始加载 `h5box.js` 算，工作站 Chromium 153，冷 / 热，11-28） | 129 / 115 ms（下面“嵌入方启动成本”） |
| 一次系统调用往返 | 约 3 µs |
| tmpfs 文件读写 / 进程间管道 | 约 400 / 280 MiB/s |
| `fork` + `exit` + `wait`（早先量的） | 约 10 ms |
| bash 里连着 fork + exec `/bin/true` / 页面连着起 `/bin/true` | 每个约 5 ms / 2.5 ms（Worker 复用之前约 14 / 10 ms） |
| 信号送达正在计算的线程 | 约 0.2–0.7 ms |
| 演示镜像（9,526 个条目）挂载在内核里（工作站冷启动 10 遍中位数，11-28） | 31 ms（Chromium）、38 ms（Firefox） |

下载体积（7088a6d 的构建，11-28；显示、桌面与 agent 几行是 1d723b2，11-29；原始字节，括号里是离线算的 gzip -9 / brotli 11；镜像按实际传输的字节，块本身已压缩）：

| 内容 | 体积 |
| --- | --- |
| 运行时的三个脚本（`h5box.js` 99,694 B、`kernel.worker.js` 482,669 B、`process.worker.js` 96,036 B；现行主干合计约 830 KB / brotli 约 245 KB，见 [embedding.md](embedding.md)） | 678,399 B（236,272 / 203,558 B） |
| 只有自带 toolbox 的镜像（一个请求取完；6aa95a0 时量的） | 233.7 KiB |
| BusyBox 默认系统（演示镜像）：启动读头和索引 262,144 B，第一次起 shell 再读 754,690 B，两个 Range 请求 | 1,016,834 B |
| `frame` 模式另加的 `frame.html`、`frame.js` | 17,918 B（7,782 / 6,875 B） |
| Portal 的 Service Worker（`portal.sw.js`） | 23,713 B（10,274 / 9,166 B） |
| 预览页截图（`portal.capture.js`，只在截图时载入） | 305,444 B（104,524 / 88,020 B） |
| 显示（`display.js`，`display.enable()` 时内核才载入） | 136,082 B（46,655 / 41,369 B） |
| 会话总线与文件选择 portal（`display.bus.js`，盒里程序第一次连总线时载入） | 39,835 B（13,364 / 12,162 B） |
| 页面上的屏幕与默认外壳（`screen.js` 29,014 B、`shell.js` 7,843 B，`attach()` 时载入） | 36,857 B（13,530 / 12,109 B） |
| 桌面的首屏包（`desktop.js`）/ 按需脚本（`desktop.files.js`，画出后空闲时预载） | 70,586 B（26,890 / 24,054 B）/ 89,111 B（32,151 / 28,959 B） |
| agent 层（`dist/agent.js`，用到才加载） | 159,415 B（56,176 / 50,010 B） |
| 精简 box（只在回退时下载：`lite.js` 24,746 B、`lite.worker.js` 1,313,057 B） | 1,337,803 B（381,269 / 306,729 B） |

- 按需的模块各自的体积与增量在各手册：显示 [display.md](display.md)“数字”、桌面 [desktop.md](desktop.md)“数字”、GPU 与 WebGPU [gui.md](gui.md)、[webgpu.md](webgpu.md)、声音 [audio.md](audio.md)、串口 [serial.md](serial.md)、agent [agent.md](agent.md)“桌面工具”。
- 演示镜像（`demo/apps` 全部程序，7088a6d 时 75,081,872 字节）里的程序与预装的包不用就不取；启动只取头和索引，刷新后 Chromium 只发一个 304，
  Firefox（实测）与 WebKit（读源码）每次重下那 256 KiB：给了摘要时免掉，没给的仍重下（11-27 的取舍；[architecture.md](architecture.md)“根文件系统镜像”，[snapshots.md](snapshots.md)“格式与完整性”）。
- 盒里的程序第一次用到一个 `.wasm` 就整个取下、编译：Python 下载量约 6.7 MB（镜像压缩块，解压后的 `/usr/bin/python3` 本体约 20.7 MB / 19.77 MiB）、Node 运行时约 2.7 MB（下一节的增量），大程序（办公程序、FFmpeg）的体积在各自手册。

### 嵌入方启动成本

工作站（Playwright 1.63：Chromium 153、Firefox 155；7088a6d，11-28），本机回环、`scripts/serve.mjs`（`no-cache` 加 ETag）。从页面开始加载 `h5box.js` 计时；
A 是 `boot()` 完成，B 是第一条 `box.exec('echo hi')`，C 是终端出现 shell 提示符。冷是新的浏览器上下文，热是第二次访问；各 10 遍，中位数。体积是原始 / brotli（离线算的）。

| 入口 | 取的东西（A；B、C 再加 shell 的 754,690 B） | A 冷 / 热（Chromium，Firefox；ms） | B 冷 / 热 | C 冷 / 热 |
| --- | --- | --- | --- | --- |
| 完整 `boot()` | 4 个请求 940,543 / 465,702 B；B、C 5 个 1,695,233 / 1,220,392 B | 74 / 72，141 / 127 | 124 / 112，189 / 168 | 129 / 115，182 / 174 |
| `frame` | 6 个请求 958,461 / 472,577 B；B、C 7 个 | 103 / 103，179 / 175 | 149 / 141，226 / 214 | 162 / 148，234 / 221 |
| 精简 | 3 个请求 1,437,497 / 338,712 B，B 不再取 | 103 / 102，125 / 125 | 115 / 115，129 / 129 | 没有终端 |

- A 的分解（完整，冷）：脚本加载求值 11 ms、Worker 起来与内核初始化 27 ms、取镜像头并挂载 36 ms（Chromium）；Firefox 34、63、43 ms。
  第二次访问脚本全是 304、镜像的块在 Cache API 里不再请求（镜像头见上一节）。
- 慢机器：整个容器限到 1/4 个逻辑核时（偏悲观的上界）A 780、C 1144 ms，frame 1030、1489 ms，精简 580 ms。DevTools 的 CPU 降速（CDP `Emulation.setCPUThrottlingRate`）只降页面主线程、不降 Worker，所以不用它。
- 增量（B 之后，Chromium / Firefox，冷）：第一次 `node -e 0` 多 143 / 162 ms、取 2,707,135 B；第一次 `python3 -c 0` 多 355 / 353 ms、取 6,673,659 B；第二次各约 40–70 ms。
- 估算网络：时间约为字节 × 8 ÷ 带宽加串行往返数 × RTT（11-28 时完整入口 A 3 个、B 与 C 4 个，不含页面本身）；按 brotli 与 RTT 50 ms，完整入口到 C 在 10 Mbps 约 1.2 s、50 Mbps 约 0.4 s。
- 串行往返（11-30，本机 Chromium 158，每个请求晚答 D ms；`boot({ preload })`、`attach()` 并行要脚本、页面先要镜像头、桌面镜像启动要读的排最前之后）：
  桌面页到画出冷 9.7 → 2.8、热 8.8 → 2.9 个；纯 `boot()` 的 A 冷 3.9–4.0 → 2.9–3.0、热约 3.8 → 2.9 个，B 冷 5.0 → 3.8–4.0 个；D＝0 的数没变差。
  量法、逐格的数与剩下的往返见 [desktop.md](desktop.md)“演示站的桌面页”的“启动时的请求”；嵌入方的写法见 [embedding.md](embedding.md)“显示的预载”（不用 `modulepreload`）。

### 已知限制

一条一行，细节在所链的手册。

- **进程数**：同时存在的进程约 120 个：Chromium 一页约 123 个 WebAssembly 内存，Firefox 约 1000，WebKit 按内存最大值算额度、默认只有约 23 个；box 默认最多 96 个进程、256 个任务，多出的 `fork` 得 `EAGAIN`，内存不够时 `fork`/`execve` 等 2 秒后 `ENOMEM`；一个接一个起没有数量限制（[architecture.md](architecture.md)“浏览器差异”缺口 3，[limits.md](limits.md)）。
- **浏览器**：WebKit 只作记录：一页的共享内存按最大值算额度，多进程、多 box 时吃紧；内存增长撞上正在建或拆的实例时页面偶发崩溃（缺口 2）；刚结束一批进程又连着起很多时内核可能停在建共享内存那一句（缺口 20，12-12 定先快速报错，见“余项”）；程序自己代码的帧没有文件位置；WebCodecs 的 AV1 编码让页面崩溃。Firefox 的 frame 模式终端输出慢约 4 倍、不支持 DIP，负载高时内容进程偶发崩溃（缺口 9，已缓解）。各 Worker 读到的时钟相差几十微秒（[architecture.md](architecture.md)“浏览器差异”）。
- **信号在系统调用边界和循环头取**：`prepare-wasm` 处理过的程序计算中也能进 handler（延迟约 0.2–0.7 ms，代价通常 0–5% 速度、2–4% 体积）；没有循环的长代码段要执行完，没重新处理的旧二进制只在系统调用处取（[architecture.md](architecture.md)“信号送达不做系统调用的线程”）。
- **`fork`/`setjmp` 要预处理**：没过 `prepare-wasm` 的程序 `fork` 得 `ENOSYS`、`longjmp` 终止进程；信号 handler 里不支持；`vfork` 等同 `fork`（父进程不等子进程、看不到子进程改的内存）。
- **进程之间不共享内存**：`MAP_SHARED` 是各进程自己的副本（可写的文件映射在 `msync`、`munmap`、退出时写回），`shmat` 得 `EOPNOTSUPP`，`shm_open`、`sem_init(pshared)` 得 `ENOSYS`，`PTHREAD_PROCESS_SHARED` 得 `ENOTSUP`，两个活着的进程对同一文件相冲突的共享映射后来的得 `ENODEV`（SQLite 的 WAL 只在独占锁下用，[node-sqlite.md](node-sqlite.md)）（[architecture.md](architecture.md)“进程之间”）。
- **尚未实现**：`tee`、`SO_PEERCRED`、`capget`、实时调度类；`AF_NETLINK` 只答列接口与地址（写死的 `lo`、`eth0`，[compat/python-net.md](compat/python-net.md)）；WASI 只做 preview1（[wasi.md](wasi.md)）；未实现的系统调用返回 `ENOSYS`。
- **近似实现**：`epoll` 的边沿触发可能多报（不漏报）、`EPOLLEXCLUSIVE` 不互斥；`inotify` 对多个硬链接只向第一个链接的目录报、`IN_DELETE_SELF` 在 `unlink` 时发；pty 主端到从端方向没有流控，最多 256 个终端；`sched_yield` 是空操作（改不改待评估，[rolldown-wasm-panic.md](rolldown-wasm-panic.md)）；`signalfd` 读到的信息里没有发送者；实时钟上带 `TFD_TIMER_ABSTIME` 的 timerfd 到期时刻只在设定时换算一次，之后 `date -s` 或宿主改了钟都不跟着变（Linux 会跟），`TFD_TIMER_CANCEL_ON_SET` 接受但不生效；`/proc/self/maps` 是空的。
- **挂载的近似**：bind 接近 rbind；只读 bind 只拦创建与写方式打开（可写文件系统上的只读绑定里 chmod、chown、utimes 仍成功，`O_RDONLY|O_TRUNC` 不截断）；`nosuid`、`nodev`、`noexec` 只记录不生效。
- **不是 UTF-8 的文件名**：盒里按原字节保留（PEP 383 的转义），镜像、快照、卷、Node 宿主的目录原样进出；只收文本名字的外部存储（OPFS、目录句柄、非 Linux 宿主的目录）建这种名字得 `EINVAL`；页面的文件接口拿到的是带转义的字符串（[compat/python-fs.md](compat/python-fs.md)）。
- **报告的内存是个设定值**：`free`、`/proc/meminfo`、`sysinfo` 默认报 2 GiB（启动选项 `memory` 改），它不限制什么，要限制用 `limits.memoryBytes`（[limits.md](limits.md)）。
- **资源上限**：到顶只让分配失败，不杀进程（仅命令 CPU 到顶发 `SIGKILL`）；默认只限 96 进程与 256 任务，跑不可信负载要同时设 `memoryBytes`；浏览器里量不到 JS 可执行文件的堆；`fsBytes` 计内存文件系统、持久卷内存部分、`memfd` 与已删仍开文件（不计基础镜像与外部存储；基础镜像内容缓存另受 `imageCacheBytes` 约束，默认 64 MiB）；`memoryBytes` 含五类内核缓冲与 `dlopen` 持有库，其余未收齐项见 [limits.md](limits.md)。
- **文件系统在内存里**：单个文件至多 2 GiB（外部存储不受此限），镜像里的文件第一次用时整份读入；卷的挂载点下以卷里的为准（镜像更新不进卷）；卷的存放处同源的 JS 写得到，摘要钉不住卷里的 `~/.profile`（[architecture.md](architecture.md)“启动时读、同源 JS 写得到的东西”）。
- **镜像格式与摘要**：写的是 `.h5img` 版本 3，v0.1.0 的 `dist` 读不了；版本 1、2 只有 CRC-32，带摘要时以 `EINVAL` 拒绝；不给摘要时信的是服务器，给了摘要要放在 box 的源之外（[snapshots.md](snapshots.md)“格式与完整性”）。
- **外部存储**：页面的文件、OPFS、宿主目录挂载时读整棵树，挂载期间外部的改动看不到；不存权限、属主和时间，没有链接，`rename` 不是原子的；同一个 OPFS 目录同时只挂进一个 box；WebKit 的 OPFS 配额约 1000 MB（frame 里约十分之一）；OPFS 上建大量小文件慢（[architecture.md](architecture.md)“外部存储”；本地目录的见 [local-dir.md](local-dir.md)“限制”）。
- **同一个目录挂在几处的余项**：两处同时开着同一个文件各写各的，后写回的覆盖先写回的；认不出重叠的两处（自己写的句柄没实现 `isSameEntry()`、`resolve()`，浏览器的句柄与自己写的句柄之间，Node 里宿主目录与句柄之间）`cp`、`mv` 到自己在另一处的路径仍会清空或删掉它（[local-dir.md](local-dir.md)“同一个目录挂在两处”）。
- **fetch 网络**：只有 HTTP/1.1；请求体整体缓冲（至多 128 MiB）；看不到真实的重定向码与浏览器不暴露的头；没有 cookie；git 本身要跨域代理或网关；别的 TCP 协议与 UDP 要网关；每个 TLS 连接起一次 tlsproxy（[fetch-network.md](fetch-network.md)）。
- **经网关的出站网络**：UDP 要显式放行端口；没有 ICMP、IPv6（`ping` 不可用）；名字在网关一侧解析，box 里是 198.18.0.0/15 的替身地址，MX、TXT 要给内核配上游解析器；Wisp 没有半关闭；下行只有 Chromium 能反压；外部主机不能连进 box（[architecture.md](architecture.md)“出站网络”）。
- **直连后端**（Node 宿主的 `--net direct`）：连一个地址失败时不换下一个放行的地址（原生 Node 的 `autoSelectFamily` 会），首个不通就卡到 30 s 超时；待做，只能在放行的地址里换（[compat/npm-pm.md](compat/npm-pm.md)）。
- **网关与中继**（源码在仓库里，不在 release 的附件里）：放进前端的令牌等于公开，持令牌的人都能把网关当代理、在中继的域名下发布内容（公开部署给 `--allow-host`、`--ports`）；反向代理后面要把每客户端的上限调到总数（[architecture.md](architecture.md)“出站网络”“公网 Portal 与中继”，[security/gateway-relay-review.md](security/gateway-relay-review.md)）。
- **Portal**：请求体整体缓冲，Chromium 的 SW 把响应体整份读进内存；WebSocket 垫片不覆盖页面建的 Worker；公网分享要页面一直开着、只有 HTTP/1.1、单连接约 10 MB/s（往返 50 ms 时）；frame 模式下 Portal 页面不受 frame 的网络策略约束，`enablePortals({ csp })` 一个源只有一条、挡不住存心绕过的；v0.9.0 起 Portal 的文档带 DIP，Chromium 里嵌入方不能再用脚本碰 Portal iframe 的 DOM（改用 `postMessage`、`box.capturePortal()`）（[architecture.md](architecture.md)“Portal”“嵌入方追加的 CSP”，[browser.md](browser.md)）。
- **`frame` 没了的判定**：摘出、重新加载当即判定；崩溃、被导航走前台 10–11 秒（后台 3–4 分钟）；frame 的源上的 `dist/` 要与嵌入方的 `h5box.js` 同一版本（[architecture.md](architecture.md)“隔离的源”）。
- **frame 模式下盒里的页面能直接触发下载**：frame 放行下载之后，盒里的任何页面不经手势就能让浏览器下载（Chromium 153 实测，Firefox、WebKit 没验；不做开关，[architecture.md](architecture.md)“隔离的源”）。
- **盒里的页面能以页面的身份读写盒里的文件**：frame 模式下 Firefox、WebKit 里盒里的页面（端口预览、`Link` 的页面）碰得到 frame 的文档，能调 frame 自己用的显示操作（任务管理器、记事本、以 root 读写的 `files`）；Chromium 里 frame 的文档带 DIP 时碰不到；页面模式下盒里的页面与嵌入页同源、够得着嵌入页。根治要分源，见路线图“余项”（[desktop.md](desktop.md#安全)“网页窗口”下的“安全”，[security/page-kernel-boundary-review.md](security/page-kernel-boundary-review.md)）。
- **Node.js 不在沙箱内**：JS 可执行文件在 Worker 里以它所在源的权限运行，box 里任何程序都能写一个再执行，读写这个源的存储、绕过出站策略；所以默认关闭（得 `EACCES`），开 `jsExecutables: true` 前要么信任 box 里的内容，要么用 `boot({ frame })`（[architecture.md](architecture.md)“隔离的源”）。
- **Node.js 的其他限制**：浏览器里 JS 进程没有内存上限，用尽通常让标签页崩溃；用到 `http`、`crypto`/TLS 的各占一个 WebAssembly 内存、计入进程额度；Portal 预览只说 HTTP/1.1；机器码的 `.node` 跑不了，没有 `node --inspect` 的协议端点；`vm` 的新上下文是近似；`util.inspect` 里程序的 promise、全局 `Proxy`、`--use-openssl-ca`、`--abort-on-uncaught-exception` 与原生的差别见 [compat/node-misc.md](compat/node-misc.md)、[compat/npm-tools.md](compat/npm-tools.md)。
- **前端工程**：没有 wasm32 构建的原生依赖靠替身（第一次用到时连 registry 装）；TypeScript 7 的项目由 TypeScript 6.0 检查；顶层标签页里打开 Portal 地址时应用看到路径前缀；经中继分享 Vite 的开发服务器要让它接受中继的域名（[architecture.md](architecture.md)“原生依赖的替身”）。
- **Python**：`multiprocessing` 里要共享内存的 `Value`、`Array`、`shared_memory`、`Barrier` 不能用；经 C 代码的深递归在浏览器里几百层就 `SIGSEGV`；没有 `ctypes`（[toolchain.md](toolchain.md)“Python”）。
- **盒里的 Python 包**：numpy、pandas 的 C++ 部分不带异常（内存不够时中止），没有浮点异常的警告，两个参数的 ufunc 对超出 32 位的 int 报 `OverflowError`；dateutil 的时区 2038 年起不准；Pillow、lxml 缺几个库；matplotlib 没有图形界面后端与中日韩字形；Rust 扩展 panic 即 `SIGABRT`；pyarrow、scipy、orjson、cryptography 没有（[dynamic-loading.md](dynamic-loading.md#cpython-与预编译-wheel)）。
- **C++ 异常**：没人接的异常先跑完析构再 `terminate`；catch 块里 `fork` 得 `ENOSYS`、`setjmp` 被拒；带异常的库不能 `--side-asyncify`；整套做法依赖引擎“陷阱的错误对象 `catch_all` 接不住”，规范里没有依据，测试每次先查（[dynamic-loading.md](dynamic-loading.md#c-异常)）。
- **BusyBox 与 bash**：BusyBox 的 `logread`、`hwclock`、`ping` 等不能用，`wget` 的 https 不校验证书（[toolchain.md](toolchain.md)“BusyBox”）；bash 的 `time` 的 user 时间是近似值，`printf` 用 double（“bash”）。
- **FFmpeg**：没有 AV1 的软件编码；不直接读 https 地址（`http://` 可以）；没有汇编优化，比原生慢；浏览器的编码器旋钮少、各家有自己的毛病；限核的容器里 Firefox、WebKit 报宿主的核数，软件 VP8 编码要 `-threads` 指定（[architecture.md](architecture.md)“FFmpeg”）。
- **agent 工具**：shell 会话的输出不是终端（vim、less、top 不能在 bash 工具里用）；远程通道拥塞时输出事件会丢一部分（最终结果完整），断线时被打断的调用结局未知；开着 exec、shell 或 jobs 时路径限制不构成边界；grep 的正则没有防回溯（[agent.md](agent.md)“已知限制”）。
- **`desktop_input` 动作之间的等待至多 500 ms**：动作后不重画的程序每个动作多等 500 ms；一帧超过 500 ms 的程序前后动作可能落进同一帧而乱序（[display.md](display.md) 的 `input()` 与 `sync`）。
- **精简 box**：不是 Linux，只有模拟的 bash 与它自带的命令，没有 git、Python、Node、网络、后台进程；输出不流式；文件一律 `0755`、没有链接、单个至多 64 MiB；卡死约 10 秒后整个 box 以 `EIO` 失效（[lite.md](lite.md)“限制”）。
- **桌面只按电脑浏览器做**：触摸与手机布局没做（[desktop.md](desktop.md)“分步与以后”）。
- **文件资源管理器的已知限制**：嵌套的两个目录句柄挂载认不出重叠；跨挂载移动逐项核对再删、一万项慢约两成；回收站只收同一个文件系统的项；挂载点的上级被盒里程序改名后路径是旧的（[desktop.md](desktop.md)“文件窗口”）。
- **记事本的已知限制**：没有 `createWritable` 的浏览器在 OPFS 上存不了；一直开着写的文件不随写提示；最小宽 360 单位；宿主目录上保存后 inode 会变（[desktop.md](desktop.md)“记事本”）。
- **此电脑与属性的已知限制**：OPFS 的容量是整个源的配额估计；目录句柄挂载说不出容量；主文件夹在卷上时两组各有一格叫“主文件夹”（[desktop.md](desktop.md)“此电脑与属性”）。
- **选择框经 portal 的已知限制**：每个发起窗口至多 1 个框、全局 8 个，另有全局的令牌桶（一个程序连着要框时别的程序会开不了几秒）；`currentName` 里的控制字符没有清洗；portal 引出的框会拿走另一个程序窗口的键盘（[desktop.md](desktop.md)“选择框”，[display.md](display.md)“会话总线与 portal”）。
- **窗口贴边与显示桌面的键的已知限制**：焦点在跨源网页窗口里时外壳收不到这些键；没有 `zwp_keyboard_shortcuts_inhibit`，Meta 的键在桌面模式下归外壳；只贴左右半屏（[desktop.md](desktop.md)“贴边与显示桌面”）。
- **启动、任务栏与键盘的已知限制**：启动占位不认子进程的载入、没有下载进度；桌面调用后紧跟的按键可能先到显示；frame 模式键盘交接的余项都偏向嵌入页、不丢键；任务栏右键没有“关闭”（[desktop.md](desktop.md)“外壳的桌面模式”“键盘归谁”“网页窗口”）。
- **手机软键盘**：回车、方向键、退格、删除进得了盒里的程序；只移动选区的光标操作（Gboard 的空格滑动、iOS 的触控板）到不了程序；程序没启用 text-input 时软键盘不弹；没有 Tab、Esc、Ctrl、Alt 的附加键栏（11-30 定暂不考虑）（[display.md](display.md)“输入法”）。
- **手机经局域网地址打开**：普通 `http://` 的局域网地址不是安全上下文，起不来（`boot()` 与桌面页说要 `https` 或 `localhost`）；Android 的 Chromium 系浏览器可在 `chrome://flags/#unsafely-treat-insecure-origin-as-secure` 里把这个地址当作安全来源；iPhone 的 Safari 要一个它信得过的 HTTPS 地址，还没做。

## 路线图

定位：跑在浏览器标签页里的 Linux 兼容内核，WebAssembly 程序直接跑、不模拟 CPU，另可选地跑 AArch64 Linux 程序（默认关），不要服务器，给外部 AI agent 当执行沙箱（agent 这个方向是项目所有者 2026-11-17 定的）。上文“现在能做什么”里的都已做完；方向是先兼容与稳定（11-27 定），性能、体积、兼容优先于盒内的安全加固。
在做和要做的：

| 模块 | 进度 | 估计 |
| --- | --- | --- |
| 动态装载与 Python 的第三方原生包（[dynamic-loading.md](dynamic-loading.md)） | 七步已做（`dlopen`、C 扩展、编好的 wheel、C++ 异常、Rust 扩展、一个进程 255 个库）；余下按包推进；没有 Fortran 编译器，scipy 不在计划里 | 按包 |
| 本地大模型：llama.cpp（MIT）连同 WebGPU 后端编进盒子：`llama-cli`、`llama-server`（聊天网页与 OpenAI 兼容的本机接口）、`llama-bench`、`llama-perplexity` | 12-12 用户定进 v0.11。`task/llama`：`tools/toolchain/build-llama.sh` 出四合一 `llama.wasm`、进默认程序包，有集成与浏览器回归（[llama.md](llama.md)）。CPU 版能用；真显卡上 WebGPU 预填充约为 8 线程 CPU 的 13 倍，无 `shader-f16` 时自动退 CPU；单文件模型目前到约 2B | 12-12 工作站：两次重编 sha256 一致、体积同摸底；程序包 `apps-sc3s-llama`（`sc3r` 加 `llama.wasm`）；affected 回归过（Firefox 道浏览器崩溃，重跑过），新测试单跑 3 次过 |
| 原生 pnpm 12：用 Rust 的 WALI 工具链把 pnpm 12 编成盒里的原生程序，不再经 `@pnpm/wasm` | 未开始（12-05 用户定入路线图）。现在经替身跑通但慢（workspace 一组 39.5 s，盒外原生 1.4 s；[npm-pm.md](compat/npm-pm.md)），12.0–12.9 没有 Wasm 构建，替身不认 `NODE_EXTRA_CA_CERTS`。先在工作站编原型、对照量时间与体积再定；要先试 Rust 的 TLS 依赖能不能编到 WALI | 未估 |
| Go：盒里跑 Go 程序，目标含真多线程（12-06 用户定） | 第一步量完（[go-wasm.md](go-wasm.md)），多线程摸底完（[go-threads.md](go-threads.md)）；先做了内核直接运行 WASI 程序，多线程原型暂缓。路线 A（`wasip1` 加线程）先做，路线 B（自己的 `linux/wasm32`，等上游 Go 1.28 的 `wasm32`）再做；最大的风险是 Go 在 Wasm 上只有协作式抢占；要长期自己维护一份改过的 Go 工具链 | A 5–8 人周，B 再加 8–12 人周 |
| 同线程 box：拿不到共享内存时用 JSPI 把所有进程、线程放进内核所在的线程，跑真的内核与程序，取代精简 box | 未开始，等用户想好再说（12-07 用户先定入后续计划、不急）。用户提的边界：不要隔离响应头；去掉 just-bash、精简 box 整个删掉；只做命令行。还要定：去掉 just-bash 后没有 JSPI 的浏览器不再有回退（用户在考虑）、两种方式共用一份程序包还是另备、现有方式的系统调用往返允许慢多少（调研建议 3% 以内）。调研与原型见 [jspi-threads.md](jspi-threads.md) | 未估 |
| 串口的真设备（[serial.md](serial.md)“真设备清单”） | ESP32-S3、MicroPython 板按清单在线上演示上测 | — |
| WebUSB：盒里用串口以外的 USB 设备（单片机烧录与调试器、adb 等），盒内是标准 usbfs、sysfs 与插拔通知，`libusb`、`nusb` 不改即用；只有 Chromium 系浏览器有 | 方案修订完，12-12 用户基本认同、后续推；分三步：内核与 `box.usb`，frame 与端到端，`libusb`/`dfu-util` 联调与真设备验收；开工时方案随任务书进 `docs/tasks/` | 11.5–16.5 人天 |
| Node.js | 还缺 `node --inspect` 的协议端点；五条兼容道 12-05 做完、随 v0.9.0 发出，余下的差异在各 `docs/compat/` 手册（如 [compat/node-proc.md](compat/node-proc.md)、[compat/node-net.md](compat/node-net.md)） | — |
| 性能 | 只读文件由线程自己读（租约，[compat.md](compat.md#只读文件的租约做了)）之后，进程自己的状态（`mmap`、信号掩码等）还没搬；Firefox、WebKit 与浏览器里的真实负载没量 | — |
| 发布 | v0.11 起同时发 npm（12-12 用户定，包名 `h5box`，`npx h5box` 第二段随这一版做完）；真正的 Safari 与移动端要人测 | — |

- 盒内不做 C、Rust 编译器：程序在盒外编好放进 box（[toolchain.md](toolchain.md)、[toolchain-rust.md](toolchain-rust.md)）。C 编译器的探索做完了（[inbox-cc.md](inbox-cc.md)），最小可用版先不做（11-27 定）。
- 依赖网关的（经网关的密钥注入、HTTP/3、更多 UDP）往后放：项目所有者定了优先考虑不部署网关的场景。
- 中继（`relay/`）和网关（`gateway/`）都要自己部署在一台有公网地址的机器上；中继还需要一个专用域名和通配证书。跨域代理（`tools/cors-proxy.mjs`）可以放在 Workers、Deno、Bun 一类的无服务器平台上。

### 余项（没排期）

- 启动成本：frame 模式里页面预取镜像开头（镜像在 frame 里读，要把头经启动消息交给内核）；`exportSnapshot()` 不能指定启动要读的排最前；Firefox、WebKit 的启动往返没量。
- 盒里的页面（端口预览、网页窗口）与控制面分源（11-27 定往后放：要单独的源，盒与盒再隔开还要通配域名，部署要求太高；[desktop.md](desktop.md#安全)“网页窗口”下的“安全”）。
- `desktop_input` 的 `type` 的语义（11-28 定以后统一考虑）：`\t`、`\n` 这类控制字符算什么；用临时键表打任意文字，顺带去掉“只收键盘的程序打不了中文”。
- 桌面第二批余下：通知区没开始，“设置”先不加（11-30 定）；`xdg_toplevel` 的 `set_parent` 没实现。
- 精简 box：挂载套挂载、读镜像里的文件、后台任务没做；用 Service Worker 给页面补隔离响应头的办法不做（见上表“同线程 box”）。
- 宿主命令：远程一端注册（以后加，默认关）。
- 开发依赖：`just-bash` 换上修过的 `undici` 之后，去掉 `package.json` 里 `overrides` 对 `undici` 的覆盖（见提交 `875d9e33`）。
- 截图等页面画出内容再截（12-12 定做；下游 11-25 提：单页应用挂载前就截成白图）：加 `waitFor`（`'load'`、`'content'`、`{ selector }`，等不到照截并标 `settled: false`），端口方式默认 `'content'`。
- WebKit 里内核停在建共享内存那一句（缺口 20）：12-12 定先快速报错，不让页面一直卡着。
- FilmCraft（纯 Rust 的视频剪辑器）的网页版：12-12 定往后放；应用包这一层已删，到时另找接入方式。
- llama 的许可补全与发版登记（[任务书](tasks/llama-licenses.md)）：网页经 CSS 引进的包、两条缺正文的 MIT、dexie 的 NOTICE、清单与嵌入网页的比对，再登记进 `tools/release/`。**v0.11 发版前必须合入**，守卫补洞第 2 轮合入后派。
- 发版许可守卫补洞第 2 轮（[任务书](tasks/release-guard-2.md)）：crate 条目没锚定、“不附：”与“-”说法是自由开关、备注识别词太窄、守卫测试只数 FAIL 行。**v0.11 发版前必须合入**。
- 演示回放（12-12 showcase 审查留下）：模型跑错但退出码为 0 的调用（英文 12.1、18.1）按写明的理由标成失败，转换器加一项、回放栏照失败显示；第 3 段“本地大模型”一集待用户看过新第 1 集再定。
- GPU 环登记失败要出声（12-13 gpu-ring-close 审查留下）：`ring.c` 的 `get_ring` 与 `h5vk_ring.c` 在 ioctl 失败后静默丢命令，改为每进程首次失败打一行 stderr（带 errno），`ENOSPC` 不永久置失败；要重编 GLES/WebGPU/llama 静态库、Vulkan ICD 与 `gles-ring.wasm`。另：`ringClosed?` 改必选、新内核配旧 `gpu.worker.js` 会占名额。
- 站点文件路径带构建版本：`dist/` 的文件名不带版本，浏览器或代理里留着的旧 JS 会和新首页混用（12-12 部署后，旧缓存的浏览器报 `this.host.loadApps is not a function`）。v0.11 重新部署 h5box.dev 前做。
- 演示站与 h5box.dev 部署的镜像里有 GPL 程序：用的程序包须是已发布的版本，或 GPL 部分与已发布版逐字节一致（对应源码在那个 release）；v0.11 发版后用新包重新部署。

### 待定

等用户定的：

- 默认的桌面图标只在没有 `~/Desktop` 时拷进去。
- 同一个目录以两个可写挂载挂两处、在两处之间 `mv`：认出这种挂法，还是拒绝。
