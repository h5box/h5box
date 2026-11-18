// Node running h5box's sources (node --import ./src/lite/just-bash-register.ts,
// as `npm run test:unit` does): patches just-bash's browser bundle as it loads,
// as scripts/build.mjs does for the browser (just-bash-patch.ts). A worker
// thread does not run the modules of --import: it imports this one first.

import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { JUST_BASH_BROWSER, patchJustBash } from './just-bash-patch.ts';

registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!url.startsWith('file:') || !JUST_BASH_BROWSER.test(url)) return loaded;
    const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source as Uint8Array);
    return { ...loaded, source: patchJustBash(source, fileURLToPath(url)) };
  },
});
