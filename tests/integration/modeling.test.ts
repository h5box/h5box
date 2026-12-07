import assert from 'node:assert/strict';
import { it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { APPS_DIR, hasApp } from './helpers.ts';
import { cachedRootfsImage } from './image-cache.ts';
import {
  MODELING,
  MODELING_CLI,
  MODELING_ENV,
  MODELING_FELL_BACK_GL,
  NO_MODELING_GPU_EGL,
  NO_MODELING_GPU_EXIT,
  NO_MODELING_GPU_FINAL,
  NO_MODELING_PANIC,
  SAMPLE_PNG_PATH,
  SAMPLE_SC_PATH,
  SAMPLE_STEP_PATH,
} from './modeling-cases.ts';

it(
  'modeling and modeling-cli create a parametric part, evaluate geometry, round-trip STEP, render CPU snapshot, and refuse TCP --control',
  { skip: !hasApp(MODELING) && 'demo/apps has no modeling.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: MODELING_CLI, appsDir: APPS_DIR, programs: [MODELING_CLI], fontCache: false }));
      const run = (bin: string, ...args: string[]) => box.exec([bin, ...args], { env: MODELING_ENV, timeoutMs: 60000 });

      // Version, --help, and ctl --help without missing docs/ or upstream CLI names.
      const ver = await run('/usr/bin/modeling', '--version');
      assert.equal(ver.exitCode, 0, JSON.stringify(ver));
      assert.match(ver.stdout, /^modeling \d+\.\d+\.\d+ \(based on SolidCraft\)/);

      const help = await run('/usr/bin/modeling', '--help');
      assert.equal(help.exitCode, 0, JSON.stringify(help));
      assert.match(help.stdout, /modeling ctl --help/);
      assert.doesNotMatch(help.stdout, /docs\/|solidcraft-cli|--control\b/);

      const ctlHelp = await run('/usr/bin/modeling', 'ctl', '--help');
      assert.equal(ctlHelp.exitCode, 0, JSON.stringify(ctlHelp));
      assert.match(ctlHelp.stdout, /modeling commands/);
      assert.match(ctlHelp.stdout, /engine\.commands/);
      assert.match(ctlHelp.stdout, /engine\.script/);
      assert.doesNotMatch(ctlHelp.stdout, /docs\/|solidcraft-cli|--control\b/);

      // TCP --control is refused in the box (Unix control socket only).
      const refused = await run('/usr/bin/modeling', '--control', '18080');
      assert.equal(refused.exitCode, 2, JSON.stringify(refused));
      assert.match(refused.stdout + refused.stderr, /--control is disabled/i);

      // Command catalog lists the full CAD command set (1090 commands in v0.57.0) including solid.box.
      const cmds = await box.exec(['/usr/bin/modeling', 'commands'], { env: MODELING_ENV, timeoutMs: 60000, maxOutputBytes: 4 * 1024 * 1024 });
      assert.equal(cmds.exitCode, 0, JSON.stringify(cmds));
      const cmdList = JSON.parse(cmds.stdout) as { id?: string }[];
      assert.equal(cmdList.length, 1090, `unexpected commands count=${cmdList.length}`);
      assert.ok(cmdList.some((c) => c.id === 'solid.box'), 'solid.box missing from modeling commands');

      // Create a 20x10x5 mm parametric box, evaluate via modeling-cli symlink, round-trip STEP, and render snapshot.
      const created = await run('/usr/bin/modeling', 'exec', '--save', SAMPLE_SC_PATH, 'solid.box', '{"length":20,"width":10,"height":5}');
      assert.equal(created.exitCode, 0, JSON.stringify(created));

      const evalSc = await run('/usr/bin/modeling-cli', 'eval', SAMPLE_SC_PATH);
      assert.equal(evalSc.exitCode, 0, JSON.stringify(evalSc));
      const parsedSc = JSON.parse(evalSc.stdout) as { bodies?: { volume_mm3?: number; area_mm2?: number; faces?: number; edges?: number; vertices?: number }[] };
      assert.equal(parsedSc.bodies?.length, 1, evalSc.stdout);
      assert.ok(Math.abs((parsedSc.bodies[0].volume_mm3 ?? 0) - 1000) < 1e-3, evalSc.stdout);
      assert.ok(Math.abs((parsedSc.bodies[0].area_mm2 ?? 0) - 700) < 1e-3, evalSc.stdout);
      assert.deepEqual([parsedSc.bodies[0].faces, parsedSc.bodies[0].edges, parsedSc.bodies[0].vertices], [6, 12, 8]);

      const exported = await run('/usr/bin/modeling', 'run', SAMPLE_SC_PATH, '--out', SAMPLE_STEP_PATH, '--quiet');
      assert.equal(exported.exitCode, 0, JSON.stringify(exported));
      const stepText = await box.readFile(SAMPLE_STEP_PATH, 'utf-8');
      assert.ok(stepText.startsWith('ISO-10303-21;'), stepText.slice(0, 80));

      const evalStep = await run('/usr/bin/modeling', 'eval', SAMPLE_STEP_PATH);
      assert.equal(evalStep.exitCode, 0, JSON.stringify(evalStep));
      const parsedStep = JSON.parse(evalStep.stdout) as { bodies?: { volume_mm3?: number; area_mm2?: number }[] };
      assert.equal(parsedStep.bodies?.length, 1, evalStep.stdout);
      assert.ok(Math.abs((parsedStep.bodies[0].volume_mm3 ?? 0) - 1000) < 1e-2, evalStep.stdout);
      assert.ok(Math.abs((parsedStep.bodies[0].area_mm2 ?? 0) - 700) < 1e-2, evalStep.stdout);

      const snap = await run('/usr/bin/modeling', 'snapshot', SAMPLE_SC_PATH, '--out', SAMPLE_PNG_PATH, '--width', '320', '--height', '240');
      assert.equal(snap.exitCode, 0, JSON.stringify(snap));
      const png = await box.readFile(SAMPLE_PNG_PATH);
      assert.deepEqual(png.slice(0, 8), Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a));
      assert.ok(png.byteLength > 2000, `headless snapshot PNG too small (${png.byteLength} B)`);

      // JSON schemas remain compiled in (schemars) for external AI agents.
      const schemas = await box.exec(['/usr/bin/modeling', 'commands', '--schemas'], { env: MODELING_ENV, timeoutMs: 60000, maxOutputBytes: 16 * 1024 * 1024 });
      assert.equal(schemas.exitCode, 0, JSON.stringify(schemas));
      const parsedSchemas = JSON.parse(schemas.stdout) as { id?: string; input?: unknown }[];
      assert.equal(parsedSchemas.length, 1090, `unexpected schemas length=${parsedSchemas.length}`);
      assert.ok(parsedSchemas.some((c) => c.id === 'solid.box' && c.input), 'solid.box schema missing');

      // Rhai script runtime (craft-script): ordering-code generator executes fn resolve() to double the parameter.
      const genDir = '/tmp/modeling-rhai-gen';
      await box.writeFile(`${genDir}/mk.json`, JSON.stringify([
        { command: 'parameters.add', params: { name: 'length', expression: '40 mm' } },
        { command: 'solid.box', params: { length: 'length', width: 10, height: 5, body_name: 'Bar' } },
        { command: 'file.save', params: { path: `${genDir}/bar.sc` } },
      ]));
      const mkBar = await run('/usr/bin/modeling', 'run', `${genDir}/mk.json`, '--quiet');
      assert.equal(mkBar.exitCode, 0, JSON.stringify(mkBar));
      await box.writeFile(`${genDir}/generator.toml`, [
        'format = "solidcraft-generator/2"',
        'id = "rhai-bar"',
        'name = "Rhai Bar"',
        'description = "Rhai generator test"',
        'license = "CC0-1.0"',
        'model = "bar.sc"',
        'script = "generator.rhai"',
        '',
        '[parameters]',
        'length = { type = "int", min = 10, max = 100, step = 10, unit = "mm" }',
        '',
        '[[template]]',
        'pattern = "BAR-{length}"',
        'description = "Bar {length} mm"',
        '',
      ].join('\n'));
      await box.writeFile(`${genDir}/generator.rhai`, [
        'fn resolve(fields) {',
        '  let doubled = fields.length * 2;',
        '  #{ parameters: #{ length: "" + doubled + " mm" }, description: "Rhai computed " + doubled + " mm" }',
        '}',
        '',
      ].join('\n'));
      const gParse = await run('/usr/bin/modeling', 'exec', 'generator.parse', JSON.stringify({ generator: genDir, code: 'BAR-30' }));
      assert.equal(gParse.exitCode, 0, JSON.stringify(gParse));
      const parsedGen = JSON.parse(gParse.stdout) as { ok?: boolean; parameters?: { length?: string }; description?: string };
      assert.equal(parsedGen.ok, true, gParse.stdout);
      assert.equal(parsedGen.parameters?.length, '60 mm', gParse.stdout);
      assert.equal(parsedGen.description, 'Rhai computed 60 mm', gParse.stdout);

      const gCode = await run('/usr/bin/modeling', 'exec', 'generator.code', JSON.stringify({ generator: genDir, parameters: { length: 30 } }));
      assert.equal(gCode.exitCode, 0, JSON.stringify(gCode));
      assert.equal((JSON.parse(gCode.stdout) as { code?: string }).code, 'BAR-30', gCode.stdout);

      await box.writeFile(`${genDir}/insert.json`, JSON.stringify([
        { command: 'generator.insert', params: { generator: genDir, code: 'BAR-30' } },
        { command: 'file.save', params: { path: `${genDir}/inserted.sc` } },
      ]));
      const gIns = await run('/usr/bin/modeling', 'run', `${genDir}/insert.json`, '--quiet');
      assert.equal(gIns.exitCode, 0, JSON.stringify(gIns));
      const evalGen = await run('/usr/bin/modeling', 'eval', `${genDir}/inserted.sc`);
      assert.equal(evalGen.exitCode, 0, JSON.stringify(evalGen));
      const genBodies = (JSON.parse(evalGen.stdout) as { bodies?: { volume_mm3?: number; bbox?: { max?: number[] } }[] }).bodies ?? [];
      assert.equal(genBodies.length, 1, evalGen.stdout);
      assert.ok(Math.abs((genBodies[0].volume_mm3 ?? 0) - 3000) < 1e-2, evalGen.stdout);
      assert.ok(Math.abs((genBodies[0].bbox?.max?.[0] ?? 0) - 60) < 1e-2, evalGen.stdout);

      // Verbatim third-party licence texts are embedded (including MPL-2.0 for smartstring and CC0-1.0 for tiny-keccak).
      const lic = await box.exec(['/usr/bin/modeling', 'licences'], { env: MODELING_ENV, timeoutMs: 60000, maxOutputBytes: 2 * 1024 * 1024 });
      assert.equal(lic.exitCode, 0, JSON.stringify(lic));
      for (const expected of [
        'MIT License', 'Apache License', 'Mozilla Public License', 'CC0 1.0 Universal',
        'SIL OPEN FONT LICENSE', 'https://crates.io/crates/smartstring/1.0.1',
        'h5box-apps-<version>.tar.gz', 'h5box-apps-<version>/LICENSES/<component>/',
        'h5box-apps-<version>-source.tar', 'h5box-apps-<version>-source/rust/crates/',
        'SolidCraftDrawingSymbols.ttf', 'The Inter Project Authors',
        'egui-icons.ttf', 'John Slegers',
        'Wayland 1.24.0', 'libxkbcommon 1.13.2', 'libdbus 1.14.10', 'libwebgpu', 'wali-musl',
        'wgpu', 'egui',
      ]) {
        assert.ok(lic.stdout.includes(expected), `licences missing ${expected}`);
      }
      // LICENSES/ belongs to the binary program package archive (h5box-apps-<version>.tar.gz),
      // while rust/crates/ belongs to the source archive (h5box-apps-<version>-source.tar).
      assert.match(
        lic.stdout,
        /h5box-apps-<version>\/LICENSES\/<component>\/[\s\S]{0,80}program package[\s\S]{0,40}h5box-apps-<version>\.tar\.gz/,
        'LICENSES/<component>/ must refer to the release program package archive (h5box-apps-<version>.tar.gz)',
      );
      // Across line breaks too: the page wraps its sentences.
      assert.doesNotMatch(
        lic.stdout.replace(/\s+/g, ' '),
        /LICENSES\/.{0,80}source archive|source archive.{0,80}LICENSES\//i,
        'LICENSES/ must not be attributed to the source archive',
      );
      assert.match(
        lic.stdout,
        /source archive \(h5box-apps-<version>-source\.tar, which[\s\S]{0,60}h5box-apps-<version>-source\/rust\/crates\/\)/,
        'rust/crates/ must refer to the release source archive (h5box-apps-<version>-source.tar)',
      );
      assert.ok(!lic.stdout.includes('h5box-sources-*.tar.gz'), 'licences must not cite nonexistent h5box-sources-*.tar.gz');
      assert.ok(!lic.stdout.includes('LicenseRef-SolidCraft-Brand'), 'licences must not reference SolidCraft brand artwork');
    } finally {
      await box.shutdown();
    }
  },
);

it(
  'modeling reports the missing GPU and exits cleanly under Node',
  { skip: !hasApp(MODELING) && 'demo/apps has no modeling.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: MODELING, appsDir: APPS_DIR, programs: [MODELING], fontCache: false }));
      await box.display.enable();
      const result = await box.exec(['/usr/bin/modeling'], { env: MODELING_ENV, timeoutMs: 30000 });
      const output = result.stdout + result.stderr;
      assert.equal(result.timedOut, false, output);
      assert.equal(result.signal, null, output);
      assert.equal(result.exitCode, NO_MODELING_GPU_EXIT, output);
      assert.match(output, MODELING_FELL_BACK_GL);
      assert.match(output, NO_MODELING_GPU_EGL);
      assert.match(output, NO_MODELING_GPU_FINAL);
      assert.doesNotMatch(output, NO_MODELING_PANIC);
    } finally {
      await box.shutdown();
    }
  },
);
