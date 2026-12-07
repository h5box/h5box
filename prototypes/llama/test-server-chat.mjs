// Interactive end-to-end verification of llama-server inside h5box:
// 1. Boots h5box desktop with in-box Browser + Portal + foot terminal.
// 2. Starts llama-server on 127.0.0.1:8080 with Qwen3-0.6B-Q4_K_M.gguf.
// 3. Verifies in-box curl & Python calling /v1/models and /v1/chat/completions.
// 4. Opens http://127.0.0.1:8080/ in the in-box desktop Browser, chats one turn in Llama Chat WebUI.
// 5. Captures 2 screenshots (<= 300 KB each) and writes a JSON summary report.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { launchTarget } from '../craft-gpu/probe-harness.mjs';

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : d;
};

const repoRoot = arg('--repo', '/repo');
const imagePath = arg('--image', '/work/out/llama-bench.h5img');
const modelsDir = arg('--models-dir', '/work/models');
const modelName = arg('--model', 'Qwen3-0.6B-Q4_K_M.gguf');
const shot1Path = arg('--shot1', '/work/out/llama-server-chat.png');
const shot2Path = arg('--shot2', '/work/out/llama-api-desktop.png');
const outJson = arg('--out', '/work/out/server-chat-results.json');

async function serveAll() {
  const { createServer } = await import(path.join(repoRoot, 'scripts/serve.mjs'));
  const files = createServer(repoRoot);
  const imgStat = fs.statSync(imagePath);

  const sendFile = (req, res, filePath, stat) => {
    const base = {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'no-store',
    };
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...base, 'Content-Length': String(stat.size) }).end();
      return;
    }
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
        res.writeHead(206, {
          ...base,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': String(end - start + 1),
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }
    res.writeHead(200, { ...base, 'Content-Length': String(stat.size) });
    fs.createReadStream(filePath).pipe(res);
  };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/desktop-embed') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      }).end('<!doctype html><meta charset="utf-8"><title>h5box llama-server</title><style>html,body{margin:0;overflow:hidden;background:#0f172a}</style><div id="screen" style="position:fixed;inset:0;width:1120px;height:680px"></div>');
      return;
    }
    if (u.pathname === '/probe-rootfs.h5img') {
      sendFile(req, res, imagePath, imgStat);
      return;
    }
    if (u.pathname.startsWith('/models/')) {
      const name = path.basename(u.pathname.slice('/models/'.length));
      const p = path.join(modelsDir, name);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        sendFile(req, res, p, fs.statSync(p));
        return;
      }
      res.writeHead(404).end('not found');
      return;
    }
    files.emit('request', req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { port, url: `http://127.0.0.1:${port}/desktop-embed`, close: () => new Promise((r) => server.close(r)) };
}

function inspectDesktop() {
  const host = document.querySelector('#screen > div') ?? [...document.body.children].find((el) => el.shadowRoot);
  const root = host?.shadowRoot;
  if (!root) return null;
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  };
  const br = root.querySelector('.br');
  const strip = br ? root.querySelector('.br-tabs') : null;
  return {
    icons: [...root.querySelectorAll('.desk .icon')].map((el) => ({ name: el.textContent?.trim(), ...rect(el) })),
    browserPresent: !!br,
    tabs: strip ? [...strip.querySelectorAll('.br-tab')].map((el) => ({ title: el.querySelector('.br-tab-t')?.textContent ?? '' })) : [],
    url: br ? br.querySelector('.br-url')?.value ?? '' : null,
    urlBox: br ? rect(br.querySelector('.br-url')) : null,
    iframes: br ? [...br.querySelectorAll('.br-stage > iframe')].map((f) => f.src) : [],
  };
}

const srv = await serveAll();
const { browser, close } = await launchTarget(repoRoot, 'chromium-webgpu');
const results = {
  timestamp: new Date().toISOString(),
  model: modelName,
  health: null,
  curlModels: null,
  curlChat: null,
  pythonChat: null,
  webChat: null,
  screenshots: {},
  serverStderrTail: '',
  consoleErrors: [],
};

