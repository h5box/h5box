import type { HostPort, InputSignals, LineOptions, OutputSignals, PortIdentity, SerialHost } from '../../src/serial/port.ts';

export interface FakePortOptions extends PortIdentity {
  /** Bytes a second the port takes (default: as fast as they come); 'baud': a tenth of the speed it was opened with, as a wire. */
  rate?: number | 'baud';
  /** Whether what is written is read back (default true). */
  loopback?: boolean;
}

export interface FakePort extends HostPort {
  rate: number | 'baud';
  loopback: boolean;
  plugged: boolean;
  /** open() fails as a port another program has. */
  busy: boolean;
  /** What the port takes stays in it until release(); a close of its writable waits for it to go out. */
  stall: boolean;
  /** CTS as the device holds it; null: wired to RTS. False with hardware flow control stalls the port. */
  cts: boolean | null;
  /** Writes wait until release(): as a device that holds its CTS down. */
  held: boolean;
  isOpen: boolean;
  /** Every open()'s options, and every setSignals() with when it took effect (performance.now()). */
  opened: LineOptions[];
  signalLog: (OutputSignals & { at: number })[];
  closes: number;
  signals: Required<OutputSignals>;
  /** Bytes written to the port so far. */
  written: number;
  /** Called with each chunk the port took (the device's side of the wire). */
  onData: ((bytes: Uint8Array) => void) | null;
  getSignals(): Promise<InputSignals>;
  /** Bytes arrive at the port: waits while the reader has taken none of what is there. */
  receive(bytes: Uint8Array): Promise<void>;
  /** The stream of what comes ends in `name` (BreakError, FramingError, ParityError, BufferOverrunError). */
  lineError(name: string): void;
  /** Its read fails as a lost device's, and it has no readable until opened again; the host still lists it. */
  lose(): void;
  /** Lets held writes go on, and what the port took and kept go out. */
  release(): void;
  unplug(): void;
  replug(): void;
}

export interface FakeSerial {
  serial: SerialHost;
  /** A port the user granted, plugged in: the host says nothing of it until it is asked. */
  grant(options?: FakePortOptions): FakePort;
  /** The user took the grant back (SerialPort.forget()). */
  forget(port: FakePort): void;
  ports: FakePort[];
}

export function createFakeSerial(): FakeSerial;
