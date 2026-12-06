# 串口：Web Serial 到 /dev/ttyUSB<n>

> 状态（2026-12-06，任务书 [tasks/serial.md](tasks/serial.md)，报告 [tasks/serial.report.md](tasks/serial.report.md)）：做完，
> 真设备待测（见“真设备清单”）。用户在浏览器里授权一个串口设备（USB 转串口、开发板），盒里就有 `/dev/ttyUSB0`，拔掉就没有；
> 盒里的程序照 Linux 的写法用它：`stty`、`cat`、`echo`、BusyBox 的 `microcom`，Python 的 `termios`、`fcntl`、`select`，pyserial 与
> 基于它的 miniterm、mpremote、esptool（esptool 的装法见“真设备清单”）。驱动是按需加载的包，不用串口的页面不碰 `navigator.serial`。

## 用法

**桌面**：浏览器有 Web Serial 时，任务栏的启动器菜单里有“连接串口设备…”（在“任务管理器”“浏览器”之后、程序之前；没有 Web Serial
时不显示）。点了就是浏览器自己的选择框；选好后右下角提示路径与 USB 的厂商号、产品号，关掉选择框什么也不说。

![启动器菜单里的“连接串口设备…”](serial-entry-zh.png) ![连上之后的提示](serial-connected-zh.png)

**嵌入方**：`box.serial`（`src/api/serial.ts`）。

```ts
box.serial.supported;                                   // 有 Web Serial、在安全上下文里（精简 box 永远是 false）
button.onclick = async () => {                          // 要在用户的手势里调：浏览器在这一刻查手势
  const port = await box.serial.request({ filters: [{ usbVendorId: 0x303a }] }); // filters 原样交给 requestPort()
  // { path: '/dev/ttyUSB0', usbVendorId: 0x303a, usbProductId: 0x4001, open: false }；用户关了选择框：NotFoundError
};
await box.serial.ports();                               // 插着的、授权过的口；宿主没有串口时（精简 box，不给 serialPorts 的 Node）ENODEV
const stop = box.serial.onChange((ports) => { … });     // 现在的一次，之后每次插、拔、授权、被盒里打开或关上
const box2 = await boot({ serial: true });              // 开机时就接上以前授权过的口（见“按需与开销”）
```

- `SerialPortInfo`：`path`、`usbVendorId`、`usbProductId`、`bluetoothServiceClassId`（各有才有）、`open`（盒里有进程开着它）。
- `request()` 没有 Web Serial 时 `EOPNOTSUPP`；口在选好的一刻又被拔了时 `null`。
- **frame 模式**：`boot({ frame: { url, allow: ['serial'] } })`，iframe 的 `allow` 加 `serial`。选择框要 frame 自己文档里的手势，嵌入方页面上的
  点击进不去，所以 frame 里的 `request()` 先在 frame 顶上浮一条“这个页面要连接一个串口设备 [选择设备…] [取消]”，用户点“选择设备…”
  才开选择框。frame 隐藏着（没接屏幕）时它先临时露出在页面顶上、3em 高、与页面一样宽，答完再藏起来（条期间嵌入方接上了屏幕的，
  不藏）。“取消”同关掉选择框（`NotFoundError`）。接着屏幕时条只能用指针（鼠标、触摸）点：键盘交接把焦点交回嵌入页面（条不是屏幕），
  Tab 与回车到不了它。frame 里的桌面入口照常。比 `h5box.js` 旧的 frame（不认这个请求）回 `EOPNOTSUPP`。
- **frame 不开 `allow: ['serial']` 时**：浏览器的权限策略不许 frame 用 Web Serial（Chromium 里 `navigator.serial` 照样在，
  `document.featurePolicy.allowsFeature('serial')` 是 false）。`request()` 当即以 `NotAllowedError: the frame may not use Web Serial: …`
  拒绝，不浮条、不打扰用户；`ports()` 是 `EACCES`；frame 里桌面的“连接串口设备…”还在（浏览器有 Web Serial），点了提示
  “这个页面不许用串口：frame 要加 allow: ['serial']”，不开选择框。`supported` 说的是嵌入页面的浏览器有没有 Web Serial。

  ![frame 里的条](serial-frame-bar-zh.png)

