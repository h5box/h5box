# 浏览器的轻量能力：核实与取舍

> 状态：调研（2026-11-22）；第一批已做（2026-11-23）：G 的指针锁与全屏、F 的全屏键盘锁、B 的 `box.persistStorage()`、frame 的
> `FrameOptions.allow`（见各节与 [display.md](display.md)“指针锁、全屏与键盘锁”）；第二批已做（2026-11-23）：D 的输入法与按需的 CJK 字体层
> （[display.md](display.md)“输入法”、[images.md](images.md)“字体”）。K 的串口已做（2026-12-06，[serial.md](serial.md)）。外部调研报告（2026-11-22，A–L 十二项加开放题 M）看不到本仓库、也没在真浏览器上跑过；
> 这里是逐条对照代码、一手来源与实测之后的结论。“核实”指看过来源或跑出了数，“推断”指没验证的判断，“未核实”指查不到或测不了。
> 版本基准：当前稳定版 Chrome 158、Firefox 160、Safari 27.2（MDN browser-compat-data 8.1.10，2026-11-19；下称 BCD）。
> 实测用的是 Playwright 1.63 带的 Chromium 153（无头时是 headless shell，不是完整浏览器）、Firefox 155、Linux 的 WebKit 26.6，
> 不等于桌面正式版：权限弹窗、声音设备、手势、后台节流都与真浏览器不同，表里分开写。

## 总表

“覆盖”写 BCD 的桌面起始版本（C Chrome、F Firefox、S Safari），“—”是不支持。“frame”指 `boot({ frame })` 的 iframe，默认只有
`sandbox="allow-scripts allow-same-origin allow-downloads"`（下载 11-27 起）、`allow="cross-origin-isolated"`（`src/api/frame.ts`）；嵌入方用 `FrameOptions.allow` 加
`pointer-lock`（进 sandbox）、`fullscreen`、`screen-wake-lock`、`autoplay`、`clipboard-write`（进 allow），2026-11-23 起；`serial`（进 allow）12-06 起。

| 项 | 结论 | 一句理由 | 覆盖 | 权限、frame 要的 | 改哪里 | 量级 |
| --- | --- | --- | --- | --- | --- | --- |
| A 编译缓存 | 观望 | Chromium 编译阶段只占 42–62 ms；这里的无头环境连普通 fetch 也写不出代码缓存，命中后的耗时没量到；每个程序多占 19.8 MiB | C 据外部报告有，无头里没复现；F、WebKit 的 Cache Storage 路径实测无 | 无 | `kernel/loader.ts` 的 `compileImage` | 1–2 KB（推断） |
| B 存储授权 | 已做：`box.persistStorage()` | OPFS 挂载的 `statfs` 早已用 `estimate()`；`persist()` 在 box 的存储所在的文档里调（frame 模式在 frame 里），卷的由嵌入方在自己页面上调 | `persist`/`estimate` 三家 | F 弹窗；C、S 不弹 | `api/link.ts`、`frame/frame.ts` | `h5box.js` +0.8 KB（gzip 0.2） |
| C 后台标签页 | 已有 | 卷早就 1 秒 / 5 秒落盘，转后台与 `pagehide` 立即落盘 | `freeze`、`wasDiscarded` 只有 C | 无 | — | 0 |
| D 输入法 | 已做：`zwp_text_input_v3`、光标处的隐藏 textarea；CJK 字体层按需 | 三家用同一条路；焦点在屏幕内算有键盘（原型核实）；EditContext 只有 C，以后再说 | textarea 与 `composition*` 三家都有；EditContext：C121 | 无（frame 里照常，不要新的 `allow`） | 合成器 `display/textinput.ts`，页面 `display/page.ts`；foot 重编；`tools/toolchain/fonts-cjk.mjs` | 按需的 `display.js` +5.4 KB、`screen.js` +2.2 KB（gzip 1.7、0.9）；字体层 7.2 MB 不进默认镜像 |
| E 本机字体 | 不做 | 只有桌面 Chromium，要弹窗，指纹面大 | C103 | `allow="local-fonts"` | — | — |
| F 键盘 | 全屏键盘锁已做（随 G）；布局识别观望 | `requestFullscreen({ keyboardLock })` F151、S26.4 有，C 用 `keyboard.lock()`；`getLayoutMap` 只有 C | 见正文 | `keyboard.lock()` 只在顶层 | `display/page.ts` | 含在 G 里 |
| G 指针锁、全屏、手柄 | 指针锁与全屏已做；手柄后做 | 三家桌面都有；frame 由嵌入方用 `allow` 开 | 指针锁三家；全屏 C71 F64 S16.4 | frame：`allow: ['pointer-lock', 'fullscreen']` | 合成器两个协议、`display/page.ts`、`api/frame.ts` | 按需的 `display.js` +4.4 KB、`screen.js` +3.0 KB（gzip 1.2、0.9） |
| H 拖放与剪贴板 | 已做：拖入（文件、文件夹、文字）与图片粘贴；拖出、图片写进系统剪贴板不做 | `drop` 与 `paste` 事件不要权限（frame 里照常，实测）；拖出没有跨浏览器的路 | `webkitGetAsEntry` 三家；`ClipboardItem` C76 F127 S13.1 | 无（拖入、粘贴都不要新的 `allow`） | 合成器 `display/dnd.ts`、`clipboard.ts`，页面 `display/page-drop.ts`，只读 Blob 挂载；`sdl3-demo` 重编 | 按需的 `display.js` +7.8 KB、`screen.js` +2.5 KB（gzip 2.6、0.9）；`kernel.worker.js` +0.4 KB（gzip 0.1） |
| I 声音 | 做：先播放 | AudioWorklet 收共享内存三家实测都行；SDL3、FFmpeg 的 OSS 后端认 Linux 的头文件（我们 sysroot 里有没有未核实） | AudioWorklet C66 F76 S14.1 | 要手势；隐藏的 frame 起不了声 | 内核 `/dev/dsp`、页面 Worklet；SDL3、FFmpeg 重编 | 3–5 KB（推断） |
| J 小件 | 常亮已做（随显示）；通知观望；画中画不做 | 常亮走 Wayland 的 idle-inhibit，SDL3 默认就用（核实） | Wake Lock C84 F126 S16.4 | frame：`screen-wake-lock` | 合成器一个协议，页面 `display/wake.ts` | 按需的 `display.js` +1.0 KB、`screen.js` +1.2 KB（gzip 0.3、0.4） |
| K 外设 | 串口已做：`/dev/ttyUSB<n>`（[serial.md](serial.md)）；摄像头不做 | 串口 C89、F151 有，S 没有；真设备待测 | 串口 C89 F151 | frame：`allow: ['serial']`；F 要装站点权限附加组件 | 驱动 `serial/`（按需的 `serial.js`），内核入口 `kernel/serial.ts`，页面 `api/serial.ts`、`serial/page.ts` | 常驻 +1.8 KB（gzip 0.7）；按需的 `serial.js` 15.4 KB、`serial.page.js` 2.5 KB |
| L Wasm 选项 | SIMD 已在用（FFmpeg、DeckCraft）；extended-const 可试；tail-call、exnref 不开 | Binaryen 132 的 Asyncify 遇 `return_call` 直接报错、遇 `try_table` 崩溃（实测）；SIMD128 需 Chrome 91、Firefox 89、Safari 16.4 | 四项三家都有 | 无 | 工具链 | 0 |
| M1 主题偏好 | 观望 | 盒里没有 D-Bus，没有不改程序就能用的 Linux 接口 | 三家 | 无 | — | — |
| M2 媒体键 | 观望（随 I） | 要先有声音 | C73 F82 S15 | 无 | — | — |
| M3 Web MIDI | 不做 | S 没有、F 要附加组件；Linux 程序多走 ALSA 序列器，不读 `/dev/midi`（推断） | C43 F108 | `midi` | — | — |
| M4 屏幕采集 | 不做 | 要 V4L2 整套，逐帧拷贝，用处少 | C72 F66 S13 | `display-capture` | — | — |

