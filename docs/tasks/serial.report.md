# 报告：串口 `/dev/ttyUSB0`（分支 `task/serial`）

> 三段都交了：内核一侧与测试（第一段）、授权与入口、浏览器步骤（第二段）、数字、文档、回归（第三段）；之后是主会话转来的复审
> （第四段）：必改 4 条、一起改的各条、文档三条都做了，见“复审修正”。常驻合计未压缩与复审前持平（gzip 多 28 字节）；
> “接着屏幕时键盘到不了条”照主会话说的等用户定，没做。
> 起点是任务书所在的提交 `b835dbf`（开发分支），不是 `origin/main`。用法、ioctl 表、差别、数字、真设备清单都在 [serial.md](../serial.md)；
> 这里写做了什么、怎么验的、拿不准的、要主会话安排的。
> **还要人做的**：Firefox、WebKit 的道（工作站）；真设备（照 serial.md 的“真设备清单”，主会话说放在合入后的线上演示上做）。
> **整道回归**在复审修正之后的代码上又跑过（`--since 7487c12`）：剩下的失败只有改前就失败的 7 条（6 条 e2e、1 条 integration），
> 见“复审修正”的“复跑”；第三段的见“回归”的末尾。

## 提交

| 提交 | 内容 |
| --- | --- |
| `2e8dbcc` feat | 驱动 `src/serial/`（按需包 `serial.js`）、内核入口 `src/kernel/serial.ts`、ioctl 常量与 WALI 编解码、平台钩子、构建目标 |
| `badeb41` feat | 软件流控（IXON/IXOFF/TCXONC），输出队列与“可写”的判据照 Linux，修两处驱动的错（见“测试查出来的”） |
| `922fe01` test | 假口 `tests/integration/fake-serial.mjs`，单元 `tests/unit/serial-line.test.ts`，集成 `tests/integration/serial.test.ts` |
| `fbf3c7e` test | `scripts/pyserial-tests.ts`：在盒里跑 pyserial 自带的测试 |
| `7047234` docs | 本报告的第一段 |
| `2294377` refactor | TIOCGICOUNT 的整组整数由驱动给，进程 Worker 少一段编码（常驻体积） |
| `9148dc6` feat | 授权与入口：`box.serial`、桌面的“连接串口设备…”、`boot({ serial })`、frame 的 `allow: ['serial']` 与条、精简 box 的桩 |
| `bc60edb` test | 浏览器步骤 `tests/e2e/steps/97-serial.mjs` 与给内核 Worker 换假口的 `tests/e2e/serial-fake.mjs` |
| `5592798` feat | 镜像里给模型的说明（`/etc/h5box/agent.md`）加一句：串口设备要用户在桌面菜单连上之后才有 |
| `0e9cfde` test | 测量脚本：`tests/integration/serial-bench.ts`（Node）、`tests/e2e/serial-bench.mjs`（浏览器，含开机） |
| `2b31190` test | 板子换个身份回来时的编号（ESP32-S3 进出下载模式，主会话转来的真设备情况） |
| `9ab77ea` test | 浏览器步骤的截图改中文；隐藏的 frame 露出来那一刻的点击也等指针到位（修一处偶发卡住，见“测试查出来的”） |
| `cfbaf35` docs | `docs/serial.md`、三张截图，跟着改的 browser-capabilities、status、architecture、desktop、AGENTS.md |
| `34e958a` fix | `serial.js` 没载上时下次再载、开机那次的失败不成未处理的拒绝（加测试）；常驻再省 30 字节；frame 协议里一处说明挪回原位 |
| `5c49a45` docs | 本报告的第二、三段（回归之前），手册的更正 |
| `99bbd2d` fix | 回归查出来的：桌面菜单多了一项，三个已有的桌面步骤要跟着改；条收起时会把刚接上的屏幕藏掉；frame 不给 `allow: ['serial']` 时先说清楚；串口步骤里点条的两处竞争 |
| `d4354fd` docs | 回归一节、最后的体积；手册里 frame 不给 `allow` 时、接着屏幕时键盘到不了条的说明，真设备清单加 frame 模式一步 |
| `7487c12` docs | 推送之后在最后的代码上重跑整道回归的结果 |
| `fbe0f1d` fix | 复审必改 1：软件流控分开远端的停与程序的停，IXON 关掉时接着发，STOP/START 在 ISTRIP 之后判 |
| `7a01ba7` fix | 复审必改 2：线路错误不算口丢了；丢了的口不当场重扫 |
| `2c70848` fix | 复审必改 3：拔蓝牙口不删同号 USB 口在 `/sys` 的条目 |
| `45d2710` fix | 复审必改 4：重开不排在关口等发完后面、能被信号打断，`writer.close()` 限时、发不完标成占用；改参数照 Linux 6.6 的先后；B0 时开口；tcsendbreak 中途拔掉回 `EIO` |
| `266a63f` fix | 写只收队列放得下的，非阻塞回收下的字节数 |
| `a37bb97` fix | scan 先多等几轮新口，再退回已有的同 VID/PID 口 |
| `6d6a0fd` perf | 口忙时排起来的小段并成一次交给口 |
| `b703a4a` fix | 重开时清掉上一回 tcflush 留下的 `discarding` |
| `3ac0c21` fix | frame 里两个 `request()` 重叠时，最后一个答完才藏 iframe |
| `c77ae4d` fix | 桌面菜单打开时就载 `serial.page.js`，点入口赶得上手势 |
| `96185ba` refactor | TCSETS 六个合一支、删 `TIOCM_LE`、导入挪出 sound 块、`port.close` 的说明改对 |
| `2fe76bd` docs | 复审的文档三条与手册的数字、本报告的“复审修正” |
| （本提交）docs | 复审修正之后的整道回归与复跑的结果 |

没动 `src/kernel/loader.ts`、`src/runtime/process.ts`、`src/nodejs/bindings/wasi.ts`（另一个对话在改的三处），也没动 `tools/release/`、`.github/`
（`git diff --stat b835dbf..HEAD -- <这五处>` 无输出）。动了的运行时文件只有 `src/runtime/wali/syscalls.ts`（ioctl 分支）与 `structs.ts`（`writeTermios`）。

## 结构

- `src/serial/port.ts`：内部口的接口（Web Serial 里驱动用到的那一部分，逐条写明）；`navigator.serial` 原样就是一个。
  以后别的“宿主给对象、内核按需打开成设备节点”的设备可以照这三样起头：列出与增减的来源、带 `open`/`close` 的口、它的流。
- `src/serial/line.ts`：termios 与 `open()` 参数的对应、读回的实际值（纯函数）。
- `src/serial/driver.ts`（→ `serial.js`）：驱动。每个口一个内核的 `Tty`，驱动是它的“硬件一侧”（`TtyPeer`）。
- `src/serial/page.ts`（→ `serial.page.js`）：页面一侧，点了入口或 frame 收到请求才载：开选择框、提示、frame 里的条。
- 常驻的只有入口：`src/kernel/serial.ts`（第一次要串口时装 `serial.js`，把内核自己的类交给它，驱动的包里没有这些类的副本）、
  `src/api/serial.ts`（`box.serial`）、进程 Worker 里几个 ioctl 的编解码、`src/api/frame.ts` 与 `src/frame/frame.ts` 里请求的转发。

## 入口（第二段）

- **桌面**：启动器菜单里“任务管理器”“浏览器”之后、程序之前的“连接串口设备…”（没有 Web Serial 时不显示）。截图：
  [serial-entry-zh.png](../serial-entry-zh.png)、[serial-connected-zh.png](../serial-connected-zh.png)（连上之后右下角的提示，带路径与 VID:PID）。
  图标用菜单里“没有图标”的通用图（画一个 SVG 让 `desktop.js` 的 gzip 超过 `tests/unit/shell-files.test.ts` 的 28000 上限，没放宽上限，改用通用图）。
- **`box.serial`**：`supported`、`request(options)`（在手势里调，`filters` 原样交给 `requestPort()`）、`ports()`、`onChange()`。
- **frame**：`FRAME_CAPABILITIES` 加 `'serial'`。嵌入方页面上的手势进不了 frame，所以 frame 里的 `request()` 在 frame 顶上浮一条
  “这个页面要连接一个串口设备 [选择设备…] [取消]”，用户点了才开选择框；frame 隐藏着时临时露出在页面顶上（3em 高），答完再藏起来
  （条期间接上了屏幕的不藏）。接着屏幕时条只能用指针点（见“拿不准的”）。截图 [serial-frame-bar-zh.png](../serial-frame-bar-zh.png)。
  frame 里的桌面入口照常。没给 `allow: ['serial']` 的 frame：`request()` 当即以 `NotAllowedError` 拒绝、不浮条，入口点了说缺什么。
