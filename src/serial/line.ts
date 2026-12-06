// A serial line's settings: what a termios asks of the line, what Web Serial can give of it (port.ts LineOptions),
// and the termios a program reads back. Pure: tests/unit/serial-line.test.ts.

import * as A from '../shared/abi.ts';
import type { LineOptions } from './port.ts';

/** The speeds B0 to B38400 name, by their c_cflag bits. */
const SPEEDS = [0, 50, 75, 110, 134, 150, 200, 300, 600, 1200, 1800, 2400, 4800, 9600, 19200, 38400];
/** Those B57600 to B4000000 name (BOTHER | 1 ...). */
const FAST = [57600, 115200, 230400, 460800, 500000, 576000, 921600, 1000000, 1152000, 1500000, 2000000, 2500000, 3000000, 3500000, 4000000];

/** The speed c_cflag names; with BOTHER, the one a termios2 gave (`other`). */
export function speedOf(cflag: number, other: number): number {
  const bits = cflag & A.CBAUD;
  if (bits === A.BOTHER) return other >>> 0;
  return bits & A.BOTHER ? FAST[(bits & 0o17) - 1] : SPEEDS[bits];
}

/** The CBAUD bits of `speed`: its B* name if it has one, as Linux prefers, else BOTHER. */
export function speedBits(speed: number): number {
  const slow = SPEEDS.indexOf(speed);
  if (slow >= 0) return slow;
  const fast = FAST.indexOf(speed);
  return fast >= 0 ? A.BOTHER | (fast + 1) : A.BOTHER;
}

/** What of c_cflag a port is opened with: a change in these is a close and an open. */
export function lineOf(cflag: number, speed: number): LineOptions {
  return {
    baudRate: speed,
    dataBits: (cflag & A.CSIZE) === A.CS7 ? 7 : 8,
    stopBits: cflag & A.CSTOPB ? 2 : 1,
    parity: cflag & A.PARENB ? (cflag & A.PARODD ? 'odd' : 'even') : 'none',
    flowControl: cflag & A.CRTSCTS ? 'hardware' : 'none',
  };
}

export function sameLine(a: LineOptions, b: LineOptions): boolean {
  return a.baudRate === b.baudRate && a.dataBits === b.dataBits && a.stopBits === b.stopBits && a.parity === b.parity && a.flowControl === b.flowControl;
}

/**
 * The c_cflag and speed a line takes of what a program asked (`cflag`, with `other` the speed a termios2 gave, the
 * line's own otherwise), as a Linux USB serial driver settles what its hardware cannot do: 5 and 6 data bits keep
 * the size the line had (`before`), mark and space parity go (CMSPAR), the input's speed is the output's (CIBAUD
 * cleared). B0 hangs up and leaves the line's speed (`speed`) as it was. A speed that has a B* name reads back
 * as it; the speed is at least 1.
 */
export function settle(cflag: number, other: number, before: number, speed: number): { cflag: number; speed: number } {
  let c = (cflag & ~(A.CIBAUD | A.CMSPAR)) >>> 0;
  const size = c & A.CSIZE;
  if (size === A.CS5 || size === A.CS6) c = ((c & ~A.CSIZE) | (before & A.CSIZE)) >>> 0;
  if ((c & A.CBAUD) === 0) return { cflag: c, speed };
  const asked = speedOf(c, other);
  // A speed the table does not have (a B* past it) or none: the line's own.
  const next = asked > 0 ? asked : speed;
  return { cflag: ((c & ~A.CBAUD) | speedBits(next)) >>> 0, speed: next };
}
