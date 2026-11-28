# 网关与中继安全审查（gateway/、relay/）

审查对象：`main` 的 `bdd1aed`（11-27），`gateway/`、`relay/` 及它们直接依赖的 `src/node/guard.ts`、
`src/node/netpolicy.ts`、`src/shared/hosts.ts`、`src/shared/wisp.ts`、`src/portal/tunnel.ts`、`src/portal/share.ts`，
以及网关继承的 `@mercuryworkshop/wisp-js@0.5.3` 服务端源码、`ws@8.23.0` 的默认值。只读审查，没有改代码。

**核实程度**：
- 「已核实（运行）」：用附录里的脚本在本机跑过，结果写在条目里（只用到仓库里不依赖 npm 包的模块）。
- 「已核实（代码）」：逐行读代码确认，附录给了单元测试草稿；需要 `ws`、`wisp-js` 的运行复现**复核见文首表**
  （本次环境没有装项目依赖）。
- 「疑似」：利用条件取决于部署网络，没能验证。

## 复核与现状（11-28）

文中的结论与“位置”是审查时（`bdd1aed`）的；下表是对 `main` 复核的结论（脚本在容器里从源码起网关、中继，随手编的令牌，
不碰线上）与现状。已修的以修复提交为准；没修的给出现在的位置。v0.6.0（`099a60e`）里这些都还在，修复在它之后，进下一个版本。

| # | 定级（原→复核） | 复核 | 现状 |
| --- | --- | --- | --- |
| N1（新） | —→高 | 成立：持令牌的客户端发一帧保留操作码 3 的 6 字节报文，网关进程以未处理的 `error` 退出，所有人断网 | 已修 `1153f86`：接住错误，以 1002 关这一条 |
| G1 | 高→高 | 成立：一个流上 10 条各 99 MiB 的 DATA 全收下，rss 1.3 GiB，流不被关 | 已修 `1153f86`：单条消息至多 `5 + 65535` 字节，超了 1009 |
| R1 | 高→高 | 成立（端到端）：页面回 `CONTINUE(id, 2³²−1)` 后不读，访客上传的 1 GiB 全被中继收下 | 已修 `2eeea22`：额度超出或没用完又给即断开；积压过 512 KiB 停读访客 |
| X1 | 中→中 | 部分成立：“不带 Origin 只要令牌”“box 能拿令牌直连”文档已有，没写“前端里的令牌等于公开” | 只写文档（architecture.md 网关、中继两节；status.md 已知限制）；签名的短期令牌要拿主意 |
| G2 | 中→中 | 成立：`maxStreams` 64 时 2000 个解析同时在途 | 已修 `e555ce9`：TCP 也先查流数 |
| G3 | 中→中 | 成立，不用令牌：一个地址 3000 条半个请求头的连接全留着 | 已修 `e0cda4e`：`maxPending`、`maxPendingPerClient`、`headTimeoutMs` |
| R2 | 中→中 | 成立，不用令牌：800 条半头连接后页面连控制端点得 `socket hang up` | 已修 `e0cda4e`：未路由的另计、按地址限、不占分享的名额 |
| G4 | 低→低 | 成立：8 条不读的 WebSocket 让网关多占 291 MiB | 已修 `2fc8d9a`：每条 2 MiB |
| P1 | 低→低 | 成立（策略层；可利用要网络里有 SIIT 转换器） | 已修 `5accbf1` |
| G5 | 低→低 | 成立：命令行默认 info 级，记下每条流的目的主机与端口 | 未修：默认级别等用户定；现在 `gateway/main.ts:111`，`--quiet` 降到 warn（被拒与失败的仍记主机名）；文档已写 |
| C1 | 低→低 | 成立：同一 /64 的三个地址各算一个客户端 | 已修 `09f1137`：IPv6 按 /64 计 |
| I1 | 信息 | 成立（读代码） | 已修 `29d0e1a` |
| I2 | 信息 | 成立：带子协议的客户端首包是 INFO（v2） | 已修 `edc904a`：固定 v1（内核与演示页只用 v1） |
| I3 | 信息 | lockfile 里 ws 8.23.0、wisp-js 0.5.3、bufferutil 4.2.0、commander 15.1.0 属实；`npm audit` 复核时没跑（不向外发请求） | — |

