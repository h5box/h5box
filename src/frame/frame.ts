// The frame page (frame.html): a box on an origin of its own.
//
// An embedder that boots with `boot({ frame: '<URL of this page>' })` loads
// this page in a hidden iframe on another origin. Everything that runs with
// the privileges of an origin then lives here: the kernel worker, every
// process worker (JavaScript executables included), the image cache and
// the portal service worker, on an origin that holds
// nothing else. The embedder talks to the kernel through a port that this
// page hands to its kernel worker; this page itself only boots the kernel,
// puts its network policy in force and serves the portal service worker.
//
// Before it starts any worker, the page adds a Content-Security-Policy
// (protocol.ts framePolicy) that every worker started from it inherits: they
// are all started from blob: URLs. Programs in the box can then connect to
// this origin, the Wisp gateway and what the embedder listed, nothing else.
//
// Everything h5box needs is next to this page: kernel.worker.js,
// process.worker.js and portal.sw.js, and lite.worker.js, which a frame
// without shared memory starts instead of the kernel when the embedder asks
// for a lite box (BootOptions.fallback, docs/lite.md); and screen.js and
// display.worker.js, which show the box's display in this page when the
// embedder attaches it (box.display.attach(), docs/display.md): the page then
// fills the iframe, which the embedder has put into its container.

import { noSharedMemory, sharedMemoryMissing } from '../api/isolation.ts';
import type { LiteBootMessage } from '../lite/protocol.ts';
import { WorkerLink, persistHere, serializeError, type BootMessage, type FrameKernel, type FromKernelWorker } from '../api/link.ts';
import { requestCapture, servePortals, workerCaptures } from '../portal/client.ts';
import { portalPolicyError } from '../portal/protocol.ts';
import { E } from '../shared/errno.ts';
import { workerScriptUrl } from '../shared/worker-script.ts';
import type { Screen, WordClock } from '../display/page.ts';
import type { GpuStart } from '../gpu/protocol.ts';
import { playAudio } from '../api/audio.ts'; // sound
import { serveBrowser } from '../api/browser.ts';
import { PageModules, preloadModules, screenModules } from '../api/display-load.ts';
import { frameSameSite } from './site.ts';
import { FRAME_HELLO, fetchSources, framePolicy, type FrameBoot, type FrameReply, type FrameRequest, type FrameStart } from './protocol.ts';

const kernelUrl = new URL('kernel.worker.js', location.href).href;
const processUrl = new URL('process.worker.js', location.href).href;
const serviceWorkerUrl = new URL('portal.sw.js', location.href).href;
const liteWorkerUrl = new URL('lite.worker.js', location.href).href;
const pageBase = new URL('.', location.href).href;
const painterUrl = new URL('display.worker.js', location.href).href;
const gpuUrl = new URL('gpu.worker.js', location.href).href;

async function download(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`cannot load ${url}: HTTP ${res.status}`);
  return res.text();
}

// Checked before anything else: without shared memory the box cannot run here,
// nothing is downloaded and the embedder is told so as soon as it asks (boot()
// rejects with code EOPNOTSUPP instead of waiting for a kernel).
const missing = sharedMemoryMissing();
const unsupported = missing === null ? null : noSharedMemory(missing, location.href);

// Downloaded while the embedder gets ready: nothing runs before the policy is in force.
const scripts = unsupported ? Promise.reject(unsupported) : Promise.all([download(kernelUrl), download(processUrl)]);
scripts.catch(() => {});

/**
 * A worker of the script `source` downloaded from `url`, started from a blob: URL (it inherits this page's
 * policy). The URL is let go once the worker has said something or failed: it has loaded its script by then.
 */
function startWorker(url: string, source: string, name: string): Worker {
  const script = workerScriptUrl(url, source);
  const worker = new Worker(script, { name });
  const free = (): void => URL.revokeObjectURL(script);
  worker.addEventListener('message', free, { once: true });
  worker.addEventListener('error', free, { once: true });
  return worker;
}

/** Puts the frame's Content-Security-Policy in force; it can only be tightened from now on. */
function enforce(policy: string): void {
  const meta = document.createElement('meta');
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content = policy;
  document.head.append(meta);
}

