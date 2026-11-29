# 声音：/dev/dsp 到页面上的 AudioWorklet

> 状态：只做播放（2026-11-23，[browser-capabilities.md](browser-capabilities.md) 的 I 节）。盒里的程序照 Linux 的 OSS 写
> `/dev/dsp`，不改就出声：SDL3（重编时开了 OSS）、FFmpeg 的 `-f oss`。每个流在页面（或 frame 的文档）上一个按它自己采样率的
> AudioContext，AudioWorklet 直接从共享内存里的环取样。录音、ALSA、`/dev/mixer`、raylib 的声音不做（见“以后”）。

## 用法

```ts
box.audio.state;                         // 'unavailable' | 'idle' | 'waiting' | 'playing'
const stop = box.audio.onState((s) => {  // 现在的与每次变化；'waiting'：程序在放，浏览器等用户的手势
  button.hidden = s !== 'waiting';
});
button.onclick = () => box.audio.resume(); // 在嵌入方自己的手势里恢复（页面上任意一次点按、按键也会）；frame 模式下不行，见下
box.audio.volume = 0.5;                  // 0 到 1，整个 box 的；别的数 EINVAL
box.audio.muted = true;
await box.audio.info();
// { state: 'playing', volume: 0.5, muted: true, streams: [{ pid: 42, rate: 48000, channels: 2, format: 's16le',
//   bufferBytes: 36864, queuedBytes: 30720, underruns: 0, quanta: 1520, running: true, latencyMs: 42 }] }
```

```sh
ffmpeg -i song.mp3 -f oss /dev/dsp                   # FFmpeg 的 oss 输出（只出 S16，1 或 2 声道：多声道先 -ac 2）
sdl3-demo --beep                                      # SDL3 不设环境变量就用 OSS（dsp 驱动）；点一下或按键响一声
```

- frame 模式（`boot({ frame })`）：声音在 frame 的文档里放，**嵌入页面上的手势到不了那里：不开 `allow: ['autoplay']` 时，嵌入方在自己的
  点击里调 `box.audio.resume()` 也放不出来**，只有用户在 frame 里点一下才放。开了 `frame: { url, allow: ['autoplay'] }`，Chromium 一开始就放；
  **WebKit 开了也不放，隐藏的 frame 在 WebKit 里出不了声**（见“frame”的限制）。
- Node：`bootH5Box({ audio })`、`createKernel({ audio })` 给一个接收端（`(port: MessagePort) => void`，讲 `src/audio/protocol.ts`，样本在它收到的环里，
  `tests/integration/audio-sink.ts` 是一个照 Worklet 的样子渲染的）；不给时 `/dev/dsp` 打开得 `ENODEV`，`state` 是 `'unavailable'`。
- 精简 box：`box.audio` 形状相同，`state` 一直是 `'unavailable'`，`resume()`、音量都不起作用，`info()` 没有流。

## 设备

`/dev/dsp`（字符设备 14,3），`src/kernel/dsp.ts`。每个以写方式打开的文件是一个流；SDL 枚举设备时的打开、关闭什么都不建。

| 打开方式 | 结果 |
| --- | --- |
| `O_WRONLY`（可带 `O_NONBLOCK`） | 播放 |
| `O_RDWR` | 播放；`read()` 得 `EINVAL`（有的老程序用 `O_RDWR` 只为放，未逐个核实） |
| `O_RDONLY` | `ENODEV`：没有录音（SDL 枚举时以 `O_RDONLY \| O_NONBLOCK` 试开，失败就不列录音设备，核实：SDL 3.4.20 的 `SDL_audiodev.c`） |
| 已有 8 个打开的、或关了还在放完的（合计） | `EBUSY`；一个打开的文件反复改设置、每次重开流，同样数到 8 就 `write()` 得 `EBUSY` |
| 宿主不放声音（Node 不给接收端） | `ENODEV` |

ioctl（编号是 Linux 的，`src/shared/oss.ts` 的表；参数按值进出内核，WALI 的结构体在 `src/runtime/wali/oss.ts`）：

