# fetch 网络：不要网关的出站 HTTP(S)

box 里的程序照常开 TCP 连接、写字节；内核从字节流里认出 HTTP 请求，交给**浏览器自己的 `fetch()` 和 `WebSocket`** 去做，再把响应写回成 HTTP/1.1。不用部署 Wisp 网关，打开网页就能 `curl`、`npm install`、`pip install`。代价是受浏览器的跨域规则（CORS）约束：只有允许跨域读取的服务器能用（各大包仓库和 CDN 都允许），其余的要网关或跨域代理。

参照了 BrowserPod 公开文档与博客描述的做法（在套接字层拦截、每次启动的证书颁发机构、`npm-command` 等头要去掉），独立实现，没有用它的任何代码或资源。

## 做法

```
 box 里的程序                        内核（Worker）                              浏览器
 curl https://registry.npmjs.org/x
   │ connect(198.18.0.5:443)       FetchBackend.connect("registry.npmjs.org", 443)
   │ ClientHello (0x16) ─────────► Sniffer：首字节 0x16，读出 SNI
   │                               起（或复用）tlsproxy 辅助进程 ◄── 叶证书：本次启动的 CA 现签
   │ ◄═══════ TLS（box 的 CA）═══► tlsproxy serve（box 里的进程，自己的 Worker）
   │                                 └─ 明文连 10.0.2.4:k ─► HttpBridge（k = https://registry.npmjs.org）
   │                                                           解析请求、按规则表改头 ─► fetch(url, {mode:'cors', credentials:'omit'})
   │ ◄── HTTP/1.1，重新分块 ────────────────────────────────── 响应（浏览器已解压，只有它暴露的头）
```

- **分流**（`src/kernel/net/fetch.ts`）：连接建立时内核还不知道协议，等程序发出第一批字节：TLS 记录（0x16）→ TLS 终结；HTTP 请求行 → `HttpBridge`；别的（SSH、数据库协议……）→ 重置连接（`ECONNRESET`）。先等服务器开口的协议（SMTP、MySQL）在没有网关时只能等到程序自己超时。
- **HTTP/1.1**（`fetch-http.ts`）：keep-alive 与流水线、`Content-Length` 与分块的请求体、`Expect: 100-continue` 由内核当场回答、HTTP/1.0 客户端用关闭定界；请求体整体缓冲（浏览器不能在 HTTP/1.1 上流式上传，至多 128 MiB，超过回 413）；响应重新分帧（浏览器已解开 `Content-Encoding`，长度变了）：保持连接的分块，之后要关闭的（`Connection: close`、HTTP/1.0）以关闭定界——极简的客户端（toolbox 的 `curl`）不解分块。
- **重定向**：`fetch()` 照 `redirect: 'follow'` 跟随。浏览器跟随过的 GET/HEAD，内核回一个指向最终地址的 302，由程序自己再请求一次——git 的智能 HTTP、pip 的相对链接都依赖程序知道最终地址；`curl` 不加 `-L` 看到的也是一个重定向。真实的状态码（301/307…）浏览器不给，一律 302。别的方法直接给最终的响应。
- **WebSocket**：握手请求（`Upgrade: websocket`）由内核开一个 `new WebSocket(ws(s)://…)`，打开后回 101（`Sec-WebSocket-Accept` 由内核算），之后在帧和消息之间转换：程序的帧（带掩码、可分片）拼成消息交给浏览器，浏览器的消息写成帧；ping 由内核回 pong；关闭双向传递（浏览器只许 1000 与 3000–4999，其余换成 1000）。帧的编码与 Portal 的 WebSocket 客户端共用 `src/shared/wsframe.ts`。
- **混合内容**：安全上下文（https 页面）不能请求明文 http，内核把 80 端口的 `http://` 升级为 `https://`（本机回环除外）；别的端口的明文 HTTP 在 https 页面上会失败。
- **地址**：URL 的主机取程序连接的目的地（替身地址换回名字，10.0.2.2 是浏览器所在机器的 127.0.0.1），不取 `Host` 头，所以没有“连 A、Host 写 B”的绕行。重定向的 `Location` 里本机回环写回 10.0.2.2。

## TLS 终结放在哪里