附录里的单元测试草稿已由各修复提交里的测试代替（`tests/unit/gateway.test.ts`、`relay.test.ts`、`tunnel.test.ts`、`guard.test.ts`、
`netpolicy.test.ts`），附录只留作当时的记录。

## 总览

| # | 严重度 | 标题 | 核实 |
| --- | --- | --- | --- |
| G1 | 高 | 网关不限 WebSocket 消息大小，额度按包数计：一个持令牌的客户端可让网关缓冲任意多字节 | 代码 |
| R1 | 高 | 中继接受页面给的任意额度：恶意页面可让中继无界缓冲访客上传的数据 | 运行 |
| X1 | 中 | 令牌是静态共享密钥，嵌在前端里就等于公开：网关近似开放代理，中继可被任何访客拿来发布内容 | 代码与文档 |
| G2 | 中 | 网关在 DNS 解析之后才检查流数：解析中的流没有上限，`dns.lookup` 可占满 libuv 线程池 | 代码 |
| G3 | 中 | 网关升级前的 TCP 连接没有总数和每地址上限（未认证） | 代码 |
| R2 | 中 | 中继未路由的连接没有每地址上限，且与控制端点共用 `server.maxConnections`（未认证） | 代码 |
| G4 | 低 | 下行方向每条 WebSocket 由库缓冲到 32 MiB，默认上限下最坏约 8 GiB | 代码 |
| P1 | 低 | 目的地策略漏掉 `::ffff:0:0/96`（IPv4 转换地址）等，与注释和文档说的不一致 | 运行（策略层）；可利用性疑似 |
| G5 | 低 | 默认日志记录每条 TCP 流的目的主机和端口 | 代码 |
| C1 | 低 | 每客户端连接数按完整 IP 计，IPv6 一个 /64 即可绕过 | 代码 |
| I1 | 信息 | 中继在 `unshare` 或被认领时不自己中止旧流，全靠页面 | 代码 |
| I2 | 信息 | 客户端带 `Sec-WebSocket-Protocol` 就进入 Wisp v2 握手（内核不用 v2，测试未覆盖） | 代码 |
| I3 | 信息 | 依赖：`npm audit --package-lock-only --omit=dev` 0 条；wisp-js 带入 `bufferutil`（原生模块）与 `commander` | 运行 |

查过、没有发现问题的面见文末“已检查无问题”。

## 威胁模型（审查时的假设）

- 网关和中继部署在公网，前面可能有 TLS 代理。
- **令牌持有者 ≠ 可信方**：浏览器里的 box 要连网关、页面要连中继，令牌写在前端配置里
  （`boot({ network: { wisp: 'wss://主机/令牌/' } })`、演示页 `?relay=`），所以任何打开页面的人都能拿到（见 X1）。
  因此“需要令牌”的问题按“半公开”评级。
- 访客（打开分享 URL 的人）完全不可信、不需要令牌。
- 中继运营者可信；页面对中继来说不可信（只是持令牌）。

## 发现

### G1 [高] 网关不限 WebSocket 消息大小，额度按包数计

- **位置**：`gateway/server.ts:510`（`new WebSocketServer({ noServer: true })` 没给 `maxPayload`）；额度
  `gateway/server.ts:370-392`（`creditWhenSpent`，按包数）；库 `wisp-js/src/server/connection.mjs:99-106`（`put_data`
  只在排队超过 `send_buffer_size`=128 个回调时关流）；`ws/lib/websocket-server.js:76`（默认 `maxPayload` 100 MiB）。
