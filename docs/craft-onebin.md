# 办公程序合成一个可执行文件（原型）

> 12-05 交来、主会话核过（产物的 sha256、字节数、`gzip -6`、有没有导入 `fork` 逐项重量，与下文一致）。**原型，不进产品、不进程序包**；
> 12-05 用户定做成正式功能（控制走按进程号的 Unix 套接字），在做，任务书 [tasks/craft-onebin-product.md](tasks/craft-onebin-product.md)。原型脚本在 [`prototypes/craft-onebin/`](../prototypes/craft-onebin/)，
> 配方与补丁是 `tools/toolchain/rust/craft/{wordcraft,gridcraft}-onebin.env` 与 `tools/toolchain/rust/patches/*-onebin.patch`。

## 用户要的与做法

一个程序：双击开界面；命令行无头处理文件；命令行控制开着的界面；不靠 MCP。

- 配方引入发版用的 `wordcraft.env`（`gridcraft.env`），只追加一条工作区补丁；发版的配方与已有补丁不动，`*-cli` 照编、当对照。
- 补丁在桌面版 `main()` 最前面分发，早于日志、设置目录、窗口的任何初始化：`argv[0]` 的文件名是 `wordcraft-cli`（`gridcraft-cli`），
  或第一个参数是 CLI 的子命令，就走 CLI 的入口；`wordcraft ctl …` 走控制；其余照旧开界面。CLI 的 crate 改成可被引用（`lib.rs` 用
  `#[path]` 引进 `main.rs`，或 `[lib]` 指向它），仍能单独编；不重排上游的文件，`mcp` 子命令照旧。
- 补丁在钉住的提交加已有补丁上 `git apply --check` 与 `patch --fuzz=0` 都过。两个合成产物都没有导入 `fork`（不过 Asyncify）。
- 发版脚本把 `rust/patches/` 下的补丁都收进源码附件，这两份原型补丁也会在里面（没用上，不影响检查）。

## 体积（过完发版的预处理之后；字节）

| | 桌面版 | CLI | 合计 | `gzip -6` 合计 |
| --- | ---: | ---: | ---: | ---: |
| WordCraft 发版 | 59,874,884 | 28,033,625 | 87,908,509 | 34,295,281 |
| WordCraft 合成（含 `ctl`） | 60,032,013 | — | 60,032,013 | 23,777,780 |
| GridCraft 发版 | 26,229,183 | 10,121,127 | 36,350,310 | 13,499,630 |
| GridCraft 合成 | 26,534,672 | — | 26,534,672 | 9,919,603 |

桌面版只多 157 KB（WordCraft，其中 `ctl` 18 KB）与 305 KB（GridCraft）；两个程序合计省 37.7 MB，`gzip -6` 省 14.1 MB
（程序包现在 176.4 MB）。对照编的 `*-cli` 与发版的代码段相同或只差几百字节，口径一致。

## 行为与启动

- 三处（对照的 `*-cli`、`wordcraft <子命令>`、指向桌面版的 `*-cli` 链接）标准输出与退出码逐字节相同（`compare-cli.mjs` 14 项、
  `compare-gridcraft-cli.mjs` 10 项；只有 `info` 里的排版耗时字段和 `--version`、帮助里的程序名不同）。
- 换了合成 `wordcraft.wasm` 的包上，Chromium `99-display-wordcraft.mjs` 7 过 0 败（第 1 段的产物，还没有 `ctl`）。
- WordCraft `info <小文档>`（`bench-startup.mjs`，毫秒，热为 5 次中位）：

| | Node 冷 | Node 热 | Chromium 冷 | Chromium 热 | 界面开着时首次／热 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 对照 `wordcraft-cli` | 266 | 89 | 477 | 59 | — |
| 合成 `wordcraft` | 357 | 112 | 702 | 54 | 62 ／ 52 |

  冷启动多出的是编译大一倍的模块；界面开着时复用它已编译好的模块。每个无头进程的线性内存多 6.6 MiB（桌面版的数据段大）。

## 命令行控制开着的窗口（`wordcraft ctl`）

- 不改程序就通：带 `WORDCRAFT_CONTROL_PORT` 开界面，盒里用 `nc` 照上游的控制协议发 `auth`、`engine.execute`、`document.inspect`，文档改了、窗口重画。
- `wordcraft ctl [--port P] <方法> [参数 JSON]`：只用标准库的 TCP；没给端口时在设置目录里找 `control-key.local-<端口>`，按新旧逐个连，
  认证、发一条、原样打印回复；成功 0，失败 1（错误到标准错误；没有开着的实例时照直说）。Chromium 里经 `box.exec` 调 5 次：
  `document.inspect` 中位 50 ms，插入文字 65 ms（`demo-ctl.mjs`，前后截图里看得到插入的字）。
- 副作用（`prove-control.mjs`）：盒里的端口不分回环，控制端口一监听就触发 `onPortal`；演示页会列出它、预览得 502、有“分享”按钮，
  `stopPortal` 会结束整个“文档”。两个窗口用同一个端口时，第二个记一行 `Address in use`，照常开文档但没有控制通道，第一个不受影响。
- 交来的人建议控制通道改成按进程号命名的 Unix 套接字（不进端口表，多窗口不冲突）。主会话补一条：不能改成“只绑回环的端口不触发
  `onPortal`”，Vite 等开发服务器默认就只绑 `localhost`，那样它们就预览不了了。GridCraft 上游的 CLI 已有 `send <端口>`，这次没做 `ctl`。
