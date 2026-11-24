// A wall clock that time synchronisation steps (docs/testing.md, 宿主时钟被拨): preloaded with
// H5BOX_CLOCK_STEP=<step ms>/<every ms>, Date.now(), new Date() and Date() read <step> ms further on after each
// <every> ms, at the same moments in every thread and process that inherits it:
//
//   H5BOX_CLOCK_STEP=3000/2000 node --import ./scripts/clock-step.ts --test tests/integration/syscalls.test.ts
//   H5BOX_CLOCK_STEP=10000/500 STEP_FILES=97-display-lock.mjs node --import ./scripts/clock-step.ts tests/e2e/run.mjs
//
// Node's worker threads started from a module inherit the preload (the box's kernel and processes under Node; not
// a worker of an eval'd script); the step runner also gets it in every page and frame of the browser contexts
// Playwright opens (an init script), not in their workers. The monotonic clock (performance.now(), timers) is left
// as it is, as a real step leaves it.

import { createRequire } from 'node:module';

/** What this uses of Playwright's browser types, browsers and contexts. */
interface Context {
  addInitScript(script: string): Promise<void>;
}
interface Browser {
  newContext(...args: unknown[]): Promise<Context>;
}
interface BrowserType {
  launch(...args: unknown[]): Promise<Browser>;
  launchPersistentContext(...args: unknown[]): Promise<Context>;
}

/** Steps this realm's wall clock: `step` ms further on at each multiple of `every` ms of the host clock since `from`. */
export function stepClock(step: number, every: number, from: number): void {
  const RealDate = Date;
  const realNow = RealDate.now; // wall clock: what is stepped
  const ahead = () => step * (Math.floor((performance.timeOrigin + performance.now()) / every) - Math.floor(from / every));
  const now = () => realNow() + ahead();
  const Stepped: DateConstructor = new Proxy(RealDate, {
    construct: (target, args: unknown[], newTarget: Function): object => Reflect.construct(target, args.length ? args : [now()], newTarget === Stepped ? target : newTarget),
    apply: () => new RealDate(now()).toString(),
  });
  RealDate.now = now;
  globalThis.Date = Stepped;
}

/** H5BOX_CLOCK_STEP's step and period, or null when it is not set. */
export function clockStep(spec = process.env.H5BOX_CLOCK_STEP): { step: number; every: number } | null {
  if (!spec) return null;
  const m = /^(\d+)\/([1-9]\d*)$/.exec(spec);
  if (!m) throw new Error(`H5BOX_CLOCK_STEP=${spec}: <step ms>/<every ms>, such as 3000/32000`);
  return { step: Number(m[1]), every: Number(m[2]) };
}

const given = clockStep();
if (given) {
  // Threads and child processes take the same moments to step at.
  process.env.H5BOX_CLOCK_STEP_FROM ||= String(Math.floor(performance.timeOrigin + performance.now()));
  const from = Number(process.env.H5BOX_CLOCK_STEP_FROM);
  stepClock(given.step, given.every, from);
  let playwright: Record<'chromium' | 'firefox' | 'webkit', BrowserType> | null = null;
  try {
    // As the step runner finds it (it is not a dependency of this package).
    playwright = createRequire(new URL('../tests/e2e/run.mjs', import.meta.url))('playwright');
  } catch {}
  if (playwright) {
    const script = `(${stepClock})(${given.step}, ${given.every}, ${from});`;
    const stepped = async (context: Context) => (await context.addInitScript(script), context);
    for (const type of [playwright.chromium, playwright.firefox, playwright.webkit]) {
      const launch = type.launch.bind(type);
      type.launch = async (...args) => {
        const browser = await launch(...args);
        const newContext = browser.newContext.bind(browser);
        // newPage() opens its context with this too.
        browser.newContext = async (...a) => stepped(await newContext(...a));
        return browser;
      };
      const persistent = type.launchPersistentContext.bind(type);
      type.launchPersistentContext = async (...args) => stepped(await persistent(...args));
    }
  }
}