推荐的先后：G（含 F 的全屏键盘锁）→ I 的播放 → H → D → J 的常亮；K1 有人要时做成按需插件。

要用户定的事：

1. （已定，11-23）G、F、I、J：frame 的这些权限默认不开，由嵌入方用 `FrameOptions.allow` 打开（已做）。
2. I：先只做播放（不弹麦克风）可以吗；接受重编 SDL3（开 AUDIO、OSS）与 FFmpeg（开 OSS 输出）进程序包吗。
3. （已定，11-23）B：加 `box.persistStorage()`（已做）。
4. （已定，11-23）D：输入法提前到浏览器能力第二批（已做）。
5. A：值不值得安排一次有界面的 Chrome 上的人测；不安排就一直观望。

## 实测

本机 Chromium 153；Firefox 155、WebKit 26.6 在工作站的容器里（两个核、无网络）。“顶层”是跨源隔离的页面，“frame”是与 h5box
同属性的跨源 iframe，“frame+”另加 `allow-pointer-lock` 与 `fullscreen; clipboard-write; screen-wake-lock; autoplay` 等。

| 测试项 | Chromium 153 | Firefox 155 | WebKit 26.6 |
| --- | --- | --- | --- |
| `WebAssembly.validate`：SIMD、relaxed-SIMD、extended-const、tail-call、旧 EH、exnref、多内存、memory64；JSPI | 全有 | 全有 | 全有（Safari 正式版按 BCD 到 27.3 才有 relaxed-SIMD、多内存、memory64） |
| Worker 里编 python3（20.7 MB，`compileStreaming`）：第一次 / 重开后缓存里有 | 46–61 / 56–64 ms | 244 / 225 ms | 331 / 385 ms |
| 编 ffmpeg（26.9 MB，`WebAssembly.compile`，对照） | 62–78 ms | 256–257 ms | 128–167 ms |
| Cache Storage 里放 20.7 MB 后的 `usage` | 19.8 MiB | 9.4 MiB | 19.8 MiB |
| `estimate().quota`：顶层 / 跨源 frame | 10 / 10 GiB | 3.1 GiB / 没测成 | 0.98 / 0.10 GiB |
| AudioWorklet 经 `processorOptions` 与 `port` 收 SharedArrayBuffer，两边看得见对方写的 | 是 | 是 | 是 |
| 不点就 `resume()`：顶层 / frame / frame+ | running / suspended（frame 里点一下才 running）/ running | 顶层一直 suspended，点了也是（推断：容器里没有声音设备）；frame 没测成 | 都 running |
| 点击后全屏：顶层 / frame / frame+ | 成 / 权限策略拦 / 成 | 成 / 没测成 | 成 / 权限策略拦 / 成 |
| 点击后指针锁：顶层 / frame / frame+ | 成 / 沙箱拦 / 成 | 成 / 没测成 | 成 / 沙箱拦 / 成 |
| 指针锁带 `unadjustedMovement`（Linux 的无头） | `NotSupportedError` | `NotSupportedError` | `NotSupportedError` |
| `requestFullscreen` 读不读 `keyboardLock` 选项 | 不读 | 读 | 不读（Linux 构建） |
| `keyboard.lock`、`getLayoutMap`、EditContext、`queryLocalFonts` | 有 | 无 | 无 |
| 点击后写 PNG 进剪贴板：顶层 / frame | 拒（无头没授权）/ 权限策略拦 | 成 / 没测成 | 成 / 成 |
| Wake Lock：顶层 / frame | 拒（无头没授权）/ 权限策略拦 | 成 / 没测成 | 成 / 权限策略拦 |
| `navigator.serial`：页面 / 专用 Worker | 有 / 有 | 有 / 有 | 无 |
| `storage.persist()`（11-23）：顶层 / frame | false / false | 3 秒没有答复（弹窗）/ false | false / false |
| `documentPictureInPicture`、`requestMIDIAccess` | 有 | 有 | 无 |
| `freeze` 事件、`wasDiscarded`、Storage Buckets | 有 | 无 | 无 |
| `MediaStreamTrackProcessor`：页面 / 专用 Worker | 有 / 无 | 无 | 无 |

