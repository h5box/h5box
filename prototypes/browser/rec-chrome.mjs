#!/usr/bin/env node
// Records the CDP between Playwright and a real Chrome: stands in for the browser executable, starts the real one with
// the same arguments, and copies fd 3 (Playwright -> browser) and fd 4 (browser -> Playwright), logging each message.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const real = process.env.REC_REAL ?? '/opt/google/chrome/chrome';
const log = fs.openSync(process.env.REC_LOG ?? `/tmp/cdp-${process.pid}.jsonl`, 'a');
const t0 = performance.now();
const note = (dir, text) => fs.writeSync(log, JSON.stringify({ t: Math.round(performance.now() - t0), dir, msg: JSON.parse(text) }) + '\n');
fs.writeSync(log, JSON.stringify({ argv: process.argv.slice(2) }) + '\n');

const child = spawn(real, process.argv.slice(2), { stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe'] });
const fromPw = fs.createReadStream(null, { fd: 3 });
const toPw = fs.createWriteStream(null, { fd: 4 });
const split = (dir, sink) => {
  let pending = Buffer.alloc(0);
  return (chunk) => {
    sink.write(chunk);
    pending = Buffer.concat([pending, chunk]);
    let at;
    while ((at = pending.indexOf(0)) >= 0) {
      note(dir, pending.subarray(0, at).toString());
      pending = pending.subarray(at + 1);
    }
  };
};
fromPw.on('data', split('>', child.stdio[3]));
child.stdio[4].on('data', split('<', toPw));
fromPw.on('end', () => child.stdio[3].end());
child.on('exit', (code, signal) => {
  fs.writeSync(log, JSON.stringify({ exit: code, signal }) + '\n');
  process.exit(code ?? 1);
});
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => child.kill(s));
