// The desktop page (demo/index.html, the site's front page): a box that opens as a computer. The home folder (/root, with the desktop) is a
// volume in this page's IndexedDB; the rest of the system starts afresh each time (docs/volumes.md). Only the public
// API: boot(), box.enablePortals(), box.mount(), box.display.enable(), apps() and attach(el, { desktop, web }).
//
// ?lang=zh|en (default: the browser's language); #reset at the end of the address (or ?reset=1) asks, always, then empties
// the home folder; ?node=1, ?arm64=1|interp, ?net=, ?relay=, ?fetch=, &proxy=, &dns= as on the developer view (network.ts).
// ?record=<id>: set up to record a replay as a video (demo/replay): the home folder in memory, the same every time.

import { boot, indexedDbVolumeStore, type AppInfo, type H5Box, type WindowInfo } from '../src/index.ts';
import { allowRelayHosts, demoNetwork } from './network.ts';
import { recording, reserve } from './replay/layout.ts';

/** The IndexedDB database the home folder is kept in, and the volume's key. */
const HOME = 'h5box-desktop-home';
/** The Web Lock a box holds while the volume is mounted (docs/volumes.md). */
const LOCK = `h5box-volume:${HOME}`;
/** In this tab's sessionStorage, for the load that follows: "clear" was answered on the open page. Never in the address. */
const ANSWERED = 'h5box-desktop-reset-answered';

declare const __DESKTOP_ROOTFS_SHA256__: string | undefined;

const params = new URLSearchParams(location.search);
const zh = /^zh/i.test(params.get('lang') ?? navigator.language);
const lang = zh ? 'zh-CN' : 'en';
document.documentElement.lang = lang;
/** The replay column on the right (demo/replay); ?replay=0: none, the screen takes the whole page. */
const replays = params.get('replay') !== '0';
/** ?record=<id>: recording that replay (demo/replay/index.ts); the home folder is not kept, nor the welcome file written. */
const record = replays ? recording() : null;
if (record) document.documentElement.dataset.record = record;
/**
 * The programs a new desktop shows; the image's other launchers (demos of the graphics stacks, for developers) go in a folder
 * on it (launchers one folder down are launchers too, docs/desktop.md).
 */
const DESK = ['foot', 'gridcraft', 'wordcraft', 'deckcraft', 'pdfcraft', 'photocraft', 'modeling', 'cadcraft'];

/** A line about an application, where the image has it. */
const when = (name: string | undefined, line: (name: string) => string): string[] => (name ? [line(name)] : []);

