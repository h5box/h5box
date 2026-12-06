// A serial line's settings (src/serial/line.ts): what a termios asks of the line, what a port is opened with, and
// what a program reads back; and the WALI adapter for the ioctls a serial line adds (termios2, the modem lines'
// int, the counters). The driver itself runs against a loopback plug in tests/integration/serial.test.ts.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import { K } from '../../src/shared/kcalls.ts';
import { Mem } from '../../src/runtime/mem.ts';
import { createWaliSyscalls, type WaliHost } from '../../src/runtime/wali/syscalls.ts';
import { lineOf, sameLine, settle, speedBits, speedOf } from '../../src/serial/line.ts';

const B = { B0: 0, B50: 1, B9600: 0o15, B38400: 0o17, B57600: 0o10001, B115200: 0o10002, B921600: 0o10007, B4000000: 0o10017 };
/** 9600 8N1 as a USB serial port starts. */
const START = A.B9600 | A.CS8 | A.CREAD | A.HUPCL | A.CLOCAL;

describe('serial line: speeds', () => {
  it('reads the speed c_cflag names', () => {
    assert.equal(speedOf(B.B0, 123), 0);
    assert.equal(speedOf(B.B50, 123), 50);
    assert.equal(speedOf(B.B9600, 123), 9600);
    assert.equal(speedOf(B.B38400, 123), 38400);
    assert.equal(speedOf(B.B57600, 123), 57600);
    assert.equal(speedOf(B.B115200, 123), 115200);
    assert.equal(speedOf(B.B921600, 123), 921600);
    assert.equal(speedOf(B.B4000000, 123), 4000000);
    assert.equal(speedOf(START | A.CRTSCTS, 123), 9600, 'only the CBAUD bits count');
  });

  it('takes the speed of a termios2 with BOTHER', () => {
    assert.equal(speedOf(A.BOTHER, 250000), 250000);
    assert.equal(speedOf(A.BOTHER | A.CS8, 74880), 74880);
  });

  it('names a speed by its B* constant when it has one, as Linux prefers', () => {
    assert.equal(speedBits(0), B.B0);
    assert.equal(speedBits(9600), B.B9600);
    assert.equal(speedBits(115200), B.B115200);
    assert.equal(speedBits(4000000), B.B4000000);
    assert.equal(speedBits(250000), A.BOTHER);
    assert.equal(speedBits(74880), A.BOTHER);
    for (const speed of [50, 75, 110, 134, 150, 200, 300, 600, 1200, 1800, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 500000, 576000, 921600, 1000000, 1152000, 1500000, 2000000, 2500000, 3000000, 3500000, 4000000]) {
      assert.equal(speedOf(speedBits(speed), 1), speed, `B${speed} round trip`);
      assert.notEqual(speedBits(speed), A.BOTHER, `B${speed} has a name`);
    }
  });
});

