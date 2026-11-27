// 页面到内核边界审查的 Node 复现（docs/security/page-kernel-boundary-review.md 附录 A）。只读审查的旁证，不是测试套件的一部分。
// 跑法：npm ci 之后 node docs/security/repro/node-checks.ts；没装依赖时
//   node --import ./docs/security/repro/stub-picomatch.mjs docs/security/repro/node-checks.ts
// （Node ≥ 22.18，不要镜像，不要浏览器）
// 每一项打印“复现了”或“没复现”，进程退出码 = 没复现的项数。

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootH5Box } from '../../../src/node/index.ts';
import { PageFiles } from '../../../src/kernel/page-files.ts';
import { restarting } from '../../../src/shared/errno.ts';
import * as A from '../../../src/shared/abi.ts';
import { fakeDirHandle } from '../../../tests/integration/dir-handle.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
let missed = 0;
async function check(name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
    console.log(`复现了：${name}`);
  } catch (err) {
    missed++;
    console.log(`没复现：${name}\n  ${(err as Error)?.stack ?? JSON.stringify(err) ?? err} ${err?.constructor?.name}`);
  }
}

const { box, kernel } = bootH5Box({ audit: true });
const host = mkdtempSync(join(tmpdir(), 'h5box-review-'));
const vfs = kernel.vfs;
const ctx = kernel.hostCtx;
const user = { uid: 1000, gid: 1000, euid: 1000, egid: 1000, suid: 1000, sgid: 1000, groups: [1000] } as never;
try {
  await box.createDirectory('/root/t/mnt', { recursive: true });
  await box.createDirectory('/run/user/0/drop', { recursive: true });
  mkdirSync(join(host, 'drop-target'));
  await box.mount('/root/t/mnt/granted', { type: 'directory', handle: fakeDirHandle(host) }, { writable: 'granted', git: false });

  // F1/F2 的前提：页面的 files 以 root 身份做，不看是哪个程序给的页面（盒里有 setuid 等降权，DAC 是生效的）。
  await check('F1 前提：uid 1000 读不到的 0600 文件，页面的 files 读得到', async () => {
    await box.writeFile('/root/t/secret', 'root only');
    await box.chmod('/root/t/secret', 0o600);
    await assert.rejects(vfs.open(ctx, user, vfs.root, '/root/t/secret', A.O_RDONLY, 0, null), (e: { errno?: number }) => e.errno === 13);
    const got = (await new PageFiles(kernel).call('read', ['/root/t/secret'])) as Uint8Array;
    assert.equal(dec.decode(got), 'root only');
  });

  // 对照：页面直接改要授予的挂载，VFS 拒绝（这条是好的）。
  await check('对照：页面写要授予的挂载得 EROFS', async () => {
    await assert.rejects(new PageFiles(kernel).call('write', ['/root/t/mnt/granted/x', enc.encode('x')]), (e: { errno?: number }) => e.errno === 30);
  });

  // F4：拖入卸载时 unmountFiles() 用 hostCred 按路径 rmdir。路径被盒里的程序换成指向要授予的挂载的符号链接后，
  // unmountStorage 认不出挂载（EINVAL，不是 EBUSY），接着的 rmdir 删掉了要授予的挂载里（也就是用户磁盘上）的空目录。
  await check('F4：unmountFiles 的 rmdir 经符号链接删掉要授予的挂载里的空目录（宿主磁盘上也没了）', async () => {
    // 盒里一个没有授予的 root 程序能做的：把 drop 目录换成符号链接。
    vfs.rmdir(ctx, kernel.hostCred, vfs.root, '/run/user/0/drop', null);
    vfs.symlink(ctx, kernel.hostCred, '/root/t/mnt/granted', vfs.root, '/run/user/0/drop', null);
    // 外部目录的查找要异步时抛 Restart。unmountFiles() 只调一次 rmdir、吞掉一切异常，所以只有盒里已经看过这个目录（比如
    // 程序先 ls 过它，查找与列目录有了缓存）时才删得成；这里先替程序看一遍：
    for (;;) {
      try {
        vfs.resolveInode(ctx, vfs.root, '/run/user/0/drop/drop-target', true, null).readdir(null);
        break;
      } catch (err) {
        const ready = (err as { ready?: Promise<unknown> }).ready;
        if (!ready) throw err;
        await ready;
      }
    }
    // 没有授予的身份（pageCred 那种）在这里删不掉：
    const { pageCred } = await import('../../../src/kernel/task.ts');
    assert.throws(() => vfs.rmdir(ctx, pageCred(), vfs.root, '/run/user/0/drop/drop-target', null), (e: { errno?: number }) => e.errno === 30);
    // unmountFiles() 的两步，原样（kernel/display.ts）：
    const { unmountStorage } = await import('../../../src/kernel/service.ts');
    await assert.rejects(unmountStorage(kernel, '/run/user/0/drop/drop-target'), (e: { errno?: number }) => e.errno === 22);
    try {
      vfs.rmdir(ctx, kernel.hostCred, vfs.root, '/run/user/0/drop/drop-target', null);
    } catch {
      // unmountFiles() 同样吞掉
    }
    let inBox = true;
    try {
      vfs.resolveInode(ctx, vfs.root, '/root/t/mnt/granted/drop-target', true, null);
    } catch (err) {
      inBox = (err as { errno?: number }).errno !== 2;
    }
    assert.equal(inBox, false, '盒里还在');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(existsSync(join(host, 'drop-target')), false, '宿主目录还在');
  });

  // F7：mkdir 的 recursive 按字面去掉 ".."，与不带 recursive（VFS 跟着符号链接解析）建在不同的地方。
  await check('F7：mkdir recursive 与非 recursive 对含符号链接的 ".." 路径建在不同的目录', async () => {
    await box.createDirectory('/root/t/far/inner', { recursive: true });
    vfs.symlink(ctx, kernel.hostCred, '/root/t/far/inner', vfs.root, '/root/t/link', null);
    const pf = new PageFiles(kernel);
    await pf.call('mkdir', ['/root/t/link/../made-recursive', { recursive: true }]);
    await pf.call('mkdir', ['/root/t/link/../made-plain']);
    assert.ok(vfs.resolveInode(ctx, vfs.root, '/root/t/made-recursive', true, null).isDir, 'recursive 的在 /root/t 下');
    assert.ok(vfs.resolveInode(ctx, vfs.root, '/root/t/far/made-plain', true, null).isDir, '非 recursive 的在 /root/t/far 下');
  });

  // F6：页面的 copy 跨了 await 之后碰上 Restart（外部目录过了 RECHECK_MS 要重新核对），restarting() 把整个调用从头再跑，
  // 头一步就撞上自己已建的目标：EEXIST，留下一半的副本。这里拷一万多个小文件进一个用户目录（要超过 1 秒，机器快就加数）。
  await check('F6：拷进用户目录超过 1 秒时 copy 半途 EEXIST，留下一半', async () => {
    await box.createDirectory('/root/t/many', { recursive: true });
    for (let i = 0; i < 12000; i++) await box.writeFile(`/root/t/many/f${i}`, 'x');
    mkdirSync(join(host, 'always'));
    await box.mount('/root/t/mnt/always', { type: 'directory', handle: fakeDirHandle(join(host, 'always')) }, { writable: 'always', git: false });
    const pf = new PageFiles(kernel);
    let failed: { errno?: number } | null = null;
    try {
      // 与页面的调用同一条路：服务层的调用都包在 restarting() 里（api/link.ts、kernel/worker.web.ts）。
      await restarting(() => pf.call('copy', ['/root/t/many', '/root/t/mnt/always/dst', { recursive: true }]));
    } catch (err) {
      failed = err as { errno?: number };
    }
    assert.equal(failed?.errno, 17, '没有 EEXIST（可能拷得太快，没过 1 秒）');
    await new Promise((r) => setTimeout(r, 300));
    const { readdirSync } = await import('node:fs');
    const n = readdirSync(join(host, 'always', 'dst')).length;
    assert.ok(n > 0 && n < 12000, `宿主上有 ${n} 个`);
    console.log(`  宿主上留下 ${n} / 12000 个`);
  });
} finally {
  await box.shutdown();
  rmSync(host, { recursive: true, force: true });
}
process.exitCode = missed;
