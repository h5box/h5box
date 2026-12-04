// Clicks and presses for the browser steps into a box's display, which may be in a frame on another origin.
//
// Chromium runs that frame in a process of its own and sends a key to the frame its browser process holds focused. A
// click moves the focus there asynchronously (the frame's page focuses the screen at once, the browser hears of it
// later), so a key sent right after the click can still go to the top page: under load 7 keys in 120 did (the top
// page's keydown fired, its blur came after), none in 120 once the step waited for the top document's activeElement
// to be the iframe. A person's key comes tens of milliseconds after the click.

/**
 * page.mouse.click(x, y, options) on page `p`; then, where the point is in an iframe (in shadow roots too), waits
 * until the top document's focus is that iframe, as the browser routes keys by it.
 */
export async function clickIn(p, x, y, options) {
  await p.mouse.click(x, y, options);
  await p
    .waitForFunction(
      ([x, y]) => {
        let at = document.elementFromPoint(x, y);
        for (let inner = at?.shadowRoot?.elementFromPoint(x, y); inner && inner !== at; inner = at.shadowRoot?.elementFromPoint(x, y)) at = inner;
        if (at?.tagName !== 'IFRAME') return true;
        let focused = document.activeElement;
        while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
        return focused === at;
      },
      [x, y],
      { timeout: 10000, polling: 'raf' },
    )
    .catch((err) => {
      throw new Error(`clickIn(${x}, ${y}): the iframe there did not get the focus: ${err.message}`);
    });
}

// In a frame, Chromium sends the mouse into the iframe by the compositor's hit-test data, which a page screenshot or a
// change of the frame's layers leaves stale for a moment: a press then goes to the embedder's page, the iframe hears
// nothing (99-display-window-fit after its screenshots; 99-display-shell-files under load, a click on a desktop icon
// that never came). So too on a page: a press on its screen can go to an iframe of the screen's that was at the point
// a moment before (99-display-browser: a browser window's tab after the window got smaller). A person's pointer is
// over the point before they press.

/**
 * Moves page `p`'s mouse to (x, y) (the page's CSS pixels), two pixels aside and back in turn, until the document of
 * frame `screen` (or of page `p` itself) has had the pointer there; the mouse ends at (x, y). Nothing to wait for where
 * the point is outside that frame, or on a frame inside it. There: within a pixel, as WebKit gives a pointer event's
 * place in whole pixels (536.5 comes as 536); the two places are two pixels apart so that the event of one is never
 * taken for the other's.
 */
export async function pointerReaches(p, screen, x, y, ms = 10000) {
  const box = screen.parentFrame?.() ? await (await screen.frameElement()).boundingBox() : { x: 0, y: 0, width: Infinity, height: Infinity };
  if (!box || x < box.x || y < box.y || x >= box.x + box.width || y >= box.y + box.height) return;
  const inner = await screen.evaluate(
    ([x, y]) => {
      if (!('pointerHeard' in window)) addEventListener('pointermove', (ev) => (window.pointerHeard = [ev.clientX, ev.clientY]), true);
      window.pointerHeard = null;
      let at = document.elementFromPoint(x, y);
      for (let inner = at?.shadowRoot?.elementFromPoint(x, y); inner && inner !== at; inner = at.shadowRoot?.elementFromPoint(x, y)) at = inner;
      return at?.tagName === 'IFRAME';
    },
    [x - box.x, y - box.y],
  );
  if (inner) return;
  for (let n = 0, end = performance.now() + ms; ; n++, await p.waitForTimeout(20)) {
    const at = [x - 2 * (n % 2), y];
    await p.mouse.move(...at);
    const got = await screen.evaluate(() => window.pointerHeard);
    if (got && Math.abs(got[0] + box.x - at[0]) < 1 && Math.abs(got[1] + box.y - at[1]) < 1) {
      if (n % 2) await p.mouse.move(x, y);
      return;
    }
    if (performance.now() >= end) throw new Error(`pointerReaches: the pointer never reached the screen's document at ${at}`);
  }
}

/**
 * From here on, page `p`'s presses (mouse.click, dblclick, down: at the pointer's place) wait for pointerReaches() into
 * the frame (or page) `screen()` gives (none: no wait; none either while `p.mouse.blind` is set). Once per page; for
 * the steps whose screen is in a frame, or has iframes of its own.
 */
export function pressesReach(p, screen) {
  const mouse = p.mouse;
  if (mouse.pressesReach) return;
  mouse.pressesReach = true;
  const [move, click, dblclick, down] = [mouse.move, mouse.click, mouse.dblclick, mouse.down].map((f) => f.bind(mouse));
  let at = [0, 0];
  const reach = async (x, y) => {
    // `mouse.blind`: the frame's document is kept busy on purpose, nothing can be asked of it.
    const s = mouse.blind ? null : screen();
    if (s) await pointerReaches(p, s, x, y);
  };
  mouse.move = async (x, y, options) => {
    at = [x, y];
    return move(x, y, options);
  };
  mouse.click = async (x, y, options) => (await reach(x, y), click(x, y, options));
  mouse.dblclick = async (x, y, options) => (await reach(x, y), dblclick(x, y, options));
  mouse.down = async (options) => (await reach(...at), down(options));
}

/**
 * In the document the screen is in (`evaluate(lateKeyboard, [ms, all])`): its words of where the keyboard is (FromPage
 * keyboard) held back `ms` ms from now on (0: no longer), only those that no window has it unless `all`. The calls,
 * another way to the display, get there first: as Firefox, loaded, has it at times (page.ts sends the word on ahead of them).
 */
export function lateKeyboard([ms, all]) {
  const had = window.lateKeyboard;
  window.lateKeyboard = { ms, all };
  if (had) return;
  const post = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (m, ...rest) {
    const { ms, all } = window.lateKeyboard;
    if (ms && m?.type === 'keyboard' && (all || m.window === null)) return void setTimeout(() => post.call(this, m, ...rest), ms);
    return post.call(this, m, ...rest);
  };
}
