import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, deflateSync, inflateRawSync } from 'node:zlib';
import { bootH5Box } from '../../src/node/index.ts';
import { APPS_DIR, hasApp } from './helpers.ts';
import { buildWpsDispimgXlsx } from '../spreadsheets/make-wps-dispimg.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
import { cachedRootfsImage } from './image-cache.ts';
import { NO_EGL_GPU } from './display-cases.ts';
import {
  CHINESE_LABEL,
  FORMULA_TEXT,
  FORMULA_VALUE,
  GRIDCRAFT,
  GRIDCRAFT_CLI,
  GRIDCRAFT_ENV,
  SAMPLE_CSV,
  SAMPLE_PDF,
  SAMPLE_XLSX,
  WORKBOOK_PATH,
  WPS_DISPIMG_EDITED,
  WPS_DISPIMG_FIXTURE,
  WPS_DISPIMG_PATH,
  WPS_DISPIMG_SAVED,
} from './gridcraft-cases.ts';

/** Minimal ZIP reader returning all entries in archive order (preserving duplicates/case). */
function readZipEntryList(bytes: Uint8Array): Array<[string, Buffer]> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, 'valid ZIP EOCD');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out: Array<[string, Buffer]> = [];
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(off), 0x02014b50, 'valid ZIP central header');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    off += 46 + nameLen + extraLen + commentLen;
    assert.equal(buf.readUInt32LE(localOff), 0x04034b50, 'valid ZIP local header');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    out.push([name, method === 0 ? Buffer.from(raw) : inflateRawSync(raw)]);
  }
  return out;
}

/** Minimal ZIP reader for inspecting saved .xlsx parts without external deps. */
function readZipEntries(bytes: Uint8Array): Map<string, Buffer> {
  return new Map(readZipEntryList(bytes));
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const kind = Buffer.from(type, 'ascii');
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  kind.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([kind, data])), 8 + data.length);
  return out;
}

