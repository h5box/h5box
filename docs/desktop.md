# 桌面：程序登记、启动与外壳的桌面模式

> 现状：提供 freedesktop 风格的程序登记与启动（`apps()`/`icon()`/`launch()`/`onApps()`，页面/frame/Node 通用），以及默认外壳的桌面模式（`attach(el, { desktop })`）：桌面网格与自由摆放、任务栏与启动器、贴边与显示桌面、网页窗口（`Type=Link`）、文件窗口（与桌面共用同一视图，含回收站/撤销/此电脑/属性/预览）、任务管理器、记事本与外壳文件选择框（同时承接盒内程序经 D-Bus portal 的请求）。仅面向桌面浏览器（触摸与手机布局未做）。显示内核与 Wayland/portal 协议见 [display.md](display.md)，盒内浏览器与应用窗口见 [browser.md](browser.md)，给模型的桌面工具见 [agent.md](agent.md)，串口见 [serial.md](serial.md)。

## 登记与启动

公共接口与类型见 [src/api/display.ts](../src/api/display.ts)、[src/display/apps.ts](../src/display/apps.ts)（精简 box 全部报 `EOPNOTSUPP`）；解析与读取由内核侧按需脚本 `display.js`（`desktop-entry.ts`/`apps.ts`）直接读盒内文件完成，不起任何进程。**为什么不把登记另拆按需脚本**：登记约 5 KB gzip、仅开显示时才下载，另起脚本要在内核 Worker 平台多加一条载入口（增大核心脚本）且桌面/agent 启动多一次请求。易踩契约与取舍：

- **目录与规范子集**：扫描顺序固定为 `~/.local/share/applications` → `/usr/local/share/applications` → `/usr/share/applications`（至多 3 层子目录，`/` 转 `-` 为 ID）及 `~/Desktop/*.desktop`（仅一层，跟随符号链接），**忽略盒内 `$XDG_DATA_HOME`/`$XDG_DATA_DIRS`，家目录固定 `/root`**。高优先级同名 ID 的 `Hidden=true` 会遮蔽低优先级条目；`OnlyShowIn`/`NotShowIn` 的桌面名为 `h5box`（未命中记 `noDisplay`，`launch()` 仍可起）。仅读首个 `[Desktop Entry]` 组，不认 `[Desktop Action …]`、`Keywords`、`StartupNotify`、`PrefersNonDefaultGPU`；**`DBusActivatable` 不支持**（盒内有会话总线但无 `.service` 激活，缺 `Exec` 整条略过并记内核日志）。`TryExec` 不存在或不可执行按未安装处理（同 GLib）。
- **`Exec` 与 `launch()` 非直观规则**：`Exec` **不经 shell**（不展开 `$HOME`、`*`、`~`、`|`）；字段码支持 `%f/%F/%u/%U/%i/%c/%k/%%`，过时的 `%d/%D/%n/%N/%v/%m` 静默去掉。`files`/`uris` 与字段码不匹配或超数量（如 `%f`/`%u` 给多个）直接 `EINVAL`——**不按规范为每个文件各起一个进程**（因一次 `launch()` 只返回一个 pid，需起多个由调用方循环调）。`Terminal=true` 在盒内 `foot` 中启动，无 `foot` 报 `ENOENT`。
- **环境变量与 `LANG` 优先级**：`launch()` **不读 `box.env`**，按 `{ 默认基础值, 显示环境, launch() 的 env }` 合并：显示提供三个变量（`XDG_RUNTIME_DIR`、`WAYLAND_DISPLAY`、`DBUS_SESSION_BUS_ADDRESS`）与桌面语言映射的 `LANG`（均**低于** `launch()` 的 `env`；不设 `LC_ALL`/`LANGUAGE`），`LANG` 优先级为 **`launch()` 的 `env` > 桌面语言 > `C.UTF-8`**。桌面语言经 `posixLocale()` 归一为 `ll[_CC].UTF-8`（去掉 `@modifier`；不合法退回 `C.UTF-8`）；未 `attach()`、无头或 `detach()` 后回退 `C.UTF-8`；运行中不听 `languagechange`（换语言须重 `attach()`，已起进程保持原 `LANG`）。
- **盒内程序对 `LANG` 的实测表现**（在 `lang: 'zh-CN'` 桌面起的 `foot` 及办公/图形程序中实测）：
  - `bash`/`ash`/`ls`/`date`/`git`/`sort`：镜像无 gettext 译文目录，wali-musl 接受任意 `*.UTF-8` 并按 UTF-8 处理字符类，输出与退出码同 `C.UTF-8`。
  - `python3`：`locale.setlocale(LC_ALL, "")` 正常切换为 `zh_CN.UTF-8`（不抛 `locale.Error`），`strftime("%c")` 仍英文。
  - `node`：`process.env.LANG` 随盒内环境，`Intl`/`toLocaleString()` 走宿主 JS 引擎不受影响。
  - 图形程序：`lang: 'zh-CN'` 下 WordCraft/GridCraft/DeckCraft/PdfCraft/三维建模/CAD/PhotoCraft 均显简中；**`lang: 'zh-TW'` 下** GridCraft/DeckCraft/三维建模/CAD 按主语言回退简中，而 WordCraft/PdfCraft/PhotoCraft 盒内仅带 `zh-hans` 译文目录、不把繁体回退简中，会退回英文界面。
- **图标与窗口归属**：只认 `hicolor` 主题与 `/usr/share/pixmaps`（不读 `index.theme`，按 `NxN`/`NxN@S`/`scalable` 目录名定尺寸；挑选顺序：精确尺寸 PNG > SVG > 最近尺寸 PNG［等距取大］）；仅认 PNG（验文件头）与 SVG（`.svg` 含 `<svg`），不认 XPM/SVGZ；尺寸为 0 的文件跳过防读到设备/管道卡死。`~/Desktop` 启动器若文件名与全部键值和某 `applications` 条目一致，其窗口 `WindowInfo.app` 归该应用 ID（一程序一 ID，修改过则归启动器自身路径）；非 `launch()` 起的窗口按 `app_id` 对条目去后缀或 `StartupWMClass`（再不分大小写）。**惰性读取**：首次调用 `apps()`/`onApps()`/`launch()` 或启桌面模式前不读任何文件，`windows()` 不带 `app`。
- **监视与退避**：有订阅（`onApps()` 或桌面）时用 inotify 监听各 applications 目录（含最近已有上级）、`~/Desktop` 与挂载表，变化静默 100 ms（持续变化至多等 1 s）合并通知；**连续读完无实质变化（如持续报 `Restart` 的句柄目录）静默期翻倍退避至 10 s**（防 600 次/分空转）。启动监听后 100 ms 自动补读一次防新目录建好到加监听间的漏报；**不感知**符号链接目标变更（目标所在目录未被监听时）和外部存储的盒外改动。
- **打包条目与许可取舍**：打镜像规则见 [images.md](images.md)“桌面条目与图标”。`foot` 不带上游 CC BY-SA 4.0 图标与 `.desktop`（见 [third-party-programs.md](third-party-programs.md)），改用项目自有 Apache-2.0 条目与图标（`tools/toolchain/desktop/foot.*`，`Exec=foot --title=%c` 随语言设初始标题）。

## 默认的桌面图标

默认启动器放镜像 **`/etc/skel/Desktop`**（由 `mkrootfs` 为镜像内每个非 `NoDisplay` 条目建指向 `/usr/share/applications/<名>.desktop` 的符号链接），**不直接放 `/root/Desktop`**——因为持久家目录需在 `/root` 挂卷，挂载会盖住镜像中的 `/root`（[volumes.md](volumes.md)）；不选系统级合并目录（用户删不掉）或私有键（非规范）。

- `~/Desktop` 里的文件夹（只下一层）中的 `.desktop` 也算桌面启动器：文件窗口里显示为程序、双击启动（演示站首页把演示用程序收进“示例”文件夹）。
- 首次读取登记且家目录没有 `~/Desktop` 时整目录复制一次（同 `useradd`，符号链接保持为链接）；此后由家目录自己持有，删掉不会回来，删掉整个 `~/Desktop` 等价恢复默认。**取舍**：镜像升级新增内置程序时，老用户已有卷的桌面不会自动补图标（启动器菜单里可见）。
- 指向缺失目标且以 `.desktop` 结尾的悬空链接在桌面隐藏（非 `.desktop` 悬空链接照常显示），文件窗口打开 `~/Desktop` 仍可见可删；条目恢复后借 applications 目录监视触发重列 `~/Desktop` 自动重现。

