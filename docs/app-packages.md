# 应用包：设计稿

> 状态：设计稿与原型（2026-11-24），**没有实现**。权限的模型用户已定（见下一段），怎么给内容还等一问的回答（“要用户定的”）。原型在 [prototypes/app-packages/](../prototypes/app-packages/README.md)：不起盒，
> 包的文件由宿主页放在内存里当作从盒里读出的，其余（SW、iframe、策略、头）照 h5box 的部署。表里只有它量到的数（浏览器、模式、轮数都写着），
> 推出来的标“推断”。网页窗口这一层（已做）见 [desktop.md](desktop.md)“网页窗口”。

**权限的模型（用户 2026-11-24 定）**：应用包的权限就等于盒里任何一个程序的权限，信任边界是盒子而不是包。所以清单不声明能力，装与用都没有
逐包的同意，包与包之间不设墙；要守的只有盒子这一道：页面拿到的不比盒里的程序多。

## 这是什么，能做什么，怎么用

**应用包**是用网页做的程序：一个 zip（扩展名 `.h5app`），里面一个清单 `manifest.json`（名字、图标、入口页）加网页代码。装进盒的
文件系统后它是一个登记的程序：桌面上有图标、启动器里有它，双击或 `launch()` 开在网页窗口里，与 Wayland 的窗口一起叠放、进任务栏。内容由 h5box
从盒里的文件直接给，不要盒里起 HTTP 服务。页面里有 h5box 的**标准脚本**，经它：

- **agent 看得见、操作得了**：截图里有窗口的内容（页面自己把 DOM 画成图交给屏幕），agent 的点击、打字由标准脚本在页面里合成；
- **用户在窗口里的操作算用户的**（仲裁的安静期照常，agent 让着）；
- 标题随页面；读写盒里的文件、跑命令经屏幕调盒：每个包都有，权限同盒里的程序，不声明也不问。

推荐的做法下每个窗口的页面在一个**不透明源**里：碰不到嵌入页、frame 的文档、这个源的存储与 Service Worker（见“安全”）。这是为了页面
不比盒里的程序多拿，不是为了把包与包隔开；用不用它，见“要用户定的”。

```json
{
  "id": "org.example.notes",
  "name": "Notes", "name@zh-CN": "笔记",
  "icon": "icon.svg",
  "entry": "index.html"
}
```

| 谁 | 怎么装 | 怎么开 |
| --- | --- | --- |
| 用户（用 frame 时） | 把 `.h5app` 拖到桌面上（拖入的文件本来就经只读的 Blob 挂载进盒，见 display.md“拖入”；拖到桌面空处就装，是“分步”第 4 步） | 桌面图标、启动器 |
| agent（用 frame 时） | 把 `.h5app` 或解开的目录放进 `~/.local/share/h5box/apps/`（往目录里写文件，同放 `.desktop`） | 工具的 `launch`，id 是清单的 `id` |
| 嵌入方（两种模式） | `box.display.install(blob)`（形状见“接口”） | `box.display.launch(id)` |
| 不用 frame 时 | 默认只有嵌入方能装：盒里放进目录的包不登记，除非嵌入方的 `web.packages` 说可以（同 `web.links` 的理由，见“安全”） | 同上 |

## 推荐的做法

（“要用户定的”那一问答“不算”时的做法；答“算”时是“方案对比”的 (a)：不拼文档，没有 `load()`/`file()`。）

**入口页由 Portal 的 SW 给，作为一个整文档，带 `Content-Security-Policy: sandbox allow-scripts` 和 h5box 自己的一条策略；别的文件不经 SW，
由标准脚本经消息向屏幕要，在页面自己的源里变成 `blob:` 地址。** 装的时候 h5box 把包的入口页与它直接引用的样式、脚本、图片拼成一个文档
（原型的 `b-inline`、`b-locked`），清单里的其余文件（动态 `import()`、Worker、`fetch` 的数据）运行时经标准脚本的 `load()`/`file()` 要（见“接口”）。

理由（数在“实测”）：

1. 这是量过的做法里**唯一在页面与 frame 两种模式下都隔离、都跑得起来、又不用改 frame 的策略**的：响应自己带的 CSP（`sandbox`）给文档一个
   不透明源，文档的策略来自这个响应、不继承 frame 的（frame 的策略不许内联脚本，`srcdoc`、`blob:` 文档继承它，跑不起来）；导航仍由 SW 给
   （COEP、CORP 照 Portal 的给），隔离的嵌入页载得进来。
