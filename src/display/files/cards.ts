// The cards of the desktop's file operations (docs/desktop.md 文件窗口): one for each that runs a while, its progress, how
// it ended, a failure kept behind the taskbar's tray button. In the file windows' script (desktop.files.js), with the
// engine the operations run on: the desktop takes it on as the first operation starts (the cards show after a while).

import { nameOf } from './client.ts';
import { clipPaths } from './open.ts';
import type { Ops, Task } from './ops.ts';
import { fill, mountedText, opWords, type FileWords } from './words.ts';

/** How long an operation runs before the panel shows it, how long one that is done stays there, and one that failed. */
const TASK_SHOW_MS = 400;
const TASK_DONE_MS = 1600;
const TASK_FAILED_MS = 8000;
/** The most cards the panel shows at once (the newest), and the most failures kept to look at again. */
const CARDS = 4;
const KEPT = 20;


/** The cards and the tray button (only the tray hidden is the desktop's own, in FILES_STYLE): on the screen with the windows' styles. */
export const CARDS_STYLE = `
.f-tasks { position: absolute; right: 10px; bottom: calc(var(--tb, 0px) + 10px); width: min(340px, calc(100% - 20px)); display: flex; flex-direction: column; gap: 8px; }
.f-task { position: relative; padding: 12px 38px 12px 14px; border-radius: 8px; background: #2b2d33; border: 1px solid rgb(255 255 255 / 10%); box-shadow: 0 8px 24px rgb(0 0 0 / 45%); animation: f-pop 0.12s ease-out; }
.f-task[hidden] { display: none; }
.f-task strong { display: block; font-weight: 600; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.f-task small { display: block; margin-top: 3px; color: var(--f-dim); font-size: 12px; overflow-wrap: anywhere; }
.f-task progress { all: unset; display: block; height: 4px; margin-top: 9px; border-radius: 2px; background: rgb(255 255 255 / 12%); overflow: hidden; }
.f-task progress::-webkit-progress-bar { background: transparent; }
.f-task progress::-webkit-progress-value { background: var(--f-accent); border-radius: 2px; }
.f-task progress::-moz-progress-bar { background: var(--f-accent); border-radius: 2px; }
.f-task progress:indeterminate::-moz-progress-bar { background: transparent; }
.f-task.failed { border-color: #e5484d; }
.taskbar button.f-tray { flex: none; min-width: 0; display: inline-flex; align-items: center; gap: 5px; padding: 0 8px; background: transparent; font-size: 12px; }
.taskbar button.f-tray:hover, .taskbar button.f-tray[aria-expanded="true"] { background: rgb(255 255 255 / 14%); }
.f-tray b { width: 16px; height: 16px; border-radius: 50%; background: #e5484d; color: #fff; font: 700 11px/16px var(--f-font); text-align: center; }
.f-task.failed strong { color: #ff8589; }
.f-task.failed strong, .f-task.toast strong { white-space: normal; overflow-wrap: anywhere; }
.f-task.failed progress, .f-task.over progress { display: none; }
.f-task .x { position: absolute; right: 8px; top: 8px; width: 24px; height: 24px; }
.f-task .x:hover { background: rgb(255 255 255 / 12%); }
.f-task .x::before, .f-task .x::after { content: ''; position: absolute; left: 6px; top: 11.25px; width: 12px; height: 1.5px; background: currentColor; transform: rotate(45deg); }
.f-task .x::after { transform: rotate(-45deg); }
@media (prefers-reduced-motion: reduce) { .f-task { animation: none; } }
`;

/** What the cards are given by the file layer (shell.ts): where they go, and its words. */
export interface CardsHost {
  ops: Ops;
  /** Where the cards go (with the desktop's words, its toast). */
  panel: HTMLElement;
  /** The taskbar's button for the failures kept. */
  tray: HTMLElement;
  lang: string;
  words: FileWords;
  /** The name a directory is shown by. */
  name(path: string): string;
  /** What a failure's code means, in the desktop's words ('' where it has none). */
  why(code: string | undefined): string;
  say(text: string): void;
}

