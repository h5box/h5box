// The replays on the desktop page's side column (demo/replay): what a person asks, what the AI says, and the tool calls it makes. The calls
// are h5box/agent's tools, the ones a model calls (runTool): played back, they run in this page's box as they would for a model, and
// what they show is what the box gives back now, not a recording. Hand-written, or made of a model's recorded run (trails/,
// scripts/trail-to-replay.mjs); played back with no model, no keys, no server.
//
// Each can be recorded as a video (?record=<id>, index.ts). They work in a folder a checkpoint covers (Player's `dir`): /opt/replay
// on the front page, whose home folder is a volume that checkpoints leave alone (docs/snapshots.md); the desktop itself while recording,
// when the home folder is in memory. Each play starts from the files given here (Player.reset()); `{{dir}}` in a call is that folder.

/** Words in the page's two languages. */
export interface Words {
  zh: string;
  en: string;
}

/** The AI says something (typed out). A string: the words of one language's run (a model's, scripts from trails). */
export interface Say {
  say: Words | string;
}

/** A tool call, as a model makes it. */
export interface Call {
  tool: string;
  /** The step's line (the `title` a model gives each call when its run is recorded, scripts/record-agent.mjs). */
  title: Words | string;
  /** The call's arguments; a string `{{name}}` in them is what an earlier step captured, or `{{dir}}`. Words: per language. */
  args: Record<string, unknown | Words>;
  /** Keeps a part of the result for later steps: the first group of `pattern` (a regular expression) in its text. */
  capture?: { name: string; pattern: string };
  /** Its card opens on what came back: the output worth seeing while it plays. */
  show?: true;
  /** The model's own call that failed (it read why and went on): shown failed, the play goes on. Any other step must succeed. */
  fails?: true;
  /** The least time it takes at 1× (ms), so that every play keeps the same pace: longer than the call takes once warmed up, while a recording loads the machine too. */
  hold: number;
}

export type Step = Say | Call;

export interface Script {
  id: string;
  title: Words;
  /** One line on the card. */
  summary: Words;
  /** What the person asks. */
  ask: Words;
  /** The applications it opens (desktop file IDs): the desktop's icons while recording, started once while warming up. */
  apps: string[];
  /** Its programs draw with WebGL 2 in a worker (the office programs): where the browser has none, it cannot play (index.ts says so). */
  gl?: true;
  /** Commands run while warming up before a recording (what loads slowly the first time). */
  warm: string[];
  /** Files in its folder at the start (path relative to it, contents). */
  files: Record<string, Words | string>;
  /** Files in its folder at the start from demo/replay-data, as they are (path relative to the folder: path under replay-data). */
  data?: Record<string, string>;
  /** Where its data comes from and on what terms, at the column's foot while it is shown. */
  credit?: Words;
  /** The same steps in both languages, or each language's own (a model's run in each, scripts from trails). */
  steps: Step[] | Record<keyof Words, Step[]>;
}

/** A script's steps in a language. */
export const stepsOf = (s: Script, lang: keyof Words): Step[] => (Array.isArray(s.steps) ? s.steps : s.steps[lang]);

/** The folder the replays work in on the front page, and their shell's directory. */
export const DIR = '/opt/replay';

const w = (zh: string, en: string): Words => ({ zh, en });

// Episode 1's data: a quarter of sales by region, small enough to read on the screen. Its numbers are what pandas finds in it.
const MONTHS = { zh: ['1月', '2月', '3月'], en: ['Jan', 'Feb', 'Mar'] };
const REGIONS = { zh: ['华东', '华南', '华北', '西南'], en: ['East', 'South', 'North', 'West'] };
const AMOUNTS = [
  [128, 96, 84, 57],
  [115, 88, 79, 61],
  [152, 117, 98, 76],
];
const sales = (l: keyof Words, head: string): string =>
  `${head}\n${AMOUNTS.flatMap((row, m) => row.map((a, r) => `${MONTHS[l][m]},${REGIONS[l][r]},${a}`)).join('\n')}\n`;

