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
- **重定向**：浏览器里 `fetch()` 照 `redirect: 'follow'` 跟随；Node 宿主用自己的 `fetch()` 时内核逐跳跟随（`redirect: 'manual'` 取 `Location`，照 fetch 规范：至多 20 跳，303 与 POST 的 301/302 改成不带请求体的 GET，跨源时去掉 `Authorization`；下一跳的主机配了注入头或处理函数时回 403，不交给那个处理函数、不加头）。跟随过的 GET/HEAD，内核回一个指向最终地址的 302，由程序自己再请求一次——git 的智能 HTTP、pip 的相对链接都依赖程序知道最终地址；`curl` 不加 `-L` 看到的也是一个重定向。真实的状态码（301/307…）浏览器不给，一律 302。别的方法直接给最终的响应。
- **WebSocket**：握手请求（`Upgrade: websocket`）由内核开一个 `new WebSocket(ws(s)://…)`，打开后回 101（`Sec-WebSocket-Accept` 由内核算），之后在帧和消息之间转换：程序的帧（带掩码、可分片）拼成消息交给浏览器，浏览器的消息写成帧；ping 由内核回 pong；关闭双向传递（浏览器只许 1000 与 3000–4999，其余换成 1000）。帧的编码与 Portal 的 WebSocket 客户端共用 `src/shared/wsframe.ts`。
- **明文 HTTP 与混合内容**：https 页面（安全上下文）里浏览器不许请求明文 `http://`（本机 `localhost`、`127.*` 除外）。所以内核把 80 端口的 `http://主机/…` **改成 `https://主机/…` 去请求**：服务器同时提供 HTTPS 时（绝大多数站点）程序照常拿到内容，只是实际走的是 TLS；服务器**没有** TLS 时请求失败，程序得到 403，说明里写着“这个页面是安全的，不能请求明文 HTTP，所以 http://主机/ 改成了 https://…，没有 TLS 的服务器这样到不了”。别的端口的明文 HTTP（`http://主机:8080/`）不改写，浏览器直接拒绝，说明里同样写明是混合内容。页面本身是 `http://localhost` 之类时没有这回事。
- **地址**：URL 的主机取程序连接的目的地（替身地址换回名字，10.0.2.2 是浏览器所在机器的 127.0.0.1），不取 `Host` 头，所以没有“连 A、Host 写 B”的绕行。重定向的 `Location` 里本机回环写回 10.0.2.2。

## TLS 终结放在哪里

程序做 TLS，内核要先解密才能看到 HTTP。密码运算不放在内核线程：内核线程同时为所有进程服务系统调用，Mbed TLS（WebAssembly）单线程加解密约 41–62 MB/s（docs/architecture.md 的 Node.js TLS 数字），16 MiB 的下载就要让所有进程的系统调用停 0.3–0.4 秒。

于是用现成的 `tlsproxy.wasm`（`tools/toolchain/tlsproxy.c`，curl 一同构建，原是测试用的 TLS 前置）作**内核的辅助进程**，不改 C、不用重编：

- 内核按（证书名、目的主机、端口）起一个 `tlsproxy serve -v <目录> 127.0.0.1:<端口> 10.0.2.4:<k>`：它在 box 里有自己的 Worker，每个连接 fork 一个子进程做握手和加解密，解出的明文连到 `10.0.2.4:k`（`FETCH_ADDRESS`），内核在那里接 `HttpBridge`，`k` 记着这是 `https://<主机>:<端口>`。内核线程只在两条连接之间拷字节。
- 证书名取 ClientHello 的 SNI（解析与 Node 的 TLS 绑定共用 `src/shared/tls-hello.ts`），没有 SNI 时取程序连的地址（10.0.2.2 等，签成 IP 的 subjectAltName）。
- tlsproxy 不配 ALPN，客户端一律走 HTTP/1.1（curl、Node 的 fetch 提供 h2 也一样）。
- 辅助进程监听的端口登记在 `NetStack.internalPorts`，不通告给嵌入方（演示页不会去预览它）。它们在 `ps` 里叫 `[tlsproxy]`（像 Linux 的内核线程那样加方括号，`backend-kernel.ts`），被 box 里的程序杀掉后下一条连接自动再起一个；同时至多 32 个名字有终结进程，多了停最久没用的。
- **内存上限**：tlsproxy 声明 2 GiB 的线性内存，实际用约 3 MiB。WebKit 按每个共享内存声明的上限计入整页的额度（2 GiB 的只能同时有约 23 个），而每条连接 fork 一个进程。所以内核起辅助进程时把上限压到 32 MiB（辅助进程带硬的 `RLIMIT_AS`，经资源上限那一套的 `SpawnOptions.rlimits`，子进程继承；内核建内存时上限取程序声明的与硬 `RLIMIT_AS` 中较小的——程序声明的只是导入内存的上界，不用重编）。
- 代价：第一次连某个名字要起进程，含签证书（3.4 ms）共约 200 ms（Node 宿主）；Chromium 里两次 `curl https://…`（第一次起进程）合计 219 ms。之后每个连接多一次 fork 和一次握手。吞吐（Node 宿主，4 核容器，box 里的 curl 对本机的服务器，16 MiB，3 次）：

  | | 下载 | 上传 |
  | --- | --- | --- |
  | fetch 网络，HTTP | 100–249 ms | 174–224 ms |
  | fetch 网络，HTTPS（tlsproxy 解密） | 331–591 ms（第一次含起进程） | 446–582 ms |
  | 直连后端，HTTP（对照） | 96–167 ms | 139–158 ms |

  HTTPS 约 30–50 MB/s，正是 Mbed TLS 单线程的速度，花在 tlsproxy 的 Worker 里；内核线程只拷两遍字节（密文进出 tlsproxy、明文进出桥），同时间里别的进程照常得到服务。

  一次真实的安装（`tests/integration/fetchnet-bench.ts`：本地 registry 提供 grpc 夹具的整棵依赖树，33 个包、1.9 MiB，box 里 `npm install`，每轮新的 npm 缓存，HTTPS；Node 宿主，4 核容器）：

  | | 耗时（4 轮） | 请求 | tlsproxy 进程 |
  | --- | --- | --- | --- |
  | fetch 网络 | 2892–3608 ms（第一轮含起终结进程） | 68 个 GET，没有预检 | 同时 16 个（1 个父进程 + npm 的 15 条连接各 fork 一个），共 16 个 |
  | 经 Wisp 网关（box 自己做 TLS） | 2737–3013 ms | 66 | 0 |

  多 5–20%。同一脚本对更大的项目和别的负载（Node 宿主，4 核容器）：

  | 负载 | fetch 网络 | 对照 | tlsproxy 峰值（实用 / 声明的内存） | 进程（即 Worker）峰值 |
  | --- | --- | --- | --- | --- |
  | vite + react（vite-react-ts 夹具，51 个包、9.4 MiB、239 个 GET），冷缓存 2 轮 | 4831–4856 ms | 网关 4179–4568 ms | 16 个（50 / 512 MiB） | 17 |
  | 35 个不同主机同时各一个 HTTPS 请求 | 4056 ms | — | 36 个（113 / 1152 MiB），先后 71 个 | 42 |
  | 20 个请求，每个新开连接 / 同一连接 / 明文每个新开 | 1406 / 164 / 72 ms | — | — | — |

  每条新的 HTTPS 连接比复用一条多约 62 ms（一次 fork 加一次握手）。npm 的连接是保持的（至多 15 条），进程数封顶在 16；主机多时，终结进程按名字至多 32 个，每个的子进程只随同时打开的连接数增长。按这些数字不另加“总进程数/总内存”的上限：最坏的 35 个主机也只声明 1.1 GiB（WebKit 的额度约 23 个 2 GiB），实际用 113 MiB。要省掉每连接 62 ms，可以让 tlsproxy 一个进程用线程服务所有连接、按 SNI 现取证书（需要改 `tlsproxy.c` 并重编），短连接多的负载才值得。
