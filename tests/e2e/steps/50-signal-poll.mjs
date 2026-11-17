// Signals reach programs that make no system calls (the loop-header check of
// tools/prepare-wasm.mjs): the test program, then ^C and ^Z on the terminal.
export default async function ({ page, step, assert, has, capture, type, expectOutput }) {
  const press = async (key) => {
    await page.waitForTimeout(300);
    await page.keyboard.press(key);
  };

  await step('signals reach spinning threads: handlers, timers, siglongjmp, stop, threads, execve', async () => {
    const r = await capture('/opt/tests/spin', []);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /\nspin ok\n$/);
    for (const m of r.out.matchAll(/^(handler|tgkill|setitimer|alarm): .*$/gm)) console.log(`  ${m[0]}`);
  });

  await step('^C reaches a handler in a program spinning on the terminal', async () => {
    await page.click('#terminal');
    await type('/opt/tests/spin until-int\n');
    await expectOutput(/spinning until \^C\n/);
    await press('Control+C');
    await expectOutput(/caught SIGINT in a spin loop\n/);
  });

  if (await has('/bin/busybox')) {
    // The demo's shell is ash. A loop in the shell itself takes ^C; ^Z (which
    // an interactive shell ignores) stops a loop in a child shell.
    await step('ash: ^C ends a loop without system calls, ^Z stops one, fg resumes it, timeout kills it', async () => {
      await type('while :; do :; done\n');
      await press('Control+C');
      await type('echo "st=$?"\n');
      await expectOutput(/\nst=130\n/);
      await type(`sh -c 'while :; do :; done'\n`);
      await press('Control+Z');
      await expectOutput(/Stopped/);
      await type('fg\n');
      await press('Control+C');
      // GNU timeout (with coreutils in demo/apps) exits 124 as on Debian; BusyBox's 143.
      const rc = (await has('/usr/bin/coreutils')) ? 124 : 143;
      await type(`timeout 1 sh -c 'while :; do :; done'; echo "rc=$?"\n`);
      await expectOutput(new RegExp(`\\nrc=${rc}\\n`));
    });
  }

  if (await has('/bin/bash')) {
    await step('bash: ^C ends a loop without system calls, ^Z stops one, fg resumes it', async () => {
      await type('bash\n');
      await type('echo "in-$0"\n');
      await expectOutput(/\nin-bash\n/, 30000);
      await type('while :; do :; done\n');
      await press('Control+C');
      await type('echo "st=$?"\n');
      await expectOutput(/\nst=130\n/);
      await type(`bash -c 'while :; do :; done'\n`);
      await press('Control+Z');
      await expectOutput(/Stopped/);
      await type('fg\n');
      await press('Control+C');
      await type('exit\n');
      await type('echo "out-of-bash"\n');
      await expectOutput(/\nout-of-bash\n/);
    });
  }

  if (await has('/usr/bin/lua')) {
    await step('lua: ^C interrupts `while true do end` and returns to the prompt', async () => {
      await type('lua\n');
      await expectOutput(/Lua 5/);
      await type('while true do end\n');
      await press('Control+C');
      await expectOutput(/interrupted!/);
      await type('print(6 * 7)\n');
      await expectOutput(/\n42\n/);
      await type('os.exit()\n');
      await type('echo "out-of-lua"\n');
      await expectOutput(/\nout-of-lua\n/);
    });
  }
}
