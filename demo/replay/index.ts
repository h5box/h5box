// The replay column on the right of the desktop page (demo/index.html): a list of hand-written replays (scripts.ts) and the one playing,
// drawn as an AI chat is (what was asked, what the AI says, its steps folded into lines that open to the command and what came back).
// No model, no keys: the steps are h5box/agent's tools run in this page's box (player.ts). Its look: black, white and grey, thin lines,
// light or dark as the system is. Loaded by computer.js once the desktop is up (replay.js); the room for it is kept before (layout.ts).
// Only the public API: box.display, box.exec, box.writeFile and h5box/agent. That it is a replay is said once, quietly, at its foot.
//
// ?record=<id>: set up to record that replay as a video (1920×1080): the column wider with text of 16 px and more, the steps that
// show their output opened; the desktop holding the replay's programs alone. The box is warmed up behind a curtain that then says it
// is ready and waits for a click; a title card, the play, an end card. <html data-replay> says where it is (warming, ready, title,
// playing, end, failed) for whoever records it (scripts/record-replay.mjs), data-replay-done how many tool calls have come back.
// &agent: warmed up, it waits (data-replay=agent) for a model's run to be recorded (scripts/record-agent.mjs, window.h5boxAgent).
import type { H5Box } from '../../src/index.ts';
import { RAIL_W, SIDE_KEY, reserve, roomy, sideOpen, sideWidth } from './layout.ts';
import { Player, type Entry, type StepView } from './player.ts';
import { DIR, SCRIPTS, stepsOf, type Script } from './scripts.ts';

const WORDS = {
  zh: {
    title: 'AI 助手',
    note: '回放 · 没接模型，每一步都在你的浏览器里真跑',
    open: '打开回放栏',
    close: '收起回放栏',
    intro: '写好的几段 AI 操作：命令、文件、桌面上的程序都是这台电脑里真的。放的时候随时可以动桌面，回放会停下来等你。',
    noGl: '这个浏览器放不了这一段：“表格”“演示”要在后台线程里用 WebGL 2 画，这里没有。换新版的 Chrome、Edge 或 Firefox 试试。',
    back: '全部回放',
    play: '播放',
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
    steps: (n: number) => `做了 ${n} 步`,
    shot: '桌面截图',
    untitled: '执行命令',
    repo: '源码在 GitHub：h5box/h5box',
    warming: '正在准备…',
    ready: '就绪',
    readyHint: '点一下开始',
    tagline: '浏览器标签页里的 Linux 电脑',
  },
  en: {
    title: 'AI assistant',
    note: 'A replay · no model; every step runs for real in your browser',
    open: 'Open the replays',
    close: 'Close the replays',
    intro: 'A few AI sessions, written out: the commands, the files and the programs on the desktop are this computer’s own. Use the desktop any time while one plays: it waits for you.',
    noGl: 'This browser cannot play this one: Spreadsheets and Presentations draw with WebGL 2 in a worker, which it lacks. Try a recent Chrome, Edge or Firefox.',
    back: 'All replays',
    play: 'Play',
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
    steps: (n: number) => `${n} steps`,
    shot: 'Desktop screenshot',
    untitled: 'Run a command',
    repo: 'The source on GitHub: h5box/h5box',
    warming: 'Getting ready…',
    ready: 'Ready',
    readyHint: 'Click to start',
    tagline: 'A Linux computer in a browser tab',
  },
};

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
  ok: [CIRCLE, 'm9 12 2 2 4-4'],
  bad: [CIRCLE, 'm15 9-6 6M9 9l6 6'],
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

