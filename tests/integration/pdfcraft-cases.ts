import { inflateSync } from 'node:zlib';

export const PDFCRAFT = 'pdfcraft';
export const PDFCRAFT_CLI = 'pdfcraft-cli';
export const PDFCRAFT_ENV = {
  HOME: '/root',
  LANG: 'zh_CN.UTF-8',
  PDFCRAFT_FILE_DIALOG: 'builtin',
};
export const NO_PDFCRAFT_GPU = /libEGL: no GPU here.*OpenGL ES needs a browser page with WebGL 2 in workers/i;

export const DOC_A_PATH = '/tmp/pdfcraft-a.pdf';
export const DOC_B_PATH = '/tmp/pdfcraft-b.pdf';
export const COMBINED_PATH = '/tmp/pdfcraft-combined.pdf';
export const SPLIT_DIR = '/tmp/pdfcraft-split';
export const EXTRACTED_PATH = '/tmp/pdfcraft-page2.pdf';
export const ANNOTATED_PATH = '/tmp/pdfcraft-annotated.pdf';
export const RENDERED_PNG = '/tmp/pdfcraft-page1.png';
export const SCRIPTED_FORM_PATH = '/tmp/pdfcraft-scripted-form.pdf';
export const SCRIPTED_FORM_SAVED = '/tmp/pdfcraft-scripted-form-saved.pdf';
export const RSA_ID_PATH = '/tmp/pdfcraft-rsa-id.p12';
export const RSA_SIGNED_PATH = '/tmp/pdfcraft-rsa-signed.pdf';

export const CHINESE_TITLE = '简体中文文档测试';
export const CHINESE_SECOND = '第二份中文页面';
export const CHINESE_NOTE = '批注内容已保存';

/** Encode a JS string as PDF UTF-16BE hex string (`<...>`), for `/Encoding /UniGB-UTF16-H` CID text. */
function utf16beHex(s: string): string {
  let hex = '';
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  return `<${hex}>`;
}

/**
 * Build a minimal ISO 32000 PDF with non-embedded Adobe-GB1 CID font (`STSong-Light` + `UniGB-UTF16-H`).
 * Each entry in `pages` is a list of text lines rendered on that page; non-embedded CJK glyphs resolve
 * through the box's `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf`.
 */
