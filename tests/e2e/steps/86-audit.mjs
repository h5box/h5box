// The audit record in the page (docs/audit.md): the demo boots with it; a
// command typed at the terminal shows in the activity panel, attributed to
// its process, and the panel downloads every event held as JSON Lines.
import fs from 'node:fs';

export default async function ({ page, step, assert, type, expectOutput }) {
  await step('audit: the activity panel shows what a typed command did, and exports the record', async () => {
    assert.equal(await page.evaluate(() => window.h5box.audit.enabled), true);
    await page.click('#activity-toggle');
    try {
      assert.equal(await page.isVisible('#activity-section'), true);
      await page.click('#terminal');
      await type('mkdir -p /tmp/audit-e2e/d && echo hi > /tmp/audit-e2e/d/f.txt && echo audit-done\n');
      await expectOutput(/audit-done/);
      await page.waitForFunction(
        () => [...document.querySelectorAll('#activity li[data-type="file"]')].some((li) => li.textContent.includes('/tmp/audit-e2e/d/f.txt')),
        null,
        { timeout: 10000 },
      );
      const download = page.waitForEvent('download');
      await page.click('#activity-export');
      const lines = fs.readFileSync(await (await download).path(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const file = lines.find((e) => e.type === 'file' && e.path === '/tmp/audit-e2e/d/f.txt');
      assert.ok(file && file.pid > 0 && file.op === 'create' && file.bytes === 3, JSON.stringify(file));
      assert.ok(lines.some((e) => e.type === 'file' && e.op === 'mkdir' && e.path === '/tmp/audit-e2e/d'));
      // The terminal's shell is one command for the whole session: past perDir changes in /tmp
      // (earlier steps typed there too), what it does there is counted rather than listed.
      const listed = lines.some((e) => e.type === 'file' && e.op === 'mkdir' && e.path === '/tmp/audit-e2e');
      assert.ok(listed || lines.some((e) => e.type === 'files' && e.path === '/tmp' && e.ops.mkdir >= 1));
      assert.equal(new Set(lines.map((e) => e.seq)).size, lines.length);
      console.log(`  ${lines.length} events held, ${await page.locator('#activity li').count()} shown, /tmp ${listed ? 'listed' : 'counted'}`);
    } finally {
      // As the steps after expect the page: the panel closed, the terminal taking keys.
      await page.click('#activity-toggle');
      await page.click('#terminal');
    }
  });
}