程序做 TLS，内核要先解密才能看到 HTTP。密码运算不放在内核线程：内核线程同时为所有进程服务系统调用，Mbed TLS（WebAssembly）单线程加解密约 41–62 MB/s（docs/architecture.md 的 Node.js TLS 数字），16 MiB 的下载就要让所有进程的系统调用停 0.3–0.4 秒。

于是用现成的 `tlsproxy.wasm`（`tools/toolchain/tlsproxy.c`，curl 一同构建，原是测试用的 TLS 前置）作**内核的辅助进程**，不改 C、不用重编：

- 内核按（证书名、目的主机、端口）起一个 `tlsproxy serve -v <目录> 127.0.0.1:<端口> 10.0.2.4:<k>`：它在 box 里有自己的 Worker，每个连接 fork 一个子进程做握手和加解密，解出的明文连到 `10.0.2.4:k`（`FETCH_ADDRESS`），内核在那里接 `HttpBridge`，`k` 记着这是 `https://<主机>:<端口>`。内核线程只在两条连接之间拷字节。
- 证书名取 ClientHello 的 SNI（解析与 Node 的 TLS 绑定共用 `src/shared/tls-hello.ts`），没有 SNI 时取程序连的地址（10.0.2.2 等，签成 IP 的 subjectAltName）。
- tlsproxy 不配 ALPN，客户端一律走 HTTP/1.1（curl、Node 的 fetch 提供 h2 也一样）。
- 辅助进程监听的端口登记在 `NetStack.internalPorts`，不通告给嵌入方（演示页不会去预览它）；它们出现在 `ps` 里，被程序杀掉时下一个连接重新起；同时至多 32 个，多了停最久没用的。
- 代价：第一次连某个名字要起进程，含签证书（3.4 ms）共约 200 ms（Node 宿主）；Chromium 里两次 `curl https://…`（第一次起进程）合计 219 ms。之后每个连接多一次 fork 和一次握手。吞吐（Node 宿主，4 核容器，box 里的 curl 对本机的服务器，16 MiB，3 次）：

  | | 下载 | 上传 |
  | --- | --- | --- |
  | fetch 网络，HTTP | 100–249 ms | 174–224 ms |
  | fetch 网络，HTTPS（tlsproxy 解密） | 331–591 ms（第一次含起进程） | 446–582 ms |
  | 直连后端，HTTP（对照） | 96–167 ms | 139–158 ms |

  HTTPS 约 30–50 MB/s，正是 Mbed TLS 单线程的速度，花在 tlsproxy 的 Worker 里；内核线程只拷两遍字节（密文进出 tlsproxy、明文进出桥），同时间里别的进程照常得到服务。

另一条路是把 Mbed TLS 放进内核自己的辅助 Worker（不是 box 的进程，可以用一个 Worker 服务所有连接、按 SNI 回调签证书），但那要新的 C 导出与重编（或依赖 Node 运行时的原生库的内部接口），这一轮没有做。

## 证书与信任

- **证书颁发机构**（`src/kernel/net/certs.ts`）：每次启动用 WebCrypto 生成 ECDSA P-256 密钥，**不可导出**（`extractable: false`），只在内核 Worker 的内存里，box、磁盘、IndexedDB 都没有；名字带随机后缀（`h5box fetch ca 1a2b3c4d`），两次启动、两个 box 的互不相认。X.509 的 DER 自己写（几十行），已用 `openssl verify -purpose sslserver` 与 `openssl x509 -hash` 核对。生成约 9 ms，每个名字的叶证书约 3 ms（只签一次）。
- **叶证书**：每个名字一把新的 P-256 密钥，有效一年，含 serverAuth 与 subjectAltName。证书和私钥写在 `/run/h5box/tls/<名字>/`，tlsproxy 从那里读——box 里的程序读得到叶证书的私钥，这无妨：程序本来是 root，这个 CA 只在这个 box 里被信任。
- **信任**：内核写 `/run/h5box/fetch-ca.crt` 和 OpenSSL 式的哈希目录 `/run/h5box/certs/<hash>.0`，并在嵌入方启动的每个程序（终端、`box.run`）的环境里加（调用方给的同名变量优先，子进程照常继承）：

  | 变量 | 谁用 |
  | --- | --- |
  | `SSL_CERT_DIR=/run/h5box/certs` | OpenSSL（Python、pip），curl（命令行工具读它，作 CA 目录，系统证书包照用） |
  | `GIT_SSL_CAPATH=/run/h5box/certs` | git（经 libcurl） |
  | `NODE_EXTRA_CA_CERTS=/run/h5box/fetch-ca.crt` | Node、npm（加在系统证书包之上） |

  不改 `/etc/ssl/certs/ca-certificates.crt`：持久化 `/` 时它会被存下，下次启动就成了一个私钥已不存在的 CA 留在信任库里。`/run` 本来就不持久化（`persist.ts` 的 `VOLATILE_PATHS`）。用目录而不用合并后的证书包，是因为镜像在内核启动之后才挂上，合并要等它；目录与系统证书包是叠加的，配了网关时经网关的真实站点照样验证。不认这些变量的程序（自己带证书、或 `env -i` 启动）要自己指定 CA。BusyBox 的 `wget` 不验证证书。

