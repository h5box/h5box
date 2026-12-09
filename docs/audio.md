# 声音：/dev/dsp 到页面上的 AudioWorklet

> 状态：只做播放（2026-11-23）。盒内程序照 Linux OSS 写 `/dev/dsp` 即可出声（SDL3、FFmpeg `-f oss`），每个流在页面或 frame 文档上各建一个按流采样率的 `AudioContext`，由 `AudioWorklet` 直接读共享内存环。实现见 [`src/kernel/dsp.ts`](../src/kernel/dsp.ts)、[`src/shared/oss.ts`](../src/shared/oss.ts)、[`src/runtime/wali/oss.ts`](../src/runtime/wali/oss.ts)、[`src/audio/`](../src/audio/)、[`src/api/audio.ts`](../src/api/audio.ts)；上游程序 OSS 后端核对见 [browser-capabilities.md](browser-capabilities.md) I 节，编译开关与二进制增量见 [toolchain.md](toolchain.md)“声音（OSS）”。

## 设计取舍与约束

### 每流独立采样率的 AudioContext（不自做重采样）

每个流按程序所设采样率建独立 `AudioContext({ sampleRate })`（Web Audio 保证三家均支持 8000–96000 Hz），由浏览器原生重采样到输出设备；Worklet 只做 U8/S16LE → 浮点换算。原因是 FFmpeg `-f oss` 不跟随设备改采样率，而在 Worklet 内自做重采样的原型实测（`tests` 外，44100 → 48000、128 帧量子、单声道、Node 22）两头不讨好：

| 做法 | 1 kHz 最大杂散 | 10 kHz | 18 kHz | 每量子耗时 |
| --- | --- | --- | --- | --- |
| 线性插值 | −65 dB（测量下限） | −21 dB | −7 dB | 1.4 µs |
| 窗函数 sinc（16 抽头） | −67 dB | −67 dB | −35 dB | 94 µs（未优化） |
| 窗函数 sinc（32 抽头） | −67 dB | −67 dB | −80 dB | 199 µs（未优化） |
| 按采样率建上下文（采用） | 浏览器原生重采样 | | | 0（仅换算 1.3–13.1 µs，见“数字”） |

线性插值的高频镜像可闻，sinc 开销上百微秒（查表快几倍仍是 Worklet 最重开销）。**代价**：每条并发流（含同采样率）各建独立上下文，且无法向嵌入方暴露接入其 Web Audio 图的输出节点（frame 模式下更跨文档）；浏览器原生重采样发生在输出设备一侧（`AudioDestinationNode` 之后，测试里的 `AnalyserNode` 分接在其前、采样率仍为流采样率），无头下量不到算法与音质，须人测。

### 缓冲下限 `MIN_BUFFER_MS`（80 ms）

无 `SNDCTL_DSP_SETFRAGMENT` 时片段约 20 ms（2 的幂，8–96 kHz 下为 256–8192 B）、总缓冲约 200 ms；设了片段也强制不少于 `MIN_BUFFER_MS = 80` ms（片段 256–32768 B、总量 ≤ 1 MiB）。SDL3 在 48 kHz 立体声只申请 `2 × 4096 B`（42.7 ms），实际按 4 片段（85.3 ms）给：2 片段在负载下每分钟欠载几十次，3 片段 Firefox 仍欠载 7 次（见“数字”）。代价是 SDL 程序声音晚约 43 ms。

### 热路径走普通 `write()`（不用直接写）

样本走普通 `write()` 经系统调用通道拷入环，不采用“直接写（识别 `/dev/dsp` 描述符后由内核直接从进程内存拷入环）”。实测直接写每 4 KiB 仅省 2.4 µs（Node）–4.3 µs（Chromium），仅占 21 ms 声长的 0.01–0.02%，欠载无差别，却让所有程序的每次 `write()` 多判一层、占通道头一字，且曾导致无通道头的 Node.js 运行时原生库回归（对照数见“数字”）。普通写 `/dev/dsp` 比同大小 `/dev/null` 多 4–5 µs（通道拷进环，细处未查）；能放进环时内核同步返回，不回事件循环。

### 设备语义边界、K10 上限与宿主差异