| 请求 | 做到哪一步 |
| --- | --- |
| `SNDCTL_DSP_GETFMTS` | `AFMT_U8 \| AFMT_S16_LE` |
| `SNDCTL_DSP_SETFMT` | U8、S16LE 照设；别的格式（含 `AFMT_QUERY`）答现在的，调用方比较后自己换 |
| `SNDCTL_DSP_CHANNELS`、`SNDCTL_DSP_STEREO` | 1、2；多于 2 答 2 |
| `SNDCTL_DSP_SPEED` | 8000–96000 Hz 照设（Web Audio 规定每个浏览器都支持这个范围），范围外答最近的那头 |
| `SNDCTL_DSP_SETFRAGMENT` | `0xMMMMSSSS`：片段 2^SSSS 字节（256–32768），MMMM 个（至少 2 个、至少 `MIN_BUFFER_MS` 80 ms，总共不超过 1 MiB；`0x7fff` 是不限，取约 200 ms） |
| `SNDCTL_DSP_GETOSPACE` | `audio_buf_info`：空的片段数、片段总数与大小、空的字节（流开始之前是整个缓冲） |
| `SNDCTL_DSP_GETODELAY` | 还没放出来的字节：环里的，加上浏览器报的环之后的延迟（`baseLatency + outputLatency`）折成的字节 |
| `SNDCTL_DSP_GETOPTR` | `count_info`：放过的字节（取走的）、上次以来放过的片段、在缓冲里的位置 |
| `SNDCTL_DSP_GETBLKSIZE` | 片段大小 |
| `SNDCTL_DSP_GETCAPS` | `DSP_CAP_TRIGGER`，版本 1（没有 `DSP_CAP_DUPLEX`、`DSP_CAP_MMAP`） |
| `SNDCTL_DSP_SETTRIGGER`、`GETTRIGGER` | `PCM_ENABLE_OUTPUT` 关掉时暂停（不取样、不计欠载），录音那一位不理 |
| `SNDCTL_DSP_SYNC` | 等到放完（可被信号打断） |
| `SNDCTL_DSP_RESET` | 丢掉没放的 |
| `SNDCTL_DSP_POST`、`SNDCTL_DSP_NONBLOCK` | 0；后者设 `O_NONBLOCK` |
| `SOUND_PCM_READ_RATE`、`_BITS`、`_CHANNELS` | 现在的设置 |
| `SNDCTL_DSP_GETISPACE`、`GETIPTR`、`SETDUPLEX` | `EINVAL`：没有录音 |
| 别的（`mmap`、`SNDCTL_DSP_HALT` 等 OSSv4 的） | `ENOTTY` |

SDL3 与 FFmpeg 用的八个（GETFMTS、SETFMT、CHANNELS、STEREO、SPEED、SETFRAGMENT、GETOSPACE、GETISPACE；核实：两者的源码，SDL 只在录音时
用 GETISPACE，FFmpeg 的 oss 输出只用前五个里的 GETFMTS、SETFMT、STEREO、SPEED）都在，PortAudio 另要的七个（GETBLKSIZE、SETDUPLEX、
SETTRIGGER、GETOPTR、GETIPTR、GETODELAY、POST）里录音那两个与 SETDUPLEX 以 `EINVAL` 拒绝；PortAudio 只放不录时调不调它们，没有读它的
源码核实，也没有编 PortAudio 试。
开头不设的话是 OSS 的默认：8 位无符号、单声道、8000 Hz（`cat x.raw > /dev/dsp` 能放）。流开始之后再改格式、声道、采样率或片段：
没放完的丢掉，下一次 `write` 按新设置开始（自己定；Linux 的 OSS 模拟这时怎样，未核实）。各种拒绝用的 errno 也是自己定的，未与 Linux
的 `sound/core/oss/pcm_oss.c` 逐条核对。

**写**：第一次 `write` 时按当时的设置布局缓冲、建环（`src/audio/ring.ts`，SharedArrayBuffer，容量取 2 的幂）、请宿主来放。能放下的立即
拷进去、立刻返回（不回事件循环）；放不下时阻塞到有一个片段的空位（按流的速率算出要等多久，到时再看），`O_NONBLOCK` 时写进能写的、一字节
也写不进得 `EAGAIN`；被信号打断时返回已写的。`poll` 有一个片段的空位才报 `POLLOUT`，没有时按速率定一个定时器叫醒等的人。