- **流式**：响应边到边交给程序，从不整体缓冲；桥只在程序读走之后才从 `fetch()` 取下一块（`Delivery` 的窗口），所以服务器也只按程序的速度发。实测（Node 宿主）：256 MiB 经 HTTPS 下载 6.8 s，期间宿主（含内核）比开始时多占的内存至多 6.8 MiB（每 100 ms 先回收垃圾再量）；SSE 由 `curl -N`、Python、box 里 Node 的 `fetch` 逐条收到（看到达时间）；程序中途离开（`curl … | head -c 100000`）时浏览器一侧的 `fetch()` 被取消，服务器看到请求断开。

另一条路是把 Mbed TLS 放进内核自己的辅助 Worker（不是 box 的进程，可以用一个 Worker 服务所有连接、按 SNI 回调签证书），但那要新的 C 导出与重编（或依赖 Node 运行时的原生库的内部接口），这一轮没有做。

## 证书与信任

- **证书颁发机构**（`src/kernel/net/certs.ts`）：每次启动用 WebCrypto 生成 ECDSA P-256 密钥，**不可导出**（`extractable: false`），只在内核 Worker 的内存里，box、磁盘、IndexedDB 都没有；名字带随机后缀（`h5box fetch ca 1a2b3c4d`），两次启动、两个 box 的互不相认。X.509 的 DER 自己写（几十行），已用 `openssl verify -purpose sslserver` 与 `openssl x509 -hash` 核对。生成约 9 ms，每个名字的叶证书约 3 ms（只签一次）。
- **叶证书**：每个名字一把新的 P-256 密钥，有效一年，含 serverAuth 与 subjectAltName。证书和私钥写在 `/run/h5box/tls/<名字>/`，tlsproxy 从那里读——box 里的程序读得到叶证书的私钥，这无妨：程序本来是 root，这个 CA 只在这个 box 里被信任。
- **信任库在默认的位置**：嵌入方第一次启动程序之前（`FetchBackend.environment()`，此时镜像已挂上），内核把 `/etc/ssl/certs/ca-certificates.crt` 换成“原来的内容＋本次的 CA”（`backend-kernel.ts` 的 `extendFile`）：新文件在有程序读它时才去取原文件（启动时不多下载镜像），目录的修改时间照旧。于是 curl、git、Python（OpenSSL）、Node 不看环境变量也信任它：清空环境（`env -i`）的程序、守护进程、路径编死的程序都一样（`/etc/ssl/cert.pem` 是指向它的链接）；系统的根证书仍在包里，配了网关时没交给 fetch 的主机照样验真实证书。它是普通文件：`cp`、`mv`、追加都照常（先试过绑定挂载：挂载点上 BusyBox 的 `cp` 与 `mv` 得到 EEXIST/EBUSY，在真实 Linux 上也一样）。程序之后自己换掉它就用它自己的，内核不再改回。
  - **不落盘**：这个文件标为易失（`MemFile.volatile`），不进快照与导出，下次启动回到镜像里的原文件；有测试：回滚不动它，导出既不带它也不为它写 whiteout，从导出启动的 box 拿到镜像原来的证书包加它自己这次的 CA。代价：fetch 网络开着时，对这个文件就地的改动（`>>`）不进快照；程序换上的新文件照常进快照（若是拷了含本次 CA 的内容，从它启动的 box 多一张私钥已不存在的 CA，无害）。
  - **长期加自己的 CA**：照 Debian 的约定放进 `/usr/local/share/ca-certificates/`（PEM，文件名以 `.crt` 结尾）。fetch 网络每次启动拼证书包时把它们按文件名排在本次的 CA 之前（不含 `BEGIN CERTIFICATE` 的跳过；镜像里没有 `update-ca-certificates`，不用跑）。这个目录要在下次启动时还在：放进导出的快照、从它启动，或者在第一个程序启动之前把它挂成卷（[volumes.md](volumes.md)）。放进去下次启动生效；当场就要用，同时追加到证书包（`cat mine.crt >> /etc/ssl/certs/ca-certificates.crt`，只管本次）。fetch 网络没开时内核不碰证书包，直接追加即可，照常进快照。有测试：放进去的 CA 随导出的快照到了从它启动的 box 的证书包里、排在本次的 CA 之前，不是证书的文件不进去。
  - **默认读哪里**：curl（Mbed TLS）与 git（经 libcurl）读编进去的文件 `/etc/ssl/certs/ca-certificates.crt`；Python 的 OpenSSL 读文件 `/etc/ssl/cert.pem`（指向同一个包的链接）和目录 `/etc/ssl/certs`（里面没有哈希名的文件）；box 里的 Node 读文件 `/etc/ssl/certs/ca-certificates.crt`。都是那一个文件，所以改它就够了。
  - **环境变量作补充**（嵌入方启动的程序，调用方给的同名变量优先）：`SSL_CERT_FILE`、`CURL_CA_BUNDLE`、`REQUESTS_CA_BUNDLE`、`PIP_CERT` 指向上面那个包（这几个是“替换”客户端的证书包，所以必须是系统根证书加本次 CA 的整包，配了网关时真实站点照样验证）；`SSL_CERT_DIR`、`GIT_SSL_CAPATH`（`/run/h5box/certs/<hash>.0`，OpenSSL 式的哈希目录）、`NODE_EXTRA_CA_CERTS`（`/run/h5box/fetch-ca.crt`）是“叠加”的，程序换掉证书包之后仍让它们信任本次的 CA。没有系统证书包（裸内核）时前四个指向 `/run/h5box/fetch-ca.crt`。
  - **谁认哪个变量**（实测：box 里各客户端经 fetch 网络访问一台 HTTPS 服务器，`env -i` 为基准；“认”是指把变量指向一张无关的 CA 时它失败，或把变量指向本次 CA 时它从失败变成功；requests、httpx、aiohttp 是 pip 从本地索引装的 2.34.2、0.28.1、3.14.5）：

    | 客户端 | 清空环境 | 认的变量 |
    | --- | --- | --- |
    | curl | 成功（默认文件） | `CURL_CA_BUNDLE`、`SSL_CERT_FILE`（替换）、`SSL_CERT_DIR`（叠加） |
    | git | 成功（默认文件） | `GIT_SSL_CAINFO`（替换）、`GIT_SSL_CAPATH` |
    | Node（`fetch`、`https`）、npm | 成功（默认文件） | `SSL_CERT_FILE`（替换）、`NODE_EXTRA_CA_CERTS`（叠加） |
    | Python `urllib`、`urllib3`、`aiohttp`（OpenSSL 的默认路径） | 成功 | `SSL_CERT_FILE`（替换）、`SSL_CERT_DIR`（叠加） |
    | `requests`（certifi 的包） | **失败** | `REQUESTS_CA_BUNDLE`、`CURL_CA_BUNDLE` |
    | `httpx`（certifi 的包） | **失败** | `SSL_CERT_FILE`、`SSL_CERT_DIR` |
    | pip（truststore，系统的默认路径） | 成功 | `PIP_CERT`、`REQUESTS_CA_BUNDLE` |

    所以带着内核给的环境，以上全都信任本次的 CA（测试断言了五个 Python 客户端）；清空环境启动、又用 certifi 的程序（requests、httpx）要自己带上变量：`env -i … REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt python3 …`。不把本次 CA 写进 certifi 的包：它在各个虚拟环境的 site-packages 里，装包时才出现，改了还会进快照。
  - BusyBox 的 `wget` 不验证证书。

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

