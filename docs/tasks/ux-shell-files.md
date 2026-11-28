# 任务书：桌面与文件窗口是同一个东西——外壳的文件层与共用视图

> 2026-11-28 写。三条并行实现已经比较完：项目所有者 11-28 定以 `ux/shell-files-fable` 为底，由它的原作者照下面“第一阶段收尾”一节修完再合入
> （不连工作站）；之后做第二阶段（`ux/shell-files-<步>`）。合入后主会话把方案并进
> [desktop.md](../desktop.md)、[display.md](../display.md)“拖入”，删掉 [app-packages.md](../app-packages.md) 与本任务书。

## 目标与不做的事

项目所有者要的是：文件管理器本身就是桌面，桌面与文件窗口浑然一体——同一个东西在两处长得一样、同一套动作在两处都能做；用户把文件
拖到桌面上，由外壳自己接住、写进 `~/Desktop`，图标随即出现，不为此启动任何程序。

| 要做 | 这一轮不做 |
| --- | --- |
| 外壳的**文件层**：目录模型与监视（实时刷新）、操作引擎（复制、移动、删除、改名、新建文件夹、从系统拖入或上传、下载；统一的进度、撞名改名不覆盖、取消与失败提示）、全外壳共用的剪贴板、按类型打开、位置（家目录、桌面、挂进来的目录） | 桌面图标自由摆放与记住位置（先自动排成格）、回收站（删除即删、要确认）、撤销 |
| 自己写的**视图**（同 `desktop.ts`：纯 DOM 加 TypeScript，不用 React、不用 react-file-manager），两种用法：桌面（`~/Desktop` 加位置图标，启动器照旧，壁纸作背景，没有工具栏）；窗口（加工具栏、路径栏、侧栏、图标与列表两种排法、排序），是合成器窗口栈里新 `kind` 的窗口 | 从盒里拖出到系统、把文件拖到程序窗口或启动器上打开、缩略图、文件夹打包下载 |
| 第一阶段不动包版文件管理器与应用包这一层；比较之后的第二阶段删掉它们、react-file-manager 与它带来的依赖，不留兼容壳 | 分源（11-27 定往后放）；动网页窗口与 `web.links` 的 `Link` 一支；精简 box、无头、手机布局 |

**为什么不用现成组件**（react-file-manager 1.37.0，核对 `node_modules/@cubone/react-file-manager/dist/`）：剪贴板是组件内部的 state，
只经 `onCopy`/`onCut` 往外报、没有传进去的属性（`react-file-manager.es.js:3570-3581` 的 provider，`index.d.ts:22-58` 的属性表），桌面上剪切、
窗口里粘贴接不上；项的拖动只 `setDragImage`、不往 `dataTransfer` 放任何数据，落点只认同一个组件里的文件夹（`:5262-5266`、`:5280-5290`），跨视图拖不了；
工具栏与侧栏去不掉，做不成“没有工具栏的桌面”；列表把当前目录的项全画出来（`:5379`），没有按需渲染；快捷键挂在 `window` 的 `keydown`
上、不看焦点（`:5798-5808` 的 `ie`），点外面关菜单挂在 `document` 上（`:238`），放进外壳的文档会抢别的窗口的键。外加 React 与它约 400 KB 的包。

## 现状（写时是 `main` 的 bbe2b0f；其后桌面语言与终端已合入，desktop.ts、page.ts、screen.ts、display.ts、apps.ts 的行号有变，以函数名为准）

| 处 | 现在怎样 |
| --- | --- |
| 桌面 `desktop.ts` 的 `createDesktop`、`drawDesk`（:236-276） | `.desk` 网格在屏幕元素里（`h.screen.prepend`，z-index 0，窗口元素叠在上面）；只画 `apps()` 里 `desktop: true` 的启动器；单击选中、双击或 Enter 启动；`own()` 让外壳的东西自己收按下 |
| 外壳载入 `page.ts` 的 `PageScreen.withDesktop` | `desktop.js` 从 `import.meta.url` 旁按需载入，构造的样式表；调用都走 `DisplayCall`（页面模式 `api/display.ts` 的 `attach` 用嵌入方的链路，frame 模式 `frame/frame.ts` 的 `showDisplay` 用 `FrameKernel`） |
| 键盘与焦点 `page.ts` 的 `mine()`、构造里的 `keydown`、`focusIn` | 屏幕只收屏幕元素、输入法框上的键；焦点进 host 里不是 iframe 的元素就当屏幕拿了键盘；外壳的按下经 `chrome` 报给仲裁算用户的输入 |
| 拖入 `page-drop.ts` 的 `listenDrops`、`filesOf`、`walk` | 带文件的拖动全交合成器（`dnd.ts`）：落在程序上挂成只读 Blob（`/run/user/0/drop/N`，`KEEP` 16）；落在桌面空处被拒。文件夹经 `webkitGetAsEntry` 读（`MAX_DROP` 4096） |
| 文件接口 | 内核 `kernel/page-files.ts` 的 `PageFiles`（`pageCred()`、审计 pid 0；`copy` 逐步重跑的 `step`；`list` 至多 10 000 项、超了静默截断）；显示的 `files` 在 `kernel/display.ts` 的 `displayCall` 里先 `packageOf()`；页面一侧分块 `portal/app.ts` 的 `pageFiles()` |
| 监视与挂载 | `kernel/display.ts` 的 `KernelFiles.watch`（inotify）已看 `~/Desktop` 等目录，但只在登记变了时说；`vfs.mountsChanged` 已挂上；没有列挂载的公开接口 |
| 网页窗口 `display.ts` 的 `openWeb`、`webState`，`webwin.ts` | 同一个栈、框、任务栏、16 个上限；页面一侧往窗口元素里放 iframe；键盘交接与“iframe 不接指针事件”的激活办法在这里 |
| 包版文件管理器 `apps/files/src/`（main.tsx、box.ts、upload.ts、strings.ts） | 在网页窗口的 iframe 里经 `window.h5box.files`；`writeNew`（首块 `exclusive`、撞名换名、可取消）与 `freeName` 可搬来用；拖入跳过文件夹；双击只预览或下载 |
| 按类型打开的零件 | `apps.ts` 已读 `MimeType`；`launch(id, { files })` 与 `desktop-entry.ts` 的 `%f`/`%F` 已有；`tools/toolchain/desktop/wordcraft.desktop`（.docx）、`gridcraft.desktop`（.xlsx、.ods、.csv 等）已写 `MimeType` |

