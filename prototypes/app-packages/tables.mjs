// The design document's tables (docs/app-packages.md 实测) from run.mjs's results: node tables.mjs <results.json>...
// (one file a browser or all in one; the browsers in the order given). Cells: page / frame / frame-relaxed.

import fs from 'node:fs';

const browsers = [];
for (const f of process.argv.slice(2)) for (const [name, b] of Object.entries(JSON.parse(fs.readFileSync(f, 'utf8')).browsers)) browsers.push({ name, ...b });
const MODES = ['page', 'frame', 'frame-relaxed'];
const VARIANTS = ['a', 'b', 'b0', 'b-inline', 'b-locked', 'c-inline', 'c-blob', 'c-blobdoc', 'c-blobdoc-inline'];
const head = (cols) => `| ${cols.join(' | ')} |\n| ${cols.map(() => '---').join(' | ')} |`;
const per = (f) => browsers.map((b) => MODES.map((m) => f(b.modes[m]?.variants, b.modes[m], m) ?? '—').join(' / '));
const range = (xs) => {
  const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  return s.length ? (s[0] === s.at(-1) ? `${s[0]}` : `${s[0]}–${s.at(-1)}`) : '—';
};
const short = (v) => (v === undefined || v === null ? '—' : String(v).replace(/^ok:?/, '✓').replace(/^err:/, ''));

console.log('### 载不载得进来、文档的源、子资源经不经 SW\n');
console.log(head(['做法', ...browsers.map((b) => `${b.name} ${b.version}`)]));
for (const v of VARIANTS) {
  const cells = per((vs) => {
    const x = vs?.[v];
    if (!x) return undefined;
    if (!x.ran) return x.passed?.length ? '✗（文件到了服务器）' : x.violations?.length ? `✗（${x.violations[0].split(' ')[0]}）` : '✗';
    const sw = x.sw.filter((s) => !s.path.endsWith('/') && !s.path.endsWith('index.html')).length;
    return `✓ ${x.probes.origin === 'null' ? 'null' : '同源'}${sw ? `，SW 给了 ${sw} 个子资源` : ''}`;
  });
  console.log(`| \`${v}\` | ${cells.join(' | ')} |`);
}

console.log('\n### 首屏：开窗到标准脚本跑起来、到 load（ms，三轮的范围）\n');
console.log(head(['做法', ...browsers.map((b) => b.name)]));
for (const v of VARIANTS) {
  const cells = per((vs, m) => {
    const ts = m?.timings?.[v];
    if (!ts || !vs?.[v]?.ran) return undefined;
    return `${range(ts.map((t) => t.hello))}、${range(ts.map((t) => t.loaded ?? t.load))}`;
  });
  if (cells.some((c) => !/^(— \/ )*—$/.test(c))) console.log(`| \`${v}\` | ${cells.join(' | ')} |`);
}

const PROBES = [
  ['parent', '父文档'],
  ['idb', 'IndexedDB'],
  ['caches', 'Cache'],
  ['localStorage', 'localStorage'],
  ['serviceWorker', 'serviceWorker'],
  ['fetch embedder', 'fetch 嵌入页的源'],
  ['fetch frame', 'fetch frame 的源'],
  ['css', '样式表'],
  ['img', '图片'],
  ['app', '普通脚本'],
  ['mod', 'ES 模块'],
  ['dyn', '动态 import()'],
  ['fetch', 'fetch 相对地址'],
  ['worker', 'Worker 相对地址'],
  ['blobScript', '本源 blob: 脚本'],
];
for (const v of ['a', 'b-inline', 'b-locked', 'c-inline', 'c-blobdoc-inline']) {
  console.log(`\n### \`${v}\`：页面里够得着、载得到什么（第一轮）\n`);
  console.log(head(['项', ...browsers.map((b) => b.name)]));
  for (const [k, label] of PROBES) console.log(`| ${label} | ${per((vs) => (vs?.[v]?.ran ? short(vs[v].probes[k]) : undefined)).join(' | ')} |`);
}

