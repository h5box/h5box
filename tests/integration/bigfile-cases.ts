// Real programs on external storage (src/kernel/fs/extfs.ts): BusyBox shell
// scripts that the Node test (bigfile.test.ts: a host directory and Blobs)
// and the browser step (tests/e2e/steps/75-bigfile.mjs: OPFS and Files) both
// run. $W is a writable mount, $B a read-only one holding `small.txt`
// ("small file\n") and `data/rand.bin` (whose SHA-256 is $RAND_SHA).

export interface BigfileCase {
  name: string;
  script: string;
  expected: string;
  /** Needs a program besides BusyBox. */
  needs?: 'git' | 'sqlite3' | 'ffmpeg';
  /** Why the browser runs this representative case (with docs/testing.md record where applicable). */
  browser?: string;
}

export const BIGFILE_CASES: BigfileCase[] = [
  {
    name: 'dd, sha256sum, cp and tar round trips',
    script: `cd $W && rm -rf rt && mkdir rt && cd rt
dd if=/dev/urandom of=r.bin bs=65536 count=40 2>/dev/null
s=$(sha256sum < r.bin)
cp r.bin /tmp/r.copy && cp /tmp/r.copy back.bin && rm /tmp/r.copy
[ "$(sha256sum < back.bin)" = "$s" ] && echo cp ok
mkdir t && cp r.bin t/ && echo hi > t/small
tar cf all.tar t && rm -r t && tar xf all.tar
[ "$(sha256sum < t/r.bin)" = "$s" ] && cat t/small
mkdir /tmp/u && tar cf - t | tar xf - -C /tmp/u && [ "$(sha256sum < /tmp/u/t/r.bin)" = "$s" ] && echo tar ok
rm -r /tmp/u
ls; cd .. && rm -r rt && ls rt 2>/dev/null; echo done`,
    expected: 'cp ok\nhi\ntar ok\nall.tar\nback.bin\nr.bin\nt\ndone\n',
  },
  {
    name: 'files from the page: read, copied, checked, archived; never written',
    browser: 'Browser File/Blob handoff read-only mount (docs/testing.md: Chromium BlobRegistry / shared/handoff.ts)',
    script: `cat $B/small.txt
[ "$(sha256sum < $B/data/rand.bin | cut -d' ' -f1)" = "$RAND_SHA" ] && echo sha ok
cp $B/data/rand.bin $W/rand.copy && [ "$(sha256sum < $W/rand.copy | cut -d' ' -f1)" = "$RAND_SHA" ] && echo copy ok
dd if=$B/data/rand.bin bs=4096 skip=3 count=2 2>/dev/null | wc -c
tar cf - -C $B data | tar tf -
rm $W/rand.copy
echo x > $B/new 2>/dev/null || echo read-only
rm $B/small.txt 2>/dev/null || echo still there`,
    expected: 'small file\nsha ok\ncopy ok\n8192\ndata/\ndata/rand.bin\nread-only\nstill there\n',
  },
  {
    name: 'offsets beyond 4 GiB: seek, write, stat and read back at the end of a sparse file',
    browser: 'OPFS sparse file seek/write beyond 4 GiB (64-bit offsets in browser FileSystemSyncAccessHandle)',
    script: `cd $W && rm -f sparse
dd if=/dev/zero of=sparse bs=1 count=0 seek=$((BIG - 3)) 2>/dev/null
printf end >> sparse
[ "$(stat -c %s sparse)" = "$BIG" ] && echo size ok
dd if=sparse bs=1 skip=$((BIG - 3)) count=3 2>/dev/null; echo
tail -c 3 sparse; echo
printf X | dd of=sparse bs=1 seek=$((BIG - 1)) conv=notrunc 2>/dev/null
tail -c 3 sparse; echo
rm sparse`,
    expected: 'size ok\nend\nend\nenX\n',
  },
  {
    name: 'a file removed or replaced while open stays readable',
    script: `cd $W && echo first > f && exec 3< f && rm f && echo second > f && cat <&3 && cat f
echo one > a && echo two > b && exec 4< b && mv a b && cat <&4 && cat b
exec 3<&- 4<&-
ls -a | grep -c h5box; rm b f`,
    expected: 'first\nsecond\ntwo\none\n0\n',
  },
  {
    name: 'what the storage does not keep fails as on vfat, or does nothing',
    script: `cd $W && touch f
ln -s f l 2>/dev/null || echo no symlinks
ln f h 2>/dev/null || echo no hard links
mkfifo p 2>/dev/null || echo no fifos
chmod 600 f && stat -c %a f
touch -d '2001-02-03 04:05:06' f && [ "$(stat -c %Y f)" != 981173106 ] && echo times kept
rm f; ls`,
    expected: 'no symlinks\nno hard links\nno fifos\n755\ntimes kept\n',
  },
  {
    name: 'git: init, commit, branch, checkout, gc and fsck on the storage',
    needs: 'git',
    script: `cd $W && rm -rf repo && git init -q repo && cd repo
git config user.email box@example.com && git config user.name box && git config core.filemode
for i in 1 2 3; do echo "line $i" > f$i; done; mkdir sub && echo deep > sub/d
git add . && git commit -qm first && git checkout -qb side && echo more >> f1 && git commit -qam second
git checkout -q master 2>/dev/null || git checkout -q main
cat f1; git merge -q side && cat f1 | wc -l
git mv f2 sub/f2 && git commit -qm moved && git gc -q && git fsck 2>&1 | grep -v '^Checking' ; git status --porcelain | wc -l
git log --oneline | wc -l; ls sub
cd .. && rm -rf repo`,
    expected: 'false\nline 1\n2\n0\n3\nd\nf2\n',
  },
  {
    name: 'SQLite: a database with a rollback journal, and in WAL mode',
    needs: 'sqlite3',
    script: `cd $W && rm -f t.db t.db-*
sqlite3 t.db <<'SQL'
create table t(a integer, b text);
begin;
with recursive c(i) as (select 1 union all select i + 1 from c where i < 1000) insert into t select i, hex(randomblob(50)) from c;
commit;
select count(*), sum(a) from t;
SQL
sqlite3 t.db <<'SQL'
update t set b = 'x' where a % 2 = 0;
delete from t where a > 900;
select count(*) from t where b = 'x';
pragma integrity_check;
SQL
sqlite3 t.db <<'SQL' 2>&1
pragma locking_mode=exclusive;
pragma journal_mode=wal;
insert into t values(5000, 'w');
select count(*) from t;
SQL
sqlite3 t.db 'pragma integrity_check;'
ls t.db-wal t.db-shm 2>/dev/null | wc -l; rm -f t.db t.db-*`,
    // WAL without memory shared between processes: under exclusive locking (docs/node-sqlite.md).
    expected: '1000|500500\n450\nok\nexclusive\nwal\n901\nok\n0\n',
  },
  {
    name: 'ffmpeg: a raw video written to the storage, a frame near its end found by seeking, transcoded in place',
    needs: 'ffmpeg',
    // 35 MB of raw frames and PCM in Matroska: its index comes last, and the header is patched after it.
    // +faststart writes the whole file, then moves its data to make room for the index in front.
    script: String.raw`cd $W && rm -rf ff && mkdir ff && cd ff
ff() { ffmpeg -hide_banner -loglevel error -nostdin -y "$@"; }
src=testsrc2=size=640x360:rate=25:duration=4
ff -f lavfi -i $src -f lavfi -i sine=frequency=440:sample_rate=48000:duration=4 -c:v rawvideo -pix_fmt yuv420p -c:a pcm_s16le in.mkv
[ "$(stat -c %s in.mkv)" -gt 34000000 ] && echo written
a=$(ff -ss 3.6 -i in.mkv -an -frames:v 1 -f md5 -)
[ -n "$a" ] && [ "$a" = "$(ff -f lavfi -i $src -vf trim=start_frame=90:end_frame=91 -pix_fmt yuv420p -f md5 -)" ] && echo frame 90 by seeking
ff -i in.mkv -c:v libvpx-vp9 -deadline realtime -cpu-used 8 -b:v 500k -c:a libopus -b:a 48k out.webm
ff -i out.webm -c copy -movflags +faststart out.mp4
for f in out.webm out.mp4; do
  ffprobe -v error -show_entries stream=codec_name,width,height -of csv=p=0 $f | tr '\n' ' '
  ffprobe -v error -count_frames -select_streams v -show_entries stream=nb_read_frames -of csv=p=0 $f
done
cd .. && rm -r ff`,
    expected: 'written\nframe 90 by seeking\nvp9,640,360 opus 100\nvp9,640,360 opus 100\n',
  },
];