本机 4 核、工作站的容器 2 核，编译的毫秒数只在同一列里比。Firefox 的跨源 iframe 在 Playwright 里一直没开始载入（地址是空的），
frame 一栏没测成，原因没查。

## A. 编译结果的持久缓存（观望）

- 现状（核实）：内核在自己的 Worker 里对 `prepareModule` 改写后的字节调 `WebAssembly.compile`（`kernel/loader.ts` 的
  `compileImage`），按 inode 缓存在内存；`dlopen` 在进程 Worker 里同步 `new WebAssembly.Module`（`runtime/dl.ts` 的 `compile()`），
  编好的模块交回内核，内核留给别的进程（`kernel/dl.ts`，最多 256 个、64 MiB）。内核 Worker 已有 Cache Storage（`worker.web.ts` 的
  `openCache`），只放镜像的压缩块（`fs/image.ts` 的 `ChunkCache`）。
- 原型（核实，脚本不入库）：在内核 Worker 前面垫一段，把 ≥ 128 KiB 的 `WebAssembly.compile` 改成“按 SHA-256 的同源地址
  `cache.put` 再 `compileStreaming(cache.match())`”，对照组是现状、每次换地址（必不命中）。持久的配置目录，冷热之间整个浏览器关掉
  重开，各 3 轮，跑 `python3 -c pass` 与一段 json/re 的负载：

  | Chromium 153 | 现状 | 同一地址（第二次启动时在缓存里） | 每次换地址 |
  | --- | --- | --- | --- |
  | 编 python3（20.7 MB） | 42–62 ms | 49–70 ms，另加 SHA-256 27–28 ms | 44–63 ms |
  | 重开后第一次 `python3 -c pass` | 608–645 ms | 688–773 ms | 698–828 ms |
  | 存储（`estimate().usage`） | 7.5 MiB（镜像的块） | 27.3 MiB（多 19.8 MiB，第二次启动不再增长） | 每次加 19.8 MiB |

  另用合成模块（209 KB，64 个热函数）分别走普通 `fetch`（HTTP 缓存）与 Cache Storage、主线程与 Worker，三次重开：配置目录里
  `Code Cache/wasm` 与 Cache Storage 都没有长出代码缓存，强制全量 TurboFan、换完整的 Chromium（新无头）跑普通 `fetch` 也一样。
  连对照的普通 `fetch` 都没写出，说明这套无头环境看不到代码缓存（原因未核实；V8 现在的门槛是 1,000 字节顶层代码、静默 2 秒，
  `flag-definitions.h`），所以上表**不能**说明这个做法没用，只说明：编译阶段本身只占几十毫秒，多占 19.8 MiB，现算摘要 27–28 ms。
  重开后第一次 `python3 -c pass` 的 600 多毫秒里（第二次只要 63–120 ms），读镜像、`prepareModule`、Python 读库、函数第一次被调时的
  懒编译各占多少没拆开量；缓存能省的只是最后一项里热函数的部分（外部报告说 V8 只缓存 TurboFan 编出的热函数，未另查）。
- `dlopen` 预编译（核实）：进程 Worker 在系统调用里是阻塞的，收不到内核发来的 `Module`；要收就得 Asyncify 展开回事件循环
  （`process.ts` 的展开循环现在只为 fork 与 setjmp，不回事件循环），还要把 `dl_open` 加进 Asyncify 的导入表、让调用链全插桩。
  而同步编译几乎只是校验（dynamic-loading.md：1.1 MB 的 SQLite 1.6–3 ms），内核又已把编好的模块给后来的进程。不值得。
- Asyncify：缓存不改模块内容，对 Asyncify 过的模块没有影响（推断，原型里 python3 照常跑）。
- Firefox、WebKit（核实）：没有给 Cache Storage 的代码缓存，重开后编 python3 同样慢（F155 244 → 225 ms，WebKit 331 → 385 ms，
  见“实测”）；Firefox 有把 Wasm 代码存进 HTTP 缓存的实现（SpiderMonkey 通讯 94–95），今天是否默认开、对 Cache Storage 起不起作用
  未核实。这两家编得慢，但慢在编译本身，缓存帮不上。
- 要再判断：在有界面的 Chrome 上先用普通 `fetch` 确认 `Code Cache/wasm` 会长，再测 Cache Storage 这条路与上表的负载（见“要人测的”）。
  真要做时缓存键用镜像块已有的 SHA-256 而不是现算，只缓存钉了摘要的镜像里的程序。

## B. 存储配额与持久授权（已做：`box.persistStorage()`）

- 核实（MDN 配额页，2026-11-22）：Chromium 每源 60% 磁盘、全局 80%；Firefox 尽力模式 10%（站点组 10 GiB），持久后 50%（上限
  8 TiB）；WebKit 浏览器 60%、全局 80%，跨源 frame 约为父页面的 1/10；Safari 七天没有交互的源，脚本写的数据会被清。`persist()`
  在 Firefox 弹窗，Chromium、Safari 按使用记录自动定、不弹窗。Storage Buckets 只有 Chromium（实测 C 有，F、WebKit 没有）。
- 已有（核实）：OPFS 挂载的 `statfs` 用 `estimate()`（`opfs.web.ts` 的 `usage`，`extfs.ts` 两秒刷新一次），`df` 看得到；卷有自己的
  `size`（默认 4 GiB），不该换成源的配额；全仓库没有调 `persist()`。
