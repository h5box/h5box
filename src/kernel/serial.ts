// Serial ports (docs/serial.md): the kernel's part is this entry. Their driver (src/serial/driver.ts: the host's
// ports, Web Serial in a browser, as /dev/ttyUSB<n>) is loaded when a box's serial ports are first asked for
// (Platform.loadSerial: serial.js), and is given here what it needs of the kernel's own classes.

import { E, KError } from '../shared/errno.ts';
import type { SerialDriver } from '../serial/driver.ts';
import { MemFs } from './fs/memfs.ts';
import type { Kernel } from './kernel.ts';
import { Tty, TtyFile } from './tty.ts';
import { sleepOn } from './wait.ts';

/**
 * What the driver takes of the kernel: classes of its own, which a bundle of the driver's must have no copy of. A list,
 * not an object: this is in the kernel's bundle, whose minifier shortens names but not properties.
 */
export type SerialKit = [k: Kernel, E: typeof E, KError: typeof KError, Tty: typeof Tty, TtyFile: typeof TtyFile, MemFs: typeof MemFs, sleepOn: typeof sleepOn];

/** The driver of kernel `k`, loaded and started the first time; ENODEV on a host without serial ports. */
export function serial(k: Kernel): Promise<SerialDriver> {
  const host = k.platform.serial?.();
  if (!host) return Promise.reject(new KError(E.NODEV));
  return (k.serial ??= k.platform.loadSerial!().then(
    (m) => m.install([k, E, KError, Tty, TtyFile, MemFs, sleepOn], host),
    (err) => {
      // serial.js did not load: the next call tries again.
      k.serial = undefined;
      throw err;
    },
  ));
}

/** At boot (KernelOptions.serial): the ports the user granted before come back; the driver is loaded only if there is one. */
export function serialAtBoot(k: Kernel): void {
  k.platform
    .serial?.()
    ?.getPorts()
    .then((ports): unknown => ports.length && serial(k))
    .catch(() => {});
}
