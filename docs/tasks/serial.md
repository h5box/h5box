# 任务书：串口 `/dev/ttyUSB0`（Web Serial，按需加载）

> 12-06 用户定：把 Web Serial 做成按需加载的串口设备，盒里叫 `/dev/ttyUSB0`。
> 共用规矩见 [README.md](README.md)。云端对话，分支 `task/serial`，报告 `docs/tasks/serial.report.md`。
> **本任务要改内核与运行时**：README“不许做”里“内核不改”那条对本任务不适用；`tools/release/`、`.github/` 照旧不改。

## 目标

1. **用起来与 Linux 的 USB 串口一样**：
   - 用户在浏览器里授权一个串口设备（USB 转串口、开发板），盒里出现 `/dev/ttyUSB0`（再接一个是 `ttyUSB1`……），拔掉就消失。
   - `stty`、`cat`、`echo` 能用。Python 的 `termios`、`fcntl`、`select` 能用。
   - pyserial（纯 Python，不用重编）以及基于它的 miniterm、mpremote、esptool 能用。
2. **按需**：
   - 不用串口的页面不加载串口的代码，也不碰 `navigator.serial`。
   - 常驻的包几乎不长。
3. **性能**：控制台、pty 与别的读写路径不许变慢。

## 已知情况（主会话 12-06 读过代码；12-05 的估计在 [browser-capabilities.md](../browser-capabilities.md) K 节）

- **浏览器**：
  - Web Serial 在 Chromium 89 起有；Firefox 151 起有，但要装自动生成的站点权限附加组件；Safari 没有。
  - 只在安全上下文里能用（HTTPS 或 localhost）。frame 里还要 `allow="serial"`。
  - 内核那种专用 Worker 里有 `navigator.serial`（12-05 在 Chromium、Firefox 实测）。授权过的口，内核 Worker 能直接用 `getPorts()` 拿到并打开。
  - `requestPort()` 只能在页面上、在用户手势里调。frame 模式下要 frame 自己文档里的手势，嵌入方页面上的点击传不进去。
- **参数只能在打开时给**：波特率、数据位、校验、停止位、流控只能在 `open()` 时给，改了要关了重开（esptool-js 改波特率就是这么做的）。
  DTR、RTS、break 用 `setSignals()` 设，CTS、DSR、DCD、RI 用 `getSignals()` 读，都是异步的。
- **终端层**：`src/kernel/tty.ts`（582 行）。
  - `Tty` 有行规程：规范模式、回显、信号键、输出加工。它的“硬件一侧”是嵌入方（`input()` 与 `onOutput`）；pty（`pty.ts`）把对端装成 `peer`。
  - 已有的 ioctl：TCGETS、TCSETS*、TIOCGWINSZ、FIONREAD、TIOCOUTQ（恒为 0）、TCFLSH、TCSBRK（空操作）、TCXONC。
  - 没有的：termios2（TCGETS2、TCSETS2，BOTHER 任意波特率）、TIOCM*、TIOCSBRK、TIOCCBRK；`src/shared/abi.ts` 里也还没有这些常量。
- **设备怎样注册**：
  - 节点用 `k.devfs.root.mknod`，打开方法用 `k.devices.set(dev, open)`，例子见 `src/kernel/dsp.ts` 末尾；设备号在 `src/kernel/devices.ts`。
  - 程序一侧 ioctl 参数的编解码在 `src/runtime/wali/`：`syscalls.ts`，`/dev/dsp` 的在 `oss.ts`。
- **按需加载的先例**：
  - 内核 Worker 用 `importScripts` 装 IIFE 包（`display.js`、`display.bus.js`、`gpu.webgpu.js`）：见 `src/kernel/worker.web.ts` 约 195 行与 `scripts/build.mjs`。
  - 页面上 `box.audio` 按需 `import('audio.js')`：见 `src/api/audio.ts`。
  - frame 能开的能力列在 `src/api/frame.ts` 的 `FRAME_CAPABILITIES`。
- **Linux 的 USB 串口**：
  - 主设备号 188，`crw-rw---- root dialout`。初始 termios 是 `B9600|CS8|CREAD|HUPCL|CLOCAL`。
  - 拔掉时，打开着的文件挂断：读回 0，写与 ioctl 回 `EIO`。
  - 最后一个关闭时，有 HUPCL 就放下 DTR、RTS；设成 B0 也放下 DTR、RTS。
- **pyserial 与 esptool 怎么调**（凭印象，动手前对照它们的源码核实）：
  - pyserial 3.5 在 Linux 上用 tcgetattr、tcsetattr、TCGETS2 与 TCSETS2（非标准波特率）、TIOCMBIS、TIOCMBIC、TIOCMGET、
    TIOCINQ、TIOCOUTQ、tcflush、tcsendbreak、TIOCSBRK、TIOCCBRK。
  - pyserial 读时用 `select` 等超时：`select` 说可读而 `read` 读不到，它就报设备断开。
  - esptool 在 Linux 上默认的复位用 TIOCMSET 一次同时设 DTR 与 RTS，两步之间 `sleep` 0.1、0.05 秒。

