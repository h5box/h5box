import { after, before, describe, it } from 'node:test';
import type { H5Box } from '../../src/api/h5box.ts';
import { bootH5Box } from '../../src/node/index.ts';
import { buildImage } from '../../tools/mkimage.mjs';
import { rootfsEntries } from '../../tools/mkrootfs.mjs';
import { CLIPBOARD_CASES, CLIPBOARD_TOOLS, checkClipboardCase } from './display-data-control-cases.ts';
import { APPS_DIR, hasApp } from './helpers.ts';

const missing = CLIPBOARD_TOOLS.filter((name) => !hasApp(name));
describe('Wayland data control with wl-copy and wl-paste', { skip: missing.length > 0 && `demo/apps needs ${missing.join(' and ')}` }, () => {
  let box: H5Box;
  before(async () => {
    const entries = await rootfsEntries({ appsDir: APPS_DIR, programs: CLIPBOARD_TOOLS });
    ({ box } = bootH5Box());
    await box.mountImage(buildImage({ entries, level: 0 }).image);
    await box.display.enable();
  });
  after(async () => { await box?.shutdown(); });

  for (const fixture of CLIPBOARD_CASES) {
    it(`${fixture.mime} transfers both ways without focus and the client selection ends with its owner`, { timeout: 60000 }, async () => {
      await checkClipboardCase({ ...fixture, box });
    });
  }
});
