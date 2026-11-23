// Text input (zwp_text_input_manager_v3, docs/display.md 输入法): what an input method composes and commits goes to the
// client with the keyboard, as text-input-unstable-v3.xml of wayland-protocols 1.45 says. The display is the input
// method's end: a page's composition events (a hidden textarea, page.ts) or box.display.input()'s text events become
// preedit_string, commit_string and done for the one text input enabled on the seat.
//
// Text-input focus follows the keyboard: each text input of the client with the keyboard hears enter for its
// surface, and leave when it goes; a text input that has left is disabled, and its requests count (commit's serial)
// but do nothing until the next enter. A client enables one with enable + commit, which resets its state; another's
// enable while one is enabled is ignored, as the protocol says. Of the state it sends, the content type and the
// cursor rectangle are used (a page puts its textarea there, for the browser's candidate window); the surrounding
// text is taken and kept but not used, and delete_surrounding_text is never sent: a page's composition happens in a
// textarea of its own, and deletions come as keys (wl_keyboard).
//
// Offsets are UTF-8 bytes on the wire, UTF-16 code units on a page: the conversion is here, and only here.

import type { Client, Resource } from './client.ts';
import type { Rect } from './positioner.ts';

/** A commit_string longer than this, in UTF-8 bytes, goes in pieces (a string argument may take half a message, wire.ts). */
export const MAX_PIECE = 2000;

/**
 * The UTF-8 bytes of `text` before UTF-16 index `end` (all of it by default), as TextEncoder writes them (a lone
 * surrogate as U+FFFD): an index between the two halves of a surrogate pair counts the whole pair.
 */
