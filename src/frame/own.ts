// In a frame's document, between the elements of its own over its screen (the serial bar, serial/page.ts) and the
// screen (display/page.ts). frame.js has no use for them: not in protocol.ts, which it bundles.

/**
 * The attribute of a frame's own elements over its screen, and the event one sends at the element it gives the keyboard
 * back to. While one has the keyboard, the screen has it not (away: web windows' pages may not take it), and does not
 * tell the embedder that a page of the box's took it. An element of the screen's that hears the event (cancels it) is
 * the screen's way back: it takes the keyboard where the display has it.
 */
export const FRAME_OWN = 'data-h5box-own';
export const KEYBOARD_BACK = 'h5box-keyboard-back';
