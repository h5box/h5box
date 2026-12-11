# 显示：box 里的图形程序

> 现状：内核 Worker（Node 下宿主进程）内置 TypeScript 写的 Wayland 子集合成器，支持无头与页面（`attach` / `frame`）、软绘（`wl_shm`）与 GPU（GLES / WebGPU，见 [gui.md](gui.md)、[webgpu.md](webgpu.md)）、D-Bus 会话总线与 FileChooser portal、输入法、剪贴板、拖放、指针锁/全屏/常亮，以及用户与 agent 的输入仲裁。桌面模式、应用登记、文件/网页/记事本/任务管理器/选择框窗口见 [desktop.md](desktop.md)，盒内浏览器与 DOM 截屏见 [browser.md](browser.md)，给模型的桌面工具见 [agent.md](agent.md)。

## 用法

公共接口与类型见 [src/api/display.ts](../src/api/display.ts)（`BoxDisplay` 导出自 `h5box` 与 `h5box/node`，`AttachOptions` 仅 `h5box`）。易踩的契约：

- **启用与环境**：未 `enable()` 前其余方法均报 `ENODEV`（不建套接字、不设变量、`display.js` 未加载）；重复 `enable()` 若选项不同报 `EBUSY`。启用后 `box.env` 写入 `XDG_RUNTIME_DIR`、`WAYLAND_DISPLAY`、`DBUS_SESSION_BUS_ADDRESS`，但**只影响此后由嵌入方启动的进程**，已有 shell 需自行 `export`。桌面语言的 `LANG` 放在 `info().lang`（仅 `launch()` 使用），不在 `box.env` 里。精简 box 所有异步方法均报 `EOPNOTSUPP`（订阅方法什么也收不到）；Node 宿主仅 `attach`/`detach` 及需页面/桌面的方法报 `EOPNOTSUPP`。
- **坐标口径**：嵌入方 API（`windows()`、`screenshot()`、`capture()`、`input()`、`update()`）一律用**输出像素**（逻辑单位 × `scale` 四舍五入）；客户端协议侧用逻辑单位（页面上 1 单位 = 1 CSS 像素），输出逻辑尺寸为像素除以 `scale` 向下取整。
- **截图与合成**：Wayland 窗口在内核线程直接从客户内存（或 GPU 留存帧）合成，不含外壳窗口框与面板；`attach()` 页面时，可见的 `web` 与 `browser` 窗口经页面侧 DOM 截屏（`portal.capture.js` / SnapDOM）按 z-order 合成进输出 PNG（整屏与 `region` 区域截图里，`browser` 窗口有框时带上标题栏标签页、窗口自身 `fullscreen` 无框时不带，单窗截不含框，详见 [browser.md](browser.md)）。`files`/`tasks`/`notepad`/`picker`（及无头或抓取失败时）呈占位色 `#3c4452`，单截报 `EOPNOTSUPP`。
- **`input()` 的 `sync` 与 `source: 'agent'` 文本坑**：`sync: true` 向聚焦（无则指针下）客户发 `xdg_wm_base.ping`，等 `pong` 后再等窗口表面提交一次（上限 `SYNC_MS = 500 ms`，超时不报错、未回 `pong` 时记日志）；若本批经输入法提交了 `text`，则等**两次**提交——因为 craft-libs（`ime.rs` 的 `GUARD_FRAMES`）在输入法提交后的下一帧会吞掉回车/Esc/退格/Delete/空格。为避开此吞键与额外等待，**`source: 'agent'` 且聚焦在程序窗口上的纯可见 ASCII `text` 会绕开输入法，改按键表逐键按**（并照 CapsLock 锁定态自动翻转 Shift）；无 `source` 的嵌入方 `text` 与用户输入不变。
- **批处理与订阅**：`input()` 有任一条非法则整批 `EINVAL`；`drop` 按序串行执行，同批后续事件不等它。`onWindows` 订阅时不先回调；`onOperator` 订阅时，仅在当前状态（`[who, pointer, holding]`）与上次向页面/订阅者告知的不同（含首次未通知、`attach()` 重置后，或退订期间状态已变）时立即回调一次，其余等状态变化。
- **缓冲与帧回调语义**：`commit` 不拷贝像素；换缓冲时若画师仍在读则延迟发 `wl_buffer.release`；客户销毁正在显示的缓冲时保留一份像素（客户断开时不留）；读不到缓冲（文件截短或无映射）按 `wl_shm.error.invalid_fd` 断开该客户。无头时按 `frameRate`（默认 10 Hz）定时批量回 `wl_surface.frame`（无挂起不建定时器），防后台动画空转；`wl_display.sync` 立即回。按钮按下触发隐式抓取（移出表面仍发相对该表面局部坐标的 `motion`，可落在表面外或为负，直至全部按钮松开）；键与按钮严格成对（重复按或未按而松静默忽略，防锁定修饰键错乱）。

## 窗口管理

无头与页面共用 `src/display/display.ts`，无外壳时仅从 `(0, 0)` 按 32 单位错开 8 个一轮。页面有外壳时：

- **新窗口自动最大化与层叠**：按含框尺寸对比工作区（输出减面板），放不下或面积 ≥ 80%（`BIG_SHARE`，同 GNOME auto-maximize）时首帧即最大化，还原尺寸取工作区 3/4（不超原尺寸并夹在 min/max 内）；不可缩放或最小尺寸超工作区的放工作区左上角不最大化；首帧前客户自请最大化/全屏的尊重客户。层叠从 `ShellMetrics.left` 起，绕回时错开半格（16 单位）避免正好盖住旧窗；页面自绘窗口不自动最大化。输出缩小时已有窗口不重排，仅挪回可见区（标题栏不出顶、至少 32 单位在输出内）。
- **状态双缓冲与最小化**：客户窗口的缩放、最大化、全屏、贴边均为双缓冲——客户确认 `configure` 并 `commit` 后，`windows()` 的状态、大小及同给的位置才生效；交互缩放期间等客户确认上一个 `configure` 才发下一个，防慢客户积压。最小化纯属合成器状态（xdg-shell v1 无此状态，客户不知情）。
- **贴边与拖离还原**：支持 `tiled-left`、`tiled-right`（工作区左右半，奇数宽多 1 单位给右）与顶边最大化；交互移动松开时距边 ≤ `SNAP = 8` 单位触发（角上左右优先，原地点击不触发），仅有外壳时生效。贴边时同最大化无边框不可拖边缩放；仅 `xdg_wm_base` ≥ v2 收到 `tiled_*` 状态位。不可缩放（最小与最大尺寸相同）或选择框不贴左右也不拖顶最大化、均不预览；仅 `min`/`max` 宽不满足半屏（最小宽大于左半或最大宽小于右半）时不贴左右（无左右预览），拖到顶边仍预览并最大化。`update()` 设贴边共用可缩放与宽度判断（无头时仍允许 `update()` 设贴边），贴不上报 `EOPNOTSUPP`。拖离贴边/最大化窗口需移动超 8 单位才还原并按按下时的横向比例与距顶距离落到指针下（客户窗口双缓冲，提交前留在原处）。双击标题栏：贴边→最大化→正常（不回贴边）。外壳预览见 [desktop.md](desktop.md)“贴边与显示桌面”。
- **服务端装饰默认开（偏离规范的取舍）**：客户不用 `zxdg_decoration_manager_v1` 时仍默认由外壳画框（`decorated: true`），因为简单测试程序不自绘框也不协商；自绘框且不协商的程序会出现双层框。建过装饰对象再销毁会回到客户端自绘（`CLIENT_SIDE`）；toplevel 先于装饰对象销毁时装饰对象变空壳（宽松处理，不报 `orphaned`）。
- **窗口框命中**：合成器与外壳共享 `ShellMetrics`（30/5/36 CSS px）和 `screen.ts` 的 `framePart()`（距角 16 单位算双边）；框上指针不归任何客户。
- **页面自绘窗口**：与客户窗口同栈，共 6 种 `kind`（`web`、`files`、`tasks`、`notepad`、`picker`、`browser`），合计上限 `MAX_PAGE_WINDOWS = 16`（超限 `EAGAIN`）。移动/缩放/状态立即生效；获焦点时清客户焦点（`setFocus(null)`）。模态窗（如 `picker`）随宿主同最小化/还原、宿主销毁时一并关闭，点击被挡宿主改为抬起模态窗并闪烁标题栏。

