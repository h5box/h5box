// Images for the tests of the image loader, shared by image.test.ts (Node) and the browser step
// tests/e2e/steps/12-image-index.mjs.

import { decodeHeader } from '../../src/kernel/fs/image.ts';
import { buildImage } from '../../tools/mkimage.mjs';

/**
 * An image of `count` small files in a tree of 100 directories, whose names do not compress: its index
 * is about 13 bytes a file (deflated). Returns the image and the length of its index.
 */
export function manyFiles(count: number): { image: Uint8Array; indexLength: number } {
  let x = 0x9e3779b9;
  const name = () => {
    let n = '';
    for (let i = 0; i < 12; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      n += 'abcdefghijklmnopqrstuvwxyz0123456789'[(x >>> 0) % 36];
    }
    return n;
  };
  const entries = Array.from({ length: count }, (_, i) => ({ path: `/many/d${i % 100}/${name()}`, data: `file ${i}\n` }));
  const { image } = buildImage({ entries, mtime: 1_700_000_000_000 });
  return { image, indexLength: decodeHeader(image).indexLength };
}

