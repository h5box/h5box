// The box's serial ports as the embedder sees them (docs/serial.md): box.serial. A port the user grants in the
// browser's chooser (Web Serial) is a device of the box, /dev/ttyUSB<n>; the kernel's driver (src/serial/driver.ts) is
// loaded with the first call here, or at boot when a port was granted before (BootOptions.serial). Only the entry is
// here: written as closures, not a class, as it is in h5box.js, whose minifier shortens local names but not properties.

import type { PortIdentity, SerialPortInfo } from '../serial/port.ts';
import { E } from '../shared/errno.ts';
import { H5BoxError, type KernelLink } from './link.ts';

export type { SerialPortInfo } from '../serial/port.ts';

/** What narrows the browser's chooser: Web Serial's SerialPortRequestOptions, as it is. */
export interface SerialRequestOptions {
  filters?: { usbVendorId?: number; usbProductId?: number; bluetoothServiceClassId?: string | number }[];
  allowedBluetoothServiceClassIds?: (string | number)[];
}

export interface BoxSerial {
  /** Whether request() can ask here: a browser that has Web Serial, in a secure context (never a lite box). */
  readonly supported: boolean;
  /**
   * Asks the user for a serial port, in the browser's chooser: called in a user's gesture (a click or key handler).
   * Resolves with the port as the box has it (its `path`: /dev/ttyUSB0), null if it was unplugged right then;
   * rejects as the browser's chooser does (its NotFoundError if the user chose none), and with EOPNOTSUPP where
   * there is no Web Serial.
   *
   * For a box in a frame the gesture has to be in the frame's document, which this page's click is not: the frame
   * shows a bar with a button for the user to press (over its display; over this page's top while the frame is not
   * shown), and the chooser opens from that. The frame needs FrameOptions.allow: ['serial']. What its chooser
   * rejects with comes as an H5BoxError whose message starts with the browser's name for it (NotFoundError: ...).
   */
  request(options?: SerialRequestOptions): Promise<SerialPortInfo | null>;
  /** The box's serial ports: those the user granted that are plugged in. ENODEV where the box can have none (Node.js, a lite box). */
  ports(): Promise<SerialPortInfo[]>;
  /**
   * Calls `listener` with the ports now, and each time one comes or goes (plugged in, unplugged, granted) or is
   * opened or closed by the box; returns what stops it.
   */
  onChange(listener: (ports: SerialPortInfo[]) => void): () => void;
}

/** The browser's part that is used here. */
type WebSerial = { requestPort(options?: SerialRequestOptions): Promise<{ getInfo(): PortIdentity }> };

/** box.serial over `link`. The box's word of its ports comes as ServiceEvent 'serial'. */
export function boxSerial(link: KernelLink): BoxSerial {
  const listeners = new Set<(ports: SerialPortInfo[]) => void>();
  // Node.js has a navigator too (22 and on), without serial.
  const web = (): WebSerial | undefined => (navigator as unknown as { serial?: WebSerial }).serial;
  const call = <T>(op: string, arg?: unknown): Promise<T> => link.call<T>('serial', op, arg);
  link.onEvent((event) => event.type === 'serial' && listeners.forEach((l) => l(event.ports)));
  return {
    get supported() {
      return !!web();
    },
    // The chooser opens in the caller's gesture, before anything is awaited: the browser checks for one now. A frame's
    // document asks in its own (KernelLink.pickSerial).
    request: (options) =>
      (link.pickSerial?.(options) ?? web()?.requestPort(options).then((port) => port.getInfo()) ?? Promise.reject(new H5BoxError('EOPNOTSUPP: no Web Serial', E.OPNOTSUPP))).then((chosen) =>
        call('scan', chosen),
      ),
    ports: () => call('ports'),
    onChange(listener) {
      listeners.add(listener);
      call<SerialPortInfo[]>('ports').then(listener, () => {});
      return () => void listeners.delete(listener);
    },
  };
}