## 外壳的桌面模式

`attach(el, { desktop: true | DesktopOptions })` 按需载入 `desktop.js`（`shell: false` 时报 `EINVAL`）；完整选项与 CSS 自定义属性见 [src/display/desktop.ts](../src/display/desktop.ts)。关着时实测与原外壳逐像素一致且零下载。

- **样式与 frame 约束**：`--h5box-taskbar-height`（默认 `40px`）仅在 `attach()` 时量一次交给显示算工作区，运行中改高度须重 `attach()`；`--h5box-desktop-background` 若用图片须写 `url(data:…)`（frame CSP 仅放行 `data:` 图）；frame 模式下嵌入页 CSS 继承不到 shadow root，只能走 `desktop.style`（键须匹配 `--h5box-…`，否则 `EINVAL`）。
- **桌面、任务栏与启动器**：桌面网格依次排系统图标（“此电脑”“回收站”“浏览器”）、外部挂载位置图标、`~/Desktop` 项（超出格子或 256 项收进末格“还有 N 项”）。任务栏不固定文件管理器按钮（11-29 定：文件窗口从“此电脑”进），启动器菜单顶部固定“任务管理器”“浏览器”（[browser.md](browser.md)）及支持 Web Serial 时的“连接串口设备…”（[serial.md](serial.md)，菜单打开时即预载 `serial.page.js` 免慢加载错过手势时限），下方列非 `noDisplay` 的 `Application` 与 `Link`（不含 `~/Desktop` 启动器）。时钟仅在页面可见时留对准下一分钟的定时器；新窗口摆放从首列图标右侧（默认 `left: 110`）起避开图标列，自动最大化规则见 [display.md](display.md)“窗口管理”。
- **启动占位、防重与失败归因**：
  - 任何来源的 `launch()` 均在任务栏显示“正在启动”占位并闪烁图标；**30 s 上限只计程序运行时间，进程自身载入/下载（含原地 `exec`/`env`/`#!`，经 `Kernel.onLoad` 跟踪，不计子进程）期间暂停计时**，不做下载进度条（镜像按块取）。
  - 启动中再点同一项不起第二个，仅闪烁占位 350 ms×2（带文件打开不拦）；`SingleMainWindow=true` 已有窗则抬起；`launch()` API 本身每次都开新实例。
  - “下载不下来”不靠匹配报错文字，而靠镜像块读重试耗尽（网络错或 5xx/429/408）透传的 `KError.unfetched` → `H5BoxError.unfetched` / `LaunchFailure.unfetched` 区分网络失败与一般打不开（内核原话放 `title` 与 `console.warn`）。
- **按需脚本拆分与预载边界**：
  - 首屏 `desktop.js` 只含视图、文件层、建文件夹/文本文档、读文件开头认文本与读取图标位置（单测硬守 `DESKTOP_GZ = 28,450 B` gzip，见 `tests/unit/shell-files.test.ts`）。**不可外移的手势硬约束**（`files/shell.ts`）：上传建 `<input type=file>` 并同步 `click()`、拖放事件里同步取 `DataTransferItem` 文件/目录条目必须留在首屏 `desktop.js`——一旦隔着 `await` 等按需脚本，浏览器不再认用户手势或条目、静默失效；下载无手势约束，可整段放进 `desktop.files.js`。
  - 文件操作引擎（含外部文件/目录读取）、任务卡样式、下载、文件窗口、选择框、拖动、排序、写位置文件与窗口快捷键均在 `desktop.files.js`（卡片容器留首屏以便即时出桌面提示），桌面画好后经 `requestIdleCallback` 预载——**必须设上限 `PRELOAD_MS = 2 s`**（多道并发压满核时 frame 内十几秒无空闲回调），且**不等待 `~/Desktop` 列表成功**（无 `~/Desktop` 的测试镜像否则永不预载）。
  - 预载到位前开始的拖动先记录指针位置，脚本到位时仍按着则接续，中途松手/`lostpointercapture`/Esc 作废；模块加载失败时下次 `import()` 自动拼 `?n` 绕开浏览器对失败模块的缓存。

### 桌面图标的位置

按网格自由摆放（不自动排列，“自动排列”开关刻意不做），未摆过不写文件、与默认次序一致；仅桌面生效，文件窗口与选择框仍自动排。

- **钉住、改名与缩放**：摆过一次后全部现有项与新增项（含右键新建/粘贴，一律落首个空格，不落菜单位置以免首屏依赖按需脚本）钉住，变动后 300 ms 写 `~/.config/h5box/desktop.json`；改名靠 `(dev, ino)` 带格子走（**已知限制**：同一刷新周期内删旧建新若复用 inode 会继承旧格）；工作区缩小时出界图标临时挪入空格**不改存档**，放大后回原格；满格或超 256 项退回次序排列。
- **不可信配置与写安全**（`files/spots.ts`、`files/place.ts`）：盒内任何程序都能改 `desktop.json`，读时当不可信输入——上限 512 KiB、须普通文件、`version === 1`、分组校验（`files` 禁 `/` 与 NUL、非 `.`/`..`；`system` 仅认 `computer`/`trash`/`browser`；`places` 须绝对路径）、坐标 `[0, 1000)` 整数、最多取前 1024 项（内存保留已删项供撤销/还原归位，超 1024 先逐最旧已删项），读超 1 s 不阻塞首屏；写时用 `lstat` 核对 `~/.config` 与 `~/.config/h5box` 须是真目录非链接（防写穿到别处），先 `O_EXCL` 写 `desktop.json.new` 再 `rename(2)` 原子替换。

## 贴边与显示桌面

合成器侧贴边与拖离规则见 [display.md](display.md)“窗口管理”；外壳侧约定与坑：

- **撤回的决策**：11-30 去掉 `Alt+PageDown` 窗口切换面板，**`Alt` 及其任何组合外壳一律不碰**，全部留给盒内程序。
- **预览框不做背景模糊**：`shell.ts` 在 `layout.snap` 时画半透明圆角预览框（120 ms 淡入，随 `prefers-reduced-motion` 关闭）。**刻意不用 `backdrop-filter`**——1440×900 拖动实测加模糊使帧距均值 22 ms / p95 33 ms，去掉后稳在 16.7 ms。
- **快捷键与显示桌面**（仅桌面模式，`winkeys.ts` 随 `desktop.files.js` 预载，到位前仅 `ev.metaKey` 触发载入、不补做）：支持 `Meta+D`（同任务栏最右 10 px 按钮）与 `Meta+←/→/↑/↓`（`↓` 非正常则还原、正常则最小化，贴不上时合成器报 `EOPNOTSUPP` 由外壳吞掉）；`Meta+方向键` 按外壳刚给出的焦点去向算，不看滞后布局。显示桌面二次点按仅在期间无窗口重新显示时按原 z-order 还原（含最小化仍在途时）。
- **跨通道保序坑**：屏幕端口 `keyboard` 消息与内核链路 `update()` 无保序保证。曾试过把调用推迟到布局回传再发，反而令紧随的按键抢先到合成器（同一任务内还原后按键丢键率从 3/10 升到 14/15）；现由 `page.ts` `ordered` 在调用前于调用通道补发最新 `keyboard(window, seq)`、合成器按 `seq` 去重（丢键降至 2/10）。
- **限制**：焦点在跨源/DIP 网页窗口 iframe 内外壳收不到键；浏览器保留的 `Meta` 组合仅全屏+键盘锁时到达页面；无 `zwp_keyboard_shortcuts_inhibit`，桌面模式下上述 `Meta` 组合归外壳；只支持左右半屏贴边。

## agent 与桌面

桌面工具详述见 [agent.md](agent.md)“桌面工具（默认关）”，仲裁与新窗口插入规则见 [display.md](display.md)“输入的来源与仲裁”“操作提示”。与桌面模式的耦合点：

