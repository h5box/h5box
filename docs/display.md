# 显示：box 里的图形程序

> 状态：图形界面一期第 1–3 步与第 4 步之一（[gui.md](gui.md)“一期的分步”），2026-11-22。box 里讲 Wayland 的一个子集，合成器是
> TypeScript 写的、跑在内核的 Worker 里（Node 下在宿主进程里）；无头时嵌入方列窗口、取 PNG、注入键鼠。只认 `wl_shm`（软件绘制）的
> 客户端，GL/WebGPU 是二、三期。第 2 步：键盘做全（XKB 键表、修饰键、`repeat_info`），真实的客户端库连得上：libwayland-client 写的
> C 程序与 SDL3（Wayland 驱动、软件渲染、libxkbcommon），见“真实的客户端”。第 3 步之一：**接到页面上**（`attach`），每个窗口一块
> canvas，人用键鼠操作，见“页面上的屏幕”。第 3 步之二：**窗口管理**进合成器（叠放与激活、移动、缩放、最大化、最小化、全屏，无头与页面
> 共用），页面上的**默认外壳**（窗口框与面板，可关掉自己画），**文本剪贴板**（盒里程序之间、嵌入方、系统剪贴板），见“窗口管理”
> “默认外壳”“剪贴板”。第 2 步之余：**foot**（终端）在 box 里、页面上能用，合成器为它加了**子表面**、**输入区域**与
> **光标**（客户的图与 `wp_cursor_shape_v1`，页面上是 CSS 的光标；这些原是第 4 步的），见“子表面与光标”“foot：终端”。
> 一期收尾：**弹出窗口**（`xdg_popup`、`xdg_positioner`，`xdg_wm_base` 第 3 版）、**分数缩放**（`wp_fractional_scale_v1`、
> `wp_viewporter`，缩放取 1–4 之间的 120 分之几，页面上逐设备像素）、**LVGL** 的小部件演示，见“弹出窗口”“分数缩放”“LVGL：小部件演示”。
> 二期第 1 步：**OpenGL ES 的窗口**，EGL 的窗口表面由进程的 GPU Worker 直接画在页面的 canvas 上（自己的协议 `h5box_gpu_v1`），见
> “OpenGL ES 的窗口”与 [gui.md](gui.md)“二期第 1 步”。二期第 2 步：OpenGL ES 3.0 补齐，**raylib** 与 **Dear ImGui** 的示例窗口在页面上
> 能用，见“OpenGL ES 的窗口”与 [gui.md](gui.md)“二期第 2 步”。浏览器能力第一批（2026-11-23）：**指针锁**（`zwp_relative_pointer_v1`、
> `zwp_pointer_constraints_v1`，页面上是浏览器的指针锁）、**全屏与键盘锁**（程序的全屏带页面进浏览器的全屏），frame 模式下由嵌入方用
> `FrameOptions.allow` 打开，见“指针锁、全屏与键盘锁”；`box.persistStorage()` 见 [architecture.md](architecture.md)“隔离的源”。
> 浏览器能力第二批（2026-11-23）：**输入法**（`zwp_text_input_v3`，页面上在程序光标处放隐藏的 textarea 收组字；无头时 `input()` 的
> `text`、`preedit` 事件），foot 打开输入法；**CJK 字体层**（Noto Sans SC，按需挂上），见“输入法”与 [images.md](images.md)“字体”。
> 浏览器能力第四批（2026-11-23）：**拖入**（系统里的文件、文字拖到窗口上，Wayland 的拖放，文件经只读的 Blob 挂载进盒；无头时 `input()` 的
> `drop`）、**带类型的剪贴板**（粘贴的图片进盒里，`readClipboard(type)`、`writeClipboard({ 类型: 字节 })`）、**常亮**（`zwp_idle_inhibit_manager_v1`，
> 页面上是 Screen Wake Lock；`WindowInfo.inhibitsIdle`），见“拖放”“剪贴板”“常亮”。
> 桌面给 agent（2026-11-24）：**输入的来源与仲裁**（`input()`、`update()`、`close()` 的 `source: 'agent'`，用户优先，坐标所对的
> `output` 过期即 `ESTALE`；`operator()`、`onOperator()`）、页面上的**操作提示**（agent 的指针与“正在操作”）、`capture()`（缩小的图连同
> 那一刻的输出与窗口）与 `info()`，见“输入的来源与仲裁”“操作提示”；给模型的工具见 [agent.md](agent.md)“桌面工具”。
> 桌面第 2 步第二段（2026-11-24）：用户正在操作时 **agent 起的程序的新窗口不拿键盘、不盖住用户在用的窗口**（`launch()` 的 `source: 'agent'`、
> `started()`），见“输入的来源与仲裁”的“agent 起的新窗口”。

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
  { type: 'relative', dx: 5, dy: -2 },               // 相对移动（输出的像素）：程序锁了指针时只给它，没锁时像鼠标一样挪动指针
  { type: 'key', key: 'KeyA', pressed: true },       // KeyboardEvent.code，或 Linux 键码
  { type: 'key', key: 'KeyA', pressed: false },
  { type: 'preedit', text: 'zhong', cursor: 5 },     // 输入法的组字串（光标是 UTF-16 下标），见“输入法”
  { type: 'text', text: '中文' },                    // 输入法提交的文字；程序没启用文本输入时按键表逐键打（只有 ASCII）
  { type: 'drop', x: 50, y: 40, files: [file] },     // 把文件（或 text: '…'）拖到这里放下，见“拖放”
]);
await box.display.close(1);                          // 请程序关窗（xdg_toplevel.close）
await box.display.update(1, { x: 300, y: 200 });     // 移动；{ width, height } 要程序换大小；{ state: 'maximized' }；{ focused: true }
const stop = box.display.onWindows((list) => {});    // 窗口一有变化就以 windows() 的样子告诉；stop() 停
await box.display.writeClipboard('text');            // 设成盒里的剪贴板（选区）
await box.display.readClipboard();                   // 盒里的剪贴板的文本，没有就是 null
await box.display.writeClipboard({ 'image/png': png }); // 按类型给字节（Uint8Array、Blob 或文本），只提供这些类型
await box.display.readClipboard('image/png');        // 选区按这个类型的字节（Uint8Array），没有这个类型就是 null

await box.display.info();                            // 现在的输出（接着页面时跟着容器走），样子同 enable() 的回答
const shot = await box.display.capture({ maxSide: 1568, maxPixels: 1_150_000 }); // 缩小的 PNG，连同那一刻的 output 与 windows
await box.display.input(events, { source: 'agent', output: shot.output }); // agent 的输入：用户优先；输出已不是 shot.output 时 ESTALE
const off = box.display.onOperator((o) => {});       // 谁在操作：{ who: 'user' | 'agent' | null, pointer, holding, wait }

await box.display.attach(document.querySelector('#screen'));  // 显示铺满这个元素：每个窗口一块 canvas，默认外壳、剪贴板
await box.display.attach(el, { shell: false, clipboard: false }); // 不要默认外壳、不与系统剪贴板来往
await box.display.attach(el, { drop: false });                // 拖到屏幕上的东西不进盒（归页面自己处理）
await box.display.attach(el, { desktop: { lang: 'zh-CN' } }); // 外壳的桌面模式：桌面图标、任务栏（desktop.md）
await box.display.attach(el, { agent: { quietMs: 2000, idleMs: 5000, notice: 'AI 正在操作' } }); // 见“输入的来源与仲裁”“操作提示”
await box.display.detach();                                   // 取下来，回到无头

