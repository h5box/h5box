// The desktop browser application (dist/desktop.browser.js, docs/browser.md):
// a shell-drawn window loaded lazily when the user opens the browser or when a
// headed Playwright session opens a tab. Displays tabs, an address bar showing
// logical box URLs (http://localhost:<port>/...), back/forward/reload/close tab
// controls, and hosts headed tab iframes inside a single stage element (never
// re-parented, switched via visibility/z-index so tabs keep state and timers).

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
  layout(w: ScreenWindow, whole: boolean): void;
  focus(): void;
  capture(width: number, height: number): Promise<Uint8Array | null>;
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

export const BROWSER_STYLE = `
.br { position: absolute; display: grid; grid-template: 32px 36px minmax(0, 1fr) / minmax(0, 1fr); overflow: hidden; background: var(--f-bg); color: var(--f-fg); font: 13px/1.3 var(--f-font); cursor: default; }
.br-tabs { display: flex; align-items: stretch; gap: 2px; padding: 3px 4px 0; background: var(--f-pane); border-bottom: 1px solid var(--f-line); overflow-x: auto; scrollbar-width: none; }
.br-tabs::-webkit-scrollbar { display: none; }
.br-tab { flex: 0 1 180px; min-width: 72px; display: flex; align-items: center; gap: 6px; padding: 0 6px 0 10px; border: 0; border-radius: 5px 5px 0 0; background: transparent; color: var(--f-dim); font: inherit; cursor: pointer; text-align: left; }
.br-tab:hover { background: var(--f-hover); color: var(--f-fg); }
.br-tab[aria-selected="true"] { background: var(--f-bar); color: var(--f-fg); }
.br-tab-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--f-accent); }
.br-tab-t { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.br-x { flex: none; width: 18px; height: 18px; border: 0; border-radius: 3px; background: transparent; color: inherit; font: 14px/1 sans-serif; cursor: pointer; display: grid; place-items: center; padding: 0; }
.br-x:hover { background: rgb(255 255 255 / 16%); }
.br-add { flex: none; width: 26px; margin: 2px 0 3px; border: 0; border-radius: 4px; background: transparent; color: var(--f-dim); font: 16px/1 sans-serif; cursor: pointer; display: grid; place-items: center; }
.br-add:hover { background: var(--f-hover); color: var(--f-fg); }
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

  const tabBar = doc.createElement('div');
  tabBar.className = 'br-tabs';
  tabBar.setAttribute('role', 'tablist');

  const addBtn = doc.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'br-add';
  addBtn.textContent = '+';
  addBtn.title = words.newTab;
  addBtn.setAttribute('aria-label', words.newTab);
  tabBar.append(addBtn);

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

  root.append(tabBar, bar, stage);
  h.shell.own(root);

  let hostApi: BrowserHostApi | null = null;
  let detachHost: (() => void) | null = null;
  let state: BrowserUiState = { tabs: [], activeTabId: null };
  let errorBanner: string | null = null;
  let lastTitle = '';
  let removed = false;

  const activeTab = (): BrowserUiTab | undefined => state.tabs.find((t) => t.tabId === state.activeTabId);

  function render(): void {
    const cur = activeTab();
    const frag = doc.createDocumentFragment();
    for (const t of state.tabs) {
      const btn = doc.createElement('div');
      btn.className = 'br-tab';
      btn.dataset.tab = t.tabId;
      btn.setAttribute('role', 'tab');
      btn.tabIndex = 0;
      btn.setAttribute('aria-selected', t.tabId === state.activeTabId ? 'true' : 'false');
      btn.title = t.url || t.title;
      if (t.auto) {
        const dot = doc.createElement('span');
        dot.className = 'br-tab-dot';
        btn.append(dot);
      }
      const label = doc.createElement('span');
      label.className = 'br-tab-t';
      label.textContent = t.loading ? `${t.title || t.url} …` : t.title || t.url || words.newTab;
      const x = doc.createElement('button');
      x.type = 'button';
      x.className = 'br-x';
      x.textContent = '×';
      x.title = words.closeTab;
      x.setAttribute('aria-label', words.closeTab);
      x.addEventListener('click', (ev) => {
        ev.stopPropagation();
        hostApi?.closeTab(t.tabId);
      });
      btn.addEventListener('click', () => hostApi?.selectTab(t.tabId));
      btn.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          hostApi?.selectTab(t.tabId);
        }
      });
      btn.append(label, x);
      frag.append(btn);
    }
    frag.append(addBtn);
    tabBar.replaceChildren(frag);

    backBtn.disabled = !cur?.canBack;
    fwdBtn.disabled = !cur?.canForward;
    reloadBtn.disabled = !cur;

    if (h.shell.root.activeElement !== urlInput) {
      urlInput.value = !cur || cur.url === 'about:blank' ? '' : cur.url;
    }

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
      const cur = activeTab();
      urlInput.value = !cur || cur.url === 'about:blank' ? '' : cur.url;
      urlInput.blur();
    }
  });
  urlInput.addEventListener('focus', () => urlInput.select());

  root.addEventListener(
    'pointerdown',
    () => {
      h.activate();
    },
    true,
  );

  // Attach to this box's Page Host (loads browser.host.js lazily).
  if (h.getBrowserHost) {
    void h.getBrowserHost().then(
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
    layout,
    focus: () => h.shell.focus(urlInput),
    async capture(width: number, height: number): Promise<Uint8Array | null> {
      if (!hostApi || width < 1 || height < 1) return null;
      const chromeH = Math.min(height, Math.round(68 * (height / Math.max(1, root.clientHeight || height))));
      const contentH = Math.max(1, height - chromeH);
      const tabImg = await hostApi.captureActiveTabRgba(width, contentH);
      if (!tabImg) return null;
      const canvas = doc.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      // Draw compact dark browser chrome (tab bar + toolbar) at top.
      const tabH = Math.round(chromeH * (32 / 68));
      ctx.fillStyle = '#25282e';
      ctx.fillRect(0, 0, width, tabH);
      ctx.fillStyle = '#2d3037';
      ctx.fillRect(0, tabH, width, chromeH - tabH);
      const cur = activeTab();
      ctx.fillStyle = '#1f2126';
      ctx.fillRect(Math.min(width - 8, 96), tabH + 4, Math.max(20, width - 104), Math.max(8, chromeH - tabH - 8));
      ctx.fillStyle = '#f1f3f6';
      ctx.font = `${Math.max(10, Math.round((chromeH - tabH) * 0.36))}px system-ui, sans-serif`;
      ctx.textBaseline = 'middle';
      if (cur) {
        ctx.fillText((cur.title || cur.url).slice(0, 48), 10, tabH / 2);
        ctx.fillText(cur.url.slice(0, 80), Math.min(width - 8, 104), tabH + (chromeH - tabH) / 2);
      }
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
      const out = ctx.getImageData(0, 0, width, height).data;
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength).slice();
    },
    remove() {
      removed = true;
      detachHost?.();
      detachHost = null;
      root.remove();
    },
  };
}
