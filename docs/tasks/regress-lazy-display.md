# 任务书：只改显示时，集成一道只选开了显示的测试

> 2026-11-27 写，交给接手的人独立完成（不连工作站，门槛由主会话跑）。做完把结论并进 [testing.md](../testing.md)
> “选择的规则”与 [status.md](../status.md)，删掉这份文件。

## 背景

- 上一件（回归脚本选得准）留下的：只改 `src/display/` 时，集成一道仍选 72 个文件。查下来不是产品代码的问题：
  Node 宿主的 `src/node/platform.ts` 本来就按需载入显示（`loadDisplay: () => import('../display/index.ts')`），内核只在
  `box.display.enable()` 时调它（`src/kernel/display.ts` 的 `displayCall`）。选择器把带字面量的动态导入也算作依赖，
  于是每个集成测试经 `helpers.ts → src/node/index.ts → platform.ts` 都“依赖”了 `src/display/index.ts` 和它后面的
  18 个文件（`basic.test.ts` 也是）。
- 去掉这条边，各集成测试仍静态到达的只有内核要用的几个小文件（`src/audio/ring.ts`、`src/gpu/protocol.ts`、
  `src/gpu/ring.ts`），agent 那几个测试另外到达 `src/display/keys.ts`、`pixels.ts`、`screen.ts`。这些是真依赖，照旧选。
- 自己代码里开显示的集成测试约 8 个：`display*`、`desktop`、`agent-desktop`、`egui`、`wgpu-rs`、`wordcraft`。

## 要做的

1. **选择器**（`scripts/regress-plan.ts`）：Node 宿主按需载入显示的这条边，只对“自己代码里开显示”的测试算，
   和步骤不算 `mkrootfs` 动态导入的 `src/node` 是同一个思路。认法用 `graph.local()`（测试文件和它导入的 `tests/` 下的
   辅助文件），写法如 `display.enable(`。哪条懒边、认哪种写法写成数据，不要散在逻辑里。
2. **用运行时的事实核对认得全**：临时让 `loadDisplay` 记下是哪个测试文件触发的（不入库），把集成一道全跑一遍，
   列出真正载入了显示的测试文件。规则选中的必须包含它们；多选的说明为什么。`tests/unit/regress.test.ts` 补用例：
   改一个只经这条边才到的显示文件，选中的正好是开显示的那些。
3. **回放**：`npm run regress -- replay` 跑最近改过 `src/display/` 的合入，至少包括剪贴板那批（33e93d0..cd2466d）、
   frame 焦点那批（1a2dac7..7002b50）、WordCraft 与数据控制相关的几批。列出改前改后集成一道选中的文件数，
   少选的逐个说明与那次改动无关。
4. **文档**：testing.md“选择的规则”写上这条——哪条边，认哪种写法；把开显示的写法藏在 `src/` 里的测试，只在全跑时跑。

## 不做

- 产品代码：`platform.ts` 已经是按需载入；浏览器一侧的 `USES`；`full` 的范围。

## 验收

1. 只改一个只经这条边才到的显示文件（例如 `src/display/display.ts`）时，集成一道只选开了显示的那几个，加上静态到达
   它的；运行时核对没有漏掉的。
2. 回放对照表；`tests/unit/regress*.test.ts` 全过；本机按改动跑一轮 Node 与 Chromium，全过。

## 交付

- **提交**：从最新的 `main` 开分支，格式照 CLAUDE.md（中文 `type:说明`，下面每行 `- 描述`）。
- **回报**：规则改了什么；运行时核对的名单与规则选出的名单对照；回放对照；没做的。

## 规矩

- 先减后增，改完只留一条路径。文档与提交里不写个人信息。
