# 任务书：文件管理器内置进桌面，桌面显示 `~/Desktop` 的文件、能从外面拖入、按类型打开；拆掉应用包这一层

> 2026-11-28 写，交给接手的人独立完成（不连工作站），分四步、每步一个分支、各自过回归各自合入，按次序做。做完主会话把“方案”并进
> [desktop.md](../desktop.md)（拖入的部分进 [display.md](../display.md)“拖入”），删掉 [app-packages.md](../app-packages.md) 与本任务书。
>
> **进度（11-28）**：项目所有者已在对话里调整了这份任务的方向（桌面与文件管理器要做成一体），以对话里的要求为准。

## 目标与不做的事

项目所有者 11-28 定的方向：现在的图形桌面不像真的桌面（外面的文件拖不进来；挂进来的目录在桌面上看不到）；文件管理器直接内置进桌面，
应用包这一层不要了。应用包只有文件管理器一个用户，第 2–6 步一直没做；安全审查里“盒里的页面经同源的包窗口拿到文件接口”（F1）正是这一层
带来的。**网页窗口保留**（`Link` 条目、端口预览要用）。

| 要做 | 不做 |
| --- | --- |
| 文件管理器是桌面外壳自带的工具：直接用页面一侧的文件接口（显示的 `files` 调用 → 内核 `PageFiles`），不经包页面、不经 `window.h5box`；界面与功能原样搬（新建、改名、删除、复制、剪切粘贴、上传、下载、预览、多选、排序、中英文、快捷键） | 文件管理器的新功能（文件夹下载、权限与属主、文件变了自己刷新、回收站） |
| 桌面显示 `~/Desktop` 里的文件与文件夹（`.desktop` 启动器照旧）；外面拖文件或文件夹到桌面落进 `~/Desktop`，拖到文件管理器窗口落进它的当前目录（不覆盖，沿用上传的规则） | 桌面上的拖动排列与记住位置、右键菜单、桌面上改名删除（在文件管理器里做）、缩略图、从盒里拖出到系统 |
| 双击文件夹用文件管理器打开；双击文件用登记了这种类型的程序打开（`MimeType` 与 `%f`/`%F`），没有的预览或下载 | `mimeapps.list`、“打开方式”菜单、盒里程序之间的拖放 |
| 挂进来的目录在文件管理器侧栏列为位置；桌面上的位置图标（建议做，见“方案”） | 精简 box、无头、手机布局 |
| 删掉应用包的登记、安装、包页面的接口、Portal 的包路由及其文档与测试，不留兼容壳 | 分源（11-27 定往后放）；动网页窗口与 `web.links` 的 `Link` 一支 |

## 现状（`main` 的 460a6d6）