- **Node**：`createKernel({ serialPorts })`、`bootH5Box({ serialPorts })` 给一个 `SerialHost`（`src/serial/port.ts`，`navigator.serial` 的
  一部分）；不给时没有串口。Node 上不接主机真的串口（要原生依赖）；测试里给的是回环假口（`tests/integration/fake-serial.mjs`）。
- **没接设备时**：盒里没有 `/dev/ttyUSB*`，与 Linux 上没插设备一样，不放占位的节点。镜像里给模型的说明（`/etc/h5box/agent.md`）
  有一句：串口设备要用户在桌面菜单点“连接串口设备…”之后才有，没有就请用户去点。

## 设备

| | 做法 |
| --- | --- |
| 名字 | `/dev/ttyUSB<n>`，取最小的空号；主设备号 188，次设备号 n。蓝牙串口（`getInfo()` 带 `bluetoothServiceClassId`）是 `/dev/rfcomm<n>`、216（没有真设备测过）。没有 USB 号的口（电脑自带的串口）也叫 `ttyUSB<n>` |
| 属主与权限 | `crw-rw---- root dialout`（gid 20，基础系统的 `/etc/group` 有 `dialout:x:20:`）。盒里默认是 root；别的用户要在 dialout 组里 |
| dmesg | 接上：`usb 1-1: New USB device found, idVendor=303a, idProduct=4001` 与 `usb 1-1: webserial converter now attached to ttyUSB0`；拔掉：`usb 1-1: USB disconnect` 与 `webserial ttyUSB0: converter now disconnected from ttyUSB0`；`1-N` 的 N 是次设备号加 1 |
| `/sys` | 第一个口来时挂一个 sysfs（盒里原来是空目录），放 pyserial 的 `list_ports` 读的几项：`/sys/class/tty/ttyUSB0/device` → `…/usb1/1-1/1-1:1.0/ttyUSB0`，`idVendor`、`idProduct`、`bNumInterfaces`。mpremote 按 VID/PID 找口、esptool 认 ESP 芯片的 USB-Serial/JTAG（PID 1001）靠它。快照不带它 |
| 浏览器的口何时开着 | 第一个 `open` 时 `port.open()`，最后一个关闭时等发完（至多 30 秒，Linux 的 closing_wait）、按 HUPCL 放下 DTR 与 RTS，再 `port.close()`：别的标签页、别的程序这时能用 |
| 被别处占着 | `open` 回 `EBUSY`，dmesg：`ttyUSB0: cannot open the port: … (in use by another tab or program?)`。`TIOCEXCL` 之后别的进程的 `open` 也是 `EBUSY`（root 除外，同 Linux） |
| 拔掉 | 打开着的文件挂断：读回 0，写与 ioctl 回 `EIO`，`poll` 报 `POLLIN \| POLLHUP \| POLLERR`（pyserial 据此报设备断开）；以它为控制终端的会话收 SIGHUP；节点与 `/sys` 项删掉。还有文件开着时它的编号留着：这时插回的是下一个号，文件都关了号才空出来（Linux 也是） |
| 插回 | 浏览器的 `connect` 事件：节点重新出现，termios 回到新设备的初值 |
| 换个身份回来 | 比如 ESP32-S3 进下载模式：固件的口（303a:4001）没了，ROM 的口（303a:1001）是另一个设备，要用户再授权一次；回到应用后固件的口自己回来，不用再选（`tests/integration/serial.test.ts` 有这一串） |

termios 跨关闭保留（`stty -F /dev/ttyUSB0 115200` 之后再开还是 115200，Linux 的 USB 串口也是）；初值同 Linux 新插的 USB 串口：
`B9600 | CS8 | CREAD | HUPCL | CLOCAL`，`ICRNL | IXON`，规范模式带回显，`stty -F` 的输出与 Linux 一字不差。