- 桌面图标、任务栏与菜单是页面 DOM，不在合成器截图里也点不到；agent 靠 `desktop_look apps`（只列非 `noDisplay`、非 `~/Desktop` 的 `Application`，**不列 `Link`**）与 `desktop_manage launch`（可带盒内绝对路径 `files`，不给 `uris`/`env`；与用户双击走同一调用与 `LANG`，任务栏同样显示“正在启动”）以及 `update`/`close` 操作。
- 用户点桌面图标、任务栏、菜单或对其按键，在 shadow root 捕获阶段向合成器发空用户批次以触发安静期并释放 agent 按住的键（仅移焦点或划过不算）；`agent-mark` 提示层（`z-index: 3`，`pointer-events: none`）盖在任务栏（`.panel`，`z-index: 1`）之上，与菜单/通知/任务卡层（`.f-layer`，`z-index: 3`）同级，靠首次需要时延迟追加在 shadow root 末尾叠在其上（预览/属性模态框 `.fw-pre` 为 `z-index: 4`）。
- 接上页面后 `web` 与 `browser` 窗口可被截图（见下文与 [browser.md](browser.md)），但 `input()` 注入键鼠仍进不去（落到下层窗口或空处）；`files`/`tasks`/`notepad`/`picker` 在截图里恒为占位色 `#3c4452`，单截 `EOPNOTSUPP`，且无面向 agent 的打开入口。

## 网页窗口

`Type=Link` 且 `URL` 为盒内主机 `http:`（`localhost`/`*.localhost`/`127.0.0.0/8`/`0.0.0.0`/`10.0.2.15`/`[::1]`/`[::]`，≤ 2048 字符，无用户名密码）经 Portal 在与 Wayland 窗口同栈的页面自绘窗口中打开（`src/display/webwin.ts` → `webwin.js`，首个网页窗口才载入；同时承载 `openAppWeb` 托管应用窗口与同源渲染进程卡死清理 `crashAll()`，见 [browser.md](browser.md)）。

- **调用与生命周期契约**：`launch()` 返回**窗口 id**（与 pid 同从 1 起，须按 `AppInfo.type` 区分）；其他协议（含 `https:`）/主机报 `EOPNOTSUPP`（嵌入方给外部网址当程序 11-24 定暂不做：盒子优先用户是 AI，agent 看不进跨源页面），无页面或未 `enablePortals()` 报 `EOPNOTSUPP`，传 `files`/`uris` 报 `EINVAL`，16 窗上限（6 种页面自绘窗口共用）超限 `EAGAIN`。抬起**只改 `z-index` 不重挂 iframe**（重挂会重载页面）。`attach()`/`detach()` 在途期间收到的 `webAsk` 排队等到状态落定再按最终 `web.links` 回答（防 `attach()` 未完成时 frame 默认放行绕过拒绝），询问 30 s 无答报 `EACCES`；`detach()` 关掉全部网页窗口且重连不恢复。
- **截图与输入**：接上页面（`attach()`）后，`screenshot()`/`capture()` 通过 `webwin.ts` 经 Portal SW + `portal.capture.js`（应用窗口经 `browserHost.captureTabRgba`）抓 DOM 合成进整屏/区域 PNG，单窗截也支持；无头或抓取失败回退 `#3c4452` 占位色 / 单截 `EOPNOTSUPP`。`input()` 注入键鼠进不去网页窗口（浏览器硬限：合成 DOM 事件 `isTrusted === false`，表单、焦点、输入法与默认行为均与真实输入不同）；用户在 iframe 内的操作不经过屏幕 shadow root，不触发仲裁安静期（仅窗口框按下与激活按下算用户输入）。
- **激活与拖动防吞坑**：
  - 无焦点时 iframe 设 `pointer-events: none`（`.web.off`），**点进未聚焦网页窗口的第一下只激活、不进页面**（三家跨源 iframe 宿主页收不到指针事件，且 Firefox 在 `pointerdown` 立即聚焦 iframe 会把焦点留在 iframe 元素上；Chromium frame 刚挪动 iframe 后 1 帧命中滞后落到窗口元素上也一并按激活处理）。曾用透明盖板挡未聚焦 iframe，后因拖动防吞也需禁指针事件而统一合并为 `.off`，且本机 Chromium frame 实测窗口被盖一角时刚加盖板即点仅 3/5 命中（换 `pointer-events: none` 为 4/5）。
  - 屏幕有鼠标键按住期间（`.held`）所有网页窗口 iframe 禁指针事件：Chromium frame/DIP 下网页窗口在独立进程，屏幕的 pointer capture 留不住滑过另一进程 iframe 的移动（改前 Chromium frame 20 步拖过/向内缩收 0–2 步且丢松开，改后收 19–20 步，仅按下后首步命中未刷新）。

### 键盘交接

网页窗口（含 `focus()`、`autofocus`）会主动抢走盒内程序或嵌入页输入框的键盘焦点；跨浏览器焦点事件差异导致多层防护：

- **源头拦截与事后拿回**：窗口未聚焦或键盘在嵌入页（`.away`）时，对同源可达页面给 `documentElement` 设 `inert`，直接在源头拦截 `focus()`/`autofocus`（否则 Firefox 跨进程 `focus()` 会阻塞 frame 脚本 30–50 ms 导致漏键）；对跨进程/DIP 不可达 iframe（含 Chromium 页面模式与同站 frame 下 DIP 后的网页窗口，见 [browser.md](browser.md)），跳过微任务交由 `setTimeout(0)` 事后拿回（微任务阶段跨进程焦点切换尚未落定，拿回无效）。无键盘打开的窗口先 `display: none` 至 `load`/30 s/获焦，防加载期抢焦。
- **已证伪方案与三家事件矩阵（勿重踩）**：
  - 实测无效的挡法：① 在 `<iframe>` 元素自身设 `inert` 挡不住抢焦（Chromium 两种模式均无效，须设在页面根元素）；② `allow="focus-without-user-activation 'none'"` 在 Chromium frame 实测挡不住抢焦；③ 曾试给 `giveBack` 带页面抢焦时刻与嵌入方手势比时间戳，但用户点回嵌入页时屏幕文档 `window.blur` 也走同一检查且时刻晚于手势，仍误发 `taken`，因此改查状态 `document.hasFocus()` 而非时间戳。
  - 三家页面自抢焦点时的事件差异（工作站探针）：Chromium/WebKit 页面模式触发顶层输入框与窗口 `blur`；**Firefox 页面模式与 frame 模式顶层均无任何事件**（页面模式只能听同源页面 `window` 的 `focus`）；Chromium frame 模式 frame 文档收不到任何事件（仅顶层输入框与窗口 `blur`、`activeElement` 成 frame 的 iframe）；**WebKit 页面模式下 `display: none` 的页面仍能拿到焦点**，而 **WebKit frame 模式在用户连续打字时不让页面抢焦、停下来时才抢得到**。
- **归还焦点到嵌入页的浏览器怪癖**：页面模式下 Firefox/WebKit 归还须先窗口 `focus()` 再 `blur()` + `focus()`（单 `focus()` 不动）；frame 模式下 Chromium 的 frame 文档收不到任何事件，由嵌入方见焦点入 frame 问 frame，确认未拿焦（`taken`）再还（`data-h5box-own` 如串口授权条除外）；Firefox 在窗口 `blur` 时 `activeElement` 延迟变成 iframe，须 4 ms 轮询至多 500 ms 等就绪再问再还；归还前查 `document.hasFocus()`，防延迟检查在用户已切去嵌入页后误发 `taken` 把下次点屏幕当抢焦。
- **跨文档时钟排序（`ScreenKeyboard`，`src/display/page.ts`）**：frame 下主线程卡顿时，仅凭到达顺序或嵌入方 `activeElement` 分不出“先按屏幕再点输入框”与“先点输入框再按屏幕且按下抢在排队 `blur` 前”（两者 `activeElement` 都是输入框）。改为 `keyboard` 消息附嵌入方 `performance.now()`（`now`）与手势时间戳（`at`），frame 取各条消息 `本地now - 远端now` 最小值估时钟差（不用 `timeOrigin`，它取墙上钟且 WebKit 每次现算），与屏幕 `pointerdown.timeStamp` 比较决定去留（旧版 `h5box.js`/`frame.js` 混用自动退回按序判）。
- **已接受行为（11-25 定）与已知限制**：Chromium 跨进程/DIP 下页面抢焦瞬间至多漏 **1 个键**（比顶层 `blur` 晚 0.7–1.5 ms，本机 30 轮 2–3 轮出现）、无键盘打开载入完才显示、点未聚焦网页窗口第一下只激活、还焦点给嵌入页输入框触发一对 `blur`/`focus` 均已接受。已知未解/未验证：Chromium frame 下网页窗口之间互抢焦点不可见；嵌入方主动 `focus()` frame 的 iframe 且屏幕未拿过焦会被还回；Firefox/WebKit 的 `Event.timeStamp` 跨文档精度及**从嵌入方输入框按 Tab 进屏幕**均未实测。

