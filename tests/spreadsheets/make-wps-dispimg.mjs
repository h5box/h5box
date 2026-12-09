#!/usr/bin/env node
// Generates a minimal deterministic WPS-style .xlsx fixture with in-cell
// DISPIMG images (xl/cellimages.xml + xl/media/image*.png) and one missing ID.
// Pure Node (built-in node:zlib only); re-running produces byte-identical output.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, deflateSync } from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_PATH = path.join(HERE, 'wps-dispimg.xlsx');

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const kind = Buffer.from(type, 'ascii');
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  kind.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([kind, data])), 8 + data.length);
  return out;
}

function makeSolidPng(width, height, [r, g, b]) {
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowLen;
    raw[base] = 0; // filter None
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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  // Fixed DOS timestamp: 1980-01-01 00:00:00 (time=0, date=0x0021) for determinism.
  const dosTime = 0;
  const dosDate = 0x0021;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = deflateRawSync(data, { level: 9 });
    const method = comp.length < data.length ? 8 : 0;
    const payload = method === 8 ? comp : data;
    const crc = crc32(data);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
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
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + payload.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

const IMAGES = [
  { id: 'ID_RED_01', rid: 'rId1', file: 'image1.png', w: 64, h: 32, rgb: [230, 30, 60], descr: 'Red Banner' },
  { id: 'ID_GREEN_02', rid: 'rId2', file: 'image2.png', w: 32, h: 64, rgb: [20, 195, 70], descr: 'Green Pillar' },
  { id: 'ID_BLUE_03', rid: 'rId3', file: 'image3.png', w: 48, h: 48, rgb: [30, 90, 235], descr: 'Blue Square' },
];

const EMU_PER_PX = 9525;
const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

const contentTypes = `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/cellimages.xml" ContentType="application/xml"/>
</Types>\n`;

const rootRels = `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>\n`;

const workbookXml = `${XML_DECL}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="WPSImages" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>\n`;

const workbookRels = `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId3" Type="http://www.wps.cn/officeDocument/2020/cellImage" Target="cellimages.xml"/>
</Relationships>\n`;

const stylesXml = `${XML_DECL}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
</styleSheet>\n`;

const sheetXml = `${XML_DECL}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cols>
    <col min="1" max="1" width="16" customWidth="1"/>
    <col min="2" max="2" width="18" customWidth="1"/>
    <col min="3" max="3" width="12" customWidth="1"/>
  </cols>
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Item</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Image</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Qty</t></is></c>
    </row>
    <row r="2" ht="60" customHeight="1">
      <c r="A2" t="inlineStr"><is><t>Red Banner</t></is></c>
      <c r="B2" t="str"><f>_xlfn.DISPIMG("ID_RED_01",1)</f><v></v></c>
      <c r="C2"><v>10</v></c>
    </row>
    <row r="3" ht="60" customHeight="1">
      <c r="A3" t="inlineStr"><is><t>Green Pillar</t></is></c>
      <c r="B3" t="str"><f>_xlfn.DISPIMG("ID_GREEN_02",1)</f><v></v></c>
      <c r="C3"><v>20</v></c>
    </row>
    <row r="4" ht="60" customHeight="1">
      <c r="A4" t="inlineStr"><is><t>Blue Square</t></is></c>
      <c r="B4" t="str"><f>_xlfn.DISPIMG("ID_BLUE_03",1)</f><v></v></c>
      <c r="C4"><v>30</v></c>
    </row>
    <row r="5" ht="24" customHeight="1">
      <c r="A5" t="inlineStr"><is><t>Missing Image</t></is></c>
      <c r="B5" t="e"><f>_xlfn.DISPIMG("ID_MISSING_99",1)</f><v>#REF!</v></c>
      <c r="C5"><f>SUM(C2:C4)</f><v>60</v></c>
    </row>
  </sheetData>
</worksheet>\n`;

const cellImagesBody = IMAGES.map((img, idx) => `  <etc:cellImage>
    <xdr:pic>
      <xdr:nvPicPr>
        <xdr:cNvPr id="${idx + 2}" name="${img.id}" descr="${img.descr}"/>
        <xdr:cNvPicPr/>
      </xdr:nvPicPr>
      <xdr:blipFill>
        <a:blip r:embed="${img.rid}"/>
        <a:stretch><a:fillRect/></a:stretch>
      </xdr:blipFill>
      <xdr:spPr>
        <a:xfrm><a:off x="0" y="0"/><a:ext cx="${img.w * EMU_PER_PX}" cy="${img.h * EMU_PER_PX}"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
      </xdr:spPr>
    </xdr:pic>
  </etc:cellImage>`).join('\n');

const cellImagesXml = `${XML_DECL}<etc:cellImages xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:etc="http://www.wps.cn/officeDocument/2017/etCustomData">
${cellImagesBody}
</etc:cellImages>\n`;

const cellImagesRels = `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${IMAGES.map((img) => `  <Relationship Id="${img.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${img.file}"/>`).join('\n')}
</Relationships>\n`;

export function buildWpsDispimgXlsx() {
  const entries = [
    ['[Content_Types].xml', contentTypes],
    ['_rels/.rels', rootRels],
    ['xl/_rels/workbook.xml.rels', workbookRels],
    ['xl/workbook.xml', workbookXml],
    ['xl/styles.xml', stylesXml],
    ['xl/worksheets/sheet1.xml', sheetXml],
    ['xl/cellimages.xml', cellImagesXml],
    ['xl/_rels/cellimages.xml.rels', cellImagesRels],
    ...IMAGES.map((img) => [`xl/media/${img.file}`, makeSolidPng(img.w, img.h, img.rgb)]),
  ];
  return makeZip(entries);
}

if (import.meta.main) {
  const xlsx = buildWpsDispimgXlsx();
  fs.writeFileSync(OUT_PATH, xlsx);
  console.log(`wrote ${path.relative(process.cwd(), OUT_PATH)} (${xlsx.length} bytes)`);
}