## termios 与 ioctl

线路规程是内核自己的 `Tty`（规范模式、回显、信号键、输出加工），驱动是它的“硬件一侧”（`TtyPeer`）。Web Serial 的参数只能在
`open()` 时给，所以：

- 波特率、数据位、校验、停止位、硬件流控变了才关了重开浏览器的口；别的（回显、规范模式等）不碰口。TCSETSW 先等发完，TCSETSF 还丢掉输入。
- 给不了的照 Linux 驱动的做法用能给的、读回实际值：CS5、CS6 保留原来的位数；CMSPAR（mark/space 校验）与单独的输入波特率（CIBAUD）清掉；
  口不收的波特率（浏览器的 `open()` 拒了）保留原来的、dmesg 记一行。
- B0 放下 DTR 与 RTS，离开 B0 抬起；打开时（不是 B0）抬起，同 Linux。

| 请求 | 做到哪一步 |
| --- | --- |
| TCGETS、TCSETS、TCSETSW、TCSETSF | 见上 |
| TCGETS2、TCSETS2、TCSETSW2、TCSETSF2 | BOTHER 给任意波特率（浏览器收不收由它与设备定）；B0 时 `c_ospeed` 读回 0 |
| TIOCMGET | DTR、RTS 是设下的；CTS、DSR、CD、RI 由 `getSignals()` 读 |
| TIOCMSET、TIOCMBIS、TIOCMBIC | 一次调用一次 `setSignals()`，DTR 与 RTS 同一步；完成了才返回，所以程序在两次调用之间 `sleep` 的时间就是线上的时间（esptool 的复位靠这个） |
| TIOCSBRK、TIOCCBRK | `setSignals({ break })` |
| TCSBRK | 参数 0：先等发完，再发 250 ms 的 break；非 0：只等发完（`tcdrain()`） |
| TCSBRKP | 参数是十分之一秒，0 是 250 ms |
| TIOCOUTQ | 还没交给浏览器的字节（见“收发”） |
| FIONREAD（TIOCINQ）、TCFLSH | 行规程的；TCOFLUSH 连正在交给浏览器的那一块也放弃（`writer.abort()`） |
| TCXONC | TCOOFF、TCOON 停与续发送；TCIOFF、TCION 立刻发 STOP、START 字符 |
| TIOCEXCL、TIOCNXCL | 见“设备” |
| TIOCMIWAIT | 每 50 ms 看一次 `getSignals()`（Web Serial 没有控制线变化的事件） |
| TIOCGICOUNT | cts、dsr、rng、dcd 的变化（每次读控制线时与上一次比：TIOCMGET、TIOCMIWAIT），rx、tx，frame、parity、brk、buf_overrun |
| TIOCGSERIAL、TIOCSSERIAL、TIOCGRS485、TIOCSRS485 | `ENOTTY`（见“与 Linux 的差别”） |

**软件流控**只在串口上做（控制台与 pty 不变）：IXON 时收到 STOP 停发、START 续发（IXANY：任何字符都续）；IXOFF 时输入积到 64 KiB
发 STOP、读走后发 START。**硬件流控**是 CRTSCTS → `open({ flowControl: 'hardware' })`。

**break 与线路错误**：Web Serial 用读流的错误报（BreakError、FramingError、ParityError、BufferOverrunError），之后换一条新流。break 照
`IGNBRK`、`BRKINT`（清输入、给前台进程组 SIGINT）、`PARMRK`（`\377 \0 \0`）处理，不然是一个 `\0`；另三种只计数（TIOCGICOUNT）。

## 收发

- **写**：驱动排至多 4 KiB（Linux 的 usb-serial 也排 4 KiB），一块一块交给浏览器（`open()` 的 `bufferSize` 是 4 KiB）。未发的少于 256 字节
  （n_tty 的 WAKEUP_CHARS）才报可写（`poll` 的 `POLLOUT`），满了 `write()` 阻塞、`O_NONBLOCK` 得 `EAGAIN`。