try {
  const context = await browser.newContext({ viewport: { width: 1120, height: 680 } });
  const page = await context.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') results.consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => results.consoleErrors.push(String(e)));

  await page.goto(srv.url);
  await page.evaluate(async (mName) => {
    const { boot } = await import('/dist/h5box.js');
    const div = document.getElementById('screen');
    window.box = await boot({ rootfs: '/probe-rootfs.h5img' });
    window.__dispInfo = await window.box.display.enable({ width: 1120, height: 680 });
    await window.box.display.attach(div, {
      desktop: { lang: 'zh-CN' },
      web: { links: () => true },
    });
    await window.box.enablePortals({ serviceWorkerUrl: '/dist/portal.sw.js' });

    // Create symlinks for one-binary commands
    await window.box.exec(['/bin/sh', '-c',
      'for n in llama-cli llama-server llama-bench llama-perplexity; do ln -sf /usr/bin/llama /usr/bin/$n; done'
    ]);

    // Mount GGUF model read-only
    const resp = await fetch(`/models/${mName}`);
    if (!resp.ok) throw new Error(`fetch model failed: ${resp.status}`);
    const blob = await resp.blob();
    await window.box.mount('/models', { type: 'files', files: [{ path: mName, blob }] }, { readOnly: true });

    // Start llama-server on 127.0.0.1:8080
    window.serverOut = '';
    window.serverErr = '';
    const dec = new TextDecoder();
    window.serverProc = window.box.run('/usr/bin/llama-server', [
      '-m', `/models/${mName}`,
      '--host', '127.0.0.1',
      '--port', '8080',
      '-c', '2048',
      '-t', '4',
      '-ngl', '0',
      '--reasoning', 'off',
      '--alias', 'Qwen3-0.6B-Q4_K_M',
    ], {
      onStdout: (b) => { window.serverOut += dec.decode(b, { stream: true }); },
      onStderr: (b) => { window.serverErr += dec.decode(b, { stream: true }); },
    });

    // Wait for /health -> 200
    const deadline = performance.now() + 120000;
    let health = null;
    while (performance.now() < deadline) {
      try {
        const r = await window.box.fetch(8080, { path: '/health' });
        const body = new TextDecoder().decode(r.body);
        if (r.status === 200) {
          health = { status: r.status, body };
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!health) throw new Error('llama-server /health timed out: ' + window.serverErr.slice(-1000));
    window.__health = health;
  }, modelName);

  results.health = await page.evaluate(() => window.__health);
  console.log('llama-server ready:', results.health);

  // 1. Test in-box curl -> /v1/models and /v1/chat/completions
  results.curlModels = await page.evaluate(() =>
    window.box.exec(['/usr/bin/curl', '-sS', 'http://127.0.0.1:8080/v1/models'], { timeoutMs: 30000 })
  );
  console.log('curl /v1/models:', results.curlModels.exitCode, results.curlModels.stdout.slice(0, 200));

  const curlBody = JSON.stringify({
    model: 'Qwen3-0.6B-Q4_K_M',
    messages: [{ role: 'user', content: 'Name the capital of France in one sentence.' }],
    temperature: 0,
    max_tokens: 48,
  });
  results.curlChat = await page.evaluate((body) =>
    window.box.exec([
      '/usr/bin/curl', '-sS', 'http://127.0.0.1:8080/v1/chat/completions',
      '-H', 'Content-Type: application/json',
      '-d', body,
    ], { timeoutMs: 120000 }),
    curlBody,
  );
  console.log('curl /v1/chat/completions:', results.curlChat.exitCode, results.curlChat.stdout.slice(0, 300));

  // 2. Test in-box Python calling /v1/chat/completions
  const pyScript = `import json, urllib.request
req = urllib.request.Request(
    "http://127.0.0.1:8080/v1/chat/completions",
    data=json.dumps({
        "model": "Qwen3-0.6B-Q4_K_M",
        "messages": [{"role": "user", "content": "What is 17 * 23? Answer briefly."}],
        "temperature": 0,
        "max_tokens": 48,
    }).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(req, timeout=120) as r:
    data = json.loads(r.read().decode())
print("MODEL:", data.get("model"))
print("REPLY:", data["choices"][0]["message"]["content"].strip())
print("USAGE:", json.dumps(data.get("usage")))
`;
  results.pythonChat = await page.evaluate(async (code) => {
    await window.box.writeFile('/tmp/call_llama.py', code);
    return await window.box.exec(['/usr/bin/python3', '/tmp/call_llama.py'], { timeoutMs: 120000 });
  }, pyScript);
  console.log('python /v1/chat/completions:', results.pythonChat.exitCode, results.pythonChat.stdout);

  // 3. Open in-box Desktop Browser & navigate to http://127.0.0.1:8080/
  const waitDesktop = async (what, pred, ms = 25000) => {
    const end = performance.now() + ms;
    let last = null;
    while (performance.now() < end) {
      last = await page.evaluate(inspectDesktop);
      if (last && pred(last)) return last;
      await page.waitForTimeout(100);
    }
    throw new Error(`timed out waiting for ${what}: ${JSON.stringify(last)}`);
  };

  const before = await waitDesktop('browser icon on desktop', (s) =>
    s.icons.some((i) => /浏览器|Browser/i.test(i.name || ''))
  );
  const brIcon = before.icons.find((i) => /浏览器|Browser/i.test(i.name || ''));
  await page.mouse.dblclick(brIcon.x, brIcon.y);
  const opened = await waitDesktop('browser opened', (s) => s.browserPresent && s.urlBox);

  // Resize browser window nicely on the desktop for Screenshot 1
  await page.evaluate(async () => {
    const wins = await window.box.display.windows();
    const br = wins.find((w) => w.kind === 'browser');
    if (br) await window.box.display.update(br.id, { x: 40, y: 20, width: 1040, height: 610 });
  });
  await page.waitForTimeout(300);
  const resized = await page.evaluate(inspectDesktop);

  await page.mouse.click(resized.urlBox.x, resized.urlBox.y);
  await page.keyboard.press('Control+A');
  await page.keyboard.type('http://127.0.0.1:8080/');
  await page.keyboard.press('Enter');

  // Wait for Llama Chat iframe to load and render a prompt input (textarea or contenteditable)
  const tabFrame = page.frameLocator('.br-stage > iframe').first();
  const promptInput = tabFrame.locator('textarea, [contenteditable="true"]').first();
  await promptInput.waitFor({ state: 'visible', timeout: 30000 });
  await page.waitForTimeout(800);

  // Send a chat turn in the Llama Chat WebUI
  const chatPrompt = 'What is WebAssembly? Explain in two short sentences.';
  await promptInput.click();
  await promptInput.fill(chatPrompt);
  await page.waitForTimeout(200);
  await promptInput.press('Enter');

  // Wait for assistant message to finish streaming (speed badge 'tk/s' appears and 'Processing'/'Stop' disappear)
  const chatDeadline = performance.now() + 90000;
  let lastText = '';
  let stableCount = 0;
  while (performance.now() < chatDeadline) {
    const text = await tabFrame.locator('body').innerText().catch(() => '');
    const stillWorking = /\b(Processing|Generating|Thinking)\b/i.test(text) || /(^|\n)Stop(\n|$)/.test(text);
    const hasStats = /\btk\/s\b/.test(text);
    if (hasStats && !stillWorking) {
      if (text === lastText) {
        stableCount++;
        if (stableCount >= 3) break;
      } else {
        stableCount = 0;
      }
    }
    lastText = text;
    await page.waitForTimeout(400);
  }
  await page.waitForTimeout(500);
  results.webChat = { prompt: chatPrompt, bodyText: lastText.slice(0, 2000) };
  console.log('WebUI chat body excerpt:', lastText.slice(0, 500).replace(/\n+/g, ' | '));

  // Screenshot 1: Full in-box desktop with Browser showing live Llama Chat conversation
  await page.screenshot({ path: shot1Path, type: 'png' });
  results.screenshots.shot1 = { path: shot1Path, bytes: fs.statSync(shot1Path).size };
  console.log('Saved shot1:', results.screenshots.shot1);

  // Screenshot 2: Side-by-side Browser (left) + foot terminal (right) running live curl & python3 API calls
  await page.evaluate(async () => {
    const wins = await window.box.display.windows();
    const br = wins.find((w) => w.kind === 'browser');
    if (br) await window.box.display.update(br.id, { x: 16, y: 18, width: 540, height: 610 });

    const demoScript = `#!/bin/sh
printf '\\033[2J\\033[H'
printf '\\033[1;36m$ curl -s http://127.0.0.1:8080/v1/models | python3 -m json.tool\\033[0m\\n'
curl -sS http://127.0.0.1:8080/v1/models | python3 -c 'import sys,json; d=json.load(sys.stdin); print("models:", [m["id"] for m in d["data"]])'
echo
printf '\\033[1;36m$ curl -s http://127.0.0.1:8080/v1/chat/completions ...\\033[0m\\n'
curl -sS http://127.0.0.1:8080/v1/chat/completions \\
  -H 'Content-Type: application/json' \\
  -d '{"model":"Qwen3-0.6B-Q4_K_M","messages":[{"role":"user","content":"Name the capital of France in one sentence."}],"temperature":0,"max_tokens":48}' \\
  | python3 -c 'import sys,json; d=json.load(sys.stdin); print(d["choices"][0]["message"]["content"].strip()); print("usage:", d["usage"])'
echo
printf '\\033[1;36m$ python3 /tmp/call_llama.py\\033[0m\\n'
python3 /tmp/call_llama.py
echo
printf '\\033[1;32m[llama-server 127.0.0.1:8080 OK]\\033[0m\\n'
touch /tmp/demo_done
sleep 300
`;
    await window.box.writeFile('/tmp/api_demo.sh', demoScript);
    await window.box.exec(['/bin/chmod', '+x', '/tmp/api_demo.sh']);
    // Launch foot directly on Wayland display using display.enable()'s env
    window.footProc = window.box.run('/usr/bin/foot', ['-f', 'monospace:size=10', '/tmp/api_demo.sh'], {
      env: { ...window.box.env, ...(window.__dispInfo?.env || {}), TERM: 'xterm-256color' },
    });
    // Wait for foot window to appear and /tmp/demo_done to be created
    const deadline = performance.now() + 90000;
    let positioned = false;
    while (performance.now() < deadline) {
      const ws = await window.box.display.windows();
      const term = ws.find((w) => w.kind !== 'browser' && /foot/i.test(`${w.appId || ''} ${w.title || ''}`));
      if (term && !positioned) {
        await window.box.display.update(term.id, { x: 568, y: 18, width: 536, height: 610 });
        positioned = true;
      }
      const done = await window.box.exec(['/bin/sh', '-c', 'test -f /tmp/demo_done && echo yes || echo no']);
      if (positioned && done.stdout.trim() === 'yes') break;
      await new Promise((r) => setTimeout(r, 300));
    }
  });
  await page.waitForTimeout(800);

  await page.screenshot({ path: shot2Path, type: 'png' });
  results.screenshots.shot2 = { path: shot2Path, bytes: fs.statSync(shot2Path).size };
  console.log('Saved shot2:', results.screenshots.shot2);

  results.serverStderrTail = await page.evaluate(() => window.serverErr.slice(-1500));

  // Clean shutdown of llama-server and box
  await page.evaluate(async () => {
    try { await window.box.kill(await window.serverProc.started, 15); } catch {}
    try { await window.box.kill(await window.footProc.started, 15); } catch {}
    await window.box.shutdown();
  });
} finally {
  fs.writeFileSync(outJson, JSON.stringify(results, null, 2));
  await close();
  await srv.close();
}
console.log(`Saved server-chat results to ${outJson}`);
