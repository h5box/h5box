// The desktop browser application (dist/desktop.browser.js, docs/browser.md):
// a shell-drawn window loaded lazily when the user opens the browser or when a
// headed Playwright session opens a tab. Displays tabs (in its frame's title bar,
// Shell.title), an address bar showing logical box URLs (http://localhost:<port>/...),
// back/forward/reload/close tab controls, and hosts headed tab iframes inside a
// single stage element (never re-parented, switched via visibility/z-index so tabs
// keep state and timers).

import type { BrowserHostApi, BrowserUiState, BrowserUiTab } from '../browser/host.ts';
import type { FileShell } from './files/shell.ts';
import type { PageWord, ScreenWindow } from './screen.ts';

export interface BrowserWindowHost {
  shell: FileShell;
  box: HTMLElement;
  window: ScreenWindow;
  whole: boolean;
  send(m: PageWord): void;
  activate(): void;
  getBrowserHost?: () => Promise<BrowserHostApi>;
}

export interface BrowserWindow {
  readonly el: HTMLElement;
  /** The tabs and the button for a new one: in its frame's title bar (Shell.title, through the desktop). */
  readonly title: HTMLElement;
  layout(w: ScreenWindow, whole: boolean): void;
  focus(): void;
  /** Its picture, `width` x `height` with `top` rows of its title bar over it (the frame's: its tabs). */
  capture(width: number, height: number, top?: number): Promise<Uint8Array | null>;
  remove(): void;
}

interface BrowserWords {
  title: string;
  newTab: string;
  closeTab: string;
  back: string;
  forward: string;
  reload: string;
  address: string;
  placeholder: string;
  crashed: string;
  noHost: string;
}

const WORDS: Record<'zh' | 'en', BrowserWords> = {
  zh: {
    title: '浏览器',
    newTab: '新建标签页',
    closeTab: '关闭标签页',
    back: '后退',
    forward: '前进',
    reload: '刷新',
    address: '地址栏',
    placeholder: '输入盒内地址，如 http://localhost:5173/',
    crashed: '页面无响应，已停止该渲染进程。点击“刷新”重新载入。',
    noHost: '浏览器宿主页未接上。',
  },
  en: {
    title: 'Browser',
    newTab: 'New tab',
    closeTab: 'Close tab',
    back: 'Back',
    forward: 'Forward',
    reload: 'Reload',
    address: 'Address bar',
    placeholder: 'Enter a box URL, e.g. http://localhost:5173/',
    crashed: 'Page unresponsive; the renderer process was stopped. Click Reload to restart.',
    noHost: 'Browser host is not available in this context.',
  },
};

/** The toolbar's height (CSS pixels): the window's first row. */
const BAR = 36;

// The tabs are in the frame's title bar, its colours theirs but the active tab's (the toolbar's: it runs into it).
export const BROWSER_STYLE = `
.br { position: absolute; display: grid; grid-template: ${BAR}px minmax(0, 1fr) / minmax(0, 1fr); overflow: hidden; background: var(--f-bg); color: var(--f-fg); font: 13px/1.3 var(--f-font); cursor: default; }
.br-tabs { display: flex; align-items: end; height: 100%; }
.br-list { display: flex; gap: 2px; min-width: 0; height: 26px; overflow-x: auto; scrollbar-width: none; }
.br-list::-webkit-scrollbar { display: none; }
.br-tab, .br-add { pointer-events: auto; cursor: default; }
.br-tab { flex: 0 1 auto; width: 180px; min-width: 72px; box-sizing: border-box; display: flex; align-items: center; gap: 6px; padding: 0 6px 0 10px; border-radius: 6px 6px 0 0; }
.br-tab:hover { background: rgb(255 255 255 / 8%); }
.br-tab[aria-selected="true"] { background: var(--f-bar); color: var(--f-fg); }
.br-tab:focus-visible { outline: 2px solid var(--f-accent); outline-offset: -2px; }
.br-tab-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--f-accent); }
.br-tab-t { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.br-x { flex: none; width: 18px; height: 18px; border-radius: 3px; font: 14px/1 sans-serif; }
.br-x:hover { background: rgb(255 255 255 / 16%); }
.br-add { flex: none; width: 26px; height: 24px; margin: 0 0 1px 2px; font: 16px/1 sans-serif; }
.br-add:hover { background: rgb(255 255 255 / 14%); }
.br-bar { display: flex; align-items: center; gap: 4px; padding: 4px 6px; background: var(--f-bar); border-bottom: 1px solid var(--f-line); }
.br-btn { flex: none; width: 28px; height: 26px; border: 0; border-radius: 4px; background: transparent; color: var(--f-fg); font: 15px/1 sans-serif; cursor: pointer; display: grid; place-items: center; padding: 0; }
.br-btn:hover:not(:disabled) { background: var(--f-hover); }
.br-btn:disabled { opacity: 0.35; cursor: default; }
.br-url { flex: 1; min-width: 0; height: 26px; box-sizing: border-box; padding: 0 10px; border: 1px solid var(--f-line); border-radius: 13px; background: var(--f-bg); color: var(--f-fg); font: 12.5px/1 var(--f-font); outline: none; user-select: text; -webkit-user-select: text; cursor: text; }
.br-url:focus { border-color: var(--f-accent); }
.br-stage { position: relative; min-height: 0; background: #fff; overflow: hidden; }
.br:not(.focused) .br-stage > iframe, .held .br-stage > iframe, .away .br-stage > iframe { pointer-events: none; }
.br-notice { position: absolute; inset: 0; z-index: 4; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px; background: #fff; color: #1f2328; text-align: center; }
.br-notice[hidden] { display: none; }
.br-notice p { margin: 0; max-width: 440px; font-size: 13.5px; line-height: 1.5; }
.br-notice button { padding: 6px 14px; border: 1px solid #d0d7de; border-radius: 6px; background: #f6f8fa; color: #1f2328; font: inherit; cursor: pointer; }
.br-notice button:hover { background: #eaeef2; }
`;