浏览器拒绝了请求（没有跨域头、预检不通过、混合内容）或连不上，`fetch()` 只给一个 `TypeError: Failed to fetch`，分不出是哪一种。内核回 **403**，正文和 `X-H5box-Fetch-Error` 头说明原因（哪个 URL、可能是 CORS、怎么办；明文 HTTP 被改成 HTTPS 或被当作混合内容时也写明），然后关闭连接。选 403 是实测各客户端的反应之后（集成环境，一个不带跨域头的服务器）：

| | 回 502 | 回 403（采用） | 直接断开（BrowserPod 文档描述的做法） |
| --- | --- | --- | --- |
| curl | 0.4 s，正文是说明，`-f` 退出码 22 | 同左 | “Empty reply from server”（52） |
| npm install | **重试约 71 s**，`E502 Bad Gateway` | 1.2 s，`E403 … on a server you do not have access to` | 重试约 71 s，`ECONNRESET` |
| pip install | 重试约 11 s，“No matching distribution” | 2.7 s，同左 | 重试约 11 s，5 条重试警告 |
| git | 0.5 s，说明以 `remote:` 行显示 | 0.5 s，`returned error: 403` | “Empty reply from server” |
| Node 的 fetch | 502 的响应 | 403 的响应 | 抛出 `UND_ERR_SOCKET` |

npm 对 5xx 和网络错误重试（`fetch-retries`），pip 对 500/502/503 和网络错误重试；跨域被拒重试也没用，所以用它们不重试的 403。

## 不部署任何服务器时能做什么

2026-11-17 实测：真实站点，Chromium 153，页面在 `http://127.0.0.1` 上（本仓库的开发容器，出网经它的出站代理）。脚本 `tests/e2e/fetchnet-survey.mjs`（手工运行，要联网）：先在页面里逐个 `fetch()`，被拒的再用 curl 按 CORS 规则复查卡在哪一步；再在演示页的 box 里跑真实命令。密钥都是占位的：API 回的 400/401 能读到，说明跨域已过，换成真密钥也一样。

**浏览器的回答**（“能”= `fetch()` 拿到响应；括号里是被拒的那一步）：

| 类别 | 能 | 不能 |
| --- | --- | --- |
| 包仓库 | registry.npmjs.org（元数据含 scoped 包、tarball）、pypi.org（`/simple/` 的 JSON）、files.pythonhosted.org、proxy.golang.org | index.crates.io（无跨域头） |
| 下载 | raw.githubusercontent.com、cdn.jsdelivr.net（`npm/` 与 `gh/`）、unpkg.com（含跳到最新版的重定向）、Hugging Face（`/api`、`resolve` 小文件、大文件跳到 `cdn.hf.co`）、事件流 stream.wikimedia.org（SSE，首块 0.4 s） | GitHub release 资产（github.com 的 302 无跨域头，跳去的 release-assets.githubusercontent.com 也没有）；github.com、gitlab.com、bitbucket.org 的归档下载（无跨域头）；Gitee 的 `/raw/`（302 无跨域头） |
| git 智能 HTTP | —— | GitHub、GitLab、Gitee、Bitbucket 的 `info/refs`、`git-upload-pack`、`git-receive-pack` 全都没有跨域头；带 `Git-Protocol` 头或 POST 的预检：GitHub 403、GitLab 200 但无跨域头、Gitee 与 Bitbucket 405 |
| git 托管的 REST API | api.github.com、gitlab.com/api/v4、gitee.com/api/v5、api.bitbucket.org/2.0：不带令牌读、带令牌（`Authorization`、`PRIVATE-TOKEN`，要预检）读写都能；GitHub 的 `POST git/blobs`、GitLab 的 `POST repository/commits`（一次提交多个文件）预检通过；Gitee 的 `git/trees`、Bitbucket 的 `src`（原文件）可读 | —— |
| LLM API | Gemini（`streamGenerateContent?alt=sse`，`x-goog-api-key`）、OpenRouter、DeepSeek、Mistral、Groq、通义（DashScope 兼容接口）、Kimi；Anthropic 要带 `anthropic-dangerous-direct-browser-access: true`；OpenAI 的 `/v1/models` | Anthropic 不带那个头（预检 400）；智谱 GLM（预检 200 但无跨域头）；OpenAI 的 `/v1/chat/completions`：预检通过，但 401 不带跨域头——错误响应不带不等于成功响应不带，要真密钥复验 |