2. 不透明源的文档发的请求**不经 SW**（三种浏览器的数见下表），所以子资源只能在文档里（拼）或经消息要；这两样都量了能用。
3. 截图（SnapDOM）、合成输入、用户输入的上报、标题在这种文档里三家都量了能做；截图反倒比同源的好：同源的页面在 Firefox 里经 SW 的图片没画进去，
   拼进去的（`data:`）三家都画了。
4. 每个包一个不透明源，比“每个包一个子域名”少一套部署（通配 DNS 与证书），比现在的同源网页窗口少了“写得到 frame 源的存储、能注销 SW、
   Firefox 与 WebKit 里碰得到 frame 的文档”这一整类问题（desktop.md“网页窗口”的“要用户定的”第二条对应用包就不存在了）。

代价：包里的页面不能用相对地址直接取文件（要么装时拼进去，要么经标准脚本要）；不能用这个源的存储（要存东西经标准接口存到盒里）；
`window.open`、顶层导航不行（沙箱不给，见“安全”）；包里一页链到另一页（iframe 自己的导航）按地址由 SW 接，推断能给，没量。

**没量的一项代价，第 1 步先量**：原型的包里没有“一个模块静态 `import` 另一个文件”（`import './x.js'`），样式表里也没有 `url()`、`@import`。
按量到的规则（不透明源的文档发的请求不经 SW；相对地址的动态 `import()`、`fetch`、`new Worker()` 三家都失败）推断这两样同样取不到，而打包工具的
常见输出（分块、样式里引用的图片与字体）和手写的多文件页面正是这样写的。那样的话，要么装的时候连模块图与样式里的地址一起改写、拼进去
（要解析 JS 的 `import`，代价没量），要么要求包打成单文件。这一条决定“写一个应用包”有多麻烦，量过再定拼到哪一层。

## 实测

工作站上 `h5box-playwright:1.63-all` 镜像里的 Chromium 153、Firefox 155、WebKit 26.6（Linux 构建），`run.mjs --rounds 3`：每种浏览器、模式、做法
开一个新的浏览器上下文，第一轮量全部，后两轮只量时间；本机 Chromium 153（4 核）另跑三轮，结论相同。模式有三种：页面、`frame`（h5box 的
frame 策略原样）、`frame-relaxed`（它加 `'unsafe-inline'`、`frame-src blob:`、`style-src`，只为看放宽了行不行，不是推荐；只在方案对比里提）；
下面的格子写“页面 / frame”。逐项的原始结果：`prototypes/app-packages/` 的 `run.mjs` 出 JSON，`tables.mjs` 出这些表。
真鼠标、真键盘那几项 Playwright 的 Firefox 送不进跨源的 iframe：Firefox 的 frame 模式那两格是“量不到”，不是“不行”。

### 方案对比

| 做法 | 载得进来（页面 / frame，三家） | 页面的源 | 子资源 | 首屏：到标准脚本、到 load（ms，三家三轮的范围，页面 / frame） | 多出的脚本 |
| --- | --- | --- | --- | --- | --- |
| (a) SW 按文件给，同源（现在的网页窗口） | ✓ / ✓ | 屏幕的源 | 全经 SW（三家 8–9 个） | 7–28、11–32 / 8–16、10–21 | 无 |
| (b) 同 (a)，入口页带 `sandbox` | ✗ / ✗：文档是 SW 给的，但它的脚本、样式、图片都没经 SW、到了服务器（三家） | — | 不经 SW | — | 无 |
| (b0) (b) 不带 COEP、CORP | 页面：Chromium、Firefox 载不进（Firefox 报 SW 的错），WebKit 载进了；frame：同 | — | — | — | 无 |
| **(b-inline) SW 给一个拼好的整文档，带 `sandbox`** | ✓ / ✓（三家） | `null` | 拼在里面；别的经消息要（本源 `blob:` 脚本三家 ✓） | 6–34、7–37 / 7–11、8–20 | 标准脚本 |
| (b-locked) 同上，加 h5box 的策略（`connect-src 'none'` 等） | ✓ / ✓（三家） | `null` | 同上 | 5–14、7–17 / 6–12、7–14 | 标准脚本 |
| (c-inline) 宿主拼 `srcdoc`，`sandbox="allow-scripts"` | ✓ / ✗：frame 的策略不许内联脚本，`srcdoc` 继承它（三家；放宽后 ✓） | `null` | 拼在里面 | 4–11、5–15 / — | 标准脚本、宿主的拼装 |
| (c-blob) 同上，文件是宿主建的 `blob:` | ✗ / ✗：不透明源的文档用不了别的源建的 `blob:` 地址（Chromium 记 “Not allowed to load local resource”，三家都没跑） | — | — | — | — |
| (c-blobdoc-inline) 文档是宿主建的 `blob:` | ✓ / ✗：`frame-src` 不许 `blob:`（三家） | `null` | 拼在里面 | 6–10、6–13 / — | 标准脚本、宿主的拼装 |