| 处 | 现在怎样 |
| --- | --- |
| 桌面 `src/display/desktop.ts:236-276` | `.desk` 网格放在屏幕元素里（`h.screen.prepend`，z-index 0，窗口元素叠在上面）；只画 `apps()` 里 `desktop: true` 的启动器（`:256`），普通文件不画 |
| 外壳载入 `src/display/page.ts:376-381` | `desktop.js` 从 `import.meta.url` 旁按需载入，样式是构造的样式表；调用都走 `DisplayCall`（页面模式 `api/display.ts:78` 嵌入方的链路，frame 模式 `frame/frame.ts:107-112` 的 `FrameKernel`） |
| 拖入 `src/display/page-drop.ts:78-152` | 屏幕元素上带文件的拖动全交合成器（`dnd.ts`）：落在程序上挂成只读 Blob（`/run/user/0/drop/N`，`KEEP` 16）；落在桌面空处没有程序接，被拒。文件夹经 `webkitGetAsEntry` 读（`filesOf`/`walk`，`MAX_DROP` 4096） |
| 键盘 `page.ts:610-614`、`:665-671` | 屏幕只收 `mine()`（屏幕元素、输入法框）的键；焦点进 host 里不是 iframe 的元素就当屏幕拿了键盘 |
| 文件管理器 `apps/files/src/`（main.tsx 294 行、box.ts、upload.ts、strings.ts） | 包 `org.h5box.files`，在网页窗口的 iframe 里，经 `window.h5box.files`；拖入只收文件、跳过文件夹（main.tsx:166）；双击只预览或下载（:191-215）；起点 `/root`（:15） |
| react-file-manager 1.37.0 | 快捷键挂在 `window` 的 `keydown` 上、不看焦点在哪；点外面关菜单挂在 `document` 的 `click`/`mousedown`（捕获）上、用 `contains(target)` 判断——在 iframe 里无害，搬进屏幕的文档就会收到别的窗口的键、在 shadow root 里把里面的点击当成外面 |
| 文件接口 | 页面一侧分块 `src/portal/app.ts:87-140`（`pageFiles()`）；屏幕 `webwin.ts:75-110`（`takeAppCall`、`isPackage`）→ 显示 `files` → 内核 `kernel/display.ts:385-389`（`packageOf()` 后 `new PageFiles(k).call`）；`PageFiles` 在 `kernel/page-files.ts`（`pageCred()`，`copy` 逐步重跑 `:70-75`、`:290-313`，`list` 至多 10 000 项、超了静默截断 `:162`） |
| 登记与打开 | `display/packages.ts`（249 行）、`apps.ts:451`；`launch()` 经 `askLink` 与 `web.links`（`display.ts:2924`），包的文件 `display.ts:3019` `appFile` → `portal/client.ts:429-470`（大文件经 frame 通道的 `open`/`read`/`close` 流） |
| 按类型打开的零件 | `apps.ts:351` 已读 `MimeType`；`launch(id, { files })`（`apps.ts:89-90`）与 `%f`/`%F` 的展开（`desktop-entry.ts:169-185`）已有；`tools/toolchain/desktop/wordcraft.desktop`、`gridcraft.desktop` 已写 `MimeType`（.docx；.xlsx、.ods、.csv 等） |
| 挂载变化 | `vfs.mountsChanged`（`kernel/display.ts:119-127` 已挂上，`onApps` 因此在挂载变时说）；没有列出挂载的公开接口 |

## 方案

**文件管理器画在哪**（这一条定了别的才定得下，第 1 步先做原型验证）：

| 做法 | 好处 | 代价 |
| --- | --- | --- |
| **推荐：屏幕所在的文档里，每个窗口一个嵌套的 shadow root**，React 挂在里面，样式用构造的样式表 | 不新建浏览上下文：Chromium 的 frame 模式下盒里的页面碰不到 frame 的文档（DIP，`56-frame-reach.mjs` 实测），F1 的路整个没了；不经 Portal、不要 `enablePortals()` | react-file-manager 的全局监听要收进自己的根：构建时对钉死的 1.37.0 打补丁（同 `upload.ts` 换 `XMLHttpRequest`、`just-bash-patch.ts` 的做法，版本对不上即构建失败）；指针与键盘的归属要自己分 |
| 备选：外壳自己建的 `about:blank` iframe，把文件接口直接交给它 | 全局监听、样式原样隔离；键盘交接复用网页窗口的 | 与 `Link` 页面同源的兄弟框架：能不能被导航或直接调用，Chromium frame 模式下没验过（审查 F1 的“待验证”）——**走这条要先交回来问** |

**形态**

