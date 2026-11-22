# 显示：box 里的图形程序（无头）

> 状态：图形界面一期第 1、2 步（[gui.md](gui.md)“一期的分步”），2026-11-22。box 里讲 Wayland 的一个子集，合成器是 TypeScript
> 写的、跑在内核的 Worker 里（Node 下在宿主进程里）；**没有页面上的画面**：嵌入方列窗口、取 PNG、注入键鼠。页面里的窗口
> 与外壳是第 3 步。只认 `wl_shm`（软件绘制）的客户端，GL/WebGPU 是二、三期。第 2 步：键盘做全（XKB 键表、修饰键、
> `repeat_info`），真实的客户端库连得上：libwayland-client 写的 C 程序与 SDL3（Wayland 驱动、软件渲染、libxkbcommon），
> 见“真实的客户端”。

## 用法

```ts
const info = await box.display.enable();            // 之后才有 $XDG_RUNTIME_DIR/wayland-0
// { width: 1280, height: 800, scale: 1, frameRate: 10, socket: '/run/user/0/wayland-0',
//   env: { XDG_RUNTIME_DIR: '/run/user/0', WAYLAND_DISPLAY: 'wayland-0' } }
box.run('/usr/bin/python3', ['/root/app.py']);      // 此后起的进程环境里带上面两个变量（box.env）

await box.display.windows();
// [{ id: 1, title: 'app', appId: 'org.example.app', x: 0, y: 0, width: 640, height: 480, focused: true, pid: 23 }]
const png = await box.display.screenshot();          // 整个输出；{ window: 1 } 只要那个窗口
await box.display.input([
  { type: 'pointer', x: 100, y: 40 },                // 绝对位置，输出的像素
  { type: 'button', pressed: true },                 // button: 'left'（默认）| 'right' | 'middle' | 'side' | 'extra' | Linux 按钮码
  { type: 'button', pressed: false },
  { type: 'scroll', dy: 1 },                         // 滚轮的格数，向下、向右为正
  { type: 'key', key: 'KeyA', pressed: true },       // KeyboardEvent.code，或 Linux 键码
  { type: 'key', key: 'KeyA', pressed: false },
]);
await box.display.close(1);                          // 请程序关窗（xdg_toplevel.close）
```

签名（`src/api/display.ts`，类型从 `h5box` 与 `h5box/node` 导出：`BoxDisplay`、`DisplayOptions`、`DisplayInfo`、`WindowInfo`、`DisplayInput`）：

| 方法 | 说明 |
| --- | --- |
| `enable({ width?, height?, scale?, frameRate? }): Promise<DisplayInfo>` | 输出 1280×800 像素、整数缩放 1–4、帧回调每秒 10 次（0 < x ≤ 240）是默认；边长 1–8192。再调一次：选项相同（或不给）返回同一份，不同则 `EBUSY` |
| `windows(): Promise<WindowInfo[]>` | 已映射的顶层窗口，自下而上：编号、标题、`app_id`、窗口几何（`set_window_geometry`，没有就是整个表面）在输出上的位置与大小、是否有键盘焦点、建它的进程号 |
| `screenshot({ window? }): Promise<Uint8Array>` | PNG（8 位 RGBA）：整个输出（底色 #202020，不透明），或一个窗口的几何范围（保留它自己的透明度）。窗口还没有内容时 `EBUSY` |
| `input(events): Promise<void>` | 依次注入；有一条不认得就整批不做（`EINVAL`） |
| `close(id): Promise<void>` | 没有这个窗口时 `ENOENT` |

- 没 `enable()` 时其余四个都是 `ENODEV`，box 里也没有套接字、没有监听，`box.env` 里没有那两个变量，`display.js` 也没下载。
- 精简 box（`fallback: 'lite'`）的 `box.display` 每个方法都以 `EOPNOTSUPP`（Linux 上与 `ENOTSUP` 同值）拒绝。
- 页面模式、frame 模式、Node（`bootH5Box`）三处用法相同；frame 模式下合成器在 frame 源上的内核 Worker 里，PNG 经 MessagePort 回到嵌入页。
- `box.env` 只影响此后由嵌入方起的进程；已经在跑的 shell 要自己 `export`（与 Linux 上后起的会话一样）。