（首屏的数是原型里内存里的几 KB 的包，不含从盒里读文件、拼文档的时间：那两段没量。）

### 1. 内容怎么给、关不关得进不透明源

- **不透明源的文档发的请求不经 SW**，三家、两种模式都是：(b) 的入口页由 SW 给了（导航仍经 SW，`resultingClientId` 有），它的 `std.js`、样式表、
  脚本、ES 模块、图片全到了服务器（服务器记下了 5 个 `/__app__/b/…`）。上一段量过的“`sandbox` 属性的 iframe 不经 SW”是导航本身就不经；这里
  导航经、子资源不经。
- **策略**：(b-inline) 的文档策略来自 SW 的响应，不继承 frame 的（frame 的策略不许内联脚本，它照样跑了内联的脚本，三家）；`srcdoc` 与 `blob:` 文档
  继承 frame 的（不放宽时内联脚本被拦，`blob:` 的 iframe 被 `frame-src` 拦，三家）。
- **COEP**：页面模式下嵌入页带 `COEP: require-corp`；SW 的响应带 COEP 与 `CORP: cross-origin`（同 Portal）就载得进来，不带时 Chromium、Firefox 载不进，
  WebKit 载进了（推断：WebKit 对子文档的 COEP 没照规范查）。`srcdoc`、`blob:` 文档继承，不用头。
- **够得着什么**（`b-inline`，三家两种模式一样）：父文档、`top`、IndexedDB、Cache、`localStorage`、cookie、`navigator.serviceWorker` 全是 `SecurityError`；
  `fetch` 嵌入页的源与 frame 的源（CORS 放行的地址）都 200；`b-locked`（加 `connect-src 'none'`）两个都被拦。同源的 (a) 什么都够得着（Chromium
  的 frame 模式有 DIP，父文档是 `SecurityError`；Firefox、WebKit 读得到）。
- **子资源**：拼进去的样式、图片（`data:`）、普通脚本、内联的 ES 模块三家都 ✓；相对地址的动态 `import()`、`fetch`、`new Worker()` 三家都失败
  （不透明源、地址落在别处）；在页面自己的源里建的 `blob:` 脚本三家都 ✓（标准脚本的 `load()` 就靠它）。

### 2. 标准脚本能做到什么

**截图**（SnapDOM 3.7.1，经 `load()` 向屏幕要，在页面里画成画布；载入脚本 ms + 画 ms，第一轮）：

| 做法 | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| (a) 同源 | 8+41 / 9+42 | 20+36 / 20+41，**图片没画**（经 SW 的 SVG 没内联进去） | 8+281 / 9+117 |
| (b-inline) | 10+34 / 11+35 | 17+32 / 17+29 | 9+126 / 7+103 |
| (b-locked) | 10+36 / 10+37 | 17+33 / 17+29 | 9+111 / 8+104 |

不透明源里三家都画得出（400 × 309，PNG 约 11–14 KB，图片与标题都在图里）；`connect-src 'none'` 不影响（图片已是 `data:`）。字体没量（包里没有
网页字体）。SnapDOM 是 301 770 字节（gzip -9 102 886），按需向屏幕要，不随每个页面载入。

**合成输入**（`b-inline`，三家两种模式，第一轮；`isTrusted` 全是 `false`）：

