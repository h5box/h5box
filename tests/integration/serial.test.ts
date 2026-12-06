// Serial ports under Node.js (docs/serial.md): the driver (src/serial/driver.ts) over a host whose ports are
// loopback plugs (fake-serial.mjs). First against the kernel itself (no program needed): the device and its node,
// when the host's port is opened and closed, the line's settings, the modem lines, break, what is queued either
// way, unplugging and plugging in. Then with the image's programs: stty, cat and echo, and Python's termios, fcntl
// and select in the order pyserial calls them. In a browser the same driver runs over Web Serial
// (tests/e2e/steps/97-serial.mjs puts this plug in the kernel's worker).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootH5Box, createKernel, type Kernel } from '../../src/node/index.ts';
import type { File } from '../../src/kernel/fs/file.ts';
import { KernelService, type ServiceEvent } from '../../src/kernel/service.ts';
import type { SerialPortInfo } from '../../src/serial/port.ts';
import { serialAtBoot } from '../../src/kernel/serial.ts';
import * as A from '../../src/shared/abi.ts';
import { E } from '../../src/shared/errno.ts';
import { createFakeSerial, type FakePort, type FakePortOptions, type FakeSerial } from './fake-serial.mjs';
import { bootRootfs, hasApp, type TestKernel } from './helpers.ts';

type Fake = FakeSerial;
interface Termios {
  iflag: number;
  oflag: number;
  cflag: number;
  lflag: number;
  line: number;
  cc: Uint8Array;
  ospeed?: number;
}