- **影响**：Wisp 的额度以 DATA 包为单位（初始 128），协议和网关都不限单个 DATA 的大小。客户端连一个自己控制、
  只接受不读的 TCP 服务器，然后在一个流上发 128 个各 100 MiB 的 DATA（再加至多 128 个排队），网关全部收进内存；
  每条 WebSocket 64 个流、每地址 16 条。网关内存只受攻击者上传带宽限制，可被打到 OOM，所有用户断网。
  中继已经做对了（`relay/server.ts:239` `maxPayload: 5 + TUNNEL_DATA`），网关没有。
- **证据**：上面几处代码；内核的 Wisp 客户端每个 DATA 至多 32 KiB（`docs/architecture.md` 出站网络一节），
  所以合规客户端永远不需要大消息。
- **修法**：`new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 5 + 64 * 1024 })`
  （取内核实际包上限加余量）；可另在 `put_data` 包装里拒绝超过上限的 DATA。加单元测试：发 1 MiB 消息应得到 1009 关闭。
- **复核**（见文首表）：附录 A.1。

### R1 [高] 中继接受页面给的任意额度

- **位置**：`src/portal/tunnel.ts:148-154`（收到 CONTINUE 直接 `s.credit = credit`，不限值、不看是否已用完）；
  `tunnel.ts:274-291`（`pumpOut` 有额度就从端点读、`send`）；`relay/server.ts:293-297`（`send` 直接 `ws.send`，
  不看 `bufferedAmount`）；`relay/server.ts:180-192`（`Visitor.read` 被读走就 `resume()` 访客套接字）。
- **影响**：持令牌的页面注册一个分享，对每个访客流回 `CONTINUE(流, 0xFFFFFFFF)`，然后不再读 WebSocket。
  中继对这个流的额度变成 42 亿个包，于是不停地从访客读、交给 `ws.send`；页面不读，数据堆在中继进程的套接字
  写缓冲里，没有上限。攻击者同时当访客上传（或任何人上传），中继内存随上传字节线性增长，最终 OOM，所有分享下线。
  这也推翻了文档里“页面、内核、中继都没有无界缓冲”和“中继内存上界约 300 MiB”的说法（那是对合规页面的）。
- **证据（已核实，运行）**：附录 A.3 的脚本只用 `tunnel.ts`：按协议额度时中继侧发出 16 个 DATA 后停住；收到
  `CONTINUE(id, 2^32-1)` 后继续发，脚本让假访客读 2000 次后结束，中继侧 2001 个 DATA、63 MiB 全部交给了 `send`，
  期间页面一个包都没读。
- **修法**：中继一侧（`opts.accept` 为空、即不受理 CONNECT 的一方）把对方额度钳到 `TUNNEL_CREDIT`，并把
  “额度没用完就补”“值大于 `TUNNEL_CREDIT`”当协议错误（文档已说接收方“用完才补”，可以严格执行）；另在中继的
  `send` 里看 `ws.bufferedAmount`，超过若干 MiB 时暂停所有流的 `pumpOut`（与网关库的 32 MiB 节流同理，但取更小值）。
  页面一侧对恶意中继同理（只伤自己的标签页，优先级低）。

### X1 [中] 令牌是静态共享密钥，放进前端就等于公开

- **位置**：`src/node/guard.ts:86-88`（令牌是固定路径前缀；不带 `Origin` 的客户端只需令牌）；`gateway/main.ts:79`、
  `relay/main.ts:68`（一个进程一个令牌，不过期、不区分用户）；用法见 `docs/architecture.md` 的 API 段。
- **影响**：
  - 网关：任何访问过嵌入 h5box 页面的人，从页面源码取出 `wss://网关/令牌/`，用 curl/脚本（不带 Origin）就能当
    TCP/UDP 代理用：默认不限目的主机（`--allow-host` 不给就是全部）、不限端口（`--ports` 不给）。滥用流量（扫描、
    刷接口、发垃圾邮件到 25 端口）出口都是网关的 IP，运营者承担后果；令牌泄露后只能重启换令牌，所有用户一起断。
  - 中继：令牌给了页面，看过页面的人就能注册分享，在运营者域名下挂钓鱼内容。文档写了“令牌只给可信的人”，但 API
    的用法要求把它交给浏览器，两者矛盾。
  - Origin 白名单只挡别的网站上的浏览器脚本，挡不住非浏览器客户端，文档已写，但没写这对“公开部署”的含义。