- **读**：行规程里积到 64 KiB 就不再从浏览器的流里取，浏览器自己的缓冲满了之后丢的算它的 BufferOverrunError；程序读走一些再接着取。
  `FIONREAD`、`select`、`poll`、`epoll` 的就绪都是行规程的，准。
- **回显**：输出队列满时回显丢掉（不让收与发互相卡住）。
- 宿主的口的每个操作（开、关、设控制线、break）排成一队依次做；读与写各一个循环。

## 按需与开销

| 什么时候 | 做什么 |
| --- | --- |
| 页面不碰串口 | 什么都不载；内核 Worker 不读 `navigator.serial`（e2e 数了它读的次数）；页面上只有桌面菜单用 `'serial' in navigator` 看有没有（不取值、不调用），`box.serial.supported` 被读时才取 |
| `boot({ serial: true })` | 内核起来时问一次 `getPorts()`（Chromium 的 Worker 里 0.2 ms）；有授权过的口才载 `serial.js` |
| 第一次调 `box.serial` 的 `ports()`、`onChange()`、`request()` | 内核 Worker 载 `serial.js`（`importScripts`） |
| 点桌面入口、frame 收到 `request()` | 页面或 frame 的文档载 `serial.page.js`（选择框、提示、条），内核载 `serial.js` |

常驻的包只有开关与入口：`src/kernel/serial.ts`（第一次要串口时把内核自己的 `Tty`、`TtyFile`、`KError`、`MemFs`、`sleepOn`、`E` 交给
`serial.js`，驱动的包里没有它们的副本）、`src/api/serial.ts`、进程 Worker 里几个 ioctl 的编解码、frame 的请求与条的转发。

## 与 Linux 的差别与限制

- **都叫 `ttyUSB<n>`**：Linux 上 USB CDC-ACM 设备（ESP32-S3 自带的 USB、MicroPython 板、Arduino Leonardo 一类）是 `/dev/ttyACM<n>`
  （主设备号 166），这里也是 `ttyUSB<n>`：Web Serial 只给 VID/PID，不说是哪一类。写死 `/dev/ttyACM0` 的程序要改成 `ttyUSB0`；
  靠 `list_ports` 找口的（mpremote、esptool）不受影响。
- **TIOCGSERIAL/TIOCSSERIAL 回 `ENOTTY`**：Linux 的 usb-serial 支持；pyserial 只在 `set_low_latency_mode()` 里用。为了守常驻的体积没做
  （`struct serial_struct` 的编解码要常驻在进程 Worker 里，约 300 字节）。RS-485 两个也回 `ENOTTY`（Linux 的 USB 串口驱动多数也不支持）。
- **tcdrain 之后线上还可能有字节**：TIOCOUTQ 与 tcdrain 只看得到还没交给浏览器的，浏览器与系统里的那一段（至多 4 KiB）看不见。
  靠“写完、tcdrain、立刻放下 RTS”切方向的 RS-485 半双工会截尾。
- **校验与帧错误不落到字节上**：Web Serial 只说流出了错，不说是哪个字节，所以 `INPCK`、`IGNPAR`、`PARMRK` 对校验错不起作用，只计数。
- **控制线变化靠轮询**（TIOCMIWAIT 50 ms 一次），cts、dsr、rng、dcd 的计数只在读控制线（TIOCMGET、TIOCMIWAIT）时数，两次之间来回变的数不到。
- **改参数要关了重开浏览器的口**：在 USB CDC 的设备上浏览器关口、开口时控制线怎样变由浏览器与系统定（真设备上看，见清单）。
- **浏览器**：Web Serial 在 Chromium 系 89 起有（Chrome、Edge）；Firefox 151 起有，要装它自动生成的站点权限附加组件；Safari 没有。
  只在安全上下文（HTTPS、localhost）里；frame 里要 `allow: ['serial']`。Playwright 的 Firefox 与 WebKit 没有（不装假口时入口不显示、`supported` 是 false）。