/** pandas: the months by region with their totals (summary.csv), and the points for the slide (tmp/points.txt). */
const PANDAS = {
  zh: `python3 - <<'EOF'
import os, pandas as pd
pd.set_option('display.unicode.east_asian_width', True)
df = pd.read_csv('sales.csv')
t = df.pivot_table(index='月份', columns='地区', values='销售额', aggfunc='sum', sort=False)
t['合计'] = t.sum(axis=1)
print(t, end='\\n\\n')
t.to_csv('summary.csv')
m, r = t.pop('合计'), t.sum()
up = t.iloc[-1] / t.iloc[0] - 1
os.makedirs('tmp', exist_ok=True)
points = (f'一季度合计 {m.sum()} 万元\\n'
          f'3 月 {m.iloc[-1]} 万元，环比 {m.iloc[-1] / m.iloc[-2] - 1:+.0%}\\n'
          f'{r.idxmax()}占比最高：{r.max() / r.sum():.0%}\\n'
          f'{up.idxmax()}增长最快：{up.max():+.0%}')
open('tmp/points.txt', 'w').write(points)
print(points)
EOF`,
  en: `python3 - <<'EOF'
import os, pandas as pd
df = pd.read_csv('sales.csv')
t = df.pivot_table(index='month', columns='region', values='sales', aggfunc='sum', sort=False)
t['Total'] = t.sum(axis=1)
print(t, end='\\n\\n')
t.to_csv('summary.csv')
m, r = t.pop('Total'), t.sum()
up = t.iloc[-1] / t.iloc[0] - 1
os.makedirs('tmp', exist_ok=True)
points = (f'Q1 total: \${m.sum()}k\\n'
          f'March: \${m.iloc[-1]}k, {m.iloc[-1] / m.iloc[-2] - 1:+.0%} on February\\n'
          f'Largest share: {r.idxmax()}, {r.max() / r.sum():.0%}\\n'
          f'Fastest growth: {up.idxmax()}, {up.max():+.0%}')
open('tmp/points.txt', 'w').write(points)
print(points)
EOF`,
};

/** matplotlib: the months stacked by region, in the desktop's blues and violets (chart.png). */
const CHART = (title: string, total: string) => `python3 - <<'EOF'
import pandas as pd, matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
plt.rcParams['font.family'] = 'Noto Sans SC'
t = pd.read_csv('summary.csv', index_col=0).drop(columns='${total}')
ax = t.plot.bar(stacked=True, figsize=(8, 4.5), rot=0, width=0.55, color=['#4f6bed', '#7b5cd6', '#38a3c9', '#b59cf2'])
ax.set(title='${title}', xlabel='')
ax.legend(frameon=False, ncols=4, loc='upper center', bbox_to_anchor=(0.5, -0.08))
ax.spines[['top', 'right']].set_visible(False)
plt.savefig('chart.png', dpi=150, bbox_inches='tight')
print('chart.png', *plt.gcf().get_size_inches() * 150)
EOF`;

/**
 * Waits until the program's newest window has the file open (its window comes up before the file is read; a ctl command sent to its
 * start page would go to a new untitled document instead); fails if the file is not open after 20 tries (some 10 s).
 * `stem`: the file's name without its extension (how the programs title a document differs).
 */
const OPENED = (app: string, stem: string) => `for i in $(seq 20); do ${app} ctl --list 2>/dev/null | grep -q '${stem}' && break; sleep 0.5; done`;

