# 最小会话总线与假的文件选择 portal（`prototypes/portal-chooser/`）

为“程序的打开／保存走 `org.freedesktop.portal.FileChooser`”探路：一条只够用的 D-Bus 会话总线、一个答案由环境变量或
标准输入给的假 portal、一个照两个程序的用法去要选择框的小例子。结论、消息序列与产品设计见
[docs/portal-chooser.md](../../docs/portal-chooser.md)。

## 文件

| 文件 | 是什么 |
| --- | --- |
| `wire.mjs` | D-Bus 的线上格式：签名、各类型的编解码（两种字节序读，小端写）、整条消息、日志里的一行 |
| `bus.mjs` | 总线：SASL（EXTERNAL）、`Hello`、名字与 `NameOwnerChanged`、匹配规则与转发、总线自己的方法；`connectInternal` 给同进程的服务 |
| `portal.mjs` | 假的 `org.freedesktop.portal.Desktop`：`FileChooser` 的 `OpenFile`、`SaveFile`、`SaveFiles`，`Request` 的 `Response` 与 `Close`，`Introspect`、`version` |
| `session-bus.mjs` | 起总线（加 portal）：`node session-bus.mjs --listen <套接字> [--no-portal] [--quiet]`，打印每条消息的往来 |
| `run.sh` | 起总线、对它逐个跑小例子的命令、停总线、打印日志；本机与盒里（BusyBox sh）同一份 |
| `demo/` | 小例子 `portal-demo`（只有源码与 `Cargo.toml`）：rfd 0.17.2 的打开、多选、文件夹、保存；WordCraft 的探测与 zbus 保存（含 `Close`） |
| `build-box.sh` | 在 Rust 工具链镜像里为盒子编：libdbus 1.14.10（只编客户库）链进程序、经 static-dl 回答 rfd 的 `dlopen`，再编 `portal-demo` |

## 假 portal 的答案

- `PORTAL_ANSWERS`：JSON 列表，按请求的先后取：一个路径、路径的列表（多选）、`"cancel"`（响应 1）、`"fail"`（响应 2）或 `"leave"`
  （给还在等的请求都答 2，再放掉 portal 的名字，模拟页面断开）；取完之后都是取消。
- `PORTAL_DELAY_MS`：每个答案前等这么久（默认 0；`run.sh` 默认 400）。WordCraft 把 300 ms 内的“取消”当作 portal 没能显示选择框。
- 不给 `PORTAL_ANSWERS` 时每个请求在标准输入上问：路径用空格隔开，空行是取消，`fail` 是失败。

## 重跑

真实 Linux（本机或工作站的容器，要 Rust 与 `libdbus-1.so.3`；小例子经 `dlopen` 找它）：

```sh
cd prototypes/portal-chooser/demo && cargo build --release && cd ..
./run.sh demo/target/release/portal-demo                       # 默认八个命令，答案见 run.sh
NO_PORTAL=1 ./run.sh demo/target/release/portal-demo open probe craft-save
PORTAL_ANSWERS='["fail","fail"]' PORTAL_DELAY_MS=0 ./run.sh demo/target/release/portal-demo open craft-save
```

盒里（工作站编，本机的 Node 宿主跑；`node.jsexe`、`busybox.wasm` 取自程序包）：

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc1 tools/toolchain/run.sh prototypes/portal-chooser/build-box.sh out/portal-demo
node tools/prepare-wasm.mjs out/portal-demo/portal-demo.wasm portal-demo.wasm -O
node bin/h5box.mjs --js-executables --add demo/apps/node.jsexe --add demo/apps/busybox.wasm --add portal-demo.wasm \
  --copy prototypes/portal-chooser:/proto busybox sh -c 'busybox mkdir -p /usr/local/bin && busybox --install -s /usr/local/bin;
  export PATH=/usr/local/bin:$PATH; mkdir -p /tmp/b; BUS_DIR=/tmp/b NODE=/usr/bin/node.jsexe sh /proto/run.sh /usr/bin/portal-demo'
```

## 看到什么算对

默认的八个命令依次打印（毫秒数会不同）：

```
open: Some("/tmp/a b.txt") in 4xx ms
open-many: Some(["/tmp/x.md", "/tmp/y.txt"]) in 4xx ms
folder: Some("/tmp") in 4xx ms
save: Some("/tmp/out.txt") in 4xx ms
save: None in 4xx ms                                   (假 portal 答了取消)
probe: Some(true) in 1 ms
craft-save: response 0 uris=Some(["file:///tmp/craft.txt"]) filter=Some(("Text", [(0, "*.txt")])) after 4xx ms in 4xx ms
craft-save: closed after 100 ms in 10x ms              (100 ms 后 Request.Close，portal 记一行 closed by the caller)
```

总线的日志里每个连接从 `sasl #N C: AUTH EXTERNAL ...` 开始，`recv` 是总线收到的、`send` 是它发出的；路径里的空格在 URI 里是
`%20`，小例子拿回来的是解码后的路径。`NO_PORTAL=1` 时 `open`、`folder`、`save` 是 `None`（rfd 退到 zenity，没有它），`probe` 是
`Some(false)`，`craft-save` 是 `ServiceUnknown`，都在 10 ms 内。
