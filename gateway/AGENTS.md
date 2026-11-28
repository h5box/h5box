# AGENTS.md（gateway）

## 项目导航
- 简介：h5box 网关，一个 Wisp 服务器。浏览器开不了 TCP，box 的出站连接经一个 WebSocket 多路
  复用交给它，由它解析名字、建立 TCP 连接；开了 `--allow-udp` 时也转发 UDP 数据报。本身不实现
  协议，只是给成熟实现加上安全默认值。
- 依赖：`@mercuryworkshop/wisp-js`（服务端，许可证 **LGPL-3.0-or-later**；版本钉死，见约束）、`ws`（MIT，
  接收 WebSocket）。Node ≥ 22.18，根目录 npm 工作区成员。
- 入口：`server.ts` 的 `startGateway()`（测试在进程内启动）；`main.ts` 命令行；
  `wisp-js.d.ts` 是该库用到部分的类型声明。
- 运行：`node gateway/main.ts --origin https://app.example [--allow-udp 53,123] [--allow-host 名字]`，
  打印含令牌的 URL（`ws://127.0.0.1:8090/<令牌>/`）；wss 由前置 TLS 代理或 `--tls-cert/--tls-key` 提供。
- 核心验证命令：单元 `node --test tests/unit/gateway.test.ts tests/unit/gateway-udp.test.ts`；集成
  `node --test --test-concurrency=1 tests/integration/outnet*.test.ts`（curl、git、Python 等取自
  `demo/apps`，缺则跳过）；浏览器 `STEPS='40-outbound|41-udp|43-curl-h2' npm run test:e2e`。

## 项目目录树
```text
gateway/
├── server.ts       升级前检查（src/node/guard.ts，与中继共用）→ 自己接收 WebSocket（ws）→
│                   GatewayConnection（库的 ServerConnection 的子类）；TCP 的目的地套接字类
│                   GatewaySocket；UDP 流自己打开：GatewayUdpSocket 与限速 UdpBudget
│                   禁：另写名字的匹配（只用 src/shared/hosts.ts，与内核的 network.allow 同一套）
├── main.ts         命令行参数，未给令牌时生成随机令牌
├── wisp-js.d.ts    wisp-js 服务端的类型声明（含用到的内部类）
└── package.json    依赖 wisp-js（钉死版本）、ws
```

## 项目架构图
```mermaid
flowchart TB
  kernel["内核 WispBackend（src/kernel/net/wisp.ts）"]
  check["guard.ts：路径令牌（常数时间）、Origin 白名单、总连接数与每客户端连接数；server.ts：空闲超时"]
  conn["GatewayConnection：按流类型分派；每个 WebSocket 的流数上限（TCP 与 UDP 合计）"]
  hosts["--allow-host（allowHosts）：解析之前按客户端给的名字放行，否则 WISP_BLOCKED"]
  wisp["TCP：wisp-js 解析名字 → 检查解析后的地址与端口 → 连这个地址"]
  sock["GatewaySocket：netpolicy.ts 再查一次（补 NAT64 等）、连接超时、空闲超时"]
  udp["UDP（默认关）：端口白名单 → 流数 → 名字合法 → 解析 → netpolicy.ts"]
  usock["GatewayUdpSocket：connect 过的 dgram（只收目的地）、每 WebSocket 每方向限速、空闲 2 分钟关"]
  net[("目标主机")]
  kernel -- "一个 WebSocket，Wisp v1" --> check --> conn
  conn --> hosts --> wisp --> sock --> net
  hosts --> udp --> usock --> net
```

## 项目文档
- 协议：<https://github.com/MercuryWorkshop/wisp-protocol>（v1.2 为基线）。
- 设计、限制与安全属性：`docs/architecture.md` 的“出站网络”一节；白名单与 fetch 网络：`docs/fetch-network.md`。

## 项目约束
- 默认安全：必须有令牌（`token: null` 要显式给出）；浏览器来源默认全拒；私有、回环、链路本地
  地址默认拒绝；UDP 默认关，放行端口只按列表（没有“全部”的写法），每条 WebSocket 每个方向限速。
- 目的地白名单 `--allow-host`（`startGateway({ allowHosts })`）在解析之前按客户端给的名字查，TCP 与 UDP 都管，
  拒绝回 `WISP_BLOCKED`（0x48）；它是 box 一侧白名单在服务器一侧的复查，box 绕不过。
- 目的地检查对解析后实际连接的地址做（TCP：库先解析、检查、再连同一个地址；UDP：`server.ts`
  自己解析、过 `netpolicy.ts`、再连这个地址），不得在连接时再解析。
- 网关继承 wisp-js 的内部类，所以版本钉死（0.5.3）。升级时核对：过滤逻辑、`stream_limit_total`
  的差一计数、`TCPSocket` 接口；`ServerConnection` 的 `create_stream`、`close_stream`、
  `send_close_packet`、`streams`、`ws`、`setup`、`run`，`ServerStream` 的构造、`setup`、
  `send_buffer`、`ws_to_tcp`、`put_data`、`stream_type`，`close_stream` 的 `send_packet` 参数（覆盖里靠它
  分辨是谁关的流、给被拒的流记日志），`options.wisp_version` 的用法；然后跑导航里的验证命令。
- TCP 流的额度只由 `creditWhenSpent` 给：客户端用完额度（没有在途的包）且缓冲不过半时才补。库自己每写出
  半个缓冲就补一次，不算在途的包，照协议发送的客户端会超额、被以 0x49 关流（上传中途被重置）：不要改回去。
- 日志不得包含令牌；默认不含任何一条流的目的地（主机、端口、解析出的地址），`--verbose` 才记。
- 放在反向代理后面时所有客户端是同一个地址（不解析 `X-Forwarded-For`）：调大 `--max-per-client`。
- box 配了上游解析器（`network.dns`）时，DNS 查询是到它 53 端口的普通 TCP 连接，受同一套目的地
  策略约束：限制了 `--ports` 的网关要放行 53。网关不提供自己的解析器；UDP 只在 `--allow-udp`
  时转发，放行 53 等于让 box 自己去问任何解析器（前面另有按名字过滤的部署不要放行）。
- dgram 的 `connect(端口, 地址, 回调)` 把连接失败交给回调，不发 `'error'` 事件：两处都要接。

## 项目记忆
- 11-16 08:30 用户决定：线上协议改用 Wisp，网关改为 wisp-js 的薄封装，不自写中继。
- 11-17 11:30 第八波：出站 UDP。默认值是子代理与主会话取的（用户可改）：默认关；每条 WebSocket
  每个方向每秒 50 个数据报、32 KiB；UDP 流空闲 2 分钟关；QUIC（443）只在显式列出时可用。