const WORDS = {
  zh: {
    tagline: '一台装在浏览器里的 Linux 电脑',
    steps: ['正在启动系统…', '正在打开你的文件…', '正在准备桌面…', '马上就好…'],
    retry: '重试',
    resetAsk: '要清空这台电脑，从头开始吗？',
    resetDetail: '主文件夹和桌面上的文件都会被删掉，删掉就找不回来了。',
    resetYes: '清空，从头开始',
    resetNo: '不清空，照常打开',
    checking: '正在检查…',
    resetBusy: '这台电脑还在另一个标签页里开着，没有清空。关掉那个标签页，再试一次。',
    again: '再试一次',
    failed: '电脑没能启动，请重试。',
    unsupported: '这个浏览器打不开这台电脑。请换用新版的 Chrome、Edge 或 Firefox。',
    unsupportedWhy: '需要 WebAssembly 与共享内存（SharedArrayBuffer）。',
    insecure: '这个地址不是安全连接，电脑启动不了。',
    insecureWhy:
      '请用 https:// 开头的地址打开；在提供这个网站的那台机器上，也可以用 localhost。给网站管理员：http 的非本机地址不是安全上下文，浏览器不给跨源隔离，响应头发对了也一样。',
    isolation: '这个网站的设置不对，电脑启动不了。',
    isolationWhy:
      '给网站管理员：页面没有跨源隔离。服务器要发 Cross-Origin-Opener-Policy: same-origin 与 Cross-Origin-Embedder-Policy: require-corp 两个响应头。',
    framed: '这个页面嵌在别的网页里，没法在这里启动。请在新标签页里打开它。',
    download: (file: string) => `没能下载 ${file}，可能是网络的问题。检查一下网络，再点重试。`,
    missing: (file: string) => `服务器上没有 ${file}，这台电脑启动不了。请联系网站的管理员。`,
    full: '存不下了：浏览器给这个网站的空间用完了。之后的改动只在这一次的内存里，刷新或关掉页面就没了。点一下关掉这条提示。',
    storeFailed: '存储出错：之后的改动只在这一次的内存里，刷新或关掉页面就没了。点一下关掉这条提示。',
    notKept: '这台电脑已在另一个标签页里开着：这里的改动不会保存。点一下关掉这条提示。',
    notKeptOther: '这个浏览器不让保存文件：这里的改动刷新后就没了。点一下关掉这条提示。',
    shared: '这个浏览器没法把盒里的网页和本页隔开，所以不打开它们。请用新版的 Chrome 或 Edge。点一下关掉这条提示。',
    welcomeName: '欢迎.txt',
    samples: '示例',
    welcome: (app: (id: string) => string | undefined) => [
      '欢迎使用 h5box',
      '',
      '这是一台装在浏览器里的 Linux 电脑。里面的程序都在你自己的浏览器里运行，不在服务器上运行；关掉标签页，它就停下来。',
      '',
      '你的文件放在哪',
      '  · 主文件夹（桌面也在里面）保存在这个浏览器里，改动几秒内会自动存好，刷新页面、关掉再来都还在。',
      '    离开前如果还没存完，浏览器会先问你。',
      '  · 换一个浏览器、清除网站数据，或者用无痕窗口，看到的就是一台新电脑。',
      '  · 想从头来过：在地址栏的网址末尾加上 #reset，按回车。',
      '',
      '先试试这些',
      ...when(app('wordcraft.desktop'), (n) => `  · 双击桌面上的“${n}”，写几句话，保存到主文件夹。`),
      '  · 把电脑上的文件直接拖到桌面上。',
      '  · 在桌面空白处点右键，新建文件夹或文本文档。',
      '  · 删掉一个文件，再按 Ctrl+Z，它就回来了。',
      '  · 点左下角的开始按钮，打开“任务管理器”，看看每个程序在做什么。',
      ...when(app('foot.desktop'), (n) => `  · 双击“${n}”，输入 ls 或 python3 试试。`),
      '',
      '这个文件就是用记事本打开的：改几个字，按 Ctrl+S 保存。',
      '',
    ],
  },
  en: {
    tagline: 'A Linux computer in your browser',
    steps: ['Starting the system…', 'Opening your files…', 'Getting the desktop ready…', 'Almost there…'],
    retry: 'Try again',
    resetAsk: 'Clear this computer and start over?',
    resetDetail: 'The home folder and the files on the desktop are deleted, for good.',
    resetYes: 'Clear and start over',
    resetNo: 'Keep my files',
    checking: 'Checking…',
    resetBusy: 'This computer is still open in another tab, so nothing was cleared. Close that tab, then try again.',
    again: 'Try again',
    failed: 'The computer could not start. Please try again.',
    unsupported: 'This browser cannot run this computer. Please use a recent Chrome, Edge or Firefox.',
    unsupportedWhy: 'It needs WebAssembly and shared memory (SharedArrayBuffer).',
    insecure: 'This address is not a secure connection, so the computer cannot start.',
    insecureWhy:
      'Open it at an address that starts with https://, or at localhost on the machine that serves it. For the site\'s administrator: a page at a plain http address other than localhost is not a secure context, and browsers isolate none of those, whatever headers it is served with.',
    isolation: 'This site is not set up right, so the computer cannot start.',
    isolationWhy:
      'For the site\'s administrator: the page is not cross-origin isolated. The server must send the headers Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.',
    framed: 'This page is embedded in another page and cannot start there. Please open it in a tab of its own.',
    download: (file: string) => `${file} did not download, perhaps a network problem. Check your network, then try again.`,
    missing: (file: string) => `The server does not have ${file}, so the computer cannot start. Please contact the site's administrator.`,
    full: 'Out of space: the browser gives this site no more room. What you change from now on is only in memory: gone after a reload. Click to dismiss.',
    storeFailed: 'Storage failed: what you change from now on is only in memory: gone after a reload. Click to dismiss.',
    notKept: 'This computer is already open in another tab: what you change here is not kept. Click to dismiss.',
    notKeptOther: 'This browser does not let the site keep files: what you change here is gone after a reload. Click to dismiss.',
    shared: "This browser cannot keep the box's web pages apart from this page, so they do not open. Use a recent Chrome or Edge. Click to dismiss.",
    welcomeName: 'Welcome.txt',
    samples: 'Examples',
    welcome: (app: (id: string) => string | undefined) => [
      'Welcome to h5box',
      '',
      'This is a Linux computer that lives in your browser. Its programs run in your own browser, not on a server; close the tab and it stops.',
      '',
      'Where your files are',
      '  · The home folder (the desktop is in it) is kept in this browser: a change is stored on its own within a few seconds,',
      '    and is still here after a reload, or when you come back. Leaving before it is, the browser asks you first.',
      '  · Another browser, cleared site data or a private window give you a brand-new computer.',
      '  · To start over: add #reset to the end of the address in the address bar and press Enter.',
      '',
      'Things to try',
      ...when(app('wordcraft.desktop'), (n) => `  · Double-click "${n}" on the desktop, write a few lines and save them in the home folder.`),
      '  · Drag files from your computer straight onto the desktop.',
      '  · Right-click an empty spot of the desktop to make a new folder or text document.',
      '  · Delete a file, then press Ctrl+Z: it comes back.',
      '  · Click the start button at the bottom left and open the Task Manager to see what each program is doing.',
      ...when(app('foot.desktop'), (n) => `  · Double-click "${n}" and try ls or python3.`),
      '',
      'This file is open in the Notepad: change a few words and press Ctrl+S to save.',
      '',
    ],
  },
};
const T = zh ? WORDS.zh : WORDS.en;

