#!/usr/bin/env node
// End-to-end verification and latency/memory benchmark of WordCraft and GridCraft
// MCP servers (`wordcraft-cli mcp`, `gridcraft-cli mcp`) inside h5box vs native Linux.
//
// Usage:
//   # Run in h5box using a prebuilt rootfs image (with busybox, wordcraft-cli, gridcraft-cli):
//   node prototypes/craft-mcp/probe.mjs --rootfs /path/to/craft.h5img
//
//   # Or auto-build a temporary image from demo/apps:
//   node prototypes/craft-mcp/probe.mjs
//
//   # Include native baseline comparison:
//   node prototypes/craft-mcp/probe.mjs --rootfs /path/to/craft.h5img \
//     --native-wordcraft /path/to/wordcraft-cli \
//     --native-gridcraft /path/to/gridcraft-cli \
//     [--runs 5] [--json]

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { spawnBoxMcp, spawnNativeMcp } from './mcp-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { bootH5Box, mountImage } = await import(path.join(ROOT, 'src/node/index.ts'));
const { buildRootfs } = await import(path.join(ROOT, 'tools/mkrootfs.mjs'));

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const rootfsArg = arg('--rootfs');
const nativeWc = arg('--native-wordcraft');
const nativeGc = arg('--native-gridcraft');
const runs = Number(arg('--runs') ?? 5);
const jsonOut = process.argv.includes('--json');

function stats(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  return {
    n: s.length,
    min: +s[0].toFixed(2),
    median: +median.toFixed(2),
    max: +s[s.length - 1].toFixed(2),
    samples: values.map((v) => +v.toFixed(2)),
  };
}

function readNativeMemoryKb(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const get = (k) => {
      const m = status.match(new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, 'm'));
      return m ? Number(m[1]) : null;
    };
    return { vmRssKb: get('VmRSS'), vmHwmKb: get('VmHWM'), vmSizeKb: get('VmSize'), threads: Number(status.match(/^Threads:\s+(\d+)/m)?.[1] ?? 0) };
  } catch {
    return null;
  }
}

async function readBoxMemory(box, pid) {
  const usage = await box.usage();
  const procUsage = usage.processes.find((p) => p.pid === pid) ?? null;
  let procStatus = null;
  try {
    procStatus = await box.readFile(`/proc/${pid}/status`, 'utf8');
  } catch {
    // ignore
  }
  const procs = await box.processes();
  const procInfo = procs.find((p) => p.pid === pid) ?? null;
  return {
    linearMemoryBytes: procUsage?.memoryBytes ?? null,
    linearMemoryMiB: procUsage ? +(procUsage.memoryBytes / 1048576).toFixed(2) : null,
    userMs: procUsage?.userMs ?? null,
    systemMs: procUsage?.systemMs ?? null,
    threads: procUsage?.threads ?? procInfo?.threads?.length ?? null,
    procStatusVmSize: procStatus?.match(/^VmSize:\s+(.+)$/m)?.[1]?.trim() ?? null,
    procStatusVmRss: procStatus?.match(/^VmRSS:\s+(.+)$/m)?.[1]?.trim() ?? null,
  };
}

async function bootWithImage(imageBytes) {
  const { box, kernel } = bootH5Box();
  await mountImage(kernel, imageBytes);
  return { box, kernel };
}

function firstText(toolResult) {
  return toolResult?.content?.find((c) => c.type === 'text')?.text ?? '';
}