## 方案

**模块与载入**（基线：`desktop.js` 现在 14 552 B，gzip -9 5 672 B——bbe2b0f 上用仓库的 esbuild 0.28.2 按 `build.mjs` 的参数单独打包
`src/display/desktop.ts`；包版 `files.js` 403 KB、gzip 123 KB 作对照）

| 模块（`src/display/files/`） | 内容 | 随谁载入 | 预算（minify / gzip） |
| --- | --- | --- | --- |
| `client.ts` | 文件接口：照 `portal/app.ts` 的 `pageFiles()` 分块（第一阶段另写一份，不动包的），`call` 是 `DisplayCall` 的 `files` | `desktop.js` | ┐ |
| `model.ts` | 目录模型：列、排序、按 `dev` 分挂载、监视的订阅（窗口与桌面共用一份目录的读数） | `desktop.js` | │ |
| `ops.ts` | 操作引擎与任务面板：复制与移动按文件逐个调（页面一侧走树：`mkdir` 加不带 `recursive` 的 `copy`，有进度、可在文件之间取消，每次调用沿用 fb291df 的逐步重跑）；同挂载 `rename`，跨挂载复制再删；删除整项一次 `remove`；导入用 `writeNew`；撞名一律换“名 (2)”、从不覆盖 | `desktop.js` | ├ `desktop.js` 合计至多 48 KB / 16 KB |
| `clip.ts`、`open.ts`、`places.ts` | 共用剪贴板（路径与复制/剪切，剪切的项在各视图里变淡）；扩展名到类型的表与挑程序；位置 | `desktop.js` | │ |
| `view.ts` | 共用视图：图标格、选择（单击、Ctrl、Shift、框选、Ctrl+A）、键位、右键菜单、原地改名、删除确认、内部拖动（指针事件，不用 HTML 的拖放）与落点提示、系统拖入的落点 | `desktop.js` | ┘ |
| `window.ts` → `files.js` | 窗口外框：工具栏、路径栏、侧栏、列表排法与按需渲染、排序、预览（图片 `createImageBitmap` 画进 canvas，文本） | 第一个文件窗口 | 至多 32 KB / 11 KB |

`files.js` 不得把上面的核心模块再打一份进去：`desktop.js` 把文件层的实例交给它，它只导入类型；构建后的单元测试核对。

**形态**

| 项 | 怎样 |
| --- | --- |
| 文件窗口 | 合成器里新 `kind`（如 `'files'`，见“已定”1）：同一个栈、框、任务栏、与网页窗口共用 16 个上限、`detach()` 关掉；`windows()` 带当前目录、`pid` 0。开它的是新的显示调用，嵌入方经 `box.display.openFiles(path?)`；启动器第一项“文件管理器”、桌面上双击文件夹与位置图标也走它。页面一侧挂在合成器给的窗口元素里，一个嵌套的 shadow root |
| 文件接口 | 显示的 `files`，参数 `(操作, ...参数)`、不带窗口号；内核照旧 `new PageFiles(k).call()`；包的 `files` 带窗口号，第一阶段改名 `packageFiles` 留给包用，第二阶段删。`PageFileEntry` 加 `dev`（挂载号），拖动的“移动还是复制”按它当场定 |
| 实时 | 新的显示调用让外壳订阅目录（桌面一个、每个窗口一个，合计至多 32 个），内核用 `KernelFiles.watch` 的那套 inotify，名字或大小有变化在 100 ms 静下来后经屏幕的端口发一条消息，模型重列那个目录。本地目录挂载在盒外被改，跟着 extfs 的核对周期才看得见（写进文档） |
| 位置 | 新的显示调用列出家目录、`~/Desktop` 与嵌入方挂的外部存储（本地目录、OPFS、宿主目录、`box.mount` 的文件；不含 `/run/user/0/drop/*`、`/proc` 一类、家目录本身）：路径、名字、只读、要不要授予；挂载变时经 `mountsChanged` 说。桌面上挂载的位置是虚拟图标、排在最前，不往 `~/Desktop` 写东西 |
| 桌面 | 同一个视图的图标格，没有工具栏；启动器（`apps()` 的 `desktop: true`）与普通的项按名字排在一起，名字以 `.desktop` 结尾却没登记上的当普通文件；至多画 256 项，多的最后一格“还有 N 项”开文件窗口 |
| 系统拖入 | `listenDrops` 按 `composedPath()` 分流：视图里的文件夹或位置图标 → 那个目录；窗口空白处 → 当前目录；`.desk` 空白处 → `~/Desktop`；Wayland 窗口 → 照旧交合成器；`Link` 的 iframe 由浏览器交给它自己。前几种 `dropEffect` 当场定为 `copy`。只收文件与文件夹；文件夹顶层名字用不带 `recursive` 的 `mkdir`、撞了换名，里面逐个建与写。不走“只读挂载再 `files.copy`”（没有进度与取消，中途失败留一半，还占 16 个名额） |
| 内部拖动 | 指针事件加指针捕获：在桌面与各窗口之间、拖到文件夹或位置上；同一挂载默认移动、跨挂载默认复制，按住 Ctrl 强制复制，Esc 取消；落点高亮、指针旁说“移动到 / 复制到 某处”；落在程序窗口、网页窗口、任务栏上不收 |
| 打开 | 文件夹 → 文件窗口（窗口里是进入）；`.desktop` → 照旧启动；文件按扩展名得类型，`apps()` 里 `MimeType` 含它的 `Application`（含 `noDisplay` 的）按次序取第一个，`launch(id, { files })`；没有的：图片、文本预览，别的下载。桌面与窗口同一个函数 |
| 键盘与焦点 | 视图是一个可聚焦的元素；按在它上面才拿键盘：显示被告知“键盘在外壳的视图里”（同网页窗口拿键盘：Wayland 的客户收到 `leave`），焦点回到程序窗口时视图不再收键。`page.ts` 的 `focusIn` 要多认一种“在视图里”（与 iframe 并列） |