const el = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const splash = el('splash');
el('tagline').textContent = T.tagline;

/** Where the start is: shown, and on the document for those who wait for it (booting, asking, ready, failed). */
function state(s: 'booting' | 'asking' | 'ready' | 'failed'): void {
  splash.dataset.state = s;
  document.documentElement.dataset.state = s;
}

function step(n: number, detail = ''): void {
  el('step').textContent = T.steps[n];
  el('detail').textContent = detail;
  // Steps done of all of them: no more is known of how far each one is.
  el('bar').style.width = `${(n / T.steps.length) * 100}%`;
}

/** Buttons under the splash's text; resolves with the one pressed. */
function choose(buttons: { text: string; primary?: boolean }[], focus = 0): Promise<number> {
  const box = el('actions');
  box.hidden = false;
  return new Promise((resolve) => {
    box.replaceChildren(
      ...buttons.map((b, i) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = b.text;
        if (b.primary) button.className = 'primary';
        button.addEventListener('click', () => {
          box.hidden = true;
          box.replaceChildren();
          resolve(i);
        });
        return button;
      }),
    );
    (box.children[focus] as HTMLElement).focus();
  });
}

/** A start that cannot go on, said as a person would. */
class Failure extends Error {
  readonly retry: boolean;
  /** A sentence more, or (technical) the error as it came. */
  readonly detail: string;
  readonly technical: boolean;
  constructor(message: string, retry: boolean, detail = '', technical = false) {
    super(message);
    this.retry = retry;
    this.detail = detail;
    this.technical = technical;
  }
}

/**
 * Why `err` stopped the start. A file of the page or the image that did not come (its URL is in the message: fetch,
 * import, a worker's script) is asked for again: not on the server (HTTP 404) is the site's to fix, else the network.
 */