await box.display.apps({ lang: 'zh-CN' });           // 盒里的程序（.desktop 的登记）；icon()、launch()、onApps() 见 desktop.md
await box.display.openFiles('/root/docs');           // 桌面模式下开一个文件窗口（不给路径是家目录），回窗口的 id；见 desktop.md“文件窗口”
await box.display.attach(el, { web: { links: ({ app, port }) => port === 8123 } }); // 不用 frame 时哪些盒里的页面开在网页窗口里（默认不开）
```

签名（`src/api/display.ts`，类型从 `h5box` 与 `h5box/node` 导出：`BoxDisplay`、`DisplayOptions`、`DisplayInfo`、`WindowInfo`、`DisplayInput`、
`DisplayInputOptions`、`DisplayCapture`、`DisplayOperator`、`WindowChange`、`WindowState`；`AttachOptions` 只从 `h5box`；程序的类型见 [desktop.md](desktop.md)）：

| 方法 | 说明 |
| --- | --- |
| `enable({ width?, height?, scale?, frameRate? }): Promise<DisplayInfo>` | 输出 1280×800 像素、缩放 1、帧回调每秒 10 次（0 < x ≤ 240）是默认；边长 1–8192；缩放是 1–4 之间的 120 分之几（1.25、1.5、1.1 可以，1.3333 是 `EINVAL`），见“分数缩放”。再调一次：选项相同（或不给）返回同一份，不同则 `EBUSY` |
| `windows(): Promise<WindowInfo[]>` | 已映射的顶层窗口，自下而上：编号、标题、`app_id`、窗口几何（`set_window_geometry`，没有就是整个表面）在输出上的位置与大小、是否有键盘焦点、建它的进程号；`state`（`normal`、`maximized`、`fullscreen`、`minimized`、`tiled-left`、`tiled-right`：贴左半、右半，见“窗口管理”）、`decorated`（框由外壳画）、`resizable`（最小与最大尺寸不同）；`inhibitsIdle: true`：它的程序要求别熄屏（见“常亮”），没有时不带这个字段；`app`：它属于哪个登记的程序（`launch()` 起的按进程号，别的按 app_id；登记读过之后才有，对不上不带，见 [desktop.md](desktop.md)） |
| `screenshot({ window? }): Promise<Uint8Array>` | PNG（8 位 RGBA）：整个输出（底色 #202020，不透明），或一个窗口的几何范围（保留它自己的透明度）。窗口还没有内容时 `EBUSY`。网页窗口与文件窗口在整个输出里是一块占位色，单截它 `EOPNOTSUPP`（[desktop.md](desktop.md)“网页窗口”“文件窗口”；`capture()` 同） |
| `info(): Promise<DisplayInfo>` | 显示现在的样子：同 `enable()` 的回答，宽高与缩放是此刻的输出（接着页面时是页面的）；接着有语言的桌面时 `lang` 是 `launch()` 给程序的 `LANG`（不在 `env` 里） |
| `capture({ window?, region?, maxSide?, maxPixels? }): Promise<DisplayCapture>` | 同 `screenshot()` 的图，或输出上的一块（`region`：输出像素的 `{ x, y, width, height }`，裁到输出里；与 `window` 只能给一个），长边超过 `maxSide`、像素超过 `maxPixels` 时由合成器按方块平均缩小（不放大）；回答 `{ png, width, height, area, output, windows }`：图的大小、它画的是输出上哪一块（输出像素）、那一刻的输出与窗口清单（与画图在同一个任务里取）。坐标依它换算 |
| `input(events, options?): Promise<void>` | 依次注入；有一条不认得就整批不做（`EINVAL`）。`drop` 在程序答复之后才放下（至多 1 秒），一次接一次；返回的 promise 在这一批（和之前）的 `drop` 做完时才成，同一批里它后面的别的事件不等它（见“拖放”）。`options`（`DisplayInputOptions`）：`source: 'agent'` 是 agent 的输入，可能被拒（`EBUSY`、`ECANCELED`，见“输入的来源与仲裁”）；`output: { width, height, scale }` 是这批坐标所依据的输出，不是现在的输出就 `ESTALE`、什么也不做；`sync: true` 在这一批之后给有键盘的程序（没有时给指针下的）发 `xdg_wm_base.ping`，等它回 `pong` 之后再提交一次窗口表面才成（工具包可能在同一帧里不按到达的先后处理输入法的文字与按键，下一批要落进下一帧）；这一批经输入法提交了文字（`text` 事件、程序启用了输入法）时等两次提交（craft-libs 在输入法提交后的下一遍里吞掉回车、Esc、退格、Delete、空格，`ime.rs` 的 `GUARD_FRAMES`）。`source: 'agent'` 的 `text` 在键盘落在一个程序上、整段是可见 ASCII 时按键表逐键按（照锁定的 CapsLock 加减 Shift），不经输入法；嵌入方自己的 `text` 与用户的输入不变，至多 500 毫秒，到时照样成、不报错；用户接管、程序断开时当即成，没有这样的程序时不等。不给选项的与以前一样 |
| `close(id, options?): Promise<void>` | 没有这个窗口时 `ENOENT`；`options` 同 `input()` 的 |
| `update(id, change, options?): Promise<void>` | 像外壳那样改一个窗口（`WindowChange`，输出的像素）：`focused: true` 提到最上、给键盘（最小化的先显示）；`state`；`x`、`y` 立即移动（最大化、全屏、贴边时是还原后的位置）；`width`、`height` 经 configure 要程序换大小，程序按它提交后才换，同给的位置随之生效。见“窗口管理”。没有这个窗口 `ENOENT`，不认得的值 `EINVAL`；`options` 同 `input()` 的 |
| `onWindows(listener): () => void` | 窗口有变化（来、去、移动、换大小、焦点、标题、状态）时，以 `windows()` 的样子调 `listener`，一个任务里的变化合成一次；返回的函数停止。订阅时不先调一次 |
| `operator(): Promise<DisplayOperator>` | 谁在用这个座位：`who`（`'user'`：用户按着键或按钮、或在安静期内；`'agent'`：agent 的输入在空闲时长内来过、且在用户的之后；`null`）、`pointer`（`who` 是 `'agent'` 时它最后放指针的地方，输出像素）、`holding`（用户按着）、`wait`（agent 的输入还要等几毫秒） |
| `onOperator(listener): () => void` | `who`、`pointer`、`holding` 变了时调 `listener`（安静期、空闲时长到点时也会变）；返回的函数停止。开始订阅时（此前没有订阅者）先以当时的状态调一次，之后的订阅者等下一次变化 |
| `readClipboard(type?): Promise<string \| Uint8Array \| null>` | 盒里剪贴板（选区）的文本：没有、或没有文本类型时 `null`；程序的选区经管道读到它关上为止，5 秒没写入 `ETIMEDOUT`，过 16 MiB `EFBIG`。给了 `type`（MIME 类型，如 `'image/png'`，大小写不论）：选区按这个类型的字节，没有这个类型 `null`，过 64 MiB `EFBIG`；空串 `EINVAL` |
| `writeClipboard(data): Promise<void>` | `data` 成为盒里的剪贴板，有键盘的程序当即得到它（别的程序在拿到键盘时）：文本（以五种文本类型提供），或 `{ 类型: 字节 }`（`Uint8Array`、`Blob`（程序要时才读）或文本按 UTF-8，1–64 个类型，只提供这些）；别的 `EINVAL` |
| `attach(container, { scale?, shell?, clipboard?, drop?, desktop?, agent?, web? }): Promise<DisplayInfo>` | 显示接到页面上，铺满 `container`（一个元素，要有大小），输出跟它走；`scale` 同 `enable()` 的，不给就按 `devicePixelRatio` 取到 120 分之几（限在 1–4）并跟着变；`shell: false` 不要默认外壳；`clipboard: false` 不与系统剪贴板来往（见“剪贴板”）；`drop: false` 拖到屏幕上的东西不进盒（见“拖放”）；`desktop: true` 或选项（语言、启动器、文字、样式、环境变量、位置的显示名与不列 `places`）：外壳的桌面模式（默认关，见 [desktop.md](desktop.md)；与 `shell: false` 一起、选项不对是 `EINVAL`）；`agent: { quietMs?, idleMs?, notice? }`：用户输入后 agent 等多久、agent 停下多久算不在操作（整毫秒，0–60000，别的值用默认），提示的文字或 `false`（见“输入的来源与仲裁”“操作提示”；都是纯数据，frame 模式照样传）；`web: { links? }`：盒里 `Link` 条目的页面开不开在网页窗口里（函数，收到 `{ url, app, port }`，回 `true` 才开；不给时 frame 模式开、不用 frame 时不开；留在嵌入方的页面里，不进 frame；不是函数 `EINVAL`，见 [desktop.md](desktop.md)“网页窗口”）。回答接上时的输出。已接着 `EBUSY`，不是元素 `EINVAL` |
| `apps({ lang? })`、`icon(名字或 id, { size? })`、`launch(id, { files?, uris?, env?, source? })`、`onApps(listener, { lang? })` | 盒里的程序（freedesktop 的 `.desktop` 与图标）：列出、取图标、启动（回进程号；指向盒自己的服务的 `Link` 开网页窗口，回窗口的 id；`source: 'agent'` 见下一行）、听变化，见 [desktop.md](desktop.md) |
| `openFiles(path?): Promise<number>` | 开一个文件窗口（外壳自己的文件资源管理器，`kind: 'files'`），显示目录 `path`（盒里的绝对路径，不给是家目录；按名字规范化，`/root/../etc` 是 `/etc`，`windows()` 里的 `path` 总是规范的；`''` 是“此电脑”，存储的总览，不是目录，它的 `path` 就是 `''`），回窗口的 id。只在接着带桌面的页面时有（`attach(el, { desktop })`）：无头、Node、不带桌面 `EOPNOTSUPP`；路径不是绝对路径或过 4096 个字符 `EINVAL`，没有 `ENOENT`，不是目录 `ENOTDIR`；页面自己的窗口过 16 个 `EAGAIN`。见 [desktop.md](desktop.md)“文件窗口” |
| `started(pid, { source: 'agent' }): Promise<void>` | 进程 `pid` 是 agent 起的：用户正在操作时，它与它起的进程（终端上的除外）的新窗口不拿键盘、不盖住用户在用的窗口（见“输入的来源与仲裁”的“agent 起的新窗口”）。`launch()` 带 `source: 'agent'` 时自己说。已经没有的进程什么也不做；`source` 不是 `'agent'`、`pid` 不是正整数 `EINVAL` |
| `detach(): Promise<void>` | 取下来：页面上的东西全拿走，输出回到 `enable()` 给的；没接着时什么也不做 |

- 没 `enable()` 时其余的都是 `ENODEV`，box 里也没有套接字、没有监听，`box.env` 里没有那两个变量，`display.js` 也没下载。
- 精简 box（`fallback: 'lite'`）的 `box.display` 每个方法都以 `EOPNOTSUPP`（Linux 上与 `ENOTSUP` 同值）拒绝；Node（`bootH5Box`）没有页面，
  `attach`、`detach` 也是 `EOPNOTSUPP`（与“这个环境做不了”的惯例一样），其余照常。
- 页面模式、frame 模式、Node 三处的无头用法相同；frame 模式下合成器在 frame 源上的内核 Worker 里，PNG 经 MessagePort 回到嵌入页，
  接到页面上时屏幕在 frame 的文档里（见“页面上的屏幕”）。
- `box.env` 只影响此后由嵌入方起的进程；已经在跑的 shell 要自己 `export`（与 Linux 上后起的会话一样）。

## 语义

- **坐标**：输出是 `width × height` 像素；缩放为 n 时，客户看到的尺寸与位置以 n 像素为一个单位（`wl_output.scale`），
  客户用 `wl_surface.set_buffer_scale(n)` 交 n 倍的缓冲就是一一对应，不交就按最近邻放大（页面上由浏览器放大）。分数的缩放见“分数缩放”。
  嵌入方给的、拿到的一律是输出的像素（单位乘缩放、四舍五入）。接到页面上时一个单位是一个 CSS 像素，输出是容器的大小乘缩放。
- **摆放与层叠**：新窗口按映射的次序叠在最上面，位置是左上角起每个错开 32 个单位（8 个一轮；有外壳时再让出窗口框，放在工作区里，大的直接最大化：“窗口管理”的“新窗口”）；按下按钮把窗口提到
  最上并给它键盘焦点。新映射的窗口得到键盘焦点；有焦点的窗口没了或最小化了，焦点给最上面显示着的那个。其余见“窗口管理”。
- **configure**：给的尺寸是 0×0（客户自己定），除非要它换大小、最大化或全屏（见“窗口管理”）；状态里有没有 `activated` 随键盘焦点变，
  焦点一变就重发。客户应答（`ack_configure`）之前附上缓冲是协议错误（`xdg_surface.error.unconfigured_buffer`），与规范一致。
- **缓冲**：`commit` 时不拷贝也不合成，只记下这个表面现在显示哪块缓冲；要截图时才从客户自己的内存里读（见“内核里的部分”）。
  接到页面上时，有新内容的 `commit`（新 `attach` 或有 `damage`）还把这块缓冲交给页面画一遍。表面换成另一块缓冲时发 `wl_buffer.release`
  （页面还在画它时，等画完）；客户销毁了正在显示的缓冲，就先留一份它的像素。读不到（客户把文件截短了、
  映射没了且文件里没有）就按 `wl_shm.error.invalid_fd`（“error accessing SHM buffer”）断开那个客户，同 libwayland。
- **帧回调**：无头时没有人在看，所以每秒只发 `frameRate` 次：每个节拍把所有挂着的 `wl_surface.frame` 一起回答，没有挂着的就不设定时器。
  盒里的动画因此每秒只画 10 帧，不空转。接到页面上、页面可见时跟页面的帧（见“页面上的屏幕”）。`wl_display.sync` 立即回答。
- **输入**：与页面上的真实输入走同一个函数：指针落在最上面的、包含该点的表面上（子表面也算，只看输入区域里，见“子表面与
  光标”），换表面时发 `leave`/`enter`，同一表面内发
  `motion`，每组事件后跟 `wl_pointer.frame`；按下按钮还会把键盘焦点给那个窗口。按钮按着时指针留在按下的那个表面上（隐式抓取，同
  Weston）：移出它也照发 `motion`（坐标可以在表面外、为负），全部松开后才按指针所在重新算 `leave`/`enter`。按钮与键一样成对：已按下的
  再按下、没按下的松开都不发事件。滚轮发 `axis_source(wheel)`、`axis_discrete`（格数）
  与 `axis`（一格 10，同 Weston）。键盘事件给有焦点的窗口，见下面的“键盘”。
- **关窗**：`close()` 只是请求，程序可以不理（例如弹“未保存”）；程序退出或断开时它的窗口、对象、文件一并清掉。

## 窗口管理

第 3 步之二。都在合成器里（`src/display/display.ts`），无头与页面上是同一份代码，Node 里可测；外壳与嵌入方经 `update()` 操作，
经 `onWindows()`（或页面的布局消息）知道变化。

- **新窗口**：客户第一次带缓冲提交时摆（这时才知道它要多大）。无头、没有外壳时同以前：从 (0, 0) 起每个错开 32（8 个一轮）。页面上有外壳时，
  按窗口框（几何加标题栏与边）对工作区（输出减面板）：宽、高都放得下且面积不到八成的，照层叠摆（从 `ShellMetrics.left` 起），下一格会
  伸出工作区就从头再来（比上一轮的起点错开半格 16，不正好盖住旧窗口），仍放不下的往左、往上挪，框整个在工作区里；宽或高放不下、或面积到了八成的（与 GNOME 的 auto-maximize
  同一个思路），当即最大化（同 `update` 的 `state: 'maximized'`，外壳的按钮显示成还原），还原的大小是工作区的四分之三（不比它原来的大，
  限在客户的最小最大尺寸里）、位置照层叠摆；客户在第一帧之前自己要了最大化或全屏的，照它要的，不改判，只定还原的大小与位置；
  改不了大小的（最小与最大尺寸相同）、最小尺寸就放不进工作区的，不最大化，放在工作区左上角，标题栏与按钮看得见。
  之后每次还原（外壳的按钮、`update`、客户的 unset_maximized/unset_fullscreen）都按那时的工作区：还原的大小放不进就收成它的四分之三，
  位置挪到框整个在工作区里（最小尺寸比它还大的放左上角）。
  客户按最大化的大小提交之前，第一帧仍按它自己的大小画在还原的位置。页面自己的窗口（网页、文件、任务管理器、记事本）同一套层叠，
  大小限在框放得进工作区（不自动最大化）。已有窗口在输出变小之后照下面“接上页面或输出变了”的规则，不重新摆。
- **激活**：按下（指针在窗口的表面或框上）、`update(id, { focused: true })`、面板上点它：提到最上，最小化的先显示，给键盘焦点
  （`configure` 带 `activated`，失去的那个重发不带的）。
- **移动**：`update` 的 `x`、`y` 立即生效，只改位置，不重新上传像素（页面上挪 canvas）。拖窗口框的标题栏、客户的
  `xdg_toplevel.move` 由合成器跟着指针移，移动时让标题栏留在输出上（顶边不出上沿，至少 32 个单位可见）；松开在边上贴边或最大化，
  拖贴着的、最大化的窗口是拖离还原，见下面“贴边与拖离还原”。
- **缩放**：合成器经 `configure` 给新的大小（窗口几何的单位），限在客户的 `set_min_size`/`set_max_size`（随 commit 生效；负数或最小大于
  最大是 `invalid_size`）与 8192 像素之内；窗口的大小总是客户提交的缓冲（或几何）的大小，所以**客户按新大小提交后才换**。
  交互缩放（拖框的边与角、客户的 `xdg_toplevel.resize`）期间 `configure` 带 `resizing`，客户确认上一个之后才发下一个（不让慢的客户
  积压），松开后再发一个不带 `resizing` 的；从左、上边缩放时，客户每次按新大小提交，右、下边留在原处。`update` 的 `width`、`height`
  不带 `resizing`；同时给了位置的，位置在客户按新大小提交后才换。客户自己改大小（不经 configure）照样生效，之后的 `configure` 给 0×0。
- **最大化、全屏、最小化、还原**：客户的 `set_maximized`、`unset_maximized`、`set_fullscreen`、`unset_fullscreen`、`set_minimized` 与
  `update` 的 `state` 都认。最大化：几何占满输出，减去面板与标题栏（有外壳时）；全屏：整个输出，没有框，比输出小时摆在正中；
  从正常状态进入时记下大小，还原时用 `configure` 要回这个大小、回到原来的位置。状态是双缓冲的：`windows()` 的 `state` 与位置在客户确认
  那个 `configure` 并提交之后才变（客户的请求即便没有变化也照规范回一个 `configure`）。最小化是合成器自己的（xdg-shell 第 1 版没有这个
  状态，客户不知道）：不显示、不在截图里、不接指针，键盘交给最上面显示着的窗口；`focused: true` 或面板让它再显示。全屏时
  `set_maximized` 只改还原后的状态（同规范）。
- **贴边与拖离还原**（照 Windows：拖到左右边上贴成半屏、拖到顶上最大化、拖开还原）：
  - 状态 `tiled-left`、`tiled-right`（`WindowState`，`update` 的 `state` 也认）：几何是工作区（输出减面板）的左半、右半，宽是奇数时左边
    向下取整、多的一格给右边；有外壳时同最大化，只在几何上方留标题栏、没有四周的边（布局里框的 `border` 是 0），所以不能拖边缩放，客户
    的 `resize` 也同最大化一样不理。与最大化互斥，在全屏底下留着（同 `set_maximized`），全屏回来仍贴着；最小化再显示仍贴着。
  - 进入：交互移动（拖框的标题栏、客户的 `xdg_toplevel.move`）松开时，指针离输出的左、右沿不超过 8 个单位（`SNAP`，被捕获后跑到输出外面也算）
    贴那一半，离上沿不超过 8 个最大化；角上左右优先。指针没动过的按下与松开不算（在边上点一下标题栏什么也不变）。只在有外壳
    （`ShellMetrics`）时有；无头与 `shell: false` 时拖到边上只是移动。窗口记着的还原位置是这次拖动开始时的位置。
  - 预览：移动中指针进了贴边区、窗口贴得上去时，布局消息（`ToPage` 的 `layout`）带 `snap`：松开后窗口框的位置（单位，`{ x, y, width, height }`：
    半边或整个工作区，含标题栏）；指针出了贴边区、松开、移动结束（窗口没了、客户断开、被最小化、状态被改）时撤掉。只在有的时候带，没有时
    布局消息与以前逐字节相同，变了才发；`windows()`、`onWindows()` 与无头都没有它。外壳照它画半透明的框（[desktop.md](desktop.md)“贴边与显示桌面”）。
  - 拖离还原：按住贴着的或最大化的窗口的标题栏（或客户对它发 `move`，以前不理），指针离按下处横或竖超过 8 个单位之后：还原成记着的
    大小（照上面的还原规则收进工作区），摆到指针仍在标题栏上、横向比例同按下时（指针在窗口宽度上的比例）、离几何顶边的距离也同按下时的位置，
    标题栏照“移动”的规则留在输出上，移动接着进行（还能再拖到边上贴边）。客户窗口的状态是双缓冲的：客户按还原的大小提交之前窗口留在原处，
    提交后一步落到那时的指针下；松开时还没提交的，提交后按松开时的指针落位。页面自己的窗口当即生效。没移出 8 个单位就松开什么都不变。全屏的窗口照旧拖不动。
  - 转换：标题栏两次按下，贴着的 → 最大化，最大化的 → 正常（不回贴着）；`update` 的 `state: 'normal'` 还原；客户的 `set_maximized` 从贴着的
    到最大化、`unset_maximized` 对贴着的窗口不改状态（它没最大化，照规范仍回 `configure`）。记着的正常大小只在离开正常状态时记一次（客户还没按
    要它的大小提交时记要的那个），贴着、最大化、全屏之间转换不覆盖。
  - 给客户的：`configure` 的大小是那一半（有外壳时减标题栏）；`xdg_wm_base` 第 2 版起的客户带 `tiled_left` 或 `tiled_right` 与 `tiled_top`、
    `tiled_bottom`，第 1 版的只给大小；都不带 `maximized`。离开时不再带。工作区变了（输出改大小、接上或取下页面、面板高度变）照新的那一半
    重新 `configure`，同最大化。
  - 贴不上的：最小与最大尺寸相同的、外壳不给最大化的（选择框）不贴边、不因拖到顶而最大化、不出预览；最小宽度大于左半或最大宽度小于右半的
    不贴左右（顶照旧）。`update` 设贴边用同一个判断（除了要有外壳：无头时也能设，贴输出的一半）：贴不上的不做、状态不变，
    报 `EOPNOTSUPP` 并说原因（设最大化照旧不拦）；外壳的快捷键吞掉这个拒绝，不必自己判断。
  - 页面自己的窗口（网页、文件、任务管理器、记事本）同一套，当即生效。agent 与嵌入方的输入走同一条路，“输入的来源与仲裁”的规矩不变；
    agent 的 `desktop_manage` 有 `tile_left`、`tile_right`（贴不上时如实说没变）。
  - 内核一侧：没有交互移动时指针事件的处理没多一个分支；移动中每次指针事件只多常数次比较。新状态与预览不加任何没有上限的东西：预览由
    正在进行的移动算出，移动结束（含窗口没了）它就没了。
- **客户发起的移动与缩放**（`xdg_toplevel.move`、`resize`）：只在它的表面上有按钮按着（隐式抓取在它那里）时开始，否则不理；期间指针
  不归任何客户（它先收到 `leave`），全部按钮松开后结束，指针按位置重新进入。全屏的窗口不能这样移动，最大化、贴边、全屏的不能这样缩放（规范允许不理；最大化、贴边的移动是拖离还原），
  最小与最大尺寸相同的窗口不能缩放。`resize` 的边不在枚举里是 `invalid_resize_edge`。
- **服务端窗口框**（`zxdg_decoration_manager_v1`）：客户要 `client_side` 就由它自己画（`decorated: false`），要 `server_side`、`unset_mode`
  或根本不用这个协议，都由外壳画框（`decorated: true`）；销毁装饰对象回到客户自己画。协议说不协商的客户“照它自己的意思”画，这里仍给框：
  盒里的简单程序（这里的测试客户）既不画框也不用这个协议，没有框就拖不动（SDL3 用这个协议要服务端画）；自己画框又不用这个协议的
  程序会有两层框。错误：对已有装饰对象的 toplevel 再要是 `already_constructed`，toplevel 已有缓冲是 `unconfigured_buffer`，
  模式不是 1、2 是 `invalid_mode`；toplevel 先于装饰对象销毁时装饰对象变成空壳（不报 `orphaned`，宽松些）。
- **窗口框的命中**：页面上有外壳时，合成器知道外壳的尺寸（`ShellMetrics`：标题栏 30、边 5、面板 36，CSS 像素），按它给每个有框的窗口
  一块框：标题栏在几何上方，正常状态下四周再有 5 的边（最大化、贴边只有标题栏，全屏没有）。指针在框上时不在任何表面上（客户收到 `leave`）；
  在框上按下左键：提到最上并给键盘，标题栏开始移动，两次按下（400 ms 内、4 个单位内）切换最大化与还原，边开始缩放（离角 16 个单位内
  是两条边）。框的部位由 `screen.ts` 的 `framePart()` 算，外壳用同一个函数显示光标。接上页面或输出变了时，标题栏出了上沿（或整个窗口出了
  输出）的窗口挪回来。无头没有框（`decorated` 仍报客户的意思）。
- **通知**：`onWindows()` 由内核的事件（`ServiceEvent` 的 `windows`）送来，只在有人订阅时发；合成器在一个任务结束时比较 `windows()`
  的 JSON，变了才发。frame 模式下事件照常到嵌入页。
- **页面自己的窗口**（[desktop.md](desktop.md)“网页窗口”“文件窗口”）：同一个栈（`stack`）里也有没有客户的窗口，内容由页面放进合成器给的窗口
  元素里：`kind: 'web'`（一个 iframe）、`kind: 'files'`（外壳的文件视图，带 `path`：它显示的目录，在“此电脑”时是 `''`）与 `kind: 'tasks'`（外壳的任务管理器，
  只有一个），一共至多 16 个。叠放、激活、`update()`、
  `close()`、最小化最大化全屏照上面的做，只是当即生效；它有键盘时没有客户有（`setFocus(null)`，原来的客户收到 `leave`）。截图里是占位。
  输入路径（`feed`、`check`、`under`、`setFocus` 等）没改，它们经 `windows` 只看客户的窗口；这种窗口框上的按下由页面先告诉合成器
  （`FromPage` 的 `press`，也算用户的输入），之后的拖动、缩放、双击最大化走同一套。文件窗口与桌面本身还会拿键盘：页面说 `keyboard`（给哪个
  文件窗口，或 null：给桌面，没有窗口有键盘），合成器抬起那个窗口、让原来的客户 `leave`，把新的布局告诉页面；文件窗口换了目录页面说 `files`
  （`path` 与标题随之变）。任务管理器拿键盘同文件窗口；盒子的上限起作用时显示经这个端口告诉桌面（`limit`）。

## 子表面与光标

foot 要的（第 2 步之余；原是第 4 步的一部分）。都在合成器里（`src/display/display.ts`），无头与页面上是同一份代码。

- **子表面**（`wl_subcompositor` 1、`wl_subsurface` 1）：`get_subsurface` 让一个还没有角色的表面成为另一个表面的子表面，放在兄弟们
  最上面。位置（`set_position`）与上下次序（`place_above`、`place_below`，对象只能是兄弟或父表面）属于父表面的待用状态，随父表面
  下一次 `commit` 生效。同步（默认）的子表面自己的 `commit` 先攒着（多次的合在一起，帧回调都留着），父表面 `commit` 时一起生效；
  `set_desync` 之后自己的 `commit` 当即生效，攒着的也当即生效；它在同步的子表面里时仍按同步算（同规范）。子表面可以再有子表面。
  `wl_subsurface.destroy` 立即把它从父表面拿下；父表面没了，它不再显示（对象还在，请求不起作用）。错误：表面已有角色或已是子表面
  `bad_surface`，父表面是它自己或它的子孙 `bad_parent`，`place_above`/`below` 的对象不是兄弟或父表面 `wl_subsurface.bad_surface`。
- **窗口是一棵表面树**：截图、指针的命中、页面上的 canvas 都按“父表面与子表面，自下而上”；窗口没设 `set_window_geometry` 时，
  几何是表面与所有子表面的外框。表面的状态分三份：待用（请求改的）、攒着（同步的子表面已提交、等父表面的）、生效。
- **输入区域**（`wl_region` 的 `add`、`subtract`，`wl_surface.set_input_region`）：随 `commit` 生效，不设或给 null 是整个表面。
  指针只落在输入区域里，区域外的落到下面的表面（同一窗口的父表面，或别的窗口）。foot 的子表面（叠层等；它自绘的窗口框除外，这里
  不用）都设空的输入区域，指针穿过它们落到网格上。`set_opaque_region` 仍只接受。
- **光标**：`wl_pointer.set_cursor`（客户拿一个表面作光标，附上的缓冲就是图，`x`、`y` 是热点；之后 `attach` 的偏移把热点往回挪，同规范）
  与 `wp_cursor_shape_manager_v1` 第 1 版（`get_pointer` 得到的设备 `set_shape`：第 1 版的 34 个形状，名字就是 CSS 的光标名，`default`
  到 `zoom-out`；之外是 `invalid_shape`；`get_tablet_tool_v2` 接受，没有数位板，不起作用）。只认指针此刻所在的那个客户的请求，且
  `serial` 不早于合成器最后发给它的 `enter`，早的不理（同 Weston：foot 用按钮事件的 serial 设形状）。表面为空或光标表面没有缓冲：
  隐藏光标。指针到了别的客户的表面上、或不在任何表面上（窗口框、空处），回到默认的箭头，直到那个客户再设。拿已有别的角色的
  表面作光标是 `wl_pointer.error.role`。无头时只记下（截图里没有光标，同以前）。

**页面上的光标**（屏幕元素的 CSS `cursor`；窗口框上仍是外壳的缩放光标）：

- 形状直接用 CSS 的光标名，由浏览器按系统的光标主题画，高分屏不糊。
- 客户自己的图：合成器把那块缓冲转成直通的 RGBA 交给页面（光标变了才发，同一张图不重发；边长超过 256 的不发，换成默认的，
  浏览器本来也不显示那么大的光标），页面画进一块 canvas、取 PNG 的 `data:` URL，设成
  `image-set(url(data:…) <缩放>x) <热点 x> <热点 y>, default`（热点按单位取整）。`image-set` 的分辨率是客户的
  `buffer_scale`，所以交 2 倍缓冲的光标在 DPR 2 下是逐像素的。
- 这样选的依据（最小原型，工作站上 Playwright 的三种浏览器，DPR 1 与 2，页面与跨源 frame，各两轮，结果一致）：`cursor` 里的
  `url(data:…)`、`url(blob:…)`、`image-set(…)` 与 `-webkit-image-set(…)` 三家都认（计算值里留着）；从像素到设好光标，24×24 的
  0.02–0.5 ms，256×256 的 Chromium 0.2 ms、Firefox 0.1 ms、WebKit 1.4–2.8 ms。frame 的 CSP（`default-src 'self'`）拦下 `data:` 与
  `blob:` 的图（每种都有违规报告），所以 `framePolicy` 加了 `img-src 'self' data:`（不加 `blob:`），加了之后没有违规。另一条路是页面画一个
  跟着指针走的元素（软件光标）：不受 CSP 管，但每次移动都要挪它、比系统光标晚一帧，不选。Firefox 的 frame 在原型里没起来（无头的
  Firefox 里原型的跨源 frame 没就绪），那一格由浏览器步骤补：Firefox 在页面里核对了，frame 里 Playwright 的 Firefox 不送指针事件，没核对。
- **嵌入页的 CSP**（不用 frame 时，屏幕在嵌入页的文档里）：客户的图要 `img-src`（没有时 `default-src`）放行 `data:`。不放行时那一张图被拦
  （一条违规报告），按 CSS 的规则用列表里的 `default`；形状不受影响。
- **没核对的**：浏览器真的把光标画了出来——无头浏览器的截图里没有光标，浏览器步骤只能读计算后的 `cursor`；浏览器对光标图大小的上限
  （MDN：Chromium 与 Firefox 不用大于 128×128 的图，建议 32×32 以内；没实测）。foot 只用形状；libwayland-cursor 自带的箭头 24 像素上下。

## 弹出窗口

一期收尾。`xdg_wm_base` 第 3 版的 `xdg_positioner` 与 `xdg_popup`（菜单、工具提示、下拉框），都在合成器里，无头与页面上同一份代码。

- **定位**（`src/display/positioner.ts`，照 xdg-shell 的规范文字写）：锚点矩形（相对父表面的窗口几何）上 `anchor` 指的角、边的中点或
  正中，弹出从那里按 `gravity` 的方向摆（某一轴没有就居中），再加 `offset`。约束区是输出减去外壳的面板（单位）；某一轴越出时按
  `constraint_adjustment` 依次试：flip（那一轴的 anchor 与 gravity 反过来，不越出才用）、slide（往回推到进来为止）、resize（裁到
  约束区里）。`set_size` 与 `set_anchor_rect` 都设过才算完整，锚点矩形可以是 0×0（规范的文字没禁止）。
- **显示**：弹出属于它父链末端的那个窗口：画在窗口自己的表面（与子表面）之上、按建立的次序叠，在截图、指针的命中里；不进
  `windows()` 与 `onWindows()`，不改窗口的几何，没有外壳的框。页面上它的表面是父窗口元素里的 canvas（随窗口移动、叠放、最小化）。
  父窗口取下、最小化或关掉时，它的弹出跟着收起（`popup_done`）。
- **grab**（`xdg_popup.grab`）：`serial` 要等于合成器发给这个客户的最后一次按下（按钮或键）的，窗口要有键盘焦点（按下就给了它），
  否则当即 `popup_done`。最上面的 grab 弹出拿键盘（父窗口仍是 `activated`），指针事件只给这个客户（指针在别的客户的表面上时，那些
  客户收不到 `enter`）；按在这个客户的表面之外（别的窗口、窗口框、空处）逐级收起：最上面的先 `popup_done`，这一下与随后的松开不交给任何人。
  别的窗口拿到键盘时整条 grab 链收起。不 grab 的弹出（工具提示）不拿键盘，客户自己关。
- **第 3 版**：`reposition`（新规则，先 `repositioned` 再 `configure`）；`set_reactive` 的弹出在父窗口移动、输出变了时按原规则
  重新约束、再 `configure`。没有 `set_parent_size`、`set_parent_configure` 的用处（父窗口的大小只由合成器给的 configure 定），收着不用。
- **协议错误**：规则不完整 `xdg_wm_base.invalid_positioner`；父对象不是 toplevel 或弹出 `invalid_popup_parent`；不是最上面的弹出先被
  销毁、或 grab 弹出不在最上面的 grab 弹出上 `not_the_topmost_popup`（都报在 `xdg_wm_base` 上，同规范）；`set_size` 不大于 0、锚点矩形
  为负、枚举越界 `xdg_positioner.invalid_input`；映射之后才 grab、父弹出不 grab 而自己 grab `xdg_popup.invalid_grab`；已有角色的
  `xdg_surface` 再要弹出 `already_constructed`。已收起的弹出可按任意次序销毁。
- **真实的客户**：SDL3 3.4.20（`SDL_CreatePopupWindow`）建弹出不调 `grab`，菜单的键盘只在 SDL 内部转给它，“点外面关上”由程序自己做
  （示例在窗口别处按下、键盘到别的窗口时关菜单）；SDL 在父窗口的帧回调回来之后才映射弹出（无头时最多晚 1/`frameRate` 秒），之前的
  `SDL_RenderPresent` 没有表面可交，所以示例在 `SDL_EVENT_WINDOW_EXPOSED` 时再画一遍。grab 与逐级收起由 Python 的测试客户（`--popup`）覆盖。

## 分数缩放

一期收尾。缩放可以是 1–4 之间的 120 分之几（`wp_fractional_scale_v1` 的单位）：`enable({ scale })`、`attach(el, { scale })`，或接到页面上
时 `devicePixelRatio` 取到 120 分之几（1.25、1.5、1.75 正好是 150、180、210 个 120 分之一）。别的数 `EINVAL`（“scale: not a number from 1 to 4 in
120ths”，误差 1e-6 以内的算是）。`DisplayInfo.scale` 是它；`windows()`、`screenshot()`、`input()` 的像素是单位乘缩放四舍五入；输出的单位数
是像素除以缩放向下取整。

- **支持分数缩放的客户**（`wp_fractional_scale_manager_v1` 1 与 `wp_viewporter` 1）：取 `get_fractional_scale` 时就收到
  `preferred_scale`（缩放 × 120），缩放变了重发；它按这个比例出缓冲（`buffer_scale` 1），用 `wp_viewport.set_destination` 说表面是多少单位。
  foot 与带 `SDL_WINDOW_HIGH_PIXEL_DENSITY` 的 SDL3 窗口是这样（不带的 SDL 窗口按 1 倍画）；LVGL 的 Wayland 驱动不用这两个协议。
- **不支持的客户**：`wl_output.scale` 是缩放四舍五入（1.25 → 1，1.5、1.75 → 2），它们按这个整数出缓冲，合成器缩放。取四舍五入
  而不是多数桌面合成器的上取整，是量过的（gui.md“一期收尾与上文不同的地方”）：1.25 下 1 倍缓冲放大的字边陡度 80.5、2 倍缓冲缩小的 128.8
  （逐像素的 133.6），但 2 倍要画、要传、要转的像素是 1 倍的 3.9 倍。
- **`wp_viewport`**：`set_source`（缓冲里取哪一块，单位是缓冲按 `buffer_scale` 折的单位）与 `set_destination`（表面多少单位）随 commit
  生效，-1 取消；截图按它取样（最近邻），页面上只画 source 那一块、canvas 的大小是 destination。错误：同一表面第二个 viewport
  `viewport_exists`、负数或 0 `bad_value`、没有 destination 时 source 不是整单位 `bad_size`、source 出了缓冲 `out_of_buffer`、表面没了还用
  `no_surface`；同一表面第二个分数缩放对象 `fractional_scale_exists`。
- **截图与页面逐像素**：客户按缩放画的（缓冲的像素与“单位 × 缩放”差不到 1，`screen.ts` 的 `span()`），截图与页面上都一个缓冲像素就是
  一个输出像素；别的按“单位 × 缩放”四舍五入的大小取样。
- **页面上**（`page.ts`）：分数缩放时每块 canvas 的 CSS 盒是设备像素的大小，`transform` 先把它移到设备像素的位置（窗口位置的单位
  × 缩放，四舍五入，同截图）再缩小 1/缩放，于是缓冲的像素落在设备像素上。最小原型（工作站，Chromium 153、WebKit 26.6、Firefox 155
  各 1.25、1.5、1.75、2 四种缩放、七种位置与大小，共 84 种）：这样放的 84 种都逐像素；直接按单位放的只有 32 种，CSS 的位置与大小
  取到设备像素的 44 种，再加 `image-rendering: pixelated` 的 48 种，其余都有边被重采样。
  整数缩放照旧（CSS 像素放）。窗口框与面板仍是 CSS 像素，由浏览器画。容器自己落在非整数的设备像素上时浏览器仍会重采样整块。
- Firefox：原型那个只放 canvas 的页面里，Playwright 的 Firefox 的 `devicePixelRatio` 随 `deviceScaleFactor` 是 1.25–2；浏览器步骤的嵌入页里
  它总是 1（DPR 2、1.5 的几步都带原因跳过；没查是哪里不同），所以 Firefox 在分数缩放下没有端到端核对过（foot 的逐像素与数字只有 Chromium、WebKit）。
- **`update()` 给的就是看到的**：`update()`、`windows()` 都是输出像素，页面上量到的 CSS 宽是单位数（给 760、1.25 倍时 CSS 608），乘
  `devicePixelRatio` 才是给的数。给的数不是整单位时取最近的单位（1.5 倍 760 → 507 单位，显示 760.5、`windows()` 报 761）。外壳自己的窗口与
  程序的窗口一样。Chromium 153 页面与 frame 各在 1、1.25、1.5、2 倍下实测相同（11-29）。**测试注意**：Playwright 的 `deviceScaleFactor`
  只改顶层页面，跨源 frame（Chromium 里另一个进程）仍是浏览器自己的像素比 1，所以“frame 里不缩”是 frame 其实在 1 倍；要 frame 真在
  分数倍下，浏览器得带 `--force-device-scale-factor` 启动。`tests/e2e/steps/99-display-window-scale.mjs`（两种模式 × 四种倍数：文件窗口的
  位置与大小、760 的取整、程序窗口 `wlwin` 的位置，给的 = `windows()` = 屏幕文档里的盒 × 像素比；非 1 倍各起一个带这个参数的 Chromium，
  Firefox 只跑页面 1 倍）；不带这个参数时 frame 的三步败在“frame 文档的像素比不是给的”（亲眼看过）。

## 页面上的屏幕

`box.display.attach(container)` 把显示接到页面上（第 3 步之一）。与 gui.md 原方案不同的地方及其依据见 [gui.md](gui.md)
“第 3 步与上文不同的地方”。

**谁在哪里**：

- 合成器（协议、窗口、焦点、帧回调、输入、截图）不动，仍在内核的线程，与无头同一份代码、同一处。
- 页面（frame 模式下是 frame 的文档）在第一次 `attach` 时载入 `screen.js`（`src/display/page.ts`），建一个显示 Worker
  （`display.worker.js`，`src/display/painter.ts`，下称画师），两条 MessagePort 连到合成器（`src/display/screen.ts`）：页面一侧收窗口的
  位置，发输入、输出的大小与缩放、页面是否可见；画师收要画的缓冲，发“画完了”与页面的帧。`attach()` 把要的脚本（`screen.js`，按选项再加
  `shell.js`、`desktop.js`）与画师的 Worker 一起要，不是一个等一个；`boot({ preload: 'display' | 'desktop' })` 把这些在启动时就要上（纯提示，`display.js`
  的正文也随启动消息交给内核），见 [desktop.md](desktop.md)“演示站的桌面页”的“启动时的请求”。
- 容器里放一个元素，里面是它自己的 shadow root（open）：屏幕、窗口的 canvas 与外壳都在里面，样式用 `adoptedStyleSheets`（构造的
  样式表，CSP 不管它；`<style>` 元素在 frame 的 `default-src 'self'` 下会被拦，三种浏览器实测），`:host { all: initial }` 挡住嵌入页继承
  下来的字体等，嵌入页的选择器进不来，里面的样式也出不去。
- 每个映射着的顶层窗口一个元素：绝对定位在窗口表面的左上角，叠放用 `z-index`（自下而上第 i 个是 2i + 2，它的窗口框 2i + 1，屏幕元素
  自成层叠上下文）；里面它的表面与有内容的子表面各一块 `<canvas>`，按表面的次序，位置相对窗口的表面，CSS 大小是表面的单位数；
  `transferControlToOffscreen` 交给画师，用 2D 上下文画，由浏览器合成。最小化的窗口元素隐藏；窗口或子表面没了，canvas 也拿走。移动
  窗口只改元素的位置，不重画。屏幕元素在 `h5boxLayouts` 记最近 64 次布局的时刻与用时（量数字用）。
- 像素：有新内容的 commit，合成器向内核要那块缓冲在客户内存里的视图（`DisplayHost.lend`：SharedArrayBuffer 上的 `Uint8Array`，
  postMessage 共享它而不拷贝），画师读一遍，转成 RGBA（BGRA → RGBA、预乘 → 直通、X → 不透明；`src/display/pixels.ts`）放进一块
  ImageData，`putImageData` 进 canvas，然后说画完。合成器等画完才可能发 `release`（这块已被别的缓冲取代时），所以客户两块缓冲轮换时
  不会在画师读的时候改它。整块上传，不按 damage（量过，够用，见“数字”）。一个表面同时只有一帧在画：画师还没画完时客户又提交的，只记下“有新内容”，画完再画那时表面显示的那一帧（中间的帧不画），所以客户不等帧回调、提交得再快，绘制消息也不排队（走拷贝的退路时也只有一份拷贝在途）。画师读的时候客户可能已经退出：那个进程的内存在画完之前不回
  内存池给别的进程（`Mm.hold`）；取下来时还没画完的，那块内存就不再回池子（等垃圾回收）。
- Firefox 155 偶尔读不出这条带共享内存的消息（画师那边是 `messageerror`）：工作站上跑过这一步的 15 轮里 5 轮，都是取下来再接上之后
  新画师收到的第一条，多在整轮回归时。画师把它告诉合成器，合成器把还没画完的绘制再发一遍，这回像素拷一份交过去（不共享），这个页面此后都发拷贝：
  每帧在内核线程上多拷一次（1280×800 约 0.3–0.8 ms），换得不丢帧。画师在 `self.h5boxPainter` 记收到与读不出的消息数。
- 画师从不阻塞（阻塞的 Worker 在 Chromium、WebKit 里出不了帧，gui.md 2.1）。

**输出与缩放**：

- 输出 = 容器里那个铺满的元素的 CSS 大小（向下取整，至少 1，至多 8192 ÷ 缩放）× 缩放（四舍五入）；缩放 = `devicePixelRatio` 取到
  120 分之几、限在 1–4，或 `attach` 给的 `scale`。ResizeObserver 与 `matchMedia('(resolution: …dppx)')` 看到变化就发新的输出，合成器对每个 `wl_output` 重发
  `geometry`、`mode`、`scale`、`done`。窗口的位置按单位记，不随之移动。
- `enable()` 给的宽高与缩放是无头的输出：接上之后不起作用，取下来时回到它们。`windows()`、`screenshot()`、`input()` 的坐标照旧是输出
  的像素（CSS 像素 × 缩放）。接上时 `wl_output.mode` 的刷新率报 60 Hz（名义值：页面的帧率由浏览器定），`geometry` 的型号是 `page`。
- 高分屏：客户交 `buffer_scale` 等于输出缩放的缓冲时，canvas 的后备大小是缓冲的像素、CSS 大小是单位数，`devicePixelRatio` 为整数时
  一个缓冲像素就是一个设备像素（浏览器步骤在 DPR 2 下核对象限交界处没有过渡色）。不交高倍缓冲的程序（SDL 不带
  `SDL_WINDOW_HIGH_PIXEL_DENSITY` 的窗口，示例默认就是）由浏览器放大，会糊。分数的 `devicePixelRatio`（1.25、1.5、1.75）见“分数缩放”：
  支持它的客户（foot）逐设备像素，不支持的按取整的缩放画、由浏览器缩放；容器自己落在非整数的设备像素上时浏览器也会重采样。

**帧节奏**：接上且页面可见时，有挂着的帧回调就请画师在下一个 requestAnimationFrame 说一声，合成器那时一起回答；没有挂着的就不请。页面
隐藏（`visibilitychange`）时改回 `frameRate` 的定时器（降频，盒里的程序照常往前走），再可见时回到页面的帧。commit 才上传，没有新内容的
commit 不上传。

**输入**（容器里那个元素的事件，进与 `box.display.input()` 同一个函数）：

- 指针：Pointer Events，只认主指针（鼠标、笔、第一根手指；触摸当单指指针，元素 `touch-action: none`）。按下时 `setPointerCapture`，拖出
  容器也照常送到按下的那个窗口（合成器的隐式抓取）；按下时元素取得焦点（`tabIndex = 0`），点中窗口照常给它键盘焦点。按钮：左、中、右、
  后退、前进，按着一个再按另一个（`pointermove` 带的 chord）也认。位置没变不重发 `pointer`。窗口框在屏幕元素里，框上的事件同样送到
  合成器（它按框的命中处理）；外壳的按钮自己处理按下，合成器听不到。没有按钮按着时指针离开屏幕元素（出了容器，或到了外壳的面板上），
  告诉合成器指针走了（客户收到 `leave`）。程序锁了指针时，浏览器的指针锁在屏幕元素上，送的是 `movementX/Y`（见“指针锁、全屏与键盘锁”）。
- 滚轮：`preventDefault`（不滚页面）；按 `deltaMode` 折成格：像素 100 一格（Chromium 一格的量）、行 3 一格（Firefox）、页 1 一格，不满一格
  的攒着。触摸板的小量因此攒满一格才发，没有平滑滚动（以后用 `axis_source(finger)` 与不带 `axis_discrete` 的 `axis`）。
- 键盘：`KeyboardEvent.code` 在键表里（keys.ts）的 `keydown`、`keyup` 才发，`repeat` 的不发（重复由客户做），输入法的键（组字中的
  `isComposing`，与开始组字的 `keyCode` 229）不发，见“输入法”；发了的都 `preventDefault`，所以元素有焦点时 Tab、退格、空格、方向键、F1–F12、Ctrl+字母（Ctrl+S、Ctrl+F、
  Ctrl+P 等）不再触发浏览器的动作。拦不住的：浏览器保留的快捷键（Chromium、Firefox 的 Ctrl+N、Ctrl+T、Ctrl+W 及其加 Shift 的、
  Ctrl+Tab、Ctrl+Shift+Tab、Linux 上的 Ctrl+Q，F11；Safari 的 Cmd+N、Cmd+T、Cmd+W、Cmd+Q）与系统的组合键（Alt+Tab、Super、Alt+F4、
  Ctrl+Alt+Del 等）——它们或者不到页面，或者 `preventDefault` 无效。这一条按各浏览器的文档，**没有实测**：测试用的无头浏览器不执行这些快捷键。
  程序要全屏、页面随之进了浏览器的全屏时加键盘锁，能拿到其中一部分（见“指针锁、全屏与键盘锁”）。开着剪贴板时粘贴的键（Ctrl+V、Cmd+V，带不带 Shift，Shift+Insert）
  不 `preventDefault`，按下先留着，等浏览器随之发的 `paste` 交了文本再送（见“剪贴板”）。焦点在外壳的按钮上时，键归按钮（Enter、空格
  按下它），不送到程序。
- 右键的 `contextmenu` 被拦下（右键给程序）。
- 屏幕失焦（点了页面别处、切到别的窗口或标签页）时，它按下而没松开的键与按钮都松开，修饰键也是；Caps Lock 等的锁定状态不动。焦点在
  屏幕元素与输入法的 textarea 之间移动不算失焦（`focusout` 看 `relatedTarget`，见“输入法”）。
- 嵌入方 `box.display.input()` 照旧可用；与真实输入交错时由嵌入方保证成对。agent 的输入（`source: 'agent'`）由合成器按“输入的来源与仲裁”让用户优先。

**frame 模式**（gui.md 取舍 4：屏幕在 frame 的文档里）：

- 嵌入方 `attach(container)`：把 frame 的 iframe 移进 `container` 并显示（`display: block`、宽高 100%、无边框）；frame 的文档载入
  `screen.js`，建画师（与 frame 的其他 Worker 一样从 blob: 起），在自己的 `<body>` 里铺满。嵌入方的调用与不用 frame 时一样；`detach()`
  让 iframe 重新隐藏，它留在容器里。
- iframe 在 DOM 里一移动就重新载入（box 就没了），只有 `Element.moveBefore()` 保得住：Chromium 153、Firefox 155 有，实测移动后 frame 的
  文档与它的 Worker 都还在；WebKit 26.6（Playwright 的 Linux 构建）没有。所以没有 `moveBefore` 的浏览器里，iframe 已在容器里（boot 时
  给 `frame: { url, parent }`，`parent` 是容器或它里面的元素）才能 `attach`，否则 `EOPNOTSUPP`，消息里说怎么办。
- canvas 只在 frame 的文档里建（Firefox 不让 OffscreenCanvas、ImageBitmap 跨源进出隔离的文档，gui.md），画面不出 frame。
- 外壳也在 frame 的文档里（`shell.js` 从 frame 的源上取，`script-src 'self'`），frame 的 iframe 铺满容器，面板在它底部。
- 安全：iframe 的 `sandbox`（`allow-scripts allow-same-origin allow-downloads`：不能弹窗、导航顶层、提交表单，默认没有指针锁；下载放行）与 `allow`（默认只有
  `cross-origin-isolated`，没有全屏、剪贴板等权限）不变（剪贴板、拖放不靠权限，见“剪贴板”“拖放”）；指针锁与全屏由嵌入方用 `FrameOptions.allow` 打开（见“指针锁、全屏与键盘锁”），常亮用 `screen-wake-lock`（见“常亮”）；可见之后多出来的只是人在它上面点、按键，这些事件只进 frame 的文档，嵌入页读不到，
  frame 也读不到嵌入页的。嵌入页的 CSP 照旧要在 `frame-src` 里放行 frame 的源；frame 自己的 CSP（`framePolicy`）：`screen.js`
  走 `script-src 'self'`，画师走 `worker-src blob:`；只为客户画的光标多放行了 `data:` 的图（`img-src 'self' data:`，见“子表面与光标”）。点击劫持：能盖住 frame 的画面、诱人点击或打字的是嵌入它的页面，也就是 box 的主人
  自己；要防的是别的站点嵌入 frame.html（它会在 frame 的源上起自己的 box，碰到这个源的存储）与别的站点嵌入嵌入页：前者由部署方给
  frame.html 加 `Content-Security-Policy: frame-ancestors <嵌入方的源>`（项目的静态服务器没加），后者是嵌入页自己的 `frame-ancestors`
  或 `X-Frame-Options`。窗口里的像素是盒里程序画的，可以仿任何界面（假的登录框）：嵌入方宜让人看得出这是 box 里的画面。

**限制**：`screenshot()` 仍由合成器在内核的线程上从客户内存合成、编码，不从 canvas 取，所以只有窗口的内容，没有外壳画的框与面板。

## 默认外壳

第 3 步之二。`attach()` 默认带上；`attach(container, { shell: false })` 不要（屏幕里只有窗口）。脚本 `shell.js`（`src/display/shell.ts`）
与 `screen.js` 放在一起，接上时才载入（不进三个核心脚本，不要时不下载），样式随它（构造的样式表，在屏幕的 shadow root 里）。

- **窗口框**（只给 `decorated` 的窗口，见“窗口管理”）：几何上方 30 像素的标题栏（标题取 `set_title`，没有取 `app_id`；最小化、最大化/
  还原、关闭三个按钮），四周 5 像素的边（透明，有阴影）。框画在合成器给的位置（布局消息里的 `frame`），拖动、缩放、双击最大化都由合成器
  按同样的尺寸做（框也送指针事件给它），外壳只按 `framePart()` 显示缩放的光标。有键盘的窗口标题栏亮一些；最大化时没有边与圆角；最小与
  最大尺寸相同的窗口没有最大化按钮。
- **面板**：底部 36 像素，每个窗口一个按钮（按窗口出现的次序，标题、有键盘的高亮、最小化的变灰）；点了用 `update(id, { focused: true })`
  激活或还原，屏幕随后取得键盘；点的是有键盘的那个窗口（照最近的布局，不算它上面的模态框）的按钮就最小化它（`update(id, { state: 'minimized' })`），
  键盘随合成器给下一个（同 Windows；11-29 起，原来是一律“激活或还原”，程序的窗口也一样）。最大化的窗口让出它，其余窗口可以被它盖住一部分。
- **按钮只经公开的窗口操作**：最小化、最大化/还原是 `update(id, { state })`，关闭是 `close(id)`，面板是 `update(id, { focused: true })`（有键盘的那个是 `{ state: 'minimized' }`），
  与嵌入方用的同一个调用（页面模式走嵌入页的内核链路，frame 模式走 frame 文档自己的）；画框靠的是布局消息（与 canvas 同一条消息、同一个
  任务里摆，拖动时框与内容不错开）。
- **键盘与无障碍**：框与面板的按钮是真的 `<button>`（`aria-label`、`title`、`:focus-visible` 的框），面板是 `role="toolbar"`、按钮带
  `aria-pressed`（有没有键盘），窗口框是 `role="group"`、`aria-label` 是标题。按 Tab 能到：屏幕元素本身先拿焦点，焦点在屏幕上时 Tab 归
  程序，所以从屏幕之后往回（Shift+Tab）或从页面上别处到这些按钮；在按钮上按 Enter、空格就是点。
- **展台模式**：只有一个窗口且它全屏时，没有框也没有面板（同一套，不另做）；几个窗口时，最上面、有键盘的那个全屏时也不画面板。
- **高分屏**：框与面板是 DOM 与 SVG 图标，由浏览器按 `devicePixelRatio` 画，不糊（DPR 2 下标题栏与窗口内容的交界没有混色，浏览器步骤核对）。
- **桌面模式**（桌面第 1 步，`attach(container, { desktop })`，默认关）：同一个外壳多出桌面图标与任务栏（启动器、窗口按钮带程序的图标与名字、时钟），
  脚本 `desktop.js` 只在要它时载入；外壳为它留了四个口子（按钮的文字 `labels`、放窗口按钮的 `tasks`、画窗口按钮的 `decorate`、标题栏里代替标题的
  `title`），关着时与以前逐像素相同。见 [desktop.md](desktop.md)。`title(id, el)`：`el` 放进窗口 `id` 的标题栏、不显示标题（`null` 换回标题；
  任务栏按钮与框的 `aria-label` 照旧用标题），窗口有框时在，没有框时（全屏、不画框）不在页面里，再有框时回来；`el` 里只有接指针的部分（CSS
  `pointer-events`）是窗口的，其余与窗口按钮前总空着的 40 像素是标题栏（拖动、双击、贴边照旧）；窗口被模态框挡着时整个不接（`inert`），按下
  同按标题栏。桌面的浏览器把标签页放在这里（[browser.md](browser.md)）。
- **网页窗口**：框与面板按钮同 Wayland 的窗口（框带 `data-window`，网页窗口框上的按下由 `webwin.js` 先告诉合成器，框上的三个按钮除外）；
  iframe 在窗口的元素里，由 `webwin.js` 放一次、不再移动（[desktop.md](desktop.md)“网页窗口”）。`shell: false` 时网页窗口没有框，由自己的界面用 `update()` 摆。
- **自己画外壳**（不用 frame 时）：`shell: false`，然后用 `windows()`/`onWindows()` 与 `update()`、`close()` 做。合成器这时不给窗口框命中
  （没有外壳尺寸），拖动缩放由自己的界面调 `update()` 做；屏幕元素自成层叠上下文，自己的元素放在容器里、盖在屏幕上面或旁边（交错在
  窗口之间的框做不到，这一版不提供）。浏览器步骤用一个只有 `update()` 与 `onWindows()` 的“外壳”核对这条路走得通。

## 输入的来源与仲裁

一套键鼠两个人用：用户在页面上的真实输入，与 agent 经 `input()`、`update()`、`close()` 带 `{ source: 'agent' }` 注入的（[agent.md](agent.md)
“桌面工具”都这样带，远程通道上服务器的输入一律当 agent 的）。不带来源的调用是嵌入方自己的：不仲裁、不计入，与以前一样。状态机在合成器里
（`src/display/arbiter.ts`，单调时钟），无头与页面同一份，`display.ts` 只在输入的入口接它。

**规则**（先写成文字再实现，每条都有单元测试：1–5 在 `tests/unit/display-arbiter.test.ts`（测试名里的 rule 1–4 是这里的 2–5），
6 与合成器里的被拒、松开的次序在 `tests/unit/display.test.ts`）：

1. 没接页面（无头、Node）时没有用户，不仲裁，agent 的输入照常进。
2. 用户按着键或按钮时，agent 的调用整个被拒：`EBUSY`（“the user holds a key or button on the screen …”），什么也不做。
3. 用户的任何输入之后的安静期里，agent 的调用整个被拒：`EBUSY`，消息里有还要等多少毫秒。用户的输入：页面送来的指针、按钮、滚轮、键、
   输入法的文字，与拖到屏幕上、粘贴；指针离开屏幕不算。安静期默认 2000 ms，`attach(el, { agent: { quietMs } })` 可改（0–60000）。
4. agent 按着键或按钮没放时用户有输入：先替 agent 松开（后按的先松，程序照常收到松开），再处理用户的；agent 的下一次调用被拒一次：
   `ECANCELED`（“… they were released, and the rest of the agent's action is not done”），之后照 2、3。
5. agent 动过指针之后，用户这一批里先到的按钮或滚轮落在用户的指针处：页面不重发没变的位置，合成器替它补上用户上次的位置。
6. 调用带 `output` 时（坐标所依据的输出，`capture()` 的 `output`），与现在的输出不同就 `ESTALE`，什么也不做（容器改了大小、
   `devicePixelRatio` 变了、接上或取下）。检查与注入在同一个任务里，两者之间输出不会变。顺序：先 4 的告知，再 2、3，再 6。

取舍：

- 规则 4 的另一种做法是合成器拒掉“agent 这一次动作余下的部分”。没这样做：合成器不知道 agent 的一次动作有几批，所以定为“下一次调用被拒
  一次”；工具一侧一个动作的各批依次发（拖动是按下、中途、松开几批），被拒即停，余下的不发，效果相同，也不会因为合成器猜错了动作的边界而
  拒掉 agent 的下一个动作。
- 窗口操作（`update()`、`close()`）也照 2–4：用户正拖着窗口时，agent 不能把它最大化或关掉。剪贴板（`readClipboard`、`writeClipboard`）
  不争键鼠，不仲裁；起程序（agent 的 `run`、`launch`，见 [desktop.md](desktop.md)“agent 怎样用桌面”）也不被拒，它的新窗口按下面“agent 起的新窗口”放。外壳与桌面自己的东西（标题栏与任务栏的按钮、启动器与它的菜单、桌面图标，见 [desktop.md](desktop.md)）自己接按下与键，
  不经合成器的输入：页面在屏幕的 shadow root 上捕获阶段听按下、键、滚轮与点击（没有按下的点击：辅助技术），落在它们上的（路径里有 `<button>`，或不在屏幕元素里；键：
  焦点不在屏幕上）先告诉合成器一次用户的输入（空的一批），所以它们同样开始安静期、替 agent 松开、藏起提示。焦点挪过去、指针移过不算。
- 被拒的是整批：一批里的事件在同一个任务里进合成器，中间插不进用户的输入，所以一批要么全做要么全不做，结果是确定的。
- 按到达合成器的先后算：用户的输入经屏幕自己的 MessagePort 来，agent 的调用经内核 Worker 的消息（页面模式是 `worker.postMessage`），两条路之间
  浏览器不保证先后。Firefox 155 里端口上的一条常晚于页面之后才开始的往返（工作站实测：发一条之后紧接着往返，第一次往返时 300 次里 298–300 次
  还没到，两次往返之后仍有 69–112 次；Chromium 0–1 次），所以用户刚松开时 agent 的下一次调用可能被当作“还按着”拒掉，刚按下时 agent 的一批
  可能先进去。远程的 agent 隔着网络，本来也没有与用户的先后可言；规则管的是合成器知道的。测试要等合成器听到用户的输入（`operator()`）再让 agent 动。

**agent 起的新窗口**（桌面第 2 步第二段）：用户正在操作（`operator().who` 是 `'user'`：按着键或按钮，或在安静期内，同上面的规则 2、3，
不另立判据）时映射的 agent 的新窗口**不拿键盘、不盖住用户在用的窗口**：插在栈里有键盘的那个窗口（Wayland 的或网页窗口）的正下方，那个窗口
留着键盘，它的客户什么也不会收到；没有窗口有键盘（用户在点任务栏、桌面）时放在最上面、仍不拿键盘。位置照常错开，任务栏照常多一个按钮，不另加
“有新窗口”的示意（最小的做法：新窗口多半露在用户的窗口旁边，agent 的工具会说它没拿键盘）。用户没在操作时、没接页面时（没有用户）与以前相同：最上面、拿键盘。

- **怎样算 agent 的**，只认确实的来源，认不出来的照以前：
  - `launch(id, { source: 'agent' })` 起的程序（[desktop.md](desktop.md)），连同它起的进程；它开的网页窗口。
  - `started(pid, { source: 'agent' })` 说过的进程，连同它起的进程：agent 的 `run`（后台作业，`h5box/agent` 的 `Jobs.start` 带 `source: 'agent'`）
    在作业的进程一起来、页面拿到进程号时就说，早于它能映射任何窗口（远程时这一步在页面一侧做，不隔一个来回）。
  - “连同它起的”按内核的进程组（`limits.ts` 的组：宿主起的进程各一组，fork 出来的跟着，父进程退了也不出组）认，不按进程树；显示经宿主的
    `process(pid)`（`host.ts`）问一个窗口的客户在哪个组、在不在终端上，组没了记的也就没了（`WeakSet`）。
  - 不算：在终端上的进程（有控制终端：在 agent 起的 foot 里敲的命令，同用户自己的）；**有键盘的那个客户自己的新窗口**（用户正在 agent 起的
    程序里，它弹出的对话框是用户要的）；嵌入方不带来源的 `launch()`、外壳的启动器与桌面图标、终端里敲的命令。
- **之后**：agent 要用它就 `update(id, { focused: true }, { source: 'agent' })`，照规则 2、3 等用户安静下来（之前 `EBUSY`），之后抬到最上、拿键盘。
  agent 的工具（`desktop_manage` 的 `launch`、`run`）在新窗口没拿键盘时多回一句为什么、怎么办（[agent.md](agent.md)“桌面工具”）。
- 只看映射的那一刻：agent 的程序以后再开的窗口，用户正在操作、它的客户又没有键盘时，同样放在下面。嵌入方自己替它的 agent 起的程序要同样
  处理，就调 `started()`。`xdg_activation_v1`（客户凭启动时给的令牌要焦点）不做。
- 测试：单元 `display.test.ts` 的 “an agent's new windows” 一组（放在下面、用户的客户收不到 `leave`、下一个键仍是用户窗口的；安静期内 agent 的
  `update({ focused })` 是 `EBUSY`、之后抬起；不算 agent 的三种；`launch()` 带来源的程序与网页窗口；坏参数；取下页面后照常；对着改之前的代码败）、
  `agent-desktop.test.ts`（工具的回话）；浏览器 `99-display-webwin.mjs`（页面与 frame：真键盘每 40 ms 一个键往 foot 里打，其间 agent 的工具
  `launch` 一个 foot、`run` 一个 foot、`launch` 一个网页窗口，三个都开在 foot 下面、一个键也没收到，foot 收齐；用户停下后 agent 抬起它的 foot
  再打字；对着改之前的代码败：键进了新开的三个窗口）。

**单独给 agent 一个 seat，不做**。依据：

- 工具包：SDL3（`SDL_waylandevents.c`，读的是 release-3.4.0 的源码，盒里是 3.4.20）认多个 seat，但键盘与鼠标的焦点是 SDL 全局的一个（`SDL_SetKeyboardFocus`、
  `SDL_SetMouseFocus`）：两个 seat 的焦点在不同窗口时，后到的 `enter` 抢走程序眼里的焦点。LVGL（`lv_wayland.c`，看的是 9.2.2 的源码，盒里的
  9.6.0 没取到）只有一个 `struct seat`；测试客户 `wl-client.c` 遇到几个 `wl_seat` 只留最后一个，Python 客户只绑一个。foot 1.28（`wayland.c`）
  每个 seat 各有焦点，是例外。
- 合成器：键盘焦点、修饰键、隐式抓取、弹出窗口的 grab、文本输入（输入法按 seat 启用）、剪贴板的选区（`wl_data_device` 按 seat）都按一个 seat
  做：第二个 seat 要把这些全拆成两份，而 agent 在自己的 seat 上复制的东西，用户的 seat 上粘贴不到。
- 页面：浏览器只画一个系统光标；第二个指针只能靠页面自己画。
- 一个 seat 加上面的规则，用户看到的、程序收到的都是一个人在用，冲突时用户优先，代价最小。

**状态对外可见**：`box.display.operator()` 与 `onOperator(listener)`（见“用法”的表）；页面上合成器发 `operator` 消息给屏幕（下一节的提示用它）。
agent 第一次调用之前（且没人订阅时）合成器不发这类消息、不起定时器；之后在安静期、空闲时长到点时各起一个定时器再算一次（Node 下 `unref`）。
“agent 在操作”是它的输入在空闲时长（默认 5000 ms，`attach` 的 `agent.idleMs`）内来过、且在用户的输入之后。

## 操作提示

agent 在操作时（`operator().who` 是 `'agent'`），屏幕上有它指针的位置（一个橙色的圈，中心一点，黑边，与系统光标分得清）和顶部居中的
“Agent 正在操作”（英文 “An agent is operating”；`role="status"`）。agent 停下空闲时长之后、或用户一动，就藏起来。

- 单独的文件 `src/display/agent-mark.ts`：屏幕的 shadow root 里一层（盖在窗口、外壳的面板与桌面的菜单之上（`z-index: 3`），`pointer-events: none`，样式是它自己的
  构造样式表），页面收到合成器第一条说 agent 在操作的消息时才建；`page.ts` 只在收消息处接一行，外壳（`shell.ts`）不改。
- 文字：默认按浏览器的语言（`navigator.language` 是 `zh` 开头的用中文，否则英文）；`attach(el, { agent: { notice: '…' } })` 换成自己的，
  `notice: false` 不建这一层（嵌入方用 `onOperator()` 自己画）。规则照旧。
- `shell: false` 时照样显示：提示不属于外壳，自己画外壳的嵌入方要它就留着，不要就 `notice: false`。
- frame 模式：屏幕在 frame 的文档里，提示也在那里；`attach` 的选项是纯数据，照样传过去（浏览器步骤核对）。
- 体积（之前是桌面第 1 步合入后的 140ce31）：`screen.js` 20073 → 22587 字节（gzip -9：7704 → 8591），含这一层、收消息的一行与外壳、桌面
  自己的东西上的输入先告知合成器的几行；`display.js` 101980 → 108851（35453 → 37846），含仲裁、`capture()` 的裁剪与缩小；`shell.js`、
  `desktop.js` 不变。

## 剪贴板

第 3 步之二；浏览器能力第四批起带类型的数据（图片）。盒里程序自己的拖放不做；从盒外与外壳拖进来的见“拖放”。

**普通 Wayland 客户端**（`wl_data_device_manager` 第 3 版，`src/display/clipboard.ts`）：选区可以是程序设的数据源（它提供的类型，被要时往合成器给的
管道写），或宿主设的数据（按类型的字节：文本是五种文本类型的同一份 UTF-8，粘贴的图片是浏览器给的那个文件，程序要时才读）。程序在拿到键盘之前、以及选区在它有键盘时变了，每个数据设备收到一个新的 `wl_data_offer`（同规范；同一程序的另一个
窗口拿到键盘不重发）。只认有键盘的程序的 `set_selection`（别的程序的源当即 `cancelled`）；新选区让旧的源 `cancelled`；源被销毁（程序退出）
时选区清空，有键盘的程序收到 `selection(null)`。错误照规范：一个源用两次 `used_source`，选区的 offer 上 `finish` 是 `invalid_finish`、
`set_actions` 是 `invalid_offer`，要拖放的源（`set_actions`）设成选区是 `invalid_source`。`start_drag` 的源立刻 `cancelled`。

**剪贴板管理协议**（`ext_data_control_v1` 第 1 版）和 `wl_data_device` 共用选区。控制设备建好时和每次选区变化时都收到 `selection`。
有数据时先发 `data_offer` 和 MIME 类型列表，空选区发 `selection(null)`。控制设备可以在没有键盘焦点时读写，`set_selection` 无需序号。
它和普通数据设备都用 `receive` 取数据，源把所选类型的字节写进管道，或由合成器写入嵌入方给的数据。替换选区会取消旧源，销毁当前源会清空选区。
同一个源只能用一次（`used_source`），设成选区后再加类型报 `invalid_offer`。主选区请求被忽略。

在镜像里点名安装 `wl-copy`、`wl-paste` 后，启用 `box.display` 就能从盒里的 shell 操作选区，例如
`wl-copy '一段文字'` 和 `wl-paste --no-newline`。传 HTML 或图片时，两个命令都可用 `--type` 指定 MIME 类型。
数据由提供它的进程持有，该进程退出时选区清空。

**嵌入方**：`readClipboard()` 按 `text/plain;charset=utf-8`、`UTF8_STRING`、`text/plain`、`TEXT`、`STRING` 的次序挑程序提供的类型
（`STRING` 按 Latin-1 解，其余 UTF-8），经内核的管道读到程序关上为止；程序中途退出就是它写了的那些。`writeClipboard(text)` 的文本以这五种
类型提供，程序要时由合成器写进它给的管道（读的一方走了或 5 秒不读就放手）。

**带类型的数据**（浏览器能力第四批）：`writeClipboard({ 'image/png': bytes, … })` 只以给的这些类型提供（`Uint8Array`；`Blob` 在程序 `receive`
时才按 1 MiB 一块读进管道，不整份读进内存；文本按 UTF-8），文本的 `writeClipboard(text)` 不变。`readClipboard('image/png')` 读选区的这个类型：
宿主自己的就给那份字节，程序的照它提供的写法（大小写不论）经管道读，至多 64 MiB（`EFBIG`），没有这个类型是 `null`。列出类型的接口没加：
嵌入方要什么类型就读什么类型（程序给图片多用 `image/png`）。

**页面上**（`attach` 的 `clipboard`，默认开）：

- **系统 → 盒里**：焦点在屏幕上时按粘贴的键（Ctrl+V、Cmd+V，带不带 Shift，Shift+Insert），浏览器随之发 `paste`（发到屏幕元素或文档，
  各家不同），页面在里面同步读 `clipboardData` 的文本（不要权限，没有弹窗），先把它设成盒里的选区，再送留着的那个键，所以程序看到 Ctrl+V 时选区已经是
  它。系统剪贴板的文本与页面上次看到（或写进去）的相同时不覆盖盒里的选区：盒里复制的文本没能进系统剪贴板（见下）时，盒里的粘贴仍得到它。
- **粘贴图片**：`paste` 的 `clipboardData.files` 里有 `image/*` 的文件（截图、从别的程序复制的图；Chromium 给 `image/png`）时，选区多提供
  它的类型，字节就是那个文件（不转码：浏览器给什么类型就提供什么类型），程序 `receive` 时才读；粘贴里也有文字时文本类型在前、图片在后（照
  “先给的先挑”的程序拿到的仍是文字），只有图片时不提供文本类型。图片每次都算新的（不与上次比）。超过 64 MiB（`MAX_DATA`）的不提供，
  日志说一句（`display: a pasted image of N bytes is not offered to programs: more than 64 MiB`），文字照常。粘贴不要权限，三家一样；
  frame 里也一样（不要新的 `allow`）。实测：Chromium 的粘贴把剪贴板里的图重新编成 PNG（写进 120 字节、读到 116 字节），像素相同；
  Firefox 155、WebKit 26.6 的无头剪贴板经粘贴给不出图片（`clipboard.write` 成功，按粘贴键来的 `paste` 里什么也没有），所以这两家只用页面里
  造的 `paste` 核对了页面的处理（见“拖放”之后的实测表）。
- **盒里 → 系统**：有键盘的程序设了带文本的选区，合成器读出文本交给页面。程序经 data-control 的另一个连接复制时，
  合成器按内核给的 PID 核对它和持有键盘的连接是否属于同一个进程。页面在屏幕有键盘焦点、人的手势还算数时
  （`navigator.userActivation.isActive`）写进系统剪贴板：先 `document.execCommand('copy')`，在它同步发的 `copy` 事件里放进文本；没成（没触发 `copy`）再用 `navigator.clipboard.
  writeText`。手势过了就不写（文本只是盒里的选区）。程序是在人按键、点击之后复制的（Ctrl+C、菜单），从按下到写入是几个往返（几毫秒到几十
  毫秒），在手势的时限内。
- **粘贴的键按下的那一刻屏幕元素可编辑**（`contenteditable`，送出留着的键时去掉）：Firefox 155 对不可编辑的焦点只在 Ctrl+V 时发
  `paste`，Ctrl+Shift+V 与 Shift+Insert 不发（盒里的程序收到键时选区还是旧的；foot 用的正是这两个）。可编辑时三家三个键都发，`paste`
  被拦下，什么也不插入。最小原型（工作站，三种浏览器，与屏幕同样的样式、里面有 canvas）：可编辑时三个键都来 `paste`、焦点不动、
  没有 `input` 事件、元素的内容不变；另试过把焦点临时交给一个隐藏的 textarea，也行，但屏幕会失焦（按下的键与按钮随之全松开），不选。
- 这样选的依据（最小原型，三种浏览器，页面与跨源 frame 各一，无头，工作站，各两轮一致）：`execCommand('copy')` 在按键后 0、30、300 ms
  三家都写进了（Chromium、Firefox 到 2 s 也行，6 s 不行；WebKit 2 s 已不行）；`navigator.clipboard.writeText` 在 Firefox、WebKit 到 2 s
  都行，Chromium（Playwright 的无头）在页面里被拒（“Write permission denied”，没有授权），在跨源 frame 里被权限策略拦（iframe 的 `allow`
  没有 `clipboard-write`）；没有手势时三家都拒。`paste` 事件在不可编辑的焦点上三家都来（位置不同，见上），`keydown` 被 `preventDefault`
  就不来。Playwright 的 Firefox 不往跨源 iframe 送键，frame 里的 Firefox 没测成。
- **安全**：人在屏幕上粘贴时，页面把粘贴事件给的数据设为盒里的选区。之后盒内任何能连接 Wayland 的程序都能通过
  `ext_data_control_v1` 随时读取它，键盘焦点不再是盒内选区的读取条件。盒里的程序拿不到系统剪贴板的其他内容。
  **改得了**系统剪贴板只在人在屏幕上按键、点击之后的手势时限内（浏览器定的，量到：Chromium、Firefox 2 秒内可以、6 秒不行；WebKit 的
  `execCommand` 300 毫秒内可以、2 秒不行，`writeText` 2 秒内可以），而且只有有键盘的程序：人正在用的那个程序可以在人按任何键时改它
  （与网页一样）。没有手势、后台的程序只改得了盒里的
  选区；焦点在页面别处时也一样（浏览器的手势按整个页面算：人在嵌入页面自己的输入框里打字时，盒里的程序改不了系统剪贴板，有一步测试）。iframe 的权限策略不用放宽。嵌入方关掉：`attach(container, { clipboard: false })`（不读 `paste`、粘贴的键照旧 `preventDefault`、
  不写系统剪贴板；盒里程序之间、`readClipboard()`/`writeClipboard()` 照旧）。
- **盒里的图片 → 系统**不做：盒里程序设的图片选区只在盒里的程序之间、经 `readClipboard(type)` 给嵌入方；写进系统剪贴板要
  `navigator.clipboard.write` 与 `ClipboardItem`（Chromium 的 frame 里要 `clipboard-write`，还要在手势里先把程序的图整份读出来），不在这一批的
  范围里，见“以后”。

## 拖放

浏览器能力第四批（2026-11-23；调研见 [browser-capabilities.md](browser-capabilities.md) 的 H）实现盒外拖入；2026-12-07 扩成双向落点的拖放：从盒外（系统文件管理器、别的页面或程序里选中的字）拖到屏幕，以及从盒内桌面外壳（桌面图标、文件窗口）拖一个或一组文件/文件夹到程序窗口，均经合成器照 Wayland 拖放协议（`wl_data_device` 的 `enter`、`motion`、`leave`、`drop`，`wl_data_offer` 的类型与第 3 版 action 协商）交给指针下的程序；盒内还支持拖到记事本与程序启动器（桌面图标、启动器菜单），以及拖着停在任务栏按钮上提前窗口。盒里程序往外拖（到桌面、文件窗口或系统）、程序之间的拖放（`start_drag`）与移动语义仍不做（见“以后”）。

**落在哪里归谁**（接着页面时；桌面模式多了外壳自己的东西，见 [desktop.md](desktop.md)“文件窗口”的“两处一样的动作”与“从系统拖入”）：

| 指针下是 | 从系统拖来的文件、文件夹 | 从系统拖来的文字 | 从盒内外壳拖来的文件、文件夹 | `dropEffect` / 拖影 |
| --- | --- | --- | --- | --- |
| 程序的窗口（它的表面） | 合成器照 Wayland 拖放交给程序，文件经只读 Blob 挂载进盒（`/run/user/0/drop/N`） | 同左，五种文本类型 | 复用 `dnd.ts` 照 Wayland 拖放交给程序：`text/uri-list` 给盒内真实路径，不复制也不挂载，`source_actions` 仅 COPY，放下后原文件不动 | 程序接受是 copy，不然 none / 不可放 |
| 记事本（页面自己的窗口） | 不收 | 不收 | 单个文本文件直接在该记事本打开（先校验是否为文本与大小，再问未保存改动）；多项、文件夹或非文本不收 | 可放 copy，不然不可放 |
| 程序的启动器（桌面程序图标、文件窗口快捷方式、启动器菜单项） | 桌面图标落进 `~/Desktop`、文件窗口快捷方式落进该窗口目录（普通文件复制，不启动该程序）；启动器菜单项不收 | 不收 | 用该程序打开这些文件（走 `display.launch` 的 `files`，按 `Exec` 的 `%f`/`%F`/`%u`/`%U`，忽略 `MimeType`；无文件参数、回收站里的项或 `%f`/`%u` 拖入多项不收） | 可放 copy，不然不可放 |
| 文件窗口的列表空白处、文件夹、侧栏位置、地址栏目录、桌面空白处、桌面文件夹与位置图标 | 外壳直接写进对应目录 | 不收 | 外壳内部移动、复制或摆位置（照旧） | copy / 移动或复制提示 |
| 任务栏窗口按钮 | 不收，停约 500 ms 提前该窗口（最小化的先还原） | 同左 | 不收，停约 500 ms 提前该窗口（最小化的先还原） | 悬停高亮，不收 |
| 任务栏启动器按钮 | 不收 | 不收 | 不收，停约 500 ms 展开启动器菜单以拖到菜单项上 | 悬停高亮，不收 |
| 窗口框、文件窗口各栏、空处（无桌面时） | 不收 | 不收 | 不收（浏览器也不打开它） | none / 不可放 |

外壳收的盒外文件不经合成器（合成器先前听到过这次拖动的话收到 `dragleave`），直接经页面的文件接口写：是可读写的普通文件，撞名换“名 (2)”、带进度、可取消；
目的地只读或要授予时失败并说原因（`EROFS`）。`drop: false` 时盒外拖入都不收（外壳内部拖动不受 `drop` 选项影响）。无头的 `input()` 的 `drop` 只有第一行（盒外 Blob / 文字，没有外壳）。

**合成器**（`src/display/dnd.ts`；无头与页面、盒外与盒内同一份）：

- 拖着的东西是文件（盒外拖来或盒内外壳拖动）或文字（盒外拖来；页面在 `dragenter` 时只知道类型，不知道内容）。到了一个表面上，它的程序（它的第一个数据设备）收到新的
  `wl_data_offer`：文件只提供 `text/uri-list`，文字提供五种文本类型（同剪贴板）；`source_actions` 只有 copy（盒外拖入与盒内拖到程序都只做复制/打开，不做移动语义）；
  然后 `enter`（表面上的位置）。同一表面上移动是 `motion`，换了表面先给原来的 `leave` 再给新的 `enter`，离开窗口（窗口框、外壳窗口、空处、出了屏幕）是
  `leave`。拖着时指针不归任何客户（先收到 `wl_pointer.leave`；外壳拖回页面自身窗口或窗口框时先发 `leave` 再 `dragleave`，指针仍不回任何客户），完了按位置重新 `enter`。
- 程序 `accept` 一个 offer 里列出的类型（接受不在 offer 里的类型按 `none` 处理）、`set_actions` 里有 copy（第 2 版及更旧的设备没有 action，收下类型就算 copy）才算接受；这时页面的 `dropEffect`（或外壳拖影与指针）是
  `copy`，不然是 `none`（浏览器或外壳不放下）。放下时仍要接受，不然只给 `leave`。接受的：盒外文件先进盒（下一条），盒内外壳拖来的直接把校验过的真实绝对路径按 RFC 8089 编码成 `file://` URI 列表（不复制、不挂载 Blob），再发 `drop`；程序随后 `receive`
  到 `file://` 地址列表（路径每段 `encodeURIComponent`，每行以 CRLF 结尾；盒外只列最上一层，盒内列拖动的各项含文件夹）或文字，读完 `finish`。
  `drop` 之前的 `receive`：盒内外壳拖动每次进入 Wayland 区域后的首条 `drag` 时带上路径（且每条外壳 `drag` 均显式标 `shell: true`），常态下 `drop` 之前就能读到完整的 `file://` URI 列表（离开或结束时清掉；拖动经过的程序也能看到路径，这是 Wayland 的常态，盒内程序都以 root 跑，本来就能列出文件）；但若首条带路径的 `drag` 因嵌入方 `input()` 拖入进行中或外文件挂载中被丢弃，后续外壳 `drag` 不再重带路径，`drop` 之前同样给空管道——外壳仍照常拿到 `copy` 并放下，SDL、foot 与打了补丁的 winit 在 `drop` 之后再读列表不受影响，只有未打补丁且只在 `enter` 时读一次的程序放下后不会打开；路径校验失败则放下时再校验一次、同样失败，这次拖放整个被拒（`leave`），哪个程序都打不开。盒外拖动在 `drop` 之前浏览器不给文件名，文字也还不知道，仍给一个当即关上的空管道，`drop` 之后再次 `receive` 才给完整内容。
- 盒内路径校验与盒外共用 `dropData()`（至多 `MAX_DROP` = 4096 项，良构 UTF-16、总长小于 `PATH_MAX` = 4096 字节，每段非空、非 `.`/`..`、无 NUL、至多 255 字节，盒内路径须以 `/` 开头、无重复），不合规整次拒绝并记日志。
- 文件与文字一起拖来时只提供文件：SDL3（3.4.20 的 `data_device_handle_enter`）同时看见 `text/uri-list` 与文本类型时，收的是文本、却按地址
  解析它，这样就丢了文件。
- 错误照规范：`set_actions` 的位不在三种之内 `invalid_action_mask`，`preferred` 不是其中一位或不在给的里面 `invalid_action`；没放下、或没
  接受时 `finish` 是 `invalid_finish`。
- 不用时零开销：没有拖放时不发任何消息、不留任何数据。

**文件放在哪里、放多久**：

- 每次放下的文件是一个只读的 Blob 挂载（`fs/blobs.ts`，与 `box.mount(path, { type: 'files' })` 同一个驱动）：`/run/user/0/drop/N/`（N 从 1
  起逐次加 1），文件名照原样（同名的第二个起改成 `名 (2).扩展名`，页面一侧做），文件夹连同它下面的一切（`webkitGetAsEntry` 读出，空目录也在）。
  文件按需读：程序读到哪一段才从 Blob 取哪一段（1 MiB 一块，整个挂载缓存 16 块），不整份读进内存，也不计入盒的文件字节上限。只读：写是
  `EROFS`。`/proc/mounts` 里是 `blobs /run/user/0/drop/N blobfs ro,…`。`/run/user/0/drop` 在要授予的挂载（`writable: 'granted'`）上时不收：
  显示没有授予，同没有授予的程序（客户收到 `leave`，日志说 `… needs a grant to change`；桌面的默认启动器、往客户的文件里写剪贴板也一样）。
- `/run` 不进快照（`VOLATILE_PATHS`）：回滚到检查点之后挂载还在、文件照读；导出的快照与克隆的 box 里没有这些文件（Node 里核对过）。
- 只留最近 16 次（`KEEP`）的：第 17 次放下时收掉最早的那次，有进程正在用（打开着、工作目录在里面）就留着，下一次放下再试。
- 一次至多 4096 项（文件与目录，`MAX_DROP`），名字一段至多 255 字节、不能是 `.`、`..`、空的，同一路径两次：整次不收（页面拖来的记日志
  `display: what was dropped is not taken: …`，`input()` 是 `EINVAL`）。没有大小上限（不复制）。读不出来的文件夹（文件在磁盘上变了）整次不收，
  日志说原因。
- 只有盒里读得到：文件在盒的挂载里，页面与 frame 都不把它们给别人。盒里以 root 跑的程序都读得到（同 `/run/user/0` 里别的东西）。

**页面上**（`src/display/page-drop.ts`；`attach` 的 `drop`，默认开，与 `clipboard` 同一个约定）：

- 屏幕元素上的 `dragenter`、`dragover`、`dragleave`、`drop`：带 `Files` 或 `text/plain` 的拖动由屏幕接管（`preventDefault`，浏览器不会打开放下的
  文件、离开页面），别的（只有 `text/html` 之类）照旧归页面。默认外壳的面板在屏幕的 shadow root 里、屏幕元素之外：那里的拖动也拦下，
  `dropEffect` 是 none（放不下，浏览器也不打开）；拖着停在任务栏窗口按钮（`.tasks button[data-window]`）上约 500 ms（`HOVER_RAISE_MS`）时，调用 `update(id, { focused: true })` 将该窗口提到最前（最小化的先还原），离开按钮、回到屏幕、放下或结束时取消计时。每到一个新位置把输出的像素位置交给合成器，`dropEffect` 用合成器最近一次的答复
  （浏览器要在 `dragover` 里同步定，所以比程序的答复晚一个 `dragover`，几十到几百毫秒）。进出屏幕里的子元素不算离开（按 enter、leave 计数）。
- 放下时同步取 `dataTransfer.files` 与各项的 `webkitGetAsEntry()`（只在事件里有效），之后读文件夹的条目；文件是 File（就是 Blob，经
  MessagePort 交给内核 Worker 不复制内容）。没有文件时取 `text/plain`。
- `attach(container, { drop: false })`：屏幕不听拖动，拖放归嵌入页（嵌入页自己不拦时，浏览器照常会打开放下的文件）。
- frame 模式：事件在 frame 的文档里，不要新的 `allow`（拖放与 `drop` 事件不要权限）。

**无头的拖入**（`box.display.input()`，嵌入方、测试与 agent 用）：

```ts
await box.display.input([{ type: 'drop', x: 50, y: 40, files: [file] }]);                 // File：用它的名字
await box.display.input([{ type: 'drop', x: 50, y: 40, files: [{ path: 'dir/a.txt', blob }, { path: 'dir/empty', blob: null }] }]);
await box.display.input([{ type: 'drop', x: 50, y: 40, text: '一段文字' }]);
```

- 在 (x, y)（输出的像素）进入、等那个程序答复（它对这次 `enter` 的 `accept` 与 `set_actions` 都到了、它的 offer 没了，或者 1 秒到了，
  `DECIDE_MS`），接受就放下，不接受就 `leave`。两样可以分两次写（协议不要求同一次，测试的 Python 客户就是一条一写）；只等第一样时，负载下
  第二样晚到一两毫秒，放下时动作还是 none，就成了拒绝（改之前工作站负载下连放 500 次被拒 9 次，负载再重时 300 次被拒 40 次；改后
  两种负载下 300、600 次都没有）；版本 2 的 offer 没有动作，只等 `accept`。合成器所在的线程自己卡住 1 s 以上时，已经到了的答复仍可能
  排在 1 s 的计时之后，这一种没改（没见到过）。几个 `drop` 一个接一个（前一个做完下一个才进入）；`input()` 的 promise 在它们做完时才成（文件已挂好、`drop`
  已发给程序），嵌入方从程序的反应（窗口、输出）看它拿到之后做了什么。拒绝的程序（如 SDL 的 `accept(null)` 与 `set_actions(0, 0)`）当即就
  `leave`（Node 里 21 ms），不等那 1 秒。页面的拖动一直没等到结束（它下面的元素没了，`dragleave` 到不了）时，由页面判断：拖动期间浏览器不发指针事件，
  指针事件又来了而它既没离开也没放下，页面才告诉合成器离开；已经放下、文件还在读的（文件夹的条目要过几个任务）不算。嵌入方的拖入进行中时，
  页面的拖动不移动、不结束它（这时页面放下的不收，日志里说明）；页面放下的文件还在进盒时，嵌入方的下一次拖入等它做完。
- Node 下文件可以是 `fs.openAsBlob()` 给的 Blob：从磁盘按需读（集成测试 96 MiB 的文件就这样）。

**真实的程序**：
- **SDL3**：默认收拖放（`SDL_EVENT_DROP_FILE`、`SDL_EVENT_DROP_TEXT` 默认开），`sdl3-demo` 打印 `drop begin`、`drop position X Y`、
  `drop file 路径 大小 CRC-32`（把文件读一遍）、`drop text …`、`drop complete`。它在 `drop` 之后只等 14 ms 读地址（`Wayland_data_offer_receive`
  不带 extended timeout），所以合成器在发 `drop` 之前就把文件挂好、地址备好，`receive` 时同一个任务里写进管道。SDL 按行拆文字，每行一个
  `SDL_EVENT_DROP_TEXT`。这 14 ms 在负载下也够：Node 里对 `sdl3-demo` 一个接一个放 300 次（本机 4 核，另开 0、4、8 个空转的进程），300 次都读到了
  文件；盒内外壳拖入同样在浏览器步骤（Chromium、Firefox）实测收到真实路径并读回一致的字节数与 CRC-32。
- **foot**：支持 `text/uri-list` 拖放；盒内外壳将含空格文件 `/root/docs/a b.txt` 拖入其窗口时，foot 照自身规矩做 shell 转义后贴进命令行（`'/root/docs/a b.txt'`），Chromium 与 Firefox 均已实测通过。
- **wl-client**（`tools/toolchain/wayland/wl-client.c`）：仅实现剪贴板（`--copy`/`--paste`），`wl_data_device` 的 `enter`/`motion`/`leave`/`drop` 均为空桩，不接受拖放；拖到其窗口时拖影与指针显示不可放，松手无异常。
- **Craft / winit 0.30 程序**（如 PdfCraft、WordCraft）：盒内外壳拖动因合成器常态下在 `drop` 前即给出真实 `text/uri-list`，默认程序包里未打补丁的 `storytold/winit` 程序可直接收到并打开（但若首条带路径的 `drag` 因嵌入方 `input()` 拖入进行中或外文件挂载中被丢弃，`drop` 前读到空列表，未打补丁版本因只在 `enter` 时读一次，放下后不会打开；路径校验失败时整次拖放被拒，与补丁无关）；盒外拖动（浏览器在 `drop` 前不给文件名）需带上共用补丁 `winit-0.30-wayland-dnd.patch`（见 [toolchain-rust.md](toolchain-rust.md)，空列表时发 `HoveredFile("")` 占位使悬停时 DropVeil 亮起，放下仍为空则补发 `HoveredFileCancelled`，`drop` 后按需重新 `receive`）。打补丁重编后的 PdfCraft 在 Chromium（页面与跨源 frame；盒外用 CDP 真实拖入）与 Firefox（页面；盒外用页面里造的合成 `DragEvent`）上均已实测通过，盒外悬停时 DropVeil 亮起（像素变化 84.1%）、离开后完全恢复（0.0%）。

## 常亮

浏览器能力第四批（调研见 [browser-capabilities.md](browser-capabilities.md) 的 J）。程序用 Wayland 的 `zwp_idle_inhibit_manager_v1`（wayland-protocols
1.45 的 `idle-inhibit-unstable-v1.xml`）表达“别熄屏”，页面上落到 Screen Wake Lock。

- **合成器**：`create_inhibitor(表面)` 建的抑制器在，且那个表面是一个显示着的窗口的（窗口自己的表面、子表面、弹出都算，最小化的不算；
  被盖住的仍算，合成器不算遮挡），`windows()` 里这个窗口带 `inhibitsIdle: true`，`onWindows()` 随之告诉（没有时不带这个字段，原来的
  `windows()` 不变）。抑制器销毁、表面没了、程序退出就没了。没有抑制器时 `windowList()` 只多一次 `size > 0` 的判断。
- **无头与嵌入方**：看 `windows()`/`onWindows()` 的 `inhibitsIdle`，没有页面的宿主自己决定怎么办（例如它自己的保活）。
- **页面上**（`src/display/wake.ts`）：布局消息里有 `inhibitsIdle` 的窗口、页面可见时 `navigator.wakeLock.request('screen')`，没有了就
  `release()`；页面隐藏时浏览器自己放（哨兵的 `release` 事件），再可见时若还有抑制器就再要一次。请求还没回来时不再要，回来时已经没有程序要了
  就当即放。没有程序要时不碰 Wake Lock。
- **拿不到时如实**：记进合成器的日志（同指针锁，同一种错误一个页面一次）。frame 的权限策略没有 `screen-wake-lock`（Chromium 按
  `document.featurePolicy` 判断；别的浏览器在 frame 里的 `NotAllowedError` 都当作这个）：`display: the browser did not keep the screen on for a
  program that asked (NotAllowedError: …): a box in a frame needs boot({ frame: { url, allow: ['screen-wake-lock'] } })`，此后不再要；浏览器没有
  `navigator.wakeLock`：`… this browser cannot keep the screen on`，不再要；别的拒绝（权限、无头）：`… asked again when the page is shown again, or a
  program asks again`，到下一次变化（程序又要、页面又可见）再要。程序收不到任何回音（协议里没有）。
- **SDL3 的默认**（核实，SDL 3.4.20 源码）：`SDL_HINT_VIDEO_ALLOW_SCREENSAVER`（环境变量 `SDL_VIDEO_ALLOW_SCREENSAVER`）默认 `0`，`SDL_VideoInit`
  于是调 `SDL_DisableScreenSaver()`，Wayland 驱动（`Wayland_SuspendScreenSaver`）给每个窗口（弹出也是）建一个抑制器；`SDL_EnableScreenSaver()`
  或环境变量设成 `1` 才没有。所以“开着一个 SDL 程序屏幕就不熄”是 SDL 的本意（播放器、游戏），也是这里的预期：`sdl3-demo`、`sdl3-gl-demo`、
  `imgui-demo` 打开着时页面都会要 Wake Lock；不想要就给程序设 `SDL_VIDEO_ALLOW_SCREENSAVER=1`。`sdl3-demo` 按 F3 在两者间切换（`screensaver 1|0`）。
  `raylib-demo`（GLFW）里有这个接口的名字，GLFW 在 Wayland 上只在全屏时建抑制器（推断，没读它的源码核对）；`foot.wasm`、`lvgl-demo.wasm`
  里没有这个接口的名字，不会建（核实）。
- 不用时零开销：没有抑制器时不发任何消息、不调浏览器。

**实测**（浏览器步骤 `99-display-drop.mjs`；Playwright 的无头浏览器，Linux。Chromium 的拖入是 CDP 的 `Input.dispatchDragEvent`，带磁盘上的文件
（浏览器自己的拖动，可信；文件名非 ASCII 时无头的 Chromium 给不出文件，所以步骤只用 ASCII 的名字，中文名由页面里造的拖入与集成测试核对），
粘贴是 `navigator.clipboard.write` 之后真按粘贴键（浏览器自己的粘贴）；Firefox、WebKit 的拖入是页面里造的 `DragEvent`（DataTransfer 里放文件
输入框选的磁盘文件或内存里的 File，不可信，核对的是页面的处理），粘贴也是页面里造的；页面隐藏是页面里造的 `visibilitychange`，哨兵照浏览器
那样放掉）：

| | Chromium 153 | Firefox 155 | WebKit 26.6（只作记录） |
| --- | --- | --- | --- |
| 页面：小文件、64 MiB 的文件、文件夹（含空目录）进盒，sha256 一致；接受的客户 `dropEffect` 是 copy、拒绝的是 none 且浏览器不放下；文字 | 过（可信的拖动） | 过（造的；中文名的文件；没有文件夹：造的 DataTransfer 放不进目录） | 过（同 Firefox；造的 DataTransfer 设不上 `dropEffect`，读回总是 none，这一项没核对） |
| 跨源 frame（没有新的 `allow`）：同上 | 过 | Playwright 够不着跨源 frame，没测 | 过（同上） |
| `drop: false`：拖动归页面 | 过 | 过 | 过 |
| 默认外壳的面板上：造的拖动被拦下；Chromium 自己的拖动在面板上放下文件，页面不离开 | 过 | 过（造的） | 过（造的） |
| 粘贴 PNG（页面、frame）：客户按 `image/png` 读到同样像素的 PNG | 过（重新编码，120 → 116 字节） | 页面过（造的，逐字节相同）；frame 没测 | 过（造的，逐字节相同） |
| 常亮：有抑制器要、没了放、隐藏再可见重新要 | 无头的 Chromium 一律拒（`Wake Lock permission request denied`，`Browser.grantPermissions` 的 `wakeLockScreen` 也不行；完整版 Chromium 的新无头授权之后能拿到，原型核实），日志如实；状态机用页面里的哨兵核对 | 过（真的哨兵） | 过（真的哨兵） |
| frame 不开 `screen-wake-lock`：日志说怎么开；开了：Chromium 报权限，别的拿到 | 过 | 日志一条过（frame 里拿没拿到够不着看） | 过（开了拿到） |
| `sdl3-demo`（程序包 apps-g11）：拖入成 SDL 的 drop 事件、CRC 对得上；它默认的抑制器让页面要 Wake Lock | 过 | 过（造的拖入） | 过（造的拖入） |

工作站的回归（按改动的门槛，程序包 apps-g11）：92ae78f、59b1657、247cef2 三轮 Node、Chromium、Firefox 全过；加了面板那一处之后的 b03478d 一轮
只有 Chromium 的 `76-localdir`“node_modules 落在卷里”一步的 frame 模式败了一次（frame 的页面与内核 Worker 10 秒没有回音，探活把它停了；这一步不开显示）。
这一批之前的代码同样出现（只跑 75–77 的对照，两边都用 apps-g11）；程序包这一层还没排除（[testing.md](testing.md) 的已知偶发）。合入的树 b0f136d（含拖动结束的判断）
一轮全过：单元 369、集成 1175、Chromium 431、Firefox 414。WebKit 26.6 只跑显示的步骤（89–97 与两个 99）的记录轮：247cef2 上 57 过 2 败、38 跳过，
败的两条都是这一步“造的 DataTransfer 的 `dropEffect`”（上表）；改成先试设一次、设不上就不核对之后，只跑这个步骤文件的一轮 Firefox、WebKit 各 12 过
0 败，b03478d 上的记录轮 60 过 0 败、38 跳过；b0f136d 上只跑 90、91 与两个 99 的记录轮 28 过 1 败（`91-display-shell` 的 frame 一步页面 30 s 没 load）。

**要人测**：从桌面（Windows 资源管理器、macOS Finder、Linux 文件管理器）拖文件、多个文件、文件夹（含很大的文件与很多小文件）进 `sdl3-demo`
与 Python 客户的窗口，看 `dropEffect` 的光标（接受的窗口上是复制、空处与拒绝的窗口上是禁止）与放下后的内容；从别的页面拖选中的字、拖一张
图片；三家粘贴截图（Windows 的 Win+Shift+S、macOS 的 Cmd+Ctrl+Shift+4）进 `sdl3-demo`（Ctrl+V 打印 `paste image/png …`）；开着 `sdl3-demo`、
不动鼠标键盘超过系统的熄屏时间，看屏幕是否不熄，按 F3 之后是否照常熄（三家桌面版，页面与开了 `screen-wake-lock` 的 frame）。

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

## 指针锁、全屏与键盘锁

浏览器能力第一批（2026-11-23；调研与实测见 [browser-capabilities.md](browser-capabilities.md) 的 F、G）。落在 Wayland 的现成接口上：
游戏、3D 视图这类程序（GLFW 的 `GLFW_CURSOR_DISABLED`、raylib 的 `DisableCursor()`、SDL3 的相对鼠标模式）在 Wayland 上用的就是这两个
协议与 `xdg_toplevel.set_fullscreen`，不改就能用。

**指针锁**（合成器，`src/display/display.ts`；无头与页面同一份）：

- `zwp_relative_pointer_manager_v1.get_relative_pointer`：指针在客户的表面上移动时，随 `wl_pointer.motion` 发 `relative_motion`（同一个
  `frame` 里；时间是微秒，加速与不加速的量相同，页面分不出）。进入表面的那一下不发（移动量不属于它）。
- `zwp_pointer_constraints_v1.lock_pointer`：指针在那个表面上（输入区域里）、它的窗口有键盘、指针在锁的区域里（`null` 为整个表面）时
  生效，发 `locked`；生效期间 `wl_pointer` 不发 `motion`，指针停在原处，`relative` 输入（与页面上的移动）只成为 `relative_motion`，按钮、
  滚轮照常。键盘到了别的窗口、指针所在的表面变了（窗口挪开、上面盖了新窗口）、客户销毁它时失效，发 `unlocked`：`oneshot` 的从此作废，
  `persistent` 的条件再满足时再生效。`set_region` 随表面的 `commit` 生效；`set_cursor_position_hint` 接受但不用（指针本来就停在原处）。
- `confine_pointer` **如实不支持**：建得成、永不发 `confined`（协议允许）。浏览器只能锁指针、不能把真的指针限在一块区域里；用指针锁加
  页面自己画的光标可以模拟，但系统光标随之隐藏、光标晚一帧（“子表面与光标”不选软件光标的理由相同），用到的程序（SDL3 的窗口抓鼠标、
  GLFW 的 `GLFW_CURSOR_CAPTURED`）少，要时再做。
- 错误：同一个表面上已有约束是 `already_constrained`；生命期不是 1、2 是 `wl_display.error.invalid_method`；表面没了约束作废（锁着的先
  `unlocked`）。没有约束时合成器什么也不看，不多一次判断以外的开销。
- 无头时条件满足即生效；`box.display.input()` 的 `{ type: 'relative', dx, dy }`（输出的像素）在锁着时只给锁的客户，没锁时像鼠标一样
  挪动指针。

**页面上的指针锁**（`src/display/page.ts`）：

- 有程序的锁可以生效（条件同上，只差浏览器）时，合成器告诉页面；页面在人的手势里请求：在屏幕上按下按钮或键的那一刻（若此前
  程序已经要了，就在那次按下里），或者屏幕仍有焦点（`focused()`，与剪贴板复制相同）且程序在一次屏幕按下之后、浏览器的瞬时用户激活
  （`navigator.userActivation.isActive`）仍有效且未超过 `ACTIVATION_MS`（5 秒，Chromium 153 / Firefox 155 / WebKit 26.6 三家实测
  100–4800 ms 均 `isActive=true` 且 `requestFullscreen()` 成功，5500 ms 均 `isActive=false` 且拒绝）时当场要；没有
  `navigator.userActivation` 时退回 `GESTURE_MS`（1 秒）。按过屏幕后焦点移到页面别处（例如去嵌入方的输入框打字或点按续上了
  整页的瞬时激活），页面模式与 frame 模式都不当场要，留到下一次按下屏幕再请求：页面模式下屏幕已失焦；frame 模式下 iframe
  文档的焦点仍在屏幕上，靠嵌入方发来的 `to('page')` 判（`ScreenKeyboard` 置 `away`，按下屏幕时先清掉）。GLFW 在指针进到窗口时
  才要锁，所以通常是进窗口之后的第一次点击锁住，与网页游戏“点一下开始”一样。
- `requestPointerLock({ unadjustedMovement: true })` 先试，`NotSupportedError` 就不带再要（同一个手势里；实测三家在 Linux 的无头里都不
  支持不加速的移动，Chromium、Firefox 第二次要都成；以后这个页面直接不带）；一次只要一个。锁在屏幕元素上，锁着时 `pointermove` 等事件的
  `movementX/Y`（乘缩放）成为 `relative` 输入，不再送位置，`pointerleave` 不算离开，按下时不 `setPointerCapture`。
- 浏览器放开（Esc、切到别的窗口或标签页、页面隐藏、程序的锁失效后页面调 `exitPointerLock()`）：`pointerlockchange`，客户收到
  `unlocked`；persistent 的锁仍然要，下一次按下再锁（Chromium 在几次很快的锁与放开之后拒绝新的请求：`NotAllowedError`“Too many pointer lock requests in a short window
  of time”，原型里见到，窗口多长没量；下次按下再要；浏览器步骤在放开后等 1.5 秒再点）。
- 拿不到时如实：客户收不到 `locked`；浏览器的拒绝写进合成器的日志（内核日志，`dmesg`；同一种错误一个页面一次）。frame 的沙箱没有
  `allow-pointer-lock`（这个文档还没锁成过时的 `SecurityError`；三家都是这个名字，同源的沙箱 iframe 的原型核实，Firefox 的消息是
  “Pointer Lock API is restricted via sandbox.”）时日志说怎么开（`a box in a frame needs boot({ frame: { url, allow:
  ['pointer-lock'] } })`），这个页面此后不再请求；锁成过之后的 `SecurityError`（Chromium 对用户按 Esc 之后太快的请求也可能这样答，没能在无头里
  核实）与别的拒绝（频率限制、WebKit 的“窗口没有焦点”）都只记日志、下次按下再要。
- 不用时零开销：`pointerlockchange`、`fullscreenchange` 的监听在程序第一次要锁或全屏时才加；按下与按键只多记一个时刻。

**全屏与键盘锁**：

- `xdg_toplevel.set_fullscreen`、`unset_fullscreen`：窗口铺满输出、没有框，`configure` 带 `fullscreen`（同“窗口管理”）。接在页面上时，
  程序自己要的全屏还带页面进浏览器的全屏：屏幕元素 `requestFullscreen()`，时机与指针锁相同（同一次按键或点击里，或下一次按下），
  屏幕占满显示器，输出随之变成显示器的大小，全屏的窗口随之 `configure` 到那么大。程序 `unset_fullscreen`（或窗口被关、最小化）时页面
  退出浏览器的全屏；浏览器自己退出（Esc）时把程序也 `configure` 出全屏（还原原来的大小与位置）。嵌入方、外壳的 `update()` 改的状态
  不带页面进出浏览器的全屏（那是嵌入方自己的事）。
- 请求还没完成时程序就撤了：全屏的，请求完成后页面当即退出、放开键盘（不再留在全屏里锁着键盘）；指针锁的，浏览器的锁到来时已没有锁可
  生效，合成器让页面放开。浏览器步骤把 `requestFullscreen`、`requestPointerLock` 推迟 800 ms 来造出这两种情形。
- 容器可以在嵌入方的 shadow root 里（attach 收页面上任何元素）：那时 `document.fullscreenElement` 是嵌入方的宿主元素，所以“浏览器是否还在
  我们的全屏里”按屏幕元素所在的根（`getRootNode()`，文档或那个 shadow root）的 `fullscreenElement` 判断；指针锁按屏幕自己的 shadow root 的
  `pointerLockElement` 判断，本来就不受影响。浏览器步骤核对容器在 open 的 shadow root 里时全屏照常（改之前程序当即被 configure 出全屏）。
- 键盘锁：请求全屏时带 `{ navigationUI: 'hide', keyboardLock: 'browser' }`，Firefox 151、Safari 26.4 起读这个选项；Chromium 不读，全屏
  之后另调 `navigator.keyboard.lock()`（锁全部键，规范规定只在顶层的页面里可用）；退出全屏时 `unlock()`。锁住时 Esc 要按住才退出
  全屏、Ctrl+W 等进到程序（各浏览器的说法，无头的浏览器不执行这些快捷键，没有实测）。
- 拿不到时如实：frame 的权限策略不许全屏（`document.fullscreenEnabled` 为 false）时程序只在容器里全屏，日志说要
  `allow: ['fullscreen']`，不再请求；`keyboard.lock()` 在 frame 里的 `InvalidStateError` 记一次（`Chromium locks it in a top-level page
  only, not in a frame`），全屏照常。

**frame 模式**：iframe 默认没有 `allow-pointer-lock` 与 `fullscreen`，嵌入方用 `boot({ frame: { url, allow: ['pointer-lock', 'fullscreen'] } })`
打开（[architecture.md](architecture.md)“隔离的源”）；屏幕在 frame 的文档里，锁与全屏都由那个文档向浏览器要，frame 的 iframe 随之进全屏。
开了之后与页面上相同，只是 Chromium 的键盘锁在 frame 里拿不到（顶层才有；Firefox、Safari 的 `keyboardLock` 选项在 iframe 里行不行
没测成：Playwright 的 Firefox 不往跨源 iframe 送输入，见“要人测”）。

**实测**（浏览器步骤 `97-display-lock.mjs`；Playwright 的无头浏览器，Linux）：

| | Chromium 153 | Firefox 155 | WebKit 26.6（只作记录） |
| --- | --- | --- | --- |
| 页面：点击后锁住（先试不加速的移动）、相对移动、放开后 `unlocked`、再点再锁、客户走了浏览器也放开 | 过 | 过 | 锁不住（原型：`WrongDocumentError`，无头的窗口没有焦点），跳过 |
| 页面：F 进全屏（输出变成屏幕元素当时的大小，`configure` 带 `fullscreen`）、浏览器退出带程序出来、F 再进再出 | 过（视口 1000×700）；调了 `keyboard.lock()`、`unlock()` | 过（无头的屏幕 1366×768）；选项带 `keyboardLock`（原型：Firefox 读它） | 过 |
| frame 不开：客户没有 `locked`、浏览器不全屏（程序只在容器里全屏）、两条日志 | 过 | Playwright 的 Firefox 够不着跨源 frame、不送输入，没测 | 全屏的一半过，锁跳过 |
| frame 开：锁、相对移动、浏览器放开；全屏；`keyboard.lock()` 被拒的日志 | 过 | 同上，没测 | 全屏过，锁跳过 |
| raylib-demo（GLFW）：`DisableCursor()` 后点击锁住、相对移动推球、`EnableCursor()` 放开、`ToggleFullscreen()` 进出 | 过 | 无头的 Worker 没有 WebGL（96 为此起 Xvfb，这里没起），跳过 | Worker 没有 WebGL，跳过 |
| `persistStorage()`：页面 / frame 不开 / frame 开 | false / false / false（同那个文档的 `persisted()`） | 3 秒没有答复（弹窗，Playwright 不答）/ false / false | false / false / false |
| 请求未完成时程序撤了：全屏（页面；frame 开）/ 指针锁（页面） | 过；过 / 过 | 过；frame 没测 / 过 | 过；过 / 锁跳过 |
| 容器在 open 的 shadow root 里：F 进全屏后仍全屏 | 过 | 过 | 过 |

- 无头浏览器里测不了的照实绕开：Esc 不放开锁与全屏（步骤在屏幕的文档里调 `exitPointerLock()`、`exitFullscreen()`，与浏览器放开走同一条
  路）；锁着时真鼠标报的移动量不是鼠标的（Chromium 每次移动报一次去、一次回，原型与步骤都量到），相对移动由页面里派发的带
  `movementX/Y` 的 `pointermove` 核对（页面一侧的换算），真鼠标的相对移动“要人测”。
- **GLFW 的一处**：`DisableCursor()` 在指针进窗口之前调时，GLFW 的虚拟光标从 (0, 0) 起，锁住后的第一个相对移动在 raylib 看来是从那里跳过去
  的（`GetMouseDelta()` 一帧大跳），之后都对；指针已在窗口里时（按 L）没有这一跳。是 GLFW 的，合成器发的移动量没错。
- 程序：`raylib-demo`（程序包 `apps-g9.tgz`）按 L 是 `DisableCursor()`/`EnableCursor()`、F 是 `ToggleFullscreen()`，`--lock` 一开始就禁用光标
  （[toolchain.md](toolchain.md)“raylib 与 Dear ImGui”）。SDL3 的相对鼠标模式也用这两个协议，我们的 `sdl3-demo` 不用它（SDL3 的重编不在这一批）。

## 输入法

浏览器能力第二批（2026-11-23；调研见 [browser-capabilities.md](browser-capabilities.md) 的 D）。落在 Wayland 现成的 `zwp_text_input_v3`
（wayland-protocols 1.45 的 `text-input-unstable-v3.xml`）上：foot、SDL3（`SDL_StartTextInput`）、GTK、Qt 用它，不改就能用。浏览器一侧是
gui.md 取舍里定的隐藏 textarea（xterm.js 的办法）；Chromium 的 EditContext 只作以后的增强。

**合成器**（`src/display/textinput.ts`；无头与页面同一份）：

- 文本输入随键盘：有键盘的客户的每个文本输入收到 `enter`（那个表面），键盘走了收到 `leave`；新建的文本输入若它的客户此时有键盘，当即
  `enter`。`leave` 之后到下一个 `enter` 之前它的请求不起作用（`commit` 照样计数），并且算停用。
- `enable` + `commit` 启用并重置状态；一个座位同时只有一个启用的，别的 `enable` 不理（同协议）；`disable` + `commit`、销毁、`leave` 都停用。
- 用到的状态：`set_content_type`（页面的软键盘属性）与 `set_cursor_rectangle`（textarea 与候选框的位置）。`set_surrounding_text` 收下不用，
  `set_text_change_cause` 不理，**从不发 `delete_surrounding_text`**：页面的组字在它自己的 textarea 里、只含组字串，不碰程序的文字，删除
  走按键（退格经 `wl_keyboard`）。把周围文字放进 textarea 能让输入法联想得更准，但浏览器的输入法随之会改它（自动更正换掉前一个词），那就要发
  `delete_surrounding_text` 并让两边一直一致，放到“以后”（与 EditContext 一起）。
- 发的：`preedit_string` + `done`；`commit_string` + `done`（提交即结束组字串：`done` 时没收到新的 `preedit_string` 就是空的）。`done` 的
  序号是那个文本输入至今的 `commit` 次数（同协议）。超过 2000 字节的提交分段发（字符串参数至多半条消息，`wire.ts`），每段一个 `done`；
  空提交只发 `done`（取消组字）。
- 偏移：协议里是 UTF-8 字节，页面与 `input()` 给的是 UTF-16 下标：换算只在 `textinput.ts` 一处（`utf8Length`：代理对算 4 字节，落在代理对
  中间的下标算整对；孤立的代理按 TextEncoder 的 U+FFFD 算），分段只在码点之间。
- 零开销：没有客户启用时合成器不给页面发任何消息（`field`），也不多做事；用了时每次启用、停用、光标矩形或窗口位置变了，在任务末尾比较一次
  （同布局），变了才发。

**无头的文本事件**（`box.display.input()`，嵌入方、测试与 agent 用；页面的组字也走它）：

```ts
await box.display.input([{ type: 'preedit', text: 'zhong', cursor: 5 }]);          // 组字串，光标在 5（UTF-16 下标，默认在末尾）
await box.display.input([{ type: 'preedit', text: '中文', cursor: 0, cursorEnd: 1 }]); // cursorEnd 大于 cursor：选中的一段（候选）
await box.display.input([{ type: 'text', text: '中文' }]);                          // 提交，组字串随之结束
await box.display.input([{ type: 'text', text: 'ls -l\n' }]);                       // 没启用文本输入的程序：按键表逐键打
```

- `text`：有键盘的程序启用了文本输入，就是 `commit_string`；没启用，用 US 键表逐键打（字母、数字、符号、`\n`、`\t`，大写与上档符号带
  Shift，同 `keysFor`），键表打不出的字（中文、é）整批以 `EINVAL` 拒绝，说是哪个字（不打一半）。走哪条在调用时按那时有键盘的程序定；同一批里
  前面的事件把键盘换给了别的程序时，按到达时的走，打不出的字跳过。
- `preedit`：只给启用了文本输入的程序，没有就 `EINVAL`；文字至多 2000 字节，`cursor`、`cursorEnd` 是 0 到长度的整数、后者不小于前者，
  别的 `EINVAL`；`''` 结束组字。
- 页面送来的这两种事件在没有启用的文本输入时（停用与组字结束在路上错过了）丢掉，不打键、不报错。
- 按键、`preedit` 与 `text` 分开调用、一次紧跟一次也照样到：每段提交程序恰好收到一次（集成测试，见“测试”）。foot 原样的 1.28.0 在这时会丢字，
  我们的 foot 打了补丁（见下面“真实的程序”）。

**页面上**（`src/display/page.ts`）：

- 有客户启用文本输入时合成器发 `field`：光标矩形在输出上的位置与大小（单位，也就是 CSS 像素；缩放不影响），客户没给矩形时是那个表面的左
  上角，还有内容类型。页面在屏幕的 shadow root 里放一个 textarea（`opacity: 0`、不接指针、不进 Tab 次序、`aria-hidden`），左上角在矩形处，
  高与字号是矩形的高（没有时 16）：浏览器的候选框随之在程序的光标下面。没有启用的文本输入时拿掉（它有焦点时先把焦点还给屏幕元素）。
- 屏幕有键盘时由 textarea 拿焦点：它出现时若屏幕元素有焦点就交给它；在屏幕上按下、外壳的面板激活窗口时都给它。
- **焦点的做法**（原型，工作站上 Playwright 的三种浏览器，页面与跨源 frame 各一，`g10/proto-ime.log`）：焦点从屏幕元素移到同一 shadow root 里的
  textarea 时，屏幕元素照样收到 `blur` 与 `focusout`，`relatedTarget` 是 textarea（三家一样）。原来“屏幕元素 `blur` 就松开全部按键”会在这时
  误松开，所以改为听 `focusout`：离开的是屏幕元素或 textarea、去的不是这两者之一，才算失焦（去页面上的按钮时 `relatedTarget` 是那个按钮，
  frame 里去 frame 外时是 null，都算）。D 节的推断（“焦点在屏幕内”算有键盘）就此核实。其余原型的结果：textarea 上的 `keydown` 冒泡到屏幕元素
  的监听；被 `preventDefault` 的键不往 textarea 里放字；拿掉 textarea 前先把焦点给屏幕元素，`focusout` 的 `relatedTarget` 是屏幕元素。
- **软键盘（手机）**：软键盘的键常常不带 `code`（`key` 是 `Enter`、`ArrowLeft`、`Backspace`，iOS 是 `UIKeyInputLeftArrow` 一类）：`code` 为空而
  `key` 本身是键表里的名字时，页面当即发按下与松开（它的 `keyup` 可能不来或对不上）。输入法不经组字的换行与光标后的删除（`beforeinput` 的
  `insertLineBreak`、`insertParagraph`、带换行的 `insertText`、`deleteContentForward`；Gboard 的回车是 `keyCode` 229 之后来这个）成回车、
  删除的按键，不留在 textarea 里；光标前的删除见下一条。自动的验证只有 Chromium 的手机设备描述下造的事件序列（`99-display-ime-mobile.mjs`），
  真机：项目所有者 11-30 在 Android 手机的 Edge 上经局域网开演示站（地址在 `chrome://flags` 里当作安全来源）手测过，“终端”里打命令、回车、进出 Python 都正常，iPhone 的 Safari 没测（要 HTTPS 地址），改后打字、退格、中文的回话见下一条末尾；只移动选区的光标操作（空格滑动、触控板）到不了程序；程序没启用 text-input 时没有 textarea、软键盘不弹。开发者视图的 xterm.js 同样把收不到键的
  换行与删除改送回车与退格（`demo/main.ts`）；它没有垫空格，自己的 textarea 空着时输入法的这种删除同样到不了（没查它何时清空）。
- **输入法删它提交过的字**（11-30）：没有组字时 textarea 不是空的，光标前常驻 16 个空格（`page.ts` 的 `PAD`；空格不是任何输入法的词；
  光标滚到看得见处，候选框照旧在程序的光标旁）。输入法删光标前的字，删掉的是这些空格：每少一个程序收到一次退格，随后补齐；空格之外
  多出来的字是提交的文字（`text`）。于是不经按键的退格、点候选词时“先删已打的字母再提交整词”、把光标前的几个字选中或并进组字再替换，
  程序里都对得上；一次删得比空格多（全选删除）按空格的个数发。为什么要垫：Android 的 Chromium 把输入法的 `deleteSurroundingText(n, 0)`
  夹在一对 `keyCode` 229 的按下与松开之间交给 Blink（`ImeAdapterImpl.java`），Blink 只在光标前有字时才删
  （`InputMethodController::DeleteSurroundingText` 的 `before > 0 && selection_start > 0`），空的 textarea 上不删，也没有 `beforeinput` 与
  `input`，页面只见到那一对 229。原先 textarea 每次提交后清空，这样的删除到不了程序：退格走这个调用的输入法退格不起作用——AOSP 的
  LatinIME 就走它（没有选区时只在老程序、`TYPE_NULL` 的框、不知道光标位置三种情形发按键，其余 `deleteTextBeforeCursor`，光标前没字
  也照调；`InputLogic.java`、`RichInputConnection.java`，读的是 LineageOS 21 的镜像；Gboard 不开源，没法读）；点候选词时靠它删掉已打字母的输入法，
  程序里会成 `pyt` 接 `Python`（推断，没读到哪个输入法这样写）。**没有真机现象**：11-30 真机截图里的那一行 `pytPython` 用户说是手误，
  那台手机（Android 的 Edge，输入法没说）改之前退格就正常。组字盖住光标前的字有两种来法：选区先挪过去（CDP 的
  `replacementStart/End`），或选区不动、只标出范围（Android 的 `setComposingRegion`：Blink 的 `SetCompositionFromExistingText` 发一个不带字的
  `compositionstart` 与带着原有文字的 `compositionupdate`，不动选区、没有 `input`）；后一种按组字的文字比选区处多出的长度认，只标不改
  就放手的什么也不发。顺带核对到的：`autocomplete="off"` 在 Android 上成 `TYPE_TEXT_FLAG_NO_SUGGESTIONS`（`ImeUtils.java`），LatinIME 据此
  不出候选（`InputAttributes.java`；别的输入法可以不理）；输入法提交单独一个 `"\n"` 时 Chromium 改发回车的按键
  （`ThreadedInputConnection.java`）。**验证到哪**：`99-display-ime-mobile.mjs` 用浏览器自己的删除（`keyCode` 229 的键带编辑命令
  `DeleteBackward`，可信事件）、CDP 的组字与 `insertText` 造这些序列，`setComposingRegion` 那一种是页面里造的事件；桌面的 Chromium 在空
  textarea 上照样发 `beforeinput`，Android 那种“什么也不发”造不出来，是读源码的结论；哪些输入法这样删字只读到 LatinIME
  一家，没有一台真机上见过；改后的构建 11-30 17:31 换到演示站，用户 20:31 回话：同一台手机上打字、退格、回车、中文都正常（原来好使的没被弄坏；这一处要对付的现象那台手机上本来就没有，它修了什么仍没有真机上的证据）。程序的文字没有放进 textarea（那要与程序的内容一直对得上，见“以后”），输入法读到的光标前文字只有空格：靠上文联想、按句首
  自动大写的得不到上文，同以前。
- **按键与文字不重复**：没有组字时普通的键照旧经 `wl_keyboard`（程序自己按键表出字），而且照旧 `preventDefault`，于是不再进 textarea、
  没有 `input`；输入法的键不发给程序也不 `preventDefault`：组字中的（`isComposing`）与开始组字的那个（`keyCode` 229，它在 `compositionstart`
  之前、还不是 `isComposing`）。所以一个字要么是按键、要么是 `commit_string`，不会两样都到。组字：每个 `input` 事件（组字中，或 `inputType`
  为 `insertCompositionText`）读 textarea 里的组字串与选区，当即成 `preedit`；`compositionend` 的 `data` 成 `text`，然后 textarea 只留那些空格
  （Chromium 的提交是同一任务里的“最后一次更新 + 结束”：一个 `preedit` 紧跟着 `text`，程序照协议用后者）。不经组字放
  进来的文字（表情面板、听写、软键盘的整词）成 `text`。Firefox 在 `compositionend` 之后还来一个 `input`
  （`insertCompositionText`，不是组字中；Playwright 的 `insertText` 在 Firefox 里就是这样，可信事件），它不是新的字，不发。别的编辑都按
  textarea 里的结果算（上一条：少了的空格成退格，多出的字成 `text`）；粘贴被拦下，走剪贴板。
- **Enter 确认候选**：Chromium 里确认组字的 Enter 是 `isComposing` 的 `keydown`（CDP 驱动核对），不发。D 节记的“Safari 的 `compositionend`
  早于 `keydown`”在 Linux 的 WebKit 无头里没有输入法，**没法核实**；那时的 `keydown` 是 `keyCode` 229（输入法处理过的键），按上一条也不发——
  这是推断，列在“要人测”。浏览器步骤用页面里造的事件核对了这个次序（`compositionend` 之后来 `keyCode` 229 的 Enter：只有一次提交、没有按键）。
- 软键盘：内容类型对应 textarea 的属性：`purpose` 为 digits、pin 时 `inputmode=numeric`，number `decimal`，phone `tel`，url、email 同名，其余
  `text`；hint 的 uppercase、titlecase、auto_capitalization 对应 `autocapitalize` 的 characters、words、sentences（都没有是 off）；spellcheck
  对应 `spellcheck` 与 `autocorrect`；multiline 或 purpose 为 terminal 时 `enterkeyhint=enter`。没在真手机上试过（“以后”）。
- 粘贴、指针锁、全屏照常：粘贴的三种键在 textarea 上三家都来 `paste`（原型；屏幕元素那样临时可编辑就不必了），拦下、交给盒里的剪贴板，
  textarea 里什么也没进；指针锁锁在屏幕元素上，textarea 一直有焦点（Chromium、Firefox；WebKit 无头本来就锁不住）；全屏照常（原型）。
- **frame 模式**：屏幕在 frame 的文档里，textarea 也在那里，**不要新的 frame 权限**：浏览器步骤在跨源 frame 里收到组字与文字（Chromium 的 CDP、
  WebKit 的 `insertText`；Playwright 的 Firefox 不往跨源 frame 送输入，没测成）。
- 不用时零开销：没有 textarea、没有组字的监听、不多发消息；只多了按键监听里一个 `keyCode` 的判断，`blur` 换成 `focusout`。

**真实的程序**：

- foot（`build-foot.sh` 改为 `-Dime=true`，打一个补丁，[toolchain.md](toolchain.md)“foot”）：拿到键盘就 `enable`，内容类型 `(0, terminal)`，光标矩形是光标
  那一格（`set_cursor_rectangle(18, 0, 9, 18)`：缩放 1 时一格 9 × 18），每次光标移动重报；组字时矩形移到组字串里的光标处（宽 1）。组字串画在
  光标处、带下划线，提交的文字写给 shell（`WAYLAND_DEBUG` 与截图核对）。中文要 CJK 字体层才画得出字（[images.md](images.md)“字体”），没有时
  组字与提交照常、字画不出来（集成测试核对：两个字的格子一模一样）。**已知的上游问题与绕法**：原样的 foot 1.28.0 只认序号对的 `done`，序号
  不等于它自己的 `commit` 次数就整个不处理（它的 `ime.c`；协议说序号不对也要照样应用组字与提交，只是等序号对上再报自己的状态），而它的光标一动
  （按键的回显、画出的组字串）它就 `commit` 一次新的矩形：合成器在这次 `commit` 到达之前发的提交带着旧序号，整段字丢掉。工作站回归里 Firefox
  的 foot 一步丢过“中文”；集成测试的八种情形（先按键或先组字，隔 0、2、5、20 ms 再 `text`，一次接一次，各 100 次）本机跑三次丢 8、12、9 个。
  补丁 `tools/toolchain/patches/foot-ime-done-serial.patch` 照协议应用序号落后的 `done`，只丢合成器看到 foot 最后一次 `enable` 或 `disable`
  之前发的（这两个请求重置了状态：foot 进出搜索、URL 模式时就靠停用再启用来重置，那之前的组字与提交本该作废）；读过它的 `ime.c`：`done` 按
  到达的次序处理，每个带的都是合成器那时最新的状态，旧的盖不掉新的。打了之后同样的八种情形本机跑三次都是 800 个全到；原来那套量法（bash
  里打 `echo `，按键或组字之后隔 0、2、5、10、20、30、60 ms 再 `text`，每种间隔 50 次，共 700 次）原样的 foot 丢 8 个，打了补丁的丢 0 个。
  合成器一侧不重发：它分不清程序应用了带旧序号的 `done` 没有，照协议办的程序会收到两次。上游的问题照惯例不报。
- SDL3 3.4.20：`SDL_StartTextInput` 之后拿到键盘时 `enable`，内容类型 `(519, normal)`（completion、spellcheck、auto_capitalization、multiline），
  不报光标矩形（程序没调 `SDL_SetTextInputArea`），textarea 在窗口的左上角。提交成 `SDL_EVENT_TEXT_INPUT`：`sdl3-demo` 打印 `text 你好𠮷`
  （集成测试与浏览器步骤）；组字是 `SDL_EVENT_TEXT_EDITING`，`sdl3-demo` 不打印它，没核对（要加什么见“以后”）。SDL 从按键出的字照旧来自
  libxkbcommon，与提交的不重复（合成器不把同一个键既发按键又发提交）。
- 测试客户：Python 客户与 `wl-client` 的 `--text-input`（enter 时启用，内容类型 terminal，每提交一个字光标矩形右移 10，对上序号的 `done` 后再报）。
- GTK、Qt 没在盒里，没试。

**实测**（浏览器步骤 `99-display-ime.mjs`；Playwright 的无头浏览器，没有真的输入法。Chromium 用 CDP 的 `Input.imeSetComposition`、
`Input.insertText`，是浏览器自己的组字（可信事件）；Firefox 用 `keyboard.insertText`，是一次立即提交的组字（可信，没有中间的组字串）；
WebKit 的 `insertText` 是不经组字放进来的文字（可信）；Firefox、WebKit 的组字更新、两种结束次序、Safari 那样的 Enter 是页面里造的事件）：

| | Chromium 153 | Firefox 155 | WebKit 26.6（只作记录） |
| --- | --- | --- | --- |
| 页面：没有文本输入的客户没有 textarea；有了，textarea 在它的光标处、点击后拿到焦点；没有组字时的键是按键、textarea 里不进字；提交一次（带代理对）、textarea 随光标右移；组字的 preedit、组字中的 Enter 不给程序（自己的组字与造的各一遍）；Firefox 的次序与 Safari 的 Enter（造的）只一次提交、没有按键；同一任务的两次更新加结束是两个 preedit、恰好一次提交；粘贴进盒里的剪贴板、textarea 里没有；客户走了 textarea 收掉、屏幕仍有焦点 | 过 | 过 | 过 |
| 指针锁加输入法：点击锁住，textarea 仍有焦点，提交照常 | 过 | 过 | 跳过（无头的窗口没有焦点，锁不住） |
| 跨源 frame（没有新的 `allow`）：textarea 在 frame 的文档里，拿焦点、提交、收掉 | 过 | 跳过（Playwright 的 Firefox 不往跨源 frame 送输入） | 过 |
| `sdl3-demo`：提交成 SDL 的文本 | 过 | 过 | 过 |
| foot（程序包 apps-g10b，挂字体层）：textarea 在提示符后、随光标每字一格；组字画在光标处；中文进 bash，同一任务的组字也不丢；“中”“文”画成不同的字 | 过 | 过 | 过 |

工作站的回归（按改动的门槛，各道同时跑）与只跑显示步骤的 WebKit 记录轮。第一次跑（ca63746）时 Firefox 的 foot 一步丢过“中文”（上面 foot
一条说的原因），当时页面把同一任务的更新合到任务末尾绕开；apps-g10b 起 foot 打了补丁，页面的合并去掉：5bf85c0 按改动的门槛全过（WebKit 记录轮也过），同一份源码换回旧程序包 apps-g10-au1
只跑显示的集成测试，丢字那条败（800 次丢 6 个）。WebKit 的 `insertText`、
Chromium 的 CDP 组字在跨源 frame 里照常。

**要人测**：三家桌面版各用中文拼音、日文、韩文输入法在 foot 与 `sdl3-demo` 里打一段：候选框是否在光标下面、跟着光标走；选词时的 Enter、空格、
数字键是否只确认、不多送一个键（尤其 Safari）；组字中点一下屏幕、切到别的窗口再回来；表情面板与听写（Windows 的 Win+.、macOS 的 Ctrl+Cmd+空格）；
iOS、Android 的软键盘（整词提交、退格、`inputmode`）。

## 会话总线与 portal

选择框第 2a 步（2026-11-29；调研与设计见 [portal-chooser.md](portal-chooser.md)）。显示启用后，内核一侧的显示模块在
`/run/user/0/bus` 提供一条 D-Bus 会话总线（`src/display/dbus-wire.ts` 编解码、`bus.ts` 总线、`portal.ts` 文件选择 portal），
`info().env` 多了 `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/0/bus`（只设 `XDG_RUNTIME_DIR` 的客户也找得到它）。程序经
`org.freedesktop.portal.FileChooser` 要打开、保存、选文件夹，问题经显示模块交给嵌入方的处理函数，没有时交给外壳自己的选择框（第 2b 步，
[desktop.md](desktop.md)“选择框”），答案（盒里的路径）变成 `file://` URI 经 `Request.Response` 回给程序。没启用显示的盒子里没有这个套接字，环境里也没有这个变量。

**按需载入**：总线本身（`dbus-wire.ts`、`bus.ts`、`portal.ts`）是单独的 `display.bus.js`（构建入口 `display.bus`，`Platform.loadBus`：浏览器里内核
Worker `importScripts`，Node 宿主 `import()`）。显示启动时只监听套接字、给出变量（`bus-gate.ts`）；**第一条连接到了才载入**，显示启动、页面接上、
嵌入方调 `onFileAsk` 都不载入。载入前记下页面接没接着、有没有 `handler`，载入后先按它接好（页面接着就先占 portal 的名字），再按先后服务等着的连接。
载入失败时关掉等着的连接、记一条内核日志（`bus: display.bus.js could not be loaded: …`），下一条连接来了再试。体积（gzip -9）：`display.js`
主干 43 671、这条线第一轮 55 113、按需之后 44 068，并入外壳的选择框之后 45 462（第二轮修复不变）；`display.bus.js` 12 587，第二轮修复后 12 873。Node 宿主里没接页面时第一条连接从连上到得 `ServiceUnknown`
前后都是 13–22 ms（载入前 13–16 ms）。

**总线有的**：SASL 的 `AUTH`（只认 `EXTERNAL`，带或不带初始数据，裸 `AUTH` 答 `REJECTED EXTERNAL`）、`DATA`、`BEGIN`（同一块里紧跟的消息照收）、
`CANCEL`、`ERROR`，`NEGOTIATE_UNIX_FD` 答 `ERROR`；四种消息，两种字节序读、小端写，转发时只解头、只改头（加 `SENDER`），正文原样：只有发给总线自己、portal，或有带 argN 的规则要看时才解正文，
一条消息至多解一次；**总线不替收的一方校验转发消息的正文**（收的一方自己查，与对端直接发来的一样）；`Hello`、
`RequestName`（不排队：别人占着答 3）、`ReleaseName`、`GetNameOwner`、`NameHasOwner`、`ListNames`、`ListActivatableNames`、`ListQueuedOwners`、
`StartServiceByName`（有主人答 2，没有答 `ServiceUnknown`）、`AddMatch`、`RemoveMatch`、`GetId`、`GetConnectionUnixProcessID`、
`GetConnectionUnixUser`（对端的 uid）、`GetConnectionCredentials`（`UnixUserID`、`ProcessID`，内核给的对端凭据）、`ReloadConfig`、`Peer`、`Introspect`、`Properties`；信号 `NameOwnerChanged`、
`NameAcquired`、`NameLost`。匹配规则的键：`type`、`sender`（知名名字按它当前的主人）、`interface`、`member`、`path`、`path_namespace`、
`destination`、`argN`、`argNpath`、`arg0namespace`、`eavesdrop`（认，但不偷听）。返回与错误只转给真发过那个调用的连接，被调的一方离开
时等着的调用得 `NoReply`。**没有的**：描述符传递、激活（`.service` 文件）、名字排队、偷听与监视（`BecomeMonitor`）、策略。`org.freedesktop.DBus` 与 `org.freedesktop.portal.Desktop` 两个名字盒里的连接不能占（`AccessDenied`）。

**portal 有的**：`org.freedesktop.portal.Desktop` 的 `/org/freedesktop/portal/desktop` 上 `FileChooser` 的 `OpenFile`（`directory` 是选文件夹，
`multiple`）、`SaveFile`（`current_name`、`current_folder`，或由 `current_file` 得出）、`SaveFiles`（选一个文件夹，答案是它下面 `files` 的各个名字）、
`version` 属性（4）、`Introspect`（沿路径往上每一层给下一层的子节点）、`Properties`、`Peer.Ping`；请求对象的 `Close`（只有发起者能关，关了不发
`Response`）与 `Response`。认得的选项：`handle_token`、`accept_label`（去掉助记的下划线）、`modal`、`multiple`、`directory`、`filters`、
`current_filter`（在 `filters` 里就是它的下标；没有 `filters` 时它就是唯一的筛选器）、`current_name`、`current_folder`、`current_file`、`choices`
（不给嵌入方，不回）、`files`；不认得的选项不管，认得的选项类型不对答 `InvalidArgs`。`parent_window` 不用：发起者的窗口按连接的进程号找。
**没有的**：Settings、OpenURI、Notification、Print 等别的 portal，`choices` 的界面，结果里的 `writable`。

**给嵌入方的接口**：`box.display.onFileAsk(handler)`（返回停止它的函数；已有一个时 `EBUSY`）。每个请求调一次 `handler(ask, signal)`，`ask` 是
`FileAsk`：

```
{ ask, pid, app, window, kind: 'open' | 'save' | 'folder', multiple, title, acceptLabel,
  filters: [{ name, patterns /* glob */, mimes }], currentFilter /* 下标或 null */, currentName, currentFolder }
