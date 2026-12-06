# 盒里的会话总线与文件选择 portal：程序回到上游路径的探路（调研）

> 状态：调研与原型（2026-11-29）；第 7 节的 ①、②a、②b 与 ③（11-30）已做，现状以 [display.md](display.md)“会话总线与 portal”、[desktop.md](desktop.md)“选择框”为准。原型在
> [prototypes/portal-chooser/](../prototypes/portal-chooser/README.md)。实测三处：本机（4 核的云端容器，Ubuntu 24.04，系统的
> libdbus 1.14.10、GLib 的 `gdbus`、systemd 的 `busctl`）、工作站的容器（`h5box-toolchain-rust:sc1` 里原生编，libdbus 取 Ubuntu 的
> `libdbus-1-3_1.14.10-4ubuntu4.1` 解包、不安装）、盒里（同一镜像编成 WALI，本机的 Node 宿主跑，总线用盒里的 Node.js 运行时）。
> 背景（11-29 定的方向）：选择框由桌面外壳的文件资源管理器提供，程序经 `org.freedesktop.portal.FileChooser` 来要；分三步：
> ① 外壳的选择框（另一条线，11-29 做了：`box.display.pick`）、② 盒提供总线与 FileChooser（这次探路）、③ 程序回到上游的路径、少带补丁。

## 结论与建议

**走得通。** 一条约 600 行 TypeScript 的总线加一个约 150 行的 FileChooser，就能让两个程序用的两套客户库（rfd 0.17.2 经 libdbus、
zbus 5.19.0）在真实 Linux 和盒里都拿到选择结果；GLib 的 GDBus、systemd 的 sd-bus 在真实 Linux 上也连得上、取得到属性与 Introspect。
盒里要的不是总线一样东西，还有两件程序一侧的事：rfd 在运行时 `dlopen("libdbus-1.so.3")`，盒里得把 libdbus 编进程序并由
static-dl 回答；rfd 与 zbus 的执行器 crate 把 `wasm32` 当网页，要按 `patch-wasm-linux.sh` 的办法改条件（构建时改，不是补丁文件）。

| 问题 | 答案 | 证据 |
| --- | --- | --- |
| 1 客户要什么 | SASL EXTERNAL、`Hello`、`AddMatch`（发送者写成知名名字，zbus 先 `GetNameOwner`）、`OpenFile`／`SaveFile`、`Request` 上的 `Response` 信号；WordCraft 另要 `Introspect`、`NameOwnerChanged`、`Request.Close`。不要描述符、不要凭据、不读 `version`（GTK、Qt 读） | 第 1 节，三处实测的消息日志 |
| 2 zbus 在目标上 | 能编、能连、能跑：Unix 套接字、epoll、timerfd、执行器线程在盒里都正常，探测、保存、`Close` 与真实 Linux 逐条相同。前提是把 `blocking` 等执行器 crate 的 `wasm` 条件改成“不含 Linux”（不改时 `blocking` 直接 panic，盒里实测）；对端凭据不需要 | 第 2 节 |
| 3 总线要实现多少 | SASL 的 6 个命令、4 种消息、11 个总线方法、匹配规则的 9 种键；编解码要全部基本类型加 `a` `(` `{` `v`（`a{sv}` 里什么都可能来）；产品版约 600 行 TS 加 FileChooser 150 行、测试 400 行 | 第 3 节 |
| 4 放在哪 | 放在内核一侧的显示模块里（与 Wayland 合成器同一处、同一个 `DisplayHost.listen`），套接字 `/run/user/0/bus`，问页面走与 `webAsk` 同样的通道；父窗口用连接的 pid 找它的顶层窗口；无头时不占 portal 的名字 | 第 4 节 |
| 5 以后还能接 | Settings（深浅色）约 60 行；OpenURI 约 80 行（要描述符时多一点）；Notification 约 80 行；Print 最贵（要描述符、要外壳的打印界面） | 第 5 节 |
| 6 zenity 命令 | 值得配一个小的：rfd 的**消息框**在 Linux 上只走 zenity（portal 没有消息框），SDL3、tinyfiledialogs 只认 zenity 一类；但只做选择框的话 portal 已够，zenity 是第二优先 | 第 6 节 |

**建议的分步**（第 7 节有验收）：②a 内核一侧的总线与 FileChooser，先无头（不占名字）（已做）；②b 接页面（`fileAsk`／`fileAnswer`），
接上 ① 的选择框；③ WordCraft 去掉 `wordcraft-craft-dialogs.patch`（现名 `craft-dialogs-no-zenity-probe.patch`）的桩、带上 libdbus；GridCraft 还回 rfd 与主题轮询（要 Settings）。
**最大的风险**是 rfd 与 libdbus 都带着起子进程的代码（zenity 回退、autolaunch），程序重新导入 `SYS_fork`，WordCraft 会再过 Asyncify
（第 8 节）。

