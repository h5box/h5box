// The replays on the desktop page's side column (demo/replay): what a person asks, what the AI says, and the tool calls it makes. The calls
// are h5box/agent's tools, the ones a model calls (runTool): played back, they run in this page's box as they would for a model, and
// what they show is what the box gives back now, not a recording. Hand-written, or made of a model's recorded run (trails/,
// scripts/trail-to-replay.mjs); played back with no model, no keys, no server.
//
// Each can be recorded as a video (?record=<id>, index.ts). They work in a folder a checkpoint covers (Player's `dir`): /opt/replay
// on the front page, whose home folder is a volume that checkpoints leave alone (docs/snapshots.md); the desktop itself while recording,
// when the home folder is in memory. Each play starts from the files given here (Player.reset()); `{{dir}}` in a call is that folder.

import { steps as GDP } from './trails/gdp.ts';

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
  /** Where its data comes from and on what terms (the licence's name, linked to its text), at the column's foot while it is shown. */
  credit?: { from: Words; license: string; url: string };
  /** The same steps in both languages, or each language's own (a model's run in each, scripts from trails). */
  steps: Step[] | Record<keyof Words, Step[]>;
}

/** A script's steps in a language. */
export const stepsOf = (s: Script, lang: keyof Words): Step[] => (Array.isArray(s.steps) ? s.steps : s.steps[lang]);

/** The folder the replays work in on the front page, and their shell's directory. */
export const DIR = '/opt/replay';

const w = (zh: string, en: string): Words => ({ zh, en });

// The GDP replay's data: the World Bank's GDP per capita download (demo/replay-data/README.md), its two files under their own names.
const WDI = 'API_NY.GDP.PCAP.KD_DS2_en_csv_v2_256881.csv';
const WDI_META = 'Metadata_Country_API_NY.GDP.PCAP.KD_DS2_en_csv_v2_256881.csv';

export const SCRIPTS: Script[] = [
  {
    id: 'gdp',
    title: w('人均 GDP：30 年谁涨得最快', 'GDP per capita: who grew fastest in 30 years'),
    summary: w('世界银行公开数据，Python 分析、matplotlib 出图，“演示”里做成一页', 'World Bank open data: Python, a matplotlib chart, one slide in Presentations'),
    ask: w(
      '这是我从世界银行下载的人均 GDP 数据。过去 30 年哪些国家人均 GDP 涨得最快？中国排第几？出一张图、三条结论，用“演示”做成一页幻灯片。',
      'This is the GDP per capita data I downloaded from the World Bank. Which countries grew fastest over the last 30 years, and where does China rank? Give me one chart and three takeaways, on one slide in Presentations.',
    ),
    apps: ['deckcraft.desktop'],
    gl: true,
    warm: ["python3 -c 'import matplotlib.pyplot'"],
    files: {},
    data: { [WDI]: `wdi/${WDI}`, [WDI_META]: `wdi/${WDI_META}` },
    credit: { from: w('数据：世界银行《世界发展指标》，', 'Data: World Bank, World Development Indicators, '), license: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
    // A model's runs of this task, one in each language, curated (trails/gdp.edit.json, docs/tasks/showcase.report.md).
    steps: GDP,
  },
];
