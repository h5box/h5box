// Office ctl discoverability, unified command listing, and review hardening (A21/A51).
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { APPS_DIR, hasApp } from './helpers.ts';
import { cachedRootfsImage } from './image-cache.ts';

const ENV = { PATH: '/bin:/usr/bin', HOME: '/root', LANG: 'C.UTF-8', XDG_RUNTIME_DIR: '/run/user/0' };
const HAVE_OFFICE = ['busybox', 'wordcraft', 'gridcraft', 'deckcraft', 'pdfcraft'].every((app) => hasApp(app));

async function serveImageRanges(bytes: Uint8Array): Promise<{
  url: string;
  stats: () => { requests: number; bytes: number };
  reset: () => void;
  close: () => Promise<void>;
}> {
  let requests = 0;
  let sent = 0;
  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!m) {
        res.writeHead(416);
        res.end();
        return;
      }
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), bytes.byteLength - 1) : bytes.byteLength - 1;
      const chunk = bytes.subarray(start, end + 1);
      requests++;
      sent += chunk.byteLength;
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}`,
        'Content-Length': String(chunk.byteLength),
      });
      res.end(chunk);
      return;
    }
    requests++;
    sent += bytes.byteLength;
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(bytes.byteLength),
    });
    res.end(bytes);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/rootfs.h5img`,
    stats: () => ({ requests, bytes: sent }),
    reset: () => {
      requests = 0;
      sent = 0;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('office ctl help and unified command discovery', { skip: !HAVE_OFFICE && 'demo/apps lacks office apps or busybox' }, () => {
  it('issue 1 & review #4: ctl --help and office-ctl.md stay accurate and avoid missing docs/control-protocol.md', async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(
        await cachedRootfsImage({
          label: 'office-ctl-all',
          appsDir: APPS_DIR,
          programs: ['busybox', 'wordcraft', 'gridcraft', 'deckcraft', 'pdfcraft'],
          fontCache: false,
        }),
      );
      const run = (argv: string[]) => box.exec(argv, { env: ENV, timeoutMs: 30000 });

      // Unified /usr/bin/ctl --help is self-contained and points to bundled in-box docs.
      const ctlHelp = await run(['/usr/bin/ctl', '--help']);
      assert.equal(ctlHelp.exitCode, 0, JSON.stringify(ctlHelp));
      assert.doesNotMatch(ctlHelp.stdout + ctlHelp.stderr, /docs\/control-protocol\.md/);
      assert.match(ctlHelp.stdout, /ctl --list/);
      assert.match(ctlHelp.stdout, /ctl commands/);
      assert.match(ctlHelp.stdout, /wordcraft-cli commands --json/);
      assert.match(ctlHelp.stdout, /gridcraft-cli commands/);
      assert.match(ctlHelp.stdout, /deckcraft-cli commands/);
      assert.match(ctlHelp.stdout, /pdfcraft ctl ui\.commands/);
      assert.match(ctlHelp.stdout, /\/usr\/share\/doc\/h5box\/office-ctl\.md/);

      // The referenced in-box documentation file actually exists and matches actual CLI behavior.
      const doc = await box.readFile('/usr/share/doc/h5box/office-ctl.md', 'utf-8');
      assert.ok(doc.length > 200, 'in-box office-ctl.md should explain the protocol');
      assert.doesNotMatch(doc, /docs\/control-protocol\.md/);
      assert.doesNotMatch(doc, /"ok":false,"error":"\.\.\."\}\` \(exit 1\)/);
      assert.match(doc, /stderr/i);
      assert.doesNotMatch(doc, /offline[^\n]*pdfcraft ctl ui\.commands/i);
      assert.match(doc, /pdfcraft-cli tools/);
      assert.match(doc, /deckcraft-cli commands.*--json/i);
      assert.match(doc, /app\.quit/);
      assert.match(doc, /wordcraft/);
      assert.match(doc, /gridcraft/);
      assert.match(doc, /deckcraft/);
      assert.match(doc, /pdfcraft/);

      // WordCraft & DeckCraft --help and ctl --help never point to missing docs/control-protocol.md
      // and include actionable command discovery instructions.
      for (const argv of [
        ['/usr/bin/wordcraft', '--help'],
        ['/usr/bin/wordcraft', 'ctl', '--help'],
        ['/usr/bin/deckcraft', '--help'],
        ['/usr/bin/deckcraft', 'ctl', '--help'],
      ]) {
        const res = await run(argv);
        assert.equal(res.exitCode, 0, `${argv.join(' ')}: ${JSON.stringify(res)}`);
        assert.doesNotMatch(res.stdout + res.stderr, /docs\/control-protocol\.md/, `${argv.join(' ')}:\n${res.stdout}`);
      }
      const wcCtlHelp = await run(['/usr/bin/wordcraft', 'ctl', '--help']);
      assert.match(wcCtlHelp.stdout, /wordcraft-cli commands --json/);
      assert.match(wcCtlHelp.stdout, /engine\.commands/);

      const dcCtlHelp = await run(['/usr/bin/deckcraft', 'ctl', '--help']);
      assert.match(dcCtlHelp.stdout, /deckcraft-cli commands/);
      assert.match(dcCtlHelp.stdout, /engine\.commands/);
      assert.match(dcCtlHelp.stdout, /file\.open/);
    } finally {
      await box.shutdown();
    }
  });

  it('issue 2 & review #4/#5: ctl commands <app> dispatches cleanly and only hints no-window on no-window failure', async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(
        await cachedRootfsImage({
          label: 'office-ctl-all',
          appsDir: APPS_DIR,
          programs: ['busybox', 'wordcraft', 'gridcraft', 'deckcraft', 'pdfcraft'],
          fontCache: false,
        }),
      );
      const run = (argv: string[]) => box.exec(argv, { env: ENV, timeoutMs: 30000 });

      // `ctl commands` with no argument lists every installed office app's command-list invocation.
      const summary = await run(['/usr/bin/ctl', 'commands']);
      assert.equal(summary.exitCode, 0, JSON.stringify(summary));
      assert.match(summary.stdout, /wordcraft-cli commands --json/);
      assert.match(summary.stdout, /gridcraft-cli commands/);
      assert.match(summary.stdout, /deckcraft-cli commands/);
      assert.match(summary.stdout, /pdfcraft ctl ui\.commands/);

      // WordCraft: JSON array of commands including file.open / file.new / file.save / text.insert.
      const wc = await run(['/usr/bin/ctl', 'commands', 'wordcraft']);
      assert.equal(wc.exitCode, 0, JSON.stringify(wc));
      const wcList = JSON.parse(wc.stdout) as Array<{ id: string }>;
      for (const id of ['file.open', 'file.new', 'file.save', 'text.insert']) {
        assert.ok(wcList.some((c) => c.id === id), `wordcraft missing ${id}`);
      }

      // GridCraft: preserves gridcraft-cli commands output.
      const gc = await run(['/usr/bin/ctl', 'commands', 'gridcraft']);
      assert.equal(gc.exitCode, 0, JSON.stringify(gc));
      for (const id of ['file.open', 'file.new', 'file.save', 'cell.set']) {
        assert.ok(gc.stdout.includes(id), `gridcraft missing ${id}`);
      }

      // DeckCraft: preserves deckcraft-cli commands output.
      const dc = await run(['/usr/bin/ctl', 'commands', 'deckcraft']);
      assert.equal(dc.exitCode, 0, JSON.stringify(dc));
      for (const id of ['file.open', 'file.new', 'file.save', 'slide.new']) {
        assert.ok(dc.stdout.includes(id), `deckcraft missing ${id}`);
      }

      // PdfCraft: --cli prints offline tools JSON; without a running window, `ctl commands pdfcraft`
      // fails cleanly and points to both `pdfcraft ctl ui.commands` and `pdfcraft-cli tools`.
      const pdfCli = await run(['/usr/bin/ctl', 'commands', 'pdfcraft', '--cli']);
      assert.equal(pdfCli.exitCode, 0, JSON.stringify(pdfCli));
      assert.ok(pdfCli.stdout.includes('doc_open'), 'pdfcraft --cli missing doc_open');

      const pdfLive = await run(['/usr/bin/ctl', 'commands', 'pdfcraft']);
      assert.notEqual(pdfLive.exitCode, 0, JSON.stringify(pdfLive));
      assert.match(pdfLive.stderr, /no running PDF window/);
      assert.match(pdfLive.stderr, /pdfcraft ctl ui\.commands/);
      assert.match(pdfLive.stderr, /pdfcraft-cli tools/);

      // Argument/JSON errors must NOT falsely report "requires a running pdfcraft window".
      const pdfBad = await run(['/usr/bin/ctl', 'commands', 'pdfcraft', '--badflag']);
      assert.notEqual(pdfBad.exitCode, 0, JSON.stringify(pdfBad));
      assert.match(pdfBad.stderr, /invalid JSON params/);
      assert.doesNotMatch(pdfBad.stderr, /requires a running pdfcraft window/);

      // Existing app command-list entries stay untouched.
      const rawDc = await run(['/usr/bin/deckcraft-cli', 'commands']);
      assert.equal(rawDc.exitCode, 0, JSON.stringify(rawDc));
      assert.equal(dc.stdout, rawDc.stdout);

      // Unknown apps exit 2 for both `ctl <app>` and `ctl commands <app>`.
      const badCmd = await run(['/usr/bin/ctl', 'commands', 'nosuchapp']);
      assert.equal(badCmd.exitCode, 2, JSON.stringify(badCmd));
      const badTop = await run(['/usr/bin/ctl', 'nosuchapp']);
      assert.equal(badTop.exitCode, 2, JSON.stringify(badTop));
    } finally {
      await box.shutdown();
    }
  });

  it('review #1: ctl --list rejects non-app arguments with exit 2 without self-exec recursion', async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(
        await cachedRootfsImage({
          label: 'office-ctl-all',
          appsDir: APPS_DIR,
          programs: ['busybox', 'wordcraft', 'gridcraft', 'deckcraft', 'pdfcraft'],
          fontCache: false,
        }),
      );
      const run = (argv: string[]) => box.exec(argv, { env: ENV, timeoutMs: 2500 });

      for (const argv of [
        ['/usr/bin/ctl', '--list', '--list'],
        ['/usr/bin/ctl', 'list', 'list'],
        ['/usr/bin/ctl', '--list', 'commands'],
        ['/usr/bin/ctl', '--list', 'nosuchapp'],
      ]) {
        const res = await run(argv);
        assert.equal(res.timedOut, false, `${argv.join(' ')} timed out (infinite exec loop)`);
        assert.equal(res.exitCode, 2, `${argv.join(' ')}: ${JSON.stringify(res)}`);
        assert.match(res.stderr, /unknown or uninstalled app/, `${argv.join(' ')}: ${res.stderr}`);
      }

      const listHelp = await run(['/usr/bin/ctl', '--list', '--help']);
      assert.equal(listHelp.exitCode, 0, JSON.stringify(listHelp));
      assert.match(listHelp.stdout, /USAGE:/);
    } finally {
      await box.shutdown();
    }
  });

  it('review #2a: ctl --list triggers zero lazy app downloads or execs when no windows run', async () => {
    const imageBytes = await cachedRootfsImage({
      label: 'office-ctl-all',
      appsDir: APPS_DIR,
      programs: ['busybox', 'wordcraft', 'gridcraft', 'deckcraft', 'pdfcraft'],
      fontCache: false,
    });
    const srv = await serveImageRanges(imageBytes);
    const { box } = bootH5Box({ audit: {} });
    try {
      await box.mountImage(srv.url);
      const run = (argv: string[]) => box.exec(argv, { env: ENV, timeoutMs: 30000 });

      // Warm up /bin/sh and /usr/bin/ctl so only lazy app reads count during idle `ctl --list`.
      const warm = await run(['/usr/bin/ctl', '--help']);
      assert.equal(warm.exitCode, 0, JSON.stringify(warm));
      const beforeAudit = (await box.audit!.read()).events.length;
      srv.reset();

      const emptyAll = await run(['/usr/bin/ctl', '--list']);
      assert.equal(emptyAll.exitCode, 0, JSON.stringify(emptyAll));
      assert.equal(emptyAll.stdout.trim(), '');
      assert.equal(emptyAll.stderr.trim(), '');

      const afterRange = srv.stats();
      assert.equal(afterRange.bytes, 0, `idle ctl --list downloaded ${afterRange.bytes} B in ${afterRange.requests} Range requests`);
      const execs = (await box.audit!.read()).events
        .slice(beforeAudit)
        .flatMap((e) => (e.type === 'exec' ? [e.path] : []));
      for (const app of ['wordcraft', 'gridcraft', 'deckcraft', 'pdfcraft']) {
        assert.ok(!execs.includes(`/usr/bin/${app}`), `idle ctl --list unexpectedly executed /usr/bin/${app}`);
      }
    } finally {
      await box.shutdown();
      await srv.close();
    }
  });

  it('review #2b: ctl --list surfaces broken live-PID socket errors and silently cleans stale sockets', async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(
        await cachedRootfsImage({
          label: 'office-ctl-all',
          appsDir: APPS_DIR,
          programs: ['busybox', 'wordcraft', 'gridcraft', 'deckcraft', 'pdfcraft'],
          fontCache: false,
        }),
      );
      const run = (argv: string[]) => box.exec(argv, { env: ENV, timeoutMs: 30000 });

      // Live PID with broken socket: `ctl --list` must exit 1 and preserve stderr error.
      const broken = await run([
        '/bin/sh',
        '-c',
        'sleep 30 & pid=$!; mkdir -p "$XDG_RUNTIME_DIR/wordcraft"; : > "$XDG_RUNTIME_DIR/wordcraft/control-$pid.sock"; /usr/bin/ctl --list; rc=$?; rm -f "$XDG_RUNTIME_DIR/wordcraft/control-$pid.sock"; kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; exit "$rc"',
      ]);
      assert.equal(broken.exitCode, 1, JSON.stringify(broken));
      assert.equal(broken.stdout.trim(), '');
      assert.match(broken.stderr, /wordcraft ctl:.*failed to connect/i);

      // Dead PID with stale socket: `ctl --list` removes it cleanly and exits 0 without noisy stderr.
      const stale = await run([
        '/bin/sh',
        '-c',
        'mkdir -p "$XDG_RUNTIME_DIR/wordcraft"; : > "$XDG_RUNTIME_DIR/wordcraft/control-999999.sock"; /usr/bin/ctl --list',
      ]);
      assert.equal(stale.exitCode, 0, JSON.stringify(stale));
      assert.equal(stale.stdout.trim(), '');
      assert.equal(stale.stderr.trim(), '');
      assert.equal(await box.exists('/run/user/0/wordcraft/control-999999.sock'), false, 'stale socket should be removed');
    } finally {
      await box.shutdown();
    }
  });

  it('review #3: toolbox-only image omits /usr/bin/ctl while bash-only image runs it via #!/bin/bash', async () => {
    // 1. Toolbox-only image (no busybox, no bash): no /usr/bin/ctl, docs + direct <app> ctl guidance kept.
    {
      const { box } = bootH5Box();
      try {
        await box.mountImage(
          await cachedRootfsImage({
            label: 'office-ctl-toolbox-only',
            appsDir: APPS_DIR,
            programs: ['wordcraft'],
            fontCache: false,
          }),
        );
        assert.equal(await box.exists('/usr/bin/ctl'), false, 'toolbox-only image must not contain /usr/bin/ctl');
        assert.equal(await box.exists('/usr/share/doc/h5box/office-ctl.md'), true);
        const notes = await box.readFile('/etc/h5box/agent.md', 'utf-8');
        assert.doesNotMatch(notes, /`ctl --help`/);
        assert.match(notes, /<app> ctl --help/);
      } finally {
        await box.shutdown();
      }
    }

    // 2. Bash-only image (no busybox): /usr/bin/ctl uses #!/bin/bash and runs cleanly.
    if (hasApp('bash')) {
      const { box } = bootH5Box();
      try {
        await box.mountImage(
          await cachedRootfsImage({
            label: 'office-ctl-bash-only',
            appsDir: APPS_DIR,
            programs: ['bash', 'wordcraft'],
            fontCache: false,
          }),
        );
        const script = await box.readFile('/usr/bin/ctl', 'utf-8');
        assert.match(script, /^#!\/bin\/bash\n/);
        const help = await box.exec(['/usr/bin/ctl', '--help'], { env: ENV, timeoutMs: 10000 });
        assert.equal(help.exitCode, 0, JSON.stringify(help));
        assert.match(help.stdout, /wordcraft-cli commands --json/);
        const list = await box.exec(['/usr/bin/ctl', '--list'], { env: ENV, timeoutMs: 10000 });
        assert.equal(list.exitCode, 0, JSON.stringify(list));
        assert.equal(list.stdout.trim(), '');
      } finally {
        await box.shutdown();
      }
    }
  });
});
