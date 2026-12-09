// The display (docs/display.md): dist/display.js, which the kernel loads when the embedder enables the display
// (kernel/display.ts), or an import under Node.

export { Display, DisplayError, type Capture, type DisplayInfo, type DisplayOptions, type InputEvent, type InputOptions, type WebAsk, type WindowChange, type WindowInfo, type WindowState } from './display.ts';
export type { AgentActivity, Operator } from './arbiter.ts';
export type { PickAnswer, PickFilter, PickKind, PickOptions } from './pick.ts';
export type { BoxFiles, ClientConnection, DisplayHost, FileHandle, FilePlace, GpuLink, Listener, PlaceSpace } from './host.ts';
export type { FileAnswer, FileAsk, FileAskEvent, FileFilter } from './portal.ts';
export type { ScreenInit } from './screen.ts';
