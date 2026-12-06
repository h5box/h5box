// The desktop (docs/desktop.md): box.display.attach(el, { desktop }) in an empty embedding page (../embedders.mjs), with
// an image of its own (foot and sdl3-demo with their desktop entries, from the program package apps-dk1 on; a launcher
// that quits at once): the launchers of ~/Desktop (from /etc/skel) drawn with their icons and localized names; a double
// click on foot starts it, a taskbar button with its icon comes for its window, "starting" shows meanwhile; the
// launcher (the task manager first) opens by click and by keyboard and starts sdl3-demo; the desktop's icons by keyboard; a launch that quits
// says so; buttons with roles and names; at devicePixelRatio 2 the icons are drawn at twice the pixels; a launcher whose
// entry is gone (a link of /etc/skel/Desktop's that leads nowhere) is not drawn, a file window lists it, and it is drawn
// again once its entry is back. Without
// desktop, attach() is as before: no desktop.js, the panel as it was. In a frame on another origin the same, the
// desktop in the frame's document (Playwright's Firefox delivers no input into a cross-origin iframe: there the
// embedder's launch() stands in for the double click). Then the numbers: attach() to the desktop drawn, double click to
// foot's window. With H5BOX_DESKTOP_SHOTS=<dir>, the page's screenshots go there (the desktop, the launcher open, foot; the launcher open at devicePixelRatio 2).
import fs from 'node:fs';
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn, pressesReach } from '../frame-focus.mjs';

const PROGRAMS = ['busybox', 'bash', 'foot', 'sdl3-demo'];
const NEEDS = ['foot.wasm', 'foot-data.tar.gz', 'foot.desktop', 'foot.svg', 'foot.png', 'sdl3-demo.desktop', 'busybox.wasm', 'bash.wasm', 'sdl3-demo.wasm'];

/** In the page: boot() with the step's image, a fixed container. */
async function setup(image) {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  window.g = {
    boot: (options = {}) => boot({ rootfs: `/${image}`, ...options }),
    container(w, h) {
      let d = document.getElementById('screen');
      if (!d) {
        d = document.createElement('div');
        d.id = 'screen';
        document.body.append(d);
      }
      d.style.cssText = `position: fixed; left: 0; top: 0; width: ${w}px; height: ${h}px`;
      return d;
    },
  };
}

/**
 * In the document the screen is in (the page's, or the frame's): what the desktop shows. `q` finds in the screen's
 * shadow root.
 */
