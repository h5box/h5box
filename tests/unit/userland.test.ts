// tools/userland.mjs: the image entries that make the registered programs the
// commands of their names (the programs themselves come from demo/apps).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ImageSpecEntry } from '../../tools/mkimage.mjs';
import { agentNotes, ON_DEMAND, onDemandCommands, onDemandEntries, SHIMS, shimEntries } from '../../tools/userland.mjs';

const busybox = (...paths: string[]): ImageSpecEntry[] => paths.map((p) => ({ path: p, type: 'symlink', target: '/bin/busybox' }));

describe('the on-demand userland registry', () => {
  it('names each program once, with commands of plain names', () => {
    const apps = ON_DEMAND.flatMap(({ app }) => (app ? [app] : []));
    assert.equal(new Set(apps).size, apps.length);
    const all = [...onDemandCommands(new Set(apps)).keys()];
    for (const name of all) assert.match(name, /^[^/\s]+$/);
  });

  it('links the commands of multi-call programs, writes scripts, and points BusyBox names at /usr/bin', () => {
    const before = busybox('/bin/sh', '/bin/grep', '/bin/egrep', '/usr/bin/find', '/usr/sbin/httpd');
    const out = onDemandEntries(new Map([['grep', 'grep.wasm'], ['find', 'find.wasm'], ['ffmpeg', 'ffmpeg.wasm']]), before);
    const by = new Map(out.map((e) => [e.path, e]));
    const at = (p: string) => by.get(p) ?? assert.fail(`no entry for ${p}`);
    assert.deepEqual(at('/usr/bin/ffprobe'), { path: '/usr/bin/ffprobe', type: 'symlink', target: 'ffmpeg' });
    assert.match(String(at('/usr/bin/egrep').data), /^#!\/bin\/sh\n.*\nexec grep -E "\$@"\n$/s);
    assert.equal(at('/usr/bin/egrep').mode, 0o755);
    assert.equal(at('/bin/grep').target, '/usr/bin/grep');
    assert.equal(at('/bin/egrep').target, '/usr/bin/egrep');
    // /usr/bin/find is the program itself (the apps loop puts it there); sh and httpd stay BusyBox's.
    assert.deepEqual([...by.keys()].sort(), ['/bin/egrep', '/bin/grep', '/usr/bin/egrep', '/usr/bin/ffprobe', '/usr/bin/fgrep']);
  });

  it('adds nothing for programs that are not there', () => {
    assert.deepEqual(onDemandEntries(new Map(), busybox('/bin/ls', '/bin/grep')), []);
  });

  it("unpacks a program's data with it, and data of its own (tzdata) without a program", () => {
    const archives: Record<string, ImageSpecEntry[]> = {
      'file-magic': [{ path: '/usr/share/misc/magic.mgc', data: 'magic' }],
      tzdata: [{ path: '/usr/share/zoneinfo/UTC', data: 'TZif' }],
    };
    const unpack = (name: string) => archives[name] ?? null;
    const paths = (apps: string[]) => onDemandEntries(new Set(apps), [], unpack).map((e) => e.path);
    assert.deepEqual(paths(['file']), ['/usr/share/misc/magic.mgc', '/usr/share/zoneinfo/UTC']);
    assert.deepEqual(paths([]), ['/usr/share/zoneinfo/UTC']);
  });

  it('shims sudo, package managers, containers and service managers, unless a program has the name', () => {
    const all = shimEntries(() => false).map((e) => e.path);
    for (const name of ['sudo', 'apt', 'apt-get', 'yum', 'apk', 'brew', 'snap', 'docker', 'systemctl', 'service']) {
      assert.ok(all.includes(`/usr/bin/${name}`), name);
    }
    assert.ok(!shimEntries((p) => p === '/usr/bin/docker').some((e) => e.path === '/usr/bin/docker'));
    assert.ok(Object.values(SHIMS).every((body) => !/^#!/.test(body)));
  });

  it('agent.md: the tool interface\'s conditions, what differs, what is installed; well under 60 lines', () => {
    const text = agentNotes(new Set(['bash', 'python3', 'coreutils', 'grep', 'xz', 'jq']));
    assert.ok(text.split('\n').length < 45, `${text.split('\n').length} lines`);
    for (const fact of ['TERM=dumb', 'PAGER=cat', 'input is empty', '2>&1 &', 'wasm32', 'pip', 'npm', 'sudo', 'localhost:PORT']) {
      assert.ok(text.includes(fact), fact);
    }
    assert.match(text, /coreutils \(GNU\), grep egrep fgrep, xz unxz xzcat lzma unlzma lzcat, jq\./);
    assert.match(text, /python3 3\.14 with pip/);
    assert.doesNotMatch(text, /node 26/);
  });
});
