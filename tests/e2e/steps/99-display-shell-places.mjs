// The places of the storage the embedder mounted (docs/desktop.md 此电脑与属性), on the desktop, in This PC and at a file
// window's side, in the page and in a frame on another origin: two of one name (volumes at /a/data and /b/data; one
// mounted in another of its name) each shown by its path; DesktopOptions.places names one and leaves another out (its
// folder still opens); options that are not names or false are EINVAL.
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';

const W = 1100;
const H = 720;
const UNREACHABLE = "Playwright's Firefox cannot evaluate in a cross-origin iframe";

/**
 * In the page: boot() with `image`, from the origin the kernel is on (the frame's, in a frame: its URL, or that with the
 * element it is made in); a volume store in memory.
 */
async function setup(image) {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  window.g = {
    boot: (frame) => boot({ rootfs: new URL(`/${image}`, frame?.url ?? frame ?? location.href).href, ...(frame && { frame }) }),
    store() {
      const m = new Map();
      return { list: async () => [...m.keys()], get: async (n) => m.get(n) ?? null, put: async (n, d) => void m.set(n, d), delete: async (ns) => ns.forEach((n) => m.delete(n)) };
    },
  };
}

/** In the document the screen is in: the names on the desktop, in This PC (the first file window), at its side. */
function look() {
  const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild)?.shadowRoot;
  const w = root?.querySelector('.fwin');
  if (!w) return null;
  return {
    desk: [...root.querySelectorAll('.desk .icon')].map((b) => b.querySelector('span').textContent),
    pc: [...w.querySelectorAll('.fv .icon')].map((b) => b.querySelector('span').textContent),
    side: [...w.querySelectorAll('.fw-side button.sub')].map((b) => b.textContent),
  };
}

export default async function ({ page, step: run, skip, assert, root, browserName }) {
  const browser = page.context().browser();
  const { image: IMAGE, cleanup } = await linkCachedImage(root, 'shell-places', { programs: [], fontCache: false });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  /**
   * A desktop (with `places`) over a box with volumes at /a/data, /b/data, /mnt/media and /mnt/media/media, and files
   * at /mnt/work; This PC open. What the screen shows once its places are there.
   */
  const desktop = async (frame, places) => {
    const context = await browser.newContext({ viewport: { width: W, height: H }, locale: 'en-US' });
    const p = await context.newPage();
    p.on('pageerror', (e) => console.log(`    page error: ${e}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    await p.evaluate(
      async ([frame, w, h, places]) => {
        const d = document.createElement('div');
        d.id = 'screen';
        d.style.cssText = `position: fixed; left: 0; top: 0; width: ${w}px; height: ${h}px`;
        document.body.append(d);
        // Where a frame cannot be moved into the screen's element afterwards (no moveBefore(): WebKit 26.6), it is made in it.
        const movable = typeof Element.prototype.moveBefore === 'function';
        const box = (window.box = await window.g.boot(frame && (movable ? frame : { url: frame, parent: d })));
        await box.display.enable();
        for (const [i, at] of ['/a/data', '/b/data', '/mnt/media', '/mnt/media/media'].entries()) await box.mount(at, { type: 'volume', store: window.g.store(), key: `v${i}` });
        await box.mount('/mnt/work', { type: 'files', files: [{ path: 'w.txt', blob: new Blob(['w']) }] });
        await box.display.attach(d, { desktop: { lang: 'en', ...(places && { places }) } });
        await box.display.openFiles('');
      },
      [frame ? frameUrl : null, W, H, places],
    );
    const screen = frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p;
    let s = null;
    for (const end = performance.now() + 15000; performance.now() < end && !(s?.pc.length > 3 && s.desk.length > 2 && s.side.length > 1); await p.waitForTimeout(10)) s = await screen.evaluate(look).catch(() => null);
    return { p, context, s };
  };

  for (const frame of [false, true]) {
    const label = frame ? 'frame' : 'page';
    await run(`places (${label}): two of one name, each shown by its path; the others by their names`, async () => {
      if (frame && browserName === 'firefox') return skip(`places (${label})`, UNREACHABLE);
      const { context, s } = await desktop(frame);
      try {
        const mounts = ['/a/data', '/b/data', '/mnt/media', '/mnt/media/media', 'work'];
        assert.deepEqual(s.desk, ['This PC', 'Recycle Bin', 'Browser', ...mounts], 'the desktop');
        assert.deepEqual(s.pc, ['Home', 'Desktop', 'File system', ...mounts], 'This PC');
        assert.deepEqual(s.side, ['File system', ...mounts], "a file window's side");
      } finally {
        await context.close();
      }
    });

    await run(`places (${label}): the embedder names one and leaves one out (DesktopOptions.places); its folder still opens`, async () => {
      if (frame && browserName === 'firefox') return skip(`places (${label}): named and left out`, UNREACHABLE);
      const { p, context, s } = await desktop(frame, { '/a/data': 'Data', '/mnt/media': false, '/mnt/work': 'Work files' });
      try {
        // /b/data is the only "data" left: by its name again; /mnt/media/media by its own name.
        const mounts = ['Data', 'data', 'media', 'Work files'];
        assert.deepEqual(s.desk, ['This PC', 'Recycle Bin', 'Browser', ...mounts], 'the desktop');
        assert.deepEqual(s.pc, ['Home', 'Desktop', 'File system', ...mounts], 'This PC');
        assert.deepEqual(s.side, ['File system', ...mounts], "a file window's side");
        const id = await p.evaluate(() => window.box.display.openFiles('/mnt/media'));
        assert.equal((await p.evaluate(() => window.box.display.windows())).find((w) => w.id === id).title, 'media', 'left out, yet a folder that opens');
      } finally {
        await context.close();
      }
    });
  }

  await run('places: options that are not names or false are EINVAL', async () => {
    const context = await browser.newContext({ viewport: { width: W, height: H } });
    try {
      const p = await context.newPage();
      await p.goto(pages.pageAt());
      await p.evaluate(setup, IMAGE);
      const codes = await p.evaluate(async () => {
        const box = await window.g.boot();
        await box.display.enable();
        const out = [];
        for (const places of [['/a'], { '/a': true }, { '/a': '' }, { '/a': 7 }, 'x']) {
          const d = document.body.appendChild(document.createElement('div'));
          d.style.cssText = 'width: 400px; height: 300px';
          out.push(await box.display.attach(d, { desktop: { places } }).then(() => 'attached', (e) => e.code));
        }
        return out;
      });
      assert.deepEqual(codes, ['EINVAL', 'EINVAL', 'EINVAL', 'EINVAL', 'EINVAL']);
    } finally {
      await context.close();
    }
  });

  await pages.close();
  await cleanup?.();
}
