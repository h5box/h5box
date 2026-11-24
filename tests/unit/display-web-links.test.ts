// Who lets a Link's page of the box's own server, or a package's entry page (docs/app-packages.md), open in a web window
// (docs/desktop.md 网页窗口): box.display's answer to the display's ask (ServiceEvent webAsk), by attach()'s web.links,
// else by where the screen is; and attach()'s check of web. With a fake kernel link and fake screens: the display's side is display.test.ts's, the browser's the step's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BoxDisplay, type ScreenHost } from '../../src/api/display.ts';
import type { WebAsk } from '../../src/display/display.ts';

/** A box.display whose screen is `here` (this page) or in a frame, with portals or not; what it answers, by ask. */
function setup(here: boolean, portals = true) {
  const answers = new Map<number, unknown>();
  const attached: unknown[] = [];
  /** What the screens' attach() and detach() wait for (the page's side of them takes its time). */
  const gate = { attach: Promise.resolve(), detach: Promise.resolve() };
  const link = {
    call: async (method: string, op: string, ...args: unknown[]) => {
      if (method === 'display' && op === 'webAnswer') answers.set(args[0] as number, args[1]);
      return undefined;
    },
    onEvent: () => {},
    close: async () => {},
  };
  const screens: ScreenHost = {
    here,
    attach: async (_el, options) => {
      await gate.attach;
      attached.push(options);
      return { width: 800, height: 600, scale: 1, frameRate: 60, socket: '', env: {} };
    },
    detach: () => gate.detach,
    remove: () => {},
  };
  const display = new BoxDisplay(link as never, () => ({}), screens, () => (portals ? 'http://127.0.0.1:8080/__portal__/b/' : null));
  let next = 1;
  /**
   * Asks about Link `app`'s page on port 8123, path /a?b (a package `app`'s: its entry page, sub/a b.html): the ask's
   * number; its answer, once there is one.
   */
  const deliver = (app = 'notes.desktop', pkg = false): number => {
    const a: WebAsk = pkg
      ? { ask: next++, app, url: `file:///usr/share/h5box/apps/${app}/sub/a%20b.html`, path: '/sub/a%20b.html' }
      : { ask: next++, app, url: 'http://localhost:8123/a?b', port: 8123, path: '/a?b' };
    display.answerLink(a);
    return a.ask;
  };
  const wait = async (n: number): Promise<unknown> => {
    for (let i = 0; i < 50 && !answers.has(n); i++) await new Promise((r) => setTimeout(r, 1));
    return answers.get(n);
  };
  const ask = (app?: string, pkg?: boolean): Promise<unknown> => wait(deliver(app, pkg));
  const el = { nodeType: 1 } as unknown as Element;
  return { display, ask, deliver, wait, answers, gate, attached, el };
}

const refused = (errno: number, re: RegExp) => (r: unknown): boolean => {
  const x = r as { errno?: number; error?: string };
  return x?.errno === errno && re.test(x.error ?? '');
};

