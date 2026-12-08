import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { APPS_DIR, hasApp } from './helpers.ts';
import { cachedRootfsImage } from './image-cache.ts';
import { NO_EGL_GPU } from './display-cases.ts';
import {
  ANNOTATED_PATH,
  CHINESE_NOTE,
  CHINESE_SECOND,
  CHINESE_TITLE,
  COMBINED_PATH,
  DOC_A_PATH,
  DOC_B_PATH,
  EXTRACTED_PATH,
  PDFCRAFT,
  PDFCRAFT_CLI,
  PDFCRAFT_ENV,
  RENDERED_PNG,
  RSA_ID_PATH,
  RSA_SIGNED_PATH,
  SCRIPTED_FORM_PATH,
  SCRIPTED_FORM_SAVED,
  SPLIT_DIR,
  makeChinesePdf,
  makeScriptedFormPdf,
  parsePdfFormDetails,
} from './pdfcraft-cases.ts';

it(
  'pdfcraft-cli inspects, extracts UTF-8 CJK text, renders non-embedded CID Chinese PDF, combines, splits and saves annotations',
  { skip: !hasApp(PDFCRAFT) && !hasApp(PDFCRAFT_CLI) && 'demo/apps has no pdfcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: PDFCRAFT_CLI, appsDir: APPS_DIR, programs: [PDFCRAFT_CLI], fontCache: false }));
      const cli = (...args: string[]) => box.exec(['/usr/bin/pdfcraft-cli', ...args], { env: PDFCRAFT_ENV, timeoutMs: 30000 });

      await box.writeFile(DOC_A_PATH, makeChinesePdf([[CHINESE_TITLE, '第一页正文内容']]));
      await box.writeFile(DOC_B_PATH, makeChinesePdf([[CHINESE_SECOND, '第二份文档正文']]));

      const info = await cli('info', DOC_A_PATH);
      assert.equal(info.exitCode, 0, JSON.stringify(info));
      const parsed = JSON.parse(info.stdout) as { pages?: number };
      assert.equal(parsed.pages, 1, info.stdout);

      // Chinese text extraction round-trip (both via pdfcraft-cli symlink and `pdfcraft text` subcommand routing).
      const textA = await cli('text', DOC_A_PATH);
      assert.equal(textA.exitCode, 0, JSON.stringify(textA));
      assert.ok(textA.stdout.includes(CHINESE_TITLE), textA.stdout);

      const viaMain = await box.exec(['/usr/bin/pdfcraft', 'text', DOC_B_PATH], { env: PDFCRAFT_ENV, timeoutMs: 30000 });
      assert.equal(viaMain.exitCode, 0, JSON.stringify(viaMain));
      assert.ok(viaMain.stdout.includes(CHINESE_SECOND), viaMain.stdout);

      // Render non-embedded Chinese CID PDF headless using the box's Noto Sans SC font layer.
      const rendered = await cli('render', DOC_A_PATH, '--page', '1', '--dpi', '96', '--out', RENDERED_PNG);
      assert.equal(rendered.exitCode, 0, JSON.stringify(rendered));
      const png = await box.readFile(RENDERED_PNG);
      assert.deepEqual(png.slice(0, 8), Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a));
      assert.ok(png.byteLength > 2000, `rendered Chinese page PNG too small (${png.byteLength} B): glyphs may be blank`);

      // Combine two PDFs and verify both pages' Chinese text.
      const combined = await cli('combine', DOC_A_PATH, DOC_B_PATH, '--out', COMBINED_PATH);
      assert.equal(combined.exitCode, 0, JSON.stringify(combined));
      const combinedInfo = await cli('info', COMBINED_PATH);
      assert.equal(combinedInfo.exitCode, 0, JSON.stringify(combinedInfo));
      const combinedParsed = JSON.parse(combinedInfo.stdout) as { pages?: number };
      assert.equal(combinedParsed.pages, 2, combinedInfo.stdout);
      const combinedText = await cli('text', COMBINED_PATH);
      assert.equal(combinedText.exitCode, 0, JSON.stringify(combinedText));
      assert.ok(combinedText.stdout.includes(CHINESE_TITLE) && combinedText.stdout.includes(CHINESE_SECOND), combinedText.stdout);

      // Extract page 2 alone and split every 1 page.
      const extracted = await cli('extract', COMBINED_PATH, '--pages', '2', '--out', EXTRACTED_PATH);
      assert.equal(extracted.exitCode, 0, JSON.stringify(extracted));
      const extractedText = await cli('text', EXTRACTED_PATH);
      assert.equal(extractedText.exitCode, 0, JSON.stringify(extractedText));
      assert.ok(extractedText.stdout.includes(CHINESE_SECOND) && !extractedText.stdout.includes(CHINESE_TITLE), extractedText.stdout);

      const split = await cli('split', COMBINED_PATH, '--every', '1', '--out-dir', SPLIT_DIR);
      assert.equal(split.exitCode, 0, JSON.stringify(split));
      const splitFiles = (await box.readDirectory(SPLIT_DIR)).map((e) => e.name).filter((n) => n.endsWith('.pdf')).sort();
      assert.equal(splitFiles.length, 2, JSON.stringify(splitFiles));
      const part1Text = await cli('text', `${SPLIT_DIR}/${splitFiles[0]}`);
      const part2Text = await cli('text', `${SPLIT_DIR}/${splitFiles[1]}`);
      assert.ok(part1Text.stdout.includes(CHINESE_TITLE), part1Text.stdout);
      assert.ok(part2Text.stdout.includes(CHINESE_SECOND), part2Text.stdout);

      // Automation script: add a Chinese sticky-note annotation, save, and read it back.
      await box.writeFile('/tmp/annot.json', JSON.stringify([
        { tool: 'doc_open', args: { path: DOC_A_PATH } },
        { tool: 'comment_add', args: { doc: 1, page: 1, type: 'note', at: [300, 120], contents: CHINESE_NOTE, author: '审阅人' } },
        { tool: 'doc_save', args: { doc: 1, path: ANNOTATED_PATH } },
      ]));
      const added = await cli('run', '--script', '/tmp/annot.json');
      assert.equal(added.exitCode, 0, JSON.stringify(added));
      await box.writeFile('/tmp/read-annot.json', JSON.stringify([
        { tool: 'doc_open', args: { path: ANNOTATED_PATH } },
        { tool: 'comment_list', args: { doc: 1 } },
      ]));
      const readBack = await cli('run', '--script', '/tmp/read-annot.json');
      assert.equal(readBack.exitCode, 0, JSON.stringify(readBack));
      assert.ok(readBack.stdout.includes(CHINESE_NOTE), readBack.stdout);

      // TCP --control is refused in the box (Unix control socket only).
      const refused = await box.exec(['/usr/bin/pdfcraft', '--control', '18080'], { env: PDFCRAFT_ENV, timeoutMs: 15000 });
      assert.ok(refused.exitCode !== null && refused.exitCode > 0, JSON.stringify(refused));
      assert.match(refused.stdout + refused.stderr, /TCP --control is disabled/i);
    } finally {
      await box.shutdown();
    }
  },
);