- **BusyBox 的 `stty` 打出来的速度是乱数**（`speed 494780232614400 baud`，pty 上一样，改前的树也是）：设置照样生效，读要用 coreutils 的 `stty`
  （装了 GNU 用户态的镜像里 `stty` 就是它）或 Python。要重编 BusyBox 才修得了，记在报告里。

## 数字

**体积**（`npm run build && node scripts/pack-dist.mjs`；改前是任务书所在的 `b835dbf`）：

| 文件 | 改前 | 改后 | 差（gzip -9 的差） | 什么时候载 |
| --- | --- | --- | --- | --- |
| `h5box.js` | 108,808 | 109,669 | +861（+335） | 常驻（页面） |
| `kernel.worker.js` | 533,636 | 534,165 | +529（+207） | 常驻 |
| `process.worker.js` | 102,996 | 103,399 | +403（+159） | 常驻 |
| `frame.js` | 20,471 | 20,659 | +188（+58） | frame 模式常驻 |
| `desktop.js` | 72,608 | 72,853 | +245（+82） | 接了桌面才载 |
| `lite.js` | 25,353 | 25,501 | +148（+64） | 精简 box 才载 |
| `serial.js`（新） | — | 15,416（gzip 6,441） | | 见“按需与开销” |
| `serial.page.js`（新） | — | 2,474（gzip 1,355） | | 同上 |
| 包 `h5box-dist-0.8.0.tar.gz` | 2,118,270，65 个文件 | 2,136,930，69 个文件 | +18,660 | |

常驻合计：页面模式 +1,793 字节（gzip +701），frame 模式（嵌入方的 `h5box.js` 加 frame 里的三个）+1,981 字节（gzip +759）。

**时延与吞吐**（经回环假口、不限速；Python 在盒里写 1 字节到读回来 300 次取中位数，灌 1 MiB；同样的量 pty 主从两端对照；各跑 5 遍，
`node tests/integration/serial-bench.ts`、`node tests/e2e/serial-bench.mjs`；云端容器，4 核）：

| | 串口：写 1 字节到读回 | 串口：1 MiB | pty：写 1 字节到读回 | pty：1 MiB |
| --- | --- | --- | --- | --- |
| Node 22（5 遍的中位数） | 39、22、111、13、12 µs | 23.3、20.5、34.2、38.2、39.5 MiB/s | 7、7、5、7、5 µs | 16.2、16.2、16.9、20.5、17.9 MiB/s |
| Chromium 158 | 15、15、10、10、10 µs | 32.5、33.8、47.3、57.7、50.1 MiB/s | 5 µs（5 遍） | 34.8、49.2、60.1、46.9、44.2 MiB/s |

时延是假口的（一次 `ReadableStream` 的往返）加内核的；真设备上 USB 的帧间隔（全速 1 ms）与设备自己的远大于它。

**开机**（Chromium 158，各 7 遍的中位数；`boot()` 返回 / 第一条命令做完）：

| | `boot()` | 第一条命令 |
| --- | --- | --- |
| 不给 `serial` | 95.3 ms | 157.5 ms |
| `serial: true`，没有授权过的口（假口） | 89.3 ms | 147.6 ms |
| `serial: true`，浏览器自己的 Web Serial（没有授权过的口） | 76.7 ms | 136.6 ms |
| `serial: true`，授权过一个口（假口） | 93.5 ms | 159.9 ms |

差都在噪声里：开机时的判断是一次 `getPorts()`（Worker 里第一次 0.2 ms，第二次 0.12 ms），与开机并行；有授权过的口时载 `serial.js`
也与开机并行，内核起来之后 15.2 ms（13.8–17.0）设备就在。用假口的几行还多一次测试拦截 Worker 脚本的开销。