- **修法**（按投入从小到大）：文档明确“令牌对页面访客是公开的”，公开部署建议默认给 `--allow-host`、`--ports 80,443`，
  并把 25 等端口列为不应放行；支持短期签名令牌（如 `/<过期时间>.<HMAC(密钥, 过期时间|来源)>/`，由嵌入方后端签发，
  网关和中继只校验签名和过期），可按令牌计配额和吊销；中继可按令牌限制分享数。

### G2 [中] 网关在 DNS 解析之后才检查流数

- **位置**：`gateway/server.ts:415-420` 把 TCP 流交给 `super.create_stream`；库
  `wisp-js/src/server/connection.mjs:217-240` 先登记流、`await lookup_ip(hostname)`，**之后**才在 `filter.mjs:111`
  检查 `stream_limit_total`；`gateway/server.ts:480` 没给 `lookup` 时用 `dns.lookup`（走 libuv 线程池，默认 4 个线程）；
  库的缓存（`net.mjs:80-125`）只在查完后才写，同名并发查询不合并。
- **影响**：持令牌的客户端一口气发几千个 CONNECT（`--max-streams` 是 64 也一样），每个都立刻发起一次解析，查完才被以
  0x49 拒绝。名字用自己域名下的随机子域、权威服务器故意不回答，每次 `getaddrinfo` 占一个线程到超时（通常 5 秒以上、
  会重试）：线程池被占满，整个网关所有用户的解析（以及线程池上的其他工作）都卡住。每个待解析的流还带一个
  128 槽的队列，内存同样无上限。UDP 路径没有这个问题（`server.ts:428` 先查流数），但同样用 `dnsLookup`。
- **修法**：在 `GatewayConnection.create_stream` 里对 TCP 也先查 `Object.keys(this.streams).length >= maxStreams`
  （与 UDP 一致），在交给库之前拒绝；默认改用 `dns.Resolver`（c-ares，不占线程池）并设超时，或给全进程的并发解析数
  设上限；同名查询合并。`--allow-host` 打开时这个面基本消失（名字在解析前就被拒），文档可以把它列为缓解。
- **复核**（见文首表）：附录 A.2。

### G3 [中] 网关升级前的连接没有上限（未认证）

- **位置**：`gateway/server.ts:535-546`：`http.createServer()` 没设 `maxConnections`，令牌、Origin 和连接数检查
  （`guard.admit`）只在 `upgrade` 事件里做；Node 默认 `headersTimeout` 60 秒、`requestTimeout` 300 秒。
- **影响**：不需要令牌：打开大量 TCP 连接、慢慢发请求头，每条可占 60 秒，没有每地址限制；耗尽网关进程的文件描述符
  （常见默认 1024）后，正常客户端连不上，网关自己向外 `connect` 也会 `EMFILE`。中继有 `server.maxConnections`，
  网关没有。
- **修法**：设 `server.maxConnections`（如 `maxConnections + 64`）、`server.headersTimeout`（如 10 秒）与
  `requestTimeout`；在 `connection` 事件按地址计未升级的连接并设上限（与 R2 共用一个小工具）。

### R2 [中] 中继未路由的连接没有每地址上限，且与控制端点共用总数

- **位置**：`relay/server.ts:367-405`（`accept`：只有总数 `maxConnections`=512，没有每地址上限；头的超时 10 秒）；
  `relay/server.ts:420`（`server.maxConnections = maxConnections + maxClients`，页面的控制连接在路由前也算在这里）。