function makeSolidPng(width: number, height: number, [r, g, b]: [number, number, number], targetBytes = 0, tagByte = 0x41): Buffer {
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowLen;
    raw[base] = 0;
    for (let x = 0; x < width; x++) {
      const p = base + 1 + x * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = deflateSync(raw, { level: 1 });
  const parts: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
  ];
  if (targetBytes > 0) {
    const overhead = 8 + (12 + 13) + (12 + idat.length) + 12 + 12;
    const padLen = targetBytes - overhead;
    assert.ok(padLen >= 10, `targetBytes ${targetBytes} too small`);
    const textBody = Buffer.alloc(padLen, 0x41);
    Buffer.from('Comment\0', 'ascii').copy(textBody, 0);
    textBody[8] = tagByte & 0xff;
    parts.push(pngChunk('tEXt', textBody));
  }
  parts.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

interface SynthZipEntry {
  name: string;
  data: Buffer | string;
  badCrc?: boolean;
  corruptDeflate?: boolean;
}

function makeSynthZip(entries: SynthZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const comp = deflateRawSync(data, { level: 1 });
    let method = comp.length < data.length || entry.corruptDeflate ? 8 : 0;
    let payload = method === 8 ? Buffer.from(comp) : data;
    if (entry.corruptDeflate) {
      method = 8;
      payload = Buffer.from(payload.length >= 4 ? payload : Buffer.alloc(8, 0x55));
      payload[0] = 0x06;
      payload[1] ^= 0xff;
    }
    const rawCrc = crc32(data);
    const crc = entry.badCrc ? ((rawCrc ^ 0xffffffff) >>> 0) : rawCrc;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + payload.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function buildCustomWpsXlsx(opts: {
  cellImages: Array<{ id: string; rid: string; descr?: string }>;
  rels: Array<{ rid: string; target: string; type?: string }>;
  media: Array<{ path: string; data: Buffer; badCrc?: boolean; corruptDeflate?: boolean }>;
  formulaCells: Array<{ row: number; label: string; id: string }>;
  badCellImagesXmlCrc?: boolean;
  badCellImagesRelsCrc?: boolean;
}): Buffer {
  const xmlDecl = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const ct = `${xmlDecl}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/cellimages.xml" ContentType="application/xml"/>
</Types>\n`;
  const rootRels = `${xmlDecl}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>\n`;
  const wbXml = `${xmlDecl}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>\n`;
  const wbRels = `${xmlDecl}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId3" Type="http://www.wps.cn/officeDocument/2020/cellImage" Target="cellimages.xml"/>
</Relationships>\n`;
  const stylesXml = `${xmlDecl}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
</styleSheet>\n`;
  const rows = opts.formulaCells.map(
    (c) => `    <row r="${c.row}"><c r="A${c.row}" t="inlineStr"><is><t>${c.label}</t></is></c><c r="B${c.row}" t="str"><f>_xlfn.DISPIMG("${c.id}",1)</f><v></v></c><c r="C${c.row}"><v>10</v></c></row>`,
  ).join('\n');
  const sumRow = opts.formulaCells.length + 2;
  const sheetXml = `${xmlDecl}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Image</t></is></c><c r="C1" t="inlineStr"><is><t>Qty</t></is></c></row>
${rows}
    <row r="${sumRow}"><c r="A${sumRow}" t="inlineStr"><is><t>Total</t></is></c><c r="C${sumRow}"><f>SUM(C2:C${sumRow - 1})</f><v>${opts.formulaCells.length * 10}</v></c></row>
  </sheetData>
</worksheet>\n`;
  const imgEls = opts.cellImages.map((img, i) => {
    const descr = img.descr !== undefined ? ` descr="${img.descr}"` : '';
    return `  <etc:cellImage><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${i + 2}" name="${img.id}"${descr}/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="${img.rid}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="95250" cy="95250"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic></etc:cellImage>`;
  }).join('\n');
  const cellImagesXml = `${xmlDecl}<etc:cellImages xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:etc="http://www.wps.cn/officeDocument/2017/etCustomData">\n${imgEls}\n</etc:cellImages>\n`;
  const ciRels = `${xmlDecl}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n${opts.rels.map((r) => `  <Relationship Id="${r.rid}" Type="${r.type ?? 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'}" Target="${r.target}"/>`).join('\n')}\n</Relationships>\n`;
  return makeSynthZip([
    { name: '[Content_Types].xml', data: ct },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { name: 'xl/workbook.xml', data: wbXml },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
    { name: 'xl/cellimages.xml', data: cellImagesXml, badCrc: opts.badCellImagesXmlCrc },
    { name: 'xl/_rels/cellimages.xml.rels', data: ciRels, badCrc: opts.badCellImagesRelsCrc },
    ...opts.media.map((m) => ({ name: m.path, data: m.data, badCrc: m.badCrc, corruptDeflate: m.corruptDeflate })),
  ]);
}

it(
  'gridcraft-cli generates a sample workbook, exports CSV and PDF, checks formulas and round-trips UTF-8 XLSX',
  { skip: !hasApp(GRIDCRAFT) && !hasApp(GRIDCRAFT_CLI) && 'demo/apps has no gridcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: GRIDCRAFT_CLI, appsDir: APPS_DIR, programs: [GRIDCRAFT_CLI], fontCache: false }));
      const cli = (...args: string[]) => box.exec(['/usr/bin/gridcraft-cli', ...args], { env: GRIDCRAFT_ENV, timeoutMs: 30000 });

      const sample = await cli('run', '--sample', 'sales', '--out', SAMPLE_XLSX);
      assert.equal(sample.exitCode, 0, JSON.stringify(sample));
      assert.deepEqual((await box.readFile(SAMPLE_XLSX)).slice(0, 4), Uint8Array.of(0x50, 0x4b, 3, 4));

      const csv = await cli('convert', SAMPLE_XLSX, SAMPLE_CSV);
      assert.equal(csv.exitCode, 0, JSON.stringify(csv));
      const csvText = new TextDecoder().decode(await box.readFile(SAMPLE_CSV));
      assert.ok(csvText.includes('Quarterly Sales Dashboard'), csvText);

      const pdf = await cli('convert', SAMPLE_XLSX, SAMPLE_PDF);
      assert.equal(pdf.exitCode, 0, JSON.stringify(pdf));
      const pdfHead = new TextDecoder().decode((await box.readFile(SAMPLE_PDF)).slice(0, 5));
      assert.equal(pdfHead, '%PDF-');

      const sampleCheck = await cli('check', SAMPLE_XLSX, '--json');
      assert.equal(sampleCheck.exitCode, 0, JSON.stringify(sampleCheck));

      const built = await cli(
        'run',
        '--cmd', `cell.set=${JSON.stringify({ cell: 'A1', input: CHINESE_LABEL })}`,
        '--cmd', 'cell.set={"cell":"B1","input":"12"}',
        '--cmd', 'cell.set={"cell":"B2","input":"30"}',
        '--cmd', `cell.set=${JSON.stringify({ cell: 'B3', input: FORMULA_TEXT })}`,
        '--out', WORKBOOK_PATH,
      );
      assert.equal(built.exitCode, 0, JSON.stringify(built));
      assert.deepEqual((await box.readFile(WORKBOOK_PATH)).slice(0, 4), Uint8Array.of(0x50, 0x4b, 3, 4));

      const values = await cli('cat', WORKBOOK_PATH, '--range', 'A1:B3');
      assert.equal(values.exitCode, 0, JSON.stringify(values));
      assert.ok(values.stdout.includes(CHINESE_LABEL), values.stdout);
      assert.ok(values.stdout.includes(FORMULA_VALUE), values.stdout);

      const formulas = await cli('cat', WORKBOOK_PATH, '--range', 'B3:B3', '--formulas');
      assert.equal(formulas.exitCode, 0, JSON.stringify(formulas));
      assert.ok(formulas.stdout.includes(FORMULA_TEXT), formulas.stdout);

      const evaluated = await cli('eval', '=SUM(B1:B2)*2', '--in', WORKBOOK_PATH);
      assert.equal(evaluated.exitCode, 0, JSON.stringify(evaluated));
      assert.equal(evaluated.stdout.trim(), '84');

      const check = await cli('check', WORKBOOK_PATH, '--json');
      assert.equal(check.exitCode, 0, JSON.stringify(check));
    } finally {
      await box.shutdown();
    }
  },
);

it(
  'gridcraft-cli reads WPS DISPIMG cell images, outputs readable summaries, and round-trips without losing images',
  { skip: !hasApp(GRIDCRAFT) && !hasApp(GRIDCRAFT_CLI) && 'demo/apps has no gridcraft.wasm' },
  async () => {
    const fixtureBytes = fs.readFileSync(path.join(ROOT, WPS_DISPIMG_FIXTURE));
    assert.deepEqual(fixtureBytes, buildWpsDispimgXlsx(), 'committed fixture matches generator output');
    const origEntries = readZipEntries(fixtureBytes);
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: GRIDCRAFT_CLI, appsDir: APPS_DIR, programs: [GRIDCRAFT_CLI], fontCache: false }));
      await box.writeFile(WPS_DISPIMG_PATH, fixtureBytes);
      const cli = (...args: string[]) => box.exec(['/usr/bin/gridcraft-cli', ...args], { env: GRIDCRAFT_ENV, timeoutMs: 30000 });

      const values = await cli('cat', WPS_DISPIMG_PATH);
      assert.equal(values.exitCode, 0, JSON.stringify(values));
      assert.ok(!values.stdout.includes('#NAME?'), values.stdout);
      assert.ok(values.stdout.includes('[图片 ID_RED_01 64×32 png]'), values.stdout);
      assert.ok(values.stdout.includes('[图片 ID_GREEN_02 32×64 png]'), values.stdout);
      assert.ok(values.stdout.includes('[图片 ID_BLUE_03 48×48 png]'), values.stdout);
      assert.ok(values.stdout.includes('#REF!'), values.stdout);
      assert.ok(values.stdout.includes('60'), values.stdout);

      const formulas = await cli('cat', WPS_DISPIMG_PATH, '--formulas');
      assert.equal(formulas.exitCode, 0, JSON.stringify(formulas));
      assert.ok(formulas.stdout.includes('=DISPIMG("ID_RED_01",1)'), formulas.stdout);
      assert.ok(formulas.stdout.includes('=DISPIMG("ID_GREEN_02",1)'), formulas.stdout);
      assert.ok(formulas.stdout.includes('=DISPIMG("ID_BLUE_03",1)'), formulas.stdout);
      assert.ok(formulas.stdout.includes('=DISPIMG("ID_MISSING_99",1)'), formulas.stdout);
      assert.ok(formulas.stdout.includes('=SUM(C2:C4)'), formulas.stdout);

      const checkOrig = await cli('check', WPS_DISPIMG_PATH, '--json');
      assert.equal(checkOrig.exitCode, 0, JSON.stringify(checkOrig));
      const checkOrigJson = JSON.parse(checkOrig.stdout);
      assert.equal(checkOrigJson.totals.mismatched, 0, checkOrig.stdout);
      assert.equal(checkOrigJson.totals.roundTripDiffering, 0, checkOrig.stdout);
      assert.equal(checkOrigJson.totals.roundTripFailed, 0, checkOrig.stdout);

      // Unmodified round-trip preserves cellimages.xml, rels, media bytes and _xlfn.DISPIMG formulas.
      const saved = await cli('run', '--in', WPS_DISPIMG_PATH, '--out', WPS_DISPIMG_SAVED);
      assert.equal(saved.exitCode, 0, JSON.stringify(saved));
      const savedEntries = readZipEntries(await box.readFile(WPS_DISPIMG_SAVED));
      assert.deepEqual(savedEntries.get('xl/cellimages.xml'), origEntries.get('xl/cellimages.xml'));
      assert.ok(savedEntries.has('xl/_rels/cellimages.xml.rels'));
      for (const media of ['xl/media/image1.png', 'xl/media/image2.png', 'xl/media/image3.png']) {
        assert.deepEqual(savedEntries.get(media), origEntries.get(media), `media preserved: ${media}`);
      }
      const savedWbRels = savedEntries.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
      assert.ok(savedWbRels.includes('http://www.wps.cn/officeDocument/2020/cellImage'), savedWbRels);
      const savedSheet = savedEntries.get('xl/worksheets/sheet1.xml')?.toString('utf8') ?? '';
      assert.ok(savedSheet.includes('_xlfn.DISPIMG("ID_RED_01",1)'), savedSheet);
      assert.ok(savedSheet.includes('_xlfn.DISPIMG("ID_GREEN_02",1)'), savedSheet);
      assert.ok(savedSheet.includes('_xlfn.DISPIMG("ID_BLUE_03",1)'), savedSheet);
      assert.ok(savedSheet.includes('_xlfn.DISPIMG("ID_MISSING_99",1)'), savedSheet);

      // Editing another cell and saving keeps all embedded images and updates formula results.
      const edited = await cli(
        'run',
        '--in', WPS_DISPIMG_PATH,
        '--cmd', 'cell.set={"cell":"C2","input":"15"}',
        '--cmd', 'cell.set={"cell":"D1","input":"Note"}',
        '--out', WPS_DISPIMG_EDITED,
      );
      assert.equal(edited.exitCode, 0, JSON.stringify(edited));
      const editedCat = await cli('cat', WPS_DISPIMG_EDITED);
      assert.equal(editedCat.exitCode, 0, JSON.stringify(editedCat));
      assert.ok(editedCat.stdout.includes('[图片 ID_RED_01 64×32 png]'), editedCat.stdout);
      assert.ok(editedCat.stdout.includes('[图片 ID_GREEN_02 32×64 png]'), editedCat.stdout);
      assert.ok(editedCat.stdout.includes('[图片 ID_BLUE_03 48×48 png]'), editedCat.stdout);
      assert.ok(editedCat.stdout.includes('#REF!'), editedCat.stdout);
      assert.ok(editedCat.stdout.includes('65'), editedCat.stdout);
      assert.ok(editedCat.stdout.includes('Note'), editedCat.stdout);
      const editedEntries = readZipEntries(await box.readFile(WPS_DISPIMG_EDITED));
      assert.deepEqual(editedEntries.get('xl/cellimages.xml'), origEntries.get('xl/cellimages.xml'));
      const editedCiRels = editedEntries.get('xl/_rels/cellimages.xml.rels')?.toString('utf8') ?? '';
      assert.ok(editedCiRels.includes('media/image1.png'), editedCiRels);
      assert.ok(editedCiRels.includes('media/image2.png'), editedCiRels);
      assert.ok(editedCiRels.includes('media/image3.png'), editedCiRels);
      const editedWbRels = editedEntries.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
      assert.ok(editedWbRels.includes('http://www.wps.cn/officeDocument/2020/cellImage'), editedWbRels);
      assert.ok(editedWbRels.includes('Target="cellimages.xml"'), editedWbRels);
      const editedSheet = editedEntries.get('xl/worksheets/sheet1.xml')?.toString('utf8') ?? '';
      assert.ok(editedSheet.includes('_xlfn.DISPIMG("ID_RED_01",1)'), editedSheet);
      assert.ok(editedSheet.includes('_xlfn.DISPIMG("ID_GREEN_02",1)'), editedSheet);
      assert.ok(editedSheet.includes('_xlfn.DISPIMG("ID_BLUE_03",1)'), editedSheet);
      assert.ok(editedSheet.includes('_xlfn.DISPIMG("ID_MISSING_99",1)'), editedSheet);
      assert.ok(!editedSheet.includes('_xlfn.SINGLE'), editedSheet);
      for (const media of ['xl/media/image1.png', 'xl/media/image2.png', 'xl/media/image3.png']) {
        assert.deepEqual(editedEntries.get(media), origEntries.get(media), `media preserved after edit: ${media}`);
      }
      const checkEdited = await cli('check', WPS_DISPIMG_EDITED, '--json');
      assert.equal(checkEdited.exitCode, 0, JSON.stringify(checkEdited));
      const checkEditedJson = JSON.parse(checkEdited.stdout);
      assert.equal(checkEditedJson.totals.mismatched, 0, checkEdited.stdout);
      assert.equal(checkEditedJson.totals.roundTripDiffering, 0, checkEdited.stdout);
    } finally {
      await box.shutdown();
    }
  },
);