async function explain(err: unknown): Promise<Failure> {
  if (err instanceof Failure) return err;
  const message = String((err as Error)?.message ?? err);
  const url = /\bhttps?:\/\/\S+?\.(?:js|h5img|wasm)\b/.exec(message)?.[0];
  if (!url) return new Failure(T.failed, true, message, true);
  const file = url.slice(url.lastIndexOf('/') + 1);
  const status = /\bHTTP (\d{3})\b/.exec(message)?.[1] ?? (await fetch(url, { method: 'HEAD', cache: 'no-store' }).then((r) => String(r.status), () => null));
  const missing = status === '404' || status === '410';
  // Not on the server: trying again does not help.
  return new Failure(missing ? T.missing(file) : T.download(file), !missing, message, true);
}

/** What the browser lacks for a box, before trying. */
function preflight(): void {
  if (typeof WebAssembly !== 'object' || typeof Atomics !== 'object') throw new Failure(T.unsupported, false, T.unsupportedWhy);
  if (!crossOriginIsolated) {
    if (window.top !== window) throw new Failure(T.framed, false);
    // A plain http address other than localhost: no header isolates it, so the headers are not what to put right.
    throw isSecureContext ? new Failure(T.isolation, false, T.isolationWhy) : new Failure(T.insecure, false, T.insecureWhy);
  }
  if (typeof SharedArrayBuffer !== 'function') throw new Failure(T.unsupported, false, T.unsupportedWhy);
}

async function fail(err: unknown): Promise<void> {
  console.error(err);
  const f = await explain(err);
  state('failed');
  el('step').textContent = f.message;
  const detail = el('detail');
  detail.replaceChildren();
  if (f.technical) {
    const code = document.createElement('code');
    code.textContent = f.detail;
    detail.append(code);
  } else detail.textContent = f.detail;
  if (f.retry) void choose([{ text: T.retry, primary: true }]).then(() => location.reload());
}

/** #reset, and whatever follows it (#reset=yes, #reset=1): all the same, a question. */
const RESET_HASH = /^#reset(?:=.*)?$/;
/** A parameter of the query that is the reset's (reset=1, or reset with another value, which goes with it). */
const isResetParam = (part: string): boolean => new URLSearchParams(part).has('reset');

/** Whether the address asks to start over: #reset at its end, or ?reset=1. Nothing in it says it was answered. */
function resetAsked(): boolean {
  return RESET_HASH.test(location.hash) || new URLSearchParams(location.search).get('reset') === '1';
}

/** Takes the reset out of the address, so that a reload does not do it again; the rest of it (?net=…) stays as it was written. */
function forgetReset(): void {
  const parts = location.search.slice(1).split('&');
  const kept = parts.filter((p) => !isResetParam(p));
  const hash = RESET_HASH.test(location.hash);
  if (kept.length === parts.length && !hash) return;
  const rest = kept.join('&');
  const search = kept.length === parts.length ? location.search : rest ? `?${rest}` : '';
  history.replaceState(history.state, '', `${location.pathname}${search}${hash ? '' : location.hash}`);
}

/**
 * "Clear" answered on the open page, for the load that follows it: in this tab's sessionStorage, read once. Where that
 * cannot be used, it is not kept: the load asks again.
 */
const answered = {
  set(): void {
    try {
      sessionStorage.setItem(ANSWERED, '1');
    } catch {}
  },
  take(): boolean {
    try {
      const yes = sessionStorage.getItem(ANSWERED) === '1';
      sessionStorage.removeItem(ANSWERED);
      return yes;
    } catch {
      return false;
    }
  },
};

/** Asks whether to clear the computer, on the splash. */
async function ask(): Promise<boolean> {
  state('asking');
  el('step').textContent = T.resetAsk;
  el('detail').textContent = T.resetDetail;
  return (await choose([{ text: T.resetNo }, { text: T.resetYes, primary: true }], 0)) === 1;
}