### 安全

信任定位：**盒内页面权限等同盒内程序，信任边界是盒子**（[security/page-kernel-boundary-review.md](security/page-kernel-boundary-review.md)）。

- **iframe 隔离约束**：不加 `sandbox`（原型实测 `sandbox="allow-scripts"` 的不透明源 iframe 在三家浏览器均不经 Portal SW、直接取到服务器 404，因此“每窗一不透明源”方案被否）与 `credentialless`（独立存储分区无 SW）；仅设 `referrerpolicy="no-referrer"`、`tabIndex=-1`，同源子 frame 默认继承 frame 的 `sandbox` 与 `FrameOptions.allow`——**实测边界**：仅全屏在三家浏览器均为 `true`，写剪贴板仅在 Chromium 可查并允许（Firefox/WebKit 无法查询），屏幕常亮与自动出声未实测，且嵌入方自己在嵌入页放的 Portal 预览不继承 `FrameOptions.allow`。
- **页面模式 vs frame 模式**：
  - 不用 frame：Portal 与嵌入页同源。v0.9.0 起 Portal 在页面模式（以及与嵌入页同站的 frame，`src/frame/frame.ts`、`src/portal/client.ts`）发 DIP（`isolate-and-credentialless`），Chromium 下已不能同步读写嵌入页 DOM，但 **Firefox/WebKit 无 DIP 仍可读 `parent.document`**，且三家浏览器共用嵌入页存储与 SW；因此页面模式默认 `EACCES`，须嵌入方显式 `web.links` 放行。
  - 用 frame：frame 源属盒内，默认放行（11-24 定）。`56-frame-reach.mjs` 实测两盒共用 frame 源时盒内页面够得着什么：

| 实测项（`56-frame-reach.mjs`） | Chromium（frame 带 DIP） | Firefox、WebKit（无 DIP） |
| --- | --- | --- |
| 同步访问 frame 文档与文件窗口 DOM | `SecurityError`（两盒都碰不到） | 碰得到（同源两盒都碰得到） |
| 劫持 frame 调内核（改 `Worker.prototype.postMessage`） | 无从下手 | 仅限 `FRAME_CALLS` + `FRAME_DISPLAY_OPS`（21 项）；嵌入方专属调用（写文件/`spawn`/挂载/快照/审计/宿主命令/`webAnswer`/`input`/剪贴板等）均 `EACCES`；接入桌面时可调 `display files`/`places` |
| 获取 frame 控制端口（拦截 `pong`） | 无从下手 | 拿得到 |
| 本源存储与 Portal SW | Cache（镜像/客户端表）、OPFS、IndexedDB 均可读写；可换查询串重注册去 CSP 或注销 SW | 同左（WebKit 非持久上下文无 OPFS） |
| 冒充“持有盒”页面 | 抢到部分请求（两轮 1–4/10） | 0/10 |

- **由上推得的剩余风险（架构推论，非用例逐项实测）**：Firefox/WebKit 中碰得到 frame 文档与控制端口的页面，可冒充用户送输入、拖/关窗、起应用（`Link` 仍过 `web.links`）、以 root（审计 pid 0，绕开命令上限）调 `display files`/`tasks`/`kill`/`openNotepad`/`pick`/`fileAnswer` 读写整个盒或代答选择框，并可经控制端口发假 `failed`/`keyboard` 造成拒绝服务（推断）。
- **根治边界与部署建议**：控制面与盒内页面分源因需单独源、盒与盒再隔离还需通配域名、部署门槛高而已延后（11-27 定）；`blob:` 导航不经 SW、无垫片，**是否继承 Portal CSP 未验**（Portal CSP 本身也不是安全边界，见审查 F2/F8）。嵌入方建议：不同信任域的盒分用不同 frame 源；传 `rootfsSha256`；`enablePortals({ csp })` 加 `worker-src 'none'` 禁重注册 SW（注销仍挡不住）；彻底禁用盒内页面则 `web.links: () => false` 且不放 Portal 预览。本源 `localStorage`/IndexedDB 不进卷、快照与资源上限。

## 文件窗口

桌面与文件窗口是同一个视图（`files/view.ts`）与文件层（`files/shell.ts`），共用剪贴板、撤销栈、拖动与目录订阅，DOM 画在屏幕文档无 iframe；`kind: 'files'`，起始 760×500，`openFiles('')` 开“此电脑”，`openFiles('/root/.local/share/Trash/files')` 即使回收站目录尚未建也允许打开；截图呈占位色 `#3c4452`，单截 `EOPNOTSUPP`。窗口与常规键位实现见 [src/display/files/window.ts](../src/display/files/window.ts)（窄宽断点 `<600` 藏日期/类型、`<430` 再藏侧栏/搜索）。

- **不丢数据的核心规矩**（`files/ops.ts`、`kernel/page-files.ts`）：
  - **原子防覆盖**：复制/上传排他创建（`O_EXCL`）、移动/改名 `RENAME_NOREPLACE`、新建目录 `mkdir`，由内核在创建瞬间判占，`EEXIST` 自动试 `名 (2)` 最多 100 次（改名直接报错不换名），不信可能截断或过时的目录列表；单段写入/关闭失败时内核先删自己刚建的半成品再报错。
  - **分页走全树**：视图只画按码元序前 10,000 项（虚拟滚动，DOM 常驻 ~20–40 行），但复制与跨盘移动按 `LIST_MAX = 10,000` 分页列全树；大文件复制每 8 MiB 一段、上传/下载每 1 MiB 一块，取消落段间并删半成品，失败的文件夹留下目标不完整副本不自动删。
  - **跨文件系统移动**：每个顶层源整棵复制完才由深到浅删源；删文件由内核原子核对 `(type, size, dev, ino, modCount)`（**刻意不比 `mtimeMs`**，因目录句柄写回后时间戳会换成宿主时钟），目录用不递归 `rmdir`（防期间新增项或未识别重叠挂载丢数据）。只读或未授予写入的源在动手前判出，退化为只复制并提示。
  - **防移进自己与保护挂载树**：`within` 按 `(dev, ino)` 向上溯覆盖符号链接与已识别的重叠挂载（未识别的嵌套目录句柄靠上条 `rmdir` 兜底）。文件夹自己是挂载点或内部含挂载时，删除、进回收站 `rename(whole)`、跨盘移动计划一律 `EBUSY` 整体不动——**查法按挂载表核对路径不读整棵树**（10 万项内存树 0.1 ms 对比读树 13–36 ms；250+ 目录句柄树避免超 64 次 `Restart` 报 `EIO`），仅挂载点上级被盒内程序改名导致路径过时时才退回读树。
- **操作、拖动与按类型打开的易踩点**：
  - 外壳剪贴板独立于系统与 Wayland 选区，剪切项搬完才出剪贴板防二次粘贴；改名框用自适应 `textarea` 并忽略输入法组字期 Enter/Esc（`isComposing || keyCode === 229`）。
  - 外壳内部拖动（`files/drag.ts`，落点矩阵见 [display.md](display.md)“拖放”）用克隆算好样式的 DOM 拖影（非原生 `setDragImage`，保证三家与 frame 一致且对读屏 `aria-hidden`/`inert`），可拖入目录/Wayland 表面（只 COPY，给盒内真实路径）/记事本（单文本 ≤ 1 MiB）/启动器（按 `Exec` 文件码，忽略 `MimeType`，禁回收站项）；悬停任务栏按钮或启动器 500 ms 抬窗/展菜单。系统拖入直写目标目录，不经 `/run/user/0/drop`，不收文字、不进回收站。
  - 按类型打开（`files/open.ts`）：按扩展名表匹配 `apps()` 顺序首个 `Application`（含 `NoDisplay`，不含 `~/Desktop` 启动器）；常见网页图片（PNG/JPEG/GIF/WebP/SVG/BMP/ICO/AVIF）**刻意不放进 PhotoCraft `MimeType`**，双击走外壳预览（`createImageBitmap` 画 canvas 避开 frame CSP 拦 `blob:` 图；先读头判尺寸拒 >5000 万像素或 >64 MiB，JPEG 跳读至多 4096 段；SVG ≤ 2 MiB 走 `data:` `<img>`），仅专业位图/RAW（27 项）与 3D/CAD/PDF 关联对应程序；无程序接的文本 **≤ 1 MiB 进记事本**（有文本扩展名却含 NUL 报错不悄悄下载，无扩展名含 NUL 或非 UTF-8 改下载），**> 1 MiB 进外壳预览前 256 KiB**（此时含 NUL 或无扩展名非 UTF-8 均直接关框静默下载，即使扩展名是 `.txt`）。一次至多开 8 项。