- **开机**：`boot({ serial: true })`：内核起来时问一次 `getPorts()`，有授权过的口才载驱动、接上。仓库里的演示页（`demo/desktop.ts`）开了这个选项；部署的演示站没碰。
- **没接设备时**：不放占位节点；给模型的说明里一句话请用户去桌面菜单点（见上 `5592798`）。这句在镜像构建时写进 `/etc/h5box/agent.md`，
  **要重打镜像才进演示站**（主会话安排）。

## 验收

环境：云端容器，Node v22.23.5，4 核，Playwright 的 Chromium 158.0.8127.88（无头）。程序包 `h5box-apps-0.8.0.tar.gz`
（sha256 `8d04219e…35979`，与 release 的摘要一致）。

（第三段的回归、拆机制与最终复跑的输出在“最终复跑”一节；复审修正之后的在“复审修正”的“复跑”。）

**1. 类型检查**：`npx tsc --noEmit`，无输出。

**2. 单元**：`node --import ./src/lite/just-bash-register.ts --test tests/unit/serial-line.test.ts`：`# tests 20`、`# pass 20`。

**3. 集成**：`node --test --test-concurrency=1 tests/integration/serial.test.ts`（输出见“最终复跑”）。覆盖对照任务书第 5 节：`stty -F`（与 Linux 新插的
ttyUSB 一字不差）、raw 与规范模式、`cat` 与 `echo`、非阻塞读写（`EAGAIN`）、`select` 与 `poll` 的超时、改波特率时重开、TIOCM*、break、
挂断与拔插、换身份回来（ESP32-S3 的 303a:4001 → 303a:1001 → 303a:4001，旧文件开着时新口取下一个号）、背压（灌 1 MiB）、两个进程同时打开、
照 pyserial 调用顺序的 Python 脚本、`box.serial` 在 Node 下。

**4. pyserial 3.5 自带测试**：`node scripts/pyserial-tests.ts`（sdist sha256 `3c77e014…5cddb`，下到仓库外的临时目录，核对后解开，代码只在盒里跑）

```
ok   test.py: 15 tests in 16.714 s: OK
ok   test_advanced.py: 10 tests in 0.051 s: OK
none test_asyncio.py: no tests ran
ok   test_cancel.py: 2 tests in 2.033 s: OK
ok   test_context.py: 1 tests in 0.031 s: OK
ok   test_exclusive.py: 4 tests in 0.041 s: OK (skipped=1)
ok   test_high_load.py: 2 tests in 0.739 s: OK
ok   test_iolib.py: 1 tests in 1.016 s: OK
ok   test_pty.py: 3 tests in 0.005 s: OK
ok   test_readline.py: 5 tests in 3.054 s: OK
ok   test_rfc2217.py: 1 tests in 0.016 s: OK
ok   test_rs485.py: 2 tests in 0.021 s: OK
ok   test_settings_dict.py: 4 tests in 0.001 s: OK
ok   test_threaded.py: 2 tests in 2.037 s: OK
ok   test_timeout_class.py: 4 tests in 2.102 s: OK
ok   test_url.py: 3 tests in 0.040 s: OK
ok   test_util.py: 2 tests in 0.001 s: OK
all 17 test files passed
```

- `test_asyncio.py` 没有可跑的：它要 `serial.aio`，pyserial 3.5 里没有这个模块（挪去 pyserial-asyncio 了），不是盒子的事。
- 它的 `run_all_tests.py` 用 `unittest.findTestCases`，Python 3.13 起没有了（盒里是 3.14），所以逐个文件按它 README 的写法跑。
- 假口在这里按线速收字节（波特率的十分之一每秒）：`test_WriteTimeout`、`test_cancel` 靠字节在线上要花时间。
- 上面是第一段的输出；最终复跑的在“最终复跑”。

**5. 浏览器步骤**：`STEP_FILES=97-serial.mjs npm run test:e2e`（Chromium 158；第二段的输出，第三段多了一步，最后一遍见“回归”的末尾）

```
ok   page is cross-origin isolated and boots (430 ms)
ok   serial: the driver over the browser's own Web Serial, where it has one (nothing is granted here) (587 ms)
ok   serial (page): the desktop's entry connects a device, a program talks through it, unplugged it is gone (1194 ms)
ok   serial (page): box.serial.request() in a click, with its filters (212 ms)
ok   serial (page): a port granted before is there from boot with serial: true, and only then is anything loaded (1323 ms)
ok   serial (frame): the entry in the frame's desktop, and the bar for the embedding page's request() (1373 ms)
ok   serial (frame): a frame that is not shown comes over the page's top for the bar, and goes again (387 ms)
ok   the process worker script is downloaded once per boot, not once per process (0 ms)
ok   no errors were logged to the browser console (0 ms)
chromium 158.0.8127.88: 9 passed, 0 failed, 33 skipped
```

（带 `SERIAL_SHOTS` 连跑 12 次的最后一次；9 个里另 3 个是 run.mjs 自己总跑的步骤。）第一步用的是 Chromium 自己的 Web Serial（没有授权过的口）：驱动在真的 `navigator.serial` 上起来、
`getPorts()` 与事件都通。其余步骤给内核 Worker 换上假的 `navigator.serial`（拦截 `kernel.worker.js`，在前面加一段），页面上的 `requestPort()`
也是假的、要真的用户手势（`navigator.userActivation.isActive`）。每步还核对：不用串口时内核没读过 `navigator.serial`、两个包没被请求；
入口点了 `serial.js`、`serial.page.js` 各载一次。加了截图之后连跑 8 次有 2 次卡在最后一步，修了之后（见“测试查出来的”）带截图连跑 12 次都过。

**6. 盒里的工具**（假口按线速，`pip install --no-index` 从核过 sha256 的 wheel 装；脚本在仓库外，下面是它打的）：

```
$ python3 -m pip install --no-index --find-links /tmp/wheels pyserial mpremote
    Successfully installed mpremote-1.29.0 platformdirs-4.14.9 pyserial-3.5
$ python3 -m serial.tools.list_ports -v
    /dev/ttyUSB0
        desc: ttyUSB0
        hwid: USB VID:PID=1A86:7523 LOCATION=1-1
$ python3 -m pip install --no-index --find-links /tmp/wheels esptool
    ERROR: Could not find a version that satisfies the requirement cryptography>=43.0.0 (from esptool) (from versions: none)
$ python3 -m pip install --no-index --find-links /tmp/wheels --no-deps pyserial reedsolo intelhex rich-click click rich markdown-it-py mdurl pygments esp-pylib esptool
    Successfully installed click-8.5.1 esp-pylib-1.2.1 esptool-5.7.0 intelhex-2.3.0 markdown-it-py-4.3.0 mdurl-0.1.2 pygments-2.21.0 pyserial-3.5 reedsolo-1.7.0 rich-15.0.0 rich-click-1.9.9
$ python3 -c "import yaml"; esptool version
    ModuleNotFoundError: No module named 'yaml'
    esptool v5.7.0
$ esptool --port /dev/ttyUSB0 --connect-attempts 1 chip-id
    ERROR: A fatal error occurred: Failed to connect to Espressif device: Serial data stream stopped: Possible serial noise or corruption.
    DTR/RTS steps 11 11 11 11 00 11 01 10 00 00 00      （假口记下的每次 setSignals：DTR、RTS）
$ esptool --port /dev/ttyUSB0 --before no_reset --after no_reset --connect-attempts 1 chip_id   （旧写法也认）
    DTR/RTS steps 11 11 11 11 11 00
$ mpremote connect list
    /dev/ttyUSB0 None 1a86:7523 None None
miniterm（在终端里开，打一行、回环插头送回来、Ctrl+] 退出）：exit status 0
    "--- Miniterm on /dev/ttyUSB0  115200,8,N,1 ---\r\nhello miniterm\r\n--- Quit: Ctrl+] | Menu: Ctrl+T | Help: Ctrl+T followed by Ctrl+H ---\r\n^]h\r\n--- exit ---\r\n"
$ (echo hello-microcom; sleep 1) | timeout 3 microcom -s 115200 /dev/ttyUSB0 | od -c
    0000000   h   e   l   l   o   -   m   i   c   r   o   c   o   m  \n
```

**esptool 与 cryptography 的结论**：`pip install esptool` 装不上（`cryptography` 没有盒里能用的 wheel；从源码编要 Rust，推断，没在联网的盒里试）；
`cryptography` 只有 `espsecure` 用，`esptool` 包自己不导入它，PyYAML 也不导入（5.7.0 源码里查过、盒里不装 PyYAML 照样跑）。
`pip install --no-deps` 加上面那串依赖就装得上（esptool 是 sdist，在盒里 7 秒编成 wheel）。esptool 跑到了串口：经 TIOCMSET 一步一步做了它的
UnixTightReset（`00 11 01 10 00`：DTR、RTS 同一步设），回环插头不是 ESP 所以连不上，是预期的。