未能定论的：GitHub 的 `codeload.github.com` 与 `api.github.com/repos/…/tarball`（本环境的出站代理拦截 `api.github.com/repos/*` 与 codeload，回的 403 不是 GitHub 的；github.com 上的归档链接在第一跳就被拒）：工作站上同样被那台机器的出口代理拦下，测不了，不能当作产品的结果。GitLab API 的归档（`/repository/archive`）curl 看到 `Access-Control-Allow-Origin: *`、200，Chromium 却得到 GitLab 的 406，带上同样的头用 curl 复现不了；工作站复验时跨域同样通过、同样是 406，没有拿到归档，原因没查。

**box 里**（演示页，fetch 网络默认打开）：

| 命令 | 结果 |
| --- | --- |
| `npm install is-number @types/ms`、`python3 -m pip install six` | 成功（npm 2 s） |
| curl raw.githubusercontent.com、Hugging Face 的文件；Python urllib 读 jsDelivr；Node 的 `fetch` 读 unpkg | 成功 |
| `curl -N` 读 Wikimedia 的 SSE | 逐条到达 |
| curl 调 OpenAI `/v1/models`、Gemini 的 SSE 接口，Python 调 Anthropic（带那个头），都用占位密钥 | 得到各家自己的 JSON 错误 |
| 页面一侧 `inject` OpenAI 的密钥，box 里的 curl 不带密钥 | OpenAI 回的错误里认出页面加的密钥（`sk-place…cted`）；工作站上对更新到 7ff9a5b 的演示复验同样通过：box 自己不带密钥，服务器回 401，错误里的密钥掩码认得出是页面加的占位密钥 |
| curl GitHub release 资产；`git clone` GitHub、Gitee、GitLab | 403，`X-H5box-Fetch-Error` 写明原因与出路 |
| 同上，加一个跨域代理（`tools/cors-proxy.mjs` 在本机起，演示页 `&proxy=`） | release 资产与三家的 `git clone --depth 1` 都成功 |

**结论**：什么都不部署，装包（npm、pip、Go 模块）、下载（raw、jsDelivr、unpkg、Hugging Face）、调多数 LLM 的流式接口（密钥用 `inject` 留在页面）、调四家 git 托管的 REST API 都能；git 本身（clone、fetch、push）、GitHub 的 release 资产、各家的归档下载不能，要一个跨域代理或网关。

- 失败时 403 的说明按站点类别写（`fetch-rules.ts` 的 `refusalHint`，有单元测试）：git 端点说四家都不许跨域、REST API 可以，要代理或网关；github.com 与它的下载域名指向 raw 与 jsDelivr；api.anthropic.com 缺那个头时说怎么加（含放进 `inject`）；其余是一般的说法。演示页状态栏的悬停文字是上面的结论一句话。
- Anthropic 的头可以和密钥一起放进 `inject`：`{ 'api.anthropic.com': { 'x-api-key': key, 'anthropic-dangerous-direct-browser-access': 'true' } }`。这个头的名字说的是“密钥暴露给浏览器里的代码”；用 `inject` 时密钥只在嵌入页面里，风险在嵌入方。

### git 托管：用跨域代理

**结论**（项目所有者 2026-11-18 定）：没有网关时，git 走 HTTPS 就经无状态的跨域代理 (c)，代理由用户自己部署（`tools/cors-proxy.mjs`）；(a)、(b) 都不做。原因：四家托管的智能 HTTP 端点（`info/refs`、`git-upload-pack`、`git-receive-pack`）都不带跨域头，浏览器里的 `fetch()` 读不到，只有经代理才保持 git 的全部语义。下表是当时比较过的三条路，留作记录。

| | (a) 基于 REST API 的 git remote helper | (b) 只取快照、改动用 API 提交 | (c) 无状态的跨域代理 |
| --- | --- | --- | --- |
| 做法 | box 里一个 `git-remote-<名字>`，`url.<…>.insteadOf` 把 `https://github.com/` 等映射过去；fetch 用 refs、`git/trees?recursive=1`、逐个 blob 的接口写出对象，push 把新提交拆成 blob、tree、commit 再更新 ref；令牌由页面 `inject` | 一个命令（如 `h5git clone/commit`）：取某个提交的文件树（能跨域的归档，否则 tree 加逐个文件）放进工作区并在本地建一个提交；“推送”把与快照的差异做成一次 API 提交（父提交是快照对应的远端 SHA） | `tools/cors-proxy.mjs`（约 80 行，标准 `fetch` 处理函数：Cloudflare Workers、Deno、Bun，Node 下自带服务器）；fetch 网络的 `proxy` 指向它，被拒的源才走它 |
| 能做的 | 普通的 git 命令，但历史是浅的：REST API 不给提交对象的原始字节，重建的提交一般对不上远端的 SHA（例如 GitHub 给的时间是 UTC，丢了原来的时区），只能从一个与远端同树的快照提交开始（tree 与 blob 能重建出相同的 SHA） | 读、改、提交回一个分支；本地有 git 可以看差异 | 完整的 git：任意深度、所有分支、push、四家都行；release 资产、归档同样能下 |
| 限制 | 历史深度 1，拉取上游要重做快照再变基；GitHub 的 API 额度（带令牌 5000 次/小时，不带 60 次），逐个 blob 走 API 时一个 2000 个文件的仓库不带令牌克隆不了（文件内容可改走 raw.githubusercontent.com，不占 API 额度）；`git/trees` 超过 10 万项或 7 MB 被截断；单个 blob 经 API 至多 100 MB；LFS 只拿到指针文件（LFS 的批量接口在 github.com 这类域名上，未实测跨域） | 同 (a) 的额度与大小；没有历史、只对一个分支；冲突靠服务器拒绝（GitHub 更新 ref 时不是快进就 422，GitLab 每个动作带 `last_commit_id`）；Gitee、Bitbucket 的提交接口各不相同（未逐一核对） | 它是要部署的东西（虽然无状态、可免费托管）；令牌经过它，要部署在自己信任的地方；必须限定来源与目标主机，否则是开放代理（参考实现缺省只许四家 git 托管与 GitHub 的下载域名，`ALLOW_ORIGINS` 必填）；重定向多一次往返（浏览器经代理跟随，box 再请求最终地址）；LFS 要把存储的域名也加进去 |
| 工作量（估） | GitHub 一家约一周（helper 协议、对象读写、推送、测试），其余每家 2–3 天 | GitHub 加 GitLab 2–4 天，其余每家 1–2 天 | 已有：参考实现在本仓库，三家的 clone 实测通过；部署是几分钟的事 |