- **实时监视与安全**：最多同时监视 32 个目录，**必须先建监视再列目录**（实测 frame 下开窗瞬间改名，先列后看 240 次漏 7 次，先看后列 240/240 全对）；同时监视各级上级目录，目录失踪退至最近上级。**本地目录盒外改动无通知，须 F5**。所有内核 `files` 调用无状态、以 `pageCred()`（root、审计 pid 0、**无写授予**，`writable: 'granted'` 挂载报 `EROFS`）执行；目录句柄未读子目录遇 `Restart` 会先等待存储返回，不当作不存在。

### 回收站与撤销

- **位置与边界**（freedesktop Trash 1.0 家目录子集，`files/trash.ts`/`trashinfo.ts`）：放 `~/.local/share/Trash/{files,info}`（0700，首次删入才建，仅列/显图标不建；不做每挂载 `.Trash-$uid` 与 `directorysizes`）。仅当目标与回收站同 `st_dev` 时进回收站（先排他写 `.trashinfo` 再不覆盖 `rename`，失败删 info，**绝不静默转永久删除**）；异文件系统、含回收站自身、已在回收站内、回收站建不出或按 Shift 一律弹窗确认永久删除。文件名超 239 B 截断给 ` (100).trashinfo` 留位；`Path` 不规整/指回回收站/非普通 info 算原位置未知（不可还原）；孤儿 info 修改时间早于 1 min 才清理（避开并发写入竞态）。
- **撤销**（全局共用栈，至多 20 步，无重做）：仅记录进回收站、改名、移动（含跨盘）；不覆盖不换名，单步部分失败继续其余并列原因。入栈按按下顺序排队（不等按需脚本，删/移/改名进行中按 `Ctrl+Z` 等待其落定再撤），确认框开着时不排队。撤销记 `(type, dev, ino)` 经内核 `rename(expect)` 原子核对——**已知限制**：`extfs`（本地目录/OPFS）的 inode 在会话内按路径分配，盒内删旧建新换号能认出，**盒外磁盘删旧建新同路径号不变、认不出已换（仍不覆盖）**。

### 此电脑与属性

- **此电脑（`path: ''`）**：分“文件夹”（主文件夹、桌面）与“位置”（`/` 与外部存储/卷挂载；**主文件夹挂卷时两组各有一格“主文件夹”**以显示其容量）。容量仅在窗口可见且页面可见时至多每 5 s 刷新（不可见不留定时器）。
- **容量与位置规则**（`kernel/display.ts` `space()`/`places()`）：内存与卷仅在设上限（`limits.fsBytes`/tmpfs `size=`/卷 `size`）时画容量条（未设时 `statfs` 4 GiB 属名义值不采用）；OPFS 报 `navigator.storage.estimate()`（整个源配额）；目录句柄说不出容量不画条；Blob 仅报总大小无可用空间。内核 `places()` 过滤 `/`、`~/Desktop`、`DROP_DIR`、盒内 tmpfs 及所有 `mount --bind`（防重列或盒内程序伪造桌面图标），同名挂载显示完整路径；嵌入方经 `DesktopOptions.places` 改名或 `false` 隐藏（仅来自盒外选项，盒内程序改不了，但 root 仍可 `mount --move`）。**否掉的方案**：不放 `box.mount()` 选项（避免显示命名渗入内核存储层，且启动前挂卷难处理）、不放 `DesktopStrings`（按键查非按路径）、不放盒内 `~/.config` 清单（盒内程序可改、越过边界）；同名挂载不逐级补上级目录（上级再同名规则复杂，不如统一写完整路径清晰）。
- **属性框**：只读、模态（`aria-modal` + Tab 闭环），文件夹统计分页异步累加，**不进子挂载、不跟链接**，关框即停。

### 键盘归谁

程序窗口、外壳窗口、桌面共用焦点，规则是“点了谁、Tab 到谁才归谁”：

- **序号保序与唯一入口**：每句 `keyboard` 带递增 `seq`（**唯一入口 `page.ts` + `desktop.ts` `claim()`**，单测守卫不许别处发），布局回传 `heard`，`heard < said` 的旧布局只画不挪焦点。按在桌面或外壳窗口内每次必发（防显示刚挪走而旧布局在途），仅 Tab 切入且已聚焦时省；焦点在外壳窗口内打字/方向键零 `keyboard` 消息。**为什么不用时间窗也不按本地状态省略**：早期曾靠 1 秒时间窗忽略旧布局并按本地去向省略发送，导致显示刚把键盘给文件窗口、布局仍在途时点桌面未发消息，在途布局到达后反把焦点拉进文件窗口（触发 `F2 did not rename`）。
- **框按钮 vs 标题栏插槽**：窗口框与任务栏按钮 Tab 不发 `keyboard`（按钮 Enter/空格属外壳）；窗口经 `OwnWindow.title` 放进标题栏的内容（如浏览器标签栏）算窗口内容，聚焦进去发 `keyboard`（[browser.md](browser.md)）。
- **绝不从屏幕外部抢焦点**：仅焦点在屏幕 shadow root 内时才随布局跟焦，焦点在嵌入页（含 `body`）时盒内开窗/关窗/程序退出绝不抢焦；有焦点的外壳窗口关闭或隐藏前，`page.ts` 先同步将焦点交回屏幕元素，防掉到 `body`。

## 任务管理器

**为什么放外壳里**：内存或任务数达上限时盒内起不了新程序（如 `top`/`kill`），外壳直调内核 `tasks`/`kill`（`FRAME_DISPLAY_OPS`）仍能开窗杀进程；单实例（`kind: 'tasks'`，起始 640×460），按需载入 `desktop.tasks.js`。不做全局快捷键（`Ctrl+Shift+Esc` 浏览器拦不住）。

- **过滤、刷新与结束**：不列 pid 1（盒内 `init` 无线程、不理信号，`kill(1)` 报 `EPERM`）、僵尸与页面窗口（pid 0），无杀之导致停盒的进程（杀 `tlsproxy` 下次 HTTPS 重起），结束不问确认。默认按名称排防每 2 s 采样跳行；原地更新 DOM 并自算滚动锚点（不靠浏览器 `overflow-anchor`，WebKit 无）；仅窗口与页面均可见时每 2 s 采一次（不可见零定时器）。结束先 `SIGTERM`，3 s 仍在自动 `SIGKILL`（关窗照发，**`detach()` 时对在途终止立即补发 `SIGKILL`**）；有循环头信号检查的空转进程（`prepare-wasm`）Node 实测 0.2–0.3 ms 即退出，无检查的 `SIGKILL` 同样即刻生效（[limits.md](limits.md)）。
- **上限提示**：仅 `box.onLimit` 的 `scope: 'box'` 触发（命令级上限不提示），同类 1 min 去重（加载 `desktop.tasks.js` 失败不计去重）；提示卡与文件任务卡同列但不占 4 张任务卡配额；页面窗口满 16 个时提示并留着原卡。

## 记事本

单文件一窗（`kind: 'notepad'`，起始 640×480，**最小 `360 × 200`** 经 `leastOf` 强制，仅记事本非 `1 × 1`），先按路径、再按 `(dev, ino)` 认硬/软链接别名，按需载入 `desktop.notepad.js`。不进启动器、无无标题新建；支持拖入单个 ≤ 1 MiB 文本文件；`close()` 一律走 `ToPage closing` 由页面决定是否弹保存确认（**`detach()` 不问直关丢未存改动**）。打开（`Ctrl+O`）/另存为（`Ctrl+Shift+S`）的模态选择框**不由记事本自记“框开着”标志，而是直接交由显示返回 `EBUSY` 静默忽略**——关闭框后焦点先回记事本，框的答案可能比键盘晚 ~11 ms 到达（本机 Chromium 153 实测 Esc 后立即 `Ctrl+O`，旧本地标志版 25–60 轮丢 1–2 轮，改后页面与 frame 各 60/60 不丢）。

