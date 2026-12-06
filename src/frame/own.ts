// In a frame's document, between the elements of its own over its screen (the serial bar, serial/page.ts) and the
// screen (display/page.ts). frame.js has no use for them: not in protocol.ts, which it bundles.

/**
 * The attribute of a frame's own elements over its screen, and the event one sends at the document to give the keyboard
 * back. While one has the keyboard, the screen has it not (away: web windows' pages may not take it), and does not tell
 * the embedder that a page of the box's took it. The screen takes the event (cancels it) and gives the keyboard back
 * where it was before one of them had it: to itself, where the display has it, or to the embedder's page.
 */
export const FRAME_OWN = 'data-h5box-own';
export const KEYBOARD_BACK = 'h5box-keyboard-back';