## 语义

- **坐标**：输出是 `width × height` 像素；缩放为 n 时，客户看到的尺寸与位置以 n 像素为一个单位（`wl_output.scale`），
  客户用 `wl_surface.set_buffer_scale(n)` 交 n 倍的缓冲就是一一对应，不交就按最近邻放大。嵌入方给的、拿到的一律是输出的像素。
- **摆放与层叠**：新窗口按映射的次序叠在最上面，位置是左上角起每个错开 32 个单位（8 个一轮）；点击只给键盘焦点、不把窗口提到最上
  （外壳那一步再定）。新映射的窗口得到键盘焦点；有焦点的窗口没了，焦点给最上面的那个。
- **configure**：给的尺寸总是 0×0（客户自己定），状态里有没有 `activated` 随键盘焦点变，焦点一变就重发。客户应答（`ack_configure`）
  之前附上缓冲是协议错误（`xdg_surface.error.unconfigured_buffer`），与规范一致。
- **缓冲**：`commit` 时不拷贝也不合成，只记下这个表面现在显示哪块缓冲；要截图时才从客户自己的内存里读（见“内核里的部分”）。
  表面换成另一块缓冲时发 `wl_buffer.release`；客户销毁了正在显示的缓冲，就先留一份它的像素。读不到（客户把文件截短了、
  映射没了且文件里没有）就按 `wl_shm.error.invalid_fd`（“error accessing SHM buffer”）断开那个客户，同 libwayland。
- **帧回调**：没有人在看，所以每秒只发 `frameRate` 次：每个节拍把所有挂着的 `wl_surface.frame` 一起回答，没有挂着的就不设定时器。
  盒里的动画因此每秒只画 10 帧，不空转。`wl_display.sync` 立即回答。
- **输入**：与第 3 步页面里的真实输入走同一个函数：指针落在最上面的、包含该点的表面上，换表面时发 `leave`/`enter`，同一表面内发
  `motion`，每组事件后跟 `wl_pointer.frame`；按下按钮还会把键盘焦点给那个窗口。滚轮发 `axis_source(wheel)`、`axis_discrete`（格数）
  与 `axis`（一格 10，同 Weston）。键盘事件给有焦点的窗口，见下面的“键盘”。
- **关窗**：`close()` 只是请求，程序可以不理（例如弹“未保存”）；程序退出或断开时它的窗口、对象、文件一并清掉。

## 键盘

- **键表**：`wl_keyboard.keymap` 发 XKB 文本格式（`xkb_v1`）的 US 键表，装在一个封好的只读 memfd 里（`host.createFile`），大小含结尾的
  NUL（同 Weston）；所有客户共用这一个文件，客户按协议以 `MAP_PRIVATE` 映射来读。键表在 `src/display/keymap.ts`：由 xkeyboard-config 2.48
  对“us”布局、pc105 键盘编出的内容手工精简（`keycodes/evdev`、`types/basic` 与 `numpad(pc)`、`compat/basic`、`misc`、`ledcaps`、`lednum`、
  `symbols/pc`、`keypad(x11)`、`us(basic)`），只留美式键盘上有的键（字母、数字、符号、功能键、编辑与方向键、小键盘、修饰键），不要多媒体键与
  第三层，PrintScreen、Pause 与小键盘的运算键只留第一层；布局名是 “English (US)”（SDL 以没有布局名判定“虚拟键盘”）。保留原文件的版权与许可
  声明（xkeyboard-config 的 `COPYING` 里 Silicon Graphics 与 X Consortium 的两段，MIT/X11 式）。文本 6,252 字节（gzip 2.1 KB），`display.js`
  里生成它的代码与数据见“数字”。
