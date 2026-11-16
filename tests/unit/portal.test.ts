import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { relay, shimPosition } from '../../src/portal/sw.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function streamOf(parts: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(encoder.encode(p));
      c.close();
    },
  });
}

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += decoder.decode(chunk, { stream: true });
  return out;
}

describe('portal service worker: the shim in HTML documents', () => {
  it('goes after white space, comments and the doctype', () => {
    const at = (html: string, final = false): number => shimPosition(encoder.encode(html), final);
    assert.equal(at('<!DOCTYPE html>\n<html><head>'), '<!DOCTYPE html>'.length);
    assert.equal(at('﻿  <!-- licence -->\n<!doctype html><p>'), '﻿  <!-- licence -->\n<!doctype html>'.length + 2);
    assert.equal(at('<html><body>hi</body></html>'), 0);
    assert.equal(at('<p>no doctype, short', true), 0);
    // Not decided until the start of the document is known.
    assert.equal(at('<!-- an unfinished comm'), -1);
    assert.equal(at('<!DOC'), -1);
    assert.equal(at('  '), -1);
    assert.equal(at('  ', true), 2);
  });

  it('is inserted into a streamed document, however it is split', async () => {
    const shim = encoder.encode('<script src="/sw.js"></script>');
    const parts = ['<!-- a -->', '<!DOCT', 'YPE html>', '<title>x</title>', 'rest'];
    const { body, done } = relay(streamOf(parts), shim);
    assert.equal(await text(body), '<!-- a --><!DOCTYPE html><script src="/sw.js"></script><title>x</title>rest');
    await done;
    const plain = relay(streamOf(['a', 'b']), null);
    assert.equal(await text(plain.body), 'ab');
    const short = relay(streamOf(['<!doctype html>']), shim);
    assert.equal(await text(short.body), '<!doctype html><script src="/sw.js"></script>');
  });

  it('settles when the body is cancelled, and cancels the source', async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(encoder.encode('data'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { body, done } = relay(source, null);
    const reader = body.getReader();
    await reader.read();
    await reader.cancel();
    await done;
    assert.equal(cancelled, true);
  });
});
