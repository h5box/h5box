// internalBinding('icu') (node_i18n.cc) without ICU: what lib/ asks of it
// when config.hasIntl is true. Decoders are the host's TextDecoder (every
// WHATWG encoding, fatal included: TextDecoder('utf-16le', { fatal: true }) is
// what jsdom needs); transcode converts between the encodings Node's does;
// getStringWidth goes by the Unicode properties JavaScript's regular
// expressions know, East Asian width by the ranges lib/ uses without ICU.

import type { AnyObject, Binding, Runtime } from '../runtime.ts';

// lib/internal/encoding.js's flags.
const FLUSH = 0x1;
const FATAL = 0x2;
const IGNORE_BOM = 0x4;

// The ICU error codes transcode reports (UErrorCode).
const U_ILLEGAL_ARGUMENT_ERROR = 1;
const ERROR_NAMES: Record<number, string> = { 0: 'U_ZERO_ERROR', 1: 'U_ILLEGAL_ARGUMENT_ERROR', 10: 'U_INVALID_CHAR_FOUND' };

/** Whether ICU's East Asian width is Wide or Fullwidth, by the ranges of lib/internal/util/inspect.js. */
function isFullWidth(code: number): boolean {
  return code >= 0x1100 && (
    code <= 0x115f || code === 0x2329 || code === 0x232a ||
    (code >= 0x2e80 && code <= 0x3247 && code !== 0x303f) || (code >= 0x3250 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0xa4c6) || (code >= 0xa960 && code <= 0xa97c) || (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe10 && code <= 0xfe19) || (code >= 0xfe30 && code <= 0xfe6b) ||
    (code >= 0xff01 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1b000 && code <= 0x1b001) ||
    (code >= 0x1f200 && code <= 0x1f251) || (code >= 0x1f300 && code <= 0x1f64f) || (code >= 0x20000 && code <= 0x3fffd)
  );
}

// As node_i18n.cc's GetColumnWidth: control, format and combining characters take no column.
const ZERO_WIDTH = /^[\p{Cc}\p{Cf}\p{Me}\p{Mn}]$/u;
const EMOJI_MODIFIER = /^\p{Emoji_Modifier}$/u;
const EMOJI_PRESENTATION = /^\p{Emoji_Presentation}$/u;

/** The columns a code point takes on a terminal. */
function columns(char: string, expandEmojiSequence: boolean): number {
  const code = char.codePointAt(0)!;
  if (code !== 0xad && ZERO_WIDTH.test(char)) return 0;
  // Hangul Jamo medial vowels and trailing consonants combine with the leading Jamo.
  if ((code >= 0x1160 && code <= 0x11ff) || (code >= 0xd7b0 && code <= 0xd7ff)) return 0;
  if (!expandEmojiSequence && EMOJI_MODIFIER.test(char)) return 0;
  return isFullWidth(code) || EMOJI_PRESENTATION.test(char) ? 2 : 1;
}

/** Node's names for the encodings transcode() knows. */
function transcodeEncoding(name: string): 'ascii' | 'latin1' | 'utf16le' | 'utf8' | null {
  switch (name) {
    case 'ascii':
      return 'ascii';
    case 'latin1':
    case 'binary':
      return 'latin1';
    case 'ucs2':
    case 'ucs-2':
    case 'utf16le':
    case 'utf-16le':
      return 'utf16le';
    case 'utf8':
    case 'utf-8':
      return 'utf8';
    default:
      return null;
  }
}

/** Bytes as a plain Uint8Array: the host's TextDecoder takes no view of shared memory. */
function plainBytes(input: ArrayBuffer | ArrayBufferView): Uint8Array {
  const buf = ArrayBuffer.isView(input) ? input.buffer : input;
  if ((buf as { detached?: boolean }).detached) return new Uint8Array(0);
  const view = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
  return view.buffer instanceof ArrayBuffer ? view : view.slice();
}

export function createIcuBinding(rt: Runtime): Binding {
  const { TextDecoder } = rt.host;
  const errors = (): AnyObject => rt.require('internal/errors').codes;
  return {
    getConverter(encoding: string, flags: number): TextDecoder | undefined {
      try {
        return new TextDecoder(encoding, { fatal: (flags & FATAL) !== 0, ignoreBOM: (flags & IGNORE_BOM) !== 0 });
      } catch {
        return undefined;
      }
    },
    hasConverter(encoding: string): boolean {
      try {
        new TextDecoder(encoding);
        return true;
      } catch {
        return false;
      }
    },
    decode(converter: TextDecoder, input: ArrayBuffer | ArrayBufferView, flags: number, encoding: string): string {
      try {
        return converter.decode(plainBytes(input), { stream: (flags & FLUSH) === 0 });
      } catch {
        throw new (errors().ERR_ENCODING_INVALID_ENCODED_DATA)(encoding, undefined);
      }
    },
    icuErrName(code: number): string {
      return ERROR_NAMES[code] ?? `U_ERROR_${code}`;
    },
    /** Converts `source` from one encoding to another, as ICU's ucnv_convert with substitution: '?' where the target cannot. */
    transcode(source: Uint8Array, fromName: string, toName: string): Uint8Array | number {
      const from = transcodeEncoding(fromName);
      const to = transcodeEncoding(toName);
      if (!from || !to) return U_ILLEGAL_ARGUMENT_ERROR;
      const { Buffer } = rt.require('buffer');
      let text: string;
      if (from === 'ascii') text = Array.from(source, (b) => (b < 0x80 ? String.fromCharCode(b) : '\uFFFD')).join('');
      else text = Buffer.from(source.buffer, source.byteOffset, source.byteLength).toString(from);
      if (to === 'ascii' || to === 'latin1') {
        const max = to === 'ascii' ? 0x7f : 0xff;
        text = Array.from(text, (c) => (c.codePointAt(0)! > max ? '?' : c)).join('');
      }
      return Buffer.from(text, to);
    },
    getStringWidth(str: string, _ambiguousAsFullWidth = false, expandEmojiSequence = true): number {
      let width = 0;
      for (const char of str) width += columns(char, expandEmojiSequence);
      return width;
    },
  };
}
