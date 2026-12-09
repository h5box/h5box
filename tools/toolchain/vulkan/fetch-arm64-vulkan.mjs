#!/usr/bin/env node
// Prepares demo/apps/arm64-vulkan/ (gitignored) for AArch64 Vulkan E2E & integration tests:
// 1. Cross-compiles libvulkan_h5box.so (h5box's own Vulkan ICD) + h5box_icd.json.
// 2. Fetches & SHA-256 verifies Debian 12 (Bookworm) arm64 libvulkan1 + vulkan-tools (vulkaninfo) + minimal runtime libs.
// 3. Compiles GLSL shaders (glslangValidator) and cross-compiles vk-compute-test linked against libvulkan.so.1.
//
// Usage: node tools/toolchain/vulkan/fetch-arm64-vulkan.mjs

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEBIAN = 'https://deb.debian.org/debian/';
const DEBIAN_PACKAGES = [
  ['pool/main/g/glibc/libc6_2.36-9+deb12u14_arm64.deb', '01f4330719fd4f65580e16ea5a0527f372fca750e8f588d26deaf09f2d3b1cf4'],
  ['pool/main/v/vulkan-loader/libvulkan1_1.3.239.0-1_arm64.deb', '3a21d49fef3a9799a21ffd5faa5bd7a1bd35604417cd9f5cf74155afd3b5282e'],
  ['pool/main/v/vulkan-tools/vulkan-tools_1.3.239.0+dfsg1-1_arm64.deb', '962404252adab9f4722250741b40f688f092baa810fa041c42d181340e0a19bc'],
  ['pool/main/g/gcc-12/libstdc++6_12.2.0-14+deb12u1_arm64.deb', '26e138c677a985775331373828a6c286c551ff397cb735d00e2383cb273d1cb2'],
  ['pool/main/g/gcc-12/libgcc-s1_12.2.0-14+deb12u1_arm64.deb', '576926b283613db80168ddf76380a3bd877602778cf0d226caa7bfbfa71eacf3'],
  ['pool/main/w/wayland/libwayland-client0_1.21.0-1_arm64.deb', 'ae390cc04c2eb1de90b9a6373505b22c730ada5e72daa50c507b7f99c12faf06'],
  ['pool/main/libf/libffi/libffi8_3.4.4-1_arm64.deb', '80b5c36177dc0e29d531c7eddbed3cc7355cb490e49f8cfa5959572d161f27b3'],
  ['pool/main/libx/libx11/libx11-6_1.8.4-2+deb12u2_arm64.deb', 'd1d533e983582282a9ea82c87ac5ce715a9b67bd6d1acbd2439a11c63c36549b'],
  ['pool/main/libx/libxcb/libxcb1_1.15-1_arm64.deb', '041d9a68415c3ccf3ce8f4f8b88e4bbfb5dc1f0d97013c6ef8423e620ea50f84'],
  ['pool/main/libx/libxau/libxau6_1.0.9-1_arm64.deb', '36c2bf400641a80521093771dc2562c903df4065f9eb03add50d90564337ea6c'],
  ['pool/main/libx/libxdmcp/libxdmcp6_1.1.2-3_arm64.deb', 'e92569ac33247261aa09adfadc34ced3994ac301cf8b58de415a2d5dbf15ccfc'],
  ['pool/main/libb/libbsd/libbsd0_0.11.7-2_arm64.deb', 'ef00f132ddd268ee67d756998723ee18543db27ab34930c0a9f1cff75cf55382'],
  ['pool/main/libm/libmd/libmd0_1.0.4-2_arm64.deb', '99a8c7dd591fae9fb37d8bf8dfdffa850e207fa405b3198c5b24711a5f972381'],
];

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const out = join(root, 'demo', 'apps', 'arm64-vulkan');
const sysroot = join(out, 'sysroot');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function debData(deb) {
  const b = readFileSync(deb);
  if (b.subarray(0, 8).toString('latin1') !== '!<arch>\n') throw new Error(`${deb}: not an ar archive`);
  for (let at = 8; at + 60 <= b.length; ) {
    const name = b.subarray(at, at + 16).toString('latin1').trim().replace(/\/$/, '');
    const size = Number(b.subarray(at + 48, at + 58).toString('latin1').trim());
    if (name.startsWith('data.tar')) {
      const file = `${deb}.${name}`;
      writeFileSync(file, b.subarray(at + 60, at + 60 + size));
      return file;
    }
    at += 60 + size + (size & 1);
  }
  throw new Error(`${deb}: no data.tar`);
}

