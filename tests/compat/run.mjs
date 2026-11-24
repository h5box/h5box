#!/usr/bin/env node
// Shell compatibility of a box with a real Linux machine, for the commands a
// coding agent sends most (commands.json). Each command runs with bash, in
// the same fixture tree (fixture.mjs) and the same normalised environment,
// once on this machine and once in a box booted from the demo's image (under
// Node); exit status, stdout and stderr are compared after the normalisation
// the command asks for, and each difference is classified:
//
//   same      完全一致
//   stderr    只有报错措辞不同（退出码与 stdout 一致）
//   output    输出不同
//   missing   命令不存在（或 Python 模块、Node 包缺）
//   option    选项不支持（BusyBox 等的用法报错）
//   kernel    内核缺口：内核答了 ENOSYS/EOPNOTSUPP 等、进程用到未实现的导入或陷入，或清单的 known 写明了查到的内核原因
//   timeout   box 里超时
//   ref-missing  这台机器上也没有该工具或模块：不计入通过率
//
// Usage: npm run test:compat -- [--only <regex>] [--out <file>] [--save]
//   --save writes tests/compat/baseline.json; every run prints what changed against it.
// Needs demo/apps (BusyBox, bash, git, curl, Python, Node). Tools this machine
// lacks are best installed (docs/compat.md lists what the baseline used).

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { RESET, ROOT, WORK, bootBox, environment, hostName, prepareFixture, runHost, startServer } from './lib.mjs';

const here = dirname(new URL(import.meta.url).pathname);
const { values: opts } = parseArgs({
  options: { only: { type: 'string' }, out: { type: 'string', default: join(here, 'out', 'latest.json') }, save: { type: 'boolean' } },
});
const spec = JSON.parse(readFileSync(join(here, 'commands.json'), 'utf8'));
const D = spec.defaults;
const only = opts.only ? new RegExp(opts.only) : null;
const commands = spec.commands.filter((c) => !only || only.test(c.id));

// --- normalisation ------------------------------------------------------------------------------

const LS_LINE = /^([-dlcbps])([-rwxsStT]{9}[.+@]?)\s+\d+\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/gm;
const NORMS = {
  num: (s) => s.replace(/\d+/g, 'N'),
  ws: (s) => s.replace(/[ \t]+/g, ' ').replace(/ +$/gm, ''),
  ls: (s) => s.replace(/^total \S+$/gm, 'total N').replace(LS_LINE, (_, t, perm, u, g, size, rest) => `${t}${perm} N ${u} ${g} ${t === 'd' ? 'S' : size} ${rest.replace(/\s+/g, ' ')}`),
  hash: (s) => s.replace(/\b[0-9a-f]{7,40}\b/g, 'H'),
  difftime: (s) => s.replace(/^((?:---|\+\+\+) \S+)\t.*$/gm, '$1'),
  pyerr: (s) => s.trim().split('\n').at(-1) + '\n',
  sort: (s) => {
    if (s === '') return s;
    const lines = s.split('\n');
    const last = lines.at(-1) === '' ? lines.pop() : null;
    return lines.sort().join('\n') + (last === null ? '' : '\n');
  },
};

/** `text` as compared: the server's address and (with norm host) the host name replaced, then the norms; sort only for stdout. */
function normalise(text, side, c, names, stdout) {
  let s = text.split(names[side].srv).join('$SRV');
  if (c.norm?.includes('host')) s = s.split(names[side].host).join('<host>');
  for (const n of (c.norm ?? []).filter((n) => n !== 'sort' && n !== 'host')) s = NORMS[n](s);
  if (stdout && c.norm?.includes('sort')) s = NORMS.sort(s);
  return s;
}

// --- classification -----------------------------------------------------------------------------

