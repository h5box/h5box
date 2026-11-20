// box.stopPortal() in the browser (src/api/h5box.ts, docs/architecture.md:
// 按端口停服务): a box on the page and one in a frame (boot({ frame })), each
// with its portals enabled, start a server through two shells; onPortal names
// the server's process, stopPortal() ends the chain by the port, the portal
// closes once and none of its processes is left. Pages and frame of their own
// (../embedders.mjs), in a browser context of its own; the boxes are shut down
// at the end.

import { serveEmbedders } from '../embedders.mjs';

const PORT = 8098;

/** In the embedding page: boots a box, serves on `port` through `sh -c` under the exec's shell, and stops it by the port. */
const STOP = async ([options, portals, port]) => {
  const { boot } = await import('/dist/h5box.js');
  const box = await boot(options);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const opened = [];
    const closed = [];
    box.onPortal((p) => opened.push(p));
    box.onPortalClosed((p) => closed.push(p));
    await box.enablePortals(portals);
    const run = box.exec(`sh -c "/bin/toolbox httpd -p ${port} /srv/www; echo stopped"`);
    for (const deadline = performance.now() + 20_000; !opened.some((p) => p.port === port) && performance.now() < deadline; ) await sleep(25);
    const portal = opened.find((p) => p.port === port);
    if (!portal) return { error: `no portal on port ${port} within 20 s` };
    const served = new TextDecoder().decode((await box.fetch(port, { path: '/' })).body);
    const procs = (await box.processes()).filter((p) => p.state !== 'zombie');
    const chain = procs.filter((p) => p.argv.join(' ').includes(String(port))).map((p) => p.pid);
    const ended = await box.stopPortal(port);
    const { signal } = await run;
    await sleep(200);
    const left = (await box.processes()).filter((p) => p.state !== 'zombie' && chain.includes(p.pid)).map((p) => p.pid);
    return {
      url: portal.url,
      listener: procs.find((p) => p.pid === portal.pid)?.argv.join(' '),
      served: /<title>Served from a box<\/title>/.test(served),
      chain: chain.sort((a, b) => a - b),
      ended,
      signal,
      closed,
      left,
      again: await box.stopPortal(port),
    };
  } finally {
    await box.shutdown();
  }
};

export default async function ({ page, step, assert, root }) {
  const pages = await serveEmbedders(root);
  const frameOrigin = `http://localhost:${pages.port}`;
  const context = await page.context().browser().newContext();
  const errors = [];
  try {
    const p = await context.newPage();
    p.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
    p.on('pageerror', (err) => errors.push(String(err)));
    await p.goto(pages.pageAt());

    await step('stop portal: a server stops by its port, its processes and its portal gone (on the page and in a frame)', async () => {
      const modes = [
        ['page', { rootfs: '/demo/rootfs.h5img' }, { serviceWorkerUrl: '/dist/portal.sw.js' }, new URL(pages.pageAt()).origin],
        ['frame', { frame: `${frameOrigin}/dist/frame.html`, rootfs: `${frameOrigin}/demo/rootfs.h5img` }, {}, frameOrigin],
      ];
      for (const [mode, options, portals, origin] of modes) {
        const t0 = performance.now();
        const r = await p.evaluate(STOP, [options, portals, PORT]);
        console.log(`  ${mode}: ${JSON.stringify(r)} in ${Math.round(performance.now() - t0)} ms`);
        assert.equal(r.error, undefined, `${mode}: ${r.error}`);
        assert.ok(r.url.startsWith(`${origin}/__portal__/`) && r.url.endsWith(`/${PORT}/`), `${mode}: ${r.url}`);
        assert.equal(r.listener, `/bin/toolbox httpd -p ${PORT} /srv/www`, mode);
        assert.equal(r.served, true, mode);
        // The exec's shell, the `sh -c` it ran (unless it ran the command in its place) and the server.
        assert.ok(r.chain.length >= 2, `${mode}: ${r.chain}`);
        assert.deepEqual([r.ended, r.signal, r.closed, r.left, r.again], [r.chain, 'SIGTERM', [PORT], [], []], mode);
      }
      assert.deepEqual(errors, []);
    });
  } finally {
    await context.close();
    await pages.close();
  }
}
