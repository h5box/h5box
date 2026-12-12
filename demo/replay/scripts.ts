// The replays on the desktop page's side column (demo/replay): what a person asks, what the AI says, and the tool calls it makes. The calls
// are h5box/agent's tools, the ones a model calls (runTool): played back, they run in this page's box as they would for a model, and
// what they show is what the box gives back now, not a recording. Hand-written: no model, no keys, no server.
//
// Each can be recorded as a video (?record=<id>, index.ts). They work in a folder a checkpoint covers (Player's `dir`): /opt/replay
// on the front page, whose home folder is a volume that checkpoints leave alone (docs/snapshots.md); the desktop itself while recording,
// when the home folder is in memory. Each play starts from the files given here (Player.reset()); `{{dir}}` in a call is that folder.

/** Words in the page's two languages. */
export interface Words {
  zh: string;
  en: string;
}

/** The AI says something (typed out). */
export interface Say {
  say: Words;
}

/** The person says something more, while it plays. */
export interface User {
  user: Words;
}

/** A tool call, as a model makes it. */
export interface Call {
  tool: string;
  /** The step's line (bash's `title`, as h5box's tools ask a model for one). */
  title: Words;
  /** The call's arguments; a string `{{name}}` in them is what an earlier step captured, or `{{dir}}`. Words: per language. */
  args: Record<string, unknown | Words>;
  /** Keeps a part of the result for later steps: the first group of `pattern` (a regular expression) in its text. */
  capture?: { name: string; pattern: string };
  /** Its card opens on what came back: the output worth seeing while it plays. */
  show?: true;
  /** The least time it takes at 1× (ms), so that every play keeps the same pace: longer than the call takes once warmed up, while a recording loads the machine too. */
  hold: number;
}

export type Step = Say | User | Call;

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
  /** Makes the files at the start that are not text (a command run in its folder after `files` are written). */
  setup?: Words | string;
  /** Ends what a play leaves running (its server): a command run at each play's start. */
  clean?: string;
  steps: Step[];
}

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

// The developer's replay: a small web page made as a project (git), served in the box and opened in its browser; one change asked
// for, seen on a reload, committed. The page's colour is the one place that changes.
const PAGE = {
  zh: { lang: 'zh', title: '番茄钟', start: '开始', pause: '暂停', reset: '重置' },
  en: { lang: 'en', title: 'Pomodoro', start: 'Start', pause: 'Pause', reset: 'Reset' },
};
const RED = '#e5533d';
const GREEN = '#2e9e6a';
const WRITE = (l: keyof Words) => `cat > index.html <<'EOF'
<!doctype html>
<html lang="${PAGE[l].lang}">
<meta charset="utf-8">
<title>${PAGE[l].title}</title>
<link rel="stylesheet" href="style.css">
<main>
  <h1>${PAGE[l].title}</h1>
  <p id="time">25:00</p>
  <button id="start">${PAGE[l].start}</button>
  <button id="reset">${PAGE[l].reset}</button>
</main>
<script src="app.js"></script>
EOF
cat > style.css <<'EOF'
:root { --accent: ${RED}; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: system-ui, sans-serif;
  background: color-mix(in srgb, var(--accent) 9%, white); color: #2b2b2b; }
main { text-align: center; }
h1 { margin: 0; font-weight: 600; color: var(--accent); }
#time { margin: 8px 0 28px; font-size: 112px; font-weight: 300; font-variant-numeric: tabular-nums; }
button { font: inherit; font-size: 20px; padding: 10px 30px; margin: 0 6px; border-radius: 999px; cursor: pointer;
  border: 2px solid var(--accent); background: var(--accent); color: #fff; }
#reset { background: none; color: var(--accent); }
EOF
cat > app.js <<'EOF'
const time = document.getElementById('time');
const start = document.getElementById('start');
let left = 25 * 60, timer = null;
const show = () => (time.textContent = \`\${String(Math.floor(left / 60)).padStart(2, '0')}:\${String(left % 60).padStart(2, '0')}\`);
start.onclick = () => {
  if (timer) return (clearInterval(timer), (timer = null), (start.textContent = '${PAGE[l].start}'));
  timer = setInterval(() => (left = Math.max(0, left - 1), show()), 1000);
  start.textContent = '${PAGE[l].pause}';
};
document.getElementById('reset').onclick = () => ((left = 25 * 60), show());
EOF
wc -l index.html style.css app.js`;

