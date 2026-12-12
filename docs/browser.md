# 盒里的浏览器：页面宿主、Playwright、pywebview 与应用窗口

> 现状：提供页面宿主（`browser.host.js`）、桌面浏览器应用（`desktop.browser.js`）、原版 `playwright-cli` / `@playwright/test` 适配（`toolbox chrome` 讲 CDP 子集）、以及基于同一套公开协议 v1（`/run/h5box/browser`，`mode: 'app'`）的原版 `pywebview` 后端、盒内纯 JS `webview-nodejs` 库与 `h5box-webapp` 启动器。盒内不塞浏览器引擎，由宿主浏览器渲染页面并仅对已登记标签页注入页内代理（`portal.agent.js`）。显示合成与标题栏插槽见 [display.md](display.md)，桌面网页窗口与键盘交接见 [desktop.md](desktop.md)，Portal 与隔离的源见 [architecture.md](architecture.md)。

**按需载入与零新系统调用**：不用浏览器或应用窗口时不载入 `browser.host.js`、`desktop.browser.js`、`webwin.js`、`portal.agent.js`（0 字节）；内核在首次 `connect('/run/h5box/browser')` 时才懒安装虚拟 Unix 监听（`src/kernel/browser.ts`、`src/kernel/sys/net.ts`），不新增任何 Linux 系统调用，只复用 `AF_UNIX` 套接字、Portal SW 与显示通道。

## 桌面浏览器与截图合成

实现见 [`src/display/browser.ts`](../src/display/browser.ts)（`desktop.browser.js`）、[`src/display/page.ts`](../src/display/page.ts)、[`src/display/webwin.ts`](../src/display/webwin.ts)；单实例窗口（`kind: 'browser'`，由内核 `openBrowser` 建，须桌面模式 `attach(el, { desktop: true })`，经桌面图标/启动器或有头 Playwright 自动打开，**没有 `browser.desktop` 条目，不能经 `box.display.launch()` 启动**；相对地，`openAppWeb` 应用窗只要求 `attach(el)`、不要求桌面模式）。易踩契约：

- **标签页在标题栏里**：`browser.ts` 把标签栏（`.br-tabs`）经 `OwnWindow.title` → `Shell.title(id, el)` 放进窗口框标题栏代替标题（[display.md](display.md)“默认外壳”，`shell.js` 不含浏览器代码）。插槽 `.slot` 设 `pointer-events: none`，仅标签页与 `+` 开 `pointer-events: auto`，空处（含 `+` 与窗口按钮间恒留的 `40 px` 可拖区）直接透传给标题栏经 `desktop.ts` `onPress` 处理拖动/双击/贴边；标签页最小缩至 `72 px` 后水平溢出（Tab 可达）；全屏无框时隐藏标签栏；被模态框挡住时插槽 `inert`，点标签页同点标题栏把模态框抬起。标签栏 `pointerdown` 抬窗、`mousedown` 调 `preventDefault()` 防移焦（`shell.own` 同时阻断冒泡）；鼠标点击标签页/`×`/`+` 后把键盘放进地址栏（点当前页且焦点已在窗口或标签栏内时不动）；键盘 Tab 顺序在窗口内容之后、窗口按钮之前，按 `Enter`/`Space` 切换时**键盘留在标签页上**，焦点落入标签栏即算该窗持有键盘（[desktop.md](desktop.md)“键盘归谁”）。
- **屏幕截图合成**：`screenshot()` / `capture()` 仅在接上页面且存在可见 `browser`/`web` 窗口时触发页面侧 DOM 合成。整屏与区域截图中，有框的 `browser` 窗口多取 `top` 行标题栏（按标签页 DOM 盒与计算色重绘，不含外壳窗口按钮），单窗截图不含标题栏。遮挡判断（`page.ts`）跳过落在更高 z-order 窗口矩形内**且**像素与占位色 `#3c4452` 任一通道差 `> 2` 的像素（使上层 Wayland 窗不被盖掉，同时允许上层 `web`/`browser` 窗按从底到顶覆盖下层；副作用：上层无内容外壳窗如 `files`/`tasks`/`notepad`/`picker` 的 `#3c4452` 占位区或恰好同色像素不会挡住下层 `web`/`browser` 窗）。frame 模式经 `FrameRequest` 的 `composite`/`captureWindow` 回传 PNG，嵌入方（`src/api/frame.ts`）仅核对 `Uint8Array` 且长度 `>= 8`（单窗另核正整数宽高），**不做完整 PNG 解码校验**。
- **SnapDOM 上边距修正**（[`src/portal/capture-draw.ts`](../src/portal/capture-draw.ts)）：SnapDOM 3.7.1 把 `<html>` 放进 `<foreignObject>` 时失去根 BFC 语义，导致其 margin-collapse 处理剥掉首尾子块上下边距（整页上移）。通过 `afterClone` 插件 `root-bfc` 仅在**脱离文档的克隆根节点**上设 `display: flow-root` 并恢复被剥离的 `margin-top`/`margin-bottom`（跳过 `<pre>` 的 `margin-top`），**不改动活文档 DOM**。

