// The replay column on the right of the desktop page (demo/index.html): a list of hand-written replays (scripts.ts) and the one playing,
// drawn as an AI chat is (the person's message typed into the box and sent, the AI's words typed out, a card for each tool call that
// opens to the command and what came back). No model, no keys: the steps are h5box/agent's tools run in this page's box (player.ts).
// Its look: dark blue and violet, as the desktop's wallpaper. Loaded by computer.js once the desktop is up (replay.js); the room for it
// is kept before (layout.ts). Only the public API: box.display, box.exec, box.writeFile and h5box/agent.
//
// ?record=<id>: set up to record that replay as a video (1920×1080): the column wider with larger text, the desktop holding the
// replay's programs alone; the box warmed up behind a curtain that then says it is ready, and waits for a click; a title card, the
// play, an end card. <html data-replay> says where it is (warming, ready, title, playing, end, failed) for whoever records it
// (scripts/record-replay.mjs), and data-replay-done how many tool calls have come back.
import type { H5Box } from '../../src/index.ts';
import { RAIL_W, SIDE_KEY, reserve, roomy, sideOpen, sideWidth } from './layout.ts';
import { Player, type Entry, type StepView } from './player.ts';
import { DIR, SCRIPTS, type Script } from './scripts.ts';

const WORDS = {
  zh: {
    title: 'AI 助手',
    sub: '回放 · 未接模型，每一步都在本页真实运行',
    open: '打开 AI 回放',
    close: '收起 AI 回放',
    intro: '写好的 AI 操作：命令、文件、桌面上的程序都是这台电脑里真的。放的时候随时可以动桌面，回放会停下来等你。',
    back: '全部回放',
    pause: '暂停',
    go: '继续',
    stop: '停止',
    again: '再放一遍',
    speed: '速度',
    playing: '正在回放…',
    paused: '已暂停',
    taken: '你在用桌面，回放先停下等你',
    done: '放完了。留下的文件和窗口都可以接着用。',
    failed: '这一步没跑通，可以再放一遍。',
    stopped: '已停止',
    placeholder: '给 AI 发消息…',
    send: '发送',
    running: '运行中',
    stepFailed: '失败',
    stepStopped: '已停止',
    seconds: (ms: number) => (ms < 100 ? '<0.1 秒' : `${(ms / 1000).toFixed(1)} 秒`),
    shot: '桌面截图',
    repo: '源码在 GitHub：h5box/h5box',
    warming: '正在准备：启动程序、预热 Python…',
    ready: '就绪',
    readyHint: '点一下开始',
    tagline: '浏览器标签页里的 Linux 电脑，人和 AI 一起用',
  },
  en: {
    title: 'AI assistant',
    sub: 'Replay · no model; every step really runs in this page',
    open: 'Open the AI replays',
    close: 'Close the AI replays',
    intro: 'AI sessions, written out: the commands, the files and the programs on the desktop are this computer’s own. Use the desktop any time while one plays: it waits for you.',
    back: 'All replays',
    pause: 'Pause',
    go: 'Go on',
    stop: 'Stop',
    again: 'Play again',
    speed: 'Speed',
    playing: 'Playing…',
    paused: 'Paused',
    taken: 'You are using the desktop: the replay waits for you',
    done: 'Done. What it left, files and windows, is yours to use.',
    failed: 'This step did not work out: play it again?',
    stopped: 'Stopped',
    placeholder: 'Message the AI…',
    send: 'Send',
    running: 'Running',
    stepFailed: 'Failed',
    stepStopped: 'Stopped',
    seconds: (ms: number) => (ms < 100 ? '<0.1 s' : `${(ms / 1000).toFixed(1)} s`),
    shot: 'Desktop screenshot',
    repo: 'The source on GitHub: h5box/h5box',
    warming: 'Getting ready: starting the programs, warming up Python…',
    ready: 'Ready',
    readyHint: 'Click to start',
    tagline: 'A Linux computer in a browser tab, shared by people and AI',
  },
};

/** Where the site is, on the end card. */
const SITE = 'h5box.dev';
/** How long the title card stays (ms), and the finished play before the end card. */
const TITLE_MS = 2200;
const LINGER_MS = 1500;

