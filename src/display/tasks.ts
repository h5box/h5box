// The task manager (dist/desktop.tasks.js, docs/desktop.md 任务管理器): a window the desktop draws itself, loaded with
// the first. A table of the box's processes, in two groups: the applications (those with windows, by the name and the
// picture of the application they were registered as) and the processes in the background (by their command); the box's
// totals and limits below it. It reads them through the display (call tasks: box.processes() and box.usage()) every
// EVERY_MS while it can be seen, and not at all while it cannot; it ends a process with SIGTERM, and with SIGKILL
// KILL_AFTER_MS later if it is still there (call kill). The menu is the file layer's; the words are words.ts's.

import type { AppInfo } from './apps.ts';
import { codeOf } from './files/client.ts';
import { sizeText } from './files/open.ts';
import type { FileShell } from './files/shell.ts';
import { fill, taskWindowWords, taskWords, type TaskWindowWords } from './files/words.ts';
import type { DisplayCall } from './page.ts';
import type { ScreenWindow } from './screen.ts';

/** How often it reads the box's processes while it is seen; how long a process has after SIGTERM before SIGKILL. */
export const EVERY_MS = 2000;
export const KILL_AFTER_MS = 3000;
const SIGTERM = 15;
const SIGKILL = 9;

/** What the display's call `tasks` gives, of box.usage() and box.processes(): what the window reads of them. */
export interface TaskSample {
  usage: {
    processes: { pid: number; comm: string; memoryBytes: number; userMs: number; systemMs: number }[];
    box: {
      memoryBytes: number;
      tasks: number;
      processes: number;
      fsBytes: number;
      limits: { memoryBytes: number | null; processes: number | null; tasks: number | null; fsBytes: number | null };
      hits: { kind: string; count: number }[];
    };
  };
  processes: { pid: number; comm: string; argv: string[]; state: string }[];
}

/** A process as a row of the table. `cpu`: per cent of one core since the sample before (null: none before it). */
export interface TaskRow {
  pid: number;
  group: 'apps' | 'background';
  name: string;
  /** What its name says in full: its command line (a background process's), or its windows' titles. */
  title: string;
  app?: string;
  cpu: number | null;
  memory: number;
  /** Its CPU time so far, ms (for the next sample's `cpu`). */
  cpuMs: number;
}

export type TaskKey = 'name' | 'pid' | 'cpu' | 'memory';

/**
 * The rows of sample `s`, taken `at` (ms), against the CPU time each process had at the sample before (`before`, by pid,
 * and when it was taken). A process with a client's window is an application's: named as the application its windows
 * are (`appName`), else by its window's title, with how many windows where there is more than one; the others by their
 * command. Not process 1 (the box's init, which has neither threads nor memory, and ignores every signal), nor what is
 * no longer running; the page's own windows (pid 0) belong to none.
 */
export function rowsOf(s: TaskSample, at: number, before: { at: number; cpu: ReadonlyMap<number, number> } | null, windows: readonly ScreenWindow[], appName: (id: string) => string | undefined): TaskRow[] {
  const procs = new Map(s.processes.map((p) => [p.pid, p]));
  const wins = new Map<number, ScreenWindow[]>();
  for (const w of windows) if (w.info.pid > 0) wins.set(w.info.pid, [...(wins.get(w.info.pid) ?? []), w]);
  const rows: TaskRow[] = [];
  for (const u of s.usage.processes) {
    const p = procs.get(u.pid);
    if (u.pid <= 1 || (p && p.state === 'zombie')) continue;
    const cpuMs = u.userMs + u.systemMs;
    const was = before?.cpu.get(u.pid);
    const cpu = before && was !== undefined && at > before.at ? (Math.max(0, cpuMs - was) / (at - before.at)) * 100 : null;
    const own = wins.get(u.pid);
    const comm = p?.comm || u.comm;
    if (own) {
      const app = own.find((w) => w.info.app)?.info.app;
      const name = (app && appName(app)) || own[0].info.title || comm;
      rows.push({ pid: u.pid, group: 'apps', name: own.length > 1 ? `${name} (${own.length})` : name, title: own.map((w) => w.info.title).join('\n'), ...(app && { app }), cpu, memory: u.memoryBytes, cpuMs });
    } else rows.push({ pid: u.pid, group: 'background', name: comm, title: p?.argv.join(' ') || comm, cpu, memory: u.memoryBytes, cpuMs });
  }
  return rows;
}

