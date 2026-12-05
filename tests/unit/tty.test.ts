import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import { Tty, type TtyHost } from '../../src/kernel/tty.ts';

function makeTty(): { tty: Tty; out: () => string; signals: [number, number][] } {
  const signals: [number, number][] = [];
  const host: TtyHost = {
    signalProcessGroup: (pgid, sig) => signals.push([pgid, sig]),
    signalIgnoredOrBlocked: () => false,
  };
  const tty = new Tty(0, host);
  tty.fgPgid = 42;
  let text = '';
  tty.onOutput = (d) => (text += new TextDecoder().decode(d));
  return { tty, out: () => text, signals };
}

const type = (tty: Tty, s: string): void => tty.input(new TextEncoder().encode(s));
const read = async (tty: Tty, n = 100): Promise<string> => new TextDecoder().decode(await tty.read(null, n, true));

describe('tty line discipline', () => {
  it('delivers input line by line in canonical mode and echoes it', async () => {
    const { tty, out } = makeTty();
    type(tty, 'hel');
    await assert.rejects(() => read(tty), /EAGAIN/, 'no complete line yet');
    type(tty, 'lo\rnext');
    assert.equal(await read(tty), 'hello\n', 'CR is translated to NL');
    assert.equal(out(), 'hello\r\nnext', 'output NL becomes CR NL');
  });

  it('supports erase, word erase and line kill', async () => {
    const { tty, out } = makeTty();
    type(tty, 'abc\x7f\x7fxy z\x17W\r');
    assert.equal(await read(tty), 'axy W\n');
    assert.ok(out().includes('\b \b'));
    type(tty, 'discard me\x15kept\r');
    assert.equal(await read(tty), 'kept\n');
  });

  it('erases multi-byte characters as one', async () => {
    const { tty } = makeTty();
    type(tty, 'a中\x7fb\r');
    assert.equal(await read(tty), 'ab\n');
  });

  it('treats ^D as end of file', async () => {
    const { tty } = makeTty();
    type(tty, 'partial\x04');
    assert.equal(await read(tty), 'partial', 'data before ^D is delivered without a newline');
    type(tty, '\x04');
    assert.equal(await read(tty), '', 'an empty read is EOF');
  });

  it('turns ^C, ^\\ and ^Z into signals for the foreground group', () => {
    const { tty, signals, out } = makeTty();
    type(tty, 'typed\x03\x1c\x1a');
    assert.deepEqual(signals, [
      [42, A.SIG.INT],
      [42, A.SIG.QUIT],
      [42, A.SIG.TSTP],
    ]);
    assert.ok(out().includes('^C'));
  });

  it('passes bytes straight through in raw mode', async () => {
    const { tty, signals } = makeTty();
    const t = tty.termios;
    tty.setTermios({ ...t, lflag: t.lflag & ~(A.ICANON | A.ECHO | A.ISIG), iflag: t.iflag & ~A.ICRNL }, false);
    type(tty, 'a\x03\r');
    assert.equal(await read(tty), 'a\x03\r');
    assert.deepEqual(signals, []);
  });

  it('reports window size changes with SIGWINCH', () => {
    const { tty, signals } = makeTty();
    tty.resize(120, 40);
    assert.deepEqual(tty.ioctl(null, A.TIOCGWINSZ, null), { rows: 40, cols: 120, xpixel: 0, ypixel: 0 });
    assert.deepEqual(signals, [[42, A.SIG.WINCH]]);
  });

  it('post-processes output only when OPOST is set', () => {
    const { tty, out } = makeTty();
    tty.write(null, new TextEncoder().encode('a\nb'));
    tty.setTermios({ ...tty.termios, oflag: 0 }, false);
    tty.write(null, new TextEncoder().encode('\nc'));
    assert.equal(out(), 'a\r\nb\nc');
  });

  it('validates TCFLSH/TCXONC arguments and controls output flow', async () => {
    const { tty, out } = makeTty();
    assert.throws(() => tty.ioctl(null, A.TCFLSH, -1), /EINVAL/);
    assert.throws(() => tty.ioctl(null, A.TCFLSH, 3), /EINVAL/);
    assert.throws(() => tty.ioctl(null, A.TCXONC, -1), /EINVAL/);
    assert.throws(() => tty.ioctl(null, A.TCXONC, 4), /EINVAL/);

    type(tty, 'hello\r');
    tty.ioctl(null, A.TCFLSH, 1); // TCOFLUSH keeps input
    assert.equal(await read(tty), 'hello\n');
    type(tty, 'drop\r');
    tty.ioctl(null, A.TCFLSH, 0); // TCIFLUSH drops input
    await assert.rejects(() => read(tty), /EAGAIN/);

    assert.ok((tty.poll() & A.POLLOUT) !== 0);
    tty.ioctl(null, A.TCXONC, 0); // TCOOFF
    assert.equal(tty.poll() & A.POLLOUT, 0);
    tty.ioctl(null, A.TCXONC, 1); // TCOON
    assert.ok((tty.poll() & A.POLLOUT) !== 0);

    const before = out().length;
    tty.ioctl(null, A.TCXONC, 2); // TCIOFF -> VSTOP (^S)
    tty.ioctl(null, A.TCXONC, 3); // TCION -> VSTART (^Q)
    assert.equal(out().slice(before), '\x13\x11');
  });
});