(c) 只有它保持 git 的全部语义，代码量最小，fetch 网络已经支持（`proxy` 选项：先直连，被拒的源才走代理，注入密钥的主机从不走代理）；(b) 只覆盖“改仓库再提交回去”，(a) 工作量最大而历史仍是残缺的。公开的跨域代理（例如 isomorphic-git 项目的 cors.isomorphic-git.org）只适合试用：令牌会经过别人的服务器，也有额度限制。

跨域代理的两个细节（fetch 网络与参考实现都已照做）：代理不替客户端跟随重定向，而是把 `Location` 改写成经代理的地址——git 靠 `info/refs` 最终落在哪里来确定仓库的地址（GitLab 把不带 `.git` 的地址 301 到带 `.git` 的，被代理悄悄跟随时后面的 POST 打到旧地址，得到 422）；fetch 网络把经代理的最终 URL 还原成真实地址（`unproxied`）再告诉 box，并记住那个源也要走代理。

## 配置

浏览器（`src/index.ts`）：

```js
boot({ network: { fetch: true } })                       // 只用 fetch
boot({ network: { fetch: { proxy: 'https://cors.example/?url={url}' } } })
boot({ network: { wisp: 'wss://gw/t/', fetch: { hosts: ['registry.npmjs.org', '*.pythonhosted.org', 'pypi.org'] } } })
boot({ network: { fetch: { handler: (request) => myFetch(request) } } })   // 在嵌入页面上做每个请求
boot({ network: { fetch: { handler: { 'api.example.com': signed, '*.corp.example': withSession } } } })   // 只做这些主机的
boot({ network: { fetch: { inject: { 'api.example.com': { Authorization: 'Bearer …' } } }, allow: ['api.example.com', 'pypi.org'] } })
boot({ network: { wisp: 'wss://gw/t/', allow: ['github.com', '*.githubusercontent.com'], onRequest: (r) => audit.push(r) } })
```

| 选项 | 作用 |
| --- | --- |
| `hosts` | 配了网关时，交给 fetch 的主机（名字、`*.example.com`）；没有网关时不需要（全部交给 fetch） |
| `proxy` | 跨域代理（参考实现 `tools/cors-proxy.mjs`）：含 `{url}` 就替换成编码后的 URL，否则把 URL 接在后面。先直连；GET/HEAD、或需要预检的请求被拒后改走代理，这个源之后的请求直接走代理；不需要预检的 POST 已经到过服务器，不重发。经代理的重定向还原成真实地址告诉 box |
| `handler` | 在嵌入页面上执行、替代 `fetch()` 的 `(Request) => Promise<Response>`。一个函数：接管全部请求（例如都走自己的后端）。按主机的表 `{ 'api.example.com': fn, '*.corp.example': fn2 }`：只接这些主机（写法同 `hosts`、`allow`；名字优先于通配，长的通配优先于短的），其余主机照常由内核 `fetch()`。返回的 `Response` 就是结果；表里的主机不能同时在 `inject` 里。见下文“`inject` 还是按主机的 `handler`” |
| `inject` | 由页面加的请求头，按主机（见下文“密钥注入”） |

`network` 一层（fetch 与网关两条路都管）：

| 选项 | 作用 |
| --- | --- |
| `allow` | 出站主机白名单（见下文）；`inject` 与 `handler` 表里的主机必须在里面，否则 `boot()` 失败（`TypeError: … which the allowlist does not have`）。配了上游解析器（`dns`）时它自动在内 |
| `onRequest` | 在嵌入页面上听每个请求（fetch 路径）和每条连接（网关路径）的结局（`NetRecord`，见下）。它是内核里 `NetStack.onRecord` 的一个订阅者 |

**请求的记录（`NetRecord`，`src/kernel/net/backend.ts`）**：内核里订阅用 `kernel.net.onRecord(listener)`（`NetStack`，返回取消订阅的函数；不经页面，审计这类内核里的事件流直接用它）；后端只经 `BackendKernel.record()` 交出记录，页面的 `onRequest`（经 service 的 `net` 事件）与 Node 的 `network.onRequest` 都是它的订阅者。订阅者抛出的异常被吞掉，不影响 box。

| 字段 | 含义 |
| --- | --- |
| `kind` | `http`：fetch 路径上的一个 HTTP 请求（明文或 tlsproxy 解密之后）；`websocket`：fetch 路径上的一次 WebSocket 打开；`connect`：经网关路径的一条 TCP 连接，或在连接时就被白名单拒绝的（两条路径都有） |
| `time` | 开始的时刻（毫秒，Unix 纪元） |
| `host`、`port` | 程序要连的主机名（或地址）与端口 |
| `method`、`url` | 请求方法与完整 URL（`http`、`websocket`；`connect` 没有） |
| `status` | 程序得到的状态码：服务器的；fetch 网络自己的 403（被拒或失败）、302（浏览器跟随了重定向时合成的）；WebSocket 打开成功是 101 |
| `bytes` | 交给程序的响应体字节数（`http`） |
| `route` | 走的路：`direct`（浏览器直接 `fetch()`；WebSocket 一律是它）、`proxy`（跨域代理）、`injected`（嵌入页面加了头之后发出）、`handler`（嵌入页面的 `handler` 做的：函数形式的每个请求，表里的主机的请求）、`gateway`（Wisp）、`refused`（白名单拒绝，或注入主机的重定向不跟随）、`failed`（浏览器拒绝或连不上、`handler` 抛错、不透明的重定向） |
| `ms` | 耗时（`http`：从开始到响应写完或失败） |
| `cut` | 程序半途离开或响应中断 |

与早先的不同：函数形式的 `handler` 做的请求原先记 `direct`，现在记 `handler`（两种形式一致）；注入主机的 WebSocket 原先记 `injected`，现在记 `direct`（内核自己开，不加头）；`inject` 之外的代码（`handler`、Node 的 `fetch` 选项）答以不透明重定向时原先记 `refused`，现在记 `failed`。

没有进程号：后端看不到是哪个进程发起的连接；要的话在 `NetStack` 发起出站连接处补（那里知道套接字）。经网关的连接只记打开（不记字节与结束），Node 的 `direct` 后端不记录。