it(
  'pdfcraft-cli opens a scripted-calculation form PDF cleanly, skips JS silently, fills static fields and saves a valid PDF',
  { skip: !hasApp(PDFCRAFT) && !hasApp(PDFCRAFT_CLI) && 'demo/apps has no pdfcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: PDFCRAFT_CLI, appsDir: APPS_DIR, programs: [PDFCRAFT_CLI], fontCache: false }));
      const cli = (...args: string[]) => box.exec(['/usr/bin/pdfcraft-cli', ...args], { env: PDFCRAFT_ENV, timeoutMs: 30000 });

      await box.writeFile(SCRIPTED_FORM_PATH, makeScriptedFormPdf());
      await box.writeFile('/tmp/scripted-form-run.json', JSON.stringify([
        { tool: 'doc_open', args: { path: SCRIPTED_FORM_PATH } },
        { tool: 'form_fields', args: { doc: 1 } },
        { tool: 'form_fill', args: { doc: 1, values: { qty: '7', note: 'approved-static', code: 'ABC-42', label: 'Visible-Label' } } },
        { tool: 'form_fields', args: { doc: 1 } },
        { tool: 'doc_save', args: { doc: 1, path: SCRIPTED_FORM_SAVED } },
      ]));
      const run = await cli('run', '--script', '/tmp/scripted-form-run.json', '--report');
      assert.equal(run.exitCode, 0, JSON.stringify(run));
      const report = JSON.parse(run.stdout) as { ok: boolean; steps: { tool: string; status: string; result: unknown[] }[] };
      assert.equal(report.ok, true, run.stdout);
      assert.ok(report.steps.every((s) => s.status === 'ok'), run.stdout);

      const fillRes = report.steps[2].result[0] as { filled?: number; warnings?: unknown[] };
      assert.equal(fillRes.filled, 4, run.stdout);
      assert.equal(fillRes.warnings, undefined, `unexpected form_fill warnings: ${run.stdout}`);

      const afterFields = (report.steps[3].result[0] as { fields: { name: string; value: string; calculate?: { script?: string } }[] }).fields;
      const byName = new Map(afterFields.map((f) => [f.name, f]));
      assert.equal(byName.get('qty')?.value, '7', run.stdout);
      assert.equal(byName.get('price')?.value, '15', run.stdout);
      assert.equal(byName.get('note')?.value, 'approved-static', run.stdout);
      assert.equal(byName.get('code')?.value, 'ABC-42', run.stdout);
      assert.equal(byName.get('label')?.value, 'Visible-Label', run.stdout);
      // Form scripting (boa_engine) is disabled: the calculation script is preserved in metadata and silently skipped.
      assert.ok(byName.get('total')?.calculate?.script?.includes('event.value'), run.stdout);
      assert.equal(byName.get('total')?.value, '30', `calculation JS should not run when boa_engine is disabled: ${run.stdout}`);

      // Saved PDF re-opens cleanly in pdfcraft-cli (no repairs/warnings) and renders to PNG.
      const info = await cli('info', SCRIPTED_FORM_SAVED);
      assert.equal(info.exitCode, 0, JSON.stringify(info));
      const parsed = JSON.parse(info.stdout) as { acroform_fields: number; javascript: boolean; repairs: unknown[]; warnings: unknown[] };
      assert.equal(parsed.acroform_fields, 6, info.stdout);
      assert.equal(parsed.javascript, true, info.stdout);
      assert.deepEqual(parsed.repairs, [], info.stdout);
      assert.deepEqual(parsed.warnings, [], info.stdout);
      const rendered = await cli('render', SCRIPTED_FORM_SAVED, '--page', '1', '--dpi', '96', '--out', '/tmp/scripted-form-saved.png');
      assert.equal(rendered.exitCode, 0, JSON.stringify(rendered));
      assert.ok((await box.readFile('/tmp/scripted-form-saved.png')).byteLength > 2000);

      // Independently parse the saved PDF's ISO 32000 objects and `/AP /N` appearance streams to confirm
      // both `/V` and the drawn appearance contain the entered text (custom Keystroke and Format fields included).
      const { values: independent, appearances } = parsePdfFormDetails(await box.readFile(SCRIPTED_FORM_SAVED));
      assert.equal(independent.get('qty'), '7', JSON.stringify([...independent]));
      assert.equal(independent.get('price'), '15', JSON.stringify([...independent]));
      assert.equal(independent.get('total'), '30', JSON.stringify([...independent]));
      assert.equal(independent.get('note'), 'approved-static', JSON.stringify([...independent]));
      assert.equal(independent.get('code'), 'ABC-42', JSON.stringify([...independent]));
      assert.equal(independent.get('label'), 'Visible-Label', JSON.stringify([...independent]));
      assert.ok(appearances.get('code')?.text.includes('ABC-42'), `code appearance missing entered text: ${JSON.stringify(appearances.get('code'))}`);
      assert.ok(appearances.get('label')?.text.includes('Visible-Label'), `label appearance missing entered text: ${JSON.stringify(appearances.get('label'))}`);
    } finally {
      await box.shutdown();
    }
  },
);

