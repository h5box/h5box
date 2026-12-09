# 串口：Web Serial 到 /dev/ttyUSB<n>

> 现状：已实现，**真设备待测**（见[真设备清单](#真设备清单)）。浏览器授权的 Web Serial 口映射为 `/dev/ttyUSB<n>`（蓝牙为 `/dev/rfcomm<n>`），支持 `stty`/`cat`/`echo`/BusyBox `microcom`、Python `termios`/`fcntl`/`select` 与 `pyserial`/`miniterm`/`mpremote`/`esptool`。接口与实现见 [`src/api/serial.ts`](../src/api/serial.ts)、[`src/kernel/serial.ts`](../src/kernel/serial.ts)、[`src/serial/driver.ts`](../src/serial/driver.ts)、[`line.ts`](../src/serial/line.ts)、[`page.ts`](../src/serial/page.ts)、[`port.ts`](../src/serial/port.ts)。本文只记设计取舍、跨模块约定、踩坑、实测数字、已知限制与真设备清单。

## 入口、frame 与按需约束

- **桌面入口**（位置见 [desktop.md](desktop.md#外壳的桌面模式)，截图：[菜单](serial-entry-zh.png)、[提示](serial-connected-zh.png)）：仅以 `'serial' in navigator` 显隐（不取值调用）；**菜单打开即预载 `serial.page.js`**（3.9 KB，不载驱动），免慢网点击超时失去手势。重选已有同 VID/PID 设备约 **2 秒**（`20 × 100 ms`）后才提示，先等两块同芯片中新授权那块出现在 `getPorts()`。
- **嵌入方（`box.serial`）各宿主错误分歧**：
  - 页面模式下 `request()` 须在用户手势同步阶段调（frame 模式由浮条再点获手势，见下）；选好瞬间设备被拔返回 `null`。
  - **无 Web Serial / 无串口宿主**：页面模式完整 box 及不给 `serialPorts` 的 Node 完整 box 上，`request()` 报 `EOPNOTSUPP`、`ports()` 报 `ENODEV`（Node 传了 `serialPorts` 时 `ports()` 正常，但无 `navigator.serial` 故 `request()` 仍报 `EOPNOTSUPP`）；**精简 box（`LiteBox`）** 上 `supported` 为 `false`，**`request()` 与 `ports()` 均报 `ENODEV`**（`src/lite/box.ts`，`serial` 不计入 `ignoredOptions`，见 [lite.md](lite.md)）；`onChange()` 在无串口宿主上既不报错也不回调（须用 `supported` 或 `ports()` 探）。
  - Node 经 `serialPorts` 传 `SerialHost`（`src/serial/port.ts`），**不接宿主真串口**（避免原生依赖，仅用于自写适配或测试假口）。
  - 无已接设备不建占位节点；`/etc/h5box/agent.md`（`tools/userland.mjs`）提示模型无设备时请用户经桌面菜单连接。
- **frame 模式**（`boot({ frame: { url, allow: ['serial'] } })`，截图：[授权条](serial-frame-bar-zh.png)）：
  - **权限策略坑**：Chromium 未加 `allow: ['serial']` 时 frame 内 `navigator.serial` 仍在，仅 `document.featurePolicy.allowsFeature('serial')` 为 `false`。`serial.page.js` 先查此项直接拒 `NotAllowedError`（不浮条），`ports()` 走 `getPorts()` 报 `EACCES`，桌面入口仍在但点后提示缺 `allow`。`box.serial.supported` 反映嵌入页浏览器，不反映 frame 是否允许。
  - **错误对象差异**：页面模式 `request()` 透传浏览器 `DOMException`；frame 模式经 `MessageChannel` 回来的选口失败包成**无 `errno` 的 `H5BoxError`**，消息以浏览器异常名开头（`NotFoundError:`、`NotAllowedError:`；frame 无 Web Serial 为 `NotSupportedError:` 而非 `EOPNOTSUPP`）；仅旧版 `frame.js`（缺 `hello.serial`）报 `EOPNOTSUPP`。
  - **授权条与键盘交接约定**（`src/serial/page.ts`、`src/display/page.ts`、`src/frame/own.ts`）：嵌入页点击不构成 frame 手势，故 `request()` 在 frame 顶浮条让用户再点“选择设备…”（隐藏的未接屏幕 frame 临时露 `3em`，叠条至末条答完才藏，期间接屏幕则不藏）。条靠 `data-h5box-own` 与 `h5box-keyboard-back` 协调屏幕：条持焦时屏幕 `away`（不误报 `taken`，网页窗口 `focus()` 抢了也会交回条上）；选择框关后仅焦点仍在 `document.body` 时归还，且文档重获焦后须等 **`SETTLE = 250 ms`**（点击关框与窗口回焦先后不定，其间按下/聚焦不抢回；新条中止前条等待）；归还由屏幕定去处（原屏幕/网页窗口回原处，原嵌入页或条在时去过嵌入页［`to('page')`］回嵌入页最后聚焦元素，焦点仍在 iframe 上才回；切标签页/离开窗口不算去过嵌入页；叠条逐层还下条）。离开条后再用键盘回条：须从 iframe 后面 `Shift+Tab` 倒着进 frame 才落条（条在 DOM 末尾；从 iframe 前面顺 `Tab` 进 frame 会落屏幕且屏幕自己收掉 `Tab`，到不了条）。未接屏幕隐藏 iframe 后焦点落嵌入页 `body`、不回发起按钮（回按钮须在常驻 `h5box.js` 多 78 B，刻意不做）。
- **按需载入与常驻体积红线**：
  - 不用串口时零载入，内核 Worker 不读 `navigator.serial`（`97-serial.mjs` 断言读取次数为 0）。`boot({ serial: true })` 启动并行问一次 `getPorts()`（Chromium Worker 首次 0.2 ms），有已授权口才 `importScripts` 载 `serial.js`；**区别**：首次调 `box.serial.ports()` 或 `onChange()` 会立刻发 `ports` RPC（不先判有无已授权口），在有 Web Serial 的浏览器直接拉起 `serial.js`（17.3 KB），嵌入方启动页不要盲挂 `onChange()` 以免打破零载入；`request()` 与桌面入口则在用户选出口后才发 `scan` RPC 载 `serial.js`（取消不载，仅打开桌面菜单或 frame 收到 `request()` 先载 `serial.page.js`）。
  - `src/kernel/serial.ts` 用元组 `SerialKit`（非对象属性——esbuild 压局部变量不压属性名）向 `serial.js` 注入 `Tty`/`TtyFile`/`KError`/`MemFs`/`sleepOn`/`E`，驱动包内禁带内核类副本；`src/api/serial.ts` 同理用闭包非类。
  - `FRAME_OWN`/`KEYBOARD_BACK` 须留在 `src/frame/own.ts`，**禁放进 `src/frame/protocol.ts`**（后者打进 `frame.js`，会改压缩变量名、打破常驻零增量）。

## 设备、线路参数与收发约定

- **节点、编号与 `/sys`**：USB 与无 USB 号串口统称 `/dev/ttyUSB<n>`（188, n），蓝牙（`bluetoothServiceClassId`）为 `/dev/rfcomm<n>`（216, n，真设备未测）；次设备号 8 位，每类上限 256；权限 `0660 root:dialout`（gid 20，盒内默认 root）。任意首个串口来时若 `/sys` 未挂载即挂 `sysfs`，仅带 VID/PID 的 USB 口在其下建 `pyserial` `list_ports`（mpremote 按 VID/PID 找口、esptool 认 PID `1001` 靠此）所需条目；独立挂载不进快照（[snapshots.md](snapshots.md)）。
- **拔插、挂断与重枚举**：拔掉后已开 fd 读回 0，写与 ioctl 回 `EIO`（`TIOCSPGRP` 为 `ENOTTY`），`poll` 报 **`POLLIN | POLLOUT | POLLERR | POLLHUP`**，控制终端会话首进程收 `SIGHUP` + `SIGCONT`。fd 未全关前编号保留不复用，重插落下一个号（同 Linux）。`termios` 跨关闭保留、插回重置。换身份重枚举（如 ESP32-S3 应用口 `303a:4001` → ROM 口 `303a:1001`）在 Web Serial 算新设备须另授权，回应用口自动恢复。
- **宿主口开合与“关不完”坑**：首 `open` 才调 `port.open()`，末 `close()` 立即返回并后台排空（至多 30 s `closing_wait`，硬件流控 CTS 低亦算未发完）→ 按 `HUPCL` 放 DTR/RTS → `port.close()`（把口让给其他标签页/程序）；排空期间再来 `open` 取消关口续用，正在关口时 `open` 阻塞等其关完（9600 波特 4 KiB 约 4.3 s、115200 约 0.4 s，上限 `max(30 s 剩余, 1 s)`，可 `EINTR` 打断）。口被占用或非 root 遇 `TIOCEXCL` 报 `EBUSY`。`writer.close()` 超限（关口 `max(30 s 剩余, 1 s)`、改参数 `1 s`）标 `busy` 记 dmesg（`open` `EBUSY`、改参数留原值），直到结束才恢复并按原参重开未关 fd；硬件流控 CTS 持续低时关口等满 30 s 后 `writer.abort()`，改参数先等在途 `writer.write` 至多 1 s 后仍未完或 CTS 低直接 `writer.abort()`（无在途写时不等），不进 `busy`。
- **线路参数、控制线与缓冲**：Web Serial 仅 `open()` 传参，故仅波特率/位宽/校验/停止位/硬件流控变化时关口重开（Linux 6.6 `tcsetattr` 顺序，等排空/开口可 `EINTR`；CS5/CS6 保留原位宽，清 `CMSPAR`/`CIBAUD`，口拒绝的波特率留原值记 dmesg）。`B0` 放 DTR/RTS、离开抬起，打开时非 `B0` 才抬起（`B0` 开后设回原状）。`TIOCMSET`/`MBIS`/`MBIC` 在**单次 `setSignals()`** 内设 DTR/RTS 并等完成才返回（调用间 `sleep` 即线上真实时序，esptool 复位靠此）；`TIOCGICOUNT` 记 `cts`/`dsr`/`dcd` 双沿变化（**仅 RI 只计下降沿**，同 Linux）与收发/线路错误计数（`overrun` 恒 0）。`IXON`（收 STOP/START/`IXANY` 停续发、关 `IXON` 恢复）与 `IXOFF`（未读满 64 KiB 停读发 STOP/读走发 START）仅串口实现（`Tty` 对 pty/控制台已实现 `TCXONC` 且 `IXON` 仅剥离字符），串口另覆写 `TCXONC` 使 `TCOOFF` 与远端 STOP 分开记（远端 START 解不开 `TCOOFF`，同 Linux `n_tty`）。驱动排队与 `bufferSize` 均 **4 KiB**（对齐 Linux `usb-serial` 且限制 `tcdrain` 不可见的滞留量），合并零碎写，未发 < `WAKEUP_CHARS = 256` 报 `POLLOUT`，`TCOFLUSH` 对在途写 `writer.abort()` 换新流，输出满丢回显防互锁；未读满 64 KiB 停读（`IXOFF` 发 STOP），后续溢出由浏览器报 `BufferOverrunError`。

## 安全边界

- **授权给源而非盒内进程**：盒内 `0660 root:dialout` 与 `TIOCEXCL` 拦不住同源网页直调 `navigator.serial`。网页窗口（[desktop.md](desktop.md#安全)）在页面模式下位于嵌入页源（须 `web.links` 放行），frame 模式下位于 frame 源（默认放行；同源子 frame 照权限策略继承 `allow: ['serial']`，按规范推断、未实测）。
- **同源多盒互相可见**：浏览器按源记授权，同页多盒或共用 frame 源的多嵌入方都能把彼此授权的口挂成 `/dev/ttyUSB<n>` 并打开；理论先开者占、后者 `EBUSY`（真浏览器是否如此及 Chromium 记 frame 授权是否按嵌入页分区均未核实，见清单第 8、9 步）。互不信任的盒须各用独立 frame 源（[architecture.md](architecture.md#隔离的源)）。

## 与 Linux 的差别与限制

- **CDC-ACM 亦叫 `ttyUSB<n>`**：Web Serial 不分协议类，Linux 上为 `/dev/ttyACM<n>`（166）的设备（ESP32-S3/MicroPython/Leonardo 等）硬编码路径须改名，走 `list_ports` 不受影响。
- **`TIOCGSERIAL`/`TIOCSSERIAL` 与 RS-485 ioctl 回 `ENOTTY`**：为保常驻体积未在进程 Worker 常驻 `struct serial_struct` 编解码（约 +300 B；pyserial 仅 `set_low_latency_mode()` 用）；Linux 多数 USB 串口亦不支持 RS-485。
- **`tcdrain()`/`TIOCOUTQ` 看不到浏览器与 OS 侧最多 4 KiB**：发完 `tcdrain` 立刻拉低 RTS 切方向的 RS-485 半双工会截尾。
- **校验/帧错不落到字节**：Web Serial 只抛流错，`INPCK`/`IGNPAR`/`PARMRK` 对校验错无效仅计数（break 按 `IGNBRK`/`BRKINT`/`PARMRK` 照常处理）。
- **控制线变化靠 50 ms 轮询**：`TIOCMIWAIT` 每 50 ms 查 `getSignals()`；`TIOCGICOUNT` 仅在调用 `TIOCMGET`/`TIOCMIWAIT` 时采样，间隔内往返跳变漏计。
- **末次 `close()` 当即返回、后台排空**：Linux 在末次 `close()` 内同步等发完（至多 30 s），h5box 末次 `close()` 当即返回、排空在后台；依赖 `close()` 同步排空的程序须先显式 `tcdrain()`（排空期重开续用、正关口时 `open` 阻塞等完且可 `EINTR`）。
- **改参数重开与 `-hupcl` 留不住 DTR**：改参数必关口重开，USB CDC 关/开口时控制线跳变由浏览器与 OS 决定（待真设备核实）；末次 `close()` 后台排空后必关浏览器口，`-hupcl` 保不住 DTR，Arduino 类板子每次打开仍会复位。
- **`VMIN > 1` 与 `VTIME` 字节间计时未做**（`src/kernel/tty.ts` 共用行规程，pty 同）：非规范模式有 1 字节即返，`VMIN = 0` 时 `VTIME` 总超时有效；pyserial 不受影响，靠 `VMIN` 凑帧的 C 程序须自行循环读。
- **浏览器支持**：Chromium 89+ 原生、Firefox 151+ 须装站点权限附加组件、Safari 无；仅安全上下文且 frame 须 `allow: ['serial']`；Playwright 的 Firefox/WebKit 无 Web Serial。
- **BusyBox `stty` 速度打乱数**（如 `494780232614400 baud`，pty 同，早于串口即存在）：设置生效，读取须用 coreutils `stty` 或 Python（重编未排期，[handover.md](handover.md) 第 9 节）。
- **以后**：`TIOCGSERIAL`（须先省出常驻体积）；按波特率估算线上时间改进 `tcdrain`（待真设备结果再定）。

## 数字

- **体积**（`npm run build && node scripts/pack-dist.mjs`，同一提交与同一 `node_modules` 下 `--no-build` 逐字节一致，包内含提交号与提交时间戳故只记差值；相对串口合入前 `b835dbf`→合入 `bd8185c`，另有键盘认条 `8d166a4`，raw / gzip -9 字节）：
  - 常驻增量：页面模式 **+1,793 / +729**（`h5box.js` +884/+357、`kernel.worker.js` +529/+213、`process.worker.js` +380/+159）；frame 模式 **+1,981 / +787**（另 `frame.js` +188/+58；键盘认条常驻 0 增量）。
  - 其余按需已有包增量：`screen.js` +923/+242（含键盘认条）、`desktop.js` +266/+93、`lite.js` +148/+64。
  - 新增按需包：`serial.js` **17,331 / 7,038**、`serial.page.js` **3,921 / 1,999**（已含键盘认条 +1,447 / +644）；发布包总增：`bd8185c` 相对 `b835dbf` 为 +21,981 B（65→69 文件），键盘认条于 `8d166a4` 另增 +1,767 B。
- **时延与吞吐**（`tests/integration/serial-bench.ts`、`tests/e2e/serial-bench.mjs`，4 核云端容器，不限速回环假口，Python 写 1 B 读回 300 次中位数与灌 1 MiB，各 5 遍）：

| 环境 | 串口 1 B 往返 | 串口 1 MiB 吞吐 | pty 1 B 往返 | pty 1 MiB 吞吐 |
| --- | --- | --- | --- | --- |
| Node 22 | 39、22、111、13、12 µs | 23.3、20.5、34.2、38.2、39.5 MiB/s | 7、7、5、7、5 µs | 16.2、16.2、16.9、20.5、17.9 MiB/s |
| Chromium 158 | 15、15、10、10、10 µs | 32.5、33.8、47.3、57.7、50.1 MiB/s | 5 µs（5 遍） | 34.8、49.2、60.1、46.9、44.2 MiB/s |

  真设备上 USB 全速帧间隔（1 ms）与设备自身延迟远大于上述开销。
- **开机**（Chromium 158，7 遍中位数，`boot()` / 首条命令完）：不开 `serial` **95.3 / 157.5 ms**；`serial: true` 无口（原生 API **76.7 / 136.6 ms**，假口 89.3 / 147.6 ms）；`serial: true` 授权 1 口（假口 **93.5 / 159.9 ms**，内核起后 **15.2 ms**［13.8–17.0］就绪）。`getPorts()`（Worker 首次 0.2 ms、再次 0.12 ms）与载 `serial.js` 均与开机并行，差在噪声内；假口几行另多一次测试拦截 Worker 脚本的开销。
- **终端热路径不回退**（Node，`b835dbf` 前后交替 5 轮每轮取 3 次最优中位数）：会话终端 `seq 1 200000` 改前 788 ms / 改后 800 ms，`script` pty 125 / 121 ms（噪声内，pty 读写路径未改）。
- **测试入口**：单测 `tests/unit/serial-{line,bar}.test.ts` 与 `display-page.test.ts`；Node 集成 `tests/integration/serial.test.ts`（50 用例，假口 `fake-serial.mjs`）；pyserial 套件 `node scripts/pyserial-tests.ts`（钉 3.5 + sha256，`--dir` 用已解压目录）；浏览器 `STEP_FILES=97-serial.mjs npm run test:e2e`（`SERIAL_SHOTS=<目录>` 另拍本文截图）与 `99-display-webwin.mjs`。

## 真设备清单

准备：桌面版 Chrome/Edge（HTTPS 或 localhost，带桌面），先关掉占口程序（Arduino IDE、其他标签页）。无网/装不了包时只做第 1 步非 pip 部分（`dmesg`/`ls`/`stty`/`microcom`）与第 3、5、8、10 步（全用自带命令）。例板为 ESP32-S3（TinyUSB CDC 应用口 `303a:4001`，ROM USB-Serial/JTAG 口 `303a:1001`，B=BOOT、R=RESET）。

1. **连上并看固件输出**：启动器 → “连接串口设备…” 选板，核对提示 `/dev/ttyUSB0` 与 `USB 303a:4001`；跑 `dmesg | tail -3`、`ls -l /dev/ttyUSB*`（`0660 root dialout 188, 0`）、`stty -F /dev/ttyUSB0`（coreutils `stty` 显 `9600`）；`microcom -s 115200 /dev/ttyUSB0`（Ctrl+X 退）看固件输出，按 R 复位应见断开重连（TinyUSB CDC 须 DTR 抬起，打开即抬起）。可装包时 `pip install pyserial`，测 `python3 -m serial.tools.list_ports -v` 与 `python3 -m serial.tools.miniterm /dev/ttyUSB0 115200`（Ctrl+] 退）。
2. **下载模式与只读 esptool（不烧写）**：固件应用口（`303a:4001`）上 `esptool` 的 DTR/RTS 自动复位多半进不了下载模式（ESP-IDF TinyUSB CDC 默认不认这套，要看固件），故手动按住 B 点 R 松 B 进 ROM 口 `303a:1001`，旧口消失后重新授权新口。**装法坑**：`pip install esptool` 因 `cryptography` 无盒内 wheel（需 Rust 编译）失败，改用 `pip install --no-deps esptool esp-pylib pyserial reedsolo intelhex rich-click click rich markdown-it-py mdurl pygments`（PyYAML 也不要）。跑 `esptool --port /dev/ttyUSB0 --before no-reset --after no-reset chip-id`、`flash-id`、`read-mac`（esptool 5 写法，`chip_id`/`no_reset` 也认；记下是否因先 9600 后切 115200 引发的重开——先跑过 `stty 115200` 为两次——令芯片退出下载模式；默认不加 `-b` 免改波特率多一次重开，另试 `-b 460800`）。最后不带 `--before`/`--after` 跑 `chip-id`：esptool 认 PID `1001` 走 `TIOCMSET` 自动复位回应用，ROM 口消失、原应用口免授权回来。
3. **占号与拔插**：终端开 `microcom /dev/ttyUSB0` 不关时 B+R 换 ROM 口并授权，应得 `/dev/ttyUSB1` 且旧 microcom 读到 EOF；关后再换回 `ttyUSB0`。拔线节点消失（写 `EIO`），插回免授权恢复。
4. **MicroPython 板**（有则测）：`pip install mpremote`，测 `mpremote connect list`、`connect auto repl`（Ctrl+] 退）、`exec "print(1+1)"`。
5. **USB 转串口线**（CH340/CP2102 短接 TX-RX）：`stty -F /dev/ttyUSB0 115200 raw -echo` 下 `cat` 与 `echo hello` 回环，再试 9600 与 `parenb`。Arduino Uno 类板测 `stty -F /dev/ttyUSB0 -hupcl` 关再开，确认仍会因重开抬 DTR 复位。
6. **Firefox 151+**：装站点权限附加组件重做第 1 步；授权后在控制台（及切到内核 Worker）与 Chrome 中各跑 `(await navigator.serial.getPorts())[0] === (await navigator.serial.getPorts())[0]`，核对是否为 `true`（驱动靠对象同一性认口）。
7. **frame 模式真选择框与焦点**（`frame: { url, allow: ['serial'] }` 接屏幕）：点嵌入页按钮调 `request()`，鼠标与纯键盘（Tab/Enter）各跑一遍选择与取消（`NotFoundError`），核对焦点归位；选择框开着时分别点嵌入页输入框（Chrome 选择框可能随之关上，Xvfb 有头 Chrome 153 真选择框已实测焦点留在输入框）与屏幕、切标签页再回按取消，核对焦点去向（同环境点屏幕关框先回窗口约 1 ms 内按下 6/6 留屏幕，Esc 250 ms 后归位；真桌面 WM 先后可能不同）。
8. **两标签页同开一口**：标签页 A 开 `microcom -s 115200 /dev/ttyUSB0`，标签页 B（同页开机接回口）跑 `cat /dev/ttyUSB0`，核对是否 `EBUSY` 及 dmesg 提示，关 A 后再开。
9. **frame 授权是否分嵌入页**：两不同源嵌入页共用同一 frame `url`，A 授权后查 B 的 `box.serial.ports()`，核对是否可见。
10. **硬件流控不挂住**（FTDI 等 CTS 悬空）：`time stty -F /dev/ttyUSB0 crtscts`、`time echo hi > /dev/ttyUSB0`、`time stty -F /dev/ttyUSB0 -crtscts` 均应当即返回，之后 `stty -F /dev/ttyUSB0` 正常、非 `EBUSY`。