/**
 * A lite box's worker in place of the kernel (docs/lite.md): on this origin, from a blob: URL and under this
 * frame's policy, which lets it reach nothing but this origin (and the worker drops even that).
 */
async function startLite(boot: FrameBoot, reason: string, port: MessagePort, control: MessagePort): Promise<void> {
  enforce(framePolicy(serviceWorkerUrl, []));
  const worker = startWorker(liteWorkerUrl, await download(liteWorkerUrl), 'h5box-lite');
  worker.onerror = (ev: ErrorEvent) => control.postMessage({ type: 'failed', message: ev.message } satisfies FrameReply);
  const message: LiteBootMessage = { type: 'lite-boot', reason, hostname: boot.hostname, fsBytes: boot.limits?.fsBytes, port };
  worker.postMessage(message, [port]);
}

/** Serves the embedder's requests for portals once the kernel has been started (start()). */
/**
 * Whether the portals' documents get a Document-Isolation-Policy: where this frame is same-site with the embedder's
 * page, which they would otherwise share a process with (Chromium). Known once the embedder said hello.
 */
let isolatePortals = false;
let servePortalRequest: ((req: Extract<FrameRequest, { type: 'portals' }>) => void) | null = null;
/** The embedder says where the keyboard went, for the display shown here. */
let keyboardTo: (to: 'page' | 'frame', seq?: number, clock?: WordClock) => void = () => {};
/** Serves box.display.attach() and detach() once the kernel has been started; until then they fail. */
let serveDisplay: (req: Extract<FrameRequest, { type: 'display' }>) => Promise<FrameReply> = async (req) => ({
  type: 'display',
  id: req.id,
  error: 'EOPNOTSUPP: the box in this frame has no display',
  errno: E.OPNOTSUPP,
});

/** What the display needs from the network, asked for together: screen.js with its modules, and the painter's source. */
function askForDisplay(modules: string[]): { modules: PageModules; painter: Promise<string> } {
  const painter = download(painterUrl);
  painter.catch(() => {});
  return { modules: new PageModules(pageBase, modules), painter };
}
/** BootOptions.preload: asked for while the box starts; the first attach() takes it. */
let ahead: ReturnType<typeof askForDisplay> | null = null;

/** The display shown in this page (box.display.attach()): it fills the page, which fills the iframe. */
async function showDisplay(kernel: FrameKernel, options: Extract<FrameRequest, { type: 'display'; op: 'attach' | 'detach' }>['options'], keyboard: (is: 'away' | 'taken', seq?: number) => void, browserHost?: () => Promise<import('../browser/host.ts').BrowserHostApi>): Promise<Screen> {
  // The scripts and the painter's source are asked for together; attachScreen() then finds them there.
  const asked = ahead ?? askForDisplay(screenModules(options));
  ahead = null;
  const { attachScreen } = await asked.modules.with(screenModules(options));
  document.documentElement.style.height = '100%';
  Object.assign(document.body.style, { margin: '0', height: '100%', overflow: 'hidden' });
  const painter = async (): Promise<Worker> => startWorker(painterUrl, await asked.painter, 'h5box-display');
  return attachScreen(document.body, (op, ...args) => kernel.call('display', op, ...args), painter, options, keyboard, browserHost);
}