```

`FileAsk` 总在 `FILE_ASK_LIMITS`（`src/display/file-ask-limits.ts`，外壳的选择框共用）之内：程序给的选项超了**一律收拢、不拒绝请求**
（LibreOffice、GIMP 的打开框有一两百个筛选器，少几个的框比没有框强）：多的筛选器、模式、类型丢掉，超长的模式或类型丢掉，超长的标题、按钮字、
筛选器名、`app` 截到上限（退到字符边界；请求的字符串在线上按字节先截再解），超长的 `currentName`、`currentFolder` 当作没给。
`app` 是发起者窗口的应用（`WindowInfo.app`，没有就它的 `appId`），否则是程序名（可执行文件的最后一段）；`window` 是窗口的 `WindowInfo.id`：
这个进程的顶层窗口里最近得到键盘的那个，它没有就找父进程的（往上至多 64 层），都没有是 `null`。`handler` 答
`{ paths: string[], filter?: number }`（盒里的绝对路径；`filter` 是 `filters` 的下标，回给程序的 `current_filter`；不给时回程序自己给的
`current_filter`）或 `{ cancel: true }`（响应码 1）。路径不是绝对的、带 NUL 或孤立的代理字符、个数与 `multiple` 不符（`multiple` 为假时恰好一个），
`filter` 不是下标、多于 4096 条、一条长过 4096 字节，或 `handler` 抛出，都当取消并记一条内核日志（`portal: the answer to file ask N is taken as a
cancel`）：这份检查就是外壳选择框的 `checkAnswer`（`pick.ts`），只有一份。编出来的 `Response` 放不进一条消息时请求以响应码 2 了结、记内核日志。
`FileAsk` 就是选择框的 `PickOptions` 加 `ask`、`pid`，`FileFilter`、`FileAnswer` 是 `PickFilter`、`PickAnswer` 的别名。`signal` 在问题作废时
abort：程序 `Close` 了它或断开了，或页面断开。不设时限替用户取消：用户可能正在选。底下是内核的 `ServiceEvent` 的 `fileAsk`、`fileAskGone` 与
`display` 调用 `watchFileAsks`、`fileAnswer`；frame 模式下 `fileAnswer` 在 `FRAME_DISPLAY_OPS` 里（给以后外壳的选择框；frame 的文档与 Firefox、
WebKit 里同一文档的盒内页面因此能答一个还在等的问题，等同盒里的程序：它们本来就能经总线给程序发任何消息，程序拿到路径后自己去开文件，
不多出权限）。精简 box 的 `onFileAsk` 什么也收不到。

**无头与页面断开**：没接页面（Node 下总是）时 portal 不在总线上，调用得 `ServiceUnknown`：rfd 当场退到 zenity（盒里没有就是 `None`），WordCraft
的探测得“没有 portal”，退回自己的选择框。`attach()` 时 portal 占名字，`detach()` 时先给每个在等的请求答响应码 2，再放名字。接着页面但没有
`handler` 时由外壳的选择框答，没有外壳（`shell: false`、没有 `desktop`）时答 2；`handler` 停掉时它手上在等的答 2，外壳开着的框照旧。**`Response` 什么时候发**：(a) 程序把总线
发给它的都读走了、**之后又看过一次空的套接字**（一次读找不到可读的或在等、一次 poll 没有输入；内核的套接字记下这时已收到的字节位置，主机端
unix 连接的 `idle()`），并且 (b) 那条连接上有一条能配上这个 `Response` 的匹配规则（路径就是句柄）——两样都成立就发，每次发之前都按“到此刻为止
发给它的”再核一遍 (a)（规则的回复、别的信号也算）；句柄那次 (a) 之后 500 ms（`RULE_WAIT_MS`）(b) 还不成立也发（仍在 (a) 之后），给从不加
规则的客户兜底；读完却一直不再看的客户 100 ms（`LOOK_WAIT_MS`）后当 (a) 成立，之后没再发它什么就一直算成立（发之前那次核对不再
等第二个 100 ms：按回复的确切长度读完、之后只看 `FIONREAD` 的客户，`Response` 103 ms 发出，改前 203 ms）；页面断开时至多再等 500 ms。道理（照 libdbus 1.14 的源码核实）：
rfd 0.17 在调用前加规则，`send_with_reply_and_block` 期间 `do_reading` 一直读到 `EAGAIN`，读到的别的消息只进库自己的队列；拿到句柄后它的
`wait_for_response` 先 `dbus_connection_read_write(-1)` 再 `pop`，而 `read_write` 不派发、队列里有消息也照样阻塞在 poll 上——`Response` 若在
回复被读走后、那次读到 `EAGAIN` 之前到，就被收进队列，程序永远等（上一轮只看“读走了”，没人接时连跑 20 次挂 6 次）。(a) 让 `Response` 落在
它看过空套接字之后的另一轮读里；Qt 5 拿到句柄之后才加规则、之前到的 `Response` 丢掉，(b) 管住；人在选文件时两样早就成立，一点不耽误。
实测（Node，盒里的 Python 客户照 libdbus 的读法读：有输入后一直读到 `EAGAIN` 为一轮，处理者立刻答）：先加规则的 7 ms 到、不与回复同一轮；
隔 300 ms 才加规则的 304 ms（加了之后）到；不加规则的 503 ms。`portal-demo open` 没人接、立刻答各连跑 20 次：0 挂（改前会挂，
次数随机器忙闲而变：没人接时 20 次挂过 20 次，复核再量是 20 次挂 4 次，都停在 poll 上）。只 poll `POLLOUT`、从不读的客户也算“看过
空的套接字”（6 ms 就发）：对 libdbus 无害，那时回复已读走、套接字已空。

**上限**（总线的 `LIMITS`、portal 的 `PORTAL_LIMITS`；盒里任何程序都连得上，一律当不可信输入）：

| 上限 | 值 | 超过时 |
| --- | --- | --- |
| 一条消息（头与正文） | 1 MiB | 断开那个连接 |
| 连接数 | 128 | 新连接直接关掉（日志） |
| SASL 一行 / `BEGIN` 前的命令 | 1024 字节 / 16 条 | 断开 |
| 每个连接的匹配规则 / 全总线合计 | 512 条 / 2048 条 | `LimitsExceeded` |
| 一条规则 / 它的 argN | 1024 字符 / 8 个 | `MatchRuleInvalid` |
| 每个连接占的知名名字 | 64 | `LimitsExceeded` |
| 每个连接在等回复的调用 | 128 | `LimitsExceeded` |
| 总线替一个连接攒着的字节：发给它还没读走的，加它发了一半的那条消息的缓冲 | 2 MiB（消息上限的两倍） | 断开它（日志），别的连接照常 |
| 全总线攒着的字节（同上） | 32 MiB | 先断开攒得最多的那条（日志） |
| 签名 / 数组 / 容器嵌套 | 255 字符 / 64 MiB / 数组 32、结构 32、合计 64 | 断开 |
| 选择请求（在等的，与已了结、`Response` 还压着没发的）：每个连接 / 全部 | 8 / 64 | `LimitsExceeded` |
| 筛选器 / 每个筛选器的模式、类型（各） / 一个模式或类型 | 256 / 256 / 255 字节 | 多的、超长的丢掉；丢光了的筛选器整个丢掉 |
| 标题、按钮字、筛选器名、`app` | 1024 字节 | 截到上限（字符边界） |
| `currentName` / `currentFolder` | 255 / 4096 字节 | 当作没给 |
| 答案的路径 / 一条路径 | 4096 条 / 4096 字节 | 当取消（响应码 1），记日志 |
| 外壳的选择框（没有 `handler` 时）：同一发起窗口（没有窗口的按连接） / 全部 / 开框的令牌桶 | 1 / 8 / 深 8、每 500 ms 回 1 | 立即答 2，日志每秒至多一行（带个数） |
| `SaveFiles` 的 `files` / 一个名字 | 4096 / 4096 字节 | `InvalidArgs`（存不下的文件不能丢） |

收到的字节并进一块按倍数长的缓冲（`Bytes`），取空后回到 4 KiB：逐字节发来的 200 000 字节占约 256 KiB。规则合计上限 2048、每条至多 8 个
argN、一次广播只拆一次签名、没有规则带 argN 时不解正文：2048 条各带 8 个 argN 的规则下广播一条信号约 0.5 ms（评审时 127 个连接各 512 条规则
是 87 ms）；1 MiB 的 `aay`（全是空数组）转发一次约 4 ms（评审时 152 ms、临时 55 MB）。

坏的输入照规范逐项查：首字节不是 NUL、SASL 行不是 ASCII、对齐的填充不是 0、字符串没有结尾的 NUL 或中间有 NUL、不是 UTF-8、布尔不是 0 或 1、
对象路径与签名与各种名字不合法、头字段的类型不对或重复、缺了这种消息必需的头字段、序号为 0、头里说带描述符（`UNIX_FDS`）或连接上来了描述符、
`h` 类型（没有描述符可指）、第一条消息不是 `Hello`：都断开那一个连接、写一行内核日志（`bus: process N (:1.M): … : its connection is closed`），
不抛到内核、不拖住别的连接；总线自己的异常也只断开那个连接。不认得的消息类型照规范忽略。

**断开时放掉什么**：总线断开一条连接，它攒着的（没读走的、发了一半的）不再计数，名字、规则、在等与压着的请求一并清掉；内核里这条连接上正挂着的
发送立刻以 `EPIPE` 结束、没排进去的数据当场放掉（主机关自己那一头走 `closeFromHost()` 自己的路），主机那一头的接收缓冲（256 KiB）与它没读的一并放掉；
程序那一侧已收到的照样可读，到它关掉或退出时放：每条至多是它自己的接收缓冲 256 KiB（Linux 也替不读的程序攒着）。127 条不读的连接各被塞
7 MiB、被断开后程序攥着不关：每轮多 33 MB（改前 66 MB）；程序关掉再连 4 轮不累积。盒里的套接字照 Linux（另一个线程的发送正等着时）：本端 `shutdown(SHUT_WR)`，它以 `EPIPE` 结束，unix 流式不发 `SIGPIPE`、TCP 发；另一个
线程 `close(fd)` 不结束它，它接着等，对端读了照样发完，写的一侧等最后一个挂着的发送完了（或对端关了）才关：对端读到全部字节之后才是 EOF，发送返回全长（套接字热路径与改前在波动范围内：64 B 56 → 58、64 KiB 2310 → 2514 MB/s）。原来就有的出入：unix 流式对端 close，Linux 得 `ECONNRESET`，盒里 `EPIPE`＋`SIGPIPE`；
对端 `SHUT_RD`，Linux 得 `EPIPE` 不发 `SIGPIPE`，盒里发；TCP 回环对端 close 或 `SHUT_RD`，Linux 得 `ECONNRESET` 或一直等，盒里返回已写的字节数。缩小的复现：16 条不读的连接被塞满、断开的 10 条上没有一条发送还挂着（改前一直挂到程序退出）；
16 条连接各发 3000 次 `OpenFile` 不读：GC 后内核堆多 2 MB（改前多 128 MB），一对 `AddMatch`＋`RemoveMatch` 1.3 ms（改前 3.1 ms）。

**已知的、以后做**：一个程序开 8 条连接占满 portal 的 64 个名额；盒里的程序给别人的请求路径发单播的假 `Response`；抢占没保留的名字（如
`org.freedesktop.portal.Documents`）；`fileAnswer` 留在 `FRAME_DISPLAY_OPS` 里（frame 模式下嵌入方的 `handler` 要用）；答案里表达不了不是 UTF-8 的
文件名。这些是盒里的程序彼此之间的事，不越出盒子。每个调用都有答复：被调方的、总线的错误，或被调方离开时的
`NoReply`；`NO_REPLY_EXPECTED` 的不答。

**测试**：单元 `tests/unit/session-bus.test.ts`（自带的连接，`dbus-peer.ts`）：编解码的两种字节序与全部类型、对齐、签名的界限、逐条构造的坏的正文
与坏的头、匹配规则的每个键与引号、SASL 四种客户的开场与乱说、8 种断开（各自的日志，别的连接照常）、名字的得失、总线的每个方法、只许答发过的
调用与 `NoReply`、连接与规则与名字与在等回复的上限、不读的连接被断开、全总线未读的合计与先断谁、逐字节发来的消息、规则合计与 argN 与广播的耗时、
转发不解正文、`GetConnectionUnixUser`、`display.js` 的包里没有总线的代码（与体积上限）；portal 的无头与没人接、问与答（选项原样、URI 的编码、筛选器）、保存与文件夹与
`SaveFiles`、取消与 8 种不成样的答案、`Close` 与发起者离开与页面断开（先答 2 再放名字）、`version` 与 `Introspect`、选项的检查与收拢（丢光的筛选器）、超了的答案、`Response` 的三种时机与每次发前再等一次 (a)、请求上限算上压着的 `Response`、
规则来时不走一遍别人的、发了一半的消息计入合计，外壳的选择框来答（见 desktop.md“选择框”）。`tests/unit/unix-socket.test.ts`：等着的发送在对端关、主机关、unix 与 TCP 停写时（`SIGPIPE` 各照 Linux）
得 `EPIPE`，另一个线程关描述符时接着等，读的一方“看过空的”何时成立。
`tests/unit/display.test.ts`：套接字与环境变量、只在接页面时占名字、发起者的窗口（最近得到键盘的、父进程的、都没有时的程序名）。集成
`tests/integration/session-bus.test.ts`（Node 宿主，嵌入方一侧照内核服务的调用）：一个自己说协议的 Python 客户（`session-bus-cases.ts`）走通
打开、筛选器、多选、文件夹、保存、取消、不成样的答案、`Close`、页面断开、没接页面（2 ms 内 `ServiceUnknown`）、没人接（约 20 ms 得 2）、坏的输入
（三个连接被断，另一个照常，对端 uid）、`Response` 的三种时机（客户照 libdbus 的读法，`Response` 不与回复同一轮）、16 条不读的连接（缩小了的上限下排队合计不过线、
写的人照常、被断开的连接上没有发送还挂着）；`H5BOX_PORTAL_DEMO` 给了时 `portal-demo open` 没人接、立刻答各连跑 20 次不挂（挂了报出它停在哪个调用）；另一个盒子里：
显示、页面、`handler` 都不触发载入，第一次载入失败关掉连接、下一条再试、之后只载入一次，先接页面与 `handler` 后连接的第一个客户照样问得到；**不是自家实现的客户**：调研的 `portal-demo`（rfd 0.17.2 经 libdbus、zbus 5.19.0，WALI 编的，不入库：
`H5BOX_PORTAL_DEMO` 给路径，否则认 `demo/apps/portal-demo.wasm`，没有就跳过并写明原因，下次重编程序包时放进包里），无头、没人接、八个命令、
页面断开逐条与调研的结果相同。浏览器 `tests/e2e/steps/89-display-portal.mjs`（页面与 frame）：没有 `handler` 时 Python 客户马上得 2；
`onFileAsk` 答一条路径，客户拿到它的 URI；`display.bus.js` 只在客户连上时取一次（`89-display.mjs`：没有客户连总线时不取）。

## 支持的协议

| 全局 | 版本 | 做了什么 |
| --- | --- | --- |
| `wl_compositor`、`wl_region` | 4、1 | `create_surface`、`create_region`；`add`、`subtract`（输入区域，见“子表面与光标”） |
| `wl_surface` | 4 | `attach`、`commit`、`frame`、`set_buffer_scale`（< 1 是 `invalid_scale`）、`set_input_region`；`damage`、`damage_buffer` 在页面上表示有新内容（整块上传），截图总是读整块缓冲 |
| `wl_subcompositor`、`wl_subsurface` | 1 | `get_subsurface`、`set_position`、`place_above`、`place_below`、`set_sync`、`set_desync`（`bad_surface`、`bad_parent`），见“子表面与光标” |
| `wl_shm`、`wl_shm_pool`、`wl_buffer` | 1 | ARGB8888（预乘透明度）与 XRGB8888；池子可以变大、不能变小（`invalid_stride`） |
| `wl_seat`、`wl_pointer`、`wl_keyboard` | 5 | 指针与键盘（能力 3）；`set_cursor`：客户的光标图与热点（页面上是 CSS 的光标）；键盘：XKB 键表、`modifiers`、`repeat_info`（见“键盘”） |
| `wl_output` | 3 | `geometry`（按 96 DPI 算毫米）、`mode`（刷新率 = `frameRate` × 1000 mHz，页面上 60 Hz）、`scale`、`done`，输出变了（接上、取下、容器或缩放变了）重发一遍；映射时对窗口的表面发 `enter` |
| `xdg_wm_base`、`xdg_surface`、`xdg_toplevel` | 3 | configure 往返（大小与 `maximized`、`fullscreen`、`resizing`、`activated`）、`set_title`、`set_app_id`、`set_window_geometry`、`close` 事件；`set_min_size`、`set_max_size`（`invalid_size`）、`set_maximized` 与 `unset_`、`set_fullscreen` 与 `unset_`、`set_minimized`、`move`、`resize`（`invalid_resize_edge`），见“窗口管理”；第 2 版起的 `tiled_left`、`tiled_right`、`tiled_top`、`tiled_bottom` 只在贴边时发 |
| `xdg_positioner`、`xdg_popup` | 3 | `create_positioner` 的各条规则（`invalid_input`）、`get_popup`、`grab`、`reposition` → `repositioned`、`set_reactive`、`popup_done`，见“弹出窗口” |
| `wp_viewporter`、`wp_viewport` | 1 | `set_source`、`set_destination`，五种错误，见“分数缩放” |
| `wp_fractional_scale_manager_v1`、`wp_fractional_scale_v1` | 1 | `preferred_scale`（`fractional_scale_exists`），见“分数缩放” |
| `wl_data_device_manager`、`wl_data_device`、`wl_data_source`、`wl_data_offer` | 3 | 选区（剪贴板）：`set_selection`、`offer`、`receive` → `send`、`cancelled`，见“剪贴板”；从盒外拖入与从盒内外壳拖到程序窗口：`enter`、`motion`、`leave`、`drop`，offer 的 `source_actions`（仅 COPY）、`action`，`accept`、`set_actions`（`invalid_action_mask`、`invalid_action`）、`receive`、`finish`（`invalid_finish`），见“拖放”；程序自己的拖放不做（`start_drag` 的源立刻 `cancelled`） |
| `ext_data_control_manager_v1`、`ext_data_control_device_v1`、`ext_data_control_source_v1`、`ext_data_control_offer_v1` | 1 | 与普通数据设备共用选区。支持 `set_selection`、`offer`、`receive` → `send`、`cancelled`，错误 `used_source`、`invalid_offer`。无主选区，见“剪贴板”。 |
| `zxdg_decoration_manager_v1`、`zxdg_toplevel_decoration_v1` | 1 | `set_mode`、`unset_mode` → `configure`（默认服务端画框），见“窗口管理” |
| `wp_cursor_shape_manager_v1`、`wp_cursor_shape_device_v1` | 1 | `get_pointer`、`set_shape`（34 个形状，`invalid_shape`），见“子表面与光标” |
| `h5box_gpu_v1`、`h5box_gpu_surface_v1`（自己的） | 1 | `get_surface`（`surface_exists`、`no_gpu`）、`create_buffer`（`invalid_size`），只在有 GPU Worker 的宿主（页面）上通告，见“OpenGL ES 的窗口” |
| `zwp_relative_pointer_manager_v1`、`zwp_relative_pointer_v1` | 1 | `get_relative_pointer`、`relative_motion`，见“指针锁、全屏与键盘锁” |
| `zwp_pointer_constraints_v1`、`zwp_locked_pointer_v1`、`zwp_confined_pointer_v1` | 1 | `lock_pointer` → `locked`、`unlocked`（oneshot、persistent），`set_region`；`confine_pointer` 建得成、永不生效；`already_constrained`，见“指针锁、全屏与键盘锁” |
| `zwp_idle_inhibit_manager_v1`、`zwp_idle_inhibitor_v1` | 1 | `create_inhibitor`、`destroy`：显示着的窗口有抑制器时 `WindowInfo.inhibitsIdle`，页面上要 Wake Lock，见“常亮” |
| `zwp_text_input_manager_v3`、`zwp_text_input_v3` | 1 | `enter`、`leave` 随键盘；`enable`、`disable`、`commit`（一个座位启用一个），`set_content_type`、`set_cursor_rectangle` 用，`set_surrounding_text`、`set_text_change_cause` 收下不用；`preedit_string`、`commit_string`、`done`，不发 `delete_surrounding_text`，见“输入法” |

**接受但不起作用的请求**：`wl_surface` 的 `set_opaque_region`、`set_buffer_transform`（0–7 之外是 `invalid_transform`，之内照常
显示不旋转）、`attach` 的偏移（光标表面的除外：它挪热点）；`wp_cursor_shape_manager_v1.get_tablet_tool_v2`；`xdg_toplevel` 的 `set_parent`、
`show_window_menu`；`set_fullscreen` 指定的输出（只有一个）；`xdg_positioner` 的 `set_parent_size`、`set_parent_configure`；
选区 offer 上的 `wl_data_offer.accept`。`xdg_wm_base.ping` 只在 `input()` 带 `sync` 时发，`pong` 用来判断程序读到了这批输入。

**不做的，客户用到时**：

| 什么 | 怎样 |
| --- | --- |
| 触摸（`wl_seat.get_touch`） | 能力里没有触摸；仍要就 `wl_seat.error.missing_capability` |
| 主选区（中键粘贴）、`xdg_activation_v1`、`xdg-toplevel-icon`、`wp_presentation`、旧版的输入法协议（`zwp_text_input_v1`/`v2`、`zwp_input_method_v2`） | 不通告：客户在注册表里找不到，按它自己的退路走（多数 SDL/GTK 程序照样能开；foot 的见“foot：终端”） |
| 程序自己的拖放（`wl_data_device.start_drag`：盒里程序之间、从盒里拖到系统），选区 offer 上的 `finish`、`set_actions` | 源立刻 `cancelled`；选区 offer 上的两个请求是协议错误（`invalid_finish`、`invalid_offer`） |
| 其他像素格式 | 只通告两种；用别的建缓冲是 `wl_shm.error.invalid_format` |

协议的接口表在 `src/display/protocol.ts`：照 Wayland 1.24.0 的 `wayland.xml`、wayland-protocols 1.45 的 `xdg-shell.xml`、
`unstable/xdg-decoration/xdg-decoration-unstable-v1.xml`、`staging/cursor-shape/cursor-shape-v1.xml`、`stable/viewporter/viewporter.xml`、
`staging/fractional-scale/fractional-scale-v1.xml`、`unstable/relative-pointer/relative-pointer-unstable-v1.xml`、
`unstable/pointer-constraints/pointer-constraints-unstable-v1.xml`、`unstable/text-input/text-input-unstable-v3.xml` 与
`unstable/idle-inhibit/idle-inhibit-unstable-v1.xml` 手写，只含用到的接口与上表的版本，保留十份文件的版权与许可声明：除
`text-input-unstable-v3.xml` 的九份是 MIT（`idle-inhibit-unstable-v1.xml` 是 Samsung Electronics 2015 的），`text-input-unstable-v3.xml` 是它自己的那段（“Permission to use, copy, modify, distribute,
and sell…”，HPND-sell-variant 式，宽松），一并照录在 `protocol.ts` 开头。
`h5box_gpu_v1` 是自己的，协议文件在 `tools/toolchain/gles/h5box-gpu-v1.xml`（Apache-2.0 OR MIT，libEGL 用 wayland-scanner 从它生成代码）。

## 真实的客户端

第 2 步起，真实的客户端库在 box 里连得上。怎样编见 [toolchain.md](toolchain.md) 的“Wayland 客户端栈”（`tools/toolchain/build-wayland.sh`，
镜像 `h5box-toolchain:g2`）：libwayland-client 1.24.0（MIT）、libxkbcommon 1.13.2（MIT 与几种 X11 式的许可）、SDL3 3.4.20（Zlib）编成静态库，程序把它们静态
链进去，经 prepare-wasm 放进 `demo/apps/`（程序包 `apps-g2.tgz`；第 3 步之二加了下表的选项与按键，重编进 `apps-g4.tgz`；一期收尾给
`sdl3-demo` 加了菜单、工具提示与 `--hidpi`，进 `apps-g6.tgz`；浏览器能力第四批给它加了拖放、PNG 粘贴与 F3，进 `apps-g11.tgz`，见“数字”）。两个程序
进了回归：

| 程序 | 是什么 | 用到的 |
| --- | --- | --- |
| `wl-client` | `tools/toolchain/wayland/wl-client.c`：只用 libwayland-client 的测试客户端，与集成测试里的 Python 客户端做同样的事（同样的参数与输出），另打印键表、`repeat_info`、`modifiers`；`--resize` 按 configure 的大小重画，`--maximize` 映射后要最大化，`--copy TEXT`、`--paste` 经剪贴板写、读，`--text-input` 收输入法的组字与提交（见“输入法”） | `wl_compositor` 4、`wl_shm` 1、`wl_seat` 5、`wl_output` 3、`xdg_wm_base` 1、`wl_data_device_manager` 3、`zwp_text_input_manager_v3` 1；`--bad` 时请求缓冲缩放 0，收到 `invalid_scale` 后照 libwayland 的样子报出来 |
| `sdl3-demo` | `tools/toolchain/wayland/sdl3-demo.c`：SDL3 的可缩放窗口，SDL 的软件渲染器画四个色块（每个大小重画），把鼠标、键、文本、最大化与还原、剪贴板的事件打印出来；F2 最大化或还原，Ctrl+C、Ctrl+V 写、读剪贴板；右键在按下处开一个三项的菜单、指针停 0.5 秒出工具提示（`SDL_CreatePopupWindow`）；`--hidpi` 按显示的缩放画（`SDL_WINDOW_HIGH_PIXEL_DENSITY`）；拖到窗口上的文件与文字打印成 `drop …`（文件读一遍，报大小与 CRC-32），Ctrl+V 先读 `image/png`（`paste image/png 大小 CRC-32`），F3 在 `SDL_EnableScreenSaver`/`SDL_DisableScreenSaver` 之间切换（见“拖放”“常亮”） | SDL 的 Wayland 驱动、软件渲染器（经补上的 `wl_shm` 帧缓冲）、libxkbcommon 翻键码与文本、xdg-decoration 与剪贴板（带类型）、拖放、`xdg_popup`、分数缩放、空闲抑制 |

- **怎样连**：`enable()` 之后由嵌入方起的进程环境里有 `XDG_RUNTIME_DIR` 与 `WAYLAND_DISPLAY`，`wl_display_connect(NULL)` 照常找到套接字；
  SDL 只编了 Wayland 一个视频驱动（与 dummy），不用设 `SDL_VIDEO_DRIVER`。
- **合成器不用补接口**：SDL3 按我们通告的版本绑定全局（它要的更高版本都取两者的小者），没找到的全局都有退路。第 2 步时 `WAYLAND_DEBUG=1` 下它发的
  请求是：注册表与 `sync`、`create_surface`、`create_region` 与 `wl_region.add`、`set_opaque_region`、`attach`、`damage_buffer`、`frame`、
  `commit`；`wl_shm.create_pool`、`wl_shm_pool.resize`（libwayland-cursor 把池子加大）、`create_buffer`；`xdg_surface` 与 `xdg_toplevel`、
  `set_title`、`set_app_id`、`set_parent`（空）、`set_min_size`、`set_max_size`、`ack_configure`；`get_pointer`、`get_keyboard`、
  `wl_pointer.set_cursor`（光标表面上是 libwayland-cursor 内置的箭头，找不到光标主题时它用自带的那套）；退出时各个 `destroy` 与 `release`。
  都在上面两张表里。第 3 步之二通告了 `zxdg_decoration_manager_v1` 与 `wl_data_device_manager` 之后，SDL3 绑定七个全局，缩放、最大化、
  复制粘贴时多发的是：`zxdg_decoration_manager_v1.get_toplevel_decoration` 与 `set_mode`（要服务端画框）、`xdg_surface.set_window_geometry`、
  `xdg_toplevel.set_maximized`、`wl_data_device_manager.get_data_device`、`create_data_source`、`wl_data_source.offer`、`set_selection`、
  `wl_data_offer.receive` 与 `destroy`；没有协议错误，没有缺的接口（它的客户端框只在有 libdecor 时画，所以不用 `move`、`resize`）。
  一期收尾之后它绑定十个全局：多了 `wp_cursor_shape_manager_v1`（光标用形状）、`wp_viewporter` 与 `wp_fractional_scale_manager_v1`（每个
  窗口与弹出一个 viewport、一个分数缩放对象；不带 `SDL_WINDOW_HIGH_PIXEL_DENSITY` 时 destination 是窗口的大小、按 1 倍画），`xdg_wm_base`
  绑第 3 版，弹出用 `create_positioner`、`get_popup`（不 `grab`，见“弹出窗口”）。它找而我们不通告的：`zwp_primary_selection_device_manager_v1`、
  `xdg_activation_v1`、`wp_fifo_manager_v1` 等；`zwp_idle_inhibit_manager_v1` 自浏览器能力第四批起通告，SDL 默认给每个窗口建抑制器（见“常亮”）；`zwp_text_input_manager_v3` 自浏览器能力第二批起通告，
  `sdl3-demo` 调了 `SDL_StartTextInput`，拿到键盘就启用（输入法提交的文字成 `SDL_EVENT_TEXT_INPUT`，按键出的字照旧由 libxkbcommon 翻，见“输入法”）；`zwp_relative_pointer_manager_v1`、`zwp_pointer_constraints_v1` 自浏览器能力第一批起通告（SDL 在相对鼠标模式下才用，示例不用；
  它的集成测试与浏览器步骤照旧过）。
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

## foot：终端

第 2 步之余。foot 1.28.0（MIT），只讲 Wayland 的终端；怎样编、带哪些库与它们的许可见 [toolchain.md](toolchain.md)“foot”。

**怎样用**：不在演示镜像里，也不在 mkrootfs“程序包里每个文件”的镜像里（`NAMED_ONLY`，`tools/mkrootfs.mjs`），`--programs` 点名时
才进，连同它要的 `foot-data.tar.gz`（解在 `/`）：

```sh
node tools/mkrootfs.mjs out/foot.h5img --apps demo/apps --programs busybox,bash,vim,foot
```

```ts
await box.display.enable();
await box.display.attach(el);
box.run('/usr/bin/foot', ['bash']);   // 不给命令时跑 $SHELL（没有就是 passwd 里的）；foot vim 文件这样跑别的程序
```

窗口 80×24 格，DejaVu Sans Mono 11 磅（缩放 1 时一格 9×18 像素，窗口 720×432）；缩放 2 时 foot 交 2 倍的缓冲（1440×840），1.5 时按
1.5 画（一格 13×27 像素，缓冲 1040×648，viewport 说 693×432 个单位，见“分数缩放”），字都不由浏览器缩放。

**数据包里的文件**（`foot-data.tar.gz`，410,229 字节，解开 693,122 字节，apps-g10 起；之前 410,083、692,866，只差 `fonts.conf`；怎样做的见 toolchain.md）：

| 路径 | 是什么 |
| --- | --- |
| `/usr/share/fonts/dejavu/` | DejaVu Sans Mono 2.35 的常规、粗体（340,240、331,536 字节）与 `LICENSE`：取自程序包里 matplotlib 的 wheel，与 DejaVu 的发布包逐字节相同。斜体不带，由 fontconfig 把正体斜切 |
| `/etc/fonts/fonts.conf` | 字体目录（`/usr/share/fonts`、`/usr/local/share/fonts`、`~/.local/share/fonts`）、缓存目录，`monospace`、`sans-serif`、`serif` 都是 DejaVu Sans Mono，灰度抗锯齿、轻微 hinting；最后读 `/etc/fonts/conf.d`（有的话），字体层在那里加自己的目录与回落 |
| `/var/cache/fontconfig/` | `/usr/share/fonts` 与它下面 `dejavu/` 的缓存（128 与 4,832 字节），按目录日期 `IMAGE_EPOCH`（2000-01-01，默认镜像的时间，[images.md](images.md)“可复现”）做的：默认的镜像里 foot 起动时不读字体目录、不写缓存（集成测试核对）。镜像的日期不是它时缓存对不上，fontconfig 重读这两个字体、写新的缓存，本机量过起动用时的差别在噪声以内，mkrootfs 不为它特殊处理 |
| `/usr/share/terminfo/f/foot`、`foot-direct` | foot 自己的 terminfo |
| `/etc/xdg/foot/foot.ini` | 只写与 foot 默认不同的（有 `~/.config/foot/foot.ini` 时读它）：`font=monospace:size=11`、`initial-window-size-chars=80x24`、`pad=6x6`（文字四周留 6 像素；点最后一行下面那一条——窗口不是整行高时 pad 加剩下的半行——foot 当作选区、抬起时把它放上剪贴板（WAYLAND_DEBUG 里是 foot 自己的 `wl_data_source` 与 `set_selection`），随后的粘贴得到的是它的选区；这是 foot 的行为，没有 pad 时点那一条同样，点在行里不会，提示符不贴窗口边；窗口是 80×24 个格子再加两倍的边：宽 `80 × 格宽 + 12`，量格子的测试用 `tests/foot-pad.mjs`，它读 `foot.ini`）、`workers=0`、`selection-target=clipboard`，复制另认 Ctrl+Insert、粘贴另认 Shift+Insert，`primary-paste=none` |

**取舍**：

- **TERM=foot**（foot 的默认），不用 `xterm-256color`：foot 的 terminfo 说的就是它真有的能力（真彩色、括号粘贴、同步更新等），
  `xterm-256color` 会让程序用到 foot 没有的或少用它有的。盒里 `tput colors` 是 256，`ls --color`、vim、bash 的行编辑照常。
- **渲染不起线程**（`workers=0`）：foot 默认按 CPU 数起渲染线程，box 里每个都是一个 Worker。Node 里量（本机 4 核，cat 1 MB 时 foot
  自己的渲染计时）：0 个时每帧渲染中位 5.7 ms，4 个时 3.4 ms，但起动多约 100 ms、多 4 个线程；页面一帧 16.7 ms，5.7 ms 够用。
- **只带常规与粗体**、不带 HarfBuzz 与 utf8proc（toolchain.md 有量的数）；**选中即进剪贴板**：没有主选区。
- **Ctrl+Insert、Shift+Insert**：浏览器可能把 Ctrl+Shift+C 留给开发者工具（Chromium 有开发者工具时是“选取元素”；无头里没法核对），
  Ctrl+Insert 没有浏览器占；Shift+Insert 粘贴剪贴板。

**能做的**（集成测试无头核对一遍，浏览器步骤在页面与 frame 里用真的键鼠再核对）：bash 里打字跑命令，`ls --color` 的颜色，vim 全屏
编辑、存盘；拖窗口框的角或 `update()` 改大小，foot 按整格取大小、`TIOCSWINSZ`，shell 收到 SIGWINCH、`stty size` 是新的行列（foot 等
大小停住 100 ms 才告诉 shell，`resize-delay-ms`）。shell 还在跑命令时改的，SIGWINCH 给那个命令的进程组；刚回到提示符、readline
还没装上它的处理函数时到的，bash 的 WINCH trap 要等下一个键才跑：两样都与原生 Linux 的 bash 5.2 一样（拖慢 `rt_sigaction` 核对过），只是
负载下这两段在这里长到几十毫秒，所以集成测试等 shell 停在 `poll`（readline 等输入）再改大小；滚轮翻回滚再回底；鼠标选中即进盒里的剪贴板，页面上同时进系统剪贴板，Ctrl+Shift+C、
Ctrl+Insert 再放一次，Ctrl+Shift+V、Shift+Insert 粘贴系统剪贴板的文本（见“剪贴板”）；光标在网格上是 `text`；关窗（框上的关闭或
`close()`）时 foot 退出、关掉 pty 的主端，内核挂断终端，shell 收到 SIGHUP（与 SIGCONT）。交互的 bash 这时读到 EOF 先退出、不跑它的
HUP trap——原生 Linux 上同样（用同样的步骤核对过），所以测试里等 SIGHUP 的是 `exec sh -c 'trap … HUP; …'`。

**做不到的、退路**（foot 起动时在 stderr 报的几行 warn 就是前四条）：

- 组合键（死键）：盒里没有 `/usr/share/X11/locale` 的组合键表（同 SDL3，见“真实的客户端”）。
- 主选区（中键粘贴）：合成器没有 `zwp_primary_selection_device_manager_v1`；中键不粘贴。
- `bell.urgent`：没有 `xdg_activation_v1`，foot 改为把窗口的边染红（这个选项默认不开）。
- 没有 `xdg-toplevel-icon`，不影响。
- 分数缩放下起动多一次载入字体：foot 先按 `wl_output.scale`（缩放四舍五入，1.5 时是 2）载入字体，处理到 `preferred_scale` 后按 1.5 再载一遍
  （`WAYLAND_DEBUG` 的时刻看出来的，没读 foot 的源码核对）；Node 里起 foot 到窗口映射，缩放 1、2 是 418–494 ms，1.5 是 640–753 ms。
- 中日韩文字：输入法自浏览器能力第二批起打开（见“输入法”）；字体要另挂 CJK 字体层（[images.md](images.md)“字体”），没挂时提交的文字照样
  进 shell、只是画不出字（格子空着）。韩文的字形 Noto Sans SC 里没有。
- 页面上 foot 有时报 “compositor is not releasing buffers immediately”：页面上要等画师画完才放回缓冲（“页面上的屏幕”），foot 因此多开
  一块；帧率见“数字”。
- 浏览器拦下的组合键到不了 foot：Chromium、Firefox 的 Ctrl+W（bash 里删前一个词、vim 的窗口命令）、Ctrl+N、Ctrl+T 等（见“页面上的屏幕”的
  输入；没有实测，无头浏览器不执行它们）。
- 没试：foot 的链接模式（要 `xdg-open`，盒里没有）、`footclient`/服务模式（没编）。

**内核**：没撞到缺口，没加 kcall。跟踪（`boot({ trace: true })`）里起动、打字、vim、`tput`、cat、改大小、复制粘贴、滚动、关窗，失败的
调用只有预期的：找用户配置与组合键表的 `ENOENT`、对不是终端的描述符 `ioctl` 得 `ENOTTY`、把信号复位成默认时对 SIGKILL 与 SIGSTOP 的
`sigaction` 得 `EINVAL`、会话首进程 `setpgid` 得 `EPERM`，都同 Linux；内核日志没有 “unimplemented”（集成测试核对没有警告）。
foot 用到的都已有：`memfd_create`（带 `MFD_NOEXEC_SEAL`）与封印、共享映射的缓冲池、pty（`posix_openpt` 一套）、fork 加 execve 起
shell、`TIOCSWINSZ`、pty 挂断时的 SIGHUP 与 SIGCONT。foot 在 64 位上靠 `fallocate` 打洞把滚动做成移动缓冲的偏移，32 位上不这样做，
所以没用到。

## LVGL：小部件演示

一期收尾（原是第 2 步的）。LVGL 9.6.0（MIT，最新稳定版）的小部件演示（`lv_demo_widgets`），用 LVGL 自带的 Wayland 驱动（`wl_shm` 缓冲、
xdg-shell 窗口、libxkbcommon 的键盘、指针与滚轮），软件渲染；程序是 `tools/toolchain/lvgl/lvgl-demo.c`，怎样编、配置与补丁见
[toolchain.md](toolchain.md)“LVGL”。同 foot，只在 mkrootfs 点名时进镜像（`NAMED_ONLY`）：

```sh
node tools/mkrootfs.mjs out/lvgl.h5img --apps demo/apps --programs busybox,lvgl-demo
```

```ts
box.run('/usr/bin/lvgl-demo', []);                 // 800×480 的窗口；lvgl-demo 宽 高 换大小；--slideshow 让它自己一页页滚（量帧率用）
```

- **能做的**（集成测试无头、浏览器步骤在页面与 frame 里用真的键鼠核对）：点页签换页，在页里按住拖着滚，点文本框后打字（LVGL 弹出它的
  屏幕键盘，实体键也打得进），滚轮让焦点在默认组里移到下一个部件（LVGL 把滚轮当编码器）并滚到它；关窗时退出 0。
- **选这个演示**：一个程序里就有点、拖、打字、焦点几种输入和图表、滚动、动画；别的演示（基准、音乐播放器等）没编，没比。
- **字体**：只带内置的位图字体 UNSCII 16（公有领域，块状的等宽字），图标（LVGL 的符号）显示成方块。LVGL 默认的 Montserrat 与符号的字形
  来自 Montserrat 与 Font Awesome 5 Free，是 SIL OFL 1.1（LVGL 的许可说明里没写），为了体积默认不带（toolchain.md“LVGL”）。起动时 LVGL 在
  stderr 报几行 Warn：演示要的 Montserrat 字号没开、改用默认字体，合成器没有 `zxdg_output_manager_v1`（只用来认输出的接口名），都不影响。
- **输入的时机**：LVGL 每 16 ms（`LV_DEF_REFR_PERIOD`）读一次指针与键盘的状态，按下与松开隔得比这近，它看不到这一下（测试里点击按住 60 ms）。
- **缩放**：LVGL 的 Wayland 驱动不用 `wp_viewporter` 与分数缩放，按 1 倍画，缩放大于 1 时由合成器与浏览器放大。
- **撞到的缺口**：只有 `shm_open`：LVGL 的驱动用它建缓冲的文件，盒里的 C 库按设计让它回 `ENOSYS`（进程之间不共享内存，[architecture.md](architecture.md)
  “进程之间”），给 LVGL 打了改用 `memfd_create` 的补丁。内核与合成器没有缺口，没加 kcall；内核日志里没有警告（集成测试核对）。

## OpenGL ES 的窗口

二期第 1 步（[gui.md](gui.md)“二期第 1 步”）：程序用 h5box 的 EGL 与 GLES 画的窗口，像素不经合成器。EGL 为 `wl_egl_window` 建窗口表面时
绑定 `h5box_gpu_v1`、`get_surface(新对象, wl_surface, key)`（key 是这个表面在进程的 GPU Worker 里的号），每个大小 `create_buffer` 一块
“代表 Worker 的帧”的 `wl_buffer`；每次 `eglSwapBuffers` 先让 Worker 把帧放上 canvas，再照常 `attach`、`damage_buffer`（表面是
`wl_compositor` 第 4 版以前的，如 GLFW 绑的第 3 版，发整个表面的 `damage`）、`frame`、`commit`。
合成器把它当一个普通的表面（映射、叠放、输入、帧回调、窗口管理都一样），只是不读它的像素：

- **页面上**：合成器请页面给这个表面建一块 canvas（`ToPage` 的 `gpu`），页面把它的 OffscreenCanvas 交回（`FromPage` 的 `canvas`），经内核
  交给那个进程的 GPU Worker（`GpuLink.canvas`），Worker 把上下文建在它上面、每帧直接画进去；canvas 照布局摆，与 `wl_shm` 的表面一样。
  内核留着转出去的 canvas，到这个进程 exec 或退出：Firefox 155 在转手的 Worker 放掉（回收）它之后不再显示 Worker 画的帧（二期第 2 步）。
  没接到页面（或取下来了）时告诉 Worker “没有 canvas”，它画进自己的。
- **截图**：GPU Worker 给每个交换过的窗口表面在显存里留住最后呈现的那一帧，静止或按需重画的窗口（空闲的 egui、被暂停的程序）
  也能当即截到，不等下一次交换，也不读程序可能正在重画的后缓冲。
  - **GLES**：交换时照旧把默认帧缓冲 blit 到 canvas，之后这一帧的颜色缓冲留给这个表面（`front`），它上一帧的那块挂回默认帧缓冲给
    下一帧画（`GlesContext.present`）：每帧仍只拷一次；交换后的内容不保留（EGL 只有 `EGL_BUFFER_DESTROYED`，也不宣称
    `EGL_EXT_buffer_age` 一类靠旧内容的扩展），下一帧开头是再前一帧的。每个交换过的窗口多一块颜色缓冲（1280×800 约 3.9 MiB；带 MSAA
    时按采样数占，4 倍约 15.6 MiB；软件渲染时在内存里）；`front` 改大小后作废、等
    新帧，表面或上下文销毁时释放。`screenshot()` 时 `front` 有效且与已提交的缓冲一样大，就临时建帧缓冲挂上它（多重采样的先解析）当即
    `readPixels`（RGBA，翻成从上到下；不透明的上下文 alpha 记 255）。不选“截图时促使重画”（Wayland 没有 expose，同尺寸的 configure 常被
    忽略，挡不住暂停的程序）与 `preserveDrawingBuffer: true`（`transferToImageBitmap` 那条路照样清空，几个表面共用上下文时互相覆盖），
    也不每帧读回或多拷一份（软件渲染下 1280×800 每帧多约 15 ms）。
  - **时限**（`src/kernel/gpu.ts` 的 `GpuSession.capture()`）：没交换过或刚改大小还没出新帧时，请 Worker 在下一次交换时读回那一帧：
    等下一帧是 1 s（`display.ts` 的 `CAPTURE_MS`），1 s 内没有这样一帧的窗口不画进去，内核日志里说一句；等到了帧（或命中留住的那帧），
    Worker 发 `capturing`（读回之前），内核改等读回至多 10 s（`CAPTURE_READBACK_MS`，同一次截图只延一次；超时也略去这个窗口，
    日志说 `was not read back within`）。WebGPU 的 `mapAsync` 要先排空队列里的帧，软件渲染下常过 1 s，所以读回不算在 1 s 里。
    几个这样的窗口同时等，一次截图最长约 11 s；进程退出或 exec（会话关闭）时在等的截图当即没有。不发 `capturing` 的 Worker 照旧只有 1 s。
- **错误**：一个表面只能 `get_surface` 一次（`surface_exists`），进程没有 GPU Worker 是 `no_gpu`，缓冲的边要在 1–8192 之间（`invalid_size`）。
  这个全局只在宿主有 GPU Worker 时通告（`DisplayHost.gpu`，浏览器里的内核）：Node 下没有，EGL 在那里本来也起不来。
- **真实程序**（二期第 2 步，程序包里，镜像点名才进）：`raylib-demo`（raylib 6.2 的 GLFW 平台、GLFW 的 Wayland 后端，640×360，方向键
  移球，点击把球放到那里并换色，空格换背景）与 `imgui-demo`（Dear ImGui 1.93.0 自己的 SDL3 + OpenGL3 示例，1280×800）。GLFW 不带
  `libdecor`，请合成器画框（xdg-decoration）；它起动时说找不到组合键表、平台不给窗口位置，都只是警告。raylib 每帧读一次键与按钮的
  状态，同一帧里按下又松开它看不到；ImGui 点过之后要先按方向键，空格才作用到导航到的那一项（它们自己的做法）。
- **WebGPU 的窗口**（三期第 1 步，[webgpu.md](webgpu.md)“表面”）：h5box 的 libwebgpu 为 `WGPUSurfaceSourceWaylandSurface` 走同一个
  `h5box_gpu_v1`：`get_surface` 的 key 带最高位（与 EGL 的表面号分开），每次 `wgpuSurfacePresent` 照样 attach、damage、commit，Fifo 等前一帧的
  帧回调。合成器、页面与内核这一侧没有改：canvas 照样经内核交给那个进程的 GPU Worker，它在上面取 `webgpu` 上下文；表面在两张离屏纹理之间轮换
  （`texture` 画下一帧、`presented` 留着上一帧，每帧零额外 GPU 拷贝；单帧静止只占一张、多帧至多两张，1280×800 多约 3.9 MiB 显存）。截图在已有匹配尺寸的
  `presented` 时立即 `copyTextureToBuffer` + `mapAsync` 读回，未呈现过或重配尺寸后才等下一次 present（两段时限同上）。

## 内核里的部分

三样通用的小能力（不带 Wayland 的字眼），加上把它们交给显示模块的一层（`src/kernel/display.ts`，模块拿到的窄接口在
`src/display/host.ts`：连接上的字节与描述符、读某个文件某一段在客户眼里的字节、建一个封好的只读文件；第 3 步之二加了管道与在
描述符上读写）：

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
- **借给别的线程读**（`DisplayHost.lend` 与 `Mm.hold`，第 3 步）：同一段字节交给页面的画师读，是那个进程内存上的视图；读完
  （`done()`）之前那块内存不回内存池（`retireMemory` 看 `Mm.held`），进程这期间退出也不会把它给下一个进程。读文件内容时给一份拷贝。
- **管道**（`DisplayHost.pipe`、`readSome`、`writeAll`，第 3 步之二，剪贴板用）：内核的普通管道（`pipe.ts`），写端经 `wl_data_source.send`
  交给程序；在描述符上读、写都先看 `poll()`、等 `pollQueues()`（`sleepOn` 带时限），不在 `read()`/`write()` 里睡，所以能超时；写按
  `PIPE_BUF` 一块（`POLLOUT` 时一块不会睡），读的一方走了（`POLLERR`、`EPIPE`）就停。程序给的描述符设了 `O_NONBLOCK` 也一样。没有新的
  kcall。

**按需载入**：显示模块编成单独的 `display.js`（IIFE，挂到 `self.h5boxDisplay`），放在 `process.worker.js` 旁边；内核在第一次
`enable()` 时经 `Platform.loadDisplay` 载入它：浏览器里是内核 Worker 的 `importScripts`（frame 模式下也从 frame 的源上取，CSP 的
`script-src 'self'` 允许），Node 下是动态 `import()`。三个核心脚本里只有上面的内核能力、加载这一层和 `box.display` 的 API。接到页面上的部分也按需：第一次 `attach()` 时页面（或 frame 的
文档）动态 `import()` 与 `h5box.js` 放在一起的 `screen.js`（ESM，frame 模式下从 frame 的源上取），它再起 `display.worker.js`（页面模式从
URL 起，嵌入页的 CSP 要像对 `kernel.worker.js` 一样放行；frame 模式下载后从 blob: 起）。


## 上限与安全

客户是不可信的：消息解析不了、对象号不存在或接口不对、新编号重复或在服务端的号段、违反某个接口的规则，都先发
`wl_display.error`，再断开**那一个**客户（关连接、销毁它的对象、放掉它的描述符）；内核与别的客户不受影响，合成器自己的异常也只
按 `implementation` 断开那个客户；断开时某个对象的收尾出错，其余的照样销毁、合成器照样知道它走了。单元测试用随机字节和逐条构造的坏消息核对这一点。

| 上限 | 值 | 超过时 |
| --- | --- | --- |
| 一条消息 | 4096 字节（libwayland 的默认） | `invalid_method`，断开 |
| 每个客户的对象 | 16384 | `no_memory`，断开 |
| 子表面嵌套（一条链上的表面，顶层的算一个；先建下面再挂上去的也算） | 64 | `no_memory`，断开 |
| 每个客户先到、还没被消息取走的描述符 | 64 | `no_memory`，断开 |
| 每个客户没读走的事件 | 4 MiB | 断开（写进日志） |
| 客户数 | 64 | 新连接直接关掉（写进日志） |
| 共享内存池 | 256 MiB | `wl_shm.error.invalid_fd` |
| 缓冲与输出的边长 | 8192 | 缓冲：`invalid_stride`；`enable()`：`EINVAL` |
| 客户画的光标的边长 | 256 | 不交给页面，换成默认的光标 |

- 合成器读客户内存只经内核核对过的映射记录，范围越界就当读不到（断开那个客户）；它拿到的是只读的视图，不往客户内存里写。
- 客户画的光标只在指针在它的表面上时显示，离开即回到默认的；它可以是任何图（假的箭头、文字）。页面上它是 `data:` 的图，不发请求；
  frame 的 CSP 为此多放行 `img-src 'self' data:`（frame 文档里只有 h5box 自己的脚本，盒里的东西进不了它的 DOM）。
- 套接字在 `/run/user/0/wayland-0`（目录 0700，属 root）：box 里的程序默认都是 root；以别的用户跑的程序连不上，要的话由嵌入方
  自己改权限。客户之间互相看不到：拿不到别人的缓冲、截不了图、发不了输入；截图与输入只来自嵌入方。
- 选区的信任边界是整个盒子。能连接该套接字的程序都能经 data-control 读写选区，包括人在页面上粘贴进来的文本。
  向系统剪贴板写文本仍要有键盘的进程、屏幕焦点和浏览器认可的手势。

## 与快照、审计、资源上限的关系

- **快照**：`/run` 本来就不进快照、回滚不动它（`snapshot.ts` 的 `VOLATILE_PATHS`），套接字节点因此在回滚后
  还在；显示的状态（窗口、焦点）不在快照里。回滚默认结束全部进程，客户随之断开、窗口消失，显示本身保持开着。
- **审计**：不记显示的事件；客户进程的启动、退出照常记（`exec`、`exit`），UNIX 套接字上的连接与输入注入不记。agent 的桌面工具调用由
  agent 层照别的工具记（`tool`/`tool-end`，[audit.md](audit.md)），合成器不另记。
- **资源上限**：客户的缓冲在它自己的线性内存里，计入它的内存；它建的 memfd 计入 box 的文件字节与节点。注意现在一块可写共享
  映射的 memfd 在内核里还有两份（文件本身，和映射写回时用来比较的副本，`mm.ts`），见“以后”。

## 测试

- 单元 `tests/unit/display.test.ts`（自带假的宿主）：线格式各类型的编解码与坏消息、协议表的操作码、注册表与绑定、映射与截图、
  12 种逐条构造的坏消息与 300 轮随机字节（每个客户要么照常、要么先收到 `wl_display.error` 再断开，别的客户照常，放掉的文件
  正好是收到的那些）、对象与描述符的上限、池外的缓冲、configure 之前的缓冲、截图时读不到的缓冲、预乘透明度的混合、缩放与按几何
  裁出窗口、输入的去向与顺序、帧回调的节拍、PNG 的 CRC 与内容；键盘：键表的结构与键码（`input()` 认得的键都在里面）、修饰键的状态机
  （与 libxkbcommon 对同一键表算出的逐条相同）、`keymap` 的文件与大小、`repeat_info`、带修饰键的事件顺序、不成对的按下与松开、第 3 版的
  键盘不收 `repeat_info`。
- 贴边与拖离还原（单元 `display.test.ts` 的 “tiled to half the work area” 一组，九条，每条都对着改之前的代码、并逐项把实现改坏看它败过）：
  拖到左、右（奇数宽多的一格在右、指针在输出外也算）、顶松开，`xdg_wm_base` 1 与 3 收到的状态，框没有边、客户的缩放不理；预览随指针进出
  贴边区出现、撤掉且内容对（8 个单位算、9 个不算，角上归左右，窗口被留在输出上不动时也撤），边上点一下不贴；拖离还原（贴着的、最大化的：
  比例、离顶的距离、客户提交前不动、提交后落在那时的指针下、没过 8 个单位松开什么都不变、松开时还没提交的按松开处落位、标题栏留在面板上方、
  拖离后没提交就贴到另一边时还原的大小仍是原来的）、全屏的不动；两次按下的转换、`update()` 进出、最小化再显示、客户的 `unset_maximized`、
  全屏进出、贴着时给的大小是还原用的；贴不上的（改不了大小、最小宽 202、最大宽 199、无头的拖动；`update()` 设贴边报 `EOPNOTSUPP`、无头时照设）；工作区变化（输出、取下、面板）；移动中销毁窗口、
  客户断开、拖离后没提交就销毁（预览撤掉、指针回到别的客户）；客户发起的 `move`；页面自己的窗口与选择框。agent 的 `tile_left`、`tile_right`
  在 `agent-desktop.test.ts`。拖离后客户没提交又拖、拖离时指针远在几何外（比例夹在 0–1）、拖动中客户把最小宽改大、
  `unset_maximized` 挪回工作区当即告诉页面，各一条；评审的随机序列压测（不入库）203 个种子各 3000 步都过。浏览器步骤见
  [desktop.md](desktop.md)“贴边与显示桌面”（`99-display-shell-snap.mjs`，页面自己的窗口贴边与拖离）。
- 窗口管理与剪贴板（第 3 步之二），单元：点击提到最上与 `activated`、`update` 的移动（页面上只换位置不重画）与各种错误、缩放经
  configure 与最小最大尺寸及其两种 `invalid_size`、客户提交后才换、客户发起的移动与缩放（指针归合成器、`resizing` 与松开后的一次、左上角
  缩放时右下不动、没按着时不理、`invalid_resize_edge`）、最大化与还原、全屏在正中、最小化与再激活、外壳尺寸下的窗口框（接上时让出标题栏、
  布局里的框、标题栏拖动、两次按下最大化到“输出减面板减标题栏”、角上的缩放、框上的指针不归表面）、新窗口的摆放（比工作区大的与占八成的
  直接最大化、还原成四分之三且整个在工作区里，中等的连开五个层叠并错开半格绕回，改不了大小的与最小尺寸放不进的放左上角，第一帧之前
  要了全屏或最大化的照旧且清单与 configure 一致，输出变小后还原仍在工作区里；浏览器步骤 `99-display-window-fit.mjs`
  用真的 WordCraft 在页面与 frame 里量窗口框与关闭按钮（frame 里按之前先等屏幕的文档收到指针：页面截图刚过时 Chromium 往跨源 iframe 送鼠标的命中数据还是旧的，按下会落到嵌入页面上），再开 `foot --fullscreen`（照旧全屏）、最大化后把视口缩到七成点还原（框在工作区里），`H5BOX_FIT_SHOTS=<目录>` 存三种视口的截图）、装饰的协商与三种错误、`watch` 的通知
  每次变化一次；剪贴板：两个客户之间复制粘贴（拿键盘之前收到选区）、新选区取消旧源、嵌入方读写与 1 MiB 的大文本、无选区与无文本类型、
  没键盘的客户的选区被取消、拖放的源被取消、`used_source`、`invalid_finish`、客户中途退出读不挂住且所有管道的端都放掉、写给不读的客户也
  放掉、页面上的复制消息与“粘贴先于随后的按键”、关掉剪贴板时两样都没有。假的宿主有自己的管道（每个发给客户的端是一个新的句柄，客户
  断开时关掉）。集成：Python 客户 `--resize`、`--copy`、`--copy-bytes`、`--paste`：`update()` 的移动、缩放（客户按新大小重画、像素在新
  位置）、最大化、最小化、还原与 `onWindows` 的每一步；剪贴板：嵌入方读程序复制的、另一程序粘贴、嵌入方写的给有键盘的程序、30 万字节
  双向；`wl-client`（`--maximize`、`--resize`、`--copy`、`--paste`）与 `sdl3-demo`（被 `update()` 缩放、F2、Ctrl+C、Ctrl+V），程序包里
  是旧版时带原因跳过。浏览器 `tests/e2e/steps/91-display-shell.mjs`（空的嵌入页）：Playwright 的真鼠标拖标题栏、拖角缩放、双击最大化、
  还原、最小化、键盘从面板还原、展台模式、关闭；`shell: false` 时只用 `update()` 与 `onWindows`；frame 里的外壳（Firefox 不拖）；
  页面与 frame 里真按键的复制粘贴（Ctrl+V 进盒、盒里按键复制后 textarea 的 Ctrl+V 得到它、`sdl3-demo` 的 Ctrl+C 与 Ctrl+V；Firefox 的
  frame 不测）；DPR 2 下标题栏与内容的交界；拖动与缩放 1280×800 的数字。`90-display-page.mjs` 改用 `shell: false`。
- 集成 `tests/integration/display.test.ts`：box 里的 Python 客户端（`display-cases.ts`，只用标准库：`socket` 的 AF_UNIX 与
  `send_fds`、`os.memfd_create`、`mmap`，自己讲线协议）连上、建窗口、应答 configure、画四个色块、提交；核对没 `enable` 时没有
  套接字、变量与监听，`windows()` 各字段，整个输出与单个窗口的像素，指针、按钮、滚轮、键盘事件按顺序到达，两个客户的层叠与点击后
  的焦点，坏客户只断开它自己，`close()` 后客户退出，客户被杀后窗口消失、套接字数与文件上限的计数回到原样，帧回调每秒 10 次，
  缩放为 2 的输出。同一个 box 里接着跑真实的客户端（`demo/apps` 里没有时登记带原因的跳过）：`wl-client` 的窗口与像素、键表经私有映射
  读到、`repeat_info`、指针与键盘事件连同 Shift、Caps Lock 引起的 `modifiers`、关窗；它违反协议时收到的错误；`sdl3-demo` 的第一帧与
  像素、鼠标、滚轮、键与文本（“a”“A”“!”）、关窗后退出；最后核对没有窗口、计数回到原样、内核日志里没有警告。
  `tests/integration/gaps.test.ts` 跑 `tests/programs/memfd.c`。
- 子表面、光标与 foot（第 2 步之余），单元 `display.test.ts`：子表面的显示与上下次序、同步（攒着的 commit 等父表面）与不同步、销毁、
  输入区域的命中、`bad_surface`、`bad_parent` 与子表面的 `bad_surface`、页面上每个表面一块 canvas 与按表面的绘制、客户的光标图（热点、
  `attach` 的偏移）、形状、隐藏、到了别的客户回到默认、`serial` 早于 `enter` 的不认而晚于它的认；改之前五条都败。`frame.test.ts` 核对 frame
  的 CSP 多了 `img-src 'self' data:`；`rootfs.test.ts` 核对默认的镜像里没有 foot、点名时带上数据包、缺数据包时报错（改之前败）。集成
  `display.test.ts` 的 foot 一组（程序包里没有 foot 或它的数据包时整组跳过并写明）：一个点名 busybox、bash、foot 的镜像里无头起 foot 跑 bash，
  窗口与提示符、不读字体目录不写缓存，经 `input()` 打命令、字画在对应的行，`update()` 改大小后的 `stty size` 与 SIGWINCH，`writeClipboard`
  的文本经 Ctrl+Shift+V、Shift+Insert 粘进 shell，鼠标选中的字由 `readClipboard` 读到，滚轮翻回滚再回底，关窗后 foot 退出、shell 收到
  SIGHUP，内核日志没有警告；Python 客户的 `--cursor` 设自己的光标图。浏览器 `tests/e2e/steps/92-display-foot.mjs`（一个点名 foot 的镜像，
  名字每轮不同，跑完即删）：页面与 frame 里用真的键鼠做上面那些（光标读屏幕元素计算后的 `cursor`：网格上 `text`，Python 客户的图是
  `data:` 的 `image-set`，frame 的 CSP 放行它；Ctrl+Shift+C、Ctrl+Insert 复制后 textarea 的 Ctrl+V 得到选中的字），DPR 2 下页面的设备
  像素与 `screenshot()` 逐像素相同，最后打印“数字”里的那些；Playwright 的 Firefox 不往跨源 frame 送输入、没有 DPR 2，那几步带原因跳过。
- 弹出窗口、分数缩放与 LVGL（一期收尾），单元 `display.test.ts`：定位器（anchor 与 gravity 的组合、offset、flip、slide、resize 及其组合、
  0×0 的锚点矩形）、弹出的显示与页面上的布局（父窗口元素里、不进 `windows()`）、grab 与 `popup_done` 的次序（最上面的先、外面那一下与
  松开不交出）、按住别的键时仍收起、grab 的 serial 与键盘、父窗口取下与最小化时收起、十种协议错误、`reposition` 与 `reactive`；缩放的取值与
  `EINVAL`、`preferred_scale` 与它的重发、`wl_output.scale` 的四舍五入、按缩放画的与按整数画的客户的截图、viewport 的裁剪与缩放、页面上
  分数缩放的 canvas 样式与像素、七种 viewport 与分数缩放的错误；改之前都败。集成 `display.test.ts`：Python 客户 `--popup`（grab、嵌套、
  点外面逐级收起；改之前客户被断开）；foot 在 1.5 下交单位乘 1.5 的缓冲、截图就是它（改之前 `enable` 是 `EINVAL`）；`sdl3-demo` 的菜单与
  工具提示、`--hidpi` 在 1.5 下交 240×180（程序包里是旧版时带原因跳过）；LVGL 一组（程序包里没有 `lvgl-demo` 时整组跳过）：无头起来、
  点页签、点文本框打字、关窗退出 0、内核日志无警告；`rootfs.test.ts` 核对 `lvgl-demo` 只在点名时进镜像（改之前败）。浏览器
  `93-display-popup.mjs`（页面与 frame：`sdl3-demo` 的菜单与工具提示、Python 客户的 grab 弹出，右键到菜单上屏的数字）、
  `94-display-lvgl.mjs`（点名 `lvgl-demo` 的镜像，跑完即删：点页签、拖着滚、打字、滚轮，LVGL 的数字）、`92-display-foot.mjs` 加 DPR 1.5
  的逐像素与 DPR 1.5 的数字。
- OpenGL ES（二期第 1 步），单元 `tests/unit/gpu.test.ts`（不用 WebGL：假的 WebGL 记下每次调用）：命令环的编解码、成批、比环长的批与
  回绕、满了等位置、门铃、应答清掉旧结果、作废后醒来、环头与命令的各种坏法；生成的 `commands.h` 是最新的、op 不重；GLES：名字第一次用时
  建对象、uniform 位置、按值与按指针的数据（指针越界是 `GL_INVALID_VALUE` 且照样应答、不调 WebGL）、`glGetError` 的次序与上下文丢失、
  字符串与扩展名；Worker 里的 EGL：上下文等页面的 canvas、没有页面或等不到时画进自己的、默认帧缓冲是 Worker 的（交换时先清再 blit、写掩码
  还原）、交换结束这一批、捕获下一帧、当前于别的环是 `EGL_BAD_ACCESS`、没有的 op 作废这个环、内存长大后建的环；内核一侧（`/dev/gpu`）：每进程一个
  Worker 并抓着内存到它说关了、`fork` 的子进程另要、unsupported 时 `ENODEV` 且不再起、环的校验、exec 与退出时环作废、不答的 Worker 等满
  后 `ENODEV`。`display.test.ts` 的 `h5box_gpu_v1` 一组：只在有 GPU 的宿主上通告、页面上的 canvas 与交给 Worker、截图取 Worker 的帧、三种
  协议错误。集成 `display.test.ts`：Node 下没有 `/dev/gpu`，`gles2-demo` 的 pbuffer 与窗口都是 `no-gpu 0x3001`、退出 3 并说一次原因，
  `sdl3-gl-demo` 点名 `opengles2` 时退出 3、不点名时用软件渲染器画完。浏览器 `95-display-gl.mjs`（点名三个 GL 程序的镜像，跑完即删）：
  页面与 frame 里三角形的帧在页面上与 `screenshot()` 里、按键换背景、改大小、关窗后进程退出且（页面模式）GPU Worker 没了；没接显示的
  页面上 pbuffer 的 ES 2.0 与 3.0；`sdl3-gl-demo` 的 GL 与软件渲染器画出同样的背景与方块；es2gears 在转、关窗退出 0；最后打印“数字”里的
  那些。Worker 里没有 WebGL 的浏览器（Playwright 的 WebKit）只跑“EGL 起不来、SDL3 退回软件”那一步；无头的 Firefox 没有 X 时没有 WebGL，
  步骤自己起 Xvfb，Playwright 的 Firefox 不往跨源 frame 送键，那一下跳过。
- OpenGL ES（二期第 2 步）：单元 `gpu.test.ts` 加了 GPU Worker 执行每条命令的 WebGL 调用序列的基准（`tests/unit/gpu-calls.json`，
  `GPU_CALLS=write` 重记；改执行端前后逐条比对）、ES 3.0 每一类、没绑东西的绑定答 0、`h5Snapshot` 与逐个 `glGet` 逐字相同、能力开关用
  `isEnabled` 与上限只读一次、ETC 的扩展、边读边还位置。`95-display-gl.mjs` 加三步：`gles3-check` 在真实的 WebGL 上核对 ES 3.0 的 12 类
  （同时打出本地答与要问的 `glGetIntegerv`、`glGetError` 的耗时）；`gles2-demo --compositor 3` 的表面（没有 `damage_buffer`）照样出帧；
  10 s 里每 2 s 一个键、页面上都是换过的背景（帧一直上页面）。单元测试另核对内核留着转给 Worker 的 canvas。
  `96-display-gl-apps.mjs`（点名 `raylib-demo`、`imgui-demo` 的镜像，跑完即删；程序包里没有时跳过）：页面与 frame 里两个程序的帧在页面上
  与 `screenshot()` 里有它们画的颜色，raylib 点击把球放到那里、空格换背景，ImGui 点“Demo Window”关掉演示窗口、方向键回到它再按空格
  重开，关窗退出 0；最后打印两个程序的帧时间、起动到第一帧、键到帧、ImGui 每帧的快照次数与体积。点击与按键按住 60 ms。
- 浏览器 `tests/e2e/steps/89-display.mjs`：演示页里自起的 box 与 frame 模式的 box 各一次，同一个 Python 客户端；PNG 在页面里用
  `createImageBitmap` 解码、从 2D 的 OffscreenCanvas 读回，核对大小与像素，再做输入的往返与关窗；有 `sdl3-demo` 时再起它，核对它的
  帧、一次点击与 Shift+A 的文本往返、关窗。
- 页面上的屏幕（第 3 步）：单元测试里一个假的“页面”拿两条 MessageChannel 接上合成器：布局与绘制（像素就是客户的缓冲）、画完才放回被
  取代的缓冲、没有新内容的 commit 不画、同样的布局不重发、接着时截图是页面的输出、帧回调等页面的帧、隐藏时回到定时器、页面的输入与
  输出（越界的不收）、取下来回到无头而没画完的那块内存不放、已接着时 `EBUSY`；像素转换（预乘、X、步长与不对齐）；隐式抓取与成对的按钮。
  集成测试核对 Node 下 `attach`、`detach` 是 `EOPNOTSUPP`。浏览器 `tests/e2e/steps/90-display-page.mjs`（空的嵌入页，自己的浏览器
  上下文）：`enable()` 之前 `ENODEV` 且容器里不留东西，接上后 `wl-client` 与 `sdl3-demo` 的窗口在页面的截屏里（读像素核对象限），
  Playwright 的真实鼠标、键盘与触摸到达客户（点击、按键、拖出容器时仍归按下的窗口、滚轮一格、手指轻点成一次点击、SDL 的 Shift+A
  成文本），改容器大小后
  `screenshot()` 是新的大小，取下来后容器空了、输出回到 1280×800；frame 模式同样（没有 `moveBefore` 的浏览器先核对 `EOPNOTSUPP`，再用
  `frame.parent`；Playwright 的 Firefox 不往跨源 iframe 里送鼠标与键盘事件，那里只核对画面）；DPR 2 下 `--scale 2` 的缓冲逐像素（Playwright
  的 Firefox 的 `deviceScaleFactor` 不改 `devicePixelRatio`，那里跳过）；Python 客户 `--frames 120 --redraw` 整帧重画 1280×800，打印各段用时与接上后的
  首帧（见“数字”）。
- 指针锁、全屏与键盘锁（浏览器能力第一批），单元 `display.test.ts`：两个协议的操作码与 `relative_motion` 的编码（64 位微秒拆两个字、四个
  24.8 定点数）、注册表多了两个全局；随位置移动的相对移动（按单位）、锁住后只有相对移动而按钮照常、键盘走了解锁回来再锁（persistent）、
  销毁后照常移动；oneshot 失效即作废、区域外不生效、`set_region` 等 commit；confine 不生效、`already_constrained`、坏的生命期、表面没了先
  `unlocked`；页面上等浏览器的锁、页面听到“要不要锁”、浏览器放开后 `unlocked`、拒绝的四种日志；程序的全屏带页面消息、浏览器退出后程序出全屏、
  `update()` 不带页面全屏。`frame.test.ts`：`frameAttributes()` 的映射、次序与不认识的名字（含 `undefined` 与空位）。集成 `display.test.ts`：Python
  客户 `--lock --fullscreen` 在 Node 下：进窗口即锁、锁着只有相对移动与按钮、另一个窗口拿走键盘时解锁、回来再锁，F 进出全屏（configure 带
  输出大小与 `fullscreen`）。浏览器 `tests/e2e/steps/97-display-lock.mjs`：见“指针锁、全屏与键盘锁”的实测表。
- 输入法与字体层（浏览器能力第二批），单元 `display.test.ts`：两个接口的操作码与 `preedit_string` 的编码、注册表多了一个全局；UTF-8 与 UTF-16
  的换算（代理对、落在代理对中间的下标、组合字符、孤立的代理）与按码点分段（代理对正好跨过 2000 字节）；随键盘 enter、leave，preedit 与
  commit 的 `done` 序号随 commit 计数，`leave` 之后的请求只计数，座位上只启用一个，停用、销毁，客户有键盘时新建的当即 enter；没启用时 `text`
  逐键打、打不出的整批 `EINVAL`，`preedit` `EINVAL`，五种坏事件；长提交分段；页面上：没有启用时一条 `field` 也不发，启用时光标矩形在输出上的
  单位（缩放 2）、随窗口移动、停用时 null，页面的文本事件在没有启用时丢掉。集成 `display.test.ts`：Python 客户 `--text-input`（preedit、带代理对
  的提交、序号随它的 commit，另一个客户拿键盘时 `leave`、`text` 成按键、中文 `EINVAL`，回来再 enter）；`wl-client --text-input`（apps-g10 的）；
  `sdl3-demo` 收到提交的文字；foot（带 IME 的）两个盒，一个挂字体层：组字画在光标处，中文提交进 bash，不挂时“中”“文”两格一模一样、挂了都有
  笔画且不同，都不读字体目录、不写缓存。`rootfs.test.ts` 核对字体层只在点名时进镜像。浏览器 `tests/e2e/steps/99-display-ime.mjs`：见“输入法”的实测。
  丢字的八种情形（先按键或先 `preedit`，隔 0、2、5、20 ms 再 `text`，一次接一次）：foot 各 100 次，cat 收到的字一个不少、不重、不乱序（原样的
  foot 上这条必败，见“输入法”的 foot 一条）；Python 客户、`wl-client`、`sdl3-demo` 各 25 次，收到的提交与送的逐字相同（每段恰好一次）。
- 拖入、带类型的剪贴板与常亮（浏览器能力第四批），单元 `display.test.ts`：抑制器与 `inhibitsIdle`（最小化、子表面、没有窗口的表面、客户断开，
  `watch` 与页面的布局）、页面报的三种拒绝的日志；嵌入方按类型的字节给程序与读回、`Blob` 分块写进管道、程序的图片选区、页面粘贴的图片
  （文本在前、只有图片、过 64 MiB 不提供并记日志）、坏参数；拖入：嵌入方的文件（挂载、地址、`finish`、指针回来）与文字、拒绝当即 `leave` 且
  不挂、没有数据设备、页面的拖动换窗口与 `dropEffect`、第 2 版设备、读不出的文件夹、三种协议错误、八种坏的拖入、只留 16 次（用着的不收）。
  `display-page.test.ts`（假的文档）：`ScreenWake` 的要与放、隐藏再可见、请求途中不要了、三种拒绝；`listenDrops` 的位置与 `dropEffect`、进出子元素
  不算离开、别的拖动归页面、文件夹与空目录、重名、文字、读不出的文件夹。集成 `display-drop.test.ts`（Node，Python 客户与 `sdl3-demo`）：拖入的
  文件在盒里的 sha256 相同（中文与空格的名字、`fs.openAsBlob` 的 96 MiB 文件，宿主的数组缓冲回收后不多占）、`/proc/mounts`、文件夹与空目录、
  只读、文字、拒绝时什么也不挂；图片选区两个方向；`--inhibit` 与 `onWindows`；`sdl3-demo` 的拖放、PNG 粘贴、默认的抑制器与 F3；内核日志没有
  警告。浏览器 `tests/e2e/steps/99-display-drop.mjs`：见“常亮”之后的实测表。
- 浏览器步骤 90–97 的点击都经 `tests/e2e/frame-focus.mjs` 的 `clickIn()`：点的位置在跨源 frame 的 iframe 里时，等顶层文档的焦点到了那个 iframe
  再往下（按键）。Chromium 的这种 frame 在自己的进程里，键按浏览器进程记的焦点 frame 送，点击改焦点是异步的：工作站上负载下点完立刻按键
  120 次丢 7 次（键到了顶层页面，它的 blur 在其后），等焦点到了再按 120 次不丢。人按键在点击之后几十毫秒，不是产品的问题。
- 输入的来源与仲裁、操作提示、`capture()`：单元 `tests/unit/display-arbiter.test.ts`（步进的时钟：无页面不仲裁、规则 2–5 各先拒后过、`who`
  与空闲时长、取下后忘掉用户）；`display.test.ts` 的两组（页面上用户按着时 agent 的 `input`、`update`、`close` 都 `EBUSY` 而不带来源的照常，
  安静期后照常；agent 按着时用户一动，客户先收到 Shift 与按钮的松开再收到移动，agent 下一次 `ECANCELED` 一次；`ESTALE`；没有 agent 时一条
  `operator` 消息也不发，agent 来过后发、空闲后再发一次；`capture()` 的平均缩小、`maxPixels`、区域的裁剪、窗口与三种 `EINVAL`）；
  `display-agent-mark.test.ts`（提示建好时藏着、agent 操作时出现且指针按缩放折成 CSS 像素、不操作时藏起，中英文的选取）。浏览器
  `tests/e2e/steps/98-agent-desktop.mjs`（页面与跨源 frame）：见 [agent.md](agent.md)“桌面工具”的测试。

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

**第 3 步（页面上的屏幕）的体积**（同上的口径；之前是 c5fe0bd）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js` | 86 390 / 31 877 | 89 136 / 32 731 | +2 746 / +854（`attach`、`detach`，页面与 frame 两种的接法） |
| `kernel.worker.js` | 454 560 / 155 983 | 454 948 / 156 120 | +388 / +137（`lend`、`Mm.hold`、两个调用） |
| `process.worker.js` | 90 481 / 33 099 | 90 481 / 33 099 | 0 |
| `display.js`（按需） | 30 157 / 11 809 | 33 960 / 13 004 | +3 803 / +1 195（接到页面、隐式抓取） |
| `screen.js`（新，按需） | — | 6 275 / 2 838 | |
| `display.worker.js`（新，按需） | — | 2 179 / 1 096 | |
| `frame.js` | 14 021 / 6 096 | 14 873 / 6 417 | +852 / +321 |
| `lite.js` | 23 437 / 9 160 | 24 061 / 9 344 | +624 / +184（`BoxDisplay` 多了两个方法） |