/** The sheet: a total row of formulas, the header and the totals bold, zoomed in to be read; saved; the grand total it computes. */
const SHEET = (total: string) => `${OPENED('gridcraft', 'summary')}
gridcraft ctl range.setValues '{"range":"A5","values":[["${total}","=SUM(B2:B4)","=SUM(C2:C4)","=SUM(D2:D4)","=SUM(E2:E4)","=SUM(F2:F4)"]]}' >/dev/null &&
gridcraft ctl home.bold '{"range":"A1:F1","on":true}' >/dev/null &&
gridcraft ctl home.bold '{"range":"A5:F5","on":true}' >/dev/null &&
gridcraft ctl view.zoom '{"percent":200}' >/dev/null &&
gridcraft ctl file.save >/dev/null &&
gridcraft ctl cell.get '{"cell":"F5"}' | jq -r .result.text`;

/** The slide: fonts the box has, a title, the chart, the points beside it; saved as report.pptx. */
const SLIDE = (title: string) => `deckcraft ctl file.new >/dev/null &&
deckcraft ctl design.fonts '{"name":"Office Compatible"}' >/dev/null &&
deckcraft ctl slide.layout '{"layout":"titleOnly"}' >/dev/null &&
id=$(deckcraft ctl slide.inspect | jq '.result.shapes[0].id') &&
deckcraft ctl text.set "{\\"id\\":$id,\\"text\\":\\"${title}\\"}" >/dev/null &&
deckcraft ctl insert.picture '{"path":"{{dir}}/chart.png","rect":[40,140,560,330]}' >/dev/null &&
deckcraft ctl insert.textBox "$(jq -Rsc '{rect:[620,170,310,250],text:.}' tmp/points.txt)" >/dev/null &&
deckcraft ctl file.save '{"path":"{{dir}}/report.pptx"}' | jq -c .result`;

// The GDP replay's data: the World Bank's GDP per capita download (demo/replay-data/README.md), its two files under their own names.
const WDI = 'API_NY.GDP.PCAP.KD_DS2_en_csv_v2_256881.csv';
const WDI_META = 'Metadata_Country_API_NY.GDP.PCAP.KD_DS2_en_csv_v2_256881.csv';