**终端不变慢**（Node，改前 `b835dbf` 与改后两棵树轮流各 5 轮，每轮取 3 次里最好的）：会话终端上 `seq 1 200000`，改前 788、798、811、787、770 ms
（中位数 788），改后 789、800、817、781、800 ms（中位数 800）；盒里 `script` 开的 pty 上同一条，改前中位数 125 ms，改后 121 ms。
两种量法一快一慢，在噪声里；`tty.ts` 只改了注释与一个返回类型，pty 的读写路径没变。

## 测试

| 层 | 文件 | 跑法 |
| --- | --- | --- |
| 单元 | `tests/unit/serial-line.test.ts`：termios 与 `open()` 参数的对应、读回的实际值、新 ioctl 的 WALI 编解码 | `npm run test:unit` |
| 集成（Node） | `tests/integration/serial.test.ts`：设备、参数、控制线与 break、收发与背压、拔插与换身份、`box.serial`；带程序的一组（`stty`、`cat`、`echo`、照 pyserial 调用顺序的 Python、灌 1 MiB、`EAGAIN`、dialout、SIGHUP） | `node --test tests/integration/serial.test.ts` |
| pyserial 自带的测试 | `scripts/pyserial-tests.ts`：钉 pyserial 3.5、核 sha256，下到仓库外，在盒里接假口逐个文件跑 | `node scripts/pyserial-tests.ts`（`--dir` 用已解开的） |
| 浏览器 | `tests/e2e/steps/97-serial.mjs`：给内核 Worker 换上假的 `navigator.serial`（`tests/e2e/serial-fake.mjs`，拦截 Worker 的脚本在前面加一段）；桌面入口、终端收发、拔插、`request()` 与 filters、开机、frame 的入口与条 | `STEP_FILES=97-serial.mjs npm run test:e2e`；`SERIAL_SHOTS=<目录>` 另拍本文的截图 |

假口（`tests/integration/fake-serial.mjs`）只在测试里用：回环插头（写进去的读回来，DTR 接 DSR 与 CD，RTS 接 CTS），能限速（固定字节每秒，
或按打开时的波特率算线速）、按住不收、被占用、拔掉插回、报 break 与线路错误。

## 真设备清单

给用户照着做；每步记下看到的（截图或复制终端的字）。默认盒里能联网装包（线上演示）；装不了包时只做不带 pip 的几步。

**准备**：Chrome 或 Edge（电脑版），从 HTTPS 或 localhost 打开有桌面的页面；先关掉别的占着这个口的程序（Arduino IDE 的串口监视器、
别的标签页里的串口工具），否则盒里 `open` 得 `EBUSY`。

**例：ESP32-S3 小板**（USB `303a:4001`，Windows 上是 `COMx`，产品串 “Espressif Device”：固件用 ESP-IDF 的 TinyUSB 出的 CDC，不是芯片自带的
USB-Serial/JTAG；板上 B 是 BOOT、R 是 RESET）。

1. **连上，看固件的输出**
   - 启动器菜单 → “连接串口设备…” → 选这块板。提示应是 `串口设备已连接：/dev/ttyUSB0`、`USB 303a:4001`。
   - 终端里：`dmesg | tail -3`（有 `idVendor=303a, idProduct=4001` 与 `attached to ttyUSB0`）、`ls -l /dev/ttyUSB*`（`crw-rw---- … root dialout 188, 0`）、
     `stty -F /dev/ttyUSB0`（`speed 9600 baud; line = 0;`）。
   - `microcom -s 115200 /dev/ttyUSB0`（BusyBox，Ctrl+X 退出）：固件打印的字出来；按 R 复位时板子会重新枚举，口应先断（dmesg 有
     `USB disconnect`，microcom 读到结束）再回来。TinyUSB 的 CDC 多半要 DTR 抬起才发，盒里打开时就抬起（同 Linux）。
   - 能装包时：`pip install pyserial`，`python3 -m serial.tools.list_ports -v`（`USB VID:PID=303A:4001`），
     `python3 -m serial.tools.miniterm /dev/ttyUSB0 115200`（Ctrl+] 退出），收发一遍。
