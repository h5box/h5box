// A drag of items from one of the desktop's views (docs/desktop.md 文件窗口, 拖), in the file windows' script
// (desktop.files.js), which the desktop loads once it is drawn (FileShell.drag waits for it otherwise):
// what is dragged under the pointer, where it would go said beside it, and what is done when it is let go there.

import { dirOf } from "./client.ts";
import { sourceOf, type Item } from "./model.ts";
import type { Source } from "./ops.ts";
import { BIN } from "../home.ts";
import type { FileShell, Held } from "./shell.ts";
import { fill, windowWords } from "./words.ts";

/** What the file layer (shell.ts) lends a drag: where it is drawn, where it would go and how that is shown, what is known of file systems, the drag under way. */
export interface DragHost {
  shell: FileShell;
  layer: HTMLElement;
  destOf(
    z: unknown,
    sources?: Source[],
  ): { zone: HTMLElement; dir: string } | null;
  dropOver(zone: HTMLElement | null): void;
  devs: Map<string, number>;
  set(d: { from: HTMLElement; end: () => void } | null): void;
}

/** Drags `items` from the view whose element `from` holds the pointer, until it is let go; `held` goes under the pointer. */
export function drag(
  h: DragHost,
  ev: PointerEvent,
  from: HTMLElement,
  items: Item[],
  held: Held,
): void {
  const { shell, layer, destOf, dropOver, devs } = h;
  const { dirs, files, trash, ops, views } = shell;
  const own = windowWords(shell.lang);
  const doc = from.ownerDocument;
  const el = (tag: string, cls = "", text = ""): HTMLElement =>
    Object.assign(doc.createElement(tag), {
      className: cls,
      textContent: text,
    });
  // What goes elsewhere: the files (the desktop's other icons are only put elsewhere on it).
  const boxed = items.filter((i) => i.entry);
  const sources: Source[] = boxed.map(sourceOf);
  const dev = boxed[0]?.entry!.dev;
  // Under the pointer, held where it was pressed (the file managers of Windows and macOS do so); several: their count at its corner, where it goes below it.
  const r0 = held.el.getBoundingClientRect();
  const [hx, hy] = [held.x - r0.left, held.y - r0.top];
  // It as it is drawn where it is, standing alone: its style and its parts' written on them (classes draw it only there).
  const copy = held.el.cloneNode(true) as HTMLElement;
  const write = (a: Element, b: HTMLElement): void => {
    const cs = getComputedStyle(a);
    for (const p of cs) b.style.setProperty(p, cs.getPropertyValue(p));
    // Nothing of it is under the pointer: where it goes is what is under the copy.
    b.style.pointerEvents = "none";
    // Nor anything to a screen reader or the keyboard (the item is in its list still): no role, tab stop, title of it.
    for (const n of ["role", "tabindex", "title"]) b.removeAttribute(n);
    [...a.children].forEach((c, i) => write(c, b.children[i] as HTMLElement));
  };
  write(held.el, copy);
  // Its picture and its name only: not the ground and edge of one chosen or under the pointer, nor the ring of the one the keyboard is at (as Windows drags one).
  Object.assign(copy.style, {
    position: "static",
    transform: "none",
    opacity: ".75",
    background: "none",
    borderColor: "transparent",
    outline: "none",
    ...(held.width && { width: `${held.width}px` }),
  });
  const ghost = el("div", "f-ghost");
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  const tip = el("span");
  ghost.append(
    copy,
    el("b", "", items.length > 1 ? String(items.length) : ""),
    tip,
  );
  layer.append(ghost);
  let target: { dir: string; how: "move" | "copy" | "put" } | null = null;
  /** The file system of where the pointer is is being asked: until it is known, nothing is said of a move or a copy there. */
  let asking: Promise<unknown> | null = null;
  let let_go = false;
  let [ctrl, shift, x, y] = [
    ev.ctrlKey || ev.metaKey,
    ev.shiftKey,
    ev.clientX,
    ev.clientY,
  ];
  const update = (): void => {
    const r = layer.getBoundingClientRect();
    ghost.style.transform = `translate(${x - r.left - hx}px, ${y - r.top - hy}px)`;
    const d = destOf(shell.root.elementFromPoint(x, y), sources);
    target = asking = null;
    if (d?.zone === from && held.put) target = { dir: d.dir, how: "put" };
    else if (d && boxed.length) {
      // On one file system a move, onto another a copy; Ctrl copies, Shift moves. Which it is where the directory's file
      // system is not known yet is not guessed (a move said, and a copy made, or the other way round): it is asked.
      const there = dirs.devOf(d.dir) ?? devs.get(d.dir);
      // Into the trash, whatever the file system: deleted (Shift: for good, asked first).
      const how =
        d.dir === BIN
          ? "move"
          : ctrl
            ? "copy"
            : shift || there === dev
              ? "move"
              : there === undefined
                ? null
                : "copy";
      if (how === null)
        asking = files.stat(d.dir).then(
          (e) => (devs.set(d.dir, e.dev), ghost.isConnected && update()),
          () => {},
        );
      // Moved to where it is: nothing to do.
      else if (how === "copy" || !sources.every((s) => dirOf(s.path) === d.dir))
        target = { dir: d.dir, how };
    }
    dropOver(target ? d!.zone : null);
    // Onto the trash with Shift: for good (asked first), as said.
    tip.textContent =
      !target || target.how === "put"
        ? ""
        : target.dir === BIN && shift
          ? own.erase
          : fill(target.how === "move" ? own.moveTo : own.copyTo, {
              dir: shell.name(target.dir),
            });
  };
  const end = (): void => {
    h.set(null);
    ghost.remove();
    dropOver(null);
    from.removeEventListener("pointermove", move);
    from.removeEventListener("pointerup", up);
    from.removeEventListener("pointercancel", end);
    from.removeEventListener("lostpointercapture", lost);
    doc.removeEventListener("keydown", key, true);
    doc.removeEventListener("keyup", key, true);
    if (from.hasPointerCapture(ev.pointerId))
      from.releasePointerCapture(ev.pointerId);
  };
  const move = (e: PointerEvent): void => {
    if (let_go) return;
    [ctrl, shift, x, y] = [
      e.ctrlKey || e.metaKey,
      e.shiftKey,
      e.clientX,
      e.clientY,
    ];
    update();
  };
  const up = (): void => {
    // Let go while the place's file system is asked: it goes there once that is known, as it would have been said.
    if (!let_go && asking) return void ((let_go = true), asking.then(up));
    const t = target;
    end();
    if (!t) return;
    if (t.how === "put") return held.put!(x, y);
    if (t.dir === BIN) return void trash.remove(boxed, shift).catch(shell.fail);
    const task = ops.transfer(sources, t.dir, t.how as "move" | "copy");
    void task.over.then(() => {
      for (const v of views)
        if (v.host.dir() === t.dir && task.made.length) v.select(task.made);
    });
  };
  // The pointer taken from it on the way (not by its letting go, which waits for where it goes): the drag ends.
  const lost = (e: PointerEvent): void => {
    if (e.pointerId === ev.pointerId && !let_go) end();
  };
  const key = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return end();
    }
    if (let_go) return;
    [ctrl, shift] = [e.ctrlKey || e.metaKey, e.shiftKey];
    update();
  };
  from.addEventListener("pointermove", move);
  from.addEventListener("pointerup", up);
  from.addEventListener("pointercancel", end);
  from.addEventListener("lostpointercapture", lost);
  doc.addEventListener("keydown", key, true);
  doc.addEventListener("keyup", key, true);
  h.set({ from, end });
  update();
}
