// FFmpeg scenarios as BusyBox shell scripts with the exact output each prints.
// The same cases run under Node (ffmpeg.test.ts) and in the browsers
// (tests/e2e/steps/70-ffmpeg.mjs), with ffmpeg (tools/toolchain/build-ffmpeg.sh;
// /usr/bin/ffprobe is a link to it) and BusyBox from demo/apps. There are no
// media files in the repository: every input is made with lavfi, a 2-second
// 320x240 test pattern and a stereo tone. Lossless codecs must give back the
// same bytes (md5 of the decoded frames or samples), lossy ones a quality
// above a floor (PSNR for video, SI-SDR for audio, both in dB) set well below
// what they reach, so that encoder versions do not break the tests.

/** Shell functions for the cases; the sources are made once per box. */
export const FF_VARS = String.raw`
set -e
mkdir -p /tmp/ff && cd /tmp/ff
ff() { ffmpeg -hide_banner -loglevel error -nostdin -y "$@"; }
probe() { ffprobe -v error "$@"; }
[ -f src.y4m ] || ff -f lavfi -i testsrc2=size=320x240:rate=25:duration=2 -pix_fmt yuv420p src.y4m
[ -f src.wav ] || ff -f lavfi -i sine=frequency=440:sample_rate=48000:duration=2 -ac 2 src.wav
# "<what> bit-exact" when both files decode to the same frames or samples.
same() { [ "$(ff -i "$2" $4 -f md5 -)" = "$(ff -i "$3" $4 -f md5 -)" ] && echo "$1 bit-exact" || echo "$1 differs"; }
# The quality of a lossy file against the source, in dB: PSNR for video, SI-SDR for audio.
psnr() { ffmpeg -hide_banner -nostdin -i "$1" -i "$2" -lavfi '[0:v][1:v]psnr=shortest=1' -f null - 2>&1 | sed -n 's/.*average:\([0-9.inf]*\).*/\1/p'; }
sdr() { ffmpeg -hide_banner -nostdin -i "$1" -i "$2" -lavfi '[0:a][1:a]asisdr' -f null - 2>&1 | sed -n 's/.*SI-SDR ch0: \([-0-9.inf]*\).*/\1/p' | tail -1; }
# "<what> ok" when the value is at least the floor, else the numbers.
atleast() { awk -v l="$1" -v v="$2" -v m="$3" 'BEGIN { if (v == "inf" || (v != "" && v + 0 >= m)) print l " ok"; else print l " " v " < " m }'; }
# codec, size or rate, and the number of frames, as ffprobe counts them.
info() { probe -count_frames -show_entries stream=codec_name,width,height,sample_rate,channels,nb_read_frames -of csv=p=0 "$1"; }
# The format of a file as ffprobe names it.
format() { probe -show_entries format=format_name -of default=nw=1:nk=1 "$1"; }
# The first two of the moov and mdat boxes of an MP4 file, in file order.
boxes() { ffprobe -v trace "$1" 2>&1 | grep -o "type:'m[od][oa][vt]'" | head -2 | tr -d "'\n"; echo; }
`;

export interface FfmpegCase {
  name: string;
  script: string;
  expected: string;
}

const lines = (...l: string[]): string => [...l, ''].join('\n');