| 动作 | 结果 |
| --- | --- |
| 按钮（pointerdown、mousedown、up、click） | 处理函数照跑（三家） |
| 链接（click） | 跟了（`#target`，三家）；`srcdoc` 里相对地址落在嵌入页的地址上，点了就离开包（本机 Chromium 实测离开、iframe 里载入了嵌入页） |
| 输入框：只发 keydown、keypress、keyup | 没打进字（三家） |
| 输入框：`execCommand('insertText')` | 打进字，发出的 `input` 事件 `isTrusted` 是 `true`（三家） |
| 输入框：设 `value` | 值变了，没有 `input` 事件（三家）：框架的受控输入框收不到 |
| 选择：`setSelectionRange` / 合成的 ctrl+a | 前者选了；后者什么也没做（三家）：快捷键只到页面自己的处理函数 |
| `contenteditable`：`insertText` | 打进字（三家） |
| 滚动：合成的 wheel / `scrollBy` | Chromium、Firefox 不滚、WebKit 滚了（76、75、59 像素）；`scrollBy` 三家都滚 |
| 拖动：合成的 pointer、mouse 事件 | 没有 `dragstart`（三家）：HTML 拖放合成不了 |
| 输入法：合成的 composition 事件 / `insertText('中')` | 前者没进字；后者进了（三家） |
| `<select>`：合成的 mousedown / 设 `value` 加 `change` | 前者看不出打没打开；后者值变了、`change` 一次（三家） |
| 要用户激活的：写剪贴板、全屏、`window.open` | 剪贴板 `NotAllowedError`、全屏 `TypeError`（权限策略不给）、`window.open` 回 `null`（Firefox 抛 `InvalidAccessError`），三家 |

所以标准脚本合成输入的办法：点按用合成的 pointer、mouse、click 事件；打字用 `insertText`（落在有焦点的可编辑元素上）；滚动用 `scrollBy`（滚指针下最近的
能滚的元素）；拖动只能给页面自己的 pointer 处理函数（HTML 拖放不行）；快捷键只到页面自己的 keydown；要用户激活的一律不行，照实告诉 agent。

**用户在窗口里的操作报给仲裁**：标准脚本在捕获阶段听 trusted 的 pointerdown、keydown、wheel，报给屏幕；真鼠标点进页面、打一个键，屏幕三家都收到
`pointerdown`、`keydown`（Firefox 的 frame 模式量不到）。

**标题**：页面改 `document.title`，标准脚本的 `MutationObserver` 报给屏幕，三家都收到（`Package: renamed`）。

### 3. 键盘与窗口（隔离的 iframe 下）

| 项（`b-inline`；(a) 同源的与它逐项相同） | Chromium 页面 / frame | Firefox 页面 / frame | WebKit 页面 / frame |
| --- | --- | --- | --- |
| 没画东西的盖板接住真鼠标的按下 | 1 / **0**（按下进了页面） | 1 / 量不到 | 1 / 1 |
| 画了一点的盖板（`rgba(0,0,0,0.01)`） | 1 / 1 | 1 / 量不到 | 1 / 1 |
| 盖板换成“iframe 不接指针事件”，按在窗口元素上 | 1 / 1 | 1 / 量不到 | 1 / 1 |
| 屏幕按下时的指针捕获，13 次移动（10 次在 iframe 上）收到几次 | 13 / **3** | 13 / 量不到 | 13 / 13 |
| `frame.focus()` 之后的键进页面；拿回（先让 iframe 失焦再聚焦屏幕）之后回屏幕 | ✓ ✓ / ✓ ✓ | ✓ ✓ / 量不到 | ✓ ✓ / ✓ ✓ |
| 没被点过的页面自己 `focus()`（之前的按下都在屏幕上，页面没有用户激活）之后的键 | 进了页面 / 进了页面（本机一轮） | 进了页面 / 量不到 | 进了页面 / 进了页面（工作站一轮） |
| 被点过之后页面自己 `focus()` 之后的键 | 进了页面 / 进了页面 | 进了页面 / 量不到 | 进了页面 / 进了页面 |

- **盖板**：Chromium 的 frame 模式下没画东西的盖板接不住（同源的 (a) 也一样，三轮都是）；产品的浏览器步骤里网页窗口同样的盖板在 Chromium 的
  frame 模式接得住，差别没查清。画一点、或改成 iframe 不接指针事件，原型里三家都接得住。
- **指针捕获**：页面模式三家 13/13；Chromium 的 frame 模式只 3/13（拖过 iframe 的移动到了 iframe 里），同源的 (a) 也一样：现在的网页窗口在 Chromium
  的 frame 模式下拖窗口拖过它会断（产品的浏览器步骤只拖了一下，没露出来）。原型里试过“按下时让 iframe 不接指针事件”，反倒丢了捕获（本机 Chromium 页面模式 1/13），
  没找到办法，留给第 1 步。
