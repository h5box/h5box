# 盒里的浏览器：页面宿主、桌面浏览器应用、Playwright、pywebview 与应用窗口

> 任务书：[tasks/browser.md](tasks/browser.md)。现状：**第 0 段（测量）、第 1 段（页面宿主、桌面浏览器应用与原版 `playwright-cli` / `@playwright/test`）、第 2 段（`pywebview` 后端与“装成桌面应用”）、`playwright-cli` 命令提速与第 3 段（应用窗口底层能力：公开协议 v1、多窗口／无边框拖动区／精简菜单栏／文件拖入／真桌面模态对话框／剪贴板、盒内纯 JS `webview-nodejs` 库）均已完成**（2026-12-04，东八）。

## 这是什么

让盒里的程序（以及经 `box.exec` / `box.run` 调同样命令的盒外 agent）能直接用**原版 `playwright-cli`** 与 **`@playwright/test`** 打开、操作、检查、截图盒里自己起的服务（`http://localhost:<端口>`），同时在桌面上提供一个可交互的**浏览器应用**；并让**原版 `pywebview`**（纯 Python `pip install pywebview`，不改源码）、**盒内 Node 应用**（纯 JS `webview-nodejs` 库，对齐 `Winterreisender/webview-nodejs`）以及任意本地 Web 后端（经 `h5box-webapp`）通过同一套公开带版本的应用窗口协议（`/run/h5box/browser`，`mode: 'app'`，v1）以**无地址栏、无标签页的桌面应用窗口**运行。

盒里不塞任何浏览器引擎：Playwright 照原样跑在盒里的 Node.js 运行时上，它启动的“Chromium”是一个极小的冒充程序（`toolbox chrome`），把 fd 3/4 上 NUL 分隔的 CDP JSON 转发到内核虚拟 Unix 套接字，交给屏幕里的**页面宿主**；`pywebview`、`webview-nodejs` 与 `h5box-webapp` 走同一套接字的 `mode: 'app'` 公开协议 v1；页面由宿主浏览器自己渲染，Portal 仅对浏览器/自动化/应用标签页注入**页内代理**负责脚本执行、合成键鼠、无边框拖动区、文件拖入捕获与 DOM 截图。**按需载入**：不用浏览器或应用窗口时不加载 `browser.host.js`、`desktop.browser.js`、`webwin.js`、`portal.agent.js`（0 字节、热路径零开销）。

## 怎样用

### 嵌入方

```ts
import { boot } from 'h5box';

const box = await boot({
  rootfs: '/demo/rootfs.h5img',
  jsExecutables: true, // 跑盒里的 Node / playwright-cli 需要打开
  // 推荐跨站部署 frame（见下方“安全”）；页面模式需配 web.links
  // frame: 'https://box.example.net/dist/frame.html',
});
await box.display.enable();
await box.display.attach(el, {
  desktop: { lang: 'zh-CN' },
  // 页面模式必须显式放行盒内地址；跨站 frame 模式不需要
  web: { links: () => true },
});
await box.enablePortals({ serviceWorkerUrl: '/dist/portal.sw.js' });
```

- **桌面浏览器应用**：用户在桌面双击“浏览器”图标、或从启动器打开、或经 `box.display.launch('browser.desktop')` 启动；窗口的 `kind` 为 `'browser'`。地址栏输入逻辑地址 `http://localhost:<端口>/…`，支持多标签页（`+`/`×`）、后退/前进/刷新。
- **标签页在标题栏里**（同 Chrome）：标签页与 `+` 在窗口框标题栏的左边，最小化、最大化、关闭在右边，窗口里不另占一行（工具栏是第一行）；标题栏不显示标题（任务栏按钮与框的 `aria-label` 照旧用它）。
  - 标签页与 `+` 之外的标题栏同别的窗口：拖动、双击最大化/还原、贴边；标签再多，`+` 与窗口按钮之间也总留 40 像素空的标题栏（标签页先变窄，至多到 72 像素；再多就排出标签栏，看不见的用 Tab 走到，同以前的标签栏）。
  - 点标签页切换并抬起窗口，`×` 关掉那一页，`+` 新开一页；都不拖窗口，键盘留在这扇窗口里（切换、关掉、新开之后在地址栏；点当前页而键盘本来就在窗口里时不动），不去别的窗口或桌面，键盘在嵌入页上时也拿回来。Tab 在窗口内容之后、窗口按钮之前走到标签页，Enter、空格切换（键盘留在标签页上）。
  - 没有键盘时标签栏用标题栏未聚焦的配色，选中的那页用工具栏的颜色（连着工具栏）；最大化时照旧在标题栏里；全屏没有框，也就没有标签栏，退出全屏后回来；窗口被模态框（选择框）挡着时按标签页同按标题栏（把模态框提到前面），不切换。
- **屏幕截图合成**：`box.display.screenshot()` 与 `box.display.capture()`（全屏与单窗口）会把当前可见的浏览器窗口与网页窗口的 DOM 内容按叠放顺序（z-order）合成进 PNG，不再只显示灰色占位块。全屏的图里浏览器窗口上方带它的标题栏，标签页与 `+` 在屏幕上的位置、颜色（外壳的窗口按钮不画）；单窗口的图只有窗口本身，同别的窗口（图里从不画窗口框）。

### 盒里运行原版 Playwright

```sh
# 1. 启动盒里的待测服务（例如监听 127.0.0.1:5173）
node server.js &

# 2. 原版 playwright-cli（默认走 /opt/google/chrome/chrome，无头不弹桌面窗口）
playwright-cli open http://localhost:5173/
playwright-cli snapshot
playwright-cli click e4
playwright-cli fill e5 "Ada"
playwright-cli press Enter
playwright-cli screenshot --filename=/tmp/shot.png
playwright-cli console
playwright-cli requests
playwright-cli request 2
playwright-cli tab-new http://localhost:5173/page2.html
playwright-cli tab-list
playwright-cli tab-close 1
playwright-cli goto http://localhost:5173/page2.html
playwright-cli go-back
playwright-cli eval "document.title"
playwright-cli close

# 3. 有头模式：自动弹出桌面浏览器窗口，标签页带自动化圆点，用户可直接点击与打字
playwright-cli open --headed http://localhost:5173/

# 4. 原版 @playwright/test（不改 playwright.config，默认走 ~/.cache/ms-playwright/）
npx playwright test
```

- 盒的默认环境变量（`DEFAULT_ENV`）与 `/etc/profile` 会默认带上 `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64`（若调用方在 `box.env` / 命令 `env` 中覆盖则以调用方为准），使原版 `@playwright/test` 在 `linux/wasm32` 下正常解析浏览器路径，同时不影响 `npm` 识别 `wasm32`。
- 冒充的 Chromium 入口默认已在镜像里就位：`/opt/google/chrome/chrome`（供 `playwright-cli` 默认 `channel: 'chrome'`）以及 `~/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`、`~/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`（附带 `INSTALLATION_COMPLETE`，供 `@playwright/test`）。若用户安装不同版本的 Playwright，可在对应修订号目录符号链接到 `/bin/toolbox`（或设为 `PLAYWRIGHT_MCP_EXECUTABLE_PATH=/opt/google/chrome/chrome`）。

### 盒里运行原版 pywebview 与“装成桌面应用”

镜像包含 Python（`python3.wasm` + `python3-lib.tar.gz`）时，`tools/mkrootfs.mjs` 会自动把 `h5box_pywebview.py` 装进 `/usr/lib/python3.x/`，并把极简启动钩子 `_h5box_pywebview.pth` 装进 `/usr/lib/python3.x/site-packages/`（启动时不写 `.pyc`，不与用户 `sitecustomize.py` 冲突）。在盒内按需装入**未改源码的纯 Python `pywebview`**（如 `pip install pywebview` 或离线 wheel，不进仓库也不打进默认镜像）后即可直接运行：

- 自动选中顺序：未设置 `PYWEBVIEW_GUI` 且未传 `gui=` 时，在盒内默认选中 `h5box` 后端；也可显式指定 `PYWEBVIEW_GUI=h5box` 或 `webview.start(gui='h5box')`；若显式指定其他后端（如 `PYWEBVIEW_GUI=gtk`）则不劫持，交回上游 `webview.guilib.initialize`。
- 支持接口：`create_window`（多窗口、`url=` 与 `html=`、`width`/`height`/`x`/`y`/`resizable`/`frameless`/`easy_drag`/`hidden`/`minimized`/`maximized`/`fullscreen`/`focus`/`confirm_close`/`background_color`/`menu=`）、`start()`（含 `func`、`menu=`、`http_server=True` 内置 `BottleServer`、主窗先关闭时保持事件循环直至所有窗口关闭）、`settings['DRAG_REGION_SELECTOR']` 与 `settings['DRAG_REGION_DIRECT_TARGET_ONLY']`（默认 `.pywebview-drag-region`）、`evaluate_js`（含返回值、`JavascriptException`、异步 Promise 回调）、`run_js`、`js_api`（含嵌套对象与异常传递）与 `expose()`（加载前后均可）、`set_title`、`resize`（含 `FixPoint`）、`move`、`minimize`/`maximize`/`restore`/`toggle_fullscreen`/`show`/`hide`/`destroy`、`get_current_url`/`load_url`/`load_html`、`get_cookies`/`clear_cookies`、`screens`/`active_window`、`before_load`/`shown`/`loaded`/`resized`/`moved`/`minimized`/`maximized`/`restored`/`closing`（可返回 `False` 拦截关闭）/`closed` 事件、`dom.document.events.drop` 与 `file['pywebviewFullPath']`（拖入文件只读挂载进盒后零竞态送达）、`create_file_dialog`（`OPEN`/`SAVE`/`FOLDER` 与多选/过滤器 → 桌面模态文件选择框）、`create_confirmation_dialog`（真桌面模态窗口）与 `window.alert()`（`app.messageDialog`）。

#### 验收示例（零 h5box 专属代码，盒内与真机通用）

```python
# /opt/counter-app/app.py
import os
import webview

STATE_FILE = os.path.expanduser('~/counter-state.txt')
HOME_DIR = os.path.expanduser('~')

HTML = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>Counter App</title></head>
<body>
  <h1 id="count">Count: 0</h1>
  <button id="inc">Increment</button>
  <button id="save">Save Note</button>
  <button id="open">Open Note</button>
  <p id="status">waiting...</p>
  <script>
    function ready() {
      document.getElementById('status').textContent = 'ready';
      document.getElementById('inc').onclick = async () => {
        const r = await window.pywebview.api.increment();
        document.getElementById('count').textContent = 'Count: ' + r.count;
      };
      document.getElementById('save').onclick = async () => {
        const r = await window.pywebview.api.save_note();
        document.getElementById('status').textContent = r.saved ? 'saved:' + r.saved : 'cancelled';
      };
      document.getElementById('open').onclick = async () => {
        const r = await window.pywebview.api.open_note();
        document.getElementById('status').textContent = r.content !== null ? 'loaded:' + r.content.trim() : 'cancelled';
      };
    }
    if (window.pywebview && window.pywebview.api) ready();
    else window.addEventListener('pywebviewready', ready);
  </script>
</body>
</html>"""

class CounterApi:
    def __init__(self):
        self.count = 0
        self._window = None

    def increment(self):
        self.count += 1
        with open(STATE_FILE, 'w', encoding='utf-8') as f:
            f.write(f'{self.count}\n')
        return {'count': self.count, 'path': STATE_FILE}

    def save_note(self):
        chosen = self._window.create_file_dialog(
            webview.FileDialog.SAVE, directory=HOME_DIR,
            save_filename='counter-note.txt', file_types=('Text files (*.txt)',),
        )
        if not chosen:
            return {'saved': None}
        target = chosen[0] if isinstance(chosen, (list, tuple)) else chosen
        with open(target, 'w', encoding='utf-8') as f:
            f.write(f'count={self.count}\n')
        return {'saved': target}

    def open_note(self):
        chosen = self._window.create_file_dialog(
            webview.FileDialog.OPEN, directory=HOME_DIR,
            file_types=('Text files (*.txt)',),
        )
        if not chosen:
            return {'path': None, 'content': None}
        target = chosen[0] if isinstance(chosen, (list, tuple)) else chosen
        with open(target, 'r', encoding='utf-8') as f:
            return {'path': target, 'content': f.read()}

if __name__ == '__main__':
    api = CounterApi()
    win = webview.create_window('Counter App', html=HTML, js_api=api, width=520, height=380)
    api._window = win
    webview.start()
```