- **编码与换行坑**：读上限 1 MiB（`load` 途中变更总计最多读 3 次——首次加最多重试 2 次——否则 `EAGAIN`），存上限 8 MiB；仅 UTF-8（保留 BOM）与带 BOM 的 UTF-16 可编辑，其余按桌面语言以 GB18030 / Windows-1252 **只读**查看（不能另存为）；只读挂载即刻只读，未授予挂载存时报 `EROFS`；**纯 CR 保存时一律改为 LF，混合换行仅当 CRLF 严格多于 LF 与单独 CR 之和时统一为 CRLF、否则统一为 LF（即使正文未改动）**；孤立代理按 UTF-8 存成 U+FFFD。
- **原子保存与并发队列**：`files.save` 在换内容同一步核对 `(type, size, dev, ino, changes)`（`ESTALE` 问覆盖/重载/取消，`ENOENT` 父目录在则问排他新建、父目录也没了直转另存为）；保存中再按 `Ctrl+S` 合并记一次、成功后紧接再存（失败或取消不重试）；新 stamp 在替换同一步返回不再重开（防真目录句柄触发 `Restart` 把自己误报成外部修改）；目录监视走 `KernelFiles.watchDir()`（监听 `IN_CLOSE_WRITE | IN_MODIFY | IN_ATTRIB` 等，100 ms–1 s 合并通知），盒内持续写入 `memfs` 或外部存储会触发自动重载（未改）或状态栏提示（有未存改动），仅未落内核的修改（`MAP_SHARED` 尚未写回或本地目录盒外改动）不触发通知，保存时仍靠 stamp 拦截。

| 存储类型 | 替换方式 | 原子性与已知限制 |
| --- | --- | --- |
| 内存 / 卷 / 镜像文件 / 内存 `local` | `MemFile.setContents` 一次换缓冲 | 原子；先记账防超上限，inode/权限/属主/硬链接不变 |
| 目录句柄（`localdir`）/ OPFS | `ExtFs.replace` 挂起读写 + `createWritable()` 交换文件后重开句柄 | 原子；盒内视角 inode 不变、期间程序读写等待；重开句柄失败记日志且后续读写报 `EIO`；无 `createWritable()` 的浏览器（如部分 WebKit）报 `EOPNOTSUPP` 原文件不动 |
| 宿主目录（Node `host`） | `ExtFs.replace` + 同目录 `.<名>.h5box-<12随机>` + `fsync` + `rename` | 替换原子，盒内视角 inode 不变（重开失败后续读写报 `EIO`）；进程恰在改名前死掉可能留临时文件；**宿主上 inode 改变、断硬链接** |
| Blob / 只读 / 未授予挂载 | 拒绝 | 前两者即刻只读；未授予挂载存时报 `EROFS` |

## 选择框

`box.display.pick(options)` 与盒内程序经 portal 的文件选择框共用外壳 `kind: 'picker'` 窗口（起始 720×460），复用于 `desktop.files.js`（单独拆分须重打 ~22 KB gzip 的 `window.ts`）。框本身不建不改文件（仅 `save`/`folder` 允许新建文件夹），禁用删/改名/剪贴板/拖放。

- **安全校验与防卡死**：`PickOptions`/`PickAnswer` 按不可信输入校验（上限：256 筛选器、各 256 模式/MIME、文本 1024 B、名/模式 255 B、路径 4096 B、答案 4096 项），非法答案一律当取消；`save` 仅取 `currentName` 最后一段并在补扩展名后再验 255 B；手写线性 glob 匹配（不编译正则）配 **500 万步预算**防恶意筛选卡死（超预算剩余项直接列出；实测最坏 256 恶意模式 × 上万名 27–53 ms，正常 200 模式 × 5000 文件 17–21 ms）。
- **模态语义**（`PageWindow.over`）：盖在发起窗正中，拦截宿主（含框三按钮、拖入与页面内容 `inert`——设 `inert` 前须先将焦点收回屏幕元素防掉出屏幕）；程序化 `update()`/`desktop_*` 仍可移动/缩放被挡宿主（模态只挡用户手），但最小化与恢复双向联动；每窗至多 1 个模态框（重开 `EBUSY`）。
### 盒里程序经 portal 来的

协议与路由细节见 [display.md](display.md)“会话总线与 portal”，调研见 [portal-chooser.md](portal-chooser.md)：

- **路由与限流**：`onFileAsk()` > 桌面选择框 > 立即答 2（`onFileAsk()` 处理函数一直不答则程序一直等、无超时，窗口照常可用；取消登记时其手上未答请求答 2）；`detach()` 后若有待发 `Response`，放掉总线名延后至多 500 ms（`RULE_WAIT_MS`，其间新请求自行答 `ServiceUnknown`）。未传标题时显示在首帧按 `ScreenInit.lang` 填默认标题；上限每窗 1 / 全局 8 + **全局令牌桶**（深 8、500 ms 回 1，**一程序刷满桶时别的程序几秒内也开不出框**；嵌入方自调 `box.display.pick()` 不过此桶；拒绝日志每秒合并一行；压测 8 连接 × 1250 次 `OpenFile`→`Close` 后 GC 堆稳在 1.7 MB 对改前 120 MB，600 次轮询堆快照确认无对象泄漏，增长仅 V8 分层编译代码）。
- **盒内程序差异坑**（配方见 [toolchain-rust.md](toolchain-rust.md)“选择框经 portal”）：
  - WordCraft / GridCraft / DeckCraft：取消须在框出现 **300 ms 后**（craft-dialogs 将更快的空答视为 portal 失败重问一次）；无 portal/总线时退回自带框（0.4–1.3 s 画出），但 `onFileAsk()` 取消登记返回的 `2` 被当作取消。
  - PdfCraft / CADCraft / 三维建模 / PhotoCraft：共用 `rfd-0.17-wali-portal.patch` 直接按响应码判（`1` 取消不看时长，`2` 不可用）；PdfCraft 打开收到 `2` 退回自带框，**保存/另存为经 rfd 再问一次 portal 仍不行才退回**；**CAD / 三维建模 / PhotoCraft 无自带框回退**（不可用时不挂死、窗口照常可用，三维建模写 stderr、PhotoCraft 状态栏报错）。三维建模（`modeling`）打开框支持旧 `.solidcraft` 与 `.dxf`（另存为不含旧 `.solidcraft`），但**桌面 `open.ts` 与 `modeling.desktop` 不认领 `.solidcraft` 和归属 CAD 的 `.dxf`**；`%F` 传入多个文件时（如 `modeling`）按独立标签页全部打开。
- **安全与已知限制**：Firefox/WebKit frame 下盒内页面可代答 `picked`，嵌入方须把 `pick()` 返回路径当不可信盒内数据；`currentName` 控制字符与标题/筛选器 BiDi 覆盖字符（U+202E）未清洗；portal 引出的框会拿走另一程序窗口的键盘焦点。

## 上限与安全

| 项 | 上限 | 超过时 |
| --- | --- | --- |
| 桌面条目总数 / 单文件 / 子目录深度 / 文本字段 | 512 / 64 KiB / 3 层 / 256 字符 | 超数/超深/超大忽略并记日志一次；字段截断 |
| 图标文件 / 图标尺寸参数 | 512 KiB / 1–1024 px | 超大当无（`null`）；坏尺寸 `EINVAL` |
| 启动占位 / 网页载入 / `webAsk` 等待 | 30 s（程序自身载入期间暂停） / 30 s / 30 s | 占位隐藏；`webAsk` 报 `EACCES` |
| 页面自绘窗口（`web`/`files`/`tasks`/`notepad`/`picker`/`browser` 合计） | 16 | `EAGAIN` |
| 桌面网格项 / 视图单目录显示 / 监视目录数 | 256（或格数） / 10,000 / 32 | 收进“还有 N 项” / 仅显前 1 万（操作不限） / 需 F5 |
| 撞名试名 / 右下角同时任务卡 / 收起失败记录 / 撤销栈 / 一次打开 | 100 / 4 / 20 / 20 / 8 | `EEXIST` / 排队 / 丢最旧 / 丢最旧 / 截断 |
| 预览上限：文本 / SVG / 图片 / 记事本读 / 记事本存 | 256 KiB / 2 MiB / 5000 万像素或 64 MiB / 1 MiB / 8 MiB | 提示或转下载 / 拒存 |

盒内文字一律走 `textContent`/`title`/`aria-label`，图标仅作 `<img>` `data:` URL（SVG 不执行脚本；不用 frame 时嵌入页 CSP 须放行 `img-src data:`）；桌面启动器外观不可信（可仿任意名字与图标），执行的永远是盒内 `.desktop` 内容。