- Node（`createKernel`/`bootH5Box` 的 `network`）：`{ fetch: true }` 或 `{ fetch: { fetch, webSocket, proxy, inject, handler, hosts } }`（`handler` 同浏览器：一个函数或按主机的表，在宿主的线程里执行，表外的主机交给 `fetch`），可与 `wisp` 并用，同一层可给 `dns`、`allow`、`onRequest`；默认用 Node 自己的 `fetch()`（没有 CORS）。命令行 `h5box --net fetch`。
- 演示站的两个页面（首页的桌面与 `/dev.html` 的开发者视图，同一份解析 `demo/network.ts`）：没有 `?net=`、不在 frame 里时默认打开（开发者视图的状态栏写“HTTP(S) through fetch()”，悬停是能到哪里、不能到哪里）；`?fetch=0` 关，`?fetch=1` 在 frame 里或与网关一起打开，`&proxy=` 给跨域代理（如 `&proxy=https://<代理>/?{url}`）。
- **默认**：`boot()` 默认仍没有网络。理由：嵌入方不说就没有网络是现有的安全默认（考试、演示这类嵌入依赖它），打开 fetch 网络后 box 里的程序能以页面的源向任意允许跨域的服务器发请求；frame 模式下还要放宽 CSP。要“打开网页就能装包”，嵌入方写一句 `network: { fetch: true }`，演示页已经这样做。

## 与网关的分工

- 只有网关：同以前。
- 只有 fetch：一切出站 TCP 交给 fetch；HTTP、HTTPS、WebSocket 能用，别的协议的连接被重置；没有 UDP；DNS 只有替身地址（`dns` 选项无效）。
- 两者都有（`src/kernel/net/route.ts`）：**按主机分**——`hosts` 里的、`inject` 的、`handler` 表里的主机走 fetch，其余 TCP 和全部 UDP 走网关。不按协议分：HTTPS 要在知道服务器允不允许跨域之前就决定由谁解密，解密之后就不能再交给网关（box 信任的是本次启动的 CA，网关那一路要真实证书）。用途：把允许跨域的大流量（包仓库）从网关卸下来，以及只有 fetch 路径能做的密钥注入。

## frame 模式

- frame 里的内核自己发 `fetch()`，Origin 是 frame 的源；frame 的 CSP（`src/frame/protocol.ts` 的 `fetchSources`）因此要放行：有 `allow` 时只放行这些主机的任意端口（`http://<主机>:*` 与 `ws://<主机>:*`，按 CSP 的规则也匹配 https、wss），没有时放行全部（`http: ws:`），再加代理的源。于是 frame 里的 JavaScript 可执行文件（默认关闭）也能直接连这些地址：放行的范围就是内核替程序做的范围（有 `allow` 时就是名单），它们绕过的只是内核的重定向检查和头的规则。
- `handler`（两种形式）和 `inject` 的请求由嵌入页面做（内核经内核端口发事件，嵌入方回答），不经 frame，CSP 不必放行；`handler` 是一个函数时 CSP 不放宽。按主机的表之外的主机仍由 frame 里的内核 `fetch()`，CSP 照上一条放行（表里的主机也在内：它们的 WebSocket 由内核开）。
- 演示页在 frame 模式下默认不开 fetch 网络（`?fetch=1` 打开），隔离测试（`55-frame.mjs`）的“别处都连不上”仍然成立。

## 安全边界

- 证书颁发机构的私钥只在本次启动的内核 Worker 的内存里，不可导出，也不写进任何存储；它只被这个 box 信任，浏览器和别的 box 都不认。box 里的程序能读叶证书的私钥（`/run`），也能往自己的信任库里加 CA——它们本来是 root，这不扩大它们的能力。
- `fetch()` 不带 cookie（`credentials: 'omit'`；`handler` 自己决定的除外），程序以页面的源（frame 模式下是 frame 的源）发请求：能读到的只有服务器允许任意源读取的内容，与页面里的脚本对这些服务器的能力相同；打不开用户在别处登录的会话。这一条只对 fetch 成立。
- WebSocket 的握手由浏览器的 `WebSocket` 发，它没有不带 cookie 的选项：带不带、带哪些由浏览器定（目标站点 cookie 的 `SameSite`、浏览器的第三方 cookie 策略）。所以 box 里的程序经 WebSocket 可能以用户在那个站点的身份连上去，读写那条连接上的消息（服务器不查 `Origin` 时就是跨站 WebSocket 劫持）。页面模式下 box 与嵌入页同源，嵌入页与同站的 cookie 照浏览器的规则随握手去；frame 模式下内核在专用的源上，对多数站点是第三方，常被浏览器挡掉，但不该指望。嵌入方应当把 WebSocket 当作“可能带着用户 cookie”的出口：不能接受时用 `allow` 只放行不靠 cookie 认人的主机，或让出站走网关（连接从网关出去，不带浏览器的 cookie）。哪些浏览器在什么条件下带上，没有在浏览器里验过。
- 本机与内网：box 能请求浏览器够得着、又允许跨域的内网地址（浏览器的 Private Network Access 规则仍然适用）。不想要就用 `allow`。

## 密钥注入与白名单

外部 agent 把 box 当执行沙箱时，API key 不应进 box。

- **注入**（`inject`，`fetch-rules.ts` 的 `withInjection`）：值只留在**嵌入页面**里。`boot()` 只把主机名告诉内核；内核把这些主机的请求连同已过滤的头转给页面（`src/kernel/net/fetch-page.ts` 的事件，`src/api/fetchnet.ts` 回答），页面加上头再 `fetch()`，响应分块交回，每块等内核取走才发下一块。所以值不进 box 的内存、文件、环境变量，也不进内核 Worker 和 frame。Node 宿主下在同一个线程里包装 `fetch()`，box 同样碰不到。
  - 只在 HTTPS（和本机回环）上加：明文 HTTP 会把它交给沿途的任何人。
  - 这些请求不跟随重定向（`redirect: 'manual'`）：`fetch()` 会把自定义头带到重定向去的任何主机。浏览器里手动模式看不到目标，内核回 403 说明；Node 宿主把 3xx 原样交给程序。
  - 永不经跨域代理：代理会看到密钥。“记住该源改走代理”也不会落到它们身上：是否可用代理在查那张表之前就按主机定了（单元测试：同一个注入的主机连续两次被拒，两次都直连）。
  - WebSocket 不注入：浏览器的 `WebSocket` 不能加头。
  - 服务器把请求头回显到响应里时（httpbin 之类），程序当然读得到：只对可信的 API 主机配置。
  - 集成测试在请求进行中扫描所有进程的线性内存（curl、tlsproxy 和它的子进程）、`/proc/*/environ` 和文件，都没有密钥。
  - 与 `allow` 一起用时，注入的主机必须在名单里，否则启动失败：只能加头却永远连不上的配置一定是写错了。
