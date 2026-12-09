# 桌面：程序登记、启动与外壳的桌面模式

> 状态：桌面第 1 步（2026-11-24）。盒里的程序按 freedesktop 的规范登记（`.desktop` 与图标），`box.display` 的四个公开方法列出、取图标、启动、
> 听变化；默认外壳多一个桌面模式：桌面上的启动器、任务栏（启动器、窗口按钮带图标、时钟）。只做电脑浏览器；网页做的窗口、文件管理在后面的
> 步骤（见“分步与以后”）；给 agent 的见“agent 怎样用桌面”。显示本身见 [display.md](display.md)。
> 桌面第 2 步的第一段（2026-11-24）：**网页窗口**这一层：盒自己的服务给的页面（`Type=Link` 的条目，经 Portal）成为桌面上的窗口，与 Wayland
> 的窗口在同一个栈里，见“网页窗口”。
> 第 2 步第二段（2026-11-24）：用户正在操作时 agent 起的程序（`launch()` 带 `source: 'agent'`、agent 的 `run`）的新窗口不拿键盘、开在用户的
> 窗口下面，见“agent 怎样用桌面”。
> 文件窗口（2026-11-28 做，11-29 合入）：桌面与文件窗口是**同一个视图**的两种用法——
> 桌面显示 `~/Desktop` 里的文件、文件夹与启动器，文件窗口显示任意目录；剪贴板、拖动、操作与进度、按类型打开、实时刷新都只有一份，见“文件窗口”。
> 操作的习惯照 Windows 的资源管理器。第二阶段删掉了应用包这一层与包版的文件管理器（v0.5.0、v0.6.0 发出的 `'Package'`、`window.h5box`、
> `mkrootfs --package` 都没了；卷里已有的两个 apps 目录留作数据、不再登记）。

## 这是什么，谁怎么用

- **用户**看到一台普通电脑的样子：桌面上的图标（双击或 Enter 打开），底部任务栏左边的启动器（全部程序）、中间每个窗口
  一个按钮、右边时钟。桌面上放什么由盒里的 `~/Desktop` 决定（往里放文件、文件夹、`.desktop` 就多一个图标，删掉就少一个），同普通的桌面；
  文件在文件窗口里管（见“文件窗口”）。
- **嵌入方**：`attach(el, { desktop: true })` 打开桌面模式（默认关）；挑启动器里的程序与次序、换文字、换肤、给启动的程序加环境变量，都是
  选项（见“选项与样式”）。不用页面也能用：`box.display.apps()`、`icon()`、`launch()`、`onApps()` 在页面、frame、Node 三处一样。
- **agent**：同样的方法，经 agent 的桌面工具（见“agent 怎样用桌面”）：`apps()` 看有哪些程序，`launch()` 起一个、拿到进程号，`windows()` 里
  窗口的 `app` 说它属于哪个程序。

```ts
await box.display.enable();
const apps = await box.display.apps({ lang: 'zh-CN' });
// [{ id: 'foot.desktop', type: 'Application', name: '终端', genericName: '终端', icon: 'foot', exec: 'foot --title=%c',
//    categories: ['System', 'TerminalEmulator'], mimeTypes: [], file: '/usr/share/applications/foot.desktop' },
//  { id: '/root/Desktop/foot.desktop', …, desktop: true, file: '/root/Desktop/foot.desktop' }, …]
const icon = await box.display.icon('foot.desktop', { size: 96 });    // { type: 'image/svg+xml', data: Uint8Array, width: null }，没有是 null
const pid = await box.display.launch('foot.desktop');                 // 起来了就回进程号；{ files, uris, env } 见下
const stop = box.display.onApps((apps) => {}, { lang: 'zh-CN' });     // 变化合并着说；stop() 停
(await box.display.windows()).find((w) => w.pid === pid)?.app;        // 'foot.desktop'
await box.display.attach(el, { desktop: { lang: 'zh-CN' } });          // 桌面模式
```

| 方法 | 说明 |
| --- | --- |
| `apps({ lang? }): Promise<AppInfo[]>` | 程序：applications 目录里的条目（按 desktop file ID，先后见下）与 `~/Desktop` 里的启动器（`desktop: true`，`id` 是它在盒里的路径）。`lang` 是 BCP 47（`zh-CN`）或 POSIX（`zh_CN.UTF-8`），名字、通用名、说明取那种语言的（`Name[zh_CN]`），没有就取原样的；不给 `lang` 就是原样的。没 `enable()` 是 `ENODEV`，`lang` 不是字符串 `EINVAL` |
| `icon(名字或 id, { size? }): Promise<AppIcon \| null>` | 图标的图：主题里的名字、绝对路径、或程序的 id（取它的 `Icon`）。`size` 是要的像素（CSS 像素乘 `devicePixelRatio`，默认 48，1–1024 的整数，别的 `EINVAL`）。回 `{ type: 'image/png' \| 'image/svg+xml', data, width }`（SVG 的 `width` 是 null）；找不到、不是 PNG 或 SVG、过上限是 null |
| `launch(id, { files?, uris?, env?, source? }): Promise<number>` | 照 `Exec` 起程序，**不经 shell**；`Terminal=true` 的在 foot 里起；起来了回进程号（窗口什么时候出来看 `windows()`/`onWindows()`）。没有这个程序、程序文件或 `Path` 的目录 `ENOENT`；`Terminal=true` 而盒里没有 foot 也是 `ENOENT`（消息说明）；`files`、`uris` 与字段码对不上、参数不对 `EINVAL`。`Type=Link` 指向盒自己的服务的页面时在网页窗口里开，回**窗口的 id**；指向别处是 `EOPNOTSUPP`（见“网页窗口”）。`source: 'agent'`：agent 起的，用户正在操作时它的新窗口不拿键盘（见“agent 怎样用桌面”），别的值 `EINVAL` |
| `onApps(listener, { lang? }): () => void` | 程序有变化（条目或启动器增、删、改，挂载变了）时，以 `apps({ lang })` 的样子调 `listener`；一阵变化静下来 100 ms 后合成一次说（一直不停时，从第一个变化起至多等 1 秒；读完什么也没变、变化又紧接着来的，下一次等的时间翻倍，至多 10 秒，比如存储一直读不成的句柄目录，每次被看都报一次），订阅时不先调。返回的函数停止 |

类型从 `h5box` 与 `h5box/node` 导出：`AppInfo`、`AppIcon`、`AppsOptions`、`IconOptions`、`LaunchOptions`；`DesktopOptions`、`DesktopStrings` 只从 `h5box`。
`WindowInfo` 多一个可选的 `app`（见“窗口与程序”）。精简 box 的这四个方法与别的显示方法一样 `EOPNOTSUPP`。

```ts
interface AppInfo {
  id: string;                    // desktop file ID（'foot.desktop'），或 ~/Desktop 里启动器的路径
  type: 'Application' | 'Link';  // 用到它的代码按 type 分开
  name: string; genericName?: string; comment?: string;   // 按 lang
  icon?: string;                 // Icon 的值
  exec?: string; path?: string; terminal?: true;          // Application
  url?: string;                                           // Link
  categories: string[]; mimeTypes: string[]; startupWMClass?: string;
  noDisplay?: true;              // 不进菜单（NoDisplay，或 OnlyShowIn/NotShowIn 不含 h5box）；launch() 照样起
  desktop?: true;                // ~/Desktop 里的启动器
  singleMainWindow?: true;       // SingleMainWindow=true：桌面上再点时切到它已有的窗口
  file: string;                  // 条目在盒里的路径
}
interface LaunchOptions { files?: string[]; uris?: string[]; env?: Record<string, string>; source?: 'agent' }
```

## 登记：读哪些文件、认哪些键