每条命令让浏览器的口按什么速度打开（假口记下的 `open()`；脚本在仓库外，一条接一条跑）：

```
stty 115200: opened at [9600, 115200]; termios now: 115200
stty speed (just reads): opened at [115200]; termios now: 115200
python: open, tcgetattr, close: opened at [115200]; termios now: 115200
pyserial open/close at 115200: opened at [115200]; termios now: 115200
pyserial exclusive open/close: opened at [115200]; termios now: 115200
esptool chip-id, no reset: opened at [115200, 9600, 115200]; termios now: 115200
```

esptool 自己先按 9600 打开、再设成 115200（5.7.0 的 `loader.py`：为 CH341 老驱动留的写法），所以在盒里总要重开（新口是一次：`[9600, 115200]`）。
这对真设备意味着什么见“拿不准的”。

## 最终复跑（第三段）

从这里到“拆机制”跑在 `34e958a` 上；回归也跑在 `34e958a` 上，它查出来的修在 `99bbd2d`，修完重跑的在“回归”的末尾。

**类型检查**：`npx tsc --noEmit`，无输出。

**单元**：`node --import ./src/lite/just-bash-register.ts --test tests/unit/serial-line.test.ts tests/unit/frame.test.ts`：`# tests 68`、`# pass 68`、`# fail 0`。

**集成**：`node --test --test-concurrency=1 tests/integration/serial.test.ts`，连跑 3 遍：

```
run 1: # tests 35 # pass 35 # fail 0 # duration_ms 9515.78426
run 2: # tests 35 # pass 35 # fail 0 # duration_ms 10494.744928
run 3: # tests 35 # pass 35 # fail 0 # duration_ms 10045.703568
```

**pyserial 3.5 自带测试**：`node scripts/pyserial-tests.ts --dir <第一段下载、核过 sha256 后解开的目录>`：17 个文件同第一段，`all 17 test files passed`
（`test.py` 15 个 16.7 秒，其余同上表）。

**拆机制**：对 `src/serial/driver.ts` 做 19 处单点破坏，各跑一遍上面的集成测试（脚本在仓库外，跑完逐处还原，`git diff --quiet src/serial/driver.ts` 为真）：

```
M1 no input backpressure: exit 1; failed: 2
M2 echo never dropped: exit 1; failed: 1
M3 close does not wait for output: exit 1; failed: 1
M4 HUPCL ignored at close: exit 1; failed: 1
M5 DTR and RTS in two steps: exit 1; failed: 3
M6 reopen on every tcsetattr: exit 1; failed: 3
M7 unplug does not hang up: exit 1; failed: 4
M8 TCSETSW does not wait: exit 1; failed: 1
M9 writers never wait: exit 1; failed: 1
M10 number not held by open files: exit 1; failed: 2
M11 port kept open after last close: exit 1; failed: 4
M12 B0 does not drop the lines: exit 1; failed: 1
M13 break not delivered: exit 1; failed: 2
M15 writable whatever is queued: exit 1; failed: 1
M16 IXON does not stop the line: exit 1; failed: 1
M17 IXOFF sends nothing: exit 1; failed: 1
M18 pump marker cleared a turn late: exit 1; failed: 1
M19 tcflush leaves what the port is taking: exit 1; failed: 1
M14 EBUSY not reported: exit 1; failed: 1
```

每处都有用例干净地失败（各处失败的用例名在仓库外的日志里，例：M7 挂断那处，失败的是“hangs up the open files…”、“follows a board that comes back
as another device…”、“closes the host's ports when the kernel stops”、“a session whose controlling terminal is the port hears SIGHUP…”）。
`34e958a` 补的两处（失败的载入不留下、开机那次接住）另拆了看过：去掉前一处，新用例以 `<rejected> Error: NetworkError: serial.js` 失败；
去掉后一处，以 `failureType: 'unhandledRejection'` 失败。

**回归**：`npm run regress -- --since b835dbf --lane typecheck,unit,integration,e2e:chromium,e2e-noapps:chromium`
（代码在 `34e958a`，规划器按改过的 50 个路径选；Firefox、WebKit 的道这里跑不了，见“给主会话”）：

```
lane                    passed  failed  skipped  groups skipped     time  result
typecheck                    1       0        0               0    2.3 s  ok
unit                       969       0        0               0     41 s  ok (3 jobs)
integration               1600       1        3               1   1003 s  FAILED (3 jobs)
e2e:chromium               523      13        3               0   1342 s  FAILED (chromium 153.0.8010.12)
e2e-noapps:chromium          3       0       27               0    1.9 s  ok (chromium 153.0.8010.12)
```

- integration 的 1 个失败：`desktop.test.ts` 的 office 一条，改前就失败（见“给主会话”）。3 个跳过缺条件（`H5BOX_BIGFILE_GIB`、pip 的 wheel、
  `portal-demo.wasm`），与本任务无关。
- e2e:chromium 的 13 个失败分三类：
  - **6 个是我的**：`99-display-desktop` 2 条（页面、frame）、`99-display-shell-files` 2 条、`99-display-shell-tasks` 2 条，都是列全的启动器菜单
    多了“连接串口设备…”（`+ '连接串口设备…'`）。照“已有测试的改动”改了期望（`99bbd2d`）。
  - **6 个改前就失败**：GridCraft 在 frame 里（`GridCraft drew its own title bar`）、GridCraft ctl（页面、frame，`"sock":false`）、pywebview
    跨站 frame（`frame: window closed: timed out`）、WordCraft ctl（页面、frame）。在 `b835dbf` 的工作树里构建、单跑这几个步骤文件，
    同样这 6 条失败，报错一字不差：

    ```
    $ STEP_FILES=99-display-appwin.mjs,99-display-pywebview.mjs,99-display-gridcraft.mjs,99-display-wordcraft.mjs \
        STEP_TIMEOUT=600 node tests/e2e/run.mjs                                    （b835dbf，node scripts/build.mjs 之后）
    FAIL GridCraft launches in Chinese, copies, saves via built-in chooser and round-trips on a frame
         Error: GridCraft drew its own title bar: {"id":1,"title":"gridcraft.xlsx",…,"decorated":false,"resizable":true}
    FAIL GridCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on the page
    FAIL GridCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on a frame
    FAIL pywebview desktop app end-to-end (cross-site frame mode)
         Error: frame: window closed: timed out (last=false)
    FAIL WordCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on the page
    FAIL WordCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on a frame
    chromium 158.0.8127.88: 17 passed, 6 failed, 33 skipped
    ```

    没往下查根（不是本任务改的程序与步骤）；GridCraft 的两类与 integration 那条可能同出于程序包里的旧 `.desktop`，推测，没验证。
  - **1 个偶发**：`99-display-appwin` 的 “pywebview Stage 3” 在整道里超时（`pywebview confirm result: timed out`）；`b835dbf` 上单跑过
    （3455 ms），修完后单跑 `99-display-appwin.mjs` 也过（3590 ms）。

修（`99bbd2d`）之后单跑受影响的：

- 先跑 `STEP_FILES=97-serial.mjs,99-display-appwin.mjs,99-display-desktop.mjs,99-display-shell-files.mjs,99-display-shell-tasks.mjs`：
  `45 passed, 2 failed`，菜单的 6 条都过了，2 个失败在串口新加的两段里：“条期间接上屏幕”那段卡住（`the step took longer than 600 s`）；
  假口不管权限策略（`'listed' !== 'EACCES'`）。后一个改用浏览器自己的 Web Serial 核对（真的 Chromium 给
  `SecurityError: Access to the feature "serial" is disallowed by permissions policy`，盒里成 `EACCES`）。
- 前一个我先猜是条被后接上的屏幕盖住，把条改成了 popover（顶层）。**猜错了**：同一份代码有、没有 popover 各连跑 6 遍 `97-serial.mjs`
  （那时点条还用 `clickIn`），没有的失败 1 遍、有的失败 4 遍（这 5 遍里 4 遍是 `clickIn(555.203125, 21): the iframe there did not get
  the focus`，1 遍卡住）；接上屏幕之后在 frame 里 `document.elementFromPoint(按钮的中点)` 拿到的就是按钮（条的 `z-index` 2147483647 在屏幕之上）。
  popover 撤了，根是测试里点条的两处竞争（见“测试查出来的”）。只跑这一段的循环：改前 14 遍卡 4 遍，每次都是接上屏幕之后那一下点在
  frame 的 (0, 0)；改后 14 遍都过，其中 6 遍刚接上时读到的两个按钮在 (0, 0)，等到有了布局（(555, 21)、(675, 21)）才点。
- 改完连跑 10 遍 `STEP_FILES=97-serial.mjs STEP_TIMEOUT=600 node tests/e2e/run.mjs`：10 遍都是
  `chromium 158.0.8127.88: 10 passed, 0 failed, 33 skipped`。
