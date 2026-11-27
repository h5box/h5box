// Keys and buttons by name: KeyboardEvent.code (what a page's key events carry) to the Linux input event code
// Wayland's wl_keyboard.key and wl_pointer.button send (linux/input-event-codes.h).

const LETTERS = 'QWERTYUIOP ASDFGHJKL ZXCVBNM';
const LETTER_START = [16, 30, 44];

/** The evdev code of each KeyboardEvent.code this knows. */
export const KEY_CODES: Record<string, number> = (() => {
  const keys: Record<string, number> = {
    Escape: 1, Minus: 12, Equal: 13, Backspace: 14, Tab: 15, BracketLeft: 26, BracketRight: 27, Enter: 28, ControlLeft: 29,
    Semicolon: 39, Quote: 40, Backquote: 41, ShiftLeft: 42, Backslash: 43, Comma: 51, Period: 52, Slash: 53, ShiftRight: 54,
    AltLeft: 56, Space: 57, CapsLock: 58, F11: 87, F12: 88, IntlBackslash: 86, ControlRight: 97, AltRight: 100, Home: 102,
    ArrowUp: 103, PageUp: 104, ArrowLeft: 105, ArrowRight: 106, End: 107, ArrowDown: 108, PageDown: 109, Insert: 110,
    Delete: 111, MetaLeft: 125, MetaRight: 126, ContextMenu: 127, NumLock: 69, ScrollLock: 70, PrintScreen: 99, Pause: 119,
    NumpadMultiply: 55, NumpadSubtract: 74, NumpadAdd: 78, NumpadDecimal: 83, NumpadEnter: 96, NumpadDivide: 98,
    NumpadEqual: 117,
  };
  [82, 79, 80, 81, 75, 76, 77, 71, 72, 73].forEach((code, d) => (keys[`Numpad${d}`] = code));
  LETTERS.split(' ').forEach((row, r) => [...row].forEach((c, i) => (keys[`Key${c}`] = LETTER_START[r] + i)));
  for (let d = 1; d <= 9; d++) keys[`Digit${d}`] = d + 1;
  keys.Digit0 = 11;
  for (let f = 1; f <= 10; f++) keys[`F${f}`] = 58 + f;
  return keys;
})();

export const BUTTON_CODES: Record<string, number> = { left: 0x110, right: 0x111, middle: 0x112, side: 0x113, extra: 0x114 };

const PLAIN: Record<string, string> = { ' ': 'Space', '\n': 'Enter', '\t': 'Tab', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', '`': 'Backquote', ',': 'Comma', '.': 'Period', '/': 'Slash' };
const SHIFTED: Record<string, string> = { _: 'Minus', '+': 'Equal', '{': 'BracketLeft', '}': 'BracketRight', '|': 'Backslash', ':': 'Semicolon', '"': 'Quote', '~': 'Backquote', '<': 'Comma', '>': 'Period', '?': 'Slash', '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', $: 'Digit4', '%': 'Digit5', '^': 'Digit6', '&': 'Digit7', '*': 'Digit8', '(': 'Digit9', ')': 'Digit0' };

/** The key (KeyboardEvent.code) that types character `ch` on the display's US keymap, and whether with Shift; null: none does. */
export function keyFor(ch: string): { code: string; shift: boolean } | null {
  if (/^[a-z]$/.test(ch)) return { code: `Key${ch.toUpperCase()}`, shift: false };
  if (/^[A-Z]$/.test(ch)) return { code: `Key${ch}`, shift: true };
  if (/^[0-9]$/.test(ch)) return { code: `Digit${ch}`, shift: false };
  if (Object.hasOwn(PLAIN, ch)) return { code: PLAIN[ch], shift: false };
  return Object.hasOwn(SHIFTED, ch) ? { code: SHIFTED[ch], shift: true } : null;
}

/** Text an agent's input types key by key, as a keyboard does: printable ASCII alone (no control characters). */
export const VISIBLE_ASCII = /^[\x20-\x7e]+$/;

/**
 * Key events typing `text` on the US keymap (Shift around a shifted character; with `capsLock`, around a letter that
 * is not one), or null when a character has no key.
 */
export function typedKeys(text: string, capsLock = false): { type: 'key'; key: string; pressed: boolean }[] | null {
  const out: { type: 'key'; key: string; pressed: boolean }[] = [];
  for (const ch of text) {
    const k = keyFor(ch);
    if (!k) return null;
    const shift = k.shift !== (capsLock && /^[a-z]$/i.test(ch));
    if (shift) out.push({ type: 'key', key: 'ShiftLeft', pressed: true });
    out.push({ type: 'key', key: k.code, pressed: true }, { type: 'key', key: k.code, pressed: false });
    if (shift) out.push({ type: 'key', key: 'ShiftLeft', pressed: false });
  }
  return out;
}