- 外部报告漏了的（核实）：卷的存放处由嵌入方给，IndexedDB 在嵌入方页面的源上；frame 模式下 OPFS 挂载与镜像缓存在 frame 的源上。
  所以 `persist()` 要分两处调：卷的由嵌入方在自己页面上调（不必经 h5box），frame 源上的只有 frame 文档能调。
- 做了（2026-11-23）：`box.persistStorage(): Promise<boolean>` 在 box 的存储所在的文档里调 `navigator.storage.persist()`，返回浏览器的答复：
  页面模式在页面上，frame 模式经控制端口由 frame 文档调（不设时限：Firefox 先问用户）；精简 box 同一套；Node 下为 true（宿主的文件与
  内存没有谁会清）；没有 `navigator.storage`（不是安全上下文）时 `EOPNOTSUPP`。卷的存放处仍由嵌入方在自己页面上调。实测（无头，浏览器步骤
  `97-display-lock.mjs` 与原型）：Chromium 顶层与跨源 frame 都答 false（无头没有使用记录），WebKit 也是 false，Firefox 顶层一直没有答复
  （弹窗，Playwright 不答），跨源 frame 里当即答 false（不弹窗；Playwright 够不着那个文档，没核对它的 `persisted()`）。
- 实测配额（无头的数，只看比例）：WebKit 顶层 0.98 GiB、跨源 frame 0.10 GiB，正是上面的 1/10；所以 frame 模式在 Safari 上 OPFS 与镜像
  缓存只有顶层的 1/10。status.md 里“WebKit 的 OPFS 配额约 1000 MB”与这次顶层量到的 0.98 GiB 一致。

## C. 后台标签页（已有）

- 已有（核实，volumes.md）：改动后安静 1 秒或满 5 秒落盘；页面转入后台（`visibilitychange` 到 `hidden`）与 `pagehide` 立即落盘
  （`api/h5box.ts`）；关页丢的是最后一次提交之后的。外部报告建议的“周期增量刷盘”就是这个。
- 核实（Chrome 博客）：Chrome 133 起省电模式下，整组页面隐藏且静音超过 5 分钟、又耗 CPU 的会被冻结；豁免含会议、外设（串口等）、
  持有挡住组外操作的 Web Lock 或 IndexedDB 连接。`freeze`/`resume`、`document.wasDiscarded` 只有 Chromium（实测 F、WebKit 没有）。
- 不做：转后台已经落盘，冻结发生在其后；`freeze` 时再落一次只省下极少的情况。后台跑长任务会被冻结这件事写给嵌入方，h5box 不做
  隐式保活（不放无声音频、不为此持锁）。
- 要人测：真浏览器里切到后台 10 分钟，看内核 Worker 的节拍与卷的落盘（无头的浏览器不节流后台，测不出）。

## D. 输入法（已做，浏览器能力第二批）

- 核实：EditContext 只有 Chromium 121+（BCD；实测 C 有，F、WebKit 没有）。gui.md 已定的路线是在光标处放隐藏的 `<textarea>` 收
  `composition*`，经 `zwp_text_input_v3` 给客户（SDL3 会找它，display.md）。外部报告建议 Chromium 走 EditContext 的双路径，
  可作后续增强，不是必要。
- 做了（2026-11-23，display.md“输入法”）：合成器实现 `zwp_text_input_manager_v3` 与 `zwp_text_input_v3`（随键盘 enter、leave，一个座位启用
  一个，preedit、commit、done；不发 `delete_surrounding_text`）；有客户启用时页面在屏幕的 shadow root 里、它的光标矩形处放一个看不见的
  textarea，组字成 preedit、结束成提交，没有时收掉；无头时 `box.display.input()` 的 `text`、`preedit` 事件；foot 重编打开输入法；CJK 字体
  （Noto Sans SC）做成按需的层（images.md“字体”）。frame 里照常，不要新的 `allow`。
- 焦点（原型核实，工作站上 Playwright 的三种浏览器，页面与跨源 frame）：焦点从屏幕元素移到同一 shadow root 里的 textarea 时，屏幕元素
  照样收到 `blur` 与 `focusout`，`relatedTarget` 是 textarea。所以接法是听 `focusout`，去处是屏幕元素或 textarea 都不算失焦；原来的推断
  （“焦点在屏幕内”算有键盘）成立，但不能再按屏幕元素的 `blur` 松开按键。textarea 有焦点时粘贴的三种键三家都来 `paste`、指针锁与全屏照常
  （WebKit 无头本来就锁不住指针）。
- 按键与文字不重复：组字中的键与开始组字的键（`keyCode` 229）不发给程序；别的键照旧经 `wl_keyboard`，且 `preventDefault`，不进 textarea。
  Firefox 在 `compositionend` 之后还有一个 `insertCompositionText` 的 `input`（Playwright 的 `insertText` 在 Firefox 里就是一次组字，实测），
  不算新的字。
- 程序一侧：`text-input-v3` 的偏移是 UTF-8 字节、浏览器是 UTF-16，换算只在合成器的 `textinput.ts`，有单元测试（代理对、组合字符）。
- 未核实：Safari 的 `compositionend` 早于 `keydown`（外部报告，WebKit bug 165004）：Linux 的 WebKit 无头里没有输入法，测不了；那时的
  Enter 是 `keyCode` 229，按上一条不发（推断），浏览器步骤只用页面里造的事件核对了页面的处理。
- 要人测：中文拼音、日文、韩文输入法在三家各打一段，看候选框位置与 Enter 确认时是否多送一个回车；表情面板、听写、手机软键盘（见“要人测的”）。

## E. 本机字体（不做）

- 核实：`queryLocalFonts()` 只有桌面 Chromium 103+（BCD；实测 C 有，F、WebKit 没有），要用户手势与弹窗，跨源 frame 要 `local-fonts`。
  继续用按需下载的字体层。