- **修饰键**：照键表的动作跟踪，`wl_keyboard.modifiers` 带真实的修饰键位：Shift 1、Lock 2、Control 4、Mod1（Alt）8、Mod2（Num Lock）16、
  Mod4（Super）64。修饰键按住期间在 depressed 里；Caps Lock、Num Lock 第一次按下时锁上、下一次按下再松开时解锁（同 libxkbcommon 的
  `LockMods`：按下时 depressed 与 locked 都有，松开后只剩 locked）。键事件之后修饰键变了才发 `modifiers`（先 `key` 后 `modifiers`，同 Weston），
  `enter` 之后总发一次当前的。状态是整个座位的：没有焦点时按下的修饰键，焦点来了随 `enter` 带上。
- **重复**：`wl_keyboard` 第 4 版起发 `repeat_info`：每秒 25 次、600 ms 后开始；重复由客户端自己做（libxkbcommon 说哪些键重复，修饰键不重复）。
  所以按下与松开分在两次 `input()` 里、中间隔了 600 ms 以上时，程序会看到重复的键或字符。
- **成对**：一个键按下一次、松开一次。已经按下的键再按下、没按下的键松开都不发事件（否则锁定键的状态会乱），`input()` 照常返回。
- `input()` 的键名是 `KeyboardEvent.code`（[keys.ts](../src/display/keys.ts) 认得的：字母、数字、符号、F1–F12、编辑与方向键、修饰键、
  小键盘 `Numpad0`–`Numpad9` 等、`NumLock`、`ScrollLock`、`PrintScreen`、`Pause`、`ContextMenu`），或 Linux 键码（不在键表里的键码照发，客户端
  翻不出字符）。字符由客户端按键表与修饰键自己翻：要打 “A” 就发 `ShiftLeft` 按下、`KeyA` 按下松开、`ShiftLeft` 松开。

## 支持的协议

| 全局 | 版本 | 做了什么 |
| --- | --- | --- |
| `wl_compositor` | 4 | `create_surface`、`create_region` |
| `wl_surface` | 4 | `attach`、`commit`、`frame`、`set_buffer_scale`（< 1 是 `invalid_scale`）；`damage`、`damage_buffer` 接受（截图总是读整块缓冲） |
| `wl_shm`、`wl_shm_pool`、`wl_buffer` | 1 | ARGB8888（预乘透明度）与 XRGB8888；池子可以变大、不能变小（`invalid_stride`） |
| `wl_seat`、`wl_pointer`、`wl_keyboard` | 5 | 指针与键盘（能力 3）；`set_cursor` 记下光标的角色，不画光标；键盘：XKB 键表、`modifiers`、`repeat_info`（见“键盘”） |
| `wl_output` | 3 | `geometry`（按 96 DPI 算毫米）、`mode`（刷新率 = `frameRate` × 1000 mHz）、`scale`、`done`；映射时对窗口的表面发 `enter` |
| `xdg_wm_base`、`xdg_surface`、`xdg_toplevel` | 1 | configure 往返、`set_title`、`set_app_id`、`set_window_geometry`、`close` 事件 |

**接受但不起作用的请求**：`wl_surface` 的 `set_opaque_region`、`set_input_region`（点中与否按整个表面）、`set_buffer_transform`
（0–7 之外是 `invalid_transform`，之内照常显示不旋转）、`attach` 的偏移；`wl_region` 的内容；`xdg_toplevel` 的 `set_parent`、
`move`、`resize`、`show_window_menu`、最大最小尺寸、最大化、全屏、最小化；`xdg_wm_base.pong`（不发 `ping`）。

**不做的，客户用到时**：

