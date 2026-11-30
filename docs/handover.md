# 交接：主会话手上的活与做法

给临时接手的 agent。项目本身从 `CLAUDE.md`、`AGENTS.md` 读起；这里只写那两份里没有的：现在停在哪、接下来做什么、
等用户定的事、合入／回归／部署／发版怎么做、红线、没排期的待办。写于 11-30（东八），之后以 git 历史与 `docs/status.md` 为准。

## 1. 现在停在哪

<!-- 状态：接手后先核对这一节，再往下做（写于 12-01 06:43） -->
- **主干 `main` 与开发分支是同一个头**（产品代码到 `034b91a1`，其后只有文档；12-01 06:32；`git log --format='%h %s' -3 origin/main` 核对；开发分支随会话换名，
  这一个会话用 `claude/cool-maxwell-416xei`）。v0.7.0 之后、下一个版本要带的三项都合入了：`a422727c`“启动更快”（第 2 节第 1 项）、
  `d005a88d`“文档”“表格”的打开／保存框走桌面的选择框（第 2 项）、`fb83b04c`“重编程序包时一起做的”（第 3 项；`8f623ad5` 是连带查出的盒里 Node 导出密钥带出整块缓冲区的修正）。
  12-01 用户又定了三件跟这一版（第 2 节第 5 项），都进了主干：`85545e2d`“文档”导出 LaTeX 的头一行、`5f9bdc83` 盒里 Node 的 WebCrypto 做“甲”、`034b91a1` frame 模式键盘交接的根治。
  **程序包现在是 `w10/apps-sc2b.tgz`**（与 v0.7.0 的 `apps-sc1j.tgz` 差 12 个文件，`third-party-programs.md`“候选包”）：仓库里终端、Python、盒里 Node 的密码学与两个办公程序的测试要配它；
  工作站回归与预览站默认的包 12-01 06:05 换成了它（改前的脚本是 `regress.sh.bak-sc2a`、`preview.sh.bak-sc2a`），不必再带 `H5BOX_APPS`；本机的 `demo/apps` 也要是这个包的。
  环境的停止检查要求未推的提交都推上去，所以没过门槛的提交也会先在开发分支上，`main` 只快进到过了门槛的那个提交。
  往前，产品代码改在 `3cd52ff`（选择框开出来拿不到键盘的修复；再往前是 `0eb9d95` 输入法删字、`a73889e` 的报错文字、`2228a09` 读快照的修复），其后只有文档。
  v0.7.0（标签在 `c59c531`，11-30 04:36 发布）之后已进主干的：Node 兼容道（net、TLS、Worker、子进程、
  vm 间接 eval）、去掉键盘切换窗口（`Alt` 一律给程序）、外壳调用与键盘词的次序修复、frame 模式键盘交接漏键的修复、桌面“位置”图标
  去重与 `desktop.places`（改名、不列）、手机软键盘的回车／方向键／退格（真机验过打字、退格、回车、中文，第 2 节末）、盒里读一个别处正
  整体替换的文件不再得 `ENOENT`／`EIO`（完整 box 与精简 box，`docs/local-dir.md`“缓存与外部修改”）、页面不在安全上下文里
  （普通 http 的局域网地址）时报错说清是地址的问题、输入法删它提交过的字成退格（读源码得出的一处，没有真机现象；改后用户在手机上回归过）。