- **在盒内装成桌面应用**：
  1. 写 `/usr/share/applications/counter.desktop` 与图标 `/usr/share/icons/hicolor/scalable/apps/counter.svg`，并在 `~/Desktop/counter.desktop` 建软链：
     ```ini
     [Desktop Entry]
     Type=Application
     Name=Counter App
     Exec=python3 /opt/counter-app/app.py
     Icon=counter
     SingleMainWindow=true
     ```
  2. 双击桌面图标 → 启动后端、等页面就绪再打开无地址栏窗口；窗口与图标自动归属到 `counter.desktop`（任务栏带应用图标）；再次点击图标因 `SingleMainWindow=true` 直接恢复并前置已有窗口，不重复起后端；关掉最后一个窗口后 `webview.start()` 返回，后端进程干净退出。
- **任意本地 Web 后端装成桌面应用（`/usr/bin/h5box-webapp`）**：
  对于不自带窗口 API 的普通 HTTP 服务（`httpd`、Flask、FastAPI、Express、Vite 等），可在 `.desktop` 里用内置无依赖启动器 `h5box-webapp`：
  ```ini
  [Desktop Entry]
  Type=Application
  Name=Static Note
  Exec=h5box-webapp --url http://127.0.0.1:18881/ --title "Static Note" --width 520 --height 360 -- /bin/toolbox httpd -p 18881 /srv/note
  Icon=note
  SingleMainWindow=true
  ```
  `h5box-webapp` 负责在独立进程组拉起后端命令、轮询等待本地 TCP 端口可连后再开无地址栏窗口；关窗或收到 `SIGTERM`/`SIGINT` 时向整个后端进程组发 `SIGTERM`（超时后 `SIGKILL`）并回收；后端在就绪前退出则立刻报非零退出码并弹出桌面启动失败提示。
- **在真电脑上运行同一份 `app.py`（无需修改任何代码）**：
  - **macOS**：`python3 -m pip install pywebview && python3 app.py`（使用系统 Cocoa / WKWebView，无额外系统依赖）。
  - **Windows**：`py -m pip install pywebview && py app.py`（使用系统 Edge WebView2，Windows 10/11 通常已自带 WebView2 Runtime）。
  - **Linux（Ubuntu / Debian）**：`sudo apt-get install python3-gi python3-gi-cairo gir1.2-gtk-3.0 gir1.2-webkit2-4.1 && python3 -m pip install pywebview && python3 app.py`（或装 Qt 后端 `pip install "pywebview[qt]"`）。
  - 运行后弹出原生桌面窗口，点击 Increment 会把计数写入 `~/counter-state.txt`，点击 Save Note / Open Note 弹出系统原生文件选择对话框。

### 盒里运行 Node 应用窗口库（`webview-nodejs`）

镜像包含 Node 运行时（`node.jsexe`）时，`tools/mkrootfs.mjs` 会自动将纯 JS、零外部依赖的 `userland/webview/` 安装到 `/usr/lib/node/webview-nodejs/`，在盒内任意工作目录均可直接 `require('webview-nodejs')`（CJS）或 `import { Webview, SizeHint } from 'webview-nodejs'`（ESM）。

- **选型说明**：接口对齐 **`Winterreisender/webview-nodejs`**（`webview/webview` 官方 Bindings 表登记的 Node.js 绑定，Apache-2.0，API 简洁、聚焦轻量应用窗口且与桌面侧定位一致；相比维护停滞或偏重原生二进制分发的替代品更适合直接复用上游经典示例）。盒内实现纯 JS 直连 `/run/h5box/browser`（App Protocol v1），零原生依赖、不做 Electron 兼容层。
- **兼容接口与扩展**：
  - 兼容 `Webview`、`SizeHint`（`None`/`Min`/`Max`/`Fixed`）、`title()`/`setTitle()`、`size()`/`setSize()`、`navigate()`（自动托管 `data:text/html,...`）、`html()`/`setHtml()`（内置按需回环 HTTP 服务器）、`init()`、`eval()`/`evalAsync()`、`bind(name, (w, ...args) => ...)`（同时支持同步与 `async` 函数，返回值或异常双向回传为页面 Promise）、`bindRaw()`、`unbind()`、`dispatch()`、`show()`/`start()`/`run()`（非阻塞运行在 Node 事件循环上，活跃窗口关闭归零后自动断开并干净退出）、`terminate()`/`destroy()`/`close()`。
  - 继承 `EventEmitter`（`shown`/`loaded`/`resize`/`move`/`state`/`focus`/`blur`/`closing`/`closed`/`crash`/`menu`/`drop`），并直接提供多窗口（同进程复用单条 `AppClient`）、`frameless()`、`setDragRegion()`、`setMenu()`、`move()`/`minimize()`/`maximize()`/`restore()`/`fullscreen()`/`focus()`/`hide()`/`getBounds()`/`capturePage()`、`pickFile()`/`openFileDialog()`/`saveFileDialog()`/`selectFolderDialog()`、`confirmDialog()`、`messageDialog()`、`readClipboard()`/`writeClipboard()`、`listWindows()`，以及底层 `AppClient` 与 `AppError`。

```js
// 盒内直接执行：node app.js（与 Winterreisender/webview-nodejs 写法兼容）
const fs = require('node:fs');
const { Webview, SizeHint } = require('webview-nodejs');

const w = new Webview();
w.title('Node Note');
w.size(480, 320, SizeHint.None);
w.bind('saveNote', async (_w, text) => {
  await fs.promises.writeFile('/tmp/note.txt', String(text), 'utf8');
  return await fs.promises.readFile('/tmp/note.txt', 'utf8');
});
w.html(`<!doctype html>
  <button id="save">Save</button><pre id="out"></pre>
  <script>
    document.getElementById('save').onclick = async () => {
      document.getElementById('out').textContent = await window.saveNote('hello h5box');
    };
  </script>`);
w.show();
```

## 应用窗口公开协议 v1（`/run/h5box/browser`，`mode: 'app'`）

盒内任意语言（Python、Node.js、C/Rust 等）均可通过本协议直接打开与控制桌面应用窗口；`pywebview` 后端、`webview-nodejs` 与 `h5box-webapp` 均只使用本公开协议。

1. **传输与分帧**：连接 Unix 域套接字 `/run/h5box/browser`（`AF_UNIX`、`SOCK_STREAM`），双向以 NUL 字节（`0x00`）分隔 UTF-8 JSON 帧，单帧上限 32 MiB（`BROWSER_MAX_MSG`）。
2. **握手与版本协商**：
   - 客户端首帧发送：
     ```json
     { "type": "hello", "mode": "app", "protocolVersion": 1, "pid": 42, "appId": "optional.desktop" }
     ```
     （省略 `protocolVersion` 时按 `1` 兼容。）
   - 宿主成功回复：
     ```json
     {
       "type": "ready",
       "protocolVersion": 1,
       "capabilities": [
         "multiWindow", "frameless", "dragRegion", "menu",
         "fileDrop", "fileDialog", "messageDialog", "confirmDialog", "clipboard"
       ]
     }
     ```
   - 失败回复 `{ "type": "error", "code": "<AppErrorCode>", "message": "...", "supportedVersions"?: [1] }` 后关闭连接（例如非法 JSON 回 `INVALID_HELLO`，不支持的版本回 `UNSUPPORTED_VERSION` 并附 `supportedVersions: [1]`，未挂载浏览器页面回 `NO_DISPLAY`，未开 Portal 回 `EOPNOTSUPP`，缺 `web.links` 放行回 `EACCES`）。
3. **请求／响应与事件格式**：
   - 请求：`{ "id": 1, "method": "app.<name>", "params": { ... } }`（省略 `id` 表示无需回包的通知，如 `app.allowClose`）。
   - 成功响应：`{ "id": 1, "result": { ... } }`。
   - 错误响应：`{ "id": 1, "error": { "code": "<AppErrorCode>", "message": "..." } }`。
   - 结构化错误码（`AppErrorCode`，定义于 `src/shared/browser.ts`）：`EINVAL`、`ENOENT`、`EACCES`、`EOPNOTSUPP`、`EBUSY`、`EEXIST`、`ECLOSED`、`UNSUPPORTED_VERSION`、`INVALID_HELLO`、`NO_DISPLAY`、`UNKNOWN_METHOD`、`INTERNAL`。
   - 宿主推送事件：`{ "event": "app.<name>", "params": { ... } }`。
4. **窗口–进程关系与生命周期**：
   - 单条连接构成一个 `AppSession`，可同时创建并管理多个独立窗口（以客户端指定或自动分配的 `uid` 区分）；同一进程也可同时建多条连接。
   - 内核自动沿进程树向上收集发起连接的 PID 链（最多 16 跳）传给宿主，用于将所有由该进程或其包装器打开的窗口归属到对应的 `.desktop` 图标与任务栏组。
   - 当客户端主动关闭套接字或盒内进程退出/被杀时，内核发 `close` 给页面宿主，宿主自动关闭该会话创建的**全部窗口与在途模态对话框**（不会留下僵尸窗）。
   - 设 `askClose: true` 时，用户点关闭按钮先推 `app.closing` `{ uid }`，等待客户端发 `app.allowClose` `{ uid, allow }` 决定是否真正关闭；若会话已断开则直接关闭。
5. **方法一览（v1）**：
   - 窗口管理：`app.getScreens`、`app.listWindows`、`app.createWindow`（含 `uid`/`title`/`url`/`width`/`height`/`x`/`y`/`resizable`/`frameless`/`easyDrag`/`dragSelector`/`dragDirectOnly`/`dragRegion`/`menu`/`hidden`/`minimized`/`maximized`/`fullscreen`/`focus`/`askClose`/`backgroundColor`/`bindings`/`initScripts`）、`app.closeWindow`、`app.allowClose`、`app.getBounds`、`app.getActiveWindow`。
   - 内容与桥接：`app.loadUrl`、`app.evaluateJs`（`script`, `awaitPromise`）、`app.addInitScript`、`app.addBinding`、`app.capturePage`（PNG base64）。
   - 外观与状态：`app.setTitle`、`app.resize`、`app.move`、`app.setState`（`normal`/`minimized`/`maximized`/`fullscreen`）、`app.show`、`app.hide`、`app.focus`、`app.setMenu`（支持 `action`/`submenu`/`separator` 及 `disabled`，上限 256 项、深度 4 层）、`app.setDragRegion`（`easyDrag`/`selector`/`directOnly` 或 `null` 禁用）。
   - 对话框与剪贴板：`app.pickFile`（`kind: 'open' | 'save' | 'folder'`、`multiple`、`title`、`acceptLabel`、`currentFolder`、`currentName`、`filters` → 桌面模态文件选择框）、`app.confirmDialog`（`uid`, `title`, `message`, `okLabel`, `cancelLabel` → 真桌面模态确认窗，返回 `{ ok: boolean }`）、`app.messageDialog`（`uid`, `title`, `message`, `kind: 'info' | 'warning' | 'error'`, `okLabel` → 真桌面模态消息窗）、`app.readClipboard`（`{ text: string | null }`）、`app.writeClipboard`（`{ text }`）。