## 页面宿主、页内代理与 Playwright

完整协议类型、CDP 子集与路由见 [`src/shared/browser.ts`](../src/shared/browser.ts)、[`src/browser/host.ts`](../src/browser/host.ts)、[`src/browser/agent.ts`](../src/browser/agent.ts)、[`src/portal/sw.ts`](../src/portal/sw.ts)。读代码易踩的坑与跨模块约定：

- **环境变量与冒充入口**（[`tools/mkrootfs.mjs`](../tools/mkrootfs.mjs)、[`userland/toolbox.c`](../userland/toolbox.c)）：
  - `H5Box` 的 `DEFAULT_ENV`（`src/api/h5box.ts`）与 `/etc/profile` 默认设 `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64`（调用方传入可覆盖；直接用底层 `createKernel()` 时仅登录 shell 读 `/etc/profile`），让原版 `@playwright/test` 在 `linux/wasm32` 下正常解析路径而不影响 `npm` 识别 `wasm32`。
  - 镜像预置 `/opt/google/chrome/chrome`（`#!/bin/toolbox chrome`）、`/usr/bin/h5box-chrome`，并在 `/root/.cache/ms-playwright` 与 `/etc/skel/.cache/ms-playwright` 预置 `chromium-1255` 与 `chromium_headless_shell-1255`（带 `INSTALLATION_COMPLETE`）。**换用其他版本 Playwright 时的坑**：对应修订号目录必须符号链接到 **`/opt/google/chrome/chrome`**（或设 `PLAYWRIGHT_MCP_EXECUTABLE_PATH=/opt/google/chrome/chrome`），**不可直接链到 `/bin/toolbox`**——`toolbox.c` 按 `argv[0]` 基名严格匹配 `"chrome"`，链名 `chrome-headless-shell` 会报 `unknown applet` 退出 127。
  - `toolbox chrome` 支持 `--remote-debugging-pipe`（fd 3/4 透传 NUL 分隔 CDP 帧），仅传 `--remote-debugging-port` 时明确报错退出（无两参数则握手后等到宿主关闭）；未知 Chrome 参数忽略并 `console.debug` 记录。非管道调用带网址（`h5box-chrome http://localhost:8000`）时如真 Chrome 那样在浏览器窗口的标签页里打开、命令即返回 0，标签页留着；同一网址（含正在去的）已开则切过去并重载，不重开。Playwright 不进默认镜像（测试夹具与 `prototypes/browser/` 钉在 `@playwright/cli@0.1.25`、`playwright` / `playwright-core` / `@playwright/test` `1.66.0-alpha-2026-11-18`）。
