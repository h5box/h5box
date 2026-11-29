// A chain of nested sub-surfaces (wlkept chain DEPTH) against the headless display: what the display logs, and whether
// it still answers (windows()) and serves another client (wlkept kept 1 1 1) afterwards.
import { ROOT, workdir } from '../lib.ts';
import { test } from 'node:test';
import { bootH5Box, installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);

test('nested sub-surfaces', { timeout: 300_000 }, async () => {
  const logs: string[] = [];
  const { box, kernel } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message.slice(0, 300)}`) });
  const errors: string[] = [];
  process.on('unhandledRejection', (e) => errors.push(`unhandledRejection: ${String((e as Error)?.stack ?? e).slice(0, 400)}`));
  try {
    installFile(kernel, HERE + '/wlkept.wasm', '/bin/wlkept');
    const info = (await box.display.enable()) as { env: Record<string, string> };
    const run = (args: string[]) => {
      let out = '';
      const proc = box.run('/bin/wlkept', args, { env: info.env, onStdout: (d) => (out += new TextDecoder().decode(d)), onStderr: (d) => (out += new TextDecoder().decode(d)) });
      return { proc, out: () => out };
    };
    const a = run(['chain', process.env.DEPTH ?? '8000']);
    const end = performance.now() + 250_000;
    while (!/built|failed|eof/.test(a.out()) && performance.now() < end) await new Promise((r) => setTimeout(r, 50));
    console.log(`chain client: ${a.out().trim().split('\n').slice(-3).join(' | ')}`);
    const w = await box.display.windows().then((x) => `${x.length} window(s)`, (e) => `windows() failed: ${String(e).slice(0, 200)}`);
    console.log(`display after: ${w}`);
    const b = run(['kept', '1', '1', '1']);
    const end2 = performance.now() + 20_000;
    while (!/destroyed|failed|eof/.test(b.out()) && performance.now() < end2) await new Promise((r) => setTimeout(r, 50));
    console.log(`another client afterwards: ${b.out().trim().split('\n').join(' | ')}`);
    installFile(kernel, ROOT + '/tests/programs/bin/wlwin.wasm', '/bin/wlwin');
    for (const round of [1, 2, 3]) {
      let wout = '';
      const wproc = box.run('/bin/wlwin', ['Victim', 'victim', '64', '64', '336699'], { env: info.env, onStdout: (d) => (wout += new TextDecoder().decode(d)), onStderr: (d) => (wout += new TextDecoder().decode(d)) });
      const end3 = performance.now() + 20_000;
      while (!/error|failed|eof/.test(wout) && performance.now() < end3) await new Promise((r) => setTimeout(r, 50));
      console.log(`normal window client #${round} afterwards (wlwin): ${wout.trim().split('\n').join(' | ') || '(nothing)'}`);
      const w2 = await box.display.windows().then((x) => `${x.length} window(s): ${x.map((i) => i.title).join(',')}`, (e) => `windows() failed: ${String(e).slice(0, 120)}`);
      console.log(`display then: ${w2}`);
      wproc.kill(9);
      await new Promise((r) => setTimeout(r, 300));
    }
    console.log(`logs:\n  ${logs.filter((l) => /display|Range|stack/i.test(l)).slice(0, 8).join('\n  ')}`);
    console.log(`errors: ${errors.slice(0, 3).join('\n') || 'none'}`);
    a.proc.kill(9);
    b.proc.kill(9);
  } finally {
    await box.shutdown().catch(() => {});
  }
});
