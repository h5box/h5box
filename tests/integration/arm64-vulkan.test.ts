// Node integration check for AArch64 Vulkan ICD degradation when WebGPU is unavailable:
// runs the real AArch64 vk-compute-test and vulkaninfo binaries via Debian libvulkan1 on the real Node kernel
// and verifies clean driver-unavailable degradation without hang or crash.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { installTree } from '../../src/node/index.ts';
import { APPS_DIR, boot, type TestKernel } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const SYSROOT = join(APPS_DIR, 'arm64-vulkan', 'sysroot');
const HAS_SYSROOT =
  existsSync(join(SYSROOT, 'usr/bin/vk-compute-test')) &&
  existsSync(join(SYSROOT, 'usr/lib/aarch64-linux-gnu/libvulkan.so.1')) &&
  existsSync(join(SYSROOT, 'usr/lib/aarch64-linux-gnu/libvulkan_h5box.so')) &&
  existsSync(join(SYSROOT, 'usr/share/vulkan/icd.d/h5box_icd.json'));

describe('AArch64 Vulkan ICD under Node (no WebGPU degradation)', { skip: !HAS_SYSROOT && 'run node tools/toolchain/vulkan/fetch-arm64-vulkan.mjs' }, () => {
  let t: TestKernel;

  before(() => {
    t = boot({ kernel: { arm64: true } });
    installTree(t.kernel, join(SYSROOT, 'lib'), '/lib');
    installTree(t.kernel, join(SYSROOT, 'usr'), '/usr');
  });

  after(() => t.stop());

  it('vk-compute-test --expect-no-device discovers libvulkan_h5box.so and degrades cleanly with 0 GPUs', async () => {
    const r = await t.exec(['/usr/bin/vk-compute-test', '--expect-no-device'], {
      env: { VK_LOADER_DEBUG: 'driver,error' },
    });
    assert.equal(r.signal, null);
    assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stderr, /h5box_icd\.json/);
    assert.match(r.stderr, /libvulkan_h5box\.so/);
    assert.match(r.stdout, /PASS no_webgpu_degradation/);
  });

  it('vulkaninfo --summary exits cleanly without hanging or crashing the kernel', async () => {
    const r = await t.exec(['/usr/bin/vulkaninfo', '--summary']);
    assert.equal(r.signal, null);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /Failed to detect any valid GPUs|ERROR_INITIALIZATION_FAILED|ERROR_INCOMPATIBLE_DRIVER/);
  });
});

// Keep import used even when skipped.
void here;
