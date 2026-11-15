// Checks the step-file hook itself: files in this directory are picked up.
export default async function ({ step, assert, capture }) {
  await step('step files in tests/e2e/steps are run', async () => {
    const r = await capture('/bin/echo', ['from a step file']);
    assert.deepEqual(r, { code: 0, out: 'from a step file\n' });
  });
}