## 子表面与光标

- **嵌套上限**：子表面链至多 `MAX_SUBSURFACE_DEPTH = 64` 层（含自底向上拼接，防递归栈溢出，内核审查 K12），超限按 `no_memory` 断开。
- **光标策略与 CSP**：`wp_cursor_shape_v1` 34 个形状名直接映射 CSS `cursor`（高分屏不糊）。客户自绘光标（`wl_pointer.set_cursor`）边长 > `MAX_CURSOR = 256` 放弃回退默认（Chromium/Firefox 实际限约 128 CSS px，256 对应 2×）；以内经直通 RGBA 编成 PNG `data:` URL 设 `image-set(url(data:…) <scale>x) x y, default`（实测编码耗时：24×24 为 0.02–0.5 ms，256×256 为 Chromium 0.2 ms / Firefox 0.1 ms / WebKit 1.4–2.8 ms）——不选 DOM 软件光标是因为每次指针移动须主线程挪动元素且比系统光标晚一帧。因此 `framePolicy` 必须放行 `img-src 'self' data:`；不用 frame 时若嵌入页 CSP 拦截 `data:`，自绘光标回退 `default`（形状光标不受影响）。
- **`serial` 校验**：只认当前指针所在客户且 `serial` 不早于最后一次 `enter`（同 Weston，foot 会用按钮事件 `serial` 设形状）。
- **未核对项**：无头浏览器截屏不含系统光标，自动化测试仅读计算样式 `cursor`；Firefox 跨源 frame 下因 Playwright 不送指针事件未核对光标；各浏览器对大光标尺寸的实际硬上限未实测。

## 弹出窗口

- **归属与遮挡限制**：`xdg_popup` 画在父链末端窗口元素里，不进 `windows()`、无窗口框；**不 grab 的弹出（如工具提示）若属于下层窗口，会被上层窗口盖住**（未建独立弹出层）。
- **`grab` 与 `serial`**：`serial` 须等于合成器发给该客户的最后一次按下（键/按钮）且窗口有键盘，否则立即 `popup_done`；点在客户外逐级收起并吞掉该次按下及松开。第 3 版的 `set_parent_size`、`set_parent_configure` 接受不用（父窗尺寸由合成器 `configure` 定）。
- **SDL3 坑**：SDL3 3.4.20 的 `SDL_CreatePopupWindow` 不调 `grab`（点外关闭需程序自做），且等父窗帧回调后才映射弹出（无头下最多晚 `1/frameRate` 秒），首帧需在 `SDL_EVENT_WINDOW_EXPOSED` 重画。

## 分数缩放

缩放限 1–4 间的 1/120 步进（`wp_fractional_scale_v1` 单位，误差 `1e-6` 内合法，其余 `EINVAL`）；`attach()` 默认取 `devicePixelRatio` 折成 1/120 并跟随变化。

- **`wl_output.scale` 取四舍五入的取舍**：不支持分数缩放的客户收到四舍五入整数（1.25 → 1，1.5/1.75 → 2），而非多数桌面合成器的向上取整。原型实测 1.25× 下 1× 放大字边陡度 80.5、2× 缩小 128.8（逐像素 133.6），但 2× 需画/传/转 3.9 倍像素，权衡后取四舍五入。
- **页面逐像素窍门**：分数缩放下按 CSS 像素摆 canvas（即便加 `image-rendering: pixelated`），边缘仍会被浏览器重采样（工作站三家浏览器 1.25/1.5/1.75/2 × 7 种位置共 84 组，直接放仅 32 组逐像素、加 `pixelated` 仅 48 组）。改为把 canvas 的 CSS 盒设为设备像素尺寸、先 `translate` 到设备像素取整位置再 `scale(1/k)` 后，84/84 全部逐像素。容器自身落在非整数设备像素上时浏览器仍会重采样；窗口框与面板保持 CSS 像素。
- **坐标取整与测试限制**：`update()`/`windows()` 用输出像素，非整单位时取最近单位（如 1.5× 下给 760 → 507 单位 → 报 761）。Playwright `deviceScaleFactor` 不改跨源 iframe 的 DPR（Chromium 独立进程仍为 1），测 frame 分数缩放须带 `--force-device-scale-factor` 启动；Playwright Firefox 在嵌入页中 `devicePixelRatio` 恒为 1（单页原型正常，未查因），故 Firefox 分数缩放未端到端核对。

## 页面上的屏幕

- **线程与防堆积约束**：合成器留在内核 Worker；画师 Worker（`display.worker.js`）**永不阻塞**（阻塞 Worker 在 Chromium/WebKit 下不出帧，见 [gui.md](gui.md)）。每表面至多一帧在画，画师忙时新 `commit` 只标脏、画完取最新帧，不排队；整块上传不按 damage。页面不可见时帧回调退回 `frameRate` 定时器。DOM 放进 open shadow root，样式走 `adoptedStyleSheets`（`<style>` 会被 frame 的 `default-src 'self'` 拦截，三家实测）。
- **Firefox `messageerror` 拷贝退路**：Firefox 155 在 detach/reattach 后偶发画师读不出带 SAB 的绘制消息（工作站 15 轮里 5 轮）。画师回报 `unreadable` 后合成器重发该帧并将该页面永久切为拷贝发送（1280×800 每帧内核多拷 0.3–0.8 ms），换不丢帧。
- **键鼠与快捷键限制**：触摸按单指主指针处理；滚轮按 `deltaMode`（100 px / 3 行 / 1 页）攒满整格发，无平滑滚动。元素有焦点时已知键均 `preventDefault`，但浏览器保留快捷键（Chromium/Firefox 的 Ctrl+W/N/T/Tab、Linux Ctrl+Q、F11；Safari 的 Cmd+W/N/T/Q）及系统快捷键拦不住（无头测试不执行它们，依浏览器文档）。屏幕失焦松开按住的键与按钮，不动 CapsLock/NumLock 锁定态。
- **frame 模式约束与安全**：
  - 移动已有 iframe 会重载销毁 box，依赖 `Element.moveBefore()`（Chromium 153、Firefox 155 支持；Linux WebKit 26.6 无）。无 `moveBefore` 的浏览器必须 `boot({ frame: { url, parent } })` 预先把 iframe 放进容器，否则 `attach()` 报 `EOPNOTSUPP`。
  - canvas 必须在 frame 文档内建（Firefox 禁止 `OffscreenCanvas`/`ImageBitmap` 跨源进出隔离文档）。
  - iframe `sandbox` 默认 `allow-scripts allow-same-origin allow-downloads allow-forms`（`framePolicy` 加 `form-action 'self'`），`allow` 默认仅 `cross-origin-isolated`；其余能力经 `FrameOptions.allow` 按需开（见 [architecture.md](architecture.md)“隔离的源”）。
  - **点击劫持与画面仿冒安全边界**：能覆盖 frame 诱骗点击的是嵌入页本身（即 box 主人）；真正要防的是第三方站点嵌入 `frame.html`（会在 frame 源上起自己的 box 并触碰该源存储）以及第三方站点嵌入嵌入页——前者须由部署方给 `frame.html` 加 `Content-Security-Policy: frame-ancestors <嵌入方源>`（项目静态服务器未加），后者由嵌入页自身配 `frame-ancestors` / `X-Frame-Options` 并经 `frame-src` 放行 frame 源。盒内程序画的像素不可信，可伪造登录框等任意界面，嵌入方应在视觉上让人辨认这是盒内画面。