## F. 键盘（全屏键盘锁已做，随 G；布局识别观望）

- 外部报告有误（核实）：它说 Firefox 不支持键盘锁。Firefox 151 起 `requestFullscreen({ keyboardLock: 'browser' })` 可用（发布说明；
  实测 F155 读取了这个选项），Safari 26.4 起也有（WebKit 博客：Esc 要按住 1.5 秒才退出；Linux 的 WebKit 26.6 不读，实测）；
  Chromium 没有这个选项（实测 C153 不读），用 `navigator.keyboard.lock()`，规范规定只能在顶层调用，否则 `InvalidStateError`（WICG 草案 §2.2.1）。
- 做了（2026-11-23，display.md“指针锁、全屏与键盘锁”）：程序请求全屏（`xdg_toplevel.set_fullscreen`）且有手势时，页面全屏并加键盘锁
  （C 用 `lock()`，F、S 用选项），退出全屏时解除。frame 里 `lock()` 不行（实测 `InvalidStateError`，记日志）；选项在 iframe 里行不行仍未核实
  （Playwright 的 Firefox 不往跨源 iframe 送输入）。键盘锁下 Ctrl+W、Esc 是否进盒，无头的浏览器测不了，要人测。
- 布局识别：`getLayoutMap()` 只有 Chromium（BCD；实测 C 有，F、WebKit 没有）；键表现在只有 US（display.md）。先加别的键表并让人选，再说识别。

## G. 指针锁、全屏、手柄（前两项已做，手柄后做）

- 核实：指针锁三家桌面都有；`unadjustedMovement` C88、F152、S18.4（BCD，外部报告说 Safari 没有，不对），但 BCD 注明 Chromium 在
  Linux 上不支持，实测三家在 Linux 的无头里都以 `NotSupportedError` 拒绝（只有 Chromium 有 BCD 的 Linux 注记，另两家可能出自
  无头），所以要先试带选项、失败再不带。全屏 C71、F64、S16.4（iPhone 没有）。
- frame（核实，Chromium 与 WebKit 实测）：现在的属性下全屏被权限策略拦、指针锁被沙箱拦（display.md 也写了“没有指针锁与全屏”）；加
  `allow-pointer-lock` 与 `allow="fullscreen"` 后都成功。Firefox 的 frame 没测成（见实测）。
- 做了（2026-11-23，display.md“指针锁、全屏与键盘锁”）：合成器通告 `zwp_relative_pointer_manager_v1` 与 `zwp_pointer_constraints_v1`
  （lock 做全；confine 如实不支持：浏览器限不住真指针），页面在人按下的手势里锁指针（先带 `unadjustedMovement`，失败再不带），把
  `movementX/Y` 送成相对移动，锁上与放开都告诉客户；frame 里由嵌入方用 `allow` 开，没开时客户拿不到锁、日志说怎么开。raylib（GLFW）的
  `DisableCursor()` 不改就用上。实测补充（2026-11-23 的原型 `g9/proto-1.log` 与浏览器步骤）：三家的 `requestPointerLock()` 都返回 promise，
  不加速的那次失败时也发 `pointerlockerror`；Chromium 在几次很快的锁与放开之后再要被拒（`NotAllowedError`：“Too many pointer lock requests in a short window of time”，窗口多长
  没量）；Playwright 的 WebKit 这一回在顶层也
  锁不住（`WrongDocumentError`：窗口没有焦点），与 11-22 的“成”不同，原因没查；无头里 Esc 不放开锁，锁着时真鼠标报的移动量不是鼠标的。
- 手柄：内核还没有 `/dev/input/event*`，我们的 SDL3 关了 JOYSTICK（`build-wayland.sh`），SDL 的 evdev 要的 ioctl 比外部报告列的多；
  Firefox 没有震动。等有人要再做。Chromium 的 frame 默认就允许 `gamepad`（实测的 `featurePolicy`）。

## H. 拖放进窗口、富剪贴板（拖入与粘贴图片做）

- 核实：`DataTransferItem.webkitGetAsEntry` 三家都有，`getAsFileSystemHandle` 只有 Chromium；`ClipboardItem` C76、F127、S13.1；
  `ClipboardItem.supports` C121、F127、S18.4；`clipboard.read()` C 要授权、F 弹粘贴按钮（BCD 注）。拖出到桌面没有跨浏览器的办法。
- 原来（核实，display.md）：只有文本剪贴板，经 `paste` 事件读（不要权限）、`execCommand('copy')` 写；拖放不做（`start_drag` 立刻取消）。
- 怎么接（动手前的想法）：`drop` 拿到的文件经现有的只读 Blob 挂载放进盒里，合成器发 `wl_data_offer` 的 `text/uri-list`；粘贴图片仍走 `paste` 事件
  （`clipboardData` 带图片，三家都免权限，推断）；写图片进系统剪贴板要 `navigator.clipboard.write`，
  Chromium 的 frame 里被权限策略拦（实测；WebKit 的 frame 里没拦），要 `clipboard-write`。
- 做了（2026-11-23，浏览器能力第四批，display.md“拖入”“剪贴板”）：合成器照 Wayland 的拖放把盒外拖来的东西交给指针下的程序（enter、motion、
  leave、drop，offer 的类型与第 3 版的 action 协商，`dropEffect` 跟着程序接不接受），文件每次放下一个只读的 Blob 挂载
  （`/run/user/0/drop/N`，按需读，留最近 16 次），文件夹经 `webkitGetAsEntry` 连同空目录；文字给五种文本类型。粘贴的图片按浏览器给的类型
  （不转码，至多 64 MiB）成为盒里选区的又一个类型，程序要时才读。`box.display` 的 `readClipboard(type)`、`writeClipboard({ 类型: 字节 })`、
  `input()` 的 `drop`。拖入默认开，`attach(el, { drop: false })` 关（同 `clipboard` 的约定）。图片写进系统剪贴板、拖出不做（以后）。
