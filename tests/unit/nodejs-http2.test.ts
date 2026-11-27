// The Node.js runtime's http2 binding (src/nodejs/bindings/http2.ts) without a
// box: its constants are Node's (the hidden ones too, not enumerable), a
// session cannot be made without the native library, and with it (nghttp2,
// demo/apps/node-native.wasmlib) packed SETTINGS payloads and nghttp2's error
// texts are this machine's Node's. Sessions and streams are tested in a box:
// tests/integration/nodejs-http2.test.ts.

import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import * as http2 from 'node:http2';
import { describe, it } from 'node:test';
import type { Runtime } from '../../src/nodejs/runtime.ts';
import { createHttp2Bindings } from '../../src/nodejs/bindings/http2.ts';
import { loadLib } from '../../src/nodejs/lib.ts';
import { NATIVE_LIB, nativeEntry } from '../../tools/nodejs/build.mjs';

// What the build defines: the public constants of the build host's Node.
(globalThis as Record<string, unknown>).NODE_HTTP2_CONSTANTS = JSON.parse(JSON.stringify(http2.constants));
const rt = {
  host: { getRandomValues: <T extends ArrayBufferView>(a: T) => crypto.getRandomValues(a as never) as T, now: () => performance.now() },
  sys: { realtime: { now: () => Date.now() } }, // wall clock: the box's realtime clock
  loop: { setImmediate() {}, defer() {} },
  require: (id: string) => (id === 'buffer' ? { Buffer } : null),
} as unknown as Runtime;
const binding = createHttp2Bindings({ rt, state: new Int32Array(5) }).http2;

/** The settings buffer's indices for each of Node's settings (node_http2_state.h). */
const INDEX: Record<string, number> = {
  headerTableSize: 0,
  enablePush: 1,
  initialWindowSize: 2,
  maxFrameSize: 3,
  maxConcurrentStreams: 4,
  maxHeaderListSize: 5,
  enableConnectProtocol: 6,
};
/** Puts `settings` in the settings buffer as lib/internal/http2/util.js's updateSettingsBuffer does. */
function fill(settings: http2.Settings & { customSettings?: Record<number, number> }): void {
  const buf = binding.settingsBuffer as Uint32Array;
  let flags = 0;
  for (const [name, idx] of Object.entries(INDEX)) {
    const v = (settings as Record<string, unknown>)[name];
    if (v === undefined) continue;
    flags |= 1 << idx;
    buf[idx] = Number(v);
  }
  const custom = Object.entries(settings.customSettings ?? {});
  custom.forEach(([id, v], i) => {
    buf[9 + 2 * i] = Number(id);
    buf[10 + 2 * i] = v;
  });
  buf[7] = flags;
  buf[8] = custom.length;
}

describe('Node.js runtime: http2 binding', () => {
  it('has Node\'s constants, those Node hides not enumerable', () => {
    const c = binding.constants;
    assert.deepEqual(Object.keys(c).sort(), Object.keys(http2.constants).sort());
    assert.deepEqual(Object.getOwnPropertyNames(c).sort(), Object.getOwnPropertyNames(http2.constants).sort());
    for (const name of Object.getOwnPropertyNames(http2.constants)) assert.equal(c[name], (http2.constants as Record<string, unknown>)[name], name);
    assert.equal(binding.nameForErrorCode[http2.constants.NGHTTP2_CANCEL], 'NGHTTP2_CANCEL');
    assert.equal(binding.nameForErrorCode.length, 14);
  });

  it('refuses to make a session without the native library, with the code Node gives for what a platform lacks', () => {
    assert.throws(() => new binding.Http2Session(http2.constants.NGHTTP2_SESSION_CLIENT), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', message: /native library/ });
  });
});

describe('Node.js runtime: http2 binding with nghttp2', { skip: !existsSync(NATIVE_LIB) && 'needs demo/apps/node-native.wasmlib (tools/toolchain/build-node-native.sh)' }, () => {
  it('packs SETTINGS payloads as native Node does', () => {
    loadLib(nativeEntry(readFileSync(NATIVE_LIB)));
    const cases: (http2.Settings & { customSettings?: Record<number, number> })[] = [
      {},
      { headerTableSize: 100, enablePush: false, initialWindowSize: 1 << 20, maxFrameSize: 1 << 20, maxConcurrentStreams: 77, maxHeaderListSize: 8192, enableConnectProtocol: true },
      { maxConcurrentStreams: 2 ** 32 - 1, initialWindowSize: 2 ** 31 - 1 },
      { headerTableSize: 0, customSettings: { 9: 1, 1000: 5 } },
    ];
    for (const settings of cases) {
      fill(settings);
      assert.deepEqual(binding.packSettings(), http2.getPackedSettings(settings), JSON.stringify(settings));
    }
    // Defaults, as getDefaultSettings() reads them.
    binding.refreshDefaultSettings();
    assert.deepEqual(Array.from((binding.settingsBuffer as Uint32Array).subarray(0, 9)), [4096, 1, 65535, 16384, 2 ** 32 - 1, 65535, 0, 0x7f, 0]);
  });

  it('gives nghttp2\'s texts for its errors', () => {
    assert.equal(binding.nghttp2ErrorString(-510), 'Stream was already closed or invalid');
    assert.equal(binding.nghttp2ErrorString(-501), 'Invalid argument');
    assert.equal(binding.nghttp2ErrorString(-505), 'Protocol error');
  });
});