- **最后一轮门槛**（数字在 `docs/testing.md` 门槛表的最后六行，`46b1125` 起）：接手后两轮整套都不是全绿，败的都查清了：
  `46b1125` 那轮 Firefox、不带程序包各 1 步，`f4e6e75` 那轮 Chromium 1 步，是测试自己的两处竞争（偶发清单“查清（测试自己的时序／读法，已改，11-30）”两条，
  修正 `8df58a8` 一批与 `3fff48d`）；`f4e6e75` 那轮 Firefox 11 步是已知的内容进程崩溃，整道重跑过。候选 `2228a09`
  （读快照的修复）按改动全过。最后的候选 `a73889e` 第一轮赶上 Windows 宿主的 `explorer.exe` 占满处理器：各步慢一倍，三条计时断言超线，
  另有一次已知的 Firefox 崩溃（`docs/testing.md`“失败的归类”里“机器，不是树”一条）；宿主恢复后同一棵树补跑 Chromium 与 Firefox 两道全过。
  `0eb9d95`（输入法）按改动：只有 Chromium 的 `99-display-shell-picker`“只用键盘”一步超时过一次，补跑过；它是外壳的一个真问题
  （选择框的脚本晚到时拿不到键盘），`3cd52ff` 修了（`docs/testing.md`“查清（产品的问题，已修，11-30）”一条）。
  18:07 重启了 WSL（第 6 节），机器快了约四分之一；重启后头一轮露出一条测试自己的毛病（`99-display-shell-portal` 连着要选择框，
  撞上门户的限流），`7547382` 改了。此后各轮的用时不要和 11-21 到 11-30 之间的直接比。
  `a422727c`（启动更快）三轮：候选败在单元一条（多加的方法），修正后拦截道全过，合入的一轮集成 1 条是测试自己量内存的量法（已改）；
  WebKit 记录道查出并改掉两处产品的问题（预载标记、重复导入），另有时钟被拨与进程起不来两类与树无关的（`docs/testing.md` 偶发清单 12-01 的四条）。
  `533b3168`（重编程序包那一批与两处小修，程序包 `apps-sc1j-tc.tgz`）一轮全过。`d005a88d`（办公程序走桌面的选择框，程序包 `apps-sc2a.tgz`）跑的是**整套**，
  六道拦截道第一遍全过。`5f9bdc83`（WebCrypto 甲与 LaTeX 头一行，程序包 `apps-sc2b.tgz`）也是整套，六道拦截道第一遍全过（门槛表末行）。
  `034b91a1`（键盘交接的根治）同样是整套、六道拦截道第一遍全过（门槛表末行）：**这一轮是下一个版本定版候选的整套回归**，其后只加文档与 `tools/release/` 的话不必重跑。
  它用的 `node.jsexe` 是回归缓存里与 `5f9bdc83` 那一轮同一个键的那一份（sha256 `21d276cd…dd9edd`）；`tools/release/` 的 `NODE_COMMIT`／`NODE_SHA256` 已钉到它（`NODE_COMMIT=034b91a`）。
- **演示站**：线上跑的是主干头 `c7ad9bd3` 的构建（12-01 04:55 换的，用户说换；产品代码到 `d005a88d`，程序包 `apps-sc2a.tgz`）：预览站的自检、浏览器检查与巡览全过，
  替换停机 2 秒，替换后的验证两遍 `verify: ok`，线上的 `main.js`、`desktop.js`、`screen.js`、`display.js`、`shell.js` 与三个 Worker 脚本同本机按主干头构建的逐字节相同。
  之后进主干的（WebCrypto 甲、LaTeX 头一行、键盘交接的根治）线上还没有，换站先问用户（12-01 06:32 问了，等答复）。预览站 current＝`site-c7ad9bd`、previous＝`site-edc9f48`；回退位 `demo-src-prev` 是 `edc9f48`
  的构建；`demo-src-v030` 任何时候都不动。`preview.sh` 默认的程序包 12-01 改成了 `apps-sc2a.tgz`（改前的一份是 `preview.sh.bak-sc1j`）。
- **授权**：工作站的 ssh 授权是按会话给的，接手的会话要请用户重新授权（经用户配的 SSH 连接器申请：给用户授权页的链接，
  批了才能用，一次一天；到期时间记在 `AGENTS.md`“项目记忆”的环境一条）；用户的 Windows 主机（发版用）每次单独授权。

## 2. 接下来：下一个版本

用户 11-30 20:31 定，下一个版本带上下面三项（当时还有可挂载的 `.h5img`，20:57 改定暂时不做；版本号发版时请用户定；主会话的理解是不再单发只含现有改动的小版本，已向用户说明）。
分几批做，一批一个子代理，只改不提交，主会话审过提交、过门槛（第 5 节）；工作站上一次只跑一个吃 CPU 的，同时至多三批。