const OPTION = /unrecognized option|invalid option|unknown option|illegal option|option requires an argument|unrecognized:|unknown predicate|invalid predicate|BusyBox v[\d.]+|^usage:|never defined/im;
const KERNEL_ERRNO = new Set(['ENOSYS', 'EOPNOTSUPP', 'ENOTSUP', 'EPROTONOSUPPORT', 'EAFNOSUPPORT', 'ESOCKTNOSUPPORT']);
const KERNEL_TEXT = /Function not implemented|Operation not supported|Protocol not supported|Address family not supported/;
const PROBLEM_LOG = /unimplemented import|fatal:|kernel bug/;
const MODULE = /No module named '?([\w.]+)|Cannot find module '([^']+)'/;

function classify(c, ref, box, refN, boxN, kernelSigns) {
  const notFound = (r) => /: command not found|can't execute/.test(r.stderr);
  const refMod = ref.stderr.match(MODULE);
  if (notFound(ref) || (refMod && !box.stderr.includes(refMod[0]))) return 'ref-missing';
  if (box.timedOut) return 'timeout';
  const cmp = c.cmp ?? D.cmp;
  const sameCode = ref.code === box.code;
  const sameOut = cmp === 'code' ? (refN.stdout === '') === (boxN.stdout === '') : refN.stdout === boxN.stdout;
  const sameErr = cmp !== 'all' || refN.stderr === boxN.stderr;
  if (sameCode && sameOut && sameErr) return 'same';
  const mod = box.stderr.match(MODULE);
  if ((box.code === 127 && ref.code !== 127) || notFound(box) || (mod && !ref.stderr.includes(mod[0]))) return 'missing';
  if (KERNEL_TEXT.test(box.stderr) && !KERNEL_TEXT.test(ref.stderr)) return 'kernel';
  if (OPTION.test(box.stderr) && !OPTION.test(ref.stderr)) return 'option';
  // A difference traced to the kernel by hand (commands.json `known`), or one the kernel's answers point at.
  if (c.known?.startsWith('kernel') || kernelSigns.length > 0) return 'kernel';
  if (sameCode && sameOut) return 'stderr';
  return 'output';
}

/** Errors the box's kernel returned during the command (by call), and its log lines that point at a gap. */
function kernelEvidence(snapshot, logs) {
  const errnos = {};
  const signs = [];
  for (const [call, s] of Object.entries(snapshot.calls)) {
    for (const [errno, n] of Object.entries(s.errors)) {
      errnos[`${call}:${errno}`] = n;
      if (KERNEL_ERRNO.has(errno)) signs.push(`${call} → ${errno}`);
    }
  }
  for (const line of logs) if (PROBLEM_LOG.test(line)) signs.push(line.slice(0, 160));
  return { errnos, signs };
}

const calls = (snapshot) => Object.values(snapshot.calls).reduce((s, c) => s + c.n, 0);

// --- versions and where each tool comes from -------------------------------------------------------

const VERSIONS = 'bash git python3 node npm curl jq rg tar grep sed awk find sort make perl sqlite3';
const versionScript = (names) =>
  `for t in ${names}; do if command -v $t >/dev/null; then v=$($t --version 2>&1 | head -1); ` +
  `case "$v" in *unrecognized*|*BusyBox*|*"not GNU"*|"") v=$( [ "$(readlink -f $(command -v $t))" = /bin/busybox ] && echo busybox || echo present);; esac; echo "$t	$v"; fi; done; ` +
  `echo "busybox	$(busybox 2>/dev/null | head -1)"; . /etc/os-release 2>/dev/null; echo "os	$PRETTY_NAME"`;
const parseVersions = (out) => Object.fromEntries(out.trim().split('\n').map((l) => l.split('\t')).filter((p) => p.length === 2 && p[1]));

/** In the box: busybox (an applet), builtin, program (another binary) or missing, per tool. */
async function toolOrigins(box, env, tools) {
  const names = tools.filter((t) => /^[\w.+-]+$/.test(t) && t !== 'procfs');
  const script = `for t in ${names.join(' ')}; do p=$(type -P $t); b=$(type -t $t); ` +
    `if [ "$b" = builtin ] || [ "$b" = keyword ]; then echo "$t builtin"; elif [ -z "$p" ]; then echo "$t missing"; ` +
    `elif [ "$(readlink -f $p)" = /bin/busybox ]; then echo "$t busybox"; else echo "$t program"; fi; done`;
  const r = await box.exec(script, { cwd: '/', env, timeoutMs: 60000 });
  const origins = Object.fromEntries(r.stdout.trim().split('\n').map((l) => l.split(' ')));
  for (const t of tools) origins[t] ??= t === 'procfs' || t.startsWith('/') ? 'kernel' : 'unknown';
  return origins;
}

// --- main ------------------------------------------------------------------------------------------

const t0 = performance.now();
prepareFixture();
const server = await startServer();
const box = await bootBox();
const names = { host: { srv: server.url('host'), host: hostName() }, box: { srv: server.url('box'), host: box.hostname } };
const envs = { host: environment('host', names.host.srv), box: environment('box', names.box.srv) };

// The two copies of the fixture must agree before anything is compared.
const LISTING = `cd ${WORK} && find . -path ./proj/.git -prune -o -print | sort | while read -r f; do if [ -d "$f" ]; then echo "$f $(stat -c '%a %Y' "$f")"; else echo "$f $(stat -c '%a %s %Y' "$f")"; fi; done`;
await Promise.all([runHost(RESET, { cwd: '/', env: envs.host, timeoutMs: 60000 }), box.exec(RESET, { cwd: '/', env: envs.box, timeoutMs: 60000, shell: '/bin/sh' })]);
const [hl, bl] = await Promise.all([runHost(LISTING, { cwd: '/', env: envs.host, timeoutMs: 60000 }), box.exec(LISTING, { cwd: '/', env: envs.box, timeoutMs: 60000 })]);
const boxLines = new Set(bl.stdout.split('\n'));
const fixtureDiff = hl.stdout.split('\n').filter((l) => !boxLines.has(l));
if (fixtureDiff.length > 0) console.warn(`the fixture differs in the box:\n${fixtureDiff.slice(0, 10).join('\n')}`);

const [refV, boxV] = await Promise.all([
  runHost(versionScript(VERSIONS), { cwd: '/', env: envs.host, timeoutMs: 60000 }),
  box.exec(versionScript(VERSIONS), { cwd: '/', env: envs.box, timeoutMs: 60000 }),
]);
const origins = await toolOrigins(box, envs.box, [...new Set(commands.map((c) => c.tool))]);

const results = [];
for (const [i, c] of commands.entries()) {
  const cwd = `${WORK}/${c.cwd ?? D.cwd}`;
  const timeoutMs = (c.timeout ?? D.timeout) * 1000;
  const [ref, boxRun] = await Promise.all([
    runHost(RESET, { cwd: '/', env: envs.host, timeoutMs: 60000 }).then(() => runHost(c.cmd, { cwd, env: envs.host, timeoutMs })),
    (async () => {
      await box.exec(RESET, { cwd: '/', env: envs.box, timeoutMs: 60000, shell: '/bin/sh' });
      box.kernel.stats.reset();
      const from = box.logs.length;
      const r = await box.exec(c.cmd, { cwd, env: envs.box, timeoutMs });
      return { r, snapshot: box.kernel.stats.snapshot(), logs: box.logs.slice(from) };
    })(),
  ]);
  const b = boxRun.r;
  const n = (side, r) => ({ stdout: normalise(r.stdout, side, c, names, true), stderr: normalise(r.stderr, side, c, names, false) });
  const refN = n('host', ref);
  const boxN = n('box', b);
  const evidence = kernelEvidence(boxRun.snapshot, boxRun.logs);
  const cls = classify(c, ref, b, refN, boxN, evidence.signs);
  const clip = (s) => (s.length > 400 ? s.slice(0, 400) + '…' : s);
  // A missing program inside a pipeline is the tool to add, whichever the entry is about.
  const absent = cls === 'missing' && b.stderr.match(/(?:^|: )([\w.+-]+): command not found/m)?.[1];
  const tool = absent || c.tool;
  results.push({
    id: c.id,
    cat: c.id.split('/')[0],
    w: c.w,
    tool,
    origin: absent ? 'missing' : origins[c.tool],
    cls,
    ref: { code: ref.code, ms: Math.round(ref.ms) },
    box: { code: b.code, ms: Math.round(b.ms), calls: calls(boxRun.snapshot) },
    ...(cls === 'same' ? {} : { detail: { ref: { stdout: clip(refN.stdout), stderr: clip(refN.stderr) }, box: { stdout: clip(boxN.stdout), stderr: clip(boxN.stderr) } } }),
    ...(Object.keys(evidence.errnos).length ? { errnos: evidence.errnos } : {}),
    ...(evidence.signs.length ? { signs: evidence.signs } : {}),
  });
  process.stdout.write(`\r${i + 1}/${commands.length} ${c.id.padEnd(40)} ${cls.padEnd(8)}`);
}
process.stdout.write('\n');
await server.close();
box.kernel.stop();

// --- summary ---------------------------------------------------------------------------------------

const CLASSES = ['same', 'stderr', 'output', 'missing', 'option', 'kernel', 'timeout'];
function tally(list) {
  const counted = list.filter((r) => r.cls !== 'ref-missing');
  const w = (rs) => rs.reduce((s, r) => s + r.w, 0);
  const by = Object.fromEntries(CLASSES.map((k) => [k, counted.filter((r) => r.cls === k).length]));
  const pass = counted.filter((r) => r.cls === 'same');
  const usable = counted.filter((r) => r.cls === 'same' || r.cls === 'stderr');
  return {
    n: counted.length,
    refMissing: list.length - counted.length,
    ...by,
    pass: +(pass.length / counted.length).toFixed(3),
    passWeighted: +(w(pass) / w(counted)).toFixed(3),
    usableWeighted: +(w(usable) / w(counted)).toFixed(3),
  };
}
const byCat = Object.fromEntries(Object.keys(spec.categories).map((k) => [k, tally(results.filter((r) => r.cat === k))]).filter(([, t]) => t.n > 0));
const gaps = results.filter((r) => r.cls !== 'same' && r.cls !== 'ref-missing').sort((a, b) => b.w - a.w || a.id.localeCompare(b.id));
const byTool = {};
for (const r of gaps) {
  const t = (byTool[r.tool] ??= { tool: r.tool, origin: r.origin, weight: 0, n: 0, classes: {} });
  t.weight += r.w;
  t.n++;
  t.classes[r.cls] = (t.classes[r.cls] ?? 0) + 1;
}
const summary = {
  generated: new Date().toISOString(), // wall clock: when the results were made
  minutes: +((performance.now() - t0) / 60000).toFixed(1),
  overall: tally(results),
  byCat,
  byOrigin: Object.fromEntries(['busybox', 'program', 'builtin', 'missing', 'kernel'].map((o) => [o, tally(results.filter((r) => r.origin === o))]).filter(([, t]) => t.n > 0)),
  tools: Object.values(byTool).sort((a, b) => b.weight - a.weight),
  versions: { ref: parseVersions(refV.stdout), box: parseVersions(boxV.stdout) },
  fixtureDiff,
};

mkdirSync(dirname(opts.out), { recursive: true });
writeFileSync(opts.out, JSON.stringify({ summary, results }, null, 1));

const pct = (x) => `${(x * 100).toFixed(1)}%`;
console.log(`\n${'类别'.padEnd(10)}  n   一致  报错措辞  输出  缺命令  选项  内核  超时   通过率  加权通过率`);
for (const [k, t] of [...Object.entries(byCat), ['全部', summary.overall]]) {
  console.log(`${k.padEnd(10)} ${String(t.n).padStart(3)} ${[t.same, t.stderr, t.output, t.missing, t.option, t.kernel, t.timeout].map((x) => String(x).padStart(5)).join(' ')}   ${pct(t.pass).padStart(6)}  ${pct(t.passWeighted).padStart(6)}`);
}
console.log(`\n前 30 项缺口（按权重）：`);
for (const r of gaps.slice(0, 30)) console.log(`  w${String(r.w).padStart(2)} ${r.cls.padEnd(7)} ${r.origin.padEnd(8)} ${r.id}`);

// Against the baseline: what got better, what got worse.
const baselineFile = join(here, 'baseline.json');
if (existsSync(baselineFile) && !only) {
  const base = JSON.parse(readFileSync(baselineFile, 'utf8')).results;
  const changed = results.filter((r) => base[r.id] && base[r.id].cls !== r.cls);
  if (changed.length) console.log(`\n与基线相比：\n${changed.map((r) => `  ${r.id}: ${base[r.id].cls} → ${r.cls}`).join('\n')}`);
  else console.log('\n与基线相比没有变化。');
}
if (opts.save) {
  const compact = Object.fromEntries(results.map((r) => [r.id, { cls: r.cls, w: r.w, tool: r.tool, origin: r.origin, ...(r.signs ? { signs: r.signs } : {}) }]));
  const { tools, ...rest } = summary;
  writeFileSync(baselineFile, JSON.stringify({ summary: { ...rest, tools: tools.map((t) => ({ ...t })) }, results: compact }, null, 1) + '\n');
  console.log(`baseline: ${baselineFile}`);
}
console.log(`\n${commands.length} 条，${summary.minutes} 分钟；详细结果：${opts.out}（fixture: ${ROOT}）`);
process.exit(0);