| 什么 | 怎样 |
| --- | --- |
| 弹出菜单（`xdg_wm_base.create_positioner`、`xdg_surface.get_popup`） | `wl_display.error`，`implementation`（“popups are not supported”），断开 |
| 触摸（`wl_seat.get_touch`） | 能力里没有触摸；仍要就 `wl_seat.error.missing_capability` |
| 子表面（`wl_subcompositor`）、剪贴板（`wl_data_device_manager`）、`zxdg_decoration_manager_v1`、`wp_viewporter`、分数缩放、光标形状、输入法、相对指针 | 不通告：客户在注册表里找不到，按它自己的退路走（多数 SDL/GTK 程序照样能开，没有剪贴板、没有服务端装饰） |
| 其他像素格式 | 只通告两种；用别的建缓冲是 `wl_shm.error.invalid_format` |

协议的接口表在 `src/display/protocol.ts`：照 Wayland 1.24.0 的 `wayland.xml` 与 wayland-protocols 1.45 的 `xdg-shell.xml` 手写，
只含用到的接口与上表的版本，保留两份文件的版权与许可声明（MIT）。

## 真实的客户端

第 2 步起，真实的客户端库在 box 里连得上。怎样编见 [toolchain.md](toolchain.md) 的“Wayland 客户端栈”（`tools/toolchain/build-wayland.sh`，
镜像 `h5box-toolchain:g2`）：libwayland-client 1.24.0（MIT）、libxkbcommon 1.13.2（MIT 与几种 X11 式的许可）、SDL3 3.4.20（Zlib）编成静态库，程序把它们静态
链进去，经 prepare-wasm 放进 `demo/apps/`（程序包 `apps-g2.tgz`）。两个程序进了回归：

| 程序 | 是什么 | 用到的 |
| --- | --- | --- |
| `wl-client` | `tools/toolchain/wayland/wl-client.c`：只用 libwayland-client 的测试客户端，与集成测试里的 Python 客户端做同样的事（同样的参数与输出），另打印键表、`repeat_info`、`modifiers` | `wl_compositor` 4、`wl_shm` 1、`wl_seat` 5、`wl_output` 3、`xdg_wm_base` 1；`--bad` 时请求缓冲缩放 0，收到 `invalid_scale` 后照 libwayland 的样子报出来 |
| `sdl3-demo` | `tools/toolchain/wayland/sdl3-demo.c`：SDL3 的窗口，SDL 的软件渲染器画四个色块，把鼠标、键与文本事件打印出来 | SDL 的 Wayland 驱动、软件渲染器（经补上的 `wl_shm` 帧缓冲）、libxkbcommon 翻键码与文本 |

- **怎样连**：`enable()` 之后由嵌入方起的进程环境里有 `XDG_RUNTIME_DIR` 与 `WAYLAND_DISPLAY`，`wl_display_connect(NULL)` 照常找到套接字；
  SDL 只编了 Wayland 一个视频驱动（与 dummy），不用设 `SDL_VIDEO_DRIVER`。
- **合成器不用补接口**：SDL3 按我们通告的版本绑定五个全局（它要的更高版本都取两者的小者），没找到的全局都有退路。`WAYLAND_DEBUG=1` 下它发的
  请求是：注册表与 `sync`、`create_surface`、`create_region` 与 `wl_region.add`、`set_opaque_region`、`attach`、`damage_buffer`、`frame`、
  `commit`；`wl_shm.create_pool`、`wl_shm_pool.resize`（libwayland-cursor 把池子加大）、`create_buffer`；`xdg_surface` 与 `xdg_toplevel`、
  `set_title`、`set_app_id`、`set_parent`（空）、`set_min_size`、`set_max_size`、`ack_configure`；`get_pointer`、`get_keyboard`、
  `wl_pointer.set_cursor`（光标表面上是 libwayland-cursor 内置的箭头，找不到光标主题时它用自带的那套）；退出时各个 `destroy` 与 `release`。
  都在上面两张表里。它找而我们不通告的：`wp_viewporter`、`wp_fractional_scale_manager_v1`、`zxdg_decoration_manager_v1`（窗口没有装饰：
  没有 libdecor）、`wp_cursor_shape_manager_v1`、`zwp_text_input_manager_v3`（文本改由 libxkbcommon 从键翻）、`wl_data_device_manager`、
  `zwp_relative_pointer_manager_v1`、`zwp_pointer_constraints_v1`、`xdg_activation_v1`、`zwp_idle_inhibit_manager_v1`、`wp_fifo_manager_v1` 等。