**第 3 步的用时**。`sdl3-demo` 只在显示与改尺寸时画（失去、得到焦点与点击都不重画，Node 里核对过），出不了连续的帧；全速用 Python
客户（`display-cases.ts` 的 `--frames 120 --redraw`：每帧 attach 同一块 1280×800 的缓冲、整块 damage，等帧回调再来）量，帧与帧之间由页面的
rAF 定节奏。各段是显示 Worker 记下的最近 60 帧的中位数（`self.h5boxFrames`），`90-display-page.mjs` 打印：

| 项（工作站，回归时各道同时跑；Chromium、Firefox 五轮，WebKit 三轮） | Chromium 153 | Firefox 155 | WebKit 26.6 |
| --- | --: | --: | --: |
| 120 帧 1280×800 的整帧重画，帧率 | 58–60 | 58–60 | 64 |
| 合成器发出绘制 → 显示 Worker 收到 | 0.09–0.10 ms | 0.16–0.26 ms | 0.36–0.46 ms |
| 转换（BGRA → RGBA） | 1.2–1.5 ms | 0.94–1.26 ms | 0.82–0.86 ms |
| 放进 canvas（`putImageData`） | 0.35–0.48 ms | 0.26–0.48 ms | 0.44–0.48 ms |
| 放进之后到页面的下一帧（上屏） | 13.8–14.2 ms | 10.6–14.6 ms | 12.1–12.4 ms |
| `attach()` 返回（窗口已在） | 7–27 ms | 12–28 ms | 5–8 ms |
| 接上后第一帧画完（从调用起） | 14–35 ms | 18–61 ms | 31–36 ms（第一帧放进 canvas 9–13 ms） |