## 先读

- `AGENTS.md`（整份，用读文件的工具读）、[README.md](README.md)。
- 文档：
  - [browser-capabilities.md](../browser-capabilities.md) K 节。
  - [architecture.md](../architecture.md) 里终端、设备、按需加载几节。
  - [audio.md](../audio.md)：另一个“页面授权加内核设备”的例子。
  - [testing.md](../testing.md) 的“命令”与“怎样加测试”。
- 代码：
  - `src/kernel/tty.ts`、`pty.ts`、`devices.ts`、`dsp.ts`、`worker.web.ts`
  - `src/runtime/wali/syscalls.ts`
  - `src/api/audio.ts`、`src/api/frame.ts`

## 环境（全新云端容器）

1. `npm install`；照 README 把 v0.8.0 release 的程序包 `h5box-apps-0.8.0.tar.gz` 解进 `demo/`（带程序的测试要用盒里的 Python）。
2. `npm run build`。
3. 盒里：`node bin/h5box.mjs --rootfs demo/rootfs.h5img sh`。
4. 测试命令照 testing.md；单步 `STEP_FILES=<文件> npm run test:e2e`；合入前跑 `npm run regress -- --plan` 与 `npm run regress`（affected）。
   Firefox、WebKit 由主会话在工作站跑。
5. 下载的第三方程序（pyserial 等）放仓库外的临时目录，钉版本、核 sha256，不进仓库。

## 要做

### 1. 设备

- 授权过、并且插着的口，在盒里成 `/dev/ttyUSB<n>`：
  - 取最小的空号；主设备号 188，次设备号 n。
  - 属主、属组与权限照 Linux，盒里的默认用户要能打开。
- 拔掉（`disconnect` 事件）：打开着的文件挂断，节点删掉。插回（`connect` 事件）：节点重新出现。
- `dmesg` 照 Linux 的样子记接上与断开，带 USB 的厂商号与产品号（`getInfo()`），让人分得清哪个口是哪个设备。
- 浏览器那边的口：有进程打开设备时才 `open()`，最后一个进程关闭时就关掉，好让别的标签页、别的程序能用。
  口被别处占着时，`open` 回 `EBUSY`，dmesg 记原因。
- 蓝牙串口（`getInfo()` 里带 `bluetoothServiceClassId`）：命名成 `/dev/rfcomm<n>` 还是不支持，由你定，写进文档。

### 2. termios 与控制线

- **复用 `Tty` 的行规程**：串口的“硬件一侧”就是浏览器的口。默认 termios 照 Linux 的 USB 串口。
- **改参数**：
  - `tcsetattr` 改了波特率、数据位、校验、停止位或硬件流控时，关了重开；没改这些就不重开。
  - 重开的时机照 TCSETS、TCSETSW、TCSETSF 各自的规定（TCSETSW 等发完，TCSETSF 还丢掉输入）。
  - Web Serial 给不了的（CS5、CS6、CMSPAR 等）照 Linux 驱动的做法：用能给的，`tcgetattr` 读回实际生效的值。
- **补 ioctl**：
  - termios2：TCGETS2、TCSETS2、TCSETSW2、TCSETSF2（BOTHER 给任意波特率）。设成 B0 放下 DTR、RTS。
  - 控制线：TIOCMGET、TIOCMSET、TIOCMBIS、TIOCMBIC（DTR、RTS 可写；CTS、DSR、CD、RI 可读）。
  - break：TIOCSBRK、TIOCCBRK；TCSBRK、TCSBRKP 发一次 break。
  - 设控制线的 ioctl 等浏览器的 `setSignals()` 完成了才返回，程序在两次之间 `sleep` 的时间才算数。TIOCMSET 一次调用同时设 DTR 与 RTS。
- **收发**：
  - TIOCOUTQ 报还没交给浏览器的字节数；tcdrain 等写完。
  - FIONREAD 与 `poll`、`select`、`epoll` 的就绪要准。
  - 口那边来得快、程序读得慢时有背压，不无限缓存。
- **其余的**：TIOCMIWAIT、TIOCGICOUNT、TIOCGSERIAL、RS-485，能顺手做的就做；做不了的回 Linux 驱动不支持时回的错误码。
- **范围**：以上只对串口生效。控制台与 pty 的行为、热路径都不变。

### 3. 授权与入口

- **桌面**：
  - 浏览器有 `navigator.serial` 时，桌面上给一个“连接串口设备…”；放哪由你定，截图放进报告。没有时不显示。
  - 点了就调 `requestPort()`；选好的口出现在盒里，并提示它的路径。
