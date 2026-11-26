// The same real Wayland clients and payloads in Node and in the browser.
import type { H5Box } from '../../src/api/h5box.ts';

export const CLIPBOARD_TOOLS = ['wl-copy', 'wl-paste'];

interface ClipboardCase {
  mime: string;
  data: string | number[];
}

export const CLIPBOARD_CASES: ClipboardCase[] = [
  { mime: 'text/plain;charset=utf-8', data: '剪贴板 text\nwith a newline' },
  { mime: 'text/html', data: '<b>剪贴板</b> <i>HTML</i>' },
  {
    mime: 'image/png',
    // A 1×1 PNG, including non-UTF-8 bytes and NULs.
    data: Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0)),
  },
];

/** Also runs as a standalone page.evaluate() callback with window.box. No client has a keyboard. */
export async function checkClipboardCase({ box, mime, data }: ClipboardCase & { box?: H5Box }) {
  const h5box = box ?? (window as typeof window & { box?: H5Box }).box;
  if (!h5box) throw new Error('clipboard test needs a running box');
  const plain = mime === 'text/plain;charset=utf-8' && typeof data === 'string';
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : Uint8Array.from(data);
  const decoder = new TextDecoder();
  const equalBytes = (value: Uint8Array) => value.length === bytes.length && value.every((b, i) => b === bytes[i]);
  const selection = () => plain ? h5box.display.readClipboard() : h5box.display.readClipboard(mime);
  const preview = (value: string | Uint8Array | null | undefined): string => {
    if (value instanceof Uint8Array) {
      const hex = Array.from(value.subarray(0, 24), (b) => b.toString(16).padStart(2, '0')).join(' ');
      return `${value.length} bytes [${hex}${value.length > 24 ? ' …' : ''}]`;
    }
    if (typeof value === 'string') return JSON.stringify(value.length > 96 ? value.slice(0, 96) + '…' : value);
    return String(value);
  };

  let stderr = '';
  let exit: number | undefined;
  const owner = h5box.run('/usr/bin/wl-copy', ['--foreground', '--type', mime], {
    stdin: bytes,
    onStderr: (b) => { stderr += decoder.decode(b, { stream: true }); },
  });
  void owner.then((code) => { exit = code; }, () => {});
  const pid = await owner.started;
  const waitForSelection = async (matches: (value: Awaited<ReturnType<typeof selection>>) => boolean, reason: 'publish' | 'clear') => {
    let got;
    for (const deadline = performance.now() + 15000; performance.now() < deadline; ) {
      got = await selection();
      if (matches(got)) return;
      if (reason === 'publish' && exit !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`${mime}: wl-copy failed to ${reason} selection; got ${preview(got)}, exit ${exit}\n${stderr}`);
  };
  try {
    await waitForSelection((value) => plain ? value === data : value instanceof Uint8Array && equalBytes(value), 'publish');
  } finally {
    await h5box.terminate(pid, { graceMs: 250 });
  }
  await waitForSelection((value) => value === null, 'clear');

  await h5box.display.writeClipboard(plain ? data : { [mime]: bytes });
  const pasted = await h5box.exec(['/usr/bin/wl-paste', '--no-newline', '--type', mime], { encoding: 'buffer', timeoutMs: 15000 });
  if (pasted.exitCode !== 0 || pasted.truncated || !equalBytes(pasted.stdout)) {
    throw new Error(
      `${mime}: wl-paste did not return the embedder's bytes; exit ${pasted.exitCode ?? pasted.signal}, timeout ${pasted.timedOut}\n` +
      `expected ${preview(bytes)}, got ${preview(pasted.stdout)}\n${decoder.decode(pasted.stderr)}`,
    );
  }
}
