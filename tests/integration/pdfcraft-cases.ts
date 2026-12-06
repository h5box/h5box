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
 * - `qty` ("2"), `price` ("15"), `total` ("30"), and `note` ("draft"),
 * - a custom Acrobat JavaScript calculation (`/AA /C /JS`) on `total` (`qty * price`) listed in `/CO`, and
 * - a document-level `/OpenAction` JavaScript calling `app.alert(...)`.
 * With form scripting (boa_engine) disabled, PdfCraft opens and edits this form cleanly without errors or
 * popups, leaves `total` at "30" (scripts silently skipped), and saves valid PDF appearances for other readers.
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
  ].join('\n');
  const contentBytes = enc.encode(content);
  const calcJs = 'var q = Number(this.getField("qty").value); var p = Number(this.getField("price").value); event.value = String(q * p);';
  const openJs = 'app.alert("Document OpenAction script should not run");';
  const objs = [
    enc.encode(`<< /Type /Catalog /Pages 2 0 R /AcroForm 6 0 R /OpenAction << /Type /Action /S /JavaScript /JS (${openJs}) >> >>`),
    enc.encode('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    enc.encode('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R /Annots [7 0 R 8 0 R 9 0 R 10 0 R] >>'),
    enc.encode('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    enc.encode(`<< /Length ${contentBytes.byteLength} >>\nstream\n${content}\nendstream`),
    enc.encode('<< /Fields [7 0 R 8 0 R 9 0 R 10 0 R] /CO [9 0 R] /NeedAppearances true /DR << /Font << /Helv 4 0 R >> >> /DA (/Helv 12 Tf 0 g) >>'),
    enc.encode('<< /Type /Annot /Subtype /Widget /FT /Tx /T (qty) /V (2) /Rect [160 708 280 730] /P 3 0 R /DA (/Helv 12 Tf 0 g) >>'),
    enc.encode('<< /Type /Annot /Subtype /Widget /FT /Tx /T (price) /V (15) /Rect [160 668 280 690] /P 3 0 R /DA (/Helv 12 Tf 0 g) >>'),
    enc.encode(`<< /Type /Annot /Subtype /Widget /FT /Tx /T (total) /V (30) /Rect [160 628 280 650] /P 3 0 R /DA (/Helv 12 Tf 0 g) /AA << /C << /Type /Action /S /JavaScript /JS (${calcJs}) >> >> >>`),
    enc.encode('<< /Type /Annot /Subtype /Widget /FT /Tx /T (note) /V (draft) /Rect [160 588 380 610] /P 3 0 R /DA (/Helv 12 Tf 0 g) >>'),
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

/**
 * Independently verify basic ISO 32000 PDF framing (`%PDF-1.`, `startxref`, `%%EOF`) and extract `/T` -> `/V`
 * AcroForm field values from both plain objects and FlateDecode object streams without invoking PdfCraft.
 */
export function parsePdfFormFields(bytes: Uint8Array): Map<string, string> {
  const raw = Buffer.from(bytes);
  const latin1 = raw.toString('latin1');
  if (!/^%PDF-1\.\d/.test(latin1)) throw new Error(`missing PDF header: ${JSON.stringify(latin1.slice(0, 16))}`);
  if (!/startxref\s+\d+\s+%%EOF/.test(latin1.slice(-64))) throw new Error(`missing PDF trailer: ${JSON.stringify(latin1.slice(-64))}`);

  const texts = [latin1];
  const streamRe = /stream\r?\n/g;
  for (let m = streamRe.exec(latin1); m; m = streamRe.exec(latin1)) {
    const start = m.index + m[0].length;
    const end = latin1.indexOf('endstream', start);
    if (end < 0) break;
    let sliceEnd = end;
    while (sliceEnd > start && (raw[sliceEnd - 1] === 0x0a || raw[sliceEnd - 1] === 0x0d)) sliceEnd--;
    try {
      texts.push(inflateSync(raw.subarray(start, sliceEnd)).toString('latin1'));
    } catch {
      // Non-Flate or encrypted stream; ignore.
    }
    streamRe.lastIndex = end + 9;
  }

  const decodePdfStr = (tok: string): string => {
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
  };

  const fields = new Map<string, string>();
  for (const text of texts) {
    // Balanced `<< ... >>` dictionary scan (handles nested `/AA << /C << ... >> >>` dicts).
    const stack: number[] = [];
    for (let i = 0; i + 1 < text.length; i++) {
      if (text[i] === '<' && text[i + 1] === '<') {
        stack.push(i);
        i++;
      } else if (text[i] === '>' && text[i + 1] === '>' && stack.length > 0) {
        const start = stack.pop()!;
        const dict = text.slice(start, i + 2);
        const nameMatch = dict.match(/\/T\s*(\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]*>)/);
        const valMatch = dict.match(/\/V\s*(\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]*>)/);
        if (nameMatch && valMatch) {
          fields.set(decodePdfStr(nameMatch[1]), decodePdfStr(valMatch[1]));
        }
        i++;
      }
    }
  }
  return fields;
}