1. **启动更快**（做完，12-01 合入主干 `a422727c`）：`docs/status.md`“接着做与待定”启动成本一条的五处，量法与前后的数在同一文件的
   “嵌入方启动成本”；页面要提前载入脚本时用模块脚本、不用 `modulepreload`（README“在页面里使用”）。没做的：frame 模式里页面预取镜像开头、
   `exportSnapshot()` 指定排最前的路径、Firefox 与 WebKit 的启动时间没量。
2. **“文档”“表格”的打开／保存框走桌面的选择框**（做完，12-01 合入主干 `d005a88d`；程序包 `w10/apps-sc2a.tgz`）：`docs/portal-chooser.md` 第 7 节第 3 步——libdbus 的客户库、
   rfd 与 zbus 的补丁，两个程序绕开选择框的补丁删到只剩必要的，重编；候选包 `w10/apps-sc1j-chooser.tgz`（只换 `wordcraft.wasm`、`gridcraft.wasm` 与两个桌面条目），
   并包时用它的四个文件；发版输入里多的（libdbus 的源码包、`rfd` 的 crate、两个程序新的 crate 清单）与 `components.tsv` 的 `cargo`／`pin` 行都备好、改好了（[第三方清单](third-party-programs.md)“出附件”）。
   连带查过办公程序二进制里上游名字的残留（默认主题名去掉了，LaTeX 导出头一行与只在 Nightly 渠道出现的话不动）与品牌许可文件（是商标条款，程序包不带）。
3. **重编程序包时一起做的**（工作站）：`docs/status.md`“要在工作站重编才能修的问题”①–⑥ 与本文件第 9 节“下次重编程序包时”——
   做完，12-01 合入主干（`fb83b04c`；候选包 `w10/apps-sc1j-tc.tgz`，`third-party-programs.md`“候选包 apps-sc1j-tc”）：`pidfd_open`、`preadv2`／`pwritev2`（工具链 `sc2`、内核实现、重编
   Python 带 `libc_ver`）；镜像默认时间与三份 fontconfig 缓存；带 `--resize` 的 `gles2-demo`；终端留边（`pad=6x6`）。
   盒里 Node 的 WebCrypto 缺的算法与批量生成密钥慢——查清了（`docs/compat/node-misc.md`“C 侧问题清单”第 2、3 条），
   其中一个真 bug 已修（`8f623ad5`），做到哪一档等用户定（第 3 节）。
4. **收尾**：并包（`w10/apps-sc2a.tgz`）、回归默认换包、整套回归（`d005a88d`，第 1 节）、发版准备都做了：`tools/release/` 改到了“下一个版本叠在 0.7.0 上、
   程序包 `apps-sc2a.tgz`”（版本号不写在脚本里，是 `release.sh` 的参数），12-01 在工作站 `w53-r-release/` 预演过（先按 `apps-sc2a.tgz`，程序包换成 `apps-sc2b.tgz` 后又预演一遍，见第 5 项；三步都过、两遍逐字节相同；输入留在 `w53-r-release/inputs`，
   [第三方清单](third-party-programs.md)“出附件”的预演一条）。余下：预览站、演示站跟着换（替换线上先问用户；12-01 往预览站目录传源码包被权限检查拒了，没有绕，等用户说可以再做）；
   发版（第 7 节，版本号与时间等用户定）。