- **影响**：不需要令牌：一个地址开 768 条连接、每条只发半个请求头，每 10 秒换一批。前 512 条占满访客名额，
  其余被 503 后还要逗留 5 秒（`LINGER_MS`），连接总数顶到 `server.maxConnections` 后 Node 直接丢弃新连接：
  所有分享打不开，**页面也连不上控制端点**（重连失败，分享变 offline）。
- **修法**：未路由连接按地址设上限（比如 16，可配置）；给控制端点预留名额（页面连接在读头阶段不和访客抢同一个
  总数，或者 `server.maxConnections` 外再留 `maxClients` 的余量给已知的控制 Host）；被拒的连接立即 `destroy`
  而不是逗留（或逗留也计入每地址上限）。
- **复核**（见文首表）：附录 A.4。

### G4 [低] 下行方向每条 WebSocket 由库缓冲到 32 MiB

- **位置**：`wisp-js/src/websocket.mjs:12,45-62`（`send_buffer_size = 32 MiB`，`bufferedAmount` 超过才节流）。
- **影响**：客户端打开 16 条 WebSocket、各自从快速源下载、自己不读，每条在网关里堆 32 MiB；默认 256 条时最坏约
  8 GiB。比 G1 有界，但小机器上同样够用来打挂进程。
- **修法**：`GatewayConnection` 构造后把 `this.ws.send_buffer_size` 调到 1-4 MiB（只影响单条 WebSocket 的突发）；
  文档给出内存上界公式，与中继一节一致。

### P1 [低] 目的地策略漏项，与注释不一致

- **位置**：`src/node/netpolicy.ts:22-52`；`gateway/server.ts:12-14` 注释与 `docs/architecture.md` 写网关
  “补上 NAT64、IPv4 转换地址等”。
- **证据（已核实，运行）**：附录 A.5 的脚本：`::ffff:0:127.0.0.1`、`::ffff:0:7f00:1`（RFC 2765 的 IPv4 转换地址，
  `::ffff:0:0/96`）被判为 `public`；`fec0::1`（已废弃的站点本地）、`192.88.99.1`（6to4 中继任播，已废弃）、
  `2001:10::1`（ORCHID）也是 `public`。IPv4 映射地址 `::ffff:127.0.0.1`、`::ffff:7f00:1`、NAT64、云元数据地址
  （169.254.169.254、`fd00:ec2::254`、100.100.100.200）都正确拒绝。wisp-js 的列表也没有 `rfc6145` 这一类
  （`filter.mjs:54-56`），所以 TCP 两道检查都放行。
- **影响（疑似）**：普通主机上这些地址发不到内网；只有网关所在网络有 SIIT/NAT46 转换器（部分纯 IPv6 集群）时，
  `::ffff:0:a.b.c.d` 才可能落到 IPv4 内网，构成 SSRF。
- **修法**：`PRIVATE` 加 `::ffff:0:0/96`（或按 NAT64 那样判为私有）；`NEVER` 加 `fec0::/10`、`192.88.99.0/24`、
  `2001:10::/28`、`2001:20::/28`；在 `tests/unit/netpolicy.test.ts` 加用例。

### G5 [低] 默认日志记录每条流的目的地

- **位置**：`gateway/main.ts:100`（不加 `--quiet` 时库日志级别 `info`）；`wisp-js/src/server/connection.mjs:283`
  （每个 CONNECT 打一行 `opening new TCP stream to 主机:端口`）、`247`。
- **影响**：运营者的 stderr 默认留下所有用户访问过的主机名和端口，接近浏览记录；`--quiet` 也只降到 `warn`，
  被拒和失败的仍记主机名。令牌本身没有进日志（库的 `path` 从不打印，已核对）。
- **修法**：默认 `wispLogLevel: 'warn'`，`--verbose` 才 `info`；或在文档“日志”一节写明会记什么。

### C1 [低] 每客户端上限按完整 IP 计

- **位置**：`src/node/guard.ts:80,90`（键是 `req.socket.remoteAddress`）。
- **影响**：有一个 IPv6 /64 的客户端可用任意多个地址，绕过“每地址 16 条”，直到总数 256；配合 G1/G4 放大内存。
- **修法**：IPv6 地址按 /64（可配置）归并计数；IPv4 映射地址按 IPv4 计。