| 项 | 怎样 |
| --- | --- |
| 窗口 | 合成器里是网页窗口的一种：同一个栈、框、任务栏按钮、16 个上限、`detach()` 关掉；开它不问嵌入方（不是盒里的内容），不经 `askLink`、Portal、`web.links`。新的显示调用开它（如 `openFiles(path?)`），页面一侧 `webwin.ts` 认出它时挂文件管理器而不是 iframe；`files.js` 在第一个这样的窗口出现时才载入 |
| 文件接口 | 外壳调显示的 `files`，参数是 `(操作, ...参数)`，不带窗口号；内核照旧 `new PageFiles(k).call()`（`pageCred()`、审计 pid 0、要授予的挂载 `EROFS`）。页面一侧分块的 `pageFiles()` 搬到 `src/display/files/`，`call` 换成 `DisplayCall` |
| 入口 | 启动器菜单第一项“文件管理器 / Files”（外壳的文字，不来自 `apps()`）；双击桌面上的文件夹、位置图标；任务栏按钮同别的窗口 |
| 桌面 | 一个网格：位置图标、`~/Desktop` 里的文件夹与文件、启动器（`.desktop` 及指向它的链接照旧由 `apps()` 给，名字以 `.desktop` 结尾却没登记上的当普通文件）。文件图标是本项目画的几种通用 SVG（文件夹、文件、图片、文档、表格），名字只当文本。单击选中、双击或 Enter 打开，方向键同现在。至多画 256 项，多的最后一格“还有 N 项”开文件管理器 |
| 桌面的刷新 | 显示已经看着 `~/Desktop`（`KernelFiles.watch`）：名字有增删就经屏幕的端口发一条消息（同 `apps`），桌面再列一次 |
| 位置 | 新的显示调用列出嵌入方挂的外部存储（本地目录、OPFS、宿主目录、`box.mount` 的文件）：路径、名字、只读、要不要授予；不含 `/run/user/0/drop/*`、`/proc` 一类、家目录本身与已在 `~/Desktop` 里的。挂载变时经 `mountsChanged` 说。字段看 vfs 的挂载表给得出什么 |
| 位置上桌面（建议做） | 每个位置一个虚拟图标排在最前，双击用文件管理器开在那里；不往 `~/Desktop` 写东西（不弄脏用户的卷）。理由：用户说的“挂进来的看不到”就是指桌面；挂载一般只有一两个；拖入的 16 个只读挂载不算，不会挤满。不做的代价：用户得先开文件管理器才知道挂在哪 |
| 拖入 | `page-drop.ts` 在 `dragover`/`drop` 时看 `composedPath()`：在文件管理器窗口上 → 它的当前目录；在 `.desk` 上、不在任何窗口元素上 → `~/Desktop`（落在文件夹或位置图标上 → 那个目录，建议）；在 Wayland 窗口上 → 照旧交合成器；`Link` 的 iframe 由浏览器交给它自己。前两种 `dropEffect` 当场定为 `copy`，不问合成器。只收文件与文件夹，文字不收 |
| 拖入怎么写 | 文件用 `upload.ts` 的 `writeNew`（首块 `exclusive`，撞名换“名 (2).扩展名”，从不覆盖，可取消）；文件夹：顶层名字用不带 `recursive` 的 `mkdir`、`EEXIST` 就换名再建，里面逐个 `mkdir` 与 `writeNew`（新建的目录里不会撞名）。读条目复用 `page-drop.ts` 的 `walk`/`filesOf`（4096 项上限）。进度与失败用桌面的提示（同上传：已写的留着、说哪一个失败）。**不走“只读挂载再 `files.copy`”**：一次调用没有进度与取消；中途失败留一半（fb291df 只让 `copy` 的每一步单独重跑，不回滚）；还占拖入挂载的 16 个名额 |
| 按类型打开 | 类型按扩展名一张表（`src/display/files/mime.ts`；可从删掉前的 `packages.ts` 的表起头，补上 .docx、.xlsx、.xlsm、.xlsb、.ods、.csv、.tsv）；`apps()` 里 `MimeType` 含它的 `Application`（含 `noDisplay` 的）按 `apps()` 的次序取第一个，`launch(id, { files: [路径] })`；没有的：图片、文本用文件管理器的预览，别的下载。文件夹 → 文件管理器；`.desktop` → 照旧启动。桌面与文件管理器用同一个函数 |

**两种模式下**

| | 页面模式 | frame 模式 |
| --- | --- | --- |
| 在哪个文档画 | 嵌入页的文档，屏幕的 shadow root 里（同 `desktop.js`） | frame 的文档（`frame/frame.ts:112` 把屏幕放在 `document.body`） |
| 脚本 | `files.js` 在 `page.ts` 旁按 `import.meta.url` 取 | 同，从 frame 的源上取；frame 的 CSP 只有 `default-src 'self'`：样式只能用构造的样式表，React 的 `style` 经 CSSOM 设（推断可行，要在 frame 模式实测） |
| 文件接口 | `DisplayCall` → 嵌入方的 `link.call('display', 'files', …)` | `FrameKernel` 的 `display files`，`frame-gate.ts` 按 `FRAME_DISPLAY_OPS` 放行 |
| 拖放事件 | 嵌入页文档里屏幕元素上的 `drag*`（`attach` 的 `drop: false` 时全归嵌入页，桌面也不收） | 浏览器直接发给 frame 的文档，同一份 `page-drop.ts`（display.md“拖入”已核对不要新的 `allow`） |
| 下载 | 嵌入页里 `a.download` | 要 frame 的 `sandbox` 带 `allow-downloads`（`api/frame.ts:63`，已有，F3） |

## 删什么