5. **12-01 04:41 用户又定了三件，都跟这一版**（各一批子代理做，主会话审、提交、过门槛）：
   - **盒里 Node 的 WebCrypto 做“甲”**（做完，12-01 06:06 合入主干 `5f9bdc83`；`docs/compat/node-misc.md`“C 侧问题清单”第 2、3 条）：找素数的筛的补丁进原生库的配方并重编
     `node-native.wasmlib`、异步的 RSA 生成交给宿主的 WebCrypto（私钥在盒外生成这一处取舍，报给用户之后用户定的甲；审查时限到 1024–4096 位：更大的原生库用不了）、
     AES-KW、TurboSHAKE／KT。乙、丙不做，`process.versions.openssl` 不改。
   - **“文档”导出 LaTeX 的头一行换掉上游的名字与网址**（做完，同时合入，`85545e2d`）：换成 `% Written by Documents (based on the open-source project WordCraft).`
     （字是主会话拟的，已报给用户）；重编了 `wordcraft.wasm` 与 `wordcraft-cli.wasm`。
   - **frame 模式键盘交接剩下的一种漏键根治**（做完，12-01 06:32 合入主干 `034b91a1`；`docs/desktop.md`“键盘交接”与“测试与数字”，`docs/status.md`“启动、任务栏与键盘的已知限制”写了还剩的情形）：
     嵌入页的 `keyboard` 消息带时钟读数与手势的时刻，屏幕与自己最近一次按下的时间戳比；公开接口没改，旧版本的嵌入页退回原来的判定。
   前两批的程序文件并成了 `w10/apps-sc2b.tgz`（并包脚本在工作站 `w53-pack/pack2.sh`），回归与预览站默认的包已换，整套过了（第 1 节）。
   `tools/release/` 也跟着补齐了（12-01 提交）：原生库的 `pin` 行与构建记录、`cargo wordcraft`／`wordcraft-cli` 指到 `85545e2`、`PATCHES_COMMIT=5f9bdc8`、`NODE_COMMIT=034b91a`，
   三个模板里 WordCraft 命令行版与桌面版同一次构建；在工作站 `w53-r-release/` 用 `apps-sc2b.tgz` 再预演过：三步都过、没有 `FAIL`、两遍逐字节相同，输出留在 `out-3`，输入在 `inputs/`
   （[第三方清单](third-party-programs.md)“出附件”末尾的两条）。**余下只有要用户点头的**：演示站再换一次；发版（第 7 节，版本号与时间）。

已了的与备查：

- **手机输入的真机回归**：用户 11-30 20:31 回话，Android 的 Edge 上打字、退格、回车、中文都正常（带 `0eb9d95` 的构建；那一处要对付的现象
  这台手机上本来没有）。15:38 那次是“终端”里打命令、回车、进出 Python。方向键、记事本与改名框没逐项报，iPhone 没测。
- **“位置”图标的说明**：用户说自己转告下游（11-30）。要点：同一个存储只列一次；两个不同挂载同名时各显示完整路径；
  `attach(el, { desktop: { places: { '/mnt/data': '资料', '/mnt/cache': false } } })` 改名或不列，默认不变，`false` 只是不列、目录照常进得去；
  桌面的主文件夹固定是盒里的 `/root`，“~”做成别处的卷时它就是一个普通位置；下一个版本带上。
- 手机怎么连（11-30）：演示站的三个端口只发布在工作站的回环上（`docker port h5box-demo`），WSL 是 NAT 模式。用户让加了转发：
  Windows 主机上两条 portproxy，把以太网地址与 ZeroTier 地址的 8080 转到本机 `127.0.0.1:8080`（WSL 的本地转发再到容器；照主机上
  原有 2222、7800 的做法监听具体地址，不监听 `0.0.0.0`，免得压在 WSL 自己的回环监听上），防火墙规则 `h5box demo (TCP 8080)`
  只放行本地子网；网关与中继没有放出去。手机开 `http://<主机地址>:8080/`。**普通 http 地址不是安全上下文**，页面不隔离、起不来
  （桌面页报 `the page is not cross-origin isolated`）：Android Chrome 在 `chrome://flags/#unsafely-treat-insecure-origin-as-secure`
  里填这个地址并重启浏览器（桌面 Chromium 158 用同一个开关实测能起到桌面）；也可以接线用 `chrome://inspect` 的端口转发开
  `http://localhost:8080/`。iPhone 的 Safari 没有这个开关，要一个它信得过的 HTTPS 地址（反向代理或隧道），还没做。
  撤销：`netsh interface portproxy delete v4tov4 listenaddress=<地址> listenport=8080` 两条，`Remove-NetFirewallRule -DisplayName 'h5box demo (TCP 8080)'`。
- 此后每批改了代码的提交进主干，演示站照第 6 节跟着换（替换线上先问用户；11-30 两次都是用户说换之后做的）。

## 3. 等用户定的事

