// System V IPC syscalls (see ../ipc.ts for the objects).

import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import type { IpcSetValue, SemOp } from '../ipc.ts';
import type { Kernel } from '../kernel.ts';

export function installIpcSyscalls(k: Kernel): void {
  const h = k.handlers;
  const ns = k.ipc;
  k.exitHooks.push((proc) => ns.exit(proc));

  h[K.msgget] = (task, key: number, flags: number) => ns.msgget(task, key | 0, flags);
  h[K.msgsnd] = (task, id: number, type: number, data: Uint8Array, flags: number) => ns.msgsnd(task, id, type, data, flags);
  h[K.msgrcv] = (task, id: number, max: number, type: number, flags: number) => ns.msgrcv(task, id, max, type, flags);
  // `set` carries the IPC_SET fields; the command has IPC_64 already removed.
  h[K.msgctl] = (task, id: number, cmd: number, set: IpcSetValue | null) => ns.msgctl(task, id, cmd, set);

  h[K.semget] = (task, key: number, nsems: number, flags: number) => ns.semget(task, key | 0, nsems, flags);
  // Serves semop and semtimedop; a negative timeout waits forever.
  h[K.semop] = (task, id: number, ops: SemOp[], timeoutMs: number) => ns.semop(task, id, ops, timeoutMs);
  h[K.semctl] = (task, id: number, num: number, cmd: number, arg: KValue) => ns.semctl(task, id, num, cmd, arg);

  h[K.shmget] = (task, key: number, size: number, flags: number) => ns.shmget(task, key | 0, size, flags);
  h[K.shmat] = (task, id: number, flags: number) => ns.shmat(task, id, flags);
  // Nothing can be attached, so there is nothing to detach.
  h[K.shmdt] = () => {
    throw new KError(E.INVAL);
  };
  h[K.shmctl] = (task, id: number, cmd: number, set: IpcSetValue | null) => ns.shmctl(task, id, cmd, set);
}
