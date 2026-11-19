# AGENTS.md（relay）

## 项目导航
- 简介：h5box 中继，给 box 里的服务器一个公网地址。页面 `box.share(port, { relay })` 对它保持一个
  WebSocket；访客打开 `https://<id>.<域名>/`，连接按 Host 路由，经该 WebSocket 进 box。
- 线上协议：Wisp v1 报文、角色反转、双向额度、空 DATA 半关闭（`src/portal/tunnel.ts`），控制消息是
  JSON 文本帧；页面侧在 `src/portal/share.ts`。依赖 `ws`（MIT）；Node ≥ 22.18，根目录 npm 工作区成员。
- 入口：`server.ts` 的 `startRelay()`（测试在进程内启动）；`main.ts` 命令行。
- 运行：`node relay/main.ts --public-url https://relay.example --origin https://app.example`，打印含
  令牌的控制 URL；本地 `--origin http://127.0.0.1:8080`，分享地址是 `http://<id>.localhost:8091/`。
- TLS：`--tls-cert/--tls-key`（覆盖域名和 `*.域名` 的证书）直接提供，或放在按 TCP 转发的 TLS 代理后面。
- 核心验证命令：单元 `node --test tests/unit/{relay,tunnel,share}.test.ts`；集成
  `node --test tests/integration/share.test.ts`（有 `demo/apps` 时多测 BusyBox 的 httpd）；浏览器
  `STEPS=45-relay npm run test:e2e`。

## 项目目录树
```text
relay/
├── server.ts     监听、读第一个请求头、按 Host 路由；控制 WebSocket（guard 检查）；访客端点 Visitor
│                 禁：另写隧道协议（与页面一侧共用 src/portal/tunnel.ts）
├── main.ts       命令行参数，未给令牌时生成随机令牌
└── package.json  依赖 ws
```

## 项目架构图
```mermaid
flowchart TB
  visitor["访客（任何浏览器或 HTTP 客户端）"]
  head["server.ts：读第一个请求头（大小、时间上限），按 Host 分流"]
  guard["控制端点：src/node/guard.ts（令牌路径、Origin、连接数），与网关共用"]
  reg["分享表：id → 页面连接与端口；id = SHA-256(密钥) 前 160 位"]
  tunnel["Tunnel（src/portal/tunnel.ts）：每个访客连接一个流，双向额度"]
  page["页面 share.ts：只把流接到自己分享的端口 → KernelService.connectPort"]
  visitor -- "&lt;id&gt;.域名" --> head --> reg --> tunnel
  head -- "其他 Host：/&lt;令牌&gt;/ 上的 WebSocket" --> guard --> reg
  tunnel -- "一个 WebSocket，Wisp 报文 + JSON 控制消息" --> page
```

## 项目文档
- 协议、API、限制、安全属性、部署：`docs/architecture.md` 的“公网 Portal 与中继”。
- Wisp：<https://github.com/MercuryWorkshop/wisp-protocol>（v1 报文格式为基线）。
- 公共后缀列表：<https://publicsuffix.org/submit/>（正式部署的域名应提交到私有段）。

## 项目约束
- 中继不发起任何连接（不是代理）；不解析、不改写转发的字节，只看第一个请求的头。
- 只有子域名模式，一个分享一个源；不做路径模式（所有分享同源，互相可读）。
- TLS 只协商 http/1.1：HTTP/2 会把多个分享合并到一条连接上，而路由按连接。
- 默认安全：必须有令牌（`token: null` 要显式给出）；浏览器来源默认全拒；各项连接数有上限。
- 日志不得包含完整 id（只记前 6 个字符）和令牌（只在启动时打印一次控制 URL）。
- 改隧道协议时页面（`src/portal/share.ts`）和中继一起改。

## 项目记忆
- 踩坑：Node 暂停读取的套接字看不到对端的 RST，只有恢复读取或空闲超时销毁时才知道；所以访客连接
  不带 FIN 就断开时由中继主动 `tunnel.reset()` 这个流，否则等额度的流会一直挂着。
- 踩坑：`ws` 的选项写 `autoPong: undefined` 会覆盖默认值、不再自动回 pong（测试里只在为 false 时传）。
- 踩坑：控制连接的升级请求由自己解析后交给 `wss.handleUpgrade`；套接字此前被 `pause()`，交接后要
  `resume()`，否则 ws 收不到数据。