- 下一个版本的版本号与发版时间（主会话的倾向：`v0.8.0`，有新功能、重编了程序包）。12-01 再问过，还没答复。
- 按改动的门槛要不要带上 WebKit 记录道（只跑计划里的步骤文件、只作记录）：`8df58a8` 那一轮带了，29 个步骤文件 291 秒、与别的道同时跑，
  整轮没有变长；不带的话，只在 WebKit 败的测试毛病要到发版前的整套才看得到（这次攒了三类 23 条）。12-01 再问过，还没答复。
- **12-01 04:41 定了的**：盒里 Node 的 WebCrypto 做甲、跟这一版；演示站换（04:55 换了）；frame 模式键盘交接剩下的一种漏键现在根治；LaTeX 导出的头一行换
  （这三件见第 2 节第 5 项）。libdbus 取 Academic Free License 2.1 没问题。上游的品牌许可文件**不放进程序包**（“能不放就不放，或者简要一句话，体积优先”：
  随包的 `THIRD-PARTY.md` 里用一句话说明它是商标条款、在上游源码归档里，收尾时补）。余下的五条兼容道（Node 的 data；npm 的 web、data；CPython 的 proc、rest，
  任务书在 `docs/tasks/`）往后放。开发分支上放不放没过门槛的提交由主会话定：照现在的做法（先推开发分支，`main` 只快进到过了门槛的）。
- 定了的（11-30）：手机端的附加键栏（Tab、Esc、Ctrl、Alt）与只移动选区的光标操作（空格滑动、触控板）暂不考虑；可挂载的 `.h5img`
  （字体层做成能直接 `mountImage()` 的镜像随 release 发）暂时不做；
  下游的挂载配置那一问（反馈里重复的两项是同一个目录还是两个路径）由用户转告时一并问。

## 4. 用户定下的工作方式（长期有效，`AGENTS.md`“项目记忆”里也有）

- 后续任务由主会话主动推进，用户盯着、有问题会说；**大的决定与发版要用户点头**。回复用中文。
- 额度紧：主会话只做计划、把关与合入，长上下文的执行交给便宜的子代理；子代理**只改不提交**（它们的提交会被权限检查拒绝），
  主会话审过后提交。某个动作被权限检查拒绝：不换写法、不换人绕过，报给用户。
- 取舍：守住盒子内外的边界（含“盒里的东西不能拖垮外面的页面”）；此外性能、体积、兼容优先于盒内的安全加固。
  热路径变慢、首屏包无谓变大都必须改（上限：`display.js` 47 300、`desktop.js` 28 000，测试构建、gzip -9）。
- 时间只写当场用 `TZ=Asia/Shanghai date` 取到的；实测与推断分开写；不在已知清单里的失败要查到根因或给出与改动无关的证据，不贴“偶发”了事。
- 给用户看的文件放在工作目录里；要用户执行的命令单独成块。

## 5. 合入的做法

- **分支**：只推 `main` 与开发分支；功能、集成分支只在本机。不强推、不开 PR、不打标签。主干只快进，且只在门槛过了之后
  （只动文档或 `tools/release/` 的提交不用过门槛）；过了门槛的提交之后再加的只能是文档。
- **提交**：中文 `type:简短说明`，第二行空，正文每行 `- ` 开头；署名行照所在环境的规定，不带 `Co-Authored-By`，不写工具或模型的名字。
  作者与提交者用主干头上那个提交的身份（自己用 git 读，不要打印到对话或文档里）；合入前数一遍：新出现的作者／提交者 0、不合格式的标题 0。
  看历史一律 `--format='%h %s'`。