| 对外接口 | 代码与文件 | 发出于 | 处置 |
| --- | --- | --- | --- |
| `AppInfo.type` 的 `'Package'`、`AppInfo.entry`；`apps()` 读 `~/.local/share/h5box/apps`、`/usr/share/h5box/apps`；`launch()`、`icon()` 认包的 id | `display/packages.ts` 全文；`apps.ts:2,14,26-29,209-210,310-316,451` 一带；`display.ts:2926` 看登记 | v0.5.0 | 删，类型联合收窄（不兼容）；卷里已有的 apps 目录留作数据、不再登记 |
| `web.links` 收到的 `{ type: 'Package' }` | `api/display.ts:34-35,273,326-338` | v0.5.0 | 删这一支，`WebLink` 只剩 `Link` |
| Portal 的 `/__portal__/<盒>/app/<id>/` 路由、包页面的 WebSocket 拒绝 | `portal/sw.ts:329,498-499`；`protocol.ts:39,236` 的 `{ box, app }`；`shim.ts:94`；`client.ts:13,417,429-470`；`routing.ts:4` 的注释 | v0.5.0 | 删；SW 存在 Cache 里的客户表读回时丢掉带 `app` 的旧项 |
| `window.h5box`（`app.id`、`files`）、`dist/portal.app.js` | `portal/app-stub.ts`、`portal/app.ts`（分块第 1 步已搬走）、`shared/app-api.ts`（`FILE_CHUNK` 搬到 `page-files.ts`）、`webwin.ts:14,68-110,293-303`；`build.mjs:86-87,180` | v0.6.0 | 删（`load-script.ts` 截图还用，留） |
| `mkrootfs --package`、`dist/apps/<id>/`（含 `LICENSES.txt`）、镜像里的 `/usr/share/h5box/apps/org.h5box.files` | `tools/mkrootfs.mjs:27,258-259,328-332,556-563,645,662,719`；`build.mjs:116-170`（`APPS`、`appFiles`）；`licenses.mjs:95-120`（`appLicenses`；其中 react-icons 的 CC BY 4.0 署名要并进 `pack-dist` 的 `THIRD-PARTY-LICENSES.txt`）；`pack-dist.mjs:10`；`regress-plan.ts:49-50,140` | v0.6.0 | 第 1 步删（不再有包可装） |
| 内部：显示的 `appFile`、`packageOf()`、`files` 带窗口号的形状；frame 通道的 `open`、`read`、`close` | `display.ts:36,3008-3022`；`kernel/display.ts:385-389`；`api/link.ts:190-199`；`kernel/frame-gate.ts:26` 与 `ON_FILE` | 内部 | 删；`open`/`read`/`close` 只有包的大文件流在用（`client.ts:450`），一并出 `FRAME_CALLS` |
| agent 的程序清单列 `Package` | `agent/desktop.ts:308` | v0.5.0 | 只认 `Application` |
| 文档 | `docs/app-packages.md` 整份、`docs/prototypes/app-packages/`；`desktop.md`、`display.md`、`images.md`（`--package`）、`architecture.md:125-137,171`、`display.md:1134`、`testing.md:118` 提到包的句子；`gridcraft-explore.md` 的“路线二”（记作已不可行） | | app-packages.md 里“安全”对 frame 的源、`Link` 页面够得着什么的分析搬进 desktop.md“网页窗口/安全”再删 |
| 测试 | `unit/packages.test.ts`、`e2e/steps/99-display-packages.mjs`、`unit/app-licenses.test.ts`；`app-api.test.ts` 的屏幕检查（分块那组随 `pageFiles()` 搬）；`desktop.test.ts:150-` 的包一组；`display.test.ts:3835,4059-4070`；`display-web-links.test.ts:41,109-114`；`frame.test.ts:1110-1137`；`portal.test.ts:565,598`；`image-cache*.ts` 的 `packages`；`pack-dist.test.ts:65-66`；`56-frame-reach.mjs:94-103`（`open` 改成断言被拒） | | 删或改，不留跳过的 |

**还在用、不能删**：网页窗口（`webwin.ts` 的 iframe 一支、`web.links` 的 `Link`、Portal 按端口的路由）；`PageFiles` 与显示的 `files`；`load-script.ts`；
`page-drop.ts`、`dnd.ts` 的拖入挂载（给 Wayland 程序）；react-file-manager 等依赖与 NOTICE 里的条目（只改放在哪）。