**两种模式下**

| | 页面模式 | frame 模式 |
| --- | --- | --- |
| 在哪里画 | 嵌入页的文档，屏幕的 shadow root 里，每个文件窗口再一个嵌套的 shadow root | frame 的文档（`showDisplay` 把屏幕放在 `document.body`），同上 |
| 脚本与样式 | `desktop.js`、`files.js` 在 `page.ts` 旁按 `import.meta.url` 取；样式是构造的样式表 | 从 frame 的源上取；CSP 只有 `default-src 'self'`（`frame/protocol.ts` 的 `framePolicy`）：不用 `<style>`、不用 `style` 属性的字符串（只经 CSSOM 设），图片不用 `blob:` 地址（`createImageBitmap` 画进 canvas；图标是 `data:`，CSP 已放行） |
| 文件接口 | `DisplayCall` → 嵌入方的 `link.call('display', 'files', …)` | `FrameKernel` 的 `display files`，`frame-gate.ts` 按 `FRAME_DISPLAY_OPS` 放行 |
| 拖放事件 | 嵌入页文档里屏幕元素上的 `drag*`；`attach` 的 `drop: false` 时全归嵌入页，桌面与窗口也不收 | 浏览器直接发给 frame 的文档，同一份 `listenDrops` |
| 下载 | 嵌入页里 `<a download>` 加 `blob:` 地址 | 同，要 frame 的 `sandbox` 带 `allow-downloads`（`api/frame.ts` 的 `frameAttributes`，已有）；`blob:` 的下载不经 CSP 的取（推断，第一阶段实测；被挡就交回来问） |

## 第一阶段（分支 `ux/shell-files`，从最新 `main` 开，做完一起交）

范围：文件层、自己写的视图、窗口用法、桌面用法、从系统拖入、桌面与窗口之间共用的剪贴板与拖动、实时刷新、按类型打开（双击 .docx、.xlsx
用登记了它的程序开）。交时若合入主干必须自洽：包版文件管理器不删、不改，仍登记、`launch('org.h5box.files')` 照旧能开；启动器第一项
“文件管理器”开新窗口，启动器的程序列表跳过 `org.h5box.files`（`desktop.ts` 的 `listed()` 里一行，第二阶段随包删掉），免得出现两个同名的。

内部次序：最没把握的先验证，过了再往下写。先做窗口：窗口要过的仲裁（窗口栈、激活、键盘在 DOM 与 Wayland 客户之间交接）最难，桌面是它的
子集；桌面上双击文件夹要有窗口可开。

