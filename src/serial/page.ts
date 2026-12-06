// The page's side of the serial ports (docs/serial.md), loaded when it is first needed (serial.page.js): what the
// desktop's "Connect a serial device…" does once the user has chosen a port, and the bar a frame's document shows
// to get the user's click for box.serial.request() of the embedding page (whose own click does not reach it).

import type { FrameReply } from '../frame/protocol.ts';
import type { PortIdentity, SerialPortInfo } from './port.ts';

const WORDS = {
  zh: { connected: '串口设备已连接：{path}', failed: '串口设备没有连上', denied: "这个页面不许用串口：frame 要加 allow: ['serial']", ask: '这个页面要连接一个串口设备', choose: '选择设备…', cancel: '取消' },
  en: { connected: 'Serial device connected: {path}', failed: 'The serial device was not connected', denied: "This page may not use serial devices: a frame needs allow: ['serial']", ask: 'This page wants to connect a serial device', choose: 'Choose a device…', cancel: 'Cancel' },
};
const words = (lang: string): (typeof WORDS)['en'] => WORDS[/^zh\b/i.test(lang) ? 'zh' : 'en'];
const hex4 = (n: number): string => n.toString(16).padStart(4, '0');

/** The browser's part that is used here. */
interface Chosen {
  getInfo(): PortIdentity;
}
type WebSerial = { requestPort(options?: unknown): Promise<Chosen> };
const web = (): WebSerial | undefined => (navigator as unknown as { serial?: WebSerial }).serial;
/** Whether this document may use it: a frame not given allow: ['serial'] has navigator.serial all the same, and its chooser fails. */
const allowed = (): boolean => (document as { featurePolicy?: { allowsFeature(feature: string): boolean } }).featurePolicy?.allowsFeature('serial') !== false;

/**
 * The desktop's "Connect a serial device…": the browser's chooser (in the user's click, which lasts the moment this
 * script took to load); once the user chose a port, the box takes it (`call`: the display's call `serial`, with what
 * the port says of itself) and the desktop says where it is (`say`). A chooser the user closed says nothing.
 */
export async function connect(call: (op: 'serial', chosen: PortIdentity) => Promise<unknown>, say: (text: string, detail?: string, title?: string) => void, lang: string): Promise<void> {
  const w = words(lang);
  if (!allowed()) return say(w.failed, w.denied);
  try {
    const chosen = (await web()!.requestPort()).getInfo();
    const port = (await call('serial', chosen)) as SerialPortInfo | null;
    if (!port) return say(w.failed);
    say(w.connected.replace('{path}', port.path), port.usbVendorId === undefined ? '' : `USB ${hex4(port.usbVendorId)}:${hex4(port.usbProductId ?? 0)}`);
  } catch (err) {
    // NotFoundError: the user closed the chooser.
    if ((err as Error)?.name !== 'NotFoundError') say(w.failed, '', String((err as Error)?.message ?? err));
  }
}

/** A frame's request for a port (frame/protocol.ts FrameRequest 'serial'), and where its answer goes (FrameReply 'serial'). */
interface PickRequest {
  id: number;
  options?: unknown;
}

/**
 * In a frame's document: a bar over its top that asks the user to choose a port, for the embedding page's
 * box.serial.request(), whose own click does not reach this document. Answers on `reply` with what the port chosen
 * says of itself, or with the chooser's error (NotFoundError if the user chose none, or pressed Cancel). The bar takes
 * the keyboard; answered with it there, it gives it back where it was, once the chooser is closed: to the element of
 * this document that had it, else to the embedding page (`taken`, without an epoch: display/page.ts ownFocus()).
 */
export function pick(request: PickRequest, reply: { postMessage(message: unknown): void }): void {
  const w = words(navigator.language);
  const serial = web();
  const answer = (port: PortIdentity | null, error?: unknown): void => reply.postMessage({ type: 'serial', id: request.id, ...(port ? { port } : { error: String(error) }) });
  if (!serial) return answer(null, 'NotSupportedError: no Web Serial in the frame');
  // Not given allow: ['serial']: the chooser would only fail, so the user is not asked.
  if (!allowed()) return answer(null, "NotAllowedError: the frame may not use Web Serial: boot it with frame: { allow: ['serial'] }");
  const bar = document.createElement('div');
  bar.setAttribute('role', 'alertdialog');
  bar.style.cssText =
    'position:fixed;inset:0 0 auto 0;z-index:2147483647;box-sizing:border-box;min-height:3em;padding:6px 12px;display:flex;gap:10px;align-items:center;justify-content:center;' +
    'background:#1f2126;color:#f1f3f6;font:14px/1.3 system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 2px 8px rgb(0 0 0 / 40%)';
  let back = document.hasFocus() ? document.activeElement : null;
  while (back?.shadowRoot?.activeElement) back = back.shadowRoot.activeElement;
  const button = (label: string, run: () => unknown): HTMLButtonElement => {
    const b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = 'font:inherit;padding:4px 12px;border-radius:4px;border:1px solid #6aa8ff;background:transparent;color:inherit;cursor:pointer';
    b.addEventListener('click', () => {
      const had = bar.contains(document.activeElement);
      bar.remove();
      void Promise.resolve(run()).finally(() => had && (back ? (back as HTMLElement).focus({ preventScroll: true }) : reply.postMessage({ type: 'keyboard', is: 'taken' } satisfies FrameReply)));
    });
    return b;
  };
  // In the click: the chooser needs the gesture.
  const choose = button(w.choose, () =>
    serial.requestPort(request.options).then(
      (port) => answer(port.getInfo()),
      (err) => answer(null, err),
    ),
  );
  choose.style.background = '#6aa8ff';
  choose.style.color = '#10131a';
  bar.append(w.ask, choose, button(w.cancel, () => answer(null, 'NotFoundError: No port selected by the user.')));
  document.body.append(bar);
  choose.focus();
}
