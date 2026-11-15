// Process 1 and the boot messages that precede it.
//
// h5box runs no init program. Pid 1 is a process without threads or memory:
// it is there so that tools find one (/proc/1, the root of pstree, kill -0 1),
// it ignores every signal as init does, and it adopts orphans and the
// processes the host starts, reaping them when they exit.

import type { Kernel } from './kernel.ts';
import { KERN_INFO, KERN_NOTICE } from './klog.ts';
import { Process, rootCred } from './task.ts';

export const VERSION_BANNER = 'Linux version 6.6.0-h5box (h5box) #1 SMP WebAssembly';
export const KERNEL_CMDLINE = 'console=hvc0 root=/dev/root rw init=/sbin/init';

export function createInit(k: Kernel): Process {
  const log = (text: string, level = KERN_INFO): void => k.klog.log(level, text);
  log(VERSION_BANNER, KERN_NOTICE);
  log(`Command line: ${KERNEL_CMDLINE}`);
  log(`smp: Brought up 1 node, ${k.platform.cpuCount} CPUs`);
  log('devtmpfs: initialized');
  log('VFS: Mounted root (rootfs filesystem) on device 0:1.');
  log('Run /sbin/init as init process');

  const init = new Process(1, k.vfs.rootContext(), rootCred());
  init.comm = 'init';
  init.argv = ['/sbin/init'];
  init.exe = '/sbin/init';
  init.env = ['HOME=/', 'TERM=linux'];
  k.procs.set(init.pid, init);
  return init;
}