| 序 | 提交里做什么 | 验收（含“浑然一体”的条目） | 测试 |
| --- | --- | --- | --- |
| 1 验证 | 新 `kind` 的窗口与 `box.display.openFiles`；视图只有列表与导航；frame 模式跑一遍；系统拖入一个文件夹进窗口 | 两种模式：点了窗口之后键才归它，焦点在 foot 时按 Delete、Ctrl+A、方向键不作用到窗口，在窗口里按键不进 foot；拖动、缩放、最小化、任务栏；frame 模式的控制台没有 CSP 报错；Chromium 里拖文件夹进来写对。做不成的照“必须交回来问的”1、2 | 浏览器新步骤 `99-display-shell-files.mjs` 的键盘与焦点几条（照 `99-display-webwin.mjs`）；集成：显示的新调用、`windows()` 的新 `kind` |
| 2 文件层 | `client`、`model`、实时订阅、`places`、`ops`（撞名、跨挂载、取消、失败）、任务面板、`clip`、`open` | 盒里的程序往当前目录写文件，窗口里立刻出现；10 000 项的目录滚动不卡、只画看得见的行，截断时说明；与 fb291df 的 `injectRestarts` 一起跑复制、移动、导入 | 单元：模型与排序、引擎（假的 `files`）、扩展名表与挑程序、拖入分流与文件夹写法；集成：`launch` 带文件、订阅与位置 |
| 3 窗口用法 | 工具栏、路径栏、侧栏、图标与列表、排序、两种右键菜单、F2 原地改名、Delete 确认、Ctrl+C/X/V、新建文件夹、全选、多选与框选、上传、下载、预览、按类型打开 | 对照包版的功能表逐条齐平（`apps/files/src/main.tsx` 的各回调、app-packages.md“第 6 步”的快捷键）；测试镜像里放一个 `MimeType` 是 .docx 的条目（`Exec` 把参数写进文件）：双击 .docx 起它、参数是盒里的路径，.xlsx 同理；没有程序的图片、文本预览，别的下载 | 浏览器步骤加操作与键位 |
| 4 桌面用法 | 桌面换成视图的图标格（启动器、文件、位置图标）；外壳内部拖动；系统拖入桌面空白处、文件夹与位置图标 | 同一个东西在桌面与窗口里图标、名字、启动器的显示一样；同一套动作两处键位与菜单一样；窗口里剪切、到桌面粘贴成立；项在桌面与窗口之间拖、拖到文件夹上，同挂载移动、跨挂载复制、Ctrl 强制复制，有落点提示；盒里的程序往 `~/Desktop` 存文件，桌面上立刻出现；从系统拖到桌面空白处进 `~/Desktop`、到文件夹或位置图标上进那里，进度与撞名同窗口；`drop: false` 全不收；`EROFS` 有说明；桌面至多 256 项；点了桌面之后键才归它 | `99-display-desktop.mjs` 改；桌面的新几条；Playwright 合成不了真的文件夹拖放的部分带原因跳过、列进手测清单 |
| 5 文档 | desktop.md 加“文件窗口”与桌面一节；display.md 加新 `kind`、`openFiles`、“拖入”的落点表 | 文档与代码一致 | — |

体量估计：产品代码约 4 200 行，测试约 2 300 行；`desktop.js`、`files.js` 在预算内。合入前类型检查、`npm run regress -- --plan` 与
`npm run regress`（按改动）；有无头 Chromium 时浏览器一道随之跑，Firefox、WebKit 由主会话在工作站跑。

## 第一阶段收尾（11-28 比较之后；在 `ux/shell-files-fable` 上接着做）

三条并行实现（`ux/desktop-files-1`、`ux/shell-files`、`ux/shell-files-fable`）各由一位评审独立审过、亲手验过，并在工作站带程序包跑了回归。
项目所有者 11-28 定：

- **以 `ux/shell-files-fable` 为底**，修完下面的清单再合入；收尾由它的原作者做。
- 文件窗口用**深色**（现在的样子）。
- 它自己拿主意的三处都**保留**：新的默认壁纸与任务栏样子、入口与窗口叫“文件资源管理器”、任务栏上的固定按钮。
- 独立性的限制到此解除：下面点名的另两条分支可以看、可以借鉴（照搬的地方在提交说明里写一句出处）。

工作站回归（8580c13，带程序包）：单元 690/0/1，集成 1329/0/2，Chromium 404/0/2，不带程序包 14/0/27，Firefox 367/1/33。Firefox 那 1 败是没改过的
`85-limits` 在满载时超时，单跑通过。新步骤在 Firefox 页面模式都过；frame 模式里要进 iframe 的步骤在 Firefox 里自动跑不了（三条实现都一样），留给手测。

### 必须修（会丢数据；每条带回归测试）

行号是 8580c13 上的大概位置，以评审记下的函数为准。

| # | 现象与复现 | 位置与原因 | 要的结果 |
| --- | --- | --- | --- |
| 1 | 目的目录超过 1 万项时，移动（剪切粘贴、同挂载拖动）和改名撞名会悄悄覆盖已有文件。目录里有 10 050 个文件：把同名的 `f10010` 移进去，原内容被换掉、任务报完成；把 `f00000` 改名成 `f10001`，文件少一个 | 引擎查“已有哪些名字”用的是被截断的列表（列目录最多给 1 万项，`ops.ts` 约 208–211 行）；`page-files.ts` 的 `rename` 给内核的标志是 0，目标已在就替换（约 243 行）；先列名字再 `rename` 之间还有竞争（`ops.ts` 约 238–243、413–414 行） | 撞名的判断不靠列目录：`rename` 走“目标已在就报 `EEXIST`”，引擎据此换名或报错；复制、写入用排他创建加重试。在这种目录里复制粘贴撞名要换成“名 (2)”，现在是整个任务 `EEXIST` 失败 |
| 2 | 跨挂载移动或复制超过 1 万项的目录：只复制前 1 万项，任务报完成；移动还把源目录整个删掉，多出来的文件丢失 | 计划用被截断的列表（`ops.ts` 约 214–219 行），复制完整树删源（约 263 行） | 遍历目录树不能信被截断的列表：给内部的列目录接口加续列（从某个名字之后接着列），或在截断时让任务失败并说明；跨挂载移动只在每一项都复制成功之后才删源 |
| 3 | 从只读挂载剪切两个文件粘贴到可写处：两个都复制过去了，源删不掉（`EROFS`），留下两份副本，任务报失败，而剪贴板在开始时就清空了 | `view.ts` 约 350 行 | 源删不掉的移动在开始前就看出来（按复制处理并说明，或直接拒绝并说明，二选一）；剪贴板在成功之后才清；失败时说清做了哪些、没做哪些 |
| 4 | 经符号链接的路径能把目录复制进它自己的子目录：`/root/treelink` 指向 `/root/tree`，把 `/root/tree` 复制到 `/root/treelink/sub` 成功 | “不进自己”只比字符串（`ops.ts` 约 229 行） | 比较之前先解析成真实路径 |

