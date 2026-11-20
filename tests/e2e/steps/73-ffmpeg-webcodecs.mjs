// FFmpeg's *_webcodecs codecs (tools/toolchain/patches/ffmpeg-webcodecs.patch)
// with the browser's own WebCodecs, through /dev/webcodecs. Each video codec
// the browser has encodes 2 s of 720p into Matroska (frames, key frames,
// duration and PSNR checked), and what it made is decoded back with the
// browser's decoder and with FFmpeg's (the same pictures, or close ones where
// the browser decodes to RGB); both are timed against FFmpeg's own codecs with
// the same command. An H.264 clip with B-frames keeps its timestamps, from MP4
// (avcC) and from MPEG-TS (Annex B); Opus and AAC encode and decode, MP3,
// FLAC and Vorbis decode (Vorbis also from a pipe that ends a second after its
// last packet, the padding trimmed); a codec the browser lacks fails at open with a clear
// message and ffmpeg falls back to software. Without WebCodecs only that
// message is checked; without an ffmpeg.wasm built with the patch, nothing.
import { survives } from './72-webcodecs.mjs';

const VIDEO = [
  // name, FFmpeg's codec, a codec string for the crash check, FFmpeg's own encoder and decoder
  ['VP8', 'vp8', 'vp8', 'libvpx', 'vp8'],
  ['VP9', 'vp9', 'vp09.00.31.08', 'libvpx-vp9', 'vp9'],
  ['AV1', 'av1', 'av01.0.05M.08', null, 'libdav1d'],
  ['H.264', 'h264', 'avc1.640028', 'libopenh264', 'h264'],
];

/**
 * Pictures a browser's own decoder gets wrong: logged, not failed. WebKit's VP9 (72-webcodecs,
 * browser-quirks.mjs); Firefox converts to RGB with neither BT.601 nor BT.709 where a VP9 or H.264
 * stream does not say its colours (its own encoders' do not; with them written in, as libvpx does or
 * -bsf:v vp9_metadata, h264_metadata add, it is right), and AV1 at 720p likewise.
 */
const WRONG_PICTURES = { webkit: ['VP9'], firefox: ['VP9', 'AV1', 'H.264'] };

/** 1.2 s of 160x120 H.264 High with B-frames (IBBP...), made by x264: pts 0-29 in display order. */
const BFRAMES_MP4 = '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';

const VARS = String.raw`
set -e
mkdir -p /tmp/fw && cd /tmp/fw
ff() { ffmpeg -hide_banner -loglevel error -nostdin -y "$@"; }
probe() { ffprobe -v error "$@"; }
# The picture: 2 s of 720p at 30 fps, tagged BT.601 (as the browsers' encoders are told).
SRC='testsrc2=size=1280x720:rate=30:duration=2,format=yuv420p,setparams=range=tv:colorspace=smpte170m:color_primaries=smpte170m:color_trc=smpte170m'
TONE='sine=frequency=440:sample_rate=48000:duration=2'
psnr() { ffmpeg -hide_banner -nostdin "$@" -lavfi '[0:v]format=yuv420p[a];[a][1:v]psnr=shortest=1' -f null - 2>&1 | sed -n 's/.*average:\([0-9.inf]*\).*/\1/p'; }
samples() { probe -show_entries stream=duration_ts -of csv=p=0 "$1"; }
level() { ffmpeg -hide_banner -nostdin -i "$1" -af astats=measure_perchannel=none -f null - 2>&1 | sed -n 's/.*RMS level dB: \([-0-9.]*\).*/\1/p' | tail -1; }
sdr() { ffmpeg -hide_banner -nostdin -i "$1" -i "$2" -lavfi '[0:a][1:a]asisdr' -f null - 2>&1 | sed -n 's/.*SI-SDR ch0: \([-0-9.inf]*\).*/\1/p' | tail -1; }
`;

/** key=value pairs of a script's output. */
const fields = (out) => Object.fromEntries([...out.matchAll(/(\w+)=(\S*)/g)].map(([, k, v]) => [k, v]));
/** A dB figure of FFmpeg's ("inf" for identical). */
const num = (v) => (String(v).trim() === 'inf' ? Infinity : Number(v));

