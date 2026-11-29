// Files a program reads in its own worker (kernel/lease.ts), in this browser: the thread and the kernel's worker
// race over the lease words with the engine's own atomics and scheduling, where tests/integration/lease.test.ts
// has Node's. The program's expectations are Linux's (tests/programs/lease.c).
export default async function ({ step, assert, has, capture }) {
  if (!(await has('/opt/tests/lease'))) return;
  await step('file leases: reading, seeking and closing files while they change, two threads on one descriptor (lease.c)', async () => {
    const r = await capture('/opt/tests/lease', []);
    assert.deepEqual(r, { code: 0, out: 'lease: ok\n' });
  });
}
