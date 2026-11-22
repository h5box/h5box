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