it(
  'pdfcraft-cli generates an RSA 2048-bit digital ID, signs a PDF and verifies the RSA signature in the box',
  { skip: !hasApp(PDFCRAFT) && !hasApp(PDFCRAFT_CLI) && 'demo/apps has no pdfcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: PDFCRAFT_CLI, appsDir: APPS_DIR, programs: [PDFCRAFT_CLI], fontCache: false }));
      const cli = (...args: string[]) => box.exec(['/usr/bin/pdfcraft-cli', ...args], { env: PDFCRAFT_ENV, timeoutMs: 60000 });
      const password = 'h5box-rsa-test-pass';

      await box.writeFile(DOC_A_PATH, makeChinesePdf([[CHINESE_TITLE, 'RSA 2048 签名验证文档']]));
      await box.writeFile('/tmp/rsa-sign-verify.json', JSON.stringify([
        { tool: 'sign_id_create', args: { name: 'H5Box RSA Test', email: 'rsa@h5box.test', key: 'rsa2048', password, path: RSA_ID_PATH } },
        { tool: 'doc_open', args: { path: DOC_A_PATH } },
        { tool: 'sign_document', args: { doc: 1, id: RSA_ID_PATH, password, reason: 'RSA signing check', location: 'h5box', out: RSA_SIGNED_PATH } },
        { tool: 'doc_open', args: { path: RSA_SIGNED_PATH } },
        { tool: 'sign_list', args: { doc: 2 } },
        { tool: 'sign_trust', args: { paths: [RSA_ID_PATH], password } },
        { tool: 'sign_list', args: { doc: 2 } },
      ]));
      const run = await cli('run', '--script', '/tmp/rsa-sign-verify.json', '--report');
      assert.equal(run.exitCode, 0, JSON.stringify(run));
      const report = JSON.parse(run.stdout) as { ok: boolean; steps: { status: string; result: unknown[] }[] };
      assert.equal(report.ok, true, run.stdout);
      assert.ok(report.steps.every((s) => s.status === 'ok'), run.stdout);

      const created = report.steps[0].result[0] as { certificate: { key: string; name: string } };
      assert.equal(created.certificate.key, 'RSA 2048-bit', run.stdout);
      assert.equal(created.certificate.name, 'H5Box RSA Test', run.stdout);

      // Before trusting the self-signed cert, the cryptographic signature is intact ("unknown", modification "none").
      const untrusted = report.steps[4].result[0] as { signed: number; all_valid: boolean; signatures: { status: string; algorithm: string; modification: string; certificate: { key: string } }[] };
      assert.equal(untrusted.signed, 1, run.stdout);
      assert.equal(untrusted.all_valid, false, run.stdout);
      assert.equal(untrusted.signatures[0].status, 'unknown', run.stdout);
      assert.equal(untrusted.signatures[0].modification, 'none', run.stdout);
      assert.equal(untrusted.signatures[0].algorithm, 'RSA 2048-bit with SHA-256', run.stdout);
      assert.equal(untrusted.signatures[0].certificate.key, 'RSA 2048-bit', run.stdout);

      // After trusting the cert from .p12, signature validates cleanly.
      const trusted = report.steps[6].result[0] as { signed: number; all_valid: boolean; signatures: { status: string; modification: string; reason: string; location: string; sub_filter: string }[] };
      assert.equal(trusted.signed, 1, run.stdout);
      assert.equal(trusted.all_valid, true, run.stdout);
      assert.equal(trusted.signatures[0].status, 'valid', run.stdout);
      assert.equal(trusted.signatures[0].modification, 'none', run.stdout);
      assert.equal(trusted.signatures[0].reason, 'RSA signing check', run.stdout);
      assert.equal(trusted.signatures[0].location, 'h5box', run.stdout);
      assert.equal(trusted.signatures[0].sub_filter, 'ETSI.CAdES.detached', run.stdout);

      // Independently verify the embedded PDF CMS RSA-SHA256 signature with Node's crypto (OpenSSL).
      verifyPdfCmsRsaSha256(await box.readFile(RSA_SIGNED_PATH), 'H5Box RSA Test', 2048);
    } finally {
      await box.shutdown();
    }
  },
);