## 默认外壳

默认加载 `shell.js`（`shell: false` 不下载）；桌面模式（`desktop.js`）详述见 [desktop.md](desktop.md)。

- 窗口框随同一条 `layout` 消息同任务更新，拖动时不与 canvas 错位；按钮全部走公开 `update()`/`close()`。点面板上当前有键盘窗口（不含其上模态窗）的按钮会最小化它（同 Windows）。
- **展台模式**：仅有一窗全屏，或顶层聚焦窗全屏时隐藏面板。
- **标题栏插槽 `Shell.title(id, el)`**：用于桌面浏览器标签栏（[browser.md](browser.md)）；窗口按钮前恒留 40 px 可拖区，被模态窗挡住时整体 `inert`。
- **键盘与无障碍**：默认外壳的窗口框与面板按钮是真实 `<button>`；焦点在屏幕上时 `Tab` 归盒内程序，键盘到外壳按钮须从屏幕之后按 `Shift+Tab` 反向或从页面别处切入。
- **自绘外壳限制（`shell: false`）**：屏幕自成层叠上下文，外部 DOM 无法把窗口框交错插在窗口之间，且合成器不做框命中。

## 输入的来源与仲裁

用户页面输入与带 `{ source: 'agent' }` 的 `input()`/`update()`/`close()` 共用一个 seat（`src/display/arbiter.ts`，无页面或无 `source` 调用不仲裁；桌面工具见 [agent.md](agent.md)“桌面工具”）。

- **为什么不给 agent 单独 seat**：SDL3 3.4 虽认多 seat 但键鼠焦点全局唯一（后到 `enter` 抢焦点）；LVGL 仅单 `struct seat`；多 seat 还须拆剪贴板/输入法/grab（导致 agent 复制的内容用户粘不到），浏览器也只画一个系统光标。
- **规则与取舍**：
  1. 用户按住键/按钮或处于安静期（默认 `quietMs = 2000 ms`）内，agent 的 `input`/`update`/`close` 整批拒为 `EBUSY`（触发安静期的页面输入含指针、按钮、滚轮、键、输入法文字，以及拖放到屏幕上与粘贴；**指针离开屏幕不算**；剪贴板与启动程序不仲裁）。
  2. agent 按住键/按钮时用户操作：先逆序替 agent 松开再执行用户输入，agent **下一次调用**拒一次 `ECANCELED`（不猜单次动作的边界，工具侧见拒即停）。
  3. agent 移过指针后，用户后续未带坐标的按钮/滚轮由合成器补回用户上次指针位置。
  4. 调用带的 `output` 与当前输出不符即 `ESTALE`；判定顺序：`ECANCELED` → `EBUSY` → `ESTALE`。
  5. 外壳/桌面自有控件（按钮、菜单、图标）在 shadow root 捕获阶段向合成器发空用户批次以触发安静期与松开（仅移动焦点或指针划过不算）。
- **跨通道顺序不保证（Firefox 坑）**：用户输入走屏幕 MessagePort，agent 走内核 Worker 消息，浏览器不保序。工作站实测 Firefox 155 发端口消息后紧接 Worker 往返，首次往返 300 次有 298–300 次未到、两次后仍有 69–112 次（Chromium 0–1 次）。仲裁以到达合成器先后为准；测试须先等 `operator()` 反映用户输入。

### agent 起的新窗口

用户操作中（`operator().who === 'user'`），agent 起的程序（`launch(..., { source: 'agent' })` 或 `started(pid, { source: 'agent' })`）映射新窗口时**插在有键盘窗口的正下方且不拿键盘**（无聚焦窗则置顶但仍不拿键盘）。`started()` 须在拿到 PID 后抢先调用（远程模式下也在页面侧调用，不隔一次网络往返，早于窗口映射）；归属按内核进程组（`limits.ts` 组，`WeakSet` 跟踪）而非进程树（防父进程先退断链），排除当前有键盘客户自己新开的顶层窗口（如对话框/新窗，区别于不走 `map()` 的 `xdg_popup`）与有控制终端的进程。

- **已知缺口（内核审查 K24）**：归属仅查 `p.ctty !== null`（`src/kernel/display.ts`），agent 起的程序自调 `setsid()` 打开 pty 从端即可绕过限制抢焦点（盒内暂不设防）。`xdg_activation_v1` 不做。

## 操作提示

`agent-mark.ts` 在首条 `operator.who === 'agent'` 时才在屏幕 shadow root 内创建（`z-index: 3` 盖在窗口/面板/菜单上，`pointer-events: none`），显示橙色指针圈与提示条；空闲期满（默认 `idleMs = 5000 ms`）或用户操作立即隐藏。文字默认按 `navigator.language` 选中文或英文，可通过 `attach(..., { agent: { notice } })` 自定义或 `false` 关掉；`shell: false` 与 frame 模式照常工作。（合入仲裁与操作提示时按需脚本增量：`display.js` +6,871 B / +2,393 B gzip、`screen.js` +2,514 B / +887 B gzip；当前完整模块体积见下文“数字”。）

## 剪贴板

- **双协议共享与信任边界**：`wl_data_device`（仅聚焦客户可 `set_selection`，切焦点收 offer）与 `ext_data_control_v1`（无焦点亦可读写，供 `wl-copy`/`wl-paste`、`arboard` 用，忽略主选区）共用同一选区，数据由源进程持有、退出即清空。**选区的信任边界是整个盒子**：粘贴进盒的文本可被盒内任何能连 Wayland 的程序经 `ext_data_control_v1` 读走。
- **盒里 → 系统**：仅聚焦进程（data-control 另连时按内核 PID 核对与聚焦客户同进程）设文本选区，且屏幕有键盘焦点 + 浏览器瞬时手势有效（`navigator.userActivation.isActive`）时写入系统剪贴板——浏览器 `userActivation` 按整页计算，必须叠加屏幕焦点检查以防用户在嵌入页输入框打字时盒内程序改写系统剪贴板（屏幕有焦点时，当前程序在用户按任意键后的手势时限内可改写，同普通网页）。先 `document.execCommand('copy')`（在同步 `copy` 事件写文本），失败回退 `navigator.clipboard.writeText`——依据三家实测：无头 Chromium 页面拒 `writeText`、frame 缺 `allow: ['clipboard-write']` 也拒，而 `execCommand` 无需权限；但 WebKit 下 `execCommand` 手势时限约 300 ms–2 s 短于 `writeText` 的 2 s（Chromium/Firefox 2 s 内成、6 s 败）。**盒内图片不写回系统剪贴板**（仅盒内与 `readClipboard(type)` 可用）：写系统图片须用 `navigator.clipboard.write` + `ClipboardItem`、Chromium 的 frame 须放宽 `allow: ['clipboard-write']` 且须在手势时限内读完整图，且无头 Firefox/WebKit 读不回图片。
- **系统 → 盒里（免权限技巧与坑）**：按粘贴键（Ctrl/Cmd+V 含 Shift、Shift+Insert）时不 `preventDefault`，并将无 textarea 的屏幕元素临时置 `contentEditable = 'true'` 再于送键前去掉——因为 Firefox 155 对不可编辑焦点仅 Ctrl+V 发 `paste`，Ctrl+Shift+V 与 Shift+Insert 不发（foot 用这两个），而改用隐藏 textarea 会令屏幕失焦松开按键。系统文本与上次所见/所写相同时不覆写盒内选区（保护未能进系统的盒内复制）。图片每次视为新选区，超 64 MiB 拒供并记日志；粘贴含图又含字时文本类型在前。Chromium 粘贴图片会重编码 PNG；无头 Firefox/WebKit 剪贴板经粘贴给不出图片，图片路径仅用合成 `paste` 测过。
- **管道与上限**：文本读限 16 MiB、指定类型 64 MiB，读写超时 5 s（`ETIMEDOUT`），`writeClipboard` 限 1–64 个类型，Blob 按 1 MiB 流式写管道。

