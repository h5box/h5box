// MAX_STREAMS (8) against streams that were closed while full: the sink (audio-sink.ts, which plays like the page's
// worklet) is asked to start one per round, and each plays out its 131 s while the program opens the next.
import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { Kernel, createNodePlatform, installFile, run } from '../../../../src/node/index.ts';
import { createSink } from '../../../../tests/integration/audio-sink.ts';
const HERE = await workdir(import.meta.dirname);

test('dsp streams past MAX_STREAMS', { timeout: 120_000 }, async () => {
  const sink = createSink();
  const kernel = new Kernel({ platform: createNodePlatform({ log: () => {}, audio: sink.request }) });
  kernel.start();
  try {
    installFile(kernel, HERE + '/dspspam.wasm', '/bin/dspspam');
    const r = await run(kernel, { path: '/bin/dspspam', argv: ['dspspam', process.env.ROUNDS ?? '64'], timeoutMs: 60_000 });
    console.log(`program: ${r.stdout.trim()} ${r.stderr.trim()}`);
    await new Promise((res) => setTimeout(res, 500));
    const live = sink.streams.filter((s) => !s.ended);
    console.log(`sink: ${sink.streams.length} streams started, ${live.length} still playing (each would be an AudioContext with an AudioWorklet on the page)`);
    const info = kernel.audio.info();
    const m = process.memoryUsage();
    console.log(`kernel thread: arrayBuffers ${(m.arrayBuffers / 2 ** 20).toFixed(0)} MiB, rss ${(m.rss / 2 ** 20).toFixed(0)} MiB`);
    console.log(`box.audio: state ${info.state}, ${info.streams.length} streams; first queued ${info.streams[0]?.queuedBytes} bytes`);
  } finally {
    sink.close();
    kernel.stop();
  }
});