/**
 * `rows` in the order of column `key` (from the largest down with `desc`), each group on its own: equal ones by pid, so
 * that rows do not trade places while what they show stays the same. A CPU not known yet is the least.
 */
export function ordered(rows: readonly TaskRow[], key: TaskKey, desc: boolean, collator: Intl.Collator): TaskRow[] {
  const value = (r: TaskRow): number => (key === 'pid' ? r.pid : key === 'cpu' ? (r.cpu ?? -1) : r.memory);
  const by = (a: TaskRow, b: TaskRow): number => (key === 'name' ? collator.compare(a.name, b.name) : value(a) - value(b));
  return [...rows].sort((a, b) => (a.group === b.group ? (desc ? by(b, a) : by(a, b)) || a.pid - b.pid : a.group === 'apps' ? -1 : 1));
}

/** A share of one core as the table shows it: a whole number from 10 up, one decimal below; "—" for none known yet. */
export const cpuText = (cpu: number | null): string => (cpu === null ? '—' : `${cpu >= 10 ? Math.round(cpu) : Math.round(cpu * 10) / 10}%`);

export const TASKS_STYLE = `
.tm { position: absolute; display: grid; grid-template: minmax(0, 1fr) auto / minmax(0, 1fr); overflow: hidden; background: var(--f-bg); color: var(--f-fg); font: 13px/1.3 var(--f-font); cursor: default; }
.tm-grid { display: grid; grid-template-rows: auto minmax(0, 1fr); min-height: 0; outline: none; --cols: minmax(120px, 1fr) 64px 64px 84px; }
.tm-head, .tm-row { display: grid; grid-template-columns: var(--cols); align-items: center; }
.tm-head { background: var(--f-pane); border-bottom: 1px solid var(--f-line); }
.tm-head button { height: 28px; padding: 0 10px; text-align: start; color: var(--f-dim); display: flex; gap: 6px; align-items: center; }
.tm-head [role="columnheader"]:not(:first-child) button { justify-content: end; }
.tm-head button:hover { background: var(--f-hover); color: var(--f-fg); }
.tm-head [aria-sort="ascending"] button::after, .tm-head [aria-sort="descending"] button::after { content: ''; width: 5px; height: 5px; border: solid currentColor; border-width: 1.5px 1.5px 0 0; transform: rotate(-45deg); margin-top: 3px; }
.tm-head [aria-sort="descending"] button::after { transform: rotate(135deg); margin-top: -3px; }
.tm-body { position: relative; overflow: hidden auto; overflow-anchor: none; scrollbar-width: thin; scrollbar-color: rgb(255 255 255 / 25%) transparent; }
.tm-group { padding: 8px 10px 3px; color: var(--f-dim); font-size: 12px; font-weight: 600; }
.tm-row { height: 28px; border: 1px solid transparent; }
.tm-row > div { padding: 0 10px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.tm-row > div:not(:first-child) { text-align: end; }
.tm-row > div:first-child { display: flex; gap: 8px; align-items: center; }
.tm-row img { width: 16px; height: 16px; flex: none; }
.tm-row span { overflow: hidden; text-overflow: ellipsis; }
.tm-row i { font-style: normal; color: var(--f-dim); flex: none; }
.tm-row:hover { background: var(--f-hover); }
.tm-row[aria-selected="true"] { background: var(--f-sel); }
.tm-grid:focus-visible .tm-row[aria-selected="true"] { border-color: color-mix(in srgb, var(--f-accent) 70%, transparent); }
.tm-foot { display: flex; align-items: center; gap: 12px; padding: 8px 10px; background: var(--f-pane); border-top: 1px solid var(--f-line); }
.tm-sum { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; gap: 2px 14px; color: var(--f-dim); font-size: 12px; font-variant-numeric: tabular-nums; }
.tm-sum .hit { color: #ff8b8e; font-weight: 600; }
.tm-say { flex-basis: 100%; color: var(--f-fg); }
.tm-say:empty { display: none; }
.tm.narrow .tm-grid { --cols: minmax(80px, 1fr) 56px 72px; }
.tm.narrow .tm-head > :nth-child(2), .tm.narrow .tm-row > :nth-child(2) { display: none; }
.tm-foot .f-btn[disabled] { opacity: 0.4; pointer-events: none; }
`;