- **无头容器样式硬约束**（`host.ts` `ensureHiddenHost`）：无头标签页必须放在 `position: fixed; inset: 0; overflow: hidden; opacity: 0; pointer-events: none; z-index: -1` 的容器内（容器 `aria-hidden="true"`，每个 `<iframe>` 设 `tabIndex = -1`），**绝不用 `visibility: hidden` 或 `display: none`**——实测 Chromium 在 `0×0` `visibility: hidden` 容器内会把 `requestAnimationFrame` 压成 0，导致 Playwright 点击前 `_checkElementIsStable` 永不结束；`display: none` 会把跨站 rAF/计时器压到 1/2/5 Hz；`opacity: 0` 在完整 Chromium 与 headless shell 下 3 帧 rAF 均稳在 28–30 ms。
- **有头标签页绝不重挂**：在 `.br-stage` 内切换仅改 `opacity`/`zIndex`/`pointerEvents`，避免重挂 iframe 重载页面并丢失计时器。
- **`node.jsexe` 序列化函数透传桩**（`agent.ts`）：盒内 Node 运行时把 `await` 与直接/vm 间接 `eval` 改写为 `__h5box_ac`、`__h5box_eval`、`__h5box_ie`；Playwright 用 `Function.prototype.toString()` 把回调发进页面执行时会带入这些标识符，故 `portal.agent.js` 在 `.auto` 标签页的 `globalThis` 上挂不可枚举透传桩，使原版 Playwright 零修改运行。
- **跨站 frame 无头焦点补偿**（`agent.ts` `lastFocused`）：跨站 frame 下嵌入方键盘守卫（`watchKeyboard`）在无头页调 `element.focus()` 抢焦时会立即 `iframe.blur()`，令 iframe 内 `document.activeElement` 退回 `<body>`。`portal.agent.js` 经捕获阶段 `focusin` 与（`.auto` 标签页）包装 `HTMLElement.prototype.focus/blur` 跟踪 `lastFocused`，保证 `Input.insertText` / `Input.dispatchKeyEvent` 仍落到目标控件。
- **Portal 路由与心跳崩溃恢复**（`sw.ts`、`host.ts` `crashOrigin`）：SW 区分 `/__portal__/.tab/<tabId>/<box>/<port>/…`（用户标签页）、`.auto/…`（自动化与应用标签页）及不走网络的本地 `.blank`/`.blocked` 页；仅已登记标签页注入 `portal.agent.js`（走 `MessageChannel` 兼容 DIP）。宿主每 `1.5 s` 发 `ping`，`4.5 s` 无 `pong` 触发 `crashOrigin()`：**必须同时移除该源全部浏览器 iframe 并发 `onOriginCrash` 调 `webwin.crashAll()` 关闭同源桌面网页窗口**（并发 `Inspector.targetCrashed` / `app.crashed`）——实测仅移除死循环的那一个标签页杀不掉共享的 DIP 渲染进程（见下文数字）。

## 应用窗口协议 v1、`pywebview`、`webview-nodejs` 与 `h5box-webapp`

公开协议定义（`APP_PROTOCOL_VERSION = 1`、能力清单、错误码与 RPC/事件表）见 [`src/shared/browser.ts`](../src/shared/browser.ts) 与 [`src/browser/host.ts`](../src/browser/host.ts)；三类客户端均只走 `/run/h5box/browser`（`mode: 'app'`，NUL 分隔 UTF-8 JSON，单帧上限 `BROWSER_MAX_MSG = 32 MiB`，省略 `protocolVersion` 按 `1` 处理，不匹配回 `UNSUPPORTED_VERSION` 与 `supportedVersions: [1]`）。跨模块约定与坑：