- **零开销按需加载**：`open()` 不建 `AudioContext`、不载 `audio.js`/`audio.worklet.js`、不挂监听或定时器（SDL 枚举时只开关不写）；首次 `write()` 才建环并按需 `import`（两脚本在页面模式下随 `baseUrl`［默认与 `h5box.js` 同目录］，在 frame 模式下须与 `frame.html` 同目录）。挂起期间 `audio.js` 才在 `window` 捕获阶段听 `pointerdown`/`pointerup`/`keydown`/`touchend` 自动恢复，恢复后摘除，不碰 `src/display/*`。
- **与 Linux OSS 的刻意差异及未核实项**：`O_RDONLY` 回 `ENODEV`（核实 SDL 3.4.20 `SDL_audiodev.c`：枚举录音设备时以 `O_RDONLY | O_NONBLOCK` 试开，失败即隐藏）；`O_RDWR` 允许播放但 `read()` 回 `EINVAL`（兼容只为播的老程序，未逐个核实）；所有拒绝 errno、开播后改参数即丢弃未放样本并在下次 `write` 重开流、`close()` 立即返回并异步放完（OSS 约定 `close` 等放完）均系自定，**未与 Linux `sound/core/oss/pcm_oss.c` 逐条核对**。进程被信号杀死时 Worklet 4 ms 淡出停播（实测 Chromium `kill` 至关闭上下文 20 ms）；页面模式 `box.shutdown()` 直接断开并关闭所有上下文（不经淡出），frame 模式在 300 ms 关停宽限内经内核杀进程走淡出。未实现 OSS ioctl（如 `SNDCTL_DSP_HALT`）报 `ENOTTY`；`mmap` 非 ioctl，报 `EACCES`（`O_WRONLY`）或 `ESPIPE`（`O_RDWR`）。
- **上游实查 ioctl 底线**：经源码核实，SDL3 与 FFmpeg 的 OSS 后端共涉及八个 ioctl——`GETFMTS`、`SETFMT`、`CHANNELS`、`STEREO`、`SPEED`、`SETFRAGMENT`、`GETOSPACE`、`GETISPACE`（FFmpeg `oss` 输出仅用其中 `GETFMTS`/`SETFMT`/`STEREO`/`SPEED`，且仅出 S16 1–2 声道、多声道须先 `-ac 2`；SDL3 仅录音时调 `GETISPACE`，故对其报 `EINVAL` 不影响播放）。
- **8 条流上限（K10，[security/kernel-review.md](security/kernel-review.md)）**：`MAX_STREAMS = 8` 同时计入打开着的文件与关闭后仍在放完的流（`Audio.live()`），单文件反复改参数重开流也在 `write()` 计满 8 条报 `EBUSY`，防止开—填—关循环泄出无界 `AudioContext`。关闭后仍在放完的流一直算到页面回 `ended`，内核仅以“预计放完时长 + 5 s”（`END_MS`；立即停播时 5 s）作兜底；页面在 worklet 载完前或上下文未运行时收到 `end` 须当场关闭并回 `ended`。
- **Node 与精简 box**：Node 经 `bootH5Box({ audio })`/`createKernel({ audio })` 传 `(port: MessagePort) => void`（协议 `src/audio/protocol.ts`，参考实现 `tests/integration/audio-sink.ts`）；未传时打开 `/dev/dsp` 报 `ENODEV`，`kernel.audio.state()` 与 `box.audio.info()` 为 `'unavailable'`，但 `box.audio.state` 为免启动多发 RPC 初始为 `'idle'`，首次 `onState()` 异步查询后才切为 `'unavailable'`（单调 `info()` 不改 `state`）。精简 box `state` 恒 `'unavailable'`、`resume()` 无效、`info()` 无流（设 `volume`/`muted` 仍校验 `[0, 1]` 并更新本地值，但不出声）。

## 没有手势时与 frame

### 无手势时的消费取舍与启动宽限

未获用户手势时 `AudioContext` 挂起，样本**由内核按流速率取走丢弃**（环头 `OWNER = KERNEL`，像静音声卡），上下文跑起后 Worklet 首量子改为 `WORKLET` 接手。放弃“阻塞 `write()` 等点击”是因为虽能让 `ffmpeg -f oss` 点击后从头播，却会令音频定时的程序（ffplay、SDL 游戏、mpv 类）连画面一并冻住。实测（Node，`dsp tone` 800 ms 48 kHz 立体声、默认 192 ms 缓冲，各 3 次）：挂起写完 609–664 ms、播放时 612–616 ms，平均 `GETODELAY` 均为 32.7 KB（170 ms），程序分不出差异，恢复后从当时位置续播。