export default async function ({ page, step, assert, has, capture, url, browserName }) {
  if (!(await has('/usr/bin/ffmpeg')) || !(await has('/bin/busybox'))) return;
  const sh = (script) => capture('/bin/busybox', ['sh', '-c', VARS + script]);
  /** Runs a script, failing on a non-zero exit, and how long it took. */
  const timed = async (script) => {
    const t0 = performance.now();
    const r = await sh(script);
    assert.equal(r.code, 0, r.out);
    return [r.out, Math.round(performance.now() - t0)];
  };
  const encoders = (await capture('/usr/bin/ffmpeg', ['-hide_banner', '-encoders'])).out;
  const decoders = (await capture('/usr/bin/ffmpeg', ['-hide_banner', '-decoders'])).out;
  if (!/\bvp9_webcodecs\b/.test(encoders)) return;
  const hasCodec = (list, name) => name && new RegExp(`^ \\S+ ${name} `, 'm').test(list);

  if (!(await page.evaluate(() => typeof VideoEncoder === 'function'))) {
    await step('ffmpeg webcodecs: without WebCodecs the codecs say so, and the software one does the job', async () => {
      const r = await sh(String.raw`
        ff -f lavfi -i "$SRC" -frames:v 5 -c:v vp9_webcodecs -f null - 2>err || echo "exit $?"
        grep -o 'There are no WebCodecs in this box' err
        ff -f lavfi -i "$SRC" -frames:v 5 -c:v vp9_webcodecs -f null - 2>/dev/null || ff -f lavfi -i "$SRC" -frames:v 5 -c:v libvpx-vp9 -f null - && echo "fell back"`);
      assert.match(r.out, /^exit \d+\nThere are no WebCodecs in this box\nfell back\n$/);
    });
    return;
  }

  let source = 0;
  await step('ffmpeg webcodecs: a codec the browser lacks fails at open, clearly, and ffmpeg falls back', async () => {
    // HEVC encoding (Chromium and Firefox have none), else 10-bit VP9 (WebKit has none).
    const lacking = (await page.evaluate(() => VideoEncoder.isConfigSupported({ codec: 'hvc1.1.6.L93.B0', width: 1280, height: 720 })))
      .supported
      ? '-pix_fmt yuv420p10le -c:v vp9_webcodecs'
      : '-c:v hevc_webcodecs';
    const r = await sh(String.raw`
      ff -f lavfi -i "$SRC" -frames:v 5 ${lacking} -f null - 2>err || { echo "exit $?"; grep -o 'cannot encode' err; }
      ff -f lavfi -i "$SRC" -frames:v 5 ${lacking} -f null - 2>/dev/null || ff -f lavfi -i "$SRC" -frames:v 5 -c:v libvpx -f null - && echo "fell back"`);
    assert.equal(r.code, 0, r.out);
    console.log(`  ${lacking}: ${r.out === 'fell back\n' ? 'this browser has it: nothing to fail here' : '"cannot encode", fell back to libvpx'}`);
    if (r.out !== 'fell back\n') assert.match(r.out, /^exit \d+\ncannot encode\nfell back\n$/);
    const [, ms] = await timed('ff -f lavfi -i "$SRC" -f null -');
    source = ms;
    console.log(`  the source alone (testsrc2, 60 frames of 720p): ${ms} ms, part of every encoding time below`);
  });

  for (const [name, codec, string, swEnc, swDec] of VIDEO) {
    const there = await page.evaluate(async (codec) => (await VideoEncoder.isConfigSupported({ codec, width: 1280, height: 720 })).supported, string);
    if (!there) {
      const r = await sh(`ff -f lavfi -i "$SRC" -frames:v 1 -c:v ${codec}_webcodecs -f null - 2>&1 || true`);
      console.log(`  ${name}: no encoder in this browser; ffmpeg says: ${r.out.trim().split('\n')[0]}`);
      assert.match(r.out, /cannot encode/);
      continue;
    }
    // Tried in a page of its own first: WebKit's AV1 encoder takes the page down.
    if (!(await survives(page, url, string))) {
      console.log(`  ${name}: the browser's own encoder and decoder do not get through 16 frames (crash or error): skipped`);
      continue;
    }
    await step(`ffmpeg webcodecs: ${name} 720p encoded (frames, key frames, duration, PSNR) and decoded back`, async () => {
      const [enc, encMs] = await timed(String.raw`
        ff -f lavfi -i "$SRC" -c:v ${codec}_webcodecs -b:v 4M -g 30 w-${codec}.mkv
        echo "frames=$(probe -count_packets -show_entries stream=nb_read_packets -of csv=p=0 w-${codec}.mkv)"
        echo "keys=$(probe -show_entries packet=flags -of csv=p=0 w-${codec}.mkv | grep -n K | cut -d: -f1 | tr '\n' ,)"
        echo "duration=$(probe -show_entries format=duration -of csv=p=0 w-${codec}.mkv)"
        echo "kbps=$(( $(wc -c < w-${codec}.mkv) * 8 / 2000 ))"`);
      const e = fields(enc);
      // Frame by frame (-r): Matroska keeps milliseconds, and by timestamp a frame can meet its neighbour.
      const quality = Number((await sh(`psnr -r 30 -i w-${codec}.mkv -f lavfi -i "$SRC"`)).out);
      let swEncMs = null;
      if (hasCodec(encoders, swEnc)) [, swEncMs] = await timed(`ff -f lavfi -i "$SRC" -c:v ${swEnc} -b:v 4M -g 30 s-${codec}.mkv`);
      const [, decMs] = await timed(`ff -c:v ${codec}_webcodecs -i w-${codec}.mkv -f null -`);
      const [, swDecMs] = await timed(`ff -c:v ${swDec} -i w-${codec}.mkv -f null -`);
      // The browser's pictures against FFmpeg's, frame by frame with their timestamps.
      const [cmp] = await timed(String.raw`
        ff -c:v ${codec}_webcodecs -i w-${codec}.mkv -pix_fmt yuv420p -f framemd5 web.md5
        ff -c:v ${swDec} -i w-${codec}.mkv -pix_fmt yuv420p -f framemd5 sw.md5
        echo "format=$(probe -c:v ${codec}_webcodecs -show_entries frame=pix_fmt -read_intervals %+#1 -of csv=p=0 w-${codec}.mkv)"
        grep -v '^#' web.md5 | cut -d, -f1-3 > web.ts; grep -v '^#' sw.md5 | cut -d, -f1-3 > sw.ts
        cmp -s web.ts sw.ts && echo timestamps=same || echo timestamps=differ
        cmp -s web.md5 sw.md5 && echo pictures=same || echo "pictures=$(psnr -c:v ${codec}_webcodecs -i w-${codec}.mkv -c:v ${swDec} -i w-${codec}.mkv)"`);
      const d = fields(cmp);
      const fps = (ms) => (ms ? `${((60 * 1000) / ms).toFixed(0)} fps` : '-');
      const keys = e.keys.split(',').filter(Boolean);
      console.log(
        `  ${name}: ${e.frames} frames, key ${keys.join(' ')}, ${Number(e.duration).toFixed(2)} s, ${e.kbps} kb/s, PSNR ${quality.toFixed(1)} dB;` +
          ` encode ${encMs} ms (${fps(encMs - source)} beyond the source), ${swEnc ?? 'no software encoder'} ${swEncMs ?? '-'} ms (${fps(swEncMs && swEncMs - source)});` +
          ` decode ${decMs} ms (${fps(decMs)}), ${swDec} ${swDecMs} ms (${fps(swDecMs)}); decoded to ${d.format}, pictures ${d.pictures === 'same' ? 'the same as FFmpeg\'s' : `${d.pictures} dB from FFmpeg's`}`,
      );
      assert.equal(e.frames, '60');
      // Packets 1 and 31 at least (-g 30); Firefox's AV1 encoder adds the one after each.
      assert.ok(keys.includes('1') && keys.includes('31'), `key frames ${keys}`);
      assert.ok(Math.abs(Number(e.duration) - 2) < 0.05, `duration ${e.duration}`);
      assert.ok(quality >= 30, `PSNR ${quality} dB`);
      assert.equal(d.timestamps, 'same');
      if (d.pictures !== 'same' && WRONG_PICTURES[browserName]?.includes(name)) {
        console.log(`  ${name}: this browser's own decoder gets these pictures wrong (WRONG_PICTURES): not the device's`);
        return;
      }
      // Pictures that come back as RGB (Firefox) went through two conversions.
      assert.ok(d.pictures === 'same' || (d.format !== 'yuv420p' && num(d.pictures) >= 35), `${d.format}: ${d.pictures} dB from FFmpeg's pictures`);
    });
  }

  if (await page.evaluate(async () => (await VideoDecoder.isConfigSupported({ codec: 'avc1.64000c' })).supported)) {
    await step('ffmpeg webcodecs: H.264 with B-frames keeps its timestamps (MP4 avcC, MPEG-TS Annex B)', async () => {
      await page.evaluate((b64) => window.h5box.writeFile('/tmp/fw/b.mp4', Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))), BFRAMES_MP4);
      const r = await sh(String.raw`
        ff -i b.mp4 -c copy -bsf:v h264_mp4toannexb b.ts
        for f in b.mp4 b.ts; do
          ff -c:v h264_webcodecs -i $f -pix_fmt yuv420p -f framemd5 web.md5
          ff -c:v h264 -i $f -pix_fmt yuv420p -f framemd5 sw.md5
          grep -v '^#' web.md5 | cut -d, -f3 | tr -d ' \n' > web.ts; echo >> web.ts
          grep -v '^#' sw.md5 | cut -d, -f3 | tr -d ' \n' > sw.ts; echo >> sw.ts
          echo "$f: $(grep -vc '^#' web.md5) frames, timestamps $(cmp -s web.ts sw.ts && echo same || echo differ), pictures $(cmp -s web.md5 sw.md5 && echo same || echo differ)"
        done`);
      assert.equal(r.code, 0, r.out);
      console.log(`  ${r.out.trim().split('\n').join('; ')}`);
      // RGB output (Firefox) changes the pictures, not the frames or their order.
      assert.match(r.out, /^b\.mp4: 30 frames, timestamps same, pictures \w+\nb\.ts: 30 frames, timestamps same, pictures \w+\n$/);
    });
  }

  await step('ffmpeg webcodecs: Opus encoded and decoded (duration, SI-SDR with both decoders)', async () => {
    const open = await sh('ff -f lavfi -i "$TONE" -ac 2 -c:a opus_webcodecs -f null - 2>err || cat err');
    if (/cannot encode/.test(open.out)) return void console.log(`  Opus: no encoder in this browser: ${open.out.trim()}`);
    const [out, ms] = await timed(String.raw`
      ff -f lavfi -i "$TONE" -ac 2 tone.wav
      ff -i tone.wav -c:a opus_webcodecs -b:a 96k o.ogg
      echo "duration=$(probe -show_entries format=duration -of csv=p=0 o.ogg)"
      ff -c:a opus_webcodecs -i o.ogg web.wav; ff -c:a opus -i o.ogg sw.wav
      echo "web=$(sdr web.wav tone.wav) sw=$(sdr sw.wav tone.wav) web_samples=$(samples web.wav) sw_samples=$(samples sw.wav)"`);
    const o = fields(out);
    console.log(`  Opus: ${Number(o.duration).toFixed(3)} s, SI-SDR ${o.web} dB (the browser's decoder), ${o.sw} dB (FFmpeg's), samples ${o.web_samples} and ${o.sw_samples}, ${ms} ms in all`);
    assert.ok(Math.abs(Number(o.duration) - 2) < 0.03, `duration ${o.duration}`);
    assert.ok(num(o.web) >= 10 && num(o.sw) >= 10, out);
    assert.equal(o.web_samples, o.sw_samples, out);
  });

  await step('ffmpeg webcodecs: AAC encoded where the browser can, decoded (against FFmpeg\'s decoder)', async () => {
    const [enc] = await timed(String.raw`
      [ -f tone.wav ] || ff -f lavfi -i "$TONE" -ac 2 tone.wav
      if ff -i tone.wav -c:a aac_webcodecs -b:a 128k w.m4a 2>err; then
        echo "encoder=yes duration=$(probe -show_entries format=duration -of csv=p=0 w.m4a) level=$(level w.m4a) source=$(level tone.wav)"
      else echo "encoder=no $(grep -o 'cannot encode' err | head -1 | tr ' ' _)"; fi`);
    const e = fields(enc);
    if (e.encoder === 'yes') {
      // The browser's encoder delay is not told (no initial_padding): the level shows the tone came back.
      console.log(`  AAC encoder: ${Number(e.duration).toFixed(3)} s, RMS level ${e.level} dB (the source ${e.source} dB)`);
      assert.ok(Math.abs(Number(e.duration) - 2) < 0.05 && Math.abs(Number(e.level) - Number(e.source)) < 1, enc);
    } else {
      console.log('  AAC encoder: none in this browser ("cannot encode")');
      assert.match(enc, /cannot_encode/);
    }
    const r = await sh('ff -i tone.wav -c:a aac -b:a 128k s.m4a; ff -c:a aac_webcodecs -i s.m4a -f null - 2>err || cat err');
    if (/cannot decode/.test(r.out)) return void console.log('  AAC decoder: none in this browser ("cannot decode")');
    const [dec] = await timed(String.raw`
      ff -c:a aac_webcodecs -i s.m4a web.wav; ff -c:a aac -i s.m4a sw.wav
      echo "sdr=$(sdr web.wav sw.wav) web_samples=$(samples web.wav) sw_samples=$(samples sw.wav)"`);
    console.log(`  AAC decoder: ${dec.trim()} (the browser's against FFmpeg's)`);
    assert.ok(num(fields(dec).sdr) >= 30 && fields(dec).web_samples === fields(dec).sw_samples, dec);
  });

  await step('ffmpeg webcodecs: MP3, FLAC and Vorbis decoded (against FFmpeg\'s decoders)', async () => {
    const lines = [];
    // Vorbis also from a pipe whose end comes a second after the last packet: the browser has handed out the last
    // output by then, and its padding (832 samples, which Chromium's decoder gives an earlier timestamp) is trimmed.
    for (const [name, codec, enc, file, sw, slow] of [
      ['MP3', 'mp3', 'libmp3lame', 't.mp3', 'mp3float', false],
      ['FLAC', 'flac', 'flac', 't.flac', 'flac', false],
      ['Vorbis', 'vorbis', 'libvorbis', 't.ogg', 'vorbis', true],
    ]) {
      if (!hasCodec(encoders, enc)) continue;
      const r = await sh(String.raw`
        [ -f tone.wav ] || ff -f lavfi -i "$TONE" -ac 2 tone.wav
        ff -i tone.wav -c:a ${enc} ${file}
        ff -c:a ${codec}_webcodecs -i ${file} -c:a pcm_s16le web.wav 2>err || { echo "none=$(grep -oE "cannot decode|the browser's codec failed: [^.]*|codec made no progress" err | head -1 | tr ' ' _)"; echo "err=$(head -1 err | tr ' ' _)"; exit 0; }
        ff -c:a ${sw} -i ${file} -c:a pcm_s16le sw.wav
        cmp -s web.wav sw.wav && echo sdr=same || echo "sdr=$(sdr web.wav sw.wav)"
        echo "web_samples=$(samples web.wav) sw_samples=$(samples sw.wav)"
        ${slow ? `( cat ${file}; sleep 1 ) | ff -c:a ${codec}_webcodecs -i - -c:a pcm_s16le slow.wav; echo "slow_samples=$(samples slow.wav)"` : ''}`);
      assert.equal(r.code, 0, r.out);
      const f = fields(r.out);
      if (f.none !== undefined) {
        // No decoder, or one the browser says it has that fails (WebKit's MP3, FLAC) or never answers (its Vorbis,
        // after 30 s): said, not hidden.
        assert.match(f.none, /^(cannot_decode|the_browser's_codec_failed:_.+|codec_made_no_progress)$/, `${name}: ${r.out}`);
        lines.push(`${name}: ${f.none === 'cannot_decode' ? 'no decoder' : f.none.replaceAll('_', ' ')}`);
        continue;
      }
      lines.push(`${name}: ${f.sdr === 'same' ? 'the same samples' : `SI-SDR ${f.sdr} dB`}, samples ${f.web_samples} and ${f.sw_samples}${slow ? `, ${f.slow_samples} from the pipe` : ''}`);
      assert.ok((f.sdr === 'same' || num(f.sdr) >= 30) && f.web_samples === f.sw_samples, `${name}: ${r.out}`);
      if (slow) assert.equal(f.slow_samples, f.sw_samples, `${name} from a pipe that ends late: ${r.out}`);
      if (name === 'FLAC') assert.equal(f.sdr, 'same', 'FLAC is lossless');
    }
    console.log(`  ${lines.join('; ')}`);
  });
}