- **生命周期与归属**：内核沿 `k.procs` 向上收集最多 16 跳祖先 PID 传给宿主，使经包装脚本或子进程打开的窗口仍归属到对应 `.desktop` 图标与任务栏组（`openAppWeb` 复用 `kind: 'web'`，与全部页面自绘窗口——`web`/`browser`/`files`/`tasks`/`notepad`/`picker` 及 `dlg:<N>` 模态框——共用 `MAX_PAGE_WINDOWS = 16` 上限）。无页面宿主时内核先等客户端发完 `hello` 再回 `NO_DISPLAY`（防客户端写遇到 `EPIPE` 读不到错误）；握手与宿主发出的错误/关闭帧均经 `conn.idle(200)` 刷出再关连接（单帧超 `32 MiB` 报错后直接断开）。连接关闭或进程退出时，宿主自动销毁该会话建的**全部窗口与在途模态对话框**；设 `askClose: true` 时先推 `app.closing` 等 `app.allowClose`（已断连则直关）。
- **零重载挂载、菜单与真模态对话框**：新建应用窗时 iframe 先设 `deferStart: true` 不导航，待 `webwin.js` 把 iframe 一次挂进永久 `.web` 容器（`attachAppWindow`）后再发首次导航，避免挪动已载入 iframe 触发重载。窗口内精简菜单栏画在 `.web` 顶部 `26 px`（上限 256 项、深度 4 层，零代码进 `desktop.js`/`shell.js`）。`app.confirmDialog` / `app.messageDialog` 复用 `openAppWeb({ hostTab: 'dlg:<N>', owner, resizable: false })` 继承桌面模态遮挡/闪烁/连带关闭，`attachAppWindow` 直接挂入 `role="alertdialog"` DOM 并返回 `null`（不建 iframe）。
- **无边框拖动区与零竞态文件拖入**：顶层应用文档以 `3 px` 阈值＋指针捕获处理拖动，恒排除 `.pywebview-no-drag`/`[data-no-drag]`；`easyDrag` 与非 `directOnly` 选择器另自动排除交互控件（`NO_DRAG_SEL`，除非控件自身命中选择器），`directOnly: true` 仅判直接命中。拖入文件在 `window` 捕获阶段提取（含目录递归）先于页面冒泡监听发 `appDrop`，宿主将 `app.bindingCalled` 排在当前 `pendingDrop` 后派发，消除 `pywebview` `FilesDropped` / `pywebviewFullPath` 竞态；未聚焦应用窗由 `webwin.ts` 接下拖入并向页内合成 `drop` 事件。所有拖入 Blob 须经 `shared/handoff.ts`（`handedIfBlob`）重包再进内核，由 `mountDisplayDrop` 只读挂到 `/run/user/0/drop/app-<N>`（单次限 256 项、留最近 16 次）。剪贴板直接走浏览器 `MessagePort` 调内核 `Display` 剪贴板，**不扩 `FRAME_DISPLAY_OPS`**。
- **`pywebview` 后端**（[`userland/pywebview/h5box_pywebview.py`](../userland/pywebview/h5box_pywebview.py)、[`_h5box_pywebview.pth`](../userland/pywebview/_h5box_pywebview.pth)）：
  - 含 Python 的镜像把 `_h5box_pywebview.pth`（476 B，有效代码单行 214 B）装进 `site-packages/`，在 `sys.meta_path[-1]`（`PathFinder` 前，绕开 builtin/frozen 模块）插单行自引用 lambda 查找器：无 `exec()`、无类定义、不导入 `os`、不导入 `webview` 时 0 `.pyc` 写入且不冲突 `sitecustomize.py`。它在 `import webview` 途中截获 `webview.guilib` 才按需导入 `h5box_pywebview`，故该模块须经 `_bind_webview()` 延迟绑定 `webview` 符号、绝不在顶层 `import webview` 以免循环导入；仅当 `PYWEBVIEW_GUI` / `gui=` 为空或 `'h5box'` 时接管，显式指定其他后端则放行给上游 `guilib.initialize`。
  - 独立套接字读线程把 `before_load`/`closing`/菜单/`_pywebviewAlert` 派发到工作线程，避免回调里再调 `evaluate_js` 或对话框死锁；多窗口时主窗先关闭仍保持事件循环直至全部窗口关闭；内置回环 `_HtmlStoreServer` 托管 `html=`/`load_html()`，开窗前 `_wait_local_http_ready()` 轮询 TCP 避开与异步 `BottleServer` 竞态；借 init script 把 `window.webkit.messageHandlers.jsBridge.postMessage` 转到 `Runtime.addBinding('__h5boxPywebviewBridge')` 直接复用上游 `inject_pywebview('gtkwebkit2', window)`；刻意忽略 `pywebviewMoveWindow`（拖动由页内代理按桌面坐标做）、把 `_pywebviewAlert` 转 `app.messageDialog`；`add_tls_cert` 为空操作，`set_on_top` 仅聚焦一次，`get_cookies`/`clear_cookies` 经 `document.cookie`（看不到 HttpOnly）。
- **`webview-nodejs` 与 `h5box-webapp`**：含 `node.jsexe` 的镜像自动把零依赖纯 JS 实现（[`userland/webview/`](../userland/webview/index.cjs)）装到 `/usr/lib/node/webview-nodejs/`（CJS/ESM 通用）。选型对齐 `Winterreisender/webview-nodejs`（Apache-2.0、轻量定位一致、零原生二进制、不做 Electron 兼容层）；内置 `unref` 回环 `HtmlStoreServer` 托管 `html()` 与 `data:text/html,…`，跑在 Node 事件循环上、活跃窗归零自动退出。`/usr/bin/h5box-webapp`（`toolbox.c` `cmd_webapp`）在独立进程组拉起任意本地 HTTP 后端，轮询环回端口就绪（提前退出即快败），关窗或收 `SIGTERM`/`SIGINT` 时先 `SIGTERM` 再 `SIGKILL` 清理整个后端进程组。

## 安全与 DIP 隔离

网页窗口信任边界与跨浏览器隔离矩阵另见 [desktop.md](desktop.md)“网页窗口”与 [architecture.md](architecture.md)“Portal：流式响应、原始连接与 WebSocket”“隔离的源”。本模块特有的门禁与坑：

