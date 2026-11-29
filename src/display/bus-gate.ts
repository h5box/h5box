// The session bus's socket, while the bus itself (dbus-wire.ts, bus.ts, portal.ts: display.bus.js) is not loaded: the
// display listens at $XDG_RUNTIME_DIR/bus from its start and gives DBUS_SESSION_BUS_ADDRESS, and loads the bus only when
// the first connection comes (DisplayHost.loadBus). What the display says before that (a page attached, who hears the
// questions) is kept and given to the portal first; connections that come while it loads wait, in order. A load that
// fails closes them, logged; the next connection tries again.

import type { ClientConnection, DisplayHost, Listener } from './host.ts';
import type { FileAskEvent, SessionBus, Windows } from './portal.ts';

export class BusGate {
  private bus: SessionBus | null = null;
  /** Connections that came while it loads (null: not loading). */
  private waiting: ClientConnection[] | null = null;
  /** A page attached; who hears the questions. */
  page = false;
  tell: ((event: FileAskEvent) => void) | null = null;

  constructor(listener: Listener, host: DisplayHost, windows: Windows, log: (message: string) => void) {
    void (async () => {
      for (;;) {
        const conn = await listener.accept();
        if (this.bus) this.bus.serve(conn);
        else if (this.waiting) this.waiting.push(conn);
        else {
          const waiting = (this.waiting = [conn]);
          host.loadBus().then(
            (m) => {
              this.waiting = null;
              this.bus = m.sessionBus(host, windows, log);
              this.set(this.page, this.tell);
              for (const c of waiting) this.bus.serve(c);
            },
            (err) => {
              this.waiting = null;
              log(`bus: display.bus.js could not be loaded: ${err}`);
              for (const c of waiting) c.close();
            },
          );
        }
      }
    })();
  }

  /** Whether a page shows the display (the portal takes its name while one does), and who hears the questions. */
  set(page: boolean, tell: ((event: FileAskEvent) => void) | null): void {
    this.page = page;
    this.tell = tell;
    const portal = this.bus?.portal;
    if (!portal) return;
    if (page) portal.attach();
    else portal.detach();
    portal.watch(tell);
  }

  answer(ask: number, reply: unknown): void {
    this.bus?.portal.answer(ask, reply);
  }
}
