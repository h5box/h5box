# 盒里浏览器第 0 段的探针（`prototypes/browser/`）

量死循环、后台标签、DOM 截图，录 CDP，试盒里的 Node 起子进程。结论与数字见 [docs/browser.md](../../docs/browser.md) 的“第 0 段”。
不接进构建、不进回归。

## 准备

- `npm run build`；`demo/rootfs.h5img`；`demo/apps/`（v0.8.0 程序包，`probe-shot.mjs` 用到其中两张图）。
- 盒外装一份 Playwright（与 playwright-cli 同版本，见 docs/browser.md），`PLAYWRIGHT=<它的 playwright/index.mjs>`；
  `CHANNEL=chromium` 用完整的 Chromium。不给时是 Playwright 的 headless shell：它不做站点隔离，跨站的 frame 与嵌入页同进程，
  死循环的结果不能代表真浏览器（docs/architecture.md“浏览器差异”）。

## 文件

- `pw.mjs`：探针取 Playwright 与启动参数的地方。
- `probe-loop.mjs`：网页窗口里的页面 `while (true) {}`，量嵌入页、盒里的桌面（frame 的文档）、`box.exec`、关窗、再开一页；
  场景见文件头（页面、frame 跨站、frame 同站，各自加不加 DIP、嵌入页隔不隔离）。
- `probe-tabs.mjs`：同源两个标签页（页面模式＋DIP）其中一个死循环时，另一标签页是否还能动、只关死循环标签页能不能停住、
  关掉该源全部标签页后的恢复耗时。
- `probe-hidden.mjs`：不显示的 iframe 的 `requestAnimationFrame`、计时器、`load`；同源同进程、同源加 DIP（另一进程）、跨站三组。
- `probe-shot.mjs`：SnapDOM（与 `portal.capture.js` 同一版本、同样的选项）画五个典型页面，与 Chromium 自己的截图逐像素比；
  `FIX=0` 照现在的画法，默认画的时候给根元素 `display: flow-root`（不然 body 的上边距丢了）。图放在 `$OUT`（默认 `out-shot/`）。
- `rec-chrome.mjs`：冒充浏览器的录制器：照原参数起真 Chrome，转发 fd 3/4 并逐条记下（`REC_LOG`、`REC_REAL`）。
- `cdp-summary.mjs`：把录下的 jsonl 汇成方法、参数字段与事件的表。
- `run-cli.sh`：任务书第 1 段验收的 playwright-cli 命令序列，经录制器跑真 Chrome（`PW_BIN`，站点 `site/` 在 5173 端口）。
- `pwtest/`：五个用例的 `@playwright/test` 小测试，`REC_EXE=rec-chrome.mjs` 时经录制器。
- `boxpipe/`：盒里的 Node 照 Playwright 的方式起子进程（fd 3/4 管道、NUL 分隔、大消息、退出与关管道的先后）。
- `fake-chrome-stub.js`：放到盒里 `/opt/google/chrome/chrome` 的桩：记下收到的 CDP，只回 `Browser.getVersion`、
  `Target.createBrowserContext` 与 `Browser.close`，看原版 playwright-cli 在盒里走到哪一步。

## 运行

```sh
export PLAYWRIGHT=<path>/node_modules/playwright/index.mjs CHANNEL=chromium
node prototypes/browser/probe-loop.mjs page page-dip cross cross-dip same same-dip
node prototypes/browser/probe-tabs.mjs
node prototypes/browser/probe-hidden.mjs
node prototypes/browser/probe-shot.mjs
# 盒里的 Node 起子进程
node bin/h5box.mjs --rootfs demo/rootfs.h5img --js-executables --copy prototypes/browser/boxpipe:/t node /t/parent.js exit
# 原版 playwright-cli 在盒里，配上桩
node bin/h5box.mjs --rootfs demo/rootfs.h5img --js-executables --copy <cli 的安装目录>:/pw \
  --copy <放着 chrome（即 fake-chrome-stub.js，可执行）的目录>:/opt/google/chrome \
  sh -c 'NO_UPDATE_NOTIFIER=1 node /pw/node_modules/@playwright/cli/playwright-cli.js open http://localhost:5173; cat /tmp/fake.log'
```
