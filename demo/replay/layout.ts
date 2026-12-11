// Where the replay column goes (demo/replay): the room the page keeps for it on the right of the screen, as --side on <html>, which
// demo/index.html takes off #screen. Shared by the desktop page (set before the desktop is drawn, so that it is drawn once at its size)
// and the column (replay.js, loaded when the desktop is up).

/** localStorage: 'open' or 'closed', as the visitor last left the column. */
export const SIDE_KEY = 'h5box-replay-side';
/** The open column's width, and the closed one's (a rail with the button that opens it), in CSS pixels. */
export const SIDE_W = 380;
export const RAIL_W = 44;

/** Wide enough to give the column room beside the screen; narrower, the open column lies over the screen. */
export const roomy = (): boolean => innerWidth >= 960;

/** Whether the column is open: as left; the first time, open where there is room. */
export function sideOpen(): boolean {
  let kept: string | null = null;
  try {
    kept = localStorage.getItem(SIDE_KEY);
  } catch {
    // Storage refused: as the first time.
  }
  return kept ? kept === 'open' : roomy();
}

/** Keeps the room on the right for the column, open or closed. */
export function reserve(open = sideOpen()): void {
  document.documentElement.style.setProperty('--side', `${open && roomy() ? SIDE_W : RAIL_W}px`);
}
