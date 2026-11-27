// unzip's names in other charsets than UTF-8 (tools/toolchain/build-infozip.sh: ALT Linux's -O and -I, and
// patches/infozip-unzip-default-charset.patch: without them a name that is not UTF-8 is tried as GB18030;
// docs/userland.md). The zips are made here byte by byte, as Chinese Windows (GBK names, no UTF-8 flag), Linux and
// macOS (UTF-8, flagged or not) and other tools make them, then listed (unzip -l, zipinfo) and extracted in a box
// booted from the demo's root filesystem image; and the banners that mark this build of unzip and zip as modified
// by h5box (patches/infozip-unzip-this-is-h5box-unzip.patch, infozip-zip-this-is-h5box-zip.patch). Skips itself
// without BusyBox and an unzip.wasm with -O in demo/apps.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { after, before, describe, it } from 'node:test';
import { run } from '../../src/node/index.ts';
import { APPS_DIR, bootRootfs, hasApp, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/bin:/bin', TERM: 'xterm-256color' };
const ready = hasApp('busybox') && hasApp('unzip') && readFileSync(join(APPS_DIR, 'unzip.wasm')).includes('-O CHARSET');
/** The banners of UnZip and ZipInfo say this (patches/infozip-unzip-this-is-h5box-unzip.patch), then whose the original is. */
const MODIFIED = 'modified by h5box (Debian 6.0-31, ALT -O/-I patches).';
/** And Zip's (patches/infozip-zip-this-is-h5box-zip.patch), under Info-ZIP's copyright line. */
const ZIP_MODIFIED = 'modified by h5box (Debian 3.0-16 patches). Original by Info-ZIP.';
const ZIP_COPYRIGHT = `Copyright (c) 1990-2008 Info-ZIP - Type 'zip "-L"' for software license.`;

interface Entry {
  name: Uint8Array;
  data: string;
  /** The host of "version made by": 0 FAT (DOS, Windows: -O), 3 Unix (-I). */
  host?: 0 | 3;
  /** General purpose bit 11: the name is UTF-8. */
  utf8?: boolean;
  /** A Unicode Path extra field (0x7075) with this name. */
  unicodePath?: string;
}

const encoder = new TextEncoder();
const u16 = (n: number) => [n & 255, n >> 8];
const u32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24];
/** Bytes of hex digits, strings (as UTF-8) and byte arrays, one after another. */
const bytes = (...parts: (string | Uint8Array)[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === 'string' ? [...encoder.encode(p)] : [...p])));
const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)));

/** A zip of stored entries: local headers and data, the central directory, its end. */
function zip(entries: Entry[]): Uint8Array {
  const local: number[] = [];
  const central: number[] = [];
  for (const e of entries) {
    const data = encoder.encode(e.data);
    const crc = crc32(data);
    const path = e.unicodePath === undefined ? [] : [...encoder.encode(e.unicodePath)];
    const extra = path.length ? [...u16(0x7075), ...u16(5 + path.length), 1, ...u32(crc32(e.name)), ...path] : [];
    // Version 1.0 to extract, the flags, stored, 2024-01-01 00:00, CRC-32, sizes, the name's and extra field's lengths.
    const common = [...u16(10), ...u16(e.utf8 ? 1 << 11 : 0), ...u16(0), ...u16(0), ...u16(0x5821), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(e.name.length), ...u16(extra.length)];
    const offset = local.length;
    local.push(...u32(0x04034b50), ...common, ...e.name, ...extra, ...data);
    const host = e.host ?? 0;
    const attributes = host === 3 ? 0o100644 * 0x10000 : 0x20;
    central.push(...u32(0x02014b50), ...u16((host << 8) | 20), ...common, ...u16(0), ...u16(0), ...u16(0), ...u32(attributes), ...u32(offset), ...e.name, ...extra);
  }
  return Uint8Array.from([...local, ...central, ...u32(0x06054b50), 0, 0, 0, 0, ...u16(entries.length), ...u16(entries.length), ...u32(central.length), ...u32(local.length), 0, 0]);
}