本机（4 核）Chromium 153：转换 1.96–2.21 ms、放进 0.41–0.55 ms、到下一帧 12.6–14.1 ms，`attach()` 9–24 ms、第一帧 21–32 ms。
“上屏”是 rAF 回调的时刻：客户在帧回调之后立刻提交，所以画好之后要等到下一帧，commit 到出现在屏幕上大约一帧（16.7 ms）。

内核线程与显示 Worker 各占多少：内核线程上合成器每帧约 4–6 µs（四条请求），接着页面时再加约 5–8 µs 发出绘制（Node 里 2000 帧一批量的，
本机）；显示 Worker 每帧 1.1–1.9 ms（转换加放进，上表）。浏览器在每帧把 canvas 合成到页面上的开销没有量（不在这两个线程上）。

**第 3 步之二（窗口管理、默认外壳、剪贴板）的体积**（同上的口径；之前是 765286b）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js` | 89 136 / 32 731 | 89 715 / 32 860 | +579 / +129（`update`、`onWindows`、两个剪贴板方法、`attach` 的两个选项） |
| `kernel.worker.js` | 454 948 / 156 120 | 455 801 / 156 397 | +853 / +277（管道与读写、四个调用、`windows` 事件） |
| `process.worker.js` | 90 481 / 33 099 | 90 481 / 33 099 | 0 |
| `display.js`（按需） | 34 162 / 13 072 | 49 577 / 18 055 | +15 415 / +4 983 |
| `screen.js`（按需） | 6 275 / 2 838 | 8 548 / 3 688 | +2 273 / +850（shadow root、剪贴板、指针离开） |
| `display.worker.js`（按需） | 2 179 / 1 096 | 2 187 / 1 101 | +8 / +5 |
| `shell.js`（新，按需，只在要外壳时） | — | 6 283 / 2 524 | |
| `frame.js` | 14 873 / 6 417 | 14 879 / 6 421 | +6 / +4 |
| `lite.js` | 24 061 / 9 344 | 24 582 / 9 447 | +521 / +103（`BoxDisplay` 多了四个方法） |

`display.js` 的增量（esbuild 的 metafile）：`display.ts` 18 283 → 28 773（窗口管理、装饰、剪贴板的接线），`clipboard.ts` 3 052（新），
`protocol.ts` +1 122（四个数据设备接口与两个装饰接口），`client.ts` +470（服务端编号、发出后才放的描述符），`screen.ts` 273（`framePart()`）。
盒里的两个测试客户（`apps-g4.tgz`，预处理后）：`wl-client.wasm` 110 233 字节（之前 107 331），`sdl3-demo.wasm` 1 847 908 字节（之前 1 842 887）。

**第 3 步之二的用时**（`91-display-shell.mjs` 打印；工作站的回归，各道同时跑，两轮；WebKit 两轮只作记录，“—”是那一轮这一步没走到）：

| 项 | Chromium 153 | Firefox 155 | WebKit 26.6 |
| --- | --: | --: | --: |
| `attach()` 到外壳可用（载入 `shell.js`、接上、回答） | 16 ms、16 ms | —、61 ms | —、14 ms |
| 拖动 1280×800 的窗口：Playwright 的 60 次移动，每秒到达页面的布局 | 58、58 | 49、40 | 313、300 |
| 　每次布局在页面上（挪 canvas 与框），中位（最多） | 0.10（0.57）、0.10（0.63）ms | 0.18（0.34）、0.16（6.48）ms | 0.06（0.2）、0.06（0.44）ms |
| 　其间的重画 | 0 | 0 | 0 |
| 交互缩放 1280×800 的 `wl-client`（拖左上角 30 步）：客户画出的大小 | 30 个每秒 55、30 个每秒 54 | 30 个每秒 51、28 个每秒 39 | 5 个每秒 20、4 个每秒 16 |
| 　每次重画在画师里：转换、放进 canvas | 2.66、2.35 ms；2.40、2.15 ms | 2.12、2.18 ms；2.16、2.92 ms | 0.94、1.72 ms；1.06、1.86 ms |

拖动时每次移动只发一条布局（页面挪 canvas 与框，0.1 ms 级），不上传像素；帧率由送来的指针事件定（Chromium、Firefox 的 Playwright
一帧送一次，WebKit 的一口气送完，所以“每秒”只是事件的速度）。合成器一侧每次移动（命中、改位置、在任务末尾生成并比较布局、发给页面）
在 Node 里约 8–17 µs（本机，2000 次一批，三批：17.1、11.4、7.7 µs）。交互缩放时合成器等客户确认上一个 `configure` 才发下一个大小，
所以客户画多快，大小就跟多快：C 写的客户每秒约 50 个；指针来得比客户快时中间的大小跳过（WebKit 一口气送来 30 步，客户画了 5 个）。
Python 客户每个大小要几百毫秒（它在 Python 里一行行填像素），量过不作数。本机 Chromium：`attach()` 到外壳可用 21–34 ms，拖动每秒
58–59 个布局、每个 0.06–0.07 ms，交互缩放每秒 55 个。

**子表面、光标与 foot 的体积**（同上的口径；之前是 0e74f4c）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js`、`kernel.worker.js`、`process.worker.js`、`lite.js` | | | 0（逐字节不变） |
| `shell.js`（按需） | 6 283 / 2 521 | 6 283 / 2 520 | 0 / −1（只是压缩时几个局部变量换了名：它带进的 `screen.ts` 变了） |
| `display.js`（按需） | 49 577 / 17 796 | 56 691 / 20 178 | +7 114 / +2 382（子表面、输入区域、光标与 34 个形状名、光标的边长上限） |
| `screen.js`（按需） | 8 548 / 3 682 | 9 407 / 4 013 | +859 / +331（每个表面一块 canvas、光标、粘贴的键可编辑） |
| `display.worker.js`（按需） | 2 187 / 1 111 | 2 222 / 1 117 | +35 / +6（按表面画、记下放进 canvas 的时刻） |
| `frame.js` | 14 992 / 6 437 | 15 015 / 6 447 | +23 / +10（`img-src 'self' data:`） |