- **`inject` 还是按主机的 `handler`**：
  - 固定的头（API key）用 `inject`：值不经任何代码，内核替它守规矩——只在 HTTPS 上加、不跟随重定向、不走代理。
  - 要页面自己的代码时用按主机的 `handler`：头是动态的（会过期要刷新的令牌、按请求签名）、要带 cookie（`fetch(request, { credentials: 'include' })`，例如页面自己的后端或同站的会话）、要改写请求或换个地址去做。内核只知道表里的主机名，函数留在页面里。
  - 选路与 `inject` 相同：按程序实际连接的目的主机（替身地址换回的名字），不看 `Host` 头和 SNI——box 里的程序不可信（集成测试：`Host` 头写表里的主机、`curl --resolve` 把表里的名字指到别的主机的地址，都到不了处理函数）。永不经跨域代理。同一个主机不能既在 `inject` 又在表里（通配重叠也算），`boot()` 以 `TypeError` 失败：处理函数自己能加头。
  - 返回的 `Response` 就是结果：跟不跟重定向、带不带凭据由处理函数定，内核不加 `inject` 那种“不跟随”的限制。它跟随了（`Response.redirected`）时与浏览器的 `fetch()` 一样：最终主机不在 `allow` 里回 403，GET/HEAD 回 302 让程序自己去最终地址（那一次按最终主机重新选路）；它答以不透明的重定向（`redirect: 'manual'`）时回 403 说明；它抛错时回 403，说明里是“failed in the embedder's handler for <主机>: <错误>”。程序离开时 `request.signal` 中止。
  - WebSocket 与注入的主机一样：内核自己用浏览器的 `WebSocket` 打开，不经处理函数、不加头，记录为 `direct`。
  - 安全：处理函数收到的是 box 里不可信程序发出的请求，方法、路径、头、请求体都由它们定。不要把凭据加到表外的主机上（一个函数接管全部时，加凭据之前先看 `new URL(request.url).hostname`）；带上 cookie 等于让 box 里的任何程序以用户的身份使用这个主机的每个接口，只对能接受这一点的主机这样做。服务器把凭据回显到响应里时程序读得到。
