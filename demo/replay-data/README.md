# 回放用的公开数据

回放（`demo/replay`）在盒里分析的真实数据，原样放在这里；页面播放时取到回放的工作目录。`scripts/pack-pages.mjs` 整个目录打进站点。

## wdi/：世界银行《世界发展指标》（WDI）

- 指标：`NY.GDP.PCAP.KD`，人均 GDP（2015 年不变价美元），1960–2025，各国与各类汇总（地区、收入组、世界）。
- 文件：世界银行数据站“下载 CSV”给的压缩包（`https://api.worldbank.org/v2/en/indicator/NY.GDP.PCAP.KD?downloadformat=csv`，
  2026-12-12 取，数据更新日 2026-11-11）里的两个文件，未改一字节：
  - `API_NY.GDP.PCAP.KD_DS2_en_csv_v2_256881.csv`（数据；前 4 行是来源与更新日，宽表，一年一列）
  - `Metadata_Country_API_NY.GDP.PCAP.KD_DS2_en_csv_v2_256881.csv`（各代码的地区、收入组；汇总行的 Region 为空）
- 许可：CC BY 4.0（https://datacatalog.worldbank.org/public-licenses），出处：World Bank, World Development
  Indicators。回放栏底写明。
- 校验（sha256）：
  - `5008f829cebaba3d7303a8505aa50aa9158c5a926b2c1483bb5eaeffa761552e  API_NY.GDP.PCAP.KD_DS2_en_csv_v2_256881.csv`
  - `eb2b248a5a2dd23d0238b210475ca8a3753d0ae7b1207828c7db377c592880a1  Metadata_Country_API_NY.GDP.PCAP.KD_DS2_en_csv_v2_256881.csv`
