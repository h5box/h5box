// The frame page (frame.html): a box on an origin of its own.
//
// An embedder that boots with `boot({ frame: '<URL of this page>' })` loads
// this page in a hidden iframe on another origin. Everything that runs with
// the privileges of an origin then lives here: the kernel worker, every
// process worker (JavaScript executables included), persistence (IndexedDB),
// the image cache and the portal service worker, on an origin that holds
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
// for a lite box (BootOptions.fallback, docs/lite.md).

import { noSharedMemory, sharedMemoryMissing } from '../api/isolation.ts';
import type { LiteBootMessage } from '../lite/protocol.ts';
import { WorkerLink, serializeError, type BootMessage, type FromKernelWorker } from '../api/link.ts';
import { requestCapture, servePortals, workerCaptures } from '../portal/client.ts';
import { portalPolicyError } from '../portal/protocol.ts';
import { workerScriptUrl } from '../shared/worker-script.ts';
import { FRAME_HELLO, fetchSources, framePolicy, type FrameBoot, type FrameReply, type FrameRequest, type FrameStart } from './protocol.ts';

const kernelUrl = new URL('kernel.worker.js', location.href).href;
const processUrl = new URL('process.worker.js', location.href).href;
const serviceWorkerUrl = new URL('portal.sw.js', location.href).href;
const liteWorkerUrl = new URL('lite.worker.js', location.href).href;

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
let servePortalRequest: ((req: Extract<FrameRequest, { type: 'portals' }>) => void) | null = null;

async function start(boot: FrameBoot, port: MessagePort, control: MessagePort): Promise<void> {
  if (unsupported) {
    if (boot.fallback === 'lite') return startLite(boot, unsupported.message, port, control);
    throw unsupported;
  }
  const wisp = boot.network?.wisp;
  enforce(framePolicy(serviceWorkerUrl, [...(wisp ? [wisp] : []), ...boot.connect], fetchSources(boot.network)));
  const [kernelSource, processSource] = await scripts;
  const worker = startWorker(kernelUrl, kernelSource, 'h5box-kernel');
  const link = new WorkerLink(worker, null, () => worker.terminate());
  link.ready.catch(() => {}); // the embedder hears of it
  const tell = (reply: FrameReply): void => control.postMessage(reply);
  worker.onerror = (ev: ErrorEvent) => {
    link.fail(ev.message);
    tell({ type: 'failed', message: ev.message });
  };
  const message: BootMessage = {
    type: 'boot',
    processWorkerUrl: processUrl,
    processWorkerSource: processSource,
    hostname: boot.hostname,
    trace: boot.trace,
    network: boot.network,
    jsExecutables: boot.jsExecutables,
    workerReuse: boot.workerReuse,
    memory: boot.memory,
    limits: boot.limits,
    audit: boot.audit,
    webcodecs: boot.webcodecs,
    port,
  };
  worker.postMessage(message, [port]);
  servePortalRequest = (req) => {
    const box = String(req.box);
    const bad = req.csp === undefined ? null : portalPolicyError(req.csp);
    const serving = bad
      ? Promise.reject(new Error(`EINVAL: csp ${bad}`))
      : servePortals(link, box, serviceWorkerUrl, req.csp, (csp) => tell({ type: 'replaced', box, csp }));
    serving.then(
      (csp) => tell({ type: 'done', id: req.id, ...(csp === null ? {} : { csp }), worker: true, ...(workerCaptures() ? { capture: true as const } : {}) }),
      (err) => {
        const { message, errno } = serializeError(err);
        tell({ type: 'done', id: req.id, error: message, errno });
      },
    );
  };
}

// The embedder answers the hello with FrameStart, once.
addEventListener('message', function onStart(ev: MessageEvent) {
  const msg = ev.data as FrameStart | null;
  if (ev.source !== parent || parent === window || msg?.type !== FRAME_HELLO || ev.ports.length !== 2) return;
  removeEventListener('message', onStart);
  const [port, control] = ev.ports;
  // From the start, booting included: the embedder takes a frame that stops answering its pings for gone.
  control.onmessage = (ev: MessageEvent) => {
    const req = ev.data as FrameRequest;
    if (req?.type === 'ping') control.postMessage({ type: 'pong' } satisfies FrameReply);
    else if (req?.type === 'portals') servePortalRequest?.(req);
    // Passed on as it is: the worker checks it, the document answers the embedder on the port.
    else if (req?.type === 'capture' && ev.ports[0]) requestCapture(req.request, ev.ports[0]);
  };
  start(msg.boot, port, control).catch((err) =>
    port.postMessage({ type: 'boot-error', error: serializeError(err) } satisfies FromKernelWorker),
  );
});
if (parent !== window) parent.postMessage({ type: FRAME_HELLO }, '*');