describe('box.display: which Link pages open in web windows (web.links)', () => {
  it("without web.links: none in this page (EACCES), each in a frame (the Portal's address)", async () => {
    const page = setup(true);
    await page.display.attach(page.el, {});
    assert.ok(refused(13, /web: \{ links \}/)(await page.ask()));
    const frame = setup(false);
    await frame.display.attach(frame.el, {});
    assert.deepEqual(await frame.ask(), { url: 'http://127.0.0.1:8080/__portal__/b/8123/a?b' });
    // Without portals: EOPNOTSUPP (in a frame; in this page it is refused first).
    const bare = setup(false, false);
    await bare.display.attach(bare.el, {});
    assert.ok(refused(95, /enablePortals/)(await bare.ask()));
  });

  it('web.links decides, in a frame too: only true opens; async; one that throws refuses; it is asked with the url, app and port', async () => {
    for (const here of [true, false]) {
      const s = setup(here);
      const asked: unknown[] = [];
      let answer: (l: { app: string }) => unknown = () => true;
      await s.display.attach(s.el, { desktop: true, web: { links: (l) => (asked.push(l), answer(l) as boolean) } });
      // The function stays with the embedder: the screen is given the rest.
      assert.deepEqual(s.attached, [{ desktop: true }]);
      assert.deepEqual(await s.ask(), { url: 'http://127.0.0.1:8080/__portal__/b/8123/a?b' });
      assert.deepEqual(asked, [{ type: 'Link', url: 'http://localhost:8123/a?b', app: 'notes.desktop', port: 8123 }]);
      answer = () => 'yes';
      assert.ok(refused(13, /web\.links does not let it open/)(await s.ask()), 'truthy is not true');
      answer = async (l) => l.app === 'notes.desktop';
      assert.deepEqual(await s.ask(), { url: 'http://127.0.0.1:8080/__portal__/b/8123/a?b' });
      assert.ok(refused(13, /does not let it open/)(await s.ask('other.desktop')));
      answer = () => {
        throw new Error('no way');
      };
      assert.ok(refused(13, /no way/)(await s.ask()));
    }
  });

  it("a package asks as a Link does, without a port: web.links tells it by its type; it opens at the package's portal", async () => {
    const page = setup(true);
    await page.display.attach(page.el, {});
    assert.ok(refused(13, /org\.example\.notes: file:.*web: \{ links \}/)(await page.ask('org.example.notes', true)));
    const frame = setup(false);
    await frame.display.attach(frame.el, {});
    assert.deepEqual(await frame.ask('org.example.notes', true), { url: 'http://127.0.0.1:8080/__portal__/b/app/org.example.notes/sub/a%20b.html' });
    const bare = setup(false, false);
    await bare.display.attach(bare.el, {});
    assert.ok(refused(95, /org\.example\.notes: .*package.*enablePortals/)(await bare.ask('org.example.notes', true)));
    for (const here of [true, false]) {
      const s = setup(here);
      const asked: unknown[] = [];
      await s.display.attach(s.el, { web: { links: (l) => (asked.push(l), l.type === 'Package') } });
      assert.deepEqual(await s.ask('org.example.notes', true), { url: 'http://127.0.0.1:8080/__portal__/b/app/org.example.notes/sub/a%20b.html' });
      assert.ok(refused(13, /does not let it open/)(await s.ask()));
      assert.deepEqual(asked, [
        { type: 'Package', url: 'file:///usr/share/h5box/apps/org.example.notes/sub/a%20b.html', app: 'org.example.notes' },
        { type: 'Link', url: 'http://localhost:8123/a?b', app: 'notes.desktop', port: 8123 },
      ]);
    }
  });

  it("an ask while attach() or detach() goes on is the screen's they end with: its web.links, not what a frame does without one", async () => {
    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
    const s = setup(false);
    let open!: () => void;
    s.gate.attach = new Promise<void>((r) => (open = r));
    const asked: string[] = [];
    const attaching = s.display.attach(s.el, { web: { links: (l) => (asked.push(l.app), false) } });
    // The display has the screen, and asks, before attach() is through here.
    const early = s.deliver();
    await tick();
    assert.equal(s.answers.get(early), undefined, 'no answer before attach() is through');
    open();
    await attaching;
    assert.ok(refused(13, /web\.links does not let it open/)(await s.wait(early)));
    assert.deepEqual(asked, ['notes.desktop']);
    // detach() going on: no answer by what a frame does without web.links; off the page, nothing opens.
    s.gate.detach = new Promise<void>((r) => (open = r));
    const detaching = s.display.detach();
    const late = s.deliver();
    await tick();
    assert.equal(s.answers.get(late), undefined, 'no answer before detach() is through');
    open();
    await detaching;
    assert.ok(refused(95, /on no page/)(await s.wait(late)));
    assert.ok(refused(95, /on no page/)(await s.ask()), 'in a frame too, a screen that is on no page opens none');
    // web.links' yes for a screen that was taken off meanwhile opens nothing on the next.
    let say!: (yes: boolean) => void;
    await s.display.attach(s.el, { web: { links: () => new Promise<boolean>((r) => (say = r)) } });
    const slow = s.deliver();
    await tick();
    await s.display.detach();
    await s.display.attach(s.el, { web: { links: () => false } });
    say(true);
    assert.ok(refused(13, /while web\.links was asked/)(await s.wait(slow)));
  });

  it("attach(): web is { links?: a function } (EINVAL); detach() forgets it; Node (no screens) is not asked", async () => {
    const s = setup(true);
    for (const web of [null, 3, { links: ['http://localhost:8123/'] }, { links: true }]) {
      await assert.rejects(s.display.attach(s.el, { web } as never), { errno: 22 }, JSON.stringify(web));
    }
    await s.display.attach(s.el, { web: { links: () => true } });
    assert.ok('url' in ((await s.ask()) as object));
    await s.display.detach();
    await s.display.attach(s.el, {});
    assert.ok(refused(13, /web: \{ links \}/)(await s.ask()), 'detach() forgot web.links');
    const answers: unknown[] = [];
    const node = new BoxDisplay({ call: async (...a: unknown[]) => answers.push(a), onEvent: () => {}, close: async () => {} } as never, () => ({}), null);
    node.answerLink({ ask: 1, app: 'a', url: 'http://localhost:1/', port: 1, path: '/' });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(answers, []);
  });
});