6. **事件一览（v1）**：
   - `app.shown`、`app.loaded`、`app.bindingCalled`、`app.menuClicked` `{ uid, id }`、`app.filesDropped` `{ uid, paths, x, y }`（`paths` 为只读挂载在 `/run/user/0/drop/app-<N>/…` 的盒内路径，且在宿主侧排在同次 `drop` 触发的 `app.bindingCalled` 之前到达）、`app.resized`、`app.moved`、`app.stateChanged`、`app.focused`、`app.blurred`、`app.closing`、`app.closed`、`app.crashed`。

## 结构

整个链路不新增任何 Linux 系统调用，只复用现有 `AF_UNIX` 套接字、Portal Service Worker 与显示通道：

1. **冒充的 Chromium 与通用应用启动器（`userland/toolbox.c` 的 `chrome` / `webapp` applet，`src/shared/browser.ts`）**：
   - `chrome`：支持 `--remote-debugging-pipe`（以及 `--headless` / `--headless=new` / `--user-data-dir` / `--window-size` / 忽略其余未知参数并 `console.debug` 记录）；连接 `/run/h5box/browser`，发启动参数握手（`open`）并等待宿主页就绪（`ready` 或带错误消息直接退出非零），随后在 fd 3/4 与套接字之间双向转发 NUL（`\0`）分隔的 CDP JSON 帧；`--remote-debugging-port` 报清晰错误退出。
   - `h5box-webapp`（`/usr/bin/h5box-webapp -> /bin/toolbox`）：以独立进程组启动后端、轮询本地环回 TCP 端口就绪后通过 `/run/h5box/browser` 的 `mode: 'app'`（`protocolVersion: 1`）打开无地址栏应用窗，窗口关闭时发 `SIGTERM`/`SIGKILL` 清理整个后端进程组。
2. **内核桥接（`src/kernel/browser.ts`、`src/kernel/display.ts`，接入 `src/kernel/sys/net.ts`、`src/kernel/kernel.ts`）**：
   - 仅在盒内首次有进程 `connect('/run/h5box/browser')` 时按需懒安装虚拟 Unix 监听（不用浏览器或应用窗口时内核 0 套接字、0 文件节点、0 监听协程），并经 `MessagePort` 连向页面宿主（或 frame 宿主）。
   - `hello` 帧支持 `mode: 'cdp'`（默认）与 `mode: 'app'`（转发 `protocolVersion`、`ready.data` 与结构化错误帧，并等待错误帧刷出后再关连接）；内核沿 `k.procs` 收集发起进程的祖先 PID 链（`pids`，最多 16 跳）一并传给宿主，确保由 wrapper 脚本或子进程打开的应用窗口仍能准确归属到桌面启动的 `.desktop` 条目。
   - 提供三类只读/受控桥接：`readFile`（`DOM.setFileInputFiles`）、`mountDrop`（调用 `mountDisplayDrop` 复用既有 Blob 外部存储把拖入文件/目录只读挂载到 `/run/user/0/drop/app-<N>`，上限 256 项、保留最近 16 次挂载）、`readClipboard` / `writeClipboard`（接入内核 `Display` 剪贴板，页面模式与跨站 frame 模式通用且不扩 `FRAME_DISPLAY_OPS`）。
3. **页面宿主（`src/browser/host.ts` → `dist/browser.host.js`，按需懒加载）**：
   - 接到第一个浏览器/应用会话或用户打开桌面浏览器窗口时才由 `src/api/browser.ts`（或 `src/frame/frame.ts`）按需 `import()`。
   - **`mode: 'cdp'`**：维护 CDP 会话、上下文（`Target.createBrowserContext` / `disposeBrowserContext`）、标签页、历史记录、URL 门禁、子 iframe 帧树、以及 Service Worker 上报的 `Network.*` 事件翻译。
     - **无头标签页**：挂在 `position: fixed; inset: 0; overflow: hidden; opacity: 0; pointer-events: none; z-index: -1` 的隐藏容器内（`aria-hidden="true"`、`tabIndex = -1`），按视口尺寸摆放，不改用 `visibility: hidden`（实测 Chromium 在 `visibility: hidden` 容器里会抑制 `requestAnimationFrame`，导致 Playwright 点击前的 `_checkElementIsStable` 永远卡住；改用 `opacity: 0` 后完整 Chromium 与 headless shell 下 3 帧 rAF 均在 28–30 ms 内完成）。
     - **有头标签页**：直接挂进桌面浏览器窗口的 `.br-stage` 容器，切换标签只改 `opacity`/`zIndex`/`pointerEvents`，绝不重新挂载 iframe（保留页面状态与计时器）。
   - **`mode: 'app'`（App Protocol v1，pywebview / `webview-nodejs` / `h5box-webapp` 共用）**：
     - 完整实现上述 v1 协议全部 RPC 与事件；所有拖入的 Blob 一律经 `src/shared/handoff.ts`（`handedIfBlob`）在本页重新包装后再进内核 Worker。
     - **窗口内精简菜单栏**：直接渲染在应用窗口 `.web` 容器顶部 26 px 区域（支持下拉、嵌套子菜单、分隔线、禁用项、悬停切换与 Escape／遮罩关闭），零代码进 `desktop.js`/`shell.js`。
     - **真桌面模态对话框**：`app.confirmDialog` 与 `app.messageDialog` 调用 `openAppWeb({ hostTab: 'dlg:<N>', owner: displayId, resizable: false })`，复用桌面既有的模态归属（`w.over`、居中于宿主窗、遮挡盾牌、点击宿主闪烁标题栏、隐藏最小化/最大化按钮、宿主关闭时自动连带关闭），在 `attachAppWindow` 中直接挂入 `role="alertdialog"` DOM 并返回 `null`（不建 iframe，零字节进首屏包）。
     - **零重载挂载**：创建应用窗时 iframe 先处于未导航状态（`deferStart: true`），待 `webwin.js` 把 iframe 一次性挂进窗口永久 `.web` 容器（`attachAppWindow`）后再发起首次导航，避免把已加载的 iframe 搬移进 DOM 导致重刷。
   - **卡死察觉与恢复**：对活跃标签页每 1.5 s 发 `ping`、4.5 s 无 `pong` 判定渲染进程卡死；向所有受影响的同源标签页发 `Inspector.targetCrashed`、拒绝在途 CDP 调用，并把**该源全部浏览器 iframe 从 DOM 移除**并关闭同源网页窗口以立刻终止卡死的 DIP 渲染进程（详见下方 `probe-tabs.mjs` 实测）。
4. **Portal 路由与页内代理（`src/portal/sw.ts`、`src/portal/client.ts`、`src/browser/agent.ts` → `dist/portal.agent.js`）**：
   - 新增两类路由前缀：`/__portal__/.tab/<tabId>/<box>/<port>/…`（用户标签页）与 `/__portal__/.auto/<tabId>/<box>/<port>/…`（自动化与应用标签页），以及不走网络、由 SW 本地生成的 `.blank`（`about:blank`）和 `.blocked`（拦截说明页）。
   - 页内代理 `portal.agent.js` 仅注入已登记的浏览器/自动化/应用标签页（及同源子 iframe），在文档最早时机通过 `window.parent.postMessage` 传递 `MessageChannel` 与宿主建立双向通道（兼容 DIP / 跨站隔离，无需宿主直接碰 DOM）。
   - 实现必需 CDP 子集：`Runtime.{evaluate,callFunctionOn,getProperties,releaseObject,releaseObjectGroup,addBinding}`、`Page.{createIsolatedWorld,getLayoutMetrics,captureScreenshot,reload,setInterceptFileChooserDialog}`、`DOM.{describeNode,resolveNode,getContentQuads,getBoxModel,scrollIntoViewIfNeeded,setFileInputFiles,focus}`、`Input.{dispatchMouseEvent,dispatchKeyEvent,insertText}`。
   - **无边框拖动区与零竞态文件拖入**：在顶层应用文档中以 3 px 拖动阈值＋指针捕获处理 `easyDrag`／自定义选择器（默认 `.pywebview-drag-region`）/`directOnly` 拖动（自动排除交互子控件与 `.pywebview-no-drag`/`[data-no-drag]`），把相对位移回传宿主移动桌面窗口；并在 `window` 捕获阶段同步提取文件（含目录递归）先于页面冒泡监听发 `appDrop`，宿主将 `app.bindingCalled` 排在当前 `pendingDrop` 之后派发，从根上消除 `pywebview` `FilesDropped`/`pywebviewFullPath` 竞态；同时通过 `webwin.ts` 支持向未聚焦应用窗口拖入文件并合成页面 `drop` 事件。
   - 截图复用 `portal.capture.js`（SnapDOM 3.7.1，按需载入），并已合入 `capture-draw.ts` 的根元素 `display: flow-root` 修正（解决 `body` 上边距丢失导致的整页上移）。
   - **两个关键兼容细节**：
     - 盒内 `node.jsexe` 会把 `async/await` 与 `eval` 重写为 `__h5box_ac`、`__h5box_eval`、`__h5box_ie`；Playwright 用 `Function.prototype.toString()` 把回调函数发到页面执行时会带上这些调用。`portal.agent.js` 在自动化标签页的 `globalThis` 上挂不可枚举的透传桩，使原版 Playwright 无需任何修改即可运行。
     - 跨站 frame 模式下，宿主页面的键盘守卫（`watchKeyboard`）会在无头标签页调用 `element.focus()` 抢走焦点时立刻 `iframe.blur()` 把焦点还给宿主，导致 iframe 内 `document.activeElement` 退回 `<body>`。页内代理通过监听 `focusin` 与包装 `HTMLElement.prototype.focus/blur` 跟踪 `lastFocused`，使 `Input.insertText` 与 `Input.dispatchKeyEvent` 仍准确落到目标控件上。
5. **pywebview 平台后端与启动钩子（`userland/pywebview/h5box_pywebview.py`、`_h5box_pywebview.pth`）**：
   - `_h5box_pywebview.pth`（476 B，有效代码仅单行 192 B）装在 `/usr/lib/python3.x/site-packages/`，直接在 `sys.meta_path[-1]`（`PathFinder` 之前，绕开所有 builtin/frozen 模块导入）插入一个单行自引用 lambda 查找器，不调用 `exec()`、不创建类、不导入 `os`（不 import `webview` 时 0 `.pyc` 写入，端到端耗时落入测量噪声，见下方实测；且不与用户 `sitecustomize.py` 冲突）；仅当加载 `webview.guilib` 时才按需导入 `h5box_pywebview`（内部延迟绑定 `webview` 符号避免循环导入），向 `GUI_TYPES` 追加 `'h5box'` 并包装 `initialize()`。
   - `h5box_pywebview.py` 启动独立后台套接字读线程，所有用户事件回调（`before_load`、`closing` 等）在工作线程派发，确保回调中再调 `evaluate_js` / `set_title` / `create_confirmation_dialog` 绝不死锁。
   - 内置每进程回环 `_HtmlStoreServer` 托管 `html=` / `load_html()`（含 `base_uri` 静态资源），打开窗口前 `_wait_local_http_ready()` 轮询本地 TCP 端口避免与异步 `BottleServer` 竞态；通过 init script 暴露 `window.webkit.messageHandlers.jsBridge.postMessage` 转到 `Runtime.addBinding('__h5boxPywebviewBridge')`，直接复用上游 `inject_pywebview('gtkwebkit2', window)`、`api.js` 与 `js_bridge_call`。