**关**：`close()` 不等，已写的放完（OSS 的约定是 `close` 等放完，这里程序先走、声音照样放完；Linux 的实现未核实）；进程被信号杀掉、
box 关停时马上停：Worklet 在 4 ms 里淡出，页面关掉 AudioContext（实测 Chromium 里从 `kill` 到 AudioContext 关上 20 ms）。

**同时打开**：每个流各一个 AudioContext，由浏览器混；最多 8 个（`EBUSY`）。关闭后还在放完的流一直算到页面说放完（或比该放完的晚 5 秒，只作兜底），所以“开、填满、关”循环不出第 9 个；页面在 worklet 载完之前收到结束，当场关掉那个 AudioContext，不等它载完。

## 采样率与缓冲

**每个流一个按它的采样率建的 AudioContext**（`new AudioContext({ sampleRate })`），浏览器自己把它换到设备的采样率。所以设备按程序要的
采样率放（FFmpeg 的 oss 输出不跟着设备改采样率），Worklet 里只把样本换成浮点，不重采样。比过的另一种是一个上下文、在 Worklet 里重采样
（`tests` 外的原型，44100 → 48000，128 帧一个量子，单声道，Node 22）：

| 做法 | 1 kHz 的最大杂散 | 10 kHz | 18 kHz | 每个量子 |
| --- | --- | --- | --- | --- |
| 线性插值 | −65 dB（量的下限） | −21 dB | −7 dB | 1.4 µs |
| 窗函数 sinc，16 抽头 | −67 dB | −67 dB | −35 dB | 94 µs（未优化） |
| 窗函数 sinc，32 抽头 | −67 dB | −67 dB | −80 dB | 199 µs（未优化） |
| 按采样率建上下文（采用） | 浏览器的重采样器 | | | 0（Worklet 只换算：1.3–13 µs，见“数字”） |

线性插值在高频的镜像听得出来，sinc 要上百微秒（查表能快几倍，仍是 Worklet 里最重的活）；浏览器的重采样在原生代码里，用的是哪种、音质
怎样都未核实（无头浏览器里量不到：输出设备的采样率在它那一侧），要人测。代价是几个不同采样率的
流就是几个上下文，以及嵌入方不能把输出接到自己的图上（上下文不同，frame 模式下还在别的文档里），所以不提供输出节点。

**缓冲**：没有 SETFRAGMENT 时片段约 20 ms（2 的幂，256–4096 字节）、缓冲约 200 ms；SETFRAGMENT 照办，但至少 80 ms（`MIN_BUFFER_MS`）。
SDL3 在 48 kHz 立体声要 2 个 4096 字节的片段（42.7 ms），给它 4 个（85.3 ms）：2 个时负载下每分钟断几十次，3 个时 Firefox 还断 7 次
（“数字”的欠载表）。代价是 SDL 程序的声音晚约 43 ms。

## 没有手势时

浏览器没等到用户的手势时 AudioContext 是 `suspended`。这时的样本**由内核按真实速率取走、不放**（像静音的声卡）：环里的 `OWNER` 是
`KERNEL`，内核在每次写、查询和定时器里按流的速率把该放完的取走（`Stream.queued()`），程序照常走时，GETODELAY、GETOPTR 也照常变；
上下文跑起来后 Worklet 第一次处理量子时把 `OWNER` 改成 `WORKLET`，从那一刻放起。宿主还没答复（页面在载 audio.js）时样本留在环里等，
最多 3 秒（`START_MS`），这一段不丢。上下文建好后 500 ms（audio.js 的 `START_GRACE_MS`）还没跑起来的，页面就报挂起：此后到它跑起来
之间的样本由内核取走、听不到，嵌入方也先看到一下 `'waiting'`。容器里（起了 PulseAudio 空设备）的 Firefox 155 每个 AudioContext 都要
约 1.97 s 才跑起来（没有 box 的空上下文也一样，调不调 `resume()` 都一样，各 3 次），所以那里每个流的头约 1.5 s 听不到；Chromium 同一处
0–100 ms。桌面 Firefox 起多快要人测。

