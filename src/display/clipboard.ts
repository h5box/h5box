// The clipboard (wl_data_device_manager, docs/display.md): the selection, which the client with the keyboard sets
// to a data source of its own (the types it offers, and the bytes of one sent through a pipe it is given when a
// client asks), or the host sets to text (box.display.writeClipboard(), a paste on the page). The client with the
// keyboard is offered it (a wl_data_offer of each data device) when it gets the keyboard and when it changes. The
// host reads it as text (readClipboard(), a copy to the page). Drag and drop is not done: a drag's source is
// cancelled at once.

import type { Client, Resource } from './client.ts';
import type { DisplayHost, FileHandle } from './host.ts';
import { ERR } from './protocol.ts';
import { INTERFACES } from './wire.ts';

/** The types of text the host offers, and reads from a client in this order of preference. */
export const TEXT_TYPES = ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain', 'TEXT', 'STRING'];
/** The most text the host reads from a client's selection. */
export const MAX_TEXT = 16 << 20;
/** How long a client may take to write the next part of its selection, or to read the next part of the host's. */
export const TRANSFER_MS = 5000;
/** Types a data source may offer; more are not kept. */
const MAX_TYPES = 64;
/** wl_data_device_manager.dnd_action: the bits there are. */
const DND_ACTIONS = 7;

/** A client's data source: the types it offers; whether it was used (for a selection or a drag) and asked for drag and drop. */
interface Source {
  res: Resource;
  types: string[];
  used: boolean;
  dnd: boolean;
}

/** The selection: a client's data source, or the host's text. */
type Selection = Source | { text: string };

/** A failure of the host's call, with its errno (as DisplayError, which this module does not load). */
const failure = (errno: number, message: string): Error => Object.assign(new Error(message), { errno });

export class Clipboard {
  private selection: Selection | null = null;
  private readonly sources = new WeakMap<Resource, Source>();
  /** Each client's data devices. */
  private readonly devices = new Map<Client, Set<Resource>>();
  private readonly host: DisplayHost;
  /** The client with the keyboard, which alone may set the selection and is offered it. */
  private readonly focused: () => Client | null;
  /** The client with the keyboard set the selection to a source with text. */
  private readonly copied: () => void;

  constructor(host: DisplayHost, focused: () => Client | null, copied: () => void) {
    this.host = host;
    this.focused = focused;
    this.copied = copied;
  }

  /** wl_data_device_manager, bound. */
  bind(manager: Resource): void {
    manager.impl = {
      create_data_source: (res: Resource) => this.newSource(res),
      get_data_device: (res: Resource) => this.newDevice(res),
    };
  }

  private newSource(res: Resource): void {
    const source: Source = { res, types: [], used: false, dnd: false };
    this.sources.set(res, source);
    res.impl = {
      offer: (type: string) => source.types.length < MAX_TYPES && !source.types.includes(type) && source.types.push(type),
      destroy: () => res.destroy(),
      set_actions: (actions: number) => {
        if (actions & ~DND_ACTIONS) res.fail(ERR.dataSource.invalidActionMask, `invalid drag-and-drop actions ${actions}`);
        source.dnd = true;
      },
    };
    // Gone, it is no longer the selection (the client with the keyboard hears there is none).
    res.onDestroy = () => this.selection === source && this.set(null);
  }

  private newDevice(res: Resource): void {
    const client = res.client;
    let set = this.devices.get(client);
    if (!set) this.devices.set(client, (set = new Set()));
    set.add(res);
    res.onDestroy = () => {
      set.delete(res);
      if (!set.size) this.devices.delete(client);
    };
    res.impl = {
      start_drag: (source: Resource | null) => {
        const s = source && this.use(res, source);
        s?.res.post('cancelled');
      },
      set_selection: (source: Resource | null) => {
        const s = source && this.use(res, source);
        if (s?.dnd) s.res.fail(ERR.dataSource.invalidSource, 'a source for drag and drop cannot be the selection');
        // Only the client with the keyboard: another's source is cancelled, the selection stays.
        if (this.focused() !== client) s?.res.post('cancelled');
        else this.set(s);
      },
      release: () => res.destroy(),
    };
    if (this.focused() === client) this.offer(client, [res]);
  }