function look() {
  const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
  const root = host?.shadowRoot;
  if (!root) return null;
  const icons = [...root.querySelectorAll('.desk .icon')].map((b) => {
    const img = b.querySelector('img');
    const r = b.getBoundingClientRect();
    return { name: b.textContent, label: b.getAttribute('aria-current'), tab: b.tabIndex, starting: b.classList.contains('starting'), src: img.src.slice(0, 22), natural: img.naturalWidth, x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const tasks = [...root.querySelectorAll('.panel .tasks button')].map((b) => ({ text: b.textContent, src: b.querySelector('img')?.src.slice(0, 22) ?? null, pressed: b.getAttribute('aria-pressed') }));
  const launcher = root.querySelector('.launcher');
  const lr = launcher?.getBoundingClientRect();
  // The launcher's menu is there while it is open (the desktop's menus are one kind: files/shell.ts).
  const menu = root.querySelector('.f-menu.start');
  const active = root.activeElement;
  return {
    icons,
    tasks,
    desk: root.querySelector('.desk')?.getAttribute('aria-label') ?? null,
    panel: { label: root.querySelector('.panel')?.getAttribute('aria-label'), height: root.querySelector('.panel')?.getBoundingClientRect().height },
    launcher: launcher && { label: launcher.getAttribute('aria-label'), popup: launcher.getAttribute('aria-haspopup'), expanded: launcher.getAttribute('aria-expanded'), x: lr.left + lr.width / 2, y: lr.top + lr.height / 2, size: [lr.width, lr.height], off: ((g) => [g.left + g.width / 2 - lr.left - lr.width / 2, g.top + g.height / 2 - lr.top - lr.height / 2])(launcher.querySelector('svg').getBoundingClientRect()) },
    menu: launcher ? { hidden: !menu, role: menu?.getAttribute('role') ?? null, items: [...(menu?.querySelectorAll('[role="menuitem"]') ?? [])].map((b) => b.textContent) } : null,
    clock: root.querySelector('.clock')?.textContent ?? null,
    // The taskbar's own buttons beside the windows' (the launcher, the failed operations' tray).
    own: [...root.querySelectorAll('.panel > button')].map((b) => b.className),
    launching: [...root.querySelectorAll('.launching')].map((d) => d.textContent),
    toast: root.querySelector('.toast:not([hidden])')?.textContent ?? null,
    focus: active ? `${active.tagName.toLowerCase()}.${active.className}:${active.getAttribute('role') ?? ''}:${active.textContent}` : null,
    frameLabels: [...root.querySelectorAll('.frame button')].map((b) => b.getAttribute('aria-label')),
    // What the file windows list.
    files: [...root.querySelectorAll('.fwin .fv .icon')].map((b) => b.textContent),
    // What markup.desktop's name would make, were it taken as markup: its <b>bold</b> and its <img src=x>, wherever
    // they would be (the shell draws <b> of its own: the tray's mark, a menu's strong entry).
    markup: [...root.querySelectorAll('b, img')].filter((e) => e.textContent === 'bold' || e.getAttribute('src') === 'x').length,
    timings: host.h5boxDesktop ?? null,
    scripts: performance.getEntriesByType('resource').map((e) => e.name.split('/').pop()).filter((n) => /^(desktop|shell|screen)\.js$/.test(n)),
  };
}

/** Watches the screen's shadow root for a "starting" placeholder in the taskbar, from now on (window.seenLaunching). */
function watchLaunching() {
  const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot;
  window.seenLaunching = [];
  new MutationObserver(() => {
    for (const d of root.querySelectorAll('.launching')) if (!window.seenLaunching.includes(d.textContent)) window.seenLaunching.push(d.textContent);
  }).observe(root, { subtree: true, childList: true });
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  const missing = NEEDS.filter((f) => !fs.existsSync(path.join(apps, f)));
  if (missing.length) {
    skip('the desktop', `demo/apps has no ${missing.join(', ')} (the program package apps-dk1 on)`);
    return;
  }
  // A name that is markup (not in the default launcher: NoDisplay): the desktop shows it as text.
  const MARKUP = '<b>bold</b><img src=x onerror=alert(1)>';
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'desktop', {
    appsDir: apps,
    programs: PROGRAMS,
    extraEntries: [
      { path: '/usr/share/applications/quits.desktop', data: '[Desktop Entry]\nType=Application\nName=Quits\nName[zh_CN]=马上退出\nExec=sh -c "echo bad things >&2; exit 3"\n', mode: 0o644 },
      { path: '/usr/share/applications/markup.desktop', data: `[Desktop Entry]\nType=Application\nName=${MARKUP}\nExec=sh -c "echo '<i>err</i>' >&2; exit 4"\nNoDisplay=true\n`, mode: 0o644 },
    ],
  });
  const shots = process.env.H5BOX_DESKTOP_SHOTS;
  const browser = page.context().browser();
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const opened = [];
  const open = async (options) => {
    const context = await browser.newContext(options);
    opened.push(context);
    const p = await context.newPage();
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  /** The document the screen is in: the page, or its frame on another origin. */
  const screenOf = (p, frame) => (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p);
  const state = (p, frame) => screenOf(p, frame).evaluate(look);
  const until = async (p, frame, test, what, ms = 30000) => {
    let s;
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(30)) {
      s = await state(p, frame);
      if (s && test(s)) return s;
    }
    throw new Error(`${what}: ${JSON.stringify(s)}`);
  };
  /** A window of application `app` (not one of `others`, by id), once there is one. */
  const windowOf = async (p, app, what, others = []) => {
    for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(30)) {
      const w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.app === app && !others.includes(x.id));
      if (w) return w;
    }
    throw new Error(`${what}: no window of ${app}`);
  };
  /** boot(), enable(), attach() with `options`: in this page, or in a frame on another origin; when attach() was called. */
  const start = async (p, frame, options, w = 900, h = 600) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    // Every press of the mouse into the frame waits for the frame to have the pointer there (pointerReaches()).
    if (frame && browserName !== 'firefox') pressesReach(p, () => screenOf(p, frame));
    return p.evaluate(
      async ([url, movable, w, h, options, image]) => {
        const container = window.g.container(w, h);
        const frame = url && (movable ? url : { url, parent: container });
        window.box = await window.g.boot(frame ? { frame, rootfs: new URL(`/${image}`, url).href } : {});
        await window.box.display.enable();
        const t0 = performance.timeOrigin + performance.now();
        await window.box.display.attach(container, options);
        return t0;
      },
      [frame ? frameUrl : null, movable, w, h, options, IMAGE],
    );
  };
  const shot = async (p, name) => {
    if (shots) await p.screenshot({ path: path.join(shots, `${browserName}-${name}.png`) });
  };
  const numbers = [];
  /** The page's pixels at `points` (CSS pixels), as R G B. */
  const pixels = async (p, points) =>
    p.evaluate(
      async ([png, pts]) => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: 'image/png' }));
        const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
        g.drawImage(bitmap, 0, 0);
        return pts.map(([x, y]) => Array.from(g.getImageData(x, y, 1, 1).data.slice(0, 3)));
      },
      [(await p.screenshot()).toString('base64'), points],
    );
  const far = (a, b) => a.reduce((d, v, i) => d + Math.abs(v - b[i]), 0) > 60;
  /**
   * The desktop in a frame the browser's automation cannot reach (Playwright's Firefox): drawn as the page shows it (the
   * wallpaper, the first icon (This PC's), the taskbar), and box.display's own calls.
   */
  const unreachable = async (p, label) => {
    // The first icon's picture (This PC's) is 48 x 48 at (31, 16) of the desk (10 px padding, 90 px cells); the taskbar is the bottom 40 px.
    const at = { wallpaper: [300, 120], icon: [55, 40], beside: [200, 40], taskbar: [450, 590] };
    let px;
    for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(100)) {
      const got = await pixels(p, Object.values(at));
      px = Object.fromEntries(Object.keys(at).map((k, i) => [k, got[i]]));
      if (far(px.wallpaper, [0x20, 0x20, 0x20]) && far(px.icon, px.beside) && far(px.taskbar, px.wallpaper)) break;
    }
    assert.ok(far(px.wallpaper, [0x20, 0x20, 0x20]) && far(px.icon, px.beside) && far(px.taskbar, px.wallpaper), `the desktop in the frame: ${JSON.stringify(px)}`);
    const apps = await p.evaluate(() => window.box.display.apps({ lang: 'zh-CN' }));
    assert.deepEqual(apps.filter((a) => a.desktop).map((a) => a.name).sort(), ['SDL3 演示', '终端']);
    await p.evaluate(() => window.box.display.launch('/root/Desktop/foot.desktop'));
    const w = await windowOf(p, 'foot.desktop', '终端 in the frame');
    assert.deepEqual([w.appId, w.title], ['foot', '终端']);
    skip(`desktop (${label}): its DOM, the launcher and the keys`, "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)");
    await p.evaluate((id) => window.box.display.close(id), w.id);
  };

  /** The desktop in `p` (in a frame on another origin: `frame`): icons, double click, taskbar, launcher, keyboard, failure. */
  const desktop = async (p, frame, label) => {
    const t0 = await start(p, frame, { desktop: { lang: 'zh-CN' } });
    // Playwright's Firefox cannot reach into a cross-origin frame at all: there the page's pixels and box.display say it.
    if (!screenOf(p, frame)) return unreachable(p, label);
    // Drawn: the system icons (This PC, Recycle Bin, Browser), the two launchers of /etc/skel/Desktop, with their pictures, by name; nothing selected yet.
    let s = await until(p, frame, (x) => x.icons.length === 5 && x.icons.every((i) => i.natural > 0) && x.timings?.drawn, 'the desktop drawn');
    assert.deepEqual(s.icons.map((i) => i.name), ['此电脑', '回收站', '浏览器', '终端', 'SDL3 演示']);
    assert.deepEqual(s.icons.map((i) => i.src), ['data:image/svg+xml,%3C', 'data:image/svg+xml,%3C', 'data:image/svg+xml,%3C', 'data:image/png;base64,', 'data:image/svg+xml;bas']);
    assert.deepEqual(s.icons.map((i) => i.tab), [0, -1, -1, -1, -1]);
    assert.equal(s.desk, '桌面');
    assert.deepEqual(s.panel.label, '任务栏');
    assert.equal(s.panel.height, 40);
    assert.deepEqual(s.launcher && [s.launcher.label, s.launcher.popup, s.launcher.expanded], ['程序', 'menu', 'false']);
    // Its button is a square (as high as the taskbar within its padding), its picture in the middle of it.
    assert.ok(s.launcher.size[0] === s.launcher.size[1] && s.launcher.size[1] >= 30 && s.launcher.off.every((d) => Math.abs(d) <= 0.5), JSON.stringify(s.launcher));
    assert.match(s.clock, /\d{1,2}:\d{2}/);
    // Nothing pinned beside the launcher (the file windows open from This PC: 99-display-shell-files.mjs).
    assert.deepEqual(s.own, ['launcher', 'f-tray', 'show']);
    assert.ok(s.scripts.includes('desktop.js'), JSON.stringify(s.scripts));
    numbers.push(`${label}: attach() to the desktop drawn ${Math.round(s.timings.drawn - t0)} ms (listed ${Math.round(s.timings.listed - t0)} ms)`);
    await shot(p, `${label}-desktop`);
    // Input into a cross-origin frame: Playwright's Firefox delivers none; the embedder's launch() stands in there.
    const input = !(frame && browserName === 'firefox');
    if (frame) await screenOf(p, frame).evaluate(watchLaunching);
    else await p.evaluate(watchLaunching);
    const t1 = performance.now();
    if (input) await p.mouse.dblclick(s.icons[3].x, s.icons[3].y);
    else await p.evaluate(() => window.box.display.launch('/root/Desktop/foot.desktop'));
    // A launcher on the desktop that is the application's own entry: its window is the application's, titled in the desktop's language.
    const foot = await windowOf(p, 'foot.desktop', '终端 from the desktop');
    assert.equal(foot.title, '终端');
    numbers.push(`${label}: ${input ? 'double click' : 'launch()'} to foot's window ${Math.round(performance.now() - t1)} ms`);
    // Its own picture, once the display gave it (until then the button has the one of applications without an icon).
    const own = (t) => /;bas/.test(t.src ?? '');
    s = await until(p, frame, (x) => x.tasks.length === 1 && own(x.tasks[0]) && x.launching.length === 0, "foot's taskbar button");
    // 20 pixels: no PNG of the size, foot's SVG.
    assert.deepEqual(s.tasks[0], { text: '终端', src: 'data:image/svg+xml;bas', pressed: 'true' });
    assert.deepEqual(s.frameLabels, ['最小化', '最大化', '关闭']);
    assert.deepEqual(await screenOf(p, frame).evaluate(() => window.seenLaunching), ['正在启动 终端…']);
    await shot(p, `${label}-foot`);
    // The launcher: its menu (registered applications, not NoDisplay, by name), by keyboard: Enter starts SDL3 演示.
    if (input) {
      await clickIn(p, s.launcher.x, s.launcher.y);
      s = await until(p, frame, (x) => x.menu && !x.menu.hidden, 'the launcher open');
      // The desktop's own task manager and browser first, and its "connect a serial device" where the browser has Web
      // Serial (docs/serial.md); then the applications by name, as the language sorts them.
      const serial = (await screenOf(p, frame).evaluate(() => 'serial' in navigator)) ? ['连接串口设备…'] : [];
      const order = ['任务管理器', '浏览器', ...serial, ...(await p.evaluate(() => ['终端', 'SDL3 演示', '马上退出'].sort(new Intl.Collator('zh-CN').compare)))];
      assert.deepEqual([s.menu.role, s.menu.items, s.launcher.expanded], ['menu', order, 'true']);
      assert.equal(s.focus, `button.:menuitem:${order[0]}`);
      await shot(p, `${label}-launcher`);
      await p.keyboard.press('Escape');
      s = await until(p, frame, (x) => x.menu.hidden, 'the launcher closed by Escape');
      assert.match(s.focus, /^button\.launcher:/);
      await p.keyboard.press('ArrowUp');
      s = await until(p, frame, (x) => !x.menu.hidden && x.focus === `button.:menuitem:${order.at(-1)}`, 'opened at its last item');
      await p.keyboard.press('Escape');
      await p.keyboard.press('ArrowDown');
      s = await until(p, frame, (x) => !x.menu.hidden && x.focus === `button.:menuitem:${order[0]}`, 'opened at its first item');
      for (let i = 0; i < order.length && !/SDL3 演示$/.test((await state(p, frame)).focus); i++) await p.keyboard.press('ArrowDown');
      await until(p, frame, (x) => /SDL3 演示$/.test(x.focus), 'down to SDL3 演示');
      await p.keyboard.press('Enter');
      const sdl = await windowOf(p, 'sdl3-demo.desktop', 'sdl3-demo from the launcher');
      assert.equal(sdl.appId, 'org.h5box.sdl3-demo');
      s = await until(p, frame, (x) => x.menu.hidden && x.tasks.length === 2 && x.tasks.every(own), 'two taskbar buttons');
      assert.deepEqual(s.tasks.map((t) => t.text), ['终端', 'SDL3 演示']);
      // The desktop by keyboard: from the launcher back (Shift+Tab) past the windows' frames to the selected icon.
      await p.evaluate(() => window.box.display.windows().then((ws) => Promise.all(ws.map((w) => window.box.display.update(w.id, { state: 'minimized' })))));
      await clickIn(p, s.launcher.x, s.launcher.y);
      await p.keyboard.press('Escape');
      for (let i = 0; i < 12 && !/^button\.icon/.test((await state(p, frame)).focus ?? ''); i++) await p.keyboard.press('Shift+Tab');
      s = await state(p, frame);
      assert.match(s.focus, /^button\.icon( selected)?:option:终端$/);
      await p.keyboard.press('ArrowDown');
      s = await until(p, frame, (x) => x.icons[4].label === 'true' && /SDL3 演示$/.test(x.focus), 'the next icon selected');
      assert.deepEqual(s.icons.map((i) => i.tab), [-1, -1, -1, -1, 0]);
      await p.keyboard.press('Enter');
      await windowOf(p, 'sdl3-demo.desktop', 'another sdl3-demo, from the keyboard', [sdl.id]);
    } else skip(`desktop (${label}): the launcher and the keys`, "Playwright's Firefox delivers no input into a cross-origin iframe");
    // A launch that quits before its window: the desktop says so.
    await p.evaluate(() => window.box.display.launch('quits.desktop'));
    s = await until(p, frame, (x) => x.toast, 'the word that it quit');
    assert.equal(s.toast, '马上退出 没有打开窗口就退出了（3）\nbad things');
    for (const w of await p.evaluate(() => window.box.display.windows())) await p.evaluate((id) => window.box.display.close(id), w.id);
  };

  /** Desktop language as default LANG for launch() (double-click, embedder, agent), overrides, box.exec unchanged, and detach reset. */
  const desktopLang = async (p, frame, label) => {
    await start(p, frame, { desktop: { lang: frame ? 'zh-CN' : 'en' } });
    const input = !(frame && browserName === 'firefox') && !!screenOf(p, frame);
    const dblclickIcon = async (name) => {
      const s = await until(p, frame, (x) => x.icons.some((i) => i.name === name), `${label}: icon ${name}`);
      const icon = s.icons.find((i) => i.name === name);
      await p.mouse.dblclick(icon.x, icon.y);
    };
    // On a clean English desktop (no extra launcher or toast): double-click Terminal and verify its title & taskbar button.
    if (!frame && input) {
      const en = await until(p, frame, (x) => x.icons.length === 5 && x.icons.every((i) => i.natural > 0) && x.timings?.drawn, 'English desktop drawn');
      assert.deepEqual(en.icons.map((i) => i.name), ['This PC', 'Recycle Bin', 'Browser', 'SDL3 Demo', 'Terminal']);
      await dblclickIcon('Terminal');
      const term = await windowOf(p, 'foot.desktop', 'Terminal on English desktop');
      assert.equal(term.title, 'Terminal');
      await until(p, frame, (x) => x.tasks.some((t) => t.text === 'Terminal' && /;bas/.test(t.src ?? '')) && x.launching.length === 0, "Terminal's taskbar button");
      if (shots) await p.waitForTimeout(300);
      await shot(p, `${label}-en-foot`);
      await p.evaluate((id) => window.box.display.close(id), term.id);
      await p.evaluate(async () => {
        await window.box.display.detach();
        await window.box.display.attach(window.g.container(900, 600), { desktop: { lang: 'zh-CN' } });
      });
    }
    await p.evaluate(async () => {
      const agent = await import('/dist/agent.js');
      window.kit = new agent.AgentToolkit(window.box, { desktop: true });
      window.runTool = (name, args) => agent.runTool(window.kit, name, args);
      await window.box.writeFile('/usr/share/applications/lang.desktop', '[Desktop Entry]\nType=Application\nName=Lang\nExec=sh -c "echo \\\\$LANG > /tmp/lang.tmp && mv /tmp/lang.tmp /tmp/lang"\n');
      // Seed /root/Desktop first (if not yet) and add Lang there for double-click.
      await window.box.display.apps();
      await window.box.symlink('/usr/share/applications/lang.desktop', '/root/Desktop/lang.desktop');
    });
    // While a desktop watches them, apps() and launch() see new entries only once the registry has read again (it
    // settles first): launching before that is ENOENT.
    const ids = ['lang.desktop', '/root/Desktop/lang.desktop'];
    for (const end = performance.now() + 30000; ; await p.waitForTimeout(30)) {
      const have = await p.evaluate(async (ids) => (await window.box.display.apps()).filter((a) => ids.includes(a.id)).length, ids);
      if (have === ids.length) break;
      if (performance.now() > end) throw new Error(`${label}: the registry has no ${ids.join(', ')} after 30 s`);
    }
    const readLang = async (what) => {
      for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(30)) {
        const text = await p.evaluate(() => window.box.readFile('/tmp/lang', 'utf-8').catch(() => null));
        if (text && text.endsWith('\n')) return text.trim();
      }
      throw new Error(`${label}: timed out waiting for /tmp/lang (${what})`);
    };
    const clearLang = () => p.evaluate(() => window.box.remove('/tmp/lang').catch(() => {}));
    // box.exec() always stays C.UTF-8.
    assert.equal((await p.evaluate(() => window.box.exec('echo "$LANG"'))).stdout, 'C.UTF-8\n');
    // zh-CN: double-click, embedder launch(), and agent desktop_manage launch all see zh_CN.UTF-8.
    if (input) {
      await clearLang();
      await dblclickIcon('Lang');
      assert.equal(await readLang('zh-CN double-click'), 'zh_CN.UTF-8');
    } else skip(`desktop lang (${label}): double-click`, "Playwright's Firefox cannot reach into a cross-origin iframe");
    await clearLang();
    await p.evaluate(() => window.box.display.launch('lang.desktop'));
    assert.equal(await readLang('zh-CN embedder launch'), 'zh_CN.UTF-8');
    await clearLang();
    const agentRes = await p.evaluate(() => window.runTool('desktop_manage', { action: 'launch', app: 'lang.desktop', timeout_ms: 0 }));
    assert.equal(agentRes.isError, false, agentRes.content);
    assert.equal(await readLang('zh-CN agent launch'), 'zh_CN.UTF-8');
    // Re-attach with lang: 'en' -> en_US.UTF-8.
    await p.evaluate(async () => {
      await window.box.display.detach();
      await window.box.display.attach(window.g.container(900, 600), { desktop: { lang: 'en' } });
    });
    assert.equal((await p.evaluate(() => window.box.exec('echo "$LANG"'))).stdout, 'C.UTF-8\n');
    if (input) {
      await clearLang();
      await dblclickIcon('Lang');
      assert.equal(await readLang('en double-click'), 'en_US.UTF-8');
    }
    await clearLang();
    await p.evaluate(() => window.box.display.launch('lang.desktop'));
    assert.equal(await readLang('en embedder launch'), 'en_US.UTF-8');
    // desktop.env overrides desktop.lang on double-click; caller launch() env overrides display lang.
    await p.evaluate(async () => {
      await window.box.display.detach();
      await window.box.display.attach(window.g.container(900, 600), { desktop: { lang: 'zh-CN', env: { LANG: 'C.UTF-8' } } });
    });
    if (input) {
      await clearLang();
      await dblclickIcon('Lang');
      assert.equal(await readLang('desktop.env override'), 'C.UTF-8');
    }
    await clearLang();
    await p.evaluate(() => window.box.display.launch('lang.desktop'));
    assert.equal(await readLang('zh-CN embedder launch with desktop.env'), 'zh_CN.UTF-8');
    await clearLang();
    await p.evaluate(() => window.box.display.launch('lang.desktop', { env: { LANG: 'C.UTF-8' } }));
    assert.equal(await readLang('caller env override'), 'C.UTF-8');
    // After detach(): launch() returns to C.UTF-8.
    await p.evaluate(() => window.box.display.detach());
    await clearLang();
    await p.evaluate(() => window.box.display.launch('lang.desktop'));
    assert.equal(await readLang('after detach'), 'C.UTF-8');
    assert.equal((await p.evaluate(() => window.box.exec('echo "$LANG"'))).stdout, 'C.UTF-8\n');
  };

  try {
    await step('desktop off: attach() as before (no desktop.js, the panel as it was)', async () => {
      const p = await open({ viewport: { width: 1000, height: 700 } });
      await start(p, false, {});
      const s = await until(p, false, (x) => x.panel.label, 'the shell');
      assert.deepEqual([s.desk, s.launcher, s.own, s.menu, s.clock, s.panel.label, s.panel.height], [null, null, [], null, null, 'Windows', 36]);
      assert.deepEqual(s.scripts.sort(), ['screen.js', 'shell.js']);
      await p.evaluate(() => window.box.shutdown());
    });

    await step('desktop: launchers drawn, double click starts foot with a taskbar button; the launcher and the keys; a failed launch', async () => {
      const p = await open({ viewport: { width: 1000, height: 700 } });
      await desktop(p, false, 'page');
      // Options a frame cannot take, and the desktop without the shell: EINVAL.
      const errors = await p.evaluate(async () => {
        const out = [];
        await window.box.display.detach();
        for (const o of [{ desktop: true, shell: false }, { desktop: { style: { color: 'red' } } }, { desktop: { apps: 'foot' } }, { desktop: 3 }]) {
          out.push(await window.box.display.attach(window.g.container(900, 600), o).then(() => 'attached', (e) => e.code));
        }
        return out;
      });
      assert.deepEqual(errors, ['EINVAL', 'EINVAL', 'EINVAL', 'EINVAL']);
      // The embedder's options: the launcher's programs and their order, a word, a taller taskbar (the display leaves it free).
      const options = { desktop: { lang: 'en', apps: ['quits.desktop', 'nothing.desktop', 'markup.desktop', 'foot.desktop'], strings: { launcher: 'Programs' }, style: { '--h5box-taskbar-height': '48px', '--h5box-accent': '#ff8800' } } };
      await p.evaluate((o) => window.box.display.attach(window.g.container(900, 600), o), options);
      let s = await until(p, false, (x) => x.launcher?.label === 'Programs' && x.icons.length === 5, 'the desktop with options');
      assert.deepEqual(s.icons.map((i) => i.name), ['This PC', 'Recycle Bin', 'Browser', 'SDL3 Demo', 'Terminal']);
      assert.equal(s.panel.height, 48);
      await clickIn(p, s.launcher.x, s.launcher.y);
      s = await until(p, false, (x) => x.menu && !x.menu.hidden, 'the launcher open');
      // Listed though NoDisplay (the embedder named it); its name as text, no element of it.
      const serial = (await p.evaluate(() => 'serial' in navigator)) ? ['Connect a serial device…'] : [];
      assert.deepEqual([s.menu.items, s.markup], [['Task Manager', 'Browser', ...serial, 'Quits', MARKUP, 'Terminal'], 0]);
      await p.keyboard.press('Escape');
      // And so in the word that it quit, with its stderr.
      await p.evaluate(() => window.box.display.launch('markup.desktop'));
      s = await until(p, false, (x) => x.toast, 'the word that markup.desktop quit');
      assert.deepEqual([s.toast, s.markup], [`${MARKUP} quit without opening a window (4)\n<i>err</i>`, 0]);
      await p.evaluate(() => window.box.display.launch('foot.desktop'));
      const term = await windowOf(p, 'foot.desktop', 'Terminal');
      assert.equal(term.title, 'Terminal');
      const id = term.id;
      await p.evaluate((id) => window.box.display.update(id, { state: 'maximized' }), id);
      let max;
      for (const end = performance.now() + 20000; !(max = (await p.evaluate(() => window.box.display.windows())).find((x) => x.id === id && x.state === 'maximized')); await p.waitForTimeout(30)) {
        if (performance.now() > end) throw new Error('foot not maximized');
      }
      // Maximized: the output less the taskbar (48) and the title bar (30).
      assert.equal(max.y + max.height <= 600 - 48, true, JSON.stringify(max));
      numbers.push(`page, with options: the taskbar ${s.panel.height} px, a maximized window ${max.height} px high from ${max.y}`);
      await p.evaluate(() => window.box.shutdown());
    });

    await step('desktop: at devicePixelRatio 2 the icons have twice the pixels (SVG, or a PNG of the size)', async () => {
      const p = await open({ viewport: { width: 1000, height: 700 }, deviceScaleFactor: 2 });
      if ((await p.evaluate(() => devicePixelRatio)) !== 2) return skip('desktop at DPR 2', `devicePixelRatio is ${await p.evaluate(() => devicePixelRatio)} in this browser's page`);
      await start(p, false, { desktop: { lang: 'en' } });
      const s = await until(p, false, (x) => x.icons.length === 5 && x.icons.every((i) => i.natural > 0) && x.timings?.drawn, 'the desktop drawn');
      // foot has a 48x48 PNG and an SVG: 96 pixels asked for, the SVG.
      assert.deepEqual(s.icons.map((i) => [i.name, i.src]), [['This PC', 'data:image/svg+xml,%3C'], ['Recycle Bin', 'data:image/svg+xml,%3C'], ['Browser', 'data:image/svg+xml,%3C'], ['SDL3 Demo', 'data:image/svg+xml;bas'], ['Terminal', 'data:image/svg+xml;bas']]);
      assert.deepEqual([s.launcher.label, s.desk], ['Applications', 'Desktop']);
      if (shots && browserName !== 'firefox') {
        await clickIn(p, s.launcher.x, s.launcher.y);
        await until(p, false, (x) => x.menu && !x.menu.hidden, 'the launcher open');
        await shot(p, 'page-dpr2-launcher');
      }
      await p.evaluate(() => window.box.shutdown());
    });

    await step('desktop: a launcher whose entry is gone (a link that leads nowhere) is not drawn, a file window lists it; drawn again with its entry', async () => {
      const p = await open({ viewport: { width: 1000, height: 700 } });
      await start(p, false, { desktop: { lang: 'en' } });
      const names = (x) => x.icons.map((i) => i.name);
      await until(p, false, (x) => names(x).includes('SDL3 Demo'), 'the desktop drawn');
      // Another link that leads nowhere, not named as a launcher: a file on the desktop, as before.
      await p.evaluate(() => window.box.exec('ln -s /nowhere /root/Desktop/elsewhere'));
      await until(p, false, (x) => names(x).includes('elsewhere'), 'the other link drawn');
      // The program's entry goes (as in an image without it); the home's link to it stays, leading nowhere: nothing of it is drawn
      // (the display has the desktop list ~/Desktop again, though no name in it changed).
      await p.evaluate(() => window.box.exec('mv /usr/share/applications/sdl3-demo.desktop /tmp/'));
      const s = await until(p, false, (x) => !names(x).some((n) => /SDL3 Demo|sdl3-demo/.test(n)), 'the launcher gone');
      assert.ok(names(s).includes('elsewhere'), JSON.stringify(names(s)));
      await p.evaluate(() => window.box.display.openFiles('/root/Desktop'));
      await until(p, false, (x) => x.files.some((n) => n.includes('sdl3-demo.desktop')) && x.files.some((n) => n.includes('elsewhere')), 'the link in a file window on ~/Desktop');
      await p.evaluate(() => window.box.exec('mv /tmp/sdl3-demo.desktop /usr/share/applications/'));
      await until(p, false, (x) => names(x).includes('SDL3 Demo'), 'the launcher drawn again');
      await p.evaluate(() => window.box.shutdown());
    });

    await step('desktop in a frame on another origin: the same, in the frame\'s document', async () => {
      const p = await open({ viewport: { width: 1000, height: 700 } });
      await desktop(p, true, 'frame');
      await p.evaluate(() => window.box.shutdown());
    });

    await step('desktop lang: launched programs follow the desktop language (page and frame; double-click, embedder, agent, overrides, detach)', async () => {
      const p = await open({ viewport: { width: 1000, height: 700 } });
      await desktopLang(p, false, 'page');
      await p.evaluate(() => window.box.shutdown());
      const fp = await open({ viewport: { width: 1000, height: 700 } });
      await desktopLang(fp, true, 'frame');
      await fp.evaluate(() => window.box.shutdown());
    });

  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
    cleanupImage();
  }
}