第 1、2 条的根子在底层接口，三条实现里有两条在第 2 条上中招；改在 `PageFiles` 与内核文件接口这一层。这是内部接口；要动 `box.files` 这类公开接口的话先交回来问。

### 该修的（功能与体验）

- 图片预览框没随图片撑开：框只有 400×40，画布溢出、盖住标题与按钮（`window.ts` 约 101、626–639 行）。`ux/shell-files` 的预览框是正常的，可参考。
  另给解码加上限：9000×9000 的位图现在整张解码（约 324 MB），超过某个像素数就按比例取样，或只给“下载”。
- 出错的任务卡不会自己消失，连错几次就堆满右下角（`shell.ts` 约 450–457 行）：过几秒自动收起（留一个能再看的入口），堆叠有上限；
  批量操作部分失败时写明做了几项、没做几项。
- 大文件的复制没有按字节的进度，也停不下来（一次内核调用）：大于某个尺寸的分块复制，报进度，块与块之间能取消，取消后删掉写了一半的文件（上传已经是这样）。
- 窗口所在目录的上级被改名后，窗口停在失效的路径上、显示“此文件夹为空”：刷新遇到 `ENOENT` 时退到最近还在的上级并提示。
- 双击的判定不看两次点击之间点过别处（`view.ts` 约 63、452 行）：点了别的东西就重新计。
- `openFiles()` 不规范化路径（`display.ts` 约 3053 行）：`/root/../etc` 应存成 `/etc`。
- 目标的挂载还没问到时，内部拖动默认当“移动”（`shell.ts` 约 499 行）：问到之前不给落点结论，或按复制算。
- 起名 `.txt` 的二进制会当文本乱码显示：按内容探一下再决定预览还是下载。
- 可达性：项现在是没有 role 的 `button`，视图没有 `listbox` 与名字，读屏器读不出“选中”；补 `role`、`aria-selected` 与视图的名字。
- 别的浏览器：进度条只写了 `::-webkit-progress-*`（`shell.ts` 约 183–184 行），补 Firefox 的；上传框的 `cancel` 事件在旧 Safari 上没有，要有退路；
  `ShadowRoot.elementFromPoint`（`shell.ts` 约 494 行）在 WebKit 上验一下，结果写进回报。
- frame 模式下 `mv` 之后窗口偶尔不刷新：评审第一轮 3 次里见过 1 次，后来 40 次没再出现。留意，能复现就查到根因。

### 体积、测试与入库的二进制

- `desktop.js` 现在 66 407 字节、gzip 23 878，超出原定的 48 KB / 16 KB。原预算是估的，放宽为 **gzip 不超过 22 KB**，不要求拆第三个按需脚本。
  先做便宜的：模板串里的 CSS 没被压缩（`shell.ts` 一份约 9 KB）；启动器菜单（`desktop.ts` 约 391 行起）与文件层的菜单（`shell.ts` 约 276 行起）是两套，合成一套；
  只有窗口才用的东西挪进按需脚本。不为省字节牺牲可读性（不把文案改成按下标取，不删注释）。回报里给改前改后的字节。
- `tests/programs/bin/wlwin.wasm` 不是用仓库的办法编的：按 `tools/build-programs.mjs` 重编出来是 13 943 字节，入库的是 13 812（同目录别的程序重编能逐字节复现）。
  用仓库的办法重编后再提交。
- 测试去重：撞名换名、“不进自己”在单元、集成、浏览器里各测了一遍，每件事留在最合适的一层；新的浏览器步骤每道约 30 秒，收到 20 秒上下，
  不丢各不相同的行为。“必须修”的四条各配回归测试，规模到够用为止（比如把列目录的上限做成测试里可调，不要每次真建一万个文件）。

### 可以从另两条分支拿的（拿不拿自己判断）

- `ux/shell-files`：撞名的处理——排他创建，`EEXIST` 时重列、换名再试（`src/display/files/client.ts` 约 156–178 行），移动与改名前先 `stat`（`ops.ts` 约 214、282 行）；
  正常的图片预览框（`window.ts`）；用 sourcemap 核对按需脚本没有重复打包核心模块的那条单元测试。
- `ux/desktop-files-1`：右键菜单的项带图标（`src/display/files/main.ts`、`icons.ts`）；改名时只选中主文件名、不含扩展名；`Backspace` 回上一级。
  它已经做过“删掉包版文件管理器与 React 依赖”，第二阶段可以对照。评审记下的毛病：`desktop.md`、`testing.md`、`architecture.md`、`app-packages.md` 里还留着旧说法；
  `pack-dist` 不该新加“必须带 CC-BY-4.0”的断言；删 `mkrootfs --package` 是命令行上的不兼容，要进发版说明。

### 做法与回报

- 先把最新 `main` 合进 `ux/shell-files-fable`（办公程序改名已合入：桌面上的名字是“文档”“表格”“终端”，回归用的程序包也换了），在同一分支上接着做，
  一件事一个提交，做完推到这个分支。不连工作站；不改 `AGENTS.md`、`README.md`、`NOTICE`、`docs/status.md`（合入时主会话改，回报里列出要改的地方）。