**发版说明要写的**（下一版）：`'Package'` 与 `web.links` 的 `Package` 没了；`/usr/share/h5box/apps`、`~/.local/share/h5box/apps` 不再登记；
`window.h5box` 与 `portal.app.js` 没了；`mkrootfs --package` 去掉（用了它的打镜像脚本要删这个参数）；文件管理器改在 dist 的 `files.js`，镜像里不再有它；
不用 `enablePortals()` 也有文件管理器。

## 安全上的变化（对照 [page-kernel-boundary-review.md](../security/page-kernel-boundary-review.md)）

| # | 改完之后 | 依据 | 没核实的 |
| --- | --- | --- | --- |
| F1 | 按推荐做法**不再成立**：没有包窗口、`takeAppCall`、按窗口给 `files` 的内核分支，盒里的页面没有可导航或冒充的窗口。页面模式下 `Link` 页面本来就与嵌入页同源、读写得到嵌入页（desktop.md 已记、要嵌入方 `web.links` 同意），不是新的 | 第 2 步删掉的代码；Chromium frame 模式下同源 iframe 碰不到 frame 文档（DIP，`56-frame-reach.mjs` 实测） | 走备选（iframe）时这条要重新评估；删完要在 `56-frame-reach.mjs` 里加一条：盒里的页面在 Chromium frame 模式下调不到文件管理器 |
| F2 | **仍成立且少一步**：Firefox、WebKit 里盒里的页面碰得到 frame 文档，直接调 `display files` 就是 root（审计 pid 0），不再要先 `launch` 一个包。只读的 `open` 那一半**不再成立**（`open`/`read`/`close` 出了 `FRAME_CALLS`） | `FRAME_DISPLAY_OPS` 留着 `files`（外壳要用）；`56-frame-reach.mjs` 已实测这两家够得着 frame 文档 | 内核分不清屏幕与冒充屏幕的页面，只有分源能根治（已定往后放）；status.md 已知限制的措辞由主会话改 |
| F3 | **不变**：外壳自己的下载就在 frame 文档里，仍要 `allow-downloads`，sandbox 标志由子框架继承，范围仍是 frame 源上的所有页面 | `api/frame.ts:63`；11-27 用户定的 | 同审查：Firefox、WebKit 要不要手势没验 |
| F8 | 子框架的 `EOPNOTSUPP` 随 `app-stub.ts` 删掉，不复存在；`open` 只认 `O_RDONLY` 一条随 `open` 出 frame 通道而无关；`blob:` 导航（`routing.ts:43`，为下载而设，与包无关）留着，`blob:` 文档不再能拿到任何接口 | 代码 | `blob:` 文档是否继承 Portal 的 CSP 仍没验，仍只是提示 |

新的面：外壳以 `pageCred()` 往 `~/Desktop` 与当前目录写，要授予的挂载照旧 `EROFS`（F4、F5 的修法就是这个身份）；没有比现在包的 `files` 多出的权限。

## 分步与验收（分支 `ux/desktop-files-<步>`，从最新 `main` 开，按次序）

次序调了：原建议的“删包”放在第 2 步。第 1 步之后包这一层已经没有用户，先删能最早关掉 F1、减掉第 3、4 步要绕开的代码（`apps.ts` 的登记、
`display.ts` 的网页窗口、启动器的 `Package`），不兼容的改动也集中在同一版里。

