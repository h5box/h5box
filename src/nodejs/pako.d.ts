// pako's zlib port, used module by module (bindings/zlib.ts).
declare module 'pako/lib/zlib/crc32.js' {
  const crc32: (crc: number, buf: Uint8Array, len: number, pos: number) => number;
  export default crc32;
}
declare module 'pako/lib/zlib/deflate.js' {
  export function deflateInit2(strm: object, level: number, method: number, windowBits: number, memLevel: number, strategy: number): number;
  export function deflate(strm: object, flush: number): number;
  export function deflateSetDictionary(strm: object, dictionary: Uint8Array): number;
  export function deflateParams(strm: object, level: number, strategy: number): number;
}
declare module 'pako/lib/zlib/inflate.js' {
  export function inflateInit2(strm: object, windowBits: number): number;
  export function inflate(strm: object, flush: number): number;
  export function inflateSetDictionary(strm: object, dictionary: Uint8Array): number;
}
declare module 'pako/lib/zlib/zstream.js' {
  const ZStream: new () => Record<string, any>;
  export default ZStream;
}