export const SCRIPTS: Script[] = [
  {
    id: 'gdp',
    title: w('人均 GDP：30 年谁涨得最快', 'GDP per capita: who grew fastest in 30 years'),
    summary: w('世界银行公开数据，pandas 分析、出图，做成一页幻灯片', 'World Bank open data: pandas, a chart, one slide'),
    ask: w(
      '这是我从世界银行下载的人均 GDP 数据。过去 30 年哪些国家人均 GDP 涨得最快？中国排第几？出一张图、三条结论，用“演示”做成一页幻灯片。',
      'This is the GDP per capita data I downloaded from the World Bank. Which countries grew fastest over the last 30 years, and where does China rank? Give me one chart and three takeaways, on one slide in Presentations.',
    ),
    apps: ['deckcraft.desktop'],
    gl: true,
    warm: ["python3 -c 'import pandas, matplotlib.pyplot'"],
    files: {},
    data: { [WDI]: `wdi/${WDI}`, [WDI_META]: `wdi/${WDI_META}` },
    credit: w('数据：世界银行《世界发展指标》，CC BY 4.0', 'Data: World Bank, World Development Indicators, CC BY 4.0'),
    steps: { zh: [], en: [] },
  },
  {
    id: 'report',
    title: w('一句话做完数据汇报', 'A sales report from one sentence'),
    summary: w('pandas 汇总、matplotlib 出图，表格和演示里成稿；误删了，一步回滚', 'pandas, a matplotlib chart, a sheet and a slide; a slip deletes it all, one rollback'),
    ask: w('把这份销售数据做成一页汇报，带图。', 'Turn this sales data into a one-page report, with a chart.'),
    apps: ['gridcraft.desktop', 'deckcraft.desktop'],
    gl: true,
    warm: ["python3 -c 'import pandas, matplotlib.pyplot'"],
    files: { 'sales.csv': w(sales('zh', '月份,地区,销售额'), sales('en', 'month,region,sales')) },
    steps: [
      { say: w('先看看数据。', 'First, a look at the data.') },
      { tool: 'bash', title: w('看数据', 'Look at the data'), args: { command: 'head -5 sales.csv; wc -l sales.csv' }, show: true, hold: 1000 },
      { say: w('按月份和地区汇总，用 pandas。', 'Sum it up by month and region, with pandas.') },
      { tool: 'bash', title: w('用 pandas 汇总', 'Sum up with pandas'), args: { command: PANDAS }, show: true, hold: 4200 },
      { tool: 'bash', title: w('用 matplotlib 出图', 'Chart it with matplotlib'), args: { command: w(CHART('一季度各地区销售额（万元）', '合计'), CHART('Q1 sales by region ($k)', 'Total')) }, hold: 6800 },
      { say: w('汇总表放进“表格”，加一行合计。', 'The summary goes in Spreadsheets, with a total row.') },
      { tool: 'bash', title: w('转成 xlsx', 'Make it an xlsx'), args: { command: 'gridcraft-cli convert summary.csv summary.xlsx' }, hold: 800 },
      { tool: 'desktop_manage', title: w('在“表格”里打开', 'Open it in Spreadsheets'), args: { action: 'launch', app: 'gridcraft.desktop', files: ['{{dir}}/summary.xlsx'], timeout_ms: 30000 }, hold: 1200 },
      { tool: 'bash', title: w('加合计、加粗表头、保存', 'Totals, a bold header, saved'), args: { command: w(SHEET('合计'), SHEET('Total')) }, hold: 2400 },
      { say: w('图和要点做成一页演示。', 'Now the chart and the points on one slide.') },
      { tool: 'desktop_manage', title: w('打开“演示”', 'Open Presentations'), args: { action: 'launch', app: 'deckcraft.desktop', timeout_ms: 30000 }, hold: 1200 },
      { tool: 'bash', title: w('写标题、放图、列要点、保存', 'Title, chart, points, saved'), args: { command: w(SLIDE('一季度销售汇报'), SLIDE('Q1 sales report')) }, hold: 2200 },
      { say: w('存好了。关掉程序，存个检查点，再清掉临时文件。', 'Saved. Close the programs, take a checkpoint, then the temporary files go.') },
      { tool: 'bash', title: w('关掉“表格”和“演示”', 'Close Spreadsheets and Presentations'), args: { command: 'gridcraft ctl app.quit && deckcraft ctl app.quit' }, hold: 900 },
      { tool: 'checkpoint', title: w('存检查点', 'Take a checkpoint'), args: { label: w('汇报做好了', 'report done') }, capture: { name: 'cp', pattern: 'Checkpoint (\\d+)' }, hold: 1000 },
      { tool: 'bash', title: w('清理临时文件', 'Clean up temporary files'), args: { command: 'rm -rf tmp *; ls -l' }, show: true, hold: 1600 },
      { say: w('糟糕：tmp 后面多了个空格，* 把文件全删了。回到检查点。', 'Oops: a space after tmp, and * took every file. Back to the checkpoint.') },
      { tool: 'restore_checkpoint', title: w('回滚到检查点', 'Roll back'), args: { id: '{{cp}}' }, hold: 1200 },
      { tool: 'bash', title: w('确认文件都在', 'Check the files are back'), args: { command: 'ls *.csv *.png *.xlsx *.pptx' }, hold: 700 },
      { tool: 'desktop_manage', title: w('打开汇报看看', 'Open the report'), args: { action: 'launch', app: 'deckcraft.desktop', files: ['{{dir}}/report.pptx'], timeout_ms: 30000 }, hold: 1500 },
      {
        say: w(
          '好了：report.pptx 一页，图表加四条要点，明细在 summary.xlsx。误删的文件都从检查点找回来了。',
          'Done: report.pptx is one slide, the chart and four points; the figures are in summary.xlsx. What the slip deleted came back from the checkpoint.',
        ),
      },
    ],
  },
];