it(
  'pdfcraft reports the missing GPU and exits under Node',
  { skip: !hasApp(PDFCRAFT) && 'demo/apps has no pdfcraft.wasm' },
  async () => {
    const { box } = bootH5Box();
    try {
      await box.mountImage(await cachedRootfsImage({ label: PDFCRAFT, appsDir: APPS_DIR, programs: [PDFCRAFT], fontCache: false }));
      await box.display.enable();
      const result = await box.exec(['/usr/bin/pdfcraft'], { env: PDFCRAFT_ENV, timeoutMs: 30000 });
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

interface DerNode {
  tag: number;
  raw: Buffer;
  value: Buffer;
  end: number;
}

function readDer(buf: Buffer, offset: number): DerNode {
  assert.ok(offset + 2 <= buf.length, `truncated DER at ${offset}`);
  const tag = buf[offset];
  const lb = buf[offset + 1];
  let len = 0;
  let hdr = 2;
  if (lb < 0x80) {
    len = lb;
  } else {
    const n = lb & 0x7f;
    assert.ok(n >= 1 && n <= 4 && offset + 2 + n <= buf.length, `unsupported DER length byte 0x${lb.toString(16)}`);
    for (let i = 0; i < n; i++) len = (len << 8) | buf[offset + 2 + i];
    hdr = 2 + n;
  }
  const end = offset + hdr + len;
  assert.ok(end <= buf.length, `DER element past end (${end} > ${buf.length})`);
  return { tag, raw: buf.subarray(offset, end), value: buf.subarray(offset + hdr, end), end };
}

function derChildren(node: DerNode): DerNode[] {
  const out: DerNode[] = [];
  let pos = 0;
  while (pos < node.value.length) {
    const child = readDer(node.value, pos);
    out.push(child);
    pos = child.end;
  }
  return out;
}

function decodeOid(buf: Buffer): string {
  assert.ok(buf.length >= 1, 'empty OID');
  const arcs = [Math.floor(buf[0] / 40), buf[0] % 40];
  let acc = 0;
  for (let i = 1; i < buf.length; i++) {
    acc = (acc << 7) | (buf[i] & 0x7f);
    if ((buf[i] & 0x80) === 0) {
      arcs.push(acc);
      acc = 0;
    }
  }
  return arcs.join('.');
}

function verifyPdfCmsRsaSha256(pdfBytes: Uint8Array, expectedCN: string, expectedBits: number): void {
  const pdf = Buffer.from(pdfBytes);
  const text = pdf.toString('latin1');
  const brMatch = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(text);
  assert.ok(brMatch, 'signed PDF missing /ByteRange');
  const [a, b, c, d] = brMatch.slice(1).map(Number);
  assert.equal(a, 0, `/ByteRange must start at 0: ${brMatch[0]}`);
  assert.ok(c > a + b && c + d === pdf.length, `/ByteRange must cover entire PDF except /Contents: ${brMatch[0]} (len=${pdf.length})`);

  const gap = pdf.subarray(a + b, c).toString('latin1').trim();
  assert.ok(gap.startsWith('<') && gap.endsWith('>'), 'signed PDF gap must hold hex /Contents');
  const hex = gap.slice(1, -1).replace(/\s+/g, '');
  const cmsBuf = Buffer.from(hex, 'hex');

  const contentInfo = readDer(cmsBuf, 0);
  assert.equal(contentInfo.tag, 0x30, 'ContentInfo must be SEQUENCE');
  const [contentType, contentWrap] = derChildren(contentInfo);
  assert.equal(decodeOid(contentType.value), '1.2.840.113549.1.7.2', 'expected CMS SignedData OID');
  assert.equal(contentWrap.tag, 0xa0, 'SignedData must be [0] EXPLICIT');

  const signedData = readDer(contentWrap.value, 0);
  assert.equal(signedData.tag, 0x30, 'SignedData must be SEQUENCE');
  const sdChildren = derChildren(signedData);
  const certsNode = sdChildren.find((n) => n.tag === 0xa0);
  assert.ok(certsNode, 'SignedData missing certificates [0]');
  const signerInfosNode = sdChildren.at(-1);
  assert.ok(signerInfosNode && signerInfosNode.tag === 0x31, 'SignedData missing SignerInfos SET');

  const certDer = derChildren(certsNode)[0];
  const cert = new crypto.X509Certificate(certDer.raw);
  assert.ok(cert.subject.includes(expectedCN), `unexpected cert subject: ${cert.subject}`);
  assert.equal(cert.publicKey.asymmetricKeyType, 'rsa');
  assert.equal(cert.publicKey.asymmetricKeyDetails?.modulusLength, expectedBits);
  assert.equal(cert.verify(cert.publicKey), true, 'self-signed X.509 certificate signature failed OpenSSL verify');

  const signerInfo = derChildren(signerInfosNode)[0];
  assert.equal(signerInfo.tag, 0x30, 'SignerInfo must be SEQUENCE');
  const siChildren = derChildren(signerInfo);
  const digestAlgOid = decodeOid(derChildren(siChildren[2])[0].value);
  assert.equal(digestAlgOid, '2.16.840.1.101.3.4.2.1', `expected SHA-256 digestAlgorithm, got ${digestAlgOid}`);
  const signedAttrs = siChildren.find((n) => n.tag === 0xa0);
  assert.ok(signedAttrs, 'SignerInfo missing signedAttrs [0]');
  const sigOctets = siChildren.find((n, idx) => idx > 3 && n.tag === 0x04);
  assert.ok(sigOctets, 'SignerInfo missing signature OCTET STRING');

  let cmsDigest: Buffer | null = null;
  for (const attr of derChildren(signedAttrs)) {
    const [oidNode, setNode] = derChildren(attr);
    if (decodeOid(oidNode.value) === '1.2.840.113549.1.9.4') {
      cmsDigest = derChildren(setNode)[0].value;
    }
  }
  assert.ok(cmsDigest, 'signedAttrs missing messageDigest');
  const expectedDigest = crypto.createHash('sha256').update(pdf.subarray(a, a + b)).update(pdf.subarray(c, c + d)).digest();
  assert.deepEqual(cmsDigest, expectedDigest, 'CMS messageDigest does not match PDF /ByteRange SHA-256');

  // RFC 5652 §5.4: verify over signedAttrs re-tagged from IMPLICIT [0] (0xA0) to EXPLICIT SET OF (0x31).
  const signedAttrsSet = Buffer.concat([Buffer.from([0x31]), signedAttrs.raw.subarray(1)]);
  assert.equal(crypto.verify('sha256', signedAttrsSet, cert.publicKey, sigOctets.value), true, 'OpenSSL RSA-SHA256 CMS verify failed');
  const tampered = Buffer.from(signedAttrsSet);
  tampered[tampered.length - 1] ^= 0x01;
  assert.equal(crypto.verify('sha256', tampered, cert.publicKey, sigOctets.value), false, 'tampered signedAttrs must fail verify');
}
