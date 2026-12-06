// Serial ports in a browser (docs/serial.md): the desktop's "Connect a serial device…", box.serial, a port granted
// before a boot, and a box in a frame on another origin. Web Serial itself is not there to test with (no device, and
// its chooser is the browser's own): the kernel's worker and the pages get the tests' loopback plug as their
// navigator.serial (../serial-fake.mjs), so what runs is the product's own code from the click to /dev/ttyUSB0 and
// back: the entry, serial.page.js, the display's call, serial.js in the kernel's worker, BusyBox's stty, cat and echo.
// tests/integration/serial.test.ts has the driver itself, under Node.
//
// SERIAL_SHOTS=<directory>: also writes pictures of the entry and of what it says there (for docs/serial.md).
import fs from 'node:fs';
import path from 'node:path';
import { hasApp } from '../../integration/helpers.ts';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn, pointerReaches, pressesReach } from '../frame-focus.mjs';
import { installFakeSerial } from '../serial-fake.mjs';

const W = 900;
const H = 600;
const CH340 = { usbVendorId: 0x1a86, usbProductId: 0x7523 };
const CP2102 = { usbVendorId: 0x10c4, usbProductId: 0xea60 };

/** In the page: boot() with `image`, a fixed container for the screen, and a button whose click asks for a port. */
async function setup(image) {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  window.g = {
    boot: (options = {}) => {
      const frame = typeof options.frame === 'string' ? options.frame : options.frame?.url;
      return boot({ rootfs: new URL(`/${image}`, frame ?? location.href).href, ...options });
    },
    container(w, h) {
      const d = document.createElement('div');
      d.id = 'screen';
      d.style.cssText = `position: fixed; left: 0; top: 0; width: ${w}px; height: ${h}px`;
      document.body.append(d);
      return d;
    },
    /** A button of the embedding page: its click (a user's gesture) calls box.serial.request(options); what came of it is `asked`. */
    button(options) {
      const b = document.createElement('button');
      b.id = 'ask';
      b.textContent = 'ask';
      b.style.cssText = 'position: fixed; right: 0; bottom: 0; width: 60px; height: 30px; z-index: 5';
      b.onclick = () => {
        window.asked = window.box.serial.request(options).then(
          (port) => ({ port }),
          (err) => ({ error: String(err), name: err?.name, code: err?.code }),
        );
      };
      document.body.append(b);
    },
  };
}