function normalizeInputUrl(raw: string): string {
  const s = raw.trim();
  if (!s || s === 'about:blank') return 'about:blank';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return s;
  return `http://${s}`;
}

export function createBrowserWindow(h: BrowserWindowHost): BrowserWindow {
  const doc = h.box.ownerDocument;
  const words = WORDS[/^zh\b/i.test(h.shell.lang) ? 'zh' : 'en'];

  const root = doc.createElement('div');
  root.className = 'br';
  root.dataset.browser = '1';

  // In the frame's title bar: the tabs, then the button for a new one.
  const strip = doc.createElement('div');
  strip.className = 'br-tabs';
  const tabList = doc.createElement('div');
  tabList.className = 'br-list';
  tabList.setAttribute('role', 'tablist');

  const addBtn = doc.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'br-add';
  addBtn.textContent = '+';
  addBtn.title = words.newTab;
  addBtn.setAttribute('aria-label', words.newTab);
  strip.append(tabList, addBtn);

  const bar = doc.createElement('div');
  bar.className = 'br-bar';

  const mkBtn = (cls: string, icon: string, label: string): HTMLButtonElement => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = `br-btn ${cls}`;
    b.textContent = icon;
    b.title = label;
    b.setAttribute('aria-label', label);
    return b;
  };
  const backBtn = mkBtn('br-back', '←', words.back);
  const fwdBtn = mkBtn('br-fwd', '→', words.forward);
  const reloadBtn = mkBtn('br-reload', '↻', words.reload);
  backBtn.disabled = true;
  fwdBtn.disabled = true;

  const urlInput = doc.createElement('input');
  urlInput.type = 'text';
  urlInput.className = 'br-url';
  urlInput.placeholder = words.placeholder;
  urlInput.setAttribute('aria-label', words.address);
  urlInput.spellcheck = false;
  urlInput.autocomplete = 'off';

  bar.append(backBtn, fwdBtn, reloadBtn, urlInput);

  const stage = doc.createElement('div');
  stage.className = 'br-stage';

  const notice = doc.createElement('div');
  notice.className = 'br-notice';
  notice.hidden = true;
  const noticeText = doc.createElement('p');
  const noticeReload = doc.createElement('button');
  noticeReload.type = 'button';
  noticeReload.textContent = words.reload;
  notice.append(noticeText, noticeReload);
  stage.append(notice);

  root.append(bar, stage);
  h.shell.own(root);
  h.shell.own(strip);

  let hostApi: BrowserHostApi | null = null;
  let detachHost: (() => void) | null = null;
  let state: BrowserUiState = { tabs: [], activeTabId: null };
  let errorBanner: string | null = null;
  let lastTitle = '';
  let removed = false;

  const activeTab = (): BrowserUiTab | undefined => state.tabs.find((t) => t.tabId === state.activeTabId);
  const showUrl = (): void => {
    const cur = activeTab();
    urlInput.value = !cur || cur.url === 'about:blank' ? '' : cur.url;
  };
  // After a press on a tab or a button of the title bar: the keyboard in the address bar, which shows the active tab's
  // address (where the press left it, it could be in a tab no longer shown, or out of the window).
  const toBar = (): void => {
    showUrl();
    h.shell.focus(urlInput);
    urlInput.select();
  };

  /** Each tab's element while it is there: one with the keyboard keeps it through a render. */
  const tabEls = new Map<string, { el: HTMLElement; dot: HTMLElement; label: HTMLElement }>();
  const tabEl = (id: string): { el: HTMLElement; dot: HTMLElement; label: HTMLElement } => {
    const el = doc.createElement('div');
    el.className = 'br-tab';
    el.dataset.tab = id;
    el.setAttribute('role', 'tab');
    el.tabIndex = 0;
    const dot = doc.createElement('span');
    dot.className = 'br-tab-dot';
    const label = doc.createElement('span');
    label.className = 'br-tab-t';
    const x = doc.createElement('button');
    x.type = 'button';
    x.className = 'br-x';
    x.textContent = '×';
    x.title = words.closeTab;
    x.setAttribute('aria-label', words.closeTab);
    x.addEventListener('click', (ev) => {
      ev.stopPropagation();
      hostApi?.closeTab(id);
      toBar();
    });
    el.addEventListener('click', () => {
      const a = h.shell.root.activeElement;
      if (id !== state.activeTabId) hostApi?.selectTab(id);
      else if (a && doc.hasFocus() && (root.contains(a) || strip.contains(a))) return;
      toBar();
    });
    el.addEventListener('keydown', (ev) => {
      if (ev.target === el && (ev.key === 'Enter' || ev.key === ' ')) {
        ev.preventDefault();
        hostApi?.selectTab(id);
      }
    });
    el.append(dot, label, x);
    return { el, dot, label };
  };

  function render(): void {
    const cur = activeTab();
    // Those of closed tabs go first, so that the rest stay put (one moved would lose the keyboard).
    for (const [id, v] of tabEls) {
      if (state.tabs.some((t) => t.tabId === id)) continue;
      v.el.remove();
      tabEls.delete(id);
    }
    state.tabs.forEach((t, i) => {
      let v = tabEls.get(t.tabId);
      if (!v) tabEls.set(t.tabId, (v = tabEl(t.tabId)));
      v.el.setAttribute('aria-selected', String(t.tabId === state.activeTabId));
      v.el.title = t.url || t.title;
      v.dot.hidden = !t.auto;
      v.label.textContent = t.loading ? `${t.title || t.url} …` : t.title || t.url || words.newTab;
      if (tabList.children[i] !== v.el) tabList.insertBefore(v.el, tabList.children[i] ?? null);
    });

    backBtn.disabled = !cur?.canBack;
    fwdBtn.disabled = !cur?.canForward;
    reloadBtn.disabled = !cur;

    if (h.shell.root.activeElement !== urlInput) showUrl();

    if (errorBanner) {
      noticeText.textContent = errorBanner;
      noticeReload.hidden = true;
      notice.hidden = false;
    } else if (cur?.crashed) {
      noticeText.textContent = words.crashed;
      noticeReload.hidden = false;
      notice.hidden = false;
    } else {
      notice.hidden = true;
    }
  }

  async function navigateInput(): Promise<void> {
    if (!hostApi) return;
    const url = normalizeInputUrl(urlInput.value);
    errorBanner = null;
    try {
      let id = state.activeTabId;
      if (!id) id = await hostApi.openUserTab(url);
      else await hostApi.navigateTab(id, url);
      urlInput.blur();
    } catch (err) {
      errorBanner = String((err as Error)?.message ?? err);
      render();
    }
  }

  addBtn.addEventListener('click', () => {
    if (!hostApi) return;
    errorBanner = null;
    // The new tab's address bar, ahead of the tab (what is typed meanwhile stays).
    urlInput.value = '';
    h.shell.focus(urlInput);
    void hostApi.openUserTab('about:blank').catch((err) => {
      errorBanner = String((err as Error)?.message ?? err);
      render();
    });
  });
  backBtn.addEventListener('click', () => state.activeTabId && hostApi?.goBack(state.activeTabId));
  fwdBtn.addEventListener('click', () => state.activeTabId && hostApi?.goForward(state.activeTabId));
  reloadBtn.addEventListener('click', () => state.activeTabId && hostApi?.reloadTab(state.activeTabId));
  noticeReload.addEventListener('click', () => state.activeTabId && hostApi?.reloadTab(state.activeTabId));

  urlInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void navigateInput();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      showUrl();
      urlInput.blur();
    }
  });
  urlInput.addEventListener('focus', () => urlInput.select());

  // A press in it raises it, with the keyboard; one on the title bar's tabs and buttons leaves the keyboard where it is.
  for (const el of [root, strip]) el.addEventListener('pointerdown', () => h.activate(), true);
  strip.addEventListener('mousedown', (ev) => ev.preventDefault());

  // Attach to this box's Page Host (loads browser.host.js lazily).
  let hostReady: Promise<void> | null = null;
  if (h.getBrowserHost) {
    hostReady = h.getBrowserHost().then(
      (api) => {
        if (removed) return;
        hostApi = api;
        const attached = api.attachUi({
          stage,
          sync(next) {
            state = next;
            errorBanner = null;
            render();
          },
          setWindowTitle(title) {
            const full = title && title !== 'Browser' && title !== 'about:blank' ? `${title} — ${words.title}` : words.title;
            if (full !== lastTitle) {
              lastTitle = full;
              h.send({ type: 'title', window: h.window.id, title: full });
            }
          },
        });
        detachHost = attached.detach;
        if (!attached.pendingAutomation && api.tabsSnapshot().tabs.length === 0) {
          void api.openUserTab('about:blank').catch((err) => {
            errorBanner = String((err as Error)?.message ?? err);
            render();
          });
        }
      },
      (err) => {
        if (removed) return;
        errorBanner = String((err as Error)?.message ?? err);
        render();
      },
    );
  } else {
    errorBanner = words.noHost;
    render();
  }

  const layout = (w: ScreenWindow, whole: boolean): void => {
    Object.assign(root.style, {
      left: `${whole ? 0 : w.x}px`,
      top: `${whole ? 0 : w.y}px`,
      width: `${w.width}px`,
      height: `${w.height}px`,
    });
    root.classList.toggle('focused', w.info.focused);
  };

  h.box.append(root);
  layout(h.window, h.whole);
  render();

  return {
    el: root,
    title: strip,
    layout,
    focus: () => h.shell.focus(urlInput),
    async capture(width: number, height: number, top = 0): Promise<Uint8Array | null> {
      if (width < 1 || height < 1) return null;
      if (!hostApi && hostReady) await hostReady;
      if (removed || !hostApi) return null;
      // Output pixels a CSS pixel.
      const k = width / (root.clientWidth || width);
      const chromeH = Math.min(height, Math.round(BAR * k));
      const tabImg = await hostApi.captureActiveTabRgba(width, Math.max(1, height - chromeH));
      if (!tabImg) return null;
      const canvas = doc.createElement('canvas');
      canvas.width = width;
      canvas.height = top + height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.font = `${Math.round(12 * k)}px system-ui, sans-serif`;
      ctx.textBaseline = 'middle';
      // The title bar (the frame's): the tabs and the button for a new one where they are on the screen, in their colours.
      if (top) {
        const r = root.getBoundingClientRect();
        const box = (el: Element): [number, number, number, number] => {
          const b = el.getBoundingClientRect();
          return [(b.left - r.left) * k, top + (b.top - r.top) * k, b.width * k, b.height * k];
        };
        /** `el` within `clip` (its box, its text in its colour: from the left, or centred where it is all of it). */
        const paint = (el: Element, text: Element, clip: Element): void => {
          const style = getComputedStyle(el);
          const [x, y, w, hh] = box(text);
          ctx.save();
          ctx.beginPath();
          ctx.rect(...box(clip));
          ctx.clip();
          ctx.fillStyle = style.backgroundColor;
          ctx.fillRect(...box(el));
          ctx.fillStyle = style.color;
          ctx.textAlign = text === el ? 'center' : 'start';
          ctx.fillText(text.textContent ?? '', text === el ? x + w / 2 : x, y + hh / 2);
          ctx.restore();
        };
        ctx.fillStyle = getComputedStyle(strip.closest('.bar') ?? strip).backgroundColor;
        ctx.fillRect(0, 0, width, top);
        for (const el of tabList.children) paint(el, el.querySelector('.br-tab-t')!, tabList);
        paint(addBtn, addBtn, strip);
        ctx.translate(0, top);
      }
      // The toolbar: the address.
      ctx.fillStyle = '#2d3037';
      ctx.fillRect(0, 0, width, chromeH);
      const cur = activeTab();
      ctx.fillStyle = '#1f2126';
      ctx.fillRect(Math.min(width - 8, 96 * k), 4 * k, Math.max(20, width - 104 * k), Math.max(8, chromeH - 8 * k));
      ctx.fillStyle = '#f1f3f6';
      if (cur) ctx.fillText(cur.url.slice(0, 80), Math.min(width - 8, 104 * k), chromeH / 2);
      // Blit captured DOM pixels below chrome.
      const srcCanvas = doc.createElement('canvas');
      srcCanvas.width = tabImg.width;
      srcCanvas.height = tabImg.height;
      const srcCtx = srcCanvas.getContext('2d');
      if (!srcCtx) return null;
      const copy = new Uint8ClampedArray(tabImg.rgba.byteLength);
      copy.set(tabImg.rgba);
      srcCtx.putImageData(new ImageData(copy, tabImg.width, tabImg.height), 0, 0);
      ctx.drawImage(srcCanvas, 0, chromeH, width, height - chromeH);
      const out = ctx.getImageData(0, 0, width, top + height).data;
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength).slice();
    },
    remove() {
      removed = true;
      detachHost?.();
      detachHost = null;
      root.remove();
      strip.remove();
    },
  };
}
