import type { EventEmitter } from 'node:events';

export const PROTOCOL_VERSION: 1;

export const SizeHint: {
  readonly None: 0;
  readonly Min: 1;
  readonly Max: 2;
  readonly Fixed: 3;
};
export type SizeHintValue = (typeof SizeHint)[keyof typeof SizeHint];

export type AppErrorCode =
  | 'EINVAL'
  | 'ENOENT'
  | 'EACCES'
  | 'EOPNOTSUPP'
  | 'EBUSY'
  | 'EEXIST'
  | 'ECLOSED'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_HELLO'
  | 'NO_DISPLAY'
  | 'UNKNOWN_METHOD'
  | 'INTERNAL';

export type AppMenuItem =
  | { type: 'action'; id: string; title: string; disabled?: boolean }
  | { type: 'submenu'; title: string; items: AppMenuItem[]; disabled?: boolean }
  | { type: 'separator' };

export interface AppDragRegion {
  easyDrag?: boolean;
  selector?: string;
  directOnly?: boolean;
}

export interface PickFileFilter {
  name: string;
  patterns?: string[];
  mimes?: string[];
}

export interface PickFileOptions {
  kind?: 'open' | 'save' | 'folder';
  multiple?: boolean;
  title?: string;
  acceptLabel?: string;
  currentFolder?: string;
  currentName?: string;
  filters?: PickFileFilter[];
}

export interface PickFileResult {
  cancel?: boolean;
  paths?: string[];
}

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  state: string;
  hidden: boolean;
  focused: boolean;
  url: string;
}

export interface WindowSummary extends WindowBounds {
  uid: string;
  displayId: number | null;
  title: string;
}

export interface WebviewOptions {
  debug?: boolean;
  uid?: string;
  title?: string;
  url?: string;
  html?: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  resizable?: boolean;
  frameless?: boolean;
  easyDrag?: boolean;
  dragSelector?: string;
  dragDirectOnly?: boolean;
  dragRegion?: AppDragRegion | null;
  menu?: AppMenuItem[];
  hidden?: boolean;
  minimized?: boolean;
  maximized?: boolean;
  fullscreen?: boolean;
  focus?: boolean;
  askClose?: boolean;
  backgroundColor?: string;
  appId?: string;
  client?: AppClient;
  socketPath?: string;
}

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly supportedVersions?: number[];
  constructor(code: AppErrorCode, message: string, supportedVersions?: number[]);
}

export class AppClient extends EventEmitter {
  readonly socketPath: string;
  protocolVersion: number | null;
  capabilities: string[];
  constructor(options?: { socketPath?: string; appId?: string; protocolVersion?: number });
  connect(): Promise<{ protocolVersion: number; capabilities: string[] }>;
  rpc<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  notify(method: string, params?: Record<string, unknown>): void;
  listWindows(): Promise<WindowSummary[]>;
  readClipboard(): Promise<string | null>;
  writeClipboard(text: string): Promise<void>;
  close(): void;
}

export class Webview extends EventEmitter {
  readonly uid: string;
  readonly isDebug: boolean;
  constructor(debugOrOptions?: boolean | WebviewOptions, target?: unknown);
  title(v: string): Promise<void>;
  setTitle(v: string): Promise<void>;
  size(width: number, height: number, hints?: SizeHintValue): Promise<void>;
  setSize(width: number, height: number, hints?: SizeHintValue): Promise<void>;
  navigate(url: string): Promise<void>;
  html(v: string): Promise<void>;
  setHtml(v: string): Promise<void>;
  init(js: string): Promise<void>;
  eval<T = unknown>(js: string): Promise<T>;
  evalAsync<T = unknown>(js: string): Promise<T>;
  bind<T = unknown>(name: string, fn: (w: Webview, ...args: unknown[]) => T | Promise<T>): Promise<void>;
  bindRaw(name: string, fn: (w: Webview, reqJson: string) => [number, string] | Promise<[number, string]>): Promise<void>;
  unbind(name: string): Promise<void>;
  dispatch(fn: (w: Webview) => void): void;
  open(): Promise<WindowSummary>;
  start(): Promise<void>;
  run(): Promise<void>;
  show(): Promise<void>;
  terminate(): Promise<void>;
  destroy(): Promise<void>;
  close(): Promise<void>;
  frameless(on: boolean): this;
  setDragRegion(region: AppDragRegion | null): Promise<void>;
  setMenu(items: AppMenuItem[]): Promise<void>;
  move(x: number, y: number): Promise<void>;
  minimize(): Promise<void>;
  maximize(): Promise<void>;
  restore(): Promise<void>;
  fullscreen(on?: boolean): Promise<void>;
  focus(): Promise<void>;
  hide(): Promise<void>;
  getBounds(): Promise<WindowBounds>;
  capturePage(): Promise<Buffer>;
  pickFile(options?: PickFileOptions): Promise<PickFileResult>;
  openFileDialog(options?: Omit<PickFileOptions, 'kind'>): Promise<string[] | null>;
  saveFileDialog(options?: Omit<PickFileOptions, 'kind'>): Promise<string | null>;
  selectFolderDialog(options?: Omit<PickFileOptions, 'kind'>): Promise<string | null>;
  confirmDialog(title: string, message: string, options?: { okLabel?: string; cancelLabel?: string }): Promise<boolean>;
  messageDialog(title: string, message: string, options?: { kind?: 'info' | 'warning' | 'error'; okLabel?: string }): Promise<void>;
  readClipboard(): Promise<string | null>;
  writeClipboard(text: string): Promise<void>;
  listWindows(): Promise<WindowSummary[]>;
  get unsafeHandle(): string | null;
  get unsafeWindowHandle(): number | null;
}

export default Webview;
