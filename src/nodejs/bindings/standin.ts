// Bindings this runtime implements only in part (crypto): what lib/
// asks for beyond `implemented` is a stand-in function, constructible and
// extendable, that throws when it is called. Modules that only reference such
// names at load time then load, and fail where the feature is used.

import type { Binding } from '../runtime.ts';

const NativeProxy = Proxy;

export function withStandIns(binding: string, implemented: Binding): Binding {
  const standIns = new Map<string, unknown>();
  return new NativeProxy(implemented, {
    get(target, key) {
      if (key in target || typeof key === 'symbol') return target[key as string];
      let s = standIns.get(key);
      if (!s) {
        const fail = function standIn(): never {
          throw new Error(`${binding}: ${key} is not supported by this runtime`);
        };
        // createKeyObjectClass(make) and the like hand lib/ a native base class to extend.
        s = /^create\w+Class$/.test(key) ? (make: (base: unknown) => unknown) => make(fail) : fail;
        standIns.set(key, s);
      }
      return s;
    },
  });
}
