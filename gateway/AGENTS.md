# AGENTS.md（gateway）

## 项目导航
- 简介：h5box 网关，一个 Wisp 服务器。浏览器开不了 TCP，box 的出站连接经一个 WebSocket 多路
  复用交给它，由它解析名字、建立 TCP 连接。本身不实现协议，只是给成熟实现加上安全默认值。
- 依赖：`@mercuryworkshop/wisp-js`（服务端，许可证 **LGPL-3.0-or-later**，只作网关的依赖，
  不得打包进 `src/` 或浏览器产物）；测试另用 `ws`。Node ≥ 22.18，根目录 npm 工作区成员。
- 入口：`server.ts` 的 `startGateway()`（测试在进程内启动）；`main.ts` 命令行；
  `wisp-js.d.ts` 是该库用到部分的类型声明。
- 运行：`node gateway/main.ts --origin https://app.example`，打印含令牌的 URL
  （`ws://127.0.0.1:8090/<令牌>/`）；wss 由前置 TLS 代理或 `--tls-cert/--tls-key` 提供。

## 项目目录树
```text
gateway/
├── server.ts       升级前检查（src/node/guard.ts，与中继共用）→ wisp-js；自己的目的地套接字类
├── main.ts         命令行参数，未给令牌时生成随机令牌
├── wisp-js.d.ts    wisp-js 服务端的类型声明
└── package.json    依赖 wisp-js
```

## 项目架构图
```mermaid
flowchart TB
  kernel["内核 WispBackend（src/kernel/net/wisp.ts）"]
  check["guard.ts：路径令牌（常数时间）、Origin 白名单、总连接数与每客户端连接数；server.ts：空闲超时"]
  wisp["wisp-js：解析名字 → 检查解析后的地址与端口 → 连这个地址；每个 WebSocket 的流数上限"]
  sock["GatewaySocket：netpolicy.ts 再查一次（补 NAT64 等）、连接超时、空闲超时"]
  net[("目标主机")]
  kernel -- "一个 WebSocket，Wisp v1" --> check --> wisp --> sock --> net
```

## 项目文档
- 协议：<https://github.com/MercuryWorkshop/wisp-protocol>（v1.2 为基线）。
- 设计、限制与安全属性：`docs/architecture.md` 的“出站网络”一节。

## 项目约束
- 默认安全：必须有令牌（`token: null` 要显式给出）；浏览器来源默认全拒；私有、回环、链路本地
  地址默认拒绝；不开 UDP。
- 令牌、来源、连接数检查和命令行公共参数在 `src/node/guard.ts`，与中继（`relay/`）共用，不另写。
- wisp-js 的设置是进程级全局的：一个进程只跑一种配置的网关，`startGateway` 遇到冲突直接报错。
- 目的地检查对解析后实际连接的地址做（库先解析、检查、再连同一个地址），不得在连接时再解析。
- 升级 wisp-js 时核对：过滤逻辑、`stream_limit_total` 的差一计数、`TCPSocket` 接口是否变化。
- 测试：`tests/unit/gateway.test.ts`，`tests/integration/` 的 `outnet.test.ts` 和
  `outnet-http.test.ts`（curl、git）。日志不得包含令牌。
- 放在反向代理后面时所有客户端是同一个地址（不解析 `X-Forwarded-For`）：调大 `--max-per-client`。
- box 配了上游解析器（`network.dns`）时，DNS 查询是到它 53 端口的普通 TCP 连接，受同一套目的地
  策略约束：限制了 `--ports` 的网关要放行 53。网关不提供自己的解析器，也不转发 UDP。

## 项目记忆
- 11-16 08:30 用户决定：线上协议改用 Wisp，网关改为 wisp-js 的薄封装，不自写中继。
- 踩坑：wisp-js 的流数上限把正在打开的流也算进去，实际少一个，`server.ts` 里已加一。
- 11-16 16:20 踩坑：用户的工作站用 fake-IP 代理，域名解析到 198.18.0.0/15（策略里的私有类），网关
  把 PyPI、npm、GitHub 都拒了。加了 `--allow-net <CIDR>`；wisp-js 只会整体放开私有类，所以给了
  `allowNets` 就关掉库的检查，只靠 `GatewaySocket` 那一道。
- 踩坑：wisp-js 自带的 TCP 套接字在对端关闭时清空未发出的队列，可能丢尾部数据；因此用自己的
  `GatewaySocket`。连接失败一律报 0x03，重置也报 0x02（正常关闭）。
