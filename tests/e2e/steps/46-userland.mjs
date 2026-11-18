// The GNU userland in the browser (tools/userland.mjs): each program of the
// registry in demo/apps is downloaded on its first use (the step reports what
// the root filesystem image sends for it), takes the place of BusyBox's applet
// of the same name, and runs the cases of tests/integration/userland-cases.ts.
// Without BusyBox, or without any of the programs, the step is skipped.
import fs from 'node:fs';
import path from 'node:path';
import { ON_DEMAND, onDemandCommands } from '../../../tools/userland.mjs';
import { USERLAND_CASES, USERLAND_ENV, USERLAND_SETUP } from '../../integration/userland-cases.ts';

export default async function ({ page, step, assert, has, capture, server, root }) {
  const present = [];
  for (const { app } of ON_DEMAND) if (app && (await has(`/usr/bin/${app}`))) present.push(app);
  if (!(await has('/bin/busybox')) || !present.length) return;
  // As /bin/sh, so that the shell's name is sh (ps -o comm), as under Node.
  const sh = (script) => capture('/bin/sh', ['-c', `export U=/tmp/u\n${script}`]);

  // ffmpeg's first start is measured by 70-ffmpeg.mjs.
  const gnu = present.filter((app) => app !== 'ffmpeg');
  await step(`userland: the first use downloads the program (${gnu.join(', ')})`, async () => {
    let bytes = 0;
    const count = (req, res) => {
      if (req.url.split('?')[0].endsWith('.h5img')) res.on('finish', () => (bytes += Number(res.getHeader('content-length') ?? 0)));
    };
    server.on('request', count);
    try {
      for (const app of gnu) {
        bytes = 0;
        const times = [];
        for (let i = 0; i < 2; i++) {
          const t0 = performance.now();
          // Most answer --version; the rest (unzip) print their usage: either way the program ran.
          const r = await capture(`/usr/bin/${app}`, ['--version']);
          times.push(performance.now() - t0);
          assert.ok(r.out.length > 0, `${app}: no output, status ${r.code}`);
        }
        const size = (await page.evaluate((p) => window.h5box.stat(p), `/usr/bin/${app}`)).size;
        console.log(`  ${app} (${(size / 1048576).toFixed(2)} MiB): first use ${Math.round(times[0])} ms, ${(bytes / 1048576).toFixed(2)} MiB from the image, then ${Math.round(times[1])} ms`);
        // The program, and at most the chunks at either end that it shares with its neighbours.
        assert.ok(bytes <= size + 2 * 262144, `${bytes} bytes for a ${size}-byte program`);
      }
    } finally {
      server.off('request', count);
    }
  });

  await step('userland: PATH finds the GNU programs, also through BusyBox\'s names; busybox <applet> stays', async () => {
    const commands = onDemandCommands(new Set(present));
    const r = await sh(
      [...commands]
        .map(([name, file]) => `p=$(command -v '${name}'); case $p in /*) [ "$(readlink -f "$p")" = '${file}' ] || echo "${name} is $p";; esac`)
        .concat('busybox grep -q h /etc/shells && echo busybox-grep')
        .join('\n'),
    );
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /busybox-grep\n$/);
    assert.doesNotMatch(r.out, / is \//);
  });

  const data = (name) => fs.existsSync(path.join(root, 'demo/apps', `${name}.tar.gz`));
  for (const c of USERLAND_CASES.filter((c) => present.includes(c.app) && (!c.data || data(c.data)))) {
    await step(`userland: ${c.app}: ${c.name}`, async () => {
      assert.equal((await sh(USERLAND_SETUP)).code, 0);
      const r = await sh(USERLAND_ENV + c.script);
      assert.equal(r.out, c.expected);
    });
  }
}
