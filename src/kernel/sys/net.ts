// Socket syscalls. Filled in by the networking layer (see ../net/).

import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import type { Kernel } from '../kernel.ts';

export function installNetSyscalls(k: Kernel): void {
  const h = k.handlers;
  const unsupported = (): never => {
    throw new KError(E.AFNOSUPPORT);
  };
  for (const nr of [
    K.socket, K.bind, K.listen, K.accept, K.connect, K.sendto, K.recvfrom, K.shutdown,
    K.getsockopt, K.setsockopt, K.getsockname, K.getpeername, K.socketpair,
  ]) {
    h[nr] = unsupported;
  }
}