/** Shows the operations from now on: those there are, then each as it goes; what stops it. */
export function trackTasks(h: CardsHost): () => void {
  const { ops, panel, tray, words, name, why, say } = h;
  const ow = opWords(h.lang);
  const doc = panel.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  };
  const button = (cls: string): HTMLButtonElement => Object.assign(el('button', cls), { type: 'button' as const });
  /**
   * A card for each operation: `shown` once it has run a while (what is done at once shows nothing) or failed; `kept`, a
   * failure whose time on the screen is over: out of sight until the tray's button shows the kept ones again.
   */
  interface Card {
    el: HTMLElement;
    title: HTMLElement;
    note: HTMLElement;
    bar: HTMLProgressElement;
    shown: boolean;
    kept: boolean;
    failed: boolean;
  }
  const cards = new Map<Task, Card>();
  let expanded = false;
  const trayCount = el('span');
  tray.append(el('b', '', '!'), trayCount);
  /**
   * Which cards are in sight: the newest CARDS of those shown, the kept ones among them only while the tray is open.
   * The tray counts every failure there is, in sight or kept, from when it fails (not only once it is kept).
   */
  const stack = (): void => {
    let [room, kept, failed] = [CARDS, 0, 0];
    for (const c of [...cards.values()].reverse()) {
      if (c.kept) kept++;
      if (c.failed) failed++;
      c.el.hidden = !(c.shown && (expanded || !c.kept) && room-- > 0);
    }
    expanded &&= kept > 0;
    tray.hidden = !failed;
    tray.setAttribute('aria-expanded', String(expanded));
    trayCount.textContent = String(failed);
    tray.title = fill(ow.failures, { n: failed });
    tray.setAttribute('aria-label', tray.title);
  };
  tray.addEventListener('click', () => {
    expanded = !expanded;
    stack();
  });
  const track = (t: Task): void => {
    let c = cards.get(t);
    if (!ops.tasks.includes(t)) {
      c?.el.remove();
      cards.delete(t);
      return stack();
    }
    if (!c) {
      const card = el('div', 'f-task');
      const x = button('x');
      x.setAttribute('aria-label', words.cancel);
      x.title = words.cancel;
      x.addEventListener('click', () => (t.state === 'running' ? t.stop() : ops.dismiss(t)));
      const made: Card = (c = { el: card, title: el('strong'), note: el('small'), bar: el('progress'), shown: false, kept: false, failed: false });
      card.append(made.title, made.note, made.bar, x);
      cards.set(t, made);
      setTimeout(() => {
        made.shown = true;
        stack();
      }, TASK_SHOW_MS);
      panel.append(card);
      stack();
    }
    const dir = t.dest === undefined ? '' : name(t.dest);
    const titles = { copy: ow.copying, move: ow.moving, delete: ow.deleting, trash: ow.trash.putting, upload: ow.uploading, download: ow.downloading, restore: ow.trash.restoring };
    c.title.textContent = fill(titles[t.kind], { n: t.count, dir });
    if (t.state === 'running') {
      c.note.textContent = t.total ? fill(ow.progress, { n: Math.min(t.total, t.done + 1), total: t.total, name: t.current }) : ow.counting;
      if (t.total) {
        c.bar.max = t.total;
        c.bar.value = t.done + t.part;
      } else c.bar.removeAttribute('value');
      return;
    }
    c.el.classList.add('over');
    c.el.classList.toggle('failed', t.state === 'failed');
    // Of several, how many it was done with when it ended early: the rest are as they were.
    const partly = t.count > 1 && t.state !== 'done' ? fill(ow.partly, { n: t.finished, left: t.count - t.finished }) : '';
    // A directory it was in the middle of: whole where it was, and where the part of it that was copied is.
    const unfinished = t.unfinished ? fill(ow.unfinished, { name: nameOf(t.unfinished.from), dir: clipPaths(t.unfinished.path), n: t.unfinished.items }) : '';
    if (t.state === 'failed') {
      c.title.textContent = fill(ow.could[t.kind], { dir });
      // In the desktop's words where it has them, with the errno; the kernel's own where they say more than that. What
      // a copy or a move is refused as not valid: a directory into itself, or into what it holds.
      const mount = mountedText(ow, t.error, t.kind);
      // ESTALE: what is there is not what was listed (put into the trash) or done (undone); it is left as it is.
      const stale = t.code === 'ESTALE' && (t.undo ? words.notSame : t.kind === 'trash' ? ow.trash.replaced : '');
      const known = mount || stale || (t.code === 'EINVAL' && (t.kind === 'copy' || t.kind === 'move') ? ow.intoItself : why(t.code));
      // What it did not do of those it was to (an undo, a restore), by name and why (three at most).
      const back = t.left.length ? fill(ow.notBack, { n: t.left.length, names: t.left.slice(0, 3).map((l) => fill(ow.leftOne, { name: l.name, why: ow.reasons[l.code as keyof typeof ow.reasons] ?? l.code })).join(' ') }) : '';
      // The kernel's words may hold a path as long as 4096: its start and its end.
      const error = t.error && clipPaths(t.error);
      // Each that was not done says why itself: the task's own error is the first of them.
      c.note.textContent = [partly, back, unfinished, back ? '' : known ? `${known} (${t.error !== t.code && error && !mount ? error : t.code})` : (error ?? '')].filter(Boolean).join(' ');
      c.el.setAttribute('role', 'alert');
      // In sight for a while, then kept behind the tray's button (the oldest of too many kept go).
      const failed = c;
      failed.shown = failed.failed = true;
      setTimeout(() => {
        if (cards.get(t) !== failed) return;
        failed.kept = true;
        for (const old of [...cards].filter(([, k]) => k.kept).slice(0, -KEPT)) ops.dismiss(old[0]);
        stack();
      }, TASK_FAILED_MS);
      stack();
    } else {
      c.note.textContent = [t.state === 'done' ? ow.done : ow.stopped, partly, unfinished].filter(Boolean).join(' ');
      setTimeout(() => ops.dismiss(t), c.shown ? TASK_DONE_MS : 0);
    }
    // What a move could not take away from where it was: said, however short the task was.
    if (t.kept.length) say(t.kept.length === 1 ? fill(ow.keptOne, { name: nameOf(t.kept[0]) }) : fill(ow.keptMany, { n: t.kept.length }));
  };

  for (const t of [...ops.tasks]) track(t);
  return ops.on(track);
}