- **键盘**：SDL 从合成器给的键表建 libxkbcommon 的状态，`modifiers` 交给它；集成测试核对 `KeyA` 得 “a”、`ShiftLeft` 加 `KeyA` 得 “A”、加
  `Digit1` 得 “!”，修饰键位是 `SDL_KMOD_LSHIFT`。盒里没有 `/usr/share/X11/locale`，libxkbcommon 找不到组合键表，在 stderr 报一行
  “couldn't find a Compose file for locale”，没有死键组合（US 键表里也没有死键）。
- **点击**：SDL 的 Wayland 驱动把窗口拿到键盘之后 10 ms 内的按下当作“让它得焦点的那一下”丢掉（连同随后的松开），除非设了
  `SDL_MOUSE_FOCUS_CLICKTHROUGH`；新窗口在映射时就拿到键盘，所以嵌入方在窗口出现后立刻点，SDL 程序可能收不到。示例自己设了这个提示，
  测试因此不靠时机。
- **libwayland 不用 libffi**：按参数个数直接调监听函数（见 toolchain.md）。移植别的客户端时要留意：监听函数必须按消息的参数声明，少写或多写
  参数在 x86 上能糊过去，这里会陷入（“function signature mismatch”）。
- **内核**：两个程序没撞到内核的缺口。内核的跟踪（`boot({ trace: true })`）里 SDL 示例从启动到退出的系统调用是 `socket`、`connect`、
  `sendto`、`recvfrom`（非阻塞读到 `EAGAIN` 才去 `poll`）、`poll`、`memfd_create`、`fallocate`、`fcntl`（封印）、`mmap`（共享的缓冲池，
  键表的私有映射）、`munmap`、`openat`（找光标主题与组合键表，都是 `ENOENT`）、`write`、`sigaction`、`sigprocmask` 等，除了这两种预期的
  错误没有失败的调用，内核日志里没有 “unimplemented”。SDL 还起一个线程（`wl_cursor_surface`，光标表面的事件队列），与主线程在同一个
  连接上一起读（libwayland 的 `prepare_read`/`read_events`，两边都 `poll` 同一个套接字），box 的线程与 `poll` 照常。
- **用时**（从起进程到第一帧交给合成器）：本机 4 核、Node 下 `wl-client` 映射窗口约 90 ms，`sdl3-demo` 印出第一帧 71–96 ms；本机
  Chromium 153 的演示页里 `sdl3-demo` 121–142 ms（页面模式）、121–165 ms（frame 模式）；工作站的回归（各道同时跑，一轮）：Node 73 ms，
  Chromium 182 / 186 ms，Firefox 155 160 / 106 ms（页面 / frame），WebKit 26.6 60 / 61 ms（只作记录）。`89-display.mjs` 每次打印这个数。

## 内核里的部分

三样通用的小能力（不带 Wayland 的字眼），加上把它们交给显示模块的一层（`src/kernel/display.ts`，模块拿到的窄接口在
`src/display/host.ts`：连接上的字节与描述符、读某个文件某一段在客户眼里的字节、建一个封好的只读文件）：

