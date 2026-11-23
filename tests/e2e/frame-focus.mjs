// Clicks for the browser steps that then type into a box's display, which may be in a frame on another origin.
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
