// How the screen can take the keyboard back from a same-origin iframe whose page focuses itself (docs/app-packages.md 实测 3,
// src/display/webwin.ts): the screen (a focusable div in a shadow root, as page.ts has it, the iframe in it) has the
// keyboard and a key is typed; the iframe's page calls input.focus() (as at load); a key again. What the top document
// hears, where the active elements are at each turn, and where the second key goes, for each way of taking it back:
// none; on the screen's focusout (a microtask and a task later); on the page's own window's focus (a task later: blurring
// the iframe and its window, or only focusing the screen). Usage: node prototypes/app-packages/focus-probe.mjs <browser>
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const playwright = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../package.json'))('playwright');
const name = process.argv[2] ?? 'chromium';
const child = `<!doctype html><input id=i><script>
addEventListener('keydown', (e) => parent.postMessage({ child: e.key }, '*'));
addEventListener('message', (e) => { if (e.data === 'grab') { i.focus(); parent.postMessage({ grabbed: document.hasFocus() }, '*'); } });
</script>`;
const top = `<!doctype html><div id=host></div><script>
window.log = [];
const L = (m) => log.push(m);
const root = document.getElementById('host').attachShadow({ mode: 'open' });
const s = document.createElement('div'); s.tabIndex = 0; s.className = 'screen'; s.textContent = 'screen'; s.style.cssText = 'width:300px;height:80px;background:#ccc';
root.append(s);
const f = document.createElement('iframe'); f.tabIndex = -1; f.src = '/child'; s.append(f);
window.f = f; window.s = s; window.root = root;
s.addEventListener('keydown', (e) => L('screen key ' + e.key));
const where = () => (root.activeElement?.tagName ?? 'null') + '/' + (document.activeElement?.tagName ?? 'null');
window.how = 'none';
const back = (when) => {
  L(when + ' ' + where());
  if (root.activeElement !== f) return;
  if (how === 'none') return;
  if (how === 'cwblur') f.contentWindow.blur();
  if (how === 'winfocus') window.focus();
  f.blur(); s.focus(); L('took back at ' + when + ' -> ' + where() + ' hasFocus ' + document.hasFocus());
};
s.addEventListener('focusout', (e) => { L('screen focusout rt=' + (e.relatedTarget?.tagName ?? null)); queueMicrotask(() => back('micro')); setTimeout(() => back('task')); });
s.addEventListener('blur', () => L('screen blur'));
addEventListener('blur', () => { L('window blur'); if (how === 'window') setTimeout(() => back('wtask')); });
document.addEventListener('focusin', (e) => L('doc focusin ' + e.target.tagName));
addEventListener('message', (e) => L(JSON.stringify(e.data)));
// The child's own focus (same origin: its window is reachable), for a browser that tells the parent nothing.
f.addEventListener('load', () => f.contentWindow.addEventListener('focus', () => {
  L('child focus ' + where());
  if (!how.startsWith('child')) return;
  const take = (when) => {
    L('child ' + when + ' ' + where());
    if (how === 'child-cwblur') f.contentWindow.blur();
    if (how !== 'child-focusonly') f.blur();
    s.focus();
    L('child took back at ' + when + ' -> ' + where() + ' hasFocus ' + document.hasFocus());
  };
  setTimeout(() => take('task'));
}, true));
setTimeout(() => L('later ' + where()), 400);
</script>`;
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(req.url === '/child' ? child : top);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;
const browser = await playwright[name].launch();
const out = {};
for (const how of ['none', 'focusout', 'child', 'child-cwblur', 'child-focusonly']) {
  const page = await browser.newPage();
  await page.goto(url);
  await page.waitForFunction(() => window.f.contentDocument?.readyState === 'complete');
  await page.evaluate((h) => (window.how = h), how);
  await page.click('.screen', { position: { x: 5, y: 5 } }).catch(() => page.evaluate(() => window.s.focus()));
  await page.keyboard.type('a');
  await page.evaluate(() => window.f.contentWindow.postMessage('grab', '*'));
  await page.waitForTimeout(200);
  await page.keyboard.type('b');
  await page.waitForTimeout(200);
  out[how] = await page.evaluate(() => window.log);
  await page.close();
}
console.log(JSON.stringify({ browser: name, version: browser.version(), ...out }, null, 1));
await browser.close();
server.close();
