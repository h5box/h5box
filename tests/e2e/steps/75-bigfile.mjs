// External storage in the browser (src/kernel/fs/extfs.ts, docs/architecture.md 外部存储):
// files picked in the demo appear in /mnt/files and are read in place; /mnt/work
// is a directory of the origin private file system (OPFS) that survives a
// reload; the programs of bigfile-cases.ts run on both; a big file is written
// to OPFS, taken out with getFile() and downloaded, mounted again as a File,
// and checked against the host each time, while the browser's memory is
// sampled; ffmpeg (where the image has it) transcodes a video of that size
// from a File into OPFS, with its own encoders and with the browser's
// (WebCodecs), and the page plays what it wrote; the mounts through a box in
// a frame.
//
// OPFS runs in a persistent browser context of its own: Playwright's WebKit
// has none in its temporary contexts, and Chromium keeps a temporary one in
// memory, refusing files beyond a limit that follows the machine's memory
// (about 800 MiB in a container of 15 GB; tests/e2e/browser-quirks.mjs).
// BIGFILE_MIB=<n> sets the big file's size (default 96); a sparse file of
// 5 GiB + 7 checks the offsets beyond 4 GiB where the quota allows.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { BIGFILE_CASES } from '../../integration/bigfile-cases.ts';
import { serveHostFiles } from '../host-files.mjs';

const MiB = 2 ** 20;
const GiB = 2 ** 30;

/** The bytes `bigio write FILE n` writes (tests/programs/bigio.c), hashed. */
function bigioSha(mib) {
  const block = new Uint8Array(MiB);
  for (let i = 0; i < MiB; i++) block[i] = (i * 31 + 7) & 0xff;
  const h = createHash('sha256');
  for (let i = 0; i < mib; i++) {
    block[0] = i & 0xff;
    h.update(block);
  }
  return h.digest('hex');
}

/**
 * The kernel worker's V8 heap: the used heap and the ArrayBuffers it holds (Runtime.getHeapUsage),
 * through the DevTools protocol, which Playwright offers in Chromium only; null where there is none.
 * The worker is found among the page's own (auto-attach), not in the browser's list of targets: that
 * still has the kernel worker of a tab closed a moment ago, which never answers. Of the page's own,
 * the one that answers is asked, the newest first: once in ten runs the first one attached never did.
 */
async function kernelHeap(context, page) {
  let cdp;
  try {
    cdp = await context.newCDPSession(page);
  } catch {
    return null;
  }
  let nextId = 1;
  const waiting = new Map();
  /** The sessions of the page's kernel workers, in the order they were attached. */
  const sessions = [];
  cdp.on('Target.receivedMessageFromTarget', (e) => {
    const m = JSON.parse(e.message);
    waiting.get(m.id)?.(m.result ?? {});
    waiting.delete(m.id);
  });
  cdp.on('Target.attachedToTarget', (e) => {
    if (e.targetInfo.type === 'worker' && /kernel/.test(e.targetInfo.title + e.targetInfo.url)) sessions.push(e.sessionId);
  });
  cdp.on('Target.detachedFromTarget', (e) => {
    if (sessions.includes(e.sessionId)) sessions.splice(sessions.indexOf(e.sessionId), 1);
  });
  // Sessions of the page's, not flattened: Playwright's CDP sessions do not take a session id.
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });
  const ask = (sessionId, method, ms) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`the kernel worker's inspector did not answer ${method}`));
      }, ms);
      waiting.set(id, (result) => (clearTimeout(timer), resolve(result)));
      cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method }) }).catch(reject);
    });
  /** The session of a kernel worker that answers now. */
  const answering = async () => {
    for (const deadline = performance.now() + 10000; ; await new Promise((r) => setTimeout(r, 200))) {
      for (const sessionId of [...sessions].reverse()) {
        if (await ask(sessionId, 'Runtime.getHeapUsage', 2000).then(() => true, () => false)) return sessionId;
      }
      if (performance.now() > deadline) throw new Error(`none of the page's ${sessions.length} kernel workers answers its inspector`);
    }
  };
  let session = await answering();
  const call = async (method) => {
    try {
      return await ask(session, method, 60000);
    } catch (e) {
      // Once more, with whichever answers now.
      console.log(`     (${e.message}; ${sessions.length} kernel workers are attached: asking again)`);
      session = await answering();
      return ask(session, method, 60000);
    }
  };
  return {
    async bytes(collect) {
      if (collect) await call('HeapProfiler.collectGarbage');
      const h = await call('Runtime.getHeapUsage');
      return (h.usedSize ?? 0) + (h.backingStorageSize ?? 0);
    },
  };
}