## 数字

**按需模块下载体积快照**（核心脚本见 [status.md](status.md)“性能与下载体积”，显示基础模块见 [display.md](display.md)“数字”，浏览器与应用窗口见 [browser.md](browser.md)；原始字节 / `gzip -9`）：

| 模块 | 体积快照 | 载入时机 / 约束与出处 |
| --- | --- | --- |
| `desktop.js` | ~28.0 KB gz（12-08 `dist` 28,032 B；测构建 28,367 B） | `attach({ desktop })` 首屏；单测硬上限 **`DESKTOP_GZ = 28,450 B`**（`shell-files.test.ts`） |
| `desktop.files.js` | ~32.5 KB gz（11-30 测构建 32,508 B） | 桌面画出后空闲预载（至多 2 s）或首次文件操作/文件窗口/选择框 |
| `desktop.tasks.js` | 12,936 B / 5,433 B gz（11-29） | 首次开任务管理器或首次盒子上限提示 |
| `desktop.notepad.js` | 13,895 B / 5,809 B gz（11-29；加选择框后 6,868 B gz，11-30） | 首次开记事本 |
| `desktop.browser.js` | 4,097 B gz（“标签页进标题栏”，基线 `00e8384`；此前 12-04 第 3 段 9,448 B / 3,662 B gz，[browser.md](browser.md)） | 首次开浏览器 |
| `browser.host.js` | 53,437 B / 17,616 B gz（12-04 第 3 段，[browser.md](browser.md)） | 首次开浏览器、自动化或应用窗口 |
| `webwin.js` | 9,929 B / 4,220 B gz（12-04，[browser.md](browser.md)） | 首次开网页窗口或应用窗口 |

- **打包瘦身经验**（11-29 实测，踩过的坑）：① gzip 会自动去重相近片段，合并重复代码往往只省几字节，瘦身须按 **gzip 边际增量**排序（11-29 测 `desktop.js` 边际占比：`desktop.ts` 6.5、`view.ts` 6.2、`shell.ts` 5.0、`icons.ts` 1.8、`words.ts` 1.5、`ops.ts` 1.3、`open.ts` 1.1 KB）；② esbuild 不 tree-shake 模块顶层函数调用，须标 `/* @__NO_SIDE_EFFECTS__ */` 且实参不能含带插值模板串；③ 构建期压模板串 CSS 对 gzip 几乎无益（-0.17 KB 或反增 +0.1 KB），不采用。

**关键实测运行数据**：

| 项 | 数字 | 出处 / 条件 |
| --- | --- | --- |
| `attach()` 到桌面画出（2 图标） | Chromium 47–73 ms（frame 53–95 ms）；Firefox 51–98 ms；WebKit 299 / 487 ms | `99-display-desktop.mjs`，工作站 |
| Node 首次 `apps()`（7 程序，含复制 `/etc/skel/Desktop`） | 本机 14.6–18.8 ms；工作站集成道 6.6–21.2 ms | `desktop.test.ts`，Node |
| 250 项桌面首绘 / 全选拖 3 格 | 80–133 ms / 25–28 ms（6 项 5–6 ms） | 本机 4 核 Chromium |
| 双击 `foot` 到出窗 | Chromium 264–581 ms；Firefox 308–359 ms；WebKit 1.22–1.38 s（主要在 `foot` 自身启动） | 工作站回归 |
| 网页窗口 `launch()` 到首脚本 | 页面 Chromium 21–28 / Firefox 32–39 / WebKit 27–43 ms；frame 18–40 ms | 工作站 4 轮 |
| 10,000 项文件窗口开窗 / 滚到底 | 61–80 ms（DOM ≤ 40 行）；Chromium 40 帧均 16.7 ms（无 GPU WebKit ~100 ms/帧） | 本机 Chromium 158 / WebKit |
| Node 列目录（5,001 项本地目录 / 10,050 项前 1 万） | 17 ms（需逐项问存储 30–36 ms） / ~10 ms | 本机 4 核 Node |
| 1,000 项一次进回收站 | 页面 ~0.2 s、frame 0.15–0.33 s（逐项 2 调用，故不加内核批量接口） | 本机 Chromium 158 |
| 10 万项文件夹属性计数 | ~0.25 s，主线程帧 ≤ 17 ms | 本机 Chromium |
| 查挂载（10 万项内存树 / 250 目录句柄树） | 按挂载表 0.1 ms / 0.0–0.2 ms（0 Restart）；读树 13–36 ms / 超 64 次 Restart `EIO` | 本机 4 核 Node |
| 51 进程任务管理器单次 `tasks` 采样 | 中位 0.13 ms（30 次） | Node 集成测试 |
| 1 MiB（16,600 行）记事本打开 / 末尾键入 / 查找 | ~190 ms / 18–24 ms（最慢 45 ms） / 60 ms | 本机 Chromium 153 |

## 演示站的桌面页

`demo/index.html` + `demo/desktop.ts`（构建产物 `demo/dist/computer.js`，避开与显示模块 `desktop.js` 重名）只用公开 API，开发者视图在 `/dev.html`。部署须发 `COOP: same-origin` + `COEP: require-corp`，`portal.sw.js` 放站点根。

- **持久化、离开保护与重置**：`/root` 挂 IndexedDB 卷 `h5box-desktop-home`（与开发者视图 `h5box-demo-root` 分离），多标签冲突退回内存并出顶条提示；`beforeunload` 同步查 `box.volumesPending`（[volumes.md](volumes.md)“页面的生命周期”）与标题以 `●` 开头的记事本拦截离开；有未落盘改动时每 2 s 查 `volumeStatus('/root')` 报配额/存储错。`#reset`（及 `?reset=1`）先弹窗确认（“清空”写一次性 `sessionStorage` 标记重载，绝不放 URL 防误触），删库前须拿到卷 Web Lock `h5box-volume:h5box-desktop-home`（等 3 s），拿不到说明他页占着不删。新主文件夹放欢迎文件并删开发视图的 `/root/README.txt`、`/root/demo.sh`。
- **盒内网页 DIP 探测**：演示页无 frame，`web.links` 首调时用隐藏 iframe 请求 `box.portalUrl(1)`（空端口仍回带 DIP 的 502 页）试探 `contentDocument` 是否不可达；仅 Chromium 放行浏览器/网页/应用窗口（控制台会留一条 502），Firefox/WebKit 拒绝并提示。
- **镜像与参数**：`demo/desktop.h5img` 装程序包全部程序（含 `NAMED_ONLY`）与全部 Python wheel（12-08 定；`apps-sc3l-dnd` 为 12,293 项 / 203.0 MB，加入 PhotoCraft 相对仅差它的 `apps-sc3n-cad` 净增 +17.10 MB / +16.31 MiB）。`boot()` 默认 `preload: 'desktop'`、`serial: true`；支持 `?lang=zh|en`、`#reset`、`?node=1`（页面模式 Node 无沙箱，须显式开启）、`?arm64=1|interp` 及网络参数（`demo/network.ts`）。
- **新桌面与“示例”**：新家目录从 `/etc/skel/Desktop` 得到启动器后，终端与 7 款办公创作程序以外的（图形栈演示）移进桌面上的“示例”（英文 `Examples`）文件夹；已有家目录不动。
- **AI 回放栏**（`demo/replay/`，按需载入 `replay.js`）：右侧栏把回放脚本（`scripts.ts`）用 `h5box/agent` 的工具在本页盒子里逐步真跑，画成 AI 对话（步骤折成行，点开看命令与输出），不接模型、不用密钥；“回放”只在栏底一行小字，用到的公开数据（`demo/replay-data/`，放前取到工作目录）的来源与许可也在栏底。要开办公程序的回放（脚本标 `gl`）先探 Worker 里的 WebGL 2，没有就置灰并说明原因、不放。每个调用至少占 `hold` 毫秒，节奏每次一样；标 `fails` 的是模型自己跑错又改的步，显示失败但接着放，其余步失败即停。每次放前关掉上次开的窗口、清空目录后写 `files` 与 `data`。预热时启动的程序按关闭按钮关掉而不是直接杀（“图像编辑”启动中被杀，下次会当作 GPU 崩溃退 CPU 并弹框）。首页在 `/opt/replay` 里做（家目录是卷，检查点盖不到）；`?replay=0` 不加载。
- **录制模式** `?record=<脚本 id>&lang=zh|en`：家目录在内存、不挂卷，桌面只留这段用到的程序，回放直接在桌面上做；栏宽 480、字号 ≥16 px、带 `show` 的步骤完成后展开输出；幕布后预热，出“就绪”，点击后题卡、回放、片尾；`<html data-replay>` 报阶段。`node scripts/record-replay.mjs --id gdp --lang zh` 以深色在 1920×1080 下录 H.264 与关键帧（需 `npm run build` 与 `demo/apps`）。
- **录模型轨迹**：加 `&agent` 预热后停在 `data-replay=agent`，由 `scripts/record-agent.mjs` 驱动——走 OpenAI 兼容 Chat Completions（`--base-url --model --key-file`，密钥只从文件读、只进请求头，打印与落盘前都剔除），工具是本页的 `h5box/agent` 工具（不含检查点），每个调用要求带 `title`；每轮的话、推理、调用、真实输出与耗时写进轨迹 JSON。`scripts/trail-to-replay.mjs --id gdp` 把 `demo/replay/trails/` 下中英两份轨迹按 `<id>.edit.json` 的整理（去掉无信息的调用须写理由、润色与标题不得引入新数字、hold、展开、`bind` 把模型从输出读到再写进参数的进程号换成回放时从同一步输出取）生成 `trails/<id>.ts`，并列出每处整理（含目录换成 `{{dir}}` 的调用）；不加步骤、不改参数与输出，去掉跑失败的调用、给没说话的轮加话、未知或错位的整理项都抛错。单测核对入库的 `trails/<id>.ts` 与重新生成的逐字相同。端到端逐条核对回放的成败与输出同轨迹一致（只去掉时刻、进程号、`ls` 的块数与链接数）。