const work = mkdtempSync(join(tmpdir(), 'h5box-arm64-vk-'));
try {
  mkdirSync(out, { recursive: true });

  // 1. Build libvulkan_h5box.so + h5box_icd.json
  execFileSync('bash', [join(here, 'icd', 'build-icd.sh'), out], { stdio: 'inherit' });

  // 2. Fetch & unpack Debian 12 arm64 sysroot if vulkaninfo or libvulkan.so.1 not yet present
  const vulkaninfoBin = join(sysroot, 'usr', 'bin', 'vulkaninfo');
  const libvulkanSo = join(sysroot, 'usr', 'lib', 'aarch64-linux-gnu', 'libvulkan.so.1');
  if (!existsSync(vulkaninfoBin) || !existsSync(libvulkanSo)) {
    rmSync(sysroot, { recursive: true, force: true });
    mkdirSync(sysroot, { recursive: true });
    for (const [rel, digest] of DEBIAN_PACKAGES) {
      const url = DEBIAN + rel;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (sha256(bytes) !== digest) throw new Error(`${url}: sha256 mismatch (got ${sha256(bytes)})`);
      const debFile = join(work, rel.slice(rel.lastIndexOf('/') + 1));
      writeFileSync(debFile, bytes);
      const dataTar = debData(debFile);
      execFileSync('tar', ['-xf', dataTar, '-C', sysroot, '--exclude=usr/share/doc', '--exclude=usr/share/man'], {
        stdio: ['ignore', 'ignore', 'ignore'],
      });
    }
    // Debian Bookworm has usr-merged /lib -> usr/lib; copy ld-linux if extracted under lib/ or usr/lib/.
    console.log(`Unpacked ${DEBIAN_PACKAGES.length} Debian Bookworm arm64 packages into ${sysroot}`);
  }

  // 3. Install libvulkan_h5box.so & h5box_icd.json into sysroot
  const icdLibDir = join(sysroot, 'usr', 'lib', 'aarch64-linux-gnu');
  const icdJsonDir = join(sysroot, 'usr', 'share', 'vulkan', 'icd.d');
  mkdirSync(icdLibDir, { recursive: true });
  mkdirSync(icdJsonDir, { recursive: true });
  copyFileSync(join(out, 'libvulkan_h5box.so'), join(icdLibDir, 'libvulkan_h5box.so'));
  copyFileSync(join(out, 'h5box_icd.json'), join(icdJsonDir, 'h5box_icd.json'));

  // 4. Compile GLSL shaders -> C header and cross-compile vk-compute-test
  const testsDir = join(here, 'tests');
  const shaders = [
    ['SPV_VECADD', 'vecadd.comp'],
    ['SPV_MATMUL', 'matmul.comp'],
    ['SPV_PUSH_SPEC_UBO', 'push_spec_ubo.comp'],
    ['SPV_Q4_SUB32', 'q4_sub32.comp'],
    ['SPV_BAD_F64', 'bad_f64.comp'],
  ];
  let hdr = '/* Generated by fetch-arm64-vulkan.mjs */\n#pragma once\n#include <stdint.h>\n';
  for (const [sym, file] of shaders) {
    const spvPath = join(work, `${sym}.spv`);
    execFileSync('glslangValidator', ['-V', '--target-env', 'vulkan1.2', join(testsDir, file), '-o', spvPath], {
      stdio: 'inherit',
    });
    const spv = readFileSync(spvPath);
    const words = new Uint32Array(spv.buffer, spv.byteOffset, spv.byteLength / 4);
    hdr += `static const uint32_t ${sym}[${words.length}] = {\n`;
    for (let i = 0; i < words.length; i += 8) {
      hdr += '  ' + Array.from(words.subarray(i, Math.min(i + 8, words.length)), (w) => `0x${w.toString(16)}u`).join(', ') + ',\n';
    }
    hdr += '};\n';
  }
  writeFileSync(join(work, 'shaders_gen.h'), hdr);

  const testBin = join(sysroot, 'usr', 'bin', 'vk-compute-test');
  const cc = process.env.AARCH64_CC || 'aarch64-linux-gnu-gcc';
  execFileSync(
    cc,
    [
      '-O2', '-Wall', '-Wextra', '-Werror',
      '-I', work,
      '-I', '/usr/include',
      join(testsDir, 'vk-compute-test.c'),
      libvulkanSo,
      '-lm',
      '-Wl,-rpath,/usr/lib/aarch64-linux-gnu',
      '-o', testBin,
    ],
    { stdio: 'inherit' },
  );
  chmodSync(testBin, 0o755);
  copyFileSync(testBin, join(out, 'vk-compute-test'));
  console.log(`Built ${testBin} (${readFileSync(testBin).length} bytes)`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