const sha256File = (file) =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });

/**
 * Samples the memory of a browser's processes (Linux /proc): the one whose
 * command line names its profile directory, and all below it. Resident
 * anonymous and shared memory (RssAnon + RssShmem; WebAssembly memories are
 * shared), not the pages of files a process maps (RssFile), which the
 * system's page cache holds and can drop.
 */
function memorySampler(profile) {
  const read = (file) => {
    try {
      return fs.readFileSync(file, 'latin1');
    } catch {
      return '';
    }
  };
  const pids = () => {
    const all = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p));
    const parent = new Map(all.map((p) => [p, read(`/proc/${p}/stat`).replace(/^.*\) \S+ /, '').split(' ')[0]]));
    const ours = new Set(all.filter((p) => read(`/proc/${p}/cmdline`).includes(profile)));
    for (let grew = true; grew; ) {
      grew = false;
      for (const [p, pp] of parent) {
        if (ours.has(p) || !ours.has(pp)) continue;
        ours.add(p);
        grew = true;
      }
    }
    return [...ours];
  };
  const rss = () =>
    pids().reduce((sum, p) => {
      try {
        const status = fs.readFileSync(`/proc/${p}/status`, 'latin1');
        const kib = (key) => Number(new RegExp(`${key}:\\s+(\\d+)`).exec(status)?.[1] ?? 0);
        return sum + (kib('RssAnon') + kib('RssShmem')) * 1024;
      } catch {
        return sum;
      }
    }, 0);
  let peak = 0;
  let timer = null;
  return {
    rss,
    start() {
      peak = rss();
      timer = setInterval(() => (peak = Math.max(peak, rss())), 250);
    },
    stop() {
      clearInterval(timer);
      return peak;
    },
  };
}