/** Its server: Python's, in the background, on port 8000; answers once it is up. */
const SERVE = `python3 -m http.server 8000 >/dev/null 2>&1 &
for i in $(seq 20); do curl -sI localhost:8000 >/dev/null && break; sleep 0.25; done
curl -sI localhost:8000 | head -1`;

// The office replay's photo: a product shot, rendered here (no photo is shipped): a steel bottle with a wooden cap on a table, lit
// from the left, then underexposed and a little cold, as a phone takes it indoors. numpy and Pillow, some 2 s in the box.
const PHOTO = (name: string) => `python3 - <<'EOF'
import numpy as np
from PIL import Image, ImageFilter
W, H = 1200, 900
y, x = np.mgrid[0:H, 0:W].astype(np.float32)
light = np.exp(-(((x - 380) / 700) ** 2 + ((y - 300) / 600) ** 2))[..., None]
img = np.dstack([0.80 - 0.18 * y / H, 0.76 - 0.18 * y / H, 0.70 - 0.16 * y / H]) * (0.55 + 0.45 * light)
table = np.array([0.62, 0.47, 0.33]) * (0.75 + 0.25 * np.clip(1 - (y - 640) / 400, 0, 1))[..., None]
img = np.where((y >= 640)[..., None], table * (0.7 + 0.3 * light), img)
img *= (1 - 0.55 * np.exp(-(((x - 660) / 190) ** 2 + ((y - 650) / 26) ** 2)))[..., None]
def cylinder(r, top, bottom, colour, shine):
    u = np.clip((x - 600) / r, -1, 1)
    nz = np.sqrt(1 - u * u)
    lit = np.clip(-0.6 * u + 0.8 * nz, 0, 1)
    spec = np.clip(-0.164 * u + 0.986 * nz, 0, 1) ** 40 * shine + np.clip(u, 0, 1) ** 6 * 0.25 * shine
    return colour * (0.18 + 0.82 * lit)[..., None] + spec[..., None], (np.abs(x - 600) <= r) & (y >= top) & (y <= bottom)
body, inside = cylinder(104, 215, 640, np.array([0.20, 0.42, 0.50]), 0.9)
img = np.where((inside | ((((x - 600) / 104) ** 2 + ((y - 640) / 16) ** 2 <= 1) & (y > 640)))[..., None], body, img)
cap, inside = cylinder(82, 128, 217, np.array([0.62, 0.43, 0.26]), 0)
img = np.where(inside[..., None], cap * (1 + 0.06 * np.sin(x / 3 + 6 * np.sin(y / 23)))[..., None], img)
img = np.where(((((x - 600) / 82) ** 2 + ((y - 128) / 11) ** 2) <= 1)[..., None], np.array([0.63, 0.47, 0.31]), img)
img = np.where(((np.abs(x - 600) <= 104) & (np.abs(y - 217) <= 3))[..., None], img * 0.6, img)
im = Image.fromarray((np.clip(img, 0, 1) * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(1.2))
dark = (np.asarray(im) / 255) ** 1.9 * 0.82 * np.array([0.94, 0.98, 1.06])
Image.fromarray((np.clip(dark, 0, 1) * 255).astype(np.uint8)).save('${name}', quality=88)
EOF`;