| 步 | 做什么 | 验收 | 测试 | 文档 | 体量 |
| --- | --- | --- | --- | --- | --- |
| 1 内置文件管理器 | `apps/files/src/` 搬进 `src/display/files/`（React 挂在嵌套 shadow root；react-file-manager 的 `window`/`document` 监听经构建补丁收进自己的根）；页面一侧分块搬来；显示开它的调用与 `webwin.ts` 的挂载；启动器第一项；`build.mjs` 出 `dist/files.js`；删包版的文件管理器与 `--package`、`dist/apps`、`appLicenses`；包的 `files` 改名 `packageFiles`（第 2 步删），外壳用新的 `files` | 两种模式下：功能与快捷键同现在；焦点在 foot 时按 Delete、Ctrl+V 不动文件管理器；在文件管理器里打字不进 foot；菜单点里面不关、点外面关；拖动、缩放窗口；Chromium frame 模式下 CSP 不报错；`npm run regress` 全绿 | `files-app.test.ts` 改路径；`99-display-files.mjs` 重写（从启动器开、经界面上传 2.5 MiB 再 `box.readFile` 核对、拖文件进窗口、预览、上面几条键盘与焦点）；显示的新调用进 `display.test.ts`；`pack-dist.test.ts` | desktop.md 加“文件管理器”（取 app-packages.md“第 6 步”）；images.md 删 `--package` | 搬 ≈ 900 行，新 ≈ 300–400 行，测试改 ≈ 400 行；中偏大 |
| 2 删包这一层 | 上面“删什么”余下各行 | `rg -i "package\b\|h5box/apps\|portal\.app\|window\.h5box\|appFile"` 只剩无关的命中；`npm run regress` 全绿 | 上表“测试”一行；`56-frame-reach.mjs` 的 `open` 改断言被拒 | 删 app-packages.md 与原型目录，安全分析搬进 desktop.md；architecture、testing、display、gridcraft-explore 的句子 | 删 ≈ 2 000 行，加 ≈ 100 行；小风险 |
| 3 桌面显示文件、拖入、位置 | 桌面网格画 `~/Desktop` 的文件与文件夹、位置图标；显示的 `~/Desktop` 变化消息与列位置的调用；`page-drop.ts` 按落点分流；文件夹拖入；文件管理器侧栏的位置 | 外面拖文件、文件夹（含空目录、撞名）到桌面落进 `~/Desktop`、图标出现；拖到文件管理器落进当前目录；拖到 SDL 程序照旧；`drop: false` 时都不收；挂本地目录后侧栏与桌面出现、卸了消失；家目录是要授予的挂载时说明 `EROFS` | 单元：落点分流、文件夹写法（假的 `files`，撞名、取消、失败留下已写的）、位置的筛选；集成（Node）：显示的新调用与变化消息；浏览器新步骤 `99-display-desk.mjs`（两种模式；Playwright 合成拖放用 `DataTransfer`，文件夹的 `webkitGetAsEntry` 合成不了的带原因跳过、交主会话手测） | desktop.md 桌面一节；display.md“拖入”加落点表 | ≈ 700–900 行；大 |
| 4 按类型打开 | `mime.ts`；挑程序与 `launch(id, { files })`；桌面与文件管理器双击接上 | 测试镜像里放一个 `MimeType=application/vnd.openxmlformats-officedocument.wordprocessingml.document` 的条目（`Exec` 是把参数写进文件的脚本）：双击 .docx 起它、参数是盒里的路径；多选回车：`%F` 一个进程、`%f` 每个一个（照 `desktop-entry.ts` 现有的规则，不合规范就报）；没有程序的图片预览、未知的下载 | 单元：扩展名表、挑程序；集成：`launch` 带文件；浏览器步骤加双击两条 | desktop.md“分步与以后”第 3 步改成已做 | ≈ 300 行；小 |

每步：类型检查、`npm run regress -- --plan` 与 `npm run regress`（按改动）；有无头 Chromium 时浏览器一道随之跑，Firefox、WebKit 由主会话在工作站跑。

## 风险

| 处 | 为什么容易出事 | 先做什么 |
| --- | --- | --- |
| react-file-manager 进 shadow root | 全局 `keydown` 快捷键（Delete、Ctrl+V、F2）不看焦点，搬进屏幕的文档就会作用到别的窗口的按键；点外面关菜单的判断在 shadow root 里失灵 | 第 1 步先做原型：只挂组件、核对这两条与 CSS，再搬别的；补丁对不上版本时构建失败 |
| frame 模式 | CSP 只有 `default-src 'self'`；脚本从 frame 的源取；Playwright 的 Firefox 进不了跨源 frame（只能看像素与接口） | 每步都跑 frame 模式；Firefox 的 frame 模式交主会话 |
| 焦点与键盘交接 | 屏幕把 host 里非 iframe 的焦点都当成自己的（`page.ts:665`）；指针按在窗口里会被屏幕当成激活、发给合成器；agent 与用户的仲裁要算它的输入 | 给“工具窗口”一个与 iframe 并列的判断；照 `99-display-webwin.mjs` 的键盘来回那几条写测试 |
| 三个浏览器的拖放 | `dropEffect` 要在 `dragover` 里同步定；文件夹只在 `drop` 事件里能取条目；Firefox、WebKit 的 `webkitGetAsEntry` 与空目录的行为没在这一步测过；Playwright 合成不了真的文件夹拖放 | 落点判断只用 DOM，不等合成器；手测清单写进回报 |
| 大目录 | `list` 每项同步 `lstat`、超 10 000 项静默截断（`page-files.ts:162`）；每项的 `catch` 也会吞掉外部目录查找抛的 Restart（推断，没核实：可能让用户目录里的项或链接的类型不对）；桌面每次变化都重列 | 先在 Node 里对本地目录挂载 5 000 项、带 `injectRestarts` 量一遍；截断时界面要说；桌面只画 256 项 |
| 与 `files.copy` 逐步重跑 | 粘贴仍用 `copy`（fb291df：每步单独重跑、不回滚，中途失败留一半）；拖入不用它，只用 `write`/`mkdir`（fb291df 已核对它们的查找都在改动之前） | 不改 `copy`；拖入的测试也跑一遍 `injectRestarts` |