/**
 * Deletes the home folder's database, holding the volume's lock meanwhile; false, deleting nothing, while a page has
 * it mounted (another tab). A page just reloaded lets go of it within moments: it is waited for 3 s, as a mount does.
 */
async function empty(): Promise<boolean> {
  const remove = () =>
    new Promise<true>((resolve, reject) => {
      const r = indexedDB.deleteDatabase(HOME);
      r.onsuccess = () => resolve(true);
      r.onerror = () => reject(r.error);
    });
  if (!navigator.locks) return remove();
  return navigator.locks.request(LOCK, { signal: AbortSignal.timeout(3000) }, remove).catch((err: DOMException) => {
    if (err.name === 'TimeoutError') return false;
    throw err;
  });
}

/** The reset the address asks for, before the box starts: asks (unless answered on the page before), then empties the home folder. */
async function reset(yes: boolean): Promise<void> {
  if (yes || (await ask())) {
    for (;;) {
      state('booting');
      el('step').textContent = T.checking;
      el('detail').textContent = '';
      if (await empty()) break;
      state('failed');
      el('step').textContent = T.resetBusy;
      if ((await choose([{ text: T.resetNo }, { text: T.again, primary: true }], 1)) === 0) break;
    }
  }
  forgetReset();
}

let notices = 0;
/** Says `text` on top until clicked; returns what takes it away (unless another took its place). */
function notice(text: string): () => void {
  const n = el('notice');
  const mine = ++notices;
  n.textContent = text;
  n.hidden = false;
  n.addEventListener('click', () => (n.hidden = true), { once: true });
  return () => void (notices === mine && (n.hidden = true));
}

/**
 * Whether this browser keeps the box's pages apart from this page, whose origin they share without a frame: the
 * portals' documents carry a Document-Isolation-Policy (docs/browser.md), which only some browsers honour. A portal
 * address nothing listens on still answers with a document of the box (its error); reaching that document from here
 * means they are not kept apart. Asked once, when the first page of the box is to open.
 */
function keptApart(box: H5Box): Promise<boolean> {
  const url = box.portalUrl?.(1);
  if (!url) return Promise.resolve(false);
  return new Promise((resolve) => {
    const probe = document.createElement('iframe');
    probe.hidden = true;
    const done = (apart: boolean): void => {
      clearTimeout(late);
      probe.remove();
      resolve(apart);
    };
    const late = setTimeout(() => done(false), 10_000);
    probe.onload = () => {
      let reached: boolean;
      try {
        reached = probe.contentDocument !== null;
      } catch {
        reached = false;
      }
      done(!reached);
    };
    probe.src = url;
    document.body.append(probe);
  });
}

/** The welcome file, on the desktop of a new home folder (the image's tour for the terminal page left out). */
async function welcome(box: H5Box, apps: AppInfo[]): Promise<void> {
  for (const file of ['/root/README.txt', '/root/demo.sh']) await box.remove(file).catch(() => {});
  const name = (id: string): string | undefined => apps.find((a) => a.id === id)?.name;
  await box.createDirectory('/root/Desktop', { recursive: true });
  await box.writeFile(`/root/Desktop/${T.welcomeName}`, T.welcome(name).join('\n'));
}

/** The launchers of a new desktop that are not DESK's go in a folder of examples on it. */
async function samples(box: H5Box): Promise<void> {
  const keep = DESK.map((n) => `! -name '${n}.desktop'`).join(' ');
  const dir = `/root/Desktop/${T.samples}`;
  const r = await box.exec(`set -- $(find /root/Desktop -mindepth 1 -maxdepth 1 -name '*.desktop' ${keep}); [ $# = 0 ] || { mkdir -p '${dir}' && mv "$@" '${dir}/'; }`);
  if (r.exitCode !== 0) console.warn('the examples folder:', r.stderr);
}

