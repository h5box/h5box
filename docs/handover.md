# 交接：主会话手上的活与做法

给临时接手的 agent。项目本身从 `CLAUDE.md`、`AGENTS.md` 读起；这里只写那两份里没有的：现在停在哪、接下来做什么、
等用户定的事、合入／回归／部署／发版怎么做、红线、没排期的待办。写于 11-30（东八），之后以 git 历史与 `docs/status.md` 为准。

## 1. 现在停在哪

<!-- 状态：接手后先核对这一节，再往下做（写于 12-08 16:49） -->
<!-- 12-09 起由临时统筹接手（随时可交还）；下面第一条是 12-09 的现状，其后各条写于 12-08 -->
- **12-09 进主干**：ARM64 用户态翻译（`boot({ arm64: true })`，默认关；[arm64-jit.md](arm64-jit.md)）与公开前的文档整理（英文 README、
  [docs/README.md](README.md) 目录）。门槛 `bea8159a9029-1209-065116`（整套）只败 GridCraft 一步，按计划单跑 `-1209-071901` 通过；WebKit 只作记录。
  `.github/workflows/arm64-order.yml`：手动触发，ubuntu-24.04-arm 上跑 smp order 20 轮，同一 UTC 日至多 3 次（用户定，分钟数有限），
  macOS 那项仓库公开后才跑。
- **v0.10.0 即公开版（12-09 用户同意）**：收 ARM64（默认关）与 CI、fork 只抄写过的区间、ash 长循环修复、安全中危修复（修不完的写进已知问题）、
  新文档；发版带 GPL 源码附件，说明里放基准数（赢的输的都写）。可插拔 MMU、翻译缓存落盘、加密扩展、llama.cpp + WebGPU 进 v0.11。
  周四晚定稿，周五整套门槛与换演示，周六公开。缺源码附件的旧版本由用户自己下架；历史不重写。
- **12-09 定的做法**：很长期的功能先出方案、统筹先看再做；所有任务都要让统筹知道；审查归统筹，只有合主干、换演示、真要拍板的事问用户。
  工作站省时：执行器只跑类型检查、单元、自己改到或新加的集成文件与复现脚本，不跑整道集成、不跑浏览器；审过的几条合进一个集成分支，
  整套门槛一批只跑一次，挂了再二分；吃多核的经 `with-lock.mjs`，同时编 C/Rust 的至多 2 条。
- **接下来的合入次序**（都碰 `mm.ts`）：fork 只抄写过的区间（与 ARM64 有 2 处冲突）→ 安全修复各条（新测试放 `security-<名>.test.ts`）
  → ash 长循环修复 → 基准套件 `bench/`。可插拔 MMU 从 ARM64 头开分支，方案落定前不合。