/** Whether a worker of this browser has WebGL 2 (OffscreenCanvas), which the office programs draw with (docs/gui.md); asked once. */
let gl: Promise<boolean> | null = null;
function workerGl(): Promise<boolean> {
  return (gl ??= new Promise((resolve) => {
    const src = URL.createObjectURL(new Blob(["postMessage(typeof OffscreenCanvas === 'function' && !!new OffscreenCanvas(1, 1).getContext('webgl2'))"], { type: 'text/javascript' }));
    const w = new Worker(src);
    const done = (yes: boolean): void => {
      w.terminate();
      URL.revokeObjectURL(src);
      resolve(yes);
    };
    w.onmessage = (e) => done(e.data === true);
    w.onerror = () => done(false);
  }));
}

/** Where the site is, on the end card. */
const SITE = 'h5box.dev';
/** How long the title card stays (ms), and the finished play before the end card. */
const TITLE_MS = 2200;
const LINGER_MS = 1500;

export function mount(box: H5Box, options: { host: HTMLElement; screen: HTMLElement; record?: string | null }): void {
  const lang = /^zh/i.test(document.documentElement.lang) ? 'zh' : 'en';
  const T = WORDS[lang];
  const tr = (w: { zh: string; en: string }) => w[lang];
  const root = options.host.attachShadow({ mode: 'open' });
  options.host.hidden = false;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLES);
  root.adoptedStyleSheets = [sheet];

  let open = sideOpen();
  /** Groups of steps the visitor folded, and steps they opened. */
  const folded = new WeakSet<object>();
  const detailed = new WeakSet<StepView>();
  /** Each entry's element, kept while it is shown: an entry is drawn again in place, never made anew. */
  const drawn = new Map<Entry, HTMLElement>();
  let follow = true;

  const episode = options.record ? SCRIPTS.find((s) => s.id === options.record) : undefined;
  if (options.record && !episode) console.warn(`replay: no replay ${options.record}`);
  const record = !!episode;
  // While recording, the desktop is the replay's folder: the files it makes are icons there, and a checkpoint covers it (the home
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
  closer.hidden = record;
  const head = h('header', '', h('div', 'hd', h('b', '', T.title)), closer);
  const list = h('div', 'list', h('p', 'intro', T.intro));
  for (const s of SCRIPTS) {
    if (!stepsOf(s, lang).length) continue;
    const card = button('card', `${T.play}: ${tr(s.title)}`, null, () => start(s));
    card.append(h('span', 'ct', h('b', '', tr(s.title)), h('span', '', tr(s.summary))), icon(ICON.play, 'go'));
    list.append(card);
    // Where its programs cannot draw, the replay is not offered: it says why rather than play into a failure.
    if (s.gl && !record)
      void workerGl().then((yes) => {
        if (yes) return;
        card.disabled = true;
        card.classList.add('off');
        card.querySelector('.ct')!.append(h('span', 'why', T.noGl));
      });
  }
  const msgs = h('div', 'msgs');
  msgs.setAttribute('aria-live', 'polite');
  const back = button('back', T.back, ICON.back, () => player.close(), T.back);
  back.hidden = record;
  const stage = h('div', 'stage', back, msgs);
  stage.addEventListener('scroll', () => (follow = stage.scrollHeight - stage.scrollTop - stage.clientHeight < 40), { passive: true });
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
  const foot = h('footer', '', status, h('div', 'ctl', speed, stop, primary));
  // The data a replay works on: where it is from, on what terms.
  const credit = h('p', 'note credit');
  const col = h('section', 'col', head, list, stage, foot, credit, h('p', 'note', T.note));
  side.append(rail, col);
  const zoom = h('div', 'zoom');
  zoom.hidden = true;
  zoom.addEventListener('click', () => (zoom.hidden = true));
  root.append(side, zoom);

  // The visitor pressing on the desktop or typing to it takes it: the play waits (moving the pointer over it does not).
  if (!record) for (const type of ['pointerdown', 'keydown'] as const) options.screen.addEventListener(type, () => player.takeover(), { capture: true });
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
    foot.hidden = !playing || record;
    const c = player.script?.credit;
    credit.replaceChildren(...(c ? [tr(c.from), Object.assign(h('a', '', c.license), { href: c.url, target: '_blank', rel: 'noopener' })] : []));
    credit.hidden = !c;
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
    el.className = 'steps';
    const group = e.steps;
    const running = group.find((s) => s.state === 'running');
    const last = group[group.length - 1];
    const isOpen = !folded.has(group);
    const done = !running && group.length > 1;
    // Ended: how many steps the group took (the last one's title would read as if it alone took them all).
    const name = running ? `${running.title}…` : done ? T.steps(group.length) : last.title;
    const headBtn = h('button', 'steps-h');
    headBtn.type = 'button';
    headBtn.setAttribute('aria-expanded', String(isOpen));
    headBtn.append(running ? icon(ICON.spin, 'spin') : last.state === 'done' ? icon(ICON.ok, 'ok') : icon(ICON.bad, 'bad'), h('span', 'nm', name));
    headBtn.append(icon(ICON.down, 'chev'));
    headBtn.addEventListener('click', () => {
      if (folded.has(group)) folded.delete(group);
      else folded.add(group);
      render();
    });
    el.classList.toggle('open', isOpen);
    const kids: Node[] = [headBtn];
    if (isOpen) kids.push(h('ol', 'steps-l', ...group.map(step)));
    el.replaceChildren(...kids);
  }

  function step(s: StepView): HTMLLIElement {
    const mark = s.state === 'running' ? icon(ICON.spin, 'spin') : s.state === 'done' ? icon(ICON.check) : icon(ICON.x);
    // A step that shows its output opens on it once done; the visitor's click turns it the other way.
    const isOpen = (s.show && s.state !== 'running') !== detailed.has(s);
    const title = h('button', 'st', h('b', '', s.title || T.untitled), icon(ICON.down));
    title.type = 'button';
    title.setAttribute('aria-expanded', String(isOpen));
    title.addEventListener('click', () => {
      if (detailed.has(s)) detailed.delete(s);
      else detailed.add(s);
      render();
    });
    const body = h('div', '', title);
    if (isOpen) {
      // While recording, a step opened for its output shows that alone: its command is a click away.
      if (!(record && s.show && !detailed.has(s))) body.append(h('code', '', s.command));
      if (s.output) body.append(h('pre', 'out', s.output.trimEnd()));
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
      body.append(b);
    }
    return h('li', s.state, mark, body);
  }

  // Recording: the curtain (warming, ready, the title card, the end card) over the whole page.
  const curtain = h('div', 'curtain');
  let phase = '';
  function phaseTo(p: 'warming' | 'agent' | 'ready' | 'title' | 'playing' | 'end' | 'failed'): void {
    phase = p;
    document.documentElement.dataset.replay = p;
  }
  function recorded(st: Player['state']): void {
    if (phase !== 'playing') return;
    let done = 0;
    for (const e of player.entries) if (e.kind === 'steps') done += e.steps.filter((s) => s.state === 'done').length;
    document.documentElement.dataset.replayDone = String(done);
    if (st === 'failed') phaseTo('failed');
    if (st === 'done') {
      phaseTo('end');
      setTimeout(() => {
        const mark = h('img', 'wordmark');
        mark.src = new URL('icons/wordmark.svg', document.baseURI).href;
        mark.alt = 'h5box';
        curtain.replaceChildren(h('div', 'card-in', mark, h('p', 'line', T.tagline), h('p', 'site', SITE)));
        curtain.className = 'curtain end shown';
      }, LINGER_MS);
    }
  }
  /** The desktop holds the replay's programs alone. */
  async function desk(s: Script): Promise<void> {
    const keep = s.apps.map((a) => `! -name '${a}'`).join(' ');
    await box.exec(`find /root/Desktop -mindepth 1 -maxdepth 1 -name '*.desktop' ${keep} -exec rm -f {} +`);
  }
  async function begin(s: Script): Promise<void> {
    curtain.replaceChildren(h('div', 'card-in', h('h1', '', tr(s.title))));
    curtain.className = 'curtain title shown';
    phaseTo('title');
    await new Promise((r) => setTimeout(r, TITLE_MS));
    curtain.classList.remove('shown');
    phaseTo('playing');
    start(s);
  }
  if (episode) {
    // For whoever records it: what each step gave back (an e2e step compares a play with the model's run).
    Object.assign(window, { h5boxReplay: player });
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
      // A model's run to record (scripts/record-agent.mjs): no curtain; the recorder drives it.
      if (new URLSearchParams(location.search).has('agent')) {
        Object.assign(window, { h5boxAgent: () => player.live(episode) });
        curtain.remove();
        phaseTo('agent');
        return;
      }
      const go = button('ready', T.ready, ICON.play, () => void begin(episode), T.ready);
      curtain.replaceChildren(h('div', 'card-in', go, h('p', 'hint', T.readyHint)));
      phaseTo('ready');
    })();
  }

  setOpen(open, false);
  render();
}