- **`memfd_create`**（kcall 194，`src/kernel/fs/memfd.ts`）：内存里没有名字的普通文件，`/proc/<pid>/fd/N` 显示
  `/memfd:名字 (deleted)`，`fstat` 的 nlink 为 0。封印照 Linux：`F_SEAL_SHRINK`/`GROW` 拒绝改大小（跨过结尾的写是短写，从结尾起的写
  `EPERM`），`F_SEAL_WRITE` 与 `F_SEAL_FUTURE_WRITE` 拒绝写与新的可写共享映射，有可写共享映射时加 `F_SEAL_WRITE` 得 `EBUSY`，
  `F_SEAL_FUTURE_WRITE` 让已有的映射照常写回；没带 `MFD_ALLOW_SEALING` 的生来带 `F_SEAL_SEAL`；`MFD_HUGETLB` 是 `EINVAL`。每条都先在
  真实 Linux 上跑 `tests/programs/memfd.c` 定的。文件的字节与节点计入 box 的文件上限（[limits.md](limits.md)），最后一个引用
  （描述符、映射、在途的消息）没了就还回去。
- **宿主一侧的 UNIX 监听端点**（`src/kernel/net/unix-host.ts`）：在 box 里的一个路径上建套接字节点、监听，接受盒内进程的连接，
  收发字节与描述符（`SCM_RIGHTS`，`scm.ts` 里加了宿主发、收的两个入口，宿主发出的在途描述符不记在任何用户名下）。被接受的一端
  记下连过来的进程（Linux 的 `SO_PEERCRED`），窗口的进程号就是它。原有的宿主端点只有反方向的 TCP（`connectFromHost`）。
- **按文件找共享映射**（`Mm.sharedOf`，在冲突检查已有的 `sharers` 记录上）：哪些活着的进程以 `MAP_SHARED` 映射着某个文件、
  在什么地址。`wl_shm` 的像素在客户自己的线性内存里（进程之间不共享内存，[architecture.md](architecture.md)“进程之间”），
  所以截图时直接从那个进程的内存读缓冲的那一段；没有可写的映射盖住它时退回读文件内容（客户退出或 `munmap` 时已写回）。

**按需载入**：显示模块编成单独的 `display.js`（IIFE，挂到 `self.h5boxDisplay`），放在 `process.worker.js` 旁边；内核在第一次
`enable()` 时经 `Platform.loadDisplay` 载入它：浏览器里是内核 Worker 的 `importScripts`（frame 模式下也从 frame 的源上取，CSP 的
`script-src 'self'` 允许），Node 下是动态 `import()`。三个核心脚本里只有上面的内核能力、加载这一层和 `box.display` 的 API。

## 上限与安全

客户是不可信的：消息解析不了、对象号不存在或接口不对、新编号重复或在服务端的号段、违反某个接口的规则，都先发
`wl_display.error`，再断开**那一个**客户（关连接、销毁它的对象、放掉它的描述符）；内核与别的客户不受影响，合成器自己的异常也只
按 `implementation` 断开那个客户。单元测试用随机字节和逐条构造的坏消息核对这一点。

| 上限 | 值 | 超过时 |
| --- | --- | --- |
| 一条消息 | 4096 字节（libwayland 的默认） | `invalid_method`，断开 |
| 每个客户的对象 | 16384 | `no_memory`，断开 |
| 每个客户先到、还没被消息取走的描述符 | 64 | `no_memory`，断开 |
| 每个客户没读走的事件 | 4 MiB | 断开（写进日志） |
| 客户数 | 64 | 新连接直接关掉（写进日志） |
| 共享内存池 | 256 MiB | `wl_shm.error.invalid_fd` |
| 缓冲与输出的边长 | 8192 | 缓冲：`invalid_stride`；`enable()`：`EINVAL` |

- 合成器读客户内存只经内核核对过的映射记录，范围越界就当读不到（断开那个客户）；它拿到的是只读的视图，不往客户内存里写。
- 套接字在 `/run/user/0/wayland-0`（目录 0700，属 root）：box 里的程序默认都是 root；以别的用户跑的程序连不上，要的话由嵌入方
  自己改权限。客户之间互相看不到：拿不到别人的缓冲、截不了图、发不了输入；截图与输入只来自嵌入方。

## 与快照、审计、资源上限的关系

