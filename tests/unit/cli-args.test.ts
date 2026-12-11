// h5box's command line as read (src/cli/args.ts): options up to the command, host directories with the box's path
// after them (Windows paths too), and what goes to the kernel.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseArgs, parseHostSpec, UsageError } from '../../src/cli/args.ts';
import { exitStatus } from '../../src/cli/main.ts';

describe('h5box: host directories (DIR[:PATH][:ro])', () => {
  it('reads the box path from the last ":/", so that a directory may have colons', () => {
    for (const platform of ['linux', 'darwin', 'win32']) {
      assert.deepEqual(parseHostSpec('./a:/b', platform), { host: './a', guest: '/b', readOnly: false });
      assert.deepEqual(parseHostSpec('./a:/b:ro', platform), { host: './a', guest: '/b', readOnly: true });
      assert.deepEqual(parseHostSpec('./a:/b:rw', platform), { host: './a', guest: '/b', readOnly: false });
      assert.deepEqual(parseHostSpec('dir', platform), { host: 'dir', guest: '/mnt', readOnly: false });
      assert.deepEqual(parseHostSpec('dir:ro', platform), { host: 'dir', guest: '/mnt', readOnly: true });
      assert.deepEqual(parseHostSpec('/srv/a:b:/work', platform), { host: '/srv/a:b', guest: '/work', readOnly: false });
      assert.deepEqual(parseHostSpec('./a:/b:c', platform), { host: './a', guest: '/b:c', readOnly: false });
    }
  });

  it('takes a Windows drive for the directory, not for the separator', () => {
    const win = (spec: string) => parseHostSpec(spec, 'win32');
    assert.deepEqual(win('C:\\a\\b:/work'), { host: 'C:\\a\\b', guest: '/work', readOnly: false });
    assert.deepEqual(win('C:\\a\\b:/work:ro'), { host: 'C:\\a\\b', guest: '/work', readOnly: true });
    assert.deepEqual(win('c:/a/b:/work'), { host: 'c:/a/b', guest: '/work', readOnly: false });
    assert.deepEqual(win('C:\\a\\b'), { host: 'C:\\a\\b', guest: '/mnt', readOnly: false });
    assert.deepEqual(win('C:/a'), { host: 'C:/a', guest: '/mnt', readOnly: false });
    assert.deepEqual(win('C:/a:ro'), { host: 'C:/a', guest: '/mnt', readOnly: true });
    assert.deepEqual(win('D:proj:/w'), { host: 'D:proj', guest: '/w', readOnly: false });
    assert.deepEqual(win('\\\\server\\share\\d:/w'), { host: '\\\\server\\share\\d', guest: '/w', readOnly: false });
    assert.deepEqual(win('.\\a:/b'), { host: '.\\a', guest: '/b', readOnly: false });
    // Elsewhere "C:" is a name like any: the directory C at /a.
    assert.deepEqual(parseHostSpec('C:/a', 'linux'), { host: 'C', guest: '/a', readOnly: false });
  });

  it('needs a directory', () => {
    assert.throws(() => parseHostSpec(':/work', 'linux'), UsageError);
    assert.throws(() => parseHostSpec(':ro', 'linux'), UsageError);
  });
});

describe('h5box: options', () => {
  const parse = (...argv: string[]) => parseArgs(argv, { env: { HOST_VAR: 'from-host' }, platform: 'win32' });

  it('stops at the command, or after --: its own options are its own', () => {
    assert.deepEqual(parse('ls', '-l', '--mount', 'x').command, ['ls', '-l', '--mount', 'x']);
    assert.deepEqual(parse('--trace', '--', '--version').command, ['--version']);
    assert.equal(parse('--trace', '--', '--version').version, false);
    assert.deepEqual(parse('-t', '-', 'x').command, ['-', 'x']);
    assert.deepEqual(parse().command, []);
  });

  it('reads values after the option or after =, short options and repeated ones', () => {
    const o = parse('-w', '/work', '--env=A=1', '-e', 'B=x=y', '-e', 'HOST_VAR', '-e', 'UNSET', '--mount', 'C:\\src:/src:ro', '--copy=D:\\data:/data', '--volume', 'E:\\vol:/v', '-T', 'sh');
    assert.equal(o.cwd, '/work');
    assert.deepEqual(o.env, [['A', '1'], ['B', 'x=y'], ['HOST_VAR', 'from-host']]);
    assert.deepEqual(o.mounts, [{ host: 'C:\\src', guest: '/src', readOnly: true }]);
    assert.deepEqual(o.copies, [{ host: 'D:\\data', guest: '/data', readOnly: false }]);
    assert.deepEqual(o.volumes, [{ host: 'E:\\vol', guest: '/v', readOnly: false }]);
    assert.equal(o.tty, false);
    assert.equal(parse('-t').tty, true);
    assert.equal(parse().tty, undefined);
    assert.deepEqual(parse('--image', 'a.h5img', '--image=b.h5img', '--add', 'p.wasm').images, ['a.h5img', 'b.h5img']);
  });

  it('turns --net and --arm64 into the kernel options', () => {
    assert.deepEqual(parse('--net', 'direct', '--net-allow-private', '--dns', '1.1.1.1').network, { direct: true, allowPrivate: true, dns: '1.1.1.1' });
    assert.deepEqual(parse('--net', 'fetch').network, { fetch: true });
    assert.deepEqual(parse('--net', 'wss://gw/t/').network, { wisp: 'wss://gw/t/', dns: undefined });
    assert.equal(parse().network, undefined);
    assert.equal(parse().arm64, false);
    assert.deepEqual(parse('--arm64').arm64, { cache: true });
    assert.deepEqual(parse('--arm64', '--arm64-cache-dir', '/c').arm64, { cache: { dir: '/c' } });
    assert.deepEqual(parse('--arm64', '--no-arm64-cache').arm64, { cache: false });
    assert.deepEqual(parse('--arm64-no-jit').arm64, { jit: false });
  });

  it('refuses what it does not know, a missing value, and paths it cannot use', () => {
    for (const argv of [['--bogus'], ['-x'], ['--mount'], ['--trace=1'], ['-w', 'rel'], ['--volume', 'dir'], ['--volume', 'd:/v:ro'], ['--copy', 'd:/c:ro'], ['-e', '=x']]) {
      assert.throws(() => parseArgs(argv, { platform: 'linux' }), UsageError, argv.join(' '));
    }
  });
});

describe('h5box: exit status', () => {
  it("is the command's code, or 128 + the signal that ended it", () => {
    assert.equal(exitStatus(0), 0);
    assert.equal(exitStatus(3 << 8), 3);
    assert.equal(exitStatus(15), 143);
    assert.equal(exitStatus(9 | 0x80), 137);
  });
});