### 启动时的请求

11-30，本机 4 核 Chromium 158，在 `scripts/serve.mjs` 前加人为延迟层、每请求晚答 D ms（不限带宽）；改前（`b7a8323`）与改后（`attach()` 并行、页面预取镜像头、`boot({ preload: 'desktop' })`、`DESKTOP_FIRST` 启动文件置首；演示站未传 `rootfsSha256`，不含头进缓存）交替各跑两轮，每轮每格 5 遍取中位数，往返数 ＝ `(D=100 − D=0) / 100`（含页面本身；A 为 `boot()` 完成，B 为首条 `box.exec('echo hi')` 完成）。嵌入方通用预载写法见 [embedding.md](embedding.md)“显示的预载”。

| 场景 | D=0 ms | D=50 ms | D=100 ms | 往返数 |
| --- | --- | --- | --- | --- |
| 桌面页到 `ready`，冷，改前 | 244–265 | 702–732 | 1219–1231 | 9.7–9.8 |
| 同上，改后 | 227–243 | 364–369 | 511–516 | 2.7–2.8 |
| 桌面页到 `ready`，热，改前 | 179–194 | 597–643 | 1063–1065 | 8.7–8.9 |
| 同上，改后 | 162–179 | 295–312 | 462–463 | 2.8–3.0 |
| 纯 `boot()`（A），冷，改前 | 111–112 | 303–305 | 503–514 | 3.9–4.0 |
| 同上，改后 | 115–116 | 258–259 | 408–417 | 2.9–3.0 |
| A，热，改前 | 96–101 | 276–281 | 475–484 | 3.7–3.9 |
| 同上，改后 | 84–88 | 228–231 | 376–382 | 2.9 |
| 首条命令（B），冷，改前 | 169–175 | 408–411 | 668–680 | 5.0 |
| 同上，改后 | 171–180 | 367–368 | 562–575 | 3.8–4.0 |
| B，热，改前 | 152–157 | 325–330 | 522–535 | 3.7–3.8 |
| 同上，改后 | 135–136 | 272–276 | 421–448 | 2.9–3.1 |

- **请求数与 `<head>` 两种写法对比**：冷启请求由 13 → 11 个（1,515,807 → 1,341,329 B，`DESKTOP_FIRST` 把 `/usr/share/applications` 与 `/usr/share/icons/hicolor` 两段共 177,974 B［132,631 + 45,343 B］并入首读），热启 11 个不变；D=0 未变差（纯 `boot()` 冷 A 另测 3×15 遍交替：110/113/114 → 108/114/110 ms）。`<head>` 写三行脚本（`screen.js`/`shell.js`/`desktop.js`）在 D=100 ms 冷启实测（各两组 5 遍中位数）：`<link rel="modulepreload">` **499 / 512 ms**、`<script type="module" async src>` **496 / 523 ms**（两种写法一样快）、都不写 **539 / 582 ms**（HTTP/1.1 下一轮并发超 6 连接多等一轮）。选用模块脚本而非 `modulepreload` 是因为 WebKit 26.6 实测预载失败会被后续所有重载复用、重载救不回（[testing.md](testing.md)）。
- **剩余 3 往返拆解与边界**：当前链为 ① 页面 → ② `computer.js` 与 `<head>` 三个模块脚本 → ③ `kernel.worker.js`、`process.worker.js`、`display.js`、`display.worker.js` 与镜像头（均在 `boot()` 内发出）。推断（未量）：给 `process.worker.js`、`display.js` 与镜像头加 `<link rel="preload" as="fetch" crossorigin>` 可与 `computer.js` 同发压至 2 往返，但 **`kernel.worker.js` 是 Worker 脚本无预取办法**；Firefox/WebKit 往返数未量。
- **12-08 镜像装全后变化与回环实测**：镜像索引增至 228,829 B，`DESKTOP_FIRST` 超出首次读 53,878 B，冷启动内核多发 1 次镜像请求（未重测总往返数）。11-29 不压缩回环冷启实测：Chromium ~0.6 s、Firefox ~1.0 s，下载 1.39 MB（`kernel.worker.js` 0.49、镜像头与索引等 0.43、`display.js` 0.13、`computer.js` 0.11 MB）；热启 0.5–0.6 s（几乎全 304，Firefox 0.26 MB）。首开 WordCraft 按需再取 ~36 MB（窗口先出、内容随后，回环 2.2 s）、foot ~2 MB（块进 Cache API 后续不再下）；`computer.js` 110,676 B（40,305 B gz），远小于开发者视图 `main.js`（455,931 B，含 xterm 与面板）。

## 测试

- Playwright Firefox 进不去跨源 frame，桌面/网页窗口/文件窗口/任务管理器/记事本/选择框的 frame 步骤对 Firefox 仅核对像素与 API，跳过 DOM 与输入；WebKit 跨源 frame 可进入且 `ShadowRoot.elementFromPoint`（内部拖动找落点用）可用。
- WebKit 26.6 不允许给页面合成的 `DataTransfer` 设 `dropEffect`（读回恒 `none`）；无头 Chromium CDP 拖放不支持非 ASCII 文件名；Firefox/WebKit 无法经 Playwright 造真实系统文件夹拖放。
- 未自动覆盖、需人测项：真实系统文件管理器跨窗口拖放（含文件夹与大文件）、触摸拖动、真机 Safari、读屏器实际朗读、隐藏页时钟停表、浏览器内 OPFS 配额满保存失败、`prefers-reduced-motion`、无服务器网页窗口错误页与 30 s 加载超时。

## 分步与以后

- **待定的产品取舍**：① 新版本内置程序是否给老用户已有家目录卷自动补桌面图标（需额外记录已发清单）；② `agent apps` 只列 `Application` 而桌面启动器列全部 `Link`（含外部打不开的）是否统一；③ 非 frame 模式下网页窗口 `web.links` 授权形态。
- **刻意不做 / 已撤回**：外部网址程序、应用包层（`Package`/`window.h5box`/`mkrootfs --package`，v0.7 删）、`Alt` 窗口切换面板、桌面“自动排列”开关、关闭内置文件管理器选项、每挂载 `.Trash-$uid`、任务管理器全局快捷键。
- **未做能力**：触摸与手机布局；网页窗口输入注入、标题随 `document.title` 同步、站点图标；启动器搜索（`Keywords`）与分类、条目 `Actions`、通知区、任务栏右键关闭、多桌面、DPR 变化重取图标、`Terminal=true` 自选终端；文件窗口缩略图/侧栏目录树/子目录搜索/压缩解压/打开方式/标签页/只读目录置灰写操作/回收站跨挂载与重做/属性改权改名；任务管理器性能曲线/进程树；记事本替换/多标签/编码切换/跟随改名/无 `createWritable` 的 OPFS 保存；选择框缩略图/按筛选改扩展名；控制面与盒内页面分源。