## 拖放

支持盒外拖入与盒内外壳（桌面图标、文件窗口）拖入程序窗口；外壳内部与文件窗口操作见 [desktop.md](desktop.md)“文件窗口”。**不做**：盒内程序往外拖、程序间 `start_drag`（立即 `cancelled`）、移动语义（仅 COPY）。

| 落点 | 盒外文件/文件夹 | 盒外文字 | 盒内外壳文件/文件夹 |
| --- | --- | --- | --- |
| 程序窗口 | Wayland 拖放，只读 Blob 挂 `/run/user/0/drop/<N>` | Wayland 拖放（五种文本类型） | Wayland 拖放，直接给盒内真实路径 `file://` URI（不复制不挂载） |
| 记事本 | 不收 | 不收 | 单个文本文件直接打开 |
| 程序启动器（桌面图标/快捷方式/菜单） | 桌面图标与文件窗口快捷方式当作**普通文件复制**进对应目录（不启动程序）；菜单不收 | 不收 | 经 `display.launch` 的 `files` 用该程序打开（`%f`/`%F`/`%u`/`%U`，忽略 `MimeType`） |
| 文件窗口/桌面目录 | 外壳直接写入可读写普通文件 | 不收 | 外壳内部移动/复制/摆位置 |
| 任务栏窗口按钮 / 启动器按钮 | 不收，窗口按钮悬停 500 ms 抬窗 | 同左 | 不收，悬停 500 ms 抬窗 / 展开启动器菜单 |
| 窗口框与空处 | 不收（均 `preventDefault` 防浏览器打开文件） | 不收 | 不收 |

- **盒外 vs 盒内 `receive` 时序坑**：盒外拖入在 `drop` 前浏览器不给文件名，提前 `receive` 只给立即关闭的空管道；盒内外壳拖动常态下每次进入 Wayland 区域的首条 `drag`（带 `shell: true`）即附路径供 `drop` 前 `receive`，但若首条 `drag` 因嵌入方 `input()` 拖入或外文件挂载进行中被丢弃，后续不重带、`drop` 前同样为空——SDL、foot 与带 `winit-0.30-wayland-dnd.patch` 的 Craft/winit 程序（见 [toolchain-rust.md](toolchain-rust.md)）在 `drop` 后重读不受影响，未打补丁且只在 `enter` 读一次的 winit 程序放下后不会打开。
- **文件挂载与限制**：盒外拖入挂只读 `blobfs` 于 `/run/user/0/drop/<N>`（按需 1 MiB 分块读、缓存 16 块，不计 `fsBytes`，无大小上限，留最近 `KEEP = 16` 次、占用中不卸载；单次限 `MAX_DROP = 4096` 项，同名页面侧改 `名 (2)`）。若 `/run/user/0/drop` 落在需授予（`writable: 'granted'`）的挂载下则拒收。盒内应用窗口（[browser.md](browser.md)）另挂 `/run/user/0/drop/app-<N>`（单次限 256 项，留 16 次）。
- **协议、并发与浏览器限制**：`drop: false` 仅禁盒外拖入、不影响盒内外壳拖动。`drop` 事件中须同步读取 `dataTransfer.files` 与 `webkitGetAsEntry()`（事件后失效）。嵌入方 `input()` 拖入进行中时忽略页面拖动/放下（记日志拒收）；页面放下的文件仍在挂载进盒时，嵌入方下一次 `input()` 拖入排队等其完成。文件与文字同拖只给 `text/uri-list`——SDL3 3.4.20 同见两者会误把 URI 当文字读而丢文件；SDL3 在 `drop` 后只等 14 ms 读 URI（故合成器发 `drop` 前完成挂载并同任务写管道），且按行把拖入文本拆成多个 `SDL_EVENT_DROP_TEXT`。`input()` 的 `drop` 须等 `accept` 与 `set_actions` 都到（v2 只等 `accept`）或 1 s 超时（只等一个时负载下 300 次曾误拒 40 次；拒绝客户立即 `leave` 不等 1 s）。`dropEffect` 须在 `dragover` 同步给出，故落后程序答复一次 `dragover`；元素消失丢 `dragleave` 时靠指针事件重新出现兜底结束。frame 模式无需额外 `allow`。

## 常亮

`zwp_idle_inhibit_manager_v1` 映射到页面 `navigator.wakeLock.request('screen')`（`src/display/wake.ts`）。

- **判定与拒绝**：显示中窗口（含子表面、弹出，最小化不算；**被遮挡仍算**，合成器不算遮挡）有抑制器时 `WindowInfo.inhibitsIdle` 为 `true`。拿不到锁只写内核日志（协议无回音，同错每页记一次）：frame 缺 `allow: ['screen-wake-lock']`（Chromium 查 `featurePolicy`，其余按 frame 内 `NotAllowedError` 推断）或无 API 则不再重试；其余拒绝待下次可见/请求重试。无头 Chromium 即使调 `Browser.grantPermissions(['wakeLockScreen'])` 仍恒拒 Wake Lock（仅完整版 `--headless=new` 授权后可拿到；无头 Firefox/WebKit 可拿真哨兵）。
- **SDL3 默认坑**：SDL 3.4.20 默认 `SDL_VIDEO_ALLOW_SCREENSAVER=0`，初始化即禁用屏保并给每个窗口（含弹出）建抑制器；不希望 SDL 程序保亮需设 `SDL_VIDEO_ALLOW_SCREENSAVER=1`（`sdl3-demo` 按 F3 切换）。

## 键盘

- 仅内置精简 US XKB 键表（源自 xkeyboard-config 2.48，`src/display/keymap.ts`，6,252 B 含 NUL，只读封存 memfd 全客户共享；无多媒体键/第三层/死键）。必须保留布局名 `"English (US)"`，否则 SDL 判为虚拟键盘。
- `wl_keyboard.repeat_info`（v4+）报 25 次/秒、600 ms 延迟，重复由客户端自算（两次 `input()` 间隔 >600 ms 会出重复字符）。修饰键按座位全局跟踪，无焦点时按下的修饰键随下次 `enter` 送达。

## 指针锁、全屏与键盘锁

- **指针锁**：`zwp_relative_pointer_v1` + `zwp_pointer_constraints_v1.lock_pointer`；**`confine_pointer` 刻意永不激活**（浏览器只能锁不能限域，软件光标会晚一帧）。页面先试 `requestPointerLock({ unadjustedMovement: true })`，遇 `NotSupportedError` 同手势降级不带选项并记住（Linux 无头三家均不支持）。Chromium 短时间连续开关锁会触发 `NotAllowedError` 频率限制（放开后须等约 1.5 s 再锁）；无头 WebKit 恒报 `WrongDocumentError`（无焦点）锁不住。无头浏览器下的 `Esc` 与假位移怪癖见下文“测试注意”。
- **手势时机与防偷窃**：仅屏幕有焦点（frame 下另靠嵌入方 `to('page')` 判 `away`）且 `navigator.userActivation.isActive` 有效并 `< 5 s`（三家实测 100–4800 ms 成功、5500 ms 拒绝；无 API 退回 1 s）时响应程序请求；焦点挪到嵌入页别处续上的整页激活不算屏幕手势，留到下次按下屏幕再要。
- **全屏与撤回竞态**：仅程序自请 `set_fullscreen` 带页面全屏（`update()` 不带），调用在 `this.shadow.host.requestFullscreen()` 上；因容器可在嵌入方 open shadow root 内，全屏态须用 `this.shadow.host.getRootNode().fullscreenElement` 判定。请求在途时程序撤回锁或全屏，完成后立即退出/放开。
- **键盘锁**：`requestFullscreen` 传 `{ navigationUI: 'hide', keyboardLock: 'browser' }`（Firefox 151+ / Safari 26.4+）；Chromium 全屏后另调 `navigator.keyboard.lock()`，**仅顶层页面可用，frame 中恒报 `InvalidStateError`**（记日志、全屏照常）。
- **frame 权限与判断**：需 `boot({ frame: { allow: ['pointer-lock', 'fullscreen'] } })`。指针锁未锁成过即遇 `SecurityError` 判沙箱拦截不再重试，锁成过后的 `SecurityError`（如 Esc 后过快重请）仍允许下次重试。