- **快照与持久化**：`/run` 本来就不进快照、不持久化、回滚不动它（`persist.ts` 的 `VOLATILE_PATHS`），套接字节点因此在回滚后
  还在；显示的状态（窗口、焦点）不在快照里。回滚默认结束全部进程，客户随之断开、窗口消失，显示本身保持开着。
- **审计**：不记显示的事件；客户进程的启动、退出照常记（`exec`、`exit`），UNIX 套接字上的连接与输入注入不记。
- **资源上限**：客户的缓冲在它自己的线性内存里，计入它的内存；它建的 memfd 计入 box 的文件字节与节点。注意现在一块可写共享
  映射的 memfd 在内核里还有两份（文件本身，和映射写回时用来比较的副本，`mm.ts`），见“以后”。

## 测试

- 单元 `tests/unit/display.test.ts`（自带假的宿主）：线格式各类型的编解码与坏消息、协议表的操作码、注册表与绑定、映射与截图、
  12 种逐条构造的坏消息与 300 轮随机字节（每个客户要么照常、要么先收到 `wl_display.error` 再断开，别的客户照常，放掉的文件
  正好是收到的那些）、对象与描述符的上限、池外的缓冲、configure 之前的缓冲、截图时读不到的缓冲、预乘透明度的混合、缩放与按几何
  裁出窗口、输入的去向与顺序、帧回调的节拍、PNG 的 CRC 与内容；键盘：键表的结构与键码（`input()` 认得的键都在里面）、修饰键的状态机
  （与 libxkbcommon 对同一键表算出的逐条相同）、`keymap` 的文件与大小、`repeat_info`、带修饰键的事件顺序、不成对的按下与松开、第 3 版的
  键盘不收 `repeat_info`。
- 集成 `tests/integration/display.test.ts`：box 里的 Python 客户端（`display-cases.ts`，只用标准库：`socket` 的 AF_UNIX 与
  `send_fds`、`os.memfd_create`、`mmap`，自己讲线协议）连上、建窗口、应答 configure、画四个色块、提交；核对没 `enable` 时没有
  套接字、变量与监听，`windows()` 各字段，整个输出与单个窗口的像素，指针、按钮、滚轮、键盘事件按顺序到达，两个客户的层叠与点击后
  的焦点，坏客户只断开它自己，`close()` 后客户退出，客户被杀后窗口消失、套接字数与文件上限的计数回到原样，帧回调每秒 10 次，
  缩放为 2 的输出。同一个 box 里接着跑真实的客户端（`demo/apps` 里没有时登记带原因的跳过）：`wl-client` 的窗口与像素、键表经私有映射
  读到、`repeat_info`、指针与键盘事件连同 Shift、Caps Lock 引起的 `modifiers`、关窗；它违反协议时收到的错误；`sdl3-demo` 的第一帧与
  像素、鼠标、滚轮、键与文本（“a”“A”“!”）、关窗后退出；最后核对没有窗口、计数回到原样、内核日志里没有警告。
  `tests/integration/gaps.test.ts` 跑 `tests/programs/memfd.c`。
- 浏览器 `tests/e2e/steps/89-display.mjs`：演示页里自起的 box 与 frame 模式的 box 各一次，同一个 Python 客户端；PNG 在页面里用
  `createImageBitmap` 解码、从 2D 的 OffscreenCanvas 读回，核对大小与像素，再做输入的往返与关窗；有 `sdl3-demo` 时再起它，核对它的
  帧、一次点击与 Shift+A 的文本往返、关窗。

## 数字

**体积**（`npm run build`，minify；gzip 是 `gzip -9`，字节）：

