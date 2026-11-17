// A JavaScript executable for tests/e2e/steps/55-frame.mjs (bundled there
// with esbuild): what a program in a box in a frame reaches with the
// browser's own APIs, which every JavaScript executable has. It prints a
// JSON report on stdout.
//
// argv: <the embedding page's origin> <a third host> <the Wisp gateway's URL> <a script on the frame's origin>

import type { ScriptContext } from '../../src/runtime/script.ts';
import { K } from '../../src/shared/kcalls.ts';
import { Sys } from '../../src/nodejs/sys.ts';
import { hostNow } from '../../src/shared/channel.ts';

declare const $h5box: ScriptContext;

const sys = new Sys($h5box.channel, $h5box.doorbell, $h5box.waitAsync, hostNow);

async function attempt(what: () => Promise<unknown>): Promise<string> {
  try {
    await what();
    return 'reached';
  } catch (err) {
    return `refused (${(err as Error).name})`;
  }
}

function socket(url: string): Promise<string> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      resolve(`refused (${(err as Error).name})`);
      return;
    }
    ws.onopen = () => {
      ws.close();
      resolve('open');
    };
    ws.onerror = () => resolve('refused');
  });
}

/** Starts a worker from a URL (not blob:), which would not inherit the frame's policy. */
function worker(url: string): Promise<string> {
  return new Promise((resolve) => {
    let w: Worker;
    try {
      w = new Worker(url);
    } catch (err) {
      resolve(`refused (${(err as Error).name})`);
      return;
    }
    w.onerror = () => resolve('refused');
    setTimeout(() => {
      w.terminate();
      resolve('started');
    }, 2000);
  });
}

async function main(): Promise<void> {
  const [, embedder, third, gateway, script] = $h5box.argv;
  const ws = (origin: string): string => origin.replace(/^http/, 'ws');
  const violations: string[] = [];
  addEventListener('securitypolicyviolation', (ev) => {
    const e = ev as SecurityPolicyViolationEvent;
    violations.push(`${e.effectiveDirective} ${e.blockedURI}`);
  });
  const report = {
    origin: location.origin,
    isolated: crossOriginIsolated,
    databases: (await indexedDB.databases()).map((d) => d.name),
    caches: await caches.keys(),
    fetch: {
      embedder: await attempt(() => fetch(`${embedder}/frame-probe-leak?fetch`)),
      embedderNoCors: await attempt(() => fetch(`${embedder}/frame-probe-leak?no-cors`, { mode: 'no-cors' })),
      third: await attempt(() => fetch(`${third}/frame-probe-leak?fetch`)),
      thirdNoCors: await attempt(() => fetch(`${third}/frame-probe-leak?no-cors`, { mode: 'no-cors' })),
      frame: await attempt(() => fetch(`${location.origin}/frame.html`)),
    },
    webSocket: {
      embedder: await socket(`${ws(embedder)}/frame-probe-leak?ws`),
      third: await socket(`${ws(third)}/frame-probe-leak?ws`),
      gateway: await socket(gateway),
    },
    worker: await worker(script),
    violations,
  };
  sys.call(K.write, 1, new TextEncoder().encode(`${JSON.stringify(report)}\n`));
  sys.call(K.exit_group, 0);
}

void main();