## 头的规则（`fetch-rules.ts`）

浏览器对跨域请求只直接发“CORS 安全”的头，别的头要先发预检（OPTIONS），服务器回答允许才发。包仓库大多允许任意源却不支持预检：npm 的 registry 对预检回 404，PyPI 的只允许 `Content-Type`、`If-*` 几个头。所以按表处理：

| 类 | 头 | 处理 |
| --- | --- | --- |
| 分帧（hop） | `Host`、`Connection`、`Keep-Alive`、`Proxy-Connection`、`TE`、`Trailer`、`Transfer-Encoding`、`Upgrade`、`Content-Length`、`Expect` | 去掉，由内核和浏览器各自处理 |
| 浏览器禁用 | `Accept-Charset`、`Accept-Encoding`、`Cookie`、`Cookie2`、`Date`、`DNT`、`Origin`、`Referer`、`Set-Cookie`、`Via`、`Access-Control-Request-*`、`X-HTTP-Method(-Override)`、`X-Method-Override`、`Proxy-*`、`Sec-*` | 去掉（浏览器也会丢掉或拒绝） |
| 自我描述（noise） | `User-Agent`、`Cache-Control`、`Pragma`、`If-None-Match`、`If-Modified-Since`、`npm-*`（`npm-command`、`npm-scope`、`npm-session`…）、`pacote-*` | 去掉：服务器不需要，留着就要预检 |
| 其余 | `Accept`、`Accept-Language`、`Content-Type`、`Range`、`Authorization`、`Git-Protocol`、API 自己的头 | 保留；不安全的要预检，服务器得允许 |

`fetch()` 的参数：`mode: 'cors'`、`credentials: 'omit'`（不带也不收 cookie）、`cache: 'no-store'`。响应只有浏览器让页面读的头（CORS 安全的几个加 `Access-Control-Expose-Headers`；Node 宿主看得到全部），再去掉 `Content-Encoding`、`Content-Length`、分帧的头、`Set-Cookie`、`Alt-Svc`。npm 和 pip 照这张表都不触发预检（集成测试断言了 npm 一次预检也没有）。

## 失败时

浏览器拒绝了请求（没有跨域头、预检不通过）或连不上，`fetch()` 只给一个 `TypeError: Failed to fetch`，分不出是哪一种。内核回 **403**，正文和 `X-H5box-Fetch-Error` 头说明原因（哪个 URL、可能是 CORS、怎么办），然后关闭连接。选 403 是实测各客户端的反应之后（集成环境，一个不带跨域头的服务器）：

| | 回 502 | 回 403（采用） | 直接断开（BrowserPod 文档描述的做法） |
| --- | --- | --- | --- |
| curl | 0.4 s，正文是说明，`-f` 退出码 22 | 同左 | “Empty reply from server”（52） |
| npm install | **重试约 71 s**，`E502 Bad Gateway` | 1.2 s，`E403 … on a server you do not have access to` | 重试约 71 s，`ECONNRESET` |
| pip install | 重试约 11 s，“No matching distribution” | 2.7 s，同左 | 重试约 11 s，5 条重试警告 |
| git | 0.5 s，说明以 `remote:` 行显示 | 0.5 s，`returned error: 403` | “Empty reply from server” |
| Node 的 fetch | 502 的响应 | 403 的响应 | 抛出 `UND_ERR_SOCKET` |