## 1. 客户一侧到底要什么

### 1.1 rfd 0.17.2（两个程序锁文件里的版本）：经 libdbus

rfd 0.17 起不再用 ashpd、zbus，改成自己经 `dlopen("libdbus-1.so.3")`（不行再 `libdbus-1.so`）调 libdbus 的 23 个函数
（`backend/xdg_desktop_portal/portal/ffi.rs`）。找不到 libdbus、连不上总线、调用出错，一律退到 zenity；zenity 也没有就是
`None`，和用户取消分不出来。WordCraft 的锁文件里 rfd 没有 zbus、ashpd 的依赖，就是这个原因。每次选择一个新连接（`dbus_bus_get_private`），
用完关掉；`parent_window` 只有 X11（`x11:<xid>`）或开了 `wayland` 特性时的 `wayland:<xdg_foreign 句柄>`，两个程序都关了
`wayland` 特性，所以总是空串。一次打开的完整往来（本机实测，盒里逐条相同，`#n` 是序号）：

```
C: \0AUTH EXTERNAL 30                     # uid 0 的十进制写成十六进制 ASCII
S: OK <guid>
C: NEGOTIATE_UNIX_FD           S: ERROR … # 答 ERROR 照常往下走
C: BEGIN
C: call #1 org.freedesktop.DBus.Hello                            S: return (s) ":1.2"、signal NameAcquired
C: call #2 AddMatch "type='signal',sender='org.freedesktop.portal.Desktop',
            path='/org/freedesktop/portal/desktop/request/1_2/rfd_<纳秒>',interface='org.freedesktop.portal.Request',member='Response'"
                                                                  S: return ()
C: call #3 → org.freedesktop.portal.Desktop /org/freedesktop/portal/desktop FileChooser.OpenFile (ssa{sv})
            ["", "Open a text", {handle_token:<s>, multiple:<b>false, current_folder:<ay>"/tmp\0",
             filters:<a(sa(us))>[["Text",[[0,"*.txt"],[0,"*.md"]]],["All",[[0,"*"]]]]}]
                                                                  S: return (o) 请求对象的路径
                                                                  S: signal Request.Response (ua{sv}) [0, {uris:<as>["file:///tmp/a%20b.txt"], …}]
```

- 文件夹是 `OpenFile` 加 `directory:true`，多选 `multiple:true`；保存是 `SaveFile`，选项 `current_name`、`current_folder`（`ay`，带结尾的 NUL）、
  `filters`。rfd 不发 `modal`、`accept_label`、`current_filter`、`choices`，也不读结果里的 `current_filter`。
- 等的方式：`Hello`、`AddMatch`、`OpenFile` 都是阻塞调用，超时是 libdbus 的默认 **25 秒**（源码 `_DBUS_DEFAULT_TIMEOUT_VALUE`；实测
  portal 占着名字却不答，`open` 在 25 009 ms 后得到 `None`）；之后等 `Response` **没有时限**（`dbus_connection_read_write(-1)`）。
  从不调 `Request.Close`。返回的路径与自己算的不同（很旧的 portal）时再加一条匹配，这个分支总线不用管。
- 结果只看 `uris`（`file://` 加百分号编码，rfd 解码；不是 `file://` 的丢掉）。响应码不是 0 就当取消（`Some(vec![])`）。
- 实测（三处一致）：答案 400 ms 后给，打开、多选、文件夹、保存各 4xx ms，取消得 `None`；没有 portal 的名字（`ServiceUnknown`）
  或 portal 答 2，都在 10 ms 内得 `None`（中间试 zenity，没有）；没有总线（地址不存在或没设）0 ms 得 `None`。

### 1.2 zbus 5.19.0：WordCraft 的探测与保存

WordCraft 的 `craft-dialogs` 在 Linux 上三条路（读源码；它的 Cargo 依赖与 h5box 补丁见 `wordcraft-craft-dialogs.patch`）：

1. **启动时探测**（`probe.rs`，后台线程一次）：`ldconfig -p` 里有没有 `libdbus-1.so.3`（起子进程；读不到算“有”）、会话总线上
   `org.freedesktop.portal.Desktop` 的 `/org/freedesktop/portal/desktop` 的 `Introspect` 里有没有 `<interface name="org.freedesktop.portal.FileChooser">`
   （zbus，方法超时 5 秒；`ServiceUnknown`、`NameHasNoOwner`、`Unknown*`、`InvalidArgs` 算“没有”，超时算“有”）、`PATH` 上有没有
   `zenity`。三样都没有时，之后“空的回答”被解释成“没有选择框”而不是取消。探测只解释，不拦对话框。
