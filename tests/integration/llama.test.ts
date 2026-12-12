// llama.cpp (tools/toolchain/build-llama.sh: llama.wasm, the four tools in one) in a box booted from the demo's
// root filesystem, on a tiny model (the llama fixture: stories260K.gguf, node tools/nodejs/fetch-fixtures.mjs llama).
// llama.wasm, BusyBox and curl are optional third-party files in demo/apps; the suite skips itself without them.
// There is no WebGPU under Node: ggml finds no device and runs on the CPU (the browsers' fallback:
// tests/e2e/steps/74-llama.mjs).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { run } from '../../src/node/index.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { bootRootfs, hasApp, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
const fixture = fixtureDir('llama');
const skip = !hasApp('llama') || !hasApp('busybox') || !hasApp('curl')
  ? 'needs llama, busybox and curl in demo/apps'
  : !fixture && 'needs the llama fixture (node tools/nodejs/fetch-fixtures.mjs llama)';
// The model has no chat template of its own; two threads, a small context, no warm-up: quick on any machine.
const MODEL = '-m /root/stories260K.gguf --chat-template chatml -c 256 -t 2 -tb 2 --no-warmup';

async function sh(t: TestKernel, script: string, timeoutMs = 240000): Promise<string> {
  const r = await run(t.kernel, { path: '/bin/busybox', argv: ['sh', '-c', script], env: ENV, cwd: '/root', timeoutMs });
  assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  return r.stdout;
}

/** Kernel log lines that say a process faulted or called a system call the kernel does not have. */
const problems = (t: TestKernel): string[] => t.logs.filter((l) => /fatal:|unimplemented import /.test(l));

describe('llama.cpp (built with tools/toolchain/build-llama.sh)', { skip }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs();
    t.kernel.writeFile('/root/stories260K.gguf', readFileSync(join(fixture as string, 'dist/stories260K.gguf')));
  });
  after(() => t?.stop());

  it('one program: llama-cli, llama-server, llama-bench and llama-perplexity are links to llama', async () => {
    const out = await sh(t, 'for c in llama-cli llama-server llama-bench llama-perplexity; do echo "$c $(readlink /usr/bin/$c)"; done; llama help 2>&1 | head -1');
    assert.equal(out, 'llama-cli llama\nllama-server llama\nllama-bench llama\nllama-perplexity llama\nUsage: llama <command> [options]\n');
  });

  it('llama-cli generates a few tokens on the CPU and exits', async () => {
    const out = await sh(t, `llama-cli ${MODEL} --simple-io -st -p 'Once upon a time' -n 8 --temp 0 </dev/null 2>&1; echo "exit $?"`);
    assert.match(out, /exit 0\n$/, out);
    // After the banner: the prompt, what the model made of it, then the speeds.
    const answer = /^> Once upon a time\n([^]*?)\n\[ Prompt: [\d.]+ t\/s \| Generation: [\d.]+ t\/s \]/m.exec(out);
    assert.match(answer?.[1] ?? '', /[a-z]{2,}/i, `no text from the model:\n${out}`);
    assert.deepEqual(problems(t), []);
  });

  it('llama-server answers /v1/chat/completions', async () => {
    const out = await sh(t, String.raw`
      llama-server ${MODEL} -np 1 --host 127.0.0.1 --port 8080 >/tmp/server.log 2>&1 &
      pid=$!
      i=0
      until curl -sf http://127.0.0.1:8080/health >/dev/null; do
        i=$((i + 1)); [ $i -lt 600 ] || { echo "no /health"; tail -20 /tmp/server.log; exit 1; }
        kill -0 $pid 2>/dev/null || { echo "server exited"; tail -20 /tmp/server.log; exit 1; }
        sleep 0.2
      done
      curl -sf http://127.0.0.1:8080/v1/chat/completions -H 'Content-Type: application/json' \
        -d '{"messages":[{"role":"user","content":"Tell me a story"}],"max_tokens":8,"temperature":0}' >/tmp/chat.json
      kill $pid; wait $pid
      grep -o '"object":"chat.completion"' /tmp/chat.json
      grep -o '"completion_tokens":[0-9]*' /tmp/chat.json
    `);
    const [object, tokens] = out.trim().split('\n');
    assert.equal(object, '"object":"chat.completion"', out);
    assert.ok(Number(tokens?.split(':')[1]) > 0, out);
    assert.deepEqual(problems(t), []);
  });
});
