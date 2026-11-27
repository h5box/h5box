# 任务书：frame 模式下键盘交接在负载下丢键

> 2026-11-27 写，交给接手的人独立完成（不连工作站，门槛由主会话跑）。做完后改 [testing.md](../testing.md) 的偶发清单
> （查清修掉的删掉，或写清查到哪里），删掉这份文件。

## 目标

查清下面两条偶发的原因，在产品上修掉，让门槛少复跑。查明是测试在负载下没等到该等的状态，就改测试的同步；
不放宽断言、不加时限、不加重试。修不了的，写清试过什么、查到哪里，就停下。

## 两条（testing.md 偶发清单的“没查清”）

1. **Firefox，`99-display-webwin` 的 frame 模式**：“pages that focus themselves while the user types in the embedder's own
   input get no key, the focus stays there”。门槛里败过 4 次，都在各道同时跑、负载重时；单独复跑都过。三次是三个页面开着时
   打的约 40 个键少了 1 个，一次是 37 个只进了 23 个、焦点最后停在 iframe 上没回嵌入方。推断：负载下嵌入方拿回焦点晚，
   按键落进了 frame。
2. **Chromium，`92-display-foot` 的 frame 模式**：“closed with the frame's button, it ends and the shell gets SIGHUP”。
   败过 1 次（负载重）：用真键盘打进 foot 的那一行命令没执行，30 s 里 `/tmp/ready` 没出现；同一个 frame 里前面五步
   （打字跑命令、光标、拖角、滚轮、复制粘贴）都过，页面模式的同一步也过。推断同类：键盘焦点进 frame 晚，键丢了。

## 先读

- `CLAUDE.md`、`AGENTS.md`；testing.md 偶发清单里这两条的全文；desktop.md 网页窗口一节的“键盘交接”与“页面自己拿焦点”；
  display.md 的输入一节。
- `src/display/webwin.ts`、`page.ts`、`screen.ts`、`arbiter.ts`，`src/api/frame.ts`；`tests/e2e/frame-focus.mjs`、
  `tests/e2e/steps/99-display-webwin.mjs`、`tests/e2e/steps/92-display-foot.mjs`。

## 环境

- 这台机器 2 核：本来就容易压出负载下的偶发，正合适。`npm ci`；`npx playwright install --with-deps chromium firefox`。
- 程序包取 v0.5.0 的发布件：`gh release download v0.5.0 --repo h5box/h5box -p 'h5box-apps-0.5.0.tar.gz'`，核对 sha256
  `4c2a15c2d8b55cca05a52e5412c93a2cb7b2e82276f3bf761e119ae33ced3cd8`，解进 `demo/apps/`（foot 与网页窗口用到的都在里面）。
- 只跑一个步骤文件：`npm run build` 之后 `BROWSER=firefox STEP_FILES=99-display-webwin.mjs node tests/e2e/run.mjs`
  （`STEPS=<正则>` 只跑其中几步，`RESULTS=<文件>` 记下每步的结果与时间；用法在 `tests/e2e/run.mjs` 开头）。

## 要做的

1. **先复现**：只跑这两个步骤文件（相关的几步），循环多遍，同时加 CPU 压力（例如 `stress-ng` 占满两个核）；
   记下每种条件下跑了几遍、败了几遍、败的样子。
2. **定位**：给焦点交接记下时刻（嵌入方与 frame 的 focus、blur，合成器的 enter、leave，每个键最后到了哪里），对照败的那几遍，
   找出键丢在哪一步、为什么。
3. **修**：修在产品代码上；只有查明是测试的等法不对，才改测试的同步。两条是同一个原因就一起修。
4. **验证**：同样的条件循环跑，改前改后的次数与结果写进回报；单元、集成（能跑的）与 `92`–`99` 的显示步骤在这台机器上
   两种浏览器都跑过。

## 不做

- 浏览器自己的崩溃（Firefox 内容进程、Chromium 浏览器进程退出），别的偶发。
- 不放宽断言、不加时限、不加重试来掩盖。

## 交付

- **提交**：在自己的分支上，格式照 CLAUDE.md（中文 `type:说明`，下面每行 `- 描述`）。
- **门槛**：本机跑能跑的；完整门槛由主会话跑，再合入。
- **回报**：每条的原因、改法、循环的次数与结果；没查清的写清查到哪里。

## 规矩

- 许可与隐私：不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
- 先减后增：改完只留一条路径，不留开关。