- **零出网 URL 门禁**（`classifyBrowserUrl`，`src/shared/browser.ts`）：仅允许 `http://` 到 `localhost`、`127.0.0.1`、`[::1]`（省端口默认 80）与 `about:blank`（比 `Type=Link` 网页窗口更窄，不含 `*.localhost` / `0.0.0.0` / `10.0.2.15`）；其余协议与主机在发任何请求前被拦至 SW 本地 `.blocked` 页（外发请求 0）。页内跨源跳转与表单提交由 `portal.agent.js` 的 Navigation API `navigate` 与 `submit` 监听拦截交回门禁。
- **嵌入方门禁与 frame 差异**：未调 `box.enablePortals()` 一律 `EOPNOTSUPP`。页面模式未调用 `display.attach(el, { web: { links } })` 时，握手阶段即对 CDP/Playwright（含无头）与应用窗一律回 `EACCES`（`src/api/display.ts` `browserLinkPolicy`）；已配 `web.links` 而回调按 URL 拒绝时，仅应用窗（`app.createWindow`/`app.loadUrl`）抛 `EACCES`，浏览器标签页与 Playwright 导航则重定向到本地 `.blocked` 页而不抛 `EACCES`。**frame 模式例外**：`src/frame/frame.ts` 给 `serveBrowser` 硬配 `canOpenLinks: ok` / `allowLink: allowed`，不经嵌入方 `web.links` 回调（不同于仍走 `webAsk` 的 `Type=Link` 网页窗口）。
- **DIP 隔离、焦点耦合与同站判定**（`src/frame/site.ts`、`src/portal/sw.ts`、`src/display/webwin.ts`）：SW 带 `?isolate=1` 时由 `boxResponse()` 统一加 `Document-Isolation-Policy: isolate-and-credentialless` 并剥离盒内服务器同名头。三种部署的取舍由下方死循环实测定案：**页面模式**加 DIP（独立渲染进程，Chromium 下形成双向 DOM 隔离：嵌入页读 Portal iframe `contentDocument` 与盒内页面读 `parent.document`/`top.document`/`parent.location.href` 均抛 `SecurityError`，Firefox/WebKit 无 DIP 仍可读；加 DIP 后 `webwin.ts` 对隔离 iframe 设不进 `inert`，且在 `window.blur` 微任务里跨进程焦点切换尚未落定、拿回失效，须跳过微任务交 `setTimeout(0)` 拿回，与 frame 模式一致、至多漏 1 键）；**跨站 frame（推荐）不加 DIP**（站点隔离已在独立进程，若误加 DIP 反而会把页面拉进 `frame.html` 同一进程并卡死桌面）；**同站 frame** 加 DIP 守住嵌入页并在控制台警告一次（盒内桌面仍会卡到重载）。`frameSameSite` 不打包 Public Suffix List：同协议下主机名完全相同时直接判同站（禁用 cookie 亦然），仅在两不同非 IP 多段主机名且末两段相同时，通过写入并立即清除临时 `SameSite=Strict` cookie 让浏览器判定是否同站（禁用 cookie 时按跨站处理）。
- **最小范围 CSP 放宽**（`relaxAutomationCsp`，`src/shared/browser.ts`、`src/portal/sw.ts`）：**仅对 SW 已登记的 `.auto` 标签页**生效，同时作用于嵌入方 `PortalOptions.csp` 与盒内服务器 `Content-Security-Policy` 响应头——先去掉 `'none'`，再在 `script-src`（无则回落 `default-src`）追加 `'unsafe-eval'` 与 `portal.agent.js` 的 SHA-256 哈希；若存在 `script-src-elem` 则仅追加该哈希（不加 `'unsafe-eval'`）；其余指令不动。**用户标签页（`.tab`）与普通网页窗口完全不改 CSP**。
- **frame 沙箱、表单与频道门禁**：frame `sandbox` 含 `allow-forms`、`framePolicy` 用 `form-action 'self'`（替代 `'none'`）。无页内代理的普通桌面网页窗口能继续保持零出网，依赖 `framePolicy` 的 `form-action 'self'` 与 `default-src 'self'`（含 `frame-src` 回落），以及 `sandbox` **不含 `allow-popups`、无顶层导航**共同合围——后续若放宽 `frame-src` 或加 `allow-popups` 会破坏此边界；实测 Chromium 159 与 Firefox 159 下，此类窗口向盒外 `action` 提交表单（`_self`/`_blank`/`_top`/`_parent`）外发请求均为 0，盒内表单与 `onSubmit` 照常。`FRAME_DISPLAY_OPS` 对本功能放行 `openBrowser`、`openAppWeb` 与既有的 `pick`，仍拒绝 `info` 等宿主页调用。

## 数字与实测

探针与复现脚本见 [prototypes/browser/](../prototypes/browser/README.md)。

### 体积快照（`gzip -9`，12-04 测得，核心包见 [status.md](status.md)“性能与下载体积”）