async function verifyWordCraftInBox(imageBytes) {
  const report = { functional: {}, startup: {}, calls: {}, memory: {}, confinement: {}, protocolQuirks: {} };

  // 1. Fresh box: measure true cold start (first Wasm compile + instantiate -> initialize)
  const { box } = await bootWithImage(imageBytes);
  try {
    await box.createDirectory('/work', { recursive: true });

    const tCold0 = performance.now();
    const client = spawnBoxMcp(box, '/usr/bin/wordcraft-cli', [
      'mcp',
      '--automation-read-root',
      '/work',
      '--automation-write-root',
      '/work',
      '--author',
      'h5box-agent',
    ]);
    const init = await client.initialize();
    report.startup.coldMs = +(performance.now() - tCold0).toFixed(2);
    report.functional.serverInfo = init.result.serverInfo;
    report.functional.protocolVersion = init.result.protocolVersion;
    report.functional.capabilities = init.result.capabilities;

    const pid = await client.pid();
    report.memory.afterInit = await readBoxMemory(box, pid);

    // tools/list & resources/list
    const toolsRes = await client.listTools();
    const tools = toolsRes.result.tools;
    report.functional.toolCount = tools.length;
    report.functional.toolNames = tools.map((t) => ({ name: t.name, readOnly: !!t.annotations?.readOnlyHint }));

    const resourcesRes = await client.listResources();
    report.functional.resources = resourcesRes.result.resources.map((r) => r.uri);

    // Confinement check: try reading outside read-root and saving outside write-root
    const readEsc = await client.callTool('open_document', { path: '/etc/passwd' });
    const writeEsc = await client.callTool('save_document', { path: '/tmp/escape.docx' });
    report.confinement.readOutsideRoot = { isError: readEsc.result.isError, text: firstText(readEsc.result) };
    report.confinement.writeOutsideRoot = { isError: writeEsc.result.isError, text: firstText(writeEsc.result) };

    // Headless UI-tool refusal & invalid-arg error shape (tool_errors_as_results: true)
    const uiRes = await client.callTool('ui_inspect', {});
    const badTool = await client.callTool('no_such_tool', {});
    const badArg = await client.callTool('type_text', {});
    report.protocolQuirks.uiInspectHeadless = { isError: uiRes.result.isError, text: firstText(uiRes.result) };
    report.protocolQuirks.unknownTool = { isError: badTool.result.isError, text: firstText(badTool.result) };
    report.protocolQuirks.missingRequiredArg = { isError: badArg.result.isError, text: firstText(badArg.result) };

    // Functional workflow: new_document -> type_text -> select_text -> bold -> save_document -> inspect_document / get_text -> render_page -> list_documents
    const newDoc = await client.callTool('new_document', { template: 'blank' });
    const typeRes = await client.callTool('type_text', { text: 'Hello h5box MCP\n第二段中文测试', paragraphs: true });
    const selRes = await client.callTool('select_text', { text: 'h5box' });
    const boldRes = await client.callTool('execute', { command: 'format.bold' });
    const saveRes = await client.callTool('save_document', { path: '/work/probe.docx' });
    const textRes = await client.callTool('get_text', {});
    const inspectRes = await client.callTool('inspect_document', {});
    const listDocsRes = await client.callTool('list_documents', {});
    const renderRes = await client.callTool('render_page', { page: 1, scale: 1 });
    const docRes = await client.readResource('wordcraft://document');

    report.functional.newDocument = { isError: newDoc.result.isError, text: firstText(newDoc.result) };
    report.functional.typeText = { isError: typeRes.result.isError };
    report.functional.selectText = { isError: selRes.result.isError };
    report.functional.bold = { isError: boldRes.result.isError };
    report.functional.saveDocument = { isError: saveRes.result.isError, text: firstText(saveRes.result) };
    report.functional.getText = { isError: textRes.result.isError, text: firstText(textRes.result) };
    report.functional.inspectDocumentOk = !inspectRes.result.isError && firstText(inspectRes.result).includes('Hello h5box MCP');
    report.functional.listDocuments = { isError: listDocsRes.result.isError, text: firstText(listDocsRes.result) };
    const renderImg = renderRes.result.content?.find((c) => c.type === 'image');
    report.functional.renderPage = {
      isError: renderRes.result.isError,
      hasImage: !!renderImg,
      mimeType: renderImg?.mimeType ?? null,
      base64Length: renderImg?.data?.length ?? 0,
      text: firstText(renderRes.result),
    };
    report.functional.readResourceOk = (docRes.result.contents?.[0]?.text ?? '').includes('Hello h5box MCP');

    report.memory.afterEdits = await readBoxMemory(box, pid);

    // 5-run per-call timing benchmarks on the live session
    const benches = {
      tools_list: () => client.listTools(),
      new_document: () => client.callTool('new_document', { template: 'blank' }),
      type_text: () => client.callTool('type_text', { text: 'Benchmark line of text for MCP timing.' }),
      get_text: () => client.callTool('get_text', {}),
      inspect_document: () => client.callTool('inspect_document', {}),
      save_document: (i) => client.callTool('save_document', { path: `/work/bench-${i}.docx` }),
      render_page: () => client.callTool('render_page', { page: 1, scale: 1 }),
    };
    for (const [k, fn] of Object.entries(benches)) {
      const samples = [];
      for (let i = 0; i < runs; i++) {
        const r = await fn(i);
        samples.push(r.elapsedMs);
      }
      report.calls[k] = stats(samples);
    }

    report.memory.afterBench = await readBoxMemory(box, pid);
    const exitStatus = await client.close();
    report.functional.cleanExit = exitStatus;
    report.functional.stderr = client.stderr.trim();

    // Verify refusal without roots & refusal of --connect (after cold-start measurement)
    const noRoots = await box.exec(['wordcraft-cli', 'mcp']);
    const connectRefused = await box.exec(['wordcraft-cli', 'mcp', '--connect', '127.0.0.1:7981']);
    report.confinement.withoutRoots = { exitCode: noRoots.exitCode, stderr: noRoots.stderr.trim() };
    report.confinement.withConnect = { exitCode: connectRefused.exitCode, stderr: connectRefused.stderr.trim() };

    // Verify saved .docx via `wordcraft-cli text`
    const readback = await box.exec(['wordcraft-cli', 'text', '/work/probe.docx']);
    report.functional.cliReadback = { exitCode: readback.exitCode, stdout: readback.stdout.trim(), stderr: readback.stderr.trim() };

    // Warm start -> initialize (5 runs in same box, Wasm module already compiled)
    const warmSamples = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      const c = spawnBoxMcp(box, '/usr/bin/wordcraft-cli', [
        'mcp',
        '--automation-read-root',
        '/work',
        '--automation-write-root',
        '/work',
      ]);
      await c.initialize();
      warmSamples.push(performance.now() - t0);
      await c.close();
    }
    report.startup.warmMs = stats(warmSamples);
  } finally {
    await box.shutdown();
  }
  return report;
}