- **嵌入方**：给一个 `box.serial`，至少要有：
  - 在用户手势里请求一个口（可带 `filters`）；
  - 列出插着的口（路径、厂商号、产品号、是否有进程打开着）；
  - 口接上、断开时的事件或回调。
- **frame 模式**：
  - `FRAME_CAPABILITIES` 加 `'serial'`。
  - 请求要在 frame 自己的文档里发生（嵌入方页面上的点击传不进 frame）。怎么让嵌入方也用得上（例如在 frame 里浮一个让用户点的条），由你定，写进文档。
- **下次开机**：授权过的口（`getPorts()`）自己接上，不用再选一次。
- **没接设备时**：盒里的程序（包括 AI 调用的命令）看不到 `/dev/ttyUSB*`，怎么提示用户去桌面上点一下，由你定。
  不另造 Linux 没有的行为（比如没接设备时先放一个占位的 `/dev/ttyUSB0`）。

### 4. 按需

- 串口在内核一侧与页面一侧的代码都放进按需加载的包（照 `display.js` 的做法）。
  常驻的 `h5box.js`、`kernel.worker.js` 等只放开关与入口。
- 不用串口的页面不碰 `navigator.serial`。什么时候加载由你定，可以是入口被点、嵌入方调用、开机时发现有授权过的口。
  开机时的判断要花多少时间，量出来。
- **体积**：`npm run build && node scripts/pack-dist.mjs` 打印的字节数，改前改后各记一次；常驻的文件各多多少，单列。
  常驻的文件合计未压缩多出 2 KB 以上，先停下问。

### 5. 测试

- **假口**：仓库里放一个 JS 写的假口，只在测试里用，不进产品包。
  - 它像一个回环插头：写进去的读回来；DTR 接到 DSR 与 CD，RTS 接到 CTS。
  - 可以设成慢速，可以模拟拔掉。
- **单元**：termios 与 `open()` 参数的对应；新 ioctl 的编解码。
- **集成**（Node 宿主，接假口）：
  - 覆盖：`stty -F`、raw 与规范模式、`cat` 与 `echo`、非阻塞读写、`select` 与 `poll` 的超时、改波特率时重开、TIOCM*、break、
    挂断与拔插、背压（灌 1 MB）、两个进程同时打开。
  - 用盒里的 Python 写一个小脚本，照 pyserial 的调用顺序把 `termios`、`fcntl.ioctl`、`select` 走一遍。
- **pyserial**：钉版本下到仓库外，放进盒里，用它自带的测试（`test/test.py` 一类，给它假口的路径）跑一遍。
  跑它的脚本放进 `scripts/`。没过的逐条写原因。
- **e2e**（Chromium 一步就够）：
  - 测试里给内核 Worker 换上假的 `navigator.serial`（例如拦截 Worker 的脚本，在前面加一段），只在测试里这么做。
  - 点桌面入口，在终端里收发，拔掉后节点消失。
  - Firefox 的道由主会话在工作站跑。
- **真设备**：由主会话安排用户测。在 `docs/serial.md` 里写一份用户照着做的清单：
  Chrome 或 Edge 从 localhost 打开，接上板子，miniterm 收发，ESP32 跑 `esptool chip_id`，MicroPython 用 `mpremote`。
  esptool 依赖 cryptography，在盒里装不装得上，先查清写进报告。

### 6. 数字

- 体积：见第 4 步。
- 时延：经假口回环，写 1 字节到读回来，取中位数；Node 宿主与 Chromium 各量一次。
- 吞吐：假口不限速，灌 1 MB。
- 开机：有授权过的口与没有时，各多花多少时间。
- 终端不变慢：在 pty 里跑 `seq 1 200000` 一类的命令。改前改后两棵树轮流各跑 5 次，取中位数。

### 7. 文档

- 新写 `docs/serial.md`，写这些：
  - 怎么用，桌面入口与 `box.serial`，frame 要加的 `allow`；
  - 浏览器支持，与 Linux 的差别，限制；
  - 数字，真设备清单。
- 跟着改：
  - [browser-capabilities.md](../browser-capabilities.md) 的 K 行与 K 节、[status.md](../status.md) 的对比表与路线图；
  - [architecture.md](../architecture.md) 的终端与设备、[desktop.md](../desktop.md) 的入口、frame 的说明；
  - `AGENTS.md` 的文档导航加一行（每板块少于 50 行、每行少于 100 字）。

## 不做

- 自己在 WebUSB 上写 USB 转串口的驱动（CH340、CP210x 一类，给没有 Web Serial 的浏览器用），以及 WebHID、蓝牙 GATT。
- Node 宿主上接主机真的串口（要原生依赖）；给运行时加新的依赖。
- 通用的“设备插件”接口：这次只做串口。内部口的接口写清楚，留给以后别的设备参考。
- 摄像头、录屏。
- 为串口开额外的权限：它与别的设备在同一个沙箱里。

## 交付

照 README。