- **v0.9.0 已发布**（12-07 01:42；[release](https://github.com/h5box/h5box/releases/tag/v0.9.0)，标签在 `c0868128`）：`dist` 发布件、程序包、`SHA256SUMS` 三个附件，
  源码附件照旧不上传，留在工作站 `w85-rel090/out-1`（经过在 `w85-rel090/record/release.txt`）。**主干 `main` 与开发分支是同一个头**，标签之后只有发布后的文档
  （`git log --format='%h %s' -3 origin/main` 核对；开发分支随会话换名，这一个会话用 `claude/dreamy-fermat-l735gw`）。
  产品代码停在 `389b60b`；版本号的提交是 `517c89a3`，发版回归就是在它上面跑的整套（`rel090-517c89a3-1207-005827`，六道拦截道第一遍全过）。
  这一版带了什么：release 说明与 `docs/status.md`“随 v0.9.0 发出的”。v0.8.0（12-01，标签在 `10ce817f`）及更早的见各标签与 release 说明。
- **嵌入方 12-07 报的两处已进主干**（门槛 `agentproc-6bac81c`，只败已知 pywebview）：`2281ac8` /proc 的线程目录不再套 `task`
  （`find /` 在 `/proc/1/task/1/task/…` 里走不完）；`bfa6bd1` agent 桌面工具的 `run` 带桌面的 `LANG`、`launch` 可带 `files`。
- **程序包是 `w10/apps-sc3o-photo.tgz`**（12-08 图像编辑合入起：sc3n 加 `photocraft.{wasm,desktop,svg}`，157 个文件；sc3n 是 CAD 合入时 sc3i5 加 `cadcraft.{wasm,desktop,svg}`；sc3i5 是三维建模合入时 sc3l 加 `modeling.{wasm,desktop,svg}`，其余 148 个逐字节相同；sc3l 是 12-07 拖放合入时 `apps-sc3g-deck-pdf.tgz` 只换了打过 winit 拖放补丁的 `pdfcraft.wasm`；sc3g 是 12-06 “演示”返工合入时 `apps-sc3f2-pdf.tgz` 只换了“演示”的程序；sc3f2 是 `apps-sc3e2-deck.tgz` 加“PDF”的三个文件；
  sc3e2 是 `apps-sc3d-frame.tgz` 加“演示”的程序与桌面条目；sc3d 是 `apps-sc3a-spawn.tgz` 只换了表格的程序与桌面条目；sc3a 是 `apps-sc2d-onebin.tgz` 里
  那 11 个程序换成 sc3 重编的；sc2d 是 v0.8.0 的 `apps-sc2b.tgz`
  换上合一的两个办公程序、去掉两个独立的 CLI；`third-party-programs.md` 四节“候选包”；v0.9.0 发出的是它加发版回归编出的
  `node.jsexe`、`node-amaro.js`）：仓库里终端、Python、盒里 Node 的密码学与四个办公程序的测试要配它；工作站回归默认的包就是它（预览站默认演示包，见下）
  （改前的脚本是 `regress.sh.bak-sc3n`、`.bak-sc3i5`、`.bak-sc3l`，更早的 `.bak-sc3g`、`.bak-sc3f2` 等），本机的 `demo/apps` 也要是这个包的。环境的停止检查要求未推的提交都推上去，所以没过门槛的提交也会先在开发分支上，`main` 只快进到过了门槛的那个提交。
- **演示站另用 `w10/apps-sc3l-demo4.tgz`**（12-08 用户定：开发中出了包的程序先放进演示站，好提前找问题）：默认包 sc3o 加 `apps-sc3k-llama` 的
  `llama.wasm`，158 个文件，与前一个 `apps-sc3l-demo3.tgz`（sc3n 加图像编辑与 llama）逐字节相同；`preview.sh` 默认就是它（改前 `preview.sh.bak-demo3`、`.bak-demo2`）。
  这些程序出了新包就照此重打（旧的不覆盖），都合入主干后演示站回到默认包。
- **门槛的近况**：v0.7.0 之后每一批的门槛、败的归类与根因都在 `docs/testing.md`（门槛表 `46b1125` 起的各行、偶发清单 11-30 与 12-01 的条目、“失败的归类”），逐批的经过见 `10ce817f` 上本节的旧版。
  最近四轮都是整套（`full`），六道拦截道第一遍全过：`d005a88d`、`5f9bdc83`、`034b91a1` 与发版回归 `366d3dcc`；WebKit 记录道后两轮都是 429 过、3 败、23 跳过，败的三条登记在第 9 节。
  发版之后的 `875d9e33`（开发依赖）按改动跑了五道的全部文件，第一遍全过（`w56-875d9e33-1201-182816`）。
  11-30 18:07 重启过 WSL（第 6 节），机器快了约四分之一：此后各轮的用时不要和 11-21 到 11-30 之间的直接比。
- **演示站**：线上跑的是主干 `1038c26` 的构建（程序包 `apps-sc3l-demo4.tgz`，见上），
  12-08 16:47 换的：门槛 `mem-1038c26-1208-153239` 败已知 pywebview 与登记过的偶发 `agent.test.ts` 一条（同一棵树单跑 3 遍都过，`docs/testing.md`），
  预览站自检、浏览器检查全过，替换后的验证 `verify: ok`。前一次 15:33 换到 `b0d2d57`（门槛 `photo-b0d2d57` 只败已知 pywebview）。
  预览站 current＝`site-1038c26`、previous＝`site-b0d2d57`；回退位 `demo-src-prev` 是 `b0d2d57` 的构建；`demo-src-v030` 任何时候都不动。
  此后每批改了代码的提交进主干，照第 6 节跟着换，
  **12-05 05:24 用户定：预览站全过就直接换线上，不再先问**（换完在回话里说一声）。
- **在外面的任务**：12-01 到 12-06 合入、已随 v0.9.0 发出的各批（“演示”“PDF”与“演示”的返工、表格一律由盒子画框、WASI、串口与授权条、
  发版准备两段）的门槛在 testing.md，结论在各自的手册、toolchain-rust.md、第三方清单与 status.md，任务书与报告都已删；12-06 23:37 用户在自己的
  Chrome 里试过“演示”的编辑与放映，没发现问题。Go 的两份只读摸底在 [go-wasm.md](go-wasm.md)、[go-threads.md](go-threads.md)。
  Craft 共用补丁改名 12-07 合入主干（分支 `task/craft-shared-patches` 的 5 个提交统一身份重放；四个程序准备出的源码与“演示”全量构建都与改名前逐字节相同；
  `tools/release/` 照旧写旧名，四个办公程序都从改名后的树重编了再一起改，toolchain-rust.md“给新程序要做的补丁”）；报告 `docs/tasks/craft-shared-patches.report.md`
  第 4 节是 PhotoCraft、CADCraft 的钉定、补丁适用表与多出的依赖，正式做时并进 toolchain-rust.md 再删报告。三个程序的显卡摸底 12-07 03:54 交回、审过入库
  （[craft-gpu.md](craft-gpu.md)）：都没有只能在 Chromium 里用的功能，WebGL 2 上只少一些显卡加速（各有退路），WebKit 都起不来；PhotoCraft 的正式移植 12-07 04:20 交给执行器 42（`w86-photocraft`，分支 `task/photocraft`，新包 `apps-sc3h-photo.tgz`，分两段推）；SolidCraft（“三维建模”）12-07 04:49 交给执行器 43（`w87-modeling`，分支 `task/modeling`，新包 `apps-sc3i-modeling.tgz`，同样两段），重画界面图标并删掉盒里用不上的部分，08:25 两段都交回（整套回归只败已知 pywebview 与一条没登记的 `audio.test.ts`），两段复审合起来连同用户 12-07 的决定（插件删；CPU 光追、rhai 各不超过 5 MiB 就恢复）08:46 发为返工执行器 47（续接 43 的会话，新包 `apps-sc3i2-modeling.tgz`，排队等空位）；三个分支各改的 `build-craft.sh` 08:46 合成一份进主干（`01af53f`，四个办公程序 prepare 前后逐文件相同），三个的返工都先 merge 主干；CADCraft（“CAD”）12-07 用户定并行开工，04:57 交给执行器 44（`w88-cad`，分支 `task/cad`，新包 `apps-sc3j-cad.tgz`，同样两段，也删盒里用不上的）。llama.cpp 连同 WebGPU 后端的摸底 12-07 05:14 交给执行器 45（`w89-llama`，分支 `task/llama-probe`，摸底包 `apps-sc3k-llama.tgz`，不进主干的包），07:37 推了终稿：CPU 版能用（8 线程解码约原生的六到八成），工作站的软件显卡不给 `shader-f16`，WebGPU 推理只能在用户的真显卡上量；12-07 10:36 前已送审（盒子一侧 `bef4c6f` 要过门槛才合，不提 `WEBGPU_VERSION`）。12-07 14:09 并行上限（`tasks/parallel`）调到 6：42、44、45 推完终稿后挂在“等后台任务”，各到 10 小时超时才退出，占着位。14:18 前四家复审合成返工：48 图像编辑（续 42；用户 12-07 定恢复系统图片剪贴板、`MimeType` 只认领外壳预览不了的格式，新包 `apps-sc3h2-photo.tgz`）、49 CAD（续 44，撤 `a2172d4`，新包 `apps-sc3j2-cad.tgz`）、51 llama（续 45，补 `bef4c6f` 的文档与单测、改 llama.md）；三份由 `tasks/draft/enqueue.sh` 等原执行器退出后自动填续接号入队（42、44、45 都是 10 小时超时退出，out.json 仍有对话号）。17:21 看：47 三维建模返工 15:45 交回（`task/modeling` 头 `b0e42ce`，新包 `apps-sc3i2-modeling.tgz`，光追与 rhai 各只 +0.2 MiB 左右都留），51 llama 返工 17:00 交回（`task/llama-probe` 头 `866d0e2`），复审后：三维建模的 trim 补丁重生成时丢了三个存根（干净目录编不过），17:39 发第二轮返工 52（续 47，干净重编比哈希）；llama 盒子一侧（`bef4c6f`+`60da4a1` 压成 `34ebdf4`）过门槛 w48-34ebdf4（全过）18:23 进主干；llama 文档与原型要改测量指南等，18:24 发第二轮 53（续 51），改完由主会话压成一个提交进主干（分支历史里有过第三方文本，不合分支）。复审查出的内核缺陷（外连 TCP 对端正常关闭后首写就 SIGPIPE）修成 `32480ac`，门槛 w48-6fd1174 只败已知 pywebview，19:25 进主干（llama 原型里忽略 SIGPIPE 那行可删）；`audio.test.ts` 排空后尾延迟的断言 `187782f` 已进主干（未单独过门槛，含在 w48-6fd1174 的计划里）。50 拖放第二轮 18:59 交回（`task/dnd-apps` 头 `6f041c4`）在复审；48、49 在跑。52 交回、复审能合（无必改），但许可页的源码包名、C 库与字体的版权声明、`ui.inspect` 的语义要编进 wasm，20:49 排第三轮 55（续 52，出新包 `apps-sc3i4-modeling.tgz`），做完再合（与 `task/cad` 合时预判 13 个文件冲突，`open.ts` 两边各加的一条都留）。53 交回、复审后，llama 的文档与原型由主会话按路径取出、改完压成 `420aca7` 进主干（分支历史有第三方文本，不合；报告不进），用户在真显卡上量的数（预填充约为 8 线程 CPU 的 13 倍、解码 1.3 倍，KLD 0.0078）写在 [llama.md](llama.md)；盒子一侧的小项（位图上限共用断言、描述符流报错拆分）过门槛 w48-41d66f1（全过）挑成 `61fe617`。llama 的后续：解码瓶颈（每 token 约 13.7 ms，疑为提交与回读往返）、超过 2 GiB 的模型，都没排（`libwebgpu.a` 不在镜像里，各程序构建时从仓库现编，不用重建镜像）。llama 专用预览站 `w92-llama-preview/`（容器 `h5box-llama`，8181）还开着，用户没说关就留着。拖放第二轮 54（续 50）21:22 交回，复审能合（无必改，`shell: true` 嵌入方伪造不了）；回收站一段 e2e 偶发（Firefox 3 次败 1 次）与文档、类型、注释几处小项 21:45 排第三轮 56（续 54，不重编）。合入时把抬 `display.js` 上限的提交挪到修正之前，报告删掉、结论已在手册；PdfCraft 打补丁的包是 `w10/apps-sc3l-dnd.tgz`（只换了 `pdfcraft.wasm`，与第三轮重编逐字节相同）。56 22:44 交回、复审能合，主会话压成一个提交 `2e11a19`（顺手把拖动消息的判别联合收紧到页面一侧不许带 `paths`、去掉多余的运行时判断，`display.js` 回到 47,504；校验失败整次被拒的措辞），门槛 dnd-2e11a19（`apps-sc3l-dnd`，只败已知 pywebview）后进主干，线上演示 23:48 换上，默认包随之换成 sc3l。`status.md` 12-07 压回总览（`f1c28d7`、`d1545ba`，234 KB → 52 KB；“接着做与待定”并进路线图的“余项”“待定”）。55 三维建模第三轮 23:17 交回（`task/modeling` 头 `ee3de3d`，新包 `apps-sc3i4-modeling.tgz`），48 图像编辑 23:29 交回（`task/photocraft` 头 `04c99a6`；Firefox 负载下 Camera Raw 退回 CPU 查到是 wgpu-hal 的 GLES 栅栏等待被截到约 2.15 s，渲染补丁里重试，`519951c`；包 `apps-sc3h2-photo.tgz` 重打），两个复审都是“改了再合”：三维建模第四轮 57（12-08 00:11 起，许可原文指错附件、`ui.inspect` 的 seq 会卡住，新包 `apps-sc3i5-modeling`），图像编辑第五轮 58（00:25 起，修法换成 vendor 补丁 `wgpu-hal-30-wali-fence-wait.patch`，RAW 只留真能解的，新包 `apps-sc3m-photo` 以 sc3l 为底）；49 CAD 在两条后台命令上卡住、00:58 十小时超时，本地 6 个提交没推，59 续跑（01:28 起，新包 `apps-sc3j2-cad`）。57 03:37 交回、复审能合（0 必改），四轮 31 个提交由主会话压成 `4b9c9a5`（统一身份，按复审顺手改了许可附件反向断言跨行、两处旧数与 `ui.inspect` 用法），门槛过后 05:00 进主干，回归默认包换成 `apps-sc3i5-modeling`；58 03:52 交回，复审“改了再合”（新补丁等待时一直持 GL 上下文锁，别的线程满 6 s 会 panic；标题包名），04:56 发第六轮 61（续 58，先合含 `4b9c9a5` 的主干，新包 `apps-sc3m2-photo` 以 sc3i5 为底）。12-08 02:41 执行器 60（`w93-mem`，分支 `task/mem-python`）：桌面页跑 Python、numpy 时的页面内存，查读文件约 4 倍的放大，镜像文件内容设上限；06:06 它的测量容器卡在浏览器连接上 82 分钟（探针没设超时），挡住整条排队锁，主会话停掉容器后它自己加了超时重排；07:35 Windows 主机重启打断了 60 与 61（第 6 节），09:25 以新对话 62（内存）、63（图像编辑，`apps-sc3m2-photo` 06:20 已打）接着做；59 CAD 07:27 交回，复审“改了再合”（8 条必改都在测试与文档，不重编），09:25 发第四轮 64（续 59，先合含三维建模的主干，新包 `apps-sc3n-cad` 以 sc3i5 为底）。**12-08 11:35 用户定：本周额度紧，暂时只派工作站执行器，复审也写成只读任务书排给它（报告在 `w94-review/`）。** CAD 第四轮 64 11:04 交回、复审 65 能合，主会话压成 `34bfb82`（顺手改四处文档），门槛后进主干，默认包换 sc3n；图像编辑 63、内存 62 交回，复审 67 能合、66 改了再合（两处内核并发缺陷已复现），13:13 发 68（续 63，合含 CAD 的主干、出 `apps-sc3o-photo`）与 69（续 62，修三条必改）。68 交回由主会话压成 `b0d2d57`（图像编辑）进主干，默认包换 sc3o；69 交回、复审 70 能合（0 必改，两处并发缺陷都有了常驻测试），压成 `1038c26`（桌面页跑 Python 的内存）进主干。复审提的 `src/shared/unwind.ts` 的 `trapError` 单独留项（第 9 节）。02:58 云端会话起头 ARM64 → Wasm 用户态翻译（分支 `task/arm64-jit`，默认关，难点之后交工作站接着做）。**串口真设备请用户照 [serial.md](serial.md)“真设备清单”测**（ESP32-S3 已接在用户电脑上）。
- **授权**：工作站的 ssh 授权是按会话给的，接手的会话要请用户重新授权（经用户配的 SSH 连接器申请：给用户授权页的链接，
  批了才能用，一次一天；到期时间记在 `AGENTS.md`“项目记忆”的环境一条）；用户的 Windows 主机（发版用）每次单独授权。
  发 v0.9.0 用的那次主机授权到 12-12 03:27，主机上的临时文件发完就删了。
- 12-05 合入浏览器的标签页移进窗口标题栏（`520c2fa`；门槛在工作站，`docs/testing.md` 门槛表 520c2fa 一行与偶发清单 12-05 的两条）。
  同日修了它首跑露出的偶发：盒里浏览器的首个空白页在路上时不再另赋地址（`8cc291b`，门槛表同名一行）；办公程序合一的原型合入（`a39e59d`，结论 [craft-onebin.md](craft-onebin.md)，等用户定，第 3 节）。
- 12-04 合入盒里浏览器第 1、2 段（[browser.md](browser.md)）；12-04 又合入命令提速与第 3 段（应用窗口的底层能力），任务书的四段都做完了（任务书已删，结论在 browser.md），交来照第 5 节审、过门槛、合入。
- **下次发版说明要写的不兼容改动**：新程序包里 11 个程序（sc3 上重编的 9 个命令行程序及 `deckcraft.wasm`、`pdfcraft.wasm`）导入 `wali.SYS_h5box_spawn`，放在旧 dist 上回 `ENOSYS`、起不了子进程（`make` 跑不了 recipe；第三方清单“候选包 `apps-sc3a-spawn.tgz`”的“发版时”）。盒里浏览器第 1 段：页面模式与同站 frame 下 Portal 的文档带 `Document-Isolation-Policy: isolate-and-credentialless`（跨站 frame 不加）；Chromium 里嵌入方脚本读 Portal `<iframe>` 的 `contentDocument` 会抛 `SecurityError`，盒里的页面也碰不到嵌入页的 DOM；`postMessage`、`box.fetch()`、`box.capturePortal()` 不受影响。直接操作 Portal iframe DOM 的集成改用 `postMessage`，或把 frame 部署到独立的跨站源。

## 2. 接下来

v0.8.0 发完之后，用户说下一批不着急（12-01 18:51；往下怎么排仍要用户定，第 3 节）。下面这些不用拍板、可以自己推，也都不急
（照第 4、5 节：子代理做，主会话审、提交、过门槛）：

1. **WebKit 里一次起 40 个进程内核停住**（`99-display-shell-tasks` 页面一步）：12-01 查过（子代理约 1 小时 40 分，只查不改；主会话逐条对过工作站上的日志，改了报告里两处说过头的）。
   卡在内核建进程内存的那一句（WebKit 里 `new WebAssembly.Memory` 不回来），与共享内存的额度是两件事；WebKit 里的原因没查到底，产品与测试都没改。
   结论、数字、没查清的在 `docs/testing.md` 偶发清单 12-01 的一条与 `architecture.md` 缺口 20；日志、探针与跟踪补丁在工作站 `w56-w-webkit-stall/`。**改不改、怎么改等用户定（第 3 节）。**
2. **开发依赖的审计**（12-01 做了，`875d9e33`，过了门槛进了主干）：`overrides` 把 `undici` 钉到 7.30.2、锁文件里 `cross-spawn` 升到 7.1.2，`npm audit` 0 条，产物逐字节不变（`docs/testing.md` 门槛表 875d9e33 一行）。
   v0.8.0 的发版说明里那一句写的还是 11-30 的结果：用户 12-01 定，已经发布了就先不改，前后的情形记在文档里。
3. **“启动更快”没做的三处**：frame 模式里页面预取镜像开头、`exportSnapshot()` 指定排最前的路径、Firefox 与 WebKit 的启动时间没量
   （`docs/status.md`“路线图”的“余项”启动成本一条）。
4. **文档里已知过时的两处**：`docs/compat/node-proc.md` 把 4 个 JSStream 测试列为不支持而 `js_stream.ts` 已有；`docs/architecture.md` 的 Node 表里几行。
5. **`reuse.test.ts` 杀 `cat` 的一例偶发**（12-05 门槛 `w48-54ba56e` 头一回见，176 !== 177：杀掉后内存没回池）：12-05 本机加负载没复现
   （满载下单跑这一条 40 遍、仿它的探针 60 轮、整份文件与三个集成文件同跑 10 遍都过）。读代码排除了两种说法：撞上启动阶段的短调用
   （通道只在内核回话后才离开“在调用里”，等到与杀之间只跑微任务）；拿到超过 64 MiB、回池时不计数的内存（Node 上没有线程预留，池里没有那么大的）。
   断言已带上杀之前进程的状态、通道状态、退出状态、内存大小与池的各项计数（`cef1057`），再见时照这些查。
6. **prepare-wasm 不过 Asyncify 时不做优化**（12-05 第 3 段查出）：`mod.optimize()` 只在做 Asyncify 时跑，不过的程序只加信号检查，
   全零的数据段留在文件里（sc3 上的 `pgrep` 因 dlopen 的 95 KB 全零登记表大了 55 KB，gzip 后反而小）。可以试着也给它们跑
   memory-packing：先确认新映像拿到的内存是零（内存池空闲时只清写过的），再量所有不过 Asyncify 的程序的体积。
7. 第 9 节其余没排期的。

用户定了往后放、等他说了再做的（余下的五条兼容道 12-05 都做完进了主干，见第 11 节）：
终端里的粘贴（Windows 式的 Ctrl+V 与右键，或在“欢迎.txt”里加一句；12-05 07:00 定后面再说）；
摄像头、录屏两项外设（12-05 06:50 定往后放；串口 12-06 用户定做，见第 1 节；主会话重估的结论在 [browser-capabilities.md](browser-capabilities.md) K、M4 两条的“12-05 重估”）；
盒里 Node 的 WebCrypto 乙、丙两档（Ed448、X448、KMAC、Argon2、AES-OCB、ML-KEM、ML-DSA，`process.versions.openssl` 不改；`docs/compat/node-misc.md`“C 侧问题清单”）；
手机端的附加键栏与只移动选区的光标操作；可挂载的 `.h5img`。

v0.9.0 已于 12-07 01:42 发布（第 1 节）；下一个版本的号与时间等用户定。

v0.8.0 这一轮的备查：

- **手机输入的真机回归**：用户 11-30 20:31 回话，Android 的 Edge 上打字、退格、回车、中文都正常（带 `0eb9d95` 的构建；那一处要对付的现象
  这台手机上本来没有）。15:38 那次是“终端”里打命令、回车、进出 Python。方向键、记事本与改名框没逐项报，iPhone 没测。
- **“位置”图标的说明**：用户说自己转告下游（11-30）。要点：同一个存储只列一次；两个不同挂载同名时各显示完整路径；
  `attach(el, { desktop: { places: { '/mnt/data': '资料', '/mnt/cache': false } } })` 改名或不列，默认不变，`false` 只是不列、目录照常进得去；
  桌面的主文件夹固定是盒里的 `/root`，“~”做成别处的卷时它就是一个普通位置；已随 v0.8.0 发出。
- 手机怎么连（11-30）：演示站的三个端口只发布在工作站的回环上（`docker port h5box-demo`），WSL 是 NAT 模式。用户让加了转发：
  Windows 主机上两条 portproxy，把以太网地址与 ZeroTier 地址的 8080 转到本机 `127.0.0.1:8080`（WSL 的本地转发再到容器；照主机上
  原有 2222、7800 的做法监听具体地址，不监听 `0.0.0.0`，免得压在 WSL 自己的回环监听上），防火墙规则 `h5box demo (TCP 8080)`
  只放行本地子网；网关与中继没有放出去。手机开 `http://<主机地址>:8080/`。**普通 http 地址不是安全上下文**，页面不隔离、起不来
  （桌面页报 `the page is not cross-origin isolated`）：Android Chrome 在 `chrome://flags/#unsafely-treat-insecure-origin-as-secure`
  里填这个地址并重启浏览器（桌面 Chromium 158 用同一个开关实测能起到桌面）；也可以接线用 `chrome://inspect` 的端口转发开
  `http://localhost:8080/`。iPhone 的 Safari 没有这个开关，要一个它信得过的 HTTPS 地址（反向代理或隧道），还没做。
  撤销：`netsh interface portproxy delete v4tov4 listenaddress=<地址> listenport=8080` 两条，`Remove-NetFirewallRule -DisplayName 'h5box demo (TCP 8080)'`。
- “文档”导出 LaTeX 的头一行现在是 `% Written by Documents (based on the open-source project WordCraft).`（字是主会话拟的，已报给用户）；
  上游有一条单元测试断言旧的头一行，没有改（盒里的构建不跑上游的测试）。
- 盒里 Node 的异步 RSA 生成交给宿主页面的 WebCrypto（私钥在盒外生成再交给盒：这一处取舍报给用户之后定的“甲”），限 1024–4096 位
  （更大的原生库用不了，`docs/compat/node-misc.md`）；页面不是安全上下文时没有这条路。
- **工作站 12-07 04:56 清过一次**（用户让删老工作区）：删了已合入各批的构建与任务目录（`w6`–`w11` 的老目录、`w48-brand`、`w57`–`w80` 的 Craft 与兼容道目录、
  `w72-rel-prep` 的 `out-1`/`inputs`、`reopen-input`、`d0`/`d1`/`d3`/`d4`），剩余从 29 GB 到 75 GB。留着：各版发版目录与源码附件（`release-0.1.0`、`release-next`、
  `d7rel`、`rl1`、`rl2`、`w48-main/rel040`、`w48-main/rel050`、`w48-rel060`、`w50-rel070`、`w55-rel080`、`w85-rel090`）、`w48-gridcraft/release-inputs`、`d6r`、
  `w10`、`w11-regress`、`w48-preview`、下面这几批与 `w65`/`w83`/`w84`、在跑的 `w86`–`w88`；`wordcraft-*`、`wsy-work`、`demo-*` 不是这边的，没动。
- 工作站上这一轮各批的目录还留着：`w52-b-chooser/`、`w52-c-toolchain/`、`w52-d-crypto/`、`w53-pack/`、`w53-r-release/`、`w54-e-webcrypto/`、`w54-f-latex/`
  （合计约 0.9 GB；`third-party-programs.md` 引着里面的产物与记录）；发版目录 `w55-rel080/` 只留 `dist/`、`inputs/`、`out-1/`、`record/`（3.3 GB）。
- 此后每批改了代码的提交进主干，演示站照第 6 节跟着换（12-05 起预览站全过就直接换，不再先问用户）。

## 3. 等用户定的事

- **12-06 15:05 定了的：串口授权条要修**（14:48 先定不修，15:05 改定）：接着屏幕时条出来，焦点被 frame 的键盘交接交回嵌入页面原来的元素，
  只用键盘的人到不了条。已修并合入主干：常驻的四个一字节不变（原估 frame 模式常驻多约 35–40 字节），只多按需载的 `screen.js` +923、`serial.page.js` +1,447 字节。

- **12-05 05:59 定了的**：发布件的 source map 不再内嵌源码（12-04 提的余量那一问的②）：`h5box-dist` 压缩包 4,190,406 → 2,111,310 字节；
  `pack-dist.test.ts` 的上限由主会话从 4 MiB 收到 2.5 MiB（留约 500 KB）。没选的：① map 拆成单独的附件；③ 上限提到 6 MiB。

- **12-06 定了的：下一版的范围**——WASI、串口、“演示”、“PDF”四件做完就发 v0.9.0：12-07 01:02 用户“跑完直接发”，01:42 发布（第 1 节）。
- **下一批做什么**（v0.9.0 之后）：PhotoCraft、CADCraft、SolidCraft 照第 2 节“12-06 定了的”排；别的用户 12-01 18:51 说不着急，没有定；能自己推的在第 2 节（当时在查的那一批 12-01 晚上做完了，之后没有另开新的批）。
- **WebKit 里内核会停在建共享内存里，怎么办**（12-01 晚上报给用户，等答复，不急；第 2 节第 1 项）。可选的：
  甲、产品不动，只把 `99-display-shell-tasks` 这一步在 WebKit 里改成它起得来的规模、一个个起（记录道不再白等 300 秒），限制已写进已知限制；
  乙、WebKit 里默认关掉进程 Worker 的复用（实验里 0/55 卡；起进程慢 2.6–4.4 倍，每个约多 3.6 ms、三段管道约多 14 ms）；
  丙、再查一轮，找留着复用又不卡的办法（方向：复用的 Worker 接新进程与内核建内存错开；没验证，不保证有结果）。
  真 Safari 上有没有这回事没有实测（只有 Playwright 的构建）。主会话的建议：有苹果设备就先做一个自测页在真机上量；确实会卡，先丙一轮、不成再乙；甲随哪一条都可以顺手做。
- 按改动的门槛要不要带上 WebKit 记录道（只跑计划里的步骤文件、只作记录）：`8df58a8` 那一轮带了，29 个步骤文件 291 秒、与别的道同时跑，
  整轮没有变长；不带的话，只在 WebKit 败的测试毛病要到发版前的整套才看得到（11-30 那一次攒了三类 23 条）。12-01 再问过，还没答复。
- **12-01 定了的**：v0.8.0 的发版说明不改（18:51，“发布了就先不改了”；“依赖审计”一句与现在的结果对不上，前后记在 `docs/testing.md` 门槛表 875d9e33 一行）；版本号 v0.8.0、发、演示站换（16:33）；盒里 Node 的 WebCrypto 做甲、LaTeX 导出的头一行换、frame 模式键盘交接剩下的一种漏键根治，都跟这一版（04:41）；
  libdbus 取 Academic Free License 2.1 没问题；上游的品牌许可文件**不放进程序包**（“能不放就不放，或者简要一句话，体积优先”：随包的 `THIRD-PARTY.md` 里有一句说明）；
  余下的五条兼容道往后放（12-05 交出去、当天都做完进了主干，见第 11 节）；开发分支上放不放没过门槛的提交由主会话定（照现在的做法：先推开发分支，`main` 只快进到过了门槛的）。
- **12-03 08:28 定的方向（没排期）：盒里的浏览器能力**。场景：AI 测自己在盒里做的网站；AI 写的应用装好给用户用。用浏览器的是盒里的程序（盒外经 `box.run` 也能用），命令就用 `playwright-cli`（不做 MCP）；桌面上要有一个浏览器应用；截图近似即可；先只保 Chromium。
  做法（主会话的提议，没开工）：不放引擎、复用宿主浏览器——桌面外壳里的“页面宿主”加注入每页的页内代理；盒里放一个冒充 Chromium 的可执行文件，
  讲 CDP 的子集，原版 playwright-cli、Playwright 不改就能跑；桌面的浏览器应用是页面宿主看得见的一面（AI 的会话在里面成标签页）；
  再叠 pywebview 的后端；页里的死循环不能卡住嵌入页。
  12-04 04:15 用户定：不做 Electron 兼容（有现成的 Electron 程序要跑再说）；第 3 段之前先给盒里的 playwright-cli 命令提速。
  12-04 04:58 用户定：应用包的形态还没想好，第 3 段改做应用窗口（webview）的底层能力。没定的提议：应用＝前端网页加清单（Web App Manifest），
  要后端带 Node 或 Python；打成一个 zip 文件（如 `.h5app`），带代码与依赖、不带运行环境与数据，清单有 `id`、`version`，再装即升级；
  装别人的应用弹一次确认，盒里不另加隔离；“另一个盒子”是自己的、发给别人，还是嵌入方上架（要公开接口）没定。任务书 12-03 交出去，做完已删，结论在 [browser.md](browser.md)。
- **12-06 定了的：办公与图形程序**：“演示”（DeckCraft）、“PDF”（PdfCraft）12-06 已合入（第 1 节）；PhotoCraft（盒里叫“图像编辑”）、CADCraft（叫“CAD”）
  后面做，用户同意的排期在 status.md 路线图“图像编辑与 CAD”一行：前两个合入后先合并共用补丁，再一起摸底显卡通路，再正式做（12-07 改成三个并行，见下）。
  前两个合入后由主会话直接起下一步，不再问；只有“只能在 Chromium 里用”这类取舍带数字回来问。
  12-07 00:38 用户加上 SolidCraft（tangency-labs 家的参数化三维 CAD）：排在 CADCraft 之后，显卡摸底三个一起做。
  12-07 04:17 用户定盒里叫“三维建模”（`3D Modeling`），图标用自绘的 `tools/toolchain/desktop/modeling.svg`（正式做时按程序名改文件名）；
  品牌许可里的 497 个界面图标（[craft-gpu.md](craft-gpu.md) 3.4）12-07 用户定自己重画、不向上游要许可，并把盒里用不上的都删掉；
  于是 SolidCraft 提到 CADCraft 之前做；12-07 用户又定 CADCraft 也并行开工（第 1 节）。
  12-07 08:11 用户定（第一段审查后）：三维建模删插件（`craft-plugin`、`craft-plugin-wasm`），CPU 光追与 rhai 脚本留——返工时逐项量 `gzip -9` 体积，
  各在 5 MiB 以内就留，超了再问；图像编辑保留系统图片剪贴板（与“PDF”“表格”一致）。主干上 11-26、11-27 带个人邮箱的 57 个老提交不重写。
- **12-06 定了的：Go 进路线图，目标含真多线程**（用户看到 BrowserPod 4.0 的路线图里有 Go 后问合不合适；主会话的建议是分三步、每步看数再定，
  用户选了这个并说“还是希望支持多线程的”；status.md“路线图”的 Go 一行）。第一步 12-06 量完（第 1 节）；12-06 用户选了先只读摸底多线程，已做完（[go-threads.md](go-threads.md)）：
  不必先改编译器和链接器；路线 A（`wasip1` 加线程，5–8 人周，要内核直接执行 WASI 程序）先做，B（`linux/wasm32`，等 Go 1.28）后做；
  最大的风险是只有协作式抢占。**12-06 用户定先做内核直接运行 WASI 程序**（路线 A 的一部分，受益的不只 Go；第 1 节），多线程原型暂缓；
  `prepare-wasm` 没开 BulkMemoryOpt 的崩溃随原型一起修。难处仍是要长期自己维护一份改过的 Go 工具链（A 每半年 3–5 人日）。
- **12-05 用户提的方向（往后放，到时一起设计）：把 MCP 统一起来**。程序越来越多，MCP 越来越杂：盒里的、盒外的、操控界面的、
  无头的各有一套。现有的：① 盒外 agent 用盒子：`h5box/agent/mcp`（七个通用工具、检查点、桌面工具，资源 `h5box://environment/agent.md`，
  stdio 与 Streamable HTTP，页面发起的远程通道与多用户边车；[agent.md](agent.md)、[agent-remote.md](agent-remote.md)）；② 盒里的 MCP 服务：
  WordCraft、GridCraft 的 `mcp` 子命令（stdio），盒外够不着，盒里别的 MCP 服务同理；探索报告推荐的通用桥（方案甲）没做
  （[craft-mcp-explore.md](craft-mcp-explore.md)）；③ 操控界面：桌面工具、办公程序的 `ctl`（不经 MCP）、应用窗口协议 v1、盒里的
  `playwright-cli`（[browser.md](browser.md)）；④ 无头：Node 宿主、精简 box、命令行程序，以及宿主命令（[host-commands.md](host-commands.md)）。
  看过 `openai/mcpfs`（12-05）：把 MCP 服务挂成只读文件系统（工具是可执行脚本，资源与 skill 是文件，带搜索），Rust 写的，靠 Linux 的
  FUSE 或 virtio-fs 加它自定义的 ioctl，自称开发演示、只有一个提交。不能直接拿来（盒里没有 FUSE，接进来是大改）；可借它的约定：
  工具成命令（`--help`、具名参数或 stdin 给 JSON、退出码报成败）、资源与 skill 成文件、一个搜索入口、凭据留在盒外。
  落到这里，现成的底子是宿主命令（嵌入方的函数注册成盒里的命令，本来就不把凭据放进盒里）。
- 定了的（11-30）：手机端的附加键栏（Tab、Esc、Ctrl、Alt）与只移动选区的光标操作（空格滑动、触控板）暂不考虑；可挂载的 `.h5img`
  （字体层做成能直接 `mountImage()` 的镜像随 release 发）暂时不做；
  下游的挂载配置那一问（反馈里重复的两项是同一个目录还是两个路径）由用户转告时一并问。

## 4. 用户定下的工作方式（长期有效，`AGENTS.md`“项目记忆”里也有）

- 后续任务由主会话主动推进，用户盯着、有问题会说；**大的决定与发版要用户点头**。回复用中文。
- **12-05 07:00 定的分工**：涉及内核或核心的任务，交高档模型的子代理（思考强度按难度取次高或最高一档），或新开一个云端对话
  （它有自己的容器，在自己的分支上提交）；累活脏活交用户电脑上的 agent，任务文件里指定用户定的模型与档位（第 11 节），
  它的云端方式能用就用（现在不支持无人值守，第 11 节）。
- 额度紧：主会话只做计划、把关与合入，长上下文的执行交给便宜的子代理；子代理**只改不提交**（它们的提交会被权限检查拒绝），
  主会话审过后提交。某个动作被权限检查拒绝：不换写法、不换人绕过，报给用户。
- 取舍：守住盒子内外的边界（含“盒里的东西不能拖垮外面的页面”）；此外性能、体积、兼容优先于盒内的安全加固。
  热路径变慢、首屏包无谓变大都必须改（上限：`display.js` 47 300、`desktop.js` 28 000，测试构建、gzip -9）。
- 时间只写当场用 `TZ=Asia/Shanghai date` 取到的；实测与推断分开写；不在已知清单里的失败要查到根因或给出与改动无关的证据，不贴“偶发”了事。
- 给用户看的文件放在工作目录里；要用户执行的命令单独成块。
- 12-05 03:14 用户定（额度紧）：不直接改内核的任务交给用户电脑上的 agent。要用工作站的，在那台电脑上本地跑；不用工作站的，用它的云端环境，
  少占工作站。主会话写任务书、审查、合入；规矩与来回的办法在 [tasks/README.md](tasks/README.md)。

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
     它自己经 `with-lock.mjs` 排队（≤16 线程），外面不要再包一层 `with-lock.mjs`（两层互等，排在后面的也跟着堵住）。等 `results/runs.txt` 出现这一轮的行；按改动约 15 分钟，整套约 20 分钟。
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
- **Windows 本身重启之后**（12-05 19:43 那次）：WSL 登录后自己起来，但 IP Helper（`iphlpsvc`，管 portproxy）比 ZeroTier 网卡先起，
  ZeroTier 地址上的转发（连工作站的 2222 也在内）都没绑上，工作站连不上；用户同意后在主机上 `Restart-Service iphlpsvc` 一次才恢复
  （用户定不改成延迟启动，下次重启照样要先问再重启这个服务）。以太网地址由 DHCP 换了一个，以太网上的两条转发随之失效，用户定先不管手机访问。
  12-08 07:35 又一次，照上面处理（用户自己重启了服务，08:16 起回 `h5box-demo`）。执行器的排队程序 `tasks/runner.sh` 由用户在终端起，
  重启后要请用户重起；跑到一半的执行器 out.json 是空的、对话号丢了，只能开新对话，附原任务书与核过的进度接着做。
- **演示站的令牌在容器的环境变量里**：不读、不打印、不看 `docker logs`；看容器只用同目录的 `redact.mjs` 打码；日志里的 `ws://` 地址一律打码。

## 7. 发版

- 脚本与步骤在 `tools/release/`（`release.sh <版本> [日期]`）、[第三方清单](third-party-programs.md)“出附件”（末尾“发版当天要人工做的”）与 `AGENTS.md`“项目记忆”的发版一条；
  `dist` 包、程序包、`SHA256SUMS` 三个附件，源码附件用户定暂不上传。整套回归（`full`）过了才发；版本号与时间要用户定。
- v0.9.0 是这样走的（12-07，下一版照着做；v0.8.0 同）：版本号的提交（`package.json`、`package-lock.json`、README 里的包名）→ 在它上面跑整套（发版回归）→ 把回归重编的 `node.jsexe` 重钉进
  `NODE_COMMIT`／`NODE_SHA256`（只动 `tools/release/` 与文档，不用再过门槛）→ 工作站上出附件两遍比对、照 README 的装法核一遍 → 发版的提交上 `npm run pack:dist` 两遍比对，解开在浏览器里冒烟
  → release 的 `SHA256SUMS`（`pack:dist` 的那份加程序包一行）→ 发版说明 → 发布 → 文档（清单的表、状态、本文件、`AGENTS.md`）。记录在工作站 `w85-rel090/record/`（`release.txt` 逐步写了数）。
- 发布经用户 Windows 主机上的 `gh`（容器推不了标签；主机每次单独授权）：文件先从 WSL 复制到主机的临时目录（主机上的 SSH 会话看不到 `\\wsl.localhost`，
  用 `wsl -d ubuntu -u admin -- cp`），核对摘要；`gh release create <标签> --draft --target <全哈希> --title "h5box <标签>" --notes-file <说明> <三个附件>`
  （200 MB 的程序包传了约三分钟，命令会转到后台，等它完，别重跑；读 release 的 JSON 用 `cmd /c "gh api … > 文件"` 存下再在 WSL 里解析，免得 PowerShell 改编码）；核对草稿：标签名、目标提交、三个附件的字节数与 GitHub 给的 sha256、正文与说明文件逐字节相同；
  `gh release edit <标签> --draft=false`；再核对标签指向的提交与 latest；删主机上的临时目录。
- 发版说明照上一版的节来（工作站 `w85-rel090/record/release-notes-0.9.0.md`）：上一个标签之后的提交逐条回到文档或代码核实，不凭提交标题写；附件与验证两节的数字最后填。
  凡是会随时间变的结论（`npm audit` 的条数、浏览器版本）发布当天重跑再写：v0.8.0 的“依赖审计”一条沿用了前一天的结果，发布后就对不上了。
- 下一个版本开始准备时：`RELEASE_PREV` 给 `w85-rel090/out-1/stage`、`RELEASE_PREV_VERSION` 改成 0.9.0，`inputs/` 从 `w85-rel090/inputs` 硬链接过去再增改；
  Craft 共用补丁改了名之后，`THIRD-PARTY.md.in` 里的旧补丁名与 `PATCHES_COMMIT` 要等四个办公程序都从改名后的树重编了才一起改（toolchain-rust.md）。

## 8. 红线

- 网关、中继的令牌不出现在任何输出、文件、提交里；演示容器的环境变量不看。
- 文档与提交里不写：下游的名字、任何人的名字或邮箱、助手或模型的名字、临时目录的路径。
- 工作站上只在 `~/h5box-toolchain/` 里活动，容器名以 `h5box-` 开头；不装软件、不 sudo、不 `docker prune`、不起服务、不按名字杀进程；
  别人的目录与容器（`wordcraft-*`、`egui-*`、`wsy-work`、`wsc-work`、`demo-*`）不碰；`w10/apps-*.tgz` 不覆盖。
- 删除只删自己的东西，写明完整路径；不可逆的操作（删数据、发版、替换线上）先确认。不采用第三方的代码与资源（Apache-2.0，见 `NOTICE`）。

## 9. 没排期的待办

- **BusyBox 的 `stty` 打出来的速度是乱数**（`speed 494780232614400 baud`，pty 上一样，串口之前就有）：设置照样生效，coreutils 的 `stty` 对。
  疑是打印 `speed_t` 时的变参与 WALI 的 `long` 宽度不合，没查到根，要重编 BusyBox。
- **键盘与焦点**：桌面的调用之后紧跟的按键可能先到显示（合成序列 2/10）；同类的调用点（嵌入方的 `box.display.*`、`desktop.ts` 两处、
  `picker.ts` 一处）没排查；frame 模式键盘交接根治（`034b91a1`）之后还剩的情形在 `docs/status.md`“启动、任务栏与键盘的已知限制”。
- **第二批余下**：通知区没开始；“设置”用户定先不加（原型量到首屏包 +680，预算 400）。文件拖进程序窗口 12-07 进主干（`2e11a19`，[display.md](display.md)“拖放”；winit 共用补丁 `winit-0.30-wayland-dnd.patch` 四个办公程序下次重编自动带上，三维建模的 winit 没有这段代码）。
- **同线程 box**（status.md 路线图一行）：用 JSPI 在一个线程上跑真内核，免隔离头、去掉 just-bash、只做命令行。12-07 用户提出后
  又说没有 JSPI 的浏览器会没有退路，JSPI 等用户想好再说；别主动催。真做前还要定 [jspi-threads.md](jspi-threads.md) 第 8 节余下两件。
- **WebKit 记录道**：等指针的帮手、没有 OPFS 的几步、`99-display-shell-places` 在没有 `moveBefore` 时起不来，这三类测试的毛病已改
  （`8df58a8` 一批）。`99-desktop-page`“没取到的文件叫得出名字”一步 12-01 随“启动更快”改好了（WebKit 里第一次通过）。
  还败的（`docs/testing.md` 偶发清单）：`99-display-shell-tasks` 页面一步（12-01 查过：进程数到不了 40 是 WebKit 的共享内存额度；约一半的情形等满 300 秒是内核停在
  建共享内存的那一句里，WebKit 里的原因没查到底，怎么办等用户定，第 3 节）、`89-display-portal` frame 的会话总线一步（没查到根因）；帮手修好后才走得到的两条：`99-display-webwin`
  frame“屏幕的文档晚到”一步（12-01 随键盘交接的根治 `034b91a1` 第一次通过）、`99-display-shell-notepad` frame 一步（查清：WebKit 里记事本按 Tab，`execCommand('insertText')`
  自己加内联样式，被 frame 的 CSP 记一条违规，制表符照常进文本；产品没改，要不要在 WebKit 里换写法或让步骤认这一条，没定）。
  见过一次：`73-ffmpeg-webcodecs` 从 VP9 一步起各步超 300 秒（单跑都过）。工作站的时钟被拨时 WebKit 里量时间的步骤会读到 3–4 秒
  （`50-signal-poll`、`45-python` 各见一次；`architecture.md` 缺口 16 里还在的那一条）。
  每批门槛要不要带上 WebKit 记录道，等用户定（按改动的门槛不含它，上面三类是整套才看到的）。
- **手机端**：只移动选区的光标操作到不了程序、没有附加键栏（用户 11-30 定暂不考虑）；程序没启用 text-input 时不弹软键盘。
- **下次重编程序包时**（复审里不挡合入的建议）：PdfCraft——私钥分量的清零避开不清零的中间副本、`ui.inspect` 回视口 id、验签用例核 SignerInfo 的 sid
  与签名算法、Firefox 量一轮 RSA 建密钥；DeckCraft——`retain_source` 的单测要走到 `put_picture` 分支、“放映”按钮改用 `ui.inspect` 的矩形定位、
  放映的新断言在旧代码上证明会败、缩略图松手刷新写进 e2e。办公程序的 `ctl` 好不好找（嵌入方 12-07 反馈，AI 摸不到用法）：`--help` 指向镜像里没有的
  `docs/control-protocol.md`（把上游的协议文档放进镜像如 `/usr/share/doc/<程序>/`，或改掉这句）；`<程序> ctl --help` 补一句命令清单怎么查
  （`wordcraft-cli commands --json`、`gridcraft-cli commands`、`deckcraft-cli commands`、`pdfcraft ctl ui.commands`）；“演示”的 `ctl` 只认 `engine.execute`，
  另两个能把命令直接当方法，最好统一。WordCraft 的 `ctl file.open`、`file.new` 之后窗口还停在起始页，也没有关起始页的 `ctl`
  （嵌入方 12-07 报，未核实）：打开或新建之后离开起始页，或补一个关它的命令。
- **其余**：显示缩放（估 1–2 天）；记事本最小宽 360 在窄屏上超出；任务栏按钮右键没有“关闭”；启动占位不认子进程的载入；
  README 的 `boot({ frame })` 一句只写了核实过的做法；
  `docs/compat/node-proc.md` 把 4 个 JSStream 测试列为不支持而 `js_stream.ts` 已有；`docs/architecture.md` 的 Node 表里几行过时；
  兼容道遗留的已知差异在各自的 `docs/compat/` 手册里。
- **盒里的浏览器不放行时说的是开发者的英文**：没开 portal 时窗口里是 `EOPNOTSUPP: box.enablePortals() must be called…`，`web.links` 不放行时
  标签页是 SW 的 “Cannot open external address” 页，嵌入方换不成给用户看的话（演示的桌面页 12-05 用自己的提示条说明）。
- **`src/shared/unwind.ts` 的 `trapError` 钉住进程 Worker 第一个进程的内存**（12-08 内存那一批的复审查出，不在那一批的范围里没改）：错误对象是
  第一次在深栈里造的，连带钉住那个进程的 `WebAssembly.Memory`，`worker-main.ts` 的 `FinalizationRegistry` 对它不会触发。复审给的修法：造的时候临时把
  `Error.stackTraceLimit` 置 0 并读一次 `stack`（或在干净的栈顶先造），配 `WeakRef` 回收的单测；细节在工作站 `w94-review/62-mem-python.review.md` 4.7 节。
- 12-04 门槛里露出的两处测试工具的毛病（与产品无关）：`pack-dist` 把 `dist/` 里以前构建留下的文件一起打包（只该打这次构建的产物），它出错后 `serve.mjs` 以 `rootDir` 为空抛未捕获异常、整片退出；`99-display-gridcraft` 每次按键之间写死 150 ms，软件渲染的 WebGL 一帧更慢时（云端容器）就丢键，`99-display-shell-files` 的 frame 模式两步在那里也败。

## 10. 只在原来那个容器里、没推上来的

- 各功能分支都已并进主干或开发分支，不必找回（WebKit 帮手那一处后来重做并入了）。
- “设置”的原型没提交，随容器丢了；要做时从头来，方向见第 9 节。
- 主会话给子代理的任务书（回归、部署、调查）在原容器的临时目录里，要点已写进第 5、6 节。

## 11. 外派任务怎样下发与收回（12-05 起）

- **任务书**进主干：`docs/tasks/<名>.md`，共用的规矩 [tasks/README.md](tasks/README.md)。做的人在分支 `task/<名>` 上交，报告与提问也在分支上。
- **下发**（用户电脑上的 agent，本地跑）：工作站 `~/h5box-toolchain/tasks/`。它的登录态只在用户的桌面会话里，经 SSH 起的用不了，
  所以由用户在自己的终端里开着 `runner.sh`；主会话经 SSH 往 `queue/` 放 `<编号>-<名>.task`（先写成 `.tmp` 再改名），它就起一轮对话。
  任务文件的格式写在 `runner.sh` 开头：几行 `键: 值`（`cwd` 必填，另有 `resume`、`remote`、`timeout` 等），一行 `---`，然后是提示。
  同时跑几个看文件 `parallel`（默认 3，随时可改）；`queue/<id>.cancel` 取消；`state` 是心跳与在跑的清单。
  输出在 `runs/<id>/`：`out.json`（对话的 id、最后的回答、用量）、`err.log`、`exit`（退出码与时间）。
- **提示只写三件事**：先读同目录的 `HOST.md`（那台机器上怎样干活），再读任务书，最后是任务书没写到的补充。`HOST.md` 的要点：代码一律放
  Linux 侧（Windows 的检出开着换行转换，脚本拿到 Linux 里跑不了）；WSL 里没有 GitHub 的凭据，取和推都经 Windows 的检出走；并行时各用各的目录。
- **追问与返工**：新任务文件里写 `resume: <对话 id>`，续在同一个对话里。**收回**：`git fetch origin task/<名>`，审，照第 5 节过门槛、合入；
  任务书、报告、提问三个文件合入后删，结论进手册。隔两小时左右看一次（分支、`runs/<id>/exit`），不守着。
- **12-05 核实过的**：默认模式下无人值守能写文件、跑 WSL 命令、删文件（没开跳过确认）；脚本的并行、排队、取消、中断时收尾用假程序测过。
  三轮对话真的同时跑过（各写一个文件，都退出 0）。云端那条路（`remote: yes`）无人值守用不了：那个工具的云端方式不支持非交互运行，退出 2。
  **模型**（12-05 07:00 用户定了用哪个）：每个任务文件都写 `model:` 一行，名字与用户定的档位记在工作站 `tasks/MODELS.txt`（仓库里不写名字）。
  内置模型的档位在名字里：`effort:` 对它们不适用（写了整轮报错退出），带括号的显示名过不了脚本的检查，用小写连字符的写法。
  核对名字：放一个只答一句话的任务（名字不对时 `err.log` 列出可用的）。临时调大 `parallel` 放探针之前，先把排着的任务改名成
  `.task.hold`：探针一退出，排着的会顶上来（12-05 第四条兼容道因此提前起跑过一次，撤回后换编号重排）。
  要编 C/Rust 的重活同时最多放 2 个（吃多核的构建本来就排队，磁盘只剩约 50 GB）；兼容道只跑测试、一棵约 2 GB，不算在内，总数由 `parallel` 管。
- **云端对话**（主会话开的子会话，高档模型、思考强度次高一档；做完不一定回信，隔两小时左右看一次分支与会话状态）：
  posix_spawn 第 1 段（12-05 07:10 开，标签 `posix-spawn`）08:07 做完，分支 `task/posix-spawn`；高档模型的子代理以最高一档审过，09:05 把必改的
  （调用者在文件动作之间被 SIGKILL 留下杀不掉的等待、打开的终端归了调用者的会话、`posix_spawnp` 找不到时的 errno 等）发回同一对话，
  之后又补发一处：Rust std 补丁里 `uid()`、`pre_exec()` 先建 SEQPACKET 的 socketpair，报“套接字类型不支持”而不是 Unsupported。10:15 改完（`b2e858b`），
  子代理以次高一档复审：先前提的都改对了；又审出带 SETSID 时、子进程建好之前终端的 ^C 与挂断落到调用者身上（Linux 上不会），10:33 发回同一对话改，10:47 改完推上（最后 `4f6c809`），主会话复审都对。
  第 2 段 `20-posix-spawn-measure` 09:27 交回（分支 `task/posix-spawn-2`，3 个提交，产物在工作站 `w65-posix-spawn/out/`）：libc 补丁对齐钉住的 wali-musl 重做好；
  写脏 100 MB 后起 200 次 `/bin/true`，fork+exec 对 posix_spawn：Node 7.2 s 对 0.26 s，Chromium 4.5 s 对 0.13 s；`rg`、`fd` 不再导 fork（体积 -29%、-30%）；
  程序包 73 个程序里 9 个只因 posix_spawn、system、popen 或 Rust 的 Command 导 fork，重链约省 5.1 MB（gzip 1.47 MB）。用户随后定“甲”：出镜像、重链、出包，
  三段一起进主干（第 1 节第一条）。第 3 段 `21-posix-spawn-3`（12-05 17:16 起）18:10 交回、没有提问；主会话核过新包的摘要、
  与底包只差那 11 个文件、导入表里没有 fork，合入 main。内核监听队列照 Linux（07:30 开，标签 `listen-backlog`）08:05 做完，审过，与 npm web 一道一起过门槛进了主干（`00bbd30`、`81a5a38`）。
- **12-05 合入**（三批一起过门槛，见 `docs/testing.md` 门槛表）：`13-craft-onebin-product` 办公程序合一做成正式功能（用户 12-05 05:38 定；控制通道走按进程号的
  Unix 套接字，用法 [craft-onebin.md](craft-onebin.md)）：首轮审出 `ctl` 连不上就删套接字等几处，07:21 退回同一对话（`13b-craft-onebin-fix`），09:33 交回，
  复审没有新问题；新程序包 `w10/apps-sc2d-onebin.tgz` 换成回归与预览站的默认。`14-compat-node-data`：子代理审出的三处必改（zlib 的 `params()` 离开 0 级后压坏、
  多成员 gzip 吞掉尾随垃圾、`isUtf8` 小调用慢 64%）照 Node 26 改好，取舍与三列计时在 [compat/node-data.md](compat/node-data.md)（brotli 512 字节小块仍慢 2%～6%，
  原因未定位）。`18-compat-python-rest`：主会话审出伪终端主端多挂一个等待队列、CPU 时钟两处与 Linux 不同，改后合入。三批的任务书与报告都已删。
- **兼容道**（12-05 下发；用户定大改不做、体积与性能优先，规矩、目录与分支见 [tasks/README.md](tasks/README.md)“兼容道”），12-05 都进了主干：
  `15-compat-npm-web`：子代理审出定时器的让出会从回调里漏出来（http2/TLS 走 JS 流时进程崩），改成只在 async id 栈为空时让出；
  大批同刻到期的定时器每个多约 5 µs，**12-05 08:05 用户定：照这样合（甲）**，要与真 Node 一致的次序。
  `16-compat-npm-data`（`dab7f33`）：对方的编辑工具截掉的注释末字补回；审出大文件续读出错时该回已读的字节数、`bindings` 的包装让它从调用栈上
  认错调用者、better-sqlite3 的替身每开一个库就新建一份插件，都改了。`19-compat-python-proc`（`75edbdd`；`ITIMER_VIRTUAL`/`ITIMER_PROF` 与
  `/proc/<pid>/status` 的信号行，17 是提前起跑后撤回的那一次）：子代理审出 `setitimer` 不查 `tv_usec`、CPU 定时器最多早到一个节拍、
  周期每次丢最多一个节拍，照 Linux 改了（测试程序 `tests/programs/itimer.c`），`status` 补 `SigQ`。两道的任务报告都已删。
- **12-05 交回的**：`07-craft-onebin`（03:56 起，04:58 退出 0，三段都做完、没有提问），审过、核过数字，原型合入 `a39e59d`，任务书与报告已删，分支 `task/craft-onebin` 留着备查。
  它是并行版脚本之前下发的（看 `inbox/`）；用户旧的终端窗口现在可以关了。并行版在用户另开的窗口里跑，此后的任务都放 `queue/`，编号接着 12 往下排。