比较过的另一种是阻塞写到有手势：`ffmpeg -f oss` 放歌时会停在原地等点击、点了从头放，看着好；但以音频为时钟的程序（ffplay、
SDL 的游戏、mpv 一类的播放器）会连画面一起停住，等的时候一个 `write` 卡到用户点击为止。量过取走的做法（Node，`dsp tone` 写 800 ms 的
48 kHz 立体声，默认 192 ms 的缓冲，各 3 次）：挂起时写完用 609–664 ms，在放时 612–616 ms，GETODELAY 的平均都是 32.7 KB（170 ms），
程序分不出两者；阻塞的做法下同一个程序写满 192 ms 就停住。恢复之后从当时的位置接着放（集成测试“keeps a program to time while the sound is held”）。

`box.audio.state` 是 `'waiting'` 时，嵌入方在自己的手势里调 `box.audio.resume()`（box 在页面上时；frame 模式见“frame”）；audio.js 也在**挂起期间**在文档上听
`pointerdown`、`pointerup`、`keydown`、`touchend`（捕获阶段），有就恢复，不挂起了就拿掉，不碰 `src/display/*`。

## frame

AudioContext 建在 frame 的文档里（Worker 里没有 AudioContext）。用户激活只往祖先传、不传给跨源的子文档，所以嵌入页面上的点击不算
frame 的手势；嵌入页面上没有这个 box 的播放器，`box.audio.resume()` 经内核转给 frame 的文档去调 `ctx.resume()`，那里没有手势。
实测（`tests/e2e/steps/98-audio.mjs`）：

| | Chromium 153（无头） | Firefox 155（容器里起了 PulseAudio 的空设备） | WebKit 26.6（Linux，无头） |
| --- | --- | --- | --- |
| 不开 `autoplay`：不点 | `waiting` | `playing` | `waiting` |
| 不开：嵌入方在自己按钮的点击里调 `box.audio.resume()` | `waiting` | `playing` | `waiting` |
| 不开：用户在 frame 里点（显示接在页面上，frame 可见） | `playing` | `playing` | `playing` |
| 开 `autoplay`、frame 隐藏：不点 | `playing` | `playing` | `waiting` |
| 开：嵌入方在按钮的点击里调 `box.audio.resume()` | `playing` | `playing` | `waiting` |

**限制**：

- **不开 `autoplay` 时，嵌入方的 `resume()` 放不出 frame 里的声音**（Chromium、WebKit 实测）：要么给 frame 开 `allow: ['autoplay']`，要么
  让用户在 frame 里点一下（frame 要可见，显示接在页面上）。
- **WebKit 里开了 `autoplay` 也不放，嵌入方的 `resume()` 也不行：隐藏的 frame 在 WebKit 里出不了声**，只有可见的 frame、用户在里面点。
- Chromium 开了 `autoplay` 一开始就放，不必调 `resume()`。这是无头版的结果：它的顶层页面不论 `--autoplay-policy` 怎么给都不点就放；
  桌面版的顶层页面没有过用户手势时，委托给 frame 的自动播放是不是也要等嵌入页面上的一次点击，没有核实（要人测）。
- Firefox 那一列是 Playwright 给它的配置（页面与 frame 都不点就放），看不出 Firefox 自己的规则（要人测）。

页面模式的“挂起、点一下恢复”在测试里是把上下文挂起来量的（无头的三家在 Playwright 下顶层页面都不点就放）。

## 热路径

样本走普通的 `write()`：WALI 把数据编进系统调用通道，内核拷进环；Worklet 从环里直接读，只换成浮点写进自己的输出。OSS 的 ioctl 由 WALI
的适配层（`src/runtime/wali/oss.ts`）编解码，写不经过它。

比过“直接写”：适配层认出 `/dev/dsp` 的描述符，`write` 时只发地址与长度，内核从进程的内存直接拷进环，少一份拷贝。量下来 4 KiB 一次省
2.4 µs（Node）到 4.3 µs（Chromium），只是声音时长（21 ms）的 0.01–0.02%，欠载上看不出来；代价是每个程序的每一次 `write()` 都多走一层
判断、通道头占一个字，还因此出过一次回归（Node.js 运行时的原生库没有通道头），所以不用（数字见“数字”的 write()）。经通道写 `/dev/dsp`
比写同样大小的 `/dev/null` 多 4–5 µs（内核把字节从通道拷进环），细处没有查。