foot 本身（程序包里，用到才下载）：`foot.wasm` 3,377,916 字节（gzip `-9` 1,132,361；浏览器步骤打印的是 Node 的 zlib 第 9 级，1,140,017），`foot-data.tar.gz` 410,083 字节（解开 692,866：
两个字体 671,776、字体缓存 4,960、terminfo、两份配置与许可）；程序包 `apps-g5.tgz` 比 `apps-g4.tgz` 大 1,543,192 字节（96,806,094 →
98,349,286）。带上 HarfBuzz 与 utf8proc 的话 `foot.wasm` 是 4,670,658 字节（gzip 1,499,876），没带（toolchain.md“foot”）。

**foot 的用时与内存**（`92-display-foot.mjs` 打印；1 MB 是 16,384 行、1,015,808 字节；“按键到出帧”是 Playwright 按下一个键到含它的那一帧
放进 canvas 之后页面的下一帧，15 次的中位数与范围；内存是 `box.usage()` 里进程的内存，对照的 `sdl3-demo` 开 640×400 的窗口）：
（这张表是 foot 那一批的；DPR 1.5 的对照见下面“一期收尾的用时与内存”。）

| 项 | Chromium 153 | Firefox 155 | WebKit 26.6（只作记录） |
| --- | --: | --: | --: |
| 起 foot 到第一帧放进 canvas | 579、360、406 ms | 452、355 ms | 236、292、249 ms |
| `cat` 1 MB：用时，其间画的帧（每秒） | 243–322 ms，10–13 帧（34–53） | 252、303 ms，9、13 帧（36、43） | 196–231 ms，10–12 帧（47–52） |
| 按键到出帧（各轮的中位；括号里是各轮全部按键的范围） | 4.6–13.1 ms（3.7–24.3） | 20.7、13.5 ms（7.4–36.6） | 8.4–10.4 ms（6.8–15.1） |
| 内存：foot、`sdl3-demo` | 8 MiB、5 MiB | 8 MiB、5 MiB | 8 MiB、5 MiB |

