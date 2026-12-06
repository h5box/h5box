// A browser whose Web Serial is the tests' loopback plug (tests/integration/fake-serial.mjs), for the browser steps
// and the bench of the serial ports (steps/97-serial.mjs, serial-bench.mjs). Tests only.
//
// The kernel's worker gets the plug's host as its navigator.serial: its script is answered with a few lines put in
// front of it (context.route(); the page is under no service worker here). Every document gets a navigator.serial
// whose chooser needs a user's gesture, as the browser's does, and "grants" the port the test chose (window.fakeSerial.
// choice; 'cancel': the user closes the chooser) to the kernel's worker of its origin, over a BroadcastChannel; the
// test unplugs, plugs in and reads the ports' state over the same channel (fakeSerial.ask()).

import { createFakeSerial } from '../integration/fake-serial.mjs';

const CHANNEL = 'h5box-fake-serial';

/** In the kernel's worker, ahead of its script: `granted` are ports the user granted before this boot. */
function inWorker(createFakeSerial, channelName, granted) {
  const fake = createFakeSerial();
  const ports = granted.map((options) => fake.grant(options));
  /** How often the kernel read navigator.serial: never, in a box that was not asked for its serial ports. */
  let touched = 0;
  Object.defineProperty(self.navigator, 'serial', {
    configurable: true,
    get() {
      touched++;
      return fake.serial;
    },
  });
  const channel = new BroadcastChannel(channelName);
  channel.onmessage = ({ data }) => {
    if (data.grant) ports.push(fake.grant(data.grant));
    else if (data.unplug) for (const port of ports) port.unplug();
    else if (data.replug) for (const port of ports) port.replug();
    else if (data.set) for (const port of ports) Object.assign(port, data.set);
    else if (data.ask) {
      channel.postMessage({
        answer: data.ask,
        touched,
        ports: ports.map((p) => ({ plugged: p.plugged, isOpen: p.isOpen, opened: p.opened, signals: p.signals, written: p.written, closes: p.closes })),
      });
    }
  };
}

/** In every document: navigator.serial as a page has it, and window.fakeSerial for the test. */
function inPage(channelName) {
  const channel = new BroadcastChannel(channelName);
  const waiting = new Map();
  channel.addEventListener('message', ({ data }) => {
    if (!data.answer) return;
    waiting.get(data.answer)?.(data);
    waiting.delete(data.answer);
  });
  const control = {
    /** What the chooser's user does next: the port chosen, or 'cancel'. */
    choice: { usbVendorId: 0x1a86, usbProductId: 0x7523 },
    /** true: the chooser stays open (requestPort() does not settle) until release(), which settles it by `choice`. */
    hold: false,
    release: () => {},
    /** The options of each requestPort(), and how often navigator.serial was read here. */
    requests: [],
    touched: 0,
    unplug: () => channel.postMessage({ unplug: true }),
    replug: () => channel.postMessage({ replug: true }),
    set: (properties) => channel.postMessage({ set: properties }),
    /** The ports of this origin's kernel worker and how often it read navigator.serial; null if none answers. */
    ask(ms = 2000) {
      const id = `${Math.random()}`;
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        setTimeout(() => (waiting.delete(id), resolve(null)), ms);
        channel.postMessage({ ask: id });
      });
    },
  };
  const serial = {
    async requestPort(options) {
      if (!navigator.userActivation.isActive) throw new DOMException('Must be handling a user gesture to show a permission request.', 'SecurityError');
      control.requests.push(options ?? null);
      if (control.hold) await new Promise((resolve) => (control.release = resolve));
      if (control.choice === 'cancel') throw new DOMException('No port selected by the user.', 'NotFoundError');
      const chosen = { ...control.choice };
      channel.postMessage({ grant: chosen });
      return { getInfo: () => ({ ...chosen }) };
    },
    getPorts: async () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  Object.defineProperty(Navigator.prototype, 'serial', {
    configurable: true,
    get() {
      control.touched++;
      return serial;
    },
  });
  window.fakeSerial = control;
}

/**
 * Gives the pages and kernel workers of `context` the fake Web Serial. `granted()`: the ports (FakePortOptions) the
 * user granted before, for each kernel that boots from now on.
 */
export async function installFakeSerial(context, granted = () => []) {
  await context.addInitScript(`(${inPage})(${JSON.stringify(CHANNEL)})`);
  await context.route(/\/kernel\.worker\.js(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const prelude = `(${inWorker})(${createFakeSerial}, ${JSON.stringify(CHANNEL)}, ${JSON.stringify(granted())});\n`;
    await route.fulfill({ response, body: prelude + (await response.text()) });
  });
}
