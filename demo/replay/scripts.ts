// The replays on the desktop page's side column (demo/replay): what a person asks, what the AI says, and the tool calls it makes. The calls
// are h5box/agent's tools, the ones a model calls (runTool): played back, they run in this page's box as they would for a model, and
// what they show is what the box gives back now, not a recording. Hand-written: no model, no keys, no server.
//
// They work in /opt/replay, which is in the image (a checkpoint covers it), never in the home folder: that is a volume, which checkpoints
// leave alone and which this browser keeps (docs/snapshots.md). Each play starts from the files given here (Player.reset()).

/** Words in the page's two languages. */
export interface Words {
  zh: string;
  en: string;
}

/** The AI says something (typed out). */
export interface Say {
  say: Words;
}

/** A tool call, as a model makes it. */
export interface Call {
  tool: string;
  /** The step's line (bash's `title`, as h5box's tools ask a model for one). */
  title: Words;
  /** The call's arguments; a string `{{name}}` in them is what an earlier step captured. Words: per language. */
  args: Record<string, unknown | Words>;
  /** Keeps a part of the result for later steps: the first group of `pattern` (a regular expression) in its text. */
  capture?: { name: string; pattern: string };
}

export type Step = Say | Call;

export interface Script {
  id: string;
  title: Words;
  /** One line on the card. */
  summary: Words;
  /** What the person asks. */
  ask: Words;
  /** Files under /opt/replay at the start (path relative to it, contents). */
  files: Record<string, Words | string>;
  steps: Step[];
}

/** The folder the replays work in, and their shell's directory. */
export const DIR = '/opt/replay';

const w = (zh: string, en: string): Words => ({ zh, en });

const SALES_ZH = 'month,region,amount\n1月,华东,120\n1月,华南,95\n2月,华东,132\n2月,华南,101\n3月,华东,150\n3月,华南,118\n';
const SALES_EN = 'month,region,amount\nJan,East,120\nJan,South,95\nFeb,East,132\nFeb,South,101\nMar,East,150\nMar,South,118\n';

const PIVOT = (total: string) => `python3 - <<'EOF'
import pandas as pd
df = pd.read_csv('sales.csv')
t = df.pivot_table(index='month', columns='region', values='amount', aggfunc='sum', sort=False)
t['${total}'] = t.sum(axis=1)
print(t)
t.to_csv('summary.csv')
EOF`;

/**
 * Waits until the program's newest window has the file open (its window comes up before the file is read; a ctl command sent to its
 * start page would go to a new untitled document instead), then gives the documents it has; fails if the file is not open after 20 tries (some 30 s).
 * `stem`: the file's name without its extension (how the programs title a document differs).
 */
const OPENED = (app: string, stem: string) =>
  `for i in $(seq 20); do ${app} ctl --list 2>/dev/null | grep -q '${stem}' && break; sleep 0.5; done; ${app} ctl --list | grep '${stem}' | grep -o '"documents":\\[[^]]*\\]'`;