## 输入法

基于 `zwp_text_input_v3` 与屏幕 shadow root 内隐藏 textarea（`src/display/textinput.ts`、`page.ts`；不走 Chromium EditContext）。

- **周围文字取舍**：`set_surrounding_text` 收下不用、**永不发 `delete_surrounding_text`**——不把程序正文放进 textarea 以防自动更正造成双端失步，代价是无法靠上文联想或句首自动大写。提交超 `MAX_PIECE = 2000` UTF-8 字节按码点分段，UTF-16↔UTF-8 换算集中在 `textinput.ts`（孤立代理按 U+FFFD）。
- **防重复、焦点与 Safari 时序**：普通键 `preventDefault` 走 `wl_keyboard`；输入法键（`isComposing` 或 `keyCode === 229`）放行给 textarea 走 `preedit`/`text`；Firefox 在 `compositionend` 后会多发一次非 composing 的 `insertCompositionText` `input`，须忽略；Safari 选词确认时 `compositionend` 早于 `keyCode === 229` 的 `keydown`（按非普通键过滤、不重发按键）仅靠合成事件验证，Linux 无头 WebKit 无输入法无法核实。焦点在屏幕元素与 textarea 间切换会触发 `blur`/`focusout`，必须听 `focusout` 核对 `relatedTarget` 才算失焦（否则误松开全部按键）。
- **16 空格垫底（`PAD`，输入法删它提交过的字）与手机软键盘**：非组字时 textarea 光标前常驻 16 空格，针对读 Blink（`InputMethodController::DeleteSurroundingText` 要求 `selection_start > 0`）与 AOSP LatinIME 源码推断出的 Android Chromium 空 textarea 上 `deleteSurroundingText` 静默不发任何事件的问题：每少一空格发一次退格，覆盖前字的 `setComposingRegion` 按多出长度识别。**证据边界与真机手测**：桌面 Chromium 在空 textarea 上仍发 `beforeinput`，自动测试无法造出 Android 静默现象，且该问题**从未在真机复现过**——11-30 真机截图里的 `pytPython` 实为手误；手机端仅在 **Android Edge**（经局域网安全源）手测过，该机改前退格已正常，改后手测打字、退格、回车、中文与终端进出 Python 均正常（仅证明未弄坏，未提供修复实证；iOS Safari 未测）。源码顺带核对：`autocomplete="off"` 在 Android 上成 `TYPE_TEXT_FLAG_NO_SUGGESTIONS`（LatinIME 据此不出候选）；输入法提交单个 `"\n"` 时 Chromium 改发回车键。软键盘无 `code` 时按 `key`（含 iOS `UIKeyInput*Arrow`）即发即松；`beforeinput` 换行与前删转按键。**限制**：只移选区的光标手势（空格滑动/触控板）到不了程序，程序未启用 text-input 时软键盘不弹，无附加键栏（11-30 定暂不做）。
- **frame 与客户端坑**：frame 下 textarea 在 frame 文档内，无需额外 `allow`。原版 foot 1.28.0 的 `ime.c` 丢弃序号落后的 `done`（光标移动触发新 `commit` 导致竞争丢字，本机 800 次实测丢 8–12 个），已打 `foot-ime-done-serial.patch` 降为 0 丢（[toolchain.md](toolchain.md)）；合成器不重发以防合规客户重复收字。CJK 字形需挂字体层（[images.md](images.md)），Noto Sans SC 不含韩文。**客户端缺口**：`sdl3-demo` 未调 `SDL_SetTextInputArea`（textarea 落在窗口左上角）且未打印/核对 `SDL_EVENT_TEXT_EDITING`（组字）；GTK、Qt 未在盒内实测。

## 会话总线与 portal

显示启用后在 `/run/user/0/bus` 监听 D-Bus 会话总线并提供 `org.freedesktop.portal.FileChooser`（v4，调研见 [portal-chooser.md](portal-chooser.md)，外壳选择框见 [desktop.md](desktop.md)“选择框”）。

- **按需载入**：启动时仅由 `bus-gate.ts` 监听套接字，**首条连接到达时才载入 `display.bus.js`**（加载前暂存附着与 `handler` 状态，加载失败关连接记日志、下次重试）。
- **总线边界**：仅 SASL `EXTERNAL`；`NEGOTIATE_UNIX_FD` 答 `ERROR`；无 `.service` 激活、名字排队、偷听与策略；保留 `org.freedesktop.DBus` 与 `org.freedesktop.portal.Desktop` 禁盒内占名。转发只改头不解正文（仅发给总线/portal 或含 `argN` 规则时解），**总线不替接收方校验转发消息正文**。
- **FileChooser 路由、非直观取舍与收拢**：无页面（含 Node）时 portal 不占名，调用直得 `ServiceUnknown`（rfd/WordCraft 立即退回自绘框）。有页面时优先交 `box.display.onFileAsk(handler)`（仅允许单个处理函数，已有时再调报 `EBUSY`；停用时仅其在途请求答 2，已开外壳选择框照旧），否则交桌面外壳的选择框，无桌面（`shell: false` 或未开 `desktop`）答响应码 2；不设用户选文件超时。`parent_window` 选项不用，发起窗口改按连接 PID 找该进程最近聚焦的顶层窗，无则沿父进程链上溯至多 64 层（仍无为 `null`）；`choices` 接受但不做界面也不回传，结果不含 `writable`，其余 portal（Settings / OpenURI / Notification / Print）不做。超 `FILE_ASK_LIMITS`（`file-ask-limits.ts`）的选项**一律截断/丢弃收拢而非拒绝**（LibreOffice/GIMP 常传上百筛选器），仅 `SaveFiles` 的 `files` 超限报 `InvalidArgs`；非法答案按取消（1）记日志；`Response` 放不进单条 1 MiB 消息则答 2。
- **`Response` 延迟发送防卡死**：必须同时满足 **(a)** 客户读完已发字节后又看过一次空套接字（`HostUnixConnection.idle()`，读完不看则 `LOOK_WAIT_MS = 100 ms` 后视同成立）且 **(b)** 已添加匹配该句柄路径的规则（(a) 后 `RULE_WAIT_MS = 500 ms` 兜底，页面断开同限 500 ms）。原因：libdbus（rfd 0.17）阻塞调用中读到 `EAGAIN` 会把早到的 `Response` 收进库内队列却仍在 `poll` 上永久卡死（修复前 `portal-demo` 20 次挂 4–20 次，修复后 0 挂）；Qt 5 拿到句柄后才加规则，早到会丢。
- **断开清理与套接字差异**：主机关连接走 `closeFromHost()` 立即丢弃排队并以 `EPIPE` 终止挂起发送，防不读连接撑爆堆（客户侧已收的至多 256 KiB 接收缓冲照 Linux 留到客户关/退）。与 Linux 的已知微小出入：unix 流式对端 `close` 盒里得 `EPIPE`+`SIGPIPE`（Linux 为 `ECONNRESET`），对端 `SHUT_RD` 盒里发 `SIGPIPE`（Linux 不发）；TCP 回环对端 `close`/`SHUT_RD` 盒里返回已写字节数（Linux 得 `ECONNRESET` 或阻塞）。
- **上限与已知问题**：消息 1 MiB、连接 128、规则 512/连接 & 2048/总线（每条至多 8 `argN`）、未读+半包 2 MiB/连接 & 32 MiB/总线、选择请求 8/连接 & 64/全局；外壳选择框每窗 1 / 全局 8 + 令牌桶（深 8、500 ms 回 1）。**已知问题**：单程序开 8 连接可占满 64 请求名额；盒内程序可向他人请求路径发单播假 `Response` 或抢占未保留名字（如 `Documents`）；`fileAnswer` 在 `FRAME_DISPLAY_OPS` 中（同源盒内页可代答，不越出盒边界）；不支持非 UTF-8 文件名；`currentName` 控制字符未清洗。

