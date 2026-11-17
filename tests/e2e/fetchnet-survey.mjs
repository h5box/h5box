#!/usr/bin/env node
// What works with no server deployed at all (docs/fetch-network.md, "不部署任何
// 服务器时能做什么"): real sites, a real Chromium, the fetch network as the
// demo boots it. Needs the internet (through HTTPS_PROXY when that is set);
// run by hand, not by the test runner:
//
//   node scripts/build.mjs && node tests/e2e/fetchnet-survey.mjs [--only REGEX] [--no-probes] [--no-box] [--proxy TEMPLATE]
//
// --proxy gives the box's fetch network a CORS proxy (tools/cors-proxy.mjs), as the demo's &proxy= does.
//
// 1. The browser's answer: a page on http://127.0.0.1 fetch()es each endpoint
//    as the fetch network would (CORS, no credentials). For each refusal, curl
//    replays the CORS checks (the preflight, then every hop) and says which failed.
// 2. In the box: the demo page, commands agents run (npm, pip, git, curl,
//    Python, Node), and an API key the page adds for the box (`inject`).
// Keys are placeholders: an API that answers 401 to the box passed CORS, and
// would answer a real key the same way.

import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../scripts/serve.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const at = args.indexOf('--only');
const only = new RegExp(at >= 0 ? args[at + 1] : '.');
const corsProxy = args.includes('--proxy') ? args[args.indexOf('--proxy') + 1] : null;
const KEY = 'sk-placeholder-not-a-key';
const json = { 'Content-Type': 'application/json' };
const chat = (model) => JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'hi' }] });
const bearer = { ...json, Authorization: `Bearer ${KEY}` };