- 把收尾换回旧写法（不看 `top`、照旧藏起来）重建，跑 `97-serial.mjs`：`9 passed, 1 failed`，
  `FAIL serial (frame): a frame that is not shown comes over the page's top for the bar, and goes again`、
  `AssertionError [ERR_ASSERTION]: the display stays shown`；还原、重建后过（下一条）。
- 最后一遍（代码即 `99bbd2d`，`node scripts/build.mjs` 刚建好 `dist/`）：

  ```
  $ STEP_FILES=97-serial.mjs,99-display-desktop.mjs,99-display-shell-files.mjs,99-display-shell-tasks.mjs STEP_TIMEOUT=600 node tests/e2e/run.mjs
  ok   serial: the driver over the browser's own Web Serial, where it has one (nothing is granted here) (550 ms)
  ok   serial (page): the desktop's entry connects a device, a program talks through it, unplugged it is gone (1097 ms)
  ok   serial (page): box.serial.request() in a click, with its filters (189 ms)
  ok   serial (page): a port granted before is there from boot with serial: true, and only then is anything loaded (1218 ms)
  ok   serial (frame): the entry in the frame's desktop, and the bar for the embedding page's request() (903 ms)
  ok   serial (frame): a frame that is not shown comes over the page's top for the bar, and goes again (404 ms)
  ok   serial (frame): not given allow: ['serial'], the desktop's entry and request() say so without asking the user (552 ms)
  ok   desktop: launchers drawn, double click starts foot with a taskbar button; the launcher and the keys; a failed launch (1737 ms)
  ok   desktop in a frame on another origin: the same, in the frame's document (1414 ms)
  ok   file windows (page): the desktop and a file window are one (…), no file explorer on the taskbar or in the launcher (3704 ms)
  ok   file windows (frame): the desktop and a file window are one (…), no file explorer on the taskbar or in the launcher (4269 ms)
  ok   task manager (page): from the launcher and the taskbar, one window; its table (…); Delete ends a process (2394 ms)
  ok   task manager (frame): from the launcher and the taskbar, one window; its table (…); Delete ends a process (2514 ms)
  chromium 158.0.8127.88: 42 passed, 0 failed, 33 skipped
  ```

- `npm run regress -- --since 5c49a45 --lane typecheck,unit`（规划器为改过的三个源文件挑的 15 个单元文件）：`typecheck 1 0 0 … ok`、
  `unit 379 0 0 … ok`；`--lane e2e-noapps:chromium`：`29 passed, 0 failed, 28 skipped`（没有程序包时串口与桌面的步骤缺 BusyBox、foot 跳过，
  文件窗口、任务管理器的菜单那几条跑了、过了）。
- 推送之后在 `d4354fd`（代码即 `99bbd2d`）上重跑整道：
  `npm run regress -- --since b835dbf --lane typecheck,unit,integration,e2e:chromium,e2e-noapps:chromium`

  ```
  lane                    passed  failed  skipped  groups skipped     time  result
  typecheck                    1       0        0               0    3.0 s  ok
  unit                       969       0        0               0     41 s  ok (3 jobs)
  integration               1599       2        3               1   1201 s  FAILED (3 jobs)
  e2e:chromium               531       6        3               0   1421 s  FAILED (chromium 153.0.8010.12)
  e2e-noapps:chromium         29       0       28               0     53 s  ok (chromium 153.0.8010.12)
  ```

  - e2e:chromium 的 6 个失败正是上面“改前就失败”的 6 条（GridCraft 3 条、pywebview 跨站 frame、WordCraft ctl 2 条），报错同前
    （`GridCraft drew its own title bar`、四条 ctl 都是 `"sock":false`、`frame: window closed: timed out (last=false)`）；菜单的 6 条过了，
    pywebview Stage 3 这回没偶发。
  - integration 的 2 个：`desktop.test.ts` 的 office 一条同前（改前就失败）；另一条是**偶发**，`listen-backlog.test.ts` 的
    “UNIX domain: a connect() that waits ends with its process”：
    `waiting for /acc \d+ \n[^]*acc \d+ \n/; output so far: "0 0 0 ready\na\nacc a\n5 \nacc 6 \n"`。测试里的服务端在 `accept()` 之前印
    `acc `、之后印号码；测试见到排队的客户端连上就送第二个 `a`，这时服务端可能还没印号码，终端回显的 `a\n` 插进 `acc ` 与 `5 ` 之间，
    正则要的两个完整的 `acc <号> ` 只剩一个。本分支没碰这份测试与 socket（`src/kernel/net/socket.ts`、`src/kernel/hostcmd.ts`），`tty.ts`
    只改了注释与 ioctl 的返回类型（`git diff b835dbf..HEAD` 核过）。在 `99bbd2d` 上单跑 8 遍、6 个并行跑 3 轮（18 遍）都是 `# pass 17`、
    `# fail 0`，没能再现；修法建议写在“给主会话”，本分支没改它。

## 数字（第三段）

详表在 [serial.md](../serial.md) 的“数字”；这里是要点。下面是第三段时的数（代码在 `99bbd2d`），复审修正之后的见“复审修正”的“常驻体积”。

**体积**（`npm run build && node scripts/pack-dist.mjs`，改前在 `b835dbf` 的工作树里构建）：

| 文件 | 改前 | 改后 | 差（gzip -9 的差） | 什么时候载 |
| --- | --- | --- | --- | --- |
| `h5box.js` | 108,808 | 109,669 | **+861**（+335） | 常驻（页面） |
| `kernel.worker.js` | 533,636 | 534,165 | **+529**（+207） | 常驻 |
| `process.worker.js` | 102,996 | 103,399 | **+403**（+159） | 常驻 |
| `frame.js` | 20,471 | 20,659 | **+188**（+58） | frame 模式常驻 |
| `desktop.js` | 72,608 | 72,853 | +245（+82） | 接了桌面才载 |
| `lite.js` | 25,353 | 25,501 | +148（+64） | 精简 box 才载 |
| `serial.js`（新） | — | 15,416 | | 按需 |
| `serial.page.js`（新） | — | 2,474 | | 按需 |
| 包 | 2,118,270，65 个文件 | 2,136,930，69 个文件 | +18,660 | |

常驻合计未压缩：页面模式 **+1,793**（gzip +701），frame 模式 **+1,981**（gzip +759），把 2 KB 读成 2,000 或 2,048 都在以内，没有停下来问。
口径：`desktop.js`、`lite.js` 本身是按需包，不算常驻；要是把它们也算上，已有文件合计是 +2,374，过了 2 KB，请主会话按自己的口径判（见“拿不准的”）。
frame 模式第二段时是 +2,014，第三段为了不卡在 2,000 这条线上又省了 30 字节（`34e958a`），之后修条的收尾时写法又短了 3 字节（`99bbd2d`）。包是在 `99bbd2d` 的干净检出上打的（`MANIFEST.json` 里的提交号不带 `-dirty`，与改前同口径）。
为了守这个数做的取舍：TIOCGSERIAL 不做（见“与任务书不同”）；TIOCGICOUNT 的整组整数由驱动给；内核 Worker 里三个按需模块的加载合成一个写法；
`box.serial` 的事件走已有的 `link.onEvent`；入口的逻辑都在 `serial.page.js` 里；交给驱动的内核类用带名字的元组（压缩器不缩短属性名）。

**时延与吞吐**（回环假口不限速，各 5 遍；`node tests/integration/serial-bench.ts`、`node tests/e2e/serial-bench.mjs`）：

| | 写 1 字节到读回（每遍的中位数） | 1 MiB |
| --- | --- | --- |
| 串口，Node | 39、22、111、13、12 µs | 23.3、20.5、34.2、38.2、39.5 MiB/s |
| pty，Node（对照） | 7、7、5、7、5 µs | 16.2、16.2、16.9、20.5、17.9 MiB/s |
| 串口，Chromium 158 | 15、15、10、10、10 µs | 32.5、33.8、47.3、57.7、50.1 MiB/s |
| pty，Chromium 158（对照） | 5 µs（5 遍） | 34.8、49.2、60.1、46.9、44.2 MiB/s |

**开机**（Chromium 158，各 7 遍的中位数，`boot()` 返回 / 第一条命令做完）：不给 `serial` 95.3 / 157.5 ms；`serial: true` 没有授权过的口
89.3 / 147.6 ms（假口）、76.7 / 136.6 ms（浏览器自己的 Web Serial）；授权过一个口 93.5 / 159.9 ms。差都在噪声里：开机时的判断是一次
`getPorts()`（Worker 里第一次 0.2 ms），与开机并行；有授权过的口时内核起来之后 15.2 ms（13.8–17.0）设备就在。用假口的几行多一次测试拦截
Worker 脚本的开销。

