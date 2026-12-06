// Numbers of the serial line under Node.js (docs/serial.md 数字), over the tests' loopback plug at full speed:
// the time from writing a byte to reading it back, and a MiB through the line; with the same two through a
// pseudo-terminal for scale. Run by hand: node tests/integration/serial-bench.ts
// In a browser: node tests/e2e/serial-bench.mjs.

import { createFakeSerial } from './fake-serial.mjs';
import { bootRootfs } from './helpers.ts';

/** In the box: prints one line of JSON. `kind`: serial (the port, looped back by the plug) or pty (master to slave). */
export const BENCH = `
import json, os, pty, select, sys, termios, time
def raw(fd):
    a = termios.tcgetattr(fd)
    a[0] = a[1] = a[3] = 0
    a[2] |= termios.CLOCAL | termios.CREAD
    a[6][termios.VMIN] = 1
    a[6][termios.VTIME] = 0
    termios.tcsetattr(fd, termios.TCSANOW, a)
def ends(kind):
    if kind == 'serial':
        fd = os.open('/dev/ttyUSB0', os.O_RDWR | os.O_NOCTTY)
        raw(fd)
        return fd, fd
    master, slave = pty.openpty()
    raw(slave)
    return master, slave
def latency(kind, n=300):
    w, r = ends(kind)
    times = []
    for i in range(n + 20):
        t0 = time.perf_counter()
        os.write(w, b'x')
        os.read(r, 1)
        times.append(time.perf_counter() - t0)
    times = sorted(times[20:])
    return {'median_us': round(times[len(times) // 2] * 1e6), 'p90_us': round(times[len(times) * 9 // 10] * 1e6)}
def throughput(kind, total=1 << 20):
    w, r = ends(kind)
    data = bytes(65536)
    pid = os.fork()
    if pid == 0:
        n = 0
        while n < total:
            n += os.write(w, data[:min(len(data), total - n)])
        os._exit(0)
    t0 = time.perf_counter()
    n = 0
    while n < total:
        n += len(os.read(r, 65536))
    dt = time.perf_counter() - t0
    os.waitpid(pid, 0)
    return {'mib_s': round(total / dt / (1 << 20), 1), 'ms': round(dt * 1000)}
out = {}
for kind in ('serial', 'pty'):
    out[kind] = {'latency': latency(kind), 'throughput': throughput(kind)}
print(json.dumps(out))
`;

if (import.meta.main) {
  const fake = createFakeSerial();
  fake.grant({ usbVendorId: 0x1a86, usbProductId: 0x7523 });
  const tk = await bootRootfs({ kernel: { serialPorts: fake.serial, serial: true } });
  try {
    await new Promise((r) => setTimeout(r, 200));
    for (let run = 1; run <= 5; run++) {
      const r = await tk.exec(['sh', '-c', `python3 - <<'PY'\n${BENCH}\nPY`], { timeoutMs: 120000 });
      console.log(`run ${run}: ${r.stdout.trim() || r.stderr}`);
    }
  } finally {
    tk.stop();
  }
}