6. **桌面浏览器、应用窗口与屏幕截图合成（`src/display/display.ts`、`webwin.ts`、`page.ts`、`png.ts`、`browser.ts`）**：
   - `desktop.browser.js` 只在打开浏览器窗口时按需加载；应用窗口复用 `kind: 'web'`（`WebContent.hostTab`）与按需的 `webwin.js`，`desktop.js` 体积 0 字节增长，自动继承任务栏图标、`SingleMainWindow=true` 切回、启动占位消除（`Apps.mapped`）、模态 `box.display.pick()` 与焦点交接。
   - 屏幕截图合成逻辑放在 `src/display/page.ts`（`screen.js`，frame 模式经 `FrameRequest` 的 `composite`/`captureWindow` 转发，且 `src/api/frame.ts` 按不可信 frame 原则仅接受 PNG 字节并重新校验），只在有可见的 `browser`/`web` 窗口时触发，按 z-order 仅替换其占位色块（`#3c4452`），保证被更高层窗口遮挡的区域不被覆盖；应用窗口的截图复用 `host.captureTabRgba()`。有框的浏览器窗口多要标题栏那 `top` 行（框的 `title` 高度，`browser.ts` 的 `capture(width, height, top)` 按标签页在屏幕上的位置与计算后的颜色画），单窗口截图不要。
   - 标签页在标题栏里：`browser.ts` 把标签栏（`.br-tabs`）交给桌面（`OwnWindow.title`），桌面经外壳的通用口子 `Shell.title(id, el)` 放进那扇窗口框的标题栏、代替标题（[display.md](display.md)“默认外壳”）；`shell.js` 里没有浏览器的代码。标签栏里只有标签页与 `+` 接指针（CSS `pointer-events`），其余是标题栏自己的：按下照旧经 `desktop.ts` 的 `onPress` 送合成器（`FromPage press`），拖动、双击、贴边与别的窗口同一条路。按在标签页、`+`、`×` 上时 `pointerdown` 抬起窗口、`mousedown` 不移焦点，点完由它自己放键盘；焦点进了标签栏算这扇窗口有键盘（[desktop.md](desktop.md)“键盘归谁”）。

## 安全

- **零出网 URL 门禁（`classifyBrowserUrl`，`src/shared/browser.ts`）**：
  - 只允许 `http://localhost:<port>/…`、`http://127.0.0.1:<port>/…` 与 `about:blank`；其余所有地址（`https://…`、非环回主机、`file://`、`javascript:`、`data:`、`chrome://` 等）均在发起任何网络请求之前被拦截，导航到本地生成的 `.blocked` 说明页，浏览器外发请求数为 0。
  - 页面内通过 Navigation API 拦截外链跳转并交回宿主门禁处理。
- **嵌入方门禁**：
  - 未调用 `box.enablePortals()` 时拒绝启动浏览器或应用窗口（`EOPNOTSUPP`）。
  - 页面模式（不用 frame）未配置 `display.attach(..., { web: { links } })` 或 `links` 拒绝时，拒绝打开页面、自动化浏览器、pywebview 与 `h5box-webapp` 应用窗口（`EACCES`）；跨站 frame 模式按既有桌面规则默认放行盒内环回地址。
- **进程隔离（Document-Isolation-Policy，独立提交 `3c8fe10`）**：
  - Portal SW 支持 `?isolate=1` 参数（`PORTAL_ISOLATION = 'isolate-and-credentialless'`），打开时由 `boxResponse()` 给所有盒内响应加 `Document-Isolation-Policy: isolate-and-credentialless` 并屏蔽盒内服务器自己发的同名头。
  - **页面模式**：加 DIP；网页窗口、应用窗口与浏览器标签页进入独立渲染进程，页面死循环不拖垮嵌入页与桌面。实测（Chromium 159）：盒内页面读 `parent.document` / `top.document` / `parent.location.href` 均抛 `SecurityError`，嵌入页也无法直读 Portal iframe 的 `contentDocument`（`postMessage` 与 `box.capturePortal()` 照常）。
  - **跨站 frame 模式（推荐）**：不加 DIP（维持站点隔离，页面在 frame 源站点进程内，嵌入页不受死循环影响）。
  - **同站 frame 模式**：加 DIP 守住嵌入页，并在控制台警告一次建议改为跨站部署（见下方已知限制）。
- **最小范围 CSP 放宽（`relaxAutomationCsp`，`src/shared/browser.ts`）**：
  - Portal **仅对已向 SW 登记的自动化/应用标签页（`.auto`）**放宽响应头的 `Content-Security-Policy`：只在 `script-src`（没有 `script-src` 时改 `default-src`）追加 `'unsafe-eval'` 与当前 `portal.agent.js` 字节的 SHA-256 哈希（若存在 `script-src-elem` 则只在其中追加代理脚本哈希，不加 `'unsafe-eval'`），其余所有指令（如 `worker-src 'none'`、`connect-src`、`img-src`、`frame-src` 等）原封不动。
  - **用户自己开的浏览器标签页（`.tab`）与普通网页窗口完全不改 CSP**。
- **文件选择框与 frame 门禁**：`app.pickFile` 走既有的内核 `display('pick', …)` 弹出桌面模态选择框，应用只能获得用户在桌面确认的盒内路径；`FRAME_DISPLAY_OPS` 仅放行 `openAppWeb`（维持拒绝 `info` 等宿主页专有调用）。
- **frame 沙箱与表单**：`src/api/frame.ts` 的 `sandbox` 含 `allow-forms`（`allow-scripts allow-same-origin allow-downloads allow-forms`），使 frame 模式下的网页窗口、应用窗口与浏览器标签页里 `<form>` 提交给盒内服务和 `onSubmit`（如 React 表单）照常工作；同时 `src/frame/protocol.ts` 将 frame 文档自身的 CSP 由 `form-action 'none'` 改为 `form-action 'self'`，且 `default-src 'self'`（含 `frame-src` 回落）与沙箱规则（无 `allow-popups`、无顶层导航）一起约束**无页内代理的普通桌面网页窗口**：实测 Chromium 159 与 Firefox 159 下，普通网页窗口中 `action` 指向盒外地址的表单（`_self` POST/GET、`_blank`、`_top`、`_parent`）提交后外发请求数均为 0，指向盒内地址的表单与 `onSubmit` 照常生效。

## 测试与数字

### 测试清单

- **单元测试**：
  - `tests/unit/browser.test.ts`：URL 分类与拦截、`parseChromeArgs`、CSP 放宽规则（`script-src` / 回落 `default-src` / `script-src-elem` / 不动其余指令 / 幂等）、App Protocol v1 版本号与能力清单。
  - `tests/unit/display.test.ts`：`host-managed app windows (openAppWeb)`（无地址栏应用窗、`pid`/`app`、无边框/不可缩放、`FromPage title/close`、`hidden` 切换、`askClose` 拦截与确认，以及 `openAppWeb({ owner })` 真桌面模态窗居中、遮挡、点击宿主闪烁、`ENOENT`/`EBUSY`/`EINVAL` 与随宿主关闭）。
  - `tests/unit/portal.test.ts`：`?isolate=1` 与 DIP 头、屏蔽盒内服务器同名头、自动化/用户标签页路由、仅对已登记 `.auto` 标签页放宽 CSP、`.blank`/`.blocked` 本地页。
  - `tests/unit/frame.test.ts`：同站/跨站判断与 cookie 探测、`allow-forms` 沙箱与 `form-action 'self'` 策略、未放行 `display('info')` 等。
  - `tests/unit/session-bus.test.ts` 与 `tests/unit/shell-files.test.ts`：打包体积上限守卫（`display.js <= 47 300 B`、`desktop.js <= 28 000 B`）。
  - `tests/unit/nodejs.test.ts`：二进制持久化改写缓存（`encodeCachedEdits`/`decodeCachedEdits` 含动态 `import()` / 直接 `eval()` 占位标记、损坏/超大头字段安全回退、`hashSource` 按模式区分）与 `applyEdits` 预排序/列号映射。
- **集成测试**：
  - `tests/integration/browser.test.ts`：内核 `/run/h5box/browser` 按需懒安装桥接、冒充 `toolbox chrome` 经 fd 3/4 双向透传 NUL 帧（含 400 KB 大帧）、`readFile` 桥接、并发会话与关闭清理；**不经 `pywebview` 的直接 App Protocol v1 集成测试**（`INVALID_HELLO`、`UNSUPPORTED_VERSION`、`protocolVersion: 1` 协商、`mountDrop` 只读挂载与越界拒绝、`Display` 剪贴板往返、多窗口与结构化错误码）；以及**盒内纯 JS `webview-nodejs` 库集成测试**（从 `/usr/lib/node/webview-nodejs` 同时验证 CJS `require` 与 ESM `import`，`html()`/`data:` URL、同步/异步 `bind` 与异常传递、`bindRaw`、多窗口、菜单/拖入/关闭拦截事件、对话框与剪贴板）。
  - `tests/integration/nodejs-codecache.test.ts`：跨进程持久化脚本改写缓存（`await`＋`AsyncLocalStorage`、动态 `import()`、直接 `eval()` 与嵌套 `eval(await ...)`）、相同字节在不同目录复用同一缓存条目的同时按当前路径实体化 `referrer`、`vm.Script` 模式位隔离与损坏缓存文件回退。
  - `tests/integration/pywebview.test.ts`：`h5box-webapp`（含 `protocolVersion: 1`）完整启停与后端提前退出快败；盒内真实 CPython 3.14.10 运行**未改源码的 `pywebview 6.2.1`**（第 2 段全接口/事件/对话框/`BottleServer`，以及第 3 段多窗口、主窗先关闭保活、动态建窗、`menu=` 嵌套子菜单与工作线程回调、`frameless`/`easy_drag`/自定义选择器且忽略 `pywebviewMoveWindow`、`FilesDropped`/`pywebviewFullPath` 与 `window.alert()` 走 `app.messageDialog`）。