- **抢键盘**：页面自己 `focus()` 抢得到键盘，不透明源也一样，页面没被点过（没有用户激活）也一样（Chromium、WebKit 两种模式，Firefox 页面模式）。
  为网页窗口做的三条（desktop.md“网页窗口”的“键盘交接”）对应用包的效果：
  - 载入时的自聚焦：“开的时候没键盘的窗口，页面载入完才显示”不靠够得着页面，照样挡得住（量过的是同源的网页窗口、Firefox 页面模式的浏览器步骤；
    不透明源推断相同，没量）。
  - 载入之后脚本再 `focus()`：Chromium、WebKit 里屏幕收到 `focusout`，拿得回（同源量过，不透明源推断相同）；Firefox 不给屏幕的文档事件，同源时听
    页面自己的窗口，不透明源的窗口够不着——标准脚本可以报，但页面能把它去掉。推断：Firefox 里不透明源的包载入之后能悄悄拿走键盘；“没键盘的
    窗口的 iframe 设 `inert`”一类的挡法没量。

### 4. 装与登记（验的两点）

- 盒里有 `unzip`（演示镜像：Info-ZIP 6.00）；Node 里 50 个文件的包在盒里解开 `real 0.02s`，`box.exec()` 来回 75 ms（本机一次）。
- `DecompressionStream('deflate-raw')` 三家页面里都有；约 0.86 MB 的文本（压到 2.6 KB，很好压）五次各 1.2–2.1 ms。真包的压缩比、Worker 里有没有
  都没量。

## 安全

包里的页面是盒里来的、不可信的内容，权限按盒里的程序算（用户定的）：要看的是它够得着的有没有比盒里的程序多。推荐做法下它在一个**不透明源**里（`self.origin` 是 `"null"`），每个窗口一个；下面按模式写
它够得着什么。“实测”指原型量到的（三种浏览器的分别见“实测”的表），“推断”按规范与沙箱标志推的。

| 够不够得着 | 页面模式（屏幕在嵌入页） | frame 模式（屏幕在盒的 frame） |
| --- | --- | --- |
| 嵌入页、frame 的文档（`parent.document`、`top`） | 够不着（实测 `SecurityError`） | 够不着（实测） |
| 这个源的 IndexedDB、Cache、`localStorage`、cookie | 没有（实测 `SecurityError`：不透明源没有存储） | 同左（实测） |
| Service Worker（注册、注销、`controller`） | 够不着（实测：`navigator.serviceWorker` 本身就抛 `SecurityError`，三家） | 同左 |
| 别的包、同一个包的另一个窗口 | 够不着（每个不透明源都不同；推断）。附带的，不是目标：包之间不设墙，经盒里的文件本来就互相够得着 | 同左 |
| 出网（`fetch`、XHR、WebSocket、图片） | 只按页面自己的策略：h5box 的策略 `connect-src 'none'`、图与字体只许 `data:`、`blob:` 时，对嵌入页与 frame 的源的 `fetch` 都被拦（实测）；不给这条策略时它是普通网页，CORS 放行的地方都去得了（实测 `fetch` 嵌入页的源 200） | 同左（策略来自响应，不继承 frame 的；实测） |
| 导航顶层、弹窗、下载、表单提交 | 没有（沙箱只给 `allow-scripts`：顶层导航、`window.open`、表单都不许；实测 `window.open` 回 `null`、Chromium 记“sandboxed frame … allow-popups”）；下载与表单是推断 | 同左 |
| 把自己导航走 | 能（沙箱不管 iframe 自己的导航）：导航到别的地址就不是包的页面了；屏幕看 iframe 的 `load` 与标准脚本的 hello 认出来，关窗或回到入口页（推断，没量） | 同左 |
| frame 的 `allow` 给的能力（全屏、写剪贴板、常亮、自动出声） | — | 推断，没量：Permissions Policy 下跨源（不透明源）的子 frame 不继承，要 iframe 的 `allow` 委派（原型的 frame 本来就没被委派这些，同源的 (a) 也被拦，量不出“继承不继承”）。要给哪样，照清单加 |
| 盒（读写文件、跑命令） | 只经标准接口：整个盒的文件与命令，同盒里的程序（内核照常管：只读的与要授予才能写的挂载、上限、审计；经它起的命令不带嵌入方的授予） | 同左 |
| 用户的键盘 | 它的窗口有键盘时才有；页面自己 `focus()` 抢键盘（实测三家都抢得到）由屏幕挡住或拿回（为网页窗口做的那三条，见 desktop.md“网页窗口”）：载入时的挡得住；载入之后的，Firefox 里不告诉屏幕、屏幕又够不着不透明源的窗口，拿不回（推断，见“实测”3） | 同左 |