宿主未答复（载 `audio.js`）期间样本在环里无损等待至多 `START_MS`（3 s）。`audio.js` 在 Worklet 接上后等 `ctx.resume()` 500 ms（`START_GRACE_MS`）仍未跑起才报挂起，此后到跑起间的样本被丢弃且先报 `'waiting'`。容器内 Firefox 155（起 PulseAudio 空设备）每个 `AudioContext` 建好后恒需约 **1.97 s 才进入 `running`**（无 box 空上下文、调不调 `resume()` 皆同，各 3 次），故该环境下每条流头约 1.5 s 听不到（Chromium 同处 0–100 ms）；桌面 Firefox 起头速度须人测。

### frame 模式的限制

`AudioContext` 建在 frame 文档（Worker 无 `AudioContext`）；用户激活只向祖先传播、不到跨源子文档，故嵌入页点击里调 `box.audio.resume()` 无法激活 frame。实测（`tests/e2e/steps/98-audio.mjs`）：

| 场景 | Chromium 153（无头） | Firefox 155（容器 PulseAudio 空设备） | WebKit 26.6（Linux 无头） |
| --- | --- | --- | --- |
| 不开 `autoplay`：不点 / 嵌入方按钮 `resume()` / 在可见 frame 内点 | `waiting` / `waiting` / `playing` | `playing` / `playing` / `playing` | `waiting` / `waiting` / `playing` |
| 开 `allow: ['autoplay']` 隐藏 frame：不点 / 嵌入方按钮 `resume()` | `playing` / `playing` | `playing` / `playing` | `waiting` / `waiting` |

- **不开 `autoplay` 时嵌入方 `resume()` 放不出 frame 的声音**（Chromium、WebKit）：须开 `allow: ['autoplay']`，或让用户在接了显示的可见 frame 内点击。
- **WebKit 隐藏 frame 开了 `autoplay` 仍无声**（`resume()` 亦无效），仅可见 frame 内点击可播。
- **无头盲区（须人测）**：Playwright 下三家无头顶层页均不点即放（无头 Chromium 忽略 `--autoplay-policy`；Playwright Firefox 配置另放行 frame 自动播放，掩盖真实规则；WebKit 顶层同样直放），故页面模式的挂起/点击恢复在测试中均靠主动 `suspend()` 模拟，三家桌面顶层自动播放及 Chromium 桌面版未交互顶层页向 frame 委托 `autoplay` 是否生效均未核实。

## 数字

测试与基准：`tests/unit/audio.test.ts`、`tests/integration/audio.test.ts`（`tests/programs/dsp.c` + `audio-sink.ts`）、`tests/e2e/steps/98-audio.mjs`（容器无声音服务时 Firefox 仅核对走时与收尾；带 PulseAudio 空设备的镜像为 `h5box-playwright:1.63-all-au1`，见 [testing.md](testing.md)）、`tests/e2e/audio-bench.mjs`（手动）。

**欠载与延迟**（工作站容器 `audio-bench.mjs`，无头 Chromium 153 / 带 PulseAudio 空设备的 Firefox 155；48 kHz 立体声 S16，`dsp tone` 每次写 4096 B，每项 60 s，均放完 11.52 MB 用 59.8–61.9 s；负载为每核一空转程序；两次量波动大，仅看量级）：

| 缓冲 | Chromium 空闲 | Chromium 负载 | Firefox 空闲 | Firefox 负载 | 写后平均 `GETODELAY`（括号内浏览器延迟，空设备） |
| --- | --- | --- | --- | --- | --- |
| `2 × 4096 B`（42.7 ms，SDL3 所要） | 0、2 | 5、57 | 0、0 | 60、42 | — |
| `3 × 4096 B`（64 ms） | 0 | 1 | 0 | 7 | — |
| `4 × 4096 B`（85.3 ms，给 SDL3） | 0 | 1 | 0 | 1 | C 113–131 ms（36–52 ms）；F 95–98 ms（21 ms） |
| 默认（36864 B，192 ms） | 0 | 0 | 0 | 0 | C 198–243 ms（12–60 ms）；F 202–203 ms（21 ms） |
| `sdl3-demo --beep`，`2 × 4096 B` | 3 | 89 | 0 | 18 | — |
| `sdl3-demo --beep`，`4 × 4096 B` | 0 | 0 | 0 | 2 | — |