// 中文 in GBK, 日本語 in Shift_JIS, 한국어 in EUC-KR, 繁體 in Big5.
const GBK = hex('d6d0cec4');
const SJIS = hex('93fa967b8cea');
const EUCKR = hex('c7d1b1b9beee');
const BIG5 = hex('c163c5e9');

const ZIPS: Record<string, Entry[]> = {
  'gbk.zip': [
    { name: bytes(GBK, '.txt'), data: 'gbk\n' },
    { name: bytes('dir/', GBK, '/a.txt'), data: 'deep\n' },
  ],
  'sjis.zip': [{ name: bytes(SJIS, '.txt'), data: 'sjis\n' }],
  'big5.zip': [{ name: bytes(BIG5, '.txt'), host: 3, data: 'big5\n' }],
  'euckr.zip': [{ name: bytes(EUCKR, '.txt'), host: 3, data: 'euckr\n' }],
  // Flagged UTF-8 by Windows, with no extra field to carry it.
  'flag.zip': [{ name: bytes('标记.txt'), utf8: true, data: 'flag\n' }],
  // UTF-8 without the flag, as Linux's and macOS's tools write it.
  'utf8.zip': [
    { name: bytes('无标记.txt'), host: 3, data: 'utf8\n' },
    { name: bytes('Windows 也行.txt'), data: 'win\n' },
  ],
  // Neither UTF-8 nor GB18030 (a lead byte, then "."): as before.
  'neither.zip': [{ name: bytes(hex('82'), '.txt'), data: 'neither\n' }],
  'upath.zip': [{ name: bytes(GBK, '.txt'), unicodePath: '统一.txt', data: 'upath\n' }],
  'dotdot.zip': [
    { name: bytes('../', GBK, '.txt'), data: 'up\n' },
    { name: bytes('/tmp/', GBK, '-abs.txt'), data: 'abs\n' },
  ],
  // IBM-1047 (EBCDIC): no "../" or "/" in the bytes ("KKa", "a"), but in the names they decode to.
  'ebcdic.zip': [
    { name: hex('4b4b6185a589934ba3a7a3'), data: 'evil\n' },
    { name: hex('61a3949761a7'), data: 'abs\n' },
  ],
};