- **和现在的网页窗口比**：网页窗口（`Link`，Portal 给、与屏幕的文档同源）写得到 frame 源的存储、能注销 Portal 的 SW、在 Firefox 与 WebKit 里碰得到
  frame 的文档；应用包这些都没有。所以“用 frame 时默认装”对应用包没有这一层顾虑。这几样都在内核之外：碰得到 frame 的文档就拿得到内核的
  连接与给嵌入方的控制端口（desktop.md“网页窗口”的“安全”，实测可读），那是嵌入方用这个盒的一层，比盒里的程序多（例如给命令授予写权限、
  不经上限与审计：这半句按接口推的，没逐项验）。
- **不用 frame 时**：“默认只有嵌入方能装”照旧（用户定的）：没有 frame 这道墙，什么能上嵌入页里的屏幕由嵌入方说。
- **标准脚本与页面在同一个源里**：页面能改它、冒充它说的话（标题、截图、用户的输入）。屏幕把这些都当页面说的：截图当不可信的图（同
  `capturePortal()`）、“用户在操作”只延长 agent 的等待（一直冒充就让 agent 一直等：拒绝服务，盒里的程序本来就能让桌面没法用）、标题只当文本放。
- **消息**：屏幕只认那个 iframe 的 `contentWindow` 发来的，回给它时目标写 `'*'`（不透明源没有能写的源）：别的窗口拿到这个 iframe 的引用也只能
  往里发，收不到回答；改用载入时交的 `MessagePort` 之后连发也发不进来（推断）。

## 接口（只定形状）

**标准脚本**（h5box 的，拼进每个入口页的第一个 `<script>`，原型的 `www/std.js` 压缩后 7 378 字节、gzip 3 060 字节，量的是原型的那份，产品的
会不同）只经 `postMessage` 与屏幕说话。屏幕认消息只认那个 iframe 的 `contentWindow`（不透明源的 `origin` 是 `"null"`，靠来源窗口认，不靠源）；
页面载入时屏幕经第一条消息交给它一个 `MessagePort`，之后都走这个端口（推断：端口比 `'*'` 的窗口消息少一类被同页别的东西冒充的问题；原型
用的是窗口消息，没量端口）。

```ts
// 页面一侧：window.h5box（标准脚本放的，每个包都一样）
interface H5BoxPage {
  readonly app: { id: string; name: string };
  load(path: string): Promise<void>;                    // 包里的脚本：要字节，在本源建 blob: 再跑（原型的 std.load）
  file(path: string): Promise<Blob>;                    // 包里的文件（数据、图片、Worker 的脚本：new Worker(URL.createObjectURL(blob))）
  // 盒：每个包都有，权限同盒里的程序（整个盒的文件；命令不带嵌入方的授予，照常记审计、算上限）
  files: { read(path: string): Promise<Uint8Array>; write(path: string, data: Uint8Array | string): Promise<void>; list(dir: string): Promise<string[]> };
  run(command: string, options?: { cwd?: string }): Promise<{ code: number; stdout: string; stderr: string }>;
}
// 屏幕一侧（h5box 内部，不公开）：页面说的 hello、标题、用户的输入（trusted 的按下、键、滚轮）、截图的结果；屏幕说的 config、文件、合成输入、截图请求
```

`files` 是整个盒的文件（路径按盒里的解析，权限是盒里跑程序的那个用户的），`run` 跑命令：都同盒里的程序，不声明、不问（用户定的），所以清单里
没有能力一项。页面的网络由 h5box 给页面的策略管（`connect-src 'none'`），要联网经盒（`run` 一条 `curl`，或以后加一项经盒的出站网络）：盒里的
程序的网络本来就是盒的那一套。