起头、欠载、收尾不爆音：Worklet 在 4 ms 里淡入；环空了时保持最后一个样本并在 4 ms 里淡出（欠载记一次，不论多长），数据回来再淡入；
DRAIN（关闭）放完再淡出，STOP（被杀）立即淡出。音量用 Worklet 的 `gain` 参数，从上一次的值起 20 ms 的线性渐变。

## 不用时零开销

没有程序写 `/dev/dsp` 时：不建 AudioContext、不载 audio.js 与 audio.worklet.js、不加监听、线程与定时器（`open` 也不建，SDL 枚举时就是
打开再关）。用的时候：audio.js（ES 模块）在页面或 frame 的文档里按需 `import`，worklet 由它 `addModule`，与 h5box.js 放在一起。

## 数字

工作站的容器里量（`tests/e2e/audio-bench.mjs`，无头 Chromium 153 与 Firefox 155，Firefox 用起了 PulseAudio 空设备的镜像；48 kHz
立体声 S16，`dsp tone` 每次写 4096 字节，每项 60 s；“负载”是每个核一个空转的程序）。同一项两次量的差别不小，只看量级。

**欠载**（60 s 里的次数；每一项都放完了 11.52 MB，程序写完用 59.8–61.9 s）：

| 缓冲 | Chromium 空闲 | Chromium 负载 | Firefox 空闲 | Firefox 负载 |
| --- | --- | --- | --- | --- |
| 2 × 4096 字节（42.7 ms，SDL3 要的） | 0、2 | 5、57 | 0、0 | 60、42 |
| 3 × 4096（64 ms） | 0 | 1 | 0 | 7 |
| 4 × 4096（85.3 ms，给 SDL3 的） | 0 | 1 | 0 | 1 |
| 默认（36864 字节，192 ms） | 0 | 0 | 0 | 0 |
| `sdl3-demo --beep` 本身，2 × 4096 | 3 | 89 | 0 | 18 |
| `sdl3-demo --beep` 本身，4 × 4096 | 0 | 0 | 0 | 2 |

**延迟**：一次写之后 GETODELAY 的平均（环里的加浏览器报的 `baseLatency + outputLatency`，后者在括号里）。4 × 4096：Chromium
113–131 ms（36–52 ms）、Firefox 95–98 ms（21 ms）；默认缓冲：Chromium 198–243 ms（12–60 ms）、Firefox 202–203 ms（21 ms）。浏览器报的
那部分是容器里的空设备的，按键到出声要在真机上量（“要人测”）。

**起头**：从流开始到它的上下文跑起来，Chromium 0.14 s、WebKit 0.17 s、Firefox 1.97 s（`98-audio` 里一直放的程序；Firefox 是容器里
那个慢，见“没有手势时”）。量数里有几次最长的一次 `write` 等了 1.4–1.9 s（Chromium 是每页第一个流），其余 0.05–0.18 s，没有单独查。

**Worklet**：一个量子（128 帧，48 kHz 时 2.67 ms）的换算，2 声道 Chromium 3.9–13.1 µs、Firefox 1.3–2.1 µs（各三次），单声道更少（`Renderer`
放在页面的主线程上计时：音频线程里量不到）；至多量子的 0.5%。

**write()**：一次的纳秒数（`dsp bench 30000`：每种 15 轮、每轮 2000 次成批计时，取中位数；起点、留着直接写的 c6f58fc、现在三棵树轮流
各跑 6 次，再取中位数；本机，Chromium 153 无头；`/dev/dsp` 在 Node 里接一个不放的接收端，在 Chromium 里上下文在跑）：

| | `/dev/null` 1 B | 64 B | 4096 B | 管道 64 B | `/dev/dsp` 4096 B |
| --- | --: | --: | --: | --: | --: |
| Node，起点 | 862 | 809 | 2493 | 1835 | — |
| Node，直接写 | 867 | 894 | 2512 | 1854 | 5303 |
| Node，现在 | 943 | 869 | 2531 | 1985 | 7710 |
| Chromium，起点 | 831 | 901 | 2390 | 1797 | — |
| Chromium，直接写 | 807 | 917 | 2412 | 1662 | 2674 |
| Chromium，现在 | 976 | 946 | 2345 | 1632 | 6988 |