// Stroke icons on a 24x24 grid, as path data.
const CIRCLE = 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z';
const ICON = {
  play: ['M7 4.5v15l12-7.5z'],
  pause: ['M8 5v14', 'M16 5v14'],
  stop: ['M7 7h10v10H7z'],
  again: ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5'],
  back: ['m15 18-6-6 6-6'],
  side: ['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M15 3v18'],
  spin: ['M21 12a9 9 0 1 1-6.22-8.56'],
  check: ['M20 6 9 17l-5-5'],
  x: ['M18 6 6 18M6 6l12 12'],
  down: ['m6 9 6 6 6-6'],
  send: ['M12 19V5', 'm5 12 7-7 7 7'],
  spark: ['M11 3.5 12.9 9 18.5 11l-5.6 2L11 18.5 9.1 13 3.5 11l5.6-2z', 'M18.5 3v4M16.5 5h4'],
  ok: [CIRCLE, 'm9 12 2 2 4-4'],
};
/** Each tool's card icon: a terminal, a window, a flag, a rewind, an eye. */
const TOOL_ICON: Record<string, string[]> = {
  bash: ['M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z', 'm7 10 3 2-3 2', 'M12 15h5'],
  desktop_manage: ['M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', 'M3 9h18', 'M6 6.5h.01M8.5 6.5h.01'],
  desktop_look: ['M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z'],
  checkpoint: ['M5 21V4', 'M5 4h11l-2 4 2 4H5'],
  restore_checkpoint: ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5', 'M12 7v5l3 2'],
};

const SVG = 'http://www.w3.org/2000/svg';
const REPO = 'https://github.com/h5box/h5box';
/** GitHub's mark, filled (the icons above are strokes). */
const GITHUB =
  'M12 .5C5.73.5.5 5.73.5 12c0 5.08 3.29 9.38 7.86 10.9.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.19 1.76 1.19 1.03 1.76 2.69 1.25 3.35.96.1-.74.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.42-2.69 5.39-5.25 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.73 18.27.5 12 .5z';
function icon(paths: string[], cls = ''): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  if (cls) svg.setAttribute('class', cls);
  for (const d of paths) {
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

/** An element, its class, and what goes in it. */
function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...kids);
  return e;
}

function button(cls: string, label: string, paths: string[] | null, onClick: () => void, text?: string): HTMLButtonElement {
  const b = h('button', cls);
  b.type = 'button';
  b.title = label;
  b.setAttribute('aria-label', label);
  if (paths) b.append(icon(paths));
  if (text) b.append(h('span', '', text));
  b.addEventListener('click', onClick);
  return b;
}

/** The first line of a command, as a card's subtitle. */
const firstLine = (s: string): string => {
  const line = s.split('\n', 1)[0];
  return s.includes('\n') ? `${line} …` : line;
};