**嵌入方**：`box.display.install(blob | Uint8Array, { replace? }): Promise<AppInfo>`（拆包、校验、放进 `~/.local/share/h5box/apps/<id>/`，回登记出的程序）；
`attach(el, { web: { packages?: (info) => boolean } })`：不用 frame 时盒里自己放进目录的包要不要认（默认不认），用 frame 时默认认、给了函数由它定。
`AppInfo.type` 多一种 `'Package'`，带 `entry: string`。

**agent**：桌面工具不变：`launch` 起它（`desktop_look` 的 `apps` 列 `Package`），截图里有它的内容，`desktop_input` 的点击落在它的窗口上时由屏幕转给
标准脚本合成（坐标换成页面的 CSS 像素）。合成不了的（见“实测”的合成输入一表）照实回答模型。

## 装与登记

这一节主要是读代码后给的方案，原型只验了两点（解包的两种办法）。

- **放在哪**：系统的 `/usr/share/h5box/apps/<id>/`（打进镜像，`mkrootfs` 的 `--extra`），用户的 `~/.local/share/h5box/apps/<id>/`（家目录挂卷时
  随卷走，同 `~/.local/share/applications`）。一个包一个目录（解开的），目录名是清单的 `id`。`.h5app` 文件放进 `~/.local/share/h5box/apps/` 时由
  h5box 解开成目录（解开之后删掉 zip）。
- **清单**：JSON，必填 `id`（反向域名，`[a-z0-9.-]`，至多 128 字符）、`name`、`entry`；可选 `name@<lang>`、`icon`（包里的 PNG 或 SVG）、
  `version`、`comment`。不认的键忽略并记日志（同 `.desktop` 的“不认的键”）。至多 16 KiB。
- **怎样变成 `AppInfo`**：`apps.ts` 的登记在读 `applications` 目录之外再读这两个目录（每个子目录一个 `manifest.json`），`type: 'Package'`、`id` 是清单的
  `id`、`file` 是清单的路径；同 ID 先后照 XDG 的次序（用户的盖住系统的）。图标走已有的 `icon()`（绝对路径那一支）。
- **看变化**：`BoxFiles.watch(dirs)` 现有的“条目变了”的路能复用：把两个 apps 目录加进看的目录（inotify 看目录里名字的来去与写，已经按“不在的看最近
  的上级”处理）；包目录里的文件改了不重新登记（只看 `manifest.json` 所在的那层，推断够用：装与卸都是目录的来去）。
- **解包谁来做**（原型验了这两种）：
  - 盒里的 `unzip`：演示镜像里有 Info-ZIP 的 `unzip` 6.00（`/usr/bin/unzip`）；Node 里起盒、50 个文件的包，`unzip -o -q` 在盒里报 `real 0.02s`，
    `box.exec()` 从调用到回来 75 ms（本机一次）。但不是每个镜像都有它（BusyBox 的 `unzip` applet 没核对开没开）。
  - 宿主（显示一侧、内核的 Worker 里）：读 zip 的中央目录，`DecompressionStream('deflate-raw')` 解每一项。原型在页面里量：三种浏览器都有它
    （数见“实测”），不用带库。Worker 里有没有它没量（推断：三家的 Worker 都有 Compression Streams）。
  - 推荐宿主一侧：不依赖镜像里有什么，上限与校验（路径不出包、不跟符号链接、大小）在 h5box 自己的代码里一处做。
  - 不解压直接读 zip 不推荐：每次开窗口都要读整个中央目录，换来的只是少占一份盘。
- **上限**（推荐值，没有量过“够不够”）：包 32 MiB、文件 2 048 个、清单 16 KiB、拼成的入口页 8 MiB、单个文件 16 MiB；超了不装，回 `EFBIG`/`EINVAL` 并说哪一条。

## 分步

每一步能单独合入。第 1 步里“怎么给内容”的那一半（拼文档、带 `sandbox` 的路由）等“要用户定的”的回答；登记、清单、拆包与 `install()`
两种答法都一样，可以先做：

1. **登记与打开**：`Package` 类型（读两个 apps 目录的清单、看变化、图标），装时把入口页拼成一个文档（内联它直接引用的样式、脚本、图片），
   Portal 的 SW 加一条给它的路由（`sandbox allow-scripts` 加 h5box 的策略，COEP、CORP 同 Portal），在网页窗口里开。标准脚本只做最小的：
   hello、`load()`/`file()`、标题。网页窗口的“页面自己拿焦点就拿回”、盖板的那一点问题（见“实测”的键盘与窗口）在这一步一起处理。
   动手之前先量：模块之间的静态 `import`、样式表里的 `url()` 与 `@import` 在这种文档里取不取得到，取不到时装的时候改写到哪一层（见“推荐的做法”的代价）。
