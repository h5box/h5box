// wl_data_device and ext_data_control_device_v1 share one clipboard selection (docs/display.md).
// The host puts text and bytes into it. A client offers types and writes the bytes of one into a pipe when asked.
// The client with the keyboard is offered the selection when it gets the keyboard and when the selection changes.
// Devices using data control receive all changes. Only the process with the keyboard can copy text to the page.
// A drag of a client's own is cancelled at once (drags from outside the box: dnd.ts).

import type { Client, Resource } from './client.ts';
import type { DisplayHost, FileHandle } from './host.ts';
import { ERR } from './protocol.ts';
import { INTERFACES } from './wire.ts';

/** The types of text the host offers, and reads from a client in this order of preference. */
export const TEXT_TYPES = ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain', 'TEXT', 'STRING'];
/** The most text the host reads from a client's selection. */
export const MAX_TEXT = 16 << 20;
/** The most bytes of another type the host reads from a client's selection, or takes from the page's paste (an image). */
export const MAX_DATA = 64 << 20;
/** How long a client may take to write the next part of its selection, or to read the next part of the host's. */
export const TRANSFER_MS = 5000;
/** Types a data source may offer, or the host's selection have; more are not kept (the host's: EINVAL). */
export const MAX_TYPES = 64;
/** A Blob of the host's goes into a client's pipe this much at a time (read from it as it goes). */
const PIECE = 1 << 20;
/** wl_data_device_manager.dnd_action: the bits there are. */
const DND_ACTIONS = 7;

/** A client's data source: the types it offers; whether it was used (for a selection or a drag) and asked for drag and drop. */
interface Source {
  res: Resource;
  types: string[];
  used: boolean;
  dnd: boolean;
}

/** Data of the host's, by type: bytes, or a Blob read only when a client asks (a pasted image). */
export type HostData = Map<string, Uint8Array | Blob>;

/** The selection: a client's data source, or the host's data. */
type Selection = Source | { data: HostData };

/** `text` as the host offers it: as each of TEXT_TYPES (the same bytes, UTF-8). */
export function textData(text: string, data: HostData = new Map()): HostData {
  const bytes = new TextEncoder().encode(text);
  for (const t of TEXT_TYPES) data.set(t, bytes);
  return data;
}

/** A failure of the host's call, with its errno (as DisplayError, which this module does not load). */
const failure = (errno: number, message: string): Error => Object.assign(new Error(message), { errno });

/** What writeClipboard() takes, as the host's data: text (textData()), or bytes by type (a Blob, or text as UTF-8); EINVAL otherwise. */
export function hostData(v: unknown): HostData {
  if (typeof v === 'string') return textData(v);
  const entries = v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype ? Object.entries(v) : [];
  if (!entries.length || entries.length > MAX_TYPES) throw failure(22, `writeClipboard: neither text nor 1 to ${MAX_TYPES} types with their bytes`);
  const data: HostData = new Map();
  for (const [type, bytes] of entries) {
    if (!type || type.length > 255 || [...type].some((c) => c < ' ')) throw failure(22, `writeClipboard: not a type: ${JSON.stringify(type)}`);
    if (typeof bytes === 'string') data.set(type, new TextEncoder().encode(bytes));
    else if (bytes instanceof Uint8Array || bytes instanceof Blob) data.set(type, bytes);
    else throw failure(22, `writeClipboard: the bytes of ${type} are not a Uint8Array, a Blob or text`);
  }
  return data;
}

export class Clipboard {
  private selection: Selection | null = null;
  private selectionVersion = 0;
  private readonly sources = new WeakMap<Resource, Source>();
  /** Each client's wl_data_device objects, used for drag and drop as well as the selection. */
  private readonly devices = new Map<Client, Set<Resource>>();
  private readonly controls = new Set<Resource>();
  private readonly host: DisplayHost;
  /** The client with the keyboard, which receives wl_data_device offers. */
  private readonly focused: () => Client | null;
  /** The process with the keyboard set the selection to a source with text. */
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