export function mount(box: H5Box, options: { host: HTMLElement; screen: HTMLElement; record?: string | null }): void {
  const lang = /^zh/i.test(document.documentElement.lang) ? 'zh' : 'en';
  const T = WORDS[lang];
  const tr = (w: { zh: string; en: string }) => w[lang];
  const episode = options.record ? SCRIPTS.find((s) => s.id === options.record) : undefined;
  if (options.record && !episode) console.warn(`replay: no replay ${options.record}`);
  const record = !!episode;
  const root = options.host.attachShadow({ mode: 'open' });
  options.host.hidden = false;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLES);
  root.adoptedStyleSheets = [sheet];

  let open = sideOpen();
  /** Cards the visitor opened or folded (against their default, Call.show). */
  const toggled = new WeakSet<StepView>();
  /** Each entry's element, kept while it is shown: an entry is drawn again in place, never made anew. */
  const drawn = new Map<Entry, HTMLElement>();
  let follow = true;

  // While recording, the desktop is the replay's own folder: the files it makes are icons there, and a checkpoint covers it (the home
  // folder is in memory then, demo/desktop.ts).
  const player = new Player(box, lang, () => render(), { dir: record ? '/root/Desktop' : DIR });

  // The column.
  const side = h('aside', record ? 'side record' : 'side');
  side.setAttribute('aria-label', T.title);
  // Closed: the button, and the source at the foot.
  const repo = h('a', 'ib repo');
  repo.href = REPO;
  repo.target = '_blank';
  repo.rel = 'noopener';
  repo.title = T.repo;
  repo.setAttribute('aria-label', T.repo);
  repo.append(icon([GITHUB], 'fill'));
  const rail = h('div', 'rail', button('ib', T.open, ICON.side, () => setOpen(true)), repo);
  const closer = button('ib', T.close, ICON.side, () => setOpen(false));
  const head = h('header', '', h('span', 'mark', icon(ICON.spark)), h('div', 'hd', h('b', '', T.title)), closer);
  closer.hidden = record;
  const list = h('div', 'list', h('p', 'intro', T.intro));
  for (const s of SCRIPTS) {
    const card = button('card', `${tr(s.title)}`, null, () => start(s));
    card.append(h('span', 'ct', h('b', '', tr(s.title)), h('span', '', tr(s.summary))), icon(ICON.play, 'go'));
    list.append(card);
  }
  const msgs = h('div', 'msgs');
  msgs.setAttribute('aria-live', 'polite');
  const back = button('back', T.back, ICON.back, () => player.close(), T.back);
  back.hidden = record;
  const stage = h('div', 'stage', back, msgs);
  stage.addEventListener('scroll', () => (follow = stage.scrollHeight - stage.scrollTop - stage.clientHeight < 40), { passive: true });
  // The controls of a play (not while recording).
  const status = h('span', 'status');
  status.setAttribute('role', 'status');
  const primary = h('button', 'pri');
  primary.type = 'button';
  const stop = button('ib', T.stop, ICON.stop, () => player.stop());
  const speed = h('button', 'spd');
  speed.type = 'button';
  speed.title = T.speed;
  speed.addEventListener('click', () => {
    player.speed = player.speed === 1 ? 2 : 1;
    render();
  });
  const bar = h('div', 'bar', status, h('div', 'ctl', speed, stop, primary));
  // The message box: what the person types shows here before it is sent.
  const draft = h('span', 'draft');
  const sendBtn = h('span', 'send', icon(ICON.send));
  sendBtn.setAttribute('aria-hidden', 'true');
  // That this is a replay is said once, quietly, under the message box.
  const composer = h('div', 'composer', h('div', 'input', draft, sendBtn), h('p', 'note', T.sub));
  const col = h('section', 'col', head, list, stage, bar, composer);
  side.append(rail, col);
  const zoom = h('div', 'zoom');
  zoom.hidden = true;
  zoom.addEventListener('click', () => (zoom.hidden = true));
  root.append(side, zoom);

  if (!record) {
    // The visitor pressing on the desktop or typing to it takes it: the play waits (moving the pointer over it does not).
    for (const type of ['pointerdown', 'keydown'] as const) options.screen.addEventListener(type, () => player.takeover(), { capture: true });
  }
  addEventListener('resize', () => setOpen(open, false));

  function setOpen(yes: boolean, keep = true): void {
    open = yes;
    if (keep) {
      try {
        localStorage.setItem(SIDE_KEY, yes ? 'open' : 'closed');
      } catch {
        // Not kept: open as it is for this page.
      }
    }
    reserve(open);
    side.classList.toggle('open', open);
    side.classList.toggle('over', open && !roomy());
    options.host.style.setProperty('width', `${open ? (roomy() ? sideWidth() : Math.min(sideWidth(), innerWidth)) : RAIL_W}px`);
  }

  function start(s: Script): void {
    follow = true;
    void player.play(s);
  }

  primary.addEventListener('click', () => {
    const st = player.state;
    if (st === 'playing') player.pause();
    else if (st === 'paused' || st === 'taken') player.go();
    else if (player.script) start(player.script);
  });

  function render(): void {
    const playing = !!player.script;
    list.hidden = playing;
    stage.hidden = !playing;
    bar.hidden = !playing || record;
    // Entries gone (a new play, or back to the list) go with their elements.
    const live = new Set(player.entries);
    for (const [e, el] of drawn) if (!live.has(e)) (el.remove(), drawn.delete(e));
    for (const e of player.entries) {
      let el = drawn.get(e);
      if (!el) {
        el = h('div');
        drawn.set(e, el);
        msgs.append(el);
      }
      draw(e, el);
    }
    draft.textContent = player.draft || T.placeholder;
    draft.classList.toggle('empty', !player.draft);
    sendBtn.classList.toggle('on', !!player.draft);
    const st = player.state;
    status.textContent = st === 'idle' ? '' : T[st];
    status.className = `status ${st}`;
    stop.hidden = !(st === 'playing' || st === 'paused' || st === 'taken');
    const [label, paths] = st === 'playing' ? [T.pause, ICON.pause] : st === 'paused' || st === 'taken' ? [T.go, ICON.play] : [T.again, ICON.again];
    primary.replaceChildren(icon(paths), h('span', '', label));
    primary.title = label;
    speed.textContent = `${player.speed}×`;
    if (follow) stage.scrollTop = stage.scrollHeight;
    if (record) recorded(st);
  }

  function draw(e: Entry, el: HTMLElement): void {
    if (e.kind === 'user') {
      if (!el.firstChild) (el.className = 'user'), el.append(h('div', 'bubble', e.text));
      return;
    }
    if (e.kind === 'ai') {
      el.className = 'ai';
      el.textContent = e.text.slice(0, e.shown);
      el.classList.toggle('typing', e.shown < e.text.length);
      return;
    }
    const s = e.step;
    const isOpen = (s.show && s.state !== 'running') !== toggled.has(s);
    el.className = `tool ${s.state}${isOpen ? ' open' : ''}`;
    const state =
      s.state === 'running'
        ? h('span', 'ts', icon(ICON.spin, 'spin'), T.running)
        : s.state === 'done'
          ? h('span', 'ts', icon(ICON.check), T.seconds(s.ms ?? 0))
          : h('span', 'ts', icon(ICON.x), s.state === 'failed' ? T.stepFailed : T.stepStopped);
    const th = h('button', 'th', h('span', 'ti', icon(TOOL_ICON[s.tool] ?? TOOL_ICON.bash)), h('span', 'tt', h('b', '', s.title), h('small', '', `${s.tool} · ${firstLine(s.command)}`)), state, icon(ICON.down, 'chev'));
    th.type = 'button';
    th.setAttribute('aria-expanded', String(isOpen));
    th.addEventListener('click', () => {
      if (toggled.has(s)) toggled.delete(s);
      else toggled.add(s);
      render();
    });
    const kids: Node[] = [th];
    if (isOpen) {
      const body = h('div', 'tb');
      // While recording, a card opened for its output shows that alone: the command is on its line.
      if (!(record && s.show)) body.append(h('pre', 'cmd', s.command));
      if (s.output) body.append(h('pre', 'out', s.output.trimEnd()));
      kids.push(body);
    }
    if (s.shot) {
      const shot = s.shot;
      const b = h('button', 'shot');
      b.type = 'button';
      b.setAttribute('aria-label', T.shot);
      const img = h('img');
      img.src = shot;
      img.alt = '';
      b.append(img);
      b.addEventListener('click', () => {
        const big = h('img');
        big.src = shot;
        big.alt = T.shot;
        zoom.replaceChildren(big);
        zoom.hidden = false;
      });
      kids.push(b);
    }
    el.replaceChildren(...kids);
  }

  // Recording: the curtain (warming, ready, the title card, the end card) over the whole page.
  const curtain = h('div', 'curtain');
  let phase = '';
  function phaseTo(p: 'warming' | 'ready' | 'title' | 'playing' | 'end' | 'failed'): void {
    phase = p;
    document.documentElement.dataset.replay = p;
  }
  function recorded(st: Player['state']): void {
    if (phase !== 'playing') return;
    document.documentElement.dataset.replayDone = String(player.entries.filter((e) => e.kind === 'step' && e.step.state === 'done').length);
    if (st === 'failed') phaseTo('failed');
    if (st === 'done') {
      phaseTo('end');
      setTimeout(() => {
        curtain.replaceChildren(endCard());
        curtain.className = 'curtain end shown';
      }, LINGER_MS);
    }
  }
  function endCard(): HTMLElement {
    const mark = h('img', 'wordmark');
    mark.src = new URL('icons/wordmark.svg', document.baseURI).href;
    mark.alt = 'h5box';
    return h('div', 'card-in', mark, h('p', 'line', T.tagline), h('p', 'site', SITE));
  }
  if (episode) {
    root.append(curtain);
    curtain.className = 'curtain shown';
    curtain.append(h('div', 'card-in', h('p', 'wait', icon(ICON.spin, 'spin'), T.warming)));
    phaseTo('warming');
    void (async () => {
      try {
        await desk(episode);
        await player.warm(episode);
      } catch (err) {
        console.warn('replay:', err);
        phaseTo('failed');
        return;
      }
      const go = button('ready', T.ready, ICON.play, () => void begin(), T.ready);
      curtain.replaceChildren(h('div', 'card-in', go, h('p', 'hint', T.readyHint)));
      phaseTo('ready');
    })();
  }
  /** The desktop holds the replay's programs alone. */
  async function desk(s: Script): Promise<void> {
    const keep = s.apps.map((a) => `! -name '${a}'`).join(' ');
    await box.exec(`find /root/Desktop -mindepth 1 -maxdepth 1 -name '*.desktop' ${keep} -exec rm -f {} +`);
  }
  async function begin(): Promise<void> {
    if (!episode) return;
    curtain.replaceChildren(h('div', 'card-in', h('h1', '', tr(episode.title))));
    curtain.className = 'curtain title shown';
    phaseTo('title');
    await new Promise((r) => setTimeout(r, TITLE_MS));
    curtain.classList.remove('shown');
    phaseTo('playing');
    start(episode);
  }

  setOpen(open, false);
  render();
}