## 留给领任务的人判断

桌面网格里各类的次序与图标的样子；位置的名字取法；落在桌面文件夹图标上进那个文件夹（建议做）；双击桌面上的文件夹每次开新窗口还是抬起已开的；
文件管理器窗口的默认大小与起始目录（双击位置时开在那里，否则 `/root`）；`files.js` 里 CSS 的带法（只要过 frame 的 CSP）；补丁的写法；
同类型有几个程序时的取法（不超出“`apps()` 次序第一个”太多）；各步内部的提交怎么拆。

## 已定（主会话 11-28，照做）

1. 文件管理器窗口在 `windows()` 里用新的 `kind`（名字自定，如 `'files'`），不借 `kind: 'web'` 配一个假的 `url`；带当前目录，`pid` 0。
   agent 的窗口清单照样列它（它占着屏幕、挡着别的窗口，能抬起、最小化、关掉），并说明这是内置的文件管理器、截图里看不到内容。
2. agent 不能起它，`apps()` 里不列它（agent 有文件工具）。开它的显示调用对嵌入方公开（如 `box.display.openFiles(path?)`，没接桌面时报错），
   写进 display.md 并加测试；agent 的工具不加。
3. 不给嵌入方加关掉内置文件管理器的选项；`attach` 的 `drop: false` 照旧管住所有拖入（桌面、文件管理器也不收）。
4. 位置图标做。`~/Desktop` 或当前目录是只读、要授予的挂载时，拖入照旧失败（`EROFS`），用桌面的提示说清原因；不自动弹授予。

## 必须交回来问的

1. 原型表明 shadow root 做不成、要走 iframe 备选（安全结论随之变）。
2. 要动 frame 的 CSP、`sandbox` 或 `allow` 才做得成的（比如预览图片用的 `blob:` 被 `default-src 'self'` 挡住）：写明被挡的是什么、
   最小要放开哪一条，先别改。
3. 要改公开类型或接口而上面没列的；任何要改 `AGENTS.md`、`README`、`NOTICE`、`status.md` 的（写进回报，由主会话改：NOTICE 第 287–300 行的 `portal.app.js` 与文件管理器的位置，status.md 第 34–36、272、296、321、368–369、396 行）。

## 环境与边界

- 全新云端容器：`npm install`；`npm run build`；单元、集成单文件 `node --test --test-concurrency=1 <文件>`；浏览器单步 `STEP_FILES=99-display-files.mjs npm run test:e2e`；
  这些测试用共用的测试镜像（`tests/integration/image-cache.ts`），不要程序包；要 foot、SDL 的步骤在程序包缺时带原因跳过，交主会话跑。
- 不连工作站；不重编程序与程序包；不改 `AGENTS.md`、`README.md`、`NOTICE`、`docs/status.md`。
- 提交照 CLAUDE.md：中文 `type:简短说明`，下面每行 `- 描述`；每步一个分支，测试与代码同一提交或相邻提交。
- 身份与隐私：提交、代码、文档里不写个人信息、本机路径与会话标识；第三方的东西先读许可原文；不用 BrowserPod 的代码或资源。
- 修 Bug 先复现、定位根因，带回归测试；不为过测试而改、跳过或删测试（删包的测试是因为被测的东西删了）；偶发失败先查测试自己的竞争。

## 回报里要有

每步：分支与提交；改了哪些文件（按“删什么”“形态”的行对上）；`npm run regress` 的结果（各道的数）；没跑的浏览器与要主会话手测的清单
（Firefox、WebKit 的拖文件夹、frame 模式的键盘）；原型的结论（第 1 步：两条全局监听与 CSS 在 shadow root 里怎样了）；大目录的实测；
“必须交回来问的”里碰到了哪几条、怎么暂时处理的；没查清的与偶发的。