/** What the desktop gives the task manager. */
export interface TaskWindowHost {
  /** The file layer: its menu, its language, and the screen's ways with the desktop's own elements. */
  shell: FileShell;
  call: DisplayCall;
  /** The element the screen made for the window (page.ts): its content goes in it. */
  box: HTMLElement;
  window: ScreenWindow;
  whole: boolean;
  /** The windows there are now (whose processes are applications'), and the applications. */
  windows(): readonly ScreenWindow[];
  app(id: string): AppInfo | undefined;
  /** An application's picture, `css` pixels a side. */
  icon(id: string, css: number): HTMLImageElement;
  /** A press in it: it is raised and has the keyboard. */
  activate(): void;
}

export interface TaskWindow {
  readonly el: HTMLElement;
  layout(w: ScreenWindow, whole: boolean): void;
  focus(): void;
  /** The display is being taken off the page: the SIGKILLs still to come go now, while the desktop may still send them. */
  detaching(): void;
  remove(): void;
}

/** How often a limit was met, in the window's words. */
export const hitText = (words: TaskWindowWords, n: number): string => (n === 1 ? words.hitOne : fill(words.hit, { n }));

/** A limit of the box's that took effect, as the desktop's notice says it (by box.onLimit's kind). */
export function limitText(lang: string, kind: string): { title: string; note: string } {
  const words = taskWindowWords(lang);
  return { title: words.limit[kind] ?? kind, note: words.limitNote };
}

/**
 * The desktop's notice of a limit that took effect (limitText()), with its cards (`into`) for `ms`: the task manager a
 * press away (`open`: whether it opened; the notice goes then), a press beside its button takes it away.
 */
export function limitNotice(into: HTMLElement, lang: string, kind: string, open: () => Promise<boolean>, ms: number): void {
  const doc = into.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] => Object.assign(doc.createElement(tag), { textContent: text });
  const { title, note } = limitText(lang, kind);
  const card = el('div');
  card.className = 'f-task toast limit';
  card.setAttribute('role', 'alert');
  const b = Object.assign(el('button', taskWords(lang).taskManager), { type: 'button', className: 'f-btn' });
  b.style.marginTop = '9px';
  b.addEventListener('click', () => void open().then((done) => done && card.remove()));
  card.append(el('strong', title), el('small', note), b);
  card.addEventListener('click', (ev) => ev.target === card && card.remove());
  into.append(card);
  setTimeout(() => card.remove(), ms);
}

const COLUMNS: TaskKey[] = ['name', 'pid', 'cpu', 'memory'];
/** Narrower than this (CSS pixels), the PID column goes: the others' least widths fit then. */
const NARROW = 360;