- **浏览器 e2e 测试**：
  - `tests/e2e/steps/55-frame.mjs`：验证 `frame.html` 的 `form-action 'self'` 拦截指向外部地址的表单提交（零请求）。
  - `tests/e2e/steps/56-portal-isolation.mjs`：完整 Chromium 159 下页面模式 DIP 隔离与 DOM 不可达、死循环不拖垮嵌入页并关窗恢复、跨站 frame 无 DIP 无警告、同站 frame 警告一次＋带 DIP＋死循环不拖垮嵌入页。
  - `tests/e2e/steps/99-display-webwin.mjs`：新增 frame 模式下**普通网页窗口（无 `portal.agent.js`、默认 `enablePortals()`）**的表单边界步骤——`action` 指向盒外地址（`_self` POST/GET、`_blank`、`_top`、`_parent`）提交后均发 0 请求，盒内表单与 `onSubmit` 照常，在 Chromium 159 与 Firefox 159 下均通过。
  - `tests/e2e/steps/99-display-browser.mjs`：零字节懒加载、桌面浏览器应用全功能（页面与跨站 frame 两种模式）、标签页在标题栏里（Chromium 页面与 frame、Firefox 页面：在标题栏的带里、窗口按钮前留 40 像素，空处拖动与双击，点标签页、`+`、`×` 键盘留在窗口里，Tab 与 Enter，未聚焦的配色，14 个标签页，模态选择框下，最小化、全屏、关闭不留东西）、URL 门禁零出网、frame 模式表单、全屏（带标题栏的标签页）与单窗口 DOM 截图合成、安全门禁、原版 `playwright-cli` 完整 18 条无头验收序列＋有头点击联动、原版 `@playwright/test` 5 用例、严格 CSP 仅放宽自动化标签页、死循环下嵌入页响应＋心跳触发崩溃＋同源网页窗口清理＋新会话恢复。
  - `tests/e2e/steps/99-display-pywebview.mjs`：零字节懒加载、未改源码 `pywebview 6.2.1` 计数器应用装成桌面图标（页面模式与跨站 frame 模式）与 `h5box-webapp` 桌面图标启停及安全门禁。
  - `tests/e2e/steps/99-display-appwin.mjs`：第 3 段端到端验收（**Chromium 159 与 Firefox 159 均通过**）：
    1. 直接 App Protocol v1（不经 `pywebview`）：版本协商拒 v99、双窗与 `listWindows`、无边框拖动区真实鼠标拖动、窗口内精简菜单栏与嵌套子菜单点击、真桌面模态 `confirmDialog`（遮挡盾牌、点击宿主保焦、Escape 取消与 OK 确认）与 `messageDialog`、Save/Open/Folder 文件选择框、与 `box.display` 互通剪贴板。
    2. 应用窗口文件拖入（Chromium 真实 CDP `Input.dispatchDragEvent` 覆及页面模式与跨站 frame 模式；Firefox 页面模式 `DataTransfer` 拖入；并均测未聚焦窗口 `.web` 拖入）：只读挂载到 `/run/user/0/drop/app-<N>/…`、内容逐字节一致、写入被拒。
    3. 未改源码 `pywebview 6.2.1` 第 3 段能力：多窗口、嵌套 `menu=` 回调、无边框 `.pywebview-drag-region` 真实拖动、`FilesDropped` / `pywebviewFullPath` 在 Python 读取拖入文件内容、真模态确认框与文件夹选择框。
    4. 盒内 Node `webview-nodejs` 经典示例：点击按钮触发 `w.bind` 读写盒内真实文件、同步剪贴板、更新页面 DOM 并干净退出。
- **夹具**（不入库第三方源码）：
  - `tests/fixtures/playwright/package.json` 与 `package-lock.json`（`node tools/nodejs/fetch-fixtures.mjs playwright`）。
  - `tests/fixtures/pywebview/manifest.json`（钉死 `pywebview 6.2.1`、`bottle 0.13.5`、`typing_extensions 4.16.0`、`proxy_tools 0.1.0` 的 PyPI URL 与 SHA-256，`node tools/nodejs/fetch-fixtures.mjs pywebview`，缺省时相关测试自动跳过）。

### 产物体积（`gzip -9`，实测）

| 产物 | `main`（`dd6c189`） | 第 1 段后 | 第 2 段后 | 第 3 段后（`npm run build`） | 上限 / 说明 |
| --- | --: | --: | --: | --: | --- |
| `dist/h5box.js` | — | — | 39 418 B | **39 423 B**（raw 108 808 B） | 首屏基本不变（+5 B gz） |
| `dist/display.js` | 46 893 B（测构建 47 179 B） | 46 895 B（测构建 46 868 B） | 47 083 B（测构建 47 054 B） | **47 188 B（测构建 46 944 B）** | ≤ 47 300 B（测构建比第 2 段小 110 B，**余量 356 B**） |
| `dist/display.png.js` | —（原在 `display.js` 内） | 870 B（raw 1 597 B） | 1 274 B | **1 274 B**（raw 2 429 B） | 仅首次 `capture()`/`screenshot()` 按需载入 |
| `dist/desktop.js` | 27 211 B（测构建 27 436 B） | 27 761 B（测构建 27 736 B） | 27 761 B | **27 761 B（测构建 27 736 B）** | ≤ 28 000 B（首屏 **0 B 增长**，余量 264 B） |
| `dist/screen.js` | — | 12 496 B（raw 34 737 B） | 12 570 B | **12 570 B**（raw 35 093 B） | 首屏 **0 B 增长** |
| `dist/shell.js` | — | — | 3 148 B | **3 148 B**（raw 7 960 B） | 首屏 **0 B 增长** |
| `dist/webwin.js` | — | — | 3 347 B | **4 220 B**（raw 9 929 B） | 按需载入（含未聚焦窗口拖入与对话框焦点路由） |
| `dist/browser.host.js` | 新增（按需） | 10 285 B（raw 28 550 B） | 13 566 B | **17 616 B**（raw 53 437 B） | 按需载入（抽离 `portal/tab.ts` 与 `portal/const.ts`，不再重复打入 `portal/client.ts`） |
| `dist/desktop.browser.js` | 新增（按需） | 3 662 B（raw 9 448 B） | 3 662 B | **3 662 B**（raw 9 448 B） | 不用浏览器时 0 B 载入 |
| `dist/portal.agent.js` | 新增（按需） | 10 023 B（raw 28 384 B） | 10 111 B | **11 624 B**（raw 33 385 B） | 仅注入浏览器/自动化/应用标签页（含拖动区与拖入捕获） |
| `h5box-dist-0.8.0.tar.gz` | — | — | — | **4 185 451 B** | ≤ 4 MiB（`4 194 304 B`，余量 **8 853 B**，`pack-dist.test.ts` 通过） |
| `userland/bin/toolbox.wasm` | 85 295 B raw | 91 650 B raw | 105 397 B raw | **105 413 B raw**（34 674 B `gzip -9`） | 第 3 段 `h5box-webapp` 握手带 `protocolVersion: 1`；`clang-20` 可复现编出 |

- **标签页进标题栏**（`node scripts/build.mjs`，`gzip -9`，之前是 origin/main 的 00e8384）：`desktop.browser.js` 3 654 → 4 097 B（按需），`shell.js` 3 144 → 3 283 B，`screen.js` 12 557 → 12 634 B，`desktop.js` 27 531 → 27 610 B（≤ 28 000 B），`h5box.js` 不变（39 310 B）；发布件 `h5box-dist-0.8.0.tar.gz` 4 186 026 → 4 189 954 B（≤ 4 MiB，余量 8 278 → 4 350 B，多出的约八成在这四个脚本的源码映射里：映射带着源码）。
- **`display.js` 体积拆解**：相对主干 `dd6c189`（测构建 136 557 B raw / 47 179 B gz-9），第 1 段将 PNG 编码器拆进 `dist/display.png.js` 降至 46 868 B；第 2 段将截图裁剪/缩放一并移进 `dist/display.png.js` 保持在 47 054 B；第 3 段在 `openAppWeb` 支持 `owner` 模态归属的同时抽取与 `pick()` 共用的 `modalOwner()` / `centerOver()` 并合并 `refresh()` 的 `modal` 序列化，使测构建进一步降至 **46 944 B**（距 47 300 B 上限留出 **356 B** 余量）。
- **`userland/bin/toolbox.wasm` 工具链与可复现验证**：
  - 编译工具链：Ubuntu 24.04 x86_64 宿主上的 `clang-20`（`Ubuntu clang version 20.1.2 (0ubuntu1~24.04.3)`，包 `clang-20=1:20.1.2-0ubuntu1~24.04.3`）＋ `lld-20`（`Ubuntu LLD 20.1.2`，包 `lld-20=1:20.1.2-0ubuntu1~24.04.3`）＋ 仓库锁定的 `binaryen 132.0.0`（与 [architecture.md](architecture.md) 约定的 `clang 20 / 20.1.2` 一致）。
  - 干净重编两次校验（`rm -f userland/bin/toolbox.wasm && node tools/build-programs.mjs toolbox` 连续执行两次）：产物均为 `105 413 bytes`（`asyncified for wali.SYS_fork; signal poll at 668 loops`），两次 SHA-256 完全一致并与提交文件一致：
    `54f111eec8efa6161dd398cdbec96a63aac657b5a14e57bab7f3a2860c783409`。

### 盒内 Python 线程撑住 pywebview、`.pth` 启动开销、第 2–3 段桌面应用实测

- **多线程可行性实测**（先于实现前，盒内 `python3.wasm` / CPython 3.14.10 + 未改源码 `pywebview 6.2.1`）：主线程套接字循环 + `BottleServer` 守护线程（`http_server=True`）+ 用户 `func` 线程（连续 10 次 `evaluate_js` 往返）+ 10 路并发 `js_bridge_call` 工作线程累加调用 `js_api.inc(1..10)`（和 55）+ 窗口关闭清理，全程 **2 243 ms**、`exit 0`，无死锁无丢事件。
- **`_h5box_pywebview.pth` 启动开销实测（10 次取中位数，盒内 `demo/rootfs.h5img` / CPython 3.14.10）**：
  - 测试方法：分别启动独立预热的 box（各先跑 12 轮完成 V8 Wasm TurboFan 编译，测量循环内不改写文件系统以免破坏只读镜像租约），轮转顺序各跑 10 次取中位数；旧版（`22efeba`，1 506 B `exec()` 编译类定义并插在 `sys.meta_path[0]`）慢 **+11.51% / +14.18%**（明显超过 3%），精简为单行自引用函数查找器（476 B，有效代码 192 B，插在 `sys.meta_path[-1]`）后降回测量噪声内（**< 3%**）：

| 命令（盒内 `python3`，10 次中位数） | 无 `.pth`（基准） | 旧 `exec()` `.pth`（1 506 B） | 精简后 `.pth`（476 B，现行） |
| --- | --: | --: | --: |
| `python3 -c pass` | **69.01 ms** | 76.96 ms（+7.95 ms，**+11.51%**） | **68.06 ms**（-0.96 ms，**-1.39%**） |
| `python3 -c "import json, email, http.client"` | **192.86 ms** | 220.21 ms（+27.35 ms，**+14.18%**） | **192.70 ms**（-0.16 ms，**-0.08%**） |

  - CPython 内部 `-X importtime` 同样验证：`site` 累计耗时由旧版 `+8.68 ms`（`15.34 → 24.02 ms`）降至现行 `+2.86 ms`（其中 CPython 读取 `.pth` 时固有的 `encodings.utf_8_sig` 约 1.2 ms），端到端相对差异稳定落在 3% 门槛以内。
- **Node 集成测试**：
  - `tests/integration/browser.test.ts`：CDP 桥接（3 用例）＋直接 App Protocol v1（版本协商、只读拖入挂载、Display 剪贴板）＋盒内纯 JS `webview-nodejs` 库（CJS/ESM、bind/eval/html/多窗口/事件/对话框/剪贴板），**5/5 通过**（3.0 s）。
  - `tests/integration/pywebview.test.ts`：`h5box-webapp`（2 用例）＋未改源码 `pywebview 6.2.1` 第 2 段与第 3 段能力（2 用例），**4/4 通过**（24.7 s）。