照 freedesktop 的 [Desktop Entry Specification 1.5](https://specifications.freedesktop.org/desktop-entry-spec/1.5/) 与
[Icon Theme Specification 0.13](https://specifications.freedesktop.org/icon-theme-spec/0.13/)，各取一个子集（`src/display/desktop-entry.ts`、`apps.ts`，在
按需载入的 `display.js` 里，由内核一侧读盒里的文件，不起任何进程）。

- **目录与先后**：`~/.local/share/applications`、`/usr/local/share/applications`、`/usr/share/applications`（`$XDG_DATA_HOME` 与 `$XDG_DATA_DIRS`
  的默认值，盒里的变量不改它们），往下至多三层子目录。desktop file ID 是相对路径把 `/` 换成 `-`（`kde/org.foo.desktop` 是 `kde-org.foo.desktop`），
  同一个 ID 取先后靠前的那个；靠前的那个 `Hidden=true` 就当它删掉了，后面同 ID 的也不出来。**桌面**：`~/Desktop` 里的 `*.desktop`（只看这一层，
  符号链接照跟），各是一个启动器，`id` 是路径。家目录固定是 `/root`（盒里的程序都是 root）。
- **文件**：UTF-8；只读第一个组 `[Desktop Entry]`（前面可以有注释与空行），后面的组（`[Desktop Action …]`）不读；`键 = 值` 两边的空格去掉，同名的键
  后一个算（同 GLib）。值的转义 `\s \n \t \r \\`，列表以没转义的 `;` 分开、`\;` 是分号。读不成的文件（不是这个格式、没有 `Name`、`Application` 没有
  `Exec`、`Link` 没有 `URL`、`Exec` 写错）不进列表，内核日志说一次为什么（`display: … is left out: …`）。
- **语言**：`Name[zh_CN]` 这类，按规范的次序找 `lang_COUNTRY@MODIFIER`、`lang_COUNTRY`、`lang@MODIFIER`、`lang`，都没有用不带语言的；BCP 47 的
  文字子标签（`zh-Hans-CN` 的 `Hans`）不看。

| 认的键 | 怎样 |
| --- | --- |
| `Type` | `Application` 与 `Link`；`Directory`（菜单用的）不进列表，别的值也不进（日志说） |
| `Name`、`GenericName`、`Comment`、`Icon` | 按语言取，至多 256 个字符 |
| `Exec` | 引号与字段码照规范，见下；`Application` 必须有 |
| `Path`、`Terminal` | 工作目录（没有就是家目录）；`Terminal=true` 在 foot 里起 |
| `TryExec` | 绝对路径或在 PATH 里找；不在或不可执行就当没装这个程序（不进列表，同 GLib） |
| `NoDisplay`、`Hidden` | 前者：在列表里、`noDisplay: true`、不进启动器；后者：当它删掉了 |
| `OnlyShowIn`、`NotShowIn` | 这个桌面叫 `h5box`：`OnlyShowIn` 里没有它、或 `NotShowIn` 里有它，算 `noDisplay` |
| `Categories`、`MimeType` | 照实报出；按 MIME 的打开方式不做 |
| `StartupWMClass` | 窗口的 app_id 是它时，窗口算这个程序的 |
| `URL` | `Link` 的地址，照实报出；盒自己的服务的页面（`http://localhost:端口/…`）`launch()` 在网页窗口里开，别的地址不开（见“网页窗口”） |
| `SingleMainWindow` | `true`：`singleMainWindow: true`，桌面上再点时切到它已有的窗口 |

不认的键（读进来不用）：`Keywords`（启动器还没有搜索）、`Actions` 与动作组（还没有右键菜单）、`DBusActivatable`（盒里没有 D-Bus；只有它没有
`Exec` 的条目不进列表）、`StartupNotify`（没有 `xdg_activation_v1`，启动反馈用进程号与窗口自己做）、`PrefersNonDefaultGPU`（只有一个 GPU）、
`Version`、`X-*` 扩展键。

**Exec**：先按字符串去转义，再按空白分参数；整个参数可以用双引号括起来，里面 `\"`、`` \` ``、`\$`、`\\` 是这几个字符；别的字符都照字面
（`$HOME`、`*`、`~`、`|` 不展开，没有 shell）。字段码：`%f`（一个文件）、`%F`（多个，单独成一个参数）、`%u`、`%U`（地址；文件给成 `file://`，
每段百分号编码）、`%i`（`--icon 图标`，单独成参数）、`%c`（启动语言下的名字：按本次启动最终环境的 `LANG` 取 `Name[…]`，`C.UTF-8` 时取不带语言的 `Name`）、`%k`（条目的路径）、`%%`；过时的 `%d %D %n %N %v %m` 去掉；别的是错的条目。
`files`、`uris` 给了而 `Exec` 没有对应的码、`%f`/`%u` 给了两个以上、`%f` 给了不是 `file://` 的地址：`EINVAL`（不像规范说的为每个文件各起一个：
一次 `launch()` 回一个进程号，要几个就调几次）。程序名不是绝对路径时在 PATH（`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`）里找。

**环境**：基础环境是 `PATH`、`HOME=/root`、`USER=root`、`LANG=C.UTF-8`，再叠上显示的两个变量（`XDG_RUNTIME_DIR`、`WAYLAND_DISPLAY`）与桌面语言对应的 `LANG`（显示接着桌面模式的页面时），最上层是 `launch()` 的 `env`（不设 `LC_ALL`、`LANGUAGE`）。于是次序固定为：**调用方 `launch()` 的 `env` > 桌面的语言 > `C.UTF-8`**；不读 `box.env`（`box.exec()`/`box.run()` 仍保持 `C.UTF-8`，不受桌面影响）。双击、启动器、嵌入方直接调 `launch()`、agent 的 `desktop_manage launch` 走同一处（agent 的 `run` 从 `info().lang` 带同一个 `LANG`）；桌面模式的 `env` 选项由外壳传给 `launch()`，因此其中的 `LANG`（或 `LC_ALL`）同样最优先。标准输入是空的，标准输出不要，标准错误留最后一行（没出窗口就退出时用）。

桌面语言转 `LANG`（`src/display/desktop-entry.ts` 的 `posixLocale()`，结果总是 `语言[_地区].UTF-8` 或 `C.UTF-8`，不带 `@modifier`）：空、`C`、`POSIX`、`und` 或 `Intl.Locale` 拒绝的标签给 `C.UTF-8`；已是 POSIX 形式（`ll_CC[.codeset][@mod]`）的保留 `ll_CC`、字符集统一换成 `UTF-8` 并去掉 `@mod`；BCP 47 用 `new Intl.Locale(tag).maximize()` 取语言与地区（地区不是两个字母如 `419` 时改用 `new Intl.Locale(language).maximize().region`；文字子标签与扩展不进结果，只经 `maximize()` 影响地区）；不合 `^[a-z]{2,3}(_[A-Z]{2})?\.UTF-8$` 时退回 `C.UTF-8`。`ScreenInit.lang` 经 `attach()` 进内核时校验为至多 64 个字符的字符串（否则 `EINVAL`）。

| 桌面的 `lang` | `LANG` | 桌面的 `lang` | `LANG` |
| --- | --- | --- | --- |
| `zh-CN`、`zh`、`zh-Hans`、`zh-Hans-CN` | `zh_CN.UTF-8` | `en-US`、`en` | `en_US.UTF-8` |
| `zh-TW`、`zh-Hant` | `zh_TW.UTF-8` | `en-GB` | `en_GB.UTF-8` |
| `zh-HK` | `zh_HK.UTF-8` | `ja`、`de-DE-u-co-phonebk` | `ja_JP.UTF-8`、`de_DE.UTF-8` |
| `sr-Latn-RS` | `sr_RS.UTF-8` | `es-419` | `es_ES.UTF-8` |
| `zh_CN.GB18030`、`zh_CN` | `zh_CN.UTF-8` | `und`、`x-foo`、`''`、`C`、`POSIX` | `C.UTF-8` |

边角：
- 页面还没接上（`attach()` 之前、无头、Node 下）起的程序用 `C.UTF-8`，没有等待页面报语言的逻辑。
- 一个显示同时只接一个页面（已接着是 `EBUSY`），`detach()` 后语言随 screen 一起清掉，之后 `launch()` 回到 `C.UTF-8`，下一个页面接上时带它自己的语言；frame 模式走同一路（`ScreenInit.lang` 经 `attach` 进内核）。
- 桌面的语言在 `attach()` 时定下，不听 `languagechange`；运行中要换语言就重新 `attach()`。已经在跑的程序保持启动时的 `LANG`，之后新起的用新的。

**对盒里已有程序的影响与继承**（在 `lang: 'zh-CN'` 桌面起的 foot 里实测 `LANG=zh_CN.UTF-8` 与 `C.UTF-8` 对照，以及 WordCraft、GridCraft 的桌面启动）：从桌面起的终端里再起的 shell 与子进程继承这个 `LANG`（同普通 Linux 桌面），没有程序因此报错、退出码变化或乱码：
- **foot 里的 bash 与 ash**（提示符、报错）、**`ls -l`**、**`date`**、**`git status`**、**`sort`**：输出与退出码均与 `C.UTF-8` 相同（镜像不带 gettext 译文目录，wali-musl 接受任意 `*.UTF-8` 名称且按 UTF-8 处理字符类，`strerror`、日期格式与字节序排序均保持 C 行为；`git status` 对中文文件名默认仍转义，与 `LANG` 无关）。
- **`python3`**：`locale.setlocale(locale.LC_ALL, "")` 与 `locale.getlocale()` 从 `C.UTF-8;C;C;C;C;C` / `('C', 'UTF-8')` 变为 `zh_CN.UTF-8` / `('zh_CN', 'UTF-8')`（不抛 `locale.Error`），`time.strftime("%c")` 仍为英文日期格式。
- **`node`**（`--js-executables`）：`process.env.LANG` 随盒内环境变为 `zh_CN.UTF-8`；`Intl.DateTimeFormat().resolvedOptions().locale` 与 `toLocaleString()` 走宿主 JS 引擎（浏览器区域或 Node 宿主），不受盒内 `LANG` 影响。
- **WordCraft、GridCraft、DeckCraft、PdfCraft、三维建模（`modeling`）、CAD（`cadcraft`）、PhotoCraft**：在 `lang: 'zh-CN'` 桌面下启动都显示简中界面（PhotoCraft 窗口标题亦本地化为“图像编辑”）；在 `lang: 'zh-TW'`（`LANG=zh_TW.UTF-8`）下，GridCraft、DeckCraft、三维建模（`modeling`）与 CAD（`cadcraft`）按主语言子标签回退显示简体中文（三维建模实测 `LANG=zh_TW.UTF-8` 窗题为 `… — 三维建模`，实绘词条含 `实体`、`原点`、0 处 `Bodies`；CAD 盒内仅保留 `en` 与 `zh` 两套译文），WordCraft、PdfCraft 与 PhotoCraft 盒里都只带 `zh-hans` 译文目录（不将 `zh-TW`/`zh-Hant` 回退到简中）、均退回英文界面（已实测）。

**图标**（`icon()`）：
- 绝对路径：就是那个文件。名字：去掉 `.png`/`.svg`/`.xpm` 的扩展名（不少条目这样写），在 `~/.icons`、`~/.local/share/icons`、
  `/usr/local/share/icons`、`/usr/share/icons` 的 **hicolor** 主题里找，再到 `/usr/share/pixmaps`。
- 子集：只认 hicolor（没有别的主题、没有继承），不读 `index.theme`（镜像里没有它），按目录名定尺寸：`NxN`、`NxN@S`（N×S 像素）、`scalable`，下面的
  各个上下文目录（`apps` 等）都看。挑法：正好是要的大小的 PNG；没有就 SVG（随便缩放）；再没有就大小最近的 PNG（一样近取大的）。
- 只认 PNG（看文件头）与 SVG（`.svg` 且里面有 `<svg`）；XPM、SVGZ 不认。

**窗口与程序**（`WindowInfo.app`）：`launch()` 起的进程的窗口，就是那个程序的（进程号对上，`exec` 后不变）；从桌面上的启动器起的，若这个启动器
就是某个登记的程序自己的条目（文件名是它的 ID、内容相同：`/etc/skel/Desktop` 里的链接，或原样的拷贝），窗口算那个程序的（`foot.desktop`，不是
`/root/Desktop/foot.desktop`）：一个程序一个 id，不看是从哪里起的；改过内容或换了名字的启动器是它自己。别的窗口按 app_id 对：等于某个
条目 ID 去掉 `.desktop`、或它的 `StartupWMClass`，再不行不分大小写再比一次。都对不上就没有 `app`。只有登记读过（`apps()`、`onApps()`、
`launch()`、桌面模式）之后窗口才带 `app`：没人用时一个文件也不读，`windows()` 与以前逐字段相同。

**变化**：有人听（`onApps()`、桌面模式的页面）时，内核用 inotify 看各 applications 目录（与读到的子目录）、`~/Desktop`，不在的看它最近的上级
（`mkdir -p` 建出来也知道），另看挂载表（家目录挂上卷、tmpfs）；变了等它静下来 100 ms（一直不停时至多等 1 秒）重读一遍，内容真变了才说（`onApps()` 一次、页面一条消息，另让它重列 `~/Desktop`）。
没人听时不看，`apps()` 每次重读。没看见的：符号链接指向的文件改了（它所在的 applications 目录本来就在看的除外）、目录挂载（本地目录、OPFS）在盒外的
改动（下一次重读时才有）。
开始看时登记读两遍（第二遍在 100 ms 后：看的目录多了就再读一次，免得新目录在读到与开始看之间写进的没人看见）。
图标与条目大小为 0 的不读。

## 默认的桌面图标：`/etc/skel/Desktop`

要留住文件，家目录就得挂卷（演示页的 `/root` 就是卷）；卷挂上后镜像里的 `/root` 被盖住（[volumes.md](volumes.md)），镜像里放的 `/root/Desktop` 就看不见。
所以默认图标不放在家目录里，放在 **`/etc/skel/Desktop`**：登记读到家目录还没有 `~/Desktop` 时（新的家目录），把它整个复制过去（符号链接照样是链接，
同 `useradd` 复制 `/etc/skel`），之后就是家目录自己的：用户删掉一个，卷里就没有了，下一次载入不会回来（集成测试：卷在 `enable()` 之前挂、在之后挂，
删掉一个再起一个盒，都核对）。整个 `~/Desktop` 删掉等于“恢复默认”，下次再复制。

- 为什么不是别的两种：系统一级的目录（每次都显示）用户删不掉；`.desktop` 里加一个“放桌面”的键不是规范的，第三方的条目不会有。
- 镜像里的 `/etc/skel/Desktop`：mkrootfs 给镜像里每个带桌面条目、不是 `NoDisplay` 的程序放一个链接（指向 `/usr/share/applications/<名>.desktop`），
  链接的好处是条目跟着镜像走（换了镜像，名字、图标随之变）。程序没了，链接还在家目录里、指向空处：它不是启动器，桌面上**不显示**（名字以 `.desktop`
  结尾、目标不在的链接都这样；别的悬空链接照常显示成文件），文件窗口里打开 `~/Desktop` 还列着，用户可以删；条目回来了（装回了程序），桌面上又有它
  （登记看着各 applications 目录，变了让桌面重列 `~/Desktop`，见“实时”）。嵌入方要别的默认图标，用 `--extra` 往 `/etc/skel/Desktop` 放
  （或自己拼条目时去掉不要的）。
- 演示镜像（程序包里不点名就进的那些）只有 `sdl3-demo` 带条目，桌面上就是它一个；点名 foot、LVGL、GL 与 WebGPU 的示例时它们也在。
  演示站桌面页的镜像装了程序包里的全部程序（见“演示站的桌面页”），新主文件夹的桌面上有每个图形示例的启动器。

## 怎样加程序

- **打进镜像**：程序包里与程序同名的文件随程序进镜像（与程序本身同一条规则：点名才进的程序，它的条目也点名才进），见 [images.md](images.md)
  “桌面条目与图标”：`<名>.desktop` → `/usr/share/applications/<名>.desktop`（与 `/etc/skel/Desktop` 的链接），`<名>.svg` →
  `/usr/share/icons/hicolor/scalable/apps/`，`<名>.png` → 按它的大小进 `/usr/share/icons/hicolor/NxN/apps/`（不是正方形进 `/usr/share/pixmaps/`）。
  别的文件名（反向域名的 ID）、多个尺寸，放进程序的数据包（解在 `/`，同 `foot-data.tar.gz`）。
- **foot**：桌面条目与图标均由 h5box 自己提供（`tools/toolchain/desktop/foot.desktop`、`foot.svg` 与 48 像素的 `foot.png`，Apache-2.0，在镜像里是
  `/usr/share/applications/foot.desktop`、`scalable/apps/foot.svg`、`48x48/apps/foot.png`），`desktop.mjs` 在程序目录里有 `foot.wasm` 时放上；
  发布包自带的 `.desktop` 与 CC BY-SA 4.0 图标不带（见“用户定了的”）。条目写 `Name=Terminal`、`Name[zh_CN]=终端`、`Exec=foot --title=%c`，窗口初始标题随
  启动语言取当前名字（程序自己用转义序列改标题照常生效，不锁）；命令名与窗口 `app_id` 仍是 `foot`，对上 `foot.desktop`。
- **示例程序**（LVGL、raylib、Dear ImGui、SDL3、es2gears、三个 WebGPU 的与 Rust 的 wgpu）：`tools/toolchain/desktop/` 各一个最小的条目（中英两种
  名字），图标都是同一个通用的 SVG（`app.svg`，本项目的许可）；`node tools/toolchain/desktop.mjs <程序目录>` 给目录里有的程序放上。`sdl3-demo` 的
  `StartupWMClass` 是它的 app_id `org.h5box.sdl3-demo`。
- **运行时**：往盒里的 `~/.local/share/applications`（只给这个家目录）或 `/usr/share/applications` 写 `.desktop`，往 `~/Desktop` 放启动器；图标放
  `~/.local/share/icons/hicolor/…`。在听的人（桌面）约 100 ms 后就看到。

## 外壳的桌面模式

`attach(el, { desktop: true | DesktopOptions })`，默认关；`shell: false` 时不能开（`EINVAL`）。脚本 `desktop.js`（`src/display/desktop.ts`）与 `shell.js`
放在一起，要桌面时才载入（frame 模式下从 frame 的源上取），样式随它（构造的样式表）。关着时：不载入 `desktop.js`，外壳与以前逐像素相同（见“数字”）。

- **桌面**：`~/Desktop` 里的东西排成网格，从左上起先往下排（用户摆过的在摆的格子里，见下文“桌面图标的位置”）：系统图标（“此电脑”“回收站”，见“文件窗口/此电脑与属性”“回收站与撤销”）在最前，然后嵌入方挂的存储（位置图标，哪些、叫什么见“此电脑与属性/位置”），再是文件夹、文件与启动器，各按名字；图标加
  名字（两行，过长省略），`title` 是说明。单击选中（高亮、`aria-current`），双击或 Enter 打开（启动器启动、文件夹开文件窗口、文件按类型，见
  “文件窗口”），方向键按几何位置走到那个方向上最近的图标（见“桌面图标的位置”），Home、End 到头尾；整个网格只有键盘所在的那个在 Tab 次序里（roving
  tabindex）。按在桌面空处取消选中。它就是文件窗口里的那个视图（多选、框选、改名、剪贴板、右键菜单、拖动都一样），只是不滚动、图标能摆在任一格：
  放不下的（至多 256 项）收进最后一格“还有 N 项”，双击它开一个文件窗口（这时按次序排，不按摆的位置）。
- **任务栏**（默认外壳的面板，高度 `--h5box-taskbar-height`，默认 40，半透明带背景模糊）：左边启动器按钮（`aria-haspopup="menu"`、`aria-expanded`），
  点开第一项是“任务管理器”（见“任务管理器”），然后是“浏览器”（见“网页窗口”）与浏览器有 Web Serial 时的“连接串口设备…”（开浏览器的选择框，选好的口成
  `/dev/ttyUSB<n>`、右下角提示路径，见 [serial.md](serial.md)；`serial.page.js` 点了才载），一条分隔线，然后是全部不是 `noDisplay` 的程序与 `Link`（`~/Desktop` 里的启动器除外；带图标，按名字的语言次序排，不分组：现在程序少，分组要等有了分类的
  界面再说），上下键、Home/End 移，Enter 启动，Esc 关上并回到按钮，Tab 或按在外面也关上；按钮上按上、下键直接打开到末项、首项。这个菜单与
  文件的右键菜单是同一套（`files/shell.ts`），样子随任务栏的两个自定义属性，项多了自己滚动。任务栏上不固定
  别的按钮（11-29 定）：文件窗口从桌面的“此电脑”等处进（见“文件窗口”的“怎样开”），开着时同别的窗口一样有它的按钮。中间是现有的窗口按钮（有键盘的那个
  底下一条强调色的指示），带程序的图标与
  本地化的名字（窗口属于哪个程序见上；不属于的用窗口标题和一个通用图标），`title` 是“名字 — 窗口标题”。有收起的失败的文件操作时，时钟左边多一个带个数的按钮（点开重新看，见“文件窗口”）。右边时钟，两行：按语言的时、分与短日期，`title` 是完整的
  日期；只在页面可见时有一个对准下一分钟的定时器。
- **启动中**：从点下去到它的第一个窗口出来（进程号对上，或同一个程序的 app_id）、进程退出、或启动失败，任务栏里有一个“正在启动 某某…”的占位
  （`role="status"`），桌面图标变暗闪动（`aria-busy`）。这是显示发给页面的（任何人的 `launch()` 都算，agent 起的程序用户也看得见）。占位等第一个窗口的
  时间是一份总额 30 秒，只算程序跑着的时候：它的程序在载入时（慢网下程序包下载要几分钟）计时停下，载完接着走、不从头算；不载入的时间合计到 30 秒还没出窗口
  就不再显示（进程照跑），这一项又能再点。只认 `launch()` 起的那个进程自己的载入：它自己的程序，加上它原地 `exec` 的（`env wordcraft`、`exec prog` 的脚本、
  `#!` 的解释器；内核在载入开始、载完或失败时告诉显示，`Kernel.onLoad`，宿主按进程号查一次表）；它的子进程载入什么不管（随包的启动项只有直接执行与
  `env … prog` 两种）。占位了结（窗口出来、到期、失败、退出）时显示让宿主当场删掉这次的登记（`spawn()` 的 `off()`），之后的 `exec` 不碰定时器、
  不发事件，没有启动在等时登记表是空的。下载进度不写进占位：镜像按块取、
  不按文件记，要从 VFS 到页面另接一条，这次不做。没出窗口就退出的，右下角给一句“某某 没有打开窗口就退出了（3）”，第二行是它标准错误的最后一行
  （与文件操作的卡片叠在同一列，点一下收起）；内核日志也记一条。
- **启动失败**：说人话，中英文各一句：程序下载不下来的是““某某”下载不下来，检查网络后再试”（`unfetched`），别的是“打不开“某某””（`cannotOpen`）；
  内核的原话（或没出窗口就退出时标准错误的最后一行）放在提示的 `title` 里，并 `console.warn` 一行，报问题时还看得到。“下载不下来”不看报错的文字：
  镜像的块重试到头仍没拿到（网络抛错，或服务器一直 5xx、429、408，`kernel/fs/image.ts`）时是带标记的 `EIO`（`KError.unfetched`），按需载入的文件
  原样放过带标记的（别的失败仍包成普通 `EIO`，`memfs.ts`）；盒里的程序看到的 errno 与以前一样是 `EIO`（`env` 说“Input/output error”）。标记跨到页面：
  `launch()` 拒绝时的错误带 `unfetched: true`（`H5BoxError`）；`exec` 的程序载入时显示把这次载入的结果记在启动上（记最近一次：后来的载入成功就清掉），
  进程没出窗口就退出时随“没出窗口”一起交给页面（`LaunchFailure.unfetched`）。
- **再点一次**：它的第一个窗口出来之后再点，起一个新的（终端、编辑器常要几个窗口，与多数桌面一样）；还在启动时（占位还在，或这个页面的
  `launch()` 还没答）再点同一项（双击图标、启动器、Enter，所有程序一样）不起第二个，只让它的占位闪两下（Web Animations，350 ms 两次）；带文件打开的不算。
  只该有一个窗口的程序（条目的 `SingleMainWindow=true`）已有窗口时抬起它、屏幕拿键盘（那个窗口恰好刚没了就照常启动）。判断只看页面手里的占位
  清单，不多一次往返。`launch()` 本身每次都开新的。
- **全屏**：最上面、有键盘的窗口全屏时任务栏不画（只有一个窗口且它全屏时同以前，有没有键盘都不画）；它退出全屏、或别的窗口到了前面，任务栏就回来。
  页面与 frame 两种模式一样（`shell.ts` 按布局判断）；无头没有任务栏。
- **新窗口的摆放**：从第一列图标的右边起（外壳报给显示的 `left`：图标列连两边留白，默认 110），仍每个错开 32；不是桌面模式、无头时没有这一项，坐标同以前。
  有外壳时窗口框整个在工作区（屏幕减任务栏）里，开得比工作区大或占它八成以上的程序（“文档”“表格”一开就要整个屏幕）直接最大化，
  还原成工作区的四分之三：规则见 [display.md](display.md)“窗口管理”的“新窗口”。
- **语言**：程序名按 `lang`（默认 `navigator.language`），并在接上显示时作为经 `launch()` 起的程序的默认 `LANG`（按上文“环境”的规则映射，调用方 `env` 优先）；外壳自己的几条文字（桌面、程序、任务栏、启动中、失败、打不开、没网、窗口框的四个按钮）给中文（`zh*`）
  与英文两套，`strings` 换任何一条。
- **键盘与无障碍**：都是真的 `<button>`；网格是 `role="listbox"`、`aria-label` 是“桌面”，图标是 `role="option"`、带 `aria-selected`（见“文件窗口”的“读屏器”），菜单 `role="menu"`/`menuitem`，任务栏 `role="toolbar"`、
  `aria-label` 是“任务栏”。Tab 能到：同现在的外壳，焦点在屏幕上时 Tab 归程序，从任务栏往回（Shift+Tab）到桌面的图标。
- **只经公开的接口**：列出、取图标、启动用的是 `apps`、`icon`、`launch` 这几个调用，窗口按钮照旧经 `update`、`close`（页面模式走嵌入页的内核链路，frame 模式走
  frame 文档自己的），与嵌入方的相同；“程序变了”“启动中”“没出窗口”是显示经屏幕的端口发给页面的（同布局消息），frame 的文档收不到内核发给嵌入方的事件。
- **网页窗口**：任务栏按钮、启动器、桌面图标对两种窗口一样（见“网页窗口”）；网页窗口的页面载入中，它的任务栏按钮与桌面图标像程序启动时一样
  变暗闪动（`aria-busy`），至多 30 秒。`AppInfo.type` 仍是判别字段。

### 桌面图标的位置

照 Windows 桌面（对齐到网格、不自动排列；11-29 项目所有者定）。桌面是一张格子（格子大小即上文的图标排法：48 像素的图，格 90 × 94、间隔 4、
四周 10），先上到下、再左到右；系统图标、位置图标、`~/Desktop` 里的文件、文件夹与启动器各占一格，格子可以空着。**没摆过的桌面同以前一模一样**
（各按原来的次序依次占第一个空格，也不写文件）。只有桌面这样，文件窗口与选择框照旧自动排。

| 什么 | 怎样 |
| --- | --- |
| 拖到空白处 | 选中的一个或一组拖到桌面空白处（或没在动的文件、启动器上）：按住的那项落进指针所在的格子（拖影本来就由按住的那一点带着），一组保持彼此的相对位置；目标格出了格子或被没在动的图标占着，落到离它最近的空格（距离相同取先上到下、再左到右的第一个；它自己原来的格也算空）。指针在空白处时桌面描一圈强调色的边（“可以放”），拖影旁不写字；Esc 照旧取消。系统图标与位置图标只能这样挪，拖进文件夹、回收站、文件窗口的只有文件。拖到文件夹、回收站、位置图标上、拖进文件窗口照旧 |
| 记住 | 摆过一次之后，桌面上每一项都钉在它现在的格子（以后别的东西增删不挪动它们），改动后约 300 ms 写一次文件；新出现的（程序写的、下载、上传、粘贴、新建）占第一个空格并钉在那里；**右键“新建”“粘贴”出来的也落第一个空格**（不落在菜单弹出处：按需脚本要在菜单打开时先载入，首屏放不下这一段，见“数字”） |
| 改名、删、还原 | 改名带着格子走（按设备号与 inode 认：桌面上、文件窗口里、盒里的程序 `mv` 都算）；删除腾出格子（它记得的格子留在内存里，文件里不写不在的项；内存里连桌面上的至多记 1024 项，多了先丢最早记下的不在桌面上的）；删除后撤销、从回收站还原，原来的格子还空着就回去，被占了就落第一个空格 |
| 工作区变小 | 窗口改大小、缩放、转屏后落在格子外的图标临时摆进第一个空格，**不改存的位置**，变大了回原处。项比格子多（或多于 256）时同以前：按次序排、最后一格“还有 N 项”，这时不按位置摆、拖到空白处也不摆 |
| 排序方式 | 桌面空白处右键“排序方式”：名称、修改日期、类型、大小（与文件窗口列头同一套字，`words.ts` 窗口那一套加 `sortBy`；比较同文件窗口，`place.ts` 的 `BY`）。点一下按它紧凑重排一次（系统图标与位置图标在最前）并存下；没有“自动排列”开关。这一项随 `desktop.files.js` 来（`place.ts` 的 `menu`）：它到之前（首屏画好到空闲预载完之间，或载入失败时）右键菜单里没有这一项 |
| 键盘 | 方向键按几何位置走到那个方向上最近的图标：同一列（行）里有就到最近的那个，没有就到那个方向上有图标的最近一列（行），中间有空格也走得到，那个方向没有就不动；Home／End、按字母跳、Shift 连选、框选的次序都是先上到下、再左到右，读屏读到的次序（文档里的次序）与看到的一致 |

**文件**：`~/.config/h5box/desktop.json`（XDG 的配置目录；目录不在时建，0700）：

```json
{"version":1,"files":{"a.txt":[5,2]},"system":{"computer":[0,0],"trash":[2,0]},"places":{"/mnt/usb":[0,3]}}
```

每项是 `[列, 行]`（从左上的 0 起）。`files` 按 `~/Desktop` 里的名字（启动器按它的 `.desktop` 文件名），`system` 按系统图标的 id（`computer`、`trash`），
`places` 按挂载的路径。写的时候只写现在桌面上有的（至多 1024 项）；先写同目录的 `desktop.json.new`（以 `O_EXCL` 新建，残留的先删），再改名盖过去（`rename(2)`：
那里是符号链接就换掉链接本身，不跟过去），所以文件不是旧的就是新的。

**安全**：这个文件在盒里，盒里的程序都改得了它，外壳把它当不可信的输入：至多读 512 KiB（多了当没有，`load` 的 `EFBIG`；最多写的 256 项、
每项 255 字节的名字全转义也不到它）；不是普通文件（目录、FIFO、设备、指向它们的链接）当没有（`page-files.ts` 的 `regular`）；不是 JSON、
`version` 不是 1，当没有；某组不是对象（数组也不算），那组当没有；各组只认自己的键：`files` 是不含 `/` 与 NUL、不是 `.`、`..` 的名字，
`system` 只有 `computer`、`trash`，`places` 是绝对路径（`files` 里的 `"\u0000trash"`、`/` 开头的名字都不理）；逐项核对：名字（与 id）至多 255 字节、路径至多 4096 字节，值是两个 `[0, 1000)` 的整数，至多 1024 项，
别的键、对不上桌面上任何东西的项都不理（也不写回去）；`__proto__` 之类的名字只是名字（`Map`、`Object.fromEntries`）。读不到、读得慢（1 秒还没回）
也照没有摆起来，晚到的读数在用户还没摆过时再用上（这 1 秒的定时器在 detach 时清掉）。写时 `~/.config` 与 `~/.config/h5box` 必须是目录本身、不是链接（`lstat`），否则不写
（`ENOTDIR`，控制台一行）：外壳不会跟着盒里程序放的链接把文件写到别处。写失败（只读的家目录等）不弹提示，位置本次会话内有效。

**已知限制**：改名按设备号与 inode 认，删掉一个文件后新建的文件若重用了它的 inode（还在同一轮刷新里看到），会接手旧的格子；
文件里的项按出现的次序只取前 1024 项，后面的不理。

**结构**：首屏的 `desktop.js` 只有读文件、核对（`files/spots.ts`）、按位置摆（`view.ts` 的 `ViewHost.spots`）、改名带走与发现要钉住的项；
拖动本身（`files/drag.ts`，原来在 `shell.ts`）、落位、“排序方式”的菜单与排序、写文件（`files/place.ts`）都在 `desktop.files.js`：首屏画好之后
空闲时预载（`requestIdleCallback`，至多等 2 秒：三片同跑压满 4 核时 frame 里十几秒没有空闲，门槛上等它的两步因此败过；没有就 `setTimeout`；不挡首屏，失败不说；原来选中东西时先取，由它代替），要不到的在用到的那一刻提示。
预载只等图标的位置读到（或 1 秒），不看 `~/Desktop` 列没列成：原来等列表成了才排，没有 `~/Desktop` 的盒子（测试镜像就是）里永远不载，
显示桌面的键在开过文件窗口之前全都没反应。
它到之前开始的拖动（`shell.ts` 的 `drag`）：等着时记下指针最后的位置，脚本到时还按着，就从那里开始（拖影在指针下面），之后与平常一样；
等着时松手、`pointercancel`、指针被拿走（`lostpointercapture`，松手也会有）或按 Esc，这次拖动作废，脚本到了什么也不做（不补做）；脚本载入失败时说出来，
等着用的三个监听当场摘掉（不留到松手）。脚本不管由谁先要到（桌面的预载、一次操作、属性……），文件层都告诉桌面（`FileShellHost.loaded`），
所以之后第一次右键就有“排序方式”（原先只认桌面自己那次载入：预载失败后由别处载入时，第一次右键没有它）。frame 模式下用的仍是显示的 `files` 调用（`load`、`save`、`rename`、`mkdir`、`stat`、`unlink`），没有新的调用。

**数字**（本机回环、4 核、机器上同时有别的测试，Chromium，三次的中位数；之前是 6a7a527）：`attach()` 到桌面画出：6 项 86 → 60 ms（存过位置 79 ms），
250 项（2560 × 1440）159 → 133 ms（存过位置 114 ms），500 项（1100 × 720，“还有 N 项”）101 → 121 ms——读文件多一次 `files load` 往返，在这样的噪声里量不出来；
250 项全选拖 3 格从松手到画好 25–28 ms（之前是弹回），6 项 5–6 ms；新文件出现到画出 104–115 ms（之前 104–110 ms，没有多一遍整页重排：钉住新项只改内存、
写文件，不重画）。摆放是一遍：一次量格子（`arrange`）、每项一次写 `transform`；找空格 O(N)，拖动落位每项扫一遍格子（500 项全拖单元测试里几毫秒）。
`gzip -9`（`dist`）：`desktop.js` 73 368 / 27 207 → 73 694 / 27 680（+473：读与核对、按位置摆、几何方向键、“排序方式”五个字；拖动本身约 2.2 KB（未压缩）挪出），
`shell-files.test.ts` 自己打的包 27 477 → 27 958（上限 28 000 没动）；`desktop.files.js` 75 491 / 27 310 → 80 406 / 29 344（拖动、落位、排序、写文件）。
评审修正（之前 8d6425a）：“排序方式”挪进 `desktop.files.js` 首屏包省 135，空闲预载 +45、等待中的拖动 +90、删掉选中时预取 −20，
配置按组核对键 +41、清掉 1 秒定时器 +15：自己打的包 27 958 → 27 994，`dist` 的 `desktop.js` 73 694 / 27 691 → 73 936 / 27 729，
`desktop.files.js` 80 406 / 29 361 → 80 618 / 29 431；`attach()` 到画出（250 项、2560 × 1440，35 次的中位数，交替量）存过位置 85 → 82 ms、没存过 80 → 81 ms。
遗留小项（11-29：改名框的输入法防护、属性框模态、地址栏、记事本最小尺寸、选择框按钮提示、载入的告知与失败的拖动、只读位置的可用空间）：
自己打的包 27 138 → 27 184，`dist` 的 `desktop.files.js` 32 392 → 32 507，`desktop.notepad.js` 不变，`display.js` 46 666 → 46 710。

**测试**：单元 `tests/unit/shell-place.test.ts`（坏文件的各种样子、逐项核对、上限、找空格、成组落位、出界与占用、钉住与临时摆放、排序、
文本往返、500 项的耗时）；集成 `tests/integration/shell-files.test.ts` 的一例（对真内核写：建目录 0700、残留的 `.new`、链接在文件处被换掉、
链接在目录处不写、超大当没有）；端到端 `tests/e2e/steps/99-display-shell-place.mjs`（页面与 frame：拖到空格、一组、占用格、系统图标、
文件内容、方向键跨空格、改名、删除后撤销、新文件、缩小再放大、重新接上、排序方式；盒里程序写的六种坏文件；`SHOTS=` 时中文 1.25 倍的三张图；
页面里把 `desktop.files.js` 的请求压住再放行：等着时 Esc、指针被拿走后在桌面外松手、松手，脚本到了什么也不做，按着不动则从指针处开始；
空闲预载在桌面画好之后、第一次拖动立即有拖影；脚本载入失败时按着键也不留监听；预载失败、由一次删除载入之后第一次右键就有“排序方式”）。

### 选项与样式

```ts
interface DesktopOptions {          // 经 postMessage 进 frame：只能是数据
  lang?: string;                    // 程序名、外壳文字与经 launch() 起的程序默认 LANG 的语言，默认 navigator.language
  apps?: string[];                  // 启动器列哪些程序（id）、什么次序；默认全部不是 noDisplay 的，按名字
  strings?: Partial<DesktopStrings>;// desktop、launcher、taskbar、empty、starting（{name}）、failed（{name}、{status}）、unfetched（{name}）、cannotOpen（{name}）、
                                    // minimize、maximize、restore、close、
                                    // storageMemory、storageVolume、storageOpfs、storageLocal、storageFiles（此电脑与属性里各种存储的说法）
  style?: Record<string, string>;   // 下表的自定义属性，设在屏幕上；键不是 --h5box-… 是 EINVAL
  env?: Record<string, string>;     // 外壳启动的程序多的环境变量（launch() 的 env，优先于桌面的语言）
  places?: Record<string, string | false>; // 按挂载点：位置显示的名字，或 false 不列（见“此电脑与属性/位置”）
}
```

| CSS 自定义属性 | 默认 | 管什么 |
| --- | --- | --- |
| `--h5box-desktop-background` | 深蓝底上几团蓝、青、紫的径向渐变 | 桌面（壁纸）：任何 `background` 的值，图要 `url(data:…)`（frame 的 CSP 只放行 `data:` 的图） |
| `--h5box-desktop-color` | `#fff` | 桌面图标的名字 |
| `--h5box-icon-size` | `48px` | 桌面图标的大小（网格随之变） |
| `--h5box-taskbar-height` | `40px` | 任务栏的高；接上时量一次交给显示（最大化让出它），之后改要重新 `attach` |
| `--h5box-taskbar-background`、`--h5box-taskbar-color` | 半透明的近黑（后面的东西模糊着透出来）、浅灰 | 任务栏与启动器菜单 |
| `--h5box-accent` | `#6aa8ff` | 选中、当前窗口、菜单项的高亮，文件窗口里选中的行、拖放的落点、进度条 |
| `--h5box-font` | `system-ui` 一族 | 桌面、任务栏与文件窗口的字体 |

页面模式下嵌入方也可以把它们写在容器（或它的祖先）上，经继承进屏幕的 shadow root（`:host { all: initial }` 不挡自定义属性）；frame 模式下嵌入页的
样式进不了 frame 的文档，只能用 `style` 选项。

## 贴边与显示桌面

键盘切换窗口（`Alt+PageDown` 的面板）11-30 按所有者的决定去掉：`Alt` 单按或与任何键组合，外壳一律不碰，原样给有键盘的窗口。

合成器的规则（拖到左右沿贴半屏、拖到顶最大化、拖离还原、两次按下的转换、`update()` 的 `tiled-left`/`tiled-right`）在
[display.md](display.md)“窗口管理”的“贴边与拖离还原”；这里是外壳一侧。

- **预览**（`shell.ts`，`shell.js`，有外壳就有，桌面模式与否都一样）：布局消息带 `snap` 时在屏幕的窗口层画一个半透明圆角框（填充 `rgb(96 160 255 / 26%)`、
  `1px` 的 60% 白边加一圈 25% 黑的内线：深色壁纸与亮青色处都看得清；不做背景模糊：拖动中每帧都要重算，1440 × 900 下帧距均值 22 ms、p95 33 ms，去掉后 16.7 ms；原来那份截图显得淡，是截在 120 ms 淡入的半路上），位置大小照消息
  （松开后窗口框的位置），在被拖的窗口（叠放最上面显示着的那个：按下就提到最上）之下、其他窗口之上，`pointer-events: none`；出现时淡入 120 ms，
  `prefers-reduced-motion` 时不动；消息里没有 `snap` 就拿掉。框与窗口框用同一组 CSS 像素，设备像素比 1、1.25 下与落下后的框逐像素重合。
  没有预览时布局只多一个判断；页面自己的窗口（文件、记事本、任务管理器）与程序的窗口同一套，触摸经同一条指针事件的路（标题栏能拖就能贴）。
- **贴着的窗口的框**：看布局里框的 `border`（贴边、最大化是 0）：没有四周的边、直角、没有阴影；“最大化”按钮仍是最大化（看 `state`），点了变最大化。
- **键位**（只在桌面模式；`desktop.js` 在屏幕的 shadow root 上捕获阶段看一眼 Meta，其余在 `winkeys.ts`，随 `desktop.files.js` 空闲时预载。
  脚本到之前这些键照常进程序，不记账、不补做，只是带 Meta 的键来了就要一次脚本（不等空闲）；按钮点下时先载入再做）：

  | 键 | 做什么 |
  | --- | --- |
  | `Meta+D`（浏览器交给页面时） | 同“显示桌面”按钮 |
  | `Meta+←`、`Meta+→`、`Meta+↑`、`Meta+↓`（同上） | 有键盘的窗口贴左、贴右、最大化；`↓` 把不是正常的还原、正常的最小化。贴不上的由合成器拒绝（`EOPNOTSUPP`），外壳吞掉，什么也不变 |

  输入法正在组字（`isComposing`、keyCode 229）时不认；带 Ctrl 或 Alt 的不认。`Meta+方向键` 作用的窗口照外壳刚给出的键盘去向算（显示桌面的来回），
  不照路上的旧布局；键盘在桌面时 `Meta+方向键` 什么都不做。
- **显示桌面**：任务栏最右端（时钟右边）一条 10 个 CSS 像素宽、与任务栏同高、左侧一道细线的按钮，`title` 与读屏名“显示桌面”/“Show desktop”。
  点一下：外壳收到的最后一个布局里显示着的窗口（有发起者的框随发起者）全部最小化，键盘给桌面（路上的布局不算：页面还没显示出来的不动）；再点：其间没有窗口再显示过（打开、激活、还原）的，按原来的叠放次序一个个
  激活回来，原来键盘在桌面的回到桌面；有过的，再做一次“全部最小化”。最小化还在路上（布局没回来）时再点也算“回来”。
- **做不到的**：焦点在跨源网页窗口的 iframe 里时页面收不到键（同“网页窗口”）；浏览器自己拦的组合（多数桌面系统的 `Alt+Tab`、`Meta` 系列）只在
  全屏并锁了键盘时才交给页面；合成器没有 `zwp_keyboard_shortcuts_inhibit`，盒里程序无从说“别拦我的快捷键”，上面这几个 `Meta` 键在桌面
  模式下归外壳。agent 的输入不经外壳，不受这些键影响（它用 `update()`，`desktop_manage` 的 `tile_left`、`tile_right` 贴不上时如实说没变）。
- **接口与安全**：贴边与显示桌面只用已有的 `update()`（页面模式走嵌入页的内核链路，frame 模式走 frame 文档自己的），不加选项；
  `FRAME_DISPLAY_OPS` 只多了补发键盘词的 `keyboard`（下面“测试”一条末尾；只给外壳用，嵌入方的 `box.display` 上没有，能说的话与屏幕端口上的那句一样）；
  `WindowInfo` 不变。公开行为的变化只有 `update()` 对贴不上的窗口设贴边报 `EOPNOTSUPP`（display.md）。
- **测试**：浏览器 `tests/e2e/steps/99-display-shell-snap.mjs`（页面中文、设备像素比 1.25；frame 英文）：文件窗口拖到左沿出预览（位置、层次、淡入）、
  松开贴左且框与预览重合、直角、按钮仍是“最大化”；拖离回原大小且在指针下；拖到顶最大化；贴右后两次按下最大化；扣住布局时显示桌面还原后紧接着 `Meta+←` 作用在得到键盘的那个窗口；
  记事本贴右与拖离；显示桌面来回、其间开过新窗口再全部最小化；`Meta+D`（之前还原的几个布局各晚到 300 ms，等页面显示出它们、Term 有键盘再按：
  11-30 只等合成器那边就按，外壳照还没跟上的布局只最小化了一部分或还给错的窗口，工作站单跑约一成败）、`Meta+方向键`。开任何文件窗口之前（镜像里没有 `~/Desktop`）：`desktop.files.js`
  自己到；单按 `Alt` 程序收到按下与松开，没有 `leave`/`enter`。单元 `shell-files.test.ts` 核对 `desktop.js` 里没有 `winkeys.ts`、`desktop.files.js` 里有。
  `keyboard` 消息走屏幕的端口、桌面的调用走内核链路，彼此不保次序：桌面的调用照旧立刻发出，有消息没回（`said > heard`）时 `page.ts` 先在调用那条路上
  补发最后那句（显示的 `keyboard` 调用），显示按 `seq` 只认一次、后到的那份略过（见“选择框”的测试）。2902aa6 曾把这样的调用压到布局回来再发：
  之后的按键（走端口）就一定先到：同一任务里显示桌面去而复回、随即按一个键，程序没收到那个键的次数 主干 3/10、压住 14/15、现在 2/10（Chromium）。
  Playwright 的 Firefox 够不着跨源 frame，那一遍跳过。没自动测的：触摸拖动（同一条路，手测）、`prefers-reduced-motion`。
- **数字**（gzip `-9`，字节，之前是并上瘦身之后的 3e6603b）：测试打的 `desktop.js` 26 444 → 26 690（+246：看键、按钮与它的字和样式、接线）；
  `desktop.files.js` 30 812 → 32 048（+1 236：面板、显示桌面的记账、`Meta` 键）；`shell.js` 2 866 → 3 123（+257：预览与它的样式）；
  `screen.js` 10 427 → 10 441（+14：把 `snap` 交给外壳）；`desktop.tasks.js` +35（“显示桌面”的字随 `taskWords`）。
  评审修改（并上瘦身的修改之后，之前 5371ce2）：测试打的 `desktop.js` 27 131 → 27 138（+7：预载不看列表、键来了要一次脚本），`dist` 的
  `desktop.js` 26 899 → 26 902；`desktop.files.js` 31 805 → 32 108（+303：面板拿键盘与交还、滚动、先行的次序）；`shell.js` 3 123 → 3 130（预览的样式）。
  再后的两处小修（去掉预览的背景模糊、`Meta+方向键` 认外壳刚给出键盘的窗口）并上主干之后（候选 1d723b2，`dist`）：
  `desktop.js` 26 901、`desktop.files.js` 32 168、`shell.js` 3 108。
  去掉切换面板（11-30，测试打的包）：`desktop.js` 27 436 → 27 408，`desktop.files.js` 32 479 → 31 398。

## agent 怎样用桌面

第 5 步（“分步与以后”）：agent 的桌面工具（含列程序、按 id 启动）、输入的来源与仲裁、操作提示，细节在 [agent.md](agent.md)“桌面工具”与
[display.md](display.md)“输入的来源与仲裁”“操作提示”；这里只说它与桌面模式怎样相处。

- **agent 看到的是窗口，不是桌面**：它的截图是合成器画的输出（`capture()`：窗口叠在底色上）。桌面图标、任务栏、启动器菜单是页面的 DOM，不在
  图里；agent 的点击进合成器，落在那个位置的窗口或空处，到不了它们。所以 agent 不靠点图标、点任务栏起程序或切窗口。
- **起程序**：`desktop_look` 的 `apps` 列出盒里条目中能起的程序（`type` 是 `Application`、不是 `noDisplay`、不是 `~/Desktop` 的启动器；
  id、名字、通用名、说明，盒里来的字加引号）；`desktop_manage` 的 `launch` 按 id 经 `launch()` 起，等新窗口出来，回答新窗口（不报 `launch()` 回的数）。与用户双击图标走同一个
  调用：环境与语言一样，任务栏同样有“正在启动”，窗口按钮带程序的图标，用户看得见 agent 起了什么。只给 id：`files`、`uris`、`env` 不给模型。没有登记的
  程序用 `run`（一条命令，经后台任务起）。起程序不是键鼠，不被用户的输入拒绝。
- **用户正在操作时 agent 起的新窗口**（`launch` 带 `source: 'agent'`，`run` 的作业经 `started()` 认，[display.md](display.md)“输入的来源与仲裁”的
  “agent 起的新窗口”）：不拿键盘，插在用户有键盘的窗口下面（没有窗口有键盘时在最上面），用户打的字一个也不进去；用户没在操作时同以前。任务栏
  照常多一个窗口按钮，不另加“有新窗口”的示意。工具回答新窗口时多一句它没拿键盘、因为用户在用桌面，叫模型先 `activate`（用户安静下来之前这一步
  被拒并说要等多久）。用户自己起的（启动器、桌面图标、终端里敲的命令）与嵌入方不带来源的 `launch()` 不变。
- **网页窗口**（盒里的页面的窗口，见“网页窗口”）：agent 的清单里叫 `web window`，没有 app_id（进程号是 0，不靠它认）；截图里是一块
  占位，内容不在图里；注入的键鼠进不去（落到它下面的窗口或空处）。工具的说明里写明了；`apps` 不列 `Link`。对网页窗口里的东西的操作这一批不做。
- **切窗口**：`activate`、`minimize` 等经 `update()`，与任务栏的窗口按钮同一个调用，照仲裁的规则。窗口清单与截图同一套坐标。
- **用户优先**：用户点桌面图标、任务栏、启动器与它的菜单，焦点在它们上时按键，或只发点击（辅助技术），都是用户的输入（页面在屏幕的 shadow root 上捕获，见
  display.md“输入的来源与仲裁”的取舍）：开始安静期，agent 按着的先替它松开，“Agent 正在操作”的提示当即藏起。只把焦点挪过去、指针移过不算。
- **提示在桌面之上**：提示那一层（`z-index: 3`）叠在任务栏、启动器菜单与右下角的提示（2）之上，`pointer-events: none`，不挡用户点。

## 网页窗口

桌面第 2 步的第一段：网页窗口这一层。盒自己的服务给的页面成为桌面上的窗口：与 Wayland 的窗口在**同一个栈**里叠放，有同样的框（标题栏、
三个按钮、拖动、缩放、双击最大化）与任务栏按钮，从同一个登记（`Type=Link` 的条目：启动器、桌面图标、`launch()`）启动。合成器仍是窗口栈唯一的
主人（`src/display/display.ts`）；页面一侧只往合成器给的窗口元素里放一个 iframe（`src/display/webwin.ts` → `dist/webwin.js`，第一个网页窗口
出现时才载入）。

```ts
// 盒里：一个 Link 条目，地址是盒自己的服务（这里是 8123 端口上的 httpd）；SingleMainWindow=true 时桌面上再点切到已有的窗口
await box.writeFile('/usr/share/applications/notes.desktop', '[Desktop Entry]\nType=Link\nName=笔记\nURL=http://localhost:8123/\n');
await box.enablePortals({ serviceWorkerUrl: '/portal.sw.js' });   // 页面经 Portal 打开（frame 模式不用给 serviceWorkerUrl）
// 不用 frame 时嵌入方明说才开（盒里的页面那时与嵌入页同源）；frame 模式不给 web.links 也开
await box.display.attach(el, { desktop: true, web: { links: ({ app }) => app === 'notes.desktop' } });
const id = await box.display.launch('notes.desktop');              // 网页窗口的 id，不是进程号
(await box.display.windows()).find((w) => w.kind === 'web' && w.id === id);   // url 是盒里的地址
```

| 项 | 怎样 |
| --- | --- |
| 开得了的 | `Type=Link`，`URL` 是盒自己的主机上的 `http:`（`localhost`、`*.localhost`、`127.0.0.0/8`、`0.0.0.0`、`10.0.2.15`、`[::1]`、`[::]`，同盒的网络），经 Portal 打开（`/__portal__/<盒>/<端口>/路径`）。别的主机、`https:`（Portal 对盒的服务只说 HTTP）、别的协议是 `EOPNOTSUPP`（嵌入方给网址当程序暂不做，见“用户定了的”）；带用户名密码、过 2048 个字符 `EINVAL`；`files`、`uris` `EINVAL`。启动器照样列出全部 `Link`，开不了的点了说原因 |
| 谁让它开 | 给了 `attach()` 的 `web.links`（函数，收到 `WebLink`：`{ type: 'Link', url, app, port }`；回 `true` 才开）就由它定，两种模式都是；没给时屏幕在 frame 里就开（用户、agent 放进盒里的 `Link` 都认），在嵌入页里不开（`EACCES`）。理由见“安全”。`links` 留在嵌入方的页面里（函数进不了 frame），不是函数 `EINVAL`。`attach()`、`detach()` 还没做完时来的询问等它做完再答，按做完之后那块屏幕的 `web.links`（屏幕不在页面上了 `EOPNOTSUPP`；问 `web.links` 的工夫屏幕被拿下又接上，`EACCES`）：合成器一有屏幕就可能来问，而 frame 模式不给 `web.links` 是开，不等的话嵌入方说了不也挡不住这一段 |
| 别的失败 | 没接上页面（无头、Node）`EOPNOTSUPP`；没 `enablePortals()` `EOPNOTSUPP`；嵌入方 30 秒不答 `EACCES`；网页窗口过 16 个 `EAGAIN` |
| 问答 | 内核问嵌入方（`ServiceEvent` 的 `webAsk`：`{ ask, app, url, port, path }`），嵌入方回 Portal 的地址（显示的调用 `webAnswer`）；判断在 `box.display` 里，十来行，不另载脚本 |
| `WindowInfo` | `kind: 'web'`（Wayland 的窗口不带这个字段，`windows()` 对它们与以前逐字段相同）；`pid` 0（没有进程）；`appId` ''；`app` 是它的条目（`~/Desktop` 的启动器是它的路径）；`url` 是盒里的地址（条目的 `URL`）；`title` 是条目的名字（只当文本）；`decorated`、`resizable` 是 true |
| `launch()` 的返回 | 窗口的 id。窗口的 id 与进程号都是从 1 起的小整数：按 `AppInfo.type` 分开（`Application` 用 `pid`，`Link` 用 `kind === 'web' && id`） |
| 大小与摆放 | 起始 800 × 600 单位（限在输出的工作区里），摆放同新窗口（桌面模式下从图标列右边起） |
| 叠放与焦点 | 同一个栈：按下、`update({ focused })`、任务栏都抬到最上；**抬起只改 `z-index`**，iframe 不重新挂（重新挂会重新载入；浏览器步骤核对抬起、最小化再还原五次页面只载入一次）。网页窗口有键盘时没有 Wayland 的客户有（原来那个收到 `wl_keyboard.leave`）；有键盘的窗口没了或最小化，键盘给栈里最上面显示着的那个，不论种类 |
| `update()`、`close()` | 当即生效（没有客户要问）：位置、大小（1 到最大边长）、`normal`、`maximized`（输出减面板减标题栏）、`fullscreen`（整个输出，没有框）、`minimized`、`tiled-left`、`tiled-right`（工作区的左右半，见 [display.md](display.md)“窗口管理”）；`close(id)` 与框上的关闭按钮当即关上。agent 的调用（`source: 'agent'`）照仲裁的规则 |
| 激活 | 没有键盘的网页窗口的 iframe 不接指针事件（`pointer-events: none`，窗口元素带 `off` 类）：按下落在窗口元素上，抬起它，屏幕先拿键盘，合成器的布局说它有了再放进 iframe（按下时就聚焦 iframe 的话，Firefox 随后把焦点挪到 iframe 元素上，页面反倒没键盘）；**第一下不进页面**。键盘在嵌入方的页面上时（“键盘交接”）有键盘的窗口也这样。浏览器把按下送到了屏幕的文档、落在 iframe 元素上的（Chromium 的 frame 模式下 iframe 刚挪到位的那一帧）同样当激活，窗口本来有键盘时在合成器回答之后放进 iframe：原来那里的默认处理把键盘从页面拿走、又没给它（“测试与数字”）。原来是一层透明的盖板；拖动那一条也要 iframe 不接指针事件，并成一种（b168064）。原型：点进没有焦点的跨源 iframe，三种浏览器的宿主页都收不到指针事件，从一个 iframe 点到另一个什么事件也没有 |
| 拖动与缩放 | 屏幕上有键按着时（屏幕元素带 `held` 类，按下到松开）所有网页窗口的 iframe 不接指针事件：屏幕按下时的指针捕获留不住跑到另一个进程的 iframe 上的移动——Chromium 的 frame 模式下网页窗口的页面在另一个进程里（frame 的文档带 DIP，Portal 的页面不带；CDP 列出的 `iframe` 目标里有它们，页面模式没有），浏览器按命中把移动与松开直接送进它，拖动断在那里、屏幕以为还按着（数在“测试与数字”）。每次移动不多做什么，类只在按下、松开时换。网页窗口框上的按下页面先告诉合成器（`FromPage press`，框上的三个按钮除外），合成器用 Wayland 窗口那一套框的拖动、缩放、双击最大化。按着时焦点不随布局挪进 iframe（挪了屏幕失焦、松开全部按键，拖动就断了），松开后再挪 |
| 键盘交接 | 网页窗口拿到键盘：合成器 `leave` 原来的客户，页面把焦点放进 iframe（屏幕有键盘时）；回到 Wayland 的窗口、或没有窗口有键盘：焦点回屏幕，先让 iframe 失焦（Firefox 不把焦点从 iframe 挪到包着它的屏幕元素上，最小化时也把键盘留在藏起的 iframe 里）。浏览器步骤核对 foot 与网页窗口的输入框来回各收到自己的键。**页面自己拿焦点**（载入时 `focus()`、`autofocus`、脚本）而它的窗口没有键盘时，屏幕当即拿回（屏幕失焦后看 iframe 成了焦点：页面模式里当场就是，Chromium 的 frame 里晚一个任务，所以两处都看；Firefox 不给屏幕所在的文档任何事件，那里听页面自己的窗口的 `focus`，够得着它时：同源）；开的时候没有键盘的窗口（agent 在用户操作时开的）iframe 先不显示，载入完（或 30 秒，或它拿到键盘）再显示：页面在载入时（`load` 之前，还没在听）的 `focus()` 不显示时聚焦不了。没有这几条时，agent 开的网页窗口里一个载入时聚焦输入框的页面把用户正在打的字接走了（浏览器步骤对着旧代码败；只有前一条时 Firefox 仍败，工作站的门槛两轮露出来，见“测试与数字”）。**键盘在嵌入方的页面上**（焦点在嵌入方自己的元素上，比如聊天的输入框；ffed3ae）：从焦点去了那里（页面模式里屏幕听文档的 `focusin`；frame 模式里嵌入方一侧的 `h5box.js` 听，告诉 frame）到屏幕自己拿键盘（用户按在屏幕上）或焦点进了屏幕，屏幕不往 iframe 里放键盘、网页窗口的 iframe 不接指针事件（用户点进去先到屏幕：第一下给它键盘）、开的窗口载入完才显示；这期间页面自己拿了键盘就还回去：页面模式由屏幕还给那个元素（是哪个页面按它自己窗口的 `focus` 认：Firefox、WebKit 里屏幕文档的 `activeElement` 这时不一定跟着变，载入时它已经有了的也算：WebKit 里不显示的页面也拿得到；还的时候先让那个元素的窗口 `focus()`、再 `blur()`、`focus()`：Firefox、WebKit 里它可能仍是文档的 `activeElement`，只 `focus()` 不动，Firefox 还要窗口的 `focus()`，工作站各一轮量的）；frame 模式下 Chromium 里 frame 的文档什么事件也收不到（实测），由嵌入方一侧看见焦点从它的元素进了 frame、问 frame，frame 答屏幕没拿过（`taken`）就还（焦点在 frame 自己的元素上的不答：串口的授权条，`data-h5box-own`，它拿着键盘时页面拿了就交回条上，[serial.md](serial.md)）；frame 的文档自己听得见的（页面与它同源、够得着时：Firefox、WebKit，推断）也说。还要隔开那个事件（同上：Chromium 里当场拿回，键仍进页面），Chromium 的 frame 模式下页面拿走键盘那一毫秒前后到的键进了页面（至多一个，“测试与数字”）。**挡在前头**（7002b50）：够得着的页面（同源）在它的窗口没键盘、或键盘在嵌入方时，根元素设 `inert`（只撤自己设的），页面的 `focus()`、`autofocus` 当场不生效：Firefox 里事后拿回有 30–50 ms 的空当（页面跨进程的 `focus()` 让 frame 的脚本停这么久），按键落进页面；iframe 元素上的 `inert` 挡不住（“测试与数字”）；够不着的仍靠事后拿回。frame 模式下嵌入方每次焦点到它的元素记一个纪元号，问答都带着，过期的 `taken` 不理；Firefox 在窗口 `blur` 时 `activeElement` 还是 body、几个任务后才成 iframe（`hasFocus()` 一直为真），那之前还的会被它随后的聚焦盖掉，所以等它成了 iframe 再问、再还（4 ms 一看，至多 500 ms），frame 先到的 `taken` 也这样等（还过一次之后 Firefox 可能不再发窗口 `blur`）。frame 一侧（Chromium 的两种乱序）：点进屏幕的按下抢在嵌入方迟到的 `to('page')` 前面时记下刚拿过，迟到的只答 `away`、不算键盘去了嵌入方（不然随后的 `to('frame')` 误答 `taken`，嵌入方把焦点拿回去）；抢在排着队的 `blur` 前面时（`hasFocus()` 还是旧的真，`focus()` 当成没事，`blur` 随后清掉焦点），按下后一个任务里文档失了焦就借这次按下的用户激活再拿一次；这一个任务排到用户已点回嵌入方的元素之后（两下点得近，或机器忙、0 ms 的任务也晚）时，这次再拿会把键盘从用户手里拿走、之后页面抢焦点也不答 `taken`（键一直进页面，到用户再点一下）：所以按下之后到过嵌入方的 `to('frame')`、又来了 `to('page')`（一个端口，有先后），就是用户在按下之后去了嵌入方，frame 撤掉还没跑的再拿、算键盘在嵌入方，跑过了的随后由 `taken` 还回去；嵌入方先收到 `taken`、再见焦点进 frame 时也在 `blur` 之后一个任务才还（同上，当场还键仍进页面）。`99-display-webwin.mjs` 的“with the screen's document late …”把屏幕文档在面板按钮按下后 50 ms 内设的 0 ms 任务推迟 300 ms，改前必败。**按两边用户操作的时间排**：上面都按消息到达的先后，分不出这一种——按下屏幕时键盘本来就在 frame 里（按下之后没有新的 `to('frame')`），屏幕文档的主线程卡住，用户点回嵌入页的输入框；解开之后先处理按下（输入优先于消息）、再 `blur`、再嵌入方那条 `to('page')`，再拿的任务照样跑，键盘被从输入框里拿走，此后的字进盒里，直到用户再点一下（本机 Chromium 复现 5/5）。现在 `keyboard` 请求带嵌入方的 `performance.now()`（`now`）和这次手势的时刻（`at`，`focusin` 的时间戳）；frame 一侧（`ScreenKeyboard`）取各条消息里“自己的现在减 `now`”的最小值当两个文档时钟的差（消息只会晚到，最小的最准；不用 `timeOrigin`，它取自墙上时钟），把 `at` 换成自己的时间，与屏幕上最近一次受信的 `pointerdown` 的时间戳（按下那一刻的，不是处理它的时候）比：嵌入方的手势晚于按下，就是用户按下之后去了嵌入方，没跑的再拿撤掉、已跑的算没拿过（随后的 `to('frame')` 答 `taken`，嵌入方还回去）；早于按下的（先点输入框再按屏幕，消息晚到）照旧认按下。没有时钟的消息（嵌入方的 h5box.js 比 frame.js 旧）frame 照旧按到达先后判，frame.js 更旧时多出的两个字段被忽略：两种混用都是这一批之前的行为，不拒绝。**网页窗口的检查晚到**（“另”那一种）：屏幕有键盘时页面拿了键盘（窗口没有键盘），当即拿回靠的 0 ms 任务晚到用户已去了嵌入方的另一个输入框之后，原来见键盘在嵌入方就多告诉嵌入方一个 `taken`，它此后 500 ms 内把用户按屏幕引起的焦点进 frame 当成被抢、还回去（本机 Chromium 复现：按屏幕之后 300 ms 焦点仍在输入框，下一个键进了输入框）；现在这个检查先看屏幕的文档还有没有焦点（`document.hasFocus()`，页面拿着键盘时 iframe 里的焦点也算它的），没有就是用户已不在盒里，不告诉。`99-display-webwin.mjs` 的两步（“the screen's document busy from before a press …”、“a page took the keyboard from the screen and the checks of it came after …”）改前各败、改后过 |
| 截图 | `screenshot()`、`capture()` 的整个输出里网页窗口是一块不透明的占位色（`#3c4452`），**内容不在图里**；单截它 `EOPNOTSUPP`（`window N is a web window: its content is not in pictures`，agent 的工具原样转述） |
| `input()` | 输入路径的函数没改：注入的指针落在网页窗口上时落到它下面的 Wayland 窗口（或空处），网页窗口有键盘时注入的键没人收。进网页窗口要靠页面里的脚本（没做）；单元与浏览器步骤里各一条带这个原因的跳过 |
| 仲裁 | 页面说的框上的按下（`FromPage press`）与按在网页窗口元素上的按下（激活）也算用户的输入：agent 按着的键先替它松开，再开始拖动（否则这次松开把刚开始的拖动结束了）。用户在页面里面的操作合成器看不到（iframe 里的事件到不了屏幕 shadow root 上的捕获），不算 |
| `detach()`、`attach()` | 网页窗口属于页面：`detach()` 关掉全部；再 `attach()` 不回来（要再 `launch()`，页面重新载入） |
| 快照、关停 | 显示的状态本来不在快照里；条目在盒的文件里，随盒走。盒关停时随页面上的屏幕一起没了 |
| 载入中 | 任务栏按钮与桌面图标显示“正在启动”（`aria-busy`），到 iframe 的 `load` 或 30 秒 |

**agent 经屏幕看不到、也操作不了网页窗口里的东西**：内容不在截图里，注入的输入也进不去（上表）。用户已知情；能做到什么程度放在“分步与以后”。

### 安全

- **只认盒自己的服务给的页面**：别的地址一律 `EOPNOTSUPP`（看上表）。iframe 只由 h5box 自己的代码建，地址是嵌入方回的 Portal 的地址。
- **页面与承载屏幕的文档同源**（按构造：Portal 就在那个源上；浏览器步骤三种浏览器、两种模式核对）：
  - 不用 frame：那是嵌入页的源，盒里的页面能读写嵌入页（实测 `parent.document` 可读）。盒里任何东西都能写一个 Link 条目再 `launch()`，等于
    “放进去就装上”，所以默认不开（`EACCES`），嵌入方用 `web.links` 明说才开（用户定的“不用 frame 时默认只有嵌入方能装”）。
  - 用 frame：frame 的源，本来是盒的地盘，嵌入方本来不信任 frame 发来的东西，所以默认开（用户、agent 放进去的都认）。三种浏览器里它都在
    frame 的源上：写得到这个源的 IndexedDB、Cache（镜像缓存、卷的存放处若在那里）、能注销 Portal 的 Service Worker，同一个嵌入方下共用这个源的
    别的 box 也够得着（同 [architecture.md](architecture.md) 对 Portal 预览页的说法：只有互相信任的 box 才共用一个源）。Document-Isolation-Policy
    只挡窗口：Chromium 的 frame 文档带它，同源的 iframe 碰不到 frame 的文档（实测 `SecurityError`）；Firefox、WebKit 没有，碰得到（实测，
    `56-frame-reach.mjs`）：经它调内核只剩 frame 自己调的那些（屏幕与外壳的文件调用、Portal 的流），嵌入方专属的调用 `EACCES`（622628b；
    只读的 `open`/`read`/`close` 随应用包删掉也出了 frame 的通道）；仍能冒充屏幕、给嵌入方发假的回复，见下面“frame 的源上的页面够得着什么”。
    以前 Portal 的预览要嵌入方自己打开，现在盒里的 Link 加 `launch()` 就让一段盒里的脚本在这个源上跑（用户 2026-11-24 定：照此默认开，
    frame 的源算盒子里面）。
- **不加 sandbox、credentialless**：Portal 的 Service Worker 不给不透明源的 iframe 供内容（原型：`sandbox="allow-scripts"` 的 iframe 三种浏览器都
  不经 SW，取到服务器的 404）；credentialless 的 iframe 在另一个存储分区，也没有这个 SW。CSP 用 `enablePortals({ csp })` 的。另有
  `referrerpolicy="no-referrer"`（嵌入页的地址不给盒里的服务）、不进 Tab 次序。每个窗口一个不透明源的做法量过、没选：Portal 的 SW 不给不透明源的 iframe 供内容（上一句）。
- **frame 的 `allow` 它也有**：网页窗口的 iframe 与 frame 的文档同源、不带 `allow` 属性，嵌入方经 `frame.allow` 给 frame 的能力（全屏、屏幕常亮、
  自动出声、写剪贴板）同源的子 frame 默认继承（实测：给了全屏与写剪贴板时网页窗口里 `fullscreenEnabled` 三家都是 true，写剪贴板 Chromium 里是允许的，
  Firefox、WebKit 查不了；常亮、出声没量）；盒里的程序经显示本来就用得到这些，没有多出新的。
  frame 的 `sandbox` 标志同样落在它身上。
- **frame 的 CSP 不变**：Portal 与 frame 同源，`default-src 'self'` 已放行；跨源的 iframe 在 frame 里仍被拦下。
- 标题只当文本放（`textContent`、`title`、`aria-label`）。

**frame 的源上的页面够得着什么**（原在应用包的设计里，622628b 之后量的；`56-frame-reach.mjs`：同一个嵌入页里两个 frame 模式的盒共用一个
frame 源，探测页开成每个盒的网页窗口，另放一个 Portal 预览。盒里的页面至多有盒里一个程序的权限，多出来的算洞）：

| 项 | Chromium（frame 的文档带 DIP） | Firefox、WebKit |
| --- | --- | --- |
| 同步碰 frame 的文档 | `SecurityError`，两个盒的都碰不到 | 碰得到，两个盒的都碰得到 |
| 经 frame 的文档调内核（替换 frame 那一侧的 `Worker.prototype.postMessage`） | 无从下手 | 只剩 frame 自己调的（`FRAME_CALLS`、`FRAME_DISPLAY_OPS`）；写文件、`spawn`、审计、挂载、`startCommand`、快照、宿主命令、`fetchReply`、`open`/`read`/`close`、`display` 的 `webAnswer`/`watch`/`input`/剪贴板都 `EACCES`；要授予的挂载没被写，嵌入方的流没被关 |
| frame 的控制端口（等下一个 `pong`） | 无从下手 | 拿得到，见下面“仍剩下的” |
| 这个源的存储 | Cache（`h5box-images`、`h5box-portal-clients`）、OPFS、IndexedDB 都读写得到 | 同左（WebKit 里非持久的上下文没有 OPFS） |
| Portal 的 SW | 能用同一个 `portal.sw.js` 换个查询串重新注册（此后 Portal 的响应不带嵌入方的 CSP），能注销 | 同左 |
| 冒充“持有这个盒”的页面 | 抢到一部分（两轮里本盒 4/10、1/10，另一个盒 2/10、2/10） | 0/10 |
| `FrameOptions.allow` | 网页窗口里有（同源的子 frame 继承）；嵌入页自己放的预览没有 | 网页窗口里有全屏；写剪贴板查不了 |

- **仍剩下的**：Firefox、WebKit 里碰得到 frame 文档的页面能冒充 frame 一侧：给合成器送输入（算用户的）、拖动或关窗口、起登记的程序（`Link` 仍过
  `web.links`）、拖入文件、接了桌面时以页面的身份（root、审计 pid 0、不受命令的上限）直接调 `display files` 读写整个盒；经控制端口发假的 `failed`、`keyboard`
  （拒绝服务，推断）。同一个 frame 源上的别的盒同样够得着，三家都共用这个源的存储与 SW（镜像缓存的块能被删、塞满，SW 能被注销、CSP 能被换掉）。
- **看着像门、其实不是门的**（安全审查 F2、F8）：内核分不清屏幕与冒充屏幕的页面，根治是分源（11-27 定往后放）；`blob:` 导航不经 SW、没有垫片，
  是否继承 Portal 的 CSP 没验（Portal 的 CSP 本来也不是边界）。
- **给嵌入方的建议**：把盒里的页面当成盒里的程序，再加上 Firefox、WebKit 里冒充用户操作这个盒的屏幕。不同信任域的盒用不同的 frame 源；给镜像的
  摘要（`rootfsSha256`）；`enablePortals({ csp })` 带 `worker-src 'none'` 让盒里的页面注册不了 SW（注销仍挡不住）；不让盒里的页面在 frame 的源上跑：
  `web.links` 一律回 false，并且不放 Portal 预览。这个源的 `localStorage`、IndexedDB 是共用的，不在盒的卷、快照、上限里。

| 上限 | 值 | 超过时 |
| --- | --- | --- |
| 网页窗口 | 16 | `EAGAIN` |
| 地址 | 2048 个字符 | `EINVAL` |
| 等嵌入方回答 | 30 秒 | `EACCES` |
| 显示“正在启动” | 30 秒 | 不再显示 |

### 测试与数字

- 单元 `display.test.ts` 的“web windows”一组：只在页面上开、与客户的窗口同栈、拿键盘时客户收到 `leave`、截图的占位与单截的回答；`update()` 的
  各种状态与 `close()`；框上的按下移动、缩放、双击最大化、别的按钮只抬起，框下的客户收不到按下；agent 按着键时用户拖框（先松开 agent 的，对着
  旧代码败）；Link 的问答（没有嵌入方 `EACCES`、它的回答、Portal 的地址、问时带端口与路径），不问的（别的主机、`https:`、`ftp:` 是 `EOPNOTSUPP`，
  用户名、`files` 是 `EINVAL`）；16 个上限、`detach()` 关掉全部；桌面模式的 `left`；注入的输入那一条带原因跳过。`desktop.test.ts`：Link 的地址
  哪些是盒自己的服务（主机、端口、路径），哪些不是；`SingleMainWindow`。`display-web-links.test.ts`（假的内核链路与屏幕）：嵌入方怎样回答——
  不给 `web.links` 时页面里拒、frame 里给 Portal 的地址、没有 Portal 是 `EOPNOTSUPP`；给了时两种模式都由它定，只有 `true` 算数，可以是异步的，
  抛错算拒，问时带地址、条目、端口，函数不进屏幕；`attach()`、`detach()` 还没做完时来的询问不按“frame 里没给 `web.links` 就开”答、等做完按
  那块屏幕的答，屏幕不在页面上不开，问到一半屏幕换了不开（对着改之前的代码败：`attach()` 没回来时 frame 里直接放行）；`web` 不对是 `EINVAL`，
  `detach()` 之后忘了它，Node 下不答。集成（Node）：Link 两种回答
  （别处的、要页面的），客户的窗口没有 `kind`。
- 浏览器 `99-display-webwin.mjs`（页面与 frame；内容都由盒里的 `httpd` 经 Portal 给，`tests/e2e/webwin-content.html` 把它跑了、碰不碰得到
  承载屏幕的文档、键、焦点发给顶层页面）：没有网页窗口不载入 `webwin.js`；没接页面 `EOPNOTSUPP`；页面模式不给 `web.links` 时拒（有 Portal
  也拒）、给了才开，frame 模式默认开、`web.links` 说不时拒，别的主机与 `https:` 拒；iframe 的属性；与 foot 交替抬起（`windows()` 的次序与那一点上的
  元素两头核对），最小化再还原、抬起五次页面只载入一次；键盘在 foot 与网页窗口的输入框之间来回，其间等用户安静下来再点网页窗口（它的 iframe 不接指针事件）、`operator()` 变回 `user`（按在窗口元素上算用户的输入；去掉页面里报这一下的那行就败）；真鼠标拖标题栏、拉边框、双击、最大化按钮
  按两次之后点 foot 只抬起它；拖过 iframe（见下）；键盘在嵌入方的输入框里时页面自己拿焦点（见下）；桌面上 `~/Desktop` 的 Link 启动器（`SingleMainWindow=true`）、“正在启动”（页面里一张
  向服务器长轮询 1.5 秒的图让载入慢下来）、框与任务栏的按钮、双击图标两次只有一个窗口。Playwright 的 Firefox 对跨源 frame 既不能执行也不送
  输入：frame 模式下它看像素与接口，其余带原因跳过。时限用 `performance.now()`。
- 工作站只跑这个步骤文件：第一轮 Chromium 12 过 0 败，Firefox 10 过 2 败（页面模式点盖板、点 foot 之后键盘没交过去，产品的问题，
  见上表“激活”“键盘交接”），WebKit 11 过 1 败（步骤自己的：按外壳的按钮之后等顶层页面的焦点进 frame）；修了之后三种浏览器各 12 过 0 败。
- 第 2 步第二段补的（同一个步骤文件）：`shell: false` 下的网页窗口（没有框，`update()` 摆到 150, 120、450 × 300）与缩放 1.5 下带框的网页窗口
  （`attach(el, { scale: 1.5 })`，输出像素 150, 120 是 100, 80 个单位）：iframe 的 `getBoundingClientRect()` 与 `windows()` 的几何除以缩放相差
  不过 1 像素，带框时框在它四周（标题栏 30、边 5）；页面的绿色在窗口的两个下角里、不在两边之外（Firefox 的 frame 模式只看像素）；点进去打一个键
  进了页面，点一下就要给（c28caf2 之前记的是点了几下）。agent 在用户打字时起的程序见 [display.md](display.md)“agent 起的新窗口”的测试。
- “第一下点不给键盘”（原来记作“页面载入时自己聚焦、随后失去焦点之后”）的原因：Chromium 的 frame 模式下 `update()` 刚把 iframe 挪到位就点，浏览器
  按它手里晚一帧的命中数据把按下送到屏幕的文档、落在 iframe 元素上（屏幕那里记到 `pointerdown`，目标是 iframe；页面里没有），那里的默认处理让页面
  失焦（与按下同一毫秒），又没把键盘给它；与页面自己聚焦无关（不聚焦的页面同样）。本机 Chromium 153、只跑这一段的探针：紧接着点，第一下给键盘的
  1/4（页面载入时聚焦）、0/5（不聚焦）、2/5（载入完 300 ms 后再挪、紧接着点）；等两帧再点 5/5 进了页面。改成“落到窗口元素上的按下当激活”之后
  紧接着点 6/6（缩放 1.5）、6/6（`shell: false`）；这一下不进页面的内容（页面收不到这次按下），只给它键盘。工作站改之前（只跑这个步骤文件一轮）：
  Chromium 的 frame 模式两处都要点第二下，别处一下。
- 拖过 iframe（b168064）：真鼠标 20 次移动、间隔 16 ms——foot 的标题栏拖过网页窗口、网页窗口的右边与左下角往里缩（指针进它自己的 iframe）、一个
  网页窗口的标题栏拖过另一个；窗口停在指针带到的地方、松开之后 `operator().holding` 是 false、再不按键移动指针什么也不动。屏幕收到几次移动（20 次里）：
  改之前 Chromium 的 frame 模式 20、0、0、2（后三种窗口停在半路或原地，松开进了页面，屏幕以为还按着，之后不按键移动指针窗口还跟着动；本机只跑这一段
  三轮、工作站一轮都是），页面模式 20、20、20、20，Firefox 页面模式、WebKit 两种模式也都是 20（工作站一轮），Firefox 的 frame 模式量不到。foot 的那次
  不断：指针一直在 foot 的标题栏上（foot 在上面）。改之后 Chromium 的 frame 模式 20、19、19、20：按下之后紧接着的第一次移动在浏览器拿到新的命中数据
  之前，进了页面，之后的都回到屏幕；工作站改之后 Chromium 的 frame 模式同样 20、19、19、20，页面模式与 Firefox 页面模式、WebKit 两种模式 20×4。原型的 3/13 与产品的差别（推断）：产品里拖的窗口跟着指针走，指针落在 iframe 上的只有布局追上之前的那几下，原型的屏幕不动。
- 盖板（改之前，本机 Chromium 的 frame 模式各 5 次）：产品里没画东西的盖板接得住按下——单独的窗口画出来之后 5/5、紧接着点 5/5，foot 盖住它一角时
  画出来之后 5/5、盖板刚加上就点 3/5（另两次进了页面）；换成 iframe 不接指针事件之后 5/5、5/5、5/5、4/5。原型里接不住的原因没查清（猜的“被别的窗口
  盖住一角时浏览器才问渲染进程”不成立：单独的窗口也接得住）；不再用盖板。
- 键盘在嵌入方的输入框里（ffed3ae）：输入框先有焦点再 `attach()`，用户每 40 ms 打一个键，其间 agent 的工具开一个、嵌入方 `launch()` 一个载入时与
  载入后 500 ms 各 `focus()` 一次的页面，agent 再开一个带 `autofocus` 的；然后用户停下时一个页面自己拿焦点、再打字；然后点外壳面板的按钮（屏幕拿键盘）
  再点回输入框、边打字边有页面自己拿焦点；最后点最上面的网页窗口一下就给它键盘、打的键进它。改之前（工作站一轮）41–42 个键里进了输入框的：Chromium
  页面 2、frame 2，Firefox 页面 2、frame 2（焦点进了 frame，键去了哪里 Playwright 量不到），WebKit 页面 1、frame 41（WebKit 在打字时不让 frame 里的
  页面拿焦点；停下来时拿得到，探针一轮）；三个页面各接走 12–15 个。本机 Chromium 改之后：页面模式 30 轮全在输入框（合入之前在这一批自己的树上量的）；frame 模式（嵌入方一侧那条路，之后没再改）30 轮里 2 轮、加负载
  （另两个占满的核，本机 4 核）30 轮里 3 轮各有一个键进了页面，都是页面拿走键盘那一刻到的：它在页面里的时刻比顶层页面的 `blur` 晚 0.7–1.5 ms，在嵌入方
  一侧还回去之前。所以步骤在 Chromium 的 frame 模式下容许每个页面至多一个，其余严格。工作站改之后（合入之前在这一批自己的树上的门槛一轮）：Chromium 页面 40/40、frame 41/41，
  Firefox 页面 41/41、frame 42/42，WebKit 页面 39/39、frame 42/42，焦点都留在输入框；Firefox 的页面模式只用 `focus()` 还的时候第一次没还成（还之前与之后
  `activeElement` 都是屏幕的宿主元素，第一个页面接走 13 个键，第二个起还得回来），加上窗口的 `focus()` 之后一次就还成。挡法量过不管用的：iframe 设 `inert`（Chromium 两种模式，页面仍
  拿得走；设在页面自己的根元素上挡得住，11-27 起这样挡）、iframe 的 `allow="focus-without-user-activation 'none'"`（Chromium 的 frame 模式）。事件（工作站探针一轮）：页面自己拿焦点时，Chromium、WebKit
  的页面模式里顶层的输入框 `blur`、窗口 `blur`；Firefox 的页面模式顶层什么也没有，只有页面自己的文档 `focus`；Chromium 的 frame 模式 frame 的文档什么也
  收不到，顶层的输入框与窗口 `blur`、`activeElement` 是 frame 的 iframe；Firefox 的 frame 模式顶层什么也没有。
- 第 2 步第二段的工作站门槛（按改动：单元 22 个文件、集成 70 个文件，Chromium 与 Firefox 全部步骤，不带程序包的一道 1 个步骤文件；合入之前在这一段自己的树上跑的，
  下面的提交号是合入后对应的那几个，合入后的树另跑的一轮见 [testing.md](testing.md) 的门槛表）：2bfd15f 与
  08d54f5 两轮都是 Firefox 的“agent 在用户打字时起的程序”一步败（页面模式：agent 开的网页窗口载入时聚焦输入框，接走了用户的键；产品的问题，修在
  08d54f5、38c2514），其余各道全过。38c2514：类型检查 1/0、单元 522/0（跳过 1）、集成 1196/0（跳过 2）、Chromium 468/0（跳过 1）、不带程序包的
  Chromium 3/0（跳过 27）全过，Firefox 302 过 1 败（`12-worker-reuse` 的 `Target crashed`，testing.md 清单里已知的内容进程崩溃，同一片余下的没跑），
  这一道单独复跑一次 439/0（跳过 22）；整轮 784 s，复跑 308 s。新步骤的数：用户打字时 agent 起三个程序，期间打的 20–28 个键全在 foot 里
  （Chromium 页面 23、frame 22，Firefox 页面 20，WebKit 页面 28、frame 20）；`shell: false` 与缩放 1.5 下 iframe 都在窗口的几何上，Chromium 的 frame 模式
  那两次都要点第二下（上一条说的原有的情形），别处一下。WebKit 26.6 的记录轮（显示的 17 个步骤文件）：2bfd15f 85/0、08d54f5 84/1（`99-display-webwin`
  里原有的一步 `page.goto` 30 秒超时，八片同时跑）、38c2514 85/0，都跳过 42。
- 这一段合入之前在自己的树上的工作站门槛（按改动：类型检查、单元 13 个文件、集成 70 个文件、Chromium 与 Firefox 全部步骤、不带程序包的一道 1 个步骤文件，另加
  WebKit 记录显示的 17 个步骤文件；整轮 1042 s）：类型检查 1/0、单元 264/0、集成 1198/0（跳过 2）、Chromium 473/0（跳过 1）、Firefox 444/0（跳过 24）、
  不带程序包的 Chromium 3/0（跳过 27）全过；WebKit 87/1（跳过 41），败的是 `99-display-drop` frame 一步的 `page.goto` 30 秒超时（testing.md 清单里已知的那一类），
  `99-display-webwin` 在 WebKit 上全过。此前在这一段自己的树上的两轮（那两个提交后来改了，不在 main 上）：第一轮 Firefox 页面模式的新步骤败（第一个页面接走
  12 个键，修成了现在的还法），另有 Firefox 内容进程崩溃一次（已知）、WebKit 的 foot 一步一次（testing.md）；第二轮只剩 Firefox 页面模式那一步。
- 键盘交接按用户操作的先后排（12-01，本机 Chromium 158；这台云主机没有 Firefox、WebKit，那两种的一切都是推断）。`99-display-webwin.mjs` 多的两步（只在 frame 模式、够得着 frame 的文档的浏览器里跑）：
  ① 屏幕文档的主线程忙 400 ms（排在按下之前的一个 0 ms 任务里同步忙等）：先点一下屏幕、打一个键进屏幕（键盘在 frame 里），然后按屏幕（Playwright 的点击不等它返回，Chromium 把按下排进卡着的文档），
  40 ms 后点嵌入页的输入框、打 `abc`；点输入框那一下 42–44 ms 就返回，按下的 368–372 ms 才返回，`abc` 进输入框（浏览器按焦点投）。**改前**这一步 5 遍全败（解开之后焦点在 iframe 上、下一个键进屏幕；
  独立的探针脚本 5/5 同样）；**改后**连跑 20 遍全过（整个步骤文件各 22 过 0 败）。次序（探针、改前）：按下（`timeStamp` 531，到 895 才处理）→ `take`（`hasFocus()` 仍是旧的真，`focus()` 不起作用）→ `blur` →
  嵌入方的 `to('page', 2)`（`took`、`entry` 都假）→ 0 ms 的再拿（`hasFocus()` 假）拿走键盘 → `to('frame', 2)` 当成屏幕自己拿的，不答 `taken`。同一步还核对相反的次序（先点输入框、40 ms 后按屏幕，文档同样忙）：
  解开之后键盘在屏幕里，打的 3 个键进屏幕，改前改后一样（再拿该跑；探针改前 2/2、改后 3/3）。
  ② 网页窗口的检查晚到（“另”那一种）：屏幕有键盘、没有窗口，一个页面 300 ms 后自己 `focus()`，屏幕文档在这之后 2 秒内设的 0 ms 任务都晚 700 ms，其间用户点嵌入页的另一个输入框，检查晚到之后按屏幕：
  **改前**5 遍败 4（按屏幕 300 ms 之后焦点仍在输入框，下一个键进输入框；嵌入方把焦点进 frame 当成被抢），**改后**20 遍全过。键盘在嵌入方、页面从它那里拿走的版本在改前就过（不是复现）。
  先试过的修法没用，改回：给 `giveBack` 带上“页面拿走的时刻”、早于嵌入方手势的不告诉——用户点回嵌入页时屏幕文档自己的窗口 `blur` 也走同一个检查，时刻晚于手势，照样多发一个 `taken`；
  现在是检查时看屏幕文档还有没有焦点，状态而不是时钟。原有的“with the screen's document late …”一步改前 5 遍里败过 1 遍（没有查；推断是同一类：再拿晚到），改后 40 遍没败。
  ③ 时钟（本机 Chromium 的探针一轮）：frame 减嵌入方的 `performance.now()`，各条消息“到达时的现在减 `now`”依次是 −61.010、−60.275、+265.120 ms（第三条在屏幕卡着时排着队），最小的 −61.015；
  两个文档的 `performance.timeOrigin` 之差是 −61.210，相差 0.195 ms。若按每条消息自己的延迟换算（到达时刻减手势的年龄）第三条错 326 ms，所以取最小。事件时间戳：`pointerdown` 是硬件时刻
  （卡着的文档里处理时已是 364 ms 之前），`focusin` 是创建时刻（约等于处理时刻），都在 `performance.now()` 的时间线上、跨文档可比（经上面的差）。没用 `timeOrigin`：它取自墙上时钟
  （[architecture.md](architecture.md) 缺口 16、19：WebKit 每读一次现算，宿主墙上时钟被拨时两个文档会差出一截）。Firefox、WebKit 的 `Event.timeStamp` 是否同一条时间线、精度多少：没量。
  ④ 不用时钟、问嵌入方“你的焦点在哪”行不通（探针）：嵌入方的 `activeElement` 在 frame 一侧看起来一样的两种次序里都是输入框——用户先按屏幕再点输入框（该保持在嵌入方）、先点输入框再按屏幕而按下抢在
  排着队的 `blur` 前面（该再拿）——再拿的 0 ms 任务跑的时候各自去问，答案都是输入框；只有两次操作的时刻能分开。（第一次点屏幕、`take` 当场的 `focus()` 真地拿走了焦点时，嵌入方看到的是 iframe，所以问答在那一种里
  是对的，在再拿这一种里不对。）
  ⑤ 体积（gzip -9，`scripts/build.mjs` 的选项，改前 → 改后）：`display.js` 47 179 → 47 179（没动，上限 47 300）、`desktop.js` 27 440 → 27 440（上限 28 000）；`screen.js` 11 230 → 11 376（+146）、`webwin.js` 1 923 → 1 938、
  `frame.js` 7 468 → 7 496、`h5box.js` 38 072 → 38 095。热路径（指针、键盘事件的转发）没多一次往返：`keyboard` 消息多两个数，多一个按下的监听。工作站的门槛没跑（Firefox、WebKit、整套）。
- 已知的：Chromium 的 frame 模式下页面拿走键盘的那一毫秒前后到的键进了页面（上一条）；一个网页窗口的页面从另一个网页窗口的页面那里拿走键盘：
  ffed3ae 之前屏幕不知道（页面模式的 Chromium 里屏幕文档的 `activeElement` 仍是原来那个 iframe，按它判断就放过了；本机探针一轮，原有的）；现在页面模式按
  拿走的那个页面自己窗口的 `focus` 认，应当拿得回，没再量；frame 模式的 Chromium 里 frame 的文档什么事件也没有，仍不知道（推断）。键盘在嵌入方那里时嵌入方自己 `focus()` 那个 frame 的 iframe，屏幕没拿过键盘的，按上面的规则也会被还回去（推断，没量）。
- 没验证的：Firefox 的 frame 模式下 iframe 里的 DOM 与键盘（Playwright 够不着；拖过 iframe、键盘在嵌入方那里时键去了哪里都量不到）；从嵌入方的输入框
  按 Tab 进屏幕；真机 Safari；内容的服务器没起时窗口里的样子（Portal 的错误页）；载入超过 30 秒的页面。

**拖过 iframe、第一下点、嵌入方的键盘这一段的体积**（`node scripts/build.mjs`；gzip 是 `gzip -9 < 文件 | wc -c`，字节；之前是 6d572a1（推断与
bf1f88e 的 `dist/` 相同：其间只改了文档与发版脚本，没在它上面构建），之后是在 bf1f88e 上只加这一批量的；main 上的 ffed3ae 还带着先合入的应用包第 1 步，`h5box.js`、`frame.js` 两批的增量要相加）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js` | 97 568 / 35 347 | 98 356 / 35 668 | +788 / +321（嵌入方一侧看键盘去了哪里、还回去） |
| `frame.js` | 16 075 / 6 809 | 16 204 / 6 866 | +129 / +57（两种消息） |
| `screen.js`（按需） | 24 039 / 8 977 | 25 163 / 9 300 | +1 124 / +323（`held`、`away`、记着键盘在哪、还回去） |
| `webwin.js`（按需） | 3 461 / 1 678 | 3 636 / 1 759 | +175 / +81（盖板删了，换成类与窗口元素上的按下；按页面认是哪个拿了键盘） |
| 其余 | | | 0（大小相同） |

**第 2 步第二段的体积**（`node scripts/build.mjs`；gzip 是 `gzip -9 < 文件 | wc -c`，字节；之前是 a4e4351，之后是 38c2514 对应的树（合入之前量的，不含其间合入的时钟那一段）：agent 起的新窗口、
页面自己拿焦点时拿回、精简 box 的显示换成桩）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js` | 97 523 / 35 336 | 97 568 / 35 347 | +45 / +11（`started()`） |
| `lite.js` | 29 017 / 10 764 | 24 746 / 9 615 | −4 271 / −1 149（`box.display` 换成只会拒绝的桩 `src/lite/display.ts`，不再带整份 `BoxDisplay`） |
| `kernel.worker.js` | 470 752 / 160 723 | 470 884 / 160 762 | +132 / +39（宿主的 `process()`、`started` 的转发） |
| `display.js`（按需） | 115 009 / 39 816 | 115 792 / 40 068 | +783 / +252（新窗口放在哪、谁的、`started()`） |
| `webwin.js`（按需） | 3 066 / 1 551 | 3 461 / 1 678 | +395 / +127（拿回焦点、没键盘就开的窗口载入完再显示） |
| `agent.js` | 158 823 / 55 965 | 159 119 / 56 055 | +296 / +90（远程的来源、作业的 `source`） |
| `agent.desktop.js`（按需） | 25 089 / 9 618 | 25 777 / 9 826 | +688 / +208（新窗口没拿键盘时的话） |
| `screen.js`、`shell.js`、`desktop.js`、`frame.js`、`process.worker.js`、`lite.worker.js`、`portal.sw.js` | | | 0（逐字节相同） |

**体积**（`node scripts/build.mjs`，minify；gzip 是 `gzip -9 < 文件 | wc -c`，字节；之前是 12f56d4，之后是这一步合入的树）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js` | 95 894 / 34 778 | 97 523 / 35 336 | +1 629 / +558（`attach()` 的 `web`、回答 `webAsk` 连同等 `attach()`/`detach()` 做完、`launch()` 的说明） |
| `lite.js` | 27 469 / 10 235 | 29 017 / 10 764 | +1 548 / +529（同上：精简 box 带着同一份 `BoxDisplay`，只为让 `box.display` 的调用报 `EOPNOTSUPP`，用不上这些） |
| `kernel.worker.js` | 470 671 / 160 691 | 470 752 / 160 723 | +81 / +32（`webAnswer` 的转发、`webAsk` 事件） |
| `display.js`（按需） | 108 851 / 37 835 | 115 009 / 39 816 | +6 158 / +1 981（栈里的网页窗口、Link 的地址与问答、截图的占位） |
| `screen.js`（按需） | 22 587 / 8 581 | 24 039 / 8 977 | +1 452 / +396（载入 `webwin.js`、焦点与离开的钩子、拿键盘前先让 iframe 失焦） |
| `shell.js`、`desktop.js`（按需） | 6 618 / 2 633、13 882 / 5 388 | 6 651 / 2 644、14 563 / 5 678 | +33 / +11、+681 / +290（框带 `data-window`；启动器列 Link、载入中、图标列的宽、再点切到已有窗口） |
| `webwin.js`（新，按需，第一个网页窗口时） | — | 3 066 / 1 551 | |
| `frame.js`、`agent.js`、`agent.desktop.js`、`process.worker.js` | | | 0（逐字节数相同） |

不用网页窗口的人：`h5box.js` 多约 0.6 KB gzip，一个新脚本也不载（浏览器步骤按请求的脚本名核对：只有 `screen.js`、`shell.js`）。

**用时**（`launch()` 到页面的第一个脚本：嵌入页里调 `launch()` 到页面发给顶层页面的第一条消息，两个时刻都在顶层页面里取）：工作站四轮
页面模式 Chromium 21–28、Firefox 32–39、WebKit 27–43 ms，frame 模式 18–28、27–35、25–40 ms；本机 Chromium（4 核）23、44 ms。

## 文件窗口

桌面与文件窗口是**同一个东西**：一个视图（`src/display/files/view.ts`）加一个文件层（`files/shell.ts`），桌面是它铺在壁纸上、显示 `~/Desktop` 的用法，
文件窗口是它带着导航栏、命令栏、侧栏的用法。同一个文件在两处是同一张图、同一个名字，做同一件事是同样的按法、键位与菜单；剪贴板、正在跑的
操作、拖动只有一份，所以在窗口里剪切能到桌面上粘贴，能在两边之间拖；盒里的程序改了哪个目录，显示着它的地方都立刻跟上。文件窗口是合成器里
又一种**页面自己的窗口**（[display.md](display.md)“窗口管理”，`kind: 'files'`）：与程序的窗口、网页窗口同一个栈、同样的框与任务栏按钮，内容是屏幕
文档里的 DOM，不是 iframe，没有新的浏览上下文。操作的习惯照 Windows 的资源管理器。

```ts
await box.display.attach(el, { desktop: { lang: 'zh-CN' } });
const id = await box.display.openFiles('/root/docs');            // 嵌入方开一个文件窗口；不给路径是家目录
(await box.display.windows()).find((w) => w.id === id);            // { kind: 'files', path: '/root/docs', title: 'docs', pid: 0, … }
```

| 怎样开 | 开在哪 |
| --- | --- |
| 桌面上双击“此电脑”（用户的主入口） | 新窗口，“此电脑”（见“此电脑与属性”）；家目录、文件系统、挂的存储都从这里进 |
| 桌面上双击“回收站” | 新窗口，回收站（见“回收站与撤销”） |
| 桌面上双击文件夹、位置图标，或“还有 N 项” | 新窗口，那个目录（最后一种是 `~/Desktop`） |
| 桌面空处右键“在文件资源管理器中打开”，文件夹右键“在新窗口中打开” | 新窗口 |
| `box.display.openFiles(path?)` | 新窗口，回窗口的 id。`''` 是“此电脑”。路径先按名字规范化（去掉 `.`、`..`、重复与末尾的斜杠：`/root/../etc/` 是 `/etc`）。没 `enable()` 是 `ENODEV`；没接着带桌面的页面（无头、Node、不带 `desktop` 的 `attach`、精简 box）`EOPNOTSUPP`；路径不是绝对路径或过 4096 个字符 `EINVAL`；没有 `ENOENT`、不是目录 `ENOTDIR`；页面自己的窗口（连网页窗口）过 16 个 `EAGAIN` |

`WindowInfo`：`kind: 'files'`，`path` 是它现在显示的目录（用户走到哪跟到哪；在“此电脑”时是 `''`），`title` 是那个目录显示的名字，`pid` 0、`appId` ''、没有 `app`，
`decorated`、`resizable` 是 true；起始 760 × 500 单位。`update()`、`close()`、最小化最大化全屏、框的拖动与缩放同网页窗口；`detach()` 时关掉。截图里
是一块占位色，单截它 `EOPNOTSUPP`。agent 的窗口清单照样列它（`File Explorer window`：说明是内置的文件资源管理器、显示着哪个目录、截图里是空白），agent 不能开它，`apps()`
里也没有它（agent 有自己的文件工具）。任务栏与启动器里没有开文件窗口的项（11-29 定，见“外壳的桌面模式”）；窗口里的侧栏、地址栏、
双击文件夹与“在新窗口中打开”是在窗口之间走，不另列。

### 窗口里有什么

| 处 | 内容 |
| --- | --- |
| 导航栏 | 后退、前进、向上、刷新；地址栏：最前是“此电脑”，然后路上每个目录一个按钮（点了去那里；目录的按钮也是拖放的落点），点空白处或 Ctrl+L、Alt+D、F4 变成可输入的路径（Enter 去；不以 `/` 开头的按当前目录算，`~` 是主文件夹，`.`、`..` 照名字化掉；是文件就去它所在的目录并选中它；打桌面语言里“此电脑”的名字（“此电脑”或“This PC”，不分大小写）去此电脑；没有这个路径（`ENOENT`、`ENOTDIR`）时说“找不到‘…’”，别的失败说原因，都留在原处、打的字回到框里并选中，好改；Esc 取消）；搜索框：只留名字里含这几个字的（当前目录，不分大小写），Ctrl+F、Ctrl+E 到它，Esc 清掉 |
| 命令栏 | 新建▾（文件夹、文本文档）、剪切、复制、粘贴、重命名、删除、排序▾（名称、修改日期、类型、大小；递增、递减）、查看▾（详细信息、图标、隐藏的项目）、上传、下载；用不了的变灰 |
| 侧栏 | 主文件夹、桌面、回收站；可以点的“此电脑”，它下面（缩进）是文件系统（`/`）与嵌入方挂的存储（`box.mount()` 的本地目录、卷、Blob 挂载）；所在的那个高亮；目录的项是拖放的落点（“此电脑”不是）。挂上、卸下当即增减。每项有右键菜单（打开、在新窗口中打开、属性；回收站是它自己的菜单加属性），Alt+Enter 是属性 |
| 列表 | 详细信息（名称、修改日期、类型、大小；点列头排序，再点反过来；文件夹总在前）或图标；状态栏：多少项、选了多少与它们的大小、两种排法的切换 |
| 窄的时候 | 不到 600 单位宽收起日期与类型两列，不到 430 再收起侧栏与搜索、带字的按钮只留图标；地址栏放不下时露出末尾 |

### 两处一样的动作

| 动作 | 怎样 |
| --- | --- |
| 选 | 单击；Ctrl+单击加减；Shift+单击一段；空白处拖出框（详细信息里行上名字以外的地方也算空白）；Ctrl+A；按字母到以它开头的下一个（0.8 秒内连打算一个开头） |
| 走 | 方向键、Home、End、PageUp、PageDown；Shift 加方向键选一段，Ctrl 加方向键只挪不选、Ctrl+空格加减 |
| 打开 | 双击（500 ms、5 像素内紧挨着的两次按下；中间按过键、拖过、在屏幕上别处点过的都不算）或 Enter：文件夹进去（桌面上是开窗口），启动器启动，文件按类型（下一节）；一次至多 8 个 |
| 改名 | F2、菜单、命令栏：原地一个输入框，先选中扩展名以外的部分；Enter 或点别处确定，Esc 取消（输入法组字时的这两个键归输入法：`isComposing` 或 keyCode 229——Safari 结束组字的那次 Enter 已不算组字——时不确定、不取消；与视图按键处同一个判断 `composing()`）；重名不改、说“已有同名的项”；启动器（显示的是程序的名字）与位置图标不能改。框（一个 `textarea`，两种排法共用）盖住名字、改名期间名字不显示：图标排法里与名字一样宽、照名字的规矩折行，往下长出行（盖在下面的图标上）；详细信息里从名字起、装得下整个名字，打字时变宽，至多到这一行的右边，再长才在框里滚；回车是确定不是换行，粘贴进来的换行成空格（11-29 试用反馈：框比名字窄、名字露在框外） |
| 新建 | Ctrl+Shift+N 或菜单：先以“新建文件夹”“新建文本文档.txt”（重名时加“(2)”）建出来，随即改名 |
| 删 | Delete、菜单、命令栏：与回收站同一个文件系统的进回收站，不问；别的先问（“确实要永久删除……吗？”加上为什么不经回收站，“此操作无法撤销”），Enter 是删、Esc 是不删。Shift+Delete（按着 Shift 点菜单、命令栏的“删除”）：永久删除，先问。拖到回收站的图标上同 Delete（按着 Shift 同 Shift+Delete）。见“回收站与撤销” |
| 撤销 | Ctrl+Z，空白处菜单的第一项“撤销 删除／重命名／移动”（没有可撤销的时是变灰的“撤销”）：桌面与所有文件窗口共用一个撤销栈 |
| 剪贴板 | Ctrl+C、Ctrl+X、Ctrl+V 与菜单、命令栏：外壳自己的一个剪贴板（不是系统的，也不是盒里程序的选区），桌面与所有文件窗口共用；剪切的变淡，**搬完之后**才出剪贴板（搬的过程中不会粘贴第二遍；失败或取消时没搬的仍是剪切状态，可以再粘贴），Esc 取消剪切；粘贴在同一个目录是副本“名 (2).扩展名” |
| 菜单 | 右键，或 Shift+F10、菜单键；项上：打开（有登记的程序时是“用‘某某’打开”）、在新窗口中打开（文件夹）、剪切、复制、重命名、删除、下载，最后是属性（Alt+Enter；位置只有打开、在新窗口中打开、属性）；空白处：撤销、查看与排序（窗口）、刷新、粘贴、新建文件夹、新建文本文档、上传文件、在新窗口中打开。键盘：上下、Home/End、Enter、右进子菜单、左或 Esc 退回 |
| 拖（外壳） | 按住图标或名字拖：拖的就是按住的那一项本身的样子（同样大小的图标加名字，0.75 透明；不带选中或悬停的底色与边，也不带键盘焦点的那一圈，同 Windows），跟在指针**底下**、按住哪一点就一直由哪一点带着走（同 Windows、macOS 的文件管理器）；详细信息的行只带图标与名字那一段。几项一起拖时是指针底下那一项，右上角一个个数的角标；落点提示写在它下面，不可放处显示禁止角标与 `no-drop` 光标（还在原源文件夹上方且不动时不显示禁止角标），可放到程序/记事本/启动器时为 `copy` 光标。拖影是外壳自己画的元素（不是浏览器原生拖放的 `setDragImage`），抄下那一项算好的样式（`getComputedStyle`）放进最上层、不接指针，所以页面、frame、各浏览器一样；拖影对读屏与键盘不存在（`aria-hidden`、`inert`，不带那一项的角色、Tab 停点与提示）；拖动中指针被别处拿走（`lostpointercapture`）或拖出它的窗口关了，拖动就此结束、什么也不做。可落到四类目标：① **视图与目录**（任一个视图的空白、文件夹、侧栏位置、地址栏按钮、桌面位置图标、回收站）：同一文件系统（`st_dev` 相同）是移动，不同是复制；按着 Ctrl 复制、Shift 移动；落点文件系统还没问到时不先下结论；不能拖进自己或自己里面，拖到原处什么也不做；桌面图标拖到桌面空白处是摆位置（见“桌面图标的位置”）；② **Wayland 程序窗口**（其非 `inert` 表面）：经合成器 `dnd.ts` 发送 `text/uri-list` 盒内真实路径（含文件夹，不复制也不挂载 Blob，`source_actions` 仅 COPY）；仅当程序接受才可放，放下后原文件不动；落到窗口框、被程序拒绝或按 Esc 什么也不做；③ **记事本窗口**：一次仅收一个不超过 1 MiB 的文本文件（目录、多项、超限、回收站里的项或非文本不可放），松手后在该记事本里打开；④ **程序启动器**（桌面程序图标、文件窗口快捷方式、启动器菜单项）：按该应用 `Exec` 的 `%f`/`%F`/`%u`/`%U` 经 `launch({ files })` 打开（忽略 `MimeType`；无文件参数、回收站里的项或 `%f`/`%u` 拖入多项则不可放，也不退回落到桌面）。拖着停在**任务栏窗口按钮**上约 500 ms 将该窗口提到最前（最小化的先还原），停在**启动器按钮**上约 500 ms 展开启动器菜单（拖动结束后自动收起）。拖动的主要逻辑放在按需脚本 `desktop.files.js` 中，`desktop.ts`、`files/view.ts` 与 `files/shell.ts` 里有少量接线改动落在首屏包 `desktop.js` 内（仍低于 28 000 字节 gzip 上限） |
| 从系统拖入 | 文件与文件夹落在同样的落点上，进那个目录（见“从系统拖入”） |
| 上传、下载 | 上传是浏览器的文件对话框；下载把选中的文件交给浏览器（`<a download>`，文件夹不能下载） |
| F5 | 重读这个目录 |

文件窗口多的键：Alt+← 后退，Alt+→ 前进，Alt+↑ 向上，Backspace 后退（刚开的窗口没有可退的，就是向上），Ctrl+H 显示隐藏的项目（名字以点开头的）。

**不丢数据的几条规矩**（引擎 `files/ops.ts`；11-28 评审查出的四处都在这里）：

- **撞名从不覆盖，名字被没被占由盒子在创建的那一刻说**：复制与上传是排他创建，移动与改名是“目标已在就失败”的 rename（`RENAME_NOREPLACE`），新建
  文件夹是 mkdir——`EEXIST` 就换成“名 (2).扩展名”（文件夹是“名 (2)”）再试，至多试 100 个；改名遇到 `EEXIST` 不换名，说“已有同名的项”。目录的
  列表只用来猜第一个该试的名字：列表至多 1 万项、也可能过时，不靠它判断。顶层的文件夹换了名字，里面的跟着进新名字的文件夹。
- **整棵树都走到**：复制、跨文件系统的移动先把目录树列全（一页 1 万项，接着上一页最后一个名字往后要），再逐项做。内核说不出的项（如完整
  路径到了 4096）照样在列表里、带着 `error`（详细信息的类型一栏写它），页数不因它少；计划遇到它就以那个 errno 失败、说出它的路径（中途没了的
  `ENOENT` 跳过）。
- **跨文件系统的移动按项来**：一个源的每一项都复制成功了才删它；中途失败或取消的那个源原样留着，排在它后面的不动，它前面已经搬完的照常。
  删的只是计划里列到、复制成功的那些，由深到浅：文件要与开始复制时的类型、大小、inode 号、内容的改动次数一样（内核在同一步里核对再删，不一样 `ESTALE`；
  不比修改时间：目录句柄挂载上盒里刚写的文件，写回之后时间由盒里的钟换成存储给的，内容没变），
  目录用不递归的 rmdir（期间有人往里放了东西就 `ENOTEMPTY`）；留下的让任务失败，消息里列出留在原处的项（至多三个，再多写个数）。认不出
  重叠的两个挂载之间把目录“移进自己”时，靠这一条不丢东西：复制过去的在源里面，源的目录删不空，任务失败。
- **源删不掉的移动在开始前就看出来**：源所在的目录改不了（只读文件系统、只读挂载、要先授予的挂载）时只复制不去删，任务照常完成，桌面提示
  “‘某某’在只读的位置，移不走：已复制过来，原处的还在”。同一个只读文件系统之内的移动整个拒绝（`EROFS`，什么也没做）。
- **不进自己按目录是谁比**：内核从目的地（链接跟完）逐级往上，按设备号与 inode 号看有没有源（`within`），经链接绕回来、经同一目录的另一个挂载
  （挂两处，或它与它里面的目录各挂一处）都进不了自己或自己的子目录（`EINVAL`）；这样“移到它本来就在的目录”也什么也不做。指向目录的符号
  链接本身照链接复制、移动。认不出重叠的挂载（[local-dir.md](local-dir.md)“同一个目录挂在两处”的余项）各有各的号，这里也认不出，靠下一条兜底。
- **挂着东西的树整个不动**：挂载跟着它所在的目录走（内核按被盖住的那个目录记挂载），挂进来的是用户在别处的东西。所以一个文件夹自己是挂载点、
  或它里面任何一级挂着东西时：删（永久删除、清空回收站）在动手之前查，有就 `EBUSY`、一样也不删（查法不读树：照挂载表把每个挂载点按
它的路径找一遍，路径经过要删的那一项就是在它里面；挂载点的路径已过时——它上面的目录被盒里的程序改过名——时才退回读整棵树）；进回收站的 rename 带 `whole`，在内核的
  同一步里查，有就不进（也不改走永久删除）；跨文件系统的移动在计划时（复制之前）看到列表里的 `mount` 就失败、什么也不复制。三处都说“‘work’里面有
  挂进来的位置（data），删不了（移不走）；先卸下它”。同一文件系统里的改名与移动、复制照旧（与 Linux 一样，挂载跟着走、复制进挂载里的内容）。

**操作与进度**：复制、移动、删除（进回收站、永久删除、清空回收站）、还原、上传、下载各是一个任务，跑过 400 ms 的在右下角出一张卡片（几个到哪里、现在第几个、进度条、取消）；做完的 1.6 秒后
自己收起。失败的卡片说没做成什么与原因——多项的操作写“已完成 n 项，m 项没有做”；在一个文件夹中途失败或取消的，写“‘某某’原样留在原处；<目的地的那个文件夹>
里是没做完的一份（已复制 n 项）”（那一份留着不删）；只读或要先授予写入的位置（`EROFS`、`EACCES`、`EPERM`）说“这个位置
是只读的，或者要先授予写入”，文件夹进它自己说“目标文件夹是源文件夹的子文件夹”，别的原样给内核的话——显示 8 秒后收起；任务栏时钟旁一个带
个数的按钮（从第一次失败起就在，数的是所有还留着的失败，摆着的与收起的都算），点它把收起的重新摆出来（再点收回），每张卡的 × 是丢掉；至多留 20 条。右下角同时最多四张卡（最新的）。取消落在两个文件之间；大文件
（复制每 8 MiB 一段、上传下载每 1 MiB 一块）在两段之间，进度条随之走，取消或某段失败时删掉写了一半的那个文件（第一段里失败的由内核在报错之前删掉自己刚建的那个，
重试时还是原来的名字）；已经做完的留着。复制由页面一侧
走目录树、逐个文件（大文件逐段）调内核，文件的内容不过页面。桌面自己的提示（启动失败、移不走、目录不在了）与任务卡同一个样子、同在这一列；没做成的提示（如撤销时“原处的已经不是那一项：撤销不了”）有外壳自己的话时先说它，内核的原话（带着路径，几项里哪一项没做成靠它认）在下面另起一行小字，两段之间有换行，读屏与测试读到的不粘连；英文的个数分单复数（“1 item”）；提示与失败卡片的字折行显示全（只有进行中的卡片标题截成一行）；卡片里的长路径（至多 4096）取头尾、中间“…”，一条路径至多
72 字、整句至多 240 字（`clipPaths`）。

### 回收站与撤销

**位置**照 freedesktop 的 Trash 规范 1.0 里的家目录回收站：`~/.local/share/Trash/files` 放东西，`info/<名>.trashinfo` 记它（`[Trash Info]`、
`Path=` 各级名字百分号转义的绝对路径、`DeletionDate=` 页面的本地时间），盒里按规范做的工具认得它（`files/trash.ts` 写，`files/trashinfo.ts` 读）。第一次有东西
进回收站时才建（`Trash`、`files`、`info` 都是 0700，上面缺的级 0755）；还没有它时算空的，桌面的图标与窗口都不为它建目录。不做各挂载自己的
`.Trash-$uid`，不做 `directorysizes`。名字：`files` 与 `info` 里同名，用原来的名字，两处有一处被占就换“名 (2).扩展名”（文件夹“名 (2)”）；
一个名字过 239 字节的按整个字符截短（保留扩展名），给“ (100)”与 `.trashinfo` 留够地方，info 的名字不过 255 字节。

**什么进回收站**：一项能进，当且仅当它（不跟链接）与回收站目录在同一个文件系统（`st_dev` 相同；回收站还没有时按它将建在的、最近的已有上级），
于是进回收站总是一次不覆盖的 rename：不复制、不占新空间。先排他写它的 info，再把它 rename 进 `files`；rename 失败（`EXDEV` 之类）就删掉那个 info、
任务失败并说原因，它原样留在原处——判断说能进的，绝不改成永久删除。下面这些先问、永久删除，问的话里写明原因：在别的文件系统上（挂进来的本地目录、
卷、OPFS……：“这个位置不经回收站”）；含着回收站（如 `~/.local`）；在回收站里（回收站窗口里的项，或照真实路径进去的）；回收站建不出来（只读、
没空间，或 `Trash`、`files`、`info` 已在却不是目录、改不了：“回收站建不出来（ENOTDIR）”）；按着 Shift。一次选的里面两种都有时先问一次（说的是要永久删除的那些）：取消就什么都不动，确定了
能进的进回收站、其余的永久删除。文件夹里面挂着东西的不进（见“不丢数据的几条规矩”）；要永久删除的里面有这样的，问之前就照挂载表查出来
（文件调用 `unmounted`，与删除、rename `whole` 用的是内核同一个 `unmounted()`），直接说“‘work’里面有挂进来的位置（data），删不了；先卸下它。”，一项都不动、不问。

| 动作 | 怎样 |
| --- | --- |
| 开 | 桌面的“回收站”（双击、Enter、右键“打开”）、侧栏的“回收站”、`openFiles('/root/.local/share/Trash/files')`（要盒里的绝对路径，`~` 不认；还没有这个目录也开）。窗口的 `WindowInfo.path` 是这个真实路径、`title` 是“回收站”；地址栏只有“回收站”一节，“向上”变灰 |
| 列 | 名称（原来的名字）、原位置、删除日期、类型、大小；默认按删除日期、新的在前，点列头排序；搜索框、框选、键盘照旧。空的写“回收站是空的。” |
| 命令栏 | 还原、删除（永久，先问）、清空回收站、剪切、排序、查看；项上的菜单：还原、剪切、删除；空白处：撤销、查看、排序、刷新、清空回收站 |
| 还原 | 回到 `Path` 写的原处，不覆盖的 rename；上级没了就重建；原处已有同名的换“名 (2)”，做完说“‘某某’的原处已有同名的项：还原成了‘某某 (2)’”；然后删 info（中途断了只会多出一个 info，过一分钟后列回收站时清掉）。原位置未知的不能还原，
只能删除或剪切出去；选中的里面有它们时还原其余的，并说“有 n 项的原位置未知，没有还原”。原位置未知：`info` 里没有它；或 `Path` 不是规整的绝对路径
（相对、含 `.`、`..`、连着或结尾的斜杠，即与 `plainPath` 不同）、某一级解出斜杠或 NUL、不是合法 UTF-8、指到回收站里面；或 info 不是普通文件 |
| 剪切出去 | 剪切后粘贴到别处、或从回收站拖到别处：移到新位置（不回原处），用原来的名字；它的 info 在它搬走的当时就删（不留着，免得之后同名的东西挂上它）。复制、打开、进入、改名都没有；回收站里不能粘贴、新建、上传 |
| 清空 | 先把名字列全（分页；哪一页列不出来就整个不做，说“没能清空回收站：列不全它里面的项”，什么也不删），再问（“确实要永久删除回收站里的 N 个项目吗？”）；确定后只删这 N 项（确认之后才进来的不动）：一个带进度、能取消的
任务，每项先删它、再删它的 info，期间已经不在的跳过（它的 info 也不动）；失败照现有的卡片说 |
| 图标 | 桌面最前的系统图标，空、有东西两张图，随 `files` 的内容实时变；右键：打开、清空回收站（空时变灰）；不能改名、不能删、不能拖进别处（只能在桌面上挪格子）；是拖放的落点（侧栏的那一项也是），拖到上面时指针旁写“移到 回收站”，按着 Shift 写“永久删除”。从系统拖进来的文件不收。回收站窗口在任务栏上
的按钮用回收站的图（空或有东西），命令栏每个按钮都有图（窗口窄时只剩图；“清空回收站”是扫帚，与“删除”的垃圾桶分得开）；放进回收站的任务卡片写“正在将 N 个项目移到回收站”（失败是“没能移到回收站”），
与永久删除的“正在删除”分开；只有一项时问“这 1 个项目”、说“它在回收站里” |

**撤销**（`Ops.undos`，与剪贴板同一层：桌面与所有文件窗口共用）：至多 20 步，一步是用户的一次动作（可以含多项）。只管三种：进回收站（撤销是按原名
还原）、改名（改回去）、移动（剪切粘贴、拖动；搬回原来的目录、原来的名字，跨文件系统的照“跨文件系统的移动”一样复制再删）。永久删除、复制、上传、新建、
还原、从回收站剪切出去都不进栈。撤销自己也不覆盖、不换名；一步里能做多少做多少：已经不在的、原处被占的、已不是那一项的跳过，其余照做，卡片写做成了几项，
并列出没做成的名字与各自的原因（至多三个与个数，如“‘a.txt’（已经不在了）”）；一项都做不了也是这样说，那一步都出栈。还原（回收站窗口里的）同样。
清空回收站或在里面永久删除之后，只放进了这些项的“删除”步从栈里去掉。撤销认的是那一项，不是路径：入栈时记下它现在的类型、设备号、inode 号（进回收站的是列目录时
给的那一项，放入的 rename 带 `expect` 核对，不再逐项 `stat`，对不上就不动它、卡片说“它在列出之后被换成了另一项，没有动它”；跨文件系统移动的是复制出来的新项），撤销时 rename 带 `expect`，由内核在改名的同一步核对，对不上（那里换成了别的同名项）就 `ESTALE`、
不动它，说“原处的已经不是那一项：撤销不了”。撤销排队串行：按几次撤几步，一步做完才做下一步；会成为一步的操作（进回收站、移动、改名）还在跑时，等它结束再撤它
（它做完才入栈，否则撤的会是更早的一步）；按下 Delete 之后立即（同一轮事件里）撤销也一样：删除从按下起就算“会成为一步”的（`Ops.pending()`），
分流、建回收站、问的这段也等；复制、上传、下载不等。几步都还在跑（都在等脚本）时，入栈的次序是按下的次序（`Ops.order()`），不是做完的次序，
连按两次 Ctrl+Z 各撤一步、后按的先撤。确认框开着时按键都是它的，Ctrl+Z 不排队、事后也不撤。没有重做。

**系统图标**（`SystemIcon`，`files/model.ts`）：名字、图、打开、菜单、是不是落点；文件层 `system()` 给出全部（“此电脑”、回收站；桌面画在最前、窗口的侧栏列出，
菜单最后由视图加“属性”），变了经 `onPlaces` 说一声。

**查挂载的代价**（Node，本机 4 核）：内存文件系统上 10 万项（100 个目录各 999 个文件）的树，进回收站的 rename 带 `whole`：读树的查法
多 13–36 ms，照挂载表查约 0.1 ms，与树的大小无关、只随挂载个数。目录句柄的挂载上一个 250 个子目录、没读过的树：读树的查法每个没读过的目录
一次 Restart，超过 64 次就 `EIO`（“the storage keeps changing”），250、500、1000、2000 个子目录都做不成；照挂载表查 0.0–0.2 ms、0 次 Restart。

**数字**（本机 Chromium 158，4 核）：1000 个文件一次进回收站，从按下 Delete 到全进去页面模式约 0.2 秒、frame 约 0.15–0.33 秒（页面一侧逐项做，
每项两个调用：写 info、rename），所以没给内核加成批的调用。

**撤销核对的上限**：本地目录、OPFS 这类挂载（`extfs`）的 inode 号是盒子在一次会话里给每个它认识的文件的（`allocIno()`，同一目录挂两处时
按路径给，`dir-overlap.ts`）：同一个文件在会话里稳定；在盒里删掉再建的同名文件拿新号（实测 3 → 5），撤销认得出；但在盒子外面（用户的磁盘上）删掉再
建的同名文件，盒子看到的还是那个名字下的那个节点，号不变（实测 4 → 4），撤销认不出“换成了同名的另一项”，会把它搬回去（仍不覆盖）。

**孤儿 info**：列回收站时，`files` 里没有对应项的 info 只在它的修改时间早于一分钟时才删（只 unlink 普通文件，不是普通文件的不动、也不显示）：
别的页面、盒里的工具正在放入的（已写 info、还没 rename）不会被当成孤儿；页面自己正在放的名字也认得。`info` 不是目录时当作没有 info，列表照样出来。

### 此电脑与属性

**此电脑**是桌面的第一个系统图标（回收站在它后面）：自己的图（`icons.ts` 的 `COMPUTER`），不能改名、删、拖进别处（只能在桌面上挪格子），也不是拖放的落点；双击、Enter、
右键“打开”开一个文件窗口到“此电脑”这个位置，任务栏按钮用它的图。它不是目录：`openFiles('')`，`WindowInfo.path` 是 `''`，标题是“此电脑”，
agent 的窗口清单说它显示的是“This PC, an overview of the box's storage”。到它的路：地址栏的第一节、侧栏可点的那一项、从 `/` 再“向上”（Alt+↑、
Backspace 在没有可退的时候）；在它这里“向上”变灰，地址栏只有它一节。

| 处 | 内容 |
| --- | --- |
| 两组 | “文件夹”：主文件夹、桌面；“位置”：文件系统（`/`）与每个挂载（嵌入方 `box.mount()` 的；主文件夹自己挂在卷上时也列它，名字是“主文件夹”，侧栏与桌面不多它；同名的写全路径，嵌入方可改名、不列，见下文“位置”）。组名在格子上方，读屏器听到的仍是一个 listbox 的各个 option |
| 图标排法（默认） | 每格一块砖：图标、名字、种类一行（“只读”“要先授予写入”的标记在前，截短也看得到，再是存储种类）、容量条（`role="meter"`，过 90% 变红）、“可用 X，共 Y”（OPFS 加“整个网站共用”）；只读的不画条，给的只读文件写“大小 X”；内存里的没设上限（`limits.fsBytes`、tmpfs `size=`、卷的 `size`）不画条，只写“已用 X”；存储说不出的不画条、不写数；文件夹只有“文件夹”一行；悬停提示整格写全 |
| 详细信息 | 名称、种类、可用空间、总大小（文件夹与说不出总量的空着；只读的不写可用空间，同格子上不写“可用”，Blob 的总大小就是它的大小）；点列头排序（组内排，组的先后不变）；两种排法各记各的（目录的与此电脑的） |
| 搜索 | 照名字筛 |
| 命令栏 | 属性、排序、查看；没有新建、剪切、复制、粘贴、改名、删除、上传、下载，Ctrl+V、Ctrl+Shift+N 在这里什么也不做；空白处菜单：撤销、查看、排序、刷新 |
| 格子 | 双击、Enter 进去（同一个窗口），右键：打开、在新窗口中打开、属性；格子是拖放的落点（与侧栏的同一个目录同一条规矩、同一份实现：移动或复制进去，只读的放下后报 `EROFS`）；空白处不是落点（从系统拖来时光标是不可放） |
| 实时 | 挂上、卸下当即增减（`places` 的通知）；容量在窗口看得见时（没最小化、页面可见）至多每 5 秒重取一次，看不见时一个定时器都不留（`props.ts` 的 `Every`），F5 当场重取 |

**种类与容量**来自内核的 `places`（`kernel/display.ts` 的 `space()`）：多了 `/`（`kind: 'root'`），主文件夹是挂载时它也作为 `kind: 'mount'` 再出现一次；
每项带 `storage`、`used`（已用）与 `total`、`free`（字节，存储说不出就不带）。种类按挂载的文件系统类型认；容量内存与卷照 `statfs`，只在设了上限时给
总量（`MemFs.sized()`，没设时 `statfs` 报的 4 GiB 是名义上的，不当真）；外部存储照驱动当场问到的（`ExtFs.room()`，到字节，不按块取整；正在问时等那一次）：

| 挂的是什么 | `storage` | 默认的说法（`DesktopStrings`） | 容量 |
| --- | --- | --- | --- |
| 盒子自己的文件系统（`/`）、别的内存文件系统 | `memory` | 内存：刷新页面后不保留 | 设了 `limits.fsBytes`（或 tmpfs `size=`）：总量与还能写进内存的；没设：只有已用 |
| 卷（`type: 'volume'`） | `volume` | 持久卷：刷新页面后保留 | 给了 `size`：它与已用；没给：只有已用 |
| OPFS（`type: 'opfs'`） | `opfs` | 浏览器存储（OPFS）：刷新页面后保留 | `navigator.storage.estimate()`：整个源的配额与已用（不止这个挂载） |
| 目录句柄（`type: 'directory'`）、Node 的宿主目录 | `local` | 本地文件夹：在你的电脑上 | 目录句柄说不出（不画条）；宿主目录照宿主的 `statfs` |
| Blob（`type: 'files'`） | `files` | 只读的文件 | 文件的总字节，可用 0（界面只写“大小 X”） |

“保留不保留”只按种类说默认的情形：靠快照保存整个系统、或把 `/root` 换成卷的嵌入方用 `strings` 改这几句（默认的说法在 `windowWords` 的
`storage`，随 `desktop.files.js` 按需载入；`strings` 里给了的取代它）。主文件夹在卷上时，“文件夹”一组里它那格不变，“位置”一组多一格“主文件夹”写种类与容量。

#### 位置：哪些挂载、叫什么、怎样改名与不列

| 规则 | 内容 |
| --- | --- |
| 哪些 | 内核 `places()`（`kernel/display.ts`）按挂载表的次序列：外部存储（`ExtFs`：OPFS、目录句柄、宿主目录、Blob，只读的也列，标“只读”）与卷；不列 `/` 本身、拖入用的挂载（`DROP_DIR`）、盒里程序挂的内存文件系统（tmpfs 等）。主文件夹是卷时它也列（此电脑“位置”一组里的“主文件夹”，桌面与侧栏不多它）；挂在 `~/Desktop` 本身的不列（就是桌面） |
| 每个只列一次 | 同一个存储只在它最先挂上的那处列；盒里程序的绑定挂载（`mount --bind`）不论绑的是整个挂载还是其中一个目录，都不成为位置（同一个东西不列两次，盒里的程序也不能借此在桌面上添图标）。嵌入方不能把同一个卷、同一个 OPFS 目录挂两次（`EBUSY`）；同一个目录句柄挂在两处是两个挂载，各列一次 |
| 名字 | 挂载点的最后一段；两个以上同名（`/a/data` 与 `/b/data`、`/mnt/data` 与 `/mnt/data/data`）时这几个各显示完整路径，其余照旧；桌面、此电脑、侧栏同一个名字。取名在内核一侧（`kernel/display.ts` 的 `placeNames()`），首屏的 `desktop.js` 只把选项经 `places` 调用转交、做校验 |
| 次序 | 桌面上在系统图标之后、文件夹之前，此电脑与侧栏在“文件系统”之后，都按挂载的先后（按名字以外的列排时照那一列） |
| 嵌入方改名、不列 | `attach(el, { desktop: { places: { '/mnt/data': '资料', '/mnt/cache': false } } })`：键是挂载点，值是显示的名字或 `false`（不在桌面、此电脑、侧栏列出；它仍是目录，照路径、`openFiles()` 进得去）。只管挂载（不管主文件夹、桌面、`/` 这几格；主文件夹所在的卷那一格可以），挂载点上暂时没有挂载的键不起作用；主文件夹所在的卷默认用外壳的叫法“主文件夹”，给了名字用给的；给了名字的不再按同名改成路径（两个给成同名由嵌入方负责）。不是对象、值不是非空字符串或 `false` 是 `EINVAL`。默认（不给）同以前 |
| 安全 | 名字与是否列出只由嵌入方给（`DesktopOptions` 是盒外的数据，frame 模式经 postMessage；页面的 `places` 调用带着它进内核，内核不从盒里的任何输入取它，并再查一遍：不是非空字符串或 `false` 的值不用）；盒里的程序改不了它，也不能借它改别的位置：它能做的仍只是盒里本来就能做的卸下、移动挂载（`mount --move` 到一个给了名字的路径，就以那个名字出现——与卸下一样，嵌入方的挂载本来就由盒里的 root 摆布） |

没选的做法：`box.mount()` 的选项（名字要进内核、存进挂载表，显示的事落到存储一层，且主文件夹那样启动前挂的卷要另想办法）；
`DesktopStrings`（那是按键的文字表，不是按路径的）；盒里的文件（如 `~/.config` 里一个清单，盒里的程序就能改，越过边界）；
自动给同名的加上一层上级目录（`a/data`）：同名的上级也同名时还得再加，规则不如“同名就写全路径”一句话说得清。
测试：单元 `tests/unit/shell-files.test.ts`“the places' names”；集成 `tests/integration/shell-files.test.ts`“each of the embedder's mounts once”
（盒里程序绑定挂载整个挂载、其中一个目录、只读的那个；调用带来的改名与不列）；端到端 `tests/e2e/steps/99-display-shell-places.mjs`（页面与 frame：同名的卷、嵌套同名、
改名、不列后照路径仍打得开、选项不对 `EINVAL`），三处都先对着旧代码败过。

**属性**：右键菜单的最后一项“属性”，键位 Alt+Enter（视图、侧栏的项上），“此电脑”的命令栏也有。一个浮在最上面的框（与预览框同一个样子：Esc、关闭按钮、
点旁边收起，键盘回到原处——点旁边那一下不抢键盘，回到打开它的那一项），模态：`aria-modal="true"`，Tab／Shift+Tab 只在框里转，不到后面的窗口、
frame 里不离开 iframe（`window.ts` 的 `round()`，问话框、选择框用的是同一份）；一次一个：再开一个前一个就关。只读：这里不改名、不改权限。

| 对什么 | 写什么 |
| --- | --- |
| 文件 | 类型、位置（所在的目录）、大小（“1.2 KB（1,234 字节）”）、修改时间、权限（`rw-r--r-- (0644)`，setuid/setgid/sticky 照 `ls`） |
| 符号链接 | 同上（链接自己的；指向文件夹的类型也写“链接”），外加“指向”（原样的目标）与“目标”（文件、文件夹、其他、不存在） |
| 文件夹（含主文件夹、桌面） | 同上，外加“包含：N 个文件，M 个文件夹”与总大小：边读边显示（“正在计算…”），一页一万项接着往后要；不进挂进来的位置（数作一个文件夹）、不跟链接（链接按它自己的大小算作文件）；读不到的目录与项另起一行“有 n 项读不到”；框关了就停（不再发调用） |
| 多选 | “N 个项目的属性”：项目数、位置（“都在‘某某’”或“在不同的位置”）、总大小与包含（同样边算边显示）；此电脑里的几格：项目数与“都在‘此电脑’”，不写大小 |
| 位置（此电脑的格、侧栏的挂载与文件系统、桌面上的位置图标） | 种类（同上那一行）、挂在哪、容量（与砖块同一种写法：条与“可用 X，共 Y”、“已用 X”或“大小 X”，打开时重取一次；说不出写“存储没有说”） |
| 回收站里的项 | 原位置、删除日期，其余同文件 |
| 回收站的图标 | 类型“系统位置”、里面的项数（分页数全） |
| 此电脑的图标 | 类型“系统位置”、“N 个文件夹，M 个位置” |

**内部**：“此电脑”与回收站用同一套机制。系统图标都是 `SystemIcon`（`shell.ts` 造“此电脑”的，`trash.ts` 造回收站的），`system()` 给桌面与侧栏；
菜单的“属性”由视图统一加在最后。“不是真实目录的位置”在窗口里各是一个标志（`bin`、`pc`）：换列（`PC_COLUMNS`）、换命令、换读法
（回收站读 `readBin()`，此电脑读 `places()`）、地址栏一节；视图那边 `host.dir()` 是 `BIN` 或 `COMPUTER` 时不新建、不粘贴、不上传，`COMPUTER` 不设落点。
视图只给一个钩子 `ViewHost.plan`（宿主自己排、自己画每一格，视图照它放、画组名）；砖块与分组的排法在 `window.ts`，属性、数目录、权限与容量的写法、
容量条（`meter()`）在 `files/props.ts`，都随 `desktop.files.js` 按需载入。属性框与预览框共用 `window.ts` 的 `overlay()`（遮罩、标题栏、Esc、点旁边、焦点还原、`aria-modal` 与 Tab 转圈）。
此电脑的排序与目录的同一个 `order()`：`sorted()` 只在按名字顺排时让位置保持给出的次序，按别的列或倒排时位置之间也照它排。

**安全**：没有新的调用；`places` 多给了种类、已用与容量（OPFS 的是整个源的配额估计）。Firefox、WebKit 的 frame 模式下够得着 frame 文档的盒里页面
因此多知道这几个数，但没有多给：同样的数盒里的程序经 `statfs` 就拿得到（`ExtFs.statfs()` 报的就是驱动问到的），配额估计是 frame 自己那个源的，
与 frame 同源的页面自己调 `navigator.storage.estimate()` 也拿得到；挂载的种类 `/proc/mounts` 本来就列着。数目录与属性只读，不写任何东西。

**测试**：单元 `shell-files.test.ts`（数目录：分页、不进挂载、不跟链接、读不到的计数、看时已不在的项不算、关了就不再读；权限写法；容量的几种写法：
条、整个网站共用、已用、大小、只读不画条；标记在前与嵌入方的说法；5 秒的定时器在看不见时不留、回来时不早于 5 秒）、`extfs.test.ts`（`room()` 等正在进行的那次）；
集成 `shell-files.test.ts`（各种存储的种类与容量：内存没设上限只有已用、有 `size` 与没有的卷、目录句柄、Blob、主文件夹在卷上）；`display.test.ts`
（`openFiles('')`、页面报 `''`）；`agent-desktop.test.ts`（清单里的那一句）；浏览器 `99-display-shell-files.mjs` 的“This PC … and properties”（页面与 frame）：
图标的次序与不能改名删拖、窗口的两组与种类容量（标记在前、悬停全文、OPFS 共用、Blob 只写大小不画条）、这里按键不新建不粘贴不改名不删（剪贴板上是真文件；
断言没有卡片、提示、`/` 下不多东西）、空白处不亮落点而格子亮、多选几格的属性、挂上卸下、详细信息（文件夹空着）与搜索、键盘进出、文件链接（含指向文件夹的）
文件夹多选位置回收站的属性、最小化时不重取（时钟停住，只随测试走）、主文件夹在卷上时多一格；回收站一步里撤销失败的提示下面另起一行给原话；属性框模态（来回 Tab 键盘不离框、frame 里不离开 iframe，
点旁边关掉后键盘回到那个文件）、详细信息里只读位置的可用空间空着（都先看过对着旧代码败）。地址栏（“the commands of a file window”一步）：找不到的说法、
打的字留在框里选中；改名一步里中文打“此电脑”、英文打“THIS pc”都到此电脑；改名框组字中的 Enter、Esc 与 keyCode 229 的 Enter 不关框（Chromium 用 CDP 的
`Input.imeSetComposition` 造组字，别的浏览器派发带 `isComposing` 的按键）。

**数字**（本机 Chromium，4 核）：十万个文件（100 个目录各 1000）的文件夹属性约 0.25 秒数完，边数边显示，帧不过 17 ms；框关了之后不再发列目录的调用。
体积（`gzip -9`，字节；之前是此电脑之前的 4062035，之后是复核修完、合并记事本之前的树；合并后的见“记事本”的数字）：`desktop.js` 31 216 → 32 009，`desktop.files.js` 11 074 → 15 754（砖块的排法、
存储的默认说法、属性、数目录都在按需的这一边；首屏多的是“此电脑”的图标、系统图标与属性的接线、英文单复数）。

**以后可加的**：卷与 OPFS 的“清理”入口、按挂载的回收站占用、主文件夹在卷上时把它也列进“位置”、属性里改权限与改名。

### 按类型打开

文件是什么看扩展名（`files/open.ts` 的表，给出类型与 MIME 类型）。双击或 Enter：

1. `.desktop` 且登记成了程序（`~/Desktop` 的启动器、applications 目录里的条目）：启动它，显示的也是程序的名字与图标。
2. 有登记的程序的 `MimeType` 含这个类型：`launch(id, { files: [路径] })`，用 `apps()` 次序里的第一个（`Application`，`NoDisplay` 的也算，`~/Desktop` 里的启动器
   不算）；它的 `Exec` 里的 `%f`、`%F`、`%u`、`%U` 得到盒里的路径。例：条目写 `MimeType=application/vnd.openxmlformats-officedocument.wordprocessingml.document;`
   就接 `.docx`。右键菜单的第一项这时是“用‘某某’打开”。
3. 没有程序：文本（文本、代码、CSV 等，及名字说不出类型而内容是 UTF-8 的）进外壳自己的记事本（见“记事本”；右键菜单第一项是“用记事本打开”）；
   外壳可预览的图片（PNG、JPEG、GIF、WebP、SVG、BMP、ICO、AVIF；这些不进“图像编辑”的 `MimeType`，双击仍走外壳预览，右键菜单也不列“图像编辑”；专业位图与 RAW 如 PSD/PSB/TIFF/TGA/EXR/QOI/PNM/ORA/KRA/PDN/HDR/DNG 等及 `.pcraft` 经 `files/open.ts` 映射至“图像编辑”）与超过 1 MiB 的文本由外壳自己预览——一个浮在最上面的框，随内容定大小，Esc、点
   旁边、关闭按钮收起，可以下载。没开过文件窗口也能预览（窗口模块连同它的样式这时载入）。
   - 图片用 `createImageBitmap` 画进 canvas（frame 的 CSP 不放行 `blob:` 的图）。先读文件开头得到宽高（PNG、GIF、BMP、WebP、JPEG、AVIF），按显示的大小
     解码（比屏幕大的在解码时就缩小）；超过 5000 万像素或文件超过 64 MiB（符号链接按它指向的文件算）的不读不解码，只说“这张图片太大”，标题栏照旧能下载。JPEG 的帧头在
     开头 256 KiB 之后（大的元数据、色彩配置在前）时一段一段往后找（每段读 9 字节，至多 4096 段）。文件头说不出宽高的（别的格式、找不到帧头）
     只有 64 MiB 这一道限；GIF 的第一帧比它写的逻辑屏幕大时按逻辑屏幕算（浏览器怎么解没有核对）。SVG（至多 2 MiB）作为
     `data:` 地址的 `<img>`（不跑脚本、不取外部资源）。
   - 文本（只剩超过 1 MiB 的，写明“文件太大，只能查看开头 256 KB”）只读开头 256 KiB，当文本放（`textContent`），按内容认：有 UTF-16 的 BOM 照它解；是 UTF-8 就是 UTF-8；不是 UTF-8 的按桌面语言用 GB18030（中文）
     或 Windows-1252 显示；有 NUL 的不是文本——名字叫 `.txt` 也改为下载。没有扩展名的只认 UTF-8、没有 NUL 的。
4. 别的：下载。

### 从系统拖入

系统里的文件、文件夹拖到屏幕上，落在谁身上谁收（`page-drop.ts`；[display.md](display.md)“拖放”的落点表）：程序的窗口照旧走 Wayland 的拖放；外壳
自己的视图不经合成器，由文件层直接写进目录——窗口的空白处是它显示的目录，文件夹、侧栏的位置、地址栏的按钮是它们各自的目录，桌面空白处是
`~/Desktop`，桌面上的文件夹与位置图标是它们自己。`dropEffect` 在 `dragover` 里当场定（有落点 copy，没有 none）；文件夹连同里面的一切（空目录也在）；
进度、撞名、取消、失败同上。拖着停在任务栏窗口按钮上约 500 ms 会把对应窗口提到最前（最小化的先还原），方便放进被挡住的程序。窗口的栏、任务栏、菜单上本身不收放下。`attach` 的 `drop: false` 时桌面与文件窗口也都不收。文字拖到它们上不收。
不为此启动任何程序，也不经 `/run/user/0/drop` 的只读挂载（那是给程序的）。

### 实时

外壳把正在显示的目录告诉显示（至多 32 个），内核用 inotify 看着：增、删、改名、内容或属性变了，静下来 100 ms 后（一直不停时至多 1 秒）说一声，
视图重读那个目录；一个目录不论几处显示只读一份（桌面与开在 `~/Desktop` 的窗口是同一份）。选中的、键盘所在的那一项只要还在就留着。路径上各级
上级目录也看着（名字的增删改名）：上级被改名、删掉、换成链接，路径不再通向原来的目录时同样说一声；旁边无关的改动不算。窗口显示的目录没了
（它自己或它的上级被删、被改名），它退到最近还在的上级，并提示“‘某某’已经不在原处：这里是它上面的‘某某’”。新显示的目录**先开始监视再列**：
两者之间的改动不会漏（反过来的话，列完到开始监视之间的改动没人告诉，列表就一直是旧的）。挂载表变了（`mount`、`unmount`）另说一声，桌面的位置
图标与侧栏随之增减。（11-28 实测，frame 模式下窗口刚要开、几毫秒之内盒里改名一次：改之前 240 次里 7 次窗口停在旧名字上，改之后 240 次都对；页面
模式两边都是 0。）程序的登记变了也对 `~/Desktop` 说一声：里面的链接指向的条目来了、没了，目录本身没动，列出来却不同（目标在不在）。
视图里一个目录至多显示 10 000 项（按名字的码元次序的前 1 万个），到了上限状态栏说“只显示前 10000 项”；操作不受这个数限制
（见上）。只画看得见的行（详细信息一行 30 单位，上下各多画 3 行），一万项的目录在页面里也只有二十来个元素。

**限制**：本地目录挂载里盒外改的东西（用户在自己电脑上改的）内核只在下一次核对时知道（[local-dir.md](local-dir.md)），没有通知，要按 F5；盒里的程序
改的都有通知。

### 键盘归谁

三样东西抢一个键盘：程序的窗口（键经屏幕元素进合成器）、文件窗口、桌面。规则是**点了谁、Tab 到谁，键才归谁**：

- 按在程序的窗口上：合成器给它键盘，页面的焦点回到屏幕元素；这时 Delete、Ctrl+A、方向键只进程序，旁边的文件窗口纹丝不动。
- 按在文件窗口里（或 Tab 进去）：焦点在它的视图里，页面告诉显示（屏幕端口上的 `keyboard` 消息），显示把它抬起、记它有键盘，原来有键盘的程序收到
  `wl_keyboard.leave`，此后一个键也收不到。按在桌面上同理，只是没有窗口有键盘。这些按下与按键算用户的输入（agent 的输入等在后面）。
- 显示把键盘挪到别处时（任务栏、`update({ focused })`、有键盘的窗口关了）页面的焦点跟过去；只在显示真的挪了的时候跟，路上的旧布局不算数。
  键盘在嵌入方的页面上时不抢（同网页窗口的“键盘交接”）。
- 新旧按先后定，不按时间猜：页面的每句 `keyboard` 带序号 `seq`（1、2、…），显示每个布局带上它已经收到的最后一句（`heard`），收到一句就回一个布局
  （什么也没变也回）。同一句可能到两次（屏幕的端口一份；桌面的调用之前、它还没回时在调用那条路上补发的一份，见“贴边与显示桌面”的测试），
  显示按 `seq` 只认先到的那份。`heard` 比页面说过的最后一句小的布局是那句之前的：照画，但焦点不跟。按在桌面上、按在外壳自己的窗口里每次都说，
  不看页面以为键盘在哪（显示可能刚挪走、布局还在路上）；Tab 进来的焦点才对着“显示那里已是这样”（还没回时对着自己说的最后一句）省掉。
  原来记一个 1 秒的“说了之后旧布局不算”并按页面看到的去向省话：显示刚把键盘给了文件窗口、布局还在路上时按桌面，这一下没说，
  布局到了焦点跟进文件窗口，F2 进了窗口（门槛上的“F2 did not rename”）；浏览器步骤扣住布局，页面与 frame 都确定地复现，改后过。
  同一步按程序的窗口之后只读一次文件窗口的样子也败过：frame 里布局比按下晚约 40 ms 到，键已经进了程序，那是步骤的毛病，改成等。
- 说这句话只有一个入口：页面给桌面的 `DesktopHost.keyboard()`（带序号），桌面里只有 `claim()` 调它、记下 `said`；给桌面和各种窗口的
  `send` 的类型（`PageWord`）里没有 `keyboard`，记事本“打开…”选中别的记事本开着的文件时也经 `activate(那一扇)` 走 `claim()`（以前它自己发，
  `said` 没跟上，布局回来之前 Tab 进外壳的窗口会拿旧的 `said` 比、少说一句）。单元测试核对源码里只有 `page.ts` 造这条消息。
- **只在拿键盘时说，键不说**：焦点在外壳自己的窗口里时打字、方向键、Tab 在窗口里走，页面一句也不发、显示也不回布局；按下一次（每次都说）是一句
  `keyboard`、回一个布局；Tab 进来、而显示那里已是它的，一句不说。浏览器步骤里量：两次按下中间十个键，`keyboard` 2 句、布局 2 个。
- **框与任务栏的按钮是外壳的**，Tab 到它们上面不告诉显示（同点它们：按下不进合成器，键盘留在原处）：上面的 Enter、空格是按钮自己的，不是哪个
  窗口的键，告诉了反倒让显示把键盘从窗口拿走。按了之后显示挪键盘（最小化、关闭）时页面的焦点照样跟过去。
- **窗口放进标题栏的东西是窗口的**（浏览器的标签页，`OwnWindow.title` 经外壳的 `title`）：Tab 在窗口的内容之后、框的按钮之前走到它们，焦点进去
  同进窗口（告诉显示）；按在上面抬起窗口、不进合成器，点完键盘留在窗口里（[browser.md](browser.md)）。
- **页面的焦点只在屏幕里面时才跟着显示走**：焦点在外壳自己的元素上（含屏幕元素本身）时，显示把键盘给了谁，页面的焦点就跟到谁（程序的窗口：屏幕元素；
  外壳的窗口：它；没有窗口有：桌面）。焦点在屏幕外面（嵌入页的任何元素，或用户点了屏幕外面、落在嵌入页的 body 上）时，一律不拿：盒里的动作
  （开窗口、关窗口、程序退出）不许把焦点从嵌入页拿走，那是盒里的东西动了盒外的页面；用户点回屏幕里，键盘照常回到盒里。
- **有键盘的窗口没了、藏了**（`close()`、程序退出、框的关闭与最小化按钮、按在框的按钮上的 Enter、任务栏按钮；记事本、任务管理器、文件窗口都一样）：
  页面在照布局拿掉或藏起含有焦点的那扇窗口（它的内容或它的框）之前，先同步把焦点交给屏幕元素（`page.ts`），焦点一直在屏幕里面，上一条接着管，
  不会落到 body 上打字没人收。
- 外壳自己的元素（视图、文件窗口）登记给屏幕：上面的按下、移动、滚轮不进合成器，屏幕只知道“用户有输入”。
- 测试：浏览器 `tests/e2e/steps/99-display-shell-keys.mjs`（页面与 frame，Firefox 跳过 frame）：按下与键的消息数；Tab 到框的最小化按钮不说、
  Enter 之后键进程序；任务栏按钮：文件窗口与程序的窗口有键盘时点它最小化，键盘给下一个（程序、桌面）；记事本、任务管理器、文件窗口有键盘时
  经 `close()` 与框的按钮关掉，键盘到程序（程序收到随后的键）、到另一个文件窗口、到桌面。改之前：框的按钮、任务栏、关掉三处都败（焦点落在
  “什么都没有”上，或没有最小化）。焦点在嵌入页的 body 上时（页面与 frame）：盒里的程序开新窗口、程序退出而下一个是文件窗口或程序、开一扇记事本、
  `close()` 关掉它，每一下之后焦点仍在 body、其间按的键哪个窗口都没收到，点回程序的窗口后它收到键（放宽成“焦点落空也跟”的那一版上五处都败）。
  任务栏右键里没有“关闭”，那一条路这一版没有。
  体积（`gzip -9`，测试自己打的包，之前是 4c99949）：`desktop.js` 27 138 → 27 145，`shell.js` 3 082 → 3 115，`desktop.notepad.js` 6 877 → 6 867，
  `screen.js`（`page.ts`）10 435 → 10 520。

**读屏器**：视图是 `role="listbox"`（`aria-multiselectable`，名字是所示目录；桌面的是“桌面”），项是 `role="option"`、带 `aria-selected`，键盘所在的项
另有 `aria-current`；菜单是 `menu`/`menuitem`（单选的 `menuitemradio`），删除确认是 `alertdialog`，任务卡所在的一列是 `status`、失败的卡是 `alert`。

### 结构

| 文件 | 管什么 | 在哪个脚本里 |
| --- | --- | --- |
| `files/client.ts` | 文件接口（分页列、stat、是否在某目录之下、能否改动、读、分块写、建目录、不覆盖的改名、删、分段复制），经显示的 `files` 调用 | `desktop.js` |
| `files/model.ts` | 目录的读数与订阅（引用计数、一次只读一遍、合并、先监视再读）、列表到项、分组与按名字排序 | `desktop.js` |
| `files/ops.ts` | 任务、操作的次序与算进撤销要等的（按下就记）、共用剪贴板与粘贴、撤销栈、取不重的名字（新建文件夹、文本文档按下即建，不等按需脚本） | `desktop.js` |
| `files/engine.ts`、`files/cards.ts` | 各任务做的事（复制、移动、删除、上传下载、进回收站、还原、清空、删除的分流与询问）与回收站放进、还原、永久删除的任务入口（`putAll`、`restoreAll`、`restoreItems`、`purgeAll`）；任务卡片与失败的入口；它们的字（`opWords`） | `desktop.files.js`：第一个操作开始时载入（选中任何一项时就先取，不等） |
| `files/trash.ts`、`files/trashinfo.ts` | 回收站：系统图标、删除与清空的入口（其余在 `engine.ts`）；info 的格式与读回收站 | `desktop.js`；读回收站在 `desktop.files.js` |
| `files/open.ts`、`icons.ts`、`words.ts` | 扩展名到类型与挑程序；各类文件与位置的图（SVG 的 `data:` 地址）；中英文 | `desktop.js`（窗口专用的词在 `desktop.files.js`） |
| `files/view.ts` | 共用的视图 | `desktop.js` |
| `files/shell.ts` | 文件层：菜单（启动器的菜单也是它）、任务卡片的位置与任务栏上的入口、外壳内部的拖动、系统拖入、上传下载、打开（没有程序打开的文件读开头认文本，只等 `desktop.notepad.js`），按需脚本的载入（`script()`，三个按需脚本共用） | `desktop.js` |
| `notepad.ts` | 记事本（见“记事本”） | `desktop.notepad.js`，第一个记事本开时载入 |
| `files/window.ts` | 文件窗口的外框（各栏、地址、侧栏、列头、状态栏、详细信息排法的样式、按列排序的取值）、此电脑与预览；删除前与记事本的问话框（`ask()`）、拖影与详细信息列的样式 | `desktop.files.js`，第一个文件窗口或第一次预览时载入（单元测试核对它里面没有文件层） |
| `files/props.ts` | 属性的框、数目录、权限与容量的写法、此电脑重取容量的定时器 | `desktop.files.js` |
| `winkeys.ts` | 显示桌面的记账、`Meta` 键（见“贴边与显示桌面”） | `desktop.files.js`，空闲时预载 |
| `files/picker.ts` | 选择框（见“选择框”）：文件窗口带着 `pick` 的用法、底下一条、三种的规矩、glob 与筛选、起始文件夹 | `desktop.files.js`，第一个选择框开时载入 |
| `pick.ts` | 选择框的选项与答案、逐项核对 | `display.js` |

显示一侧（`display.ts`）：网页窗口推广成“页面自己的窗口”，多一种 `files`；显示的调用多了 `openFiles`、`places`（家目录、桌面、`/`、挂载，各带存储种类与容量）、`watchFiles`
（订阅的目录），`files` 改为外壳自己用的（不带窗口号，只在接了桌面时答，以页面的身份、整个盒子）；屏幕端口上
显示发 `files`（哪些目录变了）、`places`（挂载变了），页面发 `files`（窗口到了哪个目录、标题）、`keyboard`（键盘给了哪个文件窗口或桌面）。

内核一侧（`kernel/page-files.ts`，内部接口）为引擎加的（`mkdir` 可带 `mode`，回收站的 0700）：`list` 按名字给，可带 `after`（接着某个名字之后列）与
`limit`，看不了的项带 `error` 列出，每项带 `ino`，挂着东西的带 `mount`；`stat` 带 `link` 时不跟链接；`rename` 带 `exclusive` 时目标已在即 `EEXIST`，
带 `whole` 时源的树里挂着东西就 `EBUSY`，带 `expect`（类型、设备号、inode 号）时源已不是那一项就 `ESTALE`（都在改名的同一步里查）；
`remove` 不带 `expect` 时，删的东西自己是挂载点或里面挂着东西就 `EBUSY`（“<路径> holds a mount at <挂载点>”），什么也不删——这一条也是给嵌入方的
`files` 的变化：以前是一路删进挂载里、删到挂载点时才 `EBUSY`；`copy` 带 `offset`、`length` 时只复制一段（第一段排他创建并带权限位，写或写回失败时删掉这次建的文件
再报错，之后的接在后面，返回源的大小）；`write` 带 `exclusive` 同样；复制段返回源在这段开始时的类型、大小、inode 号与改动次数（`Inode.modCount`，每个 IN_MODIFY 加一）；`remove` 带 `expect`（这几样）时只删仍是那样的
文件、空的目录；`within`（一个目录在另一个之下几级，按设备号与 inode 号）与 `writable`（目录里的东西能不能改）；
`copy` 不进自己也按 `within` 判断。

### 安全

- 不建浏览上下文：没有 iframe、没有 `blob:` 文档，盒里的页面没有可导航或冒充的窗口。frame 的 CSP、`sandbox`、`allow` 没有动（预览不用 `blob:` 的图；
  下载照旧要 frame 的 `allow-downloads`）。
- 盒里来的字（文件名、程序名、错误）只当文本放（`textContent`、`title`、`aria-label`）；图只是外壳自己画的 SVG、程序的图标（`data:`）、canvas。
- 外壳以页面的身份（root，审计里 pid 0）读写整个盒子；要授予的挂载照旧 `EROFS`，外壳只说原因、不替用户授予。
- 回收站：页面一侧的约定，不是新的调用（frame 里的调用照旧是 `files`：`mkdir` 多一个 `mode`，`rename` 多 `whole` 与 `expect`，`stat` 多 `link`，
  列表项多 `ino` 与 `mount`）；Firefox、WebKit 的 frame 模式下够得着 frame 的盒里页面因此多不了什么（它本来就能经 `files` 改整个盒子；`remove`
  遇到挂载改成什么也不删，能做的反而少了）。info 里的路径来自盒子，读回来只当文本放；`Path` 不规整、解不开、指回回收站的算未知，不往那里还原。
- **frame 模式**：这些调用由 frame 的文档发。Chromium 里盒里的页面够不着 frame 的文档（Document-Isolation-Policy），看不见文件窗口的元素、也没有通往
  内核的路（`56-frame-reach.mjs` 核对）。Firefox、WebKit 里够得着，于是能以 frame 的身份直接调 `display files`，
  是“网页窗口/安全”里已有的那条限制（内核分不清屏幕与冒充屏幕的页面），没有新的边界。

### 测试、数字与手测

每件事留在最合适的一层：规则与引擎自己的逻辑在单元（假的文件系统才造得出的情形），真文件上的结果在集成，界面上的事在浏览器。

- 单元 `tests/unit/shell-files.test.ts`（35 例）：扩展名到类型、挑程序、预览哪一类、文本按内容认（各种编码）、图片文件头里的宽高、不撞的名、坏名字、
  大小的写法；列表到项与排序；目录订阅（共用、合并读、**先监视再读**）；引擎：按文件走树与进度、同文件系统改名与跨文件系统复制再删、名字试到
  盒子说没被占（试满 100 个 `EEXIST`）、跨文件系统移动删源的先后与失败时谁留着、从删不掉的位置移动与剪贴板的各种状态、分段复制的进度与某段
  失败、上传、下载、失败与取消留下什么；剪贴板；`desktop.files.js` 里没有文件层（照构建的参数打包后看打包器的清单）；文案两种语言齐全。
  回收站与撤销 17 例：info 的写法与读法（百分号转义、本地时间、过长的名字）；同一文件系统的不问就进（第一次才建、0700、先 info 后 rename、撞名换名、
  只为图标不建）；别处、含着回收站、回收站里、Shift、建不出来各自先问并写明原因，答不就什么也不删；rename 失败不改成永久删除；列回收站（原来的名字、
  孤儿 info 清掉、没有 info 的算未知、正在放的与两次列出之间别人放的不当孤儿）；还原（重建上级、换名并说、info 在后）与永久删除的先后；清空先问个数；
  撤销三种（含跨文件系统的移动）、不换名不覆盖、做不了的出栈、至多 20 步、复制不进栈；从回收站剪切出去用原名且不进栈、当场删它的 info；
  11-29 评审的各一例：清空只删问的时候列出的（之后进来的不动、期间不在的跳过）；不规整、解出斜杠或 NUL、非 UTF-8、指回回收站的 `Path` 与不是
  文件的 info、不是目录的 `info` 都算未知且列表照出；孤儿 info 一分钟后才清、只 unlink 文件；截短给“ (100)”与后缀留地方；两种都有时先问、取消
  全不动；还原跳过原位置未知的并说个数；撤销认那一项（名字被复用后撤销进回收站、改名、同盘与跨盘移动都 `ESTALE` 不动）；进行中不撤（`EAGAIN`）
  与撤销做到一半列出没搬回去的；挂载的提示两种语言。
  `display.test.ts` 的“file windows”一组（4 例）：只在带桌面的页面上开、与客户的窗口同栈、`path`（规范化）与标题、键盘的三种去向与先后、目录与
  挂载的通知、上限；`display-page.test.ts`（1 例）：系统拖入落在外壳的视图上不进合成器；`agent-desktop.test.ts`（1 例）：清单里的那一行。
- 集成（Node，真实内核）`tests/integration/shell-files.test.ts`（10 例）：调用的前提；位置与 `dev`；目录订阅（上级改名、换成链接；登记表重读之后挂载的
  通知）；`launch` 带文件；引擎对着真的文件连同注入的 Restart（含分段复制的字节与权限位、取消后副本消失）；**评审的四条各一例**（列表上限调成 4：
  目录里有列表没给的同名项时移动、复制、上传、新建都换名而改名被拒；16 个文件的目录跨文件系统复制、移动、移回，有挂载不收的名字时源完整；只读
  挂载与要授予的挂载上剪切再粘贴；经各种链接进自己）；5 000 项的本地目录挂载与过 10 000 项的目录。
  `tests/integration/shell-trash.test.ts`（8 例）：回收站还没有时窗口照开、不为它建目录，别的不存在的目录照旧 `ENOENT`；目录句柄上没读过的目录
  开文件窗口、开记事本都成（外壳的 `stat`、`list` 遇 Restart 先问存储再查，不当成“没有”、不把没读过的子目录当成文件：之前在真的 OPFS 句柄上复现过
  `ENOENT`，评审在 Node 里复现过应用目录链到句柄上时 `apps()` 是空的）；那里的应用找得到（子目录里的也算）；`watch` 的目录所在的那级没读过时，读到了就
  告诉看的人（它再列一遍、再看一次；之前只看上一级，读进来的不算变化，登记表一直是空的）；盒子关掉时还在等存储的 `stat`、`list` 当即给 null，
  不等存储回话（显示 detach 时不提前结束：等存储回话后 `openFiles` 照常因没有桌面拒绝）；放进去之后盒里的工具看到的
  （三个目录 0700、info 的内容），撤销还原，挂载里的项按真实的 `st_dev` 判出不经回收站；`~/work/data` 挂着本地目录时删 `~/work`、删挂载点、
  `rename` 带 `whole` 都 `EBUSY` 且主机上的文件还在，`expect` 不对 `ESTALE`；把 `~/work` 删进回收站、跨文件系统移走都失败、什么也不复制不删。`page-files.test.ts` 多 5 例（列目录不漏要先问存储
  的项、分页、不覆盖的改名、分段复制、`within` 与 `writable`），注入 Restart 的那例加分段复制。
- 浏览器 `tests/e2e/steps/99-display-shell-files.mjs`（页面与 frame 各 9 步，镜像不要程序包：自带的最小 Wayland 客户 `wlwin` 顶替 foot）：键盘在程序
  窗口、文件窗口、桌面之间交接与文件窗口作为窗口，读屏器看到的角色；系统拖入的各个落点与 `drop: false`；窗口的全部命令、菜单、键位、预览（含没开
  过窗口时从桌面预览大图、太大的图、名为文本的二进制）与按类型打开，中间点过别处不算双击；桌面与窗口是同一个东西（同样的项、键、一个剪贴板、
  互拖、实时、上级改名后退到还在的那级、失败卡片的收起与任务栏入口、只读处剪切粘贴、任务栏）；拖影（桌面图标、详细信息的行、图标排法、两项带角标：拖影相对指针的偏移等于按下时指针相对那一项的偏移，误差 1 像素；大小、名字、透明、只带图标与名字那一段、角标在右上角；读屏与键盘碰不到它；放回原处什么也不动；拖动中指针被拿走、窗口被关掉时拖影当即没了、松手什么也不动；`SHOTS=<目录>` 时把每个拖影连角标与说明截下来）；桌面放满与一万项的目录；回收站（Delete 不问就进、Ctrl+Z、图标随内容变、拖到图标上、系统拖入不收、
  窗口的列与命令与地址、里面不能打开改名新建、还原撞名、剪切出去、里面的删除与清空先问、别的文件系统先问、1000 项的耗时）；`desktop.files.js` 的头两次
  请求失败、第三次压着（桌面画好后空闲时先取的失败不出声，选中不取，Delete 再取、说没载入，再按时光标等着、放出后引擎到了；其间被换掉的那项不进回收站、卡片说为什么；
  确认框开着时的 Ctrl+Z 不撤）；`desktop.files.js` 一直压着时 Ctrl+Shift+N 当即建好并进入改名、光标不等，回车当即在记事本里打开文本文件，放行后各只一份。
  frame 下核对没有 CSP 违例。
  原来的十四步合计本机约 26 秒，脚本失败那两步各约 0.6 秒（等界面变化的轮询间隔 8 毫秒；要等几秒才发生的事用 Playwright 的时钟快进）。
- **浏览器**（11-28，本容器）：Chromium 158、Firefox 155、WebKit 26.6（后两个是 Playwright 的 Linux 构建）这十步都过。Firefox 的跨源 frame 里 Playwright 进不去，
  那五步只核对到窗口在 `windows()` 里的样子（带原因跳过其余）；WebKit 的 frame 模式能进去，全过，`ShadowRoot.elementFromPoint`（内部拖动找落点用）
  可用。WebKit 不让页面给自己造的 `DataTransfer` 设 `dropEffect`，那一句断言按浏览器分开。
- **数字**（本机 Chromium 158，4 核）：一万项的目录从 `openFiles()` 到行画出来 61–80 ms（页面、frame），页面里任何时候不超过 40 行；从头滚到尾 40 帧，
  每帧都是 16.7 ms（Playwright 的 WebKit 没有 GPU，同一趟是每帧约 100 ms，是整屏软件合成的时间）。Node 里列 5 001 项的本地目录挂载约 17 ms（每项都要
  先问存储时 30–36 ms），10 050 个文件的目录列出前 10 000 项约 10 ms。体积见“数字”。
- **没自动测的**：真的系统拖放在 Firefox、WebKit 里（Playwright 只有 Chromium 能造浏览器自己的拖动，另两家是页面里造的 `DragEvent`、没有文件夹）；
  非 ASCII 文件名的真实拖入（无头 Chromium 给不出文件）；真机的 Safari；触摸；读屏器的实际朗读。

**手测清单**（真的系统拖放，Chromium、Firefox、WebKit 各在页面与 frame 两种模式下）：

| 拖什么 | 落在哪 | 该看到 |
| --- | --- | --- |
| 一个文件、几个文件 | 文件窗口的空白处 | 进它显示的目录，立刻列出并选中 |
| 一个文件夹（里面有子文件夹、一个空目录、一个 1 MiB 以上的文件） | 同上 | 整个进来，空目录也在，大文件字节不差；超过 400 ms 有进度卡片 |
| 与目录里同名的文件 | 同上 | 新来的成了“名 (2).扩展名”，原来的没动 |
| 中文名的文件、文件夹 | 同上 | 名字原样 |
| 文件 | 窗口里的文件夹、侧栏的位置、地址栏的按钮 | 进那个目录，落点在指针到时高亮 |
| 文件 | 桌面空白处；桌面上的文件夹；位置图标 | 进 `~/Desktop`（桌面上立刻多一个图标）；进那个文件夹；进那个挂载 |
| 文件 | 只读的或要授予的挂载（窗口或位置图标） | 没进去，卡片说只读、带 `EROFS` |
| 文件 | 桌面的“回收站”、侧栏的“回收站”、回收站窗口 | 放不下，什么也没进回收站（回收站只经删除进东西） |
| 文件 | 程序的窗口（如 `sdl3-demo`） | 照旧是程序收到（Wayland 的拖放），外壳不收 |
| 文件 | 窗口的各栏、任务栏 | 放不下（光标是禁止），浏览器也不打开它 |
| 一段文字 | 文件窗口、桌面 | 放不下 |
| 任何东西 | `attach(el, { drop: false })` 的屏幕 | 外壳不收，归嵌入页 |

## 任务管理器

盒里任务数或内存到了上限时起不了新程序，而那正是要看谁占得多、结束不要的那个的时候；所以它在桌面外壳里，不是盒里的程序（11-29 用户定）。
又一种**页面自己的窗口**（`kind: 'tasks'`）：与文件窗口一样是外壳在屏幕文档里画的 DOM，同一个栈、同样的框、任务栏按钮、最小化最大化，
`detach()` 时关掉，截图里是占位色（单截它 `EOPNOTSUPP`），计入页面自己的窗口的 16 个。脚本 `desktop.tasks.js`（`src/display/tasks.ts`）第一次开它时载入。
只有一个：再开时抬起那一个（最小化的先显示）并给它键盘。`WindowInfo`：`kind: 'tasks'`，`title` 是桌面语言里的“任务管理器”，`pid` 0、`appId` ''，
起始 640 × 460 单位。agent 的窗口清单里是 `Task Manager window`（说明是内置的、给用户的、截图里是空白），`apps()` 里没有它，嵌入方没有开它的方法。

| 怎样开 | |
| --- | --- |
| 启动器的第一项 | 与程序之间一条分隔线（它是外壳自己的） |
| 任务栏空白处右键 | 菜单里一项“任务管理器”（任务栏上的按钮自己的右键不出这个菜单） |
| 上限提示的按钮 | 见下 |

不做全局快捷键：Ctrl+Shift+Esc 浏览器收不到。

**表**：一张 `role="grid"` 的表（名字是“任务管理器”），列是名称、PID、CPU、内存，分两组（`rowgroup`，组头写个数）：

- **应用**：有程序窗口的进程。名字是窗口登记属于的程序的名字（`launch()` 起的、`StartupWMClass` 认得的），带它的图标；没有登记的用窗口标题；
  窗口多于一个时名字后写个数“终端 (2)”，`title` 是各窗口的标题。
- **后台进程**：其余的进程，名字是 `comm`，`title` 是完整的 argv。
- 不列：页面自己的窗口（pid 0，没有进程）；1 号进程（盒里的 `init` 不是程序：没有线程、没有内存、不占 CPU，什么信号都不理，见
  `kernel/init.ts`）；已退出等回收的。所以**没有结束了会让整个盒子停下的进程**，结束任务不用问。结束内核起的辅助进程（fetch 网络的
  `tlsproxy`）也不会停盒子：下一个 HTTPS 连接再起一个。
- **CPU**：两次取样之间 `userMs + systemMs` 的增量除以经过的时间，一个核的百分比（多线程能过 100%，10 以上取整、以下一位小数）；第一次取样
  写“—”。**内存**：`memoryBytes`，写法同文件窗口的大小。
- **排序**：点列头（列头是按钮，`aria-sort`），组内排、应用组在前；再点反过来。默认按名称从 A 起：数值每 2 秒在变，按它排行会跳来跳去，
  键盘选着的那行跟着跑；按名称排时行的位置只在进程增减时变。数字列第一次点是从大到小（找谁占得多）。数值相同的按 PID，次序稳定。
- **选中**：单选，按 pid 记着，刷新后还选着；上下键、Home、End 移（`aria-activedescendant` 指着选中的行，`aria-selected`）。键盘在表上（开窗口、
  点窗口里任何不是按钮的地方都给它）。表只在 grid 上叫一次名字（外面那层没有角色与名字，免得读两遍）。
- **刷新时不重画**：行按 pid 原地更新单元格，只增删来去的行、只挪次序变了的行，读屏器指着的那一行一直是同一个元素。选中的行刷新前看得见，
  刷新后留在原处（上面的行没了或多了也是：表体自己记着它离顶的距离，不靠浏览器的滚动锚定，WebKit 没有那个）；没有选中的、或选中的不在视野里时，
  视野里的第一行留在原处。
- **窄的时候**：不到 360 单位宽收起 PID 列（其余三列的最小宽合起来放得下），同文件窗口“窄的时候”。

底下一行是盒子的合计：进程数、任务数、内存、存储；有上限的写“用了多少 / 上限”，撞过上限的那一项（`usage().box.hits`，存储算 `fs` 与 `files`）
用强调色，`title` 是撞过几次。进程数不算 init（与上限的算法一致：`limits.ts` 的 `liveProcesses`；`usage().box.processes` 是算上它的）。

**刷新**：窗口看得见（页面可见、窗口没最小化）时每 2 秒读一次（`tasks`：一次调用拿 `box.usage()` 与 `box.processes()`），看不见时一个取样的
定时器也不留，重新看得见时马上读一次。结束任务之后也马上读一次；正在读时要的那一次，读回来之后马上补上。

**结束任务**：底下的按钮、行的右键菜单（或菜单键、Shift+F10）、Delete 键，不问确认（与 Windows 一样）。先发 SIGTERM；3 秒后还在就发 SIGKILL
（自动，不再问；窗口关了也照发：用户要它结束；显示要从页面上拿下来（`detach()`）时，正在结束的（3 秒还没到的，连 SIGTERM 的回答还没回来的）在 detach 之前立即发 SIGKILL，之后外壳就
发不了了）；从按下起那一行名字后写“正在结束…”，按钮变灰，再按不再发（一次按键一个 SIGTERM）。结束失败的在窗口底下说（已经不在了：
“‘某某’已经不在了。”；别的原样给内核的话），不弹卡片。

**一个只在自己代码里空转、不进内核的进程**（`spin until-int`）：SIGTERM 与 SIGKILL 都当即生效——循环头的信号检查（`tools/prepare-wasm.mjs`）让它
在下一个循环头停下，没有处理函数的默认动作由内核直接执行、结束 Worker。Node 里量的（本机，集成测试）：从 `kill` 到它的退出，两种信号的中位数
都在 0.2–0.3 ms（各 5 次）；浏览器里没有量。
没有循环头检查的程序 SIGKILL 一样当即生效（见 [limits.md](limits.md)“CPU 时间”）。

### 上限提示

盒子的某个上限起作用时（`box.onLimit` 的事件，盒子的上限；命令自己的上限是 agent 的事，不提示），外壳在卡片那一列出一条提示：“内存到上限了”
“进程数到上限了”“任务数到上限了”“存储到上限了”“文件数到上限了”，下面一句说盒里的程序起不了新进程或要不到更多，一个“任务管理器”按钮
（点它开任务管理器，开成了提示才收起：外壳的窗口满了时提示留着）；`role="alert"`，8 秒后自己收起，点一下也收起。同一种上限一分钟内至多一条
（内核本来就每秒至多报一次）。提示的字在 `desktop.tasks.js` 里，第一次上限事件时载入（首屏的 `desktop.js` 只有“任务管理器”这个名字）；载入不成时这一次不提示、也不算进
一分钟的去重，下一次事件再载入（换一个地址：浏览器把载入失败的那个地址记成失败）。
它与文件操作的任务卡在同一列，但不在任务卡的队列里（那个队列只数自己的卡，“同时至多四张”不数它，它也不挤掉任务卡），同桌面原有的提示一样。

**窗口满了**：外壳的窗口（文件窗口、网页窗口、任务管理器）已有 16 个时，从启动器、任务栏菜单、上限提示开任务管理器，或开文件窗口，都在卡片
那一列说“外壳的窗口已经开了 16 个：先关掉一个。”（英文一套），什么也不开。
frame 模式下外壳收不到内核给嵌入方的事件，像“启动中”“没出窗口”那样由显示经屏幕的端口转给页面（`ToPage` 的 `limit`）。

### 接口与安全

显示的调用多了三个，只给外壳用（进 `FRAME_DISPLAY_OPS`，嵌入方的 `box.display` 上没有）：`openTasks(title)`（没接带桌面的页面 `EOPNOTSUPP`）、
`tasks`（`{ usage, processes }`）、`kill(pid, signal)`（只收正整数的 pid 与 SIGTERM、SIGKILL，别的 `EINVAL`；1 号进程 `EPERM`：它什么信号都不理，
不回一个什么也没做的成功）；后两个只在接着桌面时应答（`EPERM`），同 `files`。中文界面下窗口的 `title`（`windows()` 里）是外壳传的“任务管理器”；
`'Task Manager'` 只是没传名字时的默认。

- 结束是以页面的身份，同嵌入方的 `box.kill()`：信号的发送者是内核（`si_pid` 0）。**审计**：信号本身不记（嵌入方的 `box.kill` 也不记，两者一致），
  被结束的进程照常记它的 `exit`，带它收到的信号；任务管理器读进程不记。
- **frame 模式**：Chromium 里盒里的页面够不着 frame 的文档（同“文件窗口/安全”）。Firefox、WebKit 里够得着，于是多了：读盒里全部进程的列表
  与用量、给任何进程发 SIGTERM 或 SIGKILL。盒里的程序本来就能做这两样（`/proc`、root 的 `kill(2)`），盒里的页面等同盒里的程序，信任边界是
  盒子，没有新的边界。
- 盒里来的字（`comm`、argv、窗口标题、程序名）只当文本放（`textContent`、`title`）。

### 再加一种外壳自己画的窗口要改的地方（记事本照此接上）

1. `display.ts`：`PageWindow` 一个标志、`kindOf()` 一个名字、`open…()`（一行 `openPage`，要只开一个的照 `openTasks`）；`WindowInfo.kind` 加一个值。
2. `screen.ts`：`ScreenWindow` 一个标志。
3. `kernel/display.ts` 的分发与 `api/link.ts` 的 `FRAME_DISPLAY_OPS`：开它的调用（和它自己要的调用）。
4. `desktop.ts`：`drawn()` 一个标志、`kinds` 一行（脚本与怎样造），入口（启动器、菜单）。键盘、框上的按下、载入失败、布局都是共用的；要在
   标题栏里放自己的东西（浏览器的标签页）给 `OwnWindow.title`。
5. `agent/desktop.ts` 的窗口清单一句；`scripts/build.mjs` 一个入口、`scripts/regress-plan.ts` 的 `desktop` 脚本表。

### 测试与数字

- 单元 `tests/unit/shell-tasks.test.ts`（5 例）：两组、名字、窗口个数、不列 init 与僵尸与 pid 0；CPU 的算法与写法；排序（默认、反过来、数字、
  相同的按 pid、未知的 CPU 最小）；文案两种语言齐全、“撞过上限 1 次”的单数；`desktop.tasks.js` 里没有文件层，上限提示的字只在它里面、不在
  `desktop.js`。`display.test.ts`“the task manager”一组（2 例）：只在带
  桌面的页面上开、只开一个（再开抬起、显示、给键盘）、`kind`、页面给它键盘、截图占位、`detach` 关掉、16 个上限、`shellTasks`、上限转给桌面。
  `agent-desktop.test.ts` 1 例：清单里的那一行。
- 集成 `tests/integration/shell-tasks.test.ts`（4 例，经 box 的链路）：没接桌面时 `EPERM`/`EOPNOTSUPP`、`kill` 的参数、`ESRCH`、只开一个；`tasks`；
  `kill(1)` 是 `EPERM`；空转进程被 SIGTERM、SIGKILL 结束的用时；50 个进程时读一次的用时；盒子的上限转给桌面、命令的不转。
- 浏览器 `tests/e2e/steps/99-display-shell-tasks.mjs`（页面与 frame 各 1 步，页面多 1 步）：启动器的一项与分隔线、开窗口与载入 `desktop.tasks.js`、
  表的角色与组、名字与 `title`、合计、第二次取样有 CPU、键盘在表上与 Home/上下/End、按 PID 排、任务栏右键再开同一个并给键盘、Delete 结束；
  页面里（测试站在屏幕与内核之间数调用、按住 SIGTERM、扣住一次读或一个 SIGTERM 的回答，用 Playwright 的时钟）：每 2 秒一次、取样后选中的还是
  那个 pid 且是同一个行元素、最小化与页面隐藏时一次也不读、恢复时马上读、“正在结束…”与 3 秒后的 SIGKILL、连按 Delete 只发一个 SIGTERM、
  读的途中要的那次随后补上、已不在的说在窗口里、上面的行没了选中的行仍看得见、窄时收起 PID、窗口满 16 个时的话（任务管理器与文件窗口）与
  提示留着、进程上限的提示与按钮、一分钟内不重复（等到内核报了那次事件、再以之后开关窗口的布局为界，不用固定的等待）、detach 前发出 SIGKILL。
  本机 Chromium 153 三步合计约 8 秒。Firefox 的跨源 frame 进不去（带原因跳过），WebKit 没在本机跑。
- **数字**（本机 4 核，Node 里量的，集成测试）：`tasks`（`usage()` 加 `processes()`）在 51 个进程时中位 0.13 ms（30 次），2 秒一次不贵，间隔没调。
  体积（`gzip -9`，之前是 origin/main 的 f69d20b）：`desktop.js` 69 340 / 25 384 → 72 068 / 26 377（+2 728 / +993：入口、上限提示的卡片、图标、
  “任务管理器”与“窗口满了”两句、外壳自己画的窗口收拢成一张表）；`desktop.tasks.js`（新，按需）12 823 / 5 373；`display.js` +766 / +210，
  `kernel.worker.js` +640 / +165，`screen.js` +49 / +13，`agent.desktop.js` +161 / +53；`desktop.files.js`、`h5box.js`、`frame.js` 不变。

以后可加的（这一步不做）：性能曲线、进程树的展开、结束进程树、调优先级、每个进程打开的文件与网络、给 agent 的接口（它有自己的工具）、设置项。

## 记事本

“新建文本文档”之后要能改它，不必进终端；所以它在桌面外壳里，不是盒里的程序（11-29 用户定）。又一种**页面自己的窗口**（`kind: 'notepad'`，
同文件窗口与任务管理器：屏幕文档里的 DOM、同一个栈、同样的框与任务栏按钮、截图里是占位色、单截它 `EOPNOTSUPP`、计入 16 个）。脚本
`desktop.notepad.js`（`src/display/notepad.ts`）第一个记事本开时载入。**每个文件一个窗口**：同一个文件再开是抬起那一个（最小化的先显示）并给它键盘；
先按路径认，再按设备号与 inode 认（经符号链接、硬链接的别名也是那一个；按各窗口的路径现在指向的文件，存回原处之后跟着换）。
`WindowInfo`：`kind: 'notepad'`，`path` 是它的文件（规范化），`title` 是“名字 - 记事本”，有没存的改动时前面加“● ”，`pid` 0、`appId` ''，起始 640 × 480，最小 360 × 200（显示的 `leastOf`：`update()` 与拖边框都不比它小，两条栏放得下、正文还有一块；别的页面窗口仍是 1）。
任务栏按钮是它自己画的图标。agent 的窗口清单里是 `Notepad window`（说明是内置的、给用户的、在改哪个文件、显示的可能还没存、截图里是空白），`apps()` 里没有它。

**入口**：文件按类型打开时（双击、Enter，见“按类型打开”）没有登记的程序接的文本，右键菜单第一项“用记事本打开”；也可直接从桌面或文件窗口把单个文本文件拖到已打开的记事本窗口上打开（先校验是否为文本及 ≤ 1 MiB，有未保存改动时再问“保存／不保存／取消”；已在另一扇记事本打开的直接抬起那扇；文件夹、多项或非文本文件不收）。有登记的程序接这个类型时双击仍归那个程序。
先读一次：超过 1 MiB 的只读看开头（预览，写明“文件太大，只能查看开头”）；名字说是文本、内容却不是的（有 NUL），不悄悄下载，写“‘…’不是文本文件，
没有打开”（菜单的字按名字定，不为出菜单去读文件）；名字说不出而内容不是文本的照旧下载。
不进启动器，没有无标题的新文档（新建走文件窗口的“新建文本文档”）。**打开…**（Ctrl+O）与**另存为…**（Ctrl+Shift+S）用外壳的选择框（见“选择框”），
框盖在这扇记事本上（模态；框已经开着时再按由显示答 `EBUSY`，不另开、不说，记事本自己不记“框开着”：框的答案可能比键盘回来得晚，
那时按的会丢），筛选器两条：文本文件（32 个常见的文本与代码的模式，第一个 `*.txt`）、所有文件（`*`）。打开换掉这扇窗口里的文稿：有没存的改动
先问“保存／不保存／取消”（同关窗口）；选的文件已开在另一扇记事本里就抬起那一扇、这扇不动；超过 1 MiB 写“超过 1 MB，记事本打不开”、有 NUL 写
“‘…’不是文本文件，没有打开”，这扇原样。另存为整份写到选的文件（框问过替换的覆盖，否则排他新建），之后这扇窗口对着新文件（标题、`path`、之后的
保存与“实时”）；另一扇记事本开着那个文件时不写、说明；旧编码、不是文本的（只能查看的）不能另存为，只读位置上的能。文件连同它所在的文件夹都没了时
按“保存”先写明，再走另存为（没有对应文件的文稿，保存就是另存为）。

| 处 | 内容 |
| --- | --- |
| 命令栏 | 打开…（Ctrl+O）、保存（Ctrl+S）、另存为…（Ctrl+Shift+S）、自动换行（开关，`aria-pressed`，默认开）、查找（Ctrl+F）；`role="toolbar"` |
| 查找 | 一个输入框（选中的一行字带进来）：Enter 下一个、Shift+Enter 上一个（到头绕回，不分大小写）；找到的那段在正文里选中、键盘交给正文（失焦的 textarea 不画选区），选区仍是它时正文里的 Enter／Shift+Enter 也是下一个／上一个，动了光标或打了字就恢复换行，组字中不拦；F3／Shift+F3 查找栏开着时总是下一个／上一个；“下一个／上一个”按钮不抢键盘；找不到写“找不到‘…’”，键盘留在框里；开着时 Ctrl+F 回到框里全选；框里或正文里 Esc 收起、回正文、选区留着；不做替换 |
| 正文 | 一个 `textarea`（名字是文件名）：等宽字体，拼写检查、自动大写关掉；浏览器自带的撤销重做与输入法照常；Tab 输入制表符（经 `insertText`，撤销认它），按过 Esc 之后的 Tab 才挪焦点（Shift+Tab 总是挪） |
| 状态栏 | 提示（`role="status"`：已保存、已在别处修改……，出错的红字）、第几行第几列、换行符、编码 |

四处自上而下列方向的 flex 排：命令栏、查找、状态栏取自身高度，正文占其余全部（查找收起时同样）。

**读**：整份读入（`files` 的 `load`：一次调用给内容、读时的样子——类型、大小、设备号、inode 号、改动次数——、权限位与属主、所在的位置是不是只读；
读的途中变了重读，至多三次，`EAGAIN`），上限 1 MiB。只读的位置（只读挂载、存储本身只读）一开就只读，写“这个位置是只读的，只能查看”；要先授予写入的
照常可改，存时才说。
编码：UTF-8（记下有没有 BOM）与带 BOM 的 UTF-16 可以编辑，按原来的编码与 BOM 存回；不是 UTF-8 的按桌面语言当 GB18030 或 Windows-1252 显示、**只读**，
写明“不是 UTF-8 编码，只能查看”；有 NUL 或 UTF-16 坏了的只读，写“不是文本文件”。正文里的孤立代理项（文件里读不出来，只能是打进去或粘贴进来的）
按 UTF-8 存成 U+FFFD，不提示；按 UTF-16 存原样。换行：全是 CRLF 的存回 CRLF，全是 LF 的存回 LF；混用的（或有单独
的 CR：textarea 把它也变成 LF）状态栏写“混合换行，保存时统一为 CRLF／LF”，取多的那种；全是单独的 CR 的写“旧式 CR 换行，保存时改成 LF”。
**即使什么也没改，按保存也会这样统一**（不是逐字节不变）。

**存（不丢数据）**：`files` 的 `save`，一次调用整份交过去（至多 8 MiB，更大的不发、写明），三种：`expect`（读时的样子）、`overwrite`、`create`。

- 失败时原文件原样，不先截断再写。文件仍是原来那个（inode、权限、属主、别的硬链接都不变）；符号链接跟到目标，链接本身不变；不建临时文件，也就不会留下。
- 核对在改动的同一步：盒子从打开到换内容之间不让出去，对不上 `ESTALE`，什么也不改（设备号也核：卸了再挂上的同一个目录是另一个文件）。
  对不上（别处改过、被换掉）时问“覆盖／重新载入／取消”（覆盖是 `overwrite`：换掉现在在那里的文件的内容）；被删了（`ENOENT`）问“保存到原处／取消”，
  存回是排他新建（`create`：那里已有东西 `EEXIST`，当作对不上再问；悬空的链接也不跟着建），用载入时的权限位（至多 0777，不带 setuid 等）与属主；
  它所在的文件夹也没了：不问，直接写“没能保存：它所在的文件夹已经不在了”（只在 `ENOENT` 那一支 `stat` 一次父目录，平常的保存不多一次往返；
  问过之后文件夹才没了的，`create` 的 `ENOENT` 也这样写）。
- 保存进行中又要保存（Ctrl+S、命令栏的保存、关窗口提问里答“保存”）：记下来，至多一次（多次合并），这次存成功后紧接着再存一次当时的文字
  （与刚存的一样就不再存），最后磁盘上是最新的、● 消失。这次失败、或问“覆盖／重新载入／取消”答了取消或重新载入：记下的那次不再存
  （不自动重试，留给用户），失败照常写明。关窗口答“保存”时有一次保存在进行：存完（含记下的那次）再关，失败就写明并留着窗口。
  关窗口的提问开着时，之前记下的保存照常进行。
- `save` 给回的样子在改内容的那一步里取（外部存储上在放开等着的读写之前），不再存完重开去看：之后别人的写不会算进去（下次保存照样问），存储随后要
  重新核对（`Restart`）也不会把整个保存再跑一遍、把自己的改动误报成别处改的（真目录句柄上每次保存都误报过）。调用返回时内容已交到存储，
  失败回到这次调用；“已保存”只在那之后说。
- 没空间时写“没能保存：空间不够。”（`ENOSPC` 进了文件层的说法）。
- 没有改动时盒里别处改了这个文件：自动重新载入（看着它所在的目录，同文件窗口的“实时”；光标尽量留在原处），写“已在别处修改，已重新载入”；有改动时
  只写“已在别处修改”，保存时照上一条问。保存成功后文件窗口与桌面上它的大小、时间跟着变（同一个通知）。看的是目录里的“写完关闭”：一直开着写的
  文件（日志、`mmap` 的 `msync`）写着的时候记事本不提示、不重新载入；保存时的核对照样问。
- 关窗口（框的按钮、`box.display.close()`，agent 与嵌入方的也算）：`close()` 是请求（与盒里程序的窗口一样，程序可以先问）。显示对记事本一律不当场关，
  告诉页面（`ToPage closing`）：有没有没存的改动只有页面知道（显示不另记一份，免得页面的话还在路上就关了），没有就由页面当即关（`FromPage close`，
  只对记事本有效），有就问“保存／不保存／取消”，答了之后再关；存失败就不关。脚本还没载入的记事本没有改动，桌面当即回 `close`。
  **`detach()` 才是不问就关：没存的改动丢掉。**

| 文件在哪 | 怎样换内容 | 原子性与还剩的空窗 |
| --- | --- | --- |
| 盒子的内存（家目录、`/tmp`、镜像里的文件、`box.mount` 的卷与内存里的 `local` 子目录） | 一步换掉整个缓冲（`MemFile.setContents`） | 是：先按新大小记账，没空间（`ENOSPC`，含 box 的存储上限）就什么也不改；inode、权限、属主、硬链接都不变 |
| 外部存储（下三行）的共同做法 | `ExtFs.replace`：核对的那一步起这个文件的读写都等着（`parking`），内核握着的句柄先关上（它攒着的写先写回），交给存储的 `replace`，之后重新打开 | 盒里看是同一个 inode（号不变，记事本下次照常存）；存的途中盒里的程序读写它要等；重新打开失败时它的读写 `EIO`（内核日志记一条） |
| 目录句柄挂载（本地目录，`localdir`） | `createWritable()` 写进交换文件，关闭时整份替换 | 是：关闭失败（配额）丢掉交换文件，原文件原样；页面在关闭之前没了，交换文件由浏览器丢掉 |
| OPFS（内核自己挂的 `{ type: 'opfs' }`） | 同上：先关掉内核的同步访问句柄（它锁着文件），再 `createWritable()` | 是，同上。浏览器没有 `createWritable()` 时（未核实哪些 WebKit 版本）`EOPNOTSUPP`、文件不动 |
| 宿主目录（Node，`{ type: 'host' }`） | 目标旁边排他新建 `.<名字>.h5box-<12 位随机>`，照原文件的权限位与属主（不是 root 时属主改不了就是写的人），写完 `fsync`，`rename` 盖过去 | `rename(2)` 一步替换。写或改名失败删掉临时文件、原文件原样。进程恰在改名之前死掉会留下那个临时文件（原文件还在）。宿主上原文件的 inode 变了：它在宿主上别的硬链接仍是旧内容 |
| Blob 挂载、只读挂载 | 不做 | 一开就只读，写“这个位置是只读的，只能查看” |
| 要授予的挂载 | 不做 | 可以改；存时 `EROFS`，说“这个位置是只读的，或者要先授予写入” |

**数字**（本机 Chromium 153，4 核，浏览器步骤里量的）：1 MiB（16 600 行）的文件从双击到读进来 190 ms 左右；在它末尾打一个字到下一帧中位 18–24 ms
（20 次，最慢 45 ms；一帧本身 16.7 ms）；查找从头到末尾 60 ms（含测试的往返）。上限 1 MiB 没有调小。体积（`gzip -9`，之前是 83cd3e3）：`desktop.js`
87 143 / 31 216 → 89 216 / 31 895（+2 073 / +679：入口、菜单的一句、图标、关窗口的转交，载入外壳窗口脚本的函数并成一个）；`desktop.notepad.js`（新，按需）
12 955 / 5 436；`desktop.files.js` +85 / +38，`desktop.tasks.js` +13 / +5，`display.js` +1 211 / +272，`kernel.worker.js` +3 047 / +922，`screen.js` +25 / +5，`agent.desktop.js` +200 / +54；`h5box.js`、`frame.js` 不变。
与“此电脑与属性”合并之后的树（原始 / `gzip -9`，字节）：`h5box.js` 99 735 / 36 288，`display.js` 125 946 / 43 113，`desktop.js` 91 905 / 32 828，
`desktop.files.js` 41 333 / 15 780，`desktop.tasks.js` 12 936 / 5 433，`desktop.notepad.js` 13 895 / 5 809，`kernel.worker.js` 494 048 / 168 439。

### 接口与安全

显示的调用多了一个，只给外壳用（进 `FRAME_DISPLAY_OPS`，嵌入方的 `box.display` 上没有）：`openNotepad(path, title)`（没接带桌面的页面 `EOPNOTSUPP`，
不是绝对路径 `EINVAL`，没有 `ENOENT`，目录 `EISDIR`，过 16 个 `EAGAIN`）；`files` 多两个操作 `load`、`save`（内核 `kernel/page-files.ts`，以页面的身份）；
屏幕端口上显示发 `closing`（对记事本的每次关），页面发 `notepad`（标题）与 `close`。
`save` 的 `create` 可带 `mode`（0–0777）、`uid`、`gid`，`load` 多给 `owner` 与 `readOnly`，样子多一个 `dev`。`WindowInfo.kind` 多一个值 `'notepad'`。

- 读写以页面的身份（root，审计里 pid 0，写的字节记在审计的 `bytes`），同文件窗口：要授予的挂载 `EROFS`，外壳不替用户授予。
- 文件的内容只放进 `textarea` 的 `value`，文件名与错误只当文本放。不建浏览上下文、不用 `blob:`。
- **frame 模式**：Chromium 里盒里的页面够不着 frame 的文档。Firefox、WebKit 里够得着，于是多了：开记事本窗口；经 `save` 整份替换任一个文件的内容
  （它本来就能经 `files` 的 `write` 改整个盒子；`save` 改不了 `write` 改不了的东西）；在用户没答之前替用户回答关窗口的提问（`close`），
  即关掉一个有没存改动的记事本——那些改动只在这个页面里；经 `create` 新建一个属于任一用户、权限至多 0777 的文件（root 本来就能写任一处，
  不带 setuid、setgid、粘滞位，提不了权）。盒里的页面等同盒里的程序，信任边界是盒子，没有新的边界。**给嵌入方**：`pick()` 的答案可能是盒里来的，不能当成用户亲手选的
（Firefox、WebKit 的 frame 模式里盒里页面能答 `picked`；页面模式下盒里页面本来就能操纵嵌入页面）——拿答案里的路径做事之前按“盒里给的数据”对待。
嵌入方的 `update()` 与 agent 的 `desktop_*` 对被挡住的发起者照常生效（移动、改大小、全屏），框不跟着走：这是有意的，程序化的控制不归模态管，模态只挡用户的手。
例外是最小化与恢复：框与发起者一起最小化、一起恢复（两个方向，经任务栏、`update()`、`desktop_*` 都一样），免得留下一扇看得见却点不动的窗口。

### 测试

- 单元 `tests/unit/shell-notepad.test.ts`（10 例）：窗口本身用假的文档与晚一点才完成的假 `files`（5 例）：保存进行中再按的合成一次、紧接着存最新的、
  ● 消失；这次失败则记下的不存；关窗口答“保存”时存完再关、失败留着；关窗口的提问开着时记下的照常存；文件连同文件夹没了直接说不问、
  文件夹在时照常问、存成功不看父目录（除“失败则不存”一例——改之前本来就不存——外，四例对着改之前的代码都败过）。另 5 例：UTF-8（带不带 BOM）、UTF-16 LE/BE 读出再存回字节不差；旧编码只读并写明、有 NUL 与坏的 UTF-16 不是文本；
  换行的计数、取多的、混合与单独的 CR、全是单独的 CR；文案两种语言齐全、中文的每一条都是中文（留成英文就败）；`desktop.notepad.js` 里没有文件层、窗口的字不在 `desktop.js`。
  `display.test.ts`“the notepad”一组（4 例）：只在带桌面的页面上开、参数与错误、一个文件一个窗口、`kind` 与 `path`、页面给的标题、截图占位；关一律先问页面
  （页面没说过有改动也问）、页面的 `close` 只关记事本、`detach` 不问；链接与硬链接抬起已有的、路径指向别的文件之后另开；16 个上限。
  `agent-desktop.test.ts` 1 例：清单里的那一行。
- 集成 `tests/integration/page-files.test.ts` 多 6 例：`load` 跟链接、`EFBIG`；`save` 经链接、权限属主 inode 与硬链接不变、给回新的样子；改过、被换掉、
  被删了 `ESTALE`／`ENOENT` 且文件不动，`create` 不覆盖（悬空链接也不跟），`overwrite`；要授予的挂载 `EROFS` 原样；宿主目录经链接存、权限属主照旧、
  不留临时文件、下一次凭给回的样子照常存，注入写失败（`ENOSPC`）与改名失败（`EIO`）时原样且不留临时文件，盒里改过 `ESTALE`，盒里开着它时之后读到存的；目录句柄
  挂载上存成功、关闭时配额失败（交换文件）原样且盒里读回原来的、写交换文件失败时它不留下；存储上限 1 MiB 的盒子存 2 MiB `ENOSPC`、原样。另 5 例：
  给回的样子里没有随后别人的写（凭它再存 `ESTALE`）；改动之后存储要重新核对（`Restart`）时不重跑、不误报 `ESTALE`／`EEXIST`；目录句柄上盒里开着
  文件且攒着写时先写回再存、调用返回时已在存储上、关闭时不盖回；另一个设备号 `ESTALE`；存回原处用给的权限与属主、超过 0777 `EINVAL`。
- 浏览器 `tests/e2e/steps/99-display-shell-notepad.mjs`（页面与 frame 各 1 步，页面多 2 步）：右键第一项、载入脚本、标题与任务栏按钮、再开是同一个、
  键盘在正文、Tab 与 Esc 后的 Tab、Ctrl+S 存回 CRLF、别处改了自动重载、有改动时只说、问的三个答案（取消原样、覆盖、重新载入）、被删了问再存回、
  查找（找到后键盘在正文、选区是那段，正文里 Enter 到下一处不添换行、动了光标后 Enter 换行，F3／Shift+F3，点下一个键盘仍在正文，绕回、上一个、开着时 Ctrl+F 全选框里、找不到、框里与正文里的 Esc）、查找收起与开着时正文紧接上一栏与状态栏、状态栏一行高贴窗口底、要 120 × 120 时停在最小尺寸且两条栏不溢出、按钮都在栏里（对着旧代码败）、换行开关、关窗口的三个答案、名字是文本却有 NUL 的只说不开不下载、旧编码只读、太大的预览开头；
  页面里：桌面在 OPFS 上时存进去、再存不问；桌面在真目录句柄（`navigator.storage.getDirectory()` 下的目录）上时存了不问、● 消失、再存不问、
  快速“打一个字＋Ctrl+S”6 次之后磁盘上是最新的、● 消失（改之前败：少了后几个字）、盒里再改自动重载（对着改之前的代码败：存上了却问），
  只读挂上的一开就只读；没空间时写“空间不够”、文件原样；文件连同文件夹没了时直接写明文件夹已不在、不问（改之前败：先问）；1 MiB 的耗时。OPFS 上存失败（配额）没能在浏览器里注入，没测到。
  `99-display-shell-files.mjs` 里文本改为进记事本。本机 Chromium 153 五步合计约 7 秒；Firefox、WebKit 没在本机跑。

**盒里程序经 portal 来的**（第 2b 步，11-29）：盒里程序调 `org.freedesktop.portal.FileChooser` 的 `OpenFile`、`SaveFile`、`SaveFiles`
（[display.md](display.md)“会话总线与 portal”），出来的就是这个框。**谁来答**按先后：嵌入方用 `box.display.onFileAsk()` 登记了处理函数就是它
（框不出现）；否则外壳开着（`desktop`）就是这个框；都没有时立即答响应码 2，程序退回自己的对话框。登记与取消登记只管之后来的请求：开着的框照旧，
答案照样回给程序；取消登记时处理函数手上的请求答 2。frame 模式同样。选项照搬（`FileAsk` 就是 `PickOptions` 加 `ask`、`pid`）：`title` 空时用框
自己的标题，`accept_label` 去掉助记的下划线；发起程序最近得到键盘的顶层窗口（它没有就找父进程的）是框的属主，框盖在它上面、对它模态；那扇窗口已经
没了就居中、不属于谁。选了：路径（与筛选器下标）经 portal 变成 `file://` URI 回给程序；取消（按钮、Esc、关窗口、属主没了）答 1；保存时“已存在，
是否替换”框自己问。**作废**：程序发 `Request.Close`、退出或断开连接时框关掉，不再回任何东西；页面断开时在等的答 2。**上限**（`PORTAL_LIMITS.choosers`）：
同一发起窗口同时至多一个框（找不到窗口的按总线连接算），portal 引出的框全局同时至多 8 个；超出的、以及框开不出来的（窗口上已有别的模态框 `EBUSY`、
页面自己的窗口满 16 个 `EAGAIN`）立即答 2 并记内核日志（没有外壳的 `EOPNOTSUPP` 不记）。盒里的程序因此在页面上至多堆出 8 个框。
**令牌桶**（`PORTAL_LIMITS.chooserMs`，`portal.ts`，在 `display.bus.js`）：portal 引出的框每开一个从桶里拿一个令牌，桶深 8，每 500 ms 回一个；
没有令牌立即答 2。翻来覆去开关框的程序因此每秒至多开 2 个（起头 8 个）。拒掉的请求（没令牌、同窗口第二个、全局第 9 个）的日志每秒至多一行：
一秒里的第一个当场记，其余到这一秒满时并成一行，带最后一个的原因与“（N requests in the last second）”。嵌入方自己调 `box.display.pick()`
不过这个桶。框被拿掉之后后到的东西（起始文件夹查完了）什么都不做：文件窗口拿掉后 `show()` 不再登记监视（`window.ts`）。
评审的压法（8 条连接各 1250 次 `OpenFile`→`Request.Close`，Chromium 页面模式）改前改后：GC 后页面堆 1.3 → 120.0 MB ／ 1.3 → 1.7 MB，
浏览器 RSS 397 → 2366 MB ／ 401 → 741 MB（只起那 8 个 Python 进程各问一次就是 398 → 631 MB），最长任务 127 ／ 64 ms，
帧 234 帧 14.9 s ／ 293 帧 4.9 s（约 60 帧／秒），页面往返最长 3329 ／ 11 ms。
**开关框留下什么**（11-29 查，Chromium 153，强制回收两次后量，堆快照按种类比个数与大小）：嵌入方 `pick()` 再 `close()`，每轮 400 个：页面堆
1.77 → 1.92 → 1.98 → 2.00 MB、内核 Worker 1.79 → 1.91 → 1.93 → 1.92 MB，逐轮收敛；第 1 轮后与第 3 轮后的快照之间没有一种对象的个数随框增加
（页面净 +141 KB 里 60 KB 是编译出的代码、40 KB 是 Blink 哈希表扩容，个数不变；内核 Worker 净 +15 KB 里 12.6 KB 是代码）。以前记的“每个约 0.2 KiB”
是 V8 编译与表扩容的热身（当时的复现脚本自己还有一个随次数长的集合），不是框留下的。盒里程序经 portal：`OpenFile`、0.25 s 后 `Request.Close`、
每 520 ms 一次（在令牌桶之内，每个都开出来），5 轮各 120 个：内核 Worker 4.49 → 4.60 → 4.67 → 4.71 → 4.77 MB、页面 1.92 → 1.99 → 2.00 → 1.97 → 2.02 MB；
第 1 轮后与第 5 轮后的快照：内核 Worker 净 +428 KB 里代码 251 KB、Wasm 模块的原生代码 156 KB，其余 +21 KB 是代码附带的形状与反馈向量，
没有个数近 480 的对象（每个请求的记录、框的窗口与视图都没有留下；普通对象只多 11 个）。所以不改代码：增长来自盒里程序与内核代码的分层编译（代码有限，有顶），
这 600 个之内还没停。复现脚本不入库（要两个浏览器调试端口与堆快照，跑一次 10 分钟）。答案走同一个
`checkAnswer`（`pick.ts`），处理函数的答案也一样。接线在内核一侧：显示把自己（`pick(o, shown)`，`shown` 听到框的窗口号，作废时 portal 用显示的 `close()` 关它）经
`bus-gate.ts` 交给 `portal.ts`。`gzip -9`：`display.js` 45 462 → 45 499（+37，只这一个挂钩；之后框一出现就带默认标题 → 45 634；并上 6264512 的主干后 46 051，`DISPLAY_GZ` 定为 46 200；并上窗口贴边之后 46 937，定为 47 100；并上启动占位、全屏时不画任务栏与记事本最小尺寸之后 47 135，定为 47 300），
`display.bus.js` 12 873 → 13 158（接线、上限，`pick.ts` 的检查），`desktop.js`、`desktop.files.js`、`desktop.notepad.js`、`desktop.tasks.js` 一字节不变。
测试：单元 `session-bus.test.ts` 4 例（选项到 `PickOptions`、答案检查共用、作废与窗口没了与没有外壳、上限、谁来答的先后与切换，各自去掉实现时败过）、
`display.test.ts` 1 例（真显示接上桌面页面：盖在发起窗口上、同窗口第二个 2、页面的答案成为 URI、`Close` 关框、有处理函数时不出框）；
浏览器 `tests/e2e/steps/99-display-shell-portal.mjs`（89 那个 Python 客户，要框有属主时由 `sh -c 'python3 … & exec wlwin …'` 让 wlwin 当它的父进程；
页面中文、frame 英文，`SHOTS=<目录>` 时截“打开”“另存为”两张）：打开（标题与按钮字是程序给的、盖在发起窗口正中、选中文名的文件得对的 URI）、
同窗口第二个立即 2、Esc 取消、杀掉客户框消失、`Request.Close` 框消失且没有 `Response`、另存为（带名字、替换前问）、选文件夹、多选、换筛选器
（`current_filter` 对）、取消按钮、处理函数先答与停掉后回到框；`H5BOX_PORTAL_DEMO` 给了时 `portal-demo` 的 `open`（rfd 经 libdbus）与 `craft-save`（zbus）各选一次、取消一次。
`box.display.windows()` 里框的标题就是标题栏上的字（程序给的，或桌面语言的默认），从它第一次出现起：没给标题时显示自己按桌面语言（`ScreenInit.lang`）
取 `words.ts` 的 `PICK_TITLES_ZH`／`PICK_TITLES_EN`，与框的标题栏同一份（以前要等页面回一条 `title`，刚出现那一刻是空的）；单元测试在 `pick()` 返回前核，
步骤里由 `onWindows` 记下每个框第一次的标题，页面与 frame 都核。
本机（11-29）：Chromium 153 页面与 frame 各 1 步过（`99-display-shell-picker.mjs`、`89-display-portal.mjs` 照旧过），Firefox 155 页面过（frame 跳过：Playwright 进不去跨源 frame）；`portal-demo` 选一个文件得
`Some("/tmp/中文 文件#1 %?.txt")`（83 ms），取消得 `None`，`craft-save` 选与取消得响应码 0、1。
**“文档”“表格”“演示”“PDF”“图像编辑”用它**（第 3 步，11-30 起，候选包 `apps-sc1j-chooser.tgz`、“演示”随 `apps-sc3e2-deck.tgz`、“PDF”随 `apps-sc3f2-pdf.tgz`、“图像编辑”随 `apps-sc3o-photo.tgz`；做法在 [toolchain-rust.md](toolchain-rust.md)“选择框经 portal”）：五个程序的打开、保存、另存为经 portal 来问，
长得和记事本的一样，模态、盖在程序的窗口上、键盘归它；选的路径就是程序打开或写的文件，另存为里换了类型程序拿到那个类型（portal 的 `current_filter`）；Esc、取消不开任何东西。
**退回自己的框**：页面断开（`detach()`）后 portal 放掉名字（还有 `Response` 没发出时至多晚 500 ms，其间的调用它自己答 `ServiceUnknown`），程序启动或下一次要框时 `ServiceUnknown`；页面接着但没有桌面也没有处理函数时 portal 立即答 2；程序起时 `DBUS_SESSION_BUS_ADDRESS` 指到不存在的
套接字（没有总线）时连不上。三种情形下四个办公程序（“文档”“表格”“演示”“PDF”）都不挂住，改画自己的选择框（上面写着“系统的框开不出来”），本机 Chromium 里从按键到那个框画出来 0.4–1.3 秒（含每 0.1 秒一次的截图轮询），
在它里面键入路径回车能打开。嵌入方的处理函数一直不答：程序一直等（不设时限替用户取消，窗口照常能用）。“文档”“表格”“演示”：处理函数取消登记时那一个请求答 2，程序当作取消；
**取消要在框出现 300 ms 之后**：craft-dialogs 把更快的空回答当成 portal 没能显示，重问一次（上游的做法，测试里 Esc 前等 500 ms）。
**“PDF”不看时间**：它用了 WALI 门户补丁（`rfd-0.17-wali-portal.patch`、`craft-dialogs-wali-portal.patch`，其中 `rfd-0.17-wali-portal.patch` 现由 `pdfcraft.env`、`modeling.env`、`cadcraft.env` 与 `photocraft.env` 共用，见 [toolchain-rust.md](toolchain-rust.md#pdfcraft) 的 vendor 补丁），
按回复码判：答 1 多快都是取消；答 2（含处理函数取消登记的那一个）是 portal 不行，打开退回自己的框，保存、另存为经 rfd 再问一次 portal，仍不行才退回。
**“CAD”同样经门户**：`cadcraft.env` 启用 `rfd-0.17-wali-portal.patch`，打开与另存为由后台线程经 `rfd` → `libdbus-1` 调桌面选择框（筛选含 DXF、DWG 与 DWT；`Response(1)` 取消即恢复，门户返回 `2` 或无会话总线时程序不挂住、照常可用，但不设内置选择框回退；由 `99-display-cadcraft.mjs` 单独测试打开、另存为、取消与无门户/无总线情形，不走 `office-chooser.mjs`）。
消息框（`Save changes?` 之类）portal 没有，仍是程序自己的。
**“三维建模”也用它**（`modeling.env` 共用 `rfd-0.17-no-zenity.patch` 与 `rfd-0.17-wali-portal.patch`）：打开框筛选设计（`.sc`/`.scprt`/`.scasm`/旧 `.solidcraft`/`.json`）、工程图（`.scdwg`）与 STEP/IGES/STL/3MF/OBJ/GLB/glTF/DXF 等可导入格式；另存为框仅筛选设计（`.sc`、`.scprt`、`.scasm`、`.json`，旧 `.solidcraft` 仅支持打开、不出现在另存为筛选器中）与工程图（`.scdwg`），STEP/IGES/STL/3MF/OBJ/GLB/DXF 等交换格式由“导出”经 `pick_save` 按单一目标格式写出（桌面外壳 `open.ts` 与 `modeling.desktop` 不认领旧 `.solidcraft` 与归属 CAD 的 `.dxf`）。三维建模没有自带文件选择框，门户不可用（没有处理函数答 2，或没有会话总线）时写一条 stderr 日志并将其当作取消、不退回自带框也不挂住，窗口照常可用。
**“图像编辑”无内置选择框回退**：它同样按响应码判取消（`Response(1)` 不报错）与不可用（`Response(2)` 或 portal 断开返回 `ServiceUnknown` 时在状态栏提示错误，不挂死也不崩溃，不弹出自绘文件框）。
测试 `99-display-wordcraft.mjs`、`99-display-gridcraft.mjs`、`99-display-deckcraft.mjs`、`99-display-pdfcraft.mjs`（共用 `tests/e2e/office-chooser.mjs`；PdfCraft 另存为只提供 PDF 一种格式，跳过切换下拉）、`99-display-modeling.mjs`（Chromium 与 Firefox 的页面及跨源 frame 模式、`Ctrl+O` 经门户返回示例 STEP 并确认导入选项框后校验完整窗口标题与几何，以及先观测 `file_picker_busy === true` 后退订得 Response 2 与无总线匹配 stderr 失败日志两种门户不可用情形）与 `99-display-photocraft.mjs`（验证打开框精确 35 项筛选、打开→编辑→Ctrl+S→另存为切换格式读回像素、取消按钮、`Response(1)` 与断开 portal 后的状态栏报错）。

以后可加的（这一步不做）：~~另存为、打开对话框~~（11-29 做了，见“选择框”）、多标签、语法高亮、替换、打印、最近文件、给 agent 的接口、编码与换行的切换、改旧编码的文件
（要先问存成什么）、字号、跟着改名或移动的文件走（现在路径固定，改名后当作被删了）、没有 `createWritable()` 的浏览器里 OPFS 上的保存。

## 选择框

程序的“打开／保存／选择文件夹”框归桌面外壳提供，长得和文件资源管理器一个样（11-29 项目所有者定；三步里的第 1 步，第 2b 步把盒里程序经 portal 的请求接到它上，见下面“盒里程序经 portal 来的”与
[portal-chooser.md](portal-chooser.md)）。又一种**页面自己的窗口**（`kind: 'picker'`，同文件窗口：屏幕文档里的 DOM、截图里是占位色、计入 16 个），
内容是文件窗口（`files/window.ts`）带着 `pick` 的用法，代码在 `desktop.files.js`（`files/picker.ts`），第一个框开时载入；`desktop.js` 只多一个窗口种类的入口与视图的
`ViewHost.pick`。

```ts
const a = await box.display.pick({ kind: 'save', currentName: 'a.md', filters: [{ name: 'Markdown', patterns: ['*.md'], mimes: [] }], window: id });
// { paths: ['/root/Documents/a.md'], filter: 0 }，或 { cancel: true }
```

| 选项 | |
| --- | --- |
| `kind` | `'open'`、`'save'`、`'folder'`（必给） |
| `multiple` | open、folder 时 Ctrl／Shift 多选（save 忽略） |
| `title`、`acceptLabel` | 标题、确定的字；没给按 kind（打开／另存为／选择文件夹；打开／保存／选择文件夹），桌面语言的 |
| `filters`、`currentFilter` | `[{ name, patterns: glob[], mimes: string[] }]`，先用的下标（null：第一个）；没有筛选器不出下拉 |
| `currentName`、`currentFolder` | 保存预填的名字；从哪个文件夹开始 |
| `window` | 发起者的窗口号（模态），null：一扇普通窗口，摆在工作区正中（同新窗口的排法） |
| `app` | 发起者的名字：它上一次确定时所在的文件夹是下一次的起点 |

答案 `{ paths, filter? }`（盒里的绝对路径；有筛选器时带最后用的下标）或 `{ cancel: true }`。框自己不建文件、不读文件：程序拿到路径自己去开、去写。

**三种**：

- **open**：选中文件、或文件名框里是存在的文件时确定可用；双击文件即确定；文件夹双击、回车、选中后确定是进去；`multiple` 时文件名框写成 `"a" "b"`。
- **folder**：文件照常列出但发灰（`aria-disabled`）、选不中；确定的是选中的文件夹，没选中时是当前文件夹（“此电脑”上不可确定）。文件名框叫“文件夹：”，打路径是进去。
- **save**：文件名框预填 `currentName` 的最后一段（给的是路径 `../../etc/passwd`、`/root/.profile` 也只取名字；取完是空、`.`、`..` 当没给，`startName()`）、选中到扩展名之前；点一个文件把它的名字填进去。确定时：打的带 `/` 是路径（指向文件夹就进去，否则它的上级要在）；
  名字照文件窗口改名的核对（空、`.`、`..`、`/`、超过 255 字节，各说人话）；没有扩展名且当前筛选器的第一个模式是 `*.扩展名` 时补上（补上之后再核对一遍：253 字节的名字补成 257 字节的说太长）；是文件夹就进去；
  当前文件夹不能写（`files` 的 `writable`：只读挂载、要授予的挂载）就说明、不关框；已经有这个文件先问“已经存在。要替换它吗？”。
- 筛选：`patterns` 是 glob（`*`、`?`、`[...]`、`[!...]`，`]` 在集合开头算它自己），对整个名字、不分大小写；`mimes` 经文件层的扩展名表（`open.ts`）对上，`type/*`
  算这类的都行，表里没有的类型略过；一个筛选器既没有能用的模式也没有认识的类型时等于全部。文件夹总是列出。下拉换筛选器即刻重排；没有名字的筛选器在下拉里叫它的前三个模式（多的用“…”）。
  glob 不编成正则：先配第一个 `*` 之前与最后一个 `*` 之后的定长两头，中间两指针、失配只退回上一个 `*`（O(名字×模式)，不回溯）。
  每一遍筛（列一次目录、换一次筛选器）有 500 万步的预算（每个名字按长度扣、每试一个模式与每比一个类型至少一步，试一个字一步，集合每个范围多半步）：
  用完之后这一遍剩下的照常列出，宁可多列不卡页面。本机 Chromium 153（4 核、另有几批在跑，11-29 量，七遍取中位数）：最坏的几种
  （256 个存心构造的模式、256 个长度对不上的模式或 256 个对不上的类型 × 2000–30 000 个名字）一遍 27–53 ms，忙时单遍偶到 60–110 ms；
  正常的 200 个 `*.扩展名` × 5000 个文件 17–21 ms、用掉约 122 万步（× 10 000 约 38 ms）。
- 起点：`currentFolder` 是个存在的文件夹就用它；否则同一个 `app` 上一次确定时所在的文件夹（只在这个页面活着的时候记）；再否则 `~/Documents`，没有就 `~`。
  隐藏文件同文件窗口（Ctrl+H）。

**框里不做文件操作**：只在 save、folder 里给“新建文件夹”（建出来随即改名，同文件窗口）；不接系统拖入、外壳内部拖不进也拖不出（视图与侧栏、地址都不是落点）、
没有右键菜单，Delete、F2、剪贴板、撤销不做事；侧栏没有回收站。

**模态**（`display.ts` 里通用的“窗口 X 有一个模态的子窗口”，`PageWindow.over`）：给了 `window` 时框摆在那扇窗口正中（放不下按工作区收进来）、一直在它上面；
按那扇窗口（Wayland 客户的面、页面自己窗口的内容或框）或任务栏上它的那一格，是把框提到前面、给框键盘，框的标题栏闪一下（`ScreenWindow.modal.flash` 加一，
外壳据此闪）；那扇窗口收不到键盘与指针（Wayland 客户：显示不给它指针、焦点落到它就转给框；页面自己的窗口：屏幕把它的内容设 `inert` 并盖一层，按下转成对它的
`press`；键盘当时在它内容里的，屏幕先收到自己的元素上——浏览器随后会把焦点从 `inert` 的内容里拿走，掉到屏幕外面就没人再交给框，框的脚本晚到时丢过）；它框上的最小化、最大化、关闭按钮这时也只是把框提到前面并闪（`ScreenWindow.blocked`，外壳的 `Frame` 据此改走 `focused`）；嵌入方的 drop 与系统拖入落到它上面等于落到框上，框不接拖入，所以不落给谁；最小化与恢复一起；它被关掉或自己没了（客户销毁窗口、`close()`、页面断开）框跟着取消；框关掉后键盘回到它。一扇窗口至多一个模态的（再要 `EBUSY`）。
框有关闭按钮，没有最小化与最大化（标题栏双击也不最大化），能拖着改大小；有发起者时任务栏上不另占一格（发起者那格在框有键盘时也是按下的样子）。
外壳的框按钮带 `hidden` 时不再显示（之前 `all: unset` 盖掉了 `hidden`，大小固定的客户窗口也显示着最大化按钮）。

**取消**：Esc（地址栏、非空的搜索框里的 Esc 先归它们）、取消按钮、关闭按钮、发起者没了、显示从页面断开——都答 `{ cancel: true }`，不留悬着的 Promise。

**键盘与读屏**：框是 `role="dialog"`、`aria-modal="true"`、名字是标题；Tab 在框里转圈（后退、前进、向上、刷新、搜索、新建、排序、查看、列表、两种排法、文件名、
类型、确定、取消），回车在文件名框里是确定，Esc 取消；文件名框有 `<label>`。颜色、圆角、间距用文件窗口的变量与类（`--f-*`、`.f-btn`）。

**接口与安全**：`box.display.pick(options)`（`api/display.ts`）经内核的 `display pick` 到显示，外壳内部（记事本）走同一个调用，portal 直接调显示的 `pick()`；frame 模式进
`FRAME_DISPLAY_OPS`。页面答 `FromPage picked`，没给标题时显示开框时就按桌面语言起（`words.ts` 的 `PICK_TITLES_ZH`／`PICK_TITLES_EN`，与标题栏同一份）。选项当作不可信的输入（经 portal 它来自盒里任何程序）：

| 项 | 上限 | 超了或不对 |
| --- | --- | --- |
| 标题、按钮字、筛选器名、`app`；`currentName`；`currentFolder`；每个模式、类型 | 1024；255；4096；255（UTF-8 字节；长度已定的不数字节，超大的不整个过一遍） | `EINVAL`，说出是哪一项（如 `filters[0].patterns[3]`） |
| 筛选器；每个的模式、类型（照真实程序的量：办公套件、画图程序的打开框有一两百个） | 256；各 256 | 同上 |
| `currentFilter`、`window`、`kind`、`multiple` 的类型 | 下标在范围内、正整数、三种之一、布尔 | 同上；没有那扇窗口 `ENOENT` |
| 页面的答案 | 绝对路径、不含 NUL、至多 4096 字节（与 `openFiles` 等同一个 `filesPath`）；至多 4096 条，非 `multiple` 一条；`filter` 在范围内 | 不对就当取消 |

标题、按钮字、筛选器名只当文字放（`textContent`、`aria-label`、`<option>` 的文字）。Firefox、WebKit 的 frame 模式下够得着 frame 的盒里页面因此多了：弹出一个
选择框（它本来就能经 `files` 读写整个盒子，框只回路径，不多给权限），以及替用户回答一个框（`picked`）——经 portal 来的框那就是替用户给另一个程序选了路径；盒里的页面
等同盒里的程序，信任边界是盒子，没有新的边界。`WindowInfo.kind` 多一个值 `'picker'`；agent 的窗口清单里是 `File chooser window`。
按钮字长了在按钮里一行、放不下用省略号（`window.ts` 的样式，在 `desktop.files.js`），指针移上去时 `title` 给全文（放得下的不给）。**已知限制**（不改）：标题与筛选器名里的双向覆盖字符
（U+202E 之类）能让名字看起来反过来；盒里程序开的框会拿走盒里另一个程序窗口的键盘焦点。

**测试**：

- 单元 `tests/unit/shell-files.test.ts`“file chooser”一组（7 例）：glob（大小写、`?`、`[...]`、`[!...]`、开头的 `]`、不成的）、筛选（mimes、`type/*`、不认识的类型、
  空的等于全部）、补扩展名与名字的核对、打的路径、起点（给的、上次的、Documents、`~`）、选项逐项核对与上限及答案的核对、两种语言的字；“两个脚本”一组：
  `desktop.files.js` 有 `picker.ts`，`desktop.js` 没有它也没有它的字，且不过 28 000。`display.test.ts`“the file chooser”一组（3 例）：只在带桌面的页面上开、坏选项
  逐项 `EINVAL`、没有的窗口 `ENOENT`、`kind` 与布局、页面的答案（坏的当取消）、关掉与 detach 即取消；被挡住的客户窗口收不到拖入；盖在客户窗口上（正中、`EBUSY`、按下与键客户收不到、
  闪、任务栏、一起最小化、关框后键盘回客户、客户销毁窗口即取消）；盖在记事本上（页面的按下与键盘转给框、不移动发起者、关记事本先取消框）。
  `shell-notepad.test.ts` 多 3 例：另存为（排他新建、窗口改对着新文件、之后的保存在新文件上）、打开（有改动先问、取消就不选、不是文本的说明并留着）、
  筛选器过得了核对；文件连同文件夹没了的那例改为“说明后走另存为”。`agent-desktop.test.ts` 1 例。
  去掉显示里拦指针的一行、或去掉焦点转给框与发起者没了取消框，`display.test.ts` 这一组分别败 1 例、2 例（亲眼看过）。
- 浏览器 `tests/e2e/steps/99-display-shell-picker.mjs`（页面与 frame 各 3 步，页面多 1 步；`SHOTS=<目录>` 时多一步截中文图）：记事本的打开（打路径进文件夹、双击进
  子文件夹、选文件、确定、内容显示、键盘回记事本）、另存为（换名字、补 `.txt`、同名问替换、写进去了、窗口对着新文件）、三种取消；模态（正中、没有最小化最大化、
  任务栏不占格、记事本 `inert`、按记事本与任务栏按钮框到前面并闪、记事本与 `wlwin` 框上的三个按钮只让框闪、发起者不动、键到不了记事本）；`pick`：坏选项逐项被拒、`EBUSY`、发起者被关掉即取消、选文件夹（文件发灰选不中、
  没选时是当前文件夹）、多选、换筛选器（glob 不分大小写、mimes、都没用等于全部、答案带下标）、单选时 Ctrl 也只一项、长的确定字悬停给全文（对着旧代码败）、打路径、找不到说明、只读挂载上保存说明、
  坏名字说明、打的绝对路径补扩展名且框不建文件、detach 即取消与之后 `EOPNOTSUPP`；盖在 `wlwin` 上（客户收不到按下、键与 enter，客户关掉即取消）；只用键盘
  （Tab 转圈不出框、方向键与回车进文件夹打开文件、另存为打名字回车；整步把桌面“没人有键盘”的消息压后 60 ms：双击图标的这条晚于开记事本的调用时，
  显示先开记事本给它键盘、再听到这条把键盘拿走，`Ctrl+O` 落在桌面图标上、框不出来——整套回归 Firefox 败过的样子；
  本机不注入 Firefox 40 遍败 3 遍、注入 5 ms 起两种浏览器都败，`page.ts` 把词随调用补发之后都过；`99-display-shell-files` 文件窗口里双击文本那一处同理，词带文件窗口的 id，同样注入）。`99-display-shell-notepad.mjs` 的按钮次序与“文件夹没了”一步跟着改。
- 本机（11-29）：Chromium 153 这 10 步过；Firefox 155 页面 4 步过，frame 3 步只核对 `windows()` 与答案（Playwright 进不去跨源 frame，带原因跳过其余）；WebKit 没跑。
  记事本、任务管理器、`99-display-shell-files.mjs`、`91-display-shell.mjs` 在 Chromium 上照旧过。
- **数字**（`dist` 的原始 / `gzip -9`，之前是 int/b 的 e61af4b）：`desktop.js` 74 954 / 27 496 → 75 486 / 27 690（+532 / +194：窗口种类的入口、视图的 `pick`、
  记事本的两个参数；`shell-files.test.ts` 自己打的包 27 781 → 27 967，上限 28 000 没动）；`desktop.files.js` 61 559 / 22 558 → 71 928 / 26 055（+3 497 gzip：框、它的字、
  样式）；`desktop.notepad.js` 5 960 → 6 867（+907）；`display.js` 43 671 → 45 029（+1 358：核对、模态）；`screen.js` +191、`shell.js` +199、`h5box.js` +8、
  `kernel.worker.js` +14、`lite.js` +8、`agent.desktop.js` +49、`agent.js` +7（清单的那一行与工具说明）；`desktop.tasks.js`、`frame.js` 不变。框放进 `desktop.files.js` 而不另起脚本：它就是文件窗口加一条，
  另起要把 `window.ts`（约 22 KB gzip）再打一份。
- **数字·修复轮**（并入 int/c 之后，`gzip -9`）：任务卡的进度、失败、关闭钮与托盘按钮的样式（`CARDS_STYLE`；卡片本身留在主脚本，桌面的提示就是一张卡，
  不等按需脚本就要显示）、限额提示（`tasks.ts` 的 `limitNotice`，随任务管理器的脚本）、下载（读出与点链接）、
  外来文件与拖入的文件夹条目变成可读的样子（`engine.ts` 的 `incoming`，连同 `page-drop.ts` 的 `entriesOf`）挪进 `desktop.files.js`；
  主脚本里只留建 `<input type=file>` 并在手势里同步 `click()`、拖放事件里同步取条目（隔了 `await` 浏览器就不认）。下载不要手势，整段按需。
  `dist/desktop.js` 27 695 → 27 066，测试自己打的包 27 972 → 27 298（上限 28 000 没动），`desktop.files.js` 26 280 → 27 288。
  `display.js` 45 029 → 44 988（去掉显示一侧的英文标题、路径核对共用 `filesPath`、`activate` 的抬起合成一处）。
- **复核后的收尾**（并入主干与改名框的修复之后）：框与发起者一起最小化、一起恢复，藏起来的框不占键盘；预算把每试一个模式、每比一个类型算上；
  没有名字的筛选器叫前三个模式；记事本的“打开…”在上一个框的答案还在路上时不再丢键。测试：`display.test.ts` 多 2 例（一起最小化与恢复，两种发起者、
  两个方向；藏起时键盘给看得见的那扇），`shell-files.test.ts` 多 2 例（便宜的路也扣预算；筛选器的名字），`shell-notepad.test.ts` 多 1 例
  （答案在路上时再按照样再问、`EBUSY` 不说），浏览器步骤里两种发起者都走一遍一起最小化与恢复（任务栏、`update()`），都先看过它们对着旧代码败。
  探针（本机 Chromium 153，Esc 后等记事本拿回焦点立即 Ctrl+O）：旧代码两轮（25 遍、60 遍）里页面各丢 1 遍、frame 丢 2 遍与 0 遍，日志里丢的那一下
  比上一个框的答案早到约 11 ms；改后页面与 frame 各 60 遍不丢。`gzip -9`：`dist/desktop.js` 27 218，测试自己打的包 27 477（上限 28 000 没动），
  `desktop.files.js` 27 327，`display.js` 45 047。

以后可加的（这一步不做）：~~接盒里程序的请求（portal，第 2 步）~~（第 2b 步做了，见上）、~~“文档”“表格”改回走它（第 3 步）~~（11-30 做了，见上）、缩略图、搜索之外的过滤、收藏夹、最近位置、
框里的复制移动删除重命名、预览栏、在框里按类型下拉改名字的扩展名。

## 上限与安全

盒里的东西对页面不可信：

| 上限 | 值 | 超过时 |
| --- | --- | --- |
| 读的条目（applications 与桌面一共） | 512 | 后面的不读，日志一次 |
| 一个 `.desktop` 文件 | 64 KiB | 不读，日志一次 |
| applications 往下的子目录 | 3 层 | 更深的不看 |
| 名字、通用名、说明 | 256 个字符 | 截断 |
| 一个图标文件 | 512 KiB | 当没有（`null`），日志一次 |
| 等第一个窗口 | 程序跑着的时间合计 30 秒（它自己的程序载入、下载时计时停下，载完接着走） | 不再显示“启动中”（进程照跑） |
| 页面自己的窗口（文件窗口、网页窗口、任务管理器、记事本、选择框一共） | 16 | `EAGAIN` |
| 桌面上的图标 | 256，或放得下的格数 | 其余收进最后一格“还有 N 项” |
| 视图里一个目录显示的项 | 10 000 | 只显示按名字的前这些，状态栏说明；复制、移动不受它限制（分页列全） |
| 外壳订阅的目录 | 32 | 再多的不看（要按 F5） |
| 撞名时试的名字 | 100 个 | `EEXIST`，什么也没建 |
| 右下角同时的任务卡；收起的失败 | 4 张；20 条 | 多的等有位置再出现；再多丢最旧的 |
| 预览的文本、SVG | 256 KiB、2 MiB | 文本只显示开头并说明；SVG 只说太大 |
| 预览的图片 | 5000 万像素，或文件 64 MiB | 不读不解码，只说太大，可以下载 |
| 一次打开 | 8 项 | 多的不开 |

- 名字、说明只作文本放进页面（`textContent`、`title`），不拼 HTML；图标只作 `<img>` 的 `data:` 地址（PNG 看文件头，SVG 看内容），`<img>` 里的 SVG 不跑
  脚本、不取外部资源。嵌入页（不用 frame 时）的 CSP 要让 `img-src` 放行 `data:`，不放行时图标被拦、显示空白，名字照常（同客户画的光标）。
- `Exec` 只在盒里起程序，不经 shell，参数不展开；`Path` 只是盒里的目录。程序以 root 跑，同 `box.run()`。
- 桌面上的东西可以仿任何样子（同窗口的像素）：一个叫“设置”的启动器起的是什么，看的是盒里的文件。

## 数字

**体积**（`node scripts/build.mjs`，minify；gzip 是 `gzip -9`，字节；之前是合入之前的 8ed58f3，之后是 e1bd3a6）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js` | 94 425 / 34 422 | 95 153 / 34 617 | +728 / +195（四个方法、`onApps` 按语言再取） |
| `kernel.worker.js` | 468 468 / 160 090 | 470 445 / 160 653 | +1 977 / +563（盒里文件的窄接口：列目录、stat、读、复制、inotify 看目录；`spawn`；挂载表变化的钩子；四个调用） |
| `process.worker.js`、`frame.js`、`agent.js`、`lite.worker.js` | | | 0（逐字节不变） |
| `display.worker.js`（按需） | 2 382 / 1 173 | 2 382 / 1 173 | 0（压缩后的变量名有别，22 个字节） |
| `display.js`（按需） | 88 364 / 30 142 | 101 980 / 35 453 | +13 616 / +5 311（登记、解析、图标、启动与等窗口） |
| `screen.js`（按需） | 19 300 / 7 455 | 20 073 / 7 704 | +773 / +249（载入桌面、转消息） |
| `shell.js`（按需） | 6 283 / 2 520 | 6 618 / 2 642 | +335 / +122（`labels`、`tasks`、`decorate` 三个口子） |
| `desktop.js`（新，按需，只在要桌面时） | — | 13 882 / 5 399 | |
| `lite.js` | 26 106 / 9 918 | 26 790 / 10 106 | +684 / +188（`BoxDisplay` 多了四个方法） |

- 三个核心脚本里多的是接口本身（`h5box.js`）与内核给显示的窄接口（`kernel.worker.js`）：登记要读盒里的文件、起进程，显示模块只经 `host.ts` 碰内核。
  不用显示的人只多下载这两样（约 0.8 KB gzip），一行也不执行。
- 登记放在 `display.js` 里而不另做一个按需的脚本：它约 5 KB gzip，开了显示才下载；另起一个脚本要在内核 Worker 的平台里多一个载入口（核心脚本又大一点），
  用桌面或 agent 的人还多一个请求。
- 演示镜像多了 `sdl3-demo` 的条目、图标与 `/etc/skel/Desktop` 的链接（三个文件与它们所在的目录）。

**文件窗口这一步的体积**（同上的口径；之前是合入之前的 `main`，之后是这一步的分支 `ux/shell-files-fable`；括号里是 11-28 评审的 8580c13 上的数）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js` | 99 891 / 36 274 | 99 955 / 36 294 | +64 / +20（`openFiles`） |
| `kernel.worker.js` | 482 804 / 164 547 | 485 550 / 165 488 | +2 746 / +941（看目录连同它的上级、位置、挂载变化的听众、`files` 等调用、列目录不漏项的修正；收尾加的分页列、不覆盖的改名、分段复制、真实路径、能否改动。8580c13：483 988 / 164 943） |
| `frame.js`、`process.worker.js` | | | 0（逐字节不变） |
| `display.js`（按需） | 126 708 / 43 756 | 129 865 / 44 740 | +3 157 / +984（页面自己的窗口多一种、`openFiles`、目录订阅、键盘的消息、路径规范化） |
| `screen.js`（按需） | 26 700 / 9 723 | 28 184 / 10 165 | +1 484 / +442（外壳自己的元素、拖入的分流、键盘交给外壳的元素） |
| `shell.js`、`webwin.js`（按需） | 6 651 / 2 653、6 534 / 3 256 | 6 651 / 2 652、6 541 / 3 258 | 0、+7 / +2 |
| `desktop.js`（按需，只在要桌面时） | 14 599 / 5 705 | 68 002 / 24 831 | +53 403 / +19 126（8580c13：66 407 / 23 878） |
| `desktop.files.js`（新，按需，第一个文件窗口或第一次预览时） | — | 24 278 / 9 372 | （8580c13：21 158 / 8 176） |
| `agent.js`、`agent.desktop.js`、`lite.js` | | | +104 / +46、+185 / +71、+25 / +10（窗口清单的那一行、工具说明、`openFiles` 的拒绝） |

- `desktop.js` 里多的（压缩前的字节）：文件层 `shell.ts` 19.6 KB（其中样式约 8.5 KB）、视图 `view.ts` 13.2 KB、引擎 `ops.ts` 5.2 KB、文案 4.7 KB、
  图标 3.6 KB、扩展名表 3.0 KB、模型 2.0 KB，`desktop.ts` 自己从 14.6 KB 到 15.2 KB。桌面本身就要整个视图与文件层（图标、多选、改名、菜单、拖放、
  剪贴板、进度都在桌面上用）。
- **预算没达到**：原定 48 KB / 16 KB gzip 是估的，11-28 放宽为 gzip 不超过 22 KB；现在是 24.8 KB。账是这样的：评审时 23 878；评审要的修正（分页列全、
  排他创建与重试、分段复制、真实路径、只读源、失败卡的收起与入口、上级改名的提示、读屏器的角色等）加了 1 311，到 25 189；随后启动器的菜单并进
  文件层的菜单、详细信息排法的样式与按列排序挪进 `desktop.files.js`、桌面的提示并进任务卡的样式，减了 364，到 24 825（之后一处小修正 +6，现在 24 831）。试过在构建时压缩模板串里的
  CSS：压缩前少 1.7 KB，gzip 只少 0.17 KB（另一次实测反而多 0.1 KB：`rgb(255 255 255 / 9%)` 变成 `#ffffff17` 后重复的少了），不值得为它加构建插件，
  没采用。要到 22 KB 还差 2.8 KB，便宜的办法没有了，剩下的是把桌面平时用不着的挪进按需脚本、第一次操作或打开文件时再取：引擎（实测 −1.9 KB）、
  扩展名到 MIME 的表（实测 −0.4 KB）、任务卡（没量，估 0.5–0.9 KB）——三样都挪才刚够，每个操作多一个异步的口子，`desktop.files.js` 会到 12–13 KB
  （过它自己原来的 11 KB），两个脚本的总和不变。没做，留给定夺。（11-29 引擎与任务卡挪出去了，见下面“瘦身”。）
- `desktop.files.js` 在它原来的预算（32 KB / 11 KB）之内。
- 回收站与撤销（之前 f69d20b）：`desktop.js` 69 340 / 25 384 → 78 700 / 28 395（+9 360 / +3 011：引擎 `trash.ts`、撤销栈、两张图、文案、视图与文件层
  里的分支）；`desktop.files.js` 24 715 / 9 553 → 28 198 / 10 988（+3 483 / +1 435：回收站窗口的列与命令、读回收站），离它的 11 KB 只剩几十字节；
  `display.js` +57 / +29（`openFiles` 认回收站）、`kernel.worker.js` +78 / +4（`mkdir` 的 `mode`），别的不变。读回收站只在窗口里用，放在
  `desktop.files.js`（放在 `desktop.js` 里要多约 0.6 KB gzip）。
- 11-29 评审的修复（之前 12c7dd8）：`desktop.js` 78 700 / 28 395 → 81 623 / 29 425（+2 923 / +1 030：挂载、撤销认项与进行中、没搬回去、
  原位置未知的两种语言的文案，撤销记项与核对，清空与孤儿 info 的改动）；`desktop.files.js` → 28 293 / 11 051（+95 / +63：`Path` 的校验），
  过了 11 000 字节、仍在 11 KiB 之内；`kernel.worker.js` 487 239 / 166 177 → 488 298 / 166 585（+1 059 / +408：删除与改名前查挂载、`expect`）。
- 11-29 瘦身（之前 cbbc169 合并“此电脑”新图标之后，`gzip -9`）：`desktop.js` 33 057 → 27 272（−5 785），`desktop.files.js` 15 942 → 22 691，
  六个桌面脚本合计 73 165 → 74 128（+963：两边各要一份的小函数）。挪进 `desktop.files.js` 的：引擎（`engine.ts`，原 `ops.ts`、`trash.ts` 做事的部分）、
  任务卡片（`cards.ts`）与它们的字（`opWords`）。第一个操作：当即记下（次序与撤销都算它，什么也不丢），任务与卡片等脚本到了才有；视图里一选中东西
  就先取脚本。有操作在等脚本时桌面与文件窗口的光标是 `progress`，到了就恢复（正常网络下约 20 ms，不加卡片、不加定时器）。脚本没载入成功：给人看
  “文件操作没能载入，可以再试一次”（不是浏览器的原文），等它的任务不留卡片；下一次操作在地址后加 `?n` 重新取（浏览器把失败的 `import()` 记在
  模块表里，同一地址不再请求）；选中时先取的失败不出声。回收站放入时不再逐项 `stat`：记的是列目录给的类型、设备号与 inode 号，rename 带 `expect` 核对。
  上限由 `shell-files.test.ts` 守（27 800，拖影的评审修正提到 28 000，见下），量的是测试照构建参数自己打的包（当时 27 272），比 `dist/desktop.js`（27 005）略大。
- 11-29 瘦身的评审修正（之前 8dd42f4，`dist` 的 `gzip -9`）：`desktop.js` 27 005 → 27 373（+368），`desktop.files.js` 22 456 → 22 558（+102）（脚本失败的一句、
  等脚本的光标、按下的次序入栈、放入时被换掉的一句）。
- 11-29 拖影跟在指针底下（之前 c210a00，`dist` 的 `gzip -9`）：`desktop.js` 27 362 → 27 503（+141：抄那一项算好的样式；`shell-files.test.ts` 自己打的包 27 641 → 27 796，上限 27 800），`desktop.files.js` 不变（22 541）。
- 11-29 拖影的评审修正（之前 1dc4d4e，`dist` 的 `gzip -9`）：`desktop.js` 27 514 → 27 643（+129：拖影对读屏与键盘隐藏、指针被拿走与来源窗口关掉时的收尾），
  `desktop.files.js` 不变（22 558）。`shell-files.test.ts` 自己打的包 27 796 → 27 928，过了 27 800，上限提到 28 000：多的是拖影克隆与这次的收尾，没有能省而不别扭的写法。
- 11-29 任务栏不固定文件资源管理器、启动器不列它（之前 6d08a87，`dist` 的 `gzip -9`）：`desktop.js` 75 470 / 27 643 → 74 910 / 27 478（−560 / −165：
  按钮、它的样式与开窗口的分支、菜单项、`explorer` 这个词），`desktop.files.js` 不变（22 558）。`shell-files.test.ts` 自己打的包 27 928 → 27 764，
  没到 27 700，上限仍是 28 000。同一批里拖影去掉底色与边 +44 / +18：两样合起来 `desktop.js` 74 954 / 27 496，测试自己打的包 27 781。
  随后拖影再去掉键盘焦点的那一圈（+15 / +4）：74 969 / 27 500，测试自己打的包 27 786。
- 11-29 改名框装得下整个名字（之前 210e1d9，`dist` 的 `gzip -9`）：`desktop.js` 74 969 / 27 489 → 75 403 / 27 667（+434 / +178：`textarea`、
  量宽高、藏名字、粘贴的换行），`desktop.files.js` 不变（22 541）。`shell-files.test.ts` 自己打的包 27 786 → 27 966，上限仍是 28 000。
- 11-29 首屏包瘦身，不改行为（之前 6264512，`dist` 的 `gzip -9`）：`desktop.js` 73 873 / 27 709 → 69 796 / 26 667（−4 077 / −1 042），
  `desktop.files.js` 80 618 / 29 431 → 84 680 / 30 562（+4 062 / +1 131），别的脚本逐字节不变；`shell-files.test.ts` 自己打的包 27 963 → 26 877，上限仍是 28 000。
  挪进 `desktop.files.js` 的：问话框与它的样式、回收站放进／还原／永久删除的任务入口、拖影与详细信息列的样式、拖动与下载的几句字；它们的调用方都在这个脚本
  到了之后。按下就要应的留在首屏包：打开没有程序打开的文件（读开头认文本）、新建文件夹与文本文档的取名与创建，脚本晚到或到不了都照常做。
  删的：两份载入按需脚本的代码合成一份（gzip 后只省 4 字节）、三条与浏览器自带重复的 `[hidden]` 规则。
  这次量到的两点：gzip 会把相近的两份实现去重，合并重复代码往往只省几个字节，瘦身的先后按 gzip 后的边际量排、不看原始字节；
  esbuild 不摇掉模块顶层的函数调用（没用到的图标照样在包里），要摇得给函数标 `/* @__NO_SIDE_EFFECTS__ */`，且实参里不能有带插值的模板串。
  以下边际量与冷启动是放回那两样之前量的（测试打的包当时 26 444，放回后多 433，多在 `shell.ts`、`ops.ts`）。压缩后的边际量（去掉它包小多少）：`desktop.ts` 6.5 KB、`view.ts` 6.2、`shell.ts` 5.0（其中样式 1.6、菜单约 0.8）、`icons.ts` 1.8、`words.ts` 1.5、`ops.ts` 1.3、
  `open.ts` 1.1、`model.ts` 0.8、`client.ts` 0.5、`spots.ts` 0.4、`trash.ts` 0.25。演示站桌面页冷启动（本机 Chromium 153，空配置，两棵树交替 7 轮中位数）：
  画出（`state=ready`、启动画面消失）675 → 691 ms，桌面自己画出（`h5boxDesktop.drawn`）323 → 304 ms，两头范围重叠；演示页等两帧才报 ready，
  `desktop.files.js` 在那之前已被空闲预载，所以画出之前与预载之后传的都是 1.59 MB（未压缩，少 337 字节）。
- 12-08（12-07 初加，按解码核对裁去仅出预览的 4 种 RAW 后实为 27 项）`files/open.ts` 补齐 27 项非外壳预览图片与相机 RAW 扩展名到“图像编辑”的 MIME 映射（`gzip -9`）：`shell-files.test.ts` 自己打的包 `27 985 → 28 261`（+276 B），`dist/desktop.js` `28 032 B`；上限由 `28 000` 调至 `28 350`。
- `attach()` 到桌面画出来（两个启动器的镜像，本机 Chromium 158，4 核，同一个脚本两棵树各 8 轮，中位数与范围）：页面 48 ms（35–70）→ 56 ms（47–63），
  frame 50 ms（45–62）→ 54 ms（47–61）。多的几毫秒里有多读的一个目录（`~/Desktop`）与位置，和大了的脚本；两头的范围是重叠的。
- 不用桌面的人一个字节也不多下载（`desktop.js`、`desktop.files.js` 都是要桌面时才取）；用显示而不用桌面的多 `display.js`、`screen.js` 的那几百字节。

**用时**（“attach 到桌面画出来”：调 `attach()` 到桌面上每个图标的图都解码好之后的那一帧；“双击到窗口”：Playwright 双击 foot 的图标到 `windows()`
里有它的窗口）：

| 项 | 本机 Chromium 153（4 核，六轮） | 工作站 Chromium 153（门槛，各道同时跑，两轮） | 工作站 Firefox 155（同上） |
| --- | --- | --- | --- |
| `attach()` 到桌面画出来（两个启动器）：页面 / frame | 52–73 / 57–95 ms（其中列出程序 37–48 / 38–51 ms） | 47、73 / 53、63 ms | 51、98 ms / 够不着 frame，没量 |
| 双击 foot 到它的窗口：页面 / frame | 340–439 / 354–458 ms | 301、372 / 264、581 ms | 308、359 ms / — |
| Node（集成测试）：演示镜像里第一次 `apps()`（7 个程序，含复制 `/etc/skel/Desktop`） | 14.6、18.8 ms | 6.6、21.2 ms（集成那一道） | |
| Node：`launch('foot.desktop')` 到窗口 | 363、464 ms | 399、748 ms | |

WebKit 26.6 的记录轮（工作站，八个步骤文件同时跑）：`attach()` 到桌面画出来 299 / 487 ms，双击到 foot 的窗口 1 223 / 1 379 ms（页面 / frame）。
桌面出现不靠盒里起进程：列出与图标都是内核一侧读文件。双击到窗口的时间几乎都是 foot 自己起动（同 display.md“foot 的用时”）。

**关着时逐像素相同**：同一个嵌入页、同样的两个窗口（先后映射），b249512 的 `dist/` 与这一批合入之前的树（内容相当于 49d6829）的各截一张整页的图，Chromium 153 页面 DPR 1、DPR 2、
跨源 frame 三种都逐字节相同（本机三轮，一次性的核对，脚本不入库；两个窗口同时起时映射的先后不定，截图本来就会不同，所以让它们先后映射；浏览器步骤另核对关着时不载入 `desktop.js`、面板的标签与高度同以前）。

## 测试

- 单元 `tests/unit/desktop.test.ts`：组、注释、CRLF、后一个键算、四种坏文件；转义与列表；语言的次序与查找；`Exec` 的引号、转义、坏引号、未知字段码、
  `%F`/`%i` 不单独；字段码的展开（文件、地址、`file://` 互转与编码、`%i %c %k %%`、过时的码、三种 `EINVAL`）；登记（先后与 ID、子目录、Link、桌面的
  启动器、Hidden 盖住同 ID、TryExec、OnlyShowIn/NotShowIn、NoDisplay、读不成的条目与日志、上限）；`/etc/skel` 只给新家目录、删掉的
  不回来、链接失效的不出；图标（大小正好、SVG、最近的 PNG、`@2`、`~/.local` 靠前、pixmaps、路径、id、假 PNG、过大、坏参数）；启动（PATH、Path、
  家目录、环境、Terminal 进 foot、没有 foot、各种错）；等窗口（进程号、app_id、按 StartupWMClass、退出算失败）；桌面上的启动器起的窗口算谁的（链接、换名的拷贝、改过的）；看目录（订阅不说、变化合并（静下来 100 ms、一直不停时至多 1 秒）、
  没变不说、重新看、停了不看）。
- 集成 `tests/integration/desktop.test.ts`（Node）：演示镜像里 `enable()` 之前 `ENODEV`，列出与本地化，程序包的条目与 `/etc/skel` 的启动器，SVG 图标；
  `launch()` 的窗口带 `app`，别处起的按 `StartupWMClass`、对不上的没有 `app`；没出窗口就退出的日志（退出码与标准错误）；Terminal=true 没有 foot、
  Link、没有的程序、错的文件参数；`onApps()` 订阅不说、两个文件一次、桌面多了启动器、家目录挂 tmpfs。家目录挂卷：`enable()` 之前挂空卷有默认图标、
  删一个、下一个盒在 `enable()` 之后挂同一个卷（先看到镜像的默认、挂上后变成卷里的）；卷首次挂载时家目录没有桌面、之后再挂也有默认图标；
  默认图标的条目删掉（链接悬空）：页面听到重列 `~/Desktop`，桌面上没有它、文件窗口列着它，条目回来又有，名字不以 `.desktop` 结尾的悬空链接照常。
  foot（程序包带它的条目时）：在镜像里的位置、`/etc/skel` 的链接、条目原样、48 像素是 PNG、96 是 SVG、起 foot 的窗口是 `foot.desktop` 的、
  Terminal=true 的命令在 foot 里跑。
- 浏览器 `tests/e2e/steps/99-display-desktop.mjs`（点名 busybox、bash、foot、sdl3-demo 的镜像，跑完即删；程序包里没有 foot 的条目时带原因跳过）：
  关着时不载入 `desktop.js`、没有桌面的东西、面板同以前；页面与 frame 里两个启动器带图标与名字、双击 foot 出窗口与带图标的任务栏按钮、出窗口之前有
  “正在启动”、窗口框的按钮是中文；启动器点开、Esc、上下键、Enter 起 `sdl3-demo`；Shift+Tab 回到桌面、方向键、Enter；没出窗口的提示；四种坏选项
  `EINVAL`；嵌入方的选项（启动器只列 `apps` 里的、照它的次序，`strings` 换字，`--h5box-taskbar-height: 48px` 量成面板，最大化的窗口让出它）；
  DPR 2 下桌面图标取 96 像素（foot 是 SVG）；`sdl3-demo` 的条目挪走：桌面上不画它的链接、开在 `~/Desktop` 的文件窗口列着它，挪回来又画启动器
  （另一个悬空链接照常是文件）。Playwright 的 Firefox 对跨源 frame 既不能执行也不送输入：那里核对页面截图里的壁纸、第一个启动器的图、
  任务栏，与 `apps()`、`launch()` 出的窗口带 `app`，其余带原因跳过。
- 工作站的门槛（按改动，程序包 apps-dk1）：合入的树 e1bd3a6 一轮没有一次全过。类型检查、单元 409、Chromium 452、无程序包的 Chromium 3（这一步带原因
  跳过）全过；集成 1185 过 1 败、Firefox 422 过 1 败。败的两条都不是桌面的测试：Next.js 的 `next dev` 有一个请求 30 s 没应答（负载下的时限，
  清单里的第 2 次）、`56-lite` 的页面定时器晚了 306 ms（上限 100 ms，没查清）；归类见 [testing.md](testing.md) 的清单。这两道单独复跑：
  集成 1186（跳过 2）、Firefox 423（跳过 18）全过。WebKit 26.6 在合入的树上只跑这个步骤文件：8 过、0 败、33 跳过。
  合入之前这一批在自己的树上跑的：内容相当于 49d6829 的一轮全过；再早的一轮（相当于 31bf0eb）只有
  Firefox 的 frame 一步败（够不着 frame 的文档），改成看像素之后过。WebKit 只跑显示的 15 个步骤文件的记录轮（相当于 49d6829，15 个分片
  8 个同时跑）：69 过、0 败、41 跳过（都是已有的原因：Worker 没有 WebGL 2 与 WebGPU、无头的窗口没有焦点锁不住指针）；这一步四步都过（页面与
  frame 的 DOM、键盘、DPR 2 都核对了）。加了“名字当文本”之后（相当于 1376707）只跑这个步骤文件：Chromium、Firefox、WebKit 各 8 过 0 败。
- 文件窗口这一步的测试、数字、没自动测的与手测清单见“文件窗口”的“测试、数字与手测”。这个步骤文件核对任务栏上除启动器
  （与失败操作的入口）外没有固定的按钮、中文启动器菜单的第一项是“任务管理器”，要 foot，只能在有程序包的地方跑。
- 启动与任务栏的几条（11-29，评审后改过）：单元 `desktop.test.ts` 用假时钟钉住：首次载入拖 5 分钟、载完后仍有整 30 秒；每 20 秒 exec 一次的
  包装脚本在不载入的第 30 秒到期（改前永远不到期）；`env` 链第二次载入拖 10 分钟时不到期、载完只剩前面没用完的；到期后同一项能再起；占位了结的
  四种情形都当场让宿主 `off()`；宿主只认被启动的进程（子进程的载入听不见），`off()` 之后 1000 次 exec 谁也听不见、登记表为空；
  “下载不下来”的标记随“没出窗口”交出、后来载入成功就清掉，`spawn()` 被拒时随拒绝带出；两次读重叠时后开始的那次的结果不被先开始的盖掉；
  一个每次被看就报变化的目录（存储一直 `Restart`）一分钟里至多读 20 次（改前 600 次），真有变化 10 秒内仍说。`image.test.ts`：重试到头
  （网络或 5xx）是带 `unfetched` 的 `EIO`，按需载入的文件原样放过，别的失败是不带标记的 `EIO`。
  浏览器 `99-display-shell-launch.mjs`：程序包的下载被路由拖住时占位一直在、再点（点击与 Enter）不起第二个而占位闪动、窗口出来后再点是第二个窗口
  （页面与 frame）；路由断网时中文的“下载不下来”两种（`env` 起的与直接起的）、另一种失败“打不开”，原话在 `title` 与控制台；两个窗口里上面那个
  全屏时任务栏不画、另一个到前面或退出全屏就回来（页面与 frame）；空闲回调永远不来时，按假时钟第 2 000 ms 才取 `desktop.files.js`。
  这几步对着改前的代码都败过（预载那步是把时限去掉）。Chromium 连跑 3 遍、Firefox 1 遍（frame 的几步跳过）。
  体积（测试自己打的包，gzip -9）：`desktop.js` 27 138 → 27 378，`display.js` 46 937 → 47 093（`apps.ts` 在里面）。
  并上文件窗口、键盘与焦点几处与评审后的修正之后（候选 1115d3c，照测试的打法量，esbuild 压缩后 `gzip -9`）：`desktop.js` 27 441（上限 28 000）、`display.js` 47 135（上限 47 100 → 47 300）、`desktop.files.js` 32 508、`desktop.notepad.js` 6 868、`h5box.js` 37 137。
- 没测的：任务栏的时钟在页面不可见时不走表；Firefox 里 frame 模式的
  桌面 DOM 与键盘（Playwright 够不着，只看了像素与接口）；`build-foot.sh` 只跑过新加的三行复制，没有整个重编 foot（程序包里的 foot.wasm 是原来的）；
  “关着时逐像素相同”是一次性的比对，不在回归里。

## 分步与以后

1. **这一步**：登记与启动的四个方法、窗口对上程序、外壳的桌面模式、程序的条目与图标。
2. **网页窗口**（已做，见“网页窗口”）：内容是盒自己的服务经 Portal 给的页面，登记是 `Link` 条目。嵌入方给一个网址当程序的形态暂不做：
   盒子优先的用户是 AI，agent 看不进跨源的页面。曾在它之上做过应用包（v0.5.0、v0.6.0），文件管理改由外壳自己做之后连同包版的文件管理器删掉。
3. **文件管理由外壳自己做**（2026-11-28，见“文件窗口”）：`~/Desktop` 里的普通文件与文件夹上了桌面、双击按 `MimeType` 选程序打开、桌面与文件窗口
   共用一个视图。桌面图标的摆放与记住位置 11-29 已做（见“桌面图标的位置”）。回收站与撤销、任务管理器、记事本、此电脑与属性（11-29）已做；程序的“打开／保存”框归外壳
   （11-29 定，三步，见 [portal-chooser.md](portal-chooser.md)）：第 1 步外壳的选择框与记事本的打开、另存为已做；第 2b 步盒里程序经 portal 的请求由它来答也已做（见“选择框”）；第 3 步“文档”“表格”走它（11-30，候选包，随下一个版本）也做了。
4. **第一批盒里的图形程序**：编辑器、看图、浏览文件等真正的程序（GTK、Qt 不在盒里）带它们自己的条目。
5. **给 agent 的工具**（已做，与网页窗口并行）：桌面工具（窗口、截图、键鼠、窗口操作、列程序、按 id 启动）、输入的来源与仲裁、页面上“agent 在操作”的
   提示（见“agent 怎样用桌面”）。

以后可加的：启动器的搜索（`Keywords`）与分类、程序的 `Actions`、~~桌面图标自己摆位置并记住~~（11-29 做了，见“桌面图标的位置”；“自动排列”开关不做）、通知区、多桌面、触摸与手机布局、别的图标主题与 `index.theme`、
`Terminal=true` 用别的终端、DPR 变了重新取图标（现在接上时按当时的取）。

文件窗口以后可加的（这一步不做）：~~回收站与撤销~~（已做，见“文件窗口/回收站与撤销”；各挂载的回收站、自动清理、占用的统计、重做仍没做）、~~属性~~（已做，见“此电脑与属性”）、缩略图、侧栏的目录树、往子目录里搜、压缩与解压、“打开方式”的挑选、标签页、把文件拖出到
系统、~~从外壳拖进盒里程序~~（已做，见 [display.md](display.md)“拖放”；从程序拖回外壳与程序之间拖放仍未做）、位置上只读与要授予的标记（`places` 已经带着这两项，内核也答得出一个目录能不能改：在只读的目录里把剪切、粘贴、
新建、改名、删除变灰）、右键菜单的项带图标、嵌入方关掉内置的文件资源管理器的选项（主会话定了不加）。

网页窗口以后可加的（这一步不做）：截图里有网页窗口的内容、往它里面注入输入（都要靠页面里的脚本；页面与承载屏幕的文档同源时由
页面把 DOM 重画进图同 `capturePortal()`，合成的 DOM 事件 `isTrusted` 是 false，表单、焦点、输入法、默认动作都与真的不同）；标题随页面的
`document.title`；页面的图标；`launch(id, { uris })`；内容的服务器没起时窗口里的提示（现在是 Portal 的错误页）。

## 要用户定的

- 默认图标只在家目录还没有 `~/Desktop` 时复制一次：以后的版本内置了新程序，老用户的桌面上不会多出它的图标（启动器里有）；删掉整个 `~/Desktop`
  会恢复默认。要不要改成“新内置的程序给老用户的桌面补上”（得在家目录里记下给过哪些）。
- 网页窗口：不用 frame 时嵌入方的同意现在是 `attach()` 的 `web.links` 函数（每次启动问一次，收到条目的 id、地址、端口）。
- agent 的 `apps` 只列 `Application`，agent 发现不了 `Link` 程序（能 `launch()`，但不知道它在）；桌面的启动器列出全部 `Link`，指向别处、开不了的
  也列。要不要都改成只列开得了的。

用户定了的（11-24）：

- foot 的图标换成自己画的终端图标（8f3a273，程序包 `apps-dk1b` 起）。foot 发布包的图标是 CC BY-SA 4.0，不是 foot 的 MIT，不再带；经过见
  [third-party-programs.md](third-party-programs.md)。
- 11-24：嵌入方给网址的程序暂不做（见分步的第 2 步）。内置程序与网页做的程序走应用包的几条，11-28 起由“外壳自己做文件管理、删应用包这一层”取代。
- 11-29：任务栏不固定“文件资源管理器”，启动器菜单也不列它（只留“任务管理器”），文件窗口从桌面的“此电脑”进；取代 11-28 的“任务栏固定按钮”。
- 11-24：frame 模式下网页窗口默认开、同源（frame 的源上的页面够得着什么、给嵌入方的后果见“网页窗口/安全”）。
- 11-25：网页窗口现有的四种输入行为接受、不再改：Chromium 的 frame 模式下页面自己拿走键盘那一刻至多 1 个键进页面；屏幕还没被按过时开的
  窗口载入完才显示；点网页窗口的第一下只激活；还键盘时嵌入方的输入框收到一对 blur/focus（机制见“网页窗口”）。

先这样定了、可以改的：登记放在 `display.js` 里，不另做按需的脚本（见“数字”）。演示站的桌面页见下一节。

## 演示站的桌面页

站点的首页 `demo/index.html`（`/`）与 `demo/desktop.ts`（构建成 `demo/dist/computer.js`：`desktop.js` 这个名字是显示的桌面模式的）：打开就是一台电脑；原来的终端加面板的页面是开发者视图 `demo/dev.html`（`/dev.html`，页眉的 desktop 链接回到这里）。
它也是给嵌入方看的范例，只用公开接口：`boot()`、`box.enablePortals()`、`box.mount()`、`box.display.enable()`、`apps()`、`attach(el, { desktop, web })`。

- **启动画面**：深色底、名字与一条按步骤走的进度（启动系统、打开文件、准备桌面、画桌面；只有步骤，没有百分比：镜像与程序按需下载，
  页面量不到总量）。`attach()` 之后再要一次 `apps()`（桌面接上时自己要的那次先回来）、等两帧，桌面已画出，画面淡出。
  `document.documentElement.dataset.state` 是 `booting`、`asking`、`ready`、`failed`（测试等它）。
- **失败**说人话，下面一行给细节：浏览器缺 WebAssembly 或共享内存；页面没有跨源隔离（写明两个响应头，给网站管理员）；嵌在别的
  页面里；某个文件没下来（从错误里认出地址：脚本、镜像、`kernel.worker.js`）：错误里或再 `HEAD` 一次是 404／410 的说“服务器上没有，
  请联系网站的管理员”（不给重试），否则说“可能是网络的问题”。内核 Worker 跑起来后抛错（`ErrorEvent`，没有消息也算）是“没能启动”，不当成没下载下来。
  “重试”（重新载入）只给有用的：缺隔离头、浏览器不支持、嵌在别的页面里、文件 404 都不给。页面自己的脚本没下载下来时由 HTML 里的 `onerror` 说。
  文字行用 `text-wrap: balance`，不留一两个字单独一行。
- **镜像** `demo/desktop.h5img`（`scripts/build.mjs`）：程序包里的全部程序，`NAMED_ONLY` 的也装（图形示例、`wl-copy`、`wl-paste`、foot 与办公程序、三维建模、CAD、图像编辑、中文字体层），`wheels/` 里的 Python 包全装（12-08 用户定：演示站能装的都装，好用它找问题；用 `apps-sc3l-dnd` 是 12,293 项、203.0 MB，[architecture.md](architecture.md)“默认系统”）；`pdfcraft.desktop` 带 `MimeType=application/pdf;`，文件窗口双击 `.pdf` 自动用“PDF”打开；`modeling.desktop` 带 `MimeType=application/x-modeling;model/step;model/iges;model/stl;model/3mf;model/obj;model/gltf-binary;model/gltf+json;` 与 `Exec=modeling %F`（`src/display/files/open.ts` 同步映射 `.sc`/`.scprt`/`.scasm`、`.step`/`.stp`、`.iges`/`.igs`、`.stl`、`.3mf`、`.obj`、`.glb`/`.gltf`，双击直接用“三维建模”打开；DXF 归 CAD，不认领但程序内打开框照常导入；`%F` 一次传入多个文件时全部按独立标签页打开，已实测）；`cadcraft.desktop` 带 `MimeType=image/vnd.dxf;application/dxf;image/vnd.dwg;application/acad;application/x-acad;` 与 `Exec=cadcraft %F`（`src/display/files/open.ts` 同步映射 `.dxf`/`.dwg`/`.dwt`，双击直接用“CAD”打开）；`photocraft.desktop` 仅带外壳预览不了的专业图片/RAW 与 `.pcraft` 的 `MimeType`，PNG/JPEG/GIF/WebP/SVG/BMP/ICO/AVIF 双击仍走外壳预览且右键菜单不列“图像编辑”；在同一份合入含 CAD 主干的树上用只差 PhotoCraft 三个文件的 `apps-sc3n-cad.tgz` 与 `apps-sc3o-photo.tgz`（均不含 `node.jsexe` 与 `npm`）实测，加入图像编辑使 `demo/desktop.h5img` 净增 `+17,101,859 B`（`+16.31 MiB` / `+17.10 MB`，`244.65 → 260.96 MiB`，`9,612 → 9,617` 项）。没有程序包时只有 toolbox，桌面照样能用（系统图标、文件窗口、任务管理器、记事本）。
- **留得住的**：主文件夹 `/root`（连同 `~/Desktop`）是卷，存放处是页面源上的 IndexedDB 数据库 `h5box-desktop-home`（同名的卷 key；
  与开发者视图的 `h5box-demo-root` 分开）；别处每次从镜像重来。只存改过的内容（压缩的层，见 [volumes.md](volumes.md)）。
  另一个标签页占着时这一页的 `/root` 只在内存里，顶上一条提示。镜像的块另在 Cache API（`h5box-images`），不算主文件夹。
- **离开前**：卷要安静 1 秒（最迟 5 秒）才提交，页面转入后台时 box 自己立即提交一次（[volumes.md](volumes.md)“页面的生命周期”），
  刷新、关页却可能来不及。所以 `beforeunload` 里读 `box.volumesPending`（同步，不问内核）：有没落盘的改动，或有没存的记事本
  （`display.onWindows` 里标题以 ● 开头的 `notepad` 窗口），就请浏览器问“离开此网站？”；都没有不拦。浏览器只在用户用过的页面上问。
  卷没有调短安静时间的选项，不另加。
- **存不下时**：有没落盘的改动时每 2 秒问一次 `volumeStatus('/root')`，`error` 不空就用顶上的提示条说（配额满：“存不下了”；
  别的：“存储出错”；之后的改动只在内存里），一次提交成功后收起。
- **清掉重来**：地址末尾加 `#reset`（带没带查询串都一样，线上的 `?net=…` 不受影响）；`?reset=1`／`&reset=1` 照旧认。启动时先在
  启动画面上问（默认的按钮是“不清空”）；桌面开着时听 `hashchange`，不重新载入就把启动画面盖回来问，答“不清空”收起，答“清空”
  在这个标签页的 `sessionStorage` 记一笔再载入（box 随页面放开卷），下一次载入读一次就删、不再问；用不了 `sessionStorage` 时再问一次。
  地址里没有“答过了”：`#reset=yes`、`#reset=1` 之类都当成 `#reset`，一律先问。删库之前先拿卷的 Web Lock
  `h5box-volume:h5box-desktop-home`（等 3 秒，刚刷新的前一页随即放开，其间说“正在检查…”）：拿不到就是另一个标签页开着，不删，
  说明并给“再试一次”与“不清空，照常打开”。做完从地址里去掉 `reset` 参数与 `#reset`，其余逐字照旧，刷新不会再清。
- **欢迎文件**：新的主文件夹（启动时还没有 `~/Desktop`）在登记复制完 `/etc/skel/Desktop` 之后放 `欢迎.txt`（英文 `Welcome.txt`），
  双击由记事本打开；只放这一次，删了不再放。写到的程序名取 `apps()` 里的名字，镜像里没有那个程序就不写那一行。
  同时去掉镜像给开发者视图的终端放在 `/root` 的 `README.txt`、`demo.sh`（新主文件夹里只有桌面）。
- **盒里的网页**（12-05 用户定：只在隔得开的浏览器里开）：启动时与挂卷并行 `enablePortals()`（注册 `portal.sw.js`），接桌面前等它；
  页面模式下盒里的网页与本页同源，`web.links` 第一次被问时探一次：用 `box.portalUrl(1)`（没人监听，Portal 照样回一页带 DIP 的错误页）
  开一个隐藏 iframe，碰得到它的文档就是没隔开。隔得开（Chromium）才放行桌面的浏览器、网页窗口与应用窗口；隔不开（Firefox、WebKit）
  一律不开，顶上提示条说“请用新版的 Chrome 或 Edge”。探的那一下 Chromium 控制台有一行 502。
- **地址参数**：`?lang=zh|en`（默认 `navigator.language`）、`#reset`（或 `?reset=1`）、`?node=1`（盒里能跑 `node`、`npm`，同开发者视图；页面模式下的 Node 没有沙箱，所以要点名才开，12-08 起）、`?arm64=1`／`?arm64=interp`（开启 AArch64 用户态翻译／只解释，默认关，同开发者视图，镜像 `/opt/arm64/` 带示例程序）；网络的 `?net=`、`?relay=`、`?fetch=`、`&proxy=`、`&dns=` 与开发者视图
  同一份解析（`demo/network.ts`；桌面上没有分享按钮，`relay` 只让盒里的开发服务器认中继的域名）。
- **部署**：要 COOP `same-origin` 与 COEP `require-corp` 两个响应头（`scripts/serve.mjs` 照发）；`demo/` 整个目录一起上（页面、`dist/`、
  `desktop.h5img`；`portal.sw.js` 在根上，两个页面都注册它），程序包解在 `demo/apps/` 后再构建。
- **测试**：`tests/e2e/steps/99-desktop-page.mjs`（Chromium、Firefox）：画出、系统图标、欢迎文件与记事本（中英）、`?node=1` 时 `node` 能跑而不带时不能、刷新后还在、删了不再放、
  `?reset=1` 的两种回答、带 `?net=` 的地址加 `#reset`（启动时与开着时，地址逐字不变）、`#reset=yes`／`#reset=1` 也先问、
  另一个标签页开着时不删（等时说“正在检查…”）并再试一次、
  写完立即刷新被拦与存好后不拦、没存的记事本也拦（Playwright 的 `dialog`）、注入 `QuotaExceededError` 时的提示条与收起、
  1024×600 与 1920×1080 量任务栏与显示的输出、缺隔离头（没有重试）、`kernel.worker.js` 与 `screen.js` 下载失败与 404 的两种说法（404 没有重试）、
  每行不短于最长一行的四分之一、Worker 抛出没有消息的错误不当成没下载下来、重试；双击“浏览器”在地址栏打开盒里 `toolbox httpd` 的页面
  （Chromium 打开，Firefox 不开并出提示条）；
  有程序包时核对桌面上的终端与文字处理。打印冷启动与再次打开的耗时、字节。
- **启动时的请求**（11-30，Chromium 158，本机回环，每个请求晚答 D ms 当一个往返，[status.md](status.md)“嵌入方启动成本”）：`boot({ preload: 'desktop' })`（`demo/desktop.ts`）与
  `<head>` 里把 `screen.js`、`shell.js`、`desktop.js` 写成 `<script type="module" async src>`（`demo/index.html`；不用 `modulepreload`：WebKit 里没下成的预载重载也救不回）让整条链是：页面 → `computer.js` 与这三个脚本 → `kernel.worker.js`、
  `process.worker.js`、`display.js`、`display.worker.js` 与镜像头 → 画出，到 `data-state=ready` 冷 2.7–2.8、热 2.8–3.0 个串行往返（以前 9.7 与 8.8）；
  桌面镜像把启动要读的桌面条目与图标排在数据区最前（`DESKTOP_FIRST`），随第一次读回来，`display.enable()`、`attach()` 之后不再有读镜像的请求（以前两段，132,631 与 45,343 B）。
  12-08 桌面镜像装全以后索引变大（228,829 B），这一块超出第一次读 53,878 B，冷启动时内核另要一次；装全以后没有重量往返数。
  测试 `tests/e2e/steps/12-boot-order.mjs` 钉住请求的次序（`boot()` 返回时脚本都已发出、镜像头只发一次、`attach()` 不再发）。
  - 改前的链（产品代码 3cd52ff）：页面 → `computer.js` → `kernel.worker.js` 与 `process.worker.js`（并行）→ 镜像头 → `display.js`（`display.enable()` 时内核 `importScripts`）
    → 镜像的一段（132,631 B）→ `screen.js` → `shell.js` → `desktop.js` → `display.worker.js` 与镜像的另一段（45,343 B；并行），冷约 10 个、热约 9 个串行往返（热时文件都没变，仍各等一次 304）。
  - 量法：本机 4 核、Chromium 158，`scripts/serve.mjs` 前面加一层、每个请求晚答 D ms（只加延迟、不限带宽）；改前（主干 b7a8323）改后（加上这一批的五项：
    `attach()` 自己并行、页面先要镜像头、`boot({ preload })`、启动要读的排最前、给了摘要时头进缓存——演示站没给摘要，最后一项不在这些数里）交替各跑两轮，
    每轮每格 5 遍取中位数，格里是两轮的范围；往返数＝（D＝100 的中位数 − D＝0 的）÷ 100，含页面本身。A 是 `boot()` 完成，B 是第一条 `box.exec('echo hi')` 完成：

    | | D＝0 ms | D＝50 ms | D＝100 ms | 往返数 |
    | --- | --- | --- | --- | --- |
    | 桌面页到 `ready`，冷，改前 | 244–265 | 702–732 | 1219–1231 | 9.7–9.8 |
    | 同上，改后 | 227–243 | 364–369 | 511–516 | 2.7–2.8 |
    | 桌面页，热，改前 | 179–194 | 597–643 | 1063–1065 | 8.7–8.9 |
    | 同上，改后 | 162–179 | 295–312 | 462–463 | 2.8–3.0 |
    | 纯 `boot()` 完成（A），冷，改前 | 111–112 | 303–305 | 503–514 | 3.9–4.0 |
    | 同上，改后 | 115–116 | 258–259 | 408–417 | 2.9–3.0 |
    | A，热，改前 | 96–101 | 276–281 | 475–484 | 3.7–3.9 |
    | 同上，改后 | 84–88 | 228–231 | 376–382 | 2.9 |
    | 第一条命令完成（B），冷，改前 | 169–175 | 408–411 | 668–680 | 5.0 |
    | 同上，改后 | 171–180 | 367–368 | 562–575 | 3.8–4.0 |
    | B，热，改前 | 152–157 | 325–330 | 522–535 | 3.7–3.8 |
    | 同上，改后 | 135–136 | 272–276 | 421–448 | 2.9–3.1 |

    桌面页冷 13 → 11 个请求、1,515,807 → 1,341,329 B（镜像那两段共 177,974 B 并进了第一次读），热 11 个不变。D＝0 的数没有变差
    （纯 `boot()` 冷的 A 另跑 3 × 15 遍交替：改前 110／113／114 ms、改后 108／114／110 ms）。
  - `<head>` 里三个脚本写成预载标记与写成模块脚本一样快（Chromium 158，本机，D＝100 ms，冷，各两组 5 遍的中位数）：`<link rel="modulepreload">` 499、512 ms，
    `<script type="module" async src>` 496、523 ms，都不写 539、582 ms（HTTP/1.1 下一轮并发超过 6 个连接，多等一轮）；用模块脚本是为了 WebKit（[testing.md](testing.md) 偶发清单“预载标记”一条）。
  - 剩下的 3 个往返：页面 → `computer.js` 与 `<head>` 里的三个模块脚本 → `kernel.worker.js`、`process.worker.js`、`display.js`、`display.worker.js` 与镜像头（都是 `boot()` 里才发得出的）。
    推断、没量：再给 `process.worker.js`、`display.js` 与镜像头各加一行 `<link rel="preload" as="fetch" crossorigin>`，它们能与 `computer.js` 同时发出，到 2 个；
    `kernel.worker.js` 是 Worker 的脚本，没有预取的办法。Firefox、WebKit 没量。
- **数字**（本机回环、4 核，11-29，`scripts/serve.mjs` 不压缩）：冷启动（空的浏览器上下文）到桌面画出 Chromium 约 0.6 s、Firefox 约 1.0 s，
  下载 1.39 MB（`kernel.worker.js` 0.49、镜像的头与索引等 0.43、`display.js` 0.13、`computer.js` 0.11 MB）；再次打开 0.5–0.6 s，几乎不下载
  （304；Firefox 0.26 MB）。第一次开 WordCraft 再取镜像里约 36 MB（窗口先出、内容随后，回环上 2.2 s 取完），foot 约 2 MB；块进 Cache API，
  之后不再下载。`computer.js` 110,676 字节（gzip -9 40,305），比开发者视图的 `main.js`（455,931）小：不带 xterm 与面板。