- 按需脚本（不用时 0 B）：`browser.host.js` 17,616 B（raw 53,437 B，抽离 `portal/tab.ts`、`portal/const.ts` 避免重复打入 `portal/client.ts`）；`portal.agent.js` 11,624 B（raw 33,385 B）；`desktop.browser.js` 4,097 B（标签页进标题栏后，此前 3,662 B）；`webwin.js` 4,220 B（raw 9,929 B）；`display.png.js` 1,274 B（raw 2,429 B，由 `display.js` 拆出）；`userland/bin/toolbox.wasm` 105,413 B raw / 34,674 B gz（`sha256: 54f111ee…c783409`）。
- 当前单测/集成体积守卫上限：首屏常驻预算无头核心 T0 `<= 300 KiB`（`kernel.worker.js <= 210 KiB`）、完整桌面首屏 `<= 400 KiB`（`tests/unit/dist-budget.test.ts` 与 `tests/integration/pack-dist.test.ts`），单包护栏 `display.js <= 47,600 B`（`tests/unit/session-bus.test.ts`）、`desktop.js <= 28,450 B`（`tests/unit/shell-files.test.ts`），移出 `.map` 后的发布主包 `h5box-dist-*.tar.gz <= 2.0 MiB` 与伴生调试包 `h5box-dist-*-maps.tar.gz <= 2.0 MiB`（`tests/integration/pack-dist.test.ts`）。

### 页面死循环与同源渲染进程回收（完整 Chromium 159，`probe-loop.mjs` / `probe-tabs.mjs`）

Playwright 默认 headless shell **不做站点隔离**，验证跨站与死循环必须用完整 Chromium（`channel: 'chromium'`）。

| 场景（`probe-loop.mjs`） | 页面进程 | 嵌入页 | 盒内桌面 | `box.exec` | 关窗再开 |
| --- | --- | --- | --- | --: | --- |
| 不用 frame（旧，无 DIP） | 同嵌入页 | **卡死** | 卡死 | 超时 | 不可恢复 |
| 不用 frame ＋ DIP（现行） | 独立 | 20 跳/s | rAF 照常 | 163 ms | 正常 |
| 跨站 frame（推荐，不加 DIP） | frame 源站点 | 20 跳/s | 20 跳/s | 142 ms | 正常 |
| 跨站 frame、嵌入页不跨源隔离（不加 DIP） | frame 源站点 | 20 跳/s | 20 跳/s | 143 ms | 正常（仅靠 frame 自身 DIP 亦可隔开） |
| 跨站 frame ＋ DIP（**反效果**） | 同 `frame.html` | 20 跳/s | **卡死** | 180 ms | 关窗仍卡 |
| 同站 frame（旧，无 DIP） | 同嵌入页 | **卡死** | 20 跳/s | 超时 | 不可恢复 |
| 同站 frame ＋ DIP（现行） | 同 `frame.html` | 20 跳/s | **卡死** | 157 ms | 嵌入页正常；桌面卡到重载 |

同源多窗实测（页面模式＋DIP）：① 双标签页仅关死循环 Tab A 时，渲染进程不退出（87.6% CPU）、Tab B 与新开 Tab C 仍超时；关掉该源全部标签页后进程立即退出，新 Tab D `144–171 ms` 响应。② 同时开同源网页窗口与浏览器标签页死循环时，仅移除浏览器 iframe 渲染进程不退（61%→90% CPU）且新页被拉进卡死进程；`crashOrigin()` 一并卸掉同源网页窗口后进程立即退出，新标签页 `3 ms`、重开网页窗口 `2 ms` 响应。

### 后台 iframe、DOM 截图与管道开销

- **后台 iframe 节流**（`probe-hidden.mjs`，完整 Chromium 159，每秒 rAF / `setInterval(16)` / `setTimeout(0)`）：`display: none` 在跨站组跌至 **1 / 2 / 5**（同源/同源＋DIP 为 60–417 / 62 / 237）；单独有尺寸 iframe 设 `visibility: hidden` 仍跑满 `60 / 418 / 297` rAF/s（计时器 `62–63 / 238–239`），但集成实测放进 `0×0`＋`visibility: hidden` 容器时 Chromium 把 iframe rAF 压到 0；`opacity: 0` 全部三组保持 60–419 / 63 / 239–240。
- **DOM 截图**（`probe-shot.mjs`，SnapDOM 3.7.1，800×600，5 页面 `vite`/`font`/`canvas`/`images`/`form`）：首帧 `107–244 ms`，后 5 次中位 `45–69 ms`（原生截图 `37–77 ms`）；给根元素补 `flow-root` 后（现行实现为不改活 DOM 的 `root-bfc` 插件）差异像素占比 `images` `11.89% → 0.12%`、`font` `6.00% → 0.77%`、`form` `3.56% → 1.18%`、`vite` `0.10%`、`canvas` `1.37%`。
- **盒内 Node fd 3/4 管道**（`prototypes/browser/boxpipe/`，Node 宿主 vs 盒外同脚本）：首条小消息 `129–142 ms`（50 ms）、100 KB `17 ms`（2.9 ms）、200 条串行小消息 `1.3–1.8 ms`/条（0.27 ms）、200 条并发 `11–27 ms`（3 ms）、来回各 4 MB `2.85 s`（259 ms）。