async function verifyGridCraftInBox(imageBytes) {
  const report = { functional: {}, startup: {}, calls: {}, memory: {}, protocolQuirks: {} };
  const { box } = await bootWithImage(imageBytes);
  try {
    await box.createDirectory('/work', { recursive: true });

    const tCold0 = performance.now();
    const client = spawnBoxMcp(box, '/usr/bin/gridcraft-cli', ['mcp']);
    const init = await client.initialize();
    report.startup.coldMs = +(performance.now() - tCold0).toFixed(2);
    report.functional.serverInfo = init.result.serverInfo;
    report.functional.protocolVersion = init.result.protocolVersion;
    report.functional.capabilities = init.result.capabilities;

    const pid = await client.pid();
    report.memory.afterInit = await readBoxMemory(box, pid);

    const toolsRes = await client.listTools();
    const tools = toolsRes.result.tools;
    report.functional.toolCount = tools.length;
    report.functional.toolNames = tools.map((t) => ({ name: t.name, readOnly: !!t.annotations?.readOnlyHint }));

    const resourcesRes = await client.listResources();
    report.functional.resources = resourcesRes.result.resources.map((r) => r.uri);

    // Invalid-arg / unknown tool error shape (GridCraft returns JSON-RPC -32602, not tool isError)
    for (const [label, fn] of [
      ['unknownTool', () => client.callTool('no_such_tool', {})],
      ['missingRequiredArg', () => client.callTool('write_range', {})],
    ]) {
      try {
        const r = await fn();
        report.protocolQuirks[label] = { kind: 'toolResult', isError: r.result.isError, text: firstText(r.result) };
      } catch (err) {
        report.protocolQuirks[label] = { kind: 'rpcError', code: err.rpcError?.code ?? null, message: err.rpcError?.message ?? err.message };
      }
    }

    // Functional workflow: write_range -> read_range -> evaluate_formula -> inspect_workbook -> list_windows -> save_workbook
    const writeRes = await client.callTool('write_range', {
      range: 'A1',
      values: [
        ['项目', '金额'],
        ['房租', 1200],
        ['餐饮', 450],
        ['合计', '=SUM(B2:B3)'],
      ],
    });
    const readVal = await client.callTool('read_range', { range: 'A1:B4' });
    const readForm = await client.callTool('read_range', { range: 'B4', formulas: true });
    const evalRes = await client.callTool('evaluate_formula', { formula: '=SUM(B2:B3)*1.1' });
    const inspectRes = await client.callTool('inspect_workbook', {});
    const listWinRes = await client.callTool('list_windows', {});
    const saveRes = await client.callTool('save_workbook', { path: '/work/probe.xlsx' });
    const shotRes = await client.callTool('screenshot', { path: '/work/shot.png' });
    const wbRes = await client.readResource('gridcraft://workbook');

    report.functional.writeRange = { isError: writeRes.result.isError, text: firstText(writeRes.result) };
    report.functional.readRange = { isError: readVal.result.isError, text: firstText(readVal.result) };
    report.functional.readRangeFormulas = { isError: readForm.result.isError, text: firstText(readForm.result) };
    report.functional.evaluateFormula = { isError: evalRes.result.isError, text: firstText(evalRes.result) };
    report.functional.inspectWorkbookOk = !inspectRes.result.isError && firstText(inspectRes.result).includes('Sheet1');
    report.functional.listWindows = { isError: listWinRes.result.isError, text: firstText(listWinRes.result) };
    report.functional.saveWorkbook = { isError: saveRes.result.isError, text: firstText(saveRes.result) };
    report.functional.screenshotHeadless = { isError: shotRes.result.isError, text: firstText(shotRes.result) };
    report.functional.readResourceOk = (wbRes.result.contents?.[0]?.text ?? '').includes('Sheet1');

    report.memory.afterEdits = await readBoxMemory(box, pid);

    // 5-run per-call timing benchmarks
    const benches = {
      tools_list: () => client.listTools(),
      write_range: (i) =>
        client.callTool('write_range', {
          range: 'A1',
          values: [
            ['Item', 'Cost'],
            ['Rent', 1200 + i],
            ['Food', 450],
            ['Total', '=SUM(B2:B3)'],
          ],
        }),
      read_range: () => client.callTool('read_range', { range: 'A1:B4' }),
      evaluate_formula: () => client.callTool('evaluate_formula', { formula: '=SUM(B2:B3)*2' }),
      inspect_workbook: () => client.callTool('inspect_workbook', {}),
      save_workbook: (i) => client.callTool('save_workbook', { path: `/work/bench-${i}.xlsx` }),
    };
    for (const [k, fn] of Object.entries(benches)) {
      const samples = [];
      for (let i = 0; i < runs; i++) {
        const r = await fn(i);
        samples.push(r.elapsedMs);
      }
      report.calls[k] = stats(samples);
    }

    report.memory.afterBench = await readBoxMemory(box, pid);
    const exitStatus = await client.close();
    report.functional.cleanExit = exitStatus;
    report.functional.stderr = client.stderr.trim();

    // Verify saved .xlsx via `gridcraft-cli cat`
    const readback = await box.exec(['gridcraft-cli', 'cat', '/work/probe.xlsx']);
    const readbackFormulas = await box.exec(['gridcraft-cli', 'cat', '/work/probe.xlsx', '--formulas']);
    report.functional.cliReadback = {
      exitCode: readback.exitCode,
      stdout: readback.stdout.trim(),
      formulasStdout: readbackFormulas.stdout.trim(),
      stderr: readback.stderr.trim(),
    };

    // Warm start -> initialize (5 runs)
    const warmSamples = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      const c = spawnBoxMcp(box, '/usr/bin/gridcraft-cli', ['mcp']);
      await c.initialize();
      warmSamples.push(performance.now() - t0);
      await c.close();
    }
    report.startup.warmMs = stats(warmSamples);
  } finally {
    await box.shutdown();
  }
  return report;
}