## OpenGL ES 的窗口

GLES 与 WebGPU 窗口像素不经合成器：客户绑定自有 `h5box_gpu_v1`（仅浏览器宿主通告，Node 无），页面将 `OffscreenCanvas` 经内核交进程 GPU Worker 直绘（WebGPU 表面 key 带最高位以区分 EGL；`wl_compositor < v4` 如 GLFW 绑第 3 版无 `damage_buffer` 时发整面 `damage` 照常出帧，详述见 [gui.md](gui.md)、[webgpu.md](webgpu.md)）。

- **浏览器 Worker WebGL 差异**：Playwright Linux WebKit 26.6 的 Worker 中没有 WebGL 2（EGL 返回 `EGL_NOT_INITIALIZED`，SDL3 自动回退软件渲染；真 macOS/iOS Safari 未测）；无头 Firefox 缺少 X 时 Worker 也没有 WebGL 2（回归步骤须自起 `Xvfb` 才能测 GL 窗口）。
- **Firefox 155 canvas 留存坑**：内核（`GpuSession.canvases`）必须留着转给 GPU Worker 的 `OffscreenCanvas` 引用直到进程 exec 或退出——Firefox 155 在中转 Worker 回收它数秒后会停止显示画面。
- **静止截图留存帧策略**：GLES 在 `GlesContext.present` 交换后保留 `front` 颜色缓冲（每帧仍只拷一次，不支持 `EGL_BUFFER_DESTROYED` 以外的内容保留或 `EGL_EXT_buffer_age`；每窗多占 ~3.9 MiB，4× MSAA 约 15.6 MiB），WebGPU 表面双纹理轮换（`texture`/`presented`，零额外 GPU 拷贝，每窗多 ~3.9 MiB），使静止/暂停的窗口能立即截图。不选重画触发（Wayland 无 expose、同尺寸 configure 常被忽略）、`preserveDrawingBuffer`（多表面共享上下文互相覆盖且 `transferToImageBitmap` 仍清空）或每帧读回（软件渲染 1280×800 每帧多 ~15 ms）。
- **两段截图时限**：未呈现或刚改大小时等下一帧 `CAPTURE_MS = 1 s`（超时略去该窗记日志）；Worker 发 `capturing` 进入读回后改等 `CAPTURE_READBACK_MS = 10 s`（WebGPU `mapAsync` 需排空队列，软件渲染常超 1 s），单次截图最长 ~11 s；进程退出或 exec 立即结束等待。

## 支持的协议

完整 17 个全局接口、版本与错误码见 [src/display/protocol.ts](../src/display/protocol.ts)（11 份上游协议版权与许可集中于 `LICENSES/wayland-protocols.txt`，自有 `h5box_gpu_v1` 在 `tools/toolchain/gles/h5box-gpu-v1.xml`）。

- **接受为空操作**：`set_opaque_region`、`set_buffer_transform`（校验 0–7 但不旋转）、非光标表面的 `attach` 偏移、`get_tablet_tool_v2`、`xdg_toplevel.set_parent`/`show_window_menu`、`set_fullscreen` 指定输出、`xdg_positioner.set_parent_size`/`set_parent_configure`、`zwp_locked_pointer_v1.set_cursor_position_hint`、选区 offer 的 `accept`。
- **刻意不做**：触摸（`get_touch` 报 `missing_capability`）；主选区、`xdg_activation_v1`、`xdg-toplevel-icon`、`wp_presentation`、旧版 `text-input-v1/v2`（不通告）；`start_drag`（源立即 `cancelled`）；除 ARGB8888/XRGB8888 外的像素格式（`invalid_format`）。

## 真实的客户端

构建与补丁细节见 [toolchain.md](toolchain.md) 与 [toolchain-rust.md](toolchain-rust.md)。各客户端实测坑：

- **libwayland 无 libffi**：监听回调按参数个数直接调用，参数声明错一个在 Wasm 下直接 trap（`function signature mismatch`）。
- **libxkbcommon 无 Compose 表**：盒里没有 `/usr/share/X11/locale`，SDL3/foot/GLFW/winit 启动 stderr 会报找不到 Compose file 警告，不支持死键。
- **SDL3**：窗口获键盘后 10 ms 内默认吞点击，自动化或立刻点击需设 `SDL_MOUSE_FOCUS_CLICKTHROUGH`。其余拖放与屏保坑见上文“拖放”“常亮”“弹出窗口”。
- **raylib / GLFW / Dear ImGui**：GLFW 在指针入窗前调 `DisableCursor()` 首帧虚拟光标从 `(0, 0)` 起会大跳一帧；raylib 每帧采一次键/按钮，同帧按下松开看不到；ImGui 点击后需先按方向键空格才作用于导航项。
- **Craft / winit 0.30**：盒外拖入需 `winit-0.30-wayland-dnd.patch` 才在 `drop` 后重读 URI 列表与亮起 DropVeil（见上文“拖放”）。

### foot：终端

`foot` 1.28.0 属 `NAMED_ONLY`（`demo/rootfs.h5img` 默认不含，`demo/desktop.h5img` 桌面镜像已含，见 `tools/mkrootfs.mjs`）。配置与取舍（`tools/toolchain/foot/`）：

- **`fonts.conf`、`foot.ini` 与字体缓存（`foot-data.tar.gz`）**：仅带 DejaVu Sans Mono 2.35 常规/粗体（不带斜体，由 `fonts.conf` 把正体斜切；`monospace`/`sans-serif`/`serif` 均指向它，灰度抗锯齿加轻微 hinting，末尾读取 `/etc/fonts/conf.d` 供字体层追加目录与回落）；`/var/cache/fontconfig/` 缓存按镜像默认时间 `IMAGE_EPOCH`（2000-01-01 UTC）预建，默认镜像下启动不读字体目录不写缓存（换镜像时间戳会重扫写缓存，但实测启动耗时差在噪声内）。`foot.ini` 设 `font=monospace:size=11`、`initial-window-size-chars=80x24`、`pad=6x6`、`primary-paste=none` 及下方线程与剪贴板项。
- **`TERM=foot`、`workers=0`、无 HarfBuzz/utf8proc**：`TERM=foot` 准确匹配其能力；渲染 0 线程相对 4 线程渲染中位 5.7 vs 3.4 ms（16.7 ms 帧预算内够用），省 ~100 ms 启动与 4 个 Worker；不带 HarfBuzz/utf8proc 省 ~1.3 MB（`foot.wasm` 3.39 MB vs 4.67 MB）。
- **键位与选区**：无主选区，设 `selection-target=clipboard` 并加 Ctrl+Insert / Shift+Insert 绕开浏览器占用的 Ctrl+Shift+C。点最后一行下方空白/pad 会被 foot 当选区覆写剪贴板（foot 自身行为）。
- **已知坑与改尺寸时序**：foot 改尺寸后会等停住 **100 ms**（`resize-delay-ms`）才向 shell 发 `TIOCSWINSZ`/SIGWINCH；交互 bash 刚回提示符时 readline 装好 WINCH handler 的窗口在盒内负载下会拉长到几十毫秒（与原生 bash 5.2 同机制，故集成测试须等 shell 停在 `poll` 再改尺寸），关窗收 EOF 不跑 HUP trap 亦与原生 Linux 一致。分数缩放 1.5× 下启动先按 `wl_output.scale`（2）再按 `preferred_scale`（1.5）载入两次字体（Node 启动慢 150–330 ms、Chromium 慢 ~90 ms）；页面上因等画师画完才 `release`，stderr 偶报 “compositor is not releasing buffers immediately”。