### I1 [信息] 中继在 `unshare` 或被认领时不自己中止旧流

- **位置**：`relay/server.ts:257-262`、`276-280`：只改分享表，不调 `client.tunnel.abort(id, …)`。
- **说明**：页面一侧会中止（`share.ts:208`），所以合规页面没有问题；但 `unshare` 后旧的 keep-alive 访客连接能否继续用，
  取决于页面。中继自己补一行 `abort` 是零成本的纵深防御。

### I2 [信息] Wisp v2 握手由客户端选择打开

- **位置**：`gateway/server.ts:521`：客户端只要带 `Sec-WebSocket-Protocol`，就走库的 v2 握手和扩展解析
  （`connection.mjs:174-215`）。
- **说明**：内核不用 v2（文档写明），所以这段库代码只对外部客户端开放、没有测试覆盖；UDP 打开时库还会通告 UDP 扩展。
  没发现具体问题，但面可以去掉：固定 `wisp_version: 1`。

### I3 [信息] 依赖

- `npm audit --package-lock-only --omit=dev`：0 条（11-27）。`ws` 8.23.0 已包含 CVE-2024-37890 的修复。
- wisp-js 0.5.3 的运行依赖有 `bufferutil`（原生模块，安装时运行 `node-gyp-build`）和 `commander`（只给它的命令行用），
  都进了网关的生产依赖；版本钉死的约束保留，升级时一并看这两个。

## 已检查无问题

- **令牌比较**：两边都对 SHA-256 摘要做 `timingSafeEqual`，路径必须完全相等；令牌字符集受限；只在启动时打印一次。
- **DNS 重绑定**：TCP 由库解析一次、检查、连同一个地址，`GatewaySocket.connect` 再查一次；UDP 自己解析后查再连。
  数字形式的主机名（`2130706433`）解析后同样被拒。
- **`--allow-host`**：在解析前按客户端给的名字（库已 `trim`）查，大小写、末尾点号已归一；未发现绕过。
- **允许网段模式**（`--allow-net`）：库的检查关掉后，`0.0.0.0`、`::`、6to4、Teredo 仍被 `netpolicy` 的 `NEVER` 拒绝。
- **UDP**：端口白名单无“全部”写法、流数先查、按 WebSocket 限速、`connect` 过的套接字只收目的地；不会成为反射器。
- **中继路由**：Host 只认 `<32 位 base32>.<域名>[:端口]`，重复 Host 拒绝；每个连接只按第一个请求路由，
  后续请求即使换 Host 也留在同一个分享（不跨分享）；控制端点同样过 guard。
- **分享 id**：160 位，由 HMAC(密钥, 中继主机) 再哈希得到；只有持密钥者能认领；日志只记前 6 位。
- **隧道协议的其他检查**：坏报文、未知类型、对中继发 CONNECT、超额度 DATA、超过 32 KiB 的 DATA 都会关闭页面连接；
  页面只把流接到自己分享且端口相符的端口。
- **部署层面**（专用域名、公共后缀列表、TLS 代理必须按 TCP 转发、无路径模式、无 `X-Forwarded-For`）文档已写清楚。

## 附录：复现

### A.1 G1（复核见文首表）

放进新文件运行（不改已有测试），沿用 `tests/unit/gateway.test.ts` 的 `Client`：

```ts
it('refuses a WebSocket message larger than one DATA can be', async () => {
  const gw = await startGateway({ port: 0, token: 't', allowPrivate: true });
  const c = new Client(gw.url);
  await c.ready();
  c.ws.send(new Uint8Array(1024 * 1024)); // 1 MiB 的二进制消息
  await c.until(() => c.closeCode !== -1, 2000); // 现状：超时（没有关闭）；修好后：1009
  assert.equal(c.closeCode, 1009);
  await gw.close();
});
```