async function benchNativeWordCraft(binPath) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-native-mcp-'));
  try {
    const startSamples = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      const c = spawnNativeMcp(binPath, ['mcp', '--automation-read-root', workDir, '--automation-write-root', workDir]);
      await c.initialize();
      startSamples.push(performance.now() - t0);
      await c.close();
    }
    const client = spawnNativeMcp(binPath, ['mcp', '--automation-read-root', workDir, '--automation-write-root', workDir]);
    await client.initialize();
    const pid = await client.pid();
    const memInit = readNativeMemoryKb(pid);
    await client.callTool('new_document', { template: 'blank' });
    await client.callTool('type_text', { text: 'Hello native MCP\n第二段中文测试', paragraphs: true });
    await client.callTool('save_document', { path: path.join(workDir, 'probe.docx') });

    const calls = {};
    const benches = {
      tools_list: () => client.listTools(),
      new_document: () => client.callTool('new_document', { template: 'blank' }),
      type_text: () => client.callTool('type_text', { text: 'Benchmark line of text for MCP timing.' }),
      get_text: () => client.callTool('get_text', {}),
      inspect_document: () => client.callTool('inspect_document', {}),
      save_document: (i) => client.callTool('save_document', { path: path.join(workDir, `bench-${i}.docx`) }),
      render_page: () => client.callTool('render_page', { page: 1, scale: 1 }),
    };
    for (const [k, fn] of Object.entries(benches)) {
      const samples = [];
      for (let i = 0; i < runs; i++) {
        const r = await fn(i);
        samples.push(r.elapsedMs);
      }
      calls[k] = stats(samples);
    }
    const memBench = readNativeMemoryKb(pid);
    await client.close();
    const readback = execFileSync(binPath, ['text', path.join(workDir, 'probe.docx')], { encoding: 'utf8' }).trim();
    return { startupMs: stats(startSamples), calls, memory: { afterInit: memInit, afterBench: memBench }, cliReadback: readback };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function benchNativeGridCraft(binPath) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-native-mcp-'));
  try {
    const startSamples = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      const c = spawnNativeMcp(binPath, ['mcp']);
      await c.initialize();
      startSamples.push(performance.now() - t0);
      await c.close();
    }
    const client = spawnNativeMcp(binPath, ['mcp']);
    await client.initialize();
    const pid = await client.pid();
    const memInit = readNativeMemoryKb(pid);
    await client.callTool('write_range', {
      range: 'A1',
      values: [
        ['项目', '金额'],
        ['房租', 1200],
        ['餐饮', 450],
        ['合计', '=SUM(B2:B3)'],
      ],
    });
    await client.callTool('save_workbook', { path: path.join(workDir, 'probe.xlsx') });

    const calls = {};
    const benches = {
      tools_list: () => client.listTools(),
      write_range: (i) =>
        client.callTool('write_range', {
          range: 'A1',
          values: [
            ['Item', 'Cost'],
            ['Rent', 1200 + i],
            ['Food', 450],
            ['Total', '=SUM(B2:B3)'],
          ],
        }),
      read_range: () => client.callTool('read_range', { range: 'A1:B4' }),
      evaluate_formula: () => client.callTool('evaluate_formula', { formula: '=SUM(B2:B3)*2' }),
      inspect_workbook: () => client.callTool('inspect_workbook', {}),
      save_workbook: (i) => client.callTool('save_workbook', { path: path.join(workDir, `bench-${i}.xlsx`) }),
    };
    for (const [k, fn] of Object.entries(benches)) {
      const samples = [];
      for (let i = 0; i < runs; i++) {
        const r = await fn(i);
        samples.push(r.elapsedMs);
      }
      calls[k] = stats(samples);
    }
    const memBench = readNativeMemoryKb(pid);
    await client.close();
    const readback = execFileSync(binPath, ['cat', path.join(workDir, 'probe.xlsx')], { encoding: 'utf8' }).trim();
    return { startupMs: stats(startSamples), calls, memory: { afterInit: memInit, afterBench: memBench }, cliReadback: readback };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