npm 对 5xx 和网络错误重试（`fetch-retries`），pip 对 500/502/503 和网络错误重试；跨域被拒重试也没用，所以用它们不重试的 403。

## 能用与不能用的站点

2026-11-17 用 `curl -sI -H 'Origin: https://app.example'` 核对（本仓库开发容器的出网，主会话在工作站复验真实浏览器）：

| 站点 | 跨域 | 说明 |
| --- | --- | --- |
| registry.npmjs.org、registry.yarnpkg.com | `*` | 预检回 404：npm 的自定义头必须去掉（已去） |
| pypi.org（`/simple/`）、files.pythonhosted.org（带哈希的包路径） | `*` | 预检只许 `Content-Type`、`If-*`；pip 的 JSON `User-Agent`、`Cache-Control` 已去 |
| raw.githubusercontent.com、cdn.jsdelivr.net、unpkg.com、cdnjs、esm.sh、nodejs.org/dist | `*` | 下载文件、Node 的发行版 |
| github.com 的 git 端点（`info/refs`、`git-upload-pack`）、codeload 的归档、gitlab、一般网站 | 无 | 要网关，或跨域代理（`proxy`） |

## 配置

浏览器（`src/index.ts`）：

```js
boot({ network: { fetch: true } })                       // 只用 fetch
boot({ network: { fetch: { proxy: 'https://cors.example/?url={url}' } } })
boot({ network: { wisp: 'wss://gw/t/', fetch: { hosts: ['registry.npmjs.org', '*.pythonhosted.org', 'pypi.org'] } } })
boot({ network: { fetch: { handler: (request) => myFetch(request) } } })   // 在嵌入页面上做每个请求
boot({ network: { fetch: { inject: { 'api.example.com': { Authorization: 'Bearer …' } }, allow: ['api.example.com', 'pypi.org'] } } })
```

| 选项 | 作用 |
| --- | --- |
| `hosts` | 配了网关时，交给 fetch 的主机（名字、`*.example.com`）；没有网关时不需要（全部交给 fetch） |
| `proxy` | 跨域代理：含 `{url}` 就替换成编码后的 URL，否则把 URL 接在后面。先直连；GET/HEAD、或需要预检的请求被拒后改走代理，这个源之后的请求直接走代理；不需要预检的 POST 已经到过服务器，不重发 |
| `handler` | `(Request) => Promise<Response>`，在嵌入页面上执行，替代 `fetch()`（例如走自己的后端） |
| `inject` | 由页面加的请求头，按主机（见下文“密钥注入”） |
| `allow` | 出站主机白名单（见下文） |

- Node（`createKernel`/`bootH5Box` 的 `network`）：`{ fetch: true }` 或 `{ fetch: { fetch, webSocket, proxy, inject, allow, hosts } }`，可与 `wisp` 并用；默认用 Node 自己的 `fetch()`（没有 CORS）。命令行 `h5box --net fetch`。
- 演示页：没有 `?net=`、不在 frame 里时默认打开（状态栏写“HTTP(S) through fetch()”）；`?fetch=0` 关，`?fetch=1` 在 frame 里或与网关一起打开，`&proxy=` 给跨域代理。
- **默认**：`boot()` 默认仍没有网络。理由：嵌入方不说就没有网络是现有的安全默认（考试、演示这类嵌入依赖它），打开 fetch 网络后 box 里的程序能以页面的源向任意允许跨域的服务器发请求；frame 模式下还要放宽 CSP。要“打开网页就能装包”，嵌入方写一句 `network: { fetch: true }`，演示页已经这样做。

## 与网关的分工

- 只有网关：同以前。
- 只有 fetch：一切出站 TCP 交给 fetch；HTTP、HTTPS、WebSocket 能用，别的协议的连接被重置；没有 UDP；DNS 只有替身地址（`dns` 选项无效）。
- 两者都有（`src/kernel/net/route.ts`）：**按主机分**——`hosts` 里的、以及 `inject` 的主机走 fetch，其余 TCP 和全部 UDP 走网关。不按协议分：HTTPS 要在知道服务器允不允许跨域之前就决定由谁解密，解密之后就不能再交给网关（box 信任的是本次启动的 CA，网关那一路要真实证书）。用途：把允许跨域的大流量（包仓库）从网关卸下来，以及只有 fetch 路径能做的密钥注入。

