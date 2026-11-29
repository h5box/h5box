// The session bus's file chooser portal in the browser (docs/display.md 会话总线与 portal): a box in the demo page,
// and one in a frame on another origin, with the display attached to an element of the page. A client in the box
// (the Python one of tests/integration/session-bus-cases.ts, which speaks the protocol itself) asks to open a file:
// with no handler it hears at once that there is no chooser (response 2); with box.display.onFileAsk() the page's
// handler gets the request and answers a path, which the client gets as a file:// URI. What else the portal does is
// tested under Node (tests/integration/session-bus.test.ts); without Python in demo/apps there is nothing to run.
import { DBUS_CLIENT_PY } from '../../integration/session-bus-cases.ts';

export default async function ({ page, url, step, assert, has, requested }) {
  if (!(await has('/usr/bin/python3'))) return;
  const seen = requested.length;
  const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;
  try {
    for (const where of ['page', 'frame']) {
      await step(`session bus (${where}): no handler, 2 at once; box.display.onFileAsk() answers a path the program gets`, async () => {
        const before = requested.length;
        const r = await page.evaluate(run, { frameUrl: where === 'frame' ? frameUrl : null, client: DBUS_CLIENT_PY });
        // The bus's script, fetched once: when the client first connected (89-display.mjs: not without a client).
        assert.equal(requested.slice(before).filter((u) => u.endsWith('/display.bus.js')).length, 1);
        assert.equal(r.error, undefined, `${r.error}\n${r.nobody ?? ''}\n${r.answered ?? ''}`);
        assert.match(r.nobody, /^asked\n\d+ ms after the handle, in its read: False\nresponse 2 \{\} in (\d+) ms\n$/);
        assert.ok(Number(/in (\d+) ms/.exec(r.nobody)[1]) < 1000, r.nobody);
        assert.equal(r.ask.kind, 'open');
        assert.equal(r.ask.title, 'Pick');
        assert.equal(r.ask.app, 'python3');
        assert.equal(r.aborted, false);
        assert.match(r.answered, /^asked\n\d+ ms after the handle, in its read: False\nresponse 0 \{"uris": \["file:\/\/\/tmp\/picked%20file\.txt"\]\} in \d+ ms\n$/);
        console.log(`  ${where}: no handler ${/in (\d+ ms)/.exec(r.nobody)[1]}; answered ${/in (\d+ ms)/.exec(r.answered)[1]}`);
      });
    }
  } finally {
    // Boxes of their own: run.mjs counts worker-script downloads per load of the page (as 89-display.mjs).
    for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
  }
}

/** In the page: a box (in a frame for `frameUrl`) with the display on an element, the client asking twice. */
async function run({ frameUrl, client }) {
  const box = await window.boot(frameUrl ? { frame: frameUrl, rootfs: `${new URL(frameUrl).origin}/rootfs.h5img` } : { rootfs: 'rootfs.h5img' });
  const el = document.createElement('div');
  el.style.cssText = 'position: fixed; left: 0; top: 0; width: 400px; height: 300px';
  document.body.append(el);
  const r = {};
  const decoder = new TextDecoder();
  const ask = async () => {
    let out = '';
    await box.run('/usr/bin/python3', ['/tmp/dbus.py', 'request'], { onStdout: (d) => (out += decoder.decode(d)), onStderr: (d) => (out += decoder.decode(d)) });
    return out;
  };
  try {
    await box.display.enable();
    await box.display.attach(el, { shell: false });
    await box.writeFile('/tmp/dbus.py', client);
    r.nobody = await ask();
    const stop = box.display.onFileAsk((a, signal) => {
      r.ask = a;
      r.aborted = signal.aborted;
      return { paths: ['/tmp/picked file.txt'] };
    });
    r.answered = await ask();
    stop();
  } catch (err) {
    r.error = String(err?.stack ?? err);
  } finally {
    el.remove();
    await box.shutdown();
  }
  return r;
}
