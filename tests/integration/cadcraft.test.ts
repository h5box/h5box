import assert from 'node:assert/strict';
import { it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { APPS_DIR, hasApp } from './helpers.ts';
import { cachedRootfsImage } from './image-cache.ts';
import {
  CADCRAFT,
  CADCRAFT_CLI,
  CADCRAFT_ENV,
  CHINESE_LABEL,
  EDITED_DWG_PATH,
  EXPORT_PDF_PATH,
  EXPORT_PNG_PATH,
  EXPORT_SVG_PATH,
  NO_CADCRAFT_CRASH,
  NO_CADCRAFT_GPU,
  ROUNDTRIP_DXF_PATH,
  ROUNDTRIP_R2018_DXF_PATH,
  SAMPLE_DWG_PATH,
  SAMPLE_DWT_PATH,
  SAMPLE_DXF_PATH,
  SAMPLE_R2018_DWG_PATH,
  SCRIPT_DWG_PATH,
  makeSampleDxf,
} from './cadcraft-cases.ts';

it(
  'cadcraft-cli inspects DXF, round-trips DWG/AC1032/DWT, edits and saves 12+2 entities, exports PDF/SVG/PNG, runs scripts, and enforces box control-channel rules',
  { skip: !hasApp(CADCRAFT) && !hasApp(CADCRAFT_CLI) && 'demo/apps has no cadcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: CADCRAFT_CLI, appsDir: APPS_DIR, programs: [CADCRAFT_CLI], fontCache: false }));
      const cli = (...args: string[]) => box.exec(['/usr/bin/cadcraft-cli', ...args], { env: CADCRAFT_ENV, timeoutMs: 60000 });
      const main = (...args: string[]) => box.exec(['/usr/bin/cadcraft', ...args], { env: CADCRAFT_ENV, timeoutMs: 60000 });

      await box.writeFile(SAMPLE_DXF_PATH, makeSampleDxf());

      // Help outputs stay clean of missing repository docs and explain command discovery.
      for (const r of [await main('--help'), await cli('--help'), await main('ctl', '--help')]) {
        assert.equal(r.exitCode, 0, JSON.stringify(r));
        assert.ok(!r.stdout.includes('control-protocol.md'), r.stdout);
        assert.ok(!r.stdout.includes('getartcraft.com'), r.stdout);
      }
      const ctlHelp = await main('ctl', '--help');
      assert.ok(ctlHelp.stdout.includes('control.methods') && ctlHelp.stdout.includes('engine.commands') && ctlHelp.stdout.includes('cadcraft commands'), ctlHelp.stdout);

      // Inspect sample DXF via both `cadcraft info` and `cadcraft-cli info` (ignoring CADCRAFT_CONTROL_PORT).
      const infoMain = await box.exec(['/usr/bin/cadcraft', 'info', SAMPLE_DXF_PATH], {
        env: { ...CADCRAFT_ENV, CADCRAFT_CONTROL_PORT: '18999' },
        timeoutMs: 30000,
      });
      assert.equal(infoMain.exitCode, 0, JSON.stringify(infoMain));
      const parsed = JSON.parse(infoMain.stdout) as { entityCount?: number; counts?: Record<string, number> };
      assert.equal(parsed.entityCount, 12, infoMain.stdout);
      assert.equal(parsed.counts?.Line, 7, infoMain.stdout);
      assert.equal(parsed.counts?.Circle, 2, infoMain.stdout);
      assert.equal(parsed.counts?.Arc, 1, infoMain.stdout);
      assert.equal(parsed.counts?.Text, 2, infoMain.stdout);

      // DWG round-trip (DXF -> DWG AC1018 -> DXF) through --dwg-worker (posix_spawn, 0 SYS_fork).
      const toDwg = await cli('convert', SAMPLE_DXF_PATH, SAMPLE_DWG_PATH);
      assert.equal(toDwg.exitCode, 0, JSON.stringify(toDwg));
      const dwgBytes = await box.readFile(SAMPLE_DWG_PATH);
      assert.match(new TextDecoder().decode(dwgBytes.slice(0, 6)), /^AC10\d\d$/);
      const dwgInfo = await cli('info', SAMPLE_DWG_PATH);
      assert.equal(dwgInfo.exitCode, 0, JSON.stringify(dwgInfo));
      const dwgParsed = JSON.parse(dwgInfo.stdout) as { entityCount?: number; counts?: Record<string, number> };
      assert.equal(dwgParsed.entityCount, 12, dwgInfo.stdout);
      assert.equal(dwgParsed.counts?.Line, 7, dwgInfo.stdout);
      assert.equal(dwgParsed.counts?.Circle, 2, dwgInfo.stdout);
      assert.equal(dwgParsed.counts?.Arc, 1, dwgInfo.stdout);
      assert.equal(dwgParsed.counts?.Text, 2, dwgInfo.stdout);

      const backDxf = await cli('convert', SAMPLE_DWG_PATH, ROUNDTRIP_DXF_PATH);
      assert.equal(backDxf.exitCode, 0, JSON.stringify(backDxf));
      const rtInfo = await cli('info', ROUNDTRIP_DXF_PATH);
      assert.equal(rtInfo.exitCode, 0, JSON.stringify(rtInfo));
      assert.equal((JSON.parse(rtInfo.stdout) as { entityCount?: number }).entityCount, 12, rtInfo.stdout);

      // R2018 (AC1032) DWG bidirectional round-trip (DXF -> DWG AC1032 -> DXF).
      const toR2018 = await cli('run', SAMPLE_DXF_PATH, '--cmd', `saveas {"path":"${SAMPLE_R2018_DWG_PATH}","version":"R2018"}`);
      assert.equal(toR2018.exitCode, 0, JSON.stringify(toR2018));
      const r2018Bytes = await box.readFile(SAMPLE_R2018_DWG_PATH);
      assert.equal(new TextDecoder().decode(r2018Bytes.slice(0, 6)), 'AC1032');
      const r2018Info = await cli('info', SAMPLE_R2018_DWG_PATH);
      assert.equal(r2018Info.exitCode, 0, JSON.stringify(r2018Info));
      const r2018Parsed = JSON.parse(r2018Info.stdout) as { entityCount?: number; counts?: Record<string, number> };
      assert.equal(r2018Parsed.entityCount, 12, r2018Info.stdout);
      assert.equal(r2018Parsed.counts?.Line, 7, r2018Info.stdout);

      const r2018Back = await cli('convert', SAMPLE_R2018_DWG_PATH, ROUNDTRIP_R2018_DXF_PATH);
      assert.equal(r2018Back.exitCode, 0, JSON.stringify(r2018Back));
      const r2018RtInfo = await cli('info', ROUNDTRIP_R2018_DXF_PATH);
      assert.equal(r2018RtInfo.exitCode, 0, JSON.stringify(r2018RtInfo));
      const r2018RtParsed = JSON.parse(r2018RtInfo.stdout) as { entityCount?: number; counts?: Record<string, number> };
      assert.equal(r2018RtParsed.entityCount, 12, r2018RtInfo.stdout);
      assert.equal(r2018RtParsed.counts?.Line, 7, r2018RtInfo.stdout);
      assert.equal(r2018RtParsed.counts?.Circle, 2, r2018RtInfo.stdout);
      assert.equal(r2018RtParsed.counts?.Arc, 1, r2018RtInfo.stdout);
      assert.equal(r2018RtParsed.counts?.Text, 2, r2018RtInfo.stdout);

      // Binary DWT template write and read-back.
      const toDwt = await cli('convert', SAMPLE_DXF_PATH, SAMPLE_DWT_PATH);
      assert.equal(toDwt.exitCode, 0, JSON.stringify(toDwt));
      const dwtBytes = await box.readFile(SAMPLE_DWT_PATH);
      assert.match(new TextDecoder().decode(dwtBytes.slice(0, 6)), /^AC10\d\d$/);
      const dwtInfo = await cli('info', SAMPLE_DWT_PATH);
      assert.equal(dwtInfo.exitCode, 0, JSON.stringify(dwtInfo));
      const dwtParsed = JSON.parse(dwtInfo.stdout) as { entityCount?: number; counts?: Record<string, number> };
      assert.equal(dwtParsed.entityCount, 12, dwtInfo.stdout);
      assert.equal(dwtParsed.counts?.Circle, 2, dwtInfo.stdout);

      // Edit (add 1 circle + 1 line), save DWG, and read back 12 + 2 = 14 entities.
      const edited = await cli(
        'run',
        SAMPLE_DXF_PATH,
        '--cmd', 'circle {"center":[1500,1500],"radius":400}',
        '--cmd', 'line {"points":[[0,0],[1000,1000]]}',
        '--save', EDITED_DWG_PATH,
      );
      assert.equal(edited.exitCode, 0, JSON.stringify(edited));
      const editedInfo = await cli('info', EDITED_DWG_PATH);
      assert.equal(editedInfo.exitCode, 0, JSON.stringify(editedInfo));
      const editedParsed = JSON.parse(editedInfo.stdout) as { entityCount?: number; counts?: Record<string, number> };
      assert.equal(editedParsed.entityCount, 14, editedInfo.stdout);
      assert.equal(editedParsed.counts?.Line, 8, editedInfo.stdout);
      assert.equal(editedParsed.counts?.Circle, 3, editedInfo.stdout);
      assert.equal(editedParsed.counts?.Arc, 1, editedInfo.stdout);
      assert.equal(editedParsed.counts?.Text, 2, editedInfo.stdout);

      // Export to PDF, SVG, and PNG (with bundled CJK font layer for Chinese labels), and read back vector exports via `cadcraft-cli info`.
      const toPdf = await cli('convert', SAMPLE_DXF_PATH, EXPORT_PDF_PATH);
      assert.equal(toPdf.exitCode, 0, JSON.stringify(toPdf));
      const pdfBytes = await box.readFile(EXPORT_PDF_PATH);
      const pdfHead = new TextDecoder().decode(pdfBytes.slice(0, 5));
      const pdfTail = new TextDecoder().decode(pdfBytes.slice(-64));
      assert.equal(pdfHead, '%PDF-');
      assert.ok(pdfTail.includes('%%EOF') && pdfBytes.byteLength > 1000, `invalid PDF (${pdfBytes.byteLength} B)`);
      const pdfInfo = await cli('info', EXPORT_PDF_PATH);
      assert.equal(pdfInfo.exitCode, 0, JSON.stringify(pdfInfo));
      const pdfParsed = JSON.parse(pdfInfo.stdout) as { entityCount?: number };
      assert.ok((pdfParsed.entityCount ?? 0) >= 12, `expected >= 12 entities read back from exported PDF, got: ${pdfInfo.stdout}`);

      const toSvg = await cli('convert', SAMPLE_DXF_PATH, EXPORT_SVG_PATH);
      assert.equal(toSvg.exitCode, 0, JSON.stringify(toSvg));
      const svgText = await box.readFile(EXPORT_SVG_PATH, 'utf-8');
      assert.ok(svgText.includes('<svg') && svgText.includes('</svg>') && /<(?:path|line|circle)\b/.test(svgText), svgText.slice(0, 300));
      const svgInfo = await cli('info', EXPORT_SVG_PATH);
      assert.equal(svgInfo.exitCode, 0, JSON.stringify(svgInfo));
      const svgParsed = JSON.parse(svgInfo.stdout) as { entityCount?: number };
      assert.ok((svgParsed.entityCount ?? 0) >= 12, `expected >= 12 entities read back from exported SVG, got: ${svgInfo.stdout}`);

      const toPng = await cli('convert', SAMPLE_DXF_PATH, EXPORT_PNG_PATH);
      assert.equal(toPng.exitCode, 0, JSON.stringify(toPng));
      const pngBytes = await box.readFile(EXPORT_PNG_PATH);
      assert.deepEqual(pngBytes.slice(0, 8), Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a));
      assert.equal(new TextDecoder().decode(pngBytes.slice(12, 16)), 'IHDR');
      const pngView = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
      const pngW = pngView.getUint32(16, false);
      const pngH = pngView.getUint32(20, false);
      assert.ok(pngW > 0 && pngH > 0 && pngBytes.byteLength > 2000, `invalid exported PNG (${pngW}x${pngH}, ${pngBytes.byteLength} B)`);

      // Scripted drawing with Chinese text -> DWG.
      await box.writeFile('/tmp/cadcraft-test.scr', `circle 0,0 50\nline 0,0 100,50 \n-text 10,10 10 0 ${CHINESE_LABEL}\n`);
      const scripted = await cli('run', '--metric', '--script-file', '/tmp/cadcraft-test.scr', '--save', SCRIPT_DWG_PATH);
      assert.equal(scripted.exitCode, 0, JSON.stringify(scripted));
      const scrInfo = await cli('info', SCRIPT_DWG_PATH);
      assert.equal(scrInfo.exitCode, 0, JSON.stringify(scrInfo));
      const scrParsed = JSON.parse(scrInfo.stdout) as { entityCount?: number; counts?: Record<string, number> };
      assert.equal(scrParsed.entityCount, 3, scrInfo.stdout);
      assert.equal(scrParsed.counts?.Circle, 1, scrInfo.stdout);
      assert.equal(scrParsed.counts?.Line, 1, scrInfo.stdout);
      assert.equal(scrParsed.counts?.Text, 1, scrInfo.stdout);

      // `cadcraft commands` lists engine commands.
      const cmds = await main('commands');
      assert.equal(cmds.exitCode, 0, JSON.stringify(cmds));
      assert.ok(cmds.stdout.includes('circle') && cmds.stdout.includes('layout.set'), cmds.stdout.slice(0, 300));

      // TCP --control and mcp --connect are refused in the box.
      const refusedTcp = await main('--control', '18080');
      assert.equal(refusedTcp.exitCode, 2, JSON.stringify(refusedTcp));
      assert.match(refusedTcp.stdout + refusedTcp.stderr, /TCP --control is disabled/i);
      assert.match(refusedTcp.stdout + refusedTcp.stderr, /cadcraft ctl/i);

      const refusedMcp = await main('mcp', '--connect', '127.0.0.1:18080');
      assert.ok(refusedMcp.exitCode !== null && refusedMcp.exitCode > 0, JSON.stringify(refusedMcp));
      assert.match(refusedMcp.stdout + refusedMcp.stderr, /TCP --connect \/ --launch is disabled/i);
    } finally {
      await box.shutdown();
    }
  },
);

it(
  'cadcraft reports the missing GPU and exits cleanly under Node',
  { skip: !hasApp(CADCRAFT) && 'demo/apps has no cadcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: CADCRAFT, appsDir: APPS_DIR, programs: [CADCRAFT], fontCache: false }));
      await box.display.enable();
      const result = await box.exec(['/usr/bin/cadcraft'], { env: CADCRAFT_ENV, timeoutMs: 30000 });
      const output = result.stdout + result.stderr;
      assert.equal(result.timedOut, false, output);
      assert.equal(result.signal, null, output);
      assert.equal(result.exitCode, 1, output);
      assert.match(output, NO_CADCRAFT_GPU);
      assert.doesNotMatch(output, NO_CADCRAFT_CRASH);
    } finally {
      await box.shutdown();
    }
  },
);