export function utf8Length(text: string, end = text.length): number {
  let n = 0;
  for (let i = 0; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** `text` cut into pieces of at most `max` UTF-8 bytes each, between code points. */
export function utf8Pieces(text: string, max = MAX_PIECE): string[] {
  const out: string[] = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const c = text.codePointAt(i)!;
    const units = c > 0xffff ? 2 : 1;
    const b = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (bytes + b > max) {
      out.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += b;
    i += units;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** What a text input's client says of the field (set_content_type, set_cursor_rectangle, set_surrounding_text). */
export interface FieldState {
  hint: number;
  purpose: number;
  /** Surface-local (units); null: the client did not say where its cursor is. */
  rect: Rect | null;
  surrounding: { text: string; cursor: number; anchor: number } | null;
}

/** The enabled text input, as the display shows it on a page: its surface (wl_surface) and its field. */
export interface EnabledInput extends FieldState {
  surface: Resource;
}

interface TextInput {
  res: Resource;
  /** The surface of its last enter; null: it has left (or never entered), its requests do nothing. */
  surface: Resource | null;
  /** commit requests so far: done's serial. */
  commits: number;
  enabled: boolean;
  field: FieldState;
  /** What the next commit applies: enable (true) or disable (false), and the state set since. */
  pending: { enable?: boolean } & Partial<FieldState>;
}

const blank = (): FieldState => ({ hint: 0, purpose: 0, rect: null, surrounding: null });

export class TextInputs {
  /** Each client's text inputs. */
  private readonly inputs = new Map<Client, Set<TextInput>>();
  /** The surface with the keyboard (wl_surface), whose client's text inputs have entered it. */
  private focused: Resource | null = null;
  /** The one text input enabled on the seat. */
  private active: TextInput | null = null;
  /** The enabled text input, or its state, changed. */
  private readonly changed: () => void;

  constructor(changed: () => void) {
    this.changed = changed;
  }

  /** zwp_text_input_manager_v3, bound. */
  bind(manager: Resource): void {
    manager.impl = {
      destroy: () => manager.destroy(),
      get_text_input: (res: Resource) => this.newInput(res),
    };
  }

  private newInput(res: Resource): void {
    const client = res.client;
    const t: TextInput = { res, surface: null, commits: 0, enabled: false, field: blank(), pending: {} };
    let set = this.inputs.get(client);
    if (!set) this.inputs.set(client, (set = new Set()));
    set.add(t);
    // Requests of one that is not entered (left, or never) do nothing; its commits still count.
    const entered = (f: () => void) => () => t.surface && f();
    res.impl = {
      destroy: () => res.destroy(),
      enable: entered(() => (t.pending = { enable: true })),
      disable: entered(() => (t.pending = { enable: false })),
      set_surrounding_text: (text: string, cursor: number, anchor: number) => t.surface && (t.pending.surrounding = { text, cursor, anchor }),
      set_content_type: (hint: number, purpose: number) => t.surface && Object.assign(t.pending, { hint, purpose }),
      set_cursor_rectangle: (x: number, y: number, width: number, height: number) => t.surface && (t.pending.rect = { x, y, width, height }),
      commit: () => this.apply(t),
    };
    res.onDestroy = () => {
      set.delete(t);
      if (!set.size) this.inputs.delete(client);
      this.disable(t);
    };
    // Its client has the keyboard already: it enters at once.
    const f = this.focused;
    if (f && f.client === client) this.enter(t, f);
  }

  private enter(t: TextInput, surface: Resource): void {
    t.surface = surface;
    t.enabled = false;
    t.field = blank();
    t.pending = {};
    t.res.post('enter', surface.id);
  }

  /** `t` is no longer enabled: the page hears of it if it was the seat's. */
  private disable(t: TextInput): void {
    t.enabled = false;
    t.field = blank();
    if (this.active !== t) return;
    this.active = null;
    this.changed();
  }

  /** zwp_text_input_v3.commit: what is pending applies (if `t` has entered). */
  private apply(t: TextInput): void {
    t.commits++;
    const p = t.pending;
    t.pending = {};
    if (!t.surface) return;
    if (p.enable === false) return this.disable(t);
    if (p.enable) {
      // Another is enabled on the seat: ignored.
      if (this.active && this.active !== t) return;
      t.enabled = true;
      t.field = blank();
      this.active = t;
    } else if (!t.enabled) return;
    const { enable, ...field } = p;
    Object.assign(t.field, field);
    this.changed();
  }

  /** The keyboard is on `surface` (a wl_surface) now, or none: the text inputs that had entered leave, its client's enter. */
  focus(surface: Resource | null): void {
    const old = this.focused;
    if (old === surface) return;
    this.focused = surface;
    if (old) {
      for (const t of this.inputs.get(old.client) ?? []) {
        if (t.surface !== old) continue;
        if (!old.destroyed) t.res.post('leave', old.id);
        t.surface = null;
        t.pending = {};
        this.disable(t);
      }
    }
    if (surface) for (const t of this.inputs.get(surface.client) ?? []) this.enter(t, surface);
  }

  /** The text input enabled on the seat (its surface and field), if any. */
  enabled(): EnabledInput | null {
    const t = this.active;
    return t?.surface ? { surface: t.surface, ...t.field } : null;
  }

  /**
   * The composing text, `text`, to the enabled text input, its cursor from UTF-16 index `begin` to `end` (begin = end:
   * a caret); '' ends it. Whether one is enabled.
   */
  preedit(text: string, begin: number, end: number): boolean {
    const t = this.active;
    if (!t) return false;
    t.res.post('preedit_string', text, utf8Length(text, begin), utf8Length(text, end));
    t.res.post('done', t.commits);
    return true;
  }

  /** `text` committed to the enabled text input (any composing text gone), in pieces if long. Whether one is enabled. */
  commit(text: string): boolean {
    const t = this.active;
    if (!t) return false;
    const pieces = utf8Pieces(text);
    // Nothing committed: done alone, which ends the composing text.
    if (!pieces.length) t.res.post('done', t.commits);
    for (const piece of pieces) {
      t.res.post('commit_string', piece);
      t.res.post('done', t.commits);
    }
    return true;
  }
}