export const SCRIPTS: Script[] = [
  {
    id: 'sheet',
    title: w('整理销售数据', 'Sum up sales data'),
    summary: w('Python 汇总 CSV，再在“表格”里加一行总计', 'Python sums up a CSV, then the spreadsheet gets a total'),
    ask: w('帮我把 sales.csv 按月份和地区汇总一下，做成表格。', 'Sum up sales.csv by month and region, as a spreadsheet.'),
    files: { 'sales.csv': w(SALES_ZH, SALES_EN) },
    steps: [
      { say: w('先看看数据长什么样。', 'First, a look at the data.') },
      { tool: 'bash', title: w('看数据', 'Look at the data'), args: { command: 'head -5 sales.csv' } },
      { say: w('按月份和地区透视，用 Python 的 pandas。', 'A pivot by month and region, with pandas.') },
      { tool: 'bash', title: w('用 pandas 汇总', 'Sum up with pandas'), args: { command: w(PIVOT('合计'), PIVOT('Total')) } },
      { tool: 'bash', title: w('转成 xlsx', 'Make it an xlsx'), args: { command: 'gridcraft-cli convert summary.csv summary.xlsx' } },
      { tool: 'desktop_manage', title: w('在“表格”里打开', 'Open it in Spreadsheets'), args: { action: 'launch', app: 'gridcraft.desktop', files: [`${DIR}/summary.xlsx`], timeout_ms: 30000 } },
      { tool: 'bash', title: w('等它读完文件', 'Wait for the file'), args: { command: OPENED('gridcraft', 'summary') } },
      {
        tool: 'bash',
        title: w('加一行总计并保存', 'Add a total row and save'),
        args: {
          command: w(
            `gridcraft ctl cell.set '{"cell":"A5","input":"总计"}' >/dev/null && gridcraft ctl cell.set '{"cell":"D5","input":"=SUM(D2:D4)"}' >/dev/null && gridcraft ctl file.save >/dev/null && gridcraft ctl cell.get '{"cell":"D5"}' | jq -r '.result.text'`,
            `gridcraft ctl cell.set '{"cell":"A5","input":"Total"}' >/dev/null && gridcraft ctl cell.set '{"cell":"D5","input":"=SUM(D2:D4)"}' >/dev/null && gridcraft ctl file.save >/dev/null && gridcraft ctl cell.get '{"cell":"D5"}' | jq -r '.result.text'`,
          ),
        },
      },
      { say: w('好了：三个月合计 716，华东每个月都比华南多。表格开在桌面上，可以接着改。', 'Done: 716 over the three months, and East is ahead every month. The sheet is open on the desktop for you.') },
    ],
  },
  {
    id: 'doc',
    title: w('写一份周报', 'Write a weekly report'),
    summary: w('新建文档、用 ctl 写进内容、保存，再截屏看一眼', 'A new document, text put in over ctl, saved, then a screenshot'),
    ask: w('帮我起草一份本周周报，存成 report.docx。', 'Draft this week’s report, saved as report.docx.'),
    files: {},
    steps: [
      { say: w('先建一个空文档，再在“文档”里打开。', 'An empty document first, then open it in Documents.') },
      { tool: 'bash', title: w('新建 report.docx', 'Make report.docx'), args: { command: 'wordcraft-cli run --save report.docx' } },
      { tool: 'desktop_manage', title: w('在“文档”里打开', 'Open it in Documents'), args: { action: 'launch', app: 'wordcraft.desktop', files: [`${DIR}/report.docx`], timeout_ms: 30000 } },
      { tool: 'bash', title: w('等它读完文件', 'Wait for the file'), args: { command: OPENED('wordcraft', 'report') } },
      {
        tool: 'bash',
        title: w('写进内容', 'Write the text'),
        args: {
          command: w(
            `wordcraft ctl text.insert '{"text":"本周周报\\n1. 销售数据汇总完成，一季度合计 716。\\n2. 华东每个月都领先华南。\\n3. 下周：把汇总做成每周自动更新。"}' >/dev/null && echo 已写入`,
            `wordcraft ctl text.insert '{"text":"Weekly report\\n1. The sales data is summed up: 716 in the first quarter.\\n2. East led South every month.\\n3. Next week: update the summary every week by itself."}' >/dev/null && echo written`,
          ),
        },
      },
      { tool: 'bash', title: w('保存并核对', 'Save and check'), args: { command: 'wordcraft ctl file.save >/dev/null && wordcraft-cli text report.docx | grep .' } },
      { tool: 'desktop_look', title: w('截屏看一眼', 'Take a look'), args: { action: 'screenshot' } },
      { say: w('写好了，存在 report.docx。文档开在桌面上，你可以直接在里面改。', 'Written and saved as report.docx. It is open on the desktop: edit away.') },
    ],
  },
  {
    id: 'rollback',
    title: w('改坏了也不怕', 'Broke it? Roll back'),
    summary: w('先存检查点，手滑删光项目，再一步回滚', 'A checkpoint, a slip that deletes the project, one step back'),
    ask: w('帮我清理一下 project 目录。', 'Clean up the project folder for me.'),
    files: {
      'project/app.py': 'print("hello from project")\n',
      'project/README.md': w('# 项目\n\n别删我。\n', '# Project\n\nDo not delete me.\n'),
    },
    steps: [
      { say: w('动手之前，先存一个检查点。', 'Before touching anything: a checkpoint.') },
      { tool: 'checkpoint', title: w('存检查点', 'Take a checkpoint'), args: { label: w('清理之前', 'before the cleanup') }, capture: { name: 'cp', pattern: 'Checkpoint (\\d+)' } },
      { tool: 'bash', title: w('清理（手滑删多了）', 'Clean up (one rm too many)'), args: { command: w('rm -rf project && ls -la project 2>&1 || echo "project 没了"', 'rm -rf project && ls -la project 2>&1 || echo "project is gone"') } },
      { say: w('糟糕，整个目录都删了。回到检查点。', 'Oops, the whole folder is gone. Back to the checkpoint.') },
      { tool: 'restore_checkpoint', title: w('回滚到检查点', 'Roll back'), args: { id: '{{cp}}' } },
      { tool: 'bash', title: w('确认回来了', 'Check it is back'), args: { command: 'ls project && python3 project/app.py' } },
      { say: w('文件都回来了。回滚只管文件，会结束盒里正在跑的程序，开着的窗口也会关掉。', 'All files are back. A rollback puts files back and ends what runs in the box, open windows included.') },
    ],
  },
];