### LVGL：小部件演示

LVGL 9.6.0（`NAMED_ONLY`）：每 16 ms（`LV_DEF_REFR_PERIOD`）轮询输入，按下松开间隔过短会漏掉（测试按住 60 ms）；不用分数缩放与 `wp_viewporter`，缩放 >1 由合成器/浏览器放大；默认仅带公有领域 UNSCII 16 位图字体（图标呈方块，避免 OFL 字体体积）；因盒内 `shm_open` 按设计返回 `ENOSYS`，打补丁改用 `memfd_create`。

## 内核衔接、安全与上限

- **共享内存与跨线程借用**：进程间不共享内存，内核经 `Mm.sharedOf` 读客户可写共享映射作为 `wl_shm` 像素（无映射时退回读文件内容）；借给画师时经 `Mm.hold()` 阻止进程退出后内存回池，detach 时未画完的内存不再回池交 GC。
- **按需载入与体积约束**：内核侧 `display.js`（首次 `enable()`）、`display.bus.js`（首条总线连接）、`display.png.js`（首次 `capture()`/`screenshot()`）；页面侧 `screen.js` + `display.worker.js`（首次 `attach()`，页面模式从 URL 起需嵌入页 CSP 放行，frame 模式从 `blob:` 起），以及 `shell.js`、`desktop.js`、`desktop.{files,tasks,notepad,browser}.js`、`browser.host.js`、`webwin.js` 按功能载入；`boot({ preload: 'display' | 'desktop' })` 可提前预取（`'desktop'` 另把内核侧 `display.apps.js` 随启动消息交给内核：桌面一启动就列应用，免得内核 Worker 在启动路径上同步 `importScripts` 它，Firefox 负载下会报 `A network error occurred.`）。**硬约束（`tests/unit/session-bus.test.ts`）**：`display.js` 不得打入 `bus.ts`/`dbus-wire.ts`/`portal.ts`/`png.ts`，且 `zlib.gzipSync`（-9）不得超过 47,600 B。
- **隔离与未计入内存缺口**：客户不可信，协议错误或合成器内部异常仅断开单个客户（`drop()` 逐对象 `try/catch`）；上限为单消息 4 KiB、单客户 16,384 对象 / 64 待取 fd / 4 MiB 未读事件、64 客户、共享内存池 256 MiB、边长 8192。**已知缺口（内核审查 K8）**：销毁 `wl_buffer` 时为各表面保留的 `Surface.kept`、画师每表面的 `ImageData`、`wl_region` 矩形数组均未计入内存上限。
- **权限、快照、审计与资源上限**：`/run/user/0/wayland-0` 目录 0700 属 root，非 root 须嵌入方改权限；客户间互相隔离。快照跳过 `/run`（`VOLATILE_PATHS`）且不存显示状态，回滚杀进程清空窗口但保留套接字与已有拖入挂载（导出快照不含 `/run/user/0/drop`）。审计不记显示内部事件。`memfd` 计入 `fsBytes`/`fsFiles`，但可写 `MAP_SHARED` 目前在内核留有文件内容与 `mm.ts` 的 `synced` 写回对比副本两份。

## 测试注意

- **跨源 frame 焦点与截图后点击命中**：Chromium 跨源 iframe 焦点切换异步（负载下点击后立刻按键 120 次丢 7 次），步骤须经 `tests/e2e/frame-focus.mjs` 的 `clickIn()` 等焦点到位；此外页面刚完成截图时 Chromium 往跨源 iframe 送鼠标的命中数据仍是旧的，直接点击会落到嵌入页上，须先等屏幕文档收到指针事件再按。
- **Playwright 缩放与跨源限制**：测跨源 frame 分数缩放需 `--force-device-scale-factor` 启动 Chromium；Playwright Firefox 不向跨源 iframe 派发键鼠事件，且嵌入页中 `devicePixelRatio` 恒为 1。
- **Playwright WebKit 事件连发**：Playwright WebKit 会零间隔一口气发完所有指针移动步（>300 次/秒），导致每 16 ms 轮询一次输入的 LVGL 看不出拖动（拖动步骤须每步间隔 ≥ 20 ms）；交互缩放 30 步也因合成器等客户确认 `configure` 而跳过中间步、仅实际重画 4–5 帧。
- **无头指针锁 / 全屏怪癖**：无头模式下 `Esc` 不退出指针锁或全屏（测试须在屏幕文档内调 `exitPointerLock()`/`exitFullscreen()` 走同一释放路径）；无头 Chromium 锁指针后真鼠标移动会上报“一去一回”假位移（测相对换算须派发带 `movementX/Y` 的合成 `pointermove`）；Chromium 放开指针锁后须等 **1.5 s** 再重锁以绕开 `NotAllowedError` 频率限制。
- **无头拖放与 Wake Lock 怪癖**：无头 Chromium 经 CDP（`Input.dispatchDragEvent`）拖入非 ASCII 文件名时静默给不出文件（中文名须用页面合成拖放或 Node 集成测）；WebKit 26.6 无法给页面合成的 `DataTransfer` 设 `dropEffect`（读回恒为 `none`）；无头 Chromium 即使调 `Browser.grantPermissions(['wakeLockScreen'])` 仍恒拒 Wake Lock，仅完整版 `--headless=new` 授权后可拿到。
- **仲裁时序**：Firefox 下先等 `operator()` 反映页面输入再触发 agent 调用（见“输入的来源与仲裁”）。
- **输入法合成事件**：测试勿整块覆写 textarea 内容，以免覆掉 `PAD` 16 空格触发 16 次退格。

## 数字

**按需模块与示例程序下载体积快照**（核心三脚本总表见 [status.md](status.md)“性能与下载体积”，桌面扩展包见 [desktop.md](desktop.md)“数字”，GPU/WebGPU 见 [gui.md](gui.md)、[webgpu.md](webgpu.md)；原始字节 / GNU `gzip -9`）：

| 模块或程序 | 体积 | 载入时机 / 备注 |
| --- | --- | --- |
| `display.js` | 137,893 B / 47,166 B gz | 首次 `enable()`（12-07；`zlib.gzipSync` 47,510 B，单测上限 47,600 B） |
| `display.bus.js` | 39,835 B / 13,364 B gz | 首条会话总线连接（11-29） |
| `display.png.js` | 2,429 B / 1,274 B gz | 首次 `capture()` / `screenshot()` |
| `screen.js` | 37,157 B / 13,252 B gz | 首次 `attach()`（12-07） |
| `display.worker.js` | 2,382 B / 1,173 B gz | 首次 `attach()`（显示/画师 Worker） |
| `shell.js` | 8,414 B / 3,278 B gz | 首次 `attach()` 且未设 `shell: false`（12-07） |
| `foot.wasm` + `foot-data.tar.gz` | 3,390,264 B（1,135,655 B gz）+ 410,300 B | 程序包按需（带 HarfBuzz/utf8proc 4,670,658 B） |
| `lvgl-demo.wasm` / `sdl3-demo.wasm` | 1,057,123 B（390,442 B gz）/ 1,961,306 B（581,773 B gz） | 程序包按需 |
| `wl-client.wasm` / `raylib-demo.wasm` | 111,722 B / 815,375 B（269,594 B gz） | 程序包按需 |
| `fonts-noto-sans-sc` | 数据包 7,209,006 B / `.h5img` 7,244,782 B | CJK 字体层按需（解开 8,343,264 B，含 8,331,336 B 字体） |