const CH340 = { usbVendorId: 0x1a86, usbProductId: 0x7523 };
const CP2102 = { usbVendorId: 0x10c4, usbProductId: 0xea60 };
/** An ESP32-S3 board on its own USB: its firmware's CDC port, and the ROM's (USB-Serial/JTAG) it is in download mode. */
const ESP_APP = { usbVendorId: 0x303a, usbProductId: 0x4001 };
const ESP_ROM = { usbVendorId: 0x303a, usbProductId: 0x1001 };
const RDWR = A.O_RDWR | A.O_NOCTTY;
const B115200 = 0o10002;
const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const str = (b: Uint8Array): string => new TextDecoder().decode(b);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 10000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!(await cond())) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** `promise`, which must settle within `ms`. */
function within<T>(promise: Promise<T>, what: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took more than ${ms} ms`)), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Rejects with the kernel's errno `errno`. */
async function fails(run: () => unknown, errno: number, what: string): Promise<void> {
  await assert.rejects(
    async () => run(),
    (err: { errno?: number }) => {
      assert.equal(err.errno, errno, `${what}: ${String(err)}`);
      return true;
    },
  );
}

interface Rig {
  fake: Fake;
  kernel: Kernel;
  service: KernelService;
  events: SerialPortInfo[][];
  ports(): Promise<SerialPortInfo[]>;
  open(path?: string, flags?: number): Promise<File>;
  dmesg(): string;
  exists(path: string): boolean;
  stop(): void;
}

function rig(options: { serial?: boolean; host?: boolean } = {}): Rig {
  const fake = createFakeSerial();
  const kernel = createKernel({
    serialPorts: options.host === false ? undefined : fake.serial,
    serial: options.serial,
    log: (level, message) => level === 'error' && process.stderr.write(`${message}\n`),
  });
  const events: SerialPortInfo[][] = [];
  const service = new KernelService(kernel, (ev: ServiceEvent) => ev.type === 'serial' && events.push(ev.ports));
  const lookup = (path: string) => kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, path, false, null);
  return {
    fake,
    kernel,
    service,
    events,
    ports: () => service.serial('ports') as Promise<SerialPortInfo[]>,
    async open(path = '/dev/ttyUSB0', flags = RDWR) {
      const file = await kernel.vfs.open(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, path, flags, 0, null);
      return file.ref();
    },
    dmesg: () => str(kernel.klog.readAll(1 << 20, false)),
    exists(path) {
      try {
        lookup(path);
        return true;
      } catch {
        return false;
      }
    },
    stop: () => kernel.stop(),
  };
}

const getattr = async (f: File): Promise<Termios> => (await f.ioctl(null, A.TCGETS, 0)) as unknown as Termios;
const setattr = (f: File, t: Termios, req = A.TCSETS): Promise<unknown> => Promise.resolve(f.ioctl(null, req, t as never));
/** cfmakeraw(), and reads that return what is there (VMIN 0, VTIME 0), as pyserial sets a port. */
async function raw(f: File, change: (t: Termios) => void = () => {}): Promise<Termios> {
  const t = await getattr(f);
  t.iflag = 0;
  t.oflag = 0;
  t.lflag = 0;
  t.cc[A.VMIN] = 0;
  t.cc[A.VTIME] = 0;
  change(t);
  await setattr(f, t);
  return t;
}
const num = async (f: File, req: number, arg: number = 0): Promise<number> => (await f.ioctl(null, req, arg)) as number;
const speed = (t: Termios, bits: number): void => void (t.cflag = ((t.cflag & ~A.CBAUD) | bits) >>> 0);
/** Reads until `n` bytes came (a raw line). */
async function readN(f: File, n: number, ms = 10000): Promise<Uint8Array> {
  const out = new Uint8Array(n);
  let got = 0;
  await until(async () => {
    try {
      const chunk = await f.read(null, n - got);
      out.set(chunk, got);
      got += chunk.byteLength;
    } catch (err) {
      // A non-blocking file with VMIN 1 and nothing there yet.
      if ((err as { errno?: number }).errno !== E.AGAIN) throw err;
    }
    return got === n;
  }, `${n} bytes`, ms);
  return out;
}
const line = (o: { baudRate: number; dataBits: number; parity: string; stopBits: number; flowControl: string }): string =>
  `${o.baudRate} ${o.dataBits}${o.parity[0].toUpperCase()}${o.stopBits}${o.flowControl === 'hardware' ? ' rtscts' : ''}`;

describe('serial ports: the device', () => {
  it('has none on a host without serial ports, and loads nothing', async () => {
    const r = rig({ host: false, serial: true });
    try {
      await fails(() => r.ports(), E.NODEV, 'ports');
      assert.equal(r.kernel.serial, undefined);
      assert.ok(!r.exists('/dev/ttyUSB0'));
    } finally {
      r.stop();
    }
  });

  it('loads the driver only when the box\'s ports are asked for, or at boot if a port was granted before', async () => {
    const lazy = rig();
    const empty = rig({ serial: true });
    const granted = rig({ serial: true });
    try {
      lazy.fake.grant(CH340);
      await sleep(30);
      assert.equal(lazy.kernel.serial, undefined, 'not asked for: not loaded, whatever the host has');
      assert.ok(!lazy.exists('/dev/ttyUSB0'));
      assert.equal(empty.kernel.serial, undefined, 'asked at boot, nothing granted: not loaded');
      assert.deepEqual(await lazy.ports(), [{ path: '/dev/ttyUSB0', ...CH340, open: false }]);
      assert.ok(lazy.exists('/dev/ttyUSB0'));
    } finally {
      lazy.stop();
      empty.stop();
    }
    // Granted before the box boots: there without a call.
    const r = rig({ serial: true });
    granted.stop();
    try {
      r.fake.grant(CP2102);
      const again = createKernel({ serialPorts: r.fake.serial, serial: true, log: () => {} });
      try {
        await until(() => {
          try {
            again.vfs.resolveInode(again.hostCtx, again.vfs.root, '/dev/ttyUSB0', false, null);
            return true;
          } catch {
            return false;
          }
        }, '/dev/ttyUSB0 at boot');
      } finally {
        again.stop();
      }
    } finally {
      r.stop();
    }
  });

  it('loads the driver again when it did not load (serial.js not fetched), at a call or at boot', async () => {
    const r = rig();
    try {
      r.fake.grant(CH340);
      const platform = r.kernel.platform;
      const load = platform.loadSerial!;
      let loads = 0;
      platform.loadSerial = () => (++loads <= 2 ? Promise.reject(new Error('NetworkError: serial.js')) : load());
      await assert.rejects(r.ports(), /NetworkError/);
      assert.equal(r.kernel.serial, undefined, 'a load that failed is not kept');
      // At boot the failure goes nowhere (an unhandled rejection would fail this file); the next call loads it.
      serialAtBoot(r.kernel);
      await until(() => loads === 2, 'the boot\'s try');
      await sleep(20);
      assert.equal(r.kernel.serial, undefined);
      assert.deepEqual(await r.ports(), [{ path: '/dev/ttyUSB0', ...CH340, open: false }]);
      assert.equal(loads, 3);
      assert.ok(r.exists('/dev/ttyUSB0'));
    } finally {
      r.stop();
    }
  });

  it('names the ports as Linux does, with its node, its line in dmesg and its ids in /sys', async () => {
    const r = rig();
    try {
      r.fake.grant(CH340);
      r.fake.grant({});
      r.fake.grant({ bluetoothServiceClassId: '00001101-0000-1000-8000-00805f9b34fb' });
      r.fake.grant(CP2102);
      assert.deepEqual(await r.ports(), [
        { path: '/dev/ttyUSB0', ...CH340, open: false },
        { path: '/dev/ttyUSB1', open: false },
        { path: '/dev/rfcomm0', bluetoothServiceClassId: '00001101-0000-1000-8000-00805f9b34fb', open: false },
        { path: '/dev/ttyUSB2', ...CP2102, open: false },
      ]);
      const node = (path: string) => r.kernel.vfs.resolveInode(r.kernel.hostCtx, r.kernel.vfs.root, path, false, null).stat();
      const usb = node('/dev/ttyUSB2');
      assert.equal(usb.mode, A.S_IFCHR | 0o660, 'crw-rw----');
      assert.deepEqual([usb.uid, usb.gid], [0, 20], 'root dialout');
      assert.equal(usb.rdev, (188 << 8) | 2, 'major 188, minor its number');
      assert.equal(node('/dev/rfcomm0').rdev, 216 << 8, 'major 216');
      assert.match(str(await r.kernel.readFile('/etc/group')), /^dialout:x:20:/m);
      const log = r.dmesg();
      assert.match(log, /usb 1-1: New USB device found, idVendor=1a86, idProduct=7523\n.*usb 1-1: webserial converter now attached to ttyUSB0\n/);
      assert.match(log, /webserial: serial port now attached to ttyUSB1\n/);
      assert.match(log, /rfcomm: Bluetooth serial port \(service 00001101-0000-1000-8000-00805f9b34fb\) now attached to rfcomm0\n/);
      assert.match(log, /usb 1-3: New USB device found, idVendor=10c4, idProduct=ea60\n/);
      // What pyserial's list_ports reads (serial/tools/list_ports_linux.py).
      const read = async (path: string): Promise<string> => str(await r.kernel.readFile(path));
      assert.equal(await read('/sys/class/tty/ttyUSB2/device/../../idVendor'), '10c4\n');
      assert.equal(await read('/sys/class/tty/ttyUSB2/device/../../idProduct'), 'ea60\n');
      assert.equal(await read('/sys/class/tty/ttyUSB0/device/../../bNumInterfaces'), ' 1\n');
      const { path } = r.kernel.vfs.walk(r.kernel.hostCtx, r.kernel.vfs.root, '/sys/class/tty/ttyUSB0/device/subsystem', true, null);
      assert.equal(path.at(-1)!.name, 'usb-serial');
      assert.ok(!r.exists('/sys/class/tty/ttyUSB1'), 'a port that is not a USB device has no ids');
    } finally {
      r.stop();
    }
  });

  it('opens the host\'s port with the first open and closes it with the last close', async () => {
    const r = rig();
    try {
      const port = r.fake.grant(CH340);
      await r.ports();
      assert.equal(port.isOpen, false, 'nobody has the device open');
      const [a, b] = await Promise.all([r.open(), r.open()]);
      assert.equal(port.isOpen, true);
      assert.equal(port.opened.length, 1, 'two opens at once open it once');
      assert.deepEqual(port.opened[0], { baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', bufferSize: 4096 });
      assert.deepEqual([port.signals.dataTerminalReady, port.signals.requestToSend], [true, true], 'DTR and RTS go up');
      assert.deepEqual(await r.ports(), [{ path: '/dev/ttyUSB0', ...CH340, open: true }]);
      a.unref();
      await sleep(30);
      assert.equal(port.isOpen, true, 'another file is open');
      const drops = port.signalLog.length;
      b.unref();
      await until(() => !port.isOpen, 'the host\'s port to close');
      assert.deepEqual(port.signalLog.slice(drops), [{ dataTerminalReady: false, requestToSend: false, at: port.signalLog.at(-1)!.at }], 'HUPCL: both go down, in one step, before it closes');
      assert.equal(port.closes, 1);
      assert.deepEqual(r.events.at(-1), [{ path: '/dev/ttyUSB0', ...CH340, open: false }]);
      assert.ok(r.events.some((ports) => ports[0]?.open), 'the embedder heard it was open');
      // Without HUPCL nothing is dropped by the box (the host drops them as it closes: docs/serial.md).
      const c = await r.open();
      const t = await getattr(c);
      t.cflag &= ~A.HUPCL;
      await setattr(c, t);
      const before = port.signalLog.length;
      c.unref();
      await until(() => !port.isOpen, 'the host\'s port to close again');
      assert.equal(port.signalLog.length, before);
      // The line's settings outlive a close, as on Linux: the next open has them.
      const d = await r.open();
      assert.equal((await getattr(d)).cflag & A.HUPCL, 0);
      d.unref();
    } finally {
      r.stop();
    }
  });

  it('fails with EBUSY when the port is in use elsewhere, and says why in dmesg', async () => {
    const r = rig();
    try {
      const port = r.fake.grant(CH340);
      await r.ports();
      port.busy = true;
      await fails(() => r.open(), E.BUSY, 'open of a busy port');
      assert.match(r.dmesg(), /ttyUSB0: cannot open the port: NetworkError: Failed to open serial port\. \(in use by another tab or program\?\)/);
      assert.equal(port.isOpen, false);
      port.busy = false;
      const f = await r.open();
      assert.equal(port.isOpen, true, 'free again: it opens');
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('answers the ioctls a USB serial driver has no part in as Linux does', async () => {
    const r = rig();
    try {
      r.fake.grant(CH340);
      await r.ports();
      const f = await r.open();
      for (const req of [A.TIOCGRS485, A.TIOCSRS485, A.TIOCGSERIAL, A.TIOCSSERIAL, 0x5459 /* TIOCSERGETLSR */]) await fails(() => f.ioctl(null, req, 0), E.NOTTY, `ioctl 0x${req.toString(16)}`);
      assert.deepEqual(await f.ioctl(null, A.TIOCGWINSZ, 0), { rows: 0, cols: 0, xpixel: 0, ypixel: 0 }, 'a serial line has no window');
      assert.equal(f.describe(), '/dev/ttyUSB0');
      f.unref();
    } finally {
      r.stop();
    }
  });
});

describe('serial ports: the line\'s settings', () => {
  it('starts as a Linux USB serial port: 9600 8N1, canonical with echo, no modem control', async () => {
    const r = rig();
    try {
      r.fake.grant(CH340);
      await r.ports();
      const f = await r.open();
      const t = await getattr(f);
      assert.equal(t.cflag, A.B9600 | A.CS8 | A.CREAD | A.HUPCL | A.CLOCAL);
      assert.equal(t.iflag, A.ICRNL | A.IXON);
      assert.equal(t.oflag, A.OPOST | A.ONLCR);
      assert.equal(t.lflag, A.ISIG | A.ICANON | A.ECHO | A.ECHOE | A.ECHOK | A.ECHOCTL | A.ECHOKE | A.IEXTEN);
      assert.equal(t.cc[A.VMIN], 1);
      assert.equal(((await f.ioctl(null, A.TCGETS2, 0)) as unknown as Termios).ospeed, 9600);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('opens the port anew when the speed, the framing or the flow control changes, and only then', async () => {
    const r = rig();
    try {
      const port = r.fake.grant(CH340);
      await r.ports();
      const f = await r.open();
      const t = await raw(f);
      assert.equal(port.opened.length, 1, 'raw mode is the line discipline\'s: the port stays as it is');
      t.cflag &= ~(A.HUPCL | A.CLOCAL);
      await setattr(f, t);
      assert.equal(port.opened.length, 1, 'HUPCL and CLOCAL are not the port\'s');
      speed(t, B115200);
      await setattr(f, t);
      t.cflag = ((t.cflag & ~A.CSIZE) | A.CS7 | A.PARENB) >>> 0;
      await setattr(f, t);
      t.cflag = (t.cflag | A.PARODD | A.CSTOPB) >>> 0;
      await setattr(f, t);
      t.cflag = (t.cflag | A.CRTSCTS) >>> 0;
      await setattr(f, t);
      await setattr(f, t);
      assert.deepEqual(port.opened.map(line), ['9600 8N1', '115200 8N1', '115200 7E1', '115200 7O2', '115200 7O2 rtscts']);
      assert.equal(port.closes, 4, 'closed before each');
      assert.equal(port.isOpen, true);
      assert.equal((await getattr(f)).cflag, t.cflag);
      // What the port had of DTR and RTS it has again.
      assert.deepEqual([port.signals.dataTerminalReady, port.signals.requestToSend], [true, true]);
      // The line still carries bytes.
      t.cflag = (t.cflag & ~(A.CRTSCTS | A.PARENB | A.PARODD | A.CSTOPB)) >>> 0;
      t.cflag = (t.cflag | A.CS8) >>> 0;
      await setattr(f, t);
      await f.write(null, text('after'));
      assert.equal(str(await readN(f, 5)), 'after');
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('reads back what the line is where Web Serial cannot do what was asked', async () => {
    const r = rig();
    try {
      const port = r.fake.grant(CH340);
      await r.ports();
      const f = await r.open();
      const t = await getattr(f);
      const start = t.cflag;
      t.cflag = ((start & ~A.CSIZE) | A.CS5 | A.PARENB | A.CMSPAR | (0o15 << A.IBSHIFT)) >>> 0;
      await setattr(f, t);
      assert.equal((await getattr(f)).cflag, start | A.PARENB, '5 bits keep the 8 it had; mark parity and an input speed go');
      assert.deepEqual(port.opened.map(line), ['9600 8N1', '9600 8E1']);
      // A speed the host's port refuses: the line keeps the one it had.
      const open = port.open.bind(port);
      port.open = async (options) => {
        if (options.baudRate === 4000000) throw new DOMException('Failed to open serial port.', 'NetworkError');
        return open(options);
      };
      speed(t, 0o10017);
      t.cflag = (t.cflag & ~(A.CMSPAR | A.CIBAUD | A.CSIZE)) | A.CS8;
      await setattr(f, t);
      const got = await getattr(f);
      assert.equal(got.cflag & A.CBAUD, A.B9600, 'still 9600');
      assert.equal(port.opened.at(-1)!.baudRate, 9600);
      assert.equal(port.isOpen, true);
      assert.match(r.dmesg(), /ttyUSB0: the port does not take 4000000 baud/);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('takes any speed through termios2 (BOTHER), and B0 hangs up', async () => {
    const r = rig();
    try {
      const port = r.fake.grant(CH340);
      await r.ports();
      const f = await r.open();
      const t = (await f.ioctl(null, A.TCGETS2, 0)) as unknown as Termios;
      speed(t, A.BOTHER);
      t.ospeed = 250000;
      await setattr(f, t, A.TCSETS2);
      assert.equal(port.opened.at(-1)!.baudRate, 250000);
      let got = (await f.ioctl(null, A.TCGETS2, 0)) as unknown as Termios;
      assert.deepEqual([got.cflag & A.CBAUD, got.ospeed], [A.BOTHER, 250000]);
      assert.equal((await getattr(f)).cflag & A.CBAUD, A.BOTHER, 'a plain termios says BOTHER too');
      // A plain tcsetattr() that still says BOTHER keeps it (pyserial sets the rest of the line this way).
      const plain = await getattr(f);
      plain.lflag = 0;
      await setattr(f, plain);
      assert.equal(port.opened.at(-1)!.baudRate, 250000);
      assert.equal(port.opened.length, 2);
      // A speed that has a name reads back by it.
      t.ospeed = 115200;
      await setattr(f, t, A.TCSETS2);
      got = (await f.ioctl(null, A.TCGETS2, 0)) as unknown as Termios;
      assert.deepEqual([got.cflag & A.CBAUD, got.ospeed], [B115200, 115200]);
      // B0: DTR and RTS go down, the port stays open at its speed; leaving B0 raises them.
      const opens = port.opened.length;
      speed(t, 0);
      await setattr(f, t, A.TCSETS2);
      assert.deepEqual([port.signals.dataTerminalReady, port.signals.requestToSend], [false, false]);
      assert.equal(port.opened.length, opens);
      got = (await f.ioctl(null, A.TCGETS2, 0)) as unknown as Termios;
      assert.deepEqual([got.cflag & A.CBAUD, got.ospeed], [0, 0]);
      speed(t, B115200);
      await setattr(f, t);
      assert.deepEqual([port.signals.dataTerminalReady, port.signals.requestToSend], [true, true]);
      assert.equal(port.opened.length, opens, 'the speed it had: not opened anew');
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('TCSETSW waits until what was written is sent, TCSETSF also drops what came', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, rate: 2000 });
      await r.ports();
      const f = await r.open();
      const t = await raw(f);
      for (let i = 0; i < 3; i++) await f.write(null, new Uint8Array(100).fill(0x55));
      assert.equal(port.written, 0, 'the first is on its way, two wait');
      speed(t, B115200);
      // TCSETS: at once. What the port is taking it takes; what waits is sent on the line as it then is.
      await setattr(f, t, A.TCSETS);
      assert.equal(port.opened.at(-1)!.baudRate, 115200);
      assert.equal(port.written, 100, 'not waited for');
      assert.equal(await num(f, A.TIOCOUTQ), 200);
      await f.write(null, new Uint8Array(200).fill(0x66));
      speed(t, 0o10001);
      await setattr(f, t, A.TCSETSW);
      assert.equal(await num(f, A.TIOCOUTQ), 0, 'TCSETSW: all sent first');
      assert.equal(port.opened.at(-1)!.baudRate, 57600);
      // What looped back before the port was opened anew is still to be read; TCSETSF drops it.
      await f.write(null, text('pending'));
      await until(async () => (await num(f, A.FIONREAD)) > 0, 'input');
      await setattr(f, t, A.TCSETSF);
      assert.equal(await num(f, A.FIONREAD), 0);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('gives the line discipline its settings before the port is opened anew: what comes at once is not echoed', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      // A device that says something as soon as the port is opened (at the new speed).
      const open = port.open.bind(port);
      port.open = async (options) => {
        await open(options);
        void port.receive(text('hi\n'));
      };
      await raw(f, (t) => speed(t, B115200));
      assert.equal(port.opened.at(-1)!.baudRate, 115200);
      assert.equal(str(await readN(f, 3)), 'hi\n');
      await sleep(50);
      assert.equal(port.written, 0, 'raw already: nothing echoed');
      f.unref();
    } finally {
      r.stop();
    }
  });
});

describe('serial ports: modem lines and break', () => {
  it('reads and sets the modem lines, DTR and RTS of one call in one step', async () => {
    const r = rig();
    try {
      const port = r.fake.grant(CH340);
      await r.ports();
      const f = await r.open();
      // The plug wires DTR to DSR and DCD, RTS to CTS.
      assert.equal(await num(f, A.TIOCMGET), A.TIOCM_DTR | A.TIOCM_RTS | A.TIOCM_CTS | A.TIOCM_CAR | A.TIOCM_DSR);
      const steps = port.signalLog.length;
      await num(f, A.TIOCMSET, 0);
      // The call returned: the host took it (a program's sleep after it counts from now).
      assert.deepEqual([port.signals.dataTerminalReady, port.signals.requestToSend], [false, false]);
      assert.equal(port.signalLog.length, steps + 1, 'both lines in one setSignals()');
      assert.equal(await num(f, A.TIOCMGET), 0);
      await num(f, A.TIOCMSET, A.TIOCM_DTR | A.TIOCM_RTS);
      assert.equal(port.signalLog.length, steps + 2);
      assert.deepEqual({ ...port.signalLog.at(-1), at: 0 }, { dataTerminalReady: true, requestToSend: true, at: 0 });
      await num(f, A.TIOCMBIC, A.TIOCM_RTS);
      assert.equal(await num(f, A.TIOCMGET), A.TIOCM_DTR | A.TIOCM_CAR | A.TIOCM_DSR);
      await num(f, A.TIOCMBIC, A.TIOCM_DTR);
      await num(f, A.TIOCMBIS, A.TIOCM_RTS);
      assert.equal(await num(f, A.TIOCMGET), A.TIOCM_RTS | A.TIOCM_CTS);
      // Bits a program cannot set (the input lines) change nothing.
      await num(f, A.TIOCMBIS, A.TIOCM_CTS | A.TIOCM_CAR | A.TIOCM_DSR | A.TIOCM_RNG);
      assert.equal(await num(f, A.TIOCMGET), A.TIOCM_RTS | A.TIOCM_CTS);
      // esptool's reset: two TIOCMSETs a sleep apart are two steps that far apart.
      await num(f, A.TIOCMSET, A.TIOCM_RTS);
      await sleep(100);
      await num(f, A.TIOCMSET, A.TIOCM_DTR);
      const [first, second] = port.signalLog.slice(-2);
      assert.deepEqual([first.dataTerminalReady, first.requestToSend, second.dataTerminalReady, second.requestToSend], [false, true, true, false]);
      assert.ok(second.at - first.at >= 95, `${second.at - first.at} ms apart`);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('waits for a modem line to change (TIOCMIWAIT) and counts the changes (TIOCGICOUNT)', async () => {
    const r = rig();
    try {
      r.fake.grant(CH340);
      await r.ports();
      const f = await r.open();
      await raw(f);
      const before = (await f.ioctl(null, A.TIOCGICOUNT, 0)) as number[];
      let woke = false;
      const waiting = Promise.resolve(f.ioctl(null, A.TIOCMIWAIT, A.TIOCM_CTS)).then(() => (woke = true));
      await sleep(120);
      assert.equal(woke, false, 'nothing changed yet');
      await num(f, A.TIOCMBIC, A.TIOCM_DTR);
      await sleep(120);
      assert.equal(woke, false, 'DSR and DCD changed, CTS was asked for');
      await num(f, A.TIOCMBIC, A.TIOCM_RTS);
      await waiting;
      await f.write(null, text('counted'));
      await readN(f, 7);
      const after = (await f.ioctl(null, A.TIOCGICOUNT, 0)) as number[];
      // cts, dsr, rng, dcd, rx, tx, frame, overrun, parity, brk, buf_overrun
      assert.equal(after.length, 20, 'the 11 counts and the 9 reserved ints of struct serial_icounter_struct');
      assert.deepEqual(after.slice(0, 11).map((n, i) => n - before[i]), [1, 1, 0, 1, 7, 7, 0, 0, 0, 0, 0]);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('sends a break: TIOCSBRK and TIOCCBRK, tcsendbreak() for a quarter second, TCSBRKP by tenths', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      await raw(f);
      await num(f, A.TIOCSBRK);
      assert.equal(port.signals.break, true);
      await num(f, A.TIOCCBRK);
      assert.equal(port.signals.break, false);
      const breaks = (): { on: boolean; at: number }[] => port.signalLog.filter((s) => s.break !== undefined).map((s) => ({ on: s.break!, at: s.at }));
      let n = breaks().length;
      await num(f, A.TCSBRK, 0);
      let [on, off] = breaks().slice(n);
      assert.deepEqual([on.on, off.on], [true, false]);
      assert.ok(off.at - on.at >= 245 && off.at - on.at < 600, `tcsendbreak(): ${off.at - on.at} ms`);
      n = breaks().length;
      await num(f, A.TCSBRKP, 1);
      [on, off] = breaks().slice(n);
      assert.ok(off.at - on.at >= 95 && off.at - on.at < 300, `TCSBRKP 1: ${off.at - on.at} ms`);
      // tcdrain() is TCSBRK with an argument: no break.
      n = breaks().length;
      await num(f, A.TCSBRK, 1);
      assert.equal(breaks().length, n);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('fails tcsendbreak() with EIO when the port is unplugged during the break', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      const sending = fails(() => num(f, A.TCSBRKP, 10), E.IO, 'a break of a second');
      await sleep(100);
      port.unplug();
      await within(sending, 'tcsendbreak()', 500);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('opens a line at B0 with DTR and RTS as they were left, whatever opening the port did to them', async () => {
    const r = rig();
    try {
      const port = r.fake.grant(CH340);
      await r.ports();
      const f = await r.open();
      const t = await getattr(f);
      speed(t, 0);
      await setattr(f, t);
      f.unref();
      await until(() => !port.isOpen, 'the port to close');
      // The settings stay: the next open is at B0, where Linux does not raise them (HUPCL dropped them).
      const g = await r.open();
      assert.deepEqual([port.signals.dataTerminalReady, port.signals.requestToSend], [false, false]);
      assert.equal((await num(g, A.TIOCMGET)) & (A.TIOCM_DTR | A.TIOCM_RTS), 0);
      // Without HUPCL they stay as a program left them (the host closes its port in between).
      t.cflag &= ~A.HUPCL;
      await setattr(g, t);
      await num(g, A.TIOCMBIS, A.TIOCM_DTR);
      g.unref();
      await until(() => !port.isOpen, 'the port to close');
      const h = await r.open();
      assert.deepEqual([port.signals.dataTerminalReady, port.signals.requestToSend], [true, false]);
      assert.equal((await num(h, A.TIOCMGET)) & (A.TIOCM_DTR | A.TIOCM_RTS), A.TIOCM_DTR);
      h.unref();
    } finally {
      r.stop();
    }
  });

  it('delivers a break that comes as the line discipline is set', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      const t = await raw(f);
      const count = async (): Promise<number> => ((await f.ioctl(null, A.TIOCGICOUNT, 0)) as number[])[9];
      // Neither IGNBRK nor BRKINT: a NUL.
      port.lineError('BreakError');
      assert.deepEqual([...(await readN(f, 1))], [0]);
      // PARMRK: \377 \0 \0.
      t.iflag = A.PARMRK;
      await setattr(f, t);
      port.lineError('BreakError');
      assert.deepEqual([...(await readN(f, 3))], [0xff, 0, 0]);
      // IGNBRK: nothing.
      t.iflag = A.IGNBRK;
      await setattr(f, t);
      port.lineError('BreakError');
      await until(async () => (await count()) === 3, 'the third break');
      assert.equal(await num(f, A.FIONREAD), 0);
      // BRKINT: the input is flushed (and the foreground group, if the line were a controlling terminal, gets SIGINT).
      t.iflag = A.BRKINT;
      await setattr(f, t);
      await port.receive(text('typed'));
      await until(async () => (await num(f, A.FIONREAD)) === 5, 'input');
      port.lineError('BreakError');
      await until(async () => (await count()) === 4, 'the fourth break');
      assert.equal(await num(f, A.FIONREAD), 0);
      // The line goes on after each: the port has a new stream.
      await port.receive(text('more'));
      assert.equal(str(await readN(f, 4)), 'more');
      // Framing and parity errors and overruns are counted (Web Serial does not say which byte).
      const counts = async (): Promise<number[]> => (await f.ioctl(null, A.TIOCGICOUNT, 0)) as number[];
      for (const [name, at] of [['FramingError', 6], ['ParityError', 8], ['BufferOverrunError', 10]] as const) {
        port.lineError(name);
        await until(async () => (await counts())[at] === 1, name);
      }
      const c = await counts();
      assert.deepEqual([c[6], c[8], c[10]], [1, 1, 1], 'frame, parity, buf_overrun');
      await port.receive(text('still'));
      assert.equal(str(await readN(f, 5)), 'still');
      f.unref();
    } finally {
      r.stop();
    }
  });
});

describe('serial ports: reading and writing', () => {
  it('reports what is queued each way, and when the line is ready', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, rate: 2000 });
      await r.ports();
      const f = await r.open(undefined, RDWR | A.O_NONBLOCK);
      await raw(f);
      assert.equal(f.poll() & (A.POLLIN | A.POLLOUT), A.POLLOUT, 'nothing to read, room to write');
      assert.equal((await f.read(null, 10)).byteLength, 0, 'VMIN 0: a read returns what is there, nothing');
      await f.write(null, new Uint8Array(300).fill(0x41));
      await f.write(null, new Uint8Array(100).fill(0x41));
      assert.equal(await num(f, A.TIOCOUTQ), 400);
      // Writable to poll() and select() as on Linux: once fewer than 256 bytes are still to send.
      assert.equal(f.poll() & A.POLLOUT, 0);
      await until(async () => (await num(f, A.TIOCOUTQ)) === 100, 'the first write to be taken');
      assert.equal(f.poll() & A.POLLOUT, A.POLLOUT);
      // tcdrain(): until the port took it all (100 bytes more, at 2000 a second).
      assert.equal(port.written, 300);
      const t0 = performance.now();
      await num(f, A.TCSBRK, 1);
      assert.equal(await num(f, A.TIOCOUTQ), 0);
      assert.equal(port.written, 400);
      assert.ok(performance.now() - t0 >= 40, `tcdrain() waited ${performance.now() - t0} ms`);
      await until(async () => (await num(f, A.FIONREAD)) === 400, 'what looped back');
      assert.equal(f.poll() & A.POLLIN, A.POLLIN);
      assert.equal((await f.read(null, 150)).byteLength, 150);
      assert.equal(await num(f, A.FIONREAD), 250);
      // tcflush(): the input, then the output.
      await num(f, A.TCFLSH, 0);
      assert.equal(await num(f, A.FIONREAD), 0);
      assert.equal(f.poll() & A.POLLIN, 0);
      // TCOFLUSH drops what the port has not taken: what waits, and what it is taking (a write given up).
      for (let i = 0; i < 3; i++) await f.write(null, new Uint8Array(200).fill(0x42));
      assert.equal(await num(f, A.TIOCOUTQ), 600);
      await num(f, A.TCFLSH, 1);
      assert.equal(await num(f, A.TIOCOUTQ), 0);
      await sleep(150);
      assert.equal(port.written, 400, 'none of it is sent');
      assert.equal(await num(f, A.TIOCOUTQ), 0, 'and the count stays at nothing');
      // The line goes on: tcdrain() returns, what is written next is sent.
      await num(f, A.TCSBRK, 1);
      await f.write(null, text('next'));
      await num(f, A.TCSBRK, 1);
      assert.equal(port.written, 404);
      await num(f, A.TCFLSH, 0);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('delivers lines in canonical mode and bytes in raw mode, with VMIN 1 failing a non-blocking read with EAGAIN', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open(undefined, RDWR | A.O_NONBLOCK);
      const t = await getattr(f);
      t.lflag &= ~A.ECHO;
      await setattr(f, t);
      await port.receive(text('half'));
      await sleep(20);
      assert.equal(f.poll() & A.POLLIN, 0, 'canonical: no line yet');
      assert.equal(await num(f, A.FIONREAD), 0);
      await fails(() => f.read(null, 100), E.AGAIN, 'read without a line');
      await port.receive(text(' line\rnext'));
      await until(() => (f.poll() & A.POLLIN) !== 0, 'a line');
      assert.equal(str(await f.read(null, 100)), 'half line\n', 'ICRNL: CR is NL');
      await fails(() => f.read(null, 100), E.AGAIN, 'read of half a line');
      // Raw with VMIN 1 (stty raw): bytes as they come, EAGAIN when none.
      t.lflag = 0;
      t.iflag = 0;
      t.cc[A.VMIN] = 1;
      t.cc[A.VTIME] = 0;
      await setattr(f, t);
      assert.equal(str(await f.read(null, 100)), 'next', 'what was typed crosses the change of mode');
      await fails(() => f.read(null, 100), E.AGAIN, 'read with nothing there');
      await port.receive(Uint8Array.of(0, 3, 13, 17, 19, 255));
      assert.deepEqual([...(await readN(f, 6))], [0, 3, 13, 17, 19, 255], 'raw: every byte as it is');
      // A blocking read waits for the first byte.
      const g = await r.open();
      let got = '';
      const reading = Promise.resolve(g.read(null, 100)).then((b) => (got = str(b)));
      await sleep(50);
      assert.equal(got, '');
      await port.receive(text('!'));
      await reading;
      assert.equal(got, '!');
      // Echo goes back out to the port: with it on, what comes is sent back (as Linux does: stty -echo).
      t.lflag = A.ECHO;
      await setattr(f, t);
      const echoed: number[] = [];
      port.onData = (bytes) => void echoed.push(...bytes);
      await port.receive(text('echo'));
      await until(() => echoed.length === 4, 'the echo');
      assert.equal(str(Uint8Array.from(echoed)), 'echo');
      f.unref();
      g.unref();
    } finally {
      r.stop();
    }
  });

  it('hands the port what was queued while it was busy in one write, not a write each', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      await raw(f);
      const writes: string[] = [];
      port.onData = (bytes) => void writes.push(str(bytes));
      port.held = true;
      for (const c of 'abcdefghij') await f.write(null, text(c));
      assert.equal(await num(f, A.TIOCOUTQ), 10);
      port.release();
      await until(() => writes.join('') === 'abcdefghij', 'what was written to go out');
      assert.deepEqual(writes, ['a', 'bcdefghij']);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('sends as before on a line opened again after a tcflush() of what the port was taking, and its last close', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      let f = await r.open();
      await raw(f);
      port.held = true;
      await f.write(null, text('stuck'));
      await f.ioctl(null, A.TCFLSH, 1);
      f.unref();
      await until(() => !port.isOpen, 'the port to close');
      f = await r.open();
      const sent: number[] = [];
      port.onData = (bytes) => void sent.push(...bytes);
      for (const word of ['one', 'two', 'three']) {
        await f.write(null, text(word));
        await sleep(20);
      }
      await until(() => sent.length === 11, 'what was written to go out');
      assert.equal(str(Uint8Array.from(sent)), 'onetwothree');
      // And a tcflush() now gives up what the port is taking, as the first did.
      port.held = true;
      await f.write(null, text('held'));
      await f.ioctl(null, A.TCFLSH, 1);
      assert.equal(await num(f, A.TIOCOUTQ), 0);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('holds the port back when the program reads slower than the port brings', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      await raw(f);
      const total = 1 << 20;
      const sent = new Uint8Array(total);
      for (let i = 0; i < total; i++) sent[i] = (i * 31 + (i >> 8)) & 0xff;
      let delivered = 0;
      const feeding = (async () => {
        for (let off = 0; off < total; off += 4096) {
          await port.receive(sent.subarray(off, off + 4096));
          delivered = off + 4096;
        }
      })();
      // Nobody reads: the line takes its limit and the port's own buffer, no more.
      await sleep(300);
      const pending = await num(f, A.FIONREAD);
      assert.ok(pending >= 65536 && pending <= 65536 + 8192, `${pending} bytes pending in the kernel`);
      assert.ok(delivered <= pending + 16384, `the port was left with the rest (${delivered} of ${total} taken)`);
      assert.equal(await num(f, A.FIONREAD), pending, 'and it stays so');
      // Read slowly: every byte comes, in order.
      const got = new Uint8Array(total);
      let n = 0;
      while (n < total) {
        const chunk = await f.read(null, 20000);
        got.set(chunk, n);
        n += chunk.byteLength;
        if (n < 200000) await sleep(1);
      }
      await feeding;
      assert.equal(Buffer.compare(got, sent), 0);
      assert.equal(((await f.ioctl(null, A.TIOCGICOUNT, 0)) as number[])[4], total, 'rx');
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('drops echo that has no room when the port takes no more', async () => {
    // A program's writes wait or fail with EAGAIN then (the Python tests below: the kernel's own, as here, never wait).
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      await raw(f, (t) => (t.lflag = A.ECHO));
      port.held = true;
      // The program reads what comes; its echo has nowhere to go.
      for (let i = 0; i < 64; i++) {
        await port.receive(new Uint8Array(4096).fill(0x61));
        await readN(f, 4096);
      }
      const queued = await num(f, A.TIOCOUTQ);
      assert.ok(queued >= 4096 && queued <= 2 * 4096, `${queued} bytes of echo queued, the rest dropped`);
      assert.equal(f.poll() & A.POLLOUT, 0, 'no room: not writable');
      port.release();
      await num(f, A.TCSBRK, 1);
      assert.equal(f.poll() & A.POLLOUT, A.POLLOUT);
      assert.equal(port.written, queued);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('does software flow control: IXON stops and starts what it sends, IXOFF tells the far end, TCXONC does both by hand', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      const sent: number[] = [];
      port.onData = (bytes) => void sent.push(...bytes);
      const XON = 0x11;
      const XOFF = 0x13;
      // IXON (a line starts with it): the far end's XOFF holds what is written, its XON lets it go.
      const t = await raw(f, (t) => (t.iflag = A.IXON));
      await port.receive(Uint8Array.of(0x61, XOFF));
      assert.deepEqual([...(await readN(f, 1))], [0x61], 'the two characters are not input');
      await f.write(null, text('held'));
      await sleep(30);
      assert.equal(sent.length, 0);
      assert.equal(await num(f, A.TIOCOUTQ), 4);
      assert.equal(f.poll() & A.POLLOUT, 0, 'stopped: not writable');
      await port.receive(Uint8Array.of(XON));
      await until(() => sent.length === 4, 'what was held');
      assert.equal(f.poll() & A.POLLOUT, A.POLLOUT);
      assert.equal(await num(f, A.FIONREAD), 0);
      // IXANY: any character starts it again.
      t.iflag = A.IXON | A.IXANY;
      await setattr(f, t);
      await port.receive(Uint8Array.of(XOFF));
      await f.write(null, text('!'));
      await sleep(30);
      assert.equal(sent.length, 4);
      await port.receive(text('x'));
      await until(() => sent.length === 5, 'IXANY');
      assert.equal(str(await readN(f, 1)), 'x');
      // Without IXON the two are bytes as any other.
      t.iflag = 0;
      await setattr(f, t);
      await port.receive(Uint8Array.of(XOFF, XON));
      assert.deepEqual([...(await readN(f, 2))], [XOFF, XON]);
      await f.write(null, text('?'));
      await until(() => sent.length === 6, 'a write with IXON off');
      // TCXONC: TCOOFF and TCOON stop and start by hand; TCIOFF and TCION send the stop and start characters.
      sent.length = 0;
      await num(f, A.TCXONC, 0);
      await f.write(null, text('later'));
      await sleep(30);
      assert.equal(sent.length, 0);
      await num(f, A.TCXONC, 2);
      await until(() => sent.length === 1, 'TCIOFF');
      assert.equal(sent[0], XOFF, 'the stop character goes out ahead of what waits');
      await num(f, A.TCXONC, 1);
      await num(f, A.TCXONC, 3);
      await until(() => sent.length === 7, 'TCOON and TCION');
      assert.equal(str(Uint8Array.from(sent.filter((c) => c !== XON && c !== XOFF))), 'later');
      await fails(() => f.ioctl(null, A.TCXONC, 9), E.INVAL, 'TCXONC 9');
      // IXOFF: when the program does not read and the input is held back, the far end is told to stop; and to go on after.
      sent.length = 0;
      t.iflag = A.IXOFF;
      await setattr(f, t);
      let fed = 0;
      const feeding = (async () => {
        for (; fed < 24; fed++) await port.receive(new Uint8Array(4096).fill(0x30 + fed));
      })();
      await until(() => sent.includes(XOFF), 'the stop character');
      assert.ok((await num(f, A.FIONREAD)) >= 65536);
      assert.ok(!sent.includes(XON));
      await readN(f, 24 * 4096);
      await feeding;
      await until(() => sent.at(-1) === XON, 'the start character');
      // A line stopped when its last file is closed is not stopped for the next.
      await num(f, A.TCXONC, 0);
      f.unref();
      await until(() => !port.isOpen, 'the host\'s port to close');
      const g = await r.open();
      assert.equal(g.poll() & A.POLLOUT, A.POLLOUT);
      sent.length = 0;
      await g.write(null, text('new'));
      await until(() => sent.length === 3, 'a write after the line was opened again');
      g.unref();
    } finally {
      r.stop();
    }
  });

  it('stops as Linux does: IXON turned off lets what was held go, the far end does not undo TCOOFF, ISTRIP comes first', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      const sent: number[] = [];
      port.onData = (bytes) => void sent.push(...bytes);
      // A board's boot noise has a 0x13 in it: the line (IXON, as it starts) stops what it sends.
      await port.receive(Uint8Array.of(0x13));
      await until(() => (f.poll() & A.POLLOUT) === 0, 'the far end\'s XOFF');
      // pyserial then makes it raw, IXON off: what is written goes out (n_tty_set_termios(): start_tty()).
      const t = await raw(f);
      await f.write(null, text('hello'));
      await until(() => sent.length === 5, 'what was written once IXON is off', 2000);
      await within(num(f, A.TCSBRK, 1), 'tcdrain()');
      assert.equal(f.poll() & A.POLLOUT, A.POLLOUT);
      assert.equal(await num(f, A.TIOCOUTQ), 0);
      // A program's own stop (TCOOFF) holds against the far end's start character, and with IXANY against any.
      t.iflag = A.IXON | A.IXANY;
      await setattr(f, t);
      await num(f, A.TCXONC, 0);
      await f.write(null, text('wait'));
      await port.receive(Uint8Array.of(0x11, 0x61));
      assert.equal(str(await readN(f, 1)), 'a');
      await sleep(30);
      assert.equal(sent.length, 5, 'the far end\'s XON and IXANY do not undo TCOOFF');
      await num(f, A.TCXONC, 1);
      await until(() => sent.length === 9, 'TCOON', 2000);
      // ISTRIP: 0x93 is the stop character, 0x91 the start character, once stripped.
      t.iflag = A.IXON | A.ISTRIP;
      await setattr(f, t);
      await port.receive(Uint8Array.of(0x93, 0x62));
      assert.equal(str(await readN(f, 1)), 'b');
      await f.write(null, text('held'));
      await sleep(30);
      assert.equal(sent.length, 9, '0x93 stops it');
      await port.receive(Uint8Array.of(0x91));
      await until(() => sent.length === 13, '0x91 to start it', 2000);
      assert.equal(str(Uint8Array.from(sent)), 'hellowaitheld');
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('opens again at once while the last close waits for what was written to go out', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      await raw(f);
      port.held = true;
      await f.write(null, new Uint8Array(5000).fill(0x61));
      f.unref();
      await sleep(50);
      // The last close waits up to 30 s for what was written; an open ends that wait, and the line stays as it is.
      const g = await within(r.open(), 'an open while the last close waits', 2000);
      assert.equal(port.closes, 0);
      port.release();
      await within(num(g, A.TCSBRK, 1), 'tcdrain()');
      assert.equal(port.written, 5000);
      g.unref();
    } finally {
      r.stop();
    }
  });

  it('does not hold the line when what the port has does not go out: busy until it does, then as it was', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      const t = await raw(f);
      // A device that takes nothing: the port took what was written, and a close of its writer waits for it.
      port.stall = true;
      await f.write(null, text('stuck'));
      await until(async () => (await num(f, A.TIOCOUTQ)) === 0, 'the port to take it');
      // A change of speed closes the port: that waits a second, then the line is left as it was, busy.
      speed(t, B115200);
      await within(setattr(f, t), 'tcsetattr()', 4000);
      assert.equal((await getattr(f)).cflag & A.CBAUD, A.B9600, 'the line as it was');
      assert.match(r.dmesg(), /ttyUSB0: .* busy until/);
      await within(fails(() => r.open(), E.BUSY, 'another open'), 'another open', 1000);
      await within(num(f, A.TIOCMGET), 'TIOCMGET', 1000);
      // It went out: the port is closed, and opened again for the file still open, which goes on.
      port.release();
      await until(() => port.written === 5 && port.isOpen && port.opened.length === 2, 'the port opened again');
      assert.equal(port.opened[1].baudRate, 9600);
      await f.write(null, text('!'));
      await until(() => port.written === 6, 'a write after');
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('gives up what hardware flow control holds (CTS down) as the line closes or changes: stty crtscts, echo, stty -crtscts', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      // Nothing on CTS: with crtscts nothing goes out.
      port.cts = false;
      await r.ports();
      const f = await r.open();
      const t = await raw(f, (t) => (t.cflag |= A.CRTSCTS));
      await f.write(null, text('hi'));
      await until(async () => (await num(f, A.TIOCOUTQ)) === 0, 'the port to take it');
      f.unref();
      await sleep(50);
      const g = await within(r.open(), 'an open after the last close', 2000);
      t.cflag &= ~A.CRTSCTS;
      await within(setattr(g, t), 'stty -crtscts', 3000);
      assert.equal(port.opened.at(-1)!.flowControl, 'none');
      assert.equal(port.written, 0, 'what CTS held was given up');
      await g.write(null, text('ok'));
      await until(() => port.written === 2, 'a write without crtscts', 2000);
      g.unref();
      await until(() => !port.isOpen, 'the host\'s port to close');
    } finally {
      r.stop();
    }
  });

  it('keeps DTR up until what was written went out, as Linux closes a line (HUPCL after the wait)', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      await raw(f);
      port.stall = true;
      const dtr: boolean[] = [];
      port.onData = () => void dtr.push(port.signals.dataTerminalReady);
      await f.write(null, text('cmd'));
      await until(async () => (await num(f, A.TIOCOUTQ)) === 0, 'the port to take it');
      f.unref();
      await sleep(50);
      port.release();
      await until(() => !port.isOpen, 'the host\'s port to close');
      assert.deepEqual(dtr, [true], 'DTR was up as it went out (an Arduino is not reset before it has it)');
      assert.equal(port.signalLog.at(-1)!.dataTerminalReady, false, 'and goes down after');
    } finally {
      r.stop();
    }
  });

  it('sends what was written before the port closes, as echo > /dev/ttyUSB0 needs', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, rate: 2000, loopback: false });
      await r.ports();
      const f = await r.open();
      await raw(f);
      // One write is on its way to the port, two wait behind it.
      for (let i = 0; i < 3; i++) await f.write(null, new Uint8Array(100).fill(0x7a));
      f.unref();
      assert.equal(port.written, 0);
      await until(() => !port.isOpen, 'the host\'s port to close');
      assert.equal(port.written, 300, 'all of it went out first');
    } finally {
      r.stop();
    }
  });
});

describe('serial ports: unplugged and plugged in', () => {
  it('leaves the other ports\' ids in /sys when one goes (rfcomm0 and ttyUSB0 have the same minor)', async () => {
    const r = rig();
    try {
      r.fake.grant(CH340);
      const bt = r.fake.grant({ bluetoothServiceClassId: '00001101-0000-1000-8000-00805f9b34fb' });
      assert.deepEqual((await r.ports()).map((p) => p.path), ['/dev/ttyUSB0', '/dev/rfcomm0']);
      const vendor = '/sys/class/tty/ttyUSB0/device/../../idVendor';
      assert.equal(str(await r.kernel.readFile(vendor)), '1a86\n');
      bt.unplug();
      await until(() => !r.exists('/dev/rfcomm0'), 'rfcomm0 to go');
      assert.equal(str(await r.kernel.readFile(vendor)), '1a86\n');
      assert.doesNotMatch(r.dmesg(), /USB disconnect/);
    } finally {
      r.stop();
    }
  });

  it('keeps a port whose line has errors, however many come one after the other', async () => {
    const r = rig();
    try {
      const port = r.fake.grant({ ...CH340, loopback: false });
      await r.ports();
      const f = await r.open();
      await raw(f);
      // Each ends the port's stream, which then has a new one (Web Serial): twenty with no byte between them.
      const names = ['FramingError', 'ParityError', 'BufferOverrunError', 'BreakError'];
      const counted = async (): Promise<number> => {
        const c = (await f.ioctl(null, A.TIOCGICOUNT, 0)) as number[];
        return c[6] + c[8] + c[9] + c[10];
      };
      for (let i = 0; i < 20; i++) {
        port.lineError(names[i % 4]);
        await until(async () => (await counted()) === i + 1, `line error ${i + 1}`, 2000);
      }
      assert.deepEqual(((await f.ioctl(null, A.TIOCGICOUNT, 0)) as number[]).slice(6, 11), [5, 0, 5, 5, 5]);
      assert.ok(r.exists('/dev/ttyUSB0'));
      await port.receive(text('ok'));
      // The five breaks are NULs (no IGNBRK, no BRKINT), then what came.
      assert.deepEqual([...(await readN(f, 7, 2000))], [0, 0, 0, 0, 0, 0x6f, 0x6b]);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('takes a port whose read failed for lost, and does not bring it back before the host says it is gone', async () => {
    const r = rig();
    try {
      const port = r.fake.grant(CH340);
      await r.ports();
      const f = await r.open();
      // A browser fails the read first and says disconnect a moment later: meanwhile the host still lists the port.
      const from = r.events.length;
      port.lose();
      await until(() => !r.exists('/dev/ttyUSB0'), 'the node to go');
      await fails(() => f.write(null, text('x')), E.IO, 'a write to a port that is lost');
      await sleep(50);
      port.unplug();
      await sleep(50);
      const after = r.events.slice(from);
      assert.ok(!after.some((ports) => ports.length), `it came back for a moment: ${JSON.stringify(after)}`);
      assert.doesNotMatch(r.dmesg(), /ttyUSB1/);
      // Plugged in again: a new device (the open file holds ttyUSB0's number), which works.
      port.replug();
      await until(() => r.exists('/dev/ttyUSB1'), 'the port to come back');
      const g = await r.open('/dev/ttyUSB1');
      await raw(g);
      await g.write(null, text('back'));
      assert.equal(str(await readN(g, 4, 2000)), 'back');
      f.unref();
      g.unref();
    } finally {
      r.stop();
    }
  });

  it('hangs up the open files, removes the node, and says so', async () => {
    const r = rig();
    try {
      const port = r.fake.grant(CH340);
      await r.ports();
      const f = await r.open();
      await raw(f);
      let read = -1;
      const reading = Promise.resolve((await raw(f, (t) => (t.cc[A.VMIN] = 1)), f.read(null, 10))).then((b) => (read = b.byteLength));
      await sleep(30);
      assert.equal(read, -1, 'a reader waits');
      port.unplug();
      await within(reading, 'the read of an unplugged port');
      assert.equal(read, 0, 'the waiting read returns end of file');
      assert.equal((await f.read(null, 10)).byteLength, 0, 'and so does every read after');
      await fails(() => f.write(null, text('x')), E.IO, 'write');
      await fails(() => f.ioctl(null, A.TCGETS, 0), E.IO, 'tcgetattr');
      await fails(() => f.ioctl(null, A.TIOCMGET, 0), E.IO, 'TIOCMGET');
      await fails(() => f.ioctl(null, A.TCGETS2, 0), E.IO, 'TCGETS2');
      assert.equal(f.poll() & (A.POLLIN | A.POLLHUP | A.POLLERR), A.POLLIN | A.POLLHUP | A.POLLERR, 'select() says readable, read() gives nothing: pyserial takes that for a disconnect');
      assert.ok(!r.exists('/dev/ttyUSB0'));
      assert.ok(!r.exists('/sys/class/tty/ttyUSB0'));
      assert.ok(!r.exists('/sys/devices/usb1/1-1'));
      await fails(() => r.open(), E.NOENT, 'open of the node that is gone');
      assert.deepEqual(await r.ports(), []);
      assert.deepEqual(r.events.at(-1), []);
      assert.match(r.dmesg(), /usb 1-1: USB disconnect\n.*webserial ttyUSB0: converter now disconnected from ttyUSB0\n/);
      f.unref();
    } finally {
      r.stop();
    }
  });

  it('gives a port that is plugged in again the lowest free number, which an open file of the old one still holds', async () => {
    const r = rig();
    try {
      const port = r.fake.grant(CH340);
      const other = r.fake.grant(CP2102);
      assert.deepEqual((await r.ports()).map((p) => p.path), ['/dev/ttyUSB0', '/dev/ttyUSB1']);
      const f = await r.open();
      const t = await raw(f);
      speed(t, B115200);
      await setattr(f, t);
      port.unplug();
      await until(() => !r.exists('/dev/ttyUSB0'), 'the node to go');
      port.replug();
      await until(() => r.exists('/dev/ttyUSB2'), 'the port to come back');
      // As on Linux: ttyUSB0 is still held by the file that was hung up.
      assert.deepEqual((await r.ports()).map((p) => `${p.path} ${p.usbProductId?.toString(16)}`), ['/dev/ttyUSB1 ea60', '/dev/ttyUSB2 7523']);
      assert.equal((await f.read(null, 10)).byteLength, 0, 'the old file stays hung up');
      f.unref();
      port.unplug();
      await until(() => !r.exists('/dev/ttyUSB2'), 'the node to go again');
      port.replug();
      await until(() => r.exists('/dev/ttyUSB0'), 'the port to come back as ttyUSB0');
      // A device plugged in starts as new: 9600 8N1.
      const g = await r.open();
      assert.equal((await getattr(g)).cflag, A.B9600 | A.CS8 | A.CREAD | A.HUPCL | A.CLOCAL);
      await raw(g);
      await g.write(null, text('back'));
      assert.equal(str(await readN(g, 4)), 'back');
      g.unref();
      // The other was not touched by any of it.
      const h = await r.open('/dev/ttyUSB1');
      assert.equal(other.isOpen, true);
      h.unref();
    } finally {
      r.stop();
    }
  });

  it('follows a board that comes back as another device (into its bootloader and out) while a program has the old port open', async () => {
    const r = rig();
    try {
      const app = r.fake.grant(ESP_APP);
      assert.deepEqual(await r.service.serial('scan', ESP_APP), { path: '/dev/ttyUSB0', ...ESP_APP, open: false });
      const monitor = await r.open();
      await raw(monitor);
      // BOOT held and RESET pressed: the firmware's port goes; the ROM's is a device the user has not granted yet.
      app.unplug();
      await until(() => !r.exists('/dev/ttyUSB0'), 'the firmware\'s node to go');
      assert.deepEqual(await r.ports(), []);
      const rom = r.fake.grant(ESP_ROM);
      // Granted: the next number, as the monitor still holds ttyUSB0.
      assert.deepEqual(await r.service.serial('scan', ESP_ROM), { path: '/dev/ttyUSB1', ...ESP_ROM, open: false });
      assert.ok(!r.exists('/dev/ttyUSB0'), 'the old node does not come back with it');
      const flasher = await r.open('/dev/ttyUSB1');
      await raw(flasher);
      await flasher.write(null, text('sync'));
      assert.equal(str(await readN(flasher, 4)), 'sync');
      assert.equal((await monitor.read(null, 10)).byteLength, 0, 'the monitor stays hung up');
      await fails(() => monitor.write(null, text('x')), E.IO, 'the monitor\'s write');
      flasher.unref();
      // RESET: the ROM's port goes and the firmware's is back, granted as it was: nobody is asked.
      rom.unplug();
      app.replug();
      await until(async () => (await r.ports()).length === 1, 'the firmware\'s port to come back');
      assert.deepEqual(await r.ports(), [{ path: '/dev/ttyUSB1', ...ESP_APP, open: false }]);
      assert.deepEqual(r.events.at(-1), [{ path: '/dev/ttyUSB1', ...ESP_APP, open: false }]);
      assert.equal(str(await r.kernel.readFile('/sys/class/tty/ttyUSB1/device/../../idProduct')), '4001\n');
      // The monitor ends: its number is free for what comes next.
      monitor.unref();
      r.fake.grant(CH340);
      assert.deepEqual((await r.ports()).map((p) => p.path), ['/dev/ttyUSB1', '/dev/ttyUSB0']);
      const said = r.dmesg().split('\n').filter((l) => /New USB device|now attached|now disconnected/.test(l)).map((l) => l.replace(/^.*?\] /, ''));
      assert.deepEqual(said, [
        'usb 1-1: New USB device found, idVendor=303a, idProduct=4001',
        'usb 1-1: webserial converter now attached to ttyUSB0',
        'webserial ttyUSB0: converter now disconnected from ttyUSB0',
        'usb 1-2: New USB device found, idVendor=303a, idProduct=1001',
        'usb 1-2: webserial converter now attached to ttyUSB1',
        'webserial ttyUSB1: converter now disconnected from ttyUSB1',
        'usb 1-2: New USB device found, idVendor=303a, idProduct=4001',
        'usb 1-2: webserial converter now attached to ttyUSB1',
        'usb 1-1: New USB device found, idVendor=1a86, idProduct=7523',
        'usb 1-1: webserial converter now attached to ttyUSB0',
      ]);
    } finally {
      r.stop();
    }
  });

  it('finds the port the page says the user just chose, and one whose grant was taken back goes', async () => {
    const r = rig();
    try {
      const first = r.fake.grant(CH340);
      assert.deepEqual(await r.service.serial('scan', CH340), { path: '/dev/ttyUSB0', ...CH340, open: false });
      // Granted a moment after the page's requestPort() resolved.
      setTimeout(() => r.fake.grant(CP2102), 150);
      assert.deepEqual(await r.service.serial('scan', CP2102), { path: '/dev/ttyUSB1', ...CP2102, open: false });
      // The same device chosen again: the one the box has, once a new one had its time to come.
      let t0 = performance.now();
      assert.deepEqual(await r.service.serial('scan', CH340), { path: '/dev/ttyUSB0', ...CH340, open: false });
      assert.ok(performance.now() - t0 >= 1500, `${performance.now() - t0} ms`);
      // Two of a kind: the new one, also when it is listed a moment after.
      r.fake.grant(CH340);
      assert.deepEqual(await r.service.serial('scan', CH340), { path: '/dev/ttyUSB2', ...CH340, open: false });
      setTimeout(() => r.fake.grant(CH340), 300);
      t0 = performance.now();
      assert.deepEqual(await r.service.serial('scan', CH340), { path: '/dev/ttyUSB3', ...CH340, open: false });
      assert.ok(performance.now() - t0 < 1500, `${performance.now() - t0} ms`);
      // SerialPort.forget(): no event; the next look finds it gone.
      r.fake.forget(first);
      assert.deepEqual((await r.ports()).map((p) => p.path), ['/dev/ttyUSB1', '/dev/ttyUSB2', '/dev/ttyUSB3']);
      assert.ok(!r.exists('/dev/ttyUSB0'));
      await fails(() => r.service.serial('nonsense'), E.INVAL, 'an unknown call');
    } finally {
      r.stop();
    }
  });

  it('closes the host\'s ports when the kernel stops', async () => {
    const r = rig();
    const port = r.fake.grant(CH340);
    await r.ports();
    const f = await r.open();
    assert.equal(port.isOpen, true);
    r.stop();
    await until(() => !port.isOpen, 'the host\'s port to close');
    f.unref();
  });
});

describe('box.serial', () => {
  it('lists the box\'s ports and tells of their changes; under Node there is no chooser to ask', async () => {
    const fake = createFakeSerial();
    const port = fake.grant(CH340);
    const { box, kernel } = bootH5Box({ serialPorts: fake.serial, log: () => {} });
    try {
      assert.equal(box.serial.supported, false, 'no Web Serial in Node');
      await assert.rejects(() => box.serial.request(), { code: 'EOPNOTSUPP' });
      assert.equal(kernel.serial, undefined, 'none of that loaded the driver');
      const heard: string[] = [];
      const stop = box.serial.onChange((ports) => heard.push(ports.map((p) => `${p.path}${p.open ? ' open' : ''}`).join()));
      assert.deepEqual(await box.serial.ports(), [{ path: '/dev/ttyUSB0', ...CH340, open: false }]);
      const file = (await kernel.vfs.open(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/dev/ttyUSB0', RDWR, 0, null)).ref();
      await until(() => heard.includes('/dev/ttyUSB0 open'), 'the port open');
      file.unref();
      await until(() => heard.at(-1) === '/dev/ttyUSB0' && heard.length >= 3, 'the port closed');
      port.unplug();
      await until(() => heard.at(-1) === '', 'the port gone');
      stop();
      port.replug();
      await until(async () => (await box.serial.ports()).length === 1, 'the port back');
      assert.equal(heard.at(-1), '', 'a listener that was stopped hears no more');
      assert.equal(heard[0], '/dev/ttyUSB0', 'the ports as they were when it began to listen');
    } finally {
      await box.shutdown();
    }
  });

  it('fails with ENODEV in a box whose host has no serial ports', async () => {
    const { box } = bootH5Box({ log: () => {} });
    try {
      await assert.rejects(() => box.serial.ports(), { code: 'ENODEV' });
      assert.equal(box.serial.supported, false);
    } finally {
      await box.shutdown();
    }
  });
});

// --- with the image's programs ---------------------------------------------------------------------------

const withPrograms = hasApp('python3') && hasApp('coreutils') && hasApp('busybox');

/** pyserial's calls on Linux (serialposix.py), in its order, over a loopback plug: prints what a program sees. */
const PYSERIAL_SEQUENCE = `
import array, errno, fcntl, os, select, struct, termios, time
TCGETS2, TCSETS2, BOTHER = 0x802C542A, 0x402C542B, 0o010000
def mget(fd):
    return struct.unpack('I', fcntl.ioctl(fd, termios.TIOCMGET, struct.pack('I', 0)))[0]
def inq(fd):
    return struct.unpack('I', fcntl.ioctl(fd, termios.FIONREAD, struct.pack('I', 0)))[0]
def outq(fd):
    return struct.unpack('I', fcntl.ioctl(fd, termios.TIOCOUTQ, struct.pack('I', 0)))[0]
# Serial.open()
fd = os.open('/dev/ttyUSB0', os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
# _reconfigure_port(): 115200 8N1, raw, no flow control, VMIN 0 VTIME 0
iflag, oflag, cflag, lflag, ispeed, ospeed, cc = termios.tcgetattr(fd)
print('start', oct(cflag), ispeed == termios.B9600, ospeed == termios.B9600)
cflag |= termios.CLOCAL | termios.CREAD
lflag &= ~(termios.ICANON | termios.ECHO | termios.ECHOE | termios.ECHOK | termios.ECHONL | termios.ISIG | termios.IEXTEN)
for flag in ('ECHOCTL', 'ECHOKE'):
    lflag &= ~getattr(termios, flag)
oflag &= ~(termios.OPOST | termios.ONLCR | termios.OCRNL)
iflag &= ~(termios.INLCR | termios.IGNCR | termios.ICRNL | termios.IGNBRK | termios.PARMRK)
ispeed = ospeed = termios.B115200
cflag &= ~termios.CSIZE
cflag |= termios.CS8
cflag &= ~termios.CSTOPB
iflag &= ~(termios.INPCK | termios.ISTRIP)
cflag &= ~(termios.PARENB | termios.PARODD | 0o10000000000)  # CMSPAR, as pyserial spells it
iflag &= ~(termios.IXON | termios.IXOFF | termios.IXANY)
cflag &= ~termios.CRTSCTS
cc[termios.VMIN] = 0
cc[termios.VTIME] = 0
termios.tcsetattr(fd, termios.TCSANOW, [iflag, oflag, cflag, lflag, ispeed, ospeed, cc])
got = termios.tcgetattr(fd)
print('configured', got[4] == termios.B115200, got[5] == termios.B115200, got[3], got[0], got[1])
# _update_dtr_state(), _update_rts_state()
fcntl.ioctl(fd, termios.TIOCMBIS, struct.pack('I', termios.TIOCM_DTR))
fcntl.ioctl(fd, termios.TIOCMBIS, struct.pack('I', termios.TIOCM_RTS))
# _reset_input_buffer()
termios.tcflush(fd, termios.TCIFLUSH)
print('lines', hex(mget(fd)))
# write(): select for writing, os.write
_, ready, _ = select.select([], [fd], [], 1.0)
print('writable', bool(ready), os.write(fd, b'hello pyserial'))
# flush()
termios.tcdrain(fd)
print('out_waiting', outq(fd))
# read(14) with a timeout: select, os.read
data = bytearray()
deadline = time.time() + 5
while len(data) < 14:
    ready, _, _ = select.select([fd], [], [], deadline - time.time())
    if not ready:
        break
    data.extend(os.read(fd, 14 - len(data)))
print('read', bytes(data), 'in_waiting', inq(fd))
# read with a timeout and nothing coming: select times out, a non-blocking read gives nothing
t0 = time.time()
ready, _, _ = select.select([fd], [], [], 0.25)
print('timeout', ready, 0.2 < time.time() - t0 < 1.0, os.read(fd, 10))
p = select.poll()
p.register(fd, select.POLLIN)
t0 = time.time()
print('poll', p.poll(150), 0.1 < time.time() - t0 < 1.0)
# rts, dtr properties; cts, dsr, ri, cd
fcntl.ioctl(fd, termios.TIOCMBIC, struct.pack('I', termios.TIOCM_RTS))
m = mget(fd)
print('rts off', bool(m & termios.TIOCM_CTS), bool(m & termios.TIOCM_DSR), bool(m & termios.TIOCM_RNG), bool(m & termios.TIOCM_CD))
fcntl.ioctl(fd, termios.TIOCMBIC, struct.pack('I', termios.TIOCM_DTR))
m = mget(fd)
print('dtr off', bool(m & termios.TIOCM_CTS), bool(m & termios.TIOCM_DSR), bool(m & termios.TIOCM_RNG), bool(m & termios.TIOCM_CD))
# esptool's reset: TIOCMGET, then TIOCMSET with both lines
status = mget(fd)
fcntl.ioctl(fd, termios.TIOCMSET, struct.pack('I', (status | termios.TIOCM_RTS) & ~termios.TIOCM_DTR))
time.sleep(0.1)
fcntl.ioctl(fd, termios.TIOCMSET, struct.pack('I', (status | termios.TIOCM_DTR) & ~termios.TIOCM_RTS))
time.sleep(0.05)
fcntl.ioctl(fd, termios.TIOCMSET, struct.pack('I', status & ~(termios.TIOCM_DTR | termios.TIOCM_RTS)))
print('reset', hex(mget(fd)))
# send_break(), break_condition
termios.tcsendbreak(fd, 0)
fcntl.ioctl(fd, 0x5427)   # TIOCSBRK, TIOCCBRK: pyserial has the numbers where termios has not the names
fcntl.ioctl(fd, 0x5428)
ready, _, _ = select.select([fd], [], [], 1.0)
print('break read back', os.read(fd, 10))
# reset_output_buffer(), reset_input_buffer()
termios.tcflush(fd, termios.TCOFLUSH)
termios.tcflush(fd, termios.TCIFLUSH)
# a baud rate without a B constant: tcsetattr with BOTHER, then _set_special_baudrate()
got = termios.tcgetattr(fd)
got[4] = got[5] = BOTHER
termios.tcsetattr(fd, termios.TCSANOW, got)
buf = array.array('i', [0] * 64)
fcntl.ioctl(fd, TCGETS2, buf)
buf[2] &= ~termios.CBAUD
buf[2] |= BOTHER
buf[9] = buf[10] = 74880
fcntl.ioctl(fd, TCSETS2, buf)
buf = array.array('i', [0] * 64)
fcntl.ioctl(fd, TCGETS2, buf)
print('custom', oct(buf[2] & termios.CBAUD), buf[9], buf[10])
os.write(fd, b'at 74880')
time.sleep(0.2)
print('read', os.read(fd, 100))
# what pyserial does not use, and how it fails
for name, req in (('TIOCGRS485', 0x542E), ('TIOCGSERIAL', 0x541E)):
    try:
        fcntl.ioctl(fd, req, array.array('i', [0] * 32))
        print(name, 'ok')
    except OSError as e:
        print(name, errno.errorcode[e.errno])
fcntl.flock(fd, fcntl.LOCK_UN)
os.close(fd)
print('closed')
`;

describe('serial ports: programs', { skip: withPrograms ? false : 'the image has no Python and coreutils (demo/apps)' }, () => {
  async function boxed(options: FakePortOptions = CH340): Promise<{ tk: TestKernel; port: FakePort; fake: Fake; sh(cmd: string, timeoutMs?: number): Promise<{ code: number | null; stdout: string; stderr: string }> }> {
    const fake = createFakeSerial();
    const port = fake.grant(options);
    const tk = await bootRootfs({ kernel: { serialPorts: fake.serial, serial: true } });
    await until(() => {
      try {
        tk.kernel.vfs.resolveInode(tk.kernel.hostCtx, tk.kernel.vfs.root, '/dev/ttyUSB0', false, null);
        return true;
      } catch {
        return false;
      }
    }, '/dev/ttyUSB0');
    return { tk, port, fake, sh: (cmd, timeoutMs = 30000) => tk.exec(['sh', '-c', cmd], { timeoutMs }) };
  }
  const py = (source: string): string => `python3 - <<'PY'\n${source}\nPY`;
  /** Shell functions: until process $1 has the port open; until file $1 has $2 bytes. Neither for more than 10 s. */
  const WAITS = `opened() { n=0; until ls -l /proc/$1/fd 2>/dev/null | grep -q ttyUSB0; do sleep 0.05; n=$((n+1)); [ $n -lt 200 ] || return 1; done; }
filled() { n=0; until [ "$(wc -c < $1)" -ge $2 ]; do sleep 0.05; n=$((n+1)); [ $n -lt 200 ] || return 1; done; }
`;

  it('ls, stty -F and dmesg show a USB serial port as Linux does, and stty\'s settings stay', async () => {
    const { tk, port, sh } = await boxed();
    try {
      let r = await sh('ls -l /dev/ttyUSB0 | cut -d" " -f1-6; stty -F /dev/ttyUSB0; dmesg | grep -c ttyUSB0');
      assert.equal(r.stdout, 'crw-rw---- 1 root dialout 188, 0\nspeed 9600 baud; line = 0;\n-brkint -imaxbel\n1\n', r.stderr);
      r = await sh('stty -F /dev/ttyUSB0 115200 cs7 parenb -cstopb raw -echo && stty -F /dev/ttyUSB0 speed && stty -F /dev/ttyUSB0 -a | grep -o "cs7 \\|parenb \\|-icanon \\|-echo \\|min = 1"');
      assert.equal(r.stdout, '115200\nmin = 1\nparenb \ncs7 \n-icanon \n-echo \n', r.stderr);
      assert.equal(port.opened.at(-1)!.baudRate, 115200);
      assert.deepEqual([port.opened.at(-1)!.dataBits, port.opened.at(-1)!.parity], [7, 'even']);
      await until(() => !port.isOpen, 'the host\'s port to close after stty');
    } finally {
      tk.stop();
    }
  });

  it('cat reads what echo writes, raw and by lines', async () => {
    const { tk, sh } = await boxed();
    try {
      let r = await sh(`${WAITS}stty -F /dev/ttyUSB0 raw -echo; cat /dev/ttyUSB0 > /tmp/raw & opened $!; printf "one\\rtwo\\n\\003" > /dev/ttyUSB0; filled /tmp/raw 9; kill $!; wait; od -An -c /tmp/raw`);
      assert.equal(r.stdout.replace(/\s+/g, ' ').trim(), 'o n e \\r t w o \\n 003', r.stderr);
      // Canonical (cooked) without echo: lines, CR as NL; the plug sends back what the port is sent, NL as CR NL.
      r = await sh(`${WAITS}stty -F /dev/ttyUSB0 sane -echo 9600; cat /dev/ttyUSB0 > /tmp/cooked & opened $!; echo line one > /dev/ttyUSB0; echo line two > /dev/ttyUSB0; filled /tmp/cooked 20; kill $!; wait; od -An -c /tmp/cooked`);
      assert.equal(r.stdout.replace(/\s+/g, ' ').trim(), 'l i n e o n e \\n \\n l i n e t w o \\n \\n', r.stderr);
    } finally {
      tk.stop();
    }
  });

  it('Python\'s termios, fcntl.ioctl and select work in the order pyserial calls them', async () => {
    const { tk, port, sh } = await boxed();
    try {
      const r = await sh(py(PYSERIAL_SEQUENCE));
      assert.equal(r.stderr, '');
      assert.deepEqual(r.stdout.trimEnd().split('\n'), [
        `start ${'0o' + (A.B9600 | A.CS8 | A.CREAD | A.HUPCL | A.CLOCAL).toString(8)} True True`,
        'configured True True 0 0 0',
        'lines 0x166',
        'writable True 14',
        'out_waiting 0',
        "read b'hello pyserial' in_waiting 0",
        "timeout [] True b''",
        'poll [] True',
        'rts off False True False True',
        'dtr off False False False False',
        'reset 0x0',
        "break read back b'\\x00\\x00'",
        'custom 0o10000 74880 74880',
        "read b'at 74880'",
        'TIOCGRS485 ENOTTY',
        'TIOCGSERIAL ENOTTY',
        'closed',
      ]);
      assert.deepEqual(port.opened.map((o) => o.baudRate), [9600, 115200, 74880]);
      // esptool's reset: RTS alone, 100 ms, DTR alone, 50 ms, both off: three steps, each one setSignals().
      const lines = port.signalLog.filter((s) => s.break === undefined);
      const at = lines.findIndex((s, i) => !s.dataTerminalReady && s.requestToSend && lines[i + 1]?.dataTerminalReady && !lines[i + 1].requestToSend);
      assert.ok(at >= 0, 'RTS alone, then DTR alone');
      const steps = lines.slice(at, at + 3);
      assert.deepEqual(steps.map((s) => [s.dataTerminalReady, s.requestToSend]), [[false, true], [true, false], [false, false]]);
      assert.ok(steps[1].at - steps[0].at >= 95 && steps[2].at - steps[1].at >= 45, `${steps[1].at - steps[0].at} ms, ${steps[2].at - steps[1].at} ms`);
    } finally {
      tk.stop();
    }
  });

  it('carries 1 MiB through the line with a slow reader, two processes having it open', async () => {
    const { tk, port, sh } = await boxed();
    try {
      const r = await sh(
        `stty -F /dev/ttyUSB0 raw -echo 115200
cat > /tmp/reader.py <<'PY'
import hashlib, os, sys, time
fd = os.open('/dev/ttyUSB0', os.O_RDONLY | os.O_NOCTTY)
open('/tmp/reader.ready', 'w').close()
h = hashlib.sha256()
n = 0
while n < 1 << 20:
    data = os.read(fd, 8192)
    h.update(data)
    n += len(data)
    if n < 1 << 18:
        time.sleep(0.002)
print('read', n, h.hexdigest())
PY
python3 /tmp/reader.py > /tmp/reader.out &
while [ ! -e /tmp/reader.ready ]; do sleep 0.05; done
${py(`
import hashlib, os, time
data = bytes((i * 131 + (i >> 9)) & 0xff for i in range(1 << 20))
fd = os.open('/dev/ttyUSB0', os.O_WRONLY | os.O_NOCTTY)
t0 = time.time()
n = 0
while n < len(data):
    n += os.write(fd, data[n:n + 65536])
import termios
termios.tcdrain(fd)
print('wrote', n, hashlib.sha256(data).hexdigest())
os.close(fd)
`)}
wait
cat /tmp/reader.out`,
        30000,
      );
      assert.equal(r.stderr, '');
      const [wrote, read] = r.stdout.trimEnd().split('\n');
      assert.match(wrote, /^wrote 1048576 [0-9a-f]{64}$/);
      assert.equal(read, wrote.replace('wrote', 'read'), 'every byte came through, in order');
      assert.equal(port.written, 1 << 20);
    } finally {
      tk.stop();
    }
  });

  it('non-blocking reads and writes say EAGAIN, and a user outside dialout cannot open the port', async () => {
    const { tk, port, sh } = await boxed({ ...CH340, loopback: false });
    try {
      port.held = true;
      const r = await sh(
        py(`
import errno, fcntl, os, select, sys, termios
def say(*words):
    os.write(1, (' '.join(str(w) for w in words) + chr(10)).encode())
print = say   # the children end with _exit(): nothing is left in a buffer
fd = os.open('/dev/ttyUSB0', os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
a = termios.tcgetattr(fd)
a[0] = a[1] = a[3] = 0
a[6][termios.VMIN] = 1
a[6][termios.VTIME] = 0
termios.tcsetattr(fd, termios.TCSANOW, a)
try:
    os.read(fd, 1)
except OSError as e:
    print('read', errno.errorcode[e.errno])
n = 0
try:
    while True:
        n += os.write(fd, bytes(4096))
except OSError as e:
    print('write', errno.errorcode[e.errno], n)
print('select', select.select([fd], [fd], [], 0.1)[:2])
# TIOCEXCL: no other user opens it; and the node is root's and dialout's.
fcntl.ioctl(fd, termios.TIOCEXCL)
if os.fork() == 0:
    os.setgroups([20])
    os.setgid(1000)
    os.setuid(1000)
    try:
        os.open('/dev/ttyUSB0', os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        print('exclusive open ok')
    except OSError as e:
        print('exclusive', errno.errorcode[e.errno])
    os._exit(0)
os.wait()
fcntl.ioctl(fd, termios.TIOCNXCL)
if os.fork() == 0:
    os.setgroups([20])
    os.setgid(1000)
    os.setuid(1000)
    os.close(os.open('/dev/ttyUSB0', os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK))
    print('dialout opens it')
    os._exit(0)
os.wait()
if os.fork() == 0:
    os.setgroups([])
    os.setgid(1000)
    os.setuid(1000)
    try:
        os.open('/dev/ttyUSB0', os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    except OSError as e:
        print('others', errno.errorcode[e.errno])
    os._exit(0)
os.wait()
termios.tcflush(fd, termios.TCOFLUSH)
os.close(fd)
`),
      );
      assert.equal(r.stderr, '');
      // A line queues 4 KiB, as a Linux USB serial driver does.
      assert.equal(r.stdout, 'read EAGAIN\nwrite EAGAIN 4096\nselect ([], [])\nexclusive EBUSY\ndialout opens it\nothers EACCES\n');
      port.release();
    } finally {
      tk.stop();
    }
  });

  it('a write takes what the line queues: O_NONBLOCK says how much, a signal ends a blocking one with the count written', async () => {
    // 1000 bytes a second: what the line hands the port (4 KiB at once) stays in it for 4 s.
    const { tk, sh } = await boxed({ ...CH340, loopback: false, rate: 1000 });
    try {
      const r = await sh(
        py(`
import errno, fcntl, os, signal, struct, termios, time
def outq():
    return struct.unpack('I', fcntl.ioctl(fd, termios.TIOCOUTQ, struct.pack('I', 0)))[0]
fd = os.open('/dev/ttyUSB0', os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
a = termios.tcgetattr(fd)
a[1] = termios.OPOST | termios.ONLCR
termios.tcsetattr(fd, termios.TCSANOW, a)
print('newlines', os.write(fd, b'\\n' * 3000), outq())
termios.tcflush(fd, termios.TCOFLUSH)
a[1] = 0
termios.tcsetattr(fd, termios.TCSANOW, a)
print('nonblock', os.write(fd, bytes(200000)), outq())
try:
    os.write(fd, b'x')
except OSError as e:
    print('then', errno.errorcode[e.errno])
termios.tcflush(fd, termios.TCOFLUSH)
fcntl.fcntl(fd, fcntl.F_SETFL, fcntl.fcntl(fd, fcntl.F_GETFL) & ~os.O_NONBLOCK)
signal.signal(signal.SIGALRM, lambda *_: None)
signal.setitimer(signal.ITIMER_REAL, 0.3)
t0 = time.time()
print('blocking', os.write(fd, bytes(10000)), outq(), 0.2 < time.time() - t0 < 3)
termios.tcflush(fd, termios.TCOFLUSH)
os.close(fd)
`),
        15000,
      );
      assert.equal(r.stdout, 'newlines 2048 4096\nnonblock 4096 4096\nthen EAGAIN\nblocking 4096 4096 True\n', r.stderr);
    } finally {
      tk.stop();
    }
  });

  it('a signal ends an open that waits for the port, as Ctrl-C does', async () => {
    const { tk, port, sh } = await boxed({ ...CH340, loopback: false });
    try {
      // What was written stays in the port: the last close waits for it, an open after waits for that.
      port.stall = true;
      const r = await sh(
        py(`
import os, signal, time
fd = os.open('/dev/ttyUSB0', os.O_RDWR | os.O_NOCTTY)
os.write(fd, b'stuck')
os.close(fd)
time.sleep(0.2)
class Alarm(Exception):
    pass
def ring(*_):
    raise Alarm()
signal.signal(signal.SIGALRM, ring)
signal.setitimer(signal.ITIMER_REAL, 0.5)
t0 = time.time()
try:
    os.open('/dev/ttyUSB0', os.O_RDWR | os.O_NOCTTY)
    print('opened')
except Alarm:
    print('interrupted', 0.3 < time.time() - t0 < 3)
`),
        15000,
      );
      assert.equal(r.stdout, 'interrupted True\n', r.stderr);
      port.release();
      await until(() => port.written === 5 && !port.isOpen, 'what was in the port to go out, and the port to close');
    } finally {
      tk.stop();
    }
  });

  it('a session whose controlling terminal is the port hears SIGHUP when it is unplugged, and pyserial\'s read sees the disconnect', async () => {
    const { tk, port, sh } = await boxed();
    try {
      const running = sh(
        py(`
import os, select, signal, sys, termios
os.setsid()
fd = os.open('/dev/ttyUSB0', os.O_RDWR | os.O_NONBLOCK)   # no O_NOCTTY: a session leader takes it
print('ctty', os.tcgetpgrp(fd) == os.getpgrp())
hups = []
signal.signal(signal.SIGHUP, lambda *a: hups.append(1))
a = termios.tcgetattr(fd)
a[0] = a[1] = a[3] = 0
a[6][termios.VMIN] = 0
a[6][termios.VTIME] = 0
termios.tcsetattr(fd, termios.TCSANOW, a)
open('/tmp/ready', 'w').close()
while True:
    ready, _, _ = select.select([fd], [], [], 10)
    if ready:
        break
print('select ready', bool(ready), 'read', os.read(fd, 10), 'hup', len(hups))
try:
    os.write(fd, b'x')
except OSError as e:
    print('write', e.errno)
try:
    termios.tcgetattr(fd)
except termios.error as e:
    print('tcgetattr', e.args[0])
print('node', os.path.exists('/dev/ttyUSB0'))
`),
      );
      await until(() => {
        try {
          tk.kernel.vfs.resolveInode(tk.kernel.hostCtx, tk.kernel.vfs.root, '/tmp/ready', false, null);
          return true;
        } catch {
          return false;
        }
      }, 'the program to be ready', 20000);
      await sleep(100);
      port.unplug();
      const r = await running;
      assert.equal(r.stderr, '');
      assert.equal(r.stdout, "ctty True\nselect ready True read b'' hup 1\nwrite 5\ntcgetattr 5\nnode False\n");
    } finally {
      tk.stop();
    }
  });
});