/** In the document the screen is in: the launcher, its menu, the word in the corner; the frame's bar. */
function look() {
  const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
  const root = host?.shadowRoot;
  const middle = (e) => {
    const r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  const bar = document.querySelector('[role="alertdialog"]');
  const toast = root?.querySelector('.toast');
  return {
    launcher: root?.querySelector('.launcher') ? middle(root.querySelector('.launcher')) : null,
    menu: [...(root?.querySelectorAll('[role="menuitem"]') ?? [])].map((m) => ({ text: m.textContent, ...middle(m) })),
    toast: toast && !toast.hidden ? toast.textContent : null,
    bar: bar && { text: bar.firstChild.textContent, buttons: [...bar.querySelectorAll('button')].map((b) => ({ text: b.textContent, ...middle(b) })) },
  };
}

export default async function ({ page, step: run, skip, assert, root, browserName }) {
  if (browserName === 'webkit') return skip('serial', 'WebKit has no Web Serial: the entry is not shown there, and nothing else differs by the engine');
  if (!hasApp('busybox')) return skip('serial', 'no BusyBox in demo/apps (stty, cat and echo are its)');
  const browser = page.context().browser();
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'serial', { appsDir: path.join(root, 'demo/apps'), programs: ['busybox'], fontCache: false });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const shots = process.env.SERIAL_SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const opened = [];
  /** The ports the user "granted before": what each kernel that boots finds. */
  let granted = [];
  const step = async (name, fn) => {
    try {
      await run(name, fn);
    } finally {
      for (const c of opened.splice(0)) await c.close().catch(() => {});
      granted = [];
    }
  };
  /** A page of its own context (of browser `on`); `fake` false: with the browser's own navigator.serial, if it has one. */
  const open = async (lang = 'en-US', fake = true, on = browser) => {
    const context = await on.newContext({ viewport: { width: W, height: H + 40 }, locale: lang });
    opened.push(context);
    if (fake) await installFakeSerial(context, () => granted);
    const p = await context.newPage();
    p.on('pageerror', (e) => console.log(`    page error: ${e}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  const screenOf = (p, frame) => (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p);
  const until = async (p, what, test, ms = 20000) => {
    let last;
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(10)) {
      last = await test();
      if (last) return last;
    }
    throw new Error(`timed out: ${what}`);
  };
  const shows = (p, frame, what, test, ms) =>
    until(p, what, async () => {
      const s = await screenOf(p, frame)?.evaluate(look);
      return s && test(s) ? s : null;
    }, ms).catch(async (err) => {
      throw new Error(`${err.message}: ${JSON.stringify(await screenOf(p, frame)?.evaluate(look).catch(() => null))}`);
    });
  /** boot() (in a frame for `frame`, with `allow`: ['serial'] unless said), and unless `display` is false the desktop shown. */
  const start = async (p, frame, { serial, display = true, lang = 'en', allow = ['serial'] } = {}) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, w, h, lang, serial, display, allow]) => {
        const container = window.g.container(w, h);
        const frame = url && { url, allow, ...(movable ? {} : { parent: container }) };
        const box = (window.box = await window.g.boot({ ...(frame && { frame }), ...(serial === undefined ? {} : { serial }) }));
        window.changes = [];
        if (!display) return;
        await box.display.enable();
        await box.display.attach(container, { desktop: { lang } });
      },
      [frame ? frameUrl : null, movable, W, H, lang, serial, display, allow],
    );
    // Also for a frame that is not shown: the bar it comes up with is pressed a moment after its layer appeared.
    if (frame && browserName !== 'firefox') pressesReach(p, () => screenOf(p, frame));
  };
  const sh = (p, command) => p.evaluate((c) => window.box.exec(c).then((r) => ({ code: r.exitCode ?? r.code, out: r.stdout, err: r.stderr })), command);
  /** The kernel worker's side of the fake: its ports, and how often the kernel read navigator.serial. */
  const host = (p, frame) => screenOf(p, frame).evaluate(() => window.fakeSerial.ask());
  const asked = (name) => pages.requested.filter((u) => u.split('?')[0].endsWith(`/dist/${name}`)).length;
  const click = (p, at) => clickIn(p, at.x, at.y);
  // A press on the frame's bar, not clickIn(): once answered, the bar gives the keyboard back where it was (give(),
  // src/serial/page.ts: to the page's element, through watchKeyboard() where a display is shown), and a wait for the
  // iframe to have the focus would race that. pressesReach() still waits for the pointer to be there.
  const press = (p, at) => p.mouse.click(at.x, at.y);
  // The bar, laid out: a frame just shown, or just moved into a container (display.attach() moves the iframe), has no
  // layout for a moment, and its buttons' rects are all 0 then: a press there would land on the bar's corner.
  const barUp = (x) => !!x.bar && x.bar.buttons.every((b) => b.x > 0 && b.y > 0);
  /** The launcher's menu opened, and the entry named `name` in it clicked. */
  const choose = async (p, frame, name) => {
    let s = await shows(p, frame, 'the launcher', (x) => !!x.launcher);
    await click(p, s.launcher);
    s = await shows(p, frame, `${name} in the launcher's menu`, (x) => x.menu.some((m) => m.text === name));
    return { menu: s.menu, at: s.menu.find((m) => m.text === name) };
  };
  /**
   * Where the keyboard is: the page's element with the focus (its id, or its tag), and the frame's (a bar's button, its
   * text; the screen; body; null: the frame has none); where it goes, and stays (the handoff's words come and go in ms).
   */
  const where = async (p) => ({
    page: await p.evaluate(() => document.activeElement?.id || document.activeElement?.localName || null),
    frame: await screenOf(p, true).evaluate(() => {
      const at = document.activeElement;
      if (!document.hasFocus()) return null;
      return at?.closest('[role="alertdialog"]') ? at.textContent : at === document.body ? 'body' : 'screen';
    }),
  });
  const keys = async (p, what, want) => {
    let last;
    await until(p, what, async () => ((last = await where(p)), last.page === want.page && last.frame === want.frame)).catch((err) => {
      throw new Error(`${err.message}: the keyboard is at ${JSON.stringify(last)}`);
    });
  };
  const stays = async (p, what, want) => {
    await keys(p, what, want);
    await p.waitForTimeout(300);
    assert.deepEqual(await where(p), want, `${what}, and it stays there`);
  };
  /** How many bars the frame shows. */
  const bars = (p) => screenOf(p, true).evaluate(() => document.querySelectorAll('[role="alertdialog"]').length);
  /** Whether the frame's screen is away (web windows' pages may not take the keyboard then). */
  const away = (p) => screenOf(p, true).evaluate(() => [...document.body.children].find((e) => e.shadowRoot?.querySelector('.screen'))?.shadowRoot.querySelector('.screen').classList.contains('away'));
  const BAR = { page: 'iframe', frame: 'Choose a device…' };
  const CANCEL = { page: 'iframe', frame: 'Cancel' };
  const ASK = { page: 'ask', frame: null };
  const IN = { page: 'iframe', frame: 'screen' };
  const ENTRY = 'Connect a serial device…';
  const UNREACHABLE = "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)";

  /** The desktop's entry, from the click to the device and back, on the page or in a frame. */
  const entry = async (p, frame, label) => {
    await start(p, frame);
    const scripts = [asked('serial.js'), asked('serial.page.js')];
    // Not asked for: nothing of it is loaded, the kernel has not looked at navigator.serial, and there is no device.
    assert.equal((await host(p, frame)).touched, 0, 'the kernel has not read navigator.serial');
    assert.notEqual((await sh(p, 'ls /dev/ttyUSB0')).code, 0);
    let { menu, at } = await choose(p, frame, ENTRY);
    assert.deepEqual(menu.slice(0, 3).map((m) => m.text), ['Task Manager', 'Browser', ENTRY], 'after the desktop\'s own, before the applications');
    // Opening the menu loads the entry's script (the chooser needs the click's gesture, which a slow load outlasts),
    // and not the driver.
    await until(p, "the entry's script", async () => asked('serial.page.js') - scripts[1] === 1);
    assert.equal(asked('serial.js'), scripts[0], 'opening the menu does not load the driver');
    // The user closes the chooser: nothing is said, nothing comes.
    await screenOf(p, frame).evaluate(() => (window.fakeSerial.choice = 'cancel'));
    await click(p, at);
    await until(p, 'the chooser', () => screenOf(p, frame).evaluate(() => window.fakeSerial.requests.length === 1));
    await p.waitForTimeout(200);
    assert.equal((await screenOf(p, frame).evaluate(look)).toast, null);
    assert.deepEqual(await p.evaluate(() => window.box.serial.ports()), []);
    // The user chooses a device: it is the box's, and the desktop says where.
    await p.evaluate(() => window.box.serial.onChange((ports) => window.changes.push(ports)));
    await screenOf(p, frame).evaluate((choice) => (window.fakeSerial.choice = choice), CH340);
    ({ at } = await choose(p, frame, ENTRY));
    await click(p, at);
    const s = await shows(p, frame, 'the word of the device', (x) => !!x.toast);
    assert.equal(s.toast, 'Serial device connected: /dev/ttyUSB0\nUSB 1a86:7523');
    assert.equal(asked('serial.js') - scripts[0], 1, 'the driver was loaded once');
    assert.equal(asked('serial.page.js') - scripts[1], 1);
    let r = await sh(p, 'stat -c "%A %U %G %t,%T" /dev/ttyUSB0; dmesg | grep -c "idVendor=1a86, idProduct=7523"');
    assert.equal(r.out, 'crw-rw---- root dialout bc,0\n1\n', r.err);
    assert.deepEqual(await p.evaluate(() => window.box.serial.ports()), [{ path: '/dev/ttyUSB0', ...CH340, open: false }]);
    // A terminal's work: set the line, send, receive (the plug sends back what it is sent).
    r = await sh(
      p,
      'stty -F /dev/ttyUSB0 115200 raw -echo; cat /dev/ttyUSB0 > /tmp/got & ' +
        'until ls -l /proc/$!/fd | grep -q ttyUSB0; do sleep 0.05; done; echo "hello, port" > /dev/ttyUSB0; ' +
        'until [ "$(wc -c < /tmp/got)" -ge 12 ]; do sleep 0.05; done; kill $!; wait; cat /tmp/got',
    );
    assert.equal(r.out, 'hello, port\n', r.err);
    let state = await host(p, frame);
    assert.equal(state.ports[0].opened.at(-1).baudRate, 115200, 'the browser\'s port was opened at the speed stty set');
    assert.equal(state.ports[0].written, 12);
    await until(p, 'the browser\'s port closed again', async () => !(await host(p, frame)).ports[0].isOpen);
    // Unplugged: the device is gone; plugged in again: back, without a word from the user.
    await screenOf(p, frame).evaluate(() => window.fakeSerial.unplug());
    await until(p, 'the device gone', async () => (await sh(p, 'ls /dev/ttyUSB0')).code !== 0);
    assert.deepEqual(await p.evaluate(() => window.box.serial.ports()), []);
    assert.match((await sh(p, 'dmesg | tail -2')).out, /USB disconnect\n.*converter now disconnected from ttyUSB0\n$/);
    await screenOf(p, frame).evaluate(() => window.fakeSerial.replug());
    await until(p, 'the device back', async () => (await sh(p, 'ls /dev/ttyUSB0')).code === 0);
    // The embedder heard each: there, open and closed again (as often as it was opened), gone, there.
    const changes = (await p.evaluate(() => window.changes)).map((ports) => ports.map((x) => `${x.path}${x.open ? ' open' : ''}`).join());
    assert.equal(changes[0], '', `what the embedder heard (${label})`);
    assert.deepEqual([changes[1], changes.at(-2), changes.at(-1)], ['/dev/ttyUSB0', '', '/dev/ttyUSB0']);
    assert.ok(changes.includes('/dev/ttyUSB0 open'));
  };

  await step('serial: the driver over the browser\'s own Web Serial, where it has one (nothing is granted here)', async () => {
    const p = await open('en-US', false);
    const scripts = asked('serial.js');
    await start(p, false, { serial: true, display: false });
    const has = await p.evaluate(() => 'serial' in navigator);
    assert.equal(await p.evaluate(() => window.box.serial.supported), has);
    if (!has) {
      // No Web Serial (Playwright's Firefox): no ports to have, nothing loaded.
      assert.equal(await p.evaluate(() => window.box.serial.ports().then(() => null, (err) => err.code)), 'ENODEV');
      assert.equal(asked('serial.js'), scripts);
      return;
    }
    await p.waitForTimeout(300);
    assert.equal(asked('serial.js'), scripts, 'nothing granted: the boot loads no driver');
    // The driver starts on the real thing: its getPorts(), its connect and disconnect events.
    assert.deepEqual(await p.evaluate(() => window.box.serial.ports()), []);
    assert.equal(asked('serial.js') - scripts, 1);
    assert.equal((await sh(p, 'ls /dev | grep -c ttyUSB')).out, '0\n');
  });

  await step('serial (page): the desktop\'s entry connects a device, a program talks through it, unplugged it is gone', async () => {
    const p = await open();
    await entry(p, false, 'page');
    // In Chinese the entry and its word are Chinese.
    const zh = await open('zh-CN');
    await start(zh, false, { lang: 'zh' });
    const { at } = await choose(zh, false, '连接串口设备…');
    if (shots) await zh.screenshot({ path: path.join(shots, 'serial-entry.png'), clip: { x: 0, y: H - 260, width: 420, height: 260 } });
    await click(zh, at);
    assert.equal((await shows(zh, false, 'the word of the device', (x) => !!x.toast)).toast, '串口设备已连接：/dev/ttyUSB0\nUSB 1a86:7523');
    if (shots) await zh.screenshot({ path: path.join(shots, 'serial-connected.png'), clip: { x: W - 420, y: H - 200, width: 420, height: 200 } });
  });

  await step('serial (page): box.serial.request() in a click, with its filters', async () => {
    const p = await open();
    await start(p, false, { display: false });
    assert.equal(await p.evaluate(() => window.box.serial.supported), true);
    const filters = [{ usbVendorId: CP2102.usbVendorId }];
    await p.evaluate(({ filters, choice }) => {
      window.g.button({ filters });
      window.fakeSerial.choice = choice;
    }, { filters, choice: CP2102 });
    await p.mouse.click(W - 30, H + 40 - 15);
    assert.deepEqual(await p.evaluate(() => window.asked), { port: { path: '/dev/ttyUSB0', ...CP2102, open: false } });
    assert.deepEqual(await p.evaluate(() => window.fakeSerial.requests), [{ filters }], 'the chooser got the filters');
    // The user closes the chooser: the browser's NotFoundError.
    await p.evaluate(() => (window.fakeSerial.choice = 'cancel'));
    await p.mouse.click(W - 30, H + 40 - 15);
    assert.equal((await p.evaluate(() => window.asked)).name, 'NotFoundError');
  });

  await step('serial (page): a port granted before is there from boot with serial: true, and only then is anything loaded', async () => {
    // Nothing granted: the kernel asks the browser once and loads nothing.
    let p = await open();
    let scripts = asked('serial.js');
    await start(p, false, { serial: true, display: false });
    await until(p, 'the kernel\'s look at the granted ports', async () => (await host(p, false)).touched > 0);
    await p.waitForTimeout(300);
    assert.equal(asked('serial.js'), scripts, 'nothing granted: the driver is not loaded');
    assert.notEqual((await sh(p, 'ls /dev/ttyUSB0')).code, 0);
    // Granted before: the device is there without a word from the page.
    granted = [CH340, CP2102];
    p = await open();
    scripts = asked('serial.js');
    await start(p, false, { serial: true, display: false });
    await until(p, 'the devices', async () => (await sh(p, 'ls /dev/ttyUSB0 /dev/ttyUSB1')).code === 0);
    assert.equal(asked('serial.js') - scripts, 1);
    assert.equal((await sh(p, 'cat /sys/class/tty/ttyUSB1/device/../../idVendor')).out, '10c4\n');
    // Without the option: not until the page asks for the box's ports.
    p = await open();
    scripts = asked('serial.js');
    await start(p, false, { display: false });
    await p.waitForTimeout(300);
    assert.equal((await host(p, false)).touched, 0);
    assert.equal(asked('serial.js'), scripts);
    assert.deepEqual((await p.evaluate(() => window.box.serial.ports())).map((x) => x.path), ['/dev/ttyUSB0', '/dev/ttyUSB1']);
  });

  await step('serial (frame): the entry in the frame\'s desktop, and the bar for the embedding page\'s request()', async () => {
    const p = await open();
    const allowed = async () => assert.match(await p.evaluate(() => document.querySelector('iframe').allow), /(^|; )serial($|;)/, 'allow="serial"');
    if (browserName === 'firefox') {
      await start(p, true);
      await allowed();
      return skip('serial (frame): the entry and the bar', UNREACHABLE);
    }
    await entry(p, true, 'frame');
    await allowed();
    // The embedding page's own request(): its click is not the frame's, so the frame shows a bar over its display.
    await p.evaluate((choice) => window.g.button({ filters: [{ usbVendorId: choice.usbVendorId }] }), CP2102);
    await screenOf(p, true).evaluate((choice) => {
      window.fakeSerial.choice = choice;
      window.fakeSerial.requests.length = 0;
    }, CP2102);
    await p.mouse.click(W - 30, H + 40 - 15);
    let s = await shows(p, true, 'the bar in the frame', barUp);
    assert.equal(s.bar.text, 'This page wants to connect a serial device');
    assert.deepEqual(s.bar.buttons.map((b) => b.text), ['Choose a device…', 'Cancel']);
    await press(p, s.bar.buttons[0]);
    assert.deepEqual(await p.evaluate(() => window.asked), { port: { path: '/dev/ttyUSB1', ...CP2102, open: false } });
    assert.deepEqual(await screenOf(p, true).evaluate(() => window.fakeSerial.requests), [{ filters: [{ usbVendorId: CP2102.usbVendorId }] }]);
    assert.equal((await screenOf(p, true).evaluate(look)).bar, null, 'the bar is gone');
    // Cancel: as the chooser closed.
    await p.mouse.click(W - 30, H + 40 - 15);
    s = await shows(p, true, 'the bar again', barUp);
    await press(p, s.bar.buttons[1]);
    const cancelled = await p.evaluate(() => window.asked);
    assert.match(cancelled.error, /NotFoundError/);
    if (!shots) return;
    // The bar as a Chinese reader's browser shows it.
    const zh = await open('zh-CN');
    await start(zh, true, { lang: 'zh' });
    await zh.evaluate(() => window.g.button());
    await zh.mouse.click(W - 30, H + 40 - 15);
    s = await shows(zh, true, 'the bar in the frame', barUp);
    assert.equal(s.bar.text, '这个页面要连接一个串口设备');
    await zh.screenshot({ path: path.join(shots, 'serial-frame-bar.png'), clip: { x: 0, y: 0, width: W, height: 120 } });
  });

  await step('serial (frame): with keys alone, the bar over the display has the keyboard, and gives it back where it was (the button that asked, the screen)', async () => {
    const p = await open();
    await start(p, true);
    if (browserName === 'firefox') return skip('serial (frame): the bar with keys alone', UNREACHABLE);
    await p.evaluate((choice) => window.g.button({ filters: [{ usbVendorId: choice.usbVendorId }] }), CP2102);
    await screenOf(p, true).evaluate((choice) => (window.fakeSerial.choice = choice), CP2102);
    // The page's button has the keyboard (as Tab leaves it); Enter asks, and the bar comes up with the keyboard on it.
    await p.evaluate(() => document.getElementById('ask').focus());
    await p.keyboard.press('Enter');
    await shows(p, true, 'the bar', barUp);
    await stays(p, 'the keyboard on the bar', BAR);
    await p.keyboard.press('Enter');
    assert.deepEqual(await p.evaluate(() => window.asked), { port: { path: '/dev/ttyUSB0', ...CP2102, open: false } });
    assert.equal((await screenOf(p, true).evaluate(look)).bar, null, 'the bar is gone');
    await stays(p, 'the keyboard back on the button that asked', ASK);
    // Again: Tab to Cancel; Tab on out of the frame (the page's button is next), Shift+Tab back onto Cancel, Enter.
    await p.keyboard.press('Enter');
    await stays(p, 'the keyboard on the bar again', BAR);
    await p.keyboard.press('Tab');
    await stays(p, 'the keyboard on Cancel', CANCEL);
    await p.keyboard.press('Tab');
    await stays(p, "the keyboard on the page's button, the bar still up", ASK);
    await p.keyboard.press('Shift+Tab');
    await stays(p, 'the keyboard on Cancel from the page', CANCEL);
    await p.keyboard.press('Enter');
    assert.match((await p.evaluate(() => window.asked)).error, /NotFoundError/);
    await stays(p, 'the keyboard back on the button that asked', ASK);
    // The keyboard in the screen when the page asks (its click() takes no focus): the bar has it, the screen is away
    // meanwhile, then the screen has it again.
    await click(p, { x: W / 2, y: H / 2 });
    await stays(p, 'the keyboard in the screen', IN);
    assert.equal(await away(p), false, 'the screen has it (not away)');
    await p.evaluate(() => document.getElementById('ask').click());
    await shows(p, true, 'the bar over the screen with the keyboard', barUp);
    await stays(p, 'the keyboard on the bar, from the screen', BAR);
    assert.equal(await away(p), true, 'away while the bar has it');
    await p.keyboard.press('Tab');
    await p.keyboard.press('Enter');
    assert.match((await p.evaluate(() => window.asked)).error, /NotFoundError/);
    await stays(p, 'the keyboard back in the screen', IN);
    assert.equal(await away(p), false, 'the screen has it again (not away)');
    assert.equal(await screenOf(p, true).evaluate(() => window.fakeSerial.requests.length), 1, 'the chooser once');
  });

  await step('serial (frame): the bar gives the keyboard back only where the user left it: not while the chooser is open and the user went elsewhere; where it last was before the bar had it', async () => {
    const p = await open();
    await start(p, true);
    if (browserName === 'firefox') return skip('serial (frame): where the bar gives the keyboard back', UNREACHABLE);
    await p.evaluate(() => {
      window.g.button();
      const input = Object.assign(document.createElement('input'), { id: 'mine' });
      input.style.cssText = `position: fixed; left: 0; bottom: 0; width: 200px; height: 30px`;
      document.body.append(input);
    });
    const MINE = { page: 'mine', frame: null };
    const fake = (set) => screenOf(p, true).evaluate((set) => Object.assign(window.fakeSerial, set), set);
    const release = () => screenOf(p, true).evaluate(() => window.fakeSerial.release());
    const answered = (what) => until(p, `${what}: answered`, () => p.evaluate(() => window.asked)).then((a) => assert.match(a.error, /NotFoundError/, what));
    await fake({ choice: 'cancel', hold: true });
    // (A) From the page's button: the chooser open (it stays so), the user clicks into the screen: there the keyboard stays
    // once the chooser is closed.
    await p.evaluate(() => document.getElementById('ask').focus());
    await p.keyboard.press('Enter');
    await shows(p, true, 'the bar', barUp);
    await stays(p, 'the keyboard on the bar', BAR);
    await p.keyboard.press('Enter');
    await until(p, 'the chooser open', async () => (await screenOf(p, true).evaluate(() => window.fakeSerial.requests.length)) === 1);
    await click(p, { x: W / 2, y: H / 2 });
    await stays(p, 'the keyboard in the screen, the chooser open', IN);
    await release();
    await answered('A');
    await stays(p, 'the keyboard still in the screen once the chooser closed', IN);
    // (B) From the screen: the chooser open, the user clicks the page's input: there the keyboard stays.
    await p.evaluate(() => (window.asked = null, document.getElementById('ask').click()));
    await shows(p, true, 'the bar over the screen', barUp);
    await stays(p, 'the keyboard on the bar, from the screen', BAR);
    await p.keyboard.press('Enter');
    await until(p, 'the chooser open again', async () => (await screenOf(p, true).evaluate(() => window.fakeSerial.requests.length)) === 2);
    await p.mouse.click(100, H + 40 - 15);
    await stays(p, "the keyboard in the page's input, the chooser open", MINE);
    await release();
    await answered('B');
    await stays(p, "the keyboard still in the page's input once the chooser closed", MINE);
    await p.keyboard.type('ok');
    assert.equal(await p.evaluate(() => document.getElementById('mine').value), 'ok', 'the keys went to the input');
    // (C) A bar that comes while the frame has the keyboard on none of its elements (the chooser of the one before it
    // open): back to the page's button that asked.
    await p.evaluate(() => (window.asked = null, document.getElementById('ask').focus()));
    await p.keyboard.press('Enter');
    await shows(p, true, 'the first bar', barUp);
    await stays(p, 'the keyboard on the first bar', BAR);
    await p.keyboard.press('Enter');
    await until(p, 'the first chooser open', async () => (await screenOf(p, true).evaluate(() => window.fakeSerial.requests.length)) === 3);
    await keys(p, 'the keyboard on none of the frame\'s elements', { page: 'iframe', frame: 'body' });
    await p.evaluate(() => document.getElementById('ask').click());
    await shows(p, true, 'the second bar', barUp);
    await stays(p, 'the keyboard on the second bar', BAR);
    await p.keyboard.press('Tab');
    await p.keyboard.press('Enter');
    await answered('C');
    await stays(p, 'the keyboard back on the button that asked', ASK);
    await release();
    await stays(p, 'and there once the first chooser closed', ASK);
    // (D) The bar up from the page's button, the user clicks into the screen, then on Cancel: back to the screen, where it
    // last was before the bar had it.
    await fake({ hold: false });
    await p.evaluate(() => (window.asked = null, document.getElementById('ask').focus()));
    await p.keyboard.press('Enter');
    const s = await shows(p, true, 'the bar', barUp);
    await stays(p, 'the keyboard on the bar', BAR);
    await click(p, { x: W / 2, y: H / 2 });
    await stays(p, 'the keyboard in the screen, the bar up', IN);
    await press(p, s.bar.buttons[1]);
    await answered('D');
    await stays(p, 'the keyboard back in the screen', IN);
    assert.equal(await away(p), false, 'the screen has it (not away)');
    // (E) Two requests at once, the keyboard in the screen: a bar each, the later over the other with the keyboard.
    // Cancel on it: the keyboard on the bar under it; Cancel on that: back in the screen.
    await p.evaluate(() => {
      const ask = () => window.box.serial.request().then((port) => ({ port }), (err) => ({ error: String(err) }));
      window.both = [ask(), ask()];
    });
    await until(p, 'two bars', async () => (await bars(p)) === 2);
    await stays(p, 'the keyboard on the later bar', BAR);
    await p.keyboard.press('Tab');
    await p.keyboard.press('Enter');
    assert.match((await p.evaluate(() => window.both[1])).error, /NotFoundError/);
    await stays(p, 'the keyboard on the bar under it', BAR);
    await p.keyboard.press('Tab');
    await p.keyboard.press('Enter');
    assert.match((await p.evaluate(() => window.both[0])).error, /NotFoundError/);
    await stays(p, 'the keyboard back in the screen, from both', IN);
    assert.equal(await away(p), false, 'the screen has it (not away)');
  });

  await step("serial (frame): the user leaves the browser's window (another tab) with the bar up, or before it comes: the keyboard back where it was, not on the embedding page; the press that closes the chooser as the window comes back keeps it where it put it", async () => {
    if (browserName !== 'chromium') return skip("serial (frame): the bar and the browser's window", UNREACHABLE);
    // Another tab takes the window from the page as another program would: a browser of its own (Playwright's headless
    // shell has every tab the window's), its focus not emulated (every page would have it).
    const tabs = await browser.browserType().launch({ channel: 'chromium' });
    try {
      const p = await open('en-US', true, tabs);
      await start(p, true);
      const other = await p.context().newPage();
      for (const q of [p, other]) await (await q.context().newCDPSession(q)).send('Emulation.setFocusEmulationEnabled', { enabled: false });
      await p.bringToFront();
      await p.evaluate(() => window.g.button());
      const OUT = { page: 'iframe', frame: null };
      const answered = (what) => until(p, `${what}: answered`, () => p.evaluate(() => window.asked)).then((a) => assert.match(a.error, /NotFoundError/, what));
      const asks = () => p.evaluate(() => (window.asked = null, document.getElementById('ask').click()));
      // (F) The keyboard in the screen, the page asks: on the bar. The user goes to the other tab and comes back: on the
      // bar again. Cancel: back in the screen.
      await click(p, { x: W / 2, y: H / 2 });
      await stays(p, 'the keyboard in the screen', IN);
      await asks();
      await shows(p, true, 'the bar', barUp);
      await stays(p, 'the keyboard on the bar', BAR);
      await other.bringToFront();
      await keys(p, 'the window in the other tab', OUT);
      await p.bringToFront();
      await stays(p, 'the keyboard on the bar, the window back', BAR);
      await p.keyboard.press('Tab');
      await p.keyboard.press('Enter');
      await answered('F');
      await stays(p, 'the keyboard back in the screen', IN);
      assert.equal(await away(p), false, 'the screen has it (not away)');
      // (G) The user in the other tab, the keyboard last in the screen, the page asks: the bar has it once the window is
      // back. Cancel: back in the screen.
      await other.bringToFront();
      await keys(p, 'the window in the other tab', OUT);
      await asks();
      await shows(p, true, 'the bar, the window in the other tab', barUp);
      await p.bringToFront();
      await stays(p, 'the keyboard on the bar once the window is back', BAR);
      await p.keyboard.press('Tab');
      await p.keyboard.press('Enter');
      await answered('G');
      await stays(p, 'the keyboard back in the screen, from before', IN);
      // (H) From the page's button: the browser's chooser takes the window (here: the other tab), the user's press on the
      // screen closes it as the window comes back, the answer at the press (here: the press releases the held chooser,
      // ahead of the bar's own listeners; the pointer already there): the keyboard stays where the press put it.
      await screenOf(p, true).evaluate(() => Object.assign(window.fakeSerial, { choice: 'cancel', hold: true }));
      await p.evaluate(() => document.getElementById('ask').focus());
      await stays(p, "the keyboard on the page's button", ASK);
      await p.keyboard.press('Enter');
      await shows(p, true, 'the bar', barUp);
      await stays(p, 'the keyboard on the bar', BAR);
      await screenOf(p, true).evaluate(() => {
        window.closing = {};
        addEventListener('focus', () => (window.closing.focus = performance.now()));
        addEventListener('pointerdown', () => ((window.closing.press = performance.now()), window.fakeSerial.release()), { capture: true, once: true });
      });
      await p.keyboard.press('Enter');
      await until(p, 'the chooser open', async () => (await screenOf(p, true).evaluate(() => window.fakeSerial.requests.length)) === 1);
      await pointerReaches(p, screenOf(p, true), W / 2, H / 2);
      await other.bringToFront();
      await keys(p, 'the window gone with the chooser', OUT);
      await p.bringToFront();
      p.mouse.blind = true;
      await p.mouse.click(W / 2, H / 2);
      p.mouse.blind = false;
      await answered('H');
      const closing = await screenOf(p, true).evaluate(() => window.closing);
      console.log(`    the window back to the press: ${Math.round(closing.press - closing.focus)} ms`);
      await stays(p, 'the keyboard in the screen, where the press put it', IN);
      // (I) The chooser closed with no press (Esc in it): the answer while the window is still elsewhere, or once it is
      // back; no press meanwhile: the keyboard back to the page's button, SETTLE ms after the window came back.
      for (const [n, answer] of [
        [2, 'away'],
        [3, 'back'],
      ]) {
        await p.evaluate(() => document.getElementById('ask').focus());
        await stays(p, "the keyboard on the page's button", ASK);
        await p.keyboard.press('Enter');
        await shows(p, true, 'the bar', barUp);
        await stays(p, 'the keyboard on the bar', BAR);
        await p.keyboard.press('Enter');
        await until(p, 'the chooser open', async () => (await screenOf(p, true).evaluate(() => window.fakeSerial.requests.length)) === n);
        await other.bringToFront();
        await keys(p, 'the window gone with the chooser', OUT);
        if (answer === 'away') await screenOf(p, true).evaluate(() => window.fakeSerial.release());
        await p.bringToFront();
        if (answer === 'back') await screenOf(p, true).evaluate(() => window.fakeSerial.release());
        await answered(`I ${answer}`);
        await stays(p, `the keyboard back on the page's button (answered ${answer})`, ASK);
      }
    } finally {
      await tabs.close();
    }
  });

  await step('serial (frame): a frame that is not shown comes over the page\'s top for the bar, and goes again', async () => {
    const p = await open();
    await start(p, true, { display: false });
    if (browserName === 'firefox') return skip('serial (frame): the bar of a frame that is not shown', UNREACHABLE);
    assert.equal(await p.evaluate(() => document.querySelector('iframe').hidden), true);
    await p.evaluate(() => window.g.button());
    await p.mouse.click(W - 30, H + 40 - 15);
    const s = await shows(p, true, 'the bar in the frame', barUp);
    const box = await p.evaluate(() => {
      const r = document.querySelector('iframe').getBoundingClientRect();
      return { hidden: document.querySelector('iframe').hidden, x: r.x, y: r.y, w: r.width, h: r.height };
    });
    assert.equal(box.hidden, false);
    assert.deepEqual([box.x, box.y, box.w], [0, 0, W], 'over the page\'s top, as wide as it');
    assert.ok(box.h >= 30 && box.h <= 80, `${box.h}px high`);
    // The button is in the frame, which is at the page's top left.
    await press(p, s.bar.buttons[0]);
    assert.deepEqual(await p.evaluate(() => window.asked), { port: { path: '/dev/ttyUSB0', ...CH340, open: false } });
    assert.equal(await p.evaluate(() => document.querySelector('iframe').hidden), true, 'hidden again');
    assert.equal((await sh(p, 'ls /dev/ttyUSB0')).code, 0);
    // Two requests at once: a bar each, the later over the other. The frame stays until the last is answered.
    await p.evaluate(() => {
      const ask = () => window.box.serial.request().then((port) => ({ port }), (err) => ({ error: String(err) }));
      window.both = [ask(), ask()];
    });
    await until(p, 'two bars', async () => (await bars(p)) === 2);
    const top = await shows(p, true, 'the later bar', barUp);
    await press(p, top.bar.buttons[1]);
    assert.match((await p.evaluate(() => window.both[1])).error, /NotFoundError/);
    assert.equal(await bars(p), 1);
    assert.equal(await p.evaluate(() => document.querySelector('iframe').hidden), false, 'shown while a bar is up');
    await press(p, (await shows(p, true, 'the first bar', barUp)).bar.buttons[1]);
    assert.match((await p.evaluate(() => window.both[0])).error, /NotFoundError/);
    assert.equal(await p.evaluate(() => document.querySelector('iframe').hidden), true, 'hidden after the last');
    // The display attached while the bar is up: the frame has the display's place, and keeps it after the answer.
    await p.mouse.click(W - 30, H + 40 - 15);
    await shows(p, true, 'the bar once more', barUp);
    await p.evaluate(async ([w, h]) => {
      await window.box.display.enable();
      await window.box.display.attach(window.g.container(w, h));
    }, [W, H]);
    const s2 = await shows(p, true, 'the bar over the display', barUp);
    await press(p, s2.bar.buttons[0]);
    // (The plugs' chooser grants another plug each time: this is the box's second port.)
    assert.deepEqual(await p.evaluate(() => window.asked), { port: { path: '/dev/ttyUSB1', ...CH340, open: false } });
    const shown = await p.evaluate(() => {
      const f = document.querySelector('iframe');
      return { hidden: f.hidden, position: f.style.position, height: f.getBoundingClientRect().height };
    });
    assert.deepEqual(shown, { hidden: false, position: '', height: H }, 'the display stays shown');
  });

  await step("serial (frame): not given allow: ['serial'], the desktop's entry and request() say so without asking the user", async () => {
    const p = await open();
    await start(p, true, { allow: [] });
    if (browserName === 'firefox') return skip("serial (frame): a frame not given allow: ['serial']", UNREACHABLE);
    // navigator.serial is there all the same (Chromium); the frame's permissions policy says it may not be used.
    assert.deepEqual(await screenOf(p, true).evaluate(() => ['serial' in navigator, document.featurePolicy?.allowsFeature?.('serial')]), [true, false]);
    // The entry says what is missing instead of opening a chooser that could only fail.
    const { at } = await choose(p, true, ENTRY);
    await click(p, at);
    const s = await shows(p, true, 'the word of why', (x) => !!x.toast);
    assert.equal(s.toast, "The serial device was not connected\nThis page may not use serial devices: a frame needs allow: ['serial']");
    assert.equal(await screenOf(p, true).evaluate(() => window.fakeSerial.requests.length), 0, 'no chooser');
    await p.evaluate(() => window.g.button());
    await p.mouse.click(W - 30, H + 40 - 15);
    const asked = await p.evaluate(() => window.asked);
    assert.match(asked.error, /NotAllowedError: the frame may not use Web Serial: boot it with frame: \{ allow: \['serial'\] \}/);
    assert.equal((await screenOf(p, true).evaluate(look)).bar, null, 'the user was not asked');
    // The box's ports, with the browser's own Web Serial in the kernel's worker (the tests' plug knows nothing of the
    // frame's permissions policy): the browser refuses (SecurityError), the box says EACCES.
    const own = await open('en-US', false);
    await start(own, true, { allow: [], display: false });
    const refused = await own.evaluate(() => window.box.serial.ports().then(() => null, (err) => ({ code: err.code, message: err.message })));
    assert.equal(refused?.code, 'EACCES', JSON.stringify(refused));
    assert.match(refused.message, /SecurityError: .*disallowed by permissions policy/);
  });

  await pages.close();
  cleanupImage();
}
