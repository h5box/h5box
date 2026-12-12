// llama.cpp in the browser (tools/toolchain/build-llama.sh, docs/llama.md): with -ngl 99 it asks for the GPU, and
// ggml-webgpu needs shader-f16, which headless browsers do not have: llama.wasm must fall back to the CPU by itself and
// still answer. On an image of the step's own (busybox and llama) and the llama fixture's tiny model. Chromium: a
// browser of the step's own with SwiftShader's switches (docs/webgpu.md), whose adapter has no shader-f16, so the
// fallback is ggml-webgpu's own (it says so); Firefox and WebKit: the run's browser, whose workers have no adapter here.
// Each case is checked against what the browser has: an adapter with shader-f16 must give a WebGPU device instead.
// Generation itself (llama-cli, llama-server) is tested under Node: tests/integration/llama.test.ts.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fixtureDir } from '../../../tools/nodejs/fetch-fixtures.mjs';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';

/** Chromium's switches for a WebGPU adapter without a GPU: the step's own browser only (as 99-display-webgpu.mjs). */
const WEBGPU_SWITCHES = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader'];

/** In the page: what a worker's WebGPU gives ('none', 'no-f16' or 'f16'), then a box from the step's image with the model. */
async function setup([image, model]) {
  const gpu = await new Promise((resolve) => {
    const src = `(async () => {
      const a = self.navigator.gpu && (await self.navigator.gpu.requestAdapter().catch(() => null));
      postMessage(!a ? 'none' : a.features.has('shader-f16') ? 'f16' : 'no-f16');
    })()`;
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    w.onmessage = (e) => resolve(e.data);
    w.onerror = () => resolve('none');
  });
  const { boot } = await import('/dist/h5box.js');
  window.box = await boot({ rootfs: `/${image}` });
  await window.box.writeFile('/root/stories260K.gguf', Uint8Array.from(atob(model), (c) => c.charCodeAt(0)));
  const dec = new TextDecoder();
  window.sh = async (script) => {
    let out = '';
    const code = await window.box.run('/bin/busybox', ['sh', '-c', script], {
      onStdout: (d) => (out += dec.decode(d)),
      onStderr: (d) => (out += dec.decode(d)),
    });
    return { code, out };
  };
  return gpu;
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  const missing = ['llama.wasm', 'busybox.wasm'].filter((f) => !fs.existsSync(path.join(apps, f)));
  const fixture = fixtureDir('llama');
  if (missing.length || !fixture) {
    skip('llama.cpp falls back to the CPU', missing.length ? `demo/apps has no ${missing.join(', ')}` : 'no llama fixture (node tools/nodejs/fetch-fixtures.mjs llama)');
    return;
  }
  const model = fs.readFileSync(path.join(fixture, 'dist/stories260K.gguf')).toString('base64');
  const { image, cleanup } = await linkCachedImage(root, 'llama', { appsDir: apps, programs: ['busybox', 'llama'] });
  const pages = await serveEmbedders(root);
  const own = browserName === 'chromium' ? await createRequire(import.meta.url)('playwright').chromium.launch({ args: WEBGPU_SWITCHES }) : null;
  const context = await (own ?? page.context().browser()).newContext();
  try {
    const p = await context.newPage();
    await p.goto(pages.pageAt());
    const gpu = await p.evaluate(setup, [image, model]);
    await step(`llama.cpp asked for the GPU (-ngl 99) where WebGPU gives ${{ none: 'no adapter', 'no-f16': 'an adapter without shader-f16', f16: 'shader-f16' }[gpu]} (${browserName}${own ? ', SwiftShader' : ''}): ${gpu === 'f16' ? 'a WebGPU device' : 'the CPU'}, and an answer`, async () => {
      const devices = await p.evaluate(() => window.sh('llama-bench --list-devices 2>&1'));
      assert.equal(devices.code, 0, devices.out);
      // The devices come after this line; the lines before it may say why WebGPU is not there.
      const list = devices.out.split('Available devices:\n')[1];
      assert.ok(list, devices.out);
      assert.equal(/WebGPU/.test(list), gpu === 'f16', devices.out);
      if (gpu === 'no-f16') assert.match(devices.out, /ggml_webgpu: adapter lacks required 'shader-f16' feature; falling back to CPU/);
      const t0 = performance.now();
      const cli = await p.evaluate(() =>
        window.sh("llama-cli -m /root/stories260K.gguf --chat-template chatml -c 256 -t 2 -tb 2 --no-warmup -ngl 99 --simple-io -st -p 'Once upon a time' -n 8 --temp 0 </dev/null"),
      );
      assert.equal(cli.code, 0, cli.out);
      // llama-cli's own log level leaves out ggml's warnings; it says itself that it found no GPU.
      assert.equal(/warning: no usable GPU found/.test(cli.out), gpu !== 'f16', cli.out);
      const answer = /^> Once upon a time\n([^]*?)\n\[ Prompt: [\d.]+ t\/s \| Generation: [\d.]+ t\/s \]/m.exec(cli.out);
      assert.match(answer?.[1] ?? '', /[a-z]{2,}/i, `no text from the model:\n${cli.out}`);
      console.log(`  llama-cli: ${Math.round(performance.now() - t0)} ms, devices: ${devices.out.trim().split('\n').slice(-1)[0]}`);
    });
    await p.evaluate(() => window.box.shutdown());
  } finally {
    await context.close();
    await own?.close();
    await pages.close();
    cleanup();
  }
}