  /** A source given to a device: used from now on, once only. */
  private use(device: Resource, res: Resource): Source {
    const s = this.sources.get(res)!;
    if (s.used) device.fail(ERR.dataDevice.usedSource, 'the source was used already');
    s.used = true;
    return s;
  }

  /** The selection is `s` from now on: the source it replaces is cancelled, the client with the keyboard offered it. */
  private set(s: Selection | null): void {
    const old = this.selection;
    if (old && 'res' in old && old !== s) old.res.post('cancelled');
    this.selection = s;
    const client = this.focused();
    if (client) this.offer(client);
    if (s && 'res' in s && this.textType(s)) this.copied();
  }

  /** The client with the keyboard is now `client`: it is offered the selection (before the keyboard enters). */
  focus(client: Client): void {
    this.offer(client);
  }

  /** Offers the selection to `client`'s data devices (all, or `devices`): a new wl_data_offer each, with the types, or none. */
  private offer(client: Client, devices: Iterable<Resource> = this.devices.get(client) ?? []): void {
    const s = this.selection;
    for (const d of devices) {
      if (!s) {
        d.post('selection', null);
        continue;
      }
      const offer = client.createServer(INTERFACES.get('wl_data_offer')!, d.version);
      offer.impl = {
        receive: (type: string, fd: FileHandle) => this.receive(s, type, fd),
        destroy: () => offer.destroy(),
        finish: () => offer.fail(ERR.dataOffer.invalidFinish, 'finish: the offer is not of a drag and drop'),
        set_actions: () => offer.fail(ERR.dataOffer.invalidOffer, 'set_actions: the offer is not of a drag and drop'),
      };
      d.post('data_offer', offer.id);
      for (const t of 'res' in s ? s.types : TEXT_TYPES) offer.post('offer', t);
      d.post('selection', offer.id);
    }
  }

  /**
   * A client asks an offer of `s` for its bytes as `type`, into `fd`: its source is asked to write them there
   * (wl_data_source.send), the host's text is written; with the source gone, `fd` is closed (no bytes).
   */
  private receive(s: Selection, type: string, fd: FileHandle): void {
    if ('text' in s) {
      void this.host.writeAll(fd, new TextEncoder().encode(s.text), TRANSFER_MS).finally(() => this.host.release(fd));
    } else if (!s.res.destroyed) {
      s.res.post('send', type, fd);
      s.res.client.releaseAfterSend(fd);
    } else this.host.release(fd);
  }

  /** The text type a source offers that the host reads it as, if any. */
  private textType(s: Source): string | undefined {
    for (const t of TEXT_TYPES) {
      const found = s.types.find((x) => x.toLowerCase() === t.toLowerCase());
      if (found) return found;
    }
    return undefined;
  }

  /**
   * The selection's text: null if there is none or it offers no text. A client's is read through a pipe until it
   * closes it (what it wrote, if it goes midway); ETIMEDOUT if it writes nothing for TRANSFER_MS, EFBIG past MAX_TEXT.
   */
  async read(): Promise<string | null> {
    const s = this.selection;
    if (!s) return null;
    if ('text' in s) return s.text;
    const type = this.textType(s);
    if (!type) return null;
    const { read, write } = this.host.pipe();
    s.res.post('send', type, write);
    s.res.client.releaseAfterSend(write);
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const b = await this.host.readSome(read, 1 << 16, TRANSFER_MS);
        if (!b) throw failure(110, `ETIMEDOUT: the program of the selection wrote nothing for ${TRANSFER_MS / 1000} s`);
        if (!b.byteLength) break;
        if ((size += b.byteLength) > MAX_TEXT) throw failure(27, `EFBIG: the selection is larger than ${MAX_TEXT >> 20} MiB`);
        parts.push(b);
      }
    } finally {
      this.host.release(read);
    }
    const bytes = new Uint8Array(size);
    parts.reduce((at, b) => (bytes.set(b, at), at + b.byteLength), 0);
    return new TextDecoder(type === 'STRING' ? 'latin1' : 'utf-8').decode(bytes);
  }

  /** The host's text as the selection (offered as TEXT_TYPES). */
  write(text: string): void {
    this.set({ text });
  }
}