内存复现：连一个 `net.createServer((s) => s.pause())` 的本机服务器，在一个流上发 128 个 8 MiB 的 DATA，
观察 `process.memoryUsage().arrayBuffers` 增长约 1 GiB 而流不被关闭。

### A.2 G2（复核见文首表）

```ts
it('does not resolve names for streams over the limit', async () => {
  let inFlight = 0, peak = 0;
  const lookup = (name: string) => { inFlight++; peak = Math.max(peak, inFlight); return new Promise<string>(() => {}); };
  const gw = await startGateway({ port: 0, token: 't', maxStreams: 2, lookup });
  const c = new Client(gw.url);
  await c.ready();
  for (let i = 1; i <= 200; i++) c.connect(i, `n${i}.slow.test`, 80);
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(peak <= 2, `peak concurrent lookups ${peak}`); // 现状：200
  await gw.close();
});
```

### A.3 R1（已运行）

```js
// node 这个文件（Node ≥ 22.18，直接导入 .ts）。只依赖 src/portal/tunnel.ts 和 src/shared/wisp.ts。
import { Tunnel } from '../../src/portal/tunnel.ts';
import { encodeContinue, decodePacket, WISP_DATA } from '../../src/shared/wisp.ts';
let dataPackets = 0, bytes = 0;
// 中继一侧（没有 accept），send 就是 relay/server.ts 里的 ws.send
const relay = new Tunnel({ send: (p) => { const d = decodePacket(p); if (d?.type === WISP_DATA) { dataPackets++; bytes += d.payload.byteLength; } } });
relay.start();
relay.receive(encodeContinue(0, 16)); // 页面的初始额度
const chunk = new Uint8Array(32 * 1024);
let reads = 0; // 一直在上传的访客
const visitor = { read: async () => { if (++reads > 2000) return new Uint8Array(0); await new Promise((r) => setImmediate(r)); return chunk; }, write: async () => {}, end() {}, close() {} };
const id = relay.open('a'.repeat(32), 80, visitor);
await new Promise((r) => setTimeout(r, 50));
console.log('honest credit: DATA sent =', dataPackets); // 16
relay.receive(encodeContinue(id, 0xffffffff)); // 恶意页面：一个巨大额度，然后不再读
await new Promise((r) => setTimeout(r, 300));
console.log('after CONTINUE(2^32-1): DATA sent =', dataPackets, `${(bytes / 2 ** 20).toFixed(0)} MiB`);
```

11-27 实测输出：`honest credit: DATA sent = 16`，`after CONTINUE(2^32-1): DATA sent = 2001 (63 MiB …)`。
端到端版本（复核见文首表）：真中继 + 一个原始页面客户端（注册分享、对访客流回 `CONTINUE(id, 0xFFFFFFFF)`、然后
`ws._socket.pause()`），访客上传 64 MiB：现状下上传会全部写完（中继全收下），修好后应停在约 512 KiB 加内核缓冲。

### A.4 R2（复核见文首表）

```ts
it('keeps pages able to connect while one address holds unrouted connections', async () => {
  const relay = await startRelay({ port: 0, token: 't', maxConnections: 4, maxClients: 2 });
  const held = [];
  for (let i = 0; i < 8; i++) { const s = net.connect(relay.port, '127.0.0.1'); s.write('GET / HTTP/1.1\r\nHost: x'); held.push(s); }
  await new Promise((r) => setTimeout(r, 200));
  const page = new WebSocket(relay.url); // 现状：连不上（连接被 Node 丢弃）
  await once(page, 'open');
  for (const s of held) s.destroy(); page.close(); await relay.close();
});
```

### A.5 P1（已运行）

```js
import { classifyAddress } from '../../src/node/netpolicy.ts';
for (const a of ['::ffff:127.0.0.1', '::ffff:0:127.0.0.1', '::ffff:0:7f00:1', 'fec0::1', '192.88.99.1', '2001:10::1'])
  console.log(a, classifyAddress(a));
// 11-27 实测：private、public、public、public、public、public
```