it(
  'gridcraft-cli handles hostile WPS DISPIMG fixtures without OOM, budget poisoning, sibling loss, or media collisions',
  { skip: !hasApp(GRIDCRAFT) && !hasApp(GRIDCRAFT_CLI) && 'demo/apps has no gridcraft.wasm' },
  async (t) => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: GRIDCRAFT_CLI, appsDir: APPS_DIR, programs: [GRIDCRAFT_CLI], fontCache: false }));
      const cli = (...args: string[]) => box.exec(['/usr/bin/gridcraft-cli', ...args], { env: GRIDCRAFT_ENV, timeoutMs: 60000 });
      const red = makeSolidPng(64, 32, [230, 30, 60]);
      const green = makeSolidPng(32, 64, [20, 195, 70]);
      const blue = makeSolidPng(48, 48, [30, 90, 235]);

      await t.test('MediaCache shares Arc payload across 180 distinct-alt entries without OOM', async () => {
        const big15 = makeSolidPng(64, 32, [220, 30, 50], 15 * 1024 * 1024, 0x41);
        const sharedXlsx = buildCustomWpsXlsx({
          cellImages: Array.from({ length: 180 }, (_, i) => ({ id: `ID_SH_${i}`, rid: 'rId1', descr: `alt_${i}` })),
          rels: [{ rid: 'rId1', target: 'media/image1.png' }],
          media: [{ path: 'xl/media/image1.png', data: big15 }],
          formulaCells: [
            { row: 2, label: 'First', id: 'ID_SH_0' },
            { row: 3, label: 'Last', id: 'ID_SH_179' },
          ],
        });
        await box.writeFile('/tmp/wps-shared-180.xlsx', sharedXlsx);
        const sharedCat = await cli('cat', '/tmp/wps-shared-180.xlsx');
        assert.equal(sharedCat.exitCode, 0, JSON.stringify(sharedCat));
        assert.equal(sharedCat.signal, null, JSON.stringify(sharedCat));
        assert.ok(sharedCat.stdout.includes('[图片 ID_SH_0 64×32 png]'), sharedCat.stdout);
        assert.ok(sharedCat.stdout.includes('[图片 ID_SH_179 64×32 png]'), sharedCat.stdout);
        const sharedMeta = await cli(
          'run',
          '--in', '/tmp/wps-shared-180.xlsx',
          '--cmd', 'cell.get={"cell":"B2"}',
          '--cmd', 'cell.get={"cell":"B3"}',
        );
        assert.equal(sharedMeta.exitCode, 0, JSON.stringify(sharedMeta));
        assert.ok(sharedMeta.stdout.includes('"alt":"alt_0"') || sharedMeta.stdout.includes('"alt": "alt_0"'), sharedMeta.stdout);
        assert.ok(sharedMeta.stdout.includes('"alt":"alt_179"') || sharedMeta.stdout.includes('"alt": "alt_179"'), sharedMeta.stdout);
      });

      await t.test('bad CRC/deflate in media, cellimages.xml, or cellimages.xml.rels does not poison workbook budget', async () => {
        for (const mode of ['bad-media-crc', 'bad-media-deflate', 'bad-xml-crc', 'bad-rels-crc'] as const) {
          const damaged = buildCustomWpsXlsx({
            cellImages: [
              { id: 'ID_RED_01', rid: 'rId1', descr: 'Red' },
              { id: 'ID_GREEN_02', rid: 'rId2', descr: 'Green' },
              { id: 'ID_BLUE_03', rid: 'rId3', descr: 'Blue' },
            ],
            rels: [
              { rid: 'rId1', target: 'media/image1.png' },
              { rid: 'rId2', target: 'media/image2.png' },
              { rid: 'rId3', target: 'media/image3.png' },
            ],
            media: [
              { path: 'xl/media/image1.png', data: red, badCrc: mode === 'bad-media-crc', corruptDeflate: mode === 'bad-media-deflate' },
              { path: 'xl/media/image2.png', data: green },
              { path: 'xl/media/image3.png', data: blue },
            ],
            formulaCells: [
              { row: 2, label: 'Red', id: 'ID_RED_01' },
              { row: 3, label: 'Green', id: 'ID_GREEN_02' },
              { row: 4, label: 'Blue', id: 'ID_BLUE_03' },
            ],
            badCellImagesXmlCrc: mode === 'bad-xml-crc',
            badCellImagesRelsCrc: mode === 'bad-rels-crc',
          });
          const p = `/tmp/wps-${mode}.xlsx`;
          await box.writeFile(p, damaged);
          const res = await cli('cat', p);
          assert.equal(res.exitCode, 0, `${mode}: ${JSON.stringify(res)}`);
          assert.ok(!res.stderr.includes('more than 1 GB'), `${mode}: ${res.stderr}`);
          assert.ok(res.stdout.includes('30'), `${mode} keeps SUM=30: ${res.stdout}`);
          assert.ok(res.stdout.includes('#REF!'), `${mode} marks broken image #REF!: ${res.stdout}`);
          if (mode === 'bad-media-crc' || mode === 'bad-media-deflate') {
            assert.ok(res.stdout.includes('[图片 ID_GREEN_02 32×64 png]'), `${mode} keeps valid image2: ${res.stdout}`);
            assert.ok(res.stdout.includes('[图片 ID_BLUE_03 48×48 png]'), `${mode} keeps valid image3: ${res.stdout}`);
          }
        }
      });

      await t.test('single >16 MiB image or >128 MiB cumulative budget drops only excess images', async () => {
        const over16 = makeSolidPng(64, 32, [200, 10, 10], 16 * 1024 * 1024 + 100, 0x50);
        const singleOverXlsx = buildCustomWpsXlsx({
          cellImages: [
            { id: 'ID_HUGE', rid: 'rId1' },
            { id: 'ID_GREEN_02', rid: 'rId2' },
            { id: 'ID_BLUE_03', rid: 'rId3' },
          ],
          rels: [
            { rid: 'rId1', target: 'media/image1.png' },
            { rid: 'rId2', target: 'media/image2.png' },
            { rid: 'rId3', target: 'media/image3.png' },
          ],
          media: [
            { path: 'xl/media/image1.png', data: over16 },
            { path: 'xl/media/image2.png', data: green },
            { path: 'xl/media/image3.png', data: blue },
          ],
          formulaCells: [
            { row: 2, label: 'Huge', id: 'ID_HUGE' },
            { row: 3, label: 'Green', id: 'ID_GREEN_02' },
            { row: 4, label: 'Blue', id: 'ID_BLUE_03' },
          ],
        });
        await box.writeFile('/tmp/wps-over16.xlsx', singleOverXlsx);
        const over16Cat = await cli('cat', '/tmp/wps-over16.xlsx');
        assert.equal(over16Cat.exitCode, 0, JSON.stringify(over16Cat));
        assert.ok(over16Cat.stdout.includes('#REF!'), over16Cat.stdout);
        assert.ok(over16Cat.stdout.includes('[图片 ID_GREEN_02 32×64 png]'), over16Cat.stdout);
        assert.ok(over16Cat.stdout.includes('[图片 ID_BLUE_03 48×48 png]'), over16Cat.stdout);

        const distinct15 = Array.from({ length: 9 }, (_, i) => makeSolidPng(64, 32, [10 + i * 20, 40, 80], 15 * 1024 * 1024, 0x30 + i));
        const cumXlsx = buildCustomWpsXlsx({
          cellImages: [
            ...distinct15.map((_, i) => ({ id: `ID_BIG_${i + 1}`, rid: `rId${i + 1}` })),
            { id: 'ID_SMALL_10', rid: 'rId10' },
          ],
          rels: [
            ...distinct15.map((_, i) => ({ rid: `rId${i + 1}`, target: `media/image${i + 1}.png` })),
            { rid: 'rId10', target: 'media/image10.png' },
          ],
          media: [
            ...distinct15.map((data, i) => ({ path: `xl/media/image${i + 1}.png`, data })),
            { path: 'xl/media/image10.png', data: blue },
          ],
          formulaCells: [
            ...distinct15.map((_, i) => ({ row: i + 2, label: `Big${i + 1}`, id: `ID_BIG_${i + 1}` })),
            { row: 11, label: 'Small10', id: 'ID_SMALL_10' },
          ],
        });
        await box.writeFile('/tmp/wps-over128.xlsx', cumXlsx);
        const over128Cat = await cli('cat', '/tmp/wps-over128.xlsx');
        assert.equal(over128Cat.exitCode, 0, JSON.stringify(over128Cat));
        for (let i = 1; i <= 8; i++) {
          assert.ok(over128Cat.stdout.includes(`[图片 ID_BIG_${i} 64×32 png]`), `keeps image ${i}: ${over128Cat.stdout}`);
        }
        assert.ok(!over128Cat.stdout.includes('[图片 ID_BIG_9 '), `drops 9th image over 128 MiB: ${over128Cat.stdout}`);
        assert.ok(over128Cat.stdout.includes('[图片 ID_SMALL_10 48×48 png]'), `keeps 10th small image: ${over128Cat.stdout}`);

        // Non-image garbage blobs must not consume the 128 MiB image budget before image_info validation.
        const junk15 = Buffer.alloc(15 * 1024 * 1024, 0x58);
        const junkXlsx = buildCustomWpsXlsx({
          cellImages: [
            ...Array.from({ length: 9 }, (_, i) => ({ id: `ID_JUNK_${i + 1}`, rid: `rId${i + 1}` })),
            { id: 'ID_VALID', rid: 'rId10' },
          ],
          rels: [
            ...Array.from({ length: 9 }, (_, i) => ({ rid: `rId${i + 1}`, target: `media/junk${i + 1}.bin` })),
            { rid: 'rId10', target: 'media/good.png' },
          ],
          media: [
            ...Array.from({ length: 9 }, (_, i) => ({ path: `xl/media/junk${i + 1}.bin`, data: junk15 })),
            { path: 'xl/media/good.png', data: blue },
          ],
          formulaCells: [
            { row: 2, label: 'Junk1', id: 'ID_JUNK_1' },
            { row: 3, label: 'Valid', id: 'ID_VALID' },
          ],
        });
        await box.writeFile('/tmp/wps-junk135.xlsx', junkXlsx);
        const junkCat = await cli('cat', '/tmp/wps-junk135.xlsx');
        assert.equal(junkCat.exitCode, 0, JSON.stringify(junkCat));
        assert.ok(junkCat.stdout.includes('#REF!'), junkCat.stdout);
        assert.ok(junkCat.stdout.includes('[图片 ID_VALID 48×48 png]'), `non-image blobs must not exhaust budget: ${junkCat.stdout}`);
      });

      await t.test('write avoids u32 media counter overflow and case-insensitive xl/media collisions', async () => {
        const f1 = makeSolidPng(16, 16, [255, 0, 128]);
        const f2 = makeSolidPng(16, 16, [0, 255, 128]);
        const f3 = makeSolidPng(16, 16, [128, 0, 255]);
        const u32MaxXlsx = buildCustomWpsXlsx({
          cellImages: [
            { id: 'ID_MAX', rid: 'rId1' },
            { id: 'ID_TWO', rid: 'rId2' },
          ],
          rels: [
            { rid: 'rId1', target: 'media/image4294967295.png' },
            { rid: 'rId2', target: 'media/image2.png' },
          ],
          media: [
            { path: 'xl/media/image4294967295.png', data: red },
            { path: 'xl/media/image2.png', data: green },
          ],
          formulaCells: [
            { row: 2, label: 'Max', id: 'ID_MAX' },
            { row: 3, label: 'Two', id: 'ID_TWO' },
          ],
        });
        await box.writeFile('/tmp/wps-u32max.xlsx', u32MaxXlsx);
        const saveMax = await cli(
          'run',
          '--in', '/tmp/wps-u32max.xlsx',
          '--cmd', `insert.picture=${JSON.stringify({ placement: 'overCells', at: 'D2', base64: f1.toString('base64') })}`,
          '--cmd', `insert.picture=${JSON.stringify({ placement: 'overCells', at: 'D3', base64: f2.toString('base64') })}`,
          '--cmd', `insert.picture=${JSON.stringify({ placement: 'overCells', at: 'D4', base64: f3.toString('base64') })}`,
          '--out', '/tmp/wps-u32max-saved.xlsx',
        );
        assert.equal(saveMax.exitCode, 0, JSON.stringify(saveMax));
        const maxList = readZipEntryList(await box.readFile('/tmp/wps-u32max-saved.xlsx'));
        const maxNames = maxList.map(([n]) => n);
        assert.equal(new Set(maxNames.map((n) => n.toLowerCase())).size, maxNames.length, `unique OPC names: ${maxNames.join(', ')}`);
        assert.ok(!maxNames.some((n) => n.toLowerCase() === 'xl/media/image0.png'), `must not wrap to image0.png: ${maxNames.join(', ')}`);
        const maxMap = new Map(maxList);
        assert.deepEqual(maxMap.get('xl/media/image4294967295.png'), red);
        assert.deepEqual(maxMap.get('xl/media/image2.png'), green);
        const maxCat = await cli('cat', '/tmp/wps-u32max-saved.xlsx');
        assert.equal(maxCat.exitCode, 0, JSON.stringify(maxCat));
        assert.ok(maxCat.stdout.includes('[图片 ID_MAX 64×32 png]'), maxCat.stdout);
        assert.ok(maxCat.stdout.includes('[图片 ID_TWO 32×64 png]'), maxCat.stdout);

        const upperXlsx = buildCustomWpsXlsx({
          cellImages: [{ id: 'ID_UPPER', rid: 'rId1' }],
          rels: [{ rid: 'rId1', target: '/XL/Media/Image1.png' }],
          media: [{ path: 'XL/Media/Image1.png', data: red }],
          formulaCells: [{ row: 2, label: 'Upper', id: 'ID_UPPER' }],
        });
        await box.writeFile('/tmp/wps-upper.xlsx', upperXlsx);
        const saveUpper = await cli(
          'run',
          '--in', '/tmp/wps-upper.xlsx',
          '--cmd', `insert.picture=${JSON.stringify({ placement: 'overCells', at: 'D2', base64: f1.toString('base64') })}`,
          '--out', '/tmp/wps-upper-saved.xlsx',
        );
        assert.equal(saveUpper.exitCode, 0, JSON.stringify(saveUpper));
        const upperList = readZipEntryList(await box.readFile('/tmp/wps-upper-saved.xlsx'));
        const upperMedia = upperList.filter(([n]) => n.toLowerCase().startsWith('xl/media/'));
        assert.equal(upperMedia.length, 2, `2 media parts: ${upperMedia.map(([n]) => n).join(', ')}`);
        assert.equal(
          new Set(upperMedia.map(([n]) => n.toLowerCase())).size,
          upperMedia.length,
          `case-insensitive unique media parts: ${upperMedia.map(([n]) => n).join(', ')}`,
        );
        const upperMap = new Map(upperMedia);
        assert.deepEqual(upperMap.get('XL/Media/Image1.png'), red);
        assert.deepEqual(upperMap.get('xl/media/image2.png'), f1);
        const upperCat = await cli('cat', '/tmp/wps-upper-saved.xlsx');
        assert.equal(upperCat.exitCode, 0, JSON.stringify(upperCat));
        assert.ok(upperCat.stdout.includes('[图片 ID_UPPER 64×32 png]'), upperCat.stdout);
      });
    } finally {
      await box.shutdown();
    }
  },
);

it(
  'gridcraft reports the missing GPU and exits under Node',
  { skip: !hasApp(GRIDCRAFT) && 'demo/apps has no gridcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: GRIDCRAFT, appsDir: APPS_DIR, programs: [GRIDCRAFT], fontCache: false }));
      await box.display.enable();
      const result = await box.exec(['/usr/bin/gridcraft'], { env: GRIDCRAFT_ENV, timeoutMs: 30000 });
      const output = result.stdout + result.stderr;
      assert.equal(result.timedOut, false, output);
      assert.equal(result.signal, null, output);
      assert.ok(result.exitCode !== null && result.exitCode > 0, output);
      assert.match(output, NO_EGL_GPU);
    } finally {
      await box.shutdown();
    }
  },
);