- 名字统一：中文一律“文件资源管理器”（菜单、窗口标题、文档），英文沿用现在的写法并全仓一致。
- 回报：上面每一条修没修、提交号、怎么验的；`dist` 的字节表；`npm run regress` 各道；还没做的和原因。
  主会话收到后复核，在工作站带程序包跑 Chromium 与 Firefox，过了就合入，然后开第二阶段。

## 第二阶段（比较之后，`ux/shell-files-<步>`）

删应用包这一层与 React 文件管理器及依赖，清单见下表；删完 `rg -i "package\b\|h5box/apps\|portal\.app\|window\.h5box\|appFile\|react"` 在
`src/`、`scripts/`、`tools/`、`tests/`（夹具除外）只剩无关的命中，`npm ls react` 为空，`npm run regress` 全绿。约删 2 800 行加 package-lock。

## 删什么（第二阶段；行号以 bbe2b0f 为准，开工前再核对）

| 对外接口 | 代码与文件 | 发出于 | 处置 |
| --- | --- | --- | --- |
| `AppInfo.type` 的 `'Package'`、`AppInfo.entry`；`apps()` 读 `~/.local/share/h5box/apps`、`/usr/share/h5box/apps`；`launch()`、`icon()` 认包的 id | `display/packages.ts` 全文；`apps.ts` 的 `scanPackages` 调用、`package()`、`packages` 字段与类型联合；`display.ts` 的 `launch` 里看登记 | v0.5.0 | 删，类型联合收窄（不兼容）；卷里已有的 apps 目录留作数据、不再登记 |
| `web.links` 收到的 `{ type: 'Package' }` | `api/display.ts` 的 `WebLink` 与问答（:34-35、:326-338） | v0.5.0 | 删这一支，`WebLink` 只剩 `Link` |
| Portal 的 `/__portal__/<盒>/app/<id>/` 路由、包页面的 WebSocket 拒绝 | `portal/sw.ts`（:329、:498-499）；`protocol.ts` 的 `{ box, app }`（`portalName`）；`shim.ts:94`；`client.ts` 的 `serveAppFile`、`fileBody`；`routing.ts` 文件头 | v0.5.0 | 删；SW 存在 Cache 里的客户表读回时丢掉带 `app` 的旧项 |
| `window.h5box`、`dist/portal.app.js` | `portal/app-stub.ts`、`portal/app.ts`（页面一侧分块第一阶段已另写一份）、`shared/app-api.ts`（`FILE_CHUNK` 搬到 `page-files.ts`）、`webwin.ts` 的 `takeAppCall`、`isPackage`；`build.mjs` 的 `portal.app` 入口 | v0.6.0 | 删（`load-script.ts` 截图还用，留） |
| `mkrootfs --package`、`dist/apps/<id>/`（含 `LICENSES.txt`）、镜像里的 `/usr/share/h5box/apps/org.h5box.files` | `tools/mkrootfs.mjs` 的 `PACKAGES`、`packages` 参数与帮助；`build.mjs` 的 `APPS`、`appFiles`、`jsx`；`licenses.mjs` 的 `appLicenses` 与图标署名；`pack-dist.mjs` 文件头；`regress-plan.ts` 的 portal 包与 apps 规则；`apps/` 整个目录 | v0.6.0 | 删 |
| 依赖 | `package.json` 的 `react`、`react-dom`、`@types/react`、`@types/react-dom`、`@cubone/react-file-manager`；`tsconfig.json` 的 `jsx`；`LICENSES/CC-BY-4.0.txt`（只有包里的图标用） | v0.6.0 | 删（夹具里的 React 与此无关） |
| 内部：显示的 `appFile`、`packageOf()`；frame 通道的 `open`、`read`、`close` | `display.ts` 的 `packageOf`、`appFile`；`kernel/display.ts` 的 `displayCall`；`api/link.ts` 的 `FRAME_CALLS`、`FRAME_DISPLAY_OPS`；`kernel/frame-gate.ts` 的 `open` 与 `ON_FILE` | 内部 | 删；`open`/`read`/`close` 只有包的大文件流在用，一并出 `FRAME_CALLS` |
| agent 的程序清单列 `Package` | `agent/desktop.ts:308` | v0.5.0 | 只认 `Application` |
| 文档 | `docs/app-packages.md`、`docs/prototypes/app-packages/`；`desktop.md`、`display.md:1134`、`images.md`（`--package`）、`architecture.md:125-137,171`、`testing.md:118` 提到包的句子；`gridcraft-explore.md` 的“路线二”（记作已不可行） | | app-packages.md“安全”里对 frame 的源、`Link` 页面够得着什么的分析搬进 desktop.md“网页窗口/安全”再删 |
| 测试 | `unit/packages.test.ts`、`unit/files-app.test.ts`、`unit/app-licenses.test.ts`、`e2e/steps/99-display-packages.mjs`、`99-display-files.mjs`；`app-api.test.ts`（分块那组若第一阶段已有同样的测试则删）；`desktop.test.ts` 的包一组；`display.test.ts` 的 `packageOf` 与包的 web 窗口；`display-web-links.test.ts` 的 Package；`frame.test.ts` 的 `open`、`appFile`；`portal.test.ts` 的 `appFile`；`image-cache*.ts` 的 `packages`；`pack-dist.test.ts` 的 apps 与 `portal.app.js`；`56-frame-reach.mjs` 的 `open` 改断言被拒 | | 删或改，不留跳过的 |