- **起头与 Worklet**：流开始至上下文跑起（`98-audio`）：Chromium 0.14 s、WebKit 0.17 s、Firefox 1.97 s（容器慢）；量数中偶发单次 `write` 等 1.4–1.9 s（Chromium 每页首流），其余 0.05–0.18 s（未单查）。Worklet 单量子（128 帧，48 kHz 下 2.67 ms，`Renderer` 在页面主线程计时，各 3 次）：2 声道 Chromium 3.9–13.1 µs、Firefox 1.3–2.1 µs（≤ 量子的 0.5%），单声道更低。
- **`write()` 单次耗时**（ns，`dsp bench 30000` 15 轮×2000 次中位数，起点 / 留直接写的 `c6f58fc` / 现行三棵树轮流各 6 次取中位数；本机 Node 与无头 Chromium 153，`/dev/dsp` 在 Node 接不放的接收端、Chromium 上下文在跑；非 `/dev/dsp` 差在 100–200 ns 噪声内且 `write` 与起点逐字同）：

| 树 | `/dev/null` 1 B | 64 B | 4096 B | 管道 64 B | `/dev/dsp` 4096 B |
| --- | --: | --: | --: | --: | --: |
| Node：起点 / 直接写 / 现行 | 862 / 867 / 943 | 809 / 894 / 869 | 2493 / 2512 / 2531 | 1835 / 1854 / 1985 | — / 5303 / 7710 |
| Chromium：起点 / 直接写 / 现行 | 831 / 807 / 976 | 901 / 917 / 946 | 2390 / 2412 / 2345 | 1797 / 1662 / 1632 | — / 2674 / 6988 |

- **体积增量**（`scripts/build.mjs`，`3df6bc2b` 相比引入声音前基线，原始 / gzip -9 B）：常驻 `h5box.js` +1168/445、`kernel.worker.js` +9661/3253、`process.worker.js` +1652/587；frame `frame.js` +356/133；精简 `lite.js` +734/297；首个流按需载 `audio.js` 3009/1372、`audio.worklet.js` 2335/1153。

## 要人测

| 项 | 怎么测 |
| --- | --- |
| 听感 | 三家桌面版：`ffmpeg -i <歌> -f oss /dev/dsp`、`sdl3-demo --beep`，页面与 frame 各一次：查爆音、断续、变调（含重采样音质） |
| 延迟 | 有声卡真机 `sdl3-demo --beep`，录屏/麦克风测按键到出声，对照 `info().streams[].latencyMs` |
| 自动播放 | 三家桌面版首次打开不点：`state` 应 `'waiting'`，点页面恢复；frame 不开 `autoplay` 须点显示，开了隐藏可播（核实 Chromium 顶层无手势时委托是否生效及 Firefox 规则） |
| 后台 | 切去别的标签页 1 分钟：声音不断、欠载不涨（浏览器对播音标签页不节流未核实） |
| 起头 | 桌面 Firefox：`sdl3-demo --beep` 刚起即按键是否响、`onState` 是否先闪 `'waiting'`（容器内慢至 1.97 s） |

## 已知限制与未做

- **录音**（需 `getUserMedia`、frame `microphone` 及 `/dev/dsp` 读方向/GETISPACE）、**ALSA**（多数新程序走 ALSA，可接 `libasound` `pcm`/`ioplug`；PulseAudio/PipeWire 更重）、**`/dev/mixer`**（音量归嵌入方 `box.audio.volume`）、**`mmap` 播放**（`DSP_CAP_MMAP`）均未做。
- 上游程序 OSS 后端限制（raylib/miniaudio 0.11.25、mpv 0.42.0、PortAudio 19.7.0 未编测）见 [browser-capabilities.md](browser-capabilities.md) I 节。