**终端不变慢**（Node，改前 `b835dbf` 与改后两棵树轮流各 5 轮，每轮 3 次取最好）：会话终端上 `seq 1 200000`，改前 788、798、811、787、770 ms
（中位数 788），改后 789、800、817、781、800 ms（中位数 800）；15 次全算的中位数 814 对 833。盒里 `script` 开的 pty 上：改前 105、125、130、118、154
（中位数 125），改后 136、121、120、120、122（中位数 121）。两种量法一快一慢，在噪声里；`tty.ts` 只改了注释与 `TtyFile.ioctl` 的返回类型，
pty 的读写路径没变（进程 Worker 里改的是 ioctl 分支，不在读写路径上）。

## 复审修正（第四段）

主会话转来的复审（必改 4 条、一起改的一串、文档三条），在 `7487c12` 之后接着做，没有 rebase；提交见“提交”表 `fbe0f1d`–`96185ba`、`2fe76bd` 与本提交。
**改前**的做法：把那个提交的测试（连同假口）放到它的父提交上，`node --test --test-name-pattern=<新测试> tests/integration/serial.test.ts`；
浏览器的那条用旧的 `frame.ts` 重建后跑 `97-serial.mjs`。**常驻**指 `h5box.js`、`kernel.worker.js`、`process.worker.js`、`frame.js`：
只改 `src/serial/driver.ts` 的提交不动常驻（这四个包的 source map 里没有它，串口的只有 `src/api/serial.ts`、`src/kernel/serial.ts`）。

### 必改

1. **收到 XOFF 后关掉 IXON，发送永远停着**（`fbe0f1d`）
   - 改了：远端 XOFF 停的与 TCOOFF 停的分成两个状态（Linux 的 `flow.stopped`、`flow.tco_stopped`），远端的 XON、IXANY 解不开 TCOOFF；
     IXON 由开变关、不是 TCOOFF 停的就接着发（`n_tty_set_termios()` 的 `start_tty()`）；STOP、START 在 ISTRIP 之后判；`flow()` 不再绕
     `tty.ioctl(TCXONC)`；最后一次关闭复位两个状态。
   - 测试 `stops as Linux does: IXON turned off lets what was held go, the far end does not undo TCOOFF, ISTRIP comes first`。
   - 改前失败：`timed out waiting for what was written once IXON is off`（三段拆开时各自失败：等不到写出、`9 !== 5`、`13 !== 9`）。
   - `flow()` 挂断后不再抛 `EIO` 这一处没有单独的测试（没找到从外面造得出的情形）。常驻 0。
2. **连续 16 次线路错误就当口没了**（`7a01ba7`）
   - 改了：BreakError、FramingError、ParityError、BufferOverrunError 不计数；只有 `port.readable` 为 null 才算丢了，丢了只摘下设备、
     不当场 `scan()`，等浏览器的 `disconnect`。假口加 `lose()`（读照丢了的设备失败，主机还列着它）。
   - 测试 `keeps a port whose line has errors, however many come one after the other`、
     `takes a port whose read failed for lost, and does not bring it back before the host says it is gone`。
   - 改前都失败：前一条第 17 个错误处 `EIO`；后一条 `it came back for a moment: [[],[{"path":"/dev/ttyUSB1",…}],[]]`。常驻 0。
3. **拔掉蓝牙口删掉 USB 口在 /sys 的条目**（`2c70848`）
   - 改了：`usbPath` 对没有 USB ids 的口给 null，`sysAdd`、`sysRemove` 与 dmesg 的 usb 行都看它，条件只此一处。
   - 测试 `leaves the other ports' ids in /sys when one goes (rfcomm0 and ttyUSB0 have the same minor)`。
   - 改前失败：读 `idVendor` 得 `ENOENT`。常驻 0。
4. **重开排在关口等发完后面、收不到信号；close 发不完就卡住**（`45d2710`）
   - 改了：`open` 唤醒最后一次关闭的等待（还在等发完时来了 `open`：不关，照原样接着用）；`open`、TIOCM*、break、改参数在口上的
     步骤都等得能被信号打断（`EINTR`）。`writer.close()` 限时（关口 30 s、改参数 1 s），到时 dmesg 记
     `ttyUSB0: what the port took does not go out: busy until it does`、口标成占用、`open` 回 `EBUSY`，发完后关掉（还有文件开着就照原线路
     重开）。硬件流控下 CTS 放着时，调 `close` 之前就改用 `writer.abort()`（关口先等 CTS 至多 30 s，有人 `open` 即停；改参数不等）。
     HUPCL 放下 DTR、RTS 挪到等发完之后。假口加 `stall`（收下不发，关它的可写流等发完）、`cts`，`open()` 抬起 DTR 与 RTS（同浏览器）。
   - 测试与改前（`45d2710` 的测试与假口放到 `2c70848` 上，本段重跑：`# tests 8`、`# pass 0`、`# fail 8`；下面五条属这一条，
     另三条是一起改的“改参数的先后”“B0”“tcsendbreak”）：
     - `opens again at once while the last close waits for what was written to go out`：`an open while the last close waits took more than 2000 ms`
     - `does not hold the line when what the port has does not go out: busy until it does, then as it was`：`tcsetattr() took more than 4000 ms`
     - `gives up what hardware flow control holds (CTS down) as the line closes or changes: stty crtscts, echo, stty -crtscts`：
       `an open after the last close took more than 2000 ms`
     - `keeps DTR up until what was written went out, as Linux closes a line (HUPCL after the wait)`：`DTR was up as it went out`，`[false]` 对 `[true]`
     - `a signal ends an open that waits for the port, as Ctrl-C does`：输出 `''`，应为 `interrupted True`
   - 常驻 0：`kernel.ts` 只去掉 `maybeAcquireCtty` 的 `private`；在 `45d2710` 上量的四个常驻包未压缩与 gzip 都与 `7487c12` 相同。

### 一起改

- **写队列照手册**（`266a63f`）：`LineFile.write` 一次只收 4 KiB 减去未发的（OPOST、ONLCR 下换行算两个），`O_NONBLOCK` 回收下的字节数、
  一个都收不下才 `EAGAIN`，阻塞的等口收走再接着收，中途来信号或挂断回已收的；内核自己的输出（没有进程）照旧一次给完。测试
  `a write takes what the line queues: O_NONBLOCK says how much, a signal ends a blocking one with the count written`；改前失败：得
  `newlines 3000 6000`、`nonblock 200000 200000`、`blocking 10000 10000 False`，应为 `newlines 2048 4096`、`nonblock 4096 4096`、
  `blocking 4096 4096 True`。常驻 0。
- **改参数的先后照 Linux**（`45d2710`）：非线路部分先交给行规程，线路部分（重开口）排进口的队列。TCSETSF 照 Linux 6.6、不照复审写的
  “先丢、再等、再设”：6.6 的 `drivers/tty/tty_ioctl.c` `set_termios()` 对 TCSETSW、TCSETSF 先等写缓冲空
  （`wait_event_interruptible(tty->write_wait, !tty_chars_in_buffer(tty))`），再丢输入（TCSETSF），再 `wait_until_sent`，最后
  `tty_set_termios()`；先丢后等的是 5.15。盒子报的内核是 `6.6.0-h5box`（`uname -r`）。测试
  `gives the line discipline its settings before the port is opened anew: what comes at once is not echoed`；改前失败：
  `raw already: nothing echoed`，`4 !== 0`。常驻 0。
- **scan 不先退回已有的同 VID/PID 口**（`a37bb97`）：新口没来就每 100 ms 再看，满 20 轮（2 s）才退回已有的同号口；页面没说选了哪个时
  照旧立刻回。代价：重选盒里已有的同一个设备时提示晚约 2 秒（手册写了）。测试
  `finds the port the page says the user just chose, and one whose grant was taken back goes` 加了两段；改前失败：重选那步
  `1.3536320000000615 ms` 就回（要至少 1500 ms）；去掉这句计时再跑，晚 300 ms 才列出的同号口回成 `/dev/ttyUSB2`（应为 `/dev/ttyUSB3`）。常驻 0。
- **frame 里两个 `request()` 重叠**（`3ac0c21`）：计数，最后一条答完才藏 iframe。浏览器步骤
  `serial (frame): a frame that is not shown comes over the page's top for the bar, and goes again` 加两条同时问的一段；改前（旧的
  `frame.ts` 重建）：`chromium 158.0.8127.88: 9 passed, 1 failed`，`AssertionError [ERR_ASSERTION]: shown while a bar is up`。
  常驻 `h5box.js` +23。
- **B0 时开口**（`45d2710`）：开口后照驱动记的 DTR、RTS 设一次（浏览器开口会抬起它们），不是 B0 才抬起，同 Linux。测试
  `opens a line at B0 with DTR and RTS as they were left, whatever opening the port did to them`；改前失败：`[true, true]`，应为
  `[false, false]`。常驻 0。