const STYLES = `
:host {
  --mono: ui-monospace, 'JetBrains Mono', 'SF Mono', Menlo, Consolas, 'Noto Sans SC', monospace;
  color-scheme: dark;
  --bg: linear-gradient(180deg, #11163a 0%, #151240 55%, #1b1245 100%);
  --ink: #eceefd;
  --fg2: #a9aed6;
  --fg3: #7c82ad;
  --line: rgb(255 255 255 / 0.09);
  --surf: rgb(255 255 255 / 0.05);
  --surf2: rgb(255 255 255 / 0.09);
  --accent: #8e9cff;
  --violet: #b197fc;
  --user: linear-gradient(135deg, #4c5fd7 0%, #7048e8 100%);
  --red: #ff8a7a;
  --ok: #63d5a6;
  --warn: #f2c063;
  --body: 14.5px;
  --small: 12.5px;
  --code: 12px;
  font: var(--body)/1.6 -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans SC', 'Segoe UI', sans-serif;
  color: var(--ink);
}
.record { --body: 17px; --small: 16px; --code: 16px; }
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
svg { width: 18px; height: 18px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
@keyframes spin { to { transform: rotate(360deg); } }
.spin { animation: spin 0.9s linear infinite; }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-thumb { border: 2px solid transparent; border-radius: 10px; background: rgb(255 255 255 / 0.18) padding-box; }
::-webkit-scrollbar-track { background: transparent; }
button { font: inherit; color: inherit; }
.ib { width: 34px; height: 34px; display: grid; place-items: center; padding: 0; border: 0; border-radius: 9px; background: none; color: var(--fg2); cursor: pointer; }
.ib:hover { background: var(--surf2); color: var(--ink); }

.side { position: absolute; inset: 0; display: flex; background: var(--bg); box-shadow: inset 1px 0 0 var(--line); }
.rail { width: 100%; display: flex; flex-direction: column; align-items: center; padding: 6px 0 10px; }
.repo { margin-top: auto; text-decoration: none; }
svg.fill { fill: currentColor; stroke: none; }
.col { flex: 1; min-width: 0; display: none; flex-direction: column; }
.side.open .rail { display: none; }
.side.open .col { display: flex; }
.side.over { box-shadow: 0 0 0 1px var(--line), -12px 0 40px rgb(0 0 0 / 0.5); }

header { display: flex; align-items: center; gap: 12px; padding: 14px 12px 14px 18px; border-bottom: 1px solid var(--line); }
.mark { width: 34px; height: 34px; flex: none; display: grid; place-items: center; border-radius: 10px; background: var(--user); color: #fff; box-shadow: 0 4px 14px rgb(112 72 232 / 0.35); }
.mark svg { width: 18px; height: 18px; stroke-width: 2; }
.record .mark { width: 40px; height: 40px; }
.hd { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.35; }
.hd b { font-size: calc(var(--body) + 1px); font-weight: 600; }
.composer .note { margin: 6px 4px 0; font-size: 11.5px; line-height: 1.4; color: var(--fg3); opacity: 0.75; text-align: center; }
.record .composer .note { font-size: 13px; }

.list { flex: 1; overflow: auto; padding: 16px 14px 18px; display: flex; flex-direction: column; gap: 10px; }
.intro { margin: 0 4px 6px; font-size: var(--small); color: var(--fg2); }
.card { display: flex; align-items: center; gap: 12px; width: 100%; padding: 13px 14px; border: 1px solid var(--line); border-radius: 14px; background: var(--surf); text-align: left; cursor: pointer; transition: background 0.15s, border-color 0.15s; }
.card:hover { background: var(--surf2); border-color: rgb(142 156 255 / 0.35); }
.card .ct { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.card b { font-weight: 500; }
.card .ct span { font-size: var(--small); color: var(--fg3); }
.card .go { color: var(--accent); }

.stage { flex: 1; overflow: auto; padding: 12px 16px 16px; scroll-behavior: smooth; }
.back { display: inline-flex; align-items: center; gap: 2px; margin: 0 0 10px -6px; padding: 4px 8px 4px 2px; border: 0; border-radius: 8px; background: none; color: var(--fg3); font-size: var(--small); cursor: pointer; }
.back:hover { background: var(--surf2); color: var(--ink); }
.back svg { width: 16px; height: 16px; }
.msgs { display: flex; flex-direction: column; gap: 12px; }
.msgs > div { animation: rise 0.28s ease-out both; }
@keyframes rise { from { opacity: 0; transform: translateY(6px); } }
.user { display: flex; justify-content: flex-end; }
.bubble { max-width: 86%; padding: 9px 14px; border-radius: 16px 16px 4px 16px; background: var(--user); color: #fff; white-space: pre-wrap; box-shadow: 0 6px 18px rgb(76 95 215 / 0.25); }
.ai { white-space: pre-wrap; }
.ai.typing::after { content: ''; display: inline-block; width: 2px; height: 1.05em; margin-left: 2px; vertical-align: -0.15em; background: var(--accent); animation: blink 1s steps(1) infinite; }
@keyframes blink { 50% { opacity: 0; } }

.tool { border: 1px solid var(--line); border-radius: 12px; background: var(--surf); overflow: hidden; transition: border-color 0.2s; }
.tool.running { border-color: rgb(142 156 255 / 0.45); }
.tool.failed { border-color: rgb(255 138 122 / 0.5); }
.th { display: flex; align-items: center; gap: 10px; width: 100%; padding: 9px 12px; border: 0; background: none; text-align: left; cursor: pointer; }
.ti { width: 30px; height: 30px; flex: none; display: grid; place-items: center; border-radius: 8px; background: rgb(142 156 255 / 0.12); color: var(--accent); }
.ti svg { width: 17px; height: 17px; }
.tt { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.35; }
.tt b { font-weight: 500; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.tt small { font: calc(var(--code) - 1px)/1.4 var(--mono); color: var(--fg3); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ts { flex: none; display: inline-flex; align-items: center; gap: 5px; font-size: var(--small); color: var(--fg3); white-space: nowrap; font-variant-numeric: tabular-nums; }
.ts svg { width: 15px; height: 15px; }
.running .ts { color: var(--accent); }
.done .ts svg { color: var(--ok); stroke-width: 2.2; }
.failed .ts { color: var(--red); }
.chev { width: 15px; height: 15px; color: var(--fg3); transition: transform 0.2s; }
.tool.open .chev { transform: rotate(180deg); }
.tb { padding: 0 12px 10px; display: flex; flex-direction: column; gap: 6px; }
.tb pre { margin: 0; padding: 8px 10px; border-radius: 8px; background: rgb(6 8 28 / 0.55); font: var(--code)/1.5 var(--mono); white-space: pre-wrap; word-break: break-word; }
.tb .cmd { color: var(--violet); max-height: 200px; overflow: auto; }
.tb .out { color: #d7dbf7; max-height: 260px; overflow: auto; }
.shot { display: block; width: 132px; height: 82px; margin: 0 12px 10px; padding: 0; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; background: var(--surf); cursor: zoom-in; }
.shot img { display: block; width: 100%; height: 100%; object-fit: cover; }

.bar { display: flex; align-items: center; gap: 8px; padding: 8px 12px 4px 18px; }
.status { flex: 1; min-width: 0; font-size: var(--small); color: var(--fg2); }
.status.taken { color: var(--warn); }
.status.failed { color: var(--red); }
.ctl { display: flex; align-items: center; gap: 4px; }
.spd { height: 30px; min-width: 38px; padding: 0 8px; border: 1px solid var(--line); border-radius: 9px; background: none; color: var(--fg2); font-size: 12.5px; cursor: pointer; }
.spd:hover { color: var(--ink); background: var(--surf2); }
.pri { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 12px 0 10px; border: 0; border-radius: 9px; background: var(--user); color: #fff; font-size: 13px; font-weight: 500; cursor: pointer; white-space: nowrap; }
.pri svg { width: 15px; height: 15px; }

.composer { padding: 10px 14px 14px; }
.input { display: flex; align-items: flex-end; gap: 10px; min-height: 48px; padding: 11px 10px 11px 16px; border: 1px solid var(--line); border-radius: 16px; background: rgb(255 255 255 / 0.04); }
.draft { flex: 1; min-width: 0; white-space: pre-wrap; }
.draft.empty { color: var(--fg3); }
.draft:not(.empty)::after { content: ''; display: inline-block; width: 2px; height: 1.05em; margin-left: 1px; vertical-align: -0.15em; background: var(--ink); animation: blink 1s steps(1) infinite; }
.send { width: 30px; height: 30px; flex: none; display: grid; place-items: center; border-radius: 50%; background: var(--surf2); color: var(--fg3); transition: background 0.2s, color 0.2s; }
.send.on { background: var(--user); color: #fff; }
.send svg { width: 16px; height: 16px; stroke-width: 2.2; }

.zoom { position: fixed; inset: 0; z-index: 10; display: grid; place-items: center; padding: 32px; background: rgb(0 0 0 / 0.6); cursor: zoom-out; }
.zoom img { max-width: 100%; max-height: 100%; border-radius: 8px; box-shadow: 0 18px 48px rgb(0 0 0 / 0.5); }

.curtain { position: fixed; inset: 0; z-index: 20; display: grid; place-items: center; text-align: center; color: #fff; opacity: 0; visibility: hidden; transition: opacity 0.6s ease, visibility 0s linear 0.6s;
  background: radial-gradient(60% 70% at 25% 20%, rgb(52 84 232 / 0.55), transparent 70%), radial-gradient(55% 65% at 80% 85%, rgb(124 72 232 / 0.55), transparent 70%), #0a1024; }
.curtain.shown { opacity: 1; visibility: visible; transition: opacity 0.6s ease; }
.card-in { display: flex; flex-direction: column; align-items: center; gap: 18px; padding: 24px; }
.curtain .wait { display: inline-flex; align-items: center; gap: 10px; margin: 0; font-size: 18px; color: #c9cdf2; }
.curtain .ready { display: inline-flex; align-items: center; gap: 12px; padding: 16px 34px 16px 28px; border: 0; border-radius: 999px; background: var(--user); color: #fff; font-size: 26px; font-weight: 600; cursor: pointer; box-shadow: 0 12px 40px rgb(112 72 232 / 0.45); }
.curtain .ready svg { width: 26px; height: 26px; fill: currentColor; }
.curtain .hint { margin: 0; font-size: 16px; color: #9aa1d4; }
.curtain h1 { margin: 0; font-size: 64px; font-weight: 700; letter-spacing: 0.01em; }
.curtain.title .card-in, .curtain.end .card-in { animation: rise 0.7s ease-out both; }
.curtain .wordmark { width: 300px; height: auto; }
.curtain .line { margin: 8px 0 0; font-size: 40px; font-weight: 600; max-width: 1400px; }
.curtain .site { margin: 0; font-size: 30px; color: var(--violet); letter-spacing: 0.03em; }

@media (prefers-reduced-motion: reduce) {
  .spin, .ai.typing::after, .draft::after { animation: none; }
  .msgs > div, .curtain .card-in { animation: none; }
  .chev { transition: none; }
}
`;
