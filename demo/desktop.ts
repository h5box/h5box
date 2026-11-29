// The desktop page (demo/index.html, the site's front page): a box that opens as a computer. The home folder (/root, with the desktop) is a
// volume in this page's IndexedDB; the rest of the system starts afresh each time (docs/volumes.md). Only the public
// API: boot(), box.mount(), box.display.enable(), apps() and attach(el, { desktop }).
//
// ?lang=zh|en (default: the browser's language); ?reset=1 asks, then empties the home folder; ?net=, ?relay=, ?fetch=,
// &proxy=, &dns= as on the developer view (network.ts).

import { boot, indexedDbVolumeStore, type AppInfo, type H5Box } from '../src/index.ts';
import { allowRelayHosts, demoNetwork } from './network.ts';

/** The IndexedDB database the home folder is kept in, and the volume's key. */
const HOME = 'h5box-desktop-home';

const params = new URLSearchParams(location.search);
const zh = /^zh/i.test(params.get('lang') ?? navigator.language);
const lang = zh ? 'zh-CN' : 'en';
document.documentElement.lang = lang;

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
    resetBlocked: '这台电脑还在另一个标签页里开着。关掉那个标签页，再点重试。',
    failed: '电脑没能启动，请重试。',
    unsupported: '这个浏览器打不开这台电脑。请换用新版的 Chrome、Edge 或 Firefox。',
    unsupportedWhy: '需要 WebAssembly 与共享内存（SharedArrayBuffer）。',
    isolation: '这个网站的设置不对，电脑启动不了。',
    isolationWhy:
      '给网站管理员：页面没有跨源隔离。服务器要发 Cross-Origin-Opener-Policy: same-origin 与 Cross-Origin-Embedder-Policy: require-corp 两个响应头。',
    framed: '这个页面嵌在别的网页里，没法在这里启动。请在新标签页里打开它。',
    download: (file: string) => `有个文件没下载下来（${file}）。检查一下网络，再点重试。`,
    notKept: '这台电脑已在另一个标签页里开着：这里的改动不会保存。点一下关掉这条提示。',
    notKeptOther: '这个浏览器不让保存文件：这里的改动刷新后就没了。点一下关掉这条提示。',
    welcomeName: '欢迎.txt',
    welcome: (app: (id: string) => string | undefined) => [
      '欢迎使用 h5box',
      '',
      '这是一台装在浏览器里的 Linux 电脑。里面的程序都在你自己的浏览器里运行，不经过任何服务器；关掉标签页，它就停下来。',
      '',
      '你的文件放在哪',
      '  · 主文件夹（桌面也在里面）保存在这个浏览器里，刷新页面、关掉再来都还在。',
      '  · 换一个浏览器、清除网站数据，或者用无痕窗口，看到的就是一台新电脑。',
      '  · 想从头来过：在网址后面加上 ?reset=1 再打开。',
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
    resetBlocked: 'This computer is still open in another tab. Close that tab, then try again.',
    failed: 'The computer could not start. Please try again.',
    unsupported: 'This browser cannot run this computer. Please use a recent Chrome, Edge or Firefox.',
    unsupportedWhy: 'It needs WebAssembly and shared memory (SharedArrayBuffer).',
    isolation: 'This site is not set up right, so the computer cannot start.',
    isolationWhy:
      'For the site\'s administrator: the page is not cross-origin isolated. The server must send the headers Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.',
    framed: 'This page is embedded in another page and cannot start there. Please open it in a tab of its own.',
    download: (file: string) => `A file did not download (${file}). Check your network, then try again.`,
    notKept: 'This computer is already open in another tab: what you change here is not kept. Click to dismiss.',
    notKeptOther: 'This browser does not let the site keep files: what you change here is gone after a reload. Click to dismiss.',
    welcomeName: 'Welcome.txt',
    welcome: (app: (id: string) => string | undefined) => [
      'Welcome to h5box',
      '',
      'This is a Linux computer that lives in your browser. Its programs run in your own browser, not on a server; close the tab and it stops.',
      '',
      'Where your files are',
      '  · The home folder (the desktop is in it) is kept in this browser: it is still here after a reload, or when you come back.',
      '  · Another browser, cleared site data or a private window give you a brand-new computer.',
      '  · To start over: add ?reset=1 to the address and open it.',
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

/** Why `err` stopped the start. */
function explain(err: unknown): Failure {
  if (err instanceof Failure) return err;
  const message = String((err as Error)?.message ?? err);
  // A file of the page or the image that did not come (its URL is in the message: fetch, import, a worker's script).
  const file = /([\w.-]+\.(?:js|h5img|wasm))\b/.exec(message)?.[1];
  if (file || /fetch|network|load/i.test(message)) return new Failure(T.download(file ?? message), true, message, true);
  return new Failure(T.failed, true, message, true);
}

/** What the browser lacks for a box, before trying. */
function preflight(): void {
  if (typeof WebAssembly !== 'object' || typeof Atomics !== 'object') throw new Failure(T.unsupported, false, T.unsupportedWhy);
  if (!crossOriginIsolated) throw window.top !== window ? new Failure(T.framed, false) : new Failure(T.isolation, true, T.isolationWhy);
  if (typeof SharedArrayBuffer !== 'function') throw new Failure(T.unsupported, false, T.unsupportedWhy);
}

function fail(err: unknown): void {
  const f = explain(err);
  console.error(err);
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

/** Drops a parameter from the address, so that a reload does not do it again. */
function forget(name: string): void {
  const url = new URL(location.href);
  url.searchParams.delete(name);
  history.replaceState(history.state, '', url);
}

/** ?reset=1: asks, then deletes the home folder's database. */
async function reset(): Promise<void> {
  state('asking');
  el('step').textContent = T.resetAsk;
  el('detail').textContent = T.resetDetail;
  const yes = (await choose([{ text: T.resetNo }, { text: T.resetYes, primary: true }], 0)) === 1;
  state('booting');
  if (yes) {
    await new Promise<void>((resolve, reject) => {
      const r = indexedDB.deleteDatabase(HOME);
      r.onsuccess = () => resolve();
      r.onerror = () => reject(r.error);
      // Still open in another tab: the retry asks again.
      r.onblocked = () => reject(new Failure(T.resetBlocked, true));
    });
  }
  forget('reset');
}

function notice(text: string): void {
  const n = el('notice');
  n.textContent = text;
  n.hidden = false;
  n.addEventListener('click', () => (n.hidden = true), { once: true });
}

/** The welcome file, on the desktop of a new home folder (the image's tour for the terminal page left out). */
async function welcome(box: H5Box, apps: AppInfo[]): Promise<void> {
  for (const file of ['/root/README.txt', '/root/demo.sh']) await box.remove(file).catch(() => {});
  const name = (id: string): string | undefined => apps.find((a) => a.id === id)?.name;
  await box.createDirectory('/root/Desktop', { recursive: true });
  await box.writeFile(`/root/Desktop/${T.welcomeName}`, T.welcome(name).join('\n'));
}

async function main(): Promise<void> {
  if (params.get('reset') === '1') await reset();
  preflight();
  step(0);
  const { relay, network } = demoNetwork(params, false);
  const box = await boot({ rootfs: new URL('../desktop.h5img', import.meta.url), network });
  allowRelayHosts(box, relay);
  box.onLog((level, message) => {
    if (level === 'warn' || level === 'error') console.warn(`[kernel] ${message}`);
  });
  // For the browser's console (and tests), as on the developer view.
  Object.assign(window, { h5box: box });

  step(1);
  try {
    await box.mount('/root', { type: 'volume', store: indexedDbVolumeStore(HOME), key: HOME });
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== 'EBUSY') console.warn('the home folder is not kept:', err);
    notice(code === 'EBUSY' ? T.notKept : T.notKeptOther);
  }
  // A new home folder: the display gives it the image's desktop (/etc/skel/Desktop) when it first lists the applications.
  const fresh = !(await box.exists('/root/Desktop'));

  step(2);
  await box.display.enable();
  const apps = (await box.display.apps({ lang })).filter((a) => !a.noDisplay && !a.desktop);
  step(3);
  if (fresh) await welcome(box, apps);

  await box.display.attach(el('screen'), { desktop: { lang } });
  // The desktop lists the applications as it is attached, then draws: once this list is back, so is the desktop's.
  await box.display.apps({ lang });
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  el('bar').style.width = '100%';
  state('ready');
  splash.classList.add('gone');
  splash.addEventListener('transitionend', () => splash.remove(), { once: true });
  setTimeout(() => splash.remove(), 1000);
}

main().catch(fail);