  /** ext_data_control_manager_v1, bound. */
  bindControl(manager: Resource): void {
    manager.impl = {
      create_data_source: (res: Resource) => this.newSource(res, true),
      get_data_device: (res: Resource) => this.newControl(res),
      destroy: () => manager.destroy(),
    };
  }

  private newSource(res: Resource, control = false): void {
    const source: Source = { res, types: [], used: false, dnd: false };
    this.sources.set(res, source);
    res.impl = {
      offer: (type: string) => {
        if (control && source.used) res.fail(ERR.dataControlSource.invalidOffer, 'a selected source cannot offer more types');
        if (source.types.length < MAX_TYPES && !source.types.includes(type)) source.types.push(type);
      },
      destroy: () => res.destroy(),
    };
    if (!control) res.impl.set_actions = (actions: number) => {
      if (actions & ~DND_ACTIONS) res.fail(ERR.dataSource.invalidActionMask, `invalid drag-and-drop actions ${actions}`);
      source.dnd = true;
    };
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
        const s = this.use(res, source, ERR.dataDevice.usedSource);
        s?.res.post('cancelled');
      },
      set_selection: (source: Resource | null) => {
        const s = this.use(res, source, ERR.dataDevice.usedSource);
        if (s?.dnd) s.res.fail(ERR.dataSource.invalidSource, 'a source for drag and drop cannot be the selection');
        // Only the client with the keyboard: another's source is cancelled, the selection stays.
        if (this.focused() !== client) s?.res.post('cancelled');
        else this.set(s, true);
      },
      release: () => res.destroy(),
    };
    if (this.focused() === client) this.offer([res]);
  }

  private newControl(res: Resource): void {
    this.controls.add(res);
    res.onDestroy = () => this.controls.delete(res);
    res.impl = {
      set_selection: (source: Resource | null) => {
        const s = this.use(res, source, ERR.dataControlDevice.usedSource);
        this.set(s, this.focused()?.pid === res.client.pid);
      },
      destroy: () => res.destroy(),
      // A compositor without a primary selection ignores set_primary_selection.
    };
    this.offer([res]);
  }

  /** A source given to a device: used from now on, once only. */
  private use(device: Resource, res: Resource | null, usedSource: number): Source | null {
    if (!res) return null;
    const s = this.sources.get(res)!;
    if (s.used) device.fail(usedSource, 'the source was used already');
    s.used = true;
    return s;
  }

  /** Replaces the selection and announces it to the client with the keyboard and to data control devices. */
  private set(s: Selection | null, copyToPage = false): void {
    const old = this.selection;
    if (old && 'res' in old && old !== s) old.res.post('cancelled');
    this.selection = s;
    const version = ++this.selectionVersion;
    const client = this.focused();
    if (client) this.focus(client);
    if (this.selectionVersion !== version) return;
    this.offer(this.controls);
    if (copyToPage && this.selectionVersion === version && s && 'res' in s && this.textType(s)) this.copied();
  }

  /** The client with the keyboard is now `client`: it is offered the selection (before the keyboard enters). */
  focus(client: Client): void {
    const devices = this.devices.get(client);
    if (devices) this.offer(devices);
  }

  /** Sends a new offer with its types, or an empty selection, to each device. */
  private offer(devices: Iterable<Resource>): void {
    const version = this.selectionVersion;
    for (const d of devices) {
      // Dropping a recipient may destroy the selection's source and announce its removal.
      if (version !== this.selectionVersion) return;
      if (d.client.dead) continue;
      try {
        this.offerTo(d);
        // Apply the connection's outgoing limit during a broadcast to multiple devices.
        d.client.flush();
      } catch (err) {
        d.client.failWith(err);
      }
    }
  }

  private offerTo(device: Resource): void {
    const selection = this.selection;
    if (!selection) return device.post('selection', null);
    const control = device.iface.name === 'ext_data_control_device_v1';
    const iface = INTERFACES.get(control ? 'ext_data_control_offer_v1' : 'wl_data_offer')!;
    const offer = device.client.createServer(iface, device.version);
    offer.impl.destroy = () => offer.destroy();
    if (control) {
      // A replaced offer is inert even if the client has kept it alive.
      const version = this.selectionVersion;
      offer.impl.receive = (type: string, fd: FileHandle) => {
        const current = this.selection;
        if (current && version === this.selectionVersion) this.receive(current, type, fd);
        else this.host.release(fd);
      };
    } else {
      const s = selection;
      offer.impl.receive = (type: string, fd: FileHandle) => this.receive(s, type, fd);
      offer.impl.finish = () => offer.fail(ERR.dataOffer.invalidFinish, 'finish: the offer is not of a drag and drop');
      offer.impl.set_actions = () => offer.fail(ERR.dataOffer.invalidOffer, 'set_actions: the offer is not of a drag and drop');
    }
    device.post('data_offer', offer.id);
    for (const t of 'res' in selection ? selection.types : selection.data.keys()) offer.post('offer', t);
    device.post('selection', offer.id);
  }

  /**
   * A client asks an offer of `s` for its bytes as `type`, into `fd`: its source is asked to write them there
   * (send), the host's are written; with the source gone, `fd` is closed (no bytes).
   */
  private receive(s: Selection, type: string, fd: FileHandle): void {
    if ('data' in s) void give(this.host, s.data.get(type), fd);
    else if (!s.res.destroyed) {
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
    const type = 'data' in s ? TEXT_TYPES.find((t) => s.data.has(t)) : this.textType(s);
    if (!type) return null;
    const bytes = 'data' in s ? await bytesOf(s.data.get(type)!) : await this.pull(s, type, MAX_TEXT);
    return new TextDecoder(type === 'STRING' ? 'latin1' : 'utf-8').decode(bytes);
  }

  /**
   * The selection's bytes as `type` (the host's own, or as a client's source offers it, read as read() does: EFBIG
   * past MAX_DATA); null if it has no such type.
   */
  async readData(type: string): Promise<Uint8Array | null> {
    const s = this.selection;
    if (!s) return null;
    if ('data' in s) {
      const v = s.data.get(type);
      return v === undefined ? null : v instanceof Uint8Array ? v.slice() : bytesOf(v);
    }
    const found = s.types.find((x) => x.toLowerCase() === type.toLowerCase());
    return found === undefined ? null : this.pull(s, found, MAX_DATA);
  }

  /** What a client's source writes as `type`, to its end; ETIMEDOUT if it writes nothing for TRANSFER_MS, EFBIG past `max` bytes. */
  private async pull(s: Source, type: string, max: number): Promise<Uint8Array> {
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
        if ((size += b.byteLength) > max) throw failure(27, `EFBIG: the selection is larger than ${max >> 20} MiB`);
        parts.push(b);
      }
    } finally {
      this.host.release(read);
    }
    const bytes = new Uint8Array(size);
    parts.reduce((at, b) => (bytes.set(b, at), at + b.byteLength), 0);
    return bytes;
  }

  /** The host's data as the selection (offered as its types: textData() for text). */
  write(data: HostData): void {
    this.set({ data });
  }

  /** The first data device of `client`, which drags are offered to (dnd.ts); none if it has none. */
  deviceOf(client: Client): Resource | undefined {
    return this.devices.get(client)?.values().next().value;
  }
}

const bytesOf = async (v: Uint8Array | Blob): Promise<Uint8Array> => (v instanceof Uint8Array ? v : new Uint8Array(await v.arrayBuffer()));

/**
 * The host's bytes (none: nothing) into a client's pipe `fd` (a client's wl_data_offer.receive), a Blob a piece at a
 * time as it is read; then `fd` is let go. A reader that goes, or takes nothing for TRANSFER_MS, ends it.
 */
export async function give(host: DisplayHost, v: Uint8Array | Blob | undefined, fd: FileHandle): Promise<void> {
  try {
    if (v instanceof Uint8Array) await host.writeAll(fd, v, TRANSFER_MS);
    else if (v) {
      for (let at = 0; at < v.size; at += PIECE) if (!(await host.writeAll(fd, new Uint8Array(await v.slice(at, at + PIECE).arrayBuffer()), TRANSFER_MS))) break;
    }
  } catch {
    // A Blob that cannot be read any more (its file changed on disk): the client has what was written.
  } finally {
    host.release(fd);
  }
}