- **回显与小写并块**（`6d6a0fd`）：`send()` 一次拷出排着的至多 4 KiB。测试
  `hands the port what was queued while it was busy in one write, not a write each`；改前失败：交给口十次 `a`、`b`…`j`，应为
  `a`、`bcdefghij` 两次。常驻 0。
- **小事**：
  - `port.ts` 的 `close()` 说明改对（`96185ba`，只是注释）：`port.close()` 丢掉没发完的，等发完的是 `writer.close()`。
  - tcsendbreak 中途拔掉回 `EIO`（`45d2710`）：测试 `fails tcsendbreak() with EIO when the port is unplugged during the break`；
    改前失败：`tcsendbreak() took more than 500 ms`。常驻 0。
  - `start()` 清 `discarding`（`b703a4a`）：测试
    `sends as before on a line opened again after a tcflush() of what the port was taking, and its last close`；改前失败：
    `Invalid state: WritableStream is locked`（未处理的拒绝）。常驻 0。
  - 取控制终端复用 `Kernel.maybeAcquireCtty`（`45d2710`）：行为不变，没有新测试；已有的
    `a session whose controlling terminal is the port hears SIGHUP when it is unplugged, …` 照过。
  - 删 `TIOCM_LE`、串口的导入挪出 `// --- sound` 块（`96185ba`）：没有测试；`kernel.worker.js` 未压缩不变、gzip +6。
  - 桌面入口的手势时效（`c77ae4d`）：菜单打开时就开始载 `serial.page.js`（失败不报，点的时候再载）；`desktop.js` 照
    `shell-files.test.ts` 的算法 gzip 27,980 → 27,987（上限 28,000）。浏览器步骤的期望跟着改了（见“已有测试的改动”），这是行为的改变，
    新期望没在旧代码上单独跑。
- **常驻能省的**（`96185ba`）：
  - TCSETS 六个合一支，按请求号里有没有结构大小决定读不读 `c_ospeed`：`process.worker.js` −23（复审估约 40）。单元测试改严：
    `gives a plain termios no speed: it reads nothing after its 36 bytes, which may be where the memory ends`（三个请求、结构贴着
    内存末尾，都不读 36 字节之后）；在旧代码上失败：`ospeed` 是 `undefined`，应为 0（驱动对 TCSETS 本就不看它，见“已有测试的改动”）。
  - `supported` 改成 `'serial' in navigator`：量了，`h5box.js` 反而 +15，没改。TIOCGICOUNT 的解码照复审留着。
- **没做**：“接着屏幕时键盘到不了条”，照主会话说的等用户定。

### 文档（`2fe76bd`）

- `docs/serial.md` 加“安全边界”一节：盒里程序给的网页（页面模式在嵌入方的源上、frame 模式在 frame 的源上）能不经内核直接用
  `navigator.serial` 打开授权过的口，绕过 `0660` 与 `TIOCEXCL`；授权按源记，同页几个 box、共用一个 frame 源的几个嵌入方看得见、
  打得开彼此的口。两处推断没核实，写明了，放进真设备清单第 8、9 步。
- 与 Linux 的差别补：最后一次 `close()` 当即返回、下一次 `open` 最多等多久；`-hupcl` 留不住 DTR（Arduino 每次打开都复位）；
  VMIN 大于 1 与 VTIME 的字节间计时不做。`onChange()` 在没有串口的宿主一次也不调：改的是文档（用法里写明，要知道有没有看 `supported`
  或 `ports()` 的 `ENODEV`），代码不改（要在常驻的 `box.serial` 里加一支）。
- 真设备清单加：第 6 步 Firefox 里 `getPorts()` 的对象是否相同；第 8 步两个标签页开同一个口；第 9 步 frame 的授权分不分嵌入页；
  第 10 步 FTDI 线 CTS 不接时 `stty crtscts`、`echo hi >`、`stty -crtscts` 不挂住；第 5 步加 Arduino 在 `-hupcl` 之后还复位不复位。
- 跟着各条改的：设备表的“浏览器的口何时开着”与新的“关不完”，termios 的先后与 B0，软件流控，写，按需表（菜单打开时载
  `serial.page.js`），数字，测试表与假口；`src/serial/port.ts` 开头的注释里假口的文件名改对（`.mjs`）；`AGENTS.md` 的文档导航
  里 serial.md 一行加“安全边界”。

### 常驻体积

`npm run build` 后量（gzip -9）；`7487c12` 的数是第三段的表（与 `45d2710` 上量的相同），`96185ba` 的本段重建后量：

| 文件 | `7487c12` | `96185ba` | 差（gzip 的差） | 哪一条 |
| --- | --- | --- | --- | --- |
| `h5box.js` | 109,669 | 109,692 | +23（+22） | frame 的计数（`3ac0c21`）；导入挪位未压缩不变 |
| `kernel.worker.js` | 534,165 | 534,165 | 0（+6） | 导入挪出 sound 块 |
| `process.worker.js` | 103,399 | 103,376 | −23（0） | TCSETS 合一支 |
| `frame.js` | 20,659 | 20,659 | 0（0） | |
| `desktop.js`（按需） | 72,853 | 72,874 | +21（+11） | 菜单打开时预载 |
| `serial.js`（按需） | 15,416 | 17,331 | +1,915（+597） | 驱动的各条 |

常驻合计（对 `b835dbf`）：页面模式 **+1,793**（gzip +729），frame 模式 **+1,981**（gzip +787）；复审前是 +1,793（+701）、+1,981（+759），
未压缩持平，gzip 多 28。包 `h5box-dist-0.8.0.tar.gz` 在 `96185ba` 的干净检出上打：2,138,469 字节、69 个文件（改前 2,118,270、65 个），
连打两次字节相同。

### 复跑

逐个提交（每个一棵检出，`npx tsc --noEmit -p .` 与 `node --test --test-concurrency=1 tests/integration/serial.test.ts`）：

```
266a63f tsc exit 0  serial exit 0  # tests 48 # pass 48 # fail 0
a37bb97 tsc exit 0  serial exit 0  # tests 48 # pass 48 # fail 0
6d6a0fd tsc exit 0  serial exit 0  # tests 49 # pass 49 # fail 0
b703a4a tsc exit 0  serial exit 0  # tests 50 # pass 50 # fail 0
```

`fbe0f1d`–`45d2710` 没有逐个检出复跑。下面都在最后的代码上（代码即 `96185ba`，`2fe76bd` 只多了文档与 `port.ts` 的一处注释）。

**回归**：`npm run regress -- --since 7487c12 --lane typecheck,unit,integration,e2e:chromium,e2e-noapps:chromium`（规划器按复审改过的
14 个路径选：单元 49 个文件、集成 110 个文件、e2e 全部；`e2e:firefox` 这里跑不了）：

```
lane                    passed  failed  skipped  groups skipped     time  result
typecheck                    1       0        0               0    2.9 s  ok
unit                       949       0        0               0     45 s  ok (3 jobs)
integration               1615       1        3               1   1275 s  FAILED (3 jobs)
e2e:chromium               531       6        3               0   1390 s  FAILED (chromium 153.0.8010.12)
e2e-noapps:chromium          3       0       27               0    2.1 s  ok (chromium 153.0.8010.12)
```

- 失败的 7 条都是“回归”一节里改前就失败的：integration 的 `desktop.test.ts` office 一条（`AssertionError [ERR_ASSERTION]: gridcraft`），
  e2e 的 GridCraft 3 条、pywebview 跨站 frame、WordCraft ctl 2 条，报错同前（`GridCraft drew its own title bar`、四条 ctl 都是
  `"sock":false`、`frame: window closed: timed out (last=false)`）。integration 的 3 个跳过与 1 组跳过同前（`H5BOX_BIGFILE_GIB`、
  pip 的 wheel、`portal-demo.wasm`）；e2e:chromium 的 3 个是步骤按条件跳的（宿主的墙钟在页面载入后没设过、没给 `H5BOX_PORTAL_DEMO`、
  网页窗口的注入输入要等应用包那一步）。
- 串口的 7 个浏览器步骤、桌面菜单的那 6 条都过了；`serial.test.ts` 在集成里 50 个全过；上回偶发的 `listen-backlog.test.ts` 这回 17 个全过。

**串口用例连跑**：`node --test --test-concurrency=1 tests/integration/serial.test.ts`，3 遍：

```
run 1: # tests 50 # pass 50 # fail 0 # duration_ms 21531.015751
run 2: # tests 50 # pass 50 # fail 0 # duration_ms 22322.271744
run 3: # tests 50 # pass 50 # fail 0 # duration_ms 21342.166291
```