| 文件 | 之前（f11aa6a） | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js` | 82 465 / 30 426 | 83 027 / 30 593 | +562 / +167（`box.display`） |
| `kernel.worker.js` | 440 726 / 150 401 | 446 209 / 152 253 | +5 483 / +1 852 |
| `process.worker.js` | 90 411 / 32 857 | 90 481 / 32 876 | +70 / +19（`SYS_memfd_create`） |
| `display.js`（新，按需） | — | 24 574 / 9 313 | |

`kernel.worker.js` 的增量（esbuild 的 metafile）：显示的加载与窄接口 `kernel/display.ts` 1 848，`memfd.ts` 1 451，`unix-host.ts`
1 200，`scm.ts` +259，`fs.ts` +181，`mm.ts` +169，`worker.web.ts` +112，其余（`abi.ts`、`socket.ts`、`misc.ts`、`service.ts`）
各几十字节。

第 2 步（键盘）只改了 `display.js`：之前（2ec5f81）24 933 / 9 406，之后 30 157 / 11 809，**+5 224 / +2 403**；其中生成键表的
`keymap.ts` 4 687（键的表、模板与修饰键的状态机），`keys.ts` +229（小键盘等键名），`display.ts` +306。`h5box.js`（86 390 / 31 877）、
`kernel.worker.js`（447 281 / 153 250）、`process.worker.js`（90 481 / 33 099）逐字节不变。键表在启用时生成，6 252 字节（含 NUL），
每个键盘对象发同一个文件。

盒里的客户端（程序包里，用到才下载；预处理后的字节 / gzip `-9`）：`wl-client.wasm` 107 331 / 43 379，`sdl3-demo.wasm` 1 842 887 /
545 186（各个静态库的大小、预处理做了什么见 [toolchain.md](toolchain.md)“Wayland 客户端栈”）。

**用时**（本机 4 核，Node 22；合成与编码在内核所在的线程上）：

| 项 | 数字 |
| --- | --- |
| 1280×800 一帧，从提交到拿到 PNG（就是一次截图：合成 + 编码；提交本身不拷贝） | 纯色 22 ms，渐变 40 ms，噪声（压不动）197 ms |
| 其中 PNG 编码（`CompressionStream('deflate')`，不做行过滤） | 纯色 14 ms（5.9 KB），渐变 31 ms（680 KB），噪声 178 ms（4.1 MB） |
| 每条消息在合成器里的开销（一次读进来 2 万条） | 不回事件的 1.4 µs，要回两个事件的（`wl_display.sync`）2.8 µs |
| 浏览器里一次截图（1280×800 的输出、一个 120×80 的窗口，含经 postMessage 的往返） | 本机 Chromium 153：页面模式 42 ms、frame 模式 44 ms；工作站（回归时，各道同时跑，两轮）：Chromium 26–27 / 45–61 ms，Firefox 155 12–21 / 12–31 ms，WebKit 26.6 28 / 28 ms（一轮） |
| 同一张 PNG 的大小（各家的 `CompressionStream` 压得不同） | Chromium 6.2 KB，Firefox 21.8 KB，WebKit 6.6 KB |
| `enable()` 第一次（下载并执行 `display.js`） | Chromium 5–10 ms，Firefox 13–56 ms，WebKit 6 ms |

`89-display.mjs` 每次打印这几个数（回归的日志里有）。

## 以后

- 第 2 步剩下的：foot（还要 pixman、fcft 与它的 fontconfig、freetype、可选的 harfbuzz、utf8proc，以及字体）与 LVGL 的示例。别的
  布局（键表现在只有 US）、组合键表（`/usr/share/X11/locale`）、光标主题，用到时再加。
- 第 3 步：显示模块搬进页面建的 Worker（窄接口换成消息），每个表面一块 canvas、DOM 外壳、真实的键鼠与剪贴板；那时 commit 才上传
  损伤区域，截图改从 canvas 取。
- 可写共享映射的 memfd 在内核里的两份（文件内容与写回比较用的副本）：wl_shm 的池子只有客户一个映射者，可以不留比较副本、
  文件内容按需才分配；量过之后再做。
- 行过滤（Up/Sub）能把渐变类的 PNG 压小，代价是每像素一次减法；截图慢了再说。
