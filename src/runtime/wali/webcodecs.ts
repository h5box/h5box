// WALI adapter for /dev/webcodecs: the ioctls and structures of
// userland/include/h5box-webcodecs.h, as the kernel's ABI-neutral commands
// (shared/webcodecs.ts, kernel/webcodecs.ts). Pixel and sample formats,
// kinds and colours are numbers in C and names in the kernel.

import { utf8Decode, utf8Encode, type KValue } from '../../shared/codec.ts';
import { E } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import { WC, WC_KINDS } from '../../shared/webcodecs.ts';
import type { Mem } from '../mem.ts';

const ioc = (dir: number, nr: number, size: number): number => ((dir << 30) | (size << 16) | (0x57 << 8) | nr) >>> 0;

// struct wc_config
const CFG_KIND = 0;
const CFG_FLAGS = 4;
const CFG_TEXT = 8;
const CFG_DESC = 16;
const CFG_TEXT_LEN = 24;
const CFG_DESC_LEN = 28;
const SIZEOF_CONFIG = 32;
// struct wc_buffer
const B_TIMESTAMP = 0;
const B_DURATION = 8;
const B_TIMEOUT = 16;
const B_TYPE = 20;
const B_FLAGS = 24;
const B_FORMAT = 28;
const B_SIZE = 32;
const B_WIDTH = 36;
const B_HEIGHT = 40;
const B_CODED_WIDTH = 44;
const B_CODED_HEIGHT = 48;
const B_VISIBLE_X = 52;
const B_VISIBLE_Y = 56;
const B_DISPLAY_WIDTH = 60;
const B_DISPLAY_HEIGHT = 64;
const B_SAMPLE_RATE = 68;
const B_CHANNELS = 72;
const B_FRAMES = 76;
const B_QUANTIZER = 80;
const B_COLOR = 84; // primaries, transfer, matrix, range: one byte each
const B_NPLANES = 88;
const B_PLANES = 96;
const SIZEOF_PLANE = 16;
const MAX_PLANES = 8;
const SIZEOF_BUFFER = B_PLANES + MAX_PLANES * SIZEOF_PLANE;
// struct wc_status
const S_KIND = 0;
const S_STATE = 4;
const S_IN_QUEUE = 8;
const S_OUT_QUEUE = 12;
const S_DESC = 16;
const S_DESC_SIZE = 24;
const S_CODEC = 32;
const S_ERROR = 96;
const SIZEOF_STATUS = 288;

const IOC_CONFIGURE = ioc(1, 1, SIZEOF_CONFIG);
const IOC_SEND = ioc(1, 2, SIZEOF_BUFFER);
const IOC_RECV = ioc(3, 3, SIZEOF_BUFFER);
const IOC_FLUSH = ioc(0, 4, 0);
const IOC_RESET = ioc(0, 5, 0);
const IOC_STATUS = ioc(3, 6, SIZEOF_STATUS);

const WC_CONFIG_QUERY = 1;
const WC_KEY = 1;
const WC_NEW_CONFIG = 2;
const TYPES: Record<string, number> = { packet: 1, video: 2, audio: 3, eos: 4 };
const STATES: Record<string, number> = { new: 0, configured: 1, draining: 2, error: 3, configuring: 4 };

/** WC_FMT_* by number. */
const FORMATS: Record<number, string> = {};
[
  'I420', 'I420P10', 'I420P12', 'I420A', 'I420AP10', 'I420AP12', 'I422', 'I422P10', 'I422P12', 'I422A', 'I422AP10',
  'I422AP12', 'I444', 'I444P10', 'I444P12', 'I444A', 'I444AP10', 'I444AP12', 'NV12', 'RGBA', 'RGBX', 'BGRA', 'BGRX',
].forEach((name, i) => (FORMATS[i + 1] = name));
['u8', 's16', 's32', 'f32', 'u8-planar', 's16-planar', 's32-planar', 'f32-planar'].forEach((name, i) => (FORMATS[32 + i] = name));
const FORMAT_NUMBERS: Record<string, number> = {};
for (const [n, name] of Object.entries(FORMATS)) FORMAT_NUMBERS[name] = Number(n);

