// The Node host's platform (src/node/platform.ts): a process worker starts from the modules the host
// prepared, and the embedder hears when the host's V8 flags take the heap limit out of its hands.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createNodePlatform, hostHeapFlag } from '../../src/node/platform.ts';

describe('Node platform', () => {
  it('finds the host flag that sizes every heap, the command line over NODE_OPTIONS', () => {
    assert.equal(hostHeapFlag([], ''), undefined);
    assert.equal(hostHeapFlag([]), undefined);
    assert.equal(hostHeapFlag(['--max-old-space-size=300'], '--use-openssl-ca'), '--max-old-space-size=300');
    assert.equal(hostHeapFlag([], '--use-openssl-ca  --max_old_space_size=8192'), '--max_old_space_size=8192');
    assert.equal(hostHeapFlag(['--max-heap-size=400'], '--max-old-space-size=8192'), '--max-heap-size=400');
    assert.equal(hostHeapFlag(['--max-semi-space-size=64', '--stack-size=900'], '--max-old-space-sizes'), undefined);
  });

  it('warns when that flag overrides the heap limit, not when there is no limit', () => {
    const saved = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `${saved ?? ''} --max-old-space-size=4096`;
    try {
      const logs: string[] = [];
      createNodePlatform({ log: (level, message) => logs.push(`${level} ${message}`) });
      createNodePlatform({ log: (level, message) => logs.push(`${level} ${message}`), memoryLimitMb: 0 });
      assert.equal(logs.length, 1);
      assert.match(logs[0], /^warn the host's --max-old-space-size=4096 .*memoryLimitMb \(2048 MiB\)/);
    } finally {
      if (saved === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = saved;
    }
  });

  it('starts a process worker that is ready for an image', async () => {
    const worker = createNodePlatform().createProcessWorker();
    try {
      const first = await new Promise((resolve, reject) => {
        worker.onmessage = resolve;
        worker.onerror = reject;
      });
      assert.equal((first as { type: string }).type, 'ready');
    } finally {
      worker.terminate();
    }
  });
});