2. **进下载模式，只读的 esptool**
   - 固件的口（4001）上 esptool 的 DTR/RTS 自动复位多半进不了下载模式（ESP-IDF 的 TinyUSB CDC 默认不认这套，要看固件），所以手动进：
     按住 B，点一下 R，松开 B。板子换成 ROM 的口（`303a:1001`，“USB JTAG/serial debug unit”）：盒里 `/dev/ttyUSB0` 消失；这是另一个设备，
     要再点一次“连接串口设备…”授权它。
   - 装 esptool：`pip install esptool` 会因 `cryptography` 失败（它没有盒里能用的 wheel，要 Rust 编译；只有 `espsecure` 用它）。改用
     `pip install --no-deps esptool esp-pylib pyserial reedsolo intelhex rich-click click rich markdown-it-py mdurl pygments`（PyYAML 也不要）。
   - `esptool --port /dev/ttyUSB0 --before no-reset --after no-reset chip-id`，再 `flash-id`、`read-mac`（esptool 5 的写法；`chip_id`、`no_reset`
     也认）。**不烧写。**esptool 自己先按 9600 打开、再设成 115200（它为 CH341 的老驱动留的写法），盒里因此在浏览器里关了重开一次口
     （参数只能在打开时给，Linux 不用）；口先被设成别的速度（比如先跑过 `stty -F … 115200`）时是两次。看这几下会不会让芯片复位、退出下载模式。
     不加 `-b`（改波特率又要重开）；另记一次加 `-b 460800` 的结果也有用。
   - 最后不带 `--before`、`--after` 跑一次 `chip-id`：esptool 认出 PID 1001，用 USB-Serial/JTAG 的复位顺序（经 TIOCMSET 一步一步设 DTR、RTS），
     末了的复位让板子回到应用：ROM 的口没了，固件的口自己回来（已授权过，不用再选）。不跑这步就按 R 回到应用。
3. **拔插与编号**
   - 在一个终端里 `microcom /dev/ttyUSB0` 开着不关，再按 B+R 进下载模式并授权 ROM 的口：新口是 `/dev/ttyUSB1`（旧文件还占着 0 号，
     Linux 也是这样）；microcom 那边读到结束。关掉它之后再换一次，新口回到 `ttyUSB0`。
   - 拔掉 USB 线：节点消失，开着它的程序读到结束、写得 `EIO`；插回：节点回来，不用再授权。
4. **MicroPython 板**（有的话）：`pip install mpremote`，`mpremote connect list`（应列出 `/dev/ttyUSB0` 与 VID:PID），`mpremote connect auto repl`
   进 REPL（Ctrl+] 退出），`mpremote exec "print(1+1)"`。
5. **USB 转串口线**（CH340、CP2102 一类，有的话）：TX 与 RX 短接成回环，`stty -F /dev/ttyUSB0 115200 raw -echo`，一个终端 `cat /dev/ttyUSB0`，
   另一个 `echo hello > /dev/ttyUSB0`；再换 9600、带校验（`stty … parenb`）各一遍。
6. **Firefox 151 起**（装它提示的站点权限附加组件）把第 1 步做一遍。
7. **frame 模式**（有嵌入 h5box 的页面时：`frame: { url, allow: ['serial'] }`，接着屏幕）：嵌入页面上的按钮调 `box.serial.request()`，
   frame 顶上出条；用鼠标点“选择设备…”，浏览器的选择框应开着（这时焦点被交回嵌入页面的按钮），选这块板，`request()` 得
   `/dev/ttyUSB0`。再试一次“取消”（`NotFoundError`）。

装不了包时：第 1 步的 `dmesg`、`ls`、`stty`、`microcom`，第 3 步，第 5 步都只用盒里自带的命令。

## 以后

- TIOCGSERIAL（要先省出常驻的体积）；按波特率估算线上时间让 tcdrain 更准（等真设备的结果再定）。
- 驱动的接口（`src/serial/port.ts`：列出与增减的来源、带 `open`/`close` 的口、它的流）可以给以后别的“宿主给对象、内核按需打开成设备节点”的设备照着起头。
