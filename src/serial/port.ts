// What the serial driver (driver.ts) needs of a host's serial ports: the part of the Web Serial API it uses,
// spelled out, so that a host that is not a browser can give its own (a test's loopback plug,
// tests/integration/fake-serial.mjs; a Node embedder's adapter). A browser's navigator.serial is one as it is.
// Nothing here is a type of the kernel's: another device of this kind (a host object the kernel opens on demand
// and turns into a device node) can start from the same three parts: a source that lists what the user granted
// and says when one comes or goes, a port with open() and close(), and its streams.

/** How a port is opened (SerialOptions): Web Serial takes these at open() only, so a change is a close and an open. */
export interface LineOptions {
  baudRate: number;
  dataBits: 7 | 8;
  stopBits: 1 | 2;
  parity: 'none' | 'even' | 'odd';
  flowControl: 'none' | 'hardware';
  /** Bytes the host buffers each way. */
  bufferSize?: number;
}

/** The lines a program sets (SerialOutputSignals). */
export interface OutputSignals {
  dataTerminalReady?: boolean;
  requestToSend?: boolean;
  break?: boolean;
}

/** The lines a program reads (SerialInputSignals). */
export interface InputSignals {
  dataCarrierDetect: boolean;
  clearToSend: boolean;
  ringIndicator: boolean;
  dataSetReady: boolean;
}

/** What says which device a port is (SerialPortInfo): a USB device's ids, or a Bluetooth service's class. */
export interface PortIdentity {
  usbVendorId?: number;
  usbProductId?: number;
  bluetoothServiceClassId?: string | number;
}

/** A port the user granted (SerialPort). The same object names the same port for as long as it is granted. */
export interface HostPort {
  getInfo(): PortIdentity;
  /** Rejects with a DOMException: InvalidStateError (open already), NetworkError (in use elsewhere, or gone). */
  open(options: LineOptions): Promise<void>;
  /**
   * With both streams unlocked: it gives them up, and what the writable took and did not send is dropped. A close of
   * the writable (its writer's close()) is what waits for that to go out.
   */
  close(): Promise<void>;
  /**
   * The bytes that come. It ends in an error for a break, a framing or parity error or an overrun (BreakError,
   * FramingError, ParityError, BufferOverrunError), after which the port has a new one; null once the port is
   * closed or lost.
   */
  readonly readable: ReadableStream<Uint8Array> | null;
  readonly writable: WritableStream<Uint8Array> | null;
  setSignals(signals: OutputSignals): Promise<void>;
  getSignals(): Promise<InputSignals>;
}

/** The host's serial ports (navigator.serial). */
export interface SerialHost {
  /** The ports the user granted that are plugged in. */
  getPorts(): Promise<HostPort[]>;
  /** `connect`: a granted port was plugged in; `disconnect`: one was unplugged (its target is the port). */
  addEventListener(type: 'connect' | 'disconnect', listener: (ev: { target?: unknown }) => void): void;
  removeEventListener(type: 'connect' | 'disconnect', listener: (ev: { target?: unknown }) => void): void;
}

/** A serial port of the box, as the embedder sees it (box.serial). */
export interface SerialPortInfo {
  /** Its device in the box: /dev/ttyUSB0, or /dev/rfcomm0 for a Bluetooth one. */
  path: string;
  /** The USB device's vendor and product (none for a port that is not a USB device's). */
  usbVendorId?: number;
  usbProductId?: number;
  /** A Bluetooth serial port's service class. */
  bluetoothServiceClassId?: string;
  /** Whether a process of the box has it open (the browser's port is open only then). */
  open: boolean;
}