### `playwright-cli` 耗时与 `src/nodejs/` 改写缓存提速（Chromium 159，4 核云主机）

原版 `@playwright/cli@0.1.25` 每条子命令起新 Node 进程载入 `coreBundle.js`（3.63 MB）＋ `utilsBundle.js`（3.35 MB），合计 6.98 MB。改前 `require(coreBundle)` 占 `1.83–2.03 s`，其中 **66.5%（~1,147 ms）花在 `rewriteScript()`**：因两文件含 2 处直接 `eval()` 与 2 处动态 `import()` 跳过旧版 `awaitCache`，每条命令都冷载 `acorn` 重解析。**实测否掉 `importScripts` 代码缓存方向**（Chromium 159，6 个全新 Dedicated Worker 载入 3.63 MB）：`(0, eval)` `69.0–75.7 ms` 快于 `importScripts(blobUrl)` `91.9–102.6 ms` 与同源带 `Cache-Control`/`ETag` 的 `importScripts(httpUrl)` `90.1–115.1 ms`（Chromium 不为 Dedicated Worker 的 `importScripts` 持久化 V8 字节码，且 V8 编译仅占 8.1%）。

改后 `src/nodejs/bindings/awaitcache.ts` 将 `await`＋`import()`/`eval()` 预排序编辑模板以紧凑二进制（`H5E2`，`-1`/`-2` 占位，命中时按当前 `referrer`/`optionIndex` 实体化，整套缓存仅 `172 KiB`）落盘至 `/tmp/h5box-awaits-*`，并精简 106 位 `hashSource`（60→22 ms）与 `sourceMapURL()` 末行快路（9.2→0.002 ms）：

| 指标（Chromium 159 盒内，`@playwright/cli@0.1.25`） | 改前 | 改后 | 盒外宿主对照 |
| --- | --: | --: | --: |
| `require(coreBundle + utilsBundle)`（6.98 MB，3 次中位） | 1,830–2,030 ms（`rewriteScript` ~1,147 ms） | **626–633 ms**（`rewriteScript` 83.4 ms） | ~500 ms |
| 冷启 `open #1` / 热缓存 `open #2` | 5.56–6.21 s / 4.86–5.02 s | **3.47 s** / **2.20 s** | 1.93 s |
| `snapshot`（中位） / `close` | 2.18–2.34 s / — | **0.90 s**（0.89–0.91 s） / **0.97 s** | 0.60–0.63 s / — |
| `click e4`（常规 / 含偶发 CDP 停顿） | 2.69–2.83 s / 3.70–4.11 s | **1.48–1.56 s** / **3.05–3.07 s** | 1.12–1.20 s / — |
| `@playwright/test` 5 用例（复用 worker） | 15.4 s（单用例 0.40–0.76 s） | — | — |

注：`open` 须串行载入两份 `coreBundle`（CLI 本体＋fork 出的 `cliDaemon.js`），改后冷启 `open #1` 写完 172 KiB 缓存即供守护进程直接命中，热缓存 `open #2` 两者均命中；`click` 较 `snapshot` 多出的 ~600 ms 中约 500 ms 是 `@playwright/cli` 变更动作固有的 settle 等待。