- **门槛**：`npm run --silent regress -- --plan --json --since <基线>` 出按改动的计划（发版前用 `full`），计划给什么就跑什么。
  新容器里没有程序包（`demo/apps` 不进仓库），带程序的测试在工作站跑；本机 `demo/apps` 里放了程序包时计划也能直接在本机跑
  （`42dcbb2` 那次小验证就是）。工作站上（`~/h5box-toolchain/w11-regress/`）：
  1. 本机 `git archive --format=tar.gz -o <绝对路径> <全哈希>` 出源码包，连同计划传到 `upload/`，两边核 sha256
     （SSH 连接器的文件工具给一次性的上传地址，`curl -T` 传上去，它回显收到的字节数与 sha256）。
  2. `(setsid nohup ./regress.sh upload/src-w48-<h>.tar.gz <sha256> --plan-file upload/plan-<h>.json --lane <计划里的道> > logs/w48-<h>.out 2>&1 < /dev/null &)`；
     它自己经 `with-lock.mjs` 排队（≤16 线程）。等 `results/runs.txt` 出现这一轮的行；按改动约 15 分钟，整套约 20 分钟。
  3. 结果目录里 `summary.txt`、各道的 `.json` 与 `.log`。失败的文件各单跑一次（派生只含它的计划），如实记“首跑败、单跑过”或“仍败”。
  4. 改动碰到桌面、启动器、外壳时，先单跑 `99-display-desktop.mjs`、`98-agent-desktop.mjs`（要真程序），过了再跑全量。
  5. 单独把一个步骤文件跑多遍的现成脚本在 `logs/` 下（`w48-*-cmp.sh`、`w48-sd2-snap.sh`）。用完删自己传的包与计划，结果与日志留着。
  6. 排着队还没起跑的一轮要撤：`with-lock.mjs --list` 里票名末尾是它的 PID，核对 `/proc/<pid>/cmdline` 是那一轮再 `kill -TERM`。
     WebKit 记录道有一片挂住不收尾（步骤都超时了、机器空着；默认要等满 3600 秒）：`docker top <那一道的容器> -eo pid,etime,comm`
     找 `WPEWebProcess`，核对后 TERM，这一道就收尾、照常出结果；要限时就给 `regress.sh` 加 `--timeout <秒>`。
- **已知偶发**在 `docs/testing.md` 的偶发清单与 `docs/status.md`“还留着的”；近来常见：Firefox `Target crashed`（`12-worker-reuse`、
  `72-webcodecs`、`99-display-shell-tasks`）、满载下的计时类。机器空闲时单跑反而更容易露出次序类的毛病：压测要加负载也要试空载串行。

## 6. 预览站与演示站（工作站 `~/h5box-toolchain/w48-preview/`）

- 预览站（容器 `h5box-preview`，8180）：源码包传到 `upload/` 后 `./preview.sh upload/src-preview-<h>.tar.gz <sha256>`（后台跑，构建排队）；
  `./preview.sh --check` 末行 `check: ok`；`./preview.sh --browser` 末行 `page errors: none`；截图巡览用 `desktop-tour.cjs`
  （打印冷启动与开“文档”的耗时、字节；在 `h5box-playwright:1.63-all` 里跑，容器的起法照 `preview.sh` 里 `--browser` 那一段，把脚本与输出目录挂进去）。
  巡览与浏览器检查两个脚本 12-01 改成用单调时钟计时（改前的一份是 `*.bak-wallclock`）：工作站的墙上时钟每 35 秒左右被前拨约 2.9 秒，
  用墙上时钟量的首帧因此偶尔多出 3 秒（那天“表格”四遍里两遍 5.2 秒，两种时钟同时量证实是计时的问题，程序没有变慢）。`--rollback` 换回上一份。
- 线上演示（容器 `h5box-demo`，8080／8090／8091）：预览站全过之后才动。先把已有的 `demo-src-prev` 改名成 `demo-src-old`，
  `./replace.sh --precheck site-<h>`，`./replace.sh site-<h>`（停机几秒，验证不过自动回退），`--verify` 末行 `verify: ok`，
  然后删 `demo-src-old`（只留紧挨着的上一版与 `demo-src-v030`；删前 `ls -ld` 看一眼，写明完整路径）。