2. **agent 看得见**：标准脚本的截图（SnapDOM，按需向屏幕要，不随每个页面载入），屏幕把网页窗口的那块画进 `screenshot()`/`capture()`。
3. **agent 操作得了、用户的输入算数**：注入的输入落在包的窗口上时转给标准脚本合成；页面里 trusted 的输入报给仲裁。
4. **装**：`.h5app` 的拆包与校验、`box.display.install()`、拖入、agent 放进目录；不用 frame 时的 `web.packages`。
5. **盒的接口**：`files`、`run`（每个包都有，同盒里的程序；没有清单的核对，也没有装时的同意）。
6. **内置程序**（文件管理、文本编辑、看图）做成应用包（desktop.md 的第 3 步）。

## 要用户定的

用户 2026-11-24 定了“应用包的权限就等于盒里任何一个程序的权限，信任边界是盒子而不是包”，原来的“带能力的包谁点头”一问没有了。剩下的两问
（应用包怎么给内容、`Link` 网页窗口在 frame 模式默认开不开）是同一问：

**frame 的源算不算盒子里面？** 盒里的程序由内核管着。frame 的源里是内核自己、屏幕、给嵌入方的控制端口、这个源的存储与 Portal 的 SW；与它同源的
页面三种浏览器里都写得到这个源的存储、能注销 SW，Firefox、WebKit 里还碰得到 frame 的文档（desktop.md“网页窗口”的“安全”），都在内核之外，
比盒里的程序多（见“安全”的“和现在的网页窗口比”）。用 frame 时盒里的程序现在就能不经嵌入方把一个同源的 `Link` 页面开上屏幕（已合入，默认开），
同源的应用包不比它多什么，所以两处要一起答：

| 答 | 应用包 | `Link` 网页窗口（frame 模式、嵌入方没给 `web.links`） | 代价 |
| --- | --- | --- | --- |
| **不算**（推荐） | “推荐的做法”：不透明源，盒只经标准接口 | 默认不开，嵌入方用 `web.links` 明说才开（现在默认开，要改） | 写包的人：入口页直接引用的装时拼进去、别的经标准脚本要，没有这个源的存储，不直接联网；模块之间的静态 `import` 与样式里的地址取不取得到还没量 |
| 算 | 同源，SW 按文件给（“方案对比”的 (a)）：普通网页的写法，不拼，没有 `load()`/`file()` | 照现在默认开 | 嵌入方给盒定的规矩（只读与要授予才能写的挂载、上限、审计）管不到盒里的页面：Firefox、WebKit 里页面拿得到嵌入方用这个盒的那一层，三种浏览器里都动得了这个源的存储与 SW（后果是按接口推的，没逐项验） |

推荐“不算”：只有它让“等于盒里任何一个程序的权限”不多也不少。不用 frame 时不受这一问影响（默认只有嵌入方能装，用户定的）。

## 已有定论的与实现时定的（可以反悔）

- 不用 frame 时盒里放进目录的包默认不认，`web.packages` 回 `true` 才认：用户 2026-11-24 定的“不用 frame 时默认只有嵌入方能装”，照旧。
- 权限的模型：用户 2026-11-24 定的“应用包的权限就等于盒里任何一个程序的权限，信任边界是盒子而不是包”。清单没有能力一项，装与用都不问，
  包与包之间不设墙。
- 子资源：入口页直接引用的装时拼，动态的运行时要（只做运行时要的话入口页是一个空壳加脚本，首屏多几个来回，每个来回的数没量）。
- 盖板：第 1 步改成“没键盘的网页窗口的 iframe 不接指针事件、按在窗口元素上”（原型三种结构里都接得住；没画东西的盖板在原型的 Chromium frame 模式
  接不住、在产品的浏览器步骤里接得住，差别没查清）。
- Chromium 的 frame 模式下拖窗口跨过 iframe 会断：原型里量到的（指针捕获 3/13），产品里还没复现过；先在产品的浏览器步骤里复现，再修（原型里试的
  一种办法不成）。
- Firefox 里不透明源的包载入之后能自己拿走键盘、屏幕不知道（推断）：第 1 步先量挡法（`inert` 一类），挡不住就照实写进已知限制。
