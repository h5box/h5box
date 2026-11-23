// The screen kept on while a program in the box asks for it (docs/display.md, 常亮): a window shown whose program has
// an idle inhibitor (WindowInfo.inhibitsIdle), on a page that is visible. Screen Wake Lock: the page asks for the
// lock then, lets it go when no program asks any more; the browser lets it go when the page is hidden, and the page asks
// again once it is visible and a program still asks. Nothing is asked of the browser while no program asks.

/** What the browser refused, for the display's log: `blocked`, this document may never have it (not asked again). */
export type WakeRefused = (err: { name?: string; message?: string }, blocked: boolean) => void;

/** The Screen Wake Lock API, as this module uses it (lib.dom has it, an older one may not). */
interface Sentinel extends EventTarget {
  release(): Promise<void>;
}
type WakeLockApi = { request(type: 'screen'): Promise<Sentinel> };

export class ScreenWake {
  private readonly doc: Document;
  private readonly refused: WakeRefused;
  /** A program asks; the lock the browser gave, a request under way; refused (asked again at the next change: a program asks again, the page is shown again), or for good. */
  private wanted = false;
  private sentinel: Sentinel | null = null;
  private asking = false;
  private failed = false;
  private blocked = false;

  constructor(doc: Document, refused: WakeRefused) {
    this.doc = doc;
    this.refused = refused;
  }

  /** Whether a program asks for the screen to stay on. */
  want(on: boolean): void {
    if (on === this.wanted) return;
    this.wanted = on;
    this.failed = false;
    this.update();
  }

  /** The page is visible again (the browser let the lock go while it was hidden). */
  shown(): void {
    this.failed = false;
    this.update();
  }

  private update(): void {
    if (!this.wanted) {
      void this.sentinel?.release().catch(() => {});
      this.sentinel = null;
      return;
    }
    if (this.sentinel || this.asking || this.failed || this.blocked || this.doc.hidden) return;
    const api = (this.doc.defaultView?.navigator as { wakeLock?: WakeLockApi } | undefined)?.wakeLock;
    if (!api) {
      this.blocked = true;
      return this.refused({ name: 'NotSupportedError', message: 'this browser has no navigator.wakeLock' }, true);
    }
    this.asking = true;
    api.request('screen').then(
      (s) => {
        this.asking = false;
        // No program asks any more (or the page was taken away) by now.
        if (!this.wanted) return void s.release().catch(() => {});
        this.sentinel = s;
        s.addEventListener('release', () => this.sentinel === s && (this.sentinel = null));
      },
      (err: { name?: string; message?: string }) => {
        this.asking = false;
        this.failed = true;
        // A frame's permissions policy without screen-wake-lock: Chromium says so (featurePolicy); elsewhere a
        // NotAllowedError in a frame is taken for it (a refused permission is the other NotAllowedError).
        const policy = (this.doc as { featurePolicy?: { allowsFeature(f: string): boolean } }).featurePolicy;
        const view = this.doc.defaultView;
        this.blocked = err?.name === 'NotAllowedError' && (policy ? !policy.allowsFeature('screen-wake-lock') : !!view && view !== view.top);
        this.refused(err, this.blocked);
      },
    );
  }
}
