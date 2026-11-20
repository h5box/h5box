// FFmpeg's *_webcodecs codecs (tools/toolchain/patches/ffmpeg-webcodecs.patch)
// under Node.js, which has no WebCodecs: with no codec host the device is
// missing and the codecs say so; with the fake host of fake-codecs.ts
// (lossless "codecs" picked by the codec string "fake...") the plumbing is
// checked exactly: frames, odd sizes, timestamps, key frames, audio sample
// formats, draining, back-pressure, the dts of an encoder that reorders, a
// codec that fails, the extradata a container header needs. The browsers' real codecs are tested in
// tests/e2e/steps/73-ffmpeg-webcodecs.mjs. Skips itself without an
// ffmpeg.wasm built with the patch in demo/apps.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Kernel, createNodePlatform, mountImage, run } from '../../src/node/index.ts';
import { createFakeCodecs, type FakeCodecs } from './fake-codecs.ts';
import { APPS_DIR, bootRootfs, hasApp, rootfsImage, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/bin:/bin', TERM: 'xterm-256color' };
const ready = hasApp('ffmpeg') && hasApp('busybox') && readFileSync(join(APPS_DIR, 'ffmpeg.wasm')).includes('vp9_webcodecs');

const VARS = String.raw`
set -e
mkdir -p /tmp/wc && cd /tmp/wc
ff() { ffmpeg -hide_banner -loglevel error -nostdin -y "$@"; }
[ -f src.y4m ] || ff -f lavfi -i testsrc2=size=320x240:rate=25:duration=2 -pix_fmt yuv420p src.y4m
[ -f odd.y4m ] || ff -f lavfi -i testsrc2=size=320x240:rate=25:duration=1 -vf scale=321:241 -pix_fmt yuv420p odd.y4m
[ -f src.wav ] || ff -f lavfi -i sine=frequency=440:sample_rate=48000:duration=1 -ac 2 src.wav
# "<what> same" when the two inputs decode to the same frames (pts and md5 of each).
frames() { ff "$@" -f framemd5 - | grep -v '^#'; }
`;

/** Runs a BusyBox shell script, returning its exit code and output (stdout, then stderr). */
async function sh(kernel: Kernel, script: string): Promise<{ code: number | null; out: string; err: string }> {
  const r = await run(kernel, { path: '/bin/busybox', argv: ['sh', '-c', VARS + script], env: ENV, cwd: '/root', timeoutMs: 180000 });
  return { code: r.code, out: r.stdout, err: r.stderr };
}

describe('ffmpeg with *_webcodecs codecs', { skip: !ready && 'no ffmpeg.wasm with the webcodecs patch in demo/apps' }, () => {
  it('says there is no WebCodecs in a box without them, and the software codec does the job', async () => {
    const t: TestKernel = await bootRootfs();
    try {
      const r = await sh(t.kernel, String.raw`
        ff -i src.y4m -frames:v 5 -c:v vp9_webcodecs -f null - 2>err || echo "encoder exit $?"
        grep -o 'There are no WebCodecs in this box' err
        ff -c:v vp9_webcodecs -i src.y4m -f null - 2>err || echo "decoder exit $?"
        ff -i src.y4m -frames:v 5 -c:v vp9_webcodecs -f null - 2>/dev/null || ff -i src.y4m -frames:v 5 -c:v libvpx-vp9 -f null - && echo "fell back"
      `);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /^encoder exit \d+\nThere are no WebCodecs in this box\ndecoder exit \d+\nfell back\n$/);
    } finally {
      t.stop();
    }
  });

  describe('with a codec host', () => {
    let kernel: Kernel;
    let fake: FakeCodecs;
    before(async () => {
      fake = createFakeCodecs();
      kernel = new Kernel({ platform: { ...createNodePlatform({}), webcodecs: fake.host } });
      kernel.start();
      await mountImage(kernel, await rootfsImage());
    });
    after(() => kernel?.stop());
    /** Every codec and output the device was given back is closed. */
    const allClosed = (): void => {
      assert.equal(fake.counts.closed, fake.counts.opened, 'codecs left open');
      assert.equal(fake.counts.outputs, 0, 'outputs left open');
    };

    it('refuses a codec the browser does not have, saying what to use instead', async () => {
      const r = await sh(kernel, String.raw`
        ff -i src.y4m -frames:v 5 -c:v vp9_webcodecs -f null - 2>err || echo "exit $?"
        grep -o "This browser's WebCodecs cannot encode this (codec=vp09.00.30.08 [^)]*): use a software encoder instead." err
      `);
      assert.match(r.out, /^exit \d+\nThis browser's WebCodecs cannot encode this \(codec=vp09\.00\.30\.08 width=320 height=240 framerate=25 latencyMode=quality\): use a software encoder instead\.\n$/, r.err);
      allClosed();
    });

    it('encodes and decodes pictures losslessly: the same frames and timestamps, odd sizes too', async () => {
      const r = await sh(kernel, String.raw`
        for src in src.y4m odd.y4m; do
          ff -i $src -c:v vp8_webcodecs -codec_string fake -f nut a.nut
          frames -i $src > want
          frames -c:v vp8_webcodecs -codec_string fake -i a.nut > got
          cmp want got && echo "$src: $(wc -l < got) frames the same"
        done
        # A frame rate whose time base is not a whole number of microseconds.
        ff -i src.y4m -vf fps=30000/1001 -c:v vp8_webcodecs -codec_string fake -f nut b.nut
        frames -i src.y4m -vf fps=30000/1001 > want
        frames -c:v vp8_webcodecs -codec_string fake -i b.nut > got
        cmp want got && echo "29.97 fps: the same"
      `);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out, 'src.y4m: 50 frames the same\nodd.y4m: 25 frames the same\n29.97 fps: the same\n');
      allClosed();
    });

    it('makes key frames every -g frames and where -force_key_frames says', async () => {
      const r = await sh(kernel, String.raw`
        ff -i src.y4m -c:v vp8_webcodecs -codec_string fake -g 20 -f nut a.nut
        ffprobe -v error -show_entries packet=flags -of csv=p=0 a.nut | grep -n K | cut -d: -f1 | tr '\n' ' '; echo
        ff -i src.y4m -c:v vp8_webcodecs -codec_string fake -g 0 -force_key_frames 0.4,1.2 -f nut a.nut
        ffprobe -v error -show_entries packet=flags -of csv=p=0 a.nut | grep -n K | cut -d: -f1 | tr '\n' ' '; echo
      `);
      assert.equal(r.code, 0, r.err);
      // Packets 1, 21, 41 (frames 0, 20, 40); then the first and frames 10 and 30.
      assert.equal(r.out, '1 21 41 \n1 11 31 \n');
      allClosed();
    });

    it('drains what the decoder holds back at the end, under back-pressure, with two encoders at once', async () => {
      const r = await sh(kernel, String.raw`
        ff -i src.y4m -map 0:v -map 0:v -c:v vp8_webcodecs -codec_string fake+delay2 -f nut two.nut
        frames -i src.y4m > want
        frames -c:v vp8_webcodecs -codec_string fake+reorder -i two.nut -map 0:0 > got && cmp want got && echo "first: held back, all out"
        frames -c:v vp8_webcodecs -codec_string fake -i two.nut -map 0:1 > got && cmp want got && echo "second: the same"
      `);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out, 'first: held back, all out\nsecond: the same\n');
      allClosed();
    });

    it('encodes and decodes audio losslessly in the sample format it gets (AAC, Opus)', async () => {
      // The decoders' streams are not real AAC or Opus: the probing of the input by FFmpeg's own decoders
      // complains (-loglevel fatal there); the bytes that come out are what is checked.
      const r = await sh(kernel, String.raw`
        ff -i src.wav -f s16le want.raw
        for c in aac opus; do for fmt in s16 fltp; do
          ff -i src.wav -sample_fmt $fmt -c:a "$c"_webcodecs -codec_string fake -f nut a.nut
          ffmpeg -hide_banner -loglevel fatal -nostdin -y -c:a "$c"_webcodecs -codec_string fake -i a.nut -f s16le got.raw
          cmp want.raw got.raw && echo "$c $fmt: the same"
        done; done
        ffprobe -v quiet -show_entries stream=extradata_size -of csv=p=0 a.nut
      `);
      assert.equal(r.code, 0, r.err);
      // Opus always has its OpusHead (19 bytes) for the container: from a frame encoded at init.
      assert.equal(r.out, 'aac s16: the same\naac fltp: the same\nopus s16: the same\nopus fltp: the same\n19\n');
      allClosed();
    });

    it('trims the end padding of a stream whose last output came before the end went in (Vorbis)', async () => {
      // The fake decoder as Chromium's Vorbis one: an output has the timestamp of the packet before, so only the
      // last output can take the last packet's padding (832 samples). Through a pipe that ends a second after the
      // last packet the decoder has handed out every output before the end goes in. Ogg copied into Matroska: there
      // the last packet lasts a whole block (21 ms, which the fake decodes to 1008 samples) with the padding as its
      // DiscardPadding (the fake decodes the Ogg packet's own 192 samples, which the padding does not fit).
      const r = await sh(kernel, String.raw`
        samples() { ffprobe -v error -show_entries stream=duration_ts -of csv=p=0 "$1"; }
        ff -i src.wav -c:a libvorbis v.ogg
        ff -i v.ogg -c copy v.mkv
        ffprobe -v error -show_entries packet_side_data=discard_padding -of csv=p=0 v.mkv | grep .
        ff -c:a vorbis_webcodecs -codec_string fake+silence+late -i v.mkv web.wav
        ( cat v.mkv; sleep 1 ) | ff -c:a vorbis_webcodecs -codec_string fake+silence+late -i - slow.wav
        echo "$(samples web.wav) $(samples slow.wav)"
      `);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out, '832\n47216 47216\n');
      allClosed();
    });

    it('gives the packets of an H.264 encoder that reorders (B-frames) a dts of their own', async () => {
      // WebCodecs gives no dts; Firefox's H.264 encoder makes B-frames. The fake one swaps pairs of frames.
      // framecrc lists what the encoder gave: dts, pts per packet (NUT, Matroska keep pts only).
      const r = await sh(kernel, String.raw`
        ff -i src.y4m -c:v h264_webcodecs -codec_string fake+reorder -f framecrc - | grep -v '^#' | tr -d ' ' > ts
        awk -F, 'NR > 1 && $2 <= d { bad++ } $2 > $3 { bad++ } { d = $2 } END { print NR " packets, " bad + 0 " bad dts" }' ts
        cut -d, -f3 ts | sort -n | tr '\n' ' ' > got; ff -i src.y4m -f framemd5 - | grep -v '^#' | cut -d, -f3 | tr -d ' ' | tr '\n' ' ' > want
        cmp -s got want && echo "pts: every frame's" || { cat got; echo; cat want; }
      `);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out, "50 packets, 0 bad dts\npts: every frame's\n");
      allClosed();
    });

    it('takes the extradata of a container header from a first frame encoded at init', async () => {
      const r = await sh(kernel, String.raw`
        ff -i src.y4m -c:v av1_webcodecs -codec_string fake -flags +global_header -f nut a.nut
        ffprobe -v quiet -show_entries stream=extradata_size -of csv=p=0 a.nut
        ffprobe -v quiet -count_packets -show_entries stream=nb_read_packets -of csv=p=0 a.nut
      `);
      assert.equal(r.code, 0, r.err);
      // The fake encoder's description is 4 bytes; the frame encoded for it is not in the output.
      assert.equal(r.out, '4\n50\n');
      allClosed();
    });

    it('stops with the browser codec\'s own message when the codec fails', async () => {
      const r = await sh(kernel, String.raw`
        ff -i src.y4m -c:v vp8_webcodecs -codec_string fake+fail5 -f nut a.nut 2>err || echo "exit $?"
        grep -o "the browser's codec failed: EncodingError: fake failure" err | head -1
        # A decoder that fails: said once, and the rest of the stream is passed over (ffmpeg asks again after an
        # error, and an error that came back each time would never end).
        ff -i src.y4m -c:v vp8_webcodecs -codec_string fake -f nut b.nut
        ff -c:v vp8_webcodecs -codec_string fake+fail5 -i b.nut -f null - 2>err || true
        grep -c "the browser's codec failed: EncodingError: fake failure" err
      `);
      assert.match(r.out, /^exit \d+\nthe browser's codec failed: EncodingError: fake failure\n1\n$/, r.err);
      allClosed();
    });
  });
});