工作站的回归（各道同时跑；Chromium、WebKit 三轮，Firefox 两轮：另一轮里这一步因测试自己的问题没走到）。本机（4 核）Chromium 九轮：
第一帧 452–539 ms，cat 204–280 ms、9–11 帧（每秒 38–44），按键到出帧中位 6.2–7.0 ms。Node（本机，集成测试）：起 foot 到窗口映射 484–526 ms，到提示符画好 599–634 ms。cat 时 foot 只在帧回调来时画（页面的帧，
每秒至多 60），所以 1 MB 的输出不逐行画出来，只画了十来帧。起动的几百毫秒花在哪几段没有拆开量。

**一期收尾（弹出窗口、分数缩放、LVGL）的体积**（同上的口径；之前是 99471fc）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js`、`kernel.worker.js`、`process.worker.js`、`frame.js`、`lite.js` | | | 0（逐字节不变） |
| `display.js`（按需） | 56 691 / 20 178 | 67 448 / 23 600 | +10 757 / +3 422 |
| `screen.js`（按需） | 9 407 / 4 013 | 10 019 / 4 263 | +612 / +250（分数缩放的 canvas 摆法、120 分之几的缩放） |
| `display.worker.js`（按需） | 2 222 / 1 117 | 2 382 / 1 173 | +160 / +56（viewport 的裁剪） |
| `shell.js`（按需） | 6 283 / 2 520 | 6 283 / 2 521 | 0 / +1（同上，带进的 `screen.ts` 变了） |

`display.js` 的增量（esbuild 的 metafile）：`display.ts` +8 614（弹出、grab、viewport、分数缩放的接线），`positioner.ts` 1 040（新），
`protocol.ts` +890（第 3 版的 xdg 与四个新接口），`screen.ts` +210（缩放的取值与取整）。`screen.js` 里 `page.ts` +399、`screen.ts` 213（新带进来）。
程序包里的（用到才下载）：`lvgl-demo.wasm` 1,057,123 字节（gzip `-9` 390,442），`sdl3-demo.wasm` 1,854,547（之前 1,847,908）；
`apps-g6.tgz` 比 `apps-g5.tgz` 大 402,491 字节（98,349,286 → 98,751,777）。

**一期收尾的用时与内存**（`93-display-popup.mjs`、`92-display-foot.mjs`、`94-display-lvgl.mjs` 打印；工作站的回归，各道同时跑，一轮；
WebKit 只作记录；“上屏”同上，是放进 canvas 之后页面的下一帧）：

| 项 | Chromium 153 | Firefox 155 | WebKit 26.6 |
| --- | --: | --: | --: |
| 右键到 `sdl3-demo` 的菜单上屏（10 次的中位，范围） | 9.4 ms（3.9–21.9） | 25.9 ms（18.7–48.3） | 7.8 ms（5.5–21.8；记录轮里这一步没走到，这是只跑 93、94 的一轮的，见下） |
| foot，DPR 1 → 1.5：窗口像素 | 720×432 → 1040×648 | 只有 DPR 1 | 720×432 → 1040×648 |
| 　起 foot 到第一帧放进 canvas | 400 → 491 ms | 524 ms | 298 → 330 ms |
| 　`cat` 1 MB：用时，画的帧（每秒） | 213 ms、11 帧（52）→ 221 ms、11 帧（50） | 659 ms、18 帧（27） | 184 ms、9 帧（49）→ 396 ms、13 帧（33） |
| 　每帧转换、放进 canvas | 0.5、0.2 ms → 1.0、0.3 ms | 0.5、0.2 ms | 0.4、0.3 ms → 0.9、0.5 ms |
| 　按键到出帧（中位） | 5.3 → 8.4 ms | 28.9 ms | 9.2 → 9.9 ms |
| 　内存：foot | 8 → 12 MiB | 8 MiB | 8 → 12 MiB |
| LVGL：起动到第一帧上屏 | 97 ms | 100 ms | 363 ms |
| 　自动滚动的帧率；每帧转换、放进 canvas | 59.2；0.7、0.2 ms | 59.9；0.4、0.2 ms | 56.2；0.3、0.3 ms |
| 　按键到出帧（中位，范围） | 21.4 ms（5.4–32） | 29.1 ms（14.7–45.6） | 47.3 ms（5.6–95.1） |
| 　内存 | 4 MiB | 4 MiB | 4 MiB |

- Playwright 的 Firefox 在这些步骤里 `devicePixelRatio` 不随 `deviceScaleFactor` 变，DPR 1.5 的几步带原因跳过，所以 foot 的分数缩放只有
  Chromium（与 WebKit）的数。分数缩放下 foot 每帧要转、要放的像素是 1 倍的 2.2 倍，转换与放进的用时随之约翻倍，帧率与按键到出帧在一帧以内；
  内存多的 4 MiB 是更大的缓冲。起动多的（Chromium 约 90 ms、WebKit 约 30 ms，Node 里 150–330 ms）是 foot 多载入一次字体（“foot：终端”的退路）。
- LVGL 按键到出帧比 foot 长：LVGL 每 16 ms 才读一次键盘，读到后在它的下一次刷新里画、再等页面的下一帧。
- WebKit 的记录轮（89–94 六个步骤文件，一轮，8d0abc5）：38 步过、2 步败。`93-display-popup` 的数字一步开第三个浏览器上下文时嵌入页
  30 秒没有 `load`（前两个上下文的几步都过；没查清，后来只跑 93、94 的一轮里过了）；`94-display-lvgl` 页面里的拖动没滚（Playwright 的
  WebKit 一口气送完拖动的十步，LVGL 每 16 ms 读一次指针看不出拖动），测试改为每步隔 20 ms（1f31952）之后三种浏览器都过。
- 只跑改过的步骤文件的两轮（不与别的步骤文件同时；1f31952 只有 94，d652012 有 93、94）：右键到菜单上屏 Chromium 10.8、Firefox 9.4、
  WebKit 7.8 ms；LVGL 第一帧上屏 Chromium 117、90，Firefox 76、76，WebKit 124、106 ms；自动滚动每秒 59.9、59.9，59.8、59.9，62.5、37.8 帧；
  按键到出帧 28.1、25.7，23.3、27.1，27.4、24.5 ms。各道同时跑的那一轮里 Firefox 的右键到菜单（25.9 ms）、WebKit 的 LVGL 第一帧（363 ms）
  慢得多，多半是负载（没单独核对）。
- 本机（4 核）Chromium 153：右键到菜单上屏 7.1 ms；foot DPR 1.5 第一帧 1,267 ms（这一次偏慢，Node 与工作站都没有这么大的差）、按键到出帧
  8.9 ms；LVGL 第一帧 153–154 ms、自动滚动每秒 59.8–59.9 帧、按键到出帧 24.5–27.8 ms。

**OpenGL ES**（二期第 1 步，`95-display-gl.mjs` 的最后一步；工作站的 Playwright 镜像，只跑这一个步骤文件，两种浏览器各两轮，
工作站没有 GPU，都是软件渲染；本机的见 [gui.md](gui.md)“二期第 1 步”）：

| 项 | Chromium 153 | Firefox 155 |
| --- | --- | --- |
| 程序写一条 `glUniform4f`（2 万条，环放得下） | 19.5–28.8 ns | 40.0–53.0 ns |
| 端到端，每条（20 万条，Worker 的速度） | 143–158 ns | 154–158 ns |
| 往返（`glFinish`），中位 / p90 | 不到盒里时钟的一格 / 5.1 µs | 不到一格 / 20 µs（Firefox 的计时精度） |
| `glGetError` | 185 µs | 120 µs |
| 三角形：从进程起动到第一帧 | 102 ms | 93–104 ms |
| 三角形，交换间隔 0：两次交换之间中位 | 0.02 ms | 0.18–0.20 ms |
| 三角形，交换间隔 1：平均、中位、p95 | 16.48–16.49、16.66–16.67、17.85–17.95 ms | 16.57–16.60、16.98、17.20–17.24 ms |
| 键到帧：程序里从键到达到那一帧结束 / 页面 keydown 到截图里看见 | 16.7–16.8 ms / 65–67 ms | 16.8 ms / 48–49 ms |
| SDL3，200 个精灵，VSync：每帧、进程 CPU（GL / 软件） | 16.64–16.67 ms、0.06–0.13 ms / 16.67 ms、0.75–0.80 ms | 15.90–16.25 ms、0.03–0.06 ms / 16.67 ms、2.19–2.42 ms |

WebKit 26.6 的 Worker 里没有 WebGL 2：只跑“EGL 起不来（`EGL_NOT_INITIALIZED`），SDL3 退回软件”那一步，过；其余带原因跳过。

**浏览器能力第一批（指针锁、全屏与键盘锁、frame 的 `allow`、`persistStorage()`）的体积**（同上的口径；之前是 9799e45）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js` | 91 319 / 33 325 | 92 705 / 33 775 | +1 386 / +450（frame 的 `allow` 映射与报错 +583 / +254，`persistStorage()` +803 / +196） |
| `kernel.worker.js`、`process.worker.js`、`display.worker.js`、`shell.js` | | | 0（`display.worker.js` 的 gzip −1：只是压缩） |
| `display.js`（按需） | 69 733 / 24 326 | 74 091 / 25 543 | +4 358 / +1 217（两个协议的表与接线、页面的锁与全屏消息、拒绝的日志） |
| `screen.js`（按需） | 10 423 / 4 369 | 13 463 / 5 273 | +3 040 / +904（手势里的指针锁与全屏、键盘锁、拒绝） |
| `frame.js` | 15 285 / 6 548 | 15 714 / 6 678 | +429 / +130（frame 文档的 `persist()`） |
| `lite.js` | 24 545 / 9 351 | 24 844 / 9 449 | +299 / +98（`persistStorage()`） |

