// The GNU userland (tools/userland.mjs, docs/userland.md) in a box booted from
// the demo's root filesystem: the commands agents write behave as on Linux
// (userland-cases.ts, whose expected output comes from the real GNU tools),
// and the GNU programs take the place of BusyBox's applets of the same name.
// Each program is optional (demo/apps/<app>.wasm); its cases skip without it,
// and everything skips without BusyBox.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { run } from '../../src/node/index.ts';
import { COREUTILS, ON_DEMAND, onDemandCommands } from '../../tools/userland.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { APPS_DIR, bootRootfs, hasApp, type TestKernel } from './helpers.ts';
import { USERLAND_CASES, USERLAND_ENV, USERLAND_SETUP } from './userland-cases.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', TERM: 'xterm-256color', U: '/tmp/u' };
const registered = ON_DEMAND.filter(({ app }) => app && hasApp(app));
/** Whether a case's program and data are in demo/apps. */
const runnable = (c: { app: string; data?: string }) => hasApp(c.app) && (!c.data || existsSync(join(APPS_DIR, `${c.data}.tar.gz`)));

describe('the GNU userland', { skip: (!hasApp('busybox') || !registered.length) && 'needs BusyBox and a program of tools/userland.mjs in demo/apps' }, () => {
  let t: TestKernel;
  const sh = (script: string) => run(t.kernel, { path: '/bin/sh', argv: ['sh', '-c', script], env: ENV, cwd: '/root', timeoutMs: 60000 });
  before(async () => {
    t = await bootRootfs();
  });
  after(() => t?.stop());

  it('every command of a registered program is /usr/bin/<name>, also where BusyBox had it; busybox <applet> stays', async () => {
    const commands = onDemandCommands(new Set(registered.map(({ app }) => app)));
    const names = [...commands.keys()];
    // What PATH finds (ash's builtins aside: echo, test, ...) is the registered program.
    const lines = [...commands].map(
      ([name, file]) => `p=$(command -v '${name}'); case $p in /*) [ "$(readlink -f "$p")" = '${file}' ] || echo "${name} is $p";; esac`,
    );
    // BusyBox's links of those names lead there through /usr/bin (/bin/ls -> /usr/bin/ls -> coreutils).
    lines.push(
      `for p in $(busybox --list-full); do n=\${p##*/}; case ' ${names.join(' ')} ' in *" $n "*)`,
      '  [ "$(readlink "/$p")" = "/usr/bin/$n" ] || [ "$p" = "usr/bin/$n" ] || echo "still BusyBox: /$p";; esac; done',
      'busybox grep -q h /etc/shells && echo busybox-grep',
    );
    const r = await sh(lines.join('\n'));
    assert.equal(r.stdout, 'busybox-grep\n', r.stderr);
  });

  it('coreutils: the registry lists exactly the programs in the binary', { skip: !hasApp('coreutils') }, async () => {
    const r = await sh('coreutils --help');
    assert.equal(r.code, 0, r.stderr);
    const listed = /\nBuilt-in programs:\n(.*)\n/.exec(r.stdout)?.[1] ?? '';
    // install is called ginstall inside.
    const names = listed.split(' ').filter(Boolean).map((n) => (n === 'ginstall' ? 'install' : n));
    assert.deepEqual(names.sort(), [...COREUTILS].sort());
  });

  it('sudo runs the command; apt, docker and systemctl say what to do instead and fail; /etc/h5box/agent.md is there', async () => {
    const r = await sh(
      [
        'sudo whoami; sudo -u nobody -E env X=1 sh -c \'echo "$X $(id -u)"\'; sudo -n true && echo ok; sudo -l | tail -1',
        'for c in apt apt-get yum apk brew snap docker systemctl service; do $c install x 2>/dev/null; echo "$c $?"; done',
        "apt-get install -y gcc 2>&1 | head -1 | cut -d: -f1",
        'grep -c "TERM=dumb" /etc/h5box/agent.md; test $(wc -l < /etc/h5box/agent.md) -lt 60 && echo short',
      ].join('\n'),
    );
    assert.equal(r.stderr, '');
    assert.equal(
      r.stdout,
      'root\n1 0\nok\n    (ALL : ALL) NOPASSWD: ALL\n' +
        ['apt', 'apt-get', 'yum', 'apk', 'brew', 'snap', 'docker', 'systemctl', 'service'].map((c) => `${c} 1\n`).join('') +
        'apt-get\n1\nshort\n',
    );
  });

  for (const c of USERLAND_CASES) {
    it(`${c.app}: ${c.name}`, { skip: !runnable(c) }, async () => {
      assert.equal((await sh(USERLAND_SETUP)).code, 0);
      const r = await sh(USERLAND_ENV + c.script);
      assert.equal(r.stdout, c.expected, `--- stderr\n${r.stderr}`);
      assert.equal(r.stderr, '');
      assert.deepEqual(t.logs.filter((l) => /fatal:|unimplemented import /.test(l)), []);
    });
  }
});