## frame 模式

- frame 里的内核自己发 `fetch()`，Origin 是 frame 的源；frame 的 CSP（`src/frame/protocol.ts` 的 `fetchSources`）因此要放行：有 `allow` 时只放行这些主机的任意端口（`http://<主机>:*` 与 `ws://<主机>:*`，按 CSP 的规则也匹配 https、wss），没有时放行全部（`http: ws:`），再加代理的源。于是 frame 里的 JavaScript 可执行文件（默认关闭）也能直接连这些地址：放行的范围就是内核替程序做的范围（有 `allow` 时就是名单），它们绕过的只是内核的重定向检查和头的规则。
- `handler` 和 `inject` 的请求由嵌入页面做（内核经内核端口发事件，嵌入方回答），不经 frame，CSP 不必放行；只用 `handler` 时 CSP 不放宽。
- 演示页在 frame 模式下默认不开 fetch 网络（`?fetch=1` 打开），隔离测试（`55-frame.mjs`）的“别处都连不上”仍然成立。

## 安全边界

- 证书颁发机构的私钥只在本次启动的内核 Worker 的内存里，不可导出，不持久化；它只被这个 box 信任，浏览器和别的 box 都不认。box 里的程序能读叶证书的私钥（`/run`），也能往自己的信任库里加 CA——它们本来是 root，这不扩大它们的能力。
- 浏览器不带 cookie（`credentials: 'omit'`），程序以页面的源（frame 模式下是 frame 的源）发请求：能读到的只有服务器允许任意源读取的内容，与页面里的脚本对这些服务器的能力相同；打不开用户在别处登录的会话。
- 本机与内网：box 能请求浏览器够得着、又允许跨域的内网地址（浏览器的 Private Network Access 规则仍然适用）。不想要就用 `allow`。

## 密钥注入与白名单

外部 agent 把 box 当执行沙箱时，API key 不应进 box。

- **注入**（`inject`，`fetch-rules.ts` 的 `withInjection`）：值只留在**嵌入页面**里。`boot()` 只把主机名告诉内核；内核把这些主机的请求连同已过滤的头转给页面（`src/kernel/net/fetch-page.ts` 的事件，`src/api/fetchnet.ts` 回答），页面加上头再 `fetch()`，响应分块交回，每块等内核取走才发下一块。所以值不进 box 的内存、文件、环境变量，也不进内核 Worker 和 frame。Node 宿主下在同一个线程里包装 `fetch()`，box 同样碰不到。
  - 只在 HTTPS（和本机回环）上加：明文 HTTP 会把它交给沿途的任何人。
  - 这些请求不跟随重定向（`redirect: 'manual'`）：`fetch()` 会把自定义头带到重定向去的任何主机。浏览器里手动模式看不到目标，内核回 403 说明；Node 宿主把 3xx 原样交给程序。
  - 永不经跨域代理：代理会看到密钥。
  - WebSocket 不注入：浏览器的 `WebSocket` 不能加头。
  - 服务器把请求头回显到响应里时（httpbin 之类），程序当然读得到：只对可信的 API 主机配置。
  - 集成测试在请求进行中扫描所有进程的线性内存（curl、tlsproxy 和它的子进程）、`/proc/*/environ` 和文件，都没有密钥。
- **白名单**（`allow`）：fetch 路径上，连接时按目的主机检查（不在名单里的 `connect()` 得到 `EPERM`），浏览器跟随重定向之后再按最终主机检查（不在名单里回 403）。限制：浏览器已经跟随了重定向，名单外的主机已经收到了那个请求（301/302/303 是不带请求体的 GET）——浏览器里 `fetch()` 不能停在重定向上而又看到去向。

### 经网关（Wisp）的路径：设计与工作量（本轮未实现）

Wisp 路径上 box 自己与真实服务器做 TLS，内核只见密文，所以要做同样的事必须在 box 之外解密再加密：