export function createTaskWindow(h: TaskWindowHost): TaskWindow {
  const { shell } = h;
  const words = { ...taskWords(shell.lang), ...taskWindowWords(shell.lang) };
  const doc = h.box.ownerDocument;
  const collator = new Intl.Collator(shell.lang, { numeric: true });
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  };
  const uid = `tm${h.window.id}-`;

  // The table is named once (the grid), not again by what holds it.
  const root = el('div', 'tm');
  const grid = el('div', 'tm-grid');
  grid.setAttribute('role', 'grid');
  grid.setAttribute('aria-label', words.taskManager);
  grid.setAttribute('aria-multiselectable', 'false');
  grid.tabIndex = 0;
  const head = el('div', 'tm-head');
  head.setAttribute('role', 'row');
  const body = el('div', 'tm-body');
  grid.append(head, body);
  const say = el('p', 'tm-say');
  say.setAttribute('role', 'status');
  const sum = el('div', 'tm-sum');
  const endButton = el('button', 'f-btn', words.end);
  endButton.type = 'button';
  endButton.addEventListener('click', () => chosen && end(chosen));
  const foot = el('div', 'tm-foot');
  foot.append(say, sum, endButton);
  root.append(grid, foot);

  // The sort: by name, from A, by default (rows stay in place as what they use changes); a column's header sorts by it, again the other way.
  let sort: { key: TaskKey; desc: boolean } = { key: 'name', desc: false };
  const headers = COLUMNS.map((key) => {
    const cell = el('div');
    cell.setAttribute('role', 'columnheader');
    const b = el('button', '', words[key]);
    b.type = 'button';
    b.addEventListener('mousedown', (ev) => ev.preventDefault());
    // The numbers from the largest down first, as one looks for what uses the most.
    b.addEventListener('click', () => {
      sort = { key, desc: sort.key === key ? !sort.desc : key !== 'name' };
      draw();
    });
    cell.append(b);
    head.append(cell);
    return cell;
  });
  // The two groups, there all along (hidden while empty), each headed by how many it has.
  const groups = (['apps', 'background'] as const).map((group) => {
    const g = el('div');
    g.setAttribute('role', 'rowgroup');
    const title = el('div', 'tm-group');
    title.setAttribute('role', 'row');
    const cell = el('div');
    cell.setAttribute('role', 'rowheader');
    cell.setAttribute('aria-colspan', '4');
    title.append(cell);
    g.append(title);
    body.append(g);
    return { group, el: g, cell };
  });

  let rows: TaskRow[] = [];
  let sample: TaskSample | null = null;
  let before: { at: number; cpu: Map<number, number> } | null = null;
  /** The process chosen (by pid: it stays chosen as the rows are read again). */
  let chosen: TaskRow | null = null;
  /** Processes being ended (from the press on: one press sends one SIGTERM), and the SIGKILLs to come. */
  const ending = new Set<number>();
  const killers = new Map<number, ReturnType<typeof setTimeout>>();
  let shown: TaskRow[] = [];
  /** Each row's element, by pid: kept as it is read again (what reads the page aloud keeps its place), its cells changed in place. */
  const lines = new Map<number, { el: HTMLElement; name: HTMLElement; cells: HTMLElement[]; app?: string }>();

  const set = (e: HTMLElement, text: string): void => {
    if (e.textContent !== text) e.textContent = text;
  };
  const lineOf = (r: TaskRow): HTMLElement => {
    let l = lines.get(r.pid);
    if (!l) {
      const line = el('div', 'tm-row');
      line.id = uid + r.pid;
      line.setAttribute('role', 'row');
      const cells = [el('div'), el('div'), el('div'), el('div')];
      for (const c of cells) c.setAttribute('role', 'gridcell');
      line.append(...cells);
      const pid = r.pid;
      const row = (): TaskRow | undefined => shown.find((x) => x.pid === pid);
      line.addEventListener('pointerdown', () => choose(row() ?? null));
      line.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        choose(row() ?? null);
        menu(ev.clientX, ev.clientY);
      });
      l = { el: line, name: cells[0], cells };
      lines.set(pid, l);
    }
    const note = ending.has(r.pid) ? words.ending : '';
    if (l.name.dataset.key !== JSON.stringify([r.app, r.name, note])) {
      l.name.dataset.key = JSON.stringify([r.app, r.name, note]);
      l.name.replaceChildren(...(r.app ? [h.icon(r.app, 16)] : []), el('span', '', r.name), ...(note ? [el('i', '', note)] : []));
    }
    if (l.name.title !== r.title) l.name.title = r.title;
    set(l.cells[1], String(r.pid));
    set(l.cells[2], cpuText(r.cpu));
    set(l.cells[3], sizeText(r.memory));
    l.el.setAttribute('aria-selected', String(r.pid === chosen?.pid));
    return l.el;
  };
  /**
   * The row that holds the view in place as rows come and go above it: the chosen one where it is in sight, else the first
   * in sight; its pid, and its top from the top of what shows.
   */
  const anchor = (): { pid: number; top: number } | null => {
    const at = (pid: number): { pid: number; top: number } | null => {
      const l = lines.get(pid)?.el;
      const top = l?.isConnected ? l.offsetTop - body.scrollTop : -1;
      return l && top >= 0 && top + l.offsetHeight <= body.clientHeight ? { pid, top } : null;
    };
    return (chosen && at(chosen.pid)) || shown.map((r) => at(r.pid)).find((a) => a !== null) || null;
  };

  const draw = (): void => {
    for (const [i, cell] of headers.entries()) cell.setAttribute('aria-sort', COLUMNS[i] === sort.key ? (sort.desc ? 'descending' : 'ascending') : 'none');
    const kept = anchor();
    shown = ordered(rows, sort.key, sort.desc, collator);
    chosen = shown.find((r) => r.pid === chosen?.pid) ?? null;
    for (const g of groups) {
      const mine = shown.filter((r) => r.group === g.group);
      g.el.hidden = !mine.length;
      set(g.cell, fill(words[g.group], { n: mine.length }));
      // In order, each moved only where it is not in its place already.
      for (const [i, r] of mine.entries()) {
        const line = lineOf(r);
        if (g.el.children[i + 1] !== line) g.el.insertBefore(line, g.el.children[i + 1] ?? null);
      }
    }
    for (const [pid, l] of lines) {
      if (shown.some((r) => r.pid === pid)) continue;
      l.el.remove();
      lines.delete(pid);
    }
    // The row that held the view stays where it was (rows above it may have come or gone).
    const held = kept && lines.get(kept.pid);
    if (kept && held) body.scrollTop = held.el.offsetTop - kept.top;
    if (chosen) grid.setAttribute('aria-activedescendant', uid + chosen.pid);
    else grid.removeAttribute('aria-activedescendant');
    endButton.disabled = !chosen || ending.has(chosen.pid);
    totals();
  };
  const choose = (r: TaskRow | null): void => {
    chosen = r;
    for (const [pid, l] of lines) l.el.setAttribute('aria-selected', String(pid === r?.pid));
    if (r) {
      grid.setAttribute('aria-activedescendant', uid + r.pid);
      lines.get(r.pid)?.el.scrollIntoView({ block: 'nearest' });
    }
    endButton.disabled = !r || ending.has(r.pid);
  };
  const menu = (x: number, y: number): void => {
    if (chosen) shell.menu([{ label: words.end, hint: 'Delete', disabled: ending.has(chosen.pid), run: () => chosen && end(chosen) }], { x, y }, grid);
  };

  /** The box's totals: how many processes and tasks, the memory and the storage; with a limit, "used / limit"; one that was met stands out. */
  const totals = (): void => {
    if (!sample) return;
    const b = sample.usage.box;
    const hits = new Map(b.hits.map((x) => [x.kind, x.count]));
    const item = (label: string, used: string, limit: string | null, kinds: string[]): HTMLElement => {
      const s = el('span', '', `${label} ${limit === null ? used : `${used} / ${limit}`}`);
      const n = kinds.reduce((t, k) => t + (hits.get(k) ?? 0), 0);
      if (n) {
        s.className = 'hit';
        s.title = hitText(words, n);
      }
      return s;
    };
    const size = (n: number | null): string | null => (n === null ? null : sizeText(n));
    sum.replaceChildren(
      // Not init, as the limit counts (and as the table lists) them: usage() counts it among the box's.
      item(words.processes, String(b.processes - (sample.usage.processes.some((p) => p.pid === 1) ? 1 : 0)), b.limits.processes === null ? null : String(b.limits.processes), ['processes']),
      item(words.tasks, String(b.tasks), b.limits.tasks === null ? null : String(b.limits.tasks), ['tasks']),
      item(words.memory, sizeText(b.memoryBytes), size(b.limits.memoryBytes), ['memory']),
      item(words.storage, sizeText(b.fsBytes), size(b.limits.fsBytes), ['fs', 'files']),
    );
  };

  // --- reading the box's processes: every EVERY_MS while it is seen (the page shown, the window not minimized); no timer otherwise ---
  let minimized = h.window.hidden;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let reading = false;
  /** A read was asked for while one was under way: another once it is back. */
  let again = false;
  let last = -Infinity;
  let gone = false;
  /** The display is being taken off the page: a SIGTERM answered from now on gets no SIGKILL to come (detaching() sent it). */
  let detached = false;
  const read = (): void => {
    timer = null;
    reading = true;
    (h.call('tasks') as Promise<TaskSample>).then(
      (s) => {
        if (gone) return;
        const at = performance.now();
        sample = s;
        rows = rowsOf(s, at, before, h.windows(), (id) => h.app(id)?.name);
        before = { at, cpu: new Map(rows.map((r) => [r.pid, r.cpuMs])) };
        // Those being ended that are gone: done.
        for (const pid of ending) {
          if (rows.some((r) => r.pid === pid)) continue;
          ending.delete(pid);
          clearTimeout(killers.get(pid));
          killers.delete(pid);
        }
        draw();
      },
      (err) => gone || (say.textContent = fill(words.unread, { why: (err as Error)?.message ?? String(err) })),
    ).finally(() => {
      reading = false;
      last = again ? -Infinity : performance.now();
      again = false;
      plan();
    });
  };
  /** A read when one is due while it is seen; none, and no timer, while it is not. */
  const plan = (): void => {
    const seen = !gone && !doc.hidden && !minimized;
    if (!seen) {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      return;
    }
    if (timer === null && !reading) timer = setTimeout(read, Math.max(0, last + EVERY_MS - performance.now()));
  };
  /** Reads now (once what it did shows), ahead of the next one due; after the one under way, if there is one. */
  const now = (): void => {
    if (reading) {
      again = true;
      return;
    }
    if (timer !== null) clearTimeout(timer);
    timer = null;
    last = -Infinity;
    plan();
  };
  doc.addEventListener('visibilitychange', plan);

  const kill = (pid: number): void => {
    killers.delete(pid);
    void (h.call('kill', pid, SIGKILL) as Promise<void>).catch(() => {});
  };
  /**
   * Ends process `r` as Windows does, without asking: SIGTERM; SIGKILL KILL_AFTER_MS later if it is still there (the
   * row says it is being ended from the press on). One gone already is said so here, as any failure (no card).
   */
  const end = (r: TaskRow): void => {
    if (ending.has(r.pid)) return;
    ending.add(r.pid);
    say.textContent = '';
    draw();
    (h.call('kill', r.pid, SIGTERM) as Promise<void>).then(
      () => {
        if (!ending.has(r.pid) || detached) return;
        killers.set(
          r.pid,
          setTimeout(() => {
            kill(r.pid);
            now();
          }, KILL_AFTER_MS),
        );
        now();
      },
      (err) => {
        ending.delete(r.pid);
        say.textContent = codeOf(err) === 'ESRCH' ? fill(words.gone, { name: r.name }) : fill(words.failed, { name: r.name, why: (err as Error)?.message ?? String(err) });
        draw();
        now();
      },
    );
  };

  // --- the keyboard: up and down, Home and End choose; Delete ends; the menu key or Shift+F10 opens the menu ---
  grid.addEventListener('keydown', (ev) => {
    if (ev.target !== grid) return;
    const i = chosen ? shown.indexOf(chosen) : -1;
    const to = ev.key === 'ArrowDown' ? Math.min(shown.length - 1, i + 1) : ev.key === 'ArrowUp' ? Math.max(0, i - 1) : ev.key === 'Home' ? 0 : ev.key === 'End' ? shown.length - 1 : null;
    if (to !== null) {
      ev.preventDefault();
      if (shown[to]) choose(shown[to]);
    } else if (ev.key === 'Delete' && chosen) {
      ev.preventDefault();
      end(chosen);
    }
  });
  grid.addEventListener('contextmenu', (ev) => {
    if (ev.target !== grid) return;
    ev.preventDefault();
    const at = ((chosen && lines.get(chosen.pid)?.el) || grid).getBoundingClientRect();
    menu(at.left + 24, at.bottom - 4);
  });
  // A press anywhere in it: the window's, raised with the keyboard; on nothing that takes it, the table has it.
  root.addEventListener(
    'pointerdown',
    (ev) => {
      h.activate();
      if (!(ev.target as Element).closest('button')) {
        ev.preventDefault();
        grid.focus();
      }
    },
    true,
  );
  root.addEventListener('contextmenu', (ev) => ev.preventDefault());
  shell.own(root);
  // Narrow: the PID goes (the other columns' least widths fit), as a file window's columns do.
  const sized = new ResizeObserver(() => root.classList.toggle('narrow', root.clientWidth < NARROW));
  sized.observe(root);

  const layout = (w: ScreenWindow, whole: boolean): void => {
    Object.assign(root.style, { left: `${whole ? 0 : w.x}px`, top: `${whole ? 0 : w.y}px`, width: `${w.width}px`, height: `${w.height}px` });
    root.classList.toggle('focused', w.info.focused);
    if (minimized !== w.hidden) {
      minimized = w.hidden;
      plan();
    }
  };
  h.box.append(root);
  layout(h.window, h.whole);
  draw();
  plan();

  return {
    el: root,
    layout,
    focus: () => shell.focus(grid),
    detaching() {
      // Every one being ended: those whose SIGKILL is to come, and those whose SIGTERM is not answered yet (its timer to come after).
      detached = true;
      for (const pid of ending) {
        clearTimeout(killers.get(pid));
        kill(pid);
      }
    },
    remove() {
      // A process being ended still gets its SIGKILL: the user asked for it to end (detaching() sends it at once).
      gone = true;
      plan();
      sized.disconnect();
      doc.removeEventListener('visibilitychange', plan);
      root.remove();
    },
  };
}
