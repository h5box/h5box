# 盒里的会话总线与文件选择 portal（调研）

> 2026-11-29 调研记录的精简版，仅保留读本仓代码推不出的上游客户库协议暗坑、架构与替代方案取舍、未接接口评估、原型实测基线与未验证边界。会话总线、FileChooser、外壳选择框与 7 款 Craft 应用接入均已落地，现状以 [display.md](display.md#会话总线与-portal)、[desktop.md](desktop.md#选择框)、[toolchain-rust.md](toolchain-rust.md#选择框经-portal)、[toolchain.md](toolchain.md#libdbus盒里程序的会话总线客户库) 与 [third-party-programs.md](third-party-programs.md) 为准；原型脚本见 [prototypes/portal-chooser/](../prototypes/portal-chooser/README.md)。

## 1. 上游客户库的协议行为与暗坑

各客户库与工具包源码不在本仓内，以下行为、超时与回退规则无法从 `src/display/{bus,portal}.ts` 推出：

- **rfd 0.17.2（经 libdbus 1.14.10）**：
  - 0.17 起不再依赖 ashpd/zbus，改为运行时 `dlopen("libdbus-1.so.3")`（次选 `libdbus-1.so`）调用 libdbus 的 23 个函数（`backend/xdg_desktop_portal/portal/ffi.rs`）；找不到库、连不上总线或调用失败一律退 zenity，仍无则返回 `None`。原版 `portal/mod.rs` 把一切非 0 `Response` 码统一返回 `Some(vec![])`（当取消，单文件 API 最终得 `None`），外层无法区分用户取消（`1`）与 portal 不可用（`2`）。
  - 每次选择新开私有连接（`dbus_bus_get_private`）用完即关；`parent_window` 仅 X11（`x11:<xid>`）或开 `wayland` 特性经 `zxdg_exporter_v2` 导出时非空（盒内应用关该特性或经 `rfd-0.17-wali-portal.patch` 跳过，恒为空串）。
  - **25 s 阻塞调用与无限等 `Response`**：`Hello`、`AddMatch`、`OpenFile`/`SaveFile` 阻塞调用默认超时 **25 s**（`_DBUS_DEFAULT_TIMEOUT_VALUE`；实测 portal 占名不答时 `open` 25,009 ms 后得 `None`）；之后等 `Response` **无时限**（`dbus_connection_read_write(-1)`），且**不监听 `NameOwnerChanged`、从不调 `Request.Close`**——portal 离开前若不给在途请求发 `Response(2)`，rfd 会永久挂起（实测 20 s 仍挂起，由外部终止）。
  - 选项与结果边界：文件夹为 `OpenFile` + `directory:true`，`current_folder` 为带结尾 NUL 的 `ay`；rfd 不发 `modal`/`accept_label`/`current_filter`/`choices`，也不读结果中的 `current_filter`；结果只收 `file://` URI（百分号解码，其余丢弃）。
- **zbus 5.19.0 与 `craft-dialogs 0.1.0`**：
  - **流水线与无超时**：zbus 把 `NEGOTIATE_UNIX_FD`、`BEGIN` 与首条二进制消息 `Hello` 一次写出（总线必须紧接 `BEGIN` 续读二进制）；用知名名字建信号流前必调 `GetNameOwner`；方法调用默认**无超时**（仅 `craft-dialogs` 探测设 5 s；实测保存占名不答 15 s 仍挂起，由外部终止）；取消发 `Request.Close`，弃流发 `RemoveMatch`。
  - `craft-dialogs` 上游路径：① 后台探测跑 `ldconfig -p` 查 `libdbus-1.so.3`（读不到算有）、`Introspect` 找 `FileChooser`（5 s 超时算有，`ServiceUnknown`/`NameHasNoOwner`/`Unknown*`/`InvalidArgs` 算无）、查 `PATH` 上的 `zenity`，三者皆无时仅把后续空答改释为 `Unavailable`——**探测只解释、不拦对话框**（即使全失败仍照常调用对话框，因此盒内经 `craft-dialogs-no-zenity-probe.patch` 禁用 `probe::start()` 不影响调用路由）；② 打开/选目录在工作线程调 rfd，上游把 **300 ms 内**返回的空答当 portal 失败、去父窗口重问一次仍快返则答 `Unavailable` 退内置框（盒内各应用是否沿用此 300 ms 启发式或改按回复码判，见 [toolchain-rust.md](toolchain-rust.md#选择框经-portal)）；③ 保存直走 zbus `SaveFile`（取回 `current_filter` 补扩展名，遇“两种类型都可能”的文件名会再问一次），并借 `NameOwnerChanged` 盯 portal 离开（新主人为空即判 `Unavailable` 退内置框）；连不上、D-Bus 出错或仅在 **300 ms 内**收到 `Response(2)` 才 `Retry` 退 rfd，**超过 300 ms 收到 `Response(2)` 直接判 `Cancelled`**（配合第 3 节 `detach()` 先答 `Response(2)` 再放名，未打 `craft-dialogs-wali-portal.patch` 的 WordCraft/GridCraft/DeckCraft 在途保存框超 300 ms 会按取消处理而非经 `NameOwnerChanged` 退内置框；PdfCraft 已加该补丁改按回复码 `2` 一律 `Retry` 退 rfd，见 [toolchain-rust.md](toolchain-rust.md#选择框经-portal)）；④ 消息框（`AsyncMessageDialog`）在 xdg-portal 后端**只走 zenity**（portal 无消息框接口；`craft-dialogs-no-zenity-probe.patch` 同步把 `show_message` 改为立即返 `Unavailable` 交由应用自绘框）。
- **其他工具包（读源码 + 原生握手/属性实测）**：
  - **GTK 4.16 / GLib 2.82（GDBus）**：`GtkFileDialog` 无论是否在沙箱都先试 portal（除非 `GDK_DEBUG=no-portals`），`GtkFileChooserNative` 仅沙箱或 `GDK_DEBUG=portals` 时用；建代理要 `GetNameOwner`、`PropertiesChanged` 匹配与 `GetAll`（`version ≥ 3` 才允许选文件夹）；`gdbus introspect` 会对每个接口调 `GetAll`，未知接口答 `InvalidArgs` 或空表均通过实测；导不出 `xdg_foreign` 句柄时以空 `parent_window` 照常问；取消发 `Request.Close`。
  - **systemd v256（sd-bus）**：发不带数据的 `AUTH EXTERNAL` → `DATA`，其余同 libdbus；`busctl get-property` 实测读到 `version`。
  - **Qt 6.8（`xdgdesktopportal` 主题）**：沙箱或 `QT_QPA_PLATFORMTHEME=xdgdesktopportal` 时启用，QtDBus 同样运行时 `dlopen` libdbus；先查 `FileChooser.version`（定能否选文件夹）与 `Settings` 配色；发 `current_filter`、不发 `choices`；失败退 Qt 自绘框。
  - **SDL 3.2**：运行时 `dlopen("libdbus-1.so.3")`；先 `Introspect` 找 `org.freedesktop.portal.FileChooser`（25 s 超时），无则退 `zenity --version`；`SDL_DBus_GetLocalMachineId` 在旧 libdbus 缺 machine-id 会 abort，但选择框路径不调它。
- **线上类型注意**：FileChooser 自身用到 `s o u b ay aay as a{sv} a(sa(us)) (sa(us)) a(ssa(ss)s)`（`aay` 用于 `SaveFiles` 的 `files` 选项），但 `a{sv}` 变体里客户可带入任意 D-Bus 类型，解码器必须覆盖完整基本类型与容器，不能只做子集。

### 哪些消息不答或答错会怎样

| 消息 | 不答或答错的后果 |
| --- | --- |
| `NEGOTIATE_UNIX_FD` | 答 `ERROR` 时四套客户库均正常继续（实测）；仅需传 fd 的接口才需 `AGREE_UNIX_FD` |
| 裸 `AUTH`（无机制） | GDBus 先发它问支持列表；必须答 `REJECTED EXTERNAL`，否则直接失败（实测） |
| `AUTH EXTERNAL`（无数据） | GDBus、sd-bus 这样发；须答 `DATA`，收空 `DATA` 后再答 `OK`（实测） |
| `NameAcquired` 信号 | 客户均不依赖；`dbus-daemon` 与产品总线照常发 |
| `Hello` | 必答；libdbus 阻塞 25 s，zbus 无限等 |
| `AddMatch` | 必答（libdbus 阻塞 25 s）；规则里 `sender` 写知名名字，总线须按其当前主人匹配 |
| `GetNameOwner` | zbus 用知名名字建信号流必调；无主人须答 `NameHasNoOwner` |
| `Introspect` | 仅探测（`craft-dialogs`、SDL3）调；不答时 `craft-dialogs` 5 s 后算“有”，SDL3 25 s 后算“无” |
| `Properties.Get(FileChooser, version)` | rfd、zbus 不读；GTK 4 选文件夹要 ≥ 3，Qt 据此判能否选文件夹；产品答 `4` |
| `Request.Close` | `craft-dialogs` 保存路径与 GTK 4 取消时发（仅验证过 `craft-dialogs` 缺失该方法时记一条错误，GTK 4 缺失时的行为未验证；产品已实现） |
| `Response` 信号 | 不发则 rfd、zbus 均无限等；须单播给调用者（或匹配规则）且 `sender` 为 portal 当前主人（防 libdbus 早到卡死的延迟发送见 [display.md](display.md#会话总线与-portal)） |

## 2. zbus 在 `wasm32-wali-linux-musl` 上

- **9 个执行器 crate 的 `wasm` 条件 panic**：不改条件时，盒内 `probe` 与 `craft-save` 均在 `blocking 1.7.0`（`lib.rs:246`，`target_family = "wasm"`）以 `cannot spawn a blocking task on WASM` abort。同类把 `wasm32` 当网页的条件分布在 9 个 crate：`blocking`、`event-listener`、`event-listener-strategy`、`async-lock`、`async-channel`、`async-broadcast`、`async-executor`、`concurrent-queue`、`fastrand`（已统一列入 `tools/toolchain/rust/build-craft.sh` 的 `CRAFT_CFG_CRATES`）；`getrandom` 与 `uuid` 仅按 `target_os = "unknown"` 门控，不受影响。
- **rustix `epoll_event` 布局与系统调用面**：`zbus 5.19.0`（`async-io`、`blocking-api`）经 `polling 3.11` 依赖 `tools/toolchain/rust/patch-rustix.sh` 修正 WALI 的 12 字节 packed `epoll_event` 布局（而非 16 字节）；盒内实测只需既有系统调用（`epoll_*`、`timerfd_*`、`eventfd2`、`socket`、`connect`、`sendmsg`、`recvmsg`、`getsockopt`、`ppoll`），无需新增内核调用。后续非 Craft 的 Rust 程序独立引入 `zbus` 时须同打该补丁。
- **线程与对端凭据**：zbus 阻塞 API 起 1 条执行器线程（`zbus::Connection executor`），`blocking` 线程池按需起线程；zbus 与 libdbus 作**客户端**均不读 `SO_PEERCRED`（仅 zbus 服务端读），`EXTERNAL` 直接报自身 uid。
- **原型编译基线**（`prototypes/portal-chooser/build-box.sh`，`h5box-toolchain-rust:sc1`，含 rfd 0.17.2 + zbus 5.19.0 + libdbus 1.14.10，8 核编 28 s）：未堵 `SYS_fork` 时链接产物 3,041,029 B，经 `prepare-wasm -O` 跑 Asyncify 耗时 **66 s**、膨胀至 **3,279,410 B**。

## 3. 架构取舍与未接方案

- **放内核显示模块而不做成盒内进程**：盒内跑 Node.js 总线依赖默认关闭的 8 MB JS 运行时；另编 C 守护进程（`dbus-daemon`/`dbus-broker`）仍须加 `/dev/hostcmd` 式内核→页面桥。显示模块已有 `DisplayHost.listen()`（自带内核不可伪造的 `ClientConnection.pid` 与 fd 传递）和窗口归属表，直接同处监听 `/run/user/0/bus` 省桥且可按需懒载入 `display.bus.js`（产品实测 39,835 B / 13,364 B gz，见 [display.md](display.md#数字)）。
- **地址发现与父窗口**：四套客户库在缺 `DBUS_SESSION_BUS_ADDRESS` 时均会退查 `$XDG_RUNTIME_DIR/bus`（libdbus 要求套接字属当前 uid；盒内实测仅设 `XDG_RUNTIME_DIR` 即可连上，两者皆无 14 ms 得 `None`），产品仍同时写入 `DBUS_SESSION_BUS_ADDRESS`。`parent_window` 暂不做 `zxdg_exporter_v2` 而改按内核 PID 找窗口（盒内 7 款 Craft 应用均恒发空串）；后续若接 GTK/SDL3，再改为句柄优先、PID 兜底。
- **安全边界（只回传路径，不扩权）**：不同于 Flatpak `xdg-desktop-portal` 经 Document portal（FUSE）替沙箱程序代开宿主文件、扩大文件访问权限，h5box 的页面与外壳选择框只回答盒内路径（由总线转为 `file://` URI），程序按既有 VFS 与挂载权限自行打开文件，portal 不多出任何权限。
- **无头不占名、无桌面立即答 2、断开先答 2、不设超时**：
  - 无页面时不占 `org.freedesktop.portal.Desktop`，使 rfd/`craft-dialogs` 立即得 `ServiceUnknown` 迅速回退（原生 <10 ms，产品总线 Node 实测首次连入 13–22 ms，见 [display.md](display.md#数字)）；
  - 页面已附着但无桌面（未开 `desktop` 或 `shell: false`）且无 `onFileAsk()` 处理函数时，仍占名并立即答 **`Response(2)`**（而非不占名或答 `1`）：占名允许嵌入方随时动态登记 `onFileAsk()`，立即答 `2` 同时触发未打补丁 `craft-dialogs` 的 `<300 ms` 回退（rfd 快返重问退内置框、zbus 保存 `<300 ms` 收 `2` 退 rfd 再退内置框）与 WALI 补丁版按回复码 `2` 区分不可用与取消 `1`；
  - 页面 `detach()` 放名前必须先对在途请求发 `Response(2)`（待发出或至多等 `RULE_WAIT_MS = 500 ms` 再放名），否则不盯 `NameOwnerChanged` 的 rfd 会永久挂起；代价是未打 `craft-dialogs-wali-portal.patch` 的 WordCraft/GridCraft/DeckCraft 在途保存框超 300 ms 会先收 `Response(2)` 判取消，而非经 `NameOwnerChanged` 退回内置框（PdfCraft 已加该补丁改按回复码 `2` 退走 rfd 并落回内置框，不受 300 ms 限制，见 [toolchain-rust.md](toolchain-rust.md#选择框经-portal)）；
  - 不对用户选文件设时限。GridCraft 亦不退回直接阻塞调 `rfd`（会阻塞界面线程），统一经 `craft-dialogs` 异步走 portal（[gridcraft-explore.md](gridcraft-explore.md#移植取舍与不直观的宿主交互)）。`ClientConnection` 虽具备 fd 传递能力，当前仍对 `NEGOTIATE_UNIX_FD` 答 `ERROR`，留待 OpenURI/Print 再开 `AGREE_UNIX_FD`。
- **尚未接入的其他 portal 接口**（仅估，均未实现；注：`FileChooser.SaveFiles` 已实现，`choices` 仅接受校验不画界面，见 [display.md](display.md#会话总线与-portal)）：

| 接口 | 需求方 | 缺口与估计 |
| --- | --- | --- |
| `Settings`（`ReadOne`、`SettingChanged`） | GridCraft 等办公应用的主题轮询（如 GridCraft 每 4 s 读 `org.freedesktop.appearance` `color-scheme`、2 s 超时，盒内补丁已停用）、Qt、GTK、SDL3 | 页面传入 `prefers-color-scheme`；约 60 行 |
| `OpenURI`（`OpenURI`、`OpenFile`、`OpenDirectory`） | `xdg-open` 替身、GridCraft `open_with_system` | 网址交页面新标签（同 `web.links`）；文件需 `AGREE_UNIX_FD` 传 fd（`h`）；约 80 + 40 行 |
| `Notification`（`AddNotification`、`RemoveNotification`） | 下载完成等通知 | 接外壳通知区或浏览器 Notification（要权限）；约 80 行 |
| `Print`（`PreparePrint`、`Print`） | WordCraft、GridCraft 打印（补丁已停用） | 传 PDF fd + 外壳打印界面 + 页面 `print()`；约 120 行加外壳，最贵 |

- **为什么先做 portal、不以 zenity 替代**：rfd 的**消息框**在 Linux 上只走 zenity（`--info`/`--warning`/`--error`/`--question`），SDL3 无 portal 时退 zenity（`--file-selection`/`--separator`/`--multiple`/`--save`/`--confirm-overwrite`/`--directory`/`--filename`/`--modal`/`--attach`/`--title`/`--ok-label`/`--cancel-label`/`--file-filter`），tinyfiledialogs 只认 zenity/kdialog/matedialog/qarma（先跑 `zenity --version`）；GTK、Qt 不用。但 zenity 每次起子进程（盒内几十 ms）、无父窗口绑定（仅 X11 `--attach=<xid>`）、行文本结果缺结构化筛选器且难处理含换行文件名。因此先做 portal；后续若需补消息框或 SDL3/tinyfiledialogs，可另配 ~300 行 C 轻量 zenity 命令经 `/dev/hostcmd` 或会话总线复用现有问答。

## 4. 风险

- **起子进程拖入 `SYS_fork` 与 Asyncify**：C 侧 `libdbus` 的 `dbus-sysdeps-unix.c` 即使配 `--disable-x11-autolaunch`，仍为 `unixexec:` 传输与辅助程序函数直接引用 libc `fork`/`execv`/`execvp`，必须经 `dbus-no-spawn.c` 替换（详见 [toolchain.md](toolchain.md#libdbus盒里程序的会话总线客户库)）；连同 Rust 侧 `rfd`（zenity）、`zbus`（`unixexec:`/`ibus:` → `async-process`）与 `craft-dialogs`（`ldconfig -p`），盒内共堵掉四处起子进程路径（见 [toolchain-rust.md](toolchain-rust.md#选择框经-portal)）。即便 `sc3` 起 Rust `std::process::Command` 改走 `posix_spawn` 不再拉入 `SYS_fork`，`libdbus` 直接调 C `fork()` 仍会触发整模块 Asyncify（上文 3 MB 原型耗时 66 s、体积 3.04 → 3.28 MB，精确字节见第 2 节）。
- **25 s 超时与无限等待**：libdbus 阻塞调用默认 25 s、`Response` 无限等，zbus 方法调用与 `Response` 均无限等；总线必须对每条调用都答，且页面断开前必须先答 `Response(2)` 再放名。
- **libdbus 许可（已定）**：`dbus-1.14.10` 双许可 `AFL-2.1 OR GPL-2.0-or-later`，盒内程序取宽松的 **AFL-2.1**（§3 要求分发附源码，绝不略去；详见 [toolchain.md](toolchain.md#libdbus盒里程序的会话总线客户库) 与 [third-party-programs.md](third-party-programs.md)）。

## 5. 原型实测基线与未验证边界

- **三处原型实测**（2026-11-29，`prototypes/portal-chooser/`：4 核 Ubuntu 24.04 云端容器原生、工作站 `h5box-toolchain-rust:sc1` 原生解包 Ubuntu `libdbus-1-3_1.14.10-4ubuntu4.1`、盒内 WALI + Node 宿主 + 盒内 Node.js 总线；产品态 Node 侧总线微基准见 [display.md](display.md#数字)，外壳选择框路由与限流见 [desktop.md](desktop.md#选择框)，Chromium 回退耗时见 [toolchain-rust.md](toolchain-rust.md#选择框经-portal)）：
  - 8 个演示命令（rfd 打开/多选/文件夹/保存/取消，zbus 探测/保存/100 ms 后 `Close`）三处消息序列逐条一致；原生 Linux 上 `dbus-send`、`gdbus introspect`、`busctl get-property` 均正常取得结果。
  - **原型关键数字**（假 portal 延迟 400 ms）：rfd 各操作 4xx ms；原生 Linux 上无 portal 或 portal 答 2 均在 10 ms 内得 `None`、无总线地址 0 ms 得 `None`；盒内原型 zbus `probe` 86 ms（含起进程）、`craft-save` 430 ms、`Close` 123 ms，无 portal 时 `probe` 23 ms 得 `Some(false)`、`craft-save` 30 ms 得 `ServiceUnknown`、rfd 13–44 ms 得 `None`，portal 答 2 时 rfd 6–18 ms 得 `None`，无总线地址 14 ms 得 `None`；假 portal `leave`（先答 2 再放名）rfd 与 zbus 均在 0.3 s 内返回。
- **真程序浏览器覆盖与边界**：真办公应用（WordCraft、GridCraft）选择框在工作站 **Chromium 153 与 Firefox 155** 均通过实测（全部办公应用与桌面各浏览器总览见 [status.md](status.md#显示图形与桌面)）；浏览器边界：Playwright Firefox 无法操作跨源 iframe（`tests/e2e/steps/99-display-shell-portal.mjs` 跳过其 frame 用例），Linux WebKit 26.6 因 Worker 无 WebGL 2 无法运行 Craft 图形界面。
- **盒内 Node.js 运行时坑**：盒内 Node.js 的 `import.meta.main` 为 `undefined`（真 Node 为 `true`，见 `src/nodejs/bindings/esm.ts`），原型入口因此须独立拆成脚本 `session-bus.mjs`。
- **至今未验证项**：① GTK、Qt、SDL3 的完整文件选择流程（仅读源码；GDBus 与 sd-bus 仅在原生 Linux 实测握手、`Introspect` 与属性）；② D-Bus 描述符传递（`AGREE_UNIX_FD` / `UNIX_FDS`）；③ libdbus 25 s 超时与 `Response` 无限挂起仅在原生假总线不答场景下复现（产品总线对每条调用都答，未另造不答总线实测）；④ `craft-dialogs` 消息框与 `Settings` 主题轮询未接入。

## 来源

rfd 0.17.2（crates.io `20dafead…e540220`）；zbus 5.19.0（`5db4be7c…b555907`）、blocking 1.7.0、event-listener 5.4.2；craft-dialogs 0.1.0；libdbus 1.14.10（dbus.freedesktop.org `ba1f21d2…e36a50f`）；GTK 4.16.0、GLib 2.82.0、systemd v256、Qt 6.8.0、SDL 3.2.10、tinyfiledialogs（master）；xdg-desktop-portal `FileChooser`/`Request` 与 D-Bus 消息/认证规范。