async function start(boot: FrameBoot, port: MessagePort, control: MessagePort): Promise<void> {
  if (unsupported) {
    if (boot.fallback === 'lite') return startLite(boot, unsupported.message, port, control);
    throw unsupported;
  }
  const wisp = boot.network?.wisp;
  enforce(framePolicy(serviceWorkerUrl, [...(wisp ? [wisp] : []), ...boot.connect], fetchSources(boot.network)));
  // BootOptions.preload: display.js goes to the kernel with its boot message, and the page's side is asked for now.
  const displayUrl = new URL('display.js', processUrl).href;
  const displaySource = boot.preload ? download(displayUrl).catch(() => undefined) : undefined;
  // A desktop lists the applications as it starts: the registry (display.apps.js) goes with the boot message too.
  const appsSource = boot.preload === 'desktop' ? download(new URL('display.apps.js', processUrl).href).catch(() => undefined) : undefined;
  if (boot.preload) ahead = askForDisplay(preloadModules(boot.preload));
  const [kernelSource, processSource] = await scripts;
  const worker = startWorker(kernelUrl, kernelSource, 'h5box-kernel');
  // It calls the kernel as FrameKernel: the kernel worker serves this page those calls and no other (kernel/frame-gate.ts).
  const link: FrameKernel & Pick<WorkerLink, 'ready' | 'onGpu' | 'onAudio' | 'onBrowser' | 'fail'> = new WorkerLink(worker, null, () => worker.terminate());
  link.ready.catch(() => {}); // the embedder hears of it
  // GPU workers for the processes that draw with OpenGL ES (src/gpu): from blob: URLs, as the others.
  let gpuRenderer: string | undefined;
  link.onGpu = (port) =>
    void download(gpuUrl).then(
      (source) => {
        const w = startWorker(gpuUrl, source, 'h5box-gpu');
        w.onmessage = (ev) => {
          if (ev.data?.type === 'renderer' && typeof ev.data.renderer === 'string') gpuRenderer = ev.data.renderer;
        };
        w.postMessage({ type: 'gpu-port', port, url: gpuUrl, ...(gpuRenderer && { renderer: gpuRenderer }) } satisfies GpuStart, [port]);
      },
      (err) => console.error(`[h5box] the GPU worker (gpu.worker.js) could not be loaded: ${err}`),
    );
  // Sound plays in this document (audio.js, audio.worklet.js next to this page): the embedder's gestures do not reach it.
  playAudio(link, new URL('.', location.href)); // sound
  let activeBoxId: string | null = null;
  let screen: Screen | null = null;
  const browser = serveBrowser(link, new URL('.', location.href), {
    boxId: () => activeBoxId,
    inFrame: true,
    canOpenLinks: () => ({ ok: true }),
    allowLink: async () => ({ allowed: true }),
    openBrowserWindow: (title) => link.call('display', 'openBrowser', title) as Promise<number>,
    openAppWindow: (opts) => link.call('display', 'openAppWeb', opts) as Promise<number>,
    updateWindow: (id, change) => link.call('display', 'update', id, change) as Promise<void>,
    closeWindow: (id) => link.call('display', 'close', id) as Promise<void>,
    pickFile: (opts) => link.call('display', 'pick', opts) as Promise<import('../display/pick.ts').PickAnswer>,
    displayInfo: async () => screen?.info ?? { width: Math.round((innerWidth || 1280) * (devicePixelRatio || 1)), height: Math.round((innerHeight || 800) * (devicePixelRatio || 1)), scale: devicePixelRatio || 1 },
    onOriginCrash: () => screen?.crashWebWindows(),
  });
  const tell = (reply: FrameReply): void => control.postMessage(reply);
  worker.onerror = (ev: ErrorEvent) => {
    browser.close();
    link.fail(ev.message);
    tell({ type: 'failed', message: ev.message });
  };
  const message: BootMessage = {
    type: 'boot',
    processWorkerUrl: processUrl,
    processWorkerSource: processSource,
    displaySource: await displaySource,
    appsSource: await appsSource,
    hostname: boot.hostname,
    trace: boot.trace,
    network: boot.network,
    jsExecutables: boot.jsExecutables,
    arm64: boot.arm64,
    workerReuse: boot.workerReuse,
    fileLeases: boot.fileLeases,
    memory: boot.memory,
    imageCacheBytes: boot.imageCacheBytes,
    limits: boot.limits,
    audit: boot.audit,
    webcodecs: boot.webcodecs,
    serial: boot.serial,
    port,
  };
  worker.postMessage(message, [port]);
  servePortalRequest = (req) => {
    const box = String(req.box);
    const bad = req.csp === undefined ? null : portalPolicyError(req.csp);
    const serving = bad
      ? Promise.reject(new Error(`EINVAL: csp ${bad}`))
      : servePortals(link, box, serviceWorkerUrl, req.csp, (csp) => tell({ type: 'replaced', box, csp }), isolatePortals);
    serving.then(
      (csp) => {
        activeBoxId = box;
        tell({ type: 'done', id: req.id, ...(csp === null ? {} : { csp }), worker: true, ...(workerCaptures() ? { capture: true as const } : {}) });
      },
      (err) => {
        const { message, errno } = serializeError(err);
        tell({ type: 'done', id: req.id, error: message, errno });
      },
    );
  };
  keyboardTo = (to, seq, clock) => screen?.keyboardTo(to, seq, clock);
  serveDisplay = async (req) => {
    try {
      if (req.op === 'detach') {
        const s = screen;
        screen = null;
        await s?.detach();
        return { type: 'display', id: req.id };
      }
      if (req.op === 'composite') {
        const png = screen ? await screen.composite(req.capture) : null;
        return { type: 'display', id: req.id, ...(png ? { png } : {}) };
      }
      if (req.op === 'captureWindow') {
        const got = screen ? await screen.captureWindow(req.window, { maxSide: req.maxSide, maxPixels: req.maxPixels }) : null;
        return { type: 'display', id: req.id, ...(got ?? {}) };
      }
      // Attached already: the kernel says EBUSY.
      screen = await showDisplay(link, req.options, (is, seq) => tell({ type: 'keyboard', is, ...(seq === undefined ? {} : { seq }) }), browser.getHost);
      return { type: 'display', id: req.id, info: screen.info };
    } catch (err) {
      const errno = (err as { errno?: unknown })?.errno;
      return { type: 'display', id: req.id, error: String((err as Error)?.message ?? err), errno: typeof errno === 'number' ? errno : undefined };
    }
  };
}

