# 浏览器的轻量能力：核实与取舍

> 现状：已落地能力的用法、协议、体积与实现约束以专题手册为准（[display.md](display.md)、[audio.md](audio.md)、[serial.md](serial.md)、[volumes.md](volumes.md)、[images.md](images.md)、[architecture.md](architecture.md#隔离的源)）；本文仅留跨浏览器矩阵、实测数据、未做/观望项的取舍与坑，及无头测不了的待人测项。
> 版本基准：Chrome 158、Firefox 160、Safari 27.2（MDN browser-compat-data 8.1.10，2026-11-19，下称 BCD）。实测环境为 Playwright 1.63（Chromium 153 headless shell、Firefox 155、Linux WebKit 26.6），权限弹窗、声音设备、手势与后台节流均不同于真桌面版。

## 总表

“覆盖”为 BCD 桌面起始版本（C Chrome、F Firefox、S Safari）。frame 默认属性与 `FrameOptions.allow` 见 [architecture.md](architecture.md#隔离的源)。

| 项 | 现状与去向 | 覆盖（BCD） | 权限、frame 与取舍要点 |
| --- | --- | --- | --- |
| A 编译缓存 | 观望 | C 据报有，无头未复现；F/S Cache Storage 无 | 编译仅几十毫秒且多占 19.8 MiB；无头写不出代码缓存，待有界面 Chrome 复验（见 A） |
| B 存储授权 | 已做：`box.persistStorage()`（[volumes.md](volumes.md#页面的生命周期)） | `persist`/`estimate` 三家 | F 弹窗，C/S 自动；WebKit 跨源 frame 配额仅顶层 1/10；frame 与卷分源各自申请（见 B） |
| C 后台标签页 | 已有（[volumes.md](volumes.md#页面的生命周期)） | `freeze`/`wasDiscarded` 仅 C | 转后台与 `pagehide` 已立即落盘；不做隐式保活（见 C） |
| D 输入法 | 已做（[display.md](display.md#输入法)、[images.md](images.md#字体)） | textarea/`composition*` 三家；EditContext C121 | 隐藏 textarea 三家通吃，暂不维护 EditContext 双路径；frame 无需新 `allow` |
| E 本机字体 | 不做 | `queryLocalFonts` C103 | 仅桌面 Chromium、需手势弹窗、指纹面大（frame 另需 `local-fonts`）；用按需字体层 |
| F 键盘 | 全屏键盘锁已做（[display.md](display.md#指针锁全屏与键盘锁)）；布局识别观望 | `keyboardLock` F151/S26.4；`keyboard.lock`/`getLayoutMap` 仅 C | `keyboard.lock()` 仅顶层，F/S 选项在 frame 下未核实；盒内仅 US 键表，先补键表再议布局识别（见 F/G） |
| G 指针锁、全屏、手柄 | 指针锁与全屏已做（[display.md](display.md#指针锁全屏与键盘锁)）；手柄后做 | 指针锁三家；全屏 C71/F64/S16.4 | frame 需 `allow: ['pointer-lock', 'fullscreen']`；手柄缺 `/dev/input/event*`（见 F/G） |
| H 拖放与剪贴板 | 拖入与粘贴图片已做（[display.md](display.md#拖放)、[剪贴板](display.md#剪贴板)）；拖出与写图不做 | `webkitGetAsEntry` 三家；`ClipboardItem` C76/F127/S13.1 | `drop`/`paste` 均免权限（frame 无需新 `allow`）；拖出无跨浏览器路径（见 H） |
| I 声音 | 播放已做（[audio.md](audio.md)）；录音后做 | AudioWorklet C66/F76/S14.1 | 需手势，Chromium 隐藏 frame 需 `allow: ['autoplay']`（WebKit 开了也无声）；录音需 `microphone`（见 I） |
| J 小件 | 常亮已做（[display.md](display.md#常亮)）；通知观望；PiP 不做 | Wake Lock C84/F126/S16.4；PiP C116/F151 | 常亮 frame 需 `allow: ['screen-wake-lock']`；通知页面模式可做、跨源 frame 权限未核实；PiP Safari 无、iframe 限制未核实（见 J） |
| K 外设 | 串口已做（[serial.md](serial.md)）；摄像头不做 | Web Serial C89/F151（需附加组件），S 无 | 串口 frame 需 `allow: ['serial']`、真设备待测；摄像头 V4L2 重且无现成程序用（见 K） |
| L Wasm 选项 | SIMD128 已用；extended-const 观望；tail-call/exnref 不开 | SIMD C91/F89/S16.4（其余见 L） | Binaryen 132 Asyncify 拒 `return_call`、遇 `try_table` 崩溃；Safari 27.3 才有 relaxed-simd（见 L） |
| M1 主题与无障碍偏好 | 盒内观望；外壳已接降动效 | `prefers-*` 三家 | 盒内会话总线未做 `portal.Settings`，环境变量做不到动态跟随；外壳已按 `prefers-reduced-motion` 降动效，其余主题偏好可走 DOM/CSS |
| M2 媒体键 | 观望 | Media Session C73/F82/S15 | 接入盒内还需内核输入设备 |
| M3 Web MIDI | 不做 | C43 / F108（需附加组件），S 无 | Linux MIDI 程序多走 ALSA 序列器而非 `/dev/midi`（推断） |
| M4 屏幕采集 | 不做 | C72 / F66 / S13（Android 无） | 需 V4L2 与逐帧拷贝；录盒内桌面直接取合成器画面（见 M4） |

## 实测

本机 4 核 Chromium 153；工作站容器 2 核 Firefox 155、Linux WebKit 26.6（编译毫秒数仅同列对比）。“顶层”为跨源隔离页，“frame”为默认跨源 iframe，“frame+”另开 `allow-pointer-lock` 与 `fullscreen; clipboard-write; screen-wake-lock; autoplay`。Playwright 下 Firefox 跨源 iframe 未载入（地址为空），其 frame 栏未测成。

| 测试项 | Chromium 153 | Firefox 155 | WebKit 26.6 |
| --- | --- | --- | --- |
| `WebAssembly.validate`（SIMD、relaxed-SIMD、extended-const、tail-call、旧 EH、exnref、多内存、memory64、JSPI） | 全有 | 全有 | 全有（Safari 正式版见 L） |
| Worker `compileStreaming` 编 python3（20.7 MB）：首次 / 重开缓存内 | 46–61 / 56–64 ms | 244 / 225 ms | 331 / 385 ms |
| 编 ffmpeg（26.9 MB，`WebAssembly.compile`，对照） | 62–78 ms | 256–257 ms | 128–167 ms |
| Cache Storage 存 20.7 MB 后的 `usage` | 19.8 MiB | 9.4 MiB | 19.8 MiB |
| `estimate().quota`：顶层 / 跨源 frame | 10 / 10 GiB | 3.1 GiB / 未测成 | 0.98 / 0.10 GiB |
| AudioWorklet 经 `processorOptions` 与 `port` 双向读写 SharedArrayBuffer | 是 | 是 | 是 |
| 不点即 `resume()`：顶层 / frame / frame+ | running / suspended（点后 running）/ running | 顶层恒 suspended（无声音设备）；frame 未测成 | 全 running |
| 点击后全屏：顶层 / frame / frame+ | 成 / 策略拦 / 成 | 成 / 未测成 / — | 成 / 策略拦 / 成 |
| 点击后指针锁：顶层 / frame / frame+ | 成 / 沙箱拦 / 成 | 成 / 未测成 / — | 11-22 初测成 / 沙箱拦 / 初测成（回归步骤恒报 `WrongDocumentError`，见 F/G） |
| 指针锁 `unadjustedMovement`（Linux 无头） | `NotSupportedError` | `NotSupportedError` | `NotSupportedError` |
| `requestFullscreen` 是否读取 `keyboardLock` 选项 | 不读 | 读 | 不读（Linux 构建） |
| 点击写 PNG 进剪贴板 / Wake Lock：顶层 / frame | 均无头拒 / 策略拦 | 均成 / 未测成 | 写图均成；Wake Lock 成 / 策略拦 |
| `storage.persist()`（11-23）：顶层 / frame | false / false（无头无使用记录） | 3 s 无答复（弹窗）/ false（未核对 `persisted()`） | false / false |
| `navigator.serial`：页面 / 专用 Worker | 有 / 有 | 11-22 初测 有 / 有（现行回归 Playwright Firefox 为无，见 K） | 无 / 无 |
| `MediaStreamTrackProcessor`：页面 / 专用 Worker | 有 / 无 | 无 / 无 | 无 / 无 |
| `keyboard.lock`、`getLayoutMap`、EditContext、`queryLocalFonts`、`freeze`、`wasDiscarded`、Storage Buckets | 全有 | 全无 | 全无 |
| `documentPictureInPicture`、`requestMIDIAccess` | 有 | 有 | 无 |

## 各项取舍、约束与坑

### A. 编译结果的持久缓存（观望）

- **原型实测**（Chromium 153，持久配置目录冷热关重启各 3 轮，对 ≥ 128 KiB 模块按 SHA-256 同源键 `cache.put` 后 `compileStreaming(cache.match())`）：

  | Chromium 153 | 现状 | 同地址（重开后在缓存内） | 每次换地址 |
  | --- | --- | --- | --- |
  | 编 python3（20.7 MB） | 42–62 ms | 49–70 ms（另加现算 SHA-256 27–28 ms） | 44–63 ms |
  | 重开后首次 `python3 -c pass` | 608–645 ms | 688–773 ms | 698–828 ms |
  | `estimate().usage` | 7.5 MiB（镜像块） | 27.3 MiB（+19.8 MiB，第二次启动不涨） | 每次 +19.8 MiB |

- **为何观望而非否定**：本机无头环境（headless shell、完整 Chromium 新无头、强制全量 TurboFan）下，合成热模块（209 KB、64 热函数）在主线程与 Worker 中分别走普通 `fetch`（HTTP 缓存）与 Cache Storage 均未在 `Code Cache/wasm` 或 Cache Storage 写出代码缓存（V8 门槛为 1,000 字节顶层代码 + 静默 2 s，`flag-definitions.h`）。上表只说明编译阶段本身仅几十毫秒且多占 19.8 MiB，无法测得命中 TurboFan 热函数缓存的真实收益（首次 `python3 -c pass` 600+ ms vs 二次 63–120 ms，读镜像/`prepareModule`/读库/懒编译未拆量）。需在有界面 Chrome 先验证普通 `fetch` 会写缓存再重测；真要做时应复用镜像块已有 SHA-256 省去 27–28 ms 现算，且仅缓存钉了摘要的镜像。
- **Firefox / WebKit**：Cache Storage 路径无代码缓存，重开编译同样慢（见“实测”）；Firefox HTTP 缓存里的 Wasm 代码缓存（SpiderMonkey 94–95）现状未核实。
- **不做 `dlopen` 预编译**：进程 Worker 在系统调用中阻塞，收不到内核发来的 `Module`；改异步需让 `process.ts` Asyncify 展开回事件循环并对 `dl_open` 调用链全插桩，而同步 `new WebAssembly.Module` 几乎仅校验（1.1 MB SQLite 1.6–3.0 ms，[dynamic-loading.md](dynamic-loading.md)）且内核已对后续进程缓存模块，不值得。

### B. 存储配额与持久授权（已做）

`box.persistStorage()` 与分源用法见 [volumes.md](volumes.md#页面的生命周期) 与 [architecture.md](architecture.md#隔离的源)。跨浏览器约束（MDN 2026-11-22）：Chromium 单源 60% 磁盘 / 全局 80%；Firefox 尽力模式 10%（站点组 10 GiB），持久后 50%（上限 8 TiB）；WebKit 60% / 全局 80%，**跨源 frame 约为顶层 1/10**（实测 0.98 vs 0.10 GiB，直接制约 Safari 下 frame 的 OPFS 与镜像缓存容量）；Safari 7 天无交互源脚本数据会被清。`persist()` 在 Firefox 顶层弹窗（无头 Playwright 悬停不答），跨源 frame 无头实测当即答 `false` 不弹（但 Playwright 够不着该文档，未核对其 `persisted()`）；Chromium / Safari 按使用记录自动裁决不弹窗（无头 Chromium 因无使用记录，顶层与跨源 frame 均答 `false`，WebKit 亦答 `false`）；Storage Buckets 仅 Chromium 有。

### C. 后台标签页（已有）

卷的自动与后台落盘见 [volumes.md](volumes.md#页面的生命周期)。Chrome 133+ 省电模式下，整组隐藏、静音超 5 分钟且耗 CPU 的页面会被冻结（豁免含会议、串口等外设、持有挡住组外操作的 Web Lock 或 IndexedDB 连接）。**取舍**：转后台已落盘，不做 `freeze` 二次落盘；**不做隐式保活**（不放无声音频、不为此持锁），后台长任务可能被冻结由嵌入方知悉；无头不节流后台，需真机测。

### F / G / H. 键盘、指针锁、全屏、手柄与拖放剪贴板

- **F / G 补充**：指针锁、全屏与全屏键盘锁已做，约束见 [display.md](display.md#指针锁全屏与键盘锁)。Safari 26.4+ `keyboardLock` 需按住 Esc 1.5 s 退出，Linux WebKit 26.6 实测不读该选项；Firefox 151+ / Safari 26.4+ 的 `requestFullscreen({ keyboardLock: 'browser' })` 选项在跨源 iframe 中是否生效尚未核实（Playwright Firefox 不向跨源 iframe 送输入）。Playwright Linux WebKit 26.6 指针锁在 11-22 初测顶层与 frame+ 曾成功，但后续集成与回归步骤（`97-display-lock.mjs`）中顶层亦恒报 `WrongDocumentError`（窗口无焦点，原因未查），故回归跳过 WebKit 指针锁。`unadjustedMovement` BCD 标 C88/F152/S18.4、仅 Chromium 标注不支持 Linux，但 Linux 无头三家均 `NotSupportedError`（且该次失败也会触发 `pointerlockerror`，回退不带选项时注意勿误判失败；三家 `requestPointerLock()` 均返回 Promise）；全屏 iPhone 无。**手柄（后做）**：内核无 `/dev/input/event*`，SDL3 关闭 `JOYSTICK`（`build-wayland.sh`），SDL evdev 所需 ioctl 较多且 Firefox 无震动；Chromium frame 默认允许 `gamepad`（实测 `featurePolicy`）。
- **H 补充**：拖入与粘贴图片已做，见 [display.md](display.md#拖放) 与 [剪贴板](display.md#剪贴板)。`getAsFileSystemHandle` 仅 Chromium 有；`ClipboardItem.supports` C121/F127/S18.4；`clipboard.read()` C 要授权、F 弹粘贴按钮；零拷贝实测 Node 放下 96 MiB 文件读完回收后宿主多占 0；无头测试坑：仅 Chromium 支持 CDP `Input.dispatchDragEvent`（非 ASCII 文件名给不出文件），而页面合成 `DragEvent` 的 `webkitGetAsEntry()` 在 F/WebKit 有条目、Chromium 为 `null`。

### I. 声音（播放已做）

`/dev/dsp` 播放、手势丢弃、frame `autoplay` 与实测见 [audio.md](audio.md)；三家 AudioWorklet 渲染量子实测均为 128 帧（Firefox 需起 PulseAudio 空设备）；录音后做。工具链 sysroot 已有 `sys/soundcard.h`（引 Linux UAPI `linux/soundcard.h`，无 `AFMT_FLOAT`），上游程序 OSS 后端核对（源码实查）：

| 程序 | Linux 上对 OSS 的支持 | 现状与坑 |
| --- | --- | --- |
| SDL3 3.4.20 | 有 `src/audio/dsp`，Linux 默认关（`SDL_OSS_DEFAULT=OFF`） | `build-wayland.sh` 已开 `-DSDL_AUDIO=ON -DSDL_OSS=ON` |
| FFmpeg 9.0.2 | `oss` 设备，有 `sys/soundcard.h` 即编，只出 S16 | `build-ffmpeg.sh` 已开 `--enable-outdev=oss` |
| miniaudio 0.11.25（raylib 6.2） | 无：OSS 仅在 FreeBSD/DragonFly 定义，且用 OSSv4 `SNDCTL_SYSINFO` | 仅定义 `MA_ENABLE_OSS` 不行；要改平台判断或写 Custom 后端 |
| mpv 0.42.0 | `ao_oss` 只认 OSSv4（要 `SNDCTL_DSP_HALT`）且仅 GPL 构建 | Linux 头文件编不出，须走别的输出 |
| PortAudio 19.7.0 | autotools `--with-oss` 认 `linux/soundcard.h`；CMake 无 OSS 选项 | 须用 autotools 编；播放 ioctl（`GETBLKSIZE`/`SETTRIGGER`/`GETOPTR`/`GETODELAY`/`POST`）内核已实现，仅录音/双工相关的 `GETISPACE`/`GETIPTR`/`SETDUPLEX` 报 `EINVAL`，未编测纯播放是否调用 |

### J. 小件（常亮已做；通知观望；PiP 不做）

- **常亮（已做）**：用法与 SDL3 默认抑制坑见 [display.md](display.md#常亮)。设计取舍：否掉字符设备 `/dev/wakelock`（非 Linux 桌面标准接口），改走 Wayland `zwp_idle_inhibit_manager_v1`，SDL3 等图形程序默认即会使用。
- **通知（观望）**：页面模式可做，但盒内 `notify-send` 需 D-Bus `org.freedesktop.Notifications` 或自写桩（当前会话总线仅实现 `portal.FileChooser`，未做 `org.freedesktop.Notifications` 与 `portal.Notification`）；跨源 frame 能否请求通知权限（外部报告引 MDN 称不行）尚未核实。
- **Document PiP（不做）**：桌面 C116 / F151 有、Safari 无；外部报告称 iframe 中不可用（未核实）。

### K / M4. 外设与录屏（串口已做；摄像头与屏幕采集 12-05 重估）

- **K 串口（已做）**：见 [serial.md](serial.md)。BCD 桌面覆盖 C89 / F151+（页面与专用 Worker 均有 `WorkerNavigator.serial`；Firefox 需自动生成的站点权限附加组件，Safari 无）；内核 Worker 直接打开已授权口仅在 **Chromium 158 实测**（Firefox 未拿真口/附加组件实测），且现行回归中的 Playwright Firefox 无 Web Serial（`'serial' in navigator` 与 `box.serial.supported` 均为 `false`，与 11-22 初测 Firefox 155 探到对象不同，原因未查，见 [serial.md](serial.md#与-linux-的差别与限制)）；真设备待测。
- **K 摄像头（不做，12-05 重估）**：`MediaStreamTrackProcessor` Firefox 无、Chromium 仅 Window 上（Worker 内均无）。绕过它可在页面经 `<video>` + `VideoFrame` 取帧、仿 `/dev/webcodecs` 拷入内核，但 V4L2 mmap 流式接口约 15 个 ioctl 仍是大头（估 4–6 天），且盒内尚无启用摄像头的程序（FFmpeg、SDL3 编译时均关，未编 OpenCV），有具体用途再做。
- **M4 屏幕采集（不做，12-05 重估）**：Android 无、每次需用户手选；若先做了摄像头（K）的 V4L2 设备，换源为 `getDisplayMedia` 约多 1 天，已定往后放；若只录盒内桌面，直接取合成器画面，无需浏览器授权。

### L. Wasm 编译选项

- **三家最低版本（BCD 8.1.10）**：SIMD128 C91/F89/S16.4；extended-const C114/F112/S17.4；tail-call C112/F121/S18.2；exnref C137/F131/S18.4；JSPI C137/F153/S27；relaxed-SIMD F146 起有（实测 F155、Linux WebKit 26.6 均有），但 Safari 正式版至 **27.3（测试版）** 才有 relaxed-SIMD、多内存与 memory64。
- **Binaryen 132 Asyncify 硬约束（实测 + 源码）**：`return_call` 报错 `Fatal("tail calls not yet supported in asyncify")`（`Asyncify.cpp:636`），`try_table`（exnref）在 Flatten 触发 `WASM_UNREACHABLE` 中止（`Flatten.cpp:231`）；凡需过 `prepare-wasm` Asyncify 的程序均不可开 `-mtail-call` 或 exnref。旧 `try`/`catch`、SIMD 局部变量、extended-const 全局初值均可过 Asyncify，`src/wasm/module.ts` 常量表达式亦支持 extended-const 加减乘。
- **当前取舍**：SIMD128 已在 AArch64 翻译核心（`src/arm64/core`，产物 `dist/arm64.core.wasm`，[arm64-jit.md](arm64-jit.md)）与第三方用户态程序 FFmpeg（`-msimd128`，[toolchain.md](toolchain.md)）及 DeckCraft、CADCraft、PhotoCraft、三维建模（`-C target-feature=+simd128`，[toolchain-rust.md](toolchain-rust.md)）默认启用，其余包先量再开；extended-const 仅省 PIC 少量重定位（观望）；tail-call / exnref 在替换 Asyncify 前不开；JSPI 同线程方案见 [jspi-threads.md](jspi-threads.md)（不取代现有模型，是否取代精简 box 待定）。

## 要人测的

声音见 [audio.md](audio.md#要人测)，串口见 [serial.md](serial.md#真设备清单)；其余无头测不了的项：

| 项 | 怎么测 |
| --- | --- |
| A 编译缓存 | 有界面 Chrome：先确认普通 `fetch` 的 wasm 会写进 `Code Cache/wasm`，再用 A 节原型比重开后首次 `python3 -c pass` |
| C 后台 | 三家桌面版挂卷切后台 10 分钟，查内核日志时间戳断档与切回后 `volumeStatus()`；Chrome 开省电模式另测冻结 |
| D 输入法 | 三家桌面版用中/日/韩输入法在 `foot`（配 `fonts-noto-sans-sc`）与 `sdl3-demo` 打字（页面与 frame）：候选框位置、Enter/空格/数字确认是否多送键（尤查 Safari）、组字中失焦、表情与听写；iOS 与 Android 软键盘（整词、退格、`inputmode`；仅手测过改前退格即正常的 Android Edge，Android Chrome/Gboard 未实证，见 [display.md](display.md#输入法)） |
| F / G | 三家桌面版 `raylib-demo`：F 进全屏测 Esc/Ctrl+W 键盘锁与按住 Esc 退出（含 frame 下 F/S）；L 后真鼠标相对移动与 Esc 放开；非 Linux 系统核对 `unadjustedMovement` |
| H 拖入与粘贴 | 三家桌面版（页面与 frame）：向 `sdl3-demo` 与 Python 客户拖大文件/多文件/中文名文件夹、拖他页选中字图，核对光标与内容；粘贴截图后在 `sdl3-demo` Ctrl+V 看 `paste image/png` |
| J 常亮 | 三家桌面版（页面及开 `screen-wake-lock` 的 frame）：开 `sdl3-demo` 过系统熄屏时间不熄，按 F3 后照常熄，切后台再回仍不熄 |

## 来源与未核实

- **一手来源（2026-11-22 核查）**：MDN browser-compat-data 8.1.10（2026-11-19）、MDN Firefox 151/152 发布说明与配额页、WebKit 博客 Safari 26.4（`webkit.org/blog/17862`）、WICG Keyboard Lock 草案 §2.2.1、Chrome 133 Energy Saver 博客（2025-01-20）、SpiderMonkey Newsletter 94–95、V8 `src/flags/flag-definitions.h`；源码：SDL 3.4.20、FFmpeg 9.0.2、raylib 6.2（miniaudio 0.11.25）、mpv 0.42.0、PortAudio 19.7.0、Linux 6.18 `uapi/linux/soundcard.h`、Binaryen 132（`Asyncify.cpp`、`Flatten.cpp`）。
- **仍未核实**：Chrome 取消键盘/指针锁弹窗时间；Firefox / Safari 的 `requestFullscreen({ keyboardLock: 'browser' })` 在跨源 iframe 中是否生效；WebKit bug 165004 `compositionend` 与 `keydown` 次序；Chrome 104+ 深度节流宽限期；跨源 frame 禁通知权限与 iframe 禁 Document PiP；V8 是否仅缓存 TurboFan 编译产物；Firefox HTTP 缓存的 Wasm 代码缓存当前是否默认开启。