console.log('\n### 截图（SnapDOM：载入脚本 ms、画 ms、图片与标题画进去没有）\n');
console.log(head(['做法', ...browsers.map((b) => b.name)]));
for (const v of ['a', 'b-inline', 'b-locked', 'c-inline']) {
  const cells = per((vs) => {
    const c = vs?.[v]?.capture;
    if (!c) return undefined;
    if (c.error) return `✗ ${c.error}`;
    return `${c.loadMs}+${c.drawMs}${String(c.imageInked).startsWith('ok:') && Number(c.imageInked.slice(3)) > 30 ? '' : '，图片没画'}${String(c.headingInked).startsWith('ok:') && Number(c.headingInked.slice(3)) > 0 ? '' : '，字没画'}`;
  });
  console.log(`| \`${v}\` | ${cells.join(' | ')} |`);
}

const INPUT = ['button', 'keysAlone', 'insertText', 'setValue', 'ctrlA', 'contenteditable', 'wheel', 'scrollBy', 'drag', 'composition', 'compositionInsertText', 'select', 'clipboard', 'fullscreen', 'open', 'link'];
console.log('\n### 合成输入（`b-inline`，第一轮）\n');
console.log(head(['项', ...browsers.map((b) => b.name)]));
for (const k of INPUT) console.log(`| ${k} | ${per((vs) => (vs?.['b-inline']?.input ? short(vs['b-inline'].input[k]) : undefined)).join(' | ')} |`);

console.log('\n### 真鼠标与键盘（第一轮）\n');
console.log(head(['做法 · 项', ...browsers.map((b) => b.name)]));
const REAL = [
  ['coverFirst', (r) => `${r.presses}`, '没画东西的盖板接住的按下'],
  ['coverPainted', (r) => `${r.presses}`, '画了一点的盖板接住的按下'],
  ['iframeNoPointer', (r) => `${r.presses}`, 'iframe 不接指针事件时窗口元素接住的按下'],
  ['captureFirst', (r) => `${r.captured}/13`, '指针捕获下屏幕收到的移动（13 次里 10 次在 iframe 上）'],
  ['inPage', (r) => `${r.host.user.join('+') || '无'}；键 ${Array.isArray(r.pageKeys) ? r.pageKeys.filter((k) => k === 'x').length : '?'}`, '点进页面打字：屏幕听到的用户输入；页面收到的键'],
  ['toFrame', (r) => (Array.isArray(r.page) ? r.page.join('') || '无' : '?'), 'frame.focus() 之后的键在页面'],
  ['back', (r) => r.host.join('') || '无', '拿回屏幕之后的键在屏幕'],
  ['grabFresh', (r) => `页面 ${Array.isArray(r.after.page) ? r.after.page.filter((k) => k === 'q').join('') || '无' : '?'}，屏幕 ${r.after.host.join('') || '无'}`, '没被点过的页面自己 focus() 之后的键'],
  ['afterGrab', (r) => `页面 ${Array.isArray(r.page) ? r.page.join('') || '无' : '?'}，屏幕 ${r.host.join('') || '无'}`, '被点过的页面自己 focus() 之后的键'],
];
for (const v of ['a', 'b-inline']) {
  for (const [k, f, label] of REAL) console.log(`| \`${v}\` · ${label} | ${per((vs) => (vs?.[v]?.real?.[k] ? f(vs[v].real[k]) : undefined)).join(' | ')} |`);
}

console.log('\n### 解 deflate-raw（DecompressionStream，页面里，约 0.86 MB 的文本）\n');
console.log(head(['浏览器', '有没有', 'ms（五次）']));
for (const b of browsers) console.log(`| ${b.name} | ${b.inflate?.available ? '有' : `没有 ${b.inflate?.error ?? ''}`} | ${b.inflate?.ms?.join('、') ?? '—'} |`);