- **提速后剩余耗时拆解（新瓶颈已是 JS 执行与进程冷启，勿误优已降至低占比的改写、起桥与 CDP 段）**：
  - `require(coreBundle + utilsBundle)` 现行 `626–633 ms`（3 次中位）：读文件＋UTF-8 解码 `51.7 ms`（`utils` 26.4 + `core` 25.3）、`rewriteScript()` `83.4 ms`（`utils` 629→48.3、`core` 518→35.1）、V8 编译 `136.3 ms`（`utils` 76.3 + `core` 60.0，已在浏览器下限）、**JS 执行与内置模块初始化 `355–426 ms`**（独立裸 `node` 合计 `673 ms`）。
  - 整条 `snapshot` `0.90 s`（`0.89–0.91 s`）：`node.jsexe` 启动 `~165 ms` ＋ CLI 引导 `72–74 ms` ＋ `require(coreBundle)` `626–633 ms` ＋ 套接字/CDP 往返 `25–41 ms`（其中 2 次 CDP 仅 `12–13 ms`）＋ 退出 `3–5 ms`。`open` 起冒充 `chrome` 到桥接 `ready` 仅 `11–62 ms`（首启 `62 ms`、热 `11 ms`）；`click` 常规 30 次 CDP 往返仅 `~100–121 ms`。

### `pywebview` 线程与 `.pth` 启动开销（盒内 CPython 3.14.10，`pywebview 6.2.1`）

- **多线程可行性**：主线程套接字循环＋`BottleServer`＋用户 `func`（10 次 `evaluate_js`）＋10 路并发 `js_bridge_call` 线程＋关窗清理全程 `2,243 ms`、无死锁。
- **`_h5box_pywebview.pth` 开销**（独立 box 各先跑 12 轮预热完成 Wasm TurboFan，测量循环内**不改写文件系统以免破坏只读镜像租约**，轮转 10 次中位）：旧版 1,506 B（`exec()` 编类、插 `meta_path[0]`）令 `python3 -c pass` 由 `69.01 ms` 增至 `76.96 ms`（**+11.51%**）、`import json, email, http.client` 由 `192.86 ms` 增至 `220.21 ms`（**+14.18%**）；现行 476 B（214 B 代码、插 `meta_path[-1]`）为 **`68.06 ms`（-1.39%）** / **`192.70 ms`（-0.08%）**，落入噪声（`-X importtime` `site` 累计由 `+8.68 ms` 降至 `+2.86 ms`，其中读取 `.pth` 固有的 `encodings.utf_8_sig` 约 1.2 ms）。

## 已知限制

1. **同站 frame 部署的死循环**：与嵌入页同站的 frame 加 DIP 守住嵌入页，但死循环页与 `frame.html` 同进程，导致盒内桌面卡死至重载（`box.exec` 与内核照常）；推荐跨站部署。
2. **同源渲染进程共享与桌面外 Portal iframe**：同源的浏览器标签页、应用窗口与桌面网页窗口共用一个 DIP 渲染进程；任一标签页死循环超时会连带停止同源全部标签页并关闭同源网页窗口。若嵌入方在桌面之外另挂同源 Portal 预览 iframe，宿主无法代为卸载，会拉住卡死进程直至嵌入方移除它。
3. **自动化/应用标签页 CSP 差异**：`.auto` 标签页追加 `'unsafe-eval'` 与代理哈希，专门断言“`eval` 被 CSP 拦截”的测试会看到 `eval` 未被拦截。
4. **DOM 截图与隔离世界近似**：SnapDOM 截图在字体抗锯齿、原生表单控件与未设 `preserveDrawingBuffer: true` 的 WebGL 画布上与真浏览器有细微差异；`Page.createIsolatedWorld` 用闭包近似，不隔离 `window` / DOM 原型改动。
5. **非 Chromium 浏览器**：Firefox 与 WebKit 无 DIP（WebKit 亦无站点隔离），页面模式死循环仍拖死嵌入页；Playwright 验收仅在 Chromium 159 跑过，`pywebview` / App Protocol v1 / 拖入 / `webview-nodejs` 在 Chromium 159 与 Firefox 159 通过端到端验收。
6. **页面模式 DIP 双向阻断直读 DOM**：Chromium 页面模式下加 DIP 后，嵌入页脚本碰 Portal iframe `contentDocument` 与盒内页面碰 `parent.document`/`top.document`/`parent.location.href` 均抛 `SecurityError`（Firefox/WebKit 无 DIP 仍可读），且网页窗口焦点拿回须退到 `setTimeout(0)`（至多漏 1 键）；通信与截屏须走 `postMessage` 或 `box.capturePortal()`。
7. **偶发 CDP 中段停顿与按需安装**：盒内 `playwright-cli click` 偶发额外 ~1–1.5 s `sockWait` 停顿（原因未查清）；Playwright 与 `pywebview` 均不打进默认镜像，按需安装。
8. **应用窗口未做项**：透明窗口、本地自签 TLS（`ssl=True`）、`window.print()`、系统托盘、桌面通知、Electron 兼容层、C 原生 webview 库与应用打包/安装分发均不做。