- **工作站（WSL）重启之后**（11-30 18:07 重启过一次：用户同意，清掉 Windows 上空转了九天的 `wslhost.exe`）：sshd（`ssh.socket`）与 Docker 随
  systemd 自己起来，`.wslconfig` 设了不空闲关机；`h5box-demo` 的重启策略是 no，预览站是 unless-stopped（重启前手动停过的也不会自己起）：
  两个都 `docker start <名>`，再 `./replace.sh --verify`、`./preview.sh --check`。Windows 上给手机的 8080 转发指向本机回环，不用动。
  要主动重启：先 `docker stop` 在跑的容器（那次连别人在跑的两个也先停后起、照原样恢复），Windows 主机上 `wsl --shutdown` 再
  `wsl -d ubuntu -- true`（要 Windows 主机的授权；连接器经另一台中继机，不经过 WSL）。用户自己从 Windows 起的任务要用户重开。
- **演示站的令牌在容器的环境变量里**：不读、不打印、不看 `docker logs`；看容器只用同目录的 `redact.mjs` 打码；日志里的 `ws://` 地址一律打码。

## 7. 发版

- 脚本与步骤在 `tools/release/`（`release.sh <版本> [日期]`）与 `AGENTS.md`“项目记忆”的发版一条；`dist` 包、程序包、`SHA256SUMS` 三个附件，
  源码附件用户定暂不上传。发布经用户 Windows 主机上的 `gh`：先建草稿（`--draft --target <全哈希>`），核对附件的字节与摘要、正文，再公开。
  整套回归（`full`）过了才发；回归重编的 `node.jsexe` 要重钉 `NODE_COMMIT`／`NODE_SHA256`。
  下一个版本的脚本、模板与输入已备好（第 2 节第 4 项）：现在钉的是 `034b91a` 那一轮整套回归用的 `node.jsexe`，程序包是 `apps-sc2b.tgz`。其后只加文档与 `tools/release/` 的话，发版当天只要给版本号与日期
  （UTC 日期）；若又有改到 Node 的提交（`src/nodejs/`、`package-lock.json`、`tools/nodejs/`）或程序包再换文件，照[第三方清单](third-party-programs.md)“出附件”里
  “现在的内容是…”一条末尾写的重跑整套、重钉、补行。
- 下一个版本的发版说明要写（上一版的在工作站 `w50-rel070/record/release-notes-0.7.0.md`，照它的节来）：**不兼容**——键盘切换窗口（`Alt+PageDown`／`PageUp`／`Tab` 的面板）删掉；
  **安全修复**（v0.7.0 读代码看同样有）——frame 模式下屏幕按下后的“再拿焦点”会把键盘从嵌入页的输入框抢走，已修一种、剩一种在已知限制；
  **修复**——外壳的调用与键盘词不保次序（双击后没有窗口有键盘、选择框只用键盘打不开）、选择框的脚本晚到时拿不到键盘、位置图标重复、
  盒里读一个别处正整体替换的文件偶尔得 `ENOENT`（精简 box 是 `EIO`）、输入法删它提交过的字、页面不在安全上下文里时的报错、盒里 Node 导出的密钥与公钥指数带出整块缓冲区；
  **新增**——`desktop.places`、手机软键盘的回车／方向键／退格、`boot({ preload })` 与启动时的请求提前并行（桌面页的串行往返冷 9.7 → 2.8、热 8.8 → 2.9 个，
  `docs/status.md`“嵌入方启动成本”）、“文档”“表格”的打开／保存框走桌面的选择框、`pidfd_open`／`pidfd_send_signal`／`waitid(P_PIDFD)`、`preadv2`／`pwritev2`、终端留边；
  **行为变化**——页面要提前载入显示的脚本时用模块脚本、不用 `modulepreload`（WebKit 会把预载失败的结果留给之后每次载入）；镜像里文件的默认时间从 1970 换成 2000-01-01；
  程序包相对 v0.7.0 换了 10 个文件（`third-party-programs.md`“候选包”）；**Node 兼容**——net 组 85.8%→94.3%、proc 组 74.0%→90.5%。

## 8. 红线

- 网关、中继的令牌不出现在任何输出、文件、提交里；演示容器的环境变量不看。
- 文档与提交里不写：下游的名字、任何人的名字或邮箱、助手或模型的名字、临时目录的路径。
- 工作站上只在 `~/h5box-toolchain/` 里活动，容器名以 `h5box-` 开头；不装软件、不 sudo、不 `docker prune`、不起服务、不按名字杀进程；
  别人的目录与容器（`wordcraft-*`、`egui-*`、`wsy-work`、`wsc-work`、`demo-*`）不碰；`w10/apps-*.tgz` 不覆盖。