- 推断的两处核实了（原型 `g11/proto/` 与浏览器步骤 `99-display-drop.mjs`，工作站与本机）：拖入、粘贴不要权限，跨源 frame 里照常（不要新的
  `allow`）；拖进来的文件交给内核 Worker 不复制（File 经 MessagePort），在盒里按需读：Node 里放下 96 MiB 的文件，读完回收之后宿主多占 0。
  测不了的：Firefox 155、WebKit 26.6 的无头剪贴板经粘贴给不出图片（`clipboard.write` 成功，粘贴键来的 `paste` 里没有文件），只能用页面里造的
  事件核对页面的处理；Chromium 的粘贴把图重新编成 PNG（字节变了、像素相同）。拖入在无头里只有 Chromium 能造出浏览器自己的拖动（CDP 的
  `Input.dispatchDragEvent`，非 ASCII 的文件名给不出文件）；Firefox、WebKit 用页面里造的 `DragEvent`（页面造的 DataTransfer 在这两家
  `webkitGetAsEntry()` 有条目，Chromium 是 null）。
- 要人测：真桌面拖文件、文件夹（大的、很多的）、别的程序与页面的文字与图片进来，看光标与内容；三家粘贴截图（见“要人测的”）。

## I. 声音（做：先播放）

> 状态（2026-11-23）：播放已做，见 [audio.md](audio.md)：内核的 `/dev/dsp`（OSS），每个流一个按其采样率的 AudioContext 与
> AudioWorklet，环在共享内存里；SDL3 开 OSS、FFmpeg 开 `oss` 输出重编；`box.audio` 给状态、`resume()`、音量。下文是动手前的调研，
> 与做法不同处以 audio.md 为准（没手势时按真实速率丢弃、frame 的 `autoplay`、Firefox 无头起不来的原因都已实测）。

- 浏览器（核实）：AudioWorklet C66、F76、S14.1。三家实测 Worklet 都从 `processorOptions` 与 `port` 收到了 SharedArrayBuffer、
  双方写的对方看得见；三家的渲染量子都是 128（Firefox 是在起了声音设备的容器里量的）。AudioContext 要手势：Chromium 的跨源
  frame 里没有手势时一直 `suspended`，在 frame 里点一下就 `running`；所以屏幕接在页面上时没问题，没接（frame 隐藏）的 box 起不了声，
  除非嵌入方委派 `autoplay`（无头浏览器的自动播放规则比桌面宽，WebKit 无头里不点也能起，要人测）。
- 程序的后端（核实，以源码为准）：

  我们工具链的 sysroot 里两个都有（核实，`h5box-toolchain:g5`：musl 的 `sys/soundcard.h` 经 `bits/soundcard.h` 引 Linux UAPI 的
  `linux/soundcard.h`），SDL 的 `CheckOSS` 与 FFmpeg 的 `configure` 都认；下表是对上游源码与 Linux 头文件的核对。

  | 程序 | Linux 上的 OSS | 我们要做的 |
  | --- | --- | --- |
  | SDL3 3.4.20 | 有 `src/audio/dsp`，Linux 上默认关（`SDL_OSS_DEFAULT` 在 Linux 为 OFF） | 我们的构建关了 AUDIO 与 OSS，重编时开 `-DSDL_AUDIO=ON -DSDL_OSS=ON` |
  | FFmpeg 9.0.2 | `oss` 输入输出设备，有 `sys/soundcard.h` 就编进去，只用 S16 | 我们的构建 `--disable-outdevs`，要加 `--enable-outdev=oss` |
  | miniaudio 0.11.25（raylib 6.2 带的） | 没有：OSS 只在 FreeBSD、DragonFly 定义，还用 OSSv4 的 `SNDCTL_SYSINFO`，Linux 头文件里没有 | 改它的平台判断或给 raylib 写 Custom 后端（外部报告说定义 `MA_ENABLE_OSS` 即可，不对） |
  | mpv 0.42.0 | `ao_oss` 只认 OSSv4（要 `SNDCTL_DSP_HALT`），且只在 GPL 构建 | Linux 头文件编不出；走别的输出 |
  | PortAudio 19.7.0 | autotools 的 `--with-oss` 认 `linux/soundcard.h`；CMake 在这一版没有 OSS 选项 | 用 autotools 编 |

- 最小 ioctl 集（核实，取各程序源码的并集，Linux `soundcard.h` 里都有）：SDL3 与 FFmpeg 用 `GETFMTS`、`SETFMT`、`CHANNELS`、
  `STEREO`、`SPEED`、`SETFRAGMENT`、`GETOSPACE`、`GETISPACE` 八个，外加 `O_NONBLOCK` 与 `poll`；PortAudio 另要 `GETBLKSIZE`、
  `SETDUPLEX`、`SETTRIGGER`、`GETOPTR`、`GETIPTR`、`GETODELAY`、`POST`。格式先只给 S16LE 与 U8（Linux 头文件没有 `AFMT_FLOAT`）。
- 怎么接（推断，做法见 audio.md：环由内核建、`write` 照常经系统调用通道拷进去；Firefox 无头里 AudioContext 起不来是因为容器里没有声音设备，
  核实：起 PulseAudio 的空设备后不点也 `running`）：照 `/dev/gpu`：程序 `open("/dev/dsp")` 时内核经平台向页面要一个 AudioWorklet，环在内核建的 SharedArrayBuffer 里，
  `write()` 从进程内存拷进环（内核线程上一次拷贝），Worklet 每个量子取样；`GETOSPACE` 报环的空位。没手势前写进来的按真实速率丢弃
  并提示点一下，免得程序卡住。录音（`getUserMedia`，frame 要 `microphone`）以后再说。
