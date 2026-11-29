// The bounds of a file chooser's question (FileAsk, portal.ts), a module of their own: the portal (display.bus.js)
// and the shell's chooser share them without either bringing in the other.

/**
 * What a FileAsk holds at most, in UTF-8 bytes where it is text (the shell's chooser has the same, docs/display.md 会话总线
 * 与 portal). What a program asks past them is let go, not refused: filters, patterns and types past their number and
 * patterns or types past theirs dropped; a title, label, filter's name or `app` cut (at a character's start; the bus
 * cuts strings of a request on the wire, before decoding them); a `currentName` or `currentFolder` past theirs not given.
 * An answer past `paths` (in number, or a path's bytes) is none (checkAnswer, pick.ts): a cancel, the request answered 1,
 * logged; one whose Response a message cannot hold ends the request 2, logged.
 */
export const FILE_ASK_LIMITS = {
  filters: 256,
  /** Patterns of a filter, and as many MIME types. */
  patterns: 256,
  pattern: 255,
  text: 1024,
  name: 255,
  path: 4096,
  /** Paths of an answer, and files of SaveFiles. */
  paths: 4096,
};