const OFFICE = {
  zh: { photo: '产品图.jpg', bright: '产品图-调亮.jpg', points: '卖点.txt', deck: '产品介绍' },
  en: { photo: 'product.jpg', bright: 'product-bright.jpg', points: 'points.txt', deck: 'product-sheet' },
};
const POINTS = {
  zh: '云杉保温杯\n真空双层，保温 12 小时\n316 不锈钢内胆\n胡桃木杯盖\n容量 500 毫升\n',
  en: 'Spruce Bottle\nDouble-wall vacuum: hot for 12 hours\n316 stainless steel inside\nA walnut lid\nHolds 500 ml\n',
};
/** The person's files: the photo, and what to say about the product (its name first). */
const START = (l: keyof Words) => `${PHOTO(OFFICE[l].photo)}
cat > ${OFFICE[l].points} <<'EOF'
${POINTS[l]}EOF`;
/** How bright a picture is: its mean grey, out of 255. */
const LUMA = (f: string) => `python3 -c "from PIL import Image, ImageStat as S; im = Image.open('${f}'); print(*im.size, round(S.Stat(im.convert('L')).mean[0]))"`;
/** Brighter in the image editor: Levels lifts the mids and the whites, Vibrance gives back the colour; a copy saved as a JPEG. */
const BRIGHTEN = (l: keyof Words) => `${OPENED('photocraft', OFFICE[l].photo.replace(/\.jpg$/, ''))}
photocraft ctl image.adjustments.levels '{"inWhite":205,"gamma":1.7}' >/dev/null &&
photocraft ctl image.adjustments.vibrance '{"vibrance":25}' >/dev/null &&
photocraft ctl file.saveACopy '{"path":"{{dir}}/${OFFICE[l].bright}","quality":10}' >/dev/null &&
echo "${l === 'zh' ? '亮度' : 'brightness'} $(${LUMA(OFFICE[l].photo)} | cut -d' ' -f3) → $(${LUMA(OFFICE[l].bright)} | cut -d' ' -f3)"`;
/** One slide: its first line the title, the photo, the other lines as bullets; saved. Then exported as a PDF. */
const SHEET_SLIDE = (l: keyof Words) => `deckcraft ctl file.new >/dev/null &&
deckcraft ctl design.fonts '{"name":"Office Compatible"}' >/dev/null &&
deckcraft ctl slide.layout '{"layout":"titleOnly"}' >/dev/null &&
id=$(deckcraft ctl slide.inspect | jq '.result.shapes[0].id') &&
deckcraft ctl text.set "$(head -1 ${OFFICE[l].points} | jq -Rc --argjson id $id '{id: $id, text: .}')" >/dev/null &&
deckcraft ctl insert.picture '{"path":"{{dir}}/${OFFICE[l].bright}","rect":[40,130,440,330]}' >/dev/null &&
deckcraft ctl insert.textBox "$(tail -n +2 ${OFFICE[l].points} | jq -Rsc '{rect: [510, 160, 420, 270], text: rtrimstr("\\n")}')" >/dev/null &&
deckcraft ctl format.size '{"size":24}' >/dev/null &&
deckcraft ctl format.bullets '{"on":true}' >/dev/null &&
deckcraft ctl file.save '{"path":"{{dir}}/${OFFICE[l].deck}.pptx"}' | jq -c .result`;
const EXPORT = (l: keyof Words) => `deckcraft ctl file.export '{"path":"{{dir}}/${OFFICE[l].deck}.pdf"}' | jq -c .result`;