程序包里的 `raylib-demo.wasm`（`apps-g9.tgz`；L、F、`--lock`）：预处理后 815 375 字节（gzip `-9` 269 594），之前 814 396。

**OpenGL ES 二期第 2 步**（执行端提速前后每条命令的耗时、本地答的查询、raylib 与 Dear ImGui 的帧时间、起动到第一帧、键到帧、体积）：
见 [gui.md](gui.md)“二期第 2 步”的表。WebKit 的 `96-display-gl-apps.mjs` 同样带原因跳过。

**浏览器能力第二批（输入法、CJK 字体层）的体积**（同上的口径；之前是 b39b9cf）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js`、`kernel.worker.js`、`process.worker.js`、`frame.js`、`lite.js` | | | 0（逐字节不变） |
| `display.js`（按需） | 74 091 / 25 543 | 79 450 / 27 272 | +5 359 / +1 729（`textinput.ts`、两个接口的表、`text` 与 `preedit` 事件、给页面的 `field`、`keyFor`） |
| `screen.js`（按需） | 13 463 / 5 273 | 15 707 / 6 165 | +2 244 / +892（textarea、组字与焦点、软键盘属性） |
| `display.worker.js`、`shell.js`（按需） | | | 0（gzip +1、−1：只是压缩时局部变量换了名） |

程序包里的（`apps-g10.tgz`，用到才下载；gzip 是 `-9`）：`foot.wasm` 3,390,241 字节（gzip 1,135,581），之前 3,377,916（同样量 1,132,352），
+12,325；`foot-data.tar.gz` 410,229（之前 410,083）；`wl-client.wasm` 111,722（之前 110,233）；`fonts-noto-sans-sc.tar.gz`（新）7,209,006。
foot 打了补丁、页面不再合并组字更新之后（`apps-g10b.tgz`，与 24869ed 比）：`screen.js` 15 707 / 6 165 → 15 654 / 6 142（−53 / −23），别的
产物逐字节不变；`foot.wasm` 3,390,264 字节（gzip 1,135,655），+23。

**CJK 字体层的数字**（本机 4 核；层的做法见 [images.md](images.md)“字体”）：

| 项 | 数字 |
| --- | --- |
| 层的大小 | 数据包 7,209,006 字节（解开 8,343,264：字体 8,331,336、缓存 6,248、配置 1,379、许可 4,301）；同样内容的 `.h5img` 7,244,782 字节，14 项 |
| 挂上（`box.mountImage()`） | Node 里给字节 1.2–2.0 ms；本机 Chromium 从地址挂 5.9–10.2 ms（三轮）。之后到画第一个中文字之前只取了它 2 个请求、324,701 字节（头、索引与缓存所在的块） |
| 第一个中文字 | FreeType 打开回落字体时整份读入（镜像的文件第一次打开整份读，gui.md）：Chromium 里 1 个请求、6,920,081 字节，在提交后 24–39 ms 内到齐 |
| foot 起动 | Node 里起 foot 到窗口映射：不挂 400–482 ms，挂了 390–434 ms，没有可量的差（回落字体到要画中文时才打开） |
| foot 的内存 | 起动后都是 7.3 MiB；画了中文之后不挂 7.3 MiB、挂了 15.6 MiB（多的 8.3 MiB 是读进来的字体） |
| 提交到 shell | Node 里 `input()` 的 `text` 加回车到文件写好 11–22 ms |

**浏览器能力第四批（常亮、带类型的剪贴板、拖入）的体积**（同上的口径；之前是 22bb4df，之后是 b0f136d）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js` | 93 873 / 34 246 | 93 876 / 34 247 | +3 / +1（`readClipboard` 把类型传下去） |
| `kernel.worker.js` | 467 890 / 159 889 | 468 278 / 160 027 | +388 / +138（显示的宿主挂、收拖入的文件，`readClipboard` 的类型，`input()` 等拖入做完） |
| `process.worker.js`、`display.worker.js`、`shell.js`、`frame.js` | | | 0（逐字节不变） |
| `display.js`（按需） | 79 450 / 27 272 | 88 248 / 30 092 | +8 798 / +2 820：常亮 +1 028 / +269，带类型的剪贴板 +1 681 / +479，拖入 +6 089 / +2 072 |
| `screen.js`（按需） | 15 654 / 6 142 | 19 300 / 7 455 | +3 646 / +1 313：常亮 +1 176 / +405，粘贴图片 +92 / +54，拖入 +2 378 / +854 |
| `lite.js` | 25 577 / 9 740 | 25 580 / 9 736 | +3 / −4（同 `h5box.js`） |

程序包里的 `sdl3-demo.wasm`（`apps-g11.tgz`）：预处理后 1,961,306 字节（gzip `-9` 581,773），之前 1,958,736（+2,570）；链接产物 1,595,828。

**拖入的数字**：

| 项 | 数字 |
| --- | --- |
| 放下一个 96 MiB 的文件（Node，`fs.openAsBlob`），Python 客户读一遍算 sha256 | 本机 835–1 125 ms，工作站的回归里 664 ms；宿主进程的数组缓冲最多多 42–52 MiB（读过的块等着回收），回收之后多 0（客户关上文件，挂载缓存的块随之放掉）；整份是 96 MiB |
| 浏览器里 64 MiB 的文件（Chromium，可信的拖动），读完比小文件晚 | 本机：页面 583–670 ms，frame 607–670 ms；工作站的回归（各道同时跑，两轮）：页面 357、411 ms，frame 425、548 ms |
| 拒绝的程序到 `leave`（Node，`input()` 的 `drop`） | 本机 21 ms，工作站的回归里 32 ms（不等 1 秒的时限） |
| 对 `sdl3-demo` 一个接一个放（Node，本机 4 核，等每次 `input()`），另开 0、4、8 个空转的进程 | 50、50、200 次都读到了文件（SDL 只等 14 ms），每次 12.9、15.6、11.3 ms |

浏览器里页面与内核 Worker 多占的内存没量成：`performance.measureUserAgentSpecificMemory()` 在无头的 Chromium 里是 `SecurityError`。按做法推断与 Node
相同：挂载的缓存至多 16 块 × 1 MiB，读过的块等垃圾回收；File 经 MessagePort 交给内核 Worker 不复制内容。

**贴边与拖离还原的数字**（本机 4 核，另有两批在跑，负载 3 上下）：

| 项 | 之前 | 之后 |
| --- | --: | --: |
| `display.js`（按需，gzip `-9`） | 45 184 | 46 054（+870；其中 +26 `update()` 拦贴不上的，+78 评审后的五处修正） |
| `agent.js`、`agent.desktop.js`（gzip `-9`） | 56 155、10 159 | 56 185、10 260（+30、+101：`tile_left`、`tile_right`，贴不上时的说法） |
| `screen.js`、`shell.js`、`desktop.js`、`h5box.js`、演示站的 `computer.js`、`main.js` | | gzip 后大小不变（`screen.ts` 只多了类型） |
| 一万次指针移动经 `input()`，有外壳、指针在客户的表面上、没有移动（7 轮交替，中位数） | 27.2 ms | 30.2 ms（这条路的代码没变，差在噪声里：两边各轮 22–50 ms） |
| 同上，拖着标题栏移动中 | 11.9 ms | 12.5 ms（每次多约 0.06 µs：算贴边区的几次比较） |

**盒内文件拖进程序窗口（2026-12-07）的体积**（同上口径，GNU `gzip -n -9`，字节；之前为 `d1896024`）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `desktop.js`（首屏，上限 28 000） | 72 874 / 27 737 | 72 753 / 27 734 | -121 / -3 |
| `desktop.files.js`（按需） | 86 360 / 31 195 | 90 912 / 32 850 | +4 552 / +1 655（外壳拖放新逻辑） |
| `desktop.notepad.js`（按需） | 16 940 / 6 839 | 17 581 / 7 037 | +641 / +198（经 `shell.previewOf`/`shell.textOf`） |
| `display.js`（按需，上限 47 600） | 137 354 / 46 932 | 137 893 / 47 166 | +539 / +234（`zlib.gzipSync` 47 510；恢复 `class Drags` 可读写法与显式外壳来源后抬高上限至 47 600） |
| `shell.js`（按需） | 8 384 / 3 274 | 8 414 / 3 278 | +30 / +4（任务栏 `data-window`） |
| `screen.js`（按需） | 36 256 / 12 909 | 37 157 / 13 252 | +901 / +343（盒外悬停任务栏与消息转发） |

## 以后

- 第 2 步之后可加的：别的布局（键表现在只有 US）、组合键表（`/usr/share/X11/locale`）、光标主题，用到时再加；foot 要塑形
  （CJK、表情）时带上 HarfBuzz 与 utf8proc 和要用的字体层；LVGL 的 Montserrat 字体（要好看时用 `LVGL_FONTS=montserrat` 编的那一份）。
- 第 4 步之后可加的：主选区。截图在接着时可以改由画师从 canvas 合成，省下内核线程上的合成与编码（那时也能把外壳与光标画进去）；
  触摸板的平滑滚动。分数缩放下窗口框与面板仍是 CSS 像素；工具提示一类不 grab 的弹出属于低处的窗口时会被上面的窗口盖住（它画在父窗口的
  元素里），要的话给弹出单独的层。
- 外壳与窗口管理以后可加的：窗口菜单（`show_window_menu`）、键盘切换窗口（做过 `Alt+PageDown` 的面板，11-30 按所有者的决定去掉）、xdg-shell 更高版本的
  `configure_bounds`、`wm_capabilities`、`suspended`（最小化时告诉客户）、~~贴边平铺~~（贴左右半屏已做，见“窗口管理”；四分之一屏与多窗口平铺没做）；自画外壳要把框交错在窗口之间时，给它一层可放元素的
  钩子与合成器的框尺寸（现在只有默认外壳有）。剪贴板：主选区（中键粘贴）。
- 可写共享映射的 memfd 在内核里的两份（文件内容与写回比较用的副本）：wl_shm 的池子只有客户一个映射者，可以不留比较副本、
  文件内容按需才分配；量过之后再做。
- 行过滤（Up/Sub）能把渐变类的 PNG 压小，代价是每像素一次减法；截图慢了再说。
- OpenGL ES 的窗口：GL 的子表面与弹出（EGL 的表面现在只当顶层窗口测过）。快照之外的状态查询在 Worker 里仍是一次 `getParameter`（Chromium、Firefox 有的
  要 100 µs 上下）：要更快得由 Worker 自己记状态，那就要照 WebGL 的规则校验每个设置的参数，用到再做。
- 指针锁、全屏与键盘锁以后可加的：`confine_pointer`（指针锁加页面自己画的光标，见上）；`set_cursor_position_hint`（放开时把系统光标
  挪到程序画的光标处：浏览器不让页面挪光标，做不了）；frame 里的键盘锁（Chromium 只在顶层；嵌入方要的话在自己的页面上全屏、锁键盘）。
  要人测：三家桌面版里 Esc、Ctrl+W 在键盘锁下是否进程序，真鼠标锁住后的相对移动，Linux 之外的 `unadjustedMovement`，Firefox、Safari 的
  `keyboardLock` 选项在 frame 里行不行（[browser-capabilities.md](browser-capabilities.md)“要人测的”）。
- 输入法以后可加的：Chromium 的 EditContext（不用 textarea，组字与周围文字直接对上程序的文字）；把 `set_surrounding_text` 放进 textarea 当
  输入法的上下文，并发 `delete_surrounding_text`（按上文联想、句首大写、重新转换；现在光标前只垫空格，输入法删改它提交过的字成退格
  与文字）；软键盘上只移动选区的光标操作成方向键；`sdl3-demo` 打印 `SDL_EVENT_TEXT_EDITING`（组字串、起点、长度）并调 `SDL_SetTextInputArea` 报光标（SDL3 的重编归声音那一批，合到一起后
  再改）；旧的 `zwp_text_input_v1`/`v2`（GTK3 的老版本、Qt5 用）有程序要时再说。字体：韩文（Noto Sans KR）与日文专用字形（Noto Sans JP）各做一层，
  字体只读用到的块（镜像现在整份读入一个打开的文件），foot 开 HarfBuzz 塑形（toolchain.md“foot”量过：多 1.3 MB）。
- 拖放、剪贴板与常亮以后可加的：盒里程序之间的拖放（`start_drag`：合成器当源与目标之间的中间人，图标表面、指针的隐式抓取）；从盒里拖出到系统
  （浏览器没有跨浏览器的办法，Chromium 的 `DownloadURL` 只在它自己）；盒里的图片选区写进系统剪贴板（`navigator.clipboard.write` 与
  `ClipboardItem`，要在人的手势里，Chromium 的 frame 里要 `clipboard-write`；三家里 Firefox、WebKit 的无头读不回图片，测不全）；粘贴的非 PNG
  图片转成 PNG 再多提供一个类型（现在原样给）；列出选区类型的嵌入方接口；盒外拖动中的 `receive`（浏览器在 `drop` 前不给文件名；盒内外壳拖动已支持 `drop` 前读真实路径）；拖入的文件改由程序
  `finish` 或断开之后限时收掉（现在留到 16 次之后）；Chromium 的 `getAsFileSystemHandle` 拖进来的目录可写挂载（要嵌入方另授权）。常亮：合成器
  按遮挡算（现在被盖住的窗口仍算），`suspended` 的窗口不算。