/** [group, name, url, init] */
const PROBES = [
  ['packages', 'npm packument', 'https://registry.npmjs.org/is-number', { headers: { Accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*' } }],
  ['packages', 'npm scoped packument', 'https://registry.npmjs.org/@types%2fms'],
  ['packages', 'npm tarball', 'https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz'],
  ['packages', 'PyPI simple (JSON)', 'https://pypi.org/simple/six/', { headers: { Accept: 'application/vnd.pypi.simple.v1+json' } }],
  ['packages', 'PyPI wheel (files.pythonhosted.org)', 'https://files.pythonhosted.org/packages/b7/ce/149a00dd41f10bc29e5921b496af8b574d8413afcd5e30dfa0ed46c2cc5e/six-1.17.0-py2.py3-none-any.whl'],
  ['packages', 'Go module proxy', 'https://proxy.golang.org/golang.org/x/text/@v/list'],
  ['packages', 'crates.io sparse index', 'https://index.crates.io/se/rd/serde'],
  ['downloads', 'GitHub release asset (github.com → release-assets)', 'https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_checksums.txt'],
  ['downloads', 'release-assets.githubusercontent.com (direct)', null],
  ['downloads', 'raw.githubusercontent.com', 'https://raw.githubusercontent.com/octocat/Hello-World/master/README'],
  ['downloads', 'github.com archive (→ codeload)', 'https://github.com/octocat/Hello-World/archive/refs/heads/master.tar.gz'],
  ['downloads', 'codeload.github.com (direct)', 'https://codeload.github.com/octocat/Hello-World/tar.gz/refs/heads/master'],
  ['downloads', 'GitLab archive', 'https://gitlab.com/gitlab-org/gitlab-test/-/archive/master/gitlab-test-master.tar.gz', { read: 'first' }],
  ['downloads', 'Hugging Face API', 'https://huggingface.co/api/models/openai-community/gpt2'],
  ['downloads', 'Hugging Face small file', 'https://huggingface.co/openai-community/gpt2/resolve/main/config.json'],
  ['downloads', 'Hugging Face large file (→ xet/CDN)', 'https://huggingface.co/openai-community/gpt2/resolve/main/model.safetensors', { method: 'HEAD' }],
  ['downloads', 'jsDelivr (npm)', 'https://cdn.jsdelivr.net/npm/is-number@7.0.0/package.json'],
  ['downloads', 'jsDelivr (GitHub)', 'https://cdn.jsdelivr.net/gh/octocat/Hello-World@master/README'],
  ['downloads', 'unpkg (exact)', 'https://unpkg.com/is-number@7.0.0/package.json'],
  ['downloads', 'unpkg (→ latest)', 'https://unpkg.com/is-number/package.json'],
  ['downloads', 'SSE (Wikimedia EventStreams)', 'https://stream.wikimedia.org/v2/stream/recentchange', { read: 'first' }],
  ...[
    ['GitHub', 'https://github.com/octocat/Hello-World.git'],
    ['GitLab', 'https://gitlab.com/gitlab-org/gitlab-test.git'],
    ['Gitee', 'https://gitee.com/y_project/RuoYi.git'],
    ['Bitbucket', 'https://bitbucket.org/atlassian/aui.git'],
  ].flatMap(([host, repo]) => [
    ['git', `${host} info/refs (upload-pack)`, `${repo}/info/refs?service=git-upload-pack`, { read: 'first' }],
    ['git', `${host} info/refs, protocol v2 (preflight)`, `${repo}/info/refs?service=git-upload-pack`, { headers: { 'Git-Protocol': 'version=2' }, read: 'first' }],
    ['git', `${host} git-upload-pack POST (preflight)`, `${repo}/git-upload-pack`, { method: 'POST', headers: { 'Content-Type': 'application/x-git-upload-pack-request' }, body: '0000' }],
    ['git', `${host} info/refs (receive-pack)`, `${repo}/info/refs?service=git-receive-pack`],
  ]),
  ['git API', 'GitHub REST, no token', 'https://api.github.com/rate_limit'],
  ['git API', 'GitHub REST, token (preflight)', 'https://api.github.com/rate_limit', { headers: { Authorization: `Bearer ${KEY}` } }],
  ['git API', 'GitHub REST, write (preflight)', 'https://api.github.com/repos/octocat/Hello-World/git/blobs', { method: 'POST', headers: bearer, body: '{"content":"x"}' }],
  ['git API', 'GitLab REST, no token', 'https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab-test'],
  ['git API', 'GitLab REST, token (preflight)', 'https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab-test', { headers: { 'PRIVATE-TOKEN': KEY } }],
  ['git API', 'Gitee REST, no token', 'https://gitee.com/api/v5/repos/y_project/RuoYi'],
  ['git API', 'Gitee REST, token (preflight)', 'https://gitee.com/api/v5/repos/y_project/RuoYi', { headers: { Authorization: `token ${KEY}` } }],
  ['git API', 'GitLab REST archive', 'https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab-test/repository/archive.tar.gz?sha=master', { read: 'first' }],
  ['git API', 'GitLab REST commit with actions (preflight)', 'https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab-test/repository/commits', { method: 'POST', headers: { ...json, 'PRIVATE-TOKEN': KEY }, body: '{"branch":"x","commit_message":"x","actions":[]}' }],
  ['git API', 'Gitee REST tree', 'https://gitee.com/api/v5/repos/y_project/RuoYi/git/trees/master?recursive=1', { read: 'first' }],
  ['git API', 'Gitee raw file', 'https://gitee.com/y_project/RuoYi/raw/master/README.md'],
  ['git API', 'Gitee REST zipball', 'https://gitee.com/api/v5/repos/y_project/RuoYi/zipball?ref=master', { read: 'first' }],
  ['git API', 'Bitbucket archive', 'https://bitbucket.org/atlassian/aui/get/master.tar.gz', { read: 'first' }],
  ['git API', 'Bitbucket REST source (raw file)', 'https://api.bitbucket.org/2.0/repositories/atlassian/aui/src/master/README.md'],
  ['git API', 'GitHub REST tarball (→ codeload)', 'https://api.github.com/repos/octocat/Hello-World/tarball/master', { read: 'first' }],
  ['git API', 'Bitbucket REST, no token', 'https://api.bitbucket.org/2.0/repositories/atlassian/aui'],
  ['git API', 'Bitbucket REST, token (preflight)', 'https://api.bitbucket.org/2.0/repositories/atlassian/aui', { headers: { Authorization: `Bearer ${KEY}` } }],
  ['LLM', 'OpenAI', 'https://api.openai.com/v1/chat/completions', { method: 'POST', headers: bearer, body: chat('gpt-4o-mini') }],
  ['LLM', 'OpenAI, list models', 'https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${KEY}` } }],
  ['LLM', 'Anthropic', 'https://api.anthropic.com/v1/messages', { method: 'POST', headers: { ...json, 'x-api-key': KEY, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: 'claude-x', max_tokens: 8, stream: true, messages: [{ role: 'user', content: 'hi' }] }) }],
  ['LLM', 'Anthropic, direct-browser header', 'https://api.anthropic.com/v1/messages', { method: 'POST', headers: { ...json, 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' }, body: JSON.stringify({ model: 'claude-x', max_tokens: 8, stream: true, messages: [{ role: 'user', content: 'hi' }] }) }],
  ['LLM', 'Google Gemini', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse', { method: 'POST', headers: { ...json, 'x-goog-api-key': KEY }, body: '{"contents":[{"parts":[{"text":"hi"}]}]}' }],
  ['LLM', 'OpenRouter', 'https://openrouter.ai/api/v1/chat/completions', { method: 'POST', headers: bearer, body: chat('openai/gpt-4o-mini') }],
  ['LLM', 'DeepSeek', 'https://api.deepseek.com/chat/completions', { method: 'POST', headers: bearer, body: chat('deepseek-chat') }],
  ['LLM', 'Mistral', 'https://api.mistral.ai/v1/chat/completions', { method: 'POST', headers: bearer, body: chat('mistral-small-latest') }],
  ['LLM', 'Groq', 'https://api.groq.com/openai/v1/chat/completions', { method: 'POST', headers: bearer, body: chat('llama-3.1-8b-instant') }],
  ['LLM', 'Qwen (DashScope, OpenAI-compatible)', 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', { method: 'POST', headers: bearer, body: chat('qwen-turbo') }],
  ['LLM', 'Moonshot (Kimi)', 'https://api.moonshot.cn/v1/chat/completions', { method: 'POST', headers: bearer, body: chat('moonshot-v1-8k') }],
  ['LLM', 'Zhipu (GLM)', 'https://open.bigmodel.cn/api/paas/v4/chat/completions', { method: 'POST', headers: bearer, body: chat('glm-4-flash') }],
].filter(([g, n]) => !args.includes('--no-probes') && only.test(`${g} ${n}`));

// --- why a request is refused: the CORS checks, replayed with curl -----------------------------------
const SAFE = new Set(['accept', 'accept-language', 'content-language']);
const SIMPLE_TYPES = ['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain'];
const unsafeNames = (headers) =>
  Object.entries(headers ?? {})
    .filter(([n, v]) => !SAFE.has(n.toLowerCase()) && !(n.toLowerCase() === 'content-type' && SIMPLE_TYPES.includes(v.split(';')[0].trim())))
    .map(([n]) => n.toLowerCase())
    .sort();

function curl(method, url, headers, origin) {
  const argv = ['-sS', '-m', '20', '-o', '/dev/null', '-D', '-', '-X', method, '-H', `Origin: ${origin}`];
  for (const [n, v] of Object.entries(headers)) argv.push('-H', `${n}: ${v}`);
  if (method === 'HEAD') argv.splice(argv.indexOf('-X'), 2, '-I');
  let out = '';
  try {
    out = execFileSync('curl', [...argv, url], { encoding: 'latin1', maxBuffer: 1 << 20 });
  } catch (err) {
    out = String(err.stdout ?? '');
  }
  // The last response (a proxy's "Connection Established" comes first).
  const blocks = out.split(/\r?\n\r?\n/).filter((b) => /^HTTP\//.test(b) && !/^HTTP\/1\.1 200 Connection established/i.test(b));
  const block = blocks.at(-1) ?? '';
  const h = new Map();
  for (const line of block.split(/\r?\n/).slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) h.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
  }
  return { status: Number(block.split(' ')[1] ?? 0), h };
}

function why(url, init, origin) {
  const method = init?.method ?? 'GET';
  const names = unsafeNames(init?.headers);
  const allows = (r) => r.h.get('access-control-allow-origin') === '*' || r.h.get('access-control-allow-origin') === origin;
  if (names.length || !['GET', 'HEAD', 'POST'].includes(method)) {
    const pre = curl('OPTIONS', url, { 'Access-Control-Request-Method': method, ...(names.length ? { 'Access-Control-Request-Headers': names.join(',') } : {}) }, origin);
    const allowed = (pre.h.get('access-control-allow-headers') ?? '').toLowerCase().split(',').map((s) => s.trim());
    const missing = names.filter((n) => !allowed.includes(n) && !(allowed.includes('*') && n !== 'authorization'));
    if (!(pre.status >= 200 && pre.status < 300) || !allows(pre) || missing.length) {
      return `preflight: ${pre.status}${allows(pre) ? '' : ', no Allow-Origin'}${missing.length ? `, headers not allowed: ${missing.join(' ')}` : ''}`;
    }
  }
  let hop = url;
  let m = method;
  for (let i = 0; i < 8; i++) {
    const r = curl(m, hop, init?.headers ?? {}, origin);
    if (!allows(r)) return `${new URL(hop).host}: ${r.status || 'no answer'}, no Allow-Origin${r.h.has('x-github-request-id') || !new URL(hop).host.endsWith('github.com') ? '' : ' (the egress proxy answered)'}`;
    if (![301, 302, 303, 307, 308].includes(r.status)) return `curl sees it allowed (${r.status}): ask the browser`;
    hop = new URL(r.h.get('location'), hop).href;
    if (r.status === 303 || (m === 'POST' && r.status <= 302)) m = 'GET';
  }
  return 'too many redirects';
}

// --- the browser ----------------------------------------------------------------------------------------
const pw = createRequire(import.meta.url)('playwright');
const server = createServer(path.join(root, 'demo'));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
const origin = new URL(url).origin;
const proxy = process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1,localhost' } : undefined;
const browser = await pw.chromium.launch({ proxy });
console.log(`chromium ${browser.version()}, page ${origin}${proxy ? ', through HTTPS_PROXY' : ''}\n`);
const page = await browser.newPage();
await page.goto(url);

const probe = (u, init) =>
  page.evaluate(
    async ([u, init]) => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 20000);
      const t0 = performance.now();
      try {
        const r = await fetch(u, { method: init.method, headers: init.headers, body: init.body, signal: ac.signal, credentials: 'omit' });
        let bytes = 0;
        if (init.read === 'first') {
          const { value } = await r.body.getReader().read();
          bytes = value?.byteLength ?? 0;
          ac.abort();
        } else bytes = (await r.arrayBuffer()).byteLength;
        const via = r.redirected ? ` → ${new URL(r.url).host}` : '';
        return { ok: true, text: `${r.status}${via}, ${bytes} B${init.read === 'first' ? ' (first chunk)' : ''}, ${Math.round(performance.now() - t0)} ms` };
      } catch (err) {
        return { ok: false, text: String(err) };
      } finally {
        clearTimeout(timer);
      }
    },
    [u, init ?? {}],
  );

const rows = [];
let releaseAsset = null;
for (const [group, name, u, init] of PROBES) {
  const target = u ?? releaseAsset;
  if (!target) continue;
  const r = await probe(target, init);
  const reason = r.ok ? '' : why(target, init, origin);
  if (name.startsWith('GitHub release asset')) {
    const loc = curl('GET', target, {}, origin).h.get('location');
    if (loc) releaseAsset = loc;
  }
  rows.push([group, name, r.ok ? `yes: ${r.text}` : 'no', reason]);
  console.log(`${r.ok ? 'yes' : 'no '}  ${group.padEnd(9)} ${name.padEnd(52)} ${r.ok ? r.text : reason}`);
}

// --- in the box ----------------------------------------------------------------------------------------
const BOX = [
  ['npm install (registry.npmjs.org, a scoped package)', 'cd /root && rm -rf s && mkdir s && cd s && npm init -y >/dev/null && npm install --no-audit --no-fund is-number @types/ms 2>&1 | tail -2 && ls node_modules node_modules/@types | tr "\\n" " "'],
  ['pip install (pypi.org, files.pythonhosted.org)', 'python3 -m pip install --no-cache-dir --target /tmp/pip six 2>&1 | tail -1'],
  ['curl raw.githubusercontent.com', 'curl -fsS https://raw.githubusercontent.com/octocat/Hello-World/master/README'],
  ['curl a GitHub release asset', 'curl -fsSL -o /tmp/sums https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_checksums.txt; echo "exit=$?"; curl -sS -i https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_checksums.txt | grep -i x-h5box'],
  ['git clone from GitHub', 'rm -rf /tmp/hw; git clone --depth 1 https://github.com/octocat/Hello-World /tmp/hw 2>&1 | tail -2'],
  ['git clone from Gitee', 'rm -rf /tmp/ry; timeout 60 git clone --depth 1 https://gitee.com/y_project/RuoYi /tmp/ry 2>&1 | tail -2'],
  ['git clone from GitLab', 'rm -rf /tmp/gt; timeout 60 git clone --depth 1 https://gitlab.com/gitlab-org/gitlab-test /tmp/gt 2>&1 | tail -2; git -C /tmp/gt log --oneline -1'],
  ['codeload tarball', 'curl -fsSL https://codeload.github.com/octocat/Hello-World/tar.gz/refs/heads/master | tar tzf - 2>&1 | head -3'],
  ['Hugging Face file', 'curl -fsSL https://huggingface.co/openai-community/gpt2/resolve/main/config.json | head -c 60; echo'],
  ['SSE with curl -N', 'curl -sS -N --max-time 6 https://stream.wikimedia.org/v2/stream/recentchange 2>/dev/null | head -c 200 | head -3'],
  ['Python urllib, jsDelivr', 'python3 -c "import urllib.request,json;print(json.load(urllib.request.urlopen(\'https://cdn.jsdelivr.net/npm/is-number@7.0.0/package.json\'))[\'name\'])"'],
  ['Node fetch, unpkg', 'node -e "fetch(\'https://unpkg.com/is-number@7.0.0/package.json\').then(r=>r.json()).then(j=>console.log(j.name, j.version))"'],
  ['OpenAI from curl, placeholder key', `curl -sS https://api.openai.com/v1/models -H 'Authorization: Bearer ${KEY}' | head -c 160`],
  ['Gemini SSE from curl, placeholder key', `curl -sS -N 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse' -H 'x-goog-api-key: ${KEY}' -H 'Content-Type: application/json' -d '{"contents":[{"parts":[{"text":"hi"}]}]}' | head -c 160`],
  ['Anthropic from Python urllib, placeholder key', `python3 -c "import urllib.request as u
r=u.Request('https://api.anthropic.com/v1/messages',b'{}',{'x-api-key':'${KEY}','anthropic-version':'2023-06-01','anthropic-dangerous-direct-browser-access':'true','content-type':'application/json'})
try: u.urlopen(r)
except Exception as e: print(e, e.read()[:120])"`],
];

if (!args.includes('--no-box')) {
  console.log(`\nin the box (the demo page, fetch network on${corsProxy ? `, CORS proxy ${corsProxy}` : ''}):`);
  await page.goto(`${url}?node=1${corsProxy ? `&proxy=${encodeURIComponent(corsProxy)}` : ''}`);
  await page.waitForSelector('#status[data-state="ready"]', { timeout: 120000 });
  const run = (script) =>
    page.evaluate(async (script) => {
      let out = '';
      const t0 = performance.now();
      const code = await window.h5box.run('/bin/sh', ['-c', script], {
        cwd: '/root',
        onStdout: (d) => (out += new TextDecoder().decode(d)),
        onStderr: (d) => (out += new TextDecoder().decode(d)),
      });
      return { code, out: out.trim(), ms: Math.round(performance.now() - t0) };
    }, script);
  for (const [name, script] of BOX.filter(([n]) => only.test(n))) {
    const r = await run(script);
    rows.push(['box', name, `exit ${r.code}, ${r.ms} ms`, r.out.replace(/\s+/g, ' ').slice(0, 220)]);
    console.log(`exit ${r.code}  ${name.padEnd(52)} ${r.out.replace(/\s+/g, ' ').slice(0, 220)}`);
  }
  // The page adds the key; the box sends none. OpenAI names the key it got (masked).
  const injected = await page.evaluate(async (key) => {
    const box = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, network: { fetch: { inject: { 'api.openai.com': { Authorization: `Bearer ${key}-injected` } } } } });
    let out = '';
    await box.run('/usr/bin/curl', ['-sS', 'https://api.openai.com/v1/models'], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
    await box.shutdown();
    return out;
  }, KEY);
  console.log(`inject  OpenAI, key added by the page                     ${injected.replace(/\s+/g, ' ').slice(0, 220)}`);
}

await browser.close();
server.close();