// Colour: WebCodecs names and their ITU-T H.273 code points (2 is "unspecified").
const PRIMARIES: Record<string, number> = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 };
const TRANSFER: Record<string, number> = { bt709: 1, smpte170m: 6, linear: 8, 'iec61966-2-1': 13, pq: 16, hlg: 18 };
const MATRIX: Record<string, number> = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, 'bt2020-ncl': 9 };
const nameOf = (table: Record<string, number>, code: number): string | undefined =>
  Object.keys(table).find((k) => table[k] === code);

export function createWebCodecsIoctl(mem: Mem, call: (nr: number, ...args: KValue[]) => KValue): (fd: number, req: number, argp: number) => number | null {
  const ioctl = (fd: number, cmd: number, arg: KValue): KValue => call(K.ioctl, fd, cmd, arg);

  const planes = (p: number): KValue[] => {
    const n = Math.min(mem.u32(p + B_NPLANES), MAX_PLANES);
    const out: KValue[] = [];
    for (let i = 0; i < n; i++) {
      const q = p + B_PLANES + i * SIZEOF_PLANE;
      out.push({ addr: mem.i64n(q), stride: mem.u32(q + 8), size: mem.u32(q + 12) });
    }
    return out;
  };

  const colorIn = (p: number): KValue => {
    const [pri, trc, mat, range] = mem.bytes(p + B_COLOR, 4);
    if (pri === 0 && trc === 0 && mat === 0 && range === 0) return null;
    const cs: Record<string, KValue> = {};
    if (nameOf(PRIMARIES, pri)) cs.primaries = nameOf(PRIMARIES, pri);
    if (nameOf(TRANSFER, trc)) cs.transfer = nameOf(TRANSFER, trc);
    if (nameOf(MATRIX, mat)) cs.matrix = nameOf(MATRIX, mat);
    if (range) cs.fullRange = range === 2;
    return cs;
  };

  const colorOut = (p: number, cs: KValue): void => {
    const c = (cs ?? {}) as Record<string, KValue>;
    const code = (table: Record<string, number>, v: KValue): number => (typeof v === 'string' && v in table ? table[v] : 2);
    mem.setU8(p + B_COLOR, code(PRIMARIES, c.primaries));
    mem.setU8(p + B_COLOR + 1, code(TRANSFER, c.transfer));
    mem.setU8(p + B_COLOR + 2, code(MATRIX, c.matrix));
    mem.setU8(p + B_COLOR + 3, c.fullRange === true ? 2 : c.fullRange === false ? 1 : 0);
  };

  const u = (v: KValue): number => (typeof v === 'number' ? v >>> 0 : 0);

  const configure = (fd: number, p: number): number => {
    const kind = WC_KINDS[mem.u32(p + CFG_KIND) - 1];
    if (!kind) return -E.INVAL;
    const text = mem.bytes(mem.i64n(p + CFG_TEXT), mem.u32(p + CFG_TEXT_LEN));
    const descLen = mem.u32(p + CFG_DESC_LEN);
    return ioctl(fd, WC.CONFIGURE, {
      kind,
      config: utf8Decode(text),
      description: descLen ? mem.bytes(mem.i64n(p + CFG_DESC), descLen) : null,
      query: (mem.u32(p + CFG_FLAGS) & WC_CONFIG_QUERY) !== 0,
    }) as number;
  };

  const send = (fd: number, p: number): number =>
    ioctl(fd, WC.SEND, {
      timeout: mem.i32at(p + B_TIMEOUT),
      timestamp: mem.i64n(p + B_TIMESTAMP),
      duration: mem.i64n(p + B_DURATION),
      key: (mem.u32(p + B_FLAGS) & WC_KEY) !== 0,
      format: FORMATS[mem.u32(p + B_FORMAT)] ?? '',
      width: mem.u32(p + B_WIDTH),
      height: mem.u32(p + B_HEIGHT),
      codedWidth: mem.u32(p + B_CODED_WIDTH),
      codedHeight: mem.u32(p + B_CODED_HEIGHT),
      displayWidth: mem.u32(p + B_DISPLAY_WIDTH),
      displayHeight: mem.u32(p + B_DISPLAY_HEIGHT),
      sampleRate: mem.u32(p + B_SAMPLE_RATE),
      channels: mem.u32(p + B_CHANNELS),
      frames: mem.u32(p + B_FRAMES),
      quantizer: mem.i32at(p + B_QUANTIZER),
      colorSpace: colorIn(p),
      planes: planes(p),
    }) as number;

  const recv = (fd: number, p: number): number => {
    const given = planes(p);
    const r = ioctl(fd, WC.RECV, {
      timeout: mem.i32at(p + B_TIMEOUT),
      format: FORMATS[mem.u32(p + B_FORMAT)] ?? null,
      planes: given,
    });
    if (typeof r === 'number') return r;
    const o = r as Record<string, KValue>;
    const requested = mem.u32(p + B_FORMAT);
    mem.setI64(p + B_TIMESTAMP, Number(o.timestamp ?? 0));
    mem.setI64(p + B_DURATION, Number(o.duration ?? 0));
    mem.setU32(p + B_TYPE, TYPES[String(o.type)] ?? 0);
    mem.setU32(p + B_FLAGS, (o.key ? WC_KEY : 0) | (o.config ? WC_NEW_CONFIG : 0));
    mem.setU32(p + B_FORMAT, requested || (FORMAT_NUMBERS[String(o.format)] ?? 0));
    mem.setU32(p + B_SIZE, u(o.size));
    mem.setU32(p + B_WIDTH, u(o.width));
    mem.setU32(p + B_HEIGHT, u(o.height));
    mem.setU32(p + B_CODED_WIDTH, u(o.codedWidth));
    mem.setU32(p + B_CODED_HEIGHT, u(o.codedHeight));
    mem.setU32(p + B_VISIBLE_X, u(o.x));
    mem.setU32(p + B_VISIBLE_Y, u(o.y));
    mem.setU32(p + B_DISPLAY_WIDTH, u(o.displayWidth));
    mem.setU32(p + B_DISPLAY_HEIGHT, u(o.displayHeight));
    mem.setU32(p + B_SAMPLE_RATE, u(o.sampleRate));
    mem.setU32(p + B_CHANNELS, u(o.channels));
    mem.setU32(p + B_FRAMES, u(o.frames));
    colorOut(p, o.colorSpace);
    return given.length > 0 && !o.copied && o.type !== 'eos' ? -E.NOSPC : 0;
  };

  const status = (fd: number, p: number): number => {
    const r = ioctl(fd, WC.STATUS, null);
    if (typeof r === 'number') return r;
    const o = r as Record<string, KValue>;
    mem.setU32(p + S_KIND, WC_KINDS.indexOf(o.kind as never) + 1);
    mem.setU32(p + S_STATE, STATES[String(o.state)] ?? 0);
    mem.setU32(p + S_IN_QUEUE, u(o.inQueue));
    mem.setU32(p + S_OUT_QUEUE, u(o.outQueue));
    const desc = o.description instanceof Uint8Array ? o.description : null;
    const room = mem.u32(p + S_DESC_SIZE);
    const at = mem.i64n(p + S_DESC);
    if (desc && at && room >= desc.byteLength) mem.u8.set(desc, at);
    mem.setU32(p + S_DESC_SIZE, desc ? desc.byteLength : 0);
    // Truncated rather than refused: these are for people and logs.
    const text = (ptr: number, s: string, max: number): void => {
      const bytes = utf8Encode(s).subarray(0, max - 1);
      mem.u8.set(bytes, ptr);
      mem.u8[ptr + bytes.byteLength] = 0;
    };
    text(p + S_CODEC, String(o.codec ?? ''), S_ERROR - S_CODEC);
    text(p + S_ERROR, String(o.error ?? ''), SIZEOF_STATUS - S_ERROR);
    return 0;
  };

  return (fd, req, argp) => {
    switch (req) {
      case IOC_CONFIGURE:
        return configure(fd, argp);
      case IOC_SEND:
        return send(fd, argp);
      case IOC_RECV:
        return recv(fd, argp);
      case IOC_FLUSH:
        return ioctl(fd, WC.FLUSH, null) as number;
      case IOC_RESET:
        return ioctl(fd, WC.RESET, null) as number;
      case IOC_STATUS:
        return status(fd, argp);
      default:
        return null;
    }
  };
}