export function makeChinesePdf(pages: string[][]): Uint8Array {
  const enc = new TextEncoder();
  const objs: Uint8Array[] = [
    new Uint8Array(), // 1: Catalog
    new Uint8Array(), // 2: Pages
    enc.encode('<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UTF16-H /DescendantFonts [4 0 R] >>'),
    enc.encode('<< /Type /Font /Subtype /CIDFontType2 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 5 0 R /DW 1000 >>'),
    enc.encode('<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-250 -250 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 800 /StemV 80 >>'),
  ];
  const pageRefs: string[] = [];
  for (const lines of pages) {
    const cmds = ['0.1 0.1 0.1 rg'];
    lines.forEach((line, idx) => {
      const size = idx === 0 ? 18 : 13;
      const y = 760 - idx * 32;
      cmds.push(`BT /F1 ${size} Tf 1 0 0 1 60 ${y} Tm ${utf16beHex(line)} Tj ET`);
    });
    const stream = enc.encode(cmds.join('\n'));
    const contentNum = objs.length + 1;
    objs.push(enc.encode(`<< /Length ${stream.byteLength} >>\nstream\n${cmds.join('\n')}\nendstream`));
    const pageNum = objs.length + 1;
    pageRefs.push(`${pageNum} 0 R`);
    objs.push(enc.encode(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>`));
  }
  objs[0] = enc.encode('<< /Type /Catalog /Pages 2 0 R >>');
  objs[1] = enc.encode(`<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pageRefs.length} >>`);

  const chunks: Uint8Array[] = [Uint8Array.of(0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a)];
  let pos = chunks[0].byteLength;
  const offsets: number[] = [];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(pos);
    const head = enc.encode(`${i + 1} 0 obj\n`);
    const tail = enc.encode('\nendobj\n');
    chunks.push(head, objs[i], tail);
    pos += head.byteLength + objs[i].byteLength + tail.byteLength;
  }
  const xrefPos = pos;
  const xrefLines = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`];
  for (const off of offsets) xrefLines.push(`${String(off).padStart(10, '0')} 00000 n \n`);
  xrefLines.push(`trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  chunks.push(enc.encode(xrefLines.join('')));

  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * Build an ISO 32000 PDF with an interactive AcroForm containing:
 * - `qty` ("2"), `price` ("15"), `total` ("30"), `note` ("draft"), `code` ("INIT"), and `label` ("init"),
 * - a custom Acrobat JavaScript calculation (`/AA /C /JS`) on `total` (`qty * price`) listed in `/CO`,
 * - a custom Keystroke script (`/AA /K /JS`) on `code`,
 * - a custom Format script (`/AA /F /JS`) on `label`, and
 * - a document-level `/OpenAction` JavaScript calling `app.alert(...)`.
 * With form scripting (boa_engine) disabled, PdfCraft opens and edits every field cleanly without errors or
 * popups, leaves `total` at "30" (scripts silently skipped), accepts values on `code`, and writes both `/V`
 * and visible `/AP /N` appearances containing the entered text on `code` and `label`.
 */
export function makeScriptedFormPdf(): Uint8Array {
  const enc = new TextEncoder();
  const content = [
    '0.1 0.1 0.1 rg',
    'BT /F1 16 Tf 1 0 0 1 60 760 Tm (Order Form - Scripted Calculation) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 60 715 Tm (Quantity:) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 60 675 Tm (Unit Price:) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 60 635 Tm (Total:) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 60 595 Tm (Note:) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 60 555 Tm (Code:) Tj ET',
    'BT /F1 12 Tf 1 0 0 1 60 515 Tm (Label:) Tj ET',
  ].join('\n');
  const contentBytes = enc.encode(content);
  const calcJs = 'var q = Number(this.getField("qty").value); var p = Number(this.getField("price").value); event.value = String(q * p);';
  const keystrokeJs = '/* custom keystroke */ if (event.willCommit && !event.value) { event.rc = false; }';
  const formatJs = '/* custom format */ event.value = "[" + event.value + "]";';
  const openJs = 'app.alert("Document OpenAction script should not run");';
  const objs = [
    enc.encode(`<< /Type /Catalog /Pages 2 0 R /AcroForm 6 0 R /OpenAction << /Type /Action /S /JavaScript /JS (${openJs}) >> >>`),
    enc.encode('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    enc.encode('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R /Annots [7 0 R 8 0 R 9 0 R 10 0 R 11 0 R 12 0 R] >>'),
    enc.encode('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    enc.encode(`<< /Length ${contentBytes.byteLength} >>\nstream\n${content}\nendstream`),
    enc.encode('<< /Fields [7 0 R 8 0 R 9 0 R 10 0 R 11 0 R 12 0 R] /CO [9 0 R] /NeedAppearances true /DR << /Font << /Helv 4 0 R >> >> /DA (/Helv 12 Tf 0 g) >>'),
    enc.encode('<< /Type /Annot /Subtype /Widget /FT /Tx /T (qty) /V (2) /Rect [160 708 280 730] /P 3 0 R /DA (/Helv 12 Tf 0 g) >>'),
    enc.encode('<< /Type /Annot /Subtype /Widget /FT /Tx /T (price) /V (15) /Rect [160 668 280 690] /P 3 0 R /DA (/Helv 12 Tf 0 g) >>'),
    enc.encode(`<< /Type /Annot /Subtype /Widget /FT /Tx /T (total) /V (30) /Rect [160 628 280 650] /P 3 0 R /DA (/Helv 12 Tf 0 g) /AA << /C << /Type /Action /S /JavaScript /JS (${calcJs}) >> >> >>`),
    enc.encode('<< /Type /Annot /Subtype /Widget /FT /Tx /T (note) /V (draft) /Rect [160 588 380 610] /P 3 0 R /DA (/Helv 12 Tf 0 g) >>'),
    enc.encode(`<< /Type /Annot /Subtype /Widget /FT /Tx /T (code) /V (INIT) /Rect [160 548 340 570] /P 3 0 R /DA (/Helv 12 Tf 0 g) /AA << /K << /Type /Action /S /JavaScript /JS (${keystrokeJs}) >> >> >>`),
    enc.encode(`<< /Type /Annot /Subtype /Widget /FT /Tx /T (label) /V (init) /Rect [160 508 340 530] /P 3 0 R /DA (/Helv 12 Tf 0 g) /AA << /F << /Type /Action /S /JavaScript /JS (${formatJs}) >> >> >>`),
  ];
  const chunks: Uint8Array[] = [Uint8Array.of(0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a)];
  let pos = chunks[0].byteLength;
  const offsets: number[] = [];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(pos);
    const head = enc.encode(`${i + 1} 0 obj\n`);
    const tail = enc.encode('\nendobj\n');
    chunks.push(head, objs[i], tail);
    pos += head.byteLength + objs[i].byteLength + tail.byteLength;
  }
  const xrefPos = pos;
  const xrefLines = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`];
  for (const off of offsets) xrefLines.push(`${String(off).padStart(10, '0')} 00000 n \n`);
  xrefLines.push(`trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  chunks.push(enc.encode(xrefLines.join('')));

  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

function decodePdfStr(tok: string): string {
  if (tok.startsWith('(') && tok.endsWith(')')) {
    return tok.slice(1, -1).replace(/\\([()\\])/g, '$1');
  }
  const hex = tok.slice(1, -1).replace(/\s+/g, '');
  const buf = Buffer.from(hex, 'hex');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let s = '';
    for (let i = 2; i + 1 < buf.length; i += 2) s += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
    return s;
  }
  return buf.toString('latin1');
}

/** Extract drawn text from a PDF appearance stream (`(...) Tj`, `<...> Tj`, `[...] TJ`). */
function extractPdfStreamText(stream: string): string {
  const parts: string[] = [];
  const tjRe = /(\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]*>)\s*(?:Tj|'|")|\[((?:[^\]\\]|\\.)*)\]\s*TJ/g;
  for (let m = tjRe.exec(stream); m; m = tjRe.exec(stream)) {
    if (m[1]) {
      parts.push(decodePdfStr(m[1]));
    } else if (m[2]) {
      const itemRe = /\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]*>/g;
      for (let im = itemRe.exec(m[2]); im; im = itemRe.exec(m[2])) {
        parts.push(decodePdfStr(im[0]));
      }
    }
  }
  return parts.join('');
}

/**
 * Independently verify basic ISO 32000 PDF framing (`%PDF-1.`, `startxref`, `%%EOF`) and extract each
 * AcroForm field's latest `/V` value and `/AP /N` normal appearance stream text (handling incremental
 * revisions, FlateDecode streams, and `/Type /ObjStm` object streams) without invoking PdfCraft.
 */
export function parsePdfFormDetails(bytes: Uint8Array): {
  values: Map<string, string>;
  appearances: Map<string, { raw: string; text: string }>;
} {
  const raw = Buffer.from(bytes);
  const latin1 = raw.toString('latin1');
  if (!/^%PDF-1\.\d/.test(latin1)) throw new Error(`missing PDF header: ${JSON.stringify(latin1.slice(0, 16))}`);
  if (!/startxref\s+\d+\s+%%EOF/.test(latin1.slice(-64))) throw new Error(`missing PDF trailer: ${JSON.stringify(latin1.slice(-64))}`);

  const objects = new Map<number, string>();
  const streams = new Map<number, string>();
  const objRe = /(\d+)\s+0\s+obj\b/g;
  for (let m = objRe.exec(latin1); m; m = objRe.exec(latin1)) {
    const num = Number(m[1]);
    const bodyStart = m.index + m[0].length;
    const endObj = latin1.indexOf('endobj', bodyStart);
    if (endObj < 0) break;
    const body = latin1.slice(bodyStart, endObj);
    const streamMatch = /stream\r?\n/.exec(body);
    if (streamMatch) {
      const dictPart = body.slice(0, streamMatch.index);
      const streamStart = bodyStart + streamMatch.index + streamMatch[0].length;
      const streamEnd = latin1.indexOf('endstream', streamStart);
      objects.set(num, dictPart);
      if (streamEnd >= 0 && streamEnd < endObj) {
        let sliceEnd = streamEnd;
        while (sliceEnd > streamStart && (raw[sliceEnd - 1] === 0x0a || raw[sliceEnd - 1] === 0x0d)) sliceEnd--;
        let decoded = raw.subarray(streamStart, sliceEnd).toString('latin1');
        if (/\/FlateDecode\b/.test(dictPart)) {
          try {
            decoded = inflateSync(raw.subarray(streamStart, sliceEnd)).toString('latin1');
          } catch {
            // Leave raw if decompression fails.
          }
        }
        streams.set(num, decoded);
        if (/\/Type\s*\/ObjStm\b/.test(dictPart)) {
          const nMatch = dictPart.match(/\/N\s+(\d+)/);
          const firstMatch = dictPart.match(/\/First\s+(\d+)/);
          if (nMatch && firstMatch) {
            const count = Number(nMatch[1]);
            const first = Number(firstMatch[1]);
            const headerNums = decoded.slice(0, first).trim().split(/\s+/).map(Number);
            for (let k = 0; k < count && k * 2 + 1 < headerNums.length; k++) {
              const subNum = headerNums[k * 2];
              const subOff = first + headerNums[k * 2 + 1];
              const nextOff = k + 1 < count && (k + 1) * 2 + 1 < headerNums.length ? first + headerNums[(k + 1) * 2 + 1] : decoded.length;
              objects.set(subNum, decoded.slice(subOff, nextOff));
            }
          }
        }
      }
    } else {
      objects.set(num, body);
    }
    objRe.lastIndex = endObj + 6;
  }

  const values = new Map<string, string>();
  const appearances = new Map<string, { raw: string; text: string }>();
  for (const dict of objects.values()) {
    const nameMatch = dict.match(/\/T\s*(\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]*>)/);
    if (!nameMatch) continue;
    const name = decodePdfStr(nameMatch[1]);
    const valMatch = dict.match(/\/V\s*(\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]*>)/);
    if (valMatch) values.set(name, decodePdfStr(valMatch[1]));

    let apText: string | undefined;
    const apDirect = dict.match(/\/AP\s*<<([^]*?)>>/);
    if (apDirect) {
      apText = apDirect[1];
    } else {
      const apRef = dict.match(/\/AP\s+(\d+)\s+0\s+R\b/);
      if (apRef) apText = objects.get(Number(apRef[1]));
    }
    if (apText) {
      const nRef = apText.match(/\/N\s+(\d+)\s+0\s+R\b/);
      if (nRef) {
        const s = streams.get(Number(nRef[1]));
        if (s !== undefined) appearances.set(name, { raw: s, text: extractPdfStreamText(s) });
      }
    }
  }
  return { values, appearances };
}

/**
 * Independently verify basic ISO 32000 PDF framing (`%PDF-1.`, `startxref`, `%%EOF`) and extract `/T` -> `/V`
 * AcroForm field values from both plain objects and FlateDecode object streams without invoking PdfCraft.
 */
export function parsePdfFormFields(bytes: Uint8Array): Map<string, string> {
  return parsePdfFormDetails(bytes).values;
}