**关键实测运行数据**：

| 项 | 数字 | 出处 / 条件 |
| --- | --- | --- |
| `enable()` 首载 `display.js` | Chromium 5–10 ms、Firefox 13–56 ms、WebKit 6 ms | `89-display.mjs`，工作站回归 |
| 无头 1280×800 PNG 截图（合成 + 编码） | 纯色 22 ms（编码 14 ms / 5.9 KB）、渐变 40 ms（31 ms / 680 KB）、噪声 197 ms（178 ms / 4.1 MB） | 本机 4 核 Node 22 |
| 浏览器截图往返与压缩差异（1280×800 输出，120×80 窗） | Chromium 26–61 ms（PNG 6.2 KB）、Firefox 12–31 ms（21.8 KB）、WebKit 28 ms（6.6 KB） | `89-display.mjs`，工作站回归 |
| `attach()` 与 1280×800 整帧 120 帧重画 | `attach()` 5–28 ms，到首帧 Chromium 14–35 / Firefox 18–61 / WebKit 31–36 ms（WebKit 首帧 `putImageData` 9–13 ms）；整帧 58–60 fps（WebKit 64）；合成器→画师消息延迟 Chromium 0.09–0.10 / Firefox 0.16–0.26 / WebKit 0.36–0.46 ms；画师转像素 0.8–1.5 ms + `putImageData` 0.3–0.5 ms | `90-display-page.mjs`，工作站回归 |
| 合成器内核开销 | 单条消息 1.4 µs（不回事件）/ 2.8 µs（`sync` 回两事件，2 万条批）；每帧 ~4–6 µs + ~5–8 µs 派发（2000 帧批）；拖移每步 8–17 µs（2000 次批），贴边区比较约 +0.06 µs | 本机 Node 22 |
| 拖动 / 交互缩放 1280×800 | 拖动零重画、布局 0.06–0.18 ms；C 客户缩放 ~50 帧/秒（WebKit 30 步连发仅画 4–5 帧） | `91-display-shell.mjs`，工作站回归 |
| 示例客户端首帧 | `wl-client` ~90 ms（本机 Node）；`sdl3-demo` 71–96 ms（本机 Node），工作站并发回归 Chromium 182–186 / Firefox 106–160 / WebKit 60–61 ms | 集成 / `89-display.mjs` |
| foot 1× 基线（多轮） | 首帧 236–579 ms；`cat` 1 MB 196–322 ms；按键到出帧中位 4.6–20.7 ms；内存 8 MiB | `92-display-foot.mjs`，工作站回归 |
| foot 1× → 1.5× 对照轮 | Chromium/WebKit 首帧 298–400 → 330–491 ms（+30–90 ms）、`cat` 1 MB 184–213 → 221–396 ms、按键中位 5.3–9.2 → 8.4–9.9 ms、内存 8 → 12 MiB；同轮 Firefox 1× 首帧 524 ms、`cat` 1 MB 659 ms、按键中位 28.9 ms | `92-display-foot.mjs`，工作站并发回归 |
| CJK 字体层（`fonts-noto-sans-sc`） | 挂载 5.9–10.2 ms；首字前仅 2 请求 325 KB，不拖慢 foot 启动（Node 400–482 vs 390–434 ms）；首字单请求拉取 6.92 MB（24–39 ms）；foot 内存 7.3 → 15.6 MiB | 本机 4 核 Chromium / Node |
| LVGL / SDL3 菜单 | 单跑轮：LVGL 首帧 76–124 ms、自动滚 ~60 fps、内存 4 MiB，SDL3 右键到菜单上屏 7.8–10.8 ms；并发回归轮：LVGL 首帧 97–100 ms（WebKit 363 ms），SDL3 菜单 Chromium 9.4 ms / Firefox 25.9 ms | `93`/`94-display-*.mjs`，工作站 |
| GLES 命令环与 SDL3（软件渲染） | 写 `glUniform4f` 20–53 ns、端到端 143–158 ns、`glGetError` 120–185 µs、交换间隔 0 两次交换中位 Chromium 0.02 ms vs Firefox 0.18–0.20 ms、VSync 16.6 ms；SDL3 200 精灵 VSync 进程 CPU：GL 0.06–0.13 / 0.03–0.06 ms vs 软件 0.75–0.80 / 2.19–2.42 ms（Chromium / Firefox；更多 GLES、raylib 与 Dear ImGui 见 [gui.md](gui.md#测过的数字gles--gpu-worker)，WebGPU 见 [webgpu.md](webgpu.md)） | `95-display-gl.mjs`，工作站 |
| 拖入大文件 | Node 96 MiB 664–1125 ms（GC 后缓冲增 0）；Chromium 64 MiB 357–670 ms；拒绝程序 21–32 ms | `display-drop.test.ts` / `99-display-drop.mjs` |
| 会话总线 | Node 无页面首次连总线至 `ServiceUnknown` 端到端 13–22 ms（按需拆分前 13–16 ms，载入 `display.bus.js` 增约 0–6 ms）；2048 条 8-argN 规则广播 ~0.5 ms；1 MiB 空数组转发 ~4 ms | `session-bus.test.ts`，Node |

## 以后

- **已撤回/不可行与平台变通**：键盘切换窗口（曾实现 `Alt+PageDown` 面板，11-30 按项目决策去掉，Alt 一律留给程序）；`zwp_locked_pointer_v1.set_cursor_position_hint` 因浏览器禁止脚本挪动系统光标而无法实现；盒内拖出到系统无跨浏览器方案（`DownloadURL` 仅 Chromium）；Chromium frame 中键盘锁不可用时的唯一变通是由嵌入方在顶层页面自行全屏并锁键盘。
- **需真机/真桌面人测**：真实 CJK 输入法（尤其 Safari 选词 Enter 时序、候选框跟随）、iOS/Android 软键盘；桌面版键盘锁拦截 Esc/Ctrl+W 与真鼠标相对移动及跨平台 `unadjustedMovement`、Firefox/Safari 的 `keyboardLock` 在 frame 内表现；系统文件管理器真拖入文件夹/大文件、真系统截图粘贴进 `sdl3-demo`；真机熄屏时间下 Wake Lock（含 F3 切换）。
- **未做的能力与优化**：非 US 键表、Compose 表、光标主题、主选区；触摸板平滑滚动；弹出窗口独立层（防低窗工具提示被遮）；四分之一屏/多窗平铺、`show_window_menu`、xdg-shell 更高版本状态（`configure_bounds`/`wm_capabilities`/`suspended`）；自绘外壳窗口间插框钩子；画师直接合成截图（省内核线程开销并可含外壳/光标）；PNG 行过滤；`wl_shm` 池子去 `mm.ts` 写回对比副本；GL 子表面与弹出；`confine_pointer`；Chromium EditContext 与 `set_surrounding_text`/`delete_surrounding_text`；韩文/日文独立字体层与字体按块读；盒内程序间 `start_drag`、盒内图片写回系统剪贴板、粘贴非 PNG 自动转 PNG、列出剪贴板类型 API、拖入目录可写挂载；常亮按遮挡/suspended 排除；以及上文记的 K8（合成器/画师内存计量）与 K24（agent 进程自拿 ctty）。