- 开销：不打开 `/dev/dsp` 时零；Worklet 线程是浏览器的实时线程。

## J. 小件

- 常亮（已做，2026-11-23，浏览器能力第四批，display.md“常亮”）：Screen Wake Lock C84、F126、S16.4。Linux 的图形程序（如 SDL3）用 Wayland 的
  `zwp_idle_inhibit_manager_v1` 表达“别熄屏”，合成器通告它，显示着的窗口有抑制器时 `WindowInfo.inhibitsIdle`，页面这时
  `wakeLock.request('screen')`、没有了就放、隐藏后再可见时再要，比外部报告的 `/dev/wakelock`（不是 Linux 接口）好。frame 要 `screen-wake-lock`
  （实测：C、WebKit 不开时被策略拦，WebKit 的消息是 `'screen-wake-lock' is not allowed by Feature-Policy`；开了 WebKit 拿到，C 的无头报权限）。
  拿不到时日志说怎么开。SDL3 默认就要（核实：`SDL_HINT_VIDEO_ALLOW_SCREENSAVER` 默认 0，Wayland 驱动给每个窗口建抑制器），所以开着 SDL
  程序页面就要常亮。实测：Playwright 的无头 Chromium（headless shell）一律拒（`Wake Lock permission request denied`，CDP 授权
  `wakeLockScreen` 也不行；完整版 Chromium 的新无头授权之后能拿到），Firefox 155、WebKit 26.6 顶层都给。
- 通知（观望）：frame 里请求不了权限（外部报告引 MDN，未核实）；页面模式可做，盒里的 `notify-send` 要 D-Bus 或自写的桩。
- Document Picture-in-Picture（不做）：C116、F151 桌面有（核实；外部报告这个版本号对），Safari 没有；外部报告说 iframe 里不能用（未核实）。

## K. 可选外设

- 串口（已做，2026-12-06，见 [serial.md](serial.md)）：Web Serial C89、F151（核实：F151 发布说明，要装自动生成的站点权限附加组件）；
  Safari 没有。`WorkerNavigator.serial` C、F 都有（实测内核那种专用 Worker 里有 `navigator.serial`），授权过的口内核 Worker 直接开
  （Chromium 158 实测）；`requestPort()` 要页面上的手势，frame 里要 frame 自己文档里的（frame 浮一条让用户点）。接到内核的 `Tty` 成
  `/dev/ttyUSB<n>`；参数只能在 `open()` 时给，改波特率、帧格式、硬件流控要关了重开（核实）。按需加载，不用的页面不碰 `navigator.serial`。
  pyserial 3.5 自带的测试在盒里接假口全过；esptool 5.7 用 `--no-deps` 装得上（`cryptography` 装不上、它不用）。真开发板待测。
- 摄像头（不做）：`MediaStreamTrackProcessor` Firefox 没有，Chromium 只在 Window 上（BCD；实测 Worker 里 C、F 都没有）；V4L2 整套太重。
- 12-05 重估（用户问 `/dev/ttyUSB0`、`/dev/video0`、`/dev/video1`，随后定往后放；都是估计，没做原型）：串口值得做，内核 tty 补波特率与
  DTR/RTS（esptool 靠它进烧录模式），pyserial 是纯 Python 不用重编，约 2–3 天，要真设备测。摄像头做得了：帧在页面里取
  （`<video>` 加 `VideoFrame`，不靠 `MediaStreamTrackProcessor`）交给内核，照 `/dev/webcodecs` 一帧一次拷进程序内存；V4L2 的 mmap 流式
  接口约 15 个 ioctl 仍是大头，约 4–6 天；盒里现在没有用摄像头的程序（FFmpeg、SDL3 编的时候关了，OpenCV 没编），有具体用途再做。

## L. Wasm 的编译选项

- 支持（核实，BCD，与外部报告一致）：SIMD C91 F89 S16.4；extended-const C114 F112 S17.4；tail-call C112 F121 S18.2；exnref
  C137 F131 S18.4。另：relaxed-SIMD F146 起有（实测 F155 与 Linux 的 WebKit 26.6 都有），Safari 27.3 起有 relaxed-SIMD、
  多内存与 memory64（BCD，27.3 还是测试版）。JSPI 三家当前稳定版都有了（C137、F153、S27），与“同线程内核等 Wasm 栈切换”的
  旧决定有关，另议。
- Binaryen 132（核实，`asyncify` 实测加源码）：`try_table` 在 Asyncify 的 Flatten 里 `WASM_UNREACHABLE`（`Flatten.cpp:231`），进程中止；
  `return_call` 遇上 `Fatal() << "tail calls not yet supported in asyncify"`（`Asyncify.cpp:636`）。外部报告说 tail-call 有专门处理、
  可实测后开，不对：我们的程序都过 Asyncify，开 `-mtail-call` 就过不了 prepare-wasm。旧的 `try`/`catch`、extended-const 的全局初值、
  SIMD 局部变量都能过 Asyncify；`src/wasm/module.ts` 的常量表达式也认 extended-const 的加减乘。