**pyserial 3.5 自带测试**：`node scripts/pyserial-tests.ts --dir <第一段下载、核过 sha256 后解开的目录>`（sdist 的 sha256 本段又核了一次，
`3c77e014…5cddb`）：17 个文件同第一段，`all 17 test files passed`（`test.py` 15 个 16.7 秒，`test_cancel.py` 2 个 2.0 秒，
`test_exclusive.py` 4 个、跳 1 个）。

**浏览器步骤**：`STEP_FILES=97-serial.mjs STEP_TIMEOUT=600 node tests/e2e/run.mjs`（Playwright 的 Chromium 158）：

```
ok   serial: the driver over the browser's own Web Serial, where it has one (nothing is granted here) (584 ms)
ok   serial (page): the desktop's entry connects a device, a program talks through it, unplugged it is gone (3094 ms)
ok   serial (page): box.serial.request() in a click, with its filters (2250 ms)
ok   serial (page): a port granted before is there from boot with serial: true, and only then is anything loaded (1252 ms)
ok   serial (frame): the entry in the frame's desktop, and the bar for the embedding page's request() (917 ms)
ok   serial (frame): a frame that is not shown comes over the page's top for the bar, and goes again (2503 ms)
ok   serial (frame): not given allow: ['serial'], the desktop's entry and request() say so without asking the user (585 ms)
chromium 158.0.8127.88: 10 passed, 0 failed, 33 skipped
```

Firefox、WebKit 的道照旧没跑（这里没有那两个浏览器，见“给主会话”）。

## 测试查出来的

- **软件流控原来没有**：pyserial 的 `test_WriteTimeout` 靠 XOFF 停住发送。内核的行规程只把 ^S/^Q 从输入里拿掉、不停输出
  （控制台与 pty 也是这样）。任务书说控制台与 pty 的行为不变，所以只在串口的 `Tty` 子类里补了 IXON/IXANY/IXOFF，`tty.ts` 一行没改。
- **未发字节数成负数**（我自己的错）：`tcflush(TCOFLUSH)` 时正在交给浏览器的那一块被多减了一次，之后每次关闭都等满 30 秒
  （pyserial 的 `test_exclusive` 因此跑了 179 秒）。改成排队的与正在收的分开计，并且 tcflush 把正在收的那一块也放弃（`writer.abort()`）。
- **发送循环的竞争**（我自己的错）：循环收尾晚一个微任务才清“在跑”的标记，被最后一块叫醒的写者这时排进来的数据没人发。
  把输出队列从 64 KiB 收到 4 KiB 之后必现（灌 1 MiB 的用例卡住），以前只是碰不上。清标记挪进循环自己的 `finally`。
- **“可写”的判据**：pyserial 的 `test_cancel` 假定 300 波特下写 1024 字节会等。读 Linux 的 n_tty：未发的少于 256 字节（WAKEUP_CHARS）
  才报 POLLOUT，USB 串口驱动自己排 4 KiB。串口照这两个数做了（pty 仍是 64 KiB、随时可写，没动）。
- **驱动没载上就一直失败**（我自己的错，第三段审代码时看到）：内核把载驱动的 promise 存下来，`serial.js` 一次没取到（网络抖一下），
  之后每次要串口都拿到同一个失败，只能刷新页面；开机时那一次的失败还会成未处理的拒绝。改成失败不留、下次再载，开机那次接住；
  加的集成测试去掉这两处任一处都失败（拆了看过）。
- **桌面菜单多一项，三个已有的步骤失败**（我自己的错：第二段只跑了串口自己的步骤）：第三段跑整道 Chromium 才看到，见“已有测试的改动”。
- **条收起时把刚接上的屏幕藏掉**（我自己的错，审代码时看到）：隐藏的 frame 为条露在页面顶上时，嵌入方要是这时接上屏幕，答完之后
  收尾照旧把 iframe 藏起来，屏幕就没了。改成只在 iframe 还是条的样子时才收（只有条的样式设了 `top`）；串口的浏览器步骤加了这一段。
- **点条的两处竞争**（测试的错，上面那段步骤卡住查出来的；我先当成“条被后接上的屏幕盖住”改了 popover，A/B 与
  `elementFromPoint` 证明不是，已撤，见“回归”）：
  - `clickIn()` 点完要等 iframe 拿到焦点；接着屏幕时嵌入页面的键盘交接（`src/api/frame.ts` 的 `watchKeyboard()`）看 frame 里拿焦点的
    不是屏幕，就把焦点交回嵌入页面原来的元素（记下的焦点：`IFRAME` → `focusin BUTTON#ask` → `blur IFRAME`），等焦点与它赛跑。点条改用
    普通点击（`pressesReach` 照旧先等 frame 的文档收到指针）。
  - `display.attach()` 用 `moveBefore()` 把 iframe 挪进容器，之后 frame 的文档有一会儿没有布局，元素的矩形全是 0：步骤这时读的按钮位置是
    (0, 0)，点下去落在条的左上角，没有答复，`window.asked` 一直等。改成等条的按钮有了布局再取位置（`barUp`）。真用户看不见没布局的条，
    点不到它，这是测试读早了，不是产品的错。
- **frame 不给 `allow: ['serial']` 时**（审代码时看到）：Chromium 里这种 frame 照样有 `navigator.serial`，只是权限策略不许用，原来会浮条、
  等用户点了才以 SecurityError 失败。改成 `serial.page.js` 先看 `document.featurePolicy`：`request()` 当即拒绝、不打扰用户，桌面的入口点了
  说缺什么。本想干脆不显示入口，但这个判断放进 `desktop.js` 要多约 50 字节 gzip，过 `shell-files.test.ts` 的 28000 上限，所以放在按需的
  `serial.page.js` 里。
- **浏览器步骤偶发卡住**（测试的错）：隐藏的 frame 为了条才露出来，那一刻 Chromium 的命中测试数据还是旧的，点击落到下面的页面
  （`tests/e2e/frame-focus.mjs` 开头写过的同一种情形），步骤就一直等答复。带截图连跑 8 次卡 2 次；对隐藏的 frame 也装上 `pressesReach`
  （点之前等 frame 的文档收到指针）之后连跑 12 次都过。

## 已有测试的改动

没有删、跳过或放宽已有的测试。改了的已有测试只是把新能力加进它们列的清单：

- `tests/unit/frame.test.ts`：`FRAME_CAPABILITIES` 的期望与报错文字多一个 `serial`；加 `frameAttributes(['serial', …])` 的映射；
  FrameGate 的两条：服务的 `serial` 方法 frame 页面调不了（与 `open`、`spawn` 等同列），`'serial'` 在 frame 自己的显示操作里。
- `tests/unit/userland.test.ts`：给模型的说明里要有的话多一句（串口设备的来历）。
- 三个已有的浏览器步骤列了启动器菜单的全部项，浏览器有 Web Serial 时现在多一项“连接串口设备…”（在“浏览器”之后、程序之前）。
  照这条改了期望：有 `navigator.serial` 的文档里列表多这一项，没有的（Playwright 的 Firefox、WebKit）照旧；整张表照旧逐项比，没放宽。
  - `tests/e2e/steps/99-display-desktop.mjs`：中文桌面的菜单（页面与 frame 两处，键盘走到“SDL3 演示”的那段跟着这张表走）与嵌入方给了
    `apps` 时的菜单。
  - `tests/e2e/steps/99-display-shell-files.mjs`：“没有自己的文件管理器”那条（页面与 frame）。
  - `tests/e2e/steps/99-display-shell-tasks.mjs`：从启动器开任务管理器那条（页面与 frame）。
- `scripts/regress-plan.ts`：`USES` 加 `serial`（两个包、源码的匹配），by-hand 规则加 `scripts/pyserial-tests.ts`；
  `tests/unit/shell-files.test.ts` 的 `desktop.js` gzip 上限 28000 没动（复审修正之后 27,987 按它的算法）。
- 复审修正里改了的本任务自己的测试（`git diff 7487c12..96185ba` 里 `serial.test.ts` 删掉的行只有 scan 那条的三行）：
  - `tests/e2e/steps/97-serial.mjs`：“打开菜单什么都不载”改成“打开菜单载入口的脚本、不载驱动”（`c77ae4d`：这次要的行为，驱动那半照旧核）；
    frame 那步只加了两条同时问的一段（`3ac0c21`）。
  - `tests/integration/serial.test.ts` 的 scan 用例（`a37bb97`）：重选已有设备那句加计时（至少 1500 ms），再加一块晚 300 ms 才列出的同号口，
    最后的列表因此多一个 `ttyUSB3`；原来的断言都在。
  - `tests/unit/serial-line.test.ts` 的 “gives a plain termios no speed”（`96185ba`）：给驱动的 `ospeed` 从 `undefined` 改为 0（驱动对 TCSETS
    不看它），另加 TCSETSW、TCSETSF 与结构贴着内存末尾两种：比原来严。
  - 假口 `tests/integration/fake-serial.mjs`：加 `stall`、`cts`、`lose()`；可写流的 `close()` 等收下的发完、`open()` 抬起 DTR 与 RTS
    （照规范与浏览器）。已有用例没有因此改期望。