- **浏览器端到端验收**：
  - `tests/e2e/steps/99-display-pywebview.mjs`：Chromium 159（7/7 通过、0 错）；Firefox 159（6/6 通过、0 错）。
  - `tests/e2e/steps/99-display-appwin.mjs`（第 3 段全量验收）：
    - **Chromium 159.0.8154.6**（**8/8 通过，控制台 0 错**）：直接 App Protocol v1（**2.45 s**）、文件拖入页面模式（**1.69 s**）、文件拖入跨站 frame 模式（**1.66 s**）、`pywebview` 第 3 段能力（**7.79 s**）、Node `webview-nodejs` 读写盒内文件示例（**1.61 s**）。
    - **Firefox 159.0**（**7/7 通过，控制台 0 错**）：直接 App Protocol v1（**3.38 s**）、文件拖入页面模式（**2.23 s**）、`pywebview` 第 3 段能力（**8.80 s**）、Node `webview-nodejs` 示例（**2.58 s**）。

### 同源双标签 / 同源网页窗口死循环（`prototypes/browser/probe-tabs.mjs` 与完整 Chromium 159 实测）

完整 Chromium 159、页面模式＋DIP 下：

1. **双标签页（Tab A 死循环 + Tab B）**：

| 阶段 | 嵌入页 | 标签页 B / 新标签页 | 卡死渲染进程（`ps`） |
| --- | --- | --- | --- |
| 死循环中 | 20 ticks/s | Tab B `TIMEOUT` | 单一 DIP 进程吃满一核（77.8% CPU） |
| **只关 Tab A** | 21 ticks/s | Tab B 与新开同源 Tab C 仍 `TIMEOUT` | **进程不退出**（87.6% CPU） |
| **关掉该源全部标签页** | 20 ticks/s | 随后新开 Tab D **144–171 ms** 即响应（20 ticks/s） | 卡死进程立即消失，起全新进程 |

2. **同时开着同源网页窗口（`Type=Link`）＋浏览器标签页死循环**：

| 处理方式 | `crashOrigin()` 后卡死渲染进程 | 网页窗口 | 随后新开浏览器标签页 / 重开网页窗口 |
| --- | --- | --- | --- |
| **仅移掉浏览器 iframe（改前）** | **不退出**（CPU 61.1% → 83.6% → 90.3%） | 仍在 DOM 且继续 `timeout` | **加载不了**（被拉进同一卡死进程） |
| **一并卸掉并关闭同源网页窗口（现行）** | **立即退出**（渲染进程数 4 → 3，卡死 PID 消失） | 同步卸 iframe 并关闭窗口 | 新标签页 **3 ms** 响应，重开网页窗口 **2 ms** 响应（全新 DIP 进程） |

结论：`src/browser/host.ts` 的 `crashOrigin()` 在心跳 4.5 s 超时后，除移除该源全部浏览器 iframe 并发 `Inspector.targetCrashed` 外，经 `onOriginCrash` 同步调用 `screen.crashWebWindows()`（`webwin.crashAll()`）卸掉并关闭桌面内同源的网页窗口，确保卡死渲染进程立即退出、后续新会话与重开的网页窗口都在全新渲染进程中秒级恢复。

### 盒内 `playwright-cli open` / `snapshot` / `click` 时间分解（实测）

环境：4 核云主机，Chromium 159 内跑完整 h5box 内核（`demo/rootfs.h5img`，`jsExecutables: true`，`@playwright/cli@0.1.25` / `playwright-core@1.66.0-alpha-2026-11-18`）：

1. **冷启动 `playwright-cli open`**：

| 阶段 | 盒内实测 | 盒外宿主机对照 | 占比 / 说明 |
| --- | --: | --: | --- |
| 裸 `node -e "1"` | 212–318 ms | — | 进程启动基准 |
| **1. 客户端载入 `playwright-core`**（`require(coreBundle.js)`） | **2.15–2.35 s**（`--version` 2.68–2.73 s） | 509–541 ms（`--version` 619–653 ms） | **~44–49%**；6.4 MB 打包体在 `node.jsexe` 下解析与 AST `await`/CJS 重写约 4.4× 慢于宿主 |
| **2. 启动守护进程 `cliDaemon.js`**（二次载入 `coreBundle.js`＋监听 Unix socket） | **2.3–2.9 s** | ~0.5 s | **~41–46%**；两份 `coreBundle.js` 串行载入合计 5.0–5.6 s，占 `open` 总耗时的 ~90% |
| **3. 起冒充的 Chromium**（`/opt/google/chrome/chrome` → 桥接 `ready`） | **11–62 ms**（首启 62 ms，热 11 ms） | — | **< 1%**；到收到 `Browser.getVersion` 仅隔 6–10 ms |
| **4. 首次建上下文＋建标签＋导航加载＋首次 `snapshot`** | **560–616 ms** | — | **~10%**（`createBrowserContext` 43–50 ms、`createTarget` 77–87 ms、导航到 `load` 285–322 ms、首次 `snapshot` 到退出 146–151 ms） |
| **冷启动 `playwright-cli open` 全程** | **5.56–6.21 s**（热缓存 4.86–5.02 s） | 1.93 s（全程，真 Chromium） | 两次冷启动实测 `5559 ms`、`6208 ms` |
| `@playwright/test` 5 用例整套（复用同一 worker） | 15.4 s（单个用例 0.40–0.76 s） | — | 无需每步重载 `coreBundle.js` |

2. **热守护进程下的单条 `playwright-cli snapshot` 与 `playwright-cli click`（对测试首页 `Test Home`）**：

| 阶段 | `snapshot`（盒内） | `click e4`（盒内） | 盒外宿主机对照 | 说明 |
| --- | --: | --: | --: | --- |
| **1. `node.jsexe` 启动＋CLI 入口到 `require(coreBundle.js)`** | **234–245 ms** | **233–245 ms** | ~50 ms | 其中裸 `node.jsexe` 启动 ~165 ms，CLI 引导 ~72 ms |
| **2. 客户端载入 `playwright-core`**（`require(coreBundle.js)`） | **1.83–2.03 s**（~86%） | **1.85–2.09 s**（常规 ~70%） | ~500 ms | 每次子命令新起 Node 进程均重新解析 6.4 MB `coreBundle.js` |
| **3. 连 `cliDaemon.js` Unix 套接字并发送请求** | **15–17 ms** | **16–18 ms** | < 5 ms | 复用已运行的守护进程，不再起守护进程或浏览器 |
| **4. CDP 往返＋页内执行** | **12–13 ms**（2 次 CDP 响应，间隔 4–5 ms） | **常规 121 ms**（30 次 CDP 响应）；偶发中段多出 **~1.0–1.1 s** 停顿 | ~50–70 ms | `click` 含定位、稳定检查、滚入视口、`getContentQuads`、`dispatchMouseEvent` |
| **5. `@playwright/cli` 动作后等待＋自动快照** | — | **~510–530 ms**（含 500 ms 等待＋2 次快照 CDP 3–16 ms） | ~520 ms | `@playwright/cli` 对变更动作内置 500 ms settle 等待再自动拍快照（盒外 `click` 比 `snapshot` 多 ~520 ms 同理） |
| **6. IPC 回包＋输出 stdout＋客户端退出** | **7–12 ms** | **7–16 ms** | < 10 ms | — |
| **单条命令全程（未改路径 3 次实测）** | **2.18–2.34 s**（`2183 / 2252 / 2282 / 2299 / 2307 / 2344 ms`） | **常规 2.69–2.83 s**（`2686 / 2814 / 2828 ms`）；含偶发 1 s 停顿时 **3.70–4.11 s**（`3748 / 3806 / 3703 / 4046 / 4105 ms`） | `snapshot` **602–628 ms**；`click` **1 121–1 203 ms** | 第 1 段基线（改前） |

3. **`playwright-cli` 命令提速（`feat/browser-cli`，只动 `src/nodejs/`、不改 Playwright、首屏包 0 B 增长）**：
   - **根因拆解（Chromium 159 盒内，非重叠 3 次中位数）**：`require(coreBundle.js)`（3.63 MB）内部嵌套 `require('./utilsBundle')`（3.35 MB），合计 6.98 MB。改前耗时约 1.72–2.03 s，其中 **66.5% 花在 `rewriteScript()`** 而非 V8 编译：
     - `coreBundle.js` 含 2 处直接 `eval()`（与 9 814 处 `await` 改写）、`utilsBundle.js` 含 2 处动态 `import()`（与 1 227 处 `await` 改写）；原 `src/nodejs/bindings/esm.ts` 在 `imports` 为真时一律跳过持久化 `awaitCache`，导致每条子命令都冷载入 `acorn` / `acorn-walk` 并重解析全部 6.98 MB 源码。
   - **浏览器代码缓存实测（Chromium 159，6 个全新 Dedicated Worker 载入 3.63 MB `coreBundle.js`）**：
     - `(0, eval)(src)`：**69.0–75.7 ms**；
     - `importScripts(blobUrl)`：**91.9–102.6 ms**（更慢，无 V8 代码缓存）；
     - `importScripts(httpSameOriginUrl)`（带 `Cache-Control: public, max-age=3600` ＋ `ETag`）：**90.1–115.1 ms**（仍慢于 `eval`，实测 Chromium 159 不为 Dedicated Worker 的 `importScripts` 持久化 V8 字节码，且 V8 编译本身仅占 8.1%，不是主要瓶颈）。
   - **实现改动（`src/nodejs/`）**：
     - 通用化持久化改写缓存（`src/nodejs/bindings/awaitcache.ts`、`src/nodejs/bindings/esm.ts`）：把 `await` 与 `import()`／直接 `eval()`／`vm` 间接 `eval` 的预排序编辑模板统一按 `(hashSource(src, mode), length, mode)` 落盘到 `/tmp/h5box-awaits-*`；改为紧凑二进制格式（`H5E2` 字符串表＋12 B 定长记录，整套 `playwright-cli` 全部缓存仅 **172 KiB**，`coreBundle.js` 116 KiB、`utilsBundle.js` 15 KiB），动态 `import()`／`eval()` 以 `-1`/`-2` 占位并在命中时按当前进程的实际 `referrer` 与 `optionIndex` 实体化，读盘校验头字段与偏移边界，损坏时安全回退 `acorn`。
     - 改写热路径精简：单遍双字打包 106 位 `hashSource`（7 MB 60 ms → 22 ms）加单槽 miss 复用；`esm.ts` 去掉 `inVm === false` 时的二次 7 MB 正则扫描；`edits.ts` 预排序入缓存、`copy()` 去掉重复 `lastIndexOf('\n')` 与尾段扫描、无 `file` 快速路径；`modules.ts` 的 `sourceMapURL()` 改为仅检查末尾非空行（7 MB 9.2 ms → 0.002 ms）。