export default async function ({ page, step, assert, capture, has, url, root, requested }) {
  const playwright = createRequire(path.join(root, 'package.json'))('playwright');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-bigfile-'));
  const small = path.join(work, 'small.txt');
  const rand = path.join(work, 'rand.bin');
  fs.writeFileSync(small, 'small file\n');
  const randBytes = new Uint8Array(3 * MiB + 17);
  for (let i = 0; i < randBytes.length; i += 65536) crypto.getRandomValues(randBytes.subarray(i, i + 65536));
  fs.writeFileSync(rand, randBytes);
  const randSha = createHash('sha256').update(randBytes).digest('hex');
  const files = await serveHostFiles((p) => (p === '/small.txt' ? small : p === '/data/rand.bin' ? rand : null));
  // 96 MiB is 3× the 32 MiB post-GC kernel heap ceiling asserted by sampled(): buffering the whole file still fails immediately.
  const bigMib = Number(process.env.BIGFILE_MIB || 96);
  const browserType = page.context().browser().browserType();

  /** Runs a shell script in the box of `p`; resolves with its exit code and output. */
  const sh = (p, script, env = {}) =>
    p.evaluate(
      async ([script, env]) => {
        let out = '';
        let err = '';
        const code = await window.h5box.run('/bin/sh', ['-c', script], {
          cwd: '/root',
          env,
          onStdout: (d) => (out += new TextDecoder().decode(d)),
          onStderr: (d) => (err += new TextDecoder().decode(d)),
        });
        return { code, out, err };
      },
      [script, env],
    );
  const until = async (what, check, ms = 30000) => {
    for (const end = performance.now() + ms; !(await check()); await new Promise((r) => setTimeout(r, 100))) {
      if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    }
  };
  const mounted = (p, fstype, at) => p.evaluate(([f, a]) => window.h5box.readFile('/proc/mounts', 'utf-8').then((m) => m.includes(` ${a} ${f} `)), [fstype, at]);
  const opfsHere = (p) => p.evaluate(() => navigator.storage.getDirectory().then(() => true, () => false));

  let persistent = null;
  let profile = null;
  const seen = requested.length;
  try {
    if (!(await has('/bin/busybox'))) {
      // The toolbox has none of the programs the cases use: the mount and getFile() alone.
      await step('bigfile: files picked in the page are in /mnt/files (without BusyBox)', async () => {
        await page.setInputFiles('#files-input', [small, rand]);
        await until('the mount', () => mounted(page, 'blobfs', '/mnt/files'));
        const r = await page.evaluate(async () => [
          await window.h5box.readFile('/mnt/files/small.txt', 'utf-8'),
          (await window.h5box.stat('/mnt/files/rand.bin')).size,
          await (await window.h5box.getFile('/mnt/files/small.txt')).text(),
        ]);
        assert.deepEqual(r, ['small file\n', 3 * MiB + 17, 'small file\n']);
      });
      return;
    }
    await step('bigfile: files picked in the page are in /mnt/files, read in place and never written', async () => {
      await page.setInputFiles('#files-input', [small, rand]);
      await until('the mount', () => mounted(page, 'blobfs', '/mnt/files'));
      const r = await capture('/bin/sh', ['-c', 'cat /mnt/files/small.txt; sha256sum /mnt/files/rand.bin | cut -d" " -f1; echo x > /mnt/files/new || echo read-only']);
      assert.equal(r.out.replace(/^sh: .*\n/m, ''), `small file\n${randSha}\nread-only\n`);
      assert.match(await page.textContent('#files-status'), /2 files, 3 MiB/);
    });

    await step('bigfile: the demo mounts its OPFS directory at /mnt/work, or says why not', async () => {
      if (await opfsHere(page)) {
        await until('/mnt/work', () => mounted(page, 'opfs', '/mnt/work'));
      } else {
        // WebKit's temporary contexts have no OPFS (browser-quirks.mjs).
        const status = () => page.textContent('#work-status');
        await until('a status', async () => /\/mnt\/work: .*not available/.test(await status())).catch(async (err) => {
          throw new Error(`${err.message}; the status says ${JSON.stringify(await status())}`);
        });
      }
    });

    // A browser of our own with a profile on disk: OPFS everywhere, files beyond memory.
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-profile-'));
    persistent = await browserType.launchPersistentContext(profile, { viewport: { width: 1280, height: 800 }, acceptDownloads: true });
    const memory = fs.existsSync('/proc/self/status') ? memorySampler(profile) : null;
    const p = persistent.pages()[0] ?? (await persistent.newPage());
    const boot = async () => {
      await p.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
      await until('/mnt/work', () => mounted(p, 'opfs', '/mnt/work'));
    };
    await p.goto(url);
    const { quota } = await p.evaluate(() => navigator.storage.estimate());
    // Chromium counts a sparse file whole against the quota. WebKit's is 1000 MB, does not give back
    // what files that are removed took, and once exceeded drops to 5 MiB (browser-quirks.mjs): an eighth
    // and a quarter of it, then.
    const big = quota >= 8 * GiB ? 5 * GiB + 7 : Math.floor(quota / 8);
    const mib = Math.min(bigMib, Math.floor((quota >= 8 * GiB ? quota * 0.6 : quota / 4) / MiB));
    console.log(`     OPFS quota ${(quota / GiB).toFixed(1)} GiB: sparse file of ${big} bytes, big file of ${mib} MiB`);

    await step('bigfile: OPFS at /mnt/work in a persistent context', boot);

    await step('bigfile: Blobs in directories at /mnt/blobs', async () => {
      const info = await p.evaluate(async (origin) => {
        const blob = async (p) => (await fetch(origin + p)).blob();
        return window.h5box.mount('/mnt/blobs', { type: 'files', files: [{ path: 'small.txt', blob: await blob('/small.txt') }, { path: 'data/rand.bin', blob: await blob('/data/rand.bin') }] });
      }, files.origin);
      assert.deepEqual(info, { path: '/mnt/blobs', fstype: 'blobfs', writable: 'never', files: 2, directories: 1, bytes: 3 * MiB + 17 + 11 });
    });

    // Pure VFS/CLI cases run in tests/integration/bigfile.test.ts; run only entries marked with `browser` in bigfile-cases.ts.
    const bigfileCases = BIGFILE_CASES.filter((c) => c.browser);
    assert.ok(bigfileCases.length > 0, 'no BIGFILE_CASES marked for browser');
    for (const c of bigfileCases) {
      await step(`bigfile: ${c.name}`, async () => {
        if (c.needs && !(await p.evaluate((n) => window.h5box.exists(`/usr/bin/${n}`), c.needs))) return console.log(`     (no ${c.needs})`);
        const r = await sh(p, c.script, { W: '/mnt/work', B: '/mnt/blobs', RAND_SHA: randSha, BIG: String(big), PATH: '/usr/bin:/bin' });
        assert.equal(r.out, c.expected, `exit ${r.code}\n--- stderr\n${r.err}`);
        assert.equal(r.code, 0, r.err);
      });
    }

    await step('bigfile: what is in OPFS survives a reload', async () => {
      // A name beyond ASCII too: Chromium on Linux takes one only in a UTF-8 locale (docs/local-dir.md).
      const w = await sh(p, 'echo kept > /mnt/work/kept.txt && echo 保留 > /mnt/work/会议纪要.txt && sync');
      assert.equal(w.code, 0, w.err);
      await p.reload();
      await boot();
      const r = await sh(p, 'cat /mnt/work/kept.txt /mnt/work/会议纪要.txt && ls /mnt/work | grep 会议 && rm /mnt/work/kept.txt /mnt/work/会议纪要.txt');
      assert.equal(r.out, 'kept\n保留\n会议纪要.txt\n', r.err);
    });

    await step('bigfile: a second tab cannot mount the same OPFS directory (EBUSY)', async () => {
      const second = await persistent.newPage();
      try {
        await second.goto(url);
        await second.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
        await until('its status', async () => /\/mnt\/work: EBUSY: .*another box/.test(await second.textContent('#work-status')));
        assert.equal(await mounted(second, 'opfs', '/mnt/work'), false);
      } finally {
        await second.close();
      }
    });

    const heap = await kernelHeap(persistent, p);
    /**
     * Runs `fn` while sampling the memory of the browser and of the kernel worker; resolves with its
     * result and a note of how much they grew by. The kernel worker reads and writes the file a
     * piece at a time: what it holds after a collection is what it held before, and what the
     * pieces leave behind until one is bounded too.
     */
    const sampled = async (what, fn) => {
      // What is still running after two minutes says where the box is, before the step's time runs out.
      const slow = setTimeout(async () => {
        const state = p.evaluate(() => window.h5box.processes()).then(
          (ps) => JSON.stringify(ps.map((x) => [x.pid, x.comm, x.state, ...x.threads.map((t) => `${t.call}/${t.channel}`)])),
          (e) => `error: ${e.message}`,
        );
        const answer = await Promise.race([state, new Promise((resolve) => setTimeout(resolve, 20000, 'no answer from the kernel in 20 s'))]);
        console.log(`     (${what}: still running after 120 s; the box's processes: ${answer})`);
      }, 120000);
      const heapBase = heap ? await heap.bytes(true) : 0;
      const base = memory?.rss() ?? 0;
      let heapPeak = heapBase;
      let polling = true;
      const poll = heap && (async () => {
        while (polling) {
          heapPeak = Math.max(heapPeak, await heap.bytes(false));
          await new Promise((r) => setTimeout(r, 1000));
        }
      })();
      memory?.start();
      let result;
      try {
        result = await fn();
      } finally {
        clearTimeout(slow);
        polling = false;
        await poll;
      }
      const notes = [];
      if (memory) notes.push(`browser processes +${Math.round((memory.stop() - base) / MiB)} MiB at the most`);
      if (heap) {
        const after = await heap.bytes(true);
        notes.push(`kernel worker heap +${Math.round((heapPeak - heapBase) / MiB)} MiB at the most, +${Math.round((after - heapBase) / MiB)} after a collection`);
        assert.ok(heapPeak - heapBase < 256 * MiB && after - heapBase < 32 * MiB, notes.at(-1));
      }
      return [result, notes.length ? ` [${notes.join('; ')}]` : ''];
    };
    let saved = null;

    await step(`bigfile: ${mib} MiB written to OPFS, read, taken out with getFile(), downloaded, and mounted again as a File`, async () => {
      const expected = bigioSha(mib);
      const [io, ioGrew] = await sampled('bigio', () => sh(p, `/opt/tests/bigio write /mnt/work/big.bin ${mib} && /opt/tests/bigio read /mnt/work/big.bin && /opt/tests/bigio random /mnt/work/big.bin 500 && sha256sum /mnt/work/big.bin`));
      assert.equal(io.code, 0, io.err);
      assert.equal(io.out.split('\n')[3].split(' ')[0], expected);
      const files = await sh(p, '/opt/tests/bigio files /mnt/work/many 200');
      assert.equal(files.code, 0, files.err);
      // Out of the box without reading it: a File of OPFS, downloaded as the demo does.
      const [downloaded, dlGrew] = await sampled('the download', async () => {
        const download = p.waitForEvent('download');
        await p.fill('#download input[name=path]', '/mnt/work/big.bin');
        await p.click('#download button');
        return (await download).path();
      });
      saved = downloaded;
      assert.equal(await sha256File(saved), expected);
      // That File as input, in /mnt/bigblob.
      const [b, blobGrew] = await sampled('getFile()', async () => {
        const size = await p.evaluate(async () => {
          const file = await window.h5box.getFile('/mnt/work/big.bin');
          await window.h5box.mount('/mnt/bigblob', { type: 'files', files: [file] });
          return file.size;
        });
        assert.equal(size, mib * MiB);
        return sh(p, '/opt/tests/bigio read /mnt/bigblob/big.bin && sha256sum /mnt/bigblob/big.bin');
      });
      assert.equal(b.code, 0, b.err);
      assert.equal(b.out.split('\n')[1].split(' ')[0], expected);
      assert.equal((await sh(p, 'umount /mnt/bigblob; rm /mnt/work/big.bin')).code, 0);
      console.log(
        `     OPFS: ${io.out.split('\n').slice(0, 3).join('; ')}${ioGrew}\n     ${files.out.trim()}\n` +
          `     downloaded${dlGrew}\n     the File: ${b.out.split('\n')[0]}${blobGrew}`,
      );
    });

    await step(`bigfile: a file of ${bigMib} MiB picked in the page is read in place`, async () => {
      // The download when it was that big; WebKit's quota keeps OPFS files smaller: one written here then.
      let file = saved;
      if (mib !== bigMib || !file) {
        file = path.join(work, 'picked.bin');
        const block = new Uint8Array(MiB);
        for (let i = 0; i < MiB; i++) block[i] = (i * 31 + 7) & 0xff;
        const fd = fs.openSync(file, 'w');
        for (let i = 0; i < bigMib; i++) {
          block[0] = i & 0xff;
          fs.writeSync(fd, block);
        }
        fs.closeSync(fd);
      }
      const [picked, pickGrew] = await sampled('the picked file', async () => {
        await p.setInputFiles('#files-input', file);
        await until('the picked file', async () => /1 file,/.test(await p.textContent('#files-status')));
        return sh(p, 'f=$(ls /mnt/files) && /opt/tests/bigio read /mnt/files/$f && sha256sum /mnt/files/$f');
      });
      assert.equal(picked.code, 0, picked.err);
      assert.equal(picked.out.split('\n')[1].split(' ')[0], bigioSha(bigMib));
      console.log(`     picked: ${picked.out.split('\n')[0]}${pickGrew}`);
    });

    if (await p.evaluate(() => window.h5box.exists('/usr/bin/ffmpeg'))) {
      await step("bigfile: ffmpeg transcodes a big video from a File into OPFS (its own encoders, then the browser's), and the page plays the result", async () => {
        // Raw 720p frames and PCM (~33 MiB/s), capped at 3 s (~100 MiB, >3× the 32 MiB kernel heap ceiling) and a quarter
        // of what the quota has left: WebKit's has no room by now (it charges files more than their size: browser-quirks.mjs).
        const { quota, usage } = await p.evaluate(() => navigator.storage.estimate());
        const seconds = Math.min(3, Math.floor((Math.min(mib * MiB, (quota - usage) / 4)) / (25 * (1280 * 720 * 1.5 + 7680))));
        if (seconds < 2) return console.log(`     (no room in OPFS: ${Math.round((quota - usage) / MiB)} MiB left)`);
        const frame = seconds * 25 - 10;
        const ff = 'ffmpeg -hide_banner -loglevel error -nostdin -y';
        const src = `testsrc2=size=1280x720:rate=25:duration=${seconds}`;
        const made = await sh(p, `${ff} -f lavfi -i ${src} -f lavfi -i sine=frequency=440:sample_rate=48000:duration=${seconds} -c:v rawvideo -pix_fmt yuv420p -c:a pcm_s16le /mnt/work/in.mkv && stat -c %s /mnt/work/in.mkv`);
        assert.equal(made.code, 0, made.err);
        // The page's File of it at /mnt/media, as one picked from the disk would be: its index is at the end.
        const size = await p.evaluate(async () => {
          const file = await window.h5box.getFile('/mnt/work/in.mkv');
          await window.h5box.mount('/mnt/media', { type: 'files', files: [file] });
          return file.size;
        });
        assert.equal(size, Number(made.out));
        const seek = `a=$(${ff} -ss ${frame / 25} -i /mnt/media/in.mkv -an -frames:v 1 -f md5 -)
[ -n "$a" ] && [ "$a" = "$(${ff} -f lavfi -i ${src} -vf trim=start_frame=${frame}:end_frame=${frame + 1} -pix_fmt yuv420p -f md5 -)" ] && echo frame ${frame} by seeking
`;
        /**
         * The File to a 360p WebM in OPFS with the given encoders, which the page then plays: its size, the time and
         * the memory. Null where ffmpeg has not got the browser's encoders (it says so when it opens them).
         */
        const transcode = async (encoders, before = '') => {
          const t0 = performance.now();
          const [r, grew] = await sampled('ffmpeg', () =>
            sh(p, `${before}${ff} -i /mnt/media/in.mkv -vf scale=640:360 ${encoders} /mnt/work/out.webm || exit
ffprobe -v error -show_entries stream=codec_name,width,height -of csv=p=0 /mnt/work/out.webm | tr '\\n' ' '
ffprobe -v error -count_frames -select_streams v -show_entries stream=nb_read_frames -of csv=p=0 /mnt/work/out.webm
stat -c %s /mnt/work/out.webm`),
          );
          const took = performance.now() - t0;
          if (r.code !== 0 && /_webcodecs/.test(encoders) && /WebCodecs cannot encode|no WebCodecs in this box|Unknown encoder/.test(r.err)) return null;
          assert.equal(r.code, 0, r.err);
          const out = r.out.trim().split('\n');
          assert.deepEqual(out.slice(0, -1), [...(before ? [`frame ${frame} by seeking`] : []), `vp9,640,360 opus ${seconds * 25}`], r.err);
          // Out of OPFS as a File, to a <video> element where the browser plays VP9 and Opus.
          const played = await p.evaluate(async () => {
            const video = document.createElement('video');
            if (!video.canPlayType('video/webm; codecs="vp9, opus"')) return null;
            video.muted = true;
            video.src = URL.createObjectURL(await window.h5box.getFile('/mnt/work/out.webm'));
            await new Promise((resolve, reject) => {
              video.onloadedmetadata = resolve;
              video.onerror = () => reject(new Error(`the browser cannot play it: ${video.error?.message}`));
            });
            const seen = [video.videoWidth, video.videoHeight, Math.round(video.duration)];
            URL.revokeObjectURL(video.src);
            return seen;
          });
          if (played) assert.deepEqual(played, [640, 360, seconds]);
          return `${Math.round(Number(out.at(-1)) / 1024)} KiB in ${(took / 1000).toFixed(1)} s, ${played ? 'played by the page' : 'not played: the browser has no VP9 with Opus'}${grew}`;
        };
        const software = await transcode('-c:v libvpx-vp9 -deadline realtime -cpu-used 8 -b:v 500k -c:a libopus -b:a 48k', seek);
        // The same with the browser's own encoders (ffmpeg's *_webcodecs, through /dev/webcodecs).
        const browsers = await transcode('-c:v vp9_webcodecs -b:v 500k -c:a opus_webcodecs -b:a 48k');
        assert.equal((await sh(p, 'umount /mnt/media; rm /mnt/work/in.mkv /mnt/work/out.webm')).code, 0);
        console.log(`     ffmpeg: ${Math.round(size / MiB)} MiB of 720p (${seconds * 25} frames) to a 360p WebM of ${software}`);
        console.log(`     with the browser's VP9 and Opus encoders: ${browsers ?? 'not here (no WebCodecs, or without these encoders)'}`);
      });
    }

    await step('bigfile: a box in a frame mounts Files and OPFS and gives files out', async () => {
      const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;
      const fp = await persistent.newPage();
      try {
        await fp.goto(`${url}?frame=${encodeURIComponent(frameUrl)}`);
        await fp.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
        await fp.setInputFiles('#files-input', [small, rand]);
        await until('the mount', () => mounted(fp, 'blobfs', '/mnt/files'));
        // OPFS of the frame's origin.
        await until('/mnt/work', () => mounted(fp, 'opfs', '/mnt/work'));
        const r = await sh(fp, 'sha256sum /mnt/files/rand.bin | cut -d" " -f1; echo framed > /mnt/work/framed.txt');
        assert.equal(r.out, `${randSha}\n`, r.err);
        const back = await fp.evaluate(async () => {
          const a = await window.h5box.getFile('/mnt/work/framed.txt');
          const b = await window.h5box.getFile('/mnt/files/small.txt');
          const texts = [await a.text(), await b.text()];
          await window.h5box.remove('/mnt/work/framed.txt');
          return [a instanceof File, a.name, ...texts];
        });
        assert.deepEqual(back, [true, 'framed.txt', 'framed\n', 'small file\n']);
      } finally {
        await fp.close();
      }
    });
  } finally {
    await persistent?.close();
    await files.close();
    fs.rmSync(work, { recursive: true, force: true });
    if (profile) fs.rmSync(profile, { recursive: true, force: true });
    // Loads of other pages: a later step counts worker-script downloads for the first page's.
    for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
  }
}