**还在用、不能删**：网页窗口（`webwin.ts` 的 iframe、`web.links` 的 `Link`、Portal 按端口的路由）；`PageFiles` 与显示的 `files`；`load-script.ts`；
`dnd.ts` 的拖入挂载（给 Wayland 程序）。**发版说明要写的**（下一版）：`'Package'` 与 `web.links` 的 `Package` 没了；两个 apps 目录不再登记；
`window.h5box` 与 `portal.app.js` 没了；`mkrootfs --package` 去掉（用了它的打镜像脚本要删这个参数）；文件管理器是桌面外壳的一部分，镜像里不再有它，
不用 `enablePortals()` 也有；新的 `box.display.openFiles()` 与 `windows()` 的新 `kind`。

## 安全上的变化（对照 [page-kernel-boundary-review.md](../security/page-kernel-boundary-review.md)）

| # | 第二阶段之后 | 依据 | 没核实的 |
| --- | --- | --- | --- |
| F1 | **不再成立**：没有包窗口、`takeAppCall`、按窗口给 `files` 的内核分支；文件窗口与桌面都不建浏览上下文，盒里的页面没有可导航或冒充的窗口。第一阶段期间照旧成立（包还在）。页面模式下 `Link` 页面本来就与嵌入页同源（desktop.md 已记，要嵌入方 `web.links` 同意），不是新的 | 删掉的代码；Chromium frame 模式下同源 iframe 碰不到 frame 文档（DIP，`56-frame-reach.mjs` 实测） | 第一阶段就在 `56-frame-reach.mjs` 加一条：Chromium frame 模式下盒里的页面调不到文件窗口与显示的 `files` |
| F2 | **仍成立且少一步**：Firefox、WebKit 里盒里的页面碰得到 frame 文档，直接调 `display files` 就是 root（审计 pid 0），不必先起一个包；还能调新的 `openFiles` 与目录订阅（多的只是界面与通知，不多权限）。只读 `open` 那一半第二阶段后**不再成立**（出了 `FRAME_CALLS`） | `FRAME_DISPLAY_OPS` 留着外壳要用的调用；两家够得着 frame 文档已实测 | 内核分不清屏幕与冒充屏幕的页面，只有分源能根治（已定往后放）；status.md 已知限制的措辞由主会话改 |
| F3 | **不变**：外壳自己的下载在 frame 文档里，仍要 `allow-downloads`，标志由子框架继承，范围仍是 frame 源上的所有页面 | `api/frame.ts` 的 `frameAttributes`；11-27 用户定的 | Firefox、WebKit 要不要手势没验 |
| F8 | 子框架的 `EOPNOTSUPP` 随 `app-stub.ts` 删掉；`open` 只认 `O_RDONLY` 随 `open` 出 frame 通道而无关；`blob:` 导航（`routing.ts` 的 `own()`，为下载而设）留着，`blob:` 文档拿不到任何接口。外壳的预览不用 `blob:` 地址（`createImageBitmap`），不动 frame 的 CSP | 代码 | `blob:` 文档是否继承 Portal 的 CSP 仍没验，仍只是提示 |

新的面：外壳以 `pageCred()` 往 `~/Desktop` 与各目录写，要授予的挂载照旧 `EROFS`（F4、F5 的修法用的就是这个身份）；不比包的 `files` 多权限。

## 风险

| 处 | 为什么容易出事 | 先做什么 |
| --- | --- | --- |
| 视图与合成器的仲裁 | 屏幕把 host 里非 iframe 的焦点都当成自己的；按在窗口元素上会被屏幕当成激活、发给合成器；agent 与用户的仲裁要算视图里的输入；桌面在所有窗口之下，按下的归属要分清 | 第一阶段第 1 序先做：一个只有列表的文件窗口加键盘来回的浏览器测试（照 `99-display-webwin.mjs` 的那几条），过了再往下写 |
| frame 模式的 CSP | `default-src 'self'`：`<style>`、`style` 字符串、`blob:` 图片都被挡 | 只用构造的样式表、CSSOM、`data:`、canvas；第 1 序在 frame 模式看控制台；要放开什么就交回来问 |
| 三个浏览器的系统拖入 | `dropEffect` 要在 `dragover` 里同步定；文件夹只在 `drop` 事件里能取条目；Firefox、WebKit 的 `webkitGetAsEntry` 与空目录没在这一项测过；Playwright 合成不了真的文件夹拖放 | 落点只用 DOM 判断；手测清单（三家 × 两种模式 × 文件、文件夹、空目录、撞名）写进回报 |
| 大目录 | `list` 每项同步 `lstat`、超 10 000 项静默截断；每项的 `catch` 也会吞掉外部目录查找抛的 Restart（推断，没核实：用户目录里的项或链接的类型可能不对）；订阅的目录一变就重列 | 在 Node 里对本地目录挂载 5 000 项带 `injectRestarts` 量；截断时界面要说；重列合并在 100 ms 里；视图按需渲染 |
| 与 `files.copy` 逐步重跑 | fb291df 让 `copy` 的每一步单独重跑、不回滚；引擎按文件逐个调，取消与失败落在文件之间，已复制的留着、照实说 | 引擎的测试带 `injectRestarts` 跑一遍 |
| 桌面语言 | 桌面语言与终端已合入：`ScreenInit` 多了 `lang`，`launch()` 的默认 `LANG` 跟桌面走，`%c` 按它取名 | 外壳的文字跟桌面的 `lang` 走；按类型打开的程序经 `launch()` 起，语言自然一致 |

## 留给领任务的人判断