// The embedder answers the hello with FrameStart, once.
addEventListener('message', function onStart(ev: MessageEvent) {
  const msg = ev.data as FrameStart | null;
  if (ev.source !== parent || parent === window || msg?.type !== FRAME_HELLO || ev.ports.length !== 2) return;
  removeEventListener('message', onStart);
  isolatePortals = frameSameSite(location.origin, ev.origin);
  if (isolatePortals) {
    console.warn(
      `h5box: this frame (${location.origin}) is same-site with the page that embeds it (${ev.origin}): the box's web ` +
        'windows are isolated from that page, and a page in one that loops holds up the box\'s screen until it is ' +
        'reloaded. Serve the frame from a site of its own (docs/architecture.md, 隔离的源).',
    );
  }
  const [port, control] = ev.ports;
  // From the start, booting included: the embedder takes a frame that stops answering its pings for gone.
  control.onmessage = (ev: MessageEvent) => {
    const req = ev.data as FrameRequest;
    if (req?.type === 'ping') control.postMessage({ type: 'pong' } satisfies FrameReply);
    else if (req?.type === 'portals') servePortalRequest?.(req);
    // Passed on as it is: the worker checks it, the document answers the embedder on the port.
    else if (req?.type === 'capture' && ev.ports[0]) requestCapture(req.request, ev.ports[0]);
    else if (req?.type === 'display') void serveDisplay(req).then((reply) => control.postMessage(reply));
    else if (req?.type === 'keyboard' && (req.to === 'page' || req.to === 'frame')) keyboardTo(req.to, typeof req.seq === 'number' ? req.seq : undefined, typeof req.now === 'number' ? { now: req.now, ...(typeof req.at === 'number' ? { at: req.at } : {}) } : undefined);
    // box.serial.request(): the bar and the chooser are this document's (serial.page.js, next to this page), which answers.
    else if (req?.type === 'serial') {
      import(/* @vite-ignore */ new URL('serial.page.js', location.href).href).then(
        (m: typeof import('../serial/page.ts')) => m.pick(req, control),
        (err) => control.postMessage({ type: 'serial', id: req.id, error: String(err) } satisfies FrameReply),
      );
    }
    // box.persistStorage() (a lite box's storage is this origin's too): always answered, the embedder waits for it.
    else if (req?.type === 'persist') {
      persistHere().then(
        (persisted) => control.postMessage({ type: 'persisted', id: req.id, persisted } satisfies FrameReply),
        (err) => {
          const { message, errno } = serializeError(err);
          control.postMessage({ type: 'persisted', id: req.id, error: message, errno } satisfies FrameReply);
        },
      );
    }
  };
  start(msg.boot, port, control).catch((err) =>
    port.postMessage({ type: 'boot-error', error: serializeError(err) } satisfies FromKernelWorker),
  );
});
if (parent !== window) parent.postMessage({ type: FRAME_HELLO, persist: true, serial: true, agentHandoff: true }, '*');
