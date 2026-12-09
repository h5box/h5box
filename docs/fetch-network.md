# fetch 网络：不要网关的出站 HTTP(S)

> 现状：内核在套接字层拦截出站 HTTP/HTTPS/WebSocket，转由宿主 `fetch()` 与 `WebSocket` 发出再重帧回 HTTP/1.1，免部署 Wisp 网关。浏览器宿主受 CORS 约束且响应仅见 CORS 暴露头；**Node 宿主默认用自带 `fetch()`（`h5box --net fetch`），无 CORS 限制且可见过滤表外全部响应头**——Node 集成测通后上浏览器仍须按浏览器规则核对（参照 BrowserPod 公开文档的套接字拦截、每启动 CA 与去噪思路，独立实现）。核心实现见 [`src/kernel/net/fetch.ts`](../src/kernel/net/fetch.ts)、[`fetch-http.ts`](../src/kernel/net/fetch-http.ts)、[`fetch-rules.ts`](../src/kernel/net/fetch-rules.ts)、[`certs.ts`](../src/kernel/net/certs.ts)、[`route.ts`](../src/kernel/net/route.ts)、[`src/api/fetchnet.ts`](../src/api/fetchnet.ts) 与 [`src/shared/hosts.ts`](../src/shared/hosts.ts)；公共选项与 `NetRecord` 定义见 [`src/index.ts`](../src/index.ts)、[`src/node/index.ts`](../src/node/index.ts)、[`src/kernel/net/backend.ts`](../src/kernel/net/backend.ts)。出站网络总览见 [architecture.md](architecture.md#出站网络)，frame 隔离见 [architecture.md](architecture.md#隔离的源)，审计归属见 [audit.md](audit.md)。

## 做法与取舍

- **为什么 `boot()` 默认无网络**：考试/演示等嵌入场景依赖“未配置即零出网”的安全默认；打开 fetch 后盒内程序即可以页面源请求任意允许跨域的站点，frame 模式下还须放宽 CSP。演示站两页（`demo/network.ts`）无 `?net=` 且非 frame 时默认打开（`?fetch=0/1`、`&proxy=`）。
- **协议分流与先开口协议坑**：连接建立时内核未知协议，等盒内首包分流——`0x16` 走 TLS 终结、HTTP 请求行走 `HttpBridge`、其余（SSH、数据库等）直接 `ECONNRESET`；**服务端先开口的协议（SMTP、MySQL）无网关时不会主动断开，只能等到客户端超时**。
- **HTTP/1.1 缓冲与重帧**：浏览器不能在 HTTP/1.1 上流式上传，请求体须整份缓冲，**单请求与全连接合计均限 128 MiB，且经 `kernel.chargeMemory()` 计入 box `limits.memoryBytes`**（超限回 413）；`Expect: 100-continue` 由内核当场回答（不等上游校验）。浏览器已解压响应体故需重帧：保持连接用分块，`Connection: close` 与 HTTP/1.0 用关闭定界——迁就 toolbox `curl` 等不解分块的极简客户端。
- **重定向与合成 302**：浏览器 `fetch()` 走 `redirect: 'follow'`；Node 用自带 `fetch()` 时由内核逐跳跟随（`hops: !f.fetch`，仅初始主机走 `direct` 生效，≤ 20 跳，按规范改方法与去跨源 `Authorization`；下一跳不在 `allow` 或落到 `inject`/按主机 `handler` 时回 403 且不发往该跳）。跟随过的 GET/HEAD 合成 **302** 回给盒内（不暴露真实 301/307/308），因 git 智能 HTTP 与 pip 相对链接依赖获知最终地址（`curl` 不加 `-L` 亦见 302）；非 GET/HEAD 直接返最终响应；`Location` 内本机回环改写回 `10.0.2.2`。
- **安全上下文混合内容改写**：`fetch.ts` 的 `mixed()` 按 `globalThis.isSecureContext === true` 判断（**`http://localhost`/`http://127.0.0.1` 页面同样为真**，不仅 `https:`）：对本机（`localhost`、`*.localhost`、`127.*`、`[::1]`）以外的主机，80 端口明文 `http://` 与 `ws://` 均改写为 `https://` / `wss://`（无 TLS 站点失败回 403，但仅 HTTP 失败附 `mixedNote()` 说明，**WebSocket 失败不附**）；其余端口不改写——`https:` 页面由浏览器按混合内容拒绝，**`http://localhost` 页面不会被浏览器按混合内容拦截**，但若 HTTP 请求因其他原因（如 CORS/不可达）失败，内核仍因 `mixed()` 为真在 403 说明里附带混合内容提示。URL 主机恒取连接目的主机（替身地址换回名字、`10.0.2.2` → `127.0.0.1`），绝不看 `Host` 头（堵死“连 A、Host 写 B”）。
- **头的规则（`fetch-rules.ts`）**：包仓库多许任意源却拒预检（npm 预检回 404，PyPI 仅许 `Content-Type`、`If-*`），故过滤分帧头、浏览器禁用头与客户端噪声头（`User-Agent`、`Cache-Control`、`If-None-Match`/`If-Modified-Since`、`npm-*`、`pacote-*` 等），使 npm 与 pip 零预检；`Accept`/`Content-Type`/`Range`/`Authorization`/`Git-Protocol` 等有语义头保留——其中简单 `Content-Type`、合法 `Range` 等 CORS 安全头不触发预检，其余不安全头与非 GET/HEAD/POST 方法须目标支持预检。默认 `fetch()` 带 `mode: 'cors'`、`credentials: 'omit'`、`cache: 'no-store'`（`handler` 可自定 `credentials`）；响应去掉分帧/解压/`Set-Cookie`/`Alt-Svc`，浏览器仅见 CORS 暴露头（如 `ETag` 须 `Access-Control-Expose-Headers`），**Node 宿主无 CORS 限制且可见过滤表外全部响应头**。
- **WebSocket**：共用 `shared/wsframe.ts`，向浏览器关闭仅许 1000 或 3000–4999（余改 1000），回盒内将 1005/1006 改 1000；ping 由内核直回 pong。

## TLS 终结与性能

- **为何用 `tlsproxy.wasm` 辅助进程而非放内核线程**：单线程 Mbed TLS Wasm 加解密仅约 41–62 MB/s（[architecture.md](architecture.md)“TLS、HTTPS 与 crypto”），放内核线程会让 16 MiB 下载冻结全 box 系统调用 0.3–0.4 s。内核直接复用已有 `tools/toolchain/tlsproxy.c`（独立 Worker、每连接 fork 一次、明文转 `10.0.2.4:k`）免改 C 重编；多线程 `tlsproxy`（仅短连接多的负载才值得改）或内核自有 Mbed TLS 辅助 Worker（须新 C 导出重编，若复用 Node 原生库会耦合内部接口）虽可省每连接 ~62 ms，均未采用。
- **跨模块约定与硬上限**：
  - 叶证书名取 ClientHello SNI（`shared/tls-hello.ts`），无 SNI 时取连接地址（如 `10.0.2.2` 签 IP SAN）；不配 ALPN，客户端一律走 HTTP/1.1。
  - **防替换（K6）**：`attach` 时经 `watchHelper` 钉住 `/usr/bin/tlsproxy`，内核仅从普通基础镜像（不含快照层）或宿主带执行位写入的不可变 Wasm 源编译启动（拒 `#!` 与 JS 可执行文件），盒内替换/删/链/挂均无效（[security/kernel-review.md](security/kernel-review.md) K6）。
  - 监听端口记进 `NetStack.internalPorts`（不通告嵌入方/Portal，`portService` 拒以 `EPERM`）；`ps` 显 `[tlsproxy]`，不进 `box.audit`（但 HTTPS 请求经 `Audit.onBehalf` 归到发起进程，见 [audit.md](audit.md)）；被盒内杀掉后下条连接自动重启；LRU 上限 32 个 `(name, host, port)` 终结进程。
  - **32 MiB 硬上限**：`tlsproxy` 声明 2 GiB 线性内存（实占 ~3 MiB），而 WebKit 按声明上限计整页额度（2 GiB 仅约 23 个，[architecture.md](architecture.md)“浏览器差异”缺口 3），故以硬 `RLIMIT_AS = 32 MiB`（子进程继承）压导入内存上界，无需重编。
- **实测数字**（Node 宿主 4 核容器；`tests/integration/fetchnet-bench.ts` 与集成测试）：
  - 首次连新主机起终结进程约 200 ms（含签叶证书 3.4 ms）；Chromium 两次 `curl https://…`（首次含起进程）共 219 ms。
  - 16 MiB 本机 curl（3 次）：fetch HTTP 100–249 / 174–224 ms（下/上），HTTPS 331–591（首次含起进程）/ 446–582 ms（~30–50 MB/s，属 Mbed TLS 单线程速，不堵内核）；直连 HTTP 对照 96–167 / 139–158 ms。

  | 负载（`fetchnet-bench.ts`，HTTPS 冷缓存） | fetch 网络 | 对照 | tlsproxy 峰值（实占 / 声明） | 进程峰值 |
  | --- | --- | --- | --- | ---: |
  | `grpc`（33 包、1.9 MiB，4 轮） | 2892–3608 ms（68 GET、0 预检） | Wisp 2737–3013 ms（66 GET，+5–20%） | 16 个（1 父 + npm 15 连接） | — |
  | `vite-react-ts`（51 包、9.4 MiB、239 GET，2 轮） | 4831–4856 ms | Wisp 4179–4568 ms | 16 个（50 / 512 MiB） | 17 |
  | 35 个不同主机同时各 1 HTTPS 请求 | 4056 ms | — | 36 个（113 / 1152 MiB），先后 71 个 | 42 |
  | 20 请求：每条新 HTTPS / 复用 HTTPS / 明文新连 | 1406 / 164 / 72 ms | — | 每新 HTTPS 多 ~62 ms（fork + 握手） | — |

  - 据此不另加总辅助进程/总内存上限：35 主机最坏声明 1.1 GiB、实占 113 MiB，npm 长连接封顶 16 进程。
  - **流式与反压**：按 `Delivery` 窗口拉取，256 MiB HTTPS 下载 6.8 s，每 100 ms 先 GC 量得宿主多占内存峰值 ≤ 6.8 MiB（集成断言中位数 < 16 MiB、峰值 < 64 MiB）；SSE 逐条到达（**坑**：`curl` 不加 `-N` 时 stdio 缓冲会压住尾部字节，与 fetch 网络无关，直连同样如此）；盒内中止（`curl … | head -c 100000`）立即取消 `fetch()`。

## 证书与信任

- **每启动 CA**（`certs.ts`）：WebCrypto ECDSA P-256（`extractable: false`，仅驻内核 Worker 内存）；CN 带随机 8 位后缀（`h5box fetch ca <随机 8 位>`）防止两次启动或两个 box 的 CA 混淆，自写 DER 已用 `openssl verify -purpose sslserver` 与 `openssl x509 -hash` 核对；建 CA 约 9 ms（**有效 10 年**）、签叶约 3 ms（每名独立 P-256 密钥、**有效 1 年**，叶证书与私钥写 `/run/h5box/tls/<名>/`）。盒内本是 root、CA 仅本 box 信任，可读叶私钥不扩权。
- **默认信任库（`extendFile`）与快照边界**：首个宿主启动的程序之前，将 `/etc/ssl/certs/ca-certificates.crt` 替换为惰性易失普通文件（原包 + `/usr/local/share/ca-certificates/*.crt`［须含 `BEGIN CERTIFICATE`，按名排序］+ 本次 CA）：首读才下原文件、保目录 `mtime`/`ctime`、标 `MemFile.volatile`。不用绑定挂载是因为挂载点上 BusyBox `cp`/`mv` 报 `EEXIST`/`EBUSY`（同 Linux）。
  - **为何改一处覆盖四类客户端**：`curl`（Mbed TLS）与 `git`（经 libcurl）默认读编入的 `/etc/ssl/certs/ca-certificates.crt`；Python OpenSSL 读 `/etc/ssl/cert.pem`（指向同一包的符号链接）与 `/etc/ssl/certs`（目录内无哈希名文件）；盒内 Node 读 `/etc/ssl/certs/ca-certificates.crt`；BusyBox `wget` 不验签。四类客户端最终落到同一文件。
  - **快照与持久化自定 CA**：该易失文件不进快照，回滚不动它，**导出时既不带该文件也不写 whiteout**（下次启动拿原包 + 新 CA）。fetch 开启期间对其就地追加（`>>`）不进快照，而**程序整体替换（非就地 `>>`）的新包照常进快照**（内核不再改回；即便拷入了本次 CA，下次启动因旧私钥已不存在亦无害）。长期 CA 须放 `/usr/local/share/ca-certificates/*.crt`（随快照导出，或于首进程启动前挂卷，[volumes.md](volumes.md)；镜像无 `update-ca-certificates`），当场要用再另追加；**fetch 关闭时内核不碰证书包，直接 `>>` 照常进快照**。
- **环境变量分工与各客户端实测表**（调用方同名变量优先）：
  - **替换 vs 叠加**：`SSL_CERT_FILE`/`CURL_CA_BUNDLE`/`REQUESTS_CA_BUNDLE`/`PIP_CERT` 属**替换**式，须指整包（裸内核无系统包时退回 `/run/h5box/fetch-ca.crt`），否则经网关的真实站点验签失败；`SSL_CERT_DIR`/`GIT_SSL_CAPATH`（`/run/h5box/certs`，内含 `<hash>.0`）与 `NODE_EXTRA_CA_CERTS`（`/run/h5box/fetch-ca.crt`）属**叠加**式，程序替换证书包后仍生效。
  - **谁认哪个变量**（实测：box 内各客户端经 fetch 网络访问 HTTPS 服务器，以 `env -i` 为基准；“认”指变量指无关 CA 时失败或指本次 CA 时由败转胜；`requests` 2.34.2、`httpx` 0.28.1、`aiohttp` 3.14.5 由 pip 从本地索引安装）：

    | 客户端 | `env -i`（清空环境） | 认的变量 |
    | --- | --- | --- |
    | `curl` | 成功（默认文件） | `CURL_CA_BUNDLE`、`SSL_CERT_FILE`（替换）、`SSL_CERT_DIR`（叠加） |
    | `git` | 成功（默认文件） | `GIT_SSL_CAINFO`（替换）、`GIT_SSL_CAPATH`（叠加） |
    | Node（`fetch`、`https`）、npm | 成功（默认文件） | `SSL_CERT_FILE`（替换）、`NODE_EXTRA_CA_CERTS`（叠加） |
    | Python `urllib`、`urllib3`、`aiohttp`（OpenSSL 默认路径） | 成功 | `SSL_CERT_FILE`（替换）、`SSL_CERT_DIR`（叠加） |
    | `requests`（certifi 自带包） | **失败** | `REQUESTS_CA_BUNDLE`、`CURL_CA_BUNDLE`（不认 `SSL_CERT_FILE`） |
    | `httpx`（certifi 自带包） | **失败** | `SSL_CERT_FILE`、`SSL_CERT_DIR`（不认 `REQUESTS_CA_BUNDLE`） |
    | `pip`（truststore，系统默认路径） | 成功 | `PIP_CERT`、`REQUESTS_CA_BUNDLE` |

  - 带着内核环境以上全部生效；**清空环境（`env -i`）跑 `requests`/`httpx` 必败**，须显式传 `REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt`（`requests`）或 `SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt`（`httpx`）。不改 certifi 文件（散落各虚拟环境且污染快照）。

## 失败时

浏览器拒绝（无 CORS、预检失败、混合内容）与网络不可达在 `fetch()` 里一律是 `TypeError: Failed to fetch`，内核无法区分，统一回 **403**（正文与 `X-H5box-Fetch-Error` 经 `refusalHint` 按站点类别写原因）并关连接。选 403 而非 502 或直接断开来自集成实测（对无跨域头服务器）：

| 客户端 | 回 502 | 回 403（采用） | 直接断开（BrowserPod 文档做法） |
| --- | --- | --- | --- |
| curl | 0.4 s，正文见说明，`-f` 退 22 | 同左 | `Empty reply from server`（52） |
| npm install | **重试约 71 s**，`E502` | **1.2 s**，`E403` | 重试约 71 s，`ECONNRESET` |
| pip install | 重试约 11 s | **2.7 s** | 重试约 11 s，5 条重试警告 |
| git / Node `fetch` | 0.5 s（`remote:`）/ 502 响应 | 0.5 s（`returned error: 403`）/ 403 响应 | `Empty reply` / 抛 `UND_ERR_SOCKET` |

npm 对 5xx 与网络错误重试（`fetch-retries`），pip 对 500/502/503 与网络错误重试；跨域被拒重试无益，用两者均不重试的 403。

## 不部署任何服务器时能做什么

2026-11-17 实测（Chromium 153，`http://127.0.0.1`，手工脚本 `tests/e2e/fetchnet-survey.mjs`，API 用占位密钥验证跨域放行）：

| 类别 | 直连可用 | 直连不可用（须跨域代理或网关） |
| --- | --- | --- |
| 包仓库 | `registry.npmjs.org`（含 scoped/tarball，npm 2 s）、`pypi.org`（`/simple/` JSON）、`files.pythonhosted.org`、`proxy.golang.org` | `index.crates.io`（无跨域头） |
| 下载与流 | `raw.githubusercontent.com`、`cdn.jsdelivr.net`（`npm/`、`gh/`）、`unpkg.com`（含跳最新版）、Hugging Face（`/api`、`resolve`、大文件跳 `cdn.hf.co`）、`stream.wikimedia.org`（SSE 首块 0.4 s） | GitHub release 资产（302 与 `release-assets.githubusercontent.com` 均无跨域头）；GitHub/GitLab/Bitbucket 归档；Gitee `/raw/`（302 无跨域头） |
| git 智能 HTTP | — | GitHub/GitLab/Gitee/Bitbucket 的 `info/refs`、`git-upload-pack`、`git-receive-pack` 均无跨域头且预检失败（GitHub 403、GitLab 200 无跨域头、Gitee/Bitbucket 405） |
| git REST API | `api.github.com`、`gitlab.com/api/v4`、`gitee.com/api/v5`、`api.bitbucket.org/2.0`（含带令牌读写预检，如 GitHub `POST git/blobs`、GitLab `POST repository/commits`） | — |
| LLM API | Gemini（SSE）、OpenRouter、DeepSeek、Mistral、Groq、通义（DashScope）、Kimi；Anthropic **须带 `anthropic-dangerous-direct-browser-access: true`**（可与密钥同放 `inject`）；OpenAI `/v1/models`（页面 `inject` 掩码实测识别） | Anthropic 缺该头（预检 400）；智谱 GLM（预检 200 无跨域头） |

- **未定论项**：`OpenAI /v1/chat/completions` 预检通过但 401 无跨域头——**错误响应不带不等于成功响应不带**，须用真密钥复验；`codeload.github.com` 与 `api.github.com/repos/*/tarball` 被测试与工作站环境的出口代理拦下，无法定论；GitLab `/repository/archive` 跨域通过但 Chromium 得 406（同头 curl 复现不了，工作站复验同为 406，原因未查）。
- **Anthropic 头的安全边界**：`anthropic-dangerous-direct-browser-access` 头名针对的是“把密钥暴露给浏览器端代码”；经 `inject` 注入时密钥仅留嵌入页面、不进盒，风险在嵌入方而非破坏沙箱边界。
- **git 托管定案（2026-11-18）**：无网关时由用户自部署无状态跨域代理（参考实现 `tools/cors-proxy.mjs`，实测 GitHub release 资产与 GitHub/Gitee/GitLab `git clone --depth 1` 全通）。否决两套替代方案，因仅代理保完整 git 语义且工作量最小：
  - REST remote helper（估 GitHub ~1 周 + 其余每家 2–3 天）：仅浅历史深度 1、拉取上游须重做快照再变基、UTC 时间致提交 SHA 不一致，受 GitHub 60/5000 次/小时、单 blob 100 MB 与 `git/trees` 超 10 万项或 **7 MB** 截断限制；
  - 快照 + API 提交（估 GitHub+GitLab 2–4 天 + 其余每家 1–2 天）：同受额度与大小限制，无历史、仅单分支。
- **跨域代理易踩坑**：
  - 代理**不得替客户端跟随重定向**，须把 `Location` 改写成经代理 URL——否则 GitLab `/repo` → `/repo.git` 301 被代理吞掉后，后续 git POST 打旧地址得 422；内核以 `unproxied` 还原真实最终 URL 并记住该源走代理。代价：重定向比直连**多一次往返**（浏览器经代理跟随，box 再请求最终地址）。
  - 直连优先：仅 GET/HEAD 或需预检的请求失败后改走代理并记住该源；无需预检的 POST 已到服务器不重发。`inject` 与按主机表 `handler` 永不走代理（但函数形式 `handler` 仍触发代理回退）。
  - 令牌会经代理，须部署在可信处并设 `ALLOW_ORIGINS`（Node 入口必填）与 `ALLOW_HOSTS`（默认只放四家 git 托管与 GitHub 下载域且仅上游 HTTPS；LFS 批量接口在 `github.com` 域上未实测跨域，用 LFS 须另放存储域；公开代理如 `cors.isomorphic-git.org` 仅限试用）。

## 密钥注入与白名单

- **`inject` 约束**：值仅留嵌入页面（`fetch-page.ts`/`api/fetchnet.ts`，响应按块反压），不进 box、内核 Worker 或 frame（集成测试请求途中扫全进程线性内存、`/proc/*/environ` 与文件均无密钥）。匹配按**对象书写顺序取首个匹配项**（`injectionFor`）。四条硬约束：① 仅在**发出 URL** 为 HTTPS 或 `localhost`/`127.*` 时生效（不含 `*.localhost`/`[::1]`；安全上下文 80 端口先升 `https://` 再判定，故会注入，见 [security/kernel-review.md](security/kernel-review.md) X1）；② 强制 `redirect: 'manual'`（浏览器 `opaqueredirect` 回 403 `refused`，Node 将 3xx 原样交盒内）；③ 永不走代理；④ 不作用于 WebSocket（浏览器 `WebSocket` API 不支持自定义握手头）。服务器回显请求头仍会被盒内读到，仅配给可信 API。
- **`inject` vs 按主机 `handler`**：固定密钥用 `inject`（内核守上述四条规矩）；动态令牌/签名、带 cookie（`credentials: 'include'`）或改写请求用 `handler`。按连接真实目的主机选路（不看 `Host`/SNI），**按主机表 `handler` 按“精确名字 > 最长通配（`*.domain`） > `*`”匹配（`closestPattern`），与表书写顺序无关**（注意与 `inject` 按书写顺序取首个不同）。同主机或通配与 `inject` 重叠在 `boot()` 抛 `TypeError`。`handler` 自行决定重定向与凭据（跟随时最终主机过 `allow`，GET/HEAD 合成 302 后**盒内再请求最终地址按最终主机重新选路，不黏原 `handler`**；返 `opaqueredirect` 或抛错回 403 `failed`；盒内断开中止 `request.signal`；WebSocket 绕过 `handler` 记 `direct`）。**安全坑**：`handler` 收到的是盒内不可信程序构造的任意请求（方法、路径、头、请求体），且服务器回显凭据时盒内可读；函数形式接管全部时加凭据前须先查 `new URL(request.url).hostname`；带 cookie 等于将目标主机全部接口暴露给盒内不可信程序。
- **白名单（`network.allow`）**：
  - 仅认 `shared/hosts.ts` `canonicalHost` 合法主机（`[a-z0-9_-]` 单标签 1–63 字符、主机名总长 ≤ 253，点分十进制 IPv4，IPv6 且 `::1` 与 `[::1]` 等价，IDN 仅 punycode；拒绝末段数字写法如 `0x7f.1`/`2130706433`/`1.2.3` 及含端口/`/`/`?`/`#`/`\`/`@`/空格的名字，连 `*` 也不匹配；忽略大小写与末尾点；`*.example.com` 按整标签匹配，不含裸域 `example.com` 与 `xexample.com`）。盒内 DNS（含空格/控制字符/非 ASCII 或标签超长在 `parseQuery` 回 `FORMERR`，其余非法名在 `answer` 回 `NXDOMAIN`）、`connect()` 与拼出 URL 的 `hostname`（不符 400）三处校验（堵 [security/kernel-review.md](security/kernel-review.md) K2，如绕过例 `evil.test/x.example.com`）；网关 `--allow-host` 共用同一函数。
  - `inject` 与按主机表 `handler` 须在 `allow` 内，否则 `boot()` 抛 `TypeError`；**坑**：`outsideAllow()` 要求两者的通配项（如 `*.sub.example.com`）原样列在 `allow` 中或 `allow` 含 `*`，不会被更宽通配（如 `*.example.com`）自动覆盖。配了 `dns` 时上游解析器自动加入 `allow`。
  - **浏览器重定向盲区**：Node 自带 `fetch()` 逐跳先查后发；**浏览器 `fetch()`（与 Node 自定义 `fetch`）只能跟随后查最终主机**，被拒时名单外主机已收到该请求（含查询串；301/302/303 为无体 GET），仅响应被 403 拦下。网关不替盒里发 HTTP，无此盲区。
  - **网关路径与域前置缺口**：`AllowedBackend` 拦 TCP/UDP（`EPERM`，字面地址仅认名单所列），网关 `--allow-host` 同时管 TCP/UDP 并在解析前复查（0x48 → `EPERM`），取严。共享 CDN 域前置（连允许主机、SNI/`Host` 写他租户）对网关按名检查不可见；fetch 路径因 URL 主机固定为连接目的主机无此缺口。
- **经 Wisp 网关注入（未实现，2026-11-17 定暂不做）**：Wisp 下盒内直连做 TLS，注入须在盒外终结 TLS——网关解密（网关持密钥与 CA、box 配 `network.trust`，估 ~3 天，密钥不进浏览器）或内核自有 Mbed TLS 辅助 Worker 客户端（新 Wasm 导出与重编，估 ~5 天）。

## 与网关的分工、frame 模式与记录

- **与网关的分工**（[architecture.md](architecture.md#出站网络)）：仅 fetch 时无 UDP，默认仅由盒内 DNS 答复（A 给替身地址、AAAA 空）；若仍配 `dns` 上游解析器并非全无副作用——非 A/AAAA 查询转发经 `FetchBackend`（DNS-over-TCP 被重置）会回 `SERVFAIL`（而非未配时的 `NOTIMP`/非替身 PTR 的 `NXDOMAIN`），且 `outboundBackend()` 仍会把 `dns` 上游主机自动加入 `allow`。与 Wisp 并用由 `RouteBackend` 按主机分流（`hosts`、`inject`、按主机表 `handler` 走 fetch，其余 TCP 与全 UDP 走网关；**坑**：仅配函数形式 `handler` 而不写 `hosts` 时不会有主机分流到 fetch），不按协议分是因为 HTTPS 须在知晓 CORS 前决定由谁用哪套 CA 解密。
- **frame 模式**（[architecture.md](architecture.md#隔离的源)）：内核自发 `fetch()` 带 frame 源，`fetchSources()`（`src/frame/protocol.ts`）放宽 `connect-src`（有 `allow` 且不含 `*` 时放 `http://<主机>:*` 与 `ws://<主机>:*`，否则 `http: ws:`——**按 CSP 规则同时匹配 `https:` 与 `wss:`**，另加代理源）；若开 `jsExecutables`（默认关），盒内 JS 可直连这些主机并绕过头规则与重定向检查。**仅函数形式 `handler`（`f.page`）不放宽 CSP**（此时 frame 内核直开的 WebSocket 须另列 `frame.connect`）；`inject` 与按主机表 `handler` 虽在嵌入页做 HTTP 请求，CSP 仍按 `allow`/全放行以支持内核直开 WebSocket 与其余主机请求。演示页 frame 模式默认关 fetch（`?fetch=1` 开）以保 `55-frame.mjs` 隔离断言。
- **请求记录（`NetRecord`）**：后端经 `BackendKernel.record()` 上报 `NetStack.onRecord(record, sink)`（订阅者抛错被吞），页面 `onRequest` 与审计（[audit.md](audit.md)）均订阅它。`NetRecord` 本身无 `pid`（进程与命令归属由审计层经 `sink` 与 `Audit.onBehalf` 完成）；`websocket` 记录有 `url` 但无 `method`/`bytes`/`ms`/`cut`；网关只记连接打开（无字节与结束）；Node `DirectBackend` 不记录。

## 安全边界

- CA 私钥不可导出且仅驻本次启动内核 Worker 内存，仅本 box 信任；叶私钥在 `/run` 盒内 root 可读不扩权；`/usr/bin/tlsproxy` 经 `watchHelper` 钉死（K6），盒内不可替换。
- 默认 `fetch()` 带 `credentials: 'omit'`（`handler` 自定除外），浏览器下盒内以页面/frame 源发请求，仅见允许任意源读取的内容，打不开用户在别站的登录态。
- **WebSocket 不适用不带 cookie（[security/kernel-review.md](security/kernel-review.md) K34）**：浏览器 `WebSocket` 无 `credentials: 'omit'`，是否带 cookie 取决于目标 `SameSite` 与浏览器第三方 cookie 策略（服务器不查 `Origin` 即跨站 WebSocket 劫持；页面模式与嵌入页同源；frame 模式多属第三方常被挡，但不应指望）。视 WebSocket 为可能带用户 cookie 的出口：用 `allow` 限定不靠 cookie 鉴权的主机或改走网关。各浏览器实测矩阵未验。
- 本机与内网：盒内可请求浏览器可达且允许跨域的内网服务（受浏览器 Private Network Access 规则约束），须用 `allow` 限制。

## 限制

- 仅 HTTP/1.1（无 ALPN/h2）；请求体整份缓冲（单请求与全连接均限 128 MiB 并计 box 内存上限）；响应无 `Content-Length`（含 HEAD）；不传 trailers。
- 看不到真实重定向状态码（GET/HEAD 恒 302）；浏览器宿主下看不到未暴露的响应头（如 `ETag`，除非 `Access-Control-Expose-Headers`；Node 宿主无 CORS 且可见过滤表外全部响应头）；无 cookie（WebSocket 握手除外）；浏览器端 `allow` 对重定向只能在跟随后拦截。
- 非 HTTP/TLS 的 TCP（SSH、数据库、SMTP）与 UDP 须网关；服务端先开口协议挂至超时。
- WebSocket 浏览器→box 方向无反压（浏览器接口不能停读，慢读时在内核累积）；box→浏览器按 `bufferedAmount`（4 MiB）反压。
- 每条 TLS 连接 fork 一次 `tlsproxy`（硬限 32 MiB，新连接多 ~62 ms）；同时至多 32 个活跃终结进程。
- fetch 开启时 `/etc/ssl/certs/ca-certificates.crt` 就地改动不进快照，长期 CA 放 `/usr/local/share/ca-certificates/`（见“证书与信任”）；`env -i` 下 `requests`/`httpx` 需显式证书变量。
- **浏览器现状**：Firefox `^44-` 全过；WebKit `^44-` 在整套回归（`7ff9a5b`）通过，早先有过两次未定位的 300 s 偶发超时（[architecture.md](architecture.md)“浏览器差异”缺口 15）。

> 测试入口：`tests/unit/fetchnet.test.ts`、`tests/unit/gateway.test.ts`（`allowHosts`）、`tests/integration/fetchnet.test.ts`、`tests/integration/security-sec-grant.test.ts`（K6）、`tests/e2e/steps/44-fetch-net.mjs`；手工基准与真站摸底：`tests/integration/fetchnet-bench.ts`、`tests/e2e/fetchnet-survey.mjs`。