2. **打开、文件夹**：rfd 的异步对话框（同 1.1），在一个工作线程里等；300 ms 内回来的“取消”当作 portal 没显示出来，不带父窗口
   再问一次，还是马上回来就答 `Unavailable`，`FileService` 于是用自己画的选择框（`service.rs` 的 `pump_with`）。
   用了 WALI 门户补丁的程序（目前只有“PDF”）按回复码判定，不看时间：答 1 是取消，答 2 或 D-Bus 出错直接答 `Unavailable`、不再问
   （[toolchain-rust.md](toolchain-rust.md#pdfcraft)）。
3. **保存**：自己用 zbus 发 `SaveFile`（为拿回用户选的文件类型），portal 不行（连不上、出错、300 ms 内答 2）再退到 rfd 的保存。
   用了 WALI 门户补丁的程序（目前只有“PDF”）按回复码判定，不看时间：答 2 一律退到 rfd 的保存（[toolchain-rust.md](toolchain-rust.md#pdfcraft)）。
   往来（本机实测，盒里见第 2 节）：

```
SASL 同上，但 NEGOTIATE_UNIX_FD、BEGIN 和 Hello 一次写出（流水线；总线要接受 BEGIN 后紧跟的二进制）
C: AddMatch "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',
             path='/org/freedesktop/DBus',arg0='org.freedesktop.portal.Desktop'"     # 盯 portal 离开总线
C: GetNameOwner "org.freedesktop.portal.Desktop" → ":1.1"                           # 匹配规则里的知名名字，zbus 先解析
C: AddMatch "type='signal',sender='org.freedesktop.portal.Desktop',interface='org.freedesktop.portal.Request',member='Response',path='…/request/1_8/<token>'"
C: SaveFile ["", "Save As", {handle_token, modal:true, current_name, current_folder:<ay>, filters, current_filter:<(sa(us))>}]
S: (o) 路径；…  S: Response [0, {uris:<as>[…], current_filter:<(sa(us))>[…]}]
取消时：C: Request.Close → S: return ()；C: RemoveMatch …（zbus 丢掉信号流时）
```

- 读结果里的 `current_filter`（标签），按它补扩展名；遇到“两种类型都可能”的名字再问一次。portal 离开总线（`NameOwnerChanged` 的
  新主人为空）时答 `Unavailable`，于是退到自己的选择框。rfd 不盯名字：portal 不答就离开，rfd 一直等（实测 20 秒后由外面停掉）。
- zbus 方法调用默认**没有超时**（只有探测设了 5 秒）：portal 占着名字不答，保存一直等（实测 15 秒后由外面停掉）。
- 消息框（替换确认之外的提示）走 rfd 的 `AsyncMessageDialog`，在 xdg-portal 后端上是 **zenity**（portal 没有消息框）。

### 1.3 哪些可以不答，不答会怎样

| 消息 | 不答或答错 |
| --- | --- |
| `NEGOTIATE_UNIX_FD` | 答 `ERROR`：四种客户都照常（实测）。只有要传描述符的接口（第 5 节）才需要 `AGREE_UNIX_FD` |
| `AUTH`（不带机制） | GDBus 先发它问有哪些机制；答 `REJECTED EXTERNAL`，它再发 `AUTH EXTERNAL`（实测）。不列 EXTERNAL 它就失败 |
| `AUTH EXTERNAL`（不带数据） | GDBus、sd-bus 这样发；答 `DATA`，它们回空的 `DATA`，再答 `OK`（实测） |
| `NameAcquired` 信号 | 客户都不看；dbus-daemon 发，原型也发 |
| `Hello` | 必须答；libdbus 等 25 秒，zbus 不设时限 |
| `AddMatch` | 必须答（libdbus 阻塞等，25 秒）；规则里的发送者是知名名字，总线要按它当前的主人匹配 |
| `GetNameOwner` | zbus 用知名名字建信号流时必调；没有主人答 `NameHasNoOwner` |
| `Introspect` | 只有探测（WordCraft、SDL3）要；不答：WordCraft 5 秒后算“有”，SDL3 25 秒后算“没有” |
| `Properties.Get(FileChooser, version)` | rfd、zbus 路径不读；GTK 4 选文件夹要 ≥ 3，Qt 读它定能不能选文件夹；原型答 4 |
| `Request.Close` | 只有 WordCraft 的保存会发；没有这个方法它只记一条错误 |
| `Response` 信号 | 不发就一直等（rfd、zbus 都没有时限）；必须**单播给调用者**或匹配到它的规则；发送者要是 portal 名字的主人 |

### 1.4 别的客户连上时多要什么（只读源码，加本机两样实测）

- **GLib GDBus（GTK 4 的 `GtkFileDialog`）**：`GtkFileDialog` 不论在不在沙箱都先试 portal（`gtkfiledialog.c`：除非 `GDK_DEBUG=no-portals`）；
  `GtkFileChooserNative` 只在沙箱里或 `GDK_DEBUG=portals` 时用（`gdk_should_use_portal`）。连上时 SASL 先发裸 `AUTH`（实测，见上表），
  `g_dbus_proxy_new_sync` 建代理要 `GetNameOwner`、`PropertiesChanged` 的匹配、`GetAll`（`gtkprivate.c` 读 `version`，选文件夹要 ≥ 3）；
  有父窗口时先经 Wayland 的 xdg_foreign 导出句柄，导不出来就不带父窗口照常问（`gtkfilechoosernativeportal.c`）。取消发 `Request.Close`。
  `gdbus introspect` 对每个接口都 `GetAll`，对不认的接口答 `InvalidArgs` 或空表都行（实测）。
- **sd-bus**：`AUTH EXTERNAL` 不带数据、再 `DATA`（实测）；其余同 libdbus。`busctl get-property` 实测拿到 `version`。
- **Qt 6**（`xdgdesktopportal` 平台主题，Flatpak、Snap 里或 `QT_QPA_PLATFORMTHEME=xdgdesktopportal` 时）：QtDBus 也是运行时装
  libdbus（`qdbus_symbols.cpp`）；先 `Properties.Get(FileChooser, version)`，还读 Settings 的配色；`handle_token` 是 `qt<随机数>`；发
  `current_filter`、不发 `choices`；portal 出错时退回 Qt 自己的对话框。
- **SDL3**（3.2）：也是 `dlopen("libdbus-1.so.3")`；先 `Introspect` 找 `org.freedesktop.portal.FileChooser` 字样，没有就试 `zenity --version`；
  父窗口取 SDL 的 xdg_foreign 导出句柄（`wayland:`）或 X11 的 xid，都没有时空串。SDL 的 D-Bus 封装另有 `SDL_DBus_GetLocalMachineId`（读 machine-id，源码注释说旧 libdbus
  读不到会 abort），选择框这条路不调它。

## 2. zbus 在 wasm32-wali-linux-musl 上

- **能编**：zbus 5.19.0（`async-io`、`blocking-api`）连同 async-io 2.6、polling 3.11、async-executor、blocking、rustix 1.1.6 在 sc1 镜像里
  照常编过（`build-box.sh`，8 核 28 秒，含 std）。rustix 用现有的 `patch-rustix.sh`（epoll 的 12 字节布局，polling 经它读事件）。
  链出的程序导入 `epoll_*`、`timerfd_*`、`eventfd2`、`socket`、`connect`、`sendmsg`、`recvmsg`、`getsockopt`、`ppoll`。
- **不改条件跑不动**：盒里第一次跑，`probe` 与两次 `craft-save` 都是 `cannot spawn a blocking task on WASM` 然后 abort（`blocking`
  1.7.0 `lib.rs:246`，条件是 `target_family = "wasm"`）。同类的条件还在 event-listener（阻塞的 `wait`）、event-listener-strategy、
  async-lock、async-channel、async-broadcast（阻塞的收发）、async-executor、concurrent-queue、fastrand（种子）里；getrandom、uuid
  只认 `target_os = "unknown"`，不受影响。`build-box.sh` 把这些 crate 交给 `patch-wasm-linux.sh`（与 wgpu、winit 同一种改法）。
- **改了条件之后**：盒里 `probe` 得 `Some(true)`（86 ms，含起进程）、`craft-save` 拿回路径与筛选器（答案等 400 ms，共 430 ms）、
  100 ms 后 `Request.Close`（123 ms），消息序列与真实 Linux 逐条相同；没有 portal 时 `probe` 23 ms 得 `Some(false)`、`craft-save` 30 ms 得
  `ServiceUnknown`。程序 3 041 029 字节（rfd、zbus、libdbus 全在里面），预处理后 3 279 410 字节（为 `SYS_fork` 过了 Asyncify，第 8 节）。
- 线程：zbus 的阻塞 API 起一个执行器线程（`zbus::Connection executor`），blocking 的线程池按需起线程；h5box 的线程是 Worker，够用。
- 对端凭据：zbus 作客户不读 `SO_PEERCRED`（只有作服务端时）；EXTERNAL 发的是自己的 uid。libdbus 作客户也不读。

## 3. 一个只够用的总线

原型：`wire.mjs`（编解码，约 320 行）、`bus.mjs`（约 330 行）、`portal.mjs`（约 140 行），都是不带依赖的 ES 模块。

- **SASL**（服务端）：首字节 NUL；`AUTH`（答 `REJECTED EXTERNAL`）、`AUTH EXTERNAL <hex>`（答 `OK <guid>`）、`AUTH EXTERNAL`（答 `DATA`，
  再收 `DATA` 答 `OK`）、`NEGOTIATE_UNIX_FD`（不支持时 `ERROR`）、`CANCEL`、`BEGIN`（之后同一块数据里的字节就是消息）。不做
  `DBUS_COOKIE_SHA1`、`ANONYMOUS`。
- **消息**：四种（调用、返回、错误、信号），头字段 1–9，读两种字节序、写小端，128 MiB 上限；转发时只改头（加 `SENDER`），正文原样。
  带描述符（`UNIX_FDS`）的消息原型只转不读。
- **总线方法**：`Hello`、`AddMatch`、`RemoveMatch`、`GetNameOwner`、`NameHasOwner`、`RequestName`（不排队）、`ReleaseName`、`ListNames`、
  `GetId`、`StartServiceByName`（有主人答 2，没有答 `ServiceUnknown`）、`Peer.Ping`／`GetMachineId`、`Introspect`；凭据三件
  （`GetConnectionUnixProcessID` 等）在原型里答错误（Node 拿不到 `SO_PEERCRED`；产品里内核知道）。信号 `NameOwnerChanged`、`NameAcquired`。
- **匹配规则**：`type`、`sender`（知名名字按当前主人）、`interface`、`member`、`path`、`path_namespace`、`destination`、`argN`、
  `argNpath`、`arg0namespace`。单播信号只给目的地，广播信号给每个有规则匹配的连接一份。
- **编解码的类型**：`y b n q i u x t d h s o g`、`a`、`( )`、`{ }`、`v`。FileChooser 自己用到 `s o u b ay as a{sv} a(sa(us)) (sa(us)) a(ssa(ss)s)`，
  但 `a{sv}` 的值可以是任何类型（客户自己加的键），读不能偷懒。
- **产品版的代码量**（TypeScript，估）：编解码 250 行、总线 300 行、FileChooser 150 行、接显示与页面 100 行，约 800 行；测试约 400 行
  （编解码两种字节序与全部类型、匹配规则、与真实客户的集成）。`display.js` 按需载入，不进首屏；gzip 后约 8–10 KB。

## 4. 产品里放在哪、怎么接（读代码给的建议，未实现）

**放在内核一侧的显示模块里，像 Wayland 合成器那样提供套接字**，不做成盒里的进程：

- 合成器已经是这个形状：`DisplayHost.listen("/run/user/0/wayland-0")`、`accept()` 给出带 `pid` 的 `ClientConnection`，收发字节与描述符
  （`src/display/host.ts`）。总线照抄：`listen("/run/user/0/bus")`。`XDG_RUNTIME_DIR` 已经是 `/run/user/0`（`display.ts` 的 `info().env`），
  libdbus、zbus、GDBus、sd-bus 在没有 `DBUS_SESSION_BUS_ADDRESS` 时都找 `$XDG_RUNTIME_DIR/bus`（libdbus 要求套接字属于自己的 uid，
  盒里实测：只设 `XDG_RUNTIME_DIR`，`open` 照样拿到结果；两个都不设 14 ms 得 `None`）。另把
  `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/0/bus` 加进 `info().env`。
- 放在盒里的进程不划算：Node.js 运行时默认关、8 MB；另编一个 C 的总线（dbus-daemon 或 dbus-broker）还得有到页面的通道（又一个
  `/dev/hostcmd` 式的设备），而显示模块已有到页面的问答、已知道每个窗口属于哪个 pid。
- **描述符**：`ClientConnection` 本来就收发描述符，内核一侧的总线可以答 `AGREE_UNIX_FD`（原型在 Node 里做不到）；FileChooser 用不到，
  OpenURI 的 `OpenFile`、Print 要（第 5 节）。
- **问页面**：照网页窗口的 `webAsk`（`ServiceEvent` 事件 + `display` 调用 `webAnswer`，`src/kernel/display.ts`、`src/api/display.ts`）加一对
  `fileAsk { ask, pid, app, kind: open|save|folder, multiple, title, filters, currentFilter, currentName, currentFolder, window }`
  与 `fileAnswer(ask, { paths, filter } | { cancel } | { error })`；外壳（① 的选择框，`desktop.files.js` 里）显示选择框，答盒里的路径，
  总线转成 `file://` URI 发 `Response`。frame 模式下 `fileAnswer` 进 `FRAME_DISPLAY_OPS`。页面只回答路径，程序自己去开文件，不多出权限。
- **发起者的窗口**：两个程序发的 `parent_window` 都是空串，GTK、SDL3 要 xdg_foreign（合成器没有这个协议）。用连接对端的 pid 找它的
  顶层窗口是可行的：`ClientConnection.pid` 由内核给，不靠客户自报；显示模块知道每个顶层的客户与 pid。一个 pid 有几个顶层时取它最近
  得到焦点的；pid 没有顶层（例如 CLI 或子进程发起）再找父进程的。以后可加 `zxdg_exporter_v2` 让 GTK、SDL3 带上句柄（`wayland:<句柄>`），
  句柄优先、pid 兜底。
- **无头（没接页面）**：**不占** `org.freedesktop.portal.Desktop` 的名字，调用得 `ServiceUnknown`：rfd 马上退到 zenity（没有就 `None`），
  WordCraft 的探测得“没有 portal”，空回答直接变成 `Unavailable`，用自己的选择框（实测各在 10 ms 内）。页面 `attach()` 时占名字、`detach()`
  时放掉，放之前先给每个还在等的请求发响应码 2：rfd 不盯名字，不发它就永远等（实测）；发了之后 rfd 得 `None`，WordCraft 的保存得 2
  （超过 300 ms，当作取消），两者都在 0.3 秒内回来（实测，假 portal 的 `leave`）。接着页面但外壳没有选择框
  （嵌入方没开桌面）时立即答响应码 2：rfd 得 `None`，WordCraft 的 300 ms 规则把它当“没显示出来”，退回自己的选择框（实测）。
  用了 WALI 门户补丁的程序（目前只有“PDF”）按回复码判定，不看时间：这两种 2 都退回自己的选择框，1 才是取消
  （[toolchain-rust.md](toolchain-rust.md#pdfcraft)）。
  嵌入方迟迟不答时**不要**设时限去替用户取消：用户可能正在选；页面断开由上一条处理。

## 5. 同一条总线以后还能接什么（只估）

| 接口 | 谁要 | 要什么 | 估计 |
| --- | --- | --- | --- |
| Settings（`ReadOne`、`SettingChanged`） | GridCraft 的主题轮询（每 4 秒读一次 `org.freedesktop.appearance` 的 `color-scheme`，2 秒超时，补丁去掉了）、Qt、GTK、SDL3 | 外壳的深浅色、强调色；变了发信号 | 60 行；页面一侧把 `prefers-color-scheme` 传进来 |
| OpenURI（`OpenURI`、`OpenFile`、`OpenDirectory`） | `xdg-open` 的替身、GridCraft 的 `open_with_system` | 网址交给页面开新标签（同 `web.links` 的规矩）；文件用描述符（`h`）给，要 `AGREE_UNIX_FD` | 80 行，加描述符 40 行 |
| Notification（`AddNotification`、`RemoveNotification`） | 下载完成之类 | 外壳的通知区或浏览器的 Notification（要权限） | 80 行 |
| Print（`PreparePrint`、`Print`） | WordCraft、GridCraft 的打印（补丁去掉了） | 程序给 PDF 的描述符；外壳出打印对话框，页面 `print()` 一个 PDF | 120 行加外壳一侧，最贵 |
| FileChooser 的 `SaveFiles`、`choices` | 少见 | 原型已收 `SaveFiles` | 20 行 |

## 6. zenity 兼容的小命令值不值得另配

- **谁在用**：rfd 在 portal 不行时用它选文件，**消息框只用它**（`backend/linux/zenity.rs`：`--info`、`--warning`、`--error`、`--question`）；
  SDL3 在没有 portal 时用（`--file-selection --separator=\n --multiple --save --confirm-overwrite --directory --filename --modal --attach
  --title --ok-label --cancel-label --file-filter`）；tinyfiledialogs 只认 zenity、kdialog、matedialog、qarma 一类命令（先跑 `zenity --version`）。
  GTK、Qt 不用它。
- **与 portal 比**：zenity 省掉总线、libdbus、异步的请求对象，程序只要能起子进程；但每次一个进程（盒里一次 fork+exec 几十毫秒，还
  逼程序过 Asyncify），父窗口只有 `--attach=<xid>`（盒里没有），结果是一行文本（编码、换行的文件名都靠约定）。portal 给的是结构化的
  结果与筛选器。
- **建议**：先做 portal；zenity 作第二步做一个只认上面那些参数的小命令（自带 C 程序，经 `/dev/hostcmd` 或同一条总线问页面），
  主要为了 rfd 的消息框和 SDL3、tinyfiledialogs 的程序。约 300 行 C 加页面一侧复用 FileChooser 的问答。

## 7. 分步与验收

0. **① 外壳的选择框**（11-29 做了）：`box.display.pick(选项)`，选项与答案的形状即第 4 节 `fileAsk`／`fileAnswer` 用的那一份；模态是显示一侧通用的
   “窗口 X 有一个模态的子窗口”，Wayland 客户的窗口也成立；记事本的打开、另存为先用上。见 [desktop.md](desktop.md)“选择框”。
1. ~~**②a 内核一侧的总线与 FileChooser（无头）**~~ **已做**（11-29，[display.md](display.md)“会话总线与 portal”；与这里不同的：
   接口是 `box.display.onFileAsk`，答案里没有 `error`，`Response` 等程序读完之后又看过一次空的套接字、且有规则配上再发（没有规则时 500 ms 后，仍在看过空的之后），总线按需载入（`display.bus.js`），`fileAsk` 的形状以 display.md 为准）：`display` 里加 `bus.ts`、`portal.ts`，`/run/user/0/bus`，环境变量进 `info().env`；
   没接页面时不占 portal 的名字。验收：单元测试（编解码两种字节序、全部类型、匹配规则）；集成测试在 Node 宿主里用**不是自家实现的
   客户**（项目约束）：`portal-demo.wasm` 进程序包，或用 wali-cc 编的 libdbus 加一个小的 C 客户进 `tests/programs`，嵌入方用 Node 一侧
   的接口按脚本回答；没接页面时 `open` 10 ms 内 `None`、`probe` 得 `Some(false)`。
2. ~~**②b 接页面**~~ **已做**（11-29，[desktop.md](desktop.md)“选择框”里“盒里程序经 portal 来的”）：没有嵌入方的处理函数时外壳的选择框答，
   发起窗口是属主，同窗口至多一个、全局至多 8 个；`fileAnswer` 留在 `FRAME_DISPLAY_OPS` 给嵌入方的处理函数。原来的验收：Chromium 一个步骤文件，盒里程序要
   打开、外壳出选择框、键盘选中确认、程序拿到路径；`detach()` 时在等的保存退回程序自己的选择框。
3. ~~**③ 程序回到上游路径**~~ **已做**（11-30，候选包 `apps-sc1j-chooser.tgz`，随下一个版本；程序一侧的做法在 [toolchain-rust.md](toolchain-rust.md)“ArtCraft 应用”，
   libdbus 在 [toolchain.md](toolchain.md)“libdbus”，换了哪些文件在 [third-party-programs.md](third-party-programs.md)）。与上面计划不同的地方：
   - **工具链**：libdbus 由 `tools/toolchain/build-dbus.sh` 编（1.14.10，只编客户库），`static-dl.sh` 的 `dbus` 项回答 rfd 的 `dlopen`；它用的 `fork`、`execv`、`execvp`
     （`unixexec:` 传输与读辅助程序输出的函数，配置项关不掉）用 `dbus-no-spawn.c` 的三个失败桩。rfd 与 zbus 执行器那几个 crate 的 `wasm` 条件
     不走 `patch-wasm-linux.sh`（那是给单个工程的），而是并进 `build-craft.sh` 的 `CRAFT_CFG_CRATES`（`patch-craft-platform.sh`，同一种改法）。
   - **起子进程的路堵了四处**，程序仍不导入 `SYS_fork`、不过 Asyncify：libdbus 三个桩（上）；`rfd-0.17-no-zenity.patch`（zenity 的 `run` 直接失败）；
     `zbus-5.19-no-spawn.patch`——这条是第一次链出来才发现的：zbus 为 `unixexec:`、`ibus:` 地址带着 async-process，`Transport::connect` →
     `async_process::Child::new` → `posix_spawnp`／`fork`，第一次的 WordCraft 与 GridCraft 都因此导入 `SYS_fork`（binaryen 的 `--print-call-graph` 反查到的）；
     craft-dialogs 的探测（`ldconfig -p` 是个进程）在盒里关掉。
   - **WordCraft**：`wordcraft-craft-dialogs.patch` 从 148 行删到 40 行：只剩两处——消息框（rfd 在 Linux 上只走 zenity）答 `Unavailable`，由程序自己的框接；探测不跑。
     不再有“原生后端一律不可用”的桩，`FileService` 的原生路径照上游走。桌面条目不再设 `WORDCRAFT_FILE_DIALOG=builtin`（环境变量还认，测试里用它）。
   - **GridCraft**：`gridcraft-file-chooser.patch` 里的请求原来都带 `fallback(true)`（只用内置的），改成只有 `GRIDCRAFT_FILE_DIALOG=builtin` 时才带：先问系统的框（portal），
     框开不出来（`Unavailable`）才画内置的；没有照原来还给 rfd 的直接调用（那条会在界面线程里阻塞，不适合盒里）。条目不再设这个变量。
   - **没做的**：Settings（主题轮询）、消息框走 portal（portal 没有消息框）、zenity 的小命令。


## 8. 风险

- **起子进程又回来了**：rfd 的 zenity 回退（`std::process::Command`）与 libdbus 的 autolaunch（`dbus-sysdeps-unix.o` 引用 `fork`、`execvp`）
  让程序导入 `SYS_fork`，prepare-wasm 就给整个程序做 Asyncify（3 MB 的小例子 66 秒，3.04 → 3.27 MB）。WordCraft 11-27 刚为此关掉
  四处起子进程；回到上游路径会再引进来，除非 rfd 的 zenity 回退继续用补丁关掉，libdbus 编时去掉 autolaunch（要改源码或链一个不 fork 的
  桩）。这是 ③ 要先定的。
- **25 秒与无限等待**：libdbus 的阻塞调用默认 25 秒、`Response` 没有时限，zbus 的调用没有时限：总线一侧任何一步不答，程序就挂住
  （界面不一定卡，WordCraft 在工作线程里等）。总线必须对每个调用都答，页面断开要放名字。
- **libdbus 的许可**：③ 动手之前先读它源码包里的 COPYING 原文，再定按哪一种许可链进程序、随程序包附什么（照 `third-party-programs.md` 的做法）；这里不先下结论。
- **多个盒共一个页面**：每个盒一条总线、各问各的；问答带盒的身份由现有的 `ServiceEvent` 管。

## 9. 实测记录与没验证的

| 环境 | 结果 |
| --- | --- |
| 本机（真实 Linux，原生） | 八个命令全对（见 README）；没有 portal、portal 答 2、没有总线、portal 不答（25 s／5 s／不停）四种情形如第 1 节；`dbus-send`、`gdbus introspect`、`busctl get-property` 都拿到结果 |
| 工作站的容器（原生，`h5box-toolchain-rust:sc1`，Ubuntu 的 libdbus 解包） | 八个命令与本机逐条相同；没有 portal、portal 答 2 两种情形相同 |
| 盒里（WALI，sc1 编，Node 宿主，总线在盒里的 Node.js 运行时） | 八个命令全对（rfd 的每个 4xx ms，答案自己等 400 ms；zbus 见第 2 节）；没有 portal 13–44 ms、portal 答 2 6–18 ms 得 `None`；只设 `XDG_RUNTIME_DIR` 能找到总线。第一次构建 zbus 三个命令 abort，改条件后全对（第 2 节） |
| 真程序（11-30，WordCraft、GridCraft 的 `apps-sc1j-chooser.tgz`，Chromium 158 页面，桌面外壳的选择框） | 打开、保存（没有名字的新文档）、另存为换类型（文件是那个类型）、取消（Esc、按钮）都对：选的路径就是程序打开、写的文件，框是程序窗口的模态框；页面断开后、没有桌面的页面（portal 答 2）、没有总线三种情形程序画自己的框，按键到框画出 0.42–1.30 秒（每 0.1 秒轮询一次截图），框里键入路径回车能打开；嵌入方的处理函数一直不答：程序一直等、窗口照常能用，处理函数取消登记后那一个请求当取消。工作站的 Chromium 153 与 Firefox 155 同样过（[第三方清单](third-party-programs.md)“候选包”） |

- 没验证：GTK、Qt、SDL3 的整个选择流程（只读源码；GDBus 与 sd-bus 只实测了握手、Introspect 与属性）；描述符传递；`parent_window` 用 pid 找窗口（11-30 后两个办公程序实际走过，
  它们发的 `parent_window` 是空串，窗口靠连接的 pid 找，选择框盖对了窗口）；libdbus 的 25 秒与 `Response` 的无限等待只在总线不答的假想下才碰到，产品的总线对每个调用都答，没有造出这种总线去量；
  WordCraft 的消息框（portal 没有）、GridCraft 的主题轮询（要 Settings）仍照旧。已验证（11-30）：WordCraft、GridCraft 不打 craft-dialogs 的桩的构建，浏览器里的盒（Chromium 与工作站的 Firefox）。
- 盒里 Node.js 运行时的 `import.meta.main` 是 `undefined`（真 Node 是 true）：原型的入口因此另做一个脚本 `session-bus.mjs`。

## 来源

- rfd 0.17.2（crates.io，sha256 `20dafead…e540220`，与两个程序锁文件的校验和相同）：`src/backend/xdg_desktop_portal/`、`backend/linux/zenity.rs`、CHANGELOG。
- zbus 5.19.0（crates.io，`5db4be7c…b555907`）：`connection/handshake/client.rs`、`address/`；blocking 1.7.0、event-listener 5.4.2 等的条件。
- WordCraft 的 craft-dialogs 0.1.0（工作站上 WordCraft 构建的 vendor 目录，只读）：`probe.rs`、`portal.rs`、`native.rs`、`service.rs`。
- libdbus 1.14.10（dbus.freedesktop.org，`ba1f21d2…e36a50f`）：`dbus-sysdeps-unix.c`（`_dbus_lookup_user_bus`）、`dbus-connection-internal.h`。
- GTK 4.16.0：`gtkfiledialog.c`、`gtkfilechoosernativeportal.c`、`gtkprivate.c`、`gdk.c`；GLib 2.82.0 `gdbusauth.c`；systemd v256 `bus-socket.c`；
  Qt 6.8.0 `qxdgdesktopportalfiledialog.cpp`、`qxdgdesktopportaltheme.cpp`、`qdbus_symbols.cpp`；SDL 3.2.10 `SDL_portaldialog.c`、
  `SDL_unixdialog.c`、`SDL_zenitydialog.c`、`SDL_dbus.c`；tinyfiledialogs（master）。
- xdg-desktop-portal 的接口文档：`org.freedesktop.portal.FileChooser`、`org.freedesktop.portal.Request`；D-Bus 规范的消息协议与认证协议。