不写 `/dev/dsp` 的 `write()` 三者在噪声里（同一格前后两轮能差 100–200 ns）；`write` 的代码与起点逐字相同。

**体积**（`scripts/build.mjs` 的 dist，比起点多出的，原始 / gzip -9 字节）：

| 文件 | 多出 | 什么时候载 |
| --- | --- | --- |
| h5box.js | 1168 / 445 | 总是（`box.audio`、接收 `audio` 消息、按需 `import`） |
| frame.js | 356 / 133 | frame 模式 |
| lite.js | 734 / 297 | 精简 box（`box.audio` 的同一个实现） |
| kernel.worker.js | 9661 / 3253 | 总是（`/dev/dsp`） |
| process.worker.js | 1652 / 587 | 总是（WALI 的 OSS ioctl 适配） |
| audio.js（新） | 3009 / 1372 | 第一个流开始时 |
| audio.worklet.js（新） | 2335 / 1153 | 同上 |

## 测试

- 单元（`tests/unit/audio.test.ts`）：环的读写与绕回、两个消费者交接、U8 与 S16 的换算、单声道送到每个声道、欠载只计一次、淡入淡出、
  暂停、DRAIN 与 STOP、缓冲布局、WALI 的 ioctl 编解码、没有内核的 `box.audio`。
- 集成（`tests/integration/audio.test.ts`，`tests/programs/dsp.c`，接收端 `audio-sink.ts` 照 Worklet 渲染）：各 ioctl 与打开方式、三种格式与
  采样率的正弦（频率、电平、声长）、阻塞与非阻塞写、`poll`、GETODELAY 与 GETOPTR 随时间、SYNC、挂起时照常走时与恢复、欠载计数、被杀时
  停与淡出、关闭时放完、两个程序同时放、`EBUSY`、`box.audio` 的状态、音量与静音、`write()` 写 `/dev/dsp` 与写别的文件的耗时、
  `ffmpeg -f oss` 的样本都经 `write()`。
- 浏览器（`tests/e2e/steps/98-audio.mjs`）：见文件开头；没有声音设备的 Firefox（回归的容器）里核对程序照常走时与收尾、写明原因跳过其余。
- 量数：`tests/e2e/audio-bench.mjs`（手动）。

## 要人测

| 项 | 怎么测 |
| --- | --- |
| 听感 | 三家桌面版：`ffmpeg -i <一首歌> -f oss /dev/dsp`、`sdl3-demo --beep`，页面与 frame 各一次：有没有爆音、断续、变调 |
| 延迟 | 有声卡的机器上 `sdl3-demo --beep`，按键到出声（录屏带声音、或用麦克风对着键盘），与 `info().streams[].latencyMs` 比 |
| 自动播放 | 三家桌面版，第一次打开页面不点：`state` 应是 `waiting`；点一下页面恢复；frame 不开 `autoplay` 要在显示里点，开了隐藏也能放 |
| 后台 | 切到别的标签页 1 分钟：声音不断、欠载不涨（浏览器对放声音的标签页不节流，未核实） |
| 起头 | 桌面 Firefox：`sdl3-demo --beep` 一起来就按键，响不响；`onState` 有没有先报一下 `'waiting'`（上下文 500 ms 里没跑起来时会，容器里要 1.97 s） |

## 以后

- 录音：`getUserMedia`（frame 要 `microphone`）进同样的环，`/dev/dsp` 的读方向与 GETISPACE。
- ALSA：多数新程序走 ALSA（libasound 的 `pcm` 插件可以接到同一个环，或在 libasound 里写一个 `ioplug`）；PulseAudio、PipeWire 更重。
- raylib：miniaudio 0.11.25 在 Linux 上没有 OSS 后端（I 节），要改它的平台判断或给 raylib 写一个 Custom 后端。
- `/dev/mixer`：没有；音量归嵌入方（`box.audio.volume`）。`mmap` 方式（`DSP_CAP_MMAP`）没有。
