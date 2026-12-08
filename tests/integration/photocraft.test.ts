import assert from 'node:assert/strict';
import { it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { decodePng } from './display-cases.ts';
import { APPS_DIR, hasApp } from './helpers.ts';
import { cachedRootfsImage } from './image-cache.ts';
import {
  CHINESE_LAYER_NAME,
  PHOTOCRAFT,
  PHOTOCRAFT_CLI,
  PHOTOCRAFT_ENV,
  SAMPLE_JPG_PATH,
  SAMPLE_PCRAFT_PATH,
  SAMPLE_PNG_PATH,
  SAMPLE_WEBP_PATH,
  makeTestPng,
  pixelAt,
} from './photocraft-cases.ts';

it(
  'photocraft-cli and photocraft subcommands create, inspect, convert and enforce h5box help/ctl rules',
  { skip: !hasApp(PHOTOCRAFT) && 'demo/apps has no photocraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: PHOTOCRAFT_CLI, appsDir: APPS_DIR, programs: [PHOTOCRAFT_CLI], fontCache: false }));
      const cli = (...args: string[]) => box.exec(['/usr/bin/photocraft-cli', ...args], { env: PHOTOCRAFT_ENV, timeoutMs: 30000 });
      const main = (...args: string[]) => box.exec(['/usr/bin/photocraft', ...args], { env: PHOTOCRAFT_ENV, timeoutMs: 30000 });

      // 1. Help output: no missing docs/ paths, no upstream PhotoCraft branding, no --automation/--new-instance; ctl --help documents discovery.
      const mainHelp = await main('--help');
      assert.equal(mainHelp.exitCode, 0, JSON.stringify(mainHelp));
      assert.doesNotMatch(mainHelp.stdout + mainHelp.stderr, /docs\/|PhotoCraft|--automation|--new-instance/);
      assert.match(mainHelp.stdout, /photocraft ctl --help/);

      const ctlHelp = await main('ctl', '--help');
      assert.equal(ctlHelp.exitCode, 0, JSON.stringify(ctlHelp));
      assert.doesNotMatch(ctlHelp.stdout, /PhotoCraft/);
      assert.match(ctlHelp.stdout, /photocraft ctl methods/);
      assert.match(ctlHelp.stdout, /photocraft ctl engine\.commands/);
      assert.match(ctlHelp.stdout, /photocraft ctl ui\.menu\.list/);
      assert.match(ctlHelp.stdout, /photocraft commands/);

      const cliHelp = await cli('--help');
      assert.equal(cliHelp.exitCode, 0, JSON.stringify(cliHelp));
      assert.doesNotMatch(cliHelp.stdout, /PhotoCraft|docs\//);
      assert.doesNotMatch(cliHelp.stdout, /^\s*(mcp|serve)\b/m);

      // 2. TCP --control and disabled/invalid subcommands (mcp, serve, help) exit 2 with usage errors.
      const refused = await main('--control', '18080');
      assert.equal(refused.exitCode, 2, JSON.stringify(refused));
      assert.match(refused.stdout + refused.stderr, /--control is disabled in h5box/i);

      for (const badSub of ['mcp', 'serve', 'help']) {
        const r = await main(badSub);
        assert.equal(r.exitCode, 2, `${badSub}: ${JSON.stringify(r)}`);
        assert.ok(r.stderr.trim().length > 0, `${badSub} expected stderr usage error`);
      }

      // 3. `photocraft ctl --list` with no running window prints empty stdout, stderr notice, and exits 0.
      const emptyList = await main('ctl', '--list');
      assert.equal(emptyList.exitCode, 0, JSON.stringify(emptyList));
      assert.equal(emptyList.stdout.trim(), '', JSON.stringify(emptyList));
      assert.match(emptyList.stderr, /no running Image Editor windows/i);

      // 4. `photocraft commands --json` returns registered engine commands (and excludes removed external links).
      const cmds = await main('commands', '--json');
      assert.equal(cmds.exitCode, 0, JSON.stringify(cmds));
      const cmdList = JSON.parse(cmds.stdout) as Array<{ id: string }>;
      assert.ok(cmdList.some((c) => c.id === 'layer.new.layer'), 'expected layer.new.layer in commands');
      assert.ok(!cmdList.some((c) => c.id === 'help.discord' || c.id === 'help.github'), 'removed external link commands must not appear');

      // 5. Create .pcraft with UTF-8 Chinese layer name, fill #3366cc, verify both metadata AND rendered pixels.
      const created = await cli(
        'run',
        '--new',
        '{"width":128,"height":96}',
        '--cmd',
        'layer.new.layer',
        '--params',
        JSON.stringify({ name: CHINESE_LAYER_NAME }),
        '--cmd',
        'edit.fill',
        '--params',
        '{"color":"#3366cc"}',
        '--out',
        SAMPLE_PCRAFT_PATH,
      );
      assert.equal(created.exitCode, 0, JSON.stringify(created));

      const pcraftInfo = await cli('info', SAMPLE_PCRAFT_PATH);
      assert.equal(pcraftInfo.exitCode, 0, JSON.stringify(pcraftInfo));
      const parsed = JSON.parse(pcraftInfo.stdout) as { width?: number; height?: number; layers?: Array<{ name: string }> };
      assert.deepEqual([parsed.width, parsed.height], [128, 96]);
      assert.ok(parsed.layers?.some((l) => l.name === CHINESE_LAYER_NAME), pcraftInfo.stdout);

      const filledPng = '/tmp/photocraft-filled.png';
      assert.equal((await main('convert', SAMPLE_PCRAFT_PATH, filledPng)).exitCode, 0);
      const filledImg = decodePng(await box.readFile(filledPng));
      assert.deepEqual([filledImg.width, filledImg.height], [128, 96]);
      assert.deepEqual(pixelAt(filledImg, 64, 48), [0x33, 0x66, 0xcc, 0xff], 'edit.fill must fill pixels with #3366cc');

      // 6. Subcommand routing via main binary (`photocraft convert` & `photocraft info`) + pixel check on JPG/WebP.
      await box.writeFile(SAMPLE_PNG_PATH, makeTestPng(160, 120));
      const pngInfo = await main('info', SAMPLE_PNG_PATH);
      assert.equal(pngInfo.exitCode, 0, JSON.stringify(pngInfo));
      const pngMeta = JSON.parse(pngInfo.stdout) as { width?: number; height?: number };
      assert.deepEqual([pngMeta.width, pngMeta.height], [160, 120]);

      assert.equal((await main('convert', SAMPLE_PNG_PATH, SAMPLE_JPG_PATH)).exitCode, 0);
      assert.equal((await main('convert', SAMPLE_PNG_PATH, SAMPLE_WEBP_PATH)).exitCode, 0);
      for (const [label, src, roundtrip] of [
        ['jpg', SAMPLE_JPG_PATH, '/tmp/photocraft-jpg-rt.png'],
        ['webp', SAMPLE_WEBP_PATH, '/tmp/photocraft-webp-rt.png'],
      ] as const) {
        const meta = JSON.parse((await cli('info', src)).stdout) as { width?: number; height?: number };
        assert.deepEqual([meta.width, meta.height], [160, 120], label);
        assert.equal((await main('convert', src, roundtrip)).exitCode, 0, label);
        const img = decodePng(await box.readFile(roundtrip));
        const [r, g, b, a] = pixelAt(img, 80, 60);
        // Center circle is orange (235, 120, 45); allow small JPEG/WebP chroma subsampling tolerance.
        assert.ok(Math.abs(r - 235) <= 15 && Math.abs(g - 120) <= 15 && Math.abs(b - 45) <= 15 && a === 255, `${label} center pixel: ${[r, g, b, a]}`);
        const [cr, cg, cb] = pixelAt(img, 4, 4);
        assert.ok(cb > 180 && cr < 40 && cg < 80, `${label} corner pixel should stay blue-teal: ${[cr, cg, cb]}`);
      }
    } finally {
      await box.shutdown();
    }
  },
);