1. **白名单**：内核在 `connect()` 时按目的名字检查（替身地址换回的名字；字面地址只认名单里的地址），网关加 `--allow-host` 在服务器一侧再查一次（box 绕不过）。约 1 天。缺口：共享 CDN 上的域前置（连允许的名字，SNI/Host 写别的租户），要靠下面的解密才能堵。
2. **注入**，两种做法：
   - **网关解密**（推荐给“agent 用沙箱”的部署）：网关持有密钥和自己的 CA，box 信任这个 CA（`network.trust` 选项把它写进信任目录）；对配置的主机，网关终结 box 的 TLS、加头、再以真实证书连上游。密钥连浏览器都不进。网关里 Node 的 `tls` 与 HTTP/1.1 解析各约 300 行加测试，约 3 天。
   - **浏览器里解密**：同 fetch 路径的 tlsproxy 终结 box 的 TLS，内核解析 HTTP、加头，再由一个**内核自己的 TLS 客户端**（box 之外的辅助 Worker 里的 Mbed TLS，带系统根证书验证真实证书）经 Wisp 连上游；不能交给 box 里的进程做（那样密钥就进了 box）。需要新的 Wasm 导出（内存缓冲上的 TLS 客户端）与重编，约 5 天。

## 测试

- 单元 `tests/unit/fetchnet.test.ts`：请求解析（长度与分块的请求体、流水线、keep-alive、升级、各种不合规）、响应与分块、规则表（npm、git 的真实头）、预检判断、主机匹配、代理 URL、注入；证书（Node 的 `X509Certificate` 验证签名、主机名、IP）；WebSocket 帧；用假 socket 驱动整个桥：改写后交给 `fetch()` 的请求、重新分块、100-continue、HTTP/1.0、403 的说明、合成的重定向、白名单、代理的回退与记忆、注入主机不走代理、按窗口交付、WebSocket 转接；路由；frame 的 CSP 来源。
- 集成 `tests/integration/fetchnet.test.ts`（Node 宿主，演示镜像，`cors-fetch.ts` 是照浏览器规则拦截的假 `fetch()`：去禁用头、发预检并检查、每一跳查 `Access-Control-Allow-Origin`、只露安全的响应头）：curl（HTTP、HTTPS、POST、3 MB 带 100-continue、gzip、重定向、4 MiB 校验）、BusyBox wget、Python 的 urllib、pip 从两台主机的索引安装、git 经跨域代理克隆（服务器是另一个 box 里的 BusyBox httpd 加 git http-backend）、box 里 Node 的 `fetch`/`https.get`/`WebSocket`（对端是 `ws` 包）、npm 从只允许跨域不支持预检的 registry 安装（断言没有预检）；每样都有被拒的情形。注入与白名单另起一个 box：请求进行中扫描进程内存、文件与环境，明文 HTTP 不注入，重定向不跟随，名单外的主机在连接时与重定向后被拒。
- 浏览器 `tests/e2e/steps/44-fetch-net.mjs`（Chromium）：演示页默认打开 fetch 网络；curl 经 HTTP 与 HTTPS（本地 HTTPS 服务器，新的浏览器上下文忽略证书错误；box 一侧的 TLS 是真的）、POST 与自定义头（预检）、浏览器跟随的重定向、不带跨域头的服务器得到 403、curl 的 ws/wss 与 box 里 Node 的 WebSocket；页面一侧注入（服务器收到密钥，box 的文件与环境里没有）、页面的 `handler`、白名单拒绝名单外的名字；frame 模式（另一个源上的 frame，CSP 放行后内核经 HTTP 与 HTTPS 到达服务器）。不带 `demo/apps` 时只用 toolbox 的 `curl` 测明文 HTTP 与 403。

## 限制

- 只有 HTTP/1.1（客户端提供 h2 也协商成 HTTP/1.1）；请求体整体缓冲（至多 128 MiB）；响应没有 `Content-Length`（HEAD 也没有）；不传 trailers。
- 看不到真实的重定向状态码，看不到浏览器不暴露的响应头（如 `ETag`，除非服务器 `Expose-Headers`）；没有 cookie。
- 别的 TCP 协议（ssh、数据库、SMTP）和 UDP 都要网关。
- WebSocket 从浏览器到 box 的方向没有反压（`WebSocket` 接口不能停读），box 不读时消息在内核里累积；box 到浏览器的方向按 `bufferedAmount` 反压。
- 每个 TLS 连接 fork 一次 tlsproxy；同时至多 32 个名字有终结进程。
- 真实站点、Firefox、WebKit 由主会话在工作站复验。