export const FF_CASES: FfmpegCase[] = [
  {
    name: 'the build: one program for ffmpeg and ffprobe, the licence that its libraries allow',
    script: String.raw`
      ffmpeg -hide_banner -version | head -1 | sed 's/ Copyright.*//; s/[0-9.]*$/N/'
      ffprobe -hide_banner -version | head -1 | sed 's/ Copyright.*//; s/[0-9.]*$/N/'
      if ffmpeg -hide_banner -encoders | grep -qw libx264; then want=GPL; else want=LGPL; fi
      have=$(ffmpeg -hide_banner -L | grep -q 'GNU Lesser General Public' && echo LGPL || echo GPL)
      [ "$have" = "$want" ] && echo "licence matches the libraries"
      for e in libopenh264 libvpx libvpx-vp9 libopus libmp3lame libvorbis libwebp; do
        ffmpeg -hide_banner -encoders | grep -qw "$e" && echo "encoder $e"
      done
      ffmpeg -hide_banner -decoders | grep -qw libdav1d && echo "decoder libdav1d"
      # -benchmark reports the peak memory: getrusage's ru_maxrss, in a box the size of the program's memory.
      ffmpeg -hide_banner -nostdin -benchmark -f lavfi -i testsrc2=duration=0.2 -f null - 2>&1 |
        sed -n 's/.*maxrss=\([0-9]*\)KiB.*/\1/p' | awk '{ print ($1 > 10000) ? "maxrss reported" : "maxrss " $1 }'
    `,
    expected: lines(
      'ffmpeg version N',
      'ffprobe version N',
      'licence matches the libraries',
      'encoder libopenh264',
      'encoder libvpx',
      'encoder libvpx-vp9',
      'encoder libopus',
      'encoder libmp3lame',
      'encoder libvorbis',
      'encoder libwebp',
      'decoder libdav1d',
      'maxrss reported',
    ),
  },
  {
    name: 'lossless codecs give back the same frames and samples: FFV1, PNG, FLAC, PCM',
    script: String.raw`
      ff -i src.y4m -c:v ffv1 -level 3 ffv1.mkv && same 'FFV1 in Matroska' src.y4m ffv1.mkv
      ff -i src.y4m -frames:v 5 f%d.png && same 'PNG' src.y4m 'f%d.png' '-frames:v 5 -pix_fmt rgb24'
      ff -i src.wav -c:a flac a.flac && same 'FLAC' src.wav a.flac
      ff -i src.wav -c:a pcm_s24le a24.wav && same 'PCM in WAV' src.wav a24.wav '-c:a pcm_s16le'
      info ffv1.mkv; format ffv1.mkv; info a.flac
    `,
    expected: lines(
      'FFV1 in Matroska bit-exact',
      'PNG bit-exact',
      'FLAC bit-exact',
      'PCM in WAV bit-exact',
      'ffv1,320,240,50',
      'matroska,webm',
      'flac,48000,2,24',
    ),
  },
  {
    name: 'video encoders and their containers: H.264 (OpenH264), VP8 and VP9 (libvpx), MPEG-4, MJPEG, GIF, WebP',
    script: String.raw`
      enc() { out=$1; shift; ff -i src.y4m "$@" "$out"; echo "$(format "$out"): $(info "$out")"; atleast "$out" "$(psnr "$out" src.y4m)" "$floor"; }
      floor=38
      enc h264.mp4 -c:v libopenh264 -b:v 800k
      enc vp8.webm -c:v libvpx -b:v 800k -deadline realtime -cpu-used 8
      enc vp9.webm -c:v libvpx-vp9 -b:v 800k -deadline realtime -cpu-used 8
      enc mpeg4.mov -c:v mpeg4 -q:v 3
      enc mjpeg.avi -c:v mjpeg -q:v 3
      floor=20
      enc anim.gif -filter_complex 'split[a][b];[a]palettegen[p];[b][p]paletteuse'
      floor=30
      enc still.webp -c:v libwebp -quality 90 -frames:v 1
      ff -i h264.mp4 -c copy h264.mkv && same 'H.264 copied into Matroska' h264.mp4 h264.mkv
    `,
    expected: lines(
      'mov,mp4,m4a,3gp,3g2,mj2: h264,320,240,50',
      'h264.mp4 ok',
      'matroska,webm: vp8,320,240,50',
      'vp8.webm ok',
      'matroska,webm: vp9,320,240,50',
      'vp9.webm ok',
      'mov,mp4,m4a,3gp,3g2,mj2: mpeg4,320,240,50',
      'mpeg4.mov ok',
      'avi: mjpeg,320,240,50',
      'mjpeg.avi ok',
      'gif: gif,320,240,50',
      'anim.gif ok',
      'webp_pipe: webp,320,240,1',
      'still.webp ok',
      'H.264 copied into Matroska bit-exact',
    ),
  },
  {
    name: 'audio encoders and their containers: Opus, MP3 (LAME), Vorbis, AAC',
    script: String.raw`
      enc() { out=$1; shift; ff -i src.wav "$@" "$out"; echo "$(format "$out"): $(info "$out" | cut -d, -f1-3)"; atleast "$out" "$(sdr "$out" src.wav)" 20; }
      enc a.opus -c:a libopus -b:a 96k
      enc a.mp3 -c:a libmp3lame -b:a 160k
      enc a.ogg -c:a libvorbis -q:a 5
      enc a.m4a -c:a aac -b:a 160k
      enc a.webm -c:a libopus -b:a 96k
    `,
    expected: lines(
      'ogg: opus,48000,2',
      'a.opus ok',
      'mp3: mp3,48000,2',
      'a.mp3 ok',
      'ogg: vorbis,48000,2',
      'a.ogg ok',
      'mov,mp4,m4a,3gp,3g2,mj2: aac,48000,2',
      'a.m4a ok',
      'matroska,webm: opus,48000,2',
      'a.webm ok',
    ),
  },
  {
    name: 'ffprobe -of json',
    script: String.raw`
      ff -i src.y4m -i src.wav -c:v libopenh264 -c:a aac -shortest av.mp4
      probe -of json -show_entries stream=index,codec_type,codec_name,width,height,sample_rate,channels -show_entries format=format_name av.mp4 | tr -d ' \n'; echo
    `,
    expected: lines(
      '{"programs":[],"stream_groups":[],"streams":[{"index":0,"codec_name":"h264","codec_type":"video","width":320,"height":240},' +
        '{"index":1,"codec_name":"aac","codec_type":"audio","sample_rate":"48000","channels":2}],"format":{"format_name":"mov,mp4,m4a,3gp,3g2,mj2"}}',
    ),
  },
  {
    name: 'filters: scale, overlay, concat, aresample',
    script: String.raw`
      ff -i src.y4m -vf scale=160:120 -c:v ffv1 scaled.mkv && info scaled.mkv
      ff -i src.y4m -f lavfi -i color=red:size=64x64:duration=2 -filter_complex '[0][1]overlay=10:10' -c:v ffv1 over.mkv
      ff -i over.mkv -vf crop=48:48:18:18,scale=1:1,format=rgb24 -frames:v 1 -f rawvideo over.rgb
      od -An -tu1 over.rgb | awk '{ print ($1 > 200 && $2 < 40 && $3 < 40) ? "overlay is red" : "overlay is " $0 }'
      ff -i src.y4m -i src.y4m -filter_complex '[0:v][1:v]concat=n=2:v=1:a=0' -c:v ffv1 twice.mkv && info twice.mkv
      ff -i src.wav -af aresample=44100 -c:a pcm_s16le r.wav && info r.wav
      probe -show_entries stream=duration_ts -of csv=p=0 r.wav
    `,
    expected: lines('ffv1,160,120,50', 'overlay is red', 'ffv1,320,240,100', 'pcm_s16le,44100,2,22', '88200'),
  },
  {
    name: 'pipes: pipe:0 in, pipe:1 out, and ffprobe on a pipe',
    script: String.raw`
      cat src.y4m | ff -i pipe:0 -c:v ffv1 -f matroska pipe:1 | probe -count_frames -show_entries stream=codec_name,nb_read_frames -of csv=p=0 -i pipe:0
      cat src.wav | ff -i - -c:a libopus -f ogg - > piped.opus && info piped.opus
      ff -i src.y4m -c:v libopenh264 -f mp4 -movflags frag_keyframe+empty_moov pipe:1 > frag.mp4 && info frag.mp4
    `,
    expected: lines('ffv1,50', 'opus,48000,2,101', 'h264,320,240,50'),
  },
  {
    name: 'seeking: -ss before the input and after it land on the same frame',
    script: String.raw`
      ff -i src.y4m -c:v libopenh264 -g 10 -b:v 800k seek.mp4
      want=$(ff -i seek.mp4 -vf 'select=eq(n\,30)' -frames:v 1 -f md5 -)
      [ "$(ff -ss 1.2 -i seek.mp4 -frames:v 1 -f md5 -)" = "$want" ] && echo 'input seek: frame 30'
      [ "$(ff -i seek.mp4 -ss 1.2 -frames:v 1 -f md5 -)" = "$want" ] && echo 'output seek: frame 30'
      ff -ss 1 -i src.wav -t 0.5 -c:a pcm_s16le cut.wav && probe -show_entries stream=duration_ts -of csv=p=0 cut.wav
    `,
    expected: lines('input seek: frame 30', 'output seek: frame 30', '24000'),
  },
  {
    name: 'threads: the same frames with 1 and 4 threads',
    script: String.raw`
      [ -f seek.mp4 ] || ff -i src.y4m -c:v libopenh264 -g 10 -b:v 800k seek.mp4
      one=$(ff -threads 1 -i seek.mp4 -f md5 -)
      [ "$(ff -threads 4 -thread_type frame -i seek.mp4 -f md5 -)" = "$one" ] && echo 'H.264, frame threads'
      [ "$(ff -threads 4 -thread_type slice -i seek.mp4 -f md5 -)" = "$one" ] && echo 'H.264, slice threads'
      ff -i src.y4m -c:v libvpx-vp9 -b:v 800k -deadline realtime -cpu-used 8 -tile-columns 1 -threads 4 -row-mt 1 vp9t.webm
      [ "$(ff -threads 1 -i vp9t.webm -f md5 -)" = "$(ff -threads 4 -i vp9t.webm -f md5 -)" ] && echo 'VP9 from 4 encoder threads, 1 and 4 decoder threads'
      atleast 'VP9 from 4 encoder threads' "$(psnr vp9t.webm src.y4m)" 38
      ff -threads 4 -i src.y4m -c:v ffv1 -slices 4 -threads 4 ffv1t.mkv && same 'FFV1 with 4 slices and threads' src.y4m ffv1t.mkv
      a=$(ff -filter_threads 1 -i src.y4m -vf scale=640:480:flags=bicubic -f md5 -)
      [ "$(ff -filter_threads 4 -i src.y4m -vf scale=640:480:flags=bicubic -f md5 -)" = "$a" ] && echo 'scaling with 1 and 4 filter threads'
    `,
    expected: lines(
      'H.264, frame threads',
      'H.264, slice threads',
      'VP9 from 4 encoder threads, 1 and 4 decoder threads',
      'VP9 from 4 encoder threads ok',
      'FFV1 with 4 slices and threads bit-exact',
      'scaling with 1 and 4 filter threads',
    ),
  },
  {
    name: 'MP4: -movflags +faststart puts the index before the data',
    script: String.raw`
      ff -i src.y4m -c:v mpeg4 plain.mp4 && boxes plain.mp4
      ff -i src.y4m -c:v mpeg4 -movflags +faststart fast.mp4 && boxes fast.mp4
      same 'faststart' plain.mp4 fast.mp4
    `,
    expected: lines('type:mdattype:moov', 'type:moovtype:mdat', 'faststart bit-exact'),
  },
  {
    name: 'signals: SIGINT and q stop an endless encode, and the file is finished',
    // Stopped once ffmpeg says it has encoded more than a second (-progress): a fixed sleep stopped it after one frame
    // when the machine was busy, and the file was then shorter than the check below.
    script: String.raw`
      frames() { if [ -f "$1" ]; then awk -F= '$1 == "frame" { n = $2 } END { print n + 0 }' "$1"; else echo 0; fi; }
      past() { i=0; until [ "$(frames "$1")" -gt 30 ] || [ $i -ge 1200 ]; do sleep 0.1; i=$((i + 1)); done; }
      rm -f int.txt q.txt
      ffmpeg -hide_banner -loglevel error -nostdin -y -progress int.txt -f lavfi -i testsrc2=size=320x240:rate=25 -c:v mpeg4 int.mp4 &
      pid=$!
      past int.txt
      kill -INT $pid
      s=0; wait $pid || s=$?
      echo "SIGINT: exit $s"
      probe -show_entries format=duration -of csv=p=0 int.mp4 | awk '{ print ($1 > 1) ? "int.mp4 is complete" : "int.mp4: " $0 }'
      (past q.txt; echo q) | ffmpeg -hide_banner -loglevel error -y -progress q.txt -f lavfi -i testsrc2=size=320x240:rate=25 -c:v mpeg4 q.mp4
      echo "q: exit $?"
      probe -show_entries format=duration -of csv=p=0 q.mp4 | awk '{ print ($1 > 1) ? "q.mp4 is complete" : "q.mp4: " $0 }'
    `,
    expected: lines('SIGINT: exit 255', 'int.mp4 is complete', 'q: exit 0', 'q.mp4 is complete'),
  },
  {
    name: 'http:// input from a server in the box, with seeking (Range)',
    script: String.raw`
      [ -f seek.mp4 ] || ff -i src.y4m -c:v libopenh264 -g 10 -b:v 800k seek.mp4
      busybox httpd -f -p 127.0.0.1:18090 -h /tmp/ff &
      httpd=$!
      # Used once it answers: right after the start it may not listen yet (Connection refused when the machine was busy).
      i=0; until wget -q -O /dev/null http://127.0.0.1:18090/seek.mp4 2> /dev/null || [ $i -ge 300 ]; do sleep 0.1; i=$((i + 1)); done
      info http://127.0.0.1:18090/seek.mp4
      [ "$(ff -ss 1.2 -i http://127.0.0.1:18090/seek.mp4 -frames:v 1 -f md5 -)" = "$(ff -ss 1.2 -i seek.mp4 -frames:v 1 -f md5 -)" ] && echo 'seek over HTTP'
      wget -q -O - http://127.0.0.1:18090/src.wav | ff -i - -c:a flac fetched.flac && same 'fetched with wget into ffmpeg' src.wav fetched.flac
      kill $httpd
    `,
    expected: lines('h264,320,240,50', 'seek over HTTP', 'fetched with wget into ffmpeg bit-exact'),
  },
];