describe('unzip: names in other charsets', { skip: !ready && 'needs BusyBox and an unzip.wasm with -O and -I (build-infozip.sh) in demo/apps' }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs();
    for (const [name, entries] of Object.entries(ZIPS)) t.kernel.writeFile(`/tmp/z/${name}`, zip(entries));
  });
  after(() => t?.stop());

  /** Runs a script in /tmp/z: its output, then what it wrote to stderr. */
  const sh = async (script: string): Promise<string> => {
    const r = await run(t.kernel, { path: '/bin/busybox', argv: ['sh', '-c', `cd /tmp/z && ${script}`], env: ENV, cwd: '/root', timeoutMs: 60000 });
    assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
    return r.stdout + r.stderr;
  };
  /** The names unzip -l lists. */
  const listed = (out: string) => out.split('\n').filter((l) => /^ +\d+ +2024-01-01 00:00 +/.test(l)).map((l) => l.replace(/^ +\d+ +2024-01-01 00:00 +/, ''));

  it("is Info-ZIP's unzip (not BusyBox's applet), with -O and -I", async () => {
    const out = await sh('command -v unzip; readlink -f "$(command -v unzip)"; unzip -v | head -1; unzip -h | grep -c CHARSET; busybox unzip 2>&1 | head -1 | cut -d" " -f1');
    assert.equal(out, `/usr/bin/unzip\n/usr/bin/unzip\nUnZip 6.00 of 20 April 2009, ${MODIFIED} Original by Info-ZIP.\n2\nBusyBox\n`);
  });

  it('is marked as modified by h5box, its original authors named, with no Info-ZIP or Debian address for its problems (Info-ZIP license, 3)', async () => {
    const usage = await sh('unzip');
    const version = await sh('unzip -v');
    const zipinfo = await sh('zipinfo');
    assert.equal(usage.split('\n')[0], `UnZip 6.00 of 20 April 2009, ${MODIFIED} Original by Info-ZIP.`);
    assert.deepEqual(zipinfo.split('\n').slice(0, 3), [`ZipInfo 3.00 of 20 April 2009, ${MODIFIED}`, 'Original by Greg Roelofs and the Info-ZIP group.', '']);
    assert.match(version, /^UnZip [^\n]+\n\nReport problems with this build to whoever distributed it, not to Info-ZIP\nor Debian\.\n\n/);
    assert.match(version, /\n {8}\[patches: Debian 6\.0-31, ALT Linux -O\/-I \(Ubuntu 6\.0-31ubuntu1\), h5box\]\n/);
    for (const [what, text] of Object.entries({ unzip: usage, 'unzip -v': version, 'unzip -hh': await sh('unzip -hh'), zipinfo })) {
      assert.doesNotMatch(text, /info-?zip\.(org|sourceforge)|debian\.org|zip-bug|by Debian/i, what);
    }
  });

  it('zip is marked so too, under Info-ZIP\'s copyright line, its license as it was (Info-ZIP license, 3)', async () => {
    const version = await sh('zip -v');
    const usage = await sh('zip -h');
    assert.deepEqual(version.split('\n').slice(0, 5), [
      ZIP_COPYRIGHT,
      `This is Zip 3.0 (July 5th 2008), ${ZIP_MODIFIED}`,
      'Report problems with this build to whoever distributed it, not to Info-ZIP',
      'or Debian.',
      '',
    ]);
    assert.match(version, /\nZip special compilation options:\n(\t[^\n]+\n)*\t\[patches: Debian 3\.0-16, h5box\]\n/);
    assert.deepEqual(usage.split('\n').slice(0, 2), [ZIP_COPYRIGHT, `Zip 3.0 (July 5th 2008), ${ZIP_MODIFIED} Usage:`]);
    assert.match(await sh('zip -L'), /^Copyright \(c\) 1990-2008 Info-ZIP\.  All rights reserved\.\n[^]*altered versions/);
    for (const [what, text] of Object.entries({ 'zip -v': version, 'zip -h': usage, 'zip -h2': await sh('zip -h2') })) {
      assert.doesNotMatch(text, /info-?zip\.(org|sourceforge)|debian\.org|zip-bug|, by Info-ZIP/i, what);
    }
  });

  it('takes a GBK name without the UTF-8 flag as GB18030: unzip -l, zipinfo, the files extracted', async () => {
    assert.deepEqual(listed(await sh('unzip -l gbk.zip')), ['中文.txt', 'dir/中文/a.txt']);
    assert.equal(await sh('zipinfo -1 gbk.zip; unzip -Z gbk.zip | sed -n 3p | tr -s " " | cut -d" " -f9-'), '中文.txt\ndir/中文/a.txt\n中文.txt\n');
    const out = await sh('mkdir -p x/gbk && unzip -q gbk.zip -d x/gbk && cd x/gbk && ls -R . && cat 中文.txt dir/中文/a.txt');
    assert.equal(out, '.:\ndir\n中文.txt\n\n./dir:\n中文\n\n./dir/中文:\na.txt\ngbk\ndeep\n');
  });

  it('takes the charset of DOS and Windows archives from -O (also in UNZIP): Japanese, which the default gets wrong', async () => {
    assert.deepEqual(listed(await sh('unzip -l sjis.zip')), ['擔杮岅.txt']);
    for (const how of ['unzip -l -O shift_jis sjis.zip', 'unzip -l -Ocp932 sjis.zip', "UNZIP='-O sjis' unzip -l sjis.zip", 'zipinfo -O shift_jis sjis.zip']) {
      assert.match(await sh(how), /日本語\.txt\n/, how);
    }
    assert.deepEqual(listed(await sh('unzip -l -O gbk gbk.zip; unzip -l -O cp936 gbk.zip')), ['中文.txt', 'dir/中文/a.txt', '中文.txt', 'dir/中文/a.txt']);
    const out = await sh('mkdir -p x/sjis && unzip -q -O shift_jis sjis.zip -d x/sjis && ls x/sjis && cat x/sjis/*');
    assert.equal(out, '日本語.txt\nsjis\n');
  });

  it('takes the charset of archives made elsewhere from -I; -O leaves those to the default', async () => {
    assert.deepEqual(listed(await sh('unzip -l -I big5 big5.zip; unzip -l -I euc-kr euckr.zip; unzip -l -O big5 big5.zip')), ['繁體.txt', '한국어.txt', '羉砰.txt']);
    const out = await sh('mkdir -p x/kr && unzip -q -I euc-kr euckr.zip -d x/kr && ls x/kr && cat x/kr/*');
    assert.equal(out, '한국어.txt\neuckr\n');
  });

  it('leaves UTF-8 as it is: flagged (even with -O, and with no extra field) or not', async () => {
    assert.deepEqual(listed(await sh('unzip -l flag.zip; unzip -l -O gbk flag.zip; unzip -l utf8.zip')), ['标记.txt', '标记.txt', '无标记.txt', 'Windows 也行.txt']);
    const out = await sh('mkdir -p x/u8 && unzip -q flag.zip -d x/u8 && unzip -q utf8.zip -d x/u8 && ls x/u8 && cat x/u8/标记.txt');
    assert.equal(out, 'Windows 也行.txt\n无标记.txt\n标记.txt\nflag\n');
  });

  it('takes a Unicode Path extra field over the default; a name neither UTF-8 nor GB18030 stays as it was', async () => {
    assert.deepEqual(listed(await sh('unzip -l upath.zip')), ['统一.txt']);
    // Its bytes (0x82 ".txt") stay as they are in the file system (sorting before 0xe7 "统一.txt", as on Linux);
    // run()'s UTF-8 stdout decoder displays the raw non-UTF-8 byte as U+FFFD.
    const out = await sh('mkdir -p x/n && unzip -q upath.zip -d x/n && unzip -q neither.zip -d x/n && ls x/n && cat x/n/统一.txt');
    assert.equal(out, '\uFFFD.txt\n统一.txt\nupath\n');
  });

  it('checks for "../" and absolute paths in the name it converted', async () => {
    const out = await sh(
      'mkdir -p x/d/in && cd x/d && { unzip -o ../../dotdot.zip -d in; echo "exit $?"; unzip -o -O cp1047 ../../ebcdic.zip -d in; echo "exit $?"; } 2>&1 | sed "s/ *$//"; find . | sort',
    );
    assert.equal(
      out,
      [
        'Archive:  ../../dotdot.zip',
        'warning:  skipped "../" path component(s) in ../中文.txt',
        ' extracting: in/中文.txt',
        'warning:  stripped absolute path spec from /tmp/中文-abs.txt',
        ' extracting: in/tmp/中文-abs.txt',
        'exit 1',
        'Archive:  ../../ebcdic.zip',
        'warning:  skipped "../" path component(s) in ../evil.txt',
        ' extracting: in/evil.txt',
        'warning:  stripped absolute path spec from /tmp/x',
        ' extracting: in/tmp/x',
        'exit 1',
        '.',
        './in',
        './in/evil.txt',
        './in/tmp',
        './in/tmp/x',
        './in/tmp/中文-abs.txt',
        './in/中文.txt',
        '',
      ].join('\n'),
    );
    assert.equal(await sh('ls /tmp/z/x /tmp | grep -c -e evil -e 中文 || true'), '0\n');
  });

  it("flags a name zip writes as UTF-8 (bit 11, which Windows' Explorer and 7-Zip go by)", async () => {
    const out = await sh('mkdir -p x/zip && cd x/zip && echo hi > 中文.txt && zip -q a.zip 中文.txt && od -An -tx1 -j6 -N2 a.zip && unzip -l a.zip | grep -c 中文.txt');
    assert.equal(out, ' 00 08\n1\n');
  });
});
