export const PDFCRAFT = 'pdfcraft';
export const PDFCRAFT_CLI = 'pdfcraft-cli';
export const PDFCRAFT_ENV = {
  HOME: '/root',
  LANG: 'zh_CN.UTF-8',
  PDFCRAFT_FILE_DIALOG: 'builtin',
  PDFCRAFT_SYSTEM_TITLEBAR: '1',
};
export const NO_PDFCRAFT_GPU = /libEGL: no GPU here.*OpenGL ES needs a browser page with WebGL 2 in workers/i;

export const DOC_A_PATH = '/tmp/pdfcraft-a.pdf';
export const DOC_B_PATH = '/tmp/pdfcraft-b.pdf';
export const COMBINED_PATH = '/tmp/pdfcraft-combined.pdf';
export const SPLIT_DIR = '/tmp/pdfcraft-split';
export const EXTRACTED_PATH = '/tmp/pdfcraft-page2.pdf';
export const ANNOTATED_PATH = '/tmp/pdfcraft-annotated.pdf';
export const RENDERED_PNG = '/tmp/pdfcraft-page1.png';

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
