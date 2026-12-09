// box.display of a lite box (docs/lite.md): it has no kernel, so no display. Every call is refused as box.display
// refuses it where there is no kernel (EOPNOTSUPP, the same words); the subscriptions give back what stops them and
// hear nothing. The type has each of BoxDisplay's members, so that one it gains is one this must have too.

import type { BoxDisplay } from '../api/display.ts';
import { H5BoxError } from '../api/link.ts';
import { E } from '../shared/errno.ts';

export type LiteDisplay = { [K in keyof BoxDisplay]: BoxDisplay[K] };

export function liteDisplay(): LiteDisplay {
  const no = (op: string) => (): Promise<never> => Promise.reject(new H5BoxError(`EOPNOTSUPP: box.display.${op}() is not available in a lite box, which has no kernel (docs/lite.md)`, E.OPNOTSUPP));
  const none = (): void => {};
  const stop = (): (() => void) => none;
  return {
    enable: no('enable'),
    info: no('info'),
    windows: no('windows'),
    screenshot: no('screenshot'),
    capture: no('capture'),
    input: no('input'),
    close: no('close'),
    update: no('update'),
    operator: no('operator'),
    pauseAgent: no('pauseAgent'),
    resumeAgent: no('resumeAgent'),
    setAgentActivity: no('setAgentActivity'),
    readClipboard: no('readClipboard'),
    writeClipboard: no('writeClipboard'),
    apps: no('apps'),
    icon: no('icon'),
    launch: no('launch'),
    openFiles: no('openFiles'),
    pick: no('pick'),
    started: no('started'),
    attach: no('attach'),
    detach: no('detach'),
    onWindows: stop,
    onOperator: stop,
    onApps: stop,
    onFileAsk: stop,
    answerFile: none,
    fileAskGone: none,
    answerLink: none,
    deliver: none,
    deliverApps: none,
    deliverOperator: none,
    remove: none,
  };
}