const STYLES = `
:host {
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color-scheme: dark;
  --bg: #1c1c1e;
  --ink: #ececea;
  --on-ink: #161616;
  --fg2: #a6a7a2;
  --fg3: #76776f;
  --line: #323235;
  --surf: #2a2a2d;
  --ring: rgb(255 255 255 / 0.1);
  --drop: rgb(0 0 0 / 0.5);
  --scroll: rgb(255 255 255 / 0.22);
  --red: #f2765f;
  --ok: #3dbb7f;
  --warn: #e2a54d;
  font: 14px/1.6 -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans SC', 'Segoe UI', sans-serif;
  color: var(--ink);
}
@media (prefers-color-scheme: light) {
  :host {
    color-scheme: light;
    --bg: #fff;
    --ink: #141414;
    --on-ink: #fff;
    --fg2: #60615d;
    --fg3: #9a9b97;
    --line: #e8e8e5;
    --surf: #f4f4f3;
    --ring: rgb(0 0 0 / 0.07);
    --drop: rgb(0 0 0 / 0.14);
    --scroll: rgb(0 0 0 / 0.18);
    --red: #d1432b;
    --ok: #17905a;
    --warn: #995800;
  }
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
svg { width: 18px; height: 18px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
@keyframes spin { to { transform: rotate(360deg); } }
.spin { animation: spin 0.9s linear infinite; }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-thumb { border: 2px solid transparent; border-radius: 10px; background: var(--scroll) padding-box; }
::-webkit-scrollbar-track { background: transparent; }
button { font: inherit; color: inherit; }
.ib { width: 34px; height: 34px; display: grid; place-items: center; padding: 0; border: 0; border-radius: 9px; background: none; color: var(--fg2); cursor: pointer; }
.ib:hover { background: var(--surf); color: var(--ink); }

.side { position: absolute; inset: 0; display: flex; background: var(--bg); box-shadow: -1px 0 0 var(--line); }
.rail { width: 100%; display: flex; flex-direction: column; align-items: center; padding: 6px 0 10px; }
.repo { margin-top: auto; text-decoration: none; }
svg.fill { fill: currentColor; stroke: none; }
.col { flex: 1; min-width: 0; display: none; flex-direction: column; }
.side.open .rail { display: none; }
.side.open .col { display: flex; }
.side.over { box-shadow: 0 0 0 1px var(--ring), -12px 0 40px var(--drop); }

header { display: flex; align-items: center; gap: 8px; padding: 12px 10px 12px 18px; border-bottom: 1px solid var(--line); }
.hd { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.hd b { font-size: 15px; font-weight: 600; }
.hd span { font-size: 12px; color: var(--fg3); }

.list { flex: 1; overflow: auto; padding: 14px 14px 18px; display: flex; flex-direction: column; gap: 10px; }
.intro { margin: 0 4px 4px; font-size: 13px; color: var(--fg2); }
.card { display: flex; align-items: center; gap: 12px; width: 100%; padding: 12px 14px; border: 1px solid var(--line); border-radius: 12px; background: none; text-align: left; cursor: pointer; }
.card:hover { background: var(--surf); }
.card .ct { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.card b { font-weight: 500; }
.card .ct span { font-size: 12.5px; color: var(--fg3); }
.card .go { color: var(--fg2); }
.card.off { cursor: default; }
.card.off:hover { background: none; }
.card.off b, .card.off .go { opacity: 0.5; }
.card .ct .why { margin-top: 4px; color: var(--warn); }

.stage { flex: 1; overflow: auto; padding: 8px 16px 16px; }
.back { display: inline-flex; align-items: center; gap: 2px; margin: 0 0 8px -6px; padding: 4px 8px 4px 2px; border: 0; border-radius: 8px; background: none; color: var(--fg3); font-size: 12.5px; cursor: pointer; }
.back:hover { background: var(--surf); color: var(--ink); }
.back svg { width: 16px; height: 16px; }
.msgs { display: flex; flex-direction: column; gap: 14px; }
.user { display: flex; justify-content: flex-end; }
.bubble { max-width: 85%; padding: 8px 12px; border-radius: 14px 14px 4px 14px; background: var(--surf); white-space: pre-wrap; }
.ai { white-space: pre-wrap; }
.ai.typing::after { content: ''; display: inline-block; width: 7px; height: 1em; margin-left: 2px; vertical-align: -2px; background: var(--fg3); animation: blink 1s steps(1) infinite; }
@keyframes blink { 50% { opacity: 0; } }

.steps { align-self: flex-start; max-width: 100%; font-size: 12.5px; line-height: 1.55; }
.steps-h { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; border: 0; padding: 2px 0; background: none; color: var(--fg3); text-align: left; cursor: pointer; }
.steps-h svg { width: 15px; height: 15px; }
.steps-h .nm { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.steps-h .ok { color: var(--ok); }
.steps-h .bad { color: var(--red); }
.steps-h .chev { transition: transform 0.2s; }
.steps.open .chev { transform: rotate(180deg); }
.steps-l { list-style: none; margin: 8px 0 0 7px; padding: 2px 0 2px 14px; border-left: 2px solid var(--line); display: flex; flex-direction: column; gap: 9px; color: var(--fg2); }
.steps-l li { display: flex; gap: 8px; min-width: 0; }
.steps-l li > div { min-width: 0; flex: 1; }
.steps-l li > svg { width: 14px; height: 14px; margin-top: 2px; color: var(--ok); }
.steps-l li.running > svg, .steps-l li.stopped > svg { color: var(--fg3); }
.steps-l li.failed > svg { color: var(--red); }
.steps-l b { font-weight: 500; color: var(--ink); margin-right: 6px; }
.st { display: inline-flex; align-items: center; max-width: 100%; border: 0; padding: 0; background: none; text-align: left; cursor: pointer; }
.st svg { width: 13px; height: 13px; color: var(--fg3); transition: transform 0.2s; }
.st[aria-expanded='true'] svg { transform: rotate(180deg); }
.steps-l code, .steps-l .out { display: block; margin: 4px 0 0; font: 11.5px/1.5 var(--mono); background: var(--surf); padding: 4px 8px; border-radius: 6px; word-break: break-all; white-space: pre-wrap; }
.steps-l .out { max-height: 240px; overflow: auto; color: var(--fg2); }
.shot { display: block; width: 132px; height: 82px; margin-top: 6px; padding: 0; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; background: var(--surf); cursor: zoom-in; }
.shot img { display: block; width: 100%; height: 100%; object-fit: cover; }

footer { display: flex; align-items: center; gap: 8px; padding: 10px 12px 10px 18px; border-top: 1px solid var(--line); }
.status { flex: 1; min-width: 0; font-size: 12.5px; color: var(--fg2); }
.status.taken { color: var(--warn); }
.status.failed { color: var(--red); }
.ctl { display: flex; align-items: center; gap: 4px; }
.spd { height: 30px; min-width: 38px; padding: 0 8px; border: 1px solid var(--line); border-radius: 9px; background: none; color: var(--fg2); font-size: 12.5px; cursor: pointer; }
.spd:hover { color: var(--ink); background: var(--surf); }
.pri { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 12px 0 10px; border: 1px solid var(--ink); border-radius: 9px; background: var(--ink); color: var(--on-ink); font-size: 13px; font-weight: 500; cursor: pointer; white-space: nowrap; }
.pri svg { width: 15px; height: 15px; }

.zoom { position: fixed; inset: 0; z-index: 10; display: grid; place-items: center; padding: 32px; background: rgb(0 0 0 / 0.6); cursor: zoom-out; }
.zoom img { max-width: 100%; max-height: 100%; border-radius: 8px; box-shadow: 0 18px 48px rgb(0 0 0 / 0.5); }

/* That it is a replay, said once at the column's foot. */
.note { margin: 0; padding: 0 14px 8px; font-size: 11px; line-height: 1.4; color: var(--fg3); text-align: center; }
.note.credit { padding-bottom: 2px; }
.note.credit a { color: inherit; text-decoration: underline; text-decoration-color: var(--line); text-underline-offset: 2px; }
.note.credit a:hover { text-decoration-color: currentColor; }

/* Recording (?record=): text of 16 px and more; the steps' lines, their state and what opens in them read at a glance. */
.record { font-size: 17px; }
.record .hd b { font-size: 18px; }
.record .steps { font-size: 16px; }
.record .steps-h { color: var(--fg2); }
.record .steps-h svg, .record .steps-l li > svg { width: 18px; height: 18px; }
.record .steps-l { gap: 11px; }
.record .steps-l code, .record .steps-l .out { font-size: 15.5px; }
.record .steps-l .out { max-height: 320px; color: var(--ink); }
.record .note { font-size: 13px; padding-bottom: 12px; }
.record .note.credit { padding-bottom: 2px; }

/* The curtain while recording: the column's dark look, over the whole page. */
.curtain { position: fixed; inset: 0; z-index: 20; display: grid; place-items: center; text-align: center; background: #1c1c1e; color: #ececea; opacity: 0; visibility: hidden; transition: opacity 0.6s ease, visibility 0s linear 0.6s; }
.curtain.shown { opacity: 1; visibility: visible; transition: opacity 0.6s ease; }
.card-in { display: flex; flex-direction: column; align-items: center; gap: 18px; padding: 24px; }
.curtain .wait { display: inline-flex; align-items: center; gap: 10px; margin: 0; font-size: 18px; color: #a6a7a2; }
.curtain .ready { display: inline-flex; align-items: center; gap: 10px; height: 60px; padding: 0 32px 0 26px; border: 0; border-radius: 14px; background: #ececea; color: #161616; font-size: 24px; font-weight: 500; cursor: pointer; }
.curtain .ready svg { width: 24px; height: 24px; }
.curtain .hint { margin: 0; font-size: 16px; color: #76776f; }
.curtain h1 { margin: 0; font-size: 60px; font-weight: 600; letter-spacing: 0.01em; }
.curtain .wordmark { width: 280px; height: auto; }
.curtain .line { margin: 6px 0 0; font-size: 38px; font-weight: 500; }
.curtain .site { margin: 0; font-size: 28px; color: #a6a7a2; letter-spacing: 0.03em; }
.curtain.title .card-in, .curtain.end .card-in { animation: rise 0.7s ease-out both; }
@keyframes rise { from { opacity: 0; transform: translateY(8px); } }

@media (prefers-reduced-motion: reduce) {
  .curtain .card-in { animation: none; }
  .spin, .ai.typing::after { animation: none; }
  .steps-h .chev, .st svg { transition: none; }
}
`;