export const SCRIPTS: Script[] = [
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
  {
    id: 'dev',
    title: w('一个小网页，从建项目到提交', 'A small web page, from git init to commit'),
    summary: w('建项目、写代码、起服务，在盒里的浏览器里预览；改一处、刷新、提交', 'A project, its code and a server, previewed in the box’s browser; one change, a reload, a commit'),
    ask: w('做个番茄钟小网页：25 分钟倒计时，能开始、能重置。', 'Make me a little Pomodoro page: a 25-minute countdown I can start and reset.'),
    apps: [],
    warm: ['git --version', `h5box-chrome about:blank`],
    files: {},
    clean: "pkill -f 'http.server 8000'; true",
    steps: [
      { say: w('建个项目，用 git 管起来。', 'A project first, under git.') },
      {
        tool: 'bash',
        title: w('建项目、git init', 'Make the project, git init'),
        args: { command: w(`mkdir pomodoro && cd pomodoro && git init -q && git config user.name 'AI 助手' && git config user.email ai@localhost`, `mkdir pomodoro && cd pomodoro && git init -q && git config user.name 'AI assistant' && git config user.email ai@localhost`) },
        hold: 900,
      },
      { tool: 'bash', title: w('写页面：HTML、CSS、JS', 'Write the page: HTML, CSS, JS'), args: { command: w(WRITE('zh'), WRITE('en')) }, show: true, hold: 1800 },
      { say: w('起个本地服务，在浏览器里看看。', 'Serve it, and have a look in the browser.') },
      { tool: 'bash', title: w('起本地服务', 'Start a local server'), args: { command: SERVE }, show: true, hold: 1500 },
      { tool: 'bash', title: w('在浏览器里打开', 'Open it in the browser'), args: { command: 'h5box-chrome http://localhost:8000' }, hold: 3600 },
      { tool: 'bash', title: w('提交第一版', 'Commit the first version'), args: { command: w(`git add -A && git commit -qm '番茄钟：25 分钟倒计时，开始、重置' && git log --oneline`, `git add -A && git commit -qm 'Pomodoro: a 25-minute countdown, start and reset' && git log --oneline`) }, show: true, hold: 1200 },
      { say: w('能用了，第一版已提交。', 'It works; the first version is committed.') },
      { user: w('颜色换成绿色吧。', 'Make it green.') },
      { tool: 'bash', title: w('主色改成绿色', 'Make the accent green'), args: { command: `sed -i 's/--accent: ${RED}/--accent: ${GREEN}/' style.css && git diff -U0 | tail -n +5` }, show: true, hold: 1800 },
      { tool: 'bash', title: w('刷新预览', 'Reload the preview'), args: { command: 'h5box-chrome http://localhost:8000' }, hold: 3200 },
      { tool: 'bash', title: w('提交', 'Commit'), args: { command: w(`git commit -qam '主色换成绿色' && git log --oneline`, `git commit -qam 'Make the accent green' && git log --oneline`) }, show: true, hold: 1200 },
      {
        say: w(
          '好了：番茄钟在 pomodoro 文件夹里，服务开在 8000 端口；两次改动都提交了。',
          'Done: the page is in the pomodoro folder, served on port 8000, and both changes are committed.',
        ),
      },
    ],
  },
  {
    id: 'office',
    title: w('一张产品图，变成一页 PDF', 'One product photo, one page of PDF'),
    summary: w('“图像编辑”里调亮，“演示”里做一页，导出 PDF，在“PDF”里打开', 'Brightened in Image Editor, a slide in Presentations, a PDF opened in PDF'),
    ask: w('用这张产品图和卖点做一页产品介绍：图调亮一点，导出 PDF。', 'Make a one-page product sheet from this photo and the points: brighten the photo, and give me a PDF.'),
    apps: ['photocraft.desktop', 'deckcraft.desktop', 'pdfcraft.desktop'],
    gl: true,
    warm: ["python3 -c 'import numpy, PIL'"],
    files: {},
    setup: w(START('zh'), START('en')),
    steps: [
      { say: w('先看看这张图和卖点。', 'First, the photo and the points.') },
      { tool: 'bash', title: w('看图片和卖点', 'Look at the photo and the points'), args: { command: w(`${LUMA(OFFICE.zh.photo)} | awk '{print "尺寸 " $1 "×" $2 "，平均亮度 " $3 "/255"}'; cat ${OFFICE.zh.points}`, `${LUMA(OFFICE.en.photo)} | awk '{print "size " $1 "×" $2 ", mean brightness " $3 "/255"}'; cat ${OFFICE.en.points}`) }, show: true, hold: 1500 },
      { say: w('偏暗。在“图像编辑”里调亮。', 'It is dark. Image Editor will brighten it.') },
      { tool: 'desktop_manage', title: w('在“图像编辑”里打开', 'Open it in Image Editor'), args: { action: 'launch', app: 'photocraft.desktop', files: [w(`{{dir}}/${OFFICE.zh.photo}`, `{{dir}}/${OFFICE.en.photo}`)], timeout_ms: 30000 }, hold: 2400 },
      { tool: 'bash', title: w('色阶提亮、加点自然饱和度，另存', 'Levels up, a little vibrance, saved as a copy'), args: { command: w(BRIGHTEN('zh'), BRIGHTEN('en')) }, show: true, hold: 3600 },
      { say: w('图和卖点做成一页演示，再导出 PDF。', 'Now the photo and the points on a slide, exported as a PDF.') },
      { tool: 'desktop_manage', title: w('打开“演示”', 'Open Presentations'), args: { action: 'launch', app: 'deckcraft.desktop', timeout_ms: 30000 }, hold: 1200 },
      { tool: 'bash', title: w('标题、图片、卖点，保存', 'Title, photo, points; saved'), args: { command: w(SHEET_SLIDE('zh'), SHEET_SLIDE('en')) }, hold: 3400 },
      { tool: 'bash', title: w('导出 PDF', 'Export a PDF'), args: { command: w(EXPORT('zh'), EXPORT('en')) }, hold: 1200 },
      { tool: 'desktop_manage', title: w('在“PDF”里打开', 'Open it in PDF'), args: { action: 'launch', app: 'pdfcraft.desktop', files: [w(`{{dir}}/${OFFICE.zh.deck}.pdf`, `{{dir}}/${OFFICE.en.deck}.pdf`)], timeout_ms: 30000 }, hold: 3000 },
      {
        say: w(
          `好了：调亮的图是 ${OFFICE.zh.bright}，一页介绍在 ${OFFICE.zh.deck}.pptx，PDF 是 ${OFFICE.zh.deck}.pdf。`,
          `Done: the brighter photo is ${OFFICE.en.bright}, the slide is ${OFFICE.en.deck}.pptx and the PDF ${OFFICE.en.deck}.pdf.`,
        ),
      },
    ],
  },
];