/**
 * Keeps what the user has not stored: leaving asks first while the home folder has changes not committed or a notepad
 * window is not saved (its title starts with ●). A commit that fails is said on the notice while it lasts: the status is
 * asked for only while there are changes waiting. #reset added to the address asks, with no reload; "clear" is kept for
 * the next load of this tab only (sessionStorage), which reloads to clear (the box lets go of the volume as the page goes).
 */
function watch(box: H5Box, kept: boolean): void {
  let windows: WindowInfo[] = [];
  box.display.onWindows((w) => (windows = w));
  let leaving = false;
  addEventListener('beforeunload', (ev) => {
    if (!leaving && (box.volumesPending || windows.some((w) => w.kind === 'notepad' && w.title.startsWith('●')))) ev.preventDefault();
  });
  if (kept) {
    let said: (() => void) | null = null;
    setInterval(async () => {
      if (!box.volumesPending && !said) return;
      const { error } = await box.volumeStatus('/root').catch(() => ({ error: null }));
      if (error && !said) said = notice(/QuotaExceededError/.test(error) ? T.full : T.storeFailed);
      else if (!error && said) said = (said(), null);
    }, 2000);
  }
  const resetNow = async (): Promise<void> => {
    if (!resetAsked() || (splash.isConnected && !splash.classList.contains('gone'))) return;
    splash.classList.remove('gone');
    document.body.append(splash);
    if (await ask()) {
      leaving = true;
      answered.set();
      location.reload();
      return;
    }
    forgetReset();
    state('ready');
    splash.remove();
  };
  addEventListener('hashchange', () => void resetNow());
  void resetNow();
}

