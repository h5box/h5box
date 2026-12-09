# 测试用电子表格样表

`tests/integration/gridcraft.test.ts` 与 `tests/e2e/steps/99-display-gridcraft.mjs` 读这里的样表，核对 WPS 单元格内嵌图片（`=_xlfn.DISPIMG("ID_...",1)` + `xl/cellimages.xml`）的读取、CLI 展示、往返保存与桌面绘制。

所有文件均由本目录脚本按公开格式现造（纯色小 PNG 与最小 OOXML 包），不含任何真实用户文件；重跑 `node tests/spreadsheets/make-wps-dispimg.mjs` 得到逐字节相同的产物。

- **来源**：本仓库脚本合成生成。
- **许可**：同本仓库，Apache-2.0。

| 文件 | 生成脚本 | 内容 |
| --- | --- | --- |
| `wps-dispimg.xlsx` | `make-wps-dispimg.mjs` | 1 张工作表 `WPSImages`，3 张纯色 PNG（`ID_RED_01` 64×32 红、`ID_GREEN_02` 32×64 绿、`ID_BLUE_03` 48×48 蓝）对应 `B2:B4` 的 `=_xlfn.DISPIMG(...,1)`，`B5` 指向不存在的 `ID_MISSING_99`，`C5` 含普通公式 `=SUM(C2:C4)` |