图标的样子（本项目画的几种通用 SVG，`data:`）、各类的次序（建议文件夹在前）；位置的名字取法；视图内部的模块再怎么拆（不超预算）；工具栏放哪些按钮；
任务面板放在哪（建议任务栏上方，桌面与窗口共用一个）；双击桌面上的文件夹每次开新窗口还是抬起已开的；订阅的目录数的上限；提交怎么拆。

## 已定（主会话 11-28，照做）

1. 文件管理器窗口在 `windows()` 里用新的 `kind`（名字自定，如 `'files'`），不借 `kind: 'web'` 配一个假的 `url`；带当前目录，`pid` 0。
   agent 的窗口清单照样列它（它占着屏幕、挡着别的窗口，能抬起、最小化、关掉），并说明这是内置的文件管理器、截图里看不到内容。
2. agent 不能起它，`apps()` 里不列它（agent 有文件工具）。开它的显示调用对嵌入方公开（如 `box.display.openFiles(path?)`，没接桌面时报错），
   写进 display.md 并加测试；agent 的工具不加。
3. 不给嵌入方加关掉内置文件管理器的选项；`attach` 的 `drop: false` 照旧管住所有拖入（桌面、文件管理器也不收）。
4. 位置图标做。`~/Desktop` 或当前目录是只读、要授予的挂载时，拖入照旧失败（`EROFS`），用桌面的提示说清原因；不自动弹授予。
5. 外壳有一个文件层（模型与监视、操作引擎、共用剪贴板、按类型打开、位置）与一个自己写的视图（纯 DOM 加 TypeScript），桌面与文件窗口是它的
   两种用法；不把现有的 React 文件管理器搬进外壳。
6. 包版文件管理器在第一阶段原样留着；比较之后的第二阶段连同应用包这一层、react-file-manager 与它带来的依赖一起删。
7. 拖到桌面上的文件由外壳自己处理：经文件接口写进 `~/Desktop`，外壳监视着这个目录，图标随之出现；不为此启动任何程序。
8. 这一轮不做的，照“目标与不做的事”的右栏。
9. 两条实现并行、交了再比：本任务书这一条独立完成，不看别的 `ux/` 分支与另一份任务书。

## 必须交回来问的

1. 原型表明自己写的视图在屏幕的文档里做不成（仲裁、焦点理不清），要改走 iframe 之类新的浏览上下文（安全结论随之变）。
2. 要动 frame 的 CSP、`sandbox` 或 `allow` 才做得成的：写明被挡的是什么、最小要放开哪一条，先别改。
3. 要改公开类型或接口而上面没列的；任何要改 `AGENTS.md`、`README`、`NOTICE`、`status.md` 的（写进回报，由主会话改：NOTICE 第 287–300 行的
   `portal.app.js` 与文件管理器，第二阶段后 React 一族的条目；status.md 第 34–36、270、272、296、321–322、368–369、396 行）。

## 环境与边界

- 全新云端容器：`npm install`；`npm run build`；单元、集成单文件 `node --test --test-concurrency=1 <文件>`；浏览器单步 `STEP_FILES=<文件> npm run test:e2e`；
  这些测试用共用的测试镜像（`tests/integration/image-cache.ts`），不要程序包；要 foot、SDL 的步骤在程序包缺时带原因跳过，交主会话跑。
- 不连工作站；不重编程序与程序包；不改 `AGENTS.md`、`README.md`、`NOTICE`、`docs/status.md`。
- 提交照 CLAUDE.md：中文 `type:简短说明`，下面每行 `- 描述`；第一阶段一个分支 `ux/shell-files`，测试与代码同一提交或相邻提交。
- 独立性的限制已解除（见“第一阶段收尾”）：另两条分支可以看、可以借鉴。
- 身份与隐私：提交、代码、文档里不写个人信息、本机路径与会话标识；第三方的东西先读许可原文；不用 BrowserPod 的代码或资源。
- 修 Bug 先复现、定位根因，带回归测试；不为过测试而改、跳过或删测试（第二阶段删包的测试是因为被测的东西删了）；偶发失败先查测试自己的竞争。

## 回报里要有

第一阶段交时附这张自评表（两条实现用同一张表比，每格写结果与怎么验的）：

| 项 | 要写的 |
| --- | --- |
| “浑然一体”逐条 | 上面第一阶段表“验收”里每一条（同样子、同动作与键位、剪切粘贴跨视图、系统拖入四种落点、内部拖动、实时、键盘与焦点、大目录、按类型打开）：做到、部分、没做，各附怎么验的（测试名或手测步骤） |
| dist 的字节 | `npm run build` 前后 dist 里每个改动的文件的字节与 gzip -9（至少 `desktop.js`、`files.js`、`screen.js`、`shell.js`、`webwin.js`、`display.js`、`h5box.js`、`frame.js`） |
| 代码行数 | 新增与删除的行数，产品与测试分开（`git diff --numstat` 按目录合计） |
| 测试 | 新增的测试数（单元、集成、浏览器分开）；`npm run regress` 各道的结果 |
| 浏览器与模式 | Chromium、Firefox、WebKit × 页面、frame：各自实测到哪一步（自动的与手测的分开；没法跑的写明交主会话） |
| 缺口与偶发 | 已知没做好的、偶发的失败与归类、没查清的 |

另写：碰到了“必须交回来问的”哪几条、怎么暂时处理的；仲裁原型（第 1 序）的结论；大目录的实测。