describe('serial line: what a port is opened with', () => {
  it('maps c_cflag to Web Serial options', () => {
    assert.deepEqual(lineOf(START, 9600), { baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' });
    assert.deepEqual(lineOf(B.B115200 | A.CS7 | A.PARENB | A.CSTOPB | A.CREAD, 115200), { baudRate: 115200, dataBits: 7, stopBits: 2, parity: 'even', flowControl: 'none' });
    assert.deepEqual(lineOf(A.CS8 | A.PARENB | A.PARODD | A.CRTSCTS, 300), { baudRate: 300, dataBits: 8, stopBits: 1, parity: 'odd', flowControl: 'hardware' });
    assert.equal(lineOf(A.CS8 | A.PARODD, 9600).parity, 'none', 'PARODD without PARENB is no parity');
  });

  it('tells a change that needs the port opened anew from one that does not', () => {
    const line = lineOf(START, 9600);
    assert.ok(sameLine(line, lineOf(START & ~A.HUPCL & ~A.CLOCAL & ~A.CREAD, 9600)), 'HUPCL, CLOCAL, CREAD are not the port\'s');
    assert.ok(!sameLine(line, lineOf(START, 19200)));
    assert.ok(!sameLine(line, lineOf((START & ~A.CSIZE) | A.CS7, 9600)));
    assert.ok(!sameLine(line, lineOf(START | A.CSTOPB, 9600)));
    assert.ok(!sameLine(line, lineOf(START | A.PARENB, 9600)));
    assert.ok(!sameLine(lineOf(START | A.PARENB, 9600), lineOf(START | A.PARENB | A.PARODD, 9600)));
    assert.ok(!sameLine(line, lineOf(START | A.CRTSCTS, 9600)));
  });
});

describe('serial line: what the line takes of what was asked', () => {
  it('takes a B* speed and reports it', () => {
    assert.deepEqual(settle((START & ~A.CBAUD) | B.B115200, 9600, START, 9600), { cflag: (START & ~A.CBAUD) | B.B115200, speed: 115200 });
  });

  it('takes any speed through BOTHER, and names it if it has a B*', () => {
    const asked = (START & ~A.CBAUD) | A.BOTHER;
    assert.deepEqual(settle(asked, 250000, START, 9600), { cflag: asked, speed: 250000 });
    assert.deepEqual(settle(asked, 115200, START, 9600), { cflag: (START & ~A.CBAUD) | B.B115200, speed: 115200 });
  });

  it('keeps the line\'s speed when a plain termios says BOTHER (the speed is in a termios2 only)', () => {
    const asked = (START & ~A.CBAUD) | A.BOTHER;
    assert.deepEqual(settle(asked, 250000, asked, 250000), { cflag: asked, speed: 250000 });
  });

  it('leaves the line\'s speed at B0 and keeps B0 in c_cflag (the hangup is the driver\'s)', () => {
    assert.deepEqual(settle(START & ~A.CBAUD, 0, START, 9600), { cflag: START & ~A.CBAUD, speed: 9600 });
  });

  it('keeps the size the line had for 5 and 6 data bits, which Web Serial has not', () => {
    const cs7 = (START & ~A.CSIZE) | A.CS7;
    assert.equal(settle((START & ~A.CSIZE) | A.CS5, 9600, START, 9600).cflag, START);
    assert.equal(settle((START & ~A.CSIZE) | A.CS6, 9600, cs7, 9600).cflag, cs7);
    assert.equal(settle(cs7, 9600, START, 9600).cflag, cs7, '7 bits are taken');
  });

  it('drops mark and space parity and an input speed of its own', () => {
    const got = settle((START | A.PARENB | A.CMSPAR | (B.B50 << A.IBSHIFT)) >>> 0, 9600, START, 9600);
    assert.equal(got.cflag, START | A.PARENB);
    assert.equal(got.speed, 9600);
  });

  it('keeps bit 31 (CRTSCTS) an unsigned c_cflag', () => {
    const got = settle((START | A.CRTSCTS) >>> 0, 9600, START, 9600);
    assert.equal(got.cflag, (START | A.CRTSCTS) >>> 0);
    assert.ok(got.cflag > 0);
    assert.equal(lineOf(got.cflag, got.speed).flowControl, 'hardware');
  });
});

describe('WALI adapter for a serial line\'s ioctls', () => {
  /** SYS_ioctl over a kernel that answers `answer(request, arg)`, with the calls it got. */
  function adapter(answer: (req: number, arg: unknown) => unknown) {
    const mem = new Mem(new WebAssembly.Memory({ initial: 1 }));
    const calls: { req: number; arg: unknown }[] = [];
    const sys = {
      call: (nr: number, _fd: number, req: number, arg: unknown): unknown => {
        assert.equal(nr, K.ioctl);
        calls.push({ req, arg });
        return answer(req, arg);
      },
    };
    const wali = createWaliSyscalls({ mem, sys } as unknown as WaliHost);
    const ioctl = wali.SYS_ioctl as (fd: number, req: number, argp: number) => number;
    return { mem, calls, ioctl };
  }
  const cc = Uint8Array.from({ length: A.NCCS_KERNEL }, (_, i) => i + 1);
  const P = 256;

  it('writes a struct termios2 with the line\'s speed both ways', () => {
    const { mem, ioctl } = adapter(() => ({ iflag: 1, oflag: 2, cflag: (A.BOTHER | A.CS8 | A.CRTSCTS) >>> 0, lflag: 4, line: 0, cc, ospeed: 250000 }));
    mem.u8.fill(0xee, P, P + 64);
    assert.equal(ioctl(3, A.TCGETS2, P), 0);
    assert.deepEqual([mem.u32(P), mem.u32(P + 4), mem.u32(P + 8), mem.u32(P + 12)], [1, 2, (A.BOTHER | A.CS8 | A.CRTSCTS) >>> 0, 4]);
    assert.deepEqual([...mem.u8.subarray(P + 17, P + 36)], [...cc]);
    assert.equal(mem.u32(P + 36), 250000, 'c_ispeed');
    assert.equal(mem.u32(P + 40), 250000, 'c_ospeed');
    assert.equal(mem.u8[P + 44], 0xee, 'struct termios2 is 44 bytes');
  });

  it('leaves the bytes after a struct termios alone for TCGETS', () => {
    const { mem, ioctl } = adapter(() => ({ iflag: 1, oflag: 2, cflag: 3, lflag: 4, line: 0, cc }));
    mem.u8.fill(0xee, P, P + 64);
    assert.equal(ioctl(3, A.TCGETS, P), 0);
    assert.equal(mem.u8[P + 36], 0xee, 'struct termios is 36 bytes');
  });

  it('reads a struct termios2 with its c_ospeed for the three TCSETS*2', () => {
    for (const req of [A.TCSETS2, A.TCSETSW2, A.TCSETSF2]) {
      const { mem, calls, ioctl } = adapter(() => 0);
      mem.setU32(P, 0x11);
      mem.setU32(P + 4, 0x22);
      mem.setU32(P + 8, A.BOTHER | A.CS8);
      mem.setU32(P + 12, 0x44);
      mem.u8.set(cc, P + 17);
      mem.setU32(P + 36, 1200);
      mem.setU32(P + 40, 74880);
      assert.equal(ioctl(3, req, P), 0);
      const arg = calls[0].arg as { iflag: number; cflag: number; cc: Uint8Array; ospeed: number };
      assert.equal(calls[0].req, req);
      assert.equal(arg.iflag, 0x11);
      assert.equal(arg.cflag, A.BOTHER | A.CS8);
      assert.deepEqual([...arg.cc], [...cc]);
      assert.equal(arg.ospeed, 74880);
    }
  });

  it('gives a plain termios no speed: it reads nothing after its 36 bytes, which may be where the memory ends', () => {
    const { mem, calls, ioctl } = adapter(() => 0);
    mem.setU32(P + 40, 74880);
    for (const req of [A.TCSETS, A.TCSETSW, A.TCSETSF]) {
      assert.equal(ioctl(3, req, P), 0);
      assert.equal(ioctl(3, req, mem.size - 36), 0);
    }
    assert.deepEqual(calls.map((c) => (c.arg as { ospeed?: number }).ospeed), [0, 0, 0, 0, 0, 0]);
  });

  it('passes the modem lines as an int in, and out', () => {
    const { mem, calls, ioctl } = adapter((req) => (req === A.TIOCMGET ? A.TIOCM_DTR | A.TIOCM_CTS | A.TIOCM_DSR : 0));
    mem.setI32(P, 0);
    assert.equal(ioctl(3, A.TIOCMGET, P), 0);
    assert.equal(mem.i32at(P), A.TIOCM_DTR | A.TIOCM_CTS | A.TIOCM_DSR);
    for (const req of [A.TIOCMSET, A.TIOCMBIS, A.TIOCMBIC]) {
      mem.setI32(P, A.TIOCM_DTR | A.TIOCM_RTS);
      assert.equal(ioctl(3, req, P), 0);
      assert.deepEqual(calls.at(-1), { req, arg: A.TIOCM_DTR | A.TIOCM_RTS });
    }
  });

  it('writes a struct serial_icounter_struct: 11 counts, 9 reserved', () => {
    const { mem, ioctl } = adapter(() => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    mem.u8.fill(0xee, P, P + 96);
    assert.equal(ioctl(3, A.TIOCGICOUNT, P), 0);
    assert.deepEqual(
      Array.from({ length: 20 }, (_, i) => mem.i32at(P + 4 * i)),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    );
    assert.equal(mem.u8[P + 80], 0xee, 'the struct is 80 bytes');
  });

  it('passes an errno on and writes nothing', () => {
    for (const req of [A.TCGETS2, A.TIOCMGET, A.TIOCGICOUNT, A.TCSETS2, A.TIOCMSET]) {
      const { mem, ioctl } = adapter(() => -5);
      mem.u8.fill(0xee, P, P + 96);
      assert.equal(ioctl(3, req, P), -5);
      assert.ok(mem.u8.subarray(P, P + 96).every((b) => b === 0xee));
    }
  });

  it('passes the requests that take an int by value, or nothing, as they are', () => {
    const { calls, ioctl } = adapter(() => 0);
    for (const [req, arg] of [[A.TCSBRK, 1], [A.TCSBRKP, 3], [A.TIOCSBRK, 0], [A.TIOCCBRK, 0], [A.TIOCMIWAIT, A.TIOCM_CTS], [A.TIOCEXCL, 0], [A.TIOCNXCL, 0], [A.TCFLSH, 2]] as const) {
      assert.equal(ioctl(3, req, arg), 0);
      assert.deepEqual(calls.at(-1), { req, arg });
    }
  });
});