// --- main ---

let tempImg = null;
let imagePath = rootfsArg ? path.resolve(rootfsArg) : null;
if (!imagePath) {
  tempImg = path.join(os.tmpdir(), `h5box-craft-mcp-${process.pid}.h5img`);
  const appsDir = path.join(ROOT, 'demo/apps');
  await buildRootfs(tempImg, { appsDir, programs: ['busybox', 'wordcraft-cli', 'gridcraft-cli'] });
  imagePath = tempImg;
}

const imageBytes = new Uint8Array(fs.readFileSync(imagePath));
const result = {
  environment: { node: process.version, cpus: os.cpus().length, runs, imageBytes: imageBytes.byteLength },
  box: {},
  native: {},
};

try {
  result.box.wordcraft = await verifyWordCraftInBox(imageBytes);
  result.box.gridcraft = await verifyGridCraftInBox(imageBytes);
  if (nativeWc) result.native.wordcraft = await benchNativeWordCraft(path.resolve(nativeWc));
  if (nativeGc) result.native.gridcraft = await benchNativeGridCraft(path.resolve(nativeGc));
} finally {
  if (tempImg) fs.rmSync(tempImg, { force: true });
}

if (jsonOut) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const fmt = (st) => `${st.min} / ${st.median} / ${st.max} ms`;
  console.log('=== WordCraft MCP (h5box) ===');
  const wc = result.box.wordcraft;
  console.log(`serverInfo: ${JSON.stringify(wc.functional.serverInfo)}, protocol: ${wc.functional.protocolVersion}, tools: ${wc.functional.toolCount}`);
  console.log(`cold start -> initialize: ${wc.startup.coldMs} ms; warm (${runs}x): ${fmt(wc.startup.warmMs)}`);
  console.log(`memory: init=${wc.memory.afterInit.linearMemoryMiB} MiB, afterEdits=${wc.memory.afterEdits.linearMemoryMiB} MiB, afterBench=${wc.memory.afterBench.linearMemoryMiB} MiB, threads=${wc.memory.afterBench.threads}`);
  console.log(`CLI readback: ${JSON.stringify(wc.functional.cliReadback)}`);
  console.log(`render_page: isError=${wc.functional.renderPage.isError}, hasImage=${wc.functional.renderPage.hasImage}, b64Len=${wc.functional.renderPage.base64Length}, text=${wc.functional.renderPage.text}`);
  for (const [k, v] of Object.entries(wc.calls)) console.log(`  ${k}: ${fmt(v)}`);

  console.log('\n=== GridCraft MCP (h5box) ===');
  const gc = result.box.gridcraft;
  console.log(`serverInfo: ${JSON.stringify(gc.functional.serverInfo)}, protocol: ${gc.functional.protocolVersion}, tools: ${gc.functional.toolCount}`);
  console.log(`cold start -> initialize: ${gc.startup.coldMs} ms; warm (${runs}x): ${fmt(gc.startup.warmMs)}`);
  console.log(`memory: init=${gc.memory.afterInit.linearMemoryMiB} MiB, afterEdits=${gc.memory.afterEdits.linearMemoryMiB} MiB, afterBench=${gc.memory.afterBench.linearMemoryMiB} MiB, threads=${gc.memory.afterBench.threads}`);
  console.log(`CLI readback:\n${gc.functional.cliReadback.stdout}`);
  console.log(`CLI readback (formulas):\n${gc.functional.cliReadback.formulasStdout}`);
  for (const [k, v] of Object.entries(gc.calls)) console.log(`  ${k}: ${fmt(v)}`);

  if (result.native.wordcraft) {
    console.log('\n=== WordCraft MCP (native) ===');
    const nwc = result.native.wordcraft;
    console.log(`start (${runs}x): ${fmt(nwc.startupMs)}; mem init=${(nwc.memory.afterInit.vmRssKb / 1024).toFixed(2)} MiB, bench=${(nwc.memory.afterBench.vmRssKb / 1024).toFixed(2)} MiB (HWM ${(nwc.memory.afterBench.vmHwmKb / 1024).toFixed(2)} MiB)`);
    for (const [k, v] of Object.entries(nwc.calls)) console.log(`  ${k}: ${fmt(v)}`);
  }
  if (result.native.gridcraft) {
    console.log('\n=== GridCraft MCP (native) ===');
    const ngc = result.native.gridcraft;
    console.log(`start (${runs}x): ${fmt(ngc.startupMs)}; mem init=${(ngc.memory.afterInit.vmRssKb / 1024).toFixed(2)} MiB, bench=${(ngc.memory.afterBench.vmRssKb / 1024).toFixed(2)} MiB (HWM ${(ngc.memory.afterBench.vmHwmKb / 1024).toFixed(2)} MiB)`);
    for (const [k, v] of Object.entries(ngc.calls)) console.log(`  ${k}: ${fmt(v)}`);
  }
}