- 结论：`-msimd128` FFmpeg（[toolchain.md](toolchain.md)）与 DeckCraft（`-C target-feature=+simd128`，[toolchain-rust.md](toolchain-rust.md#deckcraft)，需 Chrome 91、Firefox 89、Safari 16.4）已默认开，别的包要开先量；extended-const 只省 PIC 库的几条重定位，量了再说；tail-call、exnref
  在 Asyncify 被换掉之前都不开。

## M. 开放题

- M1 主题与无障碍偏好（观望）：三家都有 `prefers-*`，但 Linux 程序读的是 XDG Portal（D-Bus）或各自的配置，盒里没有 D-Bus；只能在启动时
  给环境变量，接不成“跟随”。外壳自己可以跟随（DOM 的事，不涉及盒里）。
- M2 媒体控制（Media Session，观望）：C73、F82、S15；有了 I 再看，媒体键要内核的输入设备。
- M3 Web MIDI（不做）：Safari 没有；Firefox 108 起要附加组件（BCD 注）；Linux 上的 MIDI 程序多用 ALSA 序列器，不读 `/dev/midi`（推断）。
- M4 屏幕采集（不做）：Android 没有、要 V4L2 与逐帧拷贝，用处少。
  12-05 重估：与摄像头是同一个设备实现、只是帧的来源不同（`getDisplayMedia`，每次要用户选、手机上没有），摄像头做了之后约多 1 天；
  要录的若是盒子自己的桌面，不走这条路（合成器本来就有整屏画面，不用浏览器授权）。用户定往后放。

## 要人测的

| 项 | 怎么测 |
| --- | --- |
| C 后台 | 三家桌面版开演示页、挂卷，切到别的标签页 10 分钟：看内核日志的时间戳断档、切回后 `volumeStatus()`；Chrome 开省电模式再测一次冻结 |
| D 输入法 | 三家桌面版各用中文拼音、日文、韩文输入法在 foot（程序包 apps-g10b，镜像点名 foot 与 `fonts-noto-sans-sc`）与 `sdl3-demo` 里打字：候选框在不在光标下、跟不跟光标；选词的 Enter、空格、数字键有没有多送一个键（尤其 Safari）；组字中点一下屏幕、切走再回来；表情面板与听写；iOS、Android 的软键盘（整词、退格、`inputmode`）；frame 模式下同样一遍 |
| F、G | 三家桌面版，`raylib-demo`（程序包 apps-g9）：按 F 进全屏后按 Esc、Ctrl+W 看是否进程序（键盘锁）、按住 Esc 是否退出；按 L 后点一下锁住，用真鼠标看球跟着动（相对移动）、Esc 放开；Linux 之外的系统看 `unadjustedMovement` 是否当场成；frame 开了 `allow` 时 Firefox、Safari 的键盘锁 |
| H | 三家桌面版，页面与 frame：从桌面拖文件、多个文件、文件夹（大文件、很多小文件、中文名）进 `sdl3-demo`（程序包 apps-g11）与 Python 客户，看光标（接受的窗口上复制、拒绝与空处禁止）与盒里读到的内容；从别的页面、程序拖选中的字与图片；粘贴截图（Win+Shift+S、Cmd+Ctrl+Shift+4）后在 `sdl3-demo` 按 Ctrl+V 看 `paste image/png` |
| J 常亮 | 三家桌面版（页面，开了 `screen-wake-lock` 的 frame）：开着 `sdl3-demo` 不动超过系统的熄屏时间，屏幕不熄；按 F3 之后照常熄；切到别的标签页再切回，仍不熄 |
| I | 三家桌面版（有声卡）：页面与 frame 各点一下后放一段 WAV，量从 `write` 到出声的延迟与卡顿；隐藏的 frame 加 `autoplay` 能否起声 |
| A | 有界面的 Chrome：先确认普通 `fetch` 的 wasm 会写进 `Code Cache/wasm`；再用上文的原型比重开后第一次 `python3 -c pass` |
| K1 | 照 [serial.md](serial.md) 的“真设备清单”：ESP32-S3（固件的 CDC 口与 ROM 的 USB-Serial/JTAG 口）用 `microcom`、miniterm、只读的 `esptool`；MicroPython 板用 `mpremote`；USB 转串口线回环；Chrome 或 Edge，再 Firefox（装附加组件） |

## 来源（都在 2026-11-22 查看）

- MDN browser-compat-data 8.1.10（npm，构建于 2026-11-19）：文中“BCD”的版本号都出自这里。
- MDN Firefox 151、152 的开发者发布说明（mdn/content）：Document PiP、`keyboardLock` 选项、Web Serial；`unadjustedMovement`。
- WebKit 博客“WebKit Features for Safari 26.4”（webkit.org/blog/17862）：全屏键盘锁。
- WICG Keyboard Lock 编辑草案 §2.2.1（wicg.github.io/keyboard-lock）：`lock()` 只在顶层。
- Chrome for Developers“Freezing on Energy Saver”（2025-01-20）：Chrome 133 起的冻结条件与豁免。
- MDN“Storage quotas and eviction criteria”（mdn/content）：三家配额、`persist()` 弹窗、Safari 七天清理。
- SpiderMonkey Newsletter（Firefox 94–95）：Wasm 代码可存进网络缓存。
- V8 `src/flags/flag-definitions.h`（main）：`wasm_caching_threshold` 等。
- 源码：SDL 3.4.20（`CMakeLists.txt`、`cmake/sdlchecks.cmake`、`src/audio/dsp/SDL_dspaudio.c`）；FFmpeg 9.0.2 发布包（`configure`、
  `libavdevice/oss*.c`、`alldevices.c`）；raylib 6.2 的 `src/external/miniaudio.h`、`src/raudio.c`；mpv v0.42.0（`meson.build`、
  `meson.options`、`audio/out/ao_oss.c`）；PortAudio v19.7.0（`CMakeLists.txt`、`configure.in`、`src/hostapi/oss/pa_unix_oss.c`）；
  Linux v6.18 `include/uapi/linux/soundcard.h`；Binaryen version_132（`src/passes/Asyncify.cpp`、`Flatten.cpp`）。
- 未核实（外部报告的说法，没去查）：Chrome 2026-03 取消键盘锁与指针锁的权限弹窗；WebKit bug 165004 的事件次序；
  Chrome 104 起深度节流的宽限期；通知在跨源 frame 里不能请求权限；Document PiP 在 iframe 里不能用；Web Serial 改波特率要关了重开；
  V8 只缓存 TurboFan 编出的代码；Firefox 的 HTTP 缓存里的 Wasm 代码缓存今天是否默认开。