async function main(): Promise<void> {
  // Taken at every load, so that it is never left for a later one.
  const yes = answered.take();
  if (resetAsked()) await reset(yes);
  // The replay column (demo/replay): its room is kept now, so that the desktop is drawn once at its size; ?replay=0: none.
  if (replays) reserve();
  preflight();
  step(0);
  const { relay, network } = demoNetwork(params, false);
  // preload: the page shows the desktop, so its scripts and painter are asked for while the box starts.
  // serial: a serial device the user connected before (the launcher's "Connect a serial device…") is /dev/ttyUSB0 again.
  // ?node=1: node and npm run (jsExecutables), as on the developer view; off unless asked for: Node.js on a page is not sandboxed.
  const jsExecutables = params.get('node') === '1';
  // ?arm64=1 / ?arm64=interp: AArch64 Linux executables run (translated or interpreted; docs/arm64-jit.md), off by default.
  const arm64Param = params.get('arm64');
  const arm64 = arm64Param === '1' ? true : arm64Param === 'interp' ? { jit: false } : undefined;
  const rootfsSha256 = typeof __DESKTOP_ROOTFS_SHA256__ === 'string' && __DESKTOP_ROOTFS_SHA256__ ? __DESKTOP_ROOTFS_SHA256__ : undefined;
  const box = await boot({ rootfs: new URL('../desktop.h5img', import.meta.url), rootfsSha256, network, preload: 'desktop', serial: true, jsExecutables, arm64 });
  allowRelayHosts(box, relay);
  box.onLog((level, message) => {
    if (level === 'warn' || level === 'error') console.warn(`[kernel] ${message}`);
  });
  // For the browser's console (and tests), as on the developer view.
  Object.assign(window, { h5box: box });
  // The desktop's browser and the box's application windows show the box's own pages through portals (docs/browser.md);
  // registered while the home folder and the desktop are got ready, waited for before the desktop is drawn.
  const portals = box
    .enablePortals({ serviceWorkerUrl: new URL('../portal.sw.js', import.meta.url) })
    .catch((err: unknown) => console.warn('portals are unavailable:', err));

  step(1);
  let kept = !record;
  try {
    if (kept) await box.mount('/root', { type: 'volume', store: indexedDbVolumeStore(HOME), key: HOME });
  } catch (err) {
    kept = false;
    const code = (err as { code?: string }).code;
    if (code !== 'EBUSY') console.warn('the home folder is not kept:', err);
    notice(code === 'EBUSY' ? T.notKept : T.notKeptOther);
  }
  // A new home folder: the display gives it the image's desktop (/etc/skel/Desktop) when it first lists the applications.
  const fresh = !(await box.exists('/root/Desktop'));

  // Recorded in a browser without a graphics card, Image Editor would take its CPU path on the software GPU, with a dialog over
  // the picture saying so (docs/toolchain-rust.md): the home folder's own entry for it keeps the GPU (read before the
  // applications are first listed).
  if (record) {
    const entry = '/root/.local/share/applications/photocraft.desktop';
    await box.exec(`mkdir -p "$(dirname ${entry})" && sed 's/^Exec=/Exec=env PHOTOCRAFT_FORCE_GPU=1 /' /usr/share/applications/photocraft.desktop > ${entry}`);
  }

  step(2);
  await box.display.enable();
  step(3);
  if (fresh && !record) {
    const apps = (await box.display.apps({ lang })).filter((a) => !a.noDisplay && !a.desktop);
    await samples(box);
    await welcome(box, apps);
  }

  await portals;
  // The box's pages (the desktop's browser, its programs' windows) open only where this browser keeps them apart from this page.
  let apart: Promise<boolean> | null = null;
  const links = async (): Promise<boolean> => {
    const yes = await (apart ??= keptApart(box));
    if (!yes) notice(T.shared);
    return yes;
  };
  await box.display.attach(el('screen'), { desktop: { lang }, web: { links } });
  // Bounded wait for desktop app icons to load & decode (avoiding NO_ICON placeholder flashes under short splash fade),
  // ensuring at least two animation frames after decode so the browser commits a painted frame before fading the splash.
  const host = el('screen').firstElementChild as (Element & { h5boxDesktop?: { listed?: number; drawn?: number } }) | null;
  let waitedDrawn = false;
  let iconWait: ReturnType<typeof setTimeout> | undefined;
  if (host?.h5boxDesktop?.listed && !host.h5boxDesktop.drawn) {
    waitedDrawn = true;
    await new Promise<void>((resolve) => {
      let done = false;
      let raf = 0;
      const finish = (): void => {
        if (done) return;
        done = true;
        cancelAnimationFrame(raf);
        clearTimeout(iconWait);
        resolve();
      };
      const check = (): void => {
        if (done || host.h5boxDesktop?.drawn) finish();
        else raf = requestAnimationFrame(check);
      };
      iconWait = setTimeout(finish, 150);
      raf = requestAnimationFrame(check);
    });
  } else {
    const imgs = [...(host?.shadowRoot?.querySelectorAll('.desk img') ?? [])] as HTMLImageElement[];
    await Promise.race([
      Promise.all(imgs.map((i) => i.decode().catch(() => {}))),
      new Promise<void>((r) => (iconWait = setTimeout(r, 150))),
    ]).finally(() => clearTimeout(iconWait));
  }
  await new Promise((r) => (waitedDrawn ? requestAnimationFrame(r) : requestAnimationFrame(() => requestAnimationFrame(r))));
  el('bar').style.width = '100%';
  state('ready');
  splash.classList.add('gone');
  const gone = (): void => {
    if (!splash.classList.contains('gone')) return;
    splash.removeEventListener('transitionend', onFadeEnd);
    splash.remove();
  };
  const onFadeEnd = (ev: TransitionEvent): void => {
    if (ev.target === splash && ev.propertyName === 'opacity') gone();
  };
  splash.addEventListener('transitionend', onFadeEnd);
  setTimeout(gone, 400);
  if (!record) watch(box, kept);
  // replay.js: the replay column, with h5box/agent's tools in it; loaded now that the desktop is up, not with this page's script.
  if (replays) {
    type Replay = typeof import('./replay/index.ts');
    void (import(new URL('./replay.js', import.meta.url).href) as Promise<Replay>)
      .then((m) => m.mount(box, { host: el('replay'), screen: el('screen'), record }))
      .catch((err: unknown) => console.warn('the replays are unavailable:', err));
  }
}

main().catch(fail);