- **白名单**（`network.allow`，名字、`*.example.com`、地址、`*`）：
  - 只认主机名（`shared/hosts.ts` 的 `canonicalHost`）：字母、数字、`-`、`_` 组成的标签，总长 ≤ 253；IPv4、IPv6 地址（`::1` 与 `[::1]` 同一个）；最后一段是数字写法的名字（`0x7f.1`、`2130706433`、`1.2.3`，URL 会当成 IPv4）只认点分十进制的 IPv4，别的不是主机。大小写、末尾的点不算数，名单项也一样（`*.Example.com.` 即 `*.example.com`）；国际化域名只认 punycode（`xn--…`）；带端口、`/`、`?`、`#`、`\`、`@`、空格的一概不是主机，连 `*` 也不匹配。`*.example.com` 按整个标签匹配（`a.example.com`、`a.b.example.com`，不含 `example.com` 与 `xexample.com`）。box 的解析器（10.0.2.3）只给主机名替身地址，别的名字 `NXDOMAIN`；fetch 路径连接时再查一次，并核对拼出的 URL 的 `hostname` 就是放行的那个主机，不是就 400。网关的 `--allow-host` 用同一个函数。（修之前名单里有一个通配项时，`evil.test/x.example.com` 这样的名字被放行、请求发到 `evil.test`：kernel-review.md K2。）
  - fetch 路径：连接时按目的主机检查（不在名单里的 `connect()` 得到 `EPERM`）。重定向：Node 宿主（用它自己的 `fetch()`）逐跳查，下一跳的主机不在名单里就回 403，那台主机根本收不到请求；浏览器宿主做不到——`fetch()` 不能停在重定向上而又看到去向，只能在浏览器跟随之后按最终主机检查（不在名单里回 403），名单外的主机已经收到了那个请求（带着查询串；301/302/303 是不带请求体的 GET）。嵌入方在 Node 上自带的 `fetch`（`network.fetch.fetch`）同浏览器。网关不替盒里发 HTTP 请求，没有这回事。
  - 网关路径（`route.ts` 的 `AllowedBackend`）：每条连接、每个数据报按程序要连的名字检查（替身地址换回的名字；字面地址只认名单里列的地址），不在名单里的 `connect()` 得到 `EPERM`、数据报得到 `EPERM` 的错误，网关根本收不到。网关自己再查一次：`node gateway/main.ts --allow-host ok.example --allow-host '*.cdn.example'`（`GatewayOptions.allowHosts`，TCP 与 UDP，在解析名字之前；不在名单里关流 0x48，内核报 `EPERM`），box 绕不过；与内核的名单可以不同，以较严的为准（集成测试：两边都允许的通、内核拒的网关根本没收到、只有内核允许的被网关拒）。
  - 缺口：共享 CDN 上的域前置（连允许的名字，TLS 的 SNI、HTTP 的 Host 写别的租户），名字检查看不见，要靠下面的“网关解密”才能堵。fetch 路径没有这个缺口（URL 的主机就是连接的目的地）。

### 经网关（Wisp）的路径上的注入：设计与工作量（本轮未实现）

Wisp 路径上 box 自己与真实服务器做 TLS，内核只见密文，所以要注入必须在 box 之外解密再加密，两种做法：
- **网关解密**（推荐给“agent 用沙箱”的部署）：网关持有密钥和自己的 CA，box 信任这个 CA（`network.trust` 选项把它写进信任目录）；对配置的主机，网关终结 box 的 TLS、加头、再以真实证书连上游。密钥连浏览器都不进。网关里 Node 的 `tls` 与 HTTP/1.1 解析各约 300 行加测试，约 3 天。
- **浏览器里解密**：同 fetch 路径的 tlsproxy 终结 box 的 TLS，内核解析 HTTP、加头，再由一个**内核自己的 TLS 客户端**（box 之外的辅助 Worker 里的 Mbed TLS，带系统根证书验证真实证书）经 Wisp 连上游；不能交给 box 里的进程做（那样密钥就进了 box）。需要新的 Wasm 导出（内存缓冲上的 TLS 客户端）与重编，约 5 天。

## 测试

- 单元 `tests/unit/fetchnet.test.ts`：请求解析（长度与分块的请求体、流水线、keep-alive、升级、各种不合规）、响应与分块、规则表（npm、git 的真实头）、预检判断、主机匹配、代理 URL、注入；证书（Node 的 `X509Certificate` 验证签名、主机名、IP）；WebSocket 帧；用假 socket 驱动整个桥：改写后交给 `fetch()` 的请求、重新分块、100-continue、HTTP/1.0、403 的说明、合成的重定向、白名单、代理的回退与记忆、经代理的重定向还原成真实地址（`unproxied`）、注入主机不走代理（连续两次也不被记住）、按窗口交付、WebSocket 转接、明文升级的说明、按站点类别的失败说明（`refusalHint`）、每个请求的记录；路由；两条路上的白名单（网关路径的连接与数据报、上游解析器自动在内、`inject` 不在 `allow` 里时报错）；按主机的 `handler`（名字优先于通配、长的通配优先、与表的书写顺序无关；表外的主机交给 `fetch`；表里的主机不在 `allow` 里、与 `inject` 重叠时报错；不走代理，一个函数接管全部时代理照旧；处理函数抛错与不透明重定向的说明；记录为 `handler`；注入主机的 WebSocket 记 `direct`）；frame 的 CSP 来源。网关的 `allowHosts` 在 `tests/unit/gateway.test.ts`。
- 集成 `tests/integration/fetchnet.test.ts`（Node 宿主，演示镜像，`cors-fetch.ts` 是照浏览器规则拦截的假 `fetch()`：去禁用头、发预检并检查、每一跳查 `Access-Control-Allow-Origin`、只露安全的响应头），每个客户端都有成功与被拒两种情形：curl（HTTP、HTTPS、POST、3 MB 带 100-continue、gzip、重定向、4 MiB 校验）、BusyBox wget、Python 的 urllib 与 requests（pip 自带的那份，certifi）、pip 从本地索引装上的 requests、httpx、urllib3、aiohttp（带内核的环境全部成功、被拒全部 403；清空环境时 requests、httpx 因 certifi 失败，补上变量即成功）、pip 从两台主机的索引安装、git 克隆 smart HTTP 仓库（服务器是另一个 box 里的 BusyBox httpd 加 git http-backend，没有跨域头，经跨域代理成功、不经则 403）、box 里 Node 的 `fetch`/`https.get`/`WebSocket`（对端是 `ws` 包）、npm 从只允许跨域不支持预检的 registry 安装（断言没有预检）、清空环境（`env -i`）启动的 curl 与 Python。另有：默认证书包以本次的 CA 结尾；大文件流式（服务器发出前 1 MiB 后扣住其余，curl 先拿到这 1 MiB——看流式要 `curl -N`，否则 curl 写文件的 stdio 缓冲会压住最后几百字节，不经 fetch 网络也一样）；事件流（SSE）由 Python 与 box 里 Node 的 `fetch` 逐条收到；256 MiB 下载时宿主多占的内存（回收后）不超过 16 MiB；程序中途离开时服务器看到请求被取消；辅助进程叫 `[tlsproxy]`、上限 32 MiB、被 `kill -9` 后下一条连接照常。注入与白名单另起一个 box：请求进行中扫描进程内存、文件与环境，明文 HTTP 不注入，重定向不跟随，名单外的主机在连接时与重定向后被拒，记录里有注入、被拒；box 自己的 CA 随导出的快照到下一个 box 的证书包里。按主机的 `handler` 另起一个 box（表里两个名字与一个通配，旁边一个注入的主机）：表里的主机到了处理函数（名字优先于通配）、处理函数加的头与 POST 的请求体服务器收到、其余主机走 `fetch()` 与注入且处理函数没收到、`Host` 头与 `--resolve` 换地址都骗不到处理函数、处理函数抛错得到 403、白名单拒绝名单外的主机、记录里是 `handler`；表里的主机不在 `allow` 里、与 `inject` 重叠时 `bootH5Box` 以 `TypeError` 失败。经真实网关的白名单：内核与 `--allow-host` 各拒一类，连接的记录；内核里的订阅者（`kernel.net.onRecord`）不经嵌入方收到同样的记录，取消后不再收到，抛异常的订阅者不影响别的。
- 实测脚本 `tests/integration/fetchnet-bench.ts`（手工运行）：上文 npm 安装、35 个主机、新连接代价的数字。
- 实测脚本 `tests/e2e/fetchnet-survey.mjs`（手工运行，要联网）：“不部署任何服务器时能做什么”的两张表；`--proxy` 给 box 的 fetch 网络一个跨域代理（如本机起的 `tools/cors-proxy.mjs`）。
- 浏览器 `tests/e2e/steps/44-fetch-net.mjs`（Chromium）：演示页默认打开 fetch 网络；curl 经 HTTP 与 HTTPS（本地 HTTPS 服务器，新的浏览器上下文忽略证书错误；box 一侧的 TLS 是真的）、POST 与自定义头（预检）、浏览器跟随的重定向、不带跨域头的服务器得到 403、curl 的 ws/wss 与 box 里 Node 的 WebSocket；页面一侧注入（服务器收到密钥，box 的文件与环境里没有）、页面的 `handler`（一个函数接管全部；按主机的表：处理函数在页面上 `fetch()` 并加的头服务器收到，其余主机照常，记录里分别是 `handler` 与 `direct`）、白名单拒绝名单外的名字、页面的 `onRequest` 收到注入与被拒的记录；frame 模式（另一个源上的 frame，CSP 放行后内核经 HTTP 与 HTTPS 到达服务器）。不带 `demo/apps` 时只用 toolbox 的 `curl` 测明文 HTTP 与 403。

## 限制

- 只有 HTTP/1.1（客户端提供 h2 也协商成 HTTP/1.1）；请求体整体缓冲（至多 128 MiB）；响应没有 `Content-Length`（HEAD 也没有）；不传 trailers。
- 看不到真实的重定向状态码，看不到浏览器不暴露的响应头（如 `ETag`，除非服务器 `Expose-Headers`）；没有 cookie。
- 别的 TCP 协议（ssh、数据库、SMTP）和 UDP 都要网关。
- WebSocket 从浏览器到 box 的方向没有反压（`WebSocket` 接口不能停读），box 不读时消息在内核里累积；box 到浏览器的方向按 `bufferedAmount` 反压。
- 每个 TLS 连接 fork 一次 tlsproxy（每个 32 MiB 上限）；同时至多 32 个名字有终结进程。
- fetch 网络开着时，对 `/etc/ssl/certs/ca-certificates.crt` 就地的改动不进快照；长期的 CA 放 `/usr/local/share/ca-certificates/`（见“信任库在默认的位置”）。
- 浏览器：Firefox 的 `^44-` 全过；WebKit 的 `^44-` 在整套回归（7ff9a5b）里通过，早先有过两次偶发超时，没能定位（architecture.md 的缺口 15）。真实站点的复验见上面“不部署任何服务器时能做什么”。