- 删除只删自己的东西，写明完整路径；不可逆的操作（删数据、发版、替换线上）先确认。不采用第三方的代码与资源（Apache-2.0，见 `NOTICE`）。

## 9. 没排期的待办

- **键盘与焦点**：桌面的调用之后紧跟的按键可能先到显示（合成序列 2/10）；同类的调用点（嵌入方的 `box.display.*`、`desktop.ts` 两处、
  `picker.ts` 一处）没排查；frame 模式键盘交接剩下的一种（设想：嵌入页在 `to('frame')` 里带上自己最近一次用户手势的时间，frame 与按下的时间比；没验证）。
- **第二批余下**：通知区、文件拖进程序窗口没开始；“设置”用户定先不加（原型量到首屏包 +680，预算 400）。
- **WebKit 记录道**：等指针的帮手、没有 OPFS 的几步、`99-display-shell-places` 在没有 `moveBefore` 时起不来，这三类测试的毛病已改
  （`8df58a8` 一批）。`99-desktop-page`“没取到的文件叫得出名字”一步 12-01 随“启动更快”改好了（WebKit 里第一次通过）。
  还败、没查到根因的（`docs/testing.md` 偶发清单）：`99-display-shell-tasks` 页面一步（平常败在进程数到不了 40，约一半的情形等满 300 秒：
  WebKit 里一次起 40 个进程，起来 9 个之后内核不再应答，主干与候选一样，值得单独查）、`89-display-portal` frame 的会话总线一步；帮手修好后才走得到的两条：`99-display-webwin`
  frame“屏幕的文档晚到”一步（12-01 随键盘交接的根治 `034b91a1` 第一次通过）、`99-display-shell-notepad` frame 一步（查清：WebKit 里记事本按 Tab，`execCommand('insertText')`
  自己加内联样式，被 frame 的 CSP 记一条违规，制表符照常进文本；产品没改，要不要在 WebKit 里换写法或让步骤认这一条，没定）。
  见过一次：`73-ffmpeg-webcodecs` 从 VP9 一步起各步超 300 秒（单跑都过）。工作站的时钟被拨时 WebKit 里量时间的步骤会读到 3–4 秒
  （`50-signal-poll`、`45-python` 各见一次；`architecture.md` 缺口 16 里还在的那一条）。
  每批门槛要不要带上 WebKit 记录道，等用户定（按改动的门槛不含它，上面三类是整套才看到的）。
- **手机端**：只移动选区的光标操作到不了程序、没有附加键栏（用户 11-30 定暂不考虑）；程序没启用 text-input 时不弹软键盘。
- **下次重编程序包时**：原先记的几项都做了或查清了——终端留边在 `apps-sc1j-tc` 里（`foot.ini` 的 `pad=6x6`），办公程序二进制里上游名字的残留与品牌许可文件见第 2 节第 2 项；留给用户的两处 12-01 定了（LaTeX 头一行换、品牌许可文件不放，第 3 节）。
- **其余**：显示缩放（估 1–2 天）；记事本最小宽 360 在窄屏上超出；任务栏按钮右键没有“关闭”；启动占位不认子进程的载入；
  `npm audit` 报开发依赖带进来的 `undici` 3 条（发布件里不含）；README 的 `boot({ frame })` 一句只写了核实过的做法；
  `docs/compat/node-proc.md` 把 4 个 JSStream 测试列为不支持而 `js_stream.ts` 已有；`docs/architecture.md` 的 Node 表里几行过时；
  兼容道遗留的已知差异在各自的 `docs/compat/` 手册里。

## 10. 只在原来那个容器里、没推上来的

- 各功能分支都已并进主干或开发分支，不必找回（WebKit 帮手那一处后来重做并入了）。
- “设置”的原型没提交，随容器丢了；要做时从头来，方向见第 9 节。
- 主会话给子代理的任务书（回归、部署、调查）在原容器的临时目录里，要点已写进第 5、6 节。
