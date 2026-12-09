// tools/userland.mjs: the image entries that make the registered programs the
// commands of their names (the programs themselves come from demo/apps).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ImageSpecEntry } from '../../tools/mkimage.mjs';
import { agentNotes, officeCtlEntries, ON_DEMAND, onDemandCommands, onDemandEntries, shimEntries, shims } from '../../tools/userland.mjs';

const busybox = (...paths: string[]): ImageSpecEntry[] => paths.map((p) => ({ path: p, type: 'symlink', target: '/bin/busybox' }));

describe('the on-demand userland registry', () => {
  it('names each program once, with commands of plain names', () => {
    const apps = ON_DEMAND.flatMap(({ app }) => (app ? [app] : []));
    assert.equal(new Set(apps).size, apps.length);
    const all = [...onDemandCommands(new Set(apps)).keys()];
    for (const name of all) assert.match(name, /^[^/\s]+$/);
  });

  it('links the commands of multi-call programs, writes scripts, and points BusyBox names at /usr/bin', () => {
    const before = busybox('/bin/sh', '/bin/grep', '/bin/egrep', '/usr/bin/find', '/usr/sbin/httpd');
    const out = onDemandEntries(new Map([['grep', 'grep.wasm'], ['find', 'find.wasm'], ['ffmpeg', 'ffmpeg.wasm']]), before);
    const by = new Map(out.map((e) => [e.path, e]));
    const at = (p: string) => by.get(p) ?? assert.fail(`no entry for ${p}`);
    assert.deepEqual(at('/usr/bin/ffprobe'), { path: '/usr/bin/ffprobe', type: 'symlink', target: 'ffmpeg' });
    assert.match(String(at('/usr/bin/egrep').data), /^#!\/bin\/sh\n.*\nexec grep -E "\$@"\n$/s);
    assert.equal(at('/usr/bin/egrep').mode, 0o755);
    assert.equal(at('/bin/grep').target, '/usr/bin/grep');
    assert.equal(at('/bin/egrep').target, '/usr/bin/egrep');
    // /usr/bin/find is the program itself (the apps loop puts it there); sh and httpd stay BusyBox's.
    assert.deepEqual([...by.keys()].sort(), ['/bin/egrep', '/bin/grep', '/usr/bin/egrep', '/usr/bin/ffprobe', '/usr/bin/fgrep']);
  });

  it('adds nothing for programs that are not there', () => {
    assert.deepEqual(onDemandEntries(new Map(), busybox('/bin/ls', '/bin/grep')), []);
  });

  it("unpacks a program's data with it, and data of its own (tzdata) without a program", () => {
    const archives: Record<string, ImageSpecEntry[]> = {
      'file-magic': [{ path: '/usr/share/misc/magic.mgc', data: 'magic' }],
      tzdata: [{ path: '/usr/share/zoneinfo/UTC', data: 'TZif' }],
    };
    const unpack = (name: string) => archives[name] ?? null;
    const paths = (apps: string[]) => onDemandEntries(new Set(apps), [], unpack).map((e) => e.path);
    assert.deepEqual(paths(['file']), ['/usr/share/misc/magic.mgc', '/usr/share/zoneinfo/UTC']);
    assert.deepEqual(paths([]), ['/usr/share/zoneinfo/UTC']);
  });

  it('shims sudo, package managers, containers and service managers, unless a program has the name', () => {
    const all = shimEntries(() => false, new Set()).map((e) => e.path);
    for (const name of ['sudo', 'apt', 'apt-get', 'yum', 'apk', 'brew', 'snap', 'docker', 'systemctl', 'service']) {
      assert.ok(all.includes(`/usr/bin/${name}`), name);
    }
    assert.ok(!shimEntries((p) => p === '/usr/bin/docker', new Set()).some((e) => e.path === '/usr/bin/docker'));
    assert.ok(Object.values(shims(new Set())).every((body) => !/^#!/.test(body)));
  });

  it('the shims point to pip, npm and sqlite3 only where the image has them', () => {
    const full = shims(new Set(['python3', 'node', 'sqlite3']));
    assert.match(full.apt, /pip install for Python packages, npm install for Node\.js ones\./);
    assert.match(full.docker, /for a database use sqlite3, or a Python or Node\.js package\./);
    const bare = shims(new Set());
    for (const name of ['apt', 'brew', 'docker']) assert.doesNotMatch(bare[name], /pip|npm|sqlite3|Python|Node\.js/, name);
    assert.match(shims(new Set(['python3'])).apt, /agent\.md\), pip install for Python packages\.'/);
  });

  it('agent.md: the tool interface\'s conditions, what differs, what is installed; well under 60 lines', () => {
    const text = agentNotes(new Set(['bash', 'python3', 'coreutils', 'grep', 'xz', 'jq']));
    assert.ok(text.split('\n').length < 45, `${text.split('\n').length} lines`);
    for (const fact of ['bash session', 'TERM=dumb', 'PAGER=cat', 'input is empty', '2>&1 &', 'wasm32', 'pip', 'sudo', 'localhost:PORT', '/dev/ttyUSB<n> only once the user has connected one']) {
      assert.ok(text.includes(fact), fact);
    }
    assert.match(text, /coreutils \(GNU\), grep egrep fgrep, xz unxz xzcat lzma unlzma lzcat, jq\./);
    assert.match(text, /python3 3\.14 with pip/);
    assert.doesNotMatch(text, /node 26|npm/);
    const node = agentNotes(new Set(['busybox', 'node']));
    assert.match(node, /node 26 with npm and npx \(only if the host enables it, else "Permission denied"\)/);
    assert.match(node, /ash session/);
    assert.doesNotMatch(node, /pip|Python/);
  });

  it('agent.md with the toolbox alone: no shell session, and nothing about bash, BusyBox, pip or npm', () => {
    const text = agentNotes(new Set());
    assert.match(text, /cannot hold a session, so the shell tool fails/);
    assert.match(text, /`toolbox <command>` runs one\.\n$/);
    assert.doesNotMatch(text, /\b(bash|BusyBox|busybox|pip|npm)\b/i);
  });

  it('officeCtlEntries emits /usr/bin/ctl only with a POSIX shell, keeps docs accurate, and guards agentNotes', () => {
    assert.deepEqual(officeCtlEntries(new Set(['bash', 'coreutils'])), []);

    // BusyBox + office apps: /usr/bin/ctl uses #!/bin/sh, no recursive exec "$0", no error swallowing.
    const entries = officeCtlEntries(new Set(['busybox', 'wordcraft', 'gridcraft', 'deckcraft', 'pdfcraft']));
    const by = new Map(entries.map((e) => [e.path, e]));
    const ctl = by.get('/usr/bin/ctl') ?? assert.fail('missing /usr/bin/ctl');
    const doc = by.get('/usr/share/doc/h5box/office-ctl.md') ?? assert.fail('missing office-ctl.md');
    assert.equal(ctl.mode, 0o755);
    assert.equal(doc.mode, 0o644);
    const ctlText = String(ctl.data);
    const docText = String(doc.data);
    assert.match(ctlText, /^#!\/bin\/sh\n/);
    assert.doesNotMatch(ctlText, /exec "\$0"/, 'ctl must not recursively exec itself');
    assert.doesNotMatch(ctlText, /2>\/dev\/null \|\| true/, 'ctl --list must not swallow errors');
    assert.doesNotMatch(ctlText, /docs\/control-protocol\.md/);
    assert.doesNotMatch(docText, /docs\/control-protocol\.md/);
    for (const needle of ['wordcraft-cli commands --json', 'gridcraft-cli commands', 'deckcraft-cli commands', 'pdfcraft ctl ui.commands']) {
      assert.ok(ctlText.includes(needle), `ctl missing ${needle}`);
      assert.ok(docText.includes(needle), `doc missing ${needle}`);
    }
    assert.ok(!ctlText.includes('photocraft-cli'), 'uninstalled apps should not be listed');
    // Doc distinguishes wire JSON replies from CLI stdout/stderr conventions and never calls pdfcraft ctl offline.
    assert.doesNotMatch(docText, /"ok":false,"error":"\.\.\."\}\` \(exit 1\)/);
    assert.match(docText, /stderr/i);
    assert.doesNotMatch(docText, /offline[^\n]*pdfcraft ctl ui\.commands/i);
    assert.match(docText, /pdfcraft-cli tools/);
    assert.match(docText, /deckcraft-cli commands.*--json/i);
    assert.match(docText, /app\.quit/);

    // Bash-only (no BusyBox) + desktop app: /usr/bin/ctl uses #!/bin/bash.
    const bashOnly = new Map(officeCtlEntries(new Set(['bash', 'wordcraft'])).map((e) => [e.path, e]));
    assert.match(String(bashOnly.get('/usr/bin/ctl')?.data), /^#!\/bin\/bash\n/);
    assert.ok(bashOnly.has('/usr/share/doc/h5box/office-ctl.md'));

    // Toolbox-only (no BusyBox, no bash) + desktop app: doc only, no broken /usr/bin/ctl script.
    const toolboxOnly = new Map(officeCtlEntries(new Set(['wordcraft'])).map((e) => [e.path, e]));
    assert.equal(toolboxOnly.has('/usr/bin/ctl'), false, 'toolbox-only image must not install /usr/bin/ctl');
    const toolboxDoc = String(toolboxOnly.get('/usr/share/doc/h5box/office-ctl.md')?.data ?? '');
    assert.ok(toolboxDoc.length > 100);
    assert.doesNotMatch(toolboxDoc, /^## Unified `ctl` helper/m);

    // agentNotes points to `ctl --help` only when a POSIX shell is present, else `<app> ctl --help`.
    const notesBusybox = agentNotes(new Set(['busybox', 'wordcraft']));
    assert.match(notesBusybox, /`ctl --help`/);
    assert.match(notesBusybox, /\/usr\/share\/doc\/h5box\/office-ctl\.md/);
    const notesBash = agentNotes(new Set(['bash', 'wordcraft']));
    assert.match(notesBash, /`ctl --help`/);
    const notesToolbox = agentNotes(new Set(['wordcraft']));
    assert.doesNotMatch(notesToolbox, /`ctl --help`/);
    assert.doesNotMatch(notesToolbox, /ctl commands/);
    assert.match(notesToolbox, /<app> ctl --help/);
    assert.match(notesToolbox, /\/usr\/share\/doc\/h5box\/office-ctl\.md/);
  });
});
