# Craft MCP 探索原型（`prototypes/craft-mcp/`）

用于验证和测量 WordCraft (`wordcraft-cli mcp`) 与 GridCraft (`gridcraft-cli mcp`) 在 h5box 内经标准输入输出管道走 MCP JSON-RPC 2.0 的可行性、耗时与内存，以及方案甲（盒内 MCP 桥接）的最小可运行原型。

详细结论与分析见 [docs/craft-mcp-explore.md](../../docs/craft-mcp-explore.md)。

## 文件

- `mcp-client.mjs`：无外部依赖的换行分隔 JSON-RPC 2.0 MCP 客户端，同时支持 h5box `Process`（`box.run(..., { openStdin: true })`）与原生 `child_process.spawn`。
- `probe.mjs`：端到端功能验证 + 5 次耗时/内存基准（支持盒内与原生对照，并校验目录隔离、错误返回形态与多文档接口）。
- `bridge-demo.mjs`：方案甲最小原型，在盒内同时拉起 `wordcraft-cli mcp` 与 `gridcraft-cli mcp`，将两者的工具加前缀后并入 `h5box/agent` 的 `FunctionTool[]` / `ToolOutput`（含 `render_page` 图片块校验、进程被杀后与调用超时后的错误恢复）。
- `overwrite-connect.mjs`：两个无界面会话改同一文件时的静默覆盖（WordCraft、GridCraft 各一遍），以及 `gridcraft-cli mcp --connect` 对盒里模拟控制服务器的连通。

## 前置准备

解开 v0.6.0 程序包到 `demo/apps/`（见仓库 README），可选先打一个只含两 CLI 的镜像加快重复运行：

```sh
node tools/mkrootfs.mjs /tmp/craft.h5img --apps demo/apps --programs busybox,wordcraft-cli,gridcraft-cli
```

## 运行

```sh
# 仅跑盒内功能与基准（不给 --rootfs 时会临时从 demo/apps 打镜像）
node prototypes/craft-mcp/probe.mjs --rootfs /tmp/craft.h5img

# 同时与原生编译版对照（输出 JSON 可加 --json）
node prototypes/craft-mcp/probe.mjs --rootfs /tmp/craft.h5img \
  --native-wordcraft /path/to/wordcraft-cli \
  --native-gridcraft /path/to/gridcraft-cli

# 运行方案甲桥接原型
node prototypes/craft-mcp/bridge-demo.mjs --rootfs /tmp/craft.h5img

# 双会话覆盖与 --connect（模拟服务器）
node prototypes/craft-mcp/overwrite-connect.mjs --rootfs /tmp/craft.h5img
```