## 与任务书不同的做法

- **TIOCGSERIAL/TIOCSSERIAL 不做**，回 `ENOTTY`：`struct serial_struct` 的编解码要常驻在进程 Worker 里，约 300 字节；pyserial 只在
  `set_low_latency_mode()` 里用。Linux 的 usb-serial 是支持的，这是一处差别。RS-485 回 `ENOTTY`（Linux 的 USB 串口驱动多数也不支持）。
- **`/sys` 的几项**是任务书之外加的：pyserial 的 `list_ports` 要读，`mpremote`（按 VID/PID 找口）、`esptool`（认 USB-Serial/JTAG 的 PID 选复位顺序）靠它。
- **输出队列 4 KiB、浏览器缓冲 4 KiB**（`bufferSize`）：任务书只说“有背压，不无限缓存”。TIOCOUTQ 与 tcdrain 只看得到还没交给浏览器的，
  所以把浏览器那一段压到与 Linux 驱动里排的一样多。
- **蓝牙串口**定为支持，叫 `/dev/rfcomm<n>`、主设备号 216；没有真设备测过。
- **CDC-ACM 设备也叫 `ttyUSB<n>`**（Linux 上是 `ttyACM<n>`）：Web Serial 只给 VID/PID，分不出类。任务书要的是 `ttyUSB0`，照做，差别写进了 serial.md。

## 没做成的

- **真设备没测**：这里没有串口设备，也没有工作站；清单在 serial.md，主会话安排。
- **Firefox、WebKit 的道没跑**：这里只有 Chromium（`/opt/pw-browsers` 里没有别的）。
- **TIOCGSERIAL、TIOCSSERIAL、RS-485**：回 `ENOTTY`（见“与任务书不同的做法”）。
- **蓝牙串口**：命名与设备号做了，没有设备测，Chromium 的 RFCOMM 口给的 `getInfo()` 是不是照规范只有 `bluetoothServiceClassId`，没核实。
- **BusyBox `stty` 打速度的乱数**：不是本任务引入的，要重编 C，交回（见“给主会话”）。

## 拿不准的

- **常驻体积的口径**：见“数字”。按“常驻 = 每个 box 都载的”是页面 +1,793、frame +1,981；把 `desktop.js`、`lite.js` 也算是 +2,395
  （复审前 +2,374）。
- **tcdrain 之后线上还有字节**：tcdrain 返回时，浏览器的缓冲里最多还有 4 KiB 没上线（9600 波特下约 4 秒）。靠“写完、tcdrain、
  立刻放下 RTS”切方向的 RS-485 半双工（pyserial 的 `rs485` 模块）会截尾。可以按波特率估算线上的时间再多等一会儿（真串口上准，
  USB CDC 的虚拟口上会多等），没做：没有真设备验证，不想凭推测加。
- **Chromium 的 `writer.abort()` 是否立刻打断正在等的写**：假口按“会”（`controller.signal`）写，也兼容“等它写完再结束”。
  没在真浏览器里对真口验证过；影响 tcflush 丢输出的及时性，复审修正之后也影响硬件流控下 CTS 放着时关口、改参数快不快（真设备清单第 10 步）。
- **复审修正里靠推断的几处**：驱动认口靠 `getPorts()` 每次给同一个对象，无头里授权不了真口，Chromium、Firefox 都没对授权过的口
  核过（真设备清单第 6 步）；
  两个标签页开同一个口时浏览器的 `open()` 失败、盒里回 `EBUSY`（第 8 步）；Chromium 记 frame 里的授权分不分嵌入页（第 9 步）。
  重选盒里已有的同一个设备时提示要等约 2 秒（scan 先等新口），是有意的代价。
- **改参数时关了重开浏览器的口**：在 USB CDC 的设备上浏览器关口、开口时控制线怎样变由浏览器与系统定；ESP 芯片的 USB-Serial/JTAG
  上控制线的变化会复位芯片。esptool 5.7 自己先按 9600 打开、再设成要的速度（`loader.py` 里为 CH341 老驱动留的写法），所以在盒里每次至少重开一次
  （假口上量的：新口 `[9600, 115200]`；先 `stty 115200` 过的 `[115200, 9600, 115200]`；pyserial 直接按 115200 开只开一次）。真设备清单里让用户看这几下
  会不会让芯片复位、退出下载模式，先不加 `-b`，另记一次加了的结果。真有问题时可以让驱动把紧挨着的几次改参数并成一次重开，现在不凭推测改。
- **接着屏幕时键盘用不了条**：条出来时 `choose.focus()`，但键盘交接看 frame 里拿焦点的不是屏幕，就把焦点交回嵌入页面原来的元素
  （上面“点条的两处竞争”里记下的焦点）；只用键盘的人 Tab、回车到不了条，回车落到嵌入页面那个元素上。没接屏幕（frame 隐藏着）时交接
  没开，不受影响。要改得让交接认条（frame 回“条在，焦点留下”），估计 `h5box.js` 与 `frame.js` 里多 35–40 字节，frame 模式常驻到 2,019
  左右，过 2,000，所以没做，手册里写明了，请主会话定。真的 Chromium 里选择框开着时焦点被交回会不会关掉它，无头里看不到，放进了真设备清单第 7 步。
  复审时主会话说这一条等用户定，复审修正没动它。
- **提交的作者栏**是云端环境的默认身份，提交信息里没有；照记忆里“合入前本地统一身份”处理。

## 给主会话

- **工作站跑**：Firefox 与 WebKit 的道（`npm run regress -- --since b835dbf --lane e2e:firefox` 等）。Playwright 的 Firefox、WebKit 没有 Web Serial：
  `97-serial` 的第一步在那里只核对 `supported` 为 false、`ports()` 得 `ENODEV`、什么都没载；页面上的入口与 `box.serial` 的步骤用假口
  （init script 给页面与内核 Worker 都装上），照写法应能跑，但这里没有 Firefox、WebKit，没跑过；frame 的两步在 Firefox 里跳过
  （它碰不进跨源的 iframe，与别的 frame 步骤同一个原因）。
- **真设备**：照 [serial.md](../serial.md) 的“真设备清单”（按主会话转来的 ESP32-S3 小板写：先看固件输出，再 B+R 进下载模式、授权 ROM 的口、
  只读的 esptool，再拔插与编号；另有 MicroPython 板、USB 转串口线、Firefox、frame 模式的条，复审加的两个标签页、frame 的授权、
  FTDI 线的 CTS）。清单默认盒里能联网装包，另写了装不了时只用 `stty`、`cat`、`microcom` 的测法。
- **要重编 C 的**：BusyBox 的 `stty` 打出来的速度是乱数（`speed 494780232614400 baud`；`busybox stty -F /dev/pts/0 speed` 也是，`b835dbf` 上一样，
  coreutils 的 `stty` 对）。设置照样生效（浏览器步骤核对了口按 115200 打开）。疑是 BusyBox 打印 `speed_t` 时的变参与 WALI 的 `long` 宽度不合，
  没查到根，要重编 BusyBox，交回。
- **镜像**：给模型的说明那一句要重打镜像才进演示站。
- **回归里一条不是本任务的失败**：`tests/integration/desktop.test.ts` 的 “the office programs' own entries and icons … are h5box's” 失败在
  `gridcraft.desktop`：仓库里的 `tools/toolchain/desktop/gridcraft.desktop` 由 `560dd10`（任务书之前的开发分支提交）改了 `Exec`，
  v0.8.0 的程序包里还是旧的（`Exec=env GRIDCRAFT_SYSTEM_TITLEBAR=1 gridcraft %F` 对 `Exec=gridcraft %F`）。在 `b835dbf` 的检出上单跑同样失败：

  ```
  $ node --test --test-name-pattern=office tests/integration/desktop.test.ts      （b835dbf，同一个程序包）
      not ok 1 - are h5box's, as tools/toolchain/desktop.mjs puts them, under their interface names
          false !== true
  # pass 0
  # fail 1
  ```

  重出程序包（或用带新 `gridcraft.desktop` 的）之后应消失；本分支没碰 `tools/toolchain/desktop/`。
- **回归里一条偶发的测试竞争**（不是本任务的）：`tests/integration/listen-backlog.test.ts` 第 350–353 行（第 288–292 行同样写法）送第二个
  `a` 之前没等第一行 `acc <号> ` 印全，终端回显会插进那一行（见“回归”的末尾）。修法：送第二个之前先 `await s.waitFor(/acc \d+ \n/)`，
  或让服务端在 `accept()` 之后一次印完 `acc <号> `。
- 没有要问的，`serial.questions.md` 没写。