| `require(coreBundle.js)`＋`utilsBundle.js`（6.98 MB，盒内独立拆解 3 次中位数） | 改前（冷 `acorn`） | 改后（热二进制改写缓存） | 变化 |
| --- | --: | --: | --- |
| 读文件＋UTF-8 解码（`utils` 26.4 ms + `core` 25.3 ms） | ~52 ms（3.0%） | **51.7 ms** | 不变 |
| `rewriteScript()`（`utils` 629 → 48.3 ms；`core` 518 → 35.1 ms） | **~1 147 ms（66.5%）** | **83.4 ms** | **-1 064 ms（~13.8×）** |
| V8 编译（`(0, eval)`：`utils` 76.3 ms + `core` 60.0 ms） | ~140 ms（8.1%） | **136.3 ms** | 不变（已在浏览器下限） |
| JS 执行（含所依赖内置模块初始化；`playwright-cli` 入口已预热常用内置模块） | ~384 ms（22.3%） | **355–426 ms** | 进程内 `coreBundle` 总计 **626–633 ms**（独立裸 `node` 673 ms） |
| **合计 `require(coreBundle.js)`（含嵌套 `utilsBundle.js`）** | **1 830–2 030 ms** | **626–633 ms** | **-1.2–1.4 s（~3.0×）** |

| 原版 `playwright-cli` 端到端（Chromium 159，未改路径） | 改前（第 1 段） | 改后（`feat/browser-cli`） | 盒外宿主机对照 | 改后分阶段说明 |
| --- | --: | --: | --: | --- |
| **冷启 `open #1`**（空缓存目录） | 5.56–6.21 s | **3.47 s**（`3 473.5 ms`） | 1.93 s | CLI 冷解析写入 172 KiB 缓存，紧接着 fork 的 `cliDaemon.js` 直接命中（省去第二遍 7 MB 解析） |
| **热缓存 `open #2`**（关后重开） | 4.86–5.02 s | **2.20 s**（`2 195.8 ms`） | 1.93 s | CLI 与守护进程双双命中缓存，接近宿主机真 Chromium |
| **`snapshot`**（5 次未改路径） | 2.18–2.34 s | **0.89–0.91 s**（`907 / 904 / 896 / 891 / 886 ms`，中位 **895.6 ms**） | 0.60–0.63 s | 进程与 `node.jsexe` 启动 ~165 ms＋CLI 引导 72–74 ms＋`require(coreBundle)` **626–633 ms**＋套接字/CDP 往返 25–41 ms＋退出 3–5 ms（**~2.5× 提速，稳在 1 s 内**） |
| **`click e4`**（常规，5 次中无偶发停顿） | 2.69–2.83 s | **1.48–1.56 s**（未改 `1 533 / 1 531 ms`，加探针 `1 565 / 1 476 ms`） | 1.12–1.20 s | 比 `snapshot` 多 ~600 ms（含 Playwright 固有 500 ms settle 等待＋约 100 ms 30 次 CDP 动作），**降 ~1.2 s** |
| **`click e4`**（含偶发 CDP 停顿） | 3.70–4.11 s | **3.05–3.07 s**（`3 066 / 3 046 / 3 054 ms`） | — | 客户端 `require(coreBundle)` 仍仅 658 ms；额外 ~1.5 s 在 `sockWait`（2.10 s），属既有的偶发中段停顿 |
| **`close`** | — | **0.97 s**（`969.8 ms`） | — | 与 `snapshot` 同量级 |

### `box.capturePortal()` 上边距修正（独立提交 `cecc821`）

复测确认 `src/portal/capture-draw.ts`（SnapDOM）画带 `body { margin-top }` 的页面时整页上移了 `margin-top` 的距离；画前给根元素临时加 `display: flow-root`（原样式随后恢复）即消除位移，单测（`tests/unit/capture.test.ts`）与浏览器测试（`tests/e2e/steps/42-portal-capture.mjs`）均已验证。

## 已知限制

1. **同站 frame 部署的死循环**：`boot({ frame })` 若与嵌入页同站，Portal 会加 DIP 守住嵌入页，但死循环页面与 `frame.html` 落进同一进程，会导致**盒内桌面卡死直到重载**（`box.exec` 与内核照常）；frame 启动发现同站会在控制台警告一次，**建议把 frame 部署在独立站点上**。
2. **同源标签页与网页窗口共享渲染进程**：同一个源下打开的多个浏览器标签页、应用窗口与桌面网页窗口在 Chromium 中共用同一个 DIP 渲染进程；其中一个浏览器标签页死循环时，心跳超时会一并停止该源全部浏览器标签页并关闭同源桌面网页窗口以立即杀掉卡死进程（用户可点击“刷新”或重新打开）。若嵌入方自己在桌面之外另挂了同源的 Portal 预览 iframe，宿主无法代为卸载，也会拉住该渲染进程直到嵌入方移除该 iframe。
3. **自动化与应用标签页的 CSP 差异**：真实 Chromium 的 CDP 执行不受页面 CSP 限制；本实现依赖页内代理脚本执行 Playwright 与 pywebview 注入脚本，因此仅对自动化/应用标签页在 `script-src`（无则 `default-src`）追加 `'unsafe-eval'` 与页内代理 SRI 哈希（其余指令不动，用户标签页与普通网页窗口不改）。若目标站点在测试中专门断言“`eval` 必须被 CSP 拦截”，在自动化标签页里会看到 `eval` 未被拦截。
4. **DOM 截图近似**：`Page.captureScreenshot` 与屏幕浏览器/网页/应用窗口截图合成均基于 SnapDOM，文字抗锯齿、原生表单控件外观、以及未设 `preserveDrawingBuffer: true` 的 WebGL 画布与真浏览器截屏存在细微差异。
5. **隔离世界近似**：`Page.createIsolatedWorld` 通过闭包绑定近似，不隔离对 `window` / DOM 原型的修改。
6. **非 Chromium 浏览器**：Firefox 与 WebKit 不支持 DIP（WebKit 亦无站点隔离），页面模式下页面死循环仍会拖死嵌入页；第 1 段以 Chromium 为准，第 2–3 段（`pywebview`、直接 App Protocol v1、文件拖入与 `webview-nodejs`）均已在 Chromium 159 与 Firefox 159 下通过端到端验收。
7. **页面模式 DIP 对既有 Portal iframe 的影响**：Chromium 页面模式下加 DIP 后，嵌入页脚本不再能直接读取同源 Portal 预览 iframe 的 `contentDocument`（抛 `SecurityError`），盒内页面也再无法触碰嵌入页 DOM；`postMessage` 与 `box.capturePortal()` 不受影响。
8. **Playwright 与 pywebview 不进默认 rootfs**：`@playwright/cli`、`@playwright/test` 与 `pywebview` 均需用户按需安装（不随默认镜像分发）；借助盒内 Node 的持久化二进制脚本改写缓存（首次 `open` 在 `/tmp/h5box-awaits-*` 写入 172 KiB 缓存），`playwright-cli` 冷 `open` 约 3.5 s、热 `open` 约 2.2 s、`snapshot` 约 0.9 s、常规 `click` 约 1.5 s（`@playwright/test` 单用例 < 1 s）。盒内纯 JS `webview-nodejs` 库随 Node 运行时默认装入 `/usr/lib/node/webview-nodejs/`。
9. **应用窗口边界（未做项）**：暂不支持透明窗口、本地自签 TLS 证书（`ssl=True`）、打印（`window.print()`）、系统托盘与桌面通知，亦不做 Electron 兼容层、C 原生 webview 库或应用清单/安装/打包分发；窗口内精简菜单栏、多窗口、无边框自定义拖动区（`easy_drag` / `.pywebview-drag-region`）、文件拖入只读挂载（`app.filesDropped` / `FilesDropped` / `pywebviewFullPath`）、真桌面模态确认/消息对话框与剪贴板读写均已就绪。

---

## 第 0 段：测量（12-03）

环境（实测）：4 核云主机；h5box `main` 的 dd6c189；Playwright 自带的 Chromium 159.0.8154.6（`channel: 'chromium'`，完整的
Chromium、新 headless，有站点隔离）与 headless shell（同版本）；Google Chrome 158.0.8127.36；盒外的 Node 22.23。
`@playwright/cli` 0.1.25（npm 上的包名就是它，命令叫 `playwright-cli`），依赖钉死的 `playwright`、`playwright-core`
`1.66.0-alpha-2026-11-18`；`@playwright/test` 同版本。npm 上的完整性值（sha512，第 1 段的夹具照它核对）：

| 包 | integrity |
| --- | --- |
| `@playwright/cli@0.1.25` | `sha512-v1qjq3/ssK2lf9z/+Cu0gHGXm2uDgAQwq5fWPCBM1SxkJqcB0FOyvbbsTrpPn4j4WJey8bLTYT4tEB8o4FbwBw==` |
| `playwright@1.66.0-alpha-2026-11-18` | `sha512-otQ+PFujQwUSpcLjoZ1zocwpEEF/5WhsBKaOuZeRhJ3ifjyRJJskKeosaw55WYdJzwlmfugK7OMX/tey1ExhWQ==` |
| `playwright-core@1.66.0-alpha-2026-11-18` | `sha512-VQ60tKPjqhf/3tHJGKuQ8Qn6e28Ziorhpmh4DGBZThgQp5geZeyKmuoJF2o/OwQBs5K7LNkhxNbOclBoAicqPg==` |
| `@playwright/test@1.66.0-alpha-2026-11-18` | `sha512-iHMgqO4wvUtE9qSHKGrCEgSltSiDiBEzDdGO6pQxofYbEMQFCEyCPWXZg/ZIYk4GNkfZuaWQudJGvk4EbniyNg==` |

探针与录制器在 [prototypes/browser/](../prototypes/browser/README.md)，下面每个数字都能照那里重跑。

### 1. 必需清单：Playwright 讲的 CDP

做法：冒充浏览器的录制器 `rec-chrome.mjs` 照原参数起真 Chrome，转发 fd 3/4 并逐条记下。两份录音：

- **cli**：任务书第 1 段验收的命令序列（`run-cli.sh`：`open`、`snapshot`、`click`、`fill`、`press Enter`、`snapshot`、
  `screenshot`、`console`、`requests`、`request 2`、`tab-new`、`tab-list`、`tab-close`、`goto`、`go-back`、`eval`、`close`），
  对着 `site/`（计数按钮、表单、console 的 log/warn、`fetch('/api.json')`、到第二页的链接）。453 条消息、约 2.0 MB，
  最大的一条 346 KB。全部命令退出码 0。
- **test**：`pwtest/` 的五个 `@playwright/test` 用例（导航、点击、填表回车、截图、console 与 evaluate），真 Chrome 上全过。
  706 条、约 1.7 MB。

Playwright 发的方法（次数；“–”是这份录音里没有）：

| 方法 | cli | test | 用到的参数字段 |
| --- | --: | --: | --- |
| `Browser.close` | 1 | 1 |  |
| `Browser.getVersion` | 1 | 1 |  |
| `Browser.getWindowForTarget` | 2 | 5 |  |
| `Browser.setDownloadBehavior` | 1 | 5 | behavior, browserContextId, downloadPath, eventsEnabled |
| `Browser.setWindowBounds` | 2 | 5 | windowId, bounds.width, bounds.height |
| `DOM.describeNode` | 4 | – | objectId |
| `DOM.getContentQuads` | 1 | 3 | objectId |
| `DOM.resolveNode` | 4 | – | backendNodeId, executionContextId |
| `DOM.scrollIntoViewIfNeeded` | 1 | 3 | objectId |
| `Emulation.setDeviceMetricsOverride` | 2 | 5 | mobile, width, height, screenWidth, screenHeight, deviceScaleFactor, screenOrientation.{angle,type} |
| `Emulation.setEmulatedMedia` | 2 | 5 | media, features |
| `Emulation.setFocusEmulationEnabled` | 2 | 5 | enabled |
| `Emulation.setLocaleOverride` | – | 5 | locale |
| `Emulation.setUserAgentOverride` | – | 5 | userAgent, acceptLanguage |
| `Input.dispatchKeyEvent` | 2 | 2 | type, modifiers, windowsVirtualKeyCode, code, commands, key, text, unmodifiedText, autoRepeat, location, isKeypad |
| `Input.dispatchMouseEvent` | 3 | 9 | type, button, buttons, x, y, modifiers, force, clickCount |
| `Input.insertText` | 1 | 1 | text |
| `Log.enable` | 2 | 5 |  |
| `Network.enable` | 2 | 5 |  |
| `Page.addScriptToEvaluateOnNewDocument` | 2 | 5 | source（空串）, worldName |
| `Page.captureScreenshot` | 1 | 1 | format, clip.{x,y,width,height,scale}, captureBeyondViewport |
| `Page.createIsolatedWorld` | 2 | 5 | frameId, grantUniveralAccess, worldName |
| `Page.enable` | 3 | 9 |  |
| `Page.getFrameTree` | 2 | 5 |  |
| `Page.getLayoutMetrics` | 1 | 1 |  |
| `Page.getNavigationHistory` | 1 | – |  |
| `Page.navigate` | 3 | 5 | url, frameId, referrerPolicy |
| `Page.navigateToHistoryEntry` | 1 | – | entryId |
| `Page.setFontFamilies` | 2 | 5 | fontFamilies.{standard,fixed,serif,sansSerif,cursive,fantasy} |
| `Page.setInterceptFileChooserDialog` | 2 | – | enabled |
| `Page.setLifecycleEventsEnabled` | 2 | 5 | enabled |
| `Runtime.callFunctionOn` | 60 | 42 | functionDeclaration, objectId, arguments, returnByValue, awaitPromise, userGesture |
| `Runtime.enable` | 2 | 5 |  |
| `Runtime.evaluate` | 11 | 10 | expression, contextId |
| `Runtime.releaseObject` | 9 | 13 | objectId |
| `Runtime.runIfWaitingForDebugger` | 3 | 10 |  |
| `Target.closeTarget` | 1 | – | targetId |
| `Target.createBrowserContext` | 1 | 5 | disposeOnDetach |
| `Target.createTarget` | 2 | 5 | url, browserContextId |
| `Target.detachFromTarget` | 1 | 5 | sessionId |
| `Target.disposeBrowserContext` | – | 5 | browserContextId |
| `Target.setAutoAttach` | 3 | 6 | autoAttach, waitForDebuggerOnStart, flatten |

Playwright 收的事件：

| 事件 | cli | test | 字段 |
| --- | --: | --: | --- |
| `Inspector.detached` | 2 | 5 | reason |
| `Log.entryAdded` | 1 | 1 | entry |
| `Network.requestWillBeSent` | 7 | 12 | requestId, loaderId, documentURL, request, timestamp, wallTime, initiator, redirectHasExtraInfo, type, frameId, hasUserGesture |
| `Network.requestWillBeSentExtraInfo` | 4 | 12 | requestId, associatedCookies, headers, connectTiming, clientSecurityState, … |
| `Network.responseReceived` | 7 | 12 | requestId, loaderId, timestamp, type, response, hasExtraInfo, frameId |
| `Network.responseReceivedExtraInfo` | 4 | 12 | requestId, headers, statusCode, headersText, blockedCookies, … |
| `Network.dataReceived` | 8 | 13 | requestId, timestamp, dataLength, encodedDataLength |
| `Network.loadingFinished` | 7 | 12 | requestId, timestamp, encodedDataLength, encodedBodyLength |
| `Network.policyUpdated` | 5 | 11 |  |
| `Page.frameStartedNavigating` | 4 | 6 | frameId, url, loaderId, navigationType |
| `Page.frameStartedLoading` | 4 | 6 | frameId |
| `Page.frameNavigated` | 4 | 6 | frame, type |
| `Page.domContentEventFired` | 4 | 6 | timestamp |
| `Page.loadEventFired` | 4 | 6 | timestamp |
| `Page.frameStoppedLoading` | 5 | 11 | frameId |
| `Page.lifecycleEvent` | 47 | 61 | frameId, loaderId, name, timestamp |
| `Page.frameResized` | 1 | 5 |  |
| `Page.frameRequestedNavigation` | – | 1 | frameId, reason, url, disposition |
| `Page.frameScheduledNavigation` | – | 1 | frameId, delay, reason, url |
| `Page.frameClearedScheduledNavigation` | – | 1 | frameId |
| `Page.backForwardCacheNotUsed` | 1 | – | loaderId, frameId, … |
| `Runtime.executionContextCreated` | 16 | 22 | context |
| `Runtime.executionContextsCleared` | 8 | 12 |  |
| `Runtime.consoleAPICalled` | 8 | 18 | type, args, executionContextId, timestamp, stackTrace |
| `Target.attachedToTarget` | 3 | 10 | sessionId, targetInfo, waitingForDebugger |
| `Target.detachedFromTarget` | 3 | 10 | sessionId, targetId |

### 2. 盒里的 Node 起子进程与 fd 3/4 实测

实测（`boxpipe/`，`node bin/h5box.mjs --js-executables`，Node 宿主）：`spawn(node, [child], { stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe'] })` 给出 fd 3、4（socketpair），NUL 分隔消息照常。

| 往返 | 盒里 | 盒外（同一脚本） |
| --- | --: | --: |
| 第一条小消息 | 129–142 ms | 50 ms |
| 100 KB | 17 ms | 2.9 ms |
| 回 5 MB | 2.1–2.2 s | 347 ms |
| 来回各 4 MB | 2.85 s | 259 ms |
| 200 条小消息挨个等 | 每条 1.3–1.8 ms | 0.27 ms |
| 200 条一起发 | 11–27 ms | 3 ms |

### 3. 原型测量（死循环、后台 iframe、DOM 截图）

#### 页面死循环（`probe-loop.mjs`，完整 Chromium 159）

| 场景 | 网页窗口的页面在哪个进程 | 嵌入页 | 盒里的桌面 | `box.exec` | 关窗、再开一页 |
| --- | --- | --- | --- | --- | --- |
| 不用 frame（旧现状） | 与嵌入页同一个 | **卡死** | 卡死（同一文档） | 超时 | 做不了，整页一直卡着 |
| 不用 frame ＋ DIP（第 1 段现行） | 自己的 | 20 跳/s | rAF 照常 | 163 ms | 关得掉，新页照常 |
| frame 跨站（推荐，不加 DIP） | 自己的（frame 源站点） | 20 跳/s | 20 跳/s，rAF 照常 | 142 ms | 关得掉，新页照常 |
| frame 跨站、嵌入页不隔离 | 同上 | 20 跳/s | 20 跳/s | 143 ms | 同上 |
| frame 跨站 ＋ DIP | 与 frame 的文档同一个 | 20 跳/s | **卡死** | 180 ms | 关了窗仍卡，新页不显示 |
| frame 同站（旧现状） | 与嵌入页同一个 | **卡死** | 20 跳/s | 超时 | 做不了 |
| frame 同站 ＋ DIP（第 1 段现行） | 与 frame 的文档同一个 | 20 跳/s | **卡死** | 157 ms | 嵌入页不受影响；桌面卡到重载 |

- **Playwright 的 headless shell 不做站点隔离**：跨站死循环验证（`56-portal-isolation.mjs`）使用完整 Chromium（`channel: 'chromium'`）。

#### 后台标签（`probe-hidden.mjs`，完整 Chromium 159，每秒 rAF / `setInterval(16)` / `setTimeout(0)`）

| iframe 的摆法 | 同源（同进程） | 同源 ＋ DIP（另一进程） | 跨站（对照） |
| --- | --- | --- | --- |
| 正常显示 200×150 | 60 / 62 / 236 | 415 / 62 / 236 | 295 / 62 / 238 |
| `display: none` | 60 / 62 / 237 | 417 / 62 / 237 | **1 / 2 / 5** |
| `visibility: hidden`（单独 iframe） | 60 / 62 / 238 | 418 / 62 / 238 | 297 / 63 / 239 |
| `opacity: 0` | 60 / 63 / 240 | 419 / 63 / 239 | 298 / 63 / 239 |

注：第 1 段集成时实测发现，把无头 iframe 放进 `0×0` 且带 `visibility: hidden` 的隐藏容器时，Chromium 会把 iframe 的 rAF 压到 0（卡死 Playwright `_checkElementIsStable`）；最终改为 `position: fixed; inset: 0; opacity: 0; pointer-events: none; z-index: -1`，完整 Chromium 与 headless shell 下 rAF 均稳定保持 3 帧 / 28–30 ms。

#### DOM 截图（`probe-shot.mjs`，SnapDOM 3.7.1，800×600）

| 页面 | SnapDOM 第一次 | 之后五次中位数 | 真截图 | 差得多的像素（旧画法） | 差得多的像素（根元素 `flow-root`） | 平均差（后者） |
| --- | --: | --: | --: | --: | --: | --: |
| vite | 109–138 ms | 45–50 ms | 42–56 ms | 0.10 % | 0.10 % | 0.05 |
| font | 208–244 ms | 63–69 ms | 37–50 ms | 6.00 % | 0.77 % | 0.27 |
| canvas | 130–133 ms | 47–53 ms | 60–77 ms | 1.37 % | 1.37 % | 1.31 |
| images | 107–123 ms | 46–50 ms | 37–45 ms | 11.89 % | 0.12 % | 0.05 |
| form | 112–117 ms | 48–50 ms | 43–55 ms | 3.56 % | 1.18 % | 0.80 |

### 4. 第 0 段审后决定（12-03）

1. **frame 与嵌入页同站**：加 DIP 守住嵌入页，桌面卡到重载写进已知限制，建议 frame 跨站部署；frame 发现同站时在控制台警告一次，不另开源。
2. **既有网页窗口**：在“不用 frame”“frame 同站”两种部署下也加 DIP（`isolate-and-credentialless`），作为第 1 段第一个单独提交（`3c8fe10`）；frame 跨站维持不加。
3. **CSP**：Portal 只对自动化会话打开的标签页放宽（`script-src` 或回落 `default-src` 加 `'unsafe-eval'` 与页内代理脚本哈希，其余指令不动）；用户标签页与网页窗口不改。
4. **`box.capturePortal()` 上移问题**：实测确认后单独提交修复（`cecc821`）。
5. **同源标签页死循环**：`probe-tabs.mjs` 实测单关死循环标签页停不住进程，改为心跳超时后关停该源全部标签页并发 `Inspector.targetCrashed`。
6. **盒里 `open` 耗时分解**：见上方“测试与数字”，暂不定优化目标。

### 5. 第 0 段交付记录（12-03 09:20，东八）

- 分支 `feat/browser-0`，提交 `afc48a7` `docs:盒里浏览器第 0 段的测量与探针`（随后合并为 `d973ece`）。
- 网页窗口焦点修复记录（Commit 1 `3c8fe10`，`src/display/webwin.ts`）：加 DIP 后页面模式下网页窗口也在独立进程，`inert` 设不进去；在 `window.blur` 的微任务里调用 `focus()` 拿回焦点时跨进程焦点切换尚未落定，改为对 `contentDocument` 不可达的隔离 iframe 跳过微任务、交由 `setTimeout(0)` 拿回（与 frame 模式一致，至多漏 1 键，随后按键全部留在嵌入页输入框）。
